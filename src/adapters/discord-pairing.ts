/**
 * The pairing of `init --discord`: how one message in the owner's server names the owner of a
 * machine and the machine's channel, and how the bot shows that it can work in that channel.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * Four things stand here:
 *
 * - the permissions the bridge asks for in a server, and the address by which the owner adds
 *   the bot to a server with them (`BRIDGE_PERMISSIONS`, `invitationAddress`);
 * - the judgement of a pairing message (`judgePairingMessage`), a function without I/O. It
 *   decides who drives a machine;
 * - the wait for that message (`pairInChannel`): one session of the gateway, which reads and
 *   never writes;
 * - the proof (`proveChannel`): the three requests the daemon makes in every task, made once
 *   on the pairing message.
 *
 * # The pairing message
 *
 * `init` shows a code of `PAIRING_CODE_DIGITS` decimal digits, and the owner writes it in the
 * text channel that is to be the channel of the machine. The message that pairs is a new
 * message (MESSAGE_CREATE) that
 *
 * - a person wrote: its author is not marked as a bot and is not the bot's own user, the
 *   message names no webhook and no application, and its type is one a person types (0, a plain
 *   message, or 19, a reply). The author has a user name that can be shown;
 * - stands in the server that is expected;
 * - holds exactly the code, without the white space around it;
 * - stands at the top of a text channel of that server, as Discord says of the channel when it
 *   is asked (GET /channels/{id}): the channel has the id the message names, is of the type
 *   GUILD_TEXT, and names that server. That is what the start of the daemon asks of its machine
 *   channel (`discord.ts`, "Starting"): a channel that pairs is one the daemon starts on.
 *
 * Its author is the owner, and its channel the machine channel. Of the table the first row that
 * fits decides:
 *
 * | the event                                                               | verdict           |
 * | ----------------------------------------------------------------------- | ----------------- |
 * | no new message, or a pairing that expects no code, no server or no bot  | `ignored`         |
 * | a message that cannot be read, or whose reading throws                  | `ignored`         |
 * | a message no person wrote                                               | `ignored`         |
 * | a text that is no code: not `PAIRING_CODE_DIGITS` decimal digits        | `ignored`         |
 * | no server (a direct message), and the code                              | `in_dm`           |
 * | no server, and another code                                             | `ignored`         |
 * | another server than the expected one, and the code                      | `in_other_server` |
 * | another server than the expected one, and another code                  | `ignored`         |
 * | the expected server, and another code                                   | `wrong`           |
 * | the code, and its channel was not asked for yet                         | `look_up`         |
 * | the code, in a channel that is that text channel of the server          | `owner`           |
 * | the code, in a channel that is a thread                                 | `in_thread`       |
 * | the code, in any other channel, or one whose answer cannot be read      | `elsewhere`       |
 *
 * So talk in the server is nothing to a pairing, a wrong code is a wrong try wherever it stands
 * in the server, and the code itself pairs in one place and is told apart everywhere else: in
 * another server the bot is in as well, whose messages the session is sent like those of the
 * expected one. Another code in another server is nothing to a pairing: nobody there was shown
 * the code, and whoever writes there is not to end the pairing of a server they are not in.
 * The rules of reading are those of `discord-text.ts` ("Reading fails closed"): a field that
 * may be missing is absent when it is missing or `null`, and a field that holds what does not
 * belong there cannot be read.
 *
 * documented: events/gateway-events (Message Create): `guild_id?` is the "ID of the guild the
 * message was sent in", `member?` holds "Member properties for this message's author";
 * resources/message (Message Structure, Message Types): `author`, `webhook_id?`,
 * `application_id?`, `type`, `content`; resources/user (User Structure): `username`, `bot?`, and
 * `global_name`, "the user's display name, if it is set"; resources/guild (Guild Member
 * Structure): `nick?`, "this user's guild nickname"; resources/channel (Channel Types):
 * GUILD_TEXT is 0, and the three kinds of thread are 10, 11 and 12; events/gateway (List of
 * Intents): the messages of a server come under GUILD_MESSAGES and those of a direct message
 * under DIRECT_MESSAGES.
 * recalled, to be measured: a message a person types is of no other type than 0 and 19; the
 * client of Discord shows the nickname of the server where there is one, else the display name,
 * else the user name.
 *
 * # The wait (`pairInChannel`)
 *
 * One session of the gateway, with the intents of the adapter (`PAIRING_INTENTS`) and no other.
 * Discord sends no direct message to a session with those intents, so a code in a direct
 * message is told apart only where Discord sends one all the same. It sends the messages of
 * every server the bot is in, so the code in another server than the expected one is seen, and
 * the caller hears of it.
 *
 * - The budget comes first. The gateway client asks for the session starts before it opens a
 *   socket, through a function of this file, which makes that request (GET /gateway/bot). With
 *   fewer than `SESSION_STARTS_KEPT` left the pairing ends as `few_starts`, and nothing is
 *   opened: those are the starts the gateway client of the daemon does not spend either
 *   (`discord-gateway-state.ts`, `SESSION_START_PACE`). With that many or more, the pairing
 *   identifies without the wait the daemon would make first for the starts that are left: a
 *   person started it, once.
 * - One session start. Once an Identify has gone out, the client is not given another answer:
 *   asked again for the session starts, which it does before every Identify, the pairing ends
 *   as `connection`. Whether an Identify has gone out is seen where the client sends it: the
 *   pairing opens the sockets of the client itself and reads the opcode a frame begins with,
 *   and nothing else of the frame. A session that is lost is resumed by the client, which costs
 *   no start.
 * - Two Identifies apart. Discord takes one Identify in five seconds and answers the next with
 *   Invalid Session, which would end the pairing with its session start spent. Whatever
 *   identified with this token before, an earlier run of `init` or a daemon that was stopped,
 *   did so before the process of this pairing began. So the client, which identifies on the
 *   answer about the session starts, is not handed that answer before the process has run for
 *   the time it keeps two Identifies of its own apart (`identifySpacingMs` of its times,
 *   `identifyWait`): a run of `init` that follows another at once waits out what is left of
 *   it, and one that began longer ago waits for nothing. The caller says how long its process
 *   has run (`ranForMs`); a pairing that is not told, whose caller names no time or throws
 *   when it is asked, waits the whole of it. The session starts are read before the wait, so
 *   with too few left the pairing ends at once, and the wait ends when the pairing does.
 * - While Discord cannot be reached the client keeps trying; the signal is what ends that.
 * - `listening` is called once, when the gateway has shown the server that is expected
 *   (GUILD_CREATE): from then on a message there is seen. It is not called for a pairing that
 *   ends before that, nor once the signal has fired. What it throws ends the pairing: the
 *   connection is closed and the pairing rejects with that very error, which is the caller's
 *   own. The same holds for `onNote`.
 * - Messages are judged from the moment the pairing has said that it listens, and none before:
 *   nobody has seen the code until then. They are judged one after the other, in the order they
 *   came, each by `judgePairingMessage` with the bot's own user as READY named it. For a message
 *   that holds the code in the server, the channel is asked for (GET /channels/{id}), one
 *   request.
 * - A message that held a code and did not pair is a try: a wrong code, the code in a thread,
 *   in a direct message, in another server or in a channel that is no text channel, and the
 *   code in a channel Discord did not answer for (`unchecked`). Tries are counted by message.
 *   Of all but a wrong code the caller hears through `onNote` when the message is judged, so
 *   that the person can be told where the code belongs while the pairing waits. After
 *   `PAIRING_TRY_LIMIT` tries the pairing ends as `tries`.
 * - A message that repeats the token, wherever in it, makes nobody the owner and is no try:
 *   nothing of such a message is read, so nothing of it can be shown or written.
 * - It resolves with who wrote the pairing message, where, and under which names, once its
 *   connection is closed. It rejects with a `PairingError` that names the reason, never with
 *   what Discord or a client said. Two things are refused before anything is sent: a code that
 *   is no pairing code or a server that is no id (a `TypeError`), and what the two clients
 *   refuse to be made with (an address that would carry the token unencrypted), with their own
 *   error.
 * - Whatever happens, no connection is left open.
 *
 * The session reads and never writes. Over the gateway the pairing sends what keeps a session
 * (Identify, heartbeats, Resume) and nothing else; over HTTP it makes the two GET requests
 * named above and no other. It answers no message, acknowledges no click and adds no reaction:
 * no task can be started through it.
 *
 * documented: events/gateway (Rate Limiting): "Apps also have a limit for concurrent Identify
 * requests allowed per 5 seconds. If you hit this limit, the Gateway will respond with an
 * Invalid Session (opcode 9)".
 * recalled, to be measured: Discord sends the events of a server to a session only once it has
 * sent the server itself (GUILD_CREATE); one session is sent the messages of every server the
 * bot is in, and not those of one server alone.
 *
 * # The proof (`proveChannel`)
 *
 * Three requests, in this order, each made once and the next only when the one before passed:
 * the bot adds the receipt of the bridge to the pairing message (`PROOF_REACTION`), starts a
 * thread on that message as the adapter starts the thread of a task, and posts one line into
 * the thread. The line is sent as the adapter sends Markdown (`createBody` of
 * `discord-body.ts`): nothing in it notifies anybody, and no preview is drawn. A line that
 * cannot be sent so fails the proof before the first request. What a person typed, the caller
 * writes into the line with `inertText`: the recipe of Discord's chat profile for text that
 * does nothing in a message.
 *
 * A step that fails says which step it was and what kind of failure: a missing permission, with
 * the permissions the step needs (`PROOF_NEEDS`, or the one to see the channel where Discord
 * answers that the bot has no access); Discord out of reach; a refused token; or any other
 * refusal. The status and the JSON error code of the answer go with it as numbers, and nothing
 * Discord wrote.
 *
 * documented: resources/message (Create Reaction): the request needs READ_MESSAGE_HISTORY, and
 * ADD_REACTIONS "if nobody else has reacted to the message using this emoji"; topics/permissions
 * (Bitwise Permission Flags): CREATE_PUBLIC_THREADS "Allows for creating public and
 * announcement threads"; topics/threads (Permissions): "users must have
 * `SEND_MESSAGES_IN_THREADS` to talk in a thread"; resources/channel (Start Thread from
 * Message): the thread has the id of the message.
 * recalled, to be measured: a missing permission is answered with 403 and the code 50013, and a
 * channel the bot may not view with 403 and 50001.
 *
 * # The token
 *
 * The token is handed in as a text, held for the one pairing or proof, and handed to the two
 * clients as a function. It is in no error, in no verdict and in nothing that is handed back,
 * and nothing is written anywhere: the clients are handed a logger that says nothing.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { discordProfile } from '../core/profile-discord.ts';
import type { Logger } from '../ports.ts';
import { DISCORD_INTENTS } from './discord.ts';
import { createBody, reactionCharacter } from './discord-body.ts';
import { refusalOf } from './discord-check.ts';
import type {
  GatewayBotAnswer,
  GatewayDispatch,
  GatewayEndReason,
  GatewayTiming,
} from './discord-gateway.ts';
import { createDiscordGateway, GatewayEndedError } from './discord-gateway.ts';
import { DEFAULT_TIMING, OP, SESSION_START_PACE } from './discord-gateway-state.ts';
import { isDiscordId } from './discord-place.ts';
import type { RestFailure } from './discord-rest.ts';
import { chatErrorCodeOf, createDiscordRest } from './discord-rest.ts';
import type { OpenSocket } from './discord-socket.ts';
import { openSocket } from './discord-socket.ts';

// ----------------------------------------------------------------------------- permissions

/**
 * The permissions the bridge asks for, each by its bit.
 * documented: topics/permissions (Bitwise Permission Flags): every value as the page writes it.
 */
