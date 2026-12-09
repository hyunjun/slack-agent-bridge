/**
 * The numbers and names of Discord's protocol as the stand-in plays them, and its synthetic ids.
 *
 * Every number carries where it comes from: "documented: <page>" names the page of Discord's
 * developer documentation it was read on (the pages are those under /developers/ of the
 * documentation, such as events/gateway or resources/message); "recalled, to be measured" marks what
 * no page says. Nothing here has met Discord: the trial with the real service decides what holds.
 *
 * The stand-in keeps its own copy of these numbers and imports none from src/, so that a client
 * under test and the stand-in are two readings of the same pages and a slip in one shows.
 */

import { createHash } from 'node:crypto';

// ----------------------------------------------------------------------------- identities

/**
 * Synthetic ids of the one server the stand-in models. A Discord id is a decimal number of 17 to 20
 * digits; these hold a long run of zeros, which no real id does, and what the stand-in makes later
 * (messages, threads, interactions, files) counts upwards from `FIRST_MADE_ID`.
 *
 * The application has an id of its own here. recalled, to be measured: on the real service the id
 * of a bot's user and of its application are usually the same number; a client that takes one for
 * the other must not pass against the stand-in.
 */
export const IDS = {
  guild: '100000000000000001',
  /** The bot's own user. */
  bot: '100000000000000002',
  /** The application the bot belongs to. */
  application: '100000000000000003',
  /** The owner of the bridge: the one person it obeys. */
  owner: '100000000000000004',
  /** Another bot in the same server, and its application. */
  otherBot: '100000000000000005',
  otherApplication: '100000000000000006',
  /** A member of the server who is not the owner. */
  stranger: '100000000000000007',
  /** A webhook that posts into the server. */
  webhook: '100000000000000008',
  /** The machine's text channel, and another text channel of the server. */
  channel: '100000000000000009',
  otherChannel: '100000000000000010',
  forum: '100000000000000011',
  /** The direct-message channel between the bot and the owner. */
  dm: '100000000000000012',
  /** A role that can be mentioned. */
  role: '100000000000000013',
  /** The role Discord manages for the bot: it has the name of the bot, and its tags name the bot. */
  botRole: '100000000000000014',
} as const;

/** The first id the stand-in makes itself; every later one is one more. */
export const FIRST_MADE_ID = 100_000_000_000_001_001n;

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/**
 * The three parts of the stand-in's bot token. recalled, to be measured: a bot token is three runs
 * of URL-safe base64 characters joined by dots, and the first is the base64 of the bot's user id
 * (documented only by the example on the page reference, Authentication). The parts are put
 * together at run time, so that no token-shaped text stands in a file; a test that looks for a
 * leaked token looks for the whole and for each part.
 */
export const BOT_TOKEN_PARTS: readonly string[] = [
  base64url(IDS.bot),
  'G0FAKE',
  'not-a-secret_stand-in-token-for-tests0',
];

/** The token the stand-in accepts unless a test hands it another one. Good for nothing else. */
export const BOT_TOKEN = BOT_TOKEN_PARTS.join('.');

/** What a record shows in the place of a token: which token it was, never the token. */
export type TokenKind = 'bot' | 'none' | 'other';

// ----------------------------------------------------------------------------- time and ids

/** documented: reference (Snowflakes): the first second of 2015. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000;

/**
 * The id that carries a time. documented: reference (Snowflakes): bits 63 to 22 are the
 * milliseconds since the first second of 2015, the lowest twelve an increment.
 */
export function snowflakeOf(ms: number, increment = 0): string {
  return String((BigInt(Math.max(0, Math.floor(ms) - DISCORD_EPOCH_MS)) << 22n) | BigInt(increment & 0xfff));
}

