/**
 * What `startApp` does with what the connection of its chat service says of itself beside
 * whether it is up (`src/chat.ts`): its health file says why the daemon is not connected, at
 * its start and after it; when the connection ends for good while the bridge runs, the health
 * file says that the bridge failed and why, the log holds the one sentence about it, and
 * `App.ended` hands that sentence to whoever runs the bridge; and when the connection refuses
 * to start, the health file says that the start failed and holds the sentence about it. The
 * connection is the real adapter of Discord over a stand-in on 127.0.0.1, and the agent a fake
 * driver. The tests of a machine of Slack hold that such a machine writes no reason, whatever
 * becomes of it, and hears of no end. What the file says beside each state is one decision
 * (`healthWhy`), held first, by its table.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { type App, healthWhy, startApp } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import { type Health, healthFile, readHealth, writeHealth } from '../../src/health.ts';
import { answers, BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { FakeDriver } from '../fakes/fake-driver.ts';
import { APP_TOKEN, FakeSlack, IDS as SLACK, BOT_TOKEN as SLACK_BOT_TOKEN } from '../fakes/fake-slack.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// `startApp` runs the real client of a chat service. It is pointed at a stand-in on 127.0.0.1,
// and every connection that is not loopback is refused and counted.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A connection that a stop left open would keep this process from ending. Fail instead of
  // hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

const MACHINE = 'connection-machine';
const VERSION = '1.2.3-connection';
const MODEL = 'connection-model';
const REGION = 'us-east-1';
const GIB = 2 ** 30;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** A test here waits for the stand-in on 127.0.0.1, and for the waits of a client between two attempts. */
const LIMIT = { timeout: 60_000 };

/** How long a test waits for the daemon to write something, or to say that its connection ended. */
const WITHIN_MS = 20_000;

/** How far the time a daemon says it waits until may lie from the time the test works out. */
const CLOSE_MS = 2000;

/** What a record of the health file says of the daemon, without the times and the process it names. */
type Told = Pick<Health, 'state' | 'why'>;

type Machine = {
  home: string;
  stateDir: string;
  /** Every record the daemon wrote into its health file, in the order it wrote them. */
  written: Health[];
  /** Resolves once the daemon has written that many records, and after `WITHIN_MS` at the latest. */
  reach(count: number): Promise<void>;
  start(): Promise<App>;
};

const homes: string[] = [];
const discords: FakeDiscord[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const fake of discords.splice(0)) {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/**
 * A home directory with the configuration of a machine, and the bridge of it.
 * @param section The section of the chat service, under its name.
 * @param secrets The secrets file of the chat service, by its name and its text.
 * @param address Where the client of the chat service goes: the stand-in.
 */
function machineOf(
  section: Record<string, unknown>,
  secrets: readonly [name: string, text: string],
  address: { slackApiUrl: string } | { discordRestBaseUrl: string },
): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-connection-')));
  homes.push(home);
  const { configDir, stateDir } = bridgePaths(home);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, 'tmp'));
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  const file = (name: string, text: string): void => {
    writeFileSync(join(configDir, name), text);
    chmodSync(join(configDir, name), 0o600);
  };
  file(
    'config.json',
    JSON.stringify({
      machine: { name: MACHINE },
      ...section,
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: MODEL, region: REGION } },
    }),
  );
  file(...secrets);
  file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
  const written: Health[] = [];
  /** Tells whoever waits for a record that one was written. */
  let wrote: () => void = () => {};
  return {
    home,
    stateDir,
    written,
    reach(count) {
      return new Promise<void>((resolve) => {
        const over = (): void => {
          clearTimeout(deadline);
          wrote = () => {};
          resolve();
        };
        const deadline = setTimeout(over, WITHIN_MS);
        wrote = () => {
          if (written.length >= count) over();
        };
        wrote();
      });
    },
    async start() {
      const app = await startApp({
        home,
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        version: VERSION,
        totalMemoryBytes: 8 * GIB,
        overrides: {
          ...address,
          sandbox: { ok: true },
          drivers: { claude: new FakeDriver() },
          writeHealth: (path, health) => {
            written.push(health);
            writeHealth(path, health);
            wrote();
          },
        },
      });
      apps.push(app);
      return app;
    },
  };
}

/**
 * A machine whose Discord is a stand-in.
 * @param other What the configuration names in place of the server, the machine channel, the
 *   owner or the application of the stand-in, and what `discord.env` holds in place of the
 *   token the stand-in takes.
 */
