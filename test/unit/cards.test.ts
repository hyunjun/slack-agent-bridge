import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cardProblem, FILE_NAME_LIMIT, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import type { Button, Card, Outgoing } from '../../src/core/types.ts';
import { CARD_LIMITS, MARKDOWN_LIMIT } from '../../src/core/types.ts';

// ----------------------------------------------------------------------------- fixtures and helpers

const long = (length: number): string => 'x'.repeat(length);

/** Build values the types forbid, the way a damaged state file or a careless caller could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

type Confirm = NonNullable<Button['confirm']>;

const CONFIRM: Confirm = {
  title: 'Switch to auto?',
  text: 'Edits will not ask.',
  confirm: 'Switch',
  deny: 'Cancel',
};

function card(over: Partial<Card> = {}): Card {
  return { fallback: 'approval needed', lines: ['line one'], ...over };
}

function button(over: Partial<Button> = {}): Button {
  return { actionId: 'approval.approve', value: 'appr_0000000001', label: 'Approve', ...over };
}

/** `count` buttons that differ in their action id only. */
function buttons(count: number): Button[] {
  return Array.from({ length: count }, (_, index) => button({ actionId: `action.${index + 1}` }));
}

function withButton(over: Partial<Button>): Card {
  return card({ buttons: [button(over)] });
}

function withConfirm(over: Partial<Confirm>): Card {
  return withButton({ confirm: { ...CONFIRM, ...over } });
}

/** A card whose last button, the one at `CARD_LIMITS.buttons`, is the one under test. */
function withLastButton(over: Partial<Button>): Card {
  return card({ buttons: [...buttons(CARD_LIMITS.buttons - 1), button(over)] });
}

function asMessage(content: Card): Outgoing {
  return { kind: 'card', card: content };
}

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

function tooLong(what: string, limit: number): string {
  return `${what} has ${limit + 1} characters (limit ${limit})`;
}

/** What is reported for a card whose header, lines and code hold `size` characters together. */
function tooLarge(size: number): string {
  return `card header, lines and code have ${size} characters together (limit ${CARD_LIMITS.totalLength})`;
}

/** As many lines as it takes to hold `size` characters of `fill`, each as long as a line may be but the last. */
function linesOf(size: number, fill: string = 'x'): string[] {
  const lines: string[] = [];
  for (let left = size; left > 0; left -= CARD_LIMITS.lineLength) {
    lines.push(fill.repeat(Math.min(left, CARD_LIMITS.lineLength)));
  }
  return lines;
}

/** A card whose code and lines hold `size` characters together, each part within its own limit. */
function cardOfCodeAndLines(size: number): Card {
  const code = long(Math.min(size, CARD_LIMITS.codeLength));
  return card({ lines: linesOf(size - code.length), code });
}

/** A card without code whose header and lines hold `size` characters together; its last lines are blank. */
function cardOfHeaderAndLines(size: number): Card {
  const header = long(Math.min(size, CARD_LIMITS.headerLength));
  const blank = Math.min(size - header.length, 2 * CARD_LIMITS.lineLength);
  return card({ header, lines: [...linesOf(size - header.length - blank), ...linesOf(blank, ' ')] });
}

// ----------------------------------------------------------------------------- limits

type LimitName = keyof typeof CARD_LIMITS | 'markdown';

type Boundary = {
  /** What is counted. */
  name: string;
  /** The limit that counts it. */
  key: LimitName;
  /** The problem of a message in which the counted thing has `size`. */
  problemAt(size: number): string | undefined;
  /** What is reported one over the limit. */
  over: string;
};

function limitOf(key: LimitName): number {
  return key === 'markdown' ? MARKDOWN_LIMIT : CARD_LIMITS[key];
}

const boundaries: Boundary[] = [
  {
    name: 'the characters of Markdown',
    key: 'markdown',
    problemAt: (size) => outgoingProblem(markdown(long(size))),
    over: tooLong('markdown text', MARKDOWN_LIMIT),
  },
  {
    name: 'the characters of the fallback',
    key: 'fallbackLength',
    problemAt: (size) => cardProblem(card({ fallback: long(size) })),
    over: tooLong('card fallback', CARD_LIMITS.fallbackLength),
  },
  {
    name: 'the characters of the header',
    key: 'headerLength',
    problemAt: (size) => cardProblem(card({ header: long(size) })),
    over: tooLong('card header', CARD_LIMITS.headerLength),
  },
  {
    name: 'the lines of a card',
    key: 'lines',
    problemAt: (size) => cardProblem(card({ lines: Array.from({ length: size }, (_, i) => `line ${i}`) })),
    over: `card has ${CARD_LIMITS.lines + 1} lines (limit ${CARD_LIMITS.lines})`,
  },
  {
    name: 'the lines of a card, blank ones included',
    key: 'lines',
    problemAt: (size) => cardProblem(card({ lines: Array.from({ length: size }, () => '') })),
    over: `card has ${CARD_LIMITS.lines + 1} lines (limit ${CARD_LIMITS.lines})`,
  },
  {
    name: 'the characters of the first line',
    key: 'lineLength',
    problemAt: (size) => cardProblem(card({ lines: [long(size), 'short'] })),
    over: tooLong('card line 1', CARD_LIMITS.lineLength),
  },
  {
    name: 'the characters of the last line a card may have',
    key: 'lineLength',
    problemAt: (size) =>
      cardProblem(
        card({ lines: [...Array.from({ length: CARD_LIMITS.lines - 1 }, () => 'short'), long(size)] }),
      ),
    over: tooLong(`card line ${CARD_LIMITS.lines}`, CARD_LIMITS.lineLength),
  },
  {
    name: 'the characters of the code',
    key: 'codeLength',
    problemAt: (size) => cardProblem(card({ code: long(size) })),
    over: tooLong('card code', CARD_LIMITS.codeLength),
  },
  {
    name: 'the characters of code and lines together',
    key: 'totalLength',
    problemAt: (size) => cardProblem(cardOfCodeAndLines(size)),
    over: tooLarge(CARD_LIMITS.totalLength + 1),
  },
  {
    name: 'the characters of header and lines together, blank lines included',
    key: 'totalLength',
    problemAt: (size) => cardProblem(cardOfHeaderAndLines(size)),
    over: tooLarge(CARD_LIMITS.totalLength + 1),
  },
  {
    name: 'the buttons of a card',
    key: 'buttons',
    problemAt: (size) => cardProblem(card({ buttons: buttons(size) })),
    over: `card has ${CARD_LIMITS.buttons + 1} buttons (limit ${CARD_LIMITS.buttons})`,
  },
  {
    name: 'the characters of an action id',
    key: 'actionIdLength',
    problemAt: (size) => cardProblem(withButton({ actionId: long(size) })),
    over: tooLong('button 1 actionId', CARD_LIMITS.actionIdLength),
  },
  {
    name: 'the characters of the action id of the last button',
    key: 'actionIdLength',
    problemAt: (size) => cardProblem(withLastButton({ actionId: long(size) })),
    over: tooLong(`button ${CARD_LIMITS.buttons} actionId`, CARD_LIMITS.actionIdLength),
  },
  {
    name: 'the characters of a button value',
    key: 'buttonValueLength',
    problemAt: (size) => cardProblem(withButton({ value: long(size) })),
    over: tooLong('button 1 value', CARD_LIMITS.buttonValueLength),
  },
  {
    name: 'the characters of the value of the last button',
    key: 'buttonValueLength',
    problemAt: (size) => cardProblem(withLastButton({ value: long(size) })),
    over: tooLong(`button ${CARD_LIMITS.buttons} value`, CARD_LIMITS.buttonValueLength),
  },
  {
    name: 'the characters of a confirm title',
    key: 'confirmTitleLength',
    problemAt: (size) => cardProblem(withConfirm({ title: long(size) })),
    over: tooLong('button 1 confirm title', CARD_LIMITS.confirmTitleLength),
  },
  {
    name: 'the characters of a confirm text',
    key: 'confirmTextLength',
    problemAt: (size) => cardProblem(withConfirm({ text: long(size) })),
    over: tooLong('button 1 confirm text', CARD_LIMITS.confirmTextLength),
  },
  {
    name: 'the characters of the button that confirms',
    key: 'confirmButtonLength',
    problemAt: (size) => cardProblem(withConfirm({ confirm: long(size) })),
    over: tooLong('button 1 confirm button', CARD_LIMITS.confirmButtonLength),
  },
  {
    name: 'the characters of the button that denies',
    key: 'confirmButtonLength',
    problemAt: (size) => cardProblem(withConfirm({ deny: long(size) })),
    over: tooLong('button 1 deny button', CARD_LIMITS.confirmButtonLength),
  },
];

