/**
 * Discord's HTTP API as the bridge uses it, without any I/O: what each call sends, what an answer
 * comes to, and what a failure means to the bridge. `discord-rest.ts` is the shell that makes the
 * one request of a call; whatever can be decided without a connection is decided here, by
 * functions that read no clock, no file and no environment, and keep no state.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * # What a call sends
 *
 * `requests` builds the request of each call; the table of the calls stands there. For all of
 * them:
 *
 * - The address is the REST base followed by a path of fixed words, ids and encoded segments, so
 *   it always lies below the base. An id is 1 to 20 digits. The emoji of a reaction and the token
 *   of a click are percent-encoded; neither is empty, `.` or `..`, nor holds a lone surrogate.
 * - A body is one JSON object and is sent as it was handed over: nothing here looks into a
 *   message. Two things are done to it on the way. A lone surrogate in one of its strings becomes
 *   U+FFFD, the character a UTF-8 encoder writes in its place, so that what leaves is well-formed
 *   Unicode. And a message that only its clicker is to see gets the flag that makes it so.
 * - A file travels beside the JSON of a new message as the one file of a multipart body, and
 *   the JSON names it, unless the caller named the files of the message itself.
 * - What cannot be built is not sent: the call fails as `invalid`, with a fixed sentence that
 *   repeats nothing of what it was handed.
 *
 * # What an answer comes to
 *
 * `readAnswer` judges the status, the body and four headers of an answer. The first row that
 * fits decides:
 *
 * | answer                                               | comes to                          |
 * | ---------------------------------------------------- | --------------------------------- |
 * | 429                                                  | `rate_limited`                    |
 * | a status below 200, from 300 to 399, or above 599    | `unreadable`, `unexpected_status` |
 * | 421                                                  | `unreadable`, `unexpected_status` |
 * | 401 with a body that is no JSON object               | `refused`, with the status alone  |
 * | a body of more than `MAX_ANSWER_BYTES`               | `unreadable`, `too_large`         |
 * | 2xx to a call that is due no body: an empty body     | success                           |
 * | 2xx to a call that is due no body: any other body    | `unreadable`, `wrong_shape`       |
 * | a body that is not JSON written in UTF-8             | `unreadable`, `not_json`          |
 * | 2xx with the JSON the call is due (see `Answers`)    | success, with that JSON           |
 * | 2xx with any other JSON                              | `unreadable`, `wrong_shape`       |
 * | 4xx or 5xx with a JSON object                        | `refused`                         |
 * | 4xx or 5xx with any other JSON                       | `unreadable`, `wrong_shape`       |
 *
 * So a redirect is never followed and never a success, and the page of a proxy is never taken
 * for an answer of the API, whatever its status: an answer of the API that refuses is a JSON
 * object. A 429 is the exception, because whoever sends it asks for the same thing: it is
 * `rate_limited` also without a body that can be read, with the delay of its `Retry-After`. A 421
 * is the other one: it is the answer of a server that does not answer for the address it was
 * asked for (RFC 9110, 15.5.20), so nothing of the API took the request, whatever its body says.
 * A 401 is the third: it is `refused` whatever its body is. A body that is a JSON object says
 * the rest, as it does for any refusal; any other body (more than `MAX_ANSWER_BYTES`, no JSON
 * written in UTF-8, or JSON that is no object) leaves the status alone, and nothing of it is
 * passed on. Whoever sends a 401 says that the token of the request was not taken, and the same
 * request would be answered the same: read as no answer of the API it would be asked again for
 * ever.
 *
 * documented: topics/opcodes-and-status-codes (JSON): an answer that refuses carries `code` and
 * `message` in a JSON body; (HTTP Response Codes): 401, "The `Authorization` header was missing
 * or invalid"; resources/message (Delete Message, Create Reaction) and
 * interactions/receiving-and-responding (Create Interaction Response): the three calls that are
 * due no body are answered with 204.
 * recalled, to be measured: that every refusal of the API is such a JSON object, the 401 for a
 * token it does not know included.
 *
 * What is passed on of an answer that fails: the status, the JSON error code, the message cut to
 * `TEXT_LIMIT` characters on one line, for a body that was refused field by field the place and
 * the code of its first error, and for a 429 the delay, the scope and the bucket. Every secret
 * the caller names is replaced in those texts before they are cut.
 *
 * # What a failure means to the bridge
 *
 * `chatErrorCodeOf` maps a failure to one of the five codes of `ports.ts`:
 *
 * | failure                   | means                                       |
 * | ------------------------- | ------------------------------------------- |
 * | `invalid`                 | `rejected`                                  |
 * | `no_token`                | `unauthorized`                              |
 * | `no_answer`, `unreadable` | `unavailable`                               |
 * | `rate_limited`            | `rate_limited`                              |
 * | `refused`                 | what its status and its code say, see below |
 *
 * Of an answer that refuses, the first row that fits decides:
 *
 * | answer that refuses                        | means                             |
 * | ------------------------------------------ | --------------------------------- |
 * | 429                                        | `rate_limited`                    |
 * | a code that `DISCORD_ERROR_CODES` lists    | what the table says               |
 * | 401                                        | `unauthorized`                    |
 * | 5xx                                        | `unavailable`                     |
 * | any other code than 0                      | `rejected`                        |
 * | 403                                        | `unauthorized`                    |
 * | 408                                        | `unavailable`                     |
 * | any other status                           | `rejected`                        |
 *
 * So the code decides where the table knows it, a refused token and a failure of the server are
 * what their status says whatever unknown code comes with them, and a code the table does not
 * know is `rejected`, as `ports.ts` asks: Discord answered, and nothing says that the same call
 * would pass later. A code of 0 names nothing ("General error"), and the status decides. No
 * status alone means `gone`, which ends a running task: a 404 that names nothing is what a wrong
 * address below the REST base is answered with as well, so only a code that says what is not
 * there is taken for it.
 */

import type { ChatErrorCode } from '../ports.ts';

// ----------------------------------------------------------------------------- sizes and numbers

/** documented: reference (Base URL, API Versioning): `https://discord.com/api/v{version_number}`; version 10 is available. */
export const DEFAULT_REST_BASE = 'https://discord.com/api/v10';

/**
 * What a request says of its sender unless the caller says otherwise. documented: reference (User
 * Agent): `DiscordBot ($url, $versionNumber)`, and a request without a valid one may be blocked.
 * The address is a placeholder that names no person, no machine and no repository.
 * recalled, to be measured: that Discord takes a request whose User-Agent names such an address.
 */