async function discordMachine(
  other: { section?: Record<string, string>; env?: string } = {},
): Promise<Machine & { fake: FakeDiscord }> {
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  discords.push(fake);
  const section = {
    discord: {
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      applicationId: IDS.application,
      ...other.section,
    },
  };
  const machine = machineOf(section, ['discord.env', other.env ?? `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`], {
    discordRestBaseUrl: fake.apiUrl,
  });
  return { ...machine, fake };
}

/**
 * Have Discord say once, where the gateway address is asked for next, that too few session starts
 * are left and that the limit resets in `resetAfterMs`: the client waits for that, and a second
 * more. The question after it is answered as the stand-in answers it, with every session start
 * there again. So the wait does not depend on how soon after this call the client asks.
 */
function fewSessionStartsOnce(fake: FakeDiscord, resetAfterMs: number): void {
  fake.script(ROUTES.gatewayBot, async (_request, next) => {
    const own = await next();
    const body = own.json as { session_start_limit: Record<string, number> };
    const limit = { ...body.session_start_limit, remaining: 50, reset_after: resetAfterMs };
    return { ...own, json: { ...body, session_start_limit: limit } };
  });
}

/** What each record of a health file says of the daemon, in the order the records were written. */
function told(written: readonly Health[]): Told[] {
  return written.map(({ state, why }) => (why === undefined ? { state } : { state, why }));
}

/** The lines of the bridge's log, as the objects they are. */
function logOf(stateDir: string): { level: string; msg: string; fields?: Record<string, unknown> }[] {
  return readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text));
}

/** What the bridge itself says in its log about its start, its stop and its connection, in order. */
function saidInLog(stateDir: string): [msg: string, fields: Record<string, unknown> | undefined][] {
  return logOf(stateDir)
    .filter((entry) => /^the bridge|^discord connection|^slack connection/.test(entry.msg))
    .map((entry) => [entry.msg, entry.fields]);
}

