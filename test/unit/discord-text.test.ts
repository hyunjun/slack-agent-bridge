import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect, isDeepStrictEqual } from 'node:util';

import { findMessage, isDiscordId } from '../../src/adapters/discord-place.ts';
import type { ChannelStanding, Known, Listed, Outcome } from '../../src/adapters/discord-text.ts';
import {
  CUSTOM_ID_LENGTH,
  mentionsOf,
  NOT_A_USER,
  packCustomId,
  readChannel,
  readDispatch,
  typedText,
  unpackCustomId,
} from '../../src/adapters/discord-text.ts';
import type { OwnerIdentity } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS } from '../../src/core/renderer.ts';
import type { Intent, RouterContext } from '../../src/core/router.ts';
import { route } from '../../src/core/router.ts';
import type { Inbound, InboundMessage, ThreadRef } from '../../src/core/types.ts';
import type { ChannelPayload, Json, MessagePayload, Person } from '../fakes/fake-discord.ts';
import {
  BUTTON_STYLE,
  CHANNEL_TYPE,
  COMPONENT_TYPE,
  DiscordWorld,
  discordTime,
  FIRST_MADE_ID,
  IDS,
  INTERACTION_TYPE,
  MESSAGE_TYPE,
} from '../fakes/fake-discord.ts';

// Nothing here was recorded from Discord. The events are the ones the stand-in's model sends for
// what a person or the bot does in its one server (test/fakes/fake-discord-world.ts), with
// synthetic ids; what the model does not play (a sticker, a forwarded message, a deletion of
// several messages, a list of threads) is put together here from the documented shape.

/** The moment the clock of every model here stands at. */
const NOW = 1_800_000_000_000;

/** Who may drive the bridge: the owner, in the one server, through the bot's application. */
const OWNER: OwnerIdentity = { teamId: IDS.guild, ownerUserId: IDS.owner, appId: IDS.application };

/** A synthetic id that the model never makes: it counts up from far below these. */
const far = (n: number): string => String(FIRST_MADE_ID + 900_000n + BigInt(n));

const ANOTHER_GUILD = far(1);
const ANOTHER_APPLICATION = far(2);
const A_STICKER = far(3);
const UNKNOWN_CHANNEL = far(4);

// ----------------------------------------------------------------------------- the adapter around the conversion

/** One model of the server, and beside it what an adapter learns and remembers. */
type Bench = {
  world: DiscordWorld;
  known: Known;
  /** What the adapter has learned of channels that are not the machine channel. */
  channels: Map<string, ChannelStanding>;
  /** The authors of the messages it handed on, by the name of the message. */
  authors: Map<string, string>;
  /** The roles it has learned to be other bots' own. */
  otherBotRoles: Set<string>;
  /** Convert one dispatch and do what its requests ask, as the adapter will. */
  take(name: string, data: unknown): Outcome[];
  /** Do something in the model and convert every dispatch Discord sends for it, in order. */
  during(act: () => void): Outcome[];
  /** Look a channel up, as GET /channels/{id} answers, and take what the answer says, as the adapter will. */
  lookUp(channelId: string): Outcome;
};

function bench(): Bench {
  const world = new DiscordWorld({ now: () => NOW });
  const channels = new Map<string, ChannelStanding>();
  const authors = new Map<string, string>();
  const otherBotRoles = new Set<string>();
  const known: Known = {
    guildId: IDS.guild,
    channelId: IDS.channel,
    botUserId: IDS.bot,
    applicationId: IDS.application,
    isOtherBotRole: (roleId) => otherBotRoles.has(roleId),
    standingOf: (channelId) => channels.get(channelId),
    authorOf: (ref) => authors.get(ref.ts),
  };
  const follow = (outcome: Outcome): void => {
    if (outcome.kind === 'channel') channels.set(outcome.channelId, outcome.standing);
    else if (outcome.kind === 'forget') channels.delete(outcome.channelId);
    else if (outcome.kind === 'remember') authors.set(outcome.ref.ts, outcome.userId);
    else if (outcome.kind === 'bot_role') known.botRoleId = outcome.roleId;
    else if (outcome.kind === 'other_bot_role' && outcome.is) otherBotRoles.add(outcome.roleId);
    else if (outcome.kind === 'other_bot_role') otherBotRoles.delete(outcome.roleId);
  };
  const take = (name: string, data: unknown): Outcome[] => {
    const outcomes = readDispatch(name, data, known);
    for (const outcome of outcomes) follow(outcome);
    return outcomes;
  };
  const lookUp = (channelId: string): Outcome => {
    const outcome = readChannel(world.channelWithMember(world.channelOrRefuse(channelId)), known);
    follow(outcome);
    return outcome;
  };
  const during = (act: () => void): Outcome[] => {
    const from = world.emitted.length;
    act();
    return world.emitted.slice(from).flatMap((event) => take(event.t, event.d));
  };
  return { world, known, channels, authors, otherBotRoles, take, during, lookUp };
}

/**
 * The role Discord manages for the other bot of the server, which the adapter learns as that
 * bot's own when Discord tells of it.
 * @returns The id of the role.
 */
function otherBotsRole(b: Bench): string {
  let roleId = '';
  b.during(() => {
    roleId = b.world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot }).id;
  });
  assert.ok(b.otherBotRoles.has(roleId), 'the adapter did not learn the role of the other bot');
  return roleId;
}

/** The bot posts a message, and Discord sends it back: the MESSAGE_CREATE of that message. */
function botPost(b: Bench, channelId: string, body: Json): MessagePayload {
  const message = b.world.createMessage(channelId, b.world.bot, body);
  const event = b.world.emitted.findLast(
    (candidate) => candidate.t === 'MESSAGE_CREATE' && candidate.d.id === message.id,
  );
  assert.ok(event !== undefined);
  return event.d as MessagePayload;
}

/** A card of the bot with one button for each custom_id. */
function card(b: Bench, channelId: string, customIds: readonly string[]): MessagePayload {
  return botPost(b, channelId, {
    content: '**승인이 필요합니다**',
    components: [
      {
        type: COMPONENT_TYPE.ACTION_ROW,
        components: customIds.map((customId, index) => ({
          type: COMPONENT_TYPE.BUTTON,
          style: BUTTON_STYLE.PRIMARY,
          label: `button ${index + 1}`,
          custom_id: customId,
        })),
      },
    ],
  });
}

/**
 * The bot starts the thread of a message at the top of the machine channel, as the adapter does
 * before its first post into it, and the adapter hears what Discord sends for that.
 * @returns The id of the thread, which is the id of the message.
 */
function startThread(b: Bench, message: { id: string }): string {
  b.during(() => {
    b.world.startThreadFromMessage(IDS.channel, message.id, b.world.bot, { name: 'task' });
  });
  return message.id;
}

/** A task of the owner: a message at the top of the machine channel, and its thread. */
function task(b: Bench, text = 'run the tests'): { first: MessagePayload; thread: string } {
  const first = b.world.owner.post(IDS.channel, text);
  b.take('MESSAGE_CREATE', first);
  return { first, thread: startThread(b, first) };
}

// ----------------------------------------------------------------------------- what becomes of an event

/** The message an event was handed on as, when it was handed on as one. */
function messageIn(outcomes: readonly Outcome[]): InboundMessage | undefined {
  for (const outcome of outcomes) if (outcome.kind === 'message') return outcome.message;
  return undefined;
}

function isChange(inbound: Inbound): boolean {
  return (
    inbound.kind === 'message' &&
    (inbound.subtype === 'message_changed' || inbound.subtype === 'message_deleted')
  );
}

/** What is said of a deletion that names no user: the one thing the bridge lets it do. */
const TAKES_BACK = 'allowed to take back what waits';

/**
 * What the bridge does with an event that was handed on: it is allowed, it is allowed as the edit
 * or the deletion of a message the owner wrote (`bridge.ts`, step 5), it is a deletion that names
 * no user, which under the chat profile of Discord may take back a message that waits and do
 * nothing else ("A deletion that names no user"), or it is refused.
 */
function judged(inbound: Inbound): string {
  const verdict = authorize(inbound, OWNER);
  if (verdict.ok) return 'allowed';
  if (verdict.reason === 'subtype' && inbound.kind === 'message' && isChange(inbound)) {
    const { subtype, ...asWritten } = inbound;
    if (authorize(asWritten, OWNER).ok) return `allowed as ${subtype}`;
    const namesNoUser = subtype === 'message_deleted' && inbound.userId === undefined;
    const counts = namesNoUser && !discordProfile.deletionNamesAuthor;
    if (counts && authorize({ ...asWritten, userId: OWNER.ownerUserId }, OWNER).ok) return TAKES_BACK;
  }
  return `refused: ${verdict.reason}`;
}

/** One outcome in a word or two. */
function verdictOf(outcome: Outcome): string {
  switch (outcome.kind) {
    case 'message':
      return judged(outcome.message);
    case 'click':
      return judged(outcome.action);
    case 'nothing':
      return outcome.field === undefined
        ? `nothing: ${outcome.reason}`
        : `nothing: ${outcome.reason} ${outcome.field}`;
    case 'channel':
      return outcome.standing;
    case 'bot_role':
      return outcome.roleId === undefined ? 'no bot role' : 'bot role';
    case 'other_bot_role':
      return outcome.is ? "another bot's role" : "no bot's role any more";
    default:
      return outcome.kind;
  }
}

const verdicts = (outcomes: readonly Outcome[]): string[] => outcomes.map(verdictOf);

/** How the core routes a message for the bot of this machine. */
function routed(message: InboundMessage, owns: (thread: ThreadRef) => boolean = () => false): Intent {
  const ctx: RouterContext = {
    selfUserId: IDS.bot,
    ownsThread: owns,
    boundProject: () => undefined,
    aliases: ['scratch'],
  };
  return route(message, ctx);
}

const ownsEvery = (): boolean => true;

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ----------------------------------------------------------------------------- who wrote it

describe('a new message at the top of the machine channel', () => {
  it('of the owner is handed on as a direct message in the server, with the time it was sent, and remembered', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const outcomes = b.take('MESSAGE_CREATE', sent);
    const ref = { channel: IDS.channel, ts: sent.id };
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref,
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          text: 'run the tests',
          mentions: [],
          hasFiles: false,
          sentAt: NOW,
        },
      },
      { kind: 'remember', ref, userId: IDS.owner },
    ]);
    assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
  });

  it('starts a task in the thread that has the id of the message, as a direct message does', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const message = messageIn(b.take('MESSAGE_CREATE', sent));
    assert.ok(message !== undefined);
    const intent = routed(message);
    assert.equal(intent.kind, 'new_task');
    assert.deepEqual(intent.kind === 'new_task' && intent.thread, {
      channel: IDS.channel,
      threadTs: sent.id,
    });
    assert.equal(intent.kind === 'new_task' && intent.task.prompt, 'run the tests');
    // A command at the top needs no mention either.
    const command = messageIn(b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, '!status')));
    assert.equal(command !== undefined && routed(command).kind, 'command');
  });

  type Writer = {
    who: string;
    send(b: Bench): unknown;
    becomes: string[];
    userId: string;
    botId?: string;
  };

  const anOwnerPost = (b: Bench): MessagePayload => b.world.owner.post(IDS.channel, 'run the tests');

  const writers: Writer[] = [
    {
      who: 'a stranger',
      send: (b) => b.world.stranger.post(IDS.channel, 'run the tests'),
      becomes: ['refused: not_owner', 'remember'],
      userId: IDS.stranger,
    },
    {
      who: 'this bot itself',
      send: (b) => botPost(b, IDS.channel, { content: '작업을 시작합니다' }),
      becomes: ['refused: bot'],
      userId: IDS.bot,
      botId: IDS.bot,
    },
    {
      who: 'this bot itself, in a message that does not mark its author as a bot',
      send: (b) => {
        const echo = botPost(b, IDS.channel, { content: '작업을 시작합니다' });
        return { ...echo, author: { ...echo.author, bot: undefined } };
      },
      becomes: ['refused: bot'],
      userId: IDS.bot,
      botId: IDS.bot,
    },
    {
      who: 'another bot',
      send: (b) => b.world.otherBot.post(IDS.channel, 'run the tests'),
      becomes: ['refused: bot'],
      userId: IDS.otherBot,
      botId: IDS.otherBot,
    },
    {
      who: 'a webhook',
      send: (b) => b.world.webhook.post(IDS.channel, 'deployed'),
      becomes: ['refused: bot'],
      userId: IDS.webhook,
      botId: IDS.webhook,
    },
    {
      who: 'a webhook whose author is not marked as a bot',
      send: (b) => ({ ...anOwnerPost(b), webhook_id: IDS.webhook }),
      becomes: ['refused: bot'],
      userId: IDS.owner,
      botId: IDS.webhook,
    },
    {
      who: 'an application whose author is not marked as a bot',
      send: (b) => ({ ...anOwnerPost(b), application_id: ANOTHER_APPLICATION }),
      becomes: ['refused: bot'],
      userId: IDS.owner,
      botId: ANOTHER_APPLICATION,
    },
    {
      who: 'a webhook of an application: the webhook names it',
      send: (b) => ({ ...anOwnerPost(b), webhook_id: IDS.webhook, application_id: ANOTHER_APPLICATION }),
      becomes: ['refused: bot'],
      userId: IDS.owner,
      botId: IDS.webhook,
    },
    {
      who: 'a bot through its application: the bot names it',
      send: (b) => ({ ...b.world.otherBot.post(IDS.channel, 'pong'), application_id: IDS.otherApplication }),
      becomes: ['refused: bot'],
      userId: IDS.otherBot,
      botId: IDS.otherBot,
    },
    {
      who: 'an author who is marked as no bot',
      send: (b) => {
        const sent = anOwnerPost(b);
        return { ...sent, author: { ...sent.author, bot: false } };
      },
      becomes: ['allowed', 'remember'],
      userId: IDS.owner,
    },
  ];

  for (const { who, send, becomes, userId, botId } of writers) {
    it(`of ${who} is handed on and ${becomes[0]}`, () => {
      const b = bench();
      const outcomes = b.take('MESSAGE_CREATE', send(b));
      assert.deepEqual(verdicts(outcomes), becomes);
      const message = messageIn(outcomes);
      assert.equal(message?.userId, userId);
      assert.equal(message?.botId, botId);
      assert.equal(Object.hasOwn(message ?? {}, 'botId'), botId !== undefined);
      // Only what a person wrote is remembered for the day it is deleted.
      assert.equal(b.authors.size, botId === undefined ? 1 : 0);
    });
  }

  it('of the bot that answers a click names the bot, though the message names its application as well', () => {
    const b = bench();
    const clicked = b.world.owner.click(
      card(b, IDS.channel, ['approval.approve|apr_1']),
      'approval.approve|apr_1',
    );
    const outcomes = b.during(() => {
      b.world.interactionCallback(clicked.id, clicked.token, { type: 4, data: { content: '확인했습니다' } });
    });
    const message = messageIn(outcomes);
    assert.equal(message?.botId, IDS.bot);
    assert.deepEqual(verdicts(outcomes), ['refused: bot']);
  });
});

// ----------------------------------------------------------------------------- what kind of message

describe('the type of a message', () => {
  /**
   * documented: resources/message (Message Types): every type of the table but 0 and 19, and
   * four numbers the table does not hold.
   */
  const OTHER_TYPES = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 32,
    36, 37, 38, 39, 44, 46, 13, 30, 47, 1000,
  ];

  it('makes every message of the owner that is neither plain nor a reply one with a subtype, which authorization refuses', () => {
    const b = bench();
    const seen = OTHER_TYPES.map((type) => {
      const outcomes = b.take(
        'MESSAGE_CREATE',
        b.world.owner.system(IDS.channel, type, { content: 'named' }),
      );
      const message = messageIn(outcomes);
      // Without its subtype the same event is a message of the owner: the subtype is the barrier.
      const withoutSubtype = message === undefined ? undefined : judged({ ...message, subtype: undefined });
      return [type, message?.subtype, verdicts(outcomes), withoutSubtype];
    });
    assert.deepEqual(
      seen,
      OTHER_TYPES.map((type) => [type, `type_${type}`, ['refused: subtype'], 'allowed']),
    );
    assert.equal(b.authors.size, 0, 'a message nobody typed was remembered');
  });

  it('keeps the name the owner gives a thread from being read as a prompt', () => {
    // documented: topics/threads (New Message Types): the content of THREAD_CREATED is the name
    // of the thread, and its author is whoever started the thread.
    const b = bench();
    const first = b.world.owner.post(IDS.channel, 'run the tests');
    const outcomes = b.during(() => {
      b.world.owner.startThread(first, 'delete everything');
    });
    const notice = outcomes.find(
      (outcome) => outcome.kind === 'message' && outcome.message.text === 'delete everything',
    );
    assert.ok(notice?.kind === 'message');
    assert.equal(notice.message.subtype, `type_${MESSAGE_TYPE.THREAD_CREATED}`);
    assert.equal(notice.message.userId, IDS.owner);
    assert.equal(judged(notice.message), 'refused: subtype');
  });

  it('keeps the new name of a thread from being read as a reply in it', () => {
    const b = bench();
    const { thread } = task(b);
    const outcomes = b.during(() => {
      b.world.owner.renameThread(thread, 'another name');
    });
    const renamed = outcomes.find((outcome) => outcome.kind === 'message');
    assert.ok(renamed?.kind === 'message');
    assert.equal(renamed.message.subtype, `type_${MESSAGE_TYPE.CHANNEL_NAME_CHANGE}`);
    assert.equal(renamed.message.threadTs, thread);
    assert.equal(judged(renamed.message), 'refused: subtype');
  });

  it('takes a reply for a new message of a person: at the top it starts a task', () => {
    const b = bench();
    const answer = botPost(b, IDS.channel, { content: '끝났습니다' });
    const reply = b.world.owner.reply(answer, 'now run the linter');
    assert.equal(reply.type, MESSAGE_TYPE.REPLY);
    const outcomes = b.take('MESSAGE_CREATE', reply);
    assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
    const message = messageIn(outcomes);
    assert.ok(message !== undefined);
    assert.equal(message.subtype, undefined);
    // The reply mentions the bot it answers without a token in its text: the bot is addressed.
    assert.deepEqual(
      reply.mentions.map((user) => user.id),
      [IDS.bot],
    );
    assert.deepEqual(message.mentions, [IDS.bot]);
    const intent = routed(message);
    assert.equal(intent.kind === 'new_task' && intent.task.prompt, 'now run the linter');
  });
});

// ----------------------------------------------------------------------------- where it stands

describe('where a message stands', () => {
  it('in a thread below the machine channel it is named by its thread and its id, and belongs to the task of that thread', () => {
    const b = bench();
    const { thread } = task(b);
    const reply = b.world.owner.post(thread, 'and the linter');
    const outcomes = b.take('MESSAGE_CREATE', reply);
    const ref = { channel: IDS.channel, ts: `${thread}:${reply.id}` };
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref,
          threadTs: thread,
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          text: 'and the linter',
          mentions: [],
          hasFiles: false,
          sentAt: NOW,
        },
      },
      { kind: 'remember', ref, userId: IDS.owner },
    ]);
    const message = messageIn(outcomes);
    assert.ok(message !== undefined);
    // The thread is the one the first message of the task started.
    const taskThread = { channel: IDS.channel, threadTs: thread };
    const intent = routed(message, (owned) => isDeepStrictEqual(owned, taskThread));
    assert.deepEqual(intent, {
      kind: 'follow_up',
      thread: taskThread,
      text: 'and the linter',
      attachmentsIgnored: false,
    });
    // The name leads back to the message of Discord.
    assert.deepEqual(findMessage(IDS.channel, message.ref), {
      channelId: thread,
      messageId: reply.id,
      threadId: thread,
    });
  });

  it('in a thread that holds no task it gets the notice a reply gets in a direct message without a session', () => {
    const b = bench();
    let made: ChannelPayload | undefined;
    b.during(() => {
      made = b.world.owner.startThreadWithoutMessage(IDS.channel, 'notes');
    });
    assert.ok(made !== undefined);
    const message = messageIn(b.take('MESSAGE_CREATE', b.world.owner.post(made.id, 'hello?')));
    assert.ok(message !== undefined);
    assert.equal(message.threadTs, made.id);
    assert.deepEqual(routed(message), {
      kind: 'notice',
      thread: { channel: IDS.channel, threadTs: made.id },
      notice: 'no_session',
    });
  });

  it('in a private thread below the machine channel it is handed on like one in a public thread', () => {
    const b = bench();
    let made: ChannelPayload | undefined;
    b.during(() => {
      made = b.world.owner.startThreadWithoutMessage(IDS.channel, 'notes', { private: true });
    });
    assert.equal(made?.type, CHANNEL_TYPE.PRIVATE_THREAD);
    const outcomes = b.take('MESSAGE_CREATE', b.world.owner.post(made?.id ?? '', 'hello?'));
    assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
  });

  type Elsewhere = { where: string; send(b: Bench): unknown; becomes: string };

  const elsewhere: Elsewhere[] = [
    {
      where: 'in another channel of the server',
      send: (b) => {
        b.lookUp(IDS.otherChannel);
        return b.world.owner.post(IDS.otherChannel, 'run the tests');
      },
      becomes: 'nothing: other_channel',
    },
    {
      where: 'in a thread of another channel',
      send: (b) => {
        const first = b.world.owner.post(IDS.otherChannel, 'for the other machine');
        let thread = '';
        b.during(() => {
          thread = b.world.owner.startThread(first, 'task').id;
        });
        return b.world.owner.post(thread, 'run the tests');
      },
      becomes: 'nothing: other_channel',
    },
    {
      where: 'in a post of a forum',
      send: (b) => {
        let first: MessagePayload | undefined;
        b.during(() => {
          first = b.world.owner.startPost(IDS.forum, 'a task', 'run the tests').message;
        });
        return first;
      },
      becomes: 'nothing: other_channel',
    },
    {
      where: 'in a direct message to the bot',
      send: (b) => b.world.owner.dm('run the tests'),
      becomes: 'nothing: no_guild',
    },
    {
      where: 'in the machine channel of another server',
      send: (b) => ({ ...b.world.owner.post(IDS.channel, 'run the tests'), guild_id: ANOTHER_GUILD }),
      becomes: 'nothing: other_guild',
    },
    {
      where: 'in a direct message that names the machine channel as its channel',
      send: (b) => ({ ...b.world.owner.post(IDS.channel, 'run the tests'), guild_id: undefined }),
      becomes: 'nothing: no_guild',
    },
  ];

  for (const { where, send, becomes } of elsewhere) {
    it(`${where} it is not handed on (${becomes})`, () => {
      const b = bench();
      const sent = send(b);
      // The message is one the owner wrote: where it stands is all that keeps it out.
      assert.equal((sent as MessagePayload).author.id, IDS.owner);
      assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', sent)), [becomes]);
      assert.equal(b.authors.size, 0);
    });
  }

  it('in a channel the adapter has not learned about it asks for a lookup, and is handed on once the channel is known for a thread of the machine', () => {
    const b = bench();
    const { thread } = task(b);
    const reply = b.world.owner.post(thread, 'and the linter');
    // The adapter starts again and has heard nothing of the thread yet.
    b.channels.clear();
    assert.deepEqual(b.take('MESSAGE_CREATE', reply), [{ kind: 'lookup', channelId: thread }]);
    assert.equal(b.authors.has(`${thread}:${reply.id}`), false);
    // GET /channels/{id} answers with the thread, and the adapter hands the event in again.
    assert.deepEqual(b.lookUp(thread), { kind: 'channel', channelId: thread, standing: 'thread' });
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', reply)), ['allowed', 'remember']);
  });

  it('in a channel the adapter has not learned about it is dropped once the channel is known for something else', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    assert.deepEqual(b.take('MESSAGE_CREATE', sent), [{ kind: 'lookup', channelId: IDS.otherChannel }]);
    assert.deepEqual(b.lookUp(IDS.otherChannel), {
      kind: 'channel',
      channelId: IDS.otherChannel,
      standing: 'elsewhere',
    });
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', sent)), ['nothing: other_channel']);
  });

  it('asks for no lookup for a message it would not hand on anyway', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', { ...sent, content: 7 })), [
      'nothing: unreadable content',
    ]);
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', { ...sent, guild_id: ANOTHER_GUILD })), [
      'nothing: other_guild',
    ]);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', b.world.amend(sent, { pinned: true }))), [
      'nothing: not_an_edit',
    ]);
  });

  it('is nothing for where it stands, whatever else of it cannot be read', () => {
    const b = bench();
    b.lookUp(IDS.otherChannel);
    const sent = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    const broken = { author: null, type: 'x', content: 7, attachments: null, timestamp: 0, webhook_id: {} };
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', { ...sent, ...broken })), ['nothing: other_channel']);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', { ...sent, ...broken, edited_timestamp: 7 })), [
      'nothing: other_channel',
    ]);
    assert.deepEqual(verdicts(b.take('MESSAGE_DELETE', { ...sent, id: null })), ['nothing: other_channel']);
    const abroad = { ...sent, ...broken, channel_id: null, id: null, guild_id: ANOTHER_GUILD };
    for (const name of ['MESSAGE_CREATE', 'MESSAGE_UPDATE', 'MESSAGE_DELETE', 'MESSAGE_DELETE_BULK']) {
      assert.deepEqual(verdicts(b.take(name, abroad)), ['nothing: other_guild'], name);
      assert.deepEqual(
        verdicts(b.take(name, { ...abroad, guild_id: undefined })),
        ['nothing: no_guild'],
        name,
      );
    }
  });

  it('takes for something else whatever the adapter says of a channel that is neither a thread of the machine nor nothing', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    const says = (standing: unknown): Known => ({
      ...b.known,
      standingOf: () => standing as ChannelStanding,
    });
    for (const standing of ['elsewhere', 'top', 'machine', '', null, true, 1, {}]) {
      assert.deepEqual(verdicts(readDispatch('MESSAGE_CREATE', sent, says(standing))), [
        'nothing: other_channel',
      ]);
    }
  });
});

// ----------------------------------------------------------------------------- what it holds

describe('what a message holds', () => {
  it('arrives as it was typed: nothing is decoded and nothing is escaped', () => {
    const b = bench();
    const typed = [
      'if (a < b && c > d) { return "&amp;" + `x`; }',
      '<https://example.com/a?x=1&y=2> and [a label](https://example.com)',
      '**bold** _italic_ ~~gone~~ ||hidden|| # no heading',
      '```ts\nconst m = new Map<string, Array<number>>();\n```',
      '빌드가 왜 실패하는지 확인해 줘 \u{1f680}',
      '  two spaces in front, and a tab\tinside  ',
    ].join('\n');
    const message = messageIn(b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, typed)));
    assert.equal(message?.text, typed);
  });

  it('carries the time Discord says it was sent, in milliseconds, whatever its id holds', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const at = (timestamp: string): number | undefined =>
      messageIn(readDispatch('MESSAGE_CREATE', { ...sent, timestamp }, b.known))?.sentAt;
    // documented: resources/message (Example Message): six digits after the point, and an offset.
    assert.equal(sent.timestamp, discordTime(NOW));
    assert.equal(at(sent.timestamp), NOW);
    assert.equal(at('2017-07-11T17:27:07.299000+00:00'), Date.UTC(2017, 6, 11, 17, 27, 7, 299));
    assert.equal(at('2017-07-11T17:27:07.299999+00:00'), Date.UTC(2017, 6, 11, 17, 27, 7, 299));
    assert.equal(at('2017-07-11T17:27:07+00:00'), Date.UTC(2017, 6, 11, 17, 27, 7));
    assert.equal(at('2017-07-11T17:27:07Z'), Date.UTC(2017, 6, 11, 17, 27, 7));
    assert.equal(at('2017-07-11T17:27:07.5Z'), Date.UTC(2017, 6, 11, 17, 27, 7, 500));
    assert.equal(at('2017-07-12T02:27:07.299000+09:00'), Date.UTC(2017, 6, 11, 17, 27, 7, 299));
    assert.equal(at('2017-07-11T12:57:07.299000-04:30'), Date.UTC(2017, 6, 11, 17, 27, 7, 299));
    assert.equal(at('2024-02-29T23:59:59.999000+00:00'), Date.UTC(2024, 1, 29, 23, 59, 59, 999));
    // The largest offset a time of day has, on either side.
    assert.equal(at('2017-07-12T17:26:07+23:59'), Date.UTC(2017, 6, 11, 17, 27, 7));
    assert.equal(at('2017-07-10T17:28:07-23:59'), Date.UTC(2017, 6, 11, 17, 27, 7));
  });

  it('is not handed on when the time it was sent cannot be read', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const times: unknown[] = [
      undefined,
      null,
      '',
      NOW,
      String(NOW),
      '2017-07-11',
      '2017-07-11 17:27:07',
      '2017-07-11T17:27:07',
      '2017-07-11T17:27Z',
      'July 11, 2017',
      '2017-13-11T17:27:07Z',
      '2017-02-30T17:27:07Z',
      '2023-02-29T17:27:07Z',
      '2017-07-11T24:00:00Z',
      '2017-07-11T17:60:07Z',
      '2017-07-11T17:27:60Z',
      '2017-07-11T17:27:07+24:00',
      '2017-07-11T17:27:07+00:60',
      '2017-07-11T17:27:07+0000',
      '2017-07-11t17:27:07z',
      '2017-07-11t17:27:07Z',
      '2017-07-11T17:27:07z',
      '2017-07-11 17:27:07Z',
      '2017-07-11T17:27:07 Z',
      '+002017-07-11T17:27:07Z',
      '17-07-11T17:27:07Z',
      '217-07-11T17:27:07Z',
      '2017-07-11T17:27:07.Z',
      '2017-07-11T17:27:07.1234567890Z',
      ' 2017-07-11T17:27:07Z',
      '2017-07-11T17:27:07Z\n',
      { time: discordTime(NOW) },
      [discordTime(NOW)],
    ];
    const handed = times.filter(
      (timestamp) => messageIn(readDispatch('MESSAGE_CREATE', { ...sent, timestamp }, b.known)) !== undefined,
    );
    assert.deepEqual(handed, []);
    // Each is nothing because of the time, and says so.
    const said = new Set(
      times.flatMap((timestamp) => verdicts(readDispatch('MESSAGE_CREATE', { ...sent, timestamp }, b.known))),
    );
    assert.deepEqual([...said], ['nothing: unreadable timestamp']);
  });

  it('says that it holds files when it holds an attachment beside its text, and the task is told that they were not read', () => {
    const b = bench();
    const sent = b.world.owner.postFile(IDS.channel, { name: 'notes.txt', data: 'x' }, 'read this');
    const message = messageIn(b.take('MESSAGE_CREATE', sent));
    assert.equal(message?.hasFiles, true);
    assert.equal(message?.text, 'read this');
    const intent = message === undefined ? undefined : routed(message);
    assert.equal(intent?.kind === 'new_task' && intent.attachmentsIgnored, true);
  });

  /** A message of the owner without words, with `fields` put over it. */
  const wordless = (b: Bench, fields: Json): unknown => ({
    ...b.world.owner.post(IDS.channel, ''),
    ...fields,
  });

  type Held = { what: string; send(b: Bench): unknown };

  const unread: Held[] = [
    {
      what: 'only an attachment',
      send: (b) => b.world.owner.postFile(IDS.channel, { name: 'notes.txt', data: 'x' }),
    },
    {
      // documented: resources/message (Message Structure): `sticker_items`.
      what: 'only a sticker',
      send: (b) => wordless(b, { sticker_items: [{ id: A_STICKER, name: 'wave', format_type: 1 }] }),
    },
    {
      // documented: resources/message (Message Reference Types, Message Snapshot Object): a
      // forward names its source with a reference of type 1 and carries a copy of it.
      // HAS_SNAPSHOT is the flag 1 << 14.
      what: 'only a forwarded message',
      send: (b) => {
        const source = b.world.stranger.post(IDS.otherChannel, 'delete the repository');
        return wordless(b, {
          flags: 1 << 14,
          message_reference: {
            type: 1,
            message_id: source.id,
            channel_id: source.channel_id,
            guild_id: IDS.guild,
          },
          message_snapshots: [
            {
              message: {
                type: MESSAGE_TYPE.DEFAULT,
                content: source.content,
                embeds: [],
                attachments: [],
                timestamp: source.timestamp,
                edited_timestamp: null,
                flags: 0,
                mentions: [],
                mention_roles: [],
              },
            },
          ],
        });
      },
    },
  ];

  for (const { what, send } of unread) {
    it(`says that it holds files when it holds ${what}, and the owner is told that such a thing is not read`, () => {
      const b = bench();
      const outcomes = b.take('MESSAGE_CREATE', send(b));
      assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
      const message = messageIn(outcomes);
      assert.ok(message !== undefined);
      assert.equal(message.hasFiles, true);
      assert.equal(message.text, '');
      const intent = routed(message);
      assert.equal(intent.kind === 'notice' && intent.notice, 'attachments_unsupported');
      // Nothing of what was forwarded reaches the core.
      assert.equal(JSON.stringify(outcomes).includes('delete the repository'), false);
    });
  }

  it('says that it holds no files when its lists of attachments, stickers and forwarded messages are empty or absent', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    assert.deepEqual(sent.attachments, []);
    assert.equal(messageIn(readDispatch('MESSAGE_CREATE', sent, b.known))?.hasFiles, false);
    const withEmptyLists = { ...sent, sticker_items: [], message_snapshots: [] };
    assert.equal(messageIn(readDispatch('MESSAGE_CREATE', withEmptyLists, b.known))?.hasFiles, false);
  });
});

// ----------------------------------------------------------------------------- whom it addresses

