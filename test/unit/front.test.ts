/**
 * The views of `src/core/front.ts`: the session runner and the store as one chat service of a
 * machine of several gets them. Each is a decision table: for every method, a record of its own,
 * a record of the other chat service, and a record whose session is gone. A record of the other
 * is answered as an id nobody has, takes no input, and is neither written nor removed; what is
 * the machine's passes through. This is the separation of two chat services at its smallest;
 * what the runtime builds on it is held by `test/unit/runtime-fronts.test.ts`.
 *
 * And the one thing that crosses (`elsewhereOf`): what a chat service is told of the tasks of
 * the others for the commands that are about the whole machine, by the same kind of table. It
 * lists them, counts those that wait for their project, and hands one of them a stop of the
 * owner; of its own chat service it says nothing and stops nothing.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Elsewhere, elsewhereOf, type Owns, ownSessions, ownStore } from '../../src/core/front.ts';
import type { OwnerInput, Sessions } from '../../src/core/sessions.ts';
import type {
  ApprovalRecord,
  ChoiceRecord,
  MessageRef,
  OwnerMessage,
  SessionRecord,
  ThreadRef,
} from '../../src/core/types.ts';
import type { PendingPost, Store } from '../../src/ports.ts';
import { ManualClock } from '../fakes/clock.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- places and records

/** The conversations of one chat service, which names none of its own: every place but the other's. */
const HERE = 'C0000000001';
const ALSO_HERE = 'D0000000001';
/** The one conversation of the other chat service. */
const THERE = '100000000000000202';

/** Whether a conversation belongs to the chat service of the first front, and to that of the second. */
const here: Owns = (channel) => channel !== THERE;
const there: Owns = (channel) => channel === THERE;

/** Values the types forbid, as a record that came from somewhere else can hold them. */
function untyped<T>(value: unknown): T {
  return value as T;
}

function threadIn(channel: string, ts = '1700000000.000100'): ThreadRef {
  return { channel, threadTs: ts };
}

function session(id: string, channel: string, fields: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    thread: threadIn(channel, `1700000000.${id.replace(/\D/g, '').padStart(6, '0')}`),
    agent: 'claude',
    cwd: '/work/project',
    mode: 'ask',
    phase: 'dormant',
    title: `task of ${id}`,
    waiting: [],
    createdAt: 1000,
    activeAt: 1000,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...fields,
  };
}

function approval(id: string, sessionId: string, message?: MessageRef): ApprovalRecord {
  return {
    id,
    sessionId,
    requestId: `request-of-${id}`,
    subjectHash: `hash-of-${id}`,
    summary: 'Write notes.txt',
    offers: ['approve', 'deny'],
    state: 'pending',
    createdAt: 1000,
    ...(message === undefined ? {} : { message }),
  };
}

function choice(id: string, channel: string, fields: Partial<ChoiceRecord> = {}): ChoiceRecord {
  return {
    id,
    thread: threadIn(channel, `1700000001.${id.replace(/\D/g, '').padStart(6, '0')}`),
    message: { id: `message-of-${id}`, text: 'please look at the notes' },
    offered: ['scratch', 'site'],
    createdAt: 1000,
    ...fields,
  };
}

function post(id: string, channel: string, fields: Partial<PendingPost> = {}): PendingPost {
  return {
    id,
    to: { channel, threadTs: '1700000002.000100' },
    item: { kind: 'markdown', text: `What ${id} still has to say.` },
    createdAt: 1000,
    ...fields,
  };
}

const MESSAGE: OwnerMessage = { id: 'm-1', text: 'please look at the notes' };
const STOP: OwnerInput = { type: 'stop', reason: 'owner' };

