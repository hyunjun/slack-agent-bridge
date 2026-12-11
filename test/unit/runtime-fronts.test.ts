/**
 * The fronts of a runtime (`src/runtime.ts`): the bridge's side of each chat service of a
 * machine. Most of this file is a machine of both chat services on a small rig: `createRuntime`
 * over a configuration of both, two fake chats that each take only the places of their own chat
 * service, one store, one driver and one clock. It holds what stands between two fronts (the
 * gate, the door, the views), what each front has of its own (its keys, its word that the
 * bridge is up, its launch, its voice), what is the machine's (the runner, its slots, the
 * stop), and the one thing that crosses: the commands about the whole machine, which show and
 * stop the tasks of both chat services for the owner of the one they are typed on. The one
 * front of a machine of one chat service is shown to be the runtime that
 * `test/unit/runtime.test.ts` and `test/unit/chat.test.ts` hold.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { createPathIo } from '../../src/adapters/path-io.ts';
import type { ConnectedBot } from '../../src/chat.ts';
import type { BothConfig, Config } from '../../src/config.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { OWNER_DM_KEY, RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import type { Outbox } from '../../src/core/outbox.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, cardMessage, createRenderer } from '../../src/core/renderer.ts';
import type {
  InboundAction,
  InboundMessage,
  MessageRef,
  Outgoing,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import { ChatError, type Logger } from '../../src/ports.ts';
import {
  ANNOUNCE_EVERY_MS,
  ANNOUNCED_KEY,
  createRuntime,
  type Front,
  type Runtime,
  type RuntimeParts,
  SHUTDOWN_SEND_MS,
} from '../../src/runtime.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import { discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat } from '../fakes/fake-chat.ts';
import {
  FakeDriver,
  oneApproval,
  permissionRequest,
  plainAnswer,
  runsUntilInterrupted,
} from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

/** Slack: the workspace, the owner, the bot and the app its connection names, and two conversations. */
const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const SLACK_BOT = 'U0000000002';
const APP = 'A0000000001';
const DM = 'D0000000001';
const CHANNEL = 'C0000000001';

/** Discord: the owner's server, the machine channel, the owner, the application and its bot. */
const SERVER = '100000000000000201';
const MACHINE_CHANNEL = '100000000000000202';
const DISCORD_OWNER = '100000000000000203';
const APPLICATION = '100000000000000204';
const BOT = '100000000000000205';

const SLACK_IDENTITY: ConnectedBot = { teamId: TEAM, appId: APP, botUserId: SLACK_BOT };
const DISCORD_IDENTITY: ConnectedBot = { teamId: SERVER, appId: APPLICATION, botUserId: BOT };

const MACHINE = 'fronts-machine';
const VERSION = '1.2.3-fronts';
const MODEL = 'fronts-model';
const GIB = 2 ** 30;

/** The keys a machine of both keeps for its second chat service. */
const DISCORD_DM_KEY = `${OWNER_DM_KEY}.discord`;
const DISCORD_ANNOUNCED_KEY = `${ANNOUNCED_KEY}.discord`;

/** Assembled at run time: no token-shaped literal in this file. */
const CREDENTIAL = ['a', 'credential', 'only', 'an', 'agent', 'may', 'hold'].join('-');

/** No test here waits for anything but the event loop. */
const QUICK = { timeout: 30_000 };

/** The builders each chat service writes with. */
const slack = createRenderer(slackProfile);
const discord = createRenderer(discordProfile);

type LogLine = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

type Services = 'both' | 'slack' | 'discord';

/** One machine: a home directory with two projects, its configuration, and a stand-in for every port. */
type World = {
  home: string;
  config: Config;
  clock: ManualClock;
  /** The chat of Slack, which takes the conversations of Slack and no other place. */
  slackChat: FakeChat;
  /** The chat of Discord, which takes the machine channel and no other place. */
  discordChat: FakeChat;
  store: MemoryStore;
  driver: FakeDriver;
  log: LogLine[];
  runtime: Runtime;
  /** The front of each chat service the machine has. */
  slack: Front;
  discord: Front;
  /** A direct message the owner writes on Slack, as the adapter hands it over. */
  onSlack(text: string, from?: { userId?: string; teamId?: string }): InboundMessage;
  /** A message at the top of the machine channel of Discord, as the adapter hands it over. */
  onDiscord(text: string, from?: { userId?: string; teamId?: string }): InboundMessage;
};

type WorldOptions = {
  /** The chat services the configuration names; both when nothing is said. */
  services?: Services;
  limits?: Record<string, number>;
  /** What the previous run left in the store; called with the store before the runtime is made. */
  left?: (store: MemoryStore, world: Pick<World, 'home' | 'clock' | 'slackChat' | 'discordChat'>) => void;
  parts?: Partial<RuntimeParts>;
  /**
   * Hand the runtime of a machine of one chat service the chat port of that chat service, as its
   * one port.
   */
  port?: boolean;
  /** The run before this one on the same machine: its home, clock, chats and store are this run's. */
  after?: World;
};

const homes: string[] = [];
const removed: string[] = [];
const worlds: World[] = [];

afterEach(() => {
  try {
    for (const world of worlds) {
      world.slackChat.assertClean();
      world.discordChat.assertClean();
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

/**
 * The configuration of a machine: of one chat service as a reader hands it out, and of both put
 * together from the two.
 */
function configOf(services: Services, home: string, limits: Record<string, number>): Config {
  const shared = {
    machine: { name: MACHINE },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/work/scratch' }, site: { path: '~/work/site' } },
    agents: { claude: { model: MODEL, effort: 'medium', region: 'us-east-1' } },
    limits,
  };
  const ofSlack = parseConfig({ ...shared, slack: { teamId: TEAM, ownerUserId: SLACK_OWNER } }, { home });
  const ofDiscord = parseConfig(
    {
      ...shared,
      discord: {
        guildId: SERVER,
        channelId: MACHINE_CHANNEL,
        ownerUserId: DISCORD_OWNER,
        applicationId: APPLICATION,
      },
    },
    { home },
    ['discord'],
  );
  if (services === 'slack') return ofSlack;
  if (services === 'discord') return ofDiscord;
  const both: BothConfig = { ...ofSlack, discord: ofDiscord.discord };
  return both;
}

function build(options: WorldOptions = {}): World {
  const { after: before } = options;
  const services = options.services ?? 'both';
  const home = before?.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'bridge-fronts-')));
  if (before === undefined) {
    homes.push(home);
    for (const alias of ['scratch', 'site']) mkdirSync(join(home, 'work', alias), { recursive: true });
    mkdirSync(join(home, 'tmp'));
  }
  const config = configOf(services, home, options.limits ?? {});
  const clock = before?.clock ?? new ManualClock();
  const slackChat = before?.slackChat ?? new FakeChat(clock, SLACK_OWNER);
  const discordChat =
    before?.discordChat ??
    new FakeChat(
      clock,
      DISCORD_OWNER,
      discordProfile,
      discordSafety,
      (channel) => channel === MACHINE_CHANNEL,
    );
  const store = before?.store.reopened() ?? new MemoryStore(clock);
  options.left?.(store, { home, clock, slackChat, discordChat });
  const driver = new FakeDriver();
  const log: LogLine[] = [];
  const line =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      log.push({ level, message, fields });
    };
  const logger: Logger = { info: line('info'), warn: line('warn'), error: line('error') };
  const runtime = createRuntime({
    config,
    home,
    version: VERSION,
    totalMemoryBytes: 8 * GIB,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    agentSecrets: { AWS_BEARER_TOKEN_BEDROCK: CREDENTIAL },
    sandbox: { ok: true },
    io: createPathIo({ home }),
    store,
    clock,
    ids: new CounterIds(),
    logger,
    drivers: { claude: driver },
    processes: new FakeProcesses(),
    ...(options.port === true ? { chat: services === 'discord' ? discordChat : slackChat } : {}),
    ...options.parts,
  });
  const front = (name: string): Front => {
    const found = runtime.fronts.find((each) => each.name === name);
    // A machine of one chat service has no front of the other: a test of it does not ask for one.
    return found ?? (undefined as unknown as Front);
  };
  const world: World = {
    home,
    config,
    clock,
    slackChat,
    discordChat,
    store,
    driver,
    log,
    runtime,
    slack: front('slack'),
    discord: front('discord'),
    onSlack(text, from = {}) {
      const ref = slackChat.userMessage({ channel: DM }, text);
      return {
        kind: 'message',
        ref,
        surface: 'dm',
        teamId: from.teamId ?? TEAM,
        userId: from.userId ?? SLACK_OWNER,
        text,
        mentions: [],
        hasFiles: false,
      };
    },
    onDiscord(text, from = {}) {
      const ref = discordChat.userMessage({ channel: MACHINE_CHANNEL }, text);
      return {
        kind: 'message',
        ref,
        sentAt: clock.now(),
        surface: 'dm',
        teamId: from.teamId ?? SERVER,
        userId: from.userId ?? DISCORD_OWNER,
        text,
        mentions: [],
        hasFiles: false,
      };
    },
  };
  worlds.push(world);
  return world;
}

/**
 * Open the front of each chat service of a machine of both, each with the bot and the port of its
 * connection.
 */
function opened(world: World): { onSlack: ReturnType<Front['open']>; onDiscord: ReturnType<Front['open']> } {
  return {
    onSlack: world.slack.open(SLACK_IDENTITY, world.slackChat),
    onDiscord: world.discord.open(DISCORD_IDENTITY, world.discordChat),
  };
}

/** Let everything that is in flight come to rest, without moving the clock. */
async function rest(world: World): Promise<void> {
  await settle();
  let quiet = false;
  void world.runtime.sessions.settled().then(() => {
    quiet = true;
  });
  // What waits at the gate of a front that is not open keeps the runner from being quiet for as
  // long as the test likes.
  for (let turns = 0; turns < 20 && !quiet; turns += 1) await settle();
}

/** Move the clock a second at a time until nothing the given fronts queued for chat is left. */
async function delivered(world: World, fronts: readonly Front[] = world.runtime.fronts): Promise<void> {
  await rest(world);
  let drained = false;
  void Promise.all(fronts.map((front) => front.outbox.drained())).then(() => {
    drained = true;
  });
  await settle();
  for (let waited = 0; !drained; waited += 1000) {
    assert.ok(waited < 120_000, 'the outboxes did not come to their end in two minutes');
    await world.clock.advanceAndSettle(1000);
    await rest(world);
  }
}

/** Move the clock and let everything that fell due come to rest. */
async function advance(world: World, ms: number): Promise<void> {
  await world.clock.advanceAndSettle(ms);
  await rest(world);
}

function threadOf(message: InboundMessage): ThreadRef {
  return { channel: message.ref.channel, threadTs: message.ref.ts };
}

/** What the bridge said in a thread, as its chat service shows it now, oldest first. */
function said(chat: FakeChat, thread: ThreadRef | InboundMessage): Outgoing[] {
  const where = 'threadTs' in thread && !('kind' in thread) ? thread : threadOf(thread as InboundMessage);
  return chat.thread(where).map((each) => each.content);
}

function sessionOf(world: World, message: InboundMessage): SessionRecord {
  const record = world.runtime.sessions.find(threadOf(message));
  assert.ok(record, 'the thread holds no session');
  return record;
}

