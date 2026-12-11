/**
 * What `startApp` does not do on a machine of one chat service, now that a machine can have
 * several: its steps are the ones it had, in their order, and nothing is put around them.
 *
 * - The secrets file of the chat service is read, then `agent.env`, and only then is the
 *   connection asked for: of two files that cannot be used, the one that is read first is the
 *   one the start says.
 * - What the connection says of itself goes into the log first and into the health file
 *   second: the two are written in one order, from the start to the stop.
 * - `ready` is the start of the one chat service itself: it is through on the turn after the
 *   health file says `connected`, with no promise around it. A turn is one turn of the promise
 *   queue, which is what `await` of a settled promise takes.
 * - A stop waits for the closing of the one connection itself. Nothing outside the app can
 *   see the turn on which that wait is over, so this one is held as text: what is awaited
 *   together is the promise itself where there is one.
 * - Loading the app loads the modules of the daemon and no other: no adapter and no client of
 *   a chat service before a connection is made. Two of them a machine of one chat service does
 *   not need by then: the views of a machine of several (`core/front.ts`), which import
 *   nothing, and the errors of the chat port (`ports.ts`), which the gate of the runtime makes
 *   on a machine of several and which the adapter of every chat service loads with its
 *   connection.
 *
 * The connection is the real adapter of the chat service over a stand-in on 127.0.0.1, and the
 * agent a fake driver.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { type App, startApp } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import { type Health, writeHealth } from '../../src/health.ts';
import { IDS as DISCORD, BOT_TOKEN as DISCORD_TOKEN, FakeDiscord, ROUTES } from '../fakes/fake-discord.ts';
import { eachSend, FakeDriver, interruptedTurn } from '../fakes/fake-driver.ts';
import {
  APP_TOKEN,
  eventCallback,
  FakeSlack,
  IDS as SLACK,
  BOT_TOKEN as SLACK_TOKEN,
  userMessage,
} from '../fakes/fake-slack.ts';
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

const REPOSITORY = dirname(dirname(import.meta.dirname));
const GIB = 2 ** 30;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** A test here waits for a stand-in on 127.0.0.1, or for a process that loads the app. */
const LIMIT = { timeout: 60_000 };

type Service = 'slack' | 'discord';

/** What the configuration of a machine of each chat service names, and what its secrets file holds. */
const SECTIONS: Readonly<Record<Service, Record<string, string>>> = {
  slack: { teamId: SLACK.team, ownerUserId: SLACK.owner },
  discord: {
    guildId: DISCORD.guild,
    channelId: DISCORD.channel,
    ownerUserId: DISCORD.owner,
    applicationId: DISCORD.application,
  },
};
const SECRETS: Readonly<Record<Service, readonly [name: string, text: string]>> = {
  slack: ['slack.env', `SLACK_BOT_TOKEN=${SLACK_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`],
  discord: ['discord.env', `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`],
};

const homes: string[] = [];
const apps: App[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const stop of stops.splice(0)) await stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Where the client of a chat service is pointed in place of the real service. */
type Address = { slackApiUrl: string } | { discordRestBaseUrl: string };

type Machine = {
  home: string;
  stateDir: string;
  /** The agent of the machine. */
  driver: FakeDriver;
  /** Write a file beside `config.json`, or take it away. */
  file(name: string, text: string | null): void;
  /**
   * Start the bridge over the stand-in at `address`.
   * @param wrote Called with every record of the health file, right after it is written.
   * @param logged Called with every line of the log, right after it is written.
   */
  start(
    address: Address | undefined,
    wrote?: (health: Health) => void,
    logged?: (line: string) => void,
  ): Promise<App>;
};