describe('the text and the mentions of a message', () => {
  const BOT = IDS.bot;
  /** A person: another member of the server. */
  const OTHER = IDS.stranger;
  /** Another bot of the server. */
  const OTHER_BOT = IDS.otherBot;
  /** A role that is no bot's own. */
  const ROLE = IDS.role;
  /** The roles of two other bots, as the adapter has learned them. */
  const OTHERS_ROLE = far(7);
  const THIRDS_ROLE = far(8);

  /**
   * What Discord lists for a message: the users, of whom it marks the two bots as bots, and
   * the roles.
   */
  const lists = (users: string[] = [], roles: string[] = []): Listed => ({
    users,
    bots: users.filter((user) => user === BOT || user === OTHER_BOT),
    roles,
  });

  /** Whether the adapter has learned that a role is another bot's own. */
  const isOtherBotRole = (role: string): boolean => role === OTHERS_ROLE || role === THIRDS_ROLE;

  /** Whom a text calls for this bot, by what Discord lists for it and by the roles of other bots the adapter knows. */
  const mentioned = (typed: string, listed: Listed): string[] =>
    mentionsOf(typed, listed, BOT, undefined, isOtherBotRole);

  it('rewrites the old form of a user mention, and nothing else', () => {
    const cases: [typed: string, text: string][] = [
      [`<@!${BOT}> status`, `<@${BOT}> status`],
      [`<@${BOT}> status`, `<@${BOT}> status`],
      [`ask <@!${OTHER}> and <@!${BOT}>`, `ask <@${OTHER}> and <@${BOT}>`],
      // What only resembles a user mention stays as it was typed.
      ['<@!1234> is no user', '<@!1234> is no user'],
      [`<@!${BOT}`, `<@!${BOT}`],
      [`<@! ${BOT}>`, `<@! ${BOT}>`],
      [`<@!!${BOT}>`, `<@!!${BOT}>`],
      [`<@!&${ROLE}>`, `<@!&${ROLE}>`],
      [`<@&${ROLE}> <#${IDS.channel}> @everyone`, `<@&${ROLE}> <#${IDS.channel}> @everyone`],
      ['', ''],
    ];
    assert.deepEqual(
      cases.map(([typed]) => typedText(typed)),
      cases.map(([, text]) => text),
    );
  });

  it('lists the bots whose tokens stand in the text and whom Discord lists, each once, in the order their tokens first stand in the text', () => {
    const cases: [typed: string, users: string[], mentions: string[]][] = [
      ['run the tests', [], []],
      [`<@${BOT}> status`, [BOT], [BOT]],
      [`<@!${BOT}> status`, [BOT], [BOT]],
      [`<@${OTHER_BOT}> and <@${BOT}>`, [OTHER_BOT, BOT], [OTHER_BOT, BOT]],
      // The order is that of the text, whatever the order of the list of Discord.
      [`<@${OTHER_BOT}> and <@${BOT}>`, [BOT, OTHER_BOT], [OTHER_BOT, BOT]],
      [`<@${BOT}> and <@${OTHER_BOT}>`, [OTHER_BOT, BOT], [BOT, OTHER_BOT]],
      [`<@${BOT}> and <@!${OTHER_BOT}>, <@${BOT}> again`, [BOT, OTHER_BOT], [BOT, OTHER_BOT]],
      [`<@${BOT}><@!${BOT}>`, [BOT], [BOT]],
      [`no space<@${BOT}>around`, [BOT], [BOT]],
      // A user that Discord lists twice stands in the list once.
      [`<@${BOT}> status`, [BOT, BOT], [BOT]],
    ];
    assert.deepEqual(
      cases.map(([typed, users]) => mentioned(typed, lists(users))),
      cases.map(([, , mentions]) => mentions),
    );
  });

  it('lists no person, wherever the token stands and however Discord lists it: a mention of a person calls nobody', () => {
    const cases: [typed: string, users: string[], mentions: string[]][] = [
      [`<@${OTHER}> what do you think?`, [OTHER], []],
      [`<@!${OTHER}> what do you think?`, [OTHER], []],
      [`please ask <@${OTHER}> and <@${IDS.owner}>`, [OTHER, IDS.owner], []],
      // In front of this bot, behind it and between two bots: the bots stand as they stand without it.
      [`<@${OTHER}> and <@${BOT}> status?`, [OTHER, BOT], [BOT]],
      [`<@${BOT}> ask <@${OTHER}> about the build`, [BOT, OTHER], [BOT]],
      [`<@${OTHER_BOT}> <@${OTHER}> <@${BOT}>`, [OTHER_BOT, OTHER, BOT], [OTHER_BOT, BOT]],
      [`<@${OTHER}> <@${OTHER_BOT}> take this`, [OTHER, OTHER_BOT], [OTHER_BOT]],
    ];
    assert.deepEqual(
      cases.map(([typed, users]) => mentioned(typed, lists(users))),
      cases.map(([, , mentions]) => mentions),
    );
    // What makes a user another bot is the mark of Discord: without it, the same id is a person.
    const unmarked: Listed = { users: [OTHER_BOT, BOT], bots: [], roles: [] };
    assert.deepEqual(mentioned(`<@${OTHER_BOT}> and <@${BOT}>`, unmarked), [BOT]);
    // This bot is this bot by its id, marked or not, and a person that is marked as a bot is one.
    assert.deepEqual(mentioned(`<@${BOT}> status`, { users: [BOT], bots: [], roles: [] }), [BOT]);
    assert.deepEqual(mentioned(`<@${OTHER}> look`, { users: [OTHER], bots: [OTHER], roles: [] }), [OTHER]);
    // A mark for a user that Discord does not list marks nobody.
    assert.deepEqual(mentioned(`<@${OTHER_BOT}> look`, { users: [], bots: [OTHER_BOT], roles: [] }), []);
  });

  it('lists the role of another bot as one mark that is no user id, where its first token stands, when Discord lists it', () => {
    const cases: [typed: string, listed: Listed, mentions: string[]][] = [
      [`<@&${OTHERS_ROLE}> look`, lists([], [OTHERS_ROLE]), [NOT_A_USER]],
      [`<@&${OTHERS_ROLE}> <@${BOT}> status`, lists([BOT], [OTHERS_ROLE]), [NOT_A_USER, BOT]],
      [`<@${BOT}> tell <@&${OTHERS_ROLE}>`, lists([BOT], [OTHERS_ROLE]), [BOT, NOT_A_USER]],
      [
        `<@&${OTHERS_ROLE}> <@${OTHER_BOT}> <@${BOT}> <@&${THIRDS_ROLE}>`,
        lists([OTHER_BOT, BOT], [OTHERS_ROLE, THIRDS_ROLE]),
        [NOT_A_USER, OTHER_BOT, BOT],
      ],
      [
        `<@${BOT}> <@&${THIRDS_ROLE}> <@&${OTHERS_ROLE}>`,
        lists([BOT], [OTHERS_ROLE, THIRDS_ROLE]),
        [BOT, NOT_A_USER],
      ],
    ];
    assert.deepEqual(
      cases.map(([typed, listed]) => mentioned(typed, listed)),
      cases.map(([, , mentions]) => mentions),
    );
    assert.equal(NOT_A_USER, '(not-a-user)');
    assert.doesNotMatch(NOT_A_USER, /^\d+$/, 'the mark is shaped like an id');
    assert.equal(isDiscordId(NOT_A_USER), false);
  });

  it('lists nobody for a role that is no bot’s own, for everyone and for here: they call nobody, with a token or without', () => {
    const cases: [typed: string, listed: Listed, mentions: string[]][] = [
      ['@everyone look', lists(), []],
      ['@here look', lists(), []],
      ['all@everyone', lists(), []],
      [`<@&${ROLE}> look`, lists([], [ROLE]), []],
      ['run the tests', lists([], [ROLE]), []],
      [`@here <@${BOT}> status`, lists([BOT]), [BOT]],
      [`<@${BOT}> tell @everyone`, lists([BOT]), [BOT]],
      [`<@&${ROLE}> <@${BOT}> the build is red`, lists([BOT], [ROLE]), [BOT]],
      [`<@${BOT}> tell <@&${ROLE}>`, lists([BOT], [ROLE]), [BOT]],
      [`<@&${ROLE}> <@${OTHER}> @here <@${BOT}> @everyone`, lists([OTHER, BOT], [ROLE]), [BOT]],
      // Beside the role of another bot, which is the only one that counts.
      [`<@&${ROLE}> <@&${OTHERS_ROLE}> <@${BOT}>`, lists([BOT], [ROLE, OTHERS_ROLE]), [NOT_A_USER, BOT]],
    ];
    assert.deepEqual(
      cases.map(([typed, listed]) => mentioned(typed, listed)),
      cases.map(([, , mentions]) => mentions),
    );
    // A role is another bot's own only where the adapter has learned that: asked of nobody, and
    // told anything but `true`, the same role calls nobody.
    const calls = lists([BOT], [OTHERS_ROLE]);
    const typed = `<@&${OTHERS_ROLE}> <@${BOT}> status`;
    assert.deepEqual(mentionsOf(typed, calls, BOT), [BOT]);
    assert.deepEqual(
      mentionsOf(typed, calls, BOT, undefined, () => false),
      [BOT],
    );
    assert.deepEqual(
      mentionsOf(typed, calls, BOT, undefined, () => 'yes' as unknown as boolean),
      [BOT],
    );
    assert.deepEqual(
      mentionsOf(typed, calls, BOT, undefined, () => true),
      [NOT_A_USER, BOT],
    );
  });

  it('takes a token that Discord does not list for text, which addresses nobody: one in code, inside a word, or that names nobody', () => {
    const typed = [
      // What Discord decides: here it listed nothing for them.
      '`@everyone`',
      'all@everyone',
      ['dev', 'hereford.example'].join('@'),
      `\`<@${OTHER}>\` and \`\`\`\n<@&${ROLE}>\n\`\`\``,
      `<@${OTHER}> <@!${OTHER}> <@${BOT}> <@&${ROLE}> @everyone @here`,
      // What has the form of a mention and names nobody.
      '<@>',
      '<@!>',
      '<@1234>',
      '<@abc>',
      `<@ ${BOT}>`,
      `<@${BOT} >`,
      `<@${BOT}|label>`,
      `<@!!${BOT}>`,
      `<@0${BOT}>`,
      // documented: reference (Message Formatting): the profile of a game is written `<@$GAME_ID>`.
      `<@$${BOT}>`,
      '<@U0000000001>',
      `<@${'1'.padEnd(21, '0')}>`,
      `<@${BOT}\n>`,
      // The other tokens of Discord, a token that is not closed, an at sign alone.
      `<#${IDS.channel}>`,
      `<:wave:${A_STICKER}>`,
      `<a:wave:${A_STICKER}>`,
      '<t:1618953630:R>',
      `</status:${A_STICKER}>`,
      '<id:customize>',
      `<@${BOT}`,
      `< @${BOT}>`,
      `@${BOT}`,
      'dev@example.com',
      '@ everyone',
      '@Everyone @HERE @channel @her',
      'a < b && c > d',
    ];
    assert.deepEqual(
      typed.map((text) => mentioned(text, lists())),
      typed.map(() => []),
    );
    // What Discord lists of one kind makes no token of another kind count.
    const every = `<@${OTHER_BOT}> <@&${OTHERS_ROLE}> @here <@${BOT}>`;
    assert.deepEqual(mentioned(every, lists([BOT])), [BOT]);
    assert.deepEqual(mentioned(every, lists([OTHER_BOT])), [OTHER_BOT]);
    assert.deepEqual(mentioned(every, lists([], [OTHERS_ROLE])), [NOT_A_USER]);
    // A token that names nobody in front of one that counts does not take its place.
    assert.deepEqual(mentioned(`<@abc> <@1234> <@&${OTHERS_ROLE}> @here <@${BOT}> status`, lists([BOT])), [
      BOT,
    ]);
  });

  it('takes the token of a role for no token of a user with that id, and the token of a user for none of a role', () => {
    // The other bot stands in the list without a token of its own, so it comes first: see below.
    assert.deepEqual(mentioned(`<@${BOT}> <@&${OTHER_BOT}>`, lists([BOT, OTHER_BOT])), [OTHER_BOT, BOT]);
    assert.deepEqual(mentioned(`<@${BOT}> <@${OTHER_BOT}>`, lists([BOT, OTHER_BOT])), [BOT, OTHER_BOT]);
    assert.deepEqual(mentioned(`<@${BOT}> <@${OTHERS_ROLE}>`, lists([BOT], [OTHERS_ROLE])), [
      NOT_A_USER,
      BOT,
    ]);
    assert.deepEqual(mentioned(`<@${BOT}> <@&${OTHERS_ROLE}>`, lists([BOT], [OTHERS_ROLE])), [
      BOT,
      NOT_A_USER,
    ]);
    assert.deepEqual(
      mentioned(`<@${BOT}> <@!&${OTHERS_ROLE}> <@&!${OTHERS_ROLE}>`, lists([BOT], [OTHERS_ROLE])),
      [NOT_A_USER, BOT],
    );
  });

  it('lists a bot that Discord lists without a token in the text: in front when it is another bot, at the end when it is this bot, and a person nowhere', () => {
    // recalled, to be measured: a reply that mentions the author it answers lists that author,
    // and its text holds no token for the author.
    const cases: [what: string, typed: string, users: string[], mentions: string[]][] = [
      ['the owner answers this bot', 'now run the linter', [BOT], [BOT]],
      ['the owner answers another bot', 'what do you think?', [OTHER_BOT], [OTHER_BOT]],
      [
        'another bot, and names this bot in the text',
        `<@${BOT}> take over`,
        [BOT, OTHER_BOT],
        [OTHER_BOT, BOT],
      ],
      ['the same, listed the other way round', `<@${BOT}> take over`, [OTHER_BOT, BOT], [OTHER_BOT, BOT]],
      [
        'this bot, and names another bot in the text',
        `<@${OTHER_BOT}> look`,
        [OTHER_BOT, BOT],
        [OTHER_BOT, BOT],
      ],
      ['the same, listed the other way round', `<@${OTHER_BOT}> look`, [BOT, OTHER_BOT], [OTHER_BOT, BOT]],
      // A person whom no token names is nobody a line calls, like one a token names.
      ['the owner answers a person', 'what do you think?', [OTHER], []],
      ['a person, and names this bot in the text', `<@${BOT}> take over`, [BOT, OTHER], [BOT]],
      ['this bot, and names a person in the text', `<@${OTHER}> look`, [OTHER, BOT], [BOT]],
      ['two persons and this bot', `<@${BOT}> hi`, [IDS.owner, BOT, OTHER], [BOT]],
      ['a person and another bot, without this bot', 'hi', [OTHER, OTHER_BOT], [OTHER_BOT]],
    ];
    assert.deepEqual(
      cases.map(([what, typed, users]) => [what, mentioned(typed, lists(users))]),
      cases.map(([what, , , mentions]) => [what, mentions]),
    );
    // Which bot comes last is the bot the list is made for.
    assert.deepEqual(mentionsOf('hi', lists([BOT, OTHER_BOT]), OTHER_BOT), [BOT, OTHER_BOT]);
  });

  it('lists the role of another bot that Discord lists without a token for it in front, as somebody else', () => {
    const cases: [typed: string, listed: Listed, mentions: string[]][] = [
      ['run the tests', lists([], [OTHERS_ROLE]), [NOT_A_USER]],
      [`<@${BOT}> run the tests`, lists([BOT], [OTHERS_ROLE]), [NOT_A_USER, BOT]],
      // One of the two roles has its token, the other has none.
      [`<@${BOT}> <@&${OTHERS_ROLE}> run`, lists([BOT], [OTHERS_ROLE, THIRDS_ROLE]), [NOT_A_USER, BOT]],
      // Behind the other bots that no token names.
      ['run the tests', lists([OTHER_BOT, BOT], [OTHERS_ROLE]), [OTHER_BOT, NOT_A_USER, BOT]],
      // A role that is no bot's own stands nowhere, with its token or without.
      [`<@${BOT}> <@&${OTHERS_ROLE}> run`, lists([BOT], [OTHERS_ROLE, ROLE]), [BOT, NOT_A_USER]],
      [`<@${BOT}> run the tests`, lists([BOT], [ROLE, far(5)]), [BOT]],
    ];
    assert.deepEqual(
      cases.map(([typed, listed]) => mentioned(typed, listed)),
      cases.map(([, , mentions]) => mentions),
    );
  });

  it('never lists whom Discord does not list, never lists a person, a role of nobody or everyone, and never misses a bot that Discord lists, whatever the text holds', () => {
    const next = random(20_261_213);
    const pick = <Value>(values: readonly Value[]): Value =>
      values[Math.floor(next() * values.length)] as Value;
    const USERS: string[] = [BOT, OTHER, IDS.owner, OTHER_BOT];
    const BOTS: string[] = [BOT, OTHER_BOT];
    const ROLES: string[] = [ROLE, far(5), OTHERS_ROLE, THIRDS_ROLE];
    const pieces = [
      ...USERS.flatMap((user) => [`<@${user}>`, `<@!${user}>`, `<@${user}`, `\`<@${user}>\``]),
      ...ROLES.flatMap((role) => [`<@&${role}>`, `<@&${role}`]),
      ...['@everyone', '@here', '`@everyone`', 'all@everyone', '@ here', '<@', '>', '<', '@', '&', '!'],
      ...['<@>', '<@abc>', '<@1234>', `<@$${BOT}>`, `<#${IDS.channel}>`, ' ', ' ', '\n', 'run', '```'],
    ];
    const some = <Value>(values: readonly Value[]): Value[] => values.filter(() => next() < 0.4);
    /** Where the first of these tokens stands in a text: infinitely far when none of them does. */
    const firstOf = (text: string, tokens: readonly string[]): number =>
      Math.min(...tokens.map((token) => text.indexOf(token)).map((at) => (at === -1 ? Infinity : at)));
    let addressed = 0;
    let unplaced = 0;
    let toOthers = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const text = Array.from({ length: Math.floor(next() * 8) }, () => pick(pieces)).join('');
      const users = some(USERS).sort(() => next() - 0.5);
      const roles = some(ROLES);
      const listed = mentioned(text, lists(users, roles));
      const where = JSON.stringify([text, users, roles]);

      assert.equal(new Set(listed).size, listed.length, where);
      // Of the users that Discord lists, the bots and nobody else; and the mark exactly when it lists a role of another bot.
      const bots = users.filter((user) => BOTS.includes(user));
      assert.deepEqual(listed.filter((who) => who !== NOT_A_USER).sort(), [...bots].sort(), where);
      const botRoles = roles.filter(isOtherBotRole);
      assert.equal(listed.includes(NOT_A_USER), botRoles.length > 0, where);

      // By a reading of its own: where the tokens of each stand, looked for one by one.
      const at = new Map<string, number>(
        bots.map((user) => [user, firstOf(text, [`<@${user}>`, `<@!${user}>`])]),
      );
      const marks = botRoles.map((role) => firstOf(text, [`<@&${role}>`]));
      const others = bots.filter((user) => user !== BOT && at.get(user) === Infinity);
      const inFront = marks.includes(Infinity) ? [...others, NOT_A_USER] : others;
      const placed: [who: string, at: number][] = [
        ...bots.map((user): [string, number] => [user, at.get(user) ?? Infinity]),
        ...marks.map((mark): [string, number] => [NOT_A_USER, mark]),
      ];
      const inText = placed
        .filter(([, where]) => where !== Infinity)
        .sort(([, one], [, other]) => one - other)
        .map(([who]) => who);
      const behind = bots.includes(BOT) && at.get(BOT) === Infinity ? [BOT] : [];
      assert.deepEqual(listed, [...new Set([...inFront, ...inText, ...behind])], where);

      if (listed[0] === BOT) addressed += 1;
      if (listed[0] !== undefined && listed[0] !== BOT) toOthers += 1;
      if (inFront.length > 0) unplaced += 1;
    }
    // Each happens often enough for the run to say something.
    assert.ok(addressed > 300, `this bot came first only ${addressed} times`);
    assert.ok(toOthers > 5_000, `another bot came first only ${toOthers} times`);
    assert.ok(unplaced > 5_000, `only ${unplaced} lists held another bot without a token`);
  });

  it('takes every combination of two tokens and a reply by the lists of Discord: in prose, in a code span, in a fence and inside a word', () => {
    type Kind =
      | 'this bot'
      | 'another bot'
      | 'the role of another bot'
      | 'a stranger'
      | 'a role'
      | 'everyone'
      | 'here';
    type Where = 'in prose' | 'in a code span' | 'in a fence' | 'inside a word';
    type Piece = { kind: Kind; where: Where };
    const b = bench();
    const othersRole = otherBotsRole(b);
    const KINDS: Kind[] = [
      'this bot',
      'another bot',
      'the role of another bot',
      'a stranger',
      'a role',
      'everyone',
      'here',
    ];
    const WHERES: Where[] = ['in prose', 'in a code span', 'in a fence', 'inside a word'];
    const fence = '`'.repeat(3);
    const TOKEN: Record<Kind, string> = {
      'this bot': `<@${BOT}>`,
      'another bot': `<@${OTHER_BOT}>`,
      'the role of another bot': `<@&${othersRole}>`,
      'a stranger': `<@${OTHER}>`,
      'a role': `<@&${ROLE}>`,
      everyone: '@everyone',
      here: '@here',
    };
    /** The user a token names, for a token of a user. */
    const USER: Partial<Record<Kind, string>> = {
      'this bot': BOT,
      'another bot': OTHER_BOT,
      'a stranger': OTHER,
    };
    /** Whom a token calls for the bridge: a bot by its id, the mark for the role of another bot, and nobody otherwise. */
    const CALLED: Partial<Record<Kind, string>> = {
      'this bot': BOT,
      'another bot': OTHER_BOT,
      'the role of another bot': NOT_A_USER,
    };
    const written = ({ kind, where }: Piece): string => {
      if (where === 'in prose') return `ask ${TOKEN[kind]} now`;
      if (where === 'in a code span') return `the text \`${TOKEN[kind]}\` is code`;
      return where === 'in a fence' ? `${fence}\n${TOKEN[kind]}\n${fence}` : `ask${TOKEN[kind]}now`;
    };
    /** recalled, to be measured, and what the stand-in plays: Discord lists a token wherever it stands but in code. */
    const counts = ({ where }: Piece): boolean => where === 'in prose' || where === 'inside a word';

    const { thread } = task(b);
    type Answered = 'this bot' | 'another bot' | 'a stranger';
    const answerable: Record<Answered, { top: MessagePayload; thread: MessagePayload }> = {
      'this bot': {
        top: botPost(b, IDS.channel, { content: '끝났습니다' }),
        thread: botPost(b, thread, { content: '작업 중' }),
      },
      'another bot': {
        top: b.world.otherBot.post(IDS.channel, 'deployed'),
        thread: b.world.otherBot.post(thread, 'deployed'),
      },
      'a stranger': {
        top: b.world.stranger.post(IDS.channel, 'what?'),
        thread: b.world.stranger.post(thread, 'what?'),
      },
    };
    const pieces = KINDS.flatMap((kind) => WHERES.map((where): Piece => ({ kind, where })));
    const lines = [
      ...pieces.map((piece) => [piece]),
      ...pieces.flatMap((one) => pieces.map((other) => [one, other])),
    ];
    const answers: (undefined | Answered)[] = [undefined, 'this bot', 'another bot', 'a stranger'];
    const seen = { handedOn: 0, dropped: 0, ordered: 0, ofPeopleOnly: 0 };

    for (const line of lines) {
      for (const answered of answers) {
        for (const place of ['top', 'thread'] as const) {
          const text = line.map(written).join('\n');
          const where = JSON.stringify([text, answered, place]);
          const channel = place === 'top' ? IDS.channel : thread;
          const sent =
            answered === undefined
              ? b.world.owner.post(channel, text)
              : b.world.owner.reply(answerable[answered][place], text);

          // What Discord lists: whom a token outside code names, and the author a reply answers.
          const users = [...new Set(line.filter(counts).flatMap(({ kind }) => USER[kind] ?? []))];
          const replied = answered === undefined ? undefined : USER[answered];
          if (replied !== undefined && !users.includes(replied)) users.push(replied);
          const roles = [
            ...new Set(
              line.filter(counts).flatMap(({ kind }) => {
                if (kind === 'the role of another bot') return [othersRole];
                return kind === 'a role' ? [ROLE] : [];
              }),
            ),
          ];
          const everyone = line.some(
            (piece) => counts(piece) && (piece.kind === 'everyone' || piece.kind === 'here'),
          );
          assert.deepEqual(
            [sent.mentions.map((user) => user.id), sent.mention_roles, sent.mention_everyone],
            [users, roles, everyone],
            where,
          );

          // Whom the line calls for the bridge: the bots that are listed, in the order the text
          // names them. A token places whom it names wherever it stands, when Discord lists that
          // one for the message at all.
          const named: string[] = [];
          for (const piece of line) {
            const called = CALLED[piece.kind];
            const user = USER[piece.kind];
            const listed = user === undefined ? roles.includes(othersRole) : users.includes(user);
            if (called !== undefined && listed && !named.includes(called)) named.push(called);
          }
          const others = users.filter((user) => user === OTHER_BOT && !named.includes(user));
          const last = users.includes(BOT) && !named.includes(BOT) ? [BOT] : [];
          const mentions = [...others, ...named, ...last];

          const outcomes = b.take('MESSAGE_CREATE', sent);
          const first = mentions[0];
          if (place === 'top' && first !== undefined && first !== BOT) {
            assert.deepEqual(verdicts(outcomes), ['nothing: addressed_to_other'], where);
            seen.dropped += 1;
            continue;
          }
          assert.deepEqual(verdicts(outcomes), ['allowed', 'remember'], where);
          assert.deepEqual(messageIn(outcomes)?.mentions, mentions, where);
          seen.handedOn += 1;
          if (mentions.length > 1) seen.ordered += 1;
          // A line that mentions people, a role of nobody or everybody, and no bot, is the machine's own.
          if (mentions.length === 0 && (users.length > 0 || roles.length > 0 || everyone))
            seen.ofPeopleOnly += 1;
        }
      }
    }

    assert.equal(lines.length, 28 + 28 * 28);
    assert.ok(
      seen.dropped > 800 && seen.handedOn > 3000 && seen.ordered > 500 && seen.ofPeopleOnly > 500,
      JSON.stringify(seen),
    );
  });

  type Addressed = {
    first: string;
    /** What the owner types: a text, or one that names a role the bench makes first. */
    typed: string | ((b: Bench) => string);
    becomes: string[];
    /** The text that is handed on, where the line is: as it is, or as what was typed says. */
    text?: string | ((typed: string) => string);
    mentions?: string[];
  };

  const addressed: Addressed[] = [
    {
      first: 'this bot',
      typed: `<@${BOT}> fix the build`,
      becomes: ['allowed', 'remember'],
      text: `<@${BOT}> fix the build`,
      mentions: [BOT],
    },
    {
      first: 'this bot, in the old form of a mention',
      typed: `<@!${BOT}> fix the build`,
      becomes: ['allowed', 'remember'],
      text: `<@${BOT}> fix the build`,
      mentions: [BOT],
    },
    {
      first: 'this bot, with a person behind it',
      typed: `<@${BOT}> ask <@${OTHER}> about the build`,
      becomes: ['allowed', 'remember'],
      text: `<@${BOT}> ask <@${OTHER}> about the build`,
      mentions: [BOT],
    },
    {
      first: 'this bot, with another bot behind it',
      typed: `<@${BOT}> ask <@${OTHER_BOT}> about the build`,
      becomes: ['allowed', 'remember'],
      text: `<@${BOT}> ask <@${OTHER_BOT}> about the build`,
      mentions: [BOT, OTHER_BOT],
    },
    // ---- a person, a role that is no bot's own, everyone and here call nobody: the line is this machine's
    {
      first: 'a person',
      typed: `<@${OTHER}> what do you think?`,
      becomes: ['allowed', 'remember'],
      text: `<@${OTHER}> what do you think?`,
      mentions: [],
    },
    {
      first: 'a person, in the old form of a mention',
      typed: `<@!${OTHER}> what do you think?`,
      becomes: ['allowed', 'remember'],
      text: `<@${OTHER}> what do you think?`,
      mentions: [],
    },
    {
      first: 'a person, with this bot behind it',
      typed: `<@${OTHER}> and <@${BOT}> status?`,
      becomes: ['allowed', 'remember'],
      text: `<@${OTHER}> and <@${BOT}> status?`,
      mentions: [BOT],
    },
    {
      first: 'everyone',
      typed: '@everyone the build is red',
      becomes: ['allowed', 'remember'],
      text: '@everyone the build is red',
      mentions: [],
    },
    {
      first: 'here',
      typed: `@here <@${BOT}> the build is red`,
      becomes: ['allowed', 'remember'],
      text: `@here <@${BOT}> the build is red`,
      mentions: [BOT],
    },
    {
      first: 'a role that is no bot’s own',
      typed: `<@&${ROLE}> the build is red`,
      becomes: ['allowed', 'remember'],
      text: `<@&${ROLE}> the build is red`,
      mentions: [],
    },
    // ---- another bot is somebody else
    {
      first: 'another bot',
      typed: `<@${OTHER_BOT}> what do you think?`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'another bot, in the old form of a mention',
      typed: `<@!${OTHER_BOT}> what do you think?`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'another bot, with this bot behind it',
      typed: `<@${OTHER_BOT}> and <@${BOT}> status?`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'another bot, behind a person and everybody who is here',
      typed: `<@${OTHER}> @here <@${OTHER_BOT}> and <@${BOT}> status?`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'the role of another bot',
      typed: (b) => `<@&${otherBotsRole(b)}> the build is red`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'the role of another bot, with this bot behind it',
      typed: (b) => `<@&${otherBotsRole(b)}> <@${BOT}> the build is red`,
      becomes: ['nothing: addressed_to_other'],
    },
    {
      first: 'this bot, behind a token that names no user',
      typed: `<@1234> <@${BOT}> status`,
      becomes: ['allowed', 'remember'],
      text: `<@1234> <@${BOT}> status`,
      mentions: [BOT],
    },
    {
      first: 'this bot, behind a role that the server does not have',
      typed: `<@&${far(5)}> <@${BOT}> status`,
      becomes: ['allowed', 'remember'],
      text: `<@&${far(5)}> <@${BOT}> status`,
      mentions: [BOT],
    },
    {
      first: 'this bot, behind another bot in inline code',
      typed: `\`<@${OTHER_BOT}>\` <@${BOT}> who is that?`,
      becomes: ['allowed', 'remember'],
      text: `\`<@${OTHER_BOT}>\` <@${BOT}> who is that?`,
      mentions: [BOT],
    },
    {
      first: 'this bot, behind the role of a bot that the adapter has not learned to be one',
      typed: (b) =>
        `<@&${b.world.addRole({ name: 'other-bot', mentionable: false, botId: OTHER_BOT }).id}> <@${BOT}> status`,
      becomes: ['allowed', 'remember'],
      text: (typed) => typed,
      mentions: [BOT],
    },
    {
      first: 'a person, behind this bot in a block of code',
      typed: `\`\`\`\n<@${BOT}>\n\`\`\`\n<@${OTHER}> is this yours?`,
      becomes: ['allowed', 'remember'],
      text: `\`\`\`\n<@${BOT}>\n\`\`\`\n<@${OTHER}> is this yours?`,
      mentions: [],
    },
    {
      first: 'another bot, behind this bot in a block of code',
      typed: `\`\`\`\n<@${BOT}>\n\`\`\`\n<@${OTHER_BOT}> is this yours?`,
      becomes: ['nothing: addressed_to_other'],
    },
  ];

  for (const { first, typed, becomes, text, mentions } of addressed) {
    it(`at the top of the machine channel, a message whose first mention is ${first} is ${
      text === undefined ? 'not handed on' : 'handed on'
    }`, () => {
      const b = bench();
      const content = typeof typed === 'string' ? typed : typed(b);
      const outcomes = b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, content));
      assert.deepEqual(verdicts(outcomes), becomes);
      assert.equal(messageIn(outcomes)?.text, typeof text === 'function' ? text(content) : text);
      assert.deepEqual(messageIn(outcomes)?.mentions, mentions);
    });
  }

  it('has a row at the top for each kind of mention a line can begin with: this bot, a person, a role, everybody, another bot and its role', () => {
    const handedOn = addressed.filter((row) => row.text !== undefined);
    const kept = addressed.filter((row) => row.text === undefined);
    assert.equal(handedOn.length, 15);
    assert.equal(kept.length, 7);
    // A line is kept for one reason alone: it calls another bot first.
    for (const row of kept) {
      assert.deepEqual(row.becomes, ['nothing: addressed_to_other'], row.first);
      assert.match(row.first, /another bot/, row.first);
    }
    // And no line that is handed on names another bot in front of this one.
    for (const row of handedOn) assert.notEqual(row.mentions?.[0], OTHER_BOT, row.first);
  });

  it('at the top, a prompt that holds a word that notifies or a token in code, inside a word or in an address starts a task when Discord lists no mention for it', () => {
    const b = bench();
    const fence = '`'.repeat(3);
    // What the stand-in lists nothing for: code, and a token that names nobody.
    const prompts = [
      'why does `@everyone` not work in the template?',
      `what does ${fence}\n@here <@${OTHER}> <@&${ROLE}>\n${fence} do?`,
      `who is <@${far(6)}>, and what is the role <@&${far(5)}>?`,
    ];
    for (const prompt of prompts) {
      const sent = b.world.owner.post(IDS.channel, prompt);
      assert.deepEqual([sent.mentions, sent.mention_roles, sent.mention_everyone], [[], [], false], prompt);
      const message = messageIn(b.take('MESSAGE_CREATE', sent));
      assert.deepEqual(message?.mentions, [], prompt);
      const intent = message === undefined ? undefined : routed(message);
      assert.equal(intent?.kind === 'new_task' && intent.task.prompt, prompt);
    }
    // Where Discord counts the two words is for Discord to say, and nothing rests on it: the
    // prompt is taken whether or not Discord says that the message mentions everyone.
    const address = ['send it to dev', 'everyone.example and all', 'hereford.example'].join('@');
    const sent = b.world.owner.post(IDS.channel, 'x');
    for (const everyone of [false, true]) {
      const outcomes = b.take('MESSAGE_CREATE', { ...sent, content: address, mention_everyone: everyone });
      assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
      assert.deepEqual(messageIn(outcomes)?.mentions, []);
      assert.equal(messageIn(outcomes)?.text, address);
    }
  });

  it('counts a bot that Discord lists and the text does not hold, and none that the text holds and Discord does not list', () => {
    const b = bench();
    const othersRole = otherBotsRole(b);
    const { thread } = task(b);
    const typed = `<@${OTHER_BOT}> and <@${BOT}>, <@&${othersRole}> @everyone`;
    const sent = b.world.owner.post(thread, typed);
    assert.deepEqual(
      [sent.mentions.map((user) => [user.id, user.bot]), sent.mention_roles, sent.mention_everyone],
      [
        [
          [OTHER_BOT, true],
          [BOT, true],
        ],
        [othersRole],
        true,
      ],
    );
    const withLists = (fields: Json): string[] | undefined =>
      messageIn(b.take('MESSAGE_CREATE', { ...sent, ...fields }))?.mentions;
    const otherBot = { id: OTHER_BOT, bot: true };
    assert.deepEqual(withLists({}), [OTHER_BOT, BOT, NOT_A_USER]);
    // The lists say less than the text: what is not listed is text.
    assert.deepEqual(withLists({ mentions: [] }), [NOT_A_USER]);
    assert.deepEqual(withLists({ mentions: [{ id: BOT }] }), [BOT, NOT_A_USER]);
    assert.deepEqual(withLists({ mention_roles: [] }), [OTHER_BOT, BOT]);
    assert.deepEqual(withLists({ mentions: [], mention_roles: [] }), []);
    // Whether the message mentions everyone changes nothing.
    assert.deepEqual(withLists({ mention_everyone: false }), [OTHER_BOT, BOT, NOT_A_USER]);
    // A user that Discord lists without the mark of a bot is a person, whatever its id.
    assert.deepEqual(withLists({ mentions: [{ id: OTHER_BOT }, { id: BOT }] }), [BOT, NOT_A_USER]);
    assert.deepEqual(withLists({ mentions: [{ id: OTHER_BOT, bot: false }, { id: BOT }] }), [
      BOT,
      NOT_A_USER,
    ]);
    assert.deepEqual(withLists({ mentions: [{ id: OTHER_BOT, bot: null }, { id: BOT }] }), [BOT, NOT_A_USER]);
    // The lists say more than the text: a bot that is listed counts, in front when it is another one.
    assert.deepEqual(withLists({ mentions: [{ id: BOT }, { id: IDS.owner }, otherBot] }), [
      OTHER_BOT,
      BOT,
      NOT_A_USER,
    ]);
    assert.deepEqual(withLists({ content: 'no token at all' }), [OTHER_BOT, NOT_A_USER, BOT]);
    assert.deepEqual(
      withLists({ content: 'no token at all', mentions: [{ id: IDS.owner }, { id: OTHER }] }),
      [NOT_A_USER],
    );
    // A role that Discord lists and that is no bot's own stands nowhere, with a token or without.
    assert.deepEqual(withLists({ mention_roles: [othersRole, ROLE, far(5)] }), [OTHER_BOT, BOT, NOT_A_USER]);
    assert.deepEqual(withLists({ mention_roles: [ROLE] }), [OTHER_BOT, BOT]);
  });

  it('cannot read a message whose list of mentions marks a user as a bot in a way that is no mark', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, `<@${OTHER_BOT}> run the tests`);
    for (const mark of ['true', 1, 0, {}, []]) {
      const outcomes = b.take('MESSAGE_CREATE', { ...sent, mentions: [{ id: OTHER_BOT, bot: mark }] });
      assert.deepEqual(verdicts(outcomes), ['nothing: unreadable mentions.bot'], JSON.stringify(mark));
    }
  });

  describe('a reply that mentions the author it answers', () => {
    // documented: resources/message (Allowed Mentions Object): `replied_user`, "whether to mention
    // the author of the message being replied to"; Help Center (Replies FAQ): a reply of a person
    // does so unless the person switches it off.

    it('at the top is a task for this bot when it answers this bot, with the switch on or off', () => {
      const b = bench();
      const answer = botPost(b, IDS.channel, { content: '끝났습니다' });
      for (const ping of [true, false]) {
        const reply = b.world.owner.reply(answer, 'now run the linter', { ping });
        assert.deepEqual(
          reply.mentions.map((user) => user.id),
          ping ? [BOT] : [],
        );
        const outcomes = b.take('MESSAGE_CREATE', reply);
        assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
        const message = messageIn(outcomes);
        assert.deepEqual(message?.mentions, ping ? [BOT] : []);
        assert.equal(message !== undefined && routed(message).kind, 'new_task');
      }
    });

    it('at the top is this machine’s when it answers a person: the author it answers is nobody a line calls', () => {
      const b = bench();
      const theirs = b.world.stranger.post(IDS.channel, 'what is going on here?');
      const texts: [typed: string, mentions: string[], becomes: string][] = [
        ['nothing much', [], 'a task: nothing much'],
        [`<@${BOT}> tell them`, [BOT], 'a task: tell them'],
        [`<@!${BOT}>, run the tests`, [BOT], 'a task: run the tests'],
        ['!status', [], 'the command status'],
      ];
      for (const [typed, mentions, becomes] of texts) {
        const reply = b.world.owner.reply(theirs, typed);
        assert.equal(reply.mentions.at(-1)?.id, OTHER, typed);
        const outcomes = b.take('MESSAGE_CREATE', reply);
        assert.deepEqual(verdicts(outcomes), ['allowed', 'remember'], typed);
        const message = messageIn(outcomes);
        assert.ok(message !== undefined);
        assert.deepEqual(message.mentions, mentions, typed);
        const intent = routed(message);
        const routedAs =
          intent.kind === 'new_task'
            ? `a task: ${intent.task.prompt}`
            : intent.kind === 'command' && 'name' in intent.command
              ? `the command ${intent.command.name}`
              : intent.kind;
        assert.equal(routedAs, becomes, typed);
      }
    });

    it('at the top is not handed on when it answers another bot: the author it answers is whom it calls', () => {
      const b = bench();
      const theirs = b.world.otherBot.post(IDS.channel, 'the build was deployed');
      const texts = ['nothing much', `<@${BOT}> tell them`, `<@!${BOT}>, run the tests`, '!status'];
      for (const text of texts) {
        const reply = b.world.owner.reply(theirs, text);
        assert.deepEqual([reply.mentions.at(-1)?.id, reply.mentions.at(-1)?.bot], [OTHER_BOT, true], text);
        assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', reply)), ['nothing: addressed_to_other'], text);
      }
      assert.equal(b.authors.size, 0);
      // The same answers to a webhook, which is nobody to mention, and with the switch off, mention nobody.
      const hook = b.world.webhook.post(IDS.channel, 'deployed');
      for (const reply of [
        b.world.owner.reply(hook, 'nothing much'),
        b.world.owner.reply(theirs, 'nothing much', { ping: false }),
      ]) {
        assert.deepEqual(reply.mentions, []);
        assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', reply)), ['allowed', 'remember']);
      }
    });

    it('at the top is not handed on when it answers this bot and its text calls another bot first, and is a task when the text names a person first', () => {
      const b = bench();
      const answer = botPost(b, IDS.channel, { content: '끝났습니다' });
      const reply = b.world.owner.reply(answer, `<@${OTHER_BOT}> what do you think of this?`);
      assert.deepEqual(
        reply.mentions.map((user) => user.id),
        [OTHER_BOT, BOT],
      );
      assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', reply)), ['nothing: addressed_to_other']);
      // The other way round the text addresses this bot, and the task is this bot's.
      const mine = b.world.owner.reply(answer, `<@${BOT}> ask <@${OTHER_BOT}> about this`);
      const message = messageIn(b.take('MESSAGE_CREATE', mine));
      assert.deepEqual(message?.mentions, [BOT, OTHER_BOT]);
      const intent = message === undefined ? undefined : routed(message);
      assert.equal(intent?.kind === 'new_task' && intent.task.prompt, `ask <@${OTHER_BOT}> about this`);
      // A person in front of the text calls nobody: the answer to this bot is this bot's task, as it was typed.
      const aside = b.world.owner.reply(answer, `<@${OTHER}> what do you think of this?`);
      assert.deepEqual(
        aside.mentions.map((user) => user.id),
        [OTHER, BOT],
      );
      const handedOn = messageIn(b.take('MESSAGE_CREATE', aside));
      assert.deepEqual(handedOn?.mentions, [BOT]);
      const started = handedOn === undefined ? undefined : routed(handedOn);
      assert.equal(
        started?.kind === 'new_task' && started.task.prompt,
        `<@${OTHER}> what do you think of this?`,
      );
    });

    it('in the thread of a task goes on with the task when it answers this bot or a person, and is left alone when it answers another bot', () => {
      const b = bench();
      const { thread } = task(b);
      const progress = botPost(b, thread, { content: '작업 중' });
      const theirs = b.world.stranger.post(thread, 'what is going on here?');
      const ofOtherBot = b.world.otherBot.post(thread, 'the build was deployed');
      const handedOn = (to: MessagePayload, text: string): InboundMessage => {
        const message = messageIn(b.take('MESSAGE_CREATE', b.world.owner.reply(to, text)));
        assert.ok(message !== undefined, text);
        return message;
      };
      const followUp = (text: string): Intent => ({
        kind: 'follow_up',
        thread: { channel: IDS.channel, threadTs: thread },
        text,
        attachmentsIgnored: false,
      });
      const toBot = handedOn(progress, 'and the linter');
      const toPerson = handedOn(theirs, 'nothing much');
      const toPersonForBot = handedOn(theirs, `<@${BOT}> and the linter`);
      const toOtherBot = handedOn(ofOtherBot, 'thank you');
      const toOtherBotForBot = handedOn(ofOtherBot, `<@${BOT}> and the linter`);
      assert.deepEqual(
        [
          toBot.mentions,
          toPerson.mentions,
          toPersonForBot.mentions,
          toOtherBot.mentions,
          toOtherBotForBot.mentions,
        ],
        [[BOT], [], [BOT], [OTHER_BOT], [OTHER_BOT, BOT]],
      );
      assert.deepEqual(routed(toBot, ownsEvery), followUp('and the linter'));
      assert.deepEqual(routed(toPerson, ownsEvery), followUp('nothing much'));
      assert.deepEqual(routed(toPersonForBot, ownsEvery), followUp('and the linter'));
      assert.deepEqual(routed(toOtherBot, ownsEvery), { kind: 'ignore', reason: 'addressed_to_other' });
      assert.deepEqual(routed(toOtherBotForBot, ownsEvery), { kind: 'ignore', reason: 'addressed_to_other' });
    });

    it('to a line of the owner is the next line of the owner, whether or not Discord lists the owner for it', () => {
      // Not known: whether Discord lists the author of a message that the same author answers.
      // The stand-in does. The owner is a person, and a person is nobody a line calls.
      const b = bench();
      const { first, thread } = task(b);
      for (const ping of [true, false]) {
        const atTop = b.world.owner.reply(first, 'and the linter', { ping });
        assert.deepEqual(
          atTop.mentions.map((user) => user.id),
          ping ? [IDS.owner] : [],
        );
        const outcomes = b.take('MESSAGE_CREATE', atTop);
        assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
        const started = messageIn(outcomes);
        assert.deepEqual(started?.mentions, []);
        assert.equal(started === undefined ? undefined : routed(started).kind, 'new_task');
      }
      const inThread = b.world.owner.reply(b.world.owner.post(thread, 'and the linter'), 'and the types');
      const message = messageIn(b.take('MESSAGE_CREATE', inThread));
      assert.deepEqual(message?.mentions, []);
      assert.deepEqual(message === undefined ? undefined : routed(message, ownsEvery), {
        kind: 'follow_up',
        thread: { channel: IDS.channel, threadTs: thread },
        text: 'and the types',
        attachmentsIgnored: false,
      });
    });
  });

  it('lets the core take the mention of this bot off the text of a task', () => {
    const b = bench();
    for (const typed of [`<@${BOT}> fix the build`, `<@!${BOT}>, fix the build`]) {
      const message = messageIn(b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, typed)));
      assert.ok(message !== undefined);
      const intent = routed(message);
      assert.equal(intent.kind === 'new_task' && intent.task.prompt, 'fix the build');
    }
  });

  it('in a thread, hands on a line that calls another bot first with whom it calls, and the core leaves it alone', () => {
    const b = bench();
    const othersRole = otherBotsRole(b);
    const { thread } = task(b);
    for (const [typed, mentions] of [
      [`<@${OTHER_BOT}> what do you think?`, [OTHER_BOT]],
      [`<@${OTHER_BOT}> <@${BOT}> !stop`, [OTHER_BOT, BOT]],
      [`<@${OTHER}> ask <@!${OTHER_BOT}> and then <@${BOT}>`, [OTHER_BOT, BOT]],
      [`<@&${othersRole}> the build is red`, [NOT_A_USER]],
      [`<@&${othersRole}> <@${BOT}> the build is red`, [NOT_A_USER, BOT]],
    ] as const) {
      const outcomes = b.take('MESSAGE_CREATE', b.world.owner.post(thread, typed));
      assert.deepEqual(verdicts(outcomes), ['allowed', 'remember']);
      const message = messageIn(outcomes);
      assert.ok(message !== undefined);
      assert.deepEqual(message.mentions, mentions);
      assert.deepEqual(routed(message, ownsEvery), { kind: 'ignore', reason: 'addressed_to_other' });
    }
  });

  it('in a thread, a line that mentions a person, a role that is no bot’s own or everybody is the task’s: its text is handed on as it was typed', () => {
    const b = bench();
    const { thread } = task(b);
    const lines: [typed: string, mentions: string[], routedAs: string][] = [
      [`<@${OTHER}> what do you think?`, [], `a reply: <@${OTHER}> what do you think?`],
      [`<@!${OTHER}> what do you think?`, [], `a reply: <@${OTHER}> what do you think?`],
      ['@here the build is red', [], 'a reply: @here the build is red'],
      ['@everyone look at this', [], 'a reply: @everyone look at this'],
      [`<@&${ROLE}> the build is red`, [], `a reply: <@&${ROLE}> the build is red`],
      [`<@&${ROLE}> <@${BOT}> the build is red`, [BOT], `a reply: <@&${ROLE}> <@${BOT}> the build is red`],
      [`<@${OTHER}> <@${BOT}> please go on`, [BOT], `a reply: <@${OTHER}> <@${BOT}> please go on`],
      // A command behind a name is a command, whoever the name is: the task of the thread is stopped.
      [`<@${OTHER}> !stop`, [], 'the command stop'],
    ];
    for (const [typed, mentions, routedAs] of lines) {
      const outcomes = b.take('MESSAGE_CREATE', b.world.owner.post(thread, typed));
      assert.deepEqual(verdicts(outcomes), ['allowed', 'remember'], typed);
      const message = messageIn(outcomes);
      assert.ok(message !== undefined);
      assert.deepEqual(message.mentions, mentions, typed);
      const intent = routed(message, ownsEvery);
      const became =
        intent.kind === 'follow_up'
          ? `a reply: ${intent.text}`
          : intent.kind === 'command' && 'name' in intent.command
            ? `the command ${intent.command.name}`
            : intent.kind;
      assert.equal(became, routedAs, typed);
    }
  });
});

