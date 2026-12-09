/**
 * What `chatOf` makes of a configuration for each of the two chat services, and what the runtime
 * of a machine of Discord does with it over the fakes: whom it obeys, which bot may connect, and
 * where it tells the owner that the bridge is up. What the runtime of a machine of Slack does is
 * held by `test/unit/runtime.test.ts`, and the whole bridge of a machine of Discord over the
 * stand-in on 127.0.0.1 by `test/unit/app-chat.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { createPathIo } from '../../src/adapters/path-io.ts';
import { type ConnectedBot, chatOf, DISCORD_BOT_TOKEN, SECRETS_FILES } from '../../src/chat.ts';
import { CHAT_SERVICES, type DiscordConfig, parseConfig, type SlackConfig } from '../../src/config.ts';
import { OWNER_DM_KEY } from '../../src/core/bridge.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer } from '../../src/core/renderer.ts';
import type { Card, InboundAction, InboundMessage, Outgoing, ThreadRef } from '../../src/core/types.ts';
import type { Logger } from '../../src/ports.ts';
import { ANNOUNCE_EVERY_MS, ANNOUNCED_KEY, createRuntime, type Runtime } from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat } from '../fakes/fake-chat.ts';
import { FakeDriver, oneApproval, permissionRequest, plainAnswer } from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

/** A machine of Slack: the workspace, the owner, and the bot and the app the connection names. */
const TEAM = 'T0000000001';
const OTHER_TEAM = 'T0000000002';
const SLACK_OWNER = 'U0000000001';
const SLACK_BOT = 'U0000000002';
const APP = 'A0000000001';
const OTHER_APP = 'A0000000002';

/** A machine of Discord: the owner's server, the machine channel, the owner, the application and its bot. */
const SERVER = '100000000000000201';
const MACHINE_CHANNEL = '100000000000000202';
const OWNER = '100000000000000203';
const APPLICATION = '100000000000000204';
const BOT = '100000000000000205';
const STRANGER = '100000000000000206';
const OTHER_SERVER = '100000000000000207';
const OTHER_APPLICATION = '100000000000000208';

const MACHINE = 'chat-machine';
const VERSION = '1.2.3-chat';
const HOME = '/Users/you';

/** Who the connection of the machine of Discord says its bot is. */
const IDENTITY: ConnectedBot = { teamId: SERVER, appId: APPLICATION, botUserId: BOT };

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');
const TOKEN = ['a', 'token', 'of', 'a', 'bot', 'that', 'no', 'error', 'may', 'hold'].join('-');

/** No test here waits for anything but the event loop, and one for a process that loads modules. */
const QUICK = { timeout: 30_000 };

function shared(): Record<string, unknown> {
  return {
    machine: { name: MACHINE },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/work/scratch' } },
    agents: { claude: { model: 'chat-model', region: 'us-east-1' } },
  };
}

function slackConfig(home = HOME): SlackConfig {
  return parseConfig({ ...shared(), slack: { teamId: TEAM, ownerUserId: SLACK_OWNER } }, { home });
}

function discordConfig(home = HOME): DiscordConfig {
  return parseConfig(
    {
      ...shared(),
      discord: {
        guildId: SERVER,
        channelId: MACHINE_CHANNEL,
        ownerUserId: OWNER,
        applicationId: APPLICATION,
      },
    },
    { home },
    ['discord'],
  );
}

/** Whether a text holds an id of either machine: a workspace, a server, a person, an app. */
function holdsAnId(text: string): boolean {
  return /\d{17,}|\b[TUAWCD][A-Z0-9]{8,}\b/.test(text);
}

// ----------------------------------------------------------------------------- chatOf

