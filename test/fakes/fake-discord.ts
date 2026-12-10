/**
 * A localhost stand-in for Discord, for tests of a client that speaks Discord's own protocol: the
 * HTTP API and the gateway WebSocket, both on one 127.0.0.1 port.
 *
 * Nothing here was recorded from Discord and nothing here has met it. The routes, payloads, codes
 * and limits follow Discord's developer documentation; test/fakes/fake-discord-protocol.ts holds the
 * numbers with the page each was read on, test/fakes/fake-discord-world.ts the model of one server
 * and the people in it. Both are exported on from here, so a test imports this one file.
 *
 * In the discipline of test/fakes/fake-slack.ts:
 *
 * - Everything the client sends is recorded. `requests` holds each HTTP request with its method,
 *   path, headers, the body as sent and as parsed, the files of a multipart body, and how it was
 *   answered. `frames` holds each frame the client sent over the socket with its time, `sent` each
 *   frame the stand-in sent, `identifies`, `resumes`, `heartbeats` and `pings` what they say. A
 *   token is never kept: where one belongs (the Authorization header, the `token` of Identify and
 *   Resume) a record says which token it was. Anywhere else it stays as it was sent, for a test to
 *   find, and `transcript()` is everything that was recorded as one text to search.
 * - Every answer can be scripted. `script` answers the next request of a route, `handle` every one
 *   from then on, `hold` keeps an answer back until the test releases it; `answers` makes any status
 *   and JSON code, each kind of 429, a 5xx, a reset connection, a request that never gets an answer,
 *   a body that is cut off, a body that is no JSON, a redirect. Over the socket `nextIdentify`,
 *   `nextResume` and `nextUpgrade` script one answer, and the methods under "socket control" send
 *   Reconnect, Invalid Session, a close with any code, cut the connection, or go silent;
 *   `framesPerPayload` splits what the stand-in sends over several frames of the WebSocket protocol.
 * - A test file adds to the stand-in without editing it: `handle` takes any route, known or new,
 *   may pass the request on to the stand-in's own answer, and may use the model, whose refusals
 *   are answered as Discord's; `onConnect`, `onFrame` and `onDispatch` see every socket, every
 *   frame of the client and every dispatch before the stand-in acts, and may act in its place.
 * - What a person does comes from `world` (`owner`, `stranger`, `otherBot`, `webhook`).
 *
 * What it plays without being told:
 *
 * - HTTP below `/api/v10`: GET /gateway and /gateway/bot (the stand-in's own ws://127.0.0.1 address
 *   and the session start limit), /users/@me, /applications/@me, /users/@me/guilds, /guilds/{id},
 *   /guilds/{id}/channels, /guilds/{id}/threads/active, /channels/{id}; POST /users/@me/channels;
 *   list, get, create, edit and delete of a message, as JSON and as multipart with `payload_json`
 *   and `files[n]`; the reaction PUT and DELETE; typing; a thread from a message and without one;
 *   PATCH of a channel; thread members; the interaction callback. Every request but GET /gateway and
 *   the callback needs `Authorization: Bot <token>` (401 otherwise), every request a User-Agent of
 *   the form `DiscordBot (url, version)`. Rate-limit headers stand on every answer to a request
 *   that was let in, from buckets a test can set (`setBucket`, `globalLimit`). Every answer names
 *   the time of the stand-in's clock (`now`) in its `Date` header, unless a test says otherwise
 *   (`sendsDate`) or scripts an answer with a date of its own.
 * - The gateway: Hello, heartbeats acknowledged, Identify answered by READY and GUILD_CREATE or
 *   refused with Discord's close codes, a sequence log per session, Resume answered by a replay and
 *   RESUMED or by Invalid Session, dispatches for what happens in the model, sent only to a session
 *   whose intents ask for them, and without content where the session may not read it. GUILD_CREATE
 *   lists the roles of the server, the one Discord manages for the bot among them, and a role that
 *   is made, changed or deleted afterwards is sent as the event of its kind. A click is
 *   sent when it is for this bot's application, and not when it is for another. Each Identify
 *   takes one from the session starts. The socket must be opened with `v=10&encoding=json`. A ping
 *   of the WebSocket protocol gets no pong unless a test says so.
 *
 * Times that are Discord's are options a test makes small (`heartbeatIntervalMs`,
 * `identifyWindowMs`, `world.interactionDeadlineMs`), or follow a clock the test hands in (`now`).
 * The stand-in listens on 127.0.0.1 only, and `stop()` leaves nothing open.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';

import type { TokenKind } from './fake-discord-protocol.ts';
import {
  ALL_INTENTS,
  API_VERSION,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  CLOSE,
  DiscordRefusal,
  IDS,
  INTENT,
  INTERACTION_TYPE,
  isRecord,
  JSON_ERRORS,
  LIMITS,
  OP,
  opaqueId,
  PRIVILEGED_INTENTS,
  refusal,
} from './fake-discord-protocol.ts';
import type { FakeUpload, Json, Person, WorldEvent, WorldOptions } from './fake-discord-world.ts';
import { DiscordWorld } from './fake-discord-world.ts';

export * from './fake-discord-protocol.ts';
export * from './fake-discord-world.ts';

// ----------------------------------------------------------------------------- routes

/** The path every route of the HTTP API stands below. documented: reference (API Versioning). */
export const API_PREFIX = `/api/v${API_VERSION}`;

/**
 * The routes the stand-in answers itself, as `METHOD /path` with `:name` for one segment; the path
 * is the one below the REST base. The same form names a route for `script`, `handle`, `hold`,
 * `calls` and `setBucket`, which take any route written that way, known to the stand-in or not, with
 * `*` in the place of the method for every method. `*` alone is every request, also one that does
 * not stand below the REST base, which fits no other route.
 */
export const ROUTES = {
  gateway: 'GET /gateway',
  gatewayBot: 'GET /gateway/bot',
  currentUser: 'GET /users/@me',
  currentUserGuilds: 'GET /users/@me/guilds',
  createDm: 'POST /users/@me/channels',
  currentApplication: 'GET /applications/@me',
  guild: 'GET /guilds/:guild',
  guildChannels: 'GET /guilds/:guild/channels',
  activeThreads: 'GET /guilds/:guild/threads/active',
  channel: 'GET /channels/:channel',
  modifyChannel: 'PATCH /channels/:channel',
  typing: 'POST /channels/:channel/typing',
  startThread: 'POST /channels/:channel/threads',
  threadMembers: 'GET /channels/:channel/thread-members',
  joinThread: 'PUT /channels/:channel/thread-members/@me',
  leaveThread: 'DELETE /channels/:channel/thread-members/@me',
  threadMember: 'GET /channels/:channel/thread-members/:user',
  addThreadMember: 'PUT /channels/:channel/thread-members/:user',
  removeThreadMember: 'DELETE /channels/:channel/thread-members/:user',
  messages: 'GET /channels/:channel/messages',
  createMessage: 'POST /channels/:channel/messages',
  message: 'GET /channels/:channel/messages/:message',
  editMessage: 'PATCH /channels/:channel/messages/:message',
  deleteMessage: 'DELETE /channels/:channel/messages/:message',
  startThreadFromMessage: 'POST /channels/:channel/messages/:message/threads',
  createReaction: 'PUT /channels/:channel/messages/:message/reactions/:emoji/@me',
  deleteOwnReaction: 'DELETE /channels/:channel/messages/:message/reactions/:emoji/@me',
  interactionCallback: 'POST /interactions/:interaction/:token/callback',
} as const;

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', '*']);

function segmentsOf(path: string): string[] {
  return path.split('/').filter((part) => part !== '');
}

/** The method and the segments of a route written as `METHOD /path`; throws on anything else. */
function parseRoute(route: string): { method: string; segments: string[] } | 'any' {
  if (route === '*') return 'any';
  const space = route.indexOf(' ');
  const method = route.slice(0, space);
  const path = route.slice(space + 1);
  if (space < 0 || !METHODS.has(method) || !path.startsWith('/')) {
    throw new Error(
      `FakeDiscord: "${route}" is no route; write it as "POST /channels/:channel/messages" or "*"`,
    );
  }
  return { method, segments: segmentsOf(path) };
}

/**
 * The `:name` parts of `route` when the request fits it, undefined when it does not. A handler of a
 * route the stand-in does not know reads its parameters with this.
 */
export function routeParams(route: string, request: FakeRequest): Record<string, string> | undefined {
  const parsed = parseRoute(route);
  if (parsed === 'any') return {};
  if (!request.inApi) return undefined;
  if (parsed.method !== '*' && parsed.method !== request.method) return undefined;
  const actual = segmentsOf(request.path);
  if (actual.length !== parsed.segments.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, wanted] of parsed.segments.entries()) {
    const given = actual[index] ?? '';
    if (wanted.startsWith(':')) params[wanted.slice(1)] = given;
    else if (wanted !== given) return undefined;
  }
  return params;
}

// ----------------------------------------------------------------------------- records

/** One HTTP request as the stand-in received it. */
export type FakeRequest = {
  /** Milliseconds since the stand-in was created. */
  t: number;
  method: string;
  /** The path below the REST base, without the query; the whole path of a request outside the base. */
  path: string;
  /** False for a request that does not stand below the REST base. */
  inApi: boolean;
  /** The request target as it was sent: path and query. */
  url: string;
  query: Record<string, string>;
  /** The stand-in's own route the request fits, as in `ROUTES`; empty when it has none for it. */
  route: string;
  /** The `:name` parts of that route. */
  params: Record<string, string>;
  /** The request's headers by lower-case name, without Authorization: `tokenKind` says what that held. */
  headers: Record<string, string>;
  /** The first word of the Authorization header: `Bot` for a bot token; empty without the header. */
  authScheme: string;
  /** Which token the Authorization header held. */
  tokenKind: TokenKind;
  contentType: string;
  /** The body exactly as sent, read as UTF-8, and its size in bytes. */
  rawBody: string;
  bytes: number;
  /** The body as parsed: the JSON of a JSON body, the `payload_json` of a multipart one, else its plain fields. */
  body: unknown;
  /** The plain fields of a multipart body. */
  form: Record<string, string>;
  /** The files of a multipart body. */
  files: FakeUpload[];
  /** Why the body could not be read: it is no JSON, no form, or of a content type the API does not take. */
  bodyProblem?: 'json' | 'form' | 'type';
  /** HTTP status answered, or how the request ended without a whole answer. */
  responded?: number | 'reset' | 'hung' | 'cut';
  /** The answer: its status, its headers and its body. */
  response?: { status: number; headers: Record<string, string>; body: unknown };
  /** When the connection closed before an answer was written: the client gave up, or the stand-in stopped. */
  abandonedAt?: number;
};

