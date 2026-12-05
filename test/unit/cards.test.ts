import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cardProblem, outgoingProblem } from '../../src/core/cards.ts';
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
    const full = card({
      header: long(CARD_LIMITS.headerLength),
      lines: Array.from({ length: CARD_LIMITS.lines }, () => long(CARD_LIMITS.lineLength)),
      code: long(CARD_LIMITS.codeLength),
      buttons: Array.from({ length: CARD_LIMITS.buttons }, (_, index) =>
        button({
          actionId: long(CARD_LIMITS.actionIdLength - 1) + index,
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
    const broken = {
      fallback: ' ',
      header: long(CARD_LIMITS.headerLength + 1),
      lines: Array.from({ length: CARD_LIMITS.lines + 1 }, (_, index) =>
        index === 1 || index === 6 ? long(overLine) : `line ${index + 1}`,
      ),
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

    /** Each problem in the order it must surface, with the repair that makes room for the next. */
    const steps: readonly (readonly [problem: string, repair: () => void])[] = [
      ['card fallback is empty', () => (broken.fallback = 'approval needed')],
      [tooLong('card header', CARD_LIMITS.headerLength), () => (broken.header = 'Approval')],
      [`card has ${CARD_LIMITS.lines + 1} lines (limit ${CARD_LIMITS.lines})`, () => broken.lines.pop()],
      [tooLong('card line 2', CARD_LIMITS.lineLength), () => (broken.lines[1] = 'line 2')],
      [tooLong('card line 7', CARD_LIMITS.lineLength), () => (broken.lines[6] = 'line 7')],
      [tooLong('card code', CARD_LIMITS.codeLength), () => (broken.code = 'npm test')],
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
