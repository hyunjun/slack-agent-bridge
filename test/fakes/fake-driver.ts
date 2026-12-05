/**
 * A scripted agent driver for scenario tests of the core.
 *
 * A test registers a script: an async function that plays the agent. The script receives a
 * `ScriptedSession`, through which it emits events, takes what the owner sends, asks the bridge
 * for permission and learns about interrupts. The bridge sees only the `AgentSession` port.
 *
 * The port keeps what `ports.ts` promises:
 *
 * - `send` resolves when the agent has the message. With no turn running the message starts a
 *   turn. While a turn runs it joins that turn: the script can take it during the turn, and it
 *   becomes a turn of its own only when the script asks for that (see `DuringTurn`). A message
 *   sent while an interrupt is under way is held back until the interrupt is over and then starts
 *   the next turn, or joins it when another message started it first; when the session ends
 *   first, its `send` rejects and the agent never had it.
 * - `interrupt` drops the input the script has not taken, makes the open permission requests void
 *   and resolves when the script has ended the turn with `turn_end`. With no turn running it
 *   resolves at once. A script that does not end its turn keeps the interrupt waiting until the
 *   driver gives up on the agent (`ScriptedSession.giveUp`), as a real driver does when its
 *   patience runs out.
 * - The signal of a permission request fires when the request is void: on an interrupt, on
 *   `close()` and when the process dies.
 * - `close()` and a `fatal` event end the session and the event stream. Calls on a session that
 *   has ended do what the port says: `send` rejects, `interrupt`, `close` and `setMode` resolve
 *   and change nothing, `processGroups()` is empty.
 * - A `decide` that rejects, or answers with something that is not a decision, is a denial for
 *   the script, as it is for a real driver.
 *
 * The fake is strict about how the bridge uses a session. What the bridge must not do is written
 * to `FakeDriver.problems`, so the mistake stays visible when the caller swallows the error:
 * a blank message, a reused message id, a message sent while a permission request is open, a
 * `decide` that rejects, events read twice or not to the end, a session opened twice, an agent
 * session resumed that nobody announced. Call `assertClean()` at the end of a test.
 *
 * Where `ports.ts` leaves the order of two things open, the fake takes the one that helps the core
 * least: a permission request reaches the bridge before the bridge has read the events emitted
 * just before it (see `AskTiming`), and `interrupt` resolves as soon as the `turn_end` is emitted,
 * which can be before the bridge has read it.
 */

import assert from 'node:assert/strict';

import type {
  AgentEvent,
  AgentKind,
  Mode,
  PermissionDecision,
  PermissionRequest,
  TurnOutcome,
} from '../../src/core/types.ts';
import type { AgentDriver, AgentSession, DriverHost, SessionSpec } from '../../src/ports.ts';

/** What `AgentSession.setMode` reports: applied at once, or from the next turn. */
export type ModeTiming = 'now' | 'next_turn';

/**
 * When `ScriptedSession.decide` hands a permission request to the bridge.
 *
 * `at_once`: as soon as the script raises it, which is before the bridge's event loop has seen the
 * events the script emitted just before. A driver calls `DriverHost.decide` the moment the agent
 * asks, on a path of its own, so the request overtakes the events whenever the consumer is busy.
 *
 * `after_events`: only once the consumer has taken every earlier event and come back for more, the
 * order seen when the bridge keeps up. With no consumer the request waits.
 */
export type AskTiming = 'at_once' | 'after_events';

/**
 * What becomes of a message that reaches the agent while a turn runs and that the script has not
 * taken when the turn ends.
 *
 * `join`: nothing more. It was part of that turn, as `AgentSession.send` promises.
 *
 * `own_turn`: it starts the next turn. An agent does this when it was already ending its turn as
 * the message arrived, so the bridge sees a turn begin that no new message of its own started.
 */
export type DuringTurn = 'join' | 'own_turn';

/** One message the bridge sent to the agent. */
export type SentMessage = { text: string; id: string };