/** What a scripted responder answers. */
export type FakeResponse = {
  /** Default 200. */
  status?: number;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as it is, as `text/html` unless a header says otherwise: a body that is no JSON. */
  text?: string;
  /** Sent as they are: the bytes of a file. */
  bytes?: Uint8Array;
  /** The connection is reset without an answer. */
  reset?: boolean;
  /** The request stays open and is never answered. */
  hang?: boolean;
  /** The headers and this many bytes of the body are sent, then the connection is cut. */
  cutAfter?: number;
};

/**
 * Decides the answer to one request. `next()` gives what the stand-in would have answered without
 * this responder: an earlier registration's answer, or the stand-in's own. A responder may use the
 * model (`world`): a `DiscordRefusal` it lets through is answered with its status and body, and any
 * other error with 500 and an entry in `failures`.
 */
export type Responder = (
  request: FakeRequest,
  next: () => Promise<FakeResponse>,
) => FakeResponse | Promise<FakeResponse>;

/** How many requests a route takes in a window of time. */
export type Bucket = { limit: number; windowMs: number };

/** One frame the client sent over the socket. */
export type FakeFrame = {
  t: number;
  connId: number;
  /** The opcode; undefined when the frame was no JSON object with a number as `op`. */
  op: number | undefined;
  /** The payload's `d`. In an Identify and a Resume the token is replaced by `<bot-token>` or `<other-token>`. */
  d: unknown;
  /** Which token an Identify or a Resume carried. */
  tokenKind?: TokenKind;
  /** The frame as text, with the same replacement. */
  text: string;
  /** Its size on the wire, without the framing. */
  bytes: number;
  binary: boolean;
};

/** One frame the stand-in sent. */
export type FakeSentFrame = {
  t: number;
  connId: number;
  op: number | undefined;
  /** The event name and the sequence number of a dispatch. */
  name: string | null;
  s: number | null;
  d: unknown;
  bytes: number;
  /** Into how many frames of the WebSocket protocol it was split, when into more than one. */
  frames?: number;
};

/** One WebSocket connection, numbered from 1 in the order they were opened. */
export type FakeConnection = {
  id: number;
  openedAt: number;
  closedAt?: number;
  /** The close code of the closing handshake; 1006 when the connection ended without one. */
  closeCode?: number;
  /** Who began to close it. */
  closedBy?: 'client' | 'stand-in';
  /** The request target of the upgrade: path and query. */
  url: string;
  path: string;
  query: Record<string, string>;
  /** The headers of the upgrade request, by lower-case name, as they were sent. */
  headers: Record<string, string>;
  /** The session this connection identified or resumed. */
  sessionId?: string;
};

/** How an Identify or a Resume ended. */
export type HandshakeOutcome = 'ready' | 'resumed' | 'invalid_session' | 'closed' | 'unanswered';

/** One Identify as the client sent it, and what became of it. */
export type FakeIdentify = {
  t: number;
  connId: number;
  tokenKind: TokenKind;
  intents: unknown;
  properties: unknown;
  shard?: unknown;
  compress?: unknown;
  largeThreshold?: unknown;
  presence?: unknown;
  outcome: HandshakeOutcome;
  /** The close code, when the outcome is `closed`. */
  closeCode?: number;
  /** The session READY named. */
  sessionId?: string;
  /** How many session starts were left after it. */
  sessionStartsLeft: number;
};

/** One Resume as the client sent it, and what became of it. */
export type FakeResume = {
  t: number;
  connId: number;
  tokenKind: TokenKind;
  sessionId: unknown;
  seq: unknown;
  outcome: HandshakeOutcome;
  closeCode?: number;
  /** How many dispatches were sent again before RESUMED. */
  replayed?: number;
};

/** One heartbeat of the client. */
export type FakeHeartbeat = {
  t: number;
  connId: number;
  /** Its `d`: the last sequence number the client has seen, or null. */
  seq: unknown;
  acknowledged: boolean;
};

/** One dispatch: the event's name and its payload. */
export type FakeDispatch = { t: string; d: unknown };

/** A gateway session as a test may look at it. */
export type FakeSession = {
  id: string;
  intents: number;
  /** The sequence number of its last dispatch. */
  seq: number;
  /** False once it can no longer be resumed. */
  valid: boolean;
  /** The connection it is on now. */
  connId?: number;
  /** Every dispatch of the session, in order, sent or not: what a Resume replays from. */
  log: { s: number; t: string; d: unknown }[];
};

/** A handle on one connection, for a hook. */
export type FakeSocket = {
  readonly id: number;
  readonly url: string;
  /** Send a payload as JSON. */
  send(payload: unknown): void;
  /** Send a text or bytes as they are: a frame that is no JSON, a binary frame. */
  sendRaw(data: string | Uint8Array): void;
  close(code: number, reason?: string): void;
  /** End the connection without a close frame. */
  cut(): void;
};

/** Sees a new socket before Hello is sent. Calling `next` lets the stand-in go on; it may be called later, or never. */
export type ConnectHook = (socket: FakeSocket, next: () => void) => void;
/** Sees a frame of the client before the stand-in acts on it. Calling `next` lets the stand-in act; it may be called later, or never. */
export type FrameHook = (frame: FakeFrame, socket: FakeSocket, next: () => void) => void;
/** Sees a dispatch before it goes to a session: returns it changed, several, null to drop it, or nothing to leave it. */
export type DispatchHook = (
  dispatch: FakeDispatch,
  session: FakeSession,
) => FakeDispatch | FakeDispatch[] | null | undefined;

/** What the stand-in does in place of its own answer to one Identify, one Resume. */
export type HandshakeAnswer =
  | 'unanswered'
  | { invalidSession: boolean }
  | { close: number; reason?: string }
  | { reconnect: true };

/** What the stand-in does with one attempt to open the socket: refuse with a status, never answer, or reset. */
export type UpgradeAnswer = { status: number } | 'hang' | 'reset';

export type FakeDiscordOptions = WorldOptions & {
  /** The interval Hello names. Default: 45000, the interval of the documentation's example. */
  heartbeatIntervalMs?: number;
  /** The time in which one Identify is allowed. Default: 5000, as documented. */
  identifyWindowMs?: number;
  /** The time within which a click must be answered. Default: 3000, as documented. */
  interactionDeadlineMs?: number;
  /** The token the stand-in accepts. Default: `BOT_TOKEN`. */
  token?: string;
};

// ----------------------------------------------------------------------------- ready-made answers

function reasonOf(status: number): string {
  return http.STATUS_CODES[status] ?? 'Error';
}

/** Ready-made scripted answers. */
export const answers = {
  /** A JSON body with any status. */
  json(status: number, body: unknown, headers: Record<string, string> = {}): FakeResponse {
    return { status, json: body, headers };
  },
  /**
   * A refusal as Discord writes one: `status` with a JSON body of `code` and `message`. Without a
   * message it is the text the documentation has beside that code.
   */
  error(status: number, code: number, message?: string): FakeResponse {
    const known = (JSON_ERRORS as Record<number, { message: string } | undefined>)[code];
    return { status, json: { message: message ?? known?.message ?? `${status}: ${reasonOf(status)}`, code } };
  },
  /** A status with an empty body. */
  status(status: number): FakeResponse {
    return { status };
  },
  /** A 5xx with Discord's JSON body. recalled, to be measured: `code` 0 and a message of status and reason. */
  serverError(status = 500): FakeResponse {
    return { status, json: { message: `${status}: ${reasonOf(status)}`, code: 0 } };
  },
  /** An answer whose body is no JSON: the page a proxy in front of the API shows. */
  notJson(status = 502, text = '<html><body><h1>502 Bad Gateway</h1></body></html>'): FakeResponse {
    return { status, text };
  },
  /** A redirect to another address. A client must not follow it. */
  redirect(location: string, status = 302): FakeResponse {
    return { status, headers: { location } };
  },
  /** The request stays open and is never answered. */
  hang(): FakeResponse {
    return { hang: true };
  },
  /** The connection is reset without an answer. */
  reset(): FakeResponse {
    return { reset: true };
  },
  /** The headers and the first `afterBytes` bytes of the body are sent, then the connection is cut. */
  cut(response: FakeResponse, afterBytes = 1): FakeResponse {
    return { ...response, cutAfter: afterBytes };
  },
  /**
   * HTTP 429. documented: topics/rate-limits (Exceeding A Rate Limit): a `Retry-After` header, in
   * the examples the seconds rounded up, and a body of `message`, `retry_after` (seconds with decimals), `global` and for
   * some limits `code`; `X-RateLimit-Scope` is `user` for the bot's own limit on a route (with the
   * headers of the bucket, nothing remaining), `shared` for a limit on the resource that others
   * used up (with the headers of the bucket; such an answer does not count against the bot), and
   * `global` for the limit on all requests (with `X-RateLimit-Global` and no bucket).
   *
   * `header` and `inBody` set the two places apart: a number or a text to send, null to leave it out.
   * `X-RateLimit-Reset` is `retryAfter` after `now`.
   */
  rateLimited(
    options: {
      scope?: 'user' | 'global' | 'shared';
      /** Seconds to wait. Default 1. */
      retryAfter?: number;
      header?: number | string | null;
      inBody?: number | null;
      /** A JSON error code, as some limits carry one. */
      code?: number;
      limit?: number;
      remaining?: number;
      bucket?: string;
      /** The present time in milliseconds, for a test that runs on a clock of its own. Default: the clock of the machine. */
      now?: number;
    } = {},
  ): FakeResponse {
    const scope = options.scope ?? 'user';
    const retryAfter = options.retryAfter ?? 1;
    const header = options.header === undefined ? Math.ceil(retryAfter) : options.header;
    const inBody = options.inBody === undefined ? retryAfter : options.inBody;
    const headers: Record<string, string> = { 'x-ratelimit-scope': scope };
    if (header !== null) headers['retry-after'] = String(header);
    if (scope === 'global') headers['x-ratelimit-global'] = 'true';
    else {
      headers['x-ratelimit-limit'] = String(options.limit ?? 5);
      headers['x-ratelimit-remaining'] = String(options.remaining ?? (scope === 'shared' ? 4 : 0));
      headers['x-ratelimit-reset'] = ((options.now ?? Date.now()) / 1000 + retryAfter).toFixed(3);
      headers['x-ratelimit-reset-after'] = retryAfter.toFixed(3);
      headers['x-ratelimit-bucket'] = options.bucket ?? opaqueId('a scripted bucket');
    }
    const body: Json = {
      message: scope === 'shared' ? 'The resource is being rate limited.' : 'You are being rate limited.',
      global: scope === 'global',
    };
    if (inBody !== null) body.retry_after = inBody;
    if (options.code !== undefined) body.code = options.code;
    return { status: 429, headers, json: body };
  },
};

// ----------------------------------------------------------------------------- reading a request

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

