/**
 * `startApp` for the chat service of the machine. On a machine whose configuration names
 * Discord, as far as a stand-in for Discord on 127.0.0.1 shows it: that it reads `discord.env`
 * and no other secrets file of a chat service, that it is ready once it is connected and says
 * who its bot is, that the owner is told in the machine channel that the bridge is up and is
 * obeyed there, that a bot of another application than the configured one says nothing, that a
 * token no header can carry keeps it from asking Discord anything, and that the token is in no
 * log line and in no environment. The agent is a fake driver: what a whole bridge of Discord
 * does with a real agent is for the black-box test of the daemon.
 *
 * What `startApp` does on a machine of Slack is held by `test/unit/runtime.test.ts`. The one
 * test of such a machine here holds what that file has no reason to ask: that a `discord.env` is
 * nothing to it, and under which name its log speaks of its connection.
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { type App, startApp } from '../../src/app.ts';
import { bridgePaths } from '../../src/config.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { createRenderer } from '../../src/core/renderer.ts';
import { healthFile, readHealth, writeHealth } from '../../src/health.ts';
import { BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { FakeDriver, plainAnswer } from '../fakes/fake-driver.ts';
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

const MACHINE = 'discord-machine';
const VERSION = '1.2.3-discord';
const MODEL = 'discord-model';
const REGION = 'us-east-1';
const GIB = 2 ** 30;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** A test here waits for the stand-in on 127.0.0.1, and for the pace of the outbox: a second between two posts into one thread. */
const LIMIT = { timeout: 60_000 };

/** How long a test waits for something to arrive at the stand-in. */
const WITHIN_MS = 20_000;

const discord = createRenderer(discordProfile);

type Machine = {
  home: string;
  configDir: string;
  stateDir: string;
  fake: FakeDiscord;
  driver: FakeDriver;
  /** Every state the daemon wrote into its health file, in the order it wrote them. */
  states: string[];
  start(): Promise<App>;
};

type MachineOptions = {
  /** The section `discord` of the configuration, where it is not the one of the stand-in. */
  section?: Record<string, string>;
  /** The content of `discord.env`; null leaves the file out. */
  discordEnv?: string | null;
};

