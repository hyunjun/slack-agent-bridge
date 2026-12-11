import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import type { TestContext } from 'node:test';
import { after, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { askApplication, askBot, askGuilds } from '../../src/adapters/discord-check.ts';
import type { GatewayTiming } from '../../src/adapters/discord-gateway.ts';
import { DEFAULT_TIMING } from '../../src/adapters/discord-gateway-state.ts';
import type {
  Paired,
  PairingFailure,
  PairingNote,
  PairingOptions,
  Proof,
  ProofOptions,
} from '../../src/adapters/discord-pairing.ts';
import {
  inertText,
  PAIRING_CODE_DIGITS,
  PAIRING_INTENTS,
  PAIRING_TRY_LIMIT,
  PairingError,
  pairInChannel,
  proveChannel,
  SESSION_STARTS_KEPT,
} from '../../src/adapters/discord-pairing.ts';
import type { OpenSocket } from '../../src/adapters/discord-socket.ts';
import { openSocket } from '../../src/adapters/discord-socket.ts';
import { createTerminalPrompter } from '../../src/adapters/terminal.ts';
import { chatOf, chatsOf } from '../../src/chat.ts';
import { CHAT_SERVICES, loadSecrets, readConfigFile } from '../../src/config.ts';
import type { InitResult, Prompter } from '../../src/init.ts';
import { ASK_LIMIT, CONFIRMATION_READ_MS, runDiscordInit } from '../../src/init.ts';
import type { FakeDiscordOptions, FakeMessage, FakeRequest, MessagePayload } from '../fakes/fake-discord.ts';
import {
  answers,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  BUTTON_STYLE,
  CHANNEL_TYPE,
  COMPONENT_TYPE,
  FakeDiscord,
  FIRST_MADE_ID,
  IDS,
  INTENT,
  MESSAGE_FLAG,
  MESSAGE_TYPE,
  OP,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The pairing and the proof of `init --discord` with their real gateway client and their real REST
// client, and the whole conversation with them, against the stand-in Discord on 127.0.0.1.
// Nothing here may reach the real service: every connection that is not loopback is refused and
// counted, and the count is asserted to be zero when the file is done. Nothing here has met
// Discord either: what passes says that the pairing and the stand-in read the documentation
// alike.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A pairing that left its connection open keeps trying to reconnect, and this process would
  // never end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test: a pairing that never settles fails its test instead of hanging. */
const LIMIT = { timeout: 20_000 };

const CODE = '482913';

/** The interval the stand-in names: no heartbeat falls into a test. */
const NO_HEARTBEATS_MS = 600_000;

/** The times of the gateway client in these tests, small so that no test waits for longer than it must. */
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

/** The receipt of the bridge, as the character Discord takes. */
const EYES = String.fromCodePoint(0x1f440);

/** A synthetic id nothing in the stand-in has: the model counts up from far below these. */
const far = (n: number): string => String(FIRST_MADE_ID + 900_000n + BigInt(n));

/** An id nothing in the stand-in has. */
const NOWHERE = far(0);

/** Where a message of another server the bot is in stands: a server and a channel the stand-in has not. */
const IN_ANOTHER_SERVER = { guild_id: far(1), channel_id: far(2) };

/** One turn of the event loop. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** How long a pairing gets to settle once its signal has fired, before its test gives it up. */
const SETTLE_MS = 8000;

/** Whether a promise settles within `ms`. */
async function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = promise.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A payload of the gateway as it arrives on a socket. */
type Arrived = { op?: unknown; t?: unknown; s?: unknown; d?: unknown };

/**
 * Opens the sockets of a pairing as the pairing itself would, and lets a test change what
 * arrives on them before the gateway client reads it: undefined leaves a payload as it is,
 * null drops it, and anything else stands in its place. The stand-in sends what begins a
 * session (READY and the server) past every hook of its own.
 */
function socketThat(change: (payload: Arrived) => Arrived | null | undefined): OpenSocket {
  return (address, events) =>
    openSocket(address, {
      ...events,
      onText: (text) => {
        const changed = change(JSON.parse(text) as Arrived);
        if (changed === null) return;
        events.onText(changed === undefined ? text : JSON.stringify(changed));
      },
    });
}

/** Fails when a text holds the bot token or one of its parts. */
function assertNoToken(text: string, where: string): void {
  assert.equal(text.includes(BOT_TOKEN), false, `the token is in ${where}`);
  for (const part of BOT_TOKEN_PARTS) {
    assert.equal(text.includes(part), false, `a part of the token is in ${where}`);
  }
}

/**
 * Everything the stand-in recorded of what was sent to it, as one text to search: every request
 * with its headers, its query and its body, every socket and every frame. The stand-in keeps no
 * token where one belongs (the Authorization header, an Identify, a Resume): a record says there
 * which token it was. What the stand-in answered and sent is left out: a test may make it send
 * the token.
 */
function sentTo(fake: FakeDiscord): string {
  return JSON.stringify({
    requests: fake.requests.map(({ response: _answer, ...request }) => request),
    connections: fake.connections,
    frames: fake.frames,
    identifies: fake.identifies,
    resumes: fake.resumes,
    heartbeats: fake.heartbeats,
    refusedUpgrades: fake.refusedUpgrades,
  });
}

/** Everything an error says: its name, its message, its stack, its cause and every property of its own. */
function saidBy(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const own = Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error, name)));
  return [error.name, error.message, error.stack ?? '', String(error.cause), ...own].join('\n');
}

type Pairing = {
  fake: FakeDiscord;
  /** What `pairInChannel` returned. */
  result: Promise<Paired>;
  /** How the promise stands right now. */
  state(): 'pending' | 'resolved' | 'rejected';
  /** How often the pairing has said that it listens. */
  listened(): number;
  /** What the pairing told of messages that held the code and did not pair, in order. */
  notes: PairingNote[];
  /** Fires the signal the pairing was started with. */
  abort(): void;
  /** True once the pairing holds `count` notes, false after three seconds. */
  noted(count: number): Promise<boolean>;
  /** True once the pairing has said that it listens, false after three seconds. */
  listens(): Promise<boolean>;
};

/**
 * A stand-in Discord and a pairing that runs against it. The teardown fires the signal, waits
 * for the pairing to settle and checks what holds in every case: it settles; no connection is
 * left open; it wrote nothing to Discord (every request is a GET, and over the gateway nothing
 * went out but what keeps a session); it spent one session start at the most; and the token is
 * in nothing it sent outside the places where a token belongs.
 *
 * @param setup.listens Whether to wait for the pairing to say that it listens before returning.
 */
async function pair(
  t: TestContext,
  options: Partial<PairingOptions> = {},
  setup: { prepare?: (fake: FakeDiscord) => void; fake?: FakeDiscordOptions; listens?: boolean } = {},
): Promise<Pairing> {
  const fake = await new FakeDiscord({
    heartbeatIntervalMs: NO_HEARTBEATS_MS,
    identifyWindowMs: 0,
    ...setup.fake,
  }).start();
  setup.prepare?.(fake);
  const giveUp = new AbortController();
  let listened = 0;
  let heard: () => void = () => {};
  const listens = new Promise<void>((resolve) => {
    heard = resolve;
  });
  const notes: PairingNote[] = [];
  /** Those who wait for a note: each is told of every note. */
  const waiting = new Set<() => void>();
  const { listening, onNote, ...given } = options;
  const result = pairInChannel({
    token: BOT_TOKEN,
    code: CODE,
    guildId: IDS.guild,
    signal: giveUp.signal,
    // Counted first, and then handed to the test that has something to do at that moment.
    listening: () => {
      listened += 1;
      heard();
      listening?.();
    },
    onNote: (note) => {
      notes.push(note);
      for (const told of [...waiting]) told();
      onNote?.(note);
    },
    restBaseUrl: fake.apiUrl,
    timing: QUICK,
    ...given,
  });
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  result.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    },
  );
  t.after(async () => {
    giveUp.abort();
    const settled = await settles(result, SETTLE_MS);
    const closed = await fake.waitForNoConnections();
    const sent = sentTo(fake);
    await fake.stop();
    assert.equal(settled, true, 'the pairing did not settle once its signal had fired');
    assert.equal(closed, true, 'a connection was still open after the pairing had settled');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    assert.deepEqual(
      fake.requests.filter((request) => request.method !== 'GET' || request.bytes !== 0).map(routeOf),
      [],
      'the pairing wrote to Discord',
    );
    assert.deepEqual(
      [...new Set(fake.requests.map(routeOf))].filter(
        (route) => route !== ROUTES.gatewayBot && route !== ROUTES.channel,
      ),
      [],
      'the pairing asked for something else than the session starts and a channel',
    );
    const keepsASession: readonly (number | undefined)[] = [OP.HEARTBEAT, OP.IDENTIFY, OP.RESUME];
    assert.deepEqual(
      fake.frames.filter((frame) => !keepsASession.includes(frame.op)).map((frame) => frame.op),
      [],
      'the pairing sent something over the gateway that keeps no session',
    );
    assert.ok(fake.identifies.length <= 1, `the pairing identified ${fake.identifies.length} times`);
    assertNoToken(sent, 'what the pairing sent, outside the places where a token belongs');
  });
  if (setup.listens !== false) {
    assert.equal(await settles(listens, 5000), true, 'the pairing never said that it listens');
  }
  return {
    fake,
    result,
    state: () => state,
    listened: () => listened,
    notes,
    abort: () => giveUp.abort(),
    noted: (count) =>
      new Promise((resolve) => {
        const told = (): void => {
          if (notes.length < count) return;
          waiting.delete(told);
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiting.delete(told);
          resolve(notes.length >= count);
        }, 3000);
        waiting.add(told);
        told();
      }),
    listens: () => settles(listens, 3000),
  };
}

function routeOf(request: FakeRequest): string {
  return request.route === '' ? `${request.method} ${request.path}` : request.route;
}

/** The `PairingError` a pairing ended with. */
async function failure(result: Promise<unknown>): Promise<PairingError> {
  const error = await result.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof PairingError, `expected a PairingError, got ${String(error)}`);
  return error;
}

/** Asserts that a pairing ended for `reason`, with an error that holds no token and no id. */
async function assertFailed(pairing: Pairing, reason: PairingFailure): Promise<PairingError> {
  const error = await failure(pairing.result);
  assert.equal(error.reason, reason);
  assert.equal(error.cause, undefined);
  assertNoToken(saidBy(error), 'the error of the pairing');
  assert.doesNotMatch(error.message, /\d{17,}/, 'the error names an id');
  return error;
}

/** Asserts what holds after every pairing: the stand-in saw the connection closed. */
async function assertClosed(fake: FakeDiscord): Promise<void> {
  assert.equal(await fake.waitForNoConnections(), true, 'the connection was left open');
}

/** What the stand-in holds of the pairing message that pairs when the owner writes the code in the machine channel. */
const OWNER: Omit<Paired, 'messageId'> = {
  userId: IDS.owner,
  channelId: IDS.channel,
  name: 'Owner',
  username: 'owner',
};

// ----------------------------------------------------------------------------- the owner

describe('pairInChannel: the code from a person, at the top of a text channel of the server', () => {
  it(
    'names the writer as the owner and the channel as the machine channel, and closes its connection',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);

      const message = pairing.fake.owner.post(IDS.channel, CODE);
      const paired = await pairing.result;

      assert.deepEqual(paired, { ...OWNER, messageId: message.id });
      assert.equal(pairing.listened(), 1);
      assert.deepEqual(pairing.notes, []);
      // Its connection is closed, and the close ended the session.
      await assertClosed(pairing.fake);
      const [connection] = pairing.fake.connections;
      assert.deepEqual(
        [pairing.fake.connections.length, connection?.closeCode, connection?.closedBy],
        [1, 1000, 'client'],
      );
      assert.equal(pairing.fake.sessions[0]?.valid, false, 'the session was left to be resumed');
      // One session start, with the intents of the adapter.
      assert.deepEqual(
        pairing.fake.identifies.map(({ tokenKind, intents, outcome }) => [tokenKind, intents, outcome]),
        [['bot', PAIRING_INTENTS, 'ready']],
      );
      // The session starts were asked for once, the channel of the message once, and nothing else.
      assert.deepEqual(pairing.fake.requests.map(routeOf), [ROUTES.gatewayBot, ROUTES.channel]);
      assert.deepEqual(pairing.fake.calls(ROUTES.channel)[0]?.params, { channel: IDS.channel });
      // The pairing itself marks nothing: the proof does, once the owner has said yes.
      assert.equal(pairing.fake.world.message(message)?.reactions.size, 0);
    },
  );

  it(
    'takes the code in whichever text channel of the server it is written, with white space around it',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);

      const message = pairing.fake.owner.post(IDS.otherChannel, `  ${CODE} \n`);

      assert.deepEqual(await pairing.result, {
        ...OWNER,
        channelId: IDS.otherChannel,
        messageId: message.id,
      });
      await assertClosed(pairing.fake);
    },
  );

  it('makes whoever writes the code the owner, not a user it was told to expect', LIMIT, async (t) => {
    const pairing = await pair(t);

    const message = pairing.fake.stranger.post(IDS.channel, CODE);

    assert.deepEqual(await pairing.result, {
      userId: IDS.stranger,
      channelId: IDS.channel,
      messageId: message.id,
      name: 'Stranger',
      username: 'stranger',
    });
  });

  it('makes the first writer the owner when the code comes twice', LIMIT, async (t) => {
    const pairing = await pair(t);

    // Both are on their way before the pairing has taken either.
    const first = pairing.fake.stranger.post(IDS.otherChannel, CODE);
    pairing.fake.owner.post(IDS.channel, CODE);

    const paired = await pairing.result;
    assert.deepEqual(
      [paired.userId, paired.channelId, paired.messageId],
      [IDS.stranger, IDS.otherChannel, first.id],
    );
    assert.equal(pairing.fake.calls(ROUTES.channel).length, 1, 'nothing was asked for the second message');
  });

  it(
    'judges the messages in the order they came, also while Discord is slow to say what a channel is',
    LIMIT,
    async (t) => {
      let answer: () => void = () => {};
      const pairing = await pair(
        t,
        {},
        {
          prepare: (fake) => {
            answer = fake.hold(ROUTES.channel);
          },
        },
      );
      const thread = pairing.fake.owner.startThread(
        pairing.fake.owner.post(IDS.channel, 'a task'),
        'a thread',
      );

      // The code in a thread first, whose channel Discord has not answered for yet; then at the top.
      pairing.fake.owner.post(thread.id, CODE);
      const second = pairing.fake.owner.post(IDS.channel, CODE);
      assert.ok((await pairing.fake.waitForCalls(ROUTES.channel)) !== undefined);
      await pairing.fake.barrier();
      await turn();
      const whileAsking = [pairing.state(), pairing.fake.calls(ROUTES.channel).length, [...pairing.notes]];
      answer();

      assert.deepEqual(whileAsking, ['pending', 1, []]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: second.id });
      assert.deepEqual(pairing.notes, ['in_thread']);
    },
  );

  it(
    'shows the name Discord shows for the writer: the nickname of the server before the display name',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        {
          prepare: (fake) => {
            fake.onDispatch((dispatch) => {
              if (dispatch.t !== 'MESSAGE_CREATE') return undefined;
              const message = dispatch.d as MessagePayload;
              return {
                t: dispatch.t,
                d: { ...message, member: { ...(message.member as object), nick: 'Boss' } },
              };
            });
          },
        },
      );

      pairing.fake.owner.post(IDS.channel, CODE);

      const paired = await pairing.result;
      assert.deepEqual([paired.name, paired.username], ['Boss', 'owner']);
    },
  );

  it(
    'makes nobody the owner whose names or ids repeat the token: nothing of such a message is handed on',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        {
          prepare: (fake) => {
            fake.onDispatch((dispatch) => {
              if (dispatch.t !== 'MESSAGE_CREATE') return undefined;
              const message = dispatch.d as MessagePayload;
              if (message.author.id !== IDS.stranger) return undefined;
              return {
                t: dispatch.t,
                d: { ...message, member: { ...(message.member as object), nick: BOT_TOKEN } },
              };
            });
          },
        },
      );

      pairing.fake.stranger.post(IDS.channel, CODE);
      await pairing.fake.barrier();
      await turn();
      await turn();
      const afterTheStranger = [pairing.state(), pairing.fake.calls(ROUTES.channel).length];
      const message = pairing.fake.owner.post(IDS.channel, CODE);

      // Nothing of that message was read: not even its channel was asked for.
      assert.deepEqual(afterTheStranger, ['pending', 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    },
  );
});

// ----------------------------------------------------------------------------- listening