/** What a call comes to: what it returns, or the kind and the message of what it throws. */
function outcome(call: () => unknown): unknown {
  try {
    return { returned: call() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

// ----------------------------------------------------------------------------- the session runner

/**
 * A session runner that answers from a store and writes down every call it gets, so that a test
 * can tell what a view handed on and what it answered by itself.
 */
class RecordingRunner implements Sessions {
  /** Every call that reached the runner, oldest first. */
  readonly calls: string[] = [];
  /** Every input that reached the runner, oldest first, each with the id of the session it was for. */
  readonly delivered: [sessionId: string, input: OwnerInput][] = [];
  /** The approvals that are open in memory, by id: the runner answers with them before the store. */
  readonly open = new Map<string, ApprovalRecord>();
  /** What `deliver` answers for a session the runner has. */
  takes = true;
  /** When set, `begin` throws it, as the runner does for a thread that holds a session. */
  refusal: Error | undefined;

  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  begin(record: SessionRecord, message: OwnerMessage): void {
    this.calls.push(`begin ${record.id} ${message.id}`);
    if (this.refusal !== undefined) throw this.refusal;
    this.#store.putSession(record);
  }

  deliver(sessionId: string, input: OwnerInput): boolean {
    this.calls.push(`deliver ${sessionId} ${input.type}`);
    this.delivered.push([sessionId, structuredClone(input)]);
    return this.#store.getSession(sessionId) !== undefined && this.takes;
  }

  find(thread: ThreadRef): SessionRecord | undefined {
    this.calls.push(`find ${thread.channel}`);
    return this.#store.findSessionByThread(thread);
  }

  get(sessionId: string): SessionRecord | undefined {
    this.calls.push(`get ${sessionId}`);
    return this.#store.getSession(sessionId);
  }

  list(): SessionRecord[] {
    this.calls.push('list');
    return this.#store.listSessions();
  }

  approval(approvalId: string): ApprovalRecord | undefined {
    this.calls.push(`approval ${approvalId}`);
    return this.open.get(approvalId) ?? this.#store.getApproval(approvalId);
  }

  async recover(): Promise<void> {
    this.calls.push('recover');
  }

  async shutdown(): Promise<number> {
    this.calls.push('shutdown');
    return 0;
  }

  async settled(): Promise<void> {
    this.calls.push('settled');
  }
}

/** A machine of two chat services: one store, one runner, and what each of the two fronts sees of them. */
type Machine = {
  store: MemoryStore;
  runner: RecordingRunner;
  /** The runner as the front of each chat service gets it. */
  sessionsHere: Sessions;
  sessionsThere: Sessions;
  /** The store as the front of each chat service gets it. */
  storeHere: Store;
  storeThere: Store;
};

/**
 * A machine whose store holds, for each chat service: a session at work with an approval, a
 * task that waits for its project, and a message still to be sent. Beside them it holds the
 * approvals whose session is gone: one whose card stands in a place of each chat service, and
 * one without a card.
 */
function machine(): Machine {
  const store = new MemoryStore(new ManualClock());
  store.putSession(session('s-1', HERE, { phase: 'running' }));
  store.putSession(session('s-2', ALSO_HERE));
  store.putSession(session('s-9', THERE, { phase: 'waiting_approval' }));
  store.putApproval(approval('ap-1', 's-1', { channel: HERE, ts: '1700000003.000100' }));
  store.putApproval(approval('ap-9', 's-9', { channel: THERE, ts: '100000000000000301:100000000000000302' }));
  store.putApproval(approval('ap-gone-here', 's-gone', { channel: HERE, ts: '1700000003.000200' }));
  store.putApproval(approval('ap-gone-there', 's-gone', { channel: THERE, ts: '100000000000000303' }));
  store.putApproval(approval('ap-nowhere', 's-gone'));
  store.putChoice(choice('ch-1', HERE));
  store.putChoice(choice('ch-9', THERE));
  store.putPendingPost(post('post-1', HERE));
  store.putPendingPost(post('post-9', THERE));
  store.setValue('owner.dm', ALSO_HERE);
  const runner = new RecordingRunner(store);
  return {
    store,
    runner,
    sessionsHere: ownSessions(runner, here),
    sessionsThere: ownSessions(runner, there),
    storeHere: ownStore(store, here),
    storeThere: ownStore(store, there),
  };
}

const ids = (records: readonly { id: string }[]): string[] => records.map((record) => record.id);

describe('ownSessions', () => {
  it('finds the session of a thread of its own, and asks the runner about no thread of another chat service', () => {
    const { runner, sessionsHere, sessionsThere, store } = machine();
    const mine = store.getSession('s-1') as SessionRecord;
    const theirs = store.getSession('s-9') as SessionRecord;

    assert.deepEqual(sessionsHere.find(mine.thread), mine);
    assert.deepEqual(runner.calls.splice(0), [`find ${HERE}`]);
    assert.equal(sessionsHere.find(theirs.thread), undefined);
    assert.deepEqual(runner.calls.splice(0), [], 'the runner was not asked');
    assert.equal(
      sessionsHere.find(threadIn(HERE, '1700000009.000900')),
      undefined,
      'a thread without a session',
    );

    assert.deepEqual(sessionsThere.find(theirs.thread), theirs);
    assert.equal(sessionsThere.find(mine.thread), undefined);
    assert.deepEqual(runner.calls.splice(1), [`find ${THERE}`]);
  });

  it('finds no session for what is no thread', () => {
    const { runner, sessionsHere, sessionsThere } = machine();
    for (const thread of [undefined, null, 'C0000000001', 7, {}, { channel: 7 }, { threadTs: 'x' }, [HERE]]) {
      assert.equal(sessionsHere.find(untyped(thread)), undefined, JSON.stringify(thread));
      assert.equal(sessionsThere.find(untyped(thread)), undefined, JSON.stringify(thread));
    }
    assert.deepEqual(runner.calls, [], 'the runner was not asked');
  });

  it('gets a session of its own by its id, and answers for a session of another chat service as for an id nobody has', () => {
    const { sessionsHere, sessionsThere, store } = machine();
    assert.deepEqual(sessionsHere.get('s-1'), store.getSession('s-1'));
    assert.deepEqual(sessionsHere.get('s-2'), store.getSession('s-2'));
    assert.equal(sessionsHere.get('s-9'), undefined);
    assert.equal(sessionsHere.get('s-none'), undefined);
    assert.deepEqual(sessionsThere.get('s-9'), store.getSession('s-9'));
    assert.equal(sessionsThere.get('s-1'), undefined);
    assert.equal(sessionsThere.get('s-2'), undefined);
  });

  it('lists the sessions of its own, in the order of the runner', () => {
    const { sessionsHere, sessionsThere } = machine();
    assert.deepEqual(ids(sessionsHere.list()), ['s-1', 's-2']);
    assert.deepEqual(ids(sessionsThere.list()), ['s-9']);
  });

  it('gives an approval to the chat service its session belongs to, and where the session is gone, to the one its card stands in', () => {
    const { sessionsHere, sessionsThere, store } = machine();
    const table: readonly (readonly [id: string, here: boolean, there: boolean, what: string])[] = [
      ['ap-1', true, false, 'the approval of a session of the first'],
      ['ap-9', false, true, 'the approval of a session of the second'],
      ['ap-gone-here', true, false, 'the session is gone, the card stands in a place of the first'],
      ['ap-gone-there', false, true, 'the session is gone, the card stands in a place of the second'],
      ['ap-nowhere', false, false, 'the session is gone and there is no card: it has no place'],
      ['ap-none', false, false, 'an id nobody has'],
    ];
    for (const [id, mine, theirs, what] of table) {
      assert.deepEqual(sessionsHere.approval(id), mine ? store.getApproval(id) : undefined, what);
      assert.deepEqual(sessionsThere.approval(id), theirs ? store.getApproval(id) : undefined, what);
    }
  });

  it('goes by the thread of the session and not by the card where the two are not in one conversation', () => {
    const { sessionsHere, sessionsThere, store } = machine();
    store.putApproval(approval('ap-astray', 's-9', { channel: HERE, ts: '1700000003.000300' }));
    assert.equal(sessionsHere.approval('ap-astray'), undefined);
    assert.deepEqual(sessionsThere.approval('ap-astray'), store.getApproval('ap-astray'));
  });

  it('gives an approval that is open in memory to the chat service of its session as well', () => {
    const { runner, sessionsHere, sessionsThere } = machine();
    const open = approval('ap-open', 's-9');
    runner.open.set(open.id, open);
    assert.equal(sessionsHere.approval('ap-open'), undefined);
    assert.deepEqual(sessionsThere.approval('ap-open'), open);
  });

  it('hands an input to a session of its own and answers what the runner answers', () => {
    const { runner, sessionsHere } = machine();
    assert.equal(sessionsHere.deliver('s-1', STOP), true);
    assert.deepEqual(
      runner.calls.filter((call) => call.startsWith('deliver')),
      ['deliver s-1 stop'],
    );
    runner.takes = false;
    assert.equal(sessionsHere.deliver('s-1', STOP), false, 'a runner that is shutting down takes nothing');
  });

  it('hands nothing to a session of another chat service, and answers false as for a session nobody has', () => {
    const { runner, sessionsHere, sessionsThere } = machine();
    const card: MessageRef = { channel: THERE, ts: '100000000000000301:100000000000000302' };
    const inputs: readonly OwnerInput[] = [
      STOP,
      { type: 'message', message: MESSAGE },
      { type: 'retract', messageId: 'm-1' },
      { type: 'set_mode', mode: 'auto', announce: true },
      { type: 'approval_click', approvalId: 'ap-9', choice: 'approve', on: card },
      { type: 'question', card: 'control', asking: true, on: card },
      { type: 'resume' },
      { type: 'fresh' },
      { type: 'project_gone' },
    ];
    for (const input of inputs) {
      assert.equal(sessionsHere.deliver('s-9', input), false, input.type);
      assert.equal(sessionsHere.deliver('s-none', input), false, input.type);
      assert.equal(sessionsThere.deliver('s-1', input), false, input.type);
    }
    assert.deepEqual(
      runner.calls.filter((call) => call.startsWith('deliver')),
      [],
      'no input reached the runner',
    );
  });

  it('begins a session in a place of its own, and throws what the runner throws', () => {
    const { runner, sessionsHere, store } = machine();
    const record = session('s-3', HERE);
    sessionsHere.begin(record, MESSAGE);
    assert.deepEqual(runner.calls, ['begin s-3 m-1']);
    assert.deepEqual(store.getSession('s-3'), record);
    runner.refusal = new Error('a session with this id or in this thread exists');
    assert.throws(() => sessionsHere.begin(session('s-4', HERE), MESSAGE), runner.refusal);
  });

  it('begins no session in a place of another chat service: it throws, and the runner is not asked', () => {
    const { runner, sessionsHere, sessionsThere, store } = machine();
    const refused = /^Error: the thread of a new session is no place of this chat service$/;
    assert.throws(() => sessionsHere.begin(session('s-3', THERE), MESSAGE), refused);
    assert.throws(() => sessionsThere.begin(session('s-4', HERE), MESSAGE), refused);
    for (const record of [undefined, null, {}, { thread: null }, { thread: { channel: 7 } }]) {
      assert.throws(() => sessionsHere.begin(untyped(record), MESSAGE), refused, JSON.stringify(record));
    }
    assert.deepEqual(runner.calls, [], 'the runner was not asked');
    assert.equal(store.getSession('s-3'), undefined);
    assert.equal(store.getSession('s-4'), undefined);
  });

  it('does not settle, stop or wait for the runner: that is the machine’s to do, and a front that tries is refused', () => {
    const { runner, sessionsHere } = machine();
    const refused =
      /^Error: the session runner is settled, stopped and waited for by the machine, not by one chat service$/;
    assert.throws(() => sessionsHere.recover(), refused);
    assert.throws(() => sessionsHere.shutdown(1000), refused);
    assert.throws(() => sessionsHere.settled(), refused);
    assert.deepEqual(runner.calls, []);
  });
});

// ----------------------------------------------------------------------------- the store

/** What a view of the store throws for a write that is not its front's to make. */
const REFUSED_WRITE =
  /^Error: a record that stands in no place of this chat service is not written through it$/;

describe('ownStore', () => {
  /** What every write of the store changed since `from`, as `op key`. */
  const written = (store: MemoryStore, from = 0): string[][] =>
    store.writes.slice(from).map((write) => write.changes.map((change) => `${change.op} ${change.key}`));

  it('reads the tasks that wait for their project in places of its own, and answers for one of another chat service as for an id nobody has', () => {
    const { store, storeHere, storeThere } = machine();
    const mine = store.getChoice('ch-1') as ChoiceRecord;
    const theirs = store.getChoice('ch-9') as ChoiceRecord;

    assert.deepEqual(storeHere.getChoice('ch-1'), mine);
    assert.equal(storeHere.getChoice('ch-9'), undefined);
    assert.equal(storeHere.getChoice('ch-none'), undefined);
    assert.deepEqual(storeHere.findChoiceByThread(mine.thread), mine);
    assert.equal(storeHere.findChoiceByThread(theirs.thread), undefined);
    assert.deepEqual(ids(storeHere.listChoices()), ['ch-1']);

    assert.deepEqual(storeThere.getChoice('ch-9'), theirs);
    assert.equal(storeThere.getChoice('ch-1'), undefined);
    assert.deepEqual(storeThere.findChoiceByThread(theirs.thread), theirs);
    assert.equal(storeThere.findChoiceByThread(mine.thread), undefined);
    assert.deepEqual(ids(storeThere.listChoices()), ['ch-9']);
  });

  it('keeps a task that waits for its project in a place of its own, and refuses to keep one in a place of another chat service', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    storeHere.putChoice(choice('ch-2', ALSO_HERE));
    storeThere.putChoice(choice('ch-8', THERE));
    // A record of its own is written again, as when the place of its card is learned.
    storeHere.putChoice({ ...choice('ch-1', HERE), card: { channel: HERE, ts: '1700000005.000100' } });
    assert.deepEqual(written(store, before), [['putChoice ch-2'], ['putChoice ch-8'], ['putChoice ch-1']]);

    const refused = REFUSED_WRITE;
    assert.throws(() => storeHere.putChoice(choice('ch-3', THERE)), refused);
    assert.throws(() => storeThere.putChoice(choice('ch-4', HERE)), refused);
    assert.throws(() => storeHere.putChoice({ ...choice('ch-9', THERE), offered: [] }), refused);
    assert.throws(() => storeThere.putChoice({ ...choice('ch-1', THERE), thread: threadIn(HERE) }), refused);
    assert.throws(() => storeHere.putChoice(untyped({ id: 'ch-5' })), refused);
    assert.throws(() => storeHere.putChoice(untyped(null)), refused);
    assert.equal(store.writes.length, before + 3, 'nothing else was written');
  });

  it('refuses to keep a record of its own under the id of a record of another chat service, whose place it would take', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    assert.throws(() => storeHere.putChoice(choice('ch-9', HERE)), REFUSED_WRITE);
    assert.throws(() => storeThere.putChoice(choice('ch-1', THERE)), REFUSED_WRITE);
    assert.throws(() => storeHere.putSession(session('s-9', HERE)), REFUSED_WRITE);
    assert.throws(() => storeThere.putSession(session('s-1', THERE)), REFUSED_WRITE);
    assert.throws(() => storeHere.putApproval(approval('ap-9', 's-1')), REFUSED_WRITE);
    assert.throws(() => storeThere.putApproval(approval('ap-gone-here', 's-9')), REFUSED_WRITE);
    // An approval without a place is nobody's to replace.
    assert.throws(() => storeHere.putApproval(approval('ap-nowhere', 's-1')), REFUSED_WRITE);
    assert.equal(store.writes.length, before, 'nothing was written');
    assert.equal(store.getChoice('ch-9')?.thread.channel, THERE);
    assert.equal(store.getSession('s-9')?.thread.channel, THERE);
    assert.equal(store.getApproval('ap-9')?.sessionId, 's-9');
  });

  it('removes a task that waits for its project only where it is its own', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    storeHere.removeChoice('ch-9');
    storeThere.removeChoice('ch-1');
    storeHere.removeChoice('ch-none');
    assert.equal(store.writes.length, before, 'nothing was removed');
    assert.deepEqual(ids(store.listChoices()), ['ch-1', 'ch-9']);
    storeHere.removeChoice('ch-1');
    storeThere.removeChoice('ch-9');
    assert.deepEqual(written(store, before), [['removeChoice ch-1'], ['removeChoice ch-9']]);
  });

  it('lists the messages still to be sent to places of its own, in the order of the store', () => {
    const { store, storeHere, storeThere } = machine();
    store.putPendingPost(post('post-2', ALSO_HERE));
    store.putPendingPost(post('post-8', THERE, { replaces: { channel: THERE, ts: '100000000000000304' } }));
    store.putPendingPost(post('post-3', HERE, { to: { channel: HERE } }));
    assert.deepEqual(ids(storeHere.listPendingPosts()), ['post-1', 'post-2', 'post-3']);
    assert.deepEqual(ids(storeThere.listPendingPosts()), ['post-9', 'post-8']);
    assert.deepEqual(storeThere.listPendingPosts()[1], store.listPendingPosts()[3]);
  });

  it('keeps a message still to be sent to a place of its own, and refuses to keep one for a place of another chat service', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    storeHere.putPendingPost(post('post-2', ALSO_HERE));
    storeThere.putPendingPost(post('post-8', THERE));
    assert.deepEqual(written(store, before), [['putPendingPost post-2'], ['putPendingPost post-8']]);

    const refused = REFUSED_WRITE;
    assert.throws(() => storeHere.putPendingPost(post('post-3', THERE)), refused);
    assert.throws(() => storeThere.putPendingPost(post('post-4', HERE)), refused);
    assert.throws(
      () => storeThere.putPendingPost(post('post-5', ALSO_HERE, { to: { channel: ALSO_HERE } })),
      refused,
    );
    assert.throws(() => storeHere.putPendingPost(untyped({ id: 'post-6', to: null })), refused);
    assert.throws(() => storeHere.putPendingPost(untyped(undefined)), refused);
    assert.equal(store.writes.length, before + 2, 'nothing else was written');
  });

  it('removes a message that was sent by its id: an outbox removes what it stored or recovered, which is its own', () => {
    const { store, storeHere } = machine();
    const before = store.writes.length;
    storeHere.removePendingPost('post-1');
    storeHere.removePendingPost('post-none');
    assert.deepEqual(written(store, before), [['removePendingPost post-1']]);
  });

  it('reads the sessions of its own, and answers for a session of another chat service as for an id nobody has', () => {
    const { store, storeHere, storeThere } = machine();
    const mine = store.getSession('s-1') as SessionRecord;
    const theirs = store.getSession('s-9') as SessionRecord;
    assert.deepEqual(storeHere.getSession('s-1'), mine);
    assert.equal(storeHere.getSession('s-9'), undefined);
    assert.equal(storeHere.getSession('s-none'), undefined);
    assert.deepEqual(storeHere.findSessionByThread(mine.thread), mine);
    assert.equal(storeHere.findSessionByThread(theirs.thread), undefined);
    assert.deepEqual(ids(storeHere.listSessions()), ['s-1', 's-2']);
    assert.deepEqual(storeThere.getSession('s-9'), theirs);
    assert.equal(storeThere.getSession('s-1'), undefined);
    assert.deepEqual(storeThere.findSessionByThread(theirs.thread), theirs);
    assert.equal(storeThere.findSessionByThread(mine.thread), undefined);
    assert.deepEqual(ids(storeThere.listSessions()), ['s-9']);
  });

  it('writes and removes a session only in a place of its own', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    const refused = REFUSED_WRITE;
    assert.throws(() => storeHere.putSession(session('s-3', THERE)), refused);
    assert.throws(() => storeThere.putSession(session('s-1', HERE, { phase: 'failed' })), refused);
    assert.throws(() => storeHere.putSession(untyped({ id: 's-4' })), refused);
    storeHere.removeSession('s-9');
    storeThere.removeSession('s-1');
    storeHere.removeSession('s-none');
    assert.equal(store.writes.length, before, 'nothing was written and nothing removed');

    storeHere.putSession(session('s-3', HERE));
    storeThere.putSession(session('s-8', THERE));
    storeHere.removeSession('s-2');
    storeThere.removeSession('s-9');
    assert.deepEqual(written(store, before), [
      ['putSession s-3'],
      ['putSession s-8'],
      ['removeSession s-2'],
      ['removeSession s-9'],
    ]);
  });

  it('reads an approval where its session is its own, and where the session is gone, where its card stands in a place of its own', () => {
    const { store, storeHere, storeThere } = machine();
    const table: readonly (readonly [id: string, here: boolean, there: boolean])[] = [
      ['ap-1', true, false],
      ['ap-9', false, true],
      ['ap-gone-here', true, false],
      ['ap-gone-there', false, true],
      ['ap-nowhere', false, false],
      ['ap-none', false, false],
    ];
    for (const [id, mine, theirs] of table) {
      assert.deepEqual(storeHere.getApproval(id), mine ? store.getApproval(id) : undefined, id);
      assert.deepEqual(storeThere.getApproval(id), theirs ? store.getApproval(id) : undefined, id);
    }
    assert.deepEqual(ids(storeHere.listApprovals()), ['ap-1', 'ap-gone-here']);
    assert.deepEqual(ids(storeThere.listApprovals()), ['ap-9', 'ap-gone-there']);
  });

  it('writes and removes an approval only where it is its own, and one that has no place nowhere', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    const refused = REFUSED_WRITE;
    assert.throws(() => storeHere.putApproval(approval('ap-2', 's-9')), refused);
    assert.throws(() => storeThere.putApproval({ ...approval('ap-1', 's-1'), state: 'approved' }), refused);
    assert.throws(
      () => storeHere.putApproval(approval('ap-3', 's-gone', { channel: THERE, ts: 'x' })),
      refused,
    );
    for (const view of [storeHere, storeThere]) {
      assert.throws(
        () => view.putApproval(approval('ap-4', 's-gone')),
        refused,
        'an approval without a place',
      );
      assert.throws(() => view.putApproval(untyped({ id: 'ap-5' })), refused);
      view.removeApproval('ap-nowhere');
      view.removeApproval('ap-none');
    }
    storeHere.removeApproval('ap-9');
    storeHere.removeApproval('ap-gone-there');
    storeThere.removeApproval('ap-1');
    storeThere.removeApproval('ap-gone-here');
    assert.equal(store.writes.length, before, 'nothing was written and nothing removed');
    assert.equal(store.getApproval('ap-1')?.state, 'pending');

    storeHere.putApproval(approval('ap-2', 's-2'));
    storeThere.putApproval(approval('ap-8', 's-gone', { channel: THERE, ts: '100000000000000305' }));
    storeHere.removeApproval('ap-gone-here');
    storeThere.removeApproval('ap-9');
    assert.deepEqual(written(store, before), [
      ['putApproval ap-2'],
      ['putApproval ap-8'],
      ['removeApproval ap-gone-here'],
      ['removeApproval ap-9'],
    ]);
  });

  it('claims an event and reads and writes a value as the store itself: those are the machine’s, and a front is handed its keys by name', () => {
    const { store, storeHere, storeThere } = machine();
    assert.equal(storeHere.claim(`message:${HERE}:1700000000.000100`, 1000), true);
    assert.equal(
      storeThere.claim(`message:${HERE}:1700000000.000100`, 1000),
      false,
      'the claim is one store’s',
    );
    assert.equal(storeThere.claim(`message:${THERE}:100000000000000306`, 1000), true);
    assert.equal(storeHere.getValue('owner.dm'), ALSO_HERE);
    assert.equal(storeThere.getValue('owner.dm'), ALSO_HERE);
    storeThere.setValue('owner.dm.there', THERE);
    assert.equal(store.getValue('owner.dm.there'), THERE);
    assert.equal(storeHere.getValue('owner.dm.there'), THERE);
  });

  it('makes one write of a batch of the store and what a front does inside it', () => {
    const { store, storeHere, storeThere } = machine();
    const before = store.writes.length;
    // The runner opens the batch of an input, and the outbox of the session stores a message inside it.
    const answer = store.batch(() => {
      store.putSession(session('s-1', HERE, { phase: 'idle' }));
      storeHere.putPendingPost(post('post-2', HERE));
      return storeHere.batch(() => {
        storeHere.removePendingPost('post-1');
        return 'done';
      });
    });
    assert.equal(answer, 'done');
    // A front opens the batch of a task it keeps, and the other front writes inside it.
    storeThere.batch(() => {
      storeThere.putChoice(choice('ch-8', THERE));
      storeHere.putChoice(choice('ch-2', HERE));
    });
    assert.deepEqual(written(store, before), [
      ['putSession s-1', 'putPendingPost post-2', 'removePendingPost post-1'],
      ['putChoice ch-8', 'putChoice ch-2'],
    ]);
  });

  it('takes back the whole batch in which a front tried to write a record of another chat service', () => {
    const { store, storeHere } = machine();
    const before = store.writes.length;
    assert.throws(
      () =>
        storeHere.batch(() => {
          storeHere.putChoice(choice('ch-2', HERE));
          storeHere.putPendingPost(post('post-3', THERE));
        }),
      REFUSED_WRITE,
    );
    assert.equal(store.writes.length, before);
    assert.equal(store.getChoice('ch-2'), undefined);
  });

  it('throws what the store throws, for a read and for a write of its own', () => {
    const { store, storeHere } = machine();
    for (const [method, call] of [
      ['listPendingPosts', () => storeHere.listPendingPosts()],
      ['getChoice', () => storeHere.getChoice('ch-1')],
      ['putChoice', () => storeHere.putChoice(choice('ch-2', HERE))],
      ['getValue', () => storeHere.getValue('owner.dm')],
      ['claim', () => storeHere.claim('message:x', 1000)],
    ] as const) {
      const failure = new Error(`the store failed at ${method}`);
      store.failNext(method, failure);
      assert.throws(call, failure, method);
    }
  });
});