/** One call on the `AgentSession` port that the session took, in the order the calls took effect. */
export type SessionCall =
  /**
   * Listed when the agent has the message; for a message held back by an interrupt that is when
   * the interrupt is over. `turn` says what the message did: it started a turn, or it joined the
   * turn that was running or about to start. A message that joined a turn and then started the
   * next one (see `DuringTurn`) is listed as `starts` from then on.
   */
  | { method: 'send'; text: string; id: string; turn: 'starts' | 'joins' }
  | { method: 'setMode'; mode: Mode; result: ModeTiming }
  /** `turnActive` says whether there was a turn to stop; `dropped` lists the input it discarded. */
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
  /**
   * The signal handed to `DriverHost.decide`. It aborts when the request is void: the bridge
   * interrupted, the session was closed or the process died before the bridge answered.
   */
  signal: AbortSignal;
  /**
   * What the script saw. `failed` means `decide` rejected or answered with something that is not a
   * decision, which the script was handed as a denial; `abandoned` means the session ended before
   * the bridge answered.
   */
  outcome: 'pending' | 'allowed' | 'denied' | 'interrupted' | 'failed' | 'abandoned';
  /** What the bridge answered, kept even when the answer came after the request was void and was ignored. */
  decision: PermissionDecision | undefined;
};

/**
 * The part an agent plays in one session. It ends when it returns or when the session ends.
 * It starts inside `open`, so it should take a message with `nextSend` before it asks the bridge
 * for anything: the bridge does not hold the session yet.
 */
export type Script = (session: ScriptedSession) => Promise<void>;

/**
 * One turn of a script built with `eachSend`, played for `message`, which started it. It ends the
 * turn with `turn_end` before it returns, also when the bridge interrupts the turn. `index` counts
 * the turns, starting at 0.
 */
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
  /** What `processGroups()` reports for new sessions until their script says otherwise. Empty by default. */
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
  /** Run `check` once: after one trip through the event loop, or in `assertClean()` when that comes first. */
  later(check: () => void): void;
};

type PendingDecision = { record: DecisionRecord; interrupt(): void; abandon(error: Error): void };

type Answer =
  | { kind: 'answered'; decision: unknown }
  | { kind: 'threw'; error: unknown }
  | { kind: 'interrupted' };

const DEFAULT_USAGE: Usage = { inputTokens: 100, outputTokens: 20 };

/** What a script is told when the bridge failed to decide: the reason a driver gives the agent then. */
const UNDECIDED = 'The bridge could not decide this request, so it was denied.';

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