const homes: string[] = [];
const fakes: FakeDiscord[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const fake of fakes.splice(0)) {
    const closed = await fake.waitForNoConnections();
    await fake.stop();
    assert.equal(closed, true, 'a connection was still open after the stop');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home directory with the configuration of a machine whose Discord is the stand-in. */
async function machine(options: MachineOptions = {}): Promise<Machine> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-chat-')));
  homes.push(home);
  const { configDir, stateDir } = bridgePaths(home);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, 'tmp'));
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  const file = (name: string, text: string, mode = 0o600): void => {
    writeFileSync(join(configDir, name), text);
    chmodSync(join(configDir, name), mode);
  };
  file(
    'config.json',
    JSON.stringify({
      machine: { name: MACHINE },
      discord: options.section ?? {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.application,
      },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/work/scratch' } },
      agents: { claude: { model: MODEL, region: REGION } },
    }),
  );
  if (options.discordEnv !== null) {
    file('discord.env', options.discordEnv ?? `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
  }
  file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
  const fake = await new FakeDiscord({ identifyWindowMs: 0 }).start();
  fakes.push(fake);
  const driver = new FakeDriver();
  const states: string[] = [];
  return {
    home,
    configDir,
    stateDir,
    fake,
    driver,
    states,
    async start() {
      const app = await startApp({
        home,
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        version: VERSION,
        totalMemoryBytes: 8 * GIB,
        overrides: {
          discordRestBaseUrl: fake.apiUrl,
          sandbox: { ok: true },
          drivers: { claude: driver },
          writeHealth: (path, health) => {
            states.push(health.state);
            writeHealth(path, health);
          },
        },
      });
      apps.push(app);
      return app;
    },
  };
}

/** The lines of the bridge's log, as the objects they are. */
function logOf(stateDir: string): { level: string; msg: string; fields?: Record<string, unknown> }[] {
  return readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text));
}

/** What the bot wrote in a channel or a thread of the stand-in, oldest first. */
function saidIn(fake: FakeDiscord, channel: string): string[] {
  return fake.world
    .messagesIn(channel)
    .filter((message) => message.author.id === IDS.bot)
    .map((message) => message.content);
}

/** The word that the bridge is up, as the adapter writes the card of it into the machine channel. */
function upNotice(): string {
  const { lines } = discord.withMention(discord.notices.started(MACHINE, VERSION), IDS.owner);
  return lines.join('\n');
}

describe('startApp on a machine of Discord', LIMIT, () => {
  it('is ready once it is connected, says who its bot is in the words of the core, tells the owner in the machine channel that the bridge is up, and stops in order', async () => {
    const { fake, stateDir, states, start } = await machine();
    const app = await start();
    assert.deepEqual(await app.ready, {
      teamId: IDS.guild,
      appId: IDS.application,
      botUserId: IDS.bot,
    });
    assert.equal(fake.openConnections().length, 1);
    assert.equal(readHealth(healthFile(stateDir))?.state, 'connected');
    assert.deepEqual(states, ['starting', 'connected']);

    // From the first start on, without a word of the owner: nobody has written in the server.
    const told = await fake.until(() => (saidIn(fake, IDS.channel).length > 0 ? true : undefined), WITHIN_MS);
    assert.equal(told, true, 'the owner was not told that the bridge is up');
    assert.deepEqual(saidIn(fake, IDS.channel), [upNotice()]);
    assert.ok(upNotice().startsWith(`<@${IDS.owner}>`), 'the word mentions the owner of the configuration');
    assert.deepEqual(fake.world.messagesIn(IDS.channel).at(-1)?.mentions, [IDS.owner]);

    app.report('an error nothing caught', new Error(`it quotes ${BOT_TOKEN} and ${CREDENTIAL}`));
    const stopping = app.stop();
    assert.equal(app.stop(), stopping);
    assert.equal(await stopping, 0);
    assert.equal(await fake.waitForNoConnections(), true);
    assert.equal(
      readHealth(healthFile(stateDir)),
      undefined,
      'a daemon that stopped in order leaves no health file',
    );

    // The log names the chat service of the machine, and holds no secret of it.
    const log = logOf(stateDir);
    assert.deepEqual(
      log
        .filter((entry) => /^the bridge|^an error|connection changed$/.test(entry.msg))
        .map((entry) => [entry.msg, entry.fields]),
      [
        ['discord connection changed', { state: 'connected' }],
        ['the bridge is ready', { version: VERSION }],
        ['an error nothing caught', { error: 'Error', message: 'it quotes [redacted] and [redacted]' }],
        ['the bridge is stopping', undefined],
        ['the bridge has stopped', { killed: 0 }],
      ],
    );
    const text = JSON.stringify(log);
    for (const secret of [BOT_TOKEN, CREDENTIAL]) assert.equal(text.includes(secret), false);
  });

  it('obeys the owner in the machine channel: a task is a thread on the message of the owner, and the answer of the agent arrives there', async () => {
    const { fake, driver, stateDir, start } = await machine();
    driver.script(plainAnswer('Done.'));
    const app = await start();
    await app.ready;

    // A stranger of the server is not obeyed: no thread is started on what they write.
    fake.stranger.post(IDS.channel, 'scratch: please look at the notes, says a stranger');
    const task = fake.owner.post(IDS.channel, 'scratch: please look at the notes of this project');
    const answered = await fake.until(
      () => (saidIn(fake, task.id).includes('Done.') ? true : undefined),
      WITHIN_MS,
    );
    assert.equal(answered, true, `the thread holds ${JSON.stringify(saidIn(fake, task.id))}`);
    assert.deepEqual(
      fake.world.threads().map((thread) => [thread.id, thread.parentId]),
      [[task.id, IDS.channel]],
      'one thread, on the message of the owner',
    );

    // The agent was opened as the configuration says, and holds nothing of the chat service.
    const [spec] = driver.opened;
    assert.ok(spec !== undefined, 'no agent was opened');
    assert.equal(spec.model, MODEL);
    assert.ok(spec.instructions.includes(`\n- ${discordProfile.formattingRule}\n`));
    assert.deepEqual(
      Object.keys(spec.env).filter((name) => /DISCORD|SLACK/i.test(name)),
      [],
    );
    assert.equal(
      JSON.stringify(spec.env).includes(BOT_TOKEN),
      false,
      'the token is in no environment of an agent',
    );
    assert.equal(
      Object.entries(process.env).some(
        ([name, value]) => name === 'DISCORD_BOT_TOKEN' || value === BOT_TOKEN,
      ),
      false,
      'the token is not in the environment of the daemon either',
    );
    // Nor in what the daemon keeps of the task and says of itself, while it runs and afterwards.
    const kept = (): string[] =>
      [healthFile(stateDir), join(stateDir, 'state.json'), join(stateDir, 'logs', 'bridge.log')].flatMap(
        (file) => (existsSync(file) && readFileSync(file, 'utf8').includes(BOT_TOKEN) ? [file] : []),
      );
    assert.ok(readFileSync(join(stateDir, 'state.json'), 'utf8').includes(task.id), 'the task is kept');
    assert.deepEqual(kept(), [], 'the token is in the health file, the state file or the log');
    assert.equal(await app.stop(), 0);
    assert.deepEqual(kept(), [], 'the token is in the state file or the log after the stop');
  });

  it('reads discord.env and no secrets file of another chat service: a slack.env that nobody could use is nothing to it', async () => {
    const { configDir, start } = await machine();
    writeFileSync(join(configDir, 'slack.env'), 'neither a key nor a value\n');
    chmodSync(join(configDir, 'slack.env'), 0o644);
    const app = await start();
    await app.ready;
    assert.equal(await app.stop(), 0);
  });

  it('reads discord.env as every secrets file is read: a value in quotes is the value, a second variable is nothing to it, and a link to a file of the owner is that file', async () => {
    const quoted = await machine({
      discordEnv: `# the bot of this machine\nexport DISCORD_BOT_TOKEN="${BOT_TOKEN}"\nNOTE='kept beside it'\n`,
    });
    const first = await quoted.start();
    assert.equal((await first.ready).botUserId, IDS.bot);
    assert.equal(await first.stop(), 0);

    const linked = await machine({ discordEnv: null });
    const elsewhere = join(linked.home, 'the-token-of-the-bot');
    writeFileSync(elsewhere, `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    chmodSync(elsewhere, 0o600);
    symlinkSync(elsewhere, join(linked.configDir, 'discord.env'));
    const second = await linked.start();
    assert.equal((await second.ready).botUserId, IDS.bot);
    assert.equal(await second.stop(), 0);
  });

  it('does not connect with a token no header can carry: it asks Discord nothing, and its health file and its log say that the start failed and why', async () => {
    const unsendable: readonly (readonly [what: string, value: string])[] = [
      ['a space inside', `${BOT_TOKEN} again`],
      ['a zero-width space a paste brought along', `${BOT_TOKEN}${String.fromCodePoint(0x200b)}`],
    ];
    for (const [what, value] of unsendable) {
      const { fake, stateDir, states, start } = await machine({
        discordEnv: `DISCORD_BOT_TOKEN="${value}"\n`,
      });
      const app = await start();
      await assert.rejects(app.ready, /^Error: there is no bot token that can be sent to Discord: /, what);
      assert.equal(await app.stop(), 0);
      await fake.barrier();
      assert.deepEqual(fake.requests, [], `${what}: Discord is not asked anything`);
      assert.equal(fake.openConnections().length, 0, what);
      assert.deepEqual(states, ['starting', 'failed'], what);
      const text = readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8');
      assert.match(text, /the bridge could not start/, what);
      assert.equal(text.includes(BOT_TOKEN), false, `${what}: the log holds no token`);
    }
  });

  it('never says that it is connected, and says nothing in chat, when its bot belongs to another application than the configuration names', async () => {
    const { fake, stateDir, states, start } = await machine({
      section: {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.otherApplication,
      },
    });
    const app = await start();
    await assert.rejects(app.ready, /another application than the configuration names/);
    assert.equal(readHealth(healthFile(stateDir))?.state, 'failed');
    assert.deepEqual(
      logOf(stateDir)
        .filter((entry) => entry.level === 'error')
        .map((entry) => [entry.msg, entry.fields]),
      [
        [
          'the bridge could not start',
          {
            error: 'Error',
            message: 'the Discord bot token belongs to another application than the configuration names',
          },
        ],
      ],
    );
    assert.equal(await app.stop(), 0);
    assert.equal(await fake.waitForNoConnections(), true);
    await fake.barrier();
    assert.deepEqual(states, ['starting', 'failed']);
    assert.deepEqual(fake.world.botMessages(), [], 'the bot wrote nothing');
    assert.deepEqual(
      fake.requests.filter((request) => request.method !== 'GET').map((request) => request.method),
      [],
      'and asked for nothing to be changed',
    );
    assert.deepEqual(fake.calls(ROUTES.createMessage), []);
    // The file still says that the start failed: whoever looks later finds why nothing runs.
    assert.equal(readHealth(healthFile(stateDir))?.state, 'failed');
  });

  it('spends no session start on a bot of another application than the configuration names: it asks who the bot is and which application it belongs to, and opens no connection', async () => {
    const { fake, start } = await machine({
      section: {
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        applicationId: IDS.otherApplication,
      },
    });
    const before = fake.sessionStartLimit.remaining;
    const app = await start();
    await assert.rejects(app.ready, /another application than the configuration names/);
    assert.equal(await app.stop(), 0);
    await fake.barrier();
    assert.deepEqual(
      fake.requests.map((request) => request.route),
      [ROUTES.currentUser, ROUTES.currentApplication],
    );
    assert.deepEqual(
      [fake.connections.length, fake.identifies.length, fake.sessionStartLimit.remaining],
      [0, 0, before],
    );
  });

  it('writes nothing when discord.env cannot be used, and says which file it is', async () => {
    const unusable: readonly (readonly [what: string, content: string | null, mode: number, says: RegExp])[] =
      [
        ['no file', null, 0o600, /^cannot open secrets file .*\/discord\.env: ENOENT$/],
        [
          'a file others can read',
          `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`,
          0o644,
          /^secrets file .*\/discord\.env has mode 0644; only its owner may access it\. Run: chmod 600 /,
        ],
        [
          'a file without the variable',
          '# nothing here\n',
          0o600,
          /\/discord\.env does not set DISCORD_BOT_TOKEN$/,
        ],
        ['an empty value', 'DISCORD_BOT_TOKEN=\n', 0o600, /\/discord\.env does not set DISCORD_BOT_TOKEN$/],
        [
          'the tokens of Slack in its place',
          'SLACK_BOT_TOKEN=x\nSLACK_APP_TOKEN=y\n',
          0o600,
          /\/discord\.env does not set DISCORD_BOT_TOKEN$/,
        ],
        ['a line that is no line of a secrets file', 'a token alone\n', 0o600, /\/discord\.env line 1: /],
      ];
    for (const [what, content, mode, says] of unusable) {
      const { configDir, stateDir, fake, start } = await machine({ discordEnv: content });
      if (content !== null) chmodSync(join(configDir, 'discord.env'), mode);
      await assert.rejects(start(), (error: unknown) => {
        assert.ok(error instanceof Error, what);
        assert.match(error.message, says, what);
        assert.equal(error.message.includes(BOT_TOKEN), false, `${what}: the error holds no token`);
        return true;
      });
      assert.equal(existsSync(stateDir), false, `${what}: no state directory, no health file and no log`);
      await fake.barrier();
      assert.deepEqual(fake.requests, [], `${what}: Discord is not asked anything`);
    }
  });
});

describe('startApp on a machine of Slack', LIMIT, () => {
  it('reads slack.env and no secrets file of another chat service, and speaks of its connection in its log under the name of Slack', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-app-chat-')));
    homes.push(home);
    const { configDir, stateDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(home, 'tmp'));
    const file = (name: string, text: string, mode = 0o600): void => {
      writeFileSync(join(configDir, name), text);
      chmodSync(join(configDir, name), mode);
    };
    file(
      'config.json',
      JSON.stringify({
        machine: { name: MACHINE },
        slack: { teamId: SLACK.team, ownerUserId: SLACK.owner },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '~/work/scratch' } },
        agents: { claude: { model: MODEL, region: REGION } },
      }),
    );
    file('slack.env', `SLACK_BOT_TOKEN=${SLACK_BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`);
    file('agent.env', `AWS_BEARER_TOKEN_BEDROCK=${CREDENTIAL}\n`);
    // A discord.env that nobody could use is nothing to this machine.
    file('discord.env', 'neither a key nor a value\n', 0o644);

    const fake = await new FakeSlack().start();
    try {
      const app = await startApp({
        home,
        base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
        version: VERSION,
        totalMemoryBytes: 8 * GIB,
        overrides: { slackApiUrl: fake.apiUrl, sandbox: { ok: true }, drivers: { claude: new FakeDriver() } },
      });
      apps.push(app);
      assert.deepEqual(await app.ready, { botUserId: SLACK.botUser, teamId: SLACK.team, appId: SLACK.app });
      assert.equal(await app.stop(), 0);
      assert.equal(await fake.waitForNoConnections(), true, 'a connection was still open after the stop');
      assert.deepEqual(
        logOf(stateDir)
          .filter((entry) => /connection changed$/.test(entry.msg))
          .map((entry) => [entry.msg, entry.fields]),
        [['slack connection changed', { state: 'connected' }]],
      );
    } finally {
      await fake.stop();
    }
  });
});
