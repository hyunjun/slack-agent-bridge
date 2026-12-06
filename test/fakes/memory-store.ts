/**
 * An in-memory `Store` for tests of the core, with a record of every write and a way to make
 * calls fail.
 *
 * ## What it promises
 *
 * The `Store` port as `ports.ts` words it, with the behaviour of the real store
 * (`adapters/store-file.ts`):
 *
 * - Every change is written before the call that made it returns. Writing here means that the
 *   change becomes part of what a restart finds; `writes` lists the writes. A change made outside
 *   a batch is a write of its own.
 * - All changes of an outermost `batch` are one write, made when it returns, or none: when its
 *   function throws, or the write fails, the store is as it was before the batch and the error
 *   is thrown on. An inner batch whose function throws takes back its own changes only, and the
 *   batch around it goes on when it catches the error.
 * - A change is seen by every read from the moment it is made, inside a batch too.
 * - Records go in and come out as deep copies, exactly as a restart would read them back: an
 *   optional field that is `undefined` is dropped.
 * - Lists keep the order in which records were first put. Replacing a record keeps its place; a
 *   record put again after its removal goes to the end.
 * - A call that changes nothing writes nothing: the removal of an id the store does not hold, a
 *   value set to what it is, a claim of a key that was seen (unless it forgets older keys), a
 *   batch without a change. A record that is put again as it is counts as a change.
 * - `claim` is true once for a key and false afterwards, for `dedupeTtlMs` (a day unless the test
 *   says otherwise): a later claim forgets the keys that are older than that, and the write that
 *   comes of it lists them. `findSessionByThread` gives the session of the thread that was
 *   created last, and `findChoiceByThread` the task that waits for its project there and was
 *   made last.
 * - `reopened()` plays a restart: a new store that holds exactly what was last written, or what
 *   was written when any number of the writes had been made, for a crash at that point.
 *
 * ## Where it is deliberately strict
 *
 * - A record a restart could not read back is refused with a `TypeError` and changes nothing: an
 *   unknown or a missing field, a value of the wrong kind, a number that is not finite, a process
 *   group below 2, a state, a choice, an agent or a mode this version does not know. The types
 *   rule these out; a cast, a spread or a record that came from somewhere else does not.
 * - Nothing fails by itself. `failNext` makes the next call of one method throw, a read as well
 *   as a change, and for `batch` the write at its end.
 */

import { z } from 'zod';

import type { ApprovalRecord, ChoiceRecord, SessionRecord, ThreadRef } from '../../src/core/types.ts';
import type { Clock, PendingPost, Store } from '../../src/ports.ts';

/** How long a claimed key is remembered unless the test says otherwise: a day, as in the real store. */
export const CLAIM_MEMORY_MS = 24 * 60 * 60 * 1000;

/** The methods of `Store`, for `failNext`. */
export type StoreMethod = keyof Store;

/**
 * One change to the store. `key` is the id of the record, or the key of the claim or of the
 * value. A record is given as it was stored.
 */
export type StoreChange =
  /** A key was claimed. `at` is the time it is remembered from. */
  | { op: 'claim'; key: string; at: number }
  /** A claimed key was forgotten because it had become older than the store remembers. */
  | { op: 'forgetClaim'; key: string }
  | { op: 'putSession'; key: string; record: SessionRecord }
  | { op: 'removeSession'; key: string }
  | { op: 'putApproval'; key: string; record: ApprovalRecord }
  | { op: 'removeApproval'; key: string }
  | { op: 'putPendingPost'; key: string; post: PendingPost }
  | { op: 'removePendingPost'; key: string }
  | { op: 'putChoice'; key: string; record: ChoiceRecord }
  | { op: 'removeChoice'; key: string }
  | { op: 'setValue'; key: string; value: string };

/** One write: everything that reached the place a restart reads from in one go. */
export type StoreWrite = {
  /** Position among the writes of this store, starting at 1. */
  seq: number;
  /** What the write changed, in the order the changes were made. */
  changes: readonly StoreChange[];
};

/** Settings of a `MemoryStore`. */
export type MemoryStoreOptions = {
  /** How long a claimed key is remembered. `CLAIM_MEMORY_MS` by default. */
  dedupeTtlMs?: number;
};

// ----------------------------------------------------------------------------- what can be stored