/** What a promise resolves with, or the word `pending` when it has not settled after `ms`. */
function soon<T>(promise: Promise<T> | undefined, ms: number): Promise<T | 'pending'> {
  assert.ok(promise !== undefined, 'the bridge has no word for the end of its connection');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The time a record of the health file says the daemon waits until, in epoch milliseconds. */
function untilOf(record: Health | undefined): number {
  assert.ok(record?.why?.kind === 'session_starts', `the record says ${JSON.stringify(record?.why)}`);
  assert.equal(new Date(Date.parse(record.why.until)).toISOString(), record.why.until, 'an ISO time');
  return Date.parse(record.why.until);
}

// ----------------------------------------------------------------------------- what the file says beside a state

describe('healthWhy', () => {
  /** A time the connection waits until, in epoch milliseconds, and as the health file holds it. */
  const UNTIL = Date.UTC(2026, 0, 1, 0, 5);
  const UNTIL_TEXT = '2026-01-01T00:05:00.000Z';

  const STARTS = { kind: 'session_starts', until: UNTIL } as const;
  const UNREACHABLE = { kind: 'unreachable' } as const;
  const OVER = { reason: 'token_refused', sentence: 'Discord refused the bot token: repair it' };

  it('says beside starting and beside disconnected what the connection waits for, and beside failed why it ended for good; beside every other state, and where the connection said nothing, it says nothing', () => {
    type Row = readonly [
      state: Parameters<typeof healthWhy>[0],
      wait: Parameters<typeof healthWhy>[1],
      over: Parameters<typeof healthWhy>[2],
      why: ReturnType<typeof healthWhy>,
    ];
    const starts = { kind: 'session_starts', until: UNTIL_TEXT } as const;
    const ended = { kind: 'ended', reason: 'token_refused' } as const;
    const rows: readonly Row[] = [
      ['starting', undefined, undefined, undefined],
      ['starting', STARTS, undefined, starts],
      ['starting', UNREACHABLE, undefined, UNREACHABLE],
      ['starting', STARTS, OVER, starts],
      ['starting', undefined, OVER, undefined],
      ['disconnected', undefined, undefined, undefined],
      ['disconnected', STARTS, undefined, starts],
      ['disconnected', UNREACHABLE, undefined, UNREACHABLE],
      ['disconnected', UNREACHABLE, OVER, UNREACHABLE],
      ['connected', undefined, undefined, undefined],
      ['connected', STARTS, undefined, undefined],
      ['connected', UNREACHABLE, OVER, undefined],
      ['stopping', undefined, undefined, undefined],
      ['stopping', STARTS, undefined, undefined],
      ['stopping', UNREACHABLE, OVER, undefined],
      ['failed', undefined, undefined, undefined],
      ['failed', STARTS, undefined, undefined],
      ['failed', UNREACHABLE, undefined, undefined],
      ['failed', undefined, OVER, ended],
      ['failed', STARTS, OVER, ended],
    ];
    for (const [state, wait, over, why] of rows) {
      assert.deepEqual(healthWhy(state, wait, over), why, JSON.stringify([state, wait, over]));
    }
  });

  it('says of an end the reason alone: the sentence about it is for the log and for whoever runs the bridge', () => {
    assert.deepEqual(healthWhy('failed', undefined, OVER), { kind: 'ended', reason: 'token_refused' });
  });

  it('says beside failed why the connection refused to start, with its word and its sentence, where it did; of a connection that ended as well it says the end, and beside every other state nothing of a refusal', () => {
    const REFUSED = { reason: 'message_content_off', sentence: 'the switch is off: switch it on' };
    type Row = readonly [
      state: Parameters<typeof healthWhy>[0],
      wait: Parameters<typeof healthWhy>[1],
      over: Parameters<typeof healthWhy>[2],
      why: ReturnType<typeof healthWhy>,
    ];
    const refused = { kind: 'refused', ...REFUSED } as const;
    const rows: readonly Row[] = [
      ['failed', undefined, undefined, refused],
      ['failed', STARTS, undefined, refused],
      ['failed', UNREACHABLE, undefined, refused],
      ['failed', undefined, OVER, { kind: 'ended', reason: 'token_refused' }],
      ['starting', undefined, undefined, undefined],
      ['starting', UNREACHABLE, undefined, UNREACHABLE],
      ['disconnected', undefined, undefined, undefined],
      ['connected', undefined, undefined, undefined],
      ['stopping', undefined, undefined, undefined],
    ];
    for (const [state, wait, over, why] of rows) {
      assert.deepEqual(healthWhy(state, wait, over, REFUSED), why, JSON.stringify([state, wait, over]));
    }
    assert.deepEqual(Object.keys(healthWhy('failed', undefined, undefined, REFUSED) ?? {}), [
      'kind',
      'reason',
      'sentence',
    ]);
  });

  it('names no time that no date holds, and says nothing of such a wait', () => {
    for (const until of [Number.NaN, Number.POSITIVE_INFINITY, 1e300, -1e300, 8.64e15 + 1]) {
      assert.equal(
        healthWhy('starting', { kind: 'session_starts', until }, undefined),
        undefined,
        String(until),
      );
    }
    // The last moment a date holds is still a time.
    assert.deepEqual(healthWhy('starting', { kind: 'session_starts', until: 8.64e15 }, undefined), {
      kind: 'session_starts',
      until: '+275760-09-13T00:00:00.000Z',
    });
  });
});

// ----------------------------------------------------------------------------- not connected yet

describe('startApp, while the connection of its machine is not up', LIMIT, () => {
  it('says in its health file that it waits for session starts and until when, beside the word that it is starting, and nothing of it from the time it named on, nor once it is connected', async () => {
    const { fake, stateDir, written, reach, start } = await discordMachine();
    // The limit resets in a moment: the client waits for that, asks again and identifies.
    fewSessionStartsOnce(fake, 300);
    const before = Date.now();
    const app = await start();
    await app.ready;
    const after = Date.now();

    const [, waiting, gone] = written;
    const until = untilOf(waiting);
    assert.ok(
      until >= before + 1300 - CLOSE_MS && until <= after + 1300 + CLOSE_MS,
      `until ${until - before}`,
    );
    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'starting', why: { kind: 'session_starts', until: new Date(until).toISOString() } },
      { state: 'starting' },
      { state: 'connected' },
    ]);
    assert.deepEqual(Object.keys(waiting ?? {}), [
      'pid',
      'version',
      'startedAt',
      'state',
      'updatedAt',
      'why',
    ]);
    // The file names the time for as long as it lies ahead, and no longer.
    const rewritten = Date.parse(gone?.updatedAt ?? '');
    assert.ok(
      rewritten >= until - 50 && rewritten <= until + CLOSE_MS,
      `the file said nothing of the wait any more ${rewritten - until} ms after the time it had named`,
    );
    const now = readHealth(healthFile(stateDir));
    assert.deepEqual([now?.state, now?.why], ['connected', undefined]);

    // The wait is over for good: a connection that drops later is not one that waits for it.
    fake.cutConnection();
    await reach(5);
    assert.deepEqual(told(written).slice(4), [{ state: 'disconnected' }]);
  });

  it('says in its health file that the chat service cannot be reached, once, however often the start asks, and nothing of it once Discord answers, once it is connected, nor when that connection drops', async () => {
    const { fake, stateDir, written, reach, start } = await discordMachine();
    // Discord fails twice before it says who the bot is: the start asks a third time.
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.script(ROUTES.currentUser, () => answers.reset());
    const app = await start();
    await app.ready;

    assert.equal(fake.calls(ROUTES.currentUser).length, 3);
    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'starting', why: { kind: 'unreachable' } },
      // Discord has answered: the start goes on, and waits for nothing it knows of.
      { state: 'starting' },
      { state: 'connected' },
    ]);
    assert.equal(readHealth(healthFile(stateDir))?.why, undefined);

    // What kept the start waiting is over for good: a connection that drops later says nothing of it.
    fake.cutConnection();
    await reach(5);
    assert.deepEqual(told(written).slice(4), [{ state: 'disconnected' }]);
  });

  it('says what it waits for next when one wait follows another', async () => {
    const { fake, written, reach, start } = await discordMachine();
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    fake.setSessionStarts({ remaining: 600, resetAfterMs: 3_600_000 });
    const app = await start();
    app.ready.catch(() => {});

    await reach(4);
    await fake.barrier();

    const until = untilOf(written[3]);
    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'starting', why: { kind: 'unreachable' } },
      { state: 'starting' },
      { state: 'starting', why: { kind: 'session_starts', until: new Date(until).toISOString() } },
    ]);
    assert.equal(await app.stop(), 0);
    await assert.rejects(app.ready);
  });

  it('says nothing of what it waited for when it is stopped while it waits: its file says that it is stopping, and is then removed', async () => {
    const { fake, stateDir, written, reach, start } = await discordMachine();
    fake.setSessionStarts({ remaining: 600, resetAfterMs: 3_600_000 });
    const app = await start();
    app.ready.catch(() => {});
    await reach(2);
    assert.equal(written[1]?.why?.kind, 'session_starts');

    assert.equal(await app.stop(), 0);

    await assert.rejects(app.ready);
    assert.deepEqual(told(written).slice(2), [{ state: 'stopping' }]);
    assert.equal(
      readHealth(healthFile(stateDir)),
      undefined,
      'a daemon that stopped in order leaves no file',
    );
    assert.equal(fake.identifies.length, 0, 'no session start is spent');
  });

  it('says it beside the word that it is disconnected as well, when a session is lost while few session starts are left', async () => {
    const { fake, stateDir, written, reach, start } = await discordMachine();
    const app = await start();
    await app.ready;
    assert.deepEqual(told(written), [{ state: 'starting' }, { state: 'connected' }]);

    // Discord ends the session and has no start left for a new one before the limit resets.
    fake.setSessionStarts({ remaining: 0, resetAfterMs: 3_600_000 });
    const before = Date.now();
    fake.sendInvalidSession(false);
    await reach(4);
    const after = Date.now();

    const until = untilOf(written[3]);
    assert.ok(
      until >= before + 3_601_000 - CLOSE_MS && until <= after + 3_601_000 + CLOSE_MS,
      `until ${until - before}`,
    );
    assert.deepEqual(told(written).slice(2), [
      { state: 'disconnected' },
      { state: 'disconnected', why: { kind: 'session_starts', until: new Date(until).toISOString() } },
    ]);
    assert.deepEqual(readHealth(healthFile(stateDir))?.why, written[3]?.why);
    assert.equal(await soon(app.ended, 50), 'pending', 'a wait is no end');
  });

  it('says beside the word that it is disconnected that the chat service cannot be reached, once the attempt to have a lost connection again has come to nothing, and nothing of it once it is connected again, nor when that connection drops in its turn', async () => {
    const { fake, stateDir, written, reach, start } = await discordMachine();
    const app = await start();
    await app.ready;

    // Discord ends the session, and the question for the address of a new one fails once.
    fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
    fake.closeConnection(4009);
    await reach(4);
    const meanwhile = readHealth(healthFile(stateDir));
    await reach(5);

    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'connected' },
      // The connection is lost, and is being made again.
      { state: 'disconnected' },
      // The attempt came to nothing, and the next one follows.
      { state: 'disconnected', why: { kind: 'unreachable' } },
      { state: 'connected' },
    ]);
    assert.deepEqual([meanwhile?.state, meanwhile?.why], ['disconnected', { kind: 'unreachable' }]);
    assert.deepEqual(Object.keys(written[3] ?? {}), [
      'pid',
      'version',
      'startedAt',
      'state',
      'updatedAt',
      'why',
    ]);
    assert.equal(readHealth(healthFile(stateDir))?.why, undefined);
    assert.equal(fake.calls(ROUTES.gatewayBot).length, 3);
    assert.equal(await soon(app.ended, 50), 'pending', 'a connection that is made again has not ended');
    assert.deepEqual(saidInLog(stateDir), [
      ['discord connection changed', { state: 'connected' }],
      ['the bridge is ready', { version: VERSION }],
      ['discord connection changed', { state: 'disconnected' }],
      ['discord connection changed', { state: 'connected' }],
    ]);

    // A connection that is up waits for nothing. It came up without a word that Discord is
    // reached again: when it drops, the file says nothing of what kept the one before it away.
    fake.cutConnection();
    await reach(6);
    assert.deepEqual(told(written).slice(5), [{ state: 'disconnected' }]);
    assert.equal(readHealth(healthFile(stateDir))?.why, undefined);
  });
});

