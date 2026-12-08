/**
 * Pure conversions from what Discord's gateway sends to what the bridge takes in.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * `readDispatch` is handed one dispatch, its name and its data, and what the adapter knows
 * (`Known`). It answers with a list of outcomes, one for each thing the dispatch is about: an
 * event for the core, a request to the adapter, or nothing with a reason. It never throws, and
 * it changes nothing it is handed. No I/O and no state.
 *
 * # What the bridge acts on
 *
 * One server, one text channel of it (the machine channel) and the threads below that channel.
 * An event of another server, of another channel, of a thread below another channel or of a
 * direct message is not handed on. Where a message, an edit or a deletion stands is asked
 * before anything else of it is read, and where a click stands as soon as it is known for a
 * click on a button: such an event is nothing for where it stands, whatever else it holds. The
 * adapter is told the server, the channel, the bot's own user and the bot's application; while
 * one of the four is no id of Discord (`isDiscordId`), nothing is handed on and nothing is
 * asked for.
 *
 * The machine channel is handed to the core as a direct message: `surface` is `dm` for a
 * message at its top and for a message in a thread below it, and `teamId` is the server. So a
 * message at the top is a new task or a command, and a message in a thread belongs to the task
 * of that thread (`core/router.ts`). A direct message reaches one bot only; a channel does not.
 * So a new message at the top whose first mention is not this bot is meant for somebody else
 * and is not handed on. In a thread the core sees to that itself.
 *
 * A message and a thread are named as `discord-place.ts` names them.
 *
 * # The events
 *
 * | dispatch                       | comes to                                                     |
 * | ------------------------------ | ------------------------------------------------------------ |
 * | MESSAGE_CREATE                 | a new message, and the request to remember who wrote it      |
 * | MESSAGE_UPDATE                 | an edit, when Discord marks the message as edited            |
 * | MESSAGE_DELETE                 | a deletion, when the adapter remembers who wrote the message |
 * | MESSAGE_DELETE_BULK            | the same for each message it lists, each on its own          |
 * | INTERACTION_CREATE             | a click on a button of a message                             |
 * | THREAD_CREATE, THREAD_UPDATE   | where the thread hangs                                       |
 * | THREAD_DELETE                  | the request to forget the thread                             |
 * | GUILD_CREATE, THREAD_LIST_SYNC | where each thread it lists hangs, each on its own            |
 * | any other                      | nothing                                                      |
 *
 * # A message
 *
 * - `userId` is the author. `botId` is there when no person wrote the message: the author is
 *   marked as a bot or is this bot's own user (then it is the author's id), or else the message
 *   names a webhook or an application (then it is that id). Authorization refuses such a
 *   message, this bot's own included.
 * - Only the types 0 (a plain message) and 19 (a reply) are a new message of a person. A
 *   message of any other type carries the subtype `type_` and the number, which authorization
 *   refuses: so the name the owner gives a thread is no prompt.
 * - `text` is the content as it was typed. Nothing is decoded. One thing is rewritten: the old
 *   form of a user mention, `<@!id>`, becomes `<@id>`, the form the core reads.
 * - `mentions` lists whom the message mentions, each once (`mentionsOf`). A mention counts only
 *   when Discord itself lists it: a user when the message's `mentions` hold that user, a role
 *   when its `mention_roles` hold that role, everyone and here when its `mention_everyone` is
 *   true. A role and everyone stand in the list as `NOT_A_USER`: they address somebody else.
 *   The text says only in which order: whom its tokens name, in the order the tokens first
 *   stand in it. A token that Discord does not list is text and addresses nobody: it stood in
 *   code, or names nobody. What Discord lists and no token names is a mention all the same, as
 *   of the author that a reply answers: it stands first when it is somebody else than this bot,
 *   so that an answer to somebody else's message is nobody's task, and last when it is this bot.
 * - `hasFiles` says that the message holds what the bridge does not read: an attachment, a
 *   sticker, or a message that was forwarded. Nothing of a forwarded message is handed on.
 * - `sentAt` is the `timestamp` of a new message, in milliseconds since the epoch. An edit and
 *   a deletion carry none.
 * - An update is an edit only when its `edited_timestamp` is a time. Discord also sends an
 *   update when it adds the preview of a link, when the message is pinned and when a thread is
 *   started from it; such an update is nothing. An edit carries the subtype `message_changed`
 *   and what the message holds now, unless its type is none a person writes: then it keeps the
 *   subtype of its type. An edit at the top is handed on whomever it mentions, so that the
 *   core takes back a message that was changed to address somebody else.
 * - A deletion names no author on Discord. It is handed on, with the subtype `message_deleted`
 *   and without text, only when the adapter remembers who wrote the message: every new message
 *   and every edit that a person wrote comes with the request to remember its author under the
 *   name of the message.
 *
 * Whom a message mentions rests on three fields of it. documented: resources/message (Message
 * Structure): `mentions` are "users specifically mentioned in the message", `mention_roles`
 * "roles specifically mentioned in this message", and `mention_everyone` says "whether this
 * message mentions everyone"; none of the three is optional or nullable. (Allowed Mentions
 * Object): a reply mentions the author it answers when its `replied_user` says so.
 * recalled, to be measured: the three fields hold nothing that stood in code (U2b);
 * `mention_everyone` is true for `@here` as well; the author that a reply mentions stands in
 * `mentions`, and nobody else stands there without a token in the text. No page says in which
 * order `mentions` lists its users. Not known, and no question of the trial asks it: whether a
 * reply of the owner to a message of the owner lists the owner. Where it does, that reply
 * addresses somebody else by the rule above, as every mention of the owner does.
 *
 * # A click
 *
 * An interaction is handed on when it is a click on a button of a message (type 3, component
 * type 2) in the server that was delivered to the application of this bot: `teamId` is the
 * server, `userId` the member who clicked, `appId` the application the interaction says it is
 * for, `on` the message, `actionId` and `value` what the `custom_id` of the button unpacks to
 * (`unpackCustomId`), and `actionTs` the id of the interaction. What answers the interaction
 * stands beside the action: its id once more, and its token. The token is never in the action,
 * and it is behind a function, so that an outcome that is written out, into a log or anywhere
 * else, does not hold it. A menu, a command, a modal and a ping are nothing.
 *
 * A click that was delivered to another application is nothing, for the reason
 * `other_application`: it is not handed on, and nothing of it is there to acknowledge it with.
 * That is asked as soon as it is known where the click stands, before its button, its clicker
 * and its token are read, and before a channel is looked up for it. The core holds the
 * application of a click it is handed against the application of this machine once more
 * (`core/authz.ts`).
 *
 * Who wrote the message a click stands on is not asked: the application says whose click it
 * is. documented: interactions/receiving-and-responding: an interaction is what "your
 * application receives when a user uses an application command or a message component", and
 * `application_id` is the "ID of the application this interaction is for". recalled, to be
 * measured: a click on a button of another application's message is for that application, and
 * Discord sends it to no other.
 *
 * Who clicked is the member of the click, and who wrote a message is its author. documented:
 * the same page (Interaction Structure): `member` is "sent when the interaction is invoked in
 * a guild", and `user` "when invoked in a DM"; events/gateway-events (Message Create): `member`
 * holds "Member properties for this message's author". A `user` beside the member of a click,
 * and a user inside the member of a message, is not read, whoever it names.
 *
 * # Where a channel hangs
 *
 * An event names its channel and not what that channel is. The adapter keeps what it learned
 * of every channel but the machine channel: `thread`, a thread below the machine channel, or
 * `elsewhere`, anything else. The thread events teach it (the outcome `channel`), and so does
 * `readChannel`, which reads the channel a lookup answered with. An event that would be handed
 * on and stands in a channel the adapter has not learned about comes to the request to look
 * that channel up; the adapter then hands the same dispatch in again. An event that would not
 * be handed on anyway asks for nothing.
 *
 * # Reading fails closed
 *
 * documented: reference (Nullable and Optional Resource Fields): a field that may be missing
 * is marked as optional, and one that may hold `null` as nullable; change-log (Channel
 * application_id is Now Nullable, August 5, 2026): an optional field that was not marked as
 * nullable began to arrive as `null`.
 *
 * - A field that may be missing is absent when the data does not hold its key, or holds
 *   `undefined` or `null` there: what Discord leaves out today it may send as `null` tomorrow,
 *   and the bridge must not go deaf for it. These are the fields that are read so: `guild_id`
 *   of a message, an edit, a deletion, a click and a thread; `bot` of an author; `webhook_id`,
 *   `application_id`, `sticker_items` and `message_snapshots` of a message; `edited_timestamp`
 *   of an update, where `null` says that the message was never edited; `channel_id` of an
 *   interaction; `threads` of a server.
 * - A field that must be there cannot be read when it is absent, and `null` is no value of
 *   one: the ids, the type, the author, the content, the attachments, the time of a new
 *   message, and what a message says of whom it mentions (`mentions`, `mention_roles` and
 *   `mention_everyone`).
 * - A field that is there and does not hold what belongs there cannot be read: an id that is
 *   no id of Discord (`isDiscordId`), a text that is no text, a list that is no list. It is
 *   never read as absent, whether it may be missing or not.
 * - An event with a field the conversion reads and cannot read is nothing, with the reason
 *   `unreadable` and the name of the field. So is one whose reading throws, without a name.
 * - A reason is one word of a fixed list (`NothingReason`), and the name of a field is one
 *   this file writes. Neither holds a text or an id of the event.
 *
 * What a message, a click or a channel holds besides is not read at all.
 */