// ----------------------------------------------------------------------------- an edit

describe('an update of a message', () => {
  it('is handed on as an edit when Discord marks the message as edited: who wrote it, what it holds now, and no time', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    b.take('MESSAGE_CREATE', sent);
    const edited = b.world.owner.edit(sent, `run the linter <@!${IDS.bot}>`);
    assert.equal(typeof edited.edited_timestamp, 'string');
    const outcomes = b.take('MESSAGE_UPDATE', edited);
    const ref = { channel: IDS.channel, ts: sent.id };
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref,
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          subtype: 'message_changed',
          text: `run the linter <@${IDS.bot}>`,
          mentions: [IDS.bot],
          hasFiles: false,
        },
      },
      { kind: 'remember', ref, userId: IDS.owner },
    ]);
    assert.deepEqual(verdicts(outcomes), ['allowed as message_changed', 'remember']);
  });

  it('is handed on as an edit of a message in a thread under the name the message was handed on with', () => {
    const b = bench();
    const { thread } = task(b);
    const reply = b.world.owner.post(thread, 'and the linter');
    const asNew = messageIn(b.take('MESSAGE_CREATE', reply));
    const asEdited = messageIn(b.take('MESSAGE_UPDATE', b.world.owner.edit(reply, 'and the formatter')));
    assert.deepEqual(asEdited?.ref, asNew?.ref);
    assert.equal(asEdited?.threadTs, thread);
    assert.equal(asEdited?.text, 'and the formatter');
    assert.equal(asEdited?.subtype, 'message_changed');
  });

  it('is no edit when Discord itself changed the message: a link preview, a pin, a thread', () => {
    // recalled, to be measured: such an update leaves the time of the last edit as it was.
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'see https://example.com/build');
    b.take('MESSAGE_CREATE', sent);
    const preview = b.world.amend(sent, { embeds: [{ type: 'link', url: 'https://example.com/build' }] });
    assert.equal(preview.edited_timestamp, null);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', preview)), ['nothing: not_an_edit']);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', b.world.amend(sent, { pinned: true }))), [
      'nothing: not_an_edit',
    ]);
    // What Discord sends when the bot starts the thread of the message: nothing of it is an edit.
    const started = b.during(() => {
      b.world.startThreadFromMessage(IDS.channel, sent.id, b.world.bot, { name: 'task' });
    });
    assert.deepEqual(verdicts(started), [
      'thread',
      'nothing: other_event',
      'nothing: not_an_edit',
      'refused: bot',
    ]);
  });

  it('is no edit when it carries no time of an edit at all', () => {
    // An update of this shape was reported: the ids of the message and its attachments, no more.
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const partial = { id: sent.id, channel_id: sent.channel_id, guild_id: sent.guild_id, attachments: [] };
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', partial)), ['nothing: not_an_edit']);
  });

  it('is handed on again for every later update of a message that was once edited: the core compares what it asks for', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'see https://example.com/build');
    b.world.owner.edit(sent, 'see https://example.com/builds');
    const preview = b.world.amend(sent, { embeds: [{ type: 'link', url: 'https://example.com/builds' }] });
    const message = messageIn(b.take('MESSAGE_UPDATE', preview));
    assert.equal(message?.subtype, 'message_changed');
    assert.equal(message?.text, 'see https://example.com/builds');
  });

  it('is handed on when the edit makes a message at the top call another bot, so that the core takes the message back', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    b.take('MESSAGE_CREATE', sent);
    // The other bot is called, and then a person is named: neither edit is kept from the core.
    for (const [somebody, mentions] of [
      [IDS.otherBot, [IDS.otherBot]],
      [IDS.stranger, []],
    ] as const) {
      const edited = b.world.owner.edit(sent, `<@${somebody}> run the tests`);
      const outcomes = b.take('MESSAGE_UPDATE', edited);
      assert.deepEqual(verdicts(outcomes), ['allowed as message_changed', 'remember']);
      const message = messageIn(outcomes);
      assert.ok(message !== undefined);
      assert.deepEqual(message.mentions, mentions);
      // As the core routes it, the message no longer asks for what it asked before.
      const intent = routed({ ...message, subtype: undefined });
      assert.notEqual(intent.kind === 'new_task' && intent.task.prompt, 'run the tests');
    }
  });

  it("is handed on as written by a bot when it is the bot's own edit, which authorization refuses without a word", () => {
    const b = bench();
    const activity = botPost(b, IDS.channel, { content: '작업 중' });
    const outcomes = b.during(() => {
      b.world.editMessage(IDS.channel, activity.id, b.world.bot, { content: '작업 중 (1분)' });
    });
    assert.deepEqual(verdicts(outcomes), ['refused: bot']);
    assert.equal(messageIn(outcomes)?.subtype, 'message_changed');
    assert.equal(messageIn(outcomes)?.botId, IDS.bot);
    assert.equal(b.authors.size, 0);
  });

  it('keeps the subtype that names its type when the message is none a person typed', () => {
    const b = bench();
    const notice = b.world.owner.system(IDS.channel, MESSAGE_TYPE.THREAD_CREATED, { content: 'a name' });
    const edited = { ...notice, edited_timestamp: discordTime(NOW) };
    const outcomes = b.take('MESSAGE_UPDATE', edited);
    assert.equal(messageIn(outcomes)?.subtype, `type_${MESSAGE_TYPE.THREAD_CREATED}`);
    assert.deepEqual(verdicts(outcomes), ['refused: subtype']);
  });

  it('is not handed on from anywhere a new message is not handed on from', () => {
    const b = bench();
    const inDm = b.world.owner.dm('run the tests');
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', b.world.owner.edit(inDm, 'run the linter'))), [
      'nothing: no_guild',
    ]);
    const elsewhere = b.world.owner.post(IDS.otherChannel, 'run the tests');
    const edited = b.world.owner.edit(elsewhere, 'run the linter');
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', edited)), ['lookup']);
    b.lookUp(IDS.otherChannel);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', edited)), ['nothing: other_channel']);
    assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', { ...edited, guild_id: ANOTHER_GUILD })), [
      'nothing: other_guild',
    ]);
  });

  it('is not handed on when the time of the edit is there and is no time', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const edited = b.world.owner.edit(sent, 'run the linter');
    for (const time of ['', 'yesterday', 0, 7, true, false, {}, [], [discordTime(NOW)]]) {
      assert.deepEqual(verdicts(b.take('MESSAGE_UPDATE', { ...edited, edited_timestamp: time })), [
        'nothing: unreadable edited_timestamp',
      ]);
    }
  });
});

// ----------------------------------------------------------------------------- a deletion

describe('a deletion of a message', () => {
  it('is handed on with the author the adapter remembers: no text, no mentions, no files, no time', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, `<@${IDS.bot}> run the tests`);
    b.take('MESSAGE_CREATE', sent);
    const deleted = b.world.owner.remove(sent);
    // documented: events/gateway-events (Message Delete): the three ids and nothing else.
    assert.deepEqual(Object.keys(deleted).sort(), ['channel_id', 'guild_id', 'id']);
    const outcomes = b.take('MESSAGE_DELETE', deleted);
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref: { channel: IDS.channel, ts: sent.id },
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          subtype: 'message_deleted',
          text: '',
          mentions: [],
          hasFiles: false,
        },
      },
    ]);
    assert.deepEqual(verdicts(outcomes), ['allowed as message_deleted']);
  });

  it('of a message in a thread is handed on under the name the message was handed on with', () => {
    const b = bench();
    const { thread } = task(b);
    const reply = b.world.owner.post(thread, 'and the linter');
    const asNew = messageIn(b.take('MESSAGE_CREATE', reply));
    const asDeleted = messageIn(b.take('MESSAGE_DELETE', b.world.owner.remove(reply)));
    assert.deepEqual(asDeleted?.ref, asNew?.ref);
    assert.equal(asDeleted?.threadTs, thread);
    assert.equal(asDeleted?.userId, IDS.owner);
  });

  it('is handed on for a message that was handed on as an edit only', () => {
    // The adapter started again after the message was sent, and saw the owner edit it.
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    b.take('MESSAGE_UPDATE', b.world.owner.edit(sent, 'run the linter'));
    assert.deepEqual(verdicts(b.take('MESSAGE_DELETE', b.world.owner.remove(sent))), [
      'allowed as message_deleted',
    ]);
  });

  it('is handed on without a user for a message the adapter does not remember having handed on', () => {
    assert.equal(
      discordProfile.deletionNamesAuthor,
      false,
      'the chat profile says that a deletion names none',
    );
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    // The adapter never saw the message, or has forgotten it: an earlier process handed it on.
    const outcomes = b.take('MESSAGE_DELETE', b.world.owner.remove(sent));
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref: { channel: IDS.channel, ts: sent.id },
          surface: 'dm',
          teamId: IDS.guild,
          subtype: 'message_deleted',
          text: '',
          mentions: [],
          hasFiles: false,
        },
      },
    ]);
    assert.equal(Object.hasOwn(messageIn(outcomes) ?? {}, 'userId'), false, 'the event names no user');
    assert.deepEqual(verdicts(outcomes), [TAKES_BACK]);
    // A message of the bot is never remembered, so its deletion names no user either.
    const own = botPost(b, IDS.channel, { content: '끝났습니다' });
    b.take('MESSAGE_CREATE', own);
    const removed = b.world.deleteMessage(IDS.channel, own.id, b.world.bot).d;
    assert.deepEqual(verdicts(b.take('MESSAGE_DELETE', removed)), [TAKES_BACK]);
    // Neither does that of a message that was not handed on because it called another bot.
    const forOther = b.world.owner.post(IDS.channel, `<@${IDS.otherBot}> hello`);
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', forOther)), ['nothing: addressed_to_other']);
    const unheard = b.take('MESSAGE_DELETE', b.world.owner.remove(forOther));
    assert.deepEqual(verdicts(unheard), [TAKES_BACK]);
    assert.equal(messageIn(unheard)?.userId, undefined);
  });

  it('of a message in a thread that the adapter does not remember is handed on without a user, under the name of the message', () => {
    const b = bench();
    const { thread } = task(b);
    const reply = b.world.owner.post(thread, 'and the linter');
    const outcomes = b.take('MESSAGE_DELETE', b.world.owner.remove(reply));
    assert.deepEqual(outcomes, [
      {
        kind: 'message',
        message: {
          kind: 'message',
          ref: { channel: IDS.channel, ts: `${thread}:${reply.id}` },
          threadTs: thread,
          surface: 'dm',
          teamId: IDS.guild,
          subtype: 'message_deleted',
          text: '',
          mentions: [],
          hasFiles: false,
        },
      },
    ]);
  });

  it('names the author the adapter remembers, whoever that is: a deletion of a message of a stranger is refused', () => {
    const b = bench();
    const sent = b.world.stranger.post(IDS.channel, 'run the tests');
    b.take('MESSAGE_CREATE', sent);
    const outcomes = b.take('MESSAGE_DELETE', b.world.stranger.remove(sent));
    assert.equal(messageIn(outcomes)?.userId, IDS.stranger);
    assert.deepEqual(verdicts(outcomes), ['refused: subtype']);
  });

  it('is handed on without a user when what the adapter remembers is no id of a user', () => {
    const b = bench();
    const deleted = b.world.owner.remove(b.world.owner.post(IDS.channel, 'run the tests'));
    for (const author of [undefined, '', 'owner', 7, null, {}, [IDS.owner], Number(IDS.owner)]) {
      const remembers: Known = { ...b.known, authorOf: () => author as string };
      const outcomes = readDispatch('MESSAGE_DELETE', deleted, remembers);
      assert.deepEqual(verdicts(outcomes), [TAKES_BACK], String(author));
      assert.equal(Object.hasOwn(messageIn(outcomes) ?? {}, 'userId'), false, String(author));
    }
  });

  it('is not handed on from anywhere a new message is not handed on from', () => {
    const b = bench();
    const everything: Known = { ...b.known, authorOf: () => IDS.owner };
    const inDm = b.world.owner.remove(b.world.owner.dm('run the tests'));
    assert.deepEqual(verdicts(readDispatch('MESSAGE_DELETE', inDm, everything)), ['nothing: no_guild']);
    const elsewhere = b.world.owner.remove(b.world.owner.post(IDS.otherChannel, 'run the tests'));
    assert.deepEqual(readDispatch('MESSAGE_DELETE', elsewhere, everything), [
      { kind: 'lookup', channelId: IDS.otherChannel },
    ]);
    b.lookUp(IDS.otherChannel);
    assert.deepEqual(verdicts(readDispatch('MESSAGE_DELETE', elsewhere, everything)), [
      'nothing: other_channel',
    ]);
    const abroad = { ...b.world.owner.remove(b.world.owner.post(IDS.channel, 'x')), guild_id: ANOTHER_GUILD };
    assert.deepEqual(verdicts(readDispatch('MESSAGE_DELETE', abroad, everything)), ['nothing: other_guild']);
  });

  describe('of several messages at once', () => {
    /** documented: events/gateway-events (Message Delete Bulk): `ids`, `channel_id`, `guild_id`. */
    const bulk = (channelId: string, ids: unknown): Json => ({
      ids,
      channel_id: channelId,
      guild_id: IDS.guild,
    });

    it('is taken for each message on its own', () => {
      const b = bench();
      const { thread } = task(b);
      const remembered = b.world.owner.post(thread, 'one');
      const unseen = b.world.owner.post(thread, 'two');
      const ofStranger = b.world.stranger.post(thread, 'three');
      b.take('MESSAGE_CREATE', remembered);
      b.take('MESSAGE_CREATE', ofStranger);
      const outcomes = b.take(
        'MESSAGE_DELETE_BULK',
        bulk(thread, [remembered.id, unseen.id, 'no id', ofStranger.id, 7]),
      );
      assert.deepEqual(verdicts(outcomes), [
        'allowed as message_deleted',
        TAKES_BACK,
        'nothing: unreadable ids',
        'refused: subtype',
        'nothing: unreadable ids',
      ]);
      assert.deepEqual(messageIn(outcomes)?.ref, { channel: IDS.channel, ts: `${thread}:${remembered.id}` });
      assert.equal(messageIn(outcomes)?.threadTs, thread);
      // Each names the author the adapter remembers for it, and the one it never saw names none.
      assert.deepEqual(
        outcomes.flatMap((outcome) => (outcome.kind === 'message' ? [outcome.message.userId] : [])),
        [IDS.owner, undefined, IDS.stranger],
      );
    });

    it('is nothing when it lists no message, and is not handed on when its list is none', () => {
      const b = bench();
      assert.deepEqual(verdicts(b.take('MESSAGE_DELETE_BULK', bulk(IDS.channel, []))), [
        'nothing: nothing_listed',
      ]);
      for (const ids of [undefined, null, IDS.owner, 7, {}, { 0: IDS.owner, length: 1 }]) {
        assert.deepEqual(verdicts(b.take('MESSAGE_DELETE_BULK', bulk(IDS.channel, ids))), [
          'nothing: unreadable ids',
        ]);
      }
    });

    it('asks once for a lookup of a channel the adapter has not learned about, and is dropped whole from elsewhere', () => {
      const b = bench();
      const ids = [far(11), far(12), far(13)];
      assert.deepEqual(b.take('MESSAGE_DELETE_BULK', bulk(UNKNOWN_CHANNEL, ids)), [
        { kind: 'lookup', channelId: UNKNOWN_CHANNEL },
      ]);
      b.channels.set(UNKNOWN_CHANNEL, 'elsewhere');
      assert.deepEqual(verdicts(b.take('MESSAGE_DELETE_BULK', bulk(UNKNOWN_CHANNEL, ids))), [
        'nothing: other_channel',
      ]);
      assert.deepEqual(
        verdicts(b.take('MESSAGE_DELETE_BULK', { ...bulk(IDS.channel, ids), guild_id: ANOTHER_GUILD })),
        ['nothing: other_guild'],
      );
      assert.deepEqual(
        verdicts(b.take('MESSAGE_DELETE_BULK', { ...bulk(IDS.channel, ids), guild_id: undefined })),
        ['nothing: no_guild'],
      );
    });
  });
});

// ----------------------------------------------------------------------------- a click

describe('a click on a button', () => {
  const APPROVE = 'approval.approve|apr_3q2-7wEAAQIDBAUGBwgJCg';
  const DENY = 'approval.deny|apr_3q2-7wEAAQIDBAUGBwgJCg';

  it('of the owner on a card at the top becomes an action, with the id and the token of the interaction beside it', () => {
    const b = bench();
    const posted = card(b, IDS.channel, [APPROVE, DENY]);
    const clicked = b.world.owner.click(posted, APPROVE);
    const outcomes = b.take('INTERACTION_CREATE', clicked);
    assert.equal(outcomes.length, 1);
    const [outcome] = outcomes;
    assert.ok(outcome?.kind === 'click');
    assert.deepEqual(outcome.action, {
      kind: 'action',
      teamId: IDS.guild,
      userId: IDS.owner,
      appId: IDS.application,
      on: { channel: IDS.channel, ts: posted.id },
      actionId: 'approval.approve',
      value: 'apr_3q2-7wEAAQIDBAUGBwgJCg',
      actionTs: clicked.id,
    });
    assert.equal(outcome.interaction.id, clicked.id);
    assert.equal(outcome.interaction.token(), clicked.token);
    assert.deepEqual(verdicts(outcomes), ['allowed']);
  });

  it('never shows the token of the interaction in what the core gets, or in the outcome written out', () => {
    const b = bench();
    const { thread } = task(b);
    for (const channelId of [IDS.channel, thread]) {
      const clicked = b.world.owner.click(card(b, channelId, [APPROVE]), APPROVE);
      assert.ok(clicked.token.length > 20);
      const [outcome] = b.take('INTERACTION_CREATE', clicked);
      assert.ok(outcome?.kind === 'click');
      const written = [
        JSON.stringify(outcome),
        inspect(outcome, { depth: 10, showHidden: true }),
        JSON.stringify(outcome.action),
        inspect(outcome.action, { depth: 10, showHidden: true }),
        String(outcome.interaction.token),
      ];
      assert.deepEqual(
        written.filter((text) => text.includes(clicked.token)),
        [],
      );
    }
  });

  it('on a card in a thread names the card by its thread and its id', () => {
    const b = bench();
    const { thread } = task(b);
    const posted = card(b, thread, [APPROVE, DENY]);
    const [outcome] = b.take('INTERACTION_CREATE', b.world.owner.click(posted, DENY));
    assert.ok(outcome?.kind === 'click');
    assert.deepEqual(outcome.action.on, { channel: IDS.channel, ts: `${thread}:${posted.id}` });
    assert.equal(outcome.action.threadTs, thread);
    assert.equal(outcome.action.actionId, 'approval.deny');
    assert.deepEqual(findMessage(IDS.channel, outcome.action.on), {
      channelId: thread,
      messageId: posted.id,
      threadId: thread,
    });
  });

  it('of a stranger is handed on, and authorization refuses it', () => {
    const b = bench();
    const outcomes = b.take(
      'INTERACTION_CREATE',
      b.world.stranger.click(card(b, IDS.channel, [APPROVE]), APPROVE),
    );
    const [outcome] = outcomes;
    assert.ok(outcome?.kind === 'click');
    assert.equal(outcome.action.userId, IDS.stranger);
    assert.deepEqual(verdicts(outcomes), ['refused: not_owner']);
  });

  it('that was delivered to another application is not handed on, and nothing of it is there to answer it with', () => {
    const b = bench();
    const { thread } = task(b);
    for (const channelId of [IDS.channel, thread]) {
      const clicked = b.world.owner.click(card(b, channelId, [APPROVE]), APPROVE);
      assert.equal(clicked.application_id, IDS.application);
      for (const application of [ANOTHER_APPLICATION, IDS.otherApplication, IDS.bot, IDS.owner]) {
        const outcomes = b.take('INTERACTION_CREATE', { ...clicked, application_id: application });
        assert.deepEqual(outcomes, [{ kind: 'nothing', reason: 'other_application' }]);
      }
    }
  });

  it('is not handed on by an adapter that was told another application, the user of the bot included', () => {
    const b = bench();
    const clicked = b.world.owner.click(card(b, IDS.channel, [APPROVE]), APPROVE);
    assert.deepEqual(verdicts(readDispatch('INTERACTION_CREATE', clicked, b.known)), ['allowed']);
    // The bot's user is not its application: an adapter that takes one for the other hands no click on.
    for (const applicationId of [ANOTHER_APPLICATION, IDS.bot]) {
      assert.deepEqual(verdicts(readDispatch('INTERACTION_CREATE', clicked, { ...b.known, applicationId })), [
        'nothing: other_application',
      ]);
    }
  });

  it('for another application is nothing for that before its button, its clicker or its thread is asked', () => {
    const b = bench();
    const { thread } = task(b);
    const clicked = b.world.owner.click(card(b, thread, [APPROVE]), APPROVE);
    const foreign = { ...clicked, application_id: ANOTHER_APPLICATION };
    const variants: Json[] = [
      { ...foreign, data: { ...clicked.data, custom_id: 'approve' } },
      { ...foreign, data: { ...clicked.data, custom_id: 7 } },
      { ...foreign, member: null },
      { ...foreign, id: null, token: '' },
    ];
    for (const variant of variants) {
      assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', variant)), ['nothing: other_application']);
    }
    // A thread the adapter has not learned about is not looked up for it.
    b.channels.clear();
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', foreign)), ['nothing: other_application']);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', clicked)), ['lookup']);
    // Where it stands still comes first, and so does what kind of interaction it is.
    b.lookUp(IDS.otherChannel);
    const elsewhere = b.world.owner.click(card(b, IDS.otherChannel, [APPROVE]), APPROVE);
    assert.deepEqual(
      verdicts(b.take('INTERACTION_CREATE', { ...elsewhere, application_id: ANOTHER_APPLICATION })),
      ['nothing: other_channel'],
    );
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...foreign, type: 2 })), [
      'nothing: not_a_button',
    ]);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...foreign, application_id: 7 })), [
      'nothing: unreadable application_id',
    ]);
  });

  it('carries an empty value when the button was written with none', () => {
    const b = bench();
    const [outcome] = b.take(
      'INTERACTION_CREATE',
      b.world.owner.click(card(b, IDS.channel, ['session.stop|']), 'session.stop|'),
    );
    assert.ok(outcome?.kind === 'click');
    assert.equal(outcome.action.actionId, 'session.stop');
    assert.equal(outcome.action.value, '');
  });

  it('is not handed on when its custom_id cannot be unpacked', () => {
    const b = bench();
    const customIds = ['approve', '|apr_1', 'approval.approve|apr_1|more', '|', 'approval.approve apr_1'];
    const posted = card(b, IDS.channel, customIds);
    assert.deepEqual(
      customIds.map((customId) =>
        verdicts(b.take('INTERACTION_CREATE', b.world.owner.click(posted, customId))),
      ),
      customIds.map(() => ['nothing: unknown_button']),
    );
  });

  it('is not handed on when it is no click on a button: a menu, a command, a modal, a ping', () => {
    const b = bench();
    const menu = botPost(b, IDS.channel, {
      content: '프로젝트를 고르세요',
      components: [
        {
          type: COMPONENT_TYPE.ACTION_ROW,
          components: [
            {
              type: COMPONENT_TYPE.STRING_SELECT,
              custom_id: APPROVE,
              options: [{ label: 'scratch', value: 'scratch' }],
            },
          ],
        },
      ],
    });
    const chosen = b.world.owner.select(menu, APPROVE, ['scratch']);
    assert.equal(chosen.data.component_type, COMPONENT_TYPE.STRING_SELECT);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', chosen)), ['nothing: not_a_button']);

    const clicked = b.world.owner.click(card(b, IDS.channel, [APPROVE]), APPROVE);
    // documented: interactions/receiving-and-responding (Interaction Type): 1 a ping, 2 a
    // command, 4 the completion of a command, 5 a modal that was submitted.
    const others: [kind: string, interaction: Json][] = [
      ['a ping', { ...clicked, type: 1, data: undefined, message: undefined }],
      [
        'a command',
        { ...clicked, type: 2, data: { id: far(21), name: 'status', type: 1 }, message: undefined },
      ],
      [
        'the completion of a command',
        { ...clicked, type: 4, data: { id: far(21), name: 'status', type: 1 } },
      ],
      ['a modal that was submitted', { ...clicked, type: 5, data: { custom_id: APPROVE, components: [] } }],
      ['a modal that was submitted from this button', { ...clicked, type: 5 }],
      ['a kind that is not documented', { ...clicked, type: 6 }],
      [
        'a menu of users',
        { ...clicked, data: { ...clicked.data, component_type: COMPONENT_TYPE.USER_SELECT } },
      ],
      [
        'a row of buttons',
        { ...clicked, data: { ...clicked.data, component_type: COMPONENT_TYPE.ACTION_ROW } },
      ],
    ];
    assert.equal(clicked.type, INTERACTION_TYPE.MESSAGE_COMPONENT);
    assert.deepEqual(
      others.map(([kind, interaction]) => [kind, verdicts(b.take('INTERACTION_CREATE', interaction))]),
      others.map(([kind]) => [kind, ['nothing: not_a_button']]),
    );
  });

  it('is not handed on from a direct message, another server, another channel or a thread of another channel', () => {
    const b = bench();
    const inDm = b.world.owner.click(card(b, IDS.dm, [APPROVE]), APPROVE);
    assert.equal(inDm.guild_id, undefined);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', inDm)), ['nothing: no_guild']);

    const here = b.world.owner.click(card(b, IDS.channel, [APPROVE]), APPROVE);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...here, guild_id: ANOTHER_GUILD })), [
      'nothing: other_guild',
    ]);

    b.lookUp(IDS.otherChannel);
    const elsewhere = b.world.owner.click(card(b, IDS.otherChannel, [APPROVE]), APPROVE);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', elsewhere)), ['nothing: other_channel']);

    const first = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    let thread = '';
    b.during(() => {
      thread = b.world.owner.startThread(first, 'task').id;
    });
    const inOtherThread = b.world.owner.click(card(b, thread, [APPROVE]), APPROVE);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', inOtherThread)), ['nothing: other_channel']);
  });

  it('is nothing for where it stands, whatever else of it cannot be read', () => {
    const b = bench();
    b.lookUp(IDS.otherChannel);
    const clicked = b.world.owner.click(card(b, IDS.otherChannel, [APPROVE]), APPROVE);
    const broken = { member: null, application_id: 7, id: null, token: '', channel_id: null };
    const elsewhere = {
      ...clicked,
      ...broken,
      data: { ...clicked.data, custom_id: 7 },
      message: { ...clicked.message, id: null },
    };
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', elsewhere)), ['nothing: other_channel']);
    const abroad = { ...clicked, ...broken, message: null, guild_id: ANOTHER_GUILD };
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', abroad)), ['nothing: other_guild']);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...abroad, guild_id: undefined })), [
      'nothing: no_guild',
    ]);
  });

  it('in a thread the adapter has not learned about asks for a lookup, and is handed on once the thread is known', () => {
    const b = bench();
    const { thread } = task(b);
    const clicked = b.world.owner.click(card(b, thread, [APPROVE]), APPROVE);
    b.channels.clear();
    const asked = b.take('INTERACTION_CREATE', clicked);
    assert.deepEqual(asked, [{ kind: 'lookup', channelId: thread }]);
    // The request holds nothing to answer the click with.
    assert.equal(JSON.stringify(asked).includes(clicked.token), false);
    // A click that would not be handed on anyway asks for nothing.
    const unknownButton = { ...clicked, data: { ...clicked.data, custom_id: 'approve' } };
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', unknownButton)), ['nothing: unknown_button']);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...clicked, token: '' })), [
      'nothing: unreadable token',
    ]);
    b.lookUp(thread);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', clicked)), ['allowed']);
  });

  it('is not handed on when the interaction and its message name two channels', () => {
    const b = bench();
    const { thread } = task(b);
    const clicked = b.world.owner.click(card(b, IDS.channel, [APPROVE]), APPROVE);
    assert.equal(clicked.channel_id, clicked.message.channel_id);
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...clicked, channel_id: thread })), [
      'nothing: unreadable channel_id',
    ]);
    // An interaction that names its channel only through its message is read by that.
    assert.deepEqual(verdicts(b.take('INTERACTION_CREATE', { ...clicked, channel_id: undefined })), [
      'allowed',
    ]);
  });

  it('is told apart from the next click on the same button by the id of its interaction', () => {
    const b = bench();
    const posted = card(b, IDS.channel, [APPROVE]);
    const times = [b.world.owner.click(posted, APPROVE), b.world.owner.click(posted, APPROVE)].map(
      (clicked) => {
        const [outcome] = b.take('INTERACTION_CREATE', clicked);
        return outcome?.kind === 'click' ? outcome.action.actionTs : undefined;
      },
    );
    assert.equal(new Set(times).size, 2);
    assert.equal(times.includes(undefined), false);
  });
});

// ----------------------------------------------------------------------------- the buttons of a card

describe('the custom_id of a button', () => {
  it('holds the action id and the value with one separator between them, and gives both back', () => {
    assert.equal(packCustomId('approval.approve', 'apr_1'), 'approval.approve|apr_1');
    assert.deepEqual(unpackCustomId('approval.approve|apr_1'), {
      actionId: 'approval.approve',
      value: 'apr_1',
    });
    assert.equal(packCustomId('session.stop', ''), 'session.stop|');
    assert.deepEqual(unpackCustomId('session.stop|'), { actionId: 'session.stop', value: '' });
  });

  it('gives back every button the bridge writes exactly as it was written', () => {
    // The ids of the bridge are a short word, an underscore and 22 characters (`randomIds`).
    const value = 'apr_3q2-7wEAAQIDBAUGBwgJCg';
    const actionIds = [
      ...Object.values(ACTIONS),
      ...[0, 7, 23].map((place) => `${ACTIONS.chooseProject}.${place}`),
    ];
    for (const actionId of actionIds) {
      const customId = packCustomId(actionId, value);
      assert.ok(customId !== undefined, `${actionId} cannot be packed`);
      assert.ok(customId.length <= CUSTOM_ID_LENGTH);
      assert.deepEqual(unpackCustomId(customId), { actionId, value });
    }
  });

  it('has room for the longest action id and the longest value the chat profile of Discord allows, and for no more', () => {
    // documented: components/reference (Button): a custom_id of at most 100 characters.
    assert.equal(CUSTOM_ID_LENGTH, 100);
    // A card of the chat profile of Discord carries an action id of 40 and a value of 59.
    const { actionIdLength, buttonValueLength } = discordProfile.limits.card;
    assert.deepEqual([actionIdLength, buttonValueLength], [40, 59]);
    const actionId = 'a'.repeat(actionIdLength);
    const value = 'v'.repeat(buttonValueLength);
    const customId = packCustomId(actionId, value);
    assert.equal(customId?.length, CUSTOM_ID_LENGTH);
    assert.deepEqual(unpackCustomId(customId), { actionId, value });
    assert.equal(packCustomId(actionId, `${value}v`), undefined);
    assert.equal(packCustomId(`${actionId}a`, value), undefined);
    assert.equal(unpackCustomId(`${actionId}a|${value}`), undefined);
    assert.equal(unpackCustomId(`${customId}v`), undefined);
  });

  it('cannot be written for an action id or a value that holds the separator, for an empty action id, or for what is no text', () => {
    const pairs: [actionId: unknown, value: unknown][] = [
      ['approval|approve', 'apr_1'],
      ['approval.approve', 'apr|1'],
      ['approval.approve|', 'apr_1'],
      ['|', ''],
      ['', 'apr_1'],
      ['', ''],
      [undefined, 'apr_1'],
      ['approval.approve', undefined],
      ['approval.approve', null],
      [7, 'apr_1'],
      ['approval.approve', 7],
      [['approval.approve'], 'apr_1'],
      // Half of a surrogate pair does not come back as it went: it is sent as U+FFFD.
      ['approval.approve', 'apr_\ud83d'],
      ['approval\udc00', 'apr_1'],
      // What cannot even be written as text is refused like the rest, and nothing is thrown.
      [Symbol('approval.approve'), 'apr_1'],
      ['approval.approve', Symbol('apr_1')],
      [
        {
          toString(): string {
            throw new Error('no text');
          },
        },
        'apr_1',
      ],
    ];
    assert.deepEqual(
      pairs.filter(([actionId, value]) => packCustomId(actionId as string, value as string) !== undefined),
      [],
    );
  });

  it('cannot be read when it is not one action id and one value: no separator, more than one, no action id, no text', () => {
    const customIds: unknown[] = [
      'approve',
      '',
      '|',
      '|apr_1',
      'approval.approve|apr_1|',
      'approval.approve||apr_1',
      '|approval.approve|apr_1',
      'approval.approve apr_1',
      'approval.approve:apr_1',
      'approval.approve｜apr_1',
      'approval.approve|apr_\ud83d',
      undefined,
      null,
      7,
      {},
      ['approval.approve|apr_1'],
      { actionId: 'approval.approve', value: 'apr_1' },
    ];
    assert.deepEqual(
      customIds.filter((customId) => unpackCustomId(customId) !== undefined),
      [],
    );
  });

  it('reads back as the pair it was written from, and writes back as the text it was read from', () => {
    const parts = [
      'a',
      'approval.approve',
      'project.choose.23',
      'apr_3q2-7wEAAQIDBAUGBwgJCg',
      '한글',
      ' ',
      ':',
      '.',
    ];
    for (const actionId of parts) {
      for (const value of ['', ...parts]) {
        const customId = packCustomId(actionId, value);
        assert.ok(customId !== undefined);
        const read = unpackCustomId(customId);
        assert.deepEqual(read, { actionId, value });
        assert.equal(packCustomId(read?.actionId ?? '', read?.value ?? ''), customId);
      }
    }
  });

  it('is written for exactly the pairs that can be read back, and read from exactly the texts that were written, whatever they hold', () => {
    const next = random(20_261_210);
    const half = String.fromCharCode(0xd83d);
    /** What an action id, a value and a custom_id are put together from: ids of the bridge, the separator, and what looks like it. */
    const pieces = [
      ...[
        '',
        '',
        'a',
        'approval.approve',
        'project.choose.23',
        'apr_3q2-7wEAAQIDBAUGBwgJCg',
        'sess_0000000001',
      ],
      ...['|', '|', '||', '｜', '%7C', '\\|', ' ', '\n', ':', '.', '/', '한글', '🙂', half, '\u0000'],
      ...[
        'x'.repeat(38),
        'x'.repeat(39),
        'x'.repeat(40),
        'v'.repeat(57),
        'v'.repeat(58),
        'v'.repeat(59),
        'v'.repeat(60),
      ],
    ];
    const text = (most: number): string => {
      let made = '';
      for (let left = Math.floor(next() * (most + 1)); left > 0; left -= 1) {
        made += pieces[Math.floor(next() * pieces.length)] ?? '';
      }
      return made;
    };
    let written = 0;
    let read = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const actionId = text(2);
      const value = text(2);
      const whole = `${actionId}|${value}`;
      // By a reading of its own: one separator, an action id in front of it, 100 characters, well-formed.
      const fits =
        actionId !== '' &&
        !actionId.includes('|') &&
        !value.includes('|') &&
        whole.length <= 100 &&
        whole.isWellFormed();
      const customId = packCustomId(actionId, value);
      assert.equal(customId, fits ? whole : undefined, JSON.stringify([actionId, value]));
      if (customId !== undefined) {
        written += 1;
        assert.deepEqual(unpackCustomId(customId), { actionId, value });
      }

      const given = next() < 0.5 ? `${text(1)}|${text(1)}` : text(3);
      const bars = given.split('|').length - 1;
      const readable = bars === 1 && !given.startsWith('|') && given.length <= 100 && given.isWellFormed();
      const pair = unpackCustomId(given);
      assert.equal(pair !== undefined, readable, JSON.stringify(given));
      if (pair !== undefined) {
        read += 1;
        assert.equal(`${pair.actionId}|${pair.value}`, given);
        assert.equal(packCustomId(pair.actionId, pair.value), given);
      }
    }
    // Both happen often enough for the run to say something.
    assert.ok(written > 2_000, `only ${written} pairs were written`);
    assert.ok(read > 2_000, `only ${read} texts were read`);
  });
});

