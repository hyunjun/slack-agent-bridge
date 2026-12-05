/**
 * Predictable ids for tests. Production ids are random; assertions need to name them.
 *
 * What it promises: `next('ap')` gives `ap-1`, then `ap-2`; each prefix counts on its own, and no
 * id is handed out twice by one generator.
 *
 * Where it is deliberately strict: it refuses every prefix the real generator refuses
 * (`adapters/system.ts`), so a prefix that only the counter would accept cannot pass a test.
 */

import type { IdGen } from '../../src/ports.ts';

/** What an id may start with, as the real generator has it: a short lower-case word. */
const PREFIX = /^[a-z][a-z0-9]{0,15}$/;

/** An `IdGen` that counts per prefix: `next('ap')` gives `ap-1`, then `ap-2`. */
export class CounterIds implements IdGen {
  readonly #counters = new Map<string, number>();

  /**
   * The next id for `prefix`. Each prefix has its own sequence, starting at 1.
   * Throws for a prefix that is not a short lower-case word.
   */
  next(prefix: string): string {
    if (typeof prefix !== 'string' || !PREFIX.test(prefix)) {
      throw new TypeError('CounterIds.next: an id prefix must be a short lower-case word');
    }
    const count = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, count);
    return `${prefix}-${count}`;
  }
}
