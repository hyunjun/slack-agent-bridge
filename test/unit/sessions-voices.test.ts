/**
 * The voices of the session runner (`src/core/sessions.ts`). On a machine of several chat
 * services a session speaks through the outbox, with the owner and by the renderer of the chat
 * service its thread belongs to. Every place where the runner speaks has a test here with two
 * voices, and what is the machine's (the store, the slots, the tokens of the day) is shown to
 * stay one. What the runner does with the one voice of a machine of one chat service is held by
 * `test/unit/sessions.test.ts`.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import type { OpenApproval } from '../../src/core/approvals.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions, UploadOptions } from '../../src/core/outbox.ts';
import type { ChatEffect, Outbound, PresentContext } from '../../src/core/present.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { approvalResolved, cardMessage, notices } from '../../src/core/render.ts';
import { createRenderer, type Renderer, rendererOr } from '../../src/core/renderer.ts';
import type {
  SessionContext,
  SessionEffect,
  SessionInput,
  SessionState,
  Stage,
} from '../../src/core/session.ts';
import type { SessionRules, Sessions, SessionsDeps, Voice, Voices } from '../../src/core/sessions.ts';
import { createSessions } from '../../src/core/sessions.ts';
import { startTurn } from '../../src/core/turn.ts';
import type {
  ApprovalRecord,
  Card,
  Fence,
  MessageRef,
  Outgoing,
  SessionPhase,
  SessionRecord,
} from '../../src/core/types.ts';
import type { PostTarget } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { FakeDriver } from '../fakes/fake-driver.ts';
import { FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

/** No test may hang: every wait in here is driven by the test. */
const SUITE = { timeout: 10_000 };

/** A conversation of the first chat service, and its owner there. */
const CHANNEL = 'C0000000002';
const OTHER_CHANNEL = 'D0000000001';
const FIRST_OWNER = 'U0000000001';

/** The one conversation of the second chat service, and the owner there. */
const MACHINE_CHANNEL = '100000000000000202';
const SECOND_OWNER = '100000000000000203';

const MACHINE = 'voices-machine';
const MODEL = 'test-model';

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

function untyped<T>(value: unknown): T {
  return value as T;
}

function card(text: string): Card {
  return { fallback: text, lines: [text] };
}

function cardOf(text: string): Outgoing {
  return { kind: 'card', card: card(text) };
}

function textOf(message: Outgoing): string {
  return message.kind === 'card' ? message.card.fallback : message.text;
}

/**
 * The renderer of the second voice: the builders of another chat profile than the first voice
 * writes with, and the two cards the runner builds itself marked as its own. The words of those
 * two are the same under every chat profile, and unmarked they would not tell which renderer
 * built them.
 */
const SECOND: Renderer = (() => {
  const real = createRenderer(discordProfile);
  return {
    ...real,
    notices: { ...real.notices, storeFailing: () => card('the store fails, says the second voice') },
    approvalResolved: (state, summary) => card(`${state}: ${summary}, says the second voice`),
  };
})();

// ----------------------------------------------------------------------------- an outbox that
// writes down what it is asked

type OutboxCall = { inBatch: boolean } & (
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
  | { op: 'endActivity'; key: string; card: Card }
);

/** A call in a few words: what was asked, where, and the text of what was to be sent. */
function brief(call: OutboxCall): string {
  switch (call.op) {
    case 'post':
      return `post ${call.to.channel} ${textOf(call.message)}`;
    case 'upload':
      return `upload ${call.to.channel} ${call.file.content}`;
    case 'update':
      return `update ${call.ref.channel} ${call.ref.ts} ${textOf(call.message)}`;
    case 'activity':
      return `activity ${call.to.channel} ${call.card.fallback}`;
    case 'endActivity':
      return `endActivity ${call.card.fallback}`;
  }
}

/**
 * The outbox of one voice. It sends nothing: it answers every call at once as an outbox whose
 * chat service took the message, and writes the call down, with whether a batch of the store
 * was open when it was made.
 */
class RecordingOutbox implements Outbox {
  readonly name: string;
  /** Every call, oldest first. */
  readonly calls: OutboxCall[] = [];
  /** While set, `idle()` does not resolve before it does. */
  idleGate: Promise<void> | undefined;
  /** When set, `idle()` rejects with it. */
  idleFailure: Error | undefined;

  readonly #journal: string[];
  readonly #inBatch: () => boolean;
  #posted = 0;

  /** @param journal Gets a line for every call of every outbox, in the order the calls are made. */
  constructor(name: string, journal: string[], inBatch: () => boolean) {
    this.name = name;
    this.#journal = journal;
    this.#inBatch = inBatch;
  }

  /** The calls so far, each in a few words. */
  said(): string[] {
    return this.calls.map(brief);
  }

  post(to: PostTarget, message: Outgoing, options: PostOptions = {}): Promise<Delivery> {
    this.#note({ op: 'post', to, message, options, inBatch: this.#inBatch() });
    this.#posted += 1;
    return Promise.resolve({
      ok: true,
      ref: { channel: to.channel, ts: `${this.name}-message-${this.#posted}` },
    });
  }