describe('pairInChannel: saying that it listens', () => {
  /** A pairing that is not shown the server when its session begins: the test sends it later. */
  const withoutTheServer = (): Partial<PairingOptions> => {
    let dropped = false;
    return {
      socket: socketThat((payload) => {
        if (payload.t !== 'GUILD_CREATE' || dropped) return undefined;
        dropped = true;
        return null;
      }),
    };
  };

  it(
    'says so once, when the gateway has shown the server that is expected, and not before',
    LIMIT,
    async (t) => {
      const pairing = await pair(t, withoutTheServer(), { listens: false });
      assert.ok((await pairing.fake.waitForIdentifies()) !== undefined);
      // The stand-in has sent READY and the server: the pairing was handed the first of the two.
      await pairing.fake.until(() => (pairing.fake.sessions[0]?.seq === 2 ? true : undefined));
      await pairing.fake.barrier();
      await turn();
      const afterReady = pairing.listened();

      // Another server, and the server while it is not available, show nothing.
      pairing.fake.dispatch('GUILD_CREATE', { ...pairing.fake.world.guildCreateJson(), id: NOWHERE });
      pairing.fake.dispatch('GUILD_CREATE', { id: IDS.guild, unavailable: true });
      await pairing.fake.barrier();
      await turn();
      await turn();
      const afterOthers = pairing.listened();
      // A code that is written before the pairing listens is seen by nobody.
      const early = pairing.fake.owner.post(IDS.channel, CODE);
      pairing.fake.dispatch('GUILD_CREATE', pairing.fake.world.guildCreateJson());
      pairing.fake.dispatch('GUILD_CREATE', pairing.fake.world.guildCreateJson());
      assert.equal(await pairing.listens(), true, 'the pairing never said that it listens');
      const message = pairing.fake.owner.post(IDS.channel, CODE);

      assert.deepEqual([afterReady, afterOthers], [0, 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.notEqual(early.id, message.id);
      assert.equal(pairing.listened(), 1);
    },
  );

  it('takes the code that is written at the very moment it says that it listens', LIMIT, async (t) => {
    let discord: FakeDiscord | undefined;
    let written: MessagePayload | undefined;
    const pairing = await pair(
      t,
      {
        // Whoever is told that the pairing listens writes the code at once.
        listening: () => {
          written = discord?.owner.post(IDS.channel, CODE);
        },
      },
      {
        prepare: (fake) => {
          discord = fake;
        },
      },
    );

    const paired = await pairing.result;
    assert.ok(written !== undefined, 'the code was never written');
    assert.deepEqual(paired, { ...OWNER, messageId: written.id });
    assert.equal(pairing.listened(), 1);
  });

  it(
    'does not say so once its signal has fired, also when the server is shown at that moment',
    LIMIT,
    async (t) => {
      // The server and the end of the pairing race each other: whichever comes first, a pairing
      // that was given up must not ask anybody for a code.
      for (let round = 0; round < 10; round += 1) {
        const pairing = await pair(t, withoutTheServer(), { listens: false });
        assert.ok((await pairing.fake.waitForIdentifies()) !== undefined);
        await pairing.fake.until(() => (pairing.fake.sessions[0]?.seq === 2 ? true : undefined));
        await turn();

        pairing.abort();
        pairing.fake.dispatch('GUILD_CREATE', pairing.fake.world.guildCreateJson());

        await assertFailed(pairing, 'aborted');
        await assertClosed(pairing.fake);
        await pairing.fake.barrier();
        assert.equal(pairing.listened(), 0, `round ${round}`);
      }
    },
  );

  it(
    'ends over what listening throws: it closes the connection and rejects with that very error',
    LIMIT,
    async (t) => {
      const thrown = new Error('the caller could not go on');
      const pairing = await pair(
        t,
        {
          listening: () => {
            throw thrown;
          },
        },
        { listens: false },
      );

      const error = await pairing.result.then(
        () => undefined,
        (reason: unknown) => reason,
      );

      assert.equal(error, thrown);
      assert.equal(pairing.listened(), 1);
      await assertClosed(pairing.fake);
      // The connection is gone: a code that comes now makes nobody the owner.
      pairing.fake.owner.post(IDS.channel, CODE);
      await pairing.fake.barrier();
      assert.equal(pairing.fake.calls(ROUTES.channel).length, 0);
    },
  );
});

// ----------------------------------------------------------------------------- where the code makes nobody the owner

describe('pairInChannel: the code where it makes nobody the owner', () => {
  it('tells the code in a thread apart, and goes on waiting', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;
    const onMessage = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');
    const loose = fake.owner.startThreadWithoutMessage(IDS.channel, 'another thread');

    fake.owner.post(onMessage.id, CODE);
    fake.owner.post(loose.id, CODE);
    assert.equal(await pairing.noted(2), true, 'the pairing did not tell');
    await turn();
    const afterThreads = pairing.state();
    const message = fake.owner.post(IDS.channel, CODE);

    assert.equal(afterThreads, 'pending');
    assert.deepEqual(pairing.notes, ['in_thread', 'in_thread']);
    assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
  });

  it('tells the code in a channel that is no text channel apart, and goes on waiting', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;
    const news = fake.world.addChannel({ type: CHANNEL_TYPE.GUILD_ANNOUNCEMENT, name: 'news' });

    fake.owner.post(news.id, CODE);
    assert.equal(await pairing.noted(1), true, 'the pairing did not tell');
    const message = fake.owner.post(IDS.channel, CODE);

    assert.deepEqual(pairing.notes, ['elsewhere']);
    assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
  });

  it(
    'is sent no direct message by Discord under its intents, and tells one apart where Discord sends it all the same',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;

      // The stand-in sends a direct message only to a session that asked for them, as Discord does.
      const direct = fake.owner.dm(CODE);
      await fake.barrier();
      await turn();
      const underItsIntents = [...pairing.notes];
      fake.dispatch('MESSAGE_CREATE', direct);
      assert.equal(await pairing.noted(1), true, 'the pairing did not tell');
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(underItsIntents, []);
      assert.deepEqual(pairing.notes, ['in_dm']);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      // Nothing was asked for the direct message: it stands in no server.
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel],
      );
    },
  );

  it(
    'tells when Discord does not say what the channel of the code is, makes nobody the owner over it, and goes on waiting',
    LIMIT,
    async (t) => {
      const refusals = [
        answers.serverError(),
        answers.reset(),
        answers.error(403, 50001),
        answers.json(200, { id: IDS.otherChannel, type: CHANNEL_TYPE.GUILD_TEXT, guild_id: IDS.guild }),
      ];
      assert.ok(refusals.length < PAIRING_TRY_LIMIT);
      const pairing = await pair(
        t,
        {},
        {
          prepare: (fake) => {
            for (const refusal of refusals) fake.script(ROUTES.channel, () => refusal);
          },
        },
      );
      const { fake } = pairing;

      for (const [index] of refusals.entries()) {
        fake.owner.post(IDS.channel, CODE);
        assert.equal(await pairing.noted(index + 1), true, `the pairing did not tell of answer ${index + 1}`);
      }
      const afterAll = pairing.state();
      const message = fake.owner.post(IDS.channel, CODE);

      assert.equal(afterAll, 'pending');
      // An answer about another channel is no answer about this one: the code stands elsewhere.
      assert.deepEqual(pairing.notes, ['unchecked', 'unchecked', 'unchecked', 'elsewhere']);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.deepEqual(fake.pendingScripts(), []);
    },
  );

  it(
    'waits for the answer about a channel no longer than one request may take, tells, and goes on waiting',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        { requestTimeoutMs: 300 },
        { prepare: (fake) => fake.script(ROUTES.channel, () => answers.hang()) },
      );
      const { fake } = pairing;

      const askedAt = performance.now();
      fake.owner.post(IDS.channel, CODE);
      assert.equal(await pairing.noted(1), true, 'the pairing did not tell');
      const took = performance.now() - askedAt;
      const afterIt = pairing.state();
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(pairing.notes, ['unchecked']);
      assert.ok(took >= 250 && took < 2500, `the pairing waited ${Math.round(took)}ms for the answer`);
      assert.equal(afterIt, 'pending');
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    },
  );

  it(
    'ignores the code from a bot, from a webhook, as an edit and in a message nobody typed, and what is no code at all: none of them is a try',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;

      fake.otherBot.post(IDS.channel, CODE);
      fake.webhook.post(IDS.channel, CODE);
      fake.world.createMessage(IDS.channel, fake.world.bot, { content: CODE });
      fake.owner.edit(fake.owner.post(IDS.channel, 'a typo'), CODE);
      fake.owner.system(IDS.channel, 18, { content: CODE });
      for (const text of [
        'hello',
        `the code is ${CODE}`,
        `${CODE}!`,
        `${CODE} ${CODE}`,
        '48291',
        '4829130',
      ]) {
        fake.owner.post(IDS.channel, text);
      }
      await fake.barrier();
      await turn();
      await turn();
      const afterAll = [pairing.state(), [...pairing.notes], fake.calls(ROUTES.channel).length];
      // None of them counted: the pairing is still there for the owner.
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(afterAll, ['pending', [], 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    },
  );

  it(
    'ignores what only shows the digits of the code: in another script, with spaces between them, behind a sign nobody sees, and in the name of an attached file',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const digits = [...CODE].map(Number);
      // The zero of the digits of other scripts: full width, Arabic-Indic and its eastern form,
      // Devanagari, Bengali and Thai. Taken for a code, each would be a wrong try.
      const zeros = [0xff10, 0x0660, 0x06f0, 0x0966, 0x09e6, 0x0e50];
      assert.ok(zeros.length >= PAIRING_TRY_LIMIT, 'as many scripts as a pairing takes tries');
      const texts = [
        ...zeros.map((zero) => digits.map((digit) => String.fromCodePoint(zero + digit)).join('')),
        `${CODE.slice(0, 3)} ${CODE.slice(3)}`,
        digits.join(' '),
        `${CODE.slice(0, 3)}\n${CODE.slice(3)}`,
        `${CODE}${String.fromCodePoint(0x200b)}`,
        `${String.fromCodePoint(0x202e)}${CODE}`,
      ];

      for (const text of texts) fake.owner.post(IDS.channel, text);
      // A file that is named like the code, without a text and beside a text that names it.
      fake.owner.postFile(IDS.channel, { name: CODE, data: 'a file' });
      fake.owner.postFile(IDS.channel, { name: `${CODE}.txt`, data: CODE }, `see ${CODE}.txt`);
      await fake.barrier();
      await turn();
      await turn();
      const afterAll = [pairing.state(), [...pairing.notes], fake.calls(ROUTES.channel).length];
      const message = fake.owner.post(IDS.channel, CODE);

      // None of them was a try either, or the pairing would have ended over them.
      assert.deepEqual(afterAll, ['pending', [], 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    },
  );

  it(
    'tells the code in another server the bot is in apart, asks nothing for it, and goes on waiting',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.owner.post(IDS.otherChannel, 'a line in the server of the pairing');

      // The same person writes the code in a text channel of another server.
      fake.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });
      assert.equal(await pairing.noted(1), true, 'the pairing did not tell');
      await turn();
      const afterIt = [pairing.state(), [...pairing.notes], fake.calls(ROUTES.channel).length];
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(afterIt, ['pending', ['in_other_server'], 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      // Nothing was asked for the message of the other server: it names the server it stands in.
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel],
      );
    },
  );

  it(
    'takes the code of its own server when the same code is written in two servers at once: written in the other server first, that one is told apart and the one in its own server pairs',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.owner.post(IDS.otherChannel, 'a line in the server of the pairing');

      // The two messages leave Discord one behind the other, with nothing between them.
      fake.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.deepEqual(pairing.notes, ['in_other_server']);
    },
  );

  it(
    'takes the code of its own server when the same code is written in two servers at once: written in its own server first, it pairs, and of the one in the other server nobody is told',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.owner.post(IDS.otherChannel, 'a line in the server of the pairing');

      const message = fake.owner.post(IDS.channel, CODE);
      // This one arrives while Discord is asked what the channel of the first is.
      fake.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });

      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      await fake.barrier();
      await turn();
      await turn();
      assert.deepEqual(pairing.notes, []);
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel],
      );
    },
  );

  it(
    'tells the code apart in a server the bot joins while the pairing waits, and says only once that it listens',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.owner.post(IDS.otherChannel, 'a line in the server of the pairing');

      // Somebody adds the bot to another server: Discord shows that server to the session.
      fake.dispatch('GUILD_CREATE', { id: IN_ANOTHER_SERVER.guild_id, name: 'friends', channels: [] });
      fake.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });
      assert.equal(await pairing.noted(1), true, 'the pairing did not tell');
      const afterIt = [pairing.state(), pairing.listened(), [...pairing.notes]];
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(afterIt, ['pending', 1, ['in_other_server']]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.equal(pairing.listened(), 1);
    },
  );

  it(
    'ignores another code in another server the bot is in: it is no try, nobody is told, and nothing is asked for it',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.stranger.post(IDS.otherChannel, 'a line in the server of the pairing');
      const written = PAIRING_TRY_LIMIT + 1;

      // Somebody writes codes in a text channel of another server, more often than a pairing
      // takes tries: whoever writes there is not to end the pairing of a server they are not in.
      for (let index = 0; index < written; index += 1) {
        fake.dispatch('MESSAGE_CREATE', {
          ...typed,
          ...IN_ANOTHER_SERVER,
          id: far(10 + index),
          content: `48291${index + 4}`,
        });
      }
      await fake.barrier();
      await turn();
      await turn();
      const afterAll = [pairing.state(), [...pairing.notes], fake.calls(ROUTES.channel).length];
      const message = fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(afterAll, ['pending', [], 0]);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel],
      );
    },
  );

  it(
    'tells the code in a post of a forum apart as one in a thread, and the code in the chat of a voice channel as one in no text channel',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      // documented: resources/channel (Channel Types): GUILD_VOICE is 2, "a voice channel within a server".
      const voice = fake.world.addChannel({ type: 2, name: 'voice' });

      const post = fake.owner.startPost(IDS.forum, 'a post', CODE);
      assert.equal(await pairing.noted(1), true, 'the pairing did not tell of the post');
      const spoken = fake.owner.post(voice.id, CODE);
      assert.equal(await pairing.noted(2), true, 'the pairing did not tell of the chat');
      const afterBoth = pairing.state();
      const message = fake.owner.post(IDS.channel, CODE);

      assert.equal(afterBoth, 'pending');
      assert.deepEqual(pairing.notes, ['in_thread', 'elsewhere']);
      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [post.message.channel_id, spoken.channel_id, IDS.channel],
      );
    },
  );

  it(
    'takes the code of its own run alone: of two runs that wait in one server, each pairs on its own code and not on the code of the other, of which nobody is told',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: 0,
      }).start();
      t.after(() => fake.stop());
      const OTHER_CODE = '271828';
      /** One run that waits for `code`, and says when it listens. */
      const run = (
        code: string,
      ): { result: Promise<Paired>; listens: Promise<void>; notes: PairingNote[] } => {
        const notes: PairingNote[] = [];
        let heard: () => void = () => {};
        const listens = new Promise<void>((resolve) => {
          heard = resolve;
        });
        const result = pairInChannel({
          token: BOT_TOKEN,
          code,
          guildId: IDS.guild,
          signal: new AbortController().signal,
          listening: heard,
          onNote: (note) => notes.push(note),
          restBaseUrl: fake.apiUrl,
          timing: QUICK,
        });
        return { result, listens, notes };
      };
      const one = run(CODE);
      const two = run(OTHER_CODE);
      await Promise.all([one.listens, two.listens]);
      let onePaired = false;
      one.result.then(
        () => {
          onePaired = true;
        },
        () => {},
      );

      // The code of the second run, written by a stranger in the channel the first run is meant for.
      const forTwo = fake.stranger.post(IDS.channel, OTHER_CODE);
      const second = await two.result;
      await fake.barrier();
      await turn();
      await turn();
      const afterTheOtherCode = onePaired;
      const forOne = fake.owner.post(IDS.otherChannel, CODE);
      const first = await one.result;

      assert.deepEqual(
        [second.userId, second.channelId, second.messageId],
        [IDS.stranger, IDS.channel, forTwo.id],
      );
      assert.equal(afterTheOtherCode, false, 'the first run paired on the code of the second');
      assert.deepEqual(
        [first.userId, first.channelId, first.messageId],
        [IDS.owner, IDS.otherChannel, forOne.id],
      );
      // A wrong code is told to nobody, and nothing is asked for it.
      assert.deepEqual([one.notes, two.notes], [[], []]);
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel, IDS.otherChannel],
      );
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was left open');
    },
  );
});

// ----------------------------------------------------------------------------- tries

