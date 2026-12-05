/**
 * A clock that moves only when a test says so.
 *
 * What it promises:
 *
 * - `now()` changes only inside `advance`, `advanceAndSettle` and `sleep`. Nothing here waits for
 *   real time.
 * - A timer set with `after` fires only inside one of those calls, once, and never after it was
 *   cancelled. Timers fire earliest first; timers due at the same instant fire in the order they
 *   were set.
 * - `soon` is the one part that follows the real event loop, as `Clock` asks: its callback runs on
 *   the next turn of the loop, whatever the fake time is. `settle()` waits for it.
 * - `sleep` plays a machine that was away, in the two ways an operating system treats timers
 *   meanwhile.
 *
 * Where it is deliberately strict:
 *
 * - `after` throws on a delay that is negative or not finite. The real clock runs such a timer
 *   almost at once, which turns a missing or miscalculated delay into a busy loop nobody notices.
 * - `advance`, `advanceAndSettle` and `sleep` throw when they are called from inside a timer.
 * - A timer that keeps setting itself again with no delay is stopped after 100,000 firings, and
 *   `settle()` gives up on `soon` callbacks that keep handing in new ones.
 */

import type { Clock } from '../../src/ports.ts';

/** Where a ManualClock starts unless told otherwise: 2023-11-14T22:13:20Z, a round number of seconds. */
export const CLOCK_EPOCH_MS = 1_700_000_000_000;

/** Timers one advance or one sleep may fire. A timer that keeps rescheduling itself with no delay trips this. */
const MAX_FIRINGS_PER_ADVANCE = 100_000;

/** Turns of the event loop one `settle()` may take. `soon` callbacks that keep handing in new ones trip this. */
const MAX_SETTLE_TURNS = 10_000;

/**
 * What the timers of a machine do while it is asleep.
 *
 * `fire`: they keep counting, as on macOS, and the ones that fell due fire when the machine wakes.
 *
 * `hold`: they stand still, as on Linux, and go on from where they were when the machine wakes.
 */
export type SleepMode = 'fire' | 'hold';

type Timer = { due: number; order: number; fn: () => void };

/** Callbacks handed to `soon` of any `ManualClock` that have not run yet. */
let soonWaiting = 0;

/**
 * Resolves when everything that was already set in motion has run.
 *
 * That is exactly: every promise callback that is queued when it is called, every callback handed
 * to `soon` of any `ManualClock` that has not run yet, and whatever those queue in turn, be it
 * more promise callbacks or more `soon` callbacks. It takes one turn of the real event loop (the
 * promise callbacks queued before it run first), and one more for as long as a `soon` callback is
 * still waiting.
 *
 * It does not wait for what only the test can move: a timer of a `ManualClock` fires inside
 * `advance`, `advanceAndSettle` or `sleep` and nowhere else. It does not wait for real timers or
 * for input and output either.
 */
