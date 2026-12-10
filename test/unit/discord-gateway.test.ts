import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DiscordGateway, DiscordGatewayOptions } from '../../src/adapters/discord-gateway.ts';
import { createDiscordGateway, GatewayEndedError } from '../../src/adapters/discord-gateway.ts';
import type {
  CloseVerdict,
  GatewayBotAnswer,
  GatewayConfig,
  GatewayConnection,
  GatewayDispatch,
  GatewayEffect,
  GatewayInput,
  GatewayState,
  SessionStarts,
  TimerName,
} from '../../src/adapters/discord-gateway-state.ts';
import {
  CLOSE_CODES,
  CLOSE_ENDING_SESSION,
  DEFAULT_TIMING,
  GATEWAY_QUERY,
  GATEWAY_VERSION,
  gatewayAddress,
  INTENT,
  initialState,
  nameForLog,
  OP,
  RESUME_TRIES,
  reconnectWait,
  reduce,
  SESSION_START_PACE,
  sessionStartWait,
} from '../../src/adapters/discord-gateway-state.ts';
import type { SocketEvents } from '../../src/adapters/discord-socket.ts';
import { describeSocketError } from '../../src/adapters/discord-socket.ts';
import type { ChatErrorCode, Logger } from '../../src/ports.ts';
import { ManualClock, settle } from '../fakes/clock.ts';
import {
  API_VERSION,
  BOT_TOKEN_PARTS,
  CLOSE,
  CLOSE_WITHOUT_RECONNECT,
  IDS,
  INTENT as STAND_IN_INTENT,
  OP as STAND_IN_OP,
} from '../fakes/fake-discord-protocol.ts';

// The gateway client is a function without I/O and a thin shell. The function is pinned here rule by
// rule on a clock that moves only when a test says so; the shell is pinned on the same clock with a
// socket the test plays, for what the stand-in cannot be made to do. What the shell does with a real
// socket against the stand-in is in test/contract/discord-gateway.test.ts.

/** No test here waits for real time; a test that hangs is a bug and fails fast. */
const SUITE = { timeout: 20_000 };

const DAY_MS = 24 * 60 * 60 * 1000;
/** The address GET /gateway/bot hands out in these tests, and the address a socket is opened to for it. */
const FIRST = 'wss://gateway.example.com/';
const FIRST_OPENED = `wss://gateway.example.com/?${GATEWAY_QUERY}`;
/** The address READY names for a resume, and the address a socket is opened to for it. */
const NAMED = 'wss://resume.example.com';
const NAMED_OPENED = `wss://resume.example.com/?${GATEWAY_QUERY}`;
const INTENTS = INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT;
const PROPERTIES = { os: 'testos', browser: 'test-library', device: 'test-library' };
const INTERVAL = 45_000;
/** With fewer session starts left than this the client does not identify: what the last row of the pace asks for. */
const SESSION_START_FLOOR = 100;
/** A token-shaped text, put together at run time. It is good for nothing. */
const TOKEN = BOT_TOKEN_PARTS.join('.');

// ----------------------------------------------------------------------------- the bench of the rules

function deepFreeze<Value>(value: Value): Value {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) deepFreeze(part);
  }
  return value;
}

type EffectOf<Type extends GatewayEffect['type']> = Extract<GatewayEffect, { type: Type }>;

/** The effects without the log lines: what the shell does to the outside. */
function plain(effects: readonly GatewayEffect[]): GatewayEffect[] {
  return effects.filter((effect) => effect.type !== 'log');
}

type ReadyOverrides = {
  s?: number;
  sessionId?: unknown;
  resume?: unknown;
  user?: unknown;
  application?: unknown;
};

/**
 * The rules on a clock of the test: every input goes through `reduce`, timers are set on the clock
 * and fire as inputs, and everything the rules ask for is kept. The state handed to `reduce` is
 * frozen, so a rule that changed it would throw.
 */
class Bench {
  readonly clock = new ManualClock();
  readonly config: GatewayConfig;
  state: GatewayState = initialState();
  /** The number drawn for every input, until a test sets another. */
  random = 0.5;
  /** What the clock of the machine was set forward by, or back: the timers do not move with it. */
  offset = 0;
  readonly effects: GatewayEffect[] = [];
  /** What the shell would hold: the sockets that are open, the questions under way, the timers that run. */
  readonly held = { sockets: new Set<number>(), asks: new Set<number>() };
  /**
   * The session starts the last answer the rules took spoke of: undefined when it named none they
   * could read, and once an Identify has used it.
   */
  budget: number | undefined;
  /** What `budget` was when each Identify went out. */
  readonly identifiedWith: (number | undefined)[] = [];
  readonly #timers = new Map<TimerName, () => void>();
  #lastSocket: { socket: number; address: string } | undefined;
  #lastAsk: number | undefined;

  constructor(config: Partial<GatewayConfig> = {}) {
    this.config = {
      intents: INTENTS,
      properties: PROPERTIES,
      address: undefined,
      timing: DEFAULT_TIMING,
      ...config,
    };
  }

  feed(input: GatewayInput): GatewayEffect[] {
    if (input.type === 'closed') this.held.sockets.delete(input.socket);
    if (input.type === 'answer') this.held.asks.delete(input.ask);
    const phase = this.state.phase;
    if (input.type === 'answer' && phase.name === 'asking' && phase.ask === input.ask) {
      this.budget = readable(input.answer, this.config)
        ? input.answer.sessionStartLimit.remaining
        : undefined;
    }
    const step = reduce(this.config, deepFreeze(this.state), input, {
      now: this.clock.now() + this.offset,
      random: this.random,
    });
    this.state = step.state;
    for (const effect of step.effects) {
      this.effects.push(effect);
      if (effect.type === 'open') this.#lastSocket = { socket: effect.socket, address: effect.address };
      if (effect.type === 'ask') this.#lastAsk = effect.ask;
      if (effect.type === 'send' && effect.payload.op === OP.IDENTIFY) {
        this.identifiedWith.push(this.budget);
        this.budget = undefined;
      }
      if (effect.type === 'open') this.held.sockets.add(effect.socket);
      if (effect.type === 'end') this.held.sockets.delete(effect.socket);
      if (effect.type === 'ask') this.held.asks.add(effect.ask);
      if (effect.type === 'drop_ask') this.held.asks.delete(effect.ask);
      if (effect.type === 'timer' || effect.type === 'cancel') {
        this.#timers.get(effect.name)?.();
        this.#timers.delete(effect.name);
      }
      if (effect.type === 'timer') {
        const { name } = effect;
        this.#timers.set(
          name,
          this.clock.after(effect.ms, () => {
            this.#timers.delete(name);
            this.feed({ type: 'timer', name });
          }),
        );
      }
    }
    return step.effects;
  }

  /**
   * The timer of this name fires now, wherever the clock stands, as a timer does on a machine that
   * was away. Without one that runs the input comes all the same.
   */
  fire(name: TimerName): GatewayEffect[] {
    this.#timers.get(name)?.();
    this.#timers.delete(name);
    return this.feed({ type: 'timer', name });
  }

  /** How many effects there are so far: hand it to `of` or `since` to read what came later. */
  mark(): number {
    return this.effects.length;
  }

  since(mark: number): GatewayEffect[] {
    return plain(this.effects.slice(mark));
  }

  of<Type extends GatewayEffect['type']>(type: Type, from = 0): EffectOf<Type>[] {
    return this.effects.slice(from).filter((effect): effect is EffectOf<Type> => effect.type === type);
  }

  /** The names of the timers that run. */
  get timers(): TimerName[] {
    return [...this.#timers.keys()].sort();
  }

  /** The socket that was opened last. */
  get socket(): number {
    assert.ok(this.#lastSocket !== undefined, 'no socket was opened');
    return this.#lastSocket.socket;
  }

  /** The address the last socket was opened to. */
  get address(): string {
    return this.#lastSocket?.address ?? '';
  }

  /** The question that was asked last. */
  get asked(): number {
    assert.ok(this.#lastAsk !== undefined, 'nothing was asked');
    return this.#lastAsk;
  }

  /** The last socket and the last question, or a number nobody was given. */
  get latest(): { socket: number; ask: number } {
    return { socket: this.#lastSocket?.socket ?? 0, ask: this.#lastAsk ?? 0 };
  }

  /** What was said about the connection, in order. */
  get said(): GatewayConnection[] {
    return this.of('connection').map((effect) => effect.connection);
  }

  get dispatches(): GatewayDispatch[] {
    return this.of('dispatch').map((effect) => effect.dispatch);
  }

  /** The time of the timer that was set last under this name. */
  lastTimer(name: TimerName): number | undefined {
    return this.of('timer')
      .filter((effect) => effect.name === name)
      .at(-1)?.ms;
  }

  start(): GatewayEffect[] {
    return this.feed({ type: 'start' });
  }

  /** GET /gateway/bot answers: the first address and a limit nobody has touched, unless told otherwise. */
  answer(over: Partial<SessionStarts> & { url?: string } = {}): GatewayEffect[] {
    return this.feed({
      type: 'answer',
      ask: this.asked,
      answer: {
        ok: true,
        url: over.url ?? FIRST,
        sessionStartLimit: {
          remaining: over.remaining ?? 1000,
          resetAfterMs: over.resetAfterMs ?? DAY_MS,
        },
      },
    });
  }

  /** GET /gateway/bot fails. */
  fail(code: ChatErrorCode, retryAfterMs?: number): GatewayEffect[] {
    const answer: GatewayBotAnswer =
      retryAfterMs === undefined ? { ok: false, code } : { ok: false, code, retryAfterMs };
    return this.feed({ type: 'answer', ask: this.asked, answer });
  }

  /** A payload arrives on the current socket, or on another. */
  text(payload: unknown, socket: number = this.socket): GatewayEffect[] {
    return this.feed({ type: 'text', socket, text: JSON.stringify(payload) });
  }

  hello(interval: unknown = INTERVAL): GatewayEffect[] {
    return this.text({ t: null, s: null, op: OP.HELLO, d: { heartbeat_interval: interval } });
  }

  ready(over: ReadyOverrides = {}): GatewayEffect[] {
    return this.text({
      t: 'READY',
      s: over.s ?? 1,
      op: OP.DISPATCH,
      d: {
        v: 10,
        user: 'user' in over ? over.user : { id: IDS.bot, username: 'bridge', bot: true },
        guilds: [{ id: IDS.guild, unavailable: true }],
        session_id: 'sessionId' in over ? over.sessionId : 'session-one',
        resume_gateway_url: 'resume' in over ? over.resume : NAMED,
        application: 'application' in over ? over.application : { id: IDS.application, flags: 0 },
      },
    });
  }

  dispatch(t: unknown, s: unknown, d: unknown = {}): GatewayEffect[] {
    return this.text({ t, s, op: OP.DISPATCH, d });
  }

  ack(): GatewayEffect[] {
    return this.text({ t: null, s: null, op: OP.HEARTBEAT_ACK, d: null });
  }

  /** The current socket is over. */
  close(code = 1006): GatewayEffect[] {
    return this.feed({ type: 'closed', socket: this.socket, code });
  }

  /** The current socket has opened. */
  opened(): GatewayEffect[] {
    return this.feed({ type: 'opened', socket: this.socket });
  }

  /** From nothing to a running session: the question, the socket, Hello, Identify, READY. */
  connect(): void {
    this.start();
    this.answer();
    this.opened();
    this.hello();
    this.ready();
  }

  /** From a running session to a resumed one, after the gateway asked for a reconnect. */
  resume(seq: number): void {
    this.text({ op: OP.RECONNECT, d: null });
    this.passWait();
    this.opened();
    this.hello();
    this.dispatch('RESUMED', seq);
  }

  /** Let the wait pass that runs when the rules are waiting; nothing otherwise. */
  passWait(): void {
    if (this.state.phase.name === 'waiting') this.clock.advance(this.lastTimer('phase') ?? 0);
  }
}

/** Whether the rules can read an answer: an address the token may travel to, and a limit in numbers. */
function readable(
  answer: GatewayBotAnswer,
  config: GatewayConfig,
): answer is Extract<GatewayBotAnswer, { ok: true }> {
  if (!answer.ok) return false;
  const { remaining, resetAfterMs } = answer.sessionStartLimit;
  const address = config.address ?? gatewayAddress(answer.url);
  const counted = Number.isSafeInteger(remaining) && remaining >= 0;
  return address !== undefined && counted && Number.isFinite(resetAfterMs) && resetAfterMs >= 0;
}

/** The payloads the rules asked to be sent, in order. */
function sent(bench: Bench, from = 0): { op: number; d: unknown; token: boolean }[] {
  return bench.of('send', from).map((effect) => ({ ...effect.payload, token: effect.token }));
}

// ----------------------------------------------------------------------------- the numbers

describe('Discord gateway rules: the numbers of the protocol', SUITE, () => {
  it('has the eight opcodes a bot without voice meets, as the documentation numbers them', () => {
    assert.deepEqual(OP, {
      DISPATCH: 0,
      HEARTBEAT: 1,
      IDENTIFY: 2,
      RESUME: 6,
      RECONNECT: 7,
      INVALID_SESSION: 9,
      HELLO: 10,
      HEARTBEAT_ACK: 11,
    });
    // The stand-in keeps its own reading of the same page: a slip in one of the two shows here.
    for (const [name, code] of Object.entries(OP)) {
      assert.equal(code, STAND_IN_OP[name as keyof typeof OP], name);
    }
  });

  it('has every intent of the documentation, as the stand-in reads them', () => {
    assert.deepEqual(INTENT, STAND_IN_INTENT);
    assert.equal(INTENT.GUILDS, 1);
    assert.equal(INTENT.GUILD_MESSAGES, 512);
    assert.equal(INTENT.GUILD_MESSAGE_REACTIONS, 1024);
    assert.equal(INTENT.DIRECT_MESSAGES, 4096);
    assert.equal(INTENT.MESSAGE_CONTENT, 32768);
    assert.equal(INTENT.DIRECT_MESSAGE_POLLS, 33554432);
  });

  it('asks for version 10 and JSON without compression', () => {
    assert.equal(GATEWAY_VERSION, 10);
    assert.equal(GATEWAY_VERSION, API_VERSION);
    assert.equal(GATEWAY_QUERY, 'v=10&encoding=json');
  });

  it('has a row for every close code of the documentation', () => {
    const expected: Record<number, CloseVerdict> = {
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
    assert.deepEqual(CLOSE_CODES, expected);
    // The stand-in's reading of the page: the same codes, and the same ones forbid a reconnect.
    assert.deepEqual(
      Object.keys(CLOSE_CODES).map(Number),
      Object.values(CLOSE).sort((one, other) => one - other),
    );
    for (const [code, verdict] of Object.entries(CLOSE_CODES)) {
      const reconnects = verdict === 'resume' || verdict === 'new_session';
      assert.equal(reconnects, !CLOSE_WITHOUT_RECONNECT.has(Number(code)), `close code ${code}`);
    }
    assert.equal(CLOSE_ENDING_SESSION, 1000);
  });

  it('paces session starts by what remains', () => {
    assert.deepEqual(SESSION_START_PACE, [
      { atLeast: 900, waitMs: 0 },
      { atLeast: 500, waitMs: 30_000 },
      { atLeast: 100, waitMs: 300_000 },
    ]);
    assert.equal(SESSION_START_PACE.at(-1)?.atLeast, SESSION_START_FLOOR);
    const rows: [number, number | 'reset'][] = [
      [5000, 0],
      [1000, 0],
      [900, 0],
      [899, 30_000],
      [500, 30_000],
      [499, 300_000],
      [100, 300_000],
      [99, 'reset'],
      [1, 'reset'],
      [0, 'reset'],
    ];
    for (const [remaining, wait] of rows)
      assert.equal(sessionStartWait(remaining), wait, `${remaining} left`);
  });

  it('paces them so that a restart loop at ten seconds never uses up the day', () => {
    // A daemon that dies after every Identify and is started again ten seconds later, for a whole day.
    let remaining = 1000;
    let identifies = 0;
    for (let now = 0; ; now += 10_000) {
      const wait = sessionStartWait(remaining);
      assert.notEqual(wait, 'reset', `the loop came down to ${remaining} session starts`);
      if (wait === 'reset') break;
      now += wait;
      if (now >= DAY_MS) break;
      remaining -= 1;
      identifies += 1;
    }
    assert.ok(remaining > SESSION_START_FLOOR, `${remaining} session starts were left after a day`);
    assert.ok(identifies < 1000 - SESSION_START_FLOOR, `${identifies} Identifies in a day`);
  });

  it('paces them so that a client that identifies as fast as it may never uses up the day either', () => {
    // No restart: one Identify after another, each as soon as the pace and the spacing allow.
    let remaining = 1000;
    for (let now = 0; now < DAY_MS; ) {
      const wait = sessionStartWait(remaining);
      assert.notEqual(wait, 'reset', `the loop came down to ${remaining} session starts`);
      if (wait === 'reset') break;
      now += Math.max(wait, DEFAULT_TIMING.identifySpacingMs);
      if (now < DAY_MS) remaining -= 1;
    }
    assert.ok(remaining > SESSION_START_FLOOR, `${remaining} session starts were left after a day`);
  });

  it('has these times as its defaults', () => {
    assert.deepEqual(DEFAULT_TIMING, {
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
    });
    assert.equal(RESUME_TRIES, 3);
  });
});

describe('Discord gateway rules: the address of a socket', SUITE, () => {
  it('takes wss anywhere and ws on a loopback host, and puts the version and the encoding in the query', () => {
    const rows: [string, string][] = [
      ['wss://gateway.discord.gg', 'wss://gateway.discord.gg/?v=10&encoding=json'],
      ['wss://gateway.discord.gg/', 'wss://gateway.discord.gg/?v=10&encoding=json'],
      ['WSS://Gateway.Discord.GG/', 'wss://gateway.discord.gg/?v=10&encoding=json'],
      ['wss://gateway-us-east1-b.discord.gg:443', 'wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json'],
      ['wss://example.com:8443/path', 'wss://example.com:8443/path?v=10&encoding=json'],
      ['ws://127.0.0.1:8080/gateway/', 'ws://127.0.0.1:8080/gateway/?v=10&encoding=json'],
      ['ws://localhost:1/resume', 'ws://localhost:1/resume?v=10&encoding=json'],
      ['ws://[::1]:5', 'ws://[::1]:5/?v=10&encoding=json'],
    ];
    for (const [base, opened] of rows) assert.equal(gatewayAddress(base), opened, base);
  });

  it('replaces whatever query and fragment the address came with', () => {
    assert.equal(
      gatewayAddress('wss://gateway.discord.gg/?v=6&encoding=etf&compress=zlib-stream#part'),
      'wss://gateway.discord.gg/?v=10&encoding=json',
    );
    assert.equal(gatewayAddress('ws://127.0.0.1:9/x?other=1'), 'ws://127.0.0.1:9/x?v=10&encoding=json');
  });

  it('refuses every address the token must not travel to', () => {
    const refused = [
      'ws://gateway.discord.gg',
      'ws://192.168.0.10:8080',
      'ws://127.0.0.1.example.com',
      'ws://localhost.example.com',
      'ws://0.0.0.0',
      'ws://127.0.0.2',
      'http://127.0.0.1:8080',
      'https://gateway.discord.gg',
      'file:///tmp/socket',
      'gateway.discord.gg',
      '//gateway.discord.gg',
      'not an address',
      'wss://',
      '',
    ];
    for (const base of refused) assert.equal(gatewayAddress(base), undefined, base);
  });
});

describe('Discord gateway rules: the wait between attempts', SUITE, () => {
  it('is nothing when nothing failed', () => {
    assert.equal(reconnectWait(0, 0.7, DEFAULT_TIMING), 0);
    assert.equal(reconnectWait(-1, 0.7, DEFAULT_TIMING), 0);
  });

  it('doubles with every failure, has a random part, and stays between a second and fifteen', () => {
    const rows: [number, number, number][] = [
      [1, 0, 1000],
      [1, 0.5, 1500],
      [1, 0.999, 1999],
      [2, 0, 2000],
      [2, 0.5, 3000],
      [3, 0, 4000],
      [3, 0.999, 7996],
      [4, 0, 7500],
      [4, 0.5, 11_250],
      [4, 0.999, 14_992],
      [5, 0, 7500],
      [1000, 0.999, 14_992],
    ];
    for (const [failures, random, wait] of rows) {
      assert.equal(reconnectWait(failures, random, DEFAULT_TIMING), wait, `${failures} failures, ${random}`);
    }
  });

  it('is never faster than a second and never slower than fifteen, however many failures there were', () => {
    let least = 0;
    for (let failures = 1; failures <= 2000; failures += failures < 70 ? 1 : 193) {
      for (const random of [0, 0.000001, 0.25, 0.5, 0.75, 0.999999]) {
        const wait = reconnectWait(failures, random, DEFAULT_TIMING);
        assert.ok(Number.isInteger(wait), `${wait} is no whole number`);
        assert.ok(wait >= 1000, `${wait} ms after ${failures} failures is faster than a second`);
        assert.ok(wait <= 15_000, `${wait} ms after ${failures} failures is slower than fifteen seconds`);
      }
      const shortest = reconnectWait(failures, 0, DEFAULT_TIMING);
      assert.ok(shortest >= least, `the shortest wait shrank at ${failures} failures`);
      least = shortest;
    }
    assert.equal(least, 7500);
  });

  it('never goes below the shortest wait, even when the longest is no more than that', () => {
    const timing = { ...DEFAULT_TIMING, reconnectMinMs: 1000, reconnectMaxMs: 1000 };
    for (const failures of [1, 2, 9]) assert.equal(reconnectWait(failures, 0, timing), 1000);
  });
});

// ----------------------------------------------------------------------------- connecting

describe('Discord gateway rules: connecting', SUITE, () => {
  it('asks GET /gateway/bot first and opens nothing before the answer', () => {
    const bench = new Bench();

    const effects = bench.start();

    assert.deepEqual(plain(effects), [
      { type: 'ask', ask: 1 },
      { type: 'timer', name: 'phase', ms: 30_000 },
    ]);
    assert.deepEqual(bench.of('open'), []);
    assert.deepEqual(bench.said, []);
  });

  it('opens the address that was handed out, with the version and the encoding', () => {
    const bench = new Bench();
    bench.start();

    const effects = bench.answer({ url: 'wss://gateway.example.com' });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'open', socket: 2, address: FIRST_OPENED },
      { type: 'timer', name: 'phase', ms: 20_000 },
    ]);
  });

  it('sends Identify on Hello with the intents and the properties, and leaves the token to the shell', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();

    const effects = bench.hello();

    assert.deepEqual(plain(effects), [
      { type: 'timer', name: 'heartbeat', ms: 22_500 },
      {
        type: 'send',
        socket: 2,
        payload: { op: 2, d: { intents: INTENTS, properties: PROPERTIES } },
        token: true,
      },
      { type: 'timer', name: 'phase', ms: 300_000 },
    ]);
  });

  it('sends the first heartbeat after the interval times the random part', () => {
    for (const [random, delay] of [
      [0, 0],
      [0.25, 11_250],
      [0.5, 22_500],
      [0.999999, 44_999],
    ] as const) {
      const bench = new Bench({ timing: { ...DEFAULT_TIMING, readyTimeoutMs: 10 * INTERVAL } });
      bench.start();
      bench.answer();
      bench.random = random;
      bench.hello();
      const mark = bench.mark();

      bench.clock.advance(Math.max(0, delay - 1));
      const early = delay === 0 ? [] : sent(bench, mark);
      bench.clock.advance(delay === 0 ? 0 : 1);

      assert.deepEqual(early, [], `a heartbeat went out before ${delay} ms`);
      assert.deepEqual(sent(bench, mark), [{ op: 1, d: null, token: false }], `random part ${random}`);
    }
  });

  it('READY starts the session: the connection is said to be there, READY is handed on and the start is done', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();

    const effects = bench.ready();

    assert.deepEqual(plain(effects).slice(0, 2), [
      { type: 'cancel', name: 'phase' },
      { type: 'connection', connection: { state: 'connected', resumed: false } },
    ]);
    assert.deepEqual(
      plain(effects)
        .slice(2)
        .map((effect) => effect.type),
      ['dispatch', 'started'],
    );
    assert.deepEqual(bench.of('started'), [
      { type: 'started', identity: { botUserId: IDS.bot, applicationId: IDS.application } },
    ]);
    assert.equal(bench.dispatches[0]?.t, 'READY');
    assert.equal(bench.dispatches[0]?.s, 1);
    assert.deepEqual(bench.state.session, { id: 'session-one', seq: 1, resumeAddress: NAMED_OPENED });
    assert.deepEqual(bench.state.phase, { name: 'connected', socket: 2, since: bench.clock.now() });
    assert.deepEqual(bench.timers, ['heartbeat']);
  });

  it('waits for READY for as long as the heartbeats are acknowledged, up to five minutes', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.random = 0;
    bench.hello();
    const mark = bench.mark();

    // An outage: the gateway acknowledges every heartbeat and does not answer the Identify.
    for (let passed = 0; passed < 285_000; passed += 15_000) {
      bench.clock.advance(15_000);
      bench.ack();
    }
    bench.clock.advance(14_999);
    const early = bench.of('end', mark);
    const waiting = bench.state.phase;
    bench.clock.advance(1);

    assert.deepEqual(early, [], 'an Identify whose heartbeats were acknowledged was given up');
    assert.deepEqual(waiting, { name: 'greeted', socket: 2, purpose: 'identify' });
    assert.deepEqual(bench.of('end', mark), [{ type: 'end', socket: 2 }]);
    assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' });
    assert.equal(sent(bench).filter((payload) => payload.op === OP.IDENTIFY).length, 1);
  });

  it('takes a READY that comes late: the Identify is not sent a second time', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.random = 0;
    bench.hello();
    for (let passed = 0; passed < 240_000; passed += 15_000) {
      bench.clock.advance(15_000);
      bench.ack();
    }

    bench.ready();

    assert.deepEqual(bench.said, [{ state: 'connected', resumed: false }]);
    assert.equal(sent(bench).filter((payload) => payload.op === OP.IDENTIFY).length, 1);
    assert.equal(bench.of('ask').length, 1);
    assert.equal(bench.of('open').length, 1);
  });

  it('remembers that the socket was opened, for the line it logs when Hello does not come', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.feed({ type: 'opened', socket: 99 });
    assert.equal(bench.state.phase.name === 'opening' && bench.state.phase.opened, false);

    const effects = bench.feed({ type: 'opened', socket: bench.socket });
    bench.clock.advance(20_000);

    assert.deepEqual(effects, []);
    const line = bench.of('log').find((log) => /did not say Hello/.test(log.message));
    assert.deepEqual(line?.fields, { opened: true });
  });

  it('identifies once on a socket: a second Hello changes nothing', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();

    assert.deepEqual(bench.hello(), []);
    bench.ready();
    assert.deepEqual(bench.hello(), []);

    assert.equal(sent(bench).filter((payload) => payload.op === OP.IDENTIFY).length, 1);
  });

  it('gives up a socket whose Hello names no interval it can keep, and tries again after a wait', () => {
    for (const interval of [undefined, null, '45000', 0, -1, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bench = new Bench();
      bench.start();
      bench.answer();

      const effects = bench.text({ op: OP.HELLO, d: { heartbeat_interval: interval } });

      assert.deepEqual(
        plain(effects),
        [
          { type: 'cancel', name: 'phase' },
          { type: 'end', socket: 2 },
          { type: 'connection', connection: { state: 'retrying' } },
          { type: 'timer', name: 'phase', ms: 1500 },
        ],
        `interval ${String(interval)}`,
      );
      assert.deepEqual(sent(bench), []);
      assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' });
    }
  });

  it('gives up a socket whose Hello has no data at all, or an interval beyond every number', () => {
    for (const text of ['{"op":10}', '{"op":10,"d":null}', '{"op":10,"d":{"heartbeat_interval":1e999}}']) {
      const bench = new Bench();
      bench.start();
      bench.answer();

      bench.feed({ type: 'text', socket: bench.socket, text });

      assert.deepEqual(sent(bench), [], text);
      assert.deepEqual(bench.of('end'), [{ type: 'end', socket: 2 }], text);
      assert.deepEqual(bench.timers, ['phase'], text);
    }
  });

  it('takes the shortest interval it was told to accept', () => {
    const bench = new Bench({ timing: { ...DEFAULT_TIMING, shortestHeartbeatMs: 40 } });
    bench.start();
    bench.answer();

    bench.hello(40);

    assert.deepEqual(bench.state.heartbeat, { socket: 2, intervalMs: 40, awaitingAck: false });
  });
});

