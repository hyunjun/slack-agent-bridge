/**
 * The rules of the Discord gateway client, without I/O: a state and something that happened give
 * a new state and what is to be done about it. `discord-gateway.ts` owns the socket and the timers
 * and does what this says; nothing here opens, sends, waits or logs.
 *
 * Nothing in this file has met Discord. Every fact of Discord carries where it comes from:
 * "documented: <page>" names the page of Discord's developer documentation it was read on,
 * "recalled, to be measured" marks what no page says.
 *
 * ## The connection
 *
 * documented: events/gateway (Connecting, Sending Heartbeats, Identifying, Resuming) and
 * events/gateway-events (Identify, Resume, Heartbeat, Hello, Ready, Reconnect, Invalid Session).
 *
 * - A socket is opened to the address with `v=10&encoding=json` as its query, whatever query the
 *   address came with. With an address of its own (`address`) every socket goes there.
 * - Hello starts the heartbeat: the first one after the interval times a random part, then one
 *   every interval, each carrying the last sequence number of the session, or null. A Hello whose
 *   interval is no number, or shorter than `shortestHeartbeatMs`, ends the attempt.
 * - A heartbeat that was not acknowledged when the next one is due means a dead peer: the socket
 *   is ended at once and the session resumed. So a peer that stops answering is noticed within two
 *   intervals.
 * - A Heartbeat from the gateway is answered with one at once, on any socket that is not being
 *   closed; the next one is then due a whole interval later.
 * - On Hello the client sends Identify (the intents it was given and the properties `os`,
 *   `browser`, `device`) or Resume (the session and its last sequence number). The token is not
 *   part of what this file says: `send` with `token` tells the shell to put it in.
 * - The answer may take long. documented: events/gateway (Sending Heartbeats): in an outage "you
 *   should continue to send heartbeats and receive heartbeat ACKs. The Gateway will eventually
 *   respond and issue a session once it's able to". So an Identify or a Resume whose heartbeats
 *   are acknowledged is waited for, for `readyTimeoutMs`; a gateway that does not acknowledge
 *   either is a dead peer.
 * - READY starts a session, whenever it comes: its id, the address for a resume, and who the bot
 *   is. It is handed on like every dispatch. A READY that does not name the session, the bot's
 *   user and the application ends the client for good.
 * - Every other dispatch is handed on once: one whose sequence number is not above the last one
 *   of the session is dropped, also across a resume, and so is one without a name or a sequence
 *   number, and one that comes before READY.
 * - RESUMED after a Resume says that the session is connected again, whatever its sequence number.
 * - Reconnect, a lost connection and Invalid Session with true lead to a Resume on a new socket.
 *   It goes to the address READY named; when a socket to that address did not get as far as
 *   Hello, the next one goes to the address GET /gateway/bot handed out, and so in turns.
 * - Invalid Session with false ends the session. So do the close codes 4007 and 4009, and
 *   `RESUME_TRIES` Resumes of one session in a row that were sent and led to no RESUMED: a gateway
 *   that can be reached and does not take the session back will not take it back later.
 * - Without a session the client identifies, as "The budget of session starts" says.
 * - A close code that forbids a reconnect ends the client for good (`CLOSE_CODES`).
 *
 * recalled, to be measured: the wait of one to five seconds before an Identify that follows an
 * Invalid Session (older documentation said so; today's text does not).
 *
 * ## The budget of session starts
 *
 * documented: events/gateway (Identifying, Rate Limiting, Session Start Limit Object): 1,000
 * Identify calls in 24 hours, after which "all active sessions for the app will be terminated, the
 * bot token will be reset"; `max_concurrency` Identify requests in 5 seconds, beyond which the
 * answer is Invalid Session; a Resume is not counted.
 *
 * Before every Identify the client asks GET /gateway/bot and paces itself by what remains
 * (`SESSION_START_PACE`): with 900 or more it identifies at once, from 500 to 899 it waits 30
 * seconds first, from 100 to 499 five minutes, and below 100 it does not identify: it waits until
 * `reset_after` has passed and asks again. It keeps nothing across restarts: a process that is
 * started again asks again. Two Identifies of one process are at least `identifySpacingMs` apart;
 * a clock that was set back meanwhile makes that wait no longer than `identifySpacingMs`.
 *
 * ## One attempt after another
 *
 * An attempt that fails is repeated without end: GET /gateway/bot without an answer the client
 * can use (none in time, a failure other than `unauthorized`, an address the token must not
 * travel to, a limit that is no number), a socket that does not open or does not say Hello in
 * time, a Hello that is followed by no READY and no RESUMED in time, and a connection that ended
 * before it had been a connected one for `stableAfterMs`. The wait before the next attempt grows
 * with every failure in a row and has a random part: it lies between half of `reconnectMinMs`
 * doubled once per failure and the whole of it, never below `reconnectMinMs` (a second) and
 * never above `reconnectMaxMs`. A rate limit of GET /gateway/bot that says for how long is waited
 * out when that is longer. A connection that lasted is followed by the next attempt at once.
 *
 * ## What is said about the connection
 *
 * `connected` with whether the session was resumed; `reconnecting` while a connection is being
 * made; `retrying` once an attempt to make one has come to nothing; `waiting` with the time while
 * the budget of session starts makes the client wait; `ended` with the reason once it has ended
 * for good. The client starts out as `reconnecting`, and the same thing is never said twice in a
 * row. Nothing is said about a stop.
 *
 * An attempt has come to nothing when GET /gateway/bot gave no answer the client can use, and when
 * a socket brought no session: it did not open, said no Hello the client can keep, or was over or
 * silent before READY or RESUMED came. `retrying` holds through the attempts that follow, each
 * after its wait, until something else is said: that the client is connected, that it waits for
 * the budget, or that it has ended. A connection that was lost is no such attempt, however short
 * it lasted, and neither is an attempt the gateway itself answered by asking for the next one
 * (Reconnect, Invalid Session): `reconnecting` is said then, also after `retrying`.
 *
 * ## Stopping
 *
 * A socket on which the Identify or the Resume has gone out is closed with 1000, which ends the
 * session (documented: events/gateway, Initiating a Disconnect), and ended at once when the
 * gateway has not completed the close within `closeTimeoutMs`. Anything else is given up at once:
 * a question, a wait, a socket that has not said Hello. Nothing is taken from a socket that is
 * being closed.
 *
 * Pure: no I/O and no state between calls. `reduce` never changes the state it is given, and it
 * returns for every state and every input.
 */

