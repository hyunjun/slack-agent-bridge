/**
 * The tokens this machine used today, kept in the store so that the daily cap survives a restart.
 *
 * A day is a calendar day in UTC: the cap is a guard against a runaway bill, not a schedule, and
 * a fixed zone keeps the count independent of where the machine happens to be. Input that the
 * model read from a cache costs about a tenth of fresh input, so it counts as a tenth.
 *
 * One store value holds the day and its total; a value of another day counts as zero. The store
 * therefore never collects a value per day.
 *
 * The value is the day, a space and the total, as `addTokens` writes them: `2026-12-05 1234567`.
 * Anything else found in its place counts as zero and is replaced by the next tokens that are
 * added. A count is a whole number from zero to `Number.MAX_SAFE_INTEGER`. A sum that would pass
 * that number stops there, and so does the total of a day: no cap that is an exact whole number
 * lies above it, so a day that got there stays used up.
 *
 * No I/O apart from the store it is handed, no clock and no state of its own.
 */

import type { Store } from '../ports.ts';

/** The store key of the counter. */
export const USAGE_KEY = 'usage';

/** The day of a value that is no time. No calendar has it, so it is never the day of a real time. */
const NO_DAY = '0000-00-00';

/** A total as `addTokens` writes it: plain digits, sixteen at most, at least one and no leading zero. */
const TOTAL = /^[1-9]\d{0,15}$/;

/** `value` when it is a whole number of at least zero, otherwise zero. */
function wholeCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** A sum of counts, which stops at `Number.MAX_SAFE_INTEGER`. */
function capped(sum: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, sum);
}

/** The total the stored `value` holds for `day`: zero unless it is what `addTokens` writes for that day. */
function recorded(value: unknown, day: string): number {
  if (typeof value !== 'string' || !value.startsWith(`${day} `)) return 0;
  const digits = value.slice(day.length + 1);
  if (!TOTAL.test(digits)) return 0;
  const total = Number(digits);
  return Number.isSafeInteger(total) ? total : 0;
}

/**
 * The day that contains `at` (epoch milliseconds), in UTC: `2026-12-05`.
 *
 * Never throws. A year outside 0000 to 9999 is written the way ISO 8601 writes it, with a sign and
 * six digits. A value that is no time (not a number, not finite, or further from the epoch than a
 * date reaches) gives `0000-00-00`: all such values share one day that is the day of no real time,
 * so a clock that tells no time still counts toward one total.
 */
export function usageDay(at: number): string {
  if (typeof at !== 'number') return NO_DAY;
  const date = new Date(Math.floor(at));
  if (Number.isNaN(date.getTime())) return NO_DAY;
  const written = date.toISOString();
  return written.slice(0, written.indexOf('T'));
}

/**
 * What one `usage` event of an agent adds to the day: output plus input, where the part of the
 * input that came from a cache counts a tenth (rounded up). A count that is not a whole number of
 * at least zero counts as zero, and cached input never counts for more than the input it is part of.
 *
 * Guarantees: never throws, also for a value that is no usage at all, which adds zero. The result
 * is a whole number from zero to `Number.MAX_SAFE_INTEGER`, where a larger sum stops. A report
 * with more cached input than input counts its whole input as cached, and cached input without
 * any input adds nothing.
 */
export function weightedTokens(usage: {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}): number {
  const reported: { inputTokens?: unknown; outputTokens?: unknown; cachedInputTokens?: unknown } =
    usage ?? {};
  const input = wholeCount(reported.inputTokens);
  const output = wholeCount(reported.outputTokens);
  const cached = Math.min(wholeCount(reported.cachedInputTokens), input);
  return capped(output + (input - cached) + Math.ceil(cached / 10));
}

/**
 * Tokens recorded for the day that contains `at`. Zero when nothing was recorded for that day or
 * the stored value cannot be read as a day and a whole number of at least zero.
 *
 * Guarantees: a whole number from zero to `Number.MAX_SAFE_INTEGER`, whatever the store holds: a
 * value that is not a string, has another shape, or whose total is negative, fractional, not a
 * number or too large to be exact reads as zero. Nothing is written. Throws only what the store
 * throws.
 */
export function tokensUsed(store: Pick<Store, 'getValue'>, at: number): number {
  return recorded(store.getValue(USAGE_KEY), usageDay(at));
}

/**
 * Add tokens to the day that contains `at` and return the new total. Tokens that are not a whole
 * number of at least zero add nothing. Throws what the store throws.
 *
 * Guarantees: the total is what `tokensUsed` reads for that day afterwards, and it never passes
 * `Number.MAX_SAFE_INTEGER`: a sum beyond it is recorded as that number. The first tokens of a day
 * replace the value of the day before, and a value that cannot be read, in the same place. Nothing
 * is written when nothing is added. One call reads the store once and writes it at most once; an
 * error of either reaches the caller as it was thrown.
 */
export function addTokens(store: Pick<Store, 'getValue' | 'setValue'>, at: number, tokens: number): number {
  const day = usageDay(at);
  const before = recorded(store.getValue(USAGE_KEY), day);
  const added = wholeCount(tokens);
  if (added === 0) return before;
  const total = capped(before + added);
  store.setValue(USAGE_KEY, `${day} ${total}`);
  return total;
}