type ParsedBody = {
  body: unknown;
  form: Record<string, string>;
  files: FakeUpload[];
  /** Why the body cannot be read: no JSON, no form, or a content type the API does not take. */
  problem?: 'json' | 'form' | 'type';
};

/**
 * documented: reference (Content Type): a body is application/json, application/x-www-form-urlencoded
 * or multipart/form-data, anything else is 50035; (Uploading Files): the files of a multipart body
 * are its `files[n]` parts, the rest stands in `payload_json` or in plain fields.
 */
async function parseBody(contentType: string, raw: Buffer): Promise<ParsedBody> {
  const parsed: ParsedBody = { body: undefined, form: {}, files: [] };
  if (raw.byteLength === 0) return parsed;
  if (contentType.startsWith('application/json')) {
    parsed.body = parseJson(raw.toString('utf8'));
    if (parsed.body === undefined) parsed.problem = 'json';
    return parsed;
  }
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    parsed.form = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    parsed.body = parsed.form;
    return parsed;
  }
  if (!contentType.startsWith('multipart/form-data')) {
    parsed.problem = 'type';
    return parsed;
  }
  let form: FormData;
  try {
    const request = new Request('http://127.0.0.1/', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: raw,
    });
    form = await request.formData();
  } catch {
    parsed.problem = 'form';
    return parsed;
  }
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      parsed.form[name] = value;
      continue;
    }
    parsed.files.push({
      field: name,
      filename: value.name,
      contentType: value.type === '' ? 'application/octet-stream' : value.type,
      bytes: new Uint8Array(await value.arrayBuffer()),
    });
  }
  const payload = parsed.form.payload_json;
  parsed.body = payload === undefined ? parsed.form : parseJson(payload);
  if (parsed.body === undefined) parsed.problem = 'json';
  return parsed;
}

/** documented: reference (User Agent): `DiscordBot ($url, $versionNumber)`, and more after it if the client likes. */
const USER_AGENT = /^DiscordBot \(\S+, \S+\)/;

/** documented: reference (Boolean Query Strings): True, true or 1. */
function isTrue(value: string | undefined): boolean {
  return value === 'true' || value === 'True' || value === '1';
}

function bodyOf(request: FakeRequest): Json {
  return isRecord(request.body) ? request.body : {};
}

// ----------------------------------------------------------------------------- the stand-in

type Session = FakeSession & { live?: Live; shard?: unknown };

type Live = {
  record: FakeConnection;
  ws: WebSocket;
  raw: Duplex;
  control: FakeSocket;
  session?: Session;
  /** True once the stand-in began to close or cut the connection. */
  ending: boolean;
  /** True once the stand-in stopped reading from the connection and writing to it. */
  silent: boolean;
  /** When the frames of the current send window arrived. */
  sends: number[];
};

type RouteEntry = { route: string; open: boolean; handle: (request: FakeRequest) => FakeResponse };

function fits(route: string, request: FakeRequest): boolean {
  return routeParams(route, request) !== undefined;
}

const NO_CONTENT: FakeResponse = { status: 204 };

/** How many turns of the event loop a wait goes on after its limit, to read what had arrived by then. */
const LAST_LOOK_TURNS = 4;

/** A stand-in Discord with one server and one bot. Create, `start()`, use, `stop()`. */
export class FakeDiscord {
  /** The model of the server: its channels, messages and people. */
  readonly world: DiscordWorld;
  /** Every HTTP request received, in order. */
  readonly requests: FakeRequest[] = [];
  /** Every frame received from the client, in order. */
  readonly frames: FakeFrame[] = [];
  /** Every frame the stand-in sent, in order. */
  readonly sent: FakeSentFrame[] = [];
  readonly identifies: FakeIdentify[] = [];
  readonly resumes: FakeResume[] = [];
  readonly heartbeats: FakeHeartbeat[] = [];
  /** Every ping of the WebSocket protocol the client sent: the frame below the gateway's own heartbeat. */
  readonly pings: { t: number; connId: number }[] = [];
  /** Attempts to open the socket that the stand-in did not accept, and why. */
  readonly refusedUpgrades: { t: number; url: string; why: string }[] = [];
  /** What went wrong inside the stand-in itself. A test that ends with one has found a fault of the stand-in. */
  readonly failures: string[] = [];

  // ---- settings a test may change at any time

  /** The token the stand-in accepts. Another one is answered with 401, and with close code 4004. */
  botToken: string;
  /** The interval Hello names, in milliseconds. */
  heartbeatIntervalMs: number;
  /** Set to false to leave heartbeats without an acknowledgement, as a dead connection does. */
  ackHeartbeats = true;
  /** Set to false to keep the handshake open: no Hello is sent until `sendHello`. */
  helloOnConnect = true;
  /**
   * Set to true to answer a ping of the WebSocket protocol with a pong. guess: Discord's gateway
   * leaves such a ping without an answer. No page says, and a client that took a pong for a sign
   * of life would pass here and fail there.
   */
  answerPings = false;
  /**
   * The time in which one Identify is allowed (max_concurrency of the session start limit); a
   * second one inside it is answered with Invalid Session. documented: events/gateway (Rate Limiting).
   */
  identifyWindowMs: number;
  /** The address GET /gateway and /gateway/bot hand out, in place of the stand-in's own. */
  gatewayUrl: string | undefined;
  /** The address READY names for a resume, in place of the stand-in's own. */
  resumeGatewayUrl: string | undefined;
  /** Refuse an HTTP request without a User-Agent of Discord's form. guess: with 403 and code 40333. */
  requireUserAgent = true;
  /**
   * Name the time of the stand-in's clock (`now`) in the `Date` header of every HTTP answer, in
   * whole seconds, as a server writes it. Set to false to send no such header. An answer that
   * names a `Date` header itself keeps it either way, and a clock whose time no date can say
   * leaves the header out.
   * documented: RFC 9110, 6.6.1: a server with a clock names the time of an answer in this header.
   * recalled, to be measured: that the answers of Discord's API carry it.
   */
  sendsDate = true;
  /** Refuse a socket that was not opened with `v=10&encoding=json`. */
  requireGatewayQuery = true;
  /**
   * Into how many frames of the WebSocket protocol each payload is split: one unless a test sets
   * more, and never more than the payload has bytes. documented: RFC 6455, section 5.4: a message
   * may come in any number of frames, and whoever receives it puts them together. guess: that a
   * large payload of Discord arrives so.
   */
  framesPerPayload = 1;
  /**
   * How many payloads a connection may send in a window; more closes it with 4008. Not enforced
   * unless set: documented are 120 in 60 seconds, and a test with a short heartbeat interval
   * would meet that.
   */
  sendLimit: Bucket | undefined;
  /**
   * The bucket of a route no test has set one for. guess: the numbers; Discord publishes none. It
   * is roomy on purpose, so that no test meets a limit it did not ask for.
   */
  defaultBucket: Bucket = { limit: 10_000, windowMs: 1000 };
  /** The limit on all requests together; none unless set. documented: topics/rate-limits (Global Rate Limit): 50 a second. */
  globalLimit: Bucket | undefined;
  /** True once the stand-in reset the token, as Discord does after too many session starts. */
  tokenWasReset = false;