import type { ChatErrorCode } from '../ports.ts';

// ----------------------------------------------------------------------------- numbers of the protocol

/** documented: reference (API Versioning): versions 9 and 10 are available; without one a deprecated version answers. */
export const GATEWAY_VERSION = 10;

/** documented: events/gateway (Connecting): the query of the address. No compression is asked for. */
export const GATEWAY_QUERY = `v=${GATEWAY_VERSION}&encoding=json`;

/** documented: topics/opcodes-and-status-codes (Gateway Opcodes): the eight a client without voice meets. */
export const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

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

/** Why the client ended for good: a person has to repair something before it can connect again. */
export type GatewayEndReason =
  /** Discord refused the token: close code 4004, or GET /gateway/bot answered `unauthorized`. */
  | 'token_refused'
  /** An intent of the Identify is not switched on for the application: close code 4014. */
  | 'intents_not_allowed'
  /** Another close code that forbids a reconnect: 4010, 4011, 4012 or 4013. */
  | 'close_code'
  /** The token could not be put into an Identify or a Resume: there was none to read, or it does not fit a payload. */
  | 'no_token'
  /** READY did not name the session, the bot's user and the application. */
  | 'no_identity';

/** What a close code means for the client: resume the session, start a new one, or end for good. */
export type CloseVerdict = 'resume' | 'new_session' | GatewayEndReason;

/**
 * documented: topics/opcodes-and-status-codes (Gateway Close Event Codes): every code of the
 * table. `resume` and `new_session` are the codes whose column "Reconnect" says true; 4007 and 4009
 * are the two whose explanation says to start a new session. The others say false: after one of
 * them the client ends for good.
 *
 * A code that is not in the table is `resume`, as is a connection that ended without a code
 * (documented: events/gateway, Resuming: "It's disconnected but doesn't receive any close code").
 * 4003 says that the session may have been invalidated: the Resume that follows costs nothing, and
 * the gateway answers it with Invalid Session when that is so.
 */
export const CLOSE_CODES: Readonly<Record<number, CloseVerdict>> = {
  4000: 'resume',
  4001: 'resume',
  4002: 'resume',
  4003: 'resume',
  4004: 'token_refused',
  4005: 'resume',
  4007: 'new_session',
  4008: 'resume',
  4009: 'new_session',
  4010: 'close_code',
  4011: 'close_code',
  4012: 'close_code',
  4013: 'close_code',
  4014: 'intents_not_allowed',
};

/** documented: events/gateway (Initiating a Disconnect): a close with 1000 or 1001 ends the session. */
export const CLOSE_ENDING_SESSION = 1000;

/**
 * Session starts and the wait before an Identify: the first row whose `atLeast` the remaining
 * starts reach. With fewer left than the last row asks for, the client does not identify before
 * the limit has reset. documented: events/gateway (Identifying): 1,000 Identify calls in 24 hours,
 * then the token is reset.
 *
 * Why these numbers: a service manager starts a daemon that died again every ten seconds, and
 * each start is an Identify. Paced like this, the first 100 starts of a day take 1,000 seconds at
 * the least, the next 400 take 30 seconds each and the 400 after them five minutes each: 133,000
 * seconds, which is more than the 86,400 of the day in which the limit resets. So a restart loop
 * can never use up the day, and never comes near the last hundred. Those are nobody's to spend:
 * what brought the count that low is still there, and the next Identify beyond the limit resets
 * the token.
 */
export const SESSION_START_PACE: readonly { atLeast: number; waitMs: number }[] = [
  { atLeast: 900, waitMs: 0 },
  { atLeast: 500, waitMs: 30_000 },
  { atLeast: 100, waitMs: 300_000 },
];

/**
 * How many Resumes in a row may be sent and lead to no RESUMED before the session is given up.
 * recalled, to be measured: how Discord answers the Resume of a session it no longer has, other
 * than with Invalid Session.
 */
export const RESUME_TRIES = 3;