describe('chatOf, for a configuration that names Slack', () => {
  const service = chatOf(slackConfig());

  it("is Slack: its name, Slack's chat profile, slack.env, the owner of the configuration, and no conversation of the owner", () => {
    assert.equal(service.name, 'slack');
    assert.equal(service.profile, slackProfile);
    assert.equal(service.secretsFile, 'slack.env');
    assert.equal(service.ownerUserId, SLACK_OWNER);
    assert.equal(
      service.ownerChannel,
      undefined,
      "the bridge learns it from the owner's first direct message",
    );
  });

  it('gives the owner identity for a bot of the configured workspace: the workspace and the owner of the configuration, and the app of the bot', () => {
    assert.deepEqual(service.ownerOf({ teamId: TEAM, appId: APP, botUserId: SLACK_BOT }), {
      teamId: TEAM,
      ownerUserId: SLACK_OWNER,
      appId: APP,
    });
    // The app is the one the connection names: the configuration of a machine of Slack names none.
    assert.equal(service.ownerOf({ teamId: TEAM, appId: OTHER_APP, botUserId: SLACK_BOT }).appId, OTHER_APP);
  });

  it('refuses a bot of another workspace, in one sentence that holds no id', () => {
    for (const teamId of [OTHER_TEAM, '', TEAM.toLowerCase(), `${TEAM} `, SERVER]) {
      assert.throws(
        () => service.ownerOf({ teamId, appId: APP, botUserId: SLACK_BOT }),
        (error: unknown) =>
          error instanceof Error &&
          error.message === 'the Slack tokens belong to another workspace than the configuration names' &&
          !holdsAnId(error.message),
        JSON.stringify(teamId),
      );
    }
  });

  it('makes a connection only from a slack.env that sets both tokens, and names the file and the first variable that is missing', () => {
    const file = '/Users/you/.config/slack-agent-bridge/slack.env';
    const refused: readonly (readonly [Record<string, string>, string])[] = [
      [{}, 'SLACK_BOT_TOKEN'],
      [{ SLACK_APP_TOKEN: TOKEN }, 'SLACK_BOT_TOKEN'],
      [{ SLACK_BOT_TOKEN: '', SLACK_APP_TOKEN: TOKEN }, 'SLACK_BOT_TOKEN'],
      [{ SLACK_BOT_TOKEN: TOKEN }, 'SLACK_APP_TOKEN'],
      [{ SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: '' }, 'SLACK_APP_TOKEN'],
      [{ SLACK_BOT_TOKEN: TOKEN, [DISCORD_BOT_TOKEN]: TOKEN }, 'SLACK_APP_TOKEN'],
    ];
    for (const [secrets, variable] of refused) {
      assert.throws(
        () => service.connector(secrets, file),
        (error: unknown) =>
          error instanceof Error &&
          error.message === `${file} does not set ${variable}` &&
          !error.message.includes(TOKEN),
        JSON.stringify(Object.keys(secrets)),
      );
    }
    assert.equal(
      typeof service.connector({ SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: TOKEN }, file),
      'function',
    );
  });
});

