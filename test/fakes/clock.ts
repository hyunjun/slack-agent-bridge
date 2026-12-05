/**
 * A clock that moves only when a test says so.
 *
 * Nothing here waits for real time. `advance` fires timers synchronously; `advanceAndSettle` also
 * lets promise callbacks run between timers, which is what code that awaits between timers needs.
 */

import type { Clock } from '../../src/ports.ts';

/** Where a ManualClock starts unless told otherwise: 2023-11-14T22:13:20Z, a round number of seconds. */
export const CLOCK_EPOCH_MS = 1_700_000_000_000;

/** Timers one advance may fire. A timer that keeps rescheduling itself with no delay trips this. */
const MAX_FIRINGS_PER_ADVANCE = 100_000;

type Timer = { due: number; order: number; fn: () => void };

/**
 * Let every promise callback that is already queued run, including the ones they queue in turn.
 * One trip through the event loop is enough: the microtask queue drains completely before it.
 */
export function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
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

  /** Current fake time. While a timer runs this is exactly the time the timer was due. */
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

  /** How many timers are scheduled and neither fired nor cancelled. */
  pending(): number {
    return this.#timers.size;
  }

  /**
   * Move time forward by `ms` and run every timer that falls due, earliest first; timers due at the
   * same instant run in the order they were scheduled. A timer scheduled by a running timer fires
   * in the same call when it is due inside the window. An exception from a timer propagates.
   */
  advance(ms: number): void {
    const target = this.#begin(ms);
    try {
      for (let fired = 0; this.#fireNext(target); fired += 1) assertNoStorm(fired);
      this.#now = target;
    } finally {
      this.#advancing = false;
    }
  }

  /**
   * Like `advance`, but promise callbacks run before the first timer, after every timer and at the
   * end. A timer that an awaited continuation schedules is therefore placed relative to the instant
   * its cause fired, not relative to the end of the window, and still fires when it is due inside it.
   */
  async advanceAndSettle(ms: number): Promise<void> {
    await settle();
    const target = this.#begin(ms);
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

  /** Validate an advance and mark it as running. Returns the time it ends at. */
  #begin(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`ManualClock.advance: ms must be a finite number >= 0, got ${ms}`);
    }
    if (this.#advancing) throw new Error('ManualClock.advance: already advancing');
    this.#advancing = true;
    return this.#now + ms;
  }

  /** Run the earliest timer due at or before `target`. False when there is none. */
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
    this.#now = next.due;
    next.fn();
    return true;
  }
}

function assertNoStorm(fired: number): void {
  if (fired >= MAX_FIRINGS_PER_ADVANCE) {
    throw new Error(`ManualClock.advance: more than ${MAX_FIRINGS_PER_ADVANCE} timers fired in one advance`);
  }
}