export async function settle(): Promise<void> {
  for (let turns = 0; ; turns += 1) {
    if (turns >= MAX_SETTLE_TURNS) {
      throw new Error(`settle: soon callbacks kept handing in new ones for ${MAX_SETTLE_TURNS} turns`);
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if (soonWaiting === 0) return;
  }
}

/** A `Clock` driven by the test. Time never moves on its own. */
export class ManualClock implements Clock {
  #now: number;
  #order = 0;
  #advancing = false;
  readonly #timers = new Set<Timer>();

  /** @param startMs Initial `now()`, `CLOCK_EPOCH_MS` by default. */
  constructor(startMs: number = CLOCK_EPOCH_MS) {
    this.#now = startMs;
  }

  /**
   * Current fake time. While a timer runs inside `advance` or `advanceAndSettle` this is exactly
   * the time the timer was due; a timer that fires late, after `sleep`, sees the time it fires at.
   */
  now(): number {
    return this.#now;
  }

  /**
   * Schedule `fn` once, `ms` from now. Returns a function that cancels it.
   * Throws on a negative or non-finite delay: a real timer would run such a callback almost at
   * once, which turns a missing or miscalculated delay into a busy loop nobody notices.
   */
  after(ms: number, fn: () => void): () => void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`ManualClock.after: delay must be a finite number >= 0, got ${ms}`);
    }
    const timer: Timer = { due: this.#now + ms, order: this.#order, fn };
    this.#order += 1;
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  }

  /**
   * Run `fn` on the next turn of the real event loop: after every promise callback that is
   * already queued, and after the callbacks handed to `soon` before it. The fake time has no part
   * in it: no advance is needed, and `advance` and `sleep`, which return before the loop turns,
   * never run it. `settle()` and `advanceAndSettle` wait for it.
   *
   * `fn` runs outside every call of the test, so nothing here catches what it throws: as with the
   * real clock, that is an uncaught exception.
   */
  soon(fn: () => void): void {
    if (typeof fn !== 'function') throw new TypeError('ManualClock.soon: fn must be a function');
    soonWaiting += 1;
    setImmediate(() => {
      soonWaiting -= 1;
      fn();
    });
  }

  /** How many timers are scheduled and neither fired nor cancelled. Callbacks handed to `soon` are no timers. */
  pending(): number {
    return this.#timers.size;
  }

  /**
   * Move time forward by `ms` and run every timer that falls due, earliest first; timers due at the
   * same instant run in the order they were scheduled. A timer scheduled by a running timer fires
   * in the same call when it is due inside the window. An exception from a timer propagates.
   */
  advance(ms: number): void {
    const target = this.#begin('advance', ms);
    try {
      for (let fired = 0; this.#fireNext(target); fired += 1) assertNoStorm(fired);
      this.#now = target;
    } finally {
      this.#advancing = false;
    }
  }

  /**
   * Like `advance`, but everything `settle()` waits for runs before the first timer, after every
   * timer and at the end: promise callbacks and `soon` callbacks. A timer that an awaited
   * continuation schedules is therefore placed relative to the instant its cause fired, not
   * relative to the end of the window, and still fires when it is due inside it.
   */
  async advanceAndSettle(ms: number): Promise<void> {
    await settle();
    const target = this.#begin('advance', ms);
    try {
      for (let fired = 0; this.#fireNext(target); fired += 1) {
        assertNoStorm(fired);
        await settle();
      }
      this.#now = target;
    } finally {
      this.#advancing = false;
    }
    await settle();
  }

  /**
   * The machine was away for `ms`: asleep, or stopped. What the timers did meanwhile depends on
   * the operating system, and `mode` says which one is played.
   *
   * `fire`, as on macOS, where timers keep counting during sleep: the time jumps by `ms`, and then
   * every timer that is due fires, in the order in which they fell due. Each of them sees the time
   * AFTER the jump, not the time it was due. A timer that a firing timer cancels does not fire,
   * and one it sets with no delay fires in the same call.
   *
   * `hold`, as on Linux, where timers stand still during sleep: the time jumps by `ms`, no timer
   * fires, and every pending timer keeps the delay it had left. A timer that had 70 ms to go
   * fires once the clock is advanced by 70 ms more.
   *
   * Like `advance` it returns before any promise callback or `soon` callback has run; follow it
   * with `settle()` where the code under test awaits. An exception from a timer propagates, and
   * the timers that were due behind it fire with the next advance.
   */
  sleep(ms: number, mode: SleepMode): void {
    if (mode !== 'fire' && mode !== 'hold') {
      throw new TypeError(`ManualClock.sleep: mode must be 'fire' or 'hold', got ${String(mode)}`);
    }
    const target = this.#begin('sleep', ms);
    try {
      // The jump comes first: whatever fires now is overdue and sees the time after it.
      this.#now = target;
      if (mode === 'hold') {
        for (const timer of this.#timers) timer.due += ms;
        return;
      }
      for (let fired = 0; this.#fireNext(target); fired += 1) assertNoStorm(fired);
    } finally {
      this.#advancing = false;
    }
  }

  /** Validate a move of the clock and mark it as running. Returns the time it ends at. */
  #begin(method: 'advance' | 'sleep', ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`ManualClock.${method}: ms must be a finite number >= 0, got ${ms}`);
    }
    if (this.#advancing) throw new Error(`ManualClock.${method}: already advancing`);
    this.#advancing = true;
    return this.#now + ms;
  }

  /**
   * Run the earliest timer due at or before `target`. False when there is none.
   *
   * The timer sees the instant it was due. One that is overdue, because the clock has slept past
   * it, sees the time as it is: time never goes back.
   */
  #fireNext(target: number): boolean {
    let next: Timer | undefined;
    for (const timer of this.#timers) {
      if (timer.due > target) continue;
      if (
        next === undefined ||
        timer.due < next.due ||
        (timer.due === next.due && timer.order < next.order)
      ) {
        next = timer;
      }
    }
    if (next === undefined) return false;
    this.#timers.delete(next);
    this.#now = Math.max(this.#now, next.due);
    next.fn();
    return true;
  }
}

function assertNoStorm(fired: number): void {
  if (fired >= MAX_FIRINGS_PER_ADVANCE) {
    throw new Error(`ManualClock: more than ${MAX_FIRINGS_PER_ADVANCE} timers fired in one advance or sleep`);
  }
}
