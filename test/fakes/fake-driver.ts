/**
 * A scripted agent driver for scenario tests of the core.
 *
 * A test registers a script: an async function that plays the agent. The script receives a
 * `ScriptedSession`, through which it emits events, waits for what the owner sends, asks the bridge
 * for permission and learns about interrupts. The bridge sees only the `AgentSession` port.
 *
 * The fake is strict about how the bridge uses a session. Using a closed session, reusing a message
 * id, opening the same session twice or resuming an agent session nobody announced is rejected and
 * also written to `FakeDriver.problems`, so the mistake stays visible when the caller swallows the
 * error. Call `assertClean()` at the end of a test.
 *
 * Where `ports.ts` makes no promise the fake takes the reading that helps the core least, so the
 * core cannot lean on the leniency of one driver: `interrupt` resolves at once and the interrupted
 * turn ends afterwards; a permission request reaches the bridge before the bridge has read the
 * events emitted just before it (see `AskTiming`); the signal of a pending decision fires on an
 * interrupt only, never on close or when the process dies; and a `decide` that rejects without an
 * interrupt fails the script instead of being read as a refusal.
 */

import assert from 'node:assert/strict';

import type {
  AgentEvent,
  AgentKind,
  Mode,
  PermissionDecision,
  PermissionRequest,
} from '../../src/core/types.ts';
import type { AgentDriver, AgentSession, DriverHost, SessionSpec } from '../../src/ports.ts';

/** What `AgentSession.setMode` reports: applied at once, or from the next turn. */
export type ModeTiming = 'now' | 'next_turn';

/**
 * When `ScriptedSession.decide` hands a permission request to the bridge.
 *
 * `at_once`: as soon as the script raises it, which is before the bridge's event loop has seen the
 * events the script emitted just before. Real drivers promise no order here: the request reaches
 * `DriverHost.decide` on its own path and overtakes the events whenever the consumer is busy.
 *
 * `after_events`: only once the consumer has taken every earlier event and come back for more, the
 * order seen when the bridge keeps up. With no consumer the request waits.
 */
export type AskTiming = 'at_once' | 'after_events';

/** One message the bridge sent to the agent. */
export type SentMessage = { text: string; id: string };

/** One accepted call on the `AgentSession` port, in the order the calls were made. */
export type SessionCall =
  | { method: 'send'; text: string; id: string }
  | { method: 'setMode'; mode: Mode; result: ModeTiming }
  /** `turnActive` says whether there was a turn to stop; `dropped` lists the queued input it discarded. */
  | { method: 'interrupt'; turnActive: boolean; dropped: SentMessage[] }
  | { method: 'close' };

/** One permission request a script raised, and what became of it. */
export type DecisionRecord = {
  request: PermissionRequest;
  /**
   * True once the request reached `DriverHost.decide`. It stays false when the turn was interrupted
   * or the session ended first, and while an `after_events` request still waits for the consumer.
   */
  asked: boolean;
  /** The signal handed to `DriverHost.decide`. It aborts when the turn is interrupted, and only then. */
  signal: AbortSignal;
  /**
   * What the script saw. `failed` means `decide` threw or answered with something that is not a
   * decision; `abandoned` means the session ended before the bridge answered.
   */
  outcome: 'pending' | 'allowed' | 'denied' | 'interrupted' | 'failed' | 'abandoned';
  /** What the bridge answered, kept even when the answer came after an interrupt and was ignored. */
  decision: PermissionDecision | undefined;
};

/**
 * The part an agent plays in one session. It ends when it returns or when the session ends.
 * It starts inside `open`, so it should take a message with `nextSend` before it asks the bridge
 * for anything: the bridge does not hold the session yet.
 */
export type Script = (session: ScriptedSession) => Promise<void>;

/** One turn of a script built with `eachSend`. `index` counts the messages, starting at 0. */
export type Turn = (session: ScriptedSession, message: SentMessage, index: number) => Promise<void>;

/** Token counts for a `usage` event. */
export type Usage = { inputTokens: number; outputTokens: number; costUsd?: number };