  upload(
    to: PostTarget,
    file: { name: string; content: string; title?: string },
    options: UploadOptions = {},
  ): Promise<Delivery> {
    this.#note({ op: 'upload', to, file, options, inBatch: this.#inBatch() });
    return Promise.resolve({ ok: true });
  }

  update(
    ref: MessageRef,
    message: Outgoing,
    thread?: PostTarget,
    options: UpdateOptions = {},
  ): Promise<boolean> {
    this.#note({ op: 'update', ref, message, thread, options, inBatch: this.#inBatch() });
    return Promise.resolve(true);
  }

  react(): void {}

  activity(key: string, to: PostTarget, shown: Card): Promise<MessageRef | undefined> {
    this.#note({ op: 'activity', key, to, card: shown, inBatch: this.#inBatch() });
    return Promise.resolve({ channel: to.channel, ts: `${this.name}-activity-of-${key}` });
  }

  endActivity(key: string, shown: Card): Promise<void> {
    this.#note({ op: 'endActivity', key, card: shown, inBatch: this.#inBatch() });
    return Promise.resolve();
  }

  recover(): void {}

  idle(): Promise<void> {
    this.#journal.push(`${this.name} idle`);
    if (this.idleFailure !== undefined) return Promise.reject(this.idleFailure);
    return this.idleGate ?? Promise.resolve();
  }

  drained(): Promise<void> {
    return Promise.resolve();
  }

  stop(): void {}

  #note(call: OutboxCall): void {
    this.calls.push(call);
    this.#journal.push(`${this.name} ${brief(call)}`);
  }
}

/** A store that knows whether one of its batches is open. */
class BatchingStore extends MemoryStore {
  /** How many batches are open, one inside the other. */
  depth = 0;

