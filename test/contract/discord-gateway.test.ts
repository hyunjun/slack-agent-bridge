import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { TestContext } from 'node:test';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { WebSocketServer } from 'ws';

import type {
  DiscordGateway,
  DiscordGatewayOptions,
  GatewayBotAnswer,
  GatewayConnection,
  GatewayDispatch,
  GatewayTiming,
} from '../../src/adapters/discord-gateway.ts';
import { createDiscordGateway, GatewayEndedError, INTENT } from '../../src/adapters/discord-gateway.ts';
import type { GatewaySocket, SocketEvents } from '../../src/adapters/discord-socket.ts';
import { openSocket } from '../../src/adapters/discord-socket.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import type { Logger } from '../../src/ports.ts';
import type { FakeDiscordOptions } from '../fakes/fake-discord.ts';
import { answers, BOT_TOKEN, BOT_TOKEN_PARTS, FakeDiscord, IDS, OP, ROUTES } from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The gateway client with its real socket against the stand-in Discord on 127.0.0.1. Nothing here
// may reach the real service: every connection that is not loopback is refused and counted, and the
// count is asserted to be zero when the file is done. Nothing here has met Discord either: what
// passes says that the client and the stand-in read the documentation alike.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A client that was not stopped completely keeps trying to reconnect, and this process would
  // never end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test. Nothing here waits longer than a second or two. */
const LIMIT = { timeout: 20_000 };
const USER_AGENT = 'DiscordBot (https://example.com/gateway-test, 0.0.0)';
/** The intents a bridge in a server asks for. */
const INTENTS =
  INTENT.GUILDS |
  INTENT.GUILD_MESSAGES |
  INTENT.GUILD_MESSAGE_REACTIONS |
  INTENT.DIRECT_MESSAGES |
  INTENT.MESSAGE_CONTENT;
/** The interval the stand-in names where a test does not look at heartbeats: none falls into the test. */
const NO_HEARTBEATS_MS = 600_000;
/**
 * The times of the client in these tests, small so that no test waits for longer than it must. A
 * connection counts as one that lasted at once, so the attempt after its loss follows at once; the
 * tests of the growing wait set their own.
 */
const QUICK: GatewayTiming = {
  askTimeoutMs: 3000,
  helloTimeoutMs: 2000,
  readyTimeoutMs: 2000,
  closeTimeoutMs: 1000,
  reconnectMinMs: 20,
  reconnectMaxMs: 100,
  stableAfterMs: 0,
  invalidSessionWaitMs: { min: 5, max: 20 },
  identifySpacingMs: 0,
  resetMarginMs: 20,
  shortestHeartbeatMs: 10,
};

// ----------------------------------------------------------------------------- helpers

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

/** A list a test can wait on. */
type Watched<Item> = {
  items: Item[];
  add(item: Item): void;
  /** The first item that fits, also one that is there already; undefined after `ms`. */
  next(fits: (item: Item) => boolean, ms?: number): Promise<Item | undefined>;
  /** True once the list holds `count` items, false after `ms`. */
  reach(count: number, ms?: number): Promise<boolean>;
  /** True once `holds` says so, asked again with every item that is added; false after `ms`. */
  when(holds: () => boolean, ms?: number): Promise<boolean>;
};

/** How many turns of the event loop a wait goes on after its limit, to read what had arrived by then. */
const LAST_LOOK_TURNS = 20;

function watched<Item>(): Watched<Item> {
  const items: Item[] = [];
  const waiters = new Set<() => void>();
  const until = <Found>(probe: () => Found | undefined, ms: number): Promise<Found | undefined> =>
    new Promise((resolve) => {
      const check = (): void => {
        const found = probe();
        if (found === undefined) return;
        waiters.delete(check);
        clearTimeout(timer);
        resolve(found);
      };
      // A process that stood still, as on a machine that slept, finds this timer due before it has
      // read what arrived meanwhile: the event loop takes its input for a few more turns first.
      const lastLook = (turnsLeft: number): void => {
        if (!waiters.has(check)) return;
        if (turnsLeft > 0) {
          setImmediate(() => lastLook(turnsLeft - 1));
          return;
        }
        waiters.delete(check);
        resolve(probe());
      };
      const timer = setTimeout(() => lastLook(LAST_LOOK_TURNS), ms);
      waiters.add(check);
      check();
    });
  return {
    items,
    add(item) {
      items.push(item);
      for (const waiter of [...waiters]) waiter();
    },
    next: (fits, ms = 5000) => until(() => items.find(fits), ms),
    reach: async (count, ms = 5000) =>
      (await until(() => (items.length >= count ? true : undefined), ms)) === true,
    when: async (holds, ms = 5000) => (await until(() => (holds() ? true : undefined), ms)) === true,
  };
}

/** A logger that keeps its lines and lets a test wait for one. */
function logBook(): {
  lines: LogLine[];
  logger: Logger;
  next(pattern: RegExp): Promise<LogLine | undefined>;
} {
  const book = watched<LogLine>();
  const write =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      book.add(fields === undefined ? { level, message } : { level, message, fields });
    };
  return {
    lines: book.items,
    logger: { info: write('info'), warn: write('warn'), error: write('error') },
    next: (pattern) => book.next((line) => pattern.test(line.message)),
  };
}

/**
 * GET /gateway/bot as the adapter will hand it to the client: one request to the stand-in, and its
 * answer or the code its failure maps to. `token` is the token of the request.
 */
function askGatewayBot(
  fake: FakeDiscord,
  token: string = BOT_TOKEN,
): (signal: AbortSignal) => Promise<GatewayBotAnswer> {
  return async (signal) => {
    let response: Response;
    try {
      response = await fetch(`${fake.apiUrl}/gateway/bot`, {
        headers: { authorization: `Bot ${token}`, 'user-agent': USER_AGENT },
        redirect: 'manual',
        signal,
      });
    } catch {
      return { ok: false, code: 'unavailable' };
    }
    const text = await response.text();
    if (response.status === 401) return { ok: false, code: 'unauthorized' };
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      return Number.isFinite(seconds)
        ? { ok: false, code: 'rate_limited', retryAfterMs: seconds * 1000 }
        : { ok: false, code: 'rate_limited' };
    }
    if (response.status !== 200) return { ok: false, code: 'unavailable' };
    const body = JSON.parse(text) as {
      url: string;
      session_start_limit: { remaining: number; reset_after: number };
    };
    return {
      ok: true,
      url: body.url,
      sessionStartLimit: {
        remaining: body.session_start_limit.remaining,
        resetAfterMs: body.session_start_limit.reset_after,
      },
    };
  };
}

type Harness = {
  fake: FakeDiscord;
  gateway: DiscordGateway;
  dispatches: Watched<GatewayDispatch>;
  said: Watched<GatewayConnection>;
  log: ReturnType<typeof logBook>;
  /** Connections of the stand-in that a test silenced: the stand-in never sees them close. */
  silenced: number[];
  /** The signal of every call of the function for GET /gateway/bot. */
  signals: AbortSignal[];
};

type SetupOptions = {
  fake?: FakeDiscordOptions;
  client?: Partial<DiscordGatewayOptions>;
  timing?: Partial<GatewayTiming>;
  /**
   * The test makes the stand-in send the token back to the client, so the records of the stand-in
   * hold it by the test's own doing, and so may a dispatch that is handed on.
   */
  sendsTheTokenBack?: boolean;
};

/**
 * Everything a value says, as one text to search: what `inspect` shows of it with nothing left out,
 * and of an error and of each of its causes the name, the message, the stack and every property
 * of its own besides.
 */
function everything(value: unknown): string {
  const said = [
    inspect(value, {
      depth: null,
      showHidden: true,
      getters: true,
      maxArrayLength: null,
      maxStringLength: null,
    }),
  ];
  for (let error = value; error instanceof Error; error = error.cause) {
    const own = Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error as object, name)));
    said.push(error.name, error.message, error.stack ?? '', ...own);
  }
  return said.join('\n');
}

/** Whether a text holds the token of these tests, or one of its parts. */
function holdsToken(text: string): boolean {
  return [BOT_TOKEN, ...BOT_TOKEN_PARTS].some((part) => text.includes(part));
}

/**
 * A stand-in Discord and a client pointed at it. Teardown stops both and checks that every socket
 * really closed, that the stand-in did not fail inside itself, and that the token is nowhere but
 * where it belongs.
 */
async function setup(t: TestContext, options: SetupOptions = {}): Promise<Harness> {
  const fake = await new FakeDiscord({
    heartbeatIntervalMs: NO_HEARTBEATS_MS,
    identifyWindowMs: 0,
    ...options.fake,
  }).start();
  const log = logBook();
  const dispatches = watched<GatewayDispatch>();
  const said = watched<GatewayConnection>();
  const silenced: number[] = [];
  const signals: AbortSignal[] = [];
  const ask = options.client?.getGatewayBot ?? askGatewayBot(fake);
  const gateway = createDiscordGateway({
    token: () => BOT_TOKEN,
    intents: INTENTS,
    onDispatch: (dispatch) => dispatches.add(dispatch),
    onConnection: (connection) => said.add(connection),
    logger: log.logger,
    ...options.client,
    getGatewayBot: (signal) => {
      signals.push(signal);
      return ask(signal);
    },
    timing: { ...QUICK, ...options.timing },
  });
  t.after(async () => {
    await gateway.stop();
    const stillOpen = await fake.until(() => {
      const open = fake.openConnections().filter((connection) => !silenced.includes(connection.id));
      return open.length === 0 ? true : undefined;
    });
    const transcript = fake.transcript();
    await fake.stop();
    assert.equal(stillOpen, true, 'a socket was still open after stop()');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    const reasons = signals.map((signal): unknown => signal.reason);
    assert.equal(
      holdsToken(everything([log.lines, said.items, reasons])),
      false,
      'the token, or a part of it, was logged, said or handed to the function for GET /gateway/bot',
    );
    if (options.sendsTheTokenBack === true) return;
    assert.equal(
      holdsToken(JSON.stringify(dispatches.items)),
      false,
      'a dispatch that was handed on holds the token',
    );
    assert.equal(holdsToken(transcript), false, 'the token was sent where it does not belong');
  });
  return { fake, gateway, dispatches, said, log, silenced, signals };
}