describe('chatOf, for a configuration that names Discord', () => {
  const service = chatOf(discordConfig());

  it("is Discord: its name, Discord's chat profile, discord.env, the owner of the configuration, and the machine channel as the conversation of the owner", () => {
    assert.equal(service.name, 'discord');
    assert.equal(service.profile, discordProfile);
    assert.equal(service.secretsFile, 'discord.env');
    assert.equal(service.ownerUserId, OWNER);
    assert.equal(service.ownerChannel, MACHINE_CHANNEL);
  });

  it('gives the owner identity for the bot of the configured application: the server as the workspace, the owner and the application, all three from the configuration', () => {
    const owner = { teamId: SERVER, ownerUserId: OWNER, appId: APPLICATION };
    assert.deepEqual(service.ownerOf(IDENTITY), owner);
    // Whatever else the connection says: who is obeyed, and where, is what the configuration says.
    assert.deepEqual(
      service.ownerOf({ teamId: OTHER_SERVER, appId: APPLICATION, botUserId: STRANGER }),
      owner,
    );
  });

  it('refuses the bot of another application, in one sentence that holds no id', () => {
    for (const appId of [OTHER_APPLICATION, BOT, '', `${APPLICATION} `, `0${APPLICATION}`, APP]) {
      assert.throws(
        () => service.ownerOf({ teamId: SERVER, appId, botUserId: BOT }),
        (error: unknown) =>
          error instanceof Error &&
          error.message ===
            'the Discord bot token belongs to another application than the configuration names' &&
          !holdsAnId(error.message),
        JSON.stringify(appId),
      );
    }
    // An identity that names no application at all is no identity of the configured one.
    assert.throws(() => service.ownerOf({ teamId: SERVER, botUserId: BOT } as ConnectedBot));
  });

  it('makes a connection only from a discord.env that sets the one token, and names the file and the variable', () => {
    const file = '/Users/you/.config/slack-agent-bridge/discord.env';
    assert.equal(DISCORD_BOT_TOKEN, 'DISCORD_BOT_TOKEN');
    const unusable: readonly Record<string, string>[] = [
      {},
      { DISCORD_BOT_TOKEN: '' },
      { SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: TOKEN },
    ];
    for (const secrets of unusable) {
      assert.throws(
        () => service.connector(secrets, file),
        (error: unknown) =>
          error instanceof Error &&
          error.message === `${file} does not set DISCORD_BOT_TOKEN` &&
          !error.message.includes(TOKEN),
        JSON.stringify(Object.keys(secrets)),
      );
    }
    assert.equal(typeof service.connector({ DISCORD_BOT_TOKEN: TOKEN }, file), 'function');
  });
});

