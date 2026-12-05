/**
 * Predictable ids for tests. Production ids are random; assertions need to name them.
 */

import type { IdGen } from '../../src/ports.ts';

/** An `IdGen` that counts per prefix: `next('ap')` gives `ap-1`, then `ap-2`. */
export class CounterIds implements IdGen {
  readonly #counters = new Map<string, number>();

  /** The next id for `prefix`. Each prefix has its own sequence, starting at 1. */
  next(prefix: string): string {
    if (prefix === '') throw new Error('CounterIds.next: prefix must not be empty');
    const count = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, count);
    return `${prefix}-${count}`;
  }
}