/** A session as a previous run left it in the store. */
function leftSession(
  home: string,
  id: string,
  thread: ThreadRef,
  at: number,
  fields: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    id,
    thread,
    agent: 'claude',
    project: 'scratch',
    cwd: join(home, 'work', 'scratch'),
    mode: 'ask',
    phase: 'dormant',
    title: 'a task of the run before',
    waiting: [],
    createdAt: at,
    activeAt: at,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...fields,
  };
}

/** Whether a promise has settled by now; what is already queued runs first. */
async function settledBy<T>(promise: Promise<T>): Promise<{ done: boolean; value?: T }> {
  const state: { done: boolean; value?: T } = { done: false };
  void promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  await settle();
  return state;
}

const note = (text: string): Outgoing => ({ kind: 'markdown', text });

/** The calls a chat took, each as its method and the conversation it named. */
function callsOf(chat: FakeChat): string[] {
  return chat.calls().map((call) => `${call.method} ${'to' in call ? call.to.channel : call.ref.channel}`);
}

/** The word that the bridge is up, as each chat service is told it. */
const UP_ON_SLACK = cardMessage(slack.withMention(slack.notices.started(MACHINE, VERSION), SLACK_OWNER));
const UP_ON_DISCORD = cardMessage(
  discord.withMention(discord.notices.started(MACHINE, VERSION), DISCORD_OWNER),
);

// ----------------------------------------------------------------------------- putting it together

describe('createRuntime, on a machine of both chat services', QUICK, () => {
  it('has a front for each chat service of the configuration, in the order of CHAT_SERVICES, and its own outbox and bridge are those of the first', () => {
    const world = build();
    assert.deepEqual(
      world.runtime.fronts.map((front) => front.name),
      [...CHAT_SERVICES],
    );
    assert.equal(world.runtime.outbox, world.slack.outbox);
    assert.notEqual(world.discord.outbox, world.slack.outbox);
    assert.deepEqual(
      [world.runtime.bridge(), world.slack.bridge(), world.discord.bridge()],
      [undefined, undefined, undefined],
    );

    const onSlack = world.slack.open(SLACK_IDENTITY, world.slackChat);
    assert.equal(world.slack.bridge(), onSlack);
    assert.equal(world.runtime.bridge(), onSlack);
    assert.equal(world.discord.bridge(), undefined, 'a front is opened by itself');
    const onDiscord = world.discord.open(DISCORD_IDENTITY, world.discordChat);
    assert.equal(world.discord.bridge(), onDiscord);
    assert.notEqual(onDiscord, onSlack);
    assert.equal(world.runtime.bridge(), onSlack);
  });

  it('reads, sends and starts nothing while it is put together', () => {
    const asked: string[] = [];
    const watched = (store: MemoryStore): MemoryStore =>
      new Proxy(store, {
        get(target, name) {
          const member: unknown = Reflect.get(target, name);
          if (typeof member !== 'function') return member;
          return (...given: unknown[]): unknown => {
            asked.push(String(name));
            return Reflect.apply(member, target, given);
          };
        },
      });
    const left = new MemoryStore(new ManualClock());
    left.putSession(
      leftSession('/home/user', 's-left', { channel: MACHINE_CHANNEL, threadTs: '1' }, 0, {
        phase: 'running',
      }),
    );
    left.putPendingPost({
      id: 'post-left',
      to: { channel: DM },
      item: note('Still to be said.'),
      createdAt: 0,
    });
    left.setValue(OWNER_DM_KEY, DM);
    const world = build({ parts: { store: watched(left) } });
    assert.deepEqual(asked, [], 'the store was not asked anything');
    assert.deepEqual([world.slackChat.calls(), world.discordChat.calls()], [[], []]);
    assert.equal(world.clock.pending(), 0);
    assert.deepEqual(world.driver.opened, []);
    assert.deepEqual(world.log, []);
  });

  it('makes no bridge of a front for a bot that is not the configured one of its chat service, and lets nothing of that front leave', async () => {
    const world = build({
      left: (store) => {
        store.putPendingPost({
          id: 'post-slack',
          to: { channel: DM },
          item: note('Still to be said on Slack.'),
          createdAt: 0,
        });
        store.putPendingPost({
          id: 'post-discord',
          to: { channel: MACHINE_CHANNEL },
          item: note('Still to be said on Discord.'),
          createdAt: 0,
        });
      },
    });
    await world.runtime.recover();
    // The bot of each chat service is no bot of the other.
    assert.throws(
      () => world.slack.open(DISCORD_IDENTITY, world.slackChat),
      /^Error: the Slack tokens belong to another workspace than the configuration names$/,
    );
    assert.throws(
      () => world.discord.open(SLACK_IDENTITY, world.discordChat),
      /^Error: the Discord bot token belongs to another application than the configuration names$/,
    );
    assert.deepEqual([world.slack.bridge(), world.discord.bridge()], [undefined, undefined]);
    await advance(world, 60_000);
    assert.deepEqual([world.slackChat.calls(), world.discordChat.calls()], [[], []]);
    assert.equal(world.store.listPendingPosts().length, 2, 'what is to be said is kept meanwhile');

    // One front is opened with its own bot: what waited there leaves, and the other stays held.
    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await delivered(world, [world.discord]);
    assert.deepEqual(
      world.discordChat.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [note('Still to be said on Discord.'), UP_ON_DISCORD],
    );
    assert.deepEqual(world.slackChat.calls(), []);
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.id),
      ['post-slack'],
    );
  });

  it('is not opened as a whole: a caller that handed it no port opens each front with the port of its connection', () => {
    const world = build();
    assert.throws(
      () => world.runtime.open(SLACK_IDENTITY),
      /^Error: the runtime was handed no chat port: a front is opened with the port of its own connection$/,
    );
    assert.equal(world.runtime.bridge(), undefined);
  });
});

// ----------------------------------------------------------------------------- one chat service

describe('createRuntime, the one front of a machine of one chat service', QUICK, () => {
  it('has one front, and it is the runtime’s own: its outbox and its bridge', () => {
    for (const [services, identity] of [
      ['slack', SLACK_IDENTITY],
      ['discord', DISCORD_IDENTITY],
    ] as const) {
      const world = build({ services });
      const chat = services === 'slack' ? world.slackChat : world.discordChat;
      const [front] = world.runtime.fronts;
      assert.ok(front !== undefined && world.runtime.fronts.length === 1, services);
      assert.equal(front.name, services);
      assert.equal(front.outbox, world.runtime.outbox);
      const bridge = front.open(identity, chat);
      assert.equal(front.bridge(), bridge);
      assert.equal(world.runtime.bridge(), bridge);
    }
  });

  /** What a machine of one chat service did with one task, a command and a stop: everything its ports saw. */
  const played = async (services: 'slack' | 'discord', how: 'through the runtime' | 'through its front') => {
    const chatOf = (world: Pick<World, 'slackChat' | 'discordChat'>): FakeChat =>
      services === 'slack' ? world.slackChat : world.discordChat;
    const place = services === 'slack' ? DM : MACHINE_CHANNEL;
    const world = build({
      services,
      left: (store) => {
        store.setValue(OWNER_DM_KEY, place);
        store.putPendingPost({
          id: 'post-left',
          to: { channel: place },
          item: note('Still to be said.'),
          createdAt: 0,
        });
      },
      port: how === 'through the runtime',
    });
    const identity = services === 'slack' ? SLACK_IDENTITY : DISCORD_IDENTITY;
    world.driver.script(plainAnswer('Done.'));
    await world.runtime.recover();
    const bridge =
      how === 'through the runtime'
        ? world.runtime.open(identity)
        : (world.runtime.fronts[0] as Front).open(identity, chatOf(world));
    const write = services === 'slack' ? world.onSlack : world.onDiscord;
    await bridge.handle(write('scratch: please look at the notes of this project'));
    await delivered(world);
    await bridge.handle(write('!version'));
    await delivered(world);
    world.runtime.close();
    const killed = await world.runtime.stop();
    const home = (text: string): string => text.replaceAll(world.home, '~home~');
    return {
      killed,
      chat: home(JSON.stringify(chatOf(world).calls())),
      writes: home(JSON.stringify(world.store.writes)),
      log: home(JSON.stringify(world.log)),
      pending: world.clock.pending(),
    };
  };

  for (const services of ['slack', 'discord'] as const) {
    it(`does the same for a machine of ${services} whether the runtime is opened with the port it was handed or its front with the port of the connection`, async () => {
      const whole = await played(services, 'through the runtime');
      const byFront = await played(services, 'through its front');
      assert.deepEqual(byFront, whole);
      assert.ok(JSON.parse(whole.chat).length >= 5, 'the machine said something to compare');
      assert.equal(whole.log.includes('"service"'), false, 'no line of its log names a chat service');
      assert.equal(whole.writes.includes(`${OWNER_DM_KEY}.`), false, 'it keeps the keys it always kept');
      assert.equal(whole.writes.includes(`${ANNOUNCED_KEY}.`), false);
    });
  }

  it('is not opened by the runtime without the port: a caller that hands in none opens the front', () => {
    const world = build({ services: 'slack' });
    assert.throws(
      () => world.runtime.open(SLACK_IDENTITY),
      /^Error: the runtime was handed no chat port: a front is opened with the port of its own connection$/,
    );
    assert.equal(world.runtime.bridge(), undefined);
  });
});

// ----------------------------------------------------------------------------- the gate

