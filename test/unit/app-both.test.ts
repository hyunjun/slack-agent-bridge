/**
 * `startApp` on a machine whose configuration names both chat services (`src/app.ts`, "several
 * chat services"): one bridge with a life for each, over a stand-in for each on 127.0.0.1 and
 * the real adapters of both. The agent is a fake driver.
 *
 * What is held here: that the secrets file of each chat service is read and each is connected;
 * that the bridge is ready when the first takes events, and its health file says `connected`
 * only once both do; what the file says of each chat service, record by record, and that what
 * it says of the whole is what the two come to (`wholeOf`); that the events of each chat
 * service reach the bridge of that one and are answered there; that a chat service which cannot
 * start, whose secrets file cannot be used or whose connection ends for good is set aside
 * while the other goes on, what becomes of its tasks, and that it stays set aside for as long
 * as that bridge runs; that the bridge has failed only when no chat service is left, and how
 * whoever runs it hears of that; and a stop at every moment.
 *
 * What `startApp` does on a machine of one chat service is held by `test/unit/app-chat.test.ts`,
 * `test/unit/app-connection.test.ts` and `test/unit/runtime.test.ts`, which this step leaves as
 * they are. What stands between two fronts of a runtime is held by
 * `test/unit/runtime-fronts.test.ts`.
 */

import assert from 'node:assert/strict';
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
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { type App, NO_CHAT_SERVICE_LEFT, SECRETS_UNUSABLE, startApp } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer } from '../../src/core/renderer.ts';
import { type Health, healthFile, readHealth, wholeOf, writeHealth } from '../../src/health.ts';
import {
  answers,
  IDS as DISCORD,
  BOT_TOKEN as DISCORD_TOKEN,
  FakeDiscord,
  ROUTES,
} from '../fakes/fake-discord.ts';
import {
  answerTurn,
  approvalTurn,
  eachSend,
  FakeDriver,
  interruptedTurn,
  permissionRequest,
} from '../fakes/fake-driver.ts';
import {
  APP_TOKEN,
  blockActions,
  eventCallback,
  type FakeRequest,
  FakeSlack,
  IDS as SLACK,
  BOT_TOKEN as SLACK_TOKEN,
  answers as slackAnswers,
  userMessage,
} from '../fakes/fake-slack.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// `startApp` runs the real clients of both chat services. Each is pointed at a stand-in on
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

const MACHINE = 'both-machine';
const VERSION = '1.2.3-both';
const MODEL = 'both-model';
const REGION = 'us-east-1';
const GIB = 2 ** 30;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** A workspace that is not the one the tokens of the stand-in belong to. */
const OTHER_WORKSPACE = 'T0000000999';

/** A test here waits for two stand-ins on 127.0.0.1. */
const LIMIT = { timeout: 60_000 };

/** How long a test waits for the daemon to write something, or for something to arrive at a stand-in. */
const WITHIN_MS = 20_000;

/** The bot of each chat service, as the bridge says who it is. */
const SLACK_BOT = { botUserId: SLACK.botUser, teamId: SLACK.team, appId: SLACK.app };
const DISCORD_BOT = { teamId: DISCORD.guild, appId: DISCORD.application, botUserId: DISCORD.bot };

/** What the connection of each chat service says where the bot is not the one the configuration names. */
const OTHER_WORKSPACE_SAID = 'the Slack tokens belong to another workspace than the configuration names';

/** What the gateway client says of a token Discord refuses, and what the adapter tells a person to do about it. */
const TOKEN_ENDED = {
  reason: 'token_refused',
  sentence:
    'Discord refused the bot token (close code 4004): give the bridge a valid token of the bot and start it again',
};

/** How the sentence of a start begins that Discord refuses over its token, and how the error of that start reads. */
const TOKEN_REFUSED = /^Discord refused the bot token: /;
const TOKEN_REFUSED_ERROR = /^Error: Discord refused the bot token: /;

const discordRenderer = createRenderer(discordProfile);

type MachineOptions = {
  /** The one chat service the configuration names, for a machine of one; both unless given. */
  only?: 'slack' | 'discord';
  /** The workspace the configuration names; that of the stand-in unless given. */
  slackTeam?: string;
  /** What the section of the other chat service names in place of the ids of the stand-in. */
  discordSection?: Record<string, string>;
  /** The content of each secrets file; null leaves the file out. */
  slackEnv?: string | null;
  discordEnv?: string | null;
  agentEnv?: string | null;
  /** The mode of each secrets file of a chat service, where it is not 600. */
  slackMode?: number;
  discordMode?: number;
};

type Machine = {
  home: string;
  configDir: string;
  stateDir: string;
  slack: FakeSlack;
  discord: FakeDiscord;
  driver: FakeDriver;
  /** Every record the daemon wrote into its health file, in the order it wrote them. */
  written: Health[];
  /** True once the last record the daemon wrote reads as `line`, false after `WITHIN_MS`. */
  says(line: string): Promise<boolean>;
  start(): Promise<App>;
};

const homes: string[] = [];
const machines: Machine[] = [];
const apps: App[] = [];

/**
 * What a record says of the daemon, in one line: the state of the whole, the reason beside it
 * where there is one, and what is said of each chat service.
 * `disconnected {slack: connected, discord: failed (ended: token_refused)}`.
 */
function line(record: Health | undefined): string {
  if (record === undefined) return '(no record)';
  const reason = (why: Health['why']): string => {
    if (why === undefined) return '';
    if (why.kind === 'ended' || why.kind === 'refused') return ` (${why.kind}: ${why.reason})`;
    return ` (${why.kind})`;
  };
  const each = Object.entries(record.services ?? {}).map(
    ([name, said]) => `${name}: ${said.state}${reason(said.why)}`,
  );
  return `${record.state}${reason(record.why)} {${each.join(', ')}}`;
}