// ----------------------------------------------------------------------------- ended for good

/** A close code that forbids a reconnect, the reason it stands for, and the one sentence about it. */
type End = readonly [close: number, reason: string, sentence: string];

/** What the gateway client says of a token Discord refuses, and what the adapter tells a person to do about it. */
const TOKEN_REFUSED: End = [
  4004,
  'token_refused',
  'Discord refused the bot token (close code 4004): give the bridge a valid token of the bot and start it again',
];

const ENDS: readonly End[] = [
  TOKEN_REFUSED,
  [
    4014,
    'intents_not_allowed',
    'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014): switch on Message Content Intent on the Bot page of the application in the Developer Portal and start the bridge again',
  ],
  [
    4012,
    'close_code',
    'Discord closed the gateway connection with a code that forbids a reconnect (close code 4012): update the bridge: Discord no longer takes the way it connects',
  ],
];

describe('startApp, when the connection of its machine ends for good', LIMIT, () => {
  it('says in its health file that the bridge failed and why, writes the one sentence about it into its log, and hands that sentence to whoever runs the bridge; stopped then, it leaves the file as it is', async () => {
    for (const [close, reason, sentence] of ENDS) {
      const { fake, stateDir, written, start } = await discordMachine();
      const app = await start();
      const bot = await app.ready;
      assert.equal(await soon(app.ended, 50), 'pending', 'a connection that is up has not ended');

      fake.closeConnection(close);

      assert.deepEqual(await soon(app.ended, WITHIN_MS), { reason, sentence }, `close ${close}`);
      const failed = { state: 'failed', why: { kind: 'ended', reason } };
      assert.deepEqual(
        told(written),
        [{ state: 'starting' }, { state: 'connected' }, { state: 'disconnected' }, failed],
        `close ${close}`,
      );
      const now = readHealth(healthFile(stateDir));
      assert.deepEqual(
        [now?.pid, now?.version, now?.state, now?.why],
        [process.pid, VERSION, 'failed', failed.why],
      );
      const ended = ['discord connection ended for good', { reason, message: sentence }];
      assert.deepEqual(saidInLog(stateDir), [
        ['discord connection changed', { state: 'connected' }],
        ['the bridge is ready', { version: VERSION }],
        ['discord connection changed', { state: 'disconnected' }],
        ended,
      ]);
      assert.equal(logOf(stateDir).find((entry) => entry.msg === ended[0])?.level, 'error');
      // The start was through: it is not undone by what came later.
      assert.deepEqual(await app.ready, bot);

      assert.equal(await app.stop(), 0);

      assert.equal(await fake.waitForNoConnections(), true);
      assert.deepEqual(told(written).at(-1), failed, 'the stop writes nothing over it');
      assert.equal(written.length, 4);
      assert.deepEqual(readHealth(healthFile(stateDir))?.why, failed.why, 'the file stays, and says why');
      assert.deepEqual(saidInLog(stateDir).slice(4), [
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ]);
      assert.equal(readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8').includes(BOT_TOKEN), false);
    }
  });

  it('says so as well when the end comes while it waits to connect again: the file says that the bridge failed and why, and nothing more of the wait', async () => {
    const [close, reason, sentence] = TOKEN_REFUSED;
    const { fake, written, reach, start } = await discordMachine();
    const app = await start();
    await app.ready;

    // Discord ends the session, and has too few session starts left for a new one until the
    // limit resets, a moment later. The Identify that follows the wait is refused with the code
    // for a token Discord does not take.
    fewSessionStartsOnce(fake, 300);
    fake.nextIdentify({ close });
    fake.closeConnection(4009);

    assert.deepEqual(await soon(app.ended, WITHIN_MS), { reason, sentence });
    await reach(6);
    await fake.barrier();
    const until = untilOf(written[3]);
    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'connected' },
      { state: 'disconnected' },
      { state: 'disconnected', why: { kind: 'session_starts', until: new Date(until).toISOString() } },
      // The time has come, and the client identifies.
      { state: 'disconnected' },
      { state: 'failed', why: { kind: 'ended', reason } },
    ]);
    assert.equal(await app.stop(), 0);
    assert.equal(written.length, 6, 'nothing is written over what the file says of the end');
  });

  it('takes an end that comes while it starts for a start that failed: the start rejects with the sentence, the log says that the bridge could not start, and the health file says why', async () => {
    const [close, reason, sentence] = TOKEN_REFUSED;
    const { fake, stateDir, written, start } = await discordMachine();
    fake.nextIdentify({ close });
    const app = await start();

    await assert.rejects(app.ready, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, sentence);
      return true;
    });

    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'failed', why: { kind: 'ended', reason } },
    ]);
    assert.deepEqual(saidInLog(stateDir), [
      ['the bridge could not start', { error: 'Error', message: sentence }],
    ]);
    // Whoever runs the bridge hears of it through the start that failed, and through nothing else.
    assert.equal(await soon(app.ended, 50), 'pending');
    assert.equal(await app.stop(), 0);
    assert.equal(await soon(app.ended, 50), 'pending');
    assert.deepEqual(readHealth(healthFile(stateDir))?.why, { kind: 'ended', reason });
  });

  it('says nothing of an end in the health file of a start that the connection refused: it says that the start was refused, which is no end', async () => {
    const { fake, stateDir, written, start } = await discordMachine();
    // As after a reset of the token: Discord takes another one than `discord.env` holds.
    fake.botToken = 'the token Discord made when it reset the one of this machine';
    const app = await start();

    await assert.rejects(app.ready, /^Error: Discord refused the bot token: /);

    assert.deepEqual(
      told(written).map((record) => [record.state, record.why?.kind]),
      [
        ['starting', undefined],
        ['failed', 'refused'],
      ],
    );
    assert.equal(readHealth(healthFile(stateDir))?.why?.kind, 'refused');
    assert.equal(await soon(app.ended, 50), 'pending');
  });
});