/** The time inside an id, in milliseconds since the Unix epoch. documented: reference (Snowflakes). */
export function snowflakeTime(id: string): number {
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

/**
 * A time as Discord writes it. documented: resources/message (Example Message):
 * "2017-07-11T17:27:07.299000+00:00", six digits after the point and the offset written out.
 */
export function discordTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, -1)}000+00:00`;
}

/** The time of a text written by `discordTime`, or by any ISO 8601 form `Date` reads. */
export function timeOfDiscord(text: string): number {
  return Date.parse(text);
}

// ----------------------------------------------------------------------------- the gateway

/** documented: reference (API Versioning): versions 9 and 10 are available; the stand-in plays 10. */
export const API_VERSION = 10;

/**
 * documented: topics/opcodes-and-status-codes (Gateway Opcodes): every row of the table. Those a
 * client sends that the stand-in does not act on (a presence update, a voice state update and the
 * three requests) are taken without an answer: they are no unknown opcode.
 */
export const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  VOICE_STATE_UPDATE: 4,
  RESUME: 6,
  RECONNECT: 7,
  REQUEST_GUILD_MEMBERS: 8,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
  REQUEST_SOUNDBOARD_SOUNDS: 31,
  REQUEST_CHANNEL_INFO: 43,
} as const;

/** documented: topics/opcodes-and-status-codes (Gateway Close Event Codes). */
export const CLOSE = {
  UNKNOWN_ERROR: 4000,
  UNKNOWN_OPCODE: 4001,
  DECODE_ERROR: 4002,
  NOT_AUTHENTICATED: 4003,
  AUTHENTICATION_FAILED: 4004,
  ALREADY_AUTHENTICATED: 4005,
  INVALID_SEQ: 4007,
  RATE_LIMITED: 4008,
  SESSION_TIMED_OUT: 4009,
  INVALID_SHARD: 4010,
  SHARDING_REQUIRED: 4011,
  INVALID_API_VERSION: 4012,
  INVALID_INTENTS: 4013,
  DISALLOWED_INTENTS: 4014,
} as const;

/**
 * documented: topics/opcodes-and-status-codes (Gateway Close Event Codes): the codes whose column
 * "Reconnect" says false. After one of them a person has to repair something.
 */
export const CLOSE_WITHOUT_RECONNECT: ReadonlySet<number> = new Set([
  CLOSE.AUTHENTICATION_FAILED,
  CLOSE.INVALID_SHARD,
  CLOSE.SHARDING_REQUIRED,
  CLOSE.INVALID_API_VERSION,
  CLOSE.INVALID_INTENTS,
  CLOSE.DISALLOWED_INTENTS,
]);

/** documented: events/gateway (List of Intents). */
export const INTENT = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_EXPRESSIONS: 1 << 3,
  GUILD_INTEGRATIONS: 1 << 4,
  GUILD_WEBHOOKS: 1 << 5,
  GUILD_INVITES: 1 << 6,
  GUILD_VOICE_STATES: 1 << 7,
  GUILD_PRESENCES: 1 << 8,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  GUILD_MESSAGE_TYPING: 1 << 11,
  DIRECT_MESSAGES: 1 << 12,
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  DIRECT_MESSAGE_TYPING: 1 << 14,
  MESSAGE_CONTENT: 1 << 15,
  GUILD_SCHEDULED_EVENTS: 1 << 16,
  AUTO_MODERATION_CONFIGURATION: 1 << 20,
  AUTO_MODERATION_EXECUTION: 1 << 21,
  GUILD_MESSAGE_POLLS: 1 << 24,
  DIRECT_MESSAGE_POLLS: 1 << 25,
} as const;

/** Every intent the documentation lists; a bit outside of it is an invalid intent (close 4013). */
export const ALL_INTENTS: number = Object.values(INTENT).reduce((all, bit) => all | bit, 0);

/** documented: events/gateway (Privileged Intents): the three that need a switch in the Developer Portal. */
export const PRIVILEGED_INTENTS: number =
  INTENT.GUILD_MEMBERS | INTENT.GUILD_PRESENCES | INTENT.MESSAGE_CONTENT;

// ----------------------------------------------------------------------------- messages and channels

/** documented: resources/message (Message Flags). */
export const MESSAGE_FLAG = {
  SUPPRESS_EMBEDS: 1 << 2,
  HAS_THREAD: 1 << 5,
  EPHEMERAL: 1 << 6,
  LOADING: 1 << 7,
  SUPPRESS_NOTIFICATIONS: 1 << 12,
  IS_VOICE_MESSAGE: 1 << 13,
  IS_COMPONENTS_V2: 1 << 15,
} as const;

/**
 * documented: resources/message (Message Types).
 * recalled, to be measured: 0 and 19 are all a person types; every other type is a system message.
 */
export const MESSAGE_TYPE = {
  DEFAULT: 0,
  RECIPIENT_ADD: 1,
  RECIPIENT_REMOVE: 2,
  CHANNEL_NAME_CHANGE: 4,
  CHANNEL_PINNED_MESSAGE: 6,
  USER_JOIN: 7,
  THREAD_CREATED: 18,
  REPLY: 19,
  CHAT_INPUT_COMMAND: 20,
  THREAD_STARTER_MESSAGE: 21,
} as const;

/** documented: resources/channel (Channel Types). */
export const CHANNEL_TYPE = {
  GUILD_TEXT: 0,
  DM: 1,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_FORUM: 15,
  GUILD_MEDIA: 16,
} as const;

/** documented: resources/channel (Thread Metadata Object): the durations a thread may be given, in minutes. */
export const AUTO_ARCHIVE_MINUTES: readonly number[] = [60, 1440, 4320, 10080];

/** documented: components/reference (Component Types, Button Styles). */
export const COMPONENT_TYPE = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  USER_SELECT: 5,
  ROLE_SELECT: 6,
  MENTIONABLE_SELECT: 7,
  CHANNEL_SELECT: 8,
  SECTION: 9,
  TEXT_DISPLAY: 10,
  THUMBNAIL: 11,
  MEDIA_GALLERY: 12,
  FILE: 13,
  SEPARATOR: 14,
  CONTAINER: 17,
} as const;
export const BUTTON_STYLE = { PRIMARY: 1, SECONDARY: 2, SUCCESS: 3, DANGER: 4, LINK: 5, PREMIUM: 6 } as const;

/** documented: interactions/receiving-and-responding (Interaction Type, Interaction Callback Type, Interaction Context Types). */
export const INTERACTION_TYPE = { MESSAGE_COMPONENT: 3 } as const;
export const CALLBACK_TYPE = {
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
} as const;
export const INTERACTION_CONTEXT = { GUILD: 0, BOT_DM: 1 } as const;

/**
 * documented: resources/application (Application Flags): every row of the table. Each of the three
 * privileged intents has two flags: one for a bot in 100 or more servers, and one whose name ends
 * in LIMITED for a bot in fewer, which is what the switch of the Developer Portal sets.
 */
export const APPLICATION_FLAG = {
  APPLICATION_AUTO_MODERATION_RULE_CREATE_BADGE: 1 << 6,
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  VERIFICATION_PENDING_GUILD_LIMIT: 1 << 16,
  EMBEDDED: 1 << 17,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
  APPLICATION_COMMAND_BADGE: 1 << 23,
} as const;

// ----------------------------------------------------------------------------- sizes and times

/**
 * Discord's sizes and times, as the stand-in enforces them unless a test sets others.
 *
 * documented: resources/message (Create Message): content up to 2000 characters, a nonce up to 25,
 * up to 10 embeds, a request of at most 25 MiB; topics/opcodes-and-status-codes: at most 10
 * attachments (30015) and 20 reactions (30010) on a message; reference (Uploading Files): 20 MiB a
 * file; components/reference: up to 5 action rows in a message without the components flag and 40
 * components with it, whose Text Displays hold 4000 characters together, up to 5 buttons in a row, a
 * custom_id of 1 to 100 characters, a label of at most 80, at most 25 options in a select;
 * resources/channel: a thread name of 1 to 100 characters;
 * events/gateway: a payload sent to the gateway of at most 4096 bytes, 120 of them in 60 seconds,
 * one Identify (max_concurrency) in 5 seconds, 1000 in 24 hours; interactions/receiving-and-responding:
 * a first answer within 3 seconds; events/gateway (Hello): 45000 is the interval of the example.
 *
 * recalled, to be measured: the interval Discord really sends (about 41 seconds), and for how long
 * a nonce is remembered ("the past few minutes").
 */
export const LIMITS = {
  content: 2000,
  nonce: 25,
  embeds: 10,
  files: 10,
  fileBytes: 20 * 1024 * 1024,
  requestBytes: 25 * 1024 * 1024,
  reactions: 20,
  rows: 5,
  components: 40,
  textDisplay: 4000,
  buttonsPerRow: 5,
  customId: 100,
  buttonLabel: 80,
  selectOptions: 25,
  threadName: 100,
  gatewayPayloadBytes: 4096,
  gatewaySends: 120,
  gatewaySendsWindowMs: 60_000,
  identifyWindowMs: 5000,
  sessionStarts: 1000,
  sessionStartsWindowMs: 24 * 60 * 60 * 1000,
  interactionDeadlineMs: 3000,
  heartbeatIntervalMs: 45_000,
  nonceWindowMs: 5 * 60_000,
} as const;

// ----------------------------------------------------------------------------- refusals of the HTTP API

/**
 * The JSON error codes the stand-in answers with.
 *
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): each code and the text beside it,
 * which is used here as the `message` of the answer.
 * recalled, to be measured: the HTTP status each code comes with (the page lists codes and statuses
 * in two separate tables), and the exact wording of `message` on the wire.
 */
export const JSON_ERRORS = {
  0: { status: 400, message: 'General error' },
  10003: { status: 404, message: 'Unknown channel' },
  10004: { status: 404, message: 'Unknown guild' },
  10007: { status: 404, message: 'Unknown member' },
  10008: { status: 404, message: 'Unknown message' },
  10013: { status: 404, message: 'Unknown user' },
  10014: { status: 400, message: 'Unknown emoji' },
  10062: { status: 404, message: 'Unknown interaction' },
  30010: { status: 403, message: 'Maximum number of reactions reached (20)' },
  30015: { status: 400, message: 'Maximum number of attachments in a message reached (10)' },
  40005: { status: 413, message: 'Request entity too large. Try sending something smaller in size' },
  40058: { status: 400, message: 'Cannot send a message in a forum channel' },
  40060: { status: 400, message: 'Interaction has already been acknowledged' },
  40333: {
    status: 403,
    message: 'Cloudflare is blocking your request. This can often be resolved by setting a proper User Agent',
  },
  50001: { status: 403, message: 'Missing access' },
  50005: { status: 403, message: 'Cannot edit a message authored by another user' },
  50006: { status: 400, message: 'Cannot send an empty message' },
  50007: { status: 403, message: 'Cannot send messages to this user' },
  50008: { status: 400, message: 'Cannot send messages in a non-text channel' },
  50013: { status: 403, message: 'You lack permissions to perform that action' },
  50021: { status: 403, message: 'Cannot execute action on a system message' },
  50024: { status: 400, message: 'Cannot execute action on this channel type' },
  50033: { status: 400, message: 'Invalid Recipient(s)' },
  50035: { status: 400, message: 'Invalid Form Body' },
  50083: {
    status: 400,
    message:
      'Tried to perform an operation on an archived thread, such as editing a message or adding a user to the thread',
  },
  50109: { status: 400, message: 'The request body contains invalid JSON.' },
  160004: { status: 400, message: 'A thread has already been created for this message' },
  160005: { status: 403, message: 'Thread is locked' },
  200001: { status: 400, message: 'Title was blocked by automatic moderation' },
} as const;

export type JsonErrorCode = keyof typeof JSON_ERRORS;

/**
 * An answer of the HTTP API that refuses a request: a status and a JSON body with `code` and
 * `message`. The model throws it; the HTTP side turns it into the answer.
 */
export class DiscordRefusal extends Error {
  readonly status: number;
  readonly code: number;
  /** The whole JSON body of the answer. */
  readonly body: Record<string, unknown>;

  constructor(status: number, code: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DiscordRefusal';
    this.status = status;
    this.code = code;
    this.body = { message, code, ...extra };
  }
}

/** The refusal that carries one of the codes of `JSON_ERRORS`, with the status and the text of that table. */
export function refusal(code: JsonErrorCode): DiscordRefusal {
  const entry = JSON_ERRORS[code];
  return new DiscordRefusal(entry.status, code, entry.message);
}

/**
 * The refusal of a body that does not fit: 400 with code 50035 and an `errors` object that leads to
 * the field. documented: reference (Error Messages): the shape, and the inner codes
 * BASE_TYPE_REQUIRED and BASE_TYPE_CHOICES. recalled, to be measured: every other inner code and
 * every inner message.
 */
export function formRefusal(
  path: readonly (string | number)[],
  code: string,
  message: string,
): DiscordRefusal {
  let errors: unknown = { _errors: [{ code, message }] };
  for (const key of [...path].reverse()) errors = { [String(key)]: errors };
  return new DiscordRefusal(JSON_ERRORS[50035].status, 50035, JSON_ERRORS[50035].message, { errors });
}

// ----------------------------------------------------------------------------- small tools

/** An opaque text of 32 hexadecimal characters that is the same for the same seed. */
export function opaqueId(seed: string): string {
  return createHash('md5').update(seed).digest('hex');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
