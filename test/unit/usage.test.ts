import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addTokens, tokensUsed, USAGE_KEY, usageDay, weightedTokens } from '../../src/core/usage.ts';

// ----------------------------------------------------------------------------- fixtures and helpers

const MAX = Number.MAX_SAFE_INTEGER;
const DAY_MS = 86_400_000;

/** Midnight in UTC at the start of 2026-12-05, the day these tests call today. */
const TODAY = 1_796_428_800_000;
const NOON = TODAY + DAY_MS / 2;
const LAST_MS = TODAY + DAY_MS - 1;
const TOMORROW = TODAY + DAY_MS;
const YESTERDAY = TODAY - DAY_MS;

/** The day of a value that is no time. */
const NO_DAY = '0000-00-00';

/** Build values the types forbid, the way a damaged state file or a careless driver could. */
function untyped<T>(value: unknown): T {
  return value as T;
}

type PlainStore = {
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
  /** Everything the store holds, under every key. */
  values: Map<string, unknown>;
  /** Every write, in order. */
  writes: [string, string][];
  /** How often the counter was read. */
  reads: number;
};

/** A plain object with the two calls the counter uses. It may hold what no real store would. */
function storeHolding(stored?: unknown): PlainStore {
  const store: PlainStore = {
    values: new Map<string, unknown>(),
    writes: [],
    reads: 0,
    getValue(key) {
      store.reads += 1;
      return untyped<string | undefined>(store.values.get(key));
    },
    setValue(key, value) {
      store.writes.push([key, value]);
      store.values.set(key, value);
    },
  };
  if (stored !== undefined) store.values.set(USAGE_KEY, stored);
  return store;
}

/**
 * The calendar day of a count of days since the epoch, by arithmetic alone (the civil-from-days
 * algorithm), so that the days under test are not checked against the same `Date` they come from.
 */
