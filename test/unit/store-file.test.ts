import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { Migration } from '../../src/adapters/store-file.ts';
import {
  createStore,
  DEFAULT_DEDUPE_TTL_MS,
  inspectStateFile,
  migrateSnapshot,
  SCHEMA_VERSION,
  StateFileError,
} from '../../src/adapters/store-file.ts';
import type {
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  ChoiceRecord,
  OwnerMessage,
  SessionRecord,
} from '../../src/core/types.ts';
import type { Clock, PendingPost, Store } from '../../src/ports.ts';

const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

type FakeClock = Clock & { advance(ms: number): void };

function fakeClock(start = T0): FakeClock {
  let now = start;
  return {
    now: () => now,
    after: () => () => {},
    soon: () => {},
    advance: (ms) => {
      now += ms;
    },
  };
}

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's-1',
    thread: { channel: 'D0000000001', threadTs: '1700000000.000100' },
    agent: 'claude',
    project: 'scratch',
    cwd: '/Users/you/agent-scratch',
    mode: 'ask',
    phase: 'idle',
    agentSessionId: 'agent-session-1',
    title: 'first task',
    waiting: [],
    controlTs: '1700000000.000200',
    createdAt: T0,
    activeAt: T0 + 5,
    processGroups: [4242],
    inputTokens: 10,
    outputTokens: 20,
    costUsd: 0.25,
    ...overrides,
  };
}

/** Two messages that wait for an agent: one named by its chat timestamp, one by a generated id. */
function waiting(): OwnerMessage[] {
  return [
    { id: '1700000001.000200', text: 'add a changelog entry' },
    { id: 'm-1', text: 'then run the tests\nand say which of them failed' },
  ];
}

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'a-1',
    sessionId: 's-1',
    requestId: 'r-1',
    subjectHash: 'hash-1',
    summary: 'run npm test',
    offers: ['approve', 'deny', 'approve_auto'],
    message: { channel: 'D0000000001', ts: '1700000000.000300' },
    state: 'pending',
    createdAt: T0 + 10,
    ...overrides,
  };
}

function markdownPost(id: string): PendingPost {
  return {
    id,
    to: { channel: 'D0000000001', threadTs: '1700000000.000100' },
    item: { kind: 'markdown', text: `answer ${id}` },
    createdAt: T0 + 20,
  };
}

/** A file with a title, the messages to post when it cannot be shared, and the session it belongs to. */
function filePost(id: string): PendingPost {
  return {
    id,
    to: { channel: 'D0000000001', threadTs: '1700000000.000100' },
    item: { kind: 'file', file: { name: 'answer.md', content: `long answer ${id}\n`, title: 'Answer' } },
    alternatives: [
      { kind: 'markdown', text: `summary of answer ${id}` },
      { kind: 'card', card: { fallback: 'answer not posted', lines: ['The answer could not be posted.'] } },
    ],
    sessionId: 's-1',
    createdAt: T0 + 40,
  };
}

/** A card that takes the place of a message posted before: the last state of an activity message. */
function replacementPost(id: string): PendingPost {
  return {
    id,
    to: { channel: 'D0000000001', threadTs: '1700000000.000100' },
    item: { kind: 'card', card: { fallback: 'task finished', lines: [`Finished ${id} after 3 steps.`] } },
    replaces: { channel: 'D0000000001', ts: ACTIVITY_TS },
    sessionId: 's-1',
    createdAt: T0 + 50,
  };
}

function cardPost(id: string): PendingPost {
  return {
    id,
    to: { channel: 'C0000000002' },
    item: {
      kind: 'card',
      card: {
        fallback: 'approval needed',
        header: 'Approval',
        lines: ['line one', 'line two'],
        code: 'npm test',
        buttons: [
          { actionId: 'approve', value: 'a-1', label: 'Approve', style: 'primary' },
          {
            actionId: 'auto',
            value: 'a-1',
            label: 'Auto',
            style: 'danger',
            confirm: { title: 'Sure?', text: 'Switch to auto', confirm: 'Yes', deny: 'No' },
          },
        ],
      },
    },
    createdAt: T0 + 30,
  };
}

/**
 * A task that waits for the owner to choose its project, with everything such a record can hold:
 * the agent and the mode its message named, and the place of its card.
 */
function choice(overrides: Partial<ChoiceRecord> = {}): ChoiceRecord {
  return {
    id: 'c-1',
    thread: { channel: 'D0000000001', threadTs: '1700000005.000100' },
    message: { id: '1700000005.000100', text: 'fix the tests\nand say which of them failed' },
    agent: 'codex',
    mode: 'auto',
    offered: ['scratch', 'website'],
    card: { channel: 'D0000000001', ts: '1700000005.000200' },
    createdAt: T0 + 600,
    ...overrides,
  };
}

/**
 * A waiting task as it is written first: its message named neither an agent nor a mode, and the
 * card that asks is not posted yet.
 */
function bareChoice(id = 'c-2'): ChoiceRecord {
  return {
    id,
    thread: { channel: 'D0000000001', threadTs: '1700000006.000100' },
    message: { id: '1700000006.000100', text: 'then the docs' },
    offered: ['scratch'],
    createdAt: T0 + 700,
  };
}

/** Where the activity message of a session is, as the chat service names it. */
const ACTIVITY_TS = '1700000000.000400';

/**
 * Values that are not a time at which process groups can have been read. After a crash that time
 * decides which processes are removed, so none of these may be stored.
 */
const NOT_A_READING_TIME: readonly { name: string; value: unknown }[] = [
  { name: 'a time that is not a number', value: Number.NaN },
  { name: 'an infinite time', value: Number.POSITIVE_INFINITY },
  { name: 'a negative infinite time', value: Number.NEGATIVE_INFINITY },
  { name: 'a time in a string', value: '1700000000007' },
  { name: 'a date', value: new Date(T0) },
  { name: 'null', value: null },
];

/** Every state an approval can be stored in. The type check fails when one is missing here. */
const APPROVAL_STATES = Object.keys({
  pending: true,
  approved: true,
  allowed: true,
  denied: true,
  superseded: true,
  expired: true,
  cancelled: true,
} satisfies Record<ApprovalState, true>) as ApprovalState[];

/** Every choice an approval can offer. The type check fails when one is missing here. */
const APPROVAL_CHOICES = Object.keys({
  approve: true,
  deny: true,
  approve_auto: true,
} satisfies Record<ApprovalChoice, true>) as ApprovalChoice[];

/** Lists of choices an approval can be stored with: none, each choice alone, and several in any order. */
const OFFERS: readonly ApprovalChoice[][] = [
  [],
  ...APPROVAL_CHOICES.map((choice) => [choice]),
  ['approve', 'deny'],
  ['approve', 'deny', 'approve_auto'],
  ['approve_auto', 'deny', 'approve'],
];

/** The key of the counter in the fixture. */
const COUNTER = 'tokens:day';

/**
 * A version 1 snapshot with every collection filled. Its sessions hold neither `activityTs` nor
 * `processGroupsAt`, none of its approvals is `allowed` or `cancelled`, its second session holds
 * no optional field at all and its second approval no message: a snapshot like it must load. Once
 * a released build writes this layout the fixture is never edited again: a change that stops it
 * from loading then needs a migration.
 */