/** A copy of `groups`. Throws unless each is a process group a driver can report: an integer of at least 2. */
function checkedGroups(groups: readonly number[]): number[] {
  for (const group of groups) {
    if (!Number.isInteger(group) || group < 2) {
      throw new RangeError(`FakeDriver: a process group is an integer of at least 2, got ${group}`);
    }
  }
  return [...groups];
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
 * The script uses `emit`, `announce`, `nextSend`, `takeJoined`, `decide`, `interrupted`,
 * `modeChanged`, `untilEnded`, `die` and `giveUp`, and sets `processGroups` and `duringTurn`.
 * The test reads `spec`, `calls`, `sends`, `held`, `decisions`, `emitted` and the state getters,
 * and may call `die` or `giveUp` itself to end the process from outside.
 *
 * A turn runs from the moment the script takes the message that starts it or emits `turn_start`,
 * until it emits `turn_end`. A script that waits in the middle of a turn races that wait against
 * `interrupted()` and ends the turn when the interrupt wins: the bridge's `interrupt()` waits for
 * that `turn_end`, as it waits on an agent that hangs.
 *
 * A permission request starts no turn. One that the script raises while no turn runs plays a
 * command in the background that asks between two turns: an interrupt makes it void and has
 * nothing to wait for.
 */
export class ScriptedSession {
  /** The spec `open` received, frozen. */
  readonly spec: SessionSpec;
  /** The id `announce` reports: the resumed agent session, or a fresh one. */
  readonly agentSessionId: string;
  /** What `FakeDriver.open` returned to the bridge. */
  readonly port: AgentSession;
  /** The calls on the port that the session took, in the order they took effect. */
  readonly calls: SessionCall[] = [];
  /**
   * The calls the bridge made after the session had ended, oldest first. Each was answered as the
   * port promises and changed nothing.
   */
  readonly callsAfterEnd: SessionCall['method'][] = [];
  /** Permission requests the script raised, oldest first. */
  readonly decisions: DecisionRecord[] = [];
  /** Every event the script emitted, oldest first. */
  readonly emitted: AgentEvent[] = [];
  /** What `setMode` reports for this session. */
  setModeResult: ModeTiming;
  /** When this session's permission requests reach the bridge. */
  askTiming: AskTiming;
  /**
   * What becomes of a message the script has not taken when the turn it joined ends. The script
   * chooses, or the test does on its behalf.
   */
  duringTurn: DuringTurn = 'join';

  readonly #host: DriverHost;
  readonly #link: DriverLink;
  readonly #stream: EventStream;
  /** Messages the agent has and the script has not taken, oldest first. */
  readonly #queue: SentMessage[] = [];
  readonly #held: SentMessage[] = [];
  readonly #sendWaiters = new Waiters<SentMessage>();
  readonly #interruptWaiters = new Waiters<void>();
  readonly #modeWaiters = new Waiters<Mode>();
  readonly #endWaiters = new Waiters<never>();
  /** Requests that reached the bridge and are neither answered nor void. */
  readonly #deciding = new Set<PendingDecision>();
  /** Requests whose `decide` has settled, whatever became of the answer. */
  readonly #answered = new WeakSet<DecisionRecord>();
  readonly #sendIds = new Set<string>();
  readonly #requestIds = new Set<string>();
  readonly #announced = new Set<string>();
  #processGroups: number[];
  #awaitedSend: Promise<SentMessage> | undefined;
  #mode: Mode;
  #closed = false;
  #dead = false;
  /** `pending`: the message that starts the next turn is with the agent, and the script has not taken it. */
  #turn: 'none' | 'pending' | 'running' = 'none';
  #turnInterrupted = false;
  /** The interrupt under way: it resolves when the turn it stopped has ended. */
  #interrupting: PromiseWithResolvers<void> | undefined;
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
    this.#processGroups = checkedGroups(init.processGroups);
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
      processGroups: () => (this.ended ? [] : [...this.#processGroups]),
    };
  }

  // --------------------------------------------------------------------------- state

  /** The mode the bridge asked for last; the spec's mode until `setMode` is called. */
  get mode(): Mode {
    return this.#mode;
  }

  /** True once the bridge closed the session. It stays false when the process had died before. */
  get closed(): boolean {
    return this.#closed;
  }

  /** True once the agent process died: through `die`, `giveUp` or an emitted `fatal` event. */
  get dead(): boolean {
    return this.#dead;
  }

  /** True once the session has ended, by `close()` or by a `fatal` event. */
  get ended(): boolean {
    return this.#closed || this.#dead;
  }

  /** True from the moment a turn starts until the script emits its `turn_end`. */
  get turnRunning(): boolean {
    return this.#turn === 'running';
  }

  /** True while the current turn has been interrupted and the script has not yet ended it. */
  get turnInterrupted(): boolean {
    return this.#turnInterrupted;
  }

  /** True while an `interrupt()` of the bridge waits for the script to end the turn. */
  get interrupting(): boolean {
    return this.#interrupting !== undefined;
  }

  /** Messages the agent has, in the order it got them. */
  get sends(): SentMessage[] {
    return this.calls.flatMap((call) => (call.method === 'send' ? [{ text: call.text, id: call.id }] : []));
  }

  /** Messages the bridge sent during the interrupt under way, which the agent does not have yet. */
  get held(): SentMessage[] {
    return [...this.#held];
  }

  /**
   * The process groups `processGroups()` reports while the session is open. A script sets them as
   * the agent starts and ends commands; they are integers of at least 2. The bridge kills these:
   * use ids above any real process id unless the test owns the processes.
   */
  get processGroups(): number[] {
    return [...this.#processGroups];
  }

  set processGroups(groups: readonly number[]) {
    this.#processGroups = checkedGroups(groups);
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
   * `turn_end` ends the running turn: an interrupt that waited for it resolves, and the messages
   * that joined the turn and that the script has not taken are done with (see `duringTurn`).
   * `fatal` ends the session, as `die` does.
   */
  emit(event: AgentEvent): void {
    this.#requireRunning();
    this.emitted.push(structuredClone(event));
    if (event.type === 'session') {
      this.#announced.add(event.agentSessionId);
      this.#link.learn(event.agentSessionId);
    }
    if (event.type === 'turn_start') this.#turn = 'running';
    this.#stream.push(structuredClone(event));
    if (event.type === 'turn_end') this.#turnEnded();
    if (event.type === 'fatal') {
      this.#dead = true;
      this.#stop();
    }
  }

  /** Emit the `session` event a driver sends once its agent process is up. */
  announce(model: string = this.spec.model): void {
    this.emit({ type: 'session', agentSessionId: this.agentSessionId, model });
  }

  /**
   * The next message from the bridge that no earlier call has taken. Waits when there is none.
   *
   * With no turn running, the message is the one that starts a turn. While a turn runs, it is a
   * message that joined the turn: this is how a script learns what the bridge sent meanwhile.
   * Messages no call has taken are dropped when the bridge interrupts.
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
    this.#turn = 'running';
    return Promise.resolve(queued);
  }

  /**
   * The messages that joined the running turn and that the script has not taken, oldest first.
   * They are taken by this call. Empty when no turn runs.
   */
  takeJoined(): SentMessage[] {
    this.#requireRunning();
    return this.#turn === 'running' ? this.#queue.splice(0) : [];
  }

  /**
   * Resolves when the bridge interrupts the turn in progress; at once if it already has.
   * An interrupt that arrives while no turn is in progress drops the messages the script has not
   * taken, makes the permission requests void that are open then, and does nothing else, so it
   * cannot stop a turn that starts later. The script ends an interrupted turn by emitting
   * `turn_end`, and the bridge's `interrupt()` resolves when it does.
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
   * Never resolves; rejects with `SessionEnded` when the session ends. For a script that has
   * nothing left to do, or that plays an agent that hangs.
   */
  untilEnded(): Promise<never> {
    this.#requireRunning();
    return this.#endWaiters.wait();
  }

  /**
   * Ask the bridge to decide a permission request, as a driver does before a tool runs.
   *
   * `askTiming` says when the bridge is asked: at once, or after it has consumed every event
   * emitted so far. Returns the decision, or `'interrupted'` when the bridge interrupted before it
   * answered: the signal passed to the bridge aborts and whatever the bridge answers later is ignored.
   * When the bridge rejects, or answers with something that is not a decision, the script gets a
   * denial, as the agent of a real driver does, and the failure is recorded as a problem.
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
    if (this.askTiming === 'after_events' && !this.#turnInterrupted) {
      await this.#consumerCaughtUp();
      if (this.ended) {
        record.outcome = 'abandoned';
        controller.abort();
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
   * is unwound, open permission requests become void and an interrupt under way resolves. From
   * then on the port answers as it does for every session that has ended.
   */
  die(message: string, resumable = true): void {
    this.emit({ type: 'fatal', message, resumable });
  }

  /**
   * The driver gives up on an agent that does not end its interrupted turn, as a real driver does
   * when the agent has not ended the turn in time: the process is killed and the session ends with
   * a `fatal` event that is resumable when the agent session id is known, which it is once the
   * session announced it, and from the start when the session was opened to resume one. For the
   * script, or for the test when the script plays an agent that hangs.
   */
  giveUp(message = 'The agent did not end its turn in time after an interrupt.'): void {
    this.die(message, this.#announced.size > 0 || this.spec.resume !== undefined);
  }

  /** Run the script. Called once by `FakeDriver.open`. */
  start(script: Script): void {
    if (this.#script !== undefined) throw new Error('FakeDriver: session already started');
    this.#script = this.#run(script);
  }

  // --------------------------------------------------------------------------- the port

  async #send(text: string, id: string): Promise<void> {
    if (this.ended) {
      this.callsAfterEnd.push('send');
      throw new Error(this.#label('send() on a session that has ended'));
    }
    if (typeof text !== 'string' || text.trim() === '') this.#misuse('send() with blank text');
    if (typeof id !== 'string' || id === '') this.#misuse('send() without a message id');
    if (this.#sendIds.has(id)) this.#misuse(`send() reused message id ${id}`);
    if (this.#scriptFinished) this.#misuse('send() after the script finished: nothing will answer it');
    this.#sendIds.add(id);
    const message: SentMessage = { text, id };
    this.#watchOpenRequests(message);
    if (this.#interrupting !== undefined) await this.#heldBack(message);
    this.#deliver(message);
  }

  async #setMode(mode: Mode): Promise<ModeTiming> {
    if (this.ended) {
      this.callsAfterEnd.push('setMode');
      return this.setModeResult;
    }
    if (mode !== 'ask' && mode !== 'auto') this.#misuse('setMode() with an unknown mode');
    const result = this.setModeResult;
    this.calls.push({ method: 'setMode', mode, result });
    this.#mode = mode;
    this.#modeWaiters.resolveAll(mode);
    return result;
  }

  /** Not an async function: every call during one interrupt gets the promise of that interrupt. */
  #interrupt(): Promise<void> {
    if (this.ended) {
      this.callsAfterEnd.push('interrupt');
      return Promise.resolve();
    }
    if (this.#interrupting !== undefined) {
      this.calls.push({ method: 'interrupt', turnActive: true, dropped: [] });
      return this.#interrupting.promise;
    }
    const turnActive = this.#turn === 'running';
    this.calls.push({ method: 'interrupt', turnActive, dropped: this.#queue.splice(0) });
    if (!turnActive) {
      // A message that had not started its turn yet is gone with the rest: there is nothing to wait for.
      this.#turn = 'none';
      this.#voidRequests();
      return Promise.resolve();
    }
    this.#turnInterrupted = true;
    // Held here as well as in the field: a bridge that ends the session from the abort listener of a
    // request clears the field before this call returns.
    const interrupting = Promise.withResolvers<void>();
    this.#interrupting = interrupting;
    this.#voidRequests();
    this.#interruptWaiters.resolveAll();
    return interrupting.promise;
  }

  /**
   * The requests the bridge has not answered are void: their signals fire and the script is told
   * `interrupted`. That holds with no turn running too, for a request the script raised between
   * two turns or left open when it ended one.
   */
  #voidRequests(): void {
    for (const pending of [...this.#deciding]) pending.interrupt();
  }

  async #close(): Promise<void> {
    if (this.ended) {
      this.callsAfterEnd.push('close');
      return;
    }
    this.calls.push({ method: 'close' });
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
      // Nobody is left to end a turn, so an interrupt has nothing more to wait for.
      this.#turn = 'none';
      this.#turnInterrupted = false;
      this.#interruptOver();
    }
  }

  /** A script that fails is a broken test. Make it loud: the consumer's read rejects with the error. */
  #failScript(error: unknown): void {
    this.#scriptError = error instanceof Error ? error : new Error(String(error));
    this.#link.report(this.#label(`script failed: ${this.#scriptError.message}`));
    this.#stream.end(this.#scriptError);
  }

  /** The agent has the message: it starts a turn or joins the one that runs, and the script can take it. */
  #deliver(message: SentMessage): void {
    const starts = this.#turn === 'none';
    this.calls.push({ method: 'send', ...message, turn: starts ? 'starts' : 'joins' });
    if (this.#sendWaiters.resolveNext(message)) {
      this.#awaitedSend = undefined;
      this.#turn = 'running';
      return;
    }
    this.#queue.push(message);
    if (starts) this.#turn = 'pending';
  }

  /**
   * Keep a message back while an interrupt is under way. This waits on the promise `interrupt()`
   * returned, from the moment the message is sent: whoever waited on that promise before runs
   * first. A bridge that waits for its interrupt and closes the session as soon as it resolves
   * therefore ends the session before the message is delivered, and the send rejects. A message
   * that such a bridge sends as soon as its interrupt resolves reaches the agent first and starts
   * the next turn, and the one kept back joins that turn. A message whose script has finished by
   * then is refused like one sent after the script finished.
   */
  async #heldBack(message: SentMessage): Promise<void> {
    this.#held.push(message);
    try {
      while (this.#interrupting !== undefined) await this.#interrupting.promise;
    } finally {
      this.#held.splice(this.#held.indexOf(message), 1);
    }
    if (this.ended) {
      throw new Error(this.#label(`the session ended before the agent had message ${message.id}`));
    }
    if (this.#scriptFinished) this.#misuse('send() after the script finished: nothing will answer it');
  }

  /**
   * The bridge does not send while a permission request is open: it answers the request instead.
   * An answer the bridge gave just before it sent takes a few promise turns to arrive here, so the
   * verdict is left for later: a request that has no answer by then makes the send a problem. A
   * request that is answered before then is not held against the send, whichever of the two came
   * first: the fake cannot tell an answer given just before the send from one given just after it.
   */
  #watchOpenRequests(message: SentMessage): void {
    const open = [...this.#deciding].map((pending) => pending.record);
    if (open.length === 0) return;
    this.#link.later(() => {
      const unanswered = open.filter((record) => !this.#answered.has(record));
      if (unanswered.length === 0) return;
      const ids = unanswered.map((record) => record.request.id).join(', ');
      this.#link.report(
        this.#label(
          `send() of message ${message.id} while permission request ${ids} was open: the bridge answers the request instead`,
        ),
      );
    });
  }

  /** The running turn is over. */
  #turnEnded(): void {
    if (this.#turn !== 'running') return;
    this.#turnInterrupted = false;
    if (this.duringTurn === 'join') this.#queue.length = 0;
    const leftOver = this.#queue[0];
    this.#turn = leftOver === undefined ? 'none' : 'pending';
    if (leftOver !== undefined) this.#listAsStarting(leftOver);
    this.#interruptOver();
  }

  /** A message the turn it joined left over starts the next turn, and is listed as that from now on. */
  #listAsStarting(message: SentMessage): void {
    for (const call of this.calls) {
      if (call.method === 'send' && call.id === message.id) call.turn = 'starts';
    }
  }

  /** Resolve the interrupt under way, if there is one. The messages it held back follow by themselves. */
  #interruptOver(): void {
    const interrupting = this.#interrupting;
    this.#interrupting = undefined;
    interrupting?.resolve();
  }

  /**
   * Resolves when the consumer has read every event emitted so far, or when waiting for that has
   * lost its point: the turn was interrupted or the session ended.
   */
  #consumerCaughtUp(): Promise<void> {
    return Promise.race([this.#stream.drained(), this.#interruptWaiters.wait()]).catch(() => {});
  }

  #ask(record: DecisionRecord, controller: AbortController): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const pending: PendingDecision = {
        record,
        interrupt: () => {
          this.#deciding.delete(pending);
          controller.abort();
          resolve({ kind: 'interrupted' });
        },
        abandon: (error) => {
          this.#deciding.delete(pending);
          record.outcome = 'abandoned';
          controller.abort();
          reject(error);
        },
      };
      this.#deciding.add(pending);
      this.#callHost(record.request, controller.signal).then(
        (decision) => {
          this.#deciding.delete(pending);
          this.#answered.add(record);
          if (isDecision(decision)) record.decision = decision;
          else this.#reportHost(record, 'answered with something that is not a decision');
          resolve({ kind: 'answered', decision });
        },
        (error: unknown) => {
          this.#deciding.delete(pending);
          this.#answered.add(record);
          this.#reportHost(record, `rejected: ${messageOf(error)}`);
          resolve({ kind: 'threw', error });
        },
      );
    });
  }

  /** Call the bridge. A synchronous throw counts as a rejection. */
  async #callHost(request: PermissionRequest, signal: AbortSignal): Promise<unknown> {
    return this.#host.decide(structuredClone(request), signal);
  }

  /** `DriverHost.decide` must not reject and must answer with a decision, also once the request is void. */
  #reportHost(record: DecisionRecord, failure: string): void {
    this.#link.report(this.#label(`host.decide for request ${record.request.id} ${failure}`));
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
    return { allow: false, message: UNDECIDED };
  }

  /** The session has ended: end the stream and unwind whatever the script and the bridge are waiting on. */
  #stop(): void {
    const ended = new SessionEnded(this.spec.sessionId);
    this.#turn = 'none';
    this.#turnInterrupted = false;
    this.#stream.end();
    this.#sendWaiters.rejectAll(ended);
    this.#interruptWaiters.rejectAll(ended);
    this.#modeWaiters.rejectAll(ended);
    this.#endWaiters.rejectAll(ended);
    for (const pending of [...this.#deciding]) pending.abandon(ended);
    this.#interruptOver();
  }

  /** For the script: once the session has ended, every call unwinds it. */
  #requireRunning(): void {
    if (this.ended) throw new SessionEnded(this.spec.sessionId);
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
  /** What `processGroups()` reports for sessions opened from now on, until their script says otherwise. */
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
  /**
   * Misuse of the driver and failed scripts, oldest first. A clean run leaves this empty. A message
   * sent while a permission request was open shows up one trip through the event loop after the
   * send, or when `assertClean()` is called.
   */
  readonly problems: string[] = [];

  readonly #scriptQueue: Script[] = [];
  readonly #openFailures: Error[] = [];
  /** Checks that wait for their moment; each runs once. */
  readonly #checks = new Set<() => void>();
  #script: Script | undefined;
  #freshSessions = 0;

  constructor(options: FakeDriverOptions = {}) {
    this.agent = options.agent ?? 'claude';
    this.setModeResult = options.setModeResult ?? (this.agent === 'claude' ? 'now' : 'next_turn');
    this.processGroups = checkedGroups(options.processGroups ?? []);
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

  /** Sessions that have not ended. */
  openSessions(): ScriptedSession[] {
    return this.sessions.filter((session) => !session.ended);
  }

  /** Fails when the driver was misused or a script failed. Call it at the end of every test. */
  assertClean(): void {
    for (const check of [...this.#checks]) check();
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
        later: (check) => this.#later(check),
      },
    });
    this.sessions.push(session);
    session.start(script);
    return session.port;
  }

  /** Run `check` once: after one trip through the event loop, or in `assertClean()` when that comes first. */
  #later(check: () => void): void {
    const once = (): void => {
      if (this.#checks.delete(once)) check();
    };
    this.#checks.add(once);
    setImmediate(once);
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

/** End the running turn as a driver does: report what it used, once, then `turn_end`. */
export function endTurn(
  session: ScriptedSession,
  outcome: TurnOutcome = 'completed',
  usage: Usage = DEFAULT_USAGE,
): void {
  session.emit({ type: 'usage', ...usage });
  session.emit({ type: 'turn_end', outcome });
}

/**
 * A script that runs `turn` once for every message that starts a turn, in order, until the session
 * ends. The agent session is announced when the first message arrives, as an agent process that
 * starts lazily does.
 *
 * A message the bridge sends while `turn` runs joins that turn: `turn` learns of it with
 * `nextSend()` or `takeJoined()` and decides what the agent does about it. A message `turn` has not
 * taken when it ends the turn gets no turn of its own, unless `duringTurn` is `own_turn`.
 *
 * A `nextSend()` wait that `turn` gave up, because it raced it against `interrupted()` and the
 * interrupt won, swallows nothing: the message that arrives in it once the turn has ended starts
 * the next turn of this script.
 */
export function eachSend(turn: Turn, options: { duringTurn?: DuringTurn } = {}): Script {
  return async (session) => {
    if (options.duringTurn !== undefined) session.duringTurn = options.duringTurn;
    let message = await session.nextSend();
    for (let index = 0; ; index += 1) {
      if (index === 0) session.announce();
      await turn(session, message, index);
      message = session.turnRunning ? startedMeanwhile(session, message) : await session.nextSend();
    }
  };
}

/**
 * The message that started the turn which runs although `turn` has returned from playing `played`:
 * the bridge sent it as soon as the turn of `played` had ended, and it went into a `nextSend()`
 * wait that `turn` had left open. Throws when there is no such message, because then the turn
 * that runs is still the one `turn` was to end.
 */
function startedMeanwhile(session: ScriptedSession, played: SentMessage): SentMessage {
  const starter = session.calls.findLast((call) => call.method === 'send' && call.turn === 'starts');
  if (starter?.method !== 'send' || starter.id === played.id) {
    throw new Error('eachSend: the turn returned without ending its turn with turn_end');
  }
  return { text: starter.text, id: starter.id };
}

/** One turn that answers with text and completes. */
export async function answerTurn(
  session: ScriptedSession,
  text: string,
  usage: Usage = DEFAULT_USAGE,
): Promise<void> {
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'text', text });
  endTurn(session, 'completed', usage);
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
    endTurn(session, 'interrupted');
    return 'interrupted';
  }
  if (decision.allow) write(request);
  session.emit({ type: 'step', id: request.id, phase: 'end', label: request.summary, ok: decision.allow });
  session.emit({
    type: 'text',
    text: decision.allow ? `Done: ${request.summary}` : `Not done: ${decision.message}`,
  });
  endTurn(session);
  return decision.allow ? 'allowed' : 'denied';
}

