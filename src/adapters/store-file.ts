/**
 * Durable state behind the `Store` port: one JSON snapshot per machine.
 *
 * State lives in memory. With a file, every mutation writes the whole snapshot to a temporary file in
 * the same directory, flushes it and renames it over the target before the call returns. The
 * mutations of a `batch` are written together instead, as one snapshot, when the outermost batch
 * returns. A crash therefore loses at most the mutation or the batch in flight, as a whole, and never
 * leaves a half-written file. Without a file the same class is the in-memory store that tests use.
 *
 * The file is read when the store is opened, and by `inspectStateFile`. Neither ever waits for it:
 * what stands in its place and is no regular file (a named pipe, a device, a socket) is refused
 * before anything is read from it.
 */

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { z } from 'zod';

import { NotRegularFileError, readRegularFile } from '../config.ts';
import type { ApprovalRecord, ChoiceRecord, SessionRecord, ThreadRef } from '../core/types.ts';
import type { Clock, PendingPost, Store } from '../ports.ts';

/**
 * Version of the snapshot layout this build reads and writes. Raise it together with a migration
 * whenever a snapshot that a released build wrote under the current version would no longer load.
 * A field that may be absent and a further value of a state need neither: every snapshot of the
 * version stays valid. The list of the tasks that wait for their project (`choices`) is such a
 * field: a snapshot without it holds none.
 */
export const SCHEMA_VERSION = 1;

/** How long a claimed key is remembered when the caller does not say: 24 hours. */
export const DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

/** Options of `createStore`. */
export type StoreOptions = {
  /** Snapshot file. Absent means the state is kept in memory only. */
  file?: string;
  /** Tells `claim` how old its entries are; tests inject a fake. */
  clock: Clock;
  /** How long a claimed key is remembered. Defaults to `DEFAULT_DEDUPE_TTL_MS`. */
  dedupeTtlMs?: number;
};

/**
 * Upgrades a snapshot by exactly one schema version. Pure: it returns a new value and never changes
 * its argument. The runner stamps the new `schemaVersion`, so a step only reshapes the data.
 */
export type Migration = (snapshot: Readonly<Record<string, unknown>>) => Record<string, unknown>;

/**
 * Thrown when the snapshot file cannot be read, understood or written. The bridge never falls back to
 * empty state on its own, because that would forget sessions and approvals.
 */
export class StateFileError extends Error {
  /** The snapshot file the error is about. */
  readonly file: string;

  constructor(file: string, problem: string, options?: ErrorOptions) {
    super(`state file ${file} ${problem}`, options);
    this.name = 'StateFileError';
    this.file = file;
  }
}

// ----------------------------------------------------------------------------- snapshot layout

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

/** Text shared as a file. */
const fileSchema = z.strictObject({
  kind: z.literal('file'),
  file: z.strictObject({ name: z.string(), content: z.string(), title: z.string().optional() }),
});

/** A message. The alternatives of a pending post are messages, never a file. */
const outgoingSchema = z.discriminatedUnion('kind', [markdownSchema, cardMessageSchema]);

/** What a pending post sends: a message, or text shared as a file. */
const sendableSchema = z.discriminatedUnion('kind', [markdownSchema, cardMessageSchema, fileSchema]);

/** A message of the owner that was accepted and waits for an agent. */
const ownerMessageSchema = z.strictObject({
  id: z.string(),
  text: z.string(),
  directives: z.string().optional(),
  // The mark of the message the continue button makes (`OwnerMessage.continuation`): `true` or absent.
  continuation: z.literal(true).optional(),
});

/**
 * A process group the bridge may later signal. Signalling group 0 hits the daemon's own group and
 * group 1 hits every process of the account, so neither is ever stored or loaded.
 */
const processGroupSchema = z.number().int().min(2);

/**
 * When the process groups of a session were read, in epoch milliseconds. After a crash a group is
 * removed only when one of its processes started before this time, so a value that is not a finite
 * number, which would put every process before it or none, is never stored or loaded.
 */