/** What a promise rejected with; fails the test when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const settled = await promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  assert.ok('error' in settled, 'expected a rejection');
  return settled.error;
}

/** What became of a promise: its value, or what it rejected with. Never rejects itself. */
function settled(promise: Promise<unknown>): Promise<{ value: unknown } | { error: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

/** The sequence numbers of the dispatches that were handed on. */
function sequences(harness: Harness): number[] {
  return harness.dispatches.items.map((dispatch) => dispatch.s);
}

function contents(harness: Harness): unknown[] {
  return harness.dispatches.items
    .filter((dispatch) => dispatch.t === 'MESSAGE_CREATE')
    .map((dispatch) => (dispatch.d as { content?: unknown }).content);
}

/** The address of a loopback port nothing listens on. */
async function deadAddress(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `ws://127.0.0.1:${port}/`;
}

// ----------------------------------------------------------------------------- connecting

describe('Discord gateway client: connecting', () => {
  it(
    'asks GET /gateway/bot, opens the address it was handed with the version and the encoding, identifies, and reports who the bot is',
    LIMIT,
    async (t) => {
      const { fake, gateway, said, dispatches } = await setup(t);

      const identity = await gateway.start();
      await dispatches.reach(2);

      assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
      const [asked] = fake.calls(ROUTES.gatewayBot);
      const [connection] = fake.connections;
      const [identify] = fake.identifies;
      assert.ok(asked !== undefined && connection !== undefined && identify !== undefined);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1);
      assert.ok(asked.t <= connection.openedAt, 'the socket was opened before the limit was read');
      assert.equal(connection.path, '/gateway/');
      assert.deepEqual(connection.query, { v: '10', encoding: 'json' });
      assert.deepEqual(
        { ...identify, t: 0 },
        {
          t: 0,
          connId: 1,
          tokenKind: 'bot',
          intents: INTENTS,
          properties: { os: process.platform, browser: 'slack-agent-bridge', device: 'slack-agent-bridge' },
          outcome: 'ready',
          sessionId: fake.sessions[0]?.id,
          sessionStartsLeft: 999,
        },
      );
      assert.deepEqual(said.items, [{ state: 'connected', resumed: false }]);
      assert.deepEqual(
        dispatches.items.map((dispatch) => [dispatch.t, dispatch.s]),
        [
          ['READY', 1],
          ['GUILD_CREATE', 2],
        ],
      );
      assert.deepEqual(fake.refusedUpgrades, []);
    },
  );

  it(
    'sends nothing but the Identify until something is due, and the token as the first field of its data',
    LIMIT,
    async (t) => {
      const { fake, gateway } = await setup(t);

      await gateway.start();
      await fake.barrier();

      assert.deepEqual(
        fake.frames.map((frame) => frame.op),
        [OP.IDENTIFY],
      );
      assert.equal(Object.keys(fake.frames[0]?.d as object)[0], 'token');
      assert.ok((fake.frames[0]?.bytes ?? 0) <= 4096);
    },
  );

  it('hands on what happens in the server, in the order it happened', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, gateway, dispatches } = harness;
    await gateway.start();

    for (const text of ['one', 'two', 'three']) fake.owner.post(IDS.channel, text);
    await dispatches.reach(5);

    assert.deepEqual(contents(harness), ['one', 'two', 'three']);
    assert.deepEqual(sequences(harness), [1, 2, 3, 4, 5]);
  });

  it(
    'cannot leave the machine: the loopback guard of this file sees the socket of the client',
    LIMIT,
    async (t) => {
      // TEST-NET-1, reserved for documentation: even without the guard nothing real is there.
      const { gateway, log } = await setup(t, {
        client: {
          getGatewayBot: async () => ({
            ok: true,
            url: 'wss://192.0.2.1/',
            sessionStartLimit: { remaining: 1000, resetAfterMs: 0 },
          }),
        },
        timing: { reconnectMinMs: 5000, reconnectMaxMs: 5000 },
      });

      const starting = rejection(gateway.start());
      const line = await log.next(/socket error/);
      await gateway.stop();
      await starting;

      assert.ok(line !== undefined, 'the refused connection was not reported');
      assert.deepEqual(blockedConnections.splice(0), [{ host: '192.0.2.1', port: 443 }]);
    },
  );

  it(
    'refuses a gateway address that would carry the token unencrypted to another host, before any connection',
    LIMIT,
    async (t) => {
      const { fake, gateway, log } = await setup(t, {
        client: {
          getGatewayBot: async () => ({
            ok: true,
            url: 'ws://gateway.example.com/',
            sessionStartLimit: { remaining: 1000, resetAfterMs: 0 },
          }),
        },
      });

      const starting = rejection(gateway.start());
      const line = await log.next(/an address the token must not travel to/);
      await gateway.stop();
      await starting;

      assert.ok(line !== undefined);
      assert.deepEqual(blockedConnections, [], 'a connection was tried');
      assert.equal(fake.connections.length, 0);
      assert.throws(
        () =>
          createDiscordGateway({
            token: () => BOT_TOKEN,
            intents: INTENTS,
            getGatewayBot: askGatewayBot(fake),
            onDispatch: () => {},
            logger: log.logger,
            gatewayUrl: 'ws://gateway.example.com/',
          }),
        /gatewayUrl must be a URL that uses wss/,
      );
    },
  );

  it('does not follow a redirect of the gateway address', LIMIT, async (t) => {
    const harness = await setup(t, { timing: { reconnectMinMs: 5000, reconnectMaxMs: 5000 } });
    const { fake, log } = harness;
    // The stand-in cannot answer an attempt to open with a Location, so a server of the test does.
    const redirector = http.createServer();
    const upgrades: string[] = [];
    redirector.on('upgrade', (request, socket) => {
      upgrades.push(request.url ?? '');
      const location = fake.gatewayAddress.replace('ws://', 'http://');
      socket.end(
        `HTTP/1.1 302 Found\r\nLocation: ${location}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => redirector.close(() => resolve())));
    fake.gatewayUrl = `ws://127.0.0.1:${(redirector.address() as AddressInfo).port}/`;

    const starting = rejection(harness.gateway.start());
    const line = await log.next(/socket error/);
    await fake.barrier();
    await harness.gateway.stop();
    await starting;

    assert.deepEqual(upgrades, ['/?v=10&encoding=json']);
    assert.deepEqual(line?.fields, { what: 'HTTP 302' });
    assert.equal(fake.connections.length, 0, 'the redirect was followed');
    assert.deepEqual(fake.refusedUpgrades, []);
  });
});

// ----------------------------------------------------------------------------- heartbeats

describe('Discord gateway client: heartbeats', () => {
  it(
    'sends the first within one interval, then one in every interval, each with the last sequence number',
    LIMIT,
    async (t) => {
      const interval = 250;
      const { fake, gateway, dispatches } = await setup(t, {
        fake: { heartbeatIntervalMs: interval },
        client: { random: () => 0.5 },
      });
      await gateway.start();
      await dispatches.reach(2);
      const hello = fake.sent.find((frame) => frame.op === OP.HELLO);

      const first = await fake.waitForHeartbeats(1);
      fake.owner.post(IDS.channel, 'between two heartbeats');
      await dispatches.reach(3);
      const three = await fake.waitForHeartbeats(3);

      assert.ok(hello !== undefined && first !== undefined && three !== undefined);
      const times = three.map((heartbeat) => heartbeat.t);
      assert.ok(
        (times[0] ?? 0) - hello.t <= interval + 250,
        'the first heartbeat came later than one interval',
      );
      for (const [index, at] of times.entries()) {
        if (index === 0) continue;
        const gap = at - (times[index - 1] ?? 0);
        assert.ok(gap >= interval - 30, `two heartbeats were ${gap} ms apart`);
        assert.ok(gap <= interval + 750, `two heartbeats were ${gap} ms apart`);
      }
      assert.deepEqual(
        three.slice(0, 3).map((heartbeat) => heartbeat.seq),
        [2, 3, 3],
      );
      assert.ok(three.every((heartbeat) => heartbeat.acknowledged));
      assert.equal(
        fake.connections.length,
        1,
        'a connection whose heartbeats were acknowledged was given up',
      );
    },
  );

  it('answers a Heartbeat of the gateway at once', LIMIT, async (t) => {
    const { fake, gateway, dispatches } = await setup(t);
    await gateway.start();
    await dispatches.reach(2);

    fake.requestHeartbeat();
    const heartbeats = await fake.waitForHeartbeats(1, 2000);

    assert.deepEqual(
      heartbeats?.map((heartbeat) => heartbeat.seq),
      [2],
    );
  });
});

// ----------------------------------------------------------------------------- resuming

describe('Discord gateway client: resuming', () => {
  it(
    'Reconnect: resumes on the address READY named, with the same query, and costs no session start',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, gateway, said, dispatches } = harness;
      await gateway.start();
      await dispatches.reach(2);

      fake.sendReconnect();
      fake.owner.post(IDS.channel, 'while the client reconnects');
      const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);
      await dispatches.reach(4);

      assert.ok(resumed !== undefined, 'the session was not resumed');
      assert.deepEqual(
        fake.connections.map((connection) => connection.path),
        ['/gateway/', '/resume'],
      );
      assert.deepEqual(fake.connections[1]?.query, { v: '10', encoding: 'json' });
      assert.deepEqual(
        fake.resumes.map((resume) => [resume.tokenKind, resume.sessionId, resume.outcome]),
        [['bot', fake.identifies[0]?.sessionId, 'resumed']],
      );
      assert.equal(fake.identifies.length, 1);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1, 'a resume asked for the session start limit');
      assert.equal(fake.sessionStartLimit.remaining, 999);
      assert.deepEqual(said.items, [
        { state: 'connected', resumed: false },
        { state: 'reconnecting' },
        { state: 'connected', resumed: true },
      ]);
      assert.deepEqual(sequences(harness), [1, 2, 3, 4]);
      assert.deepEqual(contents(harness), ['while the client reconnects']);
      assert.equal(dispatches.items.filter((dispatch) => dispatch.t === 'RESUMED').length, 1);
    },
  );

  it(
    'a connection that is cut is resumed, and what happened meanwhile is handed on in order, each once',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, gateway, dispatches } = harness;
      await gateway.start();
      fake.owner.post(IDS.channel, 'before');
      await dispatches.reach(3);

      fake.cutConnection();
      for (const text of ['during one', 'during two', 'during three']) fake.owner.post(IDS.channel, text);
      await fake.waitForResumes(1);
      fake.owner.post(IDS.channel, 'after');
      await dispatches.reach(8);

      assert.deepEqual(
        fake.resumes.map((resume) => [resume.seq, resume.outcome, resume.replayed]),
        [[3, 'resumed', 3]],
      );
      assert.deepEqual(contents(harness), ['before', 'during one', 'during two', 'during three', 'after']);
      assert.deepEqual(sequences(harness), [1, 2, 3, 4, 5, 6, 7, 8]);
    },
  );

  it('hands on once what a gateway replays from further back than it was asked to', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, gateway, dispatches, said } = harness;
    await gateway.start();
    fake.owner.post(IDS.channel, 'seen');
    await dispatches.reach(3);
    const message = (content: string): object => ({ id: IDS.channel, channel_id: IDS.channel, content });
    fake.onFrame((frame, socket, next) => {
      if (frame.op !== OP.RESUME) {
        next();
        return;
      }
      socket.send({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: IDS.guild } });
      socket.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: message('seen, sent again') });
      socket.send({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: message('missed') });
      socket.send({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: message('missed, sent twice') });
      socket.send({ op: 0, t: 'RESUMED', s: 5, d: {} });
    });

    fake.cutConnection();
    await said.next((connection) => connection.state === 'connected' && connection.resumed);

    assert.deepEqual(contents(harness), ['seen', 'missed']);
    assert.deepEqual(sequences(harness), [1, 2, 3, 4, 5]);
  });

  it('Invalid Session with true: resumes on a new connection', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();

    fake.sendInvalidSession(true);
    const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);

    assert.ok(resumed !== undefined);
    assert.equal(fake.identifies.length, 1);
    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['resumed'],
    );
    assert.equal(fake.connections.length, 2);
  });

  it(
    'Invalid Session with false: reads the limit again and identifies anew, and says that the session is new',
    LIMIT,
    async (t) => {
      const { fake, gateway, said, dispatches } = await setup(t);
      await gateway.start();
      await dispatches.reach(2);

      fake.sendInvalidSession(false);
      await said.reach(3);
      await dispatches.reach(4);

      assert.deepEqual(said.items, [
        { state: 'connected', resumed: false },
        { state: 'reconnecting' },
        { state: 'connected', resumed: false },
      ]);
      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [
          ['ready', 999],
          ['ready', 998],
        ],
      );
      assert.equal(fake.resumes.length, 0);
      const asked = fake.calls(ROUTES.gatewayBot);
      assert.equal(asked.length, 2);
      assert.ok(
        (asked[1]?.t ?? 0) <= (fake.identifies[1]?.t ?? 0),
        'the second Identify went out before the limit was read',
      );
      assert.deepEqual(
        fake.connections.map((connection) => connection.path),
        ['/gateway/', '/gateway/'],
      );
      assert.deepEqual(
        dispatches.items.map((dispatch) => [dispatch.t, dispatch.s]),
        [
          ['READY', 1],
          ['GUILD_CREATE', 2],
          ['READY', 1],
          ['GUILD_CREATE', 2],
        ],
      );
    },
  );

  it(
    'a session the gateway no longer has: the Resume is answered by Invalid Session, and an Identify follows',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t);
      await gateway.start();

      fake.invalidateSession();
      fake.cutConnection();
      await said.reach(3);

      assert.deepEqual(
        fake.resumes.map((resume) => resume.outcome),
        ['invalid_session'],
      );
      assert.deepEqual(
        fake.identifies.map((identify) => identify.outcome),
        ['ready', 'ready'],
      );
      assert.deepEqual(said.items.at(-1), { state: 'connected', resumed: false });
    },
  );

  it(
    'close codes 4007 and 4009 end the session: no Resume is tried, an Identify follows',
    LIMIT,
    async (t) => {
      for (const code of [4007, 4009]) {
        const { fake, gateway, said } = await setup(t);
        await gateway.start();

        fake.closeConnection(code);
        await said.reach(3);

        assert.equal(fake.resumes.length, 0, `close code ${code}`);
        assert.deepEqual(
          fake.identifies.map((identify) => identify.outcome),
          ['ready', 'ready'],
          `close code ${code}`,
        );
        await gateway.stop();
      }
    },
  );

  it('a close code that allows a reconnect is followed by a Resume', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();

    for (const code of [4000, 4008, 1001]) {
      const resumes = fake.resumes.length;
      fake.closeConnection(code);
      await fake.waitForResumes(resumes + 1);
    }
    await said.next((connection) => connection.state === 'connected' && connection.resumed);

    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['resumed', 'resumed', 'resumed'],
    );
    assert.equal(fake.identifies.length, 1);
  });

  it('resumes on the first address when READY names one the token must not travel to', LIMIT, async (t) => {
    const { fake, gateway, said, log } = await setup(t);
    fake.resumeGatewayUrl = 'ws://resume.example.com/';
    await gateway.start();

    fake.sendReconnect();
    const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);

    assert.ok(resumed !== undefined);
    assert.deepEqual(
      fake.connections.map((connection) => connection.path),
      ['/gateway/', '/gateway/'],
    );
    assert.deepEqual(blockedConnections, []);
    assert.ok(
      log.lines.some((line) => /READY names no address for a resume that is accepted/.test(line.message)),
    );
  });

  it('takes the first address in its turn when nothing answers at the one READY named', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    fake.resumeGatewayUrl = await deadAddress();
    await gateway.start();

    fake.sendReconnect();
    const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);

    assert.ok(resumed !== undefined);
    assert.deepEqual(
      fake.connections.map((connection) => connection.path),
      ['/gateway/', '/gateway/'],
    );
    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['resumed'],
    );
    assert.equal(fake.identifies.length, 1);
  });

  it('gives the session up after three Resumes that led to nothing, and identifies', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();
    for (let answer = 0; answer < 3; answer += 1) fake.nextResume({ close: 4000 });

    fake.sendReconnect();
    await said.next((connection) => connection !== said.items[0] && connection.state === 'connected');

    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['closed', 'closed', 'closed'],
    );
    assert.deepEqual(
      fake.identifies.map((identify) => identify.outcome),
      ['ready', 'ready'],
    );
    assert.deepEqual(said.items.at(-1), { state: 'connected', resumed: false });
  });
});