/** A home directory with the configuration and the secrets files of a machine of one chat service. */
function machineOf(service: Service): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-one-')));
  homes.push(home);
  const { configDir, stateDir } = bridgePaths(home);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, 'tmp'));
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  const file = (name: string, text: string | null): void => {
    const path = join(configDir, name);
    if (text === null) {
      rmSync(path, { force: true });
      return;
    }
    writeFileSync(path, text);
    chmodSync(path, 0o600);
  };
  file(
    'config.json',
    JSON.stringify({
      machine: { name: 'one-machine' },
      [service]: SECTIONS[service],
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'one-model', region: 'us-east-1' } },
    }),
  );
  file(...SECRETS[service]);
  file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
  const driver = new FakeDriver();
  return {
    home,
    stateDir,
    driver,
    file,
    async start(address, wrote = () => {}, logged = undefined) {
      const app = await startApp({
        home,
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        version: '1.2.3-one',
        totalMemoryBytes: 8 * GIB,
        ...(logged === undefined ? {} : { mirror: logged }),
        overrides: {
          ...address,
          // A client of Discord that lost its connection has it again without the waits of production.
          discordTiming: { reconnectMinMs: 20, reconnectMaxMs: 100, identifySpacingMs: 0 },
          // Two messages into one conversation follow each other without the second of production.
          waits: { pace: { postIntervalMs: 20 } },
          sandbox: { ok: true },
          drivers: { claude: driver },
          writeHealth: (path, health) => {
            writeHealth(path, health);
            wrote(health);
          },
        },
      });
      apps.push(app);
      return app;
    },
  };
}

/** A stand-in for the chat service of a machine, as far as a test here asks it. */
type StandIn = {
  /** Where the client of the chat service is pointed. */
  address: Address;
  /** The chat service drops the connection of the bridge. */
  drop(): void;
  /** The owner writes a task where a task starts on this chat service. */
  task(text: string): void;
  /** How many messages the bot has posted. */
  posted(): number;
  /** Keep the answer to the next message of the bot back until the function this returns is called. */
  holdNextPost(): () => void;
  /** Whether the chat service has no connection of the bridge any more, within the time it may take to see one close. */
  withoutConnection(): Promise<boolean>;
};

/** Start the stand-in of a chat service. It is stopped when its test is over. */
async function standIn(service: Service): Promise<StandIn> {
  if (service === 'slack') {
    const fake = await new FakeSlack().start();
    stops.push(async () => {
      const closed = await fake.waitForNoConnections();
      await fake.stop();
      assert.equal(closed, true, 'a connection was still open after the stop');
    });
    return {
      address: { slackApiUrl: fake.apiUrl },
      drop: () => fake.terminateConnection(),
      task(text) {
        // The bridge carries out no message that is old: the message is written now.
        const now = Date.now();
        const ts = `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, '0')}000`;
        fake.sendEnvelope('events_api', eventCallback(userMessage(text, { ts, event_ts: ts })));
      },
      posted: () => fake.calls('chat.postMessage').length,
      holdNextPost: () => fake.hold('chat.postMessage'),
      withoutConnection: () => fake.waitForNoConnections(),
    };
  }
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  stops.push(async () => {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  });
  return {
    address: { discordRestBaseUrl: fake.apiUrl },
    // The session is ended by Discord: the client connects again by itself.
    drop: () => fake.closeConnection(4009),
    task(text) {
      fake.owner.post(DISCORD.channel, text);
    },
    posted: () => fake.calls(ROUTES.createMessage).length,
    holdNextPost: () => fake.hold(ROUTES.createMessage),
    withoutConnection: () => fake.waitForNoConnections(),
  };
}