export const DEFAULT_USER_AGENT = 'DiscordBot (https://example.com/slack-agent-bridge, 0.0.0)';

/** How long a call may take when neither the call nor the client names a time. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** The longest time a call may be given. */
export const LONGEST_REQUEST_TIMEOUT_MS = 600_000;

/**
 * The most that is read of one answer. The largest answer the bridge asks for is the list of the
 * servers the bot is in, 200 short objects at most; a mebibyte is far above it and far below what
 * would hurt.
 */
export const MAX_ANSWER_BYTES = 1024 * 1024;

/** The longest text that is passed on of an answer: its message, the place of its first error, its bucket. */
export const TEXT_LIMIT = 200;

/**
 * The status of a server that does not answer for the address it was asked for (RFC 9110,
 * 15.5.20, Misdirected Request). documented: topics/opcodes-and-status-codes (HTTP Response
 * Codes) does not list it: it is no answer of the API. The `fetch` of Node makes a request again
 * that was answered with it, which the shell does not let it do.
 */
export const MISDIRECTED_STATUS = 421;

/**
 * How many answers of the kind Discord counts toward a block of the address the client lets
 * happen in `INVALID_REQUEST_WINDOW_MS` before it stops sending.
 * documented: topics/rate-limits (Invalid Request Limit): an address that gets 10,000 answers of
 * 401, 403 or 429 in 10 minutes is restricted for a time. The ceiling is a tenth of that: machines
 * behind one address share Discord's count, and a client that is refused a thousand times in ten
 * minutes has nothing to gain from the next request.
 */
export const INVALID_REQUEST_CEILING = 1000;
export const INVALID_REQUEST_WINDOW_MS = 600_000;

/**
 * documented: topics/opcodes-and-status-codes (HTTP Response Codes): 401, "The `Authorization`
 * header was missing or invalid".
 */
const UNAUTHORIZED_STATUS = 401;

/** documented: interactions/receiving-and-responding (Interaction Callback Type). */
const CALLBACK_TYPE = {
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
} as const;

/** documented: resources/message (Message Flags): "this message is only visible to the user who invoked the Interaction". */
const EPHEMERAL = 1 << 6;

/** documented: reference (Snowflakes): an id is a number of up to 64 bits, always written as a string. */
const ID = /^[0-9]{1,20}$/;

// ----------------------------------------------------------------------------- what Discord answers

/** A JSON object as Discord sent it. Only the fields a type names were looked at. */
export type DiscordObject = Record<string, unknown>;

/** documented: resources/user (User Object). */
export type DiscordUser = DiscordObject & { id: string };

/**
 * documented: resources/application (Application Object): `flags` and `flags_new` are optional,
 * and hold the switches of the privileged intents (Application Flags). An application is known
 * by its id: what stands in the place of its flags is not judged here, and whoever asks for the
 * flags reads them. An application that shows them in a form nobody reads is an application all
 * the same, where an answer that is none would be asked for again.
 */
export type DiscordApplication = DiscordObject & { id: string };

/** documented: resources/user (Get Current User Guilds): a partial guild. */
export type DiscordGuild = DiscordObject & { id: string };

/** documented: resources/channel (Channel Object). A thread is a channel. */
export type DiscordChannel = DiscordObject & { id: string; type: number };

/** documented: resources/message (Message Object). */
export type DiscordMessage = DiscordObject & { id: string; channel_id: string };

/** documented: events/gateway (Session Start Limit Object). `reset_after` is in milliseconds. */
export type SessionStartLimit = {
  total: number;
  remaining: number;
  reset_after: number;
  max_concurrency: number;
};

/** documented: events/gateway (Get Gateway Bot). */
export type GatewayBot = DiscordObject & { url: string; session_start_limit: SessionStartLimit };

/**
 * What the successful answer to a call holds, by the name a request carries as `due`. Each is the
 * JSON Discord sent, untouched; an answer is one of these only when the fields its type names
 * are there: an `id` is a string of 1 to 20 digits, a number is a whole number of at least zero,
 * the `url` of the gateway is a text that is not empty.
 */
export type Answers = {
  nothing: undefined;
  user: DiscordUser;
  application: DiscordApplication;
  gateway: GatewayBot;
  guilds: DiscordGuild[];
  channel: DiscordChannel;
  message: DiscordMessage;
};

export type Due = keyof Answers;

// ----------------------------------------------------------------------------- requests

/**
 * Every call by name: the method and the path below the REST base, with `:name` in the place of
 * what the caller hands over. A failure carries this name, which is safe to log: it holds no id.
 */
export const ROUTE = {
  currentUser: 'GET /users/@me',
  currentApplication: 'GET /applications/@me',
  gatewayBot: 'GET /gateway/bot',
  guilds: 'GET /users/@me/guilds',
  channel: 'GET /channels/:channel',
  createMessage: 'POST /channels/:channel/messages',
  editMessage: 'PATCH /channels/:channel/messages/:message',
  deleteMessage: 'DELETE /channels/:channel/messages/:message',
  addReaction: 'PUT /channels/:channel/messages/:message/reactions/:emoji/@me',
  startThread: 'POST /channels/:channel/messages/:message/threads',
  modifyThread: 'PATCH /channels/:channel',
  answerInteraction: 'POST /interactions/:interaction/:token/callback',
} as const;

export type RestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * The body of a message as Discord takes it. documented: resources/message (Create Message, Edit
 * Message, Message Reference Structure, Allowed Mentions Object). The fields named here are the
 * ones the bridge sends; a body may hold any other, and all of it is sent as it is.
 */
export type MessageBody = {
  content?: string | null;
  components?: unknown[];
  flags?: number;
  allowed_mentions?: { parse?: string[]; users?: string[]; roles?: string[]; replied_user?: boolean };
  message_reference?: { message_id: string; channel_id?: string; fail_if_not_exists?: boolean };
  nonce?: string | number;
  enforce_nonce?: boolean;
  [field: string]: unknown;
};

/** A file to send beside a new message. */
export type RestFile = {
  /** The name Discord shows it under. */
  name: string;
  /** Text, which is sent as UTF-8, or bytes that are not shared with another thread. */
  data: string | Uint8Array<ArrayBuffer>;
  /** Default: `text/plain; charset=utf-8` for text and `application/octet-stream` for bytes. */
  contentType?: string;
};