// ----------------------------------------------------------------------------- heartbeats

describe('Discord gateway rules: heartbeats', SUITE, () => {
  it('sends one every interval, each with the last sequence number of the session', () => {
    const bench = new Bench();
    bench.connect();
    const mark = bench.mark();

    bench.clock.advance(22_500);
    bench.ack();
    bench.dispatch('MESSAGE_CREATE', 2);
    bench.dispatch('MESSAGE_CREATE', 3);
    bench.clock.advance(INTERVAL - 1);
    const beforeTheSecond = sent(bench, mark).length;
    bench.clock.advance(1);
    bench.ack();
    bench.clock.advance(INTERVAL);

    assert.equal(beforeTheSecond, 1, 'the second heartbeat went out before its interval had passed');
    assert.deepEqual(sent(bench, mark), [
      { op: 1, d: 1, token: false },
      { op: 1, d: 3, token: false },
      { op: 1, d: 3, token: false },
    ]);
  });

  it('carries null while there is no session', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.random = 0;
    bench.hello();
    const mark = bench.mark();

    bench.clock.advance(0);

    assert.deepEqual(sent(bench, mark), [{ op: 1, d: null, token: false }]);
  });

  it('keeps a connection whose heartbeats are acknowledged', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(22_500);

    for (let beat = 0; beat < 50; beat += 1) {
      bench.ack();
      bench.clock.advance(INTERVAL);
    }

    assert.equal(bench.state.phase.name, 'connected');
    assert.deepEqual(bench.of('end'), []);
    assert.equal(sent(bench).filter((payload) => payload.op === OP.HEARTBEAT).length, 51);
  });

  it('takes the acknowledgement as the documentation writes it, and with the empty fields every payload has', () => {
    // documented: events/gateway (Example Heartbeat ACK) shows the opcode alone; events/gateway-events
    // (Payload Structure) gives every payload a `d`, an `s` and a `t`, null where they say nothing.
    for (const acknowledgement of [
      { op: 11 },
      { op: 11, d: null },
      { t: null, s: null, op: 11, d: null },
      { op: 11, d: { anything: 'else' }, s: 7, t: 'X' },
    ]) {
      const bench = new Bench();
      bench.connect();
      bench.clock.advance(22_500);
      const waiting = bench.state.heartbeat?.awaitingAck;

      bench.text(acknowledgement);
      bench.clock.advance(INTERVAL);

      const where = JSON.stringify(acknowledgement);
      assert.equal(waiting, true, where);
      assert.deepEqual(bench.of('end'), [], where);
      assert.equal(sent(bench).filter((payload) => payload.op === OP.HEARTBEAT).length, 2, where);
      assert.equal(bench.state.session?.seq, 1, 'an acknowledgement moved the sequence number');
    }
  });

  it('takes a peer for dead when a heartbeat is not acknowledged by the time the next is due: the socket is ended and the session resumed', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(22_500);
    bench.ack();
    bench.clock.advance(INTERVAL);
    const mark = bench.mark();

    bench.clock.advance(INTERVAL - 1);
    const early = bench.since(mark);
    bench.clock.advance(1);

    assert.deepEqual(early, [], 'the peer was given up before the next heartbeat was due');
    assert.deepEqual(bench.since(mark), [
      { type: 'end', socket: 2 },
      { type: 'connection', connection: { state: 'reconnecting' } },
      { type: 'open', socket: 3, address: NAMED_OPENED },
      { type: 'timer', name: 'phase', ms: 20_000 },
    ]);
    assert.deepEqual(bench.state.session, { id: 'session-one', seq: 1, resumeAddress: NAMED_OPENED });
  });

  it('notices a peer that stops answering within two intervals, whenever it stops', () => {
    for (const random of [0, 0.3, 0.999999]) {
      for (const silentAfter of [0, 1, 20_000, INTERVAL - 1, INTERVAL, 100_000]) {
        const bench = new Bench();
        bench.start();
        bench.answer();
        bench.random = random;
        bench.hello();
        bench.ready();
        // The peer answers every heartbeat until it goes silent.
        const silentAt = bench.clock.now() + silentAfter;
        let acknowledged = bench.of('send').length;
        const step = 500;
        while (bench.of('end').length === 0) {
          assert.ok(
            bench.clock.now() - silentAt <= 2 * INTERVAL,
            'the dead peer was not noticed in two intervals',
          );
          bench.clock.advance(step);
          const sends = bench.of('send').length;
          if (sends > acknowledged && bench.clock.now() <= silentAt) bench.ack();
          acknowledged = sends;
        }
      }
    }
  });

  it('answers a Heartbeat of the gateway at once, and the next one is due a whole interval later', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(10_000);
    const mark = bench.mark();

    const effects = bench.text({ op: OP.HEARTBEAT, d: null });
    bench.clock.advance(INTERVAL - 1);
    const beforeTheInterval = sent(bench, mark).length;
    bench.ack();
    bench.clock.advance(1);

    assert.deepEqual(plain(effects), [
      { type: 'send', socket: 2, payload: { op: 1, d: 1 }, token: false },
      { type: 'timer', name: 'heartbeat', ms: INTERVAL },
    ]);
    assert.equal(beforeTheInterval, 1);
    assert.equal(sent(bench, mark).length, 2);
  });

  it('expects the acknowledgement of a heartbeat the gateway asked for like that of any other', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(22_500);
    bench.ack();

    bench.text({ op: OP.HEARTBEAT, d: null });
    bench.clock.advance(INTERVAL);

    assert.deepEqual(bench.of('end'), [{ type: 'end', socket: 2 }]);
  });

  it('answers a Heartbeat that comes before Hello, and sets no timer for it', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();

    const effects = bench.text({ op: OP.HEARTBEAT, d: null });

    assert.deepEqual(plain(effects), [
      { type: 'send', socket: 2, payload: { op: 1, d: null }, token: false },
    ]);
    assert.deepEqual(bench.timers, ['phase']);
  });

  it('takes no offence at an acknowledgement nobody waited for', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    assert.deepEqual(bench.ack(), []);
    bench.hello();
    bench.ready();

    assert.deepEqual(bench.ack(), []);
    assert.deepEqual(bench.state.heartbeat, { socket: 2, intervalMs: INTERVAL, awaitingAck: false });
  });

  it('gives up a socket that is dead before READY came', () => {
    const bench = new Bench({ timing: { ...DEFAULT_TIMING, readyTimeoutMs: 10 * INTERVAL } });
    bench.start();
    bench.answer();
    bench.random = 0;
    bench.hello();
    bench.clock.advance(0);
    const mark = bench.mark();

    bench.clock.advance(INTERVAL);

    assert.deepEqual(bench.since(mark), [
      { type: 'cancel', name: 'phase' },
      { type: 'end', socket: 2 },
      { type: 'connection', connection: { state: 'retrying' } },
      { type: 'timer', name: 'phase', ms: 1000 },
    ]);
  });
});

// ----------------------------------------------------------------------------- dispatches

describe('Discord gateway rules: dispatches', SUITE, () => {
  it('hands every dispatch on in the order it came, with its name, its sequence number and its data', () => {
    const bench = new Bench();
    bench.connect();

    bench.dispatch('GUILD_CREATE', 2, { id: IDS.guild });
    bench.dispatch('MESSAGE_CREATE', 3, { content: 'one' });
    bench.dispatch('MESSAGE_CREATE', 4, { content: 'two' });

    assert.deepEqual(bench.dispatches.slice(1), [
      { t: 'GUILD_CREATE', s: 2, d: { id: IDS.guild } },
      { t: 'MESSAGE_CREATE', s: 3, d: { content: 'one' } },
      { t: 'MESSAGE_CREATE', s: 4, d: { content: 'two' } },
    ]);
    assert.equal(bench.state.session?.seq, 4);
  });

  it('hands a sequence number on once: one that is not above the last is dropped', () => {
    const bench = new Bench();
    bench.connect();
    bench.dispatch('MESSAGE_CREATE', 2, { content: 'first' });
    bench.dispatch('MESSAGE_CREATE', 3, { content: 'second' });

    const again = bench.dispatch('MESSAGE_CREATE', 3, { content: 'second, again' });
    const older = bench.dispatch('MESSAGE_CREATE', 2, { content: 'first, again' });
    const ready = bench.dispatch('MESSAGE_CREATE', 1, { content: 'as old as READY' });
    bench.dispatch('MESSAGE_CREATE', 7, { content: 'after a gap' });

    assert.deepEqual([again, older, ready], [[], [], []]);
    assert.deepEqual(
      bench.dispatches.map((dispatch) => dispatch.s),
      [1, 2, 3, 7],
    );
    assert.equal(bench.state.session?.seq, 7);
  });

  it('drops a dispatch without a sequence number or without a name', () => {
    const bench = new Bench();
    bench.connect();

    for (const s of [null, undefined, '2', 2.5, Number.NaN, 2 ** 60]) bench.dispatch('MESSAGE_CREATE', s);
    for (const t of [null, undefined, 7, {}]) bench.dispatch(t, 2);

    assert.deepEqual(
      bench.dispatches.map((dispatch) => dispatch.t),
      ['READY'],
    );
    assert.equal(bench.state.session?.seq, 1);
  });

  it('drops a dispatch that comes before READY, and one that comes before Hello', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    const beforeHello = bench.dispatch('MESSAGE_CREATE', 1);
    bench.hello();

    const beforeReady = bench.dispatch('MESSAGE_CREATE', 1);
    const resumed = bench.dispatch('RESUMED', 2);
    const resumedWithoutNumber = bench.dispatch('RESUMED', null);

    assert.deepEqual(beforeHello, []);
    assert.deepEqual(plain(beforeReady), []);
    assert.deepEqual(plain(resumed), []);
    assert.deepEqual(plain(resumedWithoutNumber), []);
    assert.deepEqual(bench.dispatches, []);
    assert.deepEqual(bench.said, []);
    assert.equal(bench.state.phase.name, 'greeted');
  });

  it('names an event in a log line only when the name has the form of one, and cuts it to 64 characters', () => {
    const rows: [string, string][] = [
      ['MESSAGE_CREATE', 'MESSAGE_CREATE'],
      ['GUILD_AUDIT_LOG_ENTRY_CREATE', 'GUILD_AUDIT_LOG_ENTRY_CREATE'],
      ['A1_B', 'A1_B'],
      ['X', 'X'],
      ['X'.repeat(64), 'X'.repeat(64)],
      ['X'.repeat(200), 'X'.repeat(64)],
      ['message_create', 'other'],
      ['Message Create', 'other'],
      ['MESSAGE CREATE', 'other'],
      ['MESSAGE_CREATE\n', 'other'],
      ['_MESSAGE', 'other'],
      ['1MESSAGE', 'other'],
      ['', 'other'],
      [TOKEN, 'other'],
      [TOKEN.toUpperCase(), 'other'],
      [`MESSAGE_CREATE ${TOKEN}`, 'other'],
      [`${'X'.repeat(60)}${TOKEN}`, 'other'],
    ];
    for (const [name, logged] of rows) {
      assert.equal(nameForLog(name), logged, JSON.stringify(name));
      // The two lines of the rules that name an event: one without a sequence number, one before READY.
      const inSession = new Bench();
      inSession.connect();
      const beforeReady = new Bench();
      beforeReady.start();
      beforeReady.answer();
      beforeReady.hello();
      for (const bench of [inSession, beforeReady]) {
        const mark = bench.mark();
        bench.dispatch(name, bench === inSession ? null : 5);
        assert.deepEqual(
          bench.of('log', mark).map((log) => log.fields),
          [{ t: logged }],
          JSON.stringify(name),
        );
      }
    }
  });

  it('ignores a frame that is no payload and an opcode it has no use for', () => {
    const bench = new Bench();
    bench.connect();
    const before = bench.state;

    for (const text of ['', 'not json', '[]', '"text"', 'null', '{}', '{"op":"0"}', '{"d":1}']) {
      assert.deepEqual(plain(bench.feed({ type: 'text', socket: bench.socket, text })), [], text);
    }
    const logged = bench.of('log').filter((log) => /a frame that is no payload/.test(log.message)).length;
    for (const op of [3, 4, 5, 8, 12, 31, 43, -1, 1.5]) assert.deepEqual(bench.text({ op, d: null }), []);

    assert.equal(logged, 8);
    assert.deepEqual(bench.state, before);
  });

  it('takes nothing from a socket that is not the current one', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(60_000);
    bench.ack();
    bench.text({ op: OP.RECONNECT, d: null });
    const before = bench.state;

    assert.deepEqual(before.phase, { name: 'opening', socket: 3, purpose: 'resume', opened: false });
    for (const socket of [2, 1, 99]) {
      assert.deepEqual(bench.text({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} }, socket), []);
      assert.deepEqual(bench.text({ op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }, socket), []);
      assert.deepEqual(bench.text({ op: OP.INVALID_SESSION, d: false }, socket), []);
      assert.deepEqual(bench.feed({ type: 'closed', socket, code: 4004 }), []);
      assert.deepEqual(bench.feed({ type: 'no_token', socket }), []);
      assert.deepEqual(bench.feed({ type: 'opened', socket }), []);
    }

    assert.deepEqual(bench.state, before);
  });
});

// ----------------------------------------------------------------------------- resuming

describe('Discord gateway rules: resuming', SUITE, () => {
  /** A session that has run for a minute, so that its loss is no failed attempt. */
  function running(config: Partial<GatewayConfig> = {}): Bench {
    const bench = new Bench(config);
    bench.connect();
    bench.dispatch('MESSAGE_CREATE', 2);
    bench.clock.advance(22_500);
    bench.ack();
    bench.clock.advance(40_000);
    return bench;
  }

  it('Reconnect: the socket is ended and a new one goes to the address READY named, at once', () => {
    const bench = running();

    const effects = bench.text({ op: OP.RECONNECT, d: null });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'heartbeat' },
      { type: 'end', socket: 2 },
      { type: 'connection', connection: { state: 'reconnecting' } },
      { type: 'open', socket: 3, address: NAMED_OPENED },
      { type: 'timer', name: 'phase', ms: 20_000 },
    ]);
    assert.deepEqual(bench.of('ask').length, 1, 'a resume asked for the budget');
  });

  it('sends Resume on Hello with the session and its last sequence number, and leaves the token to the shell', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });

    const effects = bench.hello();

    assert.deepEqual(plain(effects), [
      { type: 'timer', name: 'heartbeat', ms: 22_500 },
      { type: 'send', socket: 3, payload: { op: 6, d: { session_id: 'session-one', seq: 2 } }, token: true },
      { type: 'timer', name: 'phase', ms: 300_000 },
    ]);
  });

  it('RESUMED: the connection is said to be there again, as a resumed one, and RESUMED is handed on', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });
    bench.hello();

    const effects = bench.dispatch('RESUMED', 3, { _trace: [] });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'connection', connection: { state: 'connected', resumed: true } },
      { type: 'dispatch', dispatch: { t: 'RESUMED', s: 3, d: { _trace: [] } } },
    ]);
    assert.deepEqual(bench.state.phase, { name: 'connected', socket: 3, since: bench.clock.now() });
    assert.equal(bench.of('started').length, 1, 'the start was reported a second time');
  });

  it('hands the replay on in order before RESUMED, and what the session has seen already not again', () => {
    const bench = running();
    bench.dispatch('MESSAGE_CREATE', 3, { content: 'seen' });
    bench.text({ op: OP.RECONNECT, d: null });
    bench.hello();
    const mark = bench.mark();

    // A gateway that replays from further back than it was asked to.
    bench.dispatch('MESSAGE_CREATE', 2, { content: 'old' });
    bench.dispatch('MESSAGE_CREATE', 3, { content: 'seen' });
    bench.dispatch('MESSAGE_CREATE', 4, { content: 'missed one' });
    bench.dispatch('MESSAGE_CREATE', 5, { content: 'missed two' });
    const beforeResumed = bench.said.at(-1);
    bench.dispatch('RESUMED', 6);
    bench.dispatch('MESSAGE_CREATE', 7, { content: 'new' });

    assert.deepEqual(
      bench.of('dispatch', mark).map((effect) => [effect.dispatch.t, effect.dispatch.s]),
      [
        ['MESSAGE_CREATE', 4],
        ['MESSAGE_CREATE', 5],
        ['RESUMED', 6],
        ['MESSAGE_CREATE', 7],
      ],
    );
    assert.deepEqual(beforeResumed, { state: 'reconnecting' });
    assert.deepEqual(bench.said.at(-1), { state: 'connected', resumed: true });
  });

  it('RESUMED ends the replay also when it has no sequence number of its own, or an old one', () => {
    for (const s of [null, undefined, 2, 1]) {
      const bench = running();
      bench.text({ op: OP.RECONNECT, d: null });
      bench.hello();

      bench.dispatch('RESUMED', s);
      bench.dispatch('MESSAGE_CREATE', 3);

      assert.equal(bench.state.phase.name, 'connected', `RESUMED with s ${String(s)}`);
      assert.deepEqual(bench.said.at(-1), { state: 'connected', resumed: true });
      assert.deepEqual(
        bench.dispatches.map((dispatch) => [dispatch.t, dispatch.s]),
        [
          ['READY', 1],
          ['MESSAGE_CREATE', 2],
          ['MESSAGE_CREATE', 3],
        ],
      );
    }
  });

  it('a RESUMED on a socket that is not resuming is a dispatch like any other', () => {
    const bench = running();

    const effects = bench.dispatch('RESUMED', 3);

    assert.deepEqual(plain(effects), [{ type: 'dispatch', dispatch: { t: 'RESUMED', s: 3, d: {} } }]);
    assert.deepEqual(bench.said, [{ state: 'connected', resumed: false }]);
  });

  it('a connection that ends without a code, or with one that allows a reconnect, is resumed', () => {
    for (const code of [1006, 1005, 1000, 1001, 1011, 4000, 4001, 4002, 4003, 4005, 4008, 4006, 4999, 0]) {
      const bench = running();

      const effects = bench.close(code);

      assert.deepEqual(
        plain(effects),
        [
          { type: 'cancel', name: 'heartbeat' },
          { type: 'connection', connection: { state: 'reconnecting' } },
          { type: 'open', socket: 3, address: NAMED_OPENED },
          { type: 'timer', name: 'phase', ms: 20_000 },
        ],
        `close code ${code}`,
      );
      assert.equal(bench.state.session?.id, 'session-one');
    }
  });

  it('Invalid Session with true: the session is kept and resumed on a new socket', () => {
    const bench = running();

    const effects = bench.text({ op: OP.INVALID_SESSION, d: true });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'heartbeat' },
      { type: 'end', socket: 2 },
      { type: 'connection', connection: { state: 'reconnecting' } },
      { type: 'open', socket: 3, address: NAMED_OPENED },
      { type: 'timer', name: 'phase', ms: 20_000 },
    ]);
  });

  it('Invalid Session with false: the session is over, and after the wait Discord asks for comes the question and a new Identify', () => {
    const bench = running();
    bench.random = 0.5;

    const effects = bench.text({ op: OP.INVALID_SESSION, d: false });
    const session = bench.state.session;
    bench.clock.advance(2999);
    const early = bench.of('ask').length;
    bench.clock.advance(1);
    bench.answer();
    bench.hello();

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'heartbeat' },
      { type: 'end', socket: 2 },
      { type: 'connection', connection: { state: 'reconnecting' } },
      { type: 'timer', name: 'phase', ms: 3000 },
    ]);
    assert.equal(session, undefined);
    assert.equal(early, 1, 'the question was asked before the wait was over');
    assert.equal(bench.of('ask').length, 2);
    assert.equal(bench.address, FIRST_OPENED);
    assert.deepEqual(sent(bench).at(-1), {
      op: 2,
      d: { intents: INTENTS, properties: PROPERTIES },
      token: true,
    });
  });

  it('anything but true in an Invalid Session means false', () => {
    for (const d of [false, null, undefined, 1, 'true', {}]) {
      const bench = running();

      bench.text({ op: OP.INVALID_SESSION, d });

      assert.equal(bench.state.session, undefined, `d ${JSON.stringify(d)}`);
    }
  });

  it('waits between one and five seconds after an Invalid Session, by the random part', () => {
    for (const [random, wait] of [
      [0, 1000],
      [0.25, 2000],
      [0.999999, 4999],
    ] as const) {
      const bench = running();
      bench.random = random;

      bench.text({ op: OP.INVALID_SESSION, d: false });

      assert.equal(bench.lastTimer('phase'), wait, `random part ${random}`);
    }
  });

  it('an Identify that is answered by Invalid Session waits, asks and identifies again', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();
    bench.random = 0;

    const effects = bench.text({ op: OP.INVALID_SESSION, d: true });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'cancel', name: 'heartbeat' },
      { type: 'end', socket: 2 },
      { type: 'timer', name: 'phase', ms: 1000 },
    ]);
    assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' });
  });

  it('takes turns between the address READY named and the first one while a socket does not get as far as Hello', () => {
    const bench = running();
    bench.close(1006);
    const addresses = [bench.address];

    for (let attempt = 0; attempt < 5; attempt += 1) {
      // Refused, or never answered: either way no Hello.
      if (attempt % 2 === 0) bench.close(1006);
      else bench.clock.advance(20_000);
      assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'resume' });
      bench.passWait();
      addresses.push(bench.address);
    }
    bench.hello();
    bench.dispatch('RESUMED', 3);
    bench.clock.advance(60_000);
    bench.ack();
    bench.close(1006);

    assert.deepEqual(addresses, [
      NAMED_OPENED,
      FIRST_OPENED,
      NAMED_OPENED,
      FIRST_OPENED,
      NAMED_OPENED,
      FIRST_OPENED,
    ]);
    assert.equal(
      bench.address,
      NAMED_OPENED,
      'after a Hello the next resume starts with the address READY named again',
    );
    assert.equal(bench.of('ask').length, 1, 'a resume asked for the budget');
  });

  it('a Resume that got as far as Hello and then failed is tried again on the address READY named', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });
    bench.hello();

    bench.close(4000);
    bench.passWait();
    const afterAClose = bench.address;
    bench.hello();
    bench.clock.advance(22_500 + INTERVAL);
    bench.passWait();

    assert.equal(afterAClose, NAMED_OPENED);
    assert.equal(bench.address, NAMED_OPENED, 'a Resume that was not answered moved the next one');
    assert.equal(bench.state.unopened, 0);
  });

  it('an Identify whose socket never said Hello does not move the first Resume of the session that follows', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.close(1006);
    bench.passWait();
    bench.answer();
    bench.hello();
    bench.ready();
    bench.clock.advance(22_500);
    bench.ack();
    bench.clock.advance(40_000);

    bench.text({ op: OP.RECONNECT, d: null });

    assert.equal(bench.address, NAMED_OPENED);
    assert.equal(bench.state.unopened, 0);
  });

  it('gives the session up after three Resumes in a row that led to no RESUMED, and identifies', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });
    const outcomes: (string | undefined)[] = [];

    // Answered by a close, by nothing at all, not even an acknowledgement, and by Invalid Session with true.
    bench.hello();
    bench.close(4000);
    outcomes.push(bench.state.session?.id);
    bench.clock.advance(15_000);
    bench.hello();
    bench.clock.advance(22_500 + INTERVAL);
    outcomes.push(bench.state.session?.id);
    bench.clock.advance(15_000);
    bench.hello();
    bench.text({ op: OP.INVALID_SESSION, d: true });
    outcomes.push(bench.state.session?.id);
    bench.clock.advance(15_000);

    assert.deepEqual(outcomes, ['session-one', 'session-one', undefined]);
    assert.equal(bench.state.phase.name, 'asking');
    assert.equal(sent(bench).filter((payload) => payload.op === OP.RESUME).length, 3);
  });

  it('counts only Resumes in a row: one that is answered starts the count again', () => {
    const bench = running();
    for (let round = 0; round < 4; round += 1) {
      bench.text({ op: OP.RECONNECT, d: null });
      bench.clock.advance(15_000);
      bench.hello();
      bench.close(4000);
      bench.clock.advance(15_000);
      bench.hello();
      bench.close(4000);
      bench.clock.advance(15_000);
      bench.hello();
      bench.dispatch('RESUMED', 3 + round);
    }

    assert.equal(bench.state.session?.id, 'session-one');
    assert.equal(bench.state.unanswered, 0);
  });

  it('a socket that did not get as far as the Resume does not count against the session', () => {
    const bench = running();
    bench.close(1006);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      bench.close(1006);
      bench.clock.advance(15_000);
    }

    assert.equal(bench.state.session?.id, 'session-one');
    assert.equal(bench.state.phase.name, 'opening');
  });

  it('resumes on the first address when READY names none that is accepted', () => {
    for (const resume of [
      undefined,
      null,
      '',
      7,
      'ws://resume.example.com',
      'http://127.0.0.1:1',
      'not an address',
    ]) {
      const bench = new Bench();
      bench.start();
      bench.answer();
      bench.hello();
      bench.ready({ resume });
      bench.clock.advance(60_000);
      bench.ack();

      bench.text({ op: OP.RECONNECT, d: null });

      assert.equal(bench.state.session?.resumeAddress, undefined, `resume address ${String(resume)}`);
      assert.equal(bench.address, FIRST_OPENED);
      assert.equal(bench.of('log').filter((log) => /READY names no address/.test(log.message)).length, 1);
    }
  });

  it('with a gateway address of its own every socket goes there, whatever is handed out or named', () => {
    const own = 'ws://127.0.0.1:4567/own?v=10&encoding=json';
    const bench = new Bench({ address: own });
    bench.start();
    bench.answer({ url: 'ws://elsewhere.example.com' });
    const first = bench.address;
    bench.hello();
    bench.ready();
    bench.clock.advance(60_000);
    bench.ack();

    bench.text({ op: OP.RECONNECT, d: null });
    bench.close(1006);
    bench.clock.advance(15_000);

    assert.equal(first, own);
    assert.deepEqual(
      bench.of('open').map((effect) => effect.address),
      [own, own, own],
    );
    assert.deepEqual(
      bench.of('log').filter((log) => /READY names no address/.test(log.message)),
      [],
    );
  });

  it('a READY in answer to a Resume starts a new session', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });
    bench.hello();

    bench.ready({ sessionId: 'session-two', s: 1 });
    bench.dispatch('MESSAGE_CREATE', 2);

    assert.deepEqual(bench.said.at(-1), { state: 'connected', resumed: false });
    assert.equal(bench.of('started').length, 1, 'a second READY was reported as a second start');
    assert.deepEqual(bench.state.session, { id: 'session-two', seq: 2, resumeAddress: NAMED_OPENED });
    assert.deepEqual(
      bench.dispatches.map((dispatch) => [dispatch.t, dispatch.s]),
      [
        ['READY', 1],
        ['MESSAGE_CREATE', 2],
        ['READY', 1],
        ['MESSAGE_CREATE', 2],
      ],
    );
  });

  it('a READY in the middle of a session starts a new one, and says that it is new', () => {
    const bench = running();
    bench.resume(3);
    const since = bench.state.phase;
    bench.clock.advance(1000);

    const effects = bench.ready({ sessionId: 'session-two', s: 1 });
    bench.dispatch('MESSAGE_CREATE', 2, { content: 'of the new session' });

    assert.deepEqual(plain(effects), [
      { type: 'connection', connection: { state: 'connected', resumed: false } },
      { type: 'dispatch', dispatch: bench.dispatches.at(-2) },
    ]);
    assert.deepEqual(bench.state.phase, since);
    assert.deepEqual(bench.state.session, { id: 'session-two', seq: 2, resumeAddress: NAMED_OPENED });
    assert.deepEqual(bench.dispatches.at(-1), {
      t: 'MESSAGE_CREATE',
      s: 2,
      d: { content: 'of the new session' },
    });
  });

  it('a session that is left without any address is given up, and the question is asked', () => {
    const bench = new Bench();
    bench.state = {
      ...initialState(),
      phase: { name: 'waiting', before: 'resume' },
      session: { id: 'session-one', seq: 5, resumeAddress: undefined },
      started: true,
    };

    const effects = bench.feed({ type: 'timer', name: 'phase' });

    assert.deepEqual(plain(effects), [
      { type: 'ask', ask: 1 },
      { type: 'timer', name: 'phase', ms: 30_000 },
    ]);
    assert.equal(bench.state.session, undefined);
  });

  it('a Hello on a socket for a Resume that has no session any more leads to the question', () => {
    const bench = new Bench();
    bench.state = {
      ...initialState(),
      phase: { name: 'opening', socket: 4, purpose: 'resume', opened: true },
      firstAddress: FIRST_OPENED,
      numbered: 4,
      started: true,
    };

    const effects = bench.feed({
      type: 'text',
      socket: 4,
      text: JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }),
    });

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'end', socket: 4 },
      { type: 'timer', name: 'phase', ms: 1500 },
    ]);
    assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' });
  });

  it('the heartbeats of a socket that resumes carry the last sequence number of the session', () => {
    const bench = running();
    bench.text({ op: OP.RECONNECT, d: null });
    bench.random = 0;
    bench.hello();
    const mark = bench.mark();

    bench.clock.advance(0);
    bench.dispatch('MESSAGE_CREATE', 3);
    bench.dispatch('RESUMED', 4);
    bench.ack();
    bench.clock.advance(INTERVAL);

    assert.deepEqual(sent(bench, mark), [
      { op: 1, d: 2, token: false },
      { op: 1, d: 4, token: false },
    ]);
  });
});