  readonly #t0 = performance.now();
  readonly #server: http.Server;
  readonly #wss = new WebSocketServer({ noServer: true, autoPong: false });
  readonly #sockets = new Set<Duplex>();
  readonly #connections: Live[] = [];
  readonly #sessions = new Map<string, Session>();
  readonly #routes: RouteEntry[] = [];
  readonly #scripts: { route: string; responder: Responder }[] = [];
  readonly #handlers: { route: string; responder: Responder }[] = [];
  readonly #held: { route: string; released: Promise<void> }[] = [];
  readonly #buckets: { route: string; bucket: Bucket }[] = [];
  readonly #windows = new Map<string, { count: number; resetAt: number }>();
  readonly #identifyAnswers: HandshakeAnswer[] = [];
  readonly #resumeAnswers: HandshakeAnswer[] = [];
  readonly #upgradeAnswers: UpgradeAnswer[] = [];
  readonly #connectHooks: ConnectHook[] = [];
  readonly #frameHooks: FrameHook[] = [];
  readonly #dispatchHooks: DispatchHook[] = [];
  readonly #waiters = new Set<{ check(): boolean; giveUp(): void }>();
  readonly #starts = {
    total: LIMITS.sessionStarts as number,
    remaining: LIMITS.sessionStarts as number,
    maxConcurrency: 1,
  };
  #startsResetAt: number;
  #lastIdentifyAt = Number.NEGATIVE_INFINITY;
  #port = 0;

  constructor(options: FakeDiscordOptions = {}) {
    this.world = new DiscordWorld(options);
    if (options.interactionDeadlineMs !== undefined)
      this.world.interactionDeadlineMs = options.interactionDeadlineMs;
    this.botToken = options.token ?? BOT_TOKEN;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? LIMITS.heartbeatIntervalMs;
    this.identifyWindowMs = options.identifyWindowMs ?? LIMITS.identifyWindowMs;
    this.#startsResetAt = this.world.now() + LIMITS.sessionStartsWindowMs;
    this.world.onEvent((event) => this.#onWorldEvent(event));
    this.#defineRoutes();
    this.#server = http.createServer((req, res) => this.#onRequest(req, res));
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    this.#server.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket, head));
  }

  /** Listen on a free port of 127.0.0.1. */
  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
    this.world.fileOrigin = this.origin;
    return this;
  }

  /** Close every connection and the server. A wait that is still open ends with undefined. */
  async stop(): Promise<void> {
    for (const waiter of this.#waiters) waiter.giveUp();
    this.#waiters.clear();
    for (const live of this.#connections) live.ws.terminate();
    this.#wss.close();
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** Milliseconds since the stand-in was created; the clock of every record. */
  now(): number {
    return Math.round((performance.now() - this.#t0) * 1000) / 1000;
  }

  /** `http://127.0.0.1:<port>`. */
  get origin(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  /** The REST base to give the client in place of `https://discord.com/api/v10`. */
  get apiUrl(): string {
    return `${this.origin}${API_PREFIX}`;
  }

  /** The stand-in's own gateway address, which GET /gateway/bot hands out. It ends in a slash, as Discord's does. */
  get gatewayAddress(): string {
    return `ws://127.0.0.1:${this.#port}/gateway/`;
  }

  /**
   * The stand-in's own address for a resume, which READY names. It differs from the first, so
   * that the `url` of a connection shows which one a client used.
   */
  get resumeAddress(): string {
    return `ws://127.0.0.1:${this.#port}/resume`;
  }

  /** What a person does in the server: the same people as `world` has. */
  get owner(): Person {
    return this.world.owner;
  }

  get stranger(): Person {
    return this.world.stranger;
  }

  get otherBot(): Person {
    return this.world.otherBot;
  }

  get webhook(): Person {
    return this.world.webhook;
  }

  /** Every connection ever opened, without the live socket objects. */
  get connections(): FakeConnection[] {
    return this.#connections.map((live) => live.record);
  }

  /** Every gateway session ever started. */
  get sessions(): FakeSession[] {
    return [...this.#sessions.values()].map((session) => this.#viewOf(session));
  }

  /**
   * Everything the stand-in recorded, as one text: requests with their files, connections, frames
   * in both directions, and what was refused. A test that plants a secret searches this for it.
   */
  transcript(): string {
    const requests = this.requests.map((request) => ({
      ...request,
      files: request.files.map((file) => ({ ...file, bytes: Buffer.from(file.bytes).toString('latin1') })),
    }));
    return JSON.stringify({
      requests,
      connections: this.connections,
      frames: this.frames,
      sent: this.sent,
      identifies: this.identifies,
      resumes: this.resumes,
      heartbeats: this.heartbeats,
      pings: this.pings,
      refusedUpgrades: this.refusedUpgrades,
      failures: this.failures,
    });
  }

  // --------------------------------------------------------------------------- scripting HTTP

  /** Answer the next request of `route` with `responder`. Several scripts for one route queue up. */
  script(route: string, responder: Responder): void {
    parseRoute(route);
    this.#scripts.push({ route, responder });
  }

  /**
   * Answer every request of `route` with `responder` once its one-shot scripts are used up. The
   * route may be one the stand-in knows or a new one. Of several registrations that fit a request
   * the last one is asked first, and its `next()` asks the one before it. Returns the function that
   * takes the registration back.
   */
  handle(route: string, responder: Responder): () => void {
    parseRoute(route);
    return registered(this.#handlers, { route, responder });
  }

  /**
   * Hold back the answer to the next request of `route`. The request is recorded when it arrives,
   * so `waitForCalls` tells when the client is waiting; the answer, scripted or the stand-in's own,
   * is worked out and sent once the returned function is called.
   */
  hold(route: string): () => void {
    parseRoute(route);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#held.push({ route, released });
    return release;
  }

  /** The routes of one-shot scripts no request has used yet. A test may assert that none is left. */
  pendingScripts(): string[] {
    return this.#scripts.map((entry) => entry.route);
  }

  /**
   * Give a route a bucket of its own: `limit` requests in `windowMs`, counted for each channel,
   * guild or interaction apart. A request beyond it is answered with a 429 of the scope `user`.
   */
  setBucket(route: string, bucket: Bucket): void {
    parseRoute(route);
    this.#buckets.push({ route, bucket });
  }

  /**
   * Set how many session starts remain, and in how long the limit resets; GET /gateway/bot shows
   * it, counted down, and when the time has passed all starts are there again.
   */
  setSessionStarts(limit: {
    remaining: number;
    resetAfterMs?: number;
    total?: number;
    maxConcurrency?: number;
  }): void {
    this.#starts.remaining = limit.remaining;
    if (limit.total !== undefined) this.#starts.total = limit.total;
    if (limit.maxConcurrency !== undefined) this.#starts.maxConcurrency = limit.maxConcurrency;
    this.#startsResetAt = this.world.now() + (limit.resetAfterMs ?? LIMITS.sessionStartsWindowMs);
  }

  /** The session start limit as GET /gateway/bot shows it now. documented: events/gateway (Session Start Limit Object). */
  get sessionStartLimit(): {
    total: number;
    remaining: number;
    reset_after: number;
    max_concurrency: number;
  } {
    const now = this.world.now();
    if (now >= this.#startsResetAt) {
      this.#starts.remaining = this.#starts.total;
      this.#startsResetAt = now + LIMITS.sessionStartsWindowMs;
    }
    return {
      total: this.#starts.total,
      remaining: this.#starts.remaining,
      reset_after: Math.max(0, Math.round(this.#startsResetAt - now)),
      max_concurrency: this.#starts.maxConcurrency,
    };
  }

  // --------------------------------------------------------------------------- what was received

  /** The requests that fit `route`, in order. */
  calls(route: string): FakeRequest[] {
    parseRoute(route);
    return this.requests.filter((request) => fits(route, request));
  }

  /** Connections that are open right now. */
  openConnections(): FakeConnection[] {
    return this.connections.filter((connection) => connection.closedAt === undefined);
  }

  /**
   * What `probe` returns once it returns something, or undefined after `ms` or when the stand-in
   * stops. The probe is asked again whenever the stand-in has recorded a request, a frame, a
   * connection or a close, and whenever it has answered one. What had arrived before the limit
   * still counts when the process was too busy to read it in time.
   */
  until<T>(probe: () => T | undefined, ms = 3000): Promise<T | undefined> {
    const ready = probe();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const waiter = {
        check: (): boolean => {
          const value = probe();
          if (value === undefined) return false;
          clearTimeout(timer);
          resolve(value);
          return true;
        },
        giveUp: (): void => {
          clearTimeout(timer);
          resolve(undefined);
        },
      };
      // A process that stood still finds this timer due before it has read what arrived meanwhile.
      // So the limit is not the end at once: the event loop takes its input for a few more turns,
      // which is enough for a connection to be accepted, read and recorded.
      const lastLook = (turnsLeft: number): void => {
        if (!this.#waiters.has(waiter)) return;
        if (turnsLeft > 0) {
          setImmediate(() => lastLook(turnsLeft - 1));
          return;
        }
        this.#waiters.delete(waiter);
        resolve(probe());
      };
      const timer = setTimeout(() => lastLook(LAST_LOOK_TURNS), ms);
      this.#waiters.add(waiter);
    });
  }

  /** The requests of `route` once at least `count` have arrived, or undefined after `ms`. */
  waitForCalls(route: string, count = 1, ms = 3000): Promise<FakeRequest[] | undefined> {
    return this.until(() => atLeast(this.calls(route), count), ms);
  }

  /** The Identifies once at least `count` have arrived, or undefined after `ms`. */
  waitForIdentifies(count = 1, ms = 3000): Promise<FakeIdentify[] | undefined> {
    return this.until(() => atLeast(this.identifies, count), ms);
  }

  /** The Resumes once at least `count` have arrived, or undefined after `ms`. */
  waitForResumes(count = 1, ms = 3000): Promise<FakeResume[] | undefined> {
    return this.until(() => atLeast(this.resumes, count), ms);
  }

  /** The heartbeats once at least `count` have arrived, or undefined after `ms`. */
  waitForHeartbeats(count = 1, ms = 3000): Promise<FakeHeartbeat[] | undefined> {
    return this.until(() => atLeast(this.heartbeats, count), ms);
  }

  /** True once `count` connections have been opened in total, false after `ms`. */
  async waitForConnections(count: number, ms = 3000): Promise<boolean> {
    return (await this.until(() => (this.#connections.length >= count ? true : undefined), ms)) === true;
  }

  /** True once connection `connId` has closed, false after `ms`. */
  async waitForClose(connId: number, ms = 3000): Promise<boolean> {
    const closed = (): true | undefined =>
      this.#live(connId).record.closedAt === undefined ? undefined : true;
    return (await this.until(closed, ms)) === true;
  }

  /** True once no connection is open, false after `ms`. */
  async waitForNoConnections(ms = 3000): Promise<boolean> {
    return (await this.until(() => (this.openConnections().length === 0 ? true : undefined), ms)) === true;
  }

  /**
   * Resolves after a fresh HTTP round trip to the stand-in. Every request and every frame the
   * client had sent before this call has been recorded by then, so "nothing arrived" can be
   * asserted without sleeping.
   */
  async barrier(): Promise<void> {
    const response = await fetch(`${this.origin}/barrier`, { method: 'POST' });
    await response.text();
  }

  // --------------------------------------------------------------------------- scripting the socket

  /**
   * Answer the next Identify with this in place of READY. Several queue up. The Identify is
   * recorded and takes its session start as any other does.
   */
  nextIdentify(answer: HandshakeAnswer): void {
    this.#identifyAnswers.push(answer);
  }

  /**
   * Answer the next Resume with this in place of a replay and RESUMED. Several queue up. An answer
   * that says the session is over (Invalid Session with false, a close with 4007 or 4009) ends the
   * session the Resume named; any other leaves it to be resumed.
   */
  nextResume(answer: HandshakeAnswer): void {
    this.#resumeAnswers.push(answer);
  }

  /** Refuse the next attempt to open the socket with a status, leave it without an answer, or reset it. Several queue up. */
  nextUpgrade(answer: UpgradeAnswer): void {
    this.#upgradeAnswers.push(answer);
  }

  /**
   * See every new socket before Hello is sent. Of several hooks the one registered last is asked
   * first. Returns the function that takes the hook back, as `onFrame` and `onDispatch` do.
   */
  onConnect(hook: ConnectHook): () => void {
    return registered(this.#connectHooks, hook);
  }

  /** See every frame of the client before the stand-in acts on it. Of several hooks the one registered last is asked first. */
  onFrame(hook: FrameHook): () => void {
    return registered(this.#frameHooks, hook);
  }

  /** See every dispatch before it goes into a session's log: change it, send it twice, or drop it. */
  onDispatch(hook: DispatchHook): () => void {
    return registered(this.#dispatchHooks, hook);
  }

  // --------------------------------------------------------------------------- socket control

  /** Send Hello: the first payload of a connection, with the heartbeat interval. */
  sendHello(connId?: number): void {
    // recalled, to be measured: Hello and READY carry a `_trace` list no page documents.
    this.#send(this.#live(connId), {
      t: null,
      s: null,
      op: OP.HELLO,
      d: { heartbeat_interval: this.heartbeatIntervalMs, _trace: ['stand-in'] },
    });
  }

  /** Send Reconnect (op 7): the client is to reconnect and resume at once. */
  sendReconnect(connId?: number): void {
    this.#send(this.#live(connId), { t: null, s: null, op: OP.RECONNECT, d: null });
  }

  /**
   * Send Invalid Session (op 9) with `resumable` as its `d`. With false the session of that
   * connection can no longer be resumed.
   */
  sendInvalidSession(resumable: boolean, connId?: number): void {
    const live = this.#live(connId);
    if (!resumable && live.session !== undefined) live.session.valid = false;
    this.#send(live, { t: null, s: null, op: OP.INVALID_SESSION, d: resumable });
  }

  /** Send a Heartbeat (op 1): the client is to send one at once. */
  requestHeartbeat(connId?: number): void {
    this.#send(this.#live(connId), { t: null, s: null, op: OP.HEARTBEAT, d: null });
  }

  /** Send a text or bytes as they are: a frame that is no JSON, a binary frame. */
  sendRaw(data: string | Uint8Array, connId?: number): void {
    this.#sendRaw(this.#live(connId), data);
  }

  /**
   * Send a dispatch to every session that can still be resumed (or to one), through its sequence
   * log: a session without a connection gets it when it resumes. The intents are not asked.
   */
  dispatch(t: string, d: unknown, options: { sessionId?: string } = {}): void {
    for (const session of this.#sessions.values()) {
      if (!session.valid || (options.sessionId !== undefined && options.sessionId !== session.id)) continue;
      this.#dispatchTo(session, { t, d });
    }
  }

  /** Send a dispatch whose data is exactly `bytes` long as JSON, and return it. */
  dispatchOfSize(bytes: number, t = 'GUILD_MEMBERS_CHUNK'): FakeDispatch {
    const empty = JSON.stringify({ padding: '' }).length;
    const dispatch = { t, d: { padding: 'x'.repeat(Math.max(0, bytes - empty)) } };
    this.dispatch(dispatch.t, dispatch.d);
    return dispatch;
  }

  /**
   * Close a connection with a close frame, as Discord does when it ends one. The session stays to
   * be resumed, except after 4007 and 4009, which say that it is over.
   */
  closeConnection(code: number, options: { connId?: number; reason?: string } = {}): void {
    this.#close(this.#live(options.connId), code, options.reason ?? '');
  }

  /**
   * End a connection without a close frame, as a dropped network path does; with `reset` the
   * client's end sees the connection reset.
   */
  cutConnection(options: { connId?: number; reset?: boolean } = {}): void {
    const live = this.#live(options.connId);
    live.ending = true;
    if (options.reset === true) (live.raw as Socket).resetAndDestroy();
    else live.raw.destroy();
  }

  /**
   * Stop reading from a connection and writing to it: no acknowledgement, no dispatch, no close
   * handshake, as a peer behaves that is gone without the connection knowing. The stand-in no
   * longer notices when the client gives that connection up, so it stays listed as open. What
   * happens meanwhile still goes into the session's log, for a resume to replay.
   */
  silence(connId?: number): void {
    const live = this.#live(connId);
    live.silent = true;
    live.raw.pause();
  }

  /**
   * Go on as before, but never answer a close frame of the client and never close the connection:
   * a peer that does not complete the closing handshake.
   */
  neverCompleteClose(connId?: number): void {
    const live = this.#live(connId);
    live.ws.close = (): void => {};
  }

  /** End a session: it can no longer be resumed. Without an id, every session. */
  invalidateSession(sessionId?: string): void {
    for (const session of this.#sessions.values()) {
      if (sessionId === undefined || session.id === sessionId) session.valid = false;
    }
  }

  // --------------------------------------------------------------------------- internals: waiting

  #changed(): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.check()) this.#waiters.delete(waiter);
    }
  }

  #live(connId?: number): Live {
    const live =
      connId === undefined
        ? this.#connections.findLast((candidate) => candidate.record.closedAt === undefined)
        : this.#connections[connId - 1];
    if (live === undefined) {
      throw new Error(`FakeDiscord: no open connection (asked for ${connId ?? 'the latest'})`);
    }
    return live;
  }

  #viewOf(session: Session): FakeSession {
    const view: FakeSession = {
      id: session.id,
      intents: session.intents,
      seq: session.seq,
      valid: session.valid,
      log: session.log,
    };
    if (session.live !== undefined) view.connId = session.live.record.id;
    return view;
  }

  // --------------------------------------------------------------------------- internals: the socket

  #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // From here on the socket is the stand-in's own: an error on it, such as a reset by a client
    // that gave up, would otherwise end the test process.
    socket.on('error', () => {});
    const url = new URL(req.url ?? '/', this.origin);
    const refuse = (why: string, status: number): void => {
      this.refusedUpgrades.push({ t: this.now(), url: req.url ?? '', why });
      socket.end(`HTTP/1.1 ${status} ${reasonOf(status)}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      this.#changed();
    };
    const scripted = this.#upgradeAnswers.shift();
    if (scripted === 'hang') {
      // Stays open until stop() destroys the socket.
      this.refusedUpgrades.push({ t: this.now(), url: req.url ?? '', why: 'left without an answer' });
      this.#changed();
      return;
    }
    if (scripted === 'reset') {
      this.refusedUpgrades.push({ t: this.now(), url: req.url ?? '', why: 'reset' });
      (socket as Socket).resetAndDestroy();
      this.#changed();
      return;
    }
    if (scripted !== undefined) {
      refuse(`status ${scripted.status}`, scripted.status);
      return;
    }
    // The stand-in speaks plain JSON and nothing else. documented: events/gateway (Connecting): the
    // encoding is json or etf, and compress asks for a compressed stream.
    const cannotPlay = url.searchParams.get('encoding') !== 'json' || url.searchParams.has('compress');
    if (this.requireGatewayQuery && cannotPlay) {
      refuse('the stand-in speaks encoding=json without compression only', 400);
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#onSocket(ws, socket, req, url));
  }

  #onSocket(ws: WebSocket, raw: Duplex, req: IncomingMessage, url: URL): void {
    const record: FakeConnection = {
      id: this.#connections.length + 1,
      openedAt: this.now(),
      url: req.url ?? '',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: headersOf(req),
    };
    const live: Live = {
      record,
      ws,
      raw,
      control: {
        id: record.id,
        url: record.url,
        send: (payload) => this.#send(live, payload),
        sendRaw: (data) => this.#sendRaw(live, data),
        close: (code, reason = '') => this.#close(live, code, reason),
        cut: () => this.cutConnection({ connId: record.id }),
      },
      ending: false,
      silent: false,
      sends: [],
    };
    this.#connections.push(live);
    ws.on('message', (data, isBinary) => {
      const bytes = Buffer.isBuffer(data)
        ? data
        : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
      this.#onFrame(live, bytes, isBinary);
    });
    ws.on('ping', (data) => {
      this.pings.push({ t: this.now(), connId: record.id });
      if (this.answerPings && !live.silent) ws.pong(data);
      this.#changed();
    });
    ws.on('close', (code) => this.#onClose(live, code));
    ws.on('error', () => {});
    this.#changed();
    // documented: topics/opcodes-and-status-codes: 4012 for an invalid version. The stand-in plays
    // version 10 and takes a missing version for an invalid one, where Discord would fall back to
    // a default no client should rely on.
    if (this.requireGatewayQuery && url.searchParams.get('v') !== String(API_VERSION)) {
      this.#close(live, CLOSE.INVALID_API_VERSION, 'Invalid API version.');
      return;
    }
    this.#chain(
      this.#connectHooks,
      (hook, next) => hook(live.control, next),
      () => {
        if (this.helloOnConnect && record.closedAt === undefined) this.sendHello(record.id);
      },
    );
  }

  /** Ask the hooks, the one registered last first; each may hand on to the one before it, and the first to `last`. */
  #chain<Hook>(hooks: Hook[], call: (hook: Hook, next: () => void) => void, last: () => void): void {
    const run = (index: number): void => {
      const hook = hooks[index];
      if (hook === undefined) {
        last();
        return;
      }
      let handedOn = false;
      call(hook, () => {
        if (handedOn) return;
        handedOn = true;
        run(index - 1);
      });
    };
    run(hooks.length - 1);
  }

  #send(live: Live, payload: unknown): void {
    if (live.silent || live.ws.readyState !== live.ws.OPEN) return;
    const text = JSON.stringify(payload);
    const fields = isRecord(payload) ? payload : {};
    const bytes = Buffer.from(text);
    // What is no number of at least one means one frame.
    const asked = Math.floor(this.framesPerPayload);
    const frames = asked >= 1 ? Math.min(asked, bytes.length) : 1;
    const record: FakeSentFrame = {
      t: this.now(),
      connId: live.record.id,
      op: typeof fields.op === 'number' ? fields.op : undefined,
      name: typeof fields.t === 'string' ? fields.t : null,
      s: typeof fields.s === 'number' ? fields.s : null,
      d: fields.d,
      bytes: bytes.length,
    };
    this.sent.push(record);
    if (frames <= 1) {
      live.ws.send(text);
      return;
    }
    record.frames = frames;
    // The parts are of one size, and the last one takes what is left over.
    const size = Math.floor(bytes.length / frames);
    for (let part = 0; part < frames; part += 1) {
      const last = part === frames - 1;
      const piece = bytes.subarray(part * size, last ? bytes.length : (part + 1) * size);
      live.ws.send(piece, { binary: false, fin: last });
    }
  }

  /** Send something that is no payload: recorded with what was sent as its data, and no opcode. */
  #sendRaw(live: Live, data: string | Uint8Array): void {
    if (live.silent || live.ws.readyState !== live.ws.OPEN) return;
    this.sent.push({
      t: this.now(),
      connId: live.record.id,
      op: undefined,
      name: null,
      s: null,
      d: data,
      bytes: typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength,
    });
    live.ws.send(data);
  }

  #close(live: Live, code: number, reason: string): void {
    live.ending = true;
    if (closesSession(code) && live.session !== undefined) live.session.valid = false;
    live.ws.close(code, reason);
  }

  #onClose(live: Live, code: number): void {
    live.record.closedAt = this.now();
    live.record.closeCode = code;
    live.record.closedBy = live.ending ? 'stand-in' : 'client';
    const session = live.session;
    if (session !== undefined && session.live === live) {
      delete session.live;
      // documented: events/gateway (Initiating a Disconnect): closing with 1000 or 1001 ends the
      // session; any other code, or no code, leaves it to be resumed.
      if (!live.ending && (code === 1000 || code === 1001)) session.valid = false;
    }
    this.#changed();
  }

  #tokenKind(token: unknown): TokenKind {
    if (token === undefined || token === null || token === '') return 'none';
    return token === this.botToken ? 'bot' : 'other';
  }

  #onFrame(live: Live, data: Buffer, binary: boolean): void {
    const raw = binary ? '' : data.toString('utf8');
    const json = binary ? undefined : parseJson(raw);
    const frame: FakeFrame = {
      t: this.now(),
      connId: live.record.id,
      op: isRecord(json) && typeof json.op === 'number' ? json.op : undefined,
      d: isRecord(json) ? json.d : undefined,
      text: raw,
      bytes: data.byteLength,
      binary,
    };
    // The one place of a frame where a token belongs: a record says which one it was.
    const carriesToken = frame.op === OP.IDENTIFY || frame.op === OP.RESUME;
    if (carriesToken && isRecord(json) && isRecord(json.d) && 'token' in json.d) {
      frame.tokenKind = this.#tokenKind(json.d.token);
      frame.d = { ...json.d, token: `<${frame.tokenKind}-token>` };
      frame.text = JSON.stringify({ ...json, d: frame.d });
    }
    this.frames.push(frame);
    this.#changed();
    this.#chain(
      this.#frameHooks,
      (hook, next) => hook(frame, live.control, next),
      () => {
        this.#act(live, frame, isRecord(json) ? json.d : undefined);
        this.#changed();
      },
    );
  }

  /** The stand-in's own answer to a frame of the client. `d` is the frame's data as it was sent. */
  #act(live: Live, frame: FakeFrame, d: unknown): void {
    if (live.record.closedAt !== undefined || live.ending) return;
    // documented: events/gateway (Sending Events): a payload is JSON of at most 4096 bytes, else 4002.
    if (frame.op === undefined || frame.bytes > this.world.limits.gatewayPayloadBytes) {
      this.#close(live, CLOSE.DECODE_ERROR, 'Decode error.');
      return;
    }
    if (this.sendLimit !== undefined) {
      const now = this.world.now();
      const since = now - this.sendLimit.windowMs;
      live.sends = [...live.sends.filter((at) => at > since), now];
      if (live.sends.length > this.sendLimit.limit) {
        this.#close(live, CLOSE.RATE_LIMITED, 'Rate limited.');
        return;
      }
    }
    switch (frame.op) {
      case OP.HEARTBEAT: {
        this.heartbeats.push({
          t: frame.t,
          connId: live.record.id,
          seq: d,
          acknowledged: this.ackHeartbeats,
        });
        // documented: events/gateway-events (Payload Structure): `s` and `t` are null where the
        // opcode is not 0. recalled, to be measured: that the acknowledgement carries them, and a
        // `d` of null; the example of events/gateway (Example Heartbeat ACK) shows the opcode alone.
        if (this.ackHeartbeats) this.#send(live, { t: null, s: null, op: OP.HEARTBEAT_ACK, d: null });
        return;
      }
      case OP.IDENTIFY:
        this.#identify(live, frame, d);
        return;
      case OP.RESUME:
        this.#resume(live, frame, d);
        return;
      case OP.PRESENCE_UPDATE:
      case OP.VOICE_STATE_UPDATE:
      case OP.REQUEST_GUILD_MEMBERS:
      case OP.REQUEST_SOUNDBOARD_SOUNDS:
      case OP.REQUEST_CHANNEL_INFO:
        // Taken and not acted on. documented: topics/opcodes-and-status-codes: 4003 for a payload before Identify.
        if (live.session === undefined) this.#close(live, CLOSE.NOT_AUTHENTICATED, 'Not authenticated.');
        return;
      default:
        this.#close(live, CLOSE.UNKNOWN_OPCODE, 'Unknown opcode.');
    }
  }

  /** Play a scripted answer to an Identify or a Resume. */
  #play(live: Live, answer: HandshakeAnswer, record: FakeIdentify | FakeResume): void {
    if (answer === 'unanswered') return;
    if ('close' in answer) {
      record.outcome = 'closed';
      record.closeCode = answer.close;
      this.#close(live, answer.close, answer.reason ?? '');
      return;
    }
    if ('invalidSession' in answer) {
      record.outcome = 'invalid_session';
      this.#send(live, { t: null, s: null, op: OP.INVALID_SESSION, d: answer.invalidSession });
      return;
    }
    this.sendReconnect(live.record.id);
  }

  #refuse(live: Live, record: FakeIdentify | FakeResume, code: number, reason: string): void {
    record.outcome = 'closed';
    record.closeCode = code;
    this.#close(live, code, reason);
  }

  /**
   * documented: events/gateway (Identifying, Gateway Intents, Rate Limiting) and
   * topics/opcodes-and-status-codes: 4005 for a second Identify, 4004 for a wrong token, 4013 for
   * intents that are no intents, 4014 for a privileged intent that is not switched on, 4010 for a
   * shard that cannot be; Invalid Session for a second Identify within five seconds; then READY
   * and, for a session with the guilds intent, GUILD_CREATE.
   * guess: every Identify that carries the bot's token on a connection without a session takes a
   * session start while one is left, whatever the answer is: READY, a refusal for its intents or its
   * shard, Invalid Session, or what a test scripted; an Identify with none left resets the token,
   * which the documentation says of the thousandth in a day; and the only shard there is for a bot
   * in one server is [0, 1].
   */
  #identify(live: Live, frame: FakeFrame, d: unknown): void {
    const data = isRecord(d) ? d : {};
    const record: FakeIdentify = {
      t: frame.t,
      connId: live.record.id,
      tokenKind: frame.tokenKind ?? 'none',
      intents: data.intents,
      properties: data.properties,
      outcome: 'unanswered',
      sessionStartsLeft: this.sessionStartLimit.remaining,
    };
    if ('shard' in data) record.shard = data.shard;
    if ('compress' in data) record.compress = data.compress;
    if ('large_threshold' in data) record.largeThreshold = data.large_threshold;
    if ('presence' in data) record.presence = data.presence;
    this.identifies.push(record);
    // The start is taken before the answer is chosen: an answer a test scripted costs what the
    // stand-in's own costs.
    const startLeft = this.#starts.remaining > 0;
    if (record.tokenKind === 'bot' && live.session === undefined && startLeft) {
      this.#starts.remaining -= 1;
      record.sessionStartsLeft = this.#starts.remaining;
    }
    const scripted = this.#identifyAnswers.shift();
    if (scripted !== undefined) {
      this.#play(live, scripted, record);
      return;
    }
    if (live.session !== undefined) {
      this.#refuse(live, record, CLOSE.ALREADY_AUTHENTICATED, 'Already authenticated.');
      return;
    }
    if (record.tokenKind !== 'bot') {
      this.#refuse(live, record, CLOSE.AUTHENTICATION_FAILED, 'Authentication failed.');
      return;
    }
    if (!startLeft) {
      this.#resetToken();
      this.#refuse(live, record, CLOSE.AUTHENTICATION_FAILED, 'Authentication failed.');
      return;
    }
    const intents = data.intents;
    if (
      typeof intents !== 'number' ||
      !Number.isInteger(intents) ||
      intents < 0 ||
      (intents & ~ALL_INTENTS) !== 0
    ) {
      this.#refuse(live, record, CLOSE.INVALID_INTENTS, 'Invalid intent(s).');
      return;
    }
    if ((intents & PRIVILEGED_INTENTS & ~this.world.privilegedIntents) !== 0) {
      this.#refuse(live, record, CLOSE.DISALLOWED_INTENTS, 'Disallowed intent(s).');
      return;
    }
    const shard = data.shard;
    if (shard !== undefined && !(Array.isArray(shard) && shard[0] === 0 && shard[1] === 1)) {
      this.#refuse(live, record, CLOSE.INVALID_SHARD, 'Invalid shard.');
      return;
    }
    const now = this.world.now();
    if (now - this.#lastIdentifyAt < this.identifyWindowMs) {
      this.#play(live, { invalidSession: false }, record);
      return;
    }
    this.#lastIdentifyAt = now;
    const session: Session = {
      id: opaqueId(`session ${this.#sessions.size + 1} of port ${this.#port}`),
      intents,
      seq: 0,
      valid: true,
      log: [],
    };
    if (shard !== undefined) session.shard = shard;
    this.#sessions.set(session.id, session);
    this.#attach(live, session);
    record.outcome = 'ready';
    record.sessionId = session.id;
    // documented: events/gateway-events (Ready): the fields. The guilds start out unavailable, and
    // the application "Contains `id`, `flags`, and `flags_new`".
    this.#deliver(session, {
      t: 'READY',
      d: {
        v: API_VERSION,
        user: this.world.botUserJson(),
        guilds: [{ id: IDS.guild, unavailable: true }],
        session_id: session.id,
        resume_gateway_url: this.resumeGatewayUrl ?? this.resumeAddress,
        ...(shard === undefined ? {} : { shard }),
        application: { id: IDS.application, ...this.world.applicationFlagsJson() },
        _trace: ['stand-in'],
      },
    });
    if ((intents & INTENT.GUILDS) !== 0)
      this.#deliver(session, { t: 'GUILD_CREATE', d: this.world.guildCreateJson() });
  }

  /**
   * documented: events/gateway (Resuming) and events/gateway-events (Resume, Invalid Session): the
   * missed dispatches in order, then RESUMED; Invalid Session with false for a session that can no
   * longer be resumed; topics/opcodes-and-status-codes: 4007 for a sequence number the session never
   * had, after which a new session is to be started.
   * recalled, to be measured: 4004 for a wrong token in a Resume, 4005 for a Resume on a connection
   * that has a session already, and that RESUMED takes the next sequence number.
   */
  #resume(live: Live, frame: FakeFrame, d: unknown): void {
    const data = isRecord(d) ? d : {};
    const record: FakeResume = {
      t: frame.t,
      connId: live.record.id,
      tokenKind: frame.tokenKind ?? 'none',
      sessionId: data.session_id,
      seq: data.seq,
      outcome: 'unanswered',
    };
    this.resumes.push(record);
    const session = this.#sessions.get(typeof data.session_id === 'string' ? data.session_id : '');
    const scripted = this.#resumeAnswers.shift();
    if (scripted !== undefined) {
      // An answer that says the session is over ends it, as the same answer of the stand-in's own does.
      if (session !== undefined && saysSessionIsOver(scripted)) session.valid = false;
      this.#play(live, scripted, record);
      return;
    }
    if (live.session !== undefined) {
      this.#refuse(live, record, CLOSE.ALREADY_AUTHENTICATED, 'Already authenticated.');
      return;
    }
    if (record.tokenKind !== 'bot') {
      this.#refuse(live, record, CLOSE.AUTHENTICATION_FAILED, 'Authentication failed.');
      return;
    }
    if (session === undefined || !session.valid) {
      this.#play(live, { invalidSession: false }, record);
      return;
    }
    const seq = data.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq > session.seq) {
      session.valid = false;
      this.#refuse(live, record, CLOSE.INVALID_SEQ, 'Invalid seq.');
      return;
    }
    this.#attach(live, session);
    const missed = session.log.filter((entry) => entry.s > seq);
    for (const entry of missed) this.#send(live, { t: entry.t, s: entry.s, op: OP.DISPATCH, d: entry.d });
    record.outcome = 'resumed';
    record.replayed = missed.length;
    this.#deliver(session, { t: 'RESUMED', d: { _trace: ['stand-in'] } });
  }

  /** Put a session on a connection. guess: a connection that still holds the session is closed with 4000. */
  #attach(live: Live, session: Session): void {
    const older = session.live;
    session.live = live;
    live.session = session;
    live.record.sessionId = session.id;
    if (older !== undefined && older !== live) {
      delete older.session;
      this.#close(older, CLOSE.UNKNOWN_ERROR, 'Another connection took the session.');
    }
  }

  /** Give a session its next dispatch: into its log, and onto its connection when it has one. */
  #deliver(session: Session, dispatch: FakeDispatch): void {
    session.seq += 1;
    const entry = { s: session.seq, t: dispatch.t, d: dispatch.d };
    session.log.push(entry);
    if (session.live !== undefined)
      this.#send(session.live, { t: entry.t, s: entry.s, op: OP.DISPATCH, d: entry.d });
  }

  #dispatchTo(session: Session, dispatch: FakeDispatch): void {
    let outgoing: FakeDispatch[] = [dispatch];
    for (const hook of this.#dispatchHooks) {
      outgoing = outgoing.flatMap((each) => {
        const changed = hook(each, this.#viewOf(session));
        if (changed === undefined) return [each];
        if (changed === null) return [];
        return Array.isArray(changed) ? changed : [changed];
      });
    }
    for (const each of outgoing) this.#deliver(session, each);
  }

  #onWorldEvent(event: WorldEvent): void {
    for (const session of this.#sessions.values()) {
      if (!session.valid) continue;
      const d = event.for(session.intents);
      if (d !== undefined) this.#dispatchTo(session, { t: event.t, d });
    }
  }

  /**
   * documented: events/gateway (Identifying): beyond the limit of session starts "all active
   * sessions for the app will be terminated, the bot token will be reset". guess: the sessions'
   * connections are closed with 4004.
   */
  #resetToken(): void {
    this.tokenWasReset = true;
    this.botToken = [BOT_TOKEN_PARTS[0], 'RESET0', randomBytes(27).toString('base64url')].join('.');
    for (const session of this.#sessions.values()) {
      session.valid = false;
      if (session.live !== undefined)
        this.#close(session.live, CLOSE.AUTHENTICATION_FAILED, 'Authentication failed.');
    }
  }

  // --------------------------------------------------------------------------- internals: HTTP

  #onRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      this.#serve(req, res, Buffer.concat(chunks)).catch((error: unknown) => {
        this.failures.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
  }

  async #serve(req: IncomingMessage, res: ServerResponse, raw: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    if (url.pathname === '/barrier') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    const request = await this.#record(req, url, raw);
    res.on('close', () => {
      if (res.writableFinished || request.responded === 'reset' || request.responded === 'cut') return;
      request.abandonedAt = this.now();
      this.#changed();
    });
    this.#changed();
    const held = this.#held.findIndex((entry) => fits(entry.route, request));
    if (held >= 0) await this.#held.splice(held, 1)[0]?.released;
    let response: FakeResponse;
    try {
      response = await this.#answer(request);
    } catch (error) {
      if (error instanceof DiscordRefusal) {
        // A responder of a test may use the model: what the model refuses is answered as a refusal.
        response = { status: error.status, json: error.body };
      } else {
        this.failures.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
        response = { status: 500, json: { message: '500: the stand-in itself failed', code: 0 } };
      }
    }
    this.#respond(req, res, request, response);
    this.#changed();
  }

  async #record(req: IncomingMessage, url: URL, raw: Buffer): Promise<FakeRequest> {
    const method = (req.method ?? 'GET').toUpperCase();
    const underBase = url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`);
    const path = underBase ? url.pathname.slice(API_PREFIX.length) || '/' : url.pathname;
    const headers = headersOf(req);
    const authorization = headers.authorization ?? '';
    delete headers.authorization;
    const space = authorization.indexOf(' ');
    const contentType = headers['content-type'] ?? '';
    const parsed = await parseBody(contentType, raw);
    const request: FakeRequest = {
      t: this.now(),
      method,
      path,
      inApi: underBase,
      url: req.url ?? '',
      query: Object.fromEntries(url.searchParams),
      route: '',
      params: {},
      headers,
      authScheme: space < 0 ? '' : authorization.slice(0, space),
      tokenKind: this.#tokenKind(space < 0 ? authorization : authorization.slice(space + 1)),
      contentType,
      rawBody: raw.toString('utf8'),
      bytes: raw.byteLength,
      body: parsed.body,
      form: parsed.form,
      files: parsed.files,
    };
    if (parsed.problem !== undefined) request.bodyProblem = parsed.problem;
    const own = this.#routes.find((entry) => fits(entry.route, request));
    if (own !== undefined) {
      request.route = own.route;
      request.params = routeParams(own.route, request) ?? {};
    }
    this.requests.push(request);
    return request;
  }

  async #answer(request: FakeRequest): Promise<FakeResponse> {
    const scripted = this.#scripts.findIndex((entry) => fits(entry.route, request));
    const registered = (): Promise<FakeResponse> => this.#registered(request, this.#handlers.length - 1);
    if (scripted < 0) return registered();
    const [entry] = this.#scripts.splice(scripted, 1);
    return entry === undefined ? registered() : entry.responder(request, registered);
  }

  /** The answer of the registration at `from` or the nearest one before it that fits; the stand-in's own when none does. */
  async #registered(request: FakeRequest, from: number): Promise<FakeResponse> {
    for (let index = from; index >= 0; index -= 1) {
      const entry = this.#handlers[index];
      if (entry === undefined || !fits(entry.route, request)) continue;
      return entry.responder(request, () => this.#registered(request, index - 1));
    }
    return this.#own(request);
  }

  /** The stand-in's own answer: who may ask, how often, and what the model says. */
  #own(request: FakeRequest): FakeResponse {
    const notFound: FakeResponse = { status: 404, json: { message: '404: Not Found', code: 0 } };
    if (!request.inApi) return this.#file(request) ?? notFound;
    // documented: reference (User Agent): a request without a valid one "may be blocked".
    if (this.requireUserAgent && !USER_AGENT.test(request.headers['user-agent'] ?? '')) {
      return answers.error(JSON_ERRORS[40333].status, 40333);
    }
    const entry = this.#routes.find((candidate) => candidate.route === request.route);
    // documented: topics/opcodes-and-status-codes (HTTP): 401 when the Authorization header is missing or invalid.
    const authorized = request.authScheme === 'Bot' && request.tokenKind === 'bot';
    if (entry?.open !== true && !authorized)
      return { status: 401, json: { message: '401: Unauthorized', code: 0 } };
    const limited = this.#countAgainstLimits(request);
    if ('status' in limited) return limited;
    if (entry === undefined) {
      // documented: topics/opcodes-and-status-codes (HTTP): 405 for a method the location does not take.
      const otherMethod = this.#routes.some((candidate) =>
        fits(candidate.route.replace(/^\S+/, '*'), request),
      );
      const answer = otherMethod
        ? { status: 405, json: { message: '405: Method Not Allowed', code: 0 } }
        : notFound;
      return { ...answer, headers: limited.headers };
    }
    let response: FakeResponse;
    try {
      // documented: resources/message (Create Message): a request of at most 25 MiB. recalled, to be measured: 40005 beyond it.
      if (request.bytes > this.world.limits.requestBytes) throw refusal(40005);
      // documented: reference (Content Type) and topics/opcodes-and-status-codes: 50109 for a body that is no JSON, 50035 for no form.
      if (request.bodyProblem === 'json') throw refusal(50109);
      if (request.bodyProblem !== undefined) throw refusal(50035);
      response = entry.handle(request);
    } catch (error) {
      if (!(error instanceof DiscordRefusal)) throw error;
      response = { status: error.status, json: error.body };
    }
    return { ...response, headers: { ...limited.headers, ...response.headers } };
  }

  /**
   * The file of an attachment, at the address a message names it by. recalled, to be measured: the
   * host of Discord's files asks for no credential.
   */
  #file(request: FakeRequest): FakeResponse | undefined {
    const id = /^\/attachments\/[^/]+\/([^/]+)\/[^/]+$/.exec(request.path)?.[1];
    const attachment = request.method === 'GET' && id !== undefined ? this.world.attachment(id) : undefined;
    if (attachment === undefined) return undefined;
    return { status: 200, headers: { 'content-type': attachment.contentType }, bytes: attachment.bytes };
  }

  /**
   * Count a request against the limit on all requests and against the bucket of its route, and
   * say what the rate-limit headers of its answer are, or answer it with a 429.
   *
   * documented: topics/rate-limits: the headers; a bucket is counted for each top-level resource
   * (a channel, a guild, a webhook with its token) apart, and its name does not include that
   * resource; the routes of interactions are not bound to the limit on all requests.
   * guess: an interaction is a resource of its own in the same way.
   */
  #countAgainstLimits(request: FakeRequest): FakeResponse | { headers: Record<string, string> } {
    const now = this.world.now();
    const windowOf = (key: string, bucket: Bucket): { count: number; resetAt: number } => {
      let window = this.#windows.get(key);
      if (window === undefined || window.resetAt <= now) {
        window = { count: 0, resetAt: now + bucket.windowMs };
        this.#windows.set(key, window);
      }
      window.count += 1;
      return window;
    };
    const ofInteraction = /^\/(interactions|webhooks)\//.test(request.path);
    if (this.globalLimit !== undefined && !ofInteraction) {
      const window = windowOf('all requests', this.globalLimit);
      if (window.count > this.globalLimit.limit) {
        return answers.rateLimited({ scope: 'global', retryAfter: (window.resetAt - now) / 1000 });
      }
    }
    const set = this.#buckets.findLast((entry) => fits(entry.route, request));
    const name = set?.route ?? (request.route === '' ? `${request.method} ${request.path}` : request.route);
    const bucket = set?.bucket ?? this.defaultBucket;
    const resource =
      /^\/(?:channels|guilds)\/([^/]+)/.exec(request.path)?.[1] ??
      /^\/(?:interactions|webhooks)\/([^/]+\/[^/]+)/.exec(request.path)?.[1] ??
      '';
    const window = windowOf(`${name} of ${resource}`, bucket);
    const resetAfter = Math.max(0, window.resetAt - now) / 1000;
    const id = createHash('md5').update(name).digest('hex');
    if (window.count > bucket.limit) {
      return answers.rateLimited({
        scope: 'user',
        retryAfter: resetAfter,
        limit: bucket.limit,
        bucket: id,
        now,
      });
    }
    return {
      headers: {
        'x-ratelimit-limit': String(bucket.limit),
        'x-ratelimit-remaining': String(bucket.limit - window.count),
        'x-ratelimit-reset': (window.resetAt / 1000).toFixed(3),
        'x-ratelimit-reset-after': resetAfter.toFixed(3),
        'x-ratelimit-bucket': id,
      },
    };
  }

  #respond(req: IncomingMessage, res: ServerResponse, request: FakeRequest, response: FakeResponse): void {
    if (response.reset === true) {
      request.responded = 'reset';
      (req.socket as Socket).resetAndDestroy();
      return;
    }
    if (response.hang === true) {
      // Stays open until the client gives up or stop() destroys the socket.
      request.responded = 'hung';
      return;
    }
    const status = response.status ?? 200;
    const headers: Record<string, string> = {};
    let payload = Buffer.alloc(0);
    if (response.json !== undefined) {
      headers['content-type'] = 'application/json';
      payload = Buffer.from(JSON.stringify(response.json), 'utf8');
    } else if (response.text !== undefined) {
      headers['content-type'] = 'text/html; charset=utf-8';
      payload = Buffer.from(response.text, 'utf8');
    } else if (response.bytes !== undefined) {
      payload = Buffer.from(response.bytes);
    }
    Object.assign(headers, response.headers);
    const dated = Object.keys(headers).some((name) => name.toLowerCase() === 'date');
    const date = this.sendsDate && !dated ? httpDate(this.world.now()) : undefined;
    if (date !== undefined) headers.date = date;
    // The server of Node would name the time of this machine where the stand-in names none.
    res.sendDate = false;
    request.response = { status, headers, body: response.json ?? response.text ?? response.bytes };
    if (response.cutAfter !== undefined) {
      request.responded = 'cut';
      res.writeHead(status, { ...headers, 'content-length': String(payload.byteLength) });
      res.write(payload.subarray(0, response.cutAfter), () => req.socket.destroy());
      return;
    }
    request.responded = status;
    res.writeHead(status, headers).end(payload);
  }

  // --------------------------------------------------------------------------- internals: the routes

  #defineRoutes(): void {
    const world = this.world;
    const bot = world.bot;
    const route = (name: string, handle: (request: FakeRequest) => FakeResponse, open = false): void => {
      this.#routes.push({ route: name, open, handle });
    };
    const ok = (json: unknown, status = 200): FakeResponse => ({ status, json });
    const param = (request: FakeRequest, name: string): string => request.params[name] ?? '';
    const guild = (request: FakeRequest): void => {
      if (param(request, 'guild') !== IDS.guild) throw refusal(10004);
    };
    /** documented: resources/message (Create Reaction): the emoji stands percent-encoded in the path. */
    const emoji = (request: FakeRequest): string => {
      try {
        return decodeURIComponent(param(request, 'emoji'));
      } catch {
        throw refusal(10014);
      }
    };
    const gatewayUrl = (): string => this.gatewayUrl ?? this.gatewayAddress;

    // ---- the gateway, the bot, its application, its server
    // documented: events/gateway (Get Gateway, Get Gateway Bot).
    route(ROUTES.gateway, () => ok({ url: gatewayUrl() }), true);
    route(ROUTES.gatewayBot, () =>
      ok({ url: gatewayUrl(), shards: 1, session_start_limit: this.sessionStartLimit }),
    );
    // documented: resources/user (Get Current User, Get Current User Guilds, Create DM).
    route(ROUTES.currentUser, () => ok(world.botUserJson()));
    route(ROUTES.currentUserGuilds, (request) => {
      const full = world.guildJson(isTrue(request.query.with_counts));
      const partial: Json = {
        id: full.id,
        name: full.name,
        icon: null,
        banner: null,
        owner: false,
        permissions: '0',
        features: [],
      };
      for (const count of ['approximate_member_count', 'approximate_presence_count']) {
        if (count in full) partial[count] = full[count];
      }
      return ok([partial]);
    });
    route(ROUTES.createDm, (request) => {
      const recipient = bodyOf(request).recipient_id;
      const known = typeof recipient === 'string' && world.users.get(recipient);
      if (known === undefined || known === false || known.bot) throw refusal(50033);
      return ok(world.channelJson(world.dmWith(known.id)));
    });
    // documented: resources/application (Get Current Application).
    route(ROUTES.currentApplication, () => ok(world.applicationJson()));
    // documented: resources/guild (Get Guild, Get Guild Channels, List Active Guild Threads).
    route(ROUTES.guild, (request) => {
      guild(request);
      return ok(world.guildJson(isTrue(request.query.with_counts)));
    });
    route(ROUTES.guildChannels, (request) => {
      guild(request);
      return ok(world.guildChannels().map((channel) => world.channelJson(channel)));
    });
    route(ROUTES.activeThreads, (request) => {
      guild(request);
      // documented: resources/guild (List Active Guild Threads): ordered by id, the highest first.
      const active = world
        .threads()
        .filter((thread) => !thread.archived)
        .sort((one, other) => (BigInt(one.id) < BigInt(other.id) ? 1 : -1));
      return ok({
        threads: active.map((thread) => world.channelJson(thread)),
        members: active
          .filter((thread) => thread.members.has(bot.id))
          .map((thread) => world.threadMemberJson(thread, bot.id)),
      });
    });

    // ---- channels and threads
    // documented: resources/channel (Get Channel, Modify Channel, Trigger Typing Indicator, the thread routes).
    route(ROUTES.channel, (request) =>
      ok(world.channelWithMember(world.channelOrRefuse(param(request, 'channel')))),
    );
    route(ROUTES.modifyChannel, (request) =>
      ok(world.channelWithMember(world.modifyChannel(param(request, 'channel'), bot, bodyOf(request)))),
    );
    route(ROUTES.typing, (request) => {
      world.typing(param(request, 'channel'), bot);
      return NO_CONTENT;
    });
    route(ROUTES.startThread, (request) => {
      const { thread, first } = world.startThread(
        param(request, 'channel'),
        bot,
        bodyOf(request),
        request.files,
      );
      const json = world.channelWithMember(thread);
      return ok(first === undefined ? json : { ...json, message: world.messageJson(first) }, 201);
    });
    route(ROUTES.threadMembers, (request) => {
      const thread = world.channelOrRefuse(param(request, 'channel'));
      return ok([...thread.members.keys()].map((id) => world.threadMemberJson(thread, id)));
    });
    route(ROUTES.joinThread, (request) => {
      world.addThreadMember(param(request, 'channel'), bot.id, bot);
      return NO_CONTENT;
    });
    route(ROUTES.leaveThread, (request) => {
      world.removeThreadMember(param(request, 'channel'), bot.id);
      return NO_CONTENT;
    });
    route(ROUTES.threadMember, (request) => {
      const thread = world.channelOrRefuse(param(request, 'channel'));
      // documented: resources/channel (Get Thread Member): 404 for somebody who is no member. recalled, to be measured: code 10007.
      if (!thread.members.has(param(request, 'user'))) throw refusal(10007);
      return ok(world.threadMemberJson(thread, param(request, 'user')));
    });
    route(ROUTES.addThreadMember, (request) => {
      world.addThreadMember(param(request, 'channel'), param(request, 'user'), bot);
      return NO_CONTENT;
    });
    route(ROUTES.removeThreadMember, (request) => {
      // documented: resources/channel (Remove Thread Member): needs MANAGE_THREADS.
      if (!world.botManagesThreads) throw refusal(50013);
      world.removeThreadMember(param(request, 'channel'), param(request, 'user'));
      return NO_CONTENT;
    });

    // ---- messages
    // documented: resources/message (Get Channel Messages, Get Channel Message, Create, Edit and Delete Message, Create Reaction).
    route(ROUTES.messages, (request) => {
      const query: { limit?: number; before?: string; after?: string; around?: string } = {};
      if (request.query.limit !== undefined) query.limit = Number(request.query.limit);
      for (const edge of ['before', 'after', 'around'] as const) {
        const id = request.query[edge];
        if (id !== undefined && /^\d+$/.test(id)) query[edge] = id;
      }
      return ok(
        world.listMessages(param(request, 'channel'), query).map((message) => world.messageForBot(message)),
      );
    });
    route(ROUTES.createMessage, (request) =>
      ok(
        world.messageJson(
          world.createMessage(param(request, 'channel'), bot, bodyOf(request), request.files),
        ),
      ),
    );
    route(ROUTES.message, (request) => {
      world.channelOrRefuse(param(request, 'channel'));
      return ok(
        world.messageForBot(world.messageOrRefuse(param(request, 'channel'), param(request, 'message'))),
      );
    });
    route(ROUTES.editMessage, (request) =>
      ok(
        world.messageJson(
          world.editMessage(
            param(request, 'channel'),
            param(request, 'message'),
            bot,
            bodyOf(request),
            request.files,
          ),
        ),
      ),
    );
    route(ROUTES.deleteMessage, (request) => {
      world.deleteMessage(param(request, 'channel'), param(request, 'message'), bot);
      return NO_CONTENT;
    });
    route(ROUTES.startThreadFromMessage, (request) =>
      ok(
        world.channelWithMember(
          world.startThreadFromMessage(
            param(request, 'channel'),
            param(request, 'message'),
            bot,
            bodyOf(request),
          ),
        ),
        201,
      ),
    );
    route(ROUTES.createReaction, (request) => {
      world.react(param(request, 'channel'), param(request, 'message'), emoji(request), bot, true);
      return NO_CONTENT;
    });
    route(ROUTES.deleteOwnReaction, (request) => {
      world.react(param(request, 'channel'), param(request, 'message'), emoji(request), bot, false);
      return NO_CONTENT;
    });

    // ---- clicks
    // documented: interactions/receiving-and-responding (Create Interaction Response): 204, or with
    // with_response the interaction and what the answer made. The token in the path is the
    // credential: the page's own example sends no Authorization header.
    // recalled, to be measured: response_message_id names a message that was changed, as it names one that was made.
    route(
      ROUTES.interactionCallback,
      (request) => {
        const { interaction, message } = world.interactionCallback(
          param(request, 'interaction'),
          param(request, 'token'),
          bodyOf(request),
          request.files,
        );
        if (!isTrue(request.query.with_response)) return NO_CONTENT;
        const type = interaction.answered?.type;
        return ok({
          interaction: {
            id: interaction.id,
            type: INTERACTION_TYPE.MESSAGE_COMPONENT,
            ...(message === undefined ? {} : { response_message_id: message.id }),
          },
          resource: message === undefined ? { type } : { type, message: world.messageJson(message) },
        });
      },
      true,
    );
  }
}

/** Add an entry to a list of registrations, and return the function that takes it out again. */
function registered<Entry>(list: Entry[], entry: Entry): () => void {
  list.push(entry);
  return () => {
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
  };
}

function atLeast<Item>(items: Item[], count: number): Item[] | undefined {
  return items.length >= count ? items : undefined;
}

/**
 * A time as the `Date` header of an HTTP answer names it, in whole seconds: `Sun, 06 Nov 1994
 * 08:49:37 GMT`. Undefined for a time no date can say. documented: RFC 9110, 5.6.7.
 */
function httpDate(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toUTCString();
}

/** documented: topics/opcodes-and-status-codes (Gateway Close Event Codes): after 4007 and 4009 a new session is to be started. */
function closesSession(code: number): boolean {
  return code === CLOSE.INVALID_SEQ || code === CLOSE.SESSION_TIMED_OUT;
}

/** Whether an answer tells the client that its session is over: Invalid Session with false, or a close with such a code. */
function saysSessionIsOver(answer: HandshakeAnswer): boolean {
  if (answer === 'unanswered') return false;
  if ('invalidSession' in answer) return !answer.invalidSession;
  return 'close' in answer && closesSession(answer.close);
}

function headersOf(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers[name.toLowerCase()] = value;
    else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(', ');
  }
  return headers;
}