// ----------------------------------------------------------------------------- a start that is refused

/** What the connection says when its bot belongs to another application than the configuration names. */
const OTHER_APPLICATION = 'the Discord bot token belongs to another application than the configuration names';

/** The one sentence of each refusal: what is wrong, and behind it what a person does about it. */
const SENTENCES = {
  token_refused:
    'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
  no_token:
    'there is no bot token that can be sent to Discord: the bridge was given none, or one with a character no token holds; give it the token as the Developer Portal showed it',
  message_content_off:
    'the application may not read what a message holds: its Message Content Intent is switched off, so every message would arrive empty; switch it on on the Bot page of the application in the Developer Portal',
  no_machine_channel:
    "the machine's channel is not a text channel of the configured server that the bot can see: check the channel id and the server id the bridge was given, and that the bot may view the channel",
  other_application: `${OTHER_APPLICATION}: give the bridge the token of the application the configuration names, or name the application of the token in the configuration`,
} as const;

/** What the owner wrote in the machine channel, which nothing but chat may hold. */
const WRITTEN = 'a line only the owner wrote, heron-9911';

describe('startApp, when the connection of its machine refuses to start', LIMIT, () => {
  /**
   * What makes a start refuse: how the machine differs from one that starts, what the stand-in
   * is made to do, the word for the reason, and how the sentence of the log about it begins.
   */
  type Row = readonly [
    what: string,
    other: Parameters<typeof discordMachine>[0],
    arrange: (fake: FakeDiscord) => void,
    reason: keyof typeof SENTENCES,
  ];

  /** Discord refuses a question in words of its own: an id, the token and a line of the channel. */
  const IN_WORDS_OF_DISCORD: Row = [
    'Discord does not show the bot the machine channel, and says so with an id, the token and what somebody wrote',
    {},
    (fake) => {
      fake.owner.post(IDS.channel, WRITTEN);
      fake.script(ROUTES.channel, () =>
        answers.error(403, 50001, `not for ${IDS.owner} with ${BOT_TOKEN}: ${WRITTEN}`),
      );
    },
    'no_machine_channel',
  ];

  const ROWS: readonly Row[] = [
    [
      'Discord takes another token than discord.env holds',
      {},
      (fake) => {
        fake.botToken = 'the token Discord made when it reset the one of this machine';
      },
      'token_refused',
    ],
    [
      'discord.env holds a token no header can carry',
      { env: `DISCORD_BOT_TOKEN="${BOT_TOKEN} again"\n` },
      () => {},
      'no_token',
    ],
    [
      'the switch for the content of messages is off',
      {},
      (fake) => {
        fake.world.privilegedIntents = 0;
      },
      'message_content_off',
    ],
    IN_WORDS_OF_DISCORD,
    [
      'the configuration names another application than the token belongs to',
      { section: { applicationId: IDS.otherApplication } },
      () => {},
      'other_application',
    ],
  ];

  it('says in its health file that the start failed and why: the word of the connection for what is wrong and its one sentence about it, which holds no id, no token and nothing anybody wrote, whatever Discord refused the question with; stopped then, it leaves the file as it is', async () => {
    for (const [what, other, arrange, reason] of ROWS) {
      const { fake, stateDir, written, start } = await discordMachine(other);
      arrange(fake);
      const app = await start();

      const error = await app.ready.then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

      assert.ok(error instanceof Error, what);
      const why = { kind: 'refused', reason, sentence: SENTENCES[reason] };
      assert.deepEqual(told(written), [{ state: 'starting' }, { state: 'failed', why }], what);
      const record = written.at(-1);
      assert.deepEqual(
        Object.keys(record ?? {}),
        ['pid', 'version', 'startedAt', 'state', 'updatedAt', 'why'],
        what,
      );
      const bytes = readFileSync(healthFile(stateDir), 'utf8');
      assert.equal(bytes, `${JSON.stringify(record)}\n`, what);
      assert.doesNotMatch(bytes, /\d{17,}/, `${what}: the file holds an id`);
      assert.equal(bytes.includes(BOT_TOKEN), false, `${what}: the file holds the token`);
      assert.equal(bytes.includes(WRITTEN), false, `${what}: the file holds what somebody wrote`);
      assert.match(SENTENCES[reason], /^[^\n]+: [^\n]+$/, `${what}: what is wrong, and what to do`);
      // The log holds the sentence the start ended with, as before.
      assert.deepEqual(
        saidInLog(stateDir).map(([msg, fields]) => [msg, fields?.error]),
        [['the bridge could not start', 'Error']],
        what,
      );
      const [[, said]] = saidInLog(stateDir) as [[string, Record<string, unknown>]];
      assert.equal(said.message, error.message, what);
      assert.ok(
        error.message.startsWith(reason === 'other_application' ? OTHER_APPLICATION : SENTENCES[reason]),
        what,
      );
      // Whoever runs the bridge hears of it through the start that failed, and through nothing else.
      assert.equal(await soon(app.ended, 50), 'pending', what);

      assert.equal(await app.stop(), 0, what);

      assert.equal(written.length, 2, `${what}: the stop writes nothing over it`);
      assert.deepEqual(readHealth(healthFile(stateDir))?.why, why, `${what}: the file stays, and says why`);
      assert.equal(fake.identifies.length, 0, `${what}: a session start was spent`);
    }
  });

  it('holds what Discord wrote in the error of such a start and in its log, and in the health file the sentence alone', async () => {
    const [, other, arrange, reason] = IN_WORDS_OF_DISCORD;
    const { fake, stateDir, start } = await discordMachine(other);
    arrange(fake);
    const app = await start();

    await assert.rejects(app.ready, (error: unknown) => {
      assert.ok(error instanceof Error);
      // The token is struck out of what the REST client passes on; the rest of the answer is there.
      assert.ok(error.message.includes(WRITTEN) && error.message.includes(IDS.owner), error.message);
      assert.equal(error.message.includes(BOT_TOKEN), false);
      return true;
    });

    const log = readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8');
    assert.ok(log.includes(WRITTEN), 'the log holds the answer of Discord');
    assert.equal(log.includes(BOT_TOKEN), false);
    assert.deepEqual(readHealth(healthFile(stateDir))?.why, {
      kind: 'refused',
      reason,
      sentence: SENTENCES[reason],
    });
  });

  it('says nothing of a refusal in the health file of a start that fails over something the connection has no sentence for: a state file it cannot start from', async () => {
    const { fake, stateDir, written, start } = await discordMachine();
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'state.json'), '{');

    await assert.rejects(
      start(),
      (error: unknown) => error instanceof Error && error.name === 'StateFileError',
    );

    assert.deepEqual(told(written), [{ state: 'starting' }, { state: 'failed' }]);
    assert.deepEqual(Object.keys(readHealth(healthFile(stateDir)) ?? {}), [
      'pid',
      'version',
      'startedAt',
      'state',
      'updatedAt',
    ]);
    await fake.barrier();
    assert.deepEqual(fake.requests, [], 'nothing was asked of Discord');
  });

  it('says nothing of a refusal when it is stopped while it starts: its file says that it is stopping, and is then removed', async () => {
    const { fake, stateDir, written, start } = await discordMachine();
    const answer = fake.hold(ROUTES.currentUser);
    const app = await start();
    app.ready.catch(() => {});
    await fake.waitForCalls(ROUTES.currentUser);

    const stopping = app.stop();
    answer();

    assert.equal(await stopping, 0);
    await assert.rejects(app.ready);
    assert.deepEqual(told(written), [{ state: 'starting' }, { state: 'stopping' }]);
    assert.equal(readHealth(healthFile(stateDir)), undefined);
  });
});