// ----------------------------------------------------------------------------- the budget

describe('Discord gateway rules: the budget of session starts', SUITE, () => {
  it('asks before every Identify, and never for a Resume', () => {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(60_000);
    bench.ack();
    // A resume, then the end of the session, a new one, and its end by a close code.
    bench.resume(2);
    bench.clock.advance(60_000);
    bench.ack();
    bench.text({ op: OP.INVALID_SESSION, d: false });
    bench.clock.advance(5000);
    bench.answer();
    bench.hello();
    bench.ready({ sessionId: 'session-two' });
    bench.clock.advance(60_000);
    bench.ack();
    bench.close(4009);
    bench.answer();
    bench.hello();
    bench.ready({ sessionId: 'session-three' });

    const order = bench.effects
      .filter((effect) => effect.type === 'ask' || effect.type === 'send')
      .flatMap((effect) => {
        if (effect.type === 'ask') return ['ask'];
        if (effect.type !== 'send') return [];
        if (effect.payload.op === OP.IDENTIFY) return ['identify'];
        return effect.payload.op === OP.RESUME ? ['resume'] : [];
      });
    assert.deepEqual(order, ['ask', 'identify', 'resume', 'ask', 'identify', 'ask', 'identify']);
  });

  it('identifies at once with 900 or more left, after 30 seconds from 500 on, after five minutes from 100 on', () => {
    const rows: [number, number][] = [
      [1000, 0],
      [900, 0],
      [899, 30_000],
      [500, 30_000],
      [499, 300_000],
      [100, 300_000],
    ];
    for (const [remaining, wait] of rows) {
      const bench = new Bench();
      bench.start();
      const started = bench.clock.now();

      bench.answer({ remaining });
      if (wait > 0) {
        bench.clock.advance(wait - 1);
        assert.deepEqual(
          bench.of('open'),
          [],
          `${remaining} left: a socket was opened before the wait was over`,
        );
        assert.deepEqual(bench.said, [{ state: 'waiting', until: started + wait, remaining }]);
        bench.clock.advance(1);
        assert.deepEqual(bench.said.at(-1), { state: 'reconnecting' });
      }
      bench.hello();

      assert.equal(bench.clock.now() - started, wait, `${remaining} left`);
      assert.equal(sent(bench).at(-1)?.op, OP.IDENTIFY);
      assert.equal(bench.of('ask').length, 1, 'the limit was read once for one Identify');
    }
  });

  it('says nothing about a wait there is none of', () => {
    const bench = new Bench();
    bench.start();

    bench.answer({ remaining: 900 });

    assert.deepEqual(bench.said, []);
  });

  it('below 100 it does not identify: it waits until the limit has reset, says so, and asks again', () => {
    for (const remaining of [99, 50, 1, 0]) {
      const bench = new Bench();
      bench.start();
      const started = bench.clock.now();

      const effects = bench.answer({ remaining, resetAfterMs: 3_600_000 });
      bench.clock.advance(3_600_999);
      const early = bench.of('ask').length;
      bench.clock.advance(1);

      assert.deepEqual(plain(effects), [
        { type: 'cancel', name: 'phase' },
        { type: 'timer', name: 'phase', ms: 3_601_000 },
        { type: 'connection', connection: { state: 'waiting', until: started + 3_601_000, remaining } },
      ]);
      assert.equal(early, 1, 'the limit was asked for again before it had reset');
      assert.equal(bench.of('ask').length, 2);
      assert.deepEqual(bench.of('open'), [], `${remaining} left: a socket was opened`);
      assert.deepEqual(bench.said.at(-1), { state: 'reconnecting' });

      bench.answer({ remaining: 1000 });
      bench.hello();
      assert.equal(sent(bench).at(-1)?.op, OP.IDENTIFY);
    }
  });

  it('goes on waiting for as long as the limit stays low', () => {
    const bench = new Bench();
    bench.start();

    for (let round = 0; round < 30; round += 1) {
      bench.answer({ remaining: 12, resetAfterMs: 0 });
      assert.equal(bench.lastTimer('phase'), 1000, 'the limit was asked for again without a rest');
      bench.clock.advance(1000);
    }

    assert.deepEqual(bench.of('open'), []);
    assert.equal(bench.of('ask').length, 31);
  });

  it('leaves five and a half seconds between two Identifies, whatever else it waits for', () => {
    const bench = new Bench();
    bench.connect();
    const first = bench.clock.now();
    bench.random = 0;

    bench.text({ op: OP.INVALID_SESSION, d: false });
    bench.clock.advance(1000);
    const effects = bench.answer();
    bench.clock.advance(4499);
    const early = bench.of('open').length;
    bench.clock.advance(1);
    bench.hello();

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'timer', name: 'phase', ms: 4500 },
    ]);
    assert.equal(early, 1, 'the second socket was opened too early');
    assert.equal(bench.clock.now() - first, 5500);
    assert.equal(sent(bench).at(-1)?.op, OP.IDENTIFY);
    assert.deepEqual(
      bench.said.filter((said) => said.state === 'waiting'),
      [],
      'the spacing of two Identifies was reported as a wait for the budget',
    );
  });

  it('waits for the longer of the pace and the spacing', () => {
    const bench = new Bench();
    bench.connect();
    bench.random = 0;
    bench.text({ op: OP.INVALID_SESSION, d: false });
    bench.clock.advance(1000);

    bench.answer({ remaining: 700 });

    assert.equal(bench.lastTimer('phase'), 30_000);
    assert.deepEqual(bench.said.at(-1), {
      state: 'waiting',
      until: bench.clock.now() + 30_000,
      remaining: 700,
    });
  });

  it('waits no longer than the spacing when the clock of the machine was set back since the last Identify', () => {
    const rows: [number, number][] = [
      [-3_600_000, 5500],
      [-5500, 5500],
      [-1, 4501],
      [0, 4500],
      [4499, 1],
    ];
    for (const [offset, wait] of rows) {
      const bench = new Bench();
      bench.connect();
      bench.random = 0;
      bench.text({ op: OP.INVALID_SESSION, d: false });
      bench.clock.advance(1000);
      bench.offset = offset;

      bench.answer();
      const set = bench.lastTimer('phase');
      bench.clock.advance(wait - 1);
      const early = bench.of('open').length;
      bench.clock.advance(1);

      assert.equal(set, wait, `a clock set by ${offset} ms`);
      assert.deepEqual([early, bench.of('open').length], [1, 2], `a clock set by ${offset} ms`);
      assert.deepEqual(
        bench.said.filter((said) => said.state === 'waiting'),
        [],
      );
    }
  });

  it('identifies at once when the clock of the machine says that the spacing has passed', () => {
    for (const offset of [4500, 3_600_000]) {
      const bench = new Bench();
      bench.connect();
      bench.random = 0;
      bench.text({ op: OP.INVALID_SESSION, d: false });
      bench.clock.advance(1000);
      bench.offset = offset;

      const effects = bench.answer();

      assert.deepEqual(
        plain(effects).map((effect) => effect.type),
        ['cancel', 'open', 'timer'],
        `a clock set by ${offset} ms`,
      );
    }
  });

  it('does not identify on an answer that names no limit it can read', () => {
    const limits: Partial<SessionStarts>[] = [
      { remaining: Number.NaN },
      { remaining: -1 },
      { remaining: 999.5 },
      { remaining: Number.POSITIVE_INFINITY },
      { resetAfterMs: Number.NaN },
      { resetAfterMs: -1 },
      { resetAfterMs: Number.POSITIVE_INFINITY },
      { remaining: '1000' as unknown as number },
      { resetAfterMs: '0' as unknown as number },
    ];
    for (const limit of limits) {
      const bench = new Bench();
      bench.start();

      const effects = bench.answer(limit);

      assert.deepEqual(
        plain(effects),
        [
          { type: 'cancel', name: 'phase' },
          { type: 'connection', connection: { state: 'retrying' } },
          { type: 'timer', name: 'phase', ms: 1500 },
        ],
        JSON.stringify(limit),
      );
      assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' });
    }
  });

  it('does not open a socket to an address the token must not travel to', () => {
    for (const url of [
      'ws://gateway.example.com',
      'https://gateway.example.com',
      'http://127.0.0.1:1',
      'nonsense',
    ]) {
      const bench = new Bench();
      bench.start();

      bench.answer({ url });
      const wait = bench.lastTimer('phase');
      bench.clock.advance(1499);
      const early = bench.of('ask').length;
      bench.clock.advance(1);

      assert.deepEqual(bench.of('open'), [], url);
      assert.equal(bench.state.firstAddress, undefined);
      assert.deepEqual([wait, early, bench.of('ask').length], [1500, 1, 2], url);
    }
  });
});

// ----------------------------------------------------------------------------- attempts

describe('Discord gateway rules: one attempt after another', SUITE, () => {
  it('asks again after a question that failed, and never sooner than a second', () => {
    for (const code of ['unavailable', 'rejected', 'gone', 'rate_limited'] as const) {
      const bench = new Bench();
      bench.random = 0;
      bench.start();

      const effects = bench.fail(code);
      bench.clock.advance(999);
      const early = bench.of('ask').length;
      bench.clock.advance(1);

      assert.deepEqual(
        plain(effects),
        [
          { type: 'cancel', name: 'phase' },
          { type: 'connection', connection: { state: 'retrying' } },
          { type: 'timer', name: 'phase', ms: 1000 },
        ],
        code,
      );
      assert.equal(early, 1, `${code}: asked again in less than a second`);
      assert.equal(bench.of('ask').length, 2);
      assert.deepEqual(bench.of('open'), []);
    }
  });

  it('waits longer after every failure in a row, up to fifteen seconds, and never gives up', () => {
    const bench = new Bench();
    bench.random = 0;
    bench.start();
    const waits: number[] = [];

    for (let attempt = 0; attempt < 300; attempt += 1) {
      bench.fail('unavailable');
      waits.push(bench.lastTimer('phase') ?? 0);
      bench.clock.advance(15_000);
    }

    assert.deepEqual(waits.slice(0, 6), [1000, 2000, 4000, 7500, 7500, 7500]);
    assert.ok(waits.every((wait) => wait >= 1000 && wait <= 15_000));
    assert.equal(bench.of('ask').length, 301);
    assert.equal(bench.state.phase.name, 'asking');
  });

  it('waits out a rate limit that says for how long, and no less than its own wait', () => {
    const rows: [number | undefined, number][] = [
      [60_000, 60_000],
      [86_400_000, 86_400_000],
      [10, 1500],
      [0, 1500],
      [-5, 1500],
      [Number.NaN, 1500],
      [Number.POSITIVE_INFINITY, 1500],
      ['60000' as unknown as number, 1500],
      [undefined, 1500],
    ];
    for (const [retryAfterMs, wait] of rows) {
      const bench = new Bench();
      bench.start();

      bench.fail('rate_limited', retryAfterMs);

      assert.equal(bench.lastTimer('phase'), wait, `retry after ${String(retryAfterMs)}`);
    }
  });

  it('does not take the wait of another failure for that of a rate limit', () => {
    const bench = new Bench();
    bench.start();

    bench.fail('unavailable', 60_000);

    assert.equal(bench.lastTimer('phase'), 1500);
  });

  it('drops a question that is not answered in time, asks again, and takes no late answer', () => {
    const bench = new Bench();
    bench.random = 0;
    bench.start();
    const mark = bench.mark();

    bench.clock.advance(30_000);
    const late = bench.feed({
      type: 'answer',
      ask: 1,
      answer: { ok: true, url: FIRST, sessionStartLimit: { remaining: 1000, resetAfterMs: DAY_MS } },
    });
    bench.clock.advance(1000);

    assert.deepEqual(bench.since(mark), [
      { type: 'drop_ask', ask: 1 },
      { type: 'connection', connection: { state: 'retrying' } },
      { type: 'timer', name: 'phase', ms: 1000 },
      { type: 'ask', ask: 2 },
      { type: 'timer', name: 'phase', ms: 30_000 },
    ]);
    assert.deepEqual(late, []);
    assert.deepEqual(bench.of('open'), []);
  });

  it('counts a socket that closes before Hello, says no Hello in time, or gets no answer in time as a failure', () => {
    const fails: [string, (bench: Bench) => void][] = [
      ['closes before Hello', (bench) => bench.close(1006)],
      ['says no Hello in time', (bench) => bench.clock.advance(20_000)],
      [
        'gets no READY in time, from a gateway that acknowledges every heartbeat',
        (bench) => {
          bench.hello();
          for (let passed = 0; passed < 300_000; passed += 15_000) {
            bench.clock.advance(15_000);
            bench.ack();
          }
        },
      ],
      [
        'closes after the Identify',
        (bench) => {
          bench.hello();
          bench.close(4000);
        },
      ],
      [
        'is told to reconnect in place of Hello',
        (bench) => {
          bench.text({ op: OP.RECONNECT, d: null });
        },
      ],
    ];
    for (const [name, fail] of fails) {
      const bench = new Bench();
      bench.random = 0;
      bench.start();
      bench.answer();

      fail(bench);
      const afterOne = bench.lastTimer('phase');
      bench.clock.advance(1000);
      bench.answer();
      bench.passWait();
      fail(bench);
      const afterTwo = bench.lastTimer('phase');

      assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' }, name);
      assert.deepEqual([afterOne, afterTwo], [1000, 2000], name);
      assert.equal(bench.held.sockets.size, 0, `${name}: a socket was left open`);
    }
  });

  it('follows a connection that lasted thirty seconds with the next attempt at once, and a shorter one with a wait', () => {
    for (const [lasted, wait] of [
      [30_000, 0],
      [29_999, 1500],
      [0, 1500],
    ] as const) {
      const bench = new Bench();
      bench.connect();
      bench.clock.advance(lasted);
      bench.ack();

      const effects = bench.close(1006);

      const opened = plain(effects).filter((effect) => effect.type === 'open').length;
      assert.equal(opened, wait === 0 ? 1 : 0, `a connection of ${lasted} ms`);
      if (wait > 0) {
        assert.equal(bench.lastTimer('phase'), wait);
        assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'resume' });
        bench.clock.advance(wait);
        assert.equal(bench.address, NAMED_OPENED);
      }
    }
  });

  it('forgets the failures once a connection has lasted', () => {
    const bench = new Bench();
    bench.random = 0;
    bench.start();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      bench.fail('unavailable');
      bench.clock.advance(15_000);
    }
    bench.answer();
    bench.hello();
    bench.ready();
    const short = bench.close(1006);
    const afterShort = bench.lastTimer('phase');
    bench.clock.advance(15_000);
    bench.hello();
    bench.dispatch('RESUMED', 2);
    bench.clock.advance(30_000);
    bench.ack();

    const long = bench.close(1006);

    assert.equal(plain(short).filter((effect) => effect.type === 'open').length, 0);
    assert.equal(afterShort, 7500, 'a connection that did not last counted as a success');
    assert.equal(plain(long).filter((effect) => effect.type === 'open').length, 1);
    assert.equal(bench.state.failures, 0);
  });

  it('an answer of unauthorized ends the client for good: the token is refused', () => {
    const bench = new Bench();
    bench.start();

    const effects = bench.fail('unauthorized');

    assert.deepEqual(plain(effects), [
      { type: 'cancel', name: 'phase' },
      { type: 'connection', connection: { state: 'ended', reason: 'token_refused' } },
      { type: 'ended', reason: 'token_refused', closeCode: undefined },
    ]);
    assert.deepEqual(bench.state.phase, { name: 'ended' });
    assert.deepEqual(bench.timers, []);
  });
});

// ----------------------------------------------------------------------------- close codes

describe('Discord gateway rules: close codes', SUITE, () => {
  const ENDING: [number, string][] = [
    [4004, 'token_refused'],
    [4010, 'close_code'],
    [4011, 'close_code'],
    [4012, 'close_code'],
    [4013, 'close_code'],
    [4014, 'intents_not_allowed'],
  ];

  /** A bench in each phase that has a socket. */
  const PHASES: [string, () => Bench][] = [
    [
      'before Hello',
      () => {
        const bench = new Bench();
        bench.start();
        bench.answer();
        return bench;
      },
    ],
    [
      'after the Identify',
      () => {
        const bench = new Bench();
        bench.start();
        bench.answer();
        bench.hello();
        return bench;
      },
    ],
    [
      'in a session',
      () => {
        const bench = new Bench();
        bench.connect();
        return bench;
      },
    ],
    [
      'after a Resume',
      () => {
        const bench = new Bench();
        bench.connect();
        bench.clock.advance(60_000);
        bench.ack();
        bench.text({ op: OP.RECONNECT, d: null });
        bench.hello();
        return bench;
      },
    ],
  ];

  it('a code that forbids a reconnect ends the client for good, with its reason and the code, in every phase', () => {
    for (const [code, reason] of ENDING) {
      for (const [name, phase] of PHASES) {
        const bench = phase();
        const mark = bench.mark();

        bench.close(code);
        bench.clock.advance(DAY_MS);

        const where = `close code ${code} ${name}`;
        assert.deepEqual(
          bench.of('connection', mark).at(-1)?.connection,
          { state: 'ended', reason, closeCode: code },
          where,
        );
        assert.deepEqual(bench.of('ended', mark), [{ type: 'ended', reason, closeCode: code }], where);
        assert.deepEqual(bench.of('open', mark), [], where);
        assert.deepEqual(bench.of('ask', mark), [], where);
        assert.deepEqual(bench.of('end', mark), [], `${where}: a socket that is over was ended`);
        assert.deepEqual(bench.timers, [], where);
        assert.equal(bench.state.session, undefined, where);
        assert.deepEqual(bench.state.phase, { name: 'ended' }, where);
      }
    }
  });

  it('4007 and 4009 end the session: the question and a new Identify follow', () => {
    for (const code of [4007, 4009]) {
      for (const [name, phase] of PHASES.slice(2)) {
        const bench = phase();
        bench.clock.advance(name === 'in a session' ? 60_000 : 0);
        if (name === 'in a session') bench.ack();
        const mark = bench.mark();

        bench.close(code);
        bench.clock.advance(15_000);
        bench.answer();
        bench.hello();

        const where = `close code ${code} ${name}`;
        assert.equal(bench.of('ask', mark).length, 1, where);
        assert.equal(bench.address, FIRST_OPENED, where);
        assert.equal(sent(bench).at(-1)?.op, OP.IDENTIFY, where);
        assert.deepEqual(bench.of('ended', mark), [], where);
      }
    }
  });

  it('every other code of the documentation, and every code it does not name, leads to a Resume', () => {
    for (const code of [
      4000, 4001, 4002, 4003, 4005, 4008, 4006, 4015, 4999, 1000, 1001, 1005, 1006, 1012, 3000,
    ]) {
      const bench = new Bench();
      bench.connect();
      bench.clock.advance(60_000);
      bench.ack();

      bench.close(code);
      bench.hello();

      assert.deepEqual(
        sent(bench).at(-1),
        { op: 6, d: { session_id: 'session-one', seq: 1 }, token: true },
        `close code ${code}`,
      );
    }
  });
});