describe('the gate of a front', QUICK, () => {
  /** A thread of the owner on each chat service, to post into. */
  const threads = (world: World): { onSlack: ThreadRef; onDiscord: ThreadRef } => ({
    onSlack: threadOf(world.onSlack('a thread of the owner')),
    onDiscord: threadOf(world.onDiscord('a thread of the owner')),
  });

  it('holds back what its front has to say until that front is opened, whatever the other front does, and lets it leave in the order it was asked for', async () => {
    const world = build();
    const { onSlack, onDiscord } = threads(world);
    for (const index of [1, 2]) {
      void world.slack.outbox.post(onSlack, note(`Slack ${index}`));
      void world.discord.outbox.post(onDiscord, note(`Discord ${index}`));
    }
    world.slack.outbox.react({ channel: onSlack.channel, ts: onSlack.threadTs }, RECEIPT_EMOJI);
    await advance(world, 60_000);
    assert.deepEqual([world.slackChat.calls(), world.discordChat.calls()], [[], []]);

    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await delivered(world, [world.discord]);
    assert.deepEqual(said(world.discordChat, onDiscord), [note('Discord 1'), note('Discord 2')]);
    await advance(world, 60_000);
    assert.deepEqual(world.slackChat.calls(), [], 'the gate of the other front is as it was');

    world.slack.open(SLACK_IDENTITY, world.slackChat);
    await delivered(world);
    assert.deepEqual(
      world.slackChat.calls().map((call) => call.method),
      ['post', 'react', 'post'],
      'each leaves once, in the order it was asked for',
    );
    assert.deepEqual(said(world.slackChat, onSlack), [note('Slack 1'), note('Slack 2')]);
  });

  it('rejects a request for a place of the other chat service before the port is asked, held or open', async () => {
    const world = build();
    const { onSlack, onDiscord } = threads(world);
    const file = { name: 'answer.md', content: 'What the bridge has to share.' };
    const card = cardMessage(slack.notices.arrivedLate());
    /**
     * Everything a front can ask of its outbox, for a thread of the other chat service, and what
     * came of each once the clock has moved a minute on.
     */
    const astray = async (front: Front, thread: ThreadRef): Promise<unknown[]> => {
      const message = { channel: thread.channel, ts: thread.threadTs };
      front.outbox.react(message, RECEIPT_EMOJI);
      const asked: Promise<unknown>[] = [
        front.outbox.post(thread, note('A word in the wrong place.')),
        front.outbox.post({ channel: thread.channel }, note('A word at the top of the wrong place.')),
        front.outbox.post(thread, note('A word to keep, in the wrong place.'), { durable: true }),
        front.outbox.upload(thread, file).then((delivery) => delivery.ok),
        front.outbox.update(message, card),
        front.outbox.update(message, card, thread, { durable: true }),
        front.outbox.activity('s-astray', thread, slack.notices.arrivedLate()),
      ];
      // The outbox paces what goes into one conversation, also what is refused on its way.
      await advance(world, 60_000);
      const came = await Promise.all(asked.map((each) => settledBy(each)));
      return came.map((each) => (each.done ? each.value : 'not answered'));
    };
    const refused = [
      { ok: false, reason: 'rejected' },
      { ok: false, reason: 'rejected' },
      { ok: false, reason: 'rejected' },
      false,
      false,
      false,
      undefined,
    ];

    // Held: what is for a place of the other chat service does not wait for the front to be opened.
    assert.deepEqual(await astray(world.slack, onDiscord), refused);
    assert.deepEqual(await astray(world.discord, onSlack), refused);
    assert.deepEqual([world.slackChat.calls(), world.discordChat.calls()], [[], []]);
    opened(world);
    await delivered(world);
    assert.deepEqual(await astray(world.slack, onDiscord), refused);
    assert.deepEqual(await astray(world.discord, onSlack), refused);

    // A place that names no conversation is the place of no front.
    for (const front of world.runtime.fronts) {
      const nowhere = front.outbox.post({} as unknown as ThreadRef, note('A word for nowhere.'));
      await advance(world, 5000);
      assert.deepEqual(
        await settledBy(nowhere),
        { done: true, value: { ok: false, reason: 'rejected' } },
        front.name,
      );
    }

    // Neither port was asked for a place of the other, and nothing of it is kept.
    assert.deepEqual(callsOf(world.slackChat), [], 'Slack was asked nothing');
    assert.deepEqual(
      callsOf(world.discordChat),
      [`post ${MACHINE_CHANNEL}`],
      'Discord was told that the bridge is up, and no more',
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('hands what its front says to the port of the connection the front was opened with last, and closes the bridge of the connection before', async () => {
    const world = build();
    const first = world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await delivered(world, [world.discord]);
    const before = world.discordChat.calls().length;
    // A new connection of the same chat service: another port, and the same bot.
    const next = new FakeChat(
      world.clock,
      DISCORD_OWNER,
      discordProfile,
      discordSafety,
      (channel) => channel === MACHINE_CHANNEL,
    );
    const second = world.discord.open(DISCORD_IDENTITY, next);
    assert.notEqual(second, first);
    assert.equal(world.discord.bridge(), second);
    await assert.rejects(first.handle(world.onDiscord('!version')), /the bridge is closed/);

    const posted = world.discord.outbox.post({ channel: MACHINE_CHANNEL }, note('After the new connection.'));
    await delivered(world, [world.discord]);
    assert.deepEqual(await posted, { ok: true, ref: next.topLevel(MACHINE_CHANNEL)[0]?.ref });
    assert.deepEqual(
      next.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [note('After the new connection.')],
    );
    assert.equal(
      world.discordChat.calls().length,
      before,
      'the port of the connection before is asked no more',
    );
    next.assertClean();
  });

  it('lets nothing leave once the runtime was stopped, also where a front is opened afterwards', async () => {
    const world = build({
      left: (store) => {
        store.putPendingPost({
          id: 'post-discord',
          to: { channel: MACHINE_CHANNEL },
          item: note('Still to be said.'),
          createdAt: 0,
        });
      },
    });
    await world.runtime.recover();
    world.slack.open(SLACK_IDENTITY, world.slackChat);
    assert.equal(await world.runtime.stop(), 0);
    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await advance(world, 60_000);
    assert.deepEqual(world.discordChat.calls(), []);
    assert.equal(world.store.getValue(DISCORD_ANNOUNCED_KEY), undefined, 'and nothing is noted as said');
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.id),
      ['post-discord'],
      'what was to be said is kept for a start that can say it',
    );
  });
});

// ----------------------------------------------------------------------------- the door

describe('the door of a front', QUICK, () => {
  /** A click on a button of a message, as the adapter of a chat service hands it over. */
  const click = (
    on: MessageRef,
    from: { teamId: string; userId: string; appId: string },
    value: string,
  ): InboundAction => ({
    kind: 'action',
    ...from,
    on,
    threadTs: on.ts,
    actionId: ACTIONS.stop,
    value,
    actionTs: 'click-1',
  });
  const SLACK_CLICK = { teamId: TEAM, userId: SLACK_OWNER, appId: APP };
  const DISCORD_CLICK = { teamId: SERVER, userId: DISCORD_OWNER, appId: APPLICATION };
  const dropped = (service: string): LogLine => ({
    level: 'warn',
    message: 'an event that names a place of another chat service was dropped',
    fields: { service },
  });

  it('drops an event that names a place of the other chat service before anything of it is stored, with one line that names the chat service and no id', async () => {
    const world = build();
    const { onSlack, onDiscord } = opened(world);
    await delivered(world);
    const quiet = {
      writes: world.store.writes.length,
      slack: world.slackChat.calls().length,
      discord: world.discordChat.calls().length,
    };
    world.log.length = 0;

    // The owner of Slack, in every way the owner of Slack: only the place is Discord's.
    const there = world.onDiscord('scratch: please look at the notes of this project');
    const here = world.onSlack('scratch: please look at the notes of this project');
    const astray: readonly [ReturnType<Front['open']>, InboundMessage | InboundAction, string][] = [
      [onSlack, { ...here, ref: there.ref }, 'slack'],
      [onSlack, { ...here, ref: there.ref, threadTs: there.ref.ts }, 'slack'],
      [onSlack, { ...here, ref: there.ref, subtype: 'message_deleted' }, 'slack'],
      [onSlack, click(there.ref, SLACK_CLICK, 's-1'), 'slack'],
      [onDiscord, { ...there, ref: here.ref }, 'discord'],
      [onDiscord, { ...there, ref: { channel: CHANNEL, ts: here.ref.ts } }, 'discord'],
      [onDiscord, click(here.ref, DISCORD_CLICK, 's-1'), 'discord'],
    ];
    for (const [bridge, event] of astray) {
      // The event counts as taken: its chat service does not send it again.
      assert.equal(await bridge.handle(event), undefined);
    }
    await delivered(world);

    assert.deepEqual(
      world.log,
      astray.map(([, , service]) => dropped(service)),
    );
    assert.equal(JSON.stringify(world.log).includes(MACHINE_CHANNEL), false, 'no line names a place');
    assert.equal(world.store.writes.length, quiet.writes, 'nothing was stored: no claim, no task');
    assert.deepEqual(
      [world.slackChat.calls().length, world.discordChat.calls().length],
      [quiet.slack, quiet.discord],
      'and nobody was answered',
    );
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.deepEqual(world.driver.opened, []);
  });

  it('hands on an event of its own chat service, and one that names no place, which the bridge drops as ever', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    const { onSlack, onDiscord } = opened(world);
    await delivered(world);
    world.log.length = 0;

    const nowhere = [
      undefined,
      null,
      7,
      {},
      { kind: 'message' },
      { kind: 'message', ref: null },
      { kind: 'action', on: { channel: 7 } },
    ];
    for (const event of nowhere) {
      await onSlack.handle(event as unknown as InboundMessage);
      await onDiscord.handle(event as unknown as InboundMessage);
    }
    assert.equal(
      world.log.some((entry) => entry.message.startsWith('an event that names a place')),
      false,
      'the door let them pass',
    );
    assert.deepEqual(world.runtime.sessions.list(), []);

    const here = world.onSlack('scratch: please look at the notes of this project');
    const there = world.onDiscord('scratch: please look at the notes of this project');
    await onSlack.handle(here);
    await onDiscord.handle(there);
    await delivered(world);
    assert.deepEqual(said(world.slackChat, here).at(-1), note('Done.'));
    assert.deepEqual(said(world.discordChat, there).at(-1), note('Done.'));
  });

  it('judges every event by the owner of its own chat service: the owner of one is nobody on the other', async () => {
    const world = build();
    const { onSlack, onDiscord } = opened(world);
    await delivered(world);
    const quiet = {
      writes: world.store.writes.length,
      slack: world.slackChat.calls().length,
      discord: world.discordChat.calls().length,
    };
    const task = 'scratch: please look at the notes of this project';
    const strangers = [
      [onSlack, world.onSlack(task, { userId: DISCORD_OWNER })],
      [onSlack, world.onSlack(task, { teamId: SERVER })],
      [onSlack, world.onSlack(task, { userId: DISCORD_OWNER, teamId: SERVER })],
      [onDiscord, world.onDiscord(task, { userId: SLACK_OWNER })],
      [onDiscord, world.onDiscord(task, { teamId: TEAM })],
      [onDiscord, world.onDiscord(task, { userId: SLACK_OWNER, teamId: TEAM })],
    ] as const;
    for (const [bridge, event] of strangers) await bridge.handle(event);
    await delivered(world);
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.equal(world.store.writes.length, quiet.writes);
    assert.deepEqual(
      [world.slackChat.calls().length, world.discordChat.calls().length],
      [quiet.slack, quiet.discord],
    );
  });
});

// ----------------------------------------------------------------------------- the records of a front