describe('limits', () => {
  for (const { name, key, problemAt, over } of boundaries) {
    const limit = limitOf(key);

    it(`${name}: up to ${limit} fit, and not one more`, () => {
      assert.equal(problemAt(limit - 1), undefined, `one under the limit: ${limit - 1}`);
      assert.equal(problemAt(limit), undefined, `exactly the limit: ${limit}`);
      assert.equal(problemAt(limit + 1), over, `one over the limit: ${limit + 1}`);
      assert.notEqual(problemAt(limit * 3), undefined, `far over the limit: ${limit * 3}`);
    });
  }

  it('has a boundary case for every limit there is', () => {
    const covered = new Set<string>(boundaries.map((boundary) => boundary.key));
    for (const key of [...Object.keys(CARD_LIMITS), 'markdown']) {
      assert.ok(covered.has(key), `no boundary case for ${key}`);
    }
  });

  it('accepts a card that sits exactly on every limit at once', () => {
    // Forty full lines are far more than a card holds in all. One line is full, and the others
    // share what the header, the code and that line leave of the total.
    const left =
      CARD_LIMITS.totalLength - CARD_LIMITS.headerLength - CARD_LIMITS.codeLength - CARD_LIMITS.lineLength;
    const others = CARD_LIMITS.lines - 1;
    const share = Math.floor(left / others);
    const lines = [
      long(CARD_LIMITS.lineLength),
      long(left - share * (others - 1)),
      ...Array.from({ length: others - 1 }, () => long(share)),
    ];
    assert.equal(lines.length, CARD_LIMITS.lines);
    assert.ok(share > 0, 'every line holds something');

    const full = card({
      fallback: long(CARD_LIMITS.fallbackLength),
      header: long(CARD_LIMITS.headerLength),
      lines,
      code: long(CARD_LIMITS.codeLength),
      buttons: Array.from({ length: CARD_LIMITS.buttons }, (_, index) =>
        button({
          // An id of its own for every button, each as long as an id may be.
          actionId: long(CARD_LIMITS.actionIdLength - String(index).length) + index,
          value: long(CARD_LIMITS.buttonValueLength),
          confirm: {
            title: long(CARD_LIMITS.confirmTitleLength),
            text: long(CARD_LIMITS.confirmTextLength),
            confirm: long(CARD_LIMITS.confirmButtonLength),
            deny: long(CARD_LIMITS.confirmButtonLength),
          },
        }),
      ),
    });
    assert.equal(cardProblem(full), undefined);
    assert.equal(outgoingProblem(asMessage(full)), undefined);

    // The fallback and the buttons are not part of the total; one more character in a line is.
    const over = tooLarge(CARD_LIMITS.totalLength + 1);
    assert.equal(cardProblem({ ...full, lines: [...lines.slice(0, -1), long(share + 1)] }), over);
    assert.equal(
      cardProblem({ ...full, lines: [...lines, ''] }),
      `card has ${CARD_LIMITS.lines + 1} lines (limit ${CARD_LIMITS.lines})`,
    );
  });

  it('holds 25 buttons, which is what one actions block of the chat service holds, each with an action id of its own', () => {
    assert.equal(CARD_LIMITS.buttons, 25);
    // The card that asks for a project on a machine with many: a button for each, and one that cancels.
    const choose = Array.from({ length: 24 }, (_, place) =>
      button({ actionId: `project.choose.${place}`, value: 'choice_0000000001', label: `p-${place + 1}` }),
    );
    const cancel = button({ actionId: 'project.cancel', value: 'choice_0000000001', label: '취소' });
    assert.equal(cardProblem(card({ buttons: [...choose, cancel] })), undefined);
    assert.equal(outgoingProblem(asMessage(card({ buttons: [...choose, cancel] }))), undefined);
    assert.equal(
      cardProblem(card({ buttons: [...choose, button({ actionId: 'project.choose.24' }), cancel] })),
      'card has 26 buttons (limit 25)',
    );
    // Two buttons of one card that name the same project cannot be told apart by a click.
    assert.equal(
      cardProblem(
        card({ buttons: [...choose.slice(0, 23), button({ actionId: 'project.choose.0' }), cancel] }),
      ),
      'button 24 repeats actionId project.choose.0',
    );
  });

  it('counts a card of forty full lines as too large, though none of its lines is too long', () => {
    const lines = Array.from({ length: CARD_LIMITS.lines }, () => long(CARD_LIMITS.lineLength));
    assert.equal(cardProblem(card({ lines })), tooLarge(CARD_LIMITS.lines * CARD_LIMITS.lineLength));
    assert.equal(cardProblem(card({ lines: lines.slice(0, 5) })), undefined, 'five such lines fit');
    assert.equal(cardProblem(card({ lines: lines.slice(0, 6) })), tooLarge(6 * CARD_LIMITS.lineLength));
  });

  it('counts characters as the length of the string', () => {
    // Two code units each, so half as many of them fill a line.
    const pairs = '🙂'.repeat(CARD_LIMITS.lineLength / 2);
    assert.equal(cardProblem(card({ lines: [pairs] })), undefined);
    assert.equal(
      cardProblem(card({ lines: [`${pairs}🙂`] })),
      `card line 1 has ${CARD_LIMITS.lineLength + 2} characters (limit ${CARD_LIMITS.lineLength})`,
    );
  });
});

// ----------------------------------------------------------------------------- what fits

