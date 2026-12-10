/**
 * The two buttons of the question an approval card asks before "approve, then automatic", where
 * its chat profile confirms by a second tap (`APPROVAL_QUESTION` in `approvals.ts`).
 *
 * The promise behind this file: a tap on the button that asks, and one on the button that
 * cancels, is held to the rules of a click on the choice itself. For every record, thread,
 * place and offer `checkClick` gives such a tap the answer it gives that click, problem for
 * problem; where the click counts, the tap counts, and the answer says which of the two buttons
 * it was and names no choice, so that nothing reads a tap as a decision. Nothing else about a
 * click changes: the three choices are what they were.
 *
 * What `checkClick` does with the three choices is held by `approvals.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClickCheck, ClickProblem } from '../../src/core/approvals.ts';
import { APPROVAL_CHOICES, APPROVAL_QUESTION, checkClick } from '../../src/core/approvals.ts';
import { ACTIONS, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type {
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  InboundAction,
  ThreadRef,
} from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- fixtures

const APPROVAL = 'apr-0001';
const SESSION = 'ses-0001';
const CHANNEL = 'C0000000002';
const OTHER_CHANNEL = 'C0000000009';
const THREAD_TS = '1700000000.000100';
const OTHER_THREAD_TS = '1700000000.000900';
const REPLY_TS = '1700000000.000200';
const ELSEWHERE_TS = '1700000000.000300';
const CREATED = 1_700_000_000_000;

const THREAD: ThreadRef = { channel: CHANNEL, threadTs: THREAD_TS };

const DECIDED: readonly Exclude<ApprovalState, 'pending'>[] = [
  'approved',
  'allowed',
  'denied',
  'superseded',
  'expired',
  'cancelled',
];

/** The two buttons of the question, each with whether it asks. */
const TAPS: readonly (readonly [name: string, actionId: string, asking: boolean])[] = [
  ['the button that asks', QUESTION_ACTIONS.askApproveAndAuto, true],
  ['the button that cancels', QUESTION_ACTIONS.cancelApproveAndAuto, false],
];

function record(over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: APPROVAL,
    sessionId: SESSION,
    requestId: 'req-1',
    subjectHash: 'digest-0001',
    summary: 'npm test',
    offers: ['approve', 'deny', 'approve_auto'],
    state: 'pending',
    createdAt: CREATED,
    ...over,
  };
}

function action(over: Partial<InboundAction> = {}): InboundAction {
  return {
    kind: 'action',
    teamId: 'T0000000003',
    userId: 'U0000000001',
    appId: 'A0000000005',
    on: { channel: CHANNEL, ts: REPLY_TS },
    threadTs: THREAD_TS,
    actionId: ACTIONS.approveAndAuto,
    value: APPROVAL,
    ...over,
  };
}

/** Build values the types forbid, the way a careless adapter or a damaged state file could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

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

/** What a click names an approval by, and whether it is the record's own id. */
const VALUES: readonly (readonly [name: string, value: unknown])[] = [
  ['the id of the approval', APPROVAL],
  ['the id of another approval', 'apr-0002'],
  ['the id of the session', SESSION],
  ['an empty value', ''],
  ['no value', undefined],
  ['the id in a list', [APPROVAL]],
];

/** What stands in the place of the record. */
const RECORDS: readonly (readonly [name: string, make: (offers: ApprovalChoice[]) => unknown])[] = [
  ['no record', () => undefined],
  ['null in place of a record', () => null],
  ['a pending approval', (offers) => record({ offers })],
  ...DECIDED.map((state): readonly [string, (offers: ApprovalChoice[]) => unknown] => [
    `an approval that was ${state}`,
    (offers) => record({ offers, state, resolvedAt: CREATED + 5 }),
  ]),
  ['a record that is text', () => 'pending'],
  ['a record that cannot be read', () => unreadable()],
  ['a record in a state that does not exist', (offers) => ({ ...record({ offers }), state: 'open' })],
  ['a record whose offers are no list', () => ({ ...record(), offers: 'approve_auto' })],
  ['a record without offers', () => ({ ...record(), offers: undefined })],
];