/** The times of the client, in milliseconds. A test hands in smaller ones; the defaults are the rule. */
export type GatewayTiming = {
  /** How long GET /gateway/bot may take before the attempt counts as failed. */
  askTimeoutMs: number;
  /** How long a socket may take from being opened to Hello. */
  helloTimeoutMs: number;
  /** How long READY may take after an Identify, and RESUMED after a Resume. */
  readyTimeoutMs: number;
  /** How long the gateway may take to complete the close of a stop before the socket is ended. */
  closeTimeoutMs: number;
  /** The shortest wait before an attempt that follows a failed one. */
  reconnectMinMs: number;
  /** The longest wait before an attempt that follows a failed one. */
  reconnectMaxMs: number;
  /** How long a connection must have been a connected one for its loss not to count as a failure. */
  stableAfterMs: number;
  /** The wait before an Identify that follows an Invalid Session: a random time between the two. */
  invalidSessionWaitMs: { min: number; max: number };
  /** The least time between two Identifies of this client. */
  identifySpacingMs: number;
  /** What is added to `reset_after` before the limit is asked for again. */
  resetMarginMs: number;
  /** The shortest heartbeat interval a Hello may name. */
  shortestHeartbeatMs: number;
};

/**
 * - `readyTimeoutMs`: documented: events/gateway (Sending Heartbeats): a gateway that acknowledges
 *   heartbeats "will eventually respond and issue a session once it's able to". An Identify that
 *   is given up has cost a session start all the same, so the limit is the slowest pace of
 *   session starts: a gateway that acknowledges and never answers costs twelve of them an hour at
 *   the most. One that does not acknowledge either is given up within two heartbeat intervals.
 * - `reconnectMinMs`: an attempt after a failed one is never faster than a second.
 * - `reconnectMaxMs`: as long as the Slack adapter's longest wait between two attempts.
 * - `invalidSessionWaitMs`: recalled, to be measured (see the head of this file).
 * - `identifySpacingMs`: documented: events/gateway (Rate Limiting): `max_concurrency` Identify
 *   requests, which is 1 for a bot in few servers, in 5 seconds. Half a second more, because
 *   Discord's five seconds are counted on its own clock.
 * - `shortestHeartbeatMs`: documented: events/gateway (Rate Limiting): 120 payloads in 60 seconds
 *   on one connection. An interval below half a second would break that limit by itself, so a
 *   Hello that names one a second short is not believed.
 * - The others are this client's own patience; no page names a number for them.
 */
export const DEFAULT_TIMING: GatewayTiming = {
  askTimeoutMs: 30_000,
  helloTimeoutMs: 20_000,
  readyTimeoutMs: 300_000,
  closeTimeoutMs: 5_000,
  reconnectMinMs: 1_000,
  reconnectMaxMs: 15_000,
  stableAfterMs: 30_000,
  invalidSessionWaitMs: { min: 1_000, max: 5_000 },
  identifySpacingMs: 5_500,
  resetMarginMs: 1_000,
  shortestHeartbeatMs: 1_000,
};

// ----------------------------------------------------------------------------- what goes in and out

/** What a caller hears about the connection. */
export type GatewayConnection =
  /** A session is running. `resumed` is false for a new one: what happened since the last one ended was not sent. */
  | { state: 'connected'; resumed: boolean }
  /** No connection, and the client is making one. This is also where it starts. */
  | { state: 'reconnecting' }
  /**
   * No connection, and an attempt to make one has come to nothing: the client makes the next after
   * a wait, and goes on so.
   */
  | { state: 'retrying' }
  /**
   * No connection, and the client will not identify before `until` (epoch milliseconds), because
   * of the session starts that remain.
   */
  | { state: 'waiting'; until: number; remaining: number }
  /** The client ended for good. `closeCode` is there when a close code said so. */
  | { state: 'ended'; reason: GatewayEndReason; closeCode?: number };

/** Who the bot is, as READY says. documented: events/gateway-events (Ready): `user`, `application`. */
export type GatewayIdentity = { botUserId: string; applicationId: string };

/** One dispatch: the event's name, its sequence number in the session and its data as it arrived. */
export type GatewayDispatch = { t: string; s: number; d: unknown };

/**
 * What the client reads of the session start limit. documented: events/gateway (Session Start Limit
 * Object): `remaining`, and `reset_after`, which is in milliseconds.
 */
export type SessionStarts = { remaining: number; resetAfterMs: number };

/**
 * What GET /gateway/bot answered, as far as the client needs it: the `url` and the
 * `session_start_limit` of the answer, or the code its failure maps to. `retryAfterMs` counts with
 * `rate_limited` only.
 */
export type GatewayBotAnswer =
  | { ok: true; url: string; sessionStartLimit: SessionStarts }
  | { ok: false; code: ChatErrorCode; retryAfterMs?: number };

export type TimerName = 'heartbeat' | 'phase';

/** Something that happened. Sockets and questions are told apart by the number `reduce` gave them. */
export type GatewayInput =
  | { type: 'start' }
  | { type: 'stop' }
  /** GET /gateway/bot was answered, or failed. */
  | { type: 'answer'; ask: number; answer: GatewayBotAnswer }
  | { type: 'timer'; name: TimerName }
  /** The socket is open: the handshake of the WebSocket protocol is done. */
  | { type: 'opened'; socket: number }
  /** A text frame arrived. */
  | { type: 'text'; socket: number; text: string }
  /** The socket is over. `code` is the close code, 1006 when the connection ended without one. */
  | { type: 'closed'; socket: number; code: number }
  /** The shell could not put the token into a payload it was told to send with it. */
  | { type: 'no_token'; socket: number };