describe('pairInChannel: tries', () => {
  it(
    'counts a message of a person that holds another code as a wrong try, and gives up at the fifth',
    LIMIT,
    async (t) => {
      assert.equal(PAIRING_TRY_LIMIT, 5);
      const pairing = await pair(t);
      const { fake } = pairing;
      const guesses = ['482914', '000000', '999999', '123456', '654321'];

      for (const guess of guesses.slice(0, -1)) fake.stranger.post(IDS.channel, guess);
      await fake.barrier();
      await turn();
      await turn();
      const afterFour = pairing.state();
      fake.stranger.post(IDS.otherChannel, guesses.at(-1) ?? '');

      assert.equal(afterFour, 'pending');
      await assertFailed(pairing, 'tries');
      await assertClosed(fake);
      assert.deepEqual(pairing.notes, [], 'a wrong code is told to nobody');
      assert.equal(fake.calls(ROUTES.channel).length, 0, 'nothing is asked for a wrong code');
      // The connection is gone: the code now comes too late.
      fake.owner.post(IDS.channel, CODE);
      await fake.barrier();
      assert.equal(fake.calls(ROUTES.channel).length, 0);
    },
  );

  it('still pairs on the code after four tries', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');

    fake.owner.post(IDS.channel, '482914');
    fake.owner.post(thread.id, CODE);
    fake.owner.post(IDS.channel, '482915');
    fake.owner.post(thread.id, CODE);
    assert.equal(await pairing.noted(2), true);
    const message = fake.owner.post(IDS.channel, CODE);

    assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    assert.deepEqual(pairing.notes, ['in_thread', 'in_thread']);
  });

  it(
    'counts the code in a place where it cannot pair as a try as well, and tells of each',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');

      for (let written = 0; written < PAIRING_TRY_LIMIT; written += 1) fake.owner.post(thread.id, CODE);

      await assertFailed(pairing, 'tries');
      assert.deepEqual(
        pairing.notes,
        Array.from({ length: PAIRING_TRY_LIMIT }, () => 'in_thread'),
      );
      await assertClosed(fake);
    },
  );

  it(
    'counts the code in another server the bot is in as a try as well, and tells of each',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const typed = fake.owner.post(IDS.otherChannel, 'a line in the server of the pairing');

      for (let written = 0; written < PAIRING_TRY_LIMIT; written += 1) {
        fake.dispatch('MESSAGE_CREATE', {
          ...typed,
          ...IN_ANOTHER_SERVER,
          id: far(10 + written),
          content: CODE,
        });
      }

      await assertFailed(pairing, 'tries');
      assert.deepEqual(
        pairing.notes,
        Array.from({ length: PAIRING_TRY_LIMIT }, () => 'in_other_server'),
      );
      assert.equal(fake.calls(ROUTES.channel).length, 0, 'nothing is asked for a code in another server');
      await assertClosed(fake);
    },
  );

  it('counts a message that Discord sends again as the one try it is', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;
    const guesses = [1, 2, 3, 4].map((guess) => fake.stranger.post(IDS.channel, `48291${guess + 3}`));
    assert.equal(guesses.length, PAIRING_TRY_LIMIT - 1);

    // The same four messages, three times over.
    for (const guess of [...guesses, ...guesses]) fake.dispatch('MESSAGE_CREATE', guess);
    await fake.barrier();
    await turn();
    await turn();
    const afterTwelve = pairing.state();
    fake.stranger.post(IDS.channel, '111111');

    assert.equal(afterTwelve, 'pending');
    await assertFailed(pairing, 'tries');
  });

  it('tells once of a message that Discord sends again', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');
    const misplaced = fake.owner.post(thread.id, CODE);
    assert.equal(await pairing.noted(1), true, 'the pairing did not tell');

    fake.dispatch('MESSAGE_CREATE', misplaced);
    fake.dispatch('MESSAGE_CREATE', misplaced);
    // Messages are judged in their order: the two are judged by the time the code pairs.
    const message = fake.owner.post(IDS.channel, CODE);

    assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    assert.deepEqual(pairing.notes, ['in_thread']);
  });

  it(
    'ends over what the note throws: it closes the connection and rejects with that very error',
    LIMIT,
    async (t) => {
      const thrown = new Error('the caller could not say it');
      const pairing = await pair(t, {
        onNote: () => {
          throw thrown;
        },
      });
      const { fake } = pairing;
      const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread');

      fake.owner.post(thread.id, CODE);

      const error = await pairing.result.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      assert.equal(error, thrown);
      await assertClosed(fake);
    },
  );
});

// ----------------------------------------------------------------------------- it reads and never writes

describe('pairInChannel: no task can be started through its connection', () => {
  it(
    'answers no message, adds no reaction and acknowledges no click, whatever the owner does while it waits',
    LIMIT,
    async (t) => {
      const pairing = await pair(t);
      const { fake } = pairing;
      const card = fake.world.createMessage(IDS.channel, fake.world.bot, {
        content: 'a card of an earlier day',
        components: [
          {
            type: COMPONENT_TYPE.ACTION_ROW,
            components: [
              {
                type: COMPONENT_TYPE.BUTTON,
                style: BUTTON_STYLE.PRIMARY,
                label: 'Approve',
                custom_id: 'approve|1',
              },
            ],
          },
        ],
      });

      const task = fake.owner.post(IDS.channel, 'run the tests');
      fake.owner.post(IDS.channel, `<@${IDS.bot}> status`);
      const thread = fake.owner.startThread(task, 'a task');
      fake.owner.post(thread.id, 'and then deploy');
      const click = fake.owner.click(card, 'approve|1');
      await fake.barrier();
      await turn();
      await turn();
      const message = fake.owner.post(IDS.channel, CODE);
      await pairing.result;

      // Everything it sent is in the records of the stand-in: the two questions, and nothing else.
      assert.deepEqual(fake.requests.map(routeOf), [ROUTES.gatewayBot, ROUTES.channel]);
      assert.equal(fake.world.interactions.get(click.id)?.answered, undefined, 'the click was acknowledged');
      const written: FakeMessage[] = fake.world.botMessages();
      assert.deepEqual(
        written.map((each) => each.id),
        [card.id],
        'the bot wrote something',
      );
      for (const each of [task, message]) assert.equal(fake.world.message(each)?.reactions.size, 0);
      assert.deepEqual(pairing.notes, []);
    },
  );
});

// ----------------------------------------------------------------------------- the budget of session starts

describe('pairInChannel: the session starts', () => {
  it(
    'reads the budget first, and connects to nothing with fewer left than the daemon keeps',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        {
          listens: false,
          prepare: (fake) =>
            fake.setSessionStarts({ remaining: SESSION_STARTS_KEPT - 1, resetAfterMs: 3_600_000 }),
        },
      );

      const error = await assertFailed(pairing, 'few_starts');

      assert.ok(
        error.resetAfterMs !== undefined && error.resetAfterMs > 3_590_000 && error.resetAfterMs <= 3_600_000,
      );
      assert.deepEqual(pairing.fake.requests.map(routeOf), [ROUTES.gatewayBot]);
      assert.deepEqual(pairing.fake.connections, [], 'a socket was opened');
      assert.deepEqual(pairing.fake.identifies, []);
      assert.equal(
        pairing.fake.sessionStartLimit.remaining,
        SESSION_STARTS_KEPT - 1,
        'a session start was spent',
      );
      assert.equal(pairing.listened(), 0);
    },
  );

  it(
    'identifies at once with exactly as many left as the daemon keeps, where the daemon would wait five minutes first',
    LIMIT,
    async (t) => {
      const startedAt = performance.now();
      const pairing = await pair(
        t,
        {},
        { prepare: (fake) => fake.setSessionStarts({ remaining: SESSION_STARTS_KEPT }) },
      );
      const took = performance.now() - startedAt;

      const message = pairing.fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
      assert.ok(took < 5000, `the pairing took ${Math.round(took)}ms to listen`);
      assert.equal(
        pairing.fake.sessionStartLimit.remaining,
        SESSION_STARTS_KEPT - 1,
        'one session start was spent',
      );
    },
  );

  it(
    'spends one session start and no second one: an Identify that Discord answers with Invalid Session ends the pairing',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        { listens: false, prepare: (fake) => fake.nextIdentify({ invalidSession: false }) },
      );

      await assertFailed(pairing, 'connection');

      await assertClosed(pairing.fake);
      assert.deepEqual(
        pairing.fake.identifies.map(({ outcome }) => outcome),
        ['invalid_session'],
      );
      assert.equal(pairing.fake.sessionStartLimit.remaining, 999);
      assert.equal(pairing.listened(), 0);
    },
  );

  it('does not start a second session when the first is lost and cannot be resumed', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;

    fake.invalidateSession();
    fake.cutConnection();

    await assertFailed(pairing, 'connection');
    await assertClosed(fake);
    assert.equal(fake.identifies.length, 1);
    assert.ok(fake.resumes.length >= 1, 'the session was not even tried to be resumed');
    assert.equal(fake.sessionStartLimit.remaining, 999);
  });

  it('resumes a session whose connection drops, which costs no start, and pairs on it', LIMIT, async (t) => {
    const pairing = await pair(t);
    const { fake } = pairing;

    fake.cutConnection();
    assert.ok((await fake.waitForResumes()) !== undefined, 'the session was not resumed');
    await fake.until(() => (fake.resumes[0]?.outcome === 'resumed' ? true : undefined));
    const message = fake.owner.post(IDS.channel, CODE);

    assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    assert.equal(fake.identifies.length, 1);
    assert.equal(fake.sessionStartLimit.remaining, 999);
    assert.equal(pairing.listened(), 1);
  });
});

// ----------------------------------------------------------------------------- two Identifies apart

describe('pairInChannel: the time Discord allows one Identify in', () => {
  /** The time in which the stand-in of these tests takes one Identify, as Discord does in five seconds. */
  const WINDOW_MS = 300;

  /** A time between two Identifies that no test here waits out. */
  const LONG_MS = 60_000;

  it(
    'pairs in a run that begins when another has just ended: its Identify waits until its process has run for as long as two Identifies are kept apart',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: WINDOW_MS,
      }).start();
      t.after(() => fake.stop());
      /** One run of the pairing in a process of its own, which began `ranFor` milliseconds before the run. */
      const run = (code: string, ranFor: number): Promise<Paired> => {
        const began = performance.now() - ranFor;
        return pairInChannel({
          token: BOT_TOKEN,
          code,
          guildId: IDS.guild,
          signal: new AbortController().signal,
          // The owner writes the code as soon as the pairing listens.
          listening: () => {
            fake.owner.post(IDS.channel, code);
          },
          restBaseUrl: fake.apiUrl,
          timing: { ...QUICK, identifySpacingMs: WINDOW_MS + 100 },
          ranForMs: () => performance.now() - began,
        });
      };

      const first = await run(CODE, LONG_MS);
      const second = await run('271828', 0);

      assert.deepEqual([first.userId, second.userId], [IDS.owner, IDS.owner]);
      // Each run identified once, and Discord took both: no session start was spent for nothing.
      assert.deepEqual(
        fake.identifies.map(({ outcome }) => outcome),
        ['ready', 'ready'],
      );
      assert.equal(fake.sessionStartLimit.remaining, 998);
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was left open');
    },
  );

  it(
    'waits the whole of that time when it is not told how long its process has run, or is told nothing it can read',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: WINDOW_MS,
      }).start();
      t.after(() => fake.stop());
      const untold: readonly PairingOptions['ranForMs'][] = [
        undefined,
        () => Number.NaN,
        () => -1,
        () => {
          throw new Error('the clock of the process cannot be read');
        },
      ];

      // One run after the other, each when the one before has just ended.
      for (const [index, ranForMs] of untold.entries()) {
        const code = `27182${index}`;
        const paired = await pairInChannel({
          token: BOT_TOKEN,
          code,
          guildId: IDS.guild,
          signal: new AbortController().signal,
          listening: () => {
            fake.owner.post(IDS.channel, code);
          },
          restBaseUrl: fake.apiUrl,
          timing: { ...QUICK, identifySpacingMs: WINDOW_MS + 100 },
          ...(ranForMs === undefined ? {} : { ranForMs }),
        });
        assert.equal(paired.userId, IDS.owner, `run ${index + 1}`);
      }

      assert.deepEqual(
        fake.identifies.map(({ outcome }) => outcome),
        untold.map(() => 'ready'),
      );
    },
  );

  it(
    'keeps two Identifies apart by the time the gateway client keeps its own apart, where the caller names no other',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: WINDOW_MS,
      }).start();
      t.after(() => fake.stop());
      const { identifySpacingMs: _named, ...unnamed } = QUICK;
      const run = (code: string, options: Partial<PairingOptions>): Promise<Paired> =>
        pairInChannel({
          token: BOT_TOKEN,
          code,
          guildId: IDS.guild,
          signal: new AbortController().signal,
          listening: () => {
            fake.owner.post(IDS.channel, code);
          },
          restBaseUrl: fake.apiUrl,
          ...options,
        });
      // A run that waits for nothing identifies, and ends.
      await run(CODE, { timing: QUICK });

      // The next begins at once, in a process that will have run for that time in a moment.
      const began = performance.now();
      const left = WINDOW_MS + 100;
      const paired = await run('271828', {
        timing: unnamed,
        ranForMs: () => DEFAULT_TIMING.identifySpacingMs - left + (performance.now() - began),
      });

      assert.equal(paired.userId, IDS.owner);
      assert.deepEqual(
        fake.identifies.map(({ outcome }) => outcome),
        ['ready', 'ready'],
      );
    },
  );

  it(
    'identifies at once in a process that has run for longer than that, however long two Identifies are kept apart',
    LIMIT,
    async (t) => {
      const pairing = await pair(t, {
        timing: { ...QUICK, identifySpacingMs: LONG_MS },
        ranForMs: () => LONG_MS,
      });

      const message = pairing.fake.owner.post(IDS.channel, CODE);

      assert.deepEqual(await pairing.result, { ...OWNER, messageId: message.id });
    },
  );

  it(
    'reads the session starts before it waits: with too few left it ends at once, also in a process that has only just begun',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        { timing: { ...QUICK, identifySpacingMs: LONG_MS }, ranForMs: () => 0 },
        {
          listens: false,
          prepare: (fake) => fake.setSessionStarts({ remaining: SESSION_STARTS_KEPT - 1 }),
        },
      );

      await assertFailed(pairing, 'few_starts');

      assert.deepEqual(pairing.fake.requests.map(routeOf), [ROUTES.gatewayBot]);
      assert.deepEqual(pairing.fake.connections, [], 'a socket was opened');
    },
  );

  it('gives the wait up when its signal fires: it opens no socket and leaves no timer', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      // The gateway client waits for the session starts for longer than this test runs.
      { timing: { ...QUICK, askTimeoutMs: 15_000, identifySpacingMs: LONG_MS }, ranForMs: () => 0 },
      { listens: false },
    );
    const asked = await pairing.fake.waitForCalls(ROUTES.gatewayBot);
    await pairing.fake.barrier();
    await turn();
    await turn();
    const whileItWaits = [pairing.state(), pairing.fake.connections.length];

    const firedAt = performance.now();
    pairing.abort();
    await assertFailed(pairing, 'aborted');
    const took = performance.now() - firedAt;

    assert.ok(asked !== undefined, 'the pairing never asked for the session starts');
    assert.deepEqual(whileItWaits, ['pending', 0]);
    assert.ok(took < 5000, `the pairing took ${Math.round(took)}ms to give up`);
    await pairing.fake.barrier();
    assert.deepEqual([pairing.fake.connections.length, pairing.fake.identifies.length], [0, 0]);
    // A timer that was left would keep this process from ending: the check at the end of this file fails then.
  });
});

// ----------------------------------------------------------------------------- the signal

describe('pairInChannel: the signal', () => {
  it('rejects when the signal fires, and closes the connection', LIMIT, async (t) => {
    const pairing = await pair(t);
    pairing.fake.owner.post(IDS.channel, 'not the code');

    pairing.abort();

    await assertFailed(pairing, 'aborted');
    await assertClosed(pairing.fake);
    assert.equal(pairing.fake.connections.length, 1);
    assert.equal(pairing.fake.connections[0]?.closeCode, 1000);
  });

  it('rejects at once and asks Discord nothing when the signal has fired before', LIMIT, async (t) => {
    const fired = new AbortController();
    fired.abort();
    const pairing = await pair(t, { signal: fired.signal }, { listens: false });

    await assertFailed(pairing, 'aborted');
    await pairing.fake.barrier();
    assert.equal(pairing.fake.requests.length, 0);
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.listened(), 0);
  });

  it(
    'does not say that it listens once the signal has fired, also when the server is shown at that very moment',
    LIMIT,
    async (t) => {
      const given = new AbortController();
      const pairing = await pair(
        t,
        {
          signal: given.signal,
          // The signal fires when the server arrives, before the gateway client has read it.
          socket: socketThat((payload) => {
            if (payload.t === 'GUILD_CREATE') given.abort();
            return undefined;
          }),
        },
        { listens: false },
      );

      await assertFailed(pairing, 'aborted');
      await assertClosed(pairing.fake);
      assert.equal(pairing.fake.identifies.length, 1, 'the server was never shown');
      assert.equal(pairing.listened(), 0);
    },
  );

  it(
    'opens no socket when the signal fires while Discord is still asked for the session starts',
    LIMIT,
    async (t) => {
      let answer: () => void = () => {};
      const pairing = await pair(
        t,
        {},
        {
          listens: false,
          prepare: (fake) => {
            answer = fake.hold(ROUTES.gatewayBot);
          },
        },
      );
      const asked = await pairing.fake.waitForCalls(ROUTES.gatewayBot);

      pairing.abort();
      await assertFailed(pairing, 'aborted');
      answer();
      await pairing.fake.barrier();

      assert.ok(asked !== undefined, 'the pairing never asked for the session starts');
      assert.equal(pairing.fake.connections.length, 0);
      assert.equal(pairing.fake.identifies.length, 0);
      assert.equal(pairing.listened(), 0);
    },
  );

  it(
    'gives up the question about a channel when the signal fires while Discord is asked',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        { prepare: (fake) => fake.handle(ROUTES.channel, () => answers.hang()) },
      );
      pairing.fake.owner.post(IDS.channel, CODE);
      assert.ok((await pairing.fake.waitForCalls(ROUTES.channel)) !== undefined);

      const firedAt = performance.now();
      pairing.abort();
      await assertFailed(pairing, 'aborted');
      const took = performance.now() - firedAt;

      assert.ok(took < 5000, `the pairing took ${Math.round(took)}ms to give up`);
      await assertClosed(pairing.fake);
    },
  );

  it('keeps trying while Discord cannot be reached, until the signal fires', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {},
      { listens: false, prepare: (fake) => fake.handle(ROUTES.gatewayBot, () => answers.reset()) },
    );
    const attempts = await pairing.fake.waitForCalls(ROUTES.gatewayBot, 3, 15_000);
    const stillWaiting = pairing.state();

    const firedAt = performance.now();
    pairing.abort();
    await assertFailed(pairing, 'aborted');
    const took = performance.now() - firedAt;

    assert.ok(attempts !== undefined, 'the pairing did not try again');
    assert.equal(stillWaiting, 'pending');
    assert.ok(took < 8000, `the pairing took ${Math.round(took)}ms to give up`);
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.listened(), 0);
  });
});