const THREADS: readonly (readonly [name: string, thread: ThreadRef | undefined])[] = [
  ['the thread of the session', THREAD],
  ['a thread in another channel', { channel: OTHER_CHANNEL, threadTs: THREAD_TS }],
  ['another thread of the channel', { channel: CHANNEL, threadTs: OTHER_THREAD_TS }],
  ['no thread, because the session is not known', undefined],
];

/** Where the tapped message is, as the event says it. */
const PLACES: readonly (readonly [name: string, place: Partial<InboundAction>])[] = [
  ['a reply in the thread', { on: { channel: CHANNEL, ts: REPLY_TS }, threadTs: THREAD_TS }],
  ['the first message of the thread', { on: { channel: CHANNEL, ts: THREAD_TS }, threadTs: undefined }],
  ['a top-level message elsewhere', { on: { channel: CHANNEL, ts: ELSEWHERE_TS }, threadTs: undefined }],
  ['the thread, without a word on which message', { on: untyped({ channel: CHANNEL }), threadTs: THREAD_TS }],
  ['a thread whose timestamp is empty', { on: { channel: CHANNEL, ts: REPLY_TS }, threadTs: '' }],
];

/** The choices a record offers: all three, all but the third, the third alone, none. */
const OFFERS: readonly ApprovalChoice[][] = [
  ['approve', 'deny', 'approve_auto'],
  ['approve', 'deny'],
  ['approve_auto'],
  [],
];

/** Every combination of the tables above, each with a label. */
function* combinations(): Generator<{
  label: string;
  stored: ApprovalRecord | undefined;
  where: Partial<InboundAction>;
  thread: ThreadRef | undefined;
}> {
  for (const [recordName, make] of RECORDS) {
    for (const offers of OFFERS) {
      for (const [threadName, thread] of THREADS) {
        for (const [placeName, place] of PLACES) {
          for (const [valueName, value] of VALUES) {
            yield {
              label: `${recordName} / offers ${offers.join(', ') || 'nothing'} / ${threadName} / ${placeName} / ${valueName}`,
              stored: untyped<ApprovalRecord | undefined>(make([...offers])),
              where: { ...place, value: untyped<string>(value) },
              thread,
            };
          }
        }
      }
    }
  }
}

// ----------------------------------------------------------------------------- the tests