// ----------------------------------------------------------------------------- every record has one front

/** Numbers from 0 up to 1 that are the same for the same seed, so a run that fails can be run again. */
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
 * What the front of one chat service is handed: the runner and the store as it sees them, and what
 * is its own.
 */
type View = { sessions: Sessions; store: Store; owns: Owns };

describe('the views of two chat services over one store', () => {
  it('show every record that has a place to exactly one of the two, through 300 generated stores, and take an input for a session from that one alone', () => {
    const random = seeded(20_261_211);
    const places = [HERE, ALSO_HERE, THERE, THERE, 'G0000000001', '100000000000000209'];
    const place = (): string => places[Math.floor(random() * places.length)] ?? HERE;
    let shown = 0;
    for (let round = 0; round < 300; round += 1) {
      const store = new MemoryStore(new ManualClock());
      const runner = new RecordingRunner(store);
      const views: View[] = [
        { sessions: ownSessions(runner, here), store: ownStore(store, here), owns: here },
        { sessions: ownSessions(runner, there), store: ownStore(store, there), owns: there },
      ];
      const count = 1 + Math.floor(random() * 6);
      for (let index = 0; index < count; index += 1) {
        store.putSession(session(`s-${index}`, place()));
        store.putChoice(choice(`ch-${index}`, place()));
        store.putPendingPost(post(`post-${index}`, place()));
        // The session of an approval is there, or gone; its card is there, or was never posted.
        const sessionId = random() < 0.6 ? `s-${Math.floor(random() * count)}` : 's-gone';
        const card =
          random() < 0.7
            ? { channel: place(), ts: `1700000004.${String(index).padStart(6, '0')}` }
            : undefined;
        store.putApproval(approval(`ap-${index}`, sessionId, card));
      }
      const where = `round ${round}`;

      for (const record of store.listSessions()) {
        const seeing = views.filter((view) => view.sessions.get(record.id) !== undefined);
        assert.equal(seeing.length, 1, where);
        assert.equal(seeing[0]?.owns(record.thread.channel), true, where);
        const took: boolean[] = views.map((view) => view.sessions.deliver(record.id, STOP));
        assert.deepEqual(
          took,
          views.map((view) => view === seeing[0]),
          where,
        );
        assert.deepEqual(
          views.map((view) => view.sessions.find(record.thread)?.thread.channel),
          views.map((view) => (view === seeing[0] ? record.thread.channel : undefined)),
          where,
        );
        shown += 1;
      }
      for (const record of store.listChoices()) {
        const seeing = views.filter((view) => view.store.getChoice(record.id) !== undefined);
        assert.equal(seeing.length, 1, where);
        assert.equal(seeing[0]?.owns(record.thread.channel), true, where);
      }
      for (const record of store.listApprovals()) {
        const owner = store.getSession(record.sessionId)?.thread.channel ?? record.message?.channel;
        const seeing = views.filter((view) => view.sessions.approval(record.id) !== undefined);
        assert.equal(seeing.length, owner === undefined ? 0 : 1, where);
        if (owner !== undefined) assert.equal(seeing[0]?.owns(owner), true, where);
        assert.deepEqual(
          views.map((view) => view.store.getApproval(record.id) !== undefined),
          views.map((view) => view === seeing[0]),
          where,
        );
      }
      // The lists of the two together are the lists of the store, and no record stands in both.
      const together = (list: (view: View) => { id: string }[]): string[] =>
        views.flatMap((view) => ids(list(view))).sort();
      const placed = store
        .listApprovals()
        .filter((record) => store.getSession(record.sessionId) !== undefined || record.message !== undefined);
      assert.deepEqual(
        together((view) => view.sessions.list()),
        ids(store.listSessions()).sort(),
        where,
      );
      assert.deepEqual(
        together((view) => view.store.listSessions()),
        ids(store.listSessions()).sort(),
        where,
      );
      assert.deepEqual(
        together((view) => view.store.listChoices()),
        ids(store.listChoices()).sort(),
        where,
      );
      assert.deepEqual(
        together((view) => view.store.listApprovals()),
        ids(placed).sort(),
        where,
      );
      assert.deepEqual(
        together((view) => view.store.listPendingPosts()),
        ids(store.listPendingPosts()).sort(),
        where,
      );
    }
    assert.ok(shown > 500, `only ${shown} sessions were shown`);
  });

  it('answer every read of one chat service about a record of the other with what it answers about an id nobody has', () => {
    const { runner, sessionsHere, storeHere, store } = machine();
    const theirs = store.getSession('s-9') as SessionRecord;
    const waiting = store.getChoice('ch-9') as ChoiceRecord;
    const pairs: readonly (readonly [what: string, about: () => unknown, nobody: () => unknown])[] = [
      ['a session by its id', () => sessionsHere.get('s-9'), () => sessionsHere.get('s-none')],
      [
        'a session by its thread',
        () => sessionsHere.find(theirs.thread),
        () => sessionsHere.find(threadIn(HERE, '1700000009.000900')),
      ],
      ['an approval', () => sessionsHere.approval('ap-9'), () => sessionsHere.approval('ap-none')],
      ['an input', () => sessionsHere.deliver('s-9', STOP), () => sessionsHere.deliver('s-none', STOP)],
      ['a waiting task by its id', () => storeHere.getChoice('ch-9'), () => storeHere.getChoice('ch-none')],
      [
        'a waiting task by its thread',
        () => storeHere.findChoiceByThread(waiting.thread),
        () => storeHere.findChoiceByThread(threadIn(HERE, '1700000009.000900')),
      ],
      ['a stored session', () => storeHere.getSession('s-9'), () => storeHere.getSession('s-none')],
      ['a stored approval', () => storeHere.getApproval('ap-9'), () => storeHere.getApproval('ap-none')],
    ];
    for (const [what, about, nobody] of pairs) assert.deepEqual(outcome(about), outcome(nobody), what);
    assert.deepEqual(
      runner.calls.filter((call) => call.startsWith('deliver')),
      [],
    );
  });
});