import type { InboundAction, InboundMessage, MessageRef } from '../core/types.ts';
import type { NamedMessage } from './discord-place.ts';
import { isDiscordId, nameMessage } from './discord-place.ts';

// ----------------------------------------------------------------------------- numbers of the protocol

/**
 * documented: resources/message (Message Types).
 * recalled, to be measured: a message a person types is never of another type than these two.
 */
const TYPED: ReadonlySet<number> = new Set([0, 19]);

/** documented: interactions/receiving-and-responding (Interaction Type): MESSAGE_COMPONENT. */
const MESSAGE_COMPONENT = 3;

/** documented: components/reference (Component Types): a button. */
const BUTTON = 2;

/** documented: resources/channel (Channel Types): ANNOUNCEMENT_THREAD, PUBLIC_THREAD, PRIVATE_THREAD. */
const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);

/** documented: components/reference (Button): a `custom_id` has 1 to 100 characters. */
export const CUSTOM_ID_LENGTH = 100;

/**
 * What stands between the action id and the value of a button in its `custom_id`. Neither
 * holds it: the ids of the bridge are letters, digits, dots, dashes and underscores.
 * recalled, to be measured: Discord returns the `custom_id` of a click as it was sent.
 */
const BETWEEN = '|';

/**
 * What stands in `InboundMessage.mentions` for a mention that names no user: a role, everyone
 * or here. It is no id, so it never names the bot of a bridge, and it is not empty, so it
 * counts as somebody.
 */
