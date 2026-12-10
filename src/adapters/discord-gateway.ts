/**
 * The Discord gateway client: the one WebSocket over which Discord sends a bot what happens, kept
 * connected for as long as the client runs. No client library: the rules are those of
 * `discord-gateway-state.ts`, a function without I/O, and this file is the shell that owns the
 * socket and the timers and does what that function says. The head of that file is the contract
 * of the connection: heartbeats, Identify and Resume, the budget of session starts, the waits
 * between attempts, and what each close code means. Nothing of it has met Discord.
 *
 * What the shell adds:
 *
 * - The token is a function that returns it. It is called when an Identify or a Resume is written,
 *   the text goes straight into the socket, and nothing keeps it: no state, no record, no log
 *   line, no error. A log line is a fixed sentence with numbers and words that hold nothing of
 *   what was sent: the code of a failure, the class of an error when it is one everybody knows,
 *   the word a socket gives for what went wrong. Of what Discord sends only the name of an event
 *   is logged, cut to 64 characters, and only when it has the form of a name; never the text of
 *   an error somebody else made.
 * - GET /gateway/bot is a function the caller hands in. The client calls it once before every
 *   Identify; the function makes one request and never repeats it. An answer of `unauthorized`
 *   ends the client for good, as close code 4004 does; any other failure is an attempt that
 *   failed, and `rate_limited` waits at least as long as it says.
 * - Addresses: `gatewayUrl`, the address GET /gateway/bot hands out and the one READY names for a
 *   resume must be `wss:`, or `ws:` on a loopback host. Any other is refused before a socket is
 *   opened: the option when the client is made, the first as an attempt that failed, and READY's
 *   by resuming on the first address instead. A redirect is not followed.
 * - A payload over 4096 bytes is not sent (documented: events/gateway, Sending Events: the
 *   gateway closes with 4002). Only an Identify or a Resume with a token that is no token can be
 *   that large, and the client then ends as it does without a token.
 * - `start()` and `stop()` as the Slack adapter has them, a listener for dispatches and one for
 *   the state of the connection.
 * - It installs no signal handlers and writes nothing to stdout or stderr: everything it has to
 *   say goes to the injected logger. A listener that throws, or whose promise rejects, is logged
 *   and changes nothing.
 * - It never makes a call of the HTTP API other than through the function it was handed, and
 *   repeats nothing but the attempt to be connected.
 */

import type { ChatErrorCode, Clock, Logger } from '../ports.ts';
import type {
  GatewayBotAnswer,
  GatewayConfig,
  GatewayConnection,
  GatewayDispatch,
  GatewayEffect,
  GatewayEndReason,
  GatewayIdentity,
  GatewayInput,
  GatewayState,
  GatewayTiming,
  TimerName,
} from './discord-gateway-state.ts';
import {
  DEFAULT_TIMING,
  gatewayAddress,
  initialState,
  NAME_LOGGED,
  nameForLog,
  reduce,
} from './discord-gateway-state.ts';
import type { GatewaySocket, OpenSocket } from './discord-socket.ts';
import { openSocket } from './discord-socket.ts';
import { systemClock } from './system.ts';

export type {
  GatewayBotAnswer,
  GatewayConnection,
  GatewayDispatch,
  GatewayEndReason,
  GatewayIdentity,
  GatewayTiming,
  SessionStarts,
} from './discord-gateway-state.ts';
export { INTENT } from './discord-gateway-state.ts';

// ----------------------------------------------------------------------------- public types

