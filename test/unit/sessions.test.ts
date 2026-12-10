import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { OpenApproval } from '../../src/core/approvals.ts';
import { approvalSubject, denyMessage } from '../../src/core/approvals.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions, UploadOptions } from '../../src/core/outbox.ts';
import type { ChatEffect, Outbound, PresentContext } from '../../src/core/present.ts';
import { interruptedActivity, restartNotice } from '../../src/core/present.ts';
import type { OpenRefusal } from '../../src/core/render.ts';
import {
  ACTIONS,
  agentFailures,
  approvalResolved,
  cardMessage,
  notices,
  stoppedCard,
  withMention,
} from '../../src/core/render.ts';
import type {
  SessionContext,
  SessionEffect,
  SessionInput,
  SessionState,
  Stage,
} from '../../src/core/session.ts';
import type { Launch, OwnerInput, SessionRules, Sessions, SessionsDeps } from '../../src/core/sessions.ts';
import {
  APPROVAL_RETENTION_MS,
  AWAY_MS,
  BOOT_KEY,
  createSessions,
  GROUPS_AFTER_STEP_MS,
  GROUPS_POLL_MS,
  GROUPS_REFRESH_MS,
  HEARTBEAT_MS,
  RETENTION_EVERY_MS,
  SESSION_RETENTION_MS,
} from '../../src/core/sessions.ts';
import { startTurn } from '../../src/core/turn.ts';
import type {
  AgentEvent,
  ApprovalRecord,
  Card,
  Fence,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  PermissionDecision,
  PermissionRequest,
  SessionPhase,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import { USAGE_KEY, usageDay } from '../../src/core/usage.ts';
import type {
  AgentDriver,
  AgentSession,
  Clock,
  DriverHost,
  IdGen,
  PendingPost,
  PostTarget,
  SessionSpec,
  Store,
} from '../../src/ports.ts';
import { ChatError } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { FakeChat } from '../fakes/fake-chat.ts';
import type { ScriptedSession } from '../fakes/fake-driver.ts';
import {
  answerTurn,
  approvalTurn,
  eachSend,
  endTurn,
  FakeDriver,
  interruptedTurn,
  permissionRequest,
  stuckTurn,
} from '../fakes/fake-driver.ts';
import { FakeAwake, FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- fixtures

/** No test may hang: every wait in here is driven by the test. */
const SUITE = { timeout: 10_000 };

const CHANNEL = 'C0000000002';
const OWNER = 'U0000000001';
const MACHINE = 'test-machine';
const MODEL = 'test-model';

/** Process groups above any real process id: nothing here is ever signalled, and nothing could be. */
const GROUP = 2_000_000_001;
const OTHER_GROUP = 2_000_000_002;

const DAY_MS = 24 * 60 * 60 * 1000;

const LIMITS: SessionsDeps['limits'] = {
  idleCloseMs: 600_000,
  approvalReminderMs: 300_000,
  approvalTtlMs: 1_800_000,
  turnTimeoutMs: 3_600_000,
  mentionAfterMs: 60_000,
  dailyTokenCap: 1_000_000,
  maxRunningTurns: 2,
  openTimeoutMs: 60_000,
  closeTimeoutMs: 45_000,
};

const FENCE: Fence = {
  cwd: '/work/project',
  allowWrite: [],
  allowedDomains: [],
  protectedPaths: [],
  secretNames: ['.env'],
};

/** Build values the types forbid, the way a careless caller or a broken driver could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

function only<T>(list: readonly T[]): T {
  assert.equal(list.length, 1, `expected exactly one, got ${list.length}`);
  return list[0] as T;
}

function card(text: string): Card {
  return { fallback: text, lines: [text] };
}

function cardOf(text: string): Outgoing {
  return { kind: 'card', card: card(text) };
}

/** The text of a message the tests' presentation made. */
function textOf(message: Outgoing): string {
  return message.kind === 'card' ? message.card.fallback : message.text;
}

// ----------------------------------------------------------------------------- an outbox for the tests

type OutboxCall =
  | { op: 'post'; to: PostTarget; message: Outgoing; options: PostOptions }
  | {
      op: 'upload';
      to: PostTarget;
      file: { name: string; content: string; title?: string };
      options: UploadOptions;
    }
  | {
      op: 'update';
      ref: MessageRef;
      message: Outgoing;
      thread: PostTarget | undefined;
      options: UpdateOptions;
    }
  | { op: 'activity'; key: string; to: PostTarget; card: Card }
  | { op: 'endActivity'; key: string; card: Card };

/** The activity message of one key in the stand-in outbox. */
type StubActivity = {
  to: PostTarget;
  /** Where the message is; undefined when its post was given up. */
  ref: Promise<MessageRef | undefined>;
  /** The same, from the moment the post is back. */
  place: MessageRef | undefined;
  /** Settles when the edit handed in last has been made. */
  last: Promise<void>;
};

/**
 * An `Outbox` that makes one attempt for everything it is handed, at once, through the fake chat.
 *
 * The real outbox is built next to the runner, and what the runner promises about it is small:
 * which call it makes for which effect, inside which write, and what it does with the answer. This
 * stand-in keeps to the part of the `Outbox` contract those promises rest on: a durable item is put
 * into the store when it is handed in and removed when it was sent or given up, a post answers
 * with a `Delivery`, an activity message is posted once and edited afterwards. A durable
 * replacement, and the last state of an activity message that exists, are stored with the place
 * of the message they change, and `recover()` sends what a previous run left in the store. It
 * knows no pace and no retry: a call the chat refuses is given up (`gone` as `gone`, anything
 * else as `rejected`, a failed attachment as `attachment`).
 *
 * A test can look at every call, be called back at the start of each (to hand in an input from
 * inside an effect), and hold everything back, which plays a chat service that does not answer:
 * what is held back does not keep `idle()` from resolving, as a request that waits for the clock
 * does not.
 */
class StubOutbox implements Outbox {
  /** Every call, oldest first. */
  readonly calls: OutboxCall[] = [];
  /** Called at the start of every call, before anything is stored or sent. */
  onCall: ((call: OutboxCall) => void) | undefined;
  /** While true, every post and upload answers `stopped` and sends nothing. */
  stopped = false;
  /** How often `idle()` was called. */
  idleCalls = 0;

  readonly #chat: FakeChat;
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #activities = new Map<string, StubActivity>();
  readonly #idleWaiters: (() => void)[] = [];
  readonly #drainWaiters: (() => void)[] = [];
  readonly #journal: string[];
  #gate: PromiseWithResolvers<void> | undefined;
  #flying = 0;
  /** What is held back and has not started. */
  #waiting = 0;
  #kept = 0;

  /** @param journal Gets a line for every call, in the order the calls are made. */
  constructor(chat: FakeChat, store: Store, clock: Clock, journal: string[]) {
    this.#chat = chat;
    this.#store = store;
    this.#clock = clock;
    this.#journal = journal;
  }

  /** Keep everything that is handed in from now on from being sent, until `release()`. */
  hold(): void {
    this.#gate ??= Promise.withResolvers<void>();
  }

  release(): void {
    const gate = this.#gate;
    this.#gate = undefined;
    gate?.resolve();
  }

  /** The posts so far, as the text of their message. */
  posts(): string[] {
    return this.calls.flatMap((call) => (call.op === 'post' ? [textOf(call.message)] : []));
  }

  post(to: PostTarget, message: Outgoing, options: PostOptions = {}): Promise<Delivery> {
    const call: OutboxCall = { op: 'post', to, message, options };
    this.#called(call);
    if (this.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
    const kept = options.durable === true ? this.#keep(to, message, options) : undefined;
    return this.#fly(async (): Promise<Delivery> => {
      try {
        if (options.attachment !== undefined) {
          try {
            await this.#chat.upload(to, options.attachment);
          } catch (error) {
            // A place that is gone ends the item as `gone`, whichever of its requests found it so.
            const gone = error instanceof ChatError && error.code === 'gone';
            return { ok: false, reason: gone ? 'gone' : 'attachment' };
          }
        }
        for (const candidate of [message, ...(options.alternatives ?? [])]) {
          try {
            return { ok: true, ref: await this.#chat.post(to, candidate) };
          } catch (error) {
            if (error instanceof ChatError && error.code === 'gone') return { ok: false, reason: 'gone' };
          }
        }
        return { ok: false, reason: 'rejected' };
      } finally {
        this.#forget(kept);
      }
    });
  }

  upload(
    to: PostTarget,
    file: { name: string; content: string; title?: string },
    options: UploadOptions = {},
  ): Promise<Delivery> {
    const call: OutboxCall = { op: 'upload', to, file, options };
    this.#called(call);
    if (this.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
    const kept = options.durable === true ? this.#keep(to, { kind: 'file', file }, options) : undefined;
    return this.#fly(async (): Promise<Delivery> => {
      try {
        await this.#chat.upload(to, file);
        return { ok: true };
      } catch (error) {
        if (error instanceof ChatError && error.code === 'gone') return { ok: false, reason: 'gone' };
        for (const message of options.fallback ?? []) await this.#chat.post(to, message).catch(() => {});
        return { ok: false, reason: 'rejected' };
      } finally {
        this.#forget(kept);
      }
    });
  }

  update(
    ref: MessageRef,
    message: Outgoing,
    thread?: PostTarget,
    options: UpdateOptions = {},
  ): Promise<boolean> {
    const call: OutboxCall = { op: 'update', ref, message, thread, options };
    this.#called(call);
    const to = thread ?? { channel: ref.channel };
    const kept = options.durable === true ? this.#keep(to, message, { replaces: ref }) : undefined;
    return this.#fly(() =>
      this.#chat
        .update(ref, message)
        .then(
          () => true,
          () => false,
        )
        .finally(() => this.#forget(kept)),
    );
  }

  react(): void {}

  activity(key: string, to: PostTarget, shown: Card): Promise<MessageRef | undefined> {
    const call: OutboxCall = { op: 'activity', key, to, card: shown };
    this.#called(call);
    const known = this.#activities.get(key);
    if (known !== undefined) {
      known.last = known.last.then(() => this.#edit(known.ref, shown));
      return known.ref;
    }
    const ref = this.#fly(() =>
      this.#chat.post(to, { kind: 'card', card: shown }).then(
        (posted) => posted,
        () => undefined,
      ),
    );
    const activity: StubActivity = {
      to,
      ref,
      place: undefined,
      last: ref.then((posted) => {
        activity.place = posted;
      }),
    };
    this.#activities.set(key, activity);
    return ref;
  }

  endActivity(key: string, shown: Card): Promise<void> {
    const call: OutboxCall = { op: 'endActivity', key, card: shown };
    this.#called(call);
    const known = this.#activities.get(key);
    if (known === undefined) return Promise.resolve();
    this.#activities.delete(key);
    const message: Outgoing = { kind: 'card', card: shown };
    // The last state of a message that exists is an edit of it, also for the run that finds it in the store.
    const kept = this.#keep(known.to, message, known.place === undefined ? {} : { replaces: known.place });
    return known.last.then(() => this.#edit(known.ref, shown)).finally(() => this.#forget(kept));
  }

  /**
   * Send what a previous run left in the store, in the order the store lists it and one item
   * after the other: a replacement as an edit of the message it names, a file as a file, anything
   * else as a post. Each gets one attempt and is removed from the store whatever came of it.
   */
  recover(): void {
    let left: PendingPost[];
    try {
      left = this.#store.listPendingPosts();
    } catch {
      return;
    }
    for (const post of left) {
      // The ids of this run go on behind those of the run before: no new item takes the id of one that is still stored.
      const number = Number(/^kept-(\d+)$/.exec(post.id)?.[1]);
      if (number > this.#kept) this.#kept = number;
    }
    void this.#fly(async () => {
      for (const post of left) {
        const { item, replaces } = post;
        const sent =
          item.kind === 'file'
            ? this.#chat.upload(post.to, item.file)
            : replaces === undefined
              ? this.#chat.post(post.to, item)
              : this.#chat.update(replaces, item);
        await sent.catch(() => {});
        this.#forget(post.id);
      }
    });
  }

  idle(): Promise<void> {
    this.idleCalls += 1;
    if (this.#flying === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /** Unlike `idle()` it also waits for what is held back. The runner never asks for it. */
  drained(): Promise<void> {
    if (this.stopped || this.#flying + this.#waiting === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#drainWaiters.push(resolve);
    });
  }

  stop(): void {
    this.stopped = true;
    for (const waiter of [...this.#idleWaiters.splice(0), ...this.#drainWaiters.splice(0)]) waiter();
  }

  #called(call: OutboxCall): void {
    const what = call.op === 'post' || call.op === 'update' ? `${call.op} ${textOf(call.message)}` : call.op;
    this.calls.push(call);
    this.#journal.push(`outbox ${what}`);
    this.onCall?.(call);
  }

  async #edit(place: Promise<MessageRef | undefined>, shown: Card): Promise<void> {
    const ref = await place;
    if (ref === undefined) return;
    await this.#fly(() => this.#chat.update(ref, { kind: 'card', card: shown }).catch(() => {}));
  }

  /** Put a durable item into the store, as the outbox does at the moment it is handed one. */
  #keep(
    to: PostTarget,
    item: PendingPost['item'],
    options: { alternatives?: readonly Outgoing[]; sessionId?: string; replaces?: MessageRef },
  ): string | undefined {
    this.#kept += 1;
    const post: PendingPost = { id: `kept-${this.#kept}`, to, item, createdAt: this.#clock.now() };
    if (options.replaces !== undefined) post.replaces = options.replaces;
    if (options.alternatives !== undefined && options.alternatives.length > 0) {
      post.alternatives = [...options.alternatives];
    }
    if (options.sessionId !== undefined) post.sessionId = options.sessionId;
    try {
      this.#store.putPendingPost(post);
      return post.id;
    } catch {
      return undefined;
    }
  }

  #forget(id: string | undefined): void {
    if (id === undefined) return;
    try {
      this.#store.removePendingPost(id);
    } catch {
      // The store is failing; the item was sent all the same.
    }
  }

  async #fly<T>(run: () => Promise<T>): Promise<T> {
    // What is held back waits like a request that waits for the clock: it is not in flight.
    this.#waiting += 1;
    try {
      while (this.#gate !== undefined) await this.#gate.promise;
    } finally {
      this.#waiting -= 1;
    }
    this.#flying += 1;
    try {
      return await run();
    } finally {
      this.#flying -= 1;
      if (this.#flying === 0) for (const waiter of this.#idleWaiters.splice(0)) waiter();
      if (this.#flying + this.#waiting === 0) for (const waiter of this.#drainWaiters.splice(0)) waiter();
    }
  }
}

// ----------------------------------------------------------------------------- scripted rules

/** What a scripted rule answers an input with. Whatever it leaves out stays as it was. */
type Step = {
  stage?: Stage;
  record?: Partial<SessionRecord>;
  /** True begins a turn, false ends it. */
  turn?: boolean;
  approvals?: OpenApproval[];
  effects?: SessionEffect[];
};

type Handler<Type extends SessionInput['type']> = (
  input: Extract<SessionInput, { type: Type }>,
  state: SessionState,
  ctx: SessionContext,
  // biome-ignore lint/suspicious/noConfusingVoidType: a rule that changes nothing returns nothing.
) => Step | undefined | void;

/** The rules of a test: what to do for an input of each type. A type without a rule changes nothing. */
type Script = { [Type in SessionInput['type']]?: Handler<Type> };

/** One input as the rules saw it. */
type Applied = {
  id: string;
  input: SessionInput;
  /** The input in a few words, for assertions. */
  label: string;
  at: number;
  /** The stage the session was in when the input arrived. */
  stage: Stage;
  tokensToday: number;
  /** How many calls the outbox had seen when the input was applied. */
  outboxCalls: number;
};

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

/** A slot in a few words. It never throws: a slot the types rule out must show up in a test, not vanish. */
function slotLabel(slot: unknown): string {
  if (typeof slot === 'string') return slot;
  const approval =
    typeof slot === 'object' && slot !== null ? (slot as { approval?: unknown }).approval : undefined;
  return typeof approval === 'string' ? approval : `no slot (${String(slot)})`;
}

function labelOf(input: SessionInput): string {
  switch (input.type) {
    case 'agent':
      return `agent:${input.event.type}`;
    case 'timer':
      return `timer:${input.name}`;
    case 'slot':
      return input.granted ? 'slot:granted' : `slot:${input.position}`;
    case 'posted':
    case 'post_failed':
      return `${input.type}:${slotLabel(input.slot)}`;
    case 'stop':
      return `stop:${input.reason}`;
    case 'wake':
      return `wake:${input.awayMs}`;
    case 'permission':
    case 'permission_void':
      return `${input.type}:${input.callId}`;
    case 'groups':
      return `groups:${input.groups.join('+')}@${input.readAt}`;
    case 'message':
    case 'begin':
      return `${input.type}:${input.message.id}`;
    case 'send_failed':
      return `send_failed:${input.id}`;
    case 'mode_applied':
      return `mode_applied:${input.when}`;
    case 'set_mode':
      return `set_mode:${input.mode}`;
    default:
      return input.type;
  }
}

/** The state a scripted session starts in: at rest, as `initialState` promises, whatever the record says. */
function stateOf(record: SessionRecord): SessionState {
  const state = {
    record,
    stage: record.phase === 'failed' ? 'failed' : 'dormant',
    agent: 'none',
    slot: 'none',
    approvals: [],
    activity: false,
    decidedEarly: [],
  };
  return state as SessionState;
}

function nextState(state: SessionState, step: Step, now: number): SessionState {
  const stage = step.stage ?? state.stage;
  const next: SessionState = {
    ...state,
    stage,
    record: { ...state.record, ...step.record, phase: PHASES[stage] },
  };
  if (step.approvals !== undefined) next.approvals = step.approvals;
  if (step.turn === true) next.turn = startTurn(now);
  if (step.turn === false) delete next.turn;
  return next;
}

/** How the tests' presentation shows an effect: one small card for each, named after what it is. */
function shown(effect: ChatEffect, state: SessionState): Outbound[] {
  switch (effect.type) {
    case 'say': {
      const post: Outbound = {
        op: 'post',
        message: cardOf(`say ${effect.what.kind}`),
        alternatives: [],
        durable: effect.durable,
      };
      if (effect.slot !== undefined) post.slot = effect.slot;
      return [post];
    }
    case 'redraw_control': {
      const { controlTs, thread } = state.record;
      if (controlTs === undefined) return [];
      const ref = { channel: thread.channel, ts: controlTs };
      // Kept across a restart, as `present.ts` keeps the control card that is drawn again.
      return [{ op: 'update', ref, message: cardOf('control'), durable: true }];
    }
    case 'approval_outcome':
      // Kept across a restart, as `present.ts` keeps the line that replaces the card of a decided approval.
      return effect.refs.map((ref) => ({
        op: 'update',
        ref,
        message: cardOf(`approval ${effect.state}`),
        durable: true,
      }));
    case 'activity':
      return [{ op: 'activity', card: card(`activity ${state.stage}`) }];
    case 'activity_done':
      return [{ op: 'activity_done', card: card('activity done') }];
  }
}

// ----------------------------------------------------------------------------- effects in few words

const fx = {
  say(
    kind = 'busy',
    options: { durable?: boolean; slot?: 'control' | { approval: string } } = {},
  ): SessionEffect {
    const effect: SessionEffect = {
      type: 'say',
      what: untyped({ kind }),
      durable: options.durable ?? false,
      mention: false,
    };
    if (options.slot !== undefined) effect.slot = options.slot;
    return effect;
  },
  timer(name: 'idle' | 'turn' | 'tick', ms: number | null): SessionEffect {
    return { type: 'timer', name, ms };
  },
  permit(callId: string, decision: PermissionDecision, subjectHash?: string): SessionEffect {
    const effect: SessionEffect = { type: 'permit', callId, decision };
    if (subjectHash !== undefined) effect.subjectHash = subjectHash;
    return effect;
  },
  slotRequest: { type: 'slot_request' } as SessionEffect,
  slotRelease: { type: 'slot_release' } as SessionEffect,
  open: { type: 'agent_open' } as SessionEffect,
  close: { type: 'agent_close' } as SessionEffect,
  stop: { type: 'agent_stop' } as SessionEffect,
  activity: { type: 'activity' } as SessionEffect,
  activityDone: { type: 'activity_done', ended: 'cancelled' } as SessionEffect,
};

/**
 * Rules that take a session through its usual life with as little as the runner needs: a message
 * asks for a slot, a grant opens the agent, the agent takes the waiting messages, and its end
 * gives the slot back. A test replaces or adds what it is about.
 */
function lifecycle(): Script {
  return {
    begin: (input) => ({
      stage: 'queued',
      record: { waiting: [input.message] },
      effects: [fx.slotRequest],
    }),
    message: (input, state) => {
      if (state.stage === 'idle' || state.stage === 'running') {
        return { stage: 'running', turn: true, effects: [{ type: 'agent_send', message: input.message }] };
      }
      const waiting = [...state.record.waiting, input.message];
      if (state.stage === 'dormant')
        return { stage: 'queued', record: { waiting }, effects: [fx.slotRequest] };
      return { record: { waiting } };
    },
    slot: (input, state) => {
      if (!input.granted) return {};
      if (state.stage !== 'queued') return { effects: [fx.slotRelease] };
      const effect: SessionEffect = { type: 'agent_open' };
      if (state.record.agentSessionId !== undefined) effect.resume = state.record.agentSessionId;
      return { stage: 'opening', effects: [effect] };
    },
    opened: (_input, state) => ({
      stage: state.record.waiting.length > 0 ? 'running' : 'idle',
      turn: state.record.waiting.length > 0,
      record: { waiting: [] },
      effects: state.record.waiting.map((message): SessionEffect => ({ type: 'agent_send', message })),
    }),
    open_failed: () => ({ stage: 'dormant', effects: [fx.slotRelease] }),
    agent: (input) => {
      if (input.event.type === 'session') return { record: { agentSessionId: input.event.agentSessionId } };
      if (input.event.type === 'turn_start') return { stage: 'running', turn: true };
      if (input.event.type === 'turn_end') return { stage: 'idle', turn: false };
      if (input.event.type === 'fatal') return { stage: 'closing', turn: false };
      return {};
    },
    agent_ended: (_input, state) => {
      const again = state.record.waiting.length > 0;
      return {
        stage: again ? 'queued' : 'dormant',
        turn: false,
        approvals: [],
        record: { processGroups: [], processGroupsAt: undefined },
        effects: again ? [fx.slotRelease, fx.slotRequest] : [fx.slotRelease],
      };
    },
    stop: (_input, state) => {
      if (state.stage === 'running') return { stage: 'closing', effects: [fx.stop] };
      if (state.stage === 'idle') return { stage: 'closing', effects: [fx.close] };
      if (state.stage === 'queued') {
        return { stage: 'dormant', record: { waiting: [] }, effects: [fx.slotRelease] };
      }
      return {};
    },
    evict: (_input, state) => (state.stage === 'idle' ? { stage: 'closing', effects: [fx.close] } : {}),
    groups: (input) => ({ record: { processGroups: input.groups, processGroupsAt: input.readAt } }),
  };
}

// ----------------------------------------------------------------------------- the harness

type LogEntry = { level: 'info' | 'warn' | 'error'; message: string; fields: Record<string, unknown> };

/** A store that says when a session is written and how often one is read. */
class WatchedStore extends MemoryStore {
  /** `put <id> <phase>` for every session record that is put, oldest first. */
  readonly journal: string[];
  /** How often `getSession` was called. */
  sessionReads = 0;

  constructor(clock: ManualClock, journal: string[]) {
    super(clock);
    this.journal = journal;
  }

  override getSession(id: string): SessionRecord | undefined {
    this.sessionReads += 1;
    return super.getSession(id);
  }

  override putSession(record: SessionRecord): void {
    super.putSession(record);
    this.journal.push(`put ${record.id} ${record.phase}`);
  }
}

class WatchedProcesses extends FakeProcesses {
  readonly journal: string[];
  /** While set, a kill is asked for and does not answer until it resolves. */
  gate: Promise<void> | undefined;
  /** When set, `bootId()` rejects with it. */
  bootIdFailure: Error | undefined;

  constructor(journal: string[]) {
    super();
    this.journal = journal;
  }

  override async killGroups(groups: readonly number[], startedBefore: number): Promise<number[]> {
    this.journal.push(`kill ${groups.join('+')}`);
    if (this.gate !== undefined) await this.gate;
    return super.killGroups(groups, startedBefore);
  }

  override async bootId(): Promise<string | undefined> {
    if (this.bootIdFailure !== undefined) throw this.bootIdFailure;
    return super.bootId();
  }
}

class WatchedDriver extends FakeDriver {
  journal: string[] = [];

  override async open(spec: SessionSpec, host: DriverHost): Promise<AgentSession> {
    this.journal.push(`open ${spec.sessionId}`);
    return super.open(spec, host);
  }
}

type HarnessOptions = {
  limits?: Partial<SessionsDeps['limits']>;
  autoAvailable?: boolean;
  /** The drivers of the machine; the scripted claude driver by default. */
  drivers?: SessionsDeps['drivers'];
  launch?: (record: SessionRecord) => Launch;
  judge?: SessionsDeps['judge'];
  /** A clock to hand to the runner in place of the manual one, which it wraps. */
  clock?: (clock: ManualClock) => Clock;
  /** A store to hand to the runner in place of the watched one, which it wraps. */
  store?: (store: WatchedStore) => Store;
  /** The ids the runner is handed; a counter by default. */
  ids?: IdGen;
  /** The digest the runner is handed; the text in brackets by default. */
  digest?: SessionsDeps['digest'];
  /** A logger to hand to the runner in place of the one that fills `logs`, which it wraps. */
  logger?: (logger: SessionsDeps['logger']) => SessionsDeps['logger'];
  awake?: boolean;
  /** False hands the runner no rules: it then runs those of `session.ts` and `present.ts`. */
  scripted?: boolean;
  /**
   * The run that went away before this one starts. The harness has the chat, the store and the
   * journal of that run, as the next run of the bridge finds them, and everything else of its own.
   */
  after?: Harness;
};

type Harness = {
  clock: ManualClock;
  store: WatchedStore;
  chat: FakeChat;
  outbox: StubOutbox;
  driver: WatchedDriver;
  processes: WatchedProcesses;
  awake: FakeAwake;
  logs: LogEntry[];
  sessions: Sessions;
  /** The rules in force; a test assigns to it. */
  script: Script;
  /** How an effect is presented, when a test wants more than one small card. */
  present:
    | ((effect: ChatEffect, state: SessionState, ctx: PresentContext) => Outbound[] | undefined)
    | undefined;
  /** Every input the rules saw, oldest first. */
  applied: Applied[];
  /** What happened in which order, across the fakes: inputs, writes of sessions, kills, opens, calls of the outbox. */
  journal: string[];
  /** The records `launch` was asked about, oldest first. */
  launched: SessionRecord[];
  /** The labels of the inputs one session saw, oldest first. */
  inputs(id: string): string[];
  /** A record for a new session in a thread of its own, whose first message exists in the chat. */
  record(id: string, overrides?: Partial<SessionRecord>): SessionRecord;
  /** Begin a session with one message. */
  begin(id: string, overrides?: Partial<SessionRecord>): SessionRecord;
  message(id: string, messageId: string): boolean;
  /** The scripted agent of a session. */
  agent(id: string): ScriptedSession;
  /** Wait until the runner is quiet. */
  quiet(): Promise<void>;
  /** Fail when a fake recorded something the bridge must not do. Asked of every harness when its test ends. */
  assertClean(): void;
};

/** The harnesses of the test that is running. */
const inUse: Harness[] = [];

// No test ends without its fakes being asked what they wrote down: a message that must not be
// sent, a driver that was misused, a kill the real port would not have carried out.
afterEach(() => {
  for (const h of inUse.splice(0)) h.assertClean();
});

function harness(options: HarnessOptions = {}): Harness {
  const clock = new ManualClock();
  const journal: string[] = options.after?.journal ?? [];
  const store = options.after?.store ?? new WatchedStore(clock, journal);
  const chat = options.after?.chat ?? new FakeChat(clock, OWNER);
  const outbox = new StubOutbox(chat, store, clock, journal);
  const driver = new WatchedDriver();
  driver.journal = journal;
  // An agent that does nothing by itself: the test plays it from outside.
  driver.script((session) => session.untilEnded());
  const processes = new WatchedProcesses(journal);
  const awake = new FakeAwake();
  const logs: LogEntry[] = [];
  const applied: Applied[] = [];
  const launched: SessionRecord[] = [];
  const logger = Object.fromEntries(
    (['info', 'warn', 'error'] as const).map((level) => [
      level,
      (message: string, fields: Record<string, unknown> = {}) => logs.push({ level, message, fields }),
    ]),
  ) as unknown as SessionsDeps['logger'];

  const h: Harness = {
    clock,
    store,
    chat,
    outbox,
    driver,
    processes,
    awake,
    logs,
    applied,
    journal,
    launched,
    script: {},
    present: undefined,
    sessions: untyped(undefined),
    inputs: (id) => applied.filter((entry) => entry.id === id).map((entry) => entry.label),
    record: (id, overrides = {}) => {
      const root = chat.userMessage({ channel: CHANNEL }, `task of ${id}`);
      return {
        id,
        thread: { channel: CHANNEL, threadTs: root.ts },
        agent: 'claude',
        cwd: FENCE.cwd,
        mode: 'ask',
        phase: 'dormant',
        title: `task of ${id}`,
        waiting: [],
        createdAt: clock.now(),
        activeAt: clock.now(),
        processGroups: [],
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        ...overrides,
      };
    },
    begin: (id, overrides) => {
      const record = h.record(id, overrides);
      h.sessions.begin(record, { id: `${id}-m1`, text: `first message of ${id}` });
      return record;
    },
    message: (id, messageId) =>
      h.sessions.deliver(id, { type: 'message', message: { id: messageId, text: `text of ${messageId}` } }),
    agent: (id) => driver.session(id),
    quiet: () => h.sessions.settled(),
    assertClean: () => {
      chat.assertClean();
      driver.assertClean();
      processes.assertClean();
    },
  };

  const rules: SessionRules = {
    initialState: stateOf,
    reduce: (state, input, ctx) => {
      applied.push({
        id: state.record.id,
        input,
        label: labelOf(input),
        at: ctx.now,
        stage: state.stage,
        tokensToday: ctx.tokensToday,
        outboxCalls: outbox.calls.length,
      });
      journal.push(`${state.record.id} ${labelOf(input)}`);
      const handler = h.script[input.type] as Handler<SessionInput['type']> | undefined;
      const step = handler?.(input, state, ctx) ?? {};
      return { state: nextState(state, step, ctx.now), effects: step.effects ?? [] };
    },
    present: (effect, state, ctx) => h.present?.(effect, state, ctx) ?? shown(effect, state),
    restartNotice: (_state, _ctx, what) => [
      {
        op: 'post',
        message: cardOf(`restart cut=${what.cut} undelivered=${what.undelivered}`),
        alternatives: [],
        durable: false,
      },
    ],
    interruptedActivity: () => card('activity interrupted'),
  };

  inUse.push(h);
  h.sessions = createSessions({
    drivers: options.drivers ?? { claude: driver },
    outbox,
    store: options.store?.(store) ?? store,
    clock: options.clock?.(clock) ?? clock,
    ids: options.ids ?? new CounterIds(),
    logger: options.logger?.(logger) ?? logger,
    processes,
    ...(options.awake === false ? {} : { awake }),
    machine: MACHINE,
    home: '/work/home',
    ownerUserId: OWNER,
    limits: { ...LIMITS, ...options.limits },
    autoAvailable: options.autoAvailable ?? true,
    launch:
      options.launch ??
      ((launchedFor) => {
        launched.push(launchedFor);
        return {
          fence: { ...FENCE, cwd: launchedFor.cwd },
          model: MODEL,
          effort: 'high',
          instructions: 'answer briefly',
          env: { HOME: '/work/home', BRIDGE_SECRET: 'env-value-that-must-not-be-logged' },
        };
      }),
    judge: options.judge ?? (() => ({ verdict: 'ask', rule: 'edit' })),
    digest: options.digest ?? ((text) => `digest(${text})`),
    ...(options.scripted === false ? {} : { rules }),
  });
  return h;
}

/** Take a session through its usual life until its agent is open and has its first message. */
async function opened(h: Harness, id: string, overrides?: Partial<SessionRecord>): Promise<ScriptedSession> {
  h.begin(id, overrides);
  await h.quiet();
  return h.agent(id);
}

/** What each write of a store changed, as `op key` for every change: one list for each write. */
function written(store: MemoryStore, from = 0): string[][] {
  return store.writes.slice(from).map((write) => write.changes.map((change) => `${change.op} ${change.key}`));
}

/** What a session hears when the runner itself did not open its agent: the line `render.ts` has for the reason. */
function refused(reason: OpenRefusal): SessionInput {
  return { type: 'open_failed', message: agentFailures.open(reason) };
}

/** What a driver throws when it cannot start its agent: words for a log, with a path of the machine. */
const DRIVER_WORDS = 'spawn /opt/agents/bin/claude ENOENT: the binary is not where the driver looks for it';

/** An error of a kind of its own, as a driver may throw one. */
class SpawnError extends Error {
  override name = 'SpawnError';
}

/** The words of `DRIVER_WORDS` that `value` holds, wherever they stand in it. */
function driverWordsIn(value: unknown): string[] {
  const text = JSON.stringify(value);
  return DRIVER_WORDS.split(' ').filter((word) => word.length > 4 && text.includes(word));
}

/** A driver that opens no agent: a call of its `open` runs the function given here. */
function refusing(open: () => Promise<AgentSession>): AgentDriver {
  return { agent: 'claude', unsandboxed: true, open };
}

function approvalRecord(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'apr-1',
    sessionId: 's-1',
    requestId: 'req-1',
    subjectHash: 'hash-1',
    summary: 'Write notes.txt',
    offers: ['approve', 'deny'],
    state: 'pending',
    createdAt: CLOCK_EPOCH_MS,
    ...overrides,
  };
}

// ----------------------------------------------------------------------------- applying an input

describe('sessions: applying an input', SUITE, () => {
  it('applies the first message before begin returns: the rules, the store and the start of every effect', () => {
    const h = harness();
    h.script.begin = (input) => ({
      stage: 'queued',
      record: { waiting: [input.message] },
      effects: [fx.say('control'), fx.timer('turn', 5000)],
    });
    const before = h.clock.pending();
    const record = h.begin('s-1');

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
    assert.deepEqual(h.store.getSession('s-1'), {
      ...record,
      phase: 'queued',
      waiting: [{ id: 's-1-m1', text: 'first message of s-1' }],
    });
    assert.deepEqual(h.outbox.posts(), ['say control']);
    assert.ok(h.clock.pending() > before, 'the timer was started');
  });

  it('applies an input that is delivered before deliver returns', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => ({ record: { title: input.message.text }, effects: [fx.say('busy')] });
    h.begin('s-1');

    assert.equal(h.message('s-1', 'm-2'), true);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'message:m-2']);
    assert.equal(h.store.getSession('s-1')?.title, 'text of m-2');
    assert.deepEqual(h.outbox.posts(), ['say busy']);
    await h.quiet();
  });

  it('applies the inputs of one session in the order they were handed in, each with the state the one before left', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', record: { title: '' } });
    h.script.message = (input, state) => ({ record: { title: `${state.record.title}${input.message.id} ` } });
    h.begin('s-1');

    for (const id of ['a', 'b', 'c', 'd']) h.message('s-1', id);

    assert.deepEqual(h.inputs('s-1').slice(1), ['message:a', 'message:b', 'message:c', 'message:d']);
    assert.equal(h.sessions.get('s-1')?.title, 'a b c d ');
  });

  it('makes an input that is handed in while another of its session is being applied wait its turn', async () => {
    const h = harness();
    const seenInside: string[][] = [];
    let delivered: boolean | undefined;
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('first'), fx.say('second')] });
    h.script.message = () => ({ effects: [fx.say('third')] });
    h.outbox.onCall = (call) => {
      if (call.op !== 'post' || textOf(call.message) !== 'say first') return;
      // The first effect of `begin` hands in a message; `begin` has an effect still to start.
      delivered = h.message('s-1', 'm-2');
      seenInside.push(h.inputs('s-1'));
    };

    h.begin('s-1');

    assert.equal(delivered, true);
    assert.deepEqual(seenInside, [['begin:s-1-m1']], 'the message was not applied inside the effect');
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'message:m-2']);
    assert.deepEqual(h.outbox.posts(), ['say first', 'say second', 'say third']);
    await h.quiet();
  });

  it('keeps the order when a timer of no delay fires inside the effect that started it', () => {
    // A clock that runs a timer of no delay at once, inside `after`.
    const h = harness({
      clock: (manual) => ({
        now: () => manual.now(),
        soon: (fn) => manual.soon(fn),
        after: (ms, fn) => {
          if (ms > 0) return manual.after(ms, fn);
          fn();
          return () => {};
        },
      }),
    });
    h.script.begin = () => ({ stage: 'queued', effects: [fx.timer('turn', 0), fx.say('after the timer')] });
    h.script.timer = () => ({ effects: [fx.say('from the timer')] });

    h.begin('s-1');

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'timer:turn']);
    assert.deepEqual(h.outbox.posts(), ['say after the timer', 'say from the timer']);
  });

  it('keeps the order when an effect is answered at once', () => {
    const h = harness();
    // Nothing is open, so the send fails inside the effect, and so does the open without a slot.
    h.script.begin = () => ({
      stage: 'queued',
      effects: [
        { type: 'agent_send', message: { id: 'm-9', text: 'nobody listens' } },
        fx.open,
        fx.say('last'),
      ],
    });
    h.script.send_failed = () => ({ effects: [fx.say('send failed')] });
    h.script.open_failed = () => ({ effects: [fx.say('open failed')] });

    h.begin('s-1');

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'send_failed:m-9', 'open_failed']);
    assert.deepEqual(h.outbox.posts(), ['say last', 'say send failed', 'say open failed']);
  });

  it('awaits no effect before the next input: a post that does not get through keeps no stop from being applied', async () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [fx.say('answer', { durable: true, slot: 'control' })],
    });
    h.script.stop = () => ({ stage: 'dormant' });
    h.outbox.hold();
    h.begin('s-1');
    await settle();

    assert.equal(h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' }), true);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'stop:owner']);
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
    assert.equal(h.chat.calls('post').length, 0, 'the post is still held back');

    h.outbox.release();
    await h.quiet();
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'stop:owner', 'posted:control']);
  });

  it('awaits no effect before the next input: an agent that does not answer keeps no stop from being applied', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdNextOpen();
    h.begin('s-1');
    await settle();
    assert.deepEqual(h.driver.opening(), ['s-1']);

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'stop:owner']);
  });

  it('hands every input its own time and the tokens of the day before it', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [{ type: 'usage', tokens: 700 }] });
    h.script.message = () => ({ effects: [{ type: 'usage', tokens: 50 }] });
    h.begin('s-1');
    await h.clock.advanceAndSettle(1500);
    h.message('s-1', 'm-2');
    h.message('s-1', 'm-3');

    assert.deepEqual(
      h.applied.map((entry) => [entry.label, entry.at - CLOCK_EPOCH_MS, entry.tokensToday]),
      [
        ['begin:s-1-m1', 0, 0],
        ['message:m-2', 1500, 700],
        ['message:m-3', 1500, 750],
      ],
    );
  });

  it('gives the rules the limits, the policy inside the fence of the open agent, new ids and the digest', async () => {
    const judged: unknown[] = [];
    const h = harness({
      judge: (mode, request, fence, unsandboxed) => {
        judged.push({ mode, tool: request.tool, cwd: fence.cwd, unsandboxed });
        return { verdict: 'deny', rule: 'protected-path' };
      },
      limits: { dailyTokenCap: 42 },
    });
    h.script = lifecycle();
    let seen: Record<string, unknown> = {};
    h.script.message = (_input, _state, ctx) => {
      seen = {
        cap: ctx.limits.dailyTokenCap,
        autoAvailable: ctx.autoAvailable,
        verdict: ctx.judge('auto', permissionRequest()),
        ids: [ctx.newId('apr'), ctx.newId('apr')],
        digest: ctx.digest('text'),
      };
    };
    await opened(h, 's-1', { cwd: '/work/other' });

    h.message('s-1', 'm-2');

    assert.deepEqual(seen, {
      cap: 42,
      autoAvailable: true,
      verdict: { verdict: 'deny', rule: 'protected-path' },
      ids: ['apr-1', 'apr-2'],
      digest: 'digest(text)',
    });
    assert.deepEqual(judged, [{ mode: 'auto', tool: 'Write', cwd: '/work/other', unsandboxed: true }]);
  });

  it('lets the policy throw for a session without an agent, which the rules take for a denial', () => {
    const h = harness();
    let thrown: unknown;
    h.script.begin = (_input, _state, ctx) => {
      try {
        ctx.judge('ask', permissionRequest());
      } catch (error) {
        thrown = error;
      }
    };

    h.begin('s-1');

    assert.ok(thrown instanceof Error);
  });

  it('judges a request with what the driver of its agent says about leaving the sandbox', async () => {
    const judged: boolean[] = [];
    // The driver that is played by hand runs an agent that cannot leave its sandbox.
    const hand = handAgent();
    const h = harness({
      drivers: { claude: hand.driver },
      judge: (_mode, _request, _fence, unsandboxed) => {
        judged.push(unsandboxed);
        return { verdict: 'ask', rule: 'escalation' };
      },
    });
    h.script = lifecycle();
    h.script.resume = (_input, _state, ctx) => {
      ctx.judge('ask', permissionRequest({ escalation: true }));
    };
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'resume' });

    assert.deepEqual(judged, [false]);
  });

  it('goes on when the rules throw: the input changes nothing, is logged by its type, and the next one is applied', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => {
      if (input.message.id === 'm-2') throw new Error('text-of-the-rules-error');
      return { record: { title: 'went on' } };
    };
    h.begin('s-1');

    assert.equal(h.message('s-1', 'm-2'), true);
    assert.equal(h.message('s-1', 'm-3'), true);

    assert.equal(h.sessions.get('s-1')?.title, 'went on');
    const entry = only(h.logs.filter((log) => log.level === 'error'));
    assert.deepEqual(entry.fields, { sessionId: 's-1', input: 'message', error: 'Error' });
  });
});

// ----------------------------------------------------------------------------- the store

describe('sessions: the store', SUITE, () => {
  /** The notice about a store that fails, as the runner hands it to the outbox. */
  function storeNotices(h: Harness): OutboxCall[] {
    const notice = cardMessage(notices.storeFailing());
    return h.outbox.calls.filter((call) => {
      if (call.op !== 'post') return false;
      try {
        assert.deepEqual(call.message, notice);
        return true;
      } catch {
        return false;
      }
    });
  }

  it('writes everything one input changes as one batch: the record, approvals, durable messages and the tokens of the day', async () => {
    const h = harness();
    const approval = approvalRecord();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      record: { title: 'changed' },
      effects: [
        { type: 'put_approval', record: approval },
        fx.say('answer', { durable: true }),
        { type: 'usage', tokens: 120 },
        fx.activity,
        fx.activityDone,
      ],
    });
    h.begin('s-1');
    const writes = h.store.writes.length;

    h.message('s-1', 'm-2');

    assert.deepEqual(written(h.store, writes), [
      [
        'putSession s-1',
        'putApproval apr-1',
        'putPendingPost kept-1',
        'setValue usage',
        'putPendingPost kept-2',
      ],
    ]);
    assert.deepEqual(h.store.getApproval('apr-1'), approval);
    assert.equal(h.store.getValue(USAGE_KEY), `${usageDay(h.clock.now())} 120`);
    await h.quiet();
  });

  it('writes nothing for an input that changes nothing', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      effects: [fx.timer('turn', 1000), { type: 'log', level: 'info', message: 'seen' }],
    });
    h.begin('s-1');
    const writes = h.store.writes.length;

    h.message('s-1', 'm-2');

    assert.equal(h.store.writes.length, writes);
  });

  it('writes the record only when it differs from the one before', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    // A copy that holds the same is not a change.
    h.script.message = (_input, state) => ({ record: structuredClone(state.record) });
    h.script.resume = () => ({ record: { title: 'another title' } });
    h.begin('s-1');
    const writes = h.store.writes.length;

    h.message('s-1', 'm-2');
    assert.equal(h.store.writes.length, writes);

    h.sessions.deliver('s-1', { type: 'resume' });
    assert.deepEqual(written(h.store, writes), [['putSession s-1']]);
  });

  it('adds the usage of an input to the day, and starts again from nothing on the next day', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [{ type: 'usage', tokens: 300 }] });
    h.script.message = () => ({
      effects: [
        { type: 'usage', tokens: 5 },
        { type: 'usage', tokens: 7 },
      ],
    });
    h.begin('s-1');
    h.message('s-1', 'm-2');
    const day = usageDay(h.clock.now());
    assert.equal(h.store.getValue(USAGE_KEY), `${day} 312`);

    await h.clock.advanceAndSettle(DAY_MS);
    h.message('s-1', 'm-3');

    assert.equal(h.store.getValue(USAGE_KEY), `${usageDay(h.clock.now())} 12`);
    assert.notEqual(usageDay(h.clock.now()), day);
    assert.deepEqual(
      h.applied.map((entry) => entry.tokensToday),
      [0, 300, 0],
    );
  });

  it('counts tokens that are no whole number of at least zero as nothing', () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [-5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, untyped<number>('12'), 4].map(
        (tokens): SessionEffect => ({ type: 'usage', tokens }),
      ),
    });
    h.script.message = () => ({});

    h.begin('s-1');
    h.message('s-1', 'm-2');

    assert.equal(h.store.getValue(USAGE_KEY), `${usageDay(h.clock.now())} 4`);
    assert.equal(h.applied.at(-1)?.tokensToday, 4);
  });

  it('counts an input as applied when its write fails: the state stays and every effect is carried out', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    const request = permissionRequest();
    h.script.permission = () => ({});
    h.script.message = (input) => ({
      record: { title: 'kept in memory' },
      effects: [
        { type: 'put_approval', record: approvalRecord() },
        fx.say('answer', { durable: true }),
        { type: 'usage', tokens: 10 },
        { type: 'agent_send', message: input.message },
        fx.permit('call-1', { allow: true }),
        fx.timer('turn', 1000),
      ],
    });
    const verdict = agent.decide(request);
    await h.quiet();
    const writes = h.store.writes.length;
    const timers = h.clock.pending();
    h.store.failNext('batch');

    assert.equal(h.message('s-1', 'm-2'), true);

    assert.equal(h.store.writes.length, writes, 'nothing of the input was written');
    assert.equal(h.store.getSession('s-1')?.title, 'task of s-1');
    assert.equal(h.store.getApproval('apr-1'), undefined);
    assert.equal(h.sessions.get('s-1')?.title, 'kept in memory', 'memory is the truth');
    assert.deepEqual(h.outbox.posts().slice(0, 1), ['say answer']);
    assert.deepEqual(agent.sends.at(-1), { id: 'm-2', text: 'text of m-2' });
    assert.deepEqual(await verdict, { allow: true });
    assert.equal(h.clock.pending(), timers + 1, 'the timer was started');
    await h.quiet();
  });

  it('logs a write that fails by the kind of its error, and tells the owner once in the thread of the session that met it', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => ({ record: { title: input.message.id } });
    const record = h.begin('s-1');
    h.store.failNext('batch', new RangeError('disk-full-text-that-must-not-be-logged'));

    h.message('s-1', 'm-2');

    const failure = only(h.logs.filter((entry) => entry.level === 'error'));
    assert.deepEqual(failure.fields, { sessionId: 's-1', error: 'RangeError' });
    const notice = only(storeNotices(h));
    assert.equal(notice.op, 'post');
    assert.deepEqual(notice.op === 'post' && notice.to, {
      channel: CHANNEL,
      threadTs: record.thread.threadTs,
    });
    assert.deepEqual(notice.op === 'post' && notice.options.durable, false);
    await h.quiet();
    assert.equal(h.store.listPendingPosts().length, 0, 'the notice is not kept');
  });

  it('writes the record again with the next input of the session, whatever that input changes', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => (input.message.id === 'm-2' ? { record: { title: 'lost at first' } } : {});
    h.begin('s-1');
    h.store.failNext('batch');
    h.message('s-1', 'm-2');
    assert.equal(h.store.getSession('s-1')?.title, 'task of s-1');
    const writes = h.store.writes.length;

    h.message('s-1', 'm-3');

    assert.deepEqual(written(h.store, writes), [['putSession s-1']]);
    assert.equal(h.store.getSession('s-1')?.title, 'lost at first');
  });

  it('tells the owner once for one outage, and again for the next', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => ({ record: { title: input.message.id } });
    h.begin('s-1');
    h.begin('s-2');

    h.store.failNext('batch');
    h.message('s-1', 'm-2');
    h.store.failNext('batch');
    h.message('s-1', 'm-3');
    h.store.failNext('batch');
    h.message('s-2', 'm-4');
    assert.equal(storeNotices(h).length, 1, 'one outage, one notice, whichever session meets it');
    assert.equal(h.logs.filter((entry) => entry.message === 'the store could not be written').length, 3);

    // A write that succeeds ends the outage.
    h.message('s-1', 'm-5');
    assert.equal(h.store.getSession('s-1')?.title, 'm-5');
    h.store.failNext('batch');
    h.message('s-2', 'm-6');

    assert.equal(storeNotices(h).length, 2);
    await h.quiet();
  });

  it('takes the whole write back when one change of it fails, and still carries the effects out', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      record: { title: 'changed' },
      effects: [{ type: 'put_approval', record: approvalRecord() }, fx.say('answer', { durable: true })],
    });
    h.begin('s-1');
    const writes = h.store.writes.length;
    h.store.failNext('putApproval');

    h.message('s-1', 'm-2');

    assert.equal(
      h.store.writes.length,
      writes,
      'neither the record nor the message was written without the approval',
    );
    assert.equal(h.store.getSession('s-1')?.title, 'task of s-1');
    assert.deepEqual(h.outbox.posts().slice(0, 1), ['say answer']);
    assert.equal(storeNotices(h).length, 1);
    await h.quiet();
    assert.deepEqual(
      h.chat.thread(h.sessions.get('s-1')?.thread as ThreadRef).map((message) => textOf(message.content)),
      ['say answer', textOf(cardMessage(notices.storeFailing()))],
    );
  });

  it('still sends what goes to chat when the store refuses a batch before it has run anything', async () => {
    const gate = { refuse: false };
    const h = harness({
      // A store whose `batch` throws before it calls the function it was handed.
      store: (watched) =>
        new Proxy(watched, {
          get(target, key) {
            if (key === 'batch') {
              return <T>(fn: () => T): T => {
                if (gate.refuse) throw new Error('the store is closed');
                return target.batch(fn);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
    });
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      record: { title: 'changed' },
      effects: [fx.say('answer'), { type: 'usage', tokens: 9 }],
    });
    h.script.resume = () => ({});
    h.begin('s-1');
    gate.refuse = true;

    h.message('s-1', 'm-2');

    assert.deepEqual(h.outbox.posts().slice(0, 1), ['say answer']);
    assert.equal(storeNotices(h).length, 1);
    assert.equal(h.sessions.get('s-1')?.title, 'changed');

    gate.refuse = false;
    h.sessions.deliver('s-1', { type: 'resume' });
    assert.equal(h.store.getSession('s-1')?.title, 'changed', 'the next input writes the record');
    assert.equal(h.applied.at(-1)?.tokensToday, 9, 'memory has the tokens the write lost');
    await h.quiet();
  });

  it('counts from nothing while the tokens of the day cannot be read, says so once, and goes on from what the store holds', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) =>
      input.message.id === 'm-4' ? { effects: [{ type: 'usage', tokens: 10 }] } : {};
    h.store.setValue(USAGE_KEY, `${usageDay(h.clock.now())} 500`);
    h.store.failNext('getValue');
    h.store.failNext('getValue');

    h.begin('s-1');
    h.message('s-1', 'm-2');
    h.message('s-1', 'm-3');
    h.message('s-1', 'm-4');
    h.message('s-1', 'm-5');

    assert.deepEqual(
      h.applied.map((entry) => entry.tokensToday),
      [0, 0, 500, 500, 510],
    );
    assert.equal(h.logs.filter((entry) => entry.fields.what === 'usage').length, 1);
    assert.equal(h.store.getValue(USAGE_KEY), `${usageDay(h.clock.now())} 510`);
  });

  it('makes up in the store for tokens a failed write lost, with the next tokens', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({ effects: [{ type: 'usage', tokens: 100 }] });
    h.begin('s-1');
    h.store.failNext('batch');
    h.message('s-1', 'm-2');
    assert.equal(h.store.getValue(USAGE_KEY), undefined);

    h.message('s-1', 'm-3');

    assert.equal(h.store.getValue(USAGE_KEY), `${usageDay(h.clock.now())} 200`);
  });

  it('does not throw from begin when the store cannot keep the record, and keeps the session in memory', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control')] });
    h.script.message = () => ({});
    h.store.failNext('batch');

    const record = h.begin('s-1');

    assert.equal(h.store.getSession('s-1'), undefined);
    assert.equal(h.sessions.get('s-1')?.phase, 'queued');
    assert.deepEqual(h.sessions.find(record.thread)?.id, 's-1');
    assert.deepEqual(
      h.sessions.list().map((listed) => listed.id),
      ['s-1'],
    );
    assert.deepEqual(h.outbox.posts(), ['say control', textOf(cardMessage(notices.storeFailing()))]);

    h.message('s-1', 'm-2');
    assert.equal(h.store.getSession('s-1')?.phase, 'queued', 'the next input writes the record');
    await h.quiet();
  });

  it('keeps a session that went to rest in memory for as long as the store does not hold its record', async () => {
    const h = harness();
    h.script.begin = () => ({});
    h.script.message = () => ({});
    h.store.failNext('batch');
    h.begin('s-1');
    await h.quiet();

    assert.equal(h.sessions.get('s-1')?.phase, 'dormant', 'memory is all there is');
    assert.equal(h.message('s-1', 'm-2'), true);
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
  });

  it('puts the record of a new session into the store even when its first input changes nothing', () => {
    const h = harness();
    const record = h.begin('s-1');
    assert.deepEqual(h.store.getSession('s-1'), record);
  });

  it('puts the record of a new session into the store even when the rules fail on its first input', () => {
    const h = harness();
    h.script.begin = () => {
      throw new Error('broken rules');
    };
    const record = h.begin('s-1');
    assert.deepEqual(h.store.getSession('s-1'), record);
  });
});

// ----------------------------------------------------------------------------- begin, deliver and what they find

describe('sessions: begin and deliver', SUITE, () => {
  it('refuses to begin a session whose id or thread is taken, in memory or in the store, and starts nothing then', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control')] });
    const busy = h.begin('s-busy');
    const resting = h.record('s-resting');
    h.store.putSession(resting);
    // A session that only memory holds: the store could not keep its record.
    h.store.failNext('batch');
    const unstored = h.begin('s-unstored');
    assert.equal(h.store.getSession('s-unstored'), undefined);
    const posts = h.outbox.posts().length;
    const inputs = h.applied.length;

    const cases: [string, SessionRecord][] = [
      ['the id of a session in memory', h.record('s-busy')],
      ['the thread of a session in memory', { ...h.record('s-new-1'), thread: busy.thread }],
      ['the id of a session in the store', h.record('s-resting')],
      ['the thread of a session in the store', { ...h.record('s-new-2'), thread: resting.thread }],
      ['the id of a session only memory holds', h.record('s-unstored')],
      ['the thread of a session only memory holds', { ...h.record('s-new-3'), thread: unstored.thread }],
    ];
    for (const [name, record] of cases) {
      assert.throws(() => h.sessions.begin(record, { id: 'm-1', text: 'again' }), Error, name);
    }

    assert.equal(h.applied.length, inputs, 'no input was applied');
    assert.equal(h.outbox.posts().length, posts, 'nothing was posted');
    assert.equal(h.sessions.get('s-new-1'), undefined);
    assert.equal(h.sessions.get('s-new-2'), undefined);
    assert.equal(h.sessions.get('s-new-3'), undefined);
    await h.quiet();
  });

  it('refuses to begin with a record that is not dormant or has something waiting', () => {
    const h = harness();
    const cases: [string, Partial<SessionRecord>][] = [
      ['a running record', { phase: 'running' }],
      ['a queued record', { phase: 'queued' }],
      ['a failed record', { phase: 'failed' }],
      ['a record with a waiting message', { waiting: [{ id: 'm-0', text: 'left over' }] }],
    ];
    for (const [name, overrides] of cases) {
      const record = h.record(`s-${name.length}`, overrides);
      assert.throws(() => h.sessions.begin(record, { id: 'm-1', text: 'go' }), TypeError, name);
      assert.equal(h.sessions.get(record.id), undefined, name);
    }
    assert.equal(h.applied.length, 0);
  });

  it('starts nothing when it throws for a first message that is none', () => {
    const h = harness();
    const record = h.record('s-1');

    assert.throws(() => h.sessions.begin(record, untyped<OwnerMessage>(undefined)), TypeError);

    assert.equal(h.sessions.get('s-1'), undefined);
    assert.equal(h.sessions.find(record.thread), undefined);
    assert.deepEqual(h.sessions.list(), []);
    // The id and the thread are still free.
    h.sessions.begin(record, { id: 'm-1', text: 'go' });
    assert.deepEqual(h.inputs('s-1'), ['begin:m-1']);
  });

  it('begins with a copy of the record: what the caller does to its own afterwards changes nothing', () => {
    const h = harness();
    const record = h.record('s-1');
    const thread = { ...record.thread };
    const message = { id: 'm-1', text: 'as sent' };
    h.script.begin = (input) => ({ stage: 'queued', record: { waiting: [input.message] } });

    h.sessions.begin(record, message);
    record.title = 'changed by the caller';
    record.thread.threadTs = 'changed by the caller';
    record.processGroups.push(GROUP);
    message.text = 'changed by the caller';

    assert.equal(h.sessions.get('s-1')?.title, 'task of s-1');
    assert.deepEqual(h.sessions.get('s-1')?.thread, thread);
    assert.deepEqual(h.sessions.get('s-1')?.processGroups, []);
    assert.deepEqual(h.sessions.get('s-1')?.waiting, [{ id: 'm-1', text: 'as sent' }]);
    assert.deepEqual(h.sessions.find(thread)?.id, 's-1');
  });

  it('hands the first message to the session whole, with what the bridge wrote down about it', () => {
    const h = harness();
    h.script.begin = (input) => ({ stage: 'queued', record: { waiting: [input.message] } });
    const message: OwnerMessage = { id: 'm-1', text: 'as sent', directives: 'agent=claude mode=ask' };

    h.sessions.begin(h.record('s-1'), message);
    message.directives = 'changed by the caller';

    const kept = [{ id: 'm-1', text: 'as sent', directives: 'agent=claude mode=ask' }];
    assert.deepEqual(only(h.applied).input, { type: 'begin', message: kept[0] });
    assert.deepEqual(h.sessions.get('s-1')?.waiting, kept);
    assert.deepEqual(h.store.getSession('s-1')?.waiting, kept);
  });

  it('answers false for a session this machine does not have', () => {
    const h = harness();
    assert.equal(h.message('s-unknown', 'm-1'), false);
    assert.equal(h.applied.length, 0);
  });

  it('answers false, and does not throw, when the store cannot be read', () => {
    const h = harness();
    h.store.putSession(h.record('s-1'));
    h.store.failNext('getSession');

    assert.equal(h.message('s-1', 'm-1'), false);

    assert.equal(h.applied.length, 0);
    assert.equal(only(h.logs).level, 'error');
  });

  // What may come from outside is decided here: an input that only the runner hands in must not be forged.
  const INPUTS: [SessionInput, boolean][] = [
    [{ type: 'message', message: { id: 'm-2', text: 'more' } }, true],
    [{ type: 'retract', messageId: 'm-1' }, true],
    [{ type: 'stop', reason: 'owner' }, true],
    [{ type: 'set_mode', mode: 'auto', announce: true }, true],
    [
      { type: 'approval_click', approvalId: 'apr-1', choice: 'approve', on: { channel: CHANNEL, ts: '1.2' } },
      true,
    ],
    [{ type: 'question', card: 'control', asking: true, on: { channel: CHANNEL, ts: '1.2' } }, true],
    [{ type: 'resume' }, true],
    [{ type: 'fresh' }, true],
    [{ type: 'project_gone' }, true],
    [{ type: 'begin', message: { id: 'm-2', text: 'again' } }, false],
    [{ type: 'slot', granted: true }, false],
    [{ type: 'slot', granted: false, position: 1 }, false],
    [{ type: 'evict' }, false],
    [{ type: 'timer', name: 'turn' }, false],
    [{ type: 'wake', awayMs: 100_000 }, false],
    [{ type: 'groups', groups: [GROUP], readAt: 1 }, false],
    [{ type: 'opened' }, false],
    [{ type: 'open_failed', message: 'no' }, false],
    [{ type: 'agent', event: { type: 'text', text: 'forged answer' } }, false],
    [{ type: 'agent_ended' }, false],
    [{ type: 'permission', callId: 'call-1', request: permissionRequest() }, false],
    [{ type: 'permission_void', callId: 'call-1' }, false],
    [{ type: 'send_failed', id: 'm-1' }, false],
    [{ type: 'mode_applied', when: 'now' }, false],
    [{ type: 'posted', slot: 'control', ref: { channel: CHANNEL, ts: '1.2' } }, false],
    [{ type: 'post_failed', slot: 'control' }, false],
    [{ type: 'thread_gone' }, false],
  ];

  for (const [input, accepted] of INPUTS) {
    it(`${accepted ? 'takes' : 'refuses'} ${labelOf(input)} from outside`, () => {
      const h = harness();
      h.script.begin = () => ({ stage: 'queued' });
      h.begin('s-1');

      assert.equal(h.sessions.deliver('s-1', untyped<OwnerInput>(input)), accepted);

      assert.deepEqual(h.inputs('s-1').slice(1), accepted ? [labelOf(input)] : []);
    });
  }

  it('refuses what is no input at all, without throwing', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.begin('s-1');

    // And something whose type cannot even be read.
    const unreadable = new Proxy(
      {},
      {
        get: () => {
          throw new Error('unreadable');
        },
      },
    );
    for (const input of [undefined, null, 'stop', 7, {}, { type: 7 }, { type: 'constructor' }, unreadable]) {
      assert.equal(h.sessions.deliver('s-1', untyped<OwnerInput>(input)), false);
    }

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
  });

  it('applies a copy of the input: what the caller does to its own afterwards changes nothing', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = (input) => ({ record: { waiting: [input.message] } });
    h.begin('s-1');
    const message = { id: 'm-2', text: 'as sent' };

    h.sessions.deliver('s-1', { type: 'message', message });
    message.text = 'changed by the caller';

    assert.deepEqual(h.sessions.get('s-1')?.waiting, [{ id: 'm-2', text: 'as sent' }]);
  });
});

describe('sessions: memory and the store', SUITE, () => {
  it('keeps a session in memory while it is busy, and reads it from the store again once it is at rest', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.stop = () => ({ stage: 'dormant' });
    h.script.message = () => ({ record: { title: 'read again' } });
    h.begin('s-1');
    await h.quiet();
    const reads = h.store.sessionReads;

    assert.equal(h.sessions.get('s-1')?.phase, 'queued');
    h.message('s-1', 'm-2');
    assert.equal(h.store.sessionReads, reads, 'a busy session is not read from the store');

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
    assert.equal(h.store.sessionReads, reads + 1, 'a session at rest is');
    assert.equal(h.message('s-1', 'm-3'), true);
    assert.equal(h.store.sessionReads, reads + 2);
    assert.equal(h.store.getSession('s-1')?.title, 'read again');
  });

  it('keeps a session at rest in memory while something is waiting in it', async () => {
    const h = harness();
    h.script.begin = (input) => ({ record: { waiting: [input.message] } });
    h.script.retract = () => ({ record: { waiting: [] } });
    h.begin('s-1');
    await h.quiet();
    const reads = h.store.sessionReads;

    assert.equal(h.sessions.get('s-1')?.waiting.length, 1);
    assert.equal(h.store.sessionReads, reads, 'dormant with a message waiting: still in memory');

    h.sessions.deliver('s-1', { type: 'retract', messageId: 's-1-m1' });
    await h.quiet();
    assert.equal(h.sessions.get('s-1')?.waiting.length, 0);
    assert.equal(h.store.sessionReads, reads + 1, 'nothing waiting any more: read from the store');
  });

  it('keeps a failed session in memory while something is waiting in it', async () => {
    const h = harness();
    h.script.begin = (input) => ({ stage: 'failed', record: { waiting: [input.message] } });
    h.begin('s-1');
    await h.quiet();
    const reads = h.store.sessionReads;

    assert.equal(h.sessions.get('s-1')?.phase, 'failed');
    assert.equal(h.store.sessionReads, reads);
  });

  it('keeps a session at rest in memory until what it posted has come back', async () => {
    const h = harness();
    h.script.begin = () => ({ effects: [fx.say('control', { slot: 'control' })] });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.outbox.hold();
    h.begin('s-1');
    await settle();
    const reads = h.store.sessionReads;

    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
    assert.equal(h.store.sessionReads, reads, 'the post is out: the session stays');

    h.outbox.release();
    await h.quiet();
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control']);
    const stored = h.store.getSession('s-1');
    assert.ok(stored?.controlTs !== undefined);
    const readsAtRest = h.store.sessionReads;
    assert.deepEqual(h.sessions.get('s-1'), stored);
    assert.equal(h.store.sessionReads, readsAtRest + 1, 'and is read from the store afterwards');
  });

  it('keeps a session at rest in memory while a timer of its own is pending: the timer can still be replaced', async () => {
    const h = harness();
    // Rules that leave a timer behind when they go to rest, and start it anew with the next message.
    h.script.begin = () => ({ effects: [fx.timer('idle', 5000)] });
    h.script.message = () => ({ effects: [fx.timer('idle', 9000)] });
    h.begin('s-1');
    await h.quiet();
    const reads = h.store.sessionReads;

    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
    assert.equal(h.store.sessionReads, reads, 'the session is still in memory');
    h.message('s-1', 'm-2');
    await h.clock.advanceAndSettle(5000);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'message:m-2'], 'the first timer was replaced');
    await h.clock.advanceAndSettle(4000);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'message:m-2', 'timer:idle']);
  });

  it('settles a record that a previous run left at work before it applies an input to it, as recover does', async () => {
    const h = harness();
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const approvalCard = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
    const record = h.record('s-1', {
      phase: 'running',
      waiting: [{ id: 'm-0', text: 'never handed over' }],
      processGroups: [GROUP, OTHER_GROUP],
      processGroupsAt: CLOCK_EPOCH_MS - 5000,
      activityTs: shownActivity.ts,
      turnOpen: true,
    });
    h.store.putSession(record);
    h.store.putApproval(approvalRecord({ id: 'apr-7', message: approvalCard }));
    h.processes.survivors.add(OTHER_GROUP);
    h.script.message = (input, state) => ({ record: { waiting: [...state.record.waiting, input.message] } });
    h.journal.length = 0;
    const writes = h.store.writes.length;

    assert.equal(h.message('s-1', 'm-2'), true);
    assert.deepEqual(h.inputs('s-1'), [], 'the input waits until the record is settled');
    await h.quiet();

    assert.deepEqual(h.journal, [
      `kill ${GROUP}+${OTHER_GROUP}`,
      'outbox post restart cut=true undelivered=1',
      'outbox update activity interrupted',
      `outbox update ${textOf(cardMessage(approvalResolved('cancelled', 'Write notes.txt')))}`,
      'put s-1 dormant',
      's-1 message:m-2',
      'put s-1 dormant',
    ]);
    assert.deepEqual(only(h.processes.kills), {
      groups: [GROUP, OTHER_GROUP],
      startedBefore: CLOCK_EPOCH_MS - 5000,
      survived: [OTHER_GROUP],
    });
    assert.deepEqual(
      written(h.store, writes)[0],
      [
        'putPendingPost kept-1',
        'putPendingPost kept-2',
        'putPendingPost kept-3',
        'putSession s-1',
        'putApproval apr-7',
      ],
      'the notice, the last state of the activity message, the line that replaces the card of the approval, the record and the approval are one write',
    );
    const { activityTs: _gone, turnOpen: _told, ...rest } = record;
    assert.deepEqual(h.store.getSession('s-1'), {
      ...rest,
      phase: 'dormant',
      processGroups: [OTHER_GROUP],
      waiting: [
        { id: 'm-0', text: 'never handed over' },
        { id: 'm-2', text: 'text of m-2' },
      ],
    });
    assert.equal(only(h.applied).stage, 'dormant');
    assert.equal(h.store.getApproval('apr-7')?.state, 'cancelled');
    const [notice, lastState, approvalOutcome] = h.outbox.calls;
    assert.equal(
      notice?.op === 'post' && notice.options.durable,
      true,
      'the notice is kept across another restart',
    );
    assert.deepEqual(
      lastState?.op === 'update' && [lastState.ref, lastState.options],
      [shownActivity, { durable: true }],
      'and so is the last state of the activity message',
    );
    assert.deepEqual(
      approvalOutcome?.op === 'update' && [
        approvalOutcome.ref,
        approvalOutcome.thread,
        approvalOutcome.options,
      ],
      [approvalCard, { channel: CHANNEL, threadTs: record.thread.threadTs }, { durable: true }],
      'and so is the line that replaces the card of a cancelled approval, in the thread of the session',
    );
    assert.deepEqual(
      h.chat.content(approvalCard),
      cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
      'the card shows that line',
    );
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('settles a record whose activity message is still open before it applies an input to it, whatever its phase says', async () => {
    const h = harness();
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const record = h.record('s-1', { activityTs: shownActivity.ts });
    h.store.putSession(record);
    h.script.message = (input, state) => ({ record: { waiting: [...state.record.waiting, input.message] } });
    h.journal.length = 0;

    assert.equal(h.message('s-1', 'm-2'), true);
    assert.deepEqual(h.inputs('s-1'), [], 'the input waits until the record is settled');
    await h.quiet();

    assert.deepEqual(h.journal, [
      'outbox post restart cut=true undelivered=0',
      'outbox update activity interrupted',
      'put s-1 dormant',
      's-1 message:m-2',
      'put s-1 dormant',
    ]);
    const { activityTs: _gone, ...rest } = record;
    assert.deepEqual(h.store.getSession('s-1'), { ...rest, waiting: [{ id: 'm-2', text: 'text of m-2' }] });
    assert.deepEqual(textOf(h.chat.content(shownActivity)), 'activity interrupted');
  });

  it('settles a record whose turn is still open before it applies an input to it, whatever its phase says', async () => {
    const h = harness();
    const record = h.record('s-1', { turnOpen: true });
    h.store.putSession(record);
    h.script.message = (input, state) => ({ record: { waiting: [...state.record.waiting, input.message] } });
    h.journal.length = 0;

    assert.equal(h.message('s-1', 'm-2'), true);
    assert.deepEqual(h.inputs('s-1'), [], 'the input waits until the record is settled');
    await h.quiet();

    assert.deepEqual(h.journal, [
      'outbox post restart cut=true undelivered=0',
      'put s-1 dormant',
      's-1 message:m-2',
      'put s-1 dormant',
    ]);
    const { turnOpen: _told, ...rest } = record;
    assert.deepEqual(h.store.getSession('s-1'), { ...rest, waiting: [{ id: 'm-2', text: 'text of m-2' }] });
  });

  it('takes a record in automatic mode as ask on a machine where automatic mode is not available', async () => {
    const h = harness({ autoAvailable: false });
    h.store.putSession(h.record('s-1', { mode: 'auto' }));
    let seen: Mode | undefined;
    h.script.message = (_input, state) => {
      seen = state.record.mode;
    };

    h.message('s-1', 'm-2');

    assert.equal(seen, 'ask');
    assert.equal(h.store.getSession('s-1')?.mode, 'ask');
    await h.quiet();
  });

  it('begins a session in ask on a machine where automatic mode is not available, and tells the rules so', () => {
    const h = harness({ autoAvailable: false });
    let told: boolean | undefined;
    h.script.begin = (_input, _state, ctx) => {
      told = ctx.autoAvailable;
    };
    h.begin('s-1', { mode: 'auto' });
    assert.equal(h.store.getSession('s-1')?.mode, 'ask');
    assert.equal(told, false);
  });

  it('finds a session by its thread and by its id, in memory before the store, and gives out copies', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({ record: { title: 'newer in memory' } });
    const busy = h.begin('s-busy');
    const resting = h.record('s-resting');
    h.store.putSession(resting);
    h.store.failNext('batch');
    h.message('s-busy', 'm-2');

    assert.equal(h.sessions.find(busy.thread)?.title, 'newer in memory');
    assert.equal(h.sessions.get('s-busy')?.title, 'newer in memory');
    assert.deepEqual(h.sessions.find(resting.thread), resting);
    assert.deepEqual(h.sessions.get('s-resting'), resting);
    assert.equal(h.sessions.find({ channel: CHANNEL, threadTs: '1.000001' }), undefined);
    assert.equal(h.sessions.get('s-none'), undefined);
    // What is no thread and no id finds nothing, and does not throw.
    assert.equal(h.sessions.find(untyped<ThreadRef>(undefined)), undefined);
    assert.equal(h.sessions.find(untyped<ThreadRef>(null)), undefined);
    assert.equal(h.sessions.get(untyped<string>(undefined)), undefined);
    assert.equal(h.sessions.approval(untyped<string>(undefined)), undefined);

    const copies = [
      h.sessions.get('s-busy'),
      h.sessions.find(busy.thread),
      h.sessions.list().find((record) => record.id === 's-busy'),
    ];
    for (const copy of copies) (copy as SessionRecord).title = 'changed by the caller';
    assert.equal(h.sessions.get('s-busy')?.title, 'newer in memory');
    await h.quiet();
  });

  it('lists every session of the machine, the one that was active last first', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.store.putSession(h.record('s-old', { activeAt: CLOCK_EPOCH_MS - 3000 }));
    h.store.putSession(h.record('s-newest', { activeAt: CLOCK_EPOCH_MS + 9000 }));
    h.begin('s-memory', { activeAt: CLOCK_EPOCH_MS + 100 });
    h.store.failNext('batch');
    h.begin('s-memory-only', { activeAt: CLOCK_EPOCH_MS - 100 });

    assert.deepEqual(
      h.sessions.list().map((record) => `${record.id} ${record.phase}`),
      ['s-newest dormant', 's-memory queued', 's-memory-only queued', 's-old dormant'],
    );
    await h.quiet();
  });

  it('answers from memory, and does not throw, when the store cannot be read', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    const record = h.begin('s-1');
    for (const method of ['findSessionByThread', 'getSession', 'listSessions', 'getApproval'] as const) {
      h.store.failNext(method);
    }

    assert.equal(h.sessions.find(record.thread)?.id, 's-1');
    assert.equal(h.sessions.get('s-1')?.id, 's-1');
    assert.equal(h.sessions.get('s-other'), undefined);
    assert.deepEqual(
      h.sessions.list().map((listed) => listed.id),
      ['s-1'],
    );
    assert.equal(h.sessions.approval('apr-1'), undefined);
  });

  it('gives the open approval from memory when there is one, else the stored record', () => {
    const h = harness();
    const stored = approvalRecord({ id: 'apr-stored', state: 'denied', resolvedAt: CLOCK_EPOCH_MS });
    h.store.putApproval(stored);
    const open = approvalRecord({ id: 'apr-open' });
    // The store holds an older word about the open one: memory wins.
    h.store.putApproval({ ...open, summary: 'as the store has it' });
    h.script.begin = () => ({
      stage: 'queued',
      approvals: [{ record: open, request: permissionRequest(), callId: 'call-1' }],
    });
    h.begin('s-1');

    assert.deepEqual(h.sessions.approval('apr-open'), open);
    assert.deepEqual(h.sessions.approval('apr-stored'), stored);
    assert.equal(h.sessions.approval('apr-none'), undefined);

    // What it gives out is a copy: the open approval is not the caller's to change.
    const copy = h.sessions.approval('apr-open') as ApprovalRecord;
    copy.state = 'approved';
    assert.equal(h.sessions.approval('apr-open')?.state, 'pending');
  });
});

// ----------------------------------------------------------------------------- what goes to chat

describe('sessions: effects that go to chat', SUITE, () => {
  it('presents an effect from the state after the input, with what the presentation needs to know', () => {
    const h = harness({ autoAvailable: false, limits: { mentionAfterMs: 123 } });
    const seen: unknown[] = [];
    h.present = (effect, state, ctx) => {
      seen.push({ effect: effect.type, stage: state.stage, ctx });
      return undefined;
    };
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control')] });

    h.begin('s-1');

    assert.deepEqual(seen, [
      {
        effect: 'say',
        stage: 'queued',
        ctx: {
          now: CLOCK_EPOCH_MS,
          machine: MACHINE,
          home: '/work/home',
          ownerUserId: OWNER,
          limits: { ...LIMITS, mentionAfterMs: 123 },
          autoAvailable: false,
        },
      },
    ]);
  });

  it('hands every message to the outbox in the thread of its session, as the presentation built it', async () => {
    const h = harness();
    const alternatives = [cardOf('plainer')];
    h.present = (effect) =>
      effect.type === 'say'
        ? [{ op: 'post', message: cardOf('the answer'), alternatives, durable: true }]
        : undefined;
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('answer', { durable: true })] });

    const record = h.begin('s-1');

    assert.deepEqual(h.outbox.calls, [
      {
        op: 'post',
        to: { channel: CHANNEL, threadTs: record.thread.threadTs },
        message: cardOf('the answer'),
        options: { durable: true, alternatives, sessionId: 's-1' },
      },
    ]);
    await h.quiet();
    assert.deepEqual(
      h.chat.thread(record.thread).map((message) => textOf(message.content)),
      ['the answer'],
    );
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1'], 'a post without a slot is not answered');
  });

  it('answers a post with a slot with the place of the message, once it exists', async () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [fx.say('control', { slot: 'control' }), fx.say('approval', { slot: { approval: 'apr-1' } })],
    });

    const record = h.begin('s-1');
    assert.deepEqual(
      h.inputs('s-1'),
      ['begin:s-1-m1'],
      'the place is not known before the post has been made',
    );
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control', 'posted:apr-1']);
    const places = h.chat.thread(record.thread).map((message) => message.ref);
    assert.deepEqual(
      h.applied.slice(1).map((entry) => entry.input.type === 'posted' && entry.input.ref),
      places,
    );
  });

  // What a post came to, and what the session hears of it.
  const OUTCOMES: {
    name: string;
    slot: boolean;
    arrange: (h: Harness, record: SessionRecord) => void;
    expect: string[];
  }[] = [
    {
      name: 'a post with a slot that the chat rejects answers post_failed',
      slot: true,
      arrange: (h) => h.chat.failNext('post', new ChatError('rejected', 'too long')),
      expect: ['post_failed:control'],
    },
    {
      name: 'a post without a slot that the chat rejects answers nothing',
      slot: false,
      arrange: (h) => h.chat.failNext('post', new ChatError('rejected', 'too long')),
      expect: [],
    },
    {
      name: 'a post with a slot whose attachment could not be shared answers post_failed',
      slot: true,
      arrange: (h) => {
        h.present = (effect) =>
          effect.type === 'say'
            ? [
                {
                  op: 'post',
                  message: cardOf('with a file'),
                  alternatives: [],
                  durable: false,
                  slot: 'control',
                  attachment: { name: 'detail.txt', content: 'the whole detail' },
                },
              ]
            : undefined;
        h.chat.failNext('upload', new ChatError('rejected', 'no files here'));
      },
      expect: ['post_failed:control'],
    },
    {
      name: 'a post with a slot into a thread that is gone answers thread_gone, not post_failed',
      slot: true,
      arrange: (h, record) => h.chat.deleteMessage({ channel: CHANNEL, ts: record.thread.threadTs }),
      expect: ['thread_gone'],
    },
    {
      name: 'a post without a slot into a thread that is gone answers thread_gone',
      slot: false,
      arrange: (h, record) => h.chat.deleteMessage({ channel: CHANNEL, ts: record.thread.threadTs }),
      expect: ['thread_gone'],
    },
    {
      name: 'a post the outbox did not send because it was stopped answers nothing',
      slot: true,
      arrange: (h) => {
        h.outbox.stopped = true;
      },
      expect: [],
    },
  ];

  for (const { name, slot, arrange, expect } of OUTCOMES) {
    it(name, async () => {
      const h = harness();
      h.script.begin = () => ({ stage: 'queued' });
      h.script.message = () => ({ effects: [fx.say('control', slot ? { slot: 'control' } : {})] });
      const record = h.begin('s-1');
      arrange(h, record);

      h.message('s-1', 'm-2');
      await h.quiet();

      assert.deepEqual(h.inputs('s-1').slice(2), expect);
      assert.equal(h.chat.pendingFailures(), 0);
    });
  }

  it('shares a file through the outbox, and answers thread_gone when its thread is gone', async () => {
    const h = harness();
    const file = { name: 'answer.md', content: 'a long answer' };
    const fallback = [cardOf('could not share the file')];
    h.present = (effect) =>
      effect.type === 'say' ? [{ op: 'upload', file, durable: true, fallback }] : undefined;
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({ effects: [fx.say('answer', { durable: true })] });
    const record = h.begin('s-1');

    h.message('s-1', 'm-2');
    await h.quiet();

    const to = { channel: CHANNEL, threadTs: record.thread.threadTs };
    assert.deepEqual(h.outbox.calls, [
      { op: 'upload', to, file, options: { durable: true, fallback, sessionId: 's-1' } },
    ]);
    assert.deepEqual(only(h.chat.uploads()).file, file);
    assert.deepEqual(h.inputs('s-1').slice(2), []);

    h.chat.deleteMessage({ channel: CHANNEL, ts: record.thread.threadTs });
    h.message('s-1', 'm-3');
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['thread_gone']);
  });

  it('answers nothing for an activity message and a replacement in a thread that is gone: the next post tells', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.script.message = (input) => ({
      effects: input.message.id === 'm-2' ? [fx.activity, { type: 'redraw_control' }] : [fx.say('busy')],
    });
    const record = h.begin('s-1');
    await h.quiet();
    // The thread goes, and the control card with it.
    h.chat.deleteMessage({ channel: CHANNEL, ts: record.thread.threadTs });
    h.chat.deleteMessage({ channel: CHANNEL, ts: h.sessions.get('s-1')?.controlTs as string });

    h.message('s-1', 'm-2');
    await h.quiet();
    assert.deepEqual(
      h.outbox.calls.slice(1).map((call) => call.op),
      ['activity', 'update'],
    );
    assert.deepEqual(
      h.chat
        .calls()
        .slice(-2)
        .map((call) => [call.method, call.error?.code]),
      [
        ['post', 'gone'],
        ['update', 'gone'],
      ],
      'the chat service said of both that their place is gone',
    );
    assert.deepEqual(
      h.inputs('s-1').slice(2),
      ['message:m-2'],
      'the outbox does not say why it gave them up',
    );

    h.message('s-1', 'm-3');
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-3', 'thread_gone']);
  });

  it('replaces messages through the outbox, in the thread of the session, each as durable as the presentation says', async () => {
    const h = harness();
    const cards = [
      await h.chat.post({ channel: CHANNEL }, cardOf('may I')),
      await h.chat.post({ channel: CHANNEL }, cardOf('may I, said again')),
    ];
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.script.message = () => ({
      effects: [
        { type: 'redraw_control' },
        { type: 'approval_outcome', refs: cards, state: 'denied', summary: 'Write notes.txt' },
      ],
    });
    const record = h.begin('s-1');
    await h.quiet();
    const control = { channel: CHANNEL, ts: h.sessions.get('s-1')?.controlTs as string };

    h.message('s-1', 'm-2');

    const thread = { channel: CHANNEL, threadTs: record.thread.threadTs };
    // The control card that is drawn again is kept across a restart, and so is the line that
    // replaces the card of a decided approval, at each place of the card.
    assert.deepEqual(h.outbox.calls.slice(1), [
      { op: 'update', ref: control, message: cardOf('control'), thread, options: { durable: true } },
      { op: 'update', ref: cards[0], message: cardOf('approval denied'), thread, options: { durable: true } },
      { op: 'update', ref: cards[1], message: cardOf('approval denied'), thread, options: { durable: true } },
    ]);
    await h.quiet();
    assert.deepEqual(
      [control, ...cards].map((ref) => textOf(h.chat.content(ref))),
      ['control', 'approval denied', 'approval denied'],
    );
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('hands a replacement to the outbox with what the presentation says of keeping it, whatever effect it stands for', async () => {
    const h = harness();
    const shownCards = {
      redraw_control: await h.chat.post({ channel: CHANNEL }, cardOf('a card')),
      approval_outcome: await h.chat.post({ channel: CHANNEL }, cardOf('another card')),
    };
    // A presentation of the test's own: the control card is the one it keeps, the outcome the one it does not.
    h.present = (effect) =>
      effect.type === 'redraw_control' || effect.type === 'approval_outcome'
        ? [
            {
              op: 'update',
              ref: shownCards[effect.type],
              message: cardOf(effect.type),
              durable: effect.type === 'redraw_control',
            },
          ]
        : undefined;
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      effects: [
        { type: 'redraw_control' },
        { type: 'approval_outcome', refs: [], state: 'denied', summary: 'Write notes.txt' },
      ],
    });
    h.begin('s-1');
    h.outbox.hold();

    h.message('s-1', 'm-2');

    assert.deepEqual(
      h.outbox.calls.map((call) => call.op === 'update' && [textOf(call.message), call.options]),
      [
        ['redraw_control', { durable: true }],
        ['approval_outcome', { durable: false }],
      ],
    );
    assert.deepEqual(
      h.store.listPendingPosts().map((post) => [post.item, post.replaces]),
      [[cardOf('redraw_control'), shownCards.redraw_control]],
      'only the replacement that is to be kept is in the store',
    );
    h.outbox.release();
    await h.quiet();
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('stores the line that replaces the card of a decided approval in the write that stores the decided record', async () => {
    const h = harness();
    const asked = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
    const decided = approvalRecord({ state: 'denied', resolvedAt: CLOCK_EPOCH_MS, message: asked });
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      effects: [
        { type: 'put_approval', record: decided },
        { type: 'approval_outcome', refs: [asked], state: 'denied', summary: decided.summary },
      ],
    });
    const record = h.begin('s-1');
    const writes = h.store.writes.length;
    // The chat service takes nothing meanwhile: what was stored to be sent stays in the store.
    h.outbox.hold();

    h.message('s-1', 'm-2');

    assert.deepEqual(
      written(h.store, writes),
      [['putApproval apr-1', 'putPendingPost kept-1']],
      'the decided record and the line for its card are one write',
    );
    // Stored with the place of the card it replaces: a later run can still apply it.
    assert.deepEqual(h.store.listPendingPosts(), [
      {
        id: 'kept-1',
        to: { channel: CHANNEL, threadTs: record.thread.threadTs },
        item: cardOf('approval denied'),
        replaces: asked,
        createdAt: CLOCK_EPOCH_MS,
      },
    ]);
    assert.equal(textOf(h.chat.content(asked)), 'may I', 'nothing has left yet');

    h.outbox.release();
    await h.quiet();
    assert.equal(textOf(h.chat.content(asked)), 'approval denied');
    assert.equal(h.chat.updateCount(asked), 1);
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('stores the control card that is drawn again in the write that stores the record with its mode', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.script.set_mode = (input) => ({ record: { mode: input.mode }, effects: [{ type: 'redraw_control' }] });
    const record = h.begin('s-1');
    await h.quiet();
    const control = { channel: CHANNEL, ts: h.sessions.get('s-1')?.controlTs as string };
    const writes = h.store.writes.length;
    // The chat service takes nothing meanwhile: what was stored to be sent stays in the store.
    h.outbox.hold();

    assert.equal(h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false }), true);

    assert.deepEqual(
      written(h.store, writes),
      [['putSession s-1', 'putPendingPost kept-1']],
      'the record with the mode and the card that shows it are one write',
    );
    assert.equal(h.store.getSession('s-1')?.mode, 'auto');
    // Stored with the place of the card it replaces: a later run can still apply it.
    assert.deepEqual(h.store.listPendingPosts(), [
      {
        id: 'kept-1',
        to: { channel: CHANNEL, threadTs: record.thread.threadTs },
        item: cardOf('control'),
        replaces: control,
        createdAt: CLOCK_EPOCH_MS,
      },
    ]);
    assert.equal(textOf(h.chat.content(control)), 'say control', 'nothing has left yet');

    h.outbox.release();
    await h.quiet();
    assert.equal(textOf(h.chat.content(control)), 'control');
    assert.equal(h.chat.updateCount(control), 1);
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('keeps the redraw of a control card for the next run when the process goes away before it has left: with the rules of session.ts and present.ts it is stored in the write that stores the mode, and the run that finds the record sends it', async () => {
    // The run before, with the rules of `session.ts`: a task whose turn is over, in approval mode.
    const first = harness({ scripted: false });
    first.driver.script(eachSend((agent) => answerTurn(agent, 'The notes are written.')));
    first.begin('s-1');
    await first.quiet();
    const controlTs = first.store.getSession('s-1')?.controlTs;
    assert.ok(controlTs !== undefined, 'the control card is posted, and the record names its place');
    const control = { channel: CHANNEL, ts: controlTs };
    const offered = (h: Harness): string[] => h.chat.buttons(control).map((button) => button.actionId);
    const redraws = (h: Harness): PendingPost[] =>
      h.store.listPendingPosts().filter((post) => post.replaces?.ts === controlTs);
    assert.deepEqual(offered(first), [ACTIONS.setAuto], 'the card offers the switch to automatic mode');

    // The owner presses that button while the chat service takes nothing.
    first.outbox.hold();
    const writes = first.store.writes.length;
    assert.equal(first.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false }), true);
    const kept = redraws(first);
    assert.equal(kept.length, 1, 'the redraw of the card is in the store');
    assert.deepEqual(
      written(first.store, writes),
      [['putSession s-1', `putPendingPost ${kept[0]?.id}`]],
      'and came there in the write that stores the record with the mode',
    );
    assert.equal(first.store.getSession('s-1')?.mode, 'auto');
    assert.deepEqual(offered(first), [ACTIONS.setAuto], 'nothing has left: the card shows the mode before');

    // The process goes away. The next run finds the record in automatic mode: it draws no card
    // by itself, and sends what the store holds.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.equal(second.store.getSession('s-1')?.mode, 'auto');
    assert.deepEqual(
      offered(second),
      [ACTIONS.setAsk],
      'the card shows automatic mode and offers the way back',
    );
    assert.equal(second.chat.updateCount(control), 1);
    assert.deepEqual(redraws(second), [], 'what was sent is not kept');
    assert.deepEqual(
      second.outbox.calls.filter((call) => call.op === 'update' && call.ref.ts === controlTs),
      [],
      'the run that found the record queued no redraw of its own',
    );
  });

  it('drops what waits in a session at rest that is told that its project is gone, with the rules of session.ts and present.ts: the notice that names the messages is stored in the write that stores the record without them, and no agent is opened', async () => {
    const first = harness({ scripted: false });
    const waiting: OwnerMessage[] = [
      { id: 'm-1', text: 'the first message', directives: '["claude","website","ask"]' },
      { id: 'm-2', text: 'a second message' },
    ];
    const record = first.record('s-1', { project: 'website', agentSessionId: 'agent-session-1', waiting });
    first.store.putSession(record);
    const thread = { channel: CHANNEL, threadTs: record.thread.threadTs };
    const told = (dropped: number): Outgoing => cardMessage(notices.projectGone('website', dropped));

    // The chat service takes nothing while the owner replies in the thread.
    first.outbox.hold();
    const writes = first.store.writes.length;
    first.clock.advance(60_000);
    assert.equal(first.sessions.deliver('s-1', { type: 'project_gone' }), true);

    assert.deepEqual(first.outbox.calls, [
      {
        op: 'post',
        to: thread,
        message: told(2),
        options: { durable: true, alternatives: [], sessionId: 's-1' },
      },
    ]);
    const kept = first.store.listPendingPosts();
    assert.deepEqual(
      kept.map((post) => post.item),
      [told(2)],
      'the notice is in the store',
    );
    assert.deepEqual(
      written(first.store, writes),
      [['putSession s-1', `putPendingPost ${kept[0]?.id}`]],
      'and came there in the write that stores the record without the messages',
    );
    // The record is what it was without what waited: the conversation is still its own.
    assert.deepEqual(first.store.getSession('s-1'), { ...record, waiting: [], activeAt: first.clock.now() });
    assert.deepEqual(first.launched, [], 'no agent was launched');
    assert.deepEqual(first.driver.opened, []);

    // The process goes away before the notice has left: the next run sends it, once, and says
    // nothing of messages a second time.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();
    const said = (): Outgoing[] =>
      second.chat
        .thread(record.thread)
        .filter((message) => message.author === 'bridge')
        .map((message) => message.content);
    assert.deepEqual(said(), [told(2)]);
    assert.deepEqual(second.store.listPendingPosts(), [], 'what was sent is not kept');

    // Whatever the owner does there later is answered the same way, with nothing left to drop:
    // a word that is not kept, and no write but the time of the last activity.
    const before = second.store.writes.length;
    second.clock.advance(120_000);
    assert.equal(second.sessions.deliver('s-1', { type: 'project_gone' }), true);
    await second.quiet();
    assert.deepEqual(said(), [told(2), told(0)]);
    assert.deepEqual(second.outbox.calls.at(-1), {
      op: 'post',
      to: thread,
      message: told(0),
      options: { durable: false, alternatives: [], sessionId: 's-1' },
    });
    assert.deepEqual(written(second.store, before), [['putSession s-1']]);
    assert.deepEqual(second.store.getSession('s-1'), {
      ...record,
      waiting: [],
      activeAt: second.clock.now(),
    });
    assert.deepEqual(second.launched, []);
  });

  it('still replaces the card of a decided approval, once, when the write of its input fails', async () => {
    const h = harness();
    const asked = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
    const decided = approvalRecord({ state: 'denied', resolvedAt: CLOCK_EPOCH_MS, message: asked });
    h.script.begin = () => ({ stage: 'queued' });
    h.script.message = () => ({
      effects: [
        { type: 'put_approval', record: decided },
        { type: 'approval_outcome', refs: [asked], state: 'denied', summary: decided.summary },
      ],
    });
    h.begin('s-1');
    h.store.failNext('batch');

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.equal(h.store.getApproval('apr-1'), undefined, 'nothing of the input was written');
    assert.equal(textOf(h.chat.content(asked)), 'approval denied');
    assert.equal(h.chat.updateCount(asked), 1);
    assert.deepEqual(h.store.listPendingPosts(), []);
  });

  it('shows the activity of a session as one message of its own, and answers the first call for it with its place', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.activity] });
    h.script.message = (input) => ({
      effects: input.message.id === 'm-end' ? [fx.activityDone] : [fx.activity, fx.activity],
    });
    const record = h.begin('s-1');
    await h.quiet();
    h.message('s-1', 'm-2');
    await h.quiet();

    const to = { channel: CHANNEL, threadTs: record.thread.threadTs };
    assert.deepEqual(
      h.outbox.calls,
      [1, 2, 3].map(() => ({ op: 'activity', key: 's-1', to, card: card('activity queued') })),
    );
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:activity', 'message:m-2']);
    const shownAt = only(h.chat.thread(record.thread)).ref;
    assert.deepEqual(h.applied[1]?.input, { type: 'posted', slot: 'activity', ref: shownAt });

    h.message('s-1', 'm-end');
    assert.deepEqual(h.outbox.calls.at(-1), { op: 'endActivity', key: 's-1', card: card('activity done') });
    await h.quiet();

    // The next activity is a new message, and its first call is answered again.
    h.message('s-1', 'm-3');
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-end', 'message:m-3', 'posted:activity']);
    assert.equal(h.chat.thread(record.thread).length, 2);
  });

  it('does not take the place of an activity message that has ended for the place of the one that follows', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.activity, fx.activityDone, fx.activity] });
    h.outbox.hold();
    const record = h.begin('s-1');
    await settle();

    h.outbox.release();
    await h.quiet();

    const messages = h.chat.thread(record.thread);
    assert.deepEqual(
      messages.map((message) => textOf(message.content)),
      ['activity done', 'activity queued'],
    );
    assert.deepEqual(
      h.applied.slice(1).map((entry) => entry.input),
      [{ type: 'posted', slot: 'activity', ref: messages[1]?.ref }],
    );
  });

  it('carries the other effects out when one cannot be presented or the outbox throws, and logs it', async () => {
    const h = harness();
    h.present = (effect) => {
      if (effect.type === 'say' && effect.what.kind === 'busy') throw new Error('cannot present');
      return undefined;
    };
    h.script.begin = () => ({
      stage: 'queued',
      effects: [fx.say('busy'), fx.activity, fx.say('control', { slot: 'control' })],
    });
    h.outbox.activity = () => {
      throw new Error('the outbox is broken');
    };

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control']);
    assert.deepEqual(
      h.logs.map((entry) => [entry.level, entry.fields.error]),
      [
        ['error', 'Error'],
        ['error', 'Error'],
      ],
    );
  });

  it('survives an outbox whose promise rejects, although it promises not to', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.outbox.post = () => Promise.reject(new Error('the outbox is broken'));

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
    assert.equal(only(h.logs).level, 'error');
  });
});

// ----------------------------------------------------------------------------- a driver played by hand

/**
 * An agent driver with one session whose every answer the test decides: for what the scripted
 * driver refuses to play, such as a read of the events that rejects, an interrupt that rejects
 * and a session that says something after the bridge has given up on it.
 */
function handAgent() {
  const buffer: AgentEvent[] = [];
  let waiter:
    | { resolve: (result: IteratorResult<AgentEvent>) => void; reject: (error: Error) => void }
    | undefined;
  let over = false;
  let broken: Error | undefined;
  let host: DriverHost | undefined;
  let spec: SessionSpec | undefined;
  const events: AsyncIterable<AgentEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const event = buffer.shift();
        if (event !== undefined) return Promise.resolve({ value: event, done: false });
        if (broken !== undefined) {
          const error = broken;
          broken = undefined;
          over = true;
          return Promise.reject(error);
        }
        if (over) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<AgentEvent>>((resolve, reject) => {
          waiter = { resolve, reject };
        });
      },
    }),
  };
  const hand = {
    /** What was called on the driver and on its session, oldest first. */
    calls: [] as string[],
    /** What `processGroups()` answers. */
    groups: untyped<{ groups: number[]; readAt: number }>({ groups: [], readAt: 0 }),
    send: async (): Promise<void> => {},
    setMode: async (): Promise<'now' | 'next_turn'> => 'now',
    interrupt: async (): Promise<void> => {},
    /** By default the stream ends when the session is closed. */
    close: async (): Promise<void> => hand.end(),
    host: (): DriverHost => host as DriverHost,
    spec: (): SessionSpec => spec as SessionSpec,
    emit(event: AgentEvent): void {
      const waiting = waiter;
      waiter = undefined;
      if (waiting === undefined) buffer.push(event);
      else waiting.resolve({ value: event, done: false });
    },
    /** End the stream of events. */
    end(): void {
      over = true;
      const waiting = waiter;
      waiter = undefined;
      waiting?.resolve({ value: undefined, done: true });
    },
    /** Make the read of the events reject. */
    fail(error: Error): void {
      const waiting = waiter;
      waiter = undefined;
      if (waiting === undefined) {
        broken = error;
      } else {
        over = true;
        waiting.reject(error);
      }
    },
    driver: untyped<AgentDriver>(undefined),
  };
  const port: AgentSession = {
    events,
    send: (_text, id) => {
      hand.calls.push(`send ${id}`);
      return hand.send();
    },
    setMode: (mode) => {
      hand.calls.push(`setMode ${mode}`);
      return hand.setMode();
    },
    interrupt: () => {
      hand.calls.push('interrupt');
      return hand.interrupt();
    },
    close: () => {
      hand.calls.push('close');
      return hand.close();
    },
    processGroups: () => hand.groups,
  };
  hand.driver = {
    agent: 'claude',
    unsandboxed: false,
    open: async (opening, handed) => {
      hand.calls.push('open');
      spec = opening;
      host = handed;
      return port;
    },
  };
  return hand;
}

// ----------------------------------------------------------------------------- opening an agent

describe('sessions: opening an agent', SUITE, () => {
  it('opens the session of the driver with a spec built from the record and the launch, and answers opened', async () => {
    const h = harness();
    h.script = lifecycle();

    const record = h.begin('s-1', { mode: 'auto', cwd: '/work/elsewhere', project: 'web' });
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'opened']);
    assert.deepEqual(h.driver.opened, [
      {
        sessionId: 's-1',
        agent: 'claude',
        mode: 'auto',
        fence: { ...FENCE, cwd: '/work/elsewhere' },
        model: MODEL,
        effort: 'high',
        instructions: 'answer briefly',
        env: { HOME: '/work/home', BRIDGE_SECRET: 'env-value-that-must-not-be-logged' },
      },
    ]);
    assert.deepEqual(only(h.launched), {
      ...record,
      phase: 'starting',
      waiting: [{ id: 's-1-m1', text: 'first message of s-1' }],
    });
  });

  it('resumes the agent session the effect names, and leaves out what the launch does not say', async () => {
    const h = harness({
      launch: (record) => ({
        fence: { ...FENCE, cwd: record.cwd },
        model: MODEL,
        instructions: '',
        env: {},
      }),
    });
    h.script = lifecycle();
    h.driver.agentSessions.add('claude-session-9');

    h.begin('s-1', { agentSessionId: 'claude-session-9' });
    await h.quiet();

    assert.deepEqual(only(h.driver.opened), {
      sessionId: 's-1',
      agent: 'claude',
      mode: 'ask',
      fence: FENCE,
      model: MODEL,
      instructions: '',
      resume: 'claude-session-9',
      env: {},
    });
  });

  it('opens the agent in ask on a machine where automatic mode is not available, whatever the record says', async () => {
    const h = harness({ autoAvailable: false });
    h.script = lifecycle();
    // Rules that put a session into automatic mode all the same.
    h.script.begin = (input) => ({
      stage: 'queued',
      record: { waiting: [input.message], mode: 'auto' },
      effects: [fx.slotRequest],
    });

    h.begin('s-1');
    await h.quiet();

    assert.equal(only(h.driver.opened).mode, 'ask');
  });

  it('hands every event of the agent to the session in order, and the end of the stream as agent_ended', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    const events: AgentEvent[] = [
      { type: 'session', agentSessionId: agent.agentSessionId, model: MODEL },
      { type: 'turn_start' },
      { type: 'text', text: 'working on it' },
      { type: 'usage', inputTokens: 10, outputTokens: 2 },
      { type: 'turn_end', outcome: 'completed' },
    ];

    for (const event of events) agent.emit(event);
    await h.quiet();

    assert.deepEqual(
      h.applied.slice(3).map((entry) => entry.input),
      events.map((event) => ({ type: 'agent', event })),
    );
    assert.equal(h.sessions.get('s-1')?.agentSessionId, agent.agentSessionId);

    agent.die('the process is gone');
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(8), ['agent:fatal', 'agent_ended']);
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
  });

  it('drops what a driver says after a fatal event: no event follows one', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.begin('s-1');
    await h.quiet();

    hand.emit({ type: 'fatal', message: 'the process died', resumable: true });
    hand.emit({ type: 'text', text: 'said after its death' });
    hand.emit({ type: 'turn_end', outcome: 'completed' });
    hand.end();
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['agent:fatal', 'agent_ended']);
  });

  it('kills what the record still names of an earlier run before it opens, with the time the groups were read', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.begin = (input) => ({
      stage: 'queued',
      record: { waiting: [input.message], processGroups: [GROUP, OTHER_GROUP], processGroupsAt: 1234 },
      effects: [fx.slotRequest],
    });
    h.journal.length = 0;

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.processes.kills, [
      { groups: [GROUP, OTHER_GROUP], startedBefore: 1234, survived: [] },
    ]);
    assert.deepEqual(
      h.journal.filter((line) => line.startsWith('kill') || line.startsWith('open')),
      [`kill ${GROUP}+${OTHER_GROUP}`, 'open s-1'],
    );
    // The agent runs none of them, so the first reading takes them out of the record.
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'opened', 'groups:@0']);
    assert.deepEqual(h.sessions.get('s-1')?.processGroups, []);
  });

  it('answers open_failed, and opens nothing, when a process group of an earlier run survives', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.begin = (input) => ({
      stage: 'queued',
      record: { waiting: [input.message], processGroups: [GROUP, OTHER_GROUP], processGroupsAt: 1234 },
      effects: [fx.slotRequest],
    });
    h.processes.survivors.add(OTHER_GROUP);

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('leftovers'));
    assert.equal(h.driver.opened.length, 0);
    assert.deepEqual(h.launched, [], 'nothing was launched either');
    assert.deepEqual(only(h.logs.filter((entry) => entry.level === 'error')).fields, {
      sessionId: 's-1',
      survivors: [OTHER_GROUP],
    });
  });

  it('leaves process groups without a reading time alone, and opens', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.begin = (input) => ({
      stage: 'queued',
      record: { waiting: [input.message], processGroups: [GROUP] },
      effects: [fx.slotRequest],
    });

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.processes.kills, []);
    assert.equal(h.driver.opened.length, 1);
  });

  it('answers open_failed with the words of the launch when it throws, and does not log them', async () => {
    const h = harness({
      launch: () => {
        throw new Error('the project directory is gone: words-for-the-owner');
      },
    });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.applied.at(-1)?.input, {
      type: 'open_failed',
      message: 'the project directory is gone: words-for-the-owner',
    });
    assert.equal(h.driver.opened.length, 0);
    assert.ok(!JSON.stringify(h.logs).includes('words-for-the-owner'));
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
  });

  it('cuts a reason of any length to what a message can show', async () => {
    const h = harness({
      launch: () => {
        throw new Error('x'.repeat(50_000));
      },
    });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.applied.at(-1)?.input, { type: 'open_failed', message: 'x'.repeat(2000) });
  });

  it('hands the launch a record of its own: what the launch does to it changes nothing', async () => {
    const h = harness({
      launch: (record) => {
        record.title = 'changed by the launch';
        record.waiting.length = 0;
        return { fence: FENCE, model: MODEL, instructions: '', env: {} };
      },
    });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.equal(h.sessions.get('s-1')?.title, 'task of s-1');
    assert.deepEqual(h.agent('s-1').sends, [{ text: 'first message of s-1', id: 's-1-m1' }]);
  });

  it('answers open_failed with the line for a reason nobody knows when what the launch throws carries no words', async () => {
    const h = harness({
      launch: () => {
        throw untyped<Error>(undefined);
      },
    });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.applied.at(-1)?.input, refused('unknown'));
  });

  // What a driver throws from `open` was written for a log and can name a path of the machine.
  // Whatever it is, the session hears the one line that says the reason is in the log, and the
  // log gets the kind of the error and its text: the message of an error, or a text that was
  // thrown in place of one.
  const REFUSED: readonly [what: string, thrown: unknown, kind: string, text: string][] = [
    ['an error with words', new Error(DRIVER_WORDS), 'Error', DRIVER_WORDS],
    ['an error of a kind of its own', new SpawnError(DRIVER_WORDS), 'SpawnError', DRIVER_WORDS],
    ['an error whose words are blank', new Error('  '), 'Error', '  '],
    ['an error with more words than the log keeps', new Error('x'.repeat(50_000)), 'Error', 'x'.repeat(1000)],
    ['a text in place of an error', DRIVER_WORDS, 'string', DRIVER_WORDS],
    ['nothing at all', undefined, 'undefined', ''],
  ];

  for (const [what, thrown, kind, text] of REFUSED) {
    it(`answers open_failed with the line for a refusal of the driver when the driver rejects the open with ${what}, and logs the kind and the text of it`, async () => {
      const h = harness({ drivers: { claude: refusing(() => Promise.reject(thrown)) } });
      h.script = lifecycle();

      h.begin('s-1');
      await h.quiet();

      assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
      assert.deepEqual(h.applied.at(-1)?.input, refused('driver'));
      assert.deepEqual(driverWordsIn(h.applied), [], 'no input of the session holds a word of the driver');
      assert.deepEqual(h.logs, [
        {
          level: 'warn',
          message: 'a driver could not open an agent',
          fields: { sessionId: 's-1', error: kind, message: text },
        },
      ]);
      assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
    });
  }

  it('shows the owner the line of render.ts for a refusal of the driver, and no word of the driver, when the rules of session.ts hear that the driver refused the open', async () => {
    const h = harness({ scripted: false });
    h.driver.failNextOpen(new Error(DRIVER_WORDS));

    const record = h.begin('s-1');
    await h.quiet();

    const said = h.chat.thread(record.thread).filter((message) => message.author === 'bridge');
    const failure = said.at(-1)?.content;
    assert.ok(failure?.kind === 'card', 'the thread ends on a card');
    assert.equal(
      failure.card.code,
      agentFailures.open('driver'),
      'which gives the line of render.ts as the reason',
    );
    assert.deepEqual(
      driverWordsIn(h.outbox.calls),
      [],
      'nothing the outbox was handed holds a word of the driver',
    );
    assert.deepEqual(driverWordsIn(h.chat.calls()), [], 'and nothing that was sent to chat');
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
  });

  it('answers open_failed with the line for a reason nobody knows when opening fails in a way nobody foresaw, and logs the kind of the error', async () => {
    // A launch that hands back something that cannot be read.
    const unreadable = {
      get model(): string {
        throw new RangeError('text-of-the-error');
      },
    };
    const h = harness({ launch: () => untyped<Launch>(unreadable) });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('unknown'));
    assert.equal(h.driver.opened.length, 0);
    assert.deepEqual(only(h.logs.filter((entry) => entry.level === 'error')).fields, {
      sessionId: 's-1',
      error: 'RangeError',
    });
  });

  it('answers open_failed with the line for a refusal of the driver, and logs the kind and the text of the error, when the driver throws from open instead of rejecting', async () => {
    const h = harness({
      drivers: {
        claude: refusing(() => {
          throw new TypeError(DRIVER_WORDS);
        }),
      },
    });
    h.script = lifecycle();

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('driver'));
    assert.deepEqual(driverWordsIn(h.applied), []);
    assert.deepEqual(only(h.logs).fields, { sessionId: 's-1', error: 'TypeError', message: DRIVER_WORDS });
  });

  it('answers open_failed when the machine has no driver for the agent of the session', async () => {
    const h = harness();
    h.script = lifecycle();

    h.begin('s-1', { agent: 'codex' });
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('noDriver'));
    assert.equal(h.driver.opened.length, 0);
  });

  it('opens no agent for a session that holds no slot, and none for one that has an agent', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.resume = () => ({ effects: [fx.open] });
    h.script.open_failed = () => ({});
    h.store.putSession(h.record('s-no-slot'));

    h.sessions.deliver('s-no-slot', { type: 'resume' });
    assert.deepEqual(h.applied.at(-1)?.input, refused('noSlot'));

    await opened(h, 's-1');
    h.sessions.deliver('s-1', { type: 'resume' });
    assert.deepEqual(h.applied.at(-1)?.input, refused('running'));

    assert.equal(h.driver.opened.length, 1);
    await h.quiet();
  });

  it('names the reason in its log where it does not open an agent, and never writes the line it hands the session', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.resume = () => ({ effects: [fx.open] });
    h.script.open_failed = () => ({});
    h.store.putSession(h.record('s-no-slot'));

    h.sessions.deliver('s-no-slot', { type: 'resume' });
    await opened(h, 's-1');
    h.sessions.deliver('s-1', { type: 'resume' });
    h.begin('s-2', { agent: 'codex' });
    await h.quiet();

    assert.deepEqual(
      h.logs.filter((entry) => entry.message === 'an agent was not opened').map((entry) => entry.fields),
      [
        { sessionId: 's-no-slot', reason: 'noSlot' },
        { sessionId: 's-1', reason: 'running' },
        { sessionId: 's-2', reason: 'noDriver' },
      ],
    );
    const logged = JSON.stringify(h.logs);
    for (const reason of ['noSlot', 'running', 'noDriver'] as const) {
      assert.ok(!logged.includes(agentFailures.open(reason)), reason);
    }
  });

  it('answers open_failed when the open has not settled in time, and does not open the session again while that open is out', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    // What the late agent does the moment it starts: it says something and asks for something.
    h.driver.scriptNext(async (session) => {
      session.emit({ type: 'text', text: 'said by an agent nobody waits for' });
      void session.decide(permissionRequest());
      await session.untilEnded();
    });
    h.begin('s-1');
    await settle();

    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs - 1);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted']);
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('timeout'));

    // The session asks again while the first open is still out: it is refused at once.
    h.message('s-1', 'm-2');
    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2', 'slot:granted', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('pending'));
    assert.equal(h.driver.opened.length, 1, 'one session never has two agents');

    // The agent arrives after all: it is closed, and nothing of it reaches the session.
    release();
    await h.quiet();
    const late = h.agent('s-1');
    assert.equal(late.closed, true);
    assert.equal(late.streamEnded, true);
    assert.deepEqual(only(late.decisions).decision, {
      allow: false,
      message: denyMessage({ why: 'cancelled' }),
    });
    assert.equal(h.inputs('s-1').length, 6);

    // Now that the open has settled, the session can be opened again.
    h.message('s-1', 'm-3');
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(6), ['message:m-3', 'slot:granted', 'opened']);
    assert.equal(h.driver.opened.length, 2);
    assert.notEqual(h.agent('s-1'), late);
  });

  it('opens the session again once an open that timed out has failed', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    h.driver.failNextOpen(new Error('gave up'));
    h.begin('s-1');
    await settle();
    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs);
    release();
    await h.quiet();
    assert.deepEqual(
      h.inputs('s-1'),
      ['begin:s-1-m1', 'slot:granted', 'open_failed'],
      'the late failure is not told twice',
    );

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2', 'slot:granted', 'opened']);
  });

  it('logs the kind and the text of what the driver rejects an open with after the open has timed out, and tells the session nothing more', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    h.driver.failNextOpen(new SpawnError(DRIVER_WORDS));
    h.begin('s-1');
    await settle();
    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs);
    assert.deepEqual(h.applied.at(-1)?.input, refused('timeout'));

    release();
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'open_failed']);
    assert.deepEqual(driverWordsIn(h.applied), [], 'no input of the session holds a word of the driver');
    assert.deepEqual(h.logs.at(-1), {
      level: 'warn',
      message: 'a driver could not open an agent',
      fields: { sessionId: 's-1', error: 'SpawnError', message: DRIVER_WORDS },
    });
  });

  it('does not let an open that is answered in time time out afterwards', async () => {
    const h = harness();
    h.script = lifecycle();
    await opened(h, 's-1');

    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs * 2);

    assert.ok(!h.inputs('s-1').includes('open_failed'));
  });
});

describe('sessions: the model of an agent', SUITE, () => {
  it('closes an agent that runs another model than it was opened with, and hands the session a fatal event in place of what it said', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    agent.emit({ type: 'session', agentSessionId: agent.agentSessionId, model: 'another-model' });
    agent.emit({ type: 'turn_start' });
    agent.emit({ type: 'text', text: 'an answer from the wrong model' });
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['agent:fatal', 'agent_ended']);
    const fatal = h.applied[3]?.input;
    assert.ok(fatal?.type === 'agent' && fatal.event.type === 'fatal');
    assert.equal(fatal.event.resumable, false);
    assert.equal(
      fatal.event.message,
      agentFailures.wrongModel('another-model', MODEL),
      'the words are those of render.ts',
    );
    assert.ok(fatal.event.message.includes('another-model'), 'it names the model the agent runs');
    assert.ok(fatal.event.message.includes(MODEL), 'and the model it was opened with');
    assert.equal(agent.closed, true);
    assert.equal(
      h.sessions.get('s-1')?.agentSessionId,
      undefined,
      'the session event never reached the session',
    );
    assert.ok(!JSON.stringify(h.logs).includes('another-model'), 'what the agent reported is not logged');
  });

  it('passes on a session event with the model the agent was opened with', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    agent.announce();
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['agent:session']);
    assert.equal(agent.closed, false);
  });

  it('cuts a model name of any length short in the message, and shows it on one line', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    agent.emit({
      type: 'session',
      agentSessionId: agent.agentSessionId,
      model: `first\nsecond ${'x'.repeat(50_000)}`,
    });
    await h.quiet();

    const fatal = h.applied[3]?.input;
    assert.ok(fatal?.type === 'agent' && fatal.event.type === 'fatal');
    assert.ok(fatal.event.message.length < 500);
    assert.ok(fatal.event.message.includes('first second'));
  });
});

// ----------------------------------------------------------------------------- calls on an open agent

describe('sessions: calls on an open agent', SUITE, () => {
  it('sends a message to the agent with its text and its id', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.deepEqual(agent.sends, [
      { text: 'first message of s-1', id: 's-1-m1' },
      { text: 'text of m-2', id: 'm-2' },
    ]);
    assert.ok(!h.inputs('s-1').includes('send_failed:m-2'));
  });

  it('answers a send that the agent rejects with send_failed', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.begin('s-1');
    await h.quiet();
    hand.send = () => Promise.reject(new Error('the agent ended before it had the message'));

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.deepEqual(hand.calls, ['open', 'send s-1-m1', 'send m-2']);
    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2', 'send_failed:m-2']);
  });

  it('answers a send that throws at once with send_failed', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.begin('s-1');
    await h.quiet();
    hand.send = () => {
      throw new Error('thrown, not rejected');
    };

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2', 'send_failed:m-2']);
  });

  it('answers a send for a session without an open agent with send_failed', () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [{ type: 'agent_send', message: { id: 'm-1', text: 'to nobody' } }],
    });

    h.begin('s-1');

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'send_failed:m-1']);
  });

  it('sets the mode of the agent and answers mode_applied with when it takes effect', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    const agent = await opened(h, 's-1');

    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    await h.quiet();
    agent.setModeResult = 'next_turn';
    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'ask', announce: false });
    await h.quiet();

    assert.equal(agent.mode, 'ask');
    assert.deepEqual(h.inputs('s-1').slice(3), [
      'set_mode:auto',
      'mode_applied:now',
      'set_mode:ask',
      'mode_applied:next_turn',
    ]);
  });

  it('starts the calls of one input in the order of its effects', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.script.opened = (_input, state) => ({
      stage: 'running',
      record: { waiting: [] },
      effects: [
        { type: 'agent_set_mode', mode: 'auto' },
        ...state.record.waiting.map((message): SessionEffect => ({ type: 'agent_send', message })),
      ],
    });

    h.begin('s-1');
    await h.quiet();

    assert.deepEqual(hand.calls, ['open', 'setMode auto', 'send s-1-m1']);
  });

  it('only logs a mode the agent rejects, or one that is sent to no agent', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    h.begin('s-1');
    await h.quiet();
    hand.setMode = () => Promise.reject(new Error('no'));
    h.store.putSession(h.record('s-rest'));

    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    h.sessions.deliver('s-rest', { type: 'set_mode', mode: 'auto', announce: false });
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['set_mode:auto']);
    assert.deepEqual(
      h.logs.map((entry) => entry.level),
      ['warn', 'warn'],
    );
  });

  it('does not pass on what a mode call resolves with once the agent was told to end', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    const answer = Promise.withResolvers<'now' | 'next_turn'>();
    hand.setMode = () => answer.promise;
    hand.close = () => new Promise(() => {});
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }, fx.close] });
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    answer.resolve('now');
    await settle();

    assert.deepEqual(h.inputs('s-1').slice(3), ['set_mode:auto']);
  });

  it('does not pass on what a mode call resolves with once the stream of the agent has ended', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    const answer = Promise.withResolvers<'now' | 'next_turn'>();
    hand.setMode = () => answer.promise;
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    // The agent ends by itself, without a word, while the call is still out.
    hand.end();
    await settle();
    answer.resolve('now');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['set_mode:auto', 'agent_ended']);
  });

  it('stops an agent in one chain: interrupt, then close', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    agent.emit({ type: 'turn_start' });
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await settle();
    assert.deepEqual(
      agent.calls.map((call) => call.method),
      ['send', 'interrupt'],
      'the turn has not ended, so the session is not closed yet',
    );

    agent.emit({ type: 'turn_end', outcome: 'interrupted' });
    await h.quiet();
    assert.deepEqual(
      agent.calls.map((call) => call.method),
      ['send', 'interrupt', 'close'],
    );
    assert.deepEqual(h.inputs('s-1').slice(4), ['stop:owner', 'agent:turn_end', 'agent_ended']);
  });

  it('closes an agent whose interrupt rejects', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.interrupt = () => Promise.reject(new Error('cannot interrupt'));
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();

    assert.deepEqual(hand.calls.slice(2), ['interrupt', 'close']);
    assert.deepEqual(h.inputs('s-1').slice(3), ['stop:owner', 'agent_ended']);
  });

  it('closes an agent whose interrupt throws at once', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.interrupt = () => {
      throw new Error('thrown, not rejected');
    };
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();

    assert.deepEqual(hand.calls.slice(2), ['interrupt', 'close']);
  });

  it('closes an agent without interrupting it for agent_close', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.stop = () => ({ stage: 'closing', effects: [fx.close] });
    const agent = await opened(h, 's-1');

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();

    assert.deepEqual(
      agent.calls.map((call) => call.method),
      ['send', 'close'],
    );
    assert.deepEqual(h.inputs('s-1').slice(3), ['stop:owner', 'agent_ended']);
  });

  it('ends an agent once, however often it is asked to', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.script.stop = () => ({ stage: 'closing', effects: [fx.close, fx.stop, fx.close] });
    hand.close = () => new Promise(() => {});
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await settle();

    assert.deepEqual(hand.calls.slice(2), ['close']);
  });

  it('logs an effect on an agent that is not open, and does nothing', () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.stop, fx.close] });

    h.begin('s-1');

    assert.deepEqual(
      h.logs.map((entry) => [entry.level, entry.fields]),
      [
        ['warn', { sessionId: 's-1' }],
        ['warn', { sessionId: 's-1' }],
      ],
    );
  });

  it('hands the session no word of what a driver threw, whichever call it threw from: a send, a mode, an interrupt, a close or a read of its events', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    h.begin('s-1');
    await h.quiet();
    const fail = (): Promise<never> => Promise.reject(new SpawnError(DRIVER_WORDS));
    hand.send = fail;
    hand.setMode = fail;
    hand.interrupt = fail;
    hand.close = fail;

    h.message('s-1', 'm-2');
    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    await h.quiet();
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();
    hand.fail(new SpawnError(DRIVER_WORDS));
    await h.quiet();

    assert.deepEqual(hand.calls.slice(2), ['send m-2', 'setMode auto', 'interrupt', 'close']);
    assert.deepEqual(h.inputs('s-1').slice(3), [
      'message:m-2',
      'set_mode:auto',
      'send_failed:m-2',
      'stop:owner',
      'agent:fatal',
      'agent_ended',
    ]);
    // A send that failed is told as that, and a read that failed with the kind of its error.
    assert.deepEqual(h.applied.at(-2)?.input, {
      type: 'agent',
      event: { type: 'fatal', message: agentFailures.brokenStream('SpawnError'), resumable: true },
    });
    assert.deepEqual(driverWordsIn(h.applied), [], 'no input of the session holds a word of the driver');
    // The log names the kind of each error, and holds its text for none of these calls.
    assert.deepEqual(
      h.logs.map((entry) => [entry.message, entry.fields.error]),
      [
        ['an agent did not take a message', 'SpawnError'],
        ['an agent did not take a mode', 'SpawnError'],
        ['a call on an agent failed', 'SpawnError'],
        ['a call on an agent failed', 'SpawnError'],
        ['the events of an agent could not be read', 'SpawnError'],
      ],
    );
    assert.deepEqual(driverWordsIn(h.logs), []);
  });
});

describe('sessions: an agent that does not end', SUITE, () => {
  it('kills the process groups itself when the stream has not ended in time, and hands in agent_ended', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdEnd = true;
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS - 10 };
    const agent = await opened(h, 's-1');
    assert.deepEqual(h.sessions.get('s-1')?.processGroups, [GROUP]);
    h.processes.survivors.add(OTHER_GROUP);

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await settle();
    assert.equal(agent.closed, true);
    assert.equal(agent.streamEnded, false, 'the driver does not get done');

    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs - 500);
    assert.deepEqual(h.processes.kills, []);
    assert.ok(!h.inputs('s-1').includes('agent_ended'));
    // The agent started something since its groups were last read.
    agent.processGroups = { groups: [OTHER_GROUP], readAt: h.clock.now() };
    await h.clock.advanceAndSettle(500);

    assert.deepEqual(h.processes.kills, [
      {
        groups: [GROUP, OTHER_GROUP],
        startedBefore: CLOCK_EPOCH_MS + LIMITS.closeTimeoutMs,
        survived: [OTHER_GROUP],
      },
    ]);
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.equal(h.inputs('s-1').filter((label) => label === 'agent_ended').length, 1);
    assert.deepEqual(only(h.logs.filter((entry) => entry.level === 'error')).fields, {
      sessionId: 's-1',
      groups: [GROUP, OTHER_GROUP],
      survivors: [OTHER_GROUP],
    });
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');

    // The driver gets done after all: the session does not hear of the end a second time.
    agent.releaseEnd();
    await h.quiet();
    assert.equal(h.inputs('s-1').filter((label) => label === 'agent_ended').length, 1);
  });

  it('counts the time from the request to end, and closes the session itself when the interrupt is still out by then', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.interrupt = () => new Promise(() => {});
    hand.close = () => new Promise(() => {});
    hand.groups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    h.begin('s-1');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs - 1);
    assert.deepEqual(hand.calls.slice(2), ['interrupt'], 'the close waits for the interrupt');
    await h.clock.advanceAndSettle(1);

    assert.deepEqual(
      hand.calls.slice(2),
      ['interrupt', 'close'],
      'the driver is told that the session is over',
    );
    assert.deepEqual(only(h.processes.kills).groups, [GROUP]);
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.deepEqual(only(h.logs.filter((entry) => entry.level !== 'info')).level, 'warn');
  });

  it('can open a session again after it gave up on an agent that never ended its turn', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdEnd = true;
    // An agent that starts a turn and ignores every interrupt.
    h.driver.scriptNext(async (session) => {
      await session.nextSend();
      session.emit({ type: 'turn_start' });
      await session.untilEnded();
    });
    const stuck = await opened(h, 's-1');

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    assert.equal(stuck.interrupting, false, 'the interrupt that was out is over');
    assert.equal(stuck.closed, true, 'because the session was closed');
    assert.equal(stuck.streamEnded, false);
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.equal(h.inputs('s-1').at(-1), 'opened');
    assert.notEqual(h.agent('s-1'), stuck);
    assert.deepEqual(
      stuck.calls.map((call) => call.method),
      ['send', 'interrupt', 'close'],
    );
    assert.deepEqual(stuck.callsAfterEnd, [], 'closed once, although the interrupt came back afterwards');
    stuck.releaseEnd();
    await h.quiet();
  });

  it('does not kill anything when the stream ends in time', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    await opened(h, 's-1');

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs * 2);

    assert.deepEqual(h.processes.kills, []);
    assert.equal(h.inputs('s-1').filter((label) => label === 'agent_ended').length, 1);
  });

  it('drops what an agent says after the runner has answered for it, and denies what it asks', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.close = () => new Promise(() => {});
    h.begin('s-1');
    await h.quiet();
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    const inputs = h.inputs('s-1').length;
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');

    hand.emit({ type: 'text', text: 'said too late' });
    hand.emit({ type: 'turn_end', outcome: 'completed' });
    const decision = await hand.host().decide(permissionRequest(), new AbortController().signal);
    hand.end();
    await h.quiet();

    assert.deepEqual(decision, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.equal(h.inputs('s-1').length, inputs);
  });

  it('turns a read of the events that rejects into a fatal event, tells the driver to close, and then hands in agent_ended', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    const closing = Promise.withResolvers<void>();
    hand.close = () => closing.promise;
    h.begin('s-1');
    await h.quiet();

    hand.fail(new Error('text-of-the-stream-error'));
    await settle();

    assert.deepEqual(h.inputs('s-1').slice(3), ['agent:fatal']);
    assert.deepEqual(h.applied.at(-1)?.input, {
      type: 'agent',
      event: { type: 'fatal', message: agentFailures.brokenStream('Error'), resumable: true },
    });
    assert.deepEqual(hand.calls.slice(2), ['close']);
    assert.ok(!JSON.stringify(h.logs).includes('text-of-the-stream-error'));
    assert.deepEqual(
      only(h.logs.filter((entry) => entry.level === 'error')).fields,
      { sessionId: 's-1', error: 'Error' },
      'the log names the kind of the error, not the line the session is handed',
    );

    closing.resolve();
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['agent:fatal', 'agent_ended']);
  });

  it('hands in agent_ended for a stream that broke when the driver does not close in time either', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.close = () => new Promise(() => {});
    hand.groups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    h.begin('s-1');
    await h.quiet();

    hand.fail(new Error('broken'));
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);

    // The groups go on being read until the agent has ended.
    const heard = h.inputs('s-1').filter((label) => !label.startsWith('groups'));
    assert.deepEqual(heard.slice(-2), ['agent:fatal', 'agent_ended']);
    assert.deepEqual(only(h.processes.kills).groups, [GROUP]);
  });
});

// ----------------------------------------------------------------------------- permission requests

describe('sessions: permission requests', SUITE, () => {
  /** The digest the tests' runner computes for a request. */
  function digestOf(request: PermissionRequest): string {
    return `digest(${approvalSubject(request)})`;
  }

  /** A session whose agent is played by hand, open and with its first message. */
  async function handSession(script: Script = {}) {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = { ...lifecycle(), ...script };
    h.begin('s-1');
    await h.quiet();
    return { h, hand };
  }

  it('gives every call an id of its own, also when two requests carry the same id, and hands the session the request', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    const request = permissionRequest({ id: 'req-1' });

    void agent.decide(request);
    void agent.decide(request);
    await h.quiet();

    assert.deepEqual(
      h.applied.slice(3).map((entry) => entry.input),
      [
        { type: 'permission', callId: 'call-1', request },
        { type: 'permission', callId: 'call-2', request },
      ],
    );
    assert.deepEqual(
      agent.decisions.map((decision) => decision.outcome),
      ['pending', 'pending'],
      'the session decides what becomes of them',
    );
    agent.withdraw(agent.decisions[0] as (typeof agent.decisions)[number]);
    agent.withdraw();
    await h.quiet();
  });

  it('hands a request to the session one turn of the event loop later, behind every event the driver emitted before it asked', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    // The scripted driver asks at once: before the runner has read what was emitted just before.
    agent.emit({ type: 'turn_start' });
    agent.emit({ type: 'step', id: 'step-1', phase: 'start', label: 'Write notes.txt' });
    void agent.decide(permissionRequest());
    agent.emit({ type: 'text', text: 'emitted right after asking' });
    assert.deepEqual(h.inputs('s-1').slice(3), [], 'nothing reaches the session inside the call');
    await Promise.resolve();
    assert.ok(!h.inputs('s-1').includes('permission:call-1'), 'not on a later turn of the promises either');
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), [
      'agent:turn_start',
      'agent:step',
      'agent:text',
      'permission:call-1',
    ]);
    agent.withdraw();
    await h.quiet();
  });

  /**
   * Rules that put every request to the owner, the way `session.ts` does with a request the
   * policy leaves to the owner: while one is open, a message of the owner is the answer to it
   * and is not sent, and a stop denies what is open before it stops the agent.
   */
  function asking(): Script {
    const answerAll = (state: SessionState, message: string): SessionEffect[] =>
      state.approvals.map((open) => fx.permit(open.callId, { allow: false, message }));
    return {
      permission: (input, state) => ({
        stage: 'waiting_approval',
        approvals: [
          ...state.approvals,
          { record: approvalRecord({ id: input.callId }), request: input.request, callId: input.callId },
        ],
      }),
      message: (input, state) =>
        state.stage === 'waiting_approval'
          ? {
              stage: 'running',
              approvals: [],
              effects: answerAll(state, `the owner answered: ${input.message.text}`),
            }
          : { stage: 'running', turn: true, effects: [{ type: 'agent_send', message: input.message }] },
      stop: (_input, state) => ({
        stage: 'closing',
        approvals: [],
        effects: [...answerAll(state, 'stopped'), fx.stop],
      }),
    };
  }

  it('hands a request that is on its way to the session before a message of the owner, which answers it and goes to no agent', async () => {
    const h = harness();
    h.script = { ...lifecycle(), ...asking() };
    const agent = await opened(h, 's-1');
    agent.emit({ type: 'turn_start' });
    const verdict = agent.decide(permissionRequest());

    // The owner writes before the turn of the event loop that would bring the request.
    h.message('s-1', 'm-2');

    assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1', 'message:m-2']);
    assert.deepEqual(await verdict, { allow: false, message: 'the owner answered: text of m-2' });
    await h.quiet();
    assert.deepEqual(
      h.inputs('s-1').slice(3),
      ['permission:call-1', 'message:m-2', 'agent:turn_start'],
      'its turn of the event loop does not hand the request in again',
    );
    assert.deepEqual(agent.sends, [{ text: 'first message of s-1', id: 's-1-m1' }]);
    // The scripted driver writes down a message that is sent while a request is open.
    h.assertClean();
  });

  it('lets the rules of session.ts take a message of the owner for the answer to a request that is on its way: the approval is superseded and no agent gets the message', async () => {
    const h = harness({ scripted: false });
    h.begin('s-1');
    await h.quiet();
    const agent = h.agent('s-1');
    agent.emit({ type: 'turn_start' });
    void agent.decide(permissionRequest());

    h.message('s-1', 'm-2');
    await h.quiet();

    assert.deepEqual(only(agent.decisions).decision, {
      allow: false,
      message: denyMessage({ why: 'answered', text: 'text of m-2' }),
    });
    assert.deepEqual(
      h.store.listApprovals().map((approval) => approval.state),
      ['superseded'],
    );
    assert.deepEqual(agent.sends, [{ text: 'first message of s-1', id: 's-1-m1' }]);
    h.assertClean();
  });

  it('hands every request that is on its way in before what the owner did, in the order the calls were made', async () => {
    const h = harness();
    h.script = { ...lifecycle(), ...asking() };
    const agent = await opened(h, 's-1');
    void agent.decide(permissionRequest({ id: 'req-first' }));
    void agent.decide(permissionRequest({ id: 'req-second' }));

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });

    assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1', 'permission:call-2', 'stop:owner']);
    assert.deepEqual(
      h.applied.slice(3, 5).map((entry) => entry.input.type === 'permission' && entry.input.request.id),
      ['req-first', 'req-second'],
    );
    await h.quiet();
    assert.deepEqual(
      agent.decisions.map((asked) => asked.decision),
      [
        { allow: false, message: 'stopped' },
        { allow: false, message: 'stopped' },
      ],
      'the stop found both requests open and answered them',
    );
    assert.equal(h.inputs('s-1').filter((label) => label.startsWith('permission')).length, 2);
  });

  // Everything `deliver` takes is what the owner did.
  const FROM_THE_OWNER: OwnerInput[] = [
    { type: 'message', message: { id: 'm-2', text: 'more' } },
    { type: 'retract', messageId: 'm-1' },
    { type: 'stop', reason: 'owner' },
    { type: 'set_mode', mode: 'auto', announce: true },
    { type: 'approval_click', approvalId: 'apr-1', choice: 'approve', on: { channel: CHANNEL, ts: '1.2' } },
    { type: 'resume' },
    { type: 'fresh' },
    { type: 'project_gone' },
  ];

  for (const input of FROM_THE_OWNER) {
    it(`hands a request that is on its way in before ${labelOf(input)} of the owner, and once`, async () => {
      const { h, hand } = await handSession({
        permission: () => ({}),
        message: () => ({}),
        stop: () => ({}),
      });
      const answer = hand.host().decide(permissionRequest(), new AbortController().signal);

      assert.equal(h.sessions.deliver('s-1', input), true);

      assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1', labelOf(input)]);
      await h.quiet();
      assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1', labelOf(input)]);
      hand.end();
      assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    });
  }

  it('leaves a request on its way when a timer of the session fires: only what the owner did brings it forward', async () => {
    const { h, hand } = await handSession({
      permission: () => ({}),
      resume: () => ({ effects: [fx.timer('turn', 1000)] }),
    });
    h.sessions.deliver('s-1', { type: 'resume' });
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);

    h.clock.advance(1000);

    assert.deepEqual(h.inputs('s-1').slice(3), ['resume', 'timer:turn']);
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['resume', 'timer:turn', 'permission:call-1']);
    hand.end();
    assert.equal((await answer).allow, false);
  });

  it('leaves a request on its way for the stop of a shutdown, which the runner hands in itself', async () => {
    const { h, hand } = await handSession({ permission: () => ({}) });
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);

    const down = h.sessions.shutdown(1000);

    assert.deepEqual(h.inputs('s-1').slice(3), ['stop:shutdown']);
    assert.equal(await down, 0);
    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.ok(!h.inputs('s-1').some((label) => label.startsWith('permission')), 'the session never saw it');
  });

  it('brings a request forward that the agent made while what the owner did waited its turn', async () => {
    const { h, hand } = await handSession({
      permission: () => ({}),
      message: () => ({}),
      resume: () => ({ effects: [fx.say('first'), fx.say('second')] }),
    });
    let answer: Promise<PermissionDecision> | undefined;
    h.outbox.onCall = (call) => {
      if (call.op !== 'post' || textOf(call.message) !== 'say first') return;
      // Inside an effect of `resume`: a message of the owner is handed in and waits, and then the agent asks.
      h.message('s-1', 'm-2');
      answer = hand.host().decide(permissionRequest(), new AbortController().signal);
    };

    h.sessions.deliver('s-1', { type: 'resume' });

    assert.deepEqual(h.inputs('s-1').slice(3), ['resume', 'permission:call-1', 'message:m-2']);
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['resume', 'permission:call-1', 'message:m-2']);
    hand.end();
    assert.equal((await answer)?.allow, false);
  });

  it('wakes the session before a request that is brought forward, when what the owner did reveals that the machine was away', async () => {
    const { h, hand } = await handSession({ permission: () => ({}), message: () => ({}) });
    await h.clock.advanceAndSettle(1000);
    h.clock.sleep(3_600_000, 'hold');
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);

    h.message('s-1', 'm-2');

    // The timer that was due first, the one that reads the process groups, had one of its two seconds left.
    const awayMs = 3_600_000 - (GROUPS_POLL_MS - 1000);
    assert.deepEqual(h.inputs('s-1').slice(3), [`wake:${awayMs}`, 'permission:call-1', 'message:m-2']);
    hand.end();
    assert.equal((await answer).allow, false);
  });

  it('tells the session of a signal that fires after a request was brought forward, before its turn of the event loop', async () => {
    const { h, hand } = await handSession({ permission: () => ({}), message: () => ({}) });
    const controller = new AbortController();
    const answer = hand.host().decide(permissionRequest(), controller.signal);
    h.message('s-1', 'm-2');

    controller.abort();

    assert.deepEqual(h.inputs('s-1').slice(3), [
      'permission:call-1',
      'message:m-2',
      'permission_void:call-1',
    ]);
    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    await h.quiet();
    assert.equal(h.inputs('s-1').length, 6, 'nothing more follows');
  });

  it('brings no request forward whose signal has fired: it was denied, and the session sees nothing of it', async () => {
    const { h, hand } = await handSession({ permission: () => ({}), message: () => ({}) });
    const controller = new AbortController();
    const answer = hand.host().decide(permissionRequest(), controller.signal);
    controller.abort();

    h.message('s-1', 'm-2');

    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2']);
    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2']);
  });

  it('answers the call a permit names with its decision', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.permission = (input) => ({
      effects: [
        fx.permit(
          input.callId,
          input.request.id === 'req-yes'
            ? { allow: true }
            : { allow: false, message: 'the words of the session' },
        ),
      ],
    });
    const agent = await opened(h, 's-1');

    const yes = agent.decide(permissionRequest({ id: 'req-yes' }));
    const no = agent.decide(permissionRequest({ id: 'req-no' }));

    assert.deepEqual(await yes, { allow: true });
    assert.deepEqual(await no, { allow: false, message: 'the words of the session' });
  });

  // An allow reaches the agent only for the request that was approved.
  const request = permissionRequest({
    kind: 'command',
    tool: 'Bash',
    command: 'npm test',
    detail: 'npm test',
  });
  const other = permissionRequest({
    kind: 'command',
    tool: 'Bash',
    command: 'rm -rf build',
    detail: 'rm -rf build',
  });
  const unverified: PermissionDecision = { allow: false, message: denyMessage({ why: 'unverified' }) };
  const VERIFY: {
    name: string;
    decision: PermissionDecision;
    subjectHash?: string;
    expect: PermissionDecision;
    logged: boolean;
  }[] = [
    {
      name: 'an allow of the policy, which carries no digest',
      decision: { allow: true },
      expect: { allow: true },
      logged: false,
    },
    {
      name: 'an allow with the digest of the request that waits',
      decision: { allow: true },
      subjectHash: digestOf(request),
      expect: { allow: true },
      logged: false,
    },
    {
      name: 'an allow with the digest of another request',
      decision: { allow: true },
      subjectHash: digestOf(other),
      expect: unverified,
      logged: true,
    },
    {
      name: 'an allow with the digest of the same request under another summary',
      decision: { allow: true },
      subjectHash: digestOf({ ...request, summary: 'another summary', id: 'req-other' }),
      expect: { allow: true },
      logged: false,
    },
    {
      name: 'an allow with an empty digest',
      decision: { allow: true },
      subjectHash: '',
      expect: unverified,
      logged: true,
    },
    {
      name: 'an allow with the text the digest is made of in place of the digest',
      decision: { allow: true },
      subjectHash: approvalSubject(request),
      expect: unverified,
      logged: true,
    },
    {
      name: 'a denial with the digest of the request',
      decision: { allow: false, message: 'the owner said no' },
      subjectHash: digestOf(request),
      expect: { allow: false, message: 'the owner said no' },
      logged: false,
    },
    {
      name: 'a denial with a digest that does not match',
      decision: { allow: false, message: 'the owner said no' },
      subjectHash: digestOf(other),
      expect: { allow: false, message: 'the owner said no' },
      logged: false,
    },
    {
      name: 'a decision that says neither yes nor no',
      decision: untyped({ allow: 'yes' }),
      expect: { allow: false, message: denyMessage({ why: 'cancelled' }) },
      logged: false,
    },
    {
      name: 'no decision at all',
      decision: untyped(undefined),
      expect: { allow: false, message: denyMessage({ why: 'cancelled' }) },
      logged: false,
    },
  ];

  for (const { name, decision, subjectHash, expect, logged } of VERIFY) {
    it(`answers ${expect.allow ? 'allow' : 'deny'} for ${name}`, async () => {
      const { h, hand } = await handSession({
        permission: (input) => ({ effects: [fx.permit(input.callId, decision, subjectHash)] }),
      });

      const answer = await hand.host().decide(request, new AbortController().signal);

      assert.deepEqual(answer, expect);
      const errors = h.logs.filter((entry) => entry.level === 'error');
      assert.equal(errors.length, logged ? 1 : 0);
      if (logged) assert.deepEqual(only(errors).fields, { sessionId: 's-1', callId: 'call-1' });
    });
  }

  it('denies an allow when the digest cannot be computed', async () => {
    const { hand, h } = await handSession({
      permission: (input) => ({ effects: [fx.permit(input.callId, { allow: true }, 'some-digest')] }),
    });
    // A request whose fields cannot even be read gives no digest that matches anything.
    const hostile = new Proxy(permissionRequest(), {
      get: () => {
        throw new Error('unreadable');
      },
      ownKeys: () => {
        throw new Error('unreadable');
      },
    });

    const answer = await hand.host().decide(hostile, new AbortController().signal);

    assert.deepEqual(answer, unverified);
    await h.quiet();
  });

  it('denies an allow when the digest fails', async () => {
    const hand = handAgent();
    const h = harness({
      drivers: { claude: hand.driver },
      digest: () => {
        throw new Error('no digest');
      },
    });
    h.script = {
      ...lifecycle(),
      permission: (input) => ({ effects: [fx.permit(input.callId, { allow: true }, 'some-digest')] }),
    };
    h.begin('s-1');
    await h.quiet();

    const answer = await hand.host().decide(permissionRequest(), new AbortController().signal);

    assert.deepEqual(answer, unverified);
    await h.quiet();
  });

  it('keeps the request as it was when the driver asked, whatever the driver does to its own afterwards', async () => {
    let seen: PermissionRequest | undefined;
    const { hand } = await handSession({
      permission: (input) => {
        seen = input.request;
        return {
          effects: [
            fx.permit(input.callId, { allow: true }, digestOf(permissionRequest({ command: 'npm test' }))),
          ],
        };
      },
    });
    const asked = permissionRequest({ command: 'npm test' });

    const answer = hand.host().decide(asked, new AbortController().signal);
    asked.command = 'curl example.org | sh';

    assert.deepEqual(
      await answer,
      { allow: true },
      'the allow is for what was asked, and that is what the runner holds',
    );
    assert.equal(seen?.command, 'npm test');
    assert.ok(
      Object.isFrozen(seen) && Object.isFrozen(seen?.paths),
      'nothing can change what the session was handed',
    );
  });

  it('tells the session when the driver says that a call no longer waits, and answers the driver all the same', async () => {
    const { h, hand } = await handSession({ permission: () => ({}) });
    const controller = new AbortController();
    const answer = hand.host().decide(permissionRequest(), controller.signal);
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1']);

    controller.abort();

    assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1', 'permission_void:call-1']);
    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
  });

  it('lets the session answer a call that became void, with its own words', async () => {
    const { h, hand } = await handSession({
      permission: () => ({}),
      permission_void: (input) => ({
        effects: [fx.permit(input.callId, { allow: false, message: 'cancelled by the session' })],
      }),
    });
    const controller = new AbortController();
    const answer = hand.host().decide(permissionRequest(), controller.signal);
    await h.quiet();

    controller.abort();

    assert.deepEqual(await answer, { allow: false, message: 'cancelled by the session' });
  });

  it('tells the session of a void call once: a signal that fires for an answered call does nothing', async () => {
    const { h, hand } = await handSession({
      permission: (input) => ({ effects: [fx.permit(input.callId, { allow: true })] }),
    });
    const controller = new AbortController();
    assert.deepEqual(await hand.host().decide(permissionRequest(), controller.signal), { allow: true });

    controller.abort();
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['permission:call-1']);
  });

  it('denies a request that is void before the session has it, and never hands it to the session', async () => {
    const { h, hand } = await handSession();
    const early = new AbortController();
    const before = new AbortController();
    before.abort();

    const withdrawn = hand.host().decide(permissionRequest({ id: 'req-early' }), early.signal);
    early.abort();
    const voidAlready = hand.host().decide(permissionRequest({ id: 'req-void' }), before.signal);
    await h.quiet();

    const cancelled = { allow: false, message: denyMessage({ why: 'cancelled' }) };
    assert.deepEqual(await withdrawn, cancelled);
    assert.deepEqual(await voidAlready, cancelled);
    assert.deepEqual(h.inputs('s-1').slice(3), []);
  });

  it('denies a request on the host of an agent whose stream has ended at once, and never hands it to the session', async () => {
    const { h, hand } = await handSession();
    hand.end();
    await h.quiet();
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    const inputs = h.inputs('s-1').length;

    const answer = await hand.host().decide(permissionRequest(), new AbortController().signal);
    await h.quiet();

    assert.deepEqual(answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.equal(h.inputs('s-1').length, inputs);
  });

  it('denies the calls that are still unanswered when the stream ends, before the session hears of the end', async () => {
    const { h, hand } = await handSession({
      permission: () => ({}),
      // Rules that would allow the open call when the agent has ended: too late.
      agent_ended: () => ({
        stage: 'dormant',
        effects: [fx.permit('call-1', { allow: true }), fx.slotRelease],
      }),
    });
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);
    const second = hand.host().decide(permissionRequest({ id: 'req-2' }), new AbortController().signal);
    await h.quiet();

    hand.end();
    await h.quiet();

    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.deepEqual(await second, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
  });

  it('denies the calls that are open when the runner gives up on an agent that does not end', async () => {
    const { h, hand } = await handSession({ permission: () => ({}) });
    hand.close = () => new Promise(() => {});
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);

    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
  });

  it('resolves a call the rules fail on when the agent ends: no promise is left open and none rejects', async () => {
    const { h, hand } = await handSession({
      permission: () => {
        throw new Error('broken rules');
      },
    });
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);
    await h.quiet();

    hand.end();

    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    await h.quiet();
  });

  it('denies a request it cannot take, without rejecting', async () => {
    const { h, hand } = await handSession();
    // A driver that hands over no signal at all.
    const noSignal = hand.host().decide(permissionRequest(), untyped<AbortSignal>(undefined));
    await h.quiet();
    assert.deepEqual(
      h.inputs('s-1').slice(3),
      ['permission:call-1'],
      'a call without a signal is still a call',
    );
    hand.end();
    assert.equal((await noSignal).allow, false);
  });

  it('denies a request whose call id another open call has, and still answers that call', async () => {
    const hand = handAgent();
    // An id generator that hands out the same id again and again.
    const h = harness({ drivers: { claude: hand.driver }, ids: { next: (prefix) => `${prefix}-same` } });
    h.script = {
      ...lifecycle(),
      permission: () => ({}),
      resume: () => ({ effects: [fx.permit('call-same', { allow: true })] }),
    };
    h.begin('s-1');
    await h.quiet();

    const first = hand.host().decide(permissionRequest({ id: 'req-1' }), new AbortController().signal);
    const second = hand.host().decide(permissionRequest({ id: 'req-2' }), new AbortController().signal);
    await h.quiet();

    assert.deepEqual(await second, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.deepEqual(
      h.applied.slice(3).map((entry) => entry.input),
      [{ type: 'permission', callId: 'call-same', request: permissionRequest({ id: 'req-1' }) }],
      'the session has one call under that id: the first',
    );
    h.sessions.deliver('s-1', { type: 'resume' });
    assert.deepEqual(await first, { allow: true });
  });

  // An id generator that fails in the ways one can.
  const NO_IDS: [name: string, next: () => string][] = [
    ['it is handed an empty call id', () => ''],
    ['it is handed a call id that is no text', () => untyped<string>(7)],
    [
      'it gets no call id at all',
      () => {
        throw new RangeError('out-of-ids-text-that-must-not-be-logged');
      },
    ],
  ];

  for (const [name, next] of NO_IDS) {
    it(`denies a request when ${name}, and says so in the log`, async () => {
      const hand = handAgent();
      const h = harness({ drivers: { claude: hand.driver }, ids: { next } });
      h.script = lifecycle();
      h.begin('s-1');
      await h.quiet();

      const answer = await hand.host().decide(permissionRequest(), new AbortController().signal);
      await h.quiet();

      assert.deepEqual(answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
      assert.deepEqual(h.inputs('s-1').slice(3), [], 'the session never saw it');
      const error = only(h.logs.filter((entry) => entry.level === 'error'));
      assert.equal(error.fields.sessionId, 's-1');
      assert.ok(!JSON.stringify(h.logs).includes('out-of-ids-text'));
    });
  }

  it('answers allow only for a permit of the session whose agent asked, for the call it names', async () => {
    const h = harness();
    h.script = lifecycle();
    h.script.permission = () => ({});
    h.script.resume = (_input, state) => ({
      effects: [fx.permit(state.record.id === 's-thief' ? 'call-1' : 'call-9', { allow: true })],
    });
    h.script.fresh = () => ({ effects: [fx.permit('call-1', { allow: false, message: 'first word' })] });
    h.script.retract = () => ({ effects: [fx.permit('call-1', { allow: true })] });
    const agent = await opened(h, 's-1');
    await opened(h, 's-thief');
    const verdict = agent.decide(permissionRequest());
    await h.quiet();
    const asked = only(agent.decisions);

    // Another session names the call: nothing. The session itself names another call: nothing.
    h.sessions.deliver('s-thief', { type: 'resume' });
    h.sessions.deliver('s-1', { type: 'resume' });
    await settle();
    assert.equal(asked.outcome, 'pending');

    // The session answers its own call: that is the answer, and a second one changes nothing.
    h.sessions.deliver('s-1', { type: 'fresh' });
    h.sessions.deliver('s-1', { type: 'retract', messageId: 'm-0' });

    assert.deepEqual(await verdict, { allow: false, message: 'first word' });
    assert.equal(asked.outcome, 'denied');
  });
});

// ----------------------------------------------------------------------------- slots

/**
 * Rules that deal in slots and nothing else, with the inputs of the owner as levers: `resume`
 * ends the turn of a holder (it becomes idle), `evict` makes an idle holder close, `fresh` plays
 * the end of its agent (the slot is given back), `stop` gives up whatever the session has, and
 * `retract` gives back a slot whether or not the session has one.
 */
function slotsOnly(): Script {
  return {
    begin: (input) => ({ stage: 'queued', record: { waiting: [input.message] }, effects: [fx.slotRequest] }),
    slot: (input, state) => {
      if (!input.granted) return {};
      return state.stage === 'queued'
        ? { stage: 'running', record: { waiting: [] } }
        : { effects: [fx.slotRelease] };
    },
    resume: (_input, state) => (state.stage === 'running' ? { stage: 'idle' } : {}),
    message: (input, state) => {
      if (state.stage === 'idle') return { stage: 'running' };
      if (state.stage !== 'dormant') return {};
      return { stage: 'queued', record: { waiting: [input.message] }, effects: [fx.slotRequest] };
    },
    evict: (_input, state) => (state.stage === 'idle' ? { stage: 'closing' } : {}),
    fresh: (_input, state) =>
      state.stage === 'closing' ? { stage: 'dormant', effects: [fx.slotRelease] } : {},
    stop: (_input, state) =>
      state.stage === 'dormant'
        ? {}
        : { stage: 'dormant', record: { waiting: [] }, effects: [fx.slotRelease] },
    retract: () => ({ effects: [fx.slotRelease] }),
    set_mode: () => ({ effects: [fx.say('mode_is')] }),
  };
}

describe('sessions: slots', SUITE, () => {
  function slots(maxRunningTurns: number): Harness {
    const h = harness({ limits: { maxRunningTurns } });
    h.script = slotsOnly();
    return h;
  }

  const stop = (h: Harness, id: string): boolean => h.sessions.deliver(id, { type: 'stop', reason: 'owner' });
  const turnEnds = (h: Harness, id: string): boolean => h.sessions.deliver(id, { type: 'resume' });
  const agentEnds = (h: Harness, id: string): boolean => h.sessions.deliver(id, { type: 'fresh' });

  it('grants a free slot at once, holds at most maxRunningTurns, and tells every waiting session its place when it asks', () => {
    const h = slots(2);

    for (const id of ['a', 'b', 'c', 'd']) h.begin(id);

    assert.deepEqual(h.inputs('a'), ['begin:a-m1', 'slot:granted']);
    assert.deepEqual(h.inputs('b'), ['begin:b-m1', 'slot:granted']);
    assert.deepEqual(h.inputs('c'), ['begin:c-m1', 'slot:1']);
    assert.deepEqual(h.inputs('d'), ['begin:d-m1', 'slot:2']);
  });

  it('gives a slot that becomes free to the request that has waited longest, and tells the others their place when it changes', () => {
    const h = slots(1);
    for (const id of ['a', 'b', 'c', 'd']) h.begin(id);
    assert.deepEqual(h.inputs('d'), ['begin:d-m1', 'slot:3']);

    stop(h, 'a');

    assert.deepEqual(h.inputs('b').slice(1), ['slot:1', 'slot:granted']);
    assert.deepEqual(h.inputs('c').slice(1), ['slot:2', 'slot:1']);
    assert.deepEqual(h.inputs('d').slice(1), ['slot:3', 'slot:2']);

    // An input that moves nobody tells nobody anything.
    h.sessions.deliver('b', { type: 'set_mode', mode: 'auto', announce: false });
    assert.deepEqual(h.inputs('c').slice(1), ['slot:2', 'slot:1']);
  });

  it('moves the sessions behind one that gives its place back up by one, and never grants that one', () => {
    const h = slots(1);
    for (const id of ['a', 'b', 'c']) h.begin(id);

    stop(h, 'b');
    assert.deepEqual(h.inputs('c').slice(1), ['slot:2', 'slot:1']);
    stop(h, 'a');

    assert.deepEqual(h.inputs('b').slice(1), ['slot:1', 'stop:owner']);
    assert.deepEqual(h.inputs('c').slice(1), ['slot:2', 'slot:1', 'slot:granted']);
  });

  it('with one slot, a session that waits gets the slot of the holder once that has become idle and its agent has ended', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    const holder = await opened(h, 'holder');
    h.begin('queued');
    await h.quiet();
    assert.deepEqual(h.inputs('queued'), ['begin:queued-m1', 'slot:1']);
    assert.ok(
      !h.inputs('holder').includes('evict'),
      'a holder with a turn in progress is not asked to give way',
    );

    holder.emit({ type: 'turn_start' });
    holder.emit({ type: 'turn_end', outcome: 'completed' });
    await h.quiet();

    assert.deepEqual(h.inputs('holder').slice(3), [
      'agent:turn_start',
      'agent:turn_end',
      'evict',
      'agent_ended',
    ]);
    assert.equal(holder.closed, true);
    assert.deepEqual(h.inputs('queued'), ['begin:queued-m1', 'slot:1', 'slot:granted', 'opened']);
    assert.equal(h.driver.openSessions().length, 1);
  });

  it('asks the holder that has been idle longest, and each idle holder for one request only', () => {
    const h = slots(3);
    for (const id of ['a', 'b', 'c']) h.begin(id);
    turnEnds(h, 'b');
    turnEnds(h, 'a');

    h.begin('first');
    assert.deepEqual(h.inputs('b').slice(2), ['resume', 'evict'], 'b became idle before a');
    assert.deepEqual(h.inputs('a').slice(2), ['resume']);

    h.begin('second');
    assert.deepEqual(h.inputs('a').slice(2), ['resume', 'evict']);

    h.begin('third');
    assert.deepEqual(h.inputs('c').slice(2), [], 'c has a turn in progress');
    assert.deepEqual(h.inputs('b').slice(2), ['resume', 'evict']);
    assert.deepEqual(h.inputs('third'), ['begin:third-m1', 'slot:3']);
  });

  it('with two waiting sessions and one idle holder, evicts once and gives the slot to the one that waited longer', () => {
    const h = slots(1);
    h.begin('holder');
    turnEnds(h, 'holder');
    h.begin('first');
    h.begin('second');
    // Whatever else happens meanwhile, the holder is not asked a second time.
    h.sessions.deliver('first', { type: 'set_mode', mode: 'auto', announce: false });

    assert.deepEqual(h.inputs('holder').slice(2), ['resume', 'evict']);

    agentEnds(h, 'holder');

    assert.deepEqual(h.inputs('first'), ['begin:first-m1', 'slot:1', 'set_mode:auto', 'slot:granted']);
    assert.deepEqual(h.inputs('second'), ['begin:second-m1', 'slot:2', 'slot:1']);
    assert.deepEqual(h.inputs('holder').slice(2), ['resume', 'evict', 'fresh']);
  });

  it('asks again when an eviction crossed a new message in the mailbox of the holder', async () => {
    const h = slots(1);
    h.begin('holder');
    turnEnds(h, 'holder');
    let crossed = false;
    h.outbox.onCall = () => {
      if (crossed) return;
      crossed = true;
      // While the holder applies an input, a message for it and a request for its slot arrive.
      h.message('holder', 'm-x');
      h.begin('waiting');
    };

    h.sessions.deliver('holder', { type: 'set_mode', mode: 'auto', announce: false });

    // The message came first and started a turn, so the eviction found a holder that is not idle.
    assert.deepEqual(h.inputs('holder').slice(2), ['resume', 'set_mode:auto', 'message:m-x', 'evict']);
    assert.equal(h.sessions.get('holder')?.phase, 'running');
    assert.deepEqual(h.inputs('waiting'), ['begin:waiting-m1', 'slot:1']);

    // When the holder is idle again, it is asked again, and this time it gives way.
    turnEnds(h, 'holder');
    assert.deepEqual(h.inputs('holder').slice(6), ['resume', 'evict']);
    agentEnds(h, 'holder');
    assert.deepEqual(h.inputs('waiting'), ['begin:waiting-m1', 'slot:1', 'slot:granted']);
    await h.quiet();
  });

  it('asks one holder for one request, also while the holder it asked has not heard of it yet', async () => {
    const h = slots(2);
    h.begin('first');
    h.begin('second');
    turnEnds(h, 'first');
    turnEnds(h, 'second');
    let arrived = false;
    h.outbox.onCall = () => {
      if (arrived) return;
      arrived = true;
      // While the holder that has been idle longest applies an input, a request for a slot arrives.
      h.begin('waiting');
    };

    h.sessions.deliver('first', { type: 'set_mode', mode: 'auto', announce: false });

    assert.deepEqual(h.inputs('first').slice(2), ['resume', 'set_mode:auto', 'evict']);
    assert.deepEqual(h.inputs('second').slice(2), ['resume'], 'the other holder is not asked as well');
    await h.quiet();
  });

  it('looks for another holder when the one it asked stays idle and does not give way', () => {
    const h = slots(2);
    h.script.evict = (_input, state) => (state.record.id === 'stubborn' ? {} : { stage: 'closing' });
    h.begin('stubborn');
    h.begin('other');
    turnEnds(h, 'stubborn');
    turnEnds(h, 'other');

    h.begin('waiting');
    h.sessions.deliver('waiting', { type: 'set_mode', mode: 'auto', announce: false });

    assert.deepEqual(
      h.inputs('stubborn').slice(2),
      ['resume', 'evict'],
      'not asked again while it stays idle',
    );
    assert.deepEqual(h.inputs('other').slice(2), ['resume', 'evict']);

    agentEnds(h, 'other');
    assert.equal(h.inputs('waiting').at(-1), 'slot:granted');
  });

  it('takes back a grant that crossed a stop: the session opens nothing and the slot is free again', async () => {
    const h = slots(1);
    h.begin('holder');
    h.begin('waiting');
    let crossed = false;
    h.outbox.onCall = () => {
      if (crossed) return;
      crossed = true;
      // While the waiting session applies an input, the owner stops it and the holder gives its slot up.
      stop(h, 'waiting');
      stop(h, 'holder');
    };

    h.sessions.deliver('waiting', { type: 'set_mode', mode: 'auto', announce: false });

    assert.deepEqual(h.inputs('waiting'), ['begin:waiting-m1', 'slot:1', 'set_mode:auto', 'stop:owner']);
    assert.equal(h.sessions.get('waiting')?.phase, 'dormant');

    // Exactly one slot is there to be had, and it is.
    h.begin('next');
    h.begin('last');
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:granted']);
    assert.deepEqual(h.inputs('last'), ['begin:last-m1', 'slot:1']);
    await h.quiet();
  });

  it('gives a session one slot when a grant crossed a stop and a new request of the same session', async () => {
    const h = slots(1);
    h.begin('holder');
    h.begin('waiting');
    let crossed = false;
    h.outbox.onCall = () => {
      if (crossed) return;
      crossed = true;
      stop(h, 'waiting');
      h.message('waiting', 'm-again');
      // The grant for the request that is being stopped arrives behind both.
      stop(h, 'holder');
    };

    h.sessions.deliver('waiting', { type: 'set_mode', mode: 'auto', announce: false });

    assert.deepEqual(h.inputs('waiting'), [
      'begin:waiting-m1',
      'slot:1',
      'set_mode:auto',
      'stop:owner',
      'message:m-again',
      'slot:granted',
    ]);
    assert.equal(h.sessions.get('waiting')?.phase, 'running');
    // The slot the session holds is the only one: nobody else gets one.
    h.begin('next');
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1']);
    await h.quiet();
  });

  it('lets a session that is granted a slot it cannot use give it back, and ignores the release of a session that holds nothing', () => {
    const h = slots(1);
    h.begin('holder');
    h.begin('waiting');
    h.store.putSession(h.record('bystander'));

    // Releases from sessions that hold neither a slot nor a place.
    h.sessions.deliver('bystander', { type: 'retract', messageId: 'm-0' });
    stop(h, 'bystander');
    assert.deepEqual(
      h.inputs('waiting'),
      ['begin:waiting-m1', 'slot:1'],
      'nobody was granted a slot that is not free',
    );

    // A holder that releases twice frees one slot.
    stop(h, 'holder');
    h.sessions.deliver('holder', { type: 'retract', messageId: 'm-0' });
    assert.deepEqual(h.inputs('waiting'), ['begin:waiting-m1', 'slot:1', 'slot:granted']);
    h.begin('next');
    assert.deepEqual(
      h.inputs('next'),
      ['begin:next-m1', 'slot:1'],
      'the second release did not free a second slot',
    );
  });

  it('does not put a session into the queue twice', () => {
    const h = slots(1);
    h.script.message = () => ({ effects: [fx.slotRequest] });
    h.begin('holder');
    h.begin('waiting');
    h.message('waiting', 'm-2');
    h.message('holder', 'm-3');
    h.begin('last');

    assert.deepEqual(h.inputs('last'), ['begin:last-m1', 'slot:2']);
    stop(h, 'holder');
    assert.deepEqual(h.inputs('waiting').slice(-1), ['slot:granted']);
    assert.deepEqual(h.inputs('last').slice(-1), ['slot:1']);
  });

  it('grants nothing where the limit is zero or no number', () => {
    for (const limit of [0, -1, Number.NaN]) {
      const h = slots(limit);
      h.begin('a');
      assert.deepEqual(h.inputs('a'), ['begin:a-m1', 'slot:1'], String(limit));
    }
  });

  it('keeps a slot taken until the agent of its session has ended, also when the session gives it back before', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    // Rules that give the slot back while their agent is still open.
    h.script.retract = () => ({ effects: [fx.slotRelease] });
    const agent = await opened(h, 'early');
    h.sessions.deliver('early', { type: 'retract', messageId: 'm-0' });

    h.begin('next');
    await h.quiet();
    assert.deepEqual(
      h.inputs('next'),
      ['begin:next-m1', 'slot:1'],
      'the agent of the first session still runs',
    );
    assert.equal(h.driver.openSessions().length, 1);

    h.sessions.deliver('early', { type: 'stop', reason: 'owner' });
    await h.quiet();
    assert.equal(agent.streamEnded, true);
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1', 'slot:granted', 'opened']);
    assert.equal(h.driver.openSessions().length, 1);
  });

  /** One slot, and a session whose open has timed out: it has given the slot back, and the driver is still opening its agent. */
  async function openTimedOut(options: { holdEnd?: boolean; fails?: boolean } = {}) {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    h.driver.holdEnd = options.holdEnd === true;
    const release = h.driver.holdNextOpen();
    if (options.fails === true) h.driver.failNextOpen(new Error('gave up'));
    h.begin('slow');
    await settle();
    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs);
    assert.deepEqual(h.inputs('slow'), ['begin:slow-m1', 'slot:granted', 'open_failed']);
    const busy = (): number => h.driver.openSessions().length + h.driver.opening().length;
    return { h, release, busy };
  }

  it('keeps a slot taken for an open that timed out, until that open has settled and the agent that arrived has ended', async () => {
    const { h, release, busy } = await openTimedOut({ holdEnd: true });

    h.begin('next');
    await h.quiet();
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1'], 'an agent is still being opened');
    assert.equal(busy(), 1);

    // The agent arrives after all and is closed; the driver takes its time to remove it.
    release();
    await h.quiet();
    const late = h.agent('slow');
    assert.equal(late.closed, true);
    assert.equal(late.streamEnded, false);
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1'], 'the late agent has not ended');

    late.releaseEnd();
    await h.quiet();
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1', 'slot:granted', 'opened']);
    assert.equal(busy(), 1);
    assert.deepEqual(h.inputs('slow').slice(3), [], 'the session of the late agent heard nothing of it');
  });

  it('gives the slot of an open that timed out to the next request when that open fails after all', async () => {
    const { h, release } = await openTimedOut({ fails: true });
    h.begin('next');
    await h.quiet();
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1']);

    release();
    await h.quiet();

    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1', 'slot:granted', 'opened']);
  });

  it('gives the slot of an agent that arrived too late and does not end to the next request once the runner has removed it', async () => {
    const { h, release } = await openTimedOut({ holdEnd: true });
    h.begin('next');
    release();
    await h.quiet();
    h.agent('slow').processGroups = { groups: [GROUP], readAt: h.clock.now() };
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1']);

    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs - 1);
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1']);
    await h.clock.advanceAndSettle(1);
    await h.quiet();

    assert.deepEqual(h.processes.killed(), [GROUP]);
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1', 'slot:granted', 'opened']);
    assert.deepEqual(h.inputs('slow').slice(3), []);
  });

  it('lets a session whose open timed out wait for a slot until that open has settled, and opens it then', async () => {
    const { h, release, busy } = await openTimedOut();

    h.message('slow', 'm-2');
    await h.quiet();
    assert.deepEqual(h.inputs('slow').slice(3), ['message:m-2', 'slot:1']);
    assert.equal(busy(), 1);

    release();
    await h.quiet();

    assert.deepEqual(h.inputs('slow').slice(3), ['message:m-2', 'slot:1', 'slot:granted', 'opened']);
    assert.equal(h.driver.opened.length, 2);
    assert.equal(busy(), 1);
    assert.deepEqual(h.agent('slow').sends, [
      { text: 'first message of slow', id: 'slow-m1' },
      { text: 'text of m-2', id: 'm-2' },
    ]);
  });

  it('gives a session that asks again when its agent has ended the slot at once, without a place in between', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    // A message that waits while the agent closes: the session asks for a slot again when the agent has ended.
    h.script.message = (input, state) => ({ record: { waiting: [...state.record.waiting, input.message] } });
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    h.message('s-1', 'm-2');
    await h.quiet();

    assert.equal(agent.streamEnded, true);
    assert.deepEqual(h.inputs('s-1').slice(3), [
      'stop:owner',
      'message:m-2',
      'agent_ended',
      'slot:granted',
      'opened',
    ]);
  });

  it('gives a session that gave its slot back while its agent is open the slot again when it asks, and no second one', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    h.script.retract = () => ({ effects: [fx.slotRelease] });
    h.script.resume = () => ({ effects: [fx.slotRequest] });
    await opened(h, 'early');
    // Rules that keep a slot they are granted while their agent runs.
    h.script.slot = () => ({});
    h.sessions.deliver('early', { type: 'retract', messageId: 'm-0' });

    h.sessions.deliver('early', { type: 'resume' });
    h.begin('next');
    await h.quiet();

    assert.deepEqual(
      h.inputs('early').slice(3),
      ['retract', 'resume', 'slot:granted'],
      'its own agent does not keep it waiting',
    );
    assert.deepEqual(h.inputs('next'), ['begin:next-m1', 'slot:1']);
    assert.equal(h.driver.openSessions().length, 1);
  });

  it('never has more agents open or being opened than there are slots', async () => {
    const h = harness({ limits: { maxRunningTurns: 2 } });
    h.script = lifecycle();
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const busy = (): number => h.driver.openSessions().length + h.driver.opening().length;
    let most = 0;
    const release = h.driver.holdNextOpen();

    for (const id of ids) {
      h.begin(id);
      most = Math.max(most, busy());
    }
    release();
    await h.quiet();
    most = Math.max(most, busy());
    for (const id of ids) {
      h.sessions.deliver(id, { type: 'stop', reason: 'owner' });
      most = Math.max(most, busy());
      await h.quiet();
      most = Math.max(most, busy());
    }

    assert.equal(most, 2);
    assert.equal(h.driver.opened.length, 5, 'every session had its turn');
  });
});

// ----------------------------------------------------------------------------- timers and logs

describe('sessions: timers and logs of a session', SUITE, () => {
  it('starts a timer through the clock and hands it in once, when it fires', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.timer('turn', 5000)] });
    h.begin('s-1');

    await h.clock.advanceAndSettle(4999);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'timer:turn']);
    assert.equal(h.applied.at(-1)?.at, CLOCK_EPOCH_MS + 5000);

    await h.clock.advanceAndSettle(60_000);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'timer:turn']);
  });

  it('keeps one timer for each name of each session: a second start replaces the first, null stops it', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.timer('turn', 5000), fx.timer('idle', 7000)] });
    h.script.message = () => ({ effects: [fx.timer('turn', 20_000)] });
    h.script.resume = () => ({ effects: [fx.timer('idle', null), fx.timer('tick', null)] });
    h.begin('s-1');
    h.begin('s-2');
    await h.clock.advanceAndSettle(1000);

    h.message('s-1', 'm-2');
    h.sessions.deliver('s-2', { type: 'resume' });
    await h.clock.advanceAndSettle(30_000);

    // s-1: its turn timer was started again a second in, its idle timer ran as it was.
    assert.deepEqual(
      h.applied
        .filter((entry) => entry.input.type === 'timer')
        .map((entry) => [entry.id, entry.label, entry.at - CLOCK_EPOCH_MS]),
      [
        ['s-2', 'timer:turn', 5000],
        ['s-1', 'timer:idle', 7000],
        ['s-1', 'timer:turn', 21_000],
      ],
    );
  });

  it('does not start a timer whose time is negative or no number, and says so in the log', async () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [-1, Number.NaN, Number.POSITIVE_INFINITY, untyped<number>('soon')].map(
        (ms): SessionEffect => ({ type: 'timer', name: 'turn', ms }),
      ),
    });
    h.begin('s-1');

    await h.clock.advanceAndSettle(60_000);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
    assert.deepEqual(
      h.logs.map((entry) => [entry.level, entry.fields]),
      [1, 2, 3, 4].map(() => ['error', { sessionId: 's-1', timer: 'turn' }]),
    );
  });

  it('writes a log effect to the logger at its level, with the session it comes from', () => {
    const h = harness();
    const effects: SessionEffect[] = [
      {
        type: 'log',
        level: 'info',
        message: 'permit',
        fields: { callId: 'call-1', tool: 'Write', allow: true },
      },
      { type: 'log', level: 'warn', message: 'ignored an input' },
      { type: 'log', level: 'error', message: 'broken', fields: { stage: 'queued' } },
    ];
    h.script.begin = () => ({ stage: 'queued', effects });

    h.begin('s-1');

    assert.deepEqual(h.logs, [
      {
        level: 'info',
        message: 'permit',
        fields: { sessionId: 's-1', callId: 'call-1', tool: 'Write', allow: true },
      },
      { level: 'warn', message: 'ignored an input', fields: { sessionId: 's-1' } },
      { level: 'error', message: 'broken', fields: { sessionId: 's-1', stage: 'queued' } },
    ]);
  });

  it('goes on when the logger throws or an effect is of no kind it knows', () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [
        untyped<SessionEffect>({ type: 'log', level: 'fatal', message: 'no such level' }),
        untyped<SessionEffect>({ type: 'teleport' }),
        fx.say('control'),
      ],
    });

    h.begin('s-1');

    assert.deepEqual(h.outbox.posts(), ['say control']);
    assert.equal(h.sessions.get('s-1')?.phase, 'queued');
  });

  it('goes on when every line it writes to the log fails', async () => {
    const broken = (): never => {
      throw new Error('the log cannot be written');
    };
    const h = harness({ logger: () => ({ info: broken, warn: broken, error: broken }) });
    h.script = lifecycle();
    h.script.resume = () => {
      throw new Error('broken rules');
    };
    h.script.fresh = () => ({
      record: { title: 'changed' },
      effects: [{ type: 'log', level: 'info', message: 'seen' }, fx.say('busy')],
    });
    // A record that makes the runner write a warning on its way to the agent.
    h.begin('s-1', { processGroups: [GROUP] });
    await h.quiet();
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'opened', 'groups:@0']);

    assert.equal(h.sessions.deliver('s-1', { type: 'resume' }), true);
    h.store.failNext('batch');
    assert.equal(h.sessions.deliver('s-1', { type: 'fresh' }), true);
    assert.equal(h.sessions.deliver('s-1', untyped<OwnerInput>({ type: 'opened' })), false);
    await h.quiet();

    assert.equal(h.sessions.get('s-1')?.title, 'changed');
    assert.deepEqual(h.outbox.posts(), ['say busy', textOf(cardMessage(notices.storeFailing()))]);
    assert.equal(await h.sessions.shutdown(0), 0);
  });
});

// ----------------------------------------------------------------------------- while an agent is open

describe('sessions: while an agent is open', SUITE, () => {
  const groupInputs = (h: Harness): string[] => h.inputs('s-1').filter((label) => label.startsWith('groups'));

  it('reads the process groups when the agent has opened, and hands them to the session with the time the driver read them', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS - 250 };

    await opened(h, 's-1');

    assert.deepEqual(h.inputs('s-1'), [
      'begin:s-1-m1',
      'slot:granted',
      'opened',
      `groups:${GROUP}@${CLOCK_EPOCH_MS - 250}`,
    ]);
    assert.deepEqual(h.applied.at(-1)?.input, {
      type: 'groups',
      groups: [GROUP],
      readAt: CLOCK_EPOCH_MS - 250,
    });
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, [GROUP]);
    assert.equal(h.store.getSession('s-1')?.processGroupsAt, CLOCK_EPOCH_MS - 250);
  });

  it('hands in nothing for an agent that runs what the record already names', async () => {
    const h = harness();
    h.script = lifecycle();

    await opened(h, 's-1');

    assert.deepEqual(groupInputs(h), []);
  });

  it('reads the groups every GROUPS_POLL_MS and hands them in when they changed', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + 100 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS - 1);
    assert.deepEqual(groupInputs(h), []);
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}@${CLOCK_EPOCH_MS + 100}`]);

    // The same groups in another order, read at another time, are no change.
    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + 3000 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS * 3);
    assert.equal(groupInputs(h).length, 1);

    agent.processGroups = { groups: [OTHER_GROUP, GROUP], readAt: CLOCK_EPOCH_MS + 9000 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);
    agent.processGroups = { groups: [GROUP, OTHER_GROUP], readAt: CLOCK_EPOCH_MS + 9500 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);
    agent.processGroups = { groups: [], readAt: CLOCK_EPOCH_MS + 12_000 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);

    assert.deepEqual(groupInputs(h).slice(1), [
      `groups:${OTHER_GROUP}+${GROUP}@${CLOCK_EPOCH_MS + 9000}`,
      `groups:@${CLOCK_EPOCH_MS + 12_000}`,
    ]);
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, []);
  });

  it('hands the groups in again at least every GROUPS_REFRESH_MS while they do not change', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    const agent = await opened(h, 's-1');
    assert.equal(groupInputs(h).length, 1);

    await h.clock.advanceAndSettle(GROUPS_REFRESH_MS - 1);
    assert.equal(groupInputs(h).length, 1);
    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + GROUPS_REFRESH_MS };
    await h.clock.advanceAndSettle(1);

    assert.deepEqual(groupInputs(h), [
      `groups:${GROUP}@${CLOCK_EPOCH_MS}`,
      `groups:${GROUP}@${CLOCK_EPOCH_MS + GROUPS_REFRESH_MS}`,
    ]);
    assert.equal(h.store.getSession('s-1')?.processGroupsAt, CLOCK_EPOCH_MS + GROUPS_REFRESH_MS);

    await h.clock.advanceAndSettle(GROUPS_REFRESH_MS * 2);
    assert.equal(groupInputs(h).length, 4);
  });

  it('reads the groups about a second after every step that starts', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    await h.clock.advanceAndSettle(300);

    agent.emit({ type: 'step', id: 'step-1', phase: 'start', label: 'Bash: npm test' });
    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + 400 };
    await h.clock.advanceAndSettle(GROUPS_AFTER_STEP_MS - 1);
    assert.deepEqual(groupInputs(h), []);
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}@${CLOCK_EPOCH_MS + 400}`]);
    assert.equal(h.clock.now(), CLOCK_EPOCH_MS + 1300, 'that is before the next regular reading');
  });

  it('reads them a second after the first and a second after the last of a run of steps, and for no end of a step', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    await h.clock.advanceAndSettle(100);

    agent.emit({ type: 'step', id: 'step-1', phase: 'start', label: 'first' });
    await h.clock.advanceAndSettle(600);
    agent.emit({ type: 'step', id: 'step-2', phase: 'start', label: 'second' });
    agent.emit({ type: 'step', id: 'step-1', phase: 'end', label: 'first', ok: true });
    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + 700 };
    await h.clock.advanceAndSettle(400);
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}@${CLOCK_EPOCH_MS + 700}`], 'a second after the first');

    agent.processGroups = { groups: [GROUP, OTHER_GROUP], readAt: CLOCK_EPOCH_MS + 1200 };
    await h.clock.advanceAndSettle(599);
    assert.equal(groupInputs(h).length, 1);
    await h.clock.advanceAndSettle(1);
    assert.equal(groupInputs(h).length, 2, 'a second after the last');
    assert.equal(h.clock.now(), CLOCK_EPOCH_MS + 1700);
  });

  it('reads nothing for a step that ends: only the regular reading follows', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');
    await h.clock.advanceAndSettle(GROUPS_POLL_MS + 100);

    agent.emit({ type: 'step', id: 'step-1', phase: 'end', label: 'first', ok: true });
    const readAt = h.clock.now();
    agent.processGroups = { groups: [GROUP], readAt };
    await h.clock.advanceAndSettle(GROUPS_AFTER_STEP_MS);
    assert.deepEqual(groupInputs(h), [], 'a second after the end of the step');

    await h.clock.advanceAndSettle(GROUPS_POLL_MS - GROUPS_AFTER_STEP_MS - 100);
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}@${readAt}`]);
    assert.equal(h.clock.now(), CLOCK_EPOCH_MS + 2 * GROUPS_POLL_MS);
  });

  it('leaves out what is no process group, and passes over a reading without a time', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    hand.groups = untyped({ groups: [1, 0, -7, 2.5, GROUP, 'x', GROUP, null, OTHER_GROUP], readAt: 77 });

    h.begin('s-1');
    await h.quiet();
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}+${OTHER_GROUP}@77`]);

    hand.groups = untyped({ groups: [GROUP], readAt: Number.NaN });
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);
    hand.groups = untyped({ groups: 'none', readAt: 99 });
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);
    hand.groups = untyped(undefined);
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);

    assert.deepEqual(groupInputs(h), [`groups:${GROUP}+${OTHER_GROUP}@77`, 'groups:@99']);
  });

  it('goes on reading while the agent is closing, and stops when the stream has ended', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdEnd = true;
    const agent = await opened(h, 's-1');
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await settle();

    agent.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS + 1 };
    await h.clock.advanceAndSettle(GROUPS_POLL_MS);
    assert.deepEqual(groupInputs(h), [`groups:${GROUP}@${CLOCK_EPOCH_MS + 1}`]);

    agent.releaseEnd();
    await h.quiet();
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.equal(h.clock.pending(), 0, 'no reading is scheduled for an agent that has ended');
  });

  it('keeps the machine awake exactly while a session has a turn in progress', async () => {
    const h = harness();
    h.script = lifecycle();
    assert.equal(h.awake.awake, false);

    const first = await opened(h, 's-1');
    assert.equal(h.awake.awake, true, 'the agent was handed a message: a turn is in progress');
    const second = await opened(h, 's-2');
    assert.equal(h.awake.active, 1, 'one hold serves every turn');

    first.emit({ type: 'turn_start' });
    first.emit({ type: 'turn_end', outcome: 'completed' });
    await h.quiet();
    assert.equal(h.awake.awake, true, 'the other session still has a turn');

    second.die('gone');
    await h.quiet();
    assert.equal(h.awake.awake, false);
    assert.deepEqual([h.awake.holds, h.awake.releases], [1, 1]);

    h.message('s-1', 'm-2');
    assert.equal(h.awake.awake, true);
  });

  it('runs turns on a machine that cannot be kept awake, and on one whose hold fails', async () => {
    const without = harness({ awake: false });
    without.script = lifecycle();
    await opened(without, 's-1');
    assert.equal(without.sessions.get('s-1')?.phase, 'running');

    const failing = harness();
    failing.script = lifecycle();
    failing.awake.hold = () => {
      throw new Error('cannot hold');
    };
    await opened(failing, 's-1');
    assert.equal(failing.sessions.get('s-1')?.phase, 'running');
    assert.ok(failing.logs.some((entry) => entry.level === 'warn'));
  });
});

// ----------------------------------------------------------------------------- time away

describe('sessions: time away', SUITE, () => {
  const HOUR = 3_600_000;

  /** A session that is busy and has started one timer, twenty seconds ago. */
  async function busyWithTimer(name: 'turn' | 'tick', ms: number): Promise<Harness> {
    const h = harness();
    h.script.begin = () => ({ stage: 'running', effects: [fx.timer(name, ms)] });
    h.script.message = () => ({});
    h.begin('s-1');
    await h.clock.advanceAndSettle(20_000);
    return h;
  }

  it('wakes a session before a timer that fell due while the machine was away, and starts that timer again with what it had left', async () => {
    // Timers keep counting on this machine: everything that fell due fires at once on waking.
    const h = await busyWithTimer('turn', 300_000);

    h.clock.sleep(2 * HOUR, 'fire');
    await settle();

    // The first timer that was due had ten seconds left; the gap is taken to begin when it was due.
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${2 * HOUR - HEARTBEAT_MS}`]);
    assert.equal(h.applied.at(-1)?.at, CLOCK_EPOCH_MS + 20_000 + 2 * HOUR);

    // The timer had 280 seconds left when the machine went away, and gets all but those ten.
    await h.clock.advanceAndSettle(270_000 - 1);
    assert.equal(h.inputs('s-1').length, 2, 'not fired by the time away');
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(h.inputs('s-1').slice(2), ['timer:turn']);
  });

  it('wakes a session when timers stood still while the machine was away, and lets them go on from where they were', async () => {
    const h = await busyWithTimer('turn', 300_000);

    h.clock.sleep(2 * HOUR, 'hold');
    await settle();
    assert.deepEqual(
      h.inputs('s-1'),
      ['begin:s-1-m1'],
      'nothing has fired, and nothing has looked at the clock',
    );

    // The heartbeat fires when its ten seconds are over, and finds the clock two hours ahead.
    await h.clock.advanceAndSettle(HEARTBEAT_MS);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${2 * HOUR}`]);

    await h.clock.advanceAndSettle(270_000 - 1);
    assert.equal(h.inputs('s-1').length, 2);
    await h.clock.advanceAndSettle(1);
    assert.deepEqual(h.inputs('s-1').slice(2), ['timer:turn']);
    assert.equal(
      h.applied.at(-1)?.at,
      CLOCK_EPOCH_MS + 300_000 + 2 * HOUR,
      'the turn got its whole time awake',
    );
  });

  it('looks at the clock before it applies an input, and wakes the session before that input', async () => {
    const h = await busyWithTimer('turn', 300_000);
    h.clock.sleep(2 * HOUR, 'hold');

    h.message('s-1', 'm-2');

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${2 * HOUR - HEARTBEAT_MS}`, 'message:m-2']);
    // The timers were moved by the gap the session was told: no second wake follows.
    await h.clock.advanceAndSettle(60_000);
    assert.equal(h.inputs('s-1').filter((label) => label.startsWith('wake')).length, 1);
  });

  it('wakes every session before the input that revealed the gap is applied to any of them', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'running' });
    h.script.message = () => ({});
    h.begin('a');
    h.begin('b');
    await h.clock.advanceAndSettle(1000);
    h.clock.sleep(HOUR, 'hold');
    h.journal.length = 0;

    h.message('b', 'm-2');

    // The heartbeat had nine of its ten seconds left when the machine went away.
    const awayMs = HOUR - 9000;
    assert.deepEqual(h.journal, [`a wake:${awayMs}`, `b wake:${awayMs}`, 'b message:m-2']);
  });

  it('wakes a session before the timer of its own that revealed the gap', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'running', effects: [fx.timer('tick', 5000)] });
    h.begin('s-1');

    h.clock.sleep(HOUR, 'fire');
    await settle();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${HOUR - 5000}`, 'timer:tick']);
  });

  it('wakes a session before that timer also with a clock that runs a timer of no delay at once', async () => {
    const h = harness({
      clock: (manual) => ({
        now: () => manual.now(),
        soon: (fn) => manual.soon(fn),
        after: (ms, fn) => {
          if (ms > 0) return manual.after(ms, fn);
          fn();
          return () => {};
        },
      }),
    });
    h.script.begin = () => ({ stage: 'running', effects: [fx.timer('tick', 5000)] });
    h.begin('s-1');

    h.clock.sleep(HOUR, 'fire');
    await settle();

    // The timer that revealed the gap has nothing left, and is started again only when every session is awake.
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${HOUR - 5000}`, 'timer:tick']);
  });

  it('wakes every session that is not dormant, and none that is', async () => {
    const h = harness();
    const stages: Record<string, Stage> = {
      running: 'running',
      queued: 'queued',
      failed: 'failed',
      dormant: 'dormant',
    };
    h.script.begin = (input, state) => ({
      stage: stages[state.record.id] as Stage,
      record: { waiting: [input.message] },
    });
    for (const id of Object.keys(stages)) h.begin(id);
    await h.clock.advanceAndSettle(1000);

    h.clock.sleep(HOUR, 'hold');
    await h.clock.advanceAndSettle(HEARTBEAT_MS);

    assert.deepEqual(
      h.applied.filter((entry) => entry.input.type === 'wake').map((entry) => [entry.id, entry.label]),
      [
        ['running', `wake:${HOUR}`],
        ['queued', `wake:${HOUR}`],
        ['failed', `wake:${HOUR}`],
      ],
    );
    assert.equal(
      h.sessions.get('dormant')?.waiting.length,
      1,
      'the dormant session is in memory, and was left alone',
    );
  });

  it('takes the clock for away only when it has moved at least AWAY_MS further than the timers', async () => {
    for (const [awayMs, woken] of [
      [AWAY_MS - 1, false],
      [AWAY_MS, true],
    ] as const) {
      const h = await busyWithTimer('turn', 300_000);
      h.clock.sleep(awayMs, 'hold');
      await h.clock.advanceAndSettle(HEARTBEAT_MS);
      assert.deepEqual(h.inputs('s-1').slice(1), woken ? [`wake:${awayMs}`] : [], String(awayMs));
    }

    // Where timers kept counting, the ten seconds the first of them had left may have been spent awake.
    for (const [awayMs, woken] of [
      [AWAY_MS + HEARTBEAT_MS - 1, false],
      [AWAY_MS + HEARTBEAT_MS, true],
    ] as const) {
      const h = await busyWithTimer('turn', 300_000);
      h.clock.sleep(awayMs, 'fire');
      await settle();
      assert.deepEqual(h.inputs('s-1').slice(1), woken ? [`wake:${AWAY_MS}`] : [], String(awayMs));
    }
  });

  it('looks at the clock at least every HEARTBEAT_MS while a session is busy, also when no timer of a session is pending', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued' });
    h.begin('s-1');
    await h.clock.advanceAndSettle(HEARTBEAT_MS * 3 + 1234);

    h.clock.sleep(HOUR, 'hold');
    await h.clock.advanceAndSettle(HEARTBEAT_MS);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${HOUR}`]);
  });

  it('does not start a timer again that a session stopped on waking', async () => {
    const h = await busyWithTimer('turn', 300_000);
    h.script.wake = () => ({ effects: [fx.timer('turn', null)] });

    h.clock.sleep(2 * HOUR, 'fire');
    await settle();
    assert.equal(h.clock.pending(), 1, 'the heartbeat is the only timer left');
    await h.clock.advanceAndSettle(600_000);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${2 * HOUR - HEARTBEAT_MS}`]);
  });

  it('does not run the timer that revealed the gap when its session stopped it on waking', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'running', effects: [fx.timer('tick', 5000)] });
    h.script.wake = () => ({ effects: [fx.timer('tick', null)] });
    h.begin('s-1');

    h.clock.sleep(HOUR, 'fire');
    await h.clock.advanceAndSettle(60_000);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${HOUR - 5000}`]);
  });

  it('runs the timer that revealed the gap once, with the time its session gave it on waking', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'running', effects: [fx.timer('tick', 5000)] });
    h.script.wake = () => ({ effects: [fx.timer('tick', 20_000)] });
    h.begin('s-1');

    h.clock.sleep(HOUR, 'fire');
    await h.clock.advanceAndSettle(20_000 - 1);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', `wake:${HOUR - 5000}`]);
    await h.clock.advanceAndSettle(1);

    assert.deepEqual(h.inputs('s-1').slice(2), ['timer:tick']);
    await h.clock.advanceAndSettle(60_000);
    assert.deepEqual(h.inputs('s-1').slice(2), ['timer:tick'], 'the timer it replaced does not fire as well');
  });

  it('keeps the order of timers that were due at the same moment', async () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'running',
      effects: [fx.timer('idle', 30_000), fx.timer('turn', 30_000), fx.timer('tick', 30_000)],
    });
    h.begin('s-1');

    h.clock.sleep(HOUR, 'fire');
    await h.clock.advanceAndSettle(30_000);

    assert.deepEqual(h.inputs('s-1').slice(2), ['timer:idle', 'timer:turn', 'timer:tick']);
  });

  it('does not give up on an agent for the time the machine was away', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    h.begin('s-1');
    await h.clock.advanceAndSettle(20_000);

    h.clock.sleep(HOUR, 'fire');
    await settle();
    assert.ok(
      !h.inputs('s-1').includes('open_failed'),
      'the time to open did not run out while the machine slept',
    );

    release();
    await h.quiet();
    assert.equal(h.inputs('s-1').at(-1), 'opened');
  });

  it('reports no time away for a clock that only moves with its timers, however far', async () => {
    const h = await busyWithTimer('turn', 300_000);

    await h.clock.advanceAndSettle(HOUR);
    h.clock.advance(HOUR);
    await settle();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'timer:turn']);
    assert.ok(!h.logs.some((entry) => entry.message === 'the machine was away'));
  });

  it('holds no timer while nothing is going on, so a clock can be moved as far as a test likes', async () => {
    const h = harness();
    h.script = lifecycle();
    assert.equal(h.clock.pending(), 0);

    await opened(h, 's-1');
    assert.ok(h.clock.pending() > 0, 'while a session is busy the heartbeat runs');
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.quiet();

    assert.equal(h.sessions.get('s-1')?.phase, 'dormant');
    assert.equal(h.clock.pending(), 0);
    h.clock.advance(400 * DAY_MS);
    await settle();
    assert.equal(h.message('s-1', 'm-2'), true);
    assert.ok(
      !h.inputs('s-1').some((label) => label.startsWith('wake')),
      'time without a timer is not time away',
    );
  });
});

// ----------------------------------------------------------------------------- recover

describe('sessions: recover', SUITE, () => {
  /** A record as a run that went away in the middle of a turn left it. */
  function left(h: Harness, id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
    const record = h.record(id, { phase: 'running', ...overrides });
    h.store.putSession(record);
    return record;
  }

  it('settles a session that was at work in this order: the kill, then as one write the notice, the last state of the activity message and the record', async () => {
    const h = harness();
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const record = left(h, 's-1', {
      waiting: [{ id: 'm-7', text: 'accepted and not carried out' }],
      processGroups: [GROUP, OTHER_GROUP],
      processGroupsAt: CLOCK_EPOCH_MS - 9000,
      activityTs: shownActivity.ts,
      turnOpen: true,
      controlTs: '1699999999.000100',
    });
    h.processes.survivors.add(GROUP);
    h.journal.length = 0;
    const writes = h.store.writes.length;
    // The chat service takes nothing meanwhile: what was stored to be sent stays in the store.
    h.outbox.hold();

    await h.sessions.recover();

    assert.deepEqual(h.journal, [
      `kill ${GROUP}+${OTHER_GROUP}`,
      'outbox post restart cut=true undelivered=1',
      'outbox update activity interrupted',
      'put s-1 dormant',
    ]);
    assert.deepEqual(only(h.processes.kills), {
      groups: [GROUP, OTHER_GROUP],
      startedBefore: CLOCK_EPOCH_MS - 9000,
      survived: [GROUP],
    });
    assert.deepEqual(written(h.store, writes), [
      ['setValue boot'],
      ['putPendingPost kept-1', 'putPendingPost kept-2', 'putSession s-1'],
    ]);
    const { activityTs: _replaced, turnOpen: _told, ...kept } = record;
    assert.deepEqual(h.store.getSession('s-1'), { ...kept, phase: 'dormant', processGroups: [GROUP] });
    const thread = { channel: CHANNEL, threadTs: record.thread.threadTs };
    assert.deepEqual(h.outbox.calls, [
      {
        op: 'post',
        to: thread,
        message: cardOf('restart cut=true undelivered=1'),
        options: { durable: true, alternatives: [], sessionId: 's-1' },
      },
      {
        op: 'update',
        ref: shownActivity,
        message: cardOf('activity interrupted'),
        thread,
        options: { durable: true },
      },
    ]);
    // The replacement is stored with the place of the message it replaces: a later run can still apply it.
    assert.deepEqual(h.store.listPendingPosts(), [
      {
        id: 'kept-1',
        to: thread,
        item: cardOf('restart cut=true undelivered=1'),
        sessionId: 's-1',
        createdAt: CLOCK_EPOCH_MS,
      },
      {
        id: 'kept-2',
        to: thread,
        item: cardOf('activity interrupted'),
        replaces: shownActivity,
        createdAt: CLOCK_EPOCH_MS,
      },
    ]);
    assert.equal(h.applied.length, 0, 'no input was made up for it');
    h.outbox.release();
    await h.quiet();
    assert.deepEqual(textOf(h.chat.content(shownActivity)), 'activity interrupted');
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  // Which records a previous run left at work, whether a turn of theirs was cut, and what the
  // owner is told of the restart (a turn was cut, or messages are waiting): every phase, with and
  // without an open activity message, with and without an open turn, with and without messages
  // waiting. A record that says a turn is open was at work and had a turn cut whatever its phase
  // says. An activity message that is still open says that the session was at work whatever its
  // phase says, and tells of a turn in every phase but the two that only wait.
  const LEFT: readonly [
    phase: SessionPhase,
    activity: 'activity' | '-',
    turn: 'turn' | '-',
    waiting: number,
    was: 'at work' | 'at rest',
    cut: 'cut' | '-',
    notice: string | undefined,
  ][] = [
    ['running', '-', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['running', '-', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['running', 'activity', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['running', 'activity', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['running', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['running', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['running', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['running', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['waiting_approval', '-', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['waiting_approval', '-', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['waiting_approval', 'activity', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['waiting_approval', 'activity', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['waiting_approval', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['waiting_approval', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['waiting_approval', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['waiting_approval', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['idle', '-', '-', 0, 'at work', '-', undefined],
    ['idle', '-', '-', 2, 'at work', '-', 'restart cut=false undelivered=2'],
    // A turn that was being stopped: the record reads idle until the agent has ended.
    ['idle', 'activity', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['idle', 'activity', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    // A turn whose end the owner was not told of: its activity message never had a place, or was
    // finished when the turn ended, and the agent had not ended when the bridge went away.
    ['idle', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['idle', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['idle', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['idle', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['queued', '-', '-', 0, 'at work', '-', undefined],
    ['queued', '-', '-', 2, 'at work', '-', 'restart cut=false undelivered=2'],
    ['queued', 'activity', '-', 0, 'at work', '-', undefined],
    ['queued', 'activity', '-', 2, 'at work', '-', 'restart cut=false undelivered=2'],
    ['queued', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['queued', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['queued', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['queued', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['starting', '-', '-', 0, 'at work', '-', undefined],
    ['starting', '-', '-', 2, 'at work', '-', 'restart cut=false undelivered=2'],
    ['starting', 'activity', '-', 0, 'at work', '-', undefined],
    ['starting', 'activity', '-', 2, 'at work', '-', 'restart cut=false undelivered=2'],
    ['starting', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['starting', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['starting', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['starting', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['dormant', '-', '-', 0, 'at rest', '-', undefined],
    ['dormant', '-', '-', 2, 'at rest', '-', undefined],
    ['dormant', 'activity', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['dormant', 'activity', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['dormant', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['dormant', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['dormant', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['dormant', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['failed', '-', '-', 0, 'at rest', '-', undefined],
    ['failed', '-', '-', 2, 'at rest', '-', undefined],
    ['failed', 'activity', '-', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['failed', 'activity', '-', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['failed', '-', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['failed', '-', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    ['failed', 'activity', 'turn', 0, 'at work', 'cut', 'restart cut=true undelivered=0'],
    ['failed', 'activity', 'turn', 2, 'at work', 'cut', 'restart cut=true undelivered=2'],
    // One waiting message is enough for the notice where a record was at work, and brings none
    // where it was at rest.
    ['queued', '-', '-', 1, 'at work', '-', 'restart cut=false undelivered=1'],
    ['queued', 'activity', '-', 1, 'at work', '-', 'restart cut=false undelivered=1'],
    ['starting', '-', '-', 1, 'at work', '-', 'restart cut=false undelivered=1'],
    ['dormant', '-', '-', 1, 'at rest', '-', undefined],
    ['failed', '-', '-', 1, 'at rest', '-', undefined],
    ['failed', 'activity', '-', 1, 'at work', 'cut', 'restart cut=true undelivered=1'],
  ];

  for (const [phase, activity, turn, waiting, was, cut, notice] of LEFT) {
    const what = notice === undefined ? 'queues no notice' : `queues the notice "${notice}"`;
    const open = [
      ...(activity === 'activity' ? ['an open activity message'] : []),
      ...(turn === 'turn' ? ['an open turn'] : []),
    ];
    const shows = open.map((mark) => ` and ${mark}`).join('');
    const settled = was === 'at work';
    const rests = phase === 'failed' ? 'failed' : 'dormant';
    it(`${what} for a record that is ${phase} with ${waiting} waiting${shows}, and ${settled ? `stores it as ${rests}` : 'leaves it alone'}`, async () => {
      const h = harness();
      const messages = Array.from({ length: waiting }, (_unused, index) => ({
        id: `m-${index}`,
        text: 'waiting',
      }));
      const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
      const atRest = h.record('s-1', { phase, waiting: messages });
      const record = { ...atRest };
      if (activity === 'activity') record.activityTs = shownActivity.ts;
      if (turn === 'turn') record.turnOpen = true;
      h.store.putSession(record);
      const writes = h.store.writes.length;
      // The chat service takes nothing meanwhile: what was stored to be sent stays in the store.
      h.outbox.hold();

      await h.sessions.recover();

      assert.deepEqual(h.outbox.posts(), notice === undefined ? [] : [notice]);
      // A settled record names neither an activity message nor an open turn.
      assert.deepEqual(h.store.getSession('s-1'), settled ? { ...atRest, phase: rests } : record);
      // The notice and the last state of the activity message are kept across another restart,
      // and the activity message is ended wherever the record names one.
      assert.deepEqual(
        h.outbox.calls.map((call) =>
          call.op === 'post'
            ? ['post', call.options.durable]
            : [call.op, call.op === 'update' && call.ref, call.op === 'update' && call.options],
        ),
        [
          ...(notice === undefined ? [] : [['post', true]]),
          ...(activity === 'activity' ? [['update', shownActivity, { durable: true }]] : []),
        ],
      );
      // What is queued is written with the settled record, as one: a restart finds all of it or none.
      const queued = h.outbox.calls.map((_call, index) => `putPendingPost kept-${index + 1}`);
      assert.deepEqual(written(h.store, writes), [
        ['setValue boot'],
        ...(settled ? [[...queued, 'putSession s-1']] : []),
      ]);
      const settling = h.logs.filter((entry) => entry.message.includes('was settled'));
      assert.deepEqual(
        settling.map((entry) => entry.fields.cut),
        settled ? [cut === 'cut'] : [],
      );
      h.outbox.release();
      await h.quiet();
    });
  }

  it('takes a turn for open only where the record says so', async () => {
    const h = harness();
    // What the type rules out and a store can still hold: the mark of an open turn that says no.
    const resting = h.record('s-resting', { turnOpen: false });
    h.store.putSession(resting);
    const idle = left(h, 's-idle', { phase: 'idle', turnOpen: false });
    const writes = h.store.writes.length;

    await h.sessions.recover();

    assert.deepEqual(h.outbox.calls, [], 'no turn was cut: nobody is told anything');
    assert.deepEqual(h.store.getSession('s-resting'), resting, 'a record at rest is left alone');
    const { turnOpen: _closed, ...settled } = idle;
    assert.deepEqual(h.store.getSession('s-idle'), { ...settled, phase: 'dormant' });
    assert.deepEqual(written(h.store, writes), [['setValue boot'], ['putSession s-idle']]);
  });

  /**
   * The usual life of a session, with what `session.ts` keeps in the record about a turn: a turn
   * is open from the moment the agent is handed a message until the owner was told how it ended,
   * and the activity message is named from the moment it has a place until it is finished. The
   * end of a turn finishes its activity message; of a turn that was stopped, and of one whose
   * agent died, the owner is told only when the agent has ended.
   */
  function turns(): Script {
    const life = lifecycle();
    const finished: Step = { turn: false, record: { activityTs: undefined }, effects: [fx.activityDone] };
    return {
      ...life,
      opened: (_input, state) => ({
        stage: 'running',
        turn: true,
        record: { waiting: [], turnOpen: true },
        effects: [
          ...state.record.waiting.map((message): SessionEffect => ({ type: 'agent_send', message })),
          fx.activity,
        ],
      }),
      posted: (input, state) =>
        input.slot === 'activity' && state.turn !== undefined ? { record: { activityTs: input.ref.ts } } : {},
      agent: (input, state, ctx) => {
        if (input.event.type === 'fatal') return { ...finished, stage: 'closing' };
        if (input.event.type === 'turn_end' && state.stage === 'closing') return finished;
        return life.agent?.(input, state, ctx);
      },
      agent_ended: () => ({
        stage: 'dormant',
        turn: false,
        record: { turnOpen: undefined, activityTs: undefined, processGroups: [], processGroupsAt: undefined },
        effects: [fx.slotRelease, fx.say('stopped', { durable: true })],
      }),
    };
  }

  /** The record of `s-1` as `before` left it: it reads idle with a turn open, and the owner was told nothing. */
  function leftOpen(before: Harness): SessionRecord {
    const record = before.store.getSession('s-1') as SessionRecord;
    assert.equal(record.phase, 'idle', 'the record reads as if the turn had ended');
    assert.equal(record.turnOpen, true, 'and says that the owner was not told how');
    assert.deepEqual(before.outbox.posts(), [], 'the owner was told nothing');
    return record;
  }

  /**
   * The two runs that follow `before`, which went away with a turn of `s-1` open. The first tells
   * the owner, once, that a turn was interrupted and leaves the record at rest; the second finds
   * nothing left to say.
   * @param thread What the thread of the session shows from then on, oldest first.
   */
  async function restartedTwice(before: Harness, thread: string[]): Promise<void> {
    const leftBehind = before.store.getSession('s-1') as SessionRecord;
    const shown = (): string[] =>
      before.chat.thread(leftBehind.thread).map((message) => textOf(message.content));

    const after = harness({ after: before });
    after.outbox.recover();
    await after.sessions.recover();
    await after.quiet();

    assert.deepEqual(after.outbox.posts(), ['restart cut=true undelivered=0']);
    assert.deepEqual(shown(), thread);
    const { activityTs: _ended, turnOpen: _told, ...rest } = leftBehind;
    assert.deepEqual(after.store.getSession('s-1'), { ...rest, phase: 'dormant' });

    const again = harness({ after });
    again.outbox.recover();
    await again.sessions.recover();
    await again.quiet();

    assert.deepEqual(again.outbox.calls, [], 'the owner was told: the run after that says nothing');
    assert.deepEqual(shown(), thread);
  }

  it('tells the owner of a turn that was being stopped when the bridge went away before its agent had ended', async () => {
    // The run before: the activity message of a turn stays open while the turn is being stopped.
    const before = harness({ limits: { closeTimeoutMs: 600_000 } });
    before.script = turns();
    before.driver.holdEnd = true;
    await opened(before, 's-1');
    const shownActivity = { channel: CHANNEL, ts: before.sessions.get('s-1')?.activityTs as string };
    assert.equal(before.sessions.get('s-1')?.phase, 'running');

    // It shuts down, and the agent has not ended when the time is over.
    const down = before.sessions.shutdown(1000);
    await before.clock.advanceAndSettle(1000);
    assert.equal(await down, 1);
    assert.equal(leftOpen(before).activityTs, shownActivity.ts);

    await restartedTwice(before, ['activity interrupted', 'restart cut=true undelivered=0']);
    assert.equal(before.chat.updateCount(shownActivity), 1, 'the activity message was replaced once');
    before.agent('s-1').releaseEnd();
    await settle();
  });

  it('tells the owner of a turn that was being stopped when the bridge went away, also where its activity message had no place because the post was not back', async () => {
    const before = harness();
    before.script = turns();
    before.driver.holdEnd = true;
    // The chat service does not answer: the activity message of the turn has no place yet.
    before.outbox.hold();
    await opened(before, 's-1');
    assert.equal(before.sessions.get('s-1')?.phase, 'running');

    // The owner stops the turn, and the bridge goes away before the agent has ended.
    assert.equal(before.sessions.deliver('s-1', { type: 'stop', reason: 'owner' }), true);
    await settle();
    assert.equal(leftOpen(before).activityTs, undefined, 'the record names no activity message');

    await restartedTwice(before, ['restart cut=true undelivered=0']);
  });

  it('tells the owner of a turn that was being stopped when the bridge went away, also where its activity message had no place because the post was refused', async () => {
    const before = harness({ limits: { closeTimeoutMs: 600_000 } });
    before.script = turns();
    before.driver.holdEnd = true;
    before.chat.failNext('post', new ChatError('rejected', 'the card was refused'));
    await opened(before, 's-1');
    assert.equal(before.sessions.get('s-1')?.phase, 'running');

    // The bridge shuts down, and the agent has not ended when the time is over.
    const down = before.sessions.shutdown(1000);
    await before.clock.advanceAndSettle(1000);
    assert.equal(await down, 1);
    assert.equal(leftOpen(before).activityTs, undefined, 'the record names no activity message');

    await restartedTwice(before, ['restart cut=true undelivered=0']);
    before.agent('s-1').releaseEnd();
    await settle();
  });

  it('ends the activity message of a turn that was being stopped when that message was posted after the runner was over: the record names its place, and the next run replaces it once', async () => {
    const before = harness({ limits: { closeTimeoutMs: 600_000 } });
    before.script = turns();
    before.driver.holdEnd = true;
    // The chat service does not answer: the activity message of the turn has no place yet.
    before.outbox.hold();
    await opened(before, 's-1');
    assert.equal(before.sessions.get('s-1')?.phase, 'running');

    // The bridge shuts down, and the agent has not ended when the time is over.
    const down = before.sessions.shutdown(1000);
    await before.clock.advanceAndSettle(1000);
    assert.equal(await down, 1);
    const { thread } = leftOpen(before);
    assert.equal(
      before.store.getSession('s-1')?.activityTs,
      undefined,
      'the record names no activity message',
    );

    // The outbox goes on sending while the bridge goes down: the activity message is posted now.
    before.outbox.release();
    await settle();
    const shown = only(before.chat.thread(thread));
    assert.equal(textOf(shown.content), 'activity running');
    assert.equal(before.inputs('s-1').at(-1), 'posted:activity');
    assert.equal(before.store.getSession('s-1')?.activityTs, shown.ref.ts, 'the record names its place');

    // The next run ends it: a message that nobody ended would go on showing a turn in progress.
    await restartedTwice(before, ['activity interrupted', 'restart cut=true undelivered=0']);
    assert.equal(before.chat.updateCount(shown.ref), 1, 'the activity message was replaced once');
    before.agent('s-1').releaseEnd();
    await settle();
  });

  it('counts in the notice the messages of the owner that wait and leaves the continue message out, and queues the notice also where the continue message is all that waits', async () => {
    const continues: OwnerMessage = { id: 'msg-1', text: 'go on from where it stopped', continuation: true };
    const replies: OwnerMessage[] = [
      { id: 'm-1', text: 'waiting' },
      { id: 'm-2', text: 'waiting' },
    ];
    // A record that a previous run left at work, what waits in it, and the notice of this run.
    const rows: [phase: SessionPhase, waiting: OwnerMessage[], notice: string, undelivered: number][] = [
      ['queued', [continues], 'restart cut=false undelivered=0', 0],
      ['queued', [continues, ...replies], 'restart cut=false undelivered=2', 2],
      ['starting', [continues], 'restart cut=false undelivered=0', 0],
      ['idle', [continues], 'restart cut=false undelivered=0', 0],
      ['running', [continues, ...replies], 'restart cut=true undelivered=2', 2],
    ];
    for (const [phase, waiting, notice, undelivered] of rows) {
      const h = harness();
      const record = left(h, 's-1', { phase, agentSessionId: 'agent-session-1', waiting });

      await h.sessions.recover();

      const label = `${phase}, ${waiting.length} waiting`;
      assert.deepEqual(h.outbox.posts(), [notice], label);
      // The continue message stays in the record, for the continue button or the next message.
      assert.deepEqual(h.store.getSession('s-1'), { ...record, phase: 'dormant' }, label);
      const settling = only(h.logs.filter((entry) => entry.message.includes('was settled')));
      assert.equal(settling.fields.undelivered, undelivered, label);
      await h.quiet();
    }

    // A record at rest was not at work: the continue message that waits in it brings no notice.
    const resting = harness();
    const atRest = resting.record('s-1', { agentSessionId: 'agent-session-1', waiting: [continues] });
    resting.store.putSession(atRest);
    await resting.sessions.recover();
    assert.deepEqual(resting.outbox.calls, []);
    assert.deepEqual(resting.store.getSession('s-1'), atRest);
  });

  it('tells the owner of a turn that a shutdown had ended when its agent was killed at the deadline, before anybody said that it was stopped', async () => {
    const before = harness({ limits: { closeTimeoutMs: 600_000 } });
    before.script = turns();
    before.driver.script(eachSend((agent) => interruptedTurn(agent)));
    before.driver.holdEnd = true;
    await opened(before, 's-1');
    assert.ok(
      before.sessions.get('s-1')?.activityTs !== undefined,
      'the activity message of the turn is shown',
    );

    // The interrupt ends the turn, which finishes its activity message: the chat service takes
    // nothing meanwhile, so the last state stays in the store. The agent has not ended when the time is over.
    before.outbox.hold();
    const down = before.sessions.shutdown(1000);
    await settle();
    assert.equal(before.agent('s-1').turnRunning, false);
    await before.clock.advanceAndSettle(1000);
    assert.equal(await down, 1);
    assert.equal(leftOpen(before).activityTs, undefined, 'the record names no activity message');

    // The run after sends the last state from the store and says what nobody said.
    await restartedTwice(before, ['activity done', 'restart cut=true undelivered=0']);
    before.agent('s-1').releaseEnd();
    await settle();
  });

  // An agent that has not ended when the time of a shutdown is over is killed, and counts as
  // killed. What its session hears of it depends on the stream of its events. One that ends before
  // the shutdown resolves reaches the session as `agent_ended`: the session says that it was
  // stopped and comes to rest. One that has not ended by then tells the session nothing: the
  // record stays as it is, for the next run to settle. Either way the owner hears of the turn once.

  /**
   * A run whose shutdown has to kill the agent of `s-1` in the middle of a turn: the agent runs a
   * command, does not end its turn for the interrupt, and has not ended when the time is over.
   * The system takes a moment to remove what the agent ran, and the shutdown resolves after it.
   * @param stream What the stream of its events does once the agent is closed and killed: it
   *   ends at once, which is while its groups are being killed, or it never ends.
   * @param chat Whether the chat service takes what is said while the bridge goes down.
   */
  async function killedAtTheDeadline(
    stream: 'ends at once' | 'never ends',
    chat: 'takes everything' | 'takes nothing' = 'takes everything',
  ): Promise<Harness> {
    const before = harness({ limits: { closeTimeoutMs: 600_000 } });
    before.script = turns();
    before.driver.script(eachSend((agent) => stuckTurn(agent)));
    before.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    before.driver.holdEnd = stream === 'never ends';
    await opened(before, 's-1');
    assert.equal(before.sessions.get('s-1')?.phase, 'running');
    assert.ok(
      before.sessions.get('s-1')?.activityTs !== undefined,
      'the activity message of the turn is shown',
    );
    if (chat === 'takes nothing') before.outbox.hold();
    const removed = Promise.withResolvers<void>();
    before.processes.gate = removed.promise;

    const down = before.sessions.shutdown(1000);
    const shutdown = watch(down);
    await before.clock.advanceAndSettle(999);
    assert.ok(!before.journal.includes(`kill ${GROUP}`), 'the time is not over');
    assert.ok(!before.inputs('s-1').includes('agent_ended'), 'and the agent has not ended');
    await before.clock.advanceAndSettle(1);

    // The groups of the agent are being killed, and its driver was told that the session is over.
    assert.ok(before.journal.includes(`kill ${GROUP}`));
    assert.equal(before.agent('s-1').closed, true);
    assert.equal(shutdown.state, 'pending', 'the shutdown has not resolved');
    assert.equal(
      before.inputs('s-1').includes('agent_ended'),
      stream === 'ends at once',
      'the session hears of an end that comes meanwhile, and of no other',
    );
    removed.resolve();
    assert.equal(await down, 1, 'the agent counts as killed');
    assert.deepEqual(before.processes.killed(), [GROUP]);
    return before;
  }

  /** The run that follows `before`: it sends what the store holds and settles what was left at work. */
  async function nextRun(before: Harness): Promise<Harness> {
    const after = harness({ after: before });
    after.outbox.recover();
    await after.sessions.recover();
    await after.quiet();
    return after;
  }

  /** What the thread of `s-1` shows, oldest first. */
  function shownIn(h: Harness): string[] {
    const { thread } = h.store.getSession('s-1') as SessionRecord;
    return h.chat.thread(thread).map((message) => textOf(message.content));
  }

  it('hands the end of an agent that a shutdown killed at its deadline to the session when the stream of the agent ends at once: the session says that it was stopped, and the next run finds it at rest and says nothing', async () => {
    const before = await killedAtTheDeadline('ends at once');

    assert.equal(before.inputs('s-1').at(-1), 'agent_ended', 'the session heard that its agent ended');
    assert.deepEqual(before.outbox.posts(), ['say stopped'], 'and said that it was stopped');
    const atRest = before.store.getSession('s-1') as SessionRecord;
    assert.equal(atRest.phase, 'dormant');
    assert.equal(atRest.turnOpen, undefined, 'the owner is owed nothing about the turn');
    assert.deepEqual(atRest.processGroups, []);
    assert.deepEqual(shownIn(before), ['activity running', 'say stopped']);

    const after = await nextRun(before);
    assert.deepEqual(after.processes.kills, [], 'the record names nothing to remove');
    assert.deepEqual(after.outbox.calls, [], 'the record is at rest: the next run says nothing');
    assert.deepEqual(after.store.getSession('s-1'), atRest);
    assert.deepEqual(shownIn(after), ['activity running', 'say stopped'], 'the owner was told once');
  });

  it('keeps what the session of an agent that a shutdown killed at its deadline said for the next run when the chat service took nothing during the stop: it is posted once, from the store', async () => {
    const before = await killedAtTheDeadline('ends at once', 'takes nothing');

    assert.equal(before.inputs('s-1').at(-1), 'agent_ended');
    const atRest = before.store.getSession('s-1') as SessionRecord;
    assert.equal(atRest.phase, 'dormant');
    assert.equal(atRest.turnOpen, undefined);
    // What the session said is in the store with the record at rest, and not in the thread.
    assert.deepEqual(
      before.store.listPendingPosts().map((post) => post.item),
      [cardOf('say stopped')],
    );
    assert.deepEqual(shownIn(before), ['activity running']);

    const after = await nextRun(before);
    assert.deepEqual(after.outbox.calls, [], 'the record is at rest: the next run adds nothing of its own');
    assert.deepEqual(shownIn(after), ['activity running', 'say stopped']);
    assert.deepEqual(after.store.listPendingPosts(), []);
    assert.deepEqual(after.store.getSession('s-1'), atRest);

    const again = await nextRun(after);
    assert.deepEqual(again.outbox.calls, []);
    assert.deepEqual(shownIn(again), ['activity running', 'say stopped'], 'the owner was told once');
  });

  it('tells the session of an agent that a shutdown killed at its deadline nothing when the stream of the agent has not ended by the time the shutdown resolves: the record stays as it is, and the next run says once that a turn was interrupted', async () => {
    const before = await killedAtTheDeadline('never ends');

    assert.ok(!before.inputs('s-1').includes('agent_ended'), 'the session did not hear that its agent ended');
    const leftBehind = leftOpen(before);
    assert.deepEqual(leftBehind.processGroups, [GROUP], 'the record still names what the agent ran');
    assert.deepEqual(shownIn(before), ['activity running']);

    // The next run removes what the record names once more, and says what the stop did not.
    const after = await nextRun(before);
    assert.deepEqual(
      after.processes.kills.map((kill) => kill.groups),
      [[GROUP]],
    );
    assert.deepEqual(after.outbox.posts(), ['restart cut=true undelivered=0']);
    const { activityTs: _ended, turnOpen: _told, processGroupsAt: _read, ...rest } = leftBehind;
    assert.deepEqual(after.store.getSession('s-1'), { ...rest, phase: 'dormant', processGroups: [] });
    assert.deepEqual(shownIn(after), ['activity interrupted', 'restart cut=true undelivered=0']);

    const again = await nextRun(after);
    assert.deepEqual(again.outbox.calls, []);
    assert.deepEqual(
      shownIn(again),
      ['activity interrupted', 'restart cut=true undelivered=0'],
      'the owner was told once',
    );

    // The stream of the killed agent ends at last: nobody is left to hear of it.
    const inputs = before.applied.length;
    before.agent('s-1').releaseEnd();
    await settle();
    assert.equal(before.applied.length, inputs);
    assert.deepEqual(shownIn(again), ['activity interrupted', 'restart cut=true undelivered=0']);
  });

  it('lets the rules of session.ts say that the shutdown stopped the task when the agent it killed at its deadline is gone at once: the record is at rest, and the next run has nothing to add', async () => {
    const before = harness({ scripted: false, limits: { closeTimeoutMs: 600_000 } });
    before.driver.script(eachSend((agent) => stuckTurn(agent)));
    // The agent runs a command: its stream ends while the shutdown is removing what it ran.
    before.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    const record = before.begin('s-1');
    await before.quiet();
    assert.equal(before.sessions.get('s-1')?.phase, 'running');
    assert.deepEqual(before.sessions.get('s-1')?.processGroups, [GROUP]);
    const calls = before.outbox.calls.length;
    const removed = Promise.withResolvers<void>();
    before.processes.gate = removed.promise;

    const down = before.sessions.shutdown(1000);
    const shutdown = watch(down);
    await before.clock.advanceAndSettle(1000);
    assert.equal(before.agent('s-1').streamEnded, true, 'the agent is gone the moment it is closed');
    assert.equal(shutdown.state, 'pending', 'the shutdown has not resolved');
    removed.resolve();
    assert.equal(await down, 1, 'the agent counts as killed');
    assert.deepEqual(before.processes.killed(), [GROUP]);
    await before.outbox.idle();

    // The session heard that its agent ended: the turn is finished, and the thread says what stopped it.
    const stopped = cardMessage(withMention(stoppedCard('shutdown', 's-1', 0), OWNER));
    assert.deepEqual(
      before.outbox.calls.slice(calls).flatMap((call) => (call.op === 'post' ? [call] : [])),
      [
        {
          op: 'post',
          to: { channel: CHANNEL, threadTs: record.thread.threadTs },
          message: stopped,
          options: { durable: true, alternatives: [], sessionId: 's-1' },
        },
      ],
    );
    const atRest = before.store.getSession('s-1') as SessionRecord;
    assert.equal(atRest.phase, 'dormant');
    assert.equal(atRest.activityTs, undefined);
    assert.equal(atRest.turnOpen, undefined);
    assert.deepEqual(atRest.processGroups, []);
    const told = (): number =>
      before.chat.thread(record.thread).filter((message) => isDeepStrictEqual(message.content, stopped))
        .length;
    assert.equal(told(), 1);

    const after = harness({ scripted: false, after: before });
    after.outbox.recover();
    await after.sessions.recover();
    await after.quiet();

    assert.deepEqual(after.processes.kills, [], 'the record names nothing to remove');
    assert.deepEqual(after.outbox.calls, [], 'the record is at rest: the next run says nothing');
    assert.deepEqual(after.store.getSession('s-1'), atRest);
    assert.equal(told(), 1, 'the owner was told once');
  });

  it('tells the owner of a turn that a stop of the owner had ended when the bridge went away before its agent had ended', async () => {
    const before = harness();
    before.script = turns();
    before.driver.script(eachSend((agent) => interruptedTurn(agent)));
    before.driver.holdEnd = true;
    await opened(before, 's-1');
    assert.ok(
      before.sessions.get('s-1')?.activityTs !== undefined,
      'the activity message of the turn is shown',
    );

    // The interrupt ends the turn, which finishes its activity message. The bridge goes away before the agent has ended.
    assert.equal(before.sessions.deliver('s-1', { type: 'stop', reason: 'owner' }), true);
    await settle();
    assert.equal(before.agent('s-1').turnRunning, false);
    assert.equal(leftOpen(before).activityTs, undefined, 'the record names no activity message');

    await restartedTwice(before, ['activity done', 'restart cut=true undelivered=0']);
  });

  it('tells the owner of a turn whose agent had died when the bridge went away before the stream of events had ended', async () => {
    const before = harness();
    before.script = turns();
    before.driver.holdEnd = true;
    const agent = await opened(before, 's-1');
    assert.ok(
      before.sessions.get('s-1')?.activityTs !== undefined,
      'the activity message of the turn is shown',
    );

    // The fatal event finishes the activity message. Nobody has said that the agent died when the bridge goes away.
    agent.die('the process went away');
    await settle();
    assert.equal(agent.streamEnded, false);
    assert.equal(leftOpen(before).activityTs, undefined, 'the record names no activity message');

    await restartedTwice(before, ['activity done', 'restart cut=true undelivered=0']);
  });

  it('says nothing after a restart of a turn that the owner was told the end of before the bridge went away', async () => {
    const before = harness();
    before.script = turns();
    before.driver.script(eachSend((agent) => interruptedTurn(agent)));
    await opened(before, 's-1');

    // The owner stops the turn, the agent ends, and the owner is told that the turn was stopped.
    assert.equal(before.sessions.deliver('s-1', { type: 'stop', reason: 'owner' }), true);
    await before.quiet();
    const leftBehind = before.store.getSession('s-1') as SessionRecord;
    assert.equal(leftBehind.phase, 'dormant');
    assert.equal(leftBehind.turnOpen, undefined);
    assert.deepEqual(before.outbox.posts(), ['say stopped']);

    const after = harness({ after: before });
    after.outbox.recover();
    await after.sessions.recover();
    await after.quiet();

    assert.deepEqual(after.outbox.calls, []);
    assert.deepEqual(after.store.getSession('s-1'), leftBehind);
  });

  // The run that settles a record goes away as well, before the chat service has taken all it queued.
  for (const noticeSent of [true, false]) {
    const unsent = noticeSent ? 'the replacement was sent' : 'the notice or the replacement was sent';
    it(`still replaces the activity message, once, and posts the notice once, when the bridge goes away again before ${unsent}`, async () => {
      const first = harness();
      const shownActivity = await first.chat.post({ channel: CHANNEL }, cardOf('working'));
      const record = left(first, 's-1', { phase: 'idle', activityTs: shownActivity.ts, turnOpen: true });
      const said = (): string[] => first.chat.thread(record.thread).map((message) => textOf(message.content));
      // The chat service stops answering: once it has the notice, or before it has anything.
      if (noticeSent) {
        first.outbox.onCall = (call) => {
          if (call.op === 'update') first.outbox.hold();
        };
      } else {
        first.outbox.hold();
      }
      await first.sessions.recover();
      await settle();
      assert.equal(first.outbox.calls.length, 2, 'the notice and the replacement were queued');
      assert.deepEqual(said(), noticeSent ? ['restart cut=true undelivered=0'] : []);
      assert.equal(textOf(first.chat.content(shownActivity)), 'working', 'the message was not replaced');

      // The next run sends what the store holds and settles nothing again.
      const second = harness({ after: first });
      second.outbox.recover();
      await second.sessions.recover();
      await second.quiet();

      assert.deepEqual(second.outbox.calls, [], 'the record is at rest: nothing is queued a second time');
      assert.deepEqual(said(), ['restart cut=true undelivered=0']);
      assert.equal(textOf(first.chat.content(shownActivity)), 'activity interrupted');
      assert.equal(first.chat.updateCount(shownActivity), 1);
      assert.deepEqual(second.store.listPendingPosts(), []);
    });
  }

  it('settles with the notice and the card of present.ts where no rules are put in their place', async () => {
    const h = harness({ scripted: false });
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const record = left(h, 's-1', { activityTs: shownActivity.ts });

    await h.sessions.recover();

    const context: PresentContext = {
      now: CLOCK_EPOCH_MS,
      machine: MACHINE,
      home: '/work/home',
      ownerUserId: OWNER,
      limits: LIMITS,
      autoAvailable: true,
    };
    const notice = only(restartNotice(stateOf(record), context, { cut: true, undelivered: 0 }));
    assert.ok(notice.op === 'post');
    const thread = { channel: CHANNEL, threadTs: record.thread.threadTs };
    assert.deepEqual(h.outbox.calls, [
      {
        op: 'post',
        to: thread,
        message: notice.message,
        options: { durable: true, alternatives: notice.alternatives, sessionId: 's-1' },
      },
      {
        op: 'update',
        ref: shownActivity,
        message: cardMessage(interruptedActivity()),
        thread,
        options: { durable: true },
      },
    ]);
    await h.quiet();
    assert.deepEqual(h.chat.content(shownActivity), cardMessage(interruptedActivity()));
  });

  it('tells the owner of a turn that the rules of session.ts were stopping when the bridge went away: their record reads idle and names the activity message', async () => {
    // The run before, with the rules of `session.ts`: a turn runs, and the bridge shuts down.
    const before = harness({ scripted: false });
    before.driver.holdEnd = true;
    before.begin('s-1');
    await before.quiet();
    const running = before.sessions.get('s-1');
    assert.equal(running?.phase, 'running');
    const shownActivity = { channel: CHANNEL, ts: running?.activityTs as string };
    assert.ok(before.chat.content(shownActivity), 'the activity message of the turn is in the thread');

    // The agent has not ended when the time is over, so the session never hears that it ended.
    const posts = before.outbox.posts().length;
    const down = before.sessions.shutdown(1000);
    await before.clock.advanceAndSettle(1000);
    assert.equal(await down, 1);
    const leftBehind = before.store.getSession('s-1') as SessionRecord;
    assert.equal(leftBehind.phase, 'idle');
    assert.equal(leftBehind.activityTs, shownActivity.ts);
    assert.equal(before.outbox.posts().length, posts, 'the owner was not told that the task stopped');

    const after = harness({ scripted: false, store: () => before.store });
    await after.sessions.recover();

    const context: PresentContext = {
      now: CLOCK_EPOCH_MS,
      machine: MACHINE,
      home: '/work/home',
      ownerUserId: OWNER,
      limits: LIMITS,
      autoAvailable: true,
    };
    const notice = only(restartNotice(stateOf(leftBehind), context, { cut: true, undelivered: 0 }));
    assert.ok(notice.op === 'post');
    const thread = { channel: CHANNEL, threadTs: leftBehind.thread.threadTs };
    assert.deepEqual(after.outbox.calls, [
      {
        op: 'post',
        to: thread,
        message: notice.message,
        options: { durable: true, alternatives: notice.alternatives, sessionId: 's-1' },
      },
      {
        op: 'update',
        ref: shownActivity,
        message: cardMessage(interruptedActivity()),
        thread,
        options: { durable: true },
      },
    ]);
    assert.equal(before.store.getSession('s-1')?.phase, 'dormant');
    assert.equal(before.store.getSession('s-1')?.activityTs, undefined);
    assert.equal(before.store.getSession('s-1')?.turnOpen, undefined);
    before.agent('s-1').releaseEnd();
    await settle();
    await after.quiet();
  });

  it('waits for nothing the chat service does', async () => {
    const h = harness();
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    left(h, 's-1', { activityTs: shownActivity.ts });
    h.store.putApproval(approvalRecord({ message: shownActivity }));
    h.outbox.hold();
    const calls = h.chat.calls().length;

    await h.sessions.recover();

    assert.equal(h.chat.calls().length, calls, 'nothing was sent yet');
    assert.equal(h.outbox.calls.length, 3, 'everything was queued');
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
    assert.equal(h.store.getApproval('apr-1')?.state, 'cancelled');
  });

  // Whether the groups a record names can still be alive.
  const BOOTS: {
    name: string;
    stored: string | undefined;
    now: string | undefined;
    fails?: boolean;
    killed: boolean;
    kept: string | undefined;
  }[] = [
    { name: 'the machine was not restarted', stored: 'boot-1', now: 'boot-1', killed: true, kept: 'boot-1' },
    { name: 'the machine was restarted', stored: 'boot-0', now: 'boot-1', killed: false, kept: 'boot-1' },
    { name: 'no boot id was stored yet', stored: undefined, now: 'boot-1', killed: true, kept: 'boot-1' },
    // A run that cannot tell its boot stores that it is not known: the id of an earlier boot
    // would make the next run take the groups this run records for dead.
    {
      name: 'the system does not tell its boot id',
      stored: 'boot-0',
      now: undefined,
      killed: true,
      kept: '',
    },
    {
      name: 'the boot id cannot be read',
      stored: 'boot-0',
      now: 'boot-1',
      fails: true,
      killed: true,
      kept: '',
    },
    {
      name: 'the run before could not tell its boot',
      stored: '',
      now: 'boot-1',
      killed: true,
      kept: 'boot-1',
    },
    {
      name: 'no run has ever told its boot',
      stored: undefined,
      now: undefined,
      killed: true,
      kept: undefined,
    },
  ];

  for (const { name, stored, now, fails, killed, kept } of BOOTS) {
    it(`${killed ? 'kills what a record names' : 'kills nothing, and keeps no group,'} when ${name}`, async () => {
      const h = harness();
      left(h, 's-1', { processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS - 1 });
      if (stored !== undefined) h.store.setValue(BOOT_KEY, stored);
      h.processes.bootIdAnswer = now;
      if (fails === true) h.processes.bootIdFailure = new Error('cannot read the boot id');
      h.processes.survivors.add(GROUP);

      await h.sessions.recover();

      assert.equal(h.processes.kills.length, killed ? 1 : 0);
      assert.deepEqual(h.store.getSession('s-1')?.processGroups, killed ? [GROUP] : []);
      assert.equal(h.store.getSession('s-1')?.processGroupsAt, killed ? CLOCK_EPOCH_MS - 1 : undefined);
      assert.equal(h.store.getValue(BOOT_KEY), kept);
      await h.quiet();
    });
  }

  it('kills what a run that could not tell its boot recorded, when the next run of the same boot finds it', async () => {
    const first = harness();
    const second = harness({ store: () => first.store });
    // The machine was restarted since `boot-0`, and the first run after that cannot read its boot id.
    first.store.setValue(BOOT_KEY, 'boot-0');
    first.processes.bootIdAnswer = undefined;
    await first.sessions.recover();
    await first.sessions.shutdown(0);
    // That run recorded the groups of an agent and went away. The machine was not restarted since.
    first.store.putSession(
      second.record('s-1', { phase: 'running', processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS - 1 }),
    );
    second.processes.bootIdAnswer = 'boot-1';

    await second.sessions.recover();

    assert.deepEqual(second.processes.killed(), [GROUP], 'they were not taken for groups of an earlier boot');
    assert.deepEqual(first.store.getSession('s-1')?.processGroups, []);
    await second.quiet();
  });

  it('forgets the reading time with the groups when none survives', async () => {
    const h = harness();
    left(h, 's-1', { processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS - 1 });

    await h.sessions.recover();

    assert.deepEqual(h.processes.killed(), [GROUP]);
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, []);
    assert.equal(h.store.getSession('s-1')?.processGroupsAt, undefined);
  });

  it('does not kill process groups that have no reading time, and leaves them in the record', async () => {
    const h = harness();
    left(h, 's-1', { processGroups: [GROUP] });

    await h.sessions.recover();

    assert.deepEqual(h.processes.kills, []);
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, [GROUP]);
    assert.equal(only(h.logs.filter((entry) => entry.level === 'warn')).fields.sessionId, 's-1');
  });

  it('keeps no process group that has no reading time either, when the machine was restarted', async () => {
    const h = harness();
    left(h, 's-1', { processGroups: [GROUP] });
    h.store.setValue(BOOT_KEY, 'boot-0');
    h.processes.bootIdAnswer = 'boot-1';

    await h.sessions.recover();

    assert.deepEqual(h.processes.kills, []);
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, []);
    assert.deepEqual(
      h.logs.filter((entry) => entry.level === 'warn'),
      [],
      'no group is left that could not be told from a newer one',
    );
  });

  it('stores a record in automatic mode as ask on a machine where automatic mode is not available', async () => {
    const h = harness({ autoAvailable: false });
    left(h, 's-busy', { mode: 'auto' });
    h.store.putSession(h.record('s-resting', { mode: 'auto' }));
    h.store.putSession(h.record('s-ask'));
    const untouched = h.store.getSession('s-ask');

    await h.sessions.recover();

    assert.equal(h.store.getSession('s-busy')?.mode, 'ask');
    assert.equal(h.store.getSession('s-resting')?.mode, 'ask');
    assert.deepEqual(h.store.getSession('s-ask'), untouched);
    await h.quiet();
  });

  it('leaves automatic mode alone where it is available', async () => {
    const h = harness({ autoAvailable: true });
    left(h, 's-busy', { mode: 'auto' });
    h.store.putSession(h.record('s-resting', { mode: 'auto' }));

    await h.sessions.recover();

    assert.equal(h.store.getSession('s-busy')?.mode, 'auto');
    assert.equal(h.store.getSession('s-resting')?.mode, 'auto');
    await h.quiet();
  });

  it('cancels every approval that is still pending and replaces its card, in the thread of its session', async () => {
    const h = harness();
    const busy = left(h, 's-busy');
    const resting = h.record('s-resting');
    h.store.putSession(resting);
    const cards = {
      busy: await h.chat.post({ channel: CHANNEL }, cardOf('may I: busy')),
      resting: await h.chat.post({ channel: CHANNEL }, cardOf('may I: resting')),
      orphan: await h.chat.post({ channel: CHANNEL }, cardOf('may I: orphan')),
      decided: await h.chat.post({ channel: CHANNEL }, cardOf('decided long ago')),
    };
    h.store.putApproval(
      approvalRecord({ id: 'apr-busy', sessionId: 's-busy', message: cards.busy, summary: 'Run npm test' }),
    );
    h.store.putApproval(
      approvalRecord({ id: 'apr-resting', sessionId: 's-resting', message: cards.resting }),
    );
    h.store.putApproval(approvalRecord({ id: 'apr-orphan', sessionId: 's-gone', message: cards.orphan }));
    h.store.putApproval(approvalRecord({ id: 'apr-unposted', sessionId: 's-busy' }));
    const decided = approvalRecord({
      id: 'apr-decided',
      state: 'approved',
      resolvedAt: CLOCK_EPOCH_MS - 5,
      message: cards.decided,
    });
    h.store.putApproval(decided);
    await h.clock.advanceAndSettle(4000);

    await h.sessions.recover();
    await h.quiet();

    for (const id of ['apr-busy', 'apr-resting', 'apr-orphan', 'apr-unposted']) {
      const approval = h.store.getApproval(id);
      assert.equal(approval?.state, 'cancelled', id);
      assert.equal(approval?.resolvedAt, CLOCK_EPOCH_MS + 4000, id);
    }
    assert.deepEqual(h.store.getApproval('apr-decided'), decided);
    assert.deepEqual(h.chat.content(cards.busy), cardMessage(approvalResolved('cancelled', 'Run npm test')));
    assert.deepEqual(
      h.chat.content(cards.resting),
      cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
    );
    assert.deepEqual(
      h.chat.content(cards.orphan),
      cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
    );
    assert.deepEqual(textOf(h.chat.content(cards.decided)), 'decided long ago');
    // Every replacement is kept across another restart: no later run would queue it again.
    const replaced = h.outbox.calls.flatMap((call) =>
      call.op === 'update' ? [[call.ref.ts, call.thread?.threadTs, call.options]] : [],
    );
    assert.deepEqual(replaced, [
      [cards.busy.ts, busy.thread.threadTs, { durable: true }],
      [cards.resting.ts, resting.thread.threadTs, { durable: true }],
      [cards.orphan.ts, undefined, { durable: true }],
    ]);
    assert.deepEqual(h.store.listPendingPosts(), [], 'what was sent is not kept');
  });

  it('queues the line that replaces the card of an approval it cancels in the write that stores the approval as cancelled', async () => {
    const h = harness();
    const busy = left(h, 's-busy');
    const resting = h.record('s-resting');
    h.store.putSession(resting);
    const cards = {
      busy: await h.chat.post({ channel: CHANNEL }, cardOf('may I: busy')),
      resting: await h.chat.post({ channel: CHANNEL }, cardOf('may I: resting')),
      orphan: await h.chat.post({ channel: CHANNEL }, cardOf('may I: orphan')),
    };
    h.store.putApproval(approvalRecord({ id: 'apr-busy', sessionId: 's-busy', message: cards.busy }));
    h.store.putApproval(approvalRecord({ id: 'apr-unposted', sessionId: 's-busy' }));
    h.store.putApproval(
      approvalRecord({ id: 'apr-resting', sessionId: 's-resting', message: cards.resting }),
    );
    h.store.putApproval(approvalRecord({ id: 'apr-orphan', sessionId: 's-gone', message: cards.orphan }));
    const writes = h.store.writes.length;
    // The chat service takes nothing meanwhile: what was stored to be sent stays in the store.
    h.outbox.hold();

    await h.sessions.recover();

    assert.deepEqual(written(h.store, writes), [
      ['setValue boot'],
      // The session that was at work: its notice, the line for the card, its record, its approvals.
      [
        'putPendingPost kept-1',
        'putPendingPost kept-2',
        'putSession s-busy',
        'putApproval apr-busy',
        'putApproval apr-unposted',
      ],
      // The approvals no session settled: the lines for their cards, and the approvals.
      ['putPendingPost kept-3', 'putPendingPost kept-4', 'putApproval apr-resting', 'putApproval apr-orphan'],
    ]);
    // Each is stored with the place of the card it replaces: a later run can still apply it.
    const line = cardMessage(approvalResolved('cancelled', 'Write notes.txt'));
    assert.deepEqual(
      h.store.listPendingPosts().filter((post) => post.replaces !== undefined),
      [
        {
          id: 'kept-2',
          to: { channel: CHANNEL, threadTs: busy.thread.threadTs },
          item: line,
          replaces: cards.busy,
          createdAt: CLOCK_EPOCH_MS,
        },
        {
          id: 'kept-3',
          to: { channel: CHANNEL, threadTs: resting.thread.threadTs },
          item: line,
          replaces: cards.resting,
          createdAt: CLOCK_EPOCH_MS,
        },
        {
          id: 'kept-4',
          to: { channel: CHANNEL },
          item: line,
          replaces: cards.orphan,
          createdAt: CLOCK_EPOCH_MS,
        },
      ],
    );
    // The approval whose card was never posted is cancelled with nothing to replace, and nothing failed over it.
    assert.deepEqual(
      h.logs.filter((entry) => entry.level !== 'info'),
      [],
    );
    h.outbox.release();
    await h.quiet();
  });

  it('still replaces the card of every approval it cancelled, once, when the bridge goes away again before a replacement was sent', async () => {
    const first = harness();
    // A session that was at work, one at rest and one that is gone, each with a request that waits.
    left(first, 's-busy');
    first.store.putSession(first.record('s-resting'));
    const cards: MessageRef[] = [];
    for (const [index, sessionId] of ['s-busy', 's-resting', 's-gone'].entries()) {
      const id = `apr-${index}`;
      const asking: Card = {
        ...card(`may I: ${sessionId}`),
        buttons: [{ actionId: 'approval.approve', value: id, label: 'Approve' }],
      };
      const message = await first.chat.post({ channel: CHANNEL }, { kind: 'card', card: asking });
      first.store.putApproval(approvalRecord({ id, sessionId, message }));
      cards.push(message);
    }
    // The chat service takes nothing: the run cancels the approvals and goes away before anything has left.
    first.outbox.hold();
    await first.sessions.recover();
    await settle();
    assert.deepEqual(
      first.store.listApprovals().map((approval) => approval.state),
      ['cancelled', 'cancelled', 'cancelled'],
    );
    assert.deepEqual(
      cards.map((shown) => first.chat.buttons(shown).length),
      [1, 1, 1],
      'every card still offers its button',
    );

    // The next run finds no approval pending: it sends what the store holds and queues nothing of its own.
    const second = harness({ after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.deepEqual(second.outbox.calls, [], 'no approval is pending: nothing is queued a second time');
    for (const shown of cards) {
      assert.deepEqual(
        first.chat.content(shown),
        cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
      );
      assert.deepEqual(first.chat.buttons(shown), [], 'the card offers no button');
      assert.equal(first.chat.updateCount(shown), 1);
    }
    assert.deepEqual(second.store.listPendingPosts(), []);
  });

  it('replaces the card of a request that the run before decided, once, when that run went away before the replacement was sent: with the rules of session.ts and present.ts the line is in the store with the decided record', async () => {
    // The run before, with the rules of `session.ts`: a turn asks, and the card of its request is in the thread.
    const first = harness({ scripted: false });
    first.begin('s-1');
    await first.quiet();
    const agent = first.agent('s-1');
    agent.emit({ type: 'turn_start' });
    void agent.decide(permissionRequest());
    await first.quiet();
    const asked = only(first.store.listApprovals());
    const card = asked.message;
    assert.ok(card !== undefined, 'the card of the request is posted');
    assert.ok(first.chat.buttons(card).length > 0, 'and offers its buttons');

    // The owner denies. The chat service takes nothing from here on, and the run goes away.
    first.outbox.hold();
    const writes = first.store.writes.length;
    assert.equal(
      first.sessions.deliver('s-1', {
        type: 'approval_click',
        approvalId: asked.id,
        choice: 'deny',
        on: card,
      }),
      true,
    );
    await settle();
    assert.equal(first.store.getApproval(asked.id)?.state, 'denied');
    const line = cardMessage(approvalResolved('denied', asked.summary));
    const kept = first.store.listPendingPosts().filter((post) => post.replaces !== undefined);
    assert.deepEqual(
      kept.map((post) => [post.item, post.replaces]),
      [[line, card]],
      'the line that replaces the card is in the store',
    );
    const deciding = written(first.store, writes).filter((write) =>
      write.includes(`putApproval ${asked.id}`),
    );
    assert.deepEqual(
      deciding.map((write) => write.includes(`putPendingPost ${kept[0]?.id}`)),
      [true],
      'and came there in the write that stores the denied record',
    );
    assert.ok(first.chat.buttons(card).length > 0, 'the card still offers its buttons');

    // The next run finds the approval decided: it queues nothing for it, and sends what the store holds.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.deepEqual(first.chat.content(card), line);
    assert.deepEqual(first.chat.buttons(card), [], 'the card offers no button');
    assert.equal(first.chat.updateCount(card), 1);
    assert.deepEqual(
      second.outbox.calls.filter((call) => call.op === 'update' && call.ref.ts === card.ts),
      [],
      'the approval is decided: the next run queues no replacement of its own',
    );
    assert.equal(second.store.getApproval(asked.id)?.state, 'denied');
    assert.deepEqual(second.store.listPendingPosts(), []);
  });

  it('replaces a card that arrives after its request was decided, once, when the run goes away before the replacement was sent: with the rules of session.ts and present.ts the line is in the store with the record that names the place of the card', async () => {
    // The run before, with the rules of `session.ts`. The chat service takes nothing while a turn
    // asks, so the card of its request is on its way when the owner answers in the thread instead.
    const first = harness({ scripted: false });
    first.begin('s-1');
    await first.quiet();
    const agent = first.agent('s-1');
    first.outbox.hold();
    agent.emit({ type: 'turn_start' });
    void agent.decide(permissionRequest());
    await settle();
    assert.equal(first.message('s-1', 'm-2'), true);
    await settle();
    const decided = only(first.store.listApprovals());
    assert.equal(decided.state, 'superseded');
    assert.equal(decided.message, undefined, 'the card of the request has no place yet');
    const line = cardMessage(approvalResolved('superseded', decided.summary));
    const replacing = (h: Harness): PendingPost[] =>
      h.store.listPendingPosts().filter((post) => isDeepStrictEqual(post.item, line));
    assert.deepEqual(replacing(first), [], 'and nothing can replace it yet');

    // The chat service takes the card, and nothing from the line that replaces it on. The run goes away.
    first.outbox.onCall = (call) => {
      if (call.op === 'update' && isDeepStrictEqual(call.message, line)) first.outbox.hold();
    };
    const writes = first.store.writes.length;
    first.outbox.release();
    await settle();
    const card = first.store.getApproval(decided.id)?.message;
    assert.ok(card !== undefined, 'the card of the request is posted, and the record names its place');
    assert.ok(first.chat.buttons(card).length > 0, 'the card offers its buttons');
    const kept = replacing(first);
    assert.deepEqual(
      kept.map((post) => post.replaces),
      [card],
      'the line that replaces the card is in the store',
    );
    const placing = written(first.store, writes).filter((write) =>
      write.includes(`putApproval ${decided.id}`),
    );
    assert.deepEqual(
      placing.map((write) => write.includes(`putPendingPost ${kept[0]?.id}`)),
      [true],
      'and came there in the write that stores the place of the card with the decided record',
    );

    // The next run finds the approval decided: it queues nothing for it, and sends what the store holds.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.deepEqual(first.chat.content(card), line);
    assert.deepEqual(first.chat.buttons(card), [], 'the card offers no button');
    assert.equal(first.chat.updateCount(card), 1);
    assert.deepEqual(
      second.outbox.calls.filter((call) => call.op === 'update' && call.ref.ts === card.ts),
      [],
      'the approval is decided: the next run queues no replacement of its own',
    );
    assert.equal(second.store.getApproval(decided.id)?.state, 'superseded');
    assert.deepEqual(replacing(second), []);
  });

  /** A store whose `batch` throws before it calls the function it was handed, while `gate.refuse` holds. */
  function refusingBatches(gate: { refuse: boolean }): (watched: WatchedStore) => Store {
    return (watched) =>
      new Proxy(watched, {
        get(target, key) {
          if (key === 'batch') {
            return <T>(fn: () => T): T => {
              if (gate.refuse) throw new Error('the store is closed');
              return target.batch(fn);
            };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
  }

  // A write that cancels approvals fails: when it is made, or before it has run anything.
  for (const refusal of ['fails', 'is refused before it has run anything'] as const) {
    it(`still replaces the card of an approval of a session it settles, once, when the write that settles the session ${refusal}`, async () => {
      const gate = { refuse: false };
      const h = harness({ store: refusingBatches(gate) });
      h.script.message = () => ({});
      left(h, 's-1');
      const asked = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
      h.store.putApproval(approvalRecord({ message: asked }));
      if (refusal === 'fails') h.store.failNext('batch');
      else gate.refuse = true;

      // The record is read for an input, and settled before the input is applied.
      assert.equal(h.message('s-1', 'm-1'), true);
      await h.quiet();

      assert.deepEqual(
        h.outbox.calls.flatMap((call) => (call.op === 'update' ? [[call.ref, call.options]] : [])),
        [[asked, { durable: true }]],
      );
      assert.deepEqual(h.chat.content(asked), cardMessage(approvalResolved('cancelled', 'Write notes.txt')));
      assert.equal(h.chat.updateCount(asked), 1);
      assert.equal(h.sessions.get('s-1')?.phase, 'dormant', 'memory has the session settled');
      assert.equal(
        h.store.getApproval('apr-1')?.state,
        'pending',
        'the store still holds what the last run left',
      );
    });

    it(`still replaces the cards of the approvals no session settled, once each, when the write that cancels them ${refusal}`, async () => {
      const gate = { refuse: false };
      const h = harness({ store: refusingBatches(gate) });
      const first = await h.chat.post({ channel: CHANNEL }, cardOf('may I: first'));
      const second = await h.chat.post({ channel: CHANNEL }, cardOf('may I: second'));
      h.store.putApproval(approvalRecord({ id: 'apr-1', sessionId: 's-gone', message: first }));
      h.store.putApproval(approvalRecord({ id: 'apr-2', sessionId: 's-gone', message: second }));
      h.store.setValue(BOOT_KEY, 'boot-1');
      if (refusal === 'fails') h.store.failNext('batch');
      else gate.refuse = true;

      await h.sessions.recover();
      await h.quiet();

      assert.deepEqual(
        h.outbox.calls.map((call) => call.op === 'update' && [call.ref, call.options]),
        [
          [first, { durable: true }],
          [second, { durable: true }],
        ],
      );
      for (const shown of [first, second]) {
        assert.deepEqual(
          h.chat.content(shown),
          cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
        );
        assert.equal(h.chat.updateCount(shown), 1);
      }
      assert.deepEqual(
        h.store.listApprovals().map((approval) => approval.state),
        ['pending', 'pending'],
        'the store still holds what the last run left',
      );
      assert.deepEqual(
        h.logs
          .filter((entry) => entry.message === 'the store could not be written')
          .map((entry) => entry.fields),
        [{ what: 'approvals', error: 'Error' }],
      );
    });
  }

  it('cancels the approval of a session whose settling could not be written in the write that cancels the approvals of the sessions at rest, and queues the replacement of its card once more: that replacement is the one the store holds, and the next run applies it', async () => {
    const first = harness();
    const record = left(first, 's-1');
    const asking: Card = {
      ...card('may I'),
      buttons: [{ actionId: 'approval.approve', value: 'apr-1', label: 'Approve' }],
    };
    const asked = await first.chat.post({ channel: CHANNEL }, { kind: 'card', card: asking });
    first.store.putApproval(approvalRecord({ message: asked }));
    first.store.setValue(BOOT_KEY, 'boot-1');
    const writes = first.store.writes.length;
    // The write that settles the session fails, and the chat service takes nothing meanwhile.
    first.store.failNext('batch');
    first.outbox.hold();

    await first.sessions.recover();
    await settle();

    // The replacement that the failed write queued is not in the store. The one that is came with the cancelled approval.
    assert.deepEqual(written(first.store, writes), [['putPendingPost kept-3', 'putApproval apr-1']]);
    assert.deepEqual(
      first.store.listPendingPosts().map((post) => [post.id, post.to, post.replaces]),
      [['kept-3', { channel: CHANNEL, threadTs: record.thread.threadTs }, asked]],
    );
    assert.equal(first.store.getApproval('apr-1')?.state, 'cancelled');
    assert.equal(first.store.getSession('s-1')?.phase, 'running', 'the record is as the run before left it');
    assert.equal(first.chat.buttons(asked).length, 1, 'the card still offers its button');

    // The run goes away before anything has left. The next one sends what the store holds and settles the session.
    const second = harness({ after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.deepEqual(
      first.chat.content(asked),
      cardMessage(approvalResolved('cancelled', 'Write notes.txt')),
    );
    assert.deepEqual(first.chat.buttons(asked), [], 'the card offers no button');
    assert.equal(first.chat.updateCount(asked), 1);
    assert.deepEqual(
      second.outbox.calls.map((call) => call.op),
      ['post'],
      'no approval is pending: the next run queues the notice of the session and no replacement',
    );
    assert.deepEqual(second.outbox.posts(), ['restart cut=true undelivered=0']);
    assert.equal(second.store.getSession('s-1')?.phase, 'dormant');
    assert.deepEqual(second.store.listPendingPosts(), []);
  });

  it('leaves an approval alone that a session in memory has open', async () => {
    const h = harness();
    const card = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
    const open = approvalRecord({ id: 'apr-open', sessionId: 's-1', message: card });
    h.script.begin = () => ({
      stage: 'waiting_approval',
      approvals: [{ record: open, request: permissionRequest(), callId: 'call-1' }],
      effects: [{ type: 'put_approval', record: open }],
    });
    h.begin('s-1');

    await h.sessions.recover();
    await h.quiet();

    assert.equal(h.store.getApproval('apr-open')?.state, 'pending');
    assert.deepEqual(h.sessions.approval('apr-open'), open);
    assert.equal(textOf(h.chat.content(card)), 'may I', 'its card was not replaced');
  });

  it('removes what is past its retention, with the messages stored for it', async () => {
    const h = harness();
    const now = CLOCK_EPOCH_MS;
    const longAgo = now - SESSION_RETENTION_MS - 1;
    const keep = (id: string, overrides: Partial<SessionRecord>): void =>
      h.store.putSession(h.record(id, overrides));
    keep('s-old', { activeAt: longAgo });
    keep('s-old-failed', { activeAt: longAgo, phase: 'failed' });
    keep('s-at-the-limit', { activeAt: now - SESSION_RETENTION_MS });
    keep('s-old-waiting', { activeAt: longAgo, waiting: [{ id: 'm-1', text: 'still waiting' }] });
    keep('s-old-busy', { activeAt: longAgo, phase: 'idle' });
    keep('s-recent', { activeAt: now - 1000 });
    const post = (id: string, sessionId?: string): void => {
      const pending: PendingPost = { id, to: { channel: CHANNEL }, item: cardOf('kept'), createdAt: longAgo };
      if (sessionId !== undefined) pending.sessionId = sessionId;
      h.store.putPendingPost(pending);
    };
    post('post-of-old', 's-old');
    post('post-of-old-2', 's-old');
    post('post-of-recent', 's-recent');
    post('post-of-nobody');
    const decidedAt = (id: string, age: number, state: ApprovalRecord['state'] = 'denied'): void =>
      h.store.putApproval(approvalRecord({ id, state, createdAt: longAgo, resolvedAt: now - age }));
    decidedAt('apr-old', APPROVAL_RETENTION_MS + 1);
    decidedAt('apr-old-approved', APPROVAL_RETENTION_MS + 1, 'approved');
    decidedAt('apr-at-the-limit', APPROVAL_RETENTION_MS);
    decidedAt('apr-recent', 1000);
    h.store.putApproval(approvalRecord({ id: 'apr-old-pending', createdAt: longAgo }));
    const writes = h.store.writes.length;

    await h.sessions.recover();

    assert.deepEqual(
      h.store.listSessions().map((record) => record.id),
      ['s-at-the-limit', 's-old-waiting', 's-old-busy', 's-recent'],
    );
    assert.equal(
      h.store.getSession('s-old-busy')?.phase,
      'dormant',
      'a session settled in this call is not removed by it',
    );
    assert.deepEqual(
      h.store.listPendingPosts().map((pending) => pending.id),
      ['post-of-recent', 'post-of-nobody'],
    );
    assert.deepEqual(
      h.store.listApprovals().map((approval) => `${approval.id} ${approval.state}`),
      ['apr-at-the-limit denied', 'apr-recent denied', 'apr-old-pending cancelled'],
    );
    assert.deepEqual(written(h.store, writes).at(-1), [
      'removePendingPost post-of-old',
      'removePendingPost post-of-old-2',
      'removeSession s-old',
      'removeSession s-old-failed',
      'removeApproval apr-old',
      'removeApproval apr-old-approved',
    ]);
    await h.quiet();
  });

  it('removes on its daily round only what is at rest and what was decided, however old the rest is', async () => {
    const h = harness();
    await h.sessions.recover();
    const longAgo = CLOCK_EPOCH_MS - SESSION_RETENTION_MS - DAY_MS;
    // What a round can find that a recovery never leaves: a record that says it is busy, an approval nobody decided.
    h.store.putSession(h.record('s-old-busy', { activeAt: longAgo, phase: 'idle' }));
    h.store.putSession(h.record('s-old', { activeAt: longAgo }));
    h.store.putApproval(approvalRecord({ id: 'apr-old-pending', createdAt: longAgo }));
    h.store.putApproval(
      approvalRecord({ id: 'apr-old', state: 'denied', createdAt: longAgo, resolvedAt: longAgo }),
    );

    await h.clock.advanceAndSettle(RETENTION_EVERY_MS);

    assert.deepEqual(
      h.store.listSessions().map((record) => record.id),
      ['s-old-busy'],
    );
    assert.deepEqual(
      h.store.listApprovals().map((approval) => approval.id),
      ['apr-old-pending'],
    );
  });

  it('looks through the store again once a day', async () => {
    const h = harness();
    h.store.putSession(
      h.record('s-1', { activeAt: CLOCK_EPOCH_MS - SESSION_RETENTION_MS + RETENTION_EVERY_MS - 1 }),
    );
    h.store.putApproval(
      approvalRecord({
        state: 'denied',
        resolvedAt: CLOCK_EPOCH_MS - APPROVAL_RETENTION_MS + 2 * RETENTION_EVERY_MS - 1,
      }),
    );
    await h.sessions.recover();
    assert.ok(h.store.getSession('s-1') !== undefined);

    await h.clock.advanceAndSettle(RETENTION_EVERY_MS - 1);
    assert.ok(h.store.getSession('s-1') !== undefined, 'not before a day is over');
    await h.clock.advanceAndSettle(1);
    assert.equal(h.store.getSession('s-1'), undefined);
    assert.ok(h.store.getApproval('apr-1') !== undefined);

    await h.clock.advanceAndSettle(RETENTION_EVERY_MS);
    assert.equal(h.store.getApproval('apr-1'), undefined, 'and again the day after');
  });

  it('does not remove a session that is in memory, however long it was not active', async () => {
    const h = harness();
    // A session at rest that memory still holds: what it posted has not come back.
    h.script.begin = () => ({ effects: [fx.say('control', { slot: 'control' })] });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.outbox.hold();
    h.begin('s-1', { activeAt: CLOCK_EPOCH_MS - SESSION_RETENTION_MS - DAY_MS });
    await h.sessions.recover();

    await h.clock.advanceAndSettle(RETENTION_EVERY_MS);
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant', 'still there');

    h.outbox.release();
    await h.quiet();
    assert.ok(h.store.getSession('s-1')?.controlTs !== undefined);
    await h.clock.advanceAndSettle(RETENTION_EVERY_MS);
    assert.equal(h.store.getSession('s-1'), undefined, 'removed once memory has let go of it');
  });

  it('leaves a settled session ready for its next input, with the messages that were waiting', async () => {
    const h = harness();
    h.script = lifecycle();
    left(h, 's-1', { phase: 'queued', waiting: [{ id: 'm-0', text: 'accepted before the restart' }] });
    await h.sessions.recover();

    assert.equal(h.sessions.deliver('s-1', { type: 'message', message: { id: 'm-1', text: 'go on' } }), true);
    await h.quiet();

    assert.deepEqual(h.inputs('s-1'), ['message:m-1', 'slot:granted', 'opened']);
    assert.deepEqual(h.agent('s-1').sends, [
      { text: 'accepted before the restart', id: 'm-0' },
      { text: 'go on', id: 'm-1' },
    ]);
  });

  it('tells the owner, and writes the record with the next input, when the settled record cannot be stored', async () => {
    const h = harness();
    h.script.message = () => ({});
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const record = left(h, 's-1', {
      waiting: [{ id: 'm-0', text: 'waiting' }],
      activityTs: shownActivity.ts,
      turnOpen: true,
    });
    h.store.setValue(BOOT_KEY, 'boot-1');
    h.store.failNext('batch');

    await h.sessions.recover();

    assert.deepEqual(h.store.getSession('s-1'), record, 'the store still holds what the last run left');
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant', 'memory has it settled');
    assert.deepEqual(h.outbox.posts(), [
      'restart cut=true undelivered=1',
      textOf(cardMessage(notices.storeFailing())),
    ]);
    // What was queued inside the write that failed goes out all the same.
    await h.quiet();
    assert.equal(textOf(h.chat.content(shownActivity)), 'activity interrupted');

    h.message('s-1', 'm-1');
    const { activityTs: _ended, turnOpen: _told, ...rest } = record;
    assert.deepEqual(h.store.getSession('s-1'), { ...rest, phase: 'dormant' });
    assert.deepEqual(h.outbox.posts().length, 2, 'it was settled once');
    await h.quiet();
  });

  it('still queues the notice and the last state of the activity message, once, when the store refuses the write before it has run anything', async () => {
    const gate = { refuse: false };
    const h = harness({
      // A store whose `batch` throws before it calls the function it was handed.
      store: (watched) =>
        new Proxy(watched, {
          get(target, key) {
            if (key === 'batch') {
              return <T>(fn: () => T): T => {
                if (gate.refuse) throw new Error('the store is closed');
                return target.batch(fn);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
    });
    const shownActivity = await h.chat.post({ channel: CHANNEL }, cardOf('working'));
    const record = left(h, 's-1', { activityTs: shownActivity.ts, turnOpen: true });
    gate.refuse = true;

    await h.sessions.recover();
    await h.quiet();

    assert.deepEqual(h.outbox.posts(), [
      'restart cut=true undelivered=0',
      textOf(cardMessage(notices.storeFailing())),
    ]);
    assert.equal(textOf(h.chat.content(shownActivity)), 'activity interrupted');
    assert.equal(h.chat.updateCount(shownActivity), 1);
    assert.equal(h.sessions.get('s-1')?.phase, 'dormant', 'memory has it settled');
    assert.deepEqual(h.store.getSession('s-1'), record, 'the store still holds what the last run left');
  });

  it('never rejects, whatever the store and the system do', async () => {
    const h = harness();
    left(h, 's-1', { processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS - 1 });
    h.store.failNext('getValue');
    h.store.failNext('listApprovals');
    h.processes.killGroups = () => Promise.reject(new Error('cannot read the processes'));

    await h.sessions.recover();

    // A kill that fails has killed nothing, as far as anybody knows.
    assert.deepEqual(h.store.getSession('s-1')?.processGroups, [GROUP]);
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');

    const failing = harness();
    failing.store.failNext('listSessions');
    await failing.sessions.recover();
    assert.ok(failing.logs.some((entry) => entry.level === 'error'));
  });
});

// ----------------------------------------------------------------------------- shutdown

/** Whether a promise has settled, without waiting for it. */
function watch(promise: Promise<unknown>): { state: 'pending' | 'resolved' | 'rejected' } {
  const watched: { state: 'pending' | 'resolved' | 'rejected' } = { state: 'pending' };
  promise.then(
    () => {
      watched.state = 'resolved';
    },
    () => {
      watched.state = 'rejected';
    },
  );
  return watched;
}

describe('sessions: shutdown', SUITE, () => {
  it('takes nothing from outside any more: begin throws and deliver answers false', async () => {
    const h = harness();
    h.script.begin = () => ({});
    h.store.putSession(h.record('s-resting'));

    const done = h.sessions.shutdown(1000);

    assert.throws(() => h.begin('s-new'), Error);
    assert.equal(h.message('s-resting', 'm-1'), false);
    assert.equal(h.sessions.get('s-new'), undefined);
    assert.equal(h.applied.length, 0);
    assert.equal(await done, 0);
    assert.throws(() => h.begin('s-later'), Error);
    assert.equal(h.message('s-resting', 'm-2'), false);
  });

  it('stops every session that is not dormant, with the reason shutdown', async () => {
    const h = harness();
    const stages: Record<string, Stage> = {
      running: 'running',
      queued: 'queued',
      failed: 'failed',
      dormant: 'dormant',
    };
    h.script.begin = (input, state) => ({
      stage: stages[state.record.id] as Stage,
      record: { waiting: [input.message] },
    });
    for (const id of Object.keys(stages)) h.begin(id);

    await h.sessions.shutdown(1000);

    assert.deepEqual(
      h.applied.filter((entry) => entry.input.type === 'stop').map((entry) => [entry.id, entry.label]),
      [
        ['running', 'stop:shutdown'],
        ['queued', 'stop:shutdown'],
        ['failed', 'stop:shutdown'],
      ],
    );
  });

  it('resolves with zero as soon as every agent has ended, without waiting for the time to run out', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    const first = await opened(h, 's-1');
    const second = await opened(h, 's-2');

    // The clock is never moved: the time given cannot run out.
    const killed = await h.sessions.shutdown(60_000);

    assert.equal(killed, 0);
    assert.deepEqual(h.processes.kills, []);
    assert.equal(first.closed && second.closed, true);
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
    assert.equal(h.store.getSession('s-2')?.phase, 'dormant');
    assert.equal(h.driver.openSessions().length, 0);
  });

  it('kills the process groups of every agent that has not ended when the time is over and says how many that were: a session whose agent is gone at once hears that it ended, and the record of one whose agent has still not ended stays as it is', async () => {
    const h = harness({ limits: { maxRunningTurns: 4, closeTimeoutMs: 600_000 } });
    h.script = lifecycle();
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    const ends = await opened(h, 's-ends');
    // An agent that starts a turn and ignores every interrupt. Its stream ends the moment it is closed.
    h.driver.scriptNext(async (session) => {
      await session.nextSend();
      session.emit({ type: 'turn_start' });
      await session.untilEnded();
    });
    h.driver.processGroups = { groups: [OTHER_GROUP + 3], readAt: CLOCK_EPOCH_MS };
    const gone = await opened(h, 's-gone');
    // Agents whose driver does not get done with them.
    h.driver.holdEnd = true;
    h.driver.processGroups = { groups: [OTHER_GROUP], readAt: CLOCK_EPOCH_MS };
    const stuck = await opened(h, 's-stuck');
    h.driver.processGroups = { groups: [OTHER_GROUP + 1], readAt: CLOCK_EPOCH_MS };
    const alsoStuck = await opened(h, 's-also-stuck');
    h.processes.survivors.add(OTHER_GROUP + 2);

    const done = h.sessions.shutdown(29_500);
    const waiting = watch(done);
    await h.clock.advanceAndSettle(29_499);
    assert.equal(waiting.state, 'pending');
    assert.equal(ends.streamEnded, true);
    assert.equal(gone.interrupting, true, 'one agent does not end its turn for the interrupt');
    assert.equal(h.processes.kills.length, 0);
    // One agent has started something since its groups were last read.
    alsoStuck.processGroups = { groups: [OTHER_GROUP + 2], readAt: h.clock.now() };
    // The system takes a moment to remove what the agents ran, and the shutdown resolves after it.
    const removed = Promise.withResolvers<void>();
    h.processes.gate = removed.promise;
    await h.clock.advanceAndSettle(1);
    assert.equal(waiting.state, 'pending');
    assert.equal(h.inputs('s-gone').at(-1), 'agent_ended', 'an end that comes meanwhile is heard');
    removed.resolve();

    assert.equal(await done, 3, 'every agent that had not ended counts, whatever became of it then');
    assert.deepEqual(
      h.processes.kills.map((kill) => [kill.groups, kill.startedBefore - CLOCK_EPOCH_MS]),
      [
        [[OTHER_GROUP + 3], 29_500],
        [[OTHER_GROUP], 29_500],
        // What the record names and what the agent runs now.
        [[OTHER_GROUP + 1, OTHER_GROUP + 2], 29_500],
      ],
    );
    assert.equal(h.store.getSession('s-ends')?.phase, 'dormant');
    // The agent that was gone the moment it was killed: its session heard of the end like any other.
    assert.equal(gone.streamEnded, true);
    assert.equal(h.inputs('s-gone').at(-1), 'agent_ended');
    assert.equal(h.store.getSession('s-gone')?.phase, 'dormant');
    for (const id of ['s-stuck', 's-also-stuck']) {
      assert.equal(h.store.getSession(id)?.phase, 'idle', 'the next recover settles it');
      assert.ok(!h.inputs(id).includes('agent_ended'));
    }
    assert.deepEqual(h.store.getSession('s-stuck')?.processGroups, [OTHER_GROUP]);
    assert.deepEqual(
      h.logs.filter((entry) => entry.level === 'error').map((entry) => entry.fields),
      [
        {
          sessionId: 's-also-stuck',
          groups: [OTHER_GROUP + 1, OTHER_GROUP + 2],
          survivors: [OTHER_GROUP + 2],
        },
      ],
    );

    // Whatever the agents do afterwards reaches nobody.
    const inputs = h.applied.length;
    stuck.releaseEnd();
    alsoStuck.releaseEnd();
    await settle();
    assert.equal(h.applied.length, inputs);
  });

  it('grants no slot from the call on', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = slotsOnly();
    // Sessions that do not stop for a shutdown, to see what the runner itself does.
    h.script.stop = (input, state) =>
      input.reason === 'shutdown' && state.record.id === 'waiting'
        ? {}
        : { stage: 'dormant', record: { waiting: [] }, effects: [fx.slotRelease] };
    h.begin('holder');
    h.begin('waiting');

    await h.sessions.shutdown(1000);

    assert.deepEqual(h.inputs('holder').slice(2), ['stop:shutdown']);
    assert.deepEqual(
      h.inputs('waiting'),
      ['begin:waiting-m1', 'slot:1', 'stop:shutdown'],
      'the free slot was not handed out',
    );
  });

  it('opens no agent from the call on', async () => {
    const h = harness();
    h.script = lifecycle();
    // Rules that try to open an agent when they are told to stop.
    h.script.stop = () => ({ effects: [fx.open] });
    h.script.open_failed = () => ({});
    h.script.begin = () => ({ stage: 'queued', effects: [fx.slotRequest] });
    h.script.slot = () => ({});
    h.begin('s-1');

    await h.sessions.shutdown(1000);

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'stop:shutdown', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('shutdown'));
    assert.equal(h.driver.opened.length, 0);
  });

  it('opens no agent whose way was still being cleared of an earlier run when it was called', async () => {
    const h = harness();
    h.script = lifecycle();
    const cleared = Promise.withResolvers<void>();
    h.processes.gate = cleared.promise;
    h.begin('s-1', { processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS - 1 });
    await settle();
    assert.deepEqual(h.journal.slice(-1), [`kill ${GROUP}`]);

    const down = h.sessions.shutdown(1000);
    cleared.resolve();

    assert.equal(await down, 0);
    assert.equal(h.driver.opened.length, 0, 'the driver was not asked to open anything');
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'stop:shutdown', 'open_failed']);
    assert.deepEqual(h.applied.at(-1)?.input, refused('shutdown'));
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant', 'the session was told and is at rest');
  });

  it('closes an agent that was still being opened when the time ran out, when it arrives', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    h.begin('s-1');
    await settle();

    const done = h.sessions.shutdown(5000);
    await h.clock.advanceAndSettle(5000);
    assert.equal(await done, 0, 'there was nothing to kill yet');

    release();
    await settle();
    assert.equal(h.agent('s-1').closed, true);
    assert.equal(h.driver.openSessions().length, 0);
    assert.ok(!h.inputs('s-1').includes('opened'));
  });

  it('answers every call of a driver that still waits', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.script.permission = () => ({});
    hand.close = () => new Promise(() => {});
    hand.interrupt = () => new Promise(() => {});
    h.begin('s-1');
    await h.quiet();
    const answer = hand.host().decide(permissionRequest(), new AbortController().signal);
    await h.quiet();

    const done = h.sessions.shutdown(2000);
    await h.clock.advanceAndSettle(2000);

    assert.equal(await done, 1);
    assert.deepEqual(
      hand.calls.slice(2),
      ['interrupt', 'close'],
      'the driver was told that the session is over',
    );
    assert.deepEqual(await answer, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    const late = await hand.host().decide(permissionRequest(), new AbortController().signal);
    assert.deepEqual(late, { allow: false, message: denyMessage({ why: 'cancelled' }) });
  });

  it('leaves no timer behind and holds the machine awake no longer', async () => {
    const h = harness({ limits: { closeTimeoutMs: 600_000 } });
    h.script = lifecycle();
    h.driver.holdEnd = true;
    await h.sessions.recover();
    await opened(h, 's-1');
    assert.equal(h.awake.awake, true);
    assert.ok(h.clock.pending() > 0);

    const done = h.sessions.shutdown(1000);
    await h.clock.advanceAndSettle(1000);

    assert.equal(await done, 1);
    assert.equal(h.clock.pending(), 0);
    assert.equal(h.awake.awake, false);
    h.agent('s-1').releaseEnd();
    await settle();
  });

  it('answers a second call with what the first comes to', async () => {
    const h = harness();
    h.script = lifecycle();
    await opened(h, 's-1');

    const first = h.sessions.shutdown(1000);
    const second = h.sessions.shutdown(999_999);

    assert.equal(first, second);
    assert.equal(await second, 0);
  });

  it('takes a time that is no time for none at all', async () => {
    const h = harness({ limits: { closeTimeoutMs: 600_000 } });
    h.script = lifecycle();
    h.driver.holdEnd = true;
    await opened(h, 's-1');

    const done = h.sessions.shutdown(Number.NaN);
    await h.clock.advanceAndSettle(0);

    assert.equal(await done, 1);
    h.agent('s-1').releaseEnd();
    await settle();
  });
});

// ----------------------------------------------------------------------------- once the runner is over

describe('sessions: once the runner is over', SUITE, () => {
  /**
   * A runner whose session `s-1` said its control card while the chat service took nothing, and
   * that was shut down with the card still on its way. The session came to rest with the stop.
   */
  async function overWithACardOnItsWay(): Promise<{ h: Harness; record: SessionRecord }> {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.script.stop = () => ({ stage: 'dormant' });
    h.outbox.hold();
    const record = h.begin('s-1');
    assert.equal(await h.sessions.shutdown(1000), 0);
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'stop:shutdown']);
    assert.equal(h.store.getSession('s-1')?.phase, 'dormant');
    return { h, record };
  }

  it('still applies posted: the rules are asked, and the place of a message that the outbox sent after the shutdown is written with the record', async () => {
    const { h, record } = await overWithACardOnItsWay();
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    const writes = h.store.writes.length;

    // The outbox goes on sending what is left while the bridge goes down: the card is posted now.
    h.outbox.release();
    await settle();

    const card = only(h.chat.thread(record.thread));
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'stop:shutdown', 'posted:control']);
    assert.deepEqual(h.applied.at(-1)?.input, { type: 'posted', slot: 'control', ref: card.ref });
    assert.equal(h.applied.at(-1)?.stage, 'dormant', 'the rules were asked with the state the stop left');
    assert.equal(h.store.getSession('s-1')?.controlTs, card.ref.ts);
    assert.equal(h.sessions.get('s-1')?.controlTs, card.ref.ts);
    assert.deepEqual(written(h.store, writes), [['putSession s-1']]);
  });

  it('carries out of what the rules answer only the writes to the store and the requests to the outbox, as one write: no timer, nothing on an agent, no line of the rules in the log', async () => {
    const { h, record } = await overWithACardOnItsWay();
    const asked = await h.chat.post({ channel: CHANNEL }, cardOf('may I'));
    const decided = approvalRecord({ state: 'cancelled', resolvedAt: CLOCK_EPOCH_MS, message: asked });
    // Rules that answer the place of the card with one effect of every kind.
    h.script.posted = (input) => ({
      record: { controlTs: input.ref.ts },
      effects: [
        fx.timer('idle', 1000),
        fx.slotRequest,
        fx.open,
        { type: 'agent_send', message: { id: 'm-late', text: 'too late for any agent' } },
        { type: 'agent_set_mode', mode: 'auto' },
        fx.stop,
        fx.close,
        fx.permit('call-none', { allow: true }),
        fx.slotRelease,
        { type: 'log', level: 'warn', message: 'a line of the rules', fields: {} },
        { type: 'put_approval', record: decided },
        { type: 'approval_outcome', refs: [asked], state: 'cancelled', summary: decided.summary },
        { type: 'redraw_control' },
        { type: 'usage', tokens: 5 },
        fx.say('stopped', { durable: true }),
      ],
    });
    const before = { writes: h.store.writes.length, calls: h.outbox.calls.length, logs: h.logs.length };
    // The chat service takes the card and nothing after it: what is handed in then stays in the store.
    h.outbox.onCall = () => h.outbox.hold();

    h.outbox.release();
    await settle();

    // The rules were asked once, and what they answered for the store and for chat is one write.
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'stop:shutdown', 'posted:control']);
    const control = only(h.chat.thread(record.thread)).ref;
    const thread = { channel: CHANNEL, threadTs: record.thread.threadTs };
    assert.deepEqual(h.outbox.calls.slice(before.calls), [
      { op: 'update', ref: asked, message: cardOf('approval cancelled'), thread, options: { durable: true } },
      { op: 'update', ref: control, message: cardOf('control'), thread, options: { durable: true } },
      {
        op: 'post',
        to: thread,
        message: cardOf('say stopped'),
        options: { durable: true, alternatives: [], sessionId: 's-1' },
      },
    ]);
    assert.deepEqual(written(h.store, before.writes), [
      [
        'putSession s-1',
        'putApproval apr-1',
        'putPendingPost kept-1',
        'putPendingPost kept-2',
        `setValue ${USAGE_KEY}`,
        'putPendingPost kept-3',
      ],
    ]);
    assert.equal(h.store.getSession('s-1')?.controlTs, control.ts);
    assert.deepEqual(h.store.getApproval('apr-1'), decided);
    assert.deepEqual(
      h.store.listPendingPosts().map((post) => [post.item, post.replaces]),
      [
        [cardOf('approval cancelled'), asked],
        [cardOf('control'), control],
        [cardOf('say stopped'), undefined],
      ],
      'what is to be kept is in the store, for the next run to send',
    );
    // Nothing else was carried out: no timer runs, nothing was done on an agent or said in the log.
    assert.equal(h.clock.pending(), 0, 'no timer was started');
    assert.equal(h.driver.opened.length, 0, 'no agent was opened');
    assert.deepEqual(h.logs.slice(before.logs), [], 'nothing was logged');
  });

  it('drops every other input: word that a message could not be posted, and that its thread is gone', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.script.stop = () => ({ stage: 'dormant' });
    h.script.posted = (input) => ({ record: { controlTs: input.ref.ts } });
    h.outbox.hold();
    h.begin('s-refused');
    const gone = h.begin('s-gone');
    h.begin('s-posted');
    assert.equal(await h.sessions.shutdown(1000), 0);
    // The chat service refuses the first card, and the thread of the second is gone.
    h.chat.failNext('post', new ChatError('rejected', 'too long'));
    h.chat.deleteMessage({ channel: CHANNEL, ts: gone.thread.threadTs });
    const writes = h.store.writes.length;

    h.outbox.release();
    await settle();

    assert.deepEqual(
      h.chat.calls('post').map((call) => call.error?.code),
      ['rejected', 'gone', undefined],
      'the outbox made the three posts',
    );
    assert.deepEqual(h.inputs('s-refused'), ['begin:s-refused-m1', 'stop:shutdown']);
    assert.deepEqual(h.inputs('s-gone'), ['begin:s-gone-m1', 'stop:shutdown']);
    assert.deepEqual(h.inputs('s-posted'), ['begin:s-posted-m1', 'stop:shutdown', 'posted:control']);
    assert.deepEqual(written(h.store, writes), [['putSession s-posted']]);
    assert.equal(h.chat.pendingFailures(), 0);
  });

  it('replaces the card of a request that the shutdown cancelled when the card is posted after the runner is over, once: with the rules of session.ts and present.ts the line is stored in the write that stores the place of the card with the cancelled record, and the next run sends it', async () => {
    // The run before, with the rules of `session.ts`. The chat service takes nothing while a
    // turn asks, so the card of its request is on its way when the runner is shut down.
    const first = harness({ scripted: false });
    first.driver.script(
      eachSend(async (agent) => {
        await approvalTurn(agent, permissionRequest());
      }),
    );
    first.outbox.hold();
    first.begin('s-1');
    await settle();
    const asked = only(first.store.listApprovals());
    assert.equal(asked.state, 'pending');
    assert.equal(asked.message, undefined, 'the card of the request has no place yet');

    // The shutdown cancels the request, and the session comes to rest when its agent has ended.
    assert.equal(await first.sessions.shutdown(1000), 0);
    assert.equal(first.store.getApproval(asked.id)?.state, 'cancelled');
    assert.equal(first.store.getApproval(asked.id)?.message, undefined);
    assert.equal(first.store.getSession('s-1')?.phase, 'dormant');
    const line = cardMessage(approvalResolved('cancelled', asked.summary));
    const replacing = (h: Harness): PendingPost[] =>
      h.store.listPendingPosts().filter((post) => isDeepStrictEqual(post.item, line));
    assert.deepEqual(replacing(first), [], 'nothing can replace the card yet');

    // The outbox goes on sending while the bridge goes down. The chat service takes the card,
    // and nothing from the line that replaces it on.
    first.outbox.onCall = (call) => {
      if (call.op === 'update' && isDeepStrictEqual(call.message, line)) first.outbox.hold();
    };
    const writes = first.store.writes.length;
    first.outbox.release();
    await settle();
    const card = first.store.getApproval(asked.id)?.message;
    assert.ok(card !== undefined, 'the card of the request is posted, and the record names its place');
    assert.equal(first.store.getApproval(asked.id)?.state, 'cancelled');
    assert.ok(first.chat.buttons(card).length > 0, 'the card offers its buttons');
    const kept = replacing(first);
    assert.deepEqual(
      kept.map((post) => post.replaces),
      [card],
      'the line that replaces the card is in the store',
    );
    const placing = written(first.store, writes).filter((write) => write.includes(`putApproval ${asked.id}`));
    assert.deepEqual(
      placing.map((write) => write.includes(`putPendingPost ${kept[0]?.id}`)),
      [true],
      'and came there in the write that stores the place of the card with the cancelled record',
    );

    // The next run finds the approval decided: it queues nothing for it, and sends what the store holds.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.deepEqual(first.chat.content(card), line);
    assert.deepEqual(first.chat.buttons(card), [], 'the card offers no button');
    assert.equal(first.chat.updateCount(card), 1);
    assert.deepEqual(
      second.outbox.calls.filter((call) => call.op === 'update' && call.ref.ts === card.ts),
      [],
      'the approval is decided: the next run queues no replacement of its own',
    );
    assert.equal(second.store.getApproval(asked.id)?.state, 'cancelled');
    assert.deepEqual(replacing(second), []);
  });

  it('draws a control card again that is posted after the runner is over, where the mode was switched while the card was on its way: with the rules of session.ts and present.ts the redraw is stored in the write that stores the place of the card, and the next run sends it', async () => {
    // The run before, with the rules of `session.ts`. The chat service takes nothing while a
    // task begins, so its control card is on its way when the owner switches the mode.
    const first = harness({ scripted: false });
    first.driver.script(eachSend((agent) => answerTurn(agent, 'The notes are written.')));
    first.outbox.hold();
    first.begin('s-1');
    await settle();
    assert.equal(first.store.getSession('s-1')?.controlTs, undefined, 'the control card has no place yet');
    assert.equal(first.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false }), true);
    assert.equal(first.store.getSession('s-1')?.mode, 'auto');
    assert.deepEqual(
      first.store.listPendingPosts().filter((post) => post.replaces !== undefined),
      [],
      'no card stands that could be drawn again',
    );

    // The session comes to rest with the shutdown, and the outbox goes on sending while the
    // bridge goes down. The chat service takes the card, and nothing from its redraw on.
    assert.equal(await first.sessions.shutdown(1000), 0);
    assert.equal(first.store.getSession('s-1')?.phase, 'dormant');
    first.outbox.onCall = (call) => {
      if (call.op === 'update') first.outbox.hold();
    };
    const writes = first.store.writes.length;
    first.outbox.release();
    await settle();
    const controlTs = first.store.getSession('s-1')?.controlTs;
    assert.ok(controlTs !== undefined, 'the control card is posted, and the record names its place');
    const control = { channel: CHANNEL, ts: controlTs };
    const offered = (h: Harness): string[] => h.chat.buttons(control).map((button) => button.actionId);
    const redraws = (h: Harness): PendingPost[] =>
      h.store.listPendingPosts().filter((post) => post.replaces?.ts === controlTs);
    assert.deepEqual(offered(first), [ACTIONS.setAuto], 'the card shows the mode it was said with');
    const kept = redraws(first);
    assert.equal(kept.length, 1, 'the redraw of the card is in the store');
    const placing = written(first.store, writes).filter((write) => write.includes('putSession s-1'));
    assert.deepEqual(
      placing.map((write) => write.includes(`putPendingPost ${kept[0]?.id}`)),
      [true],
      'and came there in the write that stores the place of the card',
    );

    // The next run finds the record in automatic mode and at rest: it sends what the store holds.
    const second = harness({ scripted: false, after: first });
    second.outbox.recover();
    await second.sessions.recover();
    await second.quiet();

    assert.equal(second.store.getSession('s-1')?.mode, 'auto');
    assert.deepEqual(
      offered(second),
      [ACTIONS.setAsk],
      'the card shows automatic mode and offers the way back',
    );
    assert.equal(second.chat.updateCount(control), 1);
    assert.deepEqual(redraws(second), []);
  });
});

// ----------------------------------------------------------------------------- settled

describe('sessions: settled', SUITE, () => {
  it('resolves when nothing is going on, after it has asked the outbox', async () => {
    const h = harness();
    await h.sessions.settled();
    assert.equal(h.outbox.idleCalls, 1);
  });

  it('waits for an open that is in flight', async () => {
    const h = harness();
    h.script = lifecycle();
    const release = h.driver.holdNextOpen();
    h.begin('s-1');

    const quiet = watch(h.sessions.settled());
    await settle();
    await settle();
    assert.equal(quiet.state, 'pending');

    release();
    await settle();
    await settle();
    assert.equal(quiet.state, 'resolved');
    assert.equal(h.inputs('s-1').at(-1), 'opened', 'and for the input the open leads to');
  });

  for (const method of ['send', 'setMode', 'interrupt', 'close'] as const) {
    it(`waits for a ${method} that is in flight`, async () => {
      const hand = handAgent();
      const h = harness({ drivers: { claude: hand.driver } });
      h.script = lifecycle();
      h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
      h.begin('s-1');
      await h.quiet();
      const answer = Promise.withResolvers<never>();
      hand[method] = () => answer.promise;

      if (method === 'send') h.message('s-1', 'm-2');
      else if (method === 'setMode')
        h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
      else h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
      const quiet = watch(h.sessions.settled());
      await settle();
      await settle();
      assert.equal(quiet.state, 'pending');

      answer.reject(new Error('over'));
      if (method !== 'interrupt') hand.end();
      await settle();
      await settle();
      assert.equal(quiet.state, 'resolved');
    });
  }

  it('waits for the outbox to be idle, and for the input its answer leads to', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    h.chat.latencyMs = 1000;
    h.begin('s-1');

    const quiet = watch(h.sessions.settled());
    await settle();
    await settle();
    assert.equal(quiet.state, 'pending');

    await h.clock.advanceAndSettle(1000);
    await settle();
    assert.equal(quiet.state, 'resolved');
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control']);
  });

  it('waits for what an input starts that arrived while it waited: a second message, and its place', async () => {
    const h = harness();
    h.script.begin = () => ({ stage: 'queued', effects: [fx.say('control', { slot: 'control' })] });
    // The place of the first message starts a second message, whose place is wanted as well.
    h.script.posted = (input) =>
      input.slot === 'control' ? { effects: [fx.say('approval', { slot: { approval: 'apr-1' } })] } : {};
    h.chat.latencyMs = 1000;
    h.begin('s-1');

    const quiet = watch(h.sessions.settled());
    await h.clock.advanceAndSettle(1000);
    await settle();
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control']);
    assert.equal(quiet.state, 'pending', 'the second message is on its way');

    await h.clock.advanceAndSettle(1000);
    await settle();
    assert.equal(quiet.state, 'resolved');
    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1', 'posted:control', 'posted:apr-1']);
  });

  it('waits one more turn of the event loop for a request that is on its way to the session', async () => {
    const h = harness();
    h.script = lifecycle();
    const agent = await opened(h, 's-1');

    void agent.decide(permissionRequest());
    await h.sessions.settled();

    assert.equal(h.inputs('s-1').at(-1), 'permission:call-1');
    agent.withdraw();
    await h.quiet();
  });

  it('waits for a record that is being settled, and for the input that waits behind it', async () => {
    const h = harness();
    h.script.message = () => ({});
    h.store.putSession(
      h.record('s-1', { phase: 'idle', processGroups: [GROUP], processGroupsAt: CLOCK_EPOCH_MS }),
    );
    const gate = Promise.withResolvers<void>();
    h.processes.gate = gate.promise;
    h.message('s-1', 'm-1');

    const quiet = watch(h.sessions.settled());
    await settle();
    await settle();
    assert.equal(quiet.state, 'pending');
    assert.deepEqual(h.inputs('s-1'), []);

    gate.resolve();
    await settle();
    await settle();
    assert.equal(quiet.state, 'resolved');
    assert.deepEqual(h.inputs('s-1'), ['message:m-1']);
  });

  it('waits while the runner removes an agent that did not end, and for the agent_ended that follows', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdEnd = true;
    h.driver.processGroups = { groups: [GROUP], readAt: CLOCK_EPOCH_MS };
    const agent = await opened(h, 's-1');
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    const gate = Promise.withResolvers<void>();
    h.processes.gate = gate.promise;
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    assert.equal(only(h.journal.filter((line) => line.startsWith('kill'))), `kill ${GROUP}`);

    const quiet = watch(h.sessions.settled());
    await settle();
    await settle();
    assert.equal(quiet.state, 'pending', 'the kill is out');
    assert.ok(!h.inputs('s-1').includes('agent_ended'));

    gate.resolve();
    await settle();
    await settle();
    assert.equal(quiet.state, 'resolved');
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    agent.releaseEnd();
    await h.quiet();
  });

  it('does not wait for a timer that has not fired, nor for a message that waits for the clock', async () => {
    const h = harness();
    h.script.begin = () => ({
      stage: 'queued',
      effects: [fx.timer('turn', 60_000), fx.say('control', { slot: 'control' })],
    });
    h.outbox.hold();
    h.begin('s-1');

    await h.sessions.settled();

    assert.deepEqual(h.inputs('s-1'), ['begin:s-1-m1']);
    assert.ok(h.clock.pending() > 0);
  });

  it('does not wait for an open whose timeout the runner has answered', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdNextOpen();
    h.begin('s-1');
    await h.clock.advanceAndSettle(LIMITS.openTimeoutMs);

    await h.sessions.settled();

    assert.equal(h.inputs('s-1').at(-1), 'open_failed');
    assert.deepEqual(h.driver.opening(), ['s-1'], 'the open is still out');
  });

  it('does not wait for a close whose timeout the runner has answered', async () => {
    const h = harness();
    h.script = lifecycle();
    h.driver.holdEnd = true;
    const agent = await opened(h, 's-1');
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);

    await h.sessions.settled();

    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.equal(agent.streamEnded, false, 'the close is still out');
    agent.releaseEnd();
    await h.quiet();
  });

  it('resolves once the runner has shut down, and survives an outbox whose idle rejects', async () => {
    const h = harness({ limits: { closeTimeoutMs: 600_000 } });
    h.script = lifecycle();
    h.driver.holdEnd = true;
    await opened(h, 's-1');
    const done = h.sessions.shutdown(1000);
    await h.clock.advanceAndSettle(1000);
    await done;
    await h.sessions.settled();

    const broken = harness();
    broken.outbox.idle = () => Promise.reject(new Error('the outbox is broken'));
    await broken.sessions.settled();
    assert.equal(only(broken.logs).level, 'error');

    h.agent('s-1').releaseEnd();
    await settle();
  });
});

// ----------------------------------------------------------------------------- one agent after another

describe('sessions: the identity of an agent', SUITE, () => {
  /** A driver that hands out the given sessions, one for each open. */
  function inTurn(...hands: ReturnType<typeof handAgent>[]): AgentDriver {
    const left = [...hands];
    return {
      agent: 'claude',
      unsandboxed: true,
      open: (spec, host) => (left.shift() as ReturnType<typeof handAgent>).driver.open(spec, host),
    };
  }

  it('lets nothing an agent it gave up on still does reach the session, or pass for what the next agent does', async () => {
    const first = handAgent();
    const second = handAgent();
    const h = harness({ drivers: { claude: inTurn(first, second) } });
    h.script = lifecycle();
    h.script.permission = () => ({});
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    const sent = Promise.withResolvers<void>();
    const moded = Promise.withResolvers<'now' | 'next_turn'>();
    first.close = () => new Promise(() => {});
    h.begin('s-1');
    await h.quiet();
    first.send = () => sent.promise;
    first.setMode = () => moded.promise;
    h.message('s-1', 'm-2');
    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    const open = first.host().decide(permissionRequest({ id: 'req-old' }), new AbortController().signal);
    await settle();

    // The first agent does not end: the runner answers for it, and the session opens the next one.
    h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' });
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    assert.equal(h.inputs('s-1').at(-1), 'agent_ended');
    assert.equal((await open).allow, false);
    h.message('s-1', 'm-3');
    await h.quiet();
    assert.equal(h.inputs('s-1').at(-1), 'opened');
    const inputs = h.inputs('s-1').length;

    // Everything the first agent still has in store arrives now.
    first.emit({ type: 'text', text: 'from the agent that is gone' });
    first.emit({ type: 'turn_end', outcome: 'completed' });
    sent.reject(new Error('the agent ended before it had the message'));
    moded.resolve('next_turn');
    const late = await first
      .host()
      .decide(permissionRequest({ id: 'req-late' }), new AbortController().signal);
    first.end();
    await h.quiet();

    assert.equal(h.inputs('s-1').length, inputs, 'none of it reached the session');
    assert.deepEqual(late, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.equal(h.sessions.get('s-1')?.phase, 'running', 'the next agent is still the agent of the session');

    // The agent that is the session's own is heard as before.
    second.emit({ type: 'text', text: 'from the agent of the session' });
    const asked = second.host().decide(permissionRequest({ id: 'req-new' }), new AbortController().signal);
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(inputs), ['agent:text', 'permission:call-2']);
    second.end();
    assert.equal((await asked).allow, false);
    await h.quiet();
    assert.deepEqual(h.inputs('s-1').slice(inputs + 2), ['agent_ended']);
  });

  it('does not hand in a send that fails after the session was told that its agent has ended', async () => {
    const hand = handAgent();
    const h = harness({ drivers: { claude: hand.driver } });
    h.script = lifecycle();
    h.begin('s-1');
    await h.quiet();
    const sent = Promise.withResolvers<void>();
    hand.send = () => sent.promise;
    h.message('s-1', 'm-2');

    hand.end();
    await settle();
    sent.reject(new Error('too late'));
    await h.quiet();

    assert.deepEqual(h.inputs('s-1').slice(3), ['message:m-2', 'agent_ended']);
  });

  it('answers the permit of a session only from the calls of the agent it has now', async () => {
    const first = handAgent();
    const second = handAgent();
    const h = harness({ drivers: { claude: inTurn(first, second) } });
    h.script = lifecycle();
    h.script.permission = () => ({});
    // The session answers the call of its first agent only when it has its second.
    h.script.resume = () => ({ effects: [fx.permit('call-1', { allow: true })] });
    h.begin('s-1');
    await h.quiet();
    const old = first.host().decide(permissionRequest(), new AbortController().signal);
    await h.quiet();
    first.end();
    await h.quiet();
    h.message('s-1', 'm-2');
    await h.quiet();

    h.sessions.deliver('s-1', { type: 'resume' });

    assert.deepEqual(await old, { allow: false, message: denyMessage({ why: 'cancelled' }) });
  });
});

// ----------------------------------------------------------------------------- logs

describe('sessions: what is logged', SUITE, () => {
  it('names things and never quotes them, whatever fails: the one text it holds is what a driver threw from open', async () => {
    /** What the driver of one session rejects its open with: a sentence, with a path of the machine. */
    const REASON_OF_THE_DRIVER = `REASON-OF-THE-DRIVER: ${DRIVER_WORDS}`;
    const SECRETS = {
      message: 'TEXT-OF-A-MESSAGE',
      command: 'COMMAND-OF-A-REQUEST',
      detail: 'DETAIL-OF-A-REQUEST',
      summary: 'SUMMARY-OF-A-REQUEST',
      path: '/work/project/PATH-OF-A-REQUEST',
      host: 'HOST-OF-A-REQUEST.example.org',
      answer: 'TEXT-OF-AN-AGENT',
      label: 'LABEL-OF-A-STEP',
      turnError: 'ERROR-OF-A-TURN',
      model: 'MODEL-AN-AGENT-REPORTED',
      env: 'VALUE-OF-THE-ENVIRONMENT',
      instructions: 'INSTRUCTIONS-OF-A-PROJECT',
      launch: 'WORDS-OF-THE-LAUNCH',
      send: 'ERROR-OF-A-SEND',
      mode: 'ERROR-OF-A-MODE',
      interrupt: 'ERROR-OF-AN-INTERRUPT',
      close: 'ERROR-OF-A-CLOSE',
      stream: 'ERROR-OF-THE-STREAM',
      store: 'ERROR-OF-THE-STORE',
      rules: 'ERROR-OF-THE-RULES',
      present: 'ERROR-OF-THE-PRESENTATION',
      kill: 'ERROR-OF-A-KILL',
    };
    const hand = handAgent();
    const failing: AgentDriver = {
      agent: 'codex',
      unsandboxed: true,
      open: () => Promise.reject(new Error(REASON_OF_THE_DRIVER)),
    };
    const h = harness({
      drivers: { claude: hand.driver, codex: failing },
      limits: { maxRunningTurns: 5 },
      launch: (record) => {
        if (record.id === 's-launch') throw new Error(SECRETS.launch);
        return {
          fence: FENCE,
          model: MODEL,
          instructions: SECRETS.instructions,
          env: { TOKEN: SECRETS.env },
        };
      },
    });
    h.script = lifecycle();
    h.script.set_mode = (input) => ({ effects: [{ type: 'agent_set_mode', mode: input.mode }] });
    h.script.permission = (input) => ({
      effects: [fx.permit(input.callId, { allow: true }, 'not-the-digest')],
    });
    h.script.resume = () => {
      throw new Error(SECRETS.rules);
    };
    h.script.fresh = () => ({ effects: [fx.say('busy')] });
    h.present = (effect) => {
      if (effect.type === 'say' && effect.what.kind === 'busy') throw new Error(SECRETS.present);
      return undefined;
    };

    // An agent that cannot be launched, one the driver cannot open, and one that opens.
    h.sessions.begin(h.record('s-launch'), { id: 'm-1', text: SECRETS.message });
    h.sessions.begin(h.record('s-open', { agent: 'codex' }), { id: 'm-1', text: SECRETS.message });
    h.sessions.begin(h.record('s-1', { processGroups: [GROUP], processGroupsAt: 1 }), {
      id: 'm-1',
      text: SECRETS.message,
    });
    await h.quiet();

    // Calls that fail, each with words of its own.
    hand.send = () => Promise.reject(new Error(SECRETS.send));
    hand.setMode = () => Promise.reject(new Error(SECRETS.mode));
    hand.interrupt = () => Promise.reject(new Error(SECRETS.interrupt));
    hand.close = () => Promise.reject(new Error(SECRETS.close));
    h.sessions.deliver('s-1', { type: 'message', message: { id: 'm-2', text: SECRETS.message } });
    h.sessions.deliver('s-1', { type: 'set_mode', mode: 'auto', announce: false });
    h.sessions.deliver('s-1', { type: 'resume' });
    h.sessions.deliver('s-1', { type: 'fresh' });
    h.store.failNext('batch', new Error(SECRETS.store));
    h.sessions.deliver('s-1', { type: 'message', message: { id: 'm-3', text: SECRETS.message } });

    // What an agent says and asks.
    hand.emit({ type: 'text', text: SECRETS.answer });
    hand.emit({ type: 'step', id: 'step-1', phase: 'start', label: SECRETS.label });
    hand.emit({
      type: 'turn_end',
      outcome: 'failed',
      error: { class: 'server', message: SECRETS.turnError },
    });
    await hand.host().decide(
      permissionRequest({
        kind: 'command',
        command: SECRETS.command,
        detail: SECRETS.detail,
        summary: SECRETS.summary,
        paths: [SECRETS.path],
        host: SECRETS.host,
      }),
      new AbortController().signal,
    );
    hand.emit({ type: 'session', agentSessionId: 'claude-session-1', model: SECRETS.model });
    hand.fail(new Error(SECRETS.stream));
    h.processes.killGroups = () => Promise.reject(new Error(SECRETS.kill));
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    await h.quiet();

    const logged = JSON.stringify(h.logs);
    for (const [what, secret] of Object.entries(SECRETS)) {
      assert.ok(!logged.includes(secret), `the log quotes the ${what}`);
    }
    // The text of what the driver threw from `open` is in one field of one line, and nowhere else.
    const quoting = h.logs.filter((entry) => JSON.stringify(entry).includes(REASON_OF_THE_DRIVER));
    assert.deepEqual(quoting, [
      {
        level: 'warn',
        message: 'a driver could not open an agent',
        fields: { sessionId: 's-open', error: 'Error', message: REASON_OF_THE_DRIVER },
      },
    ]);
    // Every failure above left a line, and a line holds names, numbers and lists of numbers.
    const messages = new Set(h.logs.map((entry) => entry.message));
    for (const message of [
      'an agent could not be launched',
      'a driver could not open an agent',
      'an agent did not take a message',
      'an agent did not take a mode',
      'the rules failed on an input, which changed nothing',
      'an effect could not be presented',
      'the store could not be written',
      'an approval was not for the request that waits for it, which was denied',
      'an agent runs another model than it was opened with and is closed',
      'a call on an agent failed',
    ]) {
      assert.ok(messages.has(message), `no line for: ${message}`);
    }
    for (const entry of h.logs) {
      for (const [name, value] of Object.entries(entry.fields)) {
        if (quoting.includes(entry) && name === 'message') continue;
        const plain =
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          value === undefined ||
          (typeof value === 'string' && /^[\w.:-]{0,40}$/.test(value)) ||
          (Array.isArray(value) && value.every((item) => typeof item === 'number'));
        assert.ok(plain, `${entry.message}: the field ${name} holds more than a name or a number`);
      }
    }
  });
});

// ----------------------------------------------------------------------------- what the runner promises whatever the ports do

describe('sessions: ports that fail', SUITE, () => {
  it('throws from no method but begin when the store fails every call, and goes on from memory', async () => {
    const h = harness({
      store: (watched) =>
        new Proxy(watched, {
          get(target, key) {
            const value: unknown = Reflect.get(target, key, target);
            if (typeof value !== 'function') return value;
            return () => {
              throw new Error('the disk is gone');
            };
          },
        }),
    });
    h.script = lifecycle();

    const record = h.begin('s-1');
    assert.equal(h.message('s-1', 'm-2'), true);
    assert.equal(h.sessions.find(record.thread)?.id, 's-1');
    assert.equal(h.sessions.find({ channel: CHANNEL, threadTs: '1.000001' }), undefined);
    assert.equal(h.sessions.get('s-1')?.id, 's-1');
    assert.equal(h.sessions.get('s-2'), undefined);
    assert.deepEqual(
      h.sessions.list().map((listed) => listed.id),
      ['s-1'],
    );
    assert.equal(h.sessions.approval('apr-1'), undefined);
    assert.equal(h.message('s-unknown', 'm-1'), false);
    await h.sessions.recover();
    await h.quiet();

    assert.equal(h.sessions.get('s-1')?.phase, 'running', 'the session works from memory');
    assert.deepEqual(
      h.agent('s-1').sends.map((sent) => sent.id),
      ['s-1-m1', 'm-2'],
    );
    assert.equal(await h.sessions.shutdown(1000), 0);
    assert.equal(h.store.writes.length, 0);
  });

  it('lets no failure of a port escape as a rejection nobody handles', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const hand = handAgent();
      const h = harness({ drivers: { claude: hand.driver } });
      h.script = lifecycle();
      h.script.set_mode = (input) => ({
        effects: [{ type: 'agent_set_mode', mode: input.mode }, fx.activity],
      });
      const fail = (): Promise<never> => Promise.reject(new Error('the port failed'));
      h.processes.killGroups = fail;
      h.processes.bootIdFailure = new Error('the port failed');
      h.outbox.post = fail;
      h.outbox.update = fail;
      h.outbox.activity = fail;
      h.outbox.endActivity = fail;
      h.outbox.idle = fail;
      h.store.putSession(
        h.record('s-left', {
          phase: 'running',
          processGroups: [GROUP],
          processGroupsAt: 1,
          activityTs: '1.5',
        }),
      );
      h.store.putApproval(approvalRecord({ sessionId: 's-left', message: { channel: CHANNEL, ts: '1.6' } }));

      await h.sessions.recover();
      h.begin('s-1', { processGroups: [GROUP], processGroupsAt: 1 });
      await h.quiet();
      // The kill failed, so nothing was opened; the next session opens.
      h.begin('s-2');
      await h.quiet();
      hand.send = fail;
      hand.setMode = fail;
      hand.interrupt = fail;
      hand.close = fail;
      h.message('s-2', 'm-2');
      h.sessions.deliver('s-2', { type: 'set_mode', mode: 'auto', announce: false });
      h.store.failNext('batch');
      h.message('s-2', 'm-3');
      hand.fail(new Error('the stream failed'));
      await h.quiet();
      await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
      await h.sessions.shutdown(0);
      await settle();
      await settle();

      assert.equal(h.inputs('s-1').at(-1), 'open_failed');
      assert.ok(h.inputs('s-2').includes('opened'));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });
});

// ----------------------------------------------------------------------------- random sequences

/** Random numbers that are the same for the same seed. */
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

/**
 * Rules for random sequences: a small session that keeps to what the runner expects of its rules
 * (a slot before an agent, one agent at a time, no message for an agent that waits for an answer)
 * and lets chance decide what a request of the agent comes to.
 */
function ruledLife(chance: (probability: number) => boolean): Script {
  const send = (message: OwnerMessage): SessionEffect => ({ type: 'agent_send', message });
  const refuse = (open: OpenApproval): SessionEffect =>
    fx.permit(open.callId, { allow: false, message: 'not now' });
  const hasAgent = (stage: Stage): boolean =>
    stage === 'running' || stage === 'waiting_approval' || stage === 'idle' || stage === 'closing';
  const idleFrom = fx.timer('idle', LIMITS.idleCloseMs);
  const idleOver = fx.timer('idle', null);

  const stop = (state: SessionState): Step => {
    switch (state.stage) {
      case 'queued':
        return { stage: 'dormant', record: { waiting: [] }, effects: [fx.slotRelease] };
      case 'opening':
      case 'closing':
        // Nothing waits any more: an agent that arrives is closed, and one that ends is not opened again.
        return { record: { waiting: [] } };
      case 'running':
      case 'waiting_approval':
        return { stage: 'closing', approvals: [], effects: [...state.approvals.map(refuse), fx.stop] };
      case 'idle':
        return { stage: 'closing', effects: [idleOver, fx.close] };
      default:
        return {};
    }
  };

  return {
    begin: (input) => ({
      stage: 'queued',
      record: { waiting: [input.message] },
      effects: [fx.slotRequest],
    }),
    message: (input, state) => {
      const waiting = [...state.record.waiting, input.message];
      switch (state.stage) {
        case 'idle':
          return { stage: 'running', turn: true, effects: [idleOver, send(input.message)] };
        case 'running':
          return { effects: [send(input.message)] };
        case 'waiting_approval':
          // The reply is the answer to what the agent asked.
          return { stage: 'running', approvals: [], effects: state.approvals.map(refuse) };
        case 'dormant':
          return { stage: 'queued', record: { waiting }, effects: [fx.slotRequest] };
        default:
          return { record: { waiting } };
      }
    },
    resume: (_input, state) =>
      state.stage === 'dormant' && state.record.waiting.length > 0
        ? { stage: 'queued', effects: [fx.slotRequest] }
        : {},
    fresh: (_input, state) => (state.stage === 'dormant' ? { record: { agentSessionId: undefined } } : {}),
    retract: (input, state) => {
      const waiting = state.record.waiting.filter((message) => message.id !== input.messageId);
      if (state.stage === 'queued' && waiting.length === 0) {
        return { stage: 'dormant', record: { waiting }, effects: [fx.slotRelease] };
      }
      return { record: { waiting } };
    },
    set_mode: (input, state) => ({
      record: { mode: input.mode },
      effects:
        state.stage === 'running' || state.stage === 'idle'
          ? [{ type: 'agent_set_mode', mode: input.mode }, fx.say('mode_changed')]
          : [fx.say('mode_changed')],
    }),
    stop: (_input, state) => stop(state),
    thread_gone: (_input, state) => stop(state),
    slot: (input, state) => {
      if (!input.granted) return state.stage === 'queued' ? { effects: [fx.activity] } : {};
      if (state.stage !== 'queued') return { effects: [fx.slotRelease] };
      const open: SessionEffect = { type: 'agent_open' };
      if (state.record.agentSessionId !== undefined) open.resume = state.record.agentSessionId;
      return { stage: 'opening', effects: [open, fx.activityDone] };
    },
    opened: (_input, state) => {
      if (state.stage !== 'opening') return {};
      const { waiting } = state.record;
      if (waiting.length === 0) return { stage: 'closing', effects: [fx.close] };
      return { stage: 'running', turn: true, record: { waiting: [] }, effects: waiting.map(send) };
    },
    open_failed: (_input, state) =>
      state.stage === 'opening'
        ? { stage: 'dormant', effects: [fx.slotRelease, fx.say('open_failed', { durable: true })] }
        : {},
    agent: (input, state) => {
      const { event } = input;
      if (!hasAgent(state.stage)) return {};
      switch (event.type) {
        case 'session':
          return state.stage === 'closing' ? {} : { record: { agentSessionId: event.agentSessionId } };
        case 'turn_start':
          return state.stage === 'idle' ? { stage: 'running', turn: true, effects: [idleOver] } : {};
        case 'usage':
          return { effects: [{ type: 'usage', tokens: event.outputTokens }] };
        case 'turn_end': {
          if (state.stage === 'closing') return { turn: false };
          const refused = state.approvals.map(refuse);
          if (event.more === true) {
            return { stage: 'running', turn: true, approvals: [], effects: [...refused, idleOver] };
          }
          if (state.stage === 'idle') return {};
          return {
            stage: 'idle',
            turn: false,
            approvals: [],
            effects: [...refused, idleFrom, fx.say('answer', { durable: true })],
          };
        }
        case 'fatal':
          return {
            stage: 'closing',
            turn: false,
            approvals: [],
            effects: [...state.approvals.map(refuse), idleOver],
          };
        default:
          return {};
      }
    },
    agent_ended: (_input, state) => {
      if (!hasAgent(state.stage)) return {};
      const again = state.record.waiting.length > 0;
      return {
        stage: again ? 'queued' : 'dormant',
        turn: false,
        approvals: [],
        record: { processGroups: [], processGroupsAt: undefined },
        effects: [idleOver, fx.slotRelease, ...(again ? [fx.slotRequest] : [])],
      };
    },
    evict: (_input, state) =>
      state.stage === 'idle' ? { stage: 'closing', effects: [idleOver, fx.close] } : {},
    timer: (input, state) =>
      input.name === 'idle' && state.stage === 'idle' ? { stage: 'closing', effects: [fx.close] } : {},
    groups: (input, state) =>
      hasAgent(state.stage) ? { record: { processGroups: input.groups, processGroupsAt: input.readAt } } : {},
    permission: (input, state, ctx) => {
      if (state.stage !== 'running' && state.stage !== 'waiting_approval') {
        return { effects: [fx.permit(input.callId, { allow: false, message: 'no turn' })] };
      }
      if (chance(0.3)) return { effects: [fx.permit(input.callId, { allow: true })] };
      if (chance(0.2)) return { effects: [fx.permit(input.callId, { allow: false, message: 'refused' })] };
      // The owner is asked: the approval is known by the id of its call.
      const record = approvalRecord({
        id: input.callId,
        sessionId: state.record.id,
        subjectHash: ctx.digest(approvalSubject(input.request)),
        createdAt: ctx.now,
      });
      return {
        stage: 'waiting_approval',
        approvals: [...state.approvals, { record, request: input.request, callId: input.callId }],
        effects: [{ type: 'put_approval', record }],
      };
    },
    permission_void: (input, state) => {
      const left = state.approvals.filter((open) => open.callId !== input.callId);
      if (left.length === state.approvals.length) return {};
      return { stage: left.length === 0 ? 'running' : 'waiting_approval', approvals: left };
    },
    approval_click: (input, state) => {
      const open = state.approvals.find((candidate) => candidate.record.id === input.approvalId);
      if (open === undefined) return {};
      const left = state.approvals.filter((candidate) => candidate !== open);
      const permit =
        input.choice === 'deny'
          ? fx.permit(open.callId, { allow: false, message: 'denied' })
          : fx.permit(open.callId, { allow: true }, open.record.subjectHash);
      return {
        stage: left.length === 0 ? 'running' : 'waiting_approval',
        approvals: left,
        effects: [permit],
      };
    },
  };
}

describe('sessions: random sequences', { timeout: 30_000 }, () => {
  const SEQUENCES = 160;
  const STEPS = 45;

  /** One turn of an agent, as chance has it. */
  function turnBy(h: Harness, pick: <T>(list: readonly T[]) => T, counter: { turns: number }) {
    return async (agent: ScriptedSession): Promise<void> => {
      counter.turns += 1;
      const n = counter.turns;
      if (n % 3 === 0) agent.processGroups = { groups: [GROUP + n], readAt: h.clock.now() };
      switch (
        pick(['answer', 'answer', 'steps', 'ask', 'ask', 'ask twice', 'takes back', 'long', 'stuck', 'dies'])
      ) {
        case 'answer':
          return answerTurn(agent, `answer ${n}`);
        case 'steps':
          agent.emit({ type: 'turn_start' });
          agent.emit({ type: 'step', id: `step-${n}`, phase: 'start', label: 'Bash: ls' });
          agent.emit({ type: 'step', id: `step-${n}`, phase: 'end', label: 'Bash: ls', ok: true });
          return endTurn(agent);
        case 'ask':
          await approvalTurn(agent, permissionRequest({ id: `req-${n % 2}` }));
          return;
        case 'ask twice': {
          agent.emit({ type: 'turn_start' });
          const answers = await Promise.all([
            agent.decide(permissionRequest({ id: 'req-same' })),
            agent.decide(permissionRequest({ id: 'req-same', detail: `other ${n}` })),
          ]);
          return endTurn(agent, answers.includes('interrupted') ? 'interrupted' : 'completed');
        }
        case 'takes back': {
          agent.emit({ type: 'turn_start' });
          const answer = agent.decide(permissionRequest({ id: `req-back-${n}` }));
          await settle();
          const asked = agent.decisions.at(-1);
          if (asked?.outcome === 'pending') agent.withdraw(asked);
          return endTurn(agent, (await answer) === 'interrupted' ? 'interrupted' : 'completed');
        }
        case 'long':
          return interruptedTurn(agent);
        case 'stuck':
          await stuckTurn(agent);
          return;
        default:
          agent.emit({ type: 'turn_start' });
          agent.die('the process went away', n % 2 === 0);
          await agent.untilEnded();
      }
    };
  }

  /** Play one sequence and check what the runner promises, during it and at its end. */
  async function play(seed: number): Promise<void> {
    const random = seeded(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
    const chance = (probability: number): boolean => random() < probability;
    const maxRunningTurns = pick([1, 1, 2, 3]);
    const trail: string[] = [];
    const at = (): string => `seed ${seed}, after: ${trail.slice(-12).join(' / ')}`;
    const seen = { busy: (): number => 0, most: 0 };
    const h = harness({
      limits: { maxRunningTurns },
      launch: (record) => {
        // Asked right before the driver is: the agent it is about to open counts as well.
        seen.most = Math.max(seen.most, seen.busy() + 1);
        if (chance(0.04)) throw new Error('the project cannot be used');
        return {
          fence: { ...FENCE, cwd: record.cwd },
          model: MODEL,
          instructions: 'answer briefly',
          env: {},
        };
      },
    });
    seen.busy = () => h.driver.openSessions().length + h.driver.opening().length;
    h.script = ruledLife(chance);
    h.driver.script(eachSend(turnBy(h, pick, { turns: 0 })));

    const ids: string[] = [];
    const handed = new Map<string, string[]>();
    const releases: (() => void)[] = [];
    let messages = 0;
    let failures = 0;
    const deliver = (id: string, input: OwnerInput): void => {
      const taken = h.sessions.deliver(id, input);
      assert.equal(taken, true, at());
      if (input.type === 'message') handed.get(id)?.push(input.message.id);
    };
    const check = (): void => {
      assert.ok(seen.busy() <= maxRunningTurns, `${seen.busy()} agents are open or being opened; ${at()}`);
      const perSession = h.driver.openSessions().map((open) => open.spec.sessionId);
      assert.equal(new Set(perSession).size, perSession.length, `a session has two agents; ${at()}`);
    };

    for (let step = 0; step < STEPS; step += 1) {
      const id = ids.length > 0 ? pick(ids) : undefined;
      const action = pick([
        'begin',
        'begin',
        'message',
        'message',
        'message',
        'stop',
        'mode',
        'resume',
        'fresh',
        'retract',
        'click',
        'click',
        'advance',
        'advance',
        'advance',
        'sleep',
        'store fails',
        'open is slow',
        'open arrives',
        'open fails',
        'end is slow',
        'end arrives',
        'thread goes',
        'agent asks as the owner acts',
        'agent asks as the owner acts',
      ]);
      trail.push(id === undefined ? action : `${action} ${id}`);
      if (action === 'begin' && ids.length < 5) {
        const begun = `s-${ids.length + 1}`;
        ids.push(begun);
        messages += 1;
        handed.set(begun, [`m-${messages}`]);
        h.sessions.begin(h.record(begun), { id: `m-${messages}`, text: `text of m-${messages}` });
      } else if (action === 'message' && id !== undefined) {
        messages += 1;
        deliver(id, { type: 'message', message: { id: `m-${messages}`, text: `text of m-${messages}` } });
      } else if (action === 'stop' && id !== undefined) {
        deliver(id, { type: 'stop', reason: 'owner' });
      } else if (action === 'mode' && id !== undefined) {
        deliver(id, { type: 'set_mode', mode: chance(0.5) ? 'auto' : 'ask', announce: false });
      } else if (action === 'resume' && id !== undefined) {
        deliver(id, { type: 'resume' });
      } else if (action === 'fresh' && id !== undefined) {
        deliver(id, { type: 'fresh' });
      } else if (action === 'retract' && id !== undefined) {
        const waiting = h.sessions.get(id)?.waiting ?? [];
        deliver(id, { type: 'retract', messageId: waiting.length > 0 ? pick(waiting).id : 'm-0' });
      } else if (action === 'click') {
        const asked = h.store.listApprovals();
        if (asked.length > 0) {
          const approval = pick(asked);
          deliver(approval.sessionId, {
            type: 'approval_click',
            approvalId: approval.id,
            choice: pick(['approve', 'approve', 'deny']),
            on: { channel: CHANNEL, ts: '1.000001' },
          });
        }
      } else if (action === 'advance') {
        await h.clock.advanceAndSettle(pick([1, 1000, 2500, 30_000, 61_000, 700_000]));
      } else if (action === 'sleep') {
        h.clock.sleep(pick([61_000, 7_200_000]), chance(0.5) ? 'fire' : 'hold');
      } else if (action === 'store fails') {
        failures += 1;
        h.store.failNext('batch');
      } else if (action === 'open is slow' && releases.length < 2) {
        releases.push(h.driver.holdNextOpen());
      } else if (action === 'open arrives') {
        releases.shift()?.();
      } else if (action === 'open fails' && chance(0.5)) {
        h.driver.failNextOpen(new Error('the agent could not start'));
      } else if (action === 'end is slow') {
        h.driver.holdEnd = true;
      } else if (action === 'end arrives') {
        h.driver.holdEnd = false;
        for (const agent of h.driver.sessions) agent.releaseEnd();
      } else if (action === 'thread goes' && id !== undefined && chance(0.3)) {
        const thread = h.sessions.get(id)?.thread;
        if (thread !== undefined) h.chat.deleteMessage({ channel: thread.channel, ts: thread.threadTs });
      } else if (action === 'agent asks as the owner acts' && id !== undefined) {
        // The owner does something before the request of the agent has reached the session.
        const agent = h.driver.openSessions().find((open) => open.spec.sessionId === id);
        if (agent !== undefined) void agent.decide(permissionRequest({ id: `req-crossed-${step}` }));
        const crossing = pick(['message', 'message', 'message', 'stop', 'mode', 'resume']);
        if (crossing === 'message') {
          messages += 1;
          deliver(id, { type: 'message', message: { id: `m-${messages}`, text: `text of m-${messages}` } });
        } else if (crossing === 'stop') {
          deliver(id, { type: 'stop', reason: 'owner' });
        } else if (crossing === 'mode') {
          deliver(id, { type: 'set_mode', mode: 'auto', announce: false });
        } else {
          deliver(id, { type: 'resume' });
        }
      }
      await settle();
      check();
    }

    // Half of the sequences end in the middle of things; the others are left to come to rest first.
    if (seed % 2 === 0) {
      h.driver.holdEnd = false;
      for (const release of releases.splice(0)) release();
      for (const agent of h.driver.sessions) agent.releaseEnd();
      await h.clock.advanceAndSettle(LIMITS.idleCloseMs + LIMITS.openTimeoutMs + LIMITS.closeTimeoutMs);
      check();
      // Whoever still waits for a slot waits because every slot is in use.
      const waits = ids.filter((id) => h.sessions.get(id)?.phase === 'queued');
      assert.ok(
        waits.length === 0 || seen.busy() === maxRunningTurns,
        `a free slot is not handed out; ${at()}`,
      );

      for (const id of ids) h.sessions.deliver(id, { type: 'stop', reason: 'owner' });
      await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
      await h.quiet();
      // A write that failed is made again with the next input of its session, and a failure that
      // was asked for and has not happened yet takes one more.
      for (const id of ids) {
        for (let again = 0; again <= failures; again += 1) h.sessions.deliver(id, { type: 'fresh' });
      }
      for (const id of ids) {
        const inMemory = h.sessions.get(id);
        assert.equal(inMemory?.phase, 'dormant', `${id} has not come to rest; ${at()}`);
        // As a restart would read it: a field that is undefined is no field.
        const asStored: unknown = JSON.parse(JSON.stringify(inMemory));
        assert.deepEqual(h.store.getSession(id), asStored, `${id} is not stored as it is; ${at()}`);
      }
      assert.equal(seen.busy(), 0, at());
      assert.equal(h.awake.awake, false, at());
    }

    const down = h.sessions.shutdown(LIMITS.closeTimeoutMs);
    await h.clock.advanceAndSettle(LIMITS.closeTimeoutMs);
    const killed = await down;
    assert.ok(Number.isInteger(killed) && killed >= 0, at());
    if (seed % 2 === 0) assert.equal(killed, 0, at());
    // An agent that was still being opened arrives now, and is closed.
    h.driver.holdEnd = false;
    for (const release of releases.splice(0)) release();
    await settle();
    await settle();
    assert.equal(h.driver.openSessions().length, 0, `an agent runs after the shutdown; ${at()}`);
    assert.equal(h.clock.pending(), 0, `a timer is left behind; ${at()}`);
    assert.equal(h.awake.awake, false, at());
    const opens = h.driver.opened.length;
    assert.throws(() => h.begin('s-late'), Error, at());
    for (const id of ids) assert.equal(h.sessions.deliver(id, { type: 'resume' }), false, at());
    assert.equal(h.driver.opened.length, opens, at());

    // Every request of an agent was answered, and every message was applied once, in the order it was handed in.
    for (const agent of h.driver.sessions) {
      for (const asked of agent.decisions) {
        assert.ok(!asked.asked || asked.decision !== undefined, `a request was never answered; ${at()}`);
      }
    }
    for (const id of ids) {
      const applied = h.applied.flatMap((entry) =>
        entry.id === id && (entry.input.type === 'message' || entry.input.type === 'begin')
          ? [entry.input.message.id]
          : [],
      );
      assert.deepEqual(applied, handed.get(id), `${id}; ${at()}`);
    }
    assert.ok(seen.most <= maxRunningTurns, `${seen.most} agents were open or being opened; ${at()}`);
    h.assertClean();
  }

  it(`keeps its promises through ${SEQUENCES} random sequences of what an owner, the agents and the machine do`, async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let seed = 1; seed <= SEQUENCES; seed += 1) await play(seed);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });
});