// ----------------------------------------------------------------------------- the budget

describe('Discord gateway client: the budget of session starts', () => {
  it('reads the limit before every Identify', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();

    fake.sendInvalidSession(false);
    await said.reach(3);
    fake.sendInvalidSession(false);
    await said.reach(5);

    const asked = fake.calls(ROUTES.gatewayBot).map((request) => request.t);
    const identified = fake.identifies.map((identify) => identify.t);
    assert.equal(asked.length, 3);
    assert.equal(identified.length, 3);
    // Each Identify has a reading of its own in front of it: no two share one.
    for (const [index, at] of identified.entries()) {
      assert.ok(
        (asked[index] ?? Number.POSITIVE_INFINITY) <= at,
        `Identify ${index + 1} went out before its reading`,
      );
      if (index > 0)
        assert.ok(
          (asked[index] ?? 0) >= (identified[index - 1] ?? 0),
          `Identify ${index + 1} used an old reading`,
        );
    }
    assert.deepEqual(
      fake.identifies.map((identify) => identify.sessionStartsLeft),
      [999, 998, 997],
    );
  });

  it(
    'with 500 to 899 left it says that it waits thirty seconds, and opens nothing meanwhile',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t);
      fake.setSessionStarts({ remaining: 700 });
      const startedAt = Date.now();

      const starting = rejection(gateway.start());
      const waiting = await said.next((connection) => connection.state === 'waiting');
      await fake.barrier();
      const opened = fake.connections.length;
      await gateway.stop();
      const error = await starting;

      assert.ok(waiting !== undefined && waiting.state === 'waiting');
      assert.equal(waiting.remaining, 700);
      assert.ok(waiting.until >= startedAt + 30_000, 'the wait is shorter than thirty seconds');
      assert.ok(waiting.until <= Date.now() + 30_000);
      assert.equal(opened, 0, 'a socket was opened while the client waited');
      assert.equal(fake.identifies.length, 0);
      assert.match(String((error as Error).message), /^the Discord gateway client was stopped$/);
      assert.equal(fake.sessionStartLimit.remaining, 700);
    },
  );

  it('with 100 to 499 left it says that it waits five minutes', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    fake.setSessionStarts({ remaining: 100 });
    const startedAt = Date.now();

    const starting = rejection(gateway.start());
    const waiting = await said.next((connection) => connection.state === 'waiting');
    await gateway.stop();
    await starting;

    assert.ok(waiting !== undefined && waiting.state === 'waiting');
    assert.equal(waiting.remaining, 100);
    assert.ok(waiting.until >= startedAt + 300_000);
    assert.ok(waiting.until <= Date.now() + 300_000);
    assert.equal(fake.identifies.length, 0);
  });

  it(
    'below 100 it does not identify until the limit has reset, says so, and identifies then',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t);
      fake.setSessionStarts({ remaining: 99, resetAfterMs: 300 });
      const startedAt = Date.now();

      await gateway.start();

      const [first, second] = fake.calls(ROUTES.gatewayBot);
      assert.ok(first !== undefined && second !== undefined);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 2);
      assert.ok(second.t - first.t >= 280, `the limit was read again after ${second.t - first.t} ms`);
      const [waiting, ...rest] = said.items;
      assert.ok(waiting !== undefined && waiting.state === 'waiting');
      assert.equal(waiting.remaining, 99);
      assert.ok(waiting.until >= startedAt + 300 && waiting.until <= Date.now());
      assert.deepEqual(rest, [{ state: 'reconnecting' }, { state: 'connected', resumed: false }]);
      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [['ready', 999]],
      );
      assert.equal(fake.tokenWasReset, false);
    },
  );

  it(
    'leaves the time of one Identify between two, so the second is not answered by Invalid Session',
    LIMIT,
    async (t) => {
      // The five seconds of Discord and the five and a half of the client, both made small.
      const { fake, gateway, said } = await setup(t, {
        fake: { identifyWindowMs: 300 },
        timing: { identifySpacingMs: 350 },
      });
      await gateway.start();

      fake.sendInvalidSession(false);
      await said.reach(3);

      assert.deepEqual(
        fake.identifies.map((identify) => identify.outcome),
        ['ready', 'ready'],
      );
      const [first, second] = fake.identifies;
      assert.ok(first !== undefined && second !== undefined);
      assert.ok(second.t - first.t >= 340, `two Identifies were ${second.t - first.t} ms apart`);
      assert.equal(fake.sessionStartLimit.remaining, 998);
    },
  );
});

// ----------------------------------------------------------------------------- attempts

describe('Discord gateway client: one attempt after another', () => {
  it(
    'keeps asking while GET /gateway/bot fails, each time after a longer wait, and connects when it answers',
    LIMIT,
    async (t) => {
      const { fake, gateway } = await setup(t, { timing: { reconnectMinMs: 60, reconnectMaxMs: 300 } });
      fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
      fake.script(ROUTES.gatewayBot, () => answers.notJson());
      fake.script(ROUTES.gatewayBot, () => answers.reset());

      await gateway.start();

      const times = fake.calls(ROUTES.gatewayBot).map((request) => request.t);
      assert.equal(times.length, 4);
      const gaps = times.slice(1).map((at, index) => at - (times[index] ?? 0));
      // Between half and the whole of 60 ms doubled once per failure, at most 300 ms.
      for (const [index, least] of [60, 120, 150].entries()) {
        assert.ok((gaps[index] ?? 0) >= least - 20, `attempt ${index + 2} came after ${gaps[index]} ms`);
      }
      assert.equal(fake.identifies.length, 1);
      assert.deepEqual(fake.pendingScripts(), []);
    },
  );

  it('waits out a rate limit of GET /gateway/bot', LIMIT, async (t) => {
    const { fake, gateway } = await setup(t);
    fake.script(ROUTES.gatewayBot, () => answers.rateLimited({ retryAfter: 0.4, header: 0.4 }));

    await gateway.start();

    const [first, second] = fake.calls(ROUTES.gatewayBot);
    assert.ok(first !== undefined && second !== undefined);
    assert.ok(second.t - first.t >= 380, `asked again after ${second.t - first.t} ms`);
  });

  it('asks again and opens again when a socket cannot be opened', LIMIT, async (t) => {
    const { fake, gateway, log } = await setup(t);
    fake.nextUpgrade({ status: 503 });
    fake.nextUpgrade('reset');

    await gateway.start();

    assert.deepEqual(
      fake.refusedUpgrades.map((refused) => refused.why),
      ['status 503', 'reset'],
    );
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 3);
    assert.equal(fake.identifies.length, 1);
    assert.deepEqual(
      log.lines.filter((line) => /socket error/.test(line.message)).map((line) => line.fields),
      [{ what: 'HTTP 503' }, { what: 'ECONNRESET' }],
    );
  });

  it('gives up a socket that is never opened, and one that never says Hello', LIMIT, async (t) => {
    const { fake, gateway, log } = await setup(t, { timing: { helloTimeoutMs: 150 } });
    fake.nextUpgrade('hang');
    fake.helloOnConnect = false;
    fake.onConnect((socket, next) => {
      // The first socket that opens gets no Hello; the next one gets it again.
      if (socket.id > 1) fake.helloOnConnect = true;
      next();
    });

    await gateway.start();

    assert.deepEqual(
      log.lines.filter((line) => /did not say Hello/.test(line.message)).map((line) => line.fields),
      [{ opened: false }, { opened: true }],
    );
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [
        [1006, 'client'],
        [undefined, undefined],
      ],
    );
    assert.equal(fake.identifies.length, 1);
  });

  it(
    'gives up an Identify that is not answered, and identifies again after reading the limit',
    LIMIT,
    async (t) => {
      const { fake, gateway } = await setup(t, { timing: { readyTimeoutMs: 150 } });
      fake.nextIdentify('unanswered');

      await gateway.start();

      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [
          ['unanswered', 999],
          ['ready', 998],
        ],
      );
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 2);
    },
  );

  it(
    'waits for a READY that comes late while its heartbeats are acknowledged: one Identify, one connection',
    LIMIT,
    async (t) => {
      // documented: events/gateway (Sending Heartbeats): in an outage the gateway acknowledges
      // heartbeats and "will eventually respond and issue a session once it's able to".
      const interval = 60;
      const { fake, gateway, said } = await setup(t, {
        fake: { heartbeatIntervalMs: interval },
        timing: { readyTimeoutMs: 10_000 },
      });
      let answer: (() => void) | undefined;
      fake.onFrame((frame, _socket, next) => {
        if (frame.op === OP.IDENTIFY) answer = next;
        else next();
      });

      const starting = gateway.start();
      const beats = await fake.waitForHeartbeats(5);
      const before = { connections: fake.connections.length, said: [...said.items] };
      answer?.();
      const identity = await starting;

      assert.ok(beats !== undefined, 'the client stopped sending heartbeats while it waited');
      assert.ok(beats.every((beat) => beat.acknowledged && beat.seq === null));
      assert.deepEqual(before, { connections: 1, said: [] });
      assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
      assert.equal(fake.connections.length, 1, 'the client gave the connection up');
      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [['ready', 999]],
      );
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1);
    },
  );

  it('waits before the attempt that follows a connection that did not last', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t, {
      timing: { stableAfterMs: 60_000, reconnectMinMs: 200, reconnectMaxMs: 400 },
    });
    await gateway.start();

    fake.cutConnection();
    await said.next((connection) => connection.state === 'connected' && connection.resumed);

    const [first, second] = fake.connections;
    assert.ok(first?.closedAt !== undefined && second !== undefined);
    assert.ok(
      second.openedAt - first.closedAt >= 190,
      `reconnected after ${second.openedAt - first.closedAt} ms`,
    );
  });
});

// ----------------------------------------------------------------------------- the end