describe('a message that fits', () => {
  const fitting: readonly (readonly [name: string, message: Outgoing])[] = [
    ['Markdown of one character', markdown('x')],
    ['a card with a fallback and no lines', asMessage(card({ lines: [] }))],
    ['a card with an empty header, which the adapter leaves out', asMessage(card({ header: '' }))],
    ['a card with an empty code, which the adapter leaves out', asMessage(card({ code: '' }))],
    ['a card with an empty line, which the adapter leaves out', asMessage(card({ lines: ['a', '', 'b'] }))],
    ['a card with a blank line', asMessage(card({ lines: [' \t'] }))],
    ['a card with a line that holds line breaks', asMessage(card({ lines: ['one\ntwo'] }))],
    ['a card with an empty list of buttons', asMessage(card({ buttons: [] }))],
    ['a card with one button', asMessage(withButton({}))],
    [
      'a button with a label of any length, which the adapter shortens',
      asMessage(withButton({ label: long(5000) })),
    ],
    ['a button with an empty value', asMessage(withButton({ value: '' }))],
    ['a primary button', asMessage(withButton({ style: 'primary' }))],
    ['a danger button', asMessage(withButton({ style: 'danger' }))],
    ['a button with a confirm dialog', asMessage(withConfirm({}))],
    ['two buttons with the same value and label', asMessage(card({ buttons: buttons(2) }))],
    ['a card with a field it does not know', asMessage(untyped({ ...card(), surprise: true }))],
  ];

  for (const [name, message] of fitting) {
    it(`finds no problem in ${name}`, () => {
      assert.equal(outgoingProblem(message), undefined);
      if (message.kind === 'card') assert.equal(cardProblem(message.card), undefined);
    });
  }
});

// ----------------------------------------------------------------------------- what does not fit

/** A message and the one problem it is refused for. */
type Refusal = readonly [name: string, message: unknown, problem: string];

const blanks: readonly (readonly [name: string, value: unknown])[] = [
  ['missing', undefined],
  ['empty', ''],
  ['blank', ' \n\t '],
  ['null', null],
  ['a number', 5],
  ['a list', ['text']],
  ['an object', { text: 'text' }],
];

/** Values that are not text, for a field that may be empty but must be a string. */
const notText: readonly (readonly [name: string, value: unknown])[] = [
  ['null', null],
  ['a number', 5],
  ['true', true],
  ['a list', ['text']],
  ['an object', { text: 'text' }],
];

const notAnObject: readonly (readonly [name: string, value: unknown])[] = [
  ['missing', undefined],
  ['null', null],
  ['a number', 5],
  ['text', 'text'],
  ['true', true],
];

const refusals: Refusal[] = [
  // ------------------------------------------------------------------ the message itself
  ...notAnObject.map(([name, value]): Refusal => [`a message that is ${name}`, value, 'message is missing']),
  ['a message without a kind', {}, 'message is of an unknown kind'],
  ['a message of a kind it does not know', { kind: 'file', text: 'x' }, 'message is of an unknown kind'],
  ['a message that is a list', [markdown('x')], 'message is of an unknown kind'],
  [
    'a message whose kind is spelled differently',
    { kind: 'Markdown', text: 'x' },
    'message is of an unknown kind',
  ],

  // ------------------------------------------------------------------ Markdown
  ...blanks.map(
    ([name, value]): Refusal => [
      `Markdown whose text is ${name}`,
      { kind: 'markdown', text: value },
      'markdown text is empty',
    ],
  ),

  // ------------------------------------------------------------------ the card
  ...notAnObject.map(
    ([name, value]): Refusal => [`a card that is ${name}`, { kind: 'card', card: value }, 'card is missing'],
  ),
  ['a card that is a list', asMessage(untyped([])), 'card fallback is empty'],
  ...blanks.map(
    ([name, value]): Refusal => [
      `a card whose fallback is ${name}`,
      asMessage(untyped({ ...card(), fallback: value })),
      'card fallback is empty',
    ],
  ),
  ...notText.map(
    ([name, value]): Refusal => [
      `a card whose header is ${name}`,
      asMessage(untyped({ ...card(), header: value })),
      'card header is not text',
    ],
  ),
  ...[...notAnObject, ['an object', { 0: 'line', length: 1 }] as const].map(
    ([name, value]): Refusal => [
      `a card whose lines are ${name}`,
      asMessage(untyped({ ...card(), lines: value })),
      'card lines are missing',
    ],
  ),
  ...[['missing', undefined] as const, ...notText].map(
    ([name, value]): Refusal => [
      `a card whose second line is ${name}`,
      asMessage(untyped({ ...card(), lines: ['first', value, 'third'] })),
      'card line 2 is not text',
    ],
  ),
  // The hole reads as a missing line, like every other line that is not text.
  [
    'a card whose lines have a hole',
    asMessage(untyped({ ...card(), lines: Object.assign(new Array(3), { 0: 'first', 2: 'third' }) })),
    'card line 2 is not text',
  ],
  ...notText.map(
    ([name, value]): Refusal => [
      `a card whose code is ${name}`,
      asMessage(untyped({ ...card(), code: value })),
      'card code is not text',
    ],
  ),
  ...[
    ['null', null] as const,
    ['a number', 5] as const,
    ['text', 'text'] as const,
    ['an object', { 0: button(), length: 1 }] as const,
  ].map(
    ([name, value]): Refusal => [
      `a card whose buttons are ${name}`,
      asMessage(untyped({ ...card(), buttons: value })),
      'card buttons are not a list',
    ],
  ),

  // ------------------------------------------------------------------ a button
  ...notAnObject.map(
    ([name, value]): Refusal => [
      `a button that is ${name}`,
      asMessage(untyped({ ...card(), buttons: [button({ actionId: 'first' }), value] })),
      'button 2 is not an object',
    ],
  ),
  ['a button that is a list', asMessage(untyped({ ...card(), buttons: [[]] })), 'button 1 actionId is empty'],
  ...blanks.map(
    ([name, value]): Refusal => [
      `a button whose action id is ${name}`,
      asMessage(withButton(untyped({ actionId: value }))),
      'button 1 actionId is empty',
    ],
  ),
  ...blanks.map(
    ([name, value]): Refusal => [
      `a button whose label is ${name}`,
      asMessage(withButton(untyped({ label: value }))),
      'button 1 label is empty',
    ],
  ),
  ...[['missing', undefined] as const, ...notText].map(
    ([name, value]): Refusal => [
      `a button whose value is ${name}`,
      asMessage(withButton(untyped({ value }))),
      'button 1 value is not text',
    ],
  ),
  ...[
    ['a word it does not know', 'default'] as const,
    ['empty', ''] as const,
    ['null', null] as const,
    ['a number', 1] as const,
    ['spelled with a capital', 'Primary'] as const,
  ].map(
    ([name, value]): Refusal => [
      `a button whose style is ${name}`,
      asMessage(withButton(untyped({ style: value }))),
      'button 1 has an unknown style',
    ],
  ),
  [
    'two buttons with the same action id',
    asMessage(card({ buttons: [button({ value: 'ask' }), button({ value: 'auto' })] })),
    'button 2 repeats actionId approval.approve',
  ],
  [
    'a third button that repeats the action id of the first',
    asMessage(card({ buttons: [button(), button({ actionId: 'approval.deny' }), button()] })),
    'button 3 repeats actionId approval.approve',
  ],

  // ------------------------------------------------------------------ a confirm dialog
  ...[
    ['null', null] as const,
    ['a number', 5] as const,
    ['text', 'yes'] as const,
    ['true', true] as const,
  ].map(
    ([name, value]): Refusal => [
      `a confirm dialog that is ${name}`,
      asMessage(withButton(untyped({ confirm: value }))),
      'button 1 confirm dialog is not an object',
    ],
  ),
  [
    'a confirm dialog that is a list',
    asMessage(withButton(untyped({ confirm: [] }))),
    'button 1 confirm title is empty',
  ],
  [
    'a confirm dialog without parts',
    asMessage(withButton(untyped({ confirm: {} }))),
    'button 1 confirm title is empty',
  ],
  ...blanks.flatMap(([name, value]): Refusal[] => [
    [
      `a confirm title that is ${name}`,
      asMessage(withConfirm(untyped({ title: value }))),
      'button 1 confirm title is empty',
    ],
    [
      `a confirm text that is ${name}`,
      asMessage(withConfirm(untyped({ text: value }))),
      'button 1 confirm text is empty',
    ],
    [
      `a button that confirms and is ${name}`,
      asMessage(withConfirm(untyped({ confirm: value }))),
      'button 1 confirm button is empty',
    ],
    [
      `a button that denies and is ${name}`,
      asMessage(withConfirm(untyped({ deny: value }))),
      'button 1 deny button is empty',
    ],
  ]),
];

