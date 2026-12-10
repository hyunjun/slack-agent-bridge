/**
 * The waits a bridge runs with, and the doors through which a test of the whole bridge names
 * shorter ones: `AppOptions.overrides.waits` (`src/app.ts`, handed on to `createRuntime`) and
 * `ChatOverrides.discordTiming` (`src/chat.ts`, handed on to the Discord adapter).
 *
 * The scenarios of the daemon on a machine of Discord start their daemon through these doors
 * (`test/e2e/entry.ts`), so that they do not sit out the pace of the outbox, the time a stop
 * gives what is still to be sent, and the waits of the gateway client before it tries again.
 * What those scenarios do not show for that reason is held here:
 *
 * - the numbers the daemon waits by in production, each written out;
 * - that a bridge which is named no wait waits by them: a runtime with a clock of its own, and
 *   `startApp` and the connection of Discord over a stand-in on 127.0.0.1, in real time;
 * - that a wait which is named stands in the place of the one it names, and of no other.
 *
 * - that nobody can tell the daemon of the command line to wait by anything else. The command
 *   `run` hands `runDaemon` the home, the base environment, the version and the memory, and no
 *   override (`test/unit/cli.test.ts` holds what each of the four is). It reads five variables
 *   of its environment for that and no other, a command line that names anything behind `run`
 *   is not understood, and no other module under `src/` reads the environment or the arguments
 *   of the process: so the doors are reached by a program that calls `startApp` with them, as
 *   `test/e2e/entry.ts` does, and by no flag and no variable.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { DEFAULT_TIMING } from '../../src/adapters/discord-gateway-state.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { type App, startApp } from '../../src/app.ts';
import { type ChatConnection, type ChatOverrides, chatOf } from '../../src/chat.ts';
import { createCommands, main, type Wiring } from '../../src/cli.ts';
import { bridgePaths, CHAT_SERVICES, type Config, parseConfig } from '../../src/config.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Outgoing } from '../../src/core/types.ts';
import { type DaemonOptions, EXIT } from '../../src/daemon.ts';
import type { Logger } from '../../src/ports.ts';
import { createRuntime, type Runtime, type RuntimeWaits, SHUTDOWN_SEND_MS } from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat } from '../fakes/fake-chat.ts';
import { answers, BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { FakeDriver } from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// `startApp` and the connection run the real client of Discord. It is pointed at a stand-in on
// 127.0.0.1, and every connection that is not loopback is refused and counted.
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

const MACHINE = 'waits-machine';
const VERSION = '1.2.3-waits';

/** A test with a clock of its own waits for nothing but the event loop. */
const QUICK = { timeout: 30_000 };

/** A test over the stand-in waits in real time: a second or two where it shows a wait of production. */
const LIMIT = { timeout: 60_000 };

/** How long a test waits for something to arrive at the stand-in. */
const WITHIN_MS = 20_000;

/**
 * What tells a wait of production from a short one, in real time, as the stand-in sees two
 * requests arrive. A second of production is never seen as less than nine tenths of it: a busy
 * machine makes the distance longer, and what it can take off is the time the first request
 * was on its way. A wait of a few milliseconds between two requests that were due at the same
 * moment is never seen as half a second.
 */
const A_SECOND_AT_THE_LEAST_MS = 900;
const AT_ONCE_WITHIN_MS = 500;

/**
 * What tells the pace of production from a short one between two messages of the outbox. The
 * outbox counts its pace from the moment it hands a message over, and the stand-in sees when a
 * message arrives, so the time a message was on its way comes off the distance the stand-in
 * sees: most for the first message of a connection, which has to be opened first (on a busy CI
 * runner that took a fifth of a second). Two messages that go over a connection that is open
 * already and are paced a second apart are seen more than six tenths of a second apart; paced
 * ten milliseconds apart they never are.
 */
const PACED_APART_MS = 600;

// ----------------------------------------------------------------------------- the numbers

describe('the waits the daemon runs with in production', () => {
  it('are fifteen seconds for what is still to be sent at a stop, a second between two messages into one conversation of either chat service, and for the gateway client of Discord one second at the least and fifteen at the most before it tries again, and five and a half between two Identifies', () => {
    assert.equal(SHUTDOWN_SEND_MS, 15_000);
    assert.equal(discordProfile.pace.postIntervalMs, 1000);
    assert.equal(slackProfile.pace.postIntervalMs, 1000);
    assert.deepEqual(
      [DEFAULT_TIMING.reconnectMinMs, DEFAULT_TIMING.reconnectMaxMs, DEFAULT_TIMING.identifySpacingMs],
      [1000, 15_000, 5500],
    );
  });
});