/** What `createDiscordGateway` needs. */
export type DiscordGatewayOptions = {
  /**
   * Returns the bot token, without the word `Bot`. Called each time an Identify or a Resume is
   * written, and its result is kept nowhere. When it throws or returns no text the client ends
   * for good (`no_token`).
   */
  token(): string;
  /**
   * The events the bot asks for: the bits of `INTENT`, ORed. documented: events/gateway (Gateway
   * Intents). Discord refuses a privileged one that is not switched on for the application with
   * close code 4014, which ends the client for good.
   */
  intents: number;
  /**
   * GET /gateway/bot: makes that one request and resolves with what came of it, never repeating it.
   * The client calls it before every Identify. `signal` fires when the answer is no longer wanted.
   * A rejection, and an answer in another shape than `GatewayBotAnswer`, count as `unavailable`.
   */
  getGatewayBot(signal: AbortSignal): Promise<GatewayBotAnswer>;
  /**
   * Receives every dispatch of the gateway, READY and RESUMED included, in the order of their
   * sequence numbers and each sequence number of a session once, also across a resume. A new
   * session counts from one again. It is not waited for: calls overlap when it is slow. What it
   * throws or rejects with is logged by name, and the dispatch does not come again.
   */
  onDispatch(dispatch: GatewayDispatch): void | Promise<void>;
  /**
   * Called when what there is to say about the connection changes, never twice in a row with the
   * same thing. The client starts out as `reconnecting`, so the first call of a start that had
   * nothing to wait for is `connected`. Not called for a stop.
   */
  onConnection?(connection: GatewayConnection): void;
  logger: Logger;
  /**
   * The address every socket goes to, in place of the one GET /gateway/bot hands out and the one
   * READY names for a resume. `wss:`, or `ws:` on a loopback host, so the token cannot leave the
   * machine unencrypted. GET /gateway/bot is asked all the same, for the session starts.
   */
  gatewayUrl?: string;
  /**
   * The name the Identify gives as `browser` and `device`, `slack-agent-bridge` by default: 1 to 64
   * letters, digits, dots, dashes and underscores. Discord is sent it with every Identify.
   */
  library?: string;
  /** Times other than the defaults. Each is a finite number of milliseconds, none below zero. */
  timing?: Partial<GatewayTiming>;
  /** How a socket is opened; `openSocket` of `discord-socket.ts` by default. */
  socket?: OpenSocket;
  /** The clock of the timers; the system's by default. */
  clock?: Pick<Clock, 'now' | 'after'>;
  /**
   * A number of at least 0 and below 1 for each random part of a wait; `Math.random` by default.
   * Anything else it returns counts as 0.
   */
  random?: () => number;
};

/** One machine's connection to Discord's gateway. */
export type DiscordGateway = {
  /**
   * Connect and report who the bot is: resolves with the first READY.
   *
   * While Discord cannot be reached, and while the budget of session starts makes the client
   * wait, this keeps trying and stays pending; `onConnection` says which of the two it is. It
   * rejects with a `GatewayEndedError` when the client ends for good before that, and with an
   * error that says so when `stop()` is called before it is done. It can be called once: a client
   * that was started cannot be started again, whatever became of the start.
   */
  start(): Promise<GatewayIdentity>;
  /**
   * Close the connection for good. A socket that carries a session is closed with 1000, which ends
   * the session and shows the bot offline; the call resolves once the gateway has completed the
   * close, and at the latest `closeTimeoutMs` (five seconds) after it was made, when the socket is
   * ended at once. Anything else is given up at once: a wait, a socket without a session, and the
   * question GET /gateway/bot, whose function is told through its signal. After it no socket and
   * no timer of the client is left, no dispatch is handed on and `onConnection` is not called. A
   * `start()` that is still under way rejects. Does nothing before `start()`.
   */
  stop(): Promise<void>;
};

/** What each reason for ending says to a person. */
const END_SENTENCES: Readonly<Record<GatewayEndReason, string>> = {
  token_refused: 'Discord refused the bot token',
  intents_not_allowed:
    'Discord does not allow an intent the bot asks for: it is not switched on for the application',
  close_code: 'Discord closed the gateway connection with a code that forbids a reconnect',
  no_token: 'the bot token could not be put into a gateway payload',
  no_identity: 'Discord did not say who the bot is',
};

/** What `start()` rejects with when the client ended for good before it was connected. */
export class GatewayEndedError extends Error {
  readonly reason: GatewayEndReason;
  /** The close code that ended the client, when one did. */
  readonly closeCode: number | undefined;

  constructor(reason: GatewayEndReason, closeCode: number | undefined) {
    super(
      closeCode === undefined ? END_SENTENCES[reason] : `${END_SENTENCES[reason]} (close code ${closeCode})`,
    );
    this.name = 'GatewayEndedError';
    this.reason = reason;
    this.closeCode = closeCode;
  }
}