function civilDay(daysSinceEpoch: number): string {
  const shifted = daysSinceEpoch + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${two(month)}-${two(day)}`;
}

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

/** Values that are no whole number of at least zero, of every kind a driver or a file could hold. */
const NOT_A_COUNT: [string, unknown][] = [
  ['a negative number', -1],
  ['a large negative number', -1e9],
  ['a fraction', 0.5],
  ['a number with a fraction', 1234.5],
  ['not a number', Number.NaN],
  ['infinity', Number.POSITIVE_INFINITY],
  ['negative infinity', Number.NEGATIVE_INFINITY],
  ['digits in a string', '120'],
  ['an empty string', ''],
  ['null', null],
  ['undefined', undefined],
  ['true', true],
  ['a big integer', 120n],
  ['an object', { valueOf: () => 120 }],
  ['a list', [120]],
];

// ----------------------------------------------------------------------------- usageDay

describe('usageDay', () => {
  it('reads epoch milliseconds: the day these tests call today begins at midnight in UTC', () => {
    assert.equal(TODAY, Date.UTC(2026, 11, 5));
    assert.equal(usageDay(TODAY), '2026-12-05');
  });

  const days: [string, number, string][] = [
    ['the epoch', 0, '1970-01-01'],
    ['the last millisecond of the first day', DAY_MS - 1, '1970-01-01'],
    ['the first millisecond of the second day', DAY_MS, '1970-01-02'],
    ['the millisecond before the epoch', -1, '1969-12-31'],
    ['the millisecond before midnight', TODAY - 1, '2026-12-04'],
    ['noon', NOON, '2026-12-05'],
    ['the last millisecond before the next midnight', LAST_MS, '2026-12-05'],
    ['the next midnight', TOMORROW, '2026-12-06'],
    ['an evening in UTC that is already the next day in Seoul', 1_796_484_600_000, '2026-12-05'],
    ['a night in UTC that is still the day before in Los Angeles', 1_796_441_400_000, '2026-12-05'],
    ['the last millisecond of a year', 1_798_761_600_000 - 1, '2026-12-31'],
    ['the first millisecond of a year', 1_798_761_600_000, '2027-01-01'],
    ['noon of a leap day', 1_835_438_400_000, '2028-02-29'],
    ['noon of the day after a leap day', 1_835_438_400_000 + DAY_MS, '2028-03-01'],
    ['a time between two milliseconds', TODAY + 0.5, '2026-12-05'],
    ['half a millisecond before midnight', TODAY - 0.5, '2026-12-04'],
    ['half a millisecond before the epoch', -0.5, '1969-12-31'],
    ['the first day of the year zero', -62_167_219_200_000, '0000-01-01'],
    ['the day before the year zero', -62_167_219_200_001, '-000001-12-31'],
    ['a year of five digits', 253_402_300_800_000, '+010000-01-01'],
    ['the last moment a date reaches', 8.64e15, '+275760-09-13'],
    ['the first moment a date reaches', -8.64e15, '-271821-04-20'],
  ];
  for (const [name, at, day] of days) {
    it(`names the day in UTC: ${name}`, () => {
      assert.equal(usageDay(at), day);
    });
  }

  const noTimes: [string, unknown][] = [
    ['not a number', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['a millisecond after the last moment a date reaches', 8.64e15 + 1],
    ['a millisecond before the first moment a date reaches', -8.64e15 - 1],
    ['a number far too large', 1e300],
    ['undefined', undefined],
    ['null', null],
    ['digits in a string', String(TODAY)],
    ['a big integer', BigInt(TODAY)],
    ['a date', new Date(TODAY)],
    ['an object', {}],
    ['true', true],
  ];
  for (const [name, at] of noTimes) {
    it(`gives the day of no time for a value that is no time: ${name}`, () => {
      assert.equal(usageDay(untyped(at)), NO_DAY);
    });
  }

  it('agrees with the calendar worked out by arithmetic for 4000 seeded times of eight centuries', () => {
    const roll = dice(20261205);
    for (let index = 0; index < 4000; index += 1) {
      const days = roll.int(-146_097, 146_097);
      const within = roll.pick([0, 1, roll.int(0, DAY_MS - 1), DAY_MS - 1]);
      assert.equal(usageDay(days * DAY_MS + within), civilDay(days), `day ${days}, millisecond ${within}`);
    }
  });

  it('does not depend on the time zone of the machine', () => {
    const zone = process.env.TZ;
    try {
      for (const name of ['Asia/Seoul', 'America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
        process.env.TZ = name;
        assert.equal(usageDay(TODAY), '2026-12-05', name);
        assert.equal(usageDay(TODAY - 1), '2026-12-04', name);
        assert.equal(usageDay(LAST_MS), '2026-12-05', name);
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

// ----------------------------------------------------------------------------- weightedTokens

type WeightCase = { name: string; usage: unknown; tokens: number };

const weightCases: WeightCase[] = [
  { name: 'input and output count in full', usage: { inputTokens: 100, outputTokens: 20 }, tokens: 120 },
  { name: 'output alone counts in full', usage: { inputTokens: 0, outputTokens: 20 }, tokens: 20 },
  { name: 'nothing used counts nothing', usage: { inputTokens: 0, outputTokens: 0 }, tokens: 0 },
  {
    name: 'no cached input leaves the input in full',
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
    tokens: 120,
  },
  {
    name: 'input that all came from a cache counts a tenth',
    usage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 100 },
    tokens: 10,
  },
  {
    name: 'only the cached part of the input counts a tenth',
    usage: { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 900 },
    tokens: 50 + 100 + 90,
  },
  {
    name: 'a tenth is rounded up: one cached token counts as one',
    usage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 1 },
    tokens: 99 + 1,
  },
  {
    name: 'a tenth is rounded up: nine cached tokens count as one',
    usage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 9 },
    tokens: 91 + 1,
  },
  {
    name: 'ten cached tokens count as one',
    usage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 10 },
    tokens: 90 + 1,
  },
  {
    name: 'a tenth is rounded up: eleven cached tokens count as two',
    usage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 11 },
    tokens: 89 + 2,
  },
  {
    name: 'more cached input than input counts as input that all came from a cache',
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 500 },
    tokens: 20 + 10,
  },
  {
    name: 'cached input without input counts nothing',
    usage: { inputTokens: 0, outputTokens: 5, cachedInputTokens: 50 },
    tokens: 5,
  },
  {
    name: 'cached input counts nothing when the input it is part of does not count',
    usage: { inputTokens: -100, outputTokens: 5, cachedInputTokens: 50 },
    tokens: 5,
  },
  { name: 'a missing output counts as zero', usage: { inputTokens: 100 }, tokens: 100 },
  { name: 'a missing input counts as zero', usage: { outputTokens: 20 }, tokens: 20 },
  {
    name: 'a sum stops at the largest exact whole number',
    usage: { inputTokens: MAX, outputTokens: 1 },
    tokens: MAX,
  },
  {
    name: 'a sum of the largest counts stops there too',
    usage: { inputTokens: MAX, outputTokens: MAX, cachedInputTokens: 0 },
    tokens: MAX,
  },
  {
    name: 'the largest exact whole number is still counted exactly',
    usage: { inputTokens: MAX - 20, outputTokens: 20 },
    tokens: MAX,
  },
  {
    name: 'a count beyond the exact whole numbers stops the sum',
    usage: { inputTokens: 1e300, outputTokens: 0 },
    tokens: MAX,
  },
  {
    name: 'a cached count beyond the exact whole numbers still counts a tenth',
    usage: { inputTokens: 2 ** 53, outputTokens: 0, cachedInputTokens: 2 ** 53 },
    tokens: 900_719_925_474_100,
  },
];

describe('weightedTokens', () => {
  for (const { name, usage, tokens } of weightCases) {
    it(name, () => {
      assert.equal(weightedTokens(untyped(usage)), tokens);
    });
  }

  for (const [name, value] of NOT_A_COUNT) {
    it(`counts as zero a count that is not a whole number of at least zero: ${name}`, () => {
      assert.equal(weightedTokens(untyped({ inputTokens: value, outputTokens: 20 })), 20, 'as input');
      assert.equal(weightedTokens(untyped({ inputTokens: 100, outputTokens: value })), 100, 'as output');
      assert.equal(
        weightedTokens(untyped({ inputTokens: 100, outputTokens: 20, cachedInputTokens: value })),
        120,
        'as cached input',
      );
    });
  }

  for (const usage of [undefined, null, 120, 'usage', true, [], () => 120]) {
    it(`counts nothing for a value that is no usage at all: ${typeof usage} ${String(usage)}`, () => {
      assert.equal(weightedTokens(untyped(usage)), 0);
    });
  }

  it('agrees with exact arithmetic for 5000 seeded reports, and never counts more than was used', () => {
    const roll = dice(4711);
    const sizes = [0, 1, 9, 10, 11, 99, 1000, 123_456, 2 ** 31, 2 ** 40, MAX - 1, MAX] as const;
    const count = (): number => {
      const size = roll.pick(sizes);
      return roll.chance(0.5) ? size : roll.int(0, Math.min(size, 2 ** 31));
    };
    for (let index = 0; index < 5000; index += 1) {
      const usage = { inputTokens: count(), outputTokens: count(), cachedInputTokens: count() };
      const [input, output] = [BigInt(usage.inputTokens), BigInt(usage.outputTokens)];
      const cached = BigInt(Math.min(usage.cachedInputTokens, usage.inputTokens));
      const exact = output + (input - cached) + (cached + 9n) / 10n;
      const tokens = weightedTokens(usage);
      const where = JSON.stringify(usage);
      assert.equal(Number.isSafeInteger(tokens) && tokens >= 0, true, where);
      assert.equal(BigInt(tokens), exact > BigInt(MAX) ? BigInt(MAX) : exact, where);
      assert.ok(BigInt(tokens) <= input + output, where);
    }
  });
});

// ----------------------------------------------------------------------------- tokensUsed

/** What may stand in the store in place of a day and its total, with the day of today wherever a day is named. */
const MALFORMED: [string, unknown][] = [
  // ---- not a string
  ['a number', 1234],
  ['zero', 0],
  ['true', true],
  ['null', null],
  ['an object with the day and the total', { day: '2026-12-05', tokens: 1234 }],
  ['a list of the day and the total', ['2026-12-05', 1234]],
  ['a string object', new String('2026-12-05 1234')],
  // ---- another shape
  ['an empty string', ''],
  ['a space', ' '],
  ['the day alone', '2026-12-05'],
  ['the day and a space', '2026-12-05 '],
  ['the total alone', '1234'],
  ['the total in front of the day', '1234 2026-12-05'],
  ['a space in front', ' 2026-12-05 1234'],
  ['a space at the end', '2026-12-05 1234 '],
  ['a line break at the end', '2026-12-05 1234\n'],
  ['two spaces between', '2026-12-05  1234'],
  ['a tab between', '2026-12-05\t1234'],
  ['a colon between', '2026-12-05:1234'],
  ['a third part', '2026-12-05 1234 5'],
  ['a second line', '2026-12-05 1234\n2026-12-05 5'],
  ['an object written as text', '{"day":"2026-12-05","tokens":1234}'],
  ['a day with a time', '2026-12-05T00:00:00.000Z 1234'],
  ['a day written without its zero', '2026-12-5 1234'],
  ['a day written with slashes', '2026/12/05 1234'],
  ['a word for the total', '2026-12-05 many'],
  // ---- a total that is no whole number of at least zero
  ['a negative total', '2026-12-05 -1234'],
  ['a negative zero', '2026-12-05 -0'],
  ['a total with a plus sign', '2026-12-05 +1234'],
  ['a fraction', '2026-12-05 0.5'],
  ['a total with a fraction of zero', '2026-12-05 1234.0'],
  ['a total with a comma', '2026-12-05 1,234'],
  ['a total with an exponent', '2026-12-05 1e3'],
  ['a total in hexadecimal', '2026-12-05 0x4d2'],
  ['a total with a leading zero', '2026-12-05 01234'],
  ['a total with a separator', '2026-12-05 1_234'],
  ['digits of another script', `2026-12-05 ${String.fromCharCode(0x661, 0x662, 0x663)}`],
  ['not a number', '2026-12-05 NaN'],
  ['infinity', '2026-12-05 Infinity'],
  ['undefined', '2026-12-05 undefined'],
  ['null as text', '2026-12-05 null'],
  // ---- a total too large to be exact
  ['one more than the largest exact whole number', '2026-12-05 9007199254740992'],
  ['sixteen nines', '2026-12-05 9999999999999999'],
  ['seventeen digits', '2026-12-05 10000000000000000'],
  ['four hundred digits', `2026-12-05 ${'9'.repeat(400)}`],
  ['a million digits', `2026-12-05 ${'1'.repeat(1_000_000)}`],
];

describe('tokensUsed', () => {
  it('is zero when nothing was recorded', () => {
    assert.equal(tokensUsed(storeHolding(), NOON), 0);
  });

  it('reads the total of the day at any time of that day', () => {
    const store = storeHolding('2026-12-05 1234');
    for (const at of [TODAY, TODAY + 1, NOON, LAST_MS, LAST_MS + 0.5])
      assert.equal(tokensUsed(store, at), 1234);
  });

  it('counts a value of another day as zero', () => {
    const store = storeHolding('2026-12-05 1234');
    for (const at of [TODAY - 1, YESTERDAY, TOMORROW, TOMORROW + DAY_MS, 0, TODAY + 365 * DAY_MS]) {
      assert.equal(tokensUsed(store, at), 0, `at ${at}`);
    }
  });

  it('reads the smallest total and the largest', () => {
    assert.equal(tokensUsed(storeHolding('2026-12-05 1'), NOON), 1);
    assert.equal(tokensUsed(storeHolding('2026-12-05 9007199254740991'), NOON), MAX);
  });

  it('reads a total of zero, which is never written, as nothing recorded', () => {
    assert.equal(tokensUsed(storeHolding('2026-12-05 0'), NOON), 0);
  });

  for (const [name, stored] of MALFORMED) {
    it(`reads as zero a stored value that is not a day and its total: ${name}`, () => {
      const store = storeHolding(stored);
      assert.equal(tokensUsed(store, NOON), 0);
      assert.deepEqual(store.writes, [], 'reading repairs nothing');
    });
  }

  it('reads only its own key and writes nothing', () => {
    const store = storeHolding('2026-12-05 1234');
    store.values.set('usage.other', '2026-12-05 999');
    const readOnly = { getValue: store.getValue };
    assert.equal(tokensUsed(readOnly, NOON), 1234);
    assert.equal(store.reads, 1);
    assert.deepEqual(store.writes, []);
  });

  it('throws what the store throws', () => {
    const failure = new Error('the store cannot be read');
    const store = {
      getValue(): string | undefined {
        throw failure;
      },
    };
    assert.throws(
      () => tokensUsed(store, NOON),
      (thrown) => thrown === failure,
    );
  });
});

// ----------------------------------------------------------------------------- addTokens

describe('addTokens', () => {
  it('adds to the day, returns the new total and keeps it as the day and the total', () => {
    const store = storeHolding();
    assert.equal(addTokens(store, NOON, 1200), 1200);
    assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-05 1200']]);
    assert.equal(addTokens(store, NOON + 5000, 34), 1234);
    assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-05 1234']]);
    assert.equal(tokensUsed(store, NOON), 1234);
  });

  it('keeps the counter under the key it names', () => {
    assert.equal(USAGE_KEY, 'usage');
  });

  it('reads once and writes once for each addition', () => {
    const store = storeHolding();
    addTokens(store, NOON, 5);
    addTokens(store, NOON, 6);
    assert.equal(store.reads, 2);
    assert.deepEqual(store.writes, [
      [USAGE_KEY, '2026-12-05 5'],
      [USAGE_KEY, '2026-12-05 11'],
    ]);
  });

  it('counts a day from its first millisecond to its last, and the next day from zero', () => {
    const store = storeHolding();
    assert.equal(addTokens(store, TODAY, 100), 100);
    assert.equal(addTokens(store, NOON, 20), 120);
    assert.equal(addTokens(store, LAST_MS, 3), 123);
    assert.equal(tokensUsed(store, LAST_MS), 123);
    assert.equal(tokensUsed(store, TOMORROW), 0, 'the cap is whole again at midnight in UTC');

    assert.equal(addTokens(store, TOMORROW, 7), 7);
    assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-06 7']]);
    assert.equal(tokensUsed(store, LAST_MS), 0, 'the day before is not kept');
  });

  it('holds one value however many days pass', () => {
    const store = storeHolding();
    for (let day = 0; day < 400; day += 1) addTokens(store, TODAY + day * DAY_MS + 1000, day + 1);
    assert.equal(store.values.size, 1);
    assert.equal(tokensUsed(store, TODAY + 399 * DAY_MS), 400);
  });

  it('starts from zero when the clock goes back to the day before', () => {
    const store = storeHolding('2026-12-05 1234');
    assert.equal(addTokens(store, YESTERDAY, 5), 5);
    assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-04 5']]);
  });

  for (const [name, stored] of MALFORMED) {
    it(`replaces a stored value that is not a day and its total: ${name}`, () => {
      const store = storeHolding(stored);
      assert.equal(addTokens(store, NOON, 7), 7);
      assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-05 7']]);
    });
  }

  for (const [name, tokens] of [...NOT_A_COUNT, ['zero', 0], ['negative zero', -0]] as [string, unknown][]) {
    it(`adds nothing and writes nothing for tokens that are not a whole number above zero: ${name}`, () => {
      const store = storeHolding('2026-12-05 1234');
      assert.equal(addTokens(store, NOON, untyped(tokens)), 1234);
      assert.deepEqual(store.writes, []);

      const stale = storeHolding('2026-12-04 1234');
      assert.equal(addTokens(stale, NOON, untyped(tokens)), 0);
      assert.deepEqual(stale.writes, [], 'the value of the day before stays until tokens are added');
    });
  }

  it('stops at the largest exact whole number and stays there', () => {
    const store = storeHolding(`2026-12-05 ${MAX - 3}`);
    assert.equal(addTokens(store, NOON, 2), MAX - 1);
    assert.equal(addTokens(store, NOON, 2), MAX);
    assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-05 9007199254740991']]);
    assert.equal(addTokens(store, NOON, 1), MAX);
    assert.equal(addTokens(store, NOON, MAX), MAX);
    assert.equal(tokensUsed(store, NOON), MAX, 'what it wrote can be read back');
    assert.equal(tokensUsed(store, TOMORROW), 0);
  });

  it('stops there for tokens beyond the exact whole numbers', () => {
    for (const tokens of [2 ** 53, 2 ** 53 + 2, 1e21, 1e300, Number.MAX_VALUE]) {
      const store = storeHolding('2026-12-05 5');
      assert.equal(addTokens(store, NOON, tokens), MAX, String(tokens));
      assert.deepEqual([...store.values], [[USAGE_KEY, '2026-12-05 9007199254740991']], String(tokens));
    }
  });

  it('counts tokens added at no time toward one day that is the day of no real time', () => {
    const store = storeHolding('2026-12-05 1234');
    assert.equal(addTokens(store, Number.NaN, 5), 5);
    assert.equal(addTokens(store, Number.POSITIVE_INFINITY, 6), 11);
    assert.equal(addTokens(store, untyped(undefined), 7), 18);
    assert.deepEqual([...store.values], [[USAGE_KEY, `${NO_DAY} 18`]]);
    assert.equal(tokensUsed(store, untyped('now')), 18);
    assert.equal(tokensUsed(store, NOON), 0);
    assert.equal(tokensUsed(store, -62_167_219_200_000), 0, 'not even the first day of the year zero');
    assert.equal(addTokens(store, NOON, 3), 3);
  });

  it('counts the days at the ends of the calendar like any other', () => {
    for (const at of [8.64e15, -8.64e15, 253_402_300_800_000, -62_167_219_200_001]) {
      const store = storeHolding();
      assert.equal(addTokens(store, at, 5), 5, String(at));
      assert.equal(addTokens(store, at, 6), 11, String(at));
      assert.equal(tokensUsed(store, at), 11, String(at));
      assert.deepEqual([...store.values], [[USAGE_KEY, `${usageDay(at)} 11`]], String(at));
    }
  });

  it('throws what the store throws when it reads, and writes nothing', () => {
    const failure = new Error('the store cannot be read');
    const writes: string[] = [];
    const store = {
      getValue(): string | undefined {
        throw failure;
      },
      setValue(_key: string, value: string): void {
        writes.push(value);
      },
    };
    assert.throws(
      () => addTokens(store, NOON, 5),
      (thrown) => thrown === failure,
    );
    assert.deepEqual(writes, []);
  });

  it('throws what the store throws when it writes, and counts the tokens when they are added again', () => {
    const failure = new TypeError('the store cannot be written');
    const store = storeHolding('2026-12-05 1234');
    const write = store.setValue;
    store.setValue = () => {
      throw failure;
    };
    assert.throws(
      () => addTokens(store, NOON, 5),
      (thrown) => thrown === failure,
    );
    assert.equal(tokensUsed(store, NOON), 1234);

    store.setValue = write;
    assert.equal(addTokens(store, NOON, 5), 1239);
  });
});

// ----------------------------------------------------------------------------- arguments of any kind

describe('every function of the counter', () => {
  it('returns a day, or a whole number in range, for arguments of any kind', () => {
    const odd: unknown[] = [
      undefined,
      null,
      0,
      -0,
      1.5,
      -1,
      7,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2 ** 53,
      NOON,
      '',
      '2026-12-05 7',
      `${NO_DAY} 7`,
      true,
      5n,
      Symbol('odd'),
      {},
      [],
      () => 1,
      new Date(NOON),
    ];
    const inRange = (count: number): boolean => Number.isSafeInteger(count) && count >= 0;
    for (const one of odd) {
      assert.match(usageDay(untyped(one)), /^[+-]?\d{4,6}-\d{2}-\d{2}$/, String(one));
      assert.equal(weightedTokens(untyped(one)), 0, String(one));
      for (const other of odd) {
        const where = `${String(one)} and ${String(other)}`;
        const usage = { inputTokens: one, outputTokens: other, cachedInputTokens: one };
        assert.equal(inRange(weightedTokens(untyped(usage))), true, where);

        const store = storeHolding(one);
        const before = tokensUsed(store, untyped(other));
        assert.equal(inRange(before), true, where);
        const after = addTokens(store, untyped(other), untyped(one));
        assert.equal(inRange(after) && after >= before, true, where);
        assert.equal(tokensUsed(store, untyped(other)), after, where);
        assert.ok(store.values.size <= 1, where);
      }
    }
  });
});

// ----------------------------------------------------------------------------- generated histories

describe('generated histories of a counter', () => {
  /** A total as the counter writes it, read by exact arithmetic instead of a pattern. */
  function exactTotal(digits: string): bigint | undefined {
    if (digits === '' || [...digits].some((char) => char < '0' || char > '9')) return undefined;
    const total = BigInt(digits);
    return String(total) === digits && total <= BigInt(MAX) ? total : undefined;
  }

  it('follow a plain count of the day in progress through 300 seeded histories', () => {
    let rollovers = 0;
    let stops = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = dice(seed * 7919);
      const store = storeHolding(roll.chance(0.3) ? roll.pick(MALFORMED)[1] : undefined);
      let now = TODAY + roll.int(-400, 400) * DAY_MS + roll.int(0, DAY_MS - 1);
      let counted: { day: string; total: bigint } = { day: '', total: 0n };
      for (let index = roll.int(5, 80); index > 0; index -= 1) {
        now += roll.pick([0, 1, roll.int(0, 3_600_000), roll.int(0, 3 * DAY_MS), -roll.int(0, DAY_MS)]);
        const at = roll.chance(0.05) ? roll.pick([Number.NaN, Number.POSITIVE_INFINITY, -1e300]) : now;
        const day =
          Number.isFinite(at) && Math.abs(at) < 8.64e15 ? civilDay(Math.floor(at / DAY_MS)) : NO_DAY;
        const before = counted.day === day ? counted.total : 0n;
        const where = `seed ${seed}, step ${index} from the end`;

        assert.equal(BigInt(tokensUsed(store, at)), before, where);
        const tokens = roll.pick([
          roll.int(1, 500_000),
          roll.int(1, 50),
          0,
          -roll.int(1, 500),
          0.5,
          Number.NaN,
          MAX - roll.int(0, 1_000_000),
          2 ** 53,
        ]);
        const adds = Number.isInteger(tokens) && tokens > 0;
        const sum = before + (adds ? BigInt(tokens) : 0n);
        const after = sum > BigInt(MAX) ? BigInt(MAX) : sum;
        if (adds && counted.day !== day && counted.day !== '') rollovers += 1;
        if (sum > BigInt(MAX)) stops += 1;
        if (adds) counted = { day, total: after };

        const total = addTokens(store, at, tokens);
        assert.equal(Number.isSafeInteger(total) && total >= 0, true, where);
        assert.equal(BigInt(total), after, where);
        assert.equal(BigInt(tokensUsed(store, at)), after, where);
        assert.ok(store.values.size <= 1, `${where}: the store holds ${store.values.size} values`);
        if (adds) assert.equal(store.values.get(USAGE_KEY), `${day} ${after}`, where);
      }
    }
    assert.ok(rollovers > 1000, `only ${rollovers} first additions of a day`);
    assert.ok(stops > 300, `the total stopped only ${stops} times`);
  });

  it('read zero for everything that is not exactly a day and its total, through 3000 seeded values', () => {
    const pieces = [
      '2026-12-05',
      '2026-12-04',
      ' ',
      ' ',
      '0',
      '7',
      '12',
      '9007199254740991',
      '9007199254740992',
    ];
    const noise = ['-', '+', '.', 'e', 'x', '\n', '\t', '  ', 'NaN', '{', '"', '0', '1', ''];
    const roll = dice(31337);
    let read = 0;
    for (let index = 0; index < 3000; index += 1) {
      const sound = roll.chance(0.3);
      const stored = sound
        ? `2026-12-05 ${roll.pick(['0', '5', '1234', String(roll.int(0, 2 ** 31)), String(MAX)])}`
        : Array.from({ length: roll.int(0, 5) }, () => roll.pick(roll.chance(0.7) ? pieces : noise)).join('');
      const [day, digits, ...more] = stored.split(' ');
      const total = day === '2026-12-05' && more.length === 0 ? exactTotal(digits ?? '') : undefined;
      const tokens = tokensUsed(storeHolding(stored), NOON);
      assert.equal(BigInt(tokens), total ?? 0n, JSON.stringify(stored));
      if (total !== undefined && total > 0n) read += 1;
    }
    assert.ok(read > 500, `only ${read} values were read as a total`);
  });
});