// ----------------------------------------------------------------------------- where a thread hangs

describe('what the adapter learns about channels', () => {
  it('learns that a thread hangs below the machine channel when it is created there', () => {
    const b = bench();
    const first = b.world.owner.post(IDS.channel, 'run the tests');
    const created = b.world.owner.startThread(first, 'task');
    assert.equal(created.parent_id, IDS.channel);
    assert.deepEqual(readDispatch('THREAD_CREATE', created, b.known), [
      { kind: 'channel', channelId: first.id, standing: 'thread' },
    ]);
  });

  it('learns that a thread hangs elsewhere when it is created below another channel or in a forum', () => {
    const b = bench();
    const first = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    assert.deepEqual(readDispatch('THREAD_CREATE', b.world.owner.startThread(first, 'task'), b.known), [
      { kind: 'channel', channelId: first.id, standing: 'elsewhere' },
    ]);
    const post = b.world.owner.startPost(IDS.forum, 'a task', 'run the tests');
    assert.deepEqual(readDispatch('THREAD_CREATE', post.thread, b.known), [
      { kind: 'channel', channelId: post.thread.id, standing: 'elsewhere' },
    ]);
  });

  it('learns it again from every update of a thread: a new name, an end, a new beginning, a lock', () => {
    const b = bench();
    const { thread } = task(b);
    b.channels.clear();
    const updates = [
      b.world.owner.renameThread(thread, 'another name'),
      b.world.owner.archive(thread),
      b.world.owner.unarchive(thread),
      b.world.owner.lock(thread),
    ];
    assert.deepEqual(
      updates.map((update) => readDispatch('THREAD_UPDATE', update, b.known)),
      updates.map(() => [{ kind: 'channel', channelId: thread, standing: 'thread' }]),
    );
  });

  it('learns that a thread hangs elsewhere when an update names another channel as its parent', () => {
    const b = bench();
    const { thread } = task(b);
    const moved = { ...b.world.owner.renameThread(thread, 'another name'), parent_id: IDS.otherChannel };
    assert.deepEqual(b.take('THREAD_UPDATE', moved), [
      { kind: 'channel', channelId: thread, standing: 'elsewhere' },
    ]);
    assert.deepEqual(verdicts(b.take('MESSAGE_CREATE', b.world.owner.post(thread, 'still here?'))), [
      'nothing: other_channel',
    ]);
  });

  it('forgets a thread that was deleted', () => {
    const b = bench();
    const { thread } = task(b);
    assert.equal(b.channels.get(thread), 'thread');
    const deleted = b.world.owner.deleteThread(thread);
    // documented: events/gateway-events (Thread Delete): only these four fields.
    assert.deepEqual(Object.keys(deleted).sort(), ['guild_id', 'id', 'parent_id', 'type']);
    assert.deepEqual(b.take('THREAD_DELETE', deleted), [{ kind: 'forget', channelId: thread }]);
    assert.equal(b.channels.has(thread), false);
  });

  it('learns every thread the server lists when the bot connects, each on its own', () => {
    const b = bench();
    const mine = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
    const theirs = b.world.owner.startThread(b.world.owner.post(IDS.otherChannel, 'for the other'), 'task');
    const post = b.world.owner.startPost(IDS.forum, 'a task', 'run the tests').thread;
    const guild = b.world.guildCreateJson();
    // documented: resources/channel: a channel of a guild dispatch may come without `guild_id`.
    assert.equal(
      (guild.threads as Json[]).every((thread) => !('guild_id' in thread)),
      true,
    );
    // Behind the threads the server says which of its roles is the bot's own.
    assert.deepEqual(b.take('GUILD_CREATE', guild), [
      { kind: 'channel', channelId: mine.id, standing: 'thread' },
      { kind: 'channel', channelId: theirs.id, standing: 'elsewhere' },
      { kind: 'channel', channelId: post.id, standing: 'elsewhere' },
      { kind: 'bot_role', roleId: IDS.botRole },
    ]);
    const broken = { ...guild, threads: [{ id: mine.id }, 7, ...(guild.threads as Json[]).slice(1)] };
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', broken)), [
      'nothing: unreadable threads.type',
      'nothing: unreadable threads',
      'elsewhere',
      'elsewhere',
      'bot role',
    ]);
  });

  it('learns nothing from a server that lists no thread, is not available, or is another server', () => {
    const b = bench();
    const guild = b.world.guildCreateJson();
    assert.deepEqual(guild.threads, []);
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', guild)), ['nothing: nothing_listed', 'bot role']);
    // documented: events/gateway-events (Guild Create): an unavailable guild is its id and a mark.
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', { id: IDS.guild, unavailable: true })), [
      'nothing: nothing_listed',
    ]);
    b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
    const abroad = { ...b.world.guildCreateJson(), id: ANOTHER_GUILD };
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', abroad)), ['nothing: other_guild']);
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', { ...abroad, id: undefined })), [
      'nothing: unreadable id',
    ]);
    assert.deepEqual(verdicts(b.take('GUILD_CREATE', { ...b.world.guildCreateJson(), threads: {} })), [
      'nothing: unreadable threads',
      'bot role',
    ]);
    assert.equal(b.channels.size, 0);
  });

  it('learns every thread of a list that Discord sends when the bot gains access to a channel', () => {
    // documented: events/gateway-events (Thread List Sync): `guild_id`, `channel_ids`, `threads`, `members`.
    const b = bench();
    const mine = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
    const theirs = b.world.owner.startThread(b.world.owner.post(IDS.otherChannel, 'for the other'), 'task');
    const sync = {
      guild_id: IDS.guild,
      channel_ids: [IDS.channel, IDS.otherChannel],
      threads: [mine, theirs],
      members: [],
    };
    assert.deepEqual(b.take('THREAD_LIST_SYNC', sync), [
      { kind: 'channel', channelId: mine.id, standing: 'thread' },
      { kind: 'channel', channelId: theirs.id, standing: 'elsewhere' },
    ]);
    assert.deepEqual(verdicts(b.take('THREAD_LIST_SYNC', { ...sync, threads: [] })), [
      'nothing: nothing_listed',
    ]);
    assert.deepEqual(verdicts(b.take('THREAD_LIST_SYNC', { ...sync, guild_id: ANOTHER_GUILD })), [
      'nothing: other_guild',
    ]);
    assert.deepEqual(verdicts(b.take('THREAD_LIST_SYNC', { ...sync, guild_id: undefined })), [
      'nothing: unreadable guild_id',
    ]);
    assert.deepEqual(verdicts(b.take('THREAD_LIST_SYNC', { ...sync, threads: undefined })), [
      'nothing: unreadable threads',
    ]);
  });

  it('learns nothing from a thread event of another server', () => {
    const b = bench();
    const created = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
    const abroad = { ...created, guild_id: ANOTHER_GUILD };
    assert.deepEqual(verdicts(readDispatch('THREAD_CREATE', abroad, b.known)), ['nothing: other_guild']);
    assert.deepEqual(verdicts(readDispatch('THREAD_UPDATE', abroad, b.known)), ['nothing: other_guild']);
    const deleted = { ...b.world.owner.deleteThread(created.id), guild_id: ANOTHER_GUILD };
    assert.deepEqual(verdicts(readDispatch('THREAD_DELETE', deleted, b.known)), ['nothing: other_guild']);
  });

  describe('from the channel a lookup answers with', () => {
    const b = bench();
    const mine = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
    const theirs = b.world.owner.startThread(b.world.owner.post(IDS.otherChannel, 'for the other'), 'task');
    const hidden = b.world.owner.startThreadWithoutMessage(IDS.channel, 'notes', { private: true });
    const post = b.world.owner.startPost(IDS.forum, 'a task', 'run the tests').thread;
    const channelOf = (id: string): ChannelPayload => b.world.channelWithMember(b.world.channelOrRefuse(id));

    const answers: [what: string, channel: Json, standing: ChannelStanding][] = [
      ['a thread below the machine channel', channelOf(mine.id), 'thread'],
      ['a private thread below the machine channel', channelOf(hidden.id), 'thread'],
      ['a thread below another channel', channelOf(theirs.id), 'elsewhere'],
      ['a post of a forum', channelOf(post.id), 'elsewhere'],
      ['another text channel', channelOf(IDS.otherChannel), 'elsewhere'],
      ['a forum', channelOf(IDS.forum), 'elsewhere'],
      ['a direct message channel', channelOf(IDS.dm), 'elsewhere'],
      [
        'a thread of another server below a channel of that server',
        { ...channelOf(theirs.id), guild_id: ANOTHER_GUILD },
        'elsewhere',
      ],
      [
        'a channel that names the machine channel as its parent and is no thread',
        { ...channelOf(IDS.otherChannel), parent_id: IDS.channel },
        'elsewhere',
      ],
      [
        'an announcement thread below the machine channel',
        { ...channelOf(mine.id), type: CHANNEL_TYPE.ANNOUNCEMENT_THREAD },
        'thread',
      ],
    ];

    for (const [what, channel, standing] of answers) {
      it(`takes ${what} for ${standing === 'thread' ? 'a thread of the machine' : 'something else'}`, () => {
        assert.deepEqual(readChannel(channel, b.known), { kind: 'channel', channelId: channel.id, standing });
      });
    }

    it('learns nothing from an answer that cannot be read', () => {
      const thread = channelOf(mine.id);
      const answersOf: [channel: unknown, becomes: string][] = [
        [undefined, 'nothing: unreadable'],
        [null, 'nothing: unreadable'],
        ['', 'nothing: unreadable'],
        [[thread], 'nothing: unreadable'],
        [{}, 'nothing: unreadable id'],
        [{ ...thread, id: Number(mine.id) }, 'nothing: unreadable id'],
        [{ ...thread, type: undefined }, 'nothing: unreadable type'],
        [{ ...thread, type: '11' }, 'nothing: unreadable type'],
        [{ ...thread, type: 11.5 }, 'nothing: unreadable type'],
        [{ ...thread, type: -1 }, 'nothing: unreadable type'],
        [{ ...thread, parent_id: undefined }, 'nothing: unreadable parent_id'],
        [{ ...thread, parent_id: null }, 'nothing: unreadable parent_id'],
        [{ ...thread, parent_id: 'machine-one' }, 'nothing: unreadable parent_id'],
        [{ ...thread, parent_id: [IDS.channel] }, 'nothing: unreadable parent_id'],
      ];
      assert.deepEqual(
        answersOf.map(([channel]) => verdictOf(readChannel(channel, b.known))),
        answersOf.map(([, becomes]) => becomes),
      );
    });

    it('does not ask a channel that is no thread where it hangs', () => {
      // documented: resources/channel (Channel Structure): `parent_id` of a channel is its category, or null.
      const text = channelOf(IDS.otherChannel);
      assert.equal(text.parent_id, null);
      for (const parent of [undefined, null, 7, 'a category']) {
        assert.equal(verdictOf(readChannel({ ...text, parent_id: parent }, b.known)), 'elsewhere');
      }
    });
  });
});

// ----------------------------------------------------------------------------- the bot's own role

describe("the bot's own role", () => {
  const BOT = IDS.bot;
  const OTHER = IDS.stranger;
  const ROLE = IDS.role;
  const OWN = IDS.botRole;

  /** A bench whose adapter was told the roles of the server, as it is when the bot connects. */
  function connected(): Bench {
    const b = bench();
    b.take('GUILD_CREATE', b.world.guildCreateJson());
    return b;
  }

  /** What Discord sends for what happens to a role: the one dispatch of it, not taken yet. */
  function roleEvent(b: Bench, act: () => void): { name: string; data: Json } {
    const from = b.world.emitted.length;
    act();
    const events = b.world.emitted.slice(from);
    assert.equal(events.length, 1);
    return { name: events[0]?.t ?? '', data: events[0]?.d ?? {} };
  }

  /** The roles a server lists, each as its id and its tags. */
  const rolesOf = (guild: Json): unknown[] => (guild.roles as Json[]).map((role) => [role.id, role.tags]);

  const NOTHING_OF_IT = { kind: 'nothing', reason: 'other_event' };

  describe('as the server shows it', () => {
    it('is the role whose tags name this bot: the server says which of its roles that is when the bot connects', () => {
      // documented: topics/permissions (Role Tags Structure): `bot_id`, "the id of the bot this
      // role belongs to"; resources/guild (Guild Structure): `roles`, "roles in the guild".
      const b = bench();
      const guild = b.world.guildCreateJson();
      assert.deepEqual(rolesOf(guild), [
        [IDS.guild, undefined],
        [ROLE, undefined],
        [OWN, { bot_id: BOT }],
      ]);
      assert.equal(b.known.botRoleId, undefined);
      assert.deepEqual(b.take('GUILD_CREATE', guild), [
        { kind: 'nothing', reason: 'nothing_listed' },
        { kind: 'bot_role', roleId: OWN },
      ]);
      assert.equal(b.known.botRoleId, OWN);
    });

    it('is none of the roles of another bot, of an application, or of nobody', () => {
      const b = bench();
      b.world.removeRole(OWN);
      const theirs = b.world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot });
      const guild = b.world.guildCreateJson();
      assert.deepEqual(rolesOf(guild), [
        [IDS.guild, undefined],
        [ROLE, undefined],
        [theirs.id, { bot_id: IDS.otherBot }],
      ]);
      const none = [{ kind: 'nothing', reason: 'nothing_listed' }, { kind: 'bot_role' }];
      // The role of another bot is that bot's own, which the server says as well.
      const ofAnother = (roleId: string): Outcome => ({ kind: 'other_bot_role', roleId, is: true });
      assert.deepEqual(b.take('GUILD_CREATE', guild), [...none, ofAnother(theirs.id)]);
      assert.deepEqual(readDispatch('GUILD_CREATE', { ...guild, roles: [] }, b.known), none);
      // The bot is told apart from its application, also where the two would be the same number:
      // a role whose tags name another id than the bot's user is another bot's.
      const ofTheApplication = [{ id: far(7), name: 'bridge', tags: { bot_id: IDS.application } }];
      assert.deepEqual(readDispatch('GUILD_CREATE', { ...guild, roles: ofTheApplication }, b.known), [
        ...none,
        ofAnother(far(7)),
      ]);
      // A tag of another kind makes no role the bot's, and none another bot's.
      const linked = [{ id: far(7), name: 'bridge', tags: { integration_id: BOT, guild_connections: null } }];
      assert.deepEqual(readDispatch('GUILD_CREATE', { ...guild, roles: linked }, b.known), none);
      assert.equal(b.known.botRoleId, undefined);
    });

    it('takes no role for a bot’s own whose tags name no bot, whatever else they name and whether or not Discord manages the role: a line that names such a role first is this machine’s', () => {
      // documented: topics/permissions (Role Tags Structure): beside `bot_id` the tags of a role
      // may name an integration and a subscription, and say by a key that holds `null` that the
      // role is the one of the boosters, is for purchase, or is a linked role; (Role Structure):
      // `managed`, "whether this role is managed by an integration".
      const b = connected();
      const tagged: Json[] = [
        {},
        { bot_id: null },
        { integration_id: far(31) },
        { premium_subscriber: null },
        { subscription_listing_id: far(32), available_for_purchase: null },
        { guild_connections: null },
        { integration_id: IDS.otherBot, premium_subscriber: null, guild_connections: null },
      ];
      const roles = tagged.map((tags, index) => ({
        id: far(40 + index),
        name: `role ${index}`,
        managed: true,
        tags,
      }));
      const guild = b.world.guildCreateJson();
      // As the server lists them when the bot connects: the bot's own role is said, and nothing of these.
      assert.deepEqual(b.take('GUILD_CREATE', { ...guild, roles: [...(guild.roles as Json[]), ...roles] }), [
        { kind: 'nothing', reason: 'nothing_listed' },
        { kind: 'bot_role', roleId: OWN },
      ]);
      const sent = b.world.owner.post(IDS.channel, 'run the tests');
      for (const role of roles) {
        const where = JSON.stringify(role.tags);
        // As they are made or changed while it is connected.
        for (const name of ['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE']) {
          assert.deepEqual(b.take(name, { guild_id: IDS.guild, role }), [NOTHING_OF_IT], where);
        }
        const typed = `<@&${role.id}> run the tests`;
        const outcomes = b.take('MESSAGE_CREATE', { ...sent, content: typed, mention_roles: [role.id] });
        assert.deepEqual(verdicts(outcomes), ['allowed', 'remember'], where);
        assert.deepEqual(messageIn(outcomes)?.mentions, [], where);
        assert.equal(messageIn(outcomes)?.text, typed, where);
      }
      assert.equal(b.otherBotRoles.size, 0);
      assert.equal(b.known.botRoleId, OWN);
    });

    it('is the first of the roles the server lists for this bot when it lists two', () => {
      const b = bench();
      const second = b.world.addRole({ name: 'bridge-bot again', mentionable: false, botId: BOT });
      const guild = b.world.guildCreateJson();
      assert.deepEqual(b.take('GUILD_CREATE', guild).at(-1), { kind: 'bot_role', roleId: OWN });
      const reversed = { ...guild, roles: [...(guild.roles as Json[])].reverse() };
      assert.deepEqual(b.take('GUILD_CREATE', reversed).at(-1), { kind: 'bot_role', roleId: second.id });
      assert.equal(b.known.botRoleId, second.id);
    });

    it('stays as it was known when a server lists no roles at all, and goes when the roles it lists name the bot no more', () => {
      const b = connected();
      const guild = b.world.guildCreateJson();
      // documented: events/gateway-events (Guild Create): an unavailable guild is its id and a mark.
      const unavailable = { id: IDS.guild, unavailable: true };
      assert.deepEqual(verdicts(b.take('GUILD_CREATE', unavailable)), ['nothing: nothing_listed']);
      for (const roles of [undefined, null]) {
        assert.deepEqual(verdicts(b.take('GUILD_CREATE', { ...guild, roles })), ['nothing: nothing_listed']);
      }
      assert.equal(b.known.botRoleId, OWN);

      b.world.removeRole(OWN);
      assert.deepEqual(verdicts(b.take('GUILD_CREATE', b.world.guildCreateJson())), [
        'nothing: nothing_listed',
        'no bot role',
      ]);
      assert.equal(b.known.botRoleId, undefined);
    });

    it('is told of a server whose threads cannot be read, and the threads of a server whose roles cannot be read are learned', () => {
      const b = connected();
      const mine = b.world.owner.startThread(b.world.owner.post(IDS.channel, 'run the tests'), 'task');
      const guild = b.world.guildCreateJson();
      assert.deepEqual(verdicts(readDispatch('GUILD_CREATE', { ...guild, threads: 7 }, b.known)), [
        'nothing: unreadable threads',
        'bot role',
      ]);
      const unread: [what: string, roles: unknown, said: string][] = [
        ['what is no list', 'none', 'nothing: unreadable roles'],
        ['an object that looks like a list', { 0: {}, length: 1 }, 'nothing: unreadable roles'],
        ['a role that is no object', [...(guild.roles as Json[]), 7], 'nothing: unreadable roles'],
        [
          'a role without an id',
          [{ name: 'no id' }, ...(guild.roles as Json[])],
          'nothing: unreadable roles.id',
        ],
        ['tags that are no object', [{ id: far(7), tags: 'bot' }], 'nothing: unreadable roles.tags'],
        [
          'a bot that is no id',
          [...(guild.roles as Json[]), { id: far(7), tags: { bot_id: 'this bot' } }],
          'nothing: unreadable roles.tags.bot_id',
        ],
      ];
      for (const [what, roles, said] of unread) {
        // One role that cannot be read: the list says nothing of the bot's role, and nothing is forgotten.
        assert.deepEqual(verdicts(b.take('GUILD_CREATE', { ...guild, roles })), ['thread', said], what);
        assert.equal(b.known.botRoleId, OWN, what);
      }
      assert.equal(b.channels.get(mine.id), 'thread');
    });
  });

  describe('while the bot is connected', () => {
    it('is learned from a role that is made or changed, when its tags name this bot', () => {
      // documented: events/gateway-events (Guild Role Create, Guild Role Update): `guild_id` and `role`.
      const b = bench();
      b.world.removeRole(OWN);
      b.take('GUILD_CREATE', b.world.guildCreateJson());
      assert.equal(b.known.botRoleId, undefined);

      const made = roleEvent(b, () => {
        b.world.addRole({ name: 'bridge-bot', mentionable: false, botId: BOT });
      });
      const roleId = (made.data.role as Json).id;
      assert.deepEqual(
        [made.name, Object.keys(made.data).sort()],
        ['GUILD_ROLE_CREATE', ['guild_id', 'role']],
      );
      assert.deepEqual(b.take(made.name, made.data), [{ kind: 'bot_role', roleId }]);
      assert.equal(b.known.botRoleId, roleId);

      const changed = roleEvent(b, () => {
        b.world.changeRole(String(roleId), { name: 'bridge' });
      });
      assert.equal(changed.name, 'GUILD_ROLE_UPDATE');
      assert.deepEqual(b.take(changed.name, changed.data), [{ kind: 'bot_role', roleId }]);
      // An update is enough, also for an adapter that has not heard of the role before.
      assert.deepEqual(readDispatch(changed.name, changed.data, bench().known), [
        { kind: 'bot_role', roleId },
      ]);
    });

    it('is not learned from a role of another bot or of nobody: such an event says nothing of the bot’s own role', () => {
      const b = connected();
      let theirs = '';
      const outcomes = b.during(() => {
        const auditors = b.world.addRole({ name: 'auditors' });
        b.world.changeRole(auditors.id, { mentionable: false });
        b.world.changeRole(ROLE, { name: 'ops' });
        theirs = b.world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot }).id;
        b.world.removeRole(auditors.id);
      });
      // The role of another bot is learned as that, and nothing else is said of any of them.
      assert.deepEqual(outcomes, [
        NOTHING_OF_IT,
        NOTHING_OF_IT,
        NOTHING_OF_IT,
        { kind: 'other_bot_role', roleId: theirs, is: true },
        NOTHING_OF_IT,
      ]);
      assert.equal(b.known.botRoleId, OWN);
    });

    it('is forgotten when the role is deleted', () => {
      // documented: events/gateway-events (Guild Role Delete): `guild_id` and `role_id`.
      const b = connected();
      const deleted = roleEvent(b, () => b.world.removeRole(OWN));
      assert.deepEqual(deleted, {
        name: 'GUILD_ROLE_DELETE',
        data: { guild_id: IDS.guild, role_id: OWN },
      });
      assert.deepEqual(b.take(deleted.name, deleted.data), [{ kind: 'bot_role' }]);
      assert.equal(b.known.botRoleId, undefined);
      // The same event once more is about a role the adapter knows nothing of.
      assert.deepEqual(b.take(deleted.name, deleted.data), [NOTHING_OF_IT]);
    });

    it('is forgotten when an update of the role no longer names this bot in its tags', () => {
      const b = connected();
      const update = roleEvent(b, () => {
        b.world.changeRole(OWN, { name: 'renamed' });
      });
      const { tags: _tags, ...untagged } = update.data.role as Json;
      const noLonger: unknown[] = [
        untagged,
        { ...untagged, tags: null },
        { ...untagged, tags: {} },
        { ...untagged, tags: { bot_id: null } },
      ];
      for (const role of noLonger) {
        assert.deepEqual(readDispatch('GUILD_ROLE_UPDATE', { ...update.data, role }, b.known), [
          { kind: 'bot_role' },
        ]);
      }
      // Tags that name another bot say both: the bot has no role of its own, and the role is that bot's.
      const ofAnother = { ...untagged, tags: { bot_id: IDS.otherBot } };
      assert.deepEqual(readDispatch('GUILD_ROLE_UPDATE', { ...update.data, role: ofAnother }, b.known), [
        { kind: 'bot_role' },
        { kind: 'other_bot_role', roleId: OWN, is: true },
      ]);
      // The same update of a role the adapter did not take for the bot's own is nothing.
      assert.deepEqual(readDispatch('GUILD_ROLE_UPDATE', { ...update.data, role: untagged }, bench().known), [
        NOTHING_OF_IT,
      ]);
    });

    it('is learned from no role event of another server, and from none that cannot be read', () => {
      const b = connected();
      const made = roleEvent(b, () => {
        b.world.addRole({ name: 'bridge-bot again', mentionable: false, botId: BOT });
      });
      const deleted = roleEvent(b, () => b.world.removeRole(OWN));
      const seen = (name: string, data: Json): string[] => verdicts(b.take(name, data));

      for (const name of ['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE']) {
        assert.deepEqual(seen(name, { ...made.data, guild_id: ANOTHER_GUILD }), ['nothing: other_guild']);
        assert.deepEqual(seen(name, { ...made.data, guild_id: undefined }), ['nothing: unreadable guild_id']);
        assert.deepEqual(seen(name, { ...made.data, role: undefined }), ['nothing: unreadable role']);
        assert.deepEqual(seen(name, { ...made.data, role: [made.data.role] }), ['nothing: unreadable role']);
        assert.deepEqual(seen(name, { ...made.data, role: { tags: { bot_id: BOT } } }), [
          'nothing: unreadable role.id',
        ]);
      }
      assert.deepEqual(seen('GUILD_ROLE_DELETE', { ...deleted.data, guild_id: ANOTHER_GUILD }), [
        'nothing: other_guild',
      ]);
      assert.deepEqual(seen('GUILD_ROLE_DELETE', { role_id: OWN }), ['nothing: unreadable guild_id']);
      assert.deepEqual(seen('GUILD_ROLE_DELETE', { guild_id: IDS.guild }), ['nothing: unreadable role_id']);
      assert.deepEqual(seen('GUILD_ROLE_DELETE', { guild_id: IDS.guild, role_id: 7 }), [
        'nothing: unreadable role_id',
      ]);
      assert.equal(b.known.botRoleId, OWN);
    });

    it('is not asked for while the adapter was not told who the bot is', () => {
      const b = connected();
      const made = roleEvent(b, () => {
        b.world.addRole({ name: 'bridge-bot again', mentionable: false, botId: BOT });
      });
      const deleted = roleEvent(b, () => b.world.removeRole(OWN));
      const untold: Known = { ...b.known, botUserId: '' };
      for (const { name, data } of [made, deleted, { name: 'GUILD_ROLE_UPDATE', data: made.data }]) {
        assert.deepEqual(verdicts(readDispatch(name, data, untold)), ['nothing: unconfigured'], name);
      }
    });
  });

  describe('in the mentions of a message', () => {
    /** Another bot of the server, and the role the adapter has learned to be its own. */
    const OTHER_BOT = IDS.otherBot;
    const OTHERS_ROLE = far(7);
    const isOtherBotRole = (role: string): boolean => role === OTHERS_ROLE;

    /** What Discord lists for a message: the users, of whom it marks the two bots as bots, and the roles. */
    const lists = (users: string[] = [], roles: string[] = []): Listed => ({
      users,
      bots: users.filter((user) => user === BOT || user === OTHER_BOT),
      roles,
    });

    /** Whom a text calls for this bot, whose own role is known. */
    const mentioned = (typed: string, listed: Listed): string[] =>
      mentionsOf(typed, listed, BOT, OWN, isOtherBotRole);

    it('counts as a mention of this bot when Discord lists the role, in the place its token has in the text', () => {
      const cases: [typed: string, listed: Listed, mentions: string[]][] = [
        [`<@&${OWN}> fix the build`, lists([], [OWN]), [BOT]],
        [`<@&${OWN}> ask <@${OTHER_BOT}>`, lists([OTHER_BOT], [OWN]), [BOT, OTHER_BOT]],
        [`<@${OTHER_BOT}> and <@&${OWN}>`, lists([OTHER_BOT], [OWN]), [OTHER_BOT, BOT]],
        [`<@&${OWN}> and <@&${OTHERS_ROLE}>`, lists([], [OWN, OTHERS_ROLE]), [BOT, NOT_A_USER]],
        [`<@&${OTHERS_ROLE}> and <@&${OWN}>`, lists([], [OTHERS_ROLE, OWN]), [NOT_A_USER, BOT]],
        [`no space<@&${OWN}>around`, lists([], [OWN]), [BOT]],
        // A person, a role of nobody and everybody stand nowhere, in front of the role or behind it.
        [`<@&${OWN}> ask <@${OTHER}>`, lists([OTHER], [OWN]), [BOT]],
        [`<@${OTHER}> and <@&${OWN}>`, lists([OTHER], [OWN]), [BOT]],
        [`<@&${ROLE}> and <@&${OWN}>`, lists([], [ROLE, OWN]), [BOT]],
        [`@everyone <@&${OWN}> the build is red`, lists([], [OWN]), [BOT]],
        [`<@&${OWN}> tell @here`, lists([], [OWN]), [BOT]],
        // The role and the user are one bot: it stands in the list once, where the first of its tokens stands.
        [`<@&${OWN}> <@${BOT}> status`, lists([BOT], [OWN]), [BOT]],
        [`<@${OTHER_BOT}> <@${BOT}> <@&${OWN}>`, lists([OTHER_BOT, BOT], [OWN]), [OTHER_BOT, BOT]],
        [`<@&${OWN}> <@${OTHER_BOT}> <@${BOT}>`, lists([OTHER_BOT, BOT], [OWN]), [BOT, OTHER_BOT]],
        [`<@&${OWN}> <@&${OWN}>`, lists([], [OWN, OWN]), [BOT]],
        // The user of the bot stands in the text, and Discord lists the role alone: the role counts.
        [`<@${OTHER_BOT}> <@${BOT}> <@&${OWN}>`, lists([OTHER_BOT], [OWN]), [OTHER_BOT, BOT]],
      ];
      assert.deepEqual(
        cases.map(([typed, listed]) => mentioned(typed, listed)),
        cases.map(([, , mentions]) => mentions),
      );
    });

    it('is text that addresses nobody when Discord does not list the role: in code, or from somebody who may not mention it', () => {
      const typed = [
        `<@&${OWN}> fix the build`,
        `\`<@&${OWN}>\` what is this role?`,
        `<@&${OWN}`,
        `<@& ${OWN}>`,
        `<@&!${OWN}>`,
        `<@&0${OWN}>`,
      ];
      assert.deepEqual(
        typed.map((text) => mentioned(text, lists())),
        typed.map(() => []),
      );
      assert.deepEqual(mentioned(`<@&${OWN}> <@${OTHER_BOT}> look`, lists([OTHER_BOT])), [OTHER_BOT]);
      // The token of a user with the id of the role names no role, and nobody Discord lists.
      assert.deepEqual(mentioned(`<@${OWN}> <@${OTHER_BOT}> look`, lists([OTHER_BOT])), [OTHER_BOT]);
    });

    it('comes last, as this bot does, when Discord lists the role and no token names it', () => {
      const cases: [typed: string, listed: Listed, mentions: string[]][] = [
        ['run the tests', lists([], [OWN]), [BOT]],
        [`<@${OTHER_BOT}> look`, lists([OTHER_BOT], [OWN]), [OTHER_BOT, BOT]],
        ['run the tests', lists([OTHER_BOT], [OWN]), [OTHER_BOT, BOT]],
        // The role of another bot without a token stands in front as somebody else; the bot's own does not.
        ['run the tests', lists([], [OTHERS_ROLE, OWN]), [NOT_A_USER, BOT]],
        ['run the tests', lists([BOT], [OWN]), [BOT]],
        // A person and a role of nobody without a token stand nowhere.
        ['run the tests', lists([OTHER], [ROLE, OWN]), [BOT]],
        // A token of a user with the id of the role is no token of the role.
        [`<@${OWN}> run the tests`, lists([], [OWN]), [BOT]],
      ];
      assert.deepEqual(
        cases.map(([typed, listed]) => mentioned(typed, listed)),
        cases.map(([, , mentions]) => mentions),
      );
    });

    it('leaves the role of another bot somebody else, and every other role nobody', () => {
      const cases: [typed: string, listed: Listed, mentions: string[]][] = [
        [`<@&${OTHERS_ROLE}> look`, lists([], [OTHERS_ROLE]), [NOT_A_USER]],
        [`<@&${OTHERS_ROLE}> <@${BOT}> look`, lists([BOT], [OTHERS_ROLE]), [NOT_A_USER, BOT]],
        [`<@&${OTHERS_ROLE}> <@&${OWN}> look`, lists([], [OTHERS_ROLE, OWN]), [NOT_A_USER, BOT]],
        ['run the tests', lists([], [OTHERS_ROLE]), [NOT_A_USER]],
        ['run the tests', lists([BOT], [OTHERS_ROLE]), [NOT_A_USER, BOT]],
        [`<@&${ROLE}> look`, lists([], [ROLE]), []],
        [`<@&${ROLE}> <@${BOT}> look`, lists([BOT], [ROLE]), [BOT]],
        [`<@&${far(5)}> <@&${OWN}> look`, lists([], [far(5), OWN]), [BOT]],
        ['run the tests', lists([BOT], [ROLE]), [BOT]],
      ];
      assert.deepEqual(
        cases.map(([typed, listed]) => mentioned(typed, listed)),
        cases.map(([, , mentions]) => mentions),
      );
      // The bot's own role is never another bot's, whatever the adapter was told of it.
      assert.deepEqual(
        mentionsOf(`<@&${OWN}> look`, lists([], [OWN]), BOT, OWN, () => true),
        [BOT],
      );
    });

    it('calls nobody, like any role that is no bot’s own, while it is not known, or is known as what is no id of Discord', () => {
      const text = `<@&${OWN}> fix the build`;
      const unknown: unknown[] = [
        ...[undefined, null, '', 'the role', 7, Number(OWN), {}, [OWN]],
        ...[` ${OWN}`, `0${OWN}`, `<@&${OWN}>`, '1'.padEnd(16, '0'), '1'.padEnd(21, '0')],
      ];
      assert.deepEqual(mentionsOf(text, lists([], [OWN]), BOT), []);
      assert.deepEqual(
        unknown.map((role) => mentionsOf(text, lists([], [OWN]), BOT, role as string)),
        unknown.map(() => []),
      );
      // A role that is known and is not this one changes nothing either.
      assert.deepEqual(mentionsOf(text, lists([], [OWN]), BOT, ROLE), []);
      // What is no id is no role of the bot, also where the very same value stands in the list.
      for (const role of ['', 'the role', `0${OWN}`]) {
        assert.deepEqual(mentionsOf('run the tests', lists([], [role]), BOT, role), [], role);
      }
    });

    it('lists whom a text names with the role exactly as it lists whom the same text names with the user of the bot', () => {
      // Whatever else a text holds: a token of the role that Discord lists is read as a token of
      // the bot's user that Discord lists. The texts here hold no token of that user themselves.
      const next = random(20_261_209);
      const pick = <Value>(values: readonly Value[]): Value =>
        values[Math.floor(next() * values.length)] as Value;
      const USERS: string[] = [OTHER, IDS.owner, OTHER_BOT];
      const ROLES: string[] = [ROLE, far(5), OTHERS_ROLE];
      const pieces = [
        ...USERS.flatMap((user) => [`<@${user}>`, `<@!${user}>`, `\`<@${user}>\``]),
        ...ROLES.flatMap((role) => [`<@&${role}>`, `<@&${role}`]),
        ...[`<@&${OWN}>`, `<@&${OWN}>`, `<@&${OWN}>`, `<@&${OWN}`, `\`<@&${OWN}>\``],
        ...['@everyone', '@here', 'all@everyone', '<@', '>', '&', '!', ' ', ' ', '\n', 'run', '```'],
      ];
      const some = <Value>(values: readonly Value[]): Value[] => values.filter(() => next() < 0.4);
      let first = 0;
      let unplaced = 0;
      let behindAnother = 0;
      for (let round = 0; round < 20_000; round += 1) {
        const text = Array.from({ length: 1 + Math.floor(next() * 8) }, () => pick(pieces)).join('');
        const users = some(USERS);
        const roles = some(ROLES);
        const listsTheRole = next() < 0.7;
        const withRole = mentionsOf(
          text,
          lists(users, listsTheRole ? [...roles, OWN] : roles),
          BOT,
          OWN,
          isOtherBotRole,
        );
        const withUser = mentionsOf(
          text.replaceAll(`<@&${OWN}>`, `<@${BOT}>`),
          lists(listsTheRole ? [...users, BOT] : users, roles),
          BOT,
          undefined,
          isOtherBotRole,
        );
        assert.deepEqual(withRole, withUser, JSON.stringify([text, users, roles, listsTheRole]));
        if (withRole[0] === BOT) first += 1;
        if (withRole.includes(BOT) && withRole[0] !== BOT) behindAnother += 1;
        if (listsTheRole && !text.includes(`<@&${OWN}>`)) unplaced += 1;
      }
      // Each happens often enough for the run to say something.
      assert.ok(first > 300, `the role came first only ${first} times`);
      assert.ok(behindAnother > 300, `the role came behind another bot only ${behindAnother} times`);
      assert.ok(unplaced > 1_000, `only ${unplaced} lists held the role without its token`);
    });
  });

  describe('at the start of a text', () => {
    it('is taken off the text when Discord lists it, with the comma or colon behind it and the white space around it', () => {
      const cases: [typed: string, text: string][] = [
        [`<@&${OWN}> fix the build`, 'fix the build'],
        [`<@&${OWN}>fix the build`, 'fix the build'],
        [`<@&${OWN}>, fix the build`, 'fix the build'],
        [`<@&${OWN}>: fix the build`, 'fix the build'],
        [`<@&${OWN}>， 빌드를 고쳐 주세요`, '빌드를 고쳐 주세요'],
        [`<@&${OWN}>： 빌드를 고쳐 주세요`, '빌드를 고쳐 주세요'],
        [`  \n<@&${OWN}> \n fix the build\n`, 'fix the build\n'],
        [`<@&${OWN}>`, ''],
        [`<@&${OWN}>,`, ''],
        // A comma or a colon belongs to the mention only in front of white space or at the end.
        [`<@&${OWN}>:smile: hello`, ':smile: hello'],
        [`<@&${OWN}>,fix the build`, ',fix the build'],
        [`<@&${OWN}> , fix the build`, ', fix the build'],
        // One mention is taken off: what follows it stays, whoever it names.
        [`<@&${OWN}> <@&${OWN}> fix`, `<@&${OWN}> fix`],
        [`<@&${OWN}> <@${BOT}> fix`, `<@${BOT}> fix`],
        [`<@&${OWN}> <@!${OTHER}> look`, `<@${OTHER}> look`],
        // Anywhere else the token stays where it stands.
        [`fix the build, <@&${OWN}>`, `fix the build, <@&${OWN}>`],
        [`<@${BOT}> <@&${OWN}> fix`, `<@${BOT}> <@&${OWN}> fix`],
        // A sign that is no white space stands in front: the mention is not at the start.
        [`\u200b<@&${OWN}> fix`, `\u200b<@&${OWN}> fix`],
        [`> <@&${OWN}> fix`, `> <@&${OWN}> fix`],
        [`<@&${ROLE}> <@&${OWN}> fix`, `<@&${ROLE}> <@&${OWN}> fix`],
        ['fix the build', 'fix the build'],
        ['', ''],
      ];
      assert.deepEqual(
        cases.map(([typed]) => typedText(typed, OWN)),
        cases.map(([, text]) => text),
      );
    });

    it('stays in the text when no role is named as the one Discord lists, or what is named is no id of Discord', () => {
      const typed = `<@&${OWN}>, fix the build`;
      assert.equal(typedText(typed), typed);
      for (const role of [undefined, null, '', 'the role', 7, {}, [OWN], ` ${OWN}`, `0${OWN}`, ROLE]) {
        assert.equal(typedText(typed, role as string), typed, String(role));
      }
      // The old form of a user mention is rewritten all the same.
      assert.equal(typedText(`<@&${OWN}> <@!${OTHER}> look`), `<@&${OWN}> <@${OTHER}> look`);
    });

    it('is taken off as the core takes the mention of this bot off: what the core makes of the two texts is the same', () => {
      // `core/router.ts` takes one leading mention of the bot's user off a text, with an address
      // mark directly behind it and the white space around it. The core does not know a role, so
      // the conversion takes the mention of the role off by the same rule.
      const fronts = ['', ' ', '\n', '\t  ', '\u3000', '\ufeff'];
      const rests = [
        ...[' fix the build', 'fix the build', ', fix the build', ': fix the build', ',fix', ':smile: hi'],
        ...['， 고쳐 주세요', '： 고쳐 주세요', '\n\nfix the build', '  ,  fix', ' , fix', ',', ', ', ':'],
        ...['', ' ', '\n', ' !status', ', !stop', ': !help me', ' claude: fix the build', '\u200b fix'],
        ...[` <@${OTHER}> look`, ` <@!${OTHER}>, look`, ' `code`', '|label> x', '> x', '>> x', ' auto: x'],
      ];
      const b = connected();
      const { thread } = task(b);
      let compared = 0;
      for (const where of [IDS.channel, thread]) {
        for (const front of fronts) {
          for (const rest of rests) {
            const viaRole = messageIn(
              b.take('MESSAGE_CREATE', b.world.owner.post(where, `${front}<@&${OWN}>${rest}`)),
            );
            const viaUser = messageIn(
              b.take('MESSAGE_CREATE', b.world.owner.post(where, `${front}<@${BOT}>${rest}`)),
            );
            const typed = JSON.stringify([where === thread ? 'in the thread' : 'at the top', front, rest]);
            assert.ok(viaRole !== undefined && viaUser !== undefined, typed);
            assert.deepEqual(viaRole.mentions, viaUser.mentions, typed);
            // What the core hands an agent, or runs as a command: the same for both.
            const made = [viaRole, viaUser].map((message) => {
              const intent = routed(message, ownsEvery);
              if (intent.kind === 'new_task') return ['new_task', intent.task];
              if (intent.kind === 'follow_up') return ['follow_up', intent.text];
              return intent.kind === 'command' ? ['command', intent.command] : [intent.kind];
            });
            assert.deepEqual(made[0], made[1], typed);
            compared += 1;
          }
        }
      }
      assert.equal(compared, 2 * fronts.length * rests.length);
    });
  });

  describe('in a message of the owner', () => {
    type Line = {
      first: string;
      /** What the owner types: a text, or one that names the role of the other bot, which the bench makes first. */
      typed: string | ((othersRole: string) => string);
      becomes: string[];
      text?: string | ((othersRole: string) => string);
      mentions?: string[];
    };
    const HANDED_ON = ['allowed', 'remember'];
    const lines: Line[] = [
      {
        first: 'the role of this bot',
        typed: `<@&${OWN}> fix the build`,
        becomes: HANDED_ON,
        text: 'fix the build',
        mentions: [BOT],
      },
      {
        first: 'the role of this bot, with a comma behind it',
        typed: `<@&${OWN}>, fix the build`,
        becomes: HANDED_ON,
        text: 'fix the build',
        mentions: [BOT],
      },
      {
        first: 'the role of this bot, with a person behind it',
        typed: `<@&${OWN}> ask <@${OTHER}> about the build`,
        becomes: HANDED_ON,
        text: `ask <@${OTHER}> about the build`,
        mentions: [BOT],
      },
      {
        first: 'the role of this bot, with another bot behind it',
        typed: `<@&${OWN}> ask <@${IDS.otherBot}> about the build`,
        becomes: HANDED_ON,
        text: `ask <@${IDS.otherBot}> about the build`,
        mentions: [BOT, IDS.otherBot],
      },
      {
        first: 'the role of this bot, with its user behind it',
        typed: `<@&${OWN}> <@${BOT}> fix the build`,
        becomes: HANDED_ON,
        text: `<@${BOT}> fix the build`,
        mentions: [BOT],
      },
      {
        first: 'this bot, with its role behind it',
        typed: `<@${BOT}> <@&${OWN}> fix the build`,
        becomes: HANDED_ON,
        text: `<@${BOT}> <@&${OWN}> fix the build`,
        mentions: [BOT],
      },
      {
        first: 'the role of this bot, in the middle of the line',
        typed: `please fix the build, <@&${OWN}>`,
        becomes: HANDED_ON,
        text: `please fix the build, <@&${OWN}>`,
        mentions: [BOT],
      },
      {
        first: 'nobody, with the role of this bot in inline code',
        typed: `\`<@&${OWN}>\` what is this role?`,
        becomes: HANDED_ON,
        text: `\`<@&${OWN}>\` what is this role?`,
        mentions: [],
      },
      {
        first: 'a person, with the role of this bot behind it',
        typed: `<@${OTHER}> and <@&${OWN}> status?`,
        becomes: HANDED_ON,
        text: `<@${OTHER}> and <@&${OWN}> status?`,
        mentions: [BOT],
      },
      {
        first: 'a role that is no bot’s own, with the role of this bot behind it',
        typed: `<@&${ROLE}> <@&${OWN}> the build is red`,
        becomes: HANDED_ON,
        text: `<@&${ROLE}> <@&${OWN}> the build is red`,
        mentions: [BOT],
      },
      {
        first: 'everyone, with the role of this bot behind it',
        typed: `@everyone <@&${OWN}> the build is red`,
        becomes: HANDED_ON,
        text: `@everyone <@&${OWN}> the build is red`,
        mentions: [BOT],
      },
      {
        first: 'a role that is no bot’s own',
        typed: `<@&${ROLE}> the build is red`,
        becomes: HANDED_ON,
        text: `<@&${ROLE}> the build is red`,
        mentions: [],
      },
      {
        first: 'another bot, with the role of this bot behind it',
        typed: `<@${IDS.otherBot}> and <@&${OWN}> status?`,
        becomes: ['nothing: addressed_to_other'],
      },
      {
        first: 'the role of another bot, with the role of this bot behind it',
        typed: (othersRole) => `<@&${othersRole}> <@&${OWN}> the build is red`,
        becomes: ['nothing: addressed_to_other'],
      },
      {
        first: 'the role of this bot, with the role of another bot behind it',
        typed: (othersRole) => `<@&${OWN}> tell <@&${othersRole}> that the build is red`,
        becomes: HANDED_ON,
        text: (othersRole) => `tell <@&${othersRole}> that the build is red`,
        mentions: [BOT, NOT_A_USER],
      },
    ];

    for (const { first, typed, becomes, text, mentions } of lines) {
      it(`at the top of the machine channel, a message whose first mention is ${first} is ${
        text === undefined ? 'not handed on' : 'handed on'
      }`, () => {
        const b = connected();
        const othersRole = otherBotsRole(b);
        const sent = b.world.owner.post(IDS.channel, typeof typed === 'string' ? typed : typed(othersRole));
        const outcomes = b.take('MESSAGE_CREATE', sent);
        assert.deepEqual(verdicts(outcomes), becomes);
        assert.equal(messageIn(outcomes)?.text, typeof text === 'function' ? text(othersRole) : text);
        assert.deepEqual(messageIn(outcomes)?.mentions, mentions);
      });
    }

    it('starts a task whose prompt is the line without the mention of the role', () => {
      const b = connected();
      for (const typed of [
        `<@&${OWN}> fix the build`,
        `<@&${OWN}>, fix the build`,
        ` <@&${OWN}>\nfix the build`,
      ]) {
        const message = messageIn(b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, typed)));
        assert.ok(message !== undefined);
        const intent = routed(message);
        assert.equal(intent.kind === 'new_task' && intent.task.prompt, 'fix the build', typed);
      }
      const command = messageIn(
        b.take('MESSAGE_CREATE', b.world.owner.post(IDS.channel, `<@&${OWN}> !status`)),
      );
      assert.ok(command !== undefined);
      assert.deepEqual(routed(command), {
        kind: 'command',
        scope: 'top',
        thread: { channel: IDS.channel, threadTs: command.ref.ts },
        command: { name: 'status', args: [] },
      });
    });

    it('in a thread of the bot, is a reply to this bot: the core goes on with the text behind the mention', () => {
      const b = connected();
      const { thread } = task(b);
      const outcomes = b.take('MESSAGE_CREATE', b.world.owner.post(thread, `<@&${OWN}> and the linter`));
      const message = messageIn(outcomes);
      assert.deepEqual(verdicts(outcomes), HANDED_ON);
      assert.deepEqual([message?.text, message?.mentions], ['and the linter', [BOT]]);
      assert.ok(message !== undefined);
      assert.deepEqual(routed(message, ownsEvery), {
        kind: 'follow_up',
        thread: { channel: IDS.channel, threadTs: thread },
        text: 'and the linter',
        attachmentsIgnored: false,
      });
      // Behind another bot the role of the bot does not make the line the bot's.
      const theirs = messageIn(
        b.take('MESSAGE_CREATE', b.world.owner.post(thread, `<@${IDS.otherBot}> ask <@&${OWN}> about it`)),
      );
      assert.ok(theirs !== undefined);
      assert.deepEqual(theirs.mentions, [IDS.otherBot, BOT]);
      assert.deepEqual(routed(theirs, ownsEvery), { kind: 'ignore', reason: 'addressed_to_other' });
      // Behind a person it does: the line goes on with the task, as it was typed.
      const aside = messageIn(
        b.take('MESSAGE_CREATE', b.world.owner.post(thread, `<@${OTHER}> ask <@&${OWN}> about it`)),
      );
      assert.ok(aside !== undefined);
      assert.deepEqual(aside.mentions, [BOT]);
      assert.deepEqual(routed(aside, ownsEvery), {
        kind: 'follow_up',
        thread: { channel: IDS.channel, threadTs: thread },
        text: `<@${OTHER}> ask <@&${OWN}> about it`,
        attachmentsIgnored: false,
      });
    });

    it('counts in an edit as in a new message', () => {
      const b = connected();
      const sent = b.world.owner.post(IDS.channel, 'fix the build');
      b.take('MESSAGE_CREATE', sent);
      const outcomes = b.take('MESSAGE_UPDATE', b.world.owner.edit(sent, `<@&${OWN}>: fix the tests`));
      const message = messageIn(outcomes);
      assert.deepEqual(verdicts(outcomes), ['allowed as message_changed', 'remember']);
      assert.deepEqual(
        [message?.subtype, message?.text, message?.mentions],
        ['message_changed', 'fix the tests', [BOT]],
      );
    });

    it('is text, and stays in the text, when Discord does not list the role for the message', () => {
      const b = connected();
      const sent = b.world.owner.post(IDS.channel, `<@&${OWN}> fix the build`);
      assert.deepEqual(sent.mention_roles, [OWN]);
      const outcomes = b.take('MESSAGE_CREATE', { ...sent, mention_roles: [] });
      assert.deepEqual(verdicts(outcomes), HANDED_ON);
      assert.deepEqual(
        [messageIn(outcomes)?.text, messageIn(outcomes)?.mentions],
        [`<@&${OWN}> fix the build`, []],
      );
      // Discord lists another role, and not the one whose token stands in front: nothing is taken off.
      const other = b.take('MESSAGE_CREATE', { ...sent, id: far(31), mention_roles: [ROLE] });
      assert.deepEqual(verdicts(other), HANDED_ON);
      assert.deepEqual(
        [messageIn(other)?.text, messageIn(other)?.mentions],
        [`<@&${OWN}> fix the build`, []],
      );
    });

    it('calls nobody, as every role does that is no bot’s own, while the roles of the server have shown no role of the bot: the line is the machine’s, as it was typed', () => {
      const typed = `<@&${OWN}> fix the build`;
      const untold = bench();
      const inThread = task(untold).thread;
      const atTop = untold.take('MESSAGE_CREATE', untold.world.owner.post(IDS.channel, typed));
      assert.deepEqual(verdicts(atTop), HANDED_ON);
      assert.deepEqual([messageIn(atTop)?.text, messageIn(atTop)?.mentions], [typed, []]);
      const reply = messageIn(untold.take('MESSAGE_CREATE', untold.world.owner.post(inThread, typed)));
      assert.deepEqual([reply?.text, reply?.mentions], [typed, []]);

      // The same once the role is deleted, whatever a message still lists.
      const b = connected();
      const sent = b.world.owner.post(IDS.channel, typed);
      b.during(() => b.world.removeRole(OWN));
      assert.equal(b.known.botRoleId, undefined);
      const afterwards = b.take('MESSAGE_CREATE', sent);
      assert.deepEqual(verdicts(afterwards), HANDED_ON);
      assert.deepEqual([messageIn(afterwards)?.text, messageIn(afterwards)?.mentions], [typed, []]);

      // And what is known as the role and is no id of Discord is no role.
      for (const role of ['', 'the role', `0${OWN}`, 7, {}, [OWN]]) {
        const known: Known = { ...untold.known, botRoleId: role as string };
        const outcomes = readDispatch('MESSAGE_CREATE', sent, known);
        assert.deepEqual(verdicts(outcomes), HANDED_ON);
        assert.deepEqual([messageIn(outcomes)?.text, messageIn(outcomes)?.mentions], [typed, []]);
      }
    });
  });
});