// ----------------------------------------------------------------------------- settings

/** Why a `start()` ended when `stop()` was called in the middle of it. */
const STOPPED = 'the Discord gateway client was stopped';

/** documented: events/gateway (Sending Events): a payload sent to the gateway must not exceed 4096 bytes. */
const LARGEST_PAYLOAD_BYTES = 4096;

/** The close code a socket is reported with that could not even be asked for: no close took place. */
const NO_CLOSE = 1006;

const DEFAULT_LIBRARY = 'slack-agent-bridge';
const LIBRARY_NAME = /^[A-Za-z0-9._-]{1,64}$/;

const CHAT_ERROR_CODES: ReadonlySet<string> = new Set<ChatErrorCode>([
  'rate_limited',
  'rejected',
  'gone',
  'unauthorized',
  'unavailable',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The classes of error a log line names. Any other error is an `Error` there: it chose its own name. */
const KNOWN_ERRORS: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'ChatError',
]);

/** What was thrown, in a word for a log line: the text of an error somebody else made is never logged. */
function nameOf(thrown: unknown): string {
  if (!(thrown instanceof Error)) return typeof thrown;
  return KNOWN_ERRORS.has(thrown.name) ? thrown.name : 'Error';
}

/**
 * The times to use. Throws for one that is no finite number of at least zero, for bounds the wrong
 * way round, and for a shortest wait between two attempts of nothing: an attempt that follows a
 * failed one at once is a loop that never rests.
 */
function resolveTiming(given: Partial<GatewayTiming> | undefined): GatewayTiming {
  const timing: GatewayTiming = { ...DEFAULT_TIMING, ...given };
  const { invalidSessionWaitMs, ...plain } = timing;
  const numbers: Record<string, unknown> = {
    ...plain,
    'invalidSessionWaitMs.min': isRecord(invalidSessionWaitMs) ? invalidSessionWaitMs.min : undefined,
    'invalidSessionWaitMs.max': isRecord(invalidSessionWaitMs) ? invalidSessionWaitMs.max : undefined,
  };
  for (const [name, value] of Object.entries(numbers)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`timing.${name} must be a finite number of milliseconds, not below zero`);
    }
  }
  if (timing.reconnectMinMs <= 0 || timing.reconnectMinMs > timing.reconnectMaxMs) {
    throw new Error('timing.reconnectMinMs must be above zero and not above timing.reconnectMaxMs');
  }
  if (invalidSessionWaitMs.min > invalidSessionWaitMs.max) {
    throw new Error('timing.invalidSessionWaitMs.min must not be above timing.invalidSessionWaitMs.max');
  }
  return timing;
}

/** What the client is made with. Throws for an option that is not acceptable. */
function resolveConfig(options: DiscordGatewayOptions): GatewayConfig {
  const { intents, gatewayUrl } = options;
  if (!Number.isSafeInteger(intents) || intents < 0) {
    throw new Error('intents must be a whole number of at least zero');
  }
  const library = options.library ?? DEFAULT_LIBRARY;
  if (typeof library !== 'string' || !LIBRARY_NAME.test(library)) {
    throw new Error('library must be 1 to 64 letters, digits, dots, dashes and underscores');
  }
  const address = gatewayUrl === undefined ? undefined : gatewayAddress(gatewayUrl);
  if (gatewayUrl !== undefined && address === undefined) {
    throw new Error('gatewayUrl must be a URL that uses wss; plain ws is accepted for a loopback host only');
  }
  return {
    intents,
    properties: { os: process.platform, browser: library, device: library },
    address,
    timing: resolveTiming(options.timing),
  };
}

/**
 * What the caller's function answered, in the shape the rules read. Anything in another shape is
 * no answer: `unavailable`. Its numbers go on as they came: the rules take none that is no number.
 */