/** Settings of a `FakeDriver`. */
export type FakeDriverOptions = {
  /** Which agent the driver stands for. `claude` by default. */
  agent?: AgentKind;
  /**
   * What `setMode` reports. By default `now` for claude, where the bridge decides every request by
   * its current mode, and `next_turn` for codex, where permissions are chosen when a turn starts.
   */
  setModeResult?: ModeTiming;
  /** What `processGroups()` reports for new sessions. Empty by default. */
  processGroups?: number[];
  /** When permission requests reach the bridge. `at_once` by default, the order that helps the core least. */
  askTiming?: AskTiming;
};

/**
 * Thrown into a script by every `ScriptedSession` call once the session is closed or its process
 * has died, so the script unwinds. A script that catches errors must rethrow this one.
 */
export class SessionEnded extends Error {
  constructor(sessionId: string) {
    super(`FakeDriver session ${sessionId} has ended`);
    this.name = 'SessionEnded';
  }
}

type DriverLink = {
  /** Record misuse on the driver. */
  report(problem: string): void;
  /** Remember an agent session id as resumable. */
  learn(agentSessionId: string): void;
};

type PendingDecision = { interrupt(): void; abandon(error: Error): void };

type Answer =
  | { kind: 'answered'; decision: unknown }
  | { kind: 'threw'; error: unknown }
  | { kind: 'interrupted' };

const DEFAULT_USAGE: Usage = { inputTokens: 100, outputTokens: 20 };