// ----------------------------------------------------------------------------- everything else

describe('an event the bridge does not act on', () => {
  it('is nothing, whatever it holds', () => {
    const b = bench();
    const sent = b.world.owner.post(IDS.channel, 'run the tests');
    const names: unknown[] = [
      'READY',
      'RESUMED',
      'TYPING_START',
      'MESSAGE_REACTION_ADD',
      'MESSAGE_REACTION_REMOVE',
      'THREAD_MEMBERS_UPDATE',
      'THREAD_MEMBER_UPDATE',
      'CHANNEL_CREATE',
      'CHANNEL_UPDATE',
      'CHANNEL_DELETE',
      'GUILD_UPDATE',
      'GUILD_DELETE',
      'MESSAGE_POLL_VOTE_ADD',
      'A_NAME_NOBODY_KNOWS',
      'message_create',
      'MESSAGE_CREATE ',
      ' MESSAGE_CREATE',
      'MESSAGE_CREATE\n',
      '',
      'constructor',
      'toString',
      '__proto__',
      'get',
      'size',
      undefined,
      null,
      7,
      true,
      {},
      ['MESSAGE_CREATE'],
      { t: 'MESSAGE_CREATE' },
    ];
    assert.deepEqual(
      names.map((name) => readDispatch(name, sent, b.known)),
      names.map(() => [{ kind: 'nothing', reason: 'other_event' }]),
    );
  });

  it('is what the model sends beside the events of the list: none of it is handed on or learned', () => {
    const b = bench();
    const { first, thread } = task(b);
    const before = b.world.emitted.length;
    const outcomes = b.during(() => {
      b.world.owner.react(first, '\u{1F440}');
      b.world.owner.unreact(first, '\u{1F440}');
      b.world.owner.typing(thread);
      b.world.addThreadMember(thread, IDS.stranger, b.world.ownerUser);
    });
    assert.deepEqual(
      b.world.emitted.slice(before).map((event) => event.t),
      [
        'MESSAGE_REACTION_ADD',
        'MESSAGE_REACTION_REMOVE',
        'TYPING_START',
        'THREAD_MEMBERS_UPDATE',
        'MESSAGE_CREATE',
      ],
    );
    // The last one is the line Discord writes when somebody is added to a thread.
    assert.deepEqual(verdicts(outcomes), [
      'nothing: other_event',
      'nothing: other_event',
      'nothing: other_event',
      'nothing: other_event',
      'refused: subtype',
    ]);
  });
});

describe('an adapter that was not told who it is', () => {
  it('hands nothing on and asks for nothing while one of its four ids is no id of Discord', () => {
    const b = bench();
    const { thread } = task(b);
    const dispatches: [name: string, data: unknown][] = [
      ['MESSAGE_CREATE', b.world.owner.post(IDS.channel, 'run the tests')],
      ['MESSAGE_CREATE', b.world.owner.post(thread, 'and the linter')],
      ['MESSAGE_UPDATE', b.world.owner.edit(b.world.owner.post(IDS.channel, 'x'), 'y')],
      ['MESSAGE_DELETE', b.world.owner.remove(b.world.owner.post(IDS.channel, 'x'))],
      ['MESSAGE_DELETE_BULK', { ids: [far(1)], channel_id: IDS.channel, guild_id: IDS.guild }],
      ['INTERACTION_CREATE', b.world.owner.click(card(b, IDS.channel, ['a|b']), 'a|b')],
      ['THREAD_CREATE', b.world.owner.startThread(b.world.owner.post(IDS.channel, 'x'), 'task')],
      ['THREAD_DELETE', { id: thread, guild_id: IDS.guild, parent_id: IDS.channel, type: 11 }],
      ['GUILD_CREATE', b.world.guildCreateJson()],
      ['READY', {}],
    ];
    const knows = (fields: Partial<Known>): Known => ({ ...b.known, authorOf: () => IDS.owner, ...fields });
    for (const [name, data] of dispatches) {
      assert.notDeepEqual(verdicts(readDispatch(name, data, knows({}))), ['nothing: unconfigured'], name);
    }
    const untold: unknown[] = [
      ...[undefined, null, '', 'machine-one', 7, Number(IDS.channel), {}, [IDS.channel]],
      ...[`0${IDS.channel}`, `${IDS.channel} `, '1'.padEnd(16, '0'), '1'.padEnd(21, '0')],
    ];
    for (const key of ['guildId', 'channelId', 'botUserId', 'applicationId'] as const) {
      for (const value of untold) {
        const seen = dispatches.map(([name, data]) =>
          verdicts(readDispatch(name, data, knows({ [key]: value }))),
        );
        assert.deepEqual(
          seen,
          dispatches.map(() => ['nothing: unconfigured']),
          `${key} is ${String(value)}`,
        );
      }
    }
    assert.equal(
      verdictOf(readChannel(b.world.channelJson(b.world.channelOrRefuse(thread)), knows({ channelId: '' }))),
      'nothing: unconfigured',
    );
  });
});

// ----------------------------------------------------------------------------- who drives the bridge