// ----------------------------------------------------------------------------- the end

describe('Discord gateway rules: ending for good', SUITE, () => {
  it('ends when the shell could not put the token into the Identify or the Resume', () => {
    const identify = new Bench();
    identify.start();
    identify.answer();
    identify.hello();
    const resume = new Bench();
    resume.connect();
    resume.clock.advance(60_000);
    resume.ack();
    resume.text({ op: OP.RECONNECT, d: null });
    resume.hello();

    for (const bench of [identify, resume]) {
      const socket = bench.socket;
      const effects = bench.feed({ type: 'no_token', socket });

      assert.deepEqual(plain(effects), [
        { type: 'cancel', name: 'phase' },
        { type: 'cancel', name: 'heartbeat' },
        { type: 'end', socket },
        { type: 'connection', connection: { state: 'ended', reason: 'no_token' } },
        { type: 'ended', reason: 'no_token', closeCode: undefined },
      ]);
      assert.deepEqual(bench.timers, []);
    }
  });

  it('ends when READY does not name the session, the bot and the application', () => {
    const broken: ReadyOverrides[] = [
      { sessionId: undefined },
      { sessionId: '' },
      { sessionId: 7 },
      { user: undefined },
      { user: {} },
      { user: { id: 100 } },
      { user: 'bot' },
      { application: undefined },
      { application: { id: '' } },
      { application: null },
    ];
    for (const over of broken) {
      const bench = new Bench();
      bench.start();
      bench.answer();
      bench.hello();

      const effects = bench.ready(over);

      const where = JSON.stringify(over);
      assert.deepEqual(
        plain(effects),
        [
          { type: 'cancel', name: 'phase' },
          { type: 'cancel', name: 'heartbeat' },
          { type: 'end', socket: 2 },
          { type: 'connection', connection: { state: 'ended', reason: 'no_identity' } },
          { type: 'ended', reason: 'no_identity', closeCode: undefined },
        ],
        where,
      );
      assert.deepEqual(bench.of('started'), [], where);
      assert.deepEqual(bench.dispatches, [], where);
    }
  });

  it('logs the end once, as an error, with the reason and the code', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();

    bench.close(4014);

    assert.deepEqual(
      bench.of('log').filter((log) => log.level === 'error'),
      [
        {
          type: 'log',
          level: 'error',
          message: 'discord gateway: ended for good',
          fields: { reason: 'intents_not_allowed', closeCode: 4014 },
        },
      ],
    );
  });

  it('does nothing more once it has ended, whatever happens', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();
    bench.close(4004);
    const ended = bench.state;

    const inputs: GatewayInput[] = [
      { type: 'start' },
      { type: 'timer', name: 'heartbeat' },
      { type: 'timer', name: 'phase' },
      { type: 'opened', socket: 2 },
      {
        type: 'text',
        socket: 2,
        text: JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }),
      },
      { type: 'closed', socket: 2, code: 1006 },
      { type: 'no_token', socket: 2 },
      { type: 'answer', ask: 1, answer: { ok: false, code: 'unavailable' } },
    ];
    for (const input of inputs) assert.deepEqual(bench.feed(input), [], input.type);

    assert.deepEqual(bench.state, ended);
  });

  it('a stop after the end is done at once', () => {
    const bench = new Bench();
    bench.start();
    bench.fail('unauthorized');

    const effects = bench.feed({ type: 'stop' });

    assert.deepEqual(effects, [{ type: 'stopped' }]);
    assert.deepEqual(bench.state.phase, { name: 'stopped' });
  });
});

// ----------------------------------------------------------------------------- stopping

describe('Discord gateway rules: stopping', SUITE, () => {
  it('does nothing before the start', () => {
    const bench = new Bench();

    assert.deepEqual(bench.feed({ type: 'stop' }), []);
    assert.deepEqual(bench.state, initialState());
    assert.deepEqual(plain(bench.start()).at(0), { type: 'ask', ask: 1 });
  });

  it('drops the question that is under way', () => {
    const bench = new Bench();
    bench.start();

    const effects = bench.feed({ type: 'stop' });
    const late = bench.feed({
      type: 'answer',
      ask: 1,
      answer: { ok: true, url: FIRST, sessionStartLimit: { remaining: 1000, resetAfterMs: DAY_MS } },
    });

    assert.deepEqual(effects, [
      { type: 'cancel', name: 'phase' },
      { type: 'drop_ask', ask: 1 },
      { type: 'stopped' },
    ]);
    assert.deepEqual(late, []);
  });

  it('ends a wait', () => {
    for (const remaining of [700, 50]) {
      const bench = new Bench();
      bench.start();
      bench.answer({ remaining });

      const effects = bench.feed({ type: 'stop' });
      bench.clock.advance(DAY_MS);

      assert.deepEqual(effects, [{ type: 'cancel', name: 'phase' }, { type: 'stopped' }]);
      assert.deepEqual(bench.of('open'), []);
      assert.equal(bench.of('ask').length, 1);
    }
  });

  it('ends a socket that has not said Hello at once', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();

    const effects = bench.feed({ type: 'stop' });

    assert.deepEqual(effects, [
      { type: 'cancel', name: 'phase' },
      { type: 'end', socket: 2 },
      { type: 'stopped' },
    ]);
  });

  it('closes a socket that carries a session with 1000 and is done when the close is complete', () => {
    const bench = new Bench();
    bench.connect();

    const effects = bench.feed({ type: 'stop' });
    const closing = bench.state.phase;
    const done = bench.close(1000);

    assert.deepEqual(effects, [
      { type: 'cancel', name: 'heartbeat' },
      { type: 'close', socket: 2, code: 1000 },
      { type: 'timer', name: 'phase', ms: 5000 },
    ]);
    assert.deepEqual(closing, { name: 'closing', socket: 2 });
    assert.deepEqual(done, [{ type: 'cancel', name: 'phase' }, { type: 'stopped' }]);
    assert.deepEqual(bench.timers, []);
    assert.equal(bench.state.session, undefined);
  });

  it('closes a socket whose Identify is not answered yet in the same way', () => {
    const bench = new Bench();
    bench.start();
    bench.answer();
    bench.hello();

    const effects = bench.feed({ type: 'stop' });

    assert.deepEqual(effects, [
      { type: 'cancel', name: 'heartbeat' },
      { type: 'close', socket: 2, code: 1000 },
      { type: 'timer', name: 'phase', ms: 5000 },
    ]);
    assert.deepEqual(bench.timers, ['phase']);
  });

  it('ends the socket when the gateway has not completed the close in five seconds', () => {
    const bench = new Bench();
    bench.connect();
    bench.feed({ type: 'stop' });
    const mark = bench.mark();

    bench.clock.advance(4999);
    const early = bench.since(mark);
    bench.clock.advance(1);

    assert.deepEqual(early, []);
    assert.deepEqual(bench.since(mark), [{ type: 'end', socket: 2 }, { type: 'stopped' }]);
    assert.deepEqual(bench.timers, []);
  });

  it('is done whatever code the close of a stop ends with, and says nothing about the connection', () => {
    for (const code of [1000, 1006, 4004, 4014, 4009]) {
      const bench = new Bench();
      bench.connect();
      bench.feed({ type: 'stop' });
      const said = bench.said.length;

      const effects = bench.close(code);

      assert.deepEqual(
        effects,
        [{ type: 'cancel', name: 'phase' }, { type: 'stopped' }],
        `close code ${code}`,
      );
      assert.equal(bench.said.length, said);
    }
  });

  it('takes nothing from a socket it is closing: no dispatch, no heartbeat, no reconnect', () => {
    const bench = new Bench();
    bench.connect();
    bench.feed({ type: 'stop' });
    const closing = bench.state;

    const effects = [
      ...bench.dispatch('MESSAGE_CREATE', 2),
      ...bench.text({ op: OP.HEARTBEAT, d: null }),
      ...bench.text({ op: OP.RECONNECT, d: null }),
      ...bench.text({ op: OP.INVALID_SESSION, d: false }),
      ...bench.feed({ type: 'timer', name: 'heartbeat' }),
      ...bench.feed({ type: 'no_token', socket: 2 }),
      ...bench.feed({ type: 'stop' }),
    ];

    assert.deepEqual(effects, []);
    assert.deepEqual(bench.state, closing);
  });

  it('does nothing more once it has stopped, and cannot be started again', () => {
    const bench = new Bench();
    bench.connect();
    bench.feed({ type: 'stop' });
    bench.close(1000);
    const stopped = bench.state;

    const inputs: GatewayInput[] = [
      { type: 'start' },
      { type: 'stop' },
      { type: 'timer', name: 'heartbeat' },
      { type: 'timer', name: 'phase' },
      { type: 'text', socket: 2, text: JSON.stringify({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} }) },
      { type: 'closed', socket: 2, code: 1006 },
      { type: 'answer', ask: 1, answer: { ok: false, code: 'unavailable' } },
    ];
    for (const input of inputs) assert.deepEqual(bench.feed(input), [], input.type);

    assert.deepEqual(bench.state, stopped);
  });

  it('a second start changes nothing', () => {
    const bench = new Bench();
    bench.start();
    const asking = bench.state;

    assert.deepEqual(bench.start(), []);
    assert.deepEqual(bench.state, asking);
  });
});

// ----------------------------------------------------------------------------- what is said

describe('Discord gateway rules: what is logged', SUITE, () => {
  type Line = { level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

  /** A bench that has got as far as a socket that waits for Hello. */
  function opening(): Bench {
    const bench = new Bench();
    bench.start();
    bench.answer();
    return bench;
  }

  /** A bench in a session that has lasted, so that its loss is followed at once. */
  function inSession(): Bench {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(22_500);
    bench.ack();
    bench.clock.advance(40_000);
    return bench;
  }

  /** A bench that has sent a Resume and waits for RESUMED. */
  function resuming(): Bench {
    const bench = inSession();
    bench.text({ op: OP.RECONNECT, d: null });
    bench.hello();
    return bench;
  }

  /** The gateway acknowledges every heartbeat for five minutes and says nothing else. */
  function onlyAcknowledged(bench: Bench): void {
    for (let passed = 0; passed < 300_000; passed += 15_000) {
      bench.clock.advance(15_000);
      bench.ack();
    }
  }

  it('says each thing that happens in one fixed sentence, with numbers and words beside it', () => {
    const rows: [string, () => Bench, (bench: Bench) => void, Line[]][] = [
      [
        'a question that failed',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.fail('gone');
        },
        [{ level: 'warn', message: 'GET /gateway/bot failed', fields: { code: 'gone' } }],
      ],
      [
        'a question without an answer',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.clock.advance(30_000);
        },
        [{ level: 'warn', message: 'GET /gateway/bot was not answered in time' }],
      ],
      [
        'an address the token must not travel to',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.answer({ url: 'ws://elsewhere.example.com' });
        },
        [{ level: 'warn', message: 'GET /gateway/bot named an address the token must not travel to' }],
      ],
      [
        'a limit that is no number',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.answer({ remaining: Number.NaN });
        },
        [{ level: 'warn', message: 'GET /gateway/bot named no session start limit' }],
      ],
      [
        'too few session starts',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.answer({ remaining: 40, resetAfterMs: 9000 });
        },
        [
          {
            level: 'warn',
            message: 'too few session starts are left; waiting for the limit to reset',
            fields: { remaining: 40, waitMs: 10_000 },
          },
        ],
      ],
      [
        'session starts that run low',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.answer({ remaining: 600 });
        },
        [
          {
            level: 'info',
            message: 'session starts are running low; waiting before the Identify',
            fields: { remaining: 600, waitMs: 30_000 },
          },
        ],
      ],
      [
        'no Hello',
        opening,
        (bench) => bench.clock.advance(20_000),
        [{ level: 'warn', message: 'the socket did not say Hello in time', fields: { opened: false } }],
      ],
      [
        'a Hello without an interval',
        opening,
        (bench) => bench.hello(999),
        [{ level: 'warn', message: 'Hello names no heartbeat interval the client can keep' }],
      ],
      [
        'an Identify without an answer',
        opening,
        (bench) => {
          bench.hello();
          onlyAcknowledged(bench);
        },
        [
          {
            level: 'warn',
            message: 'the Identify or the Resume was not answered in time',
            fields: { sent: 'identify' },
          },
        ],
      ],
      [
        'READY',
        opening,
        (bench) => {
          bench.hello();
          bench.ready();
        },
        [{ level: 'info', message: 'connected', fields: { resumed: false } }],
      ],
      [
        'a dispatch without a name',
        inSession,
        (bench) => bench.dispatch(null, 2),
        [{ level: 'warn', message: 'dropped a dispatch without a name' }],
      ],
      [
        'a frame that is no payload',
        inSession,
        (bench) => bench.feed({ type: 'text', socket: bench.socket, text: 'no payload' }),
        [{ level: 'warn', message: 'dropped a frame that is no payload' }],
      ],
      [
        'Reconnect',
        inSession,
        (bench) => bench.text({ op: OP.RECONNECT, d: null }),
        [{ level: 'info', message: 'the gateway asked for a reconnect' }],
      ],
      [
        'Invalid Session that may be resumed',
        inSession,
        (bench) => bench.text({ op: OP.INVALID_SESSION, d: true }),
        [{ level: 'info', message: 'invalid session', fields: { resumable: true } }],
      ],
      [
        'Invalid Session',
        inSession,
        (bench) => bench.text({ op: OP.INVALID_SESSION, d: false }),
        [{ level: 'info', message: 'invalid session', fields: { resumable: false } }],
      ],
      [
        'a close',
        inSession,
        (bench) => bench.close(4000),
        [{ level: 'info', message: 'the connection closed', fields: { code: 4000 } }],
      ],
      [
        'a heartbeat that is not acknowledged',
        inSession,
        (bench) => bench.clock.advance(5000 + INTERVAL),
        [{ level: 'warn', message: 'a heartbeat was not acknowledged; the connection is taken for dead' }],
      ],
      [
        'RESUMED',
        resuming,
        (bench) => bench.dispatch('RESUMED', 2),
        [{ level: 'info', message: 'connected', fields: { resumed: true } }],
      ],
      [
        'a Resume without an answer',
        resuming,
        onlyAcknowledged,
        [
          {
            level: 'warn',
            message: 'the Identify or the Resume was not answered in time',
            fields: { sent: 'resume' },
          },
        ],
      ],
      [
        'a session that is not taken back',
        () => {
          const bench = resuming();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            bench.close(4000);
            bench.passWait();
            bench.hello();
          }
          return bench;
        },
        (bench) => bench.close(4000),
        [
          { level: 'info', message: 'the connection closed', fields: { code: 4000 } },
          {
            level: 'warn',
            message: 'the session was not taken back and is given up',
            fields: { resumes: 3 },
          },
        ],
      ],
      [
        'a close of a stop that is not completed',
        () => {
          const bench = inSession();
          bench.feed({ type: 'stop' });
          return bench;
        },
        (bench) => bench.clock.advance(5000),
        [{ level: 'warn', message: 'the gateway did not complete the close in time' }],
      ],
      [
        'a close code that forbids a reconnect',
        inSession,
        (bench) => bench.close(4011),
        [{ level: 'error', message: 'ended for good', fields: { reason: 'close_code', closeCode: 4011 } }],
      ],
      [
        'a token GET /gateway/bot refuses',
        () => new Bench(),
        (bench) => {
          bench.start();
          bench.fail('unauthorized');
        },
        [{ level: 'error', message: 'ended for good', fields: { reason: 'token_refused' } }],
      ],
    ];
    for (const [name, reach, happen, lines] of rows) {
      const bench = reach();
      const mark = bench.mark();

      happen(bench);

      assert.deepEqual(
        bench.of('log', mark),
        lines.map((line) => ({ type: 'log', ...line, message: `discord gateway: ${line.message}` })),
        name,
      );
    }
  });
});

describe('Discord gateway rules: what is said about the connection', SUITE, () => {
  it('starts out as reconnecting, so a start that waits for nothing says connected first', () => {
    const bench = new Bench();

    bench.connect();

    assert.deepEqual(initialState().said, { state: 'reconnecting' });
    assert.deepEqual(bench.said, [{ state: 'connected', resumed: false }]);
  });

  it('says each change once through a whole life', () => {
    const bench = new Bench();
    bench.random = 0;
    bench.start();
    const started = bench.clock.now();
    bench.fail('unavailable');
    bench.clock.advance(1000);
    bench.answer({ remaining: 600 });
    bench.clock.advance(30_000);
    bench.hello();
    bench.ready();
    bench.clock.advance(0);
    bench.ack();
    bench.clock.advance(40_000);
    bench.text({ op: OP.RECONNECT, d: null });
    bench.close(1006);
    bench.clock.advance(1000);
    bench.hello();
    bench.dispatch('RESUMED', 2);
    bench.clock.advance(0);
    bench.ack();
    bench.clock.advance(40_000);
    bench.text({ op: OP.INVALID_SESSION, d: false });
    bench.clock.advance(1000);
    const lowAt = bench.clock.now();
    bench.answer({ remaining: 40, resetAfterMs: 9000 });
    bench.clock.advance(10_000);
    bench.answer();
    bench.hello();
    bench.ready({ sessionId: 'session-two' });
    bench.close(4004);

    assert.deepEqual(bench.said, [
      { state: 'retrying' },
      { state: 'waiting', until: started + 31_000, remaining: 600 },
      { state: 'reconnecting' },
      { state: 'connected', resumed: false },
      { state: 'reconnecting' },
      { state: 'retrying' },
      { state: 'connected', resumed: true },
      { state: 'reconnecting' },
      { state: 'waiting', until: lowAt + 10_000, remaining: 40 },
      { state: 'reconnecting' },
      { state: 'connected', resumed: false },
      { state: 'ended', reason: 'token_refused', closeCode: 4004 },
    ]);
  });

  it('says a wait again when its time has changed', () => {
    const bench = new Bench();
    bench.start();
    const started = bench.clock.now();
    bench.answer({ remaining: 10, resetAfterMs: 5000 });
    bench.clock.advance(6000);
    bench.answer({ remaining: 10, resetAfterMs: 7000 });

    assert.deepEqual(bench.said, [
      { state: 'waiting', until: started + 6000, remaining: 10 },
      { state: 'reconnecting' },
      { state: 'waiting', until: started + 6000 + 8000, remaining: 10 },
    ]);
  });

  /** A session that has run for forty seconds, its heartbeat acknowledged: a connection that lasted. */
  function lasting(): Bench {
    const bench = new Bench();
    bench.connect();
    bench.clock.advance(22_500);
    bench.ack();
    bench.clock.advance(17_500);
    return bench;
  }

  /** Every way an attempt to make a connection comes to nothing, for a client that has just asked for the gateway address. */
  const COMES_TO_NOTHING: readonly (readonly [what: string, happen: (bench: Bench) => void])[] = [
    ['GET /gateway/bot fails', (bench) => bench.fail('unavailable')],
    ['GET /gateway/bot is rate limited', (bench) => bench.fail('rate_limited', 5000)],
    ['GET /gateway/bot is refused, and not for the token', (bench) => bench.fail('rejected')],
    ['GET /gateway/bot answers that nothing is there', (bench) => bench.fail('gone')],
    ['GET /gateway/bot is not answered in time', (bench) => bench.clock.advance(30_000)],
    [
      'GET /gateway/bot names an address the token must not travel to',
      (bench) => bench.answer({ url: 'ws://elsewhere.example.com' }),
    ],
    ['GET /gateway/bot names no session start limit', (bench) => bench.answer({ remaining: Number.NaN })],
    [
      'the socket closes before Hello',
      (bench) => {
        bench.answer();
        bench.close(1006);
      },
    ],
    [
      'the socket says no Hello in time',
      (bench) => {
        bench.answer();
        bench.clock.advance(20_000);
      },
    ],
    [
      'Hello names a heartbeat interval the client cannot keep',
      (bench) => {
        bench.answer();
        bench.hello(999);
      },
    ],
    [
      'the socket closes after the Identify, without a code',
      (bench) => {
        bench.answer();
        bench.hello();
        bench.close(1006);
      },
    ],
    [
      'the gateway closes the socket after the Identify with a code that allows another attempt',
      (bench) => {
        bench.answer();
        bench.hello();
        bench.close(4000);
      },
    ],
    [
      'no READY comes in time, although every heartbeat is acknowledged',
      (bench) => {
        bench.answer();
        bench.hello();
        for (let passed = 0; passed < 300_000; passed += 15_000) {
          bench.clock.advance(15_000);
          bench.ack();
        }
      },
    ],
    [
      'a heartbeat is not acknowledged before READY has come',
      (bench) => {
        bench.answer();
        bench.hello();
        bench.clock.advance(22_500 + INTERVAL);
      },
    ],
  ];

  it('says that it is retrying once an attempt to make a connection has come to nothing, however it did', () => {
    for (const [what, happen] of COMES_TO_NOTHING) {
      const bench = new Bench();
      bench.start();

      happen(bench);

      assert.deepEqual(bench.said, [{ state: 'retrying' }], what);
      assert.deepEqual(bench.state.phase, { name: 'waiting', before: 'ask' }, what);
    }
  });

  it('says so once, however many attempts come to nothing in a row, and nothing more until it is connected', () => {
    const bench = new Bench();
    bench.start();
    bench.fail('unavailable');
    bench.passWait();
    bench.answer();
    bench.close(1006);
    bench.passWait();
    bench.answer();
    bench.clock.advance(20_000);
    bench.passWait();
    bench.answer();
    bench.hello();
    const beforeReady = [...bench.said];
    bench.ready();

    assert.deepEqual(beforeReady, [{ state: 'retrying' }]);
    assert.deepEqual(bench.said, [{ state: 'retrying' }, { state: 'connected', resumed: false }]);
    assert.equal(bench.of('ask').length, 4);
    assert.equal(bench.of('open').length, 3);
  });

  it('says reconnecting, and not that it is retrying, when a connection it had is lost, however short it lasted and however it was lost', () => {
    const losses: readonly (readonly [what: string, lose: (bench: Bench) => void])[] = [
      ['the socket closes without a code', (bench) => bench.close(1006)],
      ['the gateway closes it with a code that allows a resume', (bench) => bench.close(4000)],
      ['the gateway closes it with a code that ends the session', (bench) => bench.close(4009)],
      ['the gateway asks for a reconnect', (bench) => bench.text({ op: OP.RECONNECT, d: null })],
      ['the gateway calls the session invalid', (bench) => bench.text({ op: OP.INVALID_SESSION, d: false })],
    ];
    for (const [what, lose] of losses) {
      for (const [age, connection] of [
        [
          'a connection of no time at all',
          () => {
            const bench = new Bench();
            bench.connect();
            return bench;
          },
        ],
        ['a connection that lasted', lasting],
      ] as const) {
        const bench = connection();

        lose(bench);

        assert.deepEqual(
          bench.said,
          [{ state: 'connected', resumed: false }, { state: 'reconnecting' }],
          `${what}, ${age}`,
        );
      }
    }
    // A peer that stops answering is a connection that is lost as well.
    const silent = new Bench();
    silent.connect();
    silent.clock.advance(22_500 + INTERVAL);
    assert.deepEqual(silent.said, [{ state: 'connected', resumed: false }, { state: 'reconnecting' }]);
  });

  it('says nothing new when the gateway itself asks for the next attempt before a session runs: the client is making its connection as before', () => {
    const asked: readonly (readonly [what: string, ask: (bench: Bench) => void])[] = [
      ['Reconnect in place of Hello', (bench) => bench.text({ op: OP.RECONNECT, d: null })],
      [
        'Reconnect in answer to the Identify',
        (bench) => {
          bench.hello();
          bench.text({ op: OP.RECONNECT, d: null });
        },
      ],
      [
        'Invalid Session in answer to the Identify',
        (bench) => {
          bench.hello();
          bench.text({ op: OP.INVALID_SESSION, d: false });
        },
      ],
    ];
    for (const [what, ask] of asked) {
      const bench = new Bench();
      bench.start();
      bench.answer();

      ask(bench);

      assert.deepEqual(bench.said, [], what);
      // The wait before the next attempt grows all the same: only what is said differs.
      assert.equal(bench.state.failures, 1, what);
      assert.equal(bench.state.phase.name, 'waiting', what);
    }
    // A Resume the gateway answers with Invalid Session is no attempt that came to nothing either.
    const bench = lasting();
    bench.close(1006);
    bench.hello();
    bench.text({ op: OP.INVALID_SESSION, d: false });
    assert.deepEqual(bench.said, [{ state: 'connected', resumed: false }, { state: 'reconnecting' }]);
  });

  it('says that it is reconnecting again when the gateway answers an attempt after ones that came to nothing, and asks for the next', () => {
    const bench = new Bench();
    bench.start();
    bench.fail('unavailable');
    bench.passWait();
    bench.answer();
    bench.hello();
    const beforeTheAnswer = [...bench.said];

    bench.text({ op: OP.INVALID_SESSION, d: false });

    assert.deepEqual(beforeTheAnswer, [{ state: 'retrying' }]);
    assert.deepEqual(bench.said, [{ state: 'retrying' }, { state: 'reconnecting' }]);
  });

  it('says that it waits for the budget after attempts that came to nothing as after none, and that it is reconnecting when that wait is over', () => {
    const bench = new Bench();
    bench.start();
    bench.fail('unavailable');
    bench.passWait();
    const answered = bench.clock.now();
    bench.answer({ remaining: 600 });
    bench.clock.advance(30_000);

    assert.deepEqual(bench.said, [
      { state: 'retrying' },
      { state: 'waiting', until: answered + 30_000, remaining: 600 },
      { state: 'reconnecting' },
    ]);
    assert.equal(bench.of('open').length, 1);
  });

  it('says reconnecting when a connection is lost, and retrying only once the attempt to have it again has come to nothing: from then on until the session is resumed', () => {
    const bench = lasting();

    bench.close(1006);
    const lost = [...bench.said];
    bench.close(1006);
    const inVain = [...bench.said];
    bench.passWait();
    bench.close(1006);
    bench.passWait();
    bench.hello();
    const greeted = [...bench.said];
    bench.dispatch('RESUMED', 2);

    assert.deepEqual(lost, [{ state: 'connected', resumed: false }, { state: 'reconnecting' }]);
    assert.deepEqual(inVain, [...lost, { state: 'retrying' }]);
    assert.deepEqual(greeted, inVain, 'an attempt that is under way says nothing');
    assert.deepEqual(bench.said, [...inVain, { state: 'connected', resumed: true }]);
  });
});