const messageRefSchema = z.strictObject({ channel: z.string(), ts: z.string() });
const threadRefSchema = z.strictObject({ channel: z.string(), threadTs: z.string() });
const postTargetSchema = z.strictObject({ channel: z.string(), threadTs: z.string().optional() });

const buttonSchema = z.strictObject({
  actionId: z.string(),
  value: z.string(),
  label: z.string(),
  style: z.enum(['primary', 'danger']).optional(),
  confirm: z
    .strictObject({ title: z.string(), text: z.string(), confirm: z.string(), deny: z.string() })
    .optional(),
});

const cardSchema = z.strictObject({
  fallback: z.string(),
  header: z.string().optional(),
  lines: z.array(z.string()),
  code: z.string().optional(),
  buttons: z.array(buttonSchema).optional(),
});

const markdownSchema = z.strictObject({ kind: z.literal('markdown'), text: z.string() });
const cardMessageSchema = z.strictObject({ kind: z.literal('card'), card: cardSchema });
const fileSchema = z.strictObject({
  kind: z.literal('file'),
  file: z.strictObject({ name: z.string(), content: z.string(), title: z.string().optional() }),
});

const outgoingSchema = z.discriminatedUnion('kind', [markdownSchema, cardMessageSchema]);
const sendableSchema = z.discriminatedUnion('kind', [markdownSchema, cardMessageSchema, fileSchema]);