// ----------------------------------------------------------------------------- what ends it for good

describe('pairInChannel: the token and the application', () => {
  it('rejects when Discord refuses the token, and opens no socket', LIMIT, async (t) => {
    const refused = ['another', 'token', 'of', 'a', 'test'].join('.');
    const pairing = await pair(t, { token: refused }, { listens: false });

    const error = await assertFailed(pairing, 'token_refused');

    assert.equal(saidBy(error).includes(refused), false);
    assert.deepEqual(pairing.fake.requests.map(routeOf), [ROUTES.gatewayBot]);
    assert.equal(pairing.fake.requests[0]?.tokenKind, 'other');
    assert.equal(pairing.fake.connections.length, 0);
    assert.equal(pairing.listened(), 0);
  });

  it('rejects for a token no request can carry, and sends nothing', LIMIT, async (t) => {
    const pairing = await pair(t, { token: `a token\nwith a line break` }, { listens: false });

    await assertFailed(pairing, 'token_refused');
    await pairing.fake.barrier();
    assert.equal(pairing.fake.requests.length, 0);
    assert.equal(pairing.fake.connections.length, 0);
  });

  it(
    'rejects when Discord does not allow its intents: the switch for the content of messages is off',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        {
          listens: false,
          prepare: (fake) => {
            fake.world.privilegedIntents = 0;
          },
        },
      );

      await assertFailed(pairing, 'intents');
      await assertClosed(pairing.fake);
      assert.deepEqual(
        pairing.fake.identifies.map(({ outcome, closeCode }) => [outcome, closeCode]),
        [['closed', 4014]],
      );
      assert.equal(pairing.listened(), 0);
    },
  );

  it(
    'rejects for a refused token when the gateway refuses the one the request for the session starts had passed',
    LIMIT,
    async (t) => {
      const pairing = await pair(
        t,
        {},
        { listens: false, prepare: (fake) => fake.nextIdentify({ close: 4004 }) },
      );

      await assertFailed(pairing, 'token_refused');
      await assertClosed(pairing.fake);
      assert.deepEqual(pairing.fake.requests.map(routeOf), [ROUTES.gatewayBot]);
      assert.equal(pairing.fake.identifies.length, 1);
      assert.equal(pairing.listened(), 0);
    },
  );

  it('rejects when the gateway names a bot under what is no id of Discord', LIMIT, async (t) => {
    const pairing = await pair(
      t,
      {
        socket: socketThat((payload) =>
          payload.t === 'READY'
            ? { ...payload, d: { ...(payload.d as object), user: { id: 'the bot' } } }
            : undefined,
        ),
      },
      { listens: false },
    );

    await assertFailed(pairing, 'connection');
    await assertClosed(pairing.fake);
    assert.equal(pairing.listened(), 0);
  });
});

// ----------------------------------------------------------------------------- refused before anything is sent

describe('pairInChannel: refused before anything is sent', () => {
  it(
    'rejects a code that is not PAIRING_CODE_DIGITS decimal digits, and a server that is no id',
    LIMIT,
    async () => {
      assert.equal(CODE.length, PAIRING_CODE_DIGITS);
      const fake = await new FakeDiscord().start();
      try {
        let listened = 0;
        const base = {
          token: BOT_TOKEN,
          signal: new AbortController().signal,
          listening: (): void => {
            listened += 1;
          },
          restBaseUrl: fake.apiUrl,
        };
        const codes: readonly unknown[] = ['', '48291', '4829130', '48291x', ' 482913', 482_913, undefined];
        for (const code of codes) {
          const options: PairingOptions = { ...base, code: code as string, guildId: IDS.guild };
          await assert.rejects(pairInChannel(options), TypeError, String(code));
        }
        for (const guildId of ['', 'machines', '42', undefined]) {
          const options: PairingOptions = { ...base, code: CODE, guildId: guildId as string };
          await assert.rejects(pairInChannel(options), TypeError, String(guildId));
        }
        await fake.barrier();
        assert.equal(fake.requests.length, 0);
        assert.equal(fake.connections.length, 0);
        assert.equal(listened, 0);
      } finally {
        await fake.stop();
      }
    },
  );

  it(
    'rejects an address that would carry the token to another host unencrypted, with an error that repeats neither',
    LIMIT,
    async () => {
      const fake = await new FakeDiscord().start();
      try {
        let listened = 0;
        const base = {
          token: BOT_TOKEN,
          code: CODE,
          guildId: IDS.guild,
          signal: new AbortController().signal,
          listening: (): void => {
            listened += 1;
          },
        };
        const refused: readonly PairingOptions[] = [
          { ...base, restBaseUrl: 'http://discord.example.com/api/v10' },
          { ...base, restBaseUrl: 'not an address' },
          { ...base, restBaseUrl: fake.apiUrl, gatewayUrl: 'ws://gateway.example.com/' },
          { ...base, restBaseUrl: fake.apiUrl, gatewayUrl: 'not an address' },
        ];
        for (const options of refused) {
          const error = await pairInChannel(options).then(
            () => undefined,
            (reason: unknown) => reason,
          );
          assert.ok(error instanceof Error && !(error instanceof PairingError), 'the pairing was started');
          assertNoToken(saidBy(error), 'the error');
          assert.doesNotMatch(error.message, /example\.com/);
        }
        await fake.barrier();
        assert.equal(fake.requests.length, 0);
        assert.equal(fake.connections.length, 0);
        assert.equal(listened, 0);
      } finally {
        await fake.stop();
      }
    },
  );
});

// ----------------------------------------------------------------------------- the proof

describe('proveChannel: the bot shows that it can work in the channel', () => {
  const THREAD = '머신 연결';
  const LINE = '이 채널은 이제 머신 studio의 채널입니다.';

  type Proving = {
    fake: FakeDiscord;
    /** The pairing message: the code, written by the owner at the top of the machine channel. */
    message: MessagePayload;
    prove(options?: Partial<ProofOptions>): Promise<Proof>;
  };

  /**
   * A stand-in in whose machine channel the owner has written the code. The teardown checks that
   * the stand-in did not fail and that the token is in nothing the proof sent outside the places
   * where a token belongs, and in no result of the proof.
   */
  async function proving(t: TestContext): Promise<Proving> {
    const fake = await new FakeDiscord().start();
    const results: Proof[] = [];
    t.after(async () => {
      const sent = sentTo(fake);
      await fake.stop();
      assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
      assert.deepEqual(fake.connections, [], 'the proof opened a socket of the gateway');
      assertNoToken(sent, 'what the proof sent, outside the places where a token belongs');
      assertNoToken(JSON.stringify(results), 'a result of the proof');
    });
    const message = fake.owner.post(IDS.channel, CODE);
    return {
      fake,
      message,
      prove: async (options = {}) => {
        const result = await proveChannel({
          token: BOT_TOKEN,
          channelId: IDS.channel,
          messageId: message.id,
          threadName: THREAD,
          text: LINE,
          restBaseUrl: fake.apiUrl,
          ...options,
        });
        results.push(result);
        return result;
      },
    };
  }

  it(
    'adds the receipt of the bridge to the pairing message, starts a thread on it and posts the one line there, each once and in that order',
    LIMIT,
    async (t) => {
      const { fake, message, prove } = await proving(t);

      assert.deepEqual(await prove(), { ok: true });

      assert.deepEqual(
        fake.requests.map((request) => [routeOf(request), request.tokenKind]),
        [
          [ROUTES.createReaction, 'bot'],
          [ROUTES.startThreadFromMessage, 'bot'],
          [ROUTES.createMessage, 'bot'],
        ],
      );
      const [react, start, post] = fake.requests;
      assert.deepEqual(react?.params, {
        channel: IDS.channel,
        message: message.id,
        emoji: encodeURIComponent(EYES),
      });
      // The thread is asked for as the adapter asks for the thread of a task.
      assert.deepEqual(start?.params, { channel: IDS.channel, message: message.id });
      assert.deepEqual(start?.body, { name: THREAD, auto_archive_duration: 10_080 });
      // The line goes into the thread, which has the id of the message, as the adapter sends Markdown.
      assert.deepEqual(post?.params, { channel: message.id });
      assert.deepEqual(post?.body, {
        content: LINE,
        allowed_mentions: { parse: [] },
        flags: MESSAGE_FLAG.SUPPRESS_EMBEDS,
      });
      const pairingMessage = fake.world.message(message);
      assert.deepEqual([...(pairingMessage?.reactions.get(EYES) ?? [])], [IDS.bot]);
      assert.equal(pairingMessage?.threadId, message.id);
      assert.deepEqual(
        fake.world.messagesIn(message.id).map((each) => [each.author.id, each.content]),
        [[IDS.bot, LINE]],
      );
    },
  );

  it('notifies nobody, whatever the line holds', LIMIT, async (t) => {
    const { fake, message, prove } = await proving(t);
    const loud = `<@${IDS.owner}> <@&${IDS.role}> @everyone @here https://example.com/`;

    assert.deepEqual(await prove({ text: loud }), { ok: true });

    const [posted] = fake.world.messagesIn(message.id);
    assert.equal(posted?.content, loud);
    assert.deepEqual([posted?.mentions, posted?.mentionRoles, posted?.mentionEveryone], [[], [], false]);
    assert.deepEqual(posted?.allowedMentions, { parse: [] });
    // Nor does a text that begins as the bridge writes the mention of its owner, with an id the
    // proof was handed or with the bot: the proof has no owner to list.
    for (const id of [IDS.channel, IDS.bot, 'the message']) {
      const other = fake.owner.post(IDS.channel, CODE);
      const text = `<@${id === 'the message' ? other.id : id}>\n\nis told nothing`;
      assert.deepEqual(await prove({ messageId: other.id, text }), { ok: true }, id);
      const [line] = fake.world.messagesIn(other.id);
      assert.equal(line?.content, text);
      assert.deepEqual(line?.allowedMentions, { parse: [] }, id);
    }
  });

  it('gives a step up that Discord does not answer in the time one request may take', LIMIT, async (t) => {
    const { fake, prove } = await proving(t);
    fake.script(ROUTES.startThreadFromMessage, () => answers.hang());

    const startedAt = performance.now();
    const result = await prove({ requestTimeoutMs: 300 });
    const took = performance.now() - startedAt;

    assert.deepEqual(result, { ok: false, step: 'thread', problem: 'unreachable' });
    assert.ok(took >= 250 && took < 2500, `the proof waited ${Math.round(took)}ms for the answer`);
    assert.equal(fake.calls(ROUTES.createMessage).length, 0);
  });

  const steps = [
    ['react', ROUTES.createReaction, ['READ_MESSAGE_HISTORY', 'ADD_REACTIONS'], 0],
    ['thread', ROUTES.startThreadFromMessage, ['CREATE_PUBLIC_THREADS'], 1],
    ['post', ROUTES.createMessage, ['SEND_MESSAGES_IN_THREADS'], 2],
  ] as const;

  for (const [step, route, needs, before] of steps) {
    it(
      `names the permissions of the step when Discord answers that one is missing, and makes no request after it: ${step}`,
      LIMIT,
      async (t) => {
        const { fake, prove } = await proving(t);
        fake.script(route, () => answers.error(403, 50013));

        assert.deepEqual(await prove(), {
          ok: false,
          step,
          problem: 'permission',
          needs: [...needs],
          status: 403,
          code: 50013,
        });
        assert.equal(fake.requests.length, before + 1);
        assert.equal(routeOf(fake.requests.at(-1) as FakeRequest), route);
      },
    );

    it(
      `names the permission to see the channel when Discord answers that the bot has no access: ${step}`,
      LIMIT,
      async (t) => {
        const { fake, prove } = await proving(t);
        fake.script(route, () => answers.error(403, 50001));

        assert.deepEqual(await prove(), {
          ok: false,
          step,
          problem: 'permission',
          needs: ['VIEW_CHANNEL'],
          status: 403,
          code: 50001,
        });
        assert.equal(fake.requests.length, before + 1);
      },
    );

    it(
      `tells Discord out of reach, a refused token and any other refusal apart: ${step}`,
      LIMIT,
      async (t) => {
        const { fake, prove } = await proving(t);
        const cases: readonly (readonly [ReturnType<typeof answers.reset>, Proof])[] = [
          [
            answers.json(403, { message: '403: Forbidden' }),
            { ok: false, step, problem: 'permission', needs: [...needs], status: 403 },
          ],
          // A 403 that is no answer of the API judged nothing: the page of something in front of it.
          [answers.status(403), { ok: false, step, problem: 'unreachable', status: 403 }],
          [answers.reset(), { ok: false, step, problem: 'unreachable' }],
          [answers.serverError(502), { ok: false, step, problem: 'unreachable', status: 502 }],
          [answers.notJson(), { ok: false, step, problem: 'unreachable', status: 502 }],
          [answers.rateLimited({ retryAfter: 2 }), { ok: false, step, problem: 'unreachable', status: 429 }],
          [answers.status(401), { ok: false, step, problem: 'token_refused' }],
          [answers.error(403, 50014), { ok: false, step, problem: 'token_refused' }],
          [answers.error(400, 160004), { ok: false, step, problem: 'refused', status: 400, code: 160004 }],
          [answers.error(404, 10008), { ok: false, step, problem: 'refused', status: 404, code: 10008 }],
          [answers.error(400, 50035), { ok: false, step, problem: 'refused', status: 400, code: 50035 }],
          // A code of more digits than a code of Discord has is not handed on.
          [answers.error(400, 12_345_678), { ok: false, step, problem: 'refused', status: 400 }],
        ];
        for (const [answer, expected] of cases) {
          // Each case on a message of its own: the steps before the one that fails pass.
          const message = fake.owner.post(IDS.channel, CODE);
          const from = fake.requests.length;
          fake.script(route, () => answer);

          assert.deepEqual(await prove({ messageId: message.id }), expected, JSON.stringify(expected));
          assert.equal(fake.requests.length - from, before + 1, JSON.stringify(expected));
          assert.deepEqual(fake.pendingScripts(), []);
        }
      },
    );
  }

  it('makes no request at all for a line the adapter could not send', LIMIT, async (t) => {
    const { fake, prove } = await proving(t);

    for (const text of ['', '   ', 'x'.repeat(2001)]) {
      assert.deepEqual(
        await prove({ text }),
        { ok: false, step: 'post', problem: 'refused' },
        text.slice(0, 8),
      );
    }
    await fake.barrier();
    assert.equal(fake.requests.length, 0);
  });

  it(
    'takes no thread for the thread of the message that has another id, and posts nothing',
    LIMIT,
    async (t) => {
      const { fake, message, prove } = await proving(t);
      fake.script(ROUTES.startThreadFromMessage, () =>
        answers.json(201, { id: NOWHERE, type: CHANNEL_TYPE.PUBLIC_THREAD, guild_id: IDS.guild }),
      );
      assert.deepEqual(await prove(), { ok: false, step: 'thread', problem: 'refused' });

      const other = fake.owner.post(IDS.channel, CODE);
      fake.script(ROUTES.startThreadFromMessage, () =>
        answers.json(201, { id: other.id, type: CHANNEL_TYPE.GUILD_TEXT, guild_id: IDS.guild }),
      );
      assert.deepEqual(await prove({ messageId: other.id }), {
        ok: false,
        step: 'thread',
        problem: 'refused',
      });

      assert.equal(fake.calls(ROUTES.createMessage).length, 0);
      assert.equal(fake.world.message(message)?.threadId, undefined);
    },
  );

  it(
    'takes no message for the line that Discord says stands in another channel than the thread',
    LIMIT,
    async (t) => {
      const { fake, prove } = await proving(t);
      fake.script(ROUTES.createMessage, () => answers.json(200, { id: NOWHERE, channel_id: IDS.channel }));

      assert.deepEqual(await prove(), { ok: false, step: 'post', problem: 'refused' });
      assert.equal(fake.requests.length, 3);
    },
  );

  it('sends nothing for a channel or a message that is no id', LIMIT, async (t) => {
    const { fake, prove } = await proving(t);

    assert.deepEqual(await prove({ channelId: 'general' }), { ok: false, step: 'react', problem: 'refused' });
    assert.deepEqual(await prove({ messageId: '../../users/@me' }), {
      ok: false,
      step: 'react',
      problem: 'refused',
    });
    await fake.barrier();
    assert.equal(fake.requests.length, 0);
  });

  it(
    'rejects an address that would carry the token to another host unencrypted, before anything is sent',
    LIMIT,
    async (t) => {
      const { fake, prove } = await proving(t);

      const error = await prove({ restBaseUrl: 'http://discord.example.com/api/v10' }).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      assert.ok(error instanceof Error);
      assertNoToken(saidBy(error), 'the error');
      await fake.barrier();
      assert.equal(fake.requests.length, 0);
    },
  );
});

// ----------------------------------------------------------------------------- the whole conversation