export const NOT_A_USER = '(not-a-user)';

// ----------------------------------------------------------------------------- what goes in and out

/** What the adapter has learned of a channel that is not the machine channel. */
export type ChannelStanding =
  /** A thread below the machine channel. */
  | 'thread'
  /** Anything else: another channel, a thread below another channel, a direct message. */
  | 'elsewhere';

/** What the adapter knows when it converts a dispatch. */
export type Known = {
  /** The one server the bridge acts in. */
  guildId: string;
  /** The machine channel: the one text channel of this machine. */
  channelId: string;
  /** The bot's own user. */
  botUserId: string;
  /**
   * The application the bot belongs to: a click is handed on only when it was delivered to this
   * one. recalled, to be measured: it is usually the same number as the bot's user, and it is
   * told apart from it all the same.
   */
  applicationId: string;
  /**
   * What the adapter has learned of a channel that is not the machine channel; undefined when
   * it has learned nothing of it yet. Anything else than `thread` and undefined counts as
   * `elsewhere`.
   */
  standingOf(channelId: string): ChannelStanding | undefined;
  /**
   * The author of a message the adapter remembers having handed on, by the name of the
   * message; undefined when it remembers none. What is no id of Discord counts as none.
   */
  authorOf(ref: MessageRef): string | undefined;
};

/** Why nothing comes of an event. A word to count and to log: it holds nothing of the event. */
export type NothingReason =
  /** One of the four ids the adapter was told is no id of Discord. */
  | 'unconfigured'
  /** An event the bridge does not act on. */
  | 'other_event'
  /** A field the conversion reads is missing, holds what does not belong there, or throws when it is read. */
  | 'unreadable'
  /** The event names no server: a direct message, or a message only one person sees. */
  | 'no_guild'
  /** The event is of another server. */
  | 'other_guild'
  /** The event is of another channel, or of a thread below another channel. */
  | 'other_channel'
  /** A new message at the top of the machine channel whose first mention is not this bot. */
  | 'addressed_to_other'
  /** An update that Discord does not mark as an edit. */
  | 'not_an_edit'
  /** A deletion of a message the adapter does not remember having handed on. */
  | 'not_remembered'
  /** An interaction that is no click on a button of a message. */
  | 'not_a_button'
  /** A click that was delivered to another application than the bot's. */
  | 'other_application'
  /** A click on a button whose `custom_id` cannot be unpacked. */
  | 'unknown_button'
  /** A list of messages or of threads that holds none. */
  | 'nothing_listed';

/**
 * What answers an interaction: its id, and its token behind a function. The adapter
 * acknowledges a click with them. The token goes nowhere else: not to the core, not into a log
 * line and not into an error.
 */
export type ClickCredentials = { id: string; token(): string };

/** What comes of one thing a dispatch is about. */
export type Outcome =
  /** A message, an edit or a deletion for the core. */
  | { kind: 'message'; message: InboundMessage }
  /** A click for the core, and beside it what answers its interaction. */
  | { kind: 'click'; action: InboundAction; interaction: ClickCredentials }
  /** Remember that the message with this name was handed on, and who wrote it. */
  | { kind: 'remember'; ref: MessageRef; userId: string }
  /** The channel of the event is not known: look it up (`readChannel`) and hand the dispatch in again. */
  | { kind: 'lookup'; channelId: string }
  /** This is what the channel is from now on: it exists, or it hangs somewhere else than before. */
  | { kind: 'channel'; channelId: string; standing: ChannelStanding }
  /** The thread was deleted: forget what was learned of it. */
  | { kind: 'forget'; channelId: string }
  /** Nothing. `field` is the name of the field that cannot be read, where one cannot. */
  | { kind: 'nothing'; reason: NothingReason; field?: string };

// ----------------------------------------------------------------------------- reading untyped data

/** A JSON object as Discord sent it. Nothing in it is trusted or assumed to be present. */
type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Says inside this file that a field cannot be read. It never leaves the file. */
class Unreadable extends Error {
  readonly field: string;

  constructor(field: string) {
    super('a field cannot be read');
    this.field = field;
  }
}

function cannotRead(field: string): never {
  throw new Unreadable(field);
}

/** Nothing, for a reason. A field without a name, as the data of an event itself is, is not named. */
function nothing(reason: NothingReason, field?: string): Outcome {
  return field === undefined || field === ''
    ? { kind: 'nothing', reason }
    : { kind: 'nothing', reason, field };
}

/**
 * The field an error of this file names, and none for whatever else was thrown. What a field of
 * an event throws need not be an error at all, and asking it what it is can throw once more.
 */