/**
 * The answer to a click. documented: interactions/receiving-and-responding (Interaction Callback
 * Type): 6 acknowledges and leaves the message to be changed later, 7 changes the message the
 * button is on, 4 posts a new message, which only the clicker sees when it carries the flag
 * EPHEMERAL.
 */
export type InteractionAnswer =
  | { kind: 'acknowledge' }
  | { kind: 'update'; message: MessageBody }
  | { kind: 'ephemeral'; message: MessageBody };

/** One HTTP request as the shell sends it. */
export type RestRequest<D extends Due = Due> = {
  /** The call by name, as in `ROUTE`. */
  readonly route: string;
  readonly method: RestMethod;
  /** The path below the REST base. It can hold the token of a click: it is never logged. */
  readonly path: string;
  /** Whether the bot's token goes with it. */
  readonly authorized: boolean;
  /** The JSON of the body as text, alone or beside one file. */
  readonly body?: {
    readonly json: string;
    readonly file?: {
      readonly name: string;
      readonly data: string | Uint8Array<ArrayBuffer>;
      readonly contentType: string;
    };
  };
  /** What a successful answer holds. */
  readonly due: D;
  /** A credential the path holds: it is kept out of whatever is passed on of the answer. */
  readonly secret?: string;
};

// ----------------------------------------------------------------------------- failures

/** documented: topics/rate-limits (Header Format): the value of `X-RateLimit-Scope`. */
export type RateLimitScope = 'user' | 'global' | 'shared';

/**
 * Why a call did not succeed. Nothing in a failure repeats what the caller handed over, and no
 * text in it is longer than `TEXT_LIMIT` characters or holds a line break.
 *
 * - `invalid`: nothing was sent, because what the call was handed cannot be a request. `what` is
 *   a fixed sentence.
 * - `no_token`: nothing was sent, because the function that returns the bot token threw, or
 *   returned something that cannot stand in a header.
 * - `no_answer`: there was no answer. `network`: the connection could not be made or broke.
 *   `timeout`: the time of the call was over, before the answer or in the middle of it.
 *   `aborted`: the caller gave the call up, before the request or in the middle of it.
 *   `held_back`: the client itself did not send, because too many of its requests were refused.
 * - `unreadable`: something answered, and it is no answer of Discord's API.
 * - `refused`: Discord answered and refused. `code` is its JSON error code and `message` its
 *   text, when the answer held them. `detail` is there when the body was refused field by field:
 *   the place of the first error and its code, as in `content: BASE_TYPE_MAX_LENGTH`.
 * - `rate_limited`: the answer was 429. `retryAfterMs` is the delay it asked for, a finite number
 *   of at least zero, and is missing when it named none that can be read; `scope` and `bucket` are
 *   what its headers said, and `code` and `message` what its body said.
 */
export type RestFailure = {
  /** The call that failed, as in `ROUTE`. */
  route: string;
} & (
  | { kind: 'invalid'; what: string }
  | { kind: 'no_token' }
  | { kind: 'no_answer'; why: 'network' | 'timeout' | 'aborted' | 'held_back' }
  | {
      kind: 'unreadable';
      status: number;
      why: 'unexpected_status' | 'too_large' | 'not_json' | 'wrong_shape';
    }
  | { kind: 'refused'; status: number; code?: number; message?: string; detail?: string }
  | {
      kind: 'rate_limited';
      retryAfterMs?: number;
      scope?: RateLimitScope;
      bucket?: string;
      code?: number;
      message?: string;
    }
);

/** What a call comes to. A call never throws and never rejects: a failure is a value. */
export type RestResult<T> = { ok: true; value: T } | { ok: false; failure: RestFailure };

/** A request, or why there is none. */
export type Built<D extends Due> =
  | { ok: true; request: RestRequest<D> }
  | { ok: false; failure: RestFailure };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ----------------------------------------------------------------------------- the address

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * What is wrong with an address as the REST base, or undefined when it can be one: an address
 * with `https`, or with `http` on a loopback host, so that the token never leaves the machine
 * unencrypted, and without a user name, a password, a query or a fragment. The sentence does not
 * repeat the address, which may hold a credential.
 */
export function restBaseProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'the REST base is not an address';
  }
  if (url.username !== '' || url.password !== '') {
    return 'the REST base must not hold a user name or a password';
  }
  if (url.search !== '' || url.hash !== '') return 'the REST base must not hold a query or a fragment';
  const encrypted = url.protocol === 'https:';
  const local = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!encrypted && !local) {
    return 'the REST base must use https; plain http is accepted for a loopback host only';
  }
  return undefined;
}

/**
 * The REST base to use: `value`, or Discord's own when there is none, without a slash at its
 * end. Throws for an address `restBaseProblem` objects to, before anything is sent anywhere.
 */
export function resolveRestBase(value?: string): string {
  const base = value ?? DEFAULT_REST_BASE;
  const problem = restBaseProblem(base);
  if (problem !== undefined) throw new Error(problem);
  const url = new URL(base);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** documented: reference (User Agent): the form, and "Clients may append more information and metadata to the end of this string". */
const USER_AGENT = /^DiscordBot \([\x21-\x7e]+, [\x21-\x7e]+\)[\x20-\x7e]*$/;

/** The User-Agent to send: `value`, or `DEFAULT_USER_AGENT`. Throws for one that is not of Discord's form. */
export function resolveUserAgent(value?: string): string {
  const userAgent = value ?? DEFAULT_USER_AGENT;
  if (typeof userAgent !== 'string' || !USER_AGENT.test(userAgent)) {
    throw new Error('the User-Agent must have the form "DiscordBot (<address>, <version>)"');
  }
  return userAgent;
}

/** Whether a value can be the time of a call: a whole number of milliseconds from 1 to `LONGEST_REQUEST_TIMEOUT_MS`. */
export function isRequestTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= LONGEST_REQUEST_TIMEOUT_MS
  );
}

/**
 * Whether a text can be sent as the bot token: visible ASCII characters and nothing else, so
 * that it stands in a header as it is.
 */
export function isSendableToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

// ----------------------------------------------------------------------------- building a request

