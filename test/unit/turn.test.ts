import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { ActivityStep } from '../../src/core/render.ts';
import { ACTIVITY_STEPS_SHOWN } from '../../src/core/render.ts';
import type { TurnState } from '../../src/core/turn.ts';
import {
  ANSWER_KEPT,
  addAway,
  addHanded,
  applyStep,
  applyText,
  applyUsage,
  beginWait,
  elapsedMs,
  endWait,
  finishTurn,
  markTold,
  NOTE_LIMIT,
  OPEN_STEPS_KEPT,
  startTurn,
  wasTold,
  workedMs,
} from '../../src/core/turn.ts';
import type { TurnOutcome } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- fixtures and helpers

/** When the turns of these tests begin. */
const T0 = 1_700_000_000_000;

const MAX = Number.MAX_SAFE_INTEGER;

/** Characters that cannot be told apart in source, by name. */
const NUL = String.fromCharCode(0x00);
const ESCAPE = String.fromCharCode(0x1b);
const NEXT_LINE = String.fromCharCode(0x85);
const NO_BREAK_SPACE = String.fromCharCode(0xa0);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202e);
const HANGUL_FILLER = String.fromCharCode(0x3164);
const CHOSEONG_FILLER = String.fromCharCode(0x115f);
const JUNGSEONG_FILLER = String.fromCharCode(0x1160);
const HALFWIDTH_FILLER = String.fromCharCode(0xffa0);
const SOFT_HYPHEN = String.fromCharCode(0xad);
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const REPLACEMENT = String.fromCharCode(0xfffd);
/** A format character that takes two code units: one of the tags. */
const TAG_LETTER = String.fromCodePoint(0xe0041);
/** One character that takes two code units, and its halves. */
const GRIN = String.fromCodePoint(0x1f600);
const HIGH_HALF = GRIN.charAt(0);
const LOW_HALF = GRIN.charAt(1);
/** The lowest and the highest character that take two code units: their halves are the ends of both ranges of halves. */
const LOWEST_PAIR = String.fromCodePoint(0x10000);
const HIGHEST_PAIR = String.fromCodePoint(0x10ffff);
const ELLIPSIS = '…';

/** What stands between the blocks of an answer. */
const GAP = '\n\n';

/** Build values the types forbid, the way a careless driver could hand them over. */
function untyped<T>(value: unknown): T {
  return value as T;
}

/** `value` with everything it holds frozen: a function that tried to change it would throw. */
function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

type Emitted =
  | { say: string }
  | { start: string; label: string }
  | { end: string; label: string; ok?: boolean };

const say = (text: string): Emitted => ({ say: text });
const start = (id: string, label: string = `Tool ${id}`): Emitted => ({ start: id, label });
const end = (id: string, ok?: boolean, label: string = `Tool ${id}`): Emitted =>
  ok === undefined ? { end: id, label } : { end: id, label, ok };

function apply(turn: TurnState, event: Emitted): TurnState {
  if ('say' in event) return applyText(turn, event.say);
  if ('start' in event) return applyStep(turn, { id: event.start, phase: 'start', label: event.label });
  const ok = event.ok === undefined ? {} : { ok: event.ok };
  return applyStep(turn, { id: event.end, phase: 'end', label: event.label, ...ok });
}

/** The turn after `events`. Every state on the way is frozen, so no step may change the one before. */
function play(events: readonly Emitted[], from: TurnState = startTurn(T0)): TurnState {
  return events.reduce((turn, event) => frozen(apply(turn, event)), frozen(from));
}

/** The listed steps as pairs, for tables. */
function shown(turn: TurnState): [string, ActivityStep['status']][] {
  return turn.steps.map((step) => [step.label, step.status]);
}

function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

// ----------------------------------------------------------------------------- startTurn