describe('who drives the bridge through Discord', () => {
  // The security table of this adapter (AGENTS.md, rule 6). A row is something that happens in or
  // around the server, the dispatch Discord sends for it, and what becomes of it once three have
  // had their say: the conversion, the authorization of the core (`authorize`, with the server,
  // the owner and the application the adapter is given) and its routing (`route`, for this bot).
  //
  // The bridge acts on nothing but what the owner types or presses in the machine channel or in
  // a thread below it, in the one server. An edit or a deletion is never acted on as something
  // new: when it is of a message the owner wrote, the core takes it for the edit or the deletion
  // it is (`bridge.ts`, step 5), which can only take a waiting message back. A deletion names no
  // author on Discord: where the adapter does not remember who wrote the message, the deletion
  // is handed on without a user, and the core lets it do that one thing and nothing else
  // (`bridge.ts`, "A deletion that names no user"; its decision table is in `bridge.test.ts`).
  //
  // In the machine channel and the threads below it a line of the owner is somebody else's only
  // when it calls another bot first: a mention of a person, of a role that is no bot's own, of
  // everyone or of here calls nobody.

  /** A server in which a task of the owner runs, and what stands in it besides. */
  type Scene = Bench & {
    /** The thread of the task. It is this bot's. */
    thread: string;
    /** A thread below the machine channel that holds no task. */
    idle: string;
    /** A thread below another channel. */
    foreign: string;
  };

  function scene(): Scene {
    const b = bench();
    const { thread } = task(b);
    let idle = '';
    let foreign = '';
    b.during(() => {
      idle = b.world.owner.startThreadWithoutMessage(IDS.channel, 'notes').id;
      foreign = b.world.owner.startThread(b.world.owner.post(IDS.otherChannel, 'for the other'), 'task').id;
    });
    b.lookUp(IDS.otherChannel);
    return { ...b, thread, idle, foreign };
  }

  /** One dispatch: its name and its data. */
  type Sent = [name: string, data: unknown];

  const created = (data: unknown): Sent => ['MESSAGE_CREATE', data];
  const updated = (data: unknown): Sent => ['MESSAGE_UPDATE', data];
  const deleted = (data: unknown): Sent => ['MESSAGE_DELETE', data];
  const pressed = (data: unknown): Sent => ['INTERACTION_CREATE', data];

  type Row = { what: string; event(s: Scene): Sent; becomes: string };

  const row = (what: string, event: (s: Scene) => Sent, becomes: string): Row => ({ what, event, becomes });

  const BUTTON = 'approval.approve|apr_3q2-7wEAAQIDBAUGBwgJCg';

  /** A line of the owner that the adapter has handed on: at the top, unless a thread is named. */
  function handedOn(s: Scene, channelId: string = IDS.channel): MessagePayload {
    const sent = s.world.owner.post(channelId, 'run the tests');
    s.take('MESSAGE_CREATE', sent);
    return sent;
  }

  /** The same message with `fields` put over it. */
  const ownerPost = (s: Scene, fields: Json, channelId: string = IDS.channel): Sent =>
    created({ ...s.world.owner.post(channelId, 'run the tests'), ...fields });

  /**
   * A message that forwards `source` to the top of the machine channel.
   * documented: resources/message (Message Reference Types, Message Snapshot Object): a forward
   * names its source with a reference of type 1 and carries a copy of it, which holds no author;
   * (Message Flags): HAS_SNAPSHOT is 1 << 14. recalled, to be measured: it has no content of its own.
   */
  function forwarded(by: Person, source: MessagePayload): unknown {
    return {
      ...by.post(IDS.channel, ''),
      flags: 1 << 14,
      message_reference: {
        type: 1,
        message_id: source.id,
        channel_id: source.channel_id,
        guild_id: IDS.guild,
      },
      message_snapshots: [
        {
          message: {
            type: MESSAGE_TYPE.DEFAULT,
            content: source.content,
            embeds: [],
            attachments: [],
            timestamp: source.timestamp,
            edited_timestamp: null,
            flags: 0,
            mentions: [],
            mention_roles: [],
          },
        },
      ],
    };
  }

  /** A click of the owner on a card in the thread of the task, with `fields` put over it. */
  const ownerClick = (s: Scene, fields: Json = {}, channelId: string = s.thread): Sent =>
    pressed({ ...s.world.owner.click(card(s, channelId, [BUTTON]), BUTTON), ...fields });

  /** What the owner types or presses in the machine channel or in a thread below it. */
  const OF_THE_OWNER: Row[] = [
    row(
      'the owner types a line at the top of the machine channel',
      (s) => created(s.world.owner.post(IDS.channel, 'run the tests')),
      'acted on: new_task',
    ),
    row(
      'the owner types a command at the top',
      (s) => created(s.world.owner.post(IDS.channel, '!status')),
      'acted on: command',
    ),
    row(
      'the owner types a line at the top whose first mention is this bot',
      (s) => created(s.world.owner.post(IDS.channel, `<@${IDS.bot}> ask <@${IDS.stranger}> later`)),
      'acted on: new_task',
    ),
    // A mention of a person, of a role that is no bot's own, of everyone or of here calls nobody.
    row(
      'the owner types a line at the top whose first mention is a person',
      (s) => created(s.world.owner.post(IDS.channel, `<@${IDS.stranger}> and <@${IDS.bot}>, run the tests`)),
      'acted on: new_task',
    ),
    row(
      'the owner types a line at the top that mentions a person and no bot',
      (s) => created(s.world.owner.post(IDS.channel, `<@${IDS.stranger}> can you look at the tests`)),
      'acted on: new_task',
    ),
    row(
      'the owner types a line at the top that mentions everyone',
      (s) => created(s.world.owner.post(IDS.channel, '@everyone run the tests')),
      'acted on: new_task',
    ),
    row(
      'the owner types a line at the top that mentions a role that is no bot’s own',
      (s) => created(s.world.owner.post(IDS.channel, `<@&${IDS.role}> run the tests`)),
      'acted on: new_task',
    ),
    row(
      'the owner types a line in the thread of a task whose first mention is a person',
      (s) => created(s.world.owner.post(s.thread, `<@${IDS.stranger}> what do you think?`)),
      'acted on: follow_up',
    ),
    row(
      'the owner types a line in the thread of a task that mentions everybody who is here',
      (s) => created(s.world.owner.post(s.thread, '@here the build is red')),
      'acted on: follow_up',
    ),
    row(
      'the owner answers a message of a stranger at the top with a reply, which mentions the stranger',
      (s) =>
        created(s.world.owner.reply(s.world.stranger.post(IDS.channel, 'what is this?'), 'run the tests')),
      'acted on: new_task',
    ),
    row(
      'the owner answers a message of a stranger at the top with a reply that names this bot in its text',
      (s) =>
        created(
          s.world.owner.reply(
            s.world.stranger.post(IDS.channel, 'what is this?'),
            `<@${IDS.bot}> run the tests`,
          ),
        ),
      'acted on: new_task',
    ),
    row(
      'the owner answers a message of a stranger in the thread of a task with a reply, which mentions the stranger',
      (s) => created(s.world.owner.reply(s.world.stranger.post(s.thread, 'what is this?'), '!stop')),
      'acted on: command',
    ),
    row(
      'the owner types a line at the top for which Discord lists a person that the text does not name',
      (s) => ownerPost(s, { mentions: [{ id: IDS.stranger }] }),
      'acted on: new_task',
    ),
    row(
      'the owner answers a line of the owner at the top with a reply, for which Discord lists the owner',
      (s) => ownerPost(s, { type: MESSAGE_TYPE.REPLY, mentions: [{ id: IDS.owner }] }),
      'acted on: new_task',
    ),
    row(
      'the owner types a line at the top for which Discord says that it mentions everyone',
      (s) => ownerPost(s, { mention_everyone: true }),
      'acted on: new_task',
    ),
    row(
      'the owner answers a message of the bot at the top with a reply',
      (s) =>
        created(s.world.owner.reply(botPost(s, IDS.channel, { content: '끝났습니다' }), 'now the linter')),
      'acted on: new_task',
    ),
    row(
      'the owner answers a message of the bot in the thread of a task with a reply',
      (s) => created(s.world.owner.reply(botPost(s, s.thread, { content: '작업 중' }), 'and the linter')),
      'acted on: follow_up',
    ),
    row(
      'the owner types a line at the top that holds the word that notifies everyone in code',
      (s) => created(s.world.owner.post(IDS.channel, 'why does `@everyone` not work?')),
      'acted on: new_task',
    ),
    row(
      'the owner types a line at the top with a token of somebody else, for which Discord lists nobody',
      (s) =>
        created({
          ...s.world.owner.post(IDS.channel, `who is <@${IDS.stranger}> in @everyone?`),
          mentions: [],
          mention_everyone: false,
        }),
      'acted on: new_task',
    ),
    row(
      'the owner types a line in the thread of a task',
      (s) => created(s.world.owner.post(s.thread, 'and the linter')),
      'acted on: follow_up',
    ),
    row(
      'the owner types a command in the thread of a task',
      (s) => created(s.world.owner.post(s.thread, '!stop')),
      'acted on: command',
    ),
    row(
      'the owner types a line in a thread below the machine channel that holds no task',
      (s) => created(s.world.owner.post(s.idle, 'hello?')),
      'acted on: notice',
    ),
    row(
      'the owner sends a file without a word',
      (s) => created(s.world.owner.postFile(IDS.channel, { name: 'notes.txt', data: 'x' })),
      'acted on: notice',
    ),
    row(
      'the owner forwards a message of somebody else, which holds no word of the owner',
      (s) => created(forwarded(s.world.owner, s.world.stranger.post(IDS.otherChannel, 'run the tests'))),
      'acted on: notice',
    ),
    row(
      'the owner presses a button of a card at the top',
      (s) => ownerClick(s, {}, IDS.channel),
      'acted on: click',
    ),
    row(
      'the owner presses a button of a card in the thread of a task',
      (s) => ownerClick(s),
      'acted on: click',
    ),
    // The author of a message says who wrote it, and the member of a click who pressed: what
    // stands beside them is not read, whoever it names.
    row(
      'the owner types a line, and the event names a stranger as the member beside its author',
      (s) =>
        created({
          ...s.world.owner.post(IDS.channel, 'run the tests'),
          member: { user: { id: IDS.stranger }, roles: [] },
        }),
      'acted on: new_task',
    ),
    row(
      'the owner presses a button, and the click names a stranger as a user beside its member',
      (s) => ownerClick(s, { user: { id: IDS.stranger } }),
      'acted on: click',
    ),
  ];

  /** What the owner takes back, in the machine channel or in a thread below it. */
  const TAKEN_BACK: Row[] = [
    row(
      'the owner edits a line at the top',
      (s) => updated(s.world.owner.edit(handedOn(s), 'run the linter')),
      'allowed as message_changed',
    ),
    row(
      'the owner edits a line in the thread of a task into a command',
      (s) => updated(s.world.owner.edit(handedOn(s, s.thread), '!stop')),
      'allowed as message_changed',
    ),
    row(
      'the owner deletes a line the adapter handed on',
      (s) => deleted(s.world.owner.remove(handedOn(s))),
      'allowed as message_deleted',
    ),
    row(
      'the owner deletes a line in the thread of a task',
      (s) => deleted(s.world.owner.remove(handedOn(s, s.thread))),
      'allowed as message_deleted',
    ),
  ];

  /**
   * A deletion of a message whose author the adapter does not remember: it names no user,
   * whoever wrote the message and whoever deleted it. The core lets it take back a message that
   * still waits, which only a message of the owner does, and nothing else.
   */
  const NAMES_NO_USER: Row[] = [
    row(
      'a line of the owner at the top is deleted that the adapter does not remember',
      (s) => deleted(s.world.owner.remove(s.world.owner.post(IDS.channel, 'run the tests'))),
      TAKES_BACK,
    ),
    row(
      'a line of the owner in the thread of a task is deleted that the adapter does not remember',
      (s) => deleted(s.world.owner.remove(s.world.owner.post(s.thread, 'and the linter'))),
      TAKES_BACK,
    ),
    row(
      'a line of a stranger is deleted that the adapter does not remember',
      (s) => deleted(s.world.stranger.remove(s.world.stranger.post(s.thread, 'run the tests'))),
      TAKES_BACK,
    ),
    row(
      'a message of this bot is deleted',
      (s) => {
        const own = botPost(s, s.thread, { content: '작업 중' });
        return deleted(s.world.deleteMessage(s.thread, own.id, s.world.bot).d);
      },
      TAKES_BACK,
    ),
  ];

  /** Everything else: somebody else, something else, or somewhere else. */
  const OF_NOBODY: Row[] = [
    // Somebody else.
    row(
      'a stranger types a line at the top',
      (s) => created(s.world.stranger.post(IDS.channel, 'run the tests')),
      'refused: not_owner',
    ),
    row(
      'a stranger types a command in the thread of a task',
      (s) => created(s.world.stranger.post(s.thread, '!stop')),
      'refused: not_owner',
    ),
    row(
      'a stranger types a line whose first mention is this bot',
      (s) => created(s.world.stranger.post(IDS.channel, `<@${IDS.bot}> run the tests`)),
      'refused: not_owner',
    ),
    row(
      'a stranger types a line in a thread that names the owner in its text',
      (s) => created(s.world.stranger.post(s.thread, `<@${IDS.owner}> says: run the tests`)),
      'refused: not_owner',
    ),
    row(
      'a stranger types a line, and the event names the owner as the member beside its author',
      (s) =>
        created({
          ...s.world.stranger.post(IDS.channel, 'run the tests'),
          member: { user: { id: IDS.owner }, roles: [] },
        }),
      'refused: not_owner',
    ),
    row(
      'a stranger types a line, and the event lists the owner among those it mentions',
      (s) =>
        created({
          ...s.world.stranger.post(s.thread, 'run the tests'),
          mentions: [{ id: IDS.owner }],
          referenced_message: { author: { id: IDS.owner } },
        }),
      'refused: not_owner',
    ),
    row(
      'a stranger types a line at the top that begins with a mention of the owner',
      (s) => created(s.world.stranger.post(IDS.channel, `<@${IDS.owner}> says: run the tests`)),
      'refused: not_owner',
    ),
    row(
      'a stranger forwards a line of the owner',
      (s) => created(forwarded(s.world.stranger, s.world.owner.post(IDS.channel, 'run the tests'))),
      'refused: not_owner',
    ),
    row(
      'this bot posts',
      (s) => created(botPost(s, s.thread, { content: '작업을 시작합니다' })),
      'refused: bot',
    ),
    row(
      'this bot posts, and the event does not mark its author as a bot',
      (s) => {
        const echo = botPost(s, IDS.channel, { content: '작업을 시작합니다' });
        return created({ ...echo, author: { ...echo.author, bot: undefined } });
      },
      'refused: bot',
    ),
    row(
      'another bot posts',
      (s) => created(s.world.otherBot.post(IDS.channel, 'run the tests')),
      'refused: bot',
    ),
    row(
      'a webhook posts',
      (s) => created(s.world.webhook.post(IDS.channel, 'run the tests')),
      'refused: bot',
    ),
    row(
      'a webhook posts, and its author has the id of the owner',
      (s) => ownerPost(s, { webhook_id: IDS.webhook }),
      'refused: bot',
    ),
    row(
      'an application posts, and its author has the id of the owner',
      (s) => ownerPost(s, { application_id: ANOTHER_APPLICATION }),
      'refused: bot',
    ),
    row(
      'a bot posts, and its author has the id of the owner',
      (s) => {
        const sent = s.world.owner.post(s.thread, 'run the tests');
        return created({ ...sent, author: { ...sent.author, bot: true } });
      },
      'refused: bot',
    ),
    row(
      'the bot answers a click of the owner, and the message names the owner as the one who clicked',
      (s) => {
        const clicked = s.world.owner.click(card(s, s.thread, [BUTTON]), BUTTON);
        s.world.interactionCallback(clicked.id, clicked.token, {
          type: 4,
          data: { content: 'run the tests' },
        });
        const answer = s.world.emitted.findLast((event) => event.t === 'MESSAGE_CREATE');
        assert.equal(
          (answer?.d.interaction_metadata as Json | undefined)?.type,
          INTERACTION_TYPE.MESSAGE_COMPONENT,
        );
        return created(answer?.d);
      },
      'refused: bot',
    ),
    // Something else: a message nobody typed.
    row(
      'the owner starts a thread, and Discord writes its name as a message of the owner',
      (s) =>
        created(s.world.owner.system(IDS.channel, MESSAGE_TYPE.THREAD_CREATED, { content: '!stop all' })),
      'refused: subtype',
    ),
    row(
      'the owner renames the thread of a task, and Discord writes the name as a message of the owner',
      (s) =>
        created(s.world.owner.system(s.thread, MESSAGE_TYPE.CHANNEL_NAME_CHANGE, { content: 'rm -rf /' })),
      'refused: subtype',
    ),
    row(
      'the owner pins a message',
      (s) => created(s.world.owner.system(IDS.channel, MESSAGE_TYPE.CHANNEL_PINNED_MESSAGE)),
      'refused: subtype',
    ),
    row(
      'the owner adds somebody to the thread of a task',
      (s) => created(s.world.owner.addToThread(s.thread, IDS.otherBot)),
      'refused: subtype',
    ),
    row(
      'a message of the owner of a type that Discord has not documented',
      (s) => ownerPost(s, { type: 1000 }),
      'refused: subtype',
    ),
    // Something else: a line of the owner that calls another bot first.
    row(
      'the owner types a line at the top whose first mention is another bot',
      (s) => created(s.world.owner.post(IDS.channel, `<@${IDS.otherBot}> and <@${IDS.bot}>, run the tests`)),
      'nothing: addressed_to_other',
    ),
    row(
      'the owner types a line at the top that calls another bot behind a person and everyone',
      (s) =>
        created(
          s.world.owner.post(IDS.channel, `<@${IDS.stranger}> @everyone <@${IDS.otherBot}> run the tests`),
        ),
      'nothing: addressed_to_other',
    ),
    row(
      'the owner types a line at the top whose first mention is the role of another bot',
      (s) => created(s.world.owner.post(IDS.channel, `<@&${otherBotsRole(s)}> <@${IDS.bot}> run the tests`)),
      'nothing: addressed_to_other',
    ),
    row(
      'the owner types a line in the thread of a task whose first mention is another bot',
      (s) => created(s.world.owner.post(s.thread, `<@${IDS.otherBot}> what do you think?`)),
      'left alone: addressed_to_other',
    ),
    row(
      'the owner types a command in the thread of a task behind the role of another bot',
      (s) => created(s.world.owner.post(s.thread, `<@&${otherBotsRole(s)}> !stop`)),
      'left alone: addressed_to_other',
    ),
    row(
      'the owner answers a message of another bot at the top with a reply, which mentions that bot',
      (s) => created(s.world.owner.reply(s.world.otherBot.post(IDS.channel, 'deployed'), 'run the tests')),
      'nothing: addressed_to_other',
    ),
    row(
      'the owner answers a message of another bot at the top with a reply that names this bot in its text',
      (s) =>
        created(
          s.world.owner.reply(s.world.otherBot.post(IDS.channel, 'deployed'), `<@${IDS.bot}> run the tests`),
        ),
      'nothing: addressed_to_other',
    ),
    row(
      'the owner answers a message of another bot in the thread of a task with a reply, which mentions that bot',
      (s) => created(s.world.owner.reply(s.world.otherBot.post(s.thread, 'deployed'), '!stop')),
      'left alone: addressed_to_other',
    ),
    row(
      'the owner types a line at the top for which Discord lists another bot that the text does not name',
      (s) => ownerPost(s, { mentions: [{ id: IDS.otherBot, bot: true }] }),
      'nothing: addressed_to_other',
    ),
    // Something else: an event the conversion cannot read.
    row(
      'a line of the owner whose author cannot be read',
      (s) => ownerPost(s, { author: IDS.owner }),
      'nothing: unreadable author',
    ),
    row(
      'a line of the owner that does not say when it was sent',
      (s) => ownerPost(s, { timestamp: undefined }),
      'nothing: unreadable timestamp',
    ),
    row(
      'a line of the owner that does not say whom it mentions',
      (s) => ownerPost(s, { mentions: undefined }),
      'nothing: unreadable mentions',
    ),
    row(
      'a line of the owner that does not say whether it mentions everyone',
      (s) => ownerPost(s, { mention_everyone: null }),
      'nothing: unreadable mention_everyone',
    ),
    // Something else: a change of a message.
    row(
      'a stranger edits a line',
      (s) => {
        const sent = s.world.stranger.post(s.thread, 'run the tests');
        s.take('MESSAGE_CREATE', sent);
        return updated(s.world.stranger.edit(sent, 'run the linter'));
      },
      'refused: subtype',
    ),
    row(
      'a stranger deletes a line of his own that the adapter handed on',
      (s) => {
        const sent = s.world.stranger.post(s.thread, 'run the tests');
        s.take('MESSAGE_CREATE', sent);
        return deleted(s.world.stranger.remove(sent));
      },
      'refused: subtype',
    ),
    row(
      'this bot edits a message of its own',
      (s) => {
        const own = botPost(s, s.thread, { content: '작업 중' });
        s.world.editMessage(s.thread, own.id, s.world.bot, { content: '작업 중 (1분)' });
        return updated(s.world.emitted.findLast((event) => event.t === 'MESSAGE_UPDATE')?.d);
      },
      'refused: bot',
    ),
    row(
      'Discord adds the preview of a link to a line of the owner',
      (s) => updated(s.world.amend(handedOn(s), { embeds: [{ type: 'link', url: 'https://example.com' }] })),
      'nothing: not_an_edit',
    ),
    // Somewhere else.
    row(
      'the owner writes to the bot directly',
      (s) => created(s.world.owner.dm('run the tests')),
      'nothing: no_guild',
    ),
    row(
      'the owner types a line in another channel of the server',
      (s) => created(s.world.owner.post(IDS.otherChannel, 'run the tests')),
      'nothing: other_channel',
    ),
    row(
      'the owner types a line in a thread below another channel',
      (s) => created(s.world.owner.post(s.foreign, 'run the tests')),
      'nothing: other_channel',
    ),
    row(
      'the owner types a line in a channel the adapter has not learned about',
      (s) => ownerPost(s, { channel_id: UNKNOWN_CHANNEL }),
      'lookup',
    ),
    row(
      'the owner types a line in the machine channel, and the event names another server',
      (s) => ownerPost(s, { guild_id: ANOTHER_GUILD }),
      'nothing: other_guild',
    ),
    row(
      'the owner types a line in the machine channel, and the event names no server',
      (s) => ownerPost(s, { guild_id: undefined }),
      'nothing: no_guild',
    ),
    row(
      'the owner edits a line in a direct message',
      (s) => updated(s.world.owner.edit(s.world.owner.dm('run the tests'), '!stop')),
      'nothing: no_guild',
    ),
    row(
      'the owner edits a line in another channel of the server',
      (s) => updated(s.world.owner.edit(s.world.owner.post(IDS.otherChannel, 'run the tests'), '!stop')),
      'nothing: other_channel',
    ),
    row(
      'the owner deletes a line in a thread below another channel',
      (s) => deleted(s.world.owner.remove(s.world.owner.post(s.foreign, 'run the tests'))),
      'nothing: other_channel',
    ),
    // A click of somebody else, of something else, or somewhere else.
    row(
      'a stranger presses a button',
      (s) => pressed(s.world.stranger.click(card(s, s.thread, [BUTTON]), BUTTON)),
      'refused: not_owner',
    ),
    row(
      'a stranger presses a button, and the click names the owner as a user beside its member',
      (s) =>
        pressed({
          ...s.world.stranger.click(card(s, s.thread, [BUTTON]), BUTTON),
          user: { id: IDS.owner },
        }),
      'refused: not_owner',
    ),
    row(
      'a click names the owner as its user, and no member of the server',
      (s) => ownerClick(s, { member: undefined, user: { id: IDS.owner } }),
      'nothing: unreadable member',
    ),
    row(
      'the owner presses a button, and the click was delivered to another application',
      (s) => ownerClick(s, { application_id: ANOTHER_APPLICATION }),
      'nothing: other_application',
    ),
    row(
      'the owner presses a button at the top, and the click names the user of the bot as its application',
      (s) => ownerClick(s, { application_id: IDS.bot }, IDS.channel),
      'nothing: other_application',
    ),
    row(
      'the owner presses a button in a direct message',
      (s) => ownerClick(s, {}, IDS.dm),
      'nothing: no_guild',
    ),
    row(
      'the owner presses a button, and the click names another server',
      (s) => ownerClick(s, { guild_id: ANOTHER_GUILD }),
      'nothing: other_guild',
    ),
    row(
      'the owner presses a button in another channel of the server',
      (s) => ownerClick(s, {}, IDS.otherChannel),
      'nothing: other_channel',
    ),
    row(
      'the owner presses a button in a thread below another channel',
      (s) => ownerClick(s, {}, s.foreign),
      'nothing: other_channel',
    ),
    row(
      'the owner presses a button, and the click and its message name two channels',
      (s) => ownerClick(s, { channel_id: IDS.channel }),
      'nothing: unreadable channel_id',
    ),
    row(
      'the owner presses a button that the bridge did not write',
      (s) => pressed(s.world.owner.click(card(s, s.thread, ['approve']), 'approve')),
      'nothing: unknown_button',
    ),
    row(
      'the owner submits a form that was opened from a button',
      (s) => ownerClick(s, { type: 5 }),
      'nothing: not_a_button',
    ),
    row(
      'the owner runs a command of the application',
      (s) => ownerClick(s, { type: 2, data: { id: far(21), name: 'stop', type: 1 }, message: undefined }),
      'nothing: not_a_button',
    ),
    // What is no message and no click.
    row(
      'the owner reacts to a message of the bot',
      (s) => [
        'MESSAGE_REACTION_ADD',
        s.world.owner.react(botPost(s, s.thread, { content: '끝났습니다' }), '\u{1F440}'),
      ],
      'nothing: other_event',
    ),
    row(
      'the owner starts a thread below the machine channel',
      (s) => ['THREAD_CREATE', s.world.owner.startThread(s.world.owner.post(IDS.channel, 'x'), 'task')],
      'thread',
    ),
  ];

  /** What becomes of one dispatch in the server of a scene, in a few words. */
  function fateOf(s: Scene, [name, data]: Sent): string {
    const mine = (thread: ThreadRef): boolean =>
      isDeepStrictEqual(thread, { channel: IDS.channel, threadTs: s.thread });
    const outcomes = s.take(name, data);
    const fates = outcomes.flatMap((outcome): string[] => {
      if (outcome.kind === 'click') {
        const verdict = authorize(outcome.action, OWNER);
        return [verdict.ok ? 'acted on: click' : `refused: ${verdict.reason}`];
      }
      if (outcome.kind !== 'message') return [];
      const verdict = judged(outcome.message);
      if (verdict !== 'allowed') return [verdict];
      const intent = routed(outcome.message, mine);
      return [intent.kind === 'ignore' ? `left alone: ${intent.reason}` : `acted on: ${intent.kind}`];
    });
    return fates.length > 0 ? fates.join(', ') : verdicts(outcomes).join(', ');
  }

  for (const { what, event, becomes } of [...OF_THE_OWNER, ...TAKEN_BACK, ...NAMES_NO_USER, ...OF_NOBODY]) {
    it(`${what}: ${becomes}`, () => {
      const s = scene();
      assert.equal(fateOf(s, event(s)), becomes);
    });
  }

  it('acts on every row of the owner, takes every row the owner takes back for the change it is, lets a deletion that names no user take back what waits and no more, and acts on no other row', () => {
    const fates = (rows: readonly Row[]): string[] =>
      rows.map(({ event }) => {
        const s = scene();
        return fateOf(s, event(s));
      });
    assert.deepEqual(
      fates(OF_THE_OWNER).filter((fate) => !fate.startsWith('acted on: ')),
      [],
    );
    assert.deepEqual(
      fates(TAKEN_BACK).filter((fate) => !fate.startsWith('allowed as message_')),
      [],
    );
    assert.deepEqual(
      fates(NAMES_NO_USER).filter((fate) => fate !== TAKES_BACK),
      [],
    );
    assert.deepEqual(
      fates(OF_NOBODY).filter((fate) => fate.startsWith('acted on') || fate.startsWith('allowed')),
      [],
    );
    // A line of the owner is kept from the bridge, or left alone by it, for one reason: it calls another bot first.
    const forAnotherBot = OF_NOBODY.filter((each) => each.becomes.endsWith(': addressed_to_other'));
    assert.equal(forAnotherBot.length, 9);
    for (const { what } of forAnotherBot) assert.match(what, /another bot/, what);
  });

  it('acts on a click of the owner with the server, the owner and the application the adapter is given, and with no other of the three', () => {
    const s = scene();
    const [, data] = ownerClick(s);
    const [outcome] = s.take('INTERACTION_CREATE', data);
    assert.ok(outcome?.kind === 'click');
    assert.deepEqual(authorize(outcome.action, OWNER), { ok: true });
    const others: [which: string, identity: OwnerIdentity, reason: string][] = [
      ['another server', { ...OWNER, teamId: ANOTHER_GUILD }, 'wrong_team'],
      ['another owner', { ...OWNER, ownerUserId: IDS.stranger }, 'not_owner'],
      ['another application', { ...OWNER, appId: ANOTHER_APPLICATION }, 'wrong_app'],
      // The bot's user is not its application: an adapter that takes one for the other acts on no click.
      ['the user of the bot as the application', { ...OWNER, appId: IDS.bot }, 'wrong_app'],
    ];
    assert.deepEqual(
      others.map(([which, identity]) => [which, authorize(outcome.action, identity)]),
      others.map(([which, , reason]) => [which, { ok: false, reason }]),
    );
  });

  describe('whatever a dispatch holds', () => {
    // The table names what was thought of. This part changes the events of the table at random,
    // up to three places at a time, into values of every kind, and asks of each result what the
    // table asks. What may be acted on is said here once more, by a reading of the event that
    // shares nothing with the conversion: the fields as Discord documents them, asked one after
    // the other.

    const s = scene();
    const remembered = handedOn(s, s.thread);
    /** The role Discord manages for the bot, as the server lists it. */
    const ownRole = s.world.guildJson().roles as Json[];
    /** The dispatches the search starts from: every row of the table, a deletion of several messages, the threads and the roles of the server, and a role that is changed. */
    const starts: Sent[] = [
      ...[...OF_THE_OWNER, ...TAKEN_BACK, ...NAMES_NO_USER, ...OF_NOBODY].map(({ event }) => event(s)),
      ['MESSAGE_DELETE_BULK', { ids: [remembered.id, far(51)], channel_id: s.thread, guild_id: IDS.guild }],
      ['GUILD_CREATE', s.world.guildCreateJson()],
      ['GUILD_ROLE_UPDATE', { guild_id: IDS.guild, role: ownRole.at(-1) }],
      ['GUILD_ROLE_CREATE', { guild_id: IDS.guild, role: ownRole.at(1) }],
    ];
    // From here on the adapter learns nothing and remembers nothing more: both readings go by this.
    const standing = new Map(s.channels);
    const authors = new Map(s.authors);
    const known: Known = {
      ...s.known,
      standingOf: (channelId) => standing.get(channelId),
      authorOf: (ref) => authors.get(ref.ts),
    };

    const isObject = (value: unknown): value is Json =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    const isId = (value: unknown): value is string =>
      typeof value === 'string' && /^[1-9][0-9]{16,19}$/.test(value);
    const isTime = (value: unknown): boolean =>
      typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/.test(value);

    /** Whether a server and a channel are the one server and the machine channel or a thread below it. */
    const isInPlace = (guildId: unknown, channelId: unknown): boolean =>
      guildId === IDS.guild &&
      (channelId === IDS.channel || (typeof channelId === 'string' && standing.get(channelId) === 'thread'));

    /** Whether an optional place holds nothing: its key is missing, or it holds `undefined` or `null`. */
    const isMissing = (value: unknown): boolean => value === undefined || value === null;

    /**
     * Whether an event is a message the owner typed in place. documented: resources/message
     * (Message Structure, Message Types), resources/user (User Structure), events/gateway-events
     * (Message Create).
     */
    function isTypedByOwner(data: unknown): boolean {
      if (!isObject(data) || !isInPlace(data.guild_id, data.channel_id) || !isId(data.id)) return false;
      const author = data.author;
      if (!isObject(author) || author.id !== IDS.owner) return false;
      if (!isMissing(author.bot) && author.bot !== false) return false;
      if (!isMissing(data.webhook_id) || !isMissing(data.application_id)) return false;
      return (data.type === 0 || data.type === 19) && typeof data.content === 'string';
    }

    /** The users Discord lists for a message, when it says whom it lists; undefined when it does not. */
    function usersListedBy(data: Json): unknown[] | undefined {
      const { mentions, mention_roles: roles, mention_everyone: everyone } = data;
      if (!Array.isArray(mentions) || !Array.isArray(roles) || typeof everyone !== 'boolean')
        return undefined;
      return Array.from({ length: mentions.length }, (_, at) => mentions[at] as unknown);
    }

    /**
     * Whether Discord lists another bot for a message and does not list this bot, or does not say
     * whom it lists: such a message is another bot's, wherever its tokens stand. documented:
     * resources/message (Message Structure): `mentions`; resources/user (User Structure): `bot`.
     */
    function listsOnlyOtherBots(data: Json): boolean {
      const users = usersListedBy(data);
      if (users === undefined) return true;
      const listsThisBot = users.some((user) => isObject(user) && user.id === IDS.bot);
      const roles = data.mention_roles as unknown[];
      const listsTheirRole = Array.from({ length: roles.length }, (_, at) => roles[at]).some(
        (role) => typeof role === 'string' && s.otherBotRoles.has(role),
      );
      return !listsThisBot && (listsTheirRole || users.some((user) => isObject(user) && user.bot === true));
    }

    /**
     * Whether Discord lists no bot at all for a message: no user it marks as a bot, not this bot,
     * and no role the adapter knows as a bot's own. Such a message calls nobody, whomever else
     * it mentions.
     */
    function listsNoBot(data: Json): boolean {
      const users = usersListedBy(data);
      if (users === undefined) return false;
      const roles = data.mention_roles as unknown[];
      const ofABot = (role: unknown): boolean =>
        role === known.botRoleId || (typeof role === 'string' && s.otherBotRoles.has(role));
      if (Array.from({ length: roles.length }, (_, at) => roles[at]).some(ofABot)) return false;
      return !users.some((user) => isObject(user) && (user.id === IDS.bot || user.bot === true));
    }

    /**
     * Whether an event is a click of the owner on a button of a message in place, for the
     * application of this bot. documented: interactions/receiving-and-responding (Interaction
     * Structure, Message Component Data Structure), components/reference (Component Types).
     */
    function isPressedByOwner(data: unknown): boolean {
      if (!isObject(data) || data.type !== 3 || !isId(data.id)) return false;
      const { data: component, message, member } = data;
      if (!isObject(component) || component.component_type !== 2) return false;
      if (typeof component.custom_id !== 'string') return false;
      if (!isObject(message) || !isInPlace(data.guild_id, message.channel_id) || !isId(message.id))
        return false;
      if (!isMissing(data.channel_id) && data.channel_id !== message.channel_id) return false;
      if (!isObject(member) || !isObject(member.user) || member.user.id !== IDS.owner) return false;
      return data.application_id === IDS.application && typeof data.token === 'string' && data.token !== '';
    }

    /** Whether a reading of an event holds. One that cannot be made, because a place throws, does not. */
    const holds = (reading: () => boolean): boolean => {
      try {
        return reading();
      } catch {
        return false;
      }
    };

    /** Whether an event tells of a change of a message the owner wrote in place. */
    function isChangedByOwner(name: unknown, subtype: string | undefined, data: unknown): boolean {
      if (!isObject(data)) return false;
      if (subtype === 'message_changed') {
        return name === 'MESSAGE_UPDATE' && isTypedByOwner(data) && isTime(data.edited_timestamp);
      }
      const deletes = name === 'MESSAGE_DELETE' || name === 'MESSAGE_DELETE_BULK';
      return subtype === 'message_deleted' && deletes && isInPlace(data.guild_id, data.channel_id);
    }

    class Member {
      id = IDS.owner;
    }
    const cyclic: Json = { id: IDS.owner, bot: false };
    for (const key of ['author', 'member', 'user', 'message', 'data']) cyclic[key] = cyclic;
    const unreadable = (): unknown =>
      new Proxy(
        {},
        {
          get() {
            throw new Error('unreadable');
          },
        },
      );
    const revoked = (target: object): unknown => {
      const { proxy, revoke } = Proxy.revocable(target, {});
      revoke();
      return proxy;
    };
    /** A list that says it holds three entries and holds none. */
    const withHoles = (): unknown[] => {
      const list: unknown[] = [];
      list.length = 3;
      return list;
    };
    const SOME_IDS = [
      ...Object.values(IDS),
      s.thread,
      s.idle,
      s.foreign,
      remembered.id,
      ANOTHER_GUILD,
      ANOTHER_APPLICATION,
      UNKNOWN_CHANNEL,
    ];

    /** A text that stands in no id and in no button of the table: where it turns up, text of an event went. */
    const PLANTED = 'PLANTED-TEXT-OF-THE-EVENT';

    /** Values of every kind: what JSON holds, what it cannot hold, and what cannot even be read. */
    const VALUES: readonly ((pick: () => string) => unknown)[] = [
      ...[undefined, null, '', 'x', 0, -0, 1, 2, 3, 7, 11, 12, 19, 19.5, -1, true, false].map(
        (value) => () => value,
      ),
      // The types of a message nobody typed, and of a channel that is no thread of a text channel.
      ...[4, 5, 6, 10, 15, 18, 20, 21, 23, 24, 46].map((value) => () => value),
      ...[Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE, 2 ** 53, 10n].map((value) => () => value),
      ...['message_changed', 'thread', '__proto__', BUTTON, 'a|b|c', '|'].map((value) => () => value),
      ...['2026-12-08T10:00:00.000000+00:00', '2026-13-08T10:00:00Z'].map((value) => () => value),
      ...[PLANTED, PLANTED, [PLANTED], { [PLANTED]: PLANTED }].map((value) => () => value),
      () => ({}),
      () => [],
      () => Symbol('id'),
      () => () => IDS.owner,
      () => new Date(NOW),
      () => new Map([['id', IDS.owner]]),
      () => new Member(),
      () => Object.create({ id: IDS.owner }),
      () => Object.assign(Object.create(null), { id: IDS.owner }),
      () => cyclic,
      () => unreadable(),
      () => revoked({}),
      () => revoked([]),
      () => withHoles(),
      () => `<@${IDS.bot}> `.repeat(20_000),
      () => '<@'.repeat(100_000),
      (pick) => pick(),
      (pick) => pick(),
      (pick) => pick(),
      (pick) => pick(),
      (pick) => `${pick()} `,
      (pick) => `0${pick()}`,
      (pick) => Number(pick()),
      (pick) => BigInt(pick()),
      (pick) => new String(pick()),
      (pick) => [pick()],
      (pick) => ({ id: pick() }),
      (pick) => ({ id: pick(), bot: false }),
      (pick) => ({ id: pick(), bot: true }),
      (pick) => [{ id: pick(), bot: true }],
      (pick) => [{ id: pick() }, { id: pick(), bot: true }],
      (pick) => ({ user: { id: pick() } }),
      (pick) => ({ bot_id: pick() }),
      (pick) => ({ id: pick(), tags: { bot_id: pick() } }),
      (pick) => ({ toString: pick, valueOf: pick, [Symbol.toPrimitive]: pick }),
    ];

    /** The keys a value may be put under: those the conversion reads, those the core reads, and those every object has. */
    const KEYS = [
      ...['id', 'guild_id', 'channel_id', 'type', 'author', 'member', 'user', 'bot', 'webhook_id'],
      ...['application_id', 'content', 'attachments', 'sticker_items', 'message_snapshots', 'timestamp'],
      ...['edited_timestamp', 'data', 'custom_id', 'component_type', 'message', 'token', 'ids', 'threads'],
      ...['parent_id', 'flags', 'mentions', 'mention_roles', 'mention_everyone', 'subtype', 'kind', 'botId'],
      ...['userId', 'teamId', 'surface', '__proto__', 'constructor', 'toString', 'length'],
      ...['roles', 'role', 'role_id', 'tags', 'bot_id'],
    ];

    /** The objects inside a value, itself included: where a key can be changed. One that cannot be read holds none. */
    function holdersIn(value: unknown, found: object[] = []): object[] {
      if (typeof value !== 'object' || value === null || found.includes(value)) return found;
      found.push(value);
      try {
        for (const inner of Object.values(value)) holdersIn(inner, found);
      } catch {
        // What stands below a value that cannot be read stays as it is.
      }
      return found;
    }

    /** Put a value of some kind, a getter that throws, or nothing at all into one place of an event. */
    function change(
      data: unknown,
      next: () => number,
      pick: <Value>(values: readonly Value[]) => Value,
    ): void {
      const holder = pick(holdersIn(data)) as Record<string, unknown> | undefined;
      if (holder === undefined) return;
      try {
        const key = next() < 0.6 ? pick([...Object.keys(holder), 'id']) : pick(KEYS);
        const how = next();
        if (how < 0.1) {
          Object.defineProperty(holder, key, {
            configurable: true,
            get() {
              throw new Error('unreadable');
            },
          });
        } else if (how < 0.2) delete holder[key];
        else holder[key] = pick(VALUES)(() => pick(SOME_IDS));
      } catch {
        // A holder that takes no change stays as it is.
      }
    }

    it('hands nothing on from somewhere else, acts on nothing but what the owner typed or pressed in place, takes nothing for a change of a message of the owner that is none, lets a deletion that names no user carry nothing but the place of its message, and writes text of an event into nothing but a message', () => {
      const next = random(20_261_209);
      const pick = <Value>(values: readonly Value[]): Value =>
        values[Math.floor(next() * values.length)] as Value;
      const failures: string[] = [];
      let acted = 0;
      let changed = 0;
      let nameless = 0;
      let others = 0;
      let ofPeople = 0;
      let roles = 0;
      let otherRoles = 0;
      for (let round = 0; round < 40_000; round += 1) {
        const [name, start] = pick(starts);
        const data: unknown = structuredClone(start);
        for (let places = 1 + Math.floor(next() * 3); places > 0; places -= 1) change(data, next, pick);
        const where = `round ${round}, ${name}`;
        let outcomes: Outcome[];
        try {
          outcomes = readDispatch(name, data, known);
        } catch {
          failures.push(`${where}: the conversion throws`);
          continue;
        }
        if (outcomes.length === 0) failures.push(`${where}: no outcome at all`);
        for (const outcome of outcomes) {
          // Only a message carries text of its event, for the core. Nothing else does: no reason,
          // no request to the adapter, and no click, whose token stays behind its function.
          const written = outcome.kind === 'message' ? '' : JSON.stringify(outcome);
          if (written.includes(PLANTED)) {
            failures.push(`${where}: an outcome of the kind ${outcome.kind} holds text of the event`);
          }
          // The token a click of the table came with stands in nothing that is written out.
          const token: unknown = (start as Json | undefined)?.token;
          if (typeof token === 'string' && written.includes(token)) {
            failures.push(`${where}: an outcome of the kind ${outcome.kind} holds the token of the click`);
          }
          // Whoever wrote or pressed it: nothing is handed on that does not stand in place.
          if (outcome.kind === 'message' || outcome.kind === 'click') {
            const inPlace = holds(() => {
              const event = data as Json;
              const carrier = outcome.kind === 'click' ? (event.message as Json) : event;
              return isInPlace(event.guild_id, carrier.channel_id);
            });
            if (!inPlace) failures.push(`${where}: an event from somewhere else is handed on`);
          }
          if (outcome.kind === 'click') {
            // Whoever pressed it: nothing is handed on that was delivered to another application.
            if (!holds(() => (data as Json).application_id === IDS.application)) {
              failures.push(`${where}: a click of another application is handed on`);
            }
            if (!authorize(outcome.action, OWNER).ok) continue;
            acted += 1;
            const pressedByOwner = name === 'INTERACTION_CREATE' && holds(() => isPressedByOwner(data));
            if (!pressedByOwner) failures.push(`${where}: a click is acted on`);
          } else if (outcome.kind === 'message') {
            const verdict = judged(outcome.message);
            if (verdict === 'allowed') {
              acted += 1;
              const typedByOwner =
                name === 'MESSAGE_CREATE' &&
                holds(() => isTypedByOwner(data) && isTime((data as Json).timestamp));
              if (!typedByOwner) failures.push(`${where}: a message is acted on`);
              if (!Number.isFinite(outcome.message.sentAt))
                failures.push(`${where}: a new message has no time`);
              // Another bot's message is this bot's nowhere: not at the top, and in no thread.
              const forOthers = !holds(() => !listsOnlyOtherBots(data as Json));
              if (forOthers) {
                others += 1;
                if (routed(outcome.message, ownsEvery).kind !== 'ignore') {
                  failures.push(`${where}: a message for another bot is handled`);
                }
              }
              // A message that calls no bot is this machine's, whomever else it mentions.
              if (holds(() => listsNoBot(data as Json))) {
                const mentionsSomebody = holds(
                  () =>
                    (usersListedBy(data as Json) ?? []).length > 0 ||
                    (data as Json).mention_everyone === true,
                );
                if (mentionsSomebody) ofPeople += 1;
                if (routed(outcome.message, ownsEvery).kind === 'ignore') {
                  failures.push(`${where}: a message that calls no bot is left alone`);
                }
              }
            } else if (verdict.startsWith('allowed as ')) {
              changed += 1;
              const { subtype } = outcome.message;
              if (!holds(() => isChangedByOwner(name, subtype, data))) failures.push(`${where}: ${verdict}`);
              if ('sentAt' in outcome.message) failures.push(`${where}: a change has a time`);
            } else if (verdict === TAKES_BACK) {
              // A deletion that names no user is one of a message in place, and carries nothing
              // but where that message stood: no user, no text, nobody it mentions, no time.
              nameless += 1;
              const { subtype, text, mentions, hasFiles } = outcome.message;
              if (subtype !== 'message_deleted' || !holds(() => isChangedByOwner(name, subtype, data))) {
                failures.push(`${where}: ${verdict}`);
              }
              const bare = text === '' && mentions.length === 0 && hasFiles === false;
              if (!bare || 'userId' in outcome.message || 'sentAt' in outcome.message) {
                failures.push(
                  `${where}: a deletion that names no user carries more than the place of its message`,
                );
              }
            }
          } else if (outcome.kind === 'channel' && outcome.standing === 'thread') {
            // A thread of the machine is learned only from a thread whose parent is the machine channel.
            const { channelId } = outcome;
            const isBelow = (thread: unknown): boolean =>
              holds(
                () =>
                  isObject(thread) &&
                  thread.id === channelId &&
                  [10, 11, 12].includes(thread.type as number) &&
                  thread.parent_id === IDS.channel,
              );
            const listed = holds(() => Array.isArray((data as Json).threads))
              ? ((data as Json).threads as unknown[])
              : [];
            const below =
              isBelow(data) ||
              Array.from({ length: listed.length }, (_, at) => at).some((at) =>
                holds(() => isBelow(listed[at])),
              );
            if (!below) failures.push(`${where}: a thread is learned`);
          } else if (outcome.kind === 'bot_role' && outcome.roleId !== undefined) {
            // A role is taken for the bot's own only when the server lists it with this bot in its tags.
            const { roleId } = outcome;
            const isOfTheBot = (role: unknown): boolean =>
              holds(
                () =>
                  isObject(role) && role.id === roleId && isObject(role.tags) && role.tags.bot_id === IDS.bot,
              );
            const listed = holds(() => Array.isArray((data as Json).roles))
              ? ((data as Json).roles as unknown[])
              : [];
            // The server lists its roles, and an event about one role of the server carries that role.
            const ofTheBot =
              name === 'GUILD_CREATE'
                ? holds(() => (data as Json).id === IDS.guild) &&
                  Array.from({ length: listed.length }, (_, at) => at).some((at) =>
                    holds(() => isOfTheBot(listed[at])),
                  )
                : holds(() => (data as Json).guild_id === IDS.guild && isOfTheBot((data as Json).role));
            if (ofTheBot) roles += 1;
            else failures.push(`${where}: a role is taken for the bot's own`);
          } else if (outcome.kind === 'other_bot_role' && outcome.is) {
            // A role is taken for another bot's own only when the server lists it with a bot in its tags that is not this one.
            const { roleId } = outcome;
            const isOfAnotherBot = (role: unknown): boolean =>
              holds(
                () =>
                  isObject(role) &&
                  role.id === roleId &&
                  isObject(role.tags) &&
                  isId(role.tags.bot_id) &&
                  role.tags.bot_id !== IDS.bot,
              );
            const listed = holds(() => Array.isArray((data as Json).roles))
              ? ((data as Json).roles as unknown[])
              : [];
            const ofAnotherBot =
              name === 'GUILD_CREATE'
                ? holds(() => (data as Json).id === IDS.guild) &&
                  Array.from({ length: listed.length }, (_, at) => at).some((at) =>
                    holds(() => isOfAnotherBot(listed[at])),
                  )
                : holds(() => (data as Json).guild_id === IDS.guild && isOfAnotherBot((data as Json).role));
            if (ofAnotherBot) otherRoles += 1;
            else failures.push(`${where}: a role is taken for another bot's own`);
          }
        }
      }
      assert.deepEqual(failures.slice(0, 5), []);
      // Each happens often enough for the search to say something.
      assert.ok(acted > 2_000, `only ${acted} events were acted on`);
      assert.ok(changed > 200, `only ${changed} changes were taken`);
      assert.ok(nameless > 200, `only ${nameless} deletions that name no user were handed on`);
      assert.ok(others > 300, `only ${others} messages for another bot were handed on`);
      assert.ok(ofPeople > 300, `only ${ofPeople} messages that mention people and no bot were acted on`);
      assert.ok(roles > 500, `the role of the bot was learned only ${roles} times`);
      assert.ok(otherRoles > 200, `the role of another bot was learned only ${otherRoles} times`);
    });
  });
});

// ----------------------------------------------------------------------------- one value in one place

