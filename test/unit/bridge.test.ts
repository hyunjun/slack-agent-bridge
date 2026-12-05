import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { APPROVAL_CHOICES, checkClick } from '../../src/core/approvals.ts';
import type { DenyReason } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import type { Bridge, BridgeDeps, Projects } from '../../src/core/bridge.ts';
import { createBridge, LATE_MS, OWNER_DM_KEY, RECEIPT_EMOJI, TITLE_KEPT } from '../../src/core/bridge.ts';
import { outgoingProblem } from '../../src/core/cards.ts';
import { AVAILABLE_COMMANDS, parseCommand } from '../../src/core/directives.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import type { Delivery, Outbox, PostOptions } from '../../src/core/outbox.ts';
import {
  ACTIONS,
  approvalResolved,
  cardMessage,
  helpText,
  notices,
  projectsText,
  statusText,
  versionText,
} from '../../src/core/render.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  AgentKind,
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  Card,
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
import type { Logger, PendingPost, PostTarget, Store } from '../../src/ports.ts';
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
/** A message of the bridge that carries buttons. */
const CARD_TS = sentAgo(5_000);
/** The message under test. */
const TS = sentAgo(1_000);
/** When the click under test happened, as the chat service stamps it. */
const CLICK_TS = sentAgo(500);

const DM_THREAD: ThreadRef = { channel: DM, threadTs: ROOT_TS };
const CHANNEL_THREAD: ThreadRef = { channel: CHANNEL, threadTs: ROOT_TS };
/** The direct message under test, and the thread it starts when it stands at top level. */
const DM_MESSAGE: MessageRef = { channel: DM, ts: TS };
const DM_TOP: ThreadRef = { channel: DM, threadTs: TS };
const CHANNEL_TOP: ThreadRef = { channel: CHANNEL, threadTs: TS };

const ME = `<@${SELF}>`;
const THEM = `<@${OTHER_BOT}>`;

const DIRECTORIES: Readonly<Record<string, string>> = { scratch: '/w/scratch', bookmarks: '/w/bookmarks' };
const ALIASES = Object.keys(DIRECTORIES);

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
  | { op: 'begin'; record: SessionRecord; message: OwnerMessage }
  | { op: 'deliver'; sessionId: string; input: OwnerInput; taken: boolean }
  | { op: 'post'; to: PostTarget; message: Outgoing; options: PostOptions | undefined }
  | { op: 'update'; ref: MessageRef; message: Outgoing; thread: PostTarget | undefined }
  | { op: 'react'; ref: MessageRef; emoji: string };

/**
 * The store of a test with every call written into the journal. A read of a value is a `read`,
 * and whatever the bridge is not meant to touch is an `other`.
 */