const WHAT = {
  message: 'the message is not a JSON object',
  json: 'the body cannot be written as JSON',
  fileName: 'the file has no name',
  fileData: 'the file holds neither text nor bytes',
  fileType: 'the content type of the file is not a text',
  threadName: 'the name of the thread is not a text, or is empty',
  threadMinutes: 'the time after which the thread is hidden is not a whole number of minutes',
  threadChange: 'a thread is changed by archived or locked, each true or false',
  answer: 'the answer to the click is none of acknowledge, update and ephemeral',
  flags: 'the flags of the message are not a whole number',
} as const;

function invalid(route: string, what: string): { ok: false; failure: RestFailure } {
  return { ok: false, failure: { route, kind: 'invalid', what } };
}

/** What stands in a path as it was handed over, apart from an id. */
const FREE_SEGMENTS: Readonly<Record<string, string>> = {
  emoji: 'the emoji cannot stand in an address',
  token: 'the token of the click cannot stand in an address',
};

/** A text as one segment of a path, or undefined when it cannot be one. */
function encodedSegment(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..') return undefined;
  return value.isWellFormed() ? encodeURIComponent(value) : undefined;
}

/** The path of a route with each `:name` replaced by what the caller handed over for it. */
function pathOf(
  route: string,
  values: Readonly<Record<string, unknown>>,
): { path: string } | { what: string } {
  const segments: string[] = [];
  for (const segment of route.slice(route.indexOf(' ') + 2).split('/')) {
    if (!segment.startsWith(':')) {
      segments.push(segment);
      continue;
    }
    const name = segment.slice(1);
    const value = values[name];
    const free = FREE_SEGMENTS[name];
    if (free === undefined) {
      if (typeof value !== 'string' || !ID.test(value)) return { what: `the ${name} id is not an id` };
      segments.push(value);
      continue;
    }
    const encoded = encodedSegment(value);
    if (encoded === undefined) return { what: free };
    segments.push(encoded);
  }
  return { path: `/${segments.join('/')}` };
}

/** A JSON object as text with every string in it well-formed Unicode, or undefined when it cannot be written. */
function jsonText(body: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(body, (_key, value: unknown) =>
      typeof value === 'string' ? value.toWellFormed() : value,
    );
  } catch {
    return undefined;
  }
}

type Parts<D extends Due> = {
  route: string;
  due: D;
  /** What stands in the places of the route. */
  values?: Readonly<Record<string, unknown>>;
  body?: Record<string, unknown>;
  file?: SendableFile;
  /** False for the one call whose path is its credential. */
  authorized?: boolean;
  secret?: string;
};

function build<D extends Due>(parts: Parts<D>): Built<D> {
  const { route, due } = parts;
  const place = pathOf(route, parts.values ?? {});
  if ('what' in place) return invalid(route, place.what);
  const request: {
    -readonly [Key in keyof RestRequest<D>]: RestRequest<D>[Key];
  } = {
    route,
    method: route.slice(0, route.indexOf(' ')) as RestMethod,
    path: place.path,
    authorized: parts.authorized ?? true,
    due,
  };
  if (parts.body !== undefined) {
    const json = jsonText(parts.body);
    if (json === undefined) return invalid(route, WHAT.json);
    request.body = parts.file === undefined ? { json } : { json, file: parts.file };
  }
  if (parts.secret !== undefined) request.secret = parts.secret;
  return { ok: true, request };
}

type SendableFile = { name: string; data: string | Uint8Array<ArrayBuffer>; contentType: string };

/** A file as it is sent, or what is wrong with it. */
function sendableFile(file: RestFile): SendableFile | { what: string } {
  if (!isRecord(file) || typeof file.name !== 'string' || file.name === '') return { what: WHAT.fileName };
  const { name, data } = file;
  if (typeof data !== 'string' && !(data instanceof Uint8Array)) return { what: WHAT.fileData };
  if (file.contentType !== undefined && typeof file.contentType !== 'string') return { what: WHAT.fileType };
  const fallback = typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
  return { name, data, contentType: file.contentType ?? fallback };
}

/**
 * The request of each call the bridge makes. Every builder answers with the request, or with an
 * `invalid` failure when what it was handed cannot be one; none throws.
 *
 * | call                | request                                                          | body                         | due         |
 * | ------------------- | ---------------------------------------------------------------- | ---------------------------- | ----------- |
 * | `currentUser`       | GET /users/@me                                                   |                              | user        |
 * | `currentApplication`| GET /applications/@me                                            |                              | application |
 * | `gatewayBot`        | GET /gateway/bot                                                 |                              | gateway     |
 * | `guilds`            | GET /users/@me/guilds                                            |                              | guilds      |
 * | `channel`           | GET /channels/{channel}                                          |                              | channel     |
 * | `createMessage`     | POST /channels/{channel}/messages                                | the message, and one file    | message     |
 * | `editMessage`       | PATCH /channels/{channel}/messages/{message}                     | the message                  | message     |
 * | `deleteMessage`     | DELETE /channels/{channel}/messages/{message}                    |                              | nothing     |
 * | `addReaction`       | PUT /channels/{channel}/messages/{message}/reactions/{emoji}/@me |                              | nothing     |
 * | `startThread`       | POST /channels/{channel}/messages/{message}/threads              | name, auto_archive_duration  | channel     |
 * | `modifyThread`      | PATCH /channels/{thread}                                         | archived, locked             | channel     |
 * | `answerInteraction` | POST /interactions/{interaction}/{token}/callback                | type, and the message        | nothing     |
 *
 * documented: resources/user (Get Current User, Get Current User Guilds), resources/application
 * (Get Current Application), events/gateway (Get Gateway Bot), resources/channel (Get Channel,
 * Modify Channel, Start Thread from Message), resources/message (Create Message, Edit Message,
 * Delete Message, Create Reaction), interactions/receiving-and-responding (Create Interaction
 * Response), reference (Uploading Files).
 *
 * Every request carries the bot's token but the answer to a click. documented:
 * interactions/receiving-and-responding (Interaction Callback): the page's own example posts the
 * callback with no Authorization header; the token in its path is the credential.
 * recalled, to be measured: that Discord takes the callback without the header.
 */