// ----------------------------------------------------------------------------- a runtime, with a clock of its own

/** A machine of Discord for a runtime: the server, the machine channel, the owner, the application, the bot. */
const SERVER = '100000000000000201';
const MACHINE_CHANNEL = '100000000000000202';
const OWNER = '100000000000000203';
const APPLICATION = '100000000000000204';
const BOT = '100000000000000205';

type World = { clock: ManualClock; chat: FakeChat; runtime: Runtime; warnings: string[] };

const homes: string[] = [];
const worlds: World[] = [];

/** A runtime over the configuration of a machine of Discord and a fake chat, with the waits it is named. */
function runtimeWith(waits?: RuntimeWaits): World {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-waits-')));
  homes.push(home);
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  mkdirSync(join(home, 'tmp'));
  const config: Config = parseConfig(
    {
      machine: { name: MACHINE },
      discord: {
        guildId: SERVER,
        channelId: MACHINE_CHANNEL,
        ownerUserId: OWNER,
        applicationId: APPLICATION,
      },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'waits-model', region: 'us-east-1' } },
    },
    { home },
    CHAT_SERVICES,
  );
  const clock = new ManualClock();
  const chat = new FakeChat(
    clock,
    OWNER,
    discordProfile,
    discordSafety,
    (place) => place === MACHINE_CHANNEL,
  );
  const warnings: string[] = [];
  const logger: Logger = {
    info: () => {},
    warn: (message) => warnings.push(message),
    error: (message) => warnings.push(message),
  };
  const runtime = createRuntime({
    config,
    home,
    version: VERSION,
    totalMemoryBytes: 8 * 2 ** 30,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    // Assembled at run time: no token-shaped literal in this file.
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: ['a', 'credential', 'of', 'a', 'test'].join('-') },
    sandbox: { ok: true },
    io: createPathIo({ home }),
    chat,
    store: new MemoryStore(clock),
    clock,
    ids: new CounterIds(),
    logger,
    drivers: { claude: new FakeDriver() },
    processes: new FakeProcesses(),
    ...(waits === undefined ? {} : { waits }),
  });
  const world = { clock, chat, runtime, warnings };
  worlds.push(world);
  return world;
}

/** Move the clock and let everything that fell due come to rest. */
async function advance(world: World, ms: number): Promise<void> {
  await world.clock.advanceAndSettle(ms);
  await settle();
}

/** Whether a promise has settled by now, and with what. */
async function settledBy<T>(promise: Promise<T>): Promise<{ done: boolean; value?: T }> {
  const state: { done: boolean; value?: T } = { done: false };
  void promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  await settle();
  return state;
}

const note = (index: number): Outgoing => ({ kind: 'markdown', text: `Note ${index} of the bridge.` });

/**
 * Open a runtime, hand it two messages for the machine channel behind its word that the bridge
 * is up, and let `ms` pass.
 * @returns When each of the three was sent, counted from the first.
 */
async function sentWithin(world: World, ms: number): Promise<number[]> {
  world.runtime.open({ teamId: SERVER, appId: APPLICATION, botUserId: BOT });
  for (const index of [1, 2]) void world.runtime.outbox.post({ channel: MACHINE_CHANNEL }, note(index));
  await advance(world, ms);
  const [first, ...others] = world.chat.calls('post').map((call) => call.at);
  return first === undefined ? [] : [0, ...others.map((at) => at - first)];
}

/**
 * Stop a runtime while a message of it is on its way that never arrives, and hold the stop to
 * the time the runtime gives what is still to be sent: it is not over a millisecond before
 * `ms` have passed, and it is over when they have.
 */
async function assertStopGives(world: World, ms: number): Promise<void> {
  // What is sent from now on cannot leave: its request never comes back.
  world.chat.latencyMs = 10 * 60_000;
  void world.runtime.outbox.post({ channel: MACHINE_CHANNEL }, note(3));
  await advance(world, 60_000);
  const stopping = world.runtime.stop();
  await advance(world, ms - 1);
  assert.equal((await settledBy(stopping)).done, false, `the stop was over before ${ms} ms had passed`);
  await advance(world, 1);
  assert.equal((await settledBy(stopping)).done, true, `the stop was not over after ${ms} ms`);
}