const VERSION_1_FIXTURE = {
  schemaVersion: 1,
  claims: [
    { key: 'D0000000001:1700000000.000100', at: T0 },
    { key: 'action:a-1', at: T0 + 1 },
  ],
  sessions: [
    session(),
    {
      id: 's-2',
      thread: { channel: 'C0000000002', threadTs: '1700000001.000100' },
      agent: 'codex',
      cwd: '/Users/you/projects/website',
      mode: 'auto',
      phase: 'dormant',
      title: 'second task',
      waiting: waiting(),
      createdAt: T0 + 100,
      activeAt: T0 + 200,
      processGroups: [],
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  ],
  approvals: [
    approval(),
    {
      id: 'a-2',
      sessionId: 's-2',
      requestId: 'r-2',
      subjectHash: 'hash-2',
      summary: 'edit README.md',
      offers: ['approve', 'deny'],
      state: 'denied',
      createdAt: T0 + 40,
      resolvedAt: T0 + 50,
    },
  ],
  pendingPosts: [markdownPost('p-1'), cardPost('p-2'), filePost('p-3'), replacementPost('p-4')],
  values: [{ key: COUNTER, value: '12345' }],
};

/** Replay the fixture through the public interface. */
function fill(store: Store): void {
  for (const claim of VERSION_1_FIXTURE.claims) assert.equal(store.claim(claim.key, claim.at), true);
  for (const record of VERSION_1_FIXTURE.sessions) store.putSession(record as SessionRecord);
  for (const record of VERSION_1_FIXTURE.approvals) store.putApproval(record as ApprovalRecord);
  for (const post of VERSION_1_FIXTURE.pendingPosts) store.putPendingPost(post);
  for (const entry of VERSION_1_FIXTURE.values) store.setValue(entry.key, entry.value);
}

/** What a store shows to its readers, to compare it with another store or with itself at another moment. */
function shown(store: Store): Record<string, unknown> {
  return {
    sessions: store.listSessions(),
    approvals: store.listApprovals(),
    pendingPosts: store.listPendingPosts(),
    counter: store.getValue(COUNTER),
  };
}

/** What a store filled from the fixture shows. */
const FILLED = {
  sessions: VERSION_1_FIXTURE.sessions,
  approvals: VERSION_1_FIXTURE.approvals,
  pendingPosts: VERSION_1_FIXTURE.pendingPosts,
  counter: '12345',
};

// ----------------------------------------------------------------------------- one input

/** The key under which the input of `oneInput` is claimed. */
const INPUT_KEY = 'message:D0000000001:1700000003.000100';

/** The first session of the fixture with a turn in progress. */
const RUNNING = session({
  phase: 'running',
  activityTs: ACTIVITY_TS,
  activeAt: T0 + 500,
  processGroups: [4242, 4343],
  processGroupsAt: T0 + 501,
});

/** A third session that waits for a free slot with its first message. */
const QUEUED = session({
  id: 's-3',
  thread: { channel: 'C0000000002', threadTs: '1700000003.000100' },
  phase: 'queued',
  title: 'third task',
  waiting: [{ id: '1700000003.000100', text: 'third task' }],
  createdAt: T0 + 500,
  activeAt: T0 + 500,
  processGroups: [],
});

/** The first approval of the fixture once the owner approved it. */
const APPROVED = approval({ state: 'approved', resolvedAt: T0 + 510 });

/** A further request that waits for the owner; its card is not posted yet. */
const ASKED: ApprovalRecord = {
  id: 'a-3',
  sessionId: 's-1',
  requestId: 'r-3',
  subjectHash: 'hash-3',
  summary: 'edit package.json',
  offers: ['approve', 'deny'],
  state: 'pending',
  createdAt: T0 + 520,
};

/** The file of the fixture, put again with another creation time. */
const FILE_AGAIN: PendingPost = { ...filePost('p-3'), createdAt: T0 + 530 };

/**
 * What one input changes at once, step by step: a claim, session records, approvals, pending
 * posts and a counter. On a store filled from the fixture every step changes something: records
 * are added, replaced and removed.
 */
const ONE_INPUT: readonly ((store: Store, at: number) => void)[] = [
  (store, at) => assert.equal(store.claim(INPUT_KEY, at), true),
  (store) => store.putSession(RUNNING),
  (store) => store.putSession(QUEUED),
  (store) => store.removeSession('s-2'),
  (store) => store.putApproval(APPROVED),
  (store) => store.putApproval(ASKED),
  (store) => store.removeApproval('a-2'),
  (store) => store.removePendingPost('p-1'),
  (store) => store.putPendingPost(markdownPost('p-5')),
  (store) => store.putPendingPost(FILE_AGAIN),
  (store) => store.setValue(COUNTER, '13000'),
];

/** Make the steps of `ONE_INPUT`. `afterStep` is called after each with the number of steps made so far. */
function oneInput(store: Store, at: number, afterStep: (made: number) => void = () => {}): void {
  for (const [index, step] of ONE_INPUT.entries()) {
    step(store, at);
    afterStep(index + 1);
  }
}

/** What a store filled from the fixture shows once `oneInput` was applied to it. */
const AFTER_ONE_INPUT = {
  sessions: [RUNNING, QUEUED],
  approvals: [APPROVED, ASKED],
  pendingPosts: [cardPost('p-2'), FILE_AGAIN, replacementPost('p-4'), markdownPost('p-5')],
  counter: '13000',
};

// ----------------------------------------------------------------------------- malformed records

/** A copy of `record` without the field `key`. */
function omit(record: object, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

type Malformed = {
  name: string;
  collection: 'sessions' | 'approvals' | 'pendingPosts' | 'choices';
  record: Record<string, unknown>;
  /** What the refusal says: the field it is about, or the key it does not know. */
  complaint: RegExp;
};

function badSession(name: string, change: Record<string, unknown>, complaint: RegExp): Malformed {
  return { name, collection: 'sessions', record: { ...session(), ...change }, complaint };
}

function badApproval(name: string, change: Record<string, unknown>, complaint: RegExp): Malformed {
  return { name, collection: 'approvals', record: { ...approval(), ...change }, complaint };
}

function badPost(name: string, change: Record<string, unknown>, complaint: RegExp): Malformed {
  return { name, collection: 'pendingPosts', record: { ...markdownPost('p-9'), ...change }, complaint };
}

function badChoice(name: string, change: Record<string, unknown>, complaint: RegExp): Malformed {
  return { name, collection: 'choices', record: { ...choice(), ...change }, complaint };
}

/**
 * Records that are malformed in the messages that wait, in what an approval is bound to and
 * offers, in what a pending post sends, replaces and falls back to, or in what a task that waits
 * for its project keeps. Each of them is refused when it is put and when a file that holds it is
 * loaded: a restart must not hand an agent a message nobody typed, count a click on a button no
 * card had, post what is not a message, or start a task with an agent or in a mode nobody chose.
 */
const MALFORMED: readonly Malformed[] = [
  {
    name: 'a session without a list of waiting messages',
    collection: 'sessions',
    record: omit(session(), 'waiting'),
    complaint: /\bwaiting$/m,
  },
  badSession('a session whose waiting messages are null', { waiting: null }, /\bwaiting$/m),
  badSession(
    'a session whose waiting messages are one message instead of a list',
    { waiting: { id: 'm-1', text: 'add a changelog entry' } },
    /\bwaiting$/m,
  ),
  badSession(
    'a session whose waiting messages are a text',
    { waiting: 'add a changelog entry' },
    /\bwaiting$/m,
  ),
  badSession(
    'a session with a waiting message that is a bare text',
    { waiting: ['add a changelog entry'] },
    /\bwaiting\[0\]$/m,
  ),
  badSession('a session with a waiting message that is null', { waiting: [null] }, /\bwaiting\[0\]$/m),
  badSession(
    'a session with a waiting message without an id',
    { waiting: [{ text: 'add a changelog entry' }] },
    /\bwaiting\[0\]\.id$/m,
  ),
  badSession(
    'a session with a waiting message without a text',
    { waiting: [{ id: 'm-1' }] },
    /\bwaiting\[0\]\.text$/m,
  ),
  badSession(
    'a session with a waiting message whose id is a number',
    { waiting: [{ id: 1_700_000_001.0002, text: 'add a changelog entry' }] },
    /\bwaiting\[0\]\.id$/m,
  ),
  badSession(
    'a session with a waiting message whose text is null',
    { waiting: [{ id: 'm-1', text: null }] },
    /\bwaiting\[0\]\.text$/m,
  ),
  badSession(
    'a session with a waiting message whose text is a list of lines',
    { waiting: [{ id: 'm-1', text: ['add a changelog entry', 'then run the tests'] }] },
    /\bwaiting\[0\]\.text$/m,
  ),
  badSession(
    'a session with a waiting message that has an unknown field',
    { waiting: [{ id: 'm-1', text: 'add a changelog entry', userId: 'U0000000001' }] },
    /Unrecognized key: "userId"/,
  ),
  badSession(
    'a session with a malformed waiting message behind a well-formed one',
    { waiting: [{ id: 'm-1', text: 'add a changelog entry' }, { id: 'm-2' }] },
    /\bwaiting\[1\]\.text$/m,
  ),
  {
    name: 'an approval without the digest of its subject',
    collection: 'approvals',
    record: omit(approval(), 'subjectHash'),
    complaint: /\bsubjectHash$/m,
  },
  {
    name: 'an approval whose digest goes by the name detailHash',
    collection: 'approvals',
    record: { ...omit(approval(), 'subjectHash'), detailHash: 'hash-1' },
    complaint: /Unrecognized key: "detailHash"/,
  },
  badApproval('an approval whose digest is not a string', { subjectHash: 42 }, /\bsubjectHash$/m),
  badApproval('an approval whose digest is null', { subjectHash: null }, /\bsubjectHash$/m),
  {
    name: 'an approval without offers',
    collection: 'approvals',
    record: omit(approval(), 'offers'),
    complaint: /\boffers$/m,
  },
  badApproval('an approval whose offers are null', { offers: null }, /\boffers$/m),
  badApproval(
    'an approval whose offers are one choice instead of a list',
    { offers: 'approve' },
    /\boffers$/m,
  ),
  ...['always', 'approval.approve', 'approve-auto', 'Approve', ''].map((choice) =>
    badApproval(
      `an approval that offers the unknown choice ${JSON.stringify(choice)}`,
      { offers: ['approve', 'deny', choice] },
      /\boffers\[2\]$/m,
    ),
  ),
  badApproval('an approval that offers a choice that is not a string', { offers: [true] }, /\boffers\[0\]$/m),
  badApproval('an approval that offers a list inside its list', { offers: [['approve']] }, /\boffers\[0\]$/m),
  {
    name: 'a pending post without an item',
    collection: 'pendingPosts',
    record: omit(markdownPost('p-9'), 'item'),
    complaint: /\bitem$/m,
  },
  {
    name: 'a pending post whose item goes by the name message',
    collection: 'pendingPosts',
    record: { ...omit(markdownPost('p-9'), 'item'), message: { kind: 'markdown', text: 'answer' } },
    complaint: /Unrecognized key: "message"/,
  },
  badPost(
    'a pending post whose item is neither a message nor a file',
    { item: { kind: 'reaction', emoji: 'eyes' } },
    /\bitem\.kind$/m,
  ),
  badPost('a pending post whose item has no kind', { item: { text: 'answer' } }, /\bitem\.kind$/m),
  badPost('a pending post whose item is a bare text', { item: 'answer' }, /\bitem$/m),
  badPost('a pending post whose item is null', { item: null }, /\bitem$/m),
  badPost(
    'a pending post whose item is a list of messages',
    { item: [{ kind: 'markdown', text: 'answer' }] },
    /\bitem$/m,
  ),
  badPost('a pending post whose Markdown has no text', { item: { kind: 'markdown' } }, /\bitem\.text$/m),
  badPost(
    'a pending post whose card has no fallback',
    { item: { kind: 'card', card: { lines: ['line one'] } } },
    /\bitem\.card\.fallback$/m,
  ),
  badPost(
    'a pending post whose file has no content',
    { item: { kind: 'file', file: { name: 'answer.md' } } },
    /\bitem\.file\.content$/m,
  ),
  badPost(
    'a pending post whose file has no name',
    { item: { kind: 'file', file: { content: 'long answer' } } },
    /\bitem\.file\.name$/m,
  ),
  badPost(
    'a pending post whose file content is not a text',
    { item: { kind: 'file', file: { name: 'answer.md', content: 42 } } },
    /\bitem\.file\.content$/m,
  ),
  badPost(
    'a pending post whose file name is not a text',
    { item: { kind: 'file', file: { name: 42, content: 'long answer' } } },
    /\bitem\.file\.name$/m,
  ),
  badPost(
    'a pending post whose file title is not a text',
    { item: { kind: 'file', file: { name: 'answer.md', content: 'long answer', title: 42 } } },
    /\bitem\.file\.title$/m,
  ),
  badPost(
    'a pending post whose file title is null',
    { item: { kind: 'file', file: { name: 'answer.md', content: 'long answer', title: null } } },
    /\bitem\.file\.title$/m,
  ),
  badPost(
    'a pending post whose file has an unknown field',
    { item: { kind: 'file', file: { name: 'answer.md', content: 'long answer', encoding: 'utf8' } } },
    /Unrecognized key: "encoding"/,
  ),
  badPost(
    'a pending post whose file stands beside the kind instead of below it',
    { item: { kind: 'file', name: 'answer.md', content: 'long answer' } },
    /\bitem\.file$/m,
  ),
  badPost(
    'a pending post whose item is a message and a file at once',
    { item: { kind: 'markdown', text: 'answer', file: { name: 'answer.md', content: 'long answer' } } },
    /Unrecognized key: "file"/,
  ),
  badPost(
    'a pending post whose file comes with a text beside it',
    { item: { kind: 'file', file: { name: 'answer.md', content: 'long answer' }, text: 'answer' } },
    /Unrecognized key: "text"/,
  ),
  badPost(
    'a pending post whose card comes with a text beside it',
    { item: { kind: 'card', card: { fallback: 'answer', lines: ['answer'] }, text: 'answer' } },
    /Unrecognized key: "text"/,
  ),
  badPost(
    'a pending post that replaces a message without a timestamp',
    { replaces: { channel: 'D0000000001' } },
    /\breplaces\.ts$/m,
  ),
  badPost(
    'a pending post that replaces a message named by its timestamp alone',
    { replaces: ACTIVITY_TS },
    /\breplaces$/m,
  ),
  badPost('a pending post that replaces null', { replaces: null }, /\breplaces$/m),
  badPost(
    'a pending post that replaces a thread instead of a message',
    { replaces: { channel: 'D0000000001', threadTs: '1700000000.000100' } },
    /Unrecognized key: "threadTs"/,
  ),
  badPost(
    'a pending post with a file among its alternatives',
    { alternatives: [{ kind: 'file', file: { name: 'answer.md', content: 'long answer' } }] },
    /\balternatives\[0\]\.kind$/m,
  ),
  badPost(
    'a pending post whose alternatives are one message instead of a list',
    { alternatives: { kind: 'markdown', text: 'summary' } },
    /\balternatives$/m,
  ),
  badPost('a pending post whose alternatives are null', { alternatives: null }, /\balternatives$/m),
  badPost(
    'a pending post with a malformed alternative behind a well-formed one',
    { alternatives: [{ kind: 'markdown', text: 'summary' }, { kind: 'markdown' }] },
    /\balternatives\[1\]\.text$/m,
  ),
  badPost('a pending post whose session is not named by a string', { sessionId: 7 }, /\bsessionId$/m),
  badPost('a pending post whose session is null', { sessionId: null }, /\bsessionId$/m),
  {
    name: 'a waiting task without the message it began with',
    collection: 'choices',
    record: omit(choice(), 'message'),
    complaint: /\bmessage$/m,
  },
  badChoice('a waiting task whose message is a bare text', { message: 'fix the tests' }, /\bmessage$/m),
  badChoice('a waiting task whose message is null', { message: null }, /\bmessage$/m),
  badChoice(
    'a waiting task whose message has no text',
    { message: { id: '1700000005.000100' } },
    /\bmessage\.text$/m,
  ),
  badChoice(
    'a waiting task whose message has no id',
    { message: { text: 'fix the tests' } },
    /\bmessage\.id$/m,
  ),
  badChoice(
    'a waiting task whose message carries what a first message chose',
    { message: { id: '1700000005.000100', text: 'fix the tests', directives: '["claude","scratch","ask"]' } },
    /Unrecognized key: "directives"/,
  ),
  ...['gemini', 'Claude', ''].map((agent) =>
    badChoice(`a waiting task for the unknown agent ${JSON.stringify(agent)}`, { agent }, /\bagent$/m),
  ),
  badChoice('a waiting task whose agent is null', { agent: null }, /\bagent$/m),
  ...['yolo', 'AUTO', ''].map((mode) =>
    badChoice(`a waiting task in the unknown mode ${JSON.stringify(mode)}`, { mode }, /\bmode$/m),
  ),
  badChoice('a waiting task whose mode is null', { mode: null }, /\bmode$/m),
  {
    name: 'a waiting task without the aliases it offers',
    collection: 'choices',
    record: omit(choice(), 'offered'),
    complaint: /\boffered$/m,
  },
  badChoice('a waiting task that offers one alias instead of a list', { offered: 'scratch' }, /\boffered$/m),
  badChoice('a waiting task whose offers are null', { offered: null }, /\boffered$/m),
  badChoice('a waiting task that offers what is no alias', { offered: ['scratch', 7] }, /\boffered\[1\]$/m),
  badChoice(
    'a waiting task that offers a list inside its list',
    { offered: [['scratch']] },
    /\boffered\[0\]$/m,
  ),
  badChoice(
    'a waiting task whose card is named by its timestamp alone',
    { card: '1700000005.000200' },
    /\bcard$/m,
  ),
  badChoice('a waiting task whose card is null', { card: null }, /\bcard$/m),
  badChoice(
    'a waiting task whose card has no timestamp',
    { card: { channel: 'D0000000001' } },
    /\bcard\.ts$/m,
  ),
  badChoice(
    'a waiting task whose card is a thread instead of a message',
    { card: { channel: 'D0000000001', threadTs: '1700000005.000100' } },
    /Unrecognized key: "threadTs"/,
  ),
  {
    name: 'a waiting task without a thread',
    collection: 'choices',
    record: omit(choice(), 'thread'),
    complaint: /\bthread$/m,
  },
  badChoice(
    'a waiting task whose thread is a message instead of a thread',
    { thread: { channel: 'D0000000001', ts: '1700000005.000100' } },
    /\bthread\b/m,
  ),
  {
    name: 'a waiting task that does not say when it was made',
    collection: 'choices',
    record: omit(choice(), 'createdAt'),
    complaint: /\bcreatedAt$/m,
  },
  badChoice('a waiting task made at a time in a string', { createdAt: '1700000000600' }, /\bcreatedAt$/m),
  badChoice('a waiting task that names its project', { project: 'scratch' }, /Unrecognized key: "project"/),
  badChoice('a waiting task with a state', { state: 'pending' }, /Unrecognized key: "state"/),
];

/** How a record of each collection is put. */
const PUT: Record<Malformed['collection'], (store: Store, record: Record<string, unknown>) => void> = {
  sessions: (store, record) => store.putSession(record as SessionRecord),
  approvals: (store, record) => store.putApproval(record as ApprovalRecord),
  pendingPosts: (store, record) => store.putPendingPost(record as PendingPost),
  choices: (store, record) => store.putChoice(record as ChoiceRecord),
};

function deepFreeze<Value>(value: Value): Value {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------- shared suite

const variants: { name: string; file: () => string | undefined }[] = [
  { name: 'in memory', file: () => undefined },
  { name: 'file', file: () => join(dir, 'state.json') },
];

for (const variant of variants) {
  describe(`store (${variant.name})`, () => {
    function open(options: { dedupeTtlMs?: number } = {}): { store: Store; clock: FakeClock } {
      const clock = fakeClock();
      return { store: createStore({ file: variant.file(), clock, ...options }), clock };
    }

    describe('claim', () => {
      it('is true the first time a key is seen and false afterwards', () => {
        const { store, clock } = open();
        assert.equal(store.claim('D0000000001:1.1', clock.now()), true);
        assert.equal(store.claim('D0000000001:1.1', clock.now()), false);
        assert.equal(store.claim('D0000000001:1.1', clock.now() + 1), false);
        assert.equal(store.claim('D0000000001:1.2', clock.now()), true);
      });

      it('forgets a key only once it is older than the TTL', () => {
        const { store, clock } = open({ dedupeTtlMs: 1000 });
        assert.equal(store.claim('old', clock.now()), true);
        clock.advance(1000);
        assert.equal(store.claim('old', clock.now()), false, 'exactly as old as the TTL is still remembered');
        clock.advance(1);
        assert.equal(store.claim('old', clock.now()), true, 'older than the TTL is forgotten');
      });

      it('prunes old keys and keeps younger ones', () => {
        const { store, clock } = open({ dedupeTtlMs: 1000 });
        store.claim('first', clock.now());
        clock.advance(600);
        store.claim('second', clock.now());
        clock.advance(600);
        assert.equal(store.claim('second', clock.now()), false);
        assert.equal(store.claim('first', clock.now()), true);
      });

      it('remembers keys for 24 hours by default', () => {
        assert.equal(DEFAULT_DEDUPE_TTL_MS, 24 * HOUR);
        const { store, clock } = open();
        store.claim('key', clock.now());
        clock.advance(24 * HOUR);
        assert.equal(store.claim('key', clock.now()), false);
        clock.advance(1);
        assert.equal(store.claim('key', clock.now()), true);
      });

      const staleTimes: { name: string; at: (now: number) => number }[] = [
        { name: 'a chat timestamp in seconds', at: () => 1_700_000_000.0001 },
        { name: 'zero', at: () => 0 },
        { name: 'a negative time', at: () => -1 },
        { name: 'a time older than the TTL', at: (now) => now - 2000 },
      ];

      for (const { name, at } of staleTimes) {
        it(`remembers a key for the whole TTL when it was claimed at ${name}`, () => {
          const { store, clock } = open({ dedupeTtlMs: 1000 });
          const staleAt = at(clock.now());
          assert.equal(store.claim('late', staleAt), true);
          assert.equal(store.claim('other', clock.now()), true, 'a later call prunes');
          assert.equal(store.claim('late', staleAt), false, 'the same delivery again is a duplicate');

          clock.advance(1000);
          assert.equal(store.claim('late', staleAt), false, 'still remembered at exactly the TTL');
          clock.advance(1);
          assert.equal(store.claim('late', staleAt), true, 'forgotten once the TTL has passed');
        });
      }

      it('keeps a key claimed at a future time at least as long as the TTL', () => {
        const { store, clock } = open({ dedupeTtlMs: 1000 });
        assert.equal(store.claim('ahead', clock.now() + 500), true);
        clock.advance(1500);
        assert.equal(store.claim('ahead', clock.now()), false);
        clock.advance(1);
        assert.equal(store.claim('ahead', clock.now()), true);
      });

      for (const broken of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        it(`throws and forgets nothing when the clock reports ${broken}`, () => {
          let now = T0;
          const clock: Clock = { now: () => now, after: () => () => {}, soon: () => {} };
          const store = createStore({ file: variant.file(), clock, dedupeTtlMs: 1000 });
          assert.equal(store.claim('seen', T0), true);

          now = broken;
          assert.throws(() => store.claim('next', T0), /clock/);
          assert.throws(() => store.claim('seen', T0), /clock/);

          now = T0;
          assert.equal(store.claim('seen', T0), false, 'the earlier claim survived the broken clock');
          assert.equal(store.claim('next', T0), true, 'the refused claim was not recorded');
        });
      }

      it('rejects a TTL that would disable de-duplication', () => {
        for (const dedupeTtlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
          assert.throws(() => open({ dedupeTtlMs }), /dedupeTtlMs/, String(dedupeTtlMs));
        }
      });
    });

    describe('sessions', () => {
      it('stores, replaces and lists records in insertion order', () => {
        const { store } = open();
        assert.equal(store.getSession('s-1'), undefined);
        assert.deepEqual(store.listSessions(), []);

        store.putSession(session({ id: 's-1' }));
        store.putSession(session({ id: 's-2', title: 'second' }));
        store.putSession(session({ id: 's-1', phase: 'running' }));

        assert.deepEqual(store.getSession('s-1'), session({ id: 's-1', phase: 'running' }));
        assert.deepEqual(
          store.listSessions().map((record) => [record.id, record.phase]),
          [
            ['s-1', 'running'],
            ['s-2', 'idle'],
          ],
        );
      });

      it('finds a session by channel and thread together', () => {
        const { store } = open();
        const thread = { channel: 'C0000000002', threadTs: '1700000002.000100' };
        store.putSession(session({ id: 's-1', thread }));

        assert.equal(store.findSessionByThread(thread)?.id, 's-1');
        const misses = [
          { channel: 'C0000000003', threadTs: thread.threadTs },
          { channel: thread.channel, threadTs: '1700000002.000200' },
        ];
        for (const miss of misses) assert.equal(store.findSessionByThread(miss), undefined);
      });

      it('returns the most recently created session of a thread', () => {
        const { store } = open();
        const thread = { channel: 'C0000000002', threadTs: '1700000002.000100' };
        store.putSession(session({ id: 'newer', thread, createdAt: T0 + 2 }));
        store.putSession(session({ id: 'older', thread, createdAt: T0 + 1 }));
        assert.equal(store.findSessionByThread(thread)?.id, 'newer');

        store.putSession(session({ id: 'same-time', thread, createdAt: T0 + 2 }));
        assert.equal(store.findSessionByThread(thread)?.id, 'same-time', 'ties go to the later insertion');
      });

      it('drops optional fields that are undefined, as a restart would', () => {
        const { store } = open();
        store.putSession(
          session({
            agentSessionId: undefined,
            controlTs: undefined,
            project: undefined,
            activityTs: undefined,
            processGroupsAt: undefined,
          }),
        );
        const stored = store.getSession('s-1');
        assert.ok(stored);
        for (const key of ['agentSessionId', 'controlTs', 'project', 'activityTs', 'processGroupsAt']) {
          assert.equal(key in stored, false, key);
        }
      });

      it('stores where the activity message is and when the process groups were read', () => {
        const { store } = open();
        const busy = session({ phase: 'running', activityTs: ACTIVITY_TS, processGroupsAt: T0 + 7 });
        store.putSession(busy);

        assert.deepEqual(store.getSession('s-1'), busy);
        assert.deepEqual(store.listSessions(), [busy]);
        assert.deepEqual(store.findSessionByThread(busy.thread), busy);
      });

      it('forgets the activity message and the reading time when a record is put without them', () => {
        const { store } = open();
        store.putSession(session({ activityTs: ACTIVITY_TS, processGroupsAt: T0 + 7 }));
        store.putSession(session());

        const stored = store.getSession('s-1');
        assert.deepEqual(stored, session());
        assert.ok(stored);
        for (const key of ['activityTs', 'processGroupsAt']) assert.equal(key in stored, false, key);
      });

      it('stores the messages that wait for an agent, oldest first', () => {
        const { store } = open();
        const queued = session({ phase: 'queued', waiting: waiting() });
        store.putSession(queued);

        assert.deepEqual(store.getSession('s-1')?.waiting, waiting());
        assert.deepEqual(store.getSession('s-1'), queued);
        assert.deepEqual(store.listSessions(), [queued]);
        assert.deepEqual(store.findSessionByThread(queued.thread), queued);
      });

      it('keeps the waiting messages in the order of the record, whatever their ids are', () => {
        const { store } = open();
        const messages = [
          { id: '1700000009.000100', text: 'third in time, first in the list' },
          { id: 'm-2', text: 'a generated id' },
          { id: '1700000001.000100', text: 'first in time, last in the list' },
        ];
        store.putSession(session({ waiting: messages }));

        assert.deepEqual(store.getSession('s-1')?.waiting, messages);
      });

      it('forgets the waiting messages a record is put without', () => {
        const { store } = open();
        const [first, second] = waiting();
        assert.ok(first && second);
        store.putSession(session({ phase: 'queued', waiting: [first, second] }));

        store.putSession(session({ phase: 'queued', waiting: [second] }));
        assert.deepEqual(store.getSession('s-1')?.waiting, [second], 'a retracted message is gone');

        store.putSession(session({ phase: 'running', waiting: [] }));
        assert.deepEqual(store.getSession('s-1')?.waiting, [], 'messages handed to the agent are gone');
      });

      // A clock in a test may start at zero, and a clock may report fractions of a millisecond.
      for (const at of [0, 0.5, T0]) {
        it(`accepts ${at} as the time the process groups were read`, () => {
          const { store } = open();
          store.putSession(session({ processGroupsAt: at }));
          assert.equal(store.getSession('s-1')?.processGroupsAt, at);
        });
      }

      it('removes a record and keeps the order of the others', () => {
        const { store } = open();
        const ids = () => store.listSessions().map((record) => record.id);
        for (const id of ['s-3', 's-1', 's-2']) store.putSession(session({ id }));

        store.removeSession('s-1');

        assert.equal(store.getSession('s-1'), undefined);
        assert.deepEqual(ids(), ['s-3', 's-2']);

        store.putSession(session({ id: 's-1' }));
        assert.deepEqual(ids(), ['s-3', 's-2', 's-1'], 'a record added again goes to the end');
      });

      it('no longer finds a removed session by its thread', () => {
        const { store } = open();
        const thread = { channel: 'C0000000002', threadTs: '1700000002.000100' };
        store.putSession(session({ id: 'older', thread, createdAt: T0 + 1 }));
        store.putSession(session({ id: 'newer', thread, createdAt: T0 + 2 }));

        store.removeSession('newer');
        assert.equal(store.findSessionByThread(thread)?.id, 'older');

        store.removeSession('older');
        assert.equal(store.findSessionByThread(thread), undefined);
      });

      it('ignores the removal of an id it does not hold', () => {
        const { store } = open();
        store.putSession(session({ id: 's-1' }));
        store.putApproval(approval({ id: 's-1' }));

        store.removeSession('never-existed');
        store.removeSession('');
        store.removeSession('s-1');
        store.removeSession('s-1');

        assert.deepEqual(store.listSessions(), []);
        assert.deepEqual(
          store.listApprovals(),
          [approval({ id: 's-1' })],
          'an approval with the same id stays',
        );
      });
    });

    describe('approvals', () => {
      it('stores, replaces and lists records in insertion order', () => {
        const { store } = open();
        assert.equal(store.getApproval('a-1'), undefined);

        store.putApproval(approval({ id: 'a-1' }));
        store.putApproval(approval({ id: 'a-2' }));
        store.putApproval(approval({ id: 'a-1', state: 'approved', resolvedAt: T0 + 99 }));

        assert.deepEqual(
          store.getApproval('a-1'),
          approval({ id: 'a-1', state: 'approved', resolvedAt: T0 + 99 }),
        );
        assert.deepEqual(
          store.listApprovals().map((record) => [record.id, record.state]),
          [
            ['a-1', 'approved'],
            ['a-2', 'pending'],
          ],
        );
      });

      for (const state of APPROVAL_STATES) {
        it(`stores an approval that is ${state}`, () => {
          const { store } = open();
          const record = state === 'pending' ? approval({ state }) : approval({ state, resolvedAt: T0 + 60 });
          store.putApproval(record);

          assert.deepEqual(store.getApproval('a-1'), record);
          assert.deepEqual(store.listApprovals(), [record]);
        });
      }

      for (const offers of OFFERS) {
        it(`stores an approval that offers ${offers.length === 0 ? 'nothing' : offers.join(', ')}`, () => {
          const { store } = open();
          store.putApproval(approval({ offers: [...offers] }));

          assert.deepEqual(store.getApproval('a-1')?.offers, offers);
          assert.deepEqual(store.listApprovals(), [approval({ offers: [...offers] })]);
        });
      }

      it('removes a record and keeps the order of the others', () => {
        const { store } = open();
        const ids = () => store.listApprovals().map((record) => record.id);
        for (const id of ['a-3', 'a-1', 'a-2']) store.putApproval(approval({ id }));

        store.removeApproval('a-1');

        assert.equal(store.getApproval('a-1'), undefined);
        assert.deepEqual(ids(), ['a-3', 'a-2']);

        store.putApproval(approval({ id: 'a-1' }));
        assert.deepEqual(ids(), ['a-3', 'a-2', 'a-1'], 'a record added again goes to the end');
      });

      it('ignores the removal of an id it does not hold', () => {
        const { store } = open();
        store.putApproval(approval({ id: 'a-1' }));
        store.putSession(session({ id: 'a-1' }));

        store.removeApproval('never-existed');
        store.removeApproval('');
        store.removeApproval('a-1');
        store.removeApproval('a-1');

        assert.deepEqual(store.listApprovals(), []);
        assert.deepEqual(store.listSessions(), [session({ id: 'a-1' })], 'a session with the same id stays');
      });
    });

    describe('tasks that wait for their project', () => {
      it('stores, replaces and lists records in insertion order', () => {
        const { store } = open();
        assert.equal(store.getChoice('c-1'), undefined);
        assert.deepEqual(store.listChoices(), []);

        store.putChoice(choice({ id: 'c-1' }));
        store.putChoice(bareChoice('c-2'));
        store.putChoice(choice({ id: 'c-1', createdAt: T0 + 999 }));

        assert.deepEqual(store.getChoice('c-1'), choice({ id: 'c-1', createdAt: T0 + 999 }));
        assert.deepEqual(store.getChoice('c-2'), bareChoice('c-2'));
        assert.deepEqual(
          store.listChoices().map((record) => [record.id, record.createdAt]),
          [
            ['c-1', T0 + 999],
            ['c-2', T0 + 700],
          ],
          'a replaced record keeps its place',
        );
      });

      it('stores a record as it is written first, and again once it knows where its card is', () => {
        const { store } = open();
        const first = bareChoice();
        store.putChoice(first);
        assert.deepEqual(store.getChoice('c-2'), first);
        for (const key of ['agent', 'mode', 'card']) {
          assert.equal(key in (store.getChoice('c-2') ?? {}), false, `no ${key} is made up`);
        }

        const placed: ChoiceRecord = { ...first, card: { channel: 'D0000000001', ts: '1700000006.000200' } };
        store.putChoice(placed);
        assert.deepEqual(store.getChoice('c-2'), placed);
        assert.deepEqual(store.listChoices(), [placed]);
      });

      for (const agent of ['claude', 'codex'] as const) {
        for (const mode of ['ask', 'auto'] as const) {
          it(`stores a task whose message named the agent ${agent} and the mode ${mode}`, () => {
            const { store } = open();
            store.putChoice(choice({ agent, mode }));
            assert.deepEqual(store.getChoice('c-1'), choice({ agent, mode }));
          });
        }
      }

      it('stores what a task offers in the order of its buttons, also when it offers nothing', () => {
        const { store } = open();
        for (const offered of [[], ['scratch'], ['website', 'scratch', 'docs'], ['a', 'a']]) {
          store.putChoice(choice({ offered: [...offered] }));
          assert.deepEqual(store.getChoice('c-1')?.offered, offered);
        }
      });

      it('finds the task that waits in a thread, and of several the one that was made last', () => {
        const { store } = open();
        const thread = { channel: 'D0000000001', threadTs: '1700000007.000100' };
        assert.equal(store.findChoiceByThread(thread), undefined);

        store.putChoice(choice({ id: 'older', thread, createdAt: T0 + 1 }));
        store.putChoice(choice({ id: 'elsewhere', createdAt: T0 + 3 }));
        store.putChoice(choice({ id: 'newer', thread, createdAt: T0 + 2 }));

        assert.equal(store.findChoiceByThread(thread)?.id, 'newer');
        assert.equal(store.findChoiceByThread(choice().thread)?.id, 'elsewhere');
        assert.equal(store.findChoiceByThread({ ...thread, channel: 'C0000000002' }), undefined);
        assert.equal(
          store.findChoiceByThread({ ...thread, threadTs: '1700000007.000200' }),
          undefined,
          'another thread of the same conversation',
        );
      });

      it('finds a task by its thread whatever lives in that thread besides', () => {
        const { store } = open();
        const { thread } = choice();
        store.putSession(session({ id: 's-9', thread }));
        assert.equal(store.findChoiceByThread(thread), undefined, 'a session is no waiting task');
        store.putChoice(choice());
        assert.deepEqual(store.findChoiceByThread(thread), choice());
        assert.equal(store.findSessionByThread(thread)?.id, 's-9', 'and a waiting task is no session');
      });

      it('removes a record and keeps the order of the others', () => {
        const { store } = open();
        const ids = () => store.listChoices().map((record) => record.id);
        for (const id of ['c-3', 'c-1', 'c-2']) store.putChoice(choice({ id }));

        store.removeChoice('c-1');

        assert.equal(store.getChoice('c-1'), undefined);
        assert.deepEqual(ids(), ['c-3', 'c-2']);

        store.putChoice(choice({ id: 'c-1' }));
        assert.deepEqual(ids(), ['c-3', 'c-2', 'c-1'], 'a record added again goes to the end');
      });

      it('no longer finds a removed task by its thread', () => {
        const { store } = open();
        const { thread } = choice();
        store.putChoice(choice({ id: 'older', createdAt: T0 + 1 }));
        store.putChoice(choice({ id: 'newer', createdAt: T0 + 2 }));

        store.removeChoice('newer');
        assert.equal(store.findChoiceByThread(thread)?.id, 'older');

        store.removeChoice('older');
        assert.equal(store.findChoiceByThread(thread), undefined);
      });

      it('ignores the removal of an id it does not hold', () => {
        const { store } = open();
        store.putChoice(choice({ id: 'c-1' }));
        store.putSession(session({ id: 'c-1' }));

        store.removeChoice('never-existed');
        store.removeChoice('');
        store.removeChoice('c-1');
        store.removeChoice('c-1');

        assert.deepEqual(store.listChoices(), []);
        assert.deepEqual(store.listSessions(), [session({ id: 'c-1' })], 'a session with the same id stays');
      });

      it('keeps the record and the card that asks together, or neither', () => {
        const { store } = open();
        const failure = new Error('the card could not be handed over');

        assert.throws(
          () =>
            store.batch(() => {
              store.putChoice(bareChoice());
              store.putPendingPost(cardPost('p-1'));
              assert.deepEqual(store.getChoice('c-2'), bareChoice(), 'seen inside the batch');
              throw failure;
            }),
          (error) => error === failure,
        );
        assert.deepEqual(store.listChoices(), []);
        assert.deepEqual(store.listPendingPosts(), []);

        store.batch(() => {
          store.putChoice(bareChoice());
          store.putPendingPost(cardPost('p-1'));
        });
        assert.deepEqual(store.listChoices(), [bareChoice()]);
        assert.deepEqual(store.listPendingPosts(), [cardPost('p-1')]);

        // The end of a choice is one batch as well: the record goes and the line is kept.
        assert.throws(() =>
          store.batch(() => {
            store.removeChoice('c-2');
            store.putPendingPost(replacementPost('p-2'));
            throw failure;
          }),
        );
        assert.deepEqual(store.listChoices(), [bareChoice()], 'the record is back');
        assert.deepEqual(store.listPendingPosts(), [cardPost('p-1')]);
      });

      it('does not keep the object it was given, and hands out copies', () => {
        const { store } = open();
        const given = choice();
        store.putChoice(given);
        given.message.text = 'changed';
        given.offered.push('changed');
        given.thread.channel = 'C0000000009';
        if (given.card) given.card.ts = 'changed';
        assert.deepEqual(store.getChoice('c-1'), choice());

        const readers: readonly (() => ChoiceRecord | undefined)[] = [
          () => store.getChoice('c-1'),
          () => store.findChoiceByThread(choice().thread),
          () => store.listChoices()[0],
        ];
        for (const read of readers) {
          const handed = read();
          assert.ok(handed?.card);
          handed.message.text = 'changed';
          handed.offered.length = 0;
          handed.card.channel = 'changed';
          handed.createdAt = 0;
          assert.deepEqual(read(), choice());
          assert.notEqual(read(), read(), 'every call returns a new object');
        }
        const list = store.listChoices();
        list.length = 0;
        assert.deepEqual(store.listChoices(), [choice()]);
      });
    });

    describe('pending posts', () => {
      it('keeps insertion order through replacement and removal', () => {
        const { store } = open();
        const ids = () => store.listPendingPosts().map((post) => post.id);

        for (const id of ['p-3', 'p-1', 'p-2']) store.putPendingPost(markdownPost(id));
        assert.deepEqual(ids(), ['p-3', 'p-1', 'p-2']);

        store.putPendingPost({ ...cardPost('p-1'), createdAt: T0 + 77 });
        assert.deepEqual(ids(), ['p-3', 'p-1', 'p-2'], 'a replaced post keeps its place');
        assert.equal(store.listPendingPosts()[1]?.createdAt, T0 + 77);

        store.removePendingPost('p-3');
        store.removePendingPost('never-existed');
        assert.deepEqual(ids(), ['p-1', 'p-2']);

        store.putPendingPost(markdownPost('p-3'));
        assert.deepEqual(ids(), ['p-1', 'p-2', 'p-3'], 'a post added again goes to the end');
      });

      it('lists the posts in the order they were put, whatever their creation times and threads are', () => {
        const { store } = open();
        // The creation times run backwards: the order of the list is the order of the puts.
        const posts = [filePost('p-4'), markdownPost('p-2'), replacementPost('p-9'), cardPost('p-1')].map(
          (post, index) => ({ ...post, createdAt: T0 + 100 - index }),
        );
        for (const post of posts) store.putPendingPost(post);

        assert.deepEqual(store.listPendingPosts(), posts);
      });

      const shapes: { name: string; post: PendingPost }[] = [
        { name: 'Markdown', post: markdownPost('p-1') },
        { name: 'a card', post: cardPost('p-1') },
        { name: 'a file with a title and messages to post in its place', post: filePost('p-1') },
        {
          name: 'a file without a title',
          post: {
            id: 'p-1',
            to: { channel: 'C0000000002' },
            item: { kind: 'file', file: { name: 'answer.md', content: '' } },
            createdAt: T0 + 40,
          },
        },
        { name: 'a card that replaces a message', post: replacementPost('p-1') },
        {
          name: 'Markdown with alternatives',
          post: {
            ...markdownPost('p-1'),
            alternatives: [
              { kind: 'card', card: { fallback: 'answer', lines: ['answer p-1'] } },
              { kind: 'markdown', text: 'the answer could not be posted' },
            ],
          },
        },
        { name: 'Markdown without alternatives left', post: { ...markdownPost('p-1'), alternatives: [] } },
        { name: 'Markdown of a session', post: { ...markdownPost('p-1'), sessionId: 's-1' } },
      ];

      for (const { name, post } of shapes) {
        it(`stores a post that sends ${name} exactly as it was put`, () => {
          const { store } = open();
          store.putPendingPost(structuredClone(post));
          assert.deepEqual(store.listPendingPosts(), [post]);
        });
      }

      it('forgets what a post is put again without', () => {
        const { store } = open();
        store.putPendingPost({ ...filePost('p-1'), replaces: { channel: 'D0000000001', ts: ACTIVITY_TS } });
        store.putPendingPost(markdownPost('p-1'));

        const [stored] = store.listPendingPosts();
        assert.deepEqual(stored, markdownPost('p-1'));
        assert.ok(stored);
        for (const key of ['replaces', 'alternatives', 'sessionId']) assert.equal(key in stored, false, key);
      });

      it('drops optional fields that are undefined, as a restart would', () => {
        const { store } = open();
        store.putPendingPost({
          ...markdownPost('p-1'),
          replaces: undefined,
          alternatives: undefined,
          sessionId: undefined,
        });

        const [stored] = store.listPendingPosts();
        assert.ok(stored);
        for (const key of ['replaces', 'alternatives', 'sessionId']) assert.equal(key in stored, false, key);
      });
    });

    describe('values', () => {
      it('stores and overwrites strings', () => {
        const { store } = open();
        assert.equal(store.getValue('tokens:day'), undefined);
        store.setValue('tokens:day', '1');
        store.setValue('other', '');
        store.setValue('tokens:day', '2');
        assert.equal(store.getValue('tokens:day'), '2');
        assert.equal(store.getValue('other'), '');
      });
    });

    describe('batch', () => {
      it('returns what its function returned', () => {
        const { store } = open();
        const result = { delivered: true };
        const promise = Promise.resolve(result);

        assert.equal(
          store.batch(() => result),
          result,
        );
        assert.equal(
          store.batch(() => promise),
          promise,
          'a promise is handed back as it is',
        );
        assert.equal(
          store.batch(() => undefined),
          undefined,
        );
      });

      it('keeps every change its function made', () => {
        const { store, clock } = open();
        fill(store);

        store.batch(() => oneInput(store, clock.now()));

        assert.deepEqual(shown(store), AFTER_ONE_INPUT);
        assert.equal(store.claim(INPUT_KEY, clock.now()), false, 'the claim of the batch is remembered');
      });

      it('shows a change to every read from the moment it is made', () => {
        const { store, clock } = open();
        fill(store);

        store.batch(() => {
          store.putSession(RUNNING);
          assert.deepEqual(store.getSession('s-1'), RUNNING);
          assert.deepEqual(store.findSessionByThread(RUNNING.thread), RUNNING);

          store.putSession(QUEUED);
          store.removeSession('s-2');
          assert.equal(store.getSession('s-2'), undefined);
          assert.deepEqual(store.listSessions(), [RUNNING, QUEUED]);

          store.putApproval(APPROVED);
          assert.deepEqual(store.getApproval('a-1'), APPROVED);
          store.putApproval(ASKED);
          store.removeApproval('a-2');
          assert.deepEqual(store.listApprovals(), [APPROVED, ASKED]);

          store.removePendingPost('p-1');
          store.putPendingPost(markdownPost('p-5'));
          store.putPendingPost(FILE_AGAIN);
          assert.deepEqual(store.listPendingPosts(), AFTER_ONE_INPUT.pendingPosts);

          store.setValue(COUNTER, '13000');
          assert.equal(store.getValue(COUNTER), '13000');

          assert.equal(store.claim(INPUT_KEY, clock.now()), true);
          assert.equal(
            store.claim(INPUT_KEY, clock.now()),
            false,
            'a claim of the batch is seen in the batch',
          );
        });

        assert.deepEqual(shown(store), AFTER_ONE_INPUT);
      });

      it('keeps nothing when its function throws, and throws the error on', () => {
        const { store, clock } = open();
        fill(store);
        const failure = new Error('the input could not be applied');

        assert.throws(
          () =>
            store.batch(() => {
              oneInput(store, clock.now());
              assert.deepEqual(
                shown(store),
                AFTER_ONE_INPUT,
                'the changes were made before the function threw',
              );
              throw failure;
            }),
          (error) => error === failure,
        );

        assert.deepEqual(shown(store), FILLED);
        for (const claim of VERSION_1_FIXTURE.claims) {
          assert.equal(store.claim(claim.key, clock.now()), false, `${claim.key} is still remembered`);
        }
        assert.equal(store.claim(INPUT_KEY, clock.now()), true, 'the claim of the batch was not kept');
      });

      it('throws on what its function threw, whatever that is', () => {
        const { store } = open();
        for (const thrown of ['a string', 0, null, undefined, { reason: 'an object' }]) {
          assert.throws(
            () =>
              store.batch(() => {
                store.setValue('k', 'v');
                throw thrown;
              }),
            (error) => error === thrown,
          );
          assert.equal(store.getValue('k'), undefined);
        }
      });

      it('keeps the changes of an inner batch only when the outermost batch returns', () => {
        const { store } = open();
        const failure = new Error('the input could not be applied');

        assert.throws(
          () =>
            store.batch(() => {
              store.setValue('outer', 'changed');
              store.batch(() => {
                store.putSession(QUEUED);
                store.batch(() => store.putApproval(ASKED));
              });
              assert.deepEqual(store.getSession('s-3'), QUEUED, 'seen once the inner batch has returned');
              assert.deepEqual(store.getApproval('a-3'), ASKED);
              throw failure;
            }),
          (error) => error === failure,
        );

        assert.deepEqual(store.listSessions(), []);
        assert.deepEqual(store.listApprovals(), []);
        assert.equal(store.getValue('outer'), undefined);
      });

      it('takes back only the inner batch when the outer function catches what it threw', () => {
        const { store } = open();
        const failure = new Error('this part could not be applied');

        store.batch(() => {
          store.setValue('first', 'outer');
          store.putSession(RUNNING);

          assert.throws(
            () =>
              store.batch(() => {
                store.setValue('first', 'inner');
                store.putSession(QUEUED);
                store.removeSession('s-1');
                throw failure;
              }),
            (error) => error === failure,
          );
          assert.equal(store.getValue('first'), 'outer', 'as it was when the inner batch began');
          assert.deepEqual(store.listSessions(), [RUNNING]);

          store.setValue('second', 'outer');
        });

        assert.equal(store.getValue('first'), 'outer');
        assert.equal(store.getValue('second'), 'outer');
        assert.deepEqual(store.listSessions(), [RUNNING]);
      });

      it('goes on when its function catches the refusal of a record', () => {
        const { store } = open();

        store.batch(() => {
          store.setValue(COUNTER, '1');
          assert.throws(
            () => store.putPendingPost({ ...markdownPost('p-9'), item: { kind: 'reaction' } } as never),
            /refusing to store an invalid pending post/,
          );
          store.putSession(session());
        });

        assert.deepEqual(shown(store), {
          sessions: [session()],
          approvals: [],
          pendingPosts: [],
          counter: '1',
        });
      });

      it('keeps the batches that follow one that failed', () => {
        const { store, clock } = open();
        fill(store);
        assert.throws(
          () =>
            store.batch(() => {
              oneInput(store, clock.now());
              throw new Error('the input could not be applied');
            }),
          /could not be applied/,
        );

        store.batch(() => oneInput(store, clock.now()));

        assert.deepEqual(shown(store), AFTER_ONE_INPUT);
      });
    });

    describe('copies', () => {
      it('does not keep the object it was given', () => {
        const { store } = open();
        const givenSession = session({ waiting: waiting() });
        const givenApproval = approval();
        const givenPost = cardPost('p-1');
        const givenFile = filePost('p-2');
        const givenReplacement = replacementPost('p-3');
        store.putSession(givenSession);
        store.putApproval(givenApproval);
        store.putPendingPost(givenPost);
        store.putPendingPost(givenFile);
        store.putPendingPost(givenReplacement);

        givenSession.phase = 'failed';
        givenSession.processGroups.push(1);
        givenSession.thread.channel = 'C0000000009';
        if (givenSession.waiting[0]) givenSession.waiting[0].text = 'changed';
        givenSession.waiting.push({ id: 'm-9', text: 'added' });
        givenApproval.state = 'approved';
        givenApproval.offers.pop();
        if (givenApproval.message) givenApproval.message.ts = 'changed';
        givenPost.to.channel = 'C0000000009';
        if (givenPost.item.kind === 'card') givenPost.item.card.lines.push('changed');
        if (givenFile.item.kind === 'file') givenFile.item.file.content = 'changed';
        givenFile.alternatives?.pop();
        if (givenReplacement.replaces) givenReplacement.replaces.ts = 'changed';

        assert.deepEqual(store.getSession('s-1'), session({ waiting: waiting() }));
        assert.deepEqual(store.getApproval('a-1'), approval());
        assert.deepEqual(store.listPendingPosts(), [
          cardPost('p-1'),
          filePost('p-2'),
          replacementPost('p-3'),
        ]);
      });

      const readers: { name: string; read: (store: Store) => unknown; damage: (store: Store) => void }[] = [
        {
          name: 'getSession',
          read: (store) => store.getSession('s-1'),
          damage: (store) => {
            const record = store.getSession('s-1');
            assert.ok(record);
            record.phase = 'failed';
            record.processGroups.push(1);
            record.thread.threadTs = 'changed';
            if (record.waiting[0]) record.waiting[0].text = 'changed';
            record.waiting.pop();
          },
        },
        {
          name: 'findSessionByThread',
          read: (store) => store.findSessionByThread(session().thread),
          damage: (store) => {
            const record = store.findSessionByThread(session().thread);
            assert.ok(record);
            record.title = 'changed';
            record.processGroups.length = 0;
            record.waiting.length = 0;
          },
        },
        {
          name: 'listSessions',
          read: (store) => store.listSessions(),
          damage: (store) => {
            const list = store.listSessions();
            assert.ok(list[0]);
            list[0].mode = 'auto';
            list[0].waiting.push({ id: 'm-9', text: 'added' });
            list.length = 0;
          },
        },
        {
          name: 'getApproval',
          read: (store) => store.getApproval('a-1'),
          damage: (store) => {
            const record = store.getApproval('a-1');
            assert.ok(record?.message);
            record.state = 'approved';
            record.message.channel = 'changed';
            record.offers.push('approve_auto');
          },
        },
        {
          name: 'listApprovals',
          read: (store) => store.listApprovals(),
          damage: (store) => {
            const list = store.listApprovals();
            assert.ok(list[0]);
            list[0].summary = 'changed';
            list[0].offers.length = 0;
            list.pop();
          },
        },
        {
          name: 'listPendingPosts',
          read: (store) => store.listPendingPosts(),
          damage: (store) => {
            const list = store.listPendingPosts();
            const [first, second, third] = list;
            assert.ok(first && first.item.kind === 'card');
            assert.ok(second && second.item.kind === 'file');
            assert.ok(third?.replaces);
            first.to.threadTs = 'changed';
            first.item.card.buttons?.pop();
            second.item.file.content = 'changed';
            second.alternatives?.pop();
            third.replaces.ts = 'changed';
            list.reverse();
          },
        },
      ];

      for (const reader of readers) {
        it(`${reader.name} hands out a copy`, () => {
          const { store } = open();
          store.putSession(session({ waiting: waiting() }));
          store.putApproval(approval());
          store.putPendingPost(cardPost('p-1'));
          store.putPendingPost(filePost('p-2'));
          store.putPendingPost(replacementPost('p-3'));

          const before = reader.read(store);
          reader.damage(store);
          assert.deepEqual(reader.read(store), before);
          assert.notEqual(reader.read(store), before, 'every call returns a new object');
        });
      }
    });

    describe('invalid input', () => {
      const cases: { name: string; put: (store: Store) => void; complaint?: RegExp }[] = [
        {
          name: 'a session with a NaN cost',
          put: (store) => store.putSession(session({ costUsd: Number.NaN })),
        },
        {
          name: 'a session with an unknown field',
          put: (store) => store.putSession({ ...session(), surprise: true } as SessionRecord),
        },
        {
          name: 'a session with an unknown phase',
          put: (store) => store.putSession(session({ phase: 'sleeping' as SessionRecord['phase'] })),
        },
        {
          name: 'an approval with an unknown state',
          put: (store) => store.putApproval(approval({ state: 'maybe' as ApprovalRecord['state'] })),
        },
        ...MALFORMED.map(({ name, collection, record, complaint }) => ({
          name,
          put: (store: Store) => PUT[collection](store, record),
          complaint,
        })),
        ...[0, 1, -4242, 1.5].map((group) => ({
          name: `a session with the process group ${group}`,
          put: (store: Store) => store.putSession(session({ processGroups: [4242, group] })),
        })),
        ...NOT_A_READING_TIME.map(({ name, value }) => ({
          name: `a session whose process groups were read at ${name}`,
          put: (store: Store) => store.putSession(session({ processGroupsAt: value as number })),
        })),
        ...[Number.NaN, Number.POSITIVE_INFINITY].map((at) => ({
          name: `a waiting task made at the time ${at}`,
          put: (store: Store) => store.putChoice(choice({ createdAt: at })),
          complaint: /\bcreatedAt$/m,
        })),
        {
          name: 'a session whose activity message is not named by a string',
          put: (store) => store.putSession(session({ activityTs: 1_700_000_000.0004 as never })),
        },
        {
          name: 'a session whose activity message is null',
          put: (store) => store.putSession(session({ activityTs: null as never })),
        },
        {
          name: 'an approval in a state spelled another way',
          put: (store) => store.putApproval(approval({ state: 'canceled' as ApprovalRecord['state'] })),
        },
        { name: 'a claim at a time that is not a number', put: (store) => store.claim('k', Number.NaN) },
        { name: 'a claim at an infinite time', put: (store) => store.claim('k', Number.POSITIVE_INFINITY) },
        { name: 'a claim at a time in a string', put: (store) => store.claim('k', '1700000000000' as never) },
        { name: 'a value that is not a string', put: (store) => store.setValue('k', 1 as never) },
      ];

      for (const { name, put, complaint } of cases) {
        it(`refuses ${name} and stays unchanged`, () => {
          const { store, clock } = open();
          store.putSession(session({ id: 'kept' }));

          assert.throws(
            () => put(store),
            (error) => {
              assert.ok(error instanceof TypeError, 'a TypeError');
              assert.match(error.message, /refusing to store an invalid/);
              if (complaint !== undefined) assert.match(error.message, complaint);
              return true;
            },
          );

          assert.deepEqual(
            store.listSessions().map((record) => record.id),
            ['kept'],
          );
          assert.deepEqual(store.listApprovals(), []);
          assert.deepEqual(store.listPendingPosts(), []);
          assert.deepEqual(store.listChoices(), []);
          assert.equal(store.getValue('k'), undefined);
          assert.equal(store.claim('k', clock.now()), true, 'the refused claim was not recorded');
        });
      }
    });
  });
}

// ----------------------------------------------------------------------------- file only

describe('store file', () => {
  const stateFile = () => join(dir, 'state.json');
  const open = (file = stateFile(), clock: Clock = fakeClock()) => createStore({ file, clock });
  const onDisk = (file = stateFile()) => JSON.parse(readFileSync(file, 'utf8'));
  const mode = (path: string) => statSync(path).mode & 0o777;

  it('starts empty without creating a file when none exists', () => {
    const store = open();
    assert.deepEqual(store.listSessions(), []);
    assert.deepEqual(store.listApprovals(), []);
    assert.deepEqual(store.listPendingPosts(), []);
    assert.deepEqual(readdirSync(dir), []);
  });

  it('shows everything to a second store on the same file after a restart', () => {
    const clock = fakeClock();
    fill(open(stateFile(), clock));

    const restarted = open(stateFile(), clock);
    assert.deepEqual(restarted.listSessions(), VERSION_1_FIXTURE.sessions);
    assert.deepEqual(restarted.listApprovals(), VERSION_1_FIXTURE.approvals);
    assert.deepEqual(restarted.listPendingPosts(), VERSION_1_FIXTURE.pendingPosts);
    assert.equal(restarted.getValue('tokens:day'), '12345');
    assert.equal(restarted.findSessionByThread(session().thread)?.id, 's-1');
    for (const claim of VERSION_1_FIXTURE.claims) {
      assert.equal(restarted.claim(claim.key, clock.now()), false, claim.key);
    }
  });

  it('still refuses a late delivery after a restart, whatever time it was claimed at', () => {
    const clock = fakeClock();
    const first = createStore({ file: stateFile(), clock, dedupeTtlMs: 1000 });
    assert.equal(first.claim('late', 1_700_000_000.0001), true);

    const restarted = createStore({ file: stateFile(), clock, dedupeTtlMs: 1000 });
    assert.equal(restarted.claim('other', clock.now()), true);
    assert.equal(restarted.claim('late', 1_700_000_000.0001), false);
  });

  it('has every mutation on disk before the call returns', () => {
    const store = open();
    store.putSession(session());
    assert.equal(onDisk().sessions.length, 1);
    store.putPendingPost(markdownPost('p-1'));
    assert.equal(onDisk().pendingPosts.length, 1);
    store.removePendingPost('p-1');
    assert.equal(onDisk().pendingPosts.length, 0);
    store.setValue('k', 'v');
    assert.deepEqual(onDisk().values, [{ key: 'k', value: 'v' }]);
    store.putApproval(approval());
    assert.equal(onDisk().approvals.length, 1);
    store.removeApproval('a-1');
    assert.deepEqual(onDisk().approvals, []);
    store.removeSession('s-1');
    assert.deepEqual(onDisk().sessions, []);
  });

  it('does not bring a removed record back after a restart', () => {
    const clock = fakeClock();
    const store = open(stateFile(), clock);
    fill(store);
    store.removeSession('s-1');
    store.removeApproval('a-2');

    const restarted = open(stateFile(), clock);
    assert.deepEqual(
      restarted.listSessions().map((record) => record.id),
      ['s-2'],
    );
    assert.deepEqual(
      restarted.listApprovals().map((record) => record.id),
      ['a-1'],
    );
    assert.equal(restarted.findSessionByThread(session().thread), undefined);
  });

  it('writes the version 1 layout', () => {
    assert.equal(SCHEMA_VERSION, 1);
    fill(open());
    assert.deepEqual(onDisk(), VERSION_1_FIXTURE);
  });

  it('loads a version 1 fixture', () => {
    writeFileSync(stateFile(), JSON.stringify(VERSION_1_FIXTURE));
    const store = open();
    assert.deepEqual(store.listSessions(), VERSION_1_FIXTURE.sessions);
    assert.deepEqual(store.listApprovals(), VERSION_1_FIXTURE.approvals);
    assert.deepEqual(store.listPendingPosts(), VERSION_1_FIXTURE.pendingPosts);
    assert.equal(store.getValue('tokens:day'), '12345');
    assert.equal(store.claim('action:a-1', T0), false);
  });

  it('loads a state file of a build that knows no waiting tasks, with everything it holds and no waiting task', () => {
    // The fixture is such a file: this version, and no list of waiting tasks.
    assert.equal(VERSION_1_FIXTURE.schemaVersion, SCHEMA_VERSION);
    assert.equal('choices' in VERSION_1_FIXTURE, false);
    writeFileSync(stateFile(), JSON.stringify(VERSION_1_FIXTURE));
    const store = open();

    assert.deepEqual(shown(store), FILLED);
    for (const claim of VERSION_1_FIXTURE.claims) assert.equal(store.claim(claim.key, T0), false, claim.key);
    assert.deepEqual(store.listChoices(), []);
    assert.equal(store.getChoice('c-1'), undefined);
    assert.equal(store.findChoiceByThread(choice().thread), undefined);
    assert.deepEqual(inspectStateFile(stateFile()).sessions, { idle: 1, dormant: 1 });

    // The first task that waits is added to what the file held, and nothing of that is lost.
    store.putChoice(choice());
    assert.deepEqual(onDisk(), { ...VERSION_1_FIXTURE, choices: [choice()] });
    assert.deepEqual(shown(open()), FILLED);
    assert.deepEqual(open().listChoices(), [choice()]);
  });

  it('writes the list of waiting tasks only while a task waits: without one the file is one a build that knows no such list reads', () => {
    const store = open();
    fill(store);
    assert.equal('choices' in onDisk(), false);

    store.putChoice(bareChoice());
    store.putChoice(choice());
    assert.deepEqual(onDisk().choices, [bareChoice(), choice()]);
    assert.deepEqual(Object.keys(onDisk()).sort(), [...Object.keys(VERSION_1_FIXTURE), 'choices'].sort());

    store.removeChoice('c-2');
    assert.deepEqual(onDisk().choices, [choice()]);
    store.removeChoice('c-1');
    assert.deepEqual(onDisk(), VERSION_1_FIXTURE, 'the file a build without waiting tasks reads');
  });

  it('keeps the tasks that wait for their project across a restart, in the order they were put', () => {
    const store = open();
    const placed: ChoiceRecord = {
      ...bareChoice('c-3'),
      card: { channel: 'D0000000001', ts: '1700000006.000300' },
    };
    for (const record of [choice(), bareChoice(), placed]) store.putChoice(record);
    store.removeChoice('c-2');
    store.putChoice(bareChoice());

    const restarted = open();
    assert.deepEqual(restarted.listChoices(), [choice(), placed, bareChoice()]);
    assert.deepEqual(restarted.getChoice('c-1'), choice());
    assert.deepEqual(restarted.findChoiceByThread(bareChoice().thread), bareChoice());
    for (const key of ['agent', 'mode', 'card']) {
      assert.equal(key in (restarted.getChoice('c-2') ?? {}), false, `no ${key} appeared over the restart`);
    }
    assert.equal(restarted.getChoice('c-1')?.message.text, 'fix the tests\nand say which of them failed');
  });

  it('writes the record of a waiting task and the card that asks as one snapshot', () => {
    const store = open();
    fill(store);
    const before = readFileSync(stateFile(), 'utf8');
    store.batch(() => {
      store.putChoice(bareChoice());
      assert.equal(readFileSync(stateFile(), 'utf8'), before, 'nothing is written while the batch runs');
      store.putPendingPost(cardPost('p-9'));
    });
    assert.deepEqual(onDisk().choices, [bareChoice()]);
    assert.deepEqual(onDisk().pendingPosts.at(-1), cardPost('p-9'));
  });

  it('loads a snapshot whose sessions hold neither the activity message nor the reading time', () => {
    writeFileSync(stateFile(), JSON.stringify(VERSION_1_FIXTURE));
    const store = open();

    for (const record of store.listSessions()) {
      for (const key of ['activityTs', 'processGroupsAt']) {
        assert.equal(key in record, false, `${record.id} has ${key}`);
      }
    }

    const first = store.getSession('s-1');
    assert.ok(first);
    store.putSession({ ...first, activityTs: ACTIVITY_TS, processGroupsAt: T0 + 7 });
    assert.deepEqual(
      onDisk(),
      {
        ...VERSION_1_FIXTURE,
        sessions: [
          { ...session(), activityTs: ACTIVITY_TS, processGroupsAt: T0 + 7 },
          VERSION_1_FIXTURE.sessions[1],
        ],
      },
      'the record gained the two fields and everything else is as it was loaded',
    );
  });

  it('keeps the activity message, the reading time and a cancelled approval across a restart', () => {
    const busy = session({ phase: 'running', activityTs: ACTIVITY_TS, processGroupsAt: T0 + 7 });
    const cancelled = approval({ state: 'cancelled', resolvedAt: T0 + 60 });
    const store = open();
    store.putSession(busy);
    store.putApproval(cancelled);

    assert.deepEqual(onDisk(), {
      schemaVersion: 1,
      claims: [],
      sessions: [busy],
      approvals: [cancelled],
      pendingPosts: [],
      values: [],
    });

    const restarted = open();
    assert.deepEqual(restarted.listSessions(), [busy]);
    assert.deepEqual(restarted.findSessionByThread(busy.thread), busy);
    assert.deepEqual(restarted.listApprovals(), [cancelled]);
  });

  it('keeps an approval in every state across a restart', () => {
    const records = APPROVAL_STATES.map((state, index) => approval({ id: `a-${index + 1}`, state }));
    const store = open();
    for (const record of records) store.putApproval(record);

    assert.deepEqual(open().listApprovals(), records);
  });

  it('keeps what every approval offers and is bound to across a restart', () => {
    const records = OFFERS.map((offers, index) =>
      approval({ id: `a-${index + 1}`, subjectHash: `hash-${index + 1}`, offers: [...offers] }),
    );
    const store = open();
    for (const record of records) store.putApproval(record);

    assert.deepEqual(
      onDisk().approvals.map((record: ApprovalRecord) => [record.id, record.subjectHash, record.offers]),
      records.map((record) => [record.id, record.subjectHash, record.offers]),
    );
    assert.deepEqual(open().listApprovals(), records);
  });

  it('keeps the text of a waiting message exactly as it was typed across a restart', () => {
    const texts = [
      'add a changelog entry',
      '',
      '  padded with spaces and a tab\t',
      'line one\nline two\r\nline three\n',
      '한글과 emoji 🙂 and an accent é',
      '<@U0000000001> <!channel> &lt;not a tag&gt; "quoted" \\ `code`',
      'a line separator \u2028, a paragraph separator \u2029 and a null character \u0000',
      'half of a surrogate pair \ud83d on its own',
      'x'.repeat(20_000),
    ];
    const queued = session({
      phase: 'queued',
      waiting: texts.map((text, index) => ({ id: `m-${index + 1}`, text })),
    });
    open().putSession(queued);

    const restarted = open().getSession('s-1');
    assert.deepEqual(
      restarted?.waiting.map((message) => message.text),
      texts,
    );
    assert.deepEqual(restarted, queued);
  });

  it('lists the pending posts in the order they were put after a restart', () => {
    const ids = (store: Store) => store.listPendingPosts().map((post) => post.id);
    const store = open();
    // The creation times run backwards: the order of the list is the order of the puts.
    const posts = [
      filePost('p-4'),
      markdownPost('p-2'),
      replacementPost('p-9'),
      cardPost('p-1'),
      markdownPost('p-3'),
    ].map((post, index) => ({ ...post, createdAt: T0 + 100 - index }));
    for (const post of posts) store.putPendingPost(post);

    assert.deepEqual(open().listPendingPosts(), posts);

    store.putPendingPost({ ...cardPost('p-2'), createdAt: T0 + 900 });
    store.removePendingPost('p-9');
    store.putPendingPost(replacementPost('p-9'));
    store.batch(() => {
      store.putPendingPost(markdownPost('p-7'));
      store.putPendingPost(markdownPost('p-5'));
      store.removePendingPost('p-1');
    });
    const order = ['p-4', 'p-2', 'p-3', 'p-9', 'p-7', 'p-5'];
    assert.deepEqual(ids(store), order);

    const restarted = open();
    assert.deepEqual(
      ids(restarted),
      order,
      'a replaced post kept its place, a post put again went to the end',
    );
    assert.deepEqual(restarted.listPendingPosts(), store.listPendingPosts());

    restarted.removePendingPost('p-4');
    restarted.putPendingPost(markdownPost('p-3'));
    restarted.putPendingPost(markdownPost('p-6'));
    assert.deepEqual(
      ids(open()),
      ['p-2', 'p-3', 'p-9', 'p-7', 'p-5', 'p-6'],
      'the order survives a second restart',
    );
  });

  it('lists the sessions and the approvals in the order they were put after a restart', () => {
    // The times run backwards: the order of the lists is the order of the puts.
    const sessions = ['s-3', 's-1', 's-2'].map((id, index) =>
      session({ id, createdAt: T0 + 100 - index, activeAt: T0 + 200 - index }),
    );
    const approvals = ['a-3', 'a-1', 'a-2'].map((id, index) => approval({ id, createdAt: T0 + 100 - index }));
    const store = open();
    for (const record of sessions) store.putSession(record);
    for (const record of approvals) store.putApproval(record);

    const restarted = open();
    assert.deepEqual(restarted.listSessions(), sessions);
    assert.deepEqual(restarted.listApprovals(), approvals);
  });

  it('writes pruned claims to disk', () => {
    const clock = fakeClock();
    const store = createStore({ file: stateFile(), clock, dedupeTtlMs: 1000 });
    store.claim('old', clock.now());
    clock.advance(1001);
    store.claim('new', clock.now());
    assert.deepEqual(
      onDisk().claims.map((claim: { key: string }) => claim.key),
      ['new'],
    );
  });

  it('prunes on a repeated claim too', () => {
    const clock = fakeClock();
    const store = createStore({ file: stateFile(), clock, dedupeTtlMs: 1000 });
    store.claim('old', clock.now());
    clock.advance(600);
    store.claim('young', clock.now());
    clock.advance(600);
    assert.equal(store.claim('young', clock.now()), false);
    assert.deepEqual(
      onDisk().claims.map((claim: { key: string }) => claim.key),
      ['young'],
    );
  });

  it('does not rewrite the file when nothing changed', () => {
    const clock = fakeClock();
    const store = open(stateFile(), clock);
    store.claim('key', clock.now());
    store.setValue('k', 'v');
    const inode = statSync(stateFile()).ino;

    assert.equal(store.claim('key', clock.now()), false);
    store.setValue('k', 'v');
    store.removePendingPost('never-existed');
    store.removeSession('never-existed');
    store.removeApproval('never-existed');
    store.listSessions();

    assert.equal(statSync(stateFile()).ino, inode);
  });

  function withUmask(umask: number, run: () => void): void {
    const previous = process.umask(umask);
    try {
      run();
    } finally {
      process.umask(previous);
    }
  }

  for (const umask of [0o000, 0o022]) {
    it(`creates the file with mode 0600 and missing directories with mode 0700 under umask ${umask.toString(8)}`, () => {
      const file = join(dir, 'state', 'bridge', 'state.json');
      const store = open(file);
      withUmask(umask, () => store.setValue('k', 'v'));
      assert.equal(mode(file), 0o600);
      assert.equal(mode(join(dir, 'state', 'bridge')), 0o700);
      assert.equal(mode(join(dir, 'state')), 0o700);

      withUmask(umask, () => store.setValue('k', 'w'));
      assert.equal(mode(file), 0o600, 'still private after a rewrite');
    });
  }

  it('gives the file mode 0600 even when the umask would take the owner bits away', () => {
    const store = open();
    withUmask(0o277, () => store.setValue('k', 'v'));
    assert.equal(mode(stateFile()), 0o600);
    assert.equal(open().getValue('k'), 'v');
  });

  it('tightens the mode of a file that was readable by others', () => {
    writeFileSync(stateFile(), JSON.stringify(VERSION_1_FIXTURE), { mode: 0o644 });
    chmodSync(stateFile(), 0o644);
    open().setValue('k', 'v');
    assert.equal(mode(stateFile()), 0o600);
  });

  it('leaves no temp files behind', () => {
    const store = open();
    fill(store);
    store.removePendingPost('p-1');
    assert.deepEqual(readdirSync(dir), ['state.json']);
  });

  it('replaces a temp file left by a writer that crashed', () => {
    const stale = `${stateFile()}.tmp`;
    writeFileSync(stale, '{"half":', { mode: 0o644 });
    chmodSync(stale, 0o644);

    open().setValue('k', 'v');

    assert.deepEqual(readdirSync(dir), ['state.json']);
    assert.equal(mode(stateFile()), 0o600);
    assert.deepEqual(onDisk().values, [{ key: 'k', value: 'v' }]);
  });

  it('keeps a record in memory when its removal cannot be written', () => {
    const store = open();
    store.putSession(session());
    store.putApproval(approval());
    const before = readFileSync(stateFile(), 'utf8');
    // A directory where the temp file belongs makes the write fail and cannot be cleared away.
    mkdirSync(join(`${stateFile()}.tmp`, 'in-the-way'), { recursive: true });

    for (const remove of [() => store.removeSession('s-1'), () => store.removeApproval('a-1')]) {
      assert.throws(remove, (error) => error instanceof StateFileError && error.file === stateFile());
    }

    assert.deepEqual(store.listSessions(), [session()]);
    assert.deepEqual(store.listApprovals(), [approval()]);
    assert.equal(readFileSync(stateFile(), 'utf8'), before, 'the snapshot on disk is the one from before');
  });

  it('throws and changes nothing in memory when the write fails', () => {
    const clock = fakeClock();
    const store = open(stateFile(), clock);
    // A directory where the file belongs makes the final rename fail on every platform.
    mkdirSync(stateFile());

    const failing: (() => void)[] = [
      () => store.claim('key', clock.now()),
      () => store.putSession(session()),
      () => store.putApproval(approval()),
      () => store.putPendingPost(markdownPost('p-1')),
      () => store.setValue('k', 'v'),
    ];
    for (const mutate of failing) {
      assert.throws(mutate, (error) => error instanceof StateFileError && error.file === stateFile());
    }
    assert.deepEqual(readdirSync(dir), ['state.json'], 'the temp file of a failed write is removed');
    assert.deepEqual(store.listSessions(), []);
    assert.deepEqual(store.listApprovals(), []);
    assert.deepEqual(store.listPendingPosts(), []);
    assert.equal(store.getValue('k'), undefined);

    rmdirSync(stateFile());
    assert.equal(store.claim('key', clock.now()), true, 'the failed claim can be made again');
    assert.deepEqual(readdirSync(dir), ['state.json']);
  });

  it('keeps the previous snapshot when the directory cannot be written', {
    skip: process.getuid?.() === 0 && 'root ignores directory permissions',
  }, () => {
    const store = open();
    store.setValue('k', 'before');
    const before = readFileSync(stateFile(), 'utf8');

    chmodSync(dir, 0o500);
    try {
      assert.throws(() => store.setValue('k', 'after'), StateFileError);
    } finally {
      chmodSync(dir, 0o700);
    }

    assert.equal(readFileSync(stateFile(), 'utf8'), before);
    assert.equal(store.getValue('k'), 'before');
    assert.equal(open().getValue('k'), 'before');
  });

  describe('batch', () => {
    const read = () => readFileSync(stateFile(), 'utf8');
    const isWriteFailure = (error: unknown) => error instanceof StateFileError && error.file === stateFile();

    /**
     * Put back the functions of `node:fs` that a test replaced. The store imports them by name,
     * so a replacement and its removal reach the store only once the names are bound again.
     */
    function restoreFs(): void {
      mock.restoreAll();
      syncBuiltinESMExports();
    }

    afterEach(restoreFs);

    /**
     * How many snapshots `run` moves into the place of a state file. Every write ends with one
     * rename and nothing else here renames, so the renames are the writes.
     */
    function writesDuring(run: () => void): number {
      const rename = mock.method(fs, 'renameSync');
      syncBuiltinESMExports();
      try {
        run();
        return rename.mock.callCount();
      } finally {
        restoreFs();
      }
    }

    it('writes nothing while it runs and one snapshot with every change when it returns', () => {
      const clock = fakeClock();
      const store = open(stateFile(), clock);
      fill(store);
      const before = read();

      store.batch(() => {
        oneInput(store, clock.now(), (made) => {
          assert.equal(read(), before, `the file is as it was after ${made} changes`);
        });
      });

      assert.deepEqual(onDisk(), {
        schemaVersion: 1,
        claims: [...VERSION_1_FIXTURE.claims, { key: INPUT_KEY, at: T0 }],
        sessions: AFTER_ONE_INPUT.sessions,
        approvals: AFTER_ONE_INPUT.approvals,
        pendingPosts: AFTER_ONE_INPUT.pendingPosts,
        values: [{ key: COUNTER, value: AFTER_ONE_INPUT.counter }],
      });
      assert.deepEqual(readdirSync(dir), ['state.json']);

      const restarted = open(stateFile(), clock);
      assert.deepEqual(shown(restarted), AFTER_ONE_INPUT);
      assert.equal(restarted.claim(INPUT_KEY, clock.now()), false, 'the claim of the batch is remembered');
    });

    it('writes nothing until the outermost of nested batches returns', () => {
      const store = open();
      fill(store);
      const before = read();

      store.batch(() => {
        store.putSession(RUNNING);
        store.batch(() => {
          store.putApproval(APPROVED);
          store.batch(() => store.putPendingPost(markdownPost('p-5')));
          assert.equal(read(), before, 'the innermost batch has returned');
          store.setValue(COUNTER, '13000');
        });
        assert.equal(read(), before, 'the inner batch has returned');
        store.removeSession('s-2');
        assert.equal(read(), before, 'the outermost batch has not returned');
      });

      assert.deepEqual(onDisk(), {
        ...VERSION_1_FIXTURE,
        sessions: [RUNNING],
        approvals: [APPROVED, VERSION_1_FIXTURE.approvals[1]],
        pendingPosts: [...VERSION_1_FIXTURE.pendingPosts, markdownPost('p-5')],
        values: [{ key: COUNTER, value: '13000' }],
      });
      assert.deepEqual(readdirSync(dir), ['state.json']);
    });

    it('writes once for a batch, whatever is nested in it, and once for each change outside a batch', () => {
      const clock = fakeClock();
      const store = open(stateFile(), clock);
      fill(store);

      const batched = writesDuring(() => {
        store.batch(() => {
          store.batch(() => oneInput(store, clock.now()));
          store.batch(() => {
            store.setValue('k', 'v');
            store.batch(() => store.removePendingPost('p-2'));
          });
        });
      });
      assert.equal(batched, 1, 'the batches together');

      const other = open(join(dir, 'other.json'), clock);
      fill(other);
      assert.equal(
        writesDuring(() => oneInput(other, clock.now())),
        ONE_INPUT.length,
        'each change alone',
      );
    });

    it('flushes the whole snapshot of a batch before it moves it into place, and the directory afterwards', () => {
      const store = open();
      store.setValue('k', 'before');
      const flush = fs.fsyncSync;
      const rename = fs.renameSync;
      const steps: string[] = [];
      let flushed: string | undefined;
      mock.method(fs, 'fsyncSync', (fd: number) => {
        if (fstatSync(fd).isDirectory()) {
          steps.push('the directory is flushed');
        } else {
          steps.push('the snapshot is flushed');
          flushed = readFileSync(`${stateFile()}.tmp`, 'utf8');
        }
        flush(fd);
      });
      mock.method(fs, 'renameSync', (from: string, to: string) => {
        steps.push('the snapshot is moved into place');
        rename(from, to);
      });
      syncBuiltinESMExports();

      try {
        store.batch(() => {
          store.setValue('k', 'after');
          store.putSession(session());
        });
      } finally {
        restoreFs();
      }

      assert.deepEqual(steps, [
        'the snapshot is flushed',
        'the snapshot is moved into place',
        'the directory is flushed',
      ]);
      assert.equal(flushed, read(), 'what was flushed is the snapshot that took the place of the file');
    });

    it('writes a batch that makes one change as that change is written on its own', () => {
      for (const [index, step] of ONE_INPUT.entries()) {
        const clock = fakeClock();
        const aloneFile = join(dir, `alone-${index}.json`);
        const batchedFile = join(dir, `batched-${index}.json`);
        // Both stores start from the fixture, so the change is the only thing either of them writes.
        for (const file of [aloneFile, batchedFile]) writeFileSync(file, JSON.stringify(VERSION_1_FIXTURE));
        const alone = open(aloneFile, clock);
        const batched = open(batchedFile, clock);

        step(alone, clock.now());
        batched.batch(() => step(batched, clock.now()));

        const written = readFileSync(batchedFile, 'utf8');
        assert.notDeepEqual(
          JSON.parse(written),
          VERSION_1_FIXTURE,
          `change ${index + 1} of the input is written`,
        );
        assert.equal(written, readFileSync(aloneFile, 'utf8'), `change ${index + 1} of the input`);
      }
    });

    it('writes nothing for a batch that changed nothing', () => {
      const clock = fakeClock();
      const store = open(stateFile(), clock);

      store.batch(() => {
        store.removeSession('never-existed');
        store.batch(() => store.listSessions());
      });
      assert.deepEqual(readdirSync(dir), [], 'no file is created');

      fill(store);
      const inode = statSync(stateFile()).ino;
      store.batch(() => {
        store.setValue(COUNTER, '12345');
        store.removePendingPost('never-existed');
        assert.equal(store.claim('action:a-1', clock.now()), false);
        store.batch(() => {});
      });
      assert.equal(statSync(stateFile()).ino, inode, 'the file is not rewritten');
    });

    it('leaves the file as it was when its function throws', () => {
      const clock = fakeClock();
      const store = open(stateFile(), clock);
      fill(store);
      const before = read();
      const inode = statSync(stateFile()).ino;

      assert.throws(
        () =>
          store.batch(() => {
            oneInput(store, clock.now());
            throw new Error('the input could not be applied');
          }),
        /could not be applied/,
      );

      assert.equal(read(), before);
      assert.equal(statSync(stateFile()).ino, inode, 'the file was not rewritten');
      assert.deepEqual(readdirSync(dir), ['state.json']);
      const restarted = open(stateFile(), clock);
      assert.deepEqual(shown(restarted), FILLED);
      assert.equal(restarted.claim(INPUT_KEY, clock.now()), true, 'the claim of the batch is not remembered');
    });

    /**
     * Ways to make a write fail. `block` is called half way through a batch, when some of its
     * changes are made and none is written; `clear` takes the obstacle away again.
     */
    const obstacles: {
      name: string;
      skip?: boolean | string;
      /** Whether a snapshot is on disk before the batch. */
      filled: boolean;
      block: () => void;
      clear: () => void;
    }[] = [
      {
        // The write fails before it has written anything: the entry cannot be cleared away.
        name: 'a directory where the temp file belongs',
        filled: true,
        block: () => mkdirSync(join(`${stateFile()}.tmp`, 'in-the-way'), { recursive: true }),
        clear: () => rmSync(`${stateFile()}.tmp`, { recursive: true }),
      },
      {
        // The write fails when it creates the temp file.
        name: 'a directory that cannot be written',
        skip: process.getuid?.() === 0 && 'root ignores directory permissions',
        filled: true,
        block: () => chmodSync(dir, 0o500),
        clear: () => chmodSync(dir, 0o700),
      },
      {
        // The write fails half way: the snapshot is complete in the temp file and the final rename
        // fails, on every platform. That needs a directory at the place of the file, so no
        // snapshot can be there before.
        name: 'a directory where the file belongs',
        filled: false,
        block: () => mkdirSync(stateFile()),
        clear: () => rmdirSync(stateFile()),
      },
      {
        // The write fails half way with an earlier snapshot on disk: the new snapshot is in the
        // temp file and cannot be flushed, so it must not take the place of the earlier one.
        name: 'a snapshot that cannot be flushed',
        filled: true,
        block: () => {
          mock.method(fs, 'fsyncSync', () => {
            throw new Error('the snapshot cannot be flushed');
          });
          syncBuiltinESMExports();
        },
        clear: restoreFs,
      },
      {
        // The write fails half way with an earlier snapshot on disk: the new snapshot is complete
        // in the temp file and cannot be moved over the earlier one. No entry a test can make
        // stops a rename over a regular file on every platform, so the rename itself is made to
        // fail.
        name: 'a snapshot that cannot be moved over the one before',
        filled: true,
        block: () => {
          mock.method(fs, 'renameSync', () => {
            throw new Error('the snapshot cannot be moved into place');
          });
          syncBuiltinESMExports();
        },
        clear: restoreFs,
      },
    ];

    for (const { name, skip, filled, block, clear } of obstacles) {
      it(`keeps all of a batch or nothing when ${name} makes its write fail`, { skip }, () => {
        const clock = fakeClock();
        const store = open(stateFile(), clock);
        if (filled) fill(store);
        const before = shown(store);
        const fileBefore = filled ? read() : undefined;
        const halfWay = Math.floor(ONE_INPUT.length / 2);

        let blocked = false;
        try {
          assert.throws(
            () =>
              store.batch(() => {
                oneInput(store, clock.now(), (made) => {
                  if (made !== halfWay) return;
                  block();
                  blocked = true;
                });
              }),
            isWriteFailure,
          );
        } finally {
          if (blocked) clear();
        }

        assert.deepEqual(shown(store), before, 'memory is as it was before the batch');
        assert.equal(filled ? read() : undefined, fileBefore, 'the file is as it was before the batch');
        assert.deepEqual(readdirSync(dir), filled ? ['state.json'] : [], 'nothing is left behind');
        assert.deepEqual(shown(open(stateFile(), clock)), before, 'a restart finds none of the changes');

        store.batch(() => oneInput(store, clock.now()));

        assert.notDeepEqual(shown(store), before);
        const restarted = open(stateFile(), clock);
        assert.deepEqual(shown(restarted), shown(store), 'a restart finds all of the changes');
        assert.equal(restarted.claim(INPUT_KEY, clock.now()), false, 'the claim of the batch is remembered');
      });
    }

    it('keeps nothing of the inner batches that returned when the write of the outermost fails', () => {
      const clock = fakeClock();
      const store = open(stateFile(), clock);
      fill(store);
      const before = read();
      // A directory where the temp file belongs makes the write fail and cannot be cleared away.
      mkdirSync(join(`${stateFile()}.tmp`, 'in-the-way'), { recursive: true });

      assert.throws(
        () =>
          store.batch(() => {
            store.batch(() => store.putSession(RUNNING));
            store.batch(() => {
              store.putApproval(APPROVED);
              store.batch(() => store.setValue(COUNTER, '13000'));
            });
          }),
        isWriteFailure,
      );

      assert.deepEqual(shown(store), FILLED);
      assert.equal(read(), before);
      assert.deepEqual(shown(open(stateFile(), clock)), FILLED);
    });

    /** What the store still does with the directory once the snapshot is in its place. */
    const afterwards: { name: string; method: 'fsyncSync' | 'closeSync' }[] = [
      { name: 'flushing its directory', method: 'fsyncSync' },
      { name: 'closing its directory', method: 'closeSync' },
    ];

    for (const { name, method } of afterwards) {
      it(`keeps a batch whose snapshot is in place when ${name} fails afterwards`, () => {
        const clock = fakeClock();
        const store = open(stateFile(), clock);
        fill(store);
        const real = fs[method];
        let failures = 0;
        mock.method(fs, method, (fd: number) => {
          if (!fstatSync(fd).isDirectory()) return real(fd);
          failures += 1;
          // The directory is closed all the same, so that no handle is left open.
          if (method === 'closeSync') real(fd);
          throw new Error(`${name} failed`);
        });
        syncBuiltinESMExports();

        try {
          store.batch(() => oneInput(store, clock.now()));
        } finally {
          restoreFs();
        }

        assert.equal(failures, 1, 'the failure was raised');
        assert.deepEqual(shown(store), AFTER_ONE_INPUT, 'memory holds the batch');
        const restarted = open(stateFile(), clock);
        assert.deepEqual(shown(restarted), AFTER_ONE_INPUT, 'a restart finds the batch');
        assert.equal(restarted.claim(INPUT_KEY, clock.now()), false, 'the claim of the batch is remembered');
      });
    }

    it('does not wait for a promise: what an async function changes later is written on its own', async () => {
      const store = open();
      const failure = new Error('the rest could not be applied');

      const pending = store.batch(async () => {
        store.setValue('first', 'in the batch');
        await Promise.resolve();
        store.setValue('second', 'after the batch');
        throw failure;
      });

      const first = { key: 'first', value: 'in the batch' };
      assert.deepEqual(onDisk().values, [first], 'written when the function handed back its promise');

      await assert.rejects(pending, (error) => error === failure);
      const second = { key: 'second', value: 'after the batch' };
      assert.deepEqual(onDisk().values, [first, second], 'the rejection takes nothing back');
      assert.equal(store.getValue('first'), 'in the batch');
      assert.equal(store.getValue('second'), 'after the batch');
    });

    it('writes a mutation on its own again after a batch has failed', () => {
      const store = open();
      assert.throws(
        () =>
          store.batch(() => {
            store.batch(() => store.setValue('k', 'lost'));
            throw new Error('the input could not be applied');
          }),
        /could not be applied/,
      );
      assert.deepEqual(readdirSync(dir), [], 'the failed batch wrote nothing');

      store.setValue('k', 'kept');
      assert.deepEqual(onDisk().values, [{ key: 'k', value: 'kept' }]);
      store.putSession(session());
      assert.deepEqual(onDisk().sessions, [session()]);
    });

    it('still writes only when the outer batch returns after an inner batch has failed', () => {
      const store = open();
      store.setValue('k', 'before');
      const before = read();

      store.batch(() => {
        assert.throws(
          () =>
            store.batch(() => {
              store.setValue('k', 'inner');
              throw new Error('this part could not be applied');
            }),
          /could not be applied/,
        );
        store.setValue('k', 'outer');
        assert.equal(read(), before, 'the outer batch has not returned');
      });

      assert.deepEqual(onDisk().values, [{ key: 'k', value: 'outer' }]);
    });
  });

  describe('refuses to start from a file it cannot trust', () => {
    const withFixture = (change: Record<string, unknown>) =>
      JSON.stringify({ ...VERSION_1_FIXTURE, ...change });
    const cases: { name: string; content: string; message: RegExp; at?: string }[] = [
      {
        name: 'a newer schema version',
        content: withFixture({ schemaVersion: 2 }),
        message: /newer version/,
      },
      {
        name: 'text that is not JSON',
        content: '{"schemaVersion": 1, "claims": [',
        message: /not valid JSON/,
      },
      { name: 'an empty file', content: '', message: /not valid JSON/ },
      { name: 'a JSON array', content: '[]', message: /not a JSON object/ },
      { name: 'a missing schema version', content: '{}', message: /schemaVersion/ },
      {
        name: 'a schema version of zero',
        content: withFixture({ schemaVersion: 0 }),
        message: /schemaVersion/,
      },
      {
        name: 'a schema version in a string',
        content: withFixture({ schemaVersion: '1' }),
        message: /schemaVersion/,
      },
      { name: 'a missing collection', content: withFixture({ sessions: undefined }), message: /sessions/ },
      { name: 'an unknown top-level key', content: withFixture({ extra: [] }), message: /extra/ },
      {
        name: 'a record with a field of the wrong type',
        content: withFixture({ sessions: [{ ...session(), createdAt: 'yesterday' }] }),
        message: /createdAt/,
      },
      {
        name: 'a record with an unknown field',
        content: withFixture({ approvals: [{ ...approval(), surprise: 1 }] }),
        message: /surprise/,
      },
      ...[0, 1, -4242, 1.5].map((group) => ({
        name: `a session whose process group is ${group}`,
        content: withFixture({ sessions: [{ ...session(), processGroups: [group] }] }),
        message: /processGroups/,
      })),
      // What `JSON.stringify` writes for a time that is not a number, and what a hand could type.
      ...[null, '1700000000007', true, [T0]].map((at) => ({
        name: `a session whose process groups were read at ${JSON.stringify(at)}`,
        content: withFixture({ sessions: [{ ...session(), processGroupsAt: at }] }),
        message: /sessions\[0\]\.processGroupsAt/,
      })),
      {
        // JSON has no infinity, but a number too large for a double is read as one.
        name: 'a session whose process groups were read at a number too large to be a time',
        content: withFixture({ sessions: [{ ...session(), processGroupsAt: 0 }] }).replace(
          '"processGroupsAt":0',
          '"processGroupsAt":1e999',
        ),
        message: /received Infinity\s+→ at sessions\[0\]\.processGroupsAt/,
      },
      {
        name: 'a session whose activity message is not named by a string',
        content: withFixture({ sessions: [{ ...session(), activityTs: 1_700_000_000.0004 }] }),
        message: /sessions\[0\]\.activityTs/,
      },
      {
        name: 'a session whose activity message is null',
        content: withFixture({ sessions: [{ ...session(), activityTs: null }] }),
        message: /sessions\[0\]\.activityTs/,
      },
      {
        name: 'an approval in a state spelled another way',
        content: withFixture({ approvals: [{ ...approval(), state: 'canceled' }] }),
        message: /approvals\[0\]\.state/,
      },
      ...MALFORMED.map(({ name, collection, record, complaint }) => ({
        name,
        content: withFixture({ [collection]: [record] }),
        message: complaint,
        at: `${collection}[0]`,
      })),
      {
        name: 'two records with the same id',
        content: withFixture({ sessions: [session(), session()] }),
        message: /two sessions entries/,
      },
      {
        name: 'two approvals with the same id',
        content: withFixture({ approvals: [approval(), approval({ state: 'approved' })] }),
        message: /two approvals entries/,
      },
      {
        name: 'two pending posts with the same id',
        content: withFixture({ pendingPosts: [markdownPost('p-1'), cardPost('p-2'), filePost('p-1')] }),
        message: /two pendingPosts entries/,
      },
      {
        name: 'two waiting tasks with the same id',
        content: withFixture({ choices: [choice(), bareChoice('c-1')] }),
        message: /two choices entries/,
      },
      {
        name: 'waiting tasks that are no list',
        content: withFixture({ choices: { 'c-1': choice() } }),
        message: /choices/,
      },
      { name: 'waiting tasks that are null', content: withFixture({ choices: null }), message: /choices/ },
    ];

    for (const { name, content, message, at } of cases) {
      it(name, () => {
        writeFileSync(stateFile(), content);

        assert.throws(
          () => open(),
          (error) => {
            assert.ok(error instanceof StateFileError, 'a StateFileError');
            assert.equal(error.file, stateFile());
            assert.ok(error.message.includes(stateFile()), 'the message names the file');
            assert.match(error.message, message);
            if (at !== undefined) assert.ok(error.message.includes(at), `the message names ${at}`);
            return true;
          },
        );
        assert.equal(readFileSync(stateFile(), 'utf8'), content, 'the rejected file is left as it was');
        assert.deepEqual(readdirSync(dir), ['state.json']);
      });
    }

    it('a path that is a directory', () => {
      mkdirSync(stateFile());
      assert.throws(() => open(), StateFileError);
      assert.equal(existsSync(stateFile()), true);
    });

    it('a link to a device: it is no regular file, and nothing is read from it', () => {
      symlinkSync('/dev/null', stateFile());
      assert.throws(
        () => open(),
        (error) => {
          assert.ok(error instanceof StateFileError, 'a StateFileError');
          assert.equal(error.file, stateFile());
          assert.equal(error.message, `state file ${stateFile()} is not a regular file`);
          assert.equal((error.cause as Error).name, 'NotRegularFileError');
          return true;
        },
      );
      assert.equal(lstatSync(stateFile()).isSymbolicLink(), true, 'what was refused is left as it was');
      assert.deepEqual(readdirSync(dir), ['state.json']);
    });
  });
});

// ----------------------------------------------------------------------------- migrations

describe('optional fields of records', () => {
  it('keeps the directives of a waiting message and the rule of a decided approval across a restart', () => {
    const file = join(dir, 'state.json');
    const store = createStore({ file, clock: fakeClock() });
    const waiting: OwnerMessage[] = [
      { id: 'm-1', text: 'fix it', directives: 'agent=claude;project=scratch;mode=auto' },
      { id: 'm-2', text: 'and this' },
    ];
    store.putSession(session({ waiting }));
    store.putApproval(approval({ state: 'denied', resolvedAt: T0, rule: 'protected-path' }));

    const restarted = createStore({ file, clock: fakeClock() });
    assert.deepEqual(restarted.getSession('s-1')?.waiting, waiting);
    assert.equal(restarted.listApprovals()[0]?.rule, 'protected-path');
  });

  it('keeps the mark of a turn the owner has not been told the end of across a restart', () => {
    const file = join(dir, 'state.json');
    const store = createStore({ file, clock: fakeClock() });
    store.putSession(session({ phase: 'idle', turnOpen: true }));
    store.putSession(
      session({ id: 's-2', thread: { channel: 'D0000000001', threadTs: '1700000000.000200' } }),
    );

    const restarted = createStore({ file, clock: fakeClock() });
    assert.equal(restarted.getSession('s-1')?.turnOpen, true);
    assert.ok(!('turnOpen' in (restarted.getSession('s-2') ?? {})));
    assert.throws(() => store.putSession(session({ turnOpen: 'yes' as unknown as boolean })), TypeError);
  });

  it('keeps the mark of the message the continue button made across a restart, and refuses one that is not true', () => {
    const file = join(dir, 'state.json');
    const store = createStore({ file, clock: fakeClock() });
    const waiting: OwnerMessage[] = [
      { id: 'm-1', text: 'go on', continuation: true },
      { id: 'm-2', text: 'and this' },
    ];
    store.putSession(session({ waiting }));

    const restarted = createStore({ file, clock: fakeClock() });
    assert.deepEqual(restarted.getSession('s-1')?.waiting, waiting);
    assert.ok(!('continuation' in (restarted.getSession('s-1')?.waiting[1] ?? {})));
    for (const mark of [false, 'true', 1, null]) {
      assert.throws(
        () =>
          store.putSession(
            session({ waiting: [{ id: 'm-1', text: 'x', continuation: mark as unknown as true }] }),
          ),
        TypeError,
        String(mark),
      );
    }
    assert.deepEqual(createStore({ file, clock: fakeClock() }).getSession('s-1')?.waiting, waiting);
  });

  it('refuses directives and a rule that are no text', () => {
    const store = createStore({ clock: fakeClock() });
    assert.throws(
      () =>
        store.putSession(
          session({ waiting: [{ id: 'm-1', text: 'x', directives: 7 as unknown as string }] }),
        ),
      TypeError,
    );
    assert.throws(() => store.putApproval(approval({ rule: 7 as unknown as string })), TypeError);
  });
});

describe('inspectStateFile', () => {
  const stateFile = () => join(dir, 'state.json');

  it('says that there is no file, and creates none', () => {
    assert.deepEqual(inspectStateFile(stateFile()), {
      exists: false,
      sessions: {},
      pendingApprovals: 0,
      pendingPosts: 0,
    });
    assert.deepEqual(readdirSync(dir), []);
  });

  it('counts the sessions by phase, the approvals that wait and the messages still to send', () => {
    const store = createStore({ file: stateFile(), clock: fakeClock() });
    store.putSession(session({ id: 's-1', phase: 'running' }));
    store.putSession(
      session({
        id: 's-2',
        phase: 'running',
        thread: { channel: 'D0000000001', threadTs: '1700000000.000200' },
      }),
    );
    store.putSession(
      session({
        id: 's-3',
        phase: 'dormant',
        thread: { channel: 'D0000000001', threadTs: '1700000000.000300' },
      }),
    );
    store.putApproval(approval({ id: 'a-1', state: 'pending' }));
    store.putApproval(approval({ id: 'a-2', state: 'approved', resolvedAt: T0 }));
    store.putPendingPost(markdownPost('p-1'));

    assert.deepEqual(inspectStateFile(stateFile()), {
      exists: true,
      sessions: { running: 2, dormant: 1 },
      pendingApprovals: 1,
      pendingPosts: 1,
    });
  });

  it('changes nothing: the file keeps its content and its time, and nothing appears beside it', () => {
    fill(createStore({ file: stateFile(), clock: fakeClock() }));
    const before = { text: readFileSync(stateFile(), 'utf8'), mtimeMs: statSync(stateFile()).mtimeMs };

    inspectStateFile(stateFile());

    assert.equal(readFileSync(stateFile(), 'utf8'), before.text);
    assert.equal(statSync(stateFile()).mtimeMs, before.mtimeMs);
    assert.deepEqual(readdirSync(dir), ['state.json']);
  });

  it('refuses the files the store refuses to start from, with the same words', () => {
    for (const content of ['', '[]', '{}', '{"schemaVersion": 99}', '{"schemaVersion": 1, "claims": [']) {
      writeFileSync(stateFile(), content);
      let fromStore: unknown;
      try {
        createStore({ file: stateFile(), clock: fakeClock() });
      } catch (error) {
        fromStore = error;
      }
      assert.ok(fromStore instanceof StateFileError, content);
      assert.throws(
        () => inspectStateFile(stateFile()),
        (error: unknown) => error instanceof StateFileError && error.message === fromStore.message,
        content,
      );
      assert.equal(readFileSync(stateFile(), 'utf8'), content);
    }
  });

  /** What the store says when it is opened on the state file: that it started, or why it did not. */
  const storeSays = (): string => {
    try {
      createStore({ file: stateFile(), clock: fakeClock() });
      return 'started';
    } catch (error) {
      assert.ok(error instanceof StateFileError);
      return error.message;
    }
  };

  /** What `inspectStateFile` says of the same file. */
  const inspectSays = (): string => {
    try {
      inspectStateFile(stateFile());
      return 'started';
    } catch (error) {
      assert.ok(error instanceof StateFileError, 'a StateFileError');
      assert.equal(error.file, stateFile());
      return error.message;
    }
  };

  it('refuses every file with a record the store refuses to load, with the same words', () => {
    const withFixture = (change: Record<string, unknown>) =>
      JSON.stringify({ ...VERSION_1_FIXTURE, ...change });
    const contents: readonly string[] = [
      ...MALFORMED.map(({ collection, record }) => withFixture({ [collection]: [record] })),
      withFixture({ schemaVersion: 2 }),
      withFixture({ schemaVersion: 0 }),
      withFixture({ schemaVersion: '1' }),
      withFixture({ sessions: undefined }),
      withFixture({ extra: [] }),
      withFixture({ sessions: [{ ...session(), createdAt: 'yesterday' }] }),
      withFixture({ sessions: [{ ...session(), processGroups: [1] }] }),
      withFixture({ sessions: [{ ...session(), phase: 'asleep' }] }),
      withFixture({ approvals: [{ ...approval(), surprise: 1 }] }),
      withFixture({ approvals: [{ ...approval(), state: 'canceled' }] }),
      withFixture({ sessions: [session(), session()] }),
      withFixture({ approvals: [approval(), approval({ state: 'approved' })] }),
      withFixture({ pendingPosts: [markdownPost('p-1'), filePost('p-1')] }),
      withFixture({ choices: [choice(), choice()] }),
      withFixture({ choices: null }),
      withFixture({
        claims: [
          { key: 'k', at: T0 },
          { key: 'k', at: T0 + 1 },
        ],
      }),
      withFixture({ values: [{ key: 'k', value: 1 }] }),
      'null',
      '7',
      '"state"',
    ];
    for (const content of contents) {
      writeFileSync(stateFile(), content);
      const refusal = storeSays();
      assert.notEqual(refusal, 'started', content);
      assert.equal(inspectSays(), refusal, content);
      assert.equal(readFileSync(stateFile(), 'utf8'), content, 'the file is left as it was');
      assert.deepEqual(readdirSync(dir), ['state.json']);
    }
  });

  it('refuses what stands in the place of the file and cannot be read as one, as the store does', {
    skip: process.getuid?.() === 0 ? 'the superuser can read anything' : false,
  }, () => {
    mkdirSync(stateFile());
    assert.match(storeSays(), /cannot be read/);
    assert.equal(inspectSays(), storeSays(), 'a directory');
    rmdirSync(stateFile());

    writeFileSync(stateFile(), JSON.stringify(VERSION_1_FIXTURE));
    chmodSync(stateFile(), 0o000);
    assert.match(storeSays(), /cannot be read/);
    assert.equal(inspectSays(), storeSays(), 'a file nobody may read');
    chmodSync(stateFile(), 0o600);
    assert.equal(inspectSays(), 'started');
  });

  /** What can stand in the place of the file and never gives its content, or never stops giving it. */
  const ENDLESS: readonly (readonly [name: string, put: (path: string) => void])[] = [
    [
      'a named pipe',
      (path) => {
        execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
      },
    ],
    ['a link to a device that never ends', (path) => symlinkSync('/dev/zero', path)],
  ];

  /**
   * What the store and `inspectStateFile` say of a state file, asked in a process of its own
   * with a time limit. A reader that waits for the file ends with that process, and the test
   * fails instead of holding the suite for ever.
   */
  function saidElsewhere(file: string): { store: string; inspect: string } {
    const script = [
      `import { createStore, inspectStateFile } from ${JSON.stringify(new URL('../../src/adapters/store-file.ts', import.meta.url).href)};`,
      'const [file] = process.argv.slice(1);',
      'const clock = { now: () => 0, after: () => () => {}, soon: () => {} };',
      'const said = (read) => {',
      '  try {',
      '    read();',
      "    return 'started';",
      '  } catch (error) {',
      "    return error.name + ': ' + error.message;",
      '  }',
      '};',
      'const store = said(() => createStore({ file, clock }));',
      'const inspect = said(() => inspectStateFile(file));',
      'process.stdout.write(JSON.stringify({ store, inspect }));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, file], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  for (const [name, put] of ENDLESS) {
    it(`does not wait for ${name} in the place of the file, and refuses it as no regular file, as the store does`, () => {
      put(stateFile());
      const refusal = `StateFileError: state file ${stateFile()} is not a regular file`;
      assert.deepEqual(saidElsewhere(stateFile()), { store: refusal, inspect: refusal });
      assert.deepEqual(readdirSync(dir), ['state.json'], 'nothing was made beside it');
    });
  }

  it('refuses a device and a socket in the place of the file as no regular file, as the store does', async () => {
    symlinkSync('/dev/null', stateFile());
    assert.equal(storeSays(), `state file ${stateFile()} is not a regular file`);
    assert.equal(inspectSays(), storeSays(), 'a device');
    rmSync(stateFile());

    // A socket cannot even be opened: it is no regular file all the same.
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(stateFile(), resolve);
    });
    try {
      assert.equal(storeSays(), `state file ${stateFile()} is not a regular file`);
      assert.equal(inspectSays(), storeSays(), 'a socket');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('takes every file the store starts from, and counts what the store then holds', () => {
    const starts: readonly (readonly [string, string])[] = [
      ['the fixture of version 1', JSON.stringify(VERSION_1_FIXTURE)],
      [
        'the fixture with a line end and spaces around it',
        `\n  ${JSON.stringify(VERSION_1_FIXTURE, null, 2)}\n\n`,
      ],
      [
        'a snapshot that holds nothing',
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          claims: [],
          sessions: [],
          approvals: [],
          pendingPosts: [],
          values: [],
        }),
      ],
    ];
    for (const [name, content] of starts) {
      writeFileSync(stateFile(), content);
      assert.equal(storeSays(), 'started', name);
      const store = createStore({ file: stateFile(), clock: fakeClock() });
      const phases: Record<string, number> = {};
      for (const record of store.listSessions()) phases[record.phase] = (phases[record.phase] ?? 0) + 1;
      assert.deepEqual(
        inspectStateFile(stateFile()),
        {
          exists: true,
          sessions: phases,
          pendingApprovals: store.listApprovals().filter((record) => record.state === 'pending').length,
          pendingPosts: store.listPendingPosts().length,
        },
        name,
      );
      assert.equal(readFileSync(stateFile(), 'utf8'), content, 'the file is left as it was');
    }
    assert.deepEqual(inspectStateFile(stateFile()), {
      exists: true,
      sessions: {},
      pendingApprovals: 0,
      pendingPosts: 0,
    });
  });

  it('counts a session of every phase under its phase, and of the approvals only the ones that wait', () => {
    const store = createStore({ file: stateFile(), clock: fakeClock() });
    const phases = [
      'queued',
      'starting',
      'running',
      'waiting_approval',
      'idle',
      'dormant',
      'failed',
    ] as const;
    for (const [index, phase] of phases.entries()) {
      store.putSession(
        session({
          id: `s-${index}`,
          phase,
          thread: { channel: 'D0000000001', threadTs: `1700000000.00${index}100` },
        }),
      );
    }
    store.putSession(
      session({
        id: 's-9',
        phase: 'queued',
        thread: { channel: 'D0000000001', threadTs: '1700000009.000100' },
      }),
    );
    for (const [index, state] of APPROVAL_STATES.entries()) {
      store.putApproval(
        approval(state === 'pending' ? { id: `a-${index}` } : { id: `a-${index}`, state, resolvedAt: T0 }),
      );
    }
    store.putPendingPost(markdownPost('p-1'));
    store.putPendingPost(filePost('p-2'));
    store.putPendingPost(cardPost('p-3'));
    store.removePendingPost('p-2');

    assert.deepEqual(inspectStateFile(stateFile()), {
      exists: true,
      sessions: {
        queued: 2,
        starting: 1,
        running: 1,
        waiting_approval: 1,
        idle: 1,
        dormant: 1,
        failed: 1,
      },
      pendingApprovals: 1,
      pendingPosts: 2,
    });
  });

  it('reads where it may not write, and makes neither the file nor its directory', {
    skip: process.getuid?.() === 0 ? 'the superuser can write anywhere' : false,
  }, () => {
    fill(createStore({ file: stateFile(), clock: fakeClock() }));
    // What a writer that was cut off left beside the file: no business of a reader.
    writeFileSync(`${stateFile()}.tmp`, '{"schemaVersion":1,"cla');
    const before = readFileSync(stateFile(), 'utf8');
    chmodSync(stateFile(), 0o400);
    chmodSync(dir, 0o500);
    try {
      assert.equal(inspectStateFile(stateFile()).exists, true);
      assert.equal(inspectStateFile(join(dir, 'missing', 'state.json')).exists, false);
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.equal(readFileSync(stateFile(), 'utf8'), before);
    assert.equal(statSync(stateFile()).mode & 0o777, 0o400, 'the mode of the file is as it was');
    assert.deepEqual(readdirSync(dir).sort(), ['state.json', 'state.json.tmp']);
    assert.equal(readFileSync(`${stateFile()}.tmp`, 'utf8'), '{"schemaVersion":1,"cla');
  });

  it('reads the file the name leads to at that moment: a link is followed, a link to nothing is no file', () => {
    fill(createStore({ file: join(dir, 'real.json'), clock: fakeClock() }));
    symlinkSync(join(dir, 'real.json'), stateFile());
    assert.equal(inspectStateFile(stateFile()).pendingPosts, VERSION_1_FIXTURE.pendingPosts.length);
    assert.equal(storeSays(), 'started');

    rmSync(join(dir, 'real.json'));
    assert.deepEqual(inspectStateFile(stateFile()), {
      exists: false,
      sessions: {},
      pendingApprovals: 0,
      pendingPosts: 0,
    });
    assert.equal(storeSays(), 'started', 'the store starts empty from a link to nothing as well');
    assert.deepEqual(readdirSync(dir), ['state.json'], 'nothing was made where the link leads');
  });
});

describe('migrateSnapshot', () => {
  const fixture = deepFreeze(structuredClone(VERSION_1_FIXTURE));

  it('returns a snapshot of the current version unchanged', () => {
    assert.deepEqual(migrateSnapshot(fixture), VERSION_1_FIXTURE);
  });

  it('runs one pure step per version, in order, from a version 1 fixture', () => {
    const calls: number[] = [];
    const steps: Record<number, Migration> = {
      // 1 -> 2: values become a plain object.
      1: (snapshot) => {
        calls.push(1);
        const values = snapshot.values as { key: string; value: string }[];
        return { ...snapshot, values: Object.fromEntries(values.map((entry) => [entry.key, entry.value])) };
      },
      // 2 -> 3: sessions gain a field with a default.
      2: (snapshot) => {
        calls.push(2);
        const sessions = snapshot.sessions as Record<string, unknown>[];
        return { ...snapshot, sessions: sessions.map((record) => ({ ...record, turns: 0 })) };
      },
    };

    const migrated = migrateSnapshot(fixture, steps, 3);

    assert.deepEqual(calls, [1, 2]);
    assert.equal(migrated.schemaVersion, 3);
    assert.deepEqual(migrated.values, { 'tokens:day': '12345' });
    assert.deepEqual(
      (migrated.sessions as { id: string; turns: number }[]).map((record) => [record.id, record.turns]),
      [
        ['s-1', 0],
        ['s-2', 0],
      ],
    );
    assert.deepEqual(migrated.approvals, VERSION_1_FIXTURE.approvals, 'untouched parts carry over');
    assert.deepEqual(fixture, VERSION_1_FIXTURE, 'the input is not modified');
  });

  it('starts from the version the snapshot has', () => {
    const calls: number[] = [];
    const steps: Record<number, Migration> = {
      1: (snapshot) => {
        calls.push(1);
        return { ...snapshot };
      },
      2: (snapshot) => {
        calls.push(2);
        return { ...snapshot };
      },
    };
    assert.equal(migrateSnapshot({ schemaVersion: 2 }, steps, 3).schemaVersion, 3);
    assert.deepEqual(calls, [2]);
  });

  it('stamps the version itself, whatever a step returns', () => {
    const steps: Record<number, Migration> = { 1: (snapshot) => ({ ...snapshot, schemaVersion: 99 }) };
    assert.equal(migrateSnapshot(fixture, steps, 2).schemaVersion, 2);
  });

  const rejected: { name: string; raw: unknown; target: number; message: RegExp }[] = [
    {
      name: 'a newer version',
      raw: { schemaVersion: 4 },
      target: 3,
      message: /newer version.*schema 4.*up to 3/,
    },
    { name: 'a missing step', raw: { schemaVersion: 1 }, target: 2, message: /no migration from schema 1/ },
    { name: 'no version', raw: {}, target: 1, message: /schemaVersion/ },
    { name: 'a fractional version', raw: { schemaVersion: 1.5 }, target: 2, message: /schemaVersion/ },
    { name: 'a negative version', raw: { schemaVersion: -1 }, target: 1, message: /schemaVersion/ },
    { name: 'null', raw: null, target: 1, message: /not a JSON object/ },
    { name: 'an array', raw: [], target: 1, message: /not a JSON object/ },
    { name: 'a string', raw: 'state', target: 1, message: /not a JSON object/ },
  ];

  for (const { name, raw, target, message } of rejected) {
    it(`rejects ${name}`, () => {
      assert.throws(() => migrateSnapshot(raw, {}, target), message);
    });
  }
});