/** When something happened, and a number drawn for it: at least 0, below 1. */
export type Moment = { now: number; random: number };

/** What the shell is to do, in this order. */
export type GatewayEffect =
  /** Ask GET /gateway/bot, once, and hand the answer in with this number. */
  | { type: 'ask'; ask: number }
  /** The answer to this question is no longer wanted. */
  | { type: 'drop_ask'; ask: number }
  | { type: 'open'; socket: number; address: string }
  /** Send the payload as JSON. With `token` the token becomes the `token` of its data first. */
  | { type: 'send'; socket: number; payload: { op: number; d: unknown }; token: boolean }
  /** Begin to close the socket with this code. */
  | { type: 'close'; socket: number; code: number }
  /** End the socket at once. Nothing more is heard of it. */
  | { type: 'end'; socket: number }
  /** Set the timer of this name, in place of one that is still running. */
  | { type: 'timer'; name: TimerName; ms: number }
  | { type: 'cancel'; name: TimerName }
  | { type: 'dispatch'; dispatch: GatewayDispatch }
  | { type: 'connection'; connection: GatewayConnection }
  /** The first READY came: the start is done. */
  | { type: 'started'; identity: GatewayIdentity }
  | { type: 'ended'; reason: GatewayEndReason; closeCode: number | undefined }
  | { type: 'stopped' }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

/** What the client was made with. */
export type GatewayConfig = {
  /** documented: events/gateway-events (Identify Structure): `intents`. */
  intents: number;
  /** documented: events/gateway-events (Identify Connection Properties). */
  properties: { os: string; browser: string; device: string };
  /**
   * The address every socket goes to, as `gatewayAddress` made it; undefined to use the one
   * GET /gateway/bot hands out and, for a resume, the one READY names.
   */
  address: string | undefined;
  timing: GatewayTiming;
};

type Purpose = 'identify' | 'resume';

export type GatewayPhase =
  | { name: 'idle' }
  /** GET /gateway/bot is under way. */
  | { name: 'asking'; ask: number }
  /** A wait, and what it stands before: the question, or a socket for an Identify or a Resume. */
  | { name: 'waiting'; before: 'ask' | Purpose }
  /** A socket is being opened, or is open (`opened`), and has not said Hello. */
  | { name: 'opening'; socket: number; purpose: Purpose; opened: boolean }
  /** Hello came and the Identify or the Resume went out. */
  | { name: 'greeted'; socket: number; purpose: Purpose }
  /** A session is running on the socket, since this time. */
  | { name: 'connected'; socket: number; since: number }
  /** A stop closes the socket. */
  | { name: 'closing'; socket: number }
  | { name: 'stopped' }
  | { name: 'ended' };

export type GatewayState = {
  readonly phase: GatewayPhase;
  /** The session that can be resumed: its id, its last sequence number and the address READY named for a resume. */
  readonly session:
    | { readonly id: string; readonly seq: number; readonly resumeAddress: string | undefined }
    | undefined;
  /** The address of the last answer of GET /gateway/bot, as a socket is opened to it. */
  readonly firstAddress: string | undefined;
  /** The heartbeat of the socket of this phase, from its Hello on. */
  readonly heartbeat:
    | { readonly socket: number; readonly intervalMs: number; readonly awaitingAck: boolean }
    | undefined;
  /** Attempts in a row that failed. */
  readonly failures: number;
  /** Sockets for a Resume in a row that did not get as far as Hello. */
  readonly unopened: number;
  /** Resumes in a row that were sent and led to no RESUMED. */
  readonly unanswered: number;
  /** When the last Identify went out. */
  readonly lastIdentifyAt: number | undefined;
  /** How many sockets and questions were numbered so far. */
  readonly numbered: number;
  /** What was said last about the connection. */
  readonly said: GatewayConnection;
  /** True once the first READY came. */
  readonly started: boolean;
};

export type GatewayStep = { state: GatewayState; effects: GatewayEffect[] };

export function initialState(): GatewayState {
  return {
    phase: { name: 'idle' },
    session: undefined,
    firstAddress: undefined,
    heartbeat: undefined,
    failures: 0,
    unopened: 0,
    unanswered: 0,
    lastIdentifyAt: undefined,
    numbered: 0,
    said: { state: 'reconnecting' },
    started: false,
  };
}

// ----------------------------------------------------------------------------- small rules

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** How much of the name of an event a log line holds: the name is the only text of Discord that is logged. */
export const NAME_LOGGED = 64;

/** documented: events/gateway-events (Event Names): "event names are UPPER-CASED with under_scores joining each word". */
const EVENT_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * The name of an event for a log line: its first `NAME_LOGGED` characters when they have the form
 * of a name, else the word `other`. A text that has not that form is not logged at all, whoever
 * sent it under the name of an event: nobody has promised what it holds.
 */
export function nameForLog(name: string): string {
  const cut = name.slice(0, NAME_LOGGED);
  return EVENT_NAME.test(cut) ? cut : 'other';
}