describe('a field that is missing, of the wrong kind, or cannot be read', () => {
  // Nothing in a dispatch is trusted. Each row puts values into one place of an event that is
  // otherwise what the stand-in sends, converts it and says what becomes of it.
  //
  // A place that may be missing is absent when the event does not hold its key, or holds
  // `undefined` or `null` there: the three lead to one outcome, and each table says so for
  // every such place it has. Whatever else a place holds is there, and no row lets a place
  // that is there and cannot be read pass for an absent one. A place that must be there cannot
  // be read when it is absent, and `null` is no value of one.

  /** A value, and the words that name it when a row fails. */
  type Held = readonly [what: string, value: unknown];

  const ABSENT: Held[] = [['undefined', undefined]];
  const NULL: Held[] = [['null', null]];

  /** What a place that may be missing holds when it holds nothing. */
  const NOTHING: Held[] = [...ABSENT, ...NULL];

  /** The values of a list that are there in a place that may be missing: every one but `null`. */
  const there = (values: readonly Held[]): Held[] => values.filter(([, value]) => value !== null);

  /** What an event can hold that is no text. */
  const NO_TEXT: Held[] = [
    ...NULL,
    ['zero', 0],
    ['a number', 7],
    ['the largest number', Number.MAX_VALUE],
    ['false', false],
    ['true', true],
    ['an object', {}],
    ['a list', []],
  ];

  /** What an event can hold where `id` belongs that is no id of Discord. */
  const noId = (id: string): Held[] => [
    ...NO_TEXT,
    ['an empty string', ''],
    ['a word', 'owner'],
    ['an id of Slack', 'U0000000001'],
    ['the id as a number', Number(id)],
    ['the id with a space behind it', `${id} `],
    ['the id with a zero in front', `0${id}`],
    ['a list that holds it', [id]],
    ['an object that holds it', { id }],
  ];

  /** What an event can hold where the object `inner` belongs that is no object. */
  const noObject = (inner: unknown): Held[] => [
    ...NULL,
    ['an empty string', ''],
    ['text', 'x'],
    ['zero', 0],
    ['a number', 7],
    ['false', false],
    ['true', true],
    ['an empty list', []],
    ['a list that holds it', [inner]],
  ];

  /** What an event can hold where a list belongs that is no list. */
  const NO_LIST: Held[] = [
    ...NULL,
    ['an empty string', ''],
    ['text', 'x'],
    ['zero', 0],
    ['a number', 7],
    ['false', false],
    ['true', true],
    ['an object', {}],
    ['an object that looks like a list', { 0: {}, length: 1 }],
  ];

  /** What an event can hold where a whole number of at least zero belongs that is none. */
  const noCount = (count: number): Held[] => [
    ...NULL,
    ['an empty string', ''],
    ['the number as text', String(count)],
    ['a negative number', -1],
    ['a fraction', count + 0.5],
    ['the largest number', Number.MAX_VALUE],
    ['infinity', Number.POSITIVE_INFINITY],
    ['no number', Number.NaN],
    ['false', false],
    ['true', true],
    ['an object', {}],
    ['a list that holds it', [count]],
  ];

  const NO_ID = 'what is no id of Discord';
  const NO_KEY = 'undefined, which is how an absent key reads';
  const NO_KEY_OR_NULL = 'nothing: undefined, which is how an absent key reads, or null';

  /** Where a place is inside an event: the keys, and for a list the index, that lead to it. */
  type Path = readonly (string | number)[];

  /** The path a place is written as: its keys with dots between them, an index as a number. */
  const pathOf = (place: string): Path =>
    place.split('.').map((key) => (/^\d+$/.test(key) ? Number(key) : key));

  function heldAt(payload: unknown, path: Path): unknown {
    return path.reduce<unknown>(
      (holder, key) => (holder as Record<string | number, unknown> | null | undefined)?.[key],
      payload,
    );
  }

  /** A copy of `payload` that holds `value` in the place at `path`. */
  function putAt<Payload>(payload: Payload, path: Path, value: unknown): Payload {
    const copy = structuredClone(payload);
    const holder = heldAt(copy, path.slice(0, -1)) as Record<string | number, unknown>;
    holder[path[path.length - 1] ?? ''] = value;
    return copy;
  }

  /** One dispatch: its name and its data. */
  type Dispatch = { name: string; data: Json };

  type Row = {
    /** The key the row is about, as a path into the data of the event. */
    place: string;
    /** What the place holds, and what the event around it looks like where that matters. */
    holds: string;
    /** The values the row puts into the place. Each must end the same way. */
    values: readonly Held[];
    /** The event the values are put into. */
    base: Dispatch;
    /** What becomes of the event, outcome by outcome. */
    becomes: readonly string[];
  };

  function row(
    place: string,
    holds: string,
    values: readonly Held[],
    base: Dispatch,
    ...becomes: string[]
  ): Row {
    return { place, holds, values, base, becomes };
  }

  // One server, in which the adapter has seen everything the rows start from.
  const b = bench();
  const everything: Known = b.known;
  const convert = ({ name, data }: Dispatch): Outcome[] => readDispatch(name, data, everything);

  const { thread: THREAD } = task(b);
  const typedAtTop = b.world.owner.post(IDS.channel, 'run the tests');
  const typedInThread = b.world.owner.post(THREAD, 'and the linter');
  b.take('MESSAGE_CREATE', typedAtTop);
  b.take('MESSAGE_CREATE', typedInThread);
  const typedToBot = b.world.owner.post(IDS.channel, `<@${IDS.bot}> status`);
  const typedToRole = b.world.owner.post(THREAD, `<@&${IDS.role}> look`);
  const typedToOtherBot = b.world.owner.post(IDS.channel, `<@${IDS.otherBot}> status`);
  /** A role the adapter has learned to be another bot's own. The server of the rows does not list it. */
  const THEIR_ROLE = far(62);
  b.otherBotRoles.add(THEIR_ROLE);
  const editedInThread = b.world.owner.edit(typedInThread, 'and the formatter');
  const editedToBot = b.world.owner.edit(
    b.world.owner.post(THREAD, 'and the types'),
    `<@${IDS.bot}> and the types`,
  );
  const removed = b.world.owner.post(THREAD, 'never mind');
  b.take('MESSAGE_CREATE', removed);
  const approval = card(b, THREAD, ['approval.approve|apr_1']);
  const clicked = b.world.owner.click(approval, 'approval.approve|apr_1');
  const otherThread = b.world.owner.startThread(
    b.world.owner.post(IDS.otherChannel, 'for the other'),
    'task',
  );
  b.take('THREAD_CREATE', otherThread);
  b.lookUp(IDS.otherChannel);
  // The server has listed its roles: the adapter knows which of them is the bot's own.
  b.take('GUILD_CREATE', { id: IDS.guild, roles: b.world.guildJson().roles });
  assert.equal(everything.botRoleId, IDS.botRole);
  /** A role of the server as Discord writes it. */
  const roleOf = (roleId: string): Json => {
    const role = b.world.roles.get(roleId);
    assert.ok(role !== undefined);
    return b.world.roleJson(role);
  };

  const aMessage: Dispatch = { name: 'MESSAGE_CREATE', data: typedAtTop };
  const aReply: Dispatch = { name: 'MESSAGE_CREATE', data: typedInThread };
  /** A message at the top that names this bot, and one in a thread that names a role. */
  const aMention: Dispatch = { name: 'MESSAGE_CREATE', data: typedToBot };
  const aRoleMention: Dispatch = { name: 'MESSAGE_CREATE', data: typedToRole };
  /** A message at the top that calls another bot: Discord lists that bot, and marks it as one. */
  const aCallToAnotherBot: Dispatch = { name: 'MESSAGE_CREATE', data: typedToOtherBot };
  const anEdit: Dispatch = { name: 'MESSAGE_UPDATE', data: editedInThread };
  /** An edit that names this bot. */
  const anEditToBot: Dispatch = { name: 'MESSAGE_UPDATE', data: editedToBot };
  const aDeletion: Dispatch = { name: 'MESSAGE_DELETE', data: b.world.owner.remove(removed) };
  const aBulkDeletion: Dispatch = {
    name: 'MESSAGE_DELETE_BULK',
    data: { ids: [typedInThread.id, removed.id], channel_id: THREAD, guild_id: IDS.guild },
  };
  const aClick: Dispatch = { name: 'INTERACTION_CREATE', data: clicked };
  const aThread: Dispatch = {
    name: 'THREAD_UPDATE',
    data: b.world.owner.renameThread(THREAD, 'another name'),
  };
  const aThreadDeletion: Dispatch = {
    name: 'THREAD_DELETE',
    data: { id: THREAD, guild_id: IDS.guild, parent_id: IDS.channel, type: CHANNEL_TYPE.PUBLIC_THREAD },
  };
  const aGuild: Dispatch = { name: 'GUILD_CREATE', data: b.world.guildCreateJson() };
  const aThreadList: Dispatch = {
    name: 'THREAD_LIST_SYNC',
    data: {
      guild_id: IDS.guild,
      threads: [b.world.channelJson(b.world.channelOrRefuse(THREAD)), otherThread],
      members: [],
    },
  };
  /** The role of the bot is changed, a role of nobody is made, and the role of the bot is deleted. */
  const aRole: Dispatch = {
    name: 'GUILD_ROLE_UPDATE',
    data: { guild_id: IDS.guild, role: roleOf(IDS.botRole) },
  };
  const aRoleOfNobody: Dispatch = {
    name: 'GUILD_ROLE_CREATE',
    data: { guild_id: IDS.guild, role: roleOf(IDS.role) },
  };
  const aRoleDeletion: Dispatch = {
    name: 'GUILD_ROLE_DELETE',
    data: { guild_id: IDS.guild, role_id: IDS.botRole },
  };
  /** The role the adapter knows as another bot's own is changed, and is deleted. */
  const theirRole: Dispatch = {
    name: 'GUILD_ROLE_UPDATE',
    data: {
      guild_id: IDS.guild,
      role: { ...roleOf(IDS.role), id: THEIR_ROLE, managed: true, tags: { bot_id: IDS.otherBot } },
    },
  };
  const theirRoleDeletion: Dispatch = {
    name: 'GUILD_ROLE_DELETE',
    data: { guild_id: IDS.guild, role_id: THEIR_ROLE },
  };
  const ANOTHERS = "another bot's role";
  const NOBODYS = "no bot's role any more";

  it('starts from events that are handed on, or learned from, as they stand', () => {
    assert.deepEqual(verdicts(convert(aMessage)), ['allowed', 'remember']);
    assert.deepEqual(verdicts(convert(aReply)), ['allowed', 'remember']);
    assert.deepEqual(verdicts(convert(aMention)), ['allowed', 'remember']);
    assert.deepEqual(verdicts(convert(aRoleMention)), ['allowed', 'remember']);
    assert.deepEqual(messageIn(convert(aMention))?.mentions, [IDS.bot]);
    // A role that is no bot's own calls nobody.
    assert.deepEqual(messageIn(convert(aRoleMention))?.mentions, []);
    // The one start that is not handed on: a line at the top that calls another bot.
    assert.deepEqual(verdicts(convert(aCallToAnotherBot)), ['nothing: addressed_to_other']);
    assert.deepEqual(verdicts(convert(theirRole)), [ANOTHERS]);
    assert.deepEqual(verdicts(convert(theirRoleDeletion)), [NOBODYS]);
    assert.deepEqual(verdicts(convert(anEdit)), ['allowed as message_changed', 'remember']);
    assert.deepEqual(verdicts(convert(anEditToBot)), ['allowed as message_changed', 'remember']);
    assert.deepEqual(verdicts(convert(aDeletion)), ['allowed as message_deleted']);
    assert.deepEqual(verdicts(convert(aBulkDeletion)), [
      'allowed as message_deleted',
      'allowed as message_deleted',
    ]);
    assert.deepEqual(verdicts(convert(aClick)), ['allowed']);
    assert.deepEqual(verdicts(convert(aThread)), ['thread']);
    assert.deepEqual(verdicts(convert(aThreadDeletion)), ['forget']);
    assert.deepEqual(verdicts(convert(aGuild)), ['thread', 'elsewhere', 'bot role']);
    assert.deepEqual(verdicts(convert(aThreadList)), ['thread', 'elsewhere']);
    assert.deepEqual(verdicts(convert(aRole)), ['bot role']);
    assert.deepEqual(verdicts(convert(aRoleOfNobody)), ['nothing: other_event']);
    assert.deepEqual(verdicts(convert(aRoleDeletion)), ['no bot role']);
  });

  /** One test for each row: every value of the row is converted. */
  function decide(rows: readonly Row[]): void {
    for (const { place, holds, values, base, becomes } of rows) {
      it(`${base.name}: ${place} holds ${holds}: ${becomes.join(', ')}`, () => {
        const seen = values.map(([what, value]) => [
          what,
          verdicts(convert({ name: base.name, data: putAt(base.data, pathOf(place), value) })),
        ]);
        assert.deepEqual(
          seen,
          values.map(([what]) => [what, becomes]),
        );
      });
    }
  }

  /**
   * `payload`, noting in `read` every key that is read from it or from an object inside it, as a
   * path such as `author.id`. A list adds nothing to the path.
   */
  function noting<T extends object>(payload: T, read: Set<string>, path = ''): T {
    return new Proxy(payload, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof key !== 'string') return value;
        let below = path;
        if (!Array.isArray(target)) {
          below = path === '' ? key : `${path}.${key}`;
          read.add(below);
        }
        if (typeof value !== 'object' || value === null) return value;
        return noting(value, read, below);
      },
    });
  }

  /** The places the rows of a table are about, without the indexes of lists. */
  const placesOf = (rows: readonly Row[]): string[] =>
    [...new Set(rows.map(({ place }) => place.replace(/\.\d+/g, '')))].sort();

  /** Every place the conversion reads of the events the rows make. */
  function placesRead(rows: readonly Row[]): string[] {
    const read = new Set<string>();
    for (const { place, values, base } of rows) {
      for (const [, value] of values) {
        readDispatch(base.name, noting(putAt(base.data, pathOf(place), value), read), everything);
      }
    }
    return [...read].sort();
  }

  const isUnreadable = (verdict: string): boolean => verdict.startsWith('nothing: unreadable');

  /** Outcomes as values that can be compared: a click with its token in the place of the function that holds it. */
  const laidBare = (outcomes: readonly Outcome[]): unknown[] =>
    outcomes.map((outcome) =>
      outcome.kind === 'click'
        ? { ...outcome, interaction: { id: outcome.interaction.id, token: outcome.interaction.token() } }
        : outcome,
    );

  /**
   * The places of a table that the conversion reads as places that may be missing: the event
   * without the key of one is not unreadable.
   */
  function placesThatMayBeMissing(rows: readonly Row[]): string[] {
    const found = new Set<string>();
    for (const { place, base } of rows) {
      const without = convert({ name: base.name, data: putAt(base.data, pathOf(place), undefined) });
      if (!verdicts(without).some(isUnreadable)) found.add(place);
    }
    return [...found].sort();
  }

  /**
   * One test for a table: the places that may be missing are the ones named here, and for each
   * the table says what no key, `null` and a value of the wrong kind lead to. No key and `null`
   * lead to one outcome, and the wrong kind cannot be read.
   */
  function decideMissing(what: string, rows: readonly Row[], optional: readonly string[]): void {
    it(`${what}: names what no key, null and a wrong kind lead to in every place that may be missing: ${
      optional.join(', ') || 'none'
    }`, () => {
      assert.deepEqual(placesThatMayBeMissing(rows), [...optional].sort());
      const holds = ({ values }: Row, value: unknown): boolean => values.some(([, held]) => held === value);
      for (const place of optional) {
        const of = rows.filter((candidate) => candidate.place === place);
        const forNothing = of.filter((candidate) => holds(candidate, undefined));
        assert.ok(forNothing.length > 0, `${place}: no row for no key`);
        assert.ok(
          forNothing.every((candidate) => holds(candidate, null)),
          `${place}: no key and null stand in two rows`,
        );
        const wrong = of.filter((candidate) => candidate.becomes.some(isUnreadable));
        assert.ok(
          wrong.some(({ values }) => values.length > 0),
          `${place}: no row for a value of the wrong kind`,
        );
        assert.ok(
          !wrong.some((candidate) => holds(candidate, null)),
          `${place}: null is taken for a wrong kind`,
        );
        // The rule itself, whatever the rows say: null is read as no key is, in every event of the table.
        for (const { name, data } of new Set(of.map((candidate) => candidate.base))) {
          assert.deepEqual(
            laidBare(convert({ name, data: putAt(data, pathOf(place), null) })),
            laidBare(convert({ name, data: putAt(data, pathOf(place), undefined) })),
            `${name}: ${place}`,
          );
        }
      }
    });
  }

  // --------------------------------------------------------------------------- a new message

  const messageRows: Row[] = [
    // In which server.
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aMessage, 'nothing: no_guild'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aMessage, 'nothing: unreadable guild_id'),
    row('guild_id', 'another server', [['another server', ANOTHER_GUILD]], aMessage, 'nothing: other_guild'),
    // In which channel.
    row('channel_id', NO_KEY, ABSENT, aMessage, 'nothing: unreadable channel_id'),
    row('channel_id', NO_ID, noId(IDS.channel), aMessage, 'nothing: unreadable channel_id'),
    row('channel_id', NO_ID, noId(THREAD), aReply, 'nothing: unreadable channel_id'),
    row(
      'channel_id',
      'a channel that is not known',
      [['an unknown channel', UNKNOWN_CHANNEL]],
      aMessage,
      'lookup',
    ),
    row(
      'channel_id',
      'a thread of another channel',
      [['a thread elsewhere', otherThread.id]],
      aReply,
      'nothing: other_channel',
    ),
    // Which message.
    row('id', NO_KEY, ABSENT, aMessage, 'nothing: unreadable id'),
    row('id', NO_ID, noId(typedAtTop.id), aMessage, 'nothing: unreadable id'),
    // What kind of message.
    row('type', NO_KEY, ABSENT, aMessage, 'nothing: unreadable type'),
    row('type', 'what is no whole number of at least zero', noCount(0), aMessage, 'nothing: unreadable type'),
    row('type', 'the type of a reply', [['19', 19]], aMessage, 'allowed', 'remember'),
    // Who wrote it.
    row('author', NO_KEY, ABSENT, aMessage, 'nothing: unreadable author'),
    row(
      'author',
      'what is no object',
      [...noObject(typedAtTop.author), ['the id of the owner', IDS.owner]],
      aMessage,
      'nothing: unreadable author',
    ),
    row('author.id', NO_KEY, ABSENT, aMessage, 'nothing: unreadable author.id'),
    row('author.id', NO_ID, noId(IDS.owner), aMessage, 'nothing: unreadable author.id'),
    row(
      'author.id',
      'the id of somebody else',
      [['a stranger', IDS.stranger]],
      aMessage,
      'refused: not_owner',
      'remember',
    ),
    row('author.bot', NO_KEY_OR_NULL, NOTHING, aMessage, 'allowed', 'remember'),
    row('author.bot', 'false', [['false', false]], aMessage, 'allowed', 'remember'),
    row('author.bot', 'true', [['true', true]], aMessage, 'refused: bot'),
    row(
      'author.bot',
      'what is neither true nor false',
      [
        ['an empty string', ''],
        ['the word true', 'true'],
        ['zero', 0],
        ['one', 1],
        ['an object', {}],
        ['a list', []],
      ],
      aMessage,
      'nothing: unreadable author.bot',
    ),
    row('webhook_id', NO_KEY_OR_NULL, NOTHING, aMessage, 'allowed', 'remember'),
    row('webhook_id', NO_ID, there(noId(IDS.webhook)), aMessage, 'nothing: unreadable webhook_id'),
    row('webhook_id', 'the id of a webhook', [['a webhook', IDS.webhook]], aMessage, 'refused: bot'),
    row('application_id', NO_KEY_OR_NULL, NOTHING, aMessage, 'allowed', 'remember'),
    row(
      'application_id',
      NO_ID,
      there(noId(IDS.application)),
      aMessage,
      'nothing: unreadable application_id',
    ),
    row(
      'application_id',
      'the id of an application',
      [['an application', IDS.application]],
      aMessage,
      'refused: bot',
    ),
    // What it holds.
    row('content', NO_KEY, ABSENT, aMessage, 'nothing: unreadable content'),
    row('content', 'what is no text', NO_TEXT, aMessage, 'nothing: unreadable content'),
    row('content', 'no words', [['an empty string', '']], aMessage, 'allowed', 'remember'),
    row('attachments', NO_KEY, ABSENT, aMessage, 'nothing: unreadable attachments'),
    row('attachments', 'what is no list', NO_LIST, aMessage, 'nothing: unreadable attachments'),
    row('sticker_items', NO_KEY_OR_NULL, NOTHING, aMessage, 'allowed', 'remember'),
    row('sticker_items', 'what is no list', there(NO_LIST), aMessage, 'nothing: unreadable sticker_items'),
    row('message_snapshots', NO_KEY_OR_NULL, NOTHING, aMessage, 'allowed', 'remember'),
    row(
      'message_snapshots',
      'what is no list',
      there(NO_LIST),
      aMessage,
      'nothing: unreadable message_snapshots',
    ),
    // Whom it mentions, by the lists of Discord. Each of the three must be there.
    row('mentions', NO_KEY, ABSENT, aMessage, 'nothing: unreadable mentions'),
    row('mentions', 'what is no list', NO_LIST, aMessage, 'nothing: unreadable mentions'),
    row(
      'mentions',
      'a person that the text does not name',
      [['a stranger', [{ id: IDS.stranger }]]],
      aMessage,
      'allowed',
      'remember',
    ),
    row(
      'mentions',
      'another bot that the text does not name',
      [['another bot', [{ id: IDS.otherBot, bot: true }]]],
      aMessage,
      'nothing: addressed_to_other',
    ),
    row(
      'mentions.0',
      'what is no object',
      [...ABSENT, ...noObject({ id: IDS.bot }), ['the id of this bot', IDS.bot]],
      aMention,
      'nothing: unreadable mentions',
    ),
    row('mentions.0.id', NO_KEY, ABSENT, aMention, 'nothing: unreadable mentions.id'),
    row('mentions.0.id', NO_ID, noId(IDS.bot), aMention, 'nothing: unreadable mentions.id'),
    row(
      'mentions.0.id',
      'the id of another user, whom Discord marks as a bot and the text does not name',
      [['another bot', IDS.stranger]],
      aMention,
      'nothing: addressed_to_other',
    ),
    // Whether the one it lists is a bot: only a line that calls another bot is somebody else's.
    row('mentions.0.bot', NO_KEY_OR_NULL, NOTHING, aCallToAnotherBot, 'allowed', 'remember'),
    row('mentions.0.bot', 'false', [['false', false]], aCallToAnotherBot, 'allowed', 'remember'),
    row('mentions.0.bot', 'true', [['true', true]], aCallToAnotherBot, 'nothing: addressed_to_other'),
    row(
      'mentions.0.bot',
      'what is neither true nor false',
      [
        ['an empty string', ''],
        ['the word true', 'true'],
        ['zero', 0],
        ['one', 1],
        ['an object', {}],
        ['a list', []],
      ],
      aCallToAnotherBot,
      'nothing: unreadable mentions.bot',
    ),
    row('mention_everyone', NO_KEY, ABSENT, aMessage, 'nothing: unreadable mention_everyone'),
    row(
      'mention_everyone',
      'what is neither true nor false',
      [
        ...NULL,
        ['an empty string', ''],
        ['the word false', 'false'],
        ['zero', 0],
        ['one', 1],
        ['an object', {}],
        ['a list', []],
      ],
      aMessage,
      'nothing: unreadable mention_everyone',
    ),
    // Everyone and here address nobody.
    row('mention_everyone', 'true', [['true', true]], aMessage, 'allowed', 'remember'),
    row('mention_roles', NO_KEY, ABSENT, aMessage, 'nothing: unreadable mention_roles'),
    row('mention_roles', 'what is no list', NO_LIST, aMessage, 'nothing: unreadable mention_roles'),
    row(
      'mention_roles',
      "a role that is no bot's own, which the text does not name",
      [['a role', [IDS.role]]],
      aMessage,
      'allowed',
      'remember',
    ),
    row(
      'mention_roles',
      "a role that is another bot's own, which the text does not name",
      [["another bot's role", [THEIR_ROLE]]],
      aMessage,
      'nothing: addressed_to_other',
    ),
    row(
      'mention_roles.0',
      NO_ID,
      [...ABSENT, ...noId(IDS.role)],
      aRoleMention,
      'nothing: unreadable mention_roles',
    ),
    // When it was sent.
    row('timestamp', NO_KEY, ABSENT, aMessage, 'nothing: unreadable timestamp'),
    row(
      'timestamp',
      'what is no time',
      [
        ...NO_TEXT,
        ['an empty string', ''],
        ['a word', 'now'],
        ['a thirteenth month', '2017-13-11T17:27:07Z'],
        ['a day its month does not have', '2017-02-30T17:27:07Z'],
        ['the time in milliseconds', String(NOW)],
      ],
      aMessage,
      'nothing: unreadable timestamp',
    ),
  ];

  describe('a new message', () => {
    decide(messageRows);

    it('has a row for every place the conversion reads of a new message', () => {
      assert.deepEqual(placesRead(messageRows), placesOf(messageRows));
    });

    decideMissing('a new message', messageRows, [
      'guild_id',
      'author.bot',
      'webhook_id',
      'application_id',
      'sticker_items',
      'message_snapshots',
      'mentions.0.bot',
    ]);
  });

  // --------------------------------------------------------------------------- an edit

  const editRows: Row[] = [
    row('guild_id', NO_KEY_OR_NULL, NOTHING, anEdit, 'nothing: no_guild'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), anEdit, 'nothing: unreadable guild_id'),
    row('channel_id', NO_KEY, ABSENT, anEdit, 'nothing: unreadable channel_id'),
    row('channel_id', NO_ID, noId(THREAD), anEdit, 'nothing: unreadable channel_id'),
    row(
      'channel_id',
      'a channel that is not known',
      [['an unknown channel', UNKNOWN_CHANNEL]],
      anEdit,
      'lookup',
    ),
    // Whether it is an edit. A message that was never edited says so with null, or by leaving the time out.
    row('edited_timestamp', NO_KEY_OR_NULL, NOTHING, anEdit, 'nothing: not_an_edit'),
    row(
      'edited_timestamp',
      'what is neither a time nor null',
      [...there(NO_TEXT), ['an empty string', ''], ['a word', 'now']],
      anEdit,
      'nothing: unreadable edited_timestamp',
    ),
    row('id', NO_KEY, ABSENT, anEdit, 'nothing: unreadable id'),
    row('id', NO_ID, noId(typedInThread.id), anEdit, 'nothing: unreadable id'),
    row('type', NO_KEY, ABSENT, anEdit, 'nothing: unreadable type'),
    row('type', 'what is no whole number of at least zero', noCount(0), anEdit, 'nothing: unreadable type'),
    row('type', 'a type nobody types', [['7', 7]], anEdit, 'refused: subtype'),
    row('author', NO_KEY, ABSENT, anEdit, 'nothing: unreadable author'),
    row('author', 'what is no object', noObject(editedInThread.author), anEdit, 'nothing: unreadable author'),
    row('author.id', NO_KEY, ABSENT, anEdit, 'nothing: unreadable author.id'),
    row('author.id', NO_ID, noId(IDS.owner), anEdit, 'nothing: unreadable author.id'),
    row('author.bot', NO_KEY_OR_NULL, NOTHING, anEdit, 'allowed as message_changed', 'remember'),
    row('author.bot', 'true', [['true', true]], anEdit, 'refused: bot'),
    row(
      'author.bot',
      'what is neither true nor false',
      [
        ['one', 1],
        ['the word false', 'false'],
      ],
      anEdit,
      'nothing: unreadable author.bot',
    ),
    row('webhook_id', NO_KEY_OR_NULL, NOTHING, anEdit, 'allowed as message_changed', 'remember'),
    row('webhook_id', NO_ID, there(noId(IDS.webhook)), anEdit, 'nothing: unreadable webhook_id'),
    row('application_id', NO_KEY_OR_NULL, NOTHING, anEdit, 'allowed as message_changed', 'remember'),
    row('application_id', NO_ID, there(noId(IDS.application)), anEdit, 'nothing: unreadable application_id'),
    row('content', NO_KEY, ABSENT, anEdit, 'nothing: unreadable content'),
    row('content', 'what is no text', NO_TEXT, anEdit, 'nothing: unreadable content'),
    row('attachments', NO_KEY, ABSENT, anEdit, 'nothing: unreadable attachments'),
    row('attachments', 'what is no list', NO_LIST, anEdit, 'nothing: unreadable attachments'),
    row('sticker_items', NO_KEY_OR_NULL, NOTHING, anEdit, 'allowed as message_changed', 'remember'),
    row('sticker_items', 'what is no list', there(NO_LIST), anEdit, 'nothing: unreadable sticker_items'),
    row('message_snapshots', NO_KEY_OR_NULL, NOTHING, anEdit, 'allowed as message_changed', 'remember'),
    row(
      'message_snapshots',
      'what is no list',
      there(NO_LIST),
      anEdit,
      'nothing: unreadable message_snapshots',
    ),
    // Whom it mentions now. An edit is handed on whomever it mentions.
    row('mentions', NO_KEY, ABSENT, anEdit, 'nothing: unreadable mentions'),
    row('mentions', 'what is no list', NO_LIST, anEdit, 'nothing: unreadable mentions'),
    row(
      'mentions.0',
      'what is no object',
      [...ABSENT, ...noObject({ id: IDS.bot }), ['the id of this bot', IDS.bot]],
      anEditToBot,
      'nothing: unreadable mentions',
    ),
    row('mentions.0.id', NO_KEY, ABSENT, anEditToBot, 'nothing: unreadable mentions.id'),
    row('mentions.0.id', NO_ID, noId(IDS.bot), anEditToBot, 'nothing: unreadable mentions.id'),
    row(
      'mentions.0.id',
      'the id of somebody else',
      [['a stranger', IDS.stranger]],
      anEditToBot,
      'allowed as message_changed',
      'remember',
    ),
    row('mentions.0.bot', NO_KEY_OR_NULL, NOTHING, anEditToBot, 'allowed as message_changed', 'remember'),
    row(
      'mentions.0.bot',
      'true or false',
      [
        ['true', true],
        ['false', false],
      ],
      anEditToBot,
      'allowed as message_changed',
      'remember',
    ),
    row(
      'mentions.0.bot',
      'what is neither true nor false',
      [
        ['one', 1],
        ['the word true', 'true'],
      ],
      anEditToBot,
      'nothing: unreadable mentions.bot',
    ),
    row('mention_everyone', NO_KEY, ABSENT, anEdit, 'nothing: unreadable mention_everyone'),
    row(
      'mention_everyone',
      'what is neither true nor false',
      [...NULL, ['one', 1]],
      anEdit,
      'nothing: unreadable mention_everyone',
    ),
    row('mention_roles', NO_KEY, ABSENT, anEdit, 'nothing: unreadable mention_roles'),
    row(
      'mention_roles',
      'what is no list of ids',
      [...NO_LIST, ['a list that holds a word', ['operators']]],
      anEdit,
      'nothing: unreadable mention_roles',
    ),
  ];

  describe('an edit', () => {
    decide(editRows);

    it('has a row for every place the conversion reads of an update', () => {
      assert.deepEqual(placesRead(editRows), placesOf(editRows));
    });

    decideMissing('an edit', editRows, [
      'guild_id',
      'edited_timestamp',
      'author.bot',
      'webhook_id',
      'application_id',
      'sticker_items',
      'message_snapshots',
      'mentions.0.bot',
    ]);

    it('is not asked when it was sent: an edit is handed on whatever its timestamp holds', () => {
      for (const [, value] of [...ABSENT, ...NO_TEXT]) {
        assert.deepEqual(
          verdicts(convert({ name: anEdit.name, data: { ...anEdit.data, timestamp: value } })),
          ['allowed as message_changed', 'remember'],
        );
      }
    });
  });

  // --------------------------------------------------------------------------- a deletion

  const deletionRows: Row[] = [
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aDeletion, 'nothing: no_guild'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aDeletion, 'nothing: unreadable guild_id'),
    row('guild_id', 'another server', [['another server', ANOTHER_GUILD]], aDeletion, 'nothing: other_guild'),
    row('channel_id', NO_KEY, ABSENT, aDeletion, 'nothing: unreadable channel_id'),
    row('channel_id', NO_ID, noId(THREAD), aDeletion, 'nothing: unreadable channel_id'),
    row(
      'channel_id',
      'a channel that is not known',
      [['an unknown channel', UNKNOWN_CHANNEL]],
      aDeletion,
      'lookup',
    ),
    // A message whose author is not remembered: the deletion is handed on, and names no user.
    row(
      'channel_id',
      'the machine channel, where the message did not stand',
      [['the machine channel', IDS.channel]],
      aDeletion,
      TAKES_BACK,
    ),
    row('id', NO_KEY, ABSENT, aDeletion, 'nothing: unreadable id'),
    row('id', NO_ID, noId(removed.id), aDeletion, 'nothing: unreadable id'),
    row('id', 'a message that was not handed on', [['another message', far(31)]], aDeletion, TAKES_BACK),
  ];

  const bulkRows: Row[] = [
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aBulkDeletion, 'nothing: no_guild'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aBulkDeletion, 'nothing: unreadable guild_id'),
    row('channel_id', NO_KEY, ABSENT, aBulkDeletion, 'nothing: unreadable channel_id'),
    row('channel_id', NO_ID, noId(THREAD), aBulkDeletion, 'nothing: unreadable channel_id'),
    row('ids', NO_KEY, ABSENT, aBulkDeletion, 'nothing: unreadable ids'),
    row('ids', 'what is no list', NO_LIST, aBulkDeletion, 'nothing: unreadable ids'),
    row('ids.0', NO_KEY, ABSENT, aBulkDeletion, 'nothing: unreadable ids', 'allowed as message_deleted'),
    row(
      'ids.0',
      NO_ID,
      noId(typedInThread.id),
      aBulkDeletion,
      'nothing: unreadable ids',
      'allowed as message_deleted',
    ),
    row(
      'ids.1',
      NO_ID,
      noId(removed.id),
      aBulkDeletion,
      'allowed as message_deleted',
      'nothing: unreadable ids',
    ),
  ];

  describe('a deletion', () => {
    decide(deletionRows);
    decide(bulkRows);

    it('has a row for every place the conversion reads of a deletion, of one message and of several', () => {
      assert.deepEqual(placesRead(deletionRows), placesOf(deletionRows));
      assert.deepEqual(placesRead(bulkRows), placesOf(bulkRows));
    });

    decideMissing('a deletion', deletionRows, ['guild_id']);
    decideMissing('a deletion of several messages', bulkRows, ['guild_id']);
  });

  // --------------------------------------------------------------------------- a click

  const clickRows: Row[] = [
    // What kind of interaction.
    row('type', NO_KEY, ABSENT, aClick, 'nothing: unreadable type'),
    row('type', 'what is no whole number of at least zero', noCount(3), aClick, 'nothing: unreadable type'),
    row('data', NO_KEY, ABSENT, aClick, 'nothing: unreadable data'),
    row('data', 'what is no object', noObject(clicked.data), aClick, 'nothing: unreadable data'),
    row('data.component_type', NO_KEY, ABSENT, aClick, 'nothing: unreadable data.component_type'),
    row(
      'data.component_type',
      'what is no whole number of at least zero',
      noCount(2),
      aClick,
      'nothing: unreadable data.component_type',
    ),
    // In which server.
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aClick, 'nothing: no_guild'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aClick, 'nothing: unreadable guild_id'),
    row('guild_id', 'another server', [['another server', ANOTHER_GUILD]], aClick, 'nothing: other_guild'),
    // On which message.
    row('message', NO_KEY, ABSENT, aClick, 'nothing: unreadable message'),
    row('message', 'what is no object', noObject(clicked.message), aClick, 'nothing: unreadable message'),
    row('message.channel_id', NO_KEY, ABSENT, aClick, 'nothing: unreadable message.channel_id'),
    row('message.channel_id', NO_ID, noId(THREAD), aClick, 'nothing: unreadable message.channel_id'),
    // To which application.
    row('application_id', NO_KEY, ABSENT, aClick, 'nothing: unreadable application_id'),
    row('application_id', NO_ID, noId(IDS.application), aClick, 'nothing: unreadable application_id'),
    row(
      'application_id',
      'the id of another application',
      [
        ['another application', ANOTHER_APPLICATION],
        ['the application of another bot', IDS.otherApplication],
        ['the user of this bot', IDS.bot],
      ],
      aClick,
      'nothing: other_application',
    ),
    row('channel_id', NO_KEY_OR_NULL, NOTHING, aClick, 'allowed'),
    row('channel_id', NO_ID, there(noId(THREAD)), aClick, 'nothing: unreadable channel_id'),
    row(
      'channel_id',
      'another channel than the message names',
      [
        ['the machine channel', IDS.channel],
        ['an unknown channel', UNKNOWN_CHANNEL],
      ],
      aClick,
      'nothing: unreadable channel_id',
    ),
    row('message.id', NO_KEY, ABSENT, aClick, 'nothing: unreadable message.id'),
    row('message.id', NO_ID, noId(approval.id), aClick, 'nothing: unreadable message.id'),
    // Which button.
    row('data.custom_id', NO_KEY, ABSENT, aClick, 'nothing: unreadable data.custom_id'),
    row('data.custom_id', 'what is no text', NO_TEXT, aClick, 'nothing: unreadable data.custom_id'),
    row(
      'data.custom_id',
      'text that cannot be unpacked',
      [
        ['an empty string', ''],
        ['a word', 'approve'],
      ],
      aClick,
      'nothing: unknown_button',
    ),
    // Who clicked.
    row('member', NO_KEY, ABSENT, aClick, 'nothing: unreadable member'),
    row(
      'member',
      'what is no object',
      [...noObject(clicked.member), ['the id of the owner', IDS.owner]],
      aClick,
      'nothing: unreadable member',
    ),
    row('member.user', NO_KEY, ABSENT, aClick, 'nothing: unreadable member.user'),
    row(
      'member.user',
      'what is no object',
      [...noObject({ id: IDS.owner }), ['the id of the owner', IDS.owner]],
      aClick,
      'nothing: unreadable member.user',
    ),
    row('member.user.id', NO_KEY, ABSENT, aClick, 'nothing: unreadable member.user.id'),
    row('member.user.id', NO_ID, noId(IDS.owner), aClick, 'nothing: unreadable member.user.id'),
    row(
      'member.user.id',
      'the id of somebody else',
      [['a stranger', IDS.stranger]],
      aClick,
      'refused: not_owner',
    ),
    // Which interaction it is, and what answers it.
    row('id', NO_KEY, ABSENT, aClick, 'nothing: unreadable id'),
    row('id', NO_ID, noId(clicked.id), aClick, 'nothing: unreadable id'),
    row('token', NO_KEY, ABSENT, aClick, 'nothing: unreadable token'),
    row(
      'token',
      'what is no text that is not empty',
      [...NO_TEXT, ['an empty string', '']],
      aClick,
      'nothing: unreadable token',
    ),
  ];

  describe('a click', () => {
    decide(clickRows);

    it('has a row for every place the conversion reads of a click', () => {
      assert.deepEqual(placesRead(clickRows), placesOf(clickRows));
    });

    decideMissing('a click', clickRows, ['guild_id', 'channel_id']);

    it('names its clicker by the member alone: a user beside the member is not read', () => {
      const withUser = { ...clicked, user: { id: IDS.stranger } };
      const [outcome] = convert({ name: 'INTERACTION_CREATE', data: withUser });
      assert.equal(outcome?.kind === 'click' && outcome.action.userId, IDS.owner);
      // A click that names a user and no member is none of a server.
      const onlyUser = { ...clicked, member: undefined, user: { id: IDS.owner } };
      assert.deepEqual(verdicts(convert({ name: 'INTERACTION_CREATE', data: onlyUser })), [
        'nothing: unreadable member',
      ]);
    });
  });

  // --------------------------------------------------------------------------- where a thread hangs

  const threadRows: Row[] = [
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aThread, 'thread'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aThread, 'nothing: unreadable guild_id'),
    row('guild_id', 'another server', [['another server', ANOTHER_GUILD]], aThread, 'nothing: other_guild'),
    row('id', NO_KEY, ABSENT, aThread, 'nothing: unreadable id'),
    row('id', NO_ID, noId(THREAD), aThread, 'nothing: unreadable id'),
    row('type', NO_KEY, ABSENT, aThread, 'nothing: unreadable type'),
    row('type', 'what is no whole number of at least zero', noCount(11), aThread, 'nothing: unreadable type'),
    row(
      'type',
      'the type of a channel that is no thread',
      [
        ['a text channel', 0],
        ['a forum', 15],
        ['an unknown type', 99],
      ],
      aThread,
      'elsewhere',
    ),
    row('parent_id', NO_KEY, ABSENT, aThread, 'nothing: unreadable parent_id'),
    row('parent_id', NO_ID, noId(IDS.channel), aThread, 'nothing: unreadable parent_id'),
    row('parent_id', 'another channel', [['another channel', IDS.otherChannel]], aThread, 'elsewhere'),
  ];

  const threadDeletionRows: Row[] = [
    row('guild_id', NO_KEY_OR_NULL, NOTHING, aThreadDeletion, 'forget'),
    row('guild_id', NO_ID, there(noId(IDS.guild)), aThreadDeletion, 'nothing: unreadable guild_id'),
    row(
      'guild_id',
      'another server',
      [['another server', ANOTHER_GUILD]],
      aThreadDeletion,
      'nothing: other_guild',
    ),
    row('id', NO_KEY, ABSENT, aThreadDeletion, 'nothing: unreadable id'),
    row('id', NO_ID, noId(THREAD), aThreadDeletion, 'nothing: unreadable id'),
  ];

  const guildRows: Row[] = [
    row('id', NO_KEY, ABSENT, aGuild, 'nothing: unreadable id'),
    row('id', NO_ID, noId(IDS.guild), aGuild, 'nothing: unreadable id'),
    row('id', 'another server', [['another server', ANOTHER_GUILD]], aGuild, 'nothing: other_guild'),
    // The threads and the roles are read each on their own: behind what the threads come to
    // stands which role is the bot's own.
    row('threads', NO_KEY_OR_NULL, NOTHING, aGuild, 'nothing: nothing_listed', 'bot role'),
    row('threads', 'what is no list', there(NO_LIST), aGuild, 'nothing: unreadable threads', 'bot role'),
    row(
      'threads.0',
      'what is no object',
      [...ABSENT, ...noObject({})],
      aGuild,
      'nothing: unreadable threads',
      'elsewhere',
      'bot role',
    ),
    row(
      'threads.0.id',
      NO_ID,
      [...ABSENT, ...noId(THREAD)],
      aGuild,
      'nothing: unreadable threads.id',
      'elsewhere',
      'bot role',
    ),
    row(
      'threads.0.type',
      'what is no whole number of at least zero',
      [...ABSENT, ...noCount(11)],
      aGuild,
      'nothing: unreadable threads.type',
      'elsewhere',
      'bot role',
    ),
    row(
      'threads.0.parent_id',
      NO_ID,
      [...ABSENT, ...noId(IDS.channel)],
      aGuild,
      'nothing: unreadable threads.parent_id',
      'elsewhere',
      'bot role',
    ),
    row(
      'threads.1.parent_id',
      NO_ID,
      noId(IDS.otherChannel),
      aGuild,
      'thread',
      'nothing: unreadable threads.parent_id',
      'bot role',
    ),
    row(
      'threads.1.parent_id',
      'the machine channel',
      [['the machine channel', IDS.channel]],
      aGuild,
      'thread',
      'thread',
      'bot role',
    ),
    // The roles of the server: the third one is the bot's own.
    row('roles', NO_KEY_OR_NULL, NOTHING, aGuild, 'thread', 'elsewhere'),
    row(
      'roles',
      'what is no list',
      there(NO_LIST),
      aGuild,
      'thread',
      'elsewhere',
      'nothing: unreadable roles',
    ),
    row(
      'roles.2',
      'what is no object',
      [...ABSENT, ...noObject({})],
      aGuild,
      'thread',
      'elsewhere',
      'nothing: unreadable roles',
    ),
    row(
      'roles.2.id',
      NO_ID,
      [...ABSENT, ...noId(IDS.botRole)],
      aGuild,
      'thread',
      'elsewhere',
      'nothing: unreadable roles.id',
    ),
    row('roles.2.id', 'another id', [['another id', far(61)]], aGuild, 'thread', 'elsewhere', 'bot role'),
    row('roles.2.tags', NO_KEY_OR_NULL, NOTHING, aGuild, 'thread', 'elsewhere', 'no bot role'),
    row(
      'roles.2.tags',
      'what is no object',
      there(noObject({})),
      aGuild,
      'thread',
      'elsewhere',
      'nothing: unreadable roles.tags',
    ),
    row('roles.2.tags.bot_id', NO_KEY_OR_NULL, NOTHING, aGuild, 'thread', 'elsewhere', 'no bot role'),
    row(
      'roles.2.tags.bot_id',
      NO_ID,
      there(noId(IDS.bot)),
      aGuild,
      'thread',
      'elsewhere',
      'nothing: unreadable roles.tags.bot_id',
    ),
    // A role whose tags name any other id is the role of another bot.
    row(
      'roles.2.tags.bot_id',
      'another bot, or the application of this one',
      [
        ['another bot', IDS.otherBot],
        ['the application of this bot', IDS.application],
      ],
      aGuild,
      'thread',
      'elsewhere',
      'no bot role',
      ANOTHERS,
    ),
  ];

  const threadListRows: Row[] = [
    row('guild_id', NO_KEY, ABSENT, aThreadList, 'nothing: unreadable guild_id'),
    row('guild_id', NO_ID, noId(IDS.guild), aThreadList, 'nothing: unreadable guild_id'),
    row(
      'guild_id',
      'another server',
      [['another server', ANOTHER_GUILD]],
      aThreadList,
      'nothing: other_guild',
    ),
    row('threads', NO_KEY, ABSENT, aThreadList, 'nothing: unreadable threads'),
    row('threads', 'what is no list', NO_LIST, aThreadList, 'nothing: unreadable threads'),
    row(
      'threads.0',
      'what is no object',
      [...ABSENT, ...noObject({})],
      aThreadList,
      'nothing: unreadable threads',
      'elsewhere',
    ),
    row(
      'threads.0.id',
      NO_ID,
      [...ABSENT, ...noId(THREAD)],
      aThreadList,
      'nothing: unreadable threads.id',
      'elsewhere',
    ),
    row(
      'threads.0.type',
      'what is no whole number of at least zero',
      [...ABSENT, ...noCount(11)],
      aThreadList,
      'nothing: unreadable threads.type',
      'elsewhere',
    ),
    row(
      'threads.0.parent_id',
      NO_ID,
      [...ABSENT, ...noId(IDS.channel)],
      aThreadList,
      'nothing: unreadable threads.parent_id',
      'elsewhere',
    ),
  ];

  describe('where a thread hangs', () => {
    decide(threadRows);
    decide(threadDeletionRows);
    decide(guildRows);
    decide(threadListRows);

    it('has a row for every place the conversion reads of an event about threads', () => {
      assert.deepEqual(placesRead(threadRows), placesOf(threadRows));
      assert.deepEqual(placesRead(threadDeletionRows), placesOf(threadDeletionRows));
      assert.deepEqual(placesRead(guildRows), placesOf(guildRows));
      assert.deepEqual(placesRead(threadListRows), placesOf(threadListRows));
    });

    decideMissing('a thread', threadRows, ['guild_id']);
    decideMissing('a thread that was deleted', threadDeletionRows, ['guild_id']);
    decideMissing('the threads and the roles of the server', guildRows, [
      'roles',
      'roles.2.tags',
      'roles.2.tags.bot_id',
      'threads',
    ]);
    decideMissing('a list of threads', threadListRows, []);
  });

  // --------------------------------------------------------------------------- the bot's own role

  const roleRows: Row[] = [
    row('guild_id', NO_KEY, ABSENT, aRole, 'nothing: unreadable guild_id'),
    row('guild_id', NO_ID, noId(IDS.guild), aRole, 'nothing: unreadable guild_id'),
    row('guild_id', 'another server', [['another server', ANOTHER_GUILD]], aRole, 'nothing: other_guild'),
    row('role', 'what is no object', [...ABSENT, ...noObject({})], aRole, 'nothing: unreadable role'),
    row('role.id', NO_ID, [...ABSENT, ...noId(IDS.botRole)], aRole, 'nothing: unreadable role.id'),
    row('role.id', 'another id', [['another id', far(61)]], aRole, 'bot role'),
    row('role.tags', NO_KEY_OR_NULL, NOTHING, aRole, 'no bot role'),
    row('role.tags', 'what is no object', there(noObject({})), aRole, 'nothing: unreadable role.tags'),
    row('role.tags.bot_id', NO_KEY_OR_NULL, NOTHING, aRole, 'no bot role'),
    row('role.tags.bot_id', NO_ID, there(noId(IDS.bot)), aRole, 'nothing: unreadable role.tags.bot_id'),
    row(
      'role.tags.bot_id',
      'another bot, or the application of this one',
      [
        ['another bot', IDS.otherBot],
        ['the application of this bot', IDS.application],
      ],
      aRole,
      'no bot role',
      ANOTHERS,
    ),
    // A role the adapter does not take for the bot's own.
    row('role.tags', NO_KEY_OR_NULL, NOTHING, aRoleOfNobody, 'nothing: other_event'),
    row(
      'role.tags',
      'what is no object',
      there(noObject({})),
      aRoleOfNobody,
      'nothing: unreadable role.tags',
    ),
    row('role.tags', 'no bot', [['no bot', {}]], aRoleOfNobody, 'nothing: other_event'),
    row('role.tags', 'another bot', [['another bot', { bot_id: IDS.otherBot }]], aRoleOfNobody, ANOTHERS),
    row('role.tags', 'this bot', [['this bot', { bot_id: IDS.bot }]], aRoleOfNobody, 'bot role'),
    // A role the adapter knows as another bot's own.
    row('role.tags', NO_KEY_OR_NULL, NOTHING, theirRole, NOBODYS),
    row('role.tags', 'no bot', [['no bot', {}]], theirRole, NOBODYS),
    row('role.tags.bot_id', NO_KEY_OR_NULL, NOTHING, theirRole, NOBODYS),
    row('role.tags.bot_id', 'this bot', [['this bot', IDS.bot]], theirRole, 'bot role', NOBODYS),
    row('role.id', 'a role that is not known', [['another id', far(61)]], theirRole, ANOTHERS),
  ];

  const roleDeletionRows: Row[] = [
    row('guild_id', NO_KEY, ABSENT, aRoleDeletion, 'nothing: unreadable guild_id'),
    row('guild_id', NO_ID, noId(IDS.guild), aRoleDeletion, 'nothing: unreadable guild_id'),
    row(
      'guild_id',
      'another server',
      [['another server', ANOTHER_GUILD]],
      aRoleDeletion,
      'nothing: other_guild',
    ),
    row('role_id', NO_KEY, ABSENT, aRoleDeletion, 'nothing: unreadable role_id'),
    row('role_id', NO_ID, noId(IDS.botRole), aRoleDeletion, 'nothing: unreadable role_id'),
    row('role_id', 'another role', [['another role', IDS.role]], aRoleDeletion, 'nothing: other_event'),
    row(
      'role_id',
      "a role that is another bot's own",
      [["another bot's role", THEIR_ROLE]],
      aRoleDeletion,
      NOBODYS,
    ),
  ];

  describe("which role is the bot's own", () => {
    decide(roleRows);
    decide(roleDeletionRows);

    it('has a row for every place the conversion reads of an event about a role', () => {
      assert.deepEqual(placesRead(roleRows), placesOf(roleRows));
      assert.deepEqual(placesRead(roleDeletionRows), placesOf(roleDeletionRows));
    });

    decideMissing('a role', roleRows, ['role.tags', 'role.tags.bot_id']);
    decideMissing('a role that was deleted', roleDeletionRows, []);

    it('is nothing when the data of an event about a role is no object, or every field of it throws', () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('unreadable');
          },
        },
      );
      for (const name of ['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE', 'GUILD_ROLE_DELETE']) {
        for (const [what, data] of [
          ...ABSENT,
          ...noObject(aRole.data),
          ['what cannot be read', hostile] as Held,
        ]) {
          assert.deepEqual(
            readDispatch(name, data, everything),
            [{ kind: 'nothing', reason: 'unreadable' }],
            `${name} with ${what}`,
          );
        }
      }
    });
  });

  // --------------------------------------------------------------------------- the data itself

  it('is nothing when the data of an event of the list is no object', () => {
    const names = [
      'MESSAGE_CREATE',
      'MESSAGE_UPDATE',
      'MESSAGE_DELETE',
      'MESSAGE_DELETE_BULK',
      'INTERACTION_CREATE',
      'GUILD_CREATE',
      'THREAD_CREATE',
      'THREAD_UPDATE',
      'THREAD_DELETE',
      'THREAD_LIST_SYNC',
    ];
    for (const name of names) {
      for (const [what, data] of [...ABSENT, ...noObject(typedAtTop)]) {
        assert.deepEqual(
          readDispatch(name, data, everything),
          [{ kind: 'nothing', reason: 'unreadable' }],
          `${name} with ${what}`,
        );
      }
    }
  });

  // --------------------------------------------------------------------------- every place at once

  // The tables name the places that are read. This part asks the same of every key of an event,
  // and of every key it could hold, so that nothing depends on a place having been thought of.

  /** Every key that stands anywhere inside a value. */
  function keysIn(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(keysIn);
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([key, held]) => [key, ...keysIn(held)]);
  }

  /**
   * The path of every place inside `value`: each entry of a list and, for each object, each key
   * it holds and each key of `keys` it does not hold.
   */
  function placesIn(value: unknown, keys: readonly string[], path: Path = []): Path[] {
    if (Array.isArray(value)) {
      return value.flatMap((entry, index) => [[...path, index], ...placesIn(entry, keys, [...path, index])]);
    }
    if (typeof value !== 'object' || value === null) return [];
    const held = Object.entries(value);
    const own = [...new Set([...held.map(([key]) => key), ...keys])].map((key): Path => [...path, key]);
    return [...own, ...held.flatMap(([key, inner]) => placesIn(inner, keys, [...path, key]))];
  }

  const EMPTY_STRING: Held = ['an empty string', ''];
  const TEXT: Held = ['text', 'x'];

  /**
   * The values that cannot be read in the place of `was`. Text is among them only where no text
   * belongs: in the place of an id it would be another id. A number is not among them where a
   * number belongs, and neither is true or false where one of the two does: there it would be
   * another type of message, or another answer. An object without keys is not among them where
   * an object belongs, and an empty list is not where a list does: what those lack is absent,
   * not unreadable.
   */
  function unreadableFor(was: unknown): Held[] {
    if (was === undefined || typeof was === 'string') return [...NO_TEXT, EMPTY_STRING];
    const ofTheSameKind = (value: unknown): boolean => {
      if (typeof was !== 'object') return typeof value === typeof was;
      return typeof value === 'object' && value !== null && Array.isArray(was) === Array.isArray(value);
    };
    return [...NO_TEXT.filter(([, value]) => !ofTheSameKind(value)), EMPTY_STRING, TEXT];
  }

  /** Whether a place of an event may be missing: the event without that key is not unreadable. */
  const mayBeMissing = ({ name, data }: Dispatch, path: Path): boolean =>
    !verdicts(convert({ name, data: putAt(data, path, undefined) })).some(isUnreadable);

  /**
   * What an event leads to, each as one line: a message or a click the bridge acts on, with the
   * message, the thread, the addressee and the button it names; a message that is remembered with
   * its author; a channel that is taken for a thread of the machine; a lookup; a role that is
   * taken for the bot's own; a role that is taken for another bot's own, or for one no more.
   */
  function effectsOf(outcomes: readonly Outcome[]): string[] {
    return outcomes.flatMap((outcome): string[] => {
      switch (outcome.kind) {
        case 'message': {
          const { ref, threadTs, subtype, mentions } = outcome.message;
          if (!judged(outcome.message).startsWith('allowed')) return [];
          return [`message ${JSON.stringify([ref, threadTs, subtype, mentions[0]])}`];
        }
        case 'click': {
          const { on, threadTs, actionId, value } = outcome.action;
          if (judged(outcome.action) !== 'allowed') return [];
          return [`click ${JSON.stringify([on, threadTs, actionId, value])}`];
        }
        case 'remember':
          return [`remember ${JSON.stringify([outcome.ref, outcome.userId])}`];
        case 'channel':
          return outcome.standing === 'thread' ? [`thread ${outcome.channelId}`] : [];
        case 'lookup':
          return [`lookup ${outcome.channelId}`];
        case 'bot_role':
          return outcome.roleId === undefined ? [] : [`bot role ${outcome.roleId}`];
        case 'other_bot_role':
          return [`role of another bot ${outcome.roleId}: ${outcome.is}`];
        default:
          return [];
      }
    });
  }

  /** Events of every kind, among them those that are refused, dropped or lead to a lookup as they stand. */
  const DISPATCHES: Readonly<Record<string, Dispatch>> = (() => {
    const own = botPost(b, THREAD, { content: '끝났습니다' });
    const inDm = b.world.owner.dm('run the tests');
    const elsewhere = b.world.owner.post(IDS.otherChannel, 'for the other machine');
    const topCard = card(b, IDS.channel, ['session.stop|ses_1']);
    const message = (data: unknown): Dispatch => ({ name: 'MESSAGE_CREATE', data: data as Json });
    const click = (data: unknown): Dispatch => ({ name: 'INTERACTION_CREATE', data: data as Json });
    return {
      'a typed message at the top': aMessage,
      'a typed message in a thread': aReply,
      'a typed message that mentions the bot': message(
        b.world.owner.post(IDS.channel, `<@${IDS.bot}> status`),
      ),
      'a typed message with a file': message(
        b.world.owner.postFile(THREAD, { name: 'a.txt', data: 'x' }, 'see'),
      ),
      'a reply': message(b.world.owner.reply(own, 'thanks')),
      'a reply at the top to a message of somebody else': message(
        b.world.owner.reply(b.world.stranger.post(IDS.channel, 'what is this?'), 'run the tests'),
      ),
      'a typed message that names this bot': aMention,
      'a typed message that names a role': aRoleMention,
      'a typed message with a token in code': message(
        b.world.owner.post(IDS.channel, `\`<@${IDS.stranger}> @everyone\` what is that?`),
      ),
      'a message of a stranger': message(b.world.stranger.post(THREAD, 'run the tests')),
      'a post of the bot': message(own),
      'a post of another bot': message(b.world.otherBot.post(IDS.channel, 'pong')),
      'a post of a webhook': message(b.world.webhook.post(IDS.channel, 'deployed')),
      'a system message of the owner': message(
        b.world.owner.system(THREAD, MESSAGE_TYPE.CHANNEL_NAME_CHANGE),
      ),
      'a message at the top that mentions a person': message(
        b.world.owner.post(IDS.channel, `<@${IDS.stranger}> hi`),
      ),
      'a message at the top that calls another bot': aCallToAnotherBot,
      'a message in a thread that calls another bot': message(
        b.world.owner.post(THREAD, `<@${IDS.otherBot}> and the linter`),
      ),
      'a reply at the top to a message of another bot': message(
        b.world.owner.reply(b.world.otherBot.post(IDS.channel, 'deployed'), 'run the tests'),
      ),
      'a message that names the role of another bot': message({
        ...b.world.owner.post(THREAD, `<@&${THEIR_ROLE}> look`),
        mention_roles: [THEIR_ROLE],
      }),
      'a direct message': message(inDm),
      'a message in another channel': message(elsewhere),
      'a message in a channel the adapter has not learned about': message({
        ...typedInThread,
        channel_id: UNKNOWN_CHANNEL,
      }),
      'a message in a thread of another channel': message(
        b.world.owner.post(otherThread.id, 'run the tests'),
      ),
      'a message of another server': message({ ...typedAtTop, guild_id: ANOTHER_GUILD }),
      'an edit of a typed message': anEdit,
      'an edit of a post of the bot': {
        name: 'MESSAGE_UPDATE',
        data: b.world.messageJson(
          b.world.editMessage(THREAD, own.id, b.world.bot, { content: '정말 끝났습니다' }),
        ),
      },
      'an update that is no edit': {
        name: 'MESSAGE_UPDATE',
        data: b.world.amend(typedAtTop, { pinned: true }),
      },
      'a deletion of a typed message': aDeletion,
      'a deletion of a message that is not remembered': {
        name: 'MESSAGE_DELETE',
        data: { id: far(41), channel_id: THREAD, guild_id: IDS.guild },
      },
      'a deletion in a direct message': { name: 'MESSAGE_DELETE', data: b.world.owner.remove(inDm) },
      'a deletion of several messages': aBulkDeletion,
      'a click in a thread': aClick,
      'a click at the top': click(b.world.owner.click(topCard, 'session.stop|ses_1')),
      'a click of a stranger': click(b.world.stranger.click(topCard, 'session.stop|ses_1')),
      'a click delivered to another application': click({ ...clicked, application_id: ANOTHER_APPLICATION }),
      'a click on a button that cannot be unpacked': click({
        ...clicked,
        data: { ...clicked.data, custom_id: 'x' },
      }),
      'a choice from a menu': click({
        ...clicked,
        data: { ...clicked.data, component_type: 3, values: ['a'] },
      }),
      'a click in a direct message': click(b.world.owner.click(card(b, IDS.dm, ['a|b']), 'a|b')),
      'a thread below the machine channel': aThread,
      'a thread below another channel': { name: 'THREAD_CREATE', data: otherThread },
      'a thread that was deleted': aThreadDeletion,
      'the threads of the server': {
        name: 'GUILD_CREATE',
        data: { id: IDS.guild, unavailable: false, threads: (aGuild.data.threads as Json[]).slice(0, 2) },
      },
      'a list of threads': aThreadList,
      'a typed message that names the role of the bot': message(
        b.world.owner.post(IDS.channel, `<@&${IDS.botRole}> status`),
      ),
      'the roles of the server': {
        name: 'GUILD_CREATE',
        data: { id: IDS.guild, unavailable: false, roles: aGuild.data.roles },
      },
      'the role of the bot, changed': aRole,
      'a role of nobody, made': aRoleOfNobody,
      'the role of the bot, deleted': aRoleDeletion,
      'the roles of a server that holds the role of another bot': {
        name: 'GUILD_CREATE',
        data: {
          id: IDS.guild,
          unavailable: false,
          roles: [...(aGuild.data.roles as Json[]), theirRole.data.role],
        },
      },
      'the role of another bot, changed': theirRole,
      'the role of another bot, deleted': theirRoleDeletion,
    };
  })();

  describe('every place at once', () => {
    it('never lets a value that cannot be read make an event lead to anything the event does not lead to as it stands', () => {
      const keys = [...new Set(Object.values(DISPATCHES).flatMap(({ data }) => keysIn(data)))];
      const holes: string[] = [];
      let tried = 0;
      let asMissing = 0;
      for (const [name, dispatch] of Object.entries(DISPATCHES)) {
        const reference = effectsOf(convert(dispatch));
        for (const path of placesIn(dispatch.data, keys)) {
          const was = heldAt(dispatch.data, path);
          for (const [what, value] of unreadableFor(was)) {
            // An empty text is no unreadable one: it is a message without words.
            const isEmptyText = value === '' && path.at(-1) === 'content';
            if (isEmptyText || isDeepStrictEqual(was, value)) continue;
            const changed = effectsOf(
              convert({ name: dispatch.name, data: putAt(dispatch.data, path, value) }),
            );
            // In a place that may be missing, null is no value that cannot be read: it makes the
            // event the one without that key, which is another event and leads to what that
            // one leads to. The tables above name each such place.
            if (value === null && mayBeMissing(dispatch, path)) {
              asMissing += 1;
              const without = convert({ name: dispatch.name, data: putAt(dispatch.data, path, undefined) });
              assert.deepEqual(changed, effectsOf(without), `${name}: ${path.join('.')}`);
              continue;
            }
            tried += 1;
            const added = changed.filter((effect) => !reference.includes(effect));
            if (added.length > 0) holes.push(`${name}: ${path.join('.')} holds ${what}: ${added.join(', ')}`);
          }
        }
      }
      assert.deepEqual(holes, []);
      assert.ok(tried > 100_000, `only ${tried} substitutions were tried`);
      assert.ok(asMissing > 1_000, `null stood in only ${asMissing} places that may be missing`);
    });

    it('never throws and never leads to more than the event does as it stands, when reading a place throws', () => {
      const failures: string[] = [];
      let tried = 0;
      for (const [name, dispatch] of Object.entries(DISPATCHES)) {
        const reference = effectsOf(convert(dispatch));
        const own = keysIn(dispatch.data);
        for (const path of placesIn(dispatch.data, own)) {
          const copy = structuredClone(dispatch.data);
          const holder = heldAt(copy, path.slice(0, -1)) as object;
          Object.defineProperty(holder, path[path.length - 1] ?? '', {
            get() {
              throw new Error(`the value of ${String(path.at(-1))} cannot be read`);
            },
          });
          tried += 1;
          try {
            const outcomes = readDispatch(dispatch.name, copy, everything);
            const added = effectsOf(outcomes).filter((effect) => !reference.includes(effect));
            if (added.length > 0) failures.push(`${name}: ${path.join('.')} leads to ${added.join(', ')}`);
            if (outcomes.length === 0) failures.push(`${name}: ${path.join('.')} leads to no outcome at all`);
          } catch {
            failures.push(`${name}: ${path.join('.')} throws`);
          }
        }
      }
      assert.deepEqual(failures, []);
      assert.ok(tried > 1_000, `only ${tried} places were tried`);
    });

    it('never lets a value that cannot be read make this bot act on a message that calls another bot first', () => {
      // At the top the conversion does not hand such a message on, and in a thread the core
      // leaves it alone. It must go on like that whatever becomes unreadable: a mention that is
      // lost would hand the message to this bot.
      const isHandled = (dispatch: Dispatch): boolean => {
        const message = messageIn(convert(dispatch));
        if (message === undefined || !authorize(message, OWNER).ok) return false;
        return routed(message, ownsEvery).kind !== 'ignore';
      };
      const other = IDS.otherBot;
      const post = (channelId: string, text: string): Dispatch => ({
        name: 'MESSAGE_CREATE',
        data: b.world.owner.post(channelId, text),
      });
      /** A message that names the role the adapter knows as another bot's own, as Discord lists it. */
      const toTheirRole = (channelId: string, text: string): Dispatch => ({
        name: 'MESSAGE_CREATE',
        data: { ...b.world.owner.post(channelId, text), mention_roles: [THEIR_ROLE] },
      });
      const theirs = (channelId: string): MessagePayload => b.world.otherBot.post(channelId, 'deployed');
      const addressed: Readonly<Record<string, Dispatch>> = {
        'a message at the top that calls another bot and then this bot': post(
          IDS.channel,
          `<@${other}> and <@${IDS.bot}> status?`,
        ),
        'a message at the top that calls the role of another bot': toTheirRole(
          IDS.channel,
          `<@&${THEIR_ROLE}> <@${IDS.bot}> status?`,
        ),
        'a reply in a thread of the bot that calls another bot': post(
          THREAD,
          `<@${other}> what do you think?`,
        ),
        'a reply in a thread of the bot that calls another bot in the old form': post(
          THREAD,
          `<@!${other}> <@${IDS.bot}> what do you think?`,
        ),
        'a reply in a thread of the bot that calls the role of another bot': toTheirRole(
          THREAD,
          `<@&${THEIR_ROLE}> <@${IDS.bot}> look`,
        ),
        'an answer at the top to a message of another bot, which mentions its author': {
          name: 'MESSAGE_CREATE',
          data: b.world.owner.reply(theirs(IDS.channel), 'run the tests'),
        },
        'an answer at the top to a message of another bot that names this bot in its text': {
          name: 'MESSAGE_CREATE',
          data: b.world.owner.reply(theirs(IDS.channel), `<@${IDS.bot}> run the tests`),
        },
        'an answer in a thread of the bot to a message of another bot': {
          name: 'MESSAGE_CREATE',
          data: b.world.owner.reply(theirs(THREAD), 'and the linter'),
        },
        'a message at the top for which Discord lists another bot, without a token in its text': {
          name: 'MESSAGE_CREATE',
          data: {
            ...b.world.owner.post(IDS.channel, 'run the tests'),
            mentions: [b.world.userJson(b.world.otherBotUser)],
          },
        },
        'a message at the top for which Discord lists the role of another bot, without a token in its text': {
          name: 'MESSAGE_CREATE',
          data: { ...b.world.owner.post(IDS.channel, 'run the tests'), mention_roles: [THEIR_ROLE] },
        },
      };
      /** The mark of a bot on a user a message lists: the one place whose absence says whom a line calls. */
      const isBotMark = (path: Path): boolean =>
        path.length === 3 && path[0] === 'mentions' && path[2] === 'bot';
      const keys = [...new Set(Object.values(addressed).flatMap(({ data }) => keysIn(data)))];
      const handled: string[] = [];
      let tried = 0;
      let unmarked = 0;
      for (const [name, dispatch] of Object.entries(addressed)) {
        assert.equal(isHandled(dispatch), false, `${name} is handled as it stands`);
        for (const path of placesIn(dispatch.data, keys)) {
          const was = heldAt(dispatch.data, path);
          for (const [what, value] of unreadableFor(was)) {
            const isEmptyText = value === '' && path.at(-1) === 'content';
            if (isEmptyText || isDeepStrictEqual(was, value)) continue;
            const changed = isHandled({ name: dispatch.name, data: putAt(dispatch.data, path, value) });
            // Null in the place of the mark is no value that cannot be read: it makes the event
            // the one in which Discord does not mark that user as a bot, which is another event.
            if (value === null && isBotMark(path)) {
              unmarked += 1;
              const without = { name: dispatch.name, data: putAt(dispatch.data, path, undefined) };
              assert.equal(changed, isHandled(without), `${name}: ${path.join('.')}`);
              continue;
            }
            tried += 1;
            if (changed) handled.push(`${name}: ${path.join('.')} holds ${what}`);
          }
        }
      }
      assert.deepEqual(handled, []);
      assert.ok(tried > 5_000, `only ${tried} substitutions were tried`);
      assert.ok(unmarked > 0, 'null stood in the place of no mark of a bot');
    });
  });

  // --------------------------------------------------------------------------- what a reason says

  describe('what is said of an event that is not handed on', () => {
    /** The words a reason can be, and the fields a reason can name. */
    const REASONS: ReadonlySet<string> = new Set([
      'unconfigured',
      'other_event',
      'unreadable',
      'no_guild',
      'other_guild',
      'other_channel',
      'addressed_to_other',
      'not_an_edit',
      'not_a_button',
      'other_application',
      'unknown_button',
      'nothing_listed',
    ]);
    const FIELD = /^[a-z_]+(?:\.[a-z_]+)*$/;

    it('is one of a fixed list of words, and for a field that cannot be read its name: never a text or an id of the event', () => {
      const said = new Set<string>();
      const strange: string[] = [];
      const note = (name: string, outcomes: readonly Outcome[]): void => {
        for (const outcome of outcomes) {
          if (outcome.kind !== 'nothing') continue;
          said.add(outcome.reason);
          const keys = Object.keys(outcome).sort().join(',');
          const shaped =
            keys === 'kind,reason' || (keys === 'field,kind,reason' && outcome.reason === 'unreadable');
          const fieldIsName = outcome.field === undefined || FIELD.test(outcome.field);
          if (!REASONS.has(outcome.reason) || !shaped || !fieldIsName) {
            strange.push(`${name}: ${JSON.stringify(outcome)}`);
          }
        }
      };
      const tables = [
        messageRows,
        editRows,
        deletionRows,
        bulkRows,
        clickRows,
        threadRows,
        threadDeletionRows,
        guildRows,
        threadListRows,
        roleRows,
        roleDeletionRows,
      ];
      for (const { place, values, base } of tables.flat()) {
        for (const [, value] of values) {
          note(base.name, convert({ name: base.name, data: putAt(base.data, pathOf(place), value) }));
        }
      }
      for (const [name, dispatch] of Object.entries(DISPATCHES)) note(name, convert(dispatch));
      note('another event', readDispatch('READY', {}, everything));
      note('an adapter without ids', readDispatch('READY', {}, { ...everything, guildId: '' }));
      note(
        'a deletion of no message',
        convert({ name: 'MESSAGE_DELETE_BULK', data: { ...aBulkDeletion.data, ids: [] } }),
      );
      note(
        'an update that is no edit',
        convert({ name: 'MESSAGE_UPDATE', data: b.world.amend(typedAtTop, { pinned: true }) }),
      );
      assert.deepEqual(strange, []);
      assert.deepEqual([...said].sort(), [...REASONS].sort());
    });

    it('holds nothing of what the event holds, wherever a text is planted in it', () => {
      const PLANTED = 'PLANTED-TEXT-OF-THE-EVENT';
      /** `value` with the planted text in the place of every text that is no id, and behind every key. */
      const planted = (value: unknown): unknown => {
        if (typeof value === 'string') return /^\d+$/.test(value) ? value : PLANTED;
        if (Array.isArray(value)) return value.map(planted);
        if (typeof value !== 'object' || value === null) return value;
        return {
          ...Object.fromEntries(Object.entries(value).map(([key, held]) => [key, planted(held)])),
          [PLANTED]: PLANTED,
        };
      };
      const leaked: string[] = [];
      let seen = 0;
      for (const [name, dispatch] of Object.entries(DISPATCHES)) {
        for (const event of [dispatch.data, planted(dispatch.data)]) {
          for (const path of placesIn(event, [])) {
            for (const value of [undefined, null, PLANTED, [PLANTED], { [PLANTED]: PLANTED }]) {
              const outcomes = readDispatch(dispatch.name, putAt(event, path, value), everything);
              for (const outcome of outcomes) {
                if (outcome.kind !== 'nothing') continue;
                seen += 1;
                if (JSON.stringify(outcome).includes(PLANTED)) leaked.push(`${name}: ${path.join('.')}`);
              }
            }
          }
        }
      }
      assert.deepEqual(leaked, []);
      assert.ok(seen > 5_000, `only ${seen} reasons were looked at`);
    });
  });
});

