/**
 * What `startApp` does on a machine of one chat service when the connection of that chat service
 * ends for good, now that a machine of several tries a chat service again by itself: nothing of
 * that exists here. The bridge has failed, its health file says so and why, its log holds the
 * sentence, whoever runs it is handed the sentence to stop it, and no try is made, however
 * short the waits a test names for one.
 *
 * A machine of Slack hears of such an end as a machine of Discord does: its connection says that
 * it has ended for good when Slack refuses the app-level token as the connection is made again
 * (`src/adapters/slack.ts`). Before, the client of Slack rejected over that inside its own
 * listener, and the daemon ended over an error nothing caught, without a word of why.
 *
 * The connection is the real adapter of the chat service over a stand-in on 127.0.0.1, and the
 * agent a fake driver. What a machine of Discord says of each reason of an end is held by
 * `test/unit/app-connection.test.ts`.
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

import { type App, startApp } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import { type Health, healthFile, readHealth, writeHealth } from '../../src/health.ts';
import { BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { FakeDriver } from '../fakes/fake-driver.ts';
import {
  APP_TOKEN,
  FakeSlack,
  IDS as SLACK,
  BOT_TOKEN as SLACK_BOT_TOKEN,
  answers as slackAnswers,
} from '../fakes/fake-slack.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// `startApp` runs the real client of a chat service. It is pointed at a stand-in on 127.0.0.1,
// and every connection that is not loopback is refused and counted.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  // A connection that a stop left open, or a try that still waits for its time, would keep this
  // process from ending. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

const VERSION = '1.2.3-ends';
const GIB = 2 ** 30;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** A test here waits for the client of Slack, which asks for a new connection five seconds after it lost one. */
const LIMIT = { timeout: 60_000 };
const WITHIN_MS = 20_000;

/** Waits a try would wait by, if there were one: short enough that a test would see it come. */
const TRIES = { firstMs: 50, longestMs: 50 };

/** How long a test looks at a machine to see that nothing is tried again: many times those waits. */
const LOOK_MS = 1000;

type Machine = {
  stateDir: string;
  /** Every record the daemon wrote into its health file, in the order it wrote them. */
  written: Health[];
  start(): Promise<App>;
};

const homes: string[] = [];
const apps: App[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const stop of stops.splice(0)) await stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home directory with the configuration of a machine of one chat service, and the bridge of it. */
function machineOf(
  section: Record<string, unknown>,
  secrets: readonly [name: string, text: string],
  address: { slackApiUrl: string } | { discordRestBaseUrl: string },
): Machine {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-ends-')));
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
      machine: { name: 'ends-machine' },
      ...section,
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: 'ends-model', region: 'us-east-1' } },
    }),
  );
  file(...secrets);
  file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
  const written: Health[] = [];
  return {
    stateDir,
    written,
    async start() {
      const app = await startApp({
        home,
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        version: VERSION,
        totalMemoryBytes: 8 * GIB,
        overrides: {
          ...address,
          discordTiming: { reconnectMinMs: 20, reconnectMaxMs: 100, identifySpacingMs: 0 },
          tries: TRIES,
          sandbox: { ok: true },
          drivers: { claude: new FakeDriver() },
          writeHealth: (path, health) => {
            written.push(structuredClone(health));
            writeHealth(path, health);
          },
        },
      });
      apps.push(app);
      return app;
    },
  };
}

async function slackMachine(): Promise<Machine & { fake: FakeSlack }> {
  const fake = await new FakeSlack().start();
  stops.push(async () => {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
  });
  const machine = machineOf(
    { slack: { teamId: SLACK.team, ownerUserId: SLACK.owner } },
    ['slack.env', `SLACK_BOT_TOKEN=${SLACK_BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`],
    { slackApiUrl: fake.apiUrl },
  );
  return { ...machine, fake };
}

async function discordMachine(): Promise<Machine & { fake: FakeDiscord }> {
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  stops.push(async () => {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  });
  const machine = machineOf(
    {
      discord: {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.application,
      },
    },
    ['discord.env', `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`],
    { discordRestBaseUrl: fake.apiUrl },
  );
  return { ...machine, fake };
}

type LogEntry = { level: string; msg: string; fields?: Record<string, unknown> };

/** The lines of the bridge's log, as the objects they are. */
function logOf(stateDir: string): LogEntry[] {
  return readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text));
}