/** Wait until something holds, and fail when it does not within the time a stand-in may take. */
async function eventually(holds: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!holds()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('startApp on a machine of one chat service', LIMIT, () => {
  it('reads agent.env before it asks for the connection: of a secrets file that lacks its token and an agent.env that cannot be read, the start says agent.env, and writes nothing', async () => {
    const rows: readonly (readonly [Service, lacking: string, agentEnv: string | null, says: RegExp])[] = [
      ['slack', `SLACK_BOT_TOKEN=${SLACK_TOKEN}\n`, null, /\/agent\.env: ENOENT$/],
      [
        'slack',
        `SLACK_APP_TOKEN=${APP_TOKEN}\n`,
        'neither a key nor a value\n',
        /\/agent\.env line 1: expected KEY=VALUE$/,
      ],
      ['discord', 'DISCORD_BOT_TOKEN=\n', null, /\/agent\.env: ENOENT$/],
      [
        'discord',
        'ANOTHER_TOKEN=nothing-of-discord\n',
        'neither a key nor a value\n',
        /\/agent\.env line 1: expected KEY=VALUE$/,
      ],
    ];
    for (const [service, lacking, agentEnv, says] of rows) {
      const what = `${service}: ${JSON.stringify(lacking)}`;
      const machine = machineOf(service);
      machine.file(SECRETS[service][0], lacking);
      machine.file('agent.env', agentEnv);
      await assert.rejects(machine.start(undefined), (error: unknown) => {
        assert.ok(error instanceof Error, what);
        assert.match(error.message, says, what);
        return true;
      });
      assert.equal(existsSync(machine.stateDir), false, `${what}: nothing is written`);

      // With an agent.env that can be read, the same secrets file is what the start says.
      machine.file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
      await assert.rejects(machine.start(undefined), (error: unknown) => {
        assert.ok(error instanceof Error, what);
        assert.match(
          error.message,
          new RegExp(`/${SECRETS[service][0].replace('.', '\\.')} does not set [A-Z_]+$`),
          what,
        );
        return true;
      });
      assert.equal(existsSync(machine.stateDir), false, `${what}: nothing is written`);
    }
  });

  for (const service of ['slack', 'discord'] as const) {
    it(`is ready on the turn after its health file says connected, on a machine of ${service}: ready is the start of its one chat service itself, with no promise around it`, async () => {
      const machine = machineOf(service);
      const { address } = await standIn(service);
      /** The turns of the promise queue since the health file said `connected`. */
      let turns = 0;
      let counting = false;
      let through: number | undefined;
      const count = (): void => {
        if (through !== undefined) return;
        turns += 1;
        queueMicrotask(count);
      };
      const states: string[] = [];
      const app = await machine.start(address, (health) => {
        states.push(health.state);
        if (health.state !== 'connected' || counting) return;
        counting = true;
        queueMicrotask(count);
      });
      void app.ready.then(() => {
        through = turns;
      });
      await app.ready;
      assert.deepEqual(states, ['starting', 'connected']);
      assert.equal(through, 1, 'the turns from that record to ready');
      assert.equal(await app.stop(), 0);
    });
  }

  for (const service of ['slack', 'discord'] as const) {
    it(`writes what its connection says into the log first and into the health file second, on a machine of ${service}: the lines and the records in their one order, from the start to the stop`, async () => {
      const machine = machineOf(service);
      const { address, drop } = await standIn(service);
      /** The records of the health file and the lines of the bridge about itself, as they were written. */
      const written: string[] = [];
      const app = await machine.start(
        address,
        (health) => {
          written.push(`record: ${health.state}`);
        },
        (line) => {
          const { msg, fields } = JSON.parse(line) as { msg: string; fields?: { state?: string } };
          if (!/^the bridge|connection changed$/.test(msg)) return;
          written.push(`line: ${msg}${fields?.state === undefined ? '' : ` (${fields.state})`}`);
        },
      );
      await app.ready;
      drop();
      await eventually(() => written.includes('record: disconnected'), 'the record of a lost connection');
      // The client of Discord has its connection again within the moment; the one of Slack waits
      // seconds before it opens another, which is longer than this test goes on.
      const again = service === 'discord';
      if (again) {
        await eventually(
          () => written.filter((each) => each === 'record: connected').length === 2,
          'the record of a connection that is there again',
        );
      }
      assert.equal(await app.stop(), 0);

      assert.deepEqual(written, [
        'record: starting',
        `line: ${service} connection changed (connected)`,
        'record: connected',
        'line: the bridge is ready',
        `line: ${service} connection changed (disconnected)`,
        'record: disconnected',
        ...(again ? [`line: ${service} connection changed (connected)`, 'record: connected'] : []),
        'record: stopping',
        'line: the bridge is stopping',
        'line: the bridge has stopped',
      ]);
    });
  }

  for (const service of ['slack', 'discord'] as const) {
    it(`closes its connection before it stops its agents and sends what is left to send, on a machine of ${service}: while the last message of a stop is on its way, the chat service has no connection of the bridge any more`, async () => {
      const machine = machineOf(service);
      // An agent whose turn ends only when the bridge interrupts it.
      machine.driver.script(eachSend((session) => interruptedTurn(session)));
      const chat = await standIn(service);
      const app = await machine.start(chat.address);
      await app.ready;
      const before = chat.posted();
      chat.task('scratch: a job that runs until it is stopped');
      // The card of the task and the message of what the agent is doing are there, and the turn runs.
      await eventually(
        () => chat.posted() >= before + 2 && machine.driver.sessions.at(-1)?.turnRunning === true,
        'the task to run',
      );

      const posted = chat.posted();
      const release = chat.holdNextPost();
      let stopped = false;
      const stopping = app.stop().then((killed) => {
        stopped = true;
        return killed;
      });
      try {
        // The stop tells the thread that the task was stopped: that message is on its way.
        await eventually(() => chat.posted() > posted, 'the last message of the stop');
        assert.equal(await chat.withoutConnection(), true, 'the connection is closed by then');
        assert.equal(stopped, false, 'and the stop is not through: it waits for that message');
      } finally {
        release();
      }
      assert.equal(await stopping, 0);
    });
  }

  it('waits at its stop for the closing of its one connection itself, held as text: what is awaited together is the promise itself where there is one, and the stop awaits it there', () => {
    const lines = readFileSync(join(REPOSITORY, 'src', 'app.ts'), 'utf8')
      .split('\n')
      .map((line) => line.trim());
    assert.deepEqual(
      lines.filter((line) => /Promise\.(all|allSettled|race|any)\(/.test(line)),
      ['return promises.length === 1 && only !== undefined ? only : Promise.all(promises);'],
      'the one place of the app where several promises become one',
    );
    assert.deepEqual(
      lines.filter((line) => /\btogether\(/.test(line) && !line.startsWith('function ')),
      ['await together('],
      'and the one use of it: the stop, for the closing of the connections',
    );
  });
});

describe('the modules of the daemon', LIMIT, () => {
  /** The modules a process loads with `src/app.ts`: those of `src/` by their path, and the packages by their name. */
  function loadedWithTheApp(): string[] {
    const script = [
      "import { registerHooks } from 'node:module';",
      'const loaded = [];',
      'registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });',
      `await import(${JSON.stringify(pathToFileURL(join(REPOSITORY, 'src', 'app.ts')).href)});`,
      'const names = [...new Set(loaded.map((each) => {',
      "  const inPackage = each.split('/node_modules/')[1];",
      "  if (inPackage !== undefined) return inPackage.split('/').slice(0, inPackage.startsWith('@') ? 2 : 1).join('/');",
      "  const inSource = each.split('/src/')[1];",
      "  return inSource === undefined ? each : 'src/' + inSource;",
      '}))];',
      'process.stdout.write(JSON.stringify(names));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 25_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  it('are loaded with the app, before a connection is made, and no other: no adapter and no client of a chat service', () => {
    const loaded = loadedWithTheApp();
    assert.deepEqual(loaded.filter((name) => name.startsWith('src/')).sort(), [
      'src/adapters/awake.ts',
      'src/adapters/claude.ts',
      'src/adapters/discord-place.ts',
      'src/adapters/env.ts',
      'src/adapters/launch.ts',
      'src/adapters/logger.ts',
      'src/adapters/path-io.ts',
      'src/adapters/processes.ts',
      'src/adapters/project-files.ts',
      'src/adapters/sandbox-leftovers.ts',
      'src/adapters/sandbox-probe.ts',
      'src/adapters/store-file.ts',
      'src/adapters/system.ts',
      'src/app.ts',
      'src/chat.ts',
      'src/config.ts',
      'src/core/answer.ts',
      'src/core/approvals.ts',
      'src/core/authz.ts',
      'src/core/bridge.ts',
      'src/core/chunk.ts',
      'src/core/directives.ts',
      'src/core/front.ts',
      'src/core/instructions.ts',
      'src/core/markdown-safety.ts',
      'src/core/outbox.ts',
      'src/core/paths.ts',
      'src/core/policy.ts',
      'src/core/present.ts',
      'src/core/profile-discord.ts',
      'src/core/profile.ts',
      'src/core/renderer.ts',
      'src/core/router.ts',
      'src/core/session.ts',
      'src/core/sessions.ts',
      'src/core/turn.ts',
      'src/core/usage.ts',
      'src/health.ts',
      'src/ports.ts',
      'src/runtime.ts',
    ]);
    assert.deepEqual(
      loaded.filter((name) => !name.startsWith('src/') && !name.startsWith('node:')).sort(),
      ['@anthropic-ai/claude-agent-sdk', 'zod'],
      'the packages: the agent, and the shapes of the configuration; no client of a chat service',
    );
  });
});