describe('Discord gateway client: ending for good', () => {
  it(
    'a token that GET /gateway/bot refuses ends the client before any socket is opened',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t);
      fake.botToken = 'the-stand-in-was-given-another-token';

      const error = await rejection(gateway.start());
      await fake.barrier();

      assert.ok(error instanceof GatewayEndedError);
      assert.deepEqual([error.reason, error.closeCode], ['token_refused', undefined]);
      assert.deepEqual(said.items, [{ state: 'ended', reason: 'token_refused' }]);
      assert.equal(fake.connections.length, 0);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1);
    },
  );

  it('a token the gateway refuses ends the client: close code 4004', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t, { client: { token: () => `Bot ${BOT_TOKEN}` } });

    const error = await rejection(gateway.start());
    await fake.waitForNoConnections();
    await fake.barrier();

    assert.ok(error instanceof GatewayEndedError);
    assert.deepEqual([error.reason, error.closeCode], ['token_refused', 4004]);
    assert.equal(error.message, 'Discord refused the bot token (close code 4004)');
    assert.deepEqual(said.items, [{ state: 'ended', reason: 'token_refused', closeCode: 4004 }]);
    assert.deepEqual(
      fake.identifies.map((identify) => [identify.tokenKind, identify.closeCode]),
      [['other', 4004]],
    );
    assert.equal(fake.connections.length, 1, 'the client connected again after the refusal');
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 1);
  });

  it(
    'an intent that is not switched on for the application ends the client: close code 4014',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t, { client: { intents: INTENTS | INTENT.GUILD_MEMBERS } });

      const error = await rejection(gateway.start());
      await fake.barrier();

      assert.ok(error instanceof GatewayEndedError);
      assert.deepEqual([error.reason, error.closeCode], ['intents_not_allowed', 4014]);
      assert.deepEqual(said.items, [{ state: 'ended', reason: 'intents_not_allowed', closeCode: 4014 }]);
      assert.equal(fake.connections.length, 1);
      assert.equal(fake.identifies[0]?.intents, INTENTS | INTENT.GUILD_MEMBERS);
    },
  );

  it('an intent that is none ends the client: close code 4013', LIMIT, async (t) => {
    const { fake, gateway } = await setup(t, { client: { intents: INTENTS | (1 << 27) } });

    const error = await rejection(gateway.start());

    assert.ok(error instanceof GatewayEndedError);
    assert.deepEqual([error.reason, error.closeCode], ['close_code', 4013]);
    assert.equal(fake.identifies[0]?.closeCode, 4013);
  });

  it('every other close code that forbids a reconnect ends the client', LIMIT, async (t) => {
    for (const code of [4010, 4011, 4012]) {
      const { fake, gateway, said } = await setup(t);
      fake.nextIdentify({ close: code });

      const error = await rejection(gateway.start());
      await fake.barrier();

      assert.ok(error instanceof GatewayEndedError, `close code ${code}`);
      assert.deepEqual([error.reason, error.closeCode], ['close_code', code]);
      assert.deepEqual(said.items, [{ state: 'ended', reason: 'close_code', closeCode: code }]);
      assert.equal(fake.connections.length, 1, `close code ${code}: the client connected again`);
    }
  });

  it('says so when the gateway refuses the token of a Resume, long after the start', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();

    fake.botToken = 'the-token-was-reset-meanwhile';
    fake.cutConnection();
    await said.next((connection) => connection.state === 'ended');
    await fake.barrier();

    assert.deepEqual(said.items, [
      { state: 'connected', resumed: false },
      { state: 'reconnecting' },
      { state: 'ended', reason: 'token_refused', closeCode: 4004 },
    ]);
    assert.deepEqual(
      fake.resumes.map((resume) => [resume.tokenKind, resume.closeCode]),
      [['other', 4004]],
    );
    assert.equal(fake.connections.length, 2);
  });
});

// ----------------------------------------------------------------------------- the token

/** One failure the stand-in is made to play, and how a test knows that the client has met it. */
type Failure = {
  name: string;
  setup?: SetupOptions;
  /** What the stand-in is told before the client is started. */
  arrange?(harness: Harness): void;
  /** What the stand-in is made to do in the session of the client, once READY has come. */
  act?(harness: Harness): void | Promise<void>;
  /** True once the client has met the failure and has dealt with it. */
  met(harness: Harness): Promise<boolean>;
};

/** The client has been connected this many times: once by its start, again after each loss. */
const connectedTimes =
  (count: number) =>
  (harness: Harness): Promise<boolean> =>
    harness.said.when(
      () => harness.said.items.filter((connection) => connection.state === 'connected').length >= count,
    );

const endedForGood = (harness: Harness): Promise<boolean> =>
  harness.said.when(() => harness.said.items.some((connection) => connection.state === 'ended'));

const logged =
  (pattern: RegExp) =>
  async (harness: Harness): Promise<boolean> =>
    (await harness.log.next(pattern)) !== undefined;

const heartbeatCame = async (harness: Harness): Promise<boolean> =>
  (await harness.fake.waitForHeartbeats(1)) !== undefined;

/** The close codes of the documentation and the two a client may send itself, each with what follows. */
const CLOSES: [number, 'again' | 'the end'][] = [
  [1000, 'again'],
  [1001, 'again'],
  [4000, 'again'],
  [4001, 'again'],
  [4002, 'again'],
  [4003, 'again'],
  [4004, 'the end'],
  [4005, 'again'],
  [4007, 'again'],
  [4008, 'again'],
  [4009, 'again'],
  [4010, 'the end'],
  [4011, 'the end'],
  [4012, 'the end'],
  [4013, 'the end'],
  [4014, 'the end'],
];

/** Every failure the stand-in can be made to play for a gateway client. */
const FAILURES: Failure[] = [
  // ---- GET /gateway/bot
  ...(
    [
      ['a 403 with a code', () => answers.error(403, 50001)],
      ['a 404', () => answers.status(404)],
      ['a 500', () => answers.serverError(500)],
      ['a 503', () => answers.serverError(503)],
      ['a 502 that is no JSON', () => answers.notJson(502)],
      ['a 200 that is no JSON', () => answers.notJson(200)],
      ['a 200 in another shape', () => answers.json(200, { url: 7 })],
      ['a redirect', () => answers.redirect('http://127.0.0.1:1/elsewhere')],
      ['a reset connection', () => answers.reset()],
      ['an answer that is cut off', () => answers.cut(answers.json(200, { url: 'ws://127.0.0.1:1/' }), 10)],
      [
        'a rate limit of the route',
        () => answers.rateLimited({ scope: 'user', retryAfter: 0.05, header: 0.05 }),
      ],
      [
        'a rate limit of all requests',
        () => answers.rateLimited({ scope: 'global', retryAfter: 0.05, header: 0.05 }),
      ],
      [
        'a rate limit that is shared',
        () => answers.rateLimited({ scope: 'shared', retryAfter: 0.05, header: 0.05 }),
      ],
      ['a rate limit that names no time', () => answers.rateLimited({ header: null, inBody: null })],
    ] as const
  ).map(
    ([name, answer]): Failure => ({
      name: `GET /gateway/bot answers ${name}`,
      arrange: ({ fake }) => fake.script(ROUTES.gatewayBot, answer),
      met: connectedTimes(1),
    }),
  ),
  {
    name: 'GET /gateway/bot is never answered',
    setup: { timing: { askTimeoutMs: 150 } },
    arrange: ({ fake }) => fake.script(ROUTES.gatewayBot, () => answers.hang()),
    met: connectedTimes(1),
  },
  {
    name: 'GET /gateway/bot answers 401',
    arrange: ({ fake }) => fake.script(ROUTES.gatewayBot, () => answers.error(401, 0, '401: Unauthorized')),
    met: endedForGood,
  },
  {
    name: 'GET /gateway/bot refuses the token',
    arrange: ({ fake }) => {
      fake.botToken = 'the-stand-in-was-given-another-token';
    },
    met: endedForGood,
  },
  {
    name: 'the function for GET /gateway/bot rejects with an error that holds the token',
    setup: {
      client: {
        getGatewayBot: () =>
          Promise.reject(new Error(`the request with ${BOT_TOKEN} failed`, { cause: BOT_TOKEN })),
      },
    },
    met: logged(/the function for GET \/gateway\/bot failed/),
  },
  // ---- opening the socket
  ...[401, 403, 404, 500, 503].map(
    (status): Failure => ({
      name: `the attempt to open the socket is refused with ${status}`,
      arrange: ({ fake }) => fake.nextUpgrade({ status }),
      met: connectedTimes(1),
    }),
  ),
  {
    name: 'the attempt to open the socket is reset',
    arrange: ({ fake }) => fake.nextUpgrade('reset'),
    met: connectedTimes(1),
  },
  {
    name: 'the attempt to open the socket is never answered',
    setup: { timing: { helloTimeoutMs: 150 } },
    arrange: ({ fake }) => fake.nextUpgrade('hang'),
    met: connectedTimes(1),
  },
  {
    name: 'the gateway says no Hello',
    setup: { timing: { helloTimeoutMs: 150 } },
    arrange: ({ fake }) => {
      fake.helloOnConnect = false;
    },
    met: logged(/did not say Hello/),
  },
  // ---- the Identify
  {
    name: 'the Identify is never answered',
    setup: { timing: { readyTimeoutMs: 150 } },
    arrange: ({ fake }) => fake.nextIdentify('unanswered'),
    met: connectedTimes(1),
  },
  {
    name: 'the Identify is answered by Invalid Session that may be resumed',
    arrange: ({ fake }) => fake.nextIdentify({ invalidSession: true }),
    met: connectedTimes(1),
  },
  {
    name: 'the Identify is answered by Invalid Session',
    arrange: ({ fake }) => fake.nextIdentify({ invalidSession: false }),
    met: connectedTimes(1),
  },
  {
    name: 'the Identify is answered by Reconnect',
    arrange: ({ fake }) => fake.nextIdentify({ reconnect: true }),
    met: connectedTimes(1),
  },
  ...CLOSES.map(
    ([code, then]): Failure => ({
      name: `the Identify is answered by a close with ${code}`,
      arrange: ({ fake }) => fake.nextIdentify({ close: code }),
      met: then === 'again' ? connectedTimes(1) : endedForGood,
    }),
  ),
  {
    name: 'the gateway refuses the token of the Identify',
    setup: { client: { token: () => `Bot ${BOT_TOKEN}` } },
    met: endedForGood,
  },
  {
    name: 'an intent of the Identify is not switched on',
    setup: { client: { intents: INTENTS | INTENT.GUILD_MEMBERS } },
    met: endedForGood,
  },
  {
    name: 'an intent of the Identify is none',
    setup: { client: { intents: INTENTS | (1 << 27) } },
    met: endedForGood,
  },
  {
    name: 'there is no token to read',
    setup: { client: { token: () => '' } },
    met: endedForGood,
  },
  {
    name: 'the function for the token throws an error that holds the token',
    setup: {
      client: {
        token: () => {
          throw new Error(`the store could not read ${BOT_TOKEN}`, { cause: BOT_TOKEN });
        },
      },
    },
    met: endedForGood,
  },
  // ---- the Resume
  {
    name: 'the Resume is never answered',
    setup: { timing: { readyTimeoutMs: 150 } },
    act: ({ fake }) => {
      fake.nextResume('unanswered');
      fake.cutConnection();
    },
    met: connectedTimes(2),
  },
  ...(
    [
      ['Invalid Session that may be resumed', { invalidSession: true }],
      ['Invalid Session', { invalidSession: false }],
      ['Reconnect', { reconnect: true }],
    ] as const
  ).map(
    ([name, answer]): Failure => ({
      name: `the Resume is answered by ${name}`,
      act: ({ fake }) => {
        fake.nextResume(answer);
        fake.cutConnection();
      },
      met: connectedTimes(2),
    }),
  ),
  ...CLOSES.map(
    ([code, then]): Failure => ({
      name: `the Resume is answered by a close with ${code}`,
      act: ({ fake }) => {
        fake.nextResume({ close: code });
        fake.cutConnection();
      },
      met: then === 'again' ? connectedTimes(2) : endedForGood,
    }),
  ),
  {
    name: 'the gateway refuses the token of the Resume',
    act: ({ fake }) => {
      fake.botToken = 'the-token-was-reset-meanwhile';
      fake.cutConnection();
    },
    met: endedForGood,
  },
  {
    name: 'the session of the Resume is gone',
    act: ({ fake }) => {
      fake.invalidateSession();
      fake.cutConnection();
    },
    met: connectedTimes(2),
  },
  // ---- in a session
  { name: 'the gateway sends Reconnect', act: ({ fake }) => fake.sendReconnect(), met: connectedTimes(2) },
  {
    name: 'the gateway sends Invalid Session that may be resumed',
    act: ({ fake }) => fake.sendInvalidSession(true),
    met: connectedTimes(2),
  },
  {
    name: 'the gateway sends Invalid Session',
    act: ({ fake }) => fake.sendInvalidSession(false),
    met: connectedTimes(2),
  },
  {
    name: 'the gateway asks for a heartbeat',
    act: ({ fake }) => fake.requestHeartbeat(),
    met: heartbeatCame,
  },
  ...CLOSES.map(
    ([code, then]): Failure => ({
      name: `the gateway closes a session with ${code}`,
      act: ({ fake }) => fake.closeConnection(code, { reason: 'the reason of the close' }),
      met: then === 'again' ? connectedTimes(2) : endedForGood,
    }),
  ),
  { name: 'the connection is cut', act: ({ fake }) => fake.cutConnection(), met: connectedTimes(2) },
  {
    name: 'the connection is reset',
    act: ({ fake }) => fake.cutConnection({ reset: true }),
    met: connectedTimes(2),
  },
  {
    name: 'the gateway goes silent',
    setup: { fake: { heartbeatIntervalMs: 80 } },
    act: (harness) => {
      harness.fake.silence(1);
      harness.silenced.push(1);
    },
    met: connectedTimes(2),
  },
  {
    name: 'the gateway acknowledges no heartbeat, and completes no close',
    setup: { fake: { heartbeatIntervalMs: 80 } },
    act: async ({ fake }) => {
      fake.ackHeartbeats = false;
      fake.neverCompleteClose(1);
      await fake.waitForConnections(2);
      fake.ackHeartbeats = true;
    },
    met: connectedTimes(2),
  },
  {
    name: 'no session start is left when the session ends',
    act: ({ fake }) => {
      fake.setSessionStarts({ remaining: 0, resetAfterMs: 60_000 });
      fake.sendInvalidSession(false);
    },
    met: (harness) => harness.said.when(() => harness.said.items.some((said) => said.state === 'waiting')),
  },
  {
    name: 'the gateway sends a text frame that is no JSON',
    act: ({ fake }) => fake.sendRaw('<html>502 Bad Gateway</html>'),
    met: logged(/a frame that is no payload/),
  },
  {
    name: 'the gateway sends a binary frame',
    act: ({ fake }) => {
      fake.sendRaw(new Uint8Array([0, 1, 2, 255]));
      fake.requestHeartbeat();
    },
    met: heartbeatCame,
  },
  {
    name: 'the gateway sends an opcode nobody knows',
    act: ({ fake }) => {
      fake.sendRaw(JSON.stringify({ op: 99, d: { anything: true } }));
      fake.requestHeartbeat();
    },
    met: heartbeatCame,
  },
  {
    name: 'the gateway sends a dispatch without a sequence number',
    act: ({ fake }) => fake.sendRaw(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: null, d: {} })),
    met: logged(/without a sequence number/),
  },
  {
    name: 'the listener for dispatches throws',
    setup: {
      client: {
        onDispatch: (dispatch) => {
          if (dispatch.t === 'MESSAGE_CREATE') throw new Error(`could not convert, and held ${BOT_TOKEN}`);
        },
      },
    },
    act: ({ fake }) => {
      fake.owner.post(IDS.channel, 'a message the listener fails at');
    },
    met: logged(/a dispatch was not processed/),
  },
  {
    name: 'the listener for the connection throws',
    setup: {
      client: {
        onConnection: () => {
          throw new Error(`the listener fell over ${BOT_TOKEN}`);
        },
      },
    },
    met: logged(/connection callback failed/),
  },
];