/** One turn that starts a step and then only ends when the bridge interrupts it. */
export async function interruptedTurn(session: ScriptedSession, label = 'Bash: sleep 600'): Promise<void> {
  const id = `long-${session.emitted.length + 1}`;
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'step', id, phase: 'start', label });
  await session.interrupted();
  session.emit({ type: 'step', id, phase: 'end', label, ok: false });
  endTurn(session, 'interrupted');
}

/**
 * One turn that starts a step and then never ends, whatever the bridge does: the agent hangs. An
 * interrupt of it stays under way until the session ends, by `close()` or by `giveUp()`.
 */
export async function stuckTurn(session: ScriptedSession, label = 'Bash: sleep 600'): Promise<never> {
  const id = `stuck-${session.emitted.length + 1}`;
  session.emit({ type: 'turn_start' });
  session.emit({ type: 'step', id, phase: 'start', label });
  return session.untilEnded();
}

/**
 * Every message gets a plain answer: fixed text, or text computed from the message. A message that
 * joins a turn before the turn has ended is answered in that turn.
 */
export function plainAnswer(
  answer: string | ((message: SentMessage) => string),
  usage: Usage = DEFAULT_USAGE,
): Script {
  const textFor = (message: SentMessage): string => (typeof answer === 'string' ? answer : answer(message));
  return eachSend(async (session, message) => {
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'text', text: textFor(message) });
    for (const joined of session.takeJoined()) session.emit({ type: 'text', text: textFor(joined) });
    endTurn(session, 'completed', usage);
  });
}

/**
 * Every message that starts a turn leads to one permission request, then to a write or to a report
 * of the refusal. From the second turn on the request id gets the turn number appended, because
 * ids are unique. A message that joins a turn leads to no request of its own.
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

/**
 * Every message that starts a turn starts a long turn that only an interrupt ends. A message that
 * joins the turn changes nothing about it.
 */
export function runsUntilInterrupted(label?: string): Script {
  return eachSend((session) => interruptedTurn(session, label));
}

/**
 * The first message starts a turn that never ends: the agent ignores an interrupt. The test ends
 * the wait with `ScriptedSession.giveUp()`, which plays the driver losing patience, or by closing
 * the session.
 */
export function ignoresInterrupt(label?: string): Script {
  return eachSend((session) => stuckTurn(session, label));
}

/**
 * Replay a recording: the n-th message the script takes plays the n-th list of events exactly as
 * given, including its `session` event if it has one. A list that ends with `turn_end` is one whole
 * turn, and a message that arrives while it is played joined that turn and plays nothing. A list
 * that leaves its turn open is continued by the next list, which the next message plays as it
 * joins the turn. A message beyond the recording fails the script.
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
