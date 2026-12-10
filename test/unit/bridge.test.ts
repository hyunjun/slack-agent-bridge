import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { APPROVAL_CHOICES, checkClick } from '../../src/core/approvals.ts';
import type { DenyReason } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import type { Bridge, BridgeDeps, Projects } from '../../src/core/bridge.ts';
import { createBridge, LATE_MS, OWNER_DM_KEY, RECEIPT_EMOJI, TITLE_KEPT } from '../../src/core/bridge.ts';
import { outgoingProblem } from '../../src/core/cards.ts';
import { AVAILABLE_COMMANDS, parseCommand } from '../../src/core/directives.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions } from '../../src/core/outbox.ts';
import {
  ACTIONS,
  approvalResolved,
  cardMessage,
  helpText,
  notices,
  noUsableProjectText,
  projectChoiceCard,
  projectChoiceEnded,
  projectsText,
  statusText,
  versionText,
  withMention,
} from '../../src/core/render.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  AgentKind,
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  Card,
  ChoiceRecord,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  SessionPhase,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { Clock, Logger, PendingPost, PostTarget, Store } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

const TEAM = 'T0000000003';
const OTHER_TEAM = 'T0000000009';
const OWNER = 'U0000000001';
/** The user of this machine's bot. */
const SELF = 'U0000000002';
/** The user of another machine's bot. */
const OTHER_BOT = 'U0000000004';
const STRANGER = 'U0000000008';
const APP = 'A0000000005';
const OTHER_APP = 'A0000000099';
const SELF_BOT_ID = 'B0000000006';
const OTHER_BOT_ID = 'B0000000007';
const DM = 'D0000000004';
const CHANNEL = 'C0000000002';
const MACHINE = 'testbox';
const HOME = '/home/you';
const VERSION = '1.2.3';
const NOW = CLOCK_EPOCH_MS;

/**
 * Line ends that an editor shows as nothing or as a break: the Unicode line and paragraph
 * separators and the next-line control character, by their numbers.
 */
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const NEXT_LINE = String.fromCharCode(0x85);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

/** What a title on one line does not hold: a control character or a separator of lines. */
const SECOND_LINE = new RegExp(`[\\p{Cc}${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`, 'u');

/** No test here waits for anything but the event loop, so one that takes this long hangs. */
const QUICK = { timeout: 20_000 };

/** The chat timestamp of a message that was sent `agoMs` before the clock's start. */
function sentAgo(agoMs: number): string {
  return ((NOW - agoMs) / 1000).toFixed(6);
}

/** The first message of a thread that holds a session. */
const ROOT_TS = sentAgo(20_000);
/** The first message of a thread that holds none. */
const EMPTY_ROOT_TS = sentAgo(15_000);
/** The first message of the thread of a session whose project the machine no longer has. */
const STRANDED_ROOT_TS = sentAgo(25_000);
/** A message of the bridge that carries buttons. */
const CARD_TS = sentAgo(5_000);
/** The message under test. */
const TS = sentAgo(1_000);
/** When the click under test happened, as the chat service stamps it. */
const CLICK_TS = sentAgo(500);

const DM_THREAD: ThreadRef = { channel: DM, threadTs: ROOT_TS };
const CHANNEL_THREAD: ThreadRef = { channel: CHANNEL, threadTs: ROOT_TS };
const STRANDED_THREAD: ThreadRef = { channel: DM, threadTs: STRANDED_ROOT_TS };
/** The direct message under test, and the thread it starts when it stands at top level. */
const DM_MESSAGE: MessageRef = { channel: DM, ts: TS };
const DM_TOP: ThreadRef = { channel: DM, threadTs: TS };
const CHANNEL_TOP: ThreadRef = { channel: CHANNEL, threadTs: TS };

const ME = `<@${SELF}>`;
const THEM = `<@${OTHER_BOT}>`;

const DIRECTORIES: Readonly<Record<string, string>> = { scratch: '/w/scratch', bookmarks: '/w/bookmarks' };
const ALIASES = Object.keys(DIRECTORIES);

/** The projects of a machine that has one: a task that names no project runs there, and nobody is asked. */
const ALONE: readonly string[] = ['scratch'];

/** How long a task waits for its project on the test machine: the lifetime of an approval. */
const TTL = 7_200_000;

/**
 * What the first message of a task chose besides its prompt, in the form the bridge hands it over
 * in: the agent, the project and the mode of the record.
 */
const chose = (agent: AgentKind, project: string, mode: Mode): string =>
  JSON.stringify([agent, project, mode]);

/** What a first message chose that names no agent, no project and no mode, on the test machine. */
const DEFAULTS = chose('claude', 'scratch', 'ask');

// ----------------------------------------------------------------------------- what the bridge did

/**
 * One thing the bridge did to what it was given, in the order it happened. `read` is a question
 * that changes nothing; everything else is something a test has to account for.
 */
type Entry =
  | { op: 'read'; what: string }
  /** A call the bridge has no business making. */
  | { op: 'other'; what: string }
  | { op: 'claim'; key: string; at: number; first: boolean }
  | { op: 'setValue'; key: string; value: string }
  /** The record of a task that waits for its project was written, or written again. */
  | { op: 'putChoice'; record: ChoiceRecord }
  | { op: 'removeChoice'; id: string }
  | { op: 'begin'; record: SessionRecord; message: OwnerMessage }
  | { op: 'deliver'; sessionId: string; input: OwnerInput; taken: boolean }
  | { op: 'post'; to: PostTarget; message: Outgoing; options: PostOptions | undefined }
  | {
      op: 'update';
      ref: MessageRef;
      message: Outgoing;
      thread: PostTarget | undefined;
      options: UpdateOptions | undefined;
    }
  | { op: 'react'; ref: MessageRef; emoji: string };

/**
 * The store of a test with every call written into the journal. A read is a `read`, and so is
 * the opening of a batch, which changes nothing by itself: what was written together is in the
 * `writes` of the store. Whatever the bridge is not meant to touch is an `other`.
 */
function journaled(store: MemoryStore, journal: Entry[]): Store {
  const other = (what: string): void => {
    journal.push({ op: 'other', what: `store.${what}` });
  };
  const read = (what: string): void => {
    journal.push({ op: 'read', what: `store.${what}` });
  };
  return {
    batch<T>(fn: () => T): T {
      read('batch');
      return store.batch(fn);
    },
    getChoice(id: string): ChoiceRecord | undefined {
      read('getChoice');
      return store.getChoice(id);
    },
    findChoiceByThread(thread: ThreadRef): ChoiceRecord | undefined {
      read('findChoiceByThread');
      return store.findChoiceByThread(thread);
    },
    listChoices(): ChoiceRecord[] {
      read('listChoices');
      return store.listChoices();
    },
    putChoice(record: ChoiceRecord): void {
      store.putChoice(record);
      journal.push({ op: 'putChoice', record: structuredClone(record) });
    },
    removeChoice(id: string): void {
      store.removeChoice(id);
      journal.push({ op: 'removeChoice', id });
    },
    claim(key: string, at: number): boolean {
      const first = store.claim(key, at);
      journal.push({ op: 'claim', key, at, first });
      return first;
    },
    getValue(key: string): string | undefined {
      journal.push({ op: 'read', what: `store.getValue ${key}` });
      return store.getValue(key);
    },
    setValue(key: string, value: string): void {
      store.setValue(key, value);
      journal.push({ op: 'setValue', key, value });
    },
    getSession(id: string): SessionRecord | undefined {
      other('getSession');
      return store.getSession(id);
    },
    findSessionByThread(thread: ThreadRef): SessionRecord | undefined {
      other('findSessionByThread');
      return store.findSessionByThread(thread);
    },
    listSessions(): SessionRecord[] {
      other('listSessions');
      return store.listSessions();
    },
    putSession(record: SessionRecord): void {
      other('putSession');
      store.putSession(record);
    },
    removeSession(id: string): void {
      other('removeSession');
      store.removeSession(id);
    },
    getApproval(id: string): ApprovalRecord | undefined {
      other('getApproval');
      return store.getApproval(id);
    },
    listApprovals(): ApprovalRecord[] {
      other('listApprovals');
      return store.listApprovals();
    },
    putApproval(record: ApprovalRecord): void {
      other('putApproval');
      store.putApproval(record);
    },
    removeApproval(id: string): void {
      other('removeApproval');
      store.removeApproval(id);
    },
    listPendingPosts(): PendingPost[] {
      other('listPendingPosts');
      return store.listPendingPosts();
    },
    putPendingPost(post: PendingPost): void {
      other('putPendingPost');
      store.putPendingPost(post);
    },
    removePendingPost(id: string): void {
      other('removePendingPost');
      store.removePendingPost(id);
    },
  };
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/**
 * A session runner that records what it is asked and does the least a runner does: it knows the
 * sessions and approvals a test gave it, refuses a second session in a thread, takes inputs for
 * the sessions it knows, drops a waiting message that is retracted, puts a session into the
 * mode it is switched to, and drops what waits in a session that is told that its project is
 * gone.
 */
class RecordingSessions implements Sessions {
  /** Sessions whose runner takes no input: `deliver` answers false for them. */
  readonly deaf = new Set<string>();
  /** What `begin` throws instead of starting a session. */
  refusal: Error | undefined;
  /**
   * Plays a machine whose slots are all taken: every message a session accepts waits in it, until
   * it is taken back or the session is stopped.
   */
  queues = false;

  readonly #journal: Entry[];
  readonly #records = new Map<string, SessionRecord>();
  readonly #approvals = new Map<string, ApprovalRecord>();

  constructor(journal: Entry[], records: readonly SessionRecord[], approvals: readonly ApprovalRecord[]) {
    this.#journal = journal;
    for (const record of records) this.#records.set(record.id, structuredClone(record));
    for (const record of approvals) this.#approvals.set(record.id, structuredClone(record));
  }

  begin(record: SessionRecord, message: OwnerMessage): void {
    this.#journal.push({ op: 'begin', record: structuredClone(record), message: structuredClone(message) });
    if (this.refusal !== undefined) throw this.refusal;
    if (this.#records.has(record.id) || this.#inThread(record.thread) !== undefined) {
      throw new Error('a session with this id or in this thread exists');
    }
    const kept = structuredClone(record);
    if (this.queues) Object.assign(kept, { phase: 'queued', waiting: [structuredClone(message)] });
    this.#records.set(record.id, kept);
  }

  deliver(sessionId: string, input: OwnerInput): boolean {
    const session = this.#records.get(sessionId);
    const taken = session !== undefined && !this.deaf.has(sessionId);
    this.#journal.push({ op: 'deliver', sessionId, input: structuredClone(input), taken });
    if (taken && input.type === 'retract') {
      session.waiting = session.waiting.filter((held) => held.id !== input.messageId);
    }
    // A switch of the mode changes the record and leaves the waiting messages as they are.
    if (taken && input.type === 'set_mode') session.mode = input.mode;
    if (taken && input.type === 'project_gone') session.waiting = [];
    if (taken && this.queues && input.type === 'message')
      session.waiting.push(structuredClone(input.message));
    if (taken && this.queues && input.type === 'stop')
      Object.assign(session, { phase: 'dormant', waiting: [] });
    return taken;
  }

  find(thread: ThreadRef): SessionRecord | undefined {
    this.#journal.push({ op: 'read', what: 'sessions.find' });
    return structuredClone(this.#inThread(thread));
  }

  get(sessionId: string): SessionRecord | undefined {
    this.#journal.push({ op: 'read', what: 'sessions.get' });
    return structuredClone(this.#records.get(sessionId));
  }

  list(): SessionRecord[] {
    this.#journal.push({ op: 'read', what: 'sessions.list' });
    const records = [...this.#records.values()].sort((a, b) => b.activeAt - a.activeAt);
    return structuredClone(records);
  }

  approval(approvalId: string): ApprovalRecord | undefined {
    this.#journal.push({ op: 'read', what: 'sessions.approval' });
    return structuredClone(this.#approvals.get(approvalId));
  }

  recover(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'sessions.recover' });
    return Promise.resolve();
  }

  shutdown(): Promise<number> {
    this.#journal.push({ op: 'other', what: 'sessions.shutdown' });
    return Promise.resolve(0);
  }

  settled(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'sessions.settled' });
    return Promise.resolve();
  }

  /** File an approval under another id than its own, to play a runner that answers with the wrong record. */
  misfile(under: string, record: ApprovalRecord): void {
    this.#approvals.set(under, structuredClone(record));
  }

  #inThread(thread: ThreadRef): SessionRecord | undefined {
    return [...this.#records.values()].find((record) => sameThread(record.thread, thread));
  }
}

/** Whether a value is text that is not empty. */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Where the recording outbox says the message of its `nth` post is, counted from one. */
function postedAt(channel: string, nth: number): MessageRef {
  return { channel, ts: sentAgo(-1_000 - nth) };
}

/**
 * An outbox that records what it is handed and sends nothing. What it is handed as durable it
 * puts into the store, as the real one does, so that the writes of the store show what was kept
 * together. `assertClean()` holds every message to the rules the fake chat holds a message to, as
 * far as they apply to what the bridge says: it fits into one chat message, Markdown is left
 * unchanged by the neutraliser, a card holds no bracket that is not an entity (but the mention of
 * the owner on a line of its own), a card is replaced by a card, and a post names its thread.
 */
class RecordingOutbox implements Outbox {
  /** What `post` and `update` reject with, to play an outbox that breaks its promise. */
  broken: Error | undefined;
  /**
   * What a post resolves with in place of the place of a new message: a post that was given up,
   * or stopped.
   */
  delivery: Delivery | undefined;
  /** While true a post does not resolve: the message is on its way. `arrive()` lets them all resolve. */
  held = false;
  /** The places the posts were made at, in the order of the posts that resolved with one. */
  readonly places: MessageRef[] = [];

  readonly #journal: Entry[];
  readonly #store: MemoryStore;
  readonly #waiting: (() => void)[] = [];
  #posts = 0;
  #kept = 0;

  constructor(journal: Entry[], store: MemoryStore) {
    this.#journal = journal;
    this.#store = store;
  }

  post(to: PostTarget, message: Outgoing, options?: PostOptions): Promise<Delivery> {
    this.#journal.push({ op: 'post', to: structuredClone(to), message: structuredClone(message), options });
    if (options?.durable === true) this.#keep({ to, item: message });
    if (this.broken !== undefined) return Promise.reject(this.broken);
    this.#posts += 1;
    const ref = postedAt(to.channel, this.#posts);
    const delivery = this.delivery ?? { ok: true, ref };
    const arrived = (): Delivery => {
      if (delivery.ok && delivery.ref !== undefined) this.places.push(delivery.ref);
      return delivery;
    };
    if (!this.held) return Promise.resolve(arrived());
    return new Promise((resolve) => {
      this.#waiting.push(() => resolve(arrived()));
    });
  }

  update(ref: MessageRef, message: Outgoing, thread?: PostTarget, options?: UpdateOptions): Promise<boolean> {
    this.#journal.push({
      op: 'update',
      ref: structuredClone(ref),
      message: structuredClone(message),
      thread,
      options,
    });
    if (options?.durable === true)
      this.#keep({ to: thread ?? { channel: ref.channel }, item: message, replaces: ref });
    if (this.broken !== undefined) return Promise.reject(this.broken);
    return Promise.resolve(true);
  }

  /** Let every post that was held resolve, in the order they were made. */
  arrive(): void {
    this.held = false;
    for (const resolve of this.#waiting.splice(0)) resolve();
  }

  /** Keep a durable item in the store, inside the batch of the caller when there is one. */
  #keep(item: Omit<PendingPost, 'id' | 'createdAt'>): void {
    this.#kept += 1;
    this.#store.putPendingPost({ ...structuredClone(item), id: `post-${this.#kept}`, createdAt: NOW });
  }

  react(ref: MessageRef, emoji: string): void {
    this.#journal.push({ op: 'react', ref: structuredClone(ref), emoji });
  }

  upload(): Promise<Delivery> {
    this.#journal.push({ op: 'other', what: 'outbox.upload' });
    return Promise.resolve({ ok: true });
  }

  activity(): Promise<MessageRef | undefined> {
    this.#journal.push({ op: 'other', what: 'outbox.activity' });
    return Promise.resolve(undefined);
  }

  endActivity(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.endActivity' });
    return Promise.resolve();
  }

  recover(): void {
    this.#journal.push({ op: 'other', what: 'outbox.recover' });
  }

  idle(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.idle' });
    return Promise.resolve();
  }

  drained(): Promise<void> {
    this.#journal.push({ op: 'other', what: 'outbox.drained' });
    return Promise.resolve();
  }

  stop(): void {
    this.#journal.push({ op: 'other', what: 'outbox.stop' });
  }

  assertClean(): void {
    const mention = `<@${OWNER}>`;
    for (const entry of this.#journal) {
      if (entry.op !== 'post' && entry.op !== 'update') continue;
      const { message } = entry;
      const shown = JSON.stringify(message).slice(0, 200);
      assert.equal(outgoingProblem(message), undefined, `fits into one chat message: ${shown}`);
      if (message.kind === 'markdown') {
        assert.equal(neutralizeMarkdown(message.text), message.text, `inert Markdown: ${shown}`);
      } else {
        const [first, ...rest] = message.card.lines;
        // The one bracket a card may hold is the mention of the owner, alone on its first line.
        const lines = first === mention ? rest : message.card.lines;
        for (const line of [message.card.fallback, ...lines]) {
          assert.doesNotMatch(line, /</, `no bracket in a card: ${shown}`);
        }
      }
      if (entry.op === 'update') assert.equal(message.kind, 'card', 'a card is replaced by a card');
      if (entry.op === 'post') {
        assert.ok(isText(entry.to.channel) && isText(entry.to.threadTs), `a post names its thread: ${shown}`);
      }
      // What the bridge keeps across a restart is a card of a task that waits for its project:
      // the card that asks, or the line that says how the choice ended.
      if (entry.options?.durable === true) {
        assert.equal(message.kind, 'card', `only a card is kept across a restart: ${shown}`);
      }
    }
  }
}

type LogLine = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

class RecordingLogger implements Logger {
  readonly lines: LogLine[] = [];
  /** Makes every call throw, to play a log that cannot be written. */
  broken = false;

  info(message: string, fields?: Record<string, unknown>): void {
    this.#write('info', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.#write('warn', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.#write('error', message, fields);
  }

  /** Everything that was logged, as the text a log file would hold. */
  text(): string {
    return JSON.stringify(this.lines);
  }

  #write(level: LogLine['level'], message: string, fields: Record<string, unknown> | undefined): void {
    if (this.broken) throw new Error('the log cannot be written');
    this.lines.push({ level, message, fields });
  }
}

/**
 * The projects of the test machine. `unusable` names the ones whose directory cannot be used, with
 * the reason.
 */
function projectsOf(
  unusable: Readonly<Record<string, string>> = {},
  aliases: readonly string[] = ALIASES,
): Projects {
  return {
    aliases,
    defaultAlias: 'scratch',
    open(alias: string): { cwd: string } {
      const problem = Object.hasOwn(unusable, alias) ? unusable[alias] : undefined;
      if (problem !== undefined) throw new Error(problem);
      const cwd = Object.hasOwn(DIRECTORIES, alias) ? DIRECTORIES[alias] : undefined;
      if (cwd === undefined) throw new Error('no such project');
      return { cwd };
    },
  };
}

type Seed = {
  sessions?: readonly SessionRecord[];
  approvals?: readonly ApprovalRecord[];
  /** Projects whose directory cannot be used, with the reason `Projects.open` gives. */
  unusable?: Readonly<Record<string, string>>;
  /** The projects of the machine: `scratch` and `bookmarks` unless a test says otherwise. */
  aliases?: readonly string[];
  /** Tasks the previous run left waiting for their project, as the store holds them. */
  choices?: readonly ChoiceRecord[];
  /** The store to go on with, in place of an empty one: that of a run before this one. */
  memory?: MemoryStore;
  /** The clock to go on with, in place of a new one. */
  clock?: ManualClock;
  deps?: Partial<BridgeDeps>;
};

type World = {
  bridge: Bridge;
  deps: BridgeDeps;
  clock: ManualClock;
  /** The store behind the journal: its `writes` say what a restart would find. */
  memory: MemoryStore;
  sessions: RecordingSessions;
  outbox: RecordingOutbox;
  logger: RecordingLogger;
  /** Everything the bridge did since it was created, questions included. */
  journal: Entry[];
  /** What the bridge did when it was created, questions included. */
  created: Entry[];
  /** Everything the bridge did that is more than a question. */
  acts(): Entry[];
};

function world(seed: Seed = {}): World {
  const journal: Entry[] = [];
  const clock = seed.clock ?? new ManualClock();
  let memory = seed.memory ?? new MemoryStore(clock);
  if (seed.choices !== undefined) {
    // What a run before this one left of a task that waits: its record, and the claim of its message.
    for (const record of seed.choices) {
      memory.claim(messageKey({ channel: record.thread.channel, ts: record.message.id }), clock.now());
      memory.putChoice(record);
    }
    // The writes of this run begin empty.
    memory = memory.reopened();
  }
  const sessions = new RecordingSessions(journal, seed.sessions ?? [], seed.approvals ?? []);
  const outbox = new RecordingOutbox(journal, memory);
  const logger = new RecordingLogger();
  const deps: BridgeDeps = {
    owner: { teamId: TEAM, ownerUserId: OWNER, appId: APP },
    selfUserId: SELF,
    machine: MACHINE,
    home: HOME,
    version: VERSION,
    sessions,
    outbox,
    store: journaled(memory, journal),
    clock,
    ids: new CounterIds(),
    logger,
    projects: projectsOf(seed.unusable, seed.aliases),
    agents: ['claude', 'codex'],
    defaultAgent: 'claude',
    autoAvailable: true,
    approvalTtlMs: TTL,
    maxRunningTurns: 2,
    ...seed.deps,
  };
  const bridge = createBridge(deps);
  // What the bridge does when it is created is kept apart: the journal is what it does afterwards.
  const created = journal.splice(0);
  return {
    bridge,
    deps,
    clock,
    memory,
    sessions,
    outbox,
    logger,
    journal,
    created,
    acts: () => journal.filter((entry) => entry.op !== 'read'),
  };
}

/**
 * Hand events to the bridge one after the other and return what it did that is more than a
 * question. None of them may end in an error line: `handle` catches whatever goes wrong inside it,
 * so a step that fails halfway shows nowhere else.
 */
async function handled(on: World, ...events: Inbound[]): Promise<Entry[]> {
  const logged = on.logger.lines.length;
  for (const event of events) await on.bridge.handle(event);
  await settle();
  on.outbox.assertClean();
  assert.deepEqual(
    on.logger.lines.slice(logged).filter((line) => line.level === 'error'),
    [],
    'no event ends in an error',
  );
  return on.acts();
}

/** What the bridge does for `events` on a machine that has done other things before. */
async function next(on: World, ...events: Inbound[]): Promise<Entry[]> {
  const before = on.acts().length;
  return (await handled(on, ...events)).slice(before);
}

/** What the store wrote since its bridge was created, write by write, by the kind of each change. */
function writesOf(on: World): string[][] {
  return on.memory.writes.map((write) => write.changes.map((change) => change.op));
}

// ----------------------------------------------------------------------------- records

function session(id: string, thread: ThreadRef, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    thread,
    agent: 'claude',
    project: 'scratch',
    cwd: '/w/scratch',
    mode: 'ask',
    phase: 'idle',
    title: 'an earlier task',
    waiting: [],
    createdAt: NOW - 60_000,
    activeAt: NOW - 60_000,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...over,
  };
}

function approval(id: string, sessionId: string, over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id,
    sessionId,
    requestId: 'req-1',
    subjectHash: 'digest-1',
    summary: 'npm test',
    offers: ['approve', 'deny', 'approve_auto'],
    state: 'pending',
    createdAt: NOW - 5_000,
    ...over,
  };
}

/** The record of the first session a bridge starts, with everything a test does not name at its default. */
function started(thread: ThreadRef, title: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's-1',
    thread,
    agent: 'claude',
    project: 'scratch',
    cwd: '/w/scratch',
    mode: 'ask',
    phase: 'dormant',
    title,
    waiting: [],
    createdAt: NOW,
    activeAt: NOW,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...over,
  };
}

/**
 * The record of the first task a bridge keeps until its project is chosen: the direct message
 * under test, typed as "fix the tests", on the test machine, before its card is posted.
 */
function waitingTask(over: Partial<ChoiceRecord> = {}): ChoiceRecord {
  return {
    id: 'choice-1',
    thread: DM_TOP,
    message: { id: TS, text: 'fix the tests' },
    offered: ['scratch', 'bookmarks'],
    createdAt: NOW,
    ...over,
  };
}

/**
 * The card that asks for the project of a waiting task on the test machine. `unusable` names the
 * projects that cannot be used, with the reason, as `Seed.unusable` does.
 */
function askingCard(id = 'choice-1', unusable: Readonly<Record<string, string>> = {}): Card {
  return projectChoiceCard({
    choiceId: id,
    home: HOME,
    defaultAlias: 'scratch',
    projects: ALIASES.map((alias) => {
      const problem = Object.hasOwn(unusable, alias) ? unusable[alias] : undefined;
      return problem === undefined ? { alias, cwd: DIRECTORIES[alias] ?? '' } : { alias, cwd: '', problem };
    }),
  }).card;
}

// ----------------------------------------------------------------------------- events

/** Mentions are derived from the text so the two can never disagree in a fixture. */
function mentionsIn(text: string): string[] {
  return [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((match) => match[1] ?? '');
}

/** A direct message of the owner at top level, unless `over` says otherwise. */
function dm(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    ref: { channel: DM, ts: TS },
    surface: 'dm',
    teamId: TEAM,
    userId: OWNER,
    text,
    mentions: mentionsIn(text),
    hasFiles: false,
    ...over,
  };
}

/** A message of the owner in the channel, at top level unless `over` says otherwise. */
function inChannel(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return dm(text, { ref: { channel: CHANNEL, ts: TS }, surface: 'channel', ...over });
}

/** A click of the owner on a button of a message in the thread of the direct-message session. */
function click(over: Partial<InboundAction> = {}): InboundAction {
  return {
    kind: 'action',
    teamId: TEAM,
    userId: OWNER,
    appId: APP,
    on: { channel: DM, ts: CARD_TS },
    threadTs: ROOT_TS,
    actionId: ACTIONS.stop,
    value: 's-dm',
    actionTs: CLICK_TS,
    ...over,
  };
}

/** The action id of the button for the project at `place` among the ones a card offers. */
const projectButton = (place: number): string => `${ACTIONS.chooseProject}.${place}`;

/**
 * A click of the owner on a button of the card of the first waiting task of a bridge, which
 * stands in the thread the direct message under test started: the button of the project at
 * `place`, or the cancel button.
 */
function choose(place: number | 'cancel', over: Partial<InboundAction> = {}): InboundAction {
  return click({
    actionId: place === 'cancel' ? ACTIONS.cancelChoice : projectButton(place),
    value: 'choice-1',
    on: postedAt(DM, 1),
    threadTs: TS,
    ...over,
  });
}

/** Build values the types forbid, the way a careless adapter could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

/** A copy of an event whose field `name` cannot be read: reading it throws. */
function withUnreadable<T extends Inbound>(event: T, name: string): T {
  return Object.defineProperty({ ...event }, name, {
    enumerable: true,
    get(): never {
      throw new Error('this field cannot be read');
    },
  });
}

// ----------------------------------------------------------------------------- what is expected

const messageKey = (ref: MessageRef): string => `message:${ref.channel}:${ref.ts}`;
const clickKey = (action: InboundAction): string =>
  `action:${action.on.channel}:${action.on.ts}:${action.actionId}:${action.actionTs ?? ''}`;

const claimed = (key: string): Entry => ({ op: 'claim', key, at: NOW, first: true });
const seenBefore = (key: string): Entry => ({ op: 'claim', key, at: NOW, first: false });
const keptConversation = (channel: string): Entry => ({ op: 'setValue', key: OWNER_DM_KEY, value: channel });
const begun = (record: SessionRecord, message: OwnerMessage): Entry => ({ op: 'begin', record, message });
const delivered = (sessionId: string, input: OwnerInput, taken = true): Entry => ({
  op: 'deliver',
  sessionId,
  input,
  taken,
});
const said = (thread: ThreadRef, message: Outgoing): Entry => ({
  op: 'post',
  to: { channel: thread.channel, threadTs: thread.threadTs },
  message,
  options: undefined,
});
const saidCard = (thread: ThreadRef, card: Card): Entry => said(thread, cardMessage(card));
const saidText = (thread: ThreadRef, text: string): Entry => said(thread, { kind: 'markdown', text });
const replaced = (ref: MessageRef, card: Card, thread: PostTarget | undefined): Entry => ({
  op: 'update',
  ref,
  message: cardMessage(card),
  thread,
  options: undefined,
});
const receipt = (ref: MessageRef): Entry => ({ op: 'react', ref, emoji: RECEIPT_EMOJI });
/** The record of a waiting task was written. */
const kept = (record: ChoiceRecord): Entry => ({ op: 'putChoice', record });
const dropped = (id: string): Entry => ({ op: 'removeChoice', id });
/** A card or a line of a waiting task was posted into its thread, to be kept across a restart. */
const postedForGood = (thread: ThreadRef, card: Card): Entry => ({
  op: 'post',
  to: { channel: thread.channel, threadTs: thread.threadTs },
  message: cardMessage(card),
  options: { durable: true },
});
/** The line that ends a choice took the place of its card, to be kept across a restart. */
const replacedForGood = (ref: MessageRef, card: Card, thread: ThreadRef): Entry => ({
  op: 'update',
  ref,
  message: cardMessage(card),
  thread: { channel: thread.channel, threadTs: thread.threadTs },
  options: { durable: true },
});
/** The line that says how a choice ended. The line of a time that ran out mentions the owner. */
const LINE = {
  chosen: (alias: string): Card => projectChoiceEnded('chosen', alias),
  cancelled: projectChoiceEnded('cancelled'),
  retracted: projectChoiceEnded('retracted'),
  expired: withMention(projectChoiceEnded('expired'), OWNER),
  unavailable: projectChoiceEnded('unavailable'),
  unshowable: projectChoiceEnded('unshowable'),
  over: projectChoiceEnded('over'),
} as const;

/**
 * What the bridge does for a direct message at top level that it keeps until its project is
 * chosen, after the claim: the record and the card, the receipt, and the record once more when
 * the outbox has said where the card is.
 */
function keptWaiting(record: ChoiceRecord, card: Card, place: MessageRef = postedAt(DM, 1)): Entry[] {
  return [
    kept(record),
    postedForGood(record.thread, card),
    receipt({ channel: record.thread.channel, ts: record.message.id }),
    kept({ ...record, card: place }),
  ];
}

/** What the bridge does first with a direct message it acts on, on a machine that has seen none before. */
const takenDm = (ref: MessageRef = DM_MESSAGE): Entry[] => [claimed(messageKey(ref)), keptConversation(DM)];

const STOP: OwnerInput = { type: 'stop', reason: 'owner' };

/** What the session of a thread whose project is gone is handed in place of what the owner did there. */
const PROJECT_GONE: OwnerInput = { type: 'project_gone' };

/** The sessions most tables run against: one in a direct-message thread, one in a channel thread. */
function twoSessions(): SessionRecord[] {
  return [session('s-dm', DM_THREAD), session('s-ch', CHANNEL_THREAD)];
}

/** The id of the session whose project is gone, and the alias it was started under. */
const STRANDED = 's-stranded';
const STRANDED_ALIAS = 'elsewhere';

/**
 * A session at rest in a direct-message thread of its own, started in a project that is not
 * among the projects of the test machine any more: nothing of it can go on.
 */
function strandedSession(): SessionRecord {
  return session(STRANDED, STRANDED_THREAD, {
    phase: 'dormant',
    project: STRANDED_ALIAS,
    cwd: '/w/elsewhere',
  });
}

// ----------------------------------------------------------------------------- generated values

/** An object that fails whenever one of its fields is read. */
function unreadable(): object {
  return new Proxy(
    {},
    {
      get: () => {
        throw new Error('this field cannot be read');
      },
    },
  );
}

/** Values of every kind a field could hold at run time, whatever its type says. */
function strangeValues(): unknown[] {
  return [
    undefined,
    null,
    true,
    false,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    10n,
    '',
    ' ',
    'text',
    'message',
    'x'.repeat(5_000),
    '\uD83D',
    '!stop all',
    Symbol('strange'),
    () => 'text',
    [],
    [null],
    ['x'],
    {},
    { channel: DM },
    { channel: DM, ts: 7 },
    { channel: '', ts: '' },
    Object.create(null),
    new Date(0),
    new String('text'),
    unreadable(),
  ];
}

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

// ----------------------------------------------------------------------------- every message

/** What a text is, as far as it decides what a message leads to. */
type TextKind =
  /** Words for an agent, with no directive in front. */
  | 'prompt'
  /** Directives that name no project, then words for an agent. */
  | 'directives'
  /** Directives that name a project, then words for an agent. */
  | 'project'
  /** A bracket that reads as a project and is none. */
  | 'unknown_project'
  | 'command'
  | 'unknown_command'
  | 'blank';

const COMMAND_TEXTS = [
  '!help',
  '!도움말',
  '!status',
  '!상태',
  '!projects',
  '!version',
  '!stop',
  '!중지',
  '!stop all',
  '!mode',
  '!mode ask',
  '!mode auto',
  '!auto',
  '!자동',
  '!ask',
  '!승인',
  '!mode bogus',
  '!mode ask now',
  '!new',
  '!new now',
  '!sessions',
  '!diff',
  '!bind bookmarks',
  '!unbind',
  '！stop',
] as const;

const TEXTS: readonly { text: string; kind: TextKind }[] = [
  { text: 'fix the tests', kind: 'prompt' },
  { text: 'auto:complete the tests', kind: 'prompt' },
  { text: 'codex: fix the tests', kind: 'directives' },
  { text: 'auto: fix the tests', kind: 'directives' },
  { text: 'claude: ask: fix the tests', kind: 'directives' },
  { text: '[bookmarks] fix the tests', kind: 'project' },
  { text: 'bookmarks: codex: auto: fix the tests', kind: 'project' },
  { text: '[bookmark] fix the tests', kind: 'unknown_project' },
  ...COMMAND_TEXTS.map((text) => ({ text, kind: 'command' as const })),
  { text: '!frobnicate', kind: 'unknown_command' },
  { text: '!', kind: 'unknown_command' },
  { text: '', kind: 'blank' },
  { text: '   ', kind: 'blank' },
];

/** What a message of the owner leads to, by what the session runner and the outbox are handed. */
type Outcome =
  /** A session is begun with it, and it gets the receipt. */
  | 'task'
  /**
   * It is kept until the owner has chosen its project: a record and the card that asks, and the
   * receipt. No session is begun and no agent gets it.
   */
  | 'choice'
  /** It goes to the session of its thread, and it gets the receipt. */
  | 'follow_up'
  /** It is answered: a command is carried out or a notice is posted. No agent gets it. */
  | 'answer'
  /** Nothing at all, not even a claim. */
  | 'nothing';

type Place = {
  name: string;
  event(text: string): InboundMessage;
  /** What a message of the owner leads to there. */
  outcome(kind: TextKind): Outcome;
};

const forAnAgent = (kind: TextKind): boolean =>
  kind === 'prompt' || kind === 'directives' || kind === 'project';

/**
 * What a direct message at top level leads to on the test machine, which has two projects: a
 * task that names its project starts, and one that names none waits for the owner to choose.
 */
const directly = (kind: TextKind): Outcome =>
  kind === 'project' ? 'task' : forAnAgent(kind) ? 'choice' : 'answer';

const PLACES: readonly Place[] = [
  {
    name: 'a direct message at top level',
    event: (text) => dm(text),
    outcome: directly,
  },
  {
    name: 'a reply in a direct-message thread that holds a session',
    event: (text) => dm(text, { threadTs: ROOT_TS }),
    // Directives are not read in a reply: also a bracket that names no project goes on as typed.
    outcome: (kind) => (forAnAgent(kind) || kind === 'unknown_project' ? 'follow_up' : 'answer'),
  },
  {
    name: 'a reply in a direct-message thread that holds none',
    event: (text) => dm(text, { threadTs: EMPTY_ROOT_TS }),
    outcome: () => 'answer',
  },
  {
    name: 'a reply in the thread of a session at rest whose project is gone',
    event: (text) => dm(text, { threadTs: STRANDED_ROOT_TS }),
    // Nothing of that session goes on: whatever is typed there is answered, and no agent gets it.
    outcome: () => 'answer',
  },
  {
    name: 'a reply in a channel thread that holds a session',
    event: (text) => inChannel(text, { threadTs: ROOT_TS }),
    outcome: (kind) => (forAnAgent(kind) || kind === 'unknown_project' ? 'follow_up' : 'answer'),
  },
  {
    name: 'a reply in a channel thread that holds none',
    event: (text) => inChannel(text, { threadTs: EMPTY_ROOT_TS }),
    outcome: () => 'nothing',
  },
  {
    name: 'a reply that addresses this bot in a channel thread that holds none',
    event: (text) => inChannel(`${ME} ${text}`, { threadTs: EMPTY_ROOT_TS }),
    outcome: () => 'answer',
  },
  {
    name: 'a channel message addressed to this bot',
    event: (text) => inChannel(`${ME} ${text}`),
    // A channel has no default project: without one the owner is asked to name it.
    outcome: (kind) => (kind === 'project' ? 'task' : 'answer'),
  },
  {
    name: 'a channel message addressed to another bot',
    event: (text) => inChannel(`${THEM} ${text}`),
    outcome: () => 'nothing',
  },
  {
    name: 'a channel message addressed to nobody',
    event: (text) => inChannel(text),
    outcome: () => 'nothing',
  },
  {
    name: 'an edit of a message no session is holding',
    event: (text) => dm(text, { subtype: 'message_changed' }),
    outcome: () => 'nothing',
  },
  {
    name: 'a deletion of a message no session is holding',
    event: () => dm('', { subtype: 'message_deleted' }),
    outcome: () => 'nothing',
  },
  {
    name: 'a file share',
    event: (text) => dm(text, { subtype: 'file_share', hasFiles: true }),
    outcome: directly,
  },
];

/** Everyone but the owner who can be the author of a message event. */
const OTHER_SENDERS: readonly { name: string; over: Partial<InboundMessage> }[] = [
  { name: 'another user', over: { userId: STRANGER } },
  { name: 'the owner id in another workspace', over: { teamId: OTHER_TEAM } },
  { name: 'another bot', over: { userId: OTHER_BOT, botId: OTHER_BOT_ID } },
  { name: 'a bot that names the owner as its user', over: { botId: OTHER_BOT_ID } },
  { name: 'this bot', over: { userId: SELF, botId: SELF_BOT_ID } },
  { name: 'nobody', over: { userId: undefined } },
];

/**
 * A text an agent must never be handed: one that shows nothing, or a command behind the mentions
 * that may stand in front of one.
 */
const NOT_FOR_AN_AGENT = /^[\s\p{Cf}]*(?:(?:<@[^<>]*>\s*)*[!！]|$)/u;

/**
 * The records of the tasks the bridge kept until their project is chosen, each as it was written
 * first: a record is written once more when it learns where its card is.
 */
function recordsKept(acts: readonly Entry[]): ChoiceRecord[] {
  const kept = new Map<string, ChoiceRecord>();
  for (const entry of acts) {
    if (entry.op === 'putChoice' && !kept.has(entry.record.id)) kept.set(entry.record.id, entry.record);
  }
  return [...kept.values()];
}

/** The texts the bridge handed to a session, as a first message or as a reply. */
function textsHandedOver(acts: readonly Entry[]): string[] {
  return acts.flatMap((entry) => {
    if (entry.op === 'begin') return [entry.message.text];
    return entry.op === 'deliver' && entry.input.type === 'message' ? [entry.input.message.text] : [];
  });
}

describe('bridge: every message, by who sent it, where and what it says', () => {
  /** The two sessions of the tables, and beside them the one at rest whose project is gone. */
  const sessions = (): SessionRecord[] => [...twoSessions(), strandedSession()];

  for (const place of PLACES) {
    it(`does nothing with ${place.name} unless the owner wrote it`, QUICK, async () => {
      for (const sender of OTHER_SENDERS) {
        for (const { text } of TEXTS) {
          const on = world({ sessions: sessions() });
          await on.bridge.handle({ ...place.event(text), ...sender.over });
          const label = `${sender.name}: ${JSON.stringify(text)}`;
          assert.deepEqual(on.journal, [], label);
          assert.deepEqual(on.memory.writes, [], label);
        }
      }
    });

    it(`takes ${place.name} from the owner for what it says`, QUICK, async () => {
      for (const { text, kind } of TEXTS) {
        const on = world({ sessions: sessions() });
        const event = place.event(text);
        const acts = await handled(on, event);
        const label = JSON.stringify(text);
        const outcome = place.outcome(kind);
        const begins = acts.filter((entry) => entry.op === 'begin');
        const handedOver = textsHandedOver(acts);
        const receipts = acts.filter((entry) => entry.op === 'react');
        const answers = acts.filter(
          (entry) => entry.op === 'post' || (entry.op === 'deliver' && entry.input.type !== 'message'),
        );
        const kept = recordsKept(acts);
        // The session whose project is gone is handed nothing the owner typed, wherever it was
        // typed: all it ever hears is that its project is gone.
        assert.deepEqual(
          acts
            .flatMap((entry) => (entry.op === 'deliver' && entry.sessionId === STRANDED ? [entry.input] : []))
            .filter((input) => input.type !== 'project_gone'),
          [],
          `${label}: handed to the session whose project is gone`,
        );

        if (outcome === 'nothing') {
          assert.deepEqual(acts, [], label);
          assert.deepEqual(on.memory.writes, [], label);
          continue;
        }
        const reachesASession = outcome === 'task' || outcome === 'follow_up';
        assert.deepEqual(acts[0], claimed(messageKey(event.ref)), `${label}: claimed before anything else`);
        assert.equal(acts.filter((entry) => entry.op === 'claim').length, 1, label);
        assert.equal(begins.length, outcome === 'task' ? 1 : 0, `${label}: sessions begun`);
        assert.equal(handedOver.length, reachesASession ? 1 : 0, `${label}: texts handed to a session`);
        assert.deepEqual(receipts, outcome === 'answer' ? [] : [receipt(event.ref)], `${label}: receipt`);
        if (outcome === 'answer') assert.ok(answers.length >= 1, `${label}: answered`);
        // A task waits for its project exactly where the table says so, and what is kept of it
        // is what an agent may be handed later.
        assert.equal(kept.length, outcome === 'choice' ? 1 : 0, `${label}: tasks kept for later`);
        for (const record of kept) {
          assert.deepEqual(record.thread, { channel: event.ref.channel, threadTs: event.ref.ts }, label);
          assert.equal(record.message.id, event.ref.ts, label);
          assert.doesNotMatch(record.message.text, NOT_FOR_AN_AGENT, label);
        }
        for (const handed of handedOver) assert.doesNotMatch(handed, NOT_FOR_AN_AGENT, label);
        assert.equal(
          acts.some((entry) => entry.op === 'other' || entry.op === 'update'),
          false,
          label,
        );
      }
    });
  }

  it('covers every kind of text and every outcome', () => {
    const kinds = new Set(TEXTS.map(({ kind }) => kind));
    assert.deepEqual(
      [...kinds].sort(),
      ['blank', 'command', 'directives', 'project', 'prompt', 'unknown_command', 'unknown_project'].sort(),
    );
    const outcomes = new Set(PLACES.flatMap((place) => [...kinds].map((kind) => place.outcome(kind))));
    assert.deepEqual([...outcomes].sort(), ['answer', 'choice', 'follow_up', 'nothing', 'task']);
  });
});

// ----------------------------------------------------------------------------- a new task

describe('bridge: a new task', () => {
  type Row = {
    name: string;
    seed?: Seed;
    event: InboundMessage;
    /** What follows the claim (and, for a direct message, the owner's conversation). */
    expect: Entry[];
  };

  /** The first message of a task that names no agent, no project and no mode. */
  const prompt: OwnerMessage = { id: TS, text: 'fix the tests', directives: DEFAULTS };

  /** A machine with one project: a task that names none runs there. */
  const alone: Seed = { aliases: ALONE };

  const rows: Row[] = [
    {
      name: 'a direct message starts a session with the default agent, in the one project of the machine, in mode ask',
      seed: alone,
      event: dm('fix the tests'),
      expect: [begun(started(DM_TOP, 'fix the tests'), prompt), receipt(DM_MESSAGE)],
    },
    {
      name: 'a direct message that names its project starts a session there at once, whatever else is registered',
      event: dm('[scratch] fix the tests'),
      expect: [begun(started(DM_TOP, 'fix the tests'), prompt), receipt(DM_MESSAGE)],
    },
    {
      name: 'the agent, the project and the mode are the directives’',
      event: dm('codex: auto: [bookmarks] fix the tests'),
      expect: [
        begun(
          started(DM_TOP, 'fix the tests', {
            agent: 'codex',
            mode: 'auto',
            project: 'bookmarks',
            cwd: '/w/bookmarks',
          }),
          { ...prompt, directives: chose('codex', 'bookmarks', 'auto') },
        ),
        receipt(DM_MESSAGE),
      ],
    },
    {
      name: 'a directive for the mode ask is no different from none',
      seed: alone,
      event: dm('ask: fix the tests'),
      expect: [begun(started(DM_TOP, 'fix the tests'), prompt), receipt(DM_MESSAGE)],
    },
    {
      name: 'the default agent is the one of the configuration',
      seed: { ...alone, deps: { defaultAgent: 'codex' } },
      event: dm('fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests', { agent: 'codex' }), {
          ...prompt,
          directives: chose('codex', 'scratch', 'ask'),
        }),
        receipt(DM_MESSAGE),
      ],
    },
    {
      name: 'a keyword glued to the text selects nothing and stays in the prompt',
      seed: alone,
      event: dm('auto:complete the tests'),
      expect: [
        begun(started(DM_TOP, 'auto:complete the tests'), { ...prompt, text: 'auto:complete the tests' }),
        receipt(DM_MESSAGE),
      ],
    },
    {
      name: 'a directive for an agent this machine does not run gets one notice and no session',
      seed: { deps: { agents: ['claude'] } },
      event: dm('codex: fix the tests'),
      expect: [saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude']))],
    },
    {
      name: 'a default agent this machine does not run gets the same notice',
      seed: { deps: { agents: ['claude'], defaultAgent: 'codex' } },
      event: dm('fix the tests'),
      expect: [saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude']))],
    },
    {
      name: 'a machine that runs no agent says so',
      seed: { deps: { agents: [] } },
      event: dm('fix the tests'),
      expect: [saidCard(DM_TOP, notices.agentUnavailable('claude', []))],
    },
    {
      name: 'a project whose directory cannot be used gets one notice with the reason and no session',
      seed: { unusable: { bookmarks: 'the directory does not exist' } },
      event: dm('[bookmarks] fix the tests'),
      expect: [saidCard(DM_TOP, notices.projectUnavailable('bookmarks', 'the directory does not exist'))],
    },
    {
      name: 'the one project of a machine is opened like any other',
      seed: { ...alone, unusable: { scratch: 'the directory is the home directory' } },
      event: dm('fix the tests'),
      expect: [
        saidCard(DM_TOP, notices.projectUnavailable('scratch', 'the directory is the home directory')),
      ],
    },
    {
      name: 'a task that can use neither its agent nor its project gets one notice, not two',
      seed: { deps: { agents: ['claude'] }, unusable: { bookmarks: 'the directory does not exist' } },
      event: dm('codex: [bookmarks] fix the tests'),
      expect: [saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude']))],
    },
    {
      name: 'auto on a machine without automatic mode starts in ask and says so, once the session has the message',
      seed: { ...alone, deps: { autoAvailable: false } },
      event: dm('auto: fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.autoUnavailable()),
      ],
    },
    {
      name: 'a machine without automatic mode says nothing about it to a task that does not ask for it',
      seed: { ...alone, deps: { autoAvailable: false } },
      event: dm('codex: fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests', { agent: 'codex' }), {
          ...prompt,
          directives: chose('codex', 'scratch', 'ask'),
        }),
        receipt(DM_MESSAGE),
      ],
    },
    {
      name: 'only true says that automatic mode is available',
      seed: { ...alone, deps: { autoAvailable: untyped('yes') } },
      event: dm('auto: fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.autoUnavailable()),
      ],
    },
    {
      name: 'files that came with the text are dropped, and the thread is told after the receipt',
      seed: alone,
      event: dm('fix the tests', { subtype: 'file_share', hasFiles: true }),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.attachmentsIgnored()),
      ],
    },
    {
      name: 'a task that asked for auto and came with files is told both, in that order',
      seed: { ...alone, deps: { autoAvailable: false } },
      event: dm('auto: fix the tests', { hasFiles: true }),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.autoUnavailable()),
        saidCard(DM_TOP, notices.attachmentsIgnored()),
      ],
    },
    {
      name: 'a task that cannot start says nothing about its mode or its files',
      seed: { deps: { autoAvailable: false, agents: ['claude'] } },
      event: dm('codex: auto: fix the tests', { hasFiles: true }),
      expect: [saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude']))],
    },
  ];

  for (const row of rows) {
    it(row.name, QUICK, async () => {
      const on = world(row.seed);
      assert.deepEqual(await handled(on, row.event), [...takenDm(), ...row.expect]);
    });
  }

  it('a channel message that names its project starts a session in the thread it opens', QUICK, async () => {
    const on = world();
    const acts = await handled(on, inChannel(`${ME} [bookmarks] codex: run the build`));
    assert.deepEqual(acts, [
      claimed(messageKey({ channel: CHANNEL, ts: TS })),
      begun(
        started(CHANNEL_TOP, 'run the build', { agent: 'codex', project: 'bookmarks', cwd: '/w/bookmarks' }),
        { id: TS, text: 'run the build', directives: chose('codex', 'bookmarks', 'ask') },
      ),
      receipt({ channel: CHANNEL, ts: TS }),
    ]);
  });

  it(
    'hands the runner a record it can keep: dormant, nothing waiting, and new every time',
    QUICK,
    async () => {
      const on = world({ aliases: ALONE });
      const second = sentAgo(900);
      await handled(on, dm('fix the tests'), dm('and the docs', { ref: { channel: DM, ts: second } }));
      const records = on.acts().flatMap((entry) => (entry.op === 'begin' ? [entry.record] : []));
      assert.deepEqual(
        records.map((record) => [record.id, record.thread.threadTs, record.phase, record.waiting]),
        [
          ['s-1', TS, 'dormant', []],
          ['s-2', second, 'dormant', []],
        ],
      );
      // The store refuses a record a restart could not read back.
      const scratch = new MemoryStore(on.clock);
      for (const record of records) scratch.putSession(record);
    },
  );

  it(
    'hands over, with the prompt, what the message chose: the agent, the project and the mode of the record',
    QUICK,
    async () => {
      // A message that names no project is typed on a machine with one, where it starts at once.
      const typed: { text: string; seed?: Seed; directives: string }[] = [
        { text: 'fix the tests', seed: alone, directives: '["claude","scratch","ask"]' },
        // Spelled out or left to the defaults, and in any order: the same choices are the same text.
        { text: 'claude: ask: [scratch] fix the tests', directives: '["claude","scratch","ask"]' },
        { text: '[scratch] ask: claude: fix the tests', directives: '["claude","scratch","ask"]' },
        { text: 'bookmarks: auto: codex: fix the tests', directives: '["codex","bookmarks","auto"]' },
        {
          text: 'fix the tests',
          seed: { ...alone, deps: { defaultAgent: 'codex' } },
          directives: '["codex","scratch","ask"]',
        },
        // The mode is the one the session begins in, whatever the message asked for.
        {
          text: 'auto: fix the tests',
          seed: { ...alone, deps: { autoAvailable: false } },
          directives: '["claude","scratch","ask"]',
        },
      ];
      for (const { text, seed, directives } of typed) {
        const on = world(seed);
        const begin = (await handled(on, dm(text))).find((entry) => entry.op === 'begin');
        assert.ok(begin?.op === 'begin', text);
        assert.deepEqual(begin.message, { id: TS, text: 'fix the tests', directives }, text);
        const { agent, project, mode } = begin.record;
        assert.equal(begin.message.directives, JSON.stringify([agent, project, mode]), text);
        // A session that keeps the message waiting can be stored, and a restart reads it back whole.
        const scratch = new MemoryStore(on.clock);
        scratch.putSession({ ...begin.record, phase: 'queued', waiting: [begin.message] });
        assert.deepEqual(scratch.reopened().getSession(begin.record.id)?.waiting, [begin.message], text);
      }
    },
  );

  it('starts nothing, and gives no receipt, when the runner refuses the session', QUICK, async () => {
    const on = world({ aliases: ALONE, deps: { autoAvailable: false } });
    on.sessions.refusal = new Error('the runner is shutting down');
    const acts = await handled(on, dm('auto: fix the tests', { hasFiles: true }));
    assert.deepEqual(acts, [
      ...takenDm(),
      begun(started(DM_TOP, 'fix the tests'), { id: TS, text: 'fix the tests', directives: DEFAULTS }),
    ]);
  });

  describe('the title', () => {
    const cases: { name: string; text: string; title: string }[] = [
      { name: 'is the prompt when that is one short line', text: 'fix the tests', title: 'fix the tests' },
      {
        name: 'is the first line of a longer prompt',
        text: 'fix the tests\nthen the docs',
        title: 'fix the tests',
      },
      { name: 'ends at a carriage return', text: 'fix the tests\r\nthen the docs', title: 'fix the tests' },
      {
        name: 'ends at a line separator',
        text: `fix the tests${LINE_SEPARATOR}then the docs`,
        title: 'fix the tests',
      },
      { name: 'ends at a form feed', text: 'fix the tests\fthen the docs', title: 'fix the tests' },
      {
        name: 'ends at a carriage return on its own',
        text: 'fix the tests\rthen the docs',
        title: 'fix the tests',
      },
      { name: 'ends at a vertical tab', text: 'fix the tests\vthen the docs', title: 'fix the tests' },
      {
        name: 'ends at a next-line character',
        text: `fix the tests${NEXT_LINE}then the docs`,
        title: 'fix the tests',
      },
      {
        name: 'ends at a paragraph separator',
        text: `fix the tests${PARAGRAPH_SEPARATOR}then the docs`,
        title: 'fix the tests',
      },
      {
        name: 'holds a tab and a run of spaces as one space',
        text: 'fix\tthe   tests',
        title: 'fix the tests',
      },
      { name: 'holds no control character', text: 'fix\u0000the\u001btests', title: 'fix the tests' },
      {
        name: 'holds no half of a surrogate pair',
        text: 'fix \uD83D the tests',
        title: 'fix \uFFFD the tests',
      },
      {
        name: 'keeps a line of exactly the limit whole',
        text: 'x'.repeat(TITLE_KEPT),
        title: 'x'.repeat(TITLE_KEPT),
      },
      {
        name: 'cuts a line that is one character longer, visibly',
        text: 'x'.repeat(TITLE_KEPT + 1),
        title: `${'x'.repeat(TITLE_KEPT - 1)}…`,
      },
      {
        name: 'cuts a long first line and leaves the second out',
        text: `${'가'.repeat(300)}\nsecond`,
        title: `${'가'.repeat(TITLE_KEPT - 1)}…`,
      },
      {
        name: 'never splits a surrogate pair where it cuts',
        text: `${'x'.repeat(TITLE_KEPT - 2)}🙂 and more`,
        title: `${'x'.repeat(TITLE_KEPT - 2)}…`,
      },
      {
        name: 'never splits the lowest pair there is where it cuts',
        text: `${'x'.repeat(TITLE_KEPT - 2)}\u{10000} and more`,
        title: `${'x'.repeat(TITLE_KEPT - 2)}…`,
      },
      {
        name: 'never splits the highest pair there is where it cuts',
        text: `${'x'.repeat(TITLE_KEPT - 2)}\u{10FFFF} and more`,
        title: `${'x'.repeat(TITLE_KEPT - 2)}…`,
      },
      {
        name: 'drops the space a cut would end in',
        text: `${'x'.repeat(TITLE_KEPT - 2)} and more`,
        title: `${'x'.repeat(TITLE_KEPT - 2)}…`,
      },
    ];

    for (const { name, text, title } of cases) {
      it(name, QUICK, async () => {
        const on = world({ aliases: ALONE });
        const acts = await handled(on, dm(text));
        const begin = acts.find((entry) => entry.op === 'begin');
        assert.equal(begin?.op === 'begin' ? begin.record.title : undefined, title);
        assert.ok(title.length <= TITLE_KEPT);
        // The prompt itself goes to the agent whole.
        assert.equal(begin?.op === 'begin' ? begin.message.text : undefined, text);
      });
    }

    it('is one line of at most the limit, whatever the prompt holds (seeded)', QUICK, async () => {
      const pieces = [
        'fix',
        ' ',
        '\n',
        '\r',
        '\t',
        '🙂',
        '가',
        '\uD83D',
        LINE_SEPARATOR,
        '\u0000',
        'x'.repeat(70),
        '…',
      ];
      for (let seed = 1; seed <= 200; seed += 1) {
        const roll = dice(seed);
        const text = `go${Array.from({ length: roll.int(0, 8) }, () => roll.pick(pieces)).join('')}`;
        const on = world({ aliases: ALONE });
        const acts = await handled(on, dm(text));
        const begin = acts.find((entry) => entry.op === 'begin');
        assert.ok(begin?.op === 'begin', `seed ${seed}: a session is begun`);
        const { title } = begin.record;
        assert.ok(title.length <= TITLE_KEPT, `seed ${seed}: ${title.length} characters`);
        assert.doesNotMatch(title, SECOND_LINE, `seed ${seed}: one line`);
        assert.equal(title.isWellFormed(), true, `seed ${seed}: whole characters`);
        assert.ok(title.startsWith('go'), `seed ${seed}: the start of the prompt`);
      }
    });
  });
});

// ----------------------------------------------------------------------------- a reply

describe('bridge: a reply in the thread of a session', () => {
  const reply: MessageRef = { channel: DM, ts: TS };

  it(
    'goes to the session of the thread as a message, and gets the receipt once the session has it',
    QUICK,
    async () => {
      const on = world({ sessions: twoSessions() });
      assert.deepEqual(await handled(on, dm('one more thing', { threadTs: ROOT_TS })), [
        ...takenDm(),
        delivered('s-dm', { type: 'message', message: { id: TS, text: 'one more thing' } }),
        receipt(reply),
      ]);
    },
  );

  it('goes on as typed, without one leading mention of this bot', QUICK, async () => {
    const on = world({ sessions: twoSessions() });
    const event = inChannel(`${ME}, codex: [nowhere] one more thing`, { threadTs: ROOT_TS });
    assert.deepEqual(await handled(on, event), [
      claimed(messageKey(event.ref)),
      delivered('s-ch', { type: 'message', message: { id: TS, text: 'codex: [nowhere] one more thing' } }),
      receipt(event.ref),
    ]);
  });

  it('tells the thread when files were dropped from it', QUICK, async () => {
    const on = world({ sessions: twoSessions() });
    const event = dm('see the screenshot', { threadTs: ROOT_TS, subtype: 'file_share', hasFiles: true });
    assert.deepEqual(await handled(on, event), [
      ...takenDm(),
      delivered('s-dm', { type: 'message', message: { id: TS, text: 'see the screenshot' } }),
      receipt(reply),
      saidCard(DM_THREAD, notices.attachmentsIgnored()),
    ]);
  });

  it('gets no receipt and no word about its files when the runner does not take it', QUICK, async () => {
    const on = world({ sessions: twoSessions() });
    on.sessions.deaf.add('s-dm');
    const event = dm('see the screenshot', { threadTs: ROOT_TS, hasFiles: true });
    assert.deepEqual(await handled(on, event), [
      ...takenDm(),
      delivered('s-dm', { type: 'message', message: { id: TS, text: 'see the screenshot' } }, false),
    ]);
  });

  it(
    'gets no receipt when the session of its thread is gone by the time it is handed over',
    QUICK,
    async () => {
      const on = world({ sessions: twoSessions() });
      const find = on.sessions.find.bind(on.sessions);
      let asked = 0;
      // The router is told that the thread holds a session; whoever asks next is told that it holds none.
      on.sessions.find = (thread) => {
        asked += 1;
        return asked === 1 ? find(thread) : undefined;
      };
      assert.deepEqual(await handled(on, dm('one more thing', { threadTs: ROOT_TS })), takenDm());
      assert.equal(on.logger.lines.at(-1)?.level, 'warn');
    },
  );

  it('is not acted on when it addresses someone else', QUICK, async () => {
    const on = world({ sessions: twoSessions() });
    assert.deepEqual(await handled(on, dm(`${THEM} what do you think`, { threadTs: ROOT_TS })), []);
    assert.deepEqual(on.memory.writes, []);
  });
});

// ----------------------------------------------------------------------------- notices

describe('bridge: a message that starts nothing is told why', () => {
  const rows: { name: string; event: InboundMessage; thread: ThreadRef; card: Card }[] = [
    {
      name: 'this bot is addressed in a channel thread that holds no session of this machine',
      event: inChannel(`${ME} continue`, { threadTs: EMPTY_ROOT_TS }),
      thread: { channel: CHANNEL, threadTs: EMPTY_ROOT_TS },
      card: notices.foreignThread(MACHINE),
    },
    {
      name: 'a reply in a direct-message thread that holds no session',
      event: dm('continue', { threadTs: EMPTY_ROOT_TS }),
      thread: { channel: DM, threadTs: EMPTY_ROOT_TS },
      card: notices.noSession(),
    },
    {
      name: 'a channel task that names no project: no channel is bound to one in this version',
      event: inChannel(`${ME} fix the tests`),
      thread: CHANNEL_TOP,
      card: notices.needsBinding(ALIASES),
    },
    {
      name: 'files without text',
      event: dm('', { subtype: 'file_share', hasFiles: true }),
      thread: DM_TOP,
      card: notices.attachmentsUnsupported(),
    },
    {
      name: 'a bracket that reads as a project and is none',
      event: dm('[bookmark] fix the tests'),
      thread: DM_TOP,
      card: notices.unknownProject('bookmark', ALIASES),
    },
  ];

  for (const { name, event, thread, card } of rows) {
    it(name, QUICK, async () => {
      const on = world({ sessions: twoSessions() });
      const first = event.surface === 'dm' ? takenDm() : [claimed(messageKey(event.ref))];
      assert.deepEqual(await handled(on, event), [...first, saidCard(thread, card)]);
    });
  }
});

// ----------------------------------------------------------------------------- commands

describe('bridge: commands', () => {
  /** A running task in a direct-message thread, an idle one in a channel thread, and two that are over. */
  function fourSessions(): SessionRecord[] {
    return [
      session('s-dm', DM_THREAD, { phase: 'running', mode: 'ask', activeAt: NOW - 1_000 }),
      session('s-ch', CHANNEL_THREAD, { phase: 'idle', mode: 'auto', activeAt: NOW - 2_000 }),
      session(
        's-old',
        { channel: DM, threadTs: sentAgo(90_000) },
        { phase: 'dormant', activeAt: NOW - 90_000 },
      ),
      session(
        's-bad',
        { channel: DM, threadTs: sentAgo(80_000) },
        { phase: 'failed', activeAt: NOW - 80_000 },
      ),
    ];
  }

  const HELP = helpText({ machine: MACHINE, agents: ['claude', 'codex'], commands: AVAILABLE_COMMANDS });
  const STATUS = statusText({
    machine: MACHINE,
    home: HOME,
    version: VERSION,
    maxRunningTurns: 2,
    sessions: fourSessions().slice(0, 2),
  });
  const PROJECTS = projectsText({
    machine: MACHINE,
    home: HOME,
    defaultAlias: 'scratch',
    projects: [
      { alias: 'scratch', cwd: '/w/scratch' },
      { alias: 'bookmarks', cwd: '/w/bookmarks' },
    ],
  });
  const VERSION_TEXT = versionText({ machine: MACHINE, version: VERSION });
  const MODE_USAGE = notices.usage('!mode ask|auto');

  const setMode = (mode: Mode): OwnerInput => ({ type: 'set_mode', mode, announce: true });

  type Answer = (thread: ThreadRef) => Entry[];
  type Row = {
    texts: readonly string[];
    /** Typed as a reply in the thread of the running session `s-dm`, which is in mode ask. */
    inThread: Answer;
    /** Typed as a direct message at top level; absent when the answer is the same. */
    elsewhere?: Answer;
  };

  const rows: Row[] = [
    {
      texts: ['!help', '!도움말', '!HELP', '！help', '!help me'],
      inThread: (thread) => [saidText(thread, HELP)],
    },
    { texts: ['!status', '!상태'], inThread: (thread) => [saidText(thread, STATUS)] },
    { texts: ['!projects'], inThread: (thread) => [saidText(thread, PROJECTS)] },
    { texts: ['!version'], inThread: (thread) => [saidText(thread, VERSION_TEXT)] },
    {
      texts: ['!stop', '!중지', '!STOP', '！stop', '!stop now', '!stop everything at once', '!stop now all'],
      // In its thread the session answers.
      inThread: () => [delivered('s-dm', STOP)],
      // Elsewhere there is exactly one busy session, so that one is meant, and the bridge
      // answers where the command was typed.
      elsewhere: (thread) => [delivered('s-dm', STOP), saidCard(thread, notices.stoppedAll(1))],
    },
    {
      texts: ['!stop all', '!중지 all', '!stop ALL', '!stop all now'],
      inThread: (thread) => [delivered('s-dm', STOP), saidCard(thread, notices.stoppedAll(1))],
    },
    {
      texts: ['!mode auto', '!auto', '!자동', '!mode AUTO'],
      inThread: () => [delivered('s-dm', setMode('auto'))],
      elsewhere: (thread) => [saidCard(thread, notices.needsThread('!mode'))],
    },
    {
      texts: ['!mode ask', '!ask', '!승인'],
      inThread: () => [delivered('s-dm', setMode('ask'))],
      elsewhere: (thread) => [saidCard(thread, notices.needsThread('!mode'))],
    },
    {
      texts: ['!mode'],
      inThread: (thread) => [saidCard(thread, notices.modeIs('ask'))],
      elsewhere: (thread) => [saidCard(thread, notices.needsThread('!mode'))],
    },
    {
      // A wrong word, and a wrong number of arguments: nothing changes, wherever it was typed.
      texts: ['!mode bogus', '!mode ask now', '!mode ask auto', '!auto now', '!자동 ask', '!mode auto,'],
      inThread: (thread) => [saidCard(thread, MODE_USAGE)],
    },
    {
      texts: ['!new'],
      inThread: () => [delivered('s-dm', { type: 'fresh' })],
      elsewhere: (thread) => [saidCard(thread, notices.needsThread('!new'))],
    },
    {
      texts: ['!new now', '!new fix the tests'],
      inThread: (thread) => [saidCard(thread, notices.usage('!new'))],
    },
    {
      texts: ['!sessions'],
      inThread: (thread) => [saidCard(thread, notices.commandUnavailable('sessions'))],
    },
    { texts: ['!diff'], inThread: (thread) => [saidCard(thread, notices.commandUnavailable('diff'))] },
    {
      texts: ['!bind bookmarks', '!bind'],
      inThread: (thread) => [saidCard(thread, notices.commandUnavailable('bind'))],
    },
    { texts: ['!unbind'], inThread: (thread) => [saidCard(thread, notices.commandUnavailable('unbind'))] },
    {
      texts: ['!frobnicate', '!frobnicate now'],
      inThread: (thread) => [saidCard(thread, notices.unknownCommand('frobnicate', AVAILABLE_COMMANDS))],
    },
    {
      texts: ['!'],
      inThread: (thread) => [saidCard(thread, notices.unknownCommand('', AVAILABLE_COMMANDS))],
    },
    // Nothing an agent could work on: answered as help, which also shows that this machine listens.
    { texts: ['', '  ', ME], inThread: (thread) => [saidText(thread, HELP)] },
  ];

  for (const row of rows) {
    for (const text of row.texts) {
      it(
        `${JSON.stringify(text)} in the thread of a session leads to what the table says`,
        QUICK,
        async () => {
          const on = world({ sessions: fourSessions() });
          const acts = await handled(on, dm(text, { threadTs: ROOT_TS }));
          assert.deepEqual(acts, [...takenDm(), ...row.inThread(DM_THREAD)]);
        },
      );

      it(
        `${JSON.stringify(text)} outside the thread of a session leads to what the table says`,
        QUICK,
        async () => {
          const on = world({ sessions: fourSessions() });
          const acts = await handled(on, dm(text));
          assert.deepEqual(acts, [...takenDm(), ...(row.elsewhere ?? row.inThread)(DM_TOP)]);
        },
      );
    }
  }

  it('has a row for every command there is, and for one that is none', () => {
    const typed = rows.flatMap((row) => row.texts.map((text) => parseCommand(text)));
    const names = new Set(
      typed.flatMap((command) => (command !== undefined && 'name' in command ? [command.name] : [])),
    );
    const all = [
      'help',
      'status',
      'projects',
      'sessions',
      'stop',
      'mode',
      'new',
      'diff',
      'version',
      'bind',
      'unbind',
    ];
    assert.deepEqual([...names].sort(), all.sort());
    assert.ok(typed.some((command) => command !== undefined && 'unknown' in command));
  });

  it('answers a command in a channel in the thread its message starts', QUICK, async () => {
    const on = world({ sessions: fourSessions() });
    const event = inChannel(`${ME} !version`);
    assert.deepEqual(await handled(on, event), [
      claimed(messageKey(event.ref)),
      saidText(CHANNEL_TOP, VERSION_TEXT),
    ]);
  });

  it('carries out a command behind directives as that command, and starts no task', QUICK, async () => {
    for (const text of ['auto: !stop', 'codex: [bookmarks] !stop', 'auto:!stop', `${THEM} !stop`]) {
      const on = world({ sessions: fourSessions() });
      assert.deepEqual(
        await handled(on, dm(text)),
        [...takenDm(), delivered('s-dm', STOP), saidCard(DM_TOP, notices.stoppedAll(1))],
        text,
      );
    }
  });

  it('says which mode the session of the thread is in', QUICK, async () => {
    const on = world({ sessions: fourSessions() });
    const event = inChannel('!mode', { threadTs: ROOT_TS });
    assert.deepEqual(await handled(on, event), [
      claimed(messageKey(event.ref)),
      saidCard(CHANNEL_THREAD, notices.modeIs('auto')),
    ]);
  });

  it(
    'hands a mode switch to the session also on a machine without automatic mode: the session answers',
    QUICK,
    async () => {
      const on = world({ sessions: fourSessions(), deps: { autoAvailable: false } });
      assert.deepEqual(await handled(on, dm('!mode auto', { threadTs: ROOT_TS })), [
        ...takenDm(),
        delivered('s-dm', setMode('auto')),
      ]);
    },
  );

  it('names in the help only the agents this machine runs', QUICK, async () => {
    const on = world({ deps: { agents: ['claude'] } });
    const expected = helpText({ machine: MACHINE, agents: ['claude'], commands: AVAILABLE_COMMANDS });
    assert.notEqual(expected, HELP);
    assert.deepEqual(await handled(on, dm('!help')), [...takenDm(), saidText(DM_TOP, expected)]);
  });

  it(
    'shows a directory inside the home directory from there, in the projects and in the status',
    QUICK,
    async () => {
      const inside = `${HOME}/work/inside`;
      const projects: Projects = {
        aliases: ['inside'],
        defaultAlias: 'inside',
        open: () => ({ cwd: inside }),
      };
      const running = session('s-dm', DM_THREAD, { phase: 'running', project: 'inside', cwd: inside });
      const on = world({ sessions: [running], deps: { projects } });
      const acts = await handled(
        on,
        dm('!projects'),
        dm('!status', { ref: { channel: DM, ts: sentAgo(900) } }),
      );
      const texts = acts.flatMap((entry) =>
        entry.op === 'post' && entry.message.kind === 'markdown' ? [entry.message.text] : [],
      );
      assert.deepEqual(texts, [
        projectsText({
          machine: MACHINE,
          home: HOME,
          defaultAlias: 'inside',
          projects: [{ alias: 'inside', cwd: inside }],
        }),
        statusText({
          machine: MACHINE,
          home: HOME,
          version: VERSION,
          maxRunningTurns: 2,
          sessions: [running],
        }),
      ]);
      for (const shown of texts) {
        assert.ok(shown.includes('~/work/inside'), shown);
        assert.equal(shown.includes(HOME), false, shown);
      }
    },
  );

  describe('!projects on a machine with a project that cannot be used', () => {
    const second: MessageRef = { channel: DM, ts: sentAgo(900) };

    /** The list with the project `bookmarks` as one that cannot be used, for `reason`. */
    const listed = (reason: string): string =>
      projectsText({
        machine: MACHINE,
        home: HOME,
        defaultAlias: 'scratch',
        projects: [
          { alias: 'scratch', cwd: '/w/scratch' },
          { alias: 'bookmarks', cwd: '', problem: reason },
        ],
      });

    /** What the bridge does for the list, and then for a task that is started in the project. */
    const listedThenRefused = (reason: string): Entry[] => [
      ...takenDm(),
      saidText(DM_TOP, listed(reason)),
      claimed(messageKey(second)),
      saidCard({ channel: DM, threadTs: second.ts }, notices.projectUnavailable('bookmarks', reason)),
    ];

    it('names the project with the reason a task started in it is told', QUICK, async () => {
      const reason = 'the directory does not exist';
      const on = world({ unusable: { bookmarks: reason } });
      const acts = await handled(on, dm('!projects'), dm('[bookmarks] fix the tests', { ref: second }));
      assert.deepEqual(acts, listedThenRefused(reason));
      // The reason stands in the list, in the place of a directory there is none of.
      assert.ok(listed(reason).includes(reason));
      assert.notEqual(listed(reason), listed(''));
    });

    const thrown: { name: string; thrown: unknown; reason: string }[] = [
      {
        name: 'an error of a kind of its own, with a cause and a field that names a path',
        thrown: Object.assign(
          new RangeError('the directory is protected', { cause: new Error('EACCES: /w/private') }),
          { path: '/w/private' },
        ),
        reason: 'the directory is protected',
      },
      { name: 'an error without a message', thrown: new Error(''), reason: '' },
      { name: 'a text that is no error', thrown: 'the directory /w/private does not exist', reason: '' },
      { name: 'nothing at all', thrown: undefined, reason: '' },
    ];

    for (const { name, thrown: failure, reason } of thrown) {
      const given = reason === '' ? 'no reason' : 'the message as the reason and nothing else';
      it(
        `gives ${given} when Projects.open throws ${name}, in the list as in the notice`,
        QUICK,
        async () => {
          const projects: Projects = {
            aliases: ALIASES,
            defaultAlias: 'scratch',
            open(alias: string): { cwd: string } {
              if (alias === 'bookmarks') throw failure;
              return { cwd: '/w/scratch' };
            },
          };
          const on = world({ deps: { projects } });
          const acts = await handled(on, dm('!projects'), dm('[bookmarks] fix the tests', { ref: second }));
          assert.deepEqual(acts, listedThenRefused(reason));
          const shown = JSON.stringify(acts);
          for (const hidden of ['RangeError', 'EACCES', '/w/private']) {
            assert.equal(shown.includes(hidden), false, hidden);
          }
        },
      );
    }
  });

  it('reports the status of a machine that names no home, version or limit', QUICK, async () => {
    const on = world({ deps: { home: undefined, version: undefined, maxRunningTurns: undefined } });
    assert.deepEqual(await handled(on, dm('!status')), [
      ...takenDm(),
      saidText(DM_TOP, statusText({ machine: MACHINE, sessions: [] })),
    ]);
    const other = world({ deps: { version: undefined } });
    assert.deepEqual(await handled(other, dm('!version')), [
      ...takenDm(),
      saidText(DM_TOP, versionText({ machine: MACHINE })),
    ]);
  });

  describe('!status on a machine with tasks that wait for their project', () => {
    /** Where the command is typed: a top-level message of its own, and the thread it starts. */
    const asked: MessageRef = { channel: DM, ts: sentAgo(900) };
    const askedTop: ThreadRef = { channel: DM, threadTs: asked.ts };
    /** A task that waits in a thread of its own, started by a message of its own. */
    const waitingSince = (id: string, agoMs: number, over: Partial<ChoiceRecord> = {}): ChoiceRecord =>
      waitingTask({
        id,
        thread: { channel: DM, threadTs: sentAgo(agoMs) },
        message: { id: sentAgo(agoMs), text: 'fix the tests' },
        createdAt: NOW - agoMs,
        ...over,
      });
    const status = (waitingForProject: number | undefined, sessions: SessionRecord[] = []): string =>
      statusText({
        machine: MACHINE,
        home: HOME,
        version: VERSION,
        maxRunningTurns: 2,
        sessions,
        waitingForProject,
      });

    for (const tasks of [1, 2, 3]) {
      it(`says that ${tasks} wait, in one line below the sessions, wherever it is typed`, QUICK, async () => {
        const choices = [3_000, 4_000, 5_000]
          .slice(0, tasks)
          .map((ago, index) => waitingSince(`c-${index}`, ago));
        for (const event of [dm('!status', { ref: asked }), dm('!상태', { ref: asked, threadTs: ROOT_TS })]) {
          const on = world({ sessions: fourSessions(), choices });
          const thread = event.threadTs === undefined ? askedTop : DM_THREAD;
          const text = status(tasks, fourSessions().slice(0, 2));
          assert.deepEqual(await handled(on, event), [
            claimed(messageKey(asked)),
            keptConversation(DM),
            saidText(thread, text),
          ]);
          // The line is one more than the status of the same machine without such a task has.
          const line = text.slice(STATUS.length);
          assert.ok(text.startsWith(STATUS) && line.startsWith('\n\n'), text);
          assert.equal(line.slice(2).includes('\n'), false, 'one line');
          assert.ok(line.includes(`${tasks}개`), line);
        }
      });
    }

    it('says so also where no session is listed', QUICK, async () => {
      const on = world({ choices: [waitingSince('c-0', 3_000)] });
      assert.deepEqual(await handled(on, dm('!status', { ref: asked })), [
        claimed(messageKey(asked)),
        keptConversation(DM),
        saidText(askedTop, status(1)),
      ]);
      assert.notEqual(status(1), status(undefined));
    });

    it(
      'holds no word about them once none waits: the text is that of a machine that never asked',
      QUICK,
      async () => {
        const on = world({ sessions: fourSessions(), choices: [waitingSince('c-0', 3_000)] });
        // The one task that waited is cancelled: its line goes with it.
        const cancel = click({
          actionId: ACTIONS.cancelChoice,
          value: 'c-0',
          on: { channel: DM, ts: CARD_TS },
          threadTs: sentAgo(3_000),
        });
        await handled(on, cancel);
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(await next(on, dm('!status', { ref: asked })), [
          claimed(messageKey(asked)),
          keptConversation(DM),
          saidText(askedTop, STATUS),
        ]);
      },
    );

    it(
      'counts the tasks that wait at that moment and ends none: not a record whose thread holds a session, and not one whose time is over',
      QUICK,
      async () => {
        const on = world({ sessions: fourSessions(), choices: [waitingSince('c-open', 3_000)] });
        // A record its task left behind when it began, and one whose time ran out unseen.
        on.memory.putChoice(waitingSince('c-started', 20_000, { thread: DM_THREAD }));
        on.memory.putChoice(waitingSince('c-late', TTL + 1_000));
        const before = on.memory.listChoices();
        assert.equal(before.length, 3);
        assert.deepEqual(await handled(on, dm('!status', { ref: asked })), [
          claimed(messageKey(asked)),
          keptConversation(DM),
          saidText(askedTop, status(1, fourSessions().slice(0, 2))),
        ]);
        assert.deepEqual(on.memory.listChoices(), before, 'the question left every record as it was');
      },
    );

    it('counts a task until its time is over, to the millisecond', QUICK, async () => {
      for (const [age, counted] of [
        [TTL - 1, 1],
        [TTL, 0],
      ] as const) {
        const on = world();
        on.memory.putChoice(waitingSince('c-0', age));
        const acts = await handled(on, dm('!status', { ref: asked }));
        assert.deepEqual(acts.at(-1), saidText(askedTop, status(counted)), String(age));
        assert.equal(on.memory.listChoices().length, 1, 'the question ended nothing');
      }
    });
  });

  describe('!stop outside the thread of a session', () => {
    const busyPhases: readonly SessionPhase[] = ['queued', 'starting', 'running', 'waiting_approval'];
    const restingPhases: readonly SessionPhase[] = ['idle', 'dormant', 'failed'];
    const threadOfTask = (index: number): ThreadRef => ({
      channel: CHANNEL,
      threadTs: sentAgo(40_000 + index),
    });
    /** Sessions in the given phases, the first one the most recently active. */
    const tasks = (phases: readonly SessionPhase[]): SessionRecord[] =>
      phases.map((phase, index) =>
        session(`s-${index + 1}`, threadOfTask(index), { phase, activeAt: NOW - 1_000 * (index + 1) }),
      );

    for (const phase of busyPhases) {
      it(
        `stops the one session that is ${phase}, and says so where the command was typed`,
        QUICK,
        async () => {
          const on = world({ sessions: tasks([...restingPhases, phase]) });
          assert.deepEqual(await handled(on, dm('!stop')), [
            ...takenDm(),
            delivered('s-4', STOP),
            saidCard(DM_TOP, notices.stoppedAll(1)),
          ]);
        },
      );
    }

    it('says so when no session is busy, and stops none of those that rest', QUICK, async () => {
      for (const phases of [[], restingPhases]) {
        const on = world({ sessions: tasks(phases) });
        assert.deepEqual(await handled(on, dm('!stop')), [
          ...takenDm(),
          saidCard(DM_TOP, notices.stoppedAll(0)),
        ]);
      }
    });

    it(
      'stops none of several busy sessions, and says how many there are and how to stop one or all',
      QUICK,
      async () => {
        for (const phases of [
          busyPhases.slice(0, 2),
          busyPhases,
          [...busyPhases, ...restingPhases, 'running' as const],
        ]) {
          const on = world({ sessions: tasks(phases) });
          const busy = phases.filter((phase) => busyPhases.includes(phase)).length;
          assert.deepEqual(await handled(on, dm('!stop')), [
            ...takenDm(),
            saidCard(DM_TOP, notices.severalBusy(busy)),
          ]);
        }
      },
    );

    it(
      'counts no session as stopped when the runner does not take the stop of the one busy session',
      QUICK,
      async () => {
        const on = world({ sessions: tasks(['running']) });
        on.sessions.deaf.add('s-1');
        assert.deepEqual(await handled(on, dm('!stop')), [
          ...takenDm(),
          delivered('s-1', STOP, false),
          saidCard(DM_TOP, notices.stoppedAll(0)),
        ]);
      },
    );
  });

  describe('!stop all', () => {
    const everyPhase: readonly SessionPhase[] = [
      'idle',
      'queued',
      'dormant',
      'starting',
      'failed',
      'running',
      'waiting_approval',
    ];
    const sessions = (): SessionRecord[] =>
      everyPhase.map((phase, index) =>
        session(
          `s-${phase}`,
          { channel: index === 1 ? DM : CHANNEL, threadTs: index === 1 ? ROOT_TS : sentAgo(40_000 + index) },
          { phase, activeAt: NOW - 1_000 * (index + 1) },
        ),
      );
    const stops = (deaf: readonly string[] = []): Entry[] =>
      ['queued', 'starting', 'running', 'waiting_approval'].map((phase) =>
        delivered(`s-${phase}`, STOP, !deaf.includes(`s-${phase}`)),
      );

    it('stops every busy session, the most recently active first, and says how many', QUICK, async () => {
      const on = world({ sessions: sessions() });
      assert.deepEqual(await handled(on, dm('!stop all')), [
        ...takenDm(),
        ...stops(),
        saidCard(DM_TOP, notices.stoppedAll(4)),
      ]);
    });

    it('does the same from the thread of a session, whose own task is one of them', QUICK, async () => {
      const on = world({ sessions: sessions() });
      assert.deepEqual(await handled(on, dm('!stop all', { threadTs: ROOT_TS })), [
        ...takenDm(),
        ...stops(),
        saidCard(DM_THREAD, notices.stoppedAll(4)),
      ]);
    });

    it('counts the sessions that took the stop', QUICK, async () => {
      const on = world({ sessions: sessions() });
      on.sessions.deaf.add('s-starting');
      on.sessions.deaf.add('s-running');
      assert.deepEqual(await handled(on, dm('!stop all')), [
        ...takenDm(),
        ...stops(['s-starting', 's-running']),
        saidCard(DM_TOP, notices.stoppedAll(2)),
      ]);
    });

    it('says that nothing is running when no session is busy', QUICK, async () => {
      const on = world({ sessions: [session('s-dm', DM_THREAD, { phase: 'idle' })] });
      assert.deepEqual(await handled(on, dm('!stop all')), [
        ...takenDm(),
        saidCard(DM_TOP, notices.stoppedAll(0)),
      ]);
    });
  });

  it('!stop in the thread of a session concerns that session, busy or not, and no other', QUICK, async () => {
    const on = world({ sessions: fourSessions() });
    const event = inChannel('!stop', { threadTs: ROOT_TS });
    assert.deepEqual(await handled(on, event), [claimed(messageKey(event.ref)), delivered('s-ch', STOP)]);
  });

  it('says nothing more when the runner does not take what a command hands it', QUICK, async () => {
    for (const text of ['!stop', '!mode auto', '!new']) {
      const on = world({ sessions: fourSessions() });
      on.sessions.deaf.add('s-dm');
      const acts = await handled(on, dm(text, { threadTs: ROOT_TS }));
      assert.deepEqual(
        acts.map((entry) => (entry.op === 'deliver' ? `deliver ${entry.taken}` : entry.op)),
        ['claim', 'setValue', 'deliver false'],
        text,
      );
    }
  });
});

// ----------------------------------------------------------------------------- late messages

describe('bridge: a message that is older than LATE_MS when it arrives', () => {
  const LATE_TS = sentAgo(LATE_MS + 1);
  const lateDm: MessageRef = { channel: DM, ts: LATE_TS };
  const lateInChannel: MessageRef = { channel: CHANNEL, ts: LATE_TS };
  const lateTop: ThreadRef = { channel: DM, threadTs: LATE_TS };

  const rows: { name: string; event: InboundMessage; thread: ThreadRef }[] = [
    { name: 'a new task', event: dm('fix the tests', { ref: lateDm }), thread: lateTop },
    {
      name: 'a new task in a channel',
      event: inChannel(`${ME} [bookmarks] run the build`, { ref: lateInChannel }),
      thread: { channel: CHANNEL, threadTs: LATE_TS },
    },
    {
      name: 'a reply to a session',
      event: dm('one more thing', { ref: lateDm, threadTs: ROOT_TS }),
      thread: DM_THREAD,
    },
    {
      name: 'a stop in the thread of a session',
      event: dm('!stop', { ref: lateDm, threadTs: ROOT_TS }),
      thread: DM_THREAD,
    },
    { name: 'a stop of everything', event: dm('!stop all', { ref: lateDm }), thread: lateTop },
    { name: 'a mode switch', event: dm('!mode auto', { ref: lateDm, threadTs: ROOT_TS }), thread: DM_THREAD },
    { name: 'a question that changes nothing', event: dm('!help', { ref: lateDm }), thread: lateTop },
    { name: 'a word that is no command', event: dm('!frobnicate', { ref: lateDm }), thread: lateTop },
    {
      name: 'a message that would only be told why it starts nothing',
      event: dm('[bookmark] fix', { ref: lateDm }),
      thread: lateTop,
    },
    {
      name: 'a message with files',
      event: dm('look at this', { ref: lateDm, subtype: 'file_share', hasFiles: true }),
      thread: lateTop,
    },
  ];

  for (const { name, event, thread } of rows) {
    it(`claims ${name}, tells its thread once, and does not carry it out`, QUICK, async () => {
      const on = world({ sessions: [session('s-dm', DM_THREAD, { phase: 'running' })] });
      const first = event.surface === 'dm' ? takenDm(event.ref) : [claimed(messageKey(event.ref))];
      const told = [...first, saidCard(thread, notices.arrivedLate())];
      assert.deepEqual(await handled(on, event), told);
      // Delivered again, it is a message that was seen before.
      assert.deepEqual(await handled(on, event, event), [
        ...told,
        seenBefore(messageKey(event.ref)),
        seenBefore(messageKey(event.ref)),
      ]);
    });
  }

  it(
    'carries out a message that is exactly LATE_MS old, and not one that is a millisecond older',
    QUICK,
    async () => {
      const ages: [number, boolean][] = [
        [0, true],
        [LATE_MS - 1, true],
        [LATE_MS, true],
        [LATE_MS + 1, false],
        [LATE_MS * 10, false],
      ];
      for (const [age, carriedOut] of ages) {
        const on = world({ aliases: ALONE });
        const acts = await handled(on, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(age) } }));
        assert.equal(
          acts.some((entry) => entry.op === 'begin'),
          carriedOut,
          `${age} ms old`,
        );
      }
    },
  );

  it('goes by the clock at the moment the message arrives', QUICK, async () => {
    const on = world({ aliases: ALONE });
    on.clock.advance(LATE_MS - 1_000);
    await on.bridge.handle(dm('fix the tests'));
    on.clock.advance(1);
    await on.bridge.handle(dm('fix the docs', { ref: { channel: DM, ts: sentAgo(999) } }));
    const late: MessageRef = { channel: DM, ts: sentAgo(1_001) };
    await on.bridge.handle(dm('fix the build', { ref: late }));
    const begun = on.acts().flatMap((entry) => (entry.op === 'begin' ? [entry.message.text] : []));
    assert.deepEqual(begun, ['fix the tests', 'fix the docs']);
    assert.deepEqual(on.acts().at(-1), saidCard({ channel: DM, threadTs: late.ts }, notices.arrivedLate()));
  });

  it('carries out a message whose timestamp lies ahead of this machine’s clock', QUICK, async () => {
    const on = world({ aliases: ALONE });
    const acts = await handled(on, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(-5_000) } }));
    assert.equal(acts.filter((entry) => entry.op === 'begin').length, 1);
  });

  for (const ts of [
    'yesterday',
    '1e9',
    '0x65a0bc00',
    '-1700000000',
    'Infinity',
    'NaN',
    ` ${TS}`,
    `${TS}s`,
    '9'.repeat(400),
  ]) {
    it(
      `does not carry out a message whose timestamp ${JSON.stringify(ts.slice(0, 20))} is no time`,
      QUICK,
      async () => {
        const on = world();
        const ref: MessageRef = { channel: DM, ts };
        assert.deepEqual(await handled(on, dm('fix the tests', { ref })), [
          ...takenDm(ref),
          saidCard({ channel: DM, threadTs: ts }, notices.arrivedLate()),
        ]);
      },
    );
  }

  it('says nothing about a late message that is not for this bot', QUICK, async () => {
    const on = world();
    assert.deepEqual(await handled(on, inChannel('fix the tests', { ref: lateInChannel })), []);
    assert.deepEqual(on.memory.writes, []);
  });
});

// ----------------------------------------------------------------------------- edits and deletions

describe('bridge: an edit or a deletion', () => {
  /** A first message that has waited for two minutes: an edit is not a message, and is never late. */
  const FIRST_TS = sentAgo(120_000);
  const CHANNEL_FIRST_TS = sentAgo(110_000);
  const HANDED_OVER_TS = sentAgo(130_000);
  const BARE_TS = sentAgo(140_000);

  function waitingSessions(): SessionRecord[] {
    return [
      // A reply that waits in the session of a direct-message thread.
      session('s-dm', DM_THREAD, { phase: 'queued', waiting: [{ id: TS, text: 'one more thing' }] }),
      // The first message of a task, typed as "fix the tests", which still waits for a slot.
      session(
        's-first',
        { channel: DM, threadTs: FIRST_TS },
        {
          phase: 'queued',
          waiting: [{ id: FIRST_TS, text: 'fix the tests', directives: DEFAULTS }],
        },
      ),
      // The first message of a channel task, typed as "<@bot> [bookmarks] run the build".
      session(
        's-channel',
        { channel: CHANNEL, threadTs: CHANNEL_FIRST_TS },
        {
          phase: 'queued',
          project: 'bookmarks',
          cwd: '/w/bookmarks',
          waiting: [
            { id: CHANNEL_FIRST_TS, text: 'run the build', directives: chose('claude', 'bookmarks', 'ask') },
          ],
        },
      ),
      // A session whose agent has taken everything it was sent.
      session('s-running', { channel: DM, threadTs: HANDED_OVER_TS }, { phase: 'running' }),
      // The first message of a task, typed as "fix the tests", that waits without what it chose.
      session(
        's-bare',
        { channel: DM, threadTs: BARE_TS },
        { phase: 'queued', waiting: [{ id: BARE_TS, text: 'fix the tests' }] },
      ),
    ];
  }

  const reply = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
    dm(text, { threadTs: ROOT_TS, subtype: 'message_changed', ...over });
  const first = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
    dm(text, { ref: { channel: DM, ts: FIRST_TS }, subtype: 'message_changed', ...over });
  const channelFirst = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
    inChannel(text, { ref: { channel: CHANNEL, ts: CHANNEL_FIRST_TS }, subtype: 'message_changed', ...over });
  const bare = (text: string): InboundMessage =>
    dm(text, { ref: { channel: DM, ts: BARE_TS }, subtype: 'message_changed' });
  const deletion = (over: Partial<InboundMessage> = {}): InboundMessage =>
    dm('', { subtype: 'message_deleted', ...over });

  const retractOf = (sessionId: string, messageId: string): Entry[] => [
    delivered(sessionId, { type: 'retract', messageId }),
  ];

  type Row = {
    name: string;
    /** What the machine is like when the edit arrives, where that is not as it was when the message was typed. */
    machine?: Pick<Seed, 'deps' | 'unusable'>;
    event: InboundMessage;
    expect: Entry[];
  };

  const rows: Row[] = [
    // ---- a reply that waits
    {
      name: 'an edit that leaves the text as it is (a link preview was added)',
      event: reply('one more thing'),
      expect: [],
    },
    {
      name: 'an edit that leaves the text and adds a file',
      event: reply('one more thing', { hasFiles: true }),
      expect: [],
    },
    {
      name: 'an edit that puts a mention of this bot in front of the same text',
      event: reply(`${ME} one more thing`),
      expect: [],
    },
    { name: 'an edit that changes the text', event: reply('something else'), expect: retractOf('s-dm', TS) },
    {
      name: 'an edit that replaces the text, as a deletion of a message with replies is reported',
      event: reply('This message was deleted.'),
      expect: retractOf('s-dm', TS),
    },
    {
      name: 'an edit that makes it a command, which is not carried out',
      event: reply('!stop'),
      expect: retractOf('s-dm', TS),
    },
    {
      name: 'an edit that addresses it to someone else',
      event: reply(`${THEM} one more thing`),
      expect: retractOf('s-dm', TS),
    },
    { name: 'an edit that leaves nothing of it', event: reply(''), expect: retractOf('s-dm', TS) },
    { name: 'a deletion', event: deletion({ threadTs: ROOT_TS }), expect: retractOf('s-dm', TS) },
    {
      name: 'an edit of another message of the thread, which the agent has taken already',
      event: reply('something else', { ref: { channel: DM, ts: sentAgo(700) } }),
      expect: [],
    },
    {
      name: 'a deletion of another message of the thread',
      event: deletion({ ref: { channel: DM, ts: sentAgo(700) }, threadTs: ROOT_TS }),
      expect: [],
    },

    // ---- the first message of a task that waits
    {
      name: 'an edit of a first message that leaves the text as it is',
      event: first('fix the tests'),
      expect: [],
    },
    {
      name: 'an edit of a first message that names itself as its thread',
      event: first('fix the tests', { threadTs: FIRST_TS }),
      expect: [],
    },
    {
      name: 'an edit of a first message that changes the prompt',
      event: first('fix the docs'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message that makes it a command, which is not answered',
      event: first('!status'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message after which it would only get a notice, which is not posted',
      event: first('[bookmark] fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message whose thread timestamp is empty',
      event: first('fix the docs', { threadTs: '' }),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      // A deletion is one whatever the event still says the message held.
      name: 'a deletion that still carries the text of the message',
      event: dm('one more thing', { threadTs: ROOT_TS, subtype: 'message_deleted' }),
      expect: retractOf('s-dm', TS),
    },
    {
      name: 'a deletion of a first message',
      event: deletion({ ref: { channel: DM, ts: FIRST_TS } }),
      expect: retractOf('s-first', FIRST_TS),
    },

    // ---- the first message of a task that waits: what it chose besides its prompt
    {
      name: 'an edit of a first message that names another agent and leaves the prompt as it is',
      event: first('codex: fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message that asks for automatic mode and leaves the prompt as it is',
      event: first('auto: fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message that names another project and leaves the prompt as it is',
      event: first('[bookmarks] fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit of a first message that spells out the agent, the project and the mode it began with',
      event: first('claude: ask: [scratch] fix the tests'),
      expect: [],
    },
    {
      name: 'an edit of a first message that spells them out in another order',
      event: first('scratch: ask: claude: fix the tests'),
      expect: [],
    },
    {
      // The task began in ask and would begin in ask: on this machine the word selects nothing.
      name: 'an edit of a first message that asks for automatic mode on a machine without it',
      machine: { deps: { autoAvailable: false } },
      event: first('auto: fix the tests'),
      expect: [],
    },
    {
      name: 'an edit that leaves a first message as it is, on a machine that does not run its agent any more',
      machine: { deps: { agents: ['codex'] } },
      event: first('fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit that leaves a first message as it is, when its project cannot be opened any more',
      machine: { unusable: { scratch: 'the directory does not exist' } },
      event: first('fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },
    {
      name: 'an edit that leaves a first message as it is, on a machine whose default agent is another now',
      machine: { deps: { defaultAgent: 'codex' } },
      event: first('fix the tests'),
      expect: retractOf('s-first', FIRST_TS),
    },

    // ---- a first message that waits without what it chose: only its text decides
    {
      name: 'an edit that names another agent in a first message that waits without what it chose',
      event: bare('codex: fix the tests'),
      expect: [],
    },
    {
      name: 'an edit that changes the prompt of a first message that waits without what it chose',
      event: bare('fix the docs'),
      expect: retractOf('s-bare', BARE_TS),
    },

    // ---- the first message of a channel task that waits
    {
      name: 'an edit of a channel message that leaves the text as it is',
      event: channelFirst(`${ME} [bookmarks] run the build`),
      expect: [],
    },
    {
      name: 'an edit of a channel message that changes the prompt',
      event: channelFirst(`${ME} [bookmarks] run the tests`),
      expect: retractOf('s-channel', CHANNEL_FIRST_TS),
    },
    {
      name: 'an edit of a channel message that takes the mention of this bot away',
      event: channelFirst('[bookmarks] run the build'),
      expect: retractOf('s-channel', CHANNEL_FIRST_TS),
    },
    {
      name: 'an edit of a channel message that takes its project away',
      event: channelFirst(`${ME} run the build`),
      expect: retractOf('s-channel', CHANNEL_FIRST_TS),
    },
    {
      name: 'an edit of a channel message that names the agent it began with',
      event: channelFirst(`${ME} claude: [bookmarks] run the build`),
      expect: [],
    },
    {
      name: 'an edit of a channel message that names another agent and leaves the prompt as it is',
      event: channelFirst(`${ME} [bookmarks] codex: run the build`),
      expect: retractOf('s-channel', CHANNEL_FIRST_TS),
    },
    {
      name: 'an edit of a channel message that asks for automatic mode and leaves the prompt as it is',
      event: channelFirst(`${ME} auto: [bookmarks] run the build`),
      expect: retractOf('s-channel', CHANNEL_FIRST_TS),
    },

    // ---- nothing that waits
    {
      name: 'an edit of a message the agent has taken already',
      event: dm('something else', { ref: { channel: DM, ts: HANDED_OVER_TS }, subtype: 'message_changed' }),
      expect: [],
    },
    {
      name: 'a deletion of a message the agent has taken already',
      event: deletion({ ref: { channel: DM, ts: HANDED_OVER_TS } }),
      expect: [],
    },
    {
      name: 'an edit in a thread that holds no session',
      event: reply('something else', { threadTs: EMPTY_ROOT_TS }),
      expect: [],
    },
    {
      name: 'an edit of a message with the timestamp of a waiting one, in another conversation',
      event: inChannel('something else', { threadTs: ROOT_TS, subtype: 'message_changed' }),
      expect: [],
    },
    {
      name: 'an edit of a top-level message nobody is holding',
      event: dm('something else', { subtype: 'message_changed' }),
      expect: [],
    },
  ];

  for (const { name, machine, event, expect } of rows) {
    it(`${expect.length === 0 ? 'drops' : 'takes the waiting message back on'} ${name}`, QUICK, async () => {
      const on = world({ ...machine, sessions: waitingSessions() });
      assert.deepEqual(await handled(on, event), expect);
      assert.deepEqual(on.memory.writes, [], 'nothing is stored');
      // Delivered again, it finds nothing waiting.
      assert.deepEqual(await handled(on, event, event), expect);
    });
  }

  const strangers: { name: string; over: Partial<InboundMessage>; deps?: Partial<BridgeDeps> }[] = [
    { name: 'another user', over: { userId: STRANGER } },
    { name: 'the owner id in another workspace', over: { teamId: OTHER_TEAM } },
    { name: 'a bot', over: { userId: SELF, botId: SELF_BOT_ID } },
    { name: 'a bot that names the owner as its user', over: { botId: OTHER_BOT_ID } },
    { name: 'nobody the event names', over: { userId: undefined } },
    {
      name: 'the owner, on a bridge that does not know its app yet',
      over: {},
      deps: { owner: { teamId: TEAM, ownerUserId: OWNER, appId: '' } },
    },
  ];

  for (const { name, over, deps } of strangers) {
    it(
      `does not even look for a waiting message when ${name} wrote the message that changed`,
      QUICK,
      async () => {
        for (const event of [reply('something else', over), deletion({ threadTs: ROOT_TS, ...over })]) {
          const on = world({ sessions: waitingSessions(), ...(deps !== undefined && { deps }) });
          await on.bridge.handle(event);
          assert.deepEqual(on.journal, [], event.subtype);
          assert.deepEqual(on.memory.writes, [], event.subtype);
        }
      },
    );
  }

  it('takes no other change of a message for an edit or a deletion', QUICK, async () => {
    for (const subtype of ['message_replied', 'MESSAGE_CHANGED', 'message_changed ', 'channel_join', '']) {
      const on = world({ sessions: waitingSessions() });
      await on.bridge.handle(reply('something else', { subtype }));
      assert.deepEqual(on.journal, [], JSON.stringify(subtype));
    }
  });

  it('says nothing when the runner does not take the retraction', QUICK, async () => {
    const on = world({ sessions: waitingSessions() });
    on.sessions.deaf.add('s-dm');
    assert.deepEqual(await handled(on, reply('something else')), [
      delivered('s-dm', { type: 'retract', messageId: TS }, false),
    ]);
  });

  it(
    'takes back the one of several waiting messages that changed, and leaves the others',
    QUICK,
    async () => {
      const earlier: MessageRef = { channel: DM, ts: sentAgo(3_000) };
      const later: MessageRef = { channel: DM, ts: sentAgo(700) };
      const on = world({
        sessions: [
          session('s-dm', DM_THREAD, {
            phase: 'queued',
            waiting: [
              { id: earlier.ts, text: 'first this' },
              { id: TS, text: 'one more thing' },
              { id: later.ts, text: 'and then that' },
            ],
          }),
        ],
      });
      const events = [
        // Unchanged, changed, and deleted.
        reply('first this', { ref: earlier }),
        reply('something else'),
        deletion({ ref: later, threadTs: ROOT_TS }),
      ];
      assert.deepEqual(await handled(on, ...events), [
        ...retractOf('s-dm', TS),
        ...retractOf('s-dm', later.ts),
      ]);
    },
  );

  it(
    'takes back a message that waits with what it chose when the edit would begin no task, also with the same text',
    QUICK,
    async () => {
      // Only the message a session began with carries what it chose. Should one ever wait as a
      // reply, an edit that reads as a reply begins nothing, whatever its text.
      const on = world({
        sessions: [
          session('s-dm', DM_THREAD, {
            phase: 'queued',
            waiting: [{ id: TS, text: 'one more thing', directives: DEFAULTS }],
          }),
        ],
      });
      assert.deepEqual(await handled(on, reply('one more thing')), retractOf('s-dm', TS));
    },
  );

  /**
   * How the task of the tests below began. A message that names no project begins its task at
   * once on a machine with one project. On a machine with two it waits for its project, and its
   * task begins when the owner clicks the button of the default project: what the message chose
   * then names the project that was chosen for it.
   */
  const beginnings: { name: string; seed: Seed; chosen: boolean }[] = [
    { name: 'at once, on a machine with one project', seed: { aliases: ALONE }, chosen: false },
    { name: 'with a click on the card that asked for its project', seed: {}, chosen: true },
  ];

  for (const beginning of beginnings) {
    describe(`of a message that began a task ${beginning.name}, and waits for a slot`, () => {
      /** A machine whose slots are all taken, after the owner typed `text` as a direct message. */
      async function waitingFor(text: string, deps: Partial<BridgeDeps> = {}): Promise<World> {
        const on = world({ ...beginning.seed, deps });
        on.sessions.queues = true;
        await handled(on, dm(text));
        if (beginning.chosen) await handled(on, choose(0));
        const begins = on.acts().filter((entry) => entry.op === 'begin');
        assert.equal(begins.length, 1, 'a session is begun');
        return on;
      }

      /** What the bridge does for `events` on a machine that has done other things before. */
      async function afterwards(on: World, ...events: Inbound[]): Promise<Entry[]> {
        const before = on.acts().length;
        return (await handled(on, ...events)).slice(before);
      }

      const edited = (text: string): InboundMessage => dm(text, { subtype: 'message_changed' });

      it(
        'takes the message back when the owner corrects nothing but its mode: the task does not start in the mode that was typed first',
        QUICK,
        async () => {
          const on = await waitingFor('auto: fix it');
          assert.deepEqual(on.sessions.get('s-1')?.waiting, [
            { id: TS, text: 'fix it', directives: chose('claude', 'scratch', 'auto') },
          ]);
          assert.deepEqual(await afterwards(on, edited('ask: fix it')), retractOf('s-1', TS));
          assert.deepEqual(on.sessions.get('s-1')?.waiting, []);
        },
      );

      it('leaves the message waiting when an edit says the same in other words', QUICK, async () => {
        const on = await waitingFor('auto: fix it');
        const same = [
          'auto: fix it',
          'AUTO: fix it',
          'auto:   fix it',
          'claude: auto: fix it',
          '[scratch] auto: fix it',
          'ask: auto: fix it',
        ];
        for (const text of same) assert.deepEqual(await afterwards(on, edited(text)), [], text);
        assert.equal(on.sessions.get('s-1')?.waiting.length, 1);
      });

      it('never takes the message back for a mode the owner switched with a button', QUICK, async () => {
        const on = await waitingFor('fix the tests');
        const card: MessageRef = { channel: DM, ts: sentAgo(800) };
        const switched = await afterwards(
          on,
          click({ actionId: ACTIONS.setAuto, value: 's-1', on: card, threadTs: TS }),
          // The chat service reports the message again as it was typed.
          edited('fix the tests'),
          edited('ask: fix the tests'),
        );
        assert.deepEqual(
          switched.map((entry) => (entry.op === 'deliver' ? entry.input.type : entry.op)),
          ['claim', 'set_mode'],
        );
        // The session is in the mode of the button, and the message still says what it chose itself.
        assert.equal(on.sessions.get('s-1')?.mode, 'auto');
        assert.deepEqual(on.sessions.get('s-1')?.waiting, [
          { id: TS, text: 'fix the tests', directives: DEFAULTS },
        ]);
      });

      it('never takes the message back for a mode the owner switched with a command', QUICK, async () => {
        const on = await waitingFor('auto: fix the tests');
        const command = dm('!mode ask', { ref: { channel: DM, ts: sentAgo(800) }, threadTs: TS });
        const switched = await afterwards(on, command, edited('auto: fix the tests'));
        assert.deepEqual(
          switched.map((entry) => (entry.op === 'deliver' ? entry.input.type : entry.op)),
          ['claim', 'set_mode'],
        );
        assert.equal(on.sessions.get('s-1')?.mode, 'ask');
        assert.equal(on.sessions.get('s-1')?.waiting.length, 1);
      });

      it(
        'judges an edit by what the message chose, not by the mode the session was switched to since',
        QUICK,
        async () => {
          const on = await waitingFor('fix the tests');
          const card: MessageRef = { channel: DM, ts: sentAgo(800) };
          await afterwards(on, click({ actionId: ACTIONS.setAuto, value: 's-1', on: card, threadTs: TS }));
          // The message chose ask and would choose auto: that is a change, whatever the session is in.
          assert.deepEqual(await afterwards(on, edited('auto: fix the tests')), retractOf('s-1', TS));
        },
      );

      it('posts nothing for an edit, whatever the message would be told if it were new', QUICK, async () => {
        for (const text of ['[bookmark] fix it', 'bookmarks: fix it', 'codex: fix it', 'auto: fix it', '']) {
          const on = await waitingFor('fix it', { agents: ['claude'], autoAvailable: false });
          const acts = await afterwards(on, edited(text));
          // Automatic mode is not available on this machine: the task began in ask and would again.
          assert.deepEqual(acts, text === 'auto: fix it' ? [] : retractOf('s-1', TS), JSON.stringify(text));
        }
      });
    });
  }

  describe('of a message that named no project and began its task in the one the owner chose, which is not the default', () => {
    const edited = (text: string): InboundMessage => dm(text, { subtype: 'message_changed' });

    /** A machine whose slots are all taken, after the owner typed `fix it` and chose the second project. */
    async function chosenBesideTheDefault(): Promise<World> {
      const on = world();
      on.sessions.queues = true;
      await handled(on, dm('fix it'), choose(1));
      assert.deepEqual(on.sessions.get('s-1')?.waiting, [
        { id: TS, text: 'fix it', directives: chose('claude', 'bookmarks', 'ask') },
      ]);
      return on;
    }

    it(
      'asks for the project that was chosen for it: an edit that names none, or that one, changes nothing',
      QUICK,
      async () => {
        const on = await chosenBesideTheDefault();
        // The message as it was (a link preview was added), a default spelled out, and the project by its name.
        const same = [
          'fix it',
          'ask: fix it',
          'claude: fix it',
          '[bookmarks] fix it',
          'bookmarks: ask: fix it',
        ];
        for (const text of same) assert.deepEqual(await next(on, edited(text)), [], text);
        assert.equal(on.sessions.get('s-1')?.waiting.length, 1);
      },
    );

    it('is taken back by an edit that names another project, the default one too', QUICK, async () => {
      for (const text of ['scratch: fix it', '[scratch] fix it', 'ask: scratch: fix it']) {
        const on = await chosenBesideTheDefault();
        assert.deepEqual(await next(on, edited(text)), retractOf('s-1', TS), text);
      }
    });
  });
});

// ----------------------------------------------------------------------------- a deletion that names no user

describe('bridge: a deletion that names no user, by what it is about and by what the chat profile says of deletions', () => {
  /** What a bridge is told under a chat profile whose deletions name no author. */
  const NAMES_NO_AUTHOR: Partial<BridgeDeps> = { deletionNamesAuthor: false };

  /** The first message of a task that waits for a slot. */
  const FIRST_TS = sentAgo(120_000);
  /** A task at rest, and the reply that is kept in it on a day whose tokens are used up. */
  const KEPT_ROOT_TS = sentAgo(100_000);
  const KEPT_TS = sentAgo(90_000);
  /** A task whose agent has taken everything it was sent, and a reply of it. */
  const TAKEN_ROOT_TS = sentAgo(130_000);
  const TAKEN_TS = sentAgo(125_000);
  /** The message of a task that waits for its project, its thread and its card. */
  const ASKED_TS = sentAgo(70_000);
  const ASKED_THREAD: ThreadRef = { channel: DM, threadTs: ASKED_TS };
  const ASKED_CARD: MessageRef = { channel: DM, ts: sentAgo(69_000) };

  /**
   * A machine that holds a message waiting in each of the ways one can wait: queued behind a
   * turn that runs, as the first message of a task that waits for a slot, kept on a day whose
   * tokens are used up, and as the message of a task that waits for its project. One more task
   * works on everything it was sent.
   */
  function machine(deps: Partial<BridgeDeps> = {}): World {
    return world({
      deps,
      sessions: [
        session('s-dm', DM_THREAD, { phase: 'running', waiting: [{ id: TS, text: 'one more thing' }] }),
        session(
          's-first',
          { channel: DM, threadTs: FIRST_TS },
          { phase: 'queued', waiting: [{ id: FIRST_TS, text: 'fix the tests', directives: DEFAULTS }] },
        ),
        session(
          's-kept',
          { channel: DM, threadTs: KEPT_ROOT_TS },
          { phase: 'idle', waiting: [{ id: KEPT_TS, text: 'and the docs' }] },
        ),
        session('s-taken', { channel: DM, threadTs: TAKEN_ROOT_TS }, { phase: 'running' }),
      ],
      choices: [
        waitingTask({
          id: 'choice-9',
          thread: ASKED_THREAD,
          message: { id: ASKED_TS, text: 'tidy the notes' },
          card: ASKED_CARD,
          createdAt: NOW - 70_000,
        }),
      ],
    });
  }

  /**
   * A deletion as the adapter of such a chat service hands it on where it does not remember who
   * wrote the message: the place of the message, and no user.
   */
  function nameless(ref: MessageRef, over: Partial<InboundMessage> = {}): InboundMessage {
    const { userId: _nobody, ...event } = dm('', { ref, subtype: 'message_deleted', ...over });
    return event;
  }

  const WAITING_REPLY = nameless({ channel: DM, ts: TS }, { threadTs: ROOT_TS });
  const retracted = (sessionId: string, messageId: string): Entry[] => [
    delivered(sessionId, { type: 'retract', messageId }),
  ];

  type Row = {
    name: string;
    event: Inbound;
    /** What comes of it where a deletion names no author. Where it names one, nothing comes of any of them. */
    does: Entry[];
    /** What the store writes for it, write by write, by the kind of each change. */
    stores?: string[][];
  };

  const rows: Row[] = [
    // ---- what it can do: take back the message of its id that still waits
    {
      name: 'a deletion of a reply that is queued behind a turn that runs',
      event: WAITING_REPLY,
      does: retracted('s-dm', TS),
    },
    {
      name: 'a deletion of the first message of a task that waits for a slot',
      event: nameless({ channel: DM, ts: FIRST_TS }),
      does: retracted('s-first', FIRST_TS),
    },
    {
      name: 'a deletion of a reply that is kept on a day whose tokens are used up',
      event: nameless({ channel: DM, ts: KEPT_TS }, { threadTs: KEPT_ROOT_TS }),
      does: retracted('s-kept', KEPT_TS),
    },
    {
      name: 'a deletion of the message of a task that waits for its project',
      event: nameless({ channel: DM, ts: ASKED_TS }),
      does: [dropped('choice-9'), replacedForGood(ASKED_CARD, LINE.retracted, ASKED_THREAD)],
      stores: [['removeChoice', 'putPendingPost']],
    },
    {
      name: 'a deletion of such a message that names itself as its thread, and still carries a text',
      event: nameless({ channel: DM, ts: ASKED_TS }, { threadTs: ASKED_TS, text: 'tidy the notes' }),
      does: [dropped('choice-9'), replacedForGood(ASKED_CARD, LINE.retracted, ASKED_THREAD)],
      stores: [['removeChoice', 'putPendingPost']],
    },
    {
      name: 'a deletion that holds `undefined` in the place of its user',
      event: { ...WAITING_REPLY, userId: undefined },
      does: retracted('s-dm', TS),
    },

    // ---- what it cannot do: anything about a message that does not wait
    {
      name: 'a deletion of the message a task began with, which its agent has taken: the turn goes on',
      event: nameless({ channel: DM, ts: TAKEN_ROOT_TS }),
      does: [],
    },
    {
      name: 'a deletion of a reply an agent has taken',
      event: nameless({ channel: DM, ts: TAKEN_TS }, { threadTs: TAKEN_ROOT_TS }),
      does: [],
    },
    {
      name: 'a deletion of the first message of a thread in which a reply waits: the reply waits on, and the turn goes on',
      event: nameless({ channel: DM, ts: ROOT_TS }),
      does: [],
    },
    {
      name: 'a deletion of the card that asks for the project of a task',
      event: nameless(ASKED_CARD, { threadTs: ASKED_TS }),
      does: [],
    },
    {
      name: 'a deletion of a reply in the thread of a task that waits for its project',
      event: nameless({ channel: DM, ts: sentAgo(600) }, { threadTs: ASKED_TS }),
      does: [],
    },
    {
      name: 'a deletion of a message the bridge never saw, at top level',
      event: nameless({ channel: DM, ts: sentAgo(500) }),
      does: [],
    },
    {
      name: 'a deletion of a message the bridge never saw, in a thread that holds nothing',
      event: nameless({ channel: DM, ts: sentAgo(400) }, { threadTs: EMPTY_ROOT_TS }),
      does: [],
    },
    {
      name: 'a deletion of a message with the id of a waiting one, in another conversation',
      event: nameless({ channel: CHANNEL, ts: TS }, { threadTs: ROOT_TS, surface: 'channel' }),
      does: [],
    },
    {
      name: 'a deletion with the id of a waiting reply that names another thread',
      event: nameless({ channel: DM, ts: TS }, { threadTs: TAKEN_ROOT_TS }),
      does: [],
    },

    // ---- whom it must not come from
    {
      name: 'a deletion of a waiting message that names a bot as its author',
      event: { ...WAITING_REPLY, botId: OTHER_BOT_ID },
      does: [],
    },
    {
      name: 'a deletion of a waiting message in another workspace',
      event: { ...WAITING_REPLY, teamId: OTHER_TEAM },
      does: [],
    },
    {
      name: 'a deletion of a waiting message that names no workspace',
      event: { ...WAITING_REPLY, teamId: untyped<string>(undefined) },
      does: [],
    },
    {
      name: 'a deletion of a waiting message that names a user who is not the owner',
      event: { ...WAITING_REPLY, userId: STRANGER },
      does: [],
    },
    {
      name: 'a deletion of a waiting message whose user is an empty text',
      event: { ...WAITING_REPLY, userId: '' },
      does: [],
    },
    {
      name: 'a deletion of a waiting message whose user is `null`',
      event: { ...WAITING_REPLY, userId: untyped<string>(null) },
      does: [],
    },
    {
      name: 'a deletion of a waiting message whose user is no text',
      event: { ...WAITING_REPLY, userId: untyped<string>(0) },
      does: [],
    },

    // ---- what is no deletion
    {
      name: 'an edit of a waiting message that names no user, and changes its text',
      event: { ...WAITING_REPLY, subtype: 'message_changed', text: 'something else' },
      does: [],
    },
    {
      name: 'an edit of the message of a task that waits for its project that names no user',
      event: nameless({ channel: DM, ts: ASKED_TS }, { subtype: 'message_changed', text: 'tidy the desk' }),
      does: [],
    },
    {
      name: 'a new message that names no user',
      event: nameless({ channel: DM, ts: sentAgo(300) }, { subtype: undefined, text: 'fix the tests' }),
      does: [],
    },
    {
      name: 'a command in the thread of a task at work that names no user',
      event: nameless(
        { channel: DM, ts: sentAgo(200) },
        { subtype: undefined, text: '!stop', threadTs: ROOT_TS },
      ),
      does: [],
    },
    {
      name: 'a change of another kind that names no user',
      event: { ...WAITING_REPLY, subtype: 'message_replied' },
      does: [],
    },
    {
      name: 'a deletion in other letters that names no user',
      event: { ...WAITING_REPLY, subtype: 'MESSAGE_DELETED' },
      does: [],
    },
    {
      name: 'a click on the stop button of a task at work that names no user',
      event: click({ userId: undefined }),
      does: [],
    },
  ];

  /** What the sessions and the tasks that wait hold, as far as an event could change it. */
  function held(on: World): unknown {
    return {
      sessions: on.sessions.list().map(({ id, phase, waiting }) => ({ id, phase, waiting })),
      choices: on.memory.listChoices(),
    };
  }

  for (const { name, event, does, stores = [] } of rows) {
    it(
      `${does.length === 0 ? 'does nothing with' : 'takes the waiting message back on'} ${name}, where a deletion names no author`,
      QUICK,
      async () => {
        const on = machine(NAMES_NO_AUTHOR);
        const before = held(on);
        assert.deepEqual(await handled(on, event), does);
        // It is not claimed, and nothing is stored for it but the end of a choice.
        assert.deepEqual(writesOf(on), stores);
        if (does.length === 0) assert.deepEqual(held(on), before);
        // No turn is stopped and no session changes its phase, whatever was taken back.
        assert.deepEqual(
          on.sessions.list().map(({ id, phase }) => [id, phase]),
          [
            ['s-dm', 'running'],
            ['s-first', 'queued'],
            ['s-kept', 'idle'],
            ['s-taken', 'running'],
          ],
        );
        // Delivered again, it finds nothing waiting.
        assert.deepEqual(await next(on, event, event), []);
      },
    );

    it(`does not even look at ${name}, where a deletion names its author`, QUICK, async () => {
      for (const deps of [{}, { deletionNamesAuthor: true }] as Partial<BridgeDeps>[]) {
        const on = machine(deps);
        const before = held(on);
        const asked = on.journal.length;
        await on.bridge.handle(event);
        await settle();
        assert.equal(on.journal.length, asked, JSON.stringify(deps));
        assert.deepEqual(on.memory.writes, [], JSON.stringify(deps));
        assert.deepEqual(held(on), before, JSON.stringify(deps));
      }
    });
  }

  it('has a row for every way a message waits, for every message that does not, for everybody it must not come from, and for what is no deletion', () => {
    const can = rows.filter((row) => row.does.length > 0);
    assert.equal(can.length, 6);
    assert.ok(can.some((row) => row.does.some((entry) => entry.op === 'removeChoice')));
    assert.ok(rows.length - can.length >= 22);
    // What it can do is one of two things: hand a session the word to take a message back, or end the choice of a task.
    for (const row of can) {
      for (const entry of row.does) {
        assert.ok(
          (entry.op === 'deliver' && entry.input.type === 'retract') ||
            entry.op === 'removeChoice' ||
            (entry.op === 'update' && isDeepStrictEqual(entry.message, cardMessage(LINE.retracted))),
          row.name,
        );
      }
    }
  });

  it(
    'does what the deletion of the owner does, under either chat profile: the same word to the session, the same line on the card',
    QUICK,
    async () => {
      for (const row of rows.filter((each) => each.does.length > 0)) {
        for (const deps of [{}, NAMES_NO_AUTHOR]) {
          const on = machine(deps);
          const named = { ...(row.event as InboundMessage), userId: OWNER };
          assert.deepEqual(await handled(on, named), row.does, row.name);
          assert.deepEqual(writesOf(on), row.stores ?? [], row.name);
        }
      }
    },
  );

  it(
    'ends a choice whose time is over as the deletion of the owner does: with the line of a time that ran out',
    QUICK,
    async () => {
      const event = nameless({ channel: DM, ts: ASKED_TS });
      const expired = [dropped('choice-9'), replacedForGood(ASKED_CARD, LINE.expired, ASKED_THREAD)];
      for (const [deps, deleted] of [
        [NAMES_NO_AUTHOR, event],
        [{}, { ...event, userId: OWNER }],
      ] as const) {
        const on = machine(deps);
        on.clock.sleep(TTL, 'hold');
        assert.deepEqual(await handled(on, deleted), expired);
      }
    },
  );

  it(
    'ends such a choice as its time ends it under a chat profile that says both, that a deletion names no author and that a mention an edit adds notifies nobody: the card is closed without the mention, and one new message tells the owner',
    QUICK,
    async () => {
      const on = machine({ deletionNamesAuthor: false, editNotifies: false });
      on.clock.sleep(TTL, 'hold');
      assert.deepEqual(await handled(on, nameless({ channel: DM, ts: ASKED_TS })), [
        dropped('choice-9'),
        replacedForGood(ASKED_CARD, projectChoiceEnded('expired'), ASKED_THREAD),
        postedForGood(ASKED_THREAD, LINE.expired),
      ]);
      assert.deepEqual(writesOf(on), [['removeChoice', 'putPendingPost', 'putPendingPost']]);
      // While its time is not over, the deletion takes the message back with one line and no mention.
      const open = machine({ deletionNamesAuthor: false, editNotifies: false });
      assert.deepEqual(await handled(open, nameless({ channel: DM, ts: ASKED_TS })), [
        dropped('choice-9'),
        replacedForGood(ASKED_CARD, LINE.retracted, ASKED_THREAD),
      ]);
    },
  );

  it(
    'starts nothing, stops nothing, answers nothing and gives no receipt, whatever it is about',
    QUICK,
    async () => {
      const on = machine(NAMES_NO_AUTHOR);
      const deletions = rows.map((row) => row.event).filter((event) => event.kind === 'message');
      const acts = await handled(on, ...deletions);
      for (const entry of acts) {
        assert.ok(entry.op === 'deliver' || entry.op === 'removeChoice' || entry.op === 'update', entry.op);
        if (entry.op === 'deliver') assert.equal(entry.input.type, 'retract');
        if (entry.op === 'update') assert.deepEqual(entry.message, cardMessage(LINE.retracted));
      }
      assert.deepEqual(
        on.memory.writes.flatMap((write) => write.changes.map((change) => change.op)),
        ['removeChoice', 'putPendingPost'],
        'no event is claimed',
      );
      assert.equal(on.clock.pending(), 0, 'the timer of the choice that ended is stopped, and none is set');
    },
  );

  it(
    'names the session and the kind of the change in the log when it takes a message back, and says nothing of a deletion it drops',
    QUICK,
    async () => {
      const on = machine(NAMES_NO_AUTHOR);
      await handled(on, WAITING_REPLY, nameless({ channel: DM, ts: TAKEN_ROOT_TS }));
      assert.deepEqual(on.logger.lines, [
        {
          level: 'info',
          message: 'bridge: a waiting message was taken back',
          fields: { channel: DM, ts: TS, session: 's-dm', change: 'message_deleted' },
        },
      ]);
    },
  );

  it(
    'takes only `false` for a chat profile whose deletions name no author: told anything else, the bridge drops a deletion that names no user',
    QUICK,
    async () => {
      const told: unknown[] = [true, undefined, null, 0, '', 'false', 'no', {}, []];
      for (const value of told) {
        const on = machine({ deletionNamesAuthor: untyped<boolean>(value) });
        await on.bridge.handle(WAITING_REPLY);
        await settle();
        assert.deepEqual(on.journal, [], JSON.stringify(value));
      }
      const on = machine({ deletionNamesAuthor: false });
      assert.deepEqual(await handled(on, WAITING_REPLY), retracted('s-dm', TS));
    },
  );

  it(
    'drops a deletion that names no user on a bridge that does not know its app yet, as it drops every event there',
    QUICK,
    async () => {
      const on = machine({ ...NAMES_NO_AUTHOR, owner: { teamId: TEAM, ownerUserId: OWNER, appId: '' } });
      await on.bridge.handle(WAITING_REPLY);
      await settle();
      assert.deepEqual(on.acts(), []);
      assert.deepEqual(on.memory.writes, []);
    },
  );

  it(
    'never throws over a deletion that names no user and holds a field that cannot be read',
    QUICK,
    async () => {
      for (const field of ['ref', 'threadTs', 'teamId', 'botId', 'subtype', 'userId', 'text', 'mentions']) {
        const on = machine(NAMES_NO_AUTHOR);
        await on.bridge.handle(withUnreadable(WAITING_REPLY, field));
        await settle();
        assert.deepEqual(
          on.acts().filter((entry) => entry.op !== 'deliver' || entry.input.type !== 'retract'),
          [],
          field,
        );
        assert.deepEqual(on.memory.writes, [], field);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the owner's conversation

describe('bridge: the conversation of the owner’s direct messages', () => {
  it(
    'is stored with the first direct message that is acted on, after its claim, and not again',
    QUICK,
    async () => {
      const on = world();
      const second: MessageRef = { channel: DM, ts: sentAgo(900) };
      const acts = await handled(on, dm('!version'), dm('!version', { ref: second }));
      assert.deepEqual(
        acts.filter((entry) => entry.op === 'claim' || entry.op === 'setValue'),
        [claimed(messageKey({ channel: DM, ts: TS })), keptConversation(DM), claimed(messageKey(second))],
      );
      assert.equal(on.memory.getValue(OWNER_DM_KEY), DM);
      assert.equal(on.memory.writes.length, 3);
    },
  );

  it('is stored for a direct message that came late, too', QUICK, async () => {
    const on = world();
    await handled(on, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(LATE_MS * 2) } }));
    assert.equal(on.memory.getValue(OWNER_DM_KEY), DM);
  });

  it(
    'is not learned from a channel, a click, an edit, or a message that is not acted on',
    QUICK,
    async () => {
      const events: Inbound[] = [
        inChannel(`${ME} !version`),
        inChannel(`${ME} [bookmarks] run the build`, { ref: { channel: CHANNEL, ts: sentAgo(800) } }),
        click(),
        dm('something else', { threadTs: ROOT_TS, subtype: 'message_changed' }),
        dm(`${THEM} look`, { threadTs: ROOT_TS }),
        dm('fix the tests', { userId: STRANGER }),
        dm('fix the tests', { botId: SELF_BOT_ID }),
      ];
      for (const event of events) {
        const on = world({
          sessions: [session('s-dm', DM_THREAD, { waiting: [{ id: TS, text: 'one more thing' }] })],
        });
        await handled(on, event);
        assert.equal(on.memory.getValue(OWNER_DM_KEY), undefined, JSON.stringify(event).slice(0, 120));
      }
    },
  );

  it('follows the owner to another conversation, should the stored one ever be another', QUICK, async () => {
    const on = world();
    on.memory.setValue(OWNER_DM_KEY, 'D0000000099');
    await handled(on, dm('!version'));
    assert.equal(on.memory.getValue(OWNER_DM_KEY), DM);
  });

  for (const method of ['getValue', 'setValue'] as const) {
    it(`does not keep a message from being carried out when ${method} fails`, QUICK, async () => {
      const on = world({ aliases: ALONE });
      on.memory.failNext(method);
      const acts = await handled(on, dm('fix the tests'));
      assert.deepEqual(
        acts.map((entry) => entry.op),
        ['claim', 'begin', 'react'],
      );
      // The next direct message stores it.
      await handled(on, dm('!version', { ref: { channel: DM, ts: sentAgo(900) } }));
      assert.equal(on.memory.getValue(OWNER_DM_KEY), DM);
    });
  }
});

// ----------------------------------------------------------------------------- every click

describe('bridge: every click, by who clicked, through which app, on which button, for what and where', () => {
  const SESSION = 's-dm';

  const APPROVALS: readonly ApprovalRecord[] = [
    approval('ap-open', SESSION),
    approval('ap-plain', SESSION, { offers: ['approve', 'deny'] }),
    approval('ap-approved', SESSION, { state: 'approved', resolvedAt: NOW - 1_000 }),
    approval('ap-cancelled', SESSION, {
      state: 'cancelled',
      summary: 'rm -rf build',
      resolvedAt: NOW - 1_000,
    }),
    // Refused by the policy, not by the owner.
    approval('ap-refused', SESSION, {
      state: 'denied',
      summary: 'cat .env',
      resolvedAt: NOW - 1_000,
      rule: 'protected-path',
    }),
    // Open, for a session nobody knows any more.
    approval('ap-orphan', 's-gone'),
  ];

  /** A task that waits for its project in a thread of its own, which holds no session. */
  const WAITING_THREAD: ThreadRef = { channel: DM, threadTs: EMPTY_ROOT_TS };
  const WAITING = waitingTask({
    id: 'c-open',
    thread: WAITING_THREAD,
    message: { id: EMPTY_ROOT_TS, text: 'fix the tests' },
    createdAt: NOW - 15_000,
  });

  /** Beside the session and the waiting task: a session at rest whose project is gone, in a thread of its own. */
  const seed = (): Seed => ({
    sessions: [session(SESSION, DM_THREAD, { phase: 'waiting_approval' }), strandedSession()],
    approvals: APPROVALS,
    choices: [WAITING],
  });

  const CLICKERS: readonly { name: string; over: Partial<InboundAction>; owner: boolean }[] = [
    { name: 'the owner', over: {}, owner: true },
    { name: 'another user', over: { userId: STRANGER }, owner: false },
    { name: 'the owner id in another workspace', over: { teamId: OTHER_TEAM }, owner: false },
    { name: 'nobody', over: { userId: undefined }, owner: false },
  ];

  const APPS: readonly { name: string; appId: string; ours: boolean }[] = [
    { name: 'this app', appId: APP, ours: true },
    { name: 'another app', appId: OTHER_APP, ours: false },
    { name: 'no app', appId: '', ours: false },
  ];

  /**
   * Every button, with the choice it stands for on an approval, what it hands to a session, or
   * what it does on the card that asks for a project: `offer` is the place of the project it
   * names among the ones the card offers.
   */
  type Tabled = {
    actionId: string;
    choice?: ApprovalChoice;
    input?: OwnerInput;
    offer?: number;
    cancels?: true;
  };

  const BUTTONS: readonly Tabled[] = [
    { actionId: ACTIONS.approve, choice: 'approve' },
    { actionId: ACTIONS.deny, choice: 'deny' },
    { actionId: ACTIONS.approveAndAuto, choice: 'approve_auto' },
    { actionId: ACTIONS.stop, input: STOP },
    { actionId: ACTIONS.setAuto, input: { type: 'set_mode', mode: 'auto', announce: false } },
    { actionId: ACTIONS.setAsk, input: { type: 'set_mode', mode: 'ask', announce: false } },
    { actionId: ACTIONS.resume, input: { type: 'resume' } },
    { actionId: ACTIONS.startFresh, input: { type: 'fresh' } },
    { actionId: projectButton(0), offer: 0 },
    { actionId: projectButton(1), offer: 1 },
    // The card of the waiting task offers two projects: no button of it names a third.
    { actionId: projectButton(2), offer: 2 },
    { actionId: ACTIONS.cancelChoice, cancels: true },
    // What a project button starts with is no button without the number of a project behind it.
    { actionId: ACTIONS.chooseProject },
    { actionId: `${ACTIONS.chooseProject}.` },
    { actionId: `${ACTIONS.chooseProject}.00` },
    { actionId: `${ACTIONS.chooseProject}.-1` },
    { actionId: `${ACTIONS.chooseProject}.scratch` },
    { actionId: 'session.unknown' },
    { actionId: 'constructor' },
  ];

  /**
   * What the value of a button names: approvals that are open, decided or unknown, a session, a
   * session whose project is gone, a task that waits for its project, nothing.
   */
  const TARGETS = [
    ...APPROVALS.map((record) => record.id),
    'ap-unknown',
    SESSION,
    STRANDED,
    's-unknown',
    WAITING.id,
    'c-unknown',
    '',
  ] as const;

  type Where = {
    name: string;
    on: MessageRef;
    threadTs: string | undefined;
    /** Whether the clicked message is in the thread of the session. */
    inThread: boolean;
    /** The thread the clicked message is in; undefined when it is in none. */
    thread: ThreadRef | undefined;
  };

  const WHERES: readonly Where[] = [
    {
      name: 'on a reply in the thread of the session',
      on: { channel: DM, ts: CARD_TS },
      threadTs: ROOT_TS,
      inThread: true,
      thread: DM_THREAD,
    },
    {
      name: 'on the first message of that thread',
      on: { channel: DM, ts: ROOT_TS },
      threadTs: undefined,
      inThread: true,
      thread: DM_THREAD,
    },
    {
      name: 'on the first message of that thread, which names itself as its thread',
      on: { channel: DM, ts: ROOT_TS },
      threadTs: ROOT_TS,
      inThread: true,
      thread: DM_THREAD,
    },
    {
      name: 'in another thread of the same conversation',
      on: { channel: DM, ts: CARD_TS },
      threadTs: EMPTY_ROOT_TS,
      inThread: false,
      thread: { channel: DM, threadTs: EMPTY_ROOT_TS },
    },
    {
      name: 'in a thread with the same timestamp in another conversation',
      on: { channel: CHANNEL, ts: CARD_TS },
      threadTs: ROOT_TS,
      inThread: false,
      thread: CHANNEL_THREAD,
    },
    {
      name: 'on a top-level message elsewhere',
      on: { channel: DM, ts: CARD_TS },
      threadTs: undefined,
      inThread: false,
      thread: { channel: DM, threadTs: CARD_TS },
    },
    {
      name: 'on a message whose thread timestamp is empty',
      on: { channel: DM, ts: CARD_TS },
      threadTs: '',
      inThread: false,
      thread: undefined,
    },
    {
      name: 'on a reply in the thread of the session whose project is gone',
      on: { channel: DM, ts: CARD_TS },
      threadTs: STRANDED_THREAD.threadTs,
      inThread: false,
      thread: STRANDED_THREAD,
    },
  ];

  /** Whether a click is on a message in the thread of the session whose project is gone. */
  const stranded = (where: Where): boolean =>
    where.thread !== undefined && sameThread(where.thread, STRANDED_THREAD);

  /** What the header of the bridge says a click of the owner, delivered to this app, leads to. */
  function expected(action: InboundAction, button: (typeof BUTTONS)[number], where: Where): Entry[] {
    const claim = claimed(clickKey(action));
    const place: PostTarget | undefined = isText(where.threadTs)
      ? { channel: where.on.channel, threadTs: where.threadTs }
      : undefined;
    if (button.choice !== undefined) {
      const record = APPROVALS.find((known) => known.id === action.value);
      if (record === undefined) return [claim, replaced(where.on, notices.requestInvalid(), place)];
      if (record.state !== 'pending') {
        const line = approvalResolved(record.state, record.summary, record.rule);
        return [claim, replaced(where.on, line, place)];
      }
      const counts = record.sessionId === SESSION && where.inThread && record.offers.includes(button.choice);
      if (!counts) return [claim];
      const input: OwnerInput = {
        type: 'approval_click',
        approvalId: record.id,
        choice: button.choice,
        on: where.on,
      };
      return [claim, delivered(SESSION, input)];
    }
    if (button.input !== undefined) {
      if (action.value === SESSION)
        return where.inThread ? [claim, delivered(SESSION, button.input)] : [claim];
      // A session at rest whose project is gone is handed that, whichever button was clicked.
      if (action.value === STRANDED) {
        return stranded(where) ? [claim, delivered(STRANDED, PROJECT_GONE)] : [claim];
      }
      return where.thread === undefined ? [claim] : [claim, saidCard(where.thread, notices.noSession())];
    }
    if (button.offer !== undefined || button.cancels === true) {
      // A card whose task nobody knows: in the thread of a session the task began there, and the
      // line names the project of that session; anywhere else it says that the choice is over.
      if (action.value !== WAITING.id) {
        const began = where.inThread ? 'scratch' : stranded(where) ? STRANDED_ALIAS : undefined;
        const line = began === undefined ? LINE.over : LINE.chosen(began);
        return [claim, replaced(where.on, line, place)];
      }
      const inItsThread = where.thread !== undefined && sameThread(where.thread, WAITING_THREAD);
      if (!inItsThread) return [claim];
      if (button.cancels === true) {
        return [claim, dropped(WAITING.id), replacedForGood(where.on, LINE.cancelled, WAITING_THREAD)];
      }
      const alias = WAITING.offered[button.offer ?? -1];
      if (alias === undefined) return [claim];
      const record = started(WAITING_THREAD, 'fix the tests', { project: alias, cwd: DIRECTORIES[alias] });
      const first: OwnerMessage = {
        id: EMPTY_ROOT_TS,
        text: 'fix the tests',
        directives: chose('claude', alias, 'ask'),
      };
      return [
        claim,
        begun(record, first),
        dropped(WAITING.id),
        replacedForGood(where.on, LINE.chosen(alias), WAITING_THREAD),
      ];
    }
    return [claim];
  }

  for (const clicker of CLICKERS) {
    for (const app of APPS) {
      const counts = clicker.owner && app.ours;
      it(
        `${counts ? 'acts on' : 'does nothing with'} a click of ${clicker.name} through ${app.name}`,
        QUICK,
        async () => {
          const outcomes = new Set<string>();
          for (const button of BUTTONS) {
            for (const value of TARGETS) {
              for (const where of WHERES) {
                const on = world(seed());
                const action = click({
                  ...clicker.over,
                  appId: app.appId,
                  actionId: button.actionId,
                  value,
                  on: where.on,
                  threadTs: where.threadTs,
                });
                const label = `${button.actionId} for ${JSON.stringify(value)} ${where.name}`;
                const acts = await handled(on, action);
                if (!counts) {
                  assert.deepEqual(on.journal, [], label);
                  assert.deepEqual(on.memory.writes, [], label);
                  continue;
                }
                assert.deepEqual(acts, expected(action, button, where), label);
                outcomes.add(acts.map((entry) => entry.op).join(' '));
                // No click reaches an agent as text, and the value of a button goes nowhere but
                // into the name of the approval it decides. A click starts a task only as a
                // project button of the task that waits, with the message that task has kept.
                for (const entry of acts) {
                  if (entry.op === 'begin') {
                    assert.ok(button.offer !== undefined && value === WAITING.id, label);
                    assert.deepEqual(entry.record.thread, WAITING_THREAD, label);
                    assert.equal(entry.message.text, WAITING.message.text, label);
                    assert.equal(JSON.stringify([entry.record, entry.message]).includes(value), false, label);
                  }
                  if (entry.op !== 'deliver') continue;
                  assert.notEqual(entry.input.type, 'message', label);
                  // The session whose project is gone hears that, and nothing of what was clicked.
                  if (entry.sessionId === STRANDED) {
                    assert.ok(button.input !== undefined && value === STRANDED && stranded(where), label);
                    assert.deepEqual(entry.input, PROJECT_GONE, label);
                    continue;
                  }
                  assert.equal(entry.sessionId, SESSION, label);
                  const { approvalId, ...rest } = { approvalId: undefined, ...entry.input };
                  if (value !== '') assert.equal(JSON.stringify(rest).includes(value), false, label);
                  if (approvalId !== undefined) assert.equal(approvalId, value, label);
                }
              }
            }
          }
          if (counts) {
            assert.deepEqual([...outcomes].sort(), [
              'claim',
              'claim begin removeChoice update',
              'claim deliver',
              'claim post',
              'claim removeChoice update',
              'claim update',
            ]);
          }
        },
      );
    }
  }

  it('has a button in the table for every action the bridge posts', () => {
    const tabled = new Set(BUTTONS.map((button) => button.actionId));
    for (const actionId of Object.values(ACTIONS)) assert.ok(tabled.has(actionId), actionId);
    // A project button is posted with the number of its project behind what it starts with.
    assert.ok(BUTTONS.some((button) => button.offer !== undefined && button.actionId === projectButton(0)));
    assert.ok(BUTTONS.some((button) => button.cancels === true && button.actionId === ACTIONS.cancelChoice));
    const approvalButtons = BUTTONS.filter((button) => button.choice !== undefined);
    assert.deepEqual(
      approvalButtons.map((button) => [button.actionId, button.choice]),
      [...APPROVAL_CHOICES.entries()],
    );
  });
});

describe('bridge: a click', () => {
  const open = approval('ap-open', 's-dm');
  const seed = (approvals: readonly ApprovalRecord[] = [open]): Seed => ({
    sessions: [session('s-dm', DM_THREAD, { phase: 'waiting_approval' })],
    approvals,
  });
  const approve = (over: Partial<InboundAction> = {}): InboundAction =>
    click({ actionId: ACTIONS.approve, value: 'ap-open', ...over });
  const card: MessageRef = { channel: DM, ts: CARD_TS };
  const inThread: PostTarget = { channel: DM, threadTs: ROOT_TS };
  const approval_click = (choice: ApprovalChoice): OwnerInput => ({
    type: 'approval_click',
    approvalId: 'ap-open',
    choice,
    on: card,
  });

  it('is claimed by its conversation, its message, its button and its time', QUICK, async () => {
    const on = world(seed());
    const action = approve();
    assert.equal(clickKey(action), `action:${DM}:${CARD_TS}:${ACTIONS.approve}:${CLICK_TS}`);
    assert.deepEqual(await handled(on, action), [
      claimed(clickKey(action)),
      delivered('s-dm', approval_click('approve')),
    ]);
    assert.deepEqual(
      on.memory.writes.map((write) => write.changes),
      [[{ op: 'claim', key: clickKey(action), at: NOW }]],
    );
  });

  it('acts once when it is delivered twice, and again when the button is clicked again', QUICK, async () => {
    const on = world(seed());
    const first = click();
    const second = click({ actionTs: sentAgo(400) });
    assert.deepEqual(await handled(on, first, first, second, second, first), [
      claimed(clickKey(first)),
      delivered('s-dm', STOP),
      seenBefore(clickKey(first)),
      claimed(clickKey(second)),
      delivered('s-dm', STOP),
      seenBefore(clickKey(second)),
      seenBefore(clickKey(first)),
    ]);
  });

  it('tells one button from another, and one message from another', QUICK, async () => {
    const on = world(seed());
    const clicks = [
      click({ actionId: ACTIONS.setAuto }),
      click({ actionId: ACTIONS.setAsk }),
      click({ actionId: ACTIONS.setAuto, on: { channel: DM, ts: sentAgo(4_000) } }),
    ];
    const acts = await handled(on, ...clicks);
    assert.equal(acts.filter((entry) => entry.op === 'deliver').length, 3);
    assert.equal(new Set(clicks.map(clickKey)).size, 3);
  });

  it(
    'counts once for its button and its message when the service did not say when it happened',
    QUICK,
    async () => {
      const on = world(seed());
      const untimed = click({ actionTs: undefined });
      const key = `action:${DM}:${CARD_TS}:${ACTIONS.stop}:`;
      assert.deepEqual(await handled(on, untimed, untimed), [
        claimed(key),
        delivered('s-dm', STOP),
        seenBefore(key),
      ]);
    },
  );

  for (const state of ['approved', 'allowed', 'denied', 'superseded', 'expired', 'cancelled'] as const) {
    it(`replaces the card of an approval that was ${state} with the line that says so`, QUICK, async () => {
      const decided = approval('ap-open', 's-dm', { state, summary: 'rm -rf build', resolvedAt: NOW - 1 });
      const on = world(seed([decided]));
      const action = approve();
      assert.deepEqual(await handled(on, action), [
        claimed(clickKey(action)),
        replaced(card, approvalResolved(state, 'rm -rf build'), inThread),
      ]);
    });
  }

  for (const rule of ['protected-path', 'escalation-unavailable', 'edit-outside']) {
    it(
      `replaces the card of an approval the policy refused (${rule}) with the line that says the policy did`,
      QUICK,
      async () => {
        const refused = approval('ap-open', 's-dm', {
          state: 'denied',
          summary: 'rm -rf build',
          resolvedAt: NOW - 1,
          rule,
        });
        const on = world(seed([refused]));
        const action = approve();
        const line = approvalResolved('denied', 'rm -rf build', rule);
        // The owner did not refuse it, and the line does not read as if.
        assert.notDeepEqual(line, approvalResolved('denied', 'rm -rf build'));
        assert.deepEqual(await handled(on, action), [
          claimed(clickKey(action)),
          replaced(card, line, inThread),
        ]);
      },
    );
  }

  it(
    'replaces the card of an approval nobody knows with the line that says the request is no longer valid',
    QUICK,
    async () => {
      const stray: ApprovalState[] = ['pending', 'approved'];
      for (const state of stray) {
        const on = world(seed([]));
        // The runner answers with a record of another approval: that is no record of this one.
        on.sessions.misfile('ap-open', approval('ap-other', 's-dm', { state }));
        const action = approve();
        assert.deepEqual(
          await handled(on, action),
          [claimed(clickKey(action)), replaced(card, notices.requestInvalid(), inThread)],
          state,
        );
      }
    },
  );

  it('replaces a card at top level in the place of its conversation', QUICK, async () => {
    const on = world(seed([]));
    const action = approve({ on: { channel: DM, ts: ROOT_TS }, threadTs: undefined });
    assert.deepEqual(await handled(on, action), [
      claimed(clickKey(action)),
      replaced({ channel: DM, ts: ROOT_TS }, notices.requestInvalid(), undefined),
    ]);
  });

  it('does not count for a choice the approval does not offer', QUICK, async () => {
    const on = world(seed([approval('ap-open', 's-dm', { offers: ['approve', 'deny'] })]));
    const refused = approve({ actionId: ACTIONS.approveAndAuto });
    const taken = approve({ actionId: ACTIONS.deny });
    assert.deepEqual(await handled(on, refused, taken), [
      claimed(clickKey(refused)),
      claimed(clickKey(taken)),
      delivered('s-dm', approval_click('deny')),
    ]);
  });

  describe('that does not count is claimed, dropped, and logged as a warning that names why', () => {
    const where = { channel: DM, ts: CARD_TS };
    const rows: { name: string; action: InboundAction; approvals?: ApprovalRecord[]; fields: object }[] = [
      {
        name: 'a click on an approval from outside the thread of its session',
        action: approve({ threadTs: EMPTY_ROOT_TS }),
        fields: {
          ...where,
          action: ACTIONS.approve,
          approval: 'ap-open',
          session: 's-dm',
          problem: 'wrong_thread',
        },
      },
      {
        name: 'a click on an open approval whose session nobody knows any more',
        action: approve({ value: 'ap-orphan' }),
        approvals: [approval('ap-orphan', 's-gone')],
        fields: {
          ...where,
          action: ACTIONS.approve,
          approval: 'ap-orphan',
          session: 's-gone',
          problem: 'wrong_thread',
        },
      },
      {
        name: 'a click for a choice its approval does not offer',
        action: approve({ actionId: ACTIONS.approveAndAuto }),
        approvals: [approval('ap-open', 's-dm', { offers: ['approve', 'deny'] })],
        fields: {
          ...where,
          action: ACTIONS.approveAndAuto,
          approval: 'ap-open',
          session: 's-dm',
          problem: 'not_offered',
        },
      },
      {
        name: 'a click on a session button from outside the thread of its session',
        action: click({ threadTs: EMPTY_ROOT_TS }),
        fields: { ...where, action: ACTIONS.stop, session: 's-dm' },
      },
      {
        name: 'a click on a session button of a message that is in no thread',
        action: click({ threadTs: '' }),
        fields: { ...where, action: ACTIONS.stop, session: 's-dm' },
      },
      {
        name: 'a click on a button this version does not know',
        action: click({ actionId: 'session.unknown' }),
        fields: { ...where, action: 'unknown' },
      },
    ];

    for (const { name, action, approvals, fields } of rows) {
      it(name, QUICK, async () => {
        const on = world(seed(approvals));
        assert.deepEqual(await handled(on, action), [claimed(clickKey(action))]);
        assert.deepEqual(
          on.logger.lines.map((line) => [line.level, line.fields]),
          [['warn', fields]],
        );
      });
    }
  });

  it(
    'counts a session button exactly where an approval button counts, whatever the click says of its thread',
    QUICK,
    async () => {
      const stamps: unknown[] = [
        undefined,
        null,
        '',
        ROOT_TS,
        EMPTY_ROOT_TS,
        CARD_TS,
        17,
        [ROOT_TS],
        { ts: ROOT_TS },
      ];
      const messages: MessageRef[] = [
        { channel: DM, ts: CARD_TS },
        { channel: DM, ts: ROOT_TS },
        { channel: CHANNEL, ts: CARD_TS },
        { channel: CHANNEL, ts: ROOT_TS },
      ];
      const reachesTheSession = (acts: Entry[]): boolean => acts.some((entry) => entry.op === 'deliver');
      let counted = 0;
      for (const threadTs of stamps) {
        for (const on of messages) {
          const where = untyped<Partial<InboundAction>>({ on, threadTs });
          const label = `${JSON.stringify(threadTs)} on ${on.channel} ${on.ts}`;
          const asApproval = reachesTheSession(await handled(world(seed()), approve(where)));
          const asSession = reachesTheSession(await handled(world(seed()), click(where)));
          assert.equal(asSession, asApproval, label);
          assert.equal(asSession, checkClick(open, approve(where), DM_THREAD).ok, label);
          if (asSession) counted += 1;
        }
      }
      // In the thread: a reply that names it, and its first message, whether the click names
      // that message as its thread or names no thread (the field absent, or null).
      assert.equal(counted, 4);
    },
  );

  it('says nothing more when the runner does not take it', QUICK, async () => {
    const on = world(seed());
    on.sessions.deaf.add('s-dm');
    const actions = [approve(), click()];
    assert.deepEqual(await handled(on, ...actions), [
      claimed(clickKey(approve())),
      delivered('s-dm', approval_click('approve'), false),
      claimed(clickKey(click())),
      delivered('s-dm', STOP, false),
    ]);
  });

  it(
    'hands a session an input of its own: what a session does to it reaches no later click',
    QUICK,
    async () => {
      const on = world(seed());
      const deliver = on.sessions.deliver.bind(on.sessions);
      const handed: OwnerInput[] = [];
      on.sessions.deliver = (sessionId, input) => {
        handed.push(structuredClone(input));
        const taken = deliver(sessionId, input);
        // A session that changes what it was handed.
        if (input.type === 'set_mode') input.mode = 'ask';
        return taken;
      };
      await handled(
        on,
        click({ actionId: ACTIONS.setAuto }),
        click({ actionId: ACTIONS.setAuto, actionTs: sentAgo(300) }),
      );
      const auto: OwnerInput = { type: 'set_mode', mode: 'auto', announce: false };
      assert.deepEqual(handed, [auto, auto]);
    },
  );
});

// ----------------------------------------------------------------------------- a task that waits for its project

describe('bridge: a task that waits for its project', () => {
  /** The card of the first waiting task of a bridge, where the recording outbox says it is. */
  const CARD = postedAt(DM, 1);
  /** The record of that task once it knows where its card is. */
  const placed = (over: Partial<ChoiceRecord> = {}): ChoiceRecord => waitingTask({ card: CARD, ...over });
  /** The first message of the task as a session is handed it, with what it chose. */
  const first = (directives = DEFAULTS): OwnerMessage => ({ id: TS, text: 'fix the tests', directives });

  /** A machine on which the owner has just typed `text` as a direct message that names no project. */
  async function waiting(seed: Seed = {}, text = 'fix the tests'): Promise<World> {
    const on = world(seed);
    await handled(on, dm(text));
    assert.equal(on.memory.listChoices().length, 1, 'the task waits for its project');
    return on;
  }

  // --------------------------------------------------------------------------- when the owner is asked

  describe('is asked for only where a direct message names no project on a machine with several', () => {
    type Row = { name: string; seed?: Seed; event: InboundMessage; asks: boolean };
    const rows: Row[] = [
      { name: 'two projects and no directive', event: dm('fix the tests'), asks: true },
      {
        name: 'three projects and no directive',
        seed: { aliases: ['scratch', 'bookmarks', 'docs'] },
        event: dm('fix the tests'),
        asks: true,
      },
      {
        name: 'directives for the agent and the mode and none for the project',
        event: dm('codex: auto: fix the tests'),
        asks: true,
      },
      {
        name: 'one project and no directive',
        seed: { aliases: ALONE },
        event: dm('fix the tests'),
        asks: false,
      },
      { name: 'a directive for another project', event: dm('[bookmarks] fix the tests'), asks: false },
      { name: 'a directive for the default project', event: dm('scratch: fix the tests'), asks: false },
      {
        name: 'a channel message, which always names its project',
        event: inChannel(`${ME} [bookmarks] fix the tests`),
        asks: false,
      },
    ];

    for (const { name, seed, event, asks } of rows) {
      it(`${asks ? 'asks' : 'starts at once'} with ${name}`, QUICK, async () => {
        const on = world(seed);
        const acts = await handled(on, event);
        const ops = acts.map((entry) => entry.op).filter((op) => op !== 'claim' && op !== 'setValue');
        assert.deepEqual(ops, asks ? ['putChoice', 'post', 'react', 'putChoice'] : ['begin', 'react']);
        assert.equal(on.memory.listChoices().length, asks ? 1 : 0);
      });
    }

    it(
      'starts nothing in the default project by itself: the default is the first choice on the card',
      QUICK,
      async () => {
        const on = world();
        const acts = await handled(on, dm('fix the tests'));
        assert.equal(
          acts.some((entry) => entry.op === 'begin'),
          false,
        );
        const [asked] = acts.flatMap((entry) => (entry.op === 'post' ? [entry.message] : []));
        assert.ok(asked?.kind === 'card');
        assert.deepEqual(asked.card.buttons?.[0], {
          actionId: projectButton(0),
          value: 'choice-1',
          label: 'scratch',
          style: 'primary',
        });
      },
    );
  });

  // --------------------------------------------------------------------------- what is kept, and what is asked

  describe('is kept, and asked for, in one write', () => {
    it(
      'keeps the record and hands the card to the outbox, then gives the receipt, and learns where the card is',
      QUICK,
      async () => {
        const on = world();
        assert.deepEqual(await handled(on, dm('fix the tests')), [
          ...takenDm(),
          ...keptWaiting(waitingTask(), askingCard()),
        ]);
        // The record and the card are one write: a restart finds both or neither.
        assert.deepEqual(writesOf(on), [
          ['claim'],
          ['setValue'],
          ['putChoice', 'putPendingPost'],
          ['putChoice'],
        ]);
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        assert.deepEqual(
          on.memory.listPendingPosts().map((post) => [post.to, post.item]),
          [[{ channel: DM, threadTs: TS }, cardMessage(askingCard())]],
        );
      },
    );

    it(
      'asks in the thread the message starts, with a card whose buttons carry the id of the record and nothing else',
      QUICK,
      async () => {
        const on = await waiting();
        const [asked] = on.acts().flatMap((entry) => (entry.op === 'post' ? [entry] : []));
        assert.ok(asked?.message.kind === 'card');
        assert.deepEqual(asked.to, { channel: DM, threadTs: TS });
        assert.deepEqual(asked.options, { durable: true });
        const { buttons = [] } = asked.message.card;
        assert.deepEqual(
          buttons.map((button) => [button.actionId, button.value, button.label]),
          [
            [projectButton(0), 'choice-1', 'scratch'],
            [projectButton(1), 'choice-1', 'bookmarks'],
            [ACTIONS.cancelChoice, 'choice-1', '취소'],
          ],
        );
        assert.deepEqual(
          on.memory.getChoice('choice-1')?.offered,
          ['scratch', 'bookmarks'],
          'in the order of the buttons',
        );
      },
    );

    const typed: { text: string; fields: Partial<ChoiceRecord> }[] = [
      { text: 'fix the tests', fields: {} },
      { text: 'codex: fix the tests', fields: { agent: 'codex' } },
      { text: 'claude: fix the tests', fields: { agent: 'claude' } },
      { text: 'auto: fix the tests', fields: { mode: 'auto' } },
      { text: 'ask: fix the tests', fields: { mode: 'ask' } },
      { text: 'auto: codex: fix the tests', fields: { agent: 'codex', mode: 'auto' } },
      // A keyword glued to the text selects nothing and stays in the prompt.
      { text: 'auto:complete the tests', fields: { message: { id: TS, text: 'auto:complete the tests' } } },
      {
        text: 'fix the tests\nthen the docs',
        fields: { message: { id: TS, text: 'fix the tests\nthen the docs' } },
      },
    ];
    for (const { text, fields } of typed) {
      it(
        `keeps the agent and the mode only where the message named them: ${JSON.stringify(text)}`,
        QUICK,
        async () => {
          // The defaults of the machine are no part of the record: they apply when the task starts.
          const on = world({ deps: { defaultAgent: 'codex', autoAvailable: false } });
          await handled(on, dm(text));
          const expected = placed(fields);
          assert.deepEqual(on.memory.listChoices(), [expected]);
          assert.deepEqual(
            Object.keys(on.memory.getChoice('choice-1') ?? {}).sort(),
            Object.keys(expected).sort(),
          );
          // The store refuses a record a restart could not read back.
          assert.deepEqual(on.memory.reopened().getChoice('choice-1'), expected);
        },
      );
    }

    it(
      'tells of files that were dropped when the task is kept, after the receipt, and not again when it starts',
      QUICK,
      async () => {
        const on = world();
        const acts = await handled(on, dm('fix the tests', { subtype: 'file_share', hasFiles: true }));
        assert.deepEqual(acts, [
          ...takenDm(),
          kept(waitingTask()),
          postedForGood(DM_TOP, askingCard()),
          receipt(DM_MESSAGE),
          saidCard(DM_TOP, notices.attachmentsIgnored()),
          kept(placed()),
        ]);
        const started = await next(on, choose(1));
        assert.equal(
          started.some((entry) => entry.op === 'post'),
          false,
          'nothing more is said about the files',
        );
      },
    );

    it(
      'says nothing about automatic mode when the task is kept, also where that mode is not available',
      QUICK,
      async () => {
        const on = world({ deps: { autoAvailable: false } });
        assert.deepEqual(await handled(on, dm('auto: fix the tests')), [
          ...takenDm(),
          ...keptWaiting(waitingTask({ mode: 'auto' }), askingCard()),
        ]);
      },
    );

    it('gives every message a record and a card of its own', QUICK, async () => {
      const on = world();
      const second: MessageRef = { channel: DM, ts: sentAgo(900) };
      const secondTop: ThreadRef = { channel: DM, threadTs: second.ts };
      const other = waitingTask({
        id: 'choice-2',
        thread: secondTop,
        message: { id: second.ts, text: 'and the docs' },
      });
      const acts = await handled(on, dm('fix the tests'), dm('and the docs', { ref: second }));
      assert.deepEqual(acts, [
        ...takenDm(),
        ...keptWaiting(waitingTask(), askingCard('choice-1')),
        claimed(messageKey(second)),
        ...keptWaiting(other, askingCard('choice-2'), postedAt(DM, 2)),
      ]);
      // Clicked in the other order, each starts its own task in its own thread.
      const started = await next(
        on,
        choose(1, { value: 'choice-2', on: postedAt(DM, 2), threadTs: second.ts }),
        choose(0, { actionTs: sentAgo(400) }),
      );
      assert.deepEqual(
        started.flatMap((entry) =>
          entry.op === 'begin'
            ? [[entry.record.thread.threadTs, entry.record.project, entry.message.text]]
            : [],
        ),
        [
          [second.ts, 'bookmarks', 'and the docs'],
          [TS, 'scratch', 'fix the tests'],
        ],
      );
      assert.deepEqual(on.memory.listChoices(), []);
    });

    it('shows nothing of the message on the card, and logs ids and counts only', QUICK, async () => {
      const MARK = 'zebra';
      const on = world();
      await handled(on, dm(`codex: feed the ${MARK}`));
      const shown = on
        .acts()
        .flatMap((entry) => (entry.op === 'post' ? [JSON.stringify(entry.message)] : []));
      assert.equal(shown.length, 1);
      assert.equal(shown.join('').includes(MARK), false, 'the card does not repeat the prompt');
      assert.equal(on.logger.text().includes(MARK), false);
      assert.deepEqual(on.logger.lines.at(-1), {
        level: 'info',
        message: 'bridge: a task waits for its project',
        fields: { channel: DM, ts: TS, choice: 'choice-1', offered: 2 },
      });
    });

    it(
      'keeps no second task in a thread that holds one already, should its message ever come as new again',
      QUICK,
      async () => {
        // A record without the claim of its message: what a claim that was forgotten would leave.
        const on = world();
        on.memory.putChoice(waitingTask({ id: 'c-old' }));
        const acts = await handled(on, dm('fix the tests'));
        assert.deepEqual(acts, takenDm());
        assert.deepEqual(on.memory.listChoices(), [waitingTask({ id: 'c-old' })]);
        assert.deepEqual(on.logger.lines.at(-1)?.fields, { channel: DM, ts: TS, reason: 'thread_taken' });
        // The same holds for a thread that holds a session.
        const busy = world({ sessions: [session('s-dm', DM_TOP)] });
        assert.deepEqual(await handled(busy, dm('fix the tests')), takenDm());
      },
    );
  });

  // --------------------------------------------------------------------------- what starts nothing

  describe('is not kept where the task could not start whatever the owner chose', () => {
    it(
      'refuses an agent this machine does not run with the notice of a task that names its project, and without a card',
      QUICK,
      async () => {
        const cases: { text: string; deps: Partial<BridgeDeps>; agent: AgentKind; agents: AgentKind[] }[] = [
          { text: 'codex: fix the tests', deps: { agents: ['claude'] }, agent: 'codex', agents: ['claude'] },
          {
            text: 'fix the tests',
            deps: { agents: ['claude'], defaultAgent: 'codex' },
            agent: 'codex',
            agents: ['claude'],
          },
          { text: 'fix the tests', deps: { agents: [] }, agent: 'claude', agents: [] },
        ];
        for (const { text, deps, agent, agents } of cases) {
          const on = world({ deps });
          const told = saidCard(DM_TOP, notices.agentUnavailable(agent, agents));
          assert.deepEqual(await handled(on, dm(text)), [...takenDm(), told], text);
          assert.deepEqual(on.memory.listChoices(), [], text);
          // The same message with a directive for a project is told the same.
          const named = world({ deps });
          assert.deepEqual(await handled(named, dm(`[scratch] ${text}`)), [...takenDm(), told], text);
        }
      },
    );

    it(
      'says so once when none of the projects can be opened, with every project and its reason, and keeps nothing',
      QUICK,
      async () => {
        const unusable = {
          scratch: 'the directory is the home directory',
          bookmarks: 'the directory does not exist',
        };
        const on = world({ unusable });
        const told = noUsableProjectText({
          machine: MACHINE,
          home: HOME,
          defaultAlias: 'scratch',
          projects: [
            { alias: 'scratch', cwd: '', problem: unusable.scratch },
            { alias: 'bookmarks', cwd: '', problem: unusable.bookmarks },
          ],
        });
        assert.deepEqual(await handled(on, dm('fix the tests', { hasFiles: true })), [
          ...takenDm(),
          saidText(DM_TOP, told),
        ]);
        assert.ok(told.includes(unusable.scratch) && told.includes(unusable.bookmarks));
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(writesOf(on), [['claim'], ['setValue']]);
        assert.equal(on.deps.ids.next('choice'), 'choice-1', 'no id was made for a record that is not kept');
        assert.deepEqual(on.logger.lines.at(-1)?.fields, {
          channel: DM,
          ts: TS,
          reason: 'no_project_usable',
        });
        // The list is the one `!projects` shows.
        const listed = await next(on, dm('!projects', { ref: { channel: DM, ts: sentAgo(900) } }));
        const [, answer] = listed;
        assert.ok(answer?.op === 'post' && answer.message.kind === 'markdown');
        for (const line of told.split('\n').filter((entry) => entry.startsWith('- '))) {
          assert.ok(answer.message.text.includes(line), line);
        }
      },
    );

    it(
      'asks all the same when one of several projects can be opened, and lists the others with their reason',
      QUICK,
      async () => {
        const unusable = { scratch: 'the directory is the home directory' };
        const on = world({ unusable });
        const record = waitingTask({ offered: ['bookmarks'] });
        assert.deepEqual(await handled(on, dm('fix the tests')), [
          ...takenDm(),
          ...keptWaiting(record, askingCard('choice-1', unusable)),
        ]);
        const card = askingCard('choice-1', unusable);
        assert.ok(
          card.lines.some((line) => line.includes(unusable.scratch)),
          'the default is listed with its reason',
        );
        assert.deepEqual(
          card.buttons?.map((button) => [button.actionId, button.label, button.style]),
          [
            [projectButton(0), 'bookmarks', undefined],
            [ACTIONS.cancelChoice, '취소', undefined],
          ],
        );
        // The one button starts the task in the one project that can be opened.
        const started = await next(on, choose(0));
        assert.deepEqual(
          started.flatMap((entry) => (entry.op === 'begin' ? [entry.record.project] : [])),
          ['bookmarks'],
        );
      },
    );

    it(
      'opens every project when the message arrives, by the reason `Projects.open` gives at that moment',
      QUICK,
      async () => {
        let gone = false;
        const projects: Projects = {
          aliases: ALIASES,
          defaultAlias: 'scratch',
          open(alias: string): { cwd: string } {
            if (gone && alias === 'bookmarks') throw new Error('the directory does not exist');
            return { cwd: DIRECTORIES[alias] ?? '' };
          },
        };
        const on = world({ deps: { projects } });
        await handled(on, dm('fix the tests'));
        gone = true;
        await handled(on, dm('and the docs', { ref: { channel: DM, ts: sentAgo(900) } }));
        assert.deepEqual(
          on.memory.listChoices().map((record) => record.offered),
          [['scratch', 'bookmarks'], ['scratch']],
        );
      },
    );
  });

  // --------------------------------------------------------------------------- when it cannot be written

  describe('that cannot be written', () => {
    it(
      'keeps nothing, hands nothing to the outbox and gives no receipt when the store does not take the record',
      QUICK,
      async () => {
        const on = world();
        on.memory.failNext('putChoice', new RangeError('the state file cannot be written'));
        await on.bridge.handle(dm('fix the tests', { hasFiles: true }));
        await settle();
        assert.deepEqual(on.acts(), takenDm());
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(on.memory.listPendingPosts(), []);
        assert.deepEqual(writesOf(on), [['claim'], ['setValue']]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level !== 'info'),
          [
            {
              level: 'error',
              message: 'bridge: a task that waits for its project could not be kept',
              fields: { channel: DM, ts: TS, error: 'RangeError' },
            },
          ],
        );
        // The owner sends it again; a message that is delivered again is one that was seen.
        assert.deepEqual(await next(on, dm('fix the tests')), [seenBefore(messageKey(DM_MESSAGE))]);
      },
    );

    it(
      'keeps nothing and gives no receipt when the write of the batch fails; the card the outbox was handed by then is replaced when it arrives',
      QUICK,
      async () => {
        const on = world();
        on.memory.failNext('batch', new RangeError('the state file cannot be written'));
        await on.bridge.handle(dm('fix the tests', { hasFiles: true }));
        await settle();
        assert.deepEqual(on.acts(), [
          ...takenDm(),
          // The record and the card were made, and nothing of the two was written.
          kept(waitingTask()),
          postedForGood(DM_TOP, askingCard()),
          // The outbox sends what it was handed whatever the store does: a card without a record.
          replaced(CARD, LINE.over, { channel: DM, threadTs: TS }),
        ]);
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(on.memory.listPendingPosts(), []);
        assert.deepEqual(writesOf(on), [['claim'], ['setValue']]);
        assert.equal(
          on.acts().some((entry) => entry.op === 'react'),
          false,
          'no receipt: the owner sends the message again',
        );
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => [line.message, line.fields]),
          [
            [
              'bridge: a task that waits for its project could not be kept',
              { channel: DM, ts: TS, error: 'RangeError' },
            ],
          ],
        );
        // A click on that card before it was replaced finds no record and starts nothing.
        assert.deepEqual(await next(on, choose(0)), [
          claimed(clickKey(choose(0))),
          replaced(CARD, LINE.over, { channel: DM, threadTs: TS }),
        ]);
        // No timer was set for a task that is not kept.
        assert.equal(on.clock.pending(), 0);
      },
    );
  });

  // --------------------------------------------------------------------------- a click on the card

  describe('and a click on its card', () => {
    const card = (line: Card): Entry => replacedForGood(CARD, line, DM_TOP);
    const begins = (over: Partial<SessionRecord> = {}, directives = DEFAULTS): Entry =>
      begun(started(DM_TOP, 'fix the tests', over), first(directives));
    /** A card with project buttons that stands in the thread of a session: the task of that thread began from it. */
    const IN_SESSION_THREAD: MessageRef = { channel: DM, ts: CARD_TS };

    type Row = {
      name: string;
      /** The machine when the message arrives. */
      seed?: Seed;
      /** What the owner typed. `fix the tests` by default. */
      text?: string;
      /** What changes between the card and the click. */
      meanwhile?: (on: World) => void;
      click: InboundAction;
      /** What follows the claim of the click. */
      expect: Entry[];
      /** Whether the record is still there afterwards. */
      stays: boolean;
    };

    const rows: Row[] = [
      {
        name: 'the button of the default project starts the task there, as a message with that directive would',
        click: choose(0),
        expect: [begins(), dropped('choice-1'), card(LINE.chosen('scratch'))],
        stays: false,
      },
      {
        name: 'the button of another project starts the task there',
        click: choose(1),
        expect: [
          begins({ project: 'bookmarks', cwd: '/w/bookmarks' }, chose('claude', 'bookmarks', 'ask')),
          dropped('choice-1'),
          card(LINE.chosen('bookmarks')),
        ],
        stays: false,
      },
      {
        name: 'the task starts with the agent and in the mode its message named',
        text: 'codex: auto: fix the tests',
        click: choose(1),
        expect: [
          begins(
            { agent: 'codex', mode: 'auto', project: 'bookmarks', cwd: '/w/bookmarks' },
            chose('codex', 'bookmarks', 'auto'),
          ),
          dropped('choice-1'),
          card(LINE.chosen('bookmarks')),
        ],
        stays: false,
      },
      {
        name: 'a task whose message named no agent starts with the default agent of the moment of the click',
        meanwhile: (on) => {
          on.deps.defaultAgent = 'codex';
        },
        click: choose(0),
        expect: [
          begins({ agent: 'codex' }, chose('codex', 'scratch', 'ask')),
          dropped('choice-1'),
          card(LINE.chosen('scratch')),
        ],
        stays: false,
      },
      {
        name: 'a task that asked for automatic mode starts in ask where that mode is not available at the click, and is told so then',
        text: 'auto: fix the tests',
        meanwhile: (on) => {
          on.deps.autoAvailable = false;
        },
        click: choose(0),
        expect: [
          begins(),
          dropped('choice-1'),
          card(LINE.chosen('scratch')),
          saidCard(DM_TOP, notices.autoUnavailable()),
        ],
        stays: false,
      },
      {
        name: 'the cancel button ends the choice and starts nothing',
        click: choose('cancel'),
        expect: [dropped('choice-1'), card(LINE.cancelled)],
        stays: false,
      },
      {
        name: 'a project button whose number names none of the projects the card offered is dropped',
        click: choose(2),
        expect: [],
        stays: true,
      },
      {
        name: 'a project button with a number far beyond what a card offers is dropped',
        click: choose(9999),
        expect: [],
        stays: true,
      },
      {
        name: 'a click for a record nobody knows is told that the choice is over',
        click: choose(0, { value: 'choice-9' }),
        expect: [replaced(CARD, LINE.over, { channel: DM, threadTs: TS })],
        stays: true,
      },
      {
        name: 'a click without a value is told that the choice is over',
        click: choose(0, { value: '' }),
        expect: [replaced(CARD, LINE.over, { channel: DM, threadTs: TS })],
        stays: true,
      },
      {
        name: 'a click for a record nobody knows, in a thread that holds a session, is told in which project that task started',
        seed: { sessions: [session('s-dm', DM_THREAD, { project: 'bookmarks', cwd: '/w/bookmarks' })] },
        click: choose(0, { value: 'choice-9', on: IN_SESSION_THREAD, threadTs: ROOT_TS }),
        expect: [replaced(IN_SESSION_THREAD, LINE.chosen('bookmarks'), { channel: DM, threadTs: ROOT_TS })],
        stays: true,
      },
      {
        name: 'the cancel button of such a card is told the same, and cancels nothing',
        seed: { sessions: [session('s-dm', DM_THREAD, { project: 'bookmarks', cwd: '/w/bookmarks' })] },
        click: choose('cancel', { value: 'choice-9', on: IN_SESSION_THREAD, threadTs: ROOT_TS }),
        expect: [replaced(IN_SESSION_THREAD, LINE.chosen('bookmarks'), { channel: DM, threadTs: ROOT_TS })],
        stays: true,
      },
      {
        name: 'a click without a value on the first message of a thread that holds a session is told the project of that session',
        seed: { sessions: [session('s-dm', DM_THREAD)] },
        click: choose(1, { value: '', on: { channel: DM, ts: ROOT_TS }, threadTs: undefined }),
        expect: [replaced({ channel: DM, ts: ROOT_TS }, LINE.chosen('scratch'), undefined)],
        stays: true,
      },
      {
        name: 'a click for a record nobody knows, in the thread of a session whose record names no project, is told that the choice is over',
        seed: { sessions: [session('s-dm', DM_THREAD, { project: undefined })] },
        click: choose(0, { value: 'choice-9', on: IN_SESSION_THREAD, threadTs: ROOT_TS }),
        expect: [replaced(IN_SESSION_THREAD, LINE.over, { channel: DM, threadTs: ROOT_TS })],
        stays: true,
      },
      {
        name: 'a click for a record nobody knows, in a thread that holds no session while another thread does, is told that the choice is over',
        seed: { sessions: [session('s-dm', DM_THREAD)] },
        click: choose(0, { value: 'choice-9', on: IN_SESSION_THREAD, threadTs: EMPTY_ROOT_TS }),
        expect: [replaced(IN_SESSION_THREAD, LINE.over, { channel: DM, threadTs: EMPTY_ROOT_TS })],
        stays: true,
      },
      {
        name: 'a project that cannot be opened at the click is told with the notice of a task in it, and the choice stays open',
        meanwhile: (on) => {
          on.deps.projects = projectsOf({ bookmarks: 'the directory does not exist' });
        },
        click: choose(1),
        expect: [saidCard(DM_TOP, notices.projectUnavailable('bookmarks', 'the directory does not exist'))],
        stays: true,
      },
      {
        name: 'an agent that cannot be run at the click is told with the notice for it, and the choice ends',
        text: 'codex: fix the tests',
        meanwhile: (on) => {
          on.deps.agents = ['claude'];
        },
        click: choose(0),
        expect: [
          saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude'])),
          dropped('choice-1'),
          card(LINE.unavailable),
        ],
        stays: false,
      },
      {
        name: 'a default agent that cannot be run at the click ends the choice of a task that named none',
        meanwhile: (on) => {
          on.deps.agents = ['codex'];
        },
        click: choose(0),
        expect: [
          saidCard(DM_TOP, notices.agentUnavailable('claude', ['codex'])),
          dropped('choice-1'),
          card(LINE.unavailable),
        ],
        stays: false,
      },
      {
        name: 'the agent decides before the project: a task that can use neither is told of the agent, and ends',
        text: 'codex: fix the tests',
        meanwhile: (on) => {
          on.deps.agents = ['claude'];
          on.deps.projects = projectsOf({ bookmarks: 'the directory does not exist' });
        },
        click: choose(1),
        expect: [
          saidCard(DM_TOP, notices.agentUnavailable('codex', ['claude'])),
          dropped('choice-1'),
          card(LINE.unavailable),
        ],
        stays: false,
      },
      {
        name: 'a runner that refuses the session changes nothing: the owner clicks again',
        meanwhile: (on) => {
          on.sessions.refusal = new Error('the runner is shutting down');
        },
        click: choose(0),
        expect: [begins()],
        stays: true,
      },
      {
        name: 'a click whose time is over ends the choice with the line of a time that ran out, where the click was',
        meanwhile: (on) => {
          on.clock.sleep(TTL, 'hold');
        },
        click: choose(0),
        expect: [dropped('choice-1'), card(LINE.expired)],
        stays: false,
      },
      {
        name: 'the cancel button of a choice whose time is over gets the line of a time that ran out, not that of a cancel',
        meanwhile: (on) => {
          on.clock.sleep(TTL + 5_000, 'hold');
        },
        click: choose('cancel'),
        expect: [dropped('choice-1'), card(LINE.expired)],
        stays: false,
      },
    ];

    for (const row of rows) {
      it(row.name, QUICK, async () => {
        const on = await waiting(row.seed, row.text);
        const before = on.memory.getChoice('choice-1');
        row.meanwhile?.(on);
        const [claim, ...rest] = await next(on, row.click);
        // The click is claimed first, at whatever time it comes, and then leads to what the row says.
        assert.ok(claim?.op === 'claim' && claim.first && claim.key === clickKey(row.click));
        assert.deepEqual(rest, row.expect);
        assert.deepEqual(on.memory.getChoice('choice-1'), row.stays ? before : undefined);
      });
    }

    it('ends a choice in one write: the record goes and the line is kept', QUICK, async () => {
      for (const place of [0, 'cancel'] as const) {
        const on = await waiting();
        const written = on.memory.writes.length;
        await next(on, choose(place));
        assert.deepEqual(
          writesOf(on).slice(written),
          [['claim'], ['removeChoice', 'putPendingPost']],
          String(place),
        );
        const line = on.memory.listPendingPosts().at(-1);
        assert.deepEqual(line?.replaces, CARD, String(place));
      }
    });

    it(
      'lets the owner choose another project, or cancel, after one that could not be opened',
      QUICK,
      async () => {
        for (const then of [choose(0, { actionTs: sentAgo(400) }), choose('cancel')]) {
          const on = await waiting({ unusable: {} });
          on.deps.projects = projectsOf({ bookmarks: 'the directory does not exist' });
          await next(on, choose(1));
          const acts = await next(on, then);
          assert.deepEqual(
            acts.map((entry) => entry.op),
            then.actionId === ACTIONS.cancelChoice
              ? ['claim', 'removeChoice', 'update']
              : ['claim', 'begin', 'removeChoice', 'update'],
          );
          assert.deepEqual(on.memory.listChoices(), []);
        }
      },
    );

    it('starts the task after a runner that refused it, with the next click', QUICK, async () => {
      const on = await waiting();
      on.sessions.refusal = new Error('the runner is shutting down');
      await next(on, choose(0));
      assert.deepEqual(on.logger.lines.at(-1), {
        level: 'warn',
        message: 'bridge: a task was not started',
        fields: {
          channel: DM,
          ts: CARD.ts,
          action: ACTIONS.chooseProject,
          choice: 'choice-1',
          reason: 'not_begun',
          error: 'Error',
        },
      });
      on.sessions.refusal = undefined;
      const again = choose(0, { actionTs: sentAgo(400) });
      assert.deepEqual(await next(on, again), [
        claimed(clickKey(again)),
        begun(started(DM_TOP, 'fix the tests', { id: 's-2' }), first()),
        dropped('choice-1'),
        card(LINE.chosen('scratch')),
      ]);
    });

    it('starts the task once, however often its button is clicked', QUICK, async () => {
      const on = await waiting();
      const clicks = [
        choose(0),
        choose(0),
        choose(0, { actionTs: sentAgo(400) }),
        choose(1),
        choose('cancel'),
      ];
      const acts = await next(on, ...clicks);
      assert.equal(acts.filter((entry) => entry.op === 'begin').length, 1);
      assert.deepEqual(
        acts.map((entry) => entry.op),
        [
          ...['claim', 'begin', 'removeChoice', 'update'],
          // The same click, delivered again.
          'claim',
          // Later clicks find no record: the task has begun in that thread.
          ...['claim', 'update', 'claim', 'update', 'claim', 'update'],
        ],
      );
      // Each of them leaves the line the first click left, whichever button it was on: the card
      // never reads as a choice that is over while the task it started runs below it.
      const lines = acts.flatMap((entry) => (entry.op === 'update' ? [entry.message] : []));
      assert.deepEqual(lines, [
        cardMessage(LINE.chosen('scratch')),
        cardMessage(LINE.chosen('scratch')),
        cardMessage(LINE.chosen('scratch')),
        cardMessage(LINE.chosen('scratch')),
      ]);
    });

    it(
      'answers a second tap on the card of a task that has just begun with the line the first left, and does nothing else',
      QUICK,
      async () => {
        const later = { actionTs: sentAgo(400) };
        for (const second of [choose(1, later), choose(0, later), choose('cancel', later)]) {
          const on = await waiting();
          await next(on, choose(1));
          const begun = on.acts().filter((entry) => entry.op === 'begin').length;
          const written = on.memory.writes.length;
          const logged = on.logger.lines.length;
          // The card has its buttons still: the line of the first click is on its way.
          assert.deepEqual(await next(on, second), [
            claimed(clickKey(second)),
            replaced(CARD, LINE.chosen('bookmarks'), { channel: DM, threadTs: TS }),
          ]);
          // What starts, what is removed and what is logged are those of any click without a record.
          assert.equal(on.acts().filter((entry) => entry.op === 'begin').length, begun, second.actionId);
          assert.deepEqual(writesOf(on).slice(written), [['claim']], second.actionId);
          assert.deepEqual(on.logger.lines.slice(logged), [
            {
              level: 'info',
              message: 'bridge: a click named no task that waits for its project',
              fields: {
                channel: DM,
                ts: CARD.ts,
                action:
                  second.actionId === ACTIONS.cancelChoice ? ACTIONS.cancelChoice : ACTIONS.chooseProject,
              },
            },
          ]);
        }
      },
    );

    const elsewhere: { name: string; over: Partial<InboundAction> }[] = [
      { name: 'in another thread of the conversation', over: { threadTs: ROOT_TS } },
      {
        name: 'in a thread with the same timestamp in another conversation',
        over: { on: { channel: CHANNEL, ts: CARD.ts } },
      },
      { name: 'on a top-level message elsewhere', over: { threadTs: undefined } },
      { name: 'on a message whose thread timestamp is empty', over: { threadTs: '' } },
    ];
    for (const { name, over } of elsewhere) {
      it(`does not count for a click ${name}: it is logged and dropped`, QUICK, async () => {
        for (const place of [0, 'cancel'] as const) {
          const on = await waiting();
          const action = choose(place, over);
          assert.deepEqual(await next(on, action), [claimed(clickKey(action))]);
          assert.deepEqual(on.memory.listChoices(), [placed()]);
          const line = on.logger.lines.at(-1);
          assert.equal(line?.level, 'warn');
          assert.equal(line?.message, 'bridge: a click from outside the thread of its task did not count');
          assert.equal(line?.fields?.choice, 'choice-1');
        }
      });
    }

    it(
      'counts a project button exactly where a session button counts, whatever the click says of its thread',
      QUICK,
      async () => {
        const stamps: unknown[] = [undefined, null, '', TS, ROOT_TS, CARD.ts, 17, [TS], { ts: TS }];
        const messages: MessageRef[] = [
          CARD,
          { channel: DM, ts: TS },
          { channel: CHANNEL, ts: CARD.ts },
          { channel: CHANNEL, ts: TS },
        ];
        let counted = 0;
        for (const threadTs of stamps) {
          for (const message of messages) {
            const where = untyped<Partial<InboundAction>>({ on: message, threadTs });
            const label = `${JSON.stringify(threadTs)} on ${message.channel} ${message.ts}`;
            // The same click on a session button of a session that lives in the same thread.
            const asSession = world({ sessions: [session('s-top', DM_TOP)] });
            const reaches = (await handled(asSession, click({ ...where, value: 's-top' }))).some(
              (entry) => entry.op === 'deliver',
            );
            const on = await waiting();
            const starts = (await next(on, choose(0, where))).some((entry) => entry.op === 'begin');
            assert.equal(starts, reaches, label);
            if (starts) counted += 1;
          }
        }
        // In the thread: a reply that names it, and its first message, whether the click names
        // that message as its thread or names no thread (the field absent, or null).
        assert.equal(counted, 4);
      },
    );

    it(
      'names a project button without its number in the log, and the task, the session and the project by name',
      QUICK,
      async () => {
        const on = await waiting();
        await next(on, choose(1));
        assert.deepEqual(
          on.logger.lines.slice(-2).map((line) => [line.message, line.fields]),
          [
            ['bridge: a choice ended', { choice: 'choice-1', how: 'chosen' }],
            [
              'bridge: a task was started',
              {
                channel: DM,
                ts: CARD.ts,
                action: ACTIONS.chooseProject,
                choice: 'choice-1',
                session: 's-1',
                agent: 'claude',
                project: 'bookmarks',
                mode: 'ask',
              },
            ],
          ],
        );
        assert.equal(on.logger.text().includes(projectButton(1)), false);
      },
    );
  });

  // --------------------------------------------------------------------------- a record that outlived its task

  describe('whose record is still there while its thread holds a session', () => {
    /** A machine whose task has begun, and whose record could not be removed then. */
    async function leftBehind(): Promise<World> {
      const on = await waiting();
      on.memory.failNext('removeChoice', new RangeError('the state file cannot be written'));
      const acts = await on.bridge.handle(choose(0)).then(() => on.acts());
      assert.equal(acts.filter((entry) => entry.op === 'begin').length, 1, 'the task has begun');
      assert.deepEqual(on.memory.listChoices(), [placed()], 'and its record is still there');
      return on;
    }

    it(
      'says nothing when the record cannot be removed: the task has begun, and the card keeps its buttons',
      QUICK,
      async () => {
        const on = await waiting();
        on.memory.failNext('removeChoice', new RangeError('the state file cannot be written'));
        const before = on.acts().length;
        await on.bridge.handle(choose(0));
        await settle();
        assert.deepEqual(on.acts().slice(before), [
          claimed(clickKey(choose(0))),
          begun(started(DM_TOP, 'fix the tests'), first()),
        ]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => [line.message, line.fields]),
          [
            [
              'bridge: the end of a choice could not be written',
              { choice: 'choice-1', how: 'chosen', error: 'RangeError' },
            ],
          ],
        );
      },
    );

    it(
      'starts nothing from it again: a click on its card removes it, with its timer, and is told in which project the task started',
      QUICK,
      async () => {
        for (const place of [0, 1, 'cancel'] as const) {
          const on = await leftBehind();
          assert.equal(on.clock.pending(), 1, 'the record still has its timer');
          const again = choose(place, { actionTs: sentAgo(400) });
          assert.deepEqual(await next(on, again), [
            claimed(clickKey(again)),
            dropped('choice-1'),
            // The project of the session, whichever button was clicked now.
            replaced(CARD, LINE.chosen('scratch'), { channel: DM, threadTs: TS }),
          ]);
          assert.deepEqual(on.memory.listChoices(), []);
          assert.equal(on.clock.pending(), 0, 'no timer is left');
        }
      },
    );

    it(
      'is removed without a word when its timer fires, however long that is after its time',
      QUICK,
      async () => {
        const on = await leftBehind();
        const before = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), [dropped('choice-1')]);
        assert.deepEqual(on.memory.listChoices(), []);
      },
    );

    it(
      'is removed without a word by the bridge that starts next, also when its time is over by then',
      QUICK,
      async () => {
        for (const later of [0, TTL * 2]) {
          const on = await leftBehind();
          on.clock.sleep(later, 'hold');
          const restarted = world({
            memory: on.memory.reopened(),
            clock: on.clock,
            sessions: [session('s-1', DM_TOP, { phase: 'idle' })],
          });
          assert.deepEqual(
            restarted.created.filter((entry) => entry.op !== 'read'),
            [dropped('choice-1')],
            String(later),
          );
          assert.deepEqual(restarted.memory.listChoices(), []);
        }
      },
    );

    it(
      'leaves a reply and a command in that thread to the session, as in any thread of a session',
      QUICK,
      async () => {
        const on = await leftBehind();
        const reply = dm('one more thing', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS });
        assert.deepEqual(await next(on, reply), [
          claimed(messageKey(reply.ref)),
          delivered('s-1', { type: 'message', message: { id: reply.ref.ts, text: 'one more thing' } }),
          receipt(reply.ref),
        ]);
        const stop = dm('!stop', { ref: { channel: DM, ts: sentAgo(800) }, threadTs: TS });
        assert.deepEqual(await next(on, stop), [claimed(messageKey(stop.ref)), delivered('s-1', STOP)]);
      },
    );
  });

  // --------------------------------------------------------------------------- in its thread

  describe('and what is typed in its thread', () => {
    const reply = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
      dm(text, { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS, ...over });
    const NOT_STARTED = saidCard(DM_TOP, notices.projectNotChosen());
    const CANCELLED = [dropped('choice-1'), replacedForGood(CARD, LINE.cancelled, DM_TOP)];
    /** A busy session elsewhere, which only `!stop all` concerns. */
    const busy = (): Seed => ({ sessions: [session('s-ch', CHANNEL_THREAD, { phase: 'running' })] });

    type Row = { texts: readonly string[]; expect: Entry[]; stays: boolean };
    const rows: Row[] = [
      // A reply that would be a follow-up: not started yet, choose on the card.
      {
        texts: [
          'one more thing',
          'codex: [bookmarks] one more thing',
          `${ME} one more thing`,
          '[bookmark] todo',
        ],
        expect: [NOT_STARTED],
        stays: true,
      },
      // A stop cancels the choice as the cancel button does; nothing else is stopped.
      { texts: ['!stop', '!중지', '!STOP', '!stop now'], expect: CANCELLED, stays: false },
      {
        texts: ['!stop all', '!중지 all'],
        expect: [...CANCELLED, delivered('s-ch', STOP), saidCard(DM_TOP, notices.stoppedAll(1))],
        stays: false,
      },
      // A command for one session finds none: wrong arguments show the usage, as anywhere.
      {
        texts: ['!mode auto', '!auto', '!mode ask', '!승인', '!mode', '!new'],
        expect: [NOT_STARTED],
        stays: true,
      },
      {
        texts: ['!mode bogus', '!mode ask now'],
        expect: [saidCard(DM_TOP, notices.usage('!mode ask|auto'))],
        stays: true,
      },
      { texts: ['!new now'], expect: [saidCard(DM_TOP, notices.usage('!new'))], stays: true },
      // Every other command is answered as anywhere.
      {
        texts: ['!help', '!도움말', '', '  '],
        expect: [
          saidText(
            DM_TOP,
            helpText({ machine: MACHINE, agents: ['claude', 'codex'], commands: AVAILABLE_COMMANDS }),
          ),
        ],
        stays: true,
      },
      {
        // The status is that of the machine, as anywhere: its sessions, and the task that waits here.
        texts: ['!status'],
        expect: [
          saidText(
            DM_TOP,
            statusText({
              machine: MACHINE,
              home: HOME,
              version: VERSION,
              maxRunningTurns: 2,
              sessions: [session('s-ch', CHANNEL_THREAD, { phase: 'running' })],
              waitingForProject: 1,
            }),
          ),
        ],
        stays: true,
      },
      {
        texts: ['!version'],
        expect: [saidText(DM_TOP, versionText({ machine: MACHINE, version: VERSION }))],
        stays: true,
      },
      { texts: ['!diff'], expect: [saidCard(DM_TOP, notices.commandUnavailable('diff'))], stays: true },
      {
        texts: ['!frobnicate'],
        expect: [saidCard(DM_TOP, notices.unknownCommand('frobnicate', AVAILABLE_COMMANDS))],
        stays: true,
      },
    ];

    for (const row of rows) {
      for (const text of row.texts) {
        it(`${JSON.stringify(text)} leads to what the table says`, QUICK, async () => {
          const on = await waiting(busy());
          const event = reply(text);
          assert.deepEqual(await next(on, event), [claimed(messageKey(event.ref)), ...row.expect]);
          assert.deepEqual(on.memory.listChoices(), row.stays ? [placed()] : []);
        });
      }
    }

    it('answers !projects as anywhere', QUICK, async () => {
      const on = await waiting();
      const acts = await next(on, reply('!projects'));
      assert.deepEqual(
        acts.map((entry) => (entry.op === 'post' ? entry.message.kind : entry.op)),
        ['claim', 'markdown'],
      );
      assert.deepEqual(on.memory.listChoices(), [placed()]);
    });

    it('gives a reply no receipt, keeps nothing of it and says nothing about its files', QUICK, async () => {
      const on = await waiting();
      const event = reply('see the screenshot', { subtype: 'file_share', hasFiles: true });
      assert.deepEqual(await next(on, event), [claimed(messageKey(event.ref)), NOT_STARTED]);
      assert.deepEqual(on.memory.listChoices(), [placed()], 'the record is as it was');
      // The task starts later with the message it was kept with, and nothing of the reply.
      const started = await next(on, choose(0));
      assert.deepEqual(textsHandedOver(started), ['fix the tests']);
    });

    it('answers files without text as in any thread of its own', QUICK, async () => {
      const on = await waiting();
      const event = reply('', { subtype: 'file_share', hasFiles: true });
      assert.deepEqual(await next(on, event), [
        claimed(messageKey(event.ref)),
        saidCard(DM_TOP, notices.attachmentsUnsupported()),
      ]);
    });

    it('does not act on a reply that addresses someone else', QUICK, async () => {
      const on = await waiting();
      assert.deepEqual(await next(on, reply(`${THEM} what do you think`)), []);
      assert.deepEqual(on.memory.listChoices(), [placed()]);
    });

    it(
      'takes a reply in a thread without a session and without a waiting task for what it was: there is no task',
      QUICK,
      async () => {
        const on = await waiting();
        await next(on, choose('cancel'));
        const event = reply('one more thing');
        assert.deepEqual(await next(on, event), [
          claimed(messageKey(event.ref)),
          saidCard(DM_TOP, notices.noSession()),
        ]);
      },
    );

    it(
      'puts the line of a stop where the card is, and into the thread while the card is on its way',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        assert.deepEqual(on.memory.listChoices(), [waitingTask()], 'the record does not know its card yet');
        const event = reply('!stop');
        assert.deepEqual(await next(on, event), [
          claimed(messageKey(event.ref)),
          dropped('choice-1'),
          postedForGood(DM_TOP, LINE.cancelled),
        ]);
      },
    );

    describe('leaves the tasks that wait alone when a stop is typed anywhere else', () => {
      const elsewhere: { name: string; event: InboundMessage; seed?: Seed }[] = [
        { name: '!stop at top level', event: dm('!stop', { ref: { channel: DM, ts: sentAgo(900) } }) },
        {
          name: '!stop all at top level',
          event: dm('!stop all', { ref: { channel: DM, ts: sentAgo(900) } }),
        },
        {
          name: '!stop all in the thread of a session',
          event: inChannel('!stop all', { ref: { channel: CHANNEL, ts: sentAgo(900) }, threadTs: ROOT_TS }),
        },
        {
          name: '!stop in the thread of a session',
          event: inChannel('!stop', { ref: { channel: CHANNEL, ts: sentAgo(900) }, threadTs: ROOT_TS }),
        },
      ];
      for (const { name, event } of elsewhere) {
        it(name, QUICK, async () => {
          const on = await waiting(busy());
          const acts = await next(on, event);
          assert.deepEqual(
            acts.filter((entry) => entry.op === 'deliver'),
            [delivered('s-ch', STOP)],
            'the busy session is stopped',
          );
          assert.equal(
            acts.some((entry) => entry.op === 'removeChoice' || entry.op === 'update'),
            false,
          );
          assert.deepEqual(on.memory.listChoices(), [placed()]);
        });
      }
    });
  });

  // --------------------------------------------------------------------------- edits and deletions

  describe('and an edit or a deletion of its message', () => {
    const edited = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
      dm(text, { subtype: 'message_changed', ...over });
    const deleted = (over: Partial<InboundMessage> = {}): InboundMessage =>
      dm('', { subtype: 'message_deleted', ...over });
    const RETRACTED = [dropped('choice-1'), replacedForGood(CARD, LINE.retracted, DM_TOP)];

    type Row = {
      name: string;
      /** What the owner typed. `fix the tests` by default. */
      typed?: string;
      event: InboundMessage;
      /** Whether the choice ends. */
      ends: boolean;
    };

    const rows: Row[] = [
      // ---- the message still asks for the same
      {
        name: 'an edit that leaves the text as it is (a link preview was added)',
        event: edited('fix the tests'),
        ends: false,
      },
      {
        name: 'an edit that leaves the text as it is and names the message as its own thread, as one with replies does',
        event: edited('fix the tests', { threadTs: TS }),
        ends: false,
      },
      {
        name: 'an edit that leaves the text and adds a file',
        event: edited('fix the tests', { hasFiles: true }),
        ends: false,
      },
      {
        name: 'an edit that changes nothing but white space around the text',
        event: edited('  fix the tests '),
        ends: false,
      },
      {
        name: 'an edit that leaves the agent and the mode the message named, in another order',
        typed: 'codex: auto: fix the tests',
        event: edited('auto: codex: fix the tests'),
        ends: false,
      },
      {
        name: 'an edit that leaves the agent and the mode the message named, in other letters',
        typed: 'codex: auto: fix the tests',
        event: edited('CODEX: AUTO: fix the tests'),
        ends: false,
      },
      // ---- the text changed
      { name: 'an edit that changes the prompt', event: edited('fix the docs'), ends: true },
      {
        name: 'an edit that replaces the text, as a deletion of a message with replies is reported',
        event: edited('This message was deleted.'),
        ends: true,
      },
      {
        name: 'an edit that makes it a command, which is not carried out',
        event: edited('!status'),
        ends: true,
      },
      { name: 'an edit that leaves nothing of it', event: edited(''), ends: true },
      { name: 'an edit that glues a keyword to the text', event: edited('auto:fix the tests'), ends: true },
      // ---- the agent or the mode changed
      {
        name: 'an edit that names an agent where the message named none',
        event: edited('codex: fix the tests'),
        ends: true,
      },
      {
        name: 'an edit that spells out the default agent: the task would not follow the default any more',
        event: edited('claude: fix the tests'),
        ends: true,
      },
      { name: 'an edit that asks for automatic mode', event: edited('auto: fix the tests'), ends: true },
      { name: 'an edit that spells out the mode ask', event: edited('ask: fix the tests'), ends: true },
      {
        name: 'an edit that names another agent than the message named',
        typed: 'codex: fix the tests',
        event: edited('claude: fix the tests'),
        ends: true,
      },
      {
        name: 'an edit that drops the mode the message named',
        typed: 'codex: auto: fix the tests',
        event: edited('codex: fix the tests'),
        ends: true,
      },
      {
        name: 'an edit that drops the agent the message named',
        typed: 'codex: auto: fix the tests',
        event: edited('auto: fix the tests'),
        ends: true,
      },
      // ---- a project is named
      { name: 'an edit that names a project', event: edited('[bookmarks] fix the tests'), ends: true },
      { name: 'an edit that names the default project', event: edited('scratch: fix the tests'), ends: true },
      {
        name: 'an edit after which the message would only get a notice, which is not posted',
        event: edited('[bookmark] fix the tests'),
        ends: true,
      },
      // ---- deleted
      { name: 'a deletion', event: deleted(), ends: true },
      {
        name: 'a deletion that still carries the text of the message',
        event: dm('fix the tests', { subtype: 'message_deleted' }),
        ends: true,
      },
      // ---- another message
      {
        name: 'an edit of a reply in the thread',
        event: edited('fix the docs', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS }),
        ends: false,
      },
      {
        name: 'a deletion of a reply in the thread',
        event: deleted({ ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS }),
        ends: false,
      },
      {
        name: 'an edit of a message with the same timestamp in another conversation',
        event: inChannel('fix the docs', { subtype: 'message_changed' }),
        ends: false,
      },
      {
        name: 'an edit of another top-level message',
        event: edited('fix the docs', { ref: { channel: DM, ts: sentAgo(900) } }),
        ends: false,
      },
    ];

    for (const { name, typed, event, ends } of rows) {
      it(`${ends ? 'ends the choice on' : 'changes nothing on'} ${name}`, QUICK, async () => {
        const on = await waiting({}, typed);
        const before = on.memory.listChoices();
        assert.deepEqual(await next(on, event), ends ? RETRACTED : []);
        assert.deepEqual(on.memory.listChoices(), ends ? [] : before);
        // Delivered again, it finds the same and does nothing more.
        assert.deepEqual(await next(on, event, event), []);
      });
    }

    it('has a row for every way an edit can leave the message: the same, a preview, another text, agent or mode, a project, and a deletion', () => {
      assert.ok(rows.filter((row) => !row.ends).length >= 6);
      assert.ok(rows.filter((row) => row.ends).length >= 12);
      assert.ok(rows.some((row) => row.event.subtype === 'message_deleted' && row.ends));
    });

    it(
      'claims nothing and gives no notice for it: the line on the card says what happened',
      QUICK,
      async () => {
        const on = await waiting();
        const written = on.memory.writes.length;
        assert.deepEqual(await next(on, edited('fix the docs')), RETRACTED);
        assert.deepEqual(writesOf(on).slice(written), [['removeChoice', 'putPendingPost']]);
      },
    );

    it('puts the line into the thread while the card is still on its way', QUICK, async () => {
      const on = world();
      on.outbox.held = true;
      await handled(on, dm('fix the tests'));
      assert.deepEqual(await next(on, deleted()), [
        dropped('choice-1'),
        postedForGood(DM_TOP, LINE.retracted),
      ]);
    });

    const strangers: { name: string; over: Partial<InboundMessage> }[] = [
      { name: 'another user', over: { userId: STRANGER } },
      { name: 'the owner id in another workspace', over: { teamId: OTHER_TEAM } },
      { name: 'a bot that names the owner as its user', over: { botId: OTHER_BOT_ID } },
      { name: 'nobody the event names', over: { userId: undefined } },
    ];
    for (const { name, over } of strangers) {
      it(`does not even look for the task when ${name} wrote the message that changed`, QUICK, async () => {
        for (const event of [edited('fix the docs', over), deleted(over)]) {
          const on = await waiting();
          const before = on.journal.length;
          await on.bridge.handle(event);
          assert.equal(on.journal.length, before, event.subtype);
          assert.deepEqual(on.memory.listChoices(), [placed()], event.subtype);
        }
      });
    }

    it(
      'ends a choice whose time is over with the line of a time that ran out, whatever the edit says',
      QUICK,
      async () => {
        for (const event of [edited('fix the tests'), edited('fix the docs'), deleted()]) {
          const on = await waiting();
          on.clock.sleep(TTL, 'hold');
          assert.deepEqual(await next(on, event), [
            dropped('choice-1'),
            replacedForGood(CARD, LINE.expired, DM_TOP),
          ]);
        }
      },
    );
  });

  // --------------------------------------------------------------------------- time

  describe('and time', () => {
    const EXPIRED = [dropped('choice-1'), replacedForGood(CARD, LINE.expired, DM_TOP)];

    /** What the bridge did since `before` entries of its journal, questions left out. */
    const since = (on: World, before: number): Entry[] => on.acts().slice(before);

    it(
      'is open until the lifetime of an approval has passed since the record was made, and ends then with a mention of the owner',
      QUICK,
      async () => {
        const on = await waiting();
        const before = on.acts().length;
        on.clock.advance(TTL - 1);
        await settle();
        assert.deepEqual(since(on, before), [], 'a millisecond before its time is over');
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        on.clock.advance(1);
        await settle();
        assert.deepEqual(since(on, before), EXPIRED);
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(LINE.expired.lines, [
          `<@${OWNER}>`,
          '프로젝트를 고르지 않아 작업을 시작하지 않았습니다. 메시지를 다시 보내 주세요.',
        ]);
        on.outbox.assertClean();
        assert.equal(on.clock.pending(), 0, 'no timer is left');
      },
    );

    it('goes by the lifetime the bridge is handed', QUICK, async () => {
      const on = await waiting({ deps: { approvalTtlMs: 5_000 } });
      const before = on.acts().length;
      on.clock.advance(4_999);
      assert.deepEqual(since(on, before), []);
      on.clock.advance(1);
      assert.deepEqual(since(on, before), EXPIRED);
    });

    it(
      'counts from the moment the record was made, not from the last time somebody looked at it',
      QUICK,
      async () => {
        const on = await waiting();
        on.clock.advance(TTL - 1_000);
        const reply = dm('one more thing', {
          ref: { channel: DM, ts: sentAgo(-(TTL - 2_000)) },
          threadTs: TS,
        });
        await next(on, reply);
        const before = on.acts().length;
        on.clock.advance(999);
        assert.deepEqual(since(on, before), []);
        on.clock.advance(1);
        assert.deepEqual(since(on, before), EXPIRED);
      },
    );

    it('has one timer for every record, each for what is left of its own time', QUICK, async () => {
      const on = await waiting();
      on.clock.advance(60_000);
      const second: MessageRef = { channel: DM, ts: sentAgo(-59_000) };
      await next(on, dm('and the docs', { ref: second }));
      assert.equal(on.clock.pending(), 2);
      const before = on.acts().length;
      on.clock.advance(TTL - 60_000);
      await settle();
      assert.deepEqual(since(on, before), EXPIRED);
      assert.deepEqual(
        on.memory.listChoices().map((record) => record.id),
        ['choice-2'],
      );
      on.clock.advance(60_000);
      await settle();
      assert.deepEqual(on.memory.listChoices(), []);
      assert.equal(on.clock.pending(), 0);
    });

    it(
      'stops the timer of a choice that ended: nothing is said when its time would have been over',
      QUICK,
      async () => {
        for (const end of [choose(0), choose('cancel'), dm('', { subtype: 'message_deleted' })]) {
          const on = await waiting();
          await next(on, end);
          assert.equal(on.clock.pending(), 0);
          const before = on.acts().length;
          on.clock.advance(TTL * 2);
          await settle();
          assert.deepEqual(since(on, before), []);
        }
      },
    );

    describe('is ended by whoever looks at it after its time, when its timer has not', () => {
      const reply = (text: string): InboundMessage =>
        dm(text, { ref: { channel: DM, ts: sentAgo(-(TTL + 1_000)) }, threadTs: TS });
      const lookers: { name: string; event: Inbound; more?: Entry[] }[] = [
        { name: 'a click on a project button', event: choose(1) },
        { name: 'a click on the cancel button', event: choose('cancel') },
        { name: 'a reply', event: reply('one more thing') },
        { name: '!stop', event: reply('!stop') },
        { name: '!stop all', event: reply('!stop all'), more: [saidCard(DM_TOP, notices.stoppedAll(0))] },
        { name: '!mode auto', event: reply('!mode auto') },
        { name: '!new', event: reply('!new') },
        {
          name: '!version, which is answered as anywhere',
          event: reply('!version'),
          more: [saidText(DM_TOP, versionText({ machine: MACHINE, version: VERSION }))],
        },
        {
          name: 'a word that is no command, which is answered as anywhere',
          event: reply('!frobnicate'),
          more: [saidCard(DM_TOP, notices.unknownCommand('frobnicate', AVAILABLE_COMMANDS))],
        },
      ];
      for (const { name, event, more = [] } of lookers) {
        it(name, QUICK, async () => {
          const on = await waiting();
          // The machine was away: the clock is past the time of the record, and no timer has fired.
          on.clock.sleep(TTL + 2_000, 'hold');
          const acts = await next(on, event);
          const [claim, ...rest] = acts;
          assert.equal(claim?.op, 'claim');
          assert.deepEqual(rest, [...EXPIRED, ...more]);
          assert.deepEqual(on.memory.listChoices(), []);
          assert.equal(
            acts.some((entry) => entry.op === 'begin'),
            false,
            'nothing starts from a choice whose time is over',
          );
          // The thread never held a session: nothing is said of one that would be gone.
          assert.deepEqual(
            on.logger.lines.filter((line) => line.level !== 'info').map((line) => line.message),
            [],
          );
        });
      }
    });

    it(
      'waits for the rest when its timer finds the time not over, because the clock was set back',
      QUICK,
      async () => {
        const manual = new ManualClock();
        let setBack = 0;
        const clock: Clock = {
          now: () => manual.now() - setBack,
          after: (ms, fn) => manual.after(ms, fn),
          soon: (fn) => manual.soon(fn),
        };
        const on = world({ clock: manual, deps: { clock } });
        await handled(on, dm('fix the tests'));
        const before = on.acts().length;
        setBack = 60_000;
        manual.advance(TTL);
        await settle();
        assert.deepEqual(since(on, before), [], 'by the clock of the bridge a minute is left');
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        manual.advance(59_999);
        assert.deepEqual(since(on, before), []);
        manual.advance(1);
        await settle();
        assert.deepEqual(since(on, before), EXPIRED);
      },
    );

    it('is over at once where the lifetime it is handed is no time at all', QUICK, async () => {
      for (const approvalTtlMs of [
        0,
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        untyped<number>(undefined),
        untyped<number>('7200000'),
      ]) {
        const on = await waiting({ deps: { approvalTtlMs } });
        const acts = await next(on, choose(0));
        assert.deepEqual(acts.slice(1), EXPIRED, String(approvalTtlMs));
      }
    });

    it('says the line without a mention when the owner is nobody a mention could name', QUICK, async () => {
      const on = await waiting();
      on.deps.owner = { teamId: TEAM, ownerUserId: 'not a user id', appId: APP };
      const before = on.acts().length;
      on.clock.advance(TTL);
      await settle();
      assert.deepEqual(since(on, before), [
        dropped('choice-1'),
        replacedForGood(CARD, projectChoiceEnded('expired'), DM_TOP),
      ]);
    });
  });

  // --------------------------------------------------------------------------- a mention that an edit adds

  describe('whose time runs out under a chat profile where a mention that an edit adds notifies nobody', () => {
    /** What a bridge is told under such a chat profile. */
    const QUIET: Seed = { deps: { editNotifies: false } };
    /** The line of a time that ran out as it takes the place of the card there: without the mention. */
    const BARE = projectChoiceEnded('expired');
    /** The card is closed by the edit, and the line with the mention is a new message in the thread. */
    const TOLD = [
      dropped('choice-1'),
      replacedForGood(CARD, BARE, DM_TOP),
      postedForGood(DM_TOP, LINE.expired),
    ];
    /** What a bridge does that takes such an edit to notify: the line with the mention takes the place of the card. */
    const EDITED = [dropped('choice-1'), replacedForGood(CARD, LINE.expired, DM_TOP)];

    it(
      'closes the card by an edit without the mention and posts the line with the mention into the thread, both kept with the removal of the record in one write',
      QUICK,
      async () => {
        const on = await waiting(QUIET);
        const before = on.acts().length;
        const written = on.memory.writes.length;
        on.clock.advance(TTL - 1);
        await settle();
        assert.deepEqual(on.acts().slice(before), [], 'a millisecond before its time is over');
        on.clock.advance(1);
        await settle();
        assert.deepEqual(on.acts().slice(before), TOLD);
        assert.deepEqual(writesOf(on).slice(written), [['removeChoice', 'putPendingPost', 'putPendingPost']]);
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(BARE.lines, [
          '프로젝트를 고르지 않아 작업을 시작하지 않았습니다. 메시지를 다시 보내 주세요.',
        ]);
        assert.deepEqual(LINE.expired.lines, [`<@${OWNER}>`, ...BARE.lines]);
        on.outbox.assertClean();
        assert.equal(on.clock.pending(), 0, 'no timer is left');
      },
    );

    it(
      'does the same for whoever looks at the record after its time, when its timer has not',
      QUICK,
      async () => {
        const late = (text: string): InboundMessage =>
          dm(text, { ref: { channel: DM, ts: sentAgo(-(TTL + 1_000)) }, threadTs: TS });
        const lookers: { name: string; event: Inbound; claims: boolean }[] = [
          { name: 'a click on a project button', event: choose(1), claims: true },
          { name: 'a click on the cancel button', event: choose('cancel'), claims: true },
          { name: 'a reply', event: late('one more thing'), claims: true },
          { name: '!stop', event: late('!stop'), claims: true },
          {
            name: 'an edit of its message',
            event: dm('fix the docs', { subtype: 'message_changed' }),
            claims: false,
          },
          { name: 'a deletion of its message', event: dm('', { subtype: 'message_deleted' }), claims: false },
        ];
        for (const { name, event, claims } of lookers) {
          const on = await waiting(QUIET);
          on.clock.sleep(TTL + 2_000, 'hold');
          const acts = await next(on, event);
          assert.deepEqual(claims ? acts.slice(1) : acts, TOLD, name);
          assert.equal(
            acts.filter((entry) => entry.op === 'post').length,
            1,
            `${name}: the owner is told once`,
          );
        }
      },
    );

    it('does the same when the bridge starts and finds a record whose time is over', QUICK, async () => {
      const on = await waiting(QUIET);
      on.bridge.close();
      on.clock.sleep(TTL, 'hold');
      const after = world({ memory: on.memory.reopened(), clock: on.clock, ...QUIET });
      assert.deepEqual(
        after.created.filter((entry) => entry.op !== 'read'),
        TOLD,
      );
    });

    it(
      'posts the line with the mention once, and edits nothing, where the place of the card is not known',
      QUICK,
      async () => {
        const on = world(QUIET);
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        const before = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), [dropped('choice-1'), postedForGood(DM_TOP, LINE.expired)]);
      },
    );

    it(
      'posts nothing more where the owner is nobody a mention could name: the line takes the place of the card',
      QUICK,
      async () => {
        const on = await waiting(QUIET);
        on.deps.owner = { teamId: TEAM, ownerUserId: 'not a user id', appId: APP };
        const before = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), [dropped('choice-1'), replacedForGood(CARD, BARE, DM_TOP)]);
      },
    );

    it(
      'leaves every other end of a choice as it is: one line takes the place of the card, and nothing is posted',
      QUICK,
      async () => {
        const ends: { name: string; event: Inbound; line: Card; claims: boolean }[] = [
          { name: 'cancelled', event: choose('cancel'), line: LINE.cancelled, claims: true },
          {
            name: 'retracted',
            event: dm('', { subtype: 'message_deleted' }),
            line: LINE.retracted,
            claims: false,
          },
        ];
        for (const { name, event, line, claims } of ends) {
          const on = await waiting(QUIET);
          const acts = await next(on, event);
          assert.deepEqual(
            claims ? acts.slice(1) : acts,
            [dropped('choice-1'), replacedForGood(CARD, line, DM_TOP)],
            name,
          );
        }
        // The click that starts the task leaves the line that names the project, and the session begins.
        const on = await waiting(QUIET);
        const acts = await next(on, choose(1));
        assert.deepEqual(
          acts.filter((entry) => entry.op === 'update' || entry.op === 'post'),
          [replacedForGood(CARD, LINE.chosen('bookmarks'), DM_TOP)],
        );
      },
    );

    it(
      'is what a bridge does that is told anything but `true`; told nothing, or `true`, it adds the mention by the edit',
      QUICK,
      async () => {
        const ended = async (told: unknown): Promise<Entry[]> => {
          const on = await waiting(
            told === 'nothing' ? {} : { deps: { editNotifies: untyped<boolean>(told) } },
          );
          const before = on.acts().length;
          on.clock.advance(TTL);
          await settle();
          return on.acts().slice(before);
        };
        for (const told of ['nothing', true]) assert.deepEqual(await ended(told), EDITED, String(told));
        for (const told of [false, null, 0, 1, 'true', 'yes', {}]) {
          assert.deepEqual(await ended(told), TOLD, JSON.stringify(told));
        }
      },
    );

    it(
      'removes the record once more when the write of the end fails behind the two messages, and says nothing twice',
      QUICK,
      async () => {
        const on = await waiting(QUIET);
        const before = on.acts().length;
        // The write at the end of the batch fails: the outbox has both messages by then.
        on.memory.failNext('batch', new RangeError('the state file cannot be written'));
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), [...TOLD, dropped('choice-1')]);
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => line.message),
          ['bridge: the end of a choice could not be written'],
        );
        // Its time comes again for nobody: the record is gone, and nothing more is said.
        const after = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(after), []);
      },
    );
  });

  // --------------------------------------------------------------------------- restarts

  describe('and a restart', () => {
    /** The bridge that starts next over what a run left in the store, `later` milliseconds on. */
    function restarted(on: World, later = 0, seed: Seed = {}): World {
      on.bridge.close();
      on.clock.sleep(later, 'hold');
      return world({ memory: on.memory.reopened(), clock: on.clock, ...seed });
    }
    const did = (on: World): Entry[] => on.created.filter((entry) => entry.op !== 'read');

    it(
      'reads the records the previous run left when it is created, before it takes an event',
      QUICK,
      async () => {
        const on = await waiting();
        const after = restarted(on, 60_000);
        assert.deepEqual(
          after.created.map((entry) => (entry.op === 'read' ? entry.what : entry.op)),
          ['store.listChoices', 'sessions.find'],
        );
        assert.deepEqual(did(after), [], 'a record whose time is not over is waited for again');
        assert.deepEqual(after.memory.listChoices(), [placed()]);
        assert.deepEqual(after.memory.writes, []);
      },
    );

    it('waits for what is left of the time of a record, and ends it then', QUICK, async () => {
      const on = await waiting();
      const after = restarted(on, 60_000);
      assert.equal(after.clock.pending(), 1, 'the timer of the run before is gone, and one is set');
      after.clock.advance(TTL - 60_001);
      await settle();
      assert.deepEqual(after.acts(), []);
      after.clock.advance(1);
      await settle();
      assert.deepEqual(after.acts(), [dropped('choice-1'), replacedForGood(CARD, LINE.expired, DM_TOP)]);
      after.outbox.assertClean();
    });

    it('takes a click on the card of the run before as that run would have', QUICK, async () => {
      for (const place of [0, 1, 'cancel'] as const) {
        const before = await waiting();
        const after = restarted(before, 60_000);
        const action = choose(place);
        const acts = await handled(after, action);
        const expected =
          place === 'cancel'
            ? [dropped('choice-1'), replacedForGood(CARD, LINE.cancelled, DM_TOP)]
            : [
                begun(
                  started(DM_TOP, 'fix the tests', {
                    project: ALIASES[place],
                    cwd: DIRECTORIES[ALIASES[place] ?? ''],
                    createdAt: NOW + 60_000,
                    activeAt: NOW + 60_000,
                  }),
                  { id: TS, text: 'fix the tests', directives: chose('claude', ALIASES[place] ?? '', 'ask') },
                ),
                dropped('choice-1'),
                replacedForGood(CARD, LINE.chosen(ALIASES[place] ?? ''), DM_TOP),
              ];
        assert.deepEqual(
          acts,
          [{ op: 'claim', key: clickKey(action), at: NOW + 60_000, first: true }, ...expected],
          String(place),
        );
      }
    });

    it(
      'goes by the configuration of the run that is clicked in: a project that was removed since is told why, and the one that is left starts the task',
      QUICK,
      async () => {
        const before = await waiting();
        // The configuration lost its second project while the bridge was down: this machine has
        // one project now, and would ask nobody today.
        const gone = 'the configuration has no such project';
        const after = restarted(before, 60_000, { aliases: ALONE, unusable: { bookmarks: gone } });
        assert.equal(after.clock.pending(), 1, 'the task that waited is waited for all the same');

        // Its thread is still its own: a reply is told that nothing has started, and a link
        // preview changes nothing.
        const reply = dm('one more thing', { ref: { channel: DM, ts: sentAgo(-59_000) }, threadTs: TS });
        assert.deepEqual((await handled(after, reply)).slice(1), [
          saidCard(DM_TOP, notices.projectNotChosen()),
        ]);
        assert.deepEqual(await next(after, dm('fix the tests', { subtype: 'message_changed' })), []);

        // The button of the project that is gone says why, and leaves the choice open.
        assert.deepEqual((await next(after, choose(1))).slice(1), [
          saidCard(DM_TOP, notices.projectUnavailable('bookmarks', gone)),
        ]);
        assert.deepEqual(after.memory.listChoices(), [placed()]);

        // The button of the project that is left starts the task there.
        const started = await next(after, choose(0));
        assert.deepEqual(
          started.flatMap((entry) => (entry.op === 'begin' ? [[entry.record.project, entry.message]] : [])),
          [['scratch', { id: TS, text: 'fix the tests', directives: DEFAULTS }]],
        );
        assert.deepEqual(started.at(-1), replacedForGood(CARD, LINE.chosen('scratch'), DM_TOP));
        assert.deepEqual(after.memory.listChoices(), []);
      },
    );

    it(
      'ends a record whose time ran out while the bridge was down, once, where its card is',
      QUICK,
      async () => {
        const on = await waiting();
        const after = restarted(on, TTL);
        assert.deepEqual(did(after), [dropped('choice-1'), replacedForGood(CARD, LINE.expired, DM_TOP)]);
        assert.deepEqual(writesOf(after), [['removeChoice', 'putPendingPost']]);
        assert.equal(after.clock.pending(), 0);
        // The bridge that starts after that one finds nothing, and says nothing a second time.
        const again = restarted(after, TTL);
        assert.deepEqual(did(again), []);
        assert.deepEqual(writesOf(again), []);
      },
    );

    it(
      'posts the line into the thread for a record that never learned where its card is',
      QUICK,
      async () => {
        // The run died between the write of the record and the report of the post.
        const on = world();
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        const after = restarted(on, TTL);
        assert.deepEqual(did(after), [dropped('choice-1'), postedForGood(DM_TOP, LINE.expired)]);
      },
    );

    it('deals with every record it finds, each by its own standing', QUICK, async () => {
      const at = (ago: number): ThreadRef => ({ channel: DM, threadTs: sentAgo(ago) });
      const record = (id: string, ago: number, createdAt: number): ChoiceRecord =>
        waitingTask({ id, thread: at(ago), message: { id: sentAgo(ago), text: 'fix the tests' }, createdAt });
      const on = world({
        sessions: [session('s-begun', at(3_000)), session('s-old', at(4_000))],
        choices: [
          record('c-open', 1_000, NOW - 1_000),
          record('c-over', 2_000, NOW - TTL),
          record('c-begun', 3_000, NOW - 1_000),
          // Its task began, and its time is over as well: it is over without a word.
          record('c-old', 4_000, NOW - TTL * 3),
          record('c-late', 5_000, NOW - TTL + 1),
        ],
      });
      assert.deepEqual(did(on), [
        dropped('c-over'),
        postedForGood(at(2_000), LINE.expired),
        dropped('c-begun'),
        dropped('c-old'),
      ]);
      assert.deepEqual(
        on.memory.listChoices().map((kept) => kept.id),
        ['c-open', 'c-late'],
      );
      assert.equal(on.clock.pending(), 2);
      on.clock.advance(1);
      await settle();
      assert.deepEqual(on.acts(), [dropped('c-late'), postedForGood(at(5_000), LINE.expired)]);
    });

    it(
      'goes on with the other records when one of them cannot be dealt with, and says so in the log',
      QUICK,
      async () => {
        const at = (ago: number): ThreadRef => ({ channel: DM, threadTs: sentAgo(ago) });
        const memory = new MemoryStore(new ManualClock());
        for (const [id, ago] of [
          ['c-1', 1_000],
          ['c-2', 2_000],
        ] as const) {
          memory.putChoice(
            waitingTask({
              id,
              thread: at(ago),
              message: { id: sentAgo(ago), text: 'x' },
              createdAt: NOW - TTL,
            }),
          );
        }
        memory.failNext('removeChoice', new RangeError('the state file cannot be written'));
        const on = world({ memory });
        assert.deepEqual(did(on), [dropped('c-2'), postedForGood(at(2_000), LINE.expired)]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => [line.message, line.fields]),
          [
            [
              'bridge: the end of a choice could not be written',
              { choice: 'c-1', how: 'expired', error: 'RangeError' },
            ],
          ],
        );
        // The record that could not be removed is ended by whoever looks at it next.
        assert.deepEqual(
          on.memory.listChoices().map((kept) => kept.id),
          ['c-1'],
        );
      },
    );

    it(
      'is created also when the timer of one record cannot be set: the others get theirs, and the log says so',
      QUICK,
      async () => {
        const at = (ago: number): ThreadRef => ({ channel: DM, threadTs: sentAgo(ago) });
        const record = (id: string, ago: number): ChoiceRecord =>
          waitingTask({ id, thread: at(ago), message: { id: sentAgo(ago), text: 'x' }, createdAt: NOW });
        const manual = new ManualClock();
        let refusals = 1;
        const clock: Clock = {
          now: () => manual.now(),
          after: (ms, fn) => {
            if (refusals > 0) {
              refusals -= 1;
              throw new RangeError('no timer can be set');
            }
            return manual.after(ms, fn);
          },
          soon: (fn) => manual.soon(fn),
        };
        const on = world({
          clock: manual,
          deps: { clock },
          choices: [record('c-1', 1_000), record('c-2', 2_000)],
        });
        assert.deepEqual(did(on), []);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => [line.message, line.fields]),
          [
            [
              'bridge: a task that waits for its project could not be taken up',
              { choice: 'c-1', error: 'RangeError' },
            ],
          ],
        );
        assert.equal(manual.pending(), 1, 'the other record has its timer');
        // The record without a timer is ended by whoever looks at it after its time.
        manual.advance(TTL);
        await settle();
        assert.deepEqual(on.acts(), [dropped('c-2'), postedForGood(at(2_000), LINE.expired)]);
        assert.deepEqual(
          on.memory.listChoices().map((kept) => kept.id),
          ['c-1'],
        );
      },
    );

    it('is created also when the records cannot be read, and says so in the log', QUICK, async () => {
      const memory = new MemoryStore(new ManualClock());
      memory.failNext('listChoices', new RangeError('the state file cannot be read'));
      const on = world({ memory });
      assert.deepEqual(did(on), []);
      assert.deepEqual(
        on.logger.lines.map((line) => [line.level, line.fields]),
        [['error', { error: 'RangeError' }]],
      );
      assert.deepEqual(
        (await handled(on, dm('!version'))).map((entry) => entry.op),
        ['claim', 'setValue', 'post'],
      );
    });

    it(
      'stops its timers when it is closed, and leaves the records in the store for the next start',
      QUICK,
      async () => {
        const on = await waiting();
        assert.equal(on.clock.pending(), 1);
        on.bridge.close();
        assert.equal(on.clock.pending(), 0);
        const before = on.acts().length;
        on.clock.advance(TTL * 2);
        await settle();
        assert.deepEqual(on.acts().slice(before), []);
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        assert.deepEqual(on.memory.reopened().listChoices(), [placed()]);
      },
    );

    it(
      'does nothing when a timer fires after it was closed, should the clock not have taken the timer back',
      QUICK,
      async () => {
        const manual = new ManualClock();
        // A clock whose timers cannot be cancelled.
        const clock: Clock = {
          now: () => manual.now(),
          after: (ms, fn) => {
            manual.after(ms, fn);
            return () => {};
          },
          soon: (fn) => manual.soon(fn),
        };
        const on = world({ clock: manual, deps: { clock } });
        await handled(on, dm('fix the tests'));
        on.bridge.close();
        const before = on.journal.length;
        manual.advance(TTL * 2);
        await settle();
        assert.deepEqual(on.journal.slice(before), [], 'not even a look at the store');
        assert.deepEqual(on.memory.listChoices(), [placed()]);
      },
    );

    it(
      'takes what the outbox reports of a card after it was closed: the record learns the place of its card, and a card that was given up ends its choice',
      QUICK,
      async () => {
        // The card leaves while the runtime lets the outbox send what is left.
        const posted = world();
        posted.outbox.held = true;
        await handled(posted, dm('fix the tests'));
        posted.bridge.close();
        posted.outbox.arrive();
        await settle();
        assert.deepEqual(posted.memory.listChoices(), [placed()], 'the next start knows where the card is');

        // The chat service refuses the card in that time: the next start finds no task without a card.
        const refused = world();
        refused.outbox.held = true;
        refused.outbox.delivery = { ok: false, reason: 'rejected' };
        await handled(refused, dm('fix the tests'));
        refused.bridge.close();
        const before = refused.acts().length;
        refused.outbox.arrive();
        await settle();
        assert.deepEqual(refused.acts().slice(before), [
          dropped('choice-1'),
          postedForGood(DM_TOP, LINE.unshowable),
        ]);
        assert.deepEqual(refused.memory.reopened().listChoices(), []);
      },
    );

    it(
      'keeps no task once it is closed: the message is turned away, and no timer is set',
      QUICK,
      async () => {
        const on = await waiting();
        on.bridge.close();
        await assert.rejects(
          on.bridge.handle(dm('and the docs', { ref: { channel: DM, ts: sentAgo(900) } })),
        );
        assert.equal(on.clock.pending(), 0);
      },
    );
  });

  // --------------------------------------------------------------------------- where the line goes

  describe('and the place of its card', () => {
    it(
      'is learned when the outbox reports the post, and written into the record that is still there',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        assert.deepEqual(on.memory.listChoices(), [waitingTask()]);
        const before = on.acts().length;
        on.outbox.arrive();
        await settle();
        assert.deepEqual(on.acts().slice(before), [kept(placed())]);
        assert.deepEqual(on.memory.listChoices(), [placed()]);
      },
    );

    it(
      'takes the line of an end: the clicked message for a click, the place in the record otherwise, the thread when neither is known',
      QUICK,
      async () => {
        // A click names the message it was on, also while the record does not know its card.
        const clicked = world();
        clicked.outbox.held = true;
        await handled(clicked, dm('fix the tests'));
        const elsewhere: MessageRef = { channel: DM, ts: sentAgo(700) };
        assert.deepEqual((await next(clicked, choose('cancel', { on: elsewhere }))).slice(1), [
          dropped('choice-1'),
          replacedForGood(elsewhere, LINE.cancelled, DM_TOP),
        ]);

        // A stop in the thread names no message: the line goes where the record says the card is.
        const known = await waiting();
        const stop = dm('!stop', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS });
        assert.deepEqual((await next(known, stop)).slice(1), [
          dropped('choice-1'),
          replacedForGood(CARD, LINE.cancelled, DM_TOP),
        ]);

        // Without either, the line is a message of its own in the thread.
        const unknown = world();
        unknown.outbox.held = true;
        await handled(unknown, dm('fix the tests'));
        assert.deepEqual((await next(unknown, stop)).slice(1), [
          dropped('choice-1'),
          postedForGood(DM_TOP, LINE.cancelled),
        ]);
      },
    );

    it(
      'takes the line of every end a click leads to where the click was, whatever the record knows of its card',
      QUICK,
      async () => {
        const elsewhere: MessageRef = { channel: DM, ts: sentAgo(700) };
        type Ending = { name: string; meanwhile?: (on: World) => void; place: number; line: Card };
        const endings: Ending[] = [
          { name: 'a project was chosen', place: 1, line: LINE.chosen('bookmarks') },
          {
            name: 'the time was over',
            meanwhile: (on) => on.clock.sleep(TTL, 'hold'),
            place: 1,
            line: LINE.expired,
          },
          {
            name: 'the agent cannot be run',
            meanwhile: (on) => {
              on.deps.agents = ['codex'];
            },
            place: 0,
            line: LINE.unavailable,
          },
        ];
        for (const { name, meanwhile, place, line } of endings) {
          // The record does not know where its card is: the click is all that says so.
          const on = world();
          on.outbox.held = true;
          await handled(on, dm('fix the tests'));
          meanwhile?.(on);
          const acts = await next(on, choose(place, { on: elsewhere }));
          assert.deepEqual(acts.at(-1), replacedForGood(elsewhere, line, DM_TOP), name);
          assert.deepEqual(on.memory.listChoices(), [], name);
        }
      },
    );

    it(
      'keeps the choice open when the place of its card cannot be written, and says so in the log: the line of its end goes into the thread',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        on.memory.failNext('putChoice', new RangeError('the state file cannot be written'));
        on.outbox.arrive();
        await settle();
        assert.deepEqual(on.memory.listChoices(), [waitingTask()], 'the record is as it was');
        assert.deepEqual(on.logger.lines.at(-1), {
          level: 'error',
          message: 'bridge: the card of a waiting task could not be followed',
          fields: { choice: 'choice-1', error: 'RangeError' },
        });
        const stop = dm('!stop', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS });
        assert.deepEqual((await next(on, stop)).slice(1), [
          dropped('choice-1'),
          postedForGood(DM_TOP, LINE.cancelled),
        ]);
      },
    );

    it(
      'replaces a card that arrives after its record is gone by the line that says the choice is over',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        await handled(on, dm('fix the tests'));
        await next(on, dm('', { subtype: 'message_deleted' }));
        const before = on.acts().length;
        on.outbox.arrive();
        await settle();
        assert.deepEqual(on.acts().slice(before), [replaced(CARD, LINE.over, { channel: DM, threadTs: TS })]);
        assert.deepEqual(on.memory.listChoices(), [], 'no record comes back');
        on.outbox.assertClean();
      },
    );

    it(
      'leaves a card as the line of its end left it, when a click was faster than the report of its post',
      QUICK,
      async () => {
        for (const place of [0, 'cancel'] as const) {
          const on = world();
          on.outbox.held = true;
          await handled(on, dm('fix the tests'));
          await next(on, choose(place));
          const before = on.acts().length;
          on.outbox.arrive();
          await settle();
          assert.deepEqual(on.acts().slice(before), [], String(place));
          assert.deepEqual(on.memory.listChoices(), []);
        }
      },
    );

    /** Why the outbox gave a post up for good: every reason but a stop, which leaves the post in the store. */
    const GIVEN_UP = ['rejected', 'gone', 'attachment'] as const;
    const warnings = (on: World): unknown[] =>
      on.logger.lines.filter((line) => line.level === 'warn').map((line) => [line.message, line.fields]);

    for (const reason of GIVEN_UP) {
      it(
        `ends the choice when the outbox gives the card up (${reason}): the thread is told that the card could not be posted, in one write with the removal of the record`,
        QUICK,
        async () => {
          const on = world();
          on.outbox.delivery = { ok: false, reason };
          const acts = await handled(on, dm('fix the tests'));
          assert.deepEqual(acts, [
            ...takenDm(),
            kept(waitingTask()),
            postedForGood(DM_TOP, askingCard()),
            receipt(DM_MESSAGE),
            // The owner has nothing to choose on: the choice is over, and the thread says why.
            dropped('choice-1'),
            postedForGood(DM_TOP, LINE.unshowable),
          ]);
          assert.deepEqual(on.memory.listChoices(), []);
          assert.deepEqual(writesOf(on).at(-1), ['removeChoice', 'putPendingPost']);
          assert.deepEqual(warnings(on), [
            ['bridge: the card of a waiting task could not be posted', { choice: 'choice-1', reason }],
          ]);
          assert.equal(on.clock.pending(), 0, 'no timer is left');
          // A reply finds no task that waits, and nothing more is said when the time would have been over.
          on.outbox.delivery = undefined;
          const reply = dm('is anybody there', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS });
          assert.deepEqual(await next(on, reply), [
            claimed(messageKey(reply.ref)),
            saidCard(DM_TOP, notices.noSession()),
          ]);
          const before = on.acts().length;
          on.clock.advance(TTL);
          await settle();
          assert.deepEqual(on.acts().slice(before), []);
        },
      );
    }

    it(
      'keeps the record of a card the outbox was stopped with: the card is in the store for the next run, and the choice ends when its time is over',
      QUICK,
      async () => {
        const on = world();
        on.outbox.delivery = { ok: false, reason: 'stopped' };
        const acts = await handled(on, dm('fix the tests'));
        assert.deepEqual(acts, [
          ...takenDm(),
          kept(waitingTask()),
          postedForGood(DM_TOP, askingCard()),
          receipt(DM_MESSAGE),
        ]);
        assert.deepEqual(on.memory.listChoices(), [waitingTask()]);
        assert.deepEqual(warnings(on), []);
        on.outbox.delivery = undefined;
        const before = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), [dropped('choice-1'), postedForGood(DM_TOP, LINE.expired)]);
      },
    );

    it(
      'says that the card could not be posted, not that nobody chose, when the card is given up after the time of its choice',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        on.outbox.delivery = { ok: false, reason: 'rejected' };
        await handled(on, dm('fix the tests'));
        // The machine was away for longer than the choice is open, and no timer has fired.
        on.clock.sleep(TTL * 2, 'hold');
        const before = on.acts().length;
        on.outbox.arrive();
        await settle();
        assert.deepEqual(on.acts().slice(before), [
          dropped('choice-1'),
          postedForGood(DM_TOP, LINE.unshowable),
        ]);
      },
    );

    it('says nothing more for a card that is given up after its choice ended', QUICK, async () => {
      const on = world();
      on.outbox.held = true;
      on.outbox.delivery = { ok: false, reason: 'rejected' };
      await handled(on, dm('fix the tests'));
      const stop = dm('!stop', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS });
      assert.deepEqual((await next(on, stop)).slice(1), [
        dropped('choice-1'),
        postedForGood(DM_TOP, LINE.cancelled),
      ]);
      const before = on.acts().length;
      on.outbox.arrive();
      await settle();
      assert.deepEqual(on.acts().slice(before), []);
      assert.deepEqual(warnings(on), [
        [
          'bridge: the card of a waiting task could not be posted',
          { choice: 'choice-1', reason: 'rejected' },
        ],
      ]);
    });

    it(
      'removes without a word the record of a card that is given up while its thread holds a session',
      QUICK,
      async () => {
        const on = world();
        on.outbox.held = true;
        on.outbox.delivery = { ok: false, reason: 'rejected' };
        await handled(on, dm('fix the tests'));
        // A card of an earlier attempt was clicked: the task began, and its record could not be removed.
        on.memory.failNext('removeChoice', new RangeError('the state file cannot be written'));
        await on.bridge.handle(choose(0));
        assert.deepEqual(on.memory.listChoices(), [waitingTask()], 'the record is still there');
        const before = on.acts().length;
        on.outbox.arrive();
        await settle();
        assert.deepEqual(on.acts().slice(before), [dropped('choice-1')]);
        assert.deepEqual(on.memory.listChoices(), []);
      },
    );

    it(
      'is not learned from a post that is reported without one: the record keeps none, and nothing is wrong',
      QUICK,
      async () => {
        const on = world();
        on.outbox.delivery = { ok: true };
        const acts = await handled(on, dm('fix the tests'));
        assert.deepEqual(acts, [
          ...takenDm(),
          kept(waitingTask()),
          postedForGood(DM_TOP, askingCard()),
          receipt(DM_MESSAGE),
        ]);
        assert.deepEqual(on.memory.listChoices(), [waitingTask()]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level !== 'info'),
          [],
        );
        // The line of its end goes into the thread, and a click still says where it is.
        const cancelled = await next(on, choose('cancel'));
        assert.deepEqual(cancelled.slice(1), [
          dropped('choice-1'),
          replacedForGood(postedAt(DM, 1), LINE.cancelled, DM_TOP),
        ]);
      },
    );
  });

  // --------------------------------------------------------------------------- the end that cannot be written

  describe('whose end cannot be written', () => {
    const endings: { name: string; end: (on: World) => Promise<void> }[] = [
      { name: 'a cancel', end: (on) => on.bridge.handle(choose('cancel')) },
      {
        name: 'a stop in the thread',
        end: (on) => on.bridge.handle(dm('!stop', { ref: { channel: DM, ts: sentAgo(900) }, threadTs: TS })),
      },
      { name: 'a deletion', end: (on) => on.bridge.handle(dm('', { subtype: 'message_deleted' })) },
      {
        name: 'the time running out',
        end: async (on) => {
          on.clock.advance(TTL);
        },
      },
    ];

    for (const { name, end } of endings) {
      it(
        `says nothing and changes nothing when the record cannot be removed for ${name}`,
        QUICK,
        async () => {
          const on = await waiting();
          on.memory.failNext('removeChoice', new RangeError('the state file cannot be written'));
          const before = on.acts().length;
          await end(on);
          await settle();
          assert.deepEqual(
            on
              .acts()
              .slice(before)
              .filter((entry) => entry.op !== 'claim'),
            [],
          );
          assert.deepEqual(on.memory.listChoices(), [placed()], 'the choice is as open as it was');
          assert.deepEqual(on.memory.listPendingPosts().length, 1, 'no line is kept');
          assert.deepEqual(
            on.logger.lines.filter((line) => line.level === 'error').map((line) => line.message),
            ['bridge: the end of a choice could not be written'],
          );
        },
      );

      it(`removes the record once more when the write fails behind the line of ${name}`, QUICK, async () => {
        const on = await waiting();
        const written = on.memory.writes.length;
        on.memory.failNext('batch', new RangeError('the state file cannot be written'));
        const before = on.acts().length;
        await end(on);
        await settle();
        const acts = on
          .acts()
          .slice(before)
          .filter((entry) => entry.op !== 'claim');
        // The outbox has the line and sends it; the record goes in a write of its own.
        assert.deepEqual(
          acts.map((entry) => entry.op),
          ['removeChoice', 'update', 'removeChoice'],
        );
        assert.deepEqual(on.memory.listChoices(), []);
        assert.deepEqual(writesOf(on).slice(written).at(-1), ['removeChoice']);
        assert.equal(on.clock.pending(), 0);
      });
    }
  });

  // --------------------------------------------------------------------------- ports that break their word

  describe('on a machine whose ports break their word', () => {
    it('is kept and asked for although the log cannot be written', QUICK, async () => {
      const on = world();
      on.logger.broken = true;
      const acts = await handled(on, dm('fix the tests'));
      assert.deepEqual(acts, [...takenDm(), ...keptWaiting(waitingTask(), askingCard())]);
      assert.deepEqual(
        (await next(on, choose(1))).map((entry) => entry.op),
        ['claim', 'begin', 'removeChoice', 'update'],
      );
    });

    it(
      'outlives an outbox whose promise rejects: the task is kept, and its card has no place',
      QUICK,
      async () => {
        const on = world();
        on.outbox.broken = new Error('no connection');
        await on.bridge.handle(dm('fix the tests'));
        await settle();
        assert.deepEqual(on.memory.listChoices(), [waitingTask()]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level === 'error').map((line) => [line.message, line.fields]),
          [
            [
              'bridge: the card of a waiting task could not be followed',
              { choice: 'choice-1', error: 'Error' },
            ],
          ],
        );
        await on.bridge.handle(choose('cancel'));
        await settle();
        assert.deepEqual(on.memory.listChoices(), [], 'the choice ends all the same');
      },
    );

    it(
      'takes no event that concerns a waiting task when the store cannot be read, and says so in the log',
      QUICK,
      async () => {
        const on = await waiting();
        on.memory.failNext('getChoice', new RangeError('the state file cannot be read'));
        const before = on.acts().length;
        await on.bridge.handle(choose(0));
        await settle();
        assert.deepEqual(on.acts().slice(before), [claimed(clickKey(choose(0)))]);
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        assert.deepEqual(on.logger.lines.at(-1), {
          level: 'error',
          message: 'bridge: an event could not be handled',
          fields: { error: 'RangeError' },
        });
      },
    );

    it(
      'outlives a store that cannot be read when the timer of a task fires: the log says so, and whoever looks next ends the choice',
      QUICK,
      async () => {
        const on = await waiting();
        on.memory.failNext('getChoice', new RangeError('the state file cannot be read'));
        const before = on.acts().length;
        on.clock.advance(TTL);
        await settle();
        assert.deepEqual(on.acts().slice(before), []);
        assert.deepEqual(on.memory.listChoices(), [placed()]);
        assert.deepEqual(on.logger.lines.at(-1), {
          level: 'error',
          message: 'bridge: the timer of a waiting task failed',
          fields: { choice: 'choice-1', error: 'RangeError' },
        });
        assert.equal(on.clock.pending(), 0);
        const acts = await next(on, choose(1));
        assert.deepEqual(acts.slice(1), [dropped('choice-1'), replacedForGood(CARD, LINE.expired, DM_TOP)]);
      },
    );
  });
});

// ----------------------------------------------------------------------------- a thread whose project is gone

describe('bridge: a thread whose project is gone', () => {
  /** The alias a task was started under, which the configuration of this run does not hold. */
  const GONE = 'website';
  /**
   * The session of the direct-message thread: at rest, as every session is after a start, and
   * started in a project that is no longer among the projects of the machine.
   */
  const stranded = (over: Partial<SessionRecord> = {}): SessionRecord =>
    session('s-dm', DM_THREAD, { phase: 'dormant', project: GONE, cwd: '/w/website', ...over });
  /** That session, and a running one in a channel thread whose project is still there. */
  const seed = (over: Partial<SessionRecord> = {}): Seed => ({
    sessions: [stranded(over), session('s-ch', CHANNEL_THREAD, { phase: 'running' })],
  });
  /** The session is handed the word that its project is gone: what it says of that is its own (`session.ts`). */
  const TOLD = delivered('s-dm', PROJECT_GONE);
  const reply = (text: string, over: Partial<InboundMessage> = {}): InboundMessage =>
    dm(text, { threadTs: ROOT_TS, ...over });
  /** What a session button hands to a session whose project is there, by its action id. */
  const SESSION_BUTTONS: readonly (readonly [actionId: string, input: OwnerInput])[] = [
    [ACTIONS.stop, STOP],
    [ACTIONS.setAuto, { type: 'set_mode', mode: 'auto', announce: false }],
    [ACTIONS.setAsk, { type: 'set_mode', mode: 'ask', announce: false }],
    [ACTIONS.resume, { type: 'resume' }],
    [ACTIONS.startFresh, { type: 'fresh' }],
  ];
  /** What each of the commands that concern a session hands to one whose project is there. */
  const SESSION_COMMANDS: readonly (readonly [text: string, input: OwnerInput | undefined])[] = [
    ['!stop', STOP],
    ['!중지', STOP],
    ['!stop now', STOP],
    ['!mode auto', { type: 'set_mode', mode: 'auto', announce: true }],
    ['!자동', { type: 'set_mode', mode: 'auto', announce: true }],
    ['!mode ask', { type: 'set_mode', mode: 'ask', announce: true }],
    // The bridge answers this one itself, from the record.
    ['!mode', undefined],
    ['!new', { type: 'fresh' }],
  ];

  describe('is told so by its session, which is handed that word, once, in place of what the owner did', () => {
    for (const text of ['one more thing', 'codex: [bookmarks] one more thing', `${ME} one more thing`]) {
      it(`for a reply: ${JSON.stringify(text)}`, QUICK, async () => {
        const on = world(seed());
        assert.deepEqual(await handled(on, reply(text)), [...takenDm(), TOLD]);
      });
    }

    for (const [text] of SESSION_COMMANDS) {
      it(`for the command ${text}`, QUICK, async () => {
        const on = world(seed());
        assert.deepEqual(await handled(on, reply(text)), [...takenDm(), TOLD]);
      });
    }

    for (const [actionId] of SESSION_BUTTONS) {
      it(
        `for a click on the button ${actionId}, on a reply of the thread and on its first message`,
        QUICK,
        async () => {
          const places: Partial<InboundAction>[] = [
            {},
            { on: { channel: DM, ts: ROOT_TS }, threadTs: undefined },
          ];
          for (const place of places) {
            const on = world(seed());
            const action = click({ actionId, value: 's-dm', ...place });
            assert.deepEqual(await handled(on, action), [claimed(clickKey(action)), TOLD]);
          }
        },
      );
    }

    it(
      'gives the reply no receipt, keeps nothing of it and says nothing about its files',
      QUICK,
      async () => {
        const on = world(seed());
        const event = reply('see the screenshot', { subtype: 'file_share', hasFiles: true });
        assert.deepEqual(await handled(on, event), [...takenDm(), TOLD]);
        // The claim of the message and the conversation of the owner are all the bridge wrote.
        assert.deepEqual(writesOf(on), [['claim'], ['setValue']]);
        assert.deepEqual(on.sessions.get('s-dm'), stranded(), 'the record is as it was');
      },
    );

    it('leaves the conversation of the session as it is: `!new` drops nothing', QUICK, async () => {
      const on = world(seed({ agentSessionId: 'agent-session-1' }));
      await handled(on, reply('!new'));
      assert.equal(on.sessions.get('s-dm')?.agentSessionId, 'agent-session-1');
    });

    it(
      'hands over the same word where messages wait in the session: they are the session to drop and to count, and nothing of them is taken back or stopped by the bridge',
      QUICK,
      async () => {
        const waits: OwnerMessage[] = [
          { id: sentAgo(40_000), text: 'fix the tests', directives: chose('claude', GONE, 'ask') },
          { id: sentAgo(30_000), text: 'and the docs' },
        ];
        const events: Inbound[] = [
          reply('one more thing'),
          reply('!stop'),
          reply('!new'),
          click({ actionId: ACTIONS.resume, value: 's-dm' }),
          click({ actionId: ACTIONS.stop, value: 's-dm' }),
        ];
        for (const event of events) {
          const on = world(seed({ waiting: waits }));
          const acts = await handled(on, event);
          assert.deepEqual(
            acts.filter((entry) => entry.op !== 'claim' && entry.op !== 'setValue'),
            [TOLD],
          );
          // The runner of the test does what a session does with the word: nothing waits any more.
          assert.deepEqual(on.sessions.get('s-dm')?.waiting, []);
        }
      },
    );

    it(
      'says nothing itself, also where the runner does not take the word: that is logged, and nothing else happens',
      QUICK,
      async () => {
        const on = world(seed());
        on.sessions.deaf.add('s-dm');
        const typed = reply('one more thing');
        const pressed = click({ actionId: ACTIONS.resume, value: 's-dm' });
        assert.deepEqual(await handled(on, typed, pressed), [
          ...takenDm(),
          delivered('s-dm', PROJECT_GONE, false),
          claimed(clickKey(pressed)),
          delivered('s-dm', PROJECT_GONE, false),
        ]);
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level !== 'info').map((line) => [line.message, line.fields]),
          [
            ['bridge: a session did not take an input', { session: 's-dm', input: 'project_gone' }],
            ['bridge: a session did not take an input', { session: 's-dm', input: 'project_gone' }],
          ],
        );
      },
    );

    it('answers each event once, however often it is delivered', QUICK, async () => {
      const on = world(seed());
      const typed = reply('one more thing');
      const pressed = click({ actionId: ACTIONS.resume, value: 's-dm' });
      assert.deepEqual(await handled(on, typed, typed, pressed, pressed, typed), [
        ...takenDm(),
        TOLD,
        seenBefore(messageKey(typed.ref)),
        claimed(clickKey(pressed)),
        TOLD,
        seenBefore(clickKey(pressed)),
        seenBefore(messageKey(typed.ref)),
      ]);
    });

    it('goes on telling so for whatever comes later in that thread, and starts nothing', QUICK, async () => {
      const on = world(seed());
      const events: Inbound[] = [
        reply('one more thing'),
        click({ actionId: ACTIONS.resume, value: 's-dm' }),
        reply('!new', { ref: { channel: DM, ts: sentAgo(900) } }),
        click({ actionId: ACTIONS.startFresh, value: 's-dm', actionTs: sentAgo(400) }),
        reply('and now', { ref: { channel: DM, ts: sentAgo(800) } }),
      ];
      const acts = await handled(on, ...events);
      assert.deepEqual(
        acts.filter((entry) => entry.op !== 'claim' && entry.op !== 'setValue'),
        events.map(() => TOLD),
      );
    });

    it('names the session and the event in the log, and nothing the owner typed', QUICK, async () => {
      const on = world(seed());
      await handled(on, reply('feed the zebra'), click({ actionId: ACTIONS.resume, value: 's-dm' }));
      assert.deepEqual(
        on.logger.lines.map((line) => [line.level, line.message, line.fields]),
        [
          [
            'info',
            'bridge: a reply came for a session whose project is gone',
            { channel: DM, ts: TS, session: 's-dm' },
          ],
          [
            'info',
            'bridge: a click came for a session whose project is gone',
            { channel: DM, ts: CARD_TS, action: ACTIONS.resume, session: 's-dm' },
          ],
        ],
      );
      assert.equal(on.logger.text().includes('zebra'), false);
    });

    it(
      'builds no card for it and posts nothing, whatever the alias of the record reads like',
      QUICK,
      async () => {
        for (const project of [GONE, 'a`b <!channel>', 'p'.repeat(200)]) {
          const on = world(seed({ project }));
          const acts = await handled(
            on,
            reply('one more thing'),
            click({ actionId: ACTIONS.resume, value: 's-dm' }),
          );
          assert.deepEqual(
            acts.filter((entry) => entry.op === 'post' || entry.op === 'update' || entry.op === 'react'),
            [],
            project,
          );
          // The alias goes nowhere: not into what the session is handed, and not into the log.
          assert.equal(
            JSON.stringify(acts.filter((entry) => entry.op === 'deliver')).includes(project),
            false,
          );
          assert.equal(on.logger.text().includes(project), false, project);
        }
      },
    );
  });

  describe('leaves everything else in that thread as in the thread of any session', () => {
    type Row = { name: string; event: Inbound; seed?: Seed; expect: Entry[] };
    const waitingMessage: OwnerMessage = { id: TS, text: 'one more thing' };
    const decided = approval('ap-done', 's-dm', {
      state: 'cancelled',
      summary: 'rm -rf build',
      resolvedAt: NOW - 1_000,
    });
    const rows: Row[] = [
      {
        name: '!help',
        event: reply('!help'),
        expect: [
          ...takenDm(),
          saidText(
            DM_THREAD,
            helpText({ machine: MACHINE, agents: ['claude', 'codex'], commands: AVAILABLE_COMMANDS }),
          ),
        ],
      },
      {
        name: '!status, which lists what runs and nothing of this thread',
        event: reply('!status'),
        expect: [
          ...takenDm(),
          saidText(
            DM_THREAD,
            statusText({
              machine: MACHINE,
              home: HOME,
              version: VERSION,
              maxRunningTurns: 2,
              sessions: [session('s-ch', CHANNEL_THREAD, { phase: 'running' })],
            }),
          ),
        ],
      },
      {
        name: '!version',
        event: reply('!version'),
        expect: [...takenDm(), saidText(DM_THREAD, versionText({ machine: MACHINE, version: VERSION }))],
      },
      {
        name: '!stop all, which stops what runs elsewhere',
        event: reply('!stop all'),
        expect: [...takenDm(), delivered('s-ch', STOP), saidCard(DM_THREAD, notices.stoppedAll(1))],
      },
      {
        name: '!mode with a word that is no mode',
        event: reply('!mode bogus'),
        expect: [...takenDm(), saidCard(DM_THREAD, notices.usage('!mode ask|auto'))],
      },
      {
        name: '!new with something behind it',
        event: reply('!new now'),
        expect: [...takenDm(), saidCard(DM_THREAD, notices.usage('!new'))],
      },
      {
        name: 'a command this version does not carry out',
        event: reply('!diff'),
        expect: [...takenDm(), saidCard(DM_THREAD, notices.commandUnavailable('diff'))],
      },
      {
        name: 'a word that is no command',
        event: reply('!frobnicate'),
        expect: [...takenDm(), saidCard(DM_THREAD, notices.unknownCommand('frobnicate', AVAILABLE_COMMANDS))],
      },
      {
        name: 'files without a text',
        event: reply('', { subtype: 'file_share', hasFiles: true }),
        expect: [...takenDm(), saidCard(DM_THREAD, notices.attachmentsUnsupported())],
      },
      {
        name: 'a deletion of a message that waits in the session, which is taken back',
        event: reply('', { subtype: 'message_deleted' }),
        seed: seed({ waiting: [waitingMessage] }),
        expect: [delivered('s-dm', { type: 'retract', messageId: TS })],
      },
      {
        name: 'a click on the card of an approval that was cancelled, which gets its line',
        event: click({ actionId: ACTIONS.approve, value: 'ap-done' }),
        seed: { ...seed(), approvals: [decided] },
        expect: [
          claimed(clickKey(click({ actionId: ACTIONS.approve, value: 'ap-done' }))),
          replaced({ channel: DM, ts: CARD_TS }, approvalResolved('cancelled', 'rm -rf build'), {
            channel: DM,
            threadTs: ROOT_TS,
          }),
        ],
      },
      {
        name: 'a click on a session button from outside the thread, which does not count',
        event: click({ actionId: ACTIONS.resume, value: 's-dm', threadTs: EMPTY_ROOT_TS }),
        expect: [
          claimed(clickKey(click({ actionId: ACTIONS.resume, value: 's-dm', threadTs: EMPTY_ROOT_TS }))),
        ],
      },
      {
        name: 'a reply that addresses someone else, which is not for this bot',
        event: reply(`${THEM} what do you think`),
        expect: [],
      },
    ];

    for (const { name, event, seed: given, expect } of rows) {
      it(name, QUICK, async () => {
        const on = world(given ?? seed());
        assert.deepEqual(await handled(on, event), expect);
      });
    }

    it('answers !projects as anywhere, with the projects the configuration holds now', QUICK, async () => {
      const on = world(seed());
      const [, , listed] = await handled(on, reply('!projects'));
      assert.ok(listed?.op === 'post' && listed.message.kind === 'markdown');
      assert.equal(listed.message.text.includes(GONE), false);
    });
  });

  describe('is a thread whose session is at rest and names a project the machine does not have', () => {
    const phases: readonly (readonly [phase: SessionPhase, atRest: boolean])[] = [
      ['dormant', true],
      ['failed', true],
      ['idle', false],
      ['queued', false],
      ['starting', false],
      ['running', false],
      ['waiting_approval', false],
    ];

    for (const [phase, atRest] of phases) {
      it(
        `a session that is ${phase} is ${atRest ? 'told so' : 'handed everything as ever, whatever the projects say'}`,
        QUICK,
        async () => {
          const typed = reply('one more thing');
          const message: OwnerInput = { type: 'message', message: { id: TS, text: 'one more thing' } };
          const replied = await handled(world(seed({ phase })), typed);
          assert.deepEqual(
            replied,
            atRest ? [...takenDm(), TOLD] : [...takenDm(), delivered('s-dm', message), receipt(typed.ref)],
          );
          for (const [text, input] of SESSION_COMMANDS) {
            const acts = await handled(world(seed({ phase })), reply(text));
            const answered =
              input === undefined ? saidCard(DM_THREAD, notices.modeIs('ask')) : delivered('s-dm', input);
            assert.deepEqual(acts, [...takenDm(), atRest ? TOLD : answered], text);
          }
          for (const [actionId, input] of SESSION_BUTTONS) {
            const action = click({ actionId, value: 's-dm' });
            const acts = await handled(world(seed({ phase })), action);
            assert.deepEqual(
              acts,
              [claimed(clickKey(action)), atRest ? TOLD : delivered('s-dm', input)],
              actionId,
            );
          }
        },
      );
    }

    const projects: readonly (readonly [
      name: string,
      over: Partial<SessionRecord>,
      aliases: readonly string[],
      gone: boolean,
    ])[] = [
      ['an alias the machine does not have', { project: GONE }, ALIASES, true],
      ['an alias that was the only other project', { project: 'bookmarks' }, ALONE, true],
      ['an alias that differs from one of the machine by its case', { project: 'Scratch' }, ALIASES, true],
      ['an alias named like a property of every list', { project: 'length' }, ALIASES, true],
      ['the default project', { project: 'scratch' }, ALIASES, false],
      ['another project of the machine', { project: 'bookmarks', cwd: '/w/bookmarks' }, ALIASES, false],
      [
        'the project that was gone, once the machine has it again',
        { project: GONE },
        [...ALIASES, GONE],
        false,
      ],
      ['no project, which runs in the default one', { project: undefined }, ALIASES, false],
      ['an alias that is no text', { project: untyped<string>(7) }, ALIASES, false],
      ['an empty alias', { project: '' }, ALIASES, false],
    ];

    for (const [name, over, aliases, gone] of projects) {
      it(
        `a session at rest that names ${name} is ${gone ? 'told so' : 'handed what the owner does'}`,
        QUICK,
        async () => {
          const typed = reply('one more thing');
          const message: OwnerInput = { type: 'message', message: { id: TS, text: 'one more thing' } };
          const replied = await handled(world({ ...seed(over), aliases }), typed);
          assert.deepEqual(
            replied,
            gone ? [...takenDm(), TOLD] : [...takenDm(), delivered('s-dm', message), receipt(typed.ref)],
          );
          const pressed = click({ actionId: ACTIONS.resume, value: 's-dm' });
          const clicked = await handled(world({ ...seed(over), aliases }), pressed);
          assert.deepEqual(clicked, [
            claimed(clickKey(pressed)),
            gone ? TOLD : delivered('s-dm', { type: 'resume' }),
          ]);
        },
      );
    }
  });
});

// ----------------------------------------------------------------------------- guarantees

describe('bridge: guarantees', () => {
  const NEW_TS = sentAgo(900);
  const fresh: MessageRef = { channel: DM, ts: NEW_TS };

  /** The thread in which a task of the lively machine waits for its project, and the message that started it. */
  const WAITING_THREAD: ThreadRef = { channel: DM, threadTs: EMPTY_ROOT_TS };
  const WAITING_MESSAGE: MessageRef = { channel: DM, ts: EMPTY_ROOT_TS };

  /** A machine on which every event of `sound()` leads to something. */
  const lively = (): Seed => ({
    sessions: [
      session('s-dm', DM_THREAD, {
        phase: 'waiting_approval',
        waiting: [{ id: TS, text: 'one more thing' }],
      }),
      session('s-ch', CHANNEL_THREAD, { phase: 'running' }),
      // At rest, and started in a project the machine no longer has.
      strandedSession(),
    ],
    approvals: [approval('ap-open', 's-dm')],
    choices: [
      waitingTask({
        id: 'c-open',
        thread: WAITING_THREAD,
        message: { id: EMPTY_ROOT_TS, text: 'fix the tests' },
        card: { channel: DM, ts: CARD_TS },
        createdAt: NOW - 15_000,
      }),
    ],
  });

  /** A click on a button of the card of the task that waits on the lively machine. */
  const onCard = (place: number | 'cancel', over: Partial<InboundAction> = {}): InboundAction =>
    choose(place, { value: 'c-open', on: { channel: DM, ts: CARD_TS }, threadTs: EMPTY_ROOT_TS, ...over });

  /** Events of the owner that the bridge acts on, one for every way through it. */
  function sound(): { name: string; event: Inbound }[] {
    return [
      { name: 'a new task that names its project', event: dm('[scratch] fix the tests', { ref: fresh }) },
      { name: 'a new task that names no project', event: dm('fix the tests', { ref: fresh }) },
      { name: 'a new task in a channel', event: inChannel(`${ME} [bookmarks] run the build`) },
      {
        name: 'a new task with files',
        event: dm('look at this', { ref: fresh, subtype: 'file_share', hasFiles: true }),
      },
      { name: 'a reply to a session', event: dm('and the docs', { ref: fresh, threadTs: ROOT_TS }) },
      {
        name: 'a command for the session of its thread',
        event: dm('!stop', { ref: fresh, threadTs: ROOT_TS }),
      },
      { name: 'a command for every session', event: dm('!stop all', { ref: fresh }) },
      { name: 'a command that is answered', event: dm('!help', { ref: fresh }) },
      {
        name: 'a message that is told why it starts nothing',
        event: dm('[bookmark] fix the tests', { ref: fresh }),
      },
      {
        name: 'a message that came late',
        event: dm('fix the tests', { ref: { channel: DM, ts: sentAgo(LATE_MS * 2) } }),
      },
      { name: 'a click on an open approval', event: click({ actionId: ACTIONS.approve, value: 'ap-open' }) },
      { name: 'a click on a session button', event: click() },
      {
        name: 'a click for a session nobody knows',
        event: click({ actionId: ACTIONS.resume, value: 's-unknown' }),
      },
      {
        name: 'a click for an approval nobody knows',
        event: click({ actionId: ACTIONS.deny, value: 'ap-unknown' }),
      },
      { name: 'a click on a button nobody knows', event: click({ actionId: 'session.unknown' }) },
      { name: 'a click on a project button of a task that waits', event: onCard(1) },
      { name: 'a click on the cancel button of a task that waits', event: onCard('cancel') },
      { name: 'a click for a waiting task nobody knows', event: onCard(0, { value: 'c-unknown' }) },
      {
        name: 'a reply to a task that waits for its project',
        event: dm('and the docs', { ref: fresh, threadTs: EMPTY_ROOT_TS }),
      },
      {
        name: 'a stop in the thread of a task that waits for its project',
        event: dm('!stop', { ref: fresh, threadTs: EMPTY_ROOT_TS }),
      },
      {
        name: 'an edit of a waiting message',
        event: dm('something else', { threadTs: ROOT_TS, subtype: 'message_changed' }),
      },
      {
        name: 'a deletion of a waiting message',
        event: dm('', { threadTs: ROOT_TS, subtype: 'message_deleted' }),
      },
      {
        name: 'an edit of the message of a task that waits for its project',
        event: dm('fix the docs', { ref: WAITING_MESSAGE, subtype: 'message_changed' }),
      },
      {
        name: 'a deletion of the message of a task that waits for its project',
        event: dm('', { ref: WAITING_MESSAGE, subtype: 'message_deleted' }),
      },
      {
        name: 'a reply to a session whose project is gone',
        event: dm('and the docs', { ref: fresh, threadTs: STRANDED_THREAD.threadTs }),
      },
      {
        name: 'a command for a session whose project is gone',
        event: dm('!new', { ref: fresh, threadTs: STRANDED_THREAD.threadTs }),
      },
      {
        name: 'a click on a session button of a session whose project is gone',
        event: click({
          actionId: ACTIONS.resume,
          value: STRANDED,
          threadTs: STRANDED_THREAD.threadTs,
        }),
      },
    ];
  }

  const isChange = (event: Inbound): boolean =>
    event.kind === 'message' && (event.subtype === 'message_changed' || event.subtype === 'message_deleted');

  /** The key an event is claimed under; undefined for an edit or a deletion, which is not claimed. */
  function keyOf(event: Inbound): string | undefined {
    if (event.kind === 'action') return clickKey(event);
    return isChange(event) ? undefined : messageKey(event.ref);
  }

  // --------------------------------------------------------------------------- at most once

  for (const { name, event } of sound()) {
    it(`${name} leads to one action, however often it is delivered`, QUICK, async () => {
      const once = await handled(world(lively()), event);
      assert.ok(once.length > 0, 'the event leads to something');
      const key = keyOf(event);
      const again = key === undefined ? [] : [seenBefore(key), seenBefore(key)];
      assert.deepEqual(await handled(world(lively()), event, event, event), [...once, ...again]);
    });
  }

  // --------------------------------------------------------------------------- resolving and rejecting

  for (const { name, event } of sound().filter(({ event }) => keyOf(event) !== undefined)) {
    it(
      `rejects ${name} whose claim cannot be written, having done nothing, and takes it when it comes again`,
      QUICK,
      async () => {
        const on = world(lively());
        const failure = new RangeError('the state file cannot be written');
        on.memory.failNext('claim', failure);
        await assert.rejects(on.bridge.handle(event), (error) => error === failure);
        assert.deepEqual(on.acts(), []);
        assert.deepEqual(on.memory.writes, []);
        // The log names what was thrown, by the name of its kind, and does not repeat its words.
        assert.deepEqual(
          on.logger.lines.filter((line) => line.level !== 'info').map((line) => [line.level, line.fields]),
          [['error', { error: 'RangeError' }]],
        );
        assert.deepEqual(await handled(on, event), await handled(world(lively()), event));
      },
    );
  }

  it(
    'resolves for an event that is merely not acted on, and for one whose session could not be begun',
    QUICK,
    async () => {
      const on = world(lively());
      on.sessions.refusal = new Error('the runner is shutting down');
      const events: Inbound[] = [
        dm('fix the tests', { userId: STRANGER }),
        inChannel('fix the tests'),
        dm('fix the tests', { ref: { channel: DM, ts: sentAgo(LATE_MS * 3) } }),
        dm('!help', { ref: fresh }),
        dm('!help', { ref: fresh }),
        dm('fix the tests', { ref: { channel: DM, ts: sentAgo(800) } }),
        click({ appId: OTHER_APP }),
        click({ on: { channel: CHANNEL, ts: CARD_TS } }),
      ];
      for (const event of events) assert.equal(await on.bridge.handle(event), undefined);
    },
  );

  it('rejects every event once it is closed, and stores, posts and hands on nothing', QUICK, async () => {
    const on = world(lively());
    on.bridge.close();
    on.bridge.close();
    const events = [
      ...sound().map(({ event }) => event),
      dm('fix the tests', { userId: STRANGER }),
      untyped<Inbound>(null),
    ];
    for (const event of events) {
      await assert.rejects(on.bridge.handle(event), /closed/);
    }
    assert.deepEqual(on.journal, []);
    assert.deepEqual(on.memory.writes, []);
    assert.deepEqual(on.logger.lines, []);
  });

  it('takes events until it is closed', QUICK, async () => {
    const on = world(lively());
    const before = await handled(on, dm('!help', { ref: fresh }));
    assert.equal(before.length, 3);
    on.bridge.close();
    await assert.rejects(on.bridge.handle(dm('!help', { ref: { channel: DM, ts: sentAgo(800) } })));
    assert.deepEqual(on.acts(), before);
  });

  // --------------------------------------------------------------------------- the order of the steps

  it(
    'claims a message in a write of its own, then begins the session, then gives the receipt',
    QUICK,
    async () => {
      const on = world();
      await handled(on, inChannel(`${ME} [bookmarks] run the build`));
      assert.deepEqual(
        on.acts().map((entry) => entry.op),
        ['claim', 'begin', 'react'],
      );
      assert.deepEqual(
        on.memory.writes.map((write) => write.changes.map((change) => change.op)),
        [['claim']],
      );
    },
  );

  it('asks who owns a thread before it claims, and never opens a batch of its own', QUICK, async () => {
    const on = world(lively());
    await handled(on, dm('and the docs', { ref: fresh, threadTs: ROOT_TS }));
    const steps = on.journal.map((entry) =>
      entry.op === 'read' || entry.op === 'other' ? entry.what : entry.op,
    );
    assert.equal(steps[0], 'sessions.find');
    assert.equal(steps[1], 'claim');
    assert.equal(steps.at(-2), 'deliver');
    assert.equal(steps.at(-1), 'react');
    assert.equal(steps.includes('store.batch'), false);
  });

  it(
    'has done everything an event leads to when handle returns, so that two events cannot interleave',
    QUICK,
    async () => {
      const on = world(lively());
      const first = on.bridge.handle(dm('[scratch] fix the tests', { ref: fresh }));
      const afterFirst = on.acts().map((entry) => entry.op);
      const second = on.bridge.handle(
        dm('!stop', { ref: { channel: DM, ts: sentAgo(800) }, threadTs: ROOT_TS }),
      );
      const afterSecond = on.acts().map((entry) => entry.op);
      assert.deepEqual(afterFirst, ['claim', 'setValue', 'begin', 'react']);
      assert.deepEqual(afterSecond, [...afterFirst, 'claim', 'deliver']);
      await Promise.all([first, second]);
      await settle();
      assert.deepEqual(
        on.acts().map((entry) => entry.op),
        afterSecond,
        'nothing was left for later',
      );
    },
  );

  it(
    'has kept a task that waits for its project, asked and given the receipt when handle returns; only the place of the card comes later',
    QUICK,
    async () => {
      const on = world(lively());
      const first = on.bridge.handle(dm('fix the tests', { ref: fresh }));
      const afterFirst = on.acts().map((entry) => entry.op);
      const second = on.bridge.handle(onCard('cancel'));
      const afterSecond = on.acts().map((entry) => entry.op);
      assert.deepEqual(afterFirst, ['claim', 'setValue', 'putChoice', 'post', 'react']);
      assert.deepEqual(afterSecond, [...afterFirst, 'claim', 'removeChoice', 'update']);
      await Promise.all([first, second]);
      await settle();
      assert.deepEqual(
        on.acts().map((entry) => entry.op),
        [...afterSecond, 'putChoice'],
        'the outbox has said where the card is',
      );
    },
  );

  it(
    'reads who the owner is and who it is itself when an event arrives, not when it is created',
    QUICK,
    async () => {
      const owner = { teamId: TEAM, ownerUserId: OWNER, appId: '' };
      const on = world({ aliases: ALONE, deps: { owner, selfUserId: '' } });
      const event = dm('fix the tests');
      // Before the chat adapter is connected, the bridge knows neither its app nor its bot.
      await handled(on, event);
      assert.deepEqual(on.journal, []);
      owner.appId = APP;
      assert.deepEqual(await handled(on, event), [], 'a bot that does not know its user handles nothing');
      assert.deepEqual(on.memory.writes, [], 'and claims nothing, so the message can come again');
      on.deps.selfUserId = SELF;
      assert.deepEqual(
        (await handled(on, event)).map((entry) => entry.op),
        ['claim', 'setValue', 'begin', 'react'],
      );
    },
  );

  // --------------------------------------------------------------------------- unauthorized events

  const refused: { reason: DenyReason; name: string; event: Inbound; owner?: BridgeDeps['owner'] }[] = [
    {
      reason: 'unconfigured',
      name: 'a message of the owner before the app is known',
      event: dm('fix the tests'),
      owner: { teamId: TEAM, ownerUserId: OWNER, appId: '' },
    },
    {
      reason: 'unconfigured',
      name: 'a click before the workspace is known',
      event: click(),
      owner: { teamId: '', ownerUserId: OWNER, appId: APP },
    },
    {
      reason: 'bot',
      name: 'a post of the bridge itself',
      event: dm('working', { userId: SELF, botId: SELF_BOT_ID }),
    },
    {
      reason: 'bot',
      name: 'an edit of the bridge’s own activity message',
      event: dm('working', {
        userId: SELF,
        botId: SELF_BOT_ID,
        subtype: 'message_changed',
        threadTs: ROOT_TS,
      }),
    },
    { reason: 'subtype', name: 'a join notice', event: dm('joined', { subtype: 'channel_join' }) },
    {
      reason: 'subtype',
      name: 'an edit by someone else',
      event: dm('something else', { subtype: 'message_changed', userId: STRANGER, threadTs: ROOT_TS }),
    },
    {
      reason: 'subtype',
      name: 'an event of an unknown kind',
      event: untyped({ ...dm('fix the tests'), kind: 'reaction' }),
    },
    {
      reason: 'no_user',
      name: 'a message without a user',
      event: dm('fix the tests', { userId: undefined }),
    },
    { reason: 'no_user', name: 'a click without a user', event: click({ userId: undefined }) },
    {
      reason: 'wrong_team',
      name: 'a message from another workspace',
      event: dm('fix the tests', { teamId: OTHER_TEAM }),
    },
    { reason: 'wrong_team', name: 'a click from another workspace', event: click({ teamId: OTHER_TEAM }) },
    {
      reason: 'not_owner',
      name: 'a message of another user',
      event: dm('fix the tests', { userId: STRANGER }),
    },
    { reason: 'not_owner', name: 'a click of another user', event: click({ userId: STRANGER }) },
    { reason: 'wrong_app', name: 'a click delivered to another app', event: click({ appId: OTHER_APP }) },
    {
      reason: 'unreadable',
      name: 'a message of the owner whose user cannot be read',
      event: withUnreadable(dm('fix the tests'), 'userId'),
    },
    {
      reason: 'unreadable',
      name: 'a reply to a session whose workspace cannot be read',
      event: withUnreadable(dm('one more thing', { threadTs: ROOT_TS }), 'teamId'),
    },
    {
      reason: 'unreadable',
      name: 'a click whose app cannot be read',
      event: withUnreadable(click(), 'appId'),
    },
  ];

  for (const { reason, name, event, owner } of refused) {
    it(`stores, posts and hands on nothing for ${name} (${reason})`, QUICK, async () => {
      const on = world({ ...lively(), ...(owner !== undefined && { deps: { owner } }) });
      assert.deepEqual(authorize(event, on.deps.owner), { ok: false, reason });
      await on.bridge.handle(event);
      await settle();
      assert.deepEqual(on.journal, []);
      assert.deepEqual(on.memory.writes, []);
      // The bridge's own posts and edits come back all the time and leave no line; whatever
      // else is refused is named with its reason, and what is no message as a warning.
      const cheap = event.kind === 'message' && (reason === 'bot' || reason === 'subtype');
      assert.deepEqual(
        on.logger.lines.map((line) => [line.level, line.fields?.reason]),
        cheap ? [] : [[event.kind === 'message' ? 'info' : 'warn', reason]],
      );
    });
  }

  it('meets every reason an event can be refused for', () => {
    const reasons: Record<DenyReason, true> = {
      unconfigured: true,
      bot: true,
      subtype: true,
      no_user: true,
      wrong_team: true,
      not_owner: true,
      wrong_app: true,
      unreadable: true,
    };
    assert.deepEqual([...new Set(refused.map((row) => row.reason))].sort(), Object.keys(reasons).sort());
  });

  // --------------------------------------------------------------------------- malformed events

  const MESSAGE_FIELDS = [
    'kind',
    'ref',
    'threadTs',
    'surface',
    'teamId',
    'userId',
    'botId',
    'subtype',
    'text',
    'mentions',
    'hasFiles',
  ] as const;
  const ACTION_FIELDS = [
    'kind',
    'teamId',
    'userId',
    'appId',
    'on',
    'threadTs',
    'actionId',
    'value',
    'actionTs',
  ] as const;

  /** A sound event with one to three of its fields damaged, or something that is no event at all. */
  function damaged(roll: Dice): unknown {
    const strange = strangeValues();
    if (roll.chance(0.04)) return roll.pick(strange);
    const event: Record<string, unknown> = { ...roll.pick(sound()).event };
    const fields: readonly string[] = event.kind === 'action' ? ACTION_FIELDS : MESSAGE_FIELDS;
    for (let count = roll.int(1, 3); count > 0; count -= 1) {
      const field = roll.pick(fields);
      const how = roll.int(0, 4);
      if (how === 0) delete event[field];
      else if (how === 1 && (field === 'ref' || field === 'on')) {
        event[field] = { ...(event[field] as object), [roll.pick(['channel', 'ts'])]: roll.pick(strange) };
      } else event[field] = roll.pick(strange);
    }
    return event;
  }

  /** Whether `authorize` lets the event through, or would if it were not an edit or a deletion. */
  function standing(event: unknown, owner: BridgeDeps['owner']): 'authorized' | 'change' | 'refused' {
    try {
      if (authorize(untyped(event), owner).ok) return 'authorized';
      const fields = typeof event === 'object' && event !== null ? (event as Record<string, unknown>) : {};
      const changed = fields.subtype === 'message_changed' || fields.subtype === 'message_deleted';
      return changed && authorize(untyped({ ...fields, subtype: undefined }), owner).ok
        ? 'change'
        : 'refused';
    } catch {
      return 'refused';
    }
  }

  const namesMessage = (ref: MessageRef): boolean => isText(ref.channel) && isText(ref.ts);

  /** Whatever the bridge handed on is shaped as its type says, so that nothing malformed travels further. */
  function assertWellFormed(on: World, label: string): void {
    const scratch = new MemoryStore(on.clock);
    for (const entry of on.acts()) {
      assert.notEqual(entry.op, 'other', label);
      if (entry.op === 'begin') {
        assert.doesNotThrow(
          () => scratch.putSession({ ...entry.record, id: `${entry.record.id}-check` }),
          label,
        );
        assert.ok(isText(entry.message.id), label);
        assert.doesNotMatch(entry.message.text, NOT_FOR_AN_AGENT, label);
        // What the message chose is what its record says.
        const { agent, project = '', mode } = entry.record;
        assert.equal(entry.message.directives, chose(agent, project, mode), label);
      }
      if (entry.op === 'deliver') {
        assert.ok(isText(entry.sessionId), label);
        if (entry.input.type === 'message') {
          assert.ok(isText(entry.input.message.id), label);
          assert.doesNotMatch(entry.input.message.text, NOT_FOR_AN_AGENT, label);
          // Only the message a session begins with carries what it chose.
          assert.equal('directives' in entry.input.message, false, label);
        }
        if (entry.input.type === 'approval_click') assert.ok(namesMessage(entry.input.on), label);
        if (entry.input.type === 'retract') assert.ok(isText(entry.input.messageId), label);
      }
      if (entry.op === 'update' || entry.op === 'react') assert.ok(namesMessage(entry.ref), label);
      if (entry.op === 'claim') assert.ok(isText(entry.key), label);
      if (entry.op === 'putChoice') {
        assert.doesNotThrow(() => scratch.putChoice(entry.record), label);
        assert.ok(isText(entry.record.id) && isText(entry.record.message.id), label);
        assert.doesNotMatch(entry.record.message.text, NOT_FOR_AN_AGENT, label);
      }
      if (entry.op === 'removeChoice') assert.ok(isText(entry.id), label);
    }
    on.outbox.assertClean();
  }

  /** What the store wrote, write by write, by the kind of each change. */
  const writtenOps = (writes: readonly { changes: readonly { op: string }[] }[]): string[][] =>
    writes.map((write) => write.changes.map((change) => change.op));

  /**
   * What an edit or a deletion may lead to and nothing else: the retraction of messages that wait
   * in a session, which stores nothing, or the end of the task that waits for its project in that
   * thread: its record removed and its line kept, in one write.
   */
  function assertOnlyTakesBack(
    acts: readonly Entry[],
    writes: readonly { changes: readonly { op: string }[] }[],
    label: string,
  ): void {
    const [first, second] = acts;
    if (first?.op === 'removeChoice') {
      assert.equal(acts.length, 2, label);
      assert.ok(second?.op === 'update' || second?.op === 'post', label);
      assert.deepEqual(second.message, cardMessage(LINE.retracted), label);
      assert.deepEqual(second.options, { durable: true }, label);
      assert.deepEqual(writtenOps(writes), [['removeChoice', 'putPendingPost']], label);
      return;
    }
    assert.deepEqual(writes, [], label);
    for (const entry of acts) {
      assert.ok(entry.op === 'deliver' && entry.input.type === 'retract', `${label}: ${entry.op}`);
    }
  }

  it(
    'never throws and never rejects for a malformed event, and hands nothing malformed on (seeded)',
    QUICK,
    async () => {
      const met = { authorized: 0, change: 0, refused: 0 };
      let acted = 0;
      for (let seed = 1; seed <= 4000; seed += 1) {
        const event = damaged(dice(seed));
        const on = world(lively());
        const label = `seed ${seed}`;
        let taken: Promise<void> | undefined;
        assert.doesNotThrow(() => {
          taken = on.bridge.handle(untyped(event));
        }, label);
        await assert.doesNotReject(taken ?? Promise.reject(new Error('handle returned no promise')), label);
        await settle();
        const stands = standing(event, on.deps.owner);
        met[stands] += 1;
        if (stands === 'refused') assert.deepEqual(on.journal, [], label);
        if (stands !== 'authorized') assertOnlyTakesBack(on.acts(), on.memory.writes, label);
        assertWellFormed(on, label);
        if (on.acts().length > 0) acted += 1;
      }
      // The generator reaches every way an event can stand, and events that are acted on all the same.
      assert.ok(met.authorized > 500 && met.change > 50 && met.refused > 500, JSON.stringify(met));
      assert.ok(acted > 300, `${acted} events were acted on`);
    },
  );

  it('takes anything that is no event at all without a word to chat', QUICK, async () => {
    for (const value of strangeValues()) {
      const on = world(lively());
      await on.bridge.handle(untyped(value));
      assert.deepEqual(on.journal, []);
      assert.deepEqual(on.memory.writes, []);
    }
  });

  // --------------------------------------------------------------------------- sequences of events

  it(
    'keeps every guarantee over sequences of events, while sessions come, messages wait and tasks wait for their project (seeded)',
    QUICK,
    async () => {
      /** A word no log line may repeat: it stands in every text and every button value that is made up here. */
      const WORD = 'zebra';
      const texts = [
        'fix the tests',
        `feed the ${WORD}`,
        `auto: wash the ${WORD}`,
        '[bookmarks] run the build',
        `codex: [bookmarks] ride the ${WORD}`,
        `[${WORD}] fix the tests`,
        '!stop',
        '!stop all',
        '!mode auto',
        '!mode',
        '!new',
        '!help',
        '!status',
        `!${WORD}`,
        `!mode ${WORD}`,
        'auto: !stop',
        '',
      ];
      const cardButtons = [projectButton(0), projectButton(1), projectButton(7), ACTIONS.cancelChoice];
      const buttons = [...Object.values(ACTIONS), `${WORD}.button`];
      const met = {
        begun: 0,
        followedUp: 0,
        retracted: 0,
        leftAlone: 0,
        clicked: 0,
        refused: 0,
        repeated: 0,
        late: 0,
        kept: 0,
        chosen: 0,
        ended: 0,
        stranded: 0,
      };
      /** Whether a click is on a message in `thread`, in the words of the header. */
      const clickedIn = (action: InboundAction, thread: ThreadRef): boolean =>
        action.on.channel === thread.channel && (action.threadTs ?? action.on.ts) === thread.threadTs;

      for (let seed = 1; seed <= 300; seed += 1) {
        const roll = dice(seed);
        const on = world({
          ...lively(),
          approvals: [
            approval('ap-open', 's-dm'),
            approval('ap-done', 's-dm', { state: 'denied', resolvedAt: NOW - 1_000 }),
            approval('ap-other', 's-ch', { offers: ['approve', 'deny'] }),
          ],
        });
        on.sessions.queues = true;
        const approvals = new Map(
          ['ap-open', 'ap-done', 'ap-other'].map((id) => [id, on.sessions.approval(id)]),
        );
        /**
         * What the owner typed so far, for replies, edits and deletions: the message that waits in
         * a session from the start, and the one whose task waits for its project.
         */
        const typed: InboundMessage[] = [
          dm('one more thing', { threadTs: ROOT_TS }),
          dm('fix the tests', { ref: WAITING_MESSAGE }),
        ];
        /** The text of each of those messages as it was typed first, by the key of the message. */
        const asTyped = new Map(typed.map((written) => [messageKey(written.ref), written.text]));
        /** Every sound event handed in so far, for the chat service to deliver again. */
        const sent: Inbound[] = [];
        /** The keys of the events that were claimed. */
        const claimedKeys = new Set<string>();
        let stamps = 0;
        const stamp = (): string => {
          stamps += 1;
          return sentAgo(10_000 - stamps);
        };
        const lateStamp = (): string => {
          stamps += 1;
          return sentAgo(LATE_MS + 60_000 - stamps);
        };

        /** The threads of this bot: those of its sessions, and those in which a task waits for its project. */
        const ownThreads = (): ThreadRef[] => [
          ...on.sessions.list().map((record) => record.thread),
          ...on.memory.listChoices().map((record) => record.thread),
        ];

        const message = (): InboundMessage => {
          const ts = roll.chance(0.1) ? lateStamp() : stamp();
          const threads = ownThreads();
          const text = roll.pick(texts);
          const place = roll.int(0, 9);
          if (place < 4) return dm(text, { ref: { channel: DM, ts } });
          if (place < 6) {
            const addressed = [roll.pick([ME, ME, THEM, '']), text].join(' ').trim();
            return inChannel(addressed, { ref: { channel: CHANNEL, ts } });
          }
          const thread = roll.pick(threads);
          const reply = roll.chance(0.15) ? `${roll.pick([ME, THEM])} ${text}` : text;
          const over = { ref: { channel: thread.channel, ts }, threadTs: thread.threadTs };
          return thread.channel === DM ? dm(reply, over) : inChannel(reply, over);
        };
        const change = (): InboundMessage => {
          const original = roll.pick(typed);
          if (roll.chance(0.3)) return { ...original, subtype: 'message_deleted', text: '', mentions: [] };
          const text = roll.chance(0.4) ? original.text : roll.pick(texts);
          return { ...original, subtype: 'message_changed', text, mentions: mentionsIn(text) };
        };
        /** A click on the card of a task that waits for its project, mostly where and as it counts. */
        const pressCard = (record: ChoiceRecord): InboundAction => {
          const thread = roll.chance(0.85) ? record.thread : roll.pick(ownThreads());
          return click({
            actionId: roll.pick(cardButtons),
            value: roll.pick([record.id, record.id, record.id, `choice-${WORD}`]),
            on: record.card ?? { channel: thread.channel, ts: CARD_TS },
            threadTs: roll.pick([thread.threadTs, thread.threadTs, thread.threadTs, ROOT_TS, '']),
            actionTs: stamp(),
          });
        };
        const press = (): InboundAction => {
          const waitingNow = on.memory.listChoices();
          if (waitingNow.length > 0 && roll.chance(0.35)) return pressCard(roll.pick(waitingNow));
          const records = on.sessions.list();
          const target = roll.pick(records);
          const thread = roll.chance(0.75) ? target.thread : roll.pick(records).thread;
          const threadTs = roll.pick([
            thread.threadTs,
            thread.threadTs,
            thread.threadTs,
            EMPTY_ROOT_TS,
            '',
            undefined,
          ]);
          const value = roll.pick([
            target.id,
            target.id,
            'ap-open',
            'ap-open',
            'ap-done',
            'ap-other',
            `s-${WORD}`,
            `ap-${WORD}`,
            'c-open',
            '',
          ]);
          return click({
            actionId: roll.pick(buttons),
            value,
            on: { channel: thread.channel, ts: roll.chance(0.8) ? CARD_TS : thread.threadTs },
            threadTs,
            actionTs: stamp(),
          });
        };
        /** A sound event from somebody who may not drive this bridge. */
        const stranger = (): Inbound => {
          const event = roll.chance(0.6) ? (roll.chance(0.7) ? message() : change()) : press();
          const who = roll.int(0, 3);
          if (who === 0) return { ...event, userId: STRANGER };
          if (who === 1) return { ...event, teamId: OTHER_TEAM };
          if (who === 2) return { ...event, userId: undefined };
          return event.kind === 'message' ? { ...event, botId: SELF_BOT_ID } : { ...event, appId: OTHER_APP };
        };

        for (let step = 1; step <= 40; step += 1) {
          const label = `seed ${seed}, event ${step}`;
          const kind = roll.int(0, 99);
          let event: unknown;
          let sound = true;
          if (kind < 40) event = message();
          else if (kind < 55) event = change();
          else if (kind < 72) event = press();
          else if (kind < 82 && sent.length > 0) event = structuredClone(roll.pick(sent));
          else if (kind < 92) event = stranger();
          else {
            event = damaged(roll);
            sound = false;
          }
          const stands = standing(event, on.deps.owner);
          const before = new Map(on.sessions.list().map((record) => [record.id, record]));
          /** The tasks that wait for their project when the event arrives. */
          const waitingBefore = new Map(on.memory.listChoices().map((record) => [record.id, record]));
          const journalBefore = on.journal.length;
          const writesBefore = on.memory.writes.length;
          const loggedBefore = on.logger.lines.length;

          let taken: Promise<void> | undefined;
          assert.doesNotThrow(() => {
            taken = on.bridge.handle(untyped(event));
          }, label);
          await assert.doesNotReject(taken ?? Promise.reject(new Error('handle returned no promise')), label);

          // `handle` has done everything the event leads to when it returns; the one thing that
          // comes a moment later is the place of the card of a task that was kept.
          const acts = on.journal.slice(journalBefore).filter((entry) => entry.op !== 'read');
          const handedOver = acts.filter(
            (entry) => entry.op === 'begin' || (entry.op === 'deliver' && entry.input.type === 'message'),
          );
          /** The tasks the event had kept, and the ones it ended. */
          const keptNow = recordsKept(acts).filter((record) => !waitingBefore.has(record.id));
          const endedNow = acts.flatMap((entry) => (entry.op === 'removeChoice' ? [entry.id] : []));
          if (sound) {
            const errors = on.logger.lines.slice(loggedBefore).filter((line) => line.level === 'error');
            assert.deepEqual(errors, [], label);
          }
          // Only a task that waited is ended, and each of them once.
          for (const id of endedNow) assert.ok(waitingBefore.has(id), label);
          assert.equal(new Set(endedNow).size, endedNow.length, label);
          met.ended += endedNow.length;
          // The session at rest whose project is gone is handed nothing the owner did, whatever
          // comes for it: it is handed the word that its project is gone, at most once for an
          // event, and the bridge says nothing of it itself.
          const told = acts.filter((entry) => entry.op === 'deliver' && entry.sessionId === STRANDED);
          assert.ok(told.length <= 1, label);
          for (const entry of told) {
            assert.deepEqual(entry.op === 'deliver' && entry.input, PROJECT_GONE, label);
          }
          for (const entry of acts) {
            if (entry.op === 'begin') assert.notDeepEqual(entry.record.thread, STRANDED_THREAD, label);
            if (entry.op === 'post' && told.length > 0) assert.fail(`${label}: said beside the word`);
          }
          met.stranded += told.length;

          // Nothing is stored, posted or handed on for an event that is refused, except what an
          // edit or a deletion of the owner takes back.
          if (stands === 'refused') {
            assert.equal(on.journal.length, journalBefore, label);
            met.refused += 1;
          }
          if (stands !== 'authorized') {
            assertOnlyTakesBack(acts, on.memory.writes.slice(writesBefore), label);
            const changed = event as InboundMessage;
            for (const entry of acts) {
              if (entry.op !== 'deliver' || entry.input.type !== 'retract') continue;
              // Only a message that was waiting in the session of its thread is taken back.
              const held = before.get(entry.sessionId)?.waiting.map((waiting) => waiting.id) ?? [];
              assert.ok(held.includes(entry.input.messageId), label);
              assert.equal(entry.input.messageId, changed.ref.ts, label);
              met.retracted += 1;
            }
            for (const id of endedNow) {
              // Only the task whose message changed is ended, and only by its own message.
              const record = waitingBefore.get(id);
              assert.equal(record?.message.id, changed.ref.ts, label);
              assert.equal(record?.thread.channel, changed.ref.channel, label);
            }
            if (sound && stands === 'change') {
              const edit = event as InboundMessage;
              // An edit that leaves the message as it was typed takes nothing back.
              if (edit.subtype === 'message_changed' && edit.text === asTyped.get(messageKey(edit.ref))) {
                assert.deepEqual(acts, [], label);
                met.leftAlone += 1;
              }
              // An edit or a deletion can be delivered again like anything else.
              sent.push(edit);
            }
            continue;
          }
          if (!sound) continue;
          const authorized = event as Inbound;

          // An event that was claimed before leads to nothing but the claim that says so.
          const key = keyOf(authorized);
          assert.ok(key !== undefined, label);
          if (claimedKeys.has(key)) {
            assert.deepEqual(acts, [seenBefore(key)], label);
            met.repeated += 1;
            continue;
          }
          // Whatever an event leads to comes after its claim, which is the first thing done.
          if (acts.length > 0) {
            assert.deepEqual(acts[0], claimed(key), label);
            claimedKeys.add(key);
          }
          assert.equal(acts.filter((entry) => entry.op === 'claim').length, acts.length > 0 ? 1 : 0, label);
          sent.push(authorized);

          if (authorized.kind === 'message') {
            typed.push(authorized);
            if (!asTyped.has(key)) asTyped.set(key, authorized.text);
            // At most one session gets the message, or it is kept until its project is chosen,
            // never both; either way it gets the receipt, and no other message does.
            assert.ok(handedOver.length + keptNow.length <= 1, label);
            const receipts = acts.filter((entry) => entry.op === 'react');
            const received = handedOver.length + keptNow.length === 1;
            assert.deepEqual(receipts, received ? [receipt(authorized.ref)] : [], label);
            // A message that came late is told so in its thread, and nothing is carried out.
            if (acts.length > 0 && NOW - Number(authorized.ref.ts) * 1000 > LATE_MS) {
              const thread: ThreadRef = {
                channel: authorized.ref.channel,
                threadTs: authorized.threadTs ?? authorized.ref.ts,
              };
              assert.deepEqual(
                acts.filter((entry) => entry.op !== 'claim' && entry.op !== 'setValue'),
                [saidCard(thread, notices.arrivedLate())],
                label,
              );
              met.late += 1;
            }
            for (const entry of handedOver) {
              const text = entry.op === 'begin' ? entry.message.text : undefined;
              const followUp =
                entry.op === 'deliver' && entry.input.type === 'message' ? entry.input.message : undefined;
              const handed = text ?? followUp?.text ?? '';
              assert.doesNotMatch(handed, NOT_FOR_AN_AGENT, label);
              assert.equal(parseCommand(handed), undefined, label);
              if (entry.op === 'begin') met.begun += 1;
              else met.followedUp += 1;
            }
            for (const record of keptNow) {
              // What is kept is the message itself, in the thread it starts, and no command.
              assert.equal(authorized.surface, 'dm', label);
              assert.deepEqual(record.thread, {
                channel: authorized.ref.channel,
                threadTs: authorized.ref.ts,
              });
              assert.equal(record.message.id, authorized.ref.ts, label);
              assert.equal(parseCommand(record.message.text), undefined, label);
              met.kept += 1;
            }
            // A message ends the wait of a task only in the thread of that task.
            for (const id of endedNow) {
              const record = waitingBefore.get(id);
              assert.equal(record?.thread.channel, authorized.ref.channel, label);
              assert.equal(record?.thread.threadTs, authorized.threadTs, label);
            }
            continue;
          }

          // A click reaches a session only for an open approval of that session, or from a
          // message in that session's thread, and never as text. It starts a task only as a
          // project button of a task that waits, clicked in the thread of that task.
          assert.equal(keptNow.length, 0, label);
          assert.equal(handedOver.filter((entry) => entry.op !== 'begin').length, 0, label);
          for (const entry of acts) {
            if (entry.op === 'begin') {
              const record = waitingBefore.get(authorized.value);
              assert.ok(record !== undefined, label);
              assert.ok(clickedIn(authorized, record.thread), label);
              const place: number = Number(authorized.actionId.slice(`${ACTIONS.chooseProject}.`.length));
              assert.equal(authorized.actionId, projectButton(place), label);
              assert.equal(entry.record.project, record.offered[place], label);
              assert.deepEqual(entry.record.thread, record.thread, label);
              assert.equal(entry.message.id, record.message.id, label);
              assert.equal(entry.message.text, record.message.text, label);
              // The task has begun: its record is gone, so that nothing begins from it again.
              assert.deepEqual(endedNow, [record.id], label);
              assert.equal(on.memory.getChoice(record.id), undefined, label);
              met.chosen += 1;
            }
            if (entry.op === 'removeChoice') {
              // Only a click in the thread of a task ends its wait, and only with the id of that task.
              assert.equal(entry.id, authorized.value, label);
              const record = waitingBefore.get(entry.id);
              assert.ok(record !== undefined && clickedIn(authorized, record.thread), label);
            }
            if (entry.op !== 'deliver') continue;
            const session = before.get(entry.sessionId);
            assert.ok(session !== undefined, label);
            assert.ok(clickedIn(authorized, session.thread), label);
            if (entry.input.type === 'approval_click') {
              const record = approvals.get(authorized.value);
              assert.equal(record?.state, 'pending', label);
              assert.equal(record?.sessionId, entry.sessionId, label);
              assert.equal(entry.input.approvalId, authorized.value, label);
              assert.ok(record?.offers.includes(entry.input.choice), label);
            } else {
              assert.equal(authorized.value, entry.sessionId, label);
              assert.equal(JSON.stringify(entry.input).includes(authorized.value), false, label);
            }
            met.clicked += 1;
          }
        }

        await settle();
        const label = `seed ${seed}`;
        assertWellFormed(on, label);
        // Whatever the owner typed and whatever a button carried, the log does not repeat it.
        assert.equal(on.logger.text().toLowerCase().includes(WORD), false, label);
        // No message reached a session twice, and none got two receipts.
        const ids = on.acts().flatMap((entry) => {
          if (entry.op === 'begin') return [`${entry.record.thread.channel}:${entry.message.id}`];
          if (entry.op !== 'deliver' || entry.input.type !== 'message') return [];
          const thread = on.sessions.get(entry.sessionId)?.thread;
          return [`${thread?.channel}:${entry.input.message.id}`];
        });
        assert.equal(new Set(ids).size, ids.length, label);
        const receipts = on.acts().flatMap((entry) => (entry.op === 'react' ? [messageKey(entry.ref)] : []));
        assert.equal(new Set(receipts).size, receipts.length, label);
        // A message has the receipt exactly when a session got it or it was kept until its
        // project is chosen: a task that began from a card got its receipt when it was kept. The
        // task that waited from the start got its receipt in the run before.
        const keptKeys = recordsKept(on.acts()).map((record) =>
          messageKey({ channel: record.thread.channel, ts: record.message.id }),
        );
        const received = new Set([...ids.map((id) => `message:${id}`), ...keptKeys]);
        received.delete(messageKey(WAITING_MESSAGE));
        assert.deepEqual([...receipts].sort(), [...received].sort(), label);
      }

      // The sequences reach every way through the bridge.
      for (const [what, times] of Object.entries(met)) assert.ok(times > 50, `${what}: ${times}`);
    },
  );

  /** Things that can be thrown and fail, or tell nothing, when they are looked at. */
  function unspeakable(): { name: string; thrown: unknown }[] {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const nameless = Object.defineProperty(new Error('an error whose name cannot be read'), 'name', {
      get: () => {
        throw new Error('this name cannot be read');
      },
    });
    return [
      { name: 'a proxy that was revoked', thrown: proxy },
      { name: 'an error whose name cannot be read', thrown: nameless },
      { name: 'an error whose name is no text', thrown: Object.assign(new Error('seven'), { name: 7 }) },
      { name: 'nothing', thrown: undefined },
      { name: 'null', thrown: null },
    ];
  }

  for (const { name, thrown } of unspeakable()) {
    it(`never throws when a field of an event throws ${name}`, QUICK, async () => {
      const on = world(lively());
      const event = new Proxy(
        {},
        {
          get: () => {
            throw thrown;
          },
        },
      );
      let taken: Promise<void> | undefined;
      assert.doesNotThrow(() => {
        taken = on.bridge.handle(untyped(event));
      });
      await assert.doesNotReject(taken ?? Promise.reject(new Error('handle returned no promise')));
      assert.deepEqual(on.journal, []);
      assert.deepEqual(on.memory.writes, []);
      // The log names what was thrown with a word, whatever it was.
      assert.deepEqual(
        on.logger.lines.map((line) => [line.level, typeof line.fields?.error]),
        [['error', 'string']],
      );
    });

    // The store of the tests cannot be told to throw nothing at all.
    if (thrown === undefined) continue;

    it(`rejects with what the store threw when that is ${name}, having done nothing`, QUICK, async () => {
      const on = world(lively());
      on.memory.failNext('claim', untyped<Error>(thrown));
      let taken: Promise<void> | undefined;
      assert.doesNotThrow(() => {
        taken = on.bridge.handle(dm('fix the tests', { ref: fresh }));
      });
      const outcome = await (taken ?? Promise.resolve()).then(
        () => ({ rejected: false, with: undefined as unknown }),
        (error: unknown) => ({ rejected: true, with: error }),
      );
      assert.equal(outcome.rejected, true);
      assert.equal(outcome.with, thrown);
      assert.deepEqual(on.acts(), []);
      assert.deepEqual(on.memory.writes, []);
    });
  }

  it(
    'takes no waiting message back for an edit or a deletion one of whose fields cannot be read',
    QUICK,
    async () => {
      for (const subtype of ['message_changed', 'message_deleted']) {
        const change = dm('something else', { threadTs: ROOT_TS, subtype });
        // As it is, the event takes the waiting message back.
        const sound = world(lively());
        assert.deepEqual(await handled(sound, change), [
          delivered('s-dm', { type: 'retract', messageId: TS }),
        ]);
        for (const field of MESSAGE_FIELDS) {
          const on = world(lively());
          const label = `${subtype} without a ${field} that can be read`;
          await assert.doesNotReject(on.bridge.handle(withUnreadable(change, field)), label);
          await settle();
          assert.deepEqual(on.acts(), [], label);
          assert.deepEqual(on.memory.writes, [], label);
          assert.equal(on.logger.lines.length, 1, `${label}: one line says so`);
        }
      }
    },
  );

  for (const [name, event] of [
    [
      'a message that names no message',
      untyped<InboundMessage>({ ...dm('fix the tests'), ref: { channel: DM } }),
    ],
    ['a message whose text is no text', untyped<InboundMessage>({ ...dm('fix the tests'), text: 7 })],
    [
      'a message whose mentions are no list',
      untyped<InboundMessage>({ ...dm('fix the tests'), mentions: SELF }),
    ],
    [
      'a message whose thread is no timestamp',
      untyped<InboundMessage>({ ...dm('fix the tests'), threadTs: 17 }),
    ],
    [
      'a message that does not say whether it has files',
      untyped<InboundMessage>({ ...dm('fix'), hasFiles: 'no' }),
    ],
    ['a click that names no message', untyped<InboundAction>({ ...click(), on: { ts: CARD_TS } })],
    [
      'an edit of a waiting message whose new text is no text',
      untyped<InboundMessage>({ ...dm('', { threadTs: ROOT_TS, subtype: 'message_changed' }), text: 7 }),
    ],
    [
      'a deletion of a waiting message that does not say whether it has files',
      untyped<InboundMessage>({
        ...dm('', { threadTs: ROOT_TS, subtype: 'message_deleted' }),
        hasFiles: 'no',
      }),
    ],
    ['a click that names no button', untyped<InboundAction>({ ...click(), actionId: '' })],
  ] as const) {
    it(`drops ${name} of the owner before anything is stored, and says so in the log`, QUICK, async () => {
      const on = world(lively());
      assert.deepEqual(await handled(on, event), []);
      assert.deepEqual(on.memory.writes, []);
      assert.deepEqual(
        on.logger.lines.map((line) => line.level),
        ['warn'],
      );
    });
  }

  // --------------------------------------------------------------------------- what reaches an agent

  it(
    'hands no command and no blank text to a session, and keeps none for later, in whatever it is wrapped (seeded)',
    QUICK,
    async () => {
      const invisible = ['', '', ' ', '\n', '\u200B', '\uFEFF'];
      const mentions = ['', '', ME, THEM, `${ME} ${THEM}`, `${ME},`, `${ME}:`, `<@${SELF}|bridge>`];
      const directives = [
        '',
        '',
        'auto:',
        'codex:',
        '[bookmarks]',
        'bookmarks:',
        'auto: codex:',
        '[bookmark]',
        'claude:[bookmarks]',
      ];
      const bangs = ['!', '！'];
      const words = [
        'stop',
        'stop all',
        'STOP',
        '중지',
        'mode auto',
        'auto',
        'new',
        'help',
        'frobnicate',
        '',
        'bind bookmarks',
      ];
      const glue = ['', ' ', '\n'];
      const places: ((text: string) => InboundMessage)[] = [
        (text) => dm(text, { ref: fresh }),
        (text) => dm(text, { ref: fresh, threadTs: ROOT_TS }),
        (text) => inChannel(`${ME} ${text}`),
        (text) => inChannel(text, { threadTs: ROOT_TS }),
        (text) => dm(text, { ref: fresh, subtype: 'file_share', hasFiles: true }),
      ];
      let handedOver = 0;
      let keptForLater = 0;
      for (let seed = 1; seed <= 3000; seed += 1) {
        const roll = dice(seed);
        const command = `${roll.pick(bangs)}${roll.pick(words)}`;
        // Mostly a command behind what may stand in front of one; sometimes ordinary words, to
        // show that the test can tell the two apart.
        const body = roll.chance(0.9)
          ? command
          : roll.pick(['fix the tests', 'stop the server', 'auto:complete !stop', '']);
        const text = [roll.pick(invisible), roll.pick(mentions), roll.pick(directives), body].join(
          roll.pick(glue),
        );
        const on = world(lively());
        const acts = await handled(on, roll.pick(places)(text));
        // What is kept until its project is chosen is handed to a session later, as it is.
        const keptTexts = recordsKept(acts).map((record) => record.message.text);
        keptForLater += keptTexts.length;
        for (const handed of [...textsHandedOver(acts), ...keptTexts]) {
          handedOver += 1;
          assert.doesNotMatch(handed, NOT_FOR_AN_AGENT, `seed ${seed}: ${JSON.stringify(text)}`);
          assert.equal(parseCommand(handed), undefined, `seed ${seed}: ${JSON.stringify(text)}`);
        }
        // A message that is handed to a session, or kept for one, gets the receipt, and no other
        // message does.
        assert.equal(
          acts.filter((entry) => entry.op === 'react').length,
          textsHandedOver(acts).length + keptTexts.length,
          `seed ${seed}`,
        );
      }
      assert.ok(handedOver > 100, `${handedOver} texts were handed to a session or kept for one`);
      assert.ok(keptForLater > 10, `${keptForLater} texts were kept until their project is chosen`);
    },
  );

  // --------------------------------------------------------------------------- what the log holds

  it(
    'names things in the log and never quotes a message, a command word or the value of a button',
    QUICK,
    async () => {
      const MARK = 'zebra';
      const on = world({ ...lively(), unusable: { bookmarks: `the ${MARK} ate the directory` } });
      const at = (ago: number): MessageRef => ({ channel: DM, ts: sentAgo(ago) });
      const events: Inbound[] = [
        dm(`fix the ${MARK} tests`, { ref: at(990) }),
        dm(`and the ${MARK} docs`, { ref: at(980), threadTs: ROOT_TS }),
        dm(`!${MARK}`, { ref: at(970) }),
        dm(`!bind ${MARK}`, { ref: at(960) }),
        dm(`!mode ${MARK}`, { ref: at(950), threadTs: ROOT_TS }),
        dm(`!stop ${MARK}`, { ref: at(940), threadTs: ROOT_TS }),
        dm(`[${MARK}] fix the tests`, { ref: at(930) }),
        dm(`[bookmarks] fix the ${MARK}`, { ref: at(920) }),
        // A task that waits for its project, and everything that can be done to it.
        dm(`codex: feed the ${MARK}`, { ref: at(925) }),
        dm(`and the ${MARK} too`, { ref: at(924), threadTs: at(925).ts }),
        dm(`!mode ${MARK}`, { ref: at(923), threadTs: at(925).ts }),
        dm(`codex: wash the ${MARK}`, { ref: at(925), subtype: 'message_changed' }),
        dm(`ride the ${MARK}`, { ref: at(922) }),
        choose(1, { value: `choice-${MARK}`, threadTs: at(922).ts }),
        choose(7, { value: 'choice-2', threadTs: at(922).ts, actionTs: sentAgo(470) }),
        choose(0, { value: 'choice-2', threadTs: `${MARK} is no thread`, actionTs: sentAgo(460) }),
        click({ actionId: `${ACTIONS.chooseProject}.${MARK}`, value: 'choice-2', actionTs: sentAgo(450) }),
        choose(1, { value: 'choice-2', threadTs: at(922).ts, actionTs: sentAgo(440) }),
        choose('cancel', { value: 'c-open', on: { channel: DM, ts: CARD_TS }, threadTs: EMPTY_ROOT_TS }),
        dm('!projects', { ref: at(915) }),
        dm(`late ${MARK}`, { ref: at(LATE_MS * 2) }),
        dm(`${THEM} ${MARK}`, { ref: at(910), threadTs: ROOT_TS }),
        dm(`not the owner’s ${MARK}`, { ref: at(900), userId: STRANGER }),
        dm(`edited ${MARK}`, { threadTs: ROOT_TS, subtype: 'message_changed' }),
        inChannel(`${ME} ${MARK}`, {
          ref: { channel: `${MARK} is no conversation`, ts: `${MARK} is no time` },
        }),
        untyped({ ...dm(`malformed ${MARK}`), mentions: MARK }),
        click({ actionId: ACTIONS.approve, value: `ap-${MARK}` }),
        click({ actionId: ACTIONS.stop, value: `s-${MARK}`, actionTs: sentAgo(490) }),
        click({ actionId: `${MARK}.action`, value: MARK, actionTs: sentAgo(480) }),
        click({ userId: STRANGER, value: MARK }),
        click({ appId: OTHER_APP, value: MARK }),
        untyped({ ...click(), on: MARK, value: MARK }),
      ];
      on.sessions.refusal = new Error(`the ${MARK} refused`);
      for (const event of events) await on.bridge.handle(event);
      on.sessions.refusal = undefined;
      on.memory.failNext('setValue', new Error(`the ${MARK} sat on the disk`));
      await on.bridge.handle(dm('fix the tests', { ref: at(890) }));
      on.memory.failNext('claim', new Error(`the ${MARK} sat on the disk`));
      await assert.rejects(on.bridge.handle(dm('fix the tests', { ref: at(880) })));
      on.outbox.broken = new Error(`the ${MARK} broke the outbox`);
      await on.bridge.handle(dm('!help', { ref: at(870) }));
      await settle();

      assert.ok(on.logger.lines.length >= events.length, `${on.logger.lines.length} lines`);
      assert.equal(on.logger.text().toLowerCase().includes(MARK), false, on.logger.text());
      for (const line of on.logger.lines) assert.match(line.message, /^bridge: /);
      // What was said in chat does hold the words of the owner: only the log does not.
      assert.equal(JSON.stringify(on.journal).includes(MARK), true);
    },
  );

  it('names the session, the approval and the button a click was for', QUICK, async () => {
    const on = world(lively());
    await handled(on, click({ actionId: ACTIONS.approve, value: 'ap-open' }));
    assert.deepEqual(on.logger.lines.at(-1)?.fields, {
      channel: DM,
      ts: CARD_TS,
      action: ACTIONS.approve,
      approval: 'ap-open',
      session: 's-dm',
      choice: 'approve',
    });
  });

  // --------------------------------------------------------------------------- ports that break their word

  it('outlives an outbox whose promise rejects, which the outbox promises never happens', QUICK, async () => {
    const on = world(lively());
    on.outbox.broken = new Error('no connection');
    await on.bridge.handle(dm('!help', { ref: fresh }));
    await on.bridge.handle(click({ actionId: ACTIONS.deny, value: 'ap-unknown' }));
    await settle();
    assert.deepEqual(
      on.logger.lines.filter((line) => line.level === 'error').map((line) => line.fields),
      [{ error: 'Error' }, { error: 'Error' }],
    );
  });

  it('outlives an outbox that rejects with something that fails when it is looked at', QUICK, async () => {
    const on = world(lively());
    // The recording outbox cannot be told to reject with nothing at all.
    const rejections = unspeakable().filter(({ thrown }) => thrown !== undefined);
    for (const [index, { thrown }] of rejections.entries()) {
      on.outbox.broken = untyped<Error>(thrown);
      await on.bridge.handle(dm('!help', { ref: { channel: DM, ts: sentAgo(900 - index) } }));
      // A rejection nobody handles would end the test run here.
      await settle();
    }
    const errors = on.logger.lines.filter((line) => line.level === 'error');
    assert.equal(errors.length, rejections.length);
    for (const line of errors) assert.equal(typeof line.fields?.error, 'string');
  });

  it('carries an event out although the log cannot be written', QUICK, async () => {
    const on = world(lively());
    on.logger.broken = true;
    const acts = [
      ...(await handled(on, dm('[scratch] fix the tests', { ref: fresh }))),
      ...(await handled(on, dm('fix the tests', { userId: STRANGER }))).slice(4),
      ...(await handled(on, click())).slice(4),
    ];
    assert.deepEqual(
      acts.map((entry) => entry.op),
      ['claim', 'setValue', 'begin', 'react', 'claim', 'deliver'],
    );
  });
});

// ----------------------------------------------------------------------------- what the contract names

describe('bridge: what its contract names', () => {
  it('has the receipt, the limits and the store key the header gives', () => {
    assert.equal(RECEIPT_EMOJI, 'eyes');
    assert.equal(LATE_MS, 30_000);
    assert.equal(TITLE_KEPT, 120);
    assert.equal(OWNER_DM_KEY, 'owner.dm');
  });

  it('takes a reply that was also sent to the channel for the reply it is', QUICK, async () => {
    const on = world({ sessions: twoSessions() });
    const event = inChannel('one more thing', { threadTs: ROOT_TS, subtype: 'thread_broadcast' });
    assert.deepEqual(await handled(on, event), [
      claimed(messageKey(event.ref)),
      delivered('s-ch', { type: 'message', message: { id: TS, text: 'one more thing' } }),
      receipt(event.ref),
    ]);
  });

  it(
    'takes the first message of a thread for a top-level message, however it names its thread',
    QUICK,
    async () => {
      for (const threadTs of ['', TS]) {
        const on = world({ sessions: twoSessions(), aliases: ALONE });
        assert.deepEqual(
          await handled(on, dm('fix the tests', { threadTs })),
          [
            ...takenDm(),
            begun(started(DM_TOP, 'fix the tests'), { id: TS, text: 'fix the tests', directives: DEFAULTS }),
            receipt({ channel: DM, ts: TS }),
          ],
          JSON.stringify(threadTs),
        );
      }
    },
  );

  it(
    'hands on a reference to the message and nothing else an event carried in its place',
    QUICK,
    async () => {
      const on = world({ sessions: twoSessions(), approvals: [approval('ap-open', 's-dm')] });
      const ref = untyped<MessageRef>({ channel: DM, ts: TS, text: 'not part of a reference' });
      const first = untyped<MessageRef>({ channel: DM, ts: sentAgo(900), text: 'not part of a reference' });
      const clicked = untyped<MessageRef>({ channel: DM, ts: CARD_TS, value: 'not part of a reference' });
      const acts = await handled(
        on,
        dm('one more thing', { ref, threadTs: ROOT_TS }),
        dm('[bookmarks] fix the tests', { ref: first }),
        click({ actionId: ACTIONS.approve, value: 'ap-open', on: clicked }),
        click({ actionId: ACTIONS.deny, value: 'ap-unknown', on: clicked, actionTs: sentAgo(400) }),
      );
      assert.deepEqual(
        acts.flatMap((entry): (MessageRef | ThreadRef)[] => {
          if (entry.op === 'react' || entry.op === 'update') return [entry.ref];
          if (entry.op === 'begin') return [entry.record.thread];
          return entry.op === 'deliver' && entry.input.type === 'approval_click' ? [entry.input.on] : [];
        }),
        [
          { channel: DM, ts: TS },
          { channel: DM, threadTs: sentAgo(900) },
          { channel: DM, ts: sentAgo(900) },
          { channel: DM, ts: CARD_TS },
          { channel: DM, ts: CARD_TS },
        ],
      );
    },
  );
});
