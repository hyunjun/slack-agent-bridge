/**
 * The chat services of a machine as `chatsOf` names them (`src/chat.ts`): one or both, Slack
 * first, each what it is on a machine of its own. And whose a place is on a machine of several
 * (`ownerOfPlace`): the chat service that names the conversation, and for every other place the
 * one that names none. What that rests on is held here as well: the one conversation Discord
 * names is the channel every place of its adapter stands under, and neither connection sends a
 * request for a place of the other. What `chatOf` makes of a configuration of one chat service
 * is held by `test/unit/chat.test.ts`.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { findMessage, findTarget, isDiscordId, nameMessage } from '../../src/adapters/discord-place.ts';
import {
  type ChatConnection,
  type ChatService,
  type ConnectedBot,
  chatOf,
  chatsOf,
  ownerOfPlace,
} from '../../src/chat.ts';
import type { BothConfig, DiscordConfig, SlackConfig } from '../../src/config.ts';
import { CHAT_SERVICES, parseConfig } from '../../src/config.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Outgoing } from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// Two connections are made here from the real adapters and never started. Were one to ask
// anything, it would ask this machine and nobody else: every other connection is refused.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
});

// ----------------------------------------------------------------------------- who and where

/** A machine of Slack: the workspace, the owner, and the bot and the app the connection names. */
const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const SLACK_BOT = 'U0000000002';
const APP = 'A0000000001';

/** A machine of Discord: the owner's server, the machine channel, the owner, the application and its bot. */
const SERVER = '100000000000000201';
const MACHINE_CHANNEL = '100000000000000202';
const OWNER = '100000000000000203';
const APPLICATION = '100000000000000204';
const BOT = '100000000000000205';
const OTHER_CHANNEL = '100000000000000209';

const HOME = '/Users/you';

/** Assembled at run time: no token-shaped literal in this file. */
const TOKEN = ['a', 'token', 'of', 'a', 'bot', 'that', 'no', 'error', 'may', 'hold'].join('-');

/** A test here waits for the event loop, and once for two adapters to be loaded. */
const QUICK = { timeout: 30_000 };

function shared(): Record<string, unknown> {
  return {
    machine: { name: 'services-machine' },
    defaults: { agent: 'claude', project: 'scratch' },
    projects: { scratch: { path: '~/work/scratch' } },
    agents: { claude: { model: 'services-model', region: 'us-east-1' } },
  };
}

const SLACK_SECTION = { teamId: TEAM, ownerUserId: SLACK_OWNER };
const DISCORD_SECTION = {
  guildId: SERVER,
  channelId: MACHINE_CHANNEL,
  ownerUserId: OWNER,
  applicationId: APPLICATION,
};

function slackConfig(): SlackConfig {
  return parseConfig({ ...shared(), slack: SLACK_SECTION }, { home: HOME });
}

function discordConfig(section: Record<string, string> = DISCORD_SECTION): DiscordConfig {
  return parseConfig({ ...shared(), discord: section }, { home: HOME }, ['discord']);
}

/** A configuration of both chat services, put together from the two that are read. */
function bothConfig(): BothConfig {
  return { ...slackConfig(), discord: discordConfig().discord };
}

/** The same, with its section of Discord written in front of its section of Slack. */
function bothConfigDiscordFirst(): BothConfig {
  const { slack, ...rest } = slackConfig();
  return { discord: discordConfig().discord, slack, ...rest };
}

/** Bots a connection can name: the configured one of each chat service, and ones that are not. */
const BOTS: readonly ConnectedBot[] = [
  { teamId: TEAM, appId: APP, botUserId: SLACK_BOT },
  { teamId: 'T0000000002', appId: APP, botUserId: SLACK_BOT },
  { teamId: SERVER, appId: APPLICATION, botUserId: BOT },
  { teamId: SERVER, appId: '100000000000000208', botUserId: BOT },
  { teamId: '', appId: '', botUserId: '' },
];

/** What a secrets file can hold, for the connection of either chat service. */
const SECRETS: readonly Readonly<Record<string, string>>[] = [
  {},
  { SLACK_BOT_TOKEN: TOKEN },
  { SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: TOKEN },
  { DISCORD_BOT_TOKEN: '' },
  { DISCORD_BOT_TOKEN: TOKEN },
  { SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: TOKEN, DISCORD_BOT_TOKEN: TOKEN },
];