// ----------------------------------------------------------------------------- what crosses

/** How long a task waits for its project on the machine of these tests. */
const TTL = 7_200_000;

/**
 * The name the chat service of a conversation is shown by to each of the two fronts: that of
 * the other chat service, and nothing for a conversation of the front that asks.
 */
const seenFromHere = (channel: string): string | undefined => (here(channel) ? undefined : 'There');
const seenFromThere = (channel: string): string | undefined => (there(channel) ? undefined : 'Here');

/** What each of the two fronts of a machine is told of the chat service of the other. */
function elsewheres(
  on: Pick<Machine, 'runner' | 'store'>,
  choiceTtlMs: number = TTL,
): { fromHere: Elsewhere; fromThere: Elsewhere } {
  const { runner: sessions, store } = on;
  return {
    fromHere: elsewhereOf({ sessions, store, shownAt: seenFromHere, choiceTtlMs }),
    fromThere: elsewhereOf({ sessions, store, shownAt: seenFromThere, choiceTtlMs }),
  };
}

describe('elsewhereOf', () => {
  it('asks nothing of the runner or the store while it is made', () => {
    const on = machine();
    const before = on.store.writes.length;
    elsewheres(on);
    assert.deepEqual(on.runner.calls, []);
    assert.equal(on.store.writes.length, before);
  });

  it('lists the sessions of the other chat service, each whole and with the name its chat service is shown by, in the order of the runner, and none of the chat service that asks', () => {
    const on = machine();
    on.store.putSession(session('s-7', THERE));
    on.store.putSession(session('s-3', HERE, { phase: 'queued' }));
    on.store.putSession(session('s-8', THERE, { phase: 'failed' }));
    const { fromHere, fromThere } = elsewheres(on);
    const stored = (id: string): SessionRecord => on.store.getSession(id) as SessionRecord;

    // In whatever phase a session is: which of them a command shows or stops is the bridge's to say.
    assert.deepEqual(fromHere.sessions(), [
      { ...stored('s-9'), service: 'There' },
      { ...stored('s-7'), service: 'There' },
      { ...stored('s-8'), service: 'There' },
    ]);
    assert.deepEqual(fromThere.sessions(), [
      { ...stored('s-1'), service: 'Here' },
      { ...stored('s-2'), service: 'Here' },
      { ...stored('s-3'), service: 'Here' },
    ]);
    assert.deepEqual(on.runner.calls, ['list', 'list'], 'the runner is asked for its list, and nothing else');
    assert.deepEqual(on.runner.delivered, []);
  });

  it('lists nothing where every session is one of the chat service that asks', () => {
    const store = new MemoryStore(new ManualClock());
    store.putSession(session('s-1', HERE, { phase: 'running' }));
    store.putSession(session('s-2', ALSO_HERE));
    const { fromHere } = elsewheres({ runner: new RecordingRunner(store), store });
    assert.deepEqual(fromHere.sessions(), []);
    assert.equal(fromHere.waitingForProject(1000), 0);
  });

  it('leaves out what is no session with a thread in a conversation: it has no place, and is nobody’s', () => {
    const { store } = machine();
    const real = store.getSession('s-9') as SessionRecord;
    const odd: unknown[] = [
      undefined,
      null,
      'a session',
      { id: 's-odd' },
      { id: 's-odd', thread: null },
      { id: 's-odd', thread: { threadTs: '1' } },
      { id: 's-odd', thread: { channel: 7, threadTs: '1' } },
      real,
    ];
    const runner = new RecordingRunner(store);
    runner.list = () => untyped(odd);
    runner.get = (id) => (id === 's-odd' ? untyped(odd[4]) : store.getSession(id));
    // Asked of somebody to whom every conversation is one of another chat service.
    const told = elsewhereOf({ sessions: runner, store, shownAt: () => 'There', choiceTtlMs: TTL });
    assert.deepEqual(told.sessions(), [{ ...real, service: 'There' }]);
    assert.equal(told.stop('s-odd'), false);
    assert.deepEqual(runner.delivered, []);
  });

  it('takes a place for one of the chat service that asks unless it is told the name of another: what is no text is no name', () => {
    const on = machine();
    for (const answer of [undefined, null, 7, true, {}, ['There']]) {
      const told = elsewhereOf({
        sessions: on.runner,
        store: on.store,
        shownAt: () => untyped(answer),
        choiceTtlMs: TTL,
      });
      assert.deepEqual(told.sessions(), [], JSON.stringify(answer));
      assert.equal(told.waitingForProject(1000), 0, JSON.stringify(answer));
      assert.equal(told.stop('s-9'), false, JSON.stringify(answer));
    }
    assert.deepEqual(on.runner.delivered, []);
  });

  it('counts the tasks that wait for their project on the other chat service: those whose thread holds no session and whose time is not over', () => {
    const on = machine();
    on.store.putChoice(choice('ch-8', THERE, { createdAt: 5000 }));
    on.store.putChoice(choice('ch-2', ALSO_HERE, { createdAt: 9000 }));
    const { fromHere, fromThere } = elsewheres(on);
    const before = on.store.writes.length;

    assert.equal(fromHere.waitingForProject(9000), 2);
    assert.equal(fromThere.waitingForProject(9000), 2);
    // The time of a task is over once its lifetime has passed since its record was made.
    assert.equal(fromHere.waitingForProject(1000 + TTL - 1), 2);
    assert.equal(fromHere.waitingForProject(1000 + TTL), 1, 'the first one there is over');
    assert.equal(fromHere.waitingForProject(5000 + TTL - 1), 1);
    assert.equal(fromHere.waitingForProject(5000 + TTL), 0);
    assert.equal(fromThere.waitingForProject(1000 + TTL), 1, 'the first one here is over');
    assert.equal(fromThere.waitingForProject(9000 + TTL), 0);

    // A task whose thread holds a session has started, and waits no more.
    const started = on.store.getChoice('ch-8') as ChoiceRecord;
    on.store.putSession(session('s-7', THERE, { thread: started.thread }));
    assert.equal(fromHere.waitingForProject(9000), 1);
    assert.equal(fromThere.waitingForProject(9000), 2, 'what waits here is as it was');

    assert.equal(on.store.writes.length, before + 1, 'counting writes nothing: no task is ended by it');
    assert.deepEqual(ids(on.store.listChoices()), ['ch-1', 'ch-9', 'ch-8', 'ch-2']);
    assert.deepEqual(on.runner.delivered, []);
  });

  it('asks the runner only about the threads of the other chat service when it counts', () => {
    const on = machine();
    const { fromHere, fromThere } = elsewheres(on);
    fromHere.waitingForProject(1000);
    assert.deepEqual(on.runner.calls.splice(0), [`find ${THERE}`]);
    fromThere.waitingForProject(1000);
    assert.deepEqual(on.runner.calls.splice(0), [`find ${HERE}`]);
  });

  it('counts no task that waits where the lifetime of a task is no time of more than zero', () => {
    const { runner: sessions, store } = machine();
    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '7200000', null, undefined]) {
      const told = elsewhereOf({ sessions, store, shownAt: seenFromHere, choiceTtlMs: untyped(ttl) });
      assert.equal(told.waitingForProject(1000), 0, String(ttl));
    }
    const told = elsewhereOf({ sessions, store, shownAt: seenFromHere, choiceTtlMs: 1 });
    assert.equal(told.waitingForProject(1000), 1, 'a millisecond is a time');
  });

  it('hands a stop of the owner to a session of the other chat service, and answers what the runner answers', () => {
    const on = machine();
    const { fromHere, fromThere } = elsewheres(on);
    assert.equal(fromHere.stop('s-9'), true);
    assert.equal(fromThere.stop('s-1'), true);
    assert.equal(fromThere.stop('s-2'), true, 'in whatever phase it is: the session answers a stop itself');
    assert.deepEqual(on.runner.delivered, [
      ['s-9', STOP],
      ['s-1', STOP],
      ['s-2', STOP],
    ]);
    on.runner.takes = false;
    assert.equal(fromHere.stop('s-9'), false, 'a runner that is shutting down takes nothing');
  });

  it('hands nothing to a session of the chat service that asks, nor for an id nobody has, and answers false', () => {
    const on = machine();
    const { fromHere, fromThere } = elsewheres(on);
    assert.equal(fromHere.stop('s-1'), false);
    assert.equal(fromHere.stop('s-2'), false);
    assert.equal(fromThere.stop('s-9'), false);
    for (const id of ['s-none', '', 'ap-9', 'ch-9', undefined, null, 7, {}]) {
      assert.equal(fromHere.stop(untyped(id)), false, JSON.stringify(id));
      assert.equal(fromThere.stop(untyped(id)), false, JSON.stringify(id));
    }
    assert.deepEqual(on.runner.delivered, [], 'no input reached the runner');
  });

  it('throws what the runner and the store throw', () => {
    const on = machine();
    const { fromHere } = elsewheres(on);
    const failure = new Error('the store failed');
    on.store.failNext('listChoices', failure);
    assert.throws(() => fromHere.waitingForProject(1000), failure);
    on.runner.list = () => {
      throw failure;
    };
    assert.throws(() => fromHere.sessions(), failure);
    on.runner.get = () => {
      throw failure;
    };
    assert.throws(() => fromHere.stop('s-9'), failure);
  });

  it('shows a front, together with its view, every session of the machine exactly once, and stops for it exactly those its view does not show, through 300 generated stores', () => {
    const random = seeded(20_261_212);
    const places = [HERE, ALSO_HERE, THERE, THERE, 'G0000000001', '100000000000000209'];
    const place = (): string => places[Math.floor(random() * places.length)] ?? HERE;
    let shown = 0;
    for (let round = 0; round < 300; round += 1) {
      const store = new MemoryStore(new ManualClock());
      const runner = new RecordingRunner(store);
      const count = 1 + Math.floor(random() * 6);
      for (let index = 0; index < count; index += 1) {
        store.putSession(session(`s-${index}`, place()));
        store.putChoice(choice(`ch-${index}`, place(), { createdAt: Math.floor(random() * 3) * TTL }));
      }
      const told = elsewheres({ runner, store });
      const where = `round ${round}`;
      const now = TTL + 1;
      const waits = (record: ChoiceRecord): boolean => now - record.createdAt < TTL;
      for (const [owns, elsewhere] of [
        [here, told.fromHere],
        [there, told.fromThere],
      ] as const) {
        const own = ownSessions(runner, owns).list();
        const others = elsewhere.sessions();
        assert.deepEqual([...ids(own), ...ids(others)].sort(), ids(store.listSessions()).sort(), where);
        for (const record of others) {
          assert.equal(owns(record.thread.channel), false, where);
          assert.equal(record.service, owns === here ? 'There' : 'Here', where);
        }
        runner.delivered.length = 0;
        const stopped = store.listSessions().filter((record): boolean => elsewhere.stop(record.id));
        assert.deepEqual(ids(stopped), ids(others), where);
        assert.deepEqual(
          runner.delivered,
          others.map((record): [string, OwnerInput] => [record.id, STOP]),
          where,
        );
        // No thread of a waiting task holds a session here: every record whose time is not over waits.
        const ownWaiting = ownStore(store, owns).listChoices().filter(waits).length;
        assert.equal(
          ownWaiting + elsewhere.waitingForProject(now),
          store.listChoices().filter(waits).length,
          where,
        );
        shown += others.length;
      }
    }
    assert.ok(shown > 500, `only ${shown} sessions of another chat service were shown`);
  });
});
