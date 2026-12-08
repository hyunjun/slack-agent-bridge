/**
 * The time a message was sent, as the rule about late messages reads it (`LATE_MS` in `bridge.ts`).
 *
 * A chat service may name its messages by ids that are no time. Its adapter then says when a
 * message was sent (`InboundMessage.sentAt`, milliseconds since the epoch). The promise behind
 * this file: the bridge goes by that time and never by the id of such a message, so the message
 * is late exactly when it was sent more than `LATE_MS` before it arrives; a `sentAt` that is
 * there and is no finite number never shows that a message is fresh; nothing of that time is
 * kept or handed on; a message that is dropped before the rule about late messages is dropped
 * whatever it says about its time; and a message that says nothing about when it was sent is
 * read by its timestamp.
 *
 * Whether the id of a message is a time, the chat profile says (`ChatProfile.messageIdIsTime`),
 * and the bridge is told (`BridgeDeps.messageIdIsTime`). A bridge that is told nothing goes by
 * Slack's chat profile, where it is one: that is the bridge of every test here that names
 * nothing else, and what such a bridge does with an id that is no time is what an adapter that
 * forgets `sentAt` would meet under Slack's chat profile. Where the bridge is told that the id
 * is no time, it reads no id as a time, whatever the id looks like: a new message that does not
 * say when it was sent counts as late, as one whose `sentAt` is no finite number does.
 *
 * The world, the events and the expectations are those of `bridge.test.ts`, as far as these
 * tests need them. The store is the memory store itself: its `writes` say what the bridge stored.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SlackPayload } from '../../src/adapters/slack-text.ts';
import { toInboundMessage } from '../../src/adapters/slack-text.ts';
import type { Bridge, BridgeDeps, Projects } from '../../src/core/bridge.ts';
import { createBridge, LATE_MS, OWNER_DM_KEY, RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions } from '../../src/core/outbox.ts';
import { cardMessage, notices } from '../../src/core/render.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  AgentKind,
  ApprovalRecord,
  Card,
  ChoiceRecord,
  Inbound,
  InboundMessage,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { Logger, PostTarget } from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { CounterIds } from '../fakes/ids.ts';
import type { StoreChange } from '../fakes/memory-store.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- who and where

const TEAM = 'T0000000003';
const OWNER = 'U0000000001';
/** The user of this machine's bot. */
const SELF = 'U0000000002';
const STRANGER = 'U0000000008';
const APP = 'A0000000005';
const SELF_BOT_ID = 'B0000000006';
const DM = 'D0000000004';
const CHANNEL = 'C0000000002';
const MACHINE = 'testbox';
const NOW = CLOCK_EPOCH_MS;

/** No test here waits for anything but the event loop, so one that takes this long hangs. */
const QUICK = { timeout: 20_000 };

// The ids of the messages are written as a chat service writes them whose id is no time: 17 to
// 20 digits and, for a message inside a thread, the id of the thread and the id of the message
// joined by a colon. Taken for a chat timestamp, the first is a time far ahead of every clock
// and the second is no time at all.

/** The first message of a thread that holds a session: the thread is named by it. */
const ROOT_ID = '100000000000000001';
/** The message under test, at top level. */
const ID = '100000000000000002';
/** The message under test, as a reply in the thread that holds a session. */
const REPLY_ID = `${ROOT_ID}:100000000000000003`;
/** Ids of 17, 18, 19 and 20 digits, made from the id of the message under test. */
const DIGITS: readonly string[] = [ID.slice(0, -1), ID, `${ID}0`, `${ID}00`];

/** The chat timestamp of a message that was sent `agoMs` before the clock's start. */
function sentAgo(agoMs: number): string {
  return ((NOW - agoMs) / 1000).toFixed(6);
}

/** The time `agoMs` before the clock's start as an adapter says it: in milliseconds since the epoch. */
function timeAgo(agoMs: number): number {
  return NOW - agoMs;
}

const DM_THREAD: ThreadRef = { channel: DM, threadTs: ROOT_ID };
/** The direct message under test, and the thread it starts when it stands at top level. */
const DM_MESSAGE: MessageRef = { channel: DM, ts: ID };
const DM_TOP: ThreadRef = { channel: DM, threadTs: ID };
const CHANNEL_MESSAGE: MessageRef = { channel: CHANNEL, ts: ID };
const CHANNEL_TOP: ThreadRef = { channel: CHANNEL, threadTs: ID };
/** The message under test as a reply in the direct-message thread that holds a session. */
const REPLY: MessageRef = { channel: DM, ts: REPLY_ID };

const ME = `<@${SELF}>`;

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

/** One thing the bridge handed to the session runner or to the outbox, in the order it happened. */
type Entry =
  /** A call the bridge has no business making. */
  | { op: 'other'; what: string }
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

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/**
 * A session runner that records what it is handed and does the least a runner does: it knows the
 * sessions a test gave it, refuses a second session in a thread, and takes inputs for the sessions
 * it knows.
 */
class RecordingSessions implements Sessions {
  readonly #journal: Entry[];
  readonly #records = new Map<string, SessionRecord>();

  constructor(journal: Entry[], records: readonly SessionRecord[]) {
    this.#journal = journal;
    for (const record of records) this.#records.set(record.id, structuredClone(record));
  }

  begin(record: SessionRecord, message: OwnerMessage): void {
    this.#journal.push({ op: 'begin', record: structuredClone(record), message: structuredClone(message) });
    if (this.#records.has(record.id) || this.#inThread(record.thread) !== undefined) {
      throw new Error('a session with this id or in this thread exists');
    }
    this.#records.set(record.id, structuredClone(record));
  }

  deliver(sessionId: string, input: OwnerInput): boolean {
    const taken = this.#records.has(sessionId);
    this.#journal.push({ op: 'deliver', sessionId, input: structuredClone(input), taken });
    return taken;
  }