function journaled(store: MemoryStore, journal: Entry[]): Store {
  const other = (what: string): void => {
    journal.push({ op: 'other', what: `store.${what}` });
  };
  return {
    batch<T>(fn: () => T): T {
      other('batch');
      return store.batch(fn);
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
 * the sessions it knows, drops a waiting message that is retracted, and puts a session into the
 * mode it is switched to.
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

/**
 * An outbox that records what it is handed and sends nothing. `assertClean()` holds every message
 * to the rules the fake chat holds a message to, as far as they apply to what the bridge says:
 * it fits into one chat message, Markdown is left unchanged by the neutraliser, a card holds no
 * bracket that is not an entity, a card is replaced by a card, and a post names its thread.
 */
class RecordingOutbox implements Outbox {
  /** What `post` and `update` reject with, to play an outbox that breaks its promise. */
  broken: Error | undefined;

  readonly #journal: Entry[];

  constructor(journal: Entry[]) {
    this.#journal = journal;
  }

  post(to: PostTarget, message: Outgoing, options?: PostOptions): Promise<Delivery> {
    this.#journal.push({ op: 'post', to: structuredClone(to), message: structuredClone(message), options });
    if (this.broken !== undefined) return Promise.reject(this.broken);
    return Promise.resolve({ ok: true, ref: { channel: to.channel, ts: sentAgo(-1_000) } });
  }

  update(ref: MessageRef, message: Outgoing, thread?: PostTarget): Promise<boolean> {
    this.#journal.push({
      op: 'update',
      ref: structuredClone(ref),
      message: structuredClone(message),
      thread,
    });
    if (this.broken !== undefined) return Promise.reject(this.broken);
    return Promise.resolve(true);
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
    for (const entry of this.#journal) {
      if (entry.op !== 'post' && entry.op !== 'update') continue;
      const { message } = entry;
      const shown = JSON.stringify(message).slice(0, 200);
      assert.equal(outgoingProblem(message), undefined, `fits into one chat message: ${shown}`);
      if (message.kind === 'markdown') {
        assert.equal(neutralizeMarkdown(message.text), message.text, `inert Markdown: ${shown}`);
      } else {
        for (const line of [message.card.fallback, ...message.card.lines]) {
          assert.doesNotMatch(line, /</, `no bracket in a card: ${shown}`);
        }
      }
      if (entry.op === 'update') assert.equal(message.kind, 'card', 'a card is replaced by a card');
      if (entry.op === 'post') {
        assert.ok(isText(entry.to.channel) && isText(entry.to.threadTs), `a post names its thread: ${shown}`);
        assert.equal(
          entry.options?.durable ?? false,
          false,
          'what the bridge says is not kept across a restart',
        );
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
function projectsOf(unusable: Readonly<Record<string, string>> = {}): Projects {
  return {
    aliases: ALIASES,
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
  /** Everything the bridge did, questions included. */
  journal: Entry[];
  /** Everything the bridge did that is more than a question. */
  acts(): Entry[];
};

function world(seed: Seed = {}): World {
  const journal: Entry[] = [];
  const clock = new ManualClock();
  const memory = new MemoryStore(clock);
  const sessions = new RecordingSessions(journal, seed.sessions ?? [], seed.approvals ?? []);
  const outbox = new RecordingOutbox(journal);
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
    projects: projectsOf(seed.unusable),
    agents: ['claude', 'codex'],
    defaultAgent: 'claude',
    autoAvailable: true,
    maxRunningTurns: 2,
    ...seed.deps,
  };
  return {
    bridge: createBridge(deps),
    deps,
    clock,
    memory,
    sessions,
    outbox,
    logger,
    journal,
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
});
const receipt = (ref: MessageRef): Entry => ({ op: 'react', ref, emoji: RECEIPT_EMOJI });

/** What the bridge does first with a direct message it acts on, on a machine that has seen none before. */
const takenDm = (ref: MessageRef = DM_MESSAGE): Entry[] => [claimed(messageKey(ref)), keptConversation(DM)];

const STOP: OwnerInput = { type: 'stop', reason: 'owner' };

/** The sessions most tables run against: one in a direct-message thread, one in a channel thread. */
function twoSessions(): SessionRecord[] {
  return [session('s-dm', DM_THREAD), session('s-ch', CHANNEL_THREAD)];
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

const PLACES: readonly Place[] = [
  {
    name: 'a direct message at top level',
    event: (text) => dm(text),
    outcome: (kind) => (forAnAgent(kind) ? 'task' : 'answer'),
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
    outcome: (kind) => (forAnAgent(kind) ? 'task' : 'answer'),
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

/** The texts the bridge handed to a session, as a first message or as a reply. */
function textsHandedOver(acts: readonly Entry[]): string[] {
  return acts.flatMap((entry) => {
    if (entry.op === 'begin') return [entry.message.text];
    return entry.op === 'deliver' && entry.input.type === 'message' ? [entry.input.message.text] : [];
  });
}

describe('bridge: every message, by who sent it, where and what it says', () => {
  for (const place of PLACES) {
    it(`does nothing with ${place.name} unless the owner wrote it`, QUICK, async () => {
      for (const sender of OTHER_SENDERS) {
        for (const { text } of TEXTS) {
          const on = world({ sessions: twoSessions() });
          await on.bridge.handle({ ...place.event(text), ...sender.over });
          const label = `${sender.name}: ${JSON.stringify(text)}`;
          assert.deepEqual(on.journal, [], label);
          assert.deepEqual(on.memory.writes, [], label);
        }
      }
    });

    it(`takes ${place.name} from the owner for what it says`, QUICK, async () => {
      for (const { text, kind } of TEXTS) {
        const on = world({ sessions: twoSessions() });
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

        if (outcome === 'nothing') {
          assert.deepEqual(acts, [], label);
          assert.deepEqual(on.memory.writes, [], label);
          continue;
        }
        assert.deepEqual(acts[0], claimed(messageKey(event.ref)), `${label}: claimed before anything else`);
        assert.equal(acts.filter((entry) => entry.op === 'claim').length, 1, label);
        assert.equal(begins.length, outcome === 'task' ? 1 : 0, `${label}: sessions begun`);
        assert.equal(handedOver.length, outcome === 'answer' ? 0 : 1, `${label}: texts handed to a session`);
        assert.deepEqual(receipts, outcome === 'answer' ? [] : [receipt(event.ref)], `${label}: receipt`);
        if (outcome === 'answer') assert.ok(answers.length >= 1, `${label}: answered`);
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
    assert.deepEqual([...outcomes].sort(), ['answer', 'follow_up', 'nothing', 'task']);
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

  const rows: Row[] = [
    {
      name: 'a direct message starts a session with the default agent, in the default project, in mode ask',
      event: dm('fix the tests'),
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
      event: dm('ask: fix the tests'),
      expect: [begun(started(DM_TOP, 'fix the tests'), prompt), receipt(DM_MESSAGE)],
    },
    {
      name: 'the default agent is the one of the configuration',
      seed: { deps: { defaultAgent: 'codex' } },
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
      name: 'the default project is opened like any other',
      seed: { unusable: { scratch: 'the directory is the home directory' } },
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
      seed: { deps: { autoAvailable: false } },
      event: dm('auto: fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.autoUnavailable()),
      ],
    },
    {
      name: 'a machine without automatic mode says nothing about it to a task that does not ask for it',
      seed: { deps: { autoAvailable: false } },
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
      seed: { deps: { autoAvailable: untyped('yes') } },
      event: dm('auto: fix the tests'),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.autoUnavailable()),
      ],
    },
    {
      name: 'files that came with the text are dropped, and the thread is told after the receipt',
      event: dm('fix the tests', { subtype: 'file_share', hasFiles: true }),
      expect: [
        begun(started(DM_TOP, 'fix the tests'), prompt),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.attachmentsIgnored()),
      ],
    },
    {
      name: 'a task that asked for auto and came with files is told both, in that order',
      seed: { deps: { autoAvailable: false } },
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
      const on = world();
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
      const typed: { text: string; deps?: Partial<BridgeDeps>; directives: string }[] = [
        { text: 'fix the tests', directives: '["claude","scratch","ask"]' },
        // Spelled out or left to the defaults, and in any order: the same choices are the same text.
        { text: 'claude: ask: [scratch] fix the tests', directives: '["claude","scratch","ask"]' },
        { text: '[scratch] ask: claude: fix the tests', directives: '["claude","scratch","ask"]' },
        { text: 'bookmarks: auto: codex: fix the tests', directives: '["codex","bookmarks","auto"]' },
        { text: 'fix the tests', deps: { defaultAgent: 'codex' }, directives: '["codex","scratch","ask"]' },
        // The mode is the one the session begins in, whatever the message asked for.
        {
          text: 'auto: fix the tests',
          deps: { autoAvailable: false },
          directives: '["claude","scratch","ask"]',
        },
      ];
      for (const { text, deps, directives } of typed) {
        const on = world(deps === undefined ? {} : { deps });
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
    const on = world({ deps: { autoAvailable: false } });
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
        const on = world();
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
        const on = world();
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
        const on = world();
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
    const on = world();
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
    const on = world();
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

  describe('of a message that began a task and waits for a slot', () => {
    /** A machine whose slots are all taken, after the owner typed `text` as a direct message. */
    async function waitingFor(text: string, deps: Partial<BridgeDeps> = {}): Promise<World> {
      const on = world({ deps });
      on.sessions.queues = true;
      const acts = await handled(on, dm(text));
      assert.equal(acts.filter((entry) => entry.op === 'begin').length, 1, 'a session is begun');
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
      const on = world();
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

  const seed = (): Seed => ({
    sessions: [session(SESSION, DM_THREAD, { phase: 'waiting_approval' })],
    approvals: APPROVALS,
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

  /** Every button, with the choice it stands for on an approval or what it hands to a session. */
  const BUTTONS: readonly { actionId: string; choice?: ApprovalChoice; input?: OwnerInput }[] = [
    { actionId: ACTIONS.approve, choice: 'approve' },
    { actionId: ACTIONS.deny, choice: 'deny' },
    { actionId: ACTIONS.approveAndAuto, choice: 'approve_auto' },
    { actionId: ACTIONS.stop, input: STOP },
    { actionId: ACTIONS.setAuto, input: { type: 'set_mode', mode: 'auto', announce: false } },
    { actionId: ACTIONS.setAsk, input: { type: 'set_mode', mode: 'ask', announce: false } },
    { actionId: ACTIONS.resume, input: { type: 'resume' } },
    { actionId: ACTIONS.startFresh, input: { type: 'fresh' } },
    { actionId: 'session.unknown' },
    { actionId: 'constructor' },
  ];

  /** What the value of a button names: approvals that are open, decided or unknown, a session, nothing. */
  const TARGETS = [...APPROVALS.map((record) => record.id), 'ap-unknown', SESSION, 's-unknown', ''] as const;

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
  ];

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
      return where.thread === undefined ? [claim] : [claim, saidCard(where.thread, notices.noSession())];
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
                // No click starts a task or reaches an agent as text, and the value of a button
                // goes nowhere but into the name of the approval it decides.
                for (const entry of acts) {
                  assert.notEqual(entry.op, 'begin', label);
                  if (entry.op !== 'deliver') continue;
                  assert.notEqual(entry.input.type, 'message', label);
                  assert.equal(entry.sessionId, SESSION, label);
                  const { approvalId, ...rest } = { approvalId: undefined, ...entry.input };
                  if (value !== '') assert.equal(JSON.stringify(rest).includes(value), false, label);
                  if (approvalId !== undefined) assert.equal(approvalId, value, label);
                }
              }
            }
          }
          if (counts) {
            assert.deepEqual([...outcomes].sort(), ['claim', 'claim deliver', 'claim post', 'claim update']);
          }
        },
      );
    }
  }

  it('has a button in the table for every action the bridge posts', () => {
    const tabled = new Set(BUTTONS.map((button) => button.actionId));
    for (const actionId of Object.values(ACTIONS)) assert.ok(tabled.has(actionId), actionId);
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

// ----------------------------------------------------------------------------- guarantees

describe('bridge: guarantees', () => {
  const NEW_TS = sentAgo(900);
  const fresh: MessageRef = { channel: DM, ts: NEW_TS };

  /** A machine on which every event of `sound()` leads to something. */
  const lively = (): Seed => ({
    sessions: [
      session('s-dm', DM_THREAD, {
        phase: 'waiting_approval',
        waiting: [{ id: TS, text: 'one more thing' }],
      }),
      session('s-ch', CHANNEL_THREAD, { phase: 'running' }),
    ],
    approvals: [approval('ap-open', 's-dm')],
  });

  /** Events of the owner that the bridge acts on, one for every way through it. */
  function sound(): { name: string; event: Inbound }[] {
    return [
      { name: 'a new task', event: dm('fix the tests', { ref: fresh }) },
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
      {
        name: 'an edit of a waiting message',
        event: dm('something else', { threadTs: ROOT_TS, subtype: 'message_changed' }),
      },
      {
        name: 'a deletion of a waiting message',
        event: dm('', { threadTs: ROOT_TS, subtype: 'message_deleted' }),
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
      const first = on.bridge.handle(dm('fix the tests', { ref: fresh }));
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
    'reads who the owner is and who it is itself when an event arrives, not when it is created',
    QUICK,
    async () => {
      const owner = { teamId: TEAM, ownerUserId: OWNER, appId: '' };
      const on = world({ deps: { owner, selfUserId: '' } });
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
    }
    on.outbox.assertClean();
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
        if (stands !== 'authorized') {
          assert.deepEqual(on.memory.writes, [], label);
          for (const entry of on.acts()) {
            assert.ok(entry.op === 'deliver' && entry.input.type === 'retract', `${label}: ${entry.op}`);
          }
        }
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
    'keeps every guarantee over sequences of events, while sessions come and messages wait (seeded)',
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
        /** What the owner typed so far, for replies, edits and deletions; the message that waits from the start is one. */
        const typed: InboundMessage[] = [dm('one more thing', { threadTs: ROOT_TS })];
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

        const message = (): InboundMessage => {
          const ts = roll.chance(0.1) ? lateStamp() : stamp();
          const threads = on.sessions.list().map((record) => record.thread);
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
        const press = (): InboundAction => {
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
          const journalBefore = on.journal.length;
          const writesBefore = on.memory.writes.length;
          const loggedBefore = on.logger.lines.length;

          let taken: Promise<void> | undefined;
          assert.doesNotThrow(() => {
            taken = on.bridge.handle(untyped(event));
          }, label);
          await assert.doesNotReject(taken ?? Promise.reject(new Error('handle returned no promise')), label);

          // `handle` has done everything the event leads to when it returns.
          const acts = on.journal.slice(journalBefore).filter((entry) => entry.op !== 'read');
          const handedOver = acts.filter(
            (entry) => entry.op === 'begin' || (entry.op === 'deliver' && entry.input.type === 'message'),
          );
          if (sound) {
            const errors = on.logger.lines.slice(loggedBefore).filter((line) => line.level === 'error');
            assert.deepEqual(errors, [], label);
          }

          // Nothing is stored, posted or handed on for an event that is refused, except a retraction.
          if (stands === 'refused') {
            assert.equal(on.journal.length, journalBefore, label);
            met.refused += 1;
          }
          if (stands !== 'authorized') {
            assert.equal(on.memory.writes.length, writesBefore, label);
            for (const entry of acts) {
              assert.ok(entry.op === 'deliver' && entry.input.type === 'retract', `${label}: ${entry.op}`);
              // Only a message that was waiting in the session of its thread is taken back.
              const held = before.get(entry.sessionId)?.waiting.map((waiting) => waiting.id) ?? [];
              assert.ok(held.includes(entry.input.messageId), label);
              assert.equal(entry.input.messageId, (event as InboundMessage).ref.ts, label);
              met.retracted += 1;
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
            // At most one session gets the message, with the receipt and without a command in it.
            assert.ok(handedOver.length <= 1, label);
            const receipts = acts.filter((entry) => entry.op === 'react');
            assert.deepEqual(receipts, handedOver.length === 1 ? [receipt(authorized.ref)] : [], label);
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
            continue;
          }

          // A click reaches a session only for an open approval of that session, or from a
          // message in that session's thread, and never as text.
          assert.equal(handedOver.length, 0, label);
          for (const entry of acts) {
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
        assert.deepEqual([...receipts].sort(), ids.map((id) => `message:${id}`).sort(), label);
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
    'hands no command and no blank text to a session, in whatever it is wrapped (seeded)',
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
        for (const handed of textsHandedOver(acts)) {
          handedOver += 1;
          assert.doesNotMatch(handed, NOT_FOR_AN_AGENT, `seed ${seed}: ${JSON.stringify(text)}`);
          assert.equal(parseCommand(handed), undefined, `seed ${seed}: ${JSON.stringify(text)}`);
        }
        // A message that is handed to a session gets the receipt, and no other message does.
        assert.equal(
          acts.filter((entry) => entry.op === 'react').length,
          textsHandedOver(acts).length,
          `seed ${seed}`,
        );
      }
      assert.ok(handedOver > 100, `${handedOver} texts were handed to a session`);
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
      ...(await handled(on, dm('fix the tests', { ref: fresh }))),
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
        const on = world({ sessions: twoSessions() });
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
        dm('fix the tests', { ref: first }),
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