/** Failures in which the gateway sends the token back to the client, as no gateway should. */
const TOKEN_SENT_BACK: Failure[] = [
  {
    name: 'a close whose reason is the token',
    act: ({ fake }) => fake.closeConnection(4000, { reason: BOT_TOKEN }),
    met: connectedTimes(2),
  },
  {
    name: 'a close that forbids a reconnect, whose reason is the token',
    act: ({ fake }) => fake.closeConnection(4004, { reason: BOT_TOKEN }),
    met: endedForGood,
  },
  {
    name: 'a text frame that is the token',
    act: ({ fake }) => fake.sendRaw(BOT_TOKEN),
    met: logged(/a frame that is no payload/),
  },
  {
    name: 'an event named by the token, without a sequence number',
    act: ({ fake }) => fake.sendRaw(JSON.stringify({ op: 0, t: BOT_TOKEN, s: null, d: {} })),
    met: logged(/without a sequence number/),
  },
  {
    name: 'an event named by the token, before READY',
    arrange: ({ fake }) => {
      fake.onFrame((frame, socket, next) => {
        if (frame.op === OP.IDENTIFY) socket.send({ op: 0, t: BOT_TOKEN, s: 7, d: {} });
        next();
      });
    },
    met: logged(/came before READY/),
  },
  {
    name: 'an event named by the token that the listener fails at',
    setup: {
      client: {
        onDispatch: (dispatch) => {
          if (dispatch.t === BOT_TOKEN) throw new Error('the listener knows no such event');
        },
      },
    },
    act: ({ fake }) => fake.dispatch(BOT_TOKEN, { token: BOT_TOKEN }),
    met: logged(/a dispatch was not processed/),
  },
  {
    name: 'Invalid Session whose data is the token',
    act: ({ fake }) => fake.sendRaw(JSON.stringify({ op: OP.INVALID_SESSION, d: BOT_TOKEN })),
    met: connectedTimes(2),
  },
  {
    name: 'Hello whose interval is the token',
    arrange: ({ fake }) => {
      fake.helloOnConnect = false;
      fake.onConnect((socket, next) => {
        socket.send({ op: OP.HELLO, d: { heartbeat_interval: BOT_TOKEN } });
        next();
      });
    },
    met: logged(/Hello names no heartbeat interval/),
  },
  {
    name: 'a gateway address that is the token',
    arrange: ({ fake }) => {
      fake.gatewayUrl = BOT_TOKEN;
    },
    met: logged(/an address the token must not travel to/),
  },
  {
    name: 'a resume address that is the token',
    arrange: ({ fake }) => {
      fake.resumeGatewayUrl = BOT_TOKEN;
    },
    act: ({ fake }) => fake.sendReconnect(),
    met: connectedTimes(2),
  },
];

describe('Discord gateway client: the token, in every failure the stand-in can play', () => {
  /**
   * The client meets one failure, and everything it handed out is searched for the token and for
   * each of its parts: every log line, everything said about the connection, every dispatch, what
   * the function for GET /gateway/bot was given, and what `start()` and `stop()` came to. What
   * the stand-in recorded is searched when the test is over.
   */
  async function meet(t: TestContext, failure: Failure, sendsTheTokenBack: boolean): Promise<void> {
    const harness = await setup(t, { ...failure.setup, sendsTheTokenBack });
    failure.arrange?.(harness);

    const started = settled(harness.gateway.start());
    if (failure.act !== undefined) {
      assert.ok(await connectedTimes(1)(harness), 'the client did not connect in the first place');
      await failure.act(harness);
    }
    const met = await failure.met(harness);
    const stopped = settled(harness.gateway.stop());
    const outcomes = [await started, await stopped];

    assert.equal(met, true, 'the client did not meet the failure');
    assert.deepEqual(harness.fake.pendingScripts(), [], 'an answer of the test was never asked for');
    const handedOut = everything([
      harness.log.lines,
      harness.said.items,
      // A dispatch is handed on as it came: one the gateway put the token into still holds it.
      sendsTheTokenBack ? [] : harness.dispatches.items,
      harness.signals.map((signal): unknown => signal.reason),
      outcomes,
    ]);
    assert.equal(holdsToken(handedOut), false, 'the client handed out the token, or a part of it');
  }

  it('the search finds a token wherever an error or a record holds it', () => {
    const [first = '', second = '', third = ''] = BOT_TOKEN_PARTS;
    const hidden = new Error('nothing here');
    Object.defineProperty(hidden, 'request', {
      value: { headers: { authorization: third } },
      enumerable: false,
    });
    const holding: unknown[] = [
      new Error(`refused ${BOT_TOKEN}`),
      new Error('refused', { cause: new Error('below', { cause: { token: second } }) }),
      Object.assign(new Error('refused'), { code: first }),
      Object.assign(new Error('refused'), { [Symbol('kept')]: [new Map([['token', third]])] }),
      hidden,
      [{ level: 'warn', message: 'a line', fields: { deep: { deeper: [second] } } }],
      { value: undefined, error: new DOMException(BOT_TOKEN, 'AbortError') },
    ];
    for (const [index, value] of holding.entries()) {
      assert.equal(holdsToken(everything(value)), true, `case ${index}`);
    }
    assert.equal(holdsToken(everything([new Error('refused'), { level: 'warn', fields: {} }])), false);
    assert.equal(BOT_TOKEN_PARTS.length, 3);
  });

  for (const failure of FAILURES) {
    it(`is handed out nowhere when ${failure.name}`, LIMIT, (t) => meet(t, failure, false));
  }

  for (const failure of TOKEN_SENT_BACK) {
    it(`is not passed on when the gateway sends it back: ${failure.name}`, LIMIT, (t) =>
      meet(t, failure, true),
    );
  }
});

// ----------------------------------------------------------------------------- stopping

describe('Discord gateway client: stopping', () => {
  it('closes with 1000, which ends the session, and reports nothing about it', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    await gateway.start();

    await gateway.stop();
    const closed = await fake.waitForNoConnections();

    assert.equal(closed, true);
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [[1000, 'client']],
    );
    assert.deepEqual(
      fake.sessions.map((session) => session.valid),
      [false],
    );
    assert.deepEqual(said.items, [{ state: 'connected', resumed: false }]);
  });

  it('hands nothing on once stop() was called', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, gateway, dispatches } = harness;
    await gateway.start();
    await dispatches.reach(2);

    const stopping = gateway.stop();
    fake.owner.post(IDS.channel, 'after the stop');
    await stopping;
    await fake.barrier();

    assert.deepEqual(contents(harness), []);
  });

  it(
    'opens no socket when it is stopped while GET /gateway/bot is under way, and gives the request up',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t);
      const answer = fake.hold(ROUTES.gatewayBot);

      const starting = rejection(gateway.start());
      const asked = await fake.waitForCalls(ROUTES.gatewayBot);
      await gateway.stop();
      const error = await starting;
      const abandoned = await fake.until(() => asked?.[0]?.abandonedAt);
      answer();
      await fake.barrier();

      assert.match(String((error as Error).message), /^the Discord gateway client was stopped$/);
      assert.ok(abandoned !== undefined, 'the request went on after the stop');
      assert.equal(fake.connections.length, 0);
      assert.deepEqual(said.items, []);
    },
  );

  it('ends the socket when it is stopped before the gateway has said Hello', LIMIT, async (t) => {
    const { fake, gateway, said } = await setup(t);
    fake.helloOnConnect = false;

    const starting = rejection(gateway.start());
    const opened = await fake.waitForConnections(1);
    await gateway.stop();
    const error = await starting;

    assert.equal(opened, true, 'start() never opened a socket');
    assert.match(String((error as Error).message), /^the Discord gateway client was stopped$/);
    assert.equal(await fake.waitForNoConnections(), true, 'the socket stayed open');
    assert.deepEqual(said.items, []);
    assert.equal(fake.frames.length, 0);
  });

  it('stops trying when it is stopped while the gateway cannot be reached', LIMIT, async (t) => {
    const { fake, gateway } = await setup(t);
    fake.handle(ROUTES.gatewayBot, () => answers.reset());

    const starting = rejection(gateway.start());
    const attempts = await fake.waitForCalls(ROUTES.gatewayBot, 3);
    await gateway.stop();
    await starting;
    const asked = fake.calls(ROUTES.gatewayBot).length;
    await new Promise((resolve) => setTimeout(resolve, 250));

    assert.ok(attempts !== undefined, 'the client never tried again');
    assert.equal(fake.calls(ROUTES.gatewayBot).length, asked, 'the client went on trying after the stop');
  });

  it('cannot be started a second time', LIMIT, async (t) => {
    const { fake, gateway } = await setup(t);
    await gateway.start();

    const again = await rejection(gateway.start());
    await gateway.stop();
    const afterStop = await rejection(gateway.start());

    assert.match(String((again as Error).message), /already started/);
    assert.match(String((afterStop as Error).message), /already started/);
    assert.equal(fake.connections.length, 1);
  });
});