describe('the buttons of the question in front of "approve, then automatic"', () => {
  it('are two: the one that asks and the one that cancels, and neither is the button of a choice', () => {
    assert.deepEqual(
      [...APPROVAL_QUESTION],
      [
        ['approval.ask_auto', true],
        ['approval.cancel_auto', false],
      ],
    );
    assert.deepEqual(
      [...APPROVAL_QUESTION.keys()],
      [QUESTION_ACTIONS.askApproveAndAuto, QUESTION_ACTIONS.cancelApproveAndAuto],
    );
    for (const actionId of APPROVAL_QUESTION.keys()) assert.equal(APPROVAL_CHOICES.has(actionId), false);
    // The three choices are what they were.
    assert.deepEqual(
      [...APPROVAL_CHOICES],
      [
        [ACTIONS.approve, 'approve'],
        [ACTIONS.deny, 'deny'],
        [ACTIONS.approveAndAuto, 'approve_auto'],
      ],
    );
    for (const name of ['constructor', '__proto__', 'toString', '', 'ask', 'approve_auto']) {
      assert.equal(APPROVAL_QUESTION.get(name), undefined, name);
    }
  });

  for (const [name, actionId, asking] of TAPS) {
    it(`a tap on ${name} counts where a click on the choice itself counts and fails as that click fails, for every record, thread, place, value and offer; where it counts it says which button it was and names no choice`, () => {
      const seen = new Map<string, number>();
      let combined = 0;
      for (const { label, stored, where, thread } of combinations()) {
        combined += 1;
        const click = checkClick(stored, action(where), thread);
        const tap = checkClick(stored, action({ ...where, actionId }), thread);
        // Where the click counts, the tap counts: it says which button it was and names no choice.
        const expected: ClickCheck = click.ok ? { ok: true, asking } : click;
        assert.deepEqual(tap, expected, label);
        assert.equal('choice' in tap, false, `${label}: a tap names no choice`);
        if (click.ok) assert.deepEqual(click, { ok: true, choice: 'approve_auto' }, label);
        assert.equal(
          'asking' in click,
          false,
          `${label}: a click on the choice carries no word about a question`,
        );
        const key = tap.ok ? 'ok' : tap.problem;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      assert.equal(combined, RECORDS.length * OFFERS.length * THREADS.length * PLACES.length * VALUES.length);
      // A pending record that offers the choice, its own id, the thread of the session, and the
      // two places inside it: with all three choices on offer, and with the third alone.
      assert.equal(seen.get('ok'), 2 * 2);
      const problems: Record<Exclude<ClickProblem, 'not_an_approval_action'>, true> = {
        unknown: true,
        not_pending: true,
        wrong_thread: true,
        not_offered: true,
      };
      assert.deepEqual([...seen.keys()].sort(), ['ok', ...Object.keys(problems)].sort());
    });
  }

  it('count for the choice "approve, then automatic" and for no other: an approval that offers to approve and to deny has no question to tap', () => {
    for (const [name, actionId, asking] of TAPS) {
      assert.deepEqual(checkClick(record(), action({ actionId }), THREAD), { ok: true, asking }, name);
      assert.deepEqual(
        checkClick(record({ offers: ['approve', 'deny'] }), action({ actionId }), THREAD),
        { ok: false, problem: 'not_offered' },
        name,
      );
    }
  });

  it('report the first problem in the order of a click: no record, decided, another thread, not offered', () => {
    const elsewhere = { channel: OTHER_CHANNEL, ts: ELSEWHERE_TS };
    for (const [name, actionId] of TAPS) {
      const decided = record({ id: 'apr-0002', state: 'denied', offers: [] });
      assert.deepEqual(
        checkClick(decided, action({ actionId, on: elsewhere }), undefined),
        { ok: false, problem: 'unknown' },
        name,
      );
      assert.deepEqual(
        checkClick({ ...decided, id: APPROVAL }, action({ actionId, on: elsewhere }), undefined),
        { ok: false, problem: 'not_pending', state: 'denied' },
        name,
      );
      assert.deepEqual(
        checkClick(record({ offers: [] }), action({ actionId, on: elsewhere }), undefined),
        { ok: false, problem: 'wrong_thread' },
        name,
      );
      assert.deepEqual(
        checkClick(record({ offers: [] }), action({ actionId }), THREAD),
        { ok: false, problem: 'not_offered' },
        name,
      );
    }
  });

  it('are named by their ids exactly: what only looks like one is no approval button', () => {
    const others: readonly unknown[] = [
      'approval.ask',
      'approval.ask_auto ',
      ' approval.ask_auto',
      'APPROVAL.ASK_AUTO',
      'approval.cancel',
      'approval.cancel_auto.0',
      'session.ask_auto',
      'session.cancel_auto',
      ['approval.ask_auto'],
      new String('approval.ask_auto'),
      undefined,
      null,
      7,
    ];
    for (const actionId of others) {
      assert.deepEqual(
        checkClick(record(), action({ actionId: untyped<string>(actionId) }), THREAD),
        { ok: false, problem: 'not_an_approval_action' },
        String(actionId),
      );
    }
  });

  it('never throw: a tap that cannot be read is no approval button, and a record that cannot be read is none', () => {
    for (const [, actionId] of TAPS) {
      assert.deepEqual(checkClick(untyped(unreadable()), action({ actionId }), THREAD), {
        ok: false,
        problem: 'unknown',
      });
      assert.deepEqual(checkClick(record(), action({ actionId }), untyped(unreadable())), {
        ok: false,
        problem: 'wrong_thread',
      });
    }
    assert.deepEqual(checkClick(record(), untyped(unreadable()), THREAD), {
      ok: false,
      problem: 'not_an_approval_action',
    });
  });
});