describe('a message that does not fit', () => {
  for (const [name, message, problem] of refusals) {
    it(`refuses ${name}`, () => {
      assert.equal(outgoingProblem(untyped(message)), problem);
    });
  }

  it('judges a card alone exactly as the same card inside a message', () => {
    let cards = 0;
    for (const [name, message, problem] of refusals) {
      if (typeof message !== 'object' || message === null || !('card' in message)) continue;
      assert.equal(cardProblem(untyped(message.card)), problem, name);
      cards += 1;
    }
    assert.ok(cards > 50, `only ${cards} of the refused messages are cards`);
  });
});

// ----------------------------------------------------------------------------- the order of problems

describe('the first problem', () => {
  it('is reported in a fixed order when a card has several', () => {
    const overLine = CARD_LIMITS.lineLength + 1;
    /** Lines that are as long as a line may be: no problem each, too much for one card together. */
    const fullLines = [10, 11, 12, 13, 14, 15];
    const shortLine = (index: number): string => `line ${index + 1}`;
    const broken = {
      fallback: ' ',
      header: long(CARD_LIMITS.headerLength + 1),
      lines: Array.from({ length: CARD_LIMITS.lines + 1 }, (_, index) => {
        if (index === 1 || index === 6) return long(overLine);
        return fullLines.includes(index) ? long(CARD_LIMITS.lineLength) : shortLine(index);
      }),
      code: long(CARD_LIMITS.codeLength + 1),
      buttons: [
        {
          actionId: '',
          label: '',
          value: long(CARD_LIMITS.buttonValueLength + 1),
          style: 'loud',
          confirm: {
            title: '',
            text: long(CARD_LIMITS.confirmTextLength + 1),
            confirm: '',
            deny: long(CARD_LIMITS.confirmButtonLength + 1),
          },
        },
        { actionId: long(CARD_LIMITS.actionIdLength + 1), label: 'Deny', value: 'appr_0000000001' },
        { actionId: 'approval.auto', label: '', value: 'appr_0000000001' },
        ...buttons(CARD_LIMITS.buttons - 2),
      ],
    };
    const [first, second, third] = broken.buttons;
    assert.ok(first && second && third);
    const dialog = first.confirm;
    assert.ok(dialog);

    /** What header, lines and code hold together once each of them is repaired and the full lines are still there. */
    const sizeWithFullLines =
      'Approval'.length +
      'npm test'.length +
      Array.from({ length: CARD_LIMITS.lines }, (_, index) =>
        fullLines.includes(index) ? CARD_LIMITS.lineLength : shortLine(index).length,
      ).reduce((sum, length) => sum + length, 0);

    /** Each problem in the order it must surface, with the repair that makes room for the next. */
    const steps: readonly (readonly [problem: string, repair: () => void])[] = [
      ['card fallback is empty', () => (broken.fallback = long(CARD_LIMITS.fallbackLength + 1))],
      [tooLong('card fallback', CARD_LIMITS.fallbackLength), () => (broken.fallback = 'approval needed')],
      [tooLong('card header', CARD_LIMITS.headerLength), () => (broken.header = 'Approval')],
      [`card has ${CARD_LIMITS.lines + 1} lines (limit ${CARD_LIMITS.lines})`, () => broken.lines.pop()],
      [tooLong('card line 2', CARD_LIMITS.lineLength), () => (broken.lines[1] = shortLine(1))],
      [tooLong('card line 7', CARD_LIMITS.lineLength), () => (broken.lines[6] = shortLine(6))],
      [tooLong('card code', CARD_LIMITS.codeLength), () => (broken.code = 'npm test')],
      [
        tooLarge(sizeWithFullLines),
        () => {
          for (const index of fullLines) broken.lines[index] = shortLine(index);
        },
      ],
      [
        `card has ${CARD_LIMITS.buttons + 1} buttons (limit ${CARD_LIMITS.buttons})`,
        () => broken.buttons.pop(),
      ],
      ['button 1 actionId is empty', () => (first.actionId = 'approval.approve')],
      ['button 1 label is empty', () => (first.label = 'Approve')],
      [tooLong('button 1 value', CARD_LIMITS.buttonValueLength), () => (first.value = 'appr_0000000001')],
      ['button 1 has an unknown style', () => (first.style = 'primary')],
      ['button 1 confirm title is empty', () => (dialog.title = CONFIRM.title)],
      [tooLong('button 1 confirm text', CARD_LIMITS.confirmTextLength), () => (dialog.text = CONFIRM.text)],
      ['button 1 confirm button is empty', () => (dialog.confirm = CONFIRM.confirm)],
      [tooLong('button 1 deny button', CARD_LIMITS.confirmButtonLength), () => (dialog.deny = CONFIRM.deny)],
      [
        tooLong('button 2 actionId', CARD_LIMITS.actionIdLength),
        () => (second.actionId = 'approval.approve'),
      ],
      ['button 2 repeats actionId approval.approve', () => (second.actionId = 'approval.deny')],
      ['button 3 label is empty', () => (third.label = 'Approve, then automatic')],
    ];

    for (const [problem, repair] of steps) {
      assert.equal(cardProblem(untyped(broken)), problem);
      assert.equal(outgoingProblem(untyped({ kind: 'card', card: broken })), problem);
      repair();
    }
    assert.equal(cardProblem(untyped(broken)), undefined, 'nothing is left to repair');
  });

  it('does not depend on the order in which the fields of a card were written', () => {
    const forwards = { fallback: '', header: long(500), lines: 'none', code: 5, buttons: 'none' };
    const backwards = { buttons: 'none', code: 5, lines: 'none', header: long(500), fallback: '' };
    assert.equal(cardProblem(untyped(forwards)), 'card fallback is empty');
    assert.equal(cardProblem(untyped(backwards)), 'card fallback is empty');

    const laterForwards = { fallback: 'x', header: 'x', lines: 'none', code: 5, buttons: 'none' };
    const laterBackwards = { buttons: 'none', code: 5, lines: 'none', header: 'x', fallback: 'x' };
    assert.equal(cardProblem(untyped(laterForwards)), 'card lines are missing');
    assert.equal(cardProblem(untyped(laterBackwards)), 'card lines are missing');
  });

  it('reports an earlier problem before it reads a field that cannot be read', () => {
    const blankFallback = {
      fallback: ' ',
      lines: [],
      get buttons(): Button[] {
        throw new Error('this field cannot be read');
      },
    };
    assert.equal(cardProblem(untyped(blankFallback)), 'card fallback is empty');

    const nothingElseWrong = {
      fallback: 'approval needed',
      lines: ['line one'],
      get buttons(): Button[] {
        throw new Error('this field cannot be read');
      },
    };
    assert.equal(cardProblem(untyped(nothingElseWrong)), 'card cannot be read');
  });

  it('is the same however often the same message is judged, and judging changes nothing', () => {
    for (const [name, message, problem] of refusals) {
      const before = JSON.stringify(message);
      assert.equal(outgoingProblem(untyped(message)), problem, name);
      assert.equal(outgoingProblem(untyped(message)), problem, `${name}, judged again`);
      assert.equal(JSON.stringify(message), before, `${name} was changed`);
    }
  });
});