describe('chatOf', () => {
  it('names the secrets file of each chat service, and no file for both', () => {
    assert.deepEqual({ ...SECRETS_FILES }, { slack: 'slack.env', discord: 'discord.env' });
    assert.ok(Object.isFrozen(SECRETS_FILES));
    assert.deepEqual(Object.keys(SECRETS_FILES), [...CHAT_SERVICES]);
    assert.equal(chatOf(slackConfig()).secretsFile, SECRETS_FILES.slack);
    assert.equal(chatOf(discordConfig()).secretsFile, SECRETS_FILES.discord);
  });

  it('is made from the configuration alone: of a machine whose home directory is nowhere it says what it says of any', () => {
    const service = chatOf(discordConfig('/nonexistent/place/of/nobody'));
    assert.deepEqual(
      [
        service.name,
        service.secretsFile,
        service.ownerUserId,
        service.ownerChannel,
        service.ownerOf(IDENTITY),
      ],
      [
        'discord',
        'discord.env',
        OWNER,
        MACHINE_CHANNEL,
        { teamId: SERVER, ownerUserId: OWNER, appId: APPLICATION },
      ],
    );
  });

  /**
   * The modules a process has loaded once it has made a connection of one chat service from
   * `src/chat.ts`, without starting it: the ones below `src/`, and the packages. They are
   * recorded in a process of its own, which loads nothing a test of this file needed.
   */
  function loadedFor(service: 'slack' | 'discord'): { byChat: string[]; byConnection: string[] } {
    const url = (path: string): string => JSON.stringify(new URL(`../../${path}`, import.meta.url).href);
    const sections = {
      slack: { slack: { teamId: TEAM, ownerUserId: SLACK_OWNER } },
      discord: {
        discord: {
          guildId: SERVER,
          channelId: MACHINE_CHANNEL,
          ownerUserId: OWNER,
          applicationId: APPLICATION,
        },
      },
    };
    const secrets = {
      slack: { SLACK_BOT_TOKEN: 'a-bot-token-of-a-test', SLACK_APP_TOKEN: 'an-app-token-of-a-test' },
      discord: { DISCORD_BOT_TOKEN: 'a-bot-token-of-a-test' },
    };
    const script = [
      "import { registerHooks } from 'node:module';",
      'const loaded = [];',
      'registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });',
      `const { parseConfig, CHAT_SERVICES } = await import(${url('src/config.ts')});`,
      'const before = loaded.length;',
      `const { chatOf } = await import(${url('src/chat.ts')});`,
      `const config = parseConfig(${JSON.stringify({ ...shared(), ...sections[service] })}, { home: ${JSON.stringify(HOME)} }, CHAT_SERVICES);`,
      `const connect = chatOf(config).connector(${JSON.stringify(secrets[service])}, 'secrets.env');`,
      'const byChat = loaded.length;',
      'const quiet = { info() {}, warn() {}, error() {} };',
      // The connection is made and never started. Were it started, it would ask this machine and nobody else.
      "const nobody = { slackApiUrl: 'http://127.0.0.1:9/api/', discordRestBaseUrl: 'http://127.0.0.1:9/api/v10' };",
      'const connection = await connect({ logger: quiet, onInbound: async () => {}, onConnection() {}, overrides: nobody });',
      "if (typeof connection.start !== 'function') throw new Error('no connection was made');",
      'await connection.stop();',
      'const names = (urls) => [...new Set(urls.map((each) => {',
      "  const inPackage = each.split('/node_modules/')[1];",
      "  if (inPackage !== undefined) return inPackage.split('/').slice(0, inPackage.startsWith('@') ? 2 : 1).join('/');",
      "  const inSource = each.split('/src/')[1];",
      "  return inSource === undefined ? each : 'src/' + inSource;",
      '}))];',
      'process.stdout.write(JSON.stringify({',
      '  byChat: names(loaded.slice(before, byChat)),',
      '  byConnection: names(loaded.slice(byChat)),',
      '}));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 25_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  /** Whether a module that was loaded belongs to the adapter of a chat service, or is a client of it. */
  const ofSlack = (name: string): boolean => /^src\/adapters\/slack|^@slack\//.test(name);
  const ofDiscord = (name: string): boolean => /^src\/adapters\/discord|^ws$/.test(name);

  it(
    'loads no adapter and no client with the module itself, nor where a connection is only asked for: the chat profiles and what they are written with',
    QUICK,
    () => {
      for (const service of CHAT_SERVICES) {
        const { byChat } = loadedFor(service);
        assert.deepEqual(
          byChat.sort(),
          [
            'src/chat.ts',
            'src/core/markdown-safety.ts',
            'src/core/profile-discord.ts',
            'src/core/profile.ts',
          ],
          service,
        );
      }
    },
  );

  it(
    'loads the adapter of Slack where a machine of Slack makes its connection, and nothing of the adapter of Discord',
    QUICK,
    () => {
      const { byConnection } = loadedFor('slack');
      assert.ok(byConnection.includes('src/adapters/slack.ts'), byConnection.join(' '));
      assert.ok(
        byConnection.some((name) => name.startsWith('@slack/')),
        byConnection.join(' '),
      );
      assert.deepEqual(
        byConnection.filter((name) => name.startsWith('src/adapters/discord')),
        [],
      );
    },
  );

  it(
    'loads the adapter of Discord where a machine of Discord makes its connection, and nothing of the adapter of Slack nor of its client',
    QUICK,
    () => {
      const { byConnection } = loadedFor('discord');
      assert.ok(byConnection.includes('src/adapters/discord.ts'), byConnection.join(' '));
      assert.ok(byConnection.some(ofDiscord));
      assert.deepEqual(byConnection.filter(ofSlack), []);
    },
  );
});

// ----------------------------------------------------------------------------- the runtime of a machine of Discord

/** One machine of Discord: a home directory with a project, its configuration, and a stand-in for every port. */
type World = {
  home: string;
  clock: ManualClock;
  chat: FakeChat;
  store: MemoryStore;
  driver: FakeDriver;
  log: { level: string; message: string }[];
  runtime: Runtime;
  /** A message at the top of the machine channel, as the adapter of Discord hands it over. */
  message(text: string, from?: { userId?: string; teamId?: string }): InboundMessage;
};

type WorldOptions = {
  /** What the previous run left in the store; called with the store before the runtime is made. */
  left?: (store: MemoryStore, world: { home: string; clock: ManualClock; chat: FakeChat }) => void;
};

const homes: string[] = [];
const removed: string[] = [];
const worlds: World[] = [];

afterEach(() => {
  try {
    for (const world of worlds) {
      world.chat.assertClean();
      world.driver.assertClean();
    }
  } finally {
    worlds.length = 0;
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
      removed.push(home);
    }
  }
});

// A bridge that still writes when its test is over brings its home back.
after(() => {
  assert.deepEqual(
    removed.filter((home) => existsSync(home)),
    [],
    'a bridge wrote into its home after its test was over',
  );
});

const discord = createRenderer(discordProfile);

function build(options: WorldOptions = {}): World {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-chat-')));
  homes.push(home);
  mkdirSync(join(home, 'work', 'scratch'), { recursive: true });
  mkdirSync(join(home, 'tmp'));
  const clock = new ManualClock();
  // The one place of this machine: the fake takes the machine channel and no place of Slack.
  const chat = new FakeChat(
    clock,
    OWNER,
    discordProfile,
    discordSafety,
    (channel) => channel === MACHINE_CHANNEL,
  );
  const store = new MemoryStore(clock);
  options.left?.(store, { home, clock, chat });
  const driver = new FakeDriver();
  const log: World['log'] = [];
  const line =
    (level: string) =>
    (message: string): void => {
      log.push({ level, message });
    };
  const logger: Logger = { info: line('info'), warn: line('warn'), error: line('error') };
  const runtime = createRuntime({
    config: discordConfig(home),
    home,
    version: VERSION,
    totalMemoryBytes: 8 * 2 ** 30,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: CREDENTIAL },
    sandbox: { ok: true },
    io: createPathIo({ home }),
    chat,
    store,
    clock,
    ids: new CounterIds(),
    logger,
    drivers: { claude: driver },
    processes: new FakeProcesses(),
  });
  const world: World = {
    home,
    clock,
    chat,
    store,
    driver,
    log,
    runtime,
    message(text, from = {}) {
      const ref = chat.userMessage({ channel: MACHINE_CHANNEL }, text);
      return {
        kind: 'message',
        ref,
        sentAt: clock.now(),
        surface: 'dm',
        teamId: from.teamId ?? SERVER,
        userId: from.userId ?? OWNER,
        text,
        mentions: [],
        hasFiles: false,
      };
    },
  };
  worlds.push(world);
  return world;
}