export const PERMISSION = {
  /** `0x0000000000000400`: "Allows guild members to view a channel, which includes reading messages in text channels". */
  VIEW_CHANNEL: 1n << 10n,
  /** `0x0000000000000800`: "Allows for sending messages in a channel". */
  SEND_MESSAGES: 1n << 11n,
  /** `0x0000004000000000`: "Allows for sending messages in threads". */
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  /** `0x0000000800000000`: "Allows for creating public and announcement threads". */
  CREATE_PUBLIC_THREADS: 1n << 35n,
  /** `0x0000000000000040`: "Allows for adding new reactions to messages". */
  ADD_REACTIONS: 1n << 6n,
  /** `0x0000000000008000`: "Allows for uploading images and files". */
  ATTACH_FILES: 1n << 15n,
  /** `0x0000000000010000`: "Allows for reading of message history". */
  READ_MESSAGE_HISTORY: 1n << 16n,
} as const;

/** One of the permissions the bridge asks for, by the name the documentation gives it. */
export type PermissionName = keyof typeof PERMISSION;

/**
 * The name under which the client of Discord shows each of them, in English.
 * recalled, to be measured: the names, and that the page that adds a bot to a server lists
 * them so.
 */
export const PERMISSION_SHOWN: Readonly<Record<PermissionName, string>> = {
  VIEW_CHANNEL: 'View Channels',
  SEND_MESSAGES: 'Send Messages',
  SEND_MESSAGES_IN_THREADS: 'Send Messages in Threads',
  CREATE_PUBLIC_THREADS: 'Create Public Threads',
  ADD_REACTIONS: 'Add Reactions',
  ATTACH_FILES: 'Attach Files',
  READ_MESSAGE_HISTORY: 'Read Message History',
};