// ----------------------------------------------------------------------------- malformed input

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
    5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    10n,
    '',
    ' ',
    'text',
    long(100_000),
    '\uD83D',
    Symbol('strange'),
    () => 'text',
    [],
    [null],
    ['text'],
    [[]],
    new Array(3),
    Array.from({ length: 1000 }, () => 'line'),
    {},
    { length: 3 },
    { kind: 'card' },
    { kind: 'markdown' },
    Object.create(null),
    new Date(0),
    /x/,
    new Map([['fallback', 'x']]),
    new Set(['x']),
    new String('text'),
    new Error('boom'),
    unreadable(),
  ];
}

/** Every place of a card message, each as a function that builds the message with `value` in that place. */
const places: readonly (readonly [name: string, put: (value: unknown) => unknown])[] = [
  ['the message', (value) => value],
  ['the kind', (value) => ({ kind: value, text: 'x', card: card() })],
  ['the Markdown text', (value) => ({ kind: 'markdown', text: value })],
  ['the card', (value) => ({ kind: 'card', card: value })],
  ['the fallback', (value) => asMessage(untyped({ ...card(), fallback: value }))],
  ['the header', (value) => asMessage(untyped({ ...card(), header: value }))],
  ['the lines', (value) => asMessage(untyped({ ...card(), lines: value }))],
  ['a line', (value) => asMessage(untyped({ ...card(), lines: ['first', value] }))],
  ['the code', (value) => asMessage(untyped({ ...card(), code: value }))],
  ['the buttons', (value) => asMessage(untyped({ ...card(), buttons: value }))],
  ['a button', (value) => asMessage(untyped({ ...card(), buttons: [button(), value] }))],
  ['an action id', (value) => asMessage(withButton(untyped({ actionId: value })))],
  ['a label', (value) => asMessage(withButton(untyped({ label: value })))],
  ['a value', (value) => asMessage(withButton(untyped({ value })))],
  ['a style', (value) => asMessage(withButton(untyped({ style: value })))],
  ['a confirm dialog', (value) => asMessage(withButton(untyped({ confirm: value })))],
  ['a confirm title', (value) => asMessage(withConfirm(untyped({ title: value })))],
  ['a confirm text', (value) => asMessage(withConfirm(untyped({ text: value })))],
  ['a button that confirms', (value) => asMessage(withConfirm(untyped({ confirm: value })))],
  ['a button that denies', (value) => asMessage(withConfirm(untyped({ deny: value })))],
];

/** A name for a value in a failure message. Reading the name of an unreadable object fails too. */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return `a string of ${value.length} characters`;
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return 'an object that cannot be read';
  }
}

describe('malformed input', () => {
  for (const [name, put] of places) {
    it(`never throws over what ${name} holds, and answers with a problem or with none`, () => {
      for (const value of strangeValues()) {
        const label = `${name} holding ${describeValue(value)}`;
        let problem: string | undefined;
        assert.doesNotThrow(() => {
          problem = outgoingProblem(untyped(put(value)));
        }, label);
        assert.ok(problem === undefined || (typeof problem === 'string' && problem !== ''), label);
        assert.equal(outgoingProblem(untyped(put(value))), problem, `${label}, judged again`);
      }
    });
  }

  it('never throws over a card handed to it directly', () => {
    for (const value of strangeValues()) {
      const label = describeValue(value);
      let problem: string | undefined;
      assert.doesNotThrow(() => {
        problem = cardProblem(untyped(value));
      }, label);
      assert.equal(typeof problem, 'string', `${label} is no card, so it has a problem`);
    }
  });

  it('reports a message or a card whose fields cannot be read', () => {
    assert.equal(outgoingProblem(untyped(unreadable())), 'message cannot be read');
    assert.equal(cardProblem(untyped(unreadable())), 'card cannot be read');
    assert.equal(outgoingProblem(untyped({ kind: 'card', card: unreadable() })), 'card cannot be read');
    assert.equal(cardProblem(untyped({ ...card(), buttons: [unreadable()] })), 'card cannot be read');
    assert.equal(
      cardProblem(untyped({ ...card(), buttons: [{ ...button(), confirm: unreadable() }] })),
      'card cannot be read',
    );

    const failing = {
      get fallback(): string {
        throw new Error('this field cannot be read');
      },
      lines: [],
    };
    assert.equal(cardProblem(untyped(failing)), 'card cannot be read');
  });

  it('does not take a value for text because it can be turned into text', () => {
    const wordy = { toString: () => 'approval needed', trim: () => 'approval needed', length: 15 };
    assert.equal(cardProblem(untyped({ ...card(), fallback: wordy })), 'card fallback is empty');
    assert.equal(cardProblem(untyped({ ...card(), header: wordy })), 'card header is not text');
    assert.equal(cardProblem(untyped({ ...card(), lines: [wordy] })), 'card line 1 is not text');
    assert.equal(cardProblem(untyped({ ...card(), code: wordy })), 'card code is not text');
    assert.equal(
      cardProblem(untyped({ ...card(), fallback: new String('approval needed') })),
      'card fallback is empty',
    );
  });

  it('does not answer a name every object inherits with a problem of its own', () => {
    // A button whose action id is such a name is an ordinary button, and two of them still clash.
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal(cardProblem(withButton({ actionId: name })), undefined, name);
      assert.equal(
        cardProblem(card({ buttons: [button({ actionId: name }), button({ actionId: name })] })),
        `button 2 repeats actionId ${name}`,
      );
    }
  });
});

// ----------------------------------------------------------------------------- files

type FileToShare = Parameters<typeof fileProblem>[0];

function file(over: Partial<FileToShare> = {}): FileToShare {
  return { name: 'answer.md', content: '# Result', ...over };
}

const BAD_CHARACTER = 'file name holds a path separator or a control character';

/**
 * Characters that control or break a line, written by their numbers so that none of them stands
 * in this file.
 */
const CONTROLS: readonly (readonly [name: string, character: string])[] = [
  ['a line feed', '\n'],
  ['a carriage return', '\r'],
  ['a tab', '\t'],
  ['a NUL character', String.fromCodePoint(0x00)],
  ['an escape character', String.fromCodePoint(0x1b)],
  ['a delete character', String.fromCodePoint(0x7f)],
  ['a next-line character', String.fromCodePoint(0x85)],
  ['a control character of the upper range', String.fromCodePoint(0x9b)],
  ['a line separator', String.fromCodePoint(0x2028)],
  ['a paragraph separator', String.fromCodePoint(0x2029)],
];

/** One character of two code units. */
const TWO_UNITS = String.fromCodePoint(0x1f642);