/** What a call comes to: what it returns, or the message of what it throws. */
function outcome(call: () => unknown): unknown {
  try {
    const returned = call();
    return typeof returned === 'function' ? 'a function' : returned;
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Everything a chat service says without connecting: its members that are values, whom it
 * obeys for each of `BOTS`, and whether it makes a connection from each of `SECRETS`.
 */
function said(service: ChatService): Record<string, unknown> {
  return {
    name: service.name,
    shown: service.shown,
    conversations: service.conversations,
    profile: service.profile,
    secretsFile: service.secretsFile,
    ownerUserId: service.ownerUserId,
    ownerChannel: service.ownerChannel,
    ownerOf: BOTS.map((bot) => outcome(() => service.ownerOf(bot))),
    connector: SECRETS.map((secrets) => outcome(() => service.connector(secrets, '/config/secrets.env'))),
  };
}

// ----------------------------------------------------------------------------- chatsOf

describe('chatsOf', () => {
  it('names the one chat service of a configuration of one, as chatOf names it', () => {
    for (const config of [slackConfig(), discordConfig()]) {
      const services = chatsOf(config);
      assert.equal(services.length, 1);
      assert.deepEqual(said(services[0] as ChatService), said(chatOf(config)));
    }
    assert.deepEqual(
      chatsOf(slackConfig()).map((service) => service.name),
      ['slack'],
    );
    assert.deepEqual(
      chatsOf(discordConfig()).map((service) => service.name),
      ['discord'],
    );
  });

  it('names both chat services of a configuration of both, in the order of CHAT_SERVICES, whatever the order of its sections', () => {
    for (const config of [bothConfig(), bothConfigDiscordFirst()]) {
      assert.deepEqual(
        chatsOf(config).map((service) => service.name),
        [...CHAT_SERVICES],
      );
    }
    assert.deepEqual(Object.keys(bothConfigDiscordFirst()).slice(0, 2), ['discord', 'slack']);
  });

  it('makes each chat service of a configuration of both what it is on a machine of its own', () => {
    for (const config of [bothConfig(), bothConfigDiscordFirst()]) {
      const [slack, discord] = chatsOf(config);
      assert.ok(slack !== undefined && discord !== undefined);
      assert.deepEqual(said(slack), said(chatOf(slackConfig())));
      assert.deepEqual(said(discord), said(chatOf(discordConfig())));
      // Each has its own chat profile, its own secrets file and its own owner.
      assert.equal(slack.profile, slackProfile);
      assert.equal(discord.profile, discordProfile);
      assert.deepEqual([slack.secretsFile, discord.secretsFile], ['slack.env', 'discord.env']);
      assert.deepEqual([slack.ownerUserId, discord.ownerUserId], [SLACK_OWNER, OWNER]);
    }
  });

  it('names as its first the chat service chatOf names: the one of a configuration of one, and Slack of a configuration of both', () => {
    for (const config of [slackConfig(), discordConfig(), bothConfig(), bothConfigDiscordFirst()]) {
      assert.deepEqual(said(chatOf(config)), said(chatsOf(config)[0] as ChatService));
    }
    assert.equal(chatOf(bothConfig()).name, 'slack');
    assert.equal(chatOf(bothConfigDiscordFirst()).name, 'slack');
  });

  it('shows each chat service by the name the owner reads', () => {
    assert.deepEqual(
      chatsOf(bothConfig()).map((service) => [service.name, service.shown]),
      [
        ['slack', 'Slack'],
        ['discord', 'Discord'],
      ],
    );
    assert.equal(chatOf(slackConfig()).shown, 'Slack');
    assert.equal(chatOf(discordConfig()).shown, 'Discord');
  });

  it('names the one conversation Discord acts in, the machine channel of the configuration, and none of Slack, whose conversations are learned from its events', () => {
    const [slack, discord] = chatsOf(bothConfig());
    assert.equal(slack?.conversations, undefined);
    assert.deepEqual(discord?.conversations, [MACHINE_CHANNEL]);
    assert.ok(Object.isFrozen(discord?.conversations), 'nobody adds a conversation to it');
    // It is the conversation the bridge speaks to the owner in outside a task.
    assert.deepEqual(discord?.conversations, [discord?.ownerChannel]);
    assert.equal(chatOf(slackConfig()).conversations, undefined);
    const elsewhere = chatOf(discordConfig({ ...DISCORD_SECTION, channelId: OTHER_CHANNEL }));
    assert.deepEqual(elsewhere.conversations, [OTHER_CHANNEL]);
  });

  it('hands out a list of its own each time', () => {
    const config = bothConfig();
    const first = chatsOf(config);
    first.length = 0;
    assert.equal(chatsOf(config).length, 2);
  });
});

// ----------------------------------------------------------------------------- whose a place is

/** A chat service as `ownerOfPlace` reads one: its name, and the conversations it names. */
function serviceNaming(name: string, conversations: readonly string[] | undefined): ChatService {
  return { ...chatOf(slackConfig()), shown: name, conversations };
}

/** Numbers from 0 up to 1 that are the same for the same seed, so a run that fails can be run again. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A text of `length` characters of `alphabet`, by chance. */
function textOf(random: () => number, alphabet: string, length: number): string {
  let text = '';
  for (let left = length; left > 0; left -= 1)
    text += alphabet.charAt(Math.floor(random() * alphabet.length));
  return text;
}

const DIGITS = '0123456789';
const CAPITALS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** An id as Discord makes one, by chance: 17 to 20 digits, the first of them no zero. */
function discordId(random: () => number): string {
  return `${1 + Math.floor(random() * 9)}${textOf(random, DIGITS, 16 + Math.floor(random() * 4))}`;
}

/** The id of a conversation as Slack makes one, by chance: a channel, a direct message or a group. */
function slackConversation(random: () => number): string {
  return `${'CDG'.charAt(Math.floor(random() * 3))}${textOf(random, CAPITALS, 8 + Math.floor(random() * 4))}`;
}

/**
 * A place as anything may name one, by chance: an id of either chat service, the machine channel,
 * something close to it, or neither.
 */
function anyPlace(random: () => number): string {
  const pick = random();
  if (pick < 0.3) return slackConversation(random);
  if (pick < 0.55) return discordId(random);
  if (pick < 0.7) return MACHINE_CHANNEL;
  if (pick < 0.8) {
    const close = [
      ` ${MACHINE_CHANNEL}`,
      `${MACHINE_CHANNEL} `,
      `${MACHINE_CHANNEL}0`,
      MACHINE_CHANNEL.slice(1),
      MACHINE_CHANNEL.slice(0, -1),
      `0${MACHINE_CHANNEL}`,
      `${MACHINE_CHANNEL}:${MACHINE_CHANNEL}`,
      `C${MACHINE_CHANNEL}`,
      `${MACHINE_CHANNEL}\n`,
    ];
    return close[Math.floor(random() * close.length)] ?? '';
  }
  return textOf(random, 'CDGUW0123456789:. \n-_abc', Math.floor(random() * 24));
}

/** The id of a conversation as the Slack adapter takes one for a place it may write to. */
const SLACK_PLACE = /^[CDG][A-Z0-9]+$/;

describe('ownerOfPlace', () => {
  const none = serviceNaming('none', undefined);
  const alsoNone = serviceNaming('also none', undefined);
  const x = serviceNaming('x', ['X']);
  const y = serviceNaming('y', ['Y']);
  const xAndZ = serviceNaming('x and z', ['X', 'Z']);
  const nothing = serviceNaming('names an empty list', []);

  /** Places that are the conversation of nobody in the table below. */
  const OTHER_PLACES = [
    '',
    'x',
    'X ',
    ' X',
    'XX',
    'C0000000001',
    'D0000000001',
    MACHINE_CHANNEL,
    'undefined',
  ];

  /** The chat services of a machine, a place, and the one it belongs to. */
  const TABLE: readonly (readonly [
    what: string,
    services: readonly ChatService[],
    place: string,
    owner: ChatService,
  ])[] = [
    ['one that names none: its only chat service', [none], 'X', none],
    ['one that names its own: the conversation it names', [x], 'X', x],
    ['one that names its own: every other place as well, for there is no other', [x], 'Q', x],
    ['two, the second names it', [none, x], 'X', x],
    ['two, the first names it', [x, none], 'X', x],
    ['two, both name theirs: the first conversation', [x, y], 'X', x],
    ['two, both name theirs: the second conversation', [x, y], 'Y', y],
    ['two that name the same conversation: the first of them', [x, xAndZ], 'X', x],
    ['two that name the same conversation, the other way round', [xAndZ, x], 'X', xAndZ],
    ['one of several conversations a chat service names', [none, xAndZ], 'Z', xAndZ],
    ['three, the third names it', [none, x, y], 'Y', y],
    ['three, the first names it', [y, none, x], 'Y', y],
  ];

  it('gives a place to the chat service that names its conversation', () => {
    for (const [what, services, place, owner] of TABLE) {
      assert.equal(ownerOfPlace(services)(place), owner, what);
    }
  });

  it('gives every other place to the first chat service that names none of its own', () => {
    const rest: readonly (readonly [what: string, services: readonly ChatService[], owner: ChatService])[] = [
      ['one that names none', [none], none],
      ['the first of two names none', [none, x], none],
      ['the second of two names none', [x, none], none],
      ['two name none: the first of them', [none, alsoNone], none],
      ['two name none, behind one that names its own', [x, alsoNone, none], alsoNone],
      ['the third of three names none', [x, y, none], none],
    ];
    for (const [what, services, owner] of rest) {
      const ownerAt = ownerOfPlace(services);
      for (const place of OTHER_PLACES)
        assert.equal(ownerAt(place), owner, `${what}: ${JSON.stringify(place)}`);
    }
  });

  it('gives every other place to the first of all where every chat service names its own', () => {
    const rest: readonly (readonly [what: string, services: readonly ChatService[], owner: ChatService])[] = [
      ['one that names its own', [x], x],
      ['two that name theirs', [x, y], x],
      ['two that name theirs, the other way round', [y, x], y],
      ['one that names an empty list: it names its own, and they are none', [nothing], nothing],
      ['an empty list behind one that names its own', [x, nothing], x],
    ];
    for (const [what, services, owner] of rest) {
      const ownerAt = ownerOfPlace(services);
      for (const place of OTHER_PLACES)
        assert.equal(ownerAt(place), owner, `${what}: ${JSON.stringify(place)}`);
    }
  });

  it('answers with one of the chat services it was handed, the very object, for whatever it is asked', () => {
    const services = [none, x, y];
    const ownerAt = ownerOfPlace(services);
    const asked: unknown[] = ['X', 'Y', '', 'Q', undefined, null, 7, {}, ['X'], Symbol('X')];
    for (const place of asked) {
      const owner = ownerAt(place as string);
      assert.ok(services.includes(owner), String(place));
    }
    assert.equal(ownerAt(['X'] as unknown as string), none, 'a list that holds a conversation is none');
  });

  it('has no answer for a machine without a chat service', () => {
    assert.throws(
      () => ownerOfPlace([]),
      (error: unknown) =>
        error instanceof Error && error.message === 'a machine has at least one chat service',
    );
  });

  it('gives the machine channel of the configuration to Discord and every other place to Slack, on a machine of both', () => {
    for (const config of [bothConfig(), bothConfigDiscordFirst()]) {
      const services = chatsOf(config);
      const [slack, discord] = services;
      assert.ok(slack !== undefined && discord !== undefined);
      const ownerAt = ownerOfPlace(services);
      assert.equal(ownerAt(MACHINE_CHANNEL), discord);
      for (const place of ['D0000000001', 'C0000000001', 'G0000000001', OTHER_CHANNEL, SERVER, OWNER, '']) {
        assert.equal(ownerAt(place), slack, JSON.stringify(place));
      }
    }
  });

  it('gives every place exactly one chat service, through 20000 generated places: Discord for the machine channel and for nothing else', () => {
    const random = seeded(20_261_211);
    const services = chatsOf(bothConfig());
    const [slack, discord] = services;
    assert.ok(slack !== undefined && discord !== undefined);
    const ownerAt = ownerOfPlace(services);
    const counted = { slack: 0, discord: 0 };
    for (let round = 0; round < 20_000; round += 1) {
      const place = anyPlace(random);
      const owner = ownerAt(place);
      assert.equal(owner, place === MACHINE_CHANNEL ? discord : slack, JSON.stringify(place));
      counted[owner.name] += 1;
      // A place the adapter of one chat service may write to is never the other's.
      if (SLACK_PLACE.test(place)) assert.equal(owner, slack, JSON.stringify(place));
      if (findTarget(MACHINE_CHANNEL, { channel: place }) !== undefined) {
        assert.equal(owner, discord, JSON.stringify(place));
      }
    }
    assert.ok(counted.slack > 5000 && counted.discord > 1000, JSON.stringify(counted));
  });
});

// ----------------------------------------------------------------------------- what the rule rests on

describe('the conversation Discord names', () => {
  const discord = chatsOf(bothConfig())[1] as ChatService;
  const [conversation = ''] = discord.conversations ?? [];

  it('is an id of Discord, which no conversation of Slack can be', () => {
    assert.equal(conversation, MACHINE_CHANNEL);
    assert.equal(isDiscordId(conversation), true);
    assert.doesNotMatch(conversation, SLACK_PLACE);
  });

  it('is the channel every place of its adapter stands under, through 20000 generated messages and threads', () => {
    const random = seeded(20_261_212);
    let named = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const messageId = discordId(random);
      const threadId = random() < 0.5 ? undefined : discordId(random);
      const message = nameMessage(conversation, { messageId, threadId });
      if (message === undefined) continue;
      named += 1;
      // Every message the adapter hands on, and every place it answers a post with, is below it.
      assert.equal(message.ref.channel, conversation);
      assert.notEqual(findMessage(conversation, message.ref), undefined);
      const thread = { channel: message.ref.channel, threadTs: message.threadTs ?? message.ref.ts };
      assert.notEqual(findTarget(conversation, thread), undefined);
      // The same names below another channel are places of nobody.
      const other = random() < 0.5 ? discordId(random) : slackConversation(random);
      if (other === conversation) continue;
      assert.equal(findMessage(conversation, { ...message.ref, channel: other }), undefined);
      assert.equal(findTarget(conversation, { ...thread, channel: other }), undefined);
      assert.equal(findTarget(conversation, { channel: other }), undefined);
    }
    assert.ok(named > 19_000, `only ${named} messages were named`);
  });
});

describe('the connections of a machine of both', QUICK, () => {
  const quiet = { info() {}, warn() {}, error() {} };
  /**
   * Nobody listens there: a request that was made all the same would fail as one the service did
   * not answer.
   */
  const nobody = { slackApiUrl: 'http://127.0.0.1:9/api/', discordRestBaseUrl: 'http://127.0.0.1:9/api/v10' };
  const message: Outgoing = { kind: 'markdown', text: 'A word of the bridge.' };
  const file = { name: 'answer.md', content: 'A word of the bridge.' };

  /** The connection of a chat service, made as the daemon makes it and never started. */
  async function connectionOf(service: ChatService): Promise<ChatConnection> {
    const secrets: Readonly<Record<string, string>> =
      service.name === 'slack'
        ? { SLACK_BOT_TOKEN: TOKEN, SLACK_APP_TOKEN: TOKEN }
        : { DISCORD_BOT_TOKEN: TOKEN };
    const connect = service.connector(secrets, `/config/${service.secretsFile}`);
    return connect({ logger: quiet, onInbound: async () => {}, onConnection() {}, overrides: nobody });
  }

  /**
   * A message and a thread as each chat service names one: the conversation is all that is wrong
   * with a place below.
   */
  const NAMED = { slack: '1700000000.000100', discord: '100000000000000301' } as const;

  /** The four operations of a connection for one conversation, at its top and in a thread of it. */
  function requestsFor(connection: ChatConnection, channel: string, threadTs: string): Promise<unknown>[] {
    const { chat } = connection;
    return [
      chat.post({ channel }, message),
      chat.post({ channel, threadTs }, message),
      chat.update({ channel, ts: threadTs }, message),
      chat.react({ channel, ts: threadTs }, 'eyes'),
      chat.upload({ channel }, file),
      chat.upload({ channel, threadTs }, file),
    ];
  }

  /** How each request ended: the code of the `ChatError` it was refused with. */
  async function refusals(requests: Promise<unknown>[]): Promise<unknown[]> {
    return Promise.all(
      requests.map((request) =>
        request.then(
          () => 'sent',
          (error: unknown) => (error instanceof ChatError ? error.code : error),
        ),
      ),
    );
  }

  it('refuse a request for a place of the other chat service before any request is made: Slack one for the machine channel, Discord one for any other conversation', async () => {
    const [slack, discord] = chatsOf(bothConfig());
    assert.ok(slack !== undefined && discord !== undefined);
    const ofSlack = await connectionOf(slack);
    const ofDiscord = await connectionOf(discord);
    try {
      const every = Array.from({ length: 6 }, () => 'rejected');
      assert.deepEqual(await refusals(requestsFor(ofSlack, MACHINE_CHANNEL, NAMED.slack)), every);
      for (const channel of ['D0000000001', 'C0000000001', 'G0000000001', OTHER_CHANNEL, SERVER, '']) {
        assert.deepEqual(
          await refusals(requestsFor(ofDiscord, channel, NAMED.discord)),
          every,
          JSON.stringify(channel),
        );
      }
    } finally {
      await ofSlack.stop();
      await ofDiscord.stop();
    }
  });
});