const processGroupsAtSchema = z.number();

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
  waiting: z.array(ownerMessageSchema),
  controlTs: z.string().optional(),
  activityTs: z.string().optional(),
  turnOpen: z.boolean().optional(),
  createdAt: z.number(),
  activeAt: z.number(),
  processGroups: z.array(processGroupSchema),
  processGroupsAt: processGroupsAtSchema.optional(),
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
  // The message as a session will be handed it: its id and its text, and nothing it chose.
  message: z.strictObject({ id: z.string(), text: z.string() }),
  agent: z.enum(['claude', 'codex']).optional(),
  mode: z.enum(['ask', 'auto']).optional(),
  offered: z.array(z.string()),
  card: messageRefSchema.optional(),
  createdAt: z.number(),
});

const claimSchema = z.strictObject({ key: z.string(), at: z.number() });
const valueSchema = z.strictObject({ key: z.string(), value: z.string() });

const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  claims: z.array(claimSchema),
  sessions: z.array(sessionSchema),
  approvals: z.array(approvalSchema),
  pendingPosts: z.array(pendingPostSchema),
  values: z.array(valueSchema),
  // Absent in a snapshot that holds no such task: a build that does not know the list writes
  // none, and reads only a snapshot without it.
  choices: z.array(choiceSchema).optional(),
});

type Snapshot = z.output<typeof snapshotSchema>;

type DeepRequired<T> = T extends readonly (infer Item)[]
  ? DeepRequired<Item>[]
  : T extends object
    ? { [Key in keyof T]-?: DeepRequired<T[Key]> }
    : T;

/** `true` only while a schema has exactly the keys of a shared type, nested and optional ones included. */
type Mirrors<Schema extends z.ZodType, Shared> = [DeepRequired<z.output<Schema>>] extends [
  DeepRequired<Shared>,
]
  ? [DeepRequired<Shared>] extends [DeepRequired<z.output<Schema>>]
    ? true
    : false
  : false;

type Assert<Proof extends true> = Proof;

/**
 * Compile-time guard: a field added to a shared record type without a matching schema change fails
 * `tsc` here instead of producing a snapshot the next start cannot load. `SCHEMA_VERSION` says when
 * such a change also needs a migration.
 */
type _SnapshotMirrorsSharedTypes = [
  Assert<Mirrors<typeof sessionSchema, SessionRecord>>,
  Assert<Mirrors<typeof approvalSchema, ApprovalRecord>>,
  Assert<Mirrors<typeof pendingPostSchema, PendingPost>>,
  Assert<Mirrors<typeof choiceSchema, ChoiceRecord>>,
];

// ----------------------------------------------------------------------------- migrations

/**
 * One entry per version step: `MIGRATIONS[n]` turns a version `n` snapshot into version `n + 1`.
 * Empty while version 1 is the only layout.
 */
const MIGRATIONS: Readonly<Record<number, Migration>> = {};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Bring a parsed snapshot of any older version up to `target`, one version step at a time.
 * A snapshot that is already at `target` is returned as it is. The argument is never modified.
 *
 * Throws when the snapshot has no usable version, is newer than `target`, or a step is missing.
 * The message is a clause without a subject (`has no valid schemaVersion`); the caller puts the
 * file name in front of it.
 */
export function migrateSnapshot(
  raw: unknown,
  migrations: Readonly<Record<number, Migration>> = MIGRATIONS,
  target: number = SCHEMA_VERSION,
): Record<string, unknown> {
  if (!isPlainObject(raw)) throw new Error('is not a JSON object');
  const found = raw.schemaVersion;
  if (typeof found !== 'number' || !Number.isInteger(found) || found < 1) {
    throw new Error('has no valid schemaVersion');
  }
  if (found > target) {
    throw new Error(
      `was written by a newer version of the bridge (schema ${found}; this version reads up to ${target})`,
    );
  }
  let snapshot = raw;
  for (let version = found; version < target; version += 1) {
    const step = migrations[version];
    if (step === undefined) throw new Error(`cannot be upgraded: no migration from schema ${version}`);
    snapshot = { ...step(snapshot), schemaVersion: version + 1 };
  }
  return snapshot;
}

// ----------------------------------------------------------------------------- state