describe('a runtime', QUICK, () => {
  afterEach(() => {
    try {
      for (const world of worlds) {
        world.chat.assertClean();
        assert.deepEqual(world.warnings, [], 'the runtime logged a warning or an error');
      }
    } finally {
      worlds.length = 0;
      for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
    }
  });

  it('that is named no wait sends a message a second into one conversation, and gives what cannot leave fifteen seconds at a stop', async () => {
    const world = runtimeWith();
    assert.deepEqual(await sentWithin(world, 2000), [0, 1000, 2000]);
    await assertStopGives(world, 15_000);
  });

  it('that is named waits of nothing waits as one that is named none', async () => {
    const world = runtimeWith({});
    assert.deepEqual(await sentWithin(world, 2000), [0, 1000, 2000]);
    await assertStopGives(world, 15_000);
  });

  it('that is named a pace sends by it, and still gives what cannot leave fifteen seconds', async () => {
    const world = runtimeWith({ pace: { postIntervalMs: 10 } });
    assert.deepEqual(await sentWithin(world, 20), [0, 10, 20]);
    await assertStopGives(world, 15_000);
  });

  it('that is named a time for what is still to be sent gives it that time and no more, and still sends a message a second', async () => {
    const world = runtimeWith({ shutdownSendMs: 500 });
    assert.deepEqual(await sentWithin(world, 2000), [0, 1000, 2000]);
    await assertStopGives(world, 500);
  });

  it('that is named both waits by both', async () => {
    const world = runtimeWith({ pace: { postIntervalMs: 10 }, shutdownSendMs: 500 });
    assert.deepEqual(await sentWithin(world, 20), [0, 10, 20]);
    await assertStopGives(world, 500);
  });

  it('that is named a wait that is no time waits by its own: a number that is none, and one below zero', async () => {
    for (const noTime of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const world = runtimeWith({ pace: { postIntervalMs: noTime }, shutdownSendMs: noTime });
      assert.deepEqual(await sentWithin(world, 2000), [0, 1000, 2000], `a pace of ${noTime}`);
      await assertStopGives(world, 15_000);
    }
  });
});

// ----------------------------------------------------------------------------- over a stand-in, in real time

const fakes: FakeDiscord[] = [];
const apps: App[] = [];
const connections: ChatConnection[] = [];

/** The stand-in Discord of one test. It takes an Identify at once, as the tests of the bridge over it do. */
async function standIn(): Promise<FakeDiscord> {
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  fakes.push(fake);
  return fake;
}

/** What a machine of Discord is configured with, where the stand-in is its Discord. */
function configured(): Record<string, unknown> {
  return {
    machine: { name: MACHINE },
    discord: {
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      applicationId: IDS.application,
    },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/work/scratch' } },
    agents: { claude: { model: 'waits-model', region: 'us-east-1' } },
  };
}

