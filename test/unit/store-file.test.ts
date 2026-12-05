import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { Migration } from '../../src/adapters/store-file.ts';
import {
  createStore,
  DEFAULT_DEDUPE_TTL_MS,
  migrateSnapshot,
  SCHEMA_VERSION,
  StateFileError,
} from '../../src/adapters/store-file.ts';
import type { ApprovalRecord, SessionRecord } from '../../src/core/types.ts';
import type { Clock, PendingPost, Store } from '../../src/ports.ts';

const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

type FakeClock = Clock & { advance(ms: number): void };

function fakeClock(start = T0): FakeClock {
  let now = start;
  return {
    now: () => now,
    after: () => () => {},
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

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'a-1',
    sessionId: 's-1',
    requestId: 'r-1',
    detailHash: 'hash-1',
    summary: 'run npm test',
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
    message: { kind: 'markdown', text: `answer ${id}` },
    createdAt: T0 + 20,
  };
}

function cardPost(id: string): PendingPost {
  return {
    id,
    to: { channel: 'C0000000002' },
    message: {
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

/** Every state an approval can be stored in. */
const APPROVAL_STATES: readonly ApprovalRecord['state'][] = [
  'pending',
  'approved',
  'denied',
  'superseded',
  'expired',
  'cancelled',
];

/**
 * A version 1 snapshot with every collection filled. Its sessions hold neither `activityTs` nor
 * `processGroupsAt` and none of its approvals is `cancelled`: files like it are on disk, and they
 * must keep loading. Never edit: a change that stops it from loading needs a migration.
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
      detailHash: 'hash-2',
      summary: 'edit README.md',
      state: 'denied',
      createdAt: T0 + 40,
      resolvedAt: T0 + 50,
    },
  ],
  pendingPosts: [markdownPost('p-1'), cardPost('p-2')],
  values: [{ key: 'tokens:day', value: '12345' }],
};

/** Replay the fixture through the public interface. */
function fill(store: Store): void {
  for (const claim of VERSION_1_FIXTURE.claims) assert.equal(store.claim(claim.key, claim.at), true);
  for (const record of VERSION_1_FIXTURE.sessions) store.putSession(record as SessionRecord);
  for (const record of VERSION_1_FIXTURE.approvals) store.putApproval(record as ApprovalRecord);
  for (const post of VERSION_1_FIXTURE.pendingPosts) store.putPendingPost(post);
  for (const entry of VERSION_1_FIXTURE.values) store.setValue(entry.key, entry.value);
}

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
          const clock: Clock = { now: () => now, after: () => () => {} };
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

      it('round-trips every message shape', () => {
        const { store } = open();
        store.putPendingPost(markdownPost('p-1'));
        store.putPendingPost(cardPost('p-2'));
        assert.deepEqual(store.listPendingPosts(), [markdownPost('p-1'), cardPost('p-2')]);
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

    describe('copies', () => {
      it('does not keep the object it was given', () => {
        const { store } = open();
        const givenSession = session();
        const givenApproval = approval();
        const givenPost = cardPost('p-1');
        store.putSession(givenSession);
        store.putApproval(givenApproval);
        store.putPendingPost(givenPost);

        givenSession.phase = 'failed';
        givenSession.processGroups.push(1);
        givenSession.thread.channel = 'C0000000009';
        givenApproval.state = 'approved';
        if (givenApproval.message) givenApproval.message.ts = 'changed';
        givenPost.to.channel = 'C0000000009';
        if (givenPost.message.kind === 'card') givenPost.message.card.lines.push('changed');

        assert.deepEqual(store.getSession('s-1'), session());
        assert.deepEqual(store.getApproval('a-1'), approval());
        assert.deepEqual(store.listPendingPosts(), [cardPost('p-1')]);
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
          },
        },
        {
          name: 'listSessions',
          read: (store) => store.listSessions(),
          damage: (store) => {
            const list = store.listSessions();
            assert.ok(list[0]);
            list[0].mode = 'auto';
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
          },
        },
        {
          name: 'listApprovals',
          read: (store) => store.listApprovals(),
          damage: (store) => {
            const list = store.listApprovals();
            assert.ok(list[0]);
            list[0].summary = 'changed';
            list.pop();
          },
        },
        {
          name: 'listPendingPosts',
          read: (store) => store.listPendingPosts(),
          damage: (store) => {
            const list = store.listPendingPosts();
            const first = list[0];
            assert.ok(first && first.message.kind === 'card');
            first.to.threadTs = 'changed';
            first.message.card.buttons?.pop();
            list.reverse();
          },
        },
      ];

      for (const reader of readers) {
        it(`${reader.name} hands out a copy`, () => {
          const { store } = open();
          store.putSession(session());
          store.putApproval(approval());
          store.putPendingPost(cardPost('p-1'));
          store.putPendingPost(markdownPost('p-2'));

          const before = reader.read(store);
          reader.damage(store);
          assert.deepEqual(reader.read(store), before);
          assert.notEqual(reader.read(store), before, 'every call returns a new object');
        });
      }
    });

    describe('invalid input', () => {
      const cases: { name: string; put: (store: Store) => void }[] = [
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
        {
          name: 'a pending post without a message',
          put: (store) => store.putPendingPost({ ...markdownPost('p-9'), message: undefined } as never),
        },
        ...[0, 1, -4242, 1.5].map((group) => ({
          name: `a session with the process group ${group}`,
          put: (store: Store) => store.putSession(session({ processGroups: [4242, group] })),
        })),
        ...NOT_A_READING_TIME.map(({ name, value }) => ({
          name: `a session whose process groups were read at ${name}`,
          put: (store: Store) => store.putSession(session({ processGroupsAt: value as number })),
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

      for (const { name, put } of cases) {
        it(`refuses ${name} and stays unchanged`, () => {
          const { store, clock } = open();
          store.putSession(session({ id: 'kept' }));

          assert.throws(() => put(store), /refusing to store an invalid/);

          assert.deepEqual(
            store.listSessions().map((record) => record.id),
            ['kept'],
          );
          assert.deepEqual(store.listApprovals(), []);
          assert.deepEqual(store.listPendingPosts(), []);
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

  describe('refuses to start from a file it cannot trust', () => {
    const withFixture = (change: Record<string, unknown>) =>
      JSON.stringify({ ...VERSION_1_FIXTURE, ...change });
    const cases: { name: string; content: string; message: RegExp }[] = [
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
      {
        name: 'two records with the same id',
        content: withFixture({ sessions: [session(), session()] }),
        message: /two sessions entries/,
      },
    ];

    for (const { name, content, message } of cases) {
      it(name, () => {
        writeFileSync(stateFile(), content);

        assert.throws(
          () => open(),
          (error) => {
            assert.ok(error instanceof StateFileError, 'a StateFileError');
            assert.equal(error.file, stateFile());
            assert.ok(error.message.includes(stateFile()), 'the message names the file');
            assert.match(error.message, message);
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
  });
});

// ----------------------------------------------------------------------------- migrations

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