// ----------------------------------------------------------------------------- every input, every phase

/** Numbers of at least 0 and below 1 that are the same on every run. */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('Discord gateway rules: whatever happens', { timeout: 120_000 }, () => {
  /** One thing that can happen to a client, chosen by `draw`. */
  function happen(bench: Bench, draw: () => number): void {
    const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(draw() * items.length)] as Item;
    const socket = draw() < 0.9 ? bench.latest.socket : Math.floor(draw() * 30);
    const ask = draw() < 0.9 ? bench.latest.ask : Math.floor(draw() * 30);
    const seq = (bench.state.session?.seq ?? 0) + pick([-1, 0, 1, 1, 1, 2]);
    bench.random = pick([0, draw(), 0.999999]);
    const things: (() => void)[] = [
      () => bench.feed({ type: 'start' }),
      () => bench.clock.advance(pick([0, 1, 999, 1000, 5500, 20_000, 30_000, 45_000, 300_000, 3_600_000])),
      () => bench.fire(pick(['heartbeat', 'phase'] as const)),
      () => bench.feed({ type: 'opened', socket }),
      () =>
        bench.feed({
          type: 'closed',
          socket,
          code: pick([1000, 1001, 1005, 1006, 4000, 4003, 4007, 4009, 4999]),
        }),
      () =>
        bench.feed({
          type: 'answer',
          ask,
          answer: {
            ok: true,
            url: pick([FIRST, FIRST, 'ws://127.0.0.1:1/', 'ws://elsewhere.example.com', 'nonsense']),
            sessionStartLimit: {
              remaining: pick([1000, 900, 899, 500, 499, 100, 99, 0, -1, Number.NaN, 1.5]),
              resetAfterMs: pick([0, 1, 60_000, DAY_MS, -1, Number.NaN]),
            },
          },
        }),
      () =>
        bench.feed({
          type: 'answer',
          ask,
          answer: {
            ok: false,
            code: pick(['unavailable', 'rate_limited', 'rejected', 'gone'] as const),
            retryAfterMs: pick([0, 5000, Number.NaN]),
          },
        }),
      () =>
        bench.text(
          { op: OP.HELLO, d: { heartbeat_interval: pick([45_000, 41_250, 1000, 999, 'x']) } },
          socket,
        ),
      () => bench.text({ op: OP.HEARTBEAT_ACK }, socket),
      () => bench.text({ op: OP.HEARTBEAT, d: null }, socket),
      () => bench.text({ op: OP.RECONNECT, d: null }, socket),
      () => bench.text({ op: OP.INVALID_SESSION, d: pick([true, false, null]) }, socket),
      () =>
        bench.text(
          {
            op: OP.DISPATCH,
            t: pick(['MESSAGE_CREATE', 'RESUMED', 'GUILD_CREATE', null]),
            s: pick([seq, seq, null]),
            d: {},
          },
          socket,
        ),
      () =>
        bench.text(
          {
            op: OP.DISPATCH,
            t: 'READY',
            s: 1,
            d: {
              session_id: pick(['session-a', 'session-b', '']),
              resume_gateway_url: pick([NAMED, NAMED, 'ws://elsewhere.example.com', undefined]),
              user: { id: IDS.bot },
              application: pick([{ id: IDS.application }, { id: IDS.application }, {}]),
            },
          },
          socket,
        ),
      () => bench.feed({ type: 'text', socket, text: pick(['', 'no json', '[]', '{"op":99}', '{"op":0}']) }),
    ];
    pick(things)();
  }

  /** What a gateway that works does next, so that the runs get as far as sessions and resumes. */
  function goOn(bench: Bench, draw: () => number): void {
    const phase = bench.state.phase;
    bench.random = draw();
    switch (phase.name) {
      case 'idle':
        bench.start();
        return;
      case 'asking':
        bench.answer({ remaining: draw() < 0.8 ? 1000 : Math.floor(draw() * 1000) });
        return;
      case 'waiting':
        bench.passWait();
        return;
      case 'opening':
        bench.hello();
        return;
      case 'greeted':
        if (phase.purpose === 'identify') bench.ready({ sessionId: `session-${bench.mark()}` });
        else bench.dispatch('RESUMED', (bench.state.session?.seq ?? 0) + 1);
        return;
      case 'connected':
        bench.ack();
        bench.dispatch('MESSAGE_CREATE', (bench.state.session?.seq ?? 0) + 1);
        return;
      default:
        return;
    }
  }

  it('returns for every input in every phase, holds one socket and one question at the most, and says nothing twice', () => {
    for (let run = 0; run < 400; run += 1) {
      const draw = sequence(run + 1);
      const bench = new Bench();
      const stopAt = draw() < 0.5 ? Math.floor(draw() * 200) : -1;
      for (let step = 0; step < 200; step += 1) {
        if (step === stopAt) bench.feed({ type: 'stop' });
        else if (draw() < 0.5) goOn(bench, draw);
        else happen(bench, draw);
        const where = `run ${run}, step ${step}, phase ${bench.state.phase.name}`;
        assert.ok(bench.held.sockets.size <= 1, `${where}: ${bench.held.sockets.size} sockets are open`);
        assert.ok(bench.held.asks.size <= 1, `${where}: ${bench.held.asks.size} questions are under way`);
        const phase = bench.state.phase;
        const idle = phase.name === 'idle' || phase.name === 'stopped' || phase.name === 'ended';
        if (idle) {
          assert.deepEqual([...bench.held.sockets], [], `${where}: a socket was left`);
          assert.deepEqual([...bench.held.asks], [], `${where}: a question was left`);
          assert.deepEqual(bench.timers, [], `${where}: a timer was left`);
        }
        if ('socket' in phase) assert.deepEqual([...bench.held.sockets], [phase.socket], where);
        if (phase.name === 'asking') assert.deepEqual([...bench.held.asks], [phase.ask], where);
        if (
          phase.name === 'waiting' ||
          phase.name === 'asking' ||
          phase.name === 'opening' ||
          phase.name === 'closing'
        ) {
          assert.ok(bench.timers.includes('phase'), `${where}: nothing limits the wait`);
        }
        if (phase.name === 'greeted' || phase.name === 'connected') {
          assert.ok(bench.timers.includes('heartbeat'), `${where}: no heartbeat is due`);
          assert.ok(bench.state.heartbeat !== undefined, where);
        }
      }
      const said = bench.said;
      for (let index = 1; index < said.length; index += 1) {
        assert.notDeepEqual(
          said[index],
          said[index - 1],
          `run ${run}: the same thing was said twice in a row`,
        );
      }
      assert.notDeepEqual(said[0], { state: 'reconnecting' }, `run ${run}`);
      const stopped = bench.of('stopped').length;
      assert.ok(stopped <= 1, `run ${run}: stopped ${stopped} times`);
      // Whatever came in, no payload the rules write names a token: that is the shell's to add.
      for (const effect of bench.of('send')) {
        assert.equal(JSON.stringify(effect.payload).includes('token'), false, `run ${run}`);
        assert.equal(effect.token, effect.payload.op === OP.IDENTIFY || effect.payload.op === OP.RESUME);
      }
    }
  });

  it('identifies only on an answer it could read, once for each, and never with fewer than 100 session starts left', () => {
    let identifies = 0;
    for (let run = 0; run < 400; run += 1) {
      const draw = sequence(10_000 + run);
      const bench = new Bench();
      for (let step = 0; step < 200; step += 1) {
        if (draw() < 0.5) goOn(bench, draw);
        else happen(bench, draw);
      }
      for (const [index, budget] of bench.identifiedWith.entries()) {
        const where = `run ${run}, Identify ${index + 1}`;
        assert.ok(budget !== undefined, `${where}: no answer allowed it`);
        assert.ok(budget >= SESSION_START_FLOOR, `${where}: only ${budget} session starts were left`);
      }
      identifies += bench.identifiedWith.length;
    }
    assert.ok(identifies > 400, `the runs identified ${identifies} times, which says little`);
  });
});

// ----------------------------------------------------------------------------- a model of the shell

/** The close codes after which a client must not connect again, written out a second time. */
const FORBIDS_RECONNECT: ReadonlySet<number> = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

/** What the model says is wrong, with what led to it. */
class ModelError extends Error {}

/**
 * A second reading of what a shell holds, kept apart from the bench above and from the state of
 * the rules: the sockets that are open, the questions under way, the timers that run, the session
 * as the dispatches that were handed on tell it, and what the last answer of GET /gateway/bot
 * allowed. Every effect is checked against it the moment the rules ask for it, and what is left
 * is checked after every input. It throws a `ModelError` at the first thing that must not be.
 *
 * The timers run on a clock that only moves forward, as the timers of a machine do; the time the
 * rules are told is that clock plus `offset`, which a run may set forward and back.
 */
class Model {
  readonly config: GatewayConfig = {
    intents: INTENTS,
    properties: PROPERTIES,
    address: undefined,
    timing: DEFAULT_TIMING,
  };
  state: GatewayState = initialState();
  /** The clock of the timers. */
  time = 0;
  /** What the clock of the machine is ahead of the clock of the timers. */
  offset = 1_700_000_000_000;
  /** True once a run has set the clock of the machine: what was said of a time no longer holds to the millisecond. */
  clockWasSet = false;
  random = 0.5;
  /** When each timer is due, on the clock of the timers. */
  readonly timers = new Map<TimerName, number>();
  readonly sockets = new Set<number>();
  readonly asks = new Set<number>();
  /** What went out with the token on each socket. */
  readonly withToken = new Map<number, 'identify' | 'resume'>();
  lastSocket = 0;
  lastAsk = 0;
  /** The session as READY began it and the dispatches that were handed on moved it. */
  session: { id: unknown; seq: number } | undefined;
  /** The socket of a Resume that nothing has answered yet, and how many went unanswered in a row. */
  resuming: number | undefined;
  unanswered = 0;
  /** What the last answer the rules waited for allowed, until an Identify has used it. */
  allowed: { remaining: number; at: number } | undefined;
  /** The longest wait a rate limit of GET /gateway/bot asked for. */
  told = 0;
  lastIdentifyAt: number | undefined;
  readonly said: GatewayConnection[] = [];
  ended = false;
  stopped = false;
  /** True once a close code that forbids a reconnect came on the socket the rules had. */
  forbidden = false;
  readonly counted = { identifies: 0, resumes: 0, handedOn: 0, started: 0 };
  readonly #trace: string[] = [];

  wrong(what: string): never {
    throw new ModelError(
      `${what}\n  phase ${JSON.stringify(this.state.phase)}\n  ${this.#trace.slice(-30).join('\n  ')}`,
    );
  }

  /** Something happens: the rules are asked, and every effect is checked as a shell would meet it. */
  feed(input: GatewayInput): void {
    const phase = this.state.phase;
    const failures = this.state.failures;
    const saidSoFar = this.said.length;
    const onTheirSocket =
      'socket' in phase && 'socket' in input && phase.socket === input.socket && phase.name !== 'closing';
    this.#trace.push(`at ${this.time}: ${JSON.stringify(input).slice(0, 200)}`);
    this.#before(input, phase, onTheirSocket);
    const step = reduce(this.config, deepFreeze(this.state), input, {
      now: this.time + this.offset,
      random: this.random,
    });
    this.state = step.state;
    for (const effect of step.effects) {
      this.#trace.push(`    ${JSON.stringify(effect).slice(0, 200)}`);
      this.#meet(effect);
    }
    this.#after();
    this.#saysWhatBecameOfTheAttempt(input, phase, failures, saidSoFar);
  }

  /**
   * What an input made the rules say fits what became of the attempt it found. `retrying` is said
   * of an attempt that came to nothing and of nothing else: the rules counted a failure, what they
   * left was no connection, and `reconnecting` was what they had said before. It gives way to
   * `reconnecting` only when the gateway itself spoke. And every attempt that failed over an
   * answer, a timer or a socket that is over is said to have come to nothing.
   * @param found The phase the input found, and how many failures in a row the rules had counted.
   * @param saidSoFar How much the rules had said before the input.
   */
  #saysWhatBecameOfTheAttempt(
    input: GatewayInput,
    found: GatewayState['phase'],
    failures: number,
    saidSoFar: number,
  ): void {
    const failed = this.state.failures > failures;
    const anAttempt = found.name === 'asking' || found.name === 'opening' || found.name === 'greeted';
    for (let index = saidSoFar; index < this.said.length; index += 1) {
      const now = this.said[index]?.state;
      const before = this.said[index - 1]?.state ?? 'reconnecting';
      if (now === 'retrying' && !(failed && anAttempt)) {
        this.wrong(`retrying was said of ${found.name}, and no attempt had come to nothing`);
      }
      if (now === 'retrying' && before !== 'reconnecting') this.wrong(`retrying was said after ${before}`);
      if (now === 'reconnecting' && before === 'retrying' && input.type !== 'text') {
        this.wrong(
          `reconnecting was said after retrying over ${input.type}, and the gateway had said nothing`,
        );
      }
    }
    const last = this.said.at(-1)?.state ?? 'reconnecting';
    if (failed && anAttempt && input.type !== 'text' && last !== 'retrying') {
      this.wrong(`an attempt came to nothing over ${input.type}, and the last thing said is ${last}`);
    }
  }

  /** What an input says by itself, before the rules have seen it. */
  #before(input: GatewayInput, phase: GatewayState['phase'], onTheirSocket: boolean): void {
    if (input.type === 'closed') {
      this.sockets.delete(input.socket);
      if (this.resuming === input.socket) this.#resumeWentUnanswered();
      if (onTheirSocket && FORBIDS_RECONNECT.has(input.code)) this.forbidden = true;
      // documented: topics/opcodes-and-status-codes: after 4007 and 4009 a new session is started.
      if (
        onTheirSocket &&
        (input.code === 4007 || input.code === 4009 || FORBIDS_RECONNECT.has(input.code))
      ) {
        this.session = undefined;
      }
    }
    if (input.type === 'text' && onTheirSocket) {
      const payload = parsed(input.text);
      if (payload?.op === OP.INVALID_SESSION && payload.d !== true) this.session = undefined;
    }
    if (input.type !== 'answer') return;
    const waitedFor = this.asks.has(input.ask) && phase.name === 'asking' && phase.ask === input.ask;
    this.asks.delete(input.ask);
    if (!waitedFor) return;
    const { answer } = input;
    this.allowed = readable(answer, this.config)
      ? { remaining: answer.sessionStartLimit.remaining, at: this.time }
      : undefined;
    const wait = answer.ok || answer.code !== 'rate_limited' ? undefined : answer.retryAfterMs;
    if (wait !== undefined && Number.isFinite(wait)) this.told = Math.max(this.told, wait);
  }

  #resumeWentUnanswered(): void {
    this.resuming = undefined;
    this.unanswered += 1;
    if (this.unanswered >= 3) this.session = undefined;
  }

  /** One effect, as the shell would have to carry it out. */
  #meet(effect: GatewayEffect): void {
    if (this.stopped) this.wrong(`the rules asked for ${effect.type} after the stop`);
    if (this.ended && effect.type !== 'stopped')
      this.wrong(`the rules asked for ${effect.type} after the end`);
    if (this.forbidden && (effect.type === 'open' || effect.type === 'ask' || effect.type === 'send')) {
      this.wrong(`${effect.type} after a close code that forbids a reconnect`);
    }
    switch (effect.type) {
      case 'ask':
        if (this.asks.size > 0 || this.sockets.size > 0)
          this.wrong('a question beside another, or beside a socket');
        this.asks.add(effect.ask);
        this.lastAsk = effect.ask;
        return;
      case 'drop_ask':
        if (!this.asks.delete(effect.ask)) this.wrong('a question was dropped that is not under way');
        return;
      case 'open':
        if (this.sockets.size > 0) this.wrong('two sockets at once');
        if (this.asks.size > 0) this.wrong('a socket while a question is under way');
        if (gatewayAddress(effect.address) !== effect.address || effect.address.includes('elsewhere')) {
          this.wrong(`a socket to ${effect.address}`);
        }
        this.sockets.add(effect.socket);
        this.lastSocket = effect.socket;
        return;
      case 'send':
        if (!this.sockets.has(effect.socket))
          this.wrong(`op ${effect.payload.op} was sent on a socket that is not open`);
        this.#sent(effect);
        return;
      case 'close':
        if (!this.sockets.has(effect.socket)) this.wrong('a socket was closed that is not open');
        if (effect.code !== 1000) this.wrong(`a close with ${effect.code}`);
        return;
      case 'end':
        if (!this.sockets.delete(effect.socket)) this.wrong('a socket was ended that is not open');
        if (this.resuming === effect.socket) this.#resumeWentUnanswered();
        return;
      case 'timer':
        if (!Number.isFinite(effect.ms) || effect.ms < 0) this.wrong(`a timer of ${effect.ms} ms`);
        this.timers.set(effect.name, this.time + effect.ms);
        return;
      case 'cancel':
        this.timers.delete(effect.name);
        return;
      case 'dispatch':
        this.#handedOn(effect.dispatch);
        return;
      case 'connection': {
        const last = this.said.at(-1) ?? { state: 'reconnecting' };
        if (JSON.stringify(last) === JSON.stringify(effect.connection))
          this.wrong('the same thing was said twice');
        if (effect.connection.state === 'connected') {
          this.resuming = undefined;
          this.unanswered = 0;
        }
        this.said.push(effect.connection);
        return;
      }
      case 'started':
        this.counted.started += 1;
        if (this.counted.started > 1) this.wrong('the start was done twice');
        return;
      case 'ended':
        this.ended = true;
        return;
      case 'stopped':
        this.stopped = true;
        return;
      case 'log':
        if (!effect.message.startsWith('discord gateway: '))
          this.wrong(`a log line that says ${effect.message}`);
        return;
    }
  }

  #sent(effect: EffectOf<'send'>): void {
    const { op, d } = effect.payload;
    if (effect.token !== (op === OP.IDENTIFY || op === OP.RESUME)) this.wrong(`the token on op ${op}`);
    if (JSON.stringify(effect.payload).includes('token')) this.wrong('the rules wrote a token');
    if (op === OP.HEARTBEAT) {
      const last = this.session?.seq ?? null;
      if (d !== last)
        this.wrong(`a heartbeat with ${String(d)}; the last sequence number is ${String(last)}`);
      return;
    }
    if (op !== OP.IDENTIFY && op !== OP.RESUME) this.wrong(`op ${op} was sent`);
    if (this.withToken.has(effect.socket)) this.wrong('the token went out twice on one socket');
    this.withToken.set(effect.socket, op === OP.IDENTIFY ? 'identify' : 'resume');
    if (op === OP.RESUME) {
      const resume = d as { session_id?: unknown; seq?: unknown };
      if (this.session === undefined) this.wrong('a Resume without a session');
      if (resume.session_id !== this.session.id || resume.seq !== this.session.seq) {
        this.wrong(`a Resume of ${String(resume.session_id)} from ${String(resume.seq)}`);
      }
      this.resuming = effect.socket;
      this.counted.resumes += 1;
      return;
    }
    // Rule 7: an Identify needs an answer of its own that leaves a hundred, the wait that answer
    // asks for, and the spacing to the Identify before it.
    if (this.session !== undefined) this.wrong('an Identify while a session can be resumed');
    const allowed = this.allowed;
    if (allowed === undefined) this.wrong('an Identify that no answer of GET /gateway/bot allowed');
    if (allowed.remaining < SESSION_START_FLOOR)
      this.wrong(`an Identify with ${allowed.remaining} session starts left`);
    const pace = allowed.remaining >= 900 ? 0 : allowed.remaining >= 500 ? 30_000 : 300_000;
    const waited = this.time - allowed.at;
    if (waited < pace) this.wrong(`an Identify ${waited} ms after an answer that left ${allowed.remaining}`);
    const spaced =
      this.lastIdentifyAt === undefined ? Number.POSITIVE_INFINITY : this.time - this.lastIdentifyAt;
    if (!this.clockWasSet && spaced < DEFAULT_TIMING.identifySpacingMs)
      this.wrong(`two Identifies ${spaced} ms apart`);
    this.allowed = undefined;
    this.lastIdentifyAt = this.time;
    this.counted.identifies += 1;
  }

  #handedOn(dispatch: GatewayDispatch): void {
    this.counted.handedOn += 1;
    if (dispatch.t === 'READY') {
      // A new session counts from the number of its READY.
      this.session = { id: (dispatch.d as { session_id?: unknown }).session_id, seq: dispatch.s };
      this.resuming = undefined;
      this.unanswered = 0;
      return;
    }
    if (this.session === undefined) this.wrong(`${dispatch.t} was handed on outside a session`);
    if (dispatch.s <= this.session.seq) {
      this.wrong(`${dispatch.t} ${dispatch.s} was handed on after ${this.session.seq}`);
    }
    this.session.seq = dispatch.s;
  }

  /** What must hold when the rules have dealt with an input. */
  #after(): void {
    const phase = this.state.phase;
    const timers = [...this.timers.keys()].sort().join(' and ');
    const holds = (sockets: number[], asks: number[], running: string): void => {
      const same = (one: number[], other: number[]): boolean => JSON.stringify(one) === JSON.stringify(other);
      if (!same([...this.sockets], sockets) || !same([...this.asks], asks) || timers !== running) {
        this.wrong(
          `${phase.name} holds sockets ${[...this.sockets].join()}, questions ${[...this.asks].join()}, timers ${timers}`,
        );
      }
    };
    switch (phase.name) {
      case 'idle':
      case 'stopped':
      case 'ended':
        holds([], [], '');
        break;
      case 'asking':
        holds([], [phase.ask], 'phase');
        break;
      case 'waiting':
        holds([], [], 'phase');
        break;
      case 'opening':
      case 'closing':
        holds([phase.socket], [], 'phase');
        break;
      case 'greeted':
        holds([phase.socket], [], 'heartbeat and phase');
        if (!this.withToken.has(phase.socket))
          this.wrong('greeted, and neither an Identify nor a Resume went out');
        break;
      case 'connected':
        holds([phase.socket], [], 'heartbeat');
        if (this.session === undefined) this.wrong('connected without a session');
        break;
    }
    if (this.stopped !== (phase.name === 'stopped')) this.wrong('stopped, and not in the phase of it');
    if (this.ended && phase.name !== 'ended' && phase.name !== 'stopped') this.wrong('ended, and went on');
    // The session the rules resume is the one the dispatches told of.
    const theirs = this.state.session;
    if (theirs !== undefined && (theirs.id !== this.session?.id || theirs.seq !== this.session.seq)) {
      this.wrong(
        `the rules hold session ${theirs.id} at ${theirs.seq}; handed on was ${JSON.stringify(this.session)}`,
      );
    }
    this.#saysWhy(phase);
  }

  /**
   * What was said last fits what is: a client that is not connected is making a connection, goes
   * on after an attempt that came to nothing, waits and says until when, or has ended.
   */
  #saysWhy(phase: GatewayState['phase']): void {
    const last = this.said.at(-1) ?? { state: 'reconnecting' };
    const said = (...states: GatewayConnection['state'][]): void => {
      if (!states.includes(last.state))
        this.wrong(`${phase.name}, and the last thing said was ${last.state}`);
    };
    if (phase.name === 'connected') said('connected');
    if (phase.name === 'ended') said('ended');
    if (phase.name === 'asking' || phase.name === 'opening' || phase.name === 'greeted') {
      said('reconnecting', 'retrying');
    }
    if (phase.name !== 'waiting') return;
    said('reconnecting', 'retrying', 'waiting');
    const left = (this.timers.get('phase') ?? Number.NaN) - this.time;
    if (last.state === 'waiting') {
      const until = this.time + this.offset + left;
      if (!this.clockWasSet && until !== last.until)
        this.wrong(`a wait until ${until} was said to end at ${last.until}`);
      return;
    }
    const { reconnectMaxMs, invalidSessionWaitMs, identifySpacingMs } = this.config.timing;
    const unsaid = Math.max(reconnectMaxMs, invalidSessionWaitMs.max, identifySpacingMs, this.told);
    if (!(left <= unsaid)) this.wrong(`a wait of ${left} ms that nothing was said about`);
  }

  // ---- what a run does

  /** Let time pass: every timer that falls due fires, earliest first. */
  pass(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers].sort((one, other) => one[1] - other[1])[0];
      if (due === undefined || due[1] > target) break;
      this.time = Math.max(this.time, due[1]);
      this.timers.delete(due[0]);
      this.feed({ type: 'timer', name: due[0] });
    }
    this.time = target;
  }

  text(payload: unknown, socket: number = this.lastSocket): void {
    this.feed({ type: 'text', socket, text: JSON.stringify(payload) });
  }
}