function isDecision(value: unknown): value is PermissionDecision {
  if (typeof value !== 'object' || value === null) return false;
  const decision = value as { allow?: unknown; message?: unknown };
  return decision.allow === true || (decision.allow === false && typeof decision.message === 'string');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ----------------------------------------------------------------------------- plumbing

/** Promises that part of a script is waiting on. */
class Waiters<T> {
  readonly #waiting: { resolve: (value: T) => void; reject: (error: Error) => void }[] = [];

  wait(): Promise<T> {
    const promise = new Promise<T>((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
    });
    // A wait the script abandoned must not turn into an unhandled rejection when the session ends.
    promise.catch(() => {});
    return promise;
  }

  /** Resolve the oldest wait. False when nothing is waiting. */
  resolveNext(value: T): boolean {
    const waiter = this.#waiting.shift();
    waiter?.resolve(value);
    return waiter !== undefined;
  }

  resolveAll(value: T): void {
    for (const waiter of this.#waiting.splice(0)) waiter.resolve(value);
  }

  rejectAll(error: Error): void {
    for (const waiter of this.#waiting.splice(0)) waiter.reject(error);
  }
}

/** The event stream of one session: buffered, read by exactly one consumer, finite. */
class EventStream implements AsyncIterable<AgentEvent> {
  readonly #buffer: AgentEvent[] = [];
  readonly #idle = new Waiters<void>();
  readonly #report: (problem: string) => void;
  #pull:
    | { resolve: (result: IteratorResult<AgentEvent>) => void; reject: (error: Error) => void }
    | undefined;
  #claimed = false;
  #abandoned = false;
  #lossReported = false;
  #ended = false;
  #failure: Error | undefined;

  constructor(report: (problem: string) => void) {
    this.#report = report;
  }

  push(event: AgentEvent): void {
    if (this.#ended) return;
    if (this.#abandoned) {
      this.#lost(event);
      return;
    }
    const pull = this.#pull;
    this.#pull = undefined;
    if (pull === undefined) this.#buffer.push(event);
    else pull.resolve({ value: event, done: false });
  }

  /** End the stream after the events already pushed. With `failure` the consumer's read rejects instead. */
  end(failure?: Error): void {
    if (this.#ended) return;
    this.#ended = true;
    const pull = this.#pull;
    this.#pull = undefined;
    if (pull === undefined) this.#failure = failure;
    else if (failure === undefined) pull.resolve({ value: undefined, done: true });
    else pull.reject(failure);
    this.#idle.resolveAll();
  }

  /**
   * Resolves once the consumer has taken every event pushed so far and has come back for more,
   * which means it has finished handling them. Also resolves when nobody will read any more.
   */
  drained(): Promise<void> {
    const consumerIsWaiting = this.#buffer.length === 0 && this.#pull !== undefined;
    if (this.#ended || this.#abandoned || consumerIsWaiting) return Promise.resolve();
    return this.#idle.wait();
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    if (this.#claimed) throw this.#misuse('events were iterated twice: the stream has a single consumer');
    this.#claimed = true;
    return { next: () => this.#next(), return: () => this.#return() };
  }

  #next(): Promise<IteratorResult<AgentEvent>> {
    const event = this.#buffer.shift();
    if (event !== undefined) return Promise.resolve({ value: event, done: false });
    const failure = this.#failure;
    this.#failure = undefined;
    if (failure !== undefined) return Promise.reject(failure);
    if (this.#ended || this.#abandoned) return Promise.resolve({ value: undefined, done: true });
    if (this.#pull !== undefined) {
      return Promise.reject(this.#misuse('events were read again before the previous read finished'));
    }
    return new Promise((resolve, reject) => {
      this.#pull = { resolve, reject };
      this.#idle.resolveAll();
    });
  }

  /** The consumer stopped reading early. Events it has not taken, and later ones, have nowhere to go. */
  #return(): Promise<IteratorResult<AgentEvent>> {
    const unread = this.#buffer.shift();
    if (unread !== undefined && !this.#ended) this.#lost(unread);
    this.#abandoned = true;
    this.#buffer.length = 0;
    const pull = this.#pull;
    this.#pull = undefined;
    pull?.resolve({ value: undefined, done: true });
    this.#idle.resolveAll();
    return Promise.resolve({ value: undefined, done: true });
  }

  /** An event of a running session that nobody will read. Reported once: the first loss is the bug. */
  #lost(event: AgentEvent): void {
    if (this.#lossReported) return;
    this.#lossReported = true;
    this.#report(`a ${event.type} event was lost: the consumer stopped reading before the session ended`);
  }

  #misuse(problem: string): Error {
    this.#report(problem);
    return new Error(`FakeDriver: ${problem}`);
  }
}

// ----------------------------------------------------------------------------- one session

/**
 * The control object of one scripted session.
 *
 * The script uses `emit`, `announce`, `nextSend`, `decide`, `interrupted`, `modeChanged` and `die`.
 * The test reads `spec`, `calls`, `sends`, `decisions`, `emitted` and the state getters, and may
 * call `die` itself to kill the process from outside.
 */
export class ScriptedSession {
  /** The spec `open` received, frozen. */
  readonly spec: SessionSpec;
  /** The id `announce` reports: the resumed agent session, or a fresh one. */
  readonly agentSessionId: string;
  /** What `FakeDriver.open` returned to the bridge. */
  readonly port: AgentSession;
  /** Accepted calls on the port, oldest first. */
  readonly calls: SessionCall[] = [];
  /** Permission requests the script raised, oldest first. */
  readonly decisions: DecisionRecord[] = [];
  /** Every event the script emitted, oldest first. */
  readonly emitted: AgentEvent[] = [];
  /**
   * What `processGroups()` reports. The bridge kills these: use ids above any real process id unless
   * the test owns the processes.
   */
  processGroups: number[];
  /** What `setMode` reports for this session. */
  setModeResult: ModeTiming;
  /** When this session's permission requests reach the bridge. */
  askTiming: AskTiming;

  readonly #host: DriverHost;
  readonly #link: DriverLink;
  readonly #stream: EventStream;
  readonly #queue: SentMessage[] = [];
  readonly #sendWaiters = new Waiters<SentMessage>();
  readonly #interruptWaiters = new Waiters<void>();
  readonly #modeWaiters = new Waiters<Mode>();
  readonly #deciding = new Set<PendingDecision>();
  readonly #sendIds = new Set<string>();
  readonly #requestIds = new Set<string>();
  readonly #announced = new Set<string>();
  #awaitedSend: Promise<SentMessage> | undefined;
  #mode: Mode;
  #closed = false;
  #dead = false;
  #working = false;
  #turnInterrupted = false;
  #script: Promise<void> | undefined;
  #scriptFinished = false;
  #scriptError: Error | undefined;

  /** Sessions are created by `FakeDriver.open`. */
  constructor(init: {
    spec: SessionSpec;
    host: DriverHost;
    agentSessionId: string;
    setModeResult: ModeTiming;
    askTiming: AskTiming;
    processGroups: number[];
    link: DriverLink;
  }) {
    this.spec = deepFreeze(structuredClone(init.spec));
    this.agentSessionId = init.agentSessionId;
    this.setModeResult = init.setModeResult;
    this.askTiming = init.askTiming;
    this.processGroups = [...init.processGroups];
    this.#host = init.host;
    this.#link = init.link;
    this.#mode = init.spec.mode;
    this.#stream = new EventStream((problem) => this.#link.report(this.#label(problem)));
    this.port = {
      events: this.#stream,
      send: (text, id) => this.#send(text, id),
      setMode: (mode) => this.#setMode(mode),
      interrupt: () => this.#interrupt(),
      close: () => this.#close(),
      processGroups: () => [...this.processGroups],
    };
  }

  // --------------------------------------------------------------------------- state

  /** The mode the bridge asked for last; the spec's mode until `setMode` is called. */
  get mode(): Mode {
    return this.#mode;
  }

  /** True once the bridge called `close()`. */
  get closed(): boolean {
    return this.#closed;
  }

  /** True once the agent process died through `die`. */
  get dead(): boolean {
    return this.#dead;
  }

  /** True while the current turn has been interrupted and the script has not yet ended it. */
  get turnInterrupted(): boolean {
    return this.#turnInterrupted;
  }

  /** Messages the bridge sent, oldest first. */
  get sends(): SentMessage[] {
    return this.calls.flatMap((call) => (call.method === 'send' ? [{ text: call.text, id: call.id }] : []));
  }

  /** The error the script failed with, if it failed for any reason other than the session ending. */
  get scriptError(): Error | undefined {
    return this.#scriptError;
  }

  /** Resolves when the script has returned, failed or been unwound by the end of the session. */
  get done(): Promise<void> {
    return this.#script ?? Promise.resolve();
  }

  /** True when this session's process holds `agentSessionId`: the one it was opened with or one it announced. */
  runs(agentSessionId: string): boolean {
    return agentSessionId === this.agentSessionId || this.#announced.has(agentSessionId);
  }

  // --------------------------------------------------------------------------- for the script

  /**
   * Hand an event to the bridge. Any sequence is accepted, so recorded traces replay as they are.
   *
   * For `interrupt`, a turn is in progress from the moment the script takes a message with
   * `nextSend` until it emits `turn_end`.
   */
  emit(event: AgentEvent): void {
    this.#requireRunning();
    this.emitted.push(structuredClone(event));
    if (event.type === 'session') {
      this.#announced.add(event.agentSessionId);
      this.#link.learn(event.agentSessionId);
    }
    if (event.type === 'turn_end') {
      this.#turnInterrupted = false;
      this.#working = false;
    }
    this.#stream.push(structuredClone(event));
  }

  /** Emit the `session` event a driver sends once its agent process is up. */
  announce(model: string = this.spec.model): void {
    this.emit({ type: 'session', agentSessionId: this.agentSessionId, model });
  }

  /**
   * The next message from the bridge that no earlier call has taken. Waits when there is none.
   * Messages the bridge sent that no call has taken yet are dropped when the bridge interrupts.
   *
   * While a call is still waiting, calling again returns that same wait, so a script can race it
   * against `interrupted()` and ask again without the abandoned wait swallowing the next message.
   * The message goes to whoever holds that wait when it arrives.
   */
  nextSend(): Promise<SentMessage> {
    this.#requireRunning();
    if (this.#awaitedSend !== undefined) return this.#awaitedSend;
    const queued = this.#queue.shift();
    if (queued === undefined) {
      this.#awaitedSend = this.#sendWaiters.wait();
      return this.#awaitedSend;
    }
    this.#working = true;
    return Promise.resolve(queued);
  }

  /**
   * Resolves when the bridge interrupts the turn in progress; at once if it already has.
   * An interrupt that arrives while no turn is in progress is recorded and has no other effect, so
   * it cannot stop a turn that starts later. The script ends an interrupted turn by emitting
   * `turn_end`.
   */
  interrupted(): Promise<void> {
    this.#requireRunning();
    return this.#turnInterrupted ? Promise.resolve() : this.#interruptWaiters.wait();
  }

  /** Resolves with the new mode the next time the bridge calls `setMode`. */
  modeChanged(): Promise<Mode> {
    this.#requireRunning();
    return this.#modeWaiters.wait();
  }

  /**
   * Ask the bridge to decide a permission request, as a driver does before a tool runs.
   *
   * `askTiming` says when the bridge is asked: at once, or after it has consumed every event
   * emitted so far. Returns the decision, or `'interrupted'` when the turn was interrupted first:
   * the signal passed to the bridge aborts and whatever the bridge answers later is ignored.
   * A rejection or a malformed answer from the bridge fails the script.
   */
  async decide(request: PermissionRequest): Promise<PermissionDecision | 'interrupted'> {
    this.#requireRunning();
    if (this.#requestIds.has(request.id)) {
      throw new Error(`script raised permission request id ${request.id} twice`);
    }
    this.#requestIds.add(request.id);
    const controller = new AbortController();
    const record: DecisionRecord = {
      request: structuredClone(request),
      asked: false,
      signal: controller.signal,
      outcome: 'pending',
      decision: undefined,
    };
    this.decisions.push(record);
    if (this.askTiming === 'after_events') {
      await this.#stream.drained();
      if (this.#closed || this.#dead) {
        record.outcome = 'abandoned';
        throw new SessionEnded(this.spec.sessionId);
      }
    }
    if (this.#turnInterrupted) {
      controller.abort();
      record.outcome = 'interrupted';
      return 'interrupted';
    }
    record.asked = true;
    return this.#conclude(record, await this.#ask(record, controller));
  }

  /**
   * The agent process dies: a `fatal` event, then the event stream ends. Pending work of the script
   * is unwound. The bridge may still call `close()`; anything else it calls is rejected.
   */
  die(message: string, resumable = true): void {
    this.emit({ type: 'fatal', message, resumable });
    this.#dead = true;
    this.#working = false;
    this.#stop();
  }

  /** Run the script. Called once by `FakeDriver.open`. */
  start(script: Script): void {
    if (this.#script !== undefined) throw new Error('FakeDriver: session already started');
    this.#script = this.#run(script);
  }

  // --------------------------------------------------------------------------- the port

  async #send(text: string, id: string): Promise<void> {
    this.#requireUsable('send');
    if (typeof text !== 'string' || text.trim() === '') this.#misuse('send() with empty text');
    if (typeof id !== 'string' || id === '') this.#misuse('send() without a message id');
    if (this.#sendIds.has(id)) this.#misuse(`send() reused message id ${id}`);
    if (this.#scriptFinished) this.#misuse('send() after the script finished: nothing will answer it');
    this.#sendIds.add(id);
    const message: SentMessage = { text, id };
    this.calls.push({ method: 'send', ...message });
    if (this.#sendWaiters.resolveNext(message)) {
      this.#awaitedSend = undefined;
      this.#working = true;
    } else {
      this.#queue.push(message);
    }
  }

  async #setMode(mode: Mode): Promise<ModeTiming> {
    this.#requireUsable('setMode');
    if (mode !== 'ask' && mode !== 'auto') this.#misuse('setMode() with an unknown mode');
    const result = this.setModeResult;
    this.calls.push({ method: 'setMode', mode, result });
    this.#mode = mode;
    this.#modeWaiters.resolveAll(mode);
    return result;
  }

  async #interrupt(): Promise<void> {
    this.#requireUsable('interrupt');
    const turnActive = this.#working || this.#deciding.size > 0;
    this.calls.push({ method: 'interrupt', turnActive, dropped: this.#queue.splice(0) });
    if (!turnActive) return;
    this.#turnInterrupted = true;
    for (const pending of [...this.#deciding]) pending.interrupt();
    this.#interruptWaiters.resolveAll();
  }

  async #close(): Promise<void> {
    this.calls.push({ method: 'close' });
    if (this.#closed) return;
    this.#closed = true;
    this.#stop();
  }

  // --------------------------------------------------------------------------- internals

  async #run(script: Script): Promise<void> {
    try {
      await script(this);
    } catch (error) {
      if (!(error instanceof SessionEnded)) this.#failScript(error);
    } finally {
      this.#scriptFinished = true;
    }
  }

  /** A script that fails is a broken test. Make it loud: the consumer's read rejects with the error. */
  #failScript(error: unknown): void {
    this.#scriptError = error instanceof Error ? error : new Error(String(error));
    this.#link.report(this.#label(`script failed: ${this.#scriptError.message}`));
    this.#stream.end(this.#scriptError);
  }

  #ask(record: DecisionRecord, controller: AbortController): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const pending: PendingDecision = {
        interrupt: () => {
          this.#deciding.delete(pending);
          controller.abort();
          resolve({ kind: 'interrupted' });
        },
        abandon: (error) => {
          this.#deciding.delete(pending);
          record.outcome = 'abandoned';
          reject(error);
        },
      };
      this.#deciding.add(pending);
      this.#callHost(record.request, controller.signal).then(
        (decision) => {
          this.#deciding.delete(pending);
          if (isDecision(decision)) record.decision = decision;
          resolve({ kind: 'answered', decision });
        },
        (error: unknown) => {
          this.#deciding.delete(pending);
          resolve({ kind: 'threw', error });
        },
      );
    });
  }

  /** Call the bridge. A synchronous throw counts as a rejection. */
  async #callHost(request: PermissionRequest, signal: AbortSignal): Promise<unknown> {
    return this.#host.decide(structuredClone(request), signal);
  }

  #conclude(record: DecisionRecord, answer: Answer): PermissionDecision | 'interrupted' {
    if (answer.kind === 'interrupted') {
      record.outcome = 'interrupted';
      return 'interrupted';
    }
    if (answer.kind === 'answered' && isDecision(answer.decision)) {
      record.outcome = answer.decision.allow ? 'allowed' : 'denied';
      return answer.decision;
    }
    record.outcome = 'failed';
    if (answer.kind === 'threw') {
      throw new Error(`host.decide rejected for request ${record.request.id}: ${messageOf(answer.error)}`);
    }
    throw new Error(
      `host.decide answered request ${record.request.id} with something that is not a decision`,
    );
  }

  /** End the stream and unwind whatever the script is waiting on. */
  #stop(): void {
    const ended = new SessionEnded(this.spec.sessionId);
    this.#stream.end();
    this.#sendWaiters.rejectAll(ended);
    this.#interruptWaiters.rejectAll(ended);
    this.#modeWaiters.rejectAll(ended);
    for (const pending of [...this.#deciding]) pending.abandon(ended);
  }

  /** For the script: once the session has ended, every call unwinds it. */
  #requireRunning(): void {
    if (this.#closed || this.#dead) throw new SessionEnded(this.spec.sessionId);
  }

  /**
   * For the port. Using a session after closing it is a bug in the caller. Using one whose process
   * just died is a race the caller has to survive, so it is rejected without being reported.
   */
  #requireUsable(method: string): void {
    if (this.#closed) this.#misuse(`${method}() after close()`);
    if (this.#dead) throw new Error(this.#label(`${method}() after the agent process died`));
  }

  #misuse(problem: string): never {
    const message = this.#label(problem);
    this.#link.report(message);
    throw new Error(message);
  }

  #label(problem: string): string {
    return `FakeDriver session ${this.spec.sessionId}: ${problem}`;
  }
}

// ----------------------------------------------------------------------------- the driver

/**
 * An `AgentDriver` whose sessions are played by scripts.
 *
 * Register a script with `script` (every session) or `scriptNext` (the next session only), then
 * let the bridge call `open`. Each session gets its own `ScriptedSession`; several can be open at once.
 */
export class FakeDriver implements AgentDriver {
  /** The agent this driver stands for. `open` refuses a spec for the other one. */
  readonly agent: AgentKind;
  /** What `setMode` reports for sessions opened from now on. */
  setModeResult: ModeTiming;
  /** What `processGroups()` reports for sessions opened from now on. */
  processGroups: number[];
  /** When permission requests reach the bridge, for sessions opened from now on. */
  askTiming: AskTiming;
  /** The spec of every `open` call, failed ones included, oldest first. */
  readonly opened: SessionSpec[] = [];
  /** The control object of every session that opened, oldest first. */
  readonly sessions: ScriptedSession[] = [];
  /**
   * Agent session ids that can be resumed. Filled by `session` events; add an id by hand to stand
   * for a session that an earlier daemon process announced.
   */
  readonly agentSessions = new Set<string>();
  /** Misuse of the driver and failed scripts, oldest first. A clean run leaves this empty. */
  readonly problems: string[] = [];

  readonly #scriptQueue: Script[] = [];
  readonly #openFailures: Error[] = [];
  #script: Script | undefined;
  #freshSessions = 0;

  constructor(options: FakeDriverOptions = {}) {
    this.agent = options.agent ?? 'claude';
    this.setModeResult = options.setModeResult ?? (this.agent === 'claude' ? 'now' : 'next_turn');
    this.processGroups = [...(options.processGroups ?? [])];
    this.askTiming = options.askTiming ?? 'at_once';
  }

  /** Use `script` for every session that has no script queued by `scriptNext`. */
  script(script: Script): void {
    this.#script = script;
  }

  /** Use `script` for the next session that opens, once. Several calls queue up in order. */
  scriptNext(script: Script): void {
    this.#scriptQueue.push(script);
  }

  /** Make the next valid `open` reject with `error`, as when an agent process cannot start or resume. */
  failNextOpen(error: Error): void {
    this.#openFailures.push(error);
  }

  /** The most recent session opened for a bridge session id. Throws when there is none. */
  session(sessionId: string): ScriptedSession {
    const found = this.sessions.findLast((session) => session.spec.sessionId === sessionId);
    if (found === undefined) throw new Error(`FakeDriver: no session was opened for ${sessionId}`);
    return found;
  }

  /** Sessions that are neither closed nor dead. */
  openSessions(): ScriptedSession[] {
    return this.sessions.filter((session) => !session.closed && !session.dead);
  }

  /** Fails when the driver was misused or a script failed. Call it at the end of every test. */
  assertClean(): void {
    if (this.problems.length === 0) return;
    assert.fail(`FakeDriver recorded ${this.problems.length} problem(s):\n- ${this.problems.join('\n- ')}`);
  }

  /**
   * Open a session and start its script. Rejects, and records a problem, when no script is
   * registered, the spec is for another agent, the session is already open, or `resume` names an
   * agent session that was never announced or is still running. A failure queued with
   * `failNextOpen` rejects a valid call without recording a problem.
   */
  async open(spec: SessionSpec, host: DriverHost): Promise<AgentSession> {
    this.opened.push(deepFreeze(structuredClone(spec)));
    this.#checkSpec(spec);
    const failure = this.#openFailures.shift();
    if (failure !== undefined) throw failure;
    const script = this.#scriptQueue.shift() ?? this.#script;
    if (script === undefined) this.#misuse(`open(${spec.sessionId}) with no script registered`);
    const session = new ScriptedSession({
      spec,
      host,
      agentSessionId: spec.resume ?? this.#freshAgentSessionId(),
      setModeResult: this.setModeResult,
      askTiming: this.askTiming,
      processGroups: this.processGroups,
      link: {
        report: (problem) => this.problems.push(problem),
        learn: (agentSessionId) => this.agentSessions.add(agentSessionId),
      },
    });
    this.sessions.push(session);
    session.start(script);
    return session.port;
  }

  #checkSpec(spec: SessionSpec): void {
    if (spec.agent !== this.agent) {
      this.#misuse(`open(${spec.sessionId}) for agent ${spec.agent} on the ${this.agent} driver`);
    }
    const running = this.openSessions();
    if (running.some((session) => session.spec.sessionId === spec.sessionId)) {
      this.#misuse(`open(${spec.sessionId}) while that session is still open`);
    }
    if (spec.resume === undefined) return;
    if (!this.agentSessions.has(spec.resume)) {
      this.#misuse(`open(${spec.sessionId}) resumes ${spec.resume}, which no session announced`);
    }
    const resumed = spec.resume;
    if (running.some((session) => session.runs(resumed))) {
      this.#misuse(`open(${spec.sessionId}) resumes ${spec.resume}, which is still running`);
    }
  }

  #freshAgentSessionId(): string {
    for (;;) {
      this.#freshSessions += 1;
      const id = `${this.agent}-session-${this.#freshSessions}`;
      const taken = this.agentSessions.has(id) || this.sessions.some((s) => s.agentSessionId === id);
      if (!taken) return id;
    }
  }

  #misuse(problem: string): never {
    const message = `FakeDriver: ${problem}`;
    this.problems.push(message);
    throw new Error(message);
  }
}

// ----------------------------------------------------------------------------- ready-made scripts

/** A permission request for fixtures: an edit of one file inside the working directory. */
export function permissionRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'req-1',
    kind: 'edit',
    tool: 'Write',
    summary: 'Write notes.txt',
    detail: 'notes.txt\n+hello',
    paths: ['/work/project/notes.txt'],
    escalation: false,
    ...overrides,
  };
}