/**
 * The address a socket is opened to: `base` with the version and the encoding as its query. Undefined
 * for an address the token must not travel to: one that is no URL, or neither `wss:` nor `ws:` on a
 * loopback host. The Identify and the Resume carry the token, so the rule of the REST base holds
 * here too.
 */
export function gatewayAddress(base: string): string | undefined {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  const encrypted = url.protocol === 'wss:';
  const local = url.protocol === 'ws:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!encrypted && !local) return undefined;
  url.search = `?${GATEWAY_QUERY}`;
  url.hash = '';
  return url.href;
}

/**
 * How long to wait before an Identify with this many session starts left, by `SESSION_START_PACE`;
 * `reset` with fewer than its last row asks for: no Identify before the limit has reset.
 */
export function sessionStartWait(remaining: number): number | 'reset' {
  for (const row of SESSION_START_PACE) {
    if (remaining >= row.atLeast) return row.waitMs;
  }
  return 'reset';
}

/**
 * The wait before the attempt that follows `failures` failed ones in a row: nothing after none,
 * else a whole number of milliseconds between half of `reconnectMinMs` doubled once per failure
 * and the whole of it, where `random` falls; never below `reconnectMinMs`, never above
 * `reconnectMaxMs`.
 */
export function reconnectWait(failures: number, random: number, timing: GatewayTiming): number {
  if (failures <= 0) return 0;
  const most = Math.min(timing.reconnectMaxMs, timing.reconnectMinMs * 2 ** failures);
  return Math.max(timing.reconnectMinMs, Math.floor(most / 2 + random * (most / 2)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text at a path of keys inside a payload, when there is one and it is not empty. */
function textAt(value: unknown, ...path: string[]): string | undefined {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === 'string' && current !== '' ? current : undefined;
}

/** A frame as a payload: an object with a number as its `op`. Undefined for anything else. */
function payloadOf(text: string): { op: number; d: unknown; s: unknown; t: unknown } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.op !== 'number') return undefined;
  return { op: parsed.op, d: parsed.d, s: parsed.s, t: parsed.t };
}

/** A sequence number: a whole number that a JSON number holds exactly. Undefined for anything else. */
function sequenceOf(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? (value as number) : undefined;
}

type SocketPhase = Extract<GatewayPhase, { socket: number }>;

function hasSocket(phase: GatewayPhase): phase is SocketPhase {
  return 'socket' in phase;
}

/** Whether the phase runs the timer `phase`: every phase that waits for something with a limit. */
function hasPhaseTimer(phase: GatewayPhase): boolean {
  return (
    phase.name === 'asking' ||
    phase.name === 'waiting' ||
    phase.name === 'opening' ||
    phase.name === 'greeted' ||
    phase.name === 'closing'
  );
}

// ----------------------------------------------------------------------------- the reducer

/** What became of `state` when `input` happened at `at`, and what the shell is to do about it. */
export function reduce(
  config: GatewayConfig,
  state: GatewayState,
  input: GatewayInput,
  at: Moment,
): GatewayStep {
  const { timing } = config;
  const next: { -readonly [Field in keyof GatewayState]: GatewayState[Field] } = { ...state };
  const effects: GatewayEffect[] = [];
  /** True once the phase the input found was left: its timers and its socket are dealt with once. */
  let left = false;

  const log = (level: 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>): void => {
    effects.push(
      fields === undefined ? { type: 'log', level, message } : { type: 'log', level, message, fields },
    );
  };

  const say = (connection: GatewayConnection): void => {
    // The fields of a connection are written in one order, so the same thing is the same text.
    if (JSON.stringify(next.said) === JSON.stringify(connection)) return;
    next.said = connection;
    effects.push({ type: 'connection', connection });
  };

  const nextNumber = (): number => {
    next.numbered += 1;
    return next.numbered;
  };

  /**
   * Leave the phase the input found. Its timers are cancelled, except the one that has just fired;
   * its question is dropped unless this is its answer; its socket is ended unless it is over.
   */
  const leave = (how: { fired?: TimerName; socketIsOver?: boolean; answered?: boolean } = {}): void => {
    if (left) return;
    left = true;
    const phase = next.phase;
    if (hasPhaseTimer(phase) && how.fired !== 'phase') effects.push({ type: 'cancel', name: 'phase' });
    if (next.heartbeat !== undefined && how.fired !== 'heartbeat') {
      effects.push({ type: 'cancel', name: 'heartbeat' });
    }
    next.heartbeat = undefined;
    if (phase.name === 'asking' && how.answered !== true) effects.push({ type: 'drop_ask', ask: phase.ask });
    if (hasSocket(phase) && how.socketIsOver !== true) effects.push({ type: 'end', socket: phase.socket });
  };

  /**
   * Say that a connection is being made. Not once an attempt has come to nothing: that holds until
   * something else is said, and the attempt that follows a wait says nothing of its own.
   */
  const making = (): void => {
    if (next.said.state !== 'retrying') say({ state: 'reconnecting' });
  };

  const ask = (): void => {
    const id = nextNumber();
    next.phase = { name: 'asking', ask: id };
    effects.push({ type: 'ask', ask: id }, { type: 'timer', name: 'phase', ms: timing.askTimeoutMs });
    making();
  };

  const wait = (before: 'ask' | Purpose, ms: number): void => {
    next.phase = { name: 'waiting', before };
    effects.push({ type: 'timer', name: 'phase', ms });
  };

  /** Where the next socket for a Resume goes: the address READY named and the first one, in turns. */
  const addressOfResume = (): string | undefined => {
    const named = next.session?.resumeAddress;
    return next.unopened % 2 === 0 ? (named ?? next.firstAddress) : (next.firstAddress ?? named);
  };

  const open = (purpose: Purpose): void => {
    const address = purpose === 'identify' ? next.firstAddress : addressOfResume();
    if (address === undefined) {
      // Only an answer of GET /gateway/bot gives an address, and a session without one cannot be resumed.
      next.session = undefined;
      ask();
      return;
    }
    const socket = nextNumber();
    next.phase = { name: 'opening', socket, purpose, opened: false };
    effects.push(
      { type: 'open', socket, address },
      { type: 'timer', name: 'phase', ms: timing.helloTimeoutMs },
    );
    making();
  };

  /**
   * The attempt that follows the phase that was left: a Resume while there is a session, else the
   * question and an Identify. `lasted` says that what was left was a connection that held, and
   * `inVain` that it was an attempt that came to nothing.
   */
  const again = (
    how: { lasted?: boolean; afterInvalidSession?: boolean; atLeastMs?: number; inVain?: boolean } = {},
  ): void => {
    next.failures = how.lasted === true ? 0 : next.failures + 1;
    const grown = reconnectWait(next.failures, at.random, timing);
    say(how.inVain === true ? { state: 'retrying' } : { state: 'reconnecting' });
    if (next.session !== undefined) {
      if (grown > 0) wait('resume', grown);
      else open('resume');
      return;
    }
    const { min, max } = timing.invalidSessionWaitMs;
    const told = how.afterInvalidSession === true ? Math.floor(min + at.random * (max - min)) : 0;
    const ms = Math.max(grown, told, how.atLeastMs ?? 0);
    if (ms > 0) wait('ask', ms);
    else ask();
  };

  /**
   * The socket of the phase is given up, or is over: count what that says, and make the next
   * attempt. A socket that carried no session is an attempt that came to nothing, unless
   * `inVain` says that it is given up for another reason: the gateway itself asked for the next
   * attempt, or nothing was left to resume.
   */
  const lose = (
    how: { fired?: TimerName; socketIsOver?: boolean; afterInvalidSession?: boolean; inVain?: false } = {},
  ): void => {
    const phase = next.phase;
    leave(how);
    if (phase.name === 'opening' && phase.purpose === 'resume') next.unopened += 1;
    if (phase.name === 'greeted' && phase.purpose === 'resume' && next.session !== undefined) {
      next.unanswered += 1;
      if (next.unanswered >= RESUME_TRIES) {
        next.session = undefined;
        log('warn', 'discord gateway: the session was not taken back and is given up', {
          resumes: RESUME_TRIES,
        });
      }
    }
    const lasted = phase.name === 'connected' && at.now - phase.since >= timing.stableAfterMs;
    // A connection that was lost is being made again: it is no attempt that came to nothing.
    const inVain = how.inVain ?? phase.name !== 'connected';
    again(
      how.afterInvalidSession === true ? { lasted, inVain, afterInvalidSession: true } : { lasted, inVain },
    );
  };

  /** End for good: nothing is tried again. */
  const finish = (
    reason: GatewayEndReason,
    closeCode?: number,
    how: { socketIsOver?: boolean } = {},
  ): void => {
    leave(how);
    next.phase = { name: 'ended' };
    next.session = undefined;
    say(closeCode === undefined ? { state: 'ended', reason } : { state: 'ended', reason, closeCode });
    log(
      'error',
      'discord gateway: ended for good',
      closeCode === undefined ? { reason } : { reason, closeCode },
    );
    effects.push({ type: 'ended', reason, closeCode });
  };

  const stopped = (): void => {
    next.phase = { name: 'stopped' };
    next.session = undefined;
    effects.push({ type: 'stopped' });
  };

  /** Send a heartbeat. From Hello on it is the one whose acknowledgement is due before the next. */
  const beat = (socket: number): void => {
    effects.push({
      type: 'send',
      socket,
      payload: { op: OP.HEARTBEAT, d: next.session?.seq ?? null },
      token: false,
    });
    if (next.heartbeat === undefined) return;
    next.heartbeat = { socket, intervalMs: next.heartbeat.intervalMs, awaitingAck: true };
    effects.push({ type: 'timer', name: 'heartbeat', ms: next.heartbeat.intervalMs });
  };

  const connected = (socket: number, resumed: boolean): void => {
    if (next.phase.name === 'greeted') effects.push({ type: 'cancel', name: 'phase' });
    if (next.phase.name !== 'connected') next.phase = { name: 'connected', socket, since: at.now };
    next.unanswered = 0;
    say({ state: 'connected', resumed });
    log('info', 'discord gateway: connected', { resumed });
  };

  const onAnswer = (answer: GatewayBotAnswer): void => {
    leave({ answered: true });
    if (!answer.ok) {
      if (answer.code === 'unauthorized') {
        finish('token_refused');
        return;
      }
      log('warn', 'discord gateway: GET /gateway/bot failed', { code: answer.code });
      const told = answer.code === 'rate_limited' ? (answer.retryAfterMs ?? 0) : 0;
      again(Number.isFinite(told) && told > 0 ? { inVain: true, atLeastMs: told } : { inVain: true });
      return;
    }
    const address = config.address ?? gatewayAddress(answer.url);
    if (address === undefined) {
      log('warn', 'discord gateway: GET /gateway/bot named an address the token must not travel to');
      again({ inVain: true });
      return;
    }
    const { remaining, resetAfterMs } = answer.sessionStartLimit;
    const counted = Number.isSafeInteger(remaining) && remaining >= 0;
    if (!counted || !Number.isFinite(resetAfterMs) || resetAfterMs < 0) {
      log('warn', 'discord gateway: GET /gateway/bot named no session start limit');
      again({ inVain: true });
      return;
    }
    next.firstAddress = address;
    const pace = sessionStartWait(remaining);
    if (pace === 'reset') {
      const ms = resetAfterMs + timing.resetMarginMs;
      wait('ask', ms);
      say({ state: 'waiting', until: at.now + ms, remaining });
      log('warn', 'discord gateway: too few session starts are left; waiting for the limit to reset', {
        remaining,
        waitMs: ms,
      });
      return;
    }
    // The time since the last Identify is read from a clock that somebody may have set back: what
    // is left of the spacing is never more than the whole of it.
    const spacing =
      next.lastIdentifyAt === undefined
        ? 0
        : Math.min(timing.identifySpacingMs, next.lastIdentifyAt + timing.identifySpacingMs - at.now);
    const ms = Math.max(pace, spacing);
    if (ms === 0) {
      open('identify');
      return;
    }
    wait('identify', ms);
    if (pace === 0) return;
    say({ state: 'waiting', until: at.now + ms, remaining });
    log('info', 'discord gateway: session starts are running low; waiting before the Identify', {
      remaining,
      waitMs: ms,
    });
  };

  const onHello = (phase: Extract<GatewayPhase, { name: 'opening' }>, d: unknown): void => {
    const interval = isRecord(d) ? d.heartbeat_interval : undefined;
    if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < timing.shortestHeartbeatMs) {
      log('warn', 'discord gateway: Hello names no heartbeat interval the client can keep');
      lose();
      return;
    }
    const session = next.session;
    if (phase.purpose === 'resume' && session === undefined) {
      // Nothing is left to resume: the next attempt asks and identifies.
      lose({ inVain: false });
      return;
    }
    next.heartbeat = { socket: phase.socket, intervalMs: interval, awaitingAck: false };
    effects.push({ type: 'timer', name: 'heartbeat', ms: Math.floor(interval * at.random) });
    if (session !== undefined) {
      next.unopened = 0;
      effects.push({
        type: 'send',
        socket: phase.socket,
        payload: { op: OP.RESUME, d: { session_id: session.id, seq: session.seq } },
        token: true,
      });
    } else {
      next.lastIdentifyAt = at.now;
      effects.push({
        type: 'send',
        socket: phase.socket,
        payload: { op: OP.IDENTIFY, d: { intents: config.intents, properties: config.properties } },
        token: true,
      });
    }
    next.phase = { name: 'greeted', socket: phase.socket, purpose: phase.purpose };
    effects.push({ type: 'timer', name: 'phase', ms: timing.readyTimeoutMs });
  };

  const onReady = (socket: number, s: number, d: unknown): void => {
    const id = textAt(d, 'session_id');
    const botUserId = textAt(d, 'user', 'id');
    const applicationId = textAt(d, 'application', 'id');
    if (id === undefined || botUserId === undefined || applicationId === undefined) {
      finish('no_identity');
      return;
    }
    const named = textAt(d, 'resume_gateway_url');
    const resumeAddress =
      config.address !== undefined || named === undefined ? undefined : gatewayAddress(named);
    if (config.address === undefined && resumeAddress === undefined) {
      log(
        'warn',
        'discord gateway: READY names no address for a resume that is accepted; the first one serves',
      );
    }
    next.session = { id, seq: s, resumeAddress };
    connected(socket, false);
    effects.push({ type: 'dispatch', dispatch: { t: 'READY', s, d } });
    if (next.started) return;
    next.started = true;
    effects.push({ type: 'started', identity: { botUserId, applicationId } });
  };

  const onDispatch = (
    phase: Exclude<SocketPhase, { name: 'opening' | 'closing' }>,
    payload: { d: unknown; s: unknown; t: unknown },
  ): void => {
    const { t, d } = payload;
    if (typeof t !== 'string') {
      log('warn', 'discord gateway: dropped a dispatch without a name');
      return;
    }
    // RESUMED ends the replay whatever its sequence number is: recalled, to be measured, that it has one.
    const endsReplay = t === 'RESUMED' && phase.name === 'greeted' && phase.purpose === 'resume';
    const s = sequenceOf(payload.s);
    if (s === undefined) {
      log('warn', 'discord gateway: dropped a dispatch without a sequence number', { t: nameForLog(t) });
      if (endsReplay) connected(phase.socket, true);
      return;
    }
    if (t === 'READY') {
      onReady(phase.socket, s, d);
      return;
    }
    const session = next.session;
    if (session === undefined) {
      log('warn', 'discord gateway: dropped a dispatch that came before READY', { t: nameForLog(t) });
      return;
    }
    if (endsReplay) connected(phase.socket, true);
    if (s <= session.seq) return;
    next.session = { id: session.id, seq: s, resumeAddress: session.resumeAddress };
    effects.push({ type: 'dispatch', dispatch: { t, s, d } });
  };

  const onText = (phase: Exclude<SocketPhase, { name: 'closing' }>, text: string): void => {
    const payload = payloadOf(text);
    if (payload === undefined) {
      log('warn', 'discord gateway: dropped a frame that is no payload');
      return;
    }
    switch (payload.op) {
      case OP.DISPATCH:
        if (phase.name !== 'opening') onDispatch(phase, payload);
        return;
      case OP.HELLO:
        if (phase.name === 'opening') onHello(phase, payload.d);
        return;
      case OP.HEARTBEAT:
        beat(phase.socket);
        return;
      case OP.HEARTBEAT_ACK:
        if (next.heartbeat !== undefined) {
          next.heartbeat = {
            socket: phase.socket,
            intervalMs: next.heartbeat.intervalMs,
            awaitingAck: false,
          };
        }
        return;
      case OP.RECONNECT:
        log('info', 'discord gateway: the gateway asked for a reconnect');
        lose({ inVain: false });
        return;
      case OP.INVALID_SESSION: {
        const resumable = payload.d === true;
        log('info', 'discord gateway: invalid session', { resumable });
        if (!resumable) next.session = undefined;
        lose({ inVain: false, afterInvalidSession: true });
        return;
      }
      default:
        // An opcode this client has no use for.
        return;
    }
  };

  const onClosed = (phase: SocketPhase, code: number): void => {
    if (phase.name === 'closing') {
      leave({ socketIsOver: true });
      stopped();
      return;
    }
    const verdict = CLOSE_CODES[code] ?? 'resume';
    if (verdict !== 'resume' && verdict !== 'new_session') {
      finish(verdict, code, { socketIsOver: true });
      return;
    }
    log('info', 'discord gateway: the connection closed', { code });
    if (verdict === 'new_session') next.session = undefined;
    lose({ socketIsOver: true });
  };

  const onTimer = (name: TimerName): void => {
    const phase = next.phase;
    if (name === 'heartbeat') {
      const heartbeat = next.heartbeat;
      if (heartbeat === undefined) return;
      if (heartbeat.awaitingAck) {
        log('warn', 'discord gateway: a heartbeat was not acknowledged; the connection is taken for dead');
        lose({ fired: 'heartbeat' });
        return;
      }
      beat(heartbeat.socket);
      return;
    }
    switch (phase.name) {
      case 'asking':
        log('warn', 'discord gateway: GET /gateway/bot was not answered in time');
        leave({ fired: 'phase' });
        again({ inVain: true });
        return;
      case 'waiting':
        if (phase.before === 'ask') ask();
        else open(phase.before);
        return;
      case 'opening':
        log('warn', 'discord gateway: the socket did not say Hello in time', { opened: phase.opened });
        lose({ fired: 'phase' });
        return;
      case 'greeted':
        log('warn', 'discord gateway: the Identify or the Resume was not answered in time', {
          sent: phase.purpose,
        });
        lose({ fired: 'phase' });
        return;
      case 'closing':
        log('warn', 'discord gateway: the gateway did not complete the close in time');
        leave({ fired: 'phase' });
        stopped();
        return;
      default:
        return;
    }
  };

  const onStop = (): void => {
    const phase = next.phase;
    switch (phase.name) {
      case 'idle':
      case 'closing':
      case 'stopped':
        return;
      case 'greeted':
      case 'connected':
        next.heartbeat = undefined;
        next.phase = { name: 'closing', socket: phase.socket };
        effects.push(
          { type: 'cancel', name: 'heartbeat' },
          { type: 'close', socket: phase.socket, code: CLOSE_ENDING_SESSION },
          { type: 'timer', name: 'phase', ms: timing.closeTimeoutMs },
        );
        return;
      case 'ended':
        stopped();
        return;
      default:
        leave();
        stopped();
    }
  };

  const phase = state.phase;
  switch (input.type) {
    case 'start':
      if (phase.name === 'idle') ask();
      break;
    case 'stop':
      onStop();
      break;
    case 'answer':
      if (phase.name === 'asking' && phase.ask === input.ask) onAnswer(input.answer);
      break;
    case 'timer':
      onTimer(input.name);
      break;
    case 'opened':
      if (phase.name === 'opening' && phase.socket === input.socket) {
        next.phase = { name: 'opening', socket: phase.socket, purpose: phase.purpose, opened: true };
      }
      break;
    case 'text':
      if (hasSocket(phase) && phase.socket === input.socket && phase.name !== 'closing') {
        onText(phase, input.text);
      }
      break;
    case 'closed':
      if (hasSocket(phase) && phase.socket === input.socket) onClosed(phase, input.code);
      break;
    case 'no_token':
      if (hasSocket(phase) && phase.socket === input.socket && phase.name !== 'closing') finish('no_token');
      break;
  }
  return { state: next, effects };
}