/** A frame as an object with an opcode, as far as the model reads one. */
function parsed(text: string): { op?: unknown; d?: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

describe('Discord gateway rules: against a model of the shell, whatever happens', {
  timeout: 120_000,
}, () => {
  /** One thing that can happen to a client, chosen by `draw`: most of it nothing a gateway that works would do. */
  function anything(model: Model, draw: () => number, setsTheClock: boolean): void {
    const pick = <Item>(items: readonly Item[]): Item => items[Math.floor(draw() * items.length)] as Item;
    const rarely = (chance: number, act: () => void): void => {
      if (draw() < chance) act();
    };
    const socket = draw() < 0.9 ? model.lastSocket : Math.floor(draw() * 40);
    const ask = draw() < 0.9 ? model.lastAsk : Math.floor(draw() * 40);
    const seq = (model.state.session?.seq ?? 0) + pick([-2, -1, 0, 1, 1, 1, 1, 2, 5]);
    model.random = pick([0, draw(), draw(), 0.999999]);
    const things: (() => void)[] = [
      () => model.feed({ type: 'start' }),
      () => model.pass(pick([0, 1, 999, 1000, 5500, 20_000, 30_000, 45_000, 300_000])),
      () => rarely(0.2, () => model.pass(pick([3_600_000, DAY_MS]))),
      () => {
        // A timer fires only while it runs: the shell lets no cancelled one through.
        const due = pick([...model.timers]);
        if (due === undefined) return;
        model.time = Math.max(model.time, due[1]);
        model.timers.delete(due[0]);
        model.feed({ type: 'timer', name: due[0] });
      },
      () => model.feed({ type: 'opened', socket }),
      () =>
        model.feed({
          type: 'closed',
          socket,
          code: pick([
            1000, 1001, 1005, 1006, 1011, 4000, 4001, 4002, 4003, 4005, 4006, 4007, 4008, 4009, 4999,
          ]),
        }),
      () =>
        rarely(0.05, () =>
          model.feed({ type: 'closed', socket, code: pick([4004, 4010, 4011, 4012, 4013, 4014]) }),
        ),
      () =>
        model.feed({
          type: 'answer',
          ask,
          answer: {
            ok: true,
            url: pick([FIRST, FIRST, FIRST, 'ws://127.0.0.1:1/', 'ws://elsewhere.example.com', 'nonsense']),
            sessionStartLimit: {
              remaining: pick([1000, 1000, 900, 899, 500, 499, 100, 99, 1, 0, -1, Number.NaN, 1.5]),
              resetAfterMs: pick([0, 1, 60_000, DAY_MS, -1, Number.NaN]),
            },
          },
        }),
      () =>
        model.feed({
          type: 'answer',
          ask,
          answer: {
            ok: false,
            code: pick(['unavailable', 'rate_limited', 'rejected', 'gone'] as const),
            retryAfterMs: pick([0, 5000, 120_000, Number.NaN]),
          },
        }),
      () =>
        rarely(0.03, () => model.feed({ type: 'answer', ask, answer: { ok: false, code: 'unauthorized' } })),
      () =>
        model.text(
          { op: OP.HELLO, d: { heartbeat_interval: pick([45_000, 41_250, 41_250, 1000, 999, 'x', null]) } },
          socket,
        ),
      () => model.text({ op: OP.HEARTBEAT_ACK }, socket),
      () => model.text({ t: null, s: null, op: OP.HEARTBEAT_ACK, d: null }, socket),
      () => model.text({ op: OP.HEARTBEAT, d: null }, socket),
      () => model.text({ op: OP.RECONNECT, d: null }, socket),
      () => model.text({ op: OP.INVALID_SESSION, d: pick([true, false, false, null]) }, socket),
      () =>
        model.text(
          {
            op: OP.DISPATCH,
            t: pick(['MESSAGE_CREATE', 'MESSAGE_CREATE', 'RESUMED', 'GUILD_CREATE', null, 7]),
            s: pick([seq, seq, seq, null, 'x', 1.5]),
            d: {},
          },
          socket,
        ),
      () =>
        model.text(
          {
            op: OP.DISPATCH,
            t: 'READY',
            s: pick([1, 1, 1, 7, null]),
            d: {
              session_id: pick(['session-a', 'session-b', 'session-c', draw() < 0.05 ? '' : 'session-d']),
              resume_gateway_url: pick([NAMED, NAMED, 'ws://elsewhere.example.com', undefined, 7]),
              user: draw() < 0.03 ? {} : { id: IDS.bot },
              application: draw() < 0.03 ? {} : { id: IDS.application },
            },
          },
          socket,
        ),
      () =>
        model.feed({
          type: 'text',
          socket,
          text: pick(['', 'no json', '[]', 'null', '{"op":99}', '{"op":0}', '{"op":"1"}']),
        }),
      () => rarely(0.03, () => model.feed({ type: 'no_token', socket })),
      () => {
        if (!setsTheClock) return;
        model.clockWasSet = true;
        model.offset += pick([-DAY_MS, -3_600_000, -5000, 5000, 7_200_000]);
      },
    ];
    pick(things)();
  }

  /** What a gateway that works does next, so that the runs get as far as sessions and resumes. */
  function asAGatewayWould(model: Model, draw: () => number): void {
    const phase = model.state.phase;
    model.random = draw();
    switch (phase.name) {
      case 'idle':
        model.feed({ type: 'start' });
        return;
      case 'asking':
        model.feed({
          type: 'answer',
          ask: phase.ask,
          answer: {
            ok: true,
            url: FIRST,
            sessionStartLimit: {
              remaining: draw() < 0.8 ? 1000 : Math.floor(draw() * 1000),
              resetAfterMs: Math.floor(draw() * DAY_MS),
            },
          },
        });
        return;
      case 'waiting':
        model.pass(Math.max(0, (model.timers.get('phase') ?? 0) - model.time));
        return;
      case 'opening':
        model.text({ op: OP.HELLO, d: { heartbeat_interval: 41_250 } }, phase.socket);
        return;
      case 'greeted':
        if (model.withToken.get(phase.socket) === 'identify') {
          model.text(
            {
              op: OP.DISPATCH,
              t: 'READY',
              s: 1,
              d: {
                session_id: `session-${model.counted.identifies}`,
                resume_gateway_url: NAMED,
                user: { id: IDS.bot },
                application: { id: IDS.application },
              },
            },
            phase.socket,
          );
        } else {
          model.text(
            { op: OP.DISPATCH, t: 'RESUMED', s: (model.session?.seq ?? 0) + 1, d: {} },
            phase.socket,
          );
        }
        return;
      case 'connected':
        model.text({ op: OP.HEARTBEAT_ACK }, phase.socket);
        model.text(
          { op: OP.DISPATCH, t: 'MESSAGE_CREATE', s: (model.session?.seq ?? 0) + 1, d: {} },
          phase.socket,
        );
        return;
      default:
        return;
    }
  }

  type Seen = {
    identifies: number;
    resumes: number;
    handedOn: number;
    started: number;
    ended: number;
    stopped: number;
    forbidden: number;
  };

  /** Runs of the model, each from a seed of its own; what they came through, added up. */
  function runs(count: number, firstSeed: number, setsTheClock: boolean): Seen {
    const seen: Seen = {
      identifies: 0,
      resumes: 0,
      handedOn: 0,
      started: 0,
      ended: 0,
      stopped: 0,
      forbidden: 0,
    };
    for (let run = 0; run < count; run += 1) {
      // Seeds that follow one another begin alike: each is spread over all numbers first.
      const draw = sequence(Math.imul(firstSeed + run, 0x9e3779b1));
      const model = new Model();
      const steps = 250;
      const stopAt = draw() < 0.4 ? Math.floor(steps / 2 + (draw() * steps) / 2) : -1;
      try {
        for (let step = 0; step < steps; step += 1) {
          if (step === stopAt) model.feed({ type: 'stop' });
          else if (draw() < 0.55) asAGatewayWould(model, draw);
          else anything(model, draw, setsTheClock);
        }
      } catch (error) {
        if (!(error instanceof ModelError)) throw error;
        assert.fail(`seed ${firstSeed + run}: ${error.message}`);
      }
      seen.identifies += model.counted.identifies;
      seen.resumes += model.counted.resumes;
      seen.handedOn += model.counted.handedOn;
      seen.started += model.counted.started;
      seen.ended += model.ended ? 1 : 0;
      seen.stopped += model.stopped ? 1 : 0;
      seen.forbidden += model.forbidden ? 1 : 0;
    }
    return seen;
  }

  it('never has two sockets, a heartbeat on a dead socket, an Identify that rule 7 does not allow, a dispatch twice or out of order, a reconnect that is forbidden, or a wait nobody was told of', () => {
    const seen = runs(500, 20_000, false);

    // The runs are worth something only if they came through what the invariants are about.
    assert.ok(seen.identifies > 1200, `${seen.identifies} Identifies`);
    assert.ok(seen.resumes > 2000, `${seen.resumes} Resumes`);
    assert.ok(seen.handedOn > 25_000, `${seen.handedOn} dispatches were handed on`);
    assert.ok(seen.ended > 100, `${seen.ended} runs ended for good`);
    assert.ok(seen.forbidden > 30, `${seen.forbidden} runs met a close code that forbids a reconnect`);
    assert.ok(seen.stopped > 100, `${seen.stopped} runs were stopped`);
  });

  it('holds all of it on a machine whose clock is set forward and back', () => {
    const seen = runs(300, 30_000, true);

    assert.ok(seen.identifies > 700, `${seen.identifies} Identifies`);
    assert.ok(seen.resumes > 1200, `${seen.resumes} Resumes`);
    assert.ok(seen.stopped > 50, `${seen.stopped} runs were stopped`);
  });

  it('the model itself objects to what must not be', () => {
    // A check that never fails checks nothing: each of these is something the model must refuse.
    const broken: [string, (model: Model) => void, RegExp][] = [
      [
        'a second socket',
        (model) => {
          model.sockets.add(99);
          model.feed({ type: 'start' });
        },
        /beside a socket/,
      ],
      [
        'a session the rules do not have from a READY',
        (model) => {
          model.state = { ...initialState(), session: { id: 'nobody', seq: 4, resumeAddress: undefined } };
          model.feed({ type: 'stop' });
        },
        /the rules hold session nobody/,
      ],
      [
        'a timer that is left',
        (model) => {
          model.timers.set('heartbeat', 5);
          model.feed({ type: 'stop' });
        },
        /idle holds/,
      ],
    ];
    for (const [name, act, message] of broken) {
      assert.throws(() => act(new Model()), message, name);
    }
  });
});

// ----------------------------------------------------------------------------- two days of session starts

/**
 * Discord's count of session starts as the documentation has it (events/gateway, Identifying and
 * Session Start Limit Object): a thousand in 24 hours, one less with every Identify, and
 * `reset_after` says when the limit resets. recalled, to be measured: how it resets. Two ways are
 * played: all at once when the 24 hours that began with the first reading are over (`window`),
 * and each start for itself 24 hours after it was taken (`sliding`).
 */
class StartLimit {
  readonly #refill: 'window' | 'sliding';
  readonly #taken: number[] = [];
  #remaining = 1000;
  #resetAt = DAY_MS;
  identifies = 0;
  /** The fewest session starts that were ever left. */
  lowest = 1000;

  /** @param taken How many of the thousand were taken, by whomever, when the simulation begins. */
  constructor(refill: 'window' | 'sliding', taken = 0) {
    this.#refill = refill;
    this.#remaining -= taken;
    this.lowest -= taken;
    for (let start = 0; start < taken; start += 1) this.#taken.push(0);
  }

  /** What GET /gateway/bot shows at `now`. */
  read(now: number): SessionStarts {
    if (this.#refill === 'sliding') {
      while ((this.#taken[0] ?? Number.POSITIVE_INFINITY) + DAY_MS <= now) this.#taken.shift();
      this.#remaining = 1000 - this.#taken.length;
      return {
        remaining: this.#remaining,
        resetAfterMs: Math.max(0, (this.#taken[0] ?? now - DAY_MS) + DAY_MS - now),
      };
    }
    while (now >= this.#resetAt) {
      this.#remaining = 1000;
      this.#resetAt += DAY_MS;
    }
    return { remaining: this.#remaining, resetAfterMs: this.#resetAt - now };
  }

  /** An Identify arrives at `now`. */
  take(now: number): void {
    const { remaining } = this.read(now);
    assert.ok(remaining > 0, `an Identify at ${now} ms with no session start left: Discord resets the token`);
    assert.ok(
      remaining >= SESSION_START_FLOOR,
      `an Identify at ${now} ms, with ${remaining} session starts left`,
    );
    this.#remaining -= 1;
    this.#taken.push(now);
    this.identifies += 1;
    this.lowest = Math.min(this.lowest, this.#remaining);
  }
}

/** What the gateway of a simulation does. */
type Played = {
  /** Whether a socket gets as far as Hello; without it every attempt to connect fails. */
  hello: boolean;
  /** What follows an Identify. */
  identify: 'READY' | 'Invalid Session' | 'the connection drops' | 'acknowledgements only' | 'nothing';
  /** Whether a connection holds once READY or RESUMED has come, or drops at once. */
  holds: boolean;
  /** What follows a Resume. */
  resume: 'RESUMED' | 'the connection drops';
};

const WORKS: Played = { hello: true, identify: 'READY', holds: true, resume: 'RESUMED' };

/**
 * One process of the client in a simulation: the rules from their first state, the timers they
 * set, and a gateway that answers at once as `played` says. Every wait takes the shortest time it
 * can (the random part is nothing), which is the fastest a client may spend session starts.
 */
class Life {
  readonly #world: { now: number };
  readonly #limit: StartLimit;
  readonly #played: Played;
  readonly #config: GatewayConfig = {
    intents: INTENTS,
    properties: PROPERTIES,
    address: undefined,
    timing: DEFAULT_TIMING,
  };
  #state: GatewayState = initialState();
  readonly timers = new Map<TimerName, number>();
  /** Set to make the process die the moment its Identify has gone out. */
  diesWithItsIdentify = false;
  dead = false;

  constructor(world: { now: number }, limit: StartLimit, played: Played) {
    this.#world = world;
    this.#limit = limit;
    this.#played = played;
  }

  feed(first: GatewayInput): void {
    const waiting: GatewayInput[] = [first];
    let steps = 0;
    for (let input = waiting.shift(); input !== undefined && !this.dead; input = waiting.shift()) {
      // A client that tries again without a rest would go on at this instant for ever.
      steps += 1;
      assert.ok(steps < 1000, `the client did not rest: ${steps} things happened at ${this.#world.now} ms`);
      const step = reduce(this.#config, this.#state, input, { now: this.#world.now, random: 0 });
      this.#state = step.state;
      for (const effect of step.effects) waiting.push(...this.#gateway(effect));
    }
  }

  /** What the gateway, and Discord's HTTP API, answer to an effect. */
  #gateway(effect: GatewayEffect): GatewayInput[] {
    const { now } = this.#world;
    const text = (socket: number, payload: unknown): GatewayInput => ({
      type: 'text',
      socket,
      text: JSON.stringify(payload),
    });
    switch (effect.type) {
      case 'ask':
        return [
          {
            type: 'answer',
            ask: effect.ask,
            answer: { ok: true, url: FIRST, sessionStartLimit: this.#limit.read(now) },
          },
        ];
      case 'open':
        return this.#played.hello
          ? [text(effect.socket, { op: OP.HELLO, d: { heartbeat_interval: 41_250 } })]
          : [{ type: 'closed', socket: effect.socket, code: 1006 }];
      case 'timer':
        this.timers.set(effect.name, now + effect.ms);
        return [];
      case 'cancel':
        this.timers.delete(effect.name);
        return [];
      case 'send':
        break;
      default:
        return [];
    }
    const { socket, payload } = effect;
    const drops: GatewayInput = { type: 'closed', socket, code: 1006 };
    if (payload.op === OP.HEARTBEAT) {
      return this.#played.identify === 'nothing' ? [] : [text(socket, { op: OP.HEARTBEAT_ACK })];
    }
    if (payload.op === OP.RESUME) {
      if (this.#played.resume !== 'RESUMED') return [drops];
      const resumed = text(socket, { op: 0, t: 'RESUMED', s: (this.#state.session?.seq ?? 0) + 1, d: {} });
      return this.#played.holds ? [resumed] : [resumed, drops];
    }
    this.#limit.take(now);
    if (this.diesWithItsIdentify) {
      this.dead = true;
      return [];
    }
    switch (this.#played.identify) {
      case 'READY': {
        const d = {
          session_id: `session-${this.#limit.identifies}`,
          resume_gateway_url: NAMED,
          user: { id: IDS.bot },
          application: { id: IDS.application },
        };
        const ready = text(socket, { op: 0, t: 'READY', s: 1, d });
        return this.#played.holds ? [ready] : [ready, drops];
      }
      case 'Invalid Session':
        return [text(socket, { op: OP.INVALID_SESSION, d: false })];
      case 'the connection drops':
        return [drops];
      default:
        return [];
    }
  }
}

/**
 * Two days of a client against Discord's limit. Without `restart` one process runs all the time.
 * With it a service manager starts the daemon again ten seconds after it died, and the daemon dies
 * `lives` after each start, or the moment its Identify has gone out.
 */
function twoDays(
  played: Played,
  restart?: { lives: number | 'until its Identify has gone out' },
  refill: 'window' | 'sliding' = 'window',
  taken = 0,
): { lowest: number; identifies: number } {
  const world = { now: 0 };
  const limit = new StartLimit(refill, taken);
  const end = 2 * DAY_MS;
  while (world.now < end) {
    const life = new Life(world, limit, played);
    life.diesWithItsIdentify = restart?.lives === 'until its Identify has gone out';
    const diesAt = typeof restart?.lives === 'number' ? Math.min(end, world.now + restart.lives) : end;
    life.feed({ type: 'start' });
    while (!life.dead) {
      const due = [...life.timers].sort((one, other) => one[1] - other[1])[0];
      if (due === undefined || due[1] > diesAt) {
        world.now = diesAt;
        break;
      }
      world.now = due[1];
      life.timers.delete(due[0]);
      life.feed({ type: 'timer', name: due[0] });
    }
    if (restart === undefined) break;
    world.now += 10_000;
  }
  return { lowest: limit.lowest, identifies: limit.identifies };
}

describe('Discord gateway rules: two days of session starts', { timeout: 120_000 }, () => {
  it('a daemon that is started again every ten seconds never comes near the last hundred', () => {
    const rows: [string, { lives: number | 'until its Identify has gone out' }, number, number][] = [
      [
        'it dies the moment its Identify has gone out',
        { lives: 'until its Identify has gone out' },
        276,
        1448,
      ],
      ['it dies one second after each start', { lives: 1000 }, 899, 202],
      ['it dies ten seconds after each start', { lives: 10_000 }, 899, 202],
      ['it dies forty seconds after each start', { lives: 40_000 }, 499, 1002],
      ['it dies five minutes and ten seconds after each start', { lives: 310_000 }, 730, 540],
    ];
    for (const [name, restart, lowest, identifies] of rows) {
      assert.deepEqual(twoDays(WORKS, restart), { lowest, identifies }, name);
    }
  });

  it('a network that fails every connection costs nothing, or is paced like everything else', () => {
    const rows: [string, Played, number, number][] = [
      ['no socket gets as far as Hello', { ...WORKS, hello: false }, 1000, 0],
      [
        'every connection drops when the Identify has gone out',
        { ...WORKS, identify: 'the connection drops' },
        270,
        1460,
      ],
      [
        'every connection drops when READY has come, and at every Resume',
        { ...WORKS, holds: false, resume: 'the connection drops' },
        319,
        1361,
      ],
      ['every connection drops when READY or RESUMED has come', { ...WORKS, holds: false }, 999, 1],
    ];
    for (const [name, played, lowest, identifies] of rows) {
      assert.deepEqual(twoDays(played), { lowest, identifies }, name);
    }
  });

  it('a gateway that takes no Identify is paced like everything else', () => {
    const rows: [string, Played, number, number][] = [
      ['every Identify is answered by Invalid Session', { ...WORKS, identify: 'Invalid Session' }, 270, 1460],
      [
        'every Identify is acknowledged and never answered',
        { ...WORKS, identify: 'acknowledgements only' },
        735,
        530,
      ],
      ['every Identify is followed by nothing at all', { ...WORKS, identify: 'nothing' }, 356, 1287],
    ];
    for (const [name, played, lowest, identifies] of rows) {
      assert.deepEqual(twoDays(played), { lowest, identifies }, name);
    }
  });

  it('holds also when each session start comes back 24 hours after it was taken', () => {
    const worst: [string, Played, { lives: 'until its Identify has gone out' } | undefined][] = [
      [
        'a daemon that dies the moment its Identify has gone out',
        WORKS,
        { lives: 'until its Identify has gone out' },
      ],
      ['every Identify is answered by Invalid Session', { ...WORKS, identify: 'Invalid Session' }, undefined],
      [
        'every connection drops when the Identify has gone out',
        { ...WORKS, identify: 'the connection drops' },
        undefined,
      ],
    ];
    for (const [name, played, restart] of worst) {
      const { lowest } = twoDays(played, restart, 'sliding');
      assert.ok(lowest >= 250, `${name}: ${lowest} session starts were left at the worst`);
    }
  });

  it('takes a day that has only 120 session starts left down to the last hundred, and no further', () => {
    // Whoever took the other 880: what is left is spent five minutes apart, and the hundredth from
    // the end is the last before the limit has reset.
    const rows: [string, Played, { lives: 'until its Identify has gone out' } | undefined][] = [
      [
        'a daemon that dies the moment its Identify has gone out',
        WORKS,
        { lives: 'until its Identify has gone out' },
      ],
      ['every Identify is answered by Invalid Session', { ...WORKS, identify: 'Invalid Session' }, undefined],
      [
        'every connection drops when the Identify has gone out',
        { ...WORKS, identify: 'the connection drops' },
        undefined,
      ],
    ];
    for (const [name, played, restart] of rows) {
      for (const refill of ['window', 'sliding'] as const) {
        const { lowest } = twoDays(played, restart, refill, 880);
        assert.equal(lowest, SESSION_START_FLOOR - 1, `${name}, the limit refilled by ${refill}`);
      }
    }
  });

  it('a client that works takes one session start in two days', () => {
    assert.deepEqual(twoDays(WORKS), { lowest: 999, identifies: 1 });
  });
});

// ----------------------------------------------------------------------------- the shell

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields: Record<string, unknown> };

/** A logger that keeps every line. */
function recordingLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const keep =
    (level: LogLine['level']) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      lines.push({ level, message, fields });
    };
  return { lines, info: keep('info'), warn: keep('warn'), error: keep('error') };
}

/** A socket the test plays: it keeps what the client did to it, and the test makes it report. */
type PlayedSocket = {
  address: string;
  events: SocketEvents;
  sent: string[];
  closedWith: number[];
  ended: boolean;
  /** Set to make `send` throw, as a socket does that is not open yet. */
  refusesToSend: boolean;
  /** Set to make `close` and `end` throw after they were noted, as a socket of somebody else might. */
  throwsWhenTold: boolean;
};

/** One call of the function for GET /gateway/bot, for the test to settle. */
type Asked = { signal: AbortSignal; answer(value: unknown): void; fail(error: unknown): void };

type Frame = { op: number; d: unknown };

type Rig = {
  gateway: DiscordGateway;
  clock: ManualClock;
  sockets: PlayedSocket[];
  asks: Asked[];
  log: Logger & { lines: LogLine[] };
  dispatches: GatewayDispatch[];
  said: GatewayConnection[];
  /** How often the client has read the token. */
  tokenReads(): number;
  /** The socket that was opened last. */
  socket(): PlayedSocket;
  /** The question asked last is answered: the first address and a limit nobody has touched, or `value`. */
  answer(value?: unknown): Promise<void>;
  /** A payload arrives on the socket that was opened last. */
  receive(payload: unknown): void;
  hello(): void;
  ready(): void;
  /** From nothing to a running session; resolves with what `start()` resolved with. */
  connect(): Promise<unknown>;
  /** Stop the client; a socket it closes for that reports its close at once. */
  stop(): Promise<void>;
  /** Every frame the client sent, on whichever socket, in order. */
  frames(): Frame[];
};

const GOOD_ANSWER = { ok: true, url: FIRST, sessionStartLimit: { remaining: 1000, resetAfterMs: DAY_MS } };

/** The client on a clock and a socket of the test. */
function shell(options: Partial<DiscordGatewayOptions> = {}): Rig {
  const clock = new ManualClock();
  const sockets: PlayedSocket[] = [];
  const asks: Asked[] = [];
  const log = recordingLogger();
  const dispatches: GatewayDispatch[] = [];
  const said: GatewayConnection[] = [];
  const order: Frame[] = [];
  let tokenReads = 0;
  const gateway = createDiscordGateway({
    token: () => {
      tokenReads += 1;
      return TOKEN;
    },
    intents: INTENTS,
    getGatewayBot: (signal) =>
      new Promise<GatewayBotAnswer>((resolve, reject) => {
        asks.push({ signal, answer: (value) => resolve(value as GatewayBotAnswer), fail: reject });
      }),
    onDispatch: (dispatch) => {
      dispatches.push(dispatch);
    },
    onConnection: (connection) => {
      said.push(connection);
    },
    logger: log,
    socket: (address, events) => {
      const played: PlayedSocket = {
        address,
        events,
        sent: [],
        closedWith: [],
        ended: false,
        refusesToSend: false,
        throwsWhenTold: false,
      };
      sockets.push(played);
      return {
        send(text) {
          if (played.refusesToSend) throw new Error(`not open, and holding ${text}`);
          played.sent.push(text);
          order.push(JSON.parse(text) as Frame);
        },
        close(code) {
          played.closedWith.push(code);
          if (played.throwsWhenTold) throw new Error('already over');
        },
        end() {
          played.ended = true;
          if (played.throwsWhenTold) throw new Error('already over');
        },
      };
    },
    clock,
    random: () => 0.5,
    ...options,
  });
  const socket = (): PlayedSocket => {
    const last = sockets.at(-1);
    assert.ok(last !== undefined, 'no socket was opened');
    return last;
  };
  const receive = (payload: unknown): void => socket().events.onText(JSON.stringify(payload));
  const rig: Rig = {
    gateway,
    clock,
    sockets,
    asks,
    log,
    dispatches,
    said,
    tokenReads: () => tokenReads,
    socket,
    async answer(value = GOOD_ANSWER) {
      const asked = asks.at(-1);
      assert.ok(asked !== undefined, 'nothing was asked');
      asked.answer(value);
      await settle();
    },
    receive,
    hello: () => receive({ t: null, s: null, op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }),
    ready: () =>
      receive({
        t: 'READY',
        s: 1,
        op: OP.DISPATCH,
        d: {
          v: 10,
          user: { id: IDS.bot },
          guilds: [],
          session_id: 'session-one',
          resume_gateway_url: NAMED,
          application: { id: IDS.application, flags: 0 },
        },
      }),
    async connect() {
      const starting = outcome(gateway.start());
      await settle();
      await rig.answer();
      rig.hello();
      rig.ready();
      const { value, error } = await starting();
      if (error !== undefined) throw error;
      return value;
    },
    async stop() {
      const stopping = outcome(gateway.stop());
      for (const played of sockets) {
        if (played.closedWith.length > 0 && !played.ended) played.events.onClose(1000);
      }
      await stopping();
    },
    frames: () => order,
  };
  return rig;
}

type Outcome = { value?: unknown; error?: unknown };

/**
 * Watches a promise. Calling what this returns says what became of the promise: its value, or what
 * it rejected with. It never hangs: when everything that was set in motion has run and the promise
 * is still pending, the test fails and says so.
 */
function outcome(promise: Promise<unknown>): () => Promise<Outcome> {
  let result: Outcome | undefined;
  promise.then(
    (value) => {
      result = { value };
    },
    (error: unknown) => {
      result = { error };
    },
  );
  return async () => {
    await settle();
    assert.ok(result !== undefined, 'a promise that should have settled by now is still pending');
    return result;
  };
}

/** Whether a text holds the token of these tests, or one of its parts. */
function holdsToken(text: string): boolean {
  return [TOKEN, ...BOT_TOKEN_PARTS].some((part) => text.includes(part));
}

/** Everything an error says: its name, its message, its stack and its cause, as one text. */
function everythingOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [
    error.name,
    error.message,
    error.stack ?? '',
    JSON.stringify(error),
    everythingOf(error.cause ?? ''),
  ].join('\n');
}

describe('Discord gateway client: connecting', SUITE, () => {
  it('opens nothing, asks nothing and reads no token until it is started', async () => {
    const rig = shell();
    await settle();

    assert.equal(rig.asks.length, 0);
    assert.equal(rig.sockets.length, 0);
    assert.equal(rig.tokenReads(), 0);
    assert.equal(rig.clock.pending(), 0);
  });

  it('asks, opens the address it was handed, identifies with the token and resolves with who the bot is', async () => {
    const rig = shell();

    const identity = await rig.connect();

    assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
    assert.equal(rig.asks.length, 1);
    assert.deepEqual(
      rig.sockets.map((socket) => socket.address),
      [FIRST_OPENED],
    );
    assert.deepEqual(rig.frames(), [
      {
        op: 2,
        d: {
          token: TOKEN,
          intents: INTENTS,
          properties: { os: process.platform, browser: 'slack-agent-bridge', device: 'slack-agent-bridge' },
        },
      },
    ]);
    assert.deepEqual(rig.said, [{ state: 'connected', resumed: false }]);
    assert.deepEqual(
      rig.dispatches.map((dispatch) => dispatch.t),
      ['READY'],
    );
  });

  it('names the library it was told to in the Identify', async () => {
    const rig = shell({ library: 'bridge.test_1-x' });

    await rig.connect();

    const identify = rig.frames()[0]?.d as { properties: unknown };
    assert.deepEqual(identify.properties, {
      os: process.platform,
      browser: 'bridge.test_1-x',
      device: 'bridge.test_1-x',
    });
  });

  it('sends every socket to a gateway address of its own, and asks all the same', async () => {
    const rig = shell({ gatewayUrl: 'ws://127.0.0.1:4567/own' });

    await rig.connect();
    rig.clock.advance(60_000);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    rig.receive({ op: OP.RECONNECT, d: null });

    assert.equal(rig.asks.length, 1);
    assert.deepEqual(
      rig.sockets.map((socket) => socket.address),
      ['ws://127.0.0.1:4567/own?v=10&encoding=json', 'ws://127.0.0.1:4567/own?v=10&encoding=json'],
    );
  });

  it('uses the times it was given in place of its own', async () => {
    const rig = shell({ timing: { helloTimeoutMs: 50, reconnectMinMs: 10, reconnectMaxMs: 20 } });
    void outcome(rig.gateway.start());
    await settle();
    await rig.answer();

    rig.clock.advance(49);
    const early = rig.socket().ended;
    rig.clock.advance(1);
    rig.clock.advance(14);
    const beforeTheWaitIsOver = rig.asks.length;
    rig.clock.advance(1);

    assert.equal(early, false);
    assert.equal(rig.socket().ended, true);
    assert.deepEqual([beforeTheWaitIsOver, rig.asks.length], [1, 2]);
    await rig.stop();
  });

  it('takes no random part that is no number of at least 0 and below 1: the waits are their shortest, never nothing', async () => {
    for (const drawn of [Number.NaN, -1, 1, 2, Number.POSITIVE_INFINITY, '0.5' as unknown as number]) {
      const rig = shell({ random: () => drawn });
      void outcome(rig.gateway.start());
      await settle();

      await rig.answer({ ok: false, code: 'unavailable' });
      rig.clock.advance(999);
      const early = rig.asks.length;
      rig.clock.advance(1);
      await rig.answer();
      rig.hello();

      assert.deepEqual([early, rig.asks.length], [1, 2], `a random part of ${String(drawn)}`);
      // The first heartbeat goes out after none of the interval, as it does for a random part of 0.
      rig.clock.advance(0);
      assert.deepEqual(
        rig.frames().map((frame) => frame.op),
        [OP.IDENTIFY, OP.HEARTBEAT],
        `a random part of ${String(drawn)}`,
      );
      await rig.stop();
    }
  });

  it('refuses options it cannot work with, before anything is opened', () => {
    const base: DiscordGatewayOptions = {
      token: () => TOKEN,
      intents: INTENTS,
      getGatewayBot: async () => ({ ok: false, code: 'unavailable' }),
      onDispatch: () => {},
      logger: recordingLogger(),
    };
    const refused: [Partial<DiscordGatewayOptions>, RegExp][] = [
      [{ intents: -1 }, /intents/],
      [{ intents: 1.5 }, /intents/],
      [{ intents: Number.NaN }, /intents/],
      [{ intents: 2 ** 60 }, /intents/],
      [{ intents: '513' as unknown as number }, /intents/],
      [{ gatewayUrl: 'ws://gateway.example.com' }, /gatewayUrl must be a URL that uses wss/],
      [{ gatewayUrl: 'https://gateway.example.com' }, /gatewayUrl/],
      [{ gatewayUrl: 'http://127.0.0.1:1' }, /gatewayUrl/],
      [{ gatewayUrl: 'nowhere' }, /gatewayUrl/],
      [{ gatewayUrl: '' }, /gatewayUrl/],
      [{ library: '' }, /library/],
      [{ library: 'two words' }, /library/],
      [{ library: 'x'.repeat(65) }, /library/],
      [{ library: 7 as unknown as string }, /library/],
      [{ timing: { helloTimeoutMs: -1 } }, /timing\.helloTimeoutMs/],
      [{ timing: { closeTimeoutMs: Number.NaN } }, /timing\.closeTimeoutMs/],
      [{ timing: { askTimeoutMs: Number.POSITIVE_INFINITY } }, /timing\.askTimeoutMs/],
      [{ timing: { stableAfterMs: '5' as unknown as number } }, /timing\.stableAfterMs/],
      [{ timing: { reconnectMinMs: 0 } }, /timing\.reconnectMinMs/],
      [{ timing: { reconnectMinMs: 20_000 } }, /timing\.reconnectMinMs/],
      [{ timing: { invalidSessionWaitMs: { min: 5, max: 1 } } }, /timing\.invalidSessionWaitMs/],
      [{ timing: { invalidSessionWaitMs: { min: -1, max: 1 } } }, /timing\.invalidSessionWaitMs\.min/],
      [
        { timing: { invalidSessionWaitMs: 5 as unknown as { min: number; max: number } } },
        /invalidSessionWaitMs/,
      ],
    ];
    for (const [options, message] of refused) {
      assert.throws(() => createDiscordGateway({ ...base, ...options }), message, JSON.stringify(options));
    }
    assert.doesNotThrow(() =>
      createDiscordGateway({ ...base, intents: 0, gatewayUrl: 'wss://gateway.example.com' }),
    );
    assert.doesNotThrow(() =>
      createDiscordGateway({ ...base, timing: { helloTimeoutMs: 0, reconnectMinMs: 1 } }),
    );
    // Two bounds may be one number: a wait that is always the same.
    assert.doesNotThrow(() =>
      createDiscordGateway({
        ...base,
        timing: {
          reconnectMinMs: 1000,
          reconnectMaxMs: 1000,
          invalidSessionWaitMs: { min: 2000, max: 2000 },
        },
      }),
    );
  });
});

describe('Discord gateway client: the token', SUITE, () => {
  it('reads the token when it writes the Identify and the Resume, and at no other time', async () => {
    const rig = shell();
    const reads: number[] = [];

    const starting = outcome(rig.gateway.start());
    await settle();
    reads.push(rig.tokenReads());
    await rig.answer();
    reads.push(rig.tokenReads());
    rig.socket().events.onOpen?.();
    reads.push(rig.tokenReads());
    rig.hello();
    reads.push(rig.tokenReads());
    rig.ready();
    await starting();
    rig.clock.advance(22_500);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    rig.receive({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} });
    rig.clock.advance(40_000);
    reads.push(rig.tokenReads());
    rig.receive({ op: OP.RECONNECT, d: null });
    reads.push(rig.tokenReads());
    rig.hello();
    reads.push(rig.tokenReads());
    rig.receive({ t: 'RESUMED', s: 3, op: 0, d: {} });
    await rig.stop();
    reads.push(rig.tokenReads());

    assert.deepEqual(reads, [0, 0, 0, 1, 1, 1, 2, 2]);
  });

  it('puts the token first into the data of the Identify and of the Resume, and into nothing else', async () => {
    const rig = shell();
    await rig.connect();
    rig.clock.advance(22_500);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    rig.clock.advance(40_000);
    rig.receive({ op: OP.RECONNECT, d: null });
    rig.hello();
    rig.receive({ op: OP.HEARTBEAT, d: null });

    const frames = rig.frames();
    assert.deepEqual(
      frames.map((frame) => frame.op),
      [2, 1, 6, 1],
    );
    for (const frame of frames) {
      const text = JSON.stringify(frame);
      const carries = frame.op === OP.IDENTIFY || frame.op === OP.RESUME;
      assert.equal(holdsToken(text), carries, `a frame of op ${frame.op}`);
      if (carries) assert.equal(Object.keys(frame.d as object)[0], 'token');
    }
    assert.deepEqual(frames[2], { op: 6, d: { token: TOKEN, session_id: 'session-one', seq: 1 } });
  });

  it('ends for good, having sent nothing, when there is no token to read or it does not fit a payload', async () => {
    const tokens: (() => string)[] = [
      () => {
        throw new Error(`the secret store failed and said ${TOKEN}`);
      },
      () => '',
      () => undefined as unknown as string,
      () => 12345 as unknown as string,
      () => `${TOKEN}${'x'.repeat(4096)}`,
    ];
    for (const token of tokens) {
      const rig = shell({ token });
      const starting = outcome(rig.gateway.start());
      await settle();
      await rig.answer();

      rig.hello();
      const { error } = await starting();
      rig.clock.advance(DAY_MS);

      assert.ok(error instanceof GatewayEndedError);
      assert.equal(error.reason, 'no_token');
      assert.equal(error.closeCode, undefined);
      assert.equal(error.message, 'the bot token could not be put into a gateway payload');
      assert.deepEqual(rig.socket().sent, []);
      assert.equal(rig.socket().ended, true);
      assert.deepEqual(rig.said, [{ state: 'ended', reason: 'no_token' }]);
      assert.equal(rig.asks.length, 1, 'the client tried again');
      assert.equal(rig.clock.pending(), 0);
      assert.equal(holdsToken(JSON.stringify(rig.log.lines) + everythingOf(error)), false);
    }
  });

  it('takes a token of the largest size that still fits a payload', async () => {
    const identify = {
      op: 2,
      d: {
        token: '',
        intents: INTENTS,
        properties: { os: process.platform, browser: 'slack-agent-bridge', device: 'slack-agent-bridge' },
      },
    };
    const room = 4096 - Buffer.byteLength(JSON.stringify(identify));
    const fits = shell({ token: () => 'x'.repeat(room) });
    const tooLong = shell({ token: () => 'x'.repeat(room + 1) });

    for (const rig of [fits, tooLong]) {
      void outcome(rig.gateway.start());
      await settle();
      await rig.answer();
      rig.hello();
    }

    assert.equal(fits.socket().sent.length, 1);
    assert.equal(Buffer.byteLength(fits.socket().sent[0] ?? ''), 4096);
    assert.deepEqual(tooLong.socket().sent, []);
    await fits.stop();
  });

  it('keeps the token out of every log line, every error and everything it says, whatever goes wrong', async () => {
    const rig = shell({
      onDispatch: (dispatch) => {
        if (dispatch.t === 'MESSAGE_CREATE') throw new Error(`cannot convert a message, token ${TOKEN}`);
        if (dispatch.t === 'MESSAGE_UPDATE') return Promise.reject(new Error(`rejected with ${TOKEN}`));
        return undefined;
      },
      onConnection: (connection) => {
        if (connection.state === 'reconnecting') throw new Error(`the listener fell over ${TOKEN}`);
      },
    });
    const errors: unknown[] = [];

    const starting = outcome(rig.gateway.start());
    await settle();
    rig.asks.at(-1)?.fail(new Error(`fetch failed for a request with ${TOKEN}`));
    await settle();
    rig.clock.advance(1500);
    await rig.answer();
    rig.socket().refusesToSend = true;
    rig.hello();
    rig.socket().events.onError?.('ECONNRESET');
    rig.socket().events.onClose(1006);
    rig.clock.advance(15_000);
    await settle();
    await rig.answer();
    rig.hello();
    rig.ready();
    errors.push((await starting()).error);
    rig.receive({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} });
    rig.receive({ t: 'MESSAGE_UPDATE', s: 3, op: 0, d: {} });
    await settle();
    rig.clock.advance(22_500);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    rig.clock.advance(40_000);
    rig.receive({ op: OP.RECONNECT, d: null });
    rig.hello();
    rig.receive({ t: 'RESUMED', s: 4, op: 0, d: {} });
    rig.socket().events.onClose(4004);
    errors.push((await outcome(rig.gateway.start())()).error);
    await rig.stop();

    const lines = JSON.stringify(rig.log.lines);
    assert.equal(holdsToken(lines), false, 'a log line holds the token or a part of it');
    assert.equal(holdsToken(JSON.stringify(rig.said)), false);
    for (const error of errors) assert.equal(holdsToken(everythingOf(error)), false);
    // The test is worth something only if the paths that could have leaked were walked.
    for (const message of [
      /the function for GET \/gateway\/bot failed/,
      /a payload could not be sent/,
      /socket error/,
      /a dispatch was not processed/,
      /connection callback failed/,
      /ended for good/,
    ]) {
      assert.ok(
        rig.log.lines.some((line) => message.test(line.message)),
        `nothing was logged that matches ${message}`,
      );
    }
    assert.equal(rig.log.lines.filter((line) => /a dispatch was not processed/.test(line.message)).length, 2);
    assert.equal(rig.tokenReads(), 3);
  });
});

describe('Discord gateway client: the function for GET /gateway/bot', SUITE, () => {
  it('calls it once for each attempt and never while a socket is open', async () => {
    const rig = shell();
    void outcome(rig.gateway.start());
    await settle();
    const counts = [rig.asks.length];

    await rig.answer({ ok: false, code: 'unavailable' });
    counts.push(rig.asks.length);
    rig.clock.advance(1500);
    counts.push(rig.asks.length);
    await rig.answer();
    rig.clock.advance(19_999);
    counts.push(rig.asks.length);

    assert.deepEqual(counts, [1, 1, 2, 2]);
    await rig.stop();
  });

  it('takes a rejection, a throw and an answer in no shape for no answer: it waits and asks again', async () => {
    const unusable: ((asked: Asked) => void)[] = [
      (asked) => asked.fail(new Error('network')),
      (asked) => asked.fail('text'),
      (asked) => asked.fail(undefined),
      ...[
        undefined,
        null,
        7,
        'answer',
        [],
        {},
        { ok: 'yes' },
        { ok: true },
        { ok: true, url: 7, sessionStartLimit: {} },
      ].map((value) => (asked: Asked) => asked.answer(value)),
      (asked) => asked.answer({ ok: true, url: FIRST, sessionStartLimit: null }),
      (asked) =>
        asked.answer({ ok: 'yes', url: FIRST, sessionStartLimit: { remaining: 1000, resetAfterMs: 5 } }),
      (asked) =>
        asked.answer({ ok: true, url: [FIRST], sessionStartLimit: { remaining: 1000, resetAfterMs: 5 } }),
      (asked) => asked.answer({ ok: false }),
      (asked) => asked.answer({ ok: false, code: `nonsense ${TOKEN}` }),
      (asked) => asked.answer({ ok: false, code: 401 }),
    ];
    for (const [index, settleIt] of unusable.entries()) {
      const rig = shell();
      void outcome(rig.gateway.start());
      await settle();

      const asked = rig.asks[0];
      assert.ok(asked !== undefined);
      settleIt(asked);
      await settle();
      rig.clock.advance(1499);
      const early = rig.asks.length;
      rig.clock.advance(1);

      assert.equal(early, 1, `case ${index}: asked again before the wait was over`);
      assert.equal(rig.asks.length, 2, `case ${index}: not asked again`);
      assert.equal(rig.sockets.length, 0, `case ${index}: a socket was opened`);
      assert.equal(holdsToken(JSON.stringify(rig.log.lines)), false, `case ${index}`);
      assert.deepEqual(
        rig.log.lines.filter((line) =>
          /^discord gateway: GET \/gateway\/bot (failed|named)/.test(line.message),
        ),
        [
          {
            level: 'warn',
            message: 'discord gateway: GET /gateway/bot failed',
            fields: { code: 'unavailable' },
          },
        ],
        `case ${index}`,
      );
      await rig.stop();
    }
  });

  it('hands an answer on whose limit is no number, for the rules to refuse', async () => {
    for (const sessionStartLimit of [{ remaining: '1000', resetAfterMs: 5 }, { remaining: 1000 }]) {
      const rig = shell();
      void outcome(rig.gateway.start());
      await settle();

      await rig.answer({ ok: true, url: FIRST, sessionStartLimit });
      rig.clock.advance(1499);
      const early = rig.asks.length;
      rig.clock.advance(1);

      assert.deepEqual([early, rig.asks.length, rig.sockets.length], [1, 2, 0]);
      assert.deepEqual(
        rig.log.lines.map((line) => line.message),
        ['discord gateway: GET /gateway/bot named no session start limit'],
      );
      await rig.stop();
    }
  });

  it('takes a function that throws at once like one that rejects', async () => {
    let calls = 0;
    const rig = shell({
      getGatewayBot: () => {
        calls += 1;
        // A client that asked again without a wait would never let this test go on: after a
        // hundred calls the function answers no more, and the count below says what happened.
        if (calls > 100) return new Promise<GatewayBotAnswer>(() => {});
        throw new TypeError(`not a function, and ${TOKEN}`);
      },
    });
    void outcome(rig.gateway.start());
    await settle();
    const beforeTheWait = calls;
    rig.clock.advance(1500);
    await settle();

    assert.equal(beforeTheWait, 1, 'the client asked again without a wait');
    assert.equal(calls, 2);
    assert.deepEqual(
      rig.log.lines
        .filter((line) => /the function for GET \/gateway\/bot failed/.test(line.message))
        .map((line) => line.fields),
      [{ error: 'TypeError' }, { error: 'TypeError' }],
    );
    await rig.stop();
  });

  it('reads the code and the wait of a failure, and the wait only when it is a number', async () => {
    const rows: [unknown, number][] = [
      [{ ok: false, code: 'rate_limited', retryAfterMs: 20_000 }, 20_000],
      [{ ok: false, code: 'rate_limited', retryAfterMs: '20000' }, 1500],
      [{ ok: false, code: 'rate_limited' }, 1500],
      [{ ok: false, code: 'rejected', retryAfterMs: 20_000 }, 1500],
    ];
    for (const [answer, wait] of rows) {
      const rig = shell();
      void outcome(rig.gateway.start());
      await settle();

      await rig.answer(answer);
      rig.clock.advance(wait - 1);
      const early = rig.asks.length;
      rig.clock.advance(1);

      assert.deepEqual([early, rig.asks.length], [1, 2], JSON.stringify(answer));
      await rig.stop();
    }
  });

  it('ends for good on unauthorized, and rejects the start with the reason', async () => {
    const rig = shell();
    const starting = outcome(rig.gateway.start());
    await settle();

    await rig.answer({ ok: false, code: 'unauthorized' });
    const { error } = await starting();
    rig.clock.advance(DAY_MS);

    assert.ok(error instanceof GatewayEndedError);
    assert.equal(error.name, 'GatewayEndedError');
    assert.equal(error.reason, 'token_refused');
    assert.equal(error.closeCode, undefined);
    assert.equal(error.message, 'Discord refused the bot token');
    assert.deepEqual(rig.said, [{ state: 'ended', reason: 'token_refused' }]);
    assert.equal(rig.asks.length, 1);
    assert.equal(rig.sockets.length, 0);
    assert.deepEqual(rig.log.lines, [
      { level: 'error', message: 'discord gateway: ended for good', fields: { reason: 'token_refused' } },
    ]);
  });

  it('tells the function when its answer is no longer wanted, and takes no late answer', async () => {
    const rig = shell();
    void outcome(rig.gateway.start());
    await settle();
    const first = rig.asks[0];
    assert.ok(first !== undefined);
    const beforeTheLimit = first.signal.aborted;

    rig.clock.advance(30_000);
    const afterTheLimit = first.signal.aborted;
    first.answer(GOOD_ANSWER);
    await settle();
    rig.clock.advance(1500);
    const second = rig.asks[1];
    assert.ok(second !== undefined);
    const secondBeforeTheStop = second.signal.aborted;
    await rig.stop();
    second.fail(new DOMException('The operation was aborted', 'AbortError'));
    await settle();

    assert.deepEqual([beforeTheLimit, afterTheLimit, secondBeforeTheStop], [false, true, false]);
    assert.equal(second.signal.aborted, true, 'a stop did not tell the function');
    assert.equal(rig.sockets.length, 0, 'an answer nobody waited for opened a socket');
    assert.equal(rig.asks.length, 2);
    assert.deepEqual(
      rig.log.lines.filter((line) => /the function for GET \/gateway\/bot failed/.test(line.message)),
      [],
      'a function that gave up when it was told to was logged as one that failed',
    );
  });

  it('does not tell the function anything once it has answered', async () => {
    const rig = shell();
    await rig.connect();
    await rig.stop();

    assert.equal(rig.asks[0]?.signal.aborted, false);
  });
});

describe('Discord gateway client: listeners', SUITE, () => {
  it('tells the connection listener that it is retrying when an attempt has come to nothing, once, and that it is connected when one works', async () => {
    const rig = shell();
    const starting = outcome(rig.gateway.start());
    await settle();

    // The function for the gateway address rejects, and then the socket ends before it says Hello.
    rig.asks.at(-1)?.fail(new Error('network'));
    await settle();
    const afterTheQuestion = [...rig.said];
    rig.clock.advance(1500);
    await rig.answer();
    rig.socket().events.onClose(1006);
    rig.clock.advance(15_000);
    await rig.answer();
    const beforeHello = [...rig.said];
    rig.hello();
    rig.ready();
    await starting();

    assert.deepEqual(afterTheQuestion, [{ state: 'retrying' }]);
    assert.deepEqual(beforeHello, [{ state: 'retrying' }]);
    assert.deepEqual(rig.said, [{ state: 'retrying' }, { state: 'connected', resumed: false }]);
    assert.equal(rig.sockets.length, 2);
    await rig.stop();
  });

  it('hands every dispatch on in order, also when the listener throws or its promise rejects', async () => {
    const seen: number[] = [];
    const rig = shell({
      onDispatch: (dispatch) => {
        seen.push(dispatch.s);
        if (dispatch.s === 2) throw new RangeError('thrown');
        if (dispatch.s === 3) return Promise.reject(new SyntaxError('rejected'));
        return dispatch.s === 4 ? Promise.resolve() : undefined;
      },
    });
    await rig.connect();

    for (const s of [2, 3, 4, 5]) rig.receive({ t: 'MESSAGE_CREATE', s, op: 0, d: {} });
    await settle();

    assert.deepEqual(seen, [1, 2, 3, 4, 5]);
    assert.deepEqual(
      rig.log.lines.filter((line) => line.level === 'error'),
      [
        {
          level: 'error',
          message: 'discord gateway: a dispatch was not processed',
          fields: { t: 'MESSAGE_CREATE', error: 'RangeError' },
        },
        {
          level: 'error',
          message: 'discord gateway: a dispatch was not processed',
          fields: { t: 'MESSAGE_CREATE', error: 'SyntaxError' },
        },
      ],
    );
    await rig.stop();
  });

  it('logs what a listener threw by the name of its class, and by nothing it could have made up', async () => {
    class Odd extends Error {
      override name = `an error named ${TOKEN}`;
    }
    class Wordy extends Error {
      override name = 'Secretword';
    }
    const thrown: unknown[] = [
      new Odd('x'),
      new Wordy('x'),
      new DOMException('x', 'AbortError'),
      'a text',
      7,
      undefined,
      null,
      { name: 'TypeError' },
    ];
    const rig = shell({
      onDispatch: (dispatch) => {
        if (dispatch.s > 1) throw thrown[dispatch.s - 2];
      },
    });
    await rig.connect();

    for (const [index] of thrown.entries()) rig.receive({ t: 'X'.repeat(200), s: index + 2, op: 0, d: {} });

    const lines = rig.log.lines.filter((line) => line.level === 'error');
    assert.deepEqual(
      lines.map((line) => line.fields.error),
      ['Error', 'Error', 'AbortError', 'string', 'number', 'undefined', 'object', 'object'],
    );
    assert.ok(lines.every((line) => line.fields.t === 'X'.repeat(64)));
    await rig.stop();
  });

  it('names the event a listener failed at only when the name has the form of one', async () => {
    const rig = shell({
      onDispatch: (dispatch) => {
        if (dispatch.s > 1) throw new Error('listener');
      },
    });
    await rig.connect();

    for (const [index, t] of ['THREAD_CREATE', TOKEN, 'thread_create', ''].entries()) {
      rig.receive({ t, s: index + 2, op: 0, d: {} });
    }

    const lines = rig.log.lines.filter((line) => line.level === 'error');
    assert.deepEqual(
      lines.map((line) => line.fields.t),
      ['THREAD_CREATE', 'other', 'other', 'other'],
    );
    assert.equal(holdsToken(JSON.stringify(rig.log.lines)), false);
    await rig.stop();
  });

  it('goes on when the connection listener throws', async () => {
    const rig = shell({
      onConnection: () => {
        throw new Error('listener');
      },
    });

    const identity = await rig.connect();
    rig.receive({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} });

    assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
    assert.equal(rig.dispatches.length, 2);
    assert.deepEqual(
      rig.log.lines.filter((line) => line.level === 'error'),
      [
        {
          level: 'error',
          message: 'discord gateway: connection callback failed',
          fields: { error: 'Error' },
        },
      ],
    );
    await rig.stop();
  });

  it('works without a connection listener', async () => {
    const rig = shell({ onConnection: undefined });

    const identity = await rig.connect();

    assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
    await rig.stop();
  });

  it('takes a stop that the connection listener makes when the connection is lost: no socket and no timer is left', async () => {
    let stopping: Promise<void> | undefined;
    const rig = shell({
      onConnection: (connection) => {
        if (connection.state === 'reconnecting') stopping = rig.gateway.stop();
      },
    });
    await rig.connect();
    rig.clock.advance(60_000);
    rig.receive({ op: OP.HEARTBEAT_ACK });

    rig.receive({ op: OP.RECONNECT, d: null });
    await outcome(stopping ?? Promise.reject(new Error('nothing was stopped')))();
    rig.clock.advance(DAY_MS);

    assert.ok(stopping !== undefined, 'the loss of the connection was not said');
    assert.equal(rig.sockets.length, 2);
    assert.ok(
      rig.sockets.every((socket) => socket.ended),
      'a socket was opened after the stop and left open',
    );
    assert.equal(rig.clock.pending(), 0, 'a timer was set after the stop');
    assert.deepEqual(rig.sockets[1]?.sent, []);
  });

  it('takes a stop that a listener makes in its turn: nothing more is handed on', async () => {
    let stopping: Promise<void> | undefined;
    const rig = shell({
      onDispatch: (dispatch) => {
        rig.dispatches.push(dispatch);
        if (dispatch.s === 2) stopping = rig.gateway.stop();
      },
    });
    await rig.connect();

    rig.receive({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} });
    rig.receive({ t: 'MESSAGE_CREATE', s: 3, op: 0, d: {} });
    rig.socket().events.onClose(1000);
    await outcome(stopping ?? Promise.reject(new Error('nothing was stopped')))();

    assert.deepEqual(
      rig.dispatches.map((dispatch) => dispatch.s),
      [1, 2],
    );
    assert.deepEqual(rig.socket().closedWith, [1000]);
  });
});

describe('Discord gateway client: sockets', SUITE, () => {
  it('counts a socket that cannot even be opened as one that closed, and tries again', async () => {
    let opens = 0;
    const rig = shell({
      socket: (address) => {
        opens += 1;
        if (opens === 1) throw new SyntaxError(`no address: ${address}`);
        return { send() {}, close() {}, end() {} };
      },
    });
    void outcome(rig.gateway.start());
    await settle();

    await rig.answer();
    rig.clock.advance(1500);
    await settle();
    await rig.answer();

    assert.equal(opens, 2);
    assert.deepEqual(
      rig.log.lines.filter((line) => /could not be opened/.test(line.message)).map((line) => line.fields),
      [{ error: 'SyntaxError' }],
    );
    await rig.stop();
  });

  it('goes on when a payload cannot be sent: the acknowledgement that does not come ends the attempt', async () => {
    const rig = shell();
    void outcome(rig.gateway.start());
    await settle();
    await rig.answer();
    rig.socket().refusesToSend = true;

    rig.hello();
    rig.clock.advance(22_500 + INTERVAL - 1);
    const early = rig.socket().ended;
    rig.clock.advance(1);

    assert.deepEqual(
      rig.log.lines.filter((line) => /could not be sent/.test(line.message)).map((line) => line.fields),
      [
        { op: 2, error: 'Error' },
        { op: 1, error: 'Error' },
      ],
    );
    assert.deepEqual([early, rig.socket().ended], [false, true]);
    await rig.stop();
  });

  it('logs what a socket says went wrong by its word, cut short, and only while the socket is its own', async () => {
    const rig = shell();
    void outcome(rig.gateway.start());
    await settle();
    await rig.answer();
    const socket = rig.socket();

    socket.events.onError?.('ECONNREFUSED');
    socket.events.onError?.('W'.repeat(100));
    socket.events.onClose(1006);
    socket.events.onError?.('ETIMEDOUT');
    socket.events.onClose(1006);
    socket.events.onText(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }));

    assert.deepEqual(
      rig.log.lines.filter((line) => /socket error/.test(line.message)).map((line) => line.fields),
      [{ what: 'ECONNREFUSED' }, { what: 'W'.repeat(64) }],
    );
    assert.deepEqual(socket.sent, [], 'a socket that is over was written to');
    await rig.stop();
  });

  it('tells the rules that a socket opened: the line about a missing Hello says so', async () => {
    const lines: unknown[] = [];
    for (const opens of [true, false]) {
      const rig = shell();
      void outcome(rig.gateway.start());
      await settle();
      await rig.answer();

      if (opens) rig.socket().events.onOpen?.();
      rig.clock.advance(20_000);

      lines.push(rig.log.lines.find((line) => /did not say Hello/.test(line.message))?.fields);
      assert.equal(rig.socket().ended, true);
      await rig.stop();
    }
    assert.deepEqual(lines, [{ opened: true }, { opened: false }]);
  });

  it('says nothing about what a socket reports once the client has ended it, also while it has no other', async () => {
    const rig = shell();
    void outcome(rig.gateway.start());
    await settle();
    await rig.answer();
    const socket = rig.socket();
    rig.clock.advance(20_000);
    const logged = rig.log.lines.length;

    socket.events.onError?.('ECONNRESET');
    socket.events.onText(JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: INTERVAL } }));
    socket.events.onClose(1006);

    assert.equal(socket.ended, true);
    assert.deepEqual(rig.log.lines.slice(logged), []);
    assert.deepEqual(socket.sent, []);
    assert.equal(rig.asks.length, 1, 'the close of a socket that was ended counted as another failure');
    await rig.stop();
  });

  it('takes nothing from a socket it ended, whatever that socket still reports, and keeps the one it has', async () => {
    const rig = shell();
    await rig.connect();
    rig.clock.advance(60_000);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    const first = rig.socket();
    rig.receive({ op: OP.RECONNECT, d: null });
    const second = rig.socket();
    const sentOnTheFirst = first.sent.length;

    // A socket of somebody else that goes on reporting after it was ended.
    first.events.onError?.('ECONNRESET');
    first.events.onText(JSON.stringify({ op: OP.HEARTBEAT, d: null }));
    first.events.onClose(4004);
    rig.hello();
    rig.receive({ t: 'RESUMED', s: 2, op: 0, d: {} });

    assert.equal(first.ended, true);
    assert.equal(first.sent.length, sentOnTheFirst, 'a socket that was ended was written to');
    assert.deepEqual(
      second.sent.map((frame) => (JSON.parse(frame) as { op: number }).op),
      [OP.RESUME],
      'the socket the client has was lost when an older one reported its close',
    );
    assert.deepEqual(rig.said.at(-1), { state: 'connected', resumed: true });
    assert.deepEqual(
      rig.log.lines.filter((line) => /socket error/.test(line.message)),
      [],
    );
    await rig.stop();
  });

  it('does not end a socket that reported its close, and writes nothing to it', async () => {
    const rig = shell();
    await rig.connect();
    const socket = rig.socket();
    const sent = socket.sent.length;

    socket.events.onClose(1006);
    socket.events.onText(JSON.stringify({ op: OP.HEARTBEAT, d: null }));
    await rig.stop();

    assert.equal(socket.ended, false, 'a socket that had closed was ended');
    assert.deepEqual(socket.closedWith, []);
    assert.equal(socket.sent.length, sent);
  });

  it('writes nothing to a socket that reported its close while a listener had its turn', async () => {
    // What arrives while a listener runs waits its turn: here a Heartbeat of the gateway, and
    // behind it the close of the socket it came on.
    const rig = shell({
      onDispatch: (dispatch) => {
        if (dispatch.s !== 2) return;
        rig.socket().events.onText(JSON.stringify({ op: OP.HEARTBEAT, d: null }));
        rig.socket().events.onClose(1006);
      },
    });
    await rig.connect();
    const first = rig.socket();
    const sent = first.sent.length;

    rig.receive({ t: 'MESSAGE_CREATE', s: 2, op: 0, d: {} });
    rig.clock.advance(1500);

    assert.equal(first.sent.length, sent, 'a socket that had closed was written to');
    assert.equal(first.ended, false);
    assert.equal(rig.sockets.length, 2, 'the session was not resumed');
    assert.equal(rig.tokenReads(), 1);
    assert.deepEqual(
      rig.log.lines.filter((line) => /could not be sent/.test(line.message)),
      [],
      'the client tried to write to a socket it no longer has',
    );
    await rig.stop();
  });

  it('a hundred reconnects in a row leave one socket and the timers of one connection, and a stop leaves nothing', async () => {
    const rig = shell();
    await rig.connect();
    /** The sockets whose close the test reported: the client has nothing to end there. */
    const closed = new Set<PlayedSocket>();
    const open = (): PlayedSocket[] => rig.sockets.filter((socket) => !socket.ended && !closed.has(socket));

    for (let round = 0; round < 100; round += 1) {
      // In turns: the gateway asks for a reconnect, the connection is lost, a heartbeat goes unanswered.
      if (round % 3 === 0) rig.receive({ op: OP.RECONNECT, d: null });
      if (round % 3 === 1) {
        closed.add(rig.socket());
        rig.socket().events.onClose(1006);
      }
      if (round % 3 === 2) rig.clock.advance(22_500 + INTERVAL);
      // The wait before the next attempt, when there is one, is over well before Hello is due.
      rig.clock.advance(15_000);
      assert.equal(rig.sockets.length, round + 2, `round ${round}: no new socket`);
      assert.deepEqual(open(), [rig.socket()], `round ${round}: more than the one socket is open`);
      rig.hello();
      rig.receive({ t: 'RESUMED', s: round + 2, op: 0, d: {} });
      assert.ok(rig.clock.pending() <= 2, `round ${round}: ${rig.clock.pending()} timers run`);
    }
    const running = rig.clock.pending();
    await rig.stop();

    assert.equal(running, 1, 'a session that runs has more than its heartbeat as a timer');
    assert.equal(rig.clock.pending(), 0);
    assert.deepEqual(open(), [rig.socket()]);
    assert.deepEqual(rig.socket().closedWith, [1000]);
    assert.equal(rig.asks.length, 1, 'a resume asked for the session starts');
    assert.equal(rig.tokenReads(), 101);
    assert.deepEqual(rig.said.at(-1), { state: 'connected', resumed: true });
  });

  it('goes on when a socket throws at being closed or ended', async () => {
    const rig = shell();
    await rig.connect();
    rig.clock.advance(60_000);
    rig.receive({ op: OP.HEARTBEAT_ACK });
    const first = rig.socket();
    first.throwsWhenTold = true;

    rig.receive({ op: OP.RECONNECT, d: null });
    const second = rig.socket();
    second.throwsWhenTold = true;
    rig.hello();
    rig.receive({ t: 'RESUMED', s: 2, op: 0, d: {} });
    const stopping = outcome(rig.gateway.stop());
    rig.clock.advance(5000);
    await stopping();

    assert.notEqual(first, second, 'no new socket followed the one that threw');
    assert.equal(first.ended, true);
    assert.deepEqual(second.closedWith, [1000]);
    assert.equal(second.ended, true);
    assert.equal(rig.clock.pending(), 0);
  });
});