const sessionSchema = z.strictObject({
  id: z.string(),
  thread: threadRefSchema,
  agent: z.enum(['claude', 'codex']),
  project: z.string().optional(),
  cwd: z.string(),
  mode: z.enum(['ask', 'auto']),
  phase: z.enum(['queued', 'starting', 'running', 'waiting_approval', 'idle', 'dormant', 'failed']),
  agentSessionId: z.string().optional(),
  title: z.string(),
  waiting: z.array(
    z.strictObject({
      id: z.string(),
      text: z.string(),
      directives: z.string().optional(),
      continuation: z.literal(true).optional(),
    }),
  ),
  controlTs: z.string().optional(),
  activityTs: z.string().optional(),
  turnOpen: z.boolean().optional(),
  createdAt: z.number(),
  activeAt: z.number(),
  // A group below 2 is never stored: signalling group 0 or 1 would hit the bridge or everything.
  processGroups: z.array(z.number().int().min(2)),
  processGroupsAt: z.number().optional(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
});

const approvalSchema = z.strictObject({
  id: z.string(),
  sessionId: z.string(),
  requestId: z.string(),
  subjectHash: z.string(),
  summary: z.string(),
  offers: z.array(z.enum(['approve', 'deny', 'approve_auto'])),
  message: messageRefSchema.optional(),
  state: z.enum(['pending', 'approved', 'allowed', 'denied', 'superseded', 'expired', 'cancelled']),
  createdAt: z.number(),
  resolvedAt: z.number().optional(),
  rule: z.string().optional(),
});

const pendingPostSchema = z.strictObject({
  id: z.string(),
  to: postTargetSchema,
  item: sendableSchema,
  replaces: messageRefSchema.optional(),
  alternatives: z.array(outgoingSchema).optional(),
  sessionId: z.string().optional(),
  createdAt: z.number(),
});

/** A task that waits for the owner to choose its project. */
const choiceSchema = z.strictObject({
  id: z.string(),
  thread: threadRefSchema,
  message: z.strictObject({ id: z.string(), text: z.string() }),
  agent: z.enum(['claude', 'codex']).optional(),
  mode: z.enum(['ask', 'auto']).optional(),
  offered: z.array(z.string()),
  card: messageRefSchema.optional(),
  createdAt: z.number(),
});

const claimSchema = z.strictObject({ key: z.string(), at: z.number() });
const valueSchema = z.strictObject({ key: z.string(), value: z.string() });

type DeepRequired<T> = T extends readonly (infer Item)[]
  ? DeepRequired<Item>[]
  : T extends object
    ? { [Key in keyof T]-?: DeepRequired<T[Key]> }
    : T;

/** `true` only while a schema has exactly the fields of a shared type, nested and optional ones included. */
type Mirrors<Schema extends z.ZodType, Shared> = [DeepRequired<z.output<Schema>>] extends [
  DeepRequired<Shared>,
]
  ? [DeepRequired<Shared>] extends [DeepRequired<z.output<Schema>>]
    ? true
    : false
  : false;

type Assert<Proof extends true> = Proof;

/**
 * Compile-time guard: a field added to a record type in `types.ts` or `ports.ts` fails the type
 * check here until this fake knows it, instead of being refused, or dropped, in every test.
 */
type _RecordsMirrorSharedTypes = [
  Assert<Mirrors<typeof sessionSchema, SessionRecord>>,
  Assert<Mirrors<typeof approvalSchema, ApprovalRecord>>,
  Assert<Mirrors<typeof pendingPostSchema, PendingPost>>,
  Assert<Mirrors<typeof choiceSchema, ChoiceRecord>>,
];

/**
 * The value exactly as a restart would read it back: a deep copy that went through JSON and the
 * schema, frozen. Throws for anything a restart would refuse or change, such as `NaN` or an
 * unknown field.
 */
function storable<Schema extends z.ZodType>(schema: Schema, value: unknown, what: string): z.output<Schema> {
  const json = JSON.stringify(value);
  const result = schema.safeParse(json === undefined ? undefined : JSON.parse(json));
  if (!result.success) {
    throw new TypeError(`refusing to store an invalid ${what}: ${z.prettifyError(result.error)}`);
  }
  return deepFreeze(result.data);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ----------------------------------------------------------------------------- state

/** Everything the store holds. The records in it are frozen, so two states can share them. */
type State = {
  claims: Map<string, number>;
  sessions: Map<string, SessionRecord>;
  approvals: Map<string, ApprovalRecord>;
  pendingPosts: Map<string, PendingPost>;
  values: Map<string, string>;
  choices: Map<string, ChoiceRecord>;
};

function emptyState(): State {
  return {
    claims: new Map(),
    sessions: new Map(),
    approvals: new Map(),
    pendingPosts: new Map(),
    values: new Map(),
    choices: new Map(),
  };
}

function copyState(state: State): State {
  return {
    claims: new Map(state.claims),
    sessions: new Map(state.sessions),
    approvals: new Map(state.approvals),
    pendingPosts: new Map(state.pendingPosts),
    values: new Map(state.values),
    choices: new Map(state.choices),
  };
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

// ----------------------------------------------------------------------------- the store

/** A `Store` that lives in memory and tells a test what was written, in which write, and when. */
export class MemoryStore implements Store {
  /**
   * Every write, oldest first, each with the changes it carried: a change made outside a batch
   * alone, the changes of an outermost batch together. A call that failed, a batch that was
   * taken back and a call that changed nothing are not in it.
   */
  readonly writes: StoreWrite[] = [];

  readonly #clock: Pick<Clock, 'now'>;
  readonly #dedupeTtlMs: number;
  readonly #failures = new Map<StoreMethod, Error[]>();
  /** What every read sees: what was written, and on top of it the changes of the batch in progress. */
  #shown: State = emptyState();
  /**
   * What a restart would have found after each write: first what the store began with, then one
   * entry for every write. The last entry is what a restart finds now. No entry is ever changed.
   */
  #written: State[] = [emptyState()];
  /** The changes of the batch in progress, which are not written yet. */
  #unwritten: StoreChange[] = [];
  /** How many batches are open, one inside the other. */
  #depth = 0;

  /**
   * @param clock Tells `claim` how old its keys are; only `now()` is used.
   * @param options Throws when `dedupeTtlMs` is not a positive number of milliseconds.
   */
  constructor(clock: Pick<Clock, 'now'>, options: MemoryStoreOptions = {}) {
    const ttl = options.dedupeTtlMs ?? CLAIM_MEMORY_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new RangeError('MemoryStore: dedupeTtlMs must be a positive number of milliseconds');
    }
    this.#clock = clock;
    this.#dedupeTtlMs = ttl;
  }

  // --------------------------------------------------------------------------- for tests

  /**
   * Make the next call of `method` throw `error`. Several calls queue up, each for one call.
   *
   * A call that changes the store throws before it changes anything. Inside a batch the error
   * leaves the batch's function like any other, so the batch fails as a whole unless the function
   * catches it. For `batch` the next outermost batch runs its function to the end and then
   * throws, as when the write at its end fails: none of its changes is kept. A batch that changed
   * nothing throws as well, although the real store has nothing to write then and cannot fail:
   * queue the failure right before the batch that is to lose its changes.
   *
   * @param error What is thrown; an error that names the method by default.
   */
  failNext(method: StoreMethod, error: Error = new Error(`MemoryStore: ${method} failed`)): void {
    const queue = this.#failures.get(method) ?? [];
    queue.push(error);
    this.#failures.set(method, queue);
  }

  /**
   * A new store that holds exactly what was last written, as the process that starts after a
   * crash finds it. Called while a batch is in progress, it holds nothing of that batch. The new
   * store has the clock and the settings of this one, an empty list of writes and no failure
   * waiting, and from then on the two share nothing.
   *
   * @param afterWrites Plays a crash at an earlier point: the new store holds what was written
   *   when that many of `writes` had been made, and nothing of the later ones. Zero is what this
   *   store began with. By default all of them.
   * @throws when `afterWrites` is not a whole number from zero to the number of writes.
   */
  reopened(afterWrites: number = this.writes.length): MemoryStore {
    const found = Number.isInteger(afterWrites) ? this.#written[afterWrites] : undefined;
    if (found === undefined) {
      throw new RangeError(
        `MemoryStore.reopened: afterWrites must be a whole number from 0 to ${this.writes.length}, got ${afterWrites}`,
      );
    }
    const next = new MemoryStore(this.#clock, { dedupeTtlMs: this.#dedupeTtlMs });
    next.#written = [copyState(found)];
    next.#shown = copyState(found);
    return next;
  }

  // --------------------------------------------------------------------------- Store

  batch<T>(fn: () => T): T {
    const outermost = this.#depth === 0;
    // Taken when the call is made: a batch inside this one must not use the failure up.
    const writeFailure = outermost ? this.#failures.get('batch')?.shift() : undefined;
    const before = copyState(this.#shown);
    const changesBefore = this.#unwritten.length;
    this.#depth += 1;
    let result: T;
    try {
      result = fn();
      if (writeFailure !== undefined) throw writeFailure;
    } catch (error) {
      this.#shown = before;
      this.#unwritten.length = changesBefore;
      throw error;
    } finally {
      this.#depth -= 1;
    }
    if (outermost) this.#write();
    return result;
  }

  claim(key: string, at: number): boolean {
    this.#failIfTold('claim');
    const entry = storable(claimSchema, { key, at }, 'claim');
    const now = this.#now();
    const forgotten: string[] = [];
    for (const [seenKey, seenAt] of this.#shown.claims) {
      if (seenAt < now - this.#dedupeTtlMs) forgotten.push(seenKey);
    }
    const first = !this.#shown.claims.has(entry.key) || forgotten.includes(entry.key);
    // Never dated before the moment the store saw it, so that a time from another timeline (a
    // chat timestamp in seconds, a delivery that arrives late) cannot shorten the memory.
    const date = Math.max(entry.at, now);
    const changes: StoreChange[] = forgotten.map((seenKey) => ({ op: 'forgetClaim', key: seenKey }));
    if (first) changes.push({ op: 'claim', key: entry.key, at: date });
    this.#change(changes, (state) => {
      for (const seenKey of forgotten) state.claims.delete(seenKey);
      if (first) state.claims.set(entry.key, date);
    });
    return first;
  }

  getSession(id: string): SessionRecord | undefined {
    this.#failIfTold('getSession');
    return structuredClone(this.#shown.sessions.get(id));
  }

  findSessionByThread(thread: ThreadRef): SessionRecord | undefined {
    this.#failIfTold('findSessionByThread');
    let latest: SessionRecord | undefined;
    for (const session of this.#shown.sessions.values()) {
      if (!sameThread(session.thread, thread)) continue;
      if (latest === undefined || session.createdAt >= latest.createdAt) latest = session;
    }
    return structuredClone(latest);
  }

  listSessions(): SessionRecord[] {
    this.#failIfTold('listSessions');
    return structuredClone([...this.#shown.sessions.values()]);
  }

  putSession(record: SessionRecord): void {
    this.#failIfTold('putSession');
    const stored = storable(sessionSchema, record, 'session record');
    this.#change([{ op: 'putSession', key: stored.id, record: stored }], (state) => {
      state.sessions.set(stored.id, stored);
    });
  }

  removeSession(id: string): void {
    this.#failIfTold('removeSession');
    if (!this.#shown.sessions.has(id)) return;
    this.#change([{ op: 'removeSession', key: id }], (state) => {
      state.sessions.delete(id);
    });
  }

  getApproval(id: string): ApprovalRecord | undefined {
    this.#failIfTold('getApproval');
    return structuredClone(this.#shown.approvals.get(id));
  }

  listApprovals(): ApprovalRecord[] {
    this.#failIfTold('listApprovals');
    return structuredClone([...this.#shown.approvals.values()]);
  }

  putApproval(record: ApprovalRecord): void {
    this.#failIfTold('putApproval');
    const stored = storable(approvalSchema, record, 'approval record');
    this.#change([{ op: 'putApproval', key: stored.id, record: stored }], (state) => {
      state.approvals.set(stored.id, stored);
    });
  }

  removeApproval(id: string): void {
    this.#failIfTold('removeApproval');
    if (!this.#shown.approvals.has(id)) return;
    this.#change([{ op: 'removeApproval', key: id }], (state) => {
      state.approvals.delete(id);
    });
  }

  listPendingPosts(): PendingPost[] {
    this.#failIfTold('listPendingPosts');
    return structuredClone([...this.#shown.pendingPosts.values()]);
  }

  putPendingPost(post: PendingPost): void {
    this.#failIfTold('putPendingPost');
    const stored = storable(pendingPostSchema, post, 'pending post');
    this.#change([{ op: 'putPendingPost', key: stored.id, post: stored }], (state) => {
      state.pendingPosts.set(stored.id, stored);
    });
  }

  removePendingPost(id: string): void {
    this.#failIfTold('removePendingPost');
    if (!this.#shown.pendingPosts.has(id)) return;
    this.#change([{ op: 'removePendingPost', key: id }], (state) => {
      state.pendingPosts.delete(id);
    });
  }

  getChoice(id: string): ChoiceRecord | undefined {
    this.#failIfTold('getChoice');
    return structuredClone(this.#shown.choices.get(id));
  }

  findChoiceByThread(thread: ThreadRef): ChoiceRecord | undefined {
    this.#failIfTold('findChoiceByThread');
    let latest: ChoiceRecord | undefined;
    for (const choice of this.#shown.choices.values()) {
      if (!sameThread(choice.thread, thread)) continue;
      if (latest === undefined || choice.createdAt >= latest.createdAt) latest = choice;
    }
    return structuredClone(latest);
  }

  listChoices(): ChoiceRecord[] {
    this.#failIfTold('listChoices');
    return structuredClone([...this.#shown.choices.values()]);
  }

  putChoice(record: ChoiceRecord): void {
    this.#failIfTold('putChoice');
    const stored = storable(choiceSchema, record, 'choice record');
    this.#change([{ op: 'putChoice', key: stored.id, record: stored }], (state) => {
      state.choices.set(stored.id, stored);
    });
  }

  removeChoice(id: string): void {
    this.#failIfTold('removeChoice');
    if (!this.#shown.choices.has(id)) return;
    this.#change([{ op: 'removeChoice', key: id }], (state) => {
      state.choices.delete(id);
    });
  }

  getValue(key: string): string | undefined {
    this.#failIfTold('getValue');
    return this.#shown.values.get(key);
  }

  setValue(key: string, value: string): void {
    this.#failIfTold('setValue');
    const entry = storable(valueSchema, { key, value }, 'value');
    if (this.#shown.values.get(entry.key) === entry.value) return;
    this.#change([{ op: 'setValue', key: entry.key, value: entry.value }], (state) => {
      state.values.set(entry.key, entry.value);
    });
  }

  // --------------------------------------------------------------------------- internals

  /** Throw the failure a test queued for `method`, if one waits. */
  #failIfTold(method: StoreMethod): void {
    const failure = this.#failures.get(method)?.shift();
    if (failure !== undefined) throw failure;
  }

  /** The clock's present. A clock without a usable time must not decide what is forgotten. */
  #now(): number {
    const now = this.#clock.now();
    if (!Number.isFinite(now))
      throw new RangeError(`MemoryStore: the clock reported ${now} instead of a time`);
    return now;
  }

  /** Make changes: inside a batch they join the batch, outside they are a write of their own. */
  #change(changes: StoreChange[], apply: (state: State) => void): void {
    if (changes.length === 0) return;
    apply(this.#shown);
    this.#unwritten.push(...changes);
    if (this.#depth === 0) this.#write();
  }

  /** Write what was changed since the last write, as one. */
  #write(): void {
    if (this.#unwritten.length === 0) return;
    this.#written.push(copyState(this.#shown));
    this.writes.push(deepFreeze({ seq: this.writes.length + 1, changes: this.#unwritten }));
    this.#unwritten = [];
  }
}