describe('a file that can be shared', () => {
  const fitting: readonly (readonly [name: string, file: unknown])[] = [
    ['a file with a name and content', file()],
    ['a file with a title as well', file({ title: 'The whole answer' })],
    ['a file whose name is as long as a name may be', file({ name: long(FILE_NAME_LIMIT) })],
    ['a file whose name is one character', file({ name: 'a' })],
    ['a file whose name holds spaces, brackets and dots', file({ name: 'approval command (2).final.txt' })],
    ['a file whose name has a space at either end', file({ name: ' answer.md ' })],
    ['a file whose name starts with a dot', file({ name: '.gitignore' })],
    ['a file whose name has no ending', file({ name: 'answer' })],
    ['a file whose name is in another script', file({ name: `${String.fromCodePoint(0xb2f5, 0xbcc0)}.md` })],
    ['a file whose name holds signs that separate no path', file({ name: 'a:b*c?d|e<f>g"h.txt' })],
    ['a file whose content is one character', file({ content: 'x' })],
    ['a file whose content is white space only', file({ content: ' \n\t ' })],
    ['a file whose content is a hundred thousand characters', file({ content: long(100_000) })],
    ['a file whose content holds chat markup', file({ content: '<!channel> <@U0000000001>' })],
    ['a file whose content holds control characters', file({ content: `a${String.fromCodePoint(0x00)}b` })],
    ['a file whose title is empty', file({ title: '' })],
    ['a file whose title is very long', file({ title: long(5000) })],
    ['a file with a field it does not know', { ...file(), surprise: true }],
  ];

  for (const [name, candidate] of fitting) {
    it(`finds no problem in ${name}`, () => {
      assert.equal(fileProblem(untyped(candidate)), undefined);
    });
  }

  it(`accepts a name of up to ${FILE_NAME_LIMIT} characters, and not one more`, () => {
    assert.equal(fileProblem(file({ name: long(FILE_NAME_LIMIT - 1) })), undefined);
    assert.equal(fileProblem(file({ name: long(FILE_NAME_LIMIT) })), undefined);
    assert.equal(
      fileProblem(file({ name: long(FILE_NAME_LIMIT + 1) })),
      tooLong('file name', FILE_NAME_LIMIT),
    );
    assert.notEqual(fileProblem(file({ name: long(FILE_NAME_LIMIT * 3) })), undefined);
  });

  it('counts the characters of a name as the length of the string', () => {
    const pairs = TWO_UNITS.repeat((FILE_NAME_LIMIT - 1) / 2);
    assert.equal(fileProblem(file({ name: `${pairs}x` })), undefined);
    assert.equal(
      fileProblem(file({ name: `${pairs}${TWO_UNITS}` })),
      `file name has ${FILE_NAME_LIMIT + 1} characters (limit ${FILE_NAME_LIMIT})`,
    );
  });
});

/** A file and the one problem it is refused for. */
type FileRefusal = readonly [name: string, file: unknown, problem: string];

const fileRefusals: FileRefusal[] = [
  // ------------------------------------------------------------------ the file itself
  ...notAnObject.map(([name, value]): FileRefusal => [`a file that is ${name}`, value, 'file is missing']),
  ['a file that is a list', [], 'file name is empty'],
  ['a file without fields', {}, 'file name is empty'],

  // ------------------------------------------------------------------ the name
  ...blanks.map(
    ([name, value]): FileRefusal => [
      `a file whose name is ${name}`,
      { ...file(), name: value },
      'file name is empty',
    ],
  ),
  [
    'a name of nothing but spaces, however many',
    file({ name: ' '.repeat(FILE_NAME_LIMIT * 2) }),
    'file name is empty',
  ],
  [
    'a name that is one character too long',
    file({ name: long(FILE_NAME_LIMIT + 1) }),
    tooLong('file name', FILE_NAME_LIMIT),
  ],
  ['a name that is a path', file({ name: 'notes/answer.md' }), BAD_CHARACTER],
  ['a name that starts at the root', file({ name: '/answer.md' }), BAD_CHARACTER],
  ['a name that ends in a slash', file({ name: 'answer.md/' }), BAD_CHARACTER],
  ['a name that climbs out of its directory', file({ name: '../answer.md' }), BAD_CHARACTER],
  ['a name that is a slash and nothing else', file({ name: '/' }), BAD_CHARACTER],
  ['a name with a backslash', file({ name: 'notes\\answer.md' }), BAD_CHARACTER],
  ...CONTROLS.flatMap(([name, character]): FileRefusal[] => [
    [`a name with ${name} in it`, file({ name: `ans${character}wer.md` }), BAD_CHARACTER],
    [`a name that ends in ${name}`, file({ name: `answer.md${character}` }), BAD_CHARACTER],
  ]),

  // ------------------------------------------------------------------ the content
  ...[
    ['missing', undefined] as const,
    ['empty', ''] as const,
    ['null', null] as const,
    ['a number', 5] as const,
    ['true', true] as const,
    ['a list', ['text']] as const,
    ['an object', { text: 'text' }] as const,
  ].map(
    ([name, value]): FileRefusal => [
      `a file whose content is ${name}`,
      { ...file(), content: value },
      'file content is empty',
    ],
  ),

  // ------------------------------------------------------------------ the title
  ...notText.map(
    ([name, value]): FileRefusal => [
      `a file whose title is ${name}`,
      { ...file(), title: value },
      'file title is not text',
    ],
  ),
];

describe('a file that cannot be shared', () => {
  for (const [name, candidate, problem] of fileRefusals) {
    it(`refuses ${name}`, () => {
      assert.equal(fileProblem(untyped(candidate)), problem);
    });
  }

  it('reports the first problem in a fixed order when a file has several', () => {
    const broken: { name: unknown; content: unknown; title: unknown } = {
      name: ' \t',
      content: '',
      title: 5,
    };

    /** Each problem in the order it must surface, with the repair that makes room for the next. */
    const steps: readonly (readonly [problem: string, repair: () => void])[] = [
      ['file name is empty', () => (broken.name = `${long(FILE_NAME_LIMIT)}/`)],
      [tooLong('file name', FILE_NAME_LIMIT), () => (broken.name = 'notes/answer.md')],
      [BAD_CHARACTER, () => (broken.name = 'answer.md')],
      ['file content is empty', () => (broken.content = '# Result')],
      ['file title is not text', () => (broken.title = 'The whole answer')],
    ];
    for (const [problem, repair] of steps) {
      assert.equal(fileProblem(untyped(broken)), problem);
      repair();
    }
    assert.equal(fileProblem(untyped(broken)), undefined, 'nothing is left to repair');
  });

  it('does not depend on the order in which the fields of a file were written', () => {
    assert.equal(fileProblem(untyped({ name: '', content: '', title: 5 })), 'file name is empty');
    assert.equal(fileProblem(untyped({ title: 5, content: '', name: '' })), 'file name is empty');
    assert.equal(fileProblem(untyped({ title: 5, content: '', name: 'answer.md' })), 'file content is empty');
  });

  it('is the same however often the same file is judged, and judging changes nothing', () => {
    for (const [name, candidate, problem] of fileRefusals) {
      const before = JSON.stringify(candidate);
      assert.equal(fileProblem(untyped(candidate)), problem, name);
      assert.equal(fileProblem(untyped(candidate)), problem, `${name}, judged again`);
      assert.equal(JSON.stringify(candidate), before, `${name} was changed`);
    }
  });

  it('does not take a value for text because it can be turned into text', () => {
    const wordy = { toString: () => 'answer.md', trim: () => 'answer.md', length: 9 };
    assert.equal(fileProblem(untyped({ ...file(), name: wordy })), 'file name is empty');
    assert.equal(fileProblem(untyped({ ...file(), name: new String('answer.md') })), 'file name is empty');
    assert.equal(fileProblem(untyped({ ...file(), content: wordy })), 'file content is empty');
    assert.equal(fileProblem(untyped({ ...file(), title: wordy })), 'file title is not text');
  });
});