function fieldNamedBy(thrown: unknown): string | undefined {
  try {
    return thrown instanceof Unreadable ? thrown.field : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a conversion comes to, also when it fails: a field that cannot be read is nothing, with
 * its name, and whatever else is thrown is nothing as well.
 */
function guarded(convert: () => Outcome[]): Outcome[] {
  try {
    return convert();
  } catch (thrown) {
    return [nothing('unreadable', fieldNamedBy(thrown))];
  }
}

function objectIn(holder: Json, key: string, field: string): Json {
  const value = holder[key];
  return isRecord(value) ? value : cannotRead(field);
}

/**
 * Whether a field that may be missing holds nothing: the data does not hold its key, or holds
 * `undefined` or `null` there. See "Reading fails closed" at the top of this file.
 */
function isMissing(value: unknown): value is undefined | null {
  return value === undefined || value === null;
}

/** The id in a place where one must stand. */
function idIn(holder: Json, key: string, field: string = key): string {
  const value = holder[key];
  return isDiscordId(value) ? value : cannotRead(field);
}

/** The id in a place that may be missing: undefined when it is. */
function idIfThere(holder: Json, key: string, field: string = key): string | undefined {
  const value = holder[key];
  if (isMissing(value)) return undefined;
  return isDiscordId(value) ? value : cannotRead(field);
}

/** The whole number of at least zero in a place where one must stand. */
function countIn(holder: Json, key: string, field: string = key): number {
  const value = holder[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : cannotRead(field);
}

/** The list in a place where one must stand. */
function listIn(holder: Json, key: string): unknown[] {
  const value = holder[key];
  return Array.isArray(value) ? value : cannotRead(key);
}

/** The list in a place that may be missing: an empty one when it is. */
function listIfThere(holder: Json, key: string): unknown[] {
  const value = holder[key];
  if (isMissing(value)) return [];
  return Array.isArray(value) ? value : cannotRead(key);
}

/**
 * documented: resources/message (Example Message): "2017-07-11T17:27:07.299000+00:00"; reference
 * (ISO8601 Date/Time). A date and a time of day with seconds, up to nine digits of a fraction,
 * and `Z` or an offset in hours and minutes.
 */
const TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * The moment a time of Discord names, in milliseconds since the epoch; undefined for what is
 * no such time. What lies beyond the milliseconds is cut off. A date the calendar does not
 * have, an hour of 24 and a second of 60 name no moment.
 */
function timeOf(value: unknown): number | undefined {
  const match = typeof value === 'string' ? TIME.exec(value) : null;
  if (match === null) return undefined;
  const [, clock = '', fraction = '', sign, hours = '00', minutes = '00'] = match;
  // Read as a time of UTC and written out again: a date the calendar does not have comes back
  // as another one, or as none at all.
  const second = Date.parse(`${clock}Z`);
  const exists = !Number.isNaN(second) && new Date(second).toISOString().startsWith(clock);
  if (!exists || Number(hours) > 23 || Number(minutes) > 59) return undefined;
  const local = second + Number(fraction.slice(0, 3).padEnd(3, '0'));
  const offset = (Number(hours) * 60 + Number(minutes)) * 60_000;
  return sign === '-' ? local + offset : local - offset;
}

// ----------------------------------------------------------------------------- text and mentions

/**
 * The text a person typed, as the core reads it: the content of the message with the old form
 * of a user mention, `<@!id>`, rewritten as `<@id>`. Nothing else is changed.
 *
 * documented: reference (Message Formatting): "User mentions with an exclamation point are
 * deprecated and should be handled like any other user mention."
 * recalled, to be measured: the content of a message is what was typed, with nothing escaped.
 */
export function typedText(content: string): string {
  return content.replace(/<@!([^<>]*)>/g, (whole, inner: string) =>
    isDiscordId(inner) ? `<@${inner}>` : whole,
  );
}

/**
 * Whom Discord lists as mentioned by a message.
 *
 * documented: resources/message (Message Structure): `mentions`, "users specifically mentioned
 * in the message"; `mention_roles`, "roles specifically mentioned in this message";
 * `mention_everyone`, "whether this message mentions everyone". The three are neither optional
 * nor nullable. events/gateway-events (Message Create, Message Update): the event carries them,
 * and each user of `mentions` may hold a partial member beside its own fields.
 */
export type Listed = {
  /** The users, by their ids, in the order Discord lists them. */
  users: readonly string[];
  /** The roles, by their ids. */
  roles: readonly string[];
  /** Whether the message mentions everyone, or everyone who is here. */
  everyone: boolean;
};

/**
 * What can place a mention in a text: the token of a user, in its form of today and in the old
 * one, the token of a role, and the two words that mention everybody.
 *
 * documented: reference (Message Formatting): `<@USER_ID>`, `<@!USER_ID>` and `<@&ROLE_ID>`;
 * resources/message (Allowed Mention Types): "everyone" "Controls @everyone and @here mentions".
 */
const PLACES_A_MENTION = /<@([!&]?)(\d+)>|@everyone|@here/g;

/**
 * Whom a message mentions, each once: `InboundMessage.mentions`, whose first entry says whom
 * the message addresses (`core/router.ts`). The list holds whom Discord lists, and the text
 * says only in which order:
 *
 * 1. First what Discord lists and no token of the text names, when it is somebody else than
 *    this bot: the users in the order Discord lists them, then `NOT_A_USER` for a role or for
 *    everyone. The owner answered a message of somebody else with a reply that mentions its
 *    author.
 * 2. Then whom the tokens of the text name, in the order the tokens first stand in it: a user
 *    for `<@id>` and `<@!id>` when Discord lists that user, and `NOT_A_USER` for `<@&id>` when
 *    Discord lists that role, and for `@everyone` and `@here` when Discord says that the
 *    message mentions everyone.
 * 3. Last this bot, when Discord lists it and no token names it: the owner answered a message
 *    of this bot.
 *
 * A token that Discord does not list is text: it stood in code, or names nobody. So no text
 * puts into the list whom Discord does not list, and none keeps out of it whom Discord lists.
 *
 * documented: resources/message (Allowed Mentions Object): `replied_user` says "whether to
 * mention the author of the message being replied to", and what a message may mention is
 * "validated against your permissions and the presence of said mentions in the message".
 * recalled, to be measured: the three lists hold whom the message notifies and nothing that
 * stood in code (U2b); `mention_everyone` is true for `@here` as well; the author that a reply
 * mentions stands in `mentions`, and nobody else stands there without a token; and no page says
 * in which order `mentions` lists its users, which is why the text gives the order.
 *
 * @param botUserId The user of this bot: the one mention without a token that comes last.
 */
export function mentionsOf(content: string, listed: Listed, botUserId: string): string[] {
  const users = new Set(listed.users);
  const roles = new Set(listed.roles);
  /** Whom the tokens that count name, in the order they first stand in the text. */
  const named = new Set<string>();
  const namedRoles = new Set<string>();
  let namesEveryone = false;
  for (const [, mark, id] of content.matchAll(PLACES_A_MENTION)) {
    if (id === undefined) {
      if (!listed.everyone) continue;
      namesEveryone = true;
      named.add(NOT_A_USER);
    } else if (mark === '&') {
      if (!roles.has(id)) continue;
      namedRoles.add(id);
      named.add(NOT_A_USER);
    } else if (users.has(id)) {
      named.add(id);
    }
  }
  const others = listed.users.filter((user) => user !== botUserId && !named.has(user));
  const unnamedMark =
    (listed.everyone && !namesEveryone) || listed.roles.some((role) => !namedRoles.has(role));
  const first = unnamedMark ? [...others, NOT_A_USER] : others;
  const last = users.has(botUserId) && !named.has(botUserId) ? [botUserId] : [];
  return [...new Set([...first, ...named, ...last])];
}

// ----------------------------------------------------------------------------- the buttons of a card

/**
 * The `custom_id` of a button: its action id, one `|` and its value. It is the reverse of
 * `unpackCustomId`, and stands beside it so that a button is read back exactly as it was
 * written.
 *
 * @returns undefined for what cannot be read back as it was written: an action id or a value
 *   that is no text, holds a `|` or is not well-formed Unicode, an empty action id, and a
 *   `custom_id` of more than `CUSTOM_ID_LENGTH` characters, counted as `String.length` counts.
 */
export function packCustomId(actionId: string, value: string): string | undefined {
  if (typeof actionId !== 'string' || typeof value !== 'string') return undefined;
  const customId = `${actionId}${BETWEEN}${value}`;
  return unpackCustomId(customId) === undefined ? undefined : customId;
}

/**
 * The action id and the value a `custom_id` holds.
 *
 * @returns undefined for what `packCustomId` does not write: what is no text of at most
 *   `CUSTOM_ID_LENGTH` characters in well-formed Unicode, and a text that does not hold exactly
 *   one `|` with an action id in front of it.
 */
export function unpackCustomId(customId: unknown): { actionId: string; value: string } | undefined {
  if (typeof customId !== 'string' || customId.length > CUSTOM_ID_LENGTH || !customId.isWellFormed()) {
    return undefined;
  }
  const [actionId = '', value, ...more] = customId.split(BETWEEN);
  if (actionId === '' || value === undefined || more.length > 0) return undefined;
  return { actionId, value };
}

// ----------------------------------------------------------------------------- where an event stands

/** Whether the adapter was told the four ids the comparisons need. */
function isConfigured(known: Known): boolean {
  return (
    isDiscordId(known.guildId) &&
    isDiscordId(known.channelId) &&
    isDiscordId(known.botUserId) &&
    isDiscordId(known.applicationId)
  );
}

/**
 * Where the message of an event stands: at the top of the machine channel, in a thread below
 * it, or in a channel the adapter has not learned about.
 */
type Stand = {
  guildId: string;
  /** The channel the message stands in when that is not the machine channel: a thread, as far as is known. */
  threadId: string | undefined;
  /** That channel again when the adapter has not learned what it is: it has to be looked up. */
  unknown: string | undefined;
};

/**
 * The server an event names, or why the event is nothing: it names none, or another one.
 *
 * documented: events/gateway-events (Message Create): `guild_id` is the server a message was
 * sent in, and a message only one person sees has none; interactions/receiving-and-responding
 * (Interaction Structure): `guild_id` is the server an interaction was sent from.
 * recalled, to be measured: a direct message has no `guild_id`.
 */
function guildOf(data: Json, known: Known): string | Outcome {
  const guildId = idIfThere(data, 'guild_id');
  if (guildId === undefined) return nothing('no_guild');
  return guildId === known.guildId ? guildId : nothing('other_guild');
}

/**
 * Where a message stands by the channel `holder` names, or why its event is nothing: the
 * channel is neither the machine channel nor a thread below it.
 * documented: topics/threads: a message in a thread names the thread as its channel.
 */
function standIn(guildId: string, holder: Json, field: string, known: Known): Stand | Outcome {
  const channelId = idIn(holder, 'channel_id', field);
  if (channelId === known.channelId) return { guildId, threadId: undefined, unknown: undefined };
  const standing = known.standingOf(channelId);
  if (standing === undefined) return { guildId, threadId: channelId, unknown: channelId };
  return standing === 'thread'
    ? { guildId, threadId: channelId, unknown: undefined }
    : nothing('other_channel');
}

/** Where the message of a message event stands, or why the event is nothing. */
function standOf(data: Json, known: Known): Stand | Outcome {
  const guildId = guildOf(data, known);
  return typeof guildId === 'string' ? standIn(guildId, data, 'channel_id', known) : guildId;
}

function isStand(stand: Stand | Outcome): stand is Stand {
  return !('kind' in stand);
}

/** The name of a message that stands where `stand` says. */
function nameAt(known: Known, stand: Stand, messageId: string): NamedMessage {
  return nameMessage(known.channelId, { messageId, threadId: stand.threadId }) ?? cannotRead('channel_id');
}

// ----------------------------------------------------------------------------- a message

/** Who wrote a message and what it holds, as far as the core is told. */
type Written = {
  messageId: string;
  userId: string;
  botId: string | undefined;
  /** Whether a person typed it: its type is one a person writes. */
  typed: boolean;
  type: number;
  text: string;
  mentions: string[];
  hasFiles: boolean;
};

/**
 * Whether the author of a message is marked as a bot.
 * documented: resources/user (User Structure): `bot` is optional, and true for a user that
 * belongs to an application.
 */
function isMarkedBot(author: Json): boolean {
  const bot = author.bot;
  if (isMissing(bot) || bot === false) return false;
  return bot === true ? true : cannotRead('author.bot');
}

/**
 * Whom Discord lists as mentioned by a message: each of the three fields must be there. A user
 * is read for its id and for nothing else.
 */
function listedIn(message: Json): Listed {
  const mentioned = listIn(message, 'mentions');
  const users = Array.from({ length: mentioned.length }, (_, index) => {
    const user: unknown = mentioned[index];
    return isRecord(user) ? idIn(user, 'id', 'mentions.id') : cannotRead('mentions');
  });
  const mentionedRoles = listIn(message, 'mention_roles');
  const roles = Array.from({ length: mentionedRoles.length }, (_, index) => {
    const role: unknown = mentionedRoles[index];
    return isDiscordId(role) ? role : cannotRead('mention_roles');
  });
  const everyone = message.mention_everyone;
  return typeof everyone === 'boolean' ? { users, roles, everyone } : cannotRead('mention_everyone');
}

/**
 * Who wrote a message and what it holds.
 *
 * documented: resources/message (Message Structure): `author`, `webhook_id` ("if the message is
 * generated by a webhook"), `application_id` ("if the message is an Interaction or
 * application-owned webhook"), `type`, `content`, `attachments`, `sticker_items`,
 * `message_snapshots` (the copy a forwarded message carries; Message Reference Types), and
 * `mentions`, `mention_roles` and `mention_everyone` (`Listed`).
 * recalled, to be measured: a forwarded message has no content of its own.
 */
function writtenIn(message: Json, known: Known): Written {
  const messageId = idIn(message, 'id');
  const type = countIn(message, 'type');
  const author = objectIn(message, 'author', 'author');
  const userId = idIn(author, 'id', 'author.id');
  const marked = isMarkedBot(author);
  const webhookId = idIfThere(message, 'webhook_id');
  const applicationId = idIfThere(message, 'application_id');
  const content = message.content;
  if (typeof content !== 'string') return cannotRead('content');
  const unread =
    listIn(message, 'attachments').length +
    listIfThere(message, 'sticker_items').length +
    listIfThere(message, 'message_snapshots').length;
  return {
    messageId,
    userId,
    botId: marked || userId === known.botUserId ? userId : (webhookId ?? applicationId),
    typed: TYPED.has(type),
    type,
    text: typedText(content),
    mentions: mentionsOf(content, listedIn(message), known.botUserId),
    hasFiles: unread > 0,
  };
}

/** A message, an edit or a deletion as the core takes it, with what every one of them holds. */
function inboundAt(
  stand: Stand,
  named: NamedMessage,
  userId: string,
  holds: Pick<InboundMessage, 'text' | 'mentions' | 'hasFiles'>,
): InboundMessage {
  const message: InboundMessage = {
    kind: 'message',
    ref: named.ref,
    surface: 'dm',
    teamId: stand.guildId,
    userId,
    ...holds,
  };
  if (named.threadTs !== undefined) message.threadTs = named.threadTs;
  return message;
}

/**
 * A message as it is handed on, and the request to remember its author when a person wrote it.
 * @param subtype The subtype of a message a person typed; one nobody typed has that of its type.
 */
function handedOn(
  known: Known,
  stand: Stand,
  written: Written,
  subtype: 'message_changed' | undefined,
  sentAt: number | undefined,
): Outcome[] {
  const named = nameAt(known, stand, written.messageId);
  const { text, mentions, hasFiles } = written;
  const message = inboundAt(stand, named, written.userId, { text, mentions, hasFiles });
  if (written.botId !== undefined) message.botId = written.botId;
  const marks = written.typed ? subtype : `type_${written.type}`;
  if (marks !== undefined) message.subtype = marks;
  if (sentAt !== undefined) message.sentAt = sentAt;
  const outcomes: Outcome[] = [{ kind: 'message', message }];
  if (written.typed && written.botId === undefined) {
    outcomes.push({ kind: 'remember', ref: named.ref, userId: written.userId });
  }
  return outcomes;
}

/**
 * documented: events/gateway-events (Message Create): the message, with `guild_id`; resources/
 * message (Message Structure): `timestamp`, "when this message was sent".
 */
function readNewMessage(data: Json, known: Known): Outcome[] {
  const stand = standOf(data, known);
  if (!isStand(stand)) return [stand];
  const written = writtenIn(data, known);
  const sentAt = timeOf(data.timestamp) ?? cannotRead('timestamp');
  const [first] = written.mentions;
  const atTop = stand.threadId === undefined;
  if (atTop && first !== undefined && first !== known.botUserId) return [nothing('addressed_to_other')];
  if (stand.unknown !== undefined) return [{ kind: 'lookup', channelId: stand.unknown }];
  return handedOn(known, stand, written, undefined, sentAt);
}

/**
 * Whether Discord marks a message as edited.
 *
 * documented: resources/message (Message Structure): `edited_timestamp` is "when this message
 * was edited (or null if never)"; events/gateway-events (Message Update): the message again;
 * resources/channel (Start Thread from Message): starting a thread fires a Message Update.
 * recalled, to be measured: an update that adds the preview of a link, a pin or a thread leaves
 * `edited_timestamp` as it was, and an update may come without the field.
 */
function isEdited(message: Json): boolean {
  const edited = message.edited_timestamp;
  if (isMissing(edited)) return false;
  return timeOf(edited) === undefined ? cannotRead('edited_timestamp') : true;
}

function readUpdate(data: Json, known: Known): Outcome[] {
  const stand = standOf(data, known);
  if (!isStand(stand)) return [stand];
  if (!isEdited(data)) return [nothing('not_an_edit')];
  const written = writtenIn(data, known);
  if (stand.unknown !== undefined) return [{ kind: 'lookup', channelId: stand.unknown }];
  return handedOn(known, stand, written, 'message_changed', undefined);
}

/** The deletion of one message that stands where `stand` says. */
function deletionAt(known: Known, stand: Stand, messageId: string): Outcome {
  const named = nameAt(known, stand, messageId);
  const userId = known.authorOf(named.ref);
  if (!isDiscordId(userId)) return nothing('not_remembered');
  const message = inboundAt(stand, named, userId, { text: '', mentions: [], hasFiles: false });
  message.subtype = 'message_deleted';
  return { kind: 'message', message };
}

/** documented: events/gateway-events (Message Delete): `id`, `channel_id` and `guild_id`, and nothing else. */
function readDeletion(data: Json, known: Known): Outcome[] {
  const stand = standOf(data, known);
  if (!isStand(stand)) return [stand];
  const messageId = idIn(data, 'id');
  if (stand.unknown !== undefined) return [{ kind: 'lookup', channelId: stand.unknown }];
  return [deletionAt(known, stand, messageId)];
}

/** documented: events/gateway-events (Message Delete Bulk): `ids`, `channel_id` and `guild_id`. */
function readDeletions(data: Json, known: Known): Outcome[] {
  const stand = standOf(data, known);
  if (!isStand(stand)) return [stand];
  const ids = listIn(data, 'ids');
  if (ids.length === 0) return [nothing('nothing_listed')];
  if (stand.unknown !== undefined) return [{ kind: 'lookup', channelId: stand.unknown }];
  // Each on its own: an id that cannot be read is nothing, and the others are taken.
  return Array.from({ length: ids.length }, (_, index) =>
    guarded(() => {
      const messageId: unknown = ids[index];
      return [isDiscordId(messageId) ? deletionAt(known, stand, messageId) : cannotRead('ids')];
    }),
  ).flat();
}

// ----------------------------------------------------------------------------- a click

/**
 * documented: interactions/receiving-and-responding (Interaction Structure, Interaction Type,
 * Message Component Data Structure): `id`, `application_id` ("ID of the application this
 * interaction is for"), `type`, `data.custom_id`, `data.component_type`, `guild_id`,
 * `channel_id`, `member` ("sent when the interaction is invoked in a guild", with its `user`),
 * `token`, and `message`, the message the component is attached to.
 *
 * The message says where it stands. The channel the interaction itself names is optional; when
 * it is there, it has to be the channel of the message, or the click does not say where it was
 * made.
 */
function readInteraction(data: Json, known: Known): Outcome[] {
  if (countIn(data, 'type') !== MESSAGE_COMPONENT) return [nothing('not_a_button')];
  const component = objectIn(data, 'data', 'data');
  if (countIn(component, 'component_type', 'data.component_type') !== BUTTON)
    return [nothing('not_a_button')];
  const guildId = guildOf(data, known);
  if (typeof guildId !== 'string') return [guildId];
  const carrier = objectIn(data, 'message', 'message');
  const stand = standIn(guildId, carrier, 'message.channel_id', known);
  if (!isStand(stand)) return [stand];
  const appId = idIn(data, 'application_id');
  if (appId !== known.applicationId) return [nothing('other_application')];
  const sentFrom = idIfThere(data, 'channel_id');
  if (sentFrom !== undefined && sentFrom !== carrier.channel_id) return cannotRead('channel_id');
  const messageId = idIn(carrier, 'id', 'message.id');
  const customId = component.custom_id;
  if (typeof customId !== 'string') return cannotRead('data.custom_id');
  const button = unpackCustomId(customId);
  if (button === undefined) return [nothing('unknown_button')];
  const member = objectIn(data, 'member', 'member');
  const userId = idIn(objectIn(member, 'user', 'member.user'), 'id', 'member.user.id');
  const interactionId = idIn(data, 'id');
  const token = data.token;
  if (typeof token !== 'string' || token === '') return cannotRead('token');
  if (stand.unknown !== undefined) return [{ kind: 'lookup', channelId: stand.unknown }];
  const named = nameAt(known, stand, messageId);
  const action: InboundAction = {
    kind: 'action',
    teamId: stand.guildId,
    userId,
    appId,
    on: named.ref,
    actionId: button.actionId,
    value: button.value,
    actionTs: interactionId,
  };
  if (named.threadTs !== undefined) action.threadTs = named.threadTs;
  return [{ kind: 'click', action, interaction: { id: interactionId, token: () => token } }];
}

// ----------------------------------------------------------------------------- where a channel hangs

/**
 * What a channel is: a thread below the machine channel, or anything else.
 *
 * documented: resources/channel (Channel Structure, Channel Types): `type`, and `parent_id`,
 * which for a thread is the "id of the text channel this thread was created". A channel that is
 * no thread is not asked for its parent, which is its category.
 *
 * @param within The field the channel stands in when it is one of a list, for the name of a
 *   field that cannot be read.
 */
function channelIn(channel: unknown, known: Known, within: string): Outcome {
  if (!isRecord(channel)) return cannotRead(within);
  const field = (key: string): string => (within === '' ? key : `${within}.${key}`);
  const channelId = idIn(channel, 'id', field('id'));
  const isThread = THREAD_TYPES.has(countIn(channel, 'type', field('type')));
  const below = isThread && idIn(channel, 'parent_id', field('parent_id')) === known.channelId;
  return { kind: 'channel', channelId, standing: below ? 'thread' : 'elsewhere' };
}

/**
 * Why a dispatch about a thread is nothing, when it names another server than the one.
 * documented: resources/channel (Channel Structure): `guild_id` "may be missing for some
 * channel objects received over gateway guild dispatches", so a thread that names none is read.
 */
function otherGuild(data: Json, known: Known): Outcome | undefined {
  const guildId = idIfThere(data, 'guild_id');
  return guildId === undefined || guildId === known.guildId ? undefined : nothing('other_guild');
}

/** documented: events/gateway-events (Thread Create, Thread Update): the payload is the thread, a channel. */
function readThread(data: Json, known: Known): Outcome[] {
  return [otherGuild(data, known) ?? channelIn(data, known, '')];
}

/** documented: events/gateway-events (Thread Delete): `id`, `guild_id`, `parent_id` and `type`. */
function readThreadDeletion(data: Json, known: Known): Outcome[] {
  return [otherGuild(data, known) ?? { kind: 'forget', channelId: idIn(data, 'id') }];
}

/** Where each thread of a list hangs, each on its own. */
function threadsIn(threads: readonly unknown[], known: Known): Outcome[] {
  if (threads.length === 0) return [nothing('nothing_listed')];
  // Each on its own: a thread that cannot be read is nothing, and the others are learned.
  return Array.from({ length: threads.length }, (_, index) =>
    guarded(() => [channelIn(threads[index], known, 'threads')]),
  ).flat();
}

/**
 * documented: events/gateway-events (Guild Create): the guild, by its `id`, with `threads`, "all
 * active threads in the guild that current user has permission to view"; a guild that is not
 * available comes as its id alone and lists none.
 */
function readGuild(data: Json, known: Known): Outcome[] {
  if (idIn(data, 'id') !== known.guildId) return [nothing('other_guild')];
  return threadsIn(listIfThere(data, 'threads'), known);
}

/** documented: events/gateway-events (Thread List Sync): `guild_id` and `threads`, the active threads of some channels. */
function readThreadList(data: Json, known: Known): Outcome[] {
  if (idIn(data, 'guild_id') !== known.guildId) return [nothing('other_guild')];
  return threadsIn(listIn(data, 'threads'), known);
}

// ----------------------------------------------------------------------------- public API

/** The events the bridge acts on, by the name of their dispatch. */
const READERS: ReadonlyMap<unknown, (data: Json, known: Known) => Outcome[]> = new Map([
  ['MESSAGE_CREATE', readNewMessage],
  ['MESSAGE_UPDATE', readUpdate],
  ['MESSAGE_DELETE', readDeletion],
  ['MESSAGE_DELETE_BULK', readDeletions],
  ['INTERACTION_CREATE', readInteraction],
  ['THREAD_CREATE', readThread],
  ['THREAD_UPDATE', readThread],
  ['THREAD_DELETE', readThreadDeletion],
  ['GUILD_CREATE', readGuild],
  ['THREAD_LIST_SYNC', readThreadList],
]);

/**
 * What one dispatch of the gateway comes to: the table and the rules at the top of this file.
 *
 * - The list holds at least one outcome, in the order of what the dispatch is about. A new
 *   message or an edit that a person wrote is followed by the request to remember its author.
 * - A request to look a channel up is the only outcome of its dispatch. Once the adapter has
 *   learned what the channel is, the same dispatch comes to what it would have come to at
 *   once; while it has not, the dispatch asks again, so an adapter that could not learn it
 *   drops the dispatch.
 * - Never throws, whatever it is handed, and changes nothing of it.
 *
 * @param name The name of the dispatch (`t`). What is no name of the table is nothing.
 * @param data The data of the dispatch (`d`), as it arrived.
 */
export function readDispatch(name: unknown, data: unknown, known: Known): Outcome[] {
  return guarded(() => {
    if (!isConfigured(known)) return [nothing('unconfigured')];
    const read = READERS.get(name);
    if (read === undefined) return [nothing('other_event')];
    return isRecord(data) ? read(data, known) : [nothing('unreadable')];
  });
}

/**
 * What the channel a lookup answered with is: the outcome `channel`, with `thread` for a thread
 * below the machine channel and `elsewhere` for every other channel, of whatever server; or
 * nothing, when the adapter was not told its ids or the channel cannot be read. Never throws.
 *
 * @param channel The channel as GET /channels/{id} answered with it.
 */
export function readChannel(channel: unknown, known: Known): Outcome {
  const [outcome] = guarded(() => [
    isConfigured(known) ? channelIn(channel, known, '') : nothing('unconfigured'),
  ]);
  return outcome ?? nothing('unreadable');
}