export const requests = {
  /** Who the bot is. */
  currentUser(): Built<'user'> {
    return build({ route: ROUTE.currentUser, due: 'user' });
  },

  /** The application the bot belongs to, with its flags. */
  currentApplication(): Built<'application'> {
    return build({ route: ROUTE.currentApplication, due: 'application' });
  },

  /** The address of the gateway and how many session starts are left. */
  gatewayBot(): Built<'gateway'> {
    return build({ route: ROUTE.gatewayBot, due: 'gateway' });
  },

  /**
   * The servers the bot is in. documented: resources/user (Get Current User Guilds): up to 200 of
   * them come without a further request; a bot in more gets the first 200.
   */
  guilds(): Built<'guilds'> {
    return build({ route: ROUTE.guilds, due: 'guilds' });
  },

  /** A channel or a thread by its id. */
  channel(channelId: string): Built<'channel'> {
    return build({ route: ROUTE.channel, due: 'channel', values: { channel: channelId } });
  },

  /**
   * A new message in a channel or a thread, with one file beside it when there is one. The file
   * is the part `files[0]` of a multipart body and the message its part `payload_json`; a
   * message that names no `attachments` itself gets the entry that names the file.
   * documented: reference (Uploading Files).
   */
  createMessage(channelId: string, body: MessageBody, file?: RestFile): Built<'message'> {
    const route = ROUTE.createMessage;
    const values = { channel: channelId };
    if (!isRecord(body)) return invalid(route, WHAT.message);
    if (file === undefined) return build({ route, due: 'message', values, body });
    const sendable = sendableFile(file);
    if ('what' in sendable) return invalid(route, sendable.what);
    const named = Object.hasOwn(body, 'attachments')
      ? body
      : { ...body, attachments: [{ id: 0, filename: sendable.name }] };
    return build({ route, due: 'message', values, body: named, file: sendable });
  },

  /**
   * A change of a message the bot wrote. documented: resources/message (Edit Message): every
   * field is optional, and without `allowed_mentions` the new content is parsed for mentions with
   * Discord's defaults, whatever the message was created with; so a caller hands over the whole
   * message.
   */
  editMessage(channelId: string, messageId: string, body: MessageBody): Built<'message'> {
    const route = ROUTE.editMessage;
    if (!isRecord(body)) return invalid(route, WHAT.message);
    return build({ route, due: 'message', values: { channel: channelId, message: messageId }, body });
  },

  deleteMessage(channelId: string, messageId: string): Built<'nothing'> {
    return build({
      route: ROUTE.deleteMessage,
      due: 'nothing',
      values: { channel: channelId, message: messageId },
    });
  },

  /**
   * The bot's own reaction to a message.
   * @param emoji The character itself, or `name:id` for an emoji of a server. documented:
   *   resources/message (Create Reaction): it stands percent-encoded in the address.
   */
  addReaction(channelId: string, messageId: string, emoji: string): Built<'nothing'> {
    return build({
      route: ROUTE.addReaction,
      due: 'nothing',
      values: { channel: channelId, message: messageId, emoji },
    });
  },

  /**
   * A thread on a message. documented: resources/channel (Start Thread from Message): the thread
   * gets the id of the message; `auto_archive_duration` is 60, 1440, 4320 or 10080 minutes, and
   * Discord, not this builder, refuses any other.
   */
  startThread(
    channelId: string,
    messageId: string,
    thread: { name: string; autoArchiveMinutes?: number },
  ): Built<'channel'> {
    const route = ROUTE.startThread;
    if (!isRecord(thread) || typeof thread.name !== 'string' || thread.name === '') {
      return invalid(route, WHAT.threadName);
    }
    const body: Record<string, unknown> = { name: thread.name };
    if (thread.autoArchiveMinutes !== undefined) {
      if (!Number.isSafeInteger(thread.autoArchiveMinutes)) return invalid(route, WHAT.threadMinutes);
      body.auto_archive_duration = thread.autoArchiveMinutes;
    }
    return build({ route, due: 'channel', values: { channel: channelId, message: messageId }, body });
  },

  /** Close or reopen a thread, lock or unlock it. Only what `change` names is sent. */
  modifyThread(threadId: string, change: { archived?: boolean; locked?: boolean }): Built<'channel'> {
    const route = ROUTE.modifyThread;
    const body: Record<string, unknown> = {};
    for (const field of ['archived', 'locked'] as const) {
      const value: unknown = isRecord(change) ? change[field] : undefined;
      if (value === undefined) continue;
      if (typeof value !== 'boolean') return invalid(route, WHAT.threadChange);
      body[field] = value;
    }
    if (Object.keys(body).length === 0) return invalid(route, WHAT.threadChange);
    return build({ route, due: 'channel', values: { channel: threadId }, body });
  },

  /**
   * The first answer to a click. `ephemeral` posts its message with the flag EPHEMERAL added to
   * whatever flags the message has, so that nobody but the clicker sees it.
   */
  answerInteraction(interactionId: string, token: string, answer: InteractionAnswer): Built<'nothing'> {
    const route = ROUTE.answerInteraction;
    const given: unknown = answer;
    const { kind, message } = isRecord(given) ? given : {};
    let body: Record<string, unknown>;
    if (kind === 'acknowledge') {
      body = { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE };
    } else if (kind === 'update' || kind === 'ephemeral') {
      if (!isRecord(message)) return invalid(route, WHAT.message);
      if (kind === 'update') {
        body = { type: CALLBACK_TYPE.UPDATE_MESSAGE, data: message };
      } else {
        const flags = message.flags ?? 0;
        if (typeof flags !== 'number' || !Number.isInteger(flags) || flags < 0 || flags > 0x7fffffff) {
          return invalid(route, WHAT.flags);
        }
        body = {
          type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { ...message, flags: flags | EPHEMERAL },
        };
      }
    } else {
      return invalid(route, WHAT.answer);
    }
    return build({
      route,
      due: 'nothing',
      values: { interaction: interactionId, token },
      body,
      authorized: false,
      secret: token,
    });
  },
};

// ----------------------------------------------------------------------------- reading an answer

/** An answer as the shell hands it over. */
export type Answer = {
  status: number;
  /** The value of a header by its name in small letters, or null. */
  header(name: string): string | null;
  /** The bytes of the body, or `too_large` when there were more than `MAX_ANSWER_BYTES`. */
  body: Uint8Array | 'too_large';
};

/** The shortest part of a secret that is replaced on its own: a shorter one would hit ordinary text. */
const SHORTEST_SECRET_PART = 4;
const REDACTED = '[redacted]';

/**
 * A function that replaces every secret in a text. A secret that is joined of parts by dots, as
 * a bot token is, is replaced whole and part by part, the longest first.
 */