const lines = (written: readonly Health[]): string[] => written.map(line);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const { slack, discord, written } of machines.splice(0)) {
    const slackClosed = await slack.waitForNoConnections();
    await slack.stop();
    const discordClosed = await discord.waitForNoConnections();
    await discord.stop();
    assert.equal(slackClosed && discordClosed, true, 'a connection was still open after the stop');
    assert.deepEqual(discord.failures, [], 'the stand-in itself failed');
    // What every record of a machine of both holds, whatever became of the machine.
    /** The chat services of which an earlier record said that they failed. */
    const failedBefore = new Set<string>();
    for (const record of written) {
      const said = line(record);
      assert.deepEqual(Object.keys(record.services ?? {}), ['slack', 'discord'], said);
      assert.equal(Object.keys(record).at(-1), 'services', `${said}: the member is the last of a record`);
      const states = Object.values(record.services ?? {}).map((service) => service.state);
      assert.equal(record.state, wholeOf(states), `${said}: the whole is what the two come to`);
      if (record.why !== undefined)
        assert.equal(record.state, 'failed', `${said}: a reason beside the whole`);
      // A chat service that failed stays so for as long as this bridge runs: nothing brings it
      // back but a bridge that is started again.
      for (const [name, service] of Object.entries(record.services ?? {})) {
        if (failedBefore.has(name)) assert.equal(service.state, 'failed', `${said}: ${name} had failed`);
        if (service.state === 'failed') failedBefore.add(name);
      }
    }
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home directory with the configuration of a machine of both chat services, and the bridge of it. */
async function machine(options: MachineOptions = {}): Promise<Machine> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-both-')));
  homes.push(home);
  const { configDir, stateDir } = bridgePaths(home);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, 'tmp'));
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  const file = (name: string, text: string | null | undefined, standard: string, mode = 0o600): void => {
    if (text === null) return;
    writeFileSync(join(configDir, name), text ?? standard);
    chmodSync(join(configDir, name), mode);
  };
  file(
    'config.json',
    undefined,
    JSON.stringify({
      machine: { name: MACHINE },
      ...(options.only === 'discord'
        ? {}
        : { slack: { teamId: options.slackTeam ?? SLACK.team, ownerUserId: SLACK.owner } }),
      ...(options.only === 'slack'
        ? {}
        : {
            discord: {
              guildId: DISCORD.guild,
              channelId: DISCORD.channel,
              ownerUserId: DISCORD.owner,
              applicationId: DISCORD.application,
              ...options.discordSection,
            },
          }),
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: MODEL, region: REGION } },
    }),
  );
  file(
    'slack.env',
    options.slackEnv,
    `SLACK_BOT_TOKEN=${SLACK_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`,
    options.slackMode,
  );
  file('discord.env', options.discordEnv, `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`, options.discordMode);
  file('agent.env', options.agentEnv, `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);

  const slack = await new FakeSlack().start();
  const discord = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  const driver = new FakeDriver();
  const written: Health[] = [];
  /** Tells whoever waits for a record that one was written. */
  let wrote: () => void = () => {};
  const made: Machine = {
    home,
    configDir,
    stateDir,
    slack,
    discord,
    driver,
    written,
    says(expected) {
      return new Promise<boolean>((resolve) => {
        const over = (): void => {
          clearTimeout(deadline);
          wrote = () => {};
          resolve(line(written.at(-1)) === expected);
        };
        const deadline = setTimeout(over, WITHIN_MS);
        wrote = () => {
          if (line(written.at(-1)) === expected) over();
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
          slackApiUrl: slack.apiUrl,
          discordRestBaseUrl: discord.apiUrl,
          // A connection that is lost is made again at once, the outbox does not sit out a second
          // between two messages, and a stop gives what cannot be sent half a second: the length
          // of none of these waits shows anything here.
          discordTiming: { reconnectMinMs: 20, reconnectMaxMs: 100, identifySpacingMs: 0 },
          waits: { pace: { postIntervalMs: 10 }, shutdownSendMs: 500 },
          sandbox: { ok: true },
          drivers: { claude: driver },
          writeHealth: (path, health) => {
            // A copy: the record as it was written, whatever the daemon makes of it later.
            written.push(structuredClone(health));
            writeHealth(path, health);
            wrote();
          },
        },
      });
      apps.push(app);
      return app;
    },
  };
  machines.push(made);
  return made;
}

type LogEntry = { level: string; msg: string; fields?: Record<string, unknown> };

/** The lines of the bridge's log, as the objects they are. */
function logOf(stateDir: string): LogEntry[] {
  return readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text));
}

/** What the bridge itself says in its log about its start, its stop and its chat services, in order. */
function saidInLog(stateDir: string): [msg: string, fields: Record<string, unknown> | undefined][] {
  return logOf(stateDir)
    .filter((entry) => /^the bridge|^an error|^(slack|discord) (connection|could not start)/.test(entry.msg))
    .map((entry) => [entry.msg, entry.fields]);
}

/** What a promise resolves with, or the word `pending` when it has not settled after `ms`. */
function soon<T>(promise: Promise<T> | undefined, ms = 50): Promise<T | 'pending'> {
  assert.ok(promise !== undefined, 'the bridge has no word for the end of its connections');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** What the bot wrote in a channel or a thread of the stand-in of Discord, oldest first. */
function saidOnDiscord(fake: FakeDiscord, channel: string): string[] {
  return fake.world
    .messagesIn(channel)
    .filter((message) => message.author.id === DISCORD.bot)
    .map((message) => message.content);
}

/** The word that the bridge is up, as the adapter of Discord writes the card of it into the machine channel. */
function upNoticeOnDiscord(): string {
  const card = discordRenderer.withMention(discordRenderer.notices.started(MACHINE, VERSION), DISCORD.owner);
  return card.lines.join('\n');
}

/** A timestamp as Slack gives one to a message that is written now: the bridge carries out no message that is old. */
let newestStamp = 0;
function slackTime(): string {
  newestStamp = Math.max(newestStamp + 1, Date.now() * 1000);
  return `${Math.floor(newestStamp / 1e6)}.${String(newestStamp % 1e6).padStart(6, '0')}`;
}

/** The owner writes a direct message to the bot on Slack. Resolves with its timestamp once the daemon has taken it. */
async function ownerOnSlack(slack: FakeSlack, text: string): Promise<string> {
  const ts = slackTime();
  const envelope = slack.sendEnvelope('events_api', eventCallback(userMessage(text, { ts, event_ts: ts })));
  assert.ok((await slack.waitForAck(envelope, WITHIN_MS)) !== undefined, 'the daemon took the message');
  return ts;
}

/** The requests with which the bot posted into the thread of a message on Slack, in order. */
function postsInSlackThread(slack: FakeSlack, threadTs: string): FakeRequest[] {
  return slack.calls('chat.postMessage').filter((request) => request.params.thread_ts === threadTs);
}

/** The texts the bot posted as Markdown into the thread of a message on Slack: the answers of the agent. */
function answersOnSlack(slack: FakeSlack, threadTs: string): string[] {
  return postsInSlackThread(slack, threadTs).flatMap((request) =>
    typeof request.params.markdown_text === 'string' ? [request.params.markdown_text] : [],
  );
}

/** Wait until something holds at the stand-in of Slack, which tells nobody of what it records. */
async function eventually<T>(probe: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + WITHIN_MS;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The button of an action on a message the bot posted on Slack, with the message it stands on. */
type SlackButton = { actionId: string; value: string; channel: string; messageTs: string; threadTs: string };

/**
 * Have the stand-in of Slack keep the timestamp it gives each message of the bot, so that a
 * click can name the message it is on. Returns what finds the button of an action in a thread.
 */
function slackButtons(slack: FakeSlack): (threadTs: string, actionId: string) => SlackButton | undefined {
  const posted = new Map<FakeRequest, string>();
  slack.handle('chat.postMessage', (request) => {
    const ts = slackTime();
    posted.set(request, ts);
    return {
      json: {
        ok: true,
        channel: request.params.channel,
        ts,
        message: { type: 'message', ts, bot_id: SLACK.bot },
      },
    };
  });
  return (threadTs, actionId) => {
    for (const request of postsInSlackThread(slack, threadTs)) {
      const blocks = Array.isArray(request.decoded.blocks) ? request.decoded.blocks : [];
      for (const block of blocks as {
        type?: string;
        elements?: { action_id?: string; value?: string }[];
      }[]) {
        const button =
          block.type === 'actions' ? block.elements?.find((e) => e.action_id === actionId) : undefined;
        const messageTs = posted.get(request);
        if (button === undefined || messageTs === undefined) continue;
        return {
          actionId,
          value: String(button.value),
          channel: String(request.params.channel),
          messageTs,
          threadTs,
        };
      }
    }
    return undefined;
  };
}

/** The owner clicks a button of a message of the bot on Slack. Resolves once the daemon has taken the click. */
async function clickOnSlack(slack: FakeSlack, button: SlackButton): Promise<void> {
  const envelope = slack.sendEnvelope('interactive', blockActions({ ...button, user: SLACK.owner }));
  assert.ok((await slack.waitForAck(envelope, WITHIN_MS)) !== undefined, 'the daemon took the click');
}

/**
 * An agent for both chat services: a message that names a long job starts a step that ends only
 * when the bridge interrupts it, one that names the notes asks for permission to write them,
 * and every other message is answered with its own words.
 */
function agent(home: string): Parameters<FakeDriver['script']>[0] {
  const notes = join(home, 'work', 'scratch', 'notes.txt');
  return eachSend(async (session, message) => {
    if (message.text.includes('long job')) return interruptedTurn(session);
    if (message.text.includes('notes')) {
      await approvalTurn(session, permissionRequest({ paths: [notes], detail: `${notes}\n+hello` }));
      return;
    }
    return answerTurn(session, `answered: ${message.text}`);
  });
}

// ----------------------------------------------------------------------------- both come up

describe('startApp on a machine of both chat services', LIMIT, () => {
  /** Which chat service takes events first, by what keeps the start of the other waiting. */
  const ORDERS = [
    {
      first: 'slack',
      bot: SLACK_BOT,
      hold: (m: Machine) => m.discord.hold(ROUTES.currentUser),
      meanwhile: 'starting {slack: connected, discord: starting}',
      log: ['slack connection changed', 'the bridge is ready', 'discord connection changed'],
    },
    {
      first: 'discord',
      bot: DISCORD_BOT,
      hold: (m: Machine) => m.slack.hold('auth.test'),
      meanwhile: 'starting {slack: starting, discord: connected}',
      log: ['discord connection changed', 'the bridge is ready', 'slack connection changed'],
    },
  ] as const;

  for (const order of ORDERS) {
    it(`is ready when the first chat service takes events, here ${order.first}, with the bot of that one; its health file says of each what it says, and that the daemon is connected only once both are; stopped, it says that both stop, closes both connections and removes the file`, async () => {
      const m = await machine();
      const release = order.hold(m);
      const app = await m.start();

      assert.deepEqual(await app.ready, order.bot);
      assert.deepEqual(lines(m.written), ['starting {slack: starting, discord: starting}', order.meanwhile]);
      assert.equal(
        readHealth(healthFile(m.stateDir))?.state,
        'starting',
        'a deploy that waits goes on waiting',
      );

      release();
      assert.equal(
        await m.says('connected {slack: connected, discord: connected}'),
        true,
        lines(m.written).join('\n'),
      );
      assert.deepEqual(lines(m.written), [
        'starting {slack: starting, discord: starting}',
        order.meanwhile,
        'connected {slack: connected, discord: connected}',
      ]);
      // A record is the five members of every record, and behind them what is said of each chat service.
      for (const record of m.written) {
        assert.deepEqual(Object.keys(record), [
          'pid',
          'version',
          'startedAt',
          'state',
          'updatedAt',
          'services',
        ]);
        assert.deepEqual([record.pid, record.version], [process.pid, VERSION]);
      }
      assert.equal(readFileSync(healthFile(m.stateDir), 'utf8'), `${JSON.stringify(m.written.at(-1))}\n`);
      assert.deepEqual(readHealth(healthFile(m.stateDir)), m.written.at(-1));
      assert.deepEqual([m.slack.openConnections().length, m.discord.openConnections().length], [1, 1]);
      assert.equal(await soon(app.ended), 'pending', 'nothing has ended');
      // The start is the one that was through first, whatever came later.
      assert.deepEqual(await app.ready, order.bot);

      app.report(
        'an error nothing caught',
        new Error(`it quotes ${SLACK_TOKEN}, ${APP_TOKEN}, ${DISCORD_TOKEN} and ${CREDENTIAL}`),
      );
      const stopping = app.stop();
      assert.equal(app.stop(), stopping);
      assert.equal(await stopping, 0);

      assert.equal(await m.slack.waitForNoConnections(), true);
      assert.equal(await m.discord.waitForNoConnections(), true);
      assert.equal(line(m.written.at(-1)), 'stopping {slack: stopping, discord: stopping}');
      assert.equal(m.written.length, 4);
      assert.equal(
        readHealth(healthFile(m.stateDir)),
        undefined,
        'a daemon that stopped in order leaves no file',
      );
      // The log names each chat service in the line of its connection, says once that the bridge
      // is ready, and holds no secret of either.
      assert.deepEqual(saidInLog(m.stateDir), [
        [order.log[0], { state: 'connected' }],
        [order.log[1], { version: VERSION }],
        [order.log[2], { state: 'connected' }],
        [
          'an error nothing caught',
          { error: 'Error', message: 'it quotes [redacted], [redacted], [redacted] and [redacted]' },
        ],
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ]);
      const text = readFileSync(join(m.stateDir, 'logs', 'bridge.log'), 'utf8');
      for (const secret of [SLACK_TOKEN, APP_TOKEN, DISCORD_TOKEN, CREDENTIAL]) {
        assert.equal(text.includes(secret), false);
      }
    });
  }

  it('tells the owner on each chat service that the bridge is up where it knows a place for that: in the machine channel of the one that names it, and nowhere on the one that has not heard from its owner', async () => {
    const m = await machine();
    const app = await m.start();
    await app.ready;
    assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);

    const told = await m.discord.until(
      () => (saidOnDiscord(m.discord, DISCORD.channel).length > 0 ? true : undefined),
      WITHIN_MS,
    );
    assert.equal(told, true, 'the owner was not told in the machine channel');
    assert.deepEqual(saidOnDiscord(m.discord, DISCORD.channel), [upNoticeOnDiscord()]);
    await m.slack.barrier();
    assert.deepEqual(m.slack.calls('chat.postMessage'), [], 'nothing was said where no owner was heard');
    assert.equal(await app.stop(), 0);
  });

  it('hands the events of each chat service to the bridge of that one: a task of each is answered in its own thread, by an agent that is told how that chat service shows its text, and nothing of one is said in the other', async () => {
    const m = await machine();
    m.driver.script(agent(m.home));
    const app = await m.start();
    await app.ready;
    assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);

    const onSlack = await ownerOnSlack(m.slack, 'scratch: a question asked on one, owl-7101');
    const onDiscord = m.discord.owner.post(
      DISCORD.channel,
      'scratch: a question asked on the other, heron-7102',
    );

    const slackAnswer = await eventually(() => answersOnSlack(m.slack, onSlack)[0], 'the answer on one');
    const discordAnswered = await m.discord.until(
      () => saidOnDiscord(m.discord, onDiscord.id).find((text) => text.startsWith('answered: ')),
      WITHIN_MS,
    );
    assert.match(slackAnswer, /^answered: .*owl-7101/);
    assert.match(discordAnswered ?? '', /^answered: .*heron-7102/);

    // Each agent was told the rule of the chat service its task came from.
    const told = (word: string): string =>
      m.driver.sessions.find((session) => session.sends.some((sent) => sent.text.includes(word)))?.spec
        .instructions ?? '';
    assert.ok(told('owl-7101').includes(`\n- ${slackProfile.formattingRule}\n`), 'the rule of one');
    assert.ok(told('heron-7102').includes(`\n- ${discordProfile.formattingRule}\n`), 'the rule of the other');
    assert.equal(m.driver.sessions.length, 2);

    // Nothing of one task stands in the other chat service.
    await m.slack.barrier();
    await m.discord.barrier();
    const everythingOnSlack = JSON.stringify(m.slack.requests.map((request) => request.params));
    const everythingOnDiscord = m.discord.transcript();
    assert.equal(everythingOnSlack.includes('heron-7102'), false);
    assert.equal(everythingOnSlack.includes(DISCORD.channel), false);
    assert.equal(everythingOnDiscord.includes('owl-7101'), false);
    assert.equal(everythingOnDiscord.includes(SLACK.dm), false);
    assert.deepEqual(
      [...new Set(m.slack.calls('chat.postMessage').map((request) => request.params.channel))],
      [SLACK.dm],
    );
    assert.equal(await app.stop(), 0);
    m.driver.assertClean();
  });

  it('says of each chat service why it is not connected, beside what it says of that one, and no reason beside what the two come to: one that waits for session starts while the other is up, and a connection that drops and is made again', async () => {
    const m = await machine();
    // Few session starts are left once: the client waits for the limit to reset, and a second more.
    m.discord.script(ROUTES.gatewayBot, async (_request, next) => {
      const own = await next();
      const body = own.json as { session_start_limit: Record<string, number> };
      const limit = { ...body.session_start_limit, remaining: 50, reset_after: 300 };
      return { ...own, json: { ...body, session_start_limit: limit } };
    });
    const release = m.discord.hold(ROUTES.currentUser);
    const app = await m.start();
    await app.ready;
    release();
    assert.equal(
      await m.says('connected {slack: connected, discord: connected}'),
      true,
      lines(m.written).join('\n'),
    );

    assert.deepEqual(lines(m.written), [
      'starting {slack: starting, discord: starting}',
      'starting {slack: connected, discord: starting}',
      'starting {slack: connected, discord: starting (session_starts)}',
      // The time it named has come, and the client identifies.
      'starting {slack: connected, discord: starting}',
      'connected {slack: connected, discord: connected}',
    ]);
    const waiting = m.written[2]?.services?.discord?.why;
    assert.ok(waiting?.kind === 'session_starts' && !Number.isNaN(Date.parse(waiting.until)));

    // One connection drops: nothing has failed, and nothing is set aside.
    m.discord.cutConnection();
    assert.equal(await m.says('disconnected {slack: connected, discord: disconnected}'), true);
    assert.equal(
      await m.says('connected {slack: connected, discord: connected}'),
      true,
      lines(m.written).join('\n'),
    );
    assert.deepEqual(lines(m.written).slice(5), [
      'disconnected {slack: connected, discord: disconnected}',
      'connected {slack: connected, discord: connected}',
    ]);
    m.slack.terminateConnection();
    assert.equal(await m.says('disconnected {slack: disconnected, discord: connected}'), true);
    assert.equal(await soon(app.ended), 'pending');
    assert.deepEqual(
      logOf(m.stateDir).filter((entry) => /could not start|ended for good/.test(entry.msg)),
      [],
      'no chat service failed, and none is set aside',
    );
    assert.equal(await app.stop(), 0);
    assert.equal(line(m.written.at(-1)), 'stopping {slack: stopping, discord: stopping}');
  });
});

// ----------------------------------------------------------------------------- one cannot start

describe('startApp on a machine of both chat services, when one of them cannot start', LIMIT, () => {
  /** What makes the start of one chat service fail while the other comes up. */
  type Row = {
    what: string;
    options?: MachineOptions;
    arrange?: (m: Machine) => void;
    /** The chat service that cannot start, and what the health file says of it then. */
    failed: 'slack' | 'discord';
    said: string;
    /** What the line of the log about it holds as the message of the error. */
    message: RegExp;
    /** The name of the error in that line; `Error` unless given. */
    error?: string;
    /** How many session starts the start that fails spends; none unless given. */
    sessionStarts?: number;
  };

  const ROWS: readonly Row[] = [
    {
      what: 'a token that one chat service no longer takes',
      arrange: (m) => {
        m.discord.botToken = 'the token that was made when the one of this machine was reset';
      },
      failed: 'discord',
      said: 'failed (refused: token_refused)',
      message: TOKEN_REFUSED,
    },
    {
      what: 'a switch for the content of messages that is off',
      arrange: (m) => {
        m.discord.world.privilegedIntents = 0;
      },
      failed: 'discord',
      said: 'failed (refused: message_content_off)',
      message: /^the application may not read what a message holds: /,
    },
    {
      what: 'a configuration that names another application than the token belongs to',
      options: { discordSection: { applicationId: DISCORD.otherApplication } },
      failed: 'discord',
      said: 'failed (refused: other_application)',
      message: /^the Discord bot token belongs to another application than the configuration names$/,
    },
    {
      what: 'a machine channel that is no text channel',
      options: { discordSection: { channelId: DISCORD.forum } },
      failed: 'discord',
      said: 'failed (refused: no_machine_channel)',
      message: /^the machine's channel is not a text channel of the configured server that the bot can see: /,
    },
    {
      // What no question of the start shows: the gateway closes the first session for good.
      what: 'an intent the gateway does not allow although the application shows its switch on',
      arrange: (m) => m.discord.nextIdentify({ close: 4014 }),
      failed: 'discord',
      said: 'failed (ended: intents_not_allowed)',
      message: /^Discord does not allow an intent the bot asks for: .* \(close code 4014\): /,
      sessionStarts: 1,
    },
    {
      what: 'tokens of another workspace than the configuration names',
      options: { slackTeam: OTHER_WORKSPACE },
      failed: 'slack',
      // The connection of that chat service has no word for it: the reason is in the log alone.
      said: 'failed',
      message: new RegExp(`^${OTHER_WORKSPACE_SAID}$`),
    },
    {
      what: 'a bot token that Slack refuses',
      arrange: (m) => m.slack.handle('auth.test', () => slackAnswers.error('invalid_auth')),
      failed: 'slack',
      said: 'failed',
      message: /^An API error occurred: invalid_auth$/,
      error: 'WebAPIPlatformError',
    },
    {
      what: 'an app-level token that Slack refuses when the connection is opened',
      arrange: (m) => m.slack.handle('apps.connections.open', () => slackAnswers.error('invalid_auth')),
      failed: 'slack',
      said: 'failed',
      message: /^An API error occurred: invalid_auth$/,
      error: 'WebAPIPlatformError',
    },
  ];

  for (const row of ROWS) {
    const other = row.failed === 'slack' ? 'discord' : 'slack';
    it(`goes on with the other chat service, with ${row.what}: the one that cannot start is set aside, the log holds why in a line that says that the bridge goes on without it, the health file says that it failed and that the other is connected, nobody is told to stop the bridge, and a stop leaves no file`, async () => {
      const m = await machine(row.options);
      row.arrange?.(m);
      // The one that comes up is kept waiting until the other has failed: the records follow in one order.
      const release = other === 'slack' ? m.slack.hold('auth.test') : m.discord.hold(ROUTES.currentUser);
      const app = await m.start();
      const of = (slack: string, discord: string): string => `{slack: ${slack}, discord: ${discord}}`;
      const saidOfBoth = (theOther: string): string =>
        row.failed === 'slack' ? of(row.said, theOther) : of(theOther, row.said);

      assert.equal(await m.says(`starting ${saidOfBoth('starting')}`), true, lines(m.written).join('\n'));
      assert.equal(await soon(app.ready), 'pending', 'the bridge goes on starting');
      release();

      assert.deepEqual(await app.ready, other === 'slack' ? SLACK_BOT : DISCORD_BOT);
      assert.equal(
        await m.says(`disconnected ${saidOfBoth('connected')}`),
        true,
        lines(m.written).join('\n'),
      );
      assert.deepEqual(lines(m.written), [
        'starting {slack: starting, discord: starting}',
        `starting ${saidOfBoth('starting')}`,
        `disconnected ${saidOfBoth('connected')}`,
      ]);
      assert.equal(await soon(app.ended), 'pending', 'the bridge goes on');

      // The log: why the one could not start, and then the start of the bridge with the other.
      const log = saidInLog(m.stateDir);
      const [reason] = log.filter(
        ([msg]) => msg === `${row.failed} could not start; the bridge goes on without it`,
      );
      assert.ok(reason !== undefined, JSON.stringify(log));
      assert.equal(reason[1]?.error, row.error ?? 'Error');
      assert.match(String(reason[1]?.message), row.message);
      assert.deepEqual(
        log.filter(([msg]) => /^the bridge/.test(msg)),
        [['the bridge is ready', { version: VERSION }]],
      );
      assert.equal(
        logOf(m.stateDir).find((entry) => entry.msg === reason[0])?.level,
        'error',
        'a person has to repair it',
      );

      // Its connection is closed while the bridge runs, and nothing was said with its tokens.
      const [closed, quiet] =
        row.failed === 'slack'
          ? [await m.slack.waitForNoConnections(), m.slack.calls('chat.postMessage').length === 0]
          : [await m.discord.waitForNoConnections(), m.discord.calls(ROUTES.createMessage).length === 0];
      assert.equal(closed, true, 'its connection is closed');
      assert.equal(quiet, true, 'nothing was said with its tokens');
      assert.equal(
        m.discord.identifies.length,
        row.failed === 'discord' ? (row.sessionStarts ?? 0) : 1,
        'session starts spent',
      );
      assert.equal((other === 'slack' ? m.slack : m.discord).openConnections().length, 1);

      assert.equal(await app.stop(), 0);
      assert.equal(
        line(m.written.at(-1)),
        `stopping ${row.failed === 'slack' ? of(row.said, 'stopping') : of('stopping', row.said)}`,
      );
      assert.equal(
        readHealth(healthFile(m.stateDir)),
        undefined,
        'the bridge did not fail: it stopped in order',
      );
    });
  }

  it('obeys the owner on the chat service that came up, while the other is set aside', async () => {
    const m = await machine();
    m.driver.script(agent(m.home));
    m.discord.botToken = 'the token that was made when the one of this machine was reset';
    const app = await m.start();
    await app.ready;
    assert.equal(
      await m.says('disconnected {slack: connected, discord: failed (refused: token_refused)}'),
      true,
    );

    const task = await ownerOnSlack(m.slack, 'scratch: still here, wren-7201');
    const answer = await eventually(() => answersOnSlack(m.slack, task)[0], 'the answer');
    assert.match(answer, /^answered: .*wren-7201/);
    assert.equal(await app.stop(), 0);
    m.driver.assertClean();
  });
});

// ----------------------------------------------------------------------------- a secrets file that cannot be used

describe('startApp on a machine of both chat services, when a secrets file cannot be used', LIMIT, () => {
  type Row = {
    what: string;
    options: MachineOptions;
    failed: 'slack' | 'discord';
    /** What the line of the log holds as the message of the error: the file, and never a value. */
    message: RegExp;
    /** Whether the file could be read all the same: what it holds is then struck out of the log. */
    read: boolean;
  };

  const ROWS: readonly Row[] = [
    {
      what: 'no file of one chat service',
      options: { discordEnv: null },
      failed: 'discord',
      message: /^cannot open secrets file .*\/discord\.env: ENOENT$/,
      read: false,
    },
    {
      what: 'a file of one that others can read',
      options: { discordMode: 0o644 },
      failed: 'discord',
      message: /^secrets file .*\/discord\.env has mode 0644; only its owner may access it\. Run: chmod 600 /,
      read: false,
    },
    {
      what: 'a file of one that sets its token under another name',
      options: { discordEnv: `BOT_TOKEN=${DISCORD_TOKEN}\n` },
      failed: 'discord',
      message: /\/discord\.env does not set DISCORD_BOT_TOKEN$/,
      read: true,
    },
    {
      what: 'no file of the other chat service',
      options: { slackEnv: null },
      failed: 'slack',
      message: /^cannot open secrets file .*\/slack\.env: ENOENT$/,
      read: false,
    },
    {
      what: 'a file of the other that holds one of its two tokens',
      options: { slackEnv: `SLACK_BOT_TOKEN=${SLACK_TOKEN}\n` },
      failed: 'slack',
      message: /\/slack\.env does not set SLACK_APP_TOKEN$/,
      read: true,
    },
    {
      what: 'a line of the other that is no line of a secrets file',
      options: { slackEnv: `SLACK_BOT_TOKEN=${SLACK_TOKEN}\na token alone\n` },
      failed: 'slack',
      message: /\/slack\.env line 2: expected KEY=VALUE$/,
      read: false,
    },
  ];

  for (const row of ROWS) {
    it(`starts with the other chat service, with ${row.what}: the health file says from its first record on that the one failed and why, in a word and a fixed sentence, the log holds the error that names the file, and the chat service of that file is asked nothing`, async () => {
      const m = await machine(row.options);
      const app = await m.start();
      const failed = 'failed (refused: secrets_unusable)';
      const of = (theOther: string): string =>
        row.failed === 'slack'
          ? `{slack: ${failed}, discord: ${theOther}}`
          : `{slack: ${theOther}, discord: ${failed}}`;

      assert.deepEqual(await app.ready, row.failed === 'slack' ? DISCORD_BOT : SLACK_BOT);
      assert.equal(await m.says(`disconnected ${of('connected')}`), true, lines(m.written).join('\n'));
      assert.deepEqual(lines(m.written), [`starting ${of('starting')}`, `disconnected ${of('connected')}`]);
      assert.deepEqual(m.written[0]?.services?.[row.failed], {
        state: 'failed',
        why: {
          kind: 'refused',
          reason: 'secrets_unusable',
          sentence:
            'the secrets file of the chat service cannot be used: repair the file the log of the bridge names, and start the bridge again',
        },
      });
      assert.equal(await soon(app.ended), 'pending');

      // The first line of the log is the error of the file, by the name of its chat service.
      const [first] = logOf(m.stateDir);
      assert.equal(first?.level, 'error');
      assert.equal(first?.msg, `${row.failed} could not start; the bridge goes on without it`);
      assert.equal(first?.fields?.error, 'Error');
      assert.match(String(first?.fields?.message), row.message);
      const text = readFileSync(join(m.stateDir, 'logs', 'bridge.log'), 'utf8');
      for (const secret of [SLACK_TOKEN, APP_TOKEN, DISCORD_TOKEN])
        assert.equal(text.includes(secret), false);

      await m.slack.barrier();
      await m.discord.barrier();
      const asked = row.failed === 'slack' ? m.slack.requests.length : m.discord.requests.length;
      assert.equal(asked, 0, 'the chat service of that file was asked nothing');

      // The log is told the secrets of every file that could be read, also of one that cannot be
      // used: what such a file holds is struck out of every line. A file that could not be read
      // told nobody what it holds.
      const [ofFailed, ofOther] =
        row.failed === 'slack' ? [SLACK_TOKEN, DISCORD_TOKEN] : [DISCORD_TOKEN, SLACK_TOKEN];
      app.report('an error nothing caught', new Error(`it quotes ${ofFailed} and ${ofOther}`));
      assert.equal(await app.stop(), 0);
      const reported = logOf(m.stateDir).find((entry) => entry.msg === 'an error nothing caught');
      assert.equal(
        reported?.fields?.message,
        `it quotes ${row.read ? '[redacted]' : ofFailed} and [redacted]`,
      );
      assert.equal(line(m.written.at(-1)), `stopping ${of('stopping')}`, 'the one that failed does not stop');
      assert.equal(readHealth(healthFile(m.stateDir)), undefined, 'the bridge stopped in order');
    });
  }

  it('says the word and the sentence of such a file as the two it exports, which hold no name of a file and no value', () => {
    assert.deepEqual(SECRETS_UNUSABLE, {
      reason: 'secrets_unusable',
      sentence:
        'the secrets file of the chat service cannot be used: repair the file the log of the bridge names, and start the bridge again',
    });
    assert.match(SECRETS_UNUSABLE.reason, /^[a-z][a-z_]*$/);
    assert.match(SECRETS_UNUSABLE.sentence, /^[^\n]+: [^\n]+$/, 'what is wrong, and what to do');
    assert.ok(Object.isFrozen(SECRETS_UNUSABLE));
  });

  it('does not start, and writes nothing, when no chat service has a secrets file it can use, or agent.env cannot be used: it says which file it is, the one of the first chat service where both are unusable', async () => {
    const unusable: readonly (readonly [what: string, options: MachineOptions, says: RegExp])[] = [
      [
        'no secrets file of either',
        { slackEnv: null, discordEnv: null },
        /^cannot open secrets file .*\/slack\.env: ENOENT$/,
      ],
      [
        'one file that lacks a token, and none of the other',
        { slackEnv: `SLACK_BOT_TOKEN=${SLACK_TOKEN}\n`, discordEnv: null },
        /\/slack\.env does not set SLACK_APP_TOKEN$/,
      ],
      [
        'no file of one, and a file of the other that others can read',
        { slackEnv: null, discordMode: 0o644 },
        /^cannot open secrets file .*\/slack\.env: ENOENT$/,
      ],
      [
        'an agent.env that is no secrets file',
        { agentEnv: 'neither a key nor a value\n' },
        /\/agent\.env line 1: expected KEY=VALUE$/,
      ],
      [
        'no agent.env, and no secrets file of one chat service',
        { agentEnv: null, discordEnv: null },
        /^cannot open secrets file .*\/agent\.env: ENOENT$/,
      ],
    ];
    for (const [what, options, says] of unusable) {
      const m = await machine(options);
      await assert.rejects(m.start(), (error: unknown) => {
        assert.ok(error instanceof Error, what);
        assert.match(error.message, says, what);
        for (const secret of [SLACK_TOKEN, APP_TOKEN, DISCORD_TOKEN]) {
          assert.equal(error.message.includes(secret), false, `${what}: the error holds a token`);
        }
        return true;
      });
      assert.equal(existsSync(m.stateDir), false, `${what}: no state directory, no health file and no log`);
      assert.deepEqual(m.written, [], what);
      await m.slack.barrier();
      await m.discord.barrier();
      assert.deepEqual(
        [m.slack.requests.length, m.discord.requests.length],
        [0, 0],
        `${what}: nobody is asked`,
      );
    }
  });

  it('says that the start failed, and no reason beside that, when the bridge cannot be put together: what the file says of a chat service whose secrets file cannot be used stays with that one', async () => {
    for (const [options, of] of [
      [{}, ['starting', 'failed']],
      [{ discordEnv: null }, ['failed (refused: secrets_unusable)', 'failed (refused: secrets_unusable)']],
    ] as const) {
      const m = await machine(options);
      // A state file the bridge cannot start from: the start fails after the health file was written.
      mkdirSync(m.stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(m.stateDir, 'state.json'), '{');

      await assert.rejects(
        m.start(),
        (error: unknown) => error instanceof Error && error.name === 'StateFileError',
      );

      assert.deepEqual(lines(m.written), [
        `starting {slack: starting, discord: ${of[0]}}`,
        `failed {slack: failed, discord: ${of[1]}}`,
      ]);
      assert.equal(m.written.at(-1)?.why, undefined);
      assert.equal(
        logOf(m.stateDir).at(-1)?.msg,
        'the bridge could not start',
        'the log says why, as on a machine of one',
      );
      await m.slack.barrier();
      await m.discord.barrier();
      assert.deepEqual([m.slack.requests.length, m.discord.requests.length], [0, 0], 'nobody is asked');
    }
  });
});

// ----------------------------------------------------------------------------- one ends for good

describe(
  'startApp on a machine of both chat services, when the connection of one ends for good',
  LIMIT,
  () => {
    it('sets that chat service aside and goes on with the other: the health file says that the one failed and why and that the other is connected, the log holds the sentence of the end, nobody is told to stop the bridge, the task of the one that ended is stopped as a stop stops it, and the task of the other waits for its owner as before, is approved and goes on', async () => {
      const m = await machine();
      m.driver.script(agent(m.home));
      const buttonOnSlack = slackButtons(m.slack);
      const app = await m.start();
      await app.ready;
      assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);

      // One task waits for its owner on one chat service, and one runs on the other.
      const waiting = await ownerOnSlack(m.slack, 'scratch: write the notes, finch-7301');
      const approve = await eventually(
        () => buttonOnSlack(waiting, ACTIONS.approve),
        'the card of the request',
      );
      const running = m.discord.owner.post(DISCORD.channel, 'scratch: run the long job, crane-7302');
      const [ofSlack, ofDiscord] = await eventually(() => {
        const one = m.driver.sessions.find((s) => s.sends.some((sent) => sent.text.includes('finch-7301')));
        const other = m.driver.sessions.find((s) => s.sends.some((sent) => sent.text.includes('crane-7302')));
        return one !== undefined && other?.turnRunning === true ? ([one, other] as const) : undefined;
      }, 'both tasks to be at work');
      await m.discord.until(
        () => (saidOnDiscord(m.discord, running.id).length > 0 ? true : undefined),
        WITHIN_MS,
      );
      const before = m.written.length;
      await m.slack.barrier();
      const saidOnSlackBefore = m.slack.requests.length;

      // As after a reset of the token: the gateway closes for good.
      m.discord.botToken = 'the token that was made when the one of this machine was reset';
      m.discord.closeConnection(4004);

      assert.equal(
        await m.says('disconnected {slack: connected, discord: failed (ended: token_refused)}'),
        true,
        lines(m.written).join('\n'),
      );
      assert.deepEqual(lines(m.written).slice(before), [
        'disconnected {slack: connected, discord: disconnected}',
        'disconnected {slack: connected, discord: failed (ended: token_refused)}',
      ]);
      assert.equal(await soon(app.ended), 'pending', 'nobody is told to stop the bridge');
      assert.equal(await m.discord.waitForNoConnections(), true, 'the connection that ended is closed');
      assert.equal(m.slack.openConnections().length, 1, 'the other stays');
      const log = saidInLog(m.stateDir);
      assert.deepEqual(log.slice(-2), [
        ['discord connection changed', { state: 'disconnected' }],
        ['discord connection ended for good', { reason: TOKEN_ENDED.reason, message: TOKEN_ENDED.sentence }],
      ]);
      assert.equal(
        logOf(m.stateDir).some((entry) => /^the bridge (could not start|is stopping)/.test(entry.msg)),
        false,
      );

      // The task of the chat service that ended is stopped: its agent is interrupted and closed.
      await eventually(() => (ofDiscord.closed ? true : undefined), 'the agent of that task to be closed');
      assert.deepEqual(ofDiscord.calls.map((call) => call.method).slice(-2), ['interrupt', 'close']);
      // The task of the other is as it was: it waits, and nothing was said to it or of it.
      assert.deepEqual(
        ofSlack.calls
          .map((call) => call.method)
          .filter((method) => method === 'interrupt' || method === 'close'),
        [],
      );
      assert.equal(ofSlack.decisions.length, 1);
      assert.equal(ofSlack.closed, false);
      await m.slack.barrier();
      assert.equal(m.slack.requests.length, saidOnSlackBefore, 'the other chat service heard nothing of it');

      // Its owner approves, and the turn goes on and answers in its thread.
      await clickOnSlack(m.slack, approve);
      const answer = await eventually(() => answersOnSlack(m.slack, waiting)[0], 'the answer');
      assert.equal(answer, 'Done: Write notes.txt');
      assert.equal(
        JSON.stringify(m.slack.requests.map((request) => request.params)).includes('crane-7302'),
        false,
      );

      assert.equal(await app.stop(), 0);
      assert.equal(
        line(m.written.at(-1)),
        'stopping {slack: stopping, discord: failed (ended: token_refused)}',
      );
      assert.equal(
        readHealth(healthFile(m.stateDir)),
        undefined,
        'the bridge did not fail: it stopped in order',
      );
      m.driver.assertClean();
    });
  },
);

// ----------------------------------------------------------------------------- no chat service is left

describe('startApp on a machine of both chat services, when no chat service is left', LIMIT, () => {
  /** A machine on which neither chat service can start: tokens of another workspace, and a token that is refused. */
  const neither = async (): Promise<Machine> => {
    const m = await machine({ slackTeam: OTHER_WORKSPACE });
    m.discord.botToken = 'the token that was made when the one of this machine was reset';
    return m;
  };

  it('has failed when neither could start: the start rejects with the error of the one that failed last, the log says of the first that the bridge goes on without it and of the last that the bridge could not start, and the health file says that both failed, with the reason of the last beside that; stopped then, it leaves the file as it is', async () => {
    const m = await neither();
    // The start of one is kept waiting until the other has failed.
    const release = m.discord.hold(ROUTES.currentUser);
    const app = await m.start();
    assert.equal(
      await m.says('starting {slack: failed, discord: starting}'),
      true,
      lines(m.written).join('\n'),
    );
    release();

    await assert.rejects(app.ready, TOKEN_REFUSED_ERROR);
    assert.deepEqual(lines(m.written), [
      'starting {slack: starting, discord: starting}',
      'starting {slack: failed, discord: starting}',
      'failed (refused: token_refused) {slack: failed, discord: failed (refused: token_refused)}',
    ]);
    assert.deepEqual(m.written.at(-1)?.why, m.written.at(-1)?.services?.discord?.why);
    assert.deepEqual(
      saidInLog(m.stateDir).map(([msg, fields]) => [msg, TOKEN_REFUSED.test(String(fields?.message))]),
      [
        ['slack connection changed', false],
        ['slack could not start; the bridge goes on without it', false],
        ['the bridge could not start', true],
      ],
    );
    // Whoever runs the bridge hears of it through the start that failed, and through nothing else.
    assert.equal(await soon(app.ended), 'pending');

    assert.equal(await app.stop(), 0);
    assert.equal(m.written.length, 3, 'the stop writes nothing over it');
    assert.equal(readHealth(healthFile(m.stateDir))?.state, 'failed', 'the file stays');
    assert.equal(m.discord.identifies.length, 0, 'no session start was spent');
  });

  it('names no reason beside what the two come to where the one that failed last gave none: its error is in the log', async () => {
    const m = await neither();
    const release = m.slack.hold('auth.test');
    const app = await m.start();
    assert.equal(await m.says('starting {slack: starting, discord: failed (refused: token_refused)}'), true);
    release();
    assert.equal(await m.says('failed {slack: failed, discord: failed (refused: token_refused)}'), true);
    // Nobody has asked the start what became of it: its failure is no error that nothing caught.
    await new Promise((resolve) => setImmediate(resolve));

    await assert.rejects(app.ready, new RegExp(OTHER_WORKSPACE_SAID));
    assert.deepEqual(lines(m.written), [
      'starting {slack: starting, discord: starting}',
      'starting {slack: starting, discord: failed (refused: token_refused)}',
      'failed {slack: failed, discord: failed (refused: token_refused)}',
    ]);
    const log = saidInLog(m.stateDir);
    assert.deepEqual(
      log.map(([msg]) => msg),
      [
        'discord could not start; the bridge goes on without it',
        'slack connection changed',
        'the bridge could not start',
      ],
    );
    assert.deepEqual(log.at(-1)?.[1], { error: 'Error', message: OTHER_WORKSPACE_SAID });
    assert.equal(await app.stop(), 0);
    assert.equal(readHealth(healthFile(m.stateDir))?.state, 'failed');
  });

  it('has failed when the one chat service whose secrets file can be used cannot start: the start rejects, the log says that the bridge could not start, and the health file says that both failed and why each did', async () => {
    const m = await machine({ discordEnv: null, slackTeam: OTHER_WORKSPACE });
    const app = await m.start();

    await assert.rejects(app.ready, new RegExp(OTHER_WORKSPACE_SAID));
    assert.deepEqual(lines(m.written), [
      'starting {slack: starting, discord: failed (refused: secrets_unusable)}',
      'failed {slack: failed, discord: failed (refused: secrets_unusable)}',
    ]);
    assert.deepEqual(
      saidInLog(m.stateDir).map(([msg]) => msg),
      [
        'discord could not start; the bridge goes on without it',
        'slack connection changed',
        'the bridge could not start',
      ],
    );
    assert.equal(await soon(app.ended), 'pending');
    assert.equal(await app.stop(), 0);
    assert.equal(m.written.length, 2, 'the stop writes nothing over it');
    assert.equal(readHealth(healthFile(m.stateDir))?.state, 'failed', 'the file stays');
  });

  it('has failed when the one that was left ends for good: whoever runs the bridge is handed the sentence of that end, the log holds it, and the health file says that both failed and why the last one did; stopped then, it leaves the file as it is', async () => {
    const m = await machine({ slackTeam: OTHER_WORKSPACE });
    const app = await m.start();
    assert.deepEqual(await app.ready, DISCORD_BOT);
    assert.equal(
      await m.says('disconnected {slack: failed, discord: connected}'),
      true,
      lines(m.written).join('\n'),
    );
    assert.equal(await soon(app.ended), 'pending', 'one chat service is left');
    const before = m.written.length;

    m.discord.closeConnection(4004);

    assert.deepEqual(await soon(app.ended, WITHIN_MS), TOKEN_ENDED);
    assert.deepEqual(lines(m.written).slice(before), [
      'disconnected {slack: failed, discord: disconnected}',
      'failed (ended: token_refused) {slack: failed, discord: failed (ended: token_refused)}',
    ]);
    assert.deepEqual(saidInLog(m.stateDir).at(-1), [
      'discord connection ended for good',
      { reason: TOKEN_ENDED.reason, message: TOKEN_ENDED.sentence },
    ]);
    // The start was through: it is not undone by what came later.
    assert.deepEqual(await app.ready, DISCORD_BOT);

    assert.equal(await app.stop(), 0);
    assert.equal(m.written.length, before + 2, 'the stop writes nothing over it');
    assert.deepEqual(readHealth(healthFile(m.stateDir))?.why, { kind: 'ended', reason: 'token_refused' });
    assert.deepEqual(
      saidInLog(m.stateDir)
        .slice(-2)
        .map(([msg]) => msg),
      ['the bridge is stopping', 'the bridge has stopped'],
    );
  });

  it('has failed when the last one cannot start after the bridge took events with one that ended meanwhile: the start of the bridge stands, whoever runs it is handed one fixed sentence that points to the log, the log says that no chat service is left and why that one could not start, and the health file says that both failed', async () => {
    const m = await machine({ slackTeam: OTHER_WORKSPACE });
    // The start of one is kept waiting while the other comes up and ends for good.
    const release = m.slack.hold('auth.test');
    const app = await m.start();
    assert.deepEqual(await app.ready, DISCORD_BOT);
    assert.equal(await m.says('starting {slack: starting, discord: connected}'), true);
    m.discord.closeConnection(4004);
    assert.equal(
      await m.says('starting {slack: starting, discord: failed (ended: token_refused)}'),
      true,
      lines(m.written).join('\n'),
    );
    assert.equal(await soon(app.ended), 'pending', 'one chat service is still starting');

    release();

    assert.deepEqual(await soon(app.ended, WITHIN_MS), {
      reason: 'start_failed',
      sentence:
        'the last chat service of this machine could not start: the log of the bridge has the reason; repair it and start the bridge again',
    });
    assert.deepEqual(await soon(app.ended), NO_CHAT_SERVICE_LEFT);
    assert.match(NO_CHAT_SERVICE_LEFT.sentence, /^[^\n]+: [^\n]+$/);
    assert.equal(line(m.written.at(-1)), 'failed {slack: failed, discord: failed (ended: token_refused)}');
    assert.deepEqual(saidInLog(m.stateDir).slice(-3), [
      ['discord connection ended for good', { reason: TOKEN_ENDED.reason, message: TOKEN_ENDED.sentence }],
      ['slack connection changed', { state: 'connected' }],
      ['slack could not start; no chat service is left', { error: 'Error', message: OTHER_WORKSPACE_SAID }],
    ]);
    assert.equal(logOf(m.stateDir).at(-1)?.level, 'error');
    assert.deepEqual(await app.ready, DISCORD_BOT, 'the start was through');

    assert.equal(await app.stop(), 0);
    assert.equal(line(m.written.at(-1)), 'failed {slack: failed, discord: failed (ended: token_refused)}');
    assert.equal(readHealth(healthFile(m.stateDir))?.state, 'failed', 'the file stays');
  });
});

// ----------------------------------------------------------------------------- a stop at every moment

describe('startApp on a machine of both chat services, stopped', LIMIT, () => {
  it('before either chat service has started: it opens no connection and takes no event, its start rejects, and its file says that it stops and is then removed', async () => {
    const m = await machine();
    const app = await m.start();
    // What the previous run left is still being settled: no connection has been asked for.
    const stopping = app.stop();
    await assert.rejects(app.ready, /stopped before it had started/);
    assert.equal(await stopping, 0);

    await m.slack.barrier();
    await m.discord.barrier();
    assert.deepEqual([m.slack.requests.length, m.discord.requests.length], [0, 0], 'nobody was asked');
    assert.deepEqual(lines(m.written), [
      'starting {slack: starting, discord: starting}',
      'stopping {slack: stopping, discord: stopping}',
    ]);
    assert.equal(readHealth(healthFile(m.stateDir)), undefined);
    assert.deepEqual(
      logOf(m.stateDir).map((entry) => entry.msg),
      ['the bridge is stopping', 'the bridge has stopped'],
    );
    assert.equal(await soon(app.ended), 'pending');
  });

  for (const [starting, hold] of [
    ['discord', (m: Machine) => m.discord.hold(ROUTES.currentUser)],
    ['slack', (m: Machine) => m.slack.hold('auth.test')],
  ] as const) {
    it(`while one chat service takes events and the other, here ${starting}, is still starting: the start that is under way ends with the stop and is no chat service that failed, both connections are closed, and the file is removed`, async () => {
      const m = await machine();
      const release = hold(m);
      const app = await m.start();
      await app.ready;
      const meanwhile =
        starting === 'discord'
          ? 'starting {slack: connected, discord: starting}'
          : 'starting {slack: starting, discord: connected}';
      assert.equal(await m.says(meanwhile), true);

      const stopping = app.stop();
      release();
      assert.equal(await stopping, 0);

      assert.deepEqual(lines(m.written).slice(-2), [
        meanwhile,
        'stopping {slack: stopping, discord: stopping}',
      ]);
      assert.equal(await m.slack.waitForNoConnections(), true);
      assert.equal(await m.discord.waitForNoConnections(), true);
      assert.equal(readHealth(healthFile(m.stateDir)), undefined);
      assert.deepEqual(
        logOf(m.stateDir).filter((entry) => /could not start|ended for good/.test(entry.msg)),
        [],
        'no chat service failed',
      );
      assert.equal(await soon(app.ended), 'pending');
    });
  }

  it('closes both connections at once: while one chat service keeps the close of its connection waiting, the connection of the other is closed already', async () => {
    const m = await machine();
    const app = await m.start();
    await app.ready;
    assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);
    // One chat service no longer reads what its client sends: the client waits for its socket to close.
    m.slack.silence();

    const stopping = app.stop();

    assert.equal(
      await m.discord.waitForNoConnections(2000),
      true,
      'the other connection is closed meanwhile',
    );
    assert.equal(await soon(stopping), 'pending', 'the stop still waits for the one that does not answer');
    m.slack.terminateConnection();
    assert.equal(await stopping, 0);
    assert.equal(readHealth(healthFile(m.stateDir)), undefined);
  });
});

// ----------------------------------------------------------------------------- started again

describe('startApp on a machine of both chat services, started again', LIMIT, () => {
  it('settles what the previous run left once, whichever chat service starts first: what that run could not say on one chat service is said there by the next, once', async () => {
    const m = await machine();
    m.driver.script(agent(m.home));
    const first = await m.start();
    await first.ready;
    assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);

    // One chat service takes no message for a while: what the bridge has to say there waits.
    const refuse = m.discord.handle(ROUTES.createMessage, () => answers.serverError(503));
    const task = m.discord.owner.post(DISCORD.channel, 'scratch: a question whose answer waits, lark-7401');
    await eventually(
      () =>
        m.driver.sessions.some((session) => session.emitted.some((event) => event.type === 'turn_end'))
          ? true
          : undefined,
      'the turn to be over',
    );
    assert.equal(await first.stop(), 0);
    assert.deepEqual(saidOnDiscord(m.discord, task.id), [], 'nothing of the task could be said');
    refuse();

    const second = await m.start();
    await second.ready;
    const answered = await m.discord.until(
      () => saidOnDiscord(m.discord, task.id).find((text) => text.startsWith('answered: ')),
      WITHIN_MS,
    );
    assert.match(answered ?? '', /lark-7401/);
    assert.equal(await m.says('connected {slack: connected, discord: connected}'), true);
    await m.discord.barrier();
    assert.equal(await second.stop(), 0);
    const said = saidOnDiscord(m.discord, task.id);
    assert.equal(said.filter((text) => text.startsWith('answered: ')).length, 1, 'the answer is said once');
    assert.equal(new Set(said).size, said.length, 'and nothing else twice');
  });
});

// ----------------------------------------------------------------------------- a machine of one

describe('startApp on a machine of one chat service, beside a machine of both', LIMIT, () => {
  it('does not start without the secrets file of its chat service, and says so before it says anything of agent.env: the errors come in the order they always came in', async () => {
    const rows: readonly (readonly [what: string, options: MachineOptions, says: RegExp])[] = [
      [
        'no file of its one chat service, and no agent.env',
        { only: 'slack', slackEnv: null, agentEnv: null },
        /\/slack\.env: ENOENT$/,
      ],
      [
        'a line of the file of the other that is none, and an agent.env that is none',
        { only: 'discord', discordEnv: 'a token alone\n', agentEnv: 'neither a key nor a value\n' },
        /\/discord\.env line 1: expected KEY=VALUE$/,
      ],
      [
        'a file that lacks a token, and a good agent.env',
        { only: 'slack', slackEnv: `SLACK_BOT_TOKEN=${SLACK_TOKEN}\n` },
        /\/slack\.env does not set SLACK_APP_TOKEN$/,
      ],
      [
        'an agent.env that is none, and a good file',
        { only: 'discord', agentEnv: null },
        /\/agent\.env: ENOENT$/,
      ],
    ];
    for (const [what, options, says] of rows) {
      const m = await machine(options);
      await assert.rejects(m.start(), (error: unknown) => {
        assert.ok(error instanceof Error, what);
        assert.match(error.message, says, what);
        return true;
      });
      assert.equal(existsSync(m.stateDir), false, `${what}: nothing is written`);
    }
  });
});