/**
 * A script that runs `turn` once for every message the bridge sends, in order, until the session
 * ends. The agent session is announced when the first message arrives, as an agent process that
 * starts lazily does. A message sent while a turn runs becomes the next turn.
 */
export function eachSend(turn: Turn): Script {
  return async (session) => {
    for (let index = 0; ; index += 1) {
      const message = await session.nextSend();
      if (index === 0) session.announce();
      await turn(session, message, index);
    }
  };
}

/** One turn that answers with text and completes. */
export async function answerTurn(
  session: ScriptedSession,
  text: string,
  usage: Usage = DEFAULT_USAGE,
): Promise<void> {
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'text', text });
  session.emit({ type: 'usage', ...usage });
  session.emit({ type: 'turn_end', outcome: 'completed' });
}

/**
 * One turn that needs one permission. Allowed: `write` runs and the turn reports success. Denied:
 * the turn reports the refusal with the reason it was given. Interrupted while the bridge decides:
 * the turn ends as interrupted. Returns which of the three happened.
 */
export async function approvalTurn(
  session: ScriptedSession,
  request: PermissionRequest,
  write: (request: PermissionRequest) => void = () => {},
): Promise<'allowed' | 'denied' | 'interrupted'> {
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'step', id: request.id, phase: 'start', label: request.summary });
  const decision = await session.decide(request);
  if (decision === 'interrupted') {
    session.emit({ type: 'step', id: request.id, phase: 'end', label: request.summary, ok: false });
    session.emit({ type: 'turn_end', outcome: 'interrupted' });
    return 'interrupted';
  }
  if (decision.allow) write(request);
  session.emit({ type: 'step', id: request.id, phase: 'end', label: request.summary, ok: decision.allow });
  session.emit({
    type: 'text',
    text: decision.allow ? `Done: ${request.summary}` : `Not done: ${decision.message}`,
  });
  session.emit({ type: 'usage', ...DEFAULT_USAGE });
  session.emit({ type: 'turn_end', outcome: 'completed' });
  return decision.allow ? 'allowed' : 'denied';
}