// ----------------------------------------------------------------------------- a machine of Slack

describe('startApp on a machine of Slack', LIMIT, () => {
  it('writes the five members of a record into its health file and no reason beside any state, and never says that its connection ended for good', async () => {
    const fake = await new FakeSlack().start();
    try {
      const { stateDir, written, reach, start } = machineOf(
        { slack: { teamId: SLACK.team, ownerUserId: SLACK.owner } },
        ['slack.env', `SLACK_BOT_TOKEN=${SLACK_BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`],
        { slackApiUrl: fake.apiUrl },
      );
      const app = await start();
      await app.ready;
      // The connection drops, and the file says so. The adapter waits seconds before it opens
      // another, which is longer than this test goes on: the stop comes first.
      fake.terminateConnection();
      await reach(3);
      const texts = [readFileSync(healthFile(stateDir), 'utf8')];
      assert.equal(await soon(app.ended, 50), 'pending');
      assert.equal(await app.stop(), 0);
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was still open after the stop');

      assert.deepEqual(told(written), [
        { state: 'starting' },
        { state: 'connected' },
        { state: 'disconnected' },
        { state: 'stopping' },
      ]);
      for (const record of written) {
        assert.deepEqual(Object.keys(record), ['pid', 'version', 'startedAt', 'state', 'updatedAt']);
      }
      // The bytes of the file are the record and a line break.
      assert.deepEqual(texts, [`${JSON.stringify(written[2])}\n`]);
      assert.deepEqual(saidInLog(stateDir), [
        ['slack connection changed', { state: 'connected' }],
        ['the bridge is ready', { version: VERSION }],
        ['slack connection changed', { state: 'disconnected' }],
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ]);
      assert.equal(await soon(app.ended, 50), 'pending');
    } finally {
      await fake.stop();
    }
  });

  it('writes the five members of a record and no reason when its start fails, whatever it fails over: tokens of another workspace, a state file it cannot start from', async () => {
    const fake = await new FakeSlack().start();
    try {
      /** A machine of Slack, and what makes its start fail. */
      const failing: readonly (readonly [what: string, team: string, arrange: (stateDir: string) => void])[] =
        [
          ['tokens of another workspace than the configuration names', 'T0000000999', () => {}],
          [
            'a state file it cannot start from',
            SLACK.team,
            (stateDir) => {
              mkdirSync(stateDir, { recursive: true, mode: 0o700 });
              writeFileSync(join(stateDir, 'state.json'), '{');
            },
          ],
        ];
      for (const [what, teamId, arrange] of failing) {
        const { stateDir, written, start } = machineOf(
          { slack: { teamId, ownerUserId: SLACK.owner } },
          ['slack.env', `SLACK_BOT_TOKEN=${SLACK_BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`],
          { slackApiUrl: fake.apiUrl },
        );
        arrange(stateDir);
        const app = await start().catch(() => undefined);
        if (app !== undefined) {
          await assert.rejects(app.ready, /another workspace/, what);
          assert.equal(await app.stop(), 0, what);
          assert.equal(await fake.waitForNoConnections(), true, what);
        }

        assert.deepEqual(told(written), [{ state: 'starting' }, { state: 'failed' }], what);
        for (const record of written) {
          assert.deepEqual(Object.keys(record), ['pid', 'version', 'startedAt', 'state', 'updatedAt'], what);
        }
        // The bytes of the file are the record and a line break.
        assert.equal(readFileSync(healthFile(stateDir), 'utf8'), `${JSON.stringify(written.at(-1))}\n`, what);
      }
    } finally {
      await fake.stop();
    }
  });
});