/** Every place of a file, each as a function that builds the file with `value` in that place. */
const filePlaces: readonly (readonly [name: string, put: (value: unknown) => unknown])[] = [
  ['the file', (value) => value],
  ['the name', (value) => ({ ...file(), name: value })],
  ['the content', (value) => ({ ...file(), content: value })],
  ['the title', (value) => ({ ...file(), title: value })],
];

describe('a malformed file', () => {
  for (const [name, put] of filePlaces) {
    it(`never throws over what ${name} holds, and answers with a problem or with none`, () => {
      for (const value of strangeValues()) {
        const label = `${name} holding ${describeValue(value)}`;
        let problem: string | undefined;
        assert.doesNotThrow(() => {
          problem = fileProblem(untyped(put(value)));
        }, label);
        assert.ok(problem === undefined || (typeof problem === 'string' && problem !== ''), label);
        assert.equal(fileProblem(untyped(put(value))), problem, `${label}, judged again`);
      }
    });
  }

  it('finds a problem in everything that is not text where text has to be', () => {
    for (const value of strangeValues()) {
      if (typeof value === 'string') continue;
      const label = describeValue(value);
      assert.equal(fileProblem(untyped({ ...file(), name: value })), 'file name is empty', label);
      assert.equal(fileProblem(untyped({ ...file(), content: value })), 'file content is empty', label);
      if (value !== undefined) {
        assert.equal(fileProblem(untyped({ ...file(), title: value })), 'file title is not text', label);
      }
      assert.equal(typeof fileProblem(untyped(value)), 'string', `${label} is no file, so it has a problem`);
    }
  });

  it('reports a file whose fields cannot be read', () => {
    assert.equal(fileProblem(untyped(unreadable())), 'file cannot be read');
    const failing = {
      name: 'answer.md',
      get content(): string {
        throw new Error('this field cannot be read');
      },
    };
    assert.equal(fileProblem(untyped(failing)), 'file cannot be read');
  });

  it('reports an earlier problem before it reads a field that cannot be read', () => {
    const failing = {
      name: ' ',
      get content(): string {
        throw new Error('this field cannot be read');
      },
      get title(): string {
        throw new Error('this field cannot be read');
      },
    };
    assert.equal(fileProblem(untyped(failing)), 'file name is empty');
  });
});

// ----------------------------------------------------------------------------- generated cards and files

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<Item>(next: () => number, items: readonly Item[]): Item {
  return items[Math.floor(next() * items.length)] as Item;
}

/** `usual` most of the time, and now and then one of `rare`: a part that is mostly in order. */
function mostly<Item>(next: () => number, usual: readonly Item[], rare: readonly Item[]): Item {
  return next() < 0.07 ? pick(next, rare) : pick(next, usual);
}

/**
 * Every problem of a card whose fields are of the right types, in the order `cardProblem`
 * documents. Written from that comment, not from the code it describes.
 */
function everyProblem(candidate: Card): string[] {
  const problems: string[] = [];
  const sized = (what: string, value: string, limit: number): void => {
    if (value.length > limit) problems.push(`${what} has ${value.length} characters (limit ${limit})`);
  };
  const required = (what: string, value: string, limit: number): void => {
    if (value.trim() === '') problems.push(`${what} is empty`);
    else sized(what, value, limit);
  };

  required('card fallback', candidate.fallback, CARD_LIMITS.fallbackLength);
  sized('card header', candidate.header ?? '', CARD_LIMITS.headerLength);
  if (candidate.lines.length > CARD_LIMITS.lines) {
    problems.push(`card has ${candidate.lines.length} lines (limit ${CARD_LIMITS.lines})`);
  }
  for (const [index, line] of candidate.lines.entries()) {
    sized(`card line ${index + 1}`, line, CARD_LIMITS.lineLength);
  }
  sized('card code', candidate.code ?? '', CARD_LIMITS.codeLength);
  const together = [candidate.header ?? '', ...candidate.lines, candidate.code ?? ''].join('').length;
  if (together > CARD_LIMITS.totalLength) problems.push(tooLarge(together));

  const all = candidate.buttons ?? [];
  if (all.length > CARD_LIMITS.buttons) {
    problems.push(`card has ${all.length} buttons (limit ${CARD_LIMITS.buttons})`);
  }
  const earlier: string[] = [];
  for (const [index, one] of all.entries()) {
    const what = `button ${index + 1}`;
    required(`${what} actionId`, one.actionId, CARD_LIMITS.actionIdLength);
    if (one.label.trim() === '') problems.push(`${what} label is empty`);
    sized(`${what} value`, one.value, CARD_LIMITS.buttonValueLength);
    if (one.style !== undefined && one.style !== 'primary' && one.style !== 'danger') {
      problems.push(`${what} has an unknown style`);
    }
    if (one.confirm !== undefined) {
      required(`${what} confirm title`, one.confirm.title, CARD_LIMITS.confirmTitleLength);
      required(`${what} confirm text`, one.confirm.text, CARD_LIMITS.confirmTextLength);
      required(`${what} confirm button`, one.confirm.confirm, CARD_LIMITS.confirmButtonLength);
      required(`${what} deny button`, one.confirm.deny, CARD_LIMITS.confirmButtonLength);
    }
    if (earlier.includes(one.actionId)) problems.push(`${what} repeats actionId ${one.actionId}`);
    earlier.push(one.actionId);
  }
  return problems;
}

/** A problem without its numbers and names, so that problems of one kind can be counted together. */
function kindOf(problem: string): string {
  return problem.replace(/actionId \S+$/, 'actionId X').replace(/\d+/g, 'N');
}

function generatedConfirm(next: () => number): Confirm {
  return {
    title: mostly(
      next,
      [CONFIRM.title, long(CARD_LIMITS.confirmTitleLength)],
      ['', long(CARD_LIMITS.confirmTitleLength + 1)],
    ),
    text: mostly(
      next,
      [CONFIRM.text, long(CARD_LIMITS.confirmTextLength)],
      [' ', long(CARD_LIMITS.confirmTextLength + 1)],
    ),
    confirm: mostly(
      next,
      [CONFIRM.confirm, long(CARD_LIMITS.confirmButtonLength)],
      ['', long(CARD_LIMITS.confirmButtonLength + 1)],
    ),
    deny: mostly(
      next,
      [CONFIRM.deny, long(CARD_LIMITS.confirmButtonLength)],
      ['\n', long(CARD_LIMITS.confirmButtonLength + 1)],
    ),
  };
}