// ----------------------------------------------------------------------------- the socket

// The rows a socket has to pass for the client to stand on it. The package "ws" passes each; the
// WebSocket of Node itself, behind the same interface, fails the ones that need a connection to be
// ended at once, because it can only begin to close one.
describe('Discord gateway client: the socket', () => {
  it(
    'a peer that stops answering is replaced within two heartbeat intervals, and the session resumed',
    LIMIT,
    async (t) => {
      const interval = 150;
      const harness = await setup(t, { fake: { heartbeatIntervalMs: interval } });
      const { fake, gateway, said, dispatches } = harness;
      await gateway.start();
      await dispatches.reach(2);
      await fake.waitForHeartbeats(1);

      // No acknowledgement, no dispatch, no close: the peer is gone and the connection does not know.
      fake.silence(1);
      harness.silenced.push(1);
      const silentAt = fake.now();
      fake.owner.post(IDS.channel, 'said to a dead connection');
      const replaced = await fake.waitForConnections(2, 2 * interval + 1000);
      const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);
      await dispatches.reach(4);

      assert.equal(replaced, true, 'the dead connection was not replaced');
      const second = fake.connections[1];
      assert.ok(second !== undefined);
      assert.ok(
        second.openedAt - silentAt <= 2 * interval + 1000,
        `replaced after ${second.openedAt - silentAt} ms`,
      );
      assert.ok(
        second.openedAt - silentAt >= interval - 30,
        'the connection was given up before a heartbeat went unanswered',
      );
      assert.ok(resumed !== undefined);
      assert.equal(second.path, '/resume');
      assert.deepEqual(contents(harness), ['said to a dead connection']);
      assert.deepEqual(sequences(harness), [1, 2, 3, 4]);
      assert.equal(fake.identifies.length, 1);
    },
  );

  it(
    'a dead connection is cut: the peer that never completes a close sees it end when the session is resumed',
    LIMIT,
    async (t) => {
      const interval = 150;
      const { fake, gateway, said, dispatches } = await setup(t, { fake: { heartbeatIntervalMs: interval } });
      await gateway.start();
      await dispatches.reach(2);
      await fake.waitForHeartbeats(1);

      // A peer that acknowledges nothing and completes no close, and yet can tell when the connection ends.
      fake.ackHeartbeats = false;
      fake.neverCompleteClose(1);
      const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);
      const cut = await fake.waitForClose(1, 1000);

      assert.ok(resumed !== undefined, 'the session was not resumed');
      assert.equal(cut, true, 'the dead connection was left open');
      assert.deepEqual([fake.connections[0]?.closeCode, fake.connections[0]?.closedBy], [1006, 'client']);
      fake.ackHeartbeats = true;
    },
  );

  it('a connection that is reset is resumed', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, gateway, said, dispatches } = harness;
    await gateway.start();
    await dispatches.reach(2);

    fake.cutConnection({ reset: true });
    fake.owner.post(IDS.channel, 'after the reset');
    const resumed = await said.next((connection) => connection.state === 'connected' && connection.resumed);
    await dispatches.reach(4);

    assert.ok(resumed !== undefined);
    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['resumed'],
    );
    assert.deepEqual(contents(harness), ['after the reset']);
    assert.deepEqual(sequences(harness), [1, 2, 3, 4]);
  });

  it(
    'stop() resolves within its bound when the peer never completes the close, and the connection is gone then',
    LIMIT,
    async (t) => {
      const bound = 300;
      const { fake, gateway } = await setup(t, { timing: { closeTimeoutMs: bound } });
      await gateway.start();
      fake.neverCompleteClose();

      const begun = performance.now();
      await gateway.stop();
      const took = performance.now() - begun;
      const closed = await fake.waitForNoConnections(1000);

      assert.ok(took >= bound - 20, `stop() gave up after ${took} ms, before its bound`);
      assert.ok(took <= bound + 2000, `stop() took ${took} ms`);
      assert.equal(closed, true, 'the connection stayed open after stop() had resolved');
    },
  );

  it('stop() resolves within its bound when the peer has gone silent', LIMIT, async (t) => {
    const bound = 300;
    const harness = await setup(t, { timing: { closeTimeoutMs: bound } });
    const { fake, gateway } = harness;
    await gateway.start();
    fake.silence(1);
    harness.silenced.push(1);

    const begun = performance.now();
    await gateway.stop();
    const took = performance.now() - begun;

    assert.ok(took >= bound - 20 && took <= bound + 2000, `stop() took ${took} ms`);
  });

  it('a payload of a megabyte is handed on whole', LIMIT, async (t) => {
    const { fake, gateway, dispatches } = await setup(t);
    await gateway.start();
    await dispatches.reach(2);

    const big = fake.dispatchOfSize(1024 * 1024);
    fake.owner.post(IDS.channel, 'after the megabyte');
    await dispatches.reach(4);

    const handed = dispatches.items[2];
    assert.equal(handed?.t, big.t);
    assert.equal(JSON.stringify(handed?.d).length, 1024 * 1024);
    assert.deepEqual(handed?.d, big.d);
    assert.equal(dispatches.items[3]?.t, 'MESSAGE_CREATE');
    assert.equal(fake.connections.length, 1, 'the connection did not survive the payload');
  });

  it('a megabyte that arrives in a thousand frames is handed on whole', LIMIT, async (t) => {
    const { fake, gateway, dispatches } = await setup(t);
    await gateway.start();
    await dispatches.reach(2);

    fake.framesPerPayload = 1024;
    const big = fake.dispatchOfSize(1024 * 1024);
    fake.framesPerPayload = 1;
    fake.owner.post(IDS.channel, 'after the megabyte');
    await dispatches.reach(4);

    assert.equal(fake.sent.find((frame) => frame.name === big.t)?.frames, 1024);
    assert.deepEqual(dispatches.items[2], { t: big.t, s: 3, d: big.d });
    assert.equal(dispatches.items[3]?.t, 'MESSAGE_CREATE');
    assert.equal(fake.connections.length, 1, 'the connection did not survive the payload');
  });

  it(
    'a text frame that is no JSON and a binary frame are dropped, the first with a line in the log, and the session goes on',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, gateway, dispatches, log } = harness;
      await gateway.start();
      await dispatches.reach(2);

      fake.sendRaw('a text that is no JSON');
      fake.sendRaw('{"op":0,"t":"MESSAGE_CREATE","s":3,"d":{"content":"cut off');
      // The bytes of a payload in a binary frame are no payload either: the encoding is JSON as text.
      fake.sendRaw(new TextEncoder().encode(JSON.stringify({ op: OP.RECONNECT, d: null })));
      fake.owner.post(IDS.channel, 'after the frames that are no payloads');
      await dispatches.reach(3);
      fake.requestHeartbeat();
      const heartbeats = await fake.waitForHeartbeats(1);

      assert.deepEqual(contents(harness), ['after the frames that are no payloads']);
      assert.deepEqual(sequences(harness), [1, 2, 3]);
      assert.deepEqual(
        heartbeats?.map((heartbeat) => heartbeat.seq),
        [3],
      );
      assert.equal(fake.connections.length, 1, 'the client gave the connection up');
      assert.deepEqual(
        log.lines.filter((line) => line.level !== 'info'),
        [
          { level: 'warn', message: 'discord gateway: dropped a frame that is no payload' },
          { level: 'warn', message: 'discord gateway: dropped a frame that is no payload' },
        ],
      );
    },
  );

  it(
    'stop() during an attempt to connect ends the attempt at once: the peer sees the connection go',
    LIMIT,
    async (t) => {
      // A peer that takes the connection and never answers the request to open a socket.
      const taken = watched<net.Socket>();
      const gone = watched<net.Socket>();
      const mute = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('close', () => gone.add(socket));
        socket.on('data', () => taken.add(socket));
      });
      await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
      t.after(() => {
        for (const socket of taken.items) socket.destroy();
        return new Promise<void>((resolve) => mute.close(() => resolve()));
      });
      const { fake, gateway, said } = await setup(t);
      fake.gatewayUrl = `ws://127.0.0.1:${(mute.address() as AddressInfo).port}/`;

      const starting = rejection(gateway.start());
      const asked = await taken.reach(1);
      const begun = performance.now();
      await gateway.stop();
      const took = performance.now() - begun;
      const error = await starting;
      const ended = await gone.reach(1, 2000);

      assert.equal(asked, true, 'the client never asked the peer for a socket');
      assert.ok(took < 1000, `stop() took ${took} ms`);
      assert.match(String((error as Error).message), /^the Discord gateway client was stopped$/);
      assert.equal(ended, true, 'the attempt to connect went on after stop() had resolved');
      assert.deepEqual(said.items, []);
      assert.equal(fake.connections.length, 0);
    },
  );

  it(
    'stop() while the gateway closes the connection itself: both closes meet, and nothing is tried again',
    LIMIT,
    async (t) => {
      const limit = 8000;
      const { fake, gateway, said } = await setup(t, { timing: { closeTimeoutMs: limit } });
      await gateway.start();

      // The close frame of the gateway is on its way when the client begins its own.
      fake.closeConnection(4000);
      const begun = performance.now();
      await gateway.stop();
      const took = performance.now() - begun;
      const closed = await fake.waitForNoConnections();
      await fake.barrier();

      assert.ok(took < limit / 2, `stop() took ${took} ms: it waited for its limit`);
      assert.equal(closed, true);
      assert.equal(fake.connections.length, 1, 'the client connected again after the stop');
      assert.equal(fake.resumes.length, 0);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1);
      assert.deepEqual(said.items, [{ state: 'connected', resumed: false }]);
    },
  );

  it(
    'stop() while the client waits for session starts resolves at once, and nothing is opened later',
    LIMIT,
    async (t) => {
      const { fake, gateway, said } = await setup(t, { timing: { resetMarginMs: 0 } });
      fake.setSessionStarts({ remaining: 12, resetAfterMs: 400 });

      const starting = rejection(gateway.start());
      await said.next((connection) => connection.state === 'waiting');
      const begun = performance.now();
      await gateway.stop();
      const took = performance.now() - begun;
      await starting;
      // The limit resets, and a client that still waited would ask again and identify.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await fake.barrier();

      assert.ok(took < 1000, `stop() took ${took} ms`);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 1, 'the client asked again after the stop');
      assert.equal(fake.connections.length, 0);
      assert.deepEqual(
        said.items.map((connection) => connection.state),
        ['waiting'],
      );
    },
  );
});

type Heard = { opened: number; texts: string[]; closes: number[]; errors: string[] };
type Listened = {
  socket: GatewaySocket;
  heard: Heard;
  /** Resolves once the socket has reported this many text frames. */
  texts(count: number): Promise<boolean>;
  closed: Promise<number>;
};

/** A socket with every event kept, and a promise for its close. */
function listen(address: string): Listened {
  const texts = watched<string>();
  const heard: Heard = { opened: 0, texts: texts.items, closes: [], errors: [] };
  let done: (code: number) => void = () => {};
  const closed = new Promise<number>((resolve) => {
    done = resolve;
  });
  const events: SocketEvents = {
    onOpen: () => {
      heard.opened += 1;
    },
    onText: (text) => texts.add(text),
    onClose: (code) => {
      heard.closes.push(code);
      done(code);
    },
    onError: (what) => {
      heard.errors.push(what);
    },
  };
  return { socket: openSocket(address, events), heard, texts: (count) => texts.reach(count), closed };
}

async function standIn(t: TestContext): Promise<FakeDiscord> {
  const fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS }).start();
  t.after(async () => {
    await fake.stop();
    assert.deepEqual(fake.failures, []);
  });
  return fake;
}

const address = (fake: FakeDiscord): string => `${fake.gatewayAddress}?v=10&encoding=json`;

type WireFrame = { last: boolean; opcode: number; bytes: number };

/**
 * The first frames a server sends over a socket, read off the wire by hand: whether each is the
 * last of its message, its opcode (1 a text, 0 the next part of one) and how many bytes it
 * carries. A client library puts the parts together before anybody sees them.
 */