  override batch<T>(fn: () => T): T {
    this.depth += 1;
    try {
      return super.batch(fn);
    } finally {
      this.depth -= 1;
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

/** The state a scripted session starts in: at rest, whatever the record says. */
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

/** An input in a few words. */
function labelOf(input: SessionInput): string {
  switch (input.type) {
    case 'agent':
      return `agent:${input.event.type}`;
    case 'slot':
      return input.granted ? 'slot:granted' : `slot:${input.position}`;
    case 'message':
    case 'begin':
      return `${input.type}:${input.message.id}`;
    default:
      return input.type;
  }
}

const fx = {
  say(kind = 'busy', durable = false): SessionEffect {
    return { type: 'say', what: untyped({ kind }), durable, mention: false };
  },
  slotRequest: { type: 'slot_request' } as SessionEffect,
  slotRelease: { type: 'slot_release' } as SessionEffect,
  open: { type: 'agent_open' } as SessionEffect,
  close: { type: 'agent_close' } as SessionEffect,
  activity: { type: 'activity' } as SessionEffect,
  activityDone: { type: 'activity_done', ended: 'cancelled' } as SessionEffect,
  redraw: { type: 'redraw_control' } as SessionEffect,
};

/**
 * A session that asks for a slot with its first message, opens its agent at the grant, is at
 * work from then on, and gives the slot back when its agent has ended.
 */
function lifecycle(): Script {
  return {
    begin: (input) => ({ stage: 'queued', record: { waiting: [input.message] }, effects: [fx.slotRequest] }),
    slot: (input, state) => {
      if (!input.granted) return {};
      return state.stage === 'queued'
        ? { stage: 'opening', effects: [fx.open] }
        : { effects: [fx.slotRelease] };
    },
    opened: () => ({ stage: 'running', turn: true, record: { waiting: [] } }),
    open_failed: () => ({ stage: 'dormant', effects: [fx.slotRelease] }),
    stop: (_input, state) => (state.stage === 'running' ? { stage: 'closing', effects: [fx.close] } : {}),
    agent_ended: () => ({ stage: 'dormant', turn: false, effects: [fx.slotRelease] }),
  };
}

// ----------------------------------------------------------------------------- the harness

type LogEntry = { level: 'info' | 'warn' | 'error'; message: string; fields: Record<string, unknown> };

/**
 * One call of the presentation: for which session, what, and for whom and by which renderer it was
 * to be written.
 */
type Presented = { id: string; what: string; owner: string; renderer: Renderer | undefined };

type Spoken = Voice & { outbox: RecordingOutbox };

type HarnessOptions = {
  /**
   * How the runner is told to speak: with the voices of two chat services (the default), with
   * the one voice of a machine of one as its three members, or with the same one voice handed
   * in as the voices of a machine.
   */
  speaks?: 'two voices' | 'one voice, as its members' | 'one voice, as voices';
  limits?: Partial<SessionsDeps['limits']>;
  /** What a previous run left: called with the store before the runner is made. */
  left?: (store: BatchingStore) => void;
};

type Harness = {
  clock: ManualClock;
  store: BatchingStore;
  driver: FakeDriver;
  /** The voice of the first chat service: it names no renderer. */
  first: Spoken;
  /** The voice of the second chat service, whose one conversation is `MACHINE_CHANNEL`. */
  second: Spoken;
  /** The conversations the runner asked the voice of, oldest first. */
  asked: string[];
  presented: Presented[];
  /** The renderers the card of an interrupted activity was asked of, oldest first. */
  interrupted: (Renderer | undefined)[];
  logs: LogEntry[];
  /** What happened in which order: the inputs the rules saw, and the calls of both outboxes. */
  journal: string[];
  /** The tokens of the day each input was applied with, by the label of the input. */
  tokens: Map<string, number>;
  script: Script;
  sessions: Sessions;
  record(id: string, channel: string, overrides?: Partial<SessionRecord>): SessionRecord;
  begin(id: string, channel: string, overrides?: Partial<SessionRecord>): SessionRecord;
  message(id: string, messageId: string): boolean;
  quiet(): Promise<void>;
};

const inUse: Harness[] = [];

afterEach(() => {
  for (const h of inUse.splice(0)) h.driver.assertClean();
});

function harness(options: HarnessOptions = {}): Harness {
  const clock = new ManualClock();
  const store = new BatchingStore(clock);
  options.left?.(store);
  const journal: string[] = [];
  const inBatch = (): boolean => store.depth > 0;
  const first: Spoken = { outbox: new RecordingOutbox('first', journal, inBatch), ownerUserId: FIRST_OWNER };
  const second: Spoken = {
    outbox: new RecordingOutbox('second', journal, inBatch),
    ownerUserId: SECOND_OWNER,
    renderer: SECOND,
  };
  const asked: string[] = [];
  const voices: Voices = {
    at: (channel) => {
      asked.push(channel);
      return channel === MACHINE_CHANNEL ? second : first;
    },
    all: () => [first, second],
  };
  const driver = new FakeDriver();
  // An agent that does nothing by itself.
  driver.script((session) => session.untilEnded());
  const logs: LogEntry[] = [];
  const logger = Object.fromEntries(
    (['info', 'warn', 'error'] as const).map((level) => [
      level,
      (message: string, fields: Record<string, unknown> = {}) => logs.push({ level, message, fields }),
    ]),
  ) as unknown as SessionsDeps['logger'];

  const h: Harness = {
    clock,
    store,
    driver,
    first,
    second,
    asked,
    presented: [],
    interrupted: [],
    logs,
    journal,
    tokens: new Map(),
    script: {},
    sessions: untyped(undefined),
    record: (id, channel, overrides = {}) => ({
      id,
      thread: { channel, threadTs: `thread-of-${id}` },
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
    }),
    begin: (id, channel, overrides) => {
      const record = h.record(id, channel, overrides);
      h.sessions.begin(record, { id: `${id}-m1`, text: `first message of ${id}` });
      return record;
    },
    message: (id, messageId) =>
      h.sessions.deliver(id, { type: 'message', message: { id: messageId, text: `text of ${messageId}` } }),
    quiet: () => h.sessions.settled(),
  };

  const noted = (id: string, what: string, ctx: PresentContext): void => {
    h.presented.push({ id, what, owner: ctx.ownerUserId, renderer: ctx.renderer });
  };

  /**
   * How the tests' presentation shows an effect: one small card for each, which names whom it is
   * written for.
   */
  const shown = (effect: ChatEffect, state: SessionState, ctx: PresentContext): Outbound[] => {
    noted(state.record.id, effect.type, ctx);
    const whom = ctx.ownerUserId;
    switch (effect.type) {
      case 'say': {
        const { kind } = effect.what as { kind: string };
        if (kind === 'file') {
          const file = { name: 'answer.md', content: `a file for ${whom}` };
          return [{ op: 'upload', file, durable: effect.durable, fallback: [] }];
        }
        const post: Outbound = {
          op: 'post',
          message: cardOf(`say ${kind} to ${whom}`),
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
        return [{ op: 'update', ref, message: cardOf(`control for ${whom}`), durable: true }];
      }
      case 'approval_outcome':
        return effect.refs.map((ref) => ({
          op: 'update',
          ref,
          message: cardOf(`approval ${effect.state} for ${whom}`),
          durable: true,
        }));
      case 'activity':
        return [{ op: 'activity', card: card(`activity for ${whom}`) }];
      case 'activity_done':
        return [{ op: 'activity_done', card: card(`activity done for ${whom}`) }];
    }
  };

  const rules: SessionRules = {
    initialState: stateOf,
    reduce: (state, input, ctx) => {
      const label = `${state.record.id} ${labelOf(input)}`;
      journal.push(label);
      h.tokens.set(label, ctx.tokensToday);
      const handler = h.script[input.type] as Handler<SessionInput['type']> | undefined;
      const step = handler?.(input, state, ctx) ?? {};
      return { state: nextState(state, step, ctx.now), effects: step.effects ?? [] };
    },
    present: shown,
    restartNotice: (state, ctx, what) => {
      noted(state.record.id, 'restart', ctx);
      const text = `restart cut=${what.cut} for ${ctx.ownerUserId}`;
      return [{ op: 'post', message: cardOf(text), alternatives: [], durable: false }];
    },
    interruptedActivity: (_finished, renderer) => {
      h.interrupted.push(renderer);
      return card(renderer === SECOND ? 'interrupted, says the second voice' : 'interrupted, says another');
    },
  };

  const speaks = options.speaks ?? 'two voices';
  const one: Voices = { at: () => first, all: () => [first] };
  const shared = {
    drivers: { claude: driver },
    store,
    clock,
    ids: new CounterIds(),
    logger,
    processes: new FakeProcesses(),
    machine: MACHINE,
    home: '/work/home',
    limits: { ...LIMITS, ...options.limits },
    autoAvailable: true,
    launch: (launched: SessionRecord) => ({
      fence: { ...FENCE, cwd: launched.cwd },
      model: MODEL,
      instructions: 'answer briefly',
      env: { HOME: '/work/home' },
    }),
    judge: (): ReturnType<SessionsDeps['judge']> => ({ verdict: 'ask', rule: 'edit' }),
    digest: (text: string) => `digest(${text})`,
    rules,
  };
  inUse.push(h);
  h.sessions =
    speaks === 'one voice, as its members'
      ? createSessions({ ...shared, outbox: first.outbox, ownerUserId: first.ownerUserId })
      : createSessions({ ...shared, voices: speaks === 'two voices' ? voices : one });
  return h;
}

function approvalRecord(id: string, sessionId: string, message?: MessageRef): ApprovalRecord {
  return {
    id,
    sessionId,
    requestId: `request-of-${id}`,
    subjectHash: `hash-of-${id}`,
    summary: `Write the notes of ${id}`,
    offers: ['approve', 'deny'],
    state: 'pending',
    createdAt: CLOCK_EPOCH_MS,
    ...(message === undefined ? {} : { message }),
  };
}

/** The record of a session as a run that went away left it. */
function leftRecord(id: string, channel: string, fields: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    thread: { channel, threadTs: `thread-of-${id}` },
    agent: 'claude',
    cwd: FENCE.cwd,
    mode: 'ask',
    phase: 'dormant',
    title: `task of ${id}`,
    waiting: [],
    createdAt: CLOCK_EPOCH_MS,
    activeAt: CLOCK_EPOCH_MS,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...fields,
  };
}

// ----------------------------------------------------------------------------- what a session says

describe('sessions: the voice of a session', SUITE, () => {
  it('presents what a session says for the owner and by the renderer of the chat service its thread belongs to', async () => {
    const h = harness();
    h.script = { begin: () => ({ stage: 'idle', effects: [fx.say('busy')] }) };
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    h.begin('s-3', OTHER_CHANNEL);
    await h.quiet();

    assert.deepEqual(h.presented, [
      { id: 's-1', what: 'say', owner: FIRST_OWNER, renderer: undefined },
      { id: 's-2', what: 'say', owner: SECOND_OWNER, renderer: SECOND },
      { id: 's-3', what: 'say', owner: FIRST_OWNER, renderer: undefined },
    ]);
    assert.deepEqual(h.first.outbox.said(), [
      `post ${CHANNEL} say busy to ${FIRST_OWNER}`,
      `post ${OTHER_CHANNEL} say busy to ${FIRST_OWNER}`,
    ]);
    assert.deepEqual(h.second.outbox.said(), [`post ${MACHINE_CHANNEL} say busy to ${SECOND_OWNER}`]);
  });

  it('hands a message, a file, a replacement, an activity message and its last state to the outbox of that chat service, in the thread of the session', async () => {
    const h = harness();
    h.script = {
      begin: () => ({
        stage: 'idle',
        record: { controlTs: 'control-1' },
        effects: [fx.say('busy', true), fx.say('file'), fx.redraw, fx.activity, fx.activityDone],
      }),
    };
    const mine = h.begin('s-1', CHANNEL);
    const theirs = h.begin('s-2', MACHINE_CHANNEL);
    await h.quiet();

    for (const [voice, record] of [
      [h.first, mine],
      [h.second, theirs],
    ] as const) {
      const whom = voice.ownerUserId;
      const here = record.thread.channel;
      assert.deepEqual(voice.outbox.said(), [
        `post ${here} say busy to ${whom}`,
        `upload ${here} a file for ${whom}`,
        `update ${here} control-1 control for ${whom}`,
        `activity ${here} activity for ${whom}`,
        `endActivity activity done for ${whom}`,
      ]);
      // Each in the thread of its session, under the id of its session, as its presentation asked for it.
      const to = { channel: here, threadTs: record.thread.threadTs };
      const [posted, uploaded, updated, shown, ended] = voice.outbox.calls;
      assert.ok(posted?.op === 'post' && uploaded?.op === 'upload' && updated?.op === 'update');
      assert.ok(shown?.op === 'activity' && ended?.op === 'endActivity');
      assert.deepEqual([posted.to, uploaded.to, updated.thread, shown.to], [to, to, to, to]);
      assert.deepEqual(posted.options, { durable: true, alternatives: [], sessionId: record.id });
      assert.deepEqual(uploaded.options, { durable: false, fallback: [], sessionId: record.id });
      assert.deepEqual(updated.options, { durable: true });
      assert.deepEqual([shown.key, ended.key], [record.id, record.id]);
      assert.ok(
        voice.outbox.calls.every((call) => call.inBatch),
        'everything an input says is handed over inside the write of that input',
      );
    }
  });

  it('brings the place of a message back to the session that posted it, from the outbox of its chat service', async () => {
    const h = harness();
    h.script = {
      begin: () => ({
        stage: 'idle',
        effects: [
          { type: 'say', what: untyped({ kind: 'control' }), durable: true, mention: false, slot: 'control' },
        ],
      }),
      posted: (input) => (input.slot === 'control' ? { record: { controlTs: input.ref.ts } } : {}),
    };
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    await h.quiet();
    assert.equal(h.store.getSession('s-1')?.controlTs, 'first-message-1');
    assert.equal(h.store.getSession('s-2')?.controlTs, 'second-message-1');
  });

  it('asks which voice a session has once, when the session comes into memory, and keeps it for as long as the session is there', async () => {
    const h = harness();
    h.script = {
      begin: () => ({ stage: 'idle', effects: [fx.say('busy')] }),
      message: () => ({ effects: [fx.say('again'), fx.activity] }),
      stop: () => ({ stage: 'dormant', effects: [fx.say('stopped')] }),
    };
    h.begin('s-2', MACHINE_CHANNEL);
    assert.deepEqual(h.asked, [MACHINE_CHANNEL]);
    for (const id of ['m-2', 'm-3', 'm-4']) assert.equal(h.message('s-2', id), true);
    await h.quiet();
    assert.deepEqual(h.asked, [MACHINE_CHANNEL], 'nothing a session says asks again');
    assert.equal(h.first.outbox.calls.length, 0);
    assert.equal(h.second.outbox.calls.length, 7);

    // At rest and written, the session leaves memory. Its next input reads it again, with its voice.
    assert.equal(h.sessions.deliver('s-2', { type: 'stop', reason: 'owner' }), true);
    await h.quiet();
    assert.equal(h.message('s-2', 'm-5'), true);
    await h.quiet();
    assert.deepEqual(h.asked, [MACHINE_CHANNEL, MACHINE_CHANNEL]);
    assert.equal(h.first.outbox.calls.length, 0, 'and it is the voice of its thread again');
    assert.equal(h.second.outbox.said().at(-1), `activity ${MACHINE_CHANNEL} activity for ${SECOND_OWNER}`);
  });
});

// ----------------------------------------------------------------------------- what the runner says itself

describe('sessions: what the runner says itself, with two voices', SUITE, () => {
  /** A session of each chat service whose every message changes its record, so that it is written. */
  const twoWriting = async (): Promise<Harness> => {
    const h = harness();
    h.script = {
      begin: () => ({ stage: 'idle' }),
      message: (input) => ({ record: { title: `the title after ${input.message.id}` } }),
    };
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    await h.quiet();
    return h;
  };

  it('says that the store fails in the thread of the session that met it, by the renderer and through the outbox of its chat service', async () => {
    const h = await twoWriting();
    h.store.failNext('batch');
    assert.equal(h.message('s-2', 'm-2'), true);
    await h.quiet();
    assert.deepEqual(h.second.outbox.said(), [
      `post ${MACHINE_CHANNEL} the store fails, says the second voice`,
    ]);
    assert.deepEqual(h.first.outbox.said(), []);
    const [told] = h.second.outbox.calls;
    assert.ok(told?.op === 'post');
    assert.deepEqual(told.to, { channel: MACHINE_CHANNEL, threadTs: 'thread-of-s-2' });
    assert.deepEqual(told.message, cardMessage(SECOND.notices.storeFailing()));
    assert.equal(told.options.durable, false);
  });

  it('says it by the renderer of Slack’s chat profile for a voice that names no renderer', async () => {
    const h = await twoWriting();
    h.store.failNext('batch');
    assert.equal(h.message('s-1', 'm-2'), true);
    await h.quiet();
    assert.deepEqual(h.second.outbox.said(), []);
    const [told] = h.first.outbox.calls;
    assert.ok(told?.op === 'post' && h.first.outbox.calls.length === 1);
    assert.deepEqual(told.to, { channel: CHANNEL, threadTs: 'thread-of-s-1' });
    assert.deepEqual(told.message, cardMessage(notices.storeFailing()));
  });

  it('says it once for an outage of the machine, whichever chat service the sessions that meet it belong to', async () => {
    const h = await twoWriting();
    h.store.failNext('batch');
    h.message('s-2', 'm-2');
    h.store.failNext('batch');
    h.message('s-1', 'm-3');
    h.store.failNext('batch');
    h.message('s-2', 'm-4');
    await h.quiet();
    assert.equal(h.second.outbox.calls.length, 1, 'the session that met the outage first was told');
    assert.equal(h.first.outbox.calls.length, 0, 'the outage is one, and it was said');

    // A write works again, and the next outage is said where it is met: by the other voice.
    h.message('s-2', 'm-5');
    h.store.failNext('batch');
    h.message('s-1', 'm-6');
    await h.quiet();
    assert.equal(h.second.outbox.calls.length, 1);
    assert.deepEqual(
      h.first.outbox.calls.map((call) => (call.op === 'post' ? call.message : call.op)),
      [cardMessage(notices.storeFailing())],
    );
  });

  /**
   * What a run that went away left: a session at work in each chat service, with its activity
   * message open and an approval nobody decided.
   */
  const leftAtWork = (store: BatchingStore): void => {
    for (const [id, channel] of [
      ['s-1', CHANNEL],
      ['s-2', MACHINE_CHANNEL],
    ] as const) {
      store.putSession(
        leftRecord(id, channel, { phase: 'running', turnOpen: true, activityTs: `activity-of-${id}` }),
      );
      store.putApproval(approvalRecord(`ap-of-${id}`, id, { channel, ts: `card-of-${id}` }));
    }
  };

  it('settles a session a previous run left at work with the voice of its thread: the notice, the card of its open activity message, and the line on the card of its cancelled approval', async () => {
    const h = harness({ left: leftAtWork });
    await h.sessions.recover();
    await h.quiet();

    assert.deepEqual(h.presented, [
      { id: 's-1', what: 'restart', owner: FIRST_OWNER, renderer: undefined },
      { id: 's-2', what: 'restart', owner: SECOND_OWNER, renderer: SECOND },
    ]);
    assert.deepEqual(h.interrupted, [rendererOr(undefined), SECOND]);
    assert.deepEqual(h.first.outbox.said(), [
      `post ${CHANNEL} restart cut=true for ${FIRST_OWNER}`,
      `update ${CHANNEL} activity-of-s-1 interrupted, says another`,
      `update ${CHANNEL} card-of-s-1 ${approvalResolved('cancelled', 'Write the notes of ap-of-s-1').fallback}`,
    ]);
    assert.deepEqual(h.second.outbox.said(), [
      `post ${MACHINE_CHANNEL} restart cut=true for ${SECOND_OWNER}`,
      `update ${MACHINE_CHANNEL} activity-of-s-2 interrupted, says the second voice`,
      `update ${MACHINE_CHANNEL} card-of-s-2 cancelled: Write the notes of ap-of-s-2, says the second voice`,
    ]);
    for (const [voice, id] of [
      [h.first, 's-1'],
      [h.second, 's-2'],
    ] as const) {
      const thread = h.store.getSession(id)?.thread;
      const to = { channel: thread?.channel, threadTs: thread?.threadTs };
      const [notice, activity, line] = voice.outbox.calls;
      assert.ok(notice?.op === 'post' && activity?.op === 'update' && line?.op === 'update');
      assert.deepEqual([notice.to, activity.thread, line.thread], [to, to, to]);
      assert.deepEqual(
        [notice.options.durable, activity.options, line.options],
        [true, { durable: true }, { durable: true }],
      );
      assert.ok(
        voice.outbox.calls.every((call) => call.inBatch),
        'all of it is handed over inside the write that settles the session',
      );
      assert.equal(h.store.getSession(id)?.phase, 'dormant');
      assert.equal(h.store.getApproval(`ap-of-${id}`)?.state, 'cancelled');
    }
    // The line on the card of the first voice is written by the renderer of Slack's chat profile.
    const line = h.first.outbox.calls[2];
    assert.ok(line?.op === 'update');
    assert.deepEqual(
      line.message,
      cardMessage(approvalResolved('cancelled', 'Write the notes of ap-of-s-1')),
    );
  });

  it('replaces the card of a cancelled approval whose session is at rest, or gone, through the voice of the conversation the card stands in', async () => {
    const h = harness({
      left: (store) => {
        store.putSession(leftRecord('s-1', CHANNEL));
        store.putSession(leftRecord('s-2', MACHINE_CHANNEL));
        store.putApproval(approvalRecord('ap-1', 's-1', { channel: CHANNEL, ts: 'card-1' }));
        store.putApproval(approvalRecord('ap-2', 's-2', { channel: MACHINE_CHANNEL, ts: 'card-2' }));
        store.putApproval(approvalRecord('ap-3', 's-gone', { channel: OTHER_CHANNEL, ts: 'card-3' }));
        store.putApproval(approvalRecord('ap-4', 's-gone', { channel: MACHINE_CHANNEL, ts: 'card-4' }));
        store.putApproval(approvalRecord('ap-5', 's-2'));
        // A card that does not stand in the conversation of its session is replaced where it stands.
        store.putApproval(approvalRecord('ap-6', 's-1', { channel: MACHINE_CHANNEL, ts: 'card-6' }));
      },
    });
    const before = h.store.writes.length;
    await h.sessions.recover();
    await h.quiet();

    const line = (id: string): string => approvalResolved('cancelled', `Write the notes of ${id}`).fallback;
    assert.deepEqual(h.first.outbox.said(), [
      `update ${CHANNEL} card-1 ${line('ap-1')}`,
      `update ${OTHER_CHANNEL} card-3 ${line('ap-3')}`,
    ]);
    assert.deepEqual(h.second.outbox.said(), [
      `update ${MACHINE_CHANNEL} card-2 cancelled: Write the notes of ap-2, says the second voice`,
      `update ${MACHINE_CHANNEL} card-4 cancelled: Write the notes of ap-4, says the second voice`,
      `update ${MACHINE_CHANNEL} card-6 cancelled: Write the notes of ap-6, says the second voice`,
    ]);
    const threads = [...h.first.outbox.calls, ...h.second.outbox.calls].map((call) =>
      call.op === 'update' ? [call.ref.ts, call.thread, call.options, call.inBatch] : call.op,
    );
    assert.deepEqual(threads, [
      ['card-1', { channel: CHANNEL, threadTs: 'thread-of-s-1' }, { durable: true }, true],
      ['card-3', undefined, { durable: true }, true],
      ['card-2', { channel: MACHINE_CHANNEL, threadTs: 'thread-of-s-2' }, { durable: true }, true],
      ['card-4', undefined, { durable: true }, true],
      ['card-6', { channel: CHANNEL, threadTs: 'thread-of-s-1' }, { durable: true }, true],
    ]);
    // One write cancels them all, whichever voice replaces the card of each.
    assert.deepEqual(
      h.store.writes
        .slice(before)
        .map((write) => write.changes.map((change) => `${change.op} ${change.key}`)),
      [['setValue boot'], ['ap-1', 'ap-2', 'ap-3', 'ap-4', 'ap-5', 'ap-6'].map((id) => `putApproval ${id}`)],
    );
    assert.deepEqual(h.asked, [CHANNEL, MACHINE_CHANNEL, OTHER_CHANNEL, MACHINE_CHANNEL, MACHINE_CHANNEL]);
  });
});

// ----------------------------------------------------------------------------- quiet

describe('sessions: settled, with two voices', SUITE, () => {
  /** Whether a promise has settled by now; what is already queued runs first. */
  const doneBy = async (promise: Promise<void>): Promise<boolean> => {
    let done = false;
    void promise.then(() => {
      done = true;
    });
    await settle();
    return done;
  };

  it('waits for the outbox of every voice', async () => {
    for (const held of ['first', 'second'] as const) {
      const h = harness();
      const gate = Promise.withResolvers<void>();
      h[held].outbox.idleGate = gate.promise;
      const quiet = h.sessions.settled();
      assert.equal(await doneBy(quiet), false, `the outbox of the ${held} voice is not idle`);
      gate.resolve();
      assert.equal(await doneBy(quiet), true);
      assert.deepEqual(
        h.journal,
        ['first idle', 'second idle'],
        'each was asked once, in the order of the voices',
      );
    }
  });

  it('asks the outbox of every voice also when one of them fails, and says so in the log', async () => {
    const h = harness();
    h.first.outbox.idleFailure = new TypeError('the outbox cannot tell');
    await h.sessions.settled();
    assert.deepEqual(h.journal, ['first idle', 'second idle']);
    assert.deepEqual(h.logs, [
      { level: 'error', message: 'the outbox failed', fields: { op: 'idle', error: 'TypeError' } },
    ]);
  });
});

// ----------------------------------------------------------------------------- what stays one

describe('sessions: what is the machine’s, with two voices', SUITE, () => {
  it('hands out the slots of the machine to the sessions of both chat services together', async () => {
    const h = harness({ limits: { maxRunningTurns: 1 } });
    h.script = lifecycle();
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    await h.quiet();
    const inputs = (id: string): string[] =>
      h.journal.filter((line) => line.startsWith(`${id} `)).map((line) => line.slice(id.length + 1));
    assert.deepEqual(inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'opened']);
    assert.deepEqual(
      inputs('s-2'),
      ['begin:s-2-m1', 'slot:1'],
      'the one slot is taken by a session of the other chat service',
    );

    assert.equal(h.sessions.deliver('s-1', { type: 'stop', reason: 'owner' }), true);
    await h.quiet();
    assert.deepEqual(inputs('s-1'), ['begin:s-1-m1', 'slot:granted', 'opened', 'stop', 'agent_ended']);
    assert.deepEqual(inputs('s-2'), ['begin:s-2-m1', 'slot:1', 'slot:granted', 'opened']);
    assert.deepEqual(
      h.driver.opened.map((spec) => spec.sessionId),
      ['s-1', 's-2'],
    );
  });

  it('counts the tokens of the day for the machine: what a session of one chat service used is what a session of the other is told', async () => {
    const h = harness();
    h.script = {
      begin: () => ({ stage: 'idle' }),
      message: (input) => (input.message.id === 'm-2' ? { effects: [{ type: 'usage', tokens: 500 }] } : {}),
    };
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    h.message('s-2', 'm-2');
    h.message('s-1', 'm-3');
    await h.quiet();
    assert.equal(h.tokens.get('s-2 message:m-2'), 0);
    assert.equal(h.tokens.get('s-1 message:m-3'), 500);
  });

  it('lists, finds and stops the sessions of both chat services as one runner', async () => {
    const h = harness();
    h.script = {
      begin: () => ({ stage: 'idle', effects: [fx.say('busy')] }),
      stop: () => ({ stage: 'dormant' }),
    };
    const mine = h.begin('s-1', CHANNEL);
    const theirs = h.begin('s-2', MACHINE_CHANNEL);
    await h.quiet();
    assert.deepEqual(
      h.sessions
        .list()
        .map((record) => record.id)
        .sort(),
      ['s-1', 's-2'],
    );
    assert.equal(h.sessions.find(mine.thread)?.id, 's-1');
    assert.equal(h.sessions.find(theirs.thread)?.id, 's-2');
    assert.equal(await h.sessions.shutdown(1000), 0);
    assert.deepEqual(
      h.journal.filter((line) => line.endsWith(' stop')),
      ['s-1 stop', 's-2 stop'],
    );
  });
});

// ----------------------------------------------------------------------------- one voice

describe('sessions: the one voice of a machine of one chat service', SUITE, () => {
  /**
   * Two sessions that say something of every kind, a write that fails, and a record a run before
   * left at work.
   */
  const played = async (speaks: HarnessOptions['speaks']): Promise<Harness> => {
    const h = harness({
      speaks,
      left: (store) => {
        store.putSession(
          leftRecord('s-left', MACHINE_CHANNEL, {
            phase: 'running',
            turnOpen: true,
            activityTs: 'activity-left',
          }),
        );
        store.putApproval(approvalRecord('ap-left', 's-left', { channel: MACHINE_CHANNEL, ts: 'card-left' }));
        store.putApproval(approvalRecord('ap-gone', 's-gone', { channel: MACHINE_CHANNEL, ts: 'card-gone' }));
      },
    });
    h.script = {
      begin: () => ({
        stage: 'idle',
        record: { controlTs: 'control-1' },
        effects: [fx.say('busy', true), fx.say('file'), fx.redraw, fx.activity, fx.activityDone],
      }),
      message: (input) => ({ record: { title: `the title after ${input.message.id}` } }),
    };
    await h.sessions.recover();
    h.begin('s-1', CHANNEL);
    h.begin('s-2', MACHINE_CHANNEL);
    h.store.failNext('batch');
    h.message('s-2', 'm-2');
    await h.quiet();
    return h;
  };

  it('speaks in every place with the outbox, the owner and the renderer it was handed, whatever the conversation', async () => {
    const h = await played('one voice, as its members');
    assert.deepEqual(h.asked, [], 'nobody is asked whose a place is');
    assert.deepEqual(h.second.outbox.calls, []);
    assert.equal(h.first.outbox.calls.length, 15);
    assert.deepEqual(
      [...new Set(h.presented.map((each) => each.owner))],
      [FIRST_OWNER],
      'the one owner is the owner in every thread',
    );
    assert.deepEqual([...new Set(h.presented.map((each) => each.renderer))], [undefined]);
    assert.deepEqual(h.interrupted, [rendererOr(undefined)]);
    assert.deepEqual(h.first.outbox.said().slice(0, 4), [
      `post ${MACHINE_CHANNEL} restart cut=true for ${FIRST_OWNER}`,
      `update ${MACHINE_CHANNEL} activity-left interrupted, says another`,
      `update ${MACHINE_CHANNEL} card-left ${approvalResolved('cancelled', 'Write the notes of ap-left').fallback}`,
      `update ${MACHINE_CHANNEL} card-gone ${approvalResolved('cancelled', 'Write the notes of ap-gone').fallback}`,
    ]);
    assert.equal(h.first.outbox.said().at(-1), `post ${MACHINE_CHANNEL} ${notices.storeFailing().fallback}`);
  });

  it('does the same whether it is handed that voice as its three members or as the voices of a machine', async () => {
    const members = await played('one voice, as its members');
    const voices = await played('one voice, as voices');
    assert.deepEqual(voices.journal, members.journal);
    assert.deepEqual(voices.first.outbox.calls, members.first.outbox.calls);
    assert.deepEqual(voices.presented, members.presented);
    assert.deepEqual(voices.store.writes, members.store.writes);
    assert.deepEqual(voices.logs, members.logs);
    assert.equal(members.first.outbox.calls.length, 15, 'the two runs said something to compare');
  });
});