// ----------------------------------------------------------------------------- events that cannot be converted

describe('events that cannot be converted', () => {
  const b = bench();
  const NAMES = [
    'MESSAGE_CREATE',
    'MESSAGE_UPDATE',
    'MESSAGE_DELETE',
    'MESSAGE_DELETE_BULK',
    'INTERACTION_CREATE',
    'GUILD_CREATE',
    'THREAD_CREATE',
    'THREAD_UPDATE',
    'THREAD_DELETE',
    'THREAD_LIST_SYNC',
  ];

  it('give nothing, and nothing is thrown, for data whose every field throws when it is read', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('unreadable');
        },
        has() {
          throw new Error('unreadable');
        },
        ownKeys() {
          throw new Error('unreadable');
        },
      },
    );
    for (const name of NAMES) {
      assert.deepEqual(
        readDispatch(name, hostile, b.known),
        [{ kind: 'nothing', reason: 'unreadable' }],
        name,
      );
    }
    assert.deepEqual(readChannel(hostile, b.known), { kind: 'nothing', reason: 'unreadable' });
  });

  it('give nothing, and nothing is thrown, when what the adapter knows cannot be read or asked', () => {
    const sent = b.world.owner.post(IDS.otherChannel, 'run the tests');
    const deleted = b.world.owner.remove(b.world.owner.post(IDS.channel, 'x'));
    const fails = (): never => {
      throw new Error('the adapter failed');
    };
    const nothing = [{ kind: 'nothing', reason: 'unreadable' }];
    assert.deepEqual(readDispatch('MESSAGE_CREATE', sent, { ...b.known, standingOf: fails }), nothing);
    assert.deepEqual(readDispatch('MESSAGE_DELETE', deleted, { ...b.known, authorOf: fails }), nothing);
    const untold = new Proxy({} as Known, { get: fails });
    assert.deepEqual(readDispatch('MESSAGE_CREATE', sent, untold), nothing);
    assert.deepEqual(readDispatch('READY', {}, untold), nothing);
    assert.deepEqual(readDispatch('MESSAGE_CREATE', sent, null as never), nothing);
    assert.deepEqual(readChannel({}, undefined as never), { kind: 'nothing', reason: 'unreadable' });
  });

  it('give nothing, and nothing is thrown, when what a field throws cannot even be asked what it is', () => {
    const sent = b.world.owner.post(IDS.otherChannel, 'run the tests');
    const { proxy: gone, revoke } = Proxy.revocable({}, {});
    revoke();
    const silent = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('no answer');
        },
      },
    );
    const nothing = [{ kind: 'nothing', reason: 'unreadable' }];
    for (const thrown of [gone, silent, undefined, null, 'text', 7, Symbol('thrown')]) {
      const fails = (): never => {
        throw thrown;
      };
      const data = new Proxy({}, { get: fails });
      for (const name of NAMES) assert.deepEqual(readDispatch(name, data, b.known), nothing, name);
      assert.deepEqual(readChannel(data, b.known), { kind: 'nothing', reason: 'unreadable' });
      assert.deepEqual(readDispatch('MESSAGE_CREATE', sent, { ...b.known, standingOf: fails }), nothing);
      assert.deepEqual(readDispatch('MESSAGE_CREATE', sent, new Proxy({} as Known, { get: fails })), nothing);
      // One of several that were listed: the others are still taken.
      const threads = new Proxy([{}, {}], {
        get(target, key, receiver) {
          return key === '0' ? fails() : (Reflect.get(target, key, receiver) as unknown);
        },
      });
      assert.deepEqual(verdicts(readDispatch('GUILD_CREATE', { id: IDS.guild, threads }, b.known)), [
        'nothing: unreadable',
        'nothing: unreadable threads.id',
      ]);
    }
  });

  it('give nothing for the one message whose id cannot be read among several that were deleted, and take the others', () => {
    const { thread } = task(b);
    const one = b.world.owner.post(thread, 'one');
    const two = b.world.owner.post(thread, 'two');
    b.take('MESSAGE_CREATE', one);
    b.take('MESSAGE_CREATE', two);
    const ids = new Proxy([one.id, 'x', two.id], {
      get(target, key, receiver) {
        if (key === '1') throw new Error('unreadable');
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const outcomes = readDispatch(
      'MESSAGE_DELETE_BULK',
      { ids, channel_id: thread, guild_id: IDS.guild },
      b.known,
    );
    assert.deepEqual(verdicts(outcomes), [
      'allowed as message_deleted',
      'nothing: unreadable',
      'allowed as message_deleted',
    ]);
  });

  it('take a very long text and very long lists without failing, and list what they mention', {
    timeout: 60_000,
  }, () => {
    const sent = b.world.owner.post(IDS.channel, 'x');
    const long = `<@${IDS.bot}> ${'<@'.repeat(500_000)}${'@everyone <@!1> '.repeat(100_000)}`;
    const listed = { mentions: [{ id: IDS.bot }], mention_everyone: true };
    const message = messageIn(readDispatch('MESSAGE_CREATE', { ...sent, content: long, ...listed }, b.known));
    assert.equal(message?.text.length, long.length);
    assert.deepEqual(message?.mentions, [IDS.bot]);
    // As many users and roles as a text of that length could name, each listed and each named:
    // every user a bot, and every role another bot's own.
    const users = Array.from({ length: 50_000 }, (_, index) => far(1000 + index));
    const roles = Array.from({ length: 50_000 }, (_, index) => far(100_000 + index));
    const content = `<@${IDS.bot}> ${[...users.map((user) => `<@${user}>`), ...roles.map((role) => `<@&${role}>`)].join(' ')}`;
    const crowded = {
      ...sent,
      content,
      mentions: [...users, IDS.bot].map((id) => ({ id, bot: true })),
      mention_roles: roles,
    };
    const theirs = new Set(roles);
    const known: Known = { ...b.known, isOtherBotRole: (roleId) => theirs.has(roleId) };
    const crowd = messageIn(readDispatch('MESSAGE_CREATE', crowded, known));
    assert.deepEqual(crowd?.mentions, [IDS.bot, ...users, NOT_A_USER]);
    // The same crowd of persons and of roles that are no bot's own calls nobody but this bot.
    const persons = { ...crowded, mentions: [...users, IDS.bot].map((id) => ({ id })) };
    assert.deepEqual(messageIn(readDispatch('MESSAGE_CREATE', persons, b.known))?.mentions, [IDS.bot]);
  });

  it('change nothing of what they are handed', () => {
    const { thread } = task(b);
    const events: [name: string, data: Json][] = [
      ['MESSAGE_CREATE', b.world.owner.post(thread, `<@!${IDS.bot}> run the tests`)],
      ['MESSAGE_DELETE_BULK', { ids: [far(1), far(2)], channel_id: thread, guild_id: IDS.guild }],
      ['INTERACTION_CREATE', b.world.owner.click(card(b, thread, ['a|b']), 'a|b')],
      ['GUILD_CREATE', b.world.guildCreateJson()],
    ];
    for (const [name, data] of events) {
      const before = structuredClone(data);
      const frozen = structuredClone(data);
      const freeze = (value: unknown): void => {
        if (typeof value !== 'object' || value === null) return;
        Object.freeze(value);
        for (const inner of Object.values(value)) freeze(inner);
      };
      freeze(frozen);
      assert.deepEqual(
        verdicts(readDispatch(name, frozen, b.known)),
        verdicts(readDispatch(name, data, b.known)),
      );
      assert.deepEqual(data, before);
    }
  });
});