describe('over a stand-in for Discord', LIMIT, () => {
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
    for (const connection of connections.splice(0)) await connection.stop().catch(() => {});
    for (const fake of fakes.splice(0)) {
      const closed = await fake.waitForNoConnections();
      await fake.stop();
      assert.equal(closed, true, 'a connection was still open after the stop');
      assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    }
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  /**
   * Start the bridge of a machine whose Discord is the stand-in, with a fake driver for its
   * agent and with the waits it is named, and have the owner write `commands` commands at the
   * same moment once it is ready. Each is answered in a thread on it, and every thread hangs
   * below the machine channel: the word that the bridge is up and the answers go into one
   * conversation.
   * @returns When the stand-in saw each message of the bot arrive: the word, then the answers.
   */
  async function messagesSentAt(commands: number, waits?: RuntimeWaits): Promise<number[]> {
    const fake = await standIn();
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-waits-app-')));
    homes.push(home);
    const { configDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(home, 'tmp'));
    mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
    const file = (name: string, text: string): void => {
      writeFileSync(join(configDir, name), text);
      chmodSync(join(configDir, name), 0o600);
    };
    file('config.json', JSON.stringify(configured()));
    file('discord.env', `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    // Assembled at run time: no token-shaped literal in this file.
    file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${['a', 'credential', 'of', 'a', 'test'].join('-')}\n`);
    const app = await startApp({
      home,
      base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
      version: VERSION,
      totalMemoryBytes: 8 * 2 ** 30,
      overrides: {
        discordRestBaseUrl: fake.apiUrl,
        sandbox: { ok: true },
        drivers: { claude: new FakeDriver() },
        ...(waits === undefined ? {} : { waits }),
      },
    });
    apps.push(app);
    await app.ready;

    for (let written = 0; written < commands; written += 1) fake.owner.post(IDS.channel, '!version');
    const sent = await fake.until(() => {
      const messages = fake.calls(ROUTES.createMessage);
      return messages.length === commands + 1 && messages.every((request) => request.responded === 200)
        ? messages
        : undefined;
    }, WITHIN_MS);
    assert.ok(sent !== undefined, 'the bridge did not say that it is up and answer every command');
    assert.deepEqual(
      sent.map((request) => request.params.channel === IDS.channel),
      [true, ...Array.from({ length: commands }, () => false)],
      'the word went to the top of the machine channel first, and each answer into a thread',
    );
    return sent.map((request) => request.t);
  }

  it('startApp hands its runtime no wait when it is named none: the answers to two commands leave apart by the pace of production, not at once', async () => {
    const [, first = Number.NaN, second = Number.NaN] = await messagesSentAt(2);
    assert.ok(second - first >= PACED_APART_MS, `the answers left ${second - first} ms apart`);
  });

  it('startApp hands its runtime the waits it is named: with a pace of ten milliseconds two answers leave at once', async () => {
    const [, first = Number.NaN, second = Number.NaN] = await messagesSentAt(2, {
      pace: { postIntervalMs: 10 },
    });
    assert.ok(
      second - first >= 0 && second - first < AT_ONCE_WITHIN_MS,
      `the answers left ${second - first} ms apart`,
    );
  });

  /**
   * Make the connection of a machine whose Discord is the stand-in, with the timing it is
   * named, and start it where Discord fails at the first question and answers the second.
   * @returns How long after the first question the second was asked, as the stand-in saw them arrive.
   */
  async function asksAgainAfter(timing?: ChatOverrides['discordTiming']): Promise<number> {
    const fake = await standIn();
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    const config = parseConfig(configured(), { home: '/Users/you' }, CHAT_SERVICES);
    const connect = chatOf(config).connector({ DISCORD_BOT_TOKEN: BOT_TOKEN }, 'discord.env');
    const connection = await connect({
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      onInbound: async () => {},
      onConnection: () => {},
      overrides: {
        discordRestBaseUrl: fake.apiUrl,
        ...(timing === undefined ? {} : { discordTiming: timing }),
      },
    });
    connections.push(connection);
    await connection.start();
    const [first, second] = fake.calls(ROUTES.currentUser).map((request) => request.t);
    return (second ?? Number.NaN) - (first ?? Number.NaN);
  }

  it('the connection asks a question that failed again after a second at the least when it is named no timing', async () => {
    const after = await asksAgainAfter();
    assert.ok(after >= A_SECOND_AT_THE_LEAST_MS, `the question was asked again after ${after} ms`);
  });

  it('the connection asks again at once when it is named waits of twenty to forty milliseconds before the next attempt', async () => {
    const after = await asksAgainAfter({ reconnectMinMs: 20, reconnectMaxMs: 40 });
    assert.ok(after >= 20 && after < AT_ONCE_WITHIN_MS, `the question was asked again after ${after} ms`);
  });

  it('the connection hands the timing it is named to its gateway client, which is made with no time it cannot wait by', async () => {
    const fake = await standIn();
    const config = parseConfig(configured(), { home: '/Users/you' }, CHAT_SERVICES);
    const connect = chatOf(config).connector({ DISCORD_BOT_TOKEN: BOT_TOKEN }, 'discord.env');
    await assert.rejects(
      connect({
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        onInbound: async () => {},
        onConnection: () => {},
        // A wait of nothing before the next attempt is a loop that never rests: the gateway
        // client refuses it, so what is named here has reached it.
        overrides: { discordRestBaseUrl: fake.apiUrl, discordTiming: { reconnectMinMs: 0 } },
      }),
      /timing\.reconnectMinMs/,
    );
    assert.deepEqual(fake.requests, [], 'a connection that was not made asked Discord something');
  });
});

// ----------------------------------------------------------------------------- the daemon of the command line

/** The variables of its environment the command `run` reads: what a daemon gives its agents. */
const READ_BY_RUN = ['HOME', 'LANG', 'PATH', 'TMPDIR', 'USER'];

const REPOSITORY = join(import.meta.dirname, '..', '..');

/** Every `.ts` file under `src/`, as a path from the root of the repository. */
function sourceFiles(directory: string = 'src'): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(REPOSITORY, directory), { withFileTypes: true })) {
    const path = posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files.sort();
}