describe('the records of a front', QUICK, () => {
  /** A machine of both with a task of each chat service: Slack's waits for an approval, Discord's runs. */
  const withTasks = async () => {
    const world = build();
    const request = permissionRequest({
      summary: 'Write the notes of the project',
      paths: [join(world.home, 'work', 'scratch', 'notes.txt')],
    });
    world.driver.scriptNext(oneApproval(request));
    world.driver.scriptNext(runsUntilInterrupted());
    const bridges = opened(world);
    const here = world.onSlack('scratch: please add a line to the notes of this project');
    await bridges.onSlack.handle(here);
    await delivered(world);
    const there = world.onDiscord('scratch: please watch the notes of this project');
    await bridges.onDiscord.handle(there);
    await delivered(world);
    const mine = sessionOf(world, here);
    const theirs = sessionOf(world, there);
    assert.deepEqual([mine.phase, theirs.phase], ['waiting_approval', 'running']);
    const [approval] = world.store.listApprovals();
    assert.ok(approval?.message !== undefined && approval.sessionId === mine.id);
    return { world, ...bridges, here, there, mine, theirs, approval };
  };

  it('answers each task on its own chat service, through its own port and in its own markup, and opens its agent with what that chat service has an agent told about formatting', async () => {
    const { world, here, there, mine, theirs, approval } = await withTasks();
    // The header of each task is the card of its own chat profile, in the chat of its own service.
    const header = (renderer: typeof slack, record: SessionRecord): Outgoing =>
      cardMessage(
        renderer.controlCard({
          sessionId: record.id,
          agent: 'claude',
          machine: MACHINE,
          cwd: record.cwd,
          project: 'scratch',
          home: world.home,
          mode: 'ask',
          autoAvailable: true,
        }),
      );
    assert.deepEqual(said(world.slackChat, here)[0], header(slack, mine));
    assert.deepEqual(said(world.discordChat, there)[0], header(discord, theirs));
    assert.notDeepEqual(
      header(slack, theirs),
      header(discord, theirs),
      'the two chat profiles write a header differently',
    );
    // The card that asks mentions the owner of its chat service.
    const asked = world.slackChat.content(approval.message as MessageRef);
    assert.ok(asked.kind === 'card' && asked.card.lines[0] === `<@${SLACK_OWNER}>`);
    assert.equal(JSON.stringify(world.slackChat.calls()).includes(DISCORD_OWNER), false);
    assert.equal(JSON.stringify(world.discordChat.calls()).includes(SLACK_OWNER), false);
    assert.equal(
      callsOf(world.slackChat).every((call) => call.endsWith(` ${DM}`)),
      true,
    );
    assert.equal(
      callsOf(world.discordChat).every((call) => call.endsWith(` ${MACHINE_CHANNEL}`)),
      true,
    );

    const told = (sessionId: string): string =>
      world.driver.opened.find((spec) => spec.sessionId === sessionId)?.instructions ?? '';
    assert.ok(told(mine.id).includes(`\n- ${slackProfile.formattingRule}\n`));
    assert.ok(told(theirs.id).includes(`\n- ${discordProfile.formattingRule}\n`));
    assert.equal(told(mine.id).includes(discordProfile.formattingRule), false);
    assert.equal(told(theirs.id).includes(slackProfile.formattingRule), false);
  });

  it('answers a click that carries the id of a session of the other chat service as a click that carries an id nobody has, and leaves that session as it is', async () => {
    const { world, onSlack, onDiscord, here, there, mine, theirs } = await withTasks();
    const stop = (
      on: MessageRef,
      from: { teamId: string; userId: string; appId: string },
      value: string,
      at: string,
    ): InboundAction => ({
      kind: 'action',
      ...from,
      on,
      threadTs: on.ts,
      actionId: ACTIONS.stop,
      value,
      actionTs: at,
    });
    const asSlack = { teamId: TEAM, userId: SLACK_OWNER, appId: APP };
    const asDiscord = { teamId: SERVER, userId: DISCORD_OWNER, appId: APPLICATION };
    world.log.length = 0;

    await onSlack.handle(stop(here.ref, asSlack, theirs.id, 'click-1'));
    await onSlack.handle(stop(here.ref, asSlack, 's-nobody-has', 'click-2'));
    await onDiscord.handle(stop(there.ref, asDiscord, mine.id, 'click-3'));
    await onDiscord.handle(stop(there.ref, asDiscord, 's-nobody-has', 'click-4'));
    await delivered(world);

    assert.deepEqual(said(world.slackChat, here).slice(-2), [
      cardMessage(slack.notices.noSession()),
      cardMessage(slack.notices.noSession()),
    ]);
    assert.deepEqual(said(world.discordChat, there).slice(-2), [
      cardMessage(discord.notices.noSession()),
      cardMessage(discord.notices.noSession()),
    ]);
    const lines = world.log.filter((entry) => entry.message === 'bridge: a click named no session');
    assert.deepEqual(
      lines.map((entry) => entry.fields?.service),
      ['slack', 'slack', 'discord', 'discord'],
    );
    assert.deepEqual(
      [sessionOf(world, here).phase, sessionOf(world, there).phase],
      ['waiting_approval', 'running'],
      'neither task was stopped',
    );
    assert.equal(
      world.driver.session(theirs.id).calls.some((call) => call.method === 'interrupt'),
      false,
    );
  });

  it('answers a click on an approval of the other chat service as a click on an approval nobody has, and decides nothing', async () => {
    const { world, onDiscord, there, approval } = await withTasks();
    // Two cards of the bridge in the thread of the task of Discord, each clicked once.
    const [header, activity] = world.discordChat.thread(threadOf(there));
    assert.ok(header !== undefined && activity !== undefined);
    const approve = (on: MessageRef, value: string, at: string): InboundAction => ({
      kind: 'action',
      teamId: SERVER,
      userId: DISCORD_OWNER,
      appId: APPLICATION,
      on,
      threadTs: there.ref.ts,
      actionId: ACTIONS.approve,
      value,
      actionTs: at,
    });
    const asked = world.slackChat.content(approval.message as MessageRef);
    world.log.length = 0;
    await onDiscord.handle(approve(header.ref, approval.id, 'click-1'));
    await onDiscord.handle(approve(activity.ref, 'ap-nobody-has', 'click-2'));
    await delivered(world);
    assert.deepEqual(
      world.log.filter((entry) => entry.level !== 'info' || entry.message.includes('click')),
      [header.ref, activity.ref].map((on) => ({
        level: 'info',
        message: 'bridge: a click named no approval',
        fields: { channel: MACHINE_CHANNEL, ts: on.ts, action: ACTIONS.approve, service: 'discord' },
      })),
    );
    // Each card that was clicked says that its request is not there, in the words of its chat service.
    const invalid = cardMessage(discord.notices.requestInvalid());
    assert.deepEqual(
      [world.discordChat.content(header.ref), world.discordChat.content(activity.ref)],
      [invalid, invalid],
    );
    assert.equal(world.store.getApproval(approval.id)?.state, 'pending');
    assert.deepEqual(world.slackChat.content(approval.message as MessageRef), asked, 'the card still asks');
  });

  it('takes a reply and a stop in the thread of a task on the chat service of that task, and on no other', async () => {
    const { world, onSlack, onDiscord, there, theirs } = await withTasks();
    // The thread of the task of Discord, named to the bridge of Slack by an owner of Slack: the
    // door drops it.
    const reply = world.discordChat.userMessage(
      { channel: MACHINE_CHANNEL, threadTs: there.ref.ts },
      '!stop',
    );
    const astray: InboundMessage = {
      kind: 'message',
      ref: reply,
      threadTs: there.ref.ts,
      surface: 'dm',
      teamId: TEAM,
      userId: SLACK_OWNER,
      text: '!stop',
      mentions: [],
      hasFiles: false,
    };
    await onSlack.handle(astray);
    await delivered(world);
    assert.equal(sessionOf(world, there).phase, 'running');

    await onDiscord.handle({ ...astray, sentAt: world.clock.now(), teamId: SERVER, userId: DISCORD_OWNER });
    await delivered(world);
    assert.notEqual(sessionOf(world, there).phase, 'running');
    assert.ok(world.driver.session(theirs.id).calls.some((call) => call.method === 'interrupt'));
  });

  it('keeps a task that waits for its project for the chat service it was written on: the other neither finds it nor starts it', async () => {
    const world = build();
    world.driver.script(plainAnswer('Done.'));
    const { onSlack, onDiscord } = opened(world);
    const there = world.onDiscord('please look at the notes of this project');
    await onDiscord.handle(there);
    await delivered(world);
    const [waiting] = world.store.listChoices();
    assert.ok(waiting?.card !== undefined, 'the task waits for its project, and its card is posted');
    assert.equal(waiting.thread.channel, MACHINE_CHANNEL);

    // The button of that card, pressed on Slack by the owner of Slack: there is no such task there.
    const here = world.onSlack('!version');
    const choose = (
      on: MessageRef,
      threadTs: string,
      from: { teamId: string; userId: string; appId: string },
      value: string = waiting.id,
    ): InboundAction => ({
      kind: 'action',
      ...from,
      on,
      threadTs,
      actionId: `${ACTIONS.chooseProject}.0`,
      value,
      actionTs: `click-on-${value}`,
    });
    const asSlack = { teamId: TEAM, userId: SLACK_OWNER, appId: APP };
    world.log.length = 0;
    await onSlack.handle(choose(here.ref, here.ref.ts, asSlack));
    await onSlack.handle(choose(here.ref, here.ref.ts, asSlack, 'choice-nobody-has'));
    await delivered(world);
    // The id of the task of the other chat service is to this one what an id nobody has is.
    const clicks = world.log.filter((entry) => entry.message.includes('click'));
    assert.deepEqual(
      clicks.map((entry) => entry.message),
      [
        'bridge: a click named no task that waits for its project',
        'bridge: a click named no task that waits for its project',
      ],
    );
    assert.deepEqual(clicks[0]?.fields, clicks[1]?.fields);
    assert.deepEqual(world.runtime.sessions.list(), []);
    assert.equal(world.store.listChoices().length, 1, 'the task still waits');

    await onDiscord.handle(
      choose(waiting.card, there.ref.ts, { teamId: SERVER, userId: DISCORD_OWNER, appId: APPLICATION }),
    );
    await delivered(world);
    assert.equal(sessionOf(world, there).project, 'scratch');
    assert.deepEqual(said(world.discordChat, there).at(-1), note('Done.'));
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('takes up, after a restart, the tasks that waited for their project on its own chat service, and lets each run out of its time there', async () => {
    const first = build({ limits: { approvalTtlSec: 90 } });
    const bridges = opened(first);
    const here = first.onSlack('please look at the notes of this project');
    const there = first.onDiscord('please look at the notes of this project');
    await bridges.onSlack.handle(here);
    await bridges.onDiscord.handle(there);
    await delivered(first);
    assert.deepEqual(
      first.store.listChoices().map((record) => record.thread.channel),
      [DM, MACHINE_CHANNEL],
    );
    first.runtime.close();
    await first.runtime.stop();
    assert.equal(first.clock.pending(), 0, 'no timer of the run before is left');

    const second = build({ after: first, limits: { approvalTtlSec: 90 } });
    await second.runtime.recover();
    opened(second);
    await delivered(second);
    await advance(second, 90_000);
    await delivered(second);
    assert.deepEqual(second.store.listChoices(), []);
    assert.deepEqual(said(second.slackChat, here), [
      cardMessage(slack.withMention(slack.projectChoiceEnded('expired'), SLACK_OWNER)),
    ]);
    // Each in the way of its own chat profile: where a mention that an edit adds notifies nobody,
    // the line takes the place of the card and is said once more with the mention.
    assert.deepEqual(said(second.discordChat, there), [
      cardMessage(discord.projectChoiceEnded('expired')),
      cardMessage(discord.withMention(discord.projectChoiceEnded('expired'), DISCORD_OWNER)),
    ]);
    // Each bridge ended the task of its own chat service, once, and neither was handed the other's.
    assert.deepEqual(
      second.log
        .filter((entry) => entry.message === 'bridge: a choice ended')
        .map((entry) => [entry.fields?.service, entry.fields?.how]),
      [
        ['slack', 'expired'],
        ['discord', 'expired'],
      ],
    );
    assert.deepEqual(
      second.log.filter((entry) => entry.level !== 'info'),
      [],
    );
    assert.deepEqual(second.driver.opened, [], 'nothing was started');
  });
});

// ----------------------------------------------------------------------------- the commands about the
// whole machine

describe('the commands about the whole machine, on a machine of both chat services', QUICK, () => {
  /** A machine of both with a slot for each of two tasks: one of Slack and one of Discord, both at work. */
  const bothBusy = async () => {
    const world = build({ limits: { maxRunningTurns: 2 } });
    world.driver.script(runsUntilInterrupted());
    const bridges = opened(world);
    const here = world.onSlack('scratch: please watch the notes of this project');
    await bridges.onSlack.handle(here);
    await delivered(world);
    const there = world.onDiscord('site: please watch the pages of this site');
    await bridges.onDiscord.handle(there);
    await delivered(world);
    assert.deepEqual([sessionOf(world, here).phase, sessionOf(world, there).phase], ['running', 'running']);
    return { world, ...bridges, here, there };
  };

  /** What `!status` answers on a chat service: its own sessions, then those of the other under its name. */
  const statusOf = (
    world: World,
    renderer: typeof slack,
    own: readonly SessionRecord[],
    others: readonly SessionRecord[],
    shown: string,
    waitingForProject = 0,
  ): Outgoing =>
    note(
      renderer.statusText({
        machine: MACHINE,
        home: world.home,
        version: VERSION,
        maxRunningTurns: world.runtime.limits.maxRunningTurns,
        sessions: [...own, ...others.map((record) => ({ ...record, service: shown }))],
        waitingForProject,
      }),
    );

  it('answers !status on each chat service with the tasks of that chat service first and those of the other behind them, each of those under the name its chat service is shown by', async () => {
    const { world, onSlack, onDiscord, here, there } = await bothBusy();
    const mine = sessionOf(world, here);
    const theirs = sessionOf(world, there);

    const onOne = world.onSlack('!status');
    await onSlack.handle(onOne);
    const onOther = world.onDiscord('!status');
    await onDiscord.handle(onOther);
    await delivered(world);

    assert.deepEqual(said(world.slackChat, onOne), [statusOf(world, slack, [mine], [theirs], 'Discord')]);
    assert.deepEqual(said(world.discordChat, onOther), [statusOf(world, discord, [theirs], [mine], 'Slack')]);
    const heads = (message: Outgoing | undefined): string[] =>
      (message?.kind === 'markdown' ? message.text : '').split('\n').filter((line) => /^\d+\. /.test(line));
    assert.deepEqual(heads(said(world.slackChat, onOne)[0]), [
      '1. **실행 중** · Claude · `scratch` (`~/work/scratch`) · 승인 모드',
      '2. **실행 중** · Claude · `site` (`~/work/site`) · 승인 모드 · `Discord`',
    ]);
    assert.deepEqual(heads(said(world.discordChat, onOther)[0]), [
      '1. **실행 중** · Claude · `site` (`~/work/site`) · 승인 모드',
      '2. **실행 중** · Claude · `scratch` (`~/work/scratch`) · 승인 모드 · `Slack`',
    ]);
    assert.deepEqual(
      [sessionOf(world, here).phase, sessionOf(world, there).phase],
      ['running', 'running'],
      'a question stops nothing',
    );
  });

  it('counts the tasks that wait for their project on both chat services in the status of either, and lists no task that is at rest', async () => {
    const world = build({ limits: { maxRunningTurns: 2 } });
    world.driver.script(plainAnswer('Done.'));
    const { onSlack, onDiscord } = opened(world);
    // A task of each chat service that has answered and is at rest, and one of each that waits for its project.
    const done = [
      world.onSlack('scratch: please look at the notes'),
      world.onDiscord('site: please look at the pages'),
    ];
    await onSlack.handle(done[0] as InboundMessage);
    await onDiscord.handle(done[1] as InboundMessage);
    await onSlack.handle(world.onSlack('please look at the notes, wherever they are'));
    await onDiscord.handle(world.onDiscord('please look at the pages, wherever they are'));
    await onDiscord.handle(world.onDiscord('please look at the pages once more'));
    await delivered(world);
    assert.equal(world.store.listChoices().length, 3);

    const onOne = world.onSlack('!status');
    await onSlack.handle(onOne);
    const onOther = world.onDiscord('!status');
    await onDiscord.handle(onOther);
    await delivered(world);
    const idle = (message: InboundMessage | undefined): SessionRecord[] => {
      const record = sessionOf(world, message as InboundMessage);
      return record.phase === 'dormant' || record.phase === 'failed' ? [] : [record];
    };
    assert.deepEqual(said(world.slackChat, onOne), [
      statusOf(world, slack, idle(done[0]), idle(done[1]), 'Discord', 3),
    ]);
    assert.deepEqual(said(world.discordChat, onOther), [
      statusOf(world, discord, idle(done[1]), idle(done[0]), 'Slack', 3),
    ]);
  });

  for (const typedOn of ['slack', 'discord'] as const) {
    it(`stops the tasks of both chat services for !stop all typed on ${typedOn}: the command is answered where it was typed, and each task says so in its own thread, through the port of its own chat service and in its markup`, async () => {
      const { world, onSlack, onDiscord, here, there } = await bothBusy();
      const mine = sessionOf(world, here);
      const theirs = sessionOf(world, there);
      const before = { slack: world.slackChat.calls().length, discord: world.discordChat.calls().length };

      const command = typedOn === 'slack' ? world.onSlack('!stop all') : world.onDiscord('!stop all');
      await (typedOn === 'slack' ? onSlack : onDiscord).handle(command);
      await delivered(world);

      const answered = typedOn === 'slack' ? world.slackChat : world.discordChat;
      const silent = typedOn === 'slack' ? world.discordChat : world.slackChat;
      const renderer = typedOn === 'slack' ? slack : discord;
      assert.deepEqual(said(answered, command), [cardMessage(renderer.notices.stoppedAll(2))]);
      assert.equal(
        silent.calls().some((call) => 'to' in call && call.to.threadTs === command.ref.ts),
        false,
        'the answer to the command stands on the chat service it was typed on alone',
      );

      // Each task says that it was stopped at the owner's request, without a mention: the owner asked.
      assert.deepEqual(said(world.slackChat, here).at(-1), cardMessage(slack.stoppedCard('owner', mine.id)));
      assert.deepEqual(
        said(world.discordChat, there).at(-1),
        cardMessage(discord.stoppedCard('owner', theirs.id)),
      );
      for (const record of [mine, theirs]) {
        assert.deepEqual(
          world.driver
            .session(record.id)
            .calls.map((call) => call.method)
            .filter((method) => method === 'interrupt' || method === 'close'),
          ['interrupt', 'close'],
        );
      }
      assert.notEqual(sessionOf(world, here).phase, 'running');
      assert.notEqual(sessionOf(world, there).phase, 'running');
      // Nothing of one chat service was said on the other.
      assert.equal(
        callsOf(world.slackChat)
          .slice(before.slack)
          .every((call) => call.endsWith(` ${DM}`)),
        true,
      );
      assert.equal(
        callsOf(world.discordChat)
          .slice(before.discord)
          .every((call) => call.endsWith(` ${MACHINE_CHANNEL}`)),
        true,
      );
      assert.equal(JSON.stringify(world.slackChat.calls()).includes(DISCORD_OWNER), false);
      assert.equal(JSON.stringify(world.discordChat.calls()).includes(SLACK_OWNER), false);
    });
  }

  it('stops the one busy task of the machine for !stop outside a thread, on whichever chat service it runs, and none where two are busy', async () => {
    const { world, onSlack, onDiscord, here, there } = await bothBusy();

    // Two are busy: the command names none of them, wherever it is typed.
    const unclear = world.onSlack('!stop');
    await onSlack.handle(unclear);
    await delivered(world);
    assert.deepEqual(said(world.slackChat, unclear), [cardMessage(slack.notices.severalBusy(2))]);
    assert.deepEqual([sessionOf(world, here).phase, sessionOf(world, there).phase], ['running', 'running']);

    // The task of Slack is stopped in its thread: the one that is left runs on Discord.
    await onSlack.handle({
      kind: 'message',
      ref: world.slackChat.userMessage({ channel: DM, threadTs: here.ref.ts }, '!stop'),
      threadTs: here.ref.ts,
      surface: 'dm',
      teamId: TEAM,
      userId: SLACK_OWNER,
      text: '!stop',
      mentions: [],
      hasFiles: false,
    });
    await delivered(world);
    assert.notEqual(sessionOf(world, here).phase, 'running');
    assert.equal(sessionOf(world, there).phase, 'running');

    const clear = world.onSlack('!stop');
    await onSlack.handle(clear);
    await delivered(world);
    assert.deepEqual(said(world.slackChat, clear), [cardMessage(slack.notices.stoppedAll(1))]);
    assert.notEqual(sessionOf(world, there).phase, 'running');
    assert.deepEqual(
      said(world.discordChat, there).at(-1),
      cardMessage(discord.stoppedCard('owner', sessionOf(world, there).id)),
    );

    // Nothing is busy on the machine any more, and each chat service says so in its own words.
    const idleHere = world.onSlack('!stop');
    const idleThere = world.onDiscord('!stop all');
    await onSlack.handle(idleHere);
    await onDiscord.handle(idleThere);
    await delivered(world);
    assert.deepEqual(said(world.slackChat, idleHere), [cardMessage(slack.notices.stoppedAll(0))]);
    assert.deepEqual(said(world.discordChat, idleThere), [cardMessage(discord.notices.stoppedAll(0))]);
  });

  it('lets nobody but the owner of the chat service a command is typed on ask it of the machine: a stranger there, and the owner of the other chat service there, are answered nothing', async () => {
    const { world, onSlack, onDiscord, here, there } = await bothBusy();
    const before = { slack: world.slackChat.calls().length, discord: world.discordChat.calls().length };
    for (const command of ['!status', '!stop', '!stop all']) {
      // On Slack: a stranger of the workspace, and the user id of the owner of Discord.
      await onSlack.handle(world.onSlack(command, { userId: 'U0000000009' }));
      await onSlack.handle(world.onSlack(command, { userId: DISCORD_OWNER }));
      await onSlack.handle(world.onSlack(command, { userId: DISCORD_OWNER, teamId: SERVER }));
      // On Discord: another member of the server, and the user id of the owner of Slack.
      await onDiscord.handle(world.onDiscord(command, { userId: '100000000000000209' }));
      await onDiscord.handle(world.onDiscord(command, { userId: SLACK_OWNER }));
      await onDiscord.handle(world.onDiscord(command, { userId: SLACK_OWNER, teamId: TEAM }));
    }
    await delivered(world);
    assert.equal(world.slackChat.calls().length, before.slack);
    assert.equal(world.discordChat.calls().length, before.discord);
    assert.deepEqual([sessionOf(world, here).phase, sessionOf(world, there).phase], ['running', 'running']);
  });

  it('shows and stops nothing of a chat service whose front was set aside beyond what that left: its tasks are at rest', async () => {
    const { world, onSlack, here, there } = await bothBusy();
    const mine = sessionOf(world, here);
    world.discord.setAside();
    await delivered(world, [world.slack]);
    assert.equal(sessionOf(world, there).phase, 'dormant');

    const status = world.onSlack('!status');
    await onSlack.handle(status);
    const stop = world.onSlack('!stop');
    await onSlack.handle(stop);
    await delivered(world, [world.slack]);
    assert.deepEqual(said(world.slackChat, status), [statusOf(world, slack, [mine], [], '')]);
    assert.deepEqual(said(world.slackChat, stop), [cardMessage(slack.notices.stoppedAll(1))]);
    assert.notEqual(sessionOf(world, here).phase, 'running', 'the one busy task of the machine was stopped');
  });
});

describe('the commands about the whole machine, on a machine of one chat service', QUICK, () => {
  for (const services of ['slack', 'discord'] as const) {
    it(`names no chat service in the status of a machine of ${services}, and stops its own tasks: its bridge is told of no other chat service`, async () => {
      const world = build({ services, limits: { maxRunningTurns: 2 } });
      const [front] = world.runtime.fronts;
      assert.ok(front !== undefined);
      const [chat, identity, renderer] =
        services === 'slack'
          ? ([world.slackChat, SLACK_IDENTITY, slack] as const)
          : ([world.discordChat, DISCORD_IDENTITY, discord] as const);
      const typed = (text: string): InboundMessage =>
        services === 'slack' ? world.onSlack(text) : world.onDiscord(text);
      world.driver.script(runsUntilInterrupted());
      const bridge = front.open(identity, chat);
      const tasks = [typed('scratch: please watch the notes'), typed('site: please watch the pages')];
      for (const task of tasks) await bridge.handle(task);
      await delivered(world);

      const status = typed('!status');
      await bridge.handle(status);
      await delivered(world);
      const text = renderer.statusText({
        machine: MACHINE,
        home: world.home,
        version: VERSION,
        maxRunningTurns: 2,
        sessions: world.runtime.sessions.list(),
        waitingForProject: 0,
      });
      assert.deepEqual(said(chat, status), [note(text)]);
      assert.equal(/Slack|Discord/.test(text), false);

      const stop = typed('!stop all');
      await bridge.handle(stop);
      await delivered(world);
      assert.deepEqual(said(chat, stop), [cardMessage(renderer.notices.stoppedAll(2))]);
    });
  }
});

// ----------------------------------------------------------------------------- the keys of a front

describe('the keys of a front', QUICK, () => {
  it('keeps the conversation of each owner under the key of its chat service: the first keeps the key of a machine of one', async () => {
    const world = build();
    const { onSlack, onDiscord } = opened(world);
    await onDiscord.handle(world.onDiscord('!version'));
    assert.equal(world.store.getValue(DISCORD_DM_KEY), MACHINE_CHANNEL);
    assert.equal(world.store.getValue(OWNER_DM_KEY), undefined, 'the key of Slack is as it was');
    await onSlack.handle(world.onSlack('!version'));
    assert.equal(world.store.getValue(OWNER_DM_KEY), DM);
    assert.equal(world.store.getValue(DISCORD_DM_KEY), MACHINE_CHANNEL);
    await delivered(world);
    assert.equal(DISCORD_DM_KEY, 'owner.dm.discord');
    assert.equal(DISCORD_ANNOUNCED_KEY, 'started.announced.discord');
  });

  it('tells each owner once that the bridge is up, on the chat service of that owner: Discord in its machine channel from the first start, Slack once it knows the conversation of its owner', async () => {
    const silent = build();
    opened(silent);
    await delivered(silent);
    assert.deepEqual(callsOf(silent.slackChat), [], 'Slack never heard from its owner');
    assert.deepEqual(
      silent.discordChat.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [UP_ON_DISCORD],
    );
    assert.equal(silent.store.getValue(ANNOUNCED_KEY), undefined);
    assert.ok(Number.isFinite(Number(silent.store.getValue(DISCORD_ANNOUNCED_KEY))));

    const world = build({ left: (store) => store.setValue(OWNER_DM_KEY, DM) });
    opened(world);
    await delivered(world);
    assert.deepEqual(
      world.slackChat.topLevel(DM).map((message) => message.content),
      [UP_ON_SLACK],
    );
    assert.deepEqual(
      world.discordChat.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [UP_ON_DISCORD],
    );
    assert.deepEqual(world.store.listPendingPosts(), [], 'the news of a start is not kept for the next one');
    assert.deepEqual(world.log, []);
  });

  it('says it at most once in ten minutes on each chat service by itself', async () => {
    const started = (world: World): string[] => [
      ...world.slackChat.topLevel(DM).map(() => 'slack'),
      ...world.discordChat.topLevel(MACHINE_CHANNEL).map(() => 'discord'),
    ];
    const now = new ManualClock().now();
    const rows: readonly (readonly [
      slack: number | undefined,
      discord: number | undefined,
      told: string[],
    ])[] = [
      [undefined, undefined, ['slack', 'discord']],
      [now - 10_000, undefined, ['discord']],
      [undefined, now - 10_000, ['slack']],
      [now - (ANNOUNCE_EVERY_MS - 1), now - ANNOUNCE_EVERY_MS, ['discord']],
      [now - ANNOUNCE_EVERY_MS, now - (ANNOUNCE_EVERY_MS - 1), ['slack']],
      [now - 10_000, now - 10_000, []],
    ];
    for (const [onSlack, onDiscord, told] of rows) {
      const world = build({
        left: (store) => {
          store.setValue(OWNER_DM_KEY, DM);
          if (onSlack !== undefined) store.setValue(ANNOUNCED_KEY, String(onSlack));
          if (onDiscord !== undefined) store.setValue(DISCORD_ANNOUNCED_KEY, String(onDiscord));
        },
      });
      opened(world);
      await delivered(world);
      assert.deepEqual(started(world), told, JSON.stringify([onSlack, onDiscord]));
    }
  });

  it('does not let Slack speak in a conversation that Discord left under the key of a machine of one', async () => {
    // The machine was Discord's alone before: its machine channel stands under the plain key, which
    // is Slack's now.
    const world = build({
      left: (store) => {
        store.setValue(OWNER_DM_KEY, MACHINE_CHANNEL);
        store.setValue(ANNOUNCED_KEY, String(new ManualClock().now() - ANNOUNCE_EVERY_MS));
      },
    });
    const told = world.store.getValue(ANNOUNCED_KEY);
    const { onSlack } = opened(world);
    await delivered(world);
    assert.deepEqual(callsOf(world.slackChat), [], 'Slack said nothing');
    assert.equal(world.store.getValue(ANNOUNCED_KEY), told, 'and noted nothing as said');
    assert.deepEqual(
      world.discordChat.topLevel(MACHINE_CHANNEL).map((message) => message.content),
      [UP_ON_DISCORD],
      'Discord says it in its machine channel, by its own key',
    );
    assert.deepEqual(world.log, []);

    // The first direct message of the owner on Slack puts the conversation of Slack under the key.
    await onSlack.handle(world.onSlack('!version'));
    assert.equal(world.store.getValue(OWNER_DM_KEY), DM);
    await delivered(world);
  });
});

// ----------------------------------------------------------------------------- the runner of the machine

describe('the runner of a machine of both chat services', QUICK, () => {
  it('settles what the previous run left on each chat service with the voice of that chat service, and each outbox sends what was left for its own places', async () => {
    let onSlack: ThreadRef = { channel: DM, threadTs: '' };
    let onDiscord: ThreadRef = { channel: MACHINE_CHANNEL, threadTs: '' };
    const world = build({
      left: (store, { home, clock, slackChat, discordChat }) => {
        onSlack = {
          channel: DM,
          threadTs: slackChat.userMessage({ channel: DM }, 'a task of the run before').ts,
        };
        onDiscord = {
          channel: MACHINE_CHANNEL,
          threadTs: discordChat.userMessage({ channel: MACHINE_CHANNEL }, 'a task of the run before').ts,
        };
        for (const [id, thread] of [
          ['s-slack', onSlack],
          ['s-discord', onDiscord],
        ] as const) {
          store.putSession(
            leftSession(home, id, thread, clock.now(), { phase: 'running', agentSessionId: `agent-${id}` }),
          );
          store.putPendingPost({
            id: `post-${id}`,
            to: { channel: thread.channel, threadTs: thread.threadTs },
            item: note(`What the run before still had to say to ${id}.`),
            sessionId: id,
            createdAt: clock.now(),
          });
        }
      },
    });
    await world.runtime.recover();
    assert.deepEqual(
      ['s-slack', 's-discord'].map((id) => world.store.getSession(id)?.phase),
      ['dormant', 'dormant'],
    );
    await advance(world, 60_000);
    assert.deepEqual([world.slackChat.calls(), world.discordChat.calls()], [[], []]);
    assert.equal(world.store.listPendingPosts().length, 4);

    opened(world);
    await delivered(world);
    assert.deepEqual(said(world.slackChat, onSlack), [
      note('What the run before still had to say to s-slack.'),
      cardMessage(
        slack.withMention(slack.restartCard('s-slack', { cut: true, undelivered: 0 }), SLACK_OWNER),
      ),
    ]);
    assert.deepEqual(said(world.discordChat, onDiscord), [
      note('What the run before still had to say to s-discord.'),
      cardMessage(
        discord.withMention(discord.restartCard('s-discord', { cut: true, undelivered: 0 }), DISCORD_OWNER),
      ),
    ]);
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.deepEqual(
      world.log.filter((entry) => entry.level !== 'info'),
      [],
      'no outbox was handed what was left for a place of the other, and gave nothing up',
    );
    assert.deepEqual(
      [callsOf(world.slackChat).length, callsOf(world.discordChat).length],
      [2, 3],
      'each port was asked for what was left for its own places, once, and Discord for the word that the bridge is up',
    );
    assert.deepEqual(world.driver.opened, [], 'no agent is started by a recovery');
  });

  it('is settled only when the outbox of every front is idle', async () => {
    for (const held of ['slack', 'discord'] as const) {
      const world = build();
      const open = held === 'slack' ? world.discord : world.slack;
      if (held === 'slack') world.discord.open(DISCORD_IDENTITY, world.discordChat);
      else world.slack.open(SLACK_IDENTITY, world.slackChat);
      await delivered(world, [open]);
      assert.equal((await settledBy(world.runtime.sessions.settled())).done, true, held);

      // A request waits at the gate of the front that is not open: the outbox of that front is not idle.
      void world[held].outbox.post(
        { channel: held === 'slack' ? DM : MACHINE_CHANNEL },
        note('A word that waits.'),
      );
      assert.equal((await settledBy(world.runtime.sessions.settled())).done, false, held);

      if (held === 'slack') world.slack.open(SLACK_IDENTITY, world.slackChat);
      else world.discord.open(DISCORD_IDENTITY, world.discordChat);
      await delivered(world);
      assert.equal((await settledBy(world.runtime.sessions.settled())).done, true, held);
    }
  });

  it('hands out the slots of the machine to the tasks of both chat services together', async () => {
    const world = build({ limits: { maxRunningTurns: 1 } });
    world.driver.script(runsUntilInterrupted());
    const { onSlack, onDiscord } = opened(world);
    const there = world.onDiscord('scratch: please watch the notes of this project');
    await onDiscord.handle(there);
    await delivered(world);
    const here = world.onSlack('scratch: please watch the notes of this project');
    await onSlack.handle(here);
    await delivered(world);
    assert.deepEqual([sessionOf(world, there).phase, sessionOf(world, here).phase], ['running', 'queued']);
    assert.deepEqual(
      world.runtime.sessions
        .list()
        .map((record) => record.thread.channel)
        .sort(),
      [MACHINE_CHANNEL, DM].sort(),
    );
  });

  it('gives up what a front is left to say in a place no chat service of the machine has any more, without a word in either chat', async () => {
    // A place Discord named once and names no longer falls to Slack, whose port refuses it.
    const gone = '100000000000000299';
    const world = build({
      left: (store) => {
        store.putPendingPost({
          id: 'post-gone',
          to: { channel: gone },
          item: note('Still to be said there.'),
          createdAt: 0,
        });
      },
    });
    await world.runtime.recover();
    opened(world);
    await delivered(world);
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.deepEqual(
      world.slackChat.calls().map((call) => [call.method, call.error?.code]),
      [['post', 'rejected']],
      'Slack’s port refused it before any request',
    );
    assert.deepEqual(
      callsOf(world.discordChat),
      [`post ${MACHINE_CHANNEL}`],
      'Discord was told that the bridge is up, and no more',
    );
    const given = world.log.filter((entry) => entry.message === 'outbox: an item was given up');
    assert.deepEqual(
      given.map((entry) => [entry.fields?.service, entry.fields?.code]),
      [['slack', 'rejected']],
    );
  });
});

// ----------------------------------------------------------------------------- a front that is set aside

describe('a front that is set aside', QUICK, () => {
  /** A machine with one slot: a task of Discord runs, and a task of Slack waits for the slot. */
  const oneRunning = async () => {
    const world = build({ limits: { maxRunningTurns: 1 } });
    world.driver.script(runsUntilInterrupted());
    const bridges = opened(world);
    const there = world.onDiscord('scratch: please watch the notes of this project');
    await bridges.onDiscord.handle(there);
    await delivered(world);
    const here = world.onSlack('scratch: please watch the notes of this project');
    await bridges.onSlack.handle(here);
    await delivered(world);
    assert.deepEqual([sessionOf(world, there).phase, sessionOf(world, here).phase], ['running', 'queued']);
    return { world, ...bridges, here, there };
  };

  it('takes no more events, and its tasks are stopped as a stop of the machine stops them: the agent is ended, the slot is free, and the thread is told with the continue button', async () => {
    const { world, onDiscord, here, there } = await oneRunning();
    const theirs = sessionOf(world, there);
    world.discord.setAside();
    await assert.rejects(onDiscord.handle(world.onDiscord('!version')), /the bridge is closed/);
    await delivered(world);

    const agent = world.driver.session(theirs.id);
    assert.deepEqual(
      agent.calls.map((call) => call.method).filter((method) => method === 'interrupt' || method === 'close'),
      ['interrupt', 'close'],
    );
    assert.equal(sessionOf(world, there).phase, 'dormant');
    const last = said(world.discordChat, there).at(-1);
    assert.ok(last?.kind === 'card');
    assert.equal(
      last.card.lines[0],
      `<@${DISCORD_OWNER}>`,
      'the card of a shutdown mentions the owner of that chat service',
    );
    assert.ok(last.card.buttons?.some((button) => button.actionId === ACTIONS.resume));
    assert.match(last.card.fallback, /브리지가 다시 시작되는 중이어서 작업을 중지했습니다/);

    // The slot is the machine's: the task of the other chat service has it now, and runs.
    assert.equal(sessionOf(world, here).phase, 'running');
    assert.equal(world.driver.opened.length, 2);
  });

  it('leaves the tasks, the bridge and the port of the other front as they are', async () => {
    const world = build();
    world.driver.script(runsUntilInterrupted());
    const { onSlack, onDiscord } = opened(world);
    const here = world.onSlack('scratch: please watch the notes of this project');
    const there = world.onDiscord('scratch: please watch the notes of this project');
    await onSlack.handle(here);
    await onDiscord.handle(there);
    await delivered(world);
    const mine = sessionOf(world, here);
    const before = world.slackChat.calls().length;

    world.discord.setAside();
    await delivered(world);
    assert.equal(sessionOf(world, there).phase, 'dormant');
    assert.equal(sessionOf(world, here).phase, 'running');
    assert.equal(
      world.driver.session(mine.id).calls.some((call) => call.method === 'interrupt'),
      false,
    );
    assert.equal(world.slackChat.calls().length, before, 'the chat that works hears nothing of it');

    const command = world.onSlack('!version');
    await onSlack.handle(command);
    await delivered(world);
    assert.equal(said(world.slackChat, command).length, 1, 'and its bridge goes on taking events');
  });

  it('keeps its outbox and its gate: what its stopped tasks say stays in the store while its port takes nothing, and leaves when the port takes it again', async () => {
    const { world, there } = await oneRunning();
    // The connection is gone for a while: the next requests of the port fail.
    for (const method of ['post', 'post', 'update', 'update'] as const) {
      world.discordChat.failNext(method, new ChatError('unavailable', 'the connection is gone'));
    }
    world.discord.setAside();
    await advance(world, 500);
    assert.equal(sessionOf(world, there).phase, 'dormant');
    const kept = world.store.listPendingPosts();
    assert.ok(kept.length > 0, 'what the stopped task says is kept');
    assert.equal(
      kept.every((post) => post.to.channel === MACHINE_CHANNEL),
      true,
    );
    assert.equal(
      said(world.discordChat, there).some(
        (message) =>
          message.kind === 'card' &&
          message.card.buttons?.some((button) => button.actionId === ACTIONS.resume),
      ),
      false,
      'the thread was not told yet',
    );

    // The outbox goes on asking by its own rules, and the port takes it again.
    await delivered(world, [world.discord]);
    assert.deepEqual(world.store.listPendingPosts(), []);
    const last = said(world.discordChat, there).at(-1);
    assert.ok(
      last?.kind === 'card' && last.card.buttons?.some((button) => button.actionId === ACTIONS.resume),
    );
    assert.equal(world.discordChat.pendingFailures(), 0);

    // The front is opened again, with the port of a connection that works: a new bridge takes its events.
    const again = world.discord.open(DISCORD_IDENTITY, world.discordChat);
    const command = world.onDiscord('!version');
    await again.handle(command);
    await delivered(world);
    assert.equal(said(world.discordChat, command).length, 1);
  });

  it('stops every task of the one front of a machine of one chat service', async () => {
    const world = build({ services: 'slack' });
    world.driver.script(runsUntilInterrupted());
    const [front] = world.runtime.fronts;
    assert.ok(front !== undefined);
    const bridge = front.open(SLACK_IDENTITY, world.slackChat);
    const task = world.onSlack('scratch: please watch the notes of this project');
    await bridge.handle(task);
    await delivered(world);
    front.setAside();
    await delivered(world);
    assert.equal(sessionOf(world, task).phase, 'dormant');
    await assert.rejects(bridge.handle(world.onSlack('!version')), /the bridge is closed/);
  });
});

// ----------------------------------------------------------------------------- stop

describe('createRuntime, stop, on a machine of both chat services', QUICK, () => {
  const threadIn = (chat: FakeChat, channel: string): ThreadRef => {
    const root = chat.userMessage({ channel }, 'a thread of the owner');
    return { channel, threadTs: root.ts };
  };

  it('lets what both fronts still have to send leave at once, and is through as soon as all of it has left', async () => {
    const world = build();
    opened(world);
    await delivered(world);
    // The word that the bridge is up went into a conversation a moment ago: its pace is free again.
    await advance(world, 5000);
    const onSlack = threadIn(world.slackChat, DM);
    const onDiscord = threadIn(world.discordChat, MACHINE_CHANNEL);
    for (const index of [1, 2, 3]) {
      void world.slack.outbox.post(onSlack, note(`Slack ${index}`), { durable: true });
      void world.discord.outbox.post(onDiscord, note(`Discord ${index}`), { durable: true });
    }
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, 1999);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(
      world.clock.now() - began,
      2000,
      'one message a second into a conversation, on both chat services at once',
    );
    assert.deepEqual(
      said(world.slackChat, onSlack),
      [1, 2, 3].map((index) => note(`Slack ${index}`)),
    );
    assert.deepEqual(
      said(world.discordChat, onDiscord),
      [1, 2, 3].map((index) => note(`Discord ${index}`)),
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.equal(world.clock.pending(), 0, 'no timer of the runtime is left');
  });

  it('gives what is still to be sent the one time for all fronts together, and no more: two ports that take nothing keep the stop no longer than one', async () => {
    const world = build();
    opened(world);
    await delivered(world);
    await advance(world, 5000);
    const onSlack = threadIn(world.slackChat, DM);
    const onDiscord = threadIn(world.discordChat, MACHINE_CHANNEL);
    // Neither chat service takes anything: a request to either never comes back.
    world.slackChat.latencyMs = 10 * 60_000;
    world.discordChat.latencyMs = 10 * 60_000;
    const first = [
      world.slack.outbox.post(onSlack, note('Slack 1'), { durable: true }),
      world.discord.outbox.post(onDiscord, note('Discord 1'), { durable: true }),
    ];
    void world.slack.outbox.post(onSlack, note('Slack 2'), { durable: true });
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(
      world.clock.now() - began,
      SHUTDOWN_SEND_MS,
      'the time is one for the machine, not one for each front',
    );
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      [note('Slack 1'), note('Discord 1'), note('Slack 2')],
      'what did not leave is kept for the next run',
    );
    for (const outcome of first) assert.equal((await settledBy(outcome)).done, true);
    assert.equal(world.clock.pending(), 2, 'only the two requests the ports never answered are left');
  });

  it('does not wait for a front that was never opened, and lets nothing of it leave', async () => {
    const world = build({
      left: (store) => {
        store.putPendingPost({
          id: 'post-discord',
          to: { channel: MACHINE_CHANNEL },
          item: note('Still to be said.'),
          createdAt: 0,
        });
      },
    });
    await world.runtime.recover();
    world.slack.open(SLACK_IDENTITY, world.slackChat);
    const onSlack = threadIn(world.slackChat, DM);
    for (const index of [1, 2])
      void world.slack.outbox.post(onSlack, note(`Slack ${index}`), { durable: true });
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, 1000);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, 1000);
    assert.deepEqual(said(world.slackChat, onSlack), [note('Slack 1'), note('Slack 2')]);
    assert.deepEqual(world.discordChat.calls(), []);
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.id),
      ['post-discord'],
    );
    assert.equal(world.clock.pending(), 0);
  });

  it('closes the bridge of every front', async () => {
    const world = build();
    const { onSlack, onDiscord } = opened(world);
    world.runtime.close();
    await assert.rejects(onSlack.handle(world.onSlack('!version')), /the bridge is closed/);
    await assert.rejects(onDiscord.handle(world.onDiscord('!version')), /the bridge is closed/);
    assert.equal(await world.runtime.stop(), 0);
  });

  /** What the port of a chat service answers that no longer accepts the app: its token was reset. */
  const refusesTheApp = (): ChatError => new ChatError('unauthorized', 'the chat service refused the app');

  /**
   * A machine of both whose fronts are open and at rest, with a thread of the owner on each chat
   * service, and one message that the port of the other chat service has just refused to take
   * from an app it no longer accepts: the message waits in its outbox to be tried again.
   */
  const oneRefused = async () => {
    const world = build();
    opened(world);
    await delivered(world);
    await advance(world, 5000);
    const onSlack = threadIn(world.slackChat, DM);
    const onDiscord = threadIn(world.discordChat, MACHINE_CHANNEL);
    world.discordChat.failNext('post', refusesTheApp());
    void world.discord.outbox.post(onDiscord, note('Still to be said.'), { durable: true });
    await advance(world, 0);
    assert.equal(world.discordChat.pendingFailures(), 0, 'the port was asked, and refused');
    assert.deepEqual(said(world.discordChat, onDiscord), []);
    return { world, onSlack, onDiscord };
  };

  it('does not wait for a front that is set aside and cannot send, because its chat service refused the app the last time it was asked: the stop is through when the other front has sent what it had, and what the front that is set aside has to say stays in the store', async () => {
    const { world, onSlack, onDiscord } = await oneRefused();
    world.discord.setAside();
    for (const index of [1, 2]) {
      void world.slack.outbox.post(onSlack, note(`Slack ${index}`), { durable: true });
    }
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, 999);
    assert.equal((await settledBy(stopping)).done, false, 'the front that can send is waited for');
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, 1000, 'and the one that cannot send is not');
    assert.deepEqual(said(world.slackChat, onSlack), [note('Slack 1'), note('Slack 2')]);
    assert.deepEqual(said(world.discordChat, onDiscord), []);
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      [note('Still to be said.')],
      'what it had to say is kept for the next run',
    );
    assert.equal(world.clock.pending(), 0, 'no timer of the runtime is left');
  });

  it('waits for a front whose chat service refused the app while that front is not set aside: nothing says that its connection is gone for good, and it gets the time a stop gives', async () => {
    const { world } = await oneRefused();
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, SHUTDOWN_SEND_MS);
    assert.equal(world.store.listPendingPosts().length, 1);
  });

  it('waits for a front that is set aside while its chat service takes what it sends: what its stopped tasks have to say leaves in the time of the stop, as of any front', async () => {
    const world = build();
    opened(world);
    await delivered(world);
    await advance(world, 5000);
    const onDiscord = threadIn(world.discordChat, MACHINE_CHANNEL);
    world.discord.setAside();
    for (const index of [1, 2, 3]) {
      void world.discord.outbox.post(onDiscord, note(`Discord ${index}`), { durable: true });
    }
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, 1999);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, 2000);
    assert.deepEqual(
      said(world.discordChat, onDiscord),
      [1, 2, 3].map((index) => note(`Discord ${index}`)),
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('waits for a front that is set aside once its chat service takes what it sends again: the port that had refused the app took the next request, and what the front has to say leaves in the time of the stop', async () => {
    const { world, onDiscord } = await oneRefused();
    world.discord.setAside();
    // The outbox asks again five minutes after the refusal, and the port takes the message now.
    await advance(world, 300_000);
    assert.deepEqual(said(world.discordChat, onDiscord), [note('Still to be said.')]);
    await advance(world, 5000);
    for (const index of [1, 2]) {
      void world.discord.outbox.post(onDiscord, note(`Discord ${index}`), { durable: true });
    }
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, 1000);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, 1000);
    assert.deepEqual(said(world.discordChat, onDiscord), [
      note('Still to be said.'),
      note('Discord 1'),
      note('Discord 2'),
    ]);
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('waits again for a front that came back: opened with the port of a new connection it is a front like any other, what its chat service had refused leaves when its outbox asks again, and a stop gives it its time', async () => {
    const { world, onDiscord } = await oneRefused();
    world.discord.setAside();
    const again = world.discord.open(DISCORD_IDENTITY, world.discordChat);
    // The outbox asks again by its own rules: five minutes after a chat service refused the app.
    await advance(world, 299_000);
    assert.deepEqual(said(world.discordChat, onDiscord), []);
    await advance(world, 1000);
    assert.deepEqual(said(world.discordChat, onDiscord), [note('Still to be said.')]);
    const command = world.onDiscord('!version');
    await again.handle(command);
    await delivered(world);
    assert.equal(said(world.discordChat, command).length, 1, 'its new bridge takes events');

    // Its chat service takes nothing for a while: the stop waits for it all the same.
    world.discordChat.latencyMs = 10 * 60_000;
    void world.discord.outbox.post(onDiscord, note('Said after the return.'), { durable: true });
    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false);
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, SHUTDOWN_SEND_MS);
  });

  it('waits for a front that came back although its chat service refuses the app again, for as long as that front is not set aside again', async () => {
    const { world, onDiscord } = await oneRefused();
    world.discord.setAside();
    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await advance(world, 300_000);
    assert.deepEqual(said(world.discordChat, onDiscord), [note('Still to be said.')]);
    world.discordChat.failNext('post', refusesTheApp());
    void world.discord.outbox.post(onDiscord, note('Refused after the return.'), { durable: true });
    await advance(world, 1000);
    assert.equal(world.discordChat.pendingFailures(), 0, 'the port was asked, and refused');

    const began = world.clock.now();
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS - 1);
    assert.equal((await settledBy(stopping)).done, false, 'a front that is not set aside gets its time');
    await advance(world, 1);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.equal(world.clock.now() - began, SHUTDOWN_SEND_MS);
  });

  it('waits for a front that is set aside again before the port of its new connection has answered anything: what the connection before refused says nothing of the new one', async () => {
    const { world } = await oneRefused();
    world.discord.setAside();
    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    world.discord.setAside();
    // In a thread of its own: what the port refused before holds back what stands behind it in its thread.
    const other = threadIn(world.discordChat, MACHINE_CHANNEL);
    for (const index of [1, 2]) {
      void world.discord.outbox.post(other, note(`Discord ${index}`), { durable: true });
    }
    const stopping = world.runtime.stop();
    await advance(world, SHUTDOWN_SEND_MS);
    assert.deepEqual(await settledBy(stopping), { done: true, value: 0 });
    assert.deepEqual(said(world.discordChat, other), [note('Discord 1'), note('Discord 2')]);
  });

  it('does not wait for a front that was set aside again after it came back, once its chat service refuses the app again', async () => {
    const { world, onDiscord } = await oneRefused();
    world.discord.setAside();
    world.discord.open(DISCORD_IDENTITY, world.discordChat);
    await advance(world, 300_000);
    assert.deepEqual(said(world.discordChat, onDiscord), [note('Still to be said.')]);

    // A front that came back can send: set aside then, it is waited for.
    world.discord.setAside();
    world.discordChat.failNext('post', refusesTheApp());
    void world.discord.outbox.post(onDiscord, note('Said when it was lost again.'), { durable: true });
    await advance(world, 1000);
    assert.equal(world.discordChat.pendingFailures(), 0);
    const began = world.clock.now();
    assert.equal(await world.runtime.stop(), 0);
    assert.equal(world.clock.now() - began, 0, 'the stop waits for nothing');
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.item),
      [note('Said when it was lost again.')],
    );
  });
});