function scrubber(secrets: readonly string[]): (text: string) => string {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (secret === '') continue;
    needles.add(secret);
    for (const part of secret.split('.')) if (part.length >= SHORTEST_SECRET_PART) needles.add(part);
  }
  const ordered = [...needles].sort((one, other) => other.length - one.length);
  return (text) => ordered.reduce((out, needle) => out.replaceAll(needle, REDACTED), text);
}

/** A text on one line and of at most `TEXT_LIMIT` characters, cut between two characters. */
function oneLine(text: string): string {
  const flat = text
    .toWellFormed()
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  if (flat.length <= TEXT_LIMIT) return flat;
  const cut = flat.slice(0, TEXT_LIMIT);
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** The JSON a body holds, wrapped so that `null` is a value; undefined when the body is no JSON in UTF-8. */
function jsonOf(body: Uint8Array): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown };
  } catch {
    return undefined;
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a JSON value is what a call is due, by the fields `Answers` names. */
const IS_DUE: { readonly [D in Exclude<Due, 'nothing'>]: (json: unknown) => boolean } = {
  user: (json) => isRecord(json) && isId(json.id),
  application: (json) => isRecord(json) && isId(json.id),
  gateway: (json) => {
    if (!isRecord(json) || typeof json.url !== 'string' || json.url === '') return false;
    const limit = json.session_start_limit;
    return (
      isRecord(limit) &&
      isCount(limit.total) &&
      isCount(limit.remaining) &&
      isCount(limit.reset_after) &&
      isCount(limit.max_concurrency)
    );
  },
  guilds: (json) => Array.isArray(json) && json.every((guild) => isRecord(guild) && isId(guild.id)),
  channel: (json) => isRecord(json) && isId(json.id) && isCount(json.type),
  message: (json) => isRecord(json) && isId(json.id) && isId(json.channel_id),
};

/** How deep the place of an error is looked for in the `errors` of an answer. */
const ERROR_DEPTH = 12;

/**
 * The place and the code of the first error of a body that was refused field by field.
 * documented: reference (Error Messages): `errors` leads by the keys of the body to an `_errors`
 * list of `code` and `message`; for an error of the whole request the list stands at the top.
 */
function firstError(errors: unknown, clean: (text: string) => string): string | undefined {
  const place: string[] = [];
  let at: unknown = errors;
  for (let depth = 0; depth <= ERROR_DEPTH; depth += 1) {
    if (!isRecord(at)) return undefined;
    if (Array.isArray(at._errors)) {
      const first: unknown = at._errors[0];
      if (!isRecord(first) || typeof first.code !== 'string') return undefined;
      return oneLine(clean(place.length === 0 ? first.code : `${place.join('.')}: ${first.code}`));
    }
    const key = Object.keys(at)[0];
    if (key === undefined) return undefined;
    place.push(key);
    at = at[key];
  }
  return undefined;
}

/** A number of seconds as an answer writes one, in a header or in its JSON; undefined for anything else. */
function secondsOf(value: unknown): number | undefined {
  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(seconds * 1000) && seconds >= 0 ? seconds : undefined;
}

/** documented: topics/rate-limits (Header Format): `X-RateLimit-Scope` is `user`, `global` or `shared`. */
function scopeOf(answer: Pick<Answer, 'header'>): RateLimitScope | undefined {
  const said = answer.header('x-ratelimit-scope')?.trim().toLowerCase();
  return said === 'user' || said === 'global' || said === 'shared' ? said : undefined;
}

/**
 * What a 429 asks for. documented: topics/rate-limits (Exceeding A Rate Limit): the delay stands
 * in the header `Retry-After`, in seconds, and in `retry_after` of the JSON body, in seconds with
 * decimals; the examples round the header up. The longer of the two is taken, so that the next
 * request is never early. A global limit says so in `X-RateLimit-Scope`, in `X-RateLimit-Global`
 * and in `global` of the body; the bucket stands in `X-RateLimit-Bucket`.
 */
function rateLimited(route: string, answer: Answer, clean: (text: string) => string): RestFailure {
  const value = answer.body === 'too_large' ? undefined : jsonOf(answer.body)?.value;
  const json = isRecord(value) ? value : {};
  const failure: RestFailure & { kind: 'rate_limited' } = { route, kind: 'rate_limited' };
  const delays = [secondsOf(json.retry_after), secondsOf(answer.header('retry-after'))].filter(
    (seconds) => seconds !== undefined,
  );
  if (delays.length > 0) failure.retryAfterMs = Math.ceil(Math.max(...delays) * 1000);
  const global = answer.header('x-ratelimit-global')?.trim().toLowerCase() === 'true' || json.global === true;
  const scope = scopeOf(answer) ?? (global ? 'global' : undefined);
  if (scope !== undefined) failure.scope = scope;
  const bucket = answer.header('x-ratelimit-bucket');
  if (bucket !== null && bucket.trim() !== '') failure.bucket = oneLine(clean(bucket));
  if (Number.isSafeInteger(json.code)) failure.code = json.code as number;
  if (typeof json.message === 'string') failure.message = oneLine(clean(json.message));
  return failure;
}

function unreadable(
  route: string,
  status: number,
  why: 'unexpected_status' | 'too_large' | 'not_json' | 'wrong_shape',
): { ok: false; failure: RestFailure } {
  return { ok: false, failure: { route, kind: 'unreadable', status, why } };
}

/**
 * What an answer comes to, by the table of the header. Never throws.
 * @param secrets Texts that must not be passed on, whatever the answer says: the bot token of
 *   the request, the token of a click. Each is replaced, a bot token also part by part.
 */
export function readAnswer<D extends Due>(
  request: Pick<RestRequest<D>, 'route' | 'due'>,
  answer: Answer,
  secrets: readonly string[] = [],
): RestResult<Answers[D]> {
  const { route, due } = request;
  const { status } = answer;
  const clean = scrubber(secrets);
  if (status === 429) return { ok: false, failure: rateLimited(route, answer, clean) };
  const success = status >= 200 && status <= 299;
  const refusal = status >= 400 && status <= 599 && status !== MISDIRECTED_STATUS;
  if (!success && !refusal) return unreadable(route, status, 'unexpected_status');
  /**
   * What an answer comes to whose body is no JSON object: nothing of the API, but for a 401. Its
   * status says that the token was not taken, whoever answered and in whatever words.
   */
  const wordless = (why: 'too_large' | 'not_json' | 'wrong_shape'): { ok: false; failure: RestFailure } =>
    status === UNAUTHORIZED_STATUS
      ? { ok: false, failure: { route, kind: 'refused', status } }
      : unreadable(route, status, why);
  if (answer.body === 'too_large') return wordless('too_large');
  if (success && due === 'nothing') {
    if (answer.body.byteLength > 0) return unreadable(route, status, 'wrong_shape');
    return { ok: true, value: undefined as Answers[D] };
  }
  const parsed = jsonOf(answer.body);
  if (parsed === undefined) return wordless('not_json');
  const json = parsed.value;
  if (success) {
    if (!IS_DUE[due as Exclude<Due, 'nothing'>](json)) return unreadable(route, status, 'wrong_shape');
    return { ok: true, value: json as Answers[D] };
  }
  if (!isRecord(json)) return wordless('wrong_shape');
  const failure: RestFailure & { kind: 'refused' } = { route, kind: 'refused', status };
  if (Number.isSafeInteger(json.code)) failure.code = json.code as number;
  if (typeof json.message === 'string') failure.message = oneLine(clean(json.message));
  const detail = firstError(json.errors, clean);
  if (detail !== undefined) failure.detail = detail;
  return { ok: false, failure };
}

// ----------------------------------------------------------------------------- what a failure means

/**
 * What a JSON error code of Discord means to the bridge: each list holds the codes that are
 * reported with the `ChatError` code it is named after, as `ports.ts` defines them. A code that
 * is in none of the lists is `rejected` (see the header for the whole order).
 *
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): every code here, with the text
 * that stands beside it in the comment. The lists hold the codes whose text speaks of something
 * one of the calls of `requests` does.
 * recalled, to be measured: which call is answered with which of them, and with which status. A
 * comment below says where a page ties a code to a call, or states the rule the code stands for;
 * none of the others was read anywhere, and none was seen.
 *
 * What the choice between two meanings rests on is what the bridge does with each
 * (`core/outbox.ts`, `core/sessions.ts`):
 *
 * - `gone` gives up what was to be sent, and when that was a post or a file it ends the task of
 *   its thread without a word. It is given where a code says that the place is not there, or
 *   that somebody closed that one place to the bot; never to a place that opens again by itself,
 *   and not to what the bot lacks wherever it works.
 * - `unauthorized` keeps what was to be sent, holds back what waits behind it in the same thread
 *   and nothing else, tries again every five minutes and says once in the log that a person has
 *   to repair something; it gives the one message up after five such failures between which
 *   other requests got through. The gateway client takes it for a refused token when
 *   GET /gateway/bot is answered with it, and ends for good. So it is given to what a person has
 *   to repair, and to nothing that passes by itself.
 * - `rejected` gives up the one message and lets its task go on.
 * - `unavailable` and `rate_limited` send the same request again later.
 */
export const DISCORD_ERROR_CODES: Readonly<Record<ChatErrorCode, readonly number[]>> = {
  /** A limit over time that came as a code. Discord normally answers 429 instead. */
  rate_limited: [
    20016, // This action cannot be performed due to slowmode rate limit
    20028, // The write action you are performing on the channel has hit the write rate limit
    20029, // The write action you are performing on the server has hit the write rate limit
    40062, // Service resource is being rate limited
  ],

  /** Discord will not take this request as it is, and the same request would be refused again. */
  rejected: [
    // The body and the file.
    50035, // Invalid form body [...], or invalid Content-Type provided. documented: reference (Content Type, Error Messages).
    50109, // The request body contains invalid JSON.
    50006, // Cannot send an empty message
    40005, // Request entity too large. Try sending something smaller in size
    50045, // File uploaded exceeds the maximum size
    50046, // Invalid file uploaded
    30015, // Maximum number of attachments in a message reached (10)
    400001, // Access to file uploads has been limited for this guild
    // What the message says, or the name of a thread.
    20009, // Explicit content cannot be sent to the desired recipient(s)
    200000, // Message was blocked by automatic moderation
    200001, // Title was blocked by automatic moderation
    240000, // Message blocked by harmful links filter
    // The reaction.
    10014, // Unknown emoji. documented: resources/message (Create Reaction).
    30010, // Maximum number of reactions reached (20)
    90001, // Reaction was blocked
    // The message that is answered or that gets a thread exists, and is none a person wrote.
    50021, // Cannot execute action on a system message
    // The thread is there and closed. It opens again with the next message sent into it
    // (documented: topics/threads, Active & Archived Threads), so the place is not gone and its
    // task goes on; what cannot be done there meanwhile, an edit or a reaction, is given up.
    50083, // Tried to perform an operation on an archived thread, such as editing a message or adding a user to the thread
    // No delay is named and the size of the quota is not published. Waiting for it would hold
    // back everything behind the edit, the answer of the task included, so the edit is given up.
    30046, // Maximum number of edits to messages older than 1 hour reached. Try again later
    // The click has its answer. Whoever sent the second one decides what that means.
    40060, // Interaction has already been acknowledged
    // A limit of the server that lifts only as other threads are closed.
    160006, // Maximum number of active threads reached
  ],

  /** The place does not exist, or is closed to this bot for good. */
  gone: [
    10003, // Unknown channel
    10008, // Unknown message
    // The click is over. documented: interactions/receiving-and-responding (Responding to an
    // Interaction, Interaction Callback): the answer to a click is a webhook request, and the token
    // of a click that was answered too late is invalidated. Which of the three a late answer
    // gets is not said.
    10062, // Unknown interaction
    10015, // Unknown webhook
    50027, // Invalid webhook token provided
    // The conversation with a person who closed it, or who shares no server with the bot.
    50007, // Cannot send messages to this user
    50278, // Cannot send messages to this user due to having no mutual guilds
    // A channel that holds no messages, or no threads.
    40058, // Cannot send a message in a forum channel
    50008, // Cannot send messages in a non-text channel
    50024, // Cannot execute action on this channel type
    // A message of somebody else, which no wording makes the bot's.
    50005, // Cannot edit a message authored by another user
    // A message has one thread at most (documented: resources/channel, Start Thread from Message),
    // so the thread of this one cannot be started again. A caller that starts a thread because a
    // post found none learns here that the thread was deleted; one that may have started it itself
    // a moment ago reads the code.
    160004, // A thread has already been created for this message
    // A moderator closed the thread to everybody who may not manage threads (documented:
    // topics/threads, Locked Threads), which is the bot too, until a moderator opens it again. An
    // agent whose thread takes nothing from it would go on where its owner cannot see it: the
    // bridge ends the task, as it does in a locked thread of Slack.
    160005, // Thread is locked
  ],

  /**
   * The bot itself is not accepted: its token, or what it may do where it was invited. A
   * permission that is missing in the one channel of a machine is a broken installation as far
   * as this bot goes, since all of its tasks live there. Nothing is lost when a person grants it:
   * what was to be sent is kept and tried again, where `gone` would end every task at its next
   * post and `rejected` would drop their messages one by one.
   */
  unauthorized: [
    40001, // Unauthorized. Provide a valid token and try again
    50014, // Invalid authentication token provided
    // The channel is hidden from the bot, or the bot is no longer in the server.
    50001, // Missing access
    50013, // You lack permissions to perform that action
    160002, // Cannot reply without permission to read message history
    160009, // Cannot reference a message without permission to read message history
  ],

  /** Discord failed on its own side, or is closed for a while; the same call may pass later. */
  unavailable: [
    40004, // Send messages has been temporarily disabled
    40006, // This feature has been temporarily disabled server-side
    130000, // API resource is currently overloaded. Try again a little later
    // What stands in front of the API refused, not the API. documented: the text of the code
    // names the User-Agent; reference (User Agent) says such a request may be blocked. It is not
    // `unauthorized`: nothing judged the token, a block of the address passes by itself, and the
    // gateway client would end for good.
    40333, // Cloudflare is blocking your request. This can often be resolved by setting a proper User Agent
  ],
};

/** The `ChatError` code of every code in `DISCORD_ERROR_CODES`. */
const CHAT_ERROR_CODE_OF: ReadonlyMap<number, ChatErrorCode> = new Map(
  (Object.keys(DISCORD_ERROR_CODES) as ChatErrorCode[]).flatMap((means) =>
    DISCORD_ERROR_CODES[means].map((code): [number, ChatErrorCode] => [code, means]),
  ),
);

/**
 * What an answer that refuses means, by the second table of the header.
 * documented: topics/opcodes-and-status-codes (HTTP Response Codes): 401 "The Authorization header
 * was missing or invalid", 403 "The Authorization token you passed did not have permission to the
 * resource", 429 "You are being rate limited", 5xx "The server had an error processing your
 * request". 404 is "The resource at the location specified doesn't exist", which does not say
 * whether a channel is meant or the address itself, so it is `rejected` like any other 4xx. The
 * page does not name 408; it is read as HTTP defines it, a server that gave up waiting for the
 * request.
 */
function meaningOfRefusal(status: number, code: number | undefined): ChatErrorCode {
  if (status === 429) return 'rate_limited';
  const listed = code === undefined ? undefined : CHAT_ERROR_CODE_OF.get(code);
  if (listed !== undefined) return listed;
  if (status === 401) return 'unauthorized';
  if (status >= 500) return 'unavailable';
  if (code !== undefined && code !== 0) return 'rejected';
  if (status === 403) return 'unauthorized';
  if (status === 408) return 'unavailable';
  return 'rejected';
}

/** The code of `ports.ts` a failure is reported with, by the tables of the header. */
export function chatErrorCodeOf(failure: RestFailure): ChatErrorCode {
  switch (failure.kind) {
    case 'invalid':
      return 'rejected';
    case 'no_token':
      return 'unauthorized';
    case 'no_answer':
    case 'unreadable':
      return 'unavailable';
    case 'rate_limited':
      return 'rate_limited';
    case 'refused':
      return meaningOfRefusal(failure.status, failure.code);
  }
}

const NO_ANSWER_BECAUSE = {
  network: 'no answer: the connection could not be made, or broke',
  timeout: 'no answer within the time of the call',
  aborted: 'no answer: the caller gave the call up',
  held_back: 'not sent: too many requests were refused within ten minutes',
} as const;

const UNREADABLE_BECAUSE = {
  unexpected_status: 'a status that is neither a success nor a refusal',
  too_large: 'more than the client reads of an answer',
  not_json: 'no JSON',
  wrong_shape: 'not the JSON this call is due',
} as const;

function said(failure: RestFailure): string {
  switch (failure.kind) {
    case 'invalid':
      return `not sent: ${failure.what}`;
    case 'no_token':
      return 'not sent: there is no bot token that can be sent';
    case 'no_answer':
      return NO_ANSWER_BECAUSE[failure.why];
    case 'unreadable':
      return `status ${failure.status} with no answer of the API: ${UNREADABLE_BECAUSE[failure.why]}`;
    case 'refused': {
      const code = failure.code === undefined ? '' : ` and code ${failure.code}`;
      const message = failure.message === undefined ? '' : `: ${failure.message}`;
      const detail = failure.detail === undefined ? '' : ` (${failure.detail})`;
      return `refused with status ${failure.status}${code}${message}${detail}`;
    }
    case 'rate_limited': {
      const scope = failure.scope === undefined ? '' : ` (${failure.scope})`;
      const delay = failure.retryAfterMs === undefined ? '' : ` for ${failure.retryAfterMs} ms`;
      return `rate limited${scope}${delay}`;
    }
  }
}

/**
 * A failure as one line for a log or for the text of a `ChatError`: the name of the call and
 * what went wrong. It holds no id, no token and nothing of the request's body.
 */
export function describeFailure(failure: RestFailure): string {
  return `${failure.route}: ${said(failure)}`;
}

// ----------------------------------------------------------------------------- refused requests

/**
 * Whether Discord counts an answer toward a block of the address. documented: topics/rate-limits
 * (Invalid Request Limit): an invalid request is one that results in 401, 403 or 429, and a 429
 * with `X-RateLimit-Scope: shared` is not counted.
 */
export function countsTowardBlock(answer: Pick<Answer, 'status' | 'header'>): boolean {
  if (answer.status === 401 || answer.status === 403) return true;
  return answer.status === 429 && scopeOf(answer) !== 'shared';
}

/**
 * The times of counted answers that still count at `now`: those of the last
 * `INVALID_REQUEST_WINDOW_MS`, in their order. A time that lies after `now`, as one does when the
 * clock was set back, counts as `now`, so that it is forgotten ten minutes later at the latest.
 */
export function stillCounted(times: readonly number[], now: number): number[] {
  return times.map((at) => Math.min(at, now)).filter((at) => now - at < INVALID_REQUEST_WINDOW_MS);
}