/** The lines of a file that are code: a line that begins a comment, or goes on inside one, is none. */
function codeLines(file: string): string[] {
  return readFileSync(join(REPOSITORY, file), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*'));
}

/** What became of a command line: its exit code, and what it read and ran on its way. */
type Ran = {
  code: number;
  /** What each daemon the command line ran was handed. */
  handed: DaemonOptions[];
  /** The variables of the environment that were read, sorted. */
  read: string[];
  /** Whether the environment was listed, which is a look at every variable of it. */
  listed: boolean;
};

describe('the daemon the command line runs', QUICK, () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /**
   * Run a command line with a daemon that only keeps what it is handed, on an environment that
   * tells which of its variables are read. Every other part of the wiring fails when the command
   * reaches for it.
   */
  async function commandLine(argv: readonly string[]): Promise<Ran> {
    const handed: DaemonOptions[] = [];
    const read = new Set<string>();
    let listed = false;
    const noted = (name: string | symbol): void => {
      if (typeof name === 'string') read.add(name);
    };
    const env = new Proxy<Record<string, string>>(
      { HOME: '/home/user', PATH: '/usr/bin:/bin', TMPDIR: '/var/tmp', LANG: 'C', USER: 'user' },
      {
        get(variables, name, receiver) {
          noted(name);
          return Reflect.get(variables, name, receiver);
        },
        has(variables, name) {
          noted(name);
          return Reflect.has(variables, name);
        },
        getOwnPropertyDescriptor(variables, name) {
          noted(name);
          return Reflect.getOwnPropertyDescriptor(variables, name);
        },
        ownKeys(variables) {
          listed = true;
          return Reflect.ownKeys(variables);
        },
      },
    );
    const wiring = new Proxy({} as Wiring, {
      get(_parts, name) {
        if (name !== 'runDaemon') return assert.fail(`the command reached for ${String(name)} of its wiring`);
        return async (options: DaemonOptions): Promise<number> => {
          handed.push(options);
          return EXIT.ok;
        };
      },
    });
    // A directory that is no release and holds no package: the version is that of a working copy.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-waits-root-')));
    roots.push(root);
    const code = await main(
      {
        argv,
        env,
        print: () => {},
        printError: () => {},
        isTerminal: false,
        root,
        platform: process.platform,
      },
      { run: createCommands(wiring).run },
    );
    return { code, handed, read: [...read].sort(), listed };
  }

  it('is handed the home, the environment of its agents, the version and the memory, and no override: `run` reads five variables of its environment for them and no other, and lists none', async () => {
    const { code, handed, read, listed } = await commandLine(['run']);
    assert.equal(code, EXIT.ok);
    assert.equal(handed.length, 1, 'the command ran one daemon');
    const [options] = handed;
    assert.ok(options !== undefined);
    assert.deepEqual(Object.keys(options).sort(), ['app', 'host'], 'the daemon starts the real bridge');
    assert.deepEqual(Object.keys(options.app).sort(), ['base', 'home', 'totalMemoryBytes', 'version']);
    assert.deepEqual(Object.keys(options.app.base).sort(), ['home', 'lang', 'path', 'tmpdir', 'user']);
    assert.deepEqual(read, READ_BY_RUN, 'the variables of its environment the command read');
    assert.equal(listed, false, 'the command listed its environment');
  });

  it('is not run by a command line that names anything behind `run`: a wait, as an option or as what the entry of the scenarios takes, is not understood', async () => {
    const named = JSON.stringify({ postIntervalMs: 10, shutdownSendMs: 500 });
    const lines: string[][] = [
      [named],
      ['--waits', named],
      [`--waits=${named}`],
      ['--pace=10'],
      ['discord', 'http://127.0.0.1:1/api/v10', '{}', named],
    ];
    for (const more of lines) {
      const { code, handed } = await commandLine(['run', ...more]);
      assert.deepEqual([code, handed.length], [EXIT.usage, 0], `run ${more.join(' ')}`);
    }
  });

  it('is the one program of the bridge that reads the environment and the arguments of its process: the command line does, where it is run as a program, and no other line under src/', () => {
    const reads = /\bprocess\s*\.\s*(?:env|argv)\b/;
    const found = sourceFiles().flatMap((file) =>
      codeLines(file)
        .filter((line) => reads.test(line))
        .map((line) => `${file}: ${line}`),
    );
    assert.deepEqual(found, [
      'src/cli.ts: argv: readonly string[] = process.argv.slice(2),',
      'src/cli.ts: env: process.env,',
    ]);
  });
});