function generatedButton(next: () => number, index: number): Button {
  const made: Button = {
    // Now and then the action id of the first button again, which only one button may have.
    actionId: mostly(
      next,
      [`action.${index + 1}`, `${long(CARD_LIMITS.actionIdLength - 1)}${index}`],
      ['', ' ', long(CARD_LIMITS.actionIdLength + 1), 'action.1'],
    ),
    value: mostly(
      next,
      ['appr_0000000001', '', long(CARD_LIMITS.buttonValueLength)],
      [long(CARD_LIMITS.buttonValueLength + 1)],
    ),
    label: mostly(next, ['Approve', long(500)], ['', ' \t']),
  };
  const style = mostly(next, [undefined, 'primary', 'danger'], ['loud', '']);
  if (style !== undefined) made.style = style as 'primary';
  if (next() < 0.4) made.confirm = generatedConfirm(next);
  return made;
}

/** A card of the right types whose parts sit on, under and now and then over their limits. */
function generatedCard(next: () => number): Card {
  const made: Card = {
    fallback: mostly(
      next,
      ['approval needed', long(CARD_LIMITS.fallbackLength)],
      ['', ' \n', long(CARD_LIMITS.fallbackLength + 1)],
    ),
    lines: [],
  };
  const header = mostly(
    next,
    [undefined, '', 'Approval', long(CARD_LIMITS.headerLength)],
    [long(CARD_LIMITS.headerLength + 1)],
  );
  if (header !== undefined) made.header = header;
  if (next() < 0.25) {
    // Parts that are each as long as they may be, or nearly, and come to about the size of a whole card together.
    made.code = long(CARD_LIMITS.codeLength - (header ?? '').length);
    const left = CARD_LIMITS.totalLength - CARD_LIMITS.codeLength - CARD_LIMITS.lineLength;
    made.lines = [long(CARD_LIMITS.lineLength), long(left + pick(next, [-1, 0, 0, 1, 2]))];
  } else {
    const count = mostly(next, [0, 1, 2, 3, 7, CARD_LIMITS.lines], [CARD_LIMITS.lines + 1]);
    made.lines = Array.from({ length: count }, () =>
      long(mostly(next, [0, 1, 20, 300, CARD_LIMITS.lineLength], [CARD_LIMITS.lineLength + 1])),
    );
    const code = mostly(
      next,
      [undefined, '', 'npm test', long(CARD_LIMITS.codeLength)],
      [long(CARD_LIMITS.codeLength + 1)],
    );
    if (code !== undefined) made.code = code;
  }
  const buttonCount = mostly(next, [-1, 0, 1, 2, 3, CARD_LIMITS.buttons], [CARD_LIMITS.buttons + 1]);
  if (buttonCount >= 0) {
    made.buttons = Array.from({ length: buttonCount }, (_, index) => generatedButton(next, index));
  }
  return made;
}

/** What a generated file name is put together from: plain parts, and what a name must not hold. */
const NAME_PARTS: readonly string[] = [
  'answer',
  'approval-command',
  '.md',
  '.txt',
  ' ',
  ' ',
  '(2)',
  '..',
  '-',
  String.fromCodePoint(0xb2f5),
  TWO_UNITS,
  ':',
  '*',
  '/',
  '\\',
  '\n',
  '\t',
  ...[0x00, 0x7f, 0x85, 0x9f, 0x2028, 0x2029].map((code) => String.fromCodePoint(code)),
];

/** Whether a character controls or breaks a line, or separates the parts of a path. */
function isForbiddenInName(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
  return control || code === 0x2028 || code === 0x2029 || character === '/' || character === '\\';
}

describe('generated cards and files', () => {
  it('reports of a generated card the first problem in the documented order, and none when it has none (seeded)', () => {
    const firsts = new Map<string, number>();
    let fitting = 0;
    for (let seed = 1; seed <= 4000; seed += 1) {
      const made = generatedCard(random(seed * 7919));
      const expected = everyProblem(made)[0];
      const label = `seed ${seed}`;
      assert.equal(cardProblem(made), expected, label);
      assert.equal(outgoingProblem(asMessage(made)), expected, label);
      if (expected === undefined) fitting += 1;
      else firsts.set(kindOf(expected), (firsts.get(kindOf(expected)) ?? 0) + 1);
    }
    assert.ok(fitting > 500, `only ${fitting} of the generated cards fit`);
    // Every kind of problem a card of the right types can have comes first for some card.
    const kinds = [
      'card fallback is empty',
      'card fallback has N characters (limit N)',
      'card header has N characters (limit N)',
      'card has N lines (limit N)',
      'card line N has N characters (limit N)',
      'card code has N characters (limit N)',
      'card header, lines and code have N characters together (limit N)',
      'card has N buttons (limit N)',
      'button N actionId is empty',
      'button N actionId has N characters (limit N)',
      'button N label is empty',
      'button N value has N characters (limit N)',
      'button N has an unknown style',
      'button N confirm title is empty',
      'button N confirm title has N characters (limit N)',
      'button N confirm text is empty',
      'button N confirm text has N characters (limit N)',
      'button N confirm button is empty',
      'button N confirm button has N characters (limit N)',
      'button N deny button is empty',
      'button N deny button has N characters (limit N)',
      'button N repeats actionId X',
    ];
    assert.deepEqual([...firsts.keys()].sort(), [...kinds].sort());
  });

  it('judges a generated card that fits as one that fits with any one line taken away (seeded)', () => {
    let judged = 0;
    for (let seed = 1; seed <= 4000; seed += 1) {
      const next = random(seed * 7919);
      const made = generatedCard(next);
      if (cardProblem(made) !== undefined || made.lines.length === 0) continue;
      const without = Math.floor(next() * made.lines.length);
      const smaller = { ...made, lines: made.lines.filter((_, index) => index !== without) };
      assert.equal(cardProblem(smaller), undefined, `seed ${seed}, without line ${without + 1}`);
      judged += 1;
    }
    assert.ok(judged > 300, `only ${judged} cards were judged`);
  });

  it('accepts a generated file exactly when its name is one plain line and its content is not empty (seeded)', () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 4000; seed += 1) {
      const next = random(seed * 104_729);
      let name = Array.from({ length: Math.floor(next() * 5) }, () => pick(next, NAME_PARTS)).join('');
      // Now and then a name about as long as a name may be.
      if (next() < 0.15) name = name.padEnd(FILE_NAME_LIMIT + pick(next, [-1, 0, 0, 1, 2]), 'x');
      const content = mostly(next, ['# Result', ' ', '\n', long(50_000)], ['']);
      const title = pick(next, [undefined, '', 'The whole answer', long(5000)]);
      const candidate = title === undefined ? { name, content } : { name, content, title };

      let expected: string | undefined;
      if (name.trim() === '') expected = 'file name is empty';
      else if (name.length > FILE_NAME_LIMIT) {
        expected = `file name has ${name.length} characters (limit ${FILE_NAME_LIMIT})`;
      } else if ([...name].some(isForbiddenInName)) expected = BAD_CHARACTER;
      else if (content === '') expected = 'file content is empty';

      assert.equal(fileProblem(candidate), expected, `seed ${seed}: ${JSON.stringify(name)}`);
      const kind = expected === undefined ? 'none' : kindOf(expected);
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
    }
    assert.deepEqual([...seen.keys()].sort(), [
      'file content is empty',
      'file name has N characters (limit N)',
      'file name holds a path separator or a control character',
      'file name is empty',
      'none',
    ]);
    assert.ok((seen.get('none') ?? 0) > 500, `only ${seen.get('none')} of the generated files can be shared`);
  });
});