/** One turn that starts a step and then only ends when the bridge interrupts it. */
export async function interruptedTurn(session: ScriptedSession, label = 'Bash: sleep 600'): Promise<void> {
  const id = `long-${session.emitted.length + 1}`;
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'step', id, phase: 'start', label });
  await session.interrupted();
  session.emit({ type: 'step', id, phase: 'end', label, ok: false });
  session.emit({ type: 'turn_end', outcome: 'interrupted' });
}

/** Every message gets a plain answer: fixed text, or text computed from the message. */
export function plainAnswer(answer: string | ((message: SentMessage) => string), usage?: Usage): Script {
  return eachSend((session, message) =>
    answerTurn(session, typeof answer === 'string' ? answer : answer(message), usage),
  );
}

/**
 * Every message leads to one permission request, then to a write or to a report of the refusal.
 * From the second message on the request id gets the turn number appended, because ids are unique.
 */
export function oneApproval(
  request: PermissionRequest = permissionRequest(),
  write?: (request: PermissionRequest) => void,
): Script {
  return eachSend(async (session, _message, index) => {
    const id = index === 0 ? request.id : `${request.id}-${index + 1}`;
    await approvalTurn(session, { ...request, id }, write);
  });
}

/** Every message starts a long turn that only an interrupt ends. */
export function runsUntilInterrupted(label?: string): Script {
  return eachSend((session) => interruptedTurn(session, label));
}

/**
 * Replay recorded turns: the n-th message plays the n-th list of events exactly as given, including
 * its `session` event if it has one. A message beyond the recording fails the script.
 */
export function replay(turns: readonly (readonly AgentEvent[])[]): Script {
  return async (session) => {
    for (let index = 0; ; index += 1) {
      await session.nextSend();
      const events = turns[index];
      if (events === undefined) throw new Error(`replay: no recorded turn for message ${index + 1}`);
      for (const event of events) session.emit(event);
    }
  };
}