/** Let everything that is in flight come to rest, without moving the clock. */
async function rest(world: World): Promise<void> {
  await settle();
  let quiet = false;
  void world.runtime.sessions.settled().then(() => {
    quiet = true;
  });
  for (let turns = 0; turns < 20 && !quiet; turns += 1) await settle();
}

/** Move the clock a second at a time until nothing the bridge queued for chat is left. */
async function delivered(world: World): Promise<void> {
  await rest(world);
  let drained = false;
  void world.runtime.outbox.drained().then(() => {
    drained = true;
  });
  await settle();
  for (let waited = 0; !drained; waited += 1000) {
    assert.ok(waited < 120_000, 'the outbox did not come to its end in two minutes');
    await world.clock.advanceAndSettle(1000);
    await rest(world);
  }
}

function threadOf(message: InboundMessage): ThreadRef {
  return { channel: message.ref.channel, threadTs: message.ref.ts };
}

function card(of: Card): Outgoing {
  return { kind: 'card', card: of };
}

/** What the bridge posted at the top of the machine channel, oldest first. */
function atTheTop(world: World): Outgoing[] {
  return world.chat
    .topLevel(MACHINE_CHANNEL)
    .filter((message) => message.author === 'bridge')
    .map((message) => message.content);
}

/** The word that the bridge is up, as the bridge of this machine says it. */
const UP = card(discord.withMention(discord.notices.started(MACHINE, VERSION), OWNER));