function answerOf(value: unknown): GatewayBotAnswer {
  const none: GatewayBotAnswer = { ok: false, code: 'unavailable' };
  if (!isRecord(value)) return none;
  if (value.ok === false) {
    const code = value.code;
    if (typeof code !== 'string' || !CHAT_ERROR_CODES.has(code)) return none;
    return { ok: false, code: code as ChatErrorCode, retryAfterMs: value.retryAfterMs as number | undefined };
  }
  const limit = value.sessionStartLimit;
  if (value.ok !== true || typeof value.url !== 'string' || !isRecord(limit)) return none;
  return {
    ok: true,
    url: value.url,
    sessionStartLimit: {
      remaining: limit.remaining as number,
      resetAfterMs: limit.resetAfterMs as number,
    },
  };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value.then === 'function';
}

// ----------------------------------------------------------------------------- the client

/**
 * Connect this machine's bridge to Discord's gateway.
 *
 * Nothing is opened and nothing is asked until `start()`. Throws when the intents, the gateway
 * address, the library name or a time is not acceptable.
 */
export function createDiscordGateway(options: DiscordGatewayOptions): DiscordGateway {
  const config = resolveConfig(options);
  const { logger, onDispatch, onConnection } = options;
  const open = options.socket ?? openSocket;
  const clock = options.clock ?? systemClock();
  const random = options.random ?? Math.random;
  /**
   * The random part of a wait. What is no number of at least 0 and below 1 counts as 0, which
   * makes every wait its shortest: a wait worked out from anything else may be no wait at all.
   */
  const draw = (): number => {
    const drawn = random();
    return typeof drawn === 'number' && drawn >= 0 && drawn < 1 ? drawn : 0;
  };

  let state: GatewayState = initialState();
  /** The one socket the rules have open, under the number they gave it. */
  let current: { id: number; socket: GatewaySocket } | undefined;
  /** How to cancel the timer that was set last under each name. */
  const timers = new Map<TimerName, () => void>();
  /** Tells the question that was asked last that its answer is no longer wanted. */
  let asking: AbortController | undefined;
  const inputs: GatewayInput[] = [];
  let reducing = false;
  let started = false;
  let starting: { resolve(identity: GatewayIdentity): void; reject(error: Error): void } | undefined;
  let stopping: Promise<void> | undefined;
  let stopDone: () => void = () => {};

  /**
   * Take something that happened to the rules and do what they say. What happens while that is
   * being done waits its turn, so the rules see one thing at a time, in order.
   */
  function feed(input: GatewayInput): void {
    inputs.push(input);
    if (reducing) return;
    reducing = true;
    try {
      for (let next = inputs.shift(); next !== undefined; next = inputs.shift()) {
        const step = reduce(config, state, next, { now: clock.now(), random: draw() });
        state = step.state;
        for (const effect of step.effects) perform(effect);
      }
    } finally {
      reducing = false;
    }
  }

  /**
   * The payload as the text of a frame, with the token as the first field of its data. Undefined
   * when there is no token to read or the frame would be larger than the gateway takes. The token
   * lives in this function only.
   */
  function withToken(payload: { op: number; d: unknown }): string | undefined {
    let token: unknown;
    try {
      token = options.token();
    } catch {
      return undefined;
    }
    if (typeof token !== 'string' || token === '') return undefined;
    const text = JSON.stringify({ op: payload.op, d: { token, ...(isRecord(payload.d) ? payload.d : {}) } });
    return Buffer.byteLength(text) > LARGEST_PAYLOAD_BYTES ? undefined : text;
  }

  function send(effect: Extract<GatewayEffect, { type: 'send' }>): void {
    // A socket that has reported its close takes nothing more, and no token is read for it.
    if (current === undefined) return;
    const text = effect.token ? withToken(effect.payload) : JSON.stringify(effect.payload);
    if (text === undefined) {
      feed({ type: 'no_token', socket: effect.socket });
      return;
    }
    try {
      current.socket.send(text);
    } catch (error) {
      // The socket is no longer one to send on; its close, or the wait for an answer, says the rest.
      logger.warn('discord gateway: a payload could not be sent', {
        op: effect.payload.op,
        error: nameOf(error),
      });
    }
  }

  /** Ask GET /gateway/bot. The rules tell an answer they still wait for from one they gave up. */
  function ask(id: number): void {
    const controller = new AbortController();
    asking = controller;
    let asked: Promise<unknown>;
    try {
      asked = Promise.resolve(options.getGatewayBot(controller.signal));
    } catch (error) {
      asked = Promise.reject(error);
    }
    asked.then(
      (answer) => feed({ type: 'answer', ask: id, answer: answerOf(answer) }),
      (error: unknown) => {
        // A function that was told to give up and did has not failed.
        if (!controller.signal.aborted) {
          logger.warn('discord gateway: the function for GET /gateway/bot failed', { error: nameOf(error) });
        }
        feed({ type: 'answer', ask: id, answer: { ok: false, code: 'unavailable' } });
      },
    );
  }

  /** Open a socket. What an older socket still reports goes to the rules too, which take nothing from it. */
  function openSocketOf(id: number, address: string): void {
    try {
      const socket = open(address, {
        onOpen: () => feed({ type: 'opened', socket: id }),
        onText: (text) => feed({ type: 'text', socket: id, text }),
        onClose: (code) => {
          if (current?.id === id) current = undefined;
          feed({ type: 'closed', socket: id, code });
        },
        onError: (what) => {
          if (current?.id !== id) return;
          logger.warn('discord gateway: socket error', { what: String(what).slice(0, NAME_LOGGED) });
        },
      });
      current = { id, socket };
    } catch (error) {
      logger.warn('discord gateway: a socket could not be opened', { error: nameOf(error) });
      feed({ type: 'closed', socket: id, code: NO_CLOSE });
    }
  }

  /** Tell the socket something it may throw at when it is already over. */
  function quietly(what: (socket: GatewaySocket) => void): void {
    try {
      if (current !== undefined) what(current.socket);
    } catch {
      // A socket that is over has nothing more to be told.
    }
  }

  function handOn(dispatch: GatewayDispatch): void {
    const failed = (error: unknown): void => {
      logger.error('discord gateway: a dispatch was not processed', {
        t: nameForLog(dispatch.t),
        error: nameOf(error),
      });
    };
    try {
      const result = onDispatch(dispatch);
      if (isThenable(result)) result.then(undefined, failed);
    } catch (error) {
      failed(error);
    }
  }

  function perform(effect: GatewayEffect): void {
    switch (effect.type) {
      case 'ask':
        ask(effect.ask);
        return;
      case 'drop_ask':
        asking?.abort();
        return;
      case 'open':
        openSocketOf(effect.socket, effect.address);
        return;
      case 'send':
        send(effect);
        return;
      case 'close':
        quietly((socket) => socket.close(effect.code));
        return;
      case 'end':
        quietly((socket) => socket.end());
        current = undefined;
        return;
      case 'timer': {
        timers.get(effect.name)?.();
        const { name } = effect;
        timers.set(
          name,
          clock.after(effect.ms, () => feed({ type: 'timer', name })),
        );
        return;
      }
      case 'cancel':
        timers.get(effect.name)?.();
        return;
      case 'dispatch':
        handOn(effect.dispatch);
        return;
      case 'connection':
        try {
          onConnection?.(effect.connection);
        } catch (error) {
          logger.error('discord gateway: connection callback failed', { error: nameOf(error) });
        }
        return;
      // A start that is done stays done: what comes later finds its promise settled.
      case 'started':
        starting?.resolve(effect.identity);
        return;
      case 'ended':
        starting?.reject(new GatewayEndedError(effect.reason, effect.closeCode));
        return;
      case 'stopped':
        starting?.reject(new Error(STOPPED));
        stopDone();
        return;
      case 'log':
        logger[effect.level](effect.message, effect.fields);
        return;
    }
  }

  async function start(): Promise<GatewayIdentity> {
    if (started) throw new Error('the Discord gateway client was already started');
    started = true;
    return new Promise<GatewayIdentity>((resolve, reject) => {
      starting = { resolve, reject };
      feed({ type: 'start' });
    });
  }

  function stop(): Promise<void> {
    if (!started) return Promise.resolve();
    stopping ??= new Promise<void>((resolve) => {
      stopDone = resolve;
      feed({ type: 'stop' });
    });
    return stopping;
  }

  return { start, stop };
}