// ----------------------------------------------------------------------------- the log, and the
// outbox a test watches

describe('createRuntime, what a front is handed on a machine of both chat services', QUICK, () => {
  it('names the chat service in every line the outbox and the bridge of a front write into the log, and in no line of the runner', async () => {
    const world = build({
      left: (store, { home, clock, discordChat }) => {
        const root = discordChat.userMessage({ channel: MACHINE_CHANNEL }, 'a task of the run before');
        store.putSession(
          leftSession(home, 's-left', { channel: MACHINE_CHANNEL, threadTs: root.ts }, clock.now(), {
            phase: 'running',
          }),
        );
      },
    });
    world.driver.script(plainAnswer('Done.'));
    await world.runtime.recover();
    const { onSlack, onDiscord } = opened(world);
    await onSlack.handle(world.onSlack('scratch: please look at the notes of this project'));
    await onDiscord.handle(world.onDiscord('scratch: please look at the notes of this project'));
    await onSlack.handle(world.onSlack('scratch: says a stranger', { userId: 'U0000000009' }));
    await onDiscord.handle(world.onDiscord('scratch: says a stranger', { userId: '100000000000000209' }));
    void world.slack.outbox.post({ channel: 'U0000000001' }, note('To a place that is none.'));
    await delivered(world);

    const by = (prefix: string): (string | undefined)[] => [
      ...new Set(
        world.log
          .filter((entry) => entry.message.startsWith(prefix))
          .map((entry) => entry.fields?.service as string | undefined),
      ),
    ];
    assert.deepEqual(by('bridge: ').sort(), ['discord', 'slack']);
    assert.deepEqual(by('outbox: '), ['slack']);
    const runner = world.log.filter((entry) => !/^(bridge|outbox): /.test(entry.message));
    assert.ok(runner.some((entry) => entry.message.startsWith('a session that was at work')));
    assert.deepEqual(
      runner.filter((entry) => entry.fields !== undefined && 'service' in entry.fields),
      [],
    );
    // Each line of a front names the chat service whose event or whose message it is about.
    for (const entry of world.log.filter((each) => each.message.startsWith('bridge: a task was started'))) {
      assert.equal(entry.fields?.service, entry.fields?.channel === DM ? 'slack' : 'discord');
    }
  });

  it('wraps the outbox of each front before anything uses it, and says which chat service it is the outbox of', async () => {
    const wrapped: [string, Outbox][] = [];
    const posted: string[] = [];
    const world = build({
      left: (store) => store.setValue(OWNER_DM_KEY, DM),
      parts: {
        wrapOutbox: (outbox, service) => {
          const wrapper = Object.assign(Object.create(outbox) as Outbox, {
            post: (...call: Parameters<Outbox['post']>) => {
              posted.push(`${service} ${call[1].kind}`);
              return outbox.post(...call);
            },
          });
          wrapped.push([service, wrapper]);
          return wrapper;
        },
      },
    });
    assert.deepEqual(
      wrapped.map(([service]) => service),
      ['slack', 'discord'],
    );
    assert.deepEqual(
      world.runtime.fronts.map((front) => front.outbox),
      wrapped.map(([, wrapper]) => wrapper),
    );
    world.driver.script(plainAnswer('Done.'));
    const { onSlack, onDiscord } = opened(world);
    assert.deepEqual(
      posted,
      ['slack card', 'discord card'],
      'the news of the start is posted through the wrapper',
    );
    await onSlack.handle(world.onSlack('!version'));
    await onDiscord.handle(world.onDiscord('scratch: please look at the notes of this project'));
    await delivered(world);
    assert.deepEqual(posted.slice(0, 3), ['slack card', 'discord card', 'slack markdown']);
    assert.ok(
      posted.filter((line) => line.startsWith('discord ')).length > 2,
      'the runner posts through the wrapper of the front',
    );
  });
});

// ----------------------------------------------------------------------------- who makes the views

describe('the views of core/front.ts', () => {
  const ROOT = join(import.meta.dirname, '..', '..');

  function sourceFiles(directory = 'src'): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
      const path = posix.join(directory, entry.name);
      if (entry.isDirectory()) files.push(...sourceFiles(path));
      else if (entry.name.endsWith('.ts')) files.push(path);
    }
    return files.sort();
  }

  it('are made by the runtime and by no other module under src/, and so is what a front is told of the other chat services', () => {
    for (const name of ['ownSessions', 'ownStore', 'elsewhereOf']) {
      const naming = sourceFiles().filter((file) =>
        new RegExp(`\\b${name}\\b`).test(readFileSync(join(ROOT, file), 'utf8')),
      );
      assert.deepEqual(naming, ['src/core/front.ts', 'src/runtime.ts'], name);
    }
  });
});