function firstFrames(url: string, count: number): Promise<WireFrame[]> {
  const { hostname, port, pathname, search } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname);
    const frames: WireFrame[] = [];
    let unread = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => socket.destroy(new Error(`only ${frames.length} frames arrived`)), 5000);
    socket.on('error', reject);
    socket.on('connect', () => {
      const key = randomBytes(16).toString('base64');
      socket.write(
        `GET ${pathname}${search} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    socket.on('data', (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      if (!upgraded) {
        const end = unread.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = true;
        unread = unread.subarray(end + 4);
      }
      // A frame of a server: two bytes, a longer length when the short one says so, the payload.
      while (frames.length < count && unread.length >= 2) {
        const short = (unread[1] ?? 0) & 0x7f;
        const head = short === 126 ? 4 : short === 127 ? 10 : 2;
        if (unread.length < head) return;
        const bytes =
          short === 126 ? unread.readUInt16BE(2) : short === 127 ? Number(unread.readBigUInt64BE(2)) : short;
        if (unread.length < head + bytes) return;
        frames.push({ last: ((unread[0] ?? 0) & 0x80) !== 0, opcode: (unread[0] ?? 0) & 0x0f, bytes });
        unread = unread.subarray(head + bytes);
      }
      if (frames.length < count) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(frames);
    });
  });
}

describe('Discord gateway socket: what a socket promises', () => {
  it(
    'reports the open, every text frame, and the close of the peer once, with its code',
    LIMIT,
    async (t) => {
      const fake = await standIn(t);
      const { socket, heard, texts, closed } = listen(address(fake));
      await texts(1);

      socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: null }));
      await texts(2);
      fake.closeConnection(4009, { reason: 'Session timed out.' });
      const code = await closed;
      await fake.barrier();

      assert.equal(code, 4009);
      assert.deepEqual(
        heard.texts.map((text) => (JSON.parse(text) as { op: number }).op),
        [OP.HELLO, OP.HEARTBEAT_ACK],
      );
      assert.deepEqual(heard, { opened: 1, texts: heard.texts, closes: [4009], errors: [] });
      assert.deepEqual(fake.heartbeats.length, 1);
    },
  );

  it('asks for no compression and no subprotocol when it opens', LIMIT, async (t) => {
    const fake = await standIn(t);
    const { socket, texts, closed } = listen(address(fake));
    await texts(1);

    const headers = fake.connections[0]?.headers ?? {};
    socket.close(1000);
    await closed;

    assert.equal(headers['sec-websocket-extensions'], undefined);
    assert.equal(headers['sec-websocket-protocol'], undefined);
    assert.equal(headers['sec-websocket-version'], '13');
  });

  it('drops a binary frame and goes on', LIMIT, async (t) => {
    const fake = await standIn(t);
    const { socket, heard, texts, closed } = listen(address(fake));
    await texts(1);

    fake.sendRaw(new Uint8Array([1, 2, 3]));
    fake.sendRaw('a text that is no JSON');
    await texts(2);
    socket.close(1000);
    await closed;

    assert.deepEqual(heard.texts.slice(1), ['a text that is no JSON']);
    assert.deepEqual(heard.errors, []);
  });

  it('completes a close it began, and reports the code', LIMIT, async (t) => {
    const fake = await standIn(t);
    for (const code of [1000, 4200]) {
      const { socket, texts, closed } = listen(address(fake));
      const id = fake.connections.length + 1;
      await texts(1);

      socket.close(code);
      const reported = await closed;
      await fake.waitForClose(id);

      assert.equal(reported, code);
      assert.deepEqual(
        [fake.connections[id - 1]?.closeCode, fake.connections[id - 1]?.closedBy],
        [code, 'client'],
      );
    }
  });

  it(
    'end() cuts the connection at once and reports nothing afterwards, whatever state it is in',
    LIMIT,
    async (t) => {
      const fake = await standIn(t);
      // Open; never answered; and not even connected yet.
      const open = listen(address(fake));
      await open.texts(1);
      fake.nextUpgrade('hang');
      const hung = listen(address(fake));
      await fake.until(() => (fake.refusedUpgrades.length === 1 ? true : undefined));
      const early = listen(address(fake));

      for (const { socket } of [open, hung, early]) socket.end();
      const closed = await fake.waitForClose(1);
      fake.dispatch('MESSAGE_CREATE', {});
      await fake.barrier();
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(closed, true);
      assert.deepEqual([fake.connections[0]?.closeCode, fake.connections[0]?.closedBy], [1006, 'client']);
      assert.deepEqual(open.heard, { opened: 1, texts: open.heard.texts, closes: [], errors: [] });
      assert.deepEqual(hung.heard, { opened: 0, texts: [], closes: [], errors: [] });
      assert.deepEqual(early.heard, { opened: 0, texts: [], closes: [], errors: [] });
      for (const { socket } of [open, hung, early]) {
        assert.doesNotThrow(() => socket.end());
        assert.doesNotThrow(() => socket.close(1000));
        assert.doesNotThrow(() => socket.send('late'));
      }
    },
  );

  it(
    'reports nothing after end(), not even a frame that arrived together with the one that made it end',
    LIMIT,
    async (t) => {
      // The stand-in sends one frame at a time. Two frames in one segment take a server of the test.
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve) => server.once('listening', resolve));
      t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const gone = new Promise<void>((resolve) => {
        server.once('connection', (peer, request) => {
          peer.once('close', () => resolve());
          peer.on('error', () => {});
          request.socket.cork();
          peer.send('first');
          peer.send('second');
          request.socket.uncork();
        });
      });
      const heard: string[] = [];
      const socket: GatewaySocket = openSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
        onText: (text) => {
          heard.push(text);
          socket.end();
        },
        onClose: (code) => heard.push(`closed with ${code}`),
        onError: (what) => heard.push(`error: ${what}`),
      });

      await gone;
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepEqual(heard, ['first']);
    },
  );

  it(
    'says what went wrong in a word, and reports the close of a connection that was never made',
    LIMIT,
    async (t) => {
      const fake = await standIn(t);
      fake.nextUpgrade({ status: 503 });
      const refused = listen(address(fake));
      const codes = [await refused.closed];
      fake.nextUpgrade('reset');
      const reset = listen(address(fake));
      codes.push(await reset.closed);
      const nobody = listen(await deadAddress());
      codes.push(await nobody.closed);

      assert.deepEqual(codes, [1006, 1006, 1006]);
      assert.deepEqual(refused.heard, { opened: 0, texts: [], closes: [1006], errors: ['HTTP 503'] });
      assert.deepEqual(reset.heard, { opened: 0, texts: [], closes: [1006], errors: ['ECONNRESET'] });
      assert.deepEqual(nobody.heard, { opened: 0, texts: [], closes: [1006], errors: ['ECONNREFUSED'] });
    },
  );

  it('reports a reset of an open connection as its close', LIMIT, async (t) => {
    const fake = await standIn(t);
    const { heard, texts, closed } = listen(address(fake));
    await texts(1);

    fake.cutConnection({ reset: true });
    const code = await closed;

    assert.equal(code, 1006);
    assert.deepEqual(heard.closes, [1006]);
  });

  it('throws for what is no address of a WebSocket, before anything is opened', LIMIT, () => {
    for (const bad of ['not an address', 'ftp://127.0.0.1/', '']) {
      assert.throws(() => openSocket(bad, { onText() {}, onClose() {} }), Error, JSON.stringify(bad));
    }
  });
});

// ----------------------------------------------------------------------------- the stand-in

// What the tests of this file rest on in the gateway of the stand-in, where the documentation was
// read again. The stand-in's other tests are in test/unit/fake-discord.test.ts.
describe('Discord stand-in: the gateway as the documentation has it', () => {
  it(
    'takes the two requests of the opcode table it does not act on, and refuses them before an Identify',
    LIMIT,
    async (t) => {
      // documented: topics/opcodes-and-status-codes (Gateway Opcodes): 31 and 43 are opcodes a client sends.
      const fake = await standIn(t);
      const early: number[] = [];
      for (const op of [31, 43]) {
        const { socket, texts, closed } = listen(address(fake));
        await texts(1);
        socket.send(JSON.stringify({ op, d: { guild_ids: [IDS.guild] } }));
        early.push(await closed);
      }
      const session = listen(address(fake));
      await session.texts(1);
      session.socket.send(
        JSON.stringify({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: 0, properties: {} } }),
      );
      await session.texts(2);

      session.socket.send(JSON.stringify({ op: 31, d: { guild_ids: [IDS.guild] } }));
      session.socket.send(JSON.stringify({ op: 43, d: { guild_id: IDS.guild, fields: ['status'] } }));
      session.socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: 1 }));
      const acknowledged = await session.texts(3);
      const stillOpen = fake.openConnections().length;
      session.socket.send(JSON.stringify({ op: 5, d: null }));
      const unknown = await session.closed;

      assert.deepEqual(early, [4003, 4003], 'a request before an Identify');
      assert.equal(acknowledged, true, 'the heartbeat behind the two requests was not acknowledged');
      assert.equal(stillOpen, 1, 'a request the documentation lists closed the connection');
      assert.equal(unknown, 4001, 'an opcode the documentation does not list');
      assert.deepEqual(
        fake.frames.filter((frame) => frame.connId === 3).map((frame) => frame.op),
        [OP.IDENTIFY, 31, 43, OP.HEARTBEAT, 5],
      );
    },
  );

  it(
    'sends each payload in one frame unless a test asks for more, and then in that many',
    LIMIT,
    async (t) => {
      const fake = await standIn(t);

      const whole = await firstFrames(address(fake), 1);
      const notACount: WireFrame[] = [];
      for (const setting of [0, -3, Number.NaN]) {
        fake.framesPerPayload = setting;
        notACount.push(...(await firstFrames(address(fake), 1)));
      }
      fake.framesPerPayload = 4;
      const split = await firstFrames(address(fake), 4);
      fake.framesPerPayload = 1000;
      const shorterThanAsked = await firstFrames(address(fake), 1);
      await fake.waitForNoConnections();

      const [first, , , , second, third] = fake.sent;
      assert.ok(first !== undefined && second !== undefined && third !== undefined);
      assert.deepEqual(whole, [{ last: true, opcode: 1, bytes: first.bytes }]);
      assert.deepEqual(
        notACount,
        Array.from({ length: 3 }, () => ({ last: true, opcode: 1, bytes: first.bytes })),
        'a setting that is no count of frames',
      );
      assert.deepEqual(
        split.map((frame) => [frame.last, frame.opcode]),
        [
          [false, 1],
          [false, 0],
          [false, 0],
          [true, 0],
        ],
      );
      assert.equal(
        split.reduce((sum, frame) => sum + frame.bytes, 0),
        second.bytes,
      );
      // A payload cannot be split into more frames than it has bytes.
      assert.deepEqual(shorterThanAsked[0], { last: false, opcode: 1, bytes: 1 });
      assert.deepEqual([first.frames, second.frames, third.frames], [undefined, 4, third.bytes]);
    },
  );
});

// ----------------------------------------------------------------------------- a process

// A real process that starts the client, does what its part says, stops the client and then does
// nothing more. Whether stop() left a handle behind shows in the only way that matters: the
// process ends, or it does not. What the process still holds is read as well: the resources that
// keep its event loop alive, before the client is started, while it runs and after it stopped.
const CHILD_SCRIPT = `
import { writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
const { part, modules, apiUrl, gatewayAddress, nobodyThere, closeTimeoutMs, reconnects, remaining } = JSON.parse(process.argv[1]);
const WATCHED = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'uncaughtException', 'unhandledRejection', 'exit', 'beforeExit'];
const listeners = () => Object.fromEntries(WATCHED.map((name) => [name, process.listenerCount(name)]));
// What keeps the event loop alive: sockets, timers and the like. The pipe of the process's own
// standard error is left out, which Node opens when it sees fit.
const resources = () => process.getActiveResourcesInfo().filter((kind) => kind !== 'PipeWrap').sort();
// Long enough for a socket that was ended to be given back to the system.
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 25));
const before = listeners();
// If the test process dies, nobody is left to kill this one: end it before it can retry for ever.
// The timer does not keep the process alive, so it does not hide a handle that stop() left behind.
setTimeout(() => process.exit(3), 30_000).unref();
const { createDiscordGateway } = await import(modules.gateway);
const { openSocket } = await import(modules.socket);
const { blockedConnections, installLoopbackGuard } = await import(modules.guard);
const { BOT_TOKEN, INTENT } = await import(modules.protocol);
installLoopbackGuard();
const report = { before, afterImport: listeners(), idle: resources() };
const quiet = () => {};
const said = [];
let opened = 0;
let changed = quiet;
// Resolves once fits() holds; asked again whenever the connection changes or a socket is opened.
const until = (fits) => new Promise((resolve) => {
  changed = () => { if (fits()) resolve(); };
  changed();
});
const askOverHttp = async (signal) => {
  const response = await fetch(apiUrl + '/gateway/bot', {
    headers: { authorization: 'Bot ' + BOT_TOKEN, 'user-agent': 'DiscordBot (https://example.com/gateway-test, 0.0.0)' },
    redirect: 'manual',
    signal,
  });
  const body = await response.json();
  return {
    ok: true,
    url: body.url,
    sessionStartLimit: { remaining: body.session_start_limit.remaining, resetAfterMs: body.session_start_limit.reset_after },
  };
};
// Where the resources are counted the answer is made up here: a connection that fetch keeps for
// its next request would be counted with those of the client.
const askNobody = async () => ({ ok: true, url: gatewayAddress, sessionStartLimit: { remaining, resetAfterMs: 0 } });
const gateway = createDiscordGateway({
  token: () => BOT_TOKEN,
  intents: INTENT.GUILDS | INTENT.GUILD_MESSAGES,
  getGatewayBot: part === 'session' ? askOverHttp : askNobody,
  onDispatch: quiet,
  onConnection: (connection) => { said.push(connection); changed(); },
  logger: { info: quiet, warn: quiet, error: quiet },
  socket: (address, events) => { opened += 1; changed(); return openSocket(address, events); },
  timing: { closeTimeoutMs, stableAfterMs: 0 },
});
const starting = gateway.start().then((identity) => ({ identity }), (error) => ({ error: error.message }));
if (part === 'session') {
  await starting;
  report.whileRunning = listeners();
  // A socket with nobody listening for errors, to an address where nobody is: the error must not end the process.
  report.unheard = await new Promise((resolve) => {
    openSocket(nobodyThere, { onText() {}, onClose: resolve });
  });
}
if (part === 'waiting') await until(() => said.some((connection) => connection.state === 'waiting'));
if (part === 'opening') {
  await until(() => opened === 1);
  // Long enough for the request to open the socket to be with the peer, which never answers it.
  await new Promise((resolve) => setTimeout(resolve, 100));
}
if (part === 'reconnects') {
  await until(() => said.filter((connection) => connection.state === 'connected').length === reconnects + 1);
  await aMoment();
  report.whileRunning = listeners();
  report.connected = resources();
}
report.opened = opened;
const begun = performance.now();
await gateway.stop();
report.stopMs = performance.now() - begun;
report.started = await starting;
await aMoment();
report.stopped = resources();
report.afterStop = listeners();
report.blocked = blockedConnections.length;
report.said = said.map((connection) => connection.state);
writeSync(1, 'REPORT ' + JSON.stringify(report) + '\\n');
`;

/** What the child does between its start and its stop. */
type ChildPart =
  /** It waits for READY, then opens a socket nobody listens to. */
  | 'session'
  /** It stops while the client waits for session starts. */
  | 'waiting'
  /** It stops while the first socket is being opened. */
  | 'opening'
  /** It stops after the session was resumed `reconnects` times. */
  | 'reconnects';

type ChildRun = {
  exit: { code: number | null; signal: NodeJS.Signals | null };
  timedOut: boolean;
  stdout: string;
  stderr: string;
  groupGone: boolean;
  /** How long the process lived after it had written its report. */
  lingeredMs: number;
};

/** Run the child with an allowlisted environment, a hard timeout and a process-group kill at the end. */
async function runChild(
  fake: FakeDiscord,
  home: string,
  settings: { part: ChildPart; closeTimeoutMs: number; reconnects?: number; remaining?: number },
): Promise<ChildRun> {
  const env = buildChildEnv({ path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home });
  const moduleUrl = (path: string): string => pathToFileURL(join(import.meta.dirname, path)).href;
  const argument = JSON.stringify({
    remaining: 1000,
    ...settings,
    modules: {
      gateway: moduleUrl('../../src/adapters/discord-gateway.ts'),
      socket: moduleUrl('../../src/adapters/discord-socket.ts'),
      guard: moduleUrl('../fakes/loopback-guard.ts'),
      protocol: moduleUrl('../fakes/fake-discord-protocol.ts'),
    },
    apiUrl: fake.apiUrl,
    gatewayAddress: fake.gatewayAddress,
    nobodyThere: await deadAddress(),
  });
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT, argument], {
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const pid = child.pid;
  assert.ok(pid !== undefined, 'the child did not start');
  const killGroup = (): void => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
  };
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let reportedAt: number | undefined;
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    if (stdout.includes('\n')) reportedAt ??= performance.now();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const hardTimeout = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, 15_000);
  const exit = await new Promise<ChildRun['exit']>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const lingeredMs = performance.now() - (reportedAt ?? performance.now());
  clearTimeout(hardTimeout);
  killGroup();
  let groupGone = false;
  try {
    process.kill(-pid, 0);
  } catch {
    groupGone = true;
  }
  return { exit, timedOut, stdout, stderr, groupGone, lingeredMs };
}

type ChildReport = {
  before: unknown;
  afterImport: unknown;
  whileRunning?: unknown;
  afterStop: unknown;
  /** The resources that keep the event loop alive: before the client, in a session, after the stop. */
  idle: string[];
  connected?: string[];
  stopped: string[];
  unheard?: unknown;
  opened: number;
  stopMs: number;
  started: { identity?: unknown; error?: string };
  blocked: number;
  said: string[];
};

function reportOf(run: ChildRun): ChildReport {
  const lines = run.stdout.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1, `${run.stdout}\n${run.stderr}`);
  return JSON.parse((lines[0] ?? '').replace(/^REPORT /, '')) as ChildReport;
}

/** The child ended by itself, soon after it had stopped the client, and wrote nothing but its report. */
function assertEndedOnItsOwn(run: ChildRun): void {
  assert.equal(run.timedOut, false, `the process had to be killed\n${run.stderr}`);
  assert.deepEqual(run.exit, { code: 0, signal: null }, run.stderr);
  assert.equal(run.stderr, '');
  assert.ok(run.lingeredMs < 5000, `the process lived for ${run.lingeredMs} ms after stop() had resolved`);
  const report = reportOf(run);
  assert.deepEqual(report.afterImport, report.before, 'loading the client installed a handler');
  assert.deepEqual(report.afterStop, report.before, 'the client left a handler behind');
  assert.equal(report.blocked, 0);
}

describe('Discord gateway client: a process that stopped it', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-'));
    run = await runChild(fake, home, { part: 'session', closeTimeoutMs: 5000 });
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('exits on its own: stop() leaves no open handle', LIMIT, () => {
    assertEndedOnItsOwn(run);
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [[1000, 'client']],
    );
    assert.ok(reportOf(run).stopMs < 2000, 'a close the gateway completed took as long as one it did not');
  });

  it('printed nothing and installed no signal or process handlers', LIMIT, () => {
    const report = reportOf(run);
    assert.equal(run.stderr, '');
    assert.deepEqual(report.started, { identity: { botUserId: IDS.bot, applicationId: IDS.application } });
    assert.deepEqual(report.whileRunning, report.before);
    assert.deepEqual(report.afterImport, report.before);
    assert.equal(report.blocked, 0);
  });

  it('survived the error of a socket nobody listened to', LIMIT, () => {
    assert.equal(reportOf(run).unheard, 1006);
  });
});

describe('Discord gateway client: a process that stopped it while the peer never completes the close', () => {
  const bound = 400;
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    fake.onConnect((socket, next) => {
      fake.neverCompleteClose(socket.id);
      next();
    });
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-'));
    run = await runChild(fake, home, { part: 'session', closeTimeoutMs: bound });
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('stop() resolved within its bound', LIMIT, () => {
    const { stopMs } = reportOf(run);
    assert.ok(stopMs >= bound - 20, `stop() gave up after ${stopMs} ms, before its bound`);
    assert.ok(stopMs <= bound + 1000, `stop() took ${stopMs} ms`);
  });

  it(
    'and nothing kept the process alive after it: it exits on its own, having printed nothing',
    LIMIT,
    () => {
      assertEndedOnItsOwn(run);
      assert.equal(
        fake.openConnections().length,
        0,
        'the connection was still open when the process had ended',
      );
    },
  );
});

describe('Discord gateway client: a process that stopped it while it waited for session starts', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-'));
    // Thirty seconds of waiting, which a timer that was left behind would keep the process alive for.
    run = await runChild(fake, home, { part: 'waiting', closeTimeoutMs: 5000, remaining: 700 });
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('stop() resolved at once, the start was rejected, and nothing was opened', LIMIT, () => {
    const report = reportOf(run);
    assert.ok(report.stopMs < 2000, `stop() took ${report.stopMs} ms`);
    assert.deepEqual(report.started, { error: 'the Discord gateway client was stopped' });
    assert.deepEqual(report.said, ['waiting']);
    assert.equal(report.opened, 0);
    assert.equal(fake.connections.length, 0);
    assert.equal(fake.identifies.length, 0);
  });

  it('and no timer of the wait kept the process alive: it exits on its own', LIMIT, () => {
    assertEndedOnItsOwn(run);
    assert.deepEqual(reportOf(run).stopped, reportOf(run).idle);
  });
});

describe('Discord gateway client: a process that stopped it while a socket was being opened', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    fake.nextUpgrade('hang');
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-'));
    run = await runChild(fake, home, { part: 'opening', closeTimeoutMs: 5000 });
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('stop() resolved at once, and the start was rejected', LIMIT, () => {
    const report = reportOf(run);
    assert.ok(report.stopMs < 2000, `stop() took ${report.stopMs} ms`);
    assert.deepEqual(report.started, { error: 'the Discord gateway client was stopped' });
    assert.deepEqual(report.said, []);
    assert.equal(report.opened, 1);
    assert.deepEqual(
      fake.refusedUpgrades.map((refused) => refused.why),
      ['left without an answer'],
      'the request to open the socket never reached the stand-in',
    );
    assert.equal(fake.connections.length, 0);
  });

  it('and the attempt kept the process alive no longer: it exits on its own', LIMIT, () => {
    assertEndedOnItsOwn(run);
    assert.deepEqual(reportOf(run).stopped, reportOf(run).idle);
  });
});

describe('Discord gateway client: a process that reconnected a hundred times', () => {
  const reconnects = 100;
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    // Every session that begins or is taken up again is told to reconnect, a hundred times over.
    fake.onFrame((frame, socket, next) => {
      next();
      const sessionIsThere = frame.op === OP.IDENTIFY || frame.op === OP.RESUME;
      if (sessionIsThere && fake.resumes.length < reconnects) socket.send({ op: OP.RECONNECT, d: null });
    });
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-'));
    run = await runChild(fake, home, { part: 'reconnects', closeTimeoutMs: 5000, reconnects });
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('resumed the one session each time, on a socket of its own', LIMIT, () => {
    const report = reportOf(run);
    assert.equal(report.opened, reconnects + 1);
    assert.equal(fake.connections.length, reconnects + 1);
    assert.equal(fake.identifies.length, 1);
    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      Array.from({ length: reconnects }, () => 'resumed'),
    );
    assert.deepEqual(report.said.filter((state) => state === 'connected').length, reconnects + 1);
    // Each socket but the last was cut by the client; the last was closed by its stop.
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy].join(' by the ')),
      [...Array.from({ length: reconnects }, () => '1006 by the client'), '1000 by the client'],
    );
  });

  it('held one socket and one timer in the session, and nothing after the stop', LIMIT, () => {
    const report = reportOf(run);
    // The socket of the session and its heartbeat; the hundred sockets before it are gone.
    assert.deepEqual(report.connected, [...report.idle, 'TCPSocketWrap', 'Timeout'].sort());
    assert.deepEqual(report.stopped, report.idle);
    assert.deepEqual(report.whileRunning, report.before, 'a handler was installed while the client ran');
  });

  it('exits on its own, having printed nothing', LIMIT, () => {
    assertEndedOnItsOwn(run);
  });
});