describe('the runtime of a machine of Discord', QUICK, () => {
  it('tells the owner in the machine channel of the configuration that the bridge is up, from the first start on, without having heard from the owner', async () => {
    const world = build();
    assert.equal(world.store.getValue(OWNER_DM_KEY), undefined, 'the owner has never written');
    world.runtime.open(IDENTITY);
    assert.deepEqual(world.store.listPendingPosts(), [], 'the news of a start is not kept for the next one');
    await delivered(world);
    assert.deepEqual(
      world.chat.calls().map((call) => (call.method === 'post' ? [call.to, call.message] : call.method)),
      [[{ channel: MACHINE_CHANNEL }, UP]],
    );
    assert.ok(
      UP.kind === 'card' && UP.card.lines[0] === `<@${OWNER}>`,
      'it mentions the owner of the configuration',
    );
    assert.deepEqual(world.log, []);
  });

  it('says it there, whatever conversation the store holds from an earlier life of the machine', async () => {
    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, 'D0000000001') });
    world.runtime.open(IDENTITY);
    await delivered(world);
    assert.deepEqual(atTheTop(world), [UP]);
    assert.deepEqual(
      world.chat.calls().filter((call) => call.error !== undefined),
      [],
      'nothing was sent to a place this machine does not have',
    );
  });

  it('says that it is up at most once in ten minutes, however often it is started', async () => {
    const first = build();
    first.runtime.open(IDENTITY);
    await delivered(first);
    assert.deepEqual(atTheTop(first), [UP]);
    const told = Number(first.store.getValue(ANNOUNCED_KEY));
    assert.ok(Number.isFinite(told));

    for (const later of [10_000, ANNOUNCE_EVERY_MS - 1]) {
      const again = build({ left: (store) => store.setValue(ANNOUNCED_KEY, String(told - later)) });
      again.runtime.open(IDENTITY);
      await delivered(again);
      assert.deepEqual(atTheTop(again), [], `${later} ms after the last word`);
    }
    const afterwards = build({
      left: (store) => store.setValue(ANNOUNCED_KEY, String(told - ANNOUNCE_EVERY_MS)),
    });
    afterwards.runtime.open(IDENTITY);
    await delivered(afterwards);
    assert.deepEqual(atTheTop(afterwards), [UP]);
  });

  it('makes no bridge for the bot of another application than the configuration names, and says nothing with its token: not that it is up, and nothing the run before left to say', async () => {
    let thread: ThreadRef = { channel: MACHINE_CHANNEL, threadTs: '' };
    const world = build({
      left: (store, { clock, chat }) => {
        const root = chat.userMessage({ channel: MACHINE_CHANNEL }, 'a task of the run before');
        thread = { channel: MACHINE_CHANNEL, threadTs: root.ts };
        store.putPendingPost({
          id: 'post-of-the-run-before',
          to: { channel: thread.channel, threadTs: thread.threadTs },
          item: { kind: 'markdown', text: 'What the run before still had to say.' },
          createdAt: clock.now(),
        });
      },
    });
    await world.runtime.recover();
    for (const stranger of [
      { ...IDENTITY, appId: OTHER_APPLICATION },
      { ...IDENTITY, appId: BOT },
      { ...IDENTITY, appId: '' },
    ]) {
      assert.throws(
        () => world.runtime.open(stranger),
        /^Error: the Discord bot token belongs to another application than the configuration names$/,
      );
    }
    assert.equal(world.runtime.bridge(), undefined);
    await world.clock.advanceAndSettle(60_000);
    await rest(world);
    assert.deepEqual(world.chat.calls(), [], 'nothing was sent with a token that is not the right one');
    assert.equal(world.store.getValue(ANNOUNCED_KEY), undefined, 'and nothing is noted as said');
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      [{ kind: 'markdown', text: 'What the run before still had to say.' }],
      'the store still holds what the run before had to say',
    );

    // The bot of the configured application is taken, and what waited leaves.
    const bridge = world.runtime.open(IDENTITY);
    assert.equal(world.runtime.bridge(), bridge);
    await delivered(world);
    assert.deepEqual(atTheTop(world), [UP]);
    assert.deepEqual(
      world.chat.thread(thread).map((message) => message.content),
      [{ kind: 'markdown', text: 'What the run before still had to say.' }],
    );
  });

  it('obeys the owner of the configuration in the server of the configuration, and takes a click that was delivered to the configured application only', async () => {
    const world = build();
    const request = permissionRequest({
      summary: 'Write the notes of the project',
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    world.driver.script(oneApproval(request));
    const bridge = world.runtime.open(IDENTITY);
    await delivered(world);
    const quiet = { calls: world.chat.calls().length, writes: world.store.writes.length };

    const ignored = [
      world.message('scratch: please look at the notes, says a stranger', { userId: STRANGER }),
      world.message('scratch: please look at the notes, says another server', { teamId: OTHER_SERVER }),
      world.message('scratch: please look at the notes, says a person of Slack', { userId: SLACK_OWNER }),
      world.message('scratch: please look at the notes, says a workspace of Slack', { teamId: TEAM }),
    ];
    for (const message of ignored) await bridge.handle(message);
    await delivered(world);
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.equal(world.chat.calls().length, quiet.calls, 'nobody but the owner is answered');
    assert.equal(world.store.writes.length, quiet.writes, 'and nothing is kept of what they wrote');

    const task = world.message('scratch: please add a line to the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const [approval] = world.store.listApprovals();
    assert.ok(approval?.message !== undefined, 'the request of the agent waits for the owner');
    const asked = world.chat.content(approval.message);
    assert.ok(asked.kind === 'card');
    assert.equal(asked.card.lines[0], `<@${OWNER}>`, 'the card mentions the owner of the configuration');

    const click = (appId: string, actionTs: string, userId = OWNER): InboundAction => ({
      kind: 'action',
      teamId: SERVER,
      userId,
      appId,
      on: approval.message as NonNullable<typeof approval.message>,
      threadTs: task.ref.ts,
      actionId: ACTIONS.approve,
      value: approval.id,
      actionTs,
    });
    // A click that Discord delivered to another application, to the bot's user, or for a stranger.
    for (const [index, stray] of [
      click(OTHER_APPLICATION, 'click-1'),
      click(BOT, 'click-2'),
      click(APPLICATION, 'click-3', STRANGER),
    ].entries()) {
      await bridge.handle(stray);
      await delivered(world);
      assert.equal(world.store.getApproval(approval.id)?.state, 'pending', `stray click ${index + 1}`);
    }
    await bridge.handle(click(APPLICATION, 'click-4'));
    await delivered(world);
    assert.equal(world.store.getApproval(approval.id)?.state, 'approved');
    assert.deepEqual(
      world.chat.content(approval.message),
      card(discord.approvalResolved('approved', 'Write the notes of the project')),
    );
  });

  it('opens an agent of the owner with the formatting rule of Discord, and with nothing of the chat service in its environment', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    const bridge = world.runtime.open(IDENTITY);
    const task = world.message('scratch: please look at the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    const [spec] = world.driver.opened;
    assert.ok(spec !== undefined, 'no agent was opened');
    assert.ok(spec.instructions.includes(`\n- ${discordProfile.formattingRule}\n`));
    assert.deepEqual(
      Object.keys(spec.env).filter((name) => /DISCORD|SLACK/i.test(name)),
      [],
    );
    for (const id of [SERVER, MACHINE_CHANNEL, OWNER, APPLICATION, BOT]) {
      assert.equal(
        JSON.stringify(spec.env).includes(id),
        false,
        'no id of the machine is in the environment',
      );
    }
    assert.deepEqual(
      world.chat.thread(threadOf(task)).at(-1)?.content,
      { kind: 'markdown', text: 'Done.' },
      'the answer of the agent',
    );
  });
});