/**
 * The seven permissions of the bridge: what the bot is invited with, and nothing beyond it. The
 * bot sees the machine channel, posts there and in the threads below it, starts the thread of a
 * task, marks a message it took, shares a long answer as a file, and may add a reaction at all:
 * that request needs the history of the channel.
 */
export const BRIDGE_PERMISSIONS: readonly PermissionName[] = Object.freeze([
  'VIEW_CHANNEL',
  'SEND_MESSAGES',
  'SEND_MESSAGES_IN_THREADS',
  'CREATE_PUBLIC_THREADS',
  'ADD_REACTIONS',
  'ATTACH_FILES',
  'READ_MESSAGE_HISTORY',
] as const);

/**
 * The number that stands for a set of permissions, written out in decimal: their bits, each
 * once. documented: topics/permissions: permissions are "serialized into strings".
 */
export function permissionNumber(names: readonly PermissionName[]): string {
  return String(names.reduce((all, name) => all | PERMISSION[name], 0n));
}

/** The number of the seven permissions of the bridge, as the invitation address carries it. */
export const BRIDGE_PERMISSION_NUMBER: string = permissionNumber(BRIDGE_PERMISSIONS);

/**
 * The address that adds the bot of an application to a server, with the permissions of the
 * bridge. The owner opens it in a browser and chooses the server.
 *
 * documented: topics/oauth2 (Bot Authorization Flow): `https://discord.com/oauth2/authorize`
 * with `client_id`, `scope=bot` and `permissions`, "an integer corresponding to the permission
 * calculations for the bot"; the address has no `response_type` and no `redirect_uri`, "because
 * there is no need to retrieve the user's access token". (Advanced Bot Authorization): "consider
 * requiring the Oauth2 code grant in your bot's settings. Enabling it requires anyone adding
 * your bot to a server to go through a full OAuth2 authorization code grant flow". So this
 * address, which is no such flow, adds no bot of an application with that switch on
 * (`requiresCodeGrant` of `askApplication` in `discord-check.ts`), and `init` shows it for no
 * such application.
 * recalled, to be measured: the Bot page of the Developer Portal names that switch Requires
 * OAuth2 Code Grant; what the page behind this address says of such a bot.
 *
 * @returns undefined for what is no id of Discord: nothing else is written into an address.
 */