describe('Discord gateway socket: the word for an error', SUITE, () => {
  /** An error as the system and the package make them: a message, and sometimes a code. */
  function failure(message: string, code?: unknown): Error {
    return code === undefined ? new Error(message) : Object.assign(new Error(message), { code });
  }

  it('is the code of the error when it has one of the usual shape', () => {
    for (const code of [
      'ECONNREFUSED',
      'ECONNRESET',
      'ENOTFOUND',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'WS_ERR_INVALID_OPCODE',
      'CERT_HAS_EXPIRED',
      'E2BIG',
    ]) {
      assert.equal(describeSocketError(failure(`connect ${code} 192.0.2.1:443`, code)), code);
    }
  });

  it('is the status when an attempt to open was refused with one', () => {
    assert.equal(describeSocketError(failure('Unexpected server response: 503')), 'HTTP 503');
    assert.equal(describeSocketError(failure('Unexpected server response: 302')), 'HTTP 302');
  });

  it('is one word for everything else, whatever the error says', () => {
    const others: Error[] = [
      failure('socket hang up'),
      failure(`sent ${TOKEN} and failed`),
      failure(`Unexpected server response: 503 ${TOKEN}`),
      failure(`answered ${TOKEN}: Unexpected server response: 503`),
      failure('Unexpected server response: 5033'),
      failure('with a code that is no code', `E ${TOKEN}`),
      failure('with a code in small letters', 'econnreset'),
      failure('with a code that is a number', 404),
      failure('with a code that is a list', ['ECONNRESET']),
      failure('with a code that is too short', 'E'),
      failure('with a code that is too long', `E${'X'.repeat(64)}`),
      failure('with a code that begins with a digit', '2BIG'),
      failure('with a code and a line break', 'ECONNRESET\nECONNRESET'),
      new TypeError(TOKEN),
    ];
    for (const error of others) assert.equal(describeSocketError(error), 'error', error.message.slice(0, 40));
  });
});