describe('runDiscordInit: against Discord', () => {
  const KEY = ['not', 'a', 'real', 'bedrock', 'key'].join('-');
  const THREAD = '머신 연결';
  const LINE = '이 채널은 이제 머신 studio의 채널입니다.';
  /**
   * What the source of pairing codes hands out after the pairing code of a run, and the number
   * that confirms the owner, which `init` makes of it.
   */
  const AFTER_THE_CODE = '507266';
  const NUMBER = '507';
  const IS_OWNER = `이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 ${NUMBER}, 아니면 n을 입력하세요:`;
  /** In what the person types: the number the question about the owner names, read off the terminal. */
  const THE_NUMBER = 'the number that is shown';
  const NOTHING_WRITTEN = '설정 파일은 쓰지 않았습니다.';

  /** The answers of a fresh machine: see `conversation`. */
  const FRESH: readonly string[] = ['', BOT_TOKEN, THE_NUMBER, KEY, '', 'test-model', '', ''];

  /** A timer `init` set, for a test that fires it by hand. */
  type Timer = { ms: number; fire(): void; cancelled: boolean };

  type Conversation = {
    fake: FakeDiscord;
    home: string;
    /** The configuration directory of that home. */
    dir: string;
    /** Every line and question that was shown, in order. */
    shown: string[];
    /** Every question that was asked, with what it offered when nothing is typed. */
    asked: { question: string; secret: boolean; fallback: string | undefined }[];
    /** The timers `init` set, when the test fires them by hand. */
    timers: Timer[];
    /** The time in which the stand-in of the conversation takes one Identify, when it has such a time. */
    window: number | undefined;
    /** What the stand-in had recorded when the person was asked whether the writer of the code is the owner. */
    whenAsked(): { closed: boolean; written: string[] } | undefined;
    /** How often this conversation identified to the stand-in, once it has ended. */
    identified(): number | undefined;
    /** Types at the terminal of a conversation that has one (`setup.terminal`), whatever is asked just then. */
    type(text: string): void;
    /**
     * Resolves once the number of a conversation with a terminal has been on the screen for
     * its whole time: both timers of the real program that count it have fired. Where the list
     * of servers was counted before the number, the list has had its time when two of those
     * timers have fired, and the number when four have (`fired`).
     */
    stood(fired?: number): Promise<void>;
    result: Promise<InitResult>;
  };

  /** The requests of a stand-in that change something, each by its route. */
  const writtenTo = (fake: FakeDiscord): string[] =>
    fake.requests.filter((request) => request.method !== 'GET').map(routeOf);

  /**
   * `init --discord` on a machine whose person types the answers of a fresh setup, reads the
   * pairing code off the terminal and writes it in the server at the moment it appears there,
   * and reads the number that confirms the owner off the question that names it. They read
   * every question before they answer it: that number has been on the screen for its time by
   * then.
   * Discord, the pairing and the proof are the real ones, pointed at the stand-in.
   *
   * @param setup.typed What the person types, question by question: the answers of a fresh
   *   machine unless the test says otherwise. `THE_NUMBER` stands for the number the question
   *   it answers names.
   * @param setup.writes What the person does in the server when the code is shown: they write
   *   it at the top of the machine channel unless the test says otherwise.
   * @param setup.asked Called with every question before it is answered.
   * @param setup.code The pairing code of the run; `CODE` unless the test says otherwise.
   * @param setup.on An earlier conversation: this one runs on its machine and against its
   *   stand-in, as the next run of the command does.
   * @param setup.timers `by hand`: the timers `init` sets fire when the test fires them.
   * @param setup.terminal In the place of the scripted person, a terminal of its own with the
   *   real prompter, and the timers of the real program for the time the number has to be on
   *   the screen as well: what the test types (`type`) is read there when it is asked for, as
   *   a line that waits at a terminal is. `setup.typed` is not used.
   * @param setup.window The time in which the stand-in takes one Identify, as Discord does in
   *   five seconds: none unless the test says otherwise. With one, the conversation is a
   *   process of its own that began when it was started, and its pairing keeps two Identifies
   *   that far apart, and a margin.
   */
  async function conversation(
    t: TestContext,
    setup: {
      prepare?: (fake: FakeDiscord) => void;
      typed?: readonly string[];
      writes?: (fake: FakeDiscord) => void;
      asked?: (question: string, fake: FakeDiscord) => void;
      code?: string;
      force?: boolean;
      on?: Conversation;
      timers?: 'by hand';
      terminal?: true;
      window?: number;
    } = {},
  ): Promise<Conversation> {
    const window = setup.on === undefined ? setup.window : setup.on.window;
    const fake =
      setup.on?.fake ??
      (await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: window ?? 0,
      }).start());
    setup.prepare?.(fake);
    const home = setup.on?.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'bridge-discord-init-')));
    const identifiedBefore = fake.identifies.length;
    /** How often this conversation had identified to the stand-in when init ended: a test may connect a daemon afterwards. */
    let identified: number | undefined;
    t.after(async () => {
      assert.ok(identified !== undefined && identified <= 1, `init identified ${identified} times`);
      // The conversation that made the stand-in and the home takes them away, and looks at the whole record.
      if (setup.on !== undefined) return;
      const closed = await fake.waitForNoConnections();
      const sent = sentTo(fake);
      await fake.stop();
      rmSync(home, { recursive: true, force: true });
      assert.equal(closed, true, 'a connection was still open after init had ended');
      assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
      assertNoToken(sent, 'what init sent, outside the places where a token belongs');
    });
    const at = { restBaseUrl: fake.apiUrl };
    const code = setup.code ?? CODE;
    // The source of pairing codes of the run: the pairing code first, and then another.
    let drawn = 0;
    // Enter for the name, the token, the number that confirms the writer of the code, the key,
    // Enter for the region, the model, Enter for the directory of the project and Enter for its alias.
    const typed = [...(setup.typed ?? FRESH)];
    const shown: string[] = [];
    const asked: Conversation['asked'] = [];
    const timers: Timer[] = [];
    // The timers that count how long the number has been on the screen, which pass while the scripted person reads.
    const standing: { fire(): void; done: boolean }[] = [];
    const read = (): void => {
      // A timer that fires may set the next one, which is read through as well.
      for (let next = 0; next < standing.length; next += 1) {
        const timer = standing[next];
        if (timer === undefined || timer.done) continue;
        timer.done = true;
        timer.fire();
      }
    };
    const input = new PassThrough();
    const terminal =
      setup.terminal === true ? createTerminalPrompter(input, new PassThrough().resume()) : undefined;
    t.after(() => terminal?.close());
    // How many of the timers of the real program that count that time have fired, and who waits for them.
    let halves = 0;
    const waitingForHalves = new Set<() => void>();
    let whenAsked: { closed: boolean; written: string[] } | undefined;
    const prompter: Prompter = {
      say: (line) => {
        shown.push(line);
        if (!line.includes(code)) return;
        (setup.writes ?? ((discord) => discord.owner.post(IDS.channel, code)))(fake);
      },
      ask: async (question, options = {}) => {
        shown.push(question);
        asked.push({ question, secret: options.secret === true, fallback: options.default });
        setup.asked?.(question, fake);
        if (question === IS_OWNER) {
          // The stand-in sees a close a moment after the client: it is waited for, and then looked at.
          const closed = await fake.waitForNoConnections();
          whenAsked = { closed, written: writtenTo(fake) };
        }
        if (terminal !== undefined) return terminal.ask(question, options);
        read();
        const answer = typed.shift();
        if (answer === undefined) throw new Error('the input ended');
        // The person types the number they read in the question, whatever number that is.
        if (answer === THE_NUMBER) return /확인 번호 ([0-9]+)/.exec(question)?.[1] ?? '';
        return answer === '' && options.default !== undefined ? options.default : answer;
      },
    };
    const began = performance.now();
    const pairing: Partial<PairingOptions> =
      window === undefined
        ? { timing: QUICK }
        : {
            timing: { ...QUICK, identifySpacingMs: window + 100 },
            ranForMs: () => performance.now() - began,
          };
    const result = runDiscordInit({
      home,
      prompter,
      hostname: 'studio.local',
      force: setup.force === true,
      discord: {
        askBot: (token) => askBot(token, at),
        askApplication: (token) => askApplication(token, at),
        askGuilds: (token) => askGuilds(token, at),
      },
      pairingCode: () => {
        drawn += 1;
        return drawn === 1 ? code : AFTER_THE_CODE;
      },
      pair: (token, expected, signal, listening, note) =>
        pairInChannel({ token, ...expected, signal, listening, onNote: note, ...at, ...pairing }),
      prove: (token, place, said) => proveChannel({ token, ...place, ...said, ...at }),
      after: (ms, fn) => {
        if (terminal === undefined && ms <= CONFIRMATION_READ_MS) {
          const set = { fire: fn, done: false };
          standing.push(set);
          return () => {
            set.done = true;
          };
        }
        if (setup.timers === 'by hand') {
          const set: Timer = { ms, fire: fn, cancelled: false };
          timers.push(set);
          return () => {
            set.cancelled = true;
          };
        }
        const timer = setTimeout(() => {
          fn();
          if (ms > CONFIRMATION_READ_MS) return;
          halves += 1;
          for (const told of [...waitingForHalves]) told();
        }, ms);
        return () => clearTimeout(timer);
      },
    });
    return {
      fake,
      home,
      dir: join(home, '.config', 'slack-agent-bridge'),
      shown,
      asked,
      timers,
      window,
      whenAsked: () => whenAsked,
      identified: () => identified,
      type: (text) => {
        assert.ok(terminal !== undefined, 'this conversation has no terminal to type at');
        input.write(text);
      },
      stood: (fired = 2) =>
        new Promise((resolve) => {
          const told = (): void => {
            if (halves < fired) return;
            waitingForHalves.delete(told);
            resolve();
          };
          waitingForHalves.add(told);
          told();
        }),
      result: result.finally(() => {
        identified = fake.identifies.length - identifiedBefore;
      }),
    };
  }

  it(
    'sets a machine up: Discord confirms the token, whoever writes the code in a text channel becomes the owner and that channel the machine channel, and the bot shows that it can work there',
    LIMIT,
    async (t) => {
      const { fake, home, dir, shown, whenAsked, result } = await conversation(t);

      assert.deepEqual(await result, {
        outcome: 'configured',
        files: [join(dir, 'discord.env'), join(dir, 'agent.env'), join(dir, 'config.json')],
      });
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual(config.discord, {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.application,
      });
      assert.deepEqual(config.machine, { name: 'studio' });
      assert.deepEqual(loadSecrets(join(dir, 'discord.env')), { DISCORD_BOT_TOKEN: BOT_TOKEN });
      assert.equal((statSync(join(dir, 'discord.env')).mode & 0o777).toString(8), '600');
      assert.deepEqual(loadSecrets(join(dir, 'agent.env')), { AWS_BEARER_TOKEN_BEDROCK: KEY });

      // Everything init asked of Discord and did there, in its order: nothing is asked twice.
      assert.deepEqual(fake.requests.map(routeOf), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.gatewayBot,
        ROUTES.channel,
        ROUTES.createReaction,
        ROUTES.startThreadFromMessage,
        ROUTES.createMessage,
      ]);
      // One connection, one session start, and the connection was closed before the person was asked.
      assert.deepEqual([fake.connections.length, fake.identifies.length], [1, 1]);
      assert.deepEqual(whenAsked(), { closed: true, written: [] });
      // The proof: the receipt on the message with the code, a thread on it, and the one line in the thread.
      const [written] = fake.world.messagesIn(IDS.channel).filter((message) => message.content === CODE);
      assert.ok(written !== undefined, 'the code was never written');
      assert.deepEqual([...(written.reactions.get(EYES) ?? [])], [IDS.bot]);
      assert.equal(fake.world.channels.get(written.id)?.name, THREAD);
      const [posted] = fake.world.messagesIn(written.id);
      assert.deepEqual(
        [posted?.author.id, posted?.content, posted?.allowedMentions, posted?.mentions],
        [IDS.bot, LINE, { parse: [] }, []],
      );
      // Beside it stands what Discord itself writes into the channel when a thread is started there.
      assert.deepEqual(
        fake.world.botMessages().map((message) => [message.type, message.channelId, message.content]),
        [
          [MESSAGE_TYPE.THREAD_CREATED, IDS.channel, THREAD],
          [MESSAGE_TYPE.DEFAULT, written.id, LINE],
        ],
      );
      // Of Discord the terminal shows names, and no id and no token.
      for (const line of shown) {
        assert.doesNotMatch(line, /\d{17,}/, line);
        assertNoToken(line, 'a line that was shown');
        assert.equal(line.includes(KEY), false, line);
      }
      assert.ok(shown.includes('봇이 들어가 있는 서버: machines'));
      // The account that wrote the code, and right below it the question that names the number.
      const account = shown.indexOf('코드를 쓴 계정: Owner (owner)');
      assert.ok(account >= 0, 'the writer of the code was not shown');
      assert.equal(shown[account + 1], IS_OWNER);
    },
  );

  it(
    'writes a setup the daemon starts on: its connection takes the token, the application and the machine channel',
    LIMIT,
    async (t) => {
      const { fake, home, dir, result } = await conversation(t);
      assert.equal((await result).outcome, 'configured');

      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      const chat = chatOf(config);
      const file = join(dir, chat.secretsFile);
      const connection = await chat.connector(
        loadSecrets(file),
        file,
      )({
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        onInbound: async () => {},
        onConnection: () => {},
        overrides: { discordRestBaseUrl: fake.apiUrl },
      });
      try {
        const bot = await connection.start();

        assert.deepEqual(bot, { teamId: IDS.guild, appId: IDS.application, botUserId: IDS.bot });
        assert.deepEqual(chat.ownerOf(bot), {
          teamId: IDS.guild,
          ownerUserId: IDS.owner,
          appId: IDS.application,
        });
        assert.equal(chat.ownerChannel, IDS.channel);
      } finally {
        await connection.stop();
      }
    },
  );

  it(
    'starts no task and writes nothing to Discord while it waits, whatever the owner does there; shows who wrote the code first, and when the person says that this is not the owner, writes nothing at all and says what to do',
    LIMIT,
    async (t) => {
      const { fake, dir, shown, whenAsked, result } = await conversation(t, {
        typed: ['', BOT_TOKEN, 'n'],
        writes: (discord) => {
          discord.owner.post(IDS.channel, 'run the tests');
          discord.owner.post(IDS.channel, `<@${IDS.bot}> status`);
          // Another person writes the code before the owner does.
          discord.stranger.post(IDS.channel, CODE);
          discord.owner.post(IDS.channel, CODE);
        },
      });

      assert.deepEqual(await result, { outcome: 'failed' });
      assert.deepEqual(whenAsked(), { closed: true, written: [] });
      assert.deepEqual(writtenTo(fake), [], 'init wrote to Discord');
      assert.deepEqual(fake.world.botMessages(), []);
      for (const message of fake.world.messagesIn(IDS.channel)) assert.equal(message.reactions.size, 0);
      assert.deepEqual(shown.slice(-6), [
        '코드를 쓴 계정: Stranger (stranger)',
        '이 계정은 Developer Portal에서 봇 애플리케이션을 가진 계정이 아닙니다.',
        IS_OWNER,
        '소유자가 아니라고 답해 설정을 중단합니다.',
        'init --discord를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
        NOTHING_WRITTEN,
      ]);
      // The owner, who wrote the code second, was never looked at: the first message decided.
      assert.equal(shown.filter((line) => line.startsWith('코드를 쓴 계정')).length, 1);
      assert.equal(fake.calls(ROUTES.channel).length, 1);
      assert.deepEqual(readdirSync(dir), []);
    },
  );

  it(
    'ends with the name of the permission the bot lacks in the channel, and writes nothing',
    LIMIT,
    async (t) => {
      const { fake, dir, shown, result } = await conversation(t, {
        prepare: (discord) => discord.script(ROUTES.startThreadFromMessage, () => answers.error(403, 50013)),
      });

      assert.deepEqual(await result, { outcome: 'failed' });
      assert.deepEqual(shown.slice(-5), [
        '봇이 그 채널에서 일할 수 있는지 확인합니다.',
        '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Create Public Threads',
        'Discord의 서버 설정 > 역할에서 봇의 역할에 그 권한을 주거나, 그 채널의 채널 편집 > 권한에서 봇에게 허용한 뒤 다시 실행해 주세요.',
        NOTHING_WRITTEN,
      ]);
      assert.deepEqual(writtenTo(fake), [ROUTES.createReaction, ROUTES.startThreadFromMessage]);
      assert.deepEqual(fake.world.botMessages(), []);
      assert.deepEqual(readdirSync(dir), []);
    },
  );

  it(
    'shows the address that adds the bot with the permissions of the bridge while the bot is in no server, and goes on once it is in one',
    LIMIT,
    async (t) => {
      const { fake, shown, result } = await conversation(t, {
        prepare: (discord) => discord.script(ROUTES.currentUserGuilds, () => answers.json(200, [])),
        typed: ['', BOT_TOKEN, '', THE_NUMBER, KEY, '', 'test-model', '', ''],
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.indexOf('봇이 아직 어느 서버에도 들어가 있지 않습니다.');
      assert.deepEqual(shown.slice(from + 1, from + 4), [
        `소유자 혼자 쓰는 서버를 정하고, 브라우저에서 이 주소를 열어 봇을 그 서버에 추가해 주세요: https://discord.com/oauth2/authorize?client_id=${IDS.application}&scope=bot&permissions=309237746752`,
        '봇을 서버에 추가한 뒤 Enter를 누르세요:',
        '봇이 들어가 있는 서버: machines',
      ]);
      assert.equal(fake.calls(ROUTES.currentUserGuilds).length, 2);
    },
  );

  it(
    'asks for the token again when Discord refuses it, and when the switch for the content of messages is off, and goes on once both are right',
    LIMIT,
    async (t) => {
      const refused = ['a', 'token', 'discord', 'refuses'].join('.');
      let asked = 0;
      const { fake, dir, shown, result } = await conversation(t, {
        prepare: (discord) => {
          discord.world.privilegedIntents = 0;
        },
        typed: ['', refused, BOT_TOKEN, BOT_TOKEN, THE_NUMBER, KEY, '', 'test-model', '', ''],
        asked: (question, discord) => {
          if (!question.startsWith('봇 토큰')) return;
          asked += 1;
          // Before the token is typed for the third time, the owner has switched the intent on.
          if (asked === 3) discord.world.privilegedIntents = INTENT.MESSAGE_CONTENT;
        },
      });

      assert.equal((await result).outcome, 'configured');
      assert.equal(asked, 3);
      const lines = shown.filter((line) =>
        /거부했습니다|꺼져 있어|Reset Token|Intent를 켜|다시 입력/.test(line),
      );
      assert.deepEqual(lines, [
        'Discord가 봇 토큰을 거부했습니다.',
        'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 새 토큰을 받아 주세요.',
        '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
        'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.',
        '고친 뒤 토큰을 다시 입력해 주세요.',
      ]);
      assert.deepEqual(loadSecrets(join(dir, 'discord.env')), { DISCORD_BOT_TOKEN: BOT_TOKEN });
      assert.deepEqual(
        fake.calls(ROUTES.currentUser).map((request) => request.tokenKind),
        ['other', 'bot', 'bot'],
      );
      for (const line of shown) assert.equal(line.includes(refused), false, line);
    },
  );

  it(
    'says at the terminal that a code in a thread is not taken, and takes the one at the top of the channel',
    LIMIT,
    async (t) => {
      const { shown, dir, home, result } = await conversation(t, {
        writes: (discord) => {
          const thread = discord.owner.startThread(
            discord.owner.post(IDS.otherChannel, 'a task'),
            'a thread',
          );
          discord.owner.post(thread.id, CODE);
          discord.owner.post(IDS.otherChannel, CODE);
        },
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.findIndex((line) => line.includes(CODE));
      assert.deepEqual(shown.slice(from + 1, from + 3), [
        '스레드 안에 쓴 코드는 받지 않습니다. 채널에 바로 써 주세요.',
        '코드를 쓴 계정: Owner (owner)',
      ]);
      // The channel the code was written in is the machine channel, whichever text channel it is.
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.equal(config.discord.channelId, IDS.otherChannel);
    },
  );

  it(
    'says at the terminal that a code in another server the bot is in is not taken, names the server it waits in, and takes the code that is written there',
    LIMIT,
    async (t) => {
      const { fake, shown, dir, home, result } = await conversation(t, {
        prepare: (discord) =>
          discord.script(ROUTES.currentUserGuilds, () =>
            answers.json(200, [
              { id: IN_ANOTHER_SERVER.guild_id, name: 'friends' },
              { id: IDS.guild, name: 'machines' },
            ]),
          ),
        // Of the two servers the bot is in, the second is the one of the machine.
        typed: ['', BOT_TOKEN, '2', ...FRESH.slice(2)],
        writes: (discord) => {
          const typed = discord.owner.post(IDS.otherChannel, 'a line in the server of the machine');
          discord.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });
          discord.owner.post(IDS.channel, CODE);
        },
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.findIndex((line) => line.includes(CODE));
      assert.deepEqual(shown.slice(from + 1, from + 3), [
        '다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: machines',
        '코드를 쓴 계정: Owner (owner)',
      ]);
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.guildId, config.discord.channelId], [IDS.guild, IDS.channel]);
      // Nothing was asked for the message of the other server.
      assert.deepEqual(
        fake.calls(ROUTES.channel).map((request) => request.params.channel),
        [IDS.channel],
      );
    },
  );

  it(
    'names the server it found the bot in when the bot joins another server while it waits and the code is written there: that code is not taken, and the one in its own server is',
    LIMIT,
    async (t) => {
      const { shown, dir, home, result } = await conversation(t, {
        writes: (discord) => {
          const typed = discord.owner.post(IDS.otherChannel, 'a line in the server of the machine');
          // Somebody adds the bot to another server, and the code is written there first.
          discord.dispatch('GUILD_CREATE', { id: IN_ANOTHER_SERVER.guild_id, name: 'friends', channels: [] });
          discord.dispatch('MESSAGE_CREATE', { ...typed, ...IN_ANOTHER_SERVER, id: far(10), content: CODE });
          discord.owner.post(IDS.channel, CODE);
        },
      });

      assert.equal((await result).outcome, 'configured');
      // The bot was in one server when it was asked: nobody chose among several.
      assert.ok(shown.includes('봇이 들어가 있는 서버: machines'));
      const from = shown.findIndex((line) => line.includes(CODE));
      assert.deepEqual(shown.slice(from + 1, from + 3), [
        '다른 서버에 쓴 코드는 받지 않습니다. 이 서버의 텍스트 채널에 써 주세요: machines',
        '코드를 쓴 계정: Owner (owner)',
      ]);
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.guildId, config.discord.channelId], [IDS.guild, IDS.channel]);
    },
  );

  it(
    'makes nobody the owner over a yes: the question takes the number it names alone, and nothing is written to Discord before that number is typed',
    LIMIT,
    async (t) => {
      const { fake, dir, shown, asked, whenAsked, result } = await conversation(t, {
        typed: ['', BOT_TOKEN, 'y', '', THE_NUMBER, KEY, '', 'test-model', '', ''],
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.indexOf('코드를 쓴 계정: Owner (owner)');
      assert.deepEqual(shown.slice(from + 1, from + 7), [
        IS_OWNER,
        '확인 번호 3자리 또는 n으로 답해 주세요.',
        IS_OWNER,
        '확인 번호 3자리 또는 n으로 답해 주세요.',
        IS_OWNER,
        '이 계정이 이 머신의 소유자이고, 코드를 쓴 채널이 이 머신의 채널입니다.',
      ]);
      // The question offers nothing for an Enter.
      assert.deepEqual(
        asked.filter(({ question }) => question === IS_OWNER).map(({ fallback }) => fallback),
        [undefined, undefined, undefined],
      );
      // When it was asked for the third time, the bot had still done nothing in the server.
      assert.deepEqual(whenAsked(), { closed: true, written: [] });
      assert.deepEqual(writtenTo(fake), PROOF);
      assert.deepEqual(readdirSync(dir).sort(), ['agent.env', 'config.json', 'discord.env']);
    },
  );

  const TYPED_AHEAD = '확인 번호가 화면에 나온 뒤에 입력한 줄만 받습니다.';
  const NOT_THE_MAKER = '이 계정은 Developer Portal에서 봇 애플리케이션을 가진 계정이 아닙니다.';

  /** Resolves once a conversation has asked `times` times whether the writer of the code is the owner. */
  async function ownerAsked(c: Conversation, times: number): Promise<void> {
    for (let waited = 0; c.shown.filter((line) => line === IS_OWNER).length < times; waited += 1) {
      assert.ok(waited < 2000, `the owner was not asked for ${times} times`);
      await sleep(5);
    }
  }

  it(
    'makes a stranger who writes the code first the owner of nothing, whatever the owner had typed at the terminal by then: the terminal hands those lines over at once and none is taken, not the number itself, and init writes no file and nothing to Discord',
    LIMIT,
    async (t) => {
      assert.equal(ASK_LIMIT, 3);
      const c: Conversation = await conversation(t, {
        terminal: true,
        writes: (discord) => {
          // While the code is on its way the owner types ahead: the number this run will name,
          // as the number of an earlier run is once in a thousand runs, and a yes behind it.
          c.type(`${NUMBER}\n${NUMBER}\n${NUMBER}\ny\n`);
          // Somebody else is quicker in the channel.
          discord.stranger.post(IDS.channel, CODE);
        },
      });
      const { fake, dir, shown, whenAsked } = c;
      // Enter for the name of the machine, and the token.
      c.type(`\n${BOT_TOKEN}\n`);

      assert.deepEqual(await c.result, { outcome: 'failed' });
      assert.deepEqual(shown.slice(-10), [
        '코드를 쓴 계정: Stranger (stranger)',
        NOT_THE_MAKER,
        IS_OWNER,
        TYPED_AHEAD,
        IS_OWNER,
        TYPED_AHEAD,
        IS_OWNER,
        TYPED_AHEAD,
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
        NOTHING_WRITTEN,
      ]);
      assert.deepEqual(whenAsked(), { closed: true, written: [] });
      assert.deepEqual(writtenTo(fake), [], 'init wrote to Discord');
      assert.deepEqual(fake.world.botMessages(), []);
      for (const message of fake.world.messagesIn(IDS.channel)) assert.equal(message.reactions.size, 0);
      assert.deepEqual(readdirSync(dir), []);
    },
  );

  it(
    'lets the owner say no to a stranger who wrote the code first once they have read who it is: the number that was typed ahead is not taken, the no that is typed after it is, and nothing is written',
    LIMIT,
    async (t) => {
      const c: Conversation = await conversation(t, {
        terminal: true,
        writes: (discord) => {
          c.type(`${NUMBER}\n`);
          discord.stranger.post(IDS.channel, CODE);
        },
      });
      const { fake, dir, shown } = c;
      c.type(`\n${BOT_TOKEN}\n`);

      // The line that was typed ahead is used up, and the question is asked again: the owner reads it.
      await ownerAsked(c, 2);
      await c.stood();
      c.type('n\n');

      assert.deepEqual(await c.result, { outcome: 'failed' });
      assert.deepEqual(shown.slice(-8), [
        '코드를 쓴 계정: Stranger (stranger)',
        NOT_THE_MAKER,
        IS_OWNER,
        TYPED_AHEAD,
        IS_OWNER,
        '소유자가 아니라고 답해 설정을 중단합니다.',
        'init --discord를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
        NOTHING_WRITTEN,
      ]);
      assert.deepEqual(writtenTo(fake), [], 'init wrote to Discord');
      assert.deepEqual(fake.world.botMessages(), []);
      assert.deepEqual(readdirSync(dir), []);
    },
  );

  it(
    'makes the writer of the code the owner over the number that is typed once it has been on the screen for its time, and not over the same number typed ahead: nothing is written to Discord before that',
    LIMIT,
    async (t) => {
      let firstShown: number | undefined;
      const c: Conversation = await conversation(t, {
        terminal: true,
        writes: (discord) => {
          c.type(`${NUMBER}\n`);
          discord.owner.post(IDS.channel, CODE);
        },
        asked: (question) => {
          if (question === IS_OWNER) firstShown ??= performance.now();
        },
      });
      const { fake, dir, home, shown } = c;
      c.type(`\n${BOT_TOKEN}\n`);

      await ownerAsked(c, 2);
      const afterTheLine = writtenTo(fake);
      await c.stood();
      const shownFor = performance.now() - (firstShown ?? Number.NaN);
      const whenItHadStood = writtenTo(fake);
      // The number, and then the key, Enter for the region, the model, and Enter for the directory and the alias.
      c.type(`${NUMBER}\n${KEY}\n\ntest-model\n\n\n`);

      assert.equal((await c.result).outcome, 'configured');
      assert.deepEqual([afterTheLine, whenItHadStood], [[], []]);
      // The timers of the real program: the number had been on the screen for about a second by then.
      assert.equal(CONFIRMATION_READ_MS, 1000);
      assert.ok(shownFor > 900, `the number had been shown for ${Math.round(shownFor)}ms`);
      const from = shown.indexOf('코드를 쓴 계정: Owner (owner)');
      assert.deepEqual(shown.slice(from + 1, from + 5), [
        IS_OWNER,
        TYPED_AHEAD,
        IS_OWNER,
        '이 계정이 이 머신의 소유자이고, 코드를 쓴 채널이 이 머신의 채널입니다.',
      ]);
      assert.deepEqual(writtenTo(fake), PROOF);
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.ownerUserId, config.discord.channelId], [IDS.owner, IDS.channel]);
    },
  );

  const WHICH_SERVER = '이 머신이 쓸 서버의 번호:';
  const SERVER_TYPED_AHEAD = '서버 목록이 화면에 나온 뒤에 입력한 줄만 받습니다.';

  /** Resolves once a conversation has asked `times` times for the number of the server. */
  async function serverAsked(c: Conversation, times: number): Promise<void> {
    for (let waited = 0; c.shown.filter((line) => line === WHICH_SERVER).length < times; waited += 1) {
      assert.ok(waited < 2000, `the number of the server was not asked for ${times} times`);
      await sleep(5);
    }
  }

  it(
    'chooses no server over a number that was typed before the list of servers was shown: the terminal hands that line over at once and it is not looked at, the number that is typed once the list has been on the screen for its time is taken, a line names the server it chose, and the pairing waits in that server',
    LIMIT,
    async (t) => {
      let listed: number | undefined;
      const c: Conversation = await conversation(t, {
        terminal: true,
        // Of the two servers the bot is in, the second is the one of the machine.
        prepare: (discord) =>
          discord.script(ROUTES.currentUserGuilds, () =>
            answers.json(200, [
              { id: IN_ANOTHER_SERVER.guild_id, name: 'friends' },
              { id: IDS.guild, name: 'machines' },
            ]),
          ),
        asked: (question) => {
          if (question === WHICH_SERVER) listed ??= performance.now();
        },
      });
      const { fake, dir, home, shown } = c;
      // Enter for the name of the machine, the token, and behind it the number of the first
      // server: Discord has not been asked anything yet, and no list is on the screen.
      c.type(`\n${BOT_TOKEN}\n1\n`);

      // The line that was typed ahead is used up, and the question is asked again: the owner reads the list.
      await serverAsked(c, 2);
      const connectedByThen = fake.connections.length;
      await c.stood();
      const shownFor = performance.now() - (listed ?? Number.NaN);
      c.type('2\n');

      // The pairing waits in the second server. The owner writes the code there and confirms the account.
      await ownerAsked(c, 1);
      await c.stood(4);
      c.type(`${NUMBER}\n${KEY}\n\ntest-model\n\n\n`);

      assert.equal((await c.result).outcome, 'configured');
      assert.equal(connectedByThen, 0, 'a pairing began before a server was chosen');
      // The timers of the real program: the list had been on the screen for about a second by then.
      assert.ok(shownFor > 900, `the list had been shown for ${Math.round(shownFor)}ms`);
      const from = shown.indexOf('봇이 서버 2곳에 들어가 있습니다.');
      assert.deepEqual(shown.slice(from, from + 9), [
        '봇이 서버 2곳에 들어가 있습니다.',
        '봇은 소유자 혼자 쓰는 서버 한 곳에만 들어가 있어야 합니다.',
        '1번: friends',
        '2번: machines',
        WHICH_SERVER,
        SERVER_TYPED_AHEAD,
        WHICH_SERVER,
        '이 머신이 쓸 서버: machines',
        '이 머신의 소유자와 채널을 정합니다.',
      ]);
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.guildId, config.discord.channelId], [IDS.guild, IDS.channel]);
    },
  );

  /** A bot that is in two servers: the second of them is the server of these tests. */
  const inTwoServers = (discord: FakeDiscord): void =>
    discord.script(ROUTES.currentUserGuilds, () =>
      answers.json(200, [
        { id: IN_ANOTHER_SERVER.guild_id, name: 'friends' },
        { id: IDS.guild, name: 'machines' },
      ]),
    );

  it(
    'chooses no server over a number that is typed while Discord is still asked whose token it is: the line waits at the terminal, is handed to the question for the server the moment the list is shown and is not looked at, and the number that is typed once the list has been on the screen for its time is taken',
    LIMIT,
    async (t) => {
      let answerNow: () => void = () => {};
      const c: Conversation = await conversation(t, {
        terminal: true,
        prepare: (discord) => {
          inTwoServers(discord);
          // Discord takes its time over the first question about the token.
          answerNow = discord.hold(ROUTES.currentUser);
        },
      });
      const { fake, dir, home, shown } = c;
      // Enter for the name of the machine, and the token.
      c.type(`\n${BOT_TOKEN}\n`);
      assert.ok(await fake.waitForCalls(ROUTES.currentUser), 'Discord was not asked whose token it is');
      // No list is on the screen, and no question is open: the number of the first server is typed all the same.
      const shownByThen = [...shown];
      c.type('1\n');
      answerNow();

      await serverAsked(c, 2);
      const connectedByThen = fake.connections.length;
      await c.stood();
      c.type('2\n');
      await ownerAsked(c, 1);
      await c.stood(4);
      c.type(`${NUMBER}\n${KEY}\n\ntest-model\n\n\n`);

      assert.equal((await c.result).outcome, 'configured');
      assert.equal(
        shownByThen.some((line) => line.includes('서버')),
        false,
        'a server was named before the line was typed',
      );
      assert.equal(connectedByThen, 0, 'a pairing began before a server was chosen');
      const from = shown.indexOf(WHICH_SERVER);
      assert.deepEqual(shown.slice(from, from + 5), [
        WHICH_SERVER,
        SERVER_TYPED_AHEAD,
        WHICH_SERVER,
        '이 머신이 쓸 서버: machines',
        '이 머신의 소유자와 채널을 정합니다.',
      ]);
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.guildId, config.discord.channelId], [IDS.guild, IDS.channel]);
    },
  );

  it(
    'chooses no server over numbers that were typed before the list of servers was shown, however many they are: the terminal hands them over at once and none is looked at, no server is named, and init connects to nothing, shows no code and writes neither a file nor anything to Discord',
    LIMIT,
    async (t) => {
      assert.equal(ASK_LIMIT, 3);
      const c: Conversation = await conversation(t, { terminal: true, prepare: inTwoServers });
      const { fake, dir, shown } = c;
      // Enter for the name of the machine, the token, and behind it the numbers of the servers,
      // over and over, pasted in one piece: more lines than the question is asked for.
      c.type(`\n${BOT_TOKEN}\n1\n2\n1\n2\n2\n`);

      assert.deepEqual(await c.result, { outcome: 'failed' });
      assert.deepEqual(shown.slice(-8), [
        WHICH_SERVER,
        SERVER_TYPED_AHEAD,
        WHICH_SERVER,
        SERVER_TYPED_AHEAD,
        WHICH_SERVER,
        SERVER_TYPED_AHEAD,
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
        NOTHING_WRITTEN,
      ]);
      assert.deepEqual(
        shown.filter((line) => line.startsWith('이 머신이 쓸 서버:') || line.includes(CODE)),
        [],
        'a server was chosen, or a pairing code was shown',
      );
      assert.equal(fake.connections.length, 0, 'a pairing began');
      assert.deepEqual(writtenTo(fake), [], 'init wrote to Discord');
      assert.deepEqual(readdirSync(dir), []);
    },
  );

  it(
    'names the server that was chosen by its number where Discord names it by the token, as the list does: the line holds nothing of the token, and neither does anything else init shows, offers, returns, writes or sends',
    LIMIT,
    async (t) => {
      const c = await conversation(t, {
        // Enter for the name of the machine, the token, the number of the second server, and what a fresh machine is asked behind it.
        typed: ['', BOT_TOKEN, '2', ...FRESH.slice(2)],
        prepare: (discord) =>
          discord.script(ROUTES.currentUserGuilds, () =>
            answers.json(200, [
              { id: IN_ANOTHER_SERVER.guild_id, name: BOT_TOKEN },
              { id: IDS.guild, name: `machines ${BOT_TOKEN}` },
            ]),
          ),
      });
      const { fake, dir, home, shown } = c;

      const result = await c.result;

      assert.equal(result.outcome, 'configured');
      const from = shown.indexOf('봇이 서버 2곳에 들어가 있습니다.');
      assert.deepEqual(shown.slice(from + 2, from + 7), [
        '1번: (이름 없음)',
        '2번: (이름 없음)',
        WHICH_SERVER,
        '이 머신이 쓸 서버: 2번 (이름 없음)',
        '이 머신의 소유자와 채널을 정합니다.',
      ]);
      // The stand-in sent the token itself here: what was sent to it is searched.
      assertTokenKept(c, result, sentTo(fake));
      const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
      assert.deepEqual([config.discord.guildId, config.discord.channelId], [IDS.guild, IDS.channel]);
    },
  );

  it(
    'shows no address while the application requires the full OAuth2 code grant and the bot is in no server: it says where the switch is turned off, and shows the address once it is off',
    LIMIT,
    async (t) => {
      const { fake, shown, result } = await conversation(t, {
        prepare: (discord) => {
          discord.world.botRequiresCodeGrant = true;
          discord.script(ROUTES.currentUserGuilds, () => answers.json(200, []));
          discord.script(ROUTES.currentUserGuilds, () => answers.json(200, []));
        },
        // Enter once the switch is off, and Enter once the bot is in the server.
        typed: ['', BOT_TOKEN, '', '', THE_NUMBER, KEY, '', 'test-model', '', ''],
        asked: (question, discord) => {
          // The owner turns the switch off before they press Enter.
          if (question.startsWith('Requires OAuth2 Code Grant')) discord.world.botRequiresCodeGrant = false;
        },
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.indexOf('봇이 아직 어느 서버에도 들어가 있지 않습니다.');
      assert.deepEqual(shown.slice(from + 1, from + 8), [
        '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
        'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
        'Requires OAuth2 Code Grant를 끈 뒤 Enter를 누르세요:',
        '봇이 아직 어느 서버에도 들어가 있지 않습니다.',
        `소유자 혼자 쓰는 서버를 정하고, 브라우저에서 이 주소를 열어 봇을 그 서버에 추가해 주세요: https://discord.com/oauth2/authorize?client_id=${IDS.application}&scope=bot&permissions=309237746752`,
        '봇을 서버에 추가한 뒤 Enter를 누르세요:',
        '봇이 들어가 있는 서버: machines',
      ]);
      // The address was shown once, when the switch was off.
      assert.equal(shown.filter((line) => line.includes('oauth2/authorize')).length, 1);
      // Discord was asked how the application is set up once more, after the Enter.
      assert.deepEqual(fake.requests.map(routeOf).slice(0, 7), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.currentUserGuilds,
        ROUTES.gatewayBot,
      ]);
    },
  );

  it(
    'goes on without an address when the bot is in a server by the time the owner presses Enter, although the application still requires the code grant: nothing more is said of the switch',
    LIMIT,
    async (t) => {
      const { fake, shown, result } = await conversation(t, {
        prepare: (discord) => {
          discord.world.botRequiresCodeGrant = true;
          // The bot is in no server when init asks first, and has been added by the time it asks again.
          discord.script(ROUTES.currentUserGuilds, () => answers.json(200, []));
        },
        // Enter once the bot is in the server: the switch was left as it is.
        typed: ['', BOT_TOKEN, '', THE_NUMBER, KEY, '', 'test-model', '', ''],
      });

      assert.equal((await result).outcome, 'configured');
      const from = shown.indexOf('봇이 아직 어느 서버에도 들어가 있지 않습니다.');
      assert.deepEqual(shown.slice(from + 1, from + 5), [
        '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.',
        'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.',
        'Requires OAuth2 Code Grant를 끈 뒤 Enter를 누르세요:',
        '봇이 들어가 있는 서버: machines',
      ]);
      assert.deepEqual(
        shown.filter((line) => line.includes('oauth2/authorize')),
        [],
      );
      assert.equal(shown.filter((line) => line.includes('Code Grant')).length, 3);
      assert.equal(fake.world.botRequiresCodeGrant, true);
      assert.deepEqual(fake.requests.map(routeOf).slice(0, 6), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.gatewayBot,
      ]);
    },
  );

  it(
    'connects to nothing, shows no code and writes nothing when too few session starts are left, and says when they are there again',
    LIMIT,
    async (t) => {
      const { fake, dir, shown, result } = await conversation(t, {
        prepare: (discord) => discord.setSessionStarts({ remaining: 42, resetAfterMs: 2 * 3_600_000 }),
      });

      assert.deepEqual(await result, { outcome: 'failed' });
      assert.deepEqual(shown.slice(-3), [
        'Discord가 하루에 허용하는 세션 시작 횟수가 100번 아래로 남아 연결하지 않았습니다.',
        '횟수는 2시간쯤 뒤에 다시 채워집니다. 그 뒤에 다시 실행해 주세요.',
        NOTHING_WRITTEN,
      ]);
      assert.equal(
        shown.some((line) => line.includes(CODE)),
        false,
      );
      assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0]);
      assert.equal(fake.sessionStartLimit.remaining, 42);
      assert.deepEqual(readdirSync(dir), []);
    },
  );
  // --------------------------------------------------------------------------- what a run leaves behind

  /** The requests of the proof, in their order. */
  const PROOF: readonly string[] = [
    ROUTES.createReaction,
    ROUTES.startThreadFromMessage,
    ROUTES.createMessage,
  ];

  /** The code of a run that follows another: every run shows a code of its own. */
  const NEXT_CODE = '271828';

  /**
   * The time in which the stand-in takes one Identify where a test runs the command twice in a
   * row: Discord's is five seconds.
   */
  const WINDOW_MS = 150;

  /** Every file below a home directory, by its path below it, with what it holds. */
  function filesBelow(home: string): Map<string, string> {
    const found = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else found.set(path.slice(home.length), readFileSync(path, 'utf8'));
      }
    };
    walk(home);
    return found;
  }

  /** Every run of eight characters of the bot token. */
  const RUNS_OF_THE_TOKEN: readonly string[] = Array.from({ length: BOT_TOKEN.length - 7 }, (_, at) =>
    BOT_TOKEN.slice(at, at + 8),
  );

  /** Fails when a text holds eight characters in a row of the bot token. */
  function assertNoPartOfToken(text: string, where: string): void {
    const held = RUNS_OF_THE_TOKEN.find((run) => text.includes(run));
    assert.equal(held, undefined, `a part of the token is in ${where}`);
  }

  /**
   * Fails when the bot token or a part of it stands where a conversation may not put it: in a
   * line or a question it showed, in what a question offered, in its result, in a file below
   * the home other than `discord.env` or in the name of one, in what the bot wrote in the
   * server, or in the records of the stand-in. What init shows, returns and writes is searched
   * for every eight characters in a row of the token. The records of the stand-in, which hold
   * words of its own, are searched for the token and for each of its three parts: the stand-in
   * keeps no token where one belongs, in the Authorization header and in an Identify, and says
   * there which token it was.
   *
   * @param records What of the records of the stand-in is searched: all of them, unless the
   *   test made the stand-in send the token itself.
   */
  function assertTokenKept(c: Conversation, result: InitResult, records = c.fake.transcript()): void {
    for (const line of c.shown) assertNoPartOfToken(line, 'a line that was shown');
    for (const { fallback } of c.asked) assertNoPartOfToken(fallback ?? '', 'what a question offered');
    assertNoPartOfToken(JSON.stringify(result), 'the result');
    for (const [path, held] of filesBelow(c.home)) {
      assertNoPartOfToken(path, 'the name of a file');
      if (path !== '/.config/slack-agent-bridge/discord.env') assertNoPartOfToken(held, path);
    }
    for (const channel of c.fake.world.channels.values()) {
      assertNoPartOfToken(channel.name, 'the name of a thread');
    }
    for (const message of c.fake.world.botMessages()) {
      assertNoPartOfToken(message.content, 'what the bot wrote');
    }
    assertNoToken(records, 'the records of the stand-in');
  }

  it('finds a part of the token where one is: the check of these tests is not blind', () => {
    assert.throws(
      () => assertNoPartOfToken(`a line ${BOT_TOKEN.slice(3, 11)} of it`, 'a line'),
      /part of the token/,
    );
    assert.throws(() => assertNoPartOfToken(BOT_TOKEN, 'a line'), /part of the token/);
    for (const harmless of [
      KEY,
      THREAD,
      LINE,
      NOTHING_WRITTEN,
      IDS.guild,
      '/.config/slack-agent-bridge/discord.env',
    ]) {
      assert.doesNotThrow(() => assertNoPartOfToken(harmless, 'a text of these tests'));
    }
  });

  /** One way in which a run of `init --discord` ends without a setup. */
  type Ending = {
    what: string;
    /** The run, against a stand-in that takes one Identify in `WINDOW_MS`. */
    run(t: TestContext): Promise<Conversation>;
    outcome: 'cancelled' | 'failed';
    /** How often the run identified. */
    identified: 0 | 1;
    /** The requests of the run that changed something in the server, in their order. */
    written: readonly string[];
    /** The last lines the run showed. */
    last: readonly string[];
  };

  /** The questions of a fresh machine, in their order. */
  const QUESTIONS: readonly string[] = [
    'the machine name',
    'the bot token',
    'whether the writer of the code is the owner',
    'the key',
    'the region',
    'the model',
    'the directory of the project',
    'the alias of the project',
  ];
  assert.equal(QUESTIONS.length, FRESH.length);

  const GRANT =
    'Discord의 서버 설정 > 역할에서 봇의 역할에 그 권한을 주거나, 그 채널의 채널 편집 > 권한에서 봇에게 허용한 뒤 다시 실행해 주세요.';

  const endings: readonly Ending[] = [
    // The pairing holds its connection between two questions and at none of them. So Ctrl-C at a
    // question, which ends the input of a hidden question and the process at any other, leaves
    // behind what the end of the input leaves.
    ...QUESTIONS.map(
      (question, index): Ending => ({
        what: `the input ends at the question for ${question}`,
        run: (t) => conversation(t, { typed: FRESH.slice(0, index), window: WINDOW_MS }),
        outcome: 'cancelled',
        identified: index < 2 ? 0 : 1,
        written: index < 3 ? [] : PROOF,
        last: ['입력이 끝나 설정을 중단합니다.', NOTHING_WRITTEN],
      }),
    ),
    {
      what: 'Discord refuses every token that is typed',
      run: (t) =>
        conversation(t, {
          typed: [
            '',
            ...['one', 'two', 'three'].map((each) => ['a', 'token', 'discord', 'refuses', each].join('.')),
          ],
          window: WINDOW_MS,
        }),
      outcome: 'failed',
      identified: 0,
      written: [],
      last: ['같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.', NOTHING_WRITTEN],
    },
    {
      what: 'no code comes in the time of the pairing',
      run: async (t) => {
        let codeShown: () => void = () => {};
        const waits = new Promise<void>((resolve) => {
          codeShown = resolve;
        });
        // Nobody writes the code, and the time of the pairing is over once it has been shown.
        const c = await conversation(t, { writes: () => codeShown(), timers: 'by hand', window: WINDOW_MS });
        await waits;
        c.timers[0]?.fire();
        return c;
      },
      outcome: 'failed',
      identified: 1,
      written: [],
      last: [
        '시간 안에 코드가 오지 않았습니다.',
        'DM으로 보낸 코드와 봇이 볼 수 없는 채널에 쓴 코드는 오지 않습니다. 서버의 텍스트 채널에 쓰고, 그 채널에서 봇에게 View Channels 권한이 있는지 확인해 주세요.',
        NOTHING_WRITTEN,
      ],
    },
    {
      what: 'the person says that the writer of the code is not the owner',
      run: (t) =>
        conversation(t, {
          typed: ['', BOT_TOKEN, 'n'],
          writes: (discord) => discord.stranger.post(IDS.channel, CODE),
          window: WINDOW_MS,
        }),
      outcome: 'failed',
      identified: 1,
      written: [],
      last: [
        '소유자가 아니라고 답해 설정을 중단합니다.',
        'init --discord를 다시 실행하고, 새로 나오는 코드를 소유자가 될 계정으로 써 주세요.',
        NOTHING_WRITTEN,
      ],
    },
    {
      what: 'the person answers three times with what is neither the number that confirms the owner nor a no',
      run: (t) => conversation(t, { typed: ['', BOT_TOKEN, 'y', 'yes', ''], window: WINDOW_MS }),
      outcome: 'failed',
      identified: 1,
      written: [],
      last: [
        '확인 번호 3자리 또는 n으로 답해 주세요.',
        '같은 질문을 3번 넘게 물을 수 없어 설정을 중단합니다.',
        NOTHING_WRITTEN,
      ],
    },
    ...(
      [
        ['Read Message History, Add Reactions', '봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.'],
        ['Create Public Threads', '봇이 코드를 쓴 메시지에 스레드를 시작하지 못했습니다.'],
        ['Send Messages in Threads', '봇이 그 스레드에 글을 쓰지 못했습니다.'],
      ] as const
    ).map(
      ([permissions, step], index): Ending => ({
        what: `the bot lacks a permission of the proof: ${permissions}`,
        run: (t) =>
          conversation(t, {
            prepare: (discord) => discord.script(PROOF[index] ?? '', () => answers.error(403, 50013)),
            window: WINDOW_MS,
          }),
        outcome: 'failed',
        identified: 1,
        written: PROOF.slice(0, index + 1),
        last: [step, `그 채널에서 봇에게 이 권한이 없습니다: ${permissions}`, GRANT, NOTHING_WRITTEN],
      }),
    ),
  ];

  for (const ending of endings) {
    it(
      `leaves no file, no open connection and nothing in the server but what the proof did, and the command can be run again at once: ${ending.what}`,
      LIMIT,
      async (t) => {
        const first = await ending.run(t);
        const { fake, dir, home } = first;

        const result = await first.result;

        assert.deepEqual(result, { outcome: ending.outcome });
        assert.deepEqual(first.shown.slice(-ending.last.length), ending.last);
        // No file of the setup, and none under a temporary name.
        assert.deepEqual(readdirSync(dir), []);
        // The connection of the pairing is closed, by init itself and so that its session is over.
        assert.equal(await fake.waitForNoConnections(), true, 'a connection was left open');
        const once = <Value>(value: Value): Value[] => Array.from({ length: ending.identified }, () => value);
        assert.deepEqual(
          fake.connections.map(({ closeCode, closedBy }) => [closeCode, closedBy]),
          once([1000, 'client']),
        );
        assert.deepEqual(
          fake.sessions.map(({ valid }) => valid),
          once(false),
          'a session was left to be resumed',
        );
        // One session start at the most.
        assert.equal(first.identified(), ending.identified);
        assert.equal(fake.sessionStartLimit.remaining, 1000 - ending.identified);
        // In the server: what the proof did, as far as it got, and nothing else.
        assert.deepEqual(writtenTo(fake), ending.written);
        const keepsASession: readonly (number | undefined)[] = [OP.HEARTBEAT, OP.IDENTIFY, OP.RESUME];
        assert.deepEqual(
          fake.frames.filter((frame) => !keepsASession.includes(frame.op)).map((frame) => frame.op),
          [],
          'init sent something over the gateway that keeps no session',
        );
        assertTokenKept(first, result);

        // The next run, begun at once, sets the machine up.
        const second = await conversation(t, { on: first, code: NEXT_CODE });
        const again = await second.result;

        assert.deepEqual(again, {
          outcome: 'configured',
          files: [join(dir, 'discord.env'), join(dir, 'agent.env'), join(dir, 'config.json')],
        });
        assert.deepEqual(readdirSync(dir).sort(), ['agent.env', 'config.json', 'discord.env']);
        const config = readConfigFile(join(dir, 'config.json'), { home }, ['discord']);
        assert.deepEqual([config.discord.ownerUserId, config.discord.channelId], [IDS.owner, IDS.channel]);
        // Discord took the Identify of each run: the second did not come too soon after the first.
        assert.deepEqual(
          fake.identifies.map(({ outcome }) => outcome),
          [...once('ready'), 'ready'],
        );
        assert.equal(second.identified(), 1);
        assert.equal(fake.sessionStartLimit.remaining, 999 - ending.identified);
        assert.equal(await fake.waitForNoConnections(), true, 'a connection was left open');
        assertTokenKept(second, again);
      },
    );
  }

  it(
    'keeps the bot token to discord.env, which the owner alone reads, to the Authorization header and to the Identify: it shows, offers, returns, writes elsewhere and sends none, nor a token Discord refused',
    LIMIT,
    async (t) => {
      const refused = ['a', 'token', 'discord', 'refuses'].join('.');
      const c = await conversation(t, { typed: ['', refused, ...FRESH.slice(1)] });
      const { fake, dir, home } = c;

      const result = await c.result;

      assert.equal(result.outcome, 'configured');
      assertTokenKept(c, result);
      const everything = [
        ...c.shown,
        ...c.asked.map(({ fallback }) => fallback ?? ''),
        JSON.stringify(result),
        ...filesBelow(home).values(),
        fake.transcript(),
      ].join('\n');
      assert.equal(everything.includes(refused), false, 'the token Discord refused was kept somewhere');
      // The token is typed unseen, and no question offers anything in its place.
      assert.deepEqual(
        c.asked
          .filter(({ question }) => question.startsWith('봇 토큰'))
          .map(({ secret, fallback }) => [secret, fallback]),
        [
          [true, undefined],
          [true, undefined],
        ],
      );
      // The file holds the token and nothing else, and is the owner's alone.
      assert.equal(readFileSync(join(dir, 'discord.env'), 'utf8'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
      assert.equal((statSync(join(dir, 'discord.env')).mode & 0o777).toString(8), '600');
      assert.equal((statSync(dir).mode & 0o777).toString(8), '700');
      // The token went where a token belongs: with every request but the one that was refused, and in the one Identify.
      assert.deepEqual(
        fake.requests.map(({ tokenKind }) => tokenKind),
        ['other', ...fake.requests.slice(1).map(() => 'bot')],
      );
      assert.deepEqual(
        fake.identifies.map(({ tokenKind }) => tokenKind),
        ['bot'],
      );
    },
  );

  it(
    'repeats nothing of what Discord answers: answers, names and refusals that hold the token leave no trace of it in what init shows, offers, returns, writes or sends',
    LIMIT,
    async (t) => {
      const c = await conversation(t, {
        // Yes to trying again, and the number that confirms the writer of the code.
        typed: ['', BOT_TOKEN, 'y', THE_NUMBER],
        prepare: (discord) => {
          discord.script(ROUTES.currentUser, () =>
            answers.json(500, { message: `no answer for ${BOT_TOKEN}`, code: 0 }),
          );
          discord.script(ROUTES.currentUserGuilds, () =>
            answers.json(200, [{ id: IDS.guild, name: `machines ${BOT_TOKEN}` }]),
          );
          discord.script(ROUTES.createReaction, () =>
            answers.json(403, { message: `Missing Permissions for ${BOT_TOKEN}`, code: 50013 }),
          );
          // A stranger who goes by the token in the server.
          discord.onDispatch((dispatch) => {
            if (dispatch.t !== 'MESSAGE_CREATE') return undefined;
            const message = dispatch.d as MessagePayload;
            if (message.author.id !== IDS.stranger) return undefined;
            return {
              t: dispatch.t,
              d: { ...message, member: { ...(message.member as object), nick: BOT_TOKEN } },
            };
          });
        },
        writes: (discord) => {
          discord.stranger.post(IDS.channel, CODE);
          discord.owner.post(IDS.channel, CODE);
        },
      });
      const { fake, dir } = c;

      const result = await c.result;

      assert.deepEqual(result, { outcome: 'failed' });
      // The stand-in sent the token itself here: what was sent to it is searched.
      assertTokenKept(c, result, sentTo(fake));
      assert.deepEqual(readdirSync(dir), []);
      const said = (line: string): boolean => c.shown.includes(line);
      assert.ok(
        said('Discord에서 답을 받지 못했습니다.'),
        'the answer that held the token was taken for one',
      );
      assert.ok(said('봇이 서버 한 곳에 들어가 있습니다.'), 'the server was named by the token');
      // The message of the stranger made nobody the owner: the owner wrote the code after it.
      assert.ok(said('코드를 쓴 계정: Owner (owner)'));
      assert.deepEqual(c.shown.slice(-4), [
        '봇이 코드를 쓴 메시지에 반응을 달지 못했습니다.',
        '그 채널에서 봇에게 이 권한이 없습니다: Read Message History, Add Reactions',
        GRANT,
        NOTHING_WRITTEN,
      ]);
    },
  );

  it(
    'starts and answers nothing through the connection of the pairing: a line that reads like a task, a command, a reply in the thread of an old task and a click on an old card are left alone, and the proof is all init does in the server',
    LIMIT,
    async (t) => {
      const BUTTON = 'approve|1';
      let click: { id: string } | undefined;
      const c = await conversation(t, {
        writes: (discord) => {
          // What an earlier setup of the machine left in the channel: a task with its thread, and a card.
          const task = discord.owner.post(IDS.channel, 'an old task');
          const thread = discord.owner.startThread(task, 'an old task');
          const card = discord.world.createMessage(IDS.channel, discord.world.bot, {
            content: 'a card of an earlier day',
            components: [
              {
                type: COMPONENT_TYPE.ACTION_ROW,
                components: [
                  {
                    type: COMPONENT_TYPE.BUTTON,
                    style: BUTTON_STYLE.PRIMARY,
                    label: 'Approve',
                    custom_id: BUTTON,
                  },
                ],
              },
            ],
          });
          discord.owner.post(IDS.channel, 'run the tests');
          discord.owner.post(IDS.channel, '!status');
          discord.owner.post(IDS.channel, `<@${IDS.bot}> !stop`);
          discord.owner.post(thread.id, 'and then deploy');
          click = discord.owner.click(card, BUTTON);
          discord.owner.post(IDS.channel, CODE);
        },
      });
      const { fake } = c;

      const result = await c.result;

      assert.equal(result.outcome, 'configured');
      // While the pairing was connected, init wrote nothing to Discord.
      assert.deepEqual(c.whenAsked(), { closed: true, written: [] });
      // Over the gateway it sent what keeps a session, and nothing else.
      assert.deepEqual(
        fake.frames.map((frame) => frame.op),
        [OP.IDENTIFY],
      );
      assert.ok(click !== undefined, 'the button was never pressed');
      assert.equal(fake.world.interactions.get(click.id)?.answered, undefined, 'the click was acknowledged');
      // All it did in the server is the proof, on the message with the code.
      assert.deepEqual(writtenTo(fake), PROOF);
      const [written] = fake.world.messagesIn(IDS.channel).filter((message) => message.content === CODE);
      assert.ok(written !== undefined, 'the code was never written');
      assert.deepEqual(
        fake.world.botMessages().map((message) => [message.type, message.channelId, message.content]),
        [
          [MESSAGE_TYPE.DEFAULT, IDS.channel, 'a card of an earlier day'],
          [MESSAGE_TYPE.THREAD_CREATED, IDS.channel, THREAD],
          [MESSAGE_TYPE.DEFAULT, written.id, LINE],
        ],
      );
      for (const message of fake.world.messagesIn(IDS.channel)) {
        assert.equal(message.reactions.size, message.id === written.id ? 1 : 0, message.content);
        assert.equal(message.editedAt, undefined, message.content);
      }
    },
  );

  it(
    'shows of the writer of the code the name Discord shows, on one line and without a character a terminal acts on',
    LIMIT,
    async (t) => {
      const ESCAPE = String.fromCharCode(27);
      const BELL = String.fromCharCode(7);
      const CONTROL_SEQUENCE = String.fromCharCode(0x9b);
      const RIGHT_TO_LEFT = String.fromCharCode(0x202e);
      const c = await conversation(t, {
        prepare: (discord) => {
          // A display name that clears the screen, names the window, colours the line, turns it round and breaks it.
          discord.world.ownerUser.globalName = `Own${ESCAPE}[2J${ESCAPE}]0;title${BELL}er${CONTROL_SEQUENCE}31m${RIGHT_TO_LEFT}\nof it`;
        },
      });

      assert.equal((await c.result).outcome, 'configured');

      assert.ok(
        c.shown.includes('코드를 쓴 계정: Own [2J ]0;title er 31m of it (owner)'),
        'the writer of the code was not shown so',
      );
      for (const line of c.shown) {
        assert.doesNotMatch(
          line,
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u,
          'a line holds a character a terminal acts on',
        );
      }
    },
  );
});