  find(thread: ThreadRef): SessionRecord | undefined {
    return structuredClone(this.#inThread(thread));
  }

  get(sessionId: string): SessionRecord | undefined {
    return structuredClone(this.#records.get(sessionId));
  }

  list(): SessionRecord[] {
    return structuredClone([...this.#records.values()]);
  }

  approval(): ApprovalRecord | undefined {
    return undefined;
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

  #inThread(thread: ThreadRef): SessionRecord | undefined {
    return [...this.#records.values()].find((record) => sameThread(record.thread, thread));
  }
}

/** Where the recording outbox says the message of its `nth` post is, counted from one. */
function postedAt(channel: string, nth: number): MessageRef {
  return { channel, ts: String(100_000_000_000_000_100n + BigInt(nth)) };
}

/** An outbox that records what it is handed and sends nothing. */
class RecordingOutbox implements Outbox {
  readonly #journal: Entry[];
  #posts = 0;

  constructor(journal: Entry[]) {
    this.#journal = journal;
  }

  post(to: PostTarget, message: Outgoing, options?: PostOptions): Promise<Delivery> {
    this.#journal.push({ op: 'post', to: structuredClone(to), message: structuredClone(message), options });
    this.#posts += 1;
    return Promise.resolve({ ok: true, ref: postedAt(to.channel, this.#posts) });
  }

  update(ref: MessageRef, message: Outgoing, thread?: PostTarget, options?: UpdateOptions): Promise<boolean> {
    this.#journal.push({
      op: 'update',
      ref: structuredClone(ref),
      message: structuredClone(message),
      thread,
      options,
    });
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
}

type LogLine = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

class RecordingLogger implements Logger {
  readonly lines: LogLine[] = [];

  info(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'info', message, fields });
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'warn', message, fields });
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.lines.push({ level: 'error', message, fields });
  }
}

/** The projects of the test machine. */
function projectsOf(aliases: readonly string[] = ALIASES): Projects {
  return {
    aliases,
    defaultAlias: 'scratch',
    open(alias: string): { cwd: string } {
      const cwd = Object.hasOwn(DIRECTORIES, alias) ? DIRECTORIES[alias] : undefined;
      if (cwd === undefined) throw new Error('no such project');
      return { cwd };
    },
  };
}

type Seed = {
  sessions?: readonly SessionRecord[];
  /** The projects of the machine: `scratch` and `bookmarks` unless a test says otherwise. */
  aliases?: readonly string[];
  /**
   * What the bridge is told of the id of a message (`BridgeDeps.messageIdIsTime`), where a test
   * names it: `true`, `false`, or a value the type forbids. A world that names none tells the
   * bridge nothing.
   */
  idIsTime?: unknown;
};

/** What a bridge is told under a chat profile whose message id is no time. */
const NO_TIME: Seed = { idIsTime: false };

type World = {
  bridge: Bridge;
  clock: ManualClock;
  /** The store: its `writes` say what the bridge stored. */
  memory: MemoryStore;
  logger: RecordingLogger;
  /** Everything the bridge handed to the session runner and to the outbox since it was created. */
  journal: Entry[];
};

function world(seed: Seed = {}): World {
  const journal: Entry[] = [];
  const clock = new ManualClock();
  const memory = new MemoryStore(clock);
  const logger = new RecordingLogger();
  const deps: BridgeDeps = {
    owner: { teamId: TEAM, ownerUserId: OWNER, appId: APP },
    selfUserId: SELF,
    machine: MACHINE,
    sessions: new RecordingSessions(journal, seed.sessions ?? []),
    outbox: new RecordingOutbox(journal),
    store: memory,
    clock,
    ids: new CounterIds(),
    logger,
    projects: projectsOf(seed.aliases),
    agents: ['claude', 'codex'],
    defaultAgent: 'claude',
    autoAvailable: true,
    approvalTtlMs: TTL,
    ...('idIsTime' in seed ? { messageIdIsTime: untyped<boolean>(seed.idIsTime) } : {}),
  };
  return { bridge: createBridge(deps), clock, memory, logger, journal };
}

/**
 * Hand events to the bridge one after the other and return what it handed on. None of them may
 * end in an error line: `handle` catches whatever goes wrong inside it, so a step that fails
 * halfway shows nowhere else.
 */
async function handled(on: World, ...events: Inbound[]): Promise<Entry[]> {
  for (const event of events) await on.bridge.handle(event);
  await settle();
  assert.deepEqual(
    on.logger.lines.filter((line) => line.level === 'error'),
    [],
    'no event ends in an error',
  );
  return [...on.journal];
}

/** Every change the store wrote since its bridge was created, in the order they were written. */
function stored(on: World): StoreChange[] {
  return on.memory.writes.flatMap((write) => [...write.changes]);
}

/** Whether the bridge began a session. */
function carriedOut(acts: readonly Entry[]): boolean {
  return acts.some((entry) => entry.op === 'begin');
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

/** A session in the direct-message thread in which the reply under test waits for a slot. */
function holdsReply(): SessionRecord {
  return session('s-dm', DM_THREAD, { phase: 'queued', waiting: [{ id: REPLY_ID, text: 'one more thing' }] });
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
    ref: { channel: DM, ts: ID },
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
  return dm(text, { ref: { channel: CHANNEL, ts: ID }, surface: 'channel', ...over });
}

/** A reply of the owner in the direct-message thread that holds a session. */
function reply(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return dm(text, { ref: { channel: DM, ts: REPLY_ID }, threadTs: ROOT_ID, ...over });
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

const claimed = (ref: MessageRef): StoreChange => ({
  op: 'claim',
  key: `message:${ref.channel}:${ref.ts}`,
  at: NOW,
});
const keptConversation = (channel: string): StoreChange => ({
  op: 'setValue',
  key: OWNER_DM_KEY,
  value: channel,
});
/** What the store writes for a message the bridge acts on, on a machine that has seen no direct message before. */
const taken = (event: InboundMessage): StoreChange[] =>
  event.surface === 'dm' ? [claimed(event.ref), keptConversation(event.ref.channel)] : [claimed(event.ref)];

const begun = (record: SessionRecord, message: OwnerMessage): Entry => ({ op: 'begin', record, message });
const delivered = (sessionId: string, input: OwnerInput): Entry => ({
  op: 'deliver',
  sessionId,
  input,
  taken: true,
});
const saidCard = (thread: ThreadRef, card: Card): Entry => ({
  op: 'post',
  to: { channel: thread.channel, threadTs: thread.threadTs },
  message: cardMessage(card),
  options: undefined,
});
const receipt = (ref: MessageRef): Entry => ({ op: 'react', ref, emoji: RECEIPT_EMOJI });
/** What a message that came late leads to: its thread is told, once. */
const toldLate = (thread: ThreadRef): Entry[] => [saidCard(thread, notices.arrivedLate())];
/** What an edit or a deletion of the reply that waits leads to: the session is told to drop it. */
const tookReplyBack = (): Entry[] => [delivered('s-dm', { type: 'retract', messageId: REPLY_ID })];

// ----------------------------------------------------------------------------- a time of its own

describe('bridge: a message that says when it was sent', () => {
  type Row = {
    name: string;
    /** The message, sent at `sentAt`. Its id is no time. */
    event(sentAt: number): InboundMessage;
    /** Where it is answered. */
    thread: ThreadRef;
    /** What the bridge hands on for it when it did not come late. */
    carriedOut: Entry[];
  };

  const rows: Row[] = [
    {
      name: 'a new task',
      event: (sentAt) => dm('[scratch] fix the tests', { sentAt }),
      thread: DM_TOP,
      carriedOut: [
        begun(started(DM_TOP, 'fix the tests'), { id: ID, text: 'fix the tests', directives: DEFAULTS }),
        receipt(DM_MESSAGE),
      ],
    },
    {
      name: 'a new task in a channel',
      event: (sentAt) => inChannel(`${ME} [bookmarks] run the build`, { sentAt }),
      thread: CHANNEL_TOP,
      carriedOut: [
        begun(started(CHANNEL_TOP, 'run the build', { project: 'bookmarks', cwd: '/w/bookmarks' }), {
          id: ID,
          text: 'run the build',
          directives: chose('claude', 'bookmarks', 'ask'),
        }),
        receipt(CHANNEL_MESSAGE),
      ],
    },
    {
      name: 'a reply to a session',
      event: (sentAt) => reply('one more thing', { sentAt }),
      thread: DM_THREAD,
      carriedOut: [
        delivered('s-dm', { type: 'message', message: { id: REPLY_ID, text: 'one more thing' } }),
        receipt(REPLY),
      ],
    },
    {
      name: 'a stop in the thread of a session',
      event: (sentAt) => reply('!stop', { sentAt }),
      thread: DM_THREAD,
      carriedOut: [delivered('s-dm', { type: 'stop', reason: 'owner' })],
    },
    {
      name: 'a stop of everything',
      event: (sentAt) => dm('!stop all', { sentAt }),
      thread: DM_TOP,
      carriedOut: [
        delivered('s-dm', { type: 'stop', reason: 'owner' }),
        saidCard(DM_TOP, notices.stoppedAll(1)),
      ],
    },
    {
      name: 'a question that changes nothing',
      event: (sentAt) => reply('!mode', { sentAt }),
      thread: DM_THREAD,
      carriedOut: [saidCard(DM_THREAD, notices.modeIs('ask'))],
    },
    {
      name: 'a message with files',
      event: (sentAt) => dm('[scratch] look at this', { subtype: 'file_share', hasFiles: true, sentAt }),
      thread: DM_TOP,
      carriedOut: [
        begun(started(DM_TOP, 'look at this'), { id: ID, text: 'look at this', directives: DEFAULTS }),
        receipt(DM_MESSAGE),
        saidCard(DM_TOP, notices.attachmentsIgnored()),
      ],
    },
  ];

  /** A machine on which every message of the rows leads to something. */
  const machine = (): Seed => ({ sessions: [session('s-dm', DM_THREAD, { phase: 'running' })] });

  for (const row of rows) {
    it(
      `claims ${row.name} that was sent more than LATE_MS ago, tells its thread once, and does not carry it out`,
      QUICK,
      async () => {
        const on = world(machine());
        const late = row.event(timeAgo(LATE_MS + 1));
        assert.deepEqual(await handled(on, late), toldLate(row.thread));
        assert.deepEqual(stored(on), taken(late));
        // Delivered again, it is a message that was seen before.
        assert.deepEqual(await handled(on, late, late), toldLate(row.thread));
        assert.deepEqual(stored(on), taken(late));
      },
    );

    it(
      `carries out ${row.name} that was sent a moment ago, and keeps and hands on nothing of that time`,
      QUICK,
      async () => {
        const on = world(machine());
        const fresh = row.event(timeAgo(1_000));
        assert.deepEqual(await handled(on, fresh), row.carriedOut);
        assert.deepEqual(stored(on), taken(fresh));
      },
    );
  }

  for (const row of rows) {
    it(
      `goes by that time for ${row.name} under a chat profile whose message id is no time, and takes one that does not say it for late`,
      QUICK,
      async () => {
        const seed = (): Seed => ({ ...machine(), ...NO_TIME });
        const late = row.event(timeAgo(LATE_MS + 1));
        const tooLate = world(seed());
        assert.deepEqual(await handled(tooLate, late), toldLate(row.thread));
        assert.deepEqual(stored(tooLate), taken(late));

        const fresh = row.event(timeAgo(1_000));
        const inTime = world(seed());
        assert.deepEqual(await handled(inTime, fresh), row.carriedOut);
        assert.deepEqual(stored(inTime), taken(fresh));

        // It is claimed and its thread is told once, as for any message that came late.
        const silent = row.event(untyped<number>(undefined));
        const on = world(seed());
        assert.deepEqual(await handled(on, silent), toldLate(row.thread));
        assert.deepEqual(stored(on), taken(silent));
        assert.deepEqual(await handled(on, silent, silent), toldLate(row.thread));
        assert.deepEqual(stored(on), taken(silent));
      },
    );
  }

  it('says nothing about a late message that is not for this bot, and stores nothing', QUICK, async () => {
    const on = world(machine());
    assert.deepEqual(await handled(on, inChannel('fix the tests', { sentAt: timeAgo(LATE_MS + 1) })), []);
    assert.deepEqual(on.memory.writes, []);
  });

  it(
    'keeps a task that waits for its project as it is kept without that time: the record names none',
    QUICK,
    async () => {
      const on = world();
      await handled(on, dm('fix the tests', { sentAt: timeAgo(1_000) }));
      const records = stored(on).flatMap((change) => (change.op === 'putChoice' ? [change.record] : []));
      const waiting: ChoiceRecord = {
        id: 'choice-1',
        thread: DM_TOP,
        message: { id: ID, text: 'fix the tests' },
        offered: ['scratch', 'bookmarks'],
        createdAt: NOW,
      };
      assert.deepEqual(records[0], waiting);
    },
  );

  it(
    'carries out a message that was sent exactly LATE_MS ago, and not one that was sent a millisecond earlier',
    QUICK,
    async () => {
      const ages: [number, boolean][] = [
        [0, true],
        [LATE_MS - 1, true],
        [LATE_MS, true],
        [LATE_MS + 1, false],
        [LATE_MS * 10, false],
        // Sent at the epoch, which is the time zero, and a millisecond before it.
        [NOW, false],
        [NOW + 1, false],
      ];
      for (const [age, expected] of ages) {
        const on = world({ aliases: ALONE });
        const acts = await handled(on, dm('fix the tests', { sentAt: timeAgo(age) }));
        assert.equal(carriedOut(acts), expected, `sent ${age} ms ago`);
      }
    },
  );

  it('counts a part of a millisecond: a time is any finite number, whole or not', QUICK, async () => {
    const ages: [number, boolean][] = [
      [1_000.25, true],
      [LATE_MS - 0.5, true],
      [LATE_MS + 0.5, false],
    ];
    for (const [age, expected] of ages) {
      const on = world({ aliases: ALONE });
      const sentAt = timeAgo(age);
      assert.equal(Number.isInteger(sentAt), false);
      const acts = await handled(on, dm('fix the tests', { sentAt }));
      assert.equal(carriedOut(acts), expected, `sent ${age} ms ago`);
    }
  });

  it('goes by the clock at the moment the message arrives', QUICK, async () => {
    const on = world({ aliases: ALONE });
    on.clock.advance(LATE_MS - 1_000);
    await on.bridge.handle(dm('fix the tests', { sentAt: timeAgo(1_000) }));
    on.clock.advance(1);
    const second: MessageRef = { channel: DM, ts: '100000000000000004' };
    await on.bridge.handle(dm('fix the docs', { ref: second, sentAt: timeAgo(999) }));
    const late: MessageRef = { channel: DM, ts: '100000000000000005' };
    await on.bridge.handle(dm('fix the build', { ref: late, sentAt: timeAgo(1_001) }));
    const texts = on.journal.flatMap((entry) => (entry.op === 'begin' ? [entry.message.text] : []));
    assert.deepEqual(texts, ['fix the tests', 'fix the docs']);
    assert.deepEqual(on.journal.at(-1), saidCard({ channel: DM, threadTs: late.ts }, notices.arrivedLate()));
  });

  it(
    'carries out a message that was sent at a time ahead of this machine’s clock, however far',
    QUICK,
    async () => {
      const ahead = [1, 5_000, LATE_MS * 1_000_000].map((ms) => timeAgo(-ms));
      for (const sentAt of [...ahead, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]) {
        const on = world({ aliases: ALONE });
        const acts = await handled(on, dm('fix the tests', { sentAt }));
        assert.equal(carriedOut(acts), true, `sent at ${sentAt}`);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the time and the id

describe('bridge: the time of a message, by what it says and what its id reads as', () => {
  /** What a time leads to: a message that is `fresh` is carried out, one that is `late` is told so. */
  type Verdict = 'fresh' | 'late';

  /** What a message may say about when it was sent, and what that leads to. */
  const said: [string, unknown, Verdict][] = [
    ['a moment ago', timeAgo(1_000), 'fresh'],
    ['exactly LATE_MS ago', timeAgo(LATE_MS), 'fresh'],
    ['a millisecond more than LATE_MS ago', timeAgo(LATE_MS + 1), 'late'],
    ['long ago', timeAgo(LATE_MS * 10), 'late'],
    ['a time ahead of the clock', timeAgo(-5_000), 'fresh'],
    ['zero', 0, 'late'],
    ['a time before the epoch', -1, 'late'],
    ['NaN', Number.NaN, 'late'],
    ['Infinity', Number.POSITIVE_INFINITY, 'late'],
    ['-Infinity', Number.NEGATIVE_INFINITY, 'late'],
    ['the digits of a moment ago', String(timeAgo(1_000)), 'late'],
    ['null', null, 'late'],
    ['an empty object', {}, 'late'],
  ];

  /** Ids by what each reads as when it is taken for a chat timestamp, and what that leads to. */
  const ids: [string, string, Verdict][] = [
    ['a time a moment ago', sentAgo(1_000), 'fresh'],
    ['a time long ago', sentAgo(LATE_MS * 10), 'late'],
    ...DIGITS.map((id): [string, string, Verdict] => [
      `a time far ahead of the clock, as an id of ${id.length} digits does`,
      id,
      'fresh',
    ]),
    ['no time, as two such ids joined by a colon do', REPLY_ID, 'late'],
    ['no time at all', 'yesterday', 'late'],
  ];

  it('meets an id of every length from 17 to 20 digits', () => {
    assert.deepEqual(
      DIGITS.map((id) => id.length),
      [17, 18, 19, 20],
    );
  });

  for (const [reads, ts, byId] of ids) {
    it(
      `goes by what the message says, and by its id only where it says nothing, for an id that reads as ${reads}`,
      QUICK,
      async () => {
        const ref: MessageRef = { channel: DM, ts };
        const top: ThreadRef = { channel: DM, threadTs: ts };
        /** What the bridge hands on for the message when it did not come late. */
        const carried: Entry[] = [
          begun(started(top, 'fix the tests'), { id: ts, text: 'fix the tests', directives: DEFAULTS }),
          receipt(ref),
        ];
        const cases: [string, Partial<InboundMessage>, Verdict][] = [
          ['nothing', {}, byId],
          ['undefined', { sentAt: undefined }, byId],
          ...said.map(([name, sentAt, verdict]): [string, Partial<InboundMessage>, Verdict] => [
            name,
            { sentAt: untyped<number>(sentAt) },
            verdict,
          ]),
        ];
        for (const [name, over, verdict] of cases) {
          const on = world({ aliases: ALONE });
          const event = dm('fix the tests', { ref, ...over });
          const label = `a message that says ${name}`;
          assert.deepEqual(await handled(on, event), verdict === 'fresh' ? carried : toldLate(top), label);
          assert.deepEqual(stored(on), taken(event), label);
        }
      },
    );
  }

  for (const [reads, ts] of ids) {
    it(
      `goes by what the message says and never by its id under a chat profile whose message id is no time, for an id that reads as ${reads}`,
      QUICK,
      async () => {
        const ref: MessageRef = { channel: DM, ts };
        const top: ThreadRef = { channel: DM, threadTs: ts };
        const carried: Entry[] = [
          begun(started(top, 'fix the tests'), { id: ts, text: 'fix the tests', directives: DEFAULTS }),
          receipt(ref),
        ];
        const cases: [string, Partial<InboundMessage>, Verdict][] = [
          // A message that says nothing has no time, whatever its id reads as.
          ['nothing', {}, 'late'],
          ['undefined', { sentAt: undefined }, 'late'],
          ...said.map(([name, sentAt, verdict]): [string, Partial<InboundMessage>, Verdict] => [
            name,
            { sentAt: untyped<number>(sentAt) },
            verdict,
          ]),
        ];
        for (const [name, over, verdict] of cases) {
          const on = world({ aliases: ALONE, ...NO_TIME });
          const event = dm('fix the tests', { ref, ...over });
          const label = `a message that says ${name}`;
          assert.deepEqual(await handled(on, event), verdict === 'fresh' ? carried : toldLate(top), label);
          assert.deepEqual(stored(on), taken(event), label);
        }
      },
    );
  }
});

// ----------------------------------------------------------------------------- a time that is none

describe('bridge: a message whose sentAt is there and is no finite number', () => {
  /** By its id the message was sent a moment ago: nothing but its `sentAt` keeps it from being carried out. */
  const ref: MessageRef = { channel: DM, ts: sentAgo(1_000) };
  const top: ThreadRef = { channel: DM, threadTs: ref.ts };

  const values: [string, unknown][] = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
    ['an empty text', ''],
    ['the digits of a time a moment ago', String(timeAgo(1_000))],
    ['the date of a moment ago, written out', new Date(timeAgo(1_000)).toISOString()],
    ['the chat timestamp of a moment ago', sentAgo(1_000)],
    ['true', true],
    ['a big integer', BigInt(timeAgo(1_000))],
    ['a date', new Date(timeAgo(1_000))],
    ['a number in an object', new Number(timeAgo(1_000))],
    ['a number in a list', [timeAgo(1_000)]],
    ['an object that turns into a number', { valueOf: () => timeAgo(1_000) }],
    ['an empty object', {}],
    ['a function', () => timeAgo(1_000)],
    ['a symbol', Symbol('a moment ago')],
  ];

  for (const [name, value] of values) {
    it(`counts as late when that is ${name}, however fresh its id reads`, QUICK, async () => {
      const on = world({ aliases: ALONE });
      const event = dm('fix the tests', { ref, sentAt: untyped<number>(value) });
      assert.deepEqual(await handled(on, event), toldLate(top));
      assert.deepEqual(stored(on), taken(event));
    });
  }

  it(
    'counts as late for each of them where the id of a message is no time as well: no message is carried out there for anything but a time it says itself',
    QUICK,
    async () => {
      for (const [name, value] of values) {
        const on = world({ aliases: ALONE, ...NO_TIME });
        const event = dm('fix the tests', { ref, sentAt: untyped<number>(value) });
        assert.deepEqual(await handled(on, event), toldLate(top), name);
        assert.deepEqual(stored(on), taken(event), name);
      }
    },
  );

  it('leaves nothing of that value in the log', QUICK, async () => {
    /** A word no log line may repeat. */
    const WORD = 'zebra';
    const on = world({ aliases: ALONE });
    await handled(on, dm('fix the tests', { ref, sentAt: untyped<number>(`${WORD} o’clock`) }));
    assert.deepEqual(
      on.logger.lines.map((line) => line.level),
      ['warn'],
    );
    assert.equal(JSON.stringify(on.logger.lines).includes(WORD), false);
  });
});

describe('bridge: an event whose sentAt cannot be read', () => {
  const events: [string, Seed, InboundMessage][] = [
    ['a new message', { aliases: ALONE }, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(1_000) } })],
    ['a new message whose id is digits alone', { aliases: ALONE }, dm('fix the tests')],
    [
      'a reply whose id is two ids joined by a colon',
      { sessions: [session('s-dm', DM_THREAD)] },
      reply('one more thing'),
    ],
    [
      'an edit of a message that waits',
      { sessions: [holdsReply()] },
      reply('something else', { subtype: 'message_changed' }),
    ],
    [
      'a deletion of a message that waits',
      { sessions: [holdsReply()] },
      reply('', { subtype: 'message_deleted' }),
    ],
  ];

  for (const [name, seed, event] of events) {
    it(`stores nothing and hands nothing on for ${name}, and says so in the log`, QUICK, async () => {
      // As it is, the event leads to something.
      assert.notDeepEqual(await handled(world(seed), event), []);
      const on = world(seed);
      await assert.doesNotReject(on.bridge.handle(withUnreadable(event, 'sentAt')));
      await settle();
      assert.deepEqual(on.journal, []);
      assert.deepEqual(on.memory.writes, []);
      assert.deepEqual(
        on.logger.lines.map((line) => line.level),
        ['error'],
        'one line says so',
      );
    });
  }

  it(
    'stores nothing and hands nothing on for any of them under a chat profile whose message id is no time',
    QUICK,
    async () => {
      for (const [name, seed, event] of events) {
        const on = world({ ...seed, ...NO_TIME });
        await assert.doesNotReject(on.bridge.handle(withUnreadable(event, 'sentAt')), name);
        await settle();
        assert.deepEqual(on.journal, [], name);
        assert.deepEqual(on.memory.writes, [], name);
        assert.deepEqual(
          on.logger.lines.map((line) => line.level),
          ['error'],
          `${name}: one line says so`,
        );
      }
    },
  );
});

// ----------------------------------------------------------------------------- no time of its own

describe('bridge: a message that does not say when it was sent', () => {
  it('is read by its timestamp, as seconds since the epoch', QUICK, async () => {
    const ages: [number, boolean][] = [
      [0, true],
      [LATE_MS, true],
      [LATE_MS + 1, false],
    ];
    for (const [age, expected] of ages) {
      const on = world({ aliases: ALONE });
      const acts = await handled(on, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(age) } }));
      assert.equal(carriedOut(acts), expected, `${age} ms old`);
    }
  });

  it('is one whose sentAt is undefined, as well as one that has none', QUICK, async () => {
    const ages: [number, boolean][] = [
      [LATE_MS, true],
      [LATE_MS + 1, false],
    ];
    for (const [age, expected] of ages) {
      const on = world({ aliases: ALONE });
      const event = dm('fix the tests', { ref: { channel: DM, ts: sentAgo(age) }, sentAt: undefined });
      assert.equal(Object.hasOwn(event, 'sentAt'), true);
      assert.equal(carriedOut(await handled(on, event)), expected, `${age} ms old`);
    }
  });

  it(
    'is carried out whenever it arrives when its id is 17 to 20 digits: read as seconds, that is a time far ahead',
    QUICK,
    async () => {
      for (const ts of DIGITS) {
        const on = world({ aliases: ALONE });
        on.clock.advance(LATE_MS * 1_000);
        const acts = await handled(on, dm('fix the tests', { ref: { channel: DM, ts } }));
        assert.equal(carriedOut(acts), true, `an id of ${ts.length} digits`);
      }
    },
  );

  it(
    'counts as late whenever it arrives when its id is two such ids joined by a colon: that is no time',
    QUICK,
    async () => {
      const on = world({ sessions: [session('s-dm', DM_THREAD)] });
      assert.deepEqual(await handled(on, reply('one more thing')), toldLate(DM_THREAD));
    },
  );
});

// ----------------------------------------------------------------------------- an id that is no time

describe('bridge: a message that does not say when it was sent, under a chat profile whose message id is no time', () => {
  it(
    'counts as late whenever it arrives when its id is 17 to 20 digits: the id is not read as a time far ahead',
    QUICK,
    async () => {
      for (const ts of DIGITS) {
        // At once, and long after the id was made.
        for (const waited of [0, LATE_MS * 1_000]) {
          const on = world({ aliases: ALONE, ...NO_TIME });
          on.clock.advance(waited);
          const event = dm('fix the tests', { ref: { channel: DM, ts } });
          const label = `an id of ${ts.length} digits, ${waited} ms after the clock's start`;
          assert.deepEqual(await handled(on, event), toldLate({ channel: DM, threadTs: ts }), label);
          assert.deepEqual(
            stored(on).map((change) => change.op),
            ['claim', 'setValue'],
            label,
          );
        }
      }
    },
  );

  it(
    'counts as late when its id is two such ids joined by a colon, as it does under a chat profile whose id is a time',
    QUICK,
    async () => {
      const on = world({ sessions: [session('s-dm', DM_THREAD)], ...NO_TIME });
      assert.deepEqual(await handled(on, reply('one more thing')), toldLate(DM_THREAD));
    },
  );

  it(
    'counts as late also when its id reads as a time a moment ago: a timestamp is carried out only where the id is a time',
    QUICK,
    async () => {
      const ref: MessageRef = { channel: DM, ts: sentAgo(1_000) };
      const event = dm('fix the tests', { ref });
      assert.equal(
        carriedOut(await handled(world({ aliases: ALONE }), event)),
        true,
        'where the id is a time',
      );
      const on = world({ aliases: ALONE, ...NO_TIME });
      assert.deepEqual(await handled(on, event), toldLate({ channel: DM, threadTs: ref.ts }));
      assert.deepEqual(stored(on), taken(event));
    },
  );

  it(
    'is told that it came late exactly as one whose sentAt is no finite number: the notice, the claim and the line in the log',
    QUICK,
    async () => {
      const silent = world({ aliases: ALONE, ...NO_TIME });
      await handled(silent, dm('fix the tests'));
      const noTime = world({ aliases: ALONE, ...NO_TIME });
      await handled(noTime, dm('fix the tests', { sentAt: Number.NaN }));
      assert.deepEqual(silent.journal, toldLate(DM_TOP));
      assert.deepEqual(silent.journal, noTime.journal);
      assert.deepEqual(stored(silent), stored(noTime));
      assert.deepEqual(silent.logger.lines, noTime.logger.lines);
      assert.deepEqual(
        silent.logger.lines.map((line) => [line.level, line.message]),
        [['warn', 'bridge: a message came late and was not carried out']],
      );
    },
  );

  it('is carried out once it says when it was sent, whatever its id is', QUICK, async () => {
    for (const ts of [...DIGITS, REPLY_ID, sentAgo(LATE_MS * 10), 'yesterday']) {
      const on = world({ aliases: ALONE, ...NO_TIME });
      const acts = await handled(
        on,
        dm('fix the tests', { ref: { channel: DM, ts }, sentAt: timeAgo(1_000) }),
      );
      assert.equal(carriedOut(acts), true, `the id ${ts}`);
    }
  });
});

describe('bridge: what the bridge is told of the id of a message', () => {
  /** By its id the message was sent a moment ago, and it says nothing else about its time. */
  const ref: MessageRef = { channel: DM, ts: sentAgo(1_000) };
  const top: ThreadRef = { channel: DM, threadTs: ref.ts };
  const silent = (): InboundMessage => dm('fix the tests', { ref });

  it('reads the id as a time where it is told so, as where it is told nothing', QUICK, async () => {
    const told: [string, Seed][] = [
      ['nothing', {}],
      ['undefined', { idIsTime: undefined }],
      ['true', { idIsTime: true }],
    ];
    for (const [name, seed] of told) {
      const ages: [number, boolean][] = [
        [LATE_MS, true],
        [LATE_MS + 1, false],
      ];
      for (const [age, expected] of ages) {
        const on = world({ aliases: ALONE, ...seed });
        const acts = await handled(on, dm('fix the tests', { ref: { channel: DM, ts: sentAgo(age) } }));
        assert.equal(carriedOut(acts), expected, `told ${name}, ${age} ms old`);
      }
    }
  });

  const others: [string, unknown][] = [
    ['false', false],
    ['null', null],
    ['zero', 0],
    ['one', 1],
    ['NaN', Number.NaN],
    ['an empty text', ''],
    ['the word true', 'true'],
    ['a true in an object', new Boolean(true)],
    ['an empty object', {}],
    ['a list that holds true', [true]],
    ['a function that says true', () => true],
  ];

  for (const [name, value] of others) {
    it(
      `reads no id as a time where it is told ${name} in that place: only true says that it is one`,
      QUICK,
      async () => {
        const on = world({ aliases: ALONE, idIsTime: value });
        const event = silent();
        assert.deepEqual(await handled(on, event), toldLate(top));
        assert.deepEqual(stored(on), taken(event));
        // What the message says of its time still counts.
        const said = world({ aliases: ALONE, idIsTime: value });
        assert.equal(carriedOut(await handled(said, { ...silent(), sentAt: timeAgo(1_000) })), true);
      },
    );
  }
});

// ----------------------------------------------------------------------------- dropped before

describe('bridge: a new message that is dropped before its time is asked for', () => {
  const dropped: [string, InboundMessage][] = [
    ['a message of somebody else', dm('fix the tests', { userId: STRANGER })],
    ['a message of a bot', dm('fix the tests', { botId: SELF_BOT_ID })],
    ['a message that names no message', dm('fix the tests', { ref: { channel: DM, ts: '' } })],
    ['a message that is not for this bot', inChannel('fix the tests')],
  ];

  for (const [name, event] of dropped) {
    it(
      `drops ${name} as it does one without a sentAt, whatever that is and also when it cannot be read`,
      QUICK,
      async () => {
        // As it is, the message is dropped, and nothing is stored for it.
        const plain = world();
        assert.deepEqual(await handled(plain, event), []);
        assert.deepEqual(plain.memory.writes, []);
        const marked: [string, InboundMessage][] = [
          ['a moment ago', { ...event, sentAt: timeAgo(1_000) }],
          ['long ago', { ...event, sentAt: timeAgo(LATE_MS * 10) }],
          ['no time', { ...event, sentAt: Number.NaN }],
          ['what cannot be read', withUnreadable(event, 'sentAt')],
        ];
        for (const [says, other] of marked) {
          const on = world();
          const label = `a sentAt that is ${says}`;
          assert.deepEqual(await handled(on, other), [], label);
          assert.deepEqual(on.memory.writes, [], label);
          assert.deepEqual(on.logger.lines, plain.logger.lines, label);
        }
      },
    );
  }

  it(
    'drops each of them in the same way under a chat profile whose message id is no time, whether or not it says when it was sent',
    QUICK,
    async () => {
      for (const [name, event] of dropped) {
        const plain = world();
        await handled(plain, event);
        const marked: [string, InboundMessage][] = [
          ['nothing', event],
          ['a moment ago', { ...event, sentAt: timeAgo(1_000) }],
          ['what cannot be read', withUnreadable(event, 'sentAt')],
        ];
        for (const [says, other] of marked) {
          const on = world(NO_TIME);
          const label = `${name}, with a sentAt that is ${says}`;
          assert.deepEqual(await handled(on, other), [], label);
          assert.deepEqual(on.memory.writes, [], label);
          assert.deepEqual(on.logger.lines, plain.logger.lines, label);
        }
      }
    },
  );
});

// ----------------------------------------------------------------------------- edits and deletions

describe('bridge: an edit or a deletion, whatever it says about when its message was sent', () => {
  it('is never late: a message that waits is taken back, whatever that time is', QUICK, async () => {
    const times: unknown[] = [
      // A change that says nothing: the id of the reply is no time, and nobody asks for either.
      undefined,
      timeAgo(1_000),
      timeAgo(LATE_MS * 10),
      0,
      Number.NaN,
      'long ago',
      null,
    ];
    for (const time of times) {
      const sentAt = untyped<number>(time);
      for (const change of [
        reply('something else', { subtype: 'message_changed', sentAt }),
        reply('', { subtype: 'message_deleted', sentAt }),
      ]) {
        const on = world({ sessions: [holdsReply()] });
        const label = `${change.subtype} of a message sent at ${String(time)}`;
        assert.deepEqual(await handled(on, change), tookReplyBack(), label);
        assert.deepEqual(stored(on), [], label);
      }
    }
  });

  it(
    'is never late where the message is that of a task that waits for its project: the wait ends',
    QUICK,
    async () => {
      const times: unknown[] = [undefined, timeAgo(LATE_MS * 10), Number.NaN];
      for (const time of times) {
        const sentAt = untyped<number>(time);
        for (const change of [
          dm('fix the docs', { subtype: 'message_changed', sentAt }),
          dm('', { subtype: 'message_deleted', sentAt }),
        ]) {
          const on = world();
          const label = `${change.subtype} of a message sent at ${String(time)}`;
          await handled(on, dm('fix the tests', { sentAt: timeAgo(1_000) }));
          assert.deepEqual(
            on.memory.listChoices().map((record) => record.id),
            ['choice-1'],
            label,
          );
          await handled(on, change);
          assert.deepEqual(on.memory.listChoices(), [], label);
        }
      }
    },
  );

  it(
    'is never late under a chat profile whose message id is no time either: a change that names no time takes back a message that waits',
    QUICK,
    async () => {
      const changes: [string, InboundMessage][] = [
        ['an edit that says nothing', reply('something else', { subtype: 'message_changed' })],
        ['a deletion that says nothing', reply('', { subtype: 'message_deleted' })],
        [
          'an edit whose sentAt is undefined',
          reply('something else', { subtype: 'message_changed', sentAt: undefined }),
        ],
        [
          'a deletion of a message sent long ago',
          reply('', { subtype: 'message_deleted', sentAt: timeAgo(LATE_MS * 10) }),
        ],
        [
          'an edit whose sentAt is no number',
          reply('something else', { subtype: 'message_changed', sentAt: Number.NaN }),
        ],
      ];
      for (const [name, change] of changes) {
        const on = world({ sessions: [holdsReply()], ...NO_TIME });
        assert.deepEqual(await handled(on, change), tookReplyBack(), name);
        assert.deepEqual(stored(on), [], name);
      }
    },
  );

  it(
    'ends the wait of a task for its project under such a chat profile, also where the change names no time',
    QUICK,
    async () => {
      for (const change of [
        dm('fix the docs', { subtype: 'message_changed' }),
        dm('', { subtype: 'message_deleted' }),
      ]) {
        const on = world(NO_TIME);
        const label = `${change.subtype} that says nothing about a time`;
        await handled(on, dm('fix the tests', { sentAt: timeAgo(1_000) }));
        assert.deepEqual(
          on.memory.listChoices().map((record) => record.id),
          ['choice-1'],
          label,
        );
        await handled(on, change);
        assert.deepEqual(on.memory.listChoices(), [], label);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the Slack adapter

describe('bridge: a message as the Slack adapter hands it over', () => {
  const envelope: SlackPayload = { team_id: TEAM };

  /** The event of a direct message the owner typed, with the timestamp `ts`. */
  const typed = (ts: string): SlackPayload => ({
    type: 'message',
    channel: DM,
    channel_type: 'im',
    user: OWNER,
    text: 'fix the tests',
    ts,
  });

  it('says nothing about when it was sent, whatever the event is', () => {
    const written = typed(sentAgo(1_000));
    const about = { type: 'message', channel: DM, channel_type: 'im' };
    const events: [string, SlackPayload][] = [
      ['a new message', written],
      [
        'an edit',
        {
          ...about,
          subtype: 'message_changed',
          message: { ...written, text: 'fix the docs' },
          previous_message: written,
          ts: sentAgo(500),
        },
      ],
      [
        'a deletion',
        {
          ...about,
          subtype: 'message_deleted',
          previous_message: written,
          deleted_ts: written.ts,
          ts: sentAgo(400),
        },
      ],
    ];
    for (const [name, event] of events) {
      const inbound = toInboundMessage(event, envelope);
      assert.deepEqual(inbound?.ref, { channel: DM, ts: written.ts }, name);
      assert.equal(inbound !== undefined && 'sentAt' in inbound, false, name);
    }
  });

  it('is read by its timestamp', QUICK, async () => {
    const ages: [number, boolean][] = [
      [LATE_MS, true],
      [LATE_MS + 1, false],
    ];
    for (const [age, expected] of ages) {
      const inbound = toInboundMessage(typed(sentAgo(age)), envelope);
      assert.ok(inbound !== undefined);
      const on = world({ aliases: ALONE });
      assert.equal(carriedOut(await handled(on, inbound)), expected, `${age} ms old`);
    }
  });
});