describe('Discord gateway client: start and stop', SUITE, () => {
  it('can be started once, whatever became of the start', async () => {
    const rig = shell();
    const first = outcome(rig.gateway.start());
    await settle();

    const second = await outcome(rig.gateway.start())();
    await rig.stop();
    const third = await outcome(rig.gateway.start())();

    assert.match(String((second.error as Error).message), /already started/);
    assert.match(String((third.error as Error).message), /already started/);
    assert.match(
      String(((await first()).error as Error).message),
      /^the Discord gateway client was stopped$/,
    );
    assert.equal(rig.asks.length, 1);
  });

  it('a stop before the start does nothing, and the client can still be started', async () => {
    const rig = shell();

    await rig.stop();
    await rig.stop();
    const identity = await rig.connect();

    assert.deepEqual(identity, { botUserId: IDS.bot, applicationId: IDS.application });
    await rig.stop();
  });

  it('closes the socket of a session with 1000 and is done when the socket reports its close', async () => {
    const rig = shell();
    await rig.connect();
    let done = false;

    const stopping = outcome(
      rig.gateway.stop().then(() => {
        done = true;
      }),
    );
    await settle();
    const beforeTheClose = done;
    rig.socket().events.onClose(1000);
    await stopping();

    assert.equal(beforeTheClose, false, 'the stop was done before the socket had closed');
    assert.deepEqual(rig.socket().closedWith, [1000]);
    assert.equal(rig.socket().ended, false);
    assert.equal(rig.clock.pending(), 0);
    assert.deepEqual(
      rig.said,
      [{ state: 'connected', resumed: false }],
      'a stop was reported as a change of the connection',
    );
  });

  it('is done after five seconds at the latest, and ends the socket then', async () => {
    const rig = shell();
    await rig.connect();
    let done = false;

    const stopping = outcome(
      rig.gateway.stop().then(() => {
        done = true;
      }),
    );
    rig.clock.advance(4999);
    await settle();
    const early = done;
    rig.clock.advance(1);
    await stopping();

    assert.equal(early, false);
    assert.deepEqual(rig.socket().closedWith, [1000]);
    assert.equal(rig.socket().ended, true);
    assert.equal(rig.clock.pending(), 0);
  });

  it('is the same stop however often it is asked for', async () => {
    const rig = shell();
    await rig.connect();

    const first = rig.gateway.stop();
    const second = rig.gateway.stop();
    rig.socket().events.onClose(1000);
    await outcome(first)();
    const third = rig.gateway.stop();

    assert.equal(first, second);
    assert.equal(first, third);
    assert.deepEqual(rig.socket().closedWith, [1000]);
  });

  it('a stop in the middle of a start rejects the start and leaves nothing behind, wherever the start was', async () => {
    const stages: [string, (rig: Rig) => Promise<void>][] = [
      ['asking', async () => {}],
      [
        'waiting for the budget',
        async (rig) =>
          rig.answer({ ...GOOD_ANSWER, sessionStartLimit: { remaining: 300, resetAfterMs: DAY_MS } }),
      ],
      ['waiting after a failure', async (rig) => rig.answer({ ok: false, code: 'unavailable' })],
      ['opening a socket', async (rig) => rig.answer()],
      [
        'waiting for READY',
        async (rig) => {
          await rig.answer();
          rig.hello();
        },
      ],
    ];
    for (const [name, reach] of stages) {
      const rig = shell();
      const starting = outcome(rig.gateway.start());
      await settle();
      await reach(rig);

      const stopping = outcome(rig.gateway.stop());
      for (const socket of rig.sockets) if (socket.closedWith.length > 0) socket.events.onClose(1000);
      await stopping();
      const { error } = await starting();
      rig.clock.advance(DAY_MS);
      await settle();

      assert.match(String((error as Error).message), /^the Discord gateway client was stopped$/, name);
      assert.equal(rig.clock.pending(), 0, `${name}: a timer was left`);
      assert.ok(
        rig.sockets.every((socket) => socket.ended || socket.closedWith.length > 0),
        `${name}: a socket was left open`,
      );
      assert.equal(
        rig.asks[0]?.signal.aborted,
        name === 'asking',
        `${name}: whether the question was told to give up`,
      );
      assert.equal(rig.asks.length, 1, `${name}: asked again after the stop`);
      assert.deepEqual(
        rig.said.filter((said) => said.state === 'ended'),
        [],
        name,
      );
    }
  });

  it('rejects the start with the reason and the code when a close code ends the client', async () => {
    const rows: [number, string, string][] = [
      [4004, 'token_refused', 'Discord refused the bot token (close code 4004)'],
      [
        4014,
        'intents_not_allowed',
        'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014)',
      ],
      [
        4013,
        'close_code',
        'Discord closed the gateway connection with a code that forbids a reconnect (close code 4013)',
      ],
    ];
    for (const [code, reason, message] of rows) {
      const rig = shell();
      const starting = outcome(rig.gateway.start());
      await settle();
      await rig.answer();
      rig.hello();

      rig.socket().events.onClose(code);
      const { error } = await starting();

      assert.ok(error instanceof GatewayEndedError);
      assert.deepEqual([error.reason, error.closeCode, error.message], [reason, code, message]);
      assert.equal(error.cause, undefined);
      assert.deepEqual(rig.said, [{ state: 'ended', reason, closeCode: code }]);
      await rig.stop();
    }
  });

  it('rejects the start when READY does not say who the bot is', async () => {
    const rig = shell();
    const starting = outcome(rig.gateway.start());
    await settle();
    await rig.answer();
    rig.hello();

    rig.receive({ t: 'READY', s: 1, op: 0, d: { session_id: 'session-one', user: {}, application: {} } });
    const { error } = await starting();

    assert.ok(error instanceof GatewayEndedError);
    assert.deepEqual([error.reason, error.message], ['no_identity', 'Discord did not say who the bot is']);
    assert.equal(rig.socket().ended, true);
  });

  it('says so, and rejects nothing, when the client ends for good after the start was done', async () => {
    const rig = shell();
    await rig.connect();

    rig.socket().events.onClose(4004);
    await settle();

    assert.deepEqual(rig.said, [
      { state: 'connected', resumed: false },
      { state: 'ended', reason: 'token_refused', closeCode: 4004 },
    ]);
    await rig.stop();
    assert.equal(rig.clock.pending(), 0);
  });
});