/** What the bridge itself says in its log about its start, its stop, its connection and its tries, in order. */
function saidInLog(stateDir: string): [msg: string, fields: Record<string, unknown> | undefined][] {
  return logOf(stateDir)
    .filter((entry) =>
      /^the bridge|^an error|^(slack|discord) (connection|could not|will|is back)/.test(entry.msg),
    )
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

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** What a record of the health file says of the daemon, without the times and the process it names. */
function told(written: readonly Health[]): Pick<Health, 'state' | 'why'>[] {
  return written.map(({ state, why }) => (why === undefined ? { state } : { state, why }));
}

/** What the connection of Slack says when Slack refuses the app-level token as the connection is made again. */
const APP_TOKEN_ENDED = {
  reason: 'app_token_refused',
  sentence:
    'Slack refused the app-level token when the connection was made again (invalid_auth): give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again',
};

describe(
  'startApp on a machine of Slack, when Slack refuses the app-level token as the connection is made again',
  LIMIT,
  () => {
    it('has failed as a bridge whose connection ended for good: its health file says so and why, its log holds the one sentence about it and no error that nothing caught, whoever runs the bridge is handed the sentence, and no try is made; stopped then, it leaves the file as it is', async () => {
      const { fake, stateDir, written, start } = await slackMachine();
      const app = await start();
      const bot = await app.ready;
      assert.equal(await soon(app.ended, 50), 'pending', 'a connection that is up has not ended');

      // As after the app-level token was revoked, or the app was disabled.
      fake.handle('apps.connections.open', () => slackAnswers.error('invalid_auth'));
      fake.terminateConnection();

      assert.deepEqual(await soon(app.ended, WITHIN_MS), APP_TOKEN_ENDED);
      const failed = { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' } };
      assert.deepEqual(told(written), [
        { state: 'starting' },
        { state: 'connected' },
        { state: 'disconnected' },
        failed,
      ]);
      // The record of a machine of one: the five members, and the reason. Nothing of a chat
      // service by its name, and no time of a try.
      assert.deepEqual(Object.keys(written.at(-1) ?? {}), [
        'pid',
        'version',
        'startedAt',
        'state',
        'updatedAt',
        'why',
      ]);
      assert.equal(readFileSync(healthFile(stateDir), 'utf8'), `${JSON.stringify(written.at(-1))}\n`);
      const ended = [
        'slack connection ended for good',
        { reason: APP_TOKEN_ENDED.reason, message: APP_TOKEN_ENDED.sentence },
      ];
      assert.deepEqual(saidInLog(stateDir), [
        ['slack connection changed', { state: 'connected' }],
        ['the bridge is ready', { version: VERSION }],
        ['slack connection changed', { state: 'disconnected' }],
        ended,
      ]);
      assert.equal(logOf(stateDir).find((entry) => entry.msg === ended[0])?.level, 'error');
      // The start was through: it is not undone by what came later.
      assert.deepEqual(await app.ready, bot);

      // However short the waits of a try are named: a machine of one chat service makes none.
      await fake.barrier();
      const asked = fake.requests.length;
      await pause(LOOK_MS);
      await fake.barrier();
      assert.equal(fake.requests.length, asked, 'Slack was asked something after the end');
      assert.equal(fake.calls('apps.connections.open').length, 2);
      assert.equal(written.length, 4);

      assert.equal(await app.stop(), 0);

      assert.equal(await fake.waitForNoConnections(), true);
      assert.equal(written.length, 4, 'the stop writes nothing over it');
      assert.deepEqual(readHealth(healthFile(stateDir))?.why, failed.why, 'the file stays, and says why');
      assert.deepEqual(saidInLog(stateDir).slice(4), [
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ]);
      const log = readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8');
      assert.equal(log.includes(APP_TOKEN) || log.includes(SLACK_BOT_TOKEN), false);
    });
  },
);

describe('startApp on a machine of one chat service, of which nothing is tried again', LIMIT, () => {
  it('makes no try after the connection of Discord ended for good, however short the waits of a try are named: the record names no chat service and no time of a try, the log holds no word of one, and Discord is asked nothing more', async () => {
    const { fake, stateDir, written, start } = await discordMachine();
    const app = await start();
    await app.ready;

    fake.closeConnection(4004);

    const end = await soon(app.ended, WITHIN_MS);
    assert.ok(end !== 'pending' && end.reason === 'token_refused');
    await fake.barrier();
    const asked = fake.requests.length;
    await pause(LOOK_MS);
    await fake.barrier();
    assert.equal(fake.requests.length, asked, 'Discord was asked something after the end');
    assert.equal(fake.identifies.length, 1);
    assert.deepEqual(told(written), [
      { state: 'starting' },
      { state: 'connected' },
      { state: 'disconnected' },
      { state: 'failed', why: { kind: 'ended', reason: 'token_refused' } },
    ]);
    assert.deepEqual(Object.keys(written.at(-1) ?? {}), [
      'pid',
      'version',
      'startedAt',
      'state',
      'updatedAt',
      'why',
    ]);
    assert.deepEqual(
      saidInLog(stateDir).map(([msg]) => msg),
      [
        'discord connection changed',
        'the bridge is ready',
        'discord connection changed',
        'discord connection ended for good',
      ],
    );
    assert.equal(await app.stop(), 0);
  });

  it('makes no try after a start that the connection refused, on a machine of either chat service: the start has failed, and nothing more is asked of the chat service', async () => {
    const ofDiscord = await discordMachine();
    ofDiscord.fake.botToken = 'the token Discord made when it reset the one of this machine';
    const ofSlack = await slackMachine();
    ofSlack.fake.handle('apps.connections.open', () => slackAnswers.error('invalid_auth'));
    const machines = [
      { name: 'discord', machine: ofDiscord, asked: () => ofDiscord.fake.requests.length },
      { name: 'slack', machine: ofSlack, asked: () => ofSlack.fake.requests.length },
    ];
    for (const { name, machine, asked } of machines) {
      const app = await machine.start();
      await assert.rejects(app.ready);
      await machine.fake.barrier();
      const before = asked();
      await pause(LOOK_MS);
      await machine.fake.barrier();
      assert.equal(asked(), before, `${name} was asked something after its start had failed`);
      assert.deepEqual(
        machine.written.map((record) => record.state),
        ['starting', 'failed'],
        name,
      );
      for (const record of machine.written) {
        assert.equal(Object.hasOwn(record, 'services'), false, name);
        assert.equal(JSON.stringify(record).includes('retryAt'), false, name);
      }
      assert.deepEqual(
        saidInLog(machine.stateDir).map(([msg]) => msg),
        ['the bridge could not start'],
        name,
      );
      assert.equal(await app.stop(), 0, name);
    }
    assert.equal(ofDiscord.fake.calls(ROUTES.currentUser).length, 1);
  });
});