describe('startTurn', () => {
  it('begins at the given time with nothing done, said, waited for, handed over or used', () => {
    assert.deepEqual(startTurn(T0), {
      startedAt: T0,
      uncountedMs: 0,
      open: [],
      steps: [],
      totals: { steps: 0, failed: 0 },
      answer: [],
      dropped: 0,
      told: [],
      handed: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
  });

  it('gives every turn lists of its own', () => {
    const one = startTurn(T0);
    const other = startTurn(T0);
    assert.notEqual(one.open, other.open);
    assert.notEqual(one.steps, other.steps);
    assert.notEqual(one.answer, other.answer);
    assert.notEqual(one.told, other.told);
    assert.notEqual(one.totals, other.totals);
  });
});

// ----------------------------------------------------------------------------- applyText

describe('applyText', () => {
  it('collects every block as it was written, in order', () => {
    const turn = play([say('  First block.\n'), say('Second\tblock'), say(`${GRIN} third`)]);
    assert.deepEqual(turn.answer, ['  First block.\n', 'Second\tblock', `${GRIN} third`]);
    assert.equal(turn.dropped, 0);
    assert.equal(turn.narration, undefined);
    assert.equal(turn.note, undefined);
  });

  const blank = [
    ['the empty string', ''],
    ['a space', ' '],
    ['line breaks', '\n\r\n'],
    ['tabs and spaces', ' \t \t'],
    ['a no-break space', NO_BREAK_SPACE],
    ['line and paragraph separators', LINE_SEPARATOR + PARAGRAPH_SEPARATOR],
    ['a byte order mark', BYTE_ORDER_MARK],
  ] as const;
  for (const [name, text] of blank) {
    it(`changes nothing for blank text and returns the turn it was given: ${name}`, () => {
      const turn = play([say('kept'), start('a'), say('answer')]);
      assert.equal(applyText(turn, text), turn);
    });
  }

  for (const value of [undefined, null, 5, true, {}, ['text'], 5n]) {
    it(`changes nothing for text that is not a string: ${typeof value} ${String(value)}`, () => {
      const turn = play([say('answer')]);
      assert.equal(applyText(turn, untyped(value)), turn);
    });
  }

  it('keeps text that holds something other than whitespace, even when it shows nothing', () => {
    assert.deepEqual(play([say(ZERO_WIDTH_SPACE)]).answer, [ZERO_WIDTH_SPACE]);
    assert.deepEqual(play([say(NUL)]).answer, [NUL]);
  });

  it('keeps a block of exactly ANSWER_KEPT characters whole', () => {
    const turn = play([say('a'.repeat(ANSWER_KEPT))]);
    assert.equal(turn.answer[0]?.length, ANSWER_KEPT);
    assert.equal(turn.dropped, 0);
  });

  it('keeps the end of a longer block and counts what went from its start', () => {
    const turn = play([say(`0123456789${'b'.repeat(ANSWER_KEPT)}`)]);
    assert.deepEqual(turn.answer, ['b'.repeat(ANSWER_KEPT)]);
    assert.equal(turn.dropped, 10);
  });

  it('counts the blank line between two blocks toward the bound', () => {
    const half = ANSWER_KEPT / 2;
    const turn = play([say(`xy${'a'.repeat(half - 2)}`), say('b'.repeat(half))]);
    assert.deepEqual(turn.answer, ['a'.repeat(half - 2), 'b'.repeat(half)]);
    assert.equal(turn.answer.join(GAP).length, ANSWER_KEPT);
    assert.equal(turn.dropped, 2);
  });

  it('drops the oldest blocks whole, each with the blank line after it', () => {
    const turn = play([say('A'.repeat(100)), say('B'.repeat(100)), say('C'.repeat(ANSWER_KEPT))]);
    assert.deepEqual(turn.answer, ['C'.repeat(ANSWER_KEPT)]);
    assert.equal(turn.dropped, 204);
  });

  it('takes the whole blank line when a cut would end inside it', () => {
    const turn = play([say('A'.repeat(100)), say('C'.repeat(ANSWER_KEPT - 1))]);
    assert.deepEqual(turn.answer, ['C'.repeat(ANSWER_KEPT - 1)]);
    assert.equal(turn.dropped, 102);
  });

  it('adds what goes later to what went before', () => {
    const first = play([say('a'.repeat(ANSWER_KEPT + 5))]);
    assert.equal(first.dropped, 5);
    const second = play([say('b'.repeat(10))], first);
    assert.deepEqual(second.answer, ['a'.repeat(ANSWER_KEPT - 12), 'b'.repeat(10)]);
    assert.equal(second.dropped, 17);
  });

  it('never cuts a surrogate pair in half: one character more goes instead', () => {
    const turn = play([say(`${GRIN.repeat(ANSWER_KEPT / 2)}x`)]);
    const kept = turn.answer[0] ?? '';
    assert.equal(kept, `${GRIN.repeat(ANSWER_KEPT / 2 - 1)}x`);
    assert.equal(kept.length, ANSWER_KEPT - 1);
    assert.equal(kept.isWellFormed(), true);
    assert.equal(turn.dropped, 2);
  });

  it('drops a block whole when the pair at its end would be cut', () => {
    const turn = play([say(`ab${GRIN}`), say('c'.repeat(ANSWER_KEPT - 3))]);
    assert.deepEqual(turn.answer, ['c'.repeat(ANSWER_KEPT - 3)]);
    assert.equal(turn.dropped, 6);
  });

  it('leaves half a pair that was written alone where it is', () => {
    const turn = play([say(`a${LOW_HALF}${'x'.repeat(ANSWER_KEPT - 1)}`)]);
    assert.equal(turn.answer[0], `${LOW_HALF}${'x'.repeat(ANSWER_KEPT - 1)}`);
    assert.equal(turn.dropped, 1);
  });

  for (const [name, pair] of [
    ['the lowest', LOWEST_PAIR],
    ['the highest', HIGHEST_PAIR],
  ] as const) {
    it(`never cuts ${name} character that takes two code units in half`, () => {
      const turn = play([say(`${pair.repeat(ANSWER_KEPT / 2)}x`)]);
      assert.equal(turn.answer[0], `${pair.repeat(ANSWER_KEPT / 2 - 1)}x`);
      assert.equal(turn.dropped, 2);
    });
  }

  it('drops no character more behind a first half that no second half follows', () => {
    const turn = play([say(`${HIGH_HALF}${'x'.repeat(ANSWER_KEPT)}`)]);
    assert.equal(turn.answer[0], 'x'.repeat(ANSWER_KEPT));
    assert.equal(turn.dropped, 1);
  });

  it('drops no character more between two halves that stand in the wrong order', () => {
    const turn = play([say(`${LOW_HALF}${HIGH_HALF}${'x'.repeat(ANSWER_KEPT - 1)}`)]);
    assert.equal(turn.answer[0], `${HIGH_HALF}${'x'.repeat(ANSWER_KEPT - 1)}`);
    assert.equal(turn.dropped, 1);
  });

  it('counts what was dropped for the text since the last tool call only', () => {
    const narrating = play([say(`12345${'n'.repeat(ANSWER_KEPT)}`), start('a')]);
    assert.equal(narrating.narration, 'n'.repeat(ANSWER_KEPT));
    assert.equal(narrating.dropped, 5, 'the count stays with the narration while no text follows');
    assert.equal(finishTurn(narrating, 'completed', T0).dropped, 5);

    const busy = play([start('b'), end('a', false), end('unknown', true), start('a'), say(' ')], narrating);
    assert.equal(busy.dropped, 5, 'also while calls start and end');
    assert.equal(finishTurn(busy, 'completed', T0).answer, 'n'.repeat(ANSWER_KEPT));
    assert.equal(finishTurn(busy, 'completed', T0).dropped, 5);

    const answering = play([say('short answer')], narrating);
    assert.equal(answering.dropped, 0);
    assert.equal(finishTurn(answering, 'completed', T0).answer, 'short answer');
    assert.equal(finishTurn(answering, 'completed', T0).dropped, 0);
  });
});

// ----------------------------------------------------------------------------- applyStep: the steps

type StepCase = {
  name: string;
  events: Emitted[];
  steps: [string, ActivityStep['status']][];
  totals: { steps: number; failed: number };
  open: string[];
};

/** Calls that start and end at once, one after the other. */
function quick(...ids: string[]): Emitted[] {
  return ids.flatMap((id) => [start(id), end(id, true)]);
}

const stepCases: StepCase[] = [
  {
    name: 'a call that starts is listed as running, counted and open',
    events: [start('a')],
    steps: [['Tool a', 'running']],
    totals: { steps: 1, failed: 0 },
    open: ['a'],
  },
  {
    name: 'a call that ends well is listed as done and is no longer open',
    events: [start('a'), end('a', true)],
    steps: [['Tool a', 'ok']],
    totals: { steps: 1, failed: 0 },
    open: [],
  },
  {
    name: 'a call that ends without saying how is listed as done',
    events: [start('a'), end('a')],
    steps: [['Tool a', 'ok']],
    totals: { steps: 1, failed: 0 },
    open: [],
  },
  {
    name: 'a call that fails is listed as failed and counted as a failure',
    events: [start('a'), end('a', false)],
    steps: [['Tool a', 'failed']],
    totals: { steps: 1, failed: 1 },
    open: [],
  },
  {
    name: 'an end without a known start is listed under its own label and counted as a step',
    events: [end('x', true, 'Never started')],
    steps: [['Never started', 'ok']],
    totals: { steps: 1, failed: 0 },
    open: [],
  },
  {
    name: 'a failed end without a known start counts as a step and as a failure',
    events: [start('a'), end('x', false, 'Never started')],
    steps: [
      ['Tool a', 'running'],
      ['Never started', 'failed'],
    ],
    totals: { steps: 2, failed: 1 },
    open: ['a'],
  },
  {
    name: 'a second end of the same call is an end without a known start',
    events: [start('a'), end('a', true), end('a', true)],
    steps: [
      ['Tool a', 'ok'],
      ['Tool a', 'ok'],
    ],
    totals: { steps: 2, failed: 0 },
    open: [],
  },
  {
    name: 'a start whose id is already open is not listed or counted again and keeps its first label',
    events: [start('a', 'First label'), start('a', 'Second label')],
    steps: [['First label', 'running']],
    totals: { steps: 1, failed: 0 },
    open: ['a'],
  },
  {
    name: 'a call that was announced twice ends once',
    events: [start('a'), start('a'), end('a', true)],
    steps: [['Tool a', 'ok']],
    totals: { steps: 1, failed: 0 },
    open: [],
  },
  {
    name: 'an id that starts again after it ended is a new step',
    events: [start('a'), end('a', true), start('a')],
    steps: [
      ['Tool a', 'ok'],
      ['Tool a', 'running'],
    ],
    totals: { steps: 2, failed: 0 },
    open: ['a'],
  },
  {
    name: 'calls end in any order and each end marks its own entry',
    events: [start('a'), start('b'), start('c'), end('b', false), end('a', true)],
    steps: [
      ['Tool a', 'ok'],
      ['Tool b', 'failed'],
      ['Tool c', 'running'],
    ],
    totals: { steps: 3, failed: 1 },
    open: ['c'],
  },
  {
    name: 'of two running calls with one label, the end of the later one marks the later entry',
    events: [start('a', 'Same'), start('b', 'Same'), end('b', false)],
    steps: [
      ['Same', 'running'],
      ['Same', 'failed'],
    ],
    totals: { steps: 2, failed: 1 },
    open: ['a'],
  },
  {
    name: 'of two running calls with one label, the end of the earlier one marks the earlier entry',
    events: [start('a', 'Same'), start('b', 'Same'), end('a', false)],
    steps: [
      ['Same', 'failed'],
      ['Same', 'running'],
    ],
    totals: { steps: 2, failed: 1 },
    open: ['b'],
  },
  {
    name: 'an end is listed under the label its call started with',
    events: [start('a', 'Started as'), end('a', true, 'Ended as')],
    steps: [['Started as', 'ok']],
    totals: { steps: 1, failed: 0 },
    open: [],
  },
  {
    name: 'only the newest steps are listed, and every step is counted',
    events: quick('a', 'b', 'c', 'd', 'e', 'f', 'g'),
    steps: [
      ['Tool c', 'ok'],
      ['Tool d', 'ok'],
      ['Tool e', 'ok'],
      ['Tool f', 'ok'],
      ['Tool g', 'ok'],
    ],
    totals: { steps: 7, failed: 0 },
    open: [],
  },
  {
    name: 'a running call stays open and counted after the list has moved past it',
    events: [start('slow'), ...quick('b', 'c', 'd', 'e', 'f')],
    steps: [
      ['Tool b', 'ok'],
      ['Tool c', 'ok'],
      ['Tool d', 'ok'],
      ['Tool e', 'ok'],
      ['Tool f', 'ok'],
    ],
    totals: { steps: 6, failed: 0 },
    open: ['slow'],
  },
  {
    name: 'a call that ends after the list moved past it is listed again at the end, and counted once',
    events: [start('slow'), ...quick('b', 'c', 'd', 'e', 'f'), end('slow', false)],
    steps: [
      ['Tool c', 'ok'],
      ['Tool d', 'ok'],
      ['Tool e', 'ok'],
      ['Tool f', 'ok'],
      ['Tool slow', 'failed'],
    ],
    totals: { steps: 6, failed: 1 },
    open: [],
  },
  {
    name: 'ends still find their entries after other steps were listed again',
    events: [
      start('a'),
      start('b'),
      ...quick('c', 'd', 'e', 'f', 'g'),
      end('a', false),
      start('h'),
      end('b', true),
      end('h', true),
    ],
    steps: [
      ['Tool f', 'ok'],
      ['Tool g', 'ok'],
      ['Tool a', 'failed'],
      ['Tool h', 'ok'],
      ['Tool b', 'ok'],
    ],
    totals: { steps: 8, failed: 1 },
    open: [],
  },
  {
    name: 'more calls than the list holds can run at once, and the newest ones are listed',
    events: [start('a'), start('b'), start('c'), start('d'), start('e'), start('f'), start('g'), end('g')],
    steps: [
      ['Tool c', 'running'],
      ['Tool d', 'running'],
      ['Tool e', 'running'],
      ['Tool f', 'running'],
      ['Tool g', 'ok'],
    ],
    totals: { steps: 7, failed: 0 },
    open: ['a', 'b', 'c', 'd', 'e', 'f'],
  },
];

describe('applyStep: the steps', () => {
  for (const { name, events, steps, totals, open } of stepCases) {
    it(name, () => {
      const turn = play(events);
      assert.deepEqual(shown(turn), steps);
      assert.deepEqual(turn.totals, totals);
      assert.deepEqual(
        turn.open.map((call) => call.id),
        open,
      );
      assert.equal(finishTurn(turn, 'completed', T0).finished.stepCount, totals.steps);
    });
  }

  it('remembers the label a call started with while it is open', () => {
    const turn = play([start('a', 'Bash: npm test'), start('b', 'Read: a.ts')]);
    assert.deepEqual(turn.open, [
      { id: 'a', label: 'Bash: npm test' },
      { id: 'b', label: 'Read: a.ts' },
    ]);
  });

  it('takes only an ok that is exactly false for a failure', () => {
    for (const ok of [undefined, null, 0, '', 'false', Number.NaN]) {
      const turn = applyStep(play([start('a')]), untyped({ id: 'a', phase: 'end', label: 'Tool a', ok }));
      assert.deepEqual(shown(turn), [['Tool a', 'ok']], String(ok));
      assert.equal(turn.totals.failed, 0, String(ok));
    }
  });

  it('forgets the oldest call when more than OPEN_STEPS_KEPT are open, and still counts it', () => {
    const ids = Array.from({ length: OPEN_STEPS_KEPT + 1 }, (_, index) => `call-${index}`);
    const turn = play(ids.map((id) => start(id)));
    assert.equal(turn.open.length, OPEN_STEPS_KEPT);
    assert.deepEqual(
      turn.open.map((call) => call.id),
      ids.slice(1),
    );
    assert.equal(turn.totals.steps, OPEN_STEPS_KEPT + 1);
    assert.equal(turn.steps.length, ACTIVITY_STEPS_SHOWN);

    const forgotten = play([end('call-0', true)], turn);
    assert.equal(forgotten.totals.steps, OPEN_STEPS_KEPT + 2, 'its end is an end without a known start');
    assert.equal(forgotten.open.length, OPEN_STEPS_KEPT);

    const remembered = play([end('call-1', true)], turn);
    assert.equal(remembered.totals.steps, OPEN_STEPS_KEPT + 1);
    assert.equal(remembered.open.length, OPEN_STEPS_KEPT - 1);
  });

  it('remembers at least as many open calls as it lists, so a forgotten call is never listed as running', () => {
    assert.ok(OPEN_STEPS_KEPT >= ACTIVITY_STEPS_SHOWN);
  });

  for (const phase of ['update', '', 'START', undefined, null, 1]) {
    it(`changes nothing for a phase that is neither start nor end: ${String(phase)}`, () => {
      const turn = play([say('text'), start('a')]);
      assert.equal(applyStep(turn, untyped({ id: 'a', phase, label: 'Tool a', ok: false })), turn);
    });
  }

  for (const step of [undefined, null, 'start', 7, []]) {
    it(`changes nothing for a step that is no step at all: ${String(step)}`, () => {
      const turn = play([say('text'), start('a')]);
      assert.equal(applyStep(turn, untyped(step)), turn);
    });
  }

  it('takes an id or a label that is not a string for an empty one', () => {
    const turn = applyStep(frozen(startTurn(T0)), untyped({ id: 5, phase: 'start', label: null }));
    assert.deepEqual(turn.open, [{ id: '', label: '' }]);
    assert.deepEqual(turn.steps, [{ label: '', status: 'running' }]);

    const again = applyStep(frozen(turn), untyped({ phase: 'start' }));
    assert.equal(again, turn, 'two ids that are not strings are the same call');

    const ended = applyStep(frozen(turn), untyped({ id: {}, phase: 'end', label: 9, ok: false }));
    assert.deepEqual(ended.open, []);
    assert.deepEqual(ended.steps, [{ label: '', status: 'failed' }]);
  });

  it('returns the turn it was given when a repeated start finds no text', () => {
    const turn = play([say('note'), start('a')]);
    assert.equal(applyStep(turn, { id: 'a', phase: 'start', label: 'Tool a' }), turn);
  });
});

// ----------------------------------------------------------------------------- applyStep: the text

type TextCase = {
  name: string;
  events: Emitted[];
  narration?: string;
  note?: string;
  /** The blocks collected as the answer. */
  answer: string[];
  /** What the turn answers with when it ends here. */
  says?: string;
};

const NARRATION = 'I will check the tests.\nThen I fix what fails.';
const LATER = 'Now the linter.\n\nIt has two findings.';

const textCases: TextCase[] = [
  {
    name: 'a turn that wrote nothing has no answer',
    events: [],
    answer: [],
  },
  {
    name: 'a turn that wrote only blank text has no answer',
    events: [say(' '), say('\n\n'), say('\t')],
    answer: [],
  },
  {
    name: 'a turn without a tool call answers with all its text, the blocks joined by a blank line',
    events: [say('First.'), say('Second.')],
    answer: ['First.', 'Second.'],
    says: 'First.\n\nSecond.',
  },
  {
    name: 'blank text between two blocks is not part of the answer',
    events: [say('First.'), say('  \n'), say('Second.')],
    answer: ['First.', 'Second.'],
    says: 'First.\n\nSecond.',
  },
  {
    name: 'text in front of a tool call becomes the narration, and its first line the note',
    events: [say(NARRATION), start('a')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: [],
    says: NARRATION,
  },
  {
    name: 'several blocks in front of a tool call are one narration',
    events: [say('One.'), say('Two.'), start('a')],
    narration: 'One.\n\nTwo.',
    note: 'One.',
    answer: [],
    says: 'One.\n\nTwo.',
  },
  {
    name: 'text after the last tool call is the answer, and the narration is not part of it',
    events: [say(NARRATION), start('a'), end('a', true), say('All tests pass.')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: ['All tests pass.'],
    says: 'All tests pass.',
  },
  {
    name: 'text written while a call runs belongs to the answer',
    events: [say(NARRATION), start('a'), say('Still running.'), end('a', true), say('Done.')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: ['Still running.', 'Done.'],
    says: 'Still running.\n\nDone.',
  },
  {
    name: 'a turn that ends with a tool call answers with its last narration, whole',
    events: [say(NARRATION), start('a'), end('a', true), say(LATER), start('b'), end('b', false)],
    narration: LATER,
    note: 'Now the linter.',
    answer: [],
    says: LATER,
  },
  {
    name: 'a turn that ends while a call is still running answers with its last narration',
    events: [say(NARRATION), start('a')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: [],
    says: NARRATION,
  },
  {
    name: 'calls that start one after another keep the narration in front of them',
    events: [say(NARRATION), start('a'), start('b'), start('c'), end('b', true)],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: [],
    says: NARRATION,
  },
  {
    name: 'a call that starts with no text in front of it leaves no narration',
    events: [start('a'), end('a', true)],
    answer: [],
  },
  {
    name: 'an id that starts twice keeps the narration when no text came between',
    events: [say(NARRATION), start('a'), start('a')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: [],
    says: NARRATION,
  },
  {
    name: 'text in front of a repeated start becomes narration like text in front of any start',
    events: [say(NARRATION), start('a'), say(LATER), start('a')],
    narration: LATER,
    note: 'Now the linter.',
    answer: [],
    says: LATER,
  },
  {
    name: 'an end without a known start leaves the text alone',
    events: [say('The answer.'), end('x', true)],
    answer: ['The answer.'],
    says: 'The answer.',
  },
  {
    name: 'an end between two blocks does not part them',
    events: [say(NARRATION), start('a'), say('First.'), end('a', false), end('x', true), say('Second.')],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: ['First.', 'Second.'],
    says: 'First.\n\nSecond.',
  },
  {
    name: 'the start of a call the turn has to forget still turns the text into narration',
    events: [
      ...Array.from({ length: OPEN_STEPS_KEPT }, (_, index) => start(`call-${index}`)),
      say(NARRATION),
      start('one too many'),
    ],
    narration: NARRATION,
    note: 'I will check the tests.',
    answer: [],
    says: NARRATION,
  },
];

describe('applyStep: the text', () => {
  for (const { name, events, narration, note, answer, says } of textCases) {
    it(name, () => {
      const turn = play(events);
      assert.equal(turn.narration, narration);
      assert.equal(turn.note, note);
      assert.deepEqual(turn.answer, answer);
      const result = finishTurn(turn, 'completed', T0);
      assert.equal(result.answer, says);
      assert.equal(Object.hasOwn(result, 'answer'), says !== undefined);
      assert.equal(result.dropped, 0);
    });
  }
});

// ----------------------------------------------------------------------------- the note

type NoteCase = { name: string; narration: string; note: string | undefined };

const noteCases: NoteCase[] = [
  { name: 'a single line is the note', narration: 'Reading the config.', note: 'Reading the config.' },
  {
    name: 'blank lines in front are passed over and the line is trimmed',
    narration: '\n \n\t  Reading the config.  \nThen the tests.',
    note: 'Reading the config.',
  },
  ...(
    [
      ['a line feed', '\n'],
      ['a carriage return', '\r'],
      ['a carriage return and a line feed', '\r\n'],
      ['a vertical tab', '\v'],
      ['a form feed', '\f'],
      ['a next-line character', NEXT_LINE],
      ['a line separator', LINE_SEPARATOR],
      ['a paragraph separator', PARAGRAPH_SEPARATOR],
    ] as const
  ).map(([name, lineBreak]) => ({
    name: `the line ends at ${name}`,
    narration: `First line${lineBreak}Second line`,
    note: 'First line',
  })),
  {
    name: 'tabs, no-break spaces and runs of spaces become single spaces',
    narration: `a\tb   c${NO_BREAK_SPACE}${NO_BREAK_SPACE}d \t e`,
    note: 'a b c d e',
  },
  {
    name: 'control characters and invisible characters are removed',
    narration: `a${NUL}b${ESCAPE}[31mc${ZERO_WIDTH_SPACE}d${RIGHT_TO_LEFT_OVERRIDE}e${HANGUL_FILLER}f`,
    note: 'ab[31mcdef',
  },
  ...(
    [
      ['a control character', NUL],
      ['a zero-width space', ZERO_WIDTH_SPACE],
      ['a bidirectional override', RIGHT_TO_LEFT_OVERRIDE],
      ['a soft hyphen', SOFT_HYPHEN],
      ['a tag character of two code units', TAG_LETTER],
      ['a Hangul filler', HANGUL_FILLER],
      ['a Hangul choseong filler', CHOSEONG_FILLER],
      ['a Hangul jungseong filler', JUNGSEONG_FILLER],
      ['a halfwidth Hangul filler', HALFWIDTH_FILLER],
    ] as const
  ).flatMap(([name, invisible]) => [
    { name: `${name} is removed from the line`, narration: `a${invisible}b`, note: 'ab' },
    {
      name: `a narration that holds nothing but ${name} has no note`,
      narration: `${invisible}\n ${invisible}${invisible}`,
      note: undefined,
    },
  ]),
  {
    name: 'an invisible character between two spaces leaves one space',
    narration: `a ${ZERO_WIDTH_SPACE} b`,
    note: 'a b',
  },
  {
    name: 'a line that shows nothing is passed over',
    narration: `${ZERO_WIDTH_SPACE}${RIGHT_TO_LEFT_OVERRIDE}\n${HANGUL_FILLER} ${NUL}\nThe visible line.\nMore.`,
    note: 'The visible line.',
  },
  {
    name: 'invisible characters in front of the first word do not make the line longer',
    narration: `${ZERO_WIDTH_SPACE.repeat(500)}Word`,
    note: 'Word',
  },
  {
    name: 'half a surrogate pair becomes the replacement character',
    narration: `${HIGH_HALF}half and ${LOW_HALF}half`,
    note: `${REPLACEMENT}half and ${REPLACEMENT}half`,
  },
  {
    name: 'markup is kept as it was written: making it inert is the work of the card',
    narration: '<!channel> & <@U0000000001> *bold* `code`',
    note: '<!channel> & <@U0000000001> *bold* `code`',
  },
  {
    name: 'a line of exactly NOTE_LIMIT characters is kept whole',
    narration: 'n'.repeat(NOTE_LIMIT),
    note: 'n'.repeat(NOTE_LIMIT),
  },
  {
    name: 'a longer line is cut to NOTE_LIMIT characters and ends in an ellipsis',
    narration: `${'n'.repeat(NOTE_LIMIT + 1)}\nshort`,
    note: `${'n'.repeat(NOTE_LIMIT - 1)}${ELLIPSIS}`,
  },
  {
    name: 'the limit counts the line as it is shown, not as it was written',
    narration: `${`n${ZERO_WIDTH_SPACE}`.repeat(NOTE_LIMIT)}`,
    note: 'n'.repeat(NOTE_LIMIT),
  },
  {
    name: 'a cut never leaves half a surrogate pair',
    narration: `${'n'.repeat(NOTE_LIMIT - 2)}${GRIN}tail`,
    note: `${'n'.repeat(NOTE_LIMIT - 2)}${ELLIPSIS}`,
  },
  {
    name: 'a pair that fits in front of the ellipsis is kept',
    narration: `${'n'.repeat(NOTE_LIMIT - 3)}${GRIN}tail`,
    note: `${'n'.repeat(NOTE_LIMIT - 3)}${GRIN}${ELLIPSIS}`,
  },
  ...(
    [
      ['the lowest', LOWEST_PAIR],
      ['the highest', HIGHEST_PAIR],
    ] as const
  ).map(([name, pair]) => ({
    name: `a cut never leaves half of ${name} character that takes two code units`,
    narration: `${'n'.repeat(NOTE_LIMIT - 2)}${pair}tail`,
    note: `${'n'.repeat(NOTE_LIMIT - 2)}${ELLIPSIS}`,
  })),
  { name: 'a narration that shows nothing has no note', narration: ZERO_WIDTH_SPACE, note: undefined },
  {
    name: 'a narration of control characters and line breaks has no note',
    narration: `${NUL}\n${ESCAPE}\r\n${BYTE_ORDER_MARK}${NEXT_LINE}${RIGHT_TO_LEFT_OVERRIDE}`,
    note: undefined,
  },
];

describe('the note', () => {
  for (const { name, narration, note } of noteCases) {
    it(name, () => {
      const turn = play([say(narration), start('a')]);
      assert.equal(turn.narration, narration, 'the narration itself is kept whole');
      assert.equal(turn.note, note);
      assert.equal(Object.hasOwn(turn, 'note'), note !== undefined);
      if (note !== undefined) assert.ok(note.length <= NOTE_LIMIT);
    });
  }

  it('is replaced by the first line of the next narration', () => {
    const turn = play([say('First note.'), start('a'), end('a'), say('Second note.\nMore.'), start('b')]);
    assert.equal(turn.note, 'Second note.');
  });

  it('is gone when the next narration shows nothing', () => {
    const turn = play([say('First note.'), start('a'), end('a'), say(ZERO_WIDTH_SPACE), start('b')]);
    assert.equal(turn.narration, ZERO_WIDTH_SPACE);
    assert.equal(Object.hasOwn(turn, 'note'), false);
  });

  it('stays while text for the answer arrives', () => {
    const turn = play([say('The note.'), start('a'), end('a'), say('The answer so far.')]);
    assert.equal(turn.note, 'The note.');
  });

  it('is found without delay in a narration that holds as much as it can of what shows nothing', () => {
    // Read once from its start, the longest narration takes a few milliseconds. A pattern that
    // backs up over a long run of blanks takes minutes on the same text. The bound is far from both.
    const room = ANSWER_KEPT - 20;
    const narrations: [string, string][] = [
      [`${'\n'.repeat(room)}the last line`, 'the last line'],
      [`${ZERO_WIDTH_SPACE.repeat(room)}the last word`, 'the last word'],
      [`${` ${ZERO_WIDTH_SPACE}`.repeat(room / 2)}the last word`, 'the last word'],
      [`${`${ZERO_WIDTH_SPACE}\n`.repeat(room / 2)}the last line`, 'the last line'],
      [`${`${NUL}\r\n ${HANGUL_FILLER}`.repeat(room / 5)}the last line`, 'the last line'],
      [`first${' '.repeat(room)}second`, 'first second'],
      [`first${'\t '.repeat(room / 2)}\nsecond`, 'first'],
      [`${' '.repeat(room)}\nsecond`, 'second'],
    ];
    for (const [index, [narration, note]] of narrations.entries()) {
      const before = frozen(applyText(startTurn(T0), narration));
      const started = performance.now();
      const turn = applyStep(before, { id: 'a', phase: 'start', label: 'Tool a' });
      const elapsed = performance.now() - started;
      assert.equal(turn.note, note, `narration ${index + 1}`);
      assert.ok(elapsed < 500, `narration ${index + 1} took ${Math.round(elapsed)} ms`);
    }
  });

  it('is cut without delay from a first line as long as a narration can be', () => {
    for (const unit of ['n', 'word ', `${GRIN}`, `n${ZERO_WIDTH_SPACE}`, 'n\t']) {
      const before = frozen(applyText(startTurn(T0), unit.repeat(ANSWER_KEPT / unit.length)));
      const started = performance.now();
      const turn = applyStep(before, { id: 'a', phase: 'start', label: 'Tool a' });
      const elapsed = performance.now() - started;
      assert.equal(turn.note?.length, unit === GRIN ? NOTE_LIMIT - 1 : NOTE_LIMIT, JSON.stringify(unit));
      assert.equal(turn.note?.endsWith(ELLIPSIS), true, JSON.stringify(unit));
      assert.ok(elapsed < 500, `${JSON.stringify(unit)} took ${Math.round(elapsed)} ms`);
    }
  });
});

// ----------------------------------------------------------------------------- applyUsage

type Usage = Parameters<typeof applyUsage>[1];
type Used = Pick<TurnState, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'> & { costUsd?: number };

function used(turn: TurnState): Used {
  const { inputTokens, cachedInputTokens, outputTokens } = turn;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...('costUsd' in turn ? { costUsd: turn.costUsd } : {}),
  };
}

function report(reports: readonly unknown[], from: TurnState = startTurn(T0)): TurnState {
  return reports.reduce<TurnState>(
    (turn, usage) => frozen(applyUsage(turn, untyped<Usage>(usage))),
    frozen(from),
  );
}

const NOTHING_USED: Used = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

const usageCases: { name: string; reports: unknown[]; expect: Used }[] = [
  {
    name: 'input and output are added',
    reports: [{ inputTokens: 100, outputTokens: 20 }],
    expect: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
  },
  {
    name: 'cached input and the cost are added',
    reports: [{ inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, costUsd: 0.25 }],
    expect: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 20, costUsd: 0.25 },
  },
  {
    name: 'several reports add up',
    reports: [
      { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, costUsd: 0.25 },
      { inputTokens: 7, outputTokens: 3, cachedInputTokens: 7, costUsd: 0.5 },
      { inputTokens: 1, outputTokens: 0 },
    ],
    expect: { inputTokens: 108, cachedInputTokens: 67, outputTokens: 23, costUsd: 0.75 },
  },
  {
    name: 'cached input adds at most the input of the same report',
    reports: [
      { inputTokens: 100, outputTokens: 0, cachedInputTokens: 500 },
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 50 },
    ],
    expect: { inputTokens: 100, cachedInputTokens: 100, outputTokens: 0 },
  },
  {
    name: 'cached input adds nothing when the input of its report does not count',
    reports: [{ inputTokens: -5, outputTokens: 1, cachedInputTokens: 50 }],
    expect: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 1 },
  },
  {
    name: 'a count that is not a whole number of at least zero adds nothing, and the others still count',
    reports: [
      { inputTokens: 1.5, outputTokens: 10 },
      { inputTokens: 10, outputTokens: -1 },
      { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cachedInputTokens: 0.5 },
      { inputTokens: '7', outputTokens: null, cachedInputTokens: {} },
      { inputTokens: 5n, outputTokens: [3] },
      { outputTokens: 2 },
    ],
    expect: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 12 },
  },
  {
    name: 'a cost that is not a finite number of at least zero adds nothing and leaves the cost absent',
    reports: [
      { inputTokens: 1, outputTokens: 1, costUsd: Number.NaN },
      { inputTokens: 1, outputTokens: 1, costUsd: -0.01 },
      { inputTokens: 1, outputTokens: 1, costUsd: Number.POSITIVE_INFINITY },
      { inputTokens: 1, outputTokens: 1, costUsd: '0.5' },
      { inputTokens: 1, outputTokens: 1, costUsd: null },
    ],
    expect: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 5 },
  },
  {
    name: 'a broken cost leaves the cost reported before as it was',
    reports: [
      { inputTokens: 0, outputTokens: 0, costUsd: 0.5 },
      { inputTokens: 0, outputTokens: 0, costUsd: Number.NaN },
    ],
    expect: { ...NOTHING_USED, costUsd: 0.5 },
  },
  {
    name: 'a cost of zero is a cost that was reported',
    reports: [{ inputTokens: 0, outputTokens: 0, costUsd: 0 }],
    expect: { ...NOTHING_USED, costUsd: 0 },
  },
  {
    name: 'a count stops at the largest exact whole number',
    reports: [
      { inputTokens: MAX, outputTokens: MAX - 1, cachedInputTokens: MAX },
      { inputTokens: 5, outputTokens: 5, cachedInputTokens: 5 },
      { inputTokens: 1e300, outputTokens: 2 ** 53 },
    ],
    expect: { inputTokens: MAX, cachedInputTokens: MAX, outputTokens: MAX },
  },
  {
    name: 'a cost stays finite however much is added',
    reports: [
      { inputTokens: 0, outputTokens: 0, costUsd: Number.MAX_VALUE },
      { inputTokens: 0, outputTokens: 0, costUsd: Number.MAX_VALUE },
    ],
    expect: { ...NOTHING_USED, costUsd: Number.MAX_VALUE },
  },
  {
    name: 'a report that is no report at all adds nothing',
    reports: [undefined, null, 5, 'usage', [], true],
    expect: NOTHING_USED,
  },
];

describe('applyUsage', () => {
  for (const { name, reports, expect } of usageCases) {
    it(name, () => {
      assert.deepEqual(used(report(reports)), expect);
    });
  }

  const idle: [string, unknown][] = [
    ['counts of zero', { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }],
    ['counts that do not count', { inputTokens: -1, outputTokens: 0.5, cachedInputTokens: Number.NaN }],
    ['cached input without input', { inputTokens: 0, outputTokens: 0, cachedInputTokens: 9 }],
    ['a cost that does not count', { inputTokens: 0, outputTokens: 0, costUsd: -1 }],
    ['a cost of zero after a cost was reported', { inputTokens: 0, outputTokens: 0, costUsd: 0 }],
    ['no report', undefined],
  ];
  for (const [name, usage] of idle) {
    it(`returns the turn it was given when nothing is added: ${name}`, () => {
      const turn = report([{ inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, costUsd: 0.1 }]);
      assert.equal(applyUsage(turn, untyped<Usage>(usage)), turn);
    });
  }

  it('returns the turn it was given when every count has stopped already', () => {
    const turn = report([{ inputTokens: MAX, outputTokens: MAX, cachedInputTokens: MAX }]);
    assert.equal(applyUsage(turn, { inputTokens: 3, outputTokens: 3, cachedInputTokens: 3 }), turn);
  });

  it('changes nothing but the usage', () => {
    const before = play([say('note'), start('a'), say('answer')]);
    const after = applyUsage(before, { inputTokens: 1, outputTokens: 2, cachedInputTokens: 1, costUsd: 3 });
    assert.deepEqual(after, { ...before, inputTokens: 1, outputTokens: 2, cachedInputTokens: 1, costUsd: 3 });
  });
});

// ----------------------------------------------------------------------------- time

type TimeStep =
  | ['begin', number]
  | ['end', number]
  | ['away', number]
  /** The turn has worked for the second number by the time the first one says. */
  | ['worked', number, number];

function clocked(steps: readonly TimeStep[], from: TurnState = startTurn(T0)): TurnState {
  let turn = frozen(from);
  for (const [index, step] of steps.entries()) {
    if (step[0] === 'begin') turn = frozen(beginWait(turn, T0 + step[1]));
    else if (step[0] === 'end') turn = frozen(endWait(turn, T0 + step[1]));
    else if (step[0] === 'away') turn = frozen(addAway(turn, step[1]));
    else assert.equal(workedMs(turn, T0 + step[1]), step[2], `step ${index + 1}: worked by ${step[1]}`);
  }
  return turn;
}

const timeCases: { name: string; steps: TimeStep[]; uncounted: number; waiting: boolean }[] = [
  {
    name: 'a turn that never waited has worked since it began',
    steps: [
      ['worked', 0, 0],
      ['worked', 5000, 5000],
    ],
    uncounted: 0,
    waiting: false,
  },
  {
    name: 'a wait in progress is left out up to now',
    steps: [
      ['begin', 1000],
      ['worked', 1000, 1000],
      ['worked', 4000, 1000],
      ['worked', 90_000, 1000],
    ],
    uncounted: 0,
    waiting: true,
  },
  {
    name: 'a wait that has ended is left out',
    steps: [
      ['begin', 1000],
      ['end', 3000],
      ['worked', 3000, 1000],
      ['worked', 5000, 3000],
    ],
    uncounted: 2000,
    waiting: false,
  },
  {
    name: 'a second beginWait leaves the wait its first beginning',
    steps: [
      ['begin', 1000],
      ['begin', 2000],
      ['worked', 2500, 1000],
      ['end', 3000],
      ['worked', 5000, 3000],
    ],
    uncounted: 2000,
    waiting: false,
  },
  {
    name: 'an endWait without a wait adds nothing',
    steps: [
      ['end', 3000],
      ['worked', 5000, 5000],
    ],
    uncounted: 0,
    waiting: false,
  },
  {
    name: 'a second endWait adds nothing',
    steps: [
      ['begin', 1000],
      ['end', 3000],
      ['end', 4500],
      ['worked', 5000, 3000],
    ],
    uncounted: 2000,
    waiting: false,
  },
  {
    name: 'every wait of a turn is left out',
    steps: [
      ['begin', 1000],
      ['end', 2000],
      ['begin', 3000],
      ['end', 4500],
      ['worked', 5000, 2500],
    ],
    uncounted: 2500,
    waiting: false,
  },
  {
    name: 'time away is left out',
    steps: [
      ['away', 2000],
      ['worked', 5000, 3000],
      ['away', 500],
      ['worked', 5000, 2500],
    ],
    uncounted: 2500,
    waiting: false,
  },
  {
    name: 'time away during a wait is left out once, with the wait',
    steps: [
      ['begin', 1000],
      ['away', 2000],
      ['worked', 3500, 1000],
      ['end', 4000],
      ['worked', 4000, 1000],
      ['worked', 5000, 2000],
    ],
    uncounted: 3000,
    waiting: false,
  },
  {
    name: 'the machine going away twice during one wait is left out once',
    steps: [
      ['begin', 1000],
      ['away', 500],
      ['away', 700],
      ['worked', 3000, 1000],
      ['end', 4000],
      ['worked', 5000, 2000],
    ],
    uncounted: 3000,
    waiting: false,
  },
  {
    name: 'time away before a wait and the wait are both left out',
    steps: [
      ['away', 2000],
      ['begin', 6000],
      ['end', 7000],
      ['worked', 10_000, 7000],
    ],
    uncounted: 3000,
    waiting: false,
  },
  {
    name: 'time away longer than the wait it was reported in leaves out the time away, not both',
    steps: [
      ['begin', 9000],
      ['away', 6000],
      ['worked', 10_000, 4000],
      ['end', 12_000],
      ['worked', 13_000, 7000],
    ],
    uncounted: 6000,
    waiting: false,
  },
  {
    name: 'time away that is reported only after the wait it lay in has ended is left out a second time',
    steps: [
      ['begin', 1000],
      ['end', 4000],
      ['away', 2000],
      ['worked', 6000, 1000],
    ],
    uncounted: 5000,
    waiting: false,
  },
  {
    name: 'a wait that ends before it began adds nothing',
    steps: [
      ['begin', 3000],
      ['end', 2000],
      ['worked', 5000, 5000],
    ],
    uncounted: 0,
    waiting: false,
  },
  {
    name: 'a turn has worked for nothing before it began',
    steps: [
      ['worked', -1, 0],
      ['worked', -60_000, 0],
    ],
    uncounted: 0,
    waiting: false,
  },
  {
    name: 'a clock that goes back behind a wait gives zero, not less',
    steps: [
      ['begin', 1000],
      ['end', 4000],
      ['worked', 2000, 0],
      ['worked', 4000, 1000],
    ],
    uncounted: 3000,
    waiting: false,
  },
  {
    name: 'a clock that goes back during a wait leaves the work done before the wait',
    steps: [
      ['begin', 3000],
      ['worked', 2000, 2000],
      ['worked', 3000, 3000],
      ['worked', 9000, 3000],
    ],
    uncounted: 0,
    waiting: true,
  },
  {
    name: 'more time away than the turn has lasted gives zero, not less',
    steps: [
      ['away', 9000],
      ['worked', 5000, 0],
      ['worked', 9500, 500],
    ],
    uncounted: 9000,
    waiting: false,
  },
  {
    name: 'time away that is no time adds nothing',
    steps: [
      ['away', 0],
      ['away', -5000],
      ['away', Number.NaN],
      ['away', Number.POSITIVE_INFINITY],
      ['away', Number.NEGATIVE_INFINITY],
      ['worked', 5000, 5000],
    ],
    uncounted: 0,
    waiting: false,
  },
  {
    name: 'a time that is not a finite number gives zero',
    steps: [
      ['away', 1000],
      ['worked', Number.NaN, 0],
      ['worked', Number.POSITIVE_INFINITY, 0],
      ['worked', Number.NEGATIVE_INFINITY, 0],
    ],
    uncounted: 1000,
    waiting: false,
  },
];

describe('the time a turn has worked', () => {
  for (const { name, steps, uncounted, waiting } of timeCases) {
    it(name, () => {
      const turn = clocked(steps);
      assert.equal(turn.uncountedMs, uncounted);
      assert.equal(Object.hasOwn(turn, 'waitingSince'), waiting);
    });
  }

  it('returns the turn it was given when a wait is already in progress', () => {
    const waiting = clocked([['begin', 1000]]);
    assert.equal(beginWait(waiting, T0 + 2000), waiting);
    assert.equal(waiting.waitingSince, T0 + 1000);
  });

  it('returns the turn it was given when no wait is in progress', () => {
    const turn = clocked([
      ['begin', 1000],
      ['end', 2000],
    ]);
    assert.equal(endWait(turn, T0 + 3000), turn);
  });

  for (const away of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5000', null, undefined, 5000n]) {
    it(`returns the turn it was given for time away that is no time: ${String(away)}`, () => {
      const turn = clocked([['begin', 1000]]);
      assert.equal(addAway(turn, untyped(away)), turn);
    });
  }

  it('returns the turn it was given when time away can add nothing more', () => {
    const full = frozen(addAway(startTurn(T0), Number.MAX_VALUE));
    assert.equal(full.uncountedMs, Number.MAX_VALUE);
    assert.equal(addAway(full, 5000), full, 'the uncounted time is as large as a number gets');

    const waitingSinceNoTime = frozen(beginWait(full, Number.NaN));
    assert.equal(addAway(waitingSinceNoTime, 5000), waitingSinceNoTime, 'and the wait began at no time');

    const waiting = frozen(beginWait(full, T0 + 1000));
    assert.deepEqual(addAway(waiting, 5000), { ...waiting, waitingSince: T0 + 6000 }, 'a wait still moves');
  });

  it('changes nothing but the time', () => {
    const before = play([say('note'), start('a'), say('answer')]);
    const waiting = beginWait(before, T0 + 1000);
    assert.deepEqual(waiting, { ...before, waitingSince: T0 + 1000 });
    assert.deepEqual(endWait(waiting, T0 + 1500), { ...before, uncountedMs: 500 });
    assert.deepEqual(addAway(before, 700), { ...before, uncountedMs: 700 });
  });

  it('begins a wait also at a time that is no number, and counts it as no time', () => {
    for (const now of [undefined, null, '1000', Number.NaN]) {
      const waiting = beginWait(frozen(startTurn(T0)), untyped(now));
      assert.equal(Object.hasOwn(waiting, 'waitingSince'), true, String(now));
      assert.equal(workedMs(waiting, T0 + 5000), 5000, String(now));
      const ended = endWait(frozen(waiting), T0 + 6000);
      assert.equal(Object.hasOwn(ended, 'waitingSince'), false, String(now));
      assert.equal(ended.uncountedMs, 0, String(now));
    }
  });

  it('gives zero for a turn that began at no time', () => {
    for (const began of [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, '0', 0n]) {
      const turn = frozen(startTurn(untyped(began)));
      assert.equal(typeof turn.startedAt, 'number', String(began));
      assert.equal(workedMs(turn, T0), 0, String(began));
      assert.equal(elapsedMs(turn, T0), 0, String(began));
      assert.equal(finishTurn(turn, 'failed', T0).finished.durationMs, 0, String(began));
    }
  });

  it('never gives more than the time since the turn began', () => {
    const turn = clocked([
      ['begin', 1000],
      ['away', 300],
      ['end', 2000],
      ['begin', 6000],
    ]);
    for (const at of [-5, 0, 500, 1000, 1999, 2000, 5999, 6000, 7000, 1e9]) {
      const worked = workedMs(turn, T0 + at);
      assert.ok(worked >= 0 && worked <= elapsedMs(turn, T0 + at), `at ${at}: ${worked}`);
    }
  });
});

describe('elapsedMs', () => {
  it('is the wall time since the turn began, waits and time away included', () => {
    const turn = clocked([
      ['begin', 1000],
      ['away', 2000],
      ['end', 4000],
      ['begin', 4500],
    ]);
    assert.equal(elapsedMs(turn, T0), 0);
    assert.equal(elapsedMs(turn, T0 + 5000), 5000);
    assert.equal(elapsedMs(turn, T0 + 3_600_000), 3_600_000);
  });

  it('is zero before the turn began and for a time that is no time', () => {
    const turn = frozen(startTurn(T0));
    for (const now of [T0 - 1, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(elapsedMs(turn, now), 0, String(now));
    }
    for (const now of [undefined, null, '5', 5n]) assert.equal(elapsedMs(turn, untyped(now)), 0, String(now));
  });
});

// ----------------------------------------------------------------------------- what the owner was told

describe('wasTold and markTold', () => {
  it('remembers each rule the owner was told about', () => {
    const turn = markTold(markTold(frozen(startTurn(T0)), 'protected-path'), 'escalation-unavailable');
    assert.deepEqual(turn.told, ['protected-path', 'escalation-unavailable']);
    assert.equal(wasTold(turn, 'protected-path'), true);
    assert.equal(wasTold(turn, 'escalation-unavailable'), true);
    assert.equal(wasTold(turn, 'another-rule'), false);
    assert.equal(wasTold(startTurn(T0), 'protected-path'), false);
  });

  it('returns the turn it was given for a rule that was told already', () => {
    const turn = frozen(markTold(startTurn(T0), 'protected-path'));
    assert.equal(markTold(turn, 'protected-path'), turn);
  });

  it('changes nothing but what was told', () => {
    const before = play([say('note'), start('a')]);
    assert.deepEqual(markTold(before, 'protected-path'), { ...before, told: ['protected-path'] });
  });
});

// ----------------------------------------------------------------------------- what the agent was handed

describe('addHanded', () => {
  it('counts every message that is handed to the agent while the turn runs', () => {
    let turn = frozen(startTurn(T0));
    assert.equal(turn.handed, 0);
    for (let count = 1; count <= 3; count += 1) {
      turn = frozen(addHanded(turn));
      assert.equal(turn.handed, count);
    }
  });

  it('changes nothing but the count', () => {
    const before = play([say('note'), start('a'), say('answer')]);
    assert.deepEqual(addHanded(before), { ...before, handed: 1 });
  });

  it('counts whatever else the turn does meanwhile, and nothing else counts', () => {
    const turn = play([say('note'), start('a'), end('a', false), say('answer')], addHanded(startTurn(T0)));
    assert.equal(turn.handed, 1);
    const later = markTold(beginWait(applyUsage(turn, { inputTokens: 5, outputTokens: 5 }), T0), 'a-rule');
    assert.equal(later.handed, 1);
    assert.equal(addAway(endWait(later, T0 + 1000), 500).handed, 1);
  });

  it('stops at the largest whole number it can count to, and returns the turn it was given there', () => {
    const almost = frozen({ ...startTurn(T0), handed: MAX - 1 });
    const full = addHanded(almost);
    assert.equal(full.handed, MAX);
    assert.equal(addHanded(frozen(full)), full);
  });

  it('counts from zero where the turn holds no whole number of at least zero', () => {
    for (const handed of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, undefined]) {
      const turn = frozen({ ...startTurn(T0), handed: untyped<number>(handed) });
      assert.equal(addHanded(turn).handed, 1, String(handed));
    }
  });
});

// ----------------------------------------------------------------------------- finishTurn

describe('finishTurn', () => {
  /** A turn with text, steps, waits and usage, ended while a call and a wait are still open. */
  function busy(): TurnState {
    const worked = play([
      say('I will check the tests.'),
      start('a', 'Bash: npm test'),
      end('a', false),
      start('b', 'Read: a.ts'),
      end('unknown', true, 'Lost'),
      start('c', 'Edit: a.ts'),
      say('The tests fail in a.ts.'),
      say('I have fixed them.'),
    ]);
    const timed = clocked(
      [
        ['begin', 2000],
        ['away', 60_000],
        ['end', 90_000],
        ['begin', 95_000],
      ],
      worked,
    );
    return report(
      [
        { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 1000, costUsd: 0.0125 },
        { inputTokens: 300, outputTokens: 60, costUsd: 0.5 },
      ],
      timed,
    );
  }

  it('reports the wall time, every step, the tokens and the cost of the turn', () => {
    assert.deepEqual(finishTurn(busy(), 'completed', T0 + 100_000), {
      finished: {
        outcome: 'completed',
        durationMs: 100_000,
        stepCount: 4,
        inputTokens: 1500,
        outputTokens: 400,
        costUsd: 0.5125,
      },
      answer: 'The tests fail in a.ts.\n\nI have fixed them.',
      dropped: 0,
      handed: 0,
    });
  });

  it('reports how many messages the turn was handed while it ran, whatever its outcome', () => {
    const handed = addHanded(addHanded(busy()));
    for (const outcome of ['completed', 'interrupted', 'limit', 'failed', 'something else']) {
      assert.equal(finishTurn(handed, untyped<TurnOutcome>(outcome), T0 + 1).handed, 2, outcome);
    }
    assert.equal(finishTurn(busy(), 'interrupted', T0 + 1).handed, 0);
    // A turn that wrote nothing was handed what it was handed all the same.
    const silent = finishTurn(addHanded(startTurn(T0)), 'interrupted', T0 + 1);
    assert.deepEqual(silent, {
      finished: { outcome: 'interrupted', durationMs: 1, stepCount: 0, inputTokens: 0, outputTokens: 0 },
      dropped: 0,
      handed: 1,
    });
  });

  it('reports a count that is no whole number of at least zero as none', () => {
    for (const handed of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, undefined]) {
      const turn = { ...startTurn(T0), handed: untyped<number>(handed) };
      assert.equal(finishTurn(turn, 'interrupted', T0).handed, 0, String(handed));
    }
  });

  it('counts a step that is still open as one, and a failed one like any other', () => {
    const turn = play([start('a'), start('b'), end('a', false), start('c')]);
    assert.equal(turn.open.length, 2);
    assert.equal(finishTurn(turn, 'interrupted', T0).finished.stepCount, 3);
  });

  it('counts steps the list no longer shows and calls the turn had to forget', () => {
    const many = play(Array.from({ length: OPEN_STEPS_KEPT + 30 }, (_, index) => start(`call-${index}`)));
    assert.equal(finishTurn(many, 'limit', T0).finished.stepCount, OPEN_STEPS_KEPT + 30);
  });

  it('reports a duration that includes a wait still in progress, while the work leaves it out', () => {
    const waiting = clocked([['begin', 2000]]);
    assert.equal(finishTurn(waiting, 'interrupted', T0 + 9000).finished.durationMs, 9000);
    assert.equal(workedMs(waiting, T0 + 9000), 2000);
  });

  it('reports the same duration as elapsedMs', () => {
    const turn = busy();
    for (const now of [T0 - 5, T0, T0 + 1, T0 + 123_456, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(finishTurn(turn, 'completed', now).finished.durationMs, elapsedMs(turn, now), String(now));
    }
  });

  it('reports a duration of zero when the end lies before the beginning or is no time', () => {
    for (const now of [T0 - 1, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      assert.equal(finishTurn(busy(), 'failed', now).finished.durationMs, 0, String(now));
    }
    assert.equal(finishTurn(busy(), 'failed', untyped(undefined)).finished.durationMs, 0);
  });

  it('leaves the cost out when the agent reported none', () => {
    const turn = report([{ inputTokens: 10, outputTokens: 5 }]);
    const { finished } = finishTurn(turn, 'completed', T0 + 1);
    assert.equal(Object.hasOwn(finished, 'costUsd'), false);
    assert.deepEqual(finished, {
      outcome: 'completed',
      durationMs: 1,
      stepCount: 0,
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  for (const outcome of ['completed', 'interrupted', 'limit', 'failed', 'something else']) {
    it(`passes the outcome on as it is: ${outcome}`, () => {
      const result = finishTurn(busy(), untyped<TurnOutcome>(outcome), T0 + 1);
      assert.equal(result.finished.outcome, outcome);
      assert.equal(
        result.answer,
        'The tests fail in a.ts.\n\nI have fixed them.',
        'the answer does not depend on it',
      );
    });
  }

  it('says how much is missing from the start of the answer', () => {
    const turn = play([say('narration'), start('a'), say(`0123456${'a'.repeat(ANSWER_KEPT)}`)]);
    const result = finishTurn(turn, 'completed', T0);
    assert.equal(result.answer, 'a'.repeat(ANSWER_KEPT));
    assert.equal(result.dropped, 7);
  });

  it('says how much is missing from the narration it answers with', () => {
    const turn = play([say(`0123456${'n'.repeat(ANSWER_KEPT)}`), start('a'), end('a', true)]);
    const result = finishTurn(turn, 'completed', T0);
    assert.equal(result.answer, 'n'.repeat(ANSWER_KEPT));
    assert.equal(result.dropped, 7);
  });

  it('never answers with more than ANSWER_KEPT characters', () => {
    const blocks = Array.from({ length: 9 }, (_, index) => say(String(index).repeat(ANSWER_KEPT / 4)));
    const result = finishTurn(play(blocks), 'completed', T0);
    assert.ok(result.answer !== undefined && result.answer.length <= ANSWER_KEPT);
    assert.ok(result.answer.length >= ANSWER_KEPT - 3, 'and drops no more than it has to');
    const whole = blocks.map((block) => ('say' in block ? block.say : '')).join(GAP);
    assert.equal(whole.endsWith(result.answer), true);
    assert.equal(result.dropped, whole.length - result.answer.length);
  });

  it('has no answer when what is left of the text is blank', () => {
    const result = finishTurn(play([say(`x${' '.repeat(ANSWER_KEPT)}`)]), 'completed', T0);
    assert.equal(Object.hasOwn(result, 'answer'), false);
    assert.equal(result.dropped, 1);
  });

  it('does not answer with the narration when blank text is left of what followed it', () => {
    const turn = play([say('The narration.'), start('a'), end('a'), say(`x${' '.repeat(ANSWER_KEPT)}`)]);
    assert.equal(turn.narration, 'The narration.');
    const result = finishTurn(turn, 'completed', T0);
    assert.equal(Object.hasOwn(result, 'answer'), false);
    assert.equal(result.dropped, 1);
  });

  it('does not change the turn', () => {
    const turn = busy();
    const before = structuredClone(turn);
    finishTurn(turn, 'completed', T0 + 100_000);
    assert.deepEqual(turn, before);
  });
});

// ----------------------------------------------------------------------------- nothing is changed in place

describe('every function', () => {
  it('leaves the turn it is given as it was, whatever it is asked to do', () => {
    const turn = frozen(
      report(
        [{ inputTokens: 10, outputTokens: 5, cachedInputTokens: 4, costUsd: 0.1 }],
        clocked(
          [['begin', 1000]],
          markTold(
            play([say('note'), start('a'), start('b'), end('a', false), say('answer')]),
            'protected-path',
          ),
        ),
      ),
    );
    const before = structuredClone(turn);
    const calls: (() => unknown)[] = [
      () => applyText(turn, 'more'),
      () => applyText(turn, 'x'.repeat(ANSWER_KEPT + 10)),
      () => applyText(turn, ' '),
      () => applyStep(turn, { id: 'c', phase: 'start', label: 'Tool c' }),
      () => applyStep(turn, { id: 'b', phase: 'start', label: 'Tool b' }),
      () => applyStep(turn, { id: 'b', phase: 'end', label: 'Tool b', ok: false }),
      () => applyStep(turn, { id: 'unknown', phase: 'end', label: 'Lost' }),
      () => applyStep(turn, untyped({ phase: 'other' })),
      () => applyUsage(turn, { inputTokens: 1, outputTokens: 1, cachedInputTokens: 1, costUsd: 1 }),
      () => applyUsage(turn, untyped(null)),
      () => beginWait(turn, T0 + 2000),
      () => endWait(turn, T0 + 3000),
      () => addAway(turn, 500),
      () => addAway(turn, -1),
      () => workedMs(turn, T0 + 4000),
      () => elapsedMs(turn, T0 + 4000),
      () => wasTold(turn, 'protected-path'),
      () => markTold(turn, 'another-rule'),
      () => markTold(turn, 'protected-path'),
      () => addHanded(turn),
      () => finishTurn(turn, 'completed', T0 + 5000),
    ];
    for (const [index, call] of calls.entries()) {
      assert.doesNotThrow(call, `call ${index + 1}`);
      assert.deepEqual(turn, before, `call ${index + 1}`);
    }
  });

  it('returns for arguments of any kind, and keeps the turn within its bounds', () => {
    const odd: unknown[] = [
      undefined,
      null,
      0,
      -0,
      1.5,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2 ** 53,
      '',
      'text',
      'start',
      true,
      5n,
      Symbol('odd'),
      {},
      [],
      () => 1,
      new Date(0),
    ];
    const running = play([say('note'), start('a'), start('b'), end('a', false), say('answer')]);
    const waiting = clocked([['begin', 1000]], running);
    for (const turn of [running, waiting]) {
      for (const one of odd) {
        for (const other of odd) {
          const results = [
            startTurn(untyped(one)),
            applyText(turn, untyped(one)),
            applyStep(turn, untyped(one)),
            applyStep(turn, untyped({ id: one, phase: 'start', label: other, ok: one })),
            applyStep(turn, untyped({ id: one, phase: 'end', label: other, ok: other })),
            applyStep(turn, untyped({ id: 'b', phase: one, label: other })),
            applyUsage(turn, untyped(one)),
            applyUsage(
              turn,
              untyped({ inputTokens: one, outputTokens: other, cachedInputTokens: one, costUsd: other }),
            ),
            beginWait(turn, untyped(one)),
            endWait(turn, untyped(one)),
            addAway(turn, untyped(one)),
            addHanded({ ...turn, handed: untyped(one) }),
          ];
          for (const [index, result] of results.entries()) {
            const where = `result ${index + 1} for ${String(one)} and ${String(other)}`;
            assertBounds(frozen(result), where);
            const worked = workedMs(result, untyped(other));
            assert.ok(
              worked >= 0 && worked <= elapsedMs(result, untyped(other)),
              `${where}: worked ${worked}`,
            );
            const { finished } = finishTurn(result, untyped(one), untyped(other));
            assert.ok(Number.isFinite(finished.durationMs) && finished.durationMs >= 0, where);
          }
        }
      }
    }
  });
});

// ----------------------------------------------------------------------------- generated turns

/** mulberry32: small, fast and the same on every machine, so a failing seed can be replayed. */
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
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
};

function dice(seed: number): Dice {
  const next = seeded(seed);
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T,
    chance: (probability) => next() < probability,
  };
}

/** Pieces of what an agent may write: words, breaks of every kind, halves of pairs, controls and chat markup. */
const FRAGMENTS = [
  'I will run the tests.',
  '테스트를 실행합니다.',
  'Done',
  ' ',
  '   ',
  '\n',
  '\n\n',
  '\r\n',
  '\t',
  '\v',
  '\f',
  NEXT_LINE,
  LINE_SEPARATOR,
  PARAGRAPH_SEPARATOR,
  NO_BREAK_SPACE,
  BYTE_ORDER_MARK,
  ZERO_WIDTH_SPACE,
  RIGHT_TO_LEFT_OVERRIDE,
  TAG_LETTER,
  HANGUL_FILLER,
  `${CHOSEONG_FILLER}${JUNGSEONG_FILLER}${HALFWIDTH_FILLER}`,
  NUL,
  `${ESCAPE}[31m`,
  GRIN,
  HIGH_HALF,
  LOW_HALF,
  '<!channel>',
  '<@U0000000001>',
  '&amp;',
  '`code`',
  '# Heading',
  ELLIPSIS,
  'x'.repeat(90),
  `${GRIN.repeat(70)}`,
  `${LOWEST_PAIR}${HIGHEST_PAIR}`.repeat(40),
] as const;

const IDS = ['a', 'b', 'c', 'd', 'e', 'f', ''] as const;
const LABELS = [
  'Bash: npm test',
  'Read: a.ts',
  'Same',
  'Same',
  '',
  `Bash: ${'x'.repeat(600)}`,
  `two\nlines ${NUL}`,
] as const;
const RULES = ['protected-path', 'escalation-unavailable'] as const;

/** Counts a driver may report: mostly sound, sometimes not a count at all. */
const COUNTS = [
  0,
  1,
  7,
  120,
  4096,
  250_000,
  MAX,
  2 ** 53,
  1e300,
  -1,
  0.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
] as const;
const COSTS = [
  0,
  0.01,
  0.25,
  3,
  Number.MAX_VALUE,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  undefined,
] as const;

function someText(roll: Dice): string {
  return Array.from({ length: roll.int(0, 9) }, () => roll.pick(FRAGMENTS)).join('');
}

/** A block of up to hundreds of thousands of characters: one or two of them pass `ANSWER_KEPT`. */
function longText(roll: Dice): string {
  const unit = roll.pick(['a', 'word ', '줄\n', GRIN, `${GRIN}x`, `x${GRIN}`, ' ']);
  const length = roll.int(20_000, 450_000);
  return `${roll.pick(['', 'x', 'xy', '\n'])}${unit.repeat(Math.ceil(length / unit.length))}`;
}

type Listed = { serial: number; label: string; status: ActivityStep['status'] };

/** What the contract says a turn holds, kept the plain way: every step by a number of its own, all text whole. */
type Model = {
  /** Text blocks that are not blank, since the last start. */
  blocks: string[];
  /** The last text that stood in front of a start, whole. */
  narration: string | undefined;
  open: { id: string; label: string; serial: number }[];
  /** Every entry ever listed, in the order it was listed. */
  listed: Listed[];
  serial: number;
  steps: number;
  failed: number;
  told: string[];
  /** Messages that were handed to the agent while the turn ran. */
  handed: number;
  input: bigint;
  cached: bigint;
  output: bigint;
  cost: number | undefined;
  waiting: boolean;
};

function newModel(): Model {
  return {
    blocks: [],
    narration: undefined,
    open: [],
    listed: [],
    serial: 0,
    steps: 0,
    failed: 0,
    told: [],
    handed: 0,
    input: 0n,
    cached: 0n,
    output: 0n,
    cost: undefined,
    waiting: false,
  };
}

/** What the generated turns ran into, so that a test can tell whether they met the hard cases. */
type Stats = {
  events: number;
  repeatedStarts: number;
  unknownEnds: number;
  listedAgain: number;
  forgotten: number;
  startsWithoutText: number;
  narrations: number;
  notesCut: number;
  dropped: number;
  pairsSpared: number;
  handed: number;
};

function newStats(): Stats {
  return {
    events: 0,
    repeatedStarts: 0,
    unknownEnds: 0,
    listedAgain: 0,
    forgotten: 0,
    startsWithoutText: 0,
    narrations: 0,
    notesCut: 0,
    dropped: 0,
    pairsSpared: 0,
    handed: 0,
  };
}

function modelText(model: Model, text: unknown): void {
  if (typeof text === 'string' && text.trim() !== '') model.blocks.push(text);
}

function modelStart(model: Model, id: string, label: string, stats: Stats): void {
  if (model.blocks.length > 0) {
    model.narration = model.blocks.join(GAP);
    model.blocks = [];
    stats.narrations += 1;
  } else if (model.narration !== undefined) {
    stats.startsWithoutText += 1;
  }
  if (model.open.some((call) => call.id === id)) {
    stats.repeatedStarts += 1;
    return;
  }
  model.serial += 1;
  model.open.push({ id, label, serial: model.serial });
  if (model.open.length > OPEN_STEPS_KEPT) {
    model.open.shift();
    stats.forgotten += 1;
  }
  model.listed.push({ serial: model.serial, label, status: 'running' });
  model.steps += 1;
}

function modelEnd(model: Model, id: string, label: string, ok: boolean | undefined, stats: Stats): void {
  const status = ok === false ? 'failed' : 'ok';
  if (ok === false) model.failed += 1;
  const at = model.open.findIndex((call) => call.id === id);
  const call = model.open[at];
  if (call === undefined) {
    model.serial += 1;
    model.listed.push({ serial: model.serial, label, status });
    model.steps += 1;
    stats.unknownEnds += 1;
    return;
  }
  model.open.splice(at, 1);
  const place = model.listed.findIndex((entry) => entry.serial === call.serial);
  const entry = model.listed[place];
  if (entry !== undefined && place >= model.listed.length - ACTIVITY_STEPS_SHOWN) {
    entry.status = status;
  } else {
    model.listed.push({ serial: call.serial, label: call.label, status });
    stats.listedAgain += 1;
  }
}

function countOf(value: unknown): bigint {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? BigInt(value) : 0n;
}

/** The smaller of two whole numbers of any size. */
function smaller(one: bigint, other: bigint): bigint {
  if (one < other) return one;
  return other;
}

/** A sum of counts as a turn keeps it: it stops at the largest exact whole number. */
function stopped(sum: bigint): bigint {
  return smaller(sum, BigInt(MAX));
}

function modelUsage(model: Model, usage: Usage): void {
  const input = countOf(usage.inputTokens);
  model.input = stopped(model.input + input);
  model.cached = stopped(model.cached + smaller(countOf(usage.cachedInputTokens), input));
  model.output = stopped(model.output + countOf(usage.outputTokens));
  const cost = usage.costUsd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
    model.cost = Math.min(Number.MAX_VALUE, (model.cost ?? 0) + cost);
  }
}

const INVISIBLE_POINTS = new Set([0x115f, 0x1160, 0x3164, 0xffa0]);

function showsNothing(char: string): boolean {
  return /^[\p{Cc}\p{Cf}]$/u.test(char) || INVISIBLE_POINTS.has(char.codePointAt(0) ?? 0);
}

const LINE_BREAKS = new Set(['\n', '\r', '\v', '\f', NEXT_LINE, LINE_SEPARATOR, PARAGRAPH_SEPARATOR]);

/**
 * The note of a narration, worked out the plain way: one character after the other, up to the end
 * of the first line that shows something. A line is read no further than a note can show, so a
 * narration of any length is quick.
 */
function noteOf(narration: string | undefined): string | undefined {
  if (narration === undefined) return undefined;
  /** The words of the line that shows something; `word` is the one still growing. */
  const words: string[] = [];
  let word = '';
  let length = 0;
  for (const char of narration) {
    if (LINE_BREAKS.has(char)) {
      if (length > 0) break;
    } else if (/^\s$/u.test(char)) {
      if (word !== '') words.push(word);
      word = '';
    } else if (!showsNothing(char)) {
      const code = char.charCodeAt(0);
      const halfOfAPair = char.length === 1 && code >= 0xd800 && code <= 0xdfff;
      word += halfOfAPair ? REPLACEMENT : char;
      length += char.length;
      if (length > NOTE_LIMIT) break;
    }
  }
  const visible = [...words, word].filter((part) => part !== '').join(' ');
  if (visible === '') return undefined;
  if (visible.length <= NOTE_LIMIT) return visible;
  const end = splitsPair(visible, NOTE_LIMIT - 1) ? NOTE_LIMIT - 2 : NOTE_LIMIT - 1;
  return `${visible.slice(0, end)}${ELLIPSIS}`;
}

/** A line break, a control or a format character, a Hangul filler: none of them belongs in a note. */
const NOT_FOR_A_NOTE = new RegExp(
  `[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}${HANGUL_FILLER}${CHOSEONG_FILLER}${JUNGSEONG_FILLER}${HALFWIDTH_FILLER}]`,
  'u',
);

/** Everything that must hold for a turn, whatever happened to it. */
function assertBounds(turn: TurnState, where: string): void {
  assert.ok(turn.steps.length <= ACTIVITY_STEPS_SHOWN, `${where}: ${turn.steps.length} steps listed`);
  assert.ok(turn.open.length <= OPEN_STEPS_KEPT, `${where}: ${turn.open.length} calls open`);
  assert.equal(
    new Set(turn.open.map((call) => call.id)).size,
    turn.open.length,
    `${where}: an id is open twice`,
  );
  assert.ok(turn.totals.steps >= turn.steps.length, `${where}: more steps listed than counted`);
  assert.ok(turn.totals.failed <= turn.totals.steps, `${where}: more failures than steps`);
  const running = turn.steps.filter((step) => step.status === 'running').length;
  assert.ok(
    running <= turn.open.length,
    `${where}: ${running} running entries, ${turn.open.length} open calls`,
  );

  assert.ok(turn.answer.join(GAP).length <= ANSWER_KEPT, `${where}: the answer is too long`);
  assert.ok(
    turn.answer.every((block) => block !== ''),
    `${where}: an empty block`,
  );
  assert.ok((turn.narration ?? '').length <= ANSWER_KEPT, `${where}: the narration is too long`);
  assert.ok(Number.isSafeInteger(turn.dropped) && turn.dropped >= 0, `${where}: dropped ${turn.dropped}`);
  if (turn.note !== undefined) {
    assert.ok(
      turn.note.length > 0 && turn.note.length <= NOTE_LIMIT,
      `${where}: a note of ${turn.note.length}`,
    );
    assert.equal(NOT_FOR_A_NOTE.test(turn.note), false, `${where}: ${JSON.stringify(turn.note)}`);
    assert.equal(turn.note.isWellFormed(), true, `${where}: the note holds half a pair`);
    assert.equal(turn.note, turn.note.trim(), `${where}: the note is not trimmed`);
  }

  for (const count of [turn.inputTokens, turn.cachedInputTokens, turn.outputTokens, turn.handed]) {
    assert.ok(Number.isSafeInteger(count) && count >= 0, `${where}: a count of ${count}`);
  }
  assert.ok(turn.cachedInputTokens <= turn.inputTokens, `${where}: more cached input than input`);
  if (turn.costUsd !== undefined) assert.ok(Number.isFinite(turn.costUsd) && turn.costUsd >= 0, where);
  assert.ok(
    Number.isFinite(turn.uncountedMs) && turn.uncountedMs >= 0,
    `${where}: uncounted ${turn.uncountedMs}`,
  );

  for (const [key, value] of Object.entries(turn)) {
    assert.notEqual(value, undefined, `${where}: ${key} is present and undefined`);
  }
}

/** A call that changes nothing returns the turn it was given: a result that equals its turn is that very turn. */
function assertNoCopy(before: TurnState, after: TurnState, where: string): void {
  if (after === before) return;
  assert.equal(isDeepStrictEqual(after, before), false, `${where}: a copy that equals the turn it was given`);
}

/** The steps, the usage and what was told, against the model. */
function assertFollows(turn: TurnState, model: Model, where: string): void {
  const window = model.listed.slice(-ACTIVITY_STEPS_SHOWN).map(({ label, status }) => ({ label, status }));
  assert.deepEqual(turn.steps, window, where);
  assert.deepEqual(
    turn.open,
    model.open.map(({ id, label }) => ({ id, label })),
    where,
  );
  assert.deepEqual(turn.totals, { steps: model.steps, failed: model.failed }, where);
  assert.deepEqual(turn.told, model.told, where);
  assert.equal(turn.handed, model.handed, where);
  assert.equal(BigInt(turn.inputTokens), model.input, where);
  assert.equal(BigInt(turn.cachedInputTokens), model.cached, where);
  assert.equal(BigInt(turn.outputTokens), model.output, where);
  assert.equal(turn.costUsd, model.cost, where);
  assert.equal(Object.hasOwn(turn, 'waitingSince'), model.waiting, where);
}

/**
 * The text a turn would answer with, against everything the agent wrote: it is the end of that
 * text, `dropped` says how much is in front of it, and nothing more went than had to.
 */
function assertText(turn: TurnState, model: Model, where: string, stats?: Stats): void {
  const whole = model.blocks.length > 0 ? model.blocks.join(GAP) : model.narration;
  const kept = turn.answer.length > 0 ? turn.answer.join(GAP) : turn.narration;
  assert.equal(kept === undefined, whole === undefined, where);
  assert.equal(turn.answer.length > 0, model.blocks.length > 0, where);
  assert.equal(turn.note, noteOf(turn.narration), where);
  if (kept === undefined || whole === undefined) {
    assert.equal(turn.dropped, 0, where);
    return;
  }
  assert.equal(turn.dropped, whole.length - kept.length, `${where}: dropped`);
  assert.equal(whole.endsWith(kept), true, `${where}: what is kept is not the end of what was written`);
  if (whole.length <= ANSWER_KEPT) {
    assert.equal(turn.dropped, 0, `${where}: dropped although everything fits`);
    if (turn.answer.length > 0) assert.deepEqual(turn.answer, model.blocks, where);
  } else {
    assert.ok(kept.length >= ANSWER_KEPT - 3, `${where}: only ${kept.length} characters kept`);
    assert.equal(splitsPair(whole, turn.dropped), false, `${where}: a surrogate pair was cut in half`);
    if (stats !== undefined && splitsPair(whole, whole.length - ANSWER_KEPT)) stats.pairsSpared += 1;
  }
  const result = finishTurn(turn, 'completed', T0);
  assert.equal(result.answer, kept.trim() === '' ? undefined : kept, where);
  assert.equal(result.dropped, turn.dropped, where);
}

type Generated = { turn: TurnState; model: Model };

/** One event of an agent or of the session, applied to the turn and to the model. */
function step(roll: Dice, { turn, model }: Generated, stats: Stats, long: boolean): TurnState {
  const kind = long && roll.chance(0.4) ? 1 : roll.int(1, 100);
  if (kind <= 30) {
    const text = long && roll.chance(0.8) ? longText(roll) : someText(roll);
    modelText(model, text);
    return applyText(turn, text);
  }
  if (kind <= 52) {
    const [id, label] = [roll.pick(IDS), roll.pick(LABELS)];
    modelStart(model, id, label, stats);
    return applyStep(turn, { id, phase: 'start', label });
  }
  if (kind <= 76) {
    const [id, label, ok] = [roll.pick(IDS), roll.pick(LABELS), roll.pick([true, false, undefined])];
    modelEnd(model, id, label, ok, stats);
    return applyStep(turn, { id, phase: 'end', label, ...(ok === undefined ? {} : { ok }) });
  }
  if (kind <= 84) {
    const usage = untyped<Usage>({
      inputTokens: roll.pick(COUNTS),
      outputTokens: roll.pick(COUNTS),
      ...(roll.chance(0.6) ? { cachedInputTokens: roll.pick(COUNTS) } : {}),
      ...(roll.chance(0.6) ? { costUsd: roll.pick(COSTS) } : {}),
    });
    modelUsage(model, usage);
    return applyUsage(turn, usage);
  }
  if (kind <= 88) {
    const rule = roll.pick(RULES);
    if (!model.told.includes(rule)) model.told.push(rule);
    assert.equal(wasTold(markTold(turn, rule), rule), true);
    return markTold(turn, rule);
  }
  if (kind <= 92) {
    const same = roll.pick([
      () => applyText(turn, roll.pick(['', ' ', '\n\t'])),
      () => applyText(turn, untyped(roll.pick([undefined, null, 7]))),
      () =>
        applyStep(
          turn,
          untyped({ id: roll.pick(IDS), phase: roll.pick(['', 'update', undefined]), label: 'x' }),
        ),
      () => applyStep(turn, untyped(roll.pick([undefined, null, 'start']))),
      () =>
        applyUsage(turn, untyped(roll.pick([undefined, null, {}, { inputTokens: -1, outputTokens: 0.5 }]))),
      () => addAway(turn, roll.pick([0, -1, Number.NaN, Number.POSITIVE_INFINITY])),
    ])();
    assert.equal(same, turn, 'a call that changes nothing returns the turn it was given');
    return same;
  }
  if (kind <= 96 && long === false && roll.chance(0.15)) {
    // More calls at once than a turn remembers.
    let flooded = turn;
    for (let index = roll.int(OPEN_STEPS_KEPT - 3, OPEN_STEPS_KEPT + 12); index > 0; index -= 1) {
      const id = `flood-${model.serial}-${index}`;
      modelStart(model, id, 'Flood', stats);
      flooded = applyStep(frozen(flooded), { id, phase: 'start', label: 'Flood' });
    }
    return flooded;
  }
  if (kind >= 99) {
    // The owner sends a message while the turn runs.
    model.handed += 1;
    return addHanded(turn);
  }
  const id = model.open.at(roll.int(0, 3))?.id ?? 'a';
  modelEnd(model, id, 'Closing', false, stats);
  return applyStep(turn, { id, phase: 'end', label: 'Closing', ok: false });
}

describe('generated turns', () => {
  it('draws the same events from the same seed', () => {
    const texts = (seed: number): string[] => Array.from({ length: 5 }, () => someText(dice(seed)));
    assert.deepEqual(texts(11), texts(11));
    assert.notDeepEqual(Array.from({ length: 8 }, seeded(11)), Array.from({ length: 8 }, seeded(12)));
  });

  it('keep every guarantee about steps, text, usage and what the agent was handed through 400 seeded streams of events', () => {
    const stats = newStats();
    for (let seed = 1; seed <= 400; seed += 1) {
      const roll = dice(seed);
      const model = newModel();
      let turn = frozen(startTurn(T0));
      for (let index = roll.int(5, 120); index > 0; index -= 1) {
        const where = `seed ${seed}, event ${index} from the end`;
        const before = turn;
        turn = frozen(step(roll, { turn, model }, stats, false));
        stats.events += 1;
        assertNoCopy(before, turn, where);
        assertBounds(turn, where);
        assertFollows(turn, model, where);
        assertText(turn, model, where);
        assert.equal(turn.dropped, 0, where);
        assert.equal(turn.narration, model.narration, where);
        if (turn.note?.endsWith(ELLIPSIS) && turn.note.length >= NOTE_LIMIT - 1) stats.notesCut += 1;
      }

      const result = finishTurn(turn, 'completed', T0 + 60_000);
      const whole = model.blocks.length > 0 ? model.blocks.join(GAP) : model.narration;
      assert.equal(
        result.answer,
        whole === undefined || whole.trim() === '' ? undefined : whole,
        `seed ${seed}`,
      );
      assert.equal(result.finished.stepCount, model.steps, `seed ${seed}`);
      assert.equal(result.finished.durationMs, 60_000, `seed ${seed}`);
      assert.equal(BigInt(result.finished.inputTokens), model.input, `seed ${seed}`);
      assert.equal(BigInt(result.finished.outputTokens), model.output, `seed ${seed}`);
      assert.equal(result.finished.costUsd, model.cost, `seed ${seed}`);
      assert.equal(result.handed, model.handed, `seed ${seed}`);
      stats.handed += model.handed;

      // Once every open call has ended, nothing is listed as running any more.
      let closed = turn;
      for (const call of turn.open) {
        closed = frozen(applyStep(closed, { id: call.id, phase: 'end', label: call.label, ok: true }));
      }
      assert.deepEqual(closed.open, [], `seed ${seed}`);
      assert.equal(
        closed.steps.some((entry) => entry.status === 'running'),
        false,
        `seed ${seed}`,
      );
      assert.equal(
        closed.totals.steps,
        model.steps,
        `seed ${seed}: an end of a known call counted as a step`,
      );
    }
    // The property means little unless the streams meet the cases the contract had to decide.
    assert.ok(stats.events > 15_000, `only ${stats.events} events`);
    assert.ok(stats.narrations > 1500, `only ${stats.narrations} narrations`);
    assert.ok(stats.startsWithoutText > 1000, `only ${stats.startsWithoutText} starts without text`);
    assert.ok(stats.repeatedStarts > 500, `only ${stats.repeatedStarts} repeated starts`);
    assert.ok(stats.unknownEnds > 1000, `only ${stats.unknownEnds} ends without a known start`);
    assert.ok(stats.listedAgain > 100, `only ${stats.listedAgain} steps listed again`);
    assert.ok(stats.forgotten > 100, `only ${stats.forgotten} calls forgotten`);
    assert.ok(stats.notesCut > 50, `only ${stats.notesCut} notes cut`);
    assert.ok(stats.handed > 200, `only ${stats.handed} messages handed over while a turn ran`);
  });

  it('keep the end of the text, and say how much went, through 40 seeded streams of long text', () => {
    const stats = newStats();
    for (let seed = 1; seed <= 40; seed += 1) {
      const roll = dice(seed * 7919);
      const model = newModel();
      let turn = frozen(startTurn(T0));
      for (let index = roll.int(8, 24); index > 0; index -= 1) {
        const where = `seed ${seed}, event ${index} from the end`;
        turn = frozen(step(roll, { turn, model }, stats, true));
        assertBounds(turn, where);
        assertFollows(turn, model, where);
        assertText(turn, model, where, stats);
        if (turn.dropped > 0) stats.dropped += 1;
      }
    }
    assert.ok(stats.dropped > 100, `text was dropped in only ${stats.dropped} states`);
    assert.ok(stats.pairsSpared > 5, `a cut fell inside a surrogate pair only ${stats.pairsSpared} times`);
  });

  /** Times a broken clock or a careless caller could hand over. */
  const ODD_TIMES = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -1,
    T0 - 5000,
    2 ** 60,
  ];

  it('account for every wait and all time away once, through 300 seeded histories on a steady clock', () => {
    let waits = 0;
    let awayWhileWaiting = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed * 104_729);
      let turn = frozen(startTurn(T0));
      let now = T0;
      let uncounted = 0;
      let wait: { since: number; away: number } | undefined;
      for (let index = roll.int(5, 60); index > 0; index -= 1) {
        now += roll.int(0, 90_000);
        const kind = roll.int(1, 10);
        if (kind <= 3) {
          turn = frozen(beginWait(turn, now));
          wait ??= { since: now, away: 0 };
        } else if (kind <= 6) {
          turn = frozen(endWait(turn, now));
          if (wait !== undefined) {
            uncounted += Math.max(now - wait.since, wait.away);
            waits += 1;
          }
          wait = undefined;
        } else if (kind <= 8) {
          const away = roll.pick([
            roll.int(1, 400_000),
            roll.int(1, 3000),
            0,
            -roll.int(1, 9000),
            Number.NaN,
          ]);
          turn = frozen(addAway(turn, away));
          if (away > 0 && wait !== undefined) {
            wait.away += away;
            awayWhileWaiting += 1;
          } else if (away > 0) {
            uncounted += away;
          }
        } else {
          turn = frozen(applyText(turn, someText(roll)));
        }
        const where = `seed ${seed}, event ${index} from the end`;
        for (const at of [now, now + roll.int(0, 500_000)]) {
          const waited = wait === undefined ? 0 : Math.max(at - wait.since, wait.away);
          assert.equal(workedMs(turn, at), Math.max(0, at - T0 - uncounted - waited), where);
          assert.equal(elapsedMs(turn, at), at - T0, where);
          assert.equal(finishTurn(turn, 'completed', at).finished.durationMs, at - T0, where);
        }
        assert.equal(Object.hasOwn(turn, 'waitingSince'), wait !== undefined, where);
        assertBounds(turn, where);
      }
    }
    assert.ok(waits > 800, `only ${waits} waits`);
    assert.ok(awayWhileWaiting > 200, `the machine was away during a wait only ${awayWhileWaiting} times`);
  });

  it('never give less than zero or more than the wall time, through 300 seeded histories on a broken clock', () => {
    let awayAtTheLargest = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed * 15_485_863);
      const time = (): number => (roll.chance(0.3) ? roll.pick(ODD_TIMES) : T0 + roll.int(-50_000, 500_000));
      let turn = frozen(startTurn(roll.chance(0.1) ? roll.pick(ODD_TIMES) : T0));
      let waiting = false;
      for (let index = roll.int(5, 60); index > 0; index -= 1) {
        const where = `seed ${seed}, event ${index} from the end`;
        const before = turn;
        const kind = roll.int(1, 3);
        if (kind === 1) {
          turn = frozen(
            beginWait(turn, roll.chance(0.1) ? untyped(roll.pick([undefined, null, '5'])) : time()),
          );
          waiting = true;
        } else if (kind === 2) {
          turn = frozen(
            endWait(turn, roll.chance(0.1) ? untyped(roll.pick([undefined, null, '5'])) : time()),
          );
          waiting = false;
        } else {
          const away = roll.pick([roll.int(-1000, 400_000), Number.MAX_VALUE, ...ODD_TIMES]);
          turn = frozen(addAway(turn, away));
          const full = before.uncountedMs === Number.MAX_VALUE;
          if (full && away > 0 && Number.isFinite(away)) awayAtTheLargest += 1;
        }
        assertNoCopy(before, turn, where);
        assert.equal(Object.hasOwn(turn, 'waitingSince'), waiting, where);
        assertBounds(turn, where);
        for (const at of [time(), time(), T0 + 1, untyped<number>(undefined)]) {
          const worked = workedMs(turn, at);
          const elapsed = elapsedMs(turn, at);
          assert.ok(Number.isFinite(elapsed) && elapsed >= 0, `${where}: elapsed ${elapsed} at ${at}`);
          assert.ok(
            Number.isFinite(worked) && worked >= 0 && worked <= elapsed,
            `${where}: ${worked} at ${at}`,
          );
          assert.equal(finishTurn(turn, 'failed', at).finished.durationMs, elapsed, where);
        }
      }
    }
    assert.ok(
      awayAtTheLargest > 100,
      `time away met an uncounted time that could not grow only ${awayAtTheLargest} times`,
    );
  });

  it('count as work exactly the time the machine was awake with no request open, through 300 seeded histories of work, waits and sleep', () => {
    let sleptWaiting = 0;
    let sleptWorking = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed * 2_750_159);
      let now = T0;
      let turn = frozen(startTurn(now));
      let waiting = false;
      /** Added up millisecond by millisecond as the machine works, not worked out from the waits. */
      let worked = 0;
      for (let index = roll.int(5, 60); index > 0; index -= 1) {
        const awake = roll.int(0, 120_000);
        now += awake;
        if (!waiting) worked += awake;
        const kind = roll.int(1, 10);
        if (kind <= 3) {
          turn = frozen(beginWait(turn, now));
          waiting = true;
        } else if (kind <= 6) {
          turn = frozen(endWait(turn, now));
          waiting = false;
        } else if (kind <= 9) {
          // The machine sleeps, and the turn hears of it before anything else happens.
          const asleep = roll.int(60_000, 7_200_000);
          now += asleep;
          turn = frozen(addAway(turn, asleep));
          if (waiting) sleptWaiting += 1;
          else sleptWorking += 1;
        }
        const where = `seed ${seed}, event ${index} from the end`;
        const later = roll.int(0, 50_000);
        assert.equal(workedMs(turn, now), worked, where);
        assert.equal(workedMs(turn, now + later), worked + (waiting ? 0 : later), where);
        assert.equal(elapsedMs(turn, now), now - T0, where);
      }
    }
    assert.ok(sleptWaiting > 500, `the machine slept during a wait only ${sleptWaiting} times`);
    assert.ok(sleptWorking > 500, `the machine slept at work only ${sleptWorking} times`);
  });
});