export function invitationAddress(applicationId: string): string | undefined {
  if (!isDiscordId(applicationId)) return undefined;
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${BRIDGE_PERMISSION_NUMBER}`;
}

// ----------------------------------------------------------------------------- the code and its judgement

/** How many digits a pairing code has. */
export const PAIRING_CODE_DIGITS = 6;

const PAIRING_CODE = new RegExp(`^[0-9]{${PAIRING_CODE_DIGITS}}$`);

/** Whether a value is a pairing code: a text of exactly `PAIRING_CODE_DIGITS` decimal digits. */
export function isPairingCode(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_CODE.test(value);
}

/** The longest name of an account that is handed on; a longer one is cut and ends in `…`. */
export const NAME_SHOWN = 64;

/** documented: resources/message (Message Types): DEFAULT and REPLY. */
const TYPED: ReadonlySet<unknown> = new Set([0, 19]);

/** documented: resources/channel (Channel Types): GUILD_TEXT, "a text channel within a server". */
const GUILD_TEXT = 0;

/** documented: resources/channel (Channel Types): ANNOUNCEMENT_THREAD, PUBLIC_THREAD, PRIVATE_THREAD. */
const THREAD_TYPES: ReadonlySet<unknown> = new Set([10, 11, 12]);

/** What a pairing expects. */
export type PairingExpected = {
  /** The code `init` showed. */
  code: string;
  /** The server the owner chose for the machine. */
  guildId: string;
  /** The bot's own user, as the gateway named it. */
  botUserId: string;
};

/** What a pairing makes of one event of the gateway. */
export type PairingVerdict =
  /**
   * The pairing message: its author is the owner and its channel the machine channel. `name` is
   * the name Discord shows for the account and `username` its user name, each on one line,
   * without a character a terminal acts on, at most `NAME_SHOWN` characters long and not empty.
   */
  | { is: 'owner'; userId: string; channelId: string; messageId: string; name: string; username: string }
  /** The code, from a person, in the server: ask Discord what its channel is, and judge again with the answer. */
  | { is: 'look_up'; channelId: string; messageId: string }
  /** The code in a thread: it makes nobody the owner, and the person is told. */
  | { is: 'in_thread'; messageId: string }
  /** The code in a direct message: the same. */
  | { is: 'in_dm'; messageId: string }
  /** The code in another server than the expected one: the same. */
  | { is: 'in_other_server'; messageId: string }
  /** The code in a channel of the server that is neither a text channel nor a thread: the same. */
  | { is: 'elsewhere'; messageId: string }
  /** Another code, from a person, in the server: a wrong try. */
  | { is: 'wrong'; messageId: string }
  /** Nothing a pairing listens to. It neither pairs nor counts. */
  | { is: 'ignored' };

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a field that may be missing holds nothing: it is not there, or holds `undefined` or `null`. */
function isMissing(value: unknown): value is undefined | null {
  return value === undefined || value === null;
}

/**
 * A name on one line: a control character, a character nobody sees and a line break give way
 * to one space, and white space at the ends goes. Cut to `NAME_SHOWN` characters between two
 * characters.
 */
function oneLine(text: string): string {
  const line = text
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (line.length <= NAME_SHOWN) return line;
  const kept = line.slice(0, NAME_SHOWN - 1);
  // Never half of a pair: the cut falls between two characters.
  return `${/[\ud800-\udbff]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/** A name in a place that may be missing: the empty text when it is, undefined for what is no text. */
function nameIfThere(value: unknown): string | undefined {
  if (isMissing(value)) return '';
  return typeof value === 'string' ? oneLine(value) : undefined;
}

/** A new message of a person, as far as a pairing reads it. */
type Written = {
  messageId: string;
  channelId: string;
  /** The server the message names; undefined for a message that names none. */
  guildId: string | undefined;
  userId: string;
  text: string;
  name: string;
  username: string;
};

/**
 * What a new message says of itself; undefined for one no person wrote, and for one that
 * cannot be read.
 */
function writtenByAPerson(data: unknown, botUserId: string): Written | undefined {
  if (!isRecord(data)) return undefined;
  const { id, channel_id: channelId, guild_id: guild, author, member, content } = data;
  if (!isDiscordId(id) || !isDiscordId(channelId) || typeof content !== 'string') return undefined;
  if (!isMissing(guild) && !isDiscordId(guild)) return undefined;
  if (!TYPED.has(data.type)) return undefined;
  if (!isMissing(data.webhook_id) || !isMissing(data.application_id)) return undefined;
  if (!isRecord(author) || !isDiscordId(author.id) || author.id === botUserId) return undefined;
  if (!isMissing(author.bot) && author.bot !== false) return undefined;
  const username = typeof author.username === 'string' ? oneLine(author.username) : '';
  const displayed = nameIfThere(author.global_name);
  const nickname = isMissing(member) ? '' : isRecord(member) ? nameIfThere(member.nick) : undefined;
  if (username === '' || displayed === undefined || nickname === undefined) return undefined;
  return {
    messageId: id,
    channelId,
    guildId: isMissing(guild) ? undefined : guild,
    userId: author.id,
    text: content,
    name: nickname || displayed || username,
    username,
  };
}

function judged(dispatch: unknown, expected: unknown, channel: unknown): PairingVerdict {
  const ignored: PairingVerdict = { is: 'ignored' };
  if (!isRecord(dispatch) || dispatch.t !== 'MESSAGE_CREATE' || !isRecord(expected)) return ignored;
  const { code, guildId, botUserId } = expected;
  if (!isPairingCode(code) || !isDiscordId(guildId) || !isDiscordId(botUserId)) return ignored;
  const written = writtenByAPerson(dispatch.d, botUserId);
  if (written === undefined) return ignored;
  const text = written.text.trim();
  if (!isPairingCode(text)) return ignored;
  const { messageId, channelId } = written;
  if (written.guildId === undefined) return text === code ? { is: 'in_dm', messageId } : ignored;
  if (written.guildId !== guildId) return text === code ? { is: 'in_other_server', messageId } : ignored;
  if (text !== code) return { is: 'wrong', messageId };
  if (channel === undefined) return { is: 'look_up', channelId, messageId };
  if (!isRecord(channel) || channel.id !== channelId) return { is: 'elsewhere', messageId };
  if (THREAD_TYPES.has(channel.type)) return { is: 'in_thread', messageId };
  if (channel.type !== GUILD_TEXT || channel.guild_id !== guildId) return { is: 'elsewhere', messageId };
  const { userId, name, username } = written;
  return { is: 'owner', userId, channelId, messageId, name, username };
}

/**
 * Judge one event of the gateway for a pairing, by the table at the top of this file.
 *
 * @param dispatch The event: its name (`t`) and its data (`d`), as they arrived.
 * @param channel What Discord answered for the channel of the message (GET /channels/{id}),
 *   once it was asked: a verdict of `look_up` says to ask, and to judge the same event again
 *   with the answer. With a channel the verdict is never `look_up`.
 *
 * Never throws, whatever it is handed, changes nothing of it, and gives the same verdict for
 * the same event every time.
 */
export function judgePairingMessage(
  dispatch: { t: unknown; d: unknown },
  expected: PairingExpected,
  channel?: unknown,
): PairingVerdict {
  try {
    return judged(dispatch, expected, channel);
  } catch {
    // What a field of an event throws when it is read makes nobody the owner.
    return { is: 'ignored' };
  }
}

// ----------------------------------------------------------------------------- the wait

/** The events the pairing asks for: those of the adapter, and no other. */
export const PAIRING_INTENTS: number = DISCORD_INTENTS;

/** How many messages that held a code and did not pair end the pairing. */
export const PAIRING_TRY_LIMIT = 5;

/**
 * The session starts the pairing does not touch: with fewer left it does not connect. They are
 * the ones the gateway client of the daemon keeps (the last row of `SESSION_START_PACE`).
 */
export const SESSION_STARTS_KEPT: number = SESSION_START_PACE.reduce(
  (fewest, row) => Math.min(fewest, row.atLeast),
  Number.POSITIVE_INFINITY,
);

/**
 * How many session starts the gateway client is told are left at the least, so that it
 * identifies without the wait of its pace: the pairing has refused by then where too few are
 * left, and a person started it, once.
 */
const IDENTIFIES_AT_ONCE: number = SESSION_START_PACE.reduce((most, row) => Math.max(most, row.atLeast), 0);

/**
 * How long the Identify of a pairing still has to wait, in milliseconds: what is left of
 * `apartMs`, the time two Identifies are kept apart, in a process that has run for `ranForMs`.
 * What is no time of at least zero in the place of `ranForMs` is the time of a process that has
 * only just begun, and where two Identifies are kept apart by no time there is nothing to wait
 * for. See "The wait" at the top of this file.
 */
export function identifyWait(apartMs: number, ranForMs: unknown): number {
  if (typeof apartMs !== 'number' || !Number.isFinite(apartMs) || apartMs <= 0) return 0;
  const ranFor = typeof ranForMs === 'number' && ranForMs >= 0 ? ranForMs : 0;
  return Math.max(0, apartMs - ranFor);
}

/** How long one request to Discord may take while pairing, and while proving, unless the caller says otherwise. */
export const PAIRING_REQUEST_TIMEOUT_MS = 10_000;

/** A token shorter than this is not looked for in a message: it would turn up inside ordinary names and ids. */
const SHORTEST_TOKEN_SOUGHT = 8;

/** The longest time a pairing error carries: the limit of session starts resets within a day. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Says nothing: a pairing writes nowhere. */
const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** What the caller hears of a message that held the code and made nobody the owner. */
export type PairingNote =
  /** The code stood in a thread. */
  | 'in_thread'
  /** The code came as a direct message. */
  | 'in_dm'
  /** The code stood in another server the bot is in than the one that is expected. */
  | 'in_other_server'
  /** The code stood in a channel that is neither a text channel nor a thread. */
  | 'elsewhere'
  /** Discord did not say what the channel of the code is. */
  | 'unchecked';

/** Why a pairing ended without an owner. */
export type PairingFailure =
  /** The signal fired. */
  | 'aborted'
  /** `PAIRING_TRY_LIMIT` messages held a code and did not pair. */
  | 'tries'
  /** Fewer than `SESSION_STARTS_KEPT` session starts are left: nothing was opened. */
  | 'few_starts'
  /** Discord refused the token, or there is none that can be sent. */
  | 'token_refused'
  /** Discord does not allow an intent of the pairing: it is not switched on for the application. */
  | 'intents'
  /** Anything else: the gateway client ended, or a second session start would have been needed. */
  | 'connection';

const PAIRING_FAILURES: Readonly<Record<PairingFailure, string>> = {
  aborted: 'the pairing was given up before the code arrived',
  tries: 'the pairing ended after too many messages that held a code and did not pair',
  few_starts: 'the pairing did not connect: too few session starts are left',
  token_refused: 'the pairing could not connect: Discord refused the bot token',
  intents: 'the pairing could not connect: Discord does not allow an intent it asks for',
  connection: 'the pairing could not connect to Discord, or lost its session',
};

/**
 * What `pairInChannel` rejects with. Its message is one of six fixed sentences: it holds no
 * token and no id, and nothing Discord or a client said is attached to it.
 */
export class PairingError extends Error {
  readonly reason: PairingFailure;
  /**
   * After how many milliseconds the limit of session starts resets, as Discord said it, for a
   * pairing that ended as `few_starts`: a whole number, of a day at the most.
   */
  readonly resetAfterMs: number | undefined;

  constructor(reason: PairingFailure, resetAfterMs?: number) {
    super(PAIRING_FAILURES[reason]);
    this.name = 'PairingError';
    this.reason = reason;
    const told = reason === 'few_starts' && typeof resetAfterMs === 'number' && resetAfterMs >= 0;
    this.resetAfterMs =
      told && Number.isFinite(resetAfterMs) ? Math.min(Math.floor(resetAfterMs), DAY_MS) : undefined;
  }
}

/** Who wrote the pairing message, and where. */
export type Paired = {
  /** The author of the pairing message: the owner. */
  userId: string;
  /** The channel the message stands in: the machine channel. */
  channelId: string;
  messageId: string;
  /** The name Discord shows for the account, and its user name: see `PairingVerdict`. */
  name: string;
  username: string;
};

export type PairingOptions = {
  /** The bot token, as Discord issued it. */
  token: string;
  code: string;
  /** The server the pairing message has to stand in. */
  guildId: string;
  signal: AbortSignal;
  /** Called once, when the gateway has shown the server and a message there would be seen. */
  listening: () => void;
  /** Hears of each message that held the code and made nobody the owner, once for the message. */
  onNote?: (note: PairingNote) => void;
  /**
   * How long the process of the caller has run, in milliseconds. A pairing that is not told
   * waits before its Identify as one whose process has only just begun (`identifyWait`).
   */
  ranForMs?: () => number;
  /** The REST base; a test points it at a stand-in on this machine. */
  restBaseUrl?: string;
  /** The address every socket of the gateway goes to, in place of the one Discord hands out. */
  gatewayUrl?: string;
  /** How long one request may take, 10 seconds by default. */
  requestTimeoutMs?: number;
  /** Times of the gateway client other than its defaults. */
  timing?: Partial<GatewayTiming>;
  /** How a socket is opened; `openSocket` of `discord-socket.ts` by default. */
  socket?: OpenSocket;
};

/** How a pairing ends: with an owner, without one, or over what the caller threw. */
type PairingEnd =
  | { paired: Paired }
  | { failure: PairingFailure; resetAfterMs?: number }
  | { thrown: unknown };

/** What the end of the gateway client for good means for a pairing. */
function failureOf(reason: GatewayEndReason): PairingFailure {
  if (reason === 'token_refused' || reason === 'no_token') return 'token_refused';
  return reason === 'intents_not_allowed' ? 'intents' : 'connection';
}

/**
 * The opcode a frame of the gateway client begins with; undefined for a frame that begins
 * otherwise. Nothing else of the frame is read: an Identify holds the token.
 */
function opcodeOf(frame: string): number | undefined {
  const opcode = /^\{"op":(\d{1,3})[,}]/.exec(frame)?.[1];
  return opcode === undefined ? undefined : Number(opcode);
}

/** Whether GUILD_CREATE shows the server: it names it, and does not say that it is unavailable. */
function showsServer(data: unknown, guildId: string): boolean {
  return isRecord(data) && data.id === guildId && data.unavailable !== true;
}

/**
 * Wait for the pairing message of the owner. See "The wait" at the top of this file.
 *
 * @throws PairingError when the pairing ended without an owner; TypeError for a code that is
 *   no pairing code and for a server that is no id of Discord; what `listening` or `onNote`
 *   threw; and what the two clients refuse to be made with.
 */
export async function pairInChannel(options: PairingOptions): Promise<Paired> {
  const { code, guildId, signal } = options;
  if (!isPairingCode(code)) throw new TypeError(`a pairing code is ${PAIRING_CODE_DIGITS} decimal digits`);
  if (!isDiscordId(guildId)) throw new TypeError('the server of a pairing is an id of Discord');
  if (signal.aborted) throw new PairingError('aborted');

  const readToken = (): string => options.token;
  /**
   * Whether what Discord sent of a message repeats the token, in a name or anywhere else. Both
   * are compared as JSON writes them, so that a sign JSON writes otherwise hides nothing.
   */
  const repeatsToken = (data: unknown): boolean => {
    if (typeof options.token !== 'string' || options.token.length < SHORTEST_TOKEN_SOUGHT) return false;
    try {
      return JSON.stringify(data).includes(JSON.stringify(options.token).slice(1, -1));
    } catch {
      // What cannot even be written out is not read either.
      return true;
    }
  };

  // The first call decides. Later ones change nothing: what arrives after the message that
  // paired, or after the pairing was given up, makes nobody the owner.
  let decide: (end: PairingEnd) => void = () => {};
  const decided = new Promise<PairingEnd>((resolve) => {
    decide = resolve;
  });
  /** True once the pairing has ended: nothing is judged, asked for or said after it. */
  let over = false;
  const settle = (end: PairingEnd): void => {
    if (over) return;
    over = true;
    decide(end);
  };
  /** Tells a request of the pairing that its answer is no longer wanted. */
  const givenUp = new AbortController();

  const rest = createDiscordRest({
    token: readToken,
    logger: SILENT,
    ...(options.restBaseUrl === undefined ? {} : { baseUrl: options.restBaseUrl }),
    requestTimeoutMs: options.requestTimeoutMs ?? PAIRING_REQUEST_TIMEOUT_MS,
  });

  /** True once an Identify has gone out: the one session start of the pairing is spent. */
  let identified = false;
  const open = options.socket ?? openSocket;
  const watched: OpenSocket = (address, events) => {
    const socket = open(address, events);
    return {
      send(frame) {
        if (opcodeOf(frame) === OP.IDENTIFY) identified = true;
        socket.send(frame);
      },
      close: (closeCode) => socket.close(closeCode),
      end: () => socket.end(),
    };
  };

  /** The time the gateway client keeps two Identifies of its own apart. */
  const apartMs = options.timing?.identifySpacingMs ?? DEFAULT_TIMING.identifySpacingMs;
  /**
   * Resolves once the process of the caller has run for that time, or when the answer is no
   * longer wanted (`asking` fires): a wait that is given up leaves no timer behind.
   */
  async function apart(asking: AbortSignal): Promise<void> {
    let ranFor: unknown;
    try {
      ranFor = options.ranForMs?.();
    } catch {
      // A caller that cannot say how long its process has run is one that did not say.
      ranFor = undefined;
    }
    const wait = identifyWait(apartMs, ranFor);
    // A wait that was given up ends as one that is over: whoever gave it up takes no answer any more.
    if (wait > 0) await sleep(wait, undefined, { signal: asking }).catch(() => {});
  }

  /** GET /gateway/bot for the gateway client: the budget of the pairing, read before every Identify. */
  async function getGatewayBot(asking: AbortSignal): Promise<GatewayBotAnswer> {
    const none: GatewayBotAnswer = { ok: false, code: 'unavailable' };
    // The client asks before every Identify, and one has gone out: the next would be a second start.
    if (identified) {
      settle({ failure: 'connection' });
      return none;
    }
    const result = await rest.gatewayBot({ signal: asking });
    if (over) return none;
    if (!result.ok) {
      const { failure } = result;
      const { problem } = refusalOf(failure);
      if (problem === 'token_refused' || problem === 'no_token') {
        settle({ failure: 'token_refused' });
        return { ok: false, code: 'unauthorized' };
      }
      // Any other failure is an attempt that failed, which the client makes again.
      return failure.kind === 'rate_limited' && failure.retryAfterMs !== undefined
        ? { ok: false, code: 'rate_limited', retryAfterMs: failure.retryAfterMs }
        : none;
    }
    const { url, session_start_limit: limit } = result.value;
    if (limit.remaining < SESSION_STARTS_KEPT) {
      settle({ failure: 'few_starts', resetAfterMs: limit.reset_after });
      return none;
    }
    // The client identifies on this answer: it is held back for as long as Discord would refuse an Identify.
    await apart(asking);
    return {
      ok: true,
      url,
      sessionStartLimit: {
        remaining: Math.max(limit.remaining, IDENTIFIES_AT_ONCE),
        resetAfterMs: limit.reset_after,
      },
    };
  }

  let listened = false;
  const listen = (): void => {
    // A pairing whose signal has fired is over by then.
    if (listened || over) return;
    listened = true;
    try {
      options.listening();
    } catch (error) {
      settle({ thrown: error });
    }
  };

  /** The messages that held a code and did not pair, each by its id: the same message is one try. */
  const tries = new Set<string>();
  const tried = (messageId: string, note?: PairingNote): void => {
    if (tries.has(messageId)) return;
    tries.add(messageId);
    try {
      if (note !== undefined) options.onNote?.(note);
    } catch (error) {
      settle({ thrown: error });
      return;
    }
    if (tries.size >= PAIRING_TRY_LIMIT) settle({ failure: 'tries' });
  };

  /** Judge one new message, and ask for its channel where the judgement says so. */
  async function take(dispatch: GatewayDispatch, expected: PairingExpected): Promise<void> {
    if (over || repeatsToken(dispatch.d)) return;
    let verdict = judgePairingMessage(dispatch, expected);
    if (verdict.is === 'look_up') {
      const { channelId, messageId } = verdict;
      const found = await rest.channel(channelId, { signal: givenUp.signal });
      if (over) return;
      if (!found.ok) {
        tried(messageId, 'unchecked');
        return;
      }
      verdict = judgePairingMessage(dispatch, expected, found.value);
    }
    switch (verdict.is) {
      case 'owner': {
        const { userId, channelId, messageId, name, username } = verdict;
        settle({ paired: { userId, channelId, messageId, name, username } });
        return;
      }
      case 'in_thread':
      case 'in_dm':
      case 'in_other_server':
      case 'elsewhere':
        tried(verdict.messageId, verdict.is);
        return;
      case 'wrong':
        tried(verdict.messageId);
        return;
      default:
        return;
    }
  }

  /** The bot's own user, once READY has named it. */
  let botUserId: string | undefined;
  /** The messages are judged one after the other, in the order they came. */
  let judging: Promise<void> = Promise.resolve();
  const onDispatch = (dispatch: GatewayDispatch): void => {
    if (dispatch.t === 'READY') {
      const user: unknown = isRecord(dispatch.d) ? dispatch.d.user : undefined;
      const id: unknown = isRecord(user) ? user.id : undefined;
      if (isDiscordId(id)) botUserId = id;
      else settle({ failure: 'connection' });
      return;
    }
    if (dispatch.t === 'GUILD_CREATE') {
      if (showsServer(dispatch.d, guildId)) listen();
      return;
    }
    // Nobody has seen the code before the pairing said that it listens.
    if (dispatch.t !== 'MESSAGE_CREATE' || botUserId === undefined || !listened) return;
    const expected: PairingExpected = { code, guildId, botUserId };
    judging = judging
      .then(() => take(dispatch, expected))
      .catch((error: unknown) => settle({ thrown: error }));
  };

  const gateway = createDiscordGateway({
    token: readToken,
    intents: PAIRING_INTENTS,
    getGatewayBot,
    onDispatch,
    onConnection: (connection) => {
      if (connection.state === 'ended') settle({ failure: failureOf(connection.reason) });
    },
    logger: SILENT,
    socket: watched,
    ...(options.gatewayUrl === undefined ? {} : { gatewayUrl: options.gatewayUrl }),
    ...(options.timing === undefined ? {} : { timing: options.timing }),
  });

  const abort = (): void => settle({ failure: 'aborted' });
  signal.addEventListener('abort', abort, { once: true });
  try {
    gateway.start().then(
      () => {},
      (error: unknown) => {
        settle({ failure: error instanceof GatewayEndedError ? failureOf(error.reason) : 'connection' });
      },
    );
    const end = await decided;
    if ('thrown' in end) throw end.thrown;
    if ('failure' in end) throw new PairingError(end.failure, end.resetAfterMs);
    return end.paired;
  } finally {
    signal.removeEventListener('abort', abort);
    givenUp.abort();
    await gateway.stop().catch(() => {});
    await judging;
  }
}

// ----------------------------------------------------------------------------- the proof

/**
 * Text of one line as a message of Discord shows it without acting on it: what the chat profile
 * of Discord writes for untrusted text (`discordProfile.markdown.inert`).
 */
export function inertText(text: string): string {
  return discordProfile.markdown.inert(text);
}

/** The reaction of the proof, as the bridge names it: the receipt of a message (`RECEIPT_EMOJI` of `core/bridge.ts`). */
export const PROOF_REACTION = 'eyes';

/** The three steps of the proof, in their order. */
export type ProofStep = 'react' | 'thread' | 'post';

/** The permissions each step needs. See "The proof" at the top of this file for where each is written. */
export const PROOF_NEEDS: Readonly<Record<ProofStep, readonly PermissionName[]>> = {
  react: ['READ_MESSAGE_HISTORY', 'ADD_REACTIONS'],
  thread: ['CREATE_PUBLIC_THREADS'],
  post: ['SEND_MESSAGES_IN_THREADS'],
};

/**
 * documented: resources/channel (Start Thread from Message): `auto_archive_duration` "can be set
 * to: 60, 1440, 4320, 10080". The longest of them, as the adapter asks for the thread of a task.
 */
const LONGEST_AUTO_ARCHIVE_MINUTES = 10_080;

/** documented: topics/opcodes-and-status-codes (JSON Error Codes): "Missing access". */
const MISSING_ACCESS = 50_001;

/** The largest JSON error code that is handed on: the codes of Discord have seven digits at the most. */
const LARGEST_CODE = 9_999_999;

export type ProofOptions = {
  /** The bot token, as Discord issued it. */
  token: string;
  /** The channel of the pairing message, and the message. */
  channelId: string;
  messageId: string;
  /** The name of the thread that is started on the message: 1 to 100 characters. */
  threadName: string;
  /** The one line that is posted into the thread, as Markdown of Discord. */
  text: string;
  /** The REST base; a test points it at a stand-in on this machine. */
  restBaseUrl?: string;
  /** How long one request may take, 10 seconds by default. */
  requestTimeoutMs?: number;
};

/** What the proof came to. */
export type Proof =
  | { ok: true }
  | {
      ok: false;
      /** The step that failed. No step after it was made. */
      step: ProofStep;
      /**
       * `permission`: the bot lacks a permission, one of `needs`. `unreachable`: Discord gave no
       * answer that judged the request. `token_refused`: Discord refused the token, or there is
       * none that can be sent. `refused`: any other refusal, and what cannot be sent at all.
       */
      problem: 'permission' | 'unreachable' | 'token_refused' | 'refused';
      /** The permissions the step needs, for a missing permission. */
      needs?: PermissionName[];
      /** The HTTP status and the JSON error code of the answer, where it had them. */
      status?: number;
      code?: number;
    };

/** What a request of the proof that failed comes to. */
function failedAt(step: ProofStep, failure: RestFailure): Proof {
  const refusal = refusalOf(failure);
  const numbers: { status?: number; code?: number } = {};
  if (refusal.status !== undefined) numbers.status = refusal.status;
  if (refusal.code !== undefined && refusal.code <= LARGEST_CODE) numbers.code = refusal.code;
  if (refusal.problem === 'unreachable') return { ok: false, step, problem: 'unreachable', ...numbers };
  if (refusal.problem !== 'refused') return { ok: false, step, problem: 'token_refused' };
  if (chatErrorCodeOf(failure) !== 'unauthorized') return { ok: false, step, problem: 'refused', ...numbers };
  // A bot without access does not see the channel at all: no permission of the step would help.
  const needs: PermissionName[] = refusal.code === MISSING_ACCESS ? ['VIEW_CHANNEL'] : [...PROOF_NEEDS[step]];
  return { ok: false, step, problem: 'permission', needs, ...numbers };
}

/**
 * Show that the bot can work in the channel of the pairing message. See "The proof" at the top
 * of this file.
 *
 * It never rejects for what Discord answers: a failure is a value. It rejects only for a REST
 * base that must not be used, before anything is sent, with the error of the REST client.
 */
export async function proveChannel(options: ProofOptions): Promise<Proof> {
  const { channelId, messageId } = options;
  // Nobody is ever listed to be notified: the body is built for no owner at all.
  const built = createBody({ kind: 'markdown', text: options.text }, '');
  const emoji = reactionCharacter(PROOF_REACTION);
  if (!built.ok || emoji === undefined) return { ok: false, step: 'post', problem: 'refused' };
  const rest = createDiscordRest({
    token: () => options.token,
    logger: SILENT,
    ...(options.restBaseUrl === undefined ? {} : { baseUrl: options.restBaseUrl }),
    requestTimeoutMs: options.requestTimeoutMs ?? PAIRING_REQUEST_TIMEOUT_MS,
  });

  const reacted = await rest.addReaction(channelId, messageId, emoji);
  if (!reacted.ok) return failedAt('react', reacted.failure);

  const started = await rest.startThread(channelId, messageId, {
    name: options.threadName,
    autoArchiveMinutes: LONGEST_AUTO_ARCHIVE_MINUTES,
  });
  if (!started.ok) return failedAt('thread', started.failure);
  // The thread of a message has the id of that message: anything else is no answer to this request.
  if (started.value.id !== messageId || !THREAD_TYPES.has(started.value.type)) {
    return { ok: false, step: 'thread', problem: 'refused' };
  }

  const posted = await rest.createMessage(messageId, built.body);
  if (!posted.ok) return failedAt('post', posted.failure);
  if (posted.value.channel_id !== messageId) return { ok: false, step: 'post', problem: 'refused' };
  return { ok: true };
}