type State = {
  readonly claims: ReadonlyMap<string, number>;
  readonly sessions: ReadonlyMap<string, SessionRecord>;
  readonly approvals: ReadonlyMap<string, ApprovalRecord>;
  readonly pendingPosts: ReadonlyMap<string, PendingPost>;
  readonly values: ReadonlyMap<string, string>;
  readonly choices: ReadonlyMap<string, ChoiceRecord>;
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

/** Index pairs by key, keeping their order. A repeated key means the file was edited or damaged. */
function indexUnique<Value>(what: string, pairs: readonly (readonly [string, Value])[]): Map<string, Value> {
  const index = new Map<string, Value>();
  for (const [key, value] of pairs) {
    if (index.has(key)) throw new Error(`holds two ${what} entries with the same key`);
    index.set(key, value);
  }
  return index;
}

function byId<Entry extends { id: string }>(entry: Entry): readonly [string, Entry] {
  return [entry.id, entry];
}

function stateFromSnapshot(snapshot: Snapshot): State {
  return {
    claims: indexUnique(
      'claims',
      snapshot.claims.map((entry) => [entry.key, entry.at] as const),
    ),
    sessions: indexUnique('sessions', snapshot.sessions.map(byId)),
    approvals: indexUnique('approvals', snapshot.approvals.map(byId)),
    pendingPosts: indexUnique('pendingPosts', snapshot.pendingPosts.map(byId)),
    values: indexUnique(
      'values',
      snapshot.values.map((entry) => [entry.key, entry.value] as const),
    ),
    choices: indexUnique('choices', (snapshot.choices ?? []).map(byId)),
  };
}

function snapshotFromState(state: State): Snapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    claims: [...state.claims].map(([key, at]) => ({ key, at })),
    sessions: [...state.sessions.values()],
    approvals: [...state.approvals.values()],
    pendingPosts: [...state.pendingPosts.values()],
    values: [...state.values].map(([key, value]) => ({ key, value })),
    // Written only while a task waits for its project: see `snapshotSchema`.
    ...(state.choices.size > 0 ? { choices: [...state.choices.values()] } : {}),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The value exactly as a restart would read it back: a deep copy that went through JSON and the
 * snapshot schema. Throws for anything a reload would reject or change, such as `NaN` or unknown keys.
 */
function storable<Schema extends z.ZodType>(schema: Schema, value: unknown, what: string): z.output<Schema> {
  const json = JSON.stringify(value);
  const result = schema.safeParse(json === undefined ? undefined : JSON.parse(json));
  if (!result.success) {
    throw new TypeError(`refusing to store an invalid ${what}: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

// ----------------------------------------------------------------------------- file

/**
 * The text of the snapshot file, or undefined when there is no file. It never waits for the file:
 * what is no regular file is refused before anything is read from it.
 */
function readIfPresent(file: string): string | undefined {
  try {
    return readRegularFile(file);
  } catch (error) {
    if (error instanceof NotRegularFileError) {
      throw new StateFileError(file, 'is not a regular file', { cause: error });
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StateFileError(file, `cannot be read: ${messageOf(error)}`, { cause: error });
  }
}

function parseJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new StateFileError(file, 'is not valid JSON; restore a backup or move the file away', {
      cause: error,
    });
  }
}

/** The state a snapshot file's text holds; anything unreadable or unknown throws. */
function stateFromText(file: string, text: string): State {
  const raw = parseJson(file, text);
  try {
    const parsed = snapshotSchema.safeParse(migrateSnapshot(raw));
    if (!parsed.success) {
      throw new Error(`does not match schema ${SCHEMA_VERSION}: ${z.prettifyError(parsed.error)}`);
    }
    return stateFromSnapshot(parsed.data);
  } catch (error) {
    throw new StateFileError(file, messageOf(error), { cause: error });
  }
}

/** Read the snapshot. A missing file is empty state; anything unreadable or unknown throws. */
function loadState(file: string): State {
  const text = readIfPresent(file);
  return text === undefined ? emptyState() : stateFromText(file, text);
}

/** What a snapshot file holds, as much as a process that is not the daemon needs to know. */
export type StateSummary = {
  /** False when there is no file: the daemon would start with empty state. */
  exists: boolean;
  /** How many sessions the file holds in each phase. A phase without a session is left out. */
  sessions: Partial<Record<SessionRecord['phase'], number>>;
  /** Approvals that still wait for the owner. */
  pendingApprovals: number;
  /** Messages that are still to be sent. */
  pendingPosts: number;
};

/**
 * Read a snapshot file the way the daemon will at its next start, and say what it holds.
 *
 * Guarantees: nothing is written, created or locked, so it is safe while a daemon uses the file
 * (a snapshot is replaced by a rename, never changed in place). It accepts exactly the files
 * `createStore` starts from. And it never waits for the file: what is no regular file is refused
 * before anything is read from it, as `createStore` refuses it.
 *
 * @throws StateFileError when the daemon could not start from the file, with the same message.
 */
export function inspectStateFile(file: string): StateSummary {
  const text = readIfPresent(file);
  const state = text === undefined ? emptyState() : stateFromText(file, text);
  const sessions: StateSummary['sessions'] = {};
  for (const record of state.sessions.values()) {
    sessions[record.phase] = (sessions[record.phase] ?? 0) + 1;
  }
  let pendingApprovals = 0;
  for (const record of state.approvals.values()) {
    if (record.state === 'pending') pendingApprovals += 1;
  }
  return { exists: text !== undefined, sessions, pendingApprovals, pendingPosts: state.pendingPosts.size };
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the caller is already reporting the failure that matters.
  }
}

/** Create `path` with mode 0600 and return only after its content reached the disk. */
function writeFlushed(path: string, text: string): void {
  // Exclusive create: never write through a link or into a file somebody else made.
  const fd = openSync(path, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Flush a directory entry so a completed rename survives a power loss. Never throws: the new file
 * is in place when this is called, and a caller that saw an error would take the write for failed.
 */
function flushDirectory(directory: string): void {
  try {
    const fd = openSync(directory, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some file systems cannot flush a directory. The new file is complete either way.
  }
}

/**
 * Replace the snapshot file atomically. On failure the old file is untouched and no temp file
 * remains; nothing fails once the new file is in place.
 */
function writeState(file: string, state: State): void {
  const directory = dirname(file);
  const temp = `${file}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // A writer that crashed mid-write may have left its temp file behind.
    rmSync(temp, { force: true });
    writeFlushed(temp, `${JSON.stringify(snapshotFromState(state))}\n`);
    renameSync(temp, file);
  } catch (error) {
    removeQuietly(temp);
    throw new StateFileError(file, `cannot be written: ${messageOf(error)}`, { cause: error });
  }
  flushDirectory(directory);
}

// ----------------------------------------------------------------------------- store

function copy<Value>(value: Value): Value {
  return structuredClone(value);
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/** A copy of `index` without `key`, in the same order. Undefined when the key is not there. */
function without<Value>(index: ReadonlyMap<string, Value>, key: string): Map<string, Value> | undefined {
  if (!index.has(key)) return undefined;
  const rest = new Map(index);
  rest.delete(key);
  return rest;
}

class SnapshotStore implements Store {
  readonly #file: string | undefined;
  readonly #clock: Clock;
  readonly #dedupeTtlMs: number;
  /**
   * What every read sees. Replaced as a whole and never edited in place, so an earlier state can be
   * put back by keeping a reference to it. Outside a batch it is what the file holds; inside one it
   * is ahead of the file by the changes the batch has made so far.
   */
  #state: State;
  /** How many `batch` calls are running, one inside the other. */
  #batches = 0;

  constructor(options: StoreOptions) {
    const ttl = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new RangeError('dedupeTtlMs must be a positive number of milliseconds');
    }
    this.#file = options.file;
    this.#clock = options.clock;
    this.#dedupeTtlMs = ttl;
    this.#state = options.file === undefined ? emptyState() : loadState(options.file);
  }

  batch<T>(fn: () => T): T {
    const before = this.#state;
    this.#batches += 1;
    try {
      const result = fn();
      // Only the outermost batch writes, and only when something changed.
      if (this.#batches === 1 && this.#state !== before) this.#persist(this.#state);
      return result;
    } catch (error) {
      // Whether `fn` threw or the write failed: nothing this batch changed is kept.
      this.#state = before;
      throw error;
    } finally {
      this.#batches -= 1;
    }
  }

  /**
   * Adopt a change. Outside a batch it is persisted first, and a failed write throws and leaves
   * memory exactly as it was. Inside a batch it stays in memory until the outermost batch returns.
   */
  #commit(change: Partial<State>): void {
    const next: State = { ...this.#state, ...change };
    if (this.#batches === 0) this.#persist(next);
    this.#state = next;
  }

  /** Put `state` on disk as one snapshot. Nothing to do for a store without a file. */
  #persist(state: State): void {
    if (this.#file !== undefined) writeState(this.#file, state);
  }

  claim(key: string, at: number): boolean {
    const entry = storable(claimSchema, { key, at }, 'claim');
    const now = this.#now();
    const oldest = now - this.#dedupeTtlMs;
    const claims = new Map<string, number>();
    for (const [seenKey, seenAt] of this.#state.claims) {
      if (seenAt >= oldest) claims.set(seenKey, seenAt);
    }
    const first = !claims.has(entry.key);
    // Never dated before the moment the store saw it: an `at` from another timeline (a chat
    // timestamp in seconds, a delivery that arrives late) would otherwise be pruned by the next
    // call and let the same message through twice.
    if (first) claims.set(entry.key, Math.max(entry.at, now));
    if (first || claims.size !== this.#state.claims.size) this.#commit({ claims });
    return first;
  }

  /** The clock's present. A clock without a usable time must not decide what is forgotten. */
  #now(): number {
    const now = this.#clock.now();
    if (!Number.isFinite(now)) throw new RangeError(`the clock reported ${now} instead of a time`);
    return now;
  }

  getSession(id: string): SessionRecord | undefined {
    return copy(this.#state.sessions.get(id));
  }

  findSessionByThread(thread: ThreadRef): SessionRecord | undefined {
    let latest: SessionRecord | undefined;
    for (const session of this.#state.sessions.values()) {
      if (!sameThread(session.thread, thread)) continue;
      if (latest === undefined || session.createdAt >= latest.createdAt) latest = session;
    }
    return copy(latest);
  }

  listSessions(): SessionRecord[] {
    return copy([...this.#state.sessions.values()]);
  }

  putSession(record: SessionRecord): void {
    const stored = storable(sessionSchema, record, 'session record');
    this.#commit({ sessions: new Map(this.#state.sessions).set(stored.id, stored) });
  }

  removeSession(id: string): void {
    const sessions = without(this.#state.sessions, id);
    if (sessions !== undefined) this.#commit({ sessions });
  }

  getApproval(id: string): ApprovalRecord | undefined {
    return copy(this.#state.approvals.get(id));
  }

  listApprovals(): ApprovalRecord[] {
    return copy([...this.#state.approvals.values()]);
  }

  putApproval(record: ApprovalRecord): void {
    const stored = storable(approvalSchema, record, 'approval record');
    this.#commit({ approvals: new Map(this.#state.approvals).set(stored.id, stored) });
  }

  removeApproval(id: string): void {
    const approvals = without(this.#state.approvals, id);
    if (approvals !== undefined) this.#commit({ approvals });
  }

  listPendingPosts(): PendingPost[] {
    return copy([...this.#state.pendingPosts.values()]);
  }

  putPendingPost(post: PendingPost): void {
    const stored = storable(pendingPostSchema, post, 'pending post');
    this.#commit({ pendingPosts: new Map(this.#state.pendingPosts).set(stored.id, stored) });
  }

  removePendingPost(id: string): void {
    const pendingPosts = without(this.#state.pendingPosts, id);
    if (pendingPosts !== undefined) this.#commit({ pendingPosts });
  }

  getChoice(id: string): ChoiceRecord | undefined {
    return copy(this.#state.choices.get(id));
  }

  findChoiceByThread(thread: ThreadRef): ChoiceRecord | undefined {
    let latest: ChoiceRecord | undefined;
    for (const choice of this.#state.choices.values()) {
      if (!sameThread(choice.thread, thread)) continue;
      if (latest === undefined || choice.createdAt >= latest.createdAt) latest = choice;
    }
    return copy(latest);
  }

  listChoices(): ChoiceRecord[] {
    return copy([...this.#state.choices.values()]);
  }

  putChoice(record: ChoiceRecord): void {
    const stored = storable(choiceSchema, record, 'choice record');
    this.#commit({ choices: new Map(this.#state.choices).set(stored.id, stored) });
  }

  removeChoice(id: string): void {
    const choices = without(this.#state.choices, id);
    if (choices !== undefined) this.#commit({ choices });
  }

  getValue(key: string): string | undefined {
    return this.#state.values.get(key);
  }

  setValue(key: string, value: string): void {
    const entry = storable(valueSchema, { key, value }, 'value');
    if (this.#state.values.get(entry.key) === entry.value) return;
    this.#commit({ values: new Map(this.#state.values).set(entry.key, entry.value) });
  }
}

/**
 * Open the bridge's durable state.
 *
 * With `file`, the snapshot is loaded now and rewritten atomically (temp file, flush, rename; mode
 * 0600, parent directory created with 0700) before each mutating call returns, or once for all the
 * mutations of a batch; a failed write throws and changes nothing. A missing file is empty state. A
 * file that is damaged, fails validation or was written by a newer version throws `StateFileError`
 * instead of starting empty. So does what stands in the place of the file and cannot be read: a
 * directory, a file the account may not open, and what is no regular file (a named pipe, a
 * device, a socket). The last is never waited for: it is refused before anything is read from it.
 *
 * Guarantees of the returned store:
 * - `batch` runs its function at once and returns what the function returned. What the function
 *   changes is seen by every read from the moment of the change and reaches the file as one
 *   snapshot, written once, when the outermost batch returns: after a crash the file holds all of
 *   it or none. A batch in which no call changed anything writes nothing. Only what the function
 *   changes before it returns belongs to the batch; the store does not wait for a promise.
 * - When the function of a batch throws, the store is put back as it was when that batch began and
 *   the error is thrown on. A function that catches the error of a batch it called goes on without
 *   the changes of that batch and keeps its own. When the write fails, the store is as it was
 *   before the outermost batch, in memory and in the file, and the `StateFileError` is thrown.
 * - `claim` is true once per key and false for at least `dedupeTtlMs` afterwards. A key is dated
 *   `at` or the clock's present, whichever is later, and forgotten on a later call once that lies
 *   more than `dedupeTtlMs` in the past, so the set stays bounded. `at` is meant to be epoch
 *   milliseconds on the clock's timeline; a value from another timeline cannot shorten the memory,
 *   and one ahead of the clock lengthens it by that much. A clock that reports no finite time makes
 *   `claim` throw without forgetting anything.
 * - Records go in and come out as deep copies, identical to what a restart would read back. A
 *   record a restart would refuse (a non-finite number, an unknown key, a process group below 2,
 *   a waiting message without a text, an offer that is not a choice, a pending post that sends
 *   neither a message nor a file, a task that waits for its project without the message it began
 *   with or with an agent or a mode this version does not know) is refused with a `TypeError`
 *   and changes nothing, inside a batch as outside one.
 * - Lists keep insertion order, also across a restart; replacing a record keeps its position. For
 *   the pending posts this is the order in which they are sent again after a restart.
 * - `removeSession`, `removeApproval`, `removePendingPost` and `removeChoice` delete one record by
 *   id and are on disk before they return, like every other mutation outside a batch. Removing an
 *   id the store does not hold does nothing and writes nothing. A record put again after its
 *   removal goes to the end of its list.
 * - `findSessionByThread` returns the most recently created session of that thread that is still
 *   stored, and `findChoiceByThread` the most recently created task that waits for its project
 *   there.
 * - The tasks that wait for their project are kept across a restart like every other record. A
 *   snapshot that holds none is written without their list, so that a build that does not know
 *   the list reads it, and a snapshot without the list is loaded as one that holds none.
 */
export function createStore(options: StoreOptions): Store {
  return new SnapshotStore(options);
}