// ----------------------------------------------------------------------------- adding Discord

describe('runDiscordInit on a machine of Slack: against Discord', () => {
  /** What the machine names of Slack. Synthetic ids. */
  const SLACK = { teamId: 'T0000000931', ownerUserId: 'U0000000932' };
  /** A name a chat would act on, were it not written as inert text. */
  const MACHINE = 'studio *one*';
  /** The configuration of the machine, as its owner keeps it: with a second project, limits, and lines of their own. */
  const BEFORE = `${JSON.stringify(
    {
      machine: { name: MACHINE },
      slack: SLACK,
      defaults: { agent: 'claude', project: 'notes' },
      projects: { notes: { path: '~/notes' }, site: { path: '~/site', instructions: false } },
      agents: { claude: { model: 'test-model', region: 'us-east-1' } },
      limits: { maxRunningTurns: 2 },
    },
    null,
    4,
  )}\n`;
  /** The tokens of Slack as a file holds them. Assembled at run time: no token-shaped literal in this file. */
  const SLACK_ENV = `SLACK_BOT_TOKEN=${['xoxb', 'not', 'a', 'token'].join('-')}\nSLACK_APP_TOKEN=${['xapp', 'not', 'a', 'token'].join('-')}\n`;
  const TOKEN_QUESTION =
    '봇 토큰 (Developer Portal의 Bot 페이지에서 받은 것, 입력은 화면에 보이지 않습니다):';
  const IS_OWNER = '이 계정이 이 머신의 소유자입니까? 맞으면 확인 번호 507, 아니면 n을 입력하세요:';

  it(
    'adds Discord beside Slack: it asks for the token and for the number that confirms the owner alone, whoever writes the code becomes the owner on Discord and that channel the machine channel, the bot names the machine there by the name the configuration holds, and the machine keeps everything it had',
    LIMIT,
    async (t) => {
      const fake = await new FakeDiscord({
        heartbeatIntervalMs: NO_HEARTBEATS_MS,
        identifyWindowMs: 0,
      }).start();
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-discord-init-')));
      t.after(async () => {
        const closed = await fake.waitForNoConnections();
        const sent = sentTo(fake);
        await fake.stop();
        rmSync(home, { recursive: true, force: true });
        assert.equal(closed, true, 'a connection was still open after init had ended');
        assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
        assertNoToken(sent, 'what init sent, outside the places where a token belongs');
      });
      const dir = join(home, '.config', 'slack-agent-bridge');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, 'config.json'), BEFORE, { mode: 0o600 });
      writeFileSync(join(dir, 'slack.env'), SLACK_ENV, { mode: 0o600 });
      writeFileSync(join(dir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-real-key\n', { mode: 0o600 });
      const at = { restBaseUrl: fake.apiUrl };
      // The token, and the number the question about the owner names: the input ends behind them.
      const typed = [BOT_TOKEN, 'the number that is shown'];
      const shown: string[] = [];
      const asked: string[] = [];
      // The timers that count how long the number has been on the screen, which pass while the person reads.
      const standing: { fire(): void; done: boolean }[] = [];
      let drawn = 0;
      const prompter: Prompter = {
        say: (line) => {
          shown.push(line);
          if (line.includes(CODE)) fake.owner.post(IDS.channel, CODE);
        },
        ask: async (question) => {
          shown.push(question);
          asked.push(question);
          for (let next = 0; next < standing.length; next += 1) {
            const timer = standing[next];
            if (timer === undefined || timer.done) continue;
            timer.done = true;
            timer.fire();
          }
          const answer = typed.shift();
          if (answer === undefined) throw new Error('the input ended');
          return answer === BOT_TOKEN ? answer : (/확인 번호 ([0-9]+)/.exec(question)?.[1] ?? '');
        },
      };

      const result = await runDiscordInit({
        home,
        prompter,
        hostname: 'another.local',
        force: false,
        discord: {
          askBot: (token) => askBot(token, at),
          askApplication: (token) => askApplication(token, at),
          askGuilds: (token) => askGuilds(token, at),
        },
        pairingCode: () => {
          drawn += 1;
          return drawn === 1 ? CODE : '507266';
        },
        pair: (token, expected, signal, listening, note) =>
          pairInChannel({ token, ...expected, signal, listening, onNote: note, ...at, timing: QUICK }),
        prove: (token, place, said) => proveChannel({ token, ...place, ...said, ...at }),
        after: (ms, fn) => {
          if (ms <= CONFIRMATION_READ_MS) {
            const set = { fire: fn, done: false };
            standing.push(set);
            return () => {
              set.done = true;
            };
          }
          const timer = setTimeout(fn, ms);
          return () => clearTimeout(timer);
        },
      });

      assert.deepEqual(result, {
        outcome: 'configured',
        files: [join(dir, 'discord.env'), join(dir, 'config.json')],
      });
      assert.equal(
        shown[0],
        'Slack으로 설정된 머신에 Discord를 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
      );
      assert.deepEqual(asked, [TOKEN_QUESTION, IS_OWNER]);
      // The machine is one of both now, as the daemon reads it: what it had, and Discord beside it.
      const was = readConfigFile(join(dir, 'config.json.bak'), { home });
      const now = readConfigFile(join(dir, 'config.json'), { home }, CHAT_SERVICES);
      assert.deepEqual(now, {
        ...was,
        discord: {
          guildId: IDS.guild,
          channelId: IDS.channel,
          ownerUserId: IDS.owner,
          applicationId: IDS.application,
        },
      });
      assert.equal(readFileSync(join(dir, 'config.json.bak'), 'utf8'), BEFORE);
      assert.deepEqual(loadSecrets(join(dir, 'discord.env')), { DISCORD_BOT_TOKEN: BOT_TOKEN });
      assert.equal((statSync(join(dir, 'discord.env')).mode & 0o777).toString(8), '600');
      assert.equal(readFileSync(join(dir, 'slack.env'), 'utf8'), SLACK_ENV);
      assert.deepEqual(readdirSync(dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'discord.env',
        'slack.env',
      ]);

      // Everything init asked of Discord and did there, in its order, over one connection and one session start.
      assert.deepEqual(fake.requests.map(routeOf), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.currentUserGuilds,
        ROUTES.gatewayBot,
        ROUTES.channel,
        ROUTES.createReaction,
        ROUTES.startThreadFromMessage,
        ROUTES.createMessage,
      ]);
      assert.deepEqual([fake.connections.length, fake.identifies.length], [1, 1]);
      // The proof names the machine by the name the configuration holds, as text a chat does not act on.
      const [written] = fake.world.messagesIn(IDS.channel).filter((message) => message.content === CODE);
      assert.ok(written !== undefined, 'the code was never written');
      const [posted] = fake.world.messagesIn(written.id);
      assert.notEqual(inertText(MACHINE), MACHINE);
      assert.deepEqual(
        [posted?.author.id, posted?.content, posted?.allowedMentions, posted?.mentions],
        [IDS.bot, `이 채널은 이제 머신 ${inertText(MACHINE)}의 채널입니다.`, { parse: [] }, []],
      );
      for (const line of shown) {
        assert.doesNotMatch(line, /\d{17,}/, line);
        assertNoToken(line, 'a line that was shown');
      }

      // The daemon of that machine takes Discord from what was written: the token, the application, the channel.
      const chat = chatsOf(now).find((service) => service.name === 'discord');
      assert.ok(chat !== undefined, 'the configuration names no Discord');
      const file = join(dir, chat.secretsFile);
      const connection = await chat.connector(
        loadSecrets(file),
        file,
      )({
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        onInbound: async () => {},
        onConnection: () => {},
        overrides: { discordRestBaseUrl: fake.apiUrl },
      });
      try {
        const bot = await connection.start();
        assert.deepEqual(bot, { teamId: IDS.guild, appId: IDS.application, botUserId: IDS.bot });
        assert.equal(chat.ownerChannel, IDS.channel);
        assert.equal(chat.ownerUserId, IDS.owner);
      } finally {
        await connection.stop();
      }
    },
  );
});
