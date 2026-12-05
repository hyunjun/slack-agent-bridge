/**
 * The small ports the operating system provides directly: the clock, random ids and a digest.
 */

import { createHash, randomBytes } from 'node:crypto';

import type { Clock, IdGen } from '../ports.ts';

/** The longest delay a Node timer can hold; a longer one would fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * The real clock.
 *
 * `after` never fires early: a delay beyond what one timer can hold is waited out in several
 * steps. A delay that is negative or not a number runs on the next turn of the timers.
 */
export function systemClock(): Clock {
  return {
    now: () => Date.now(),
    after(ms, fn) {
      let left = Number.isFinite(ms) && ms > 0 ? ms : 0;
      let timer: NodeJS.Timeout | undefined;
      let cancelled = false;
      const step = (): void => {
        if (cancelled) return;
        if (left <= 0) {
          fn();
          return;
        }
        const wait = Math.min(left, LONGEST_TIMER_MS);
        left -= wait;
        timer = setTimeout(step, wait);
      };
      if (left === 0) timer = setTimeout(step, 0);
      else step();
      return () => {
        cancelled = true;
        if (timer !== undefined) clearTimeout(timer);
      };
    },
    soon(fn) {
      setImmediate(fn);
    },
  };
}

/** What an id may start with: a short lower-case word. */
const PREFIX = /^[a-z][a-z0-9]{0,15}$/;

/**
 * Ids nobody can guess: the prefix, an underscore and 128 random bits in URL-safe base64, such as
 * `apr_3q2-7wEAAQIDBAUGBwgJCg`. Throws for a prefix that is not a short lower-case word, so that
 * an id can always be told apart from text.
 */
export function randomIds(): IdGen {
  return {
    next(prefix) {
      if (typeof prefix !== 'string' || !PREFIX.test(prefix)) {
        throw new TypeError('an id prefix must be a short lower-case word');
      }
      return `${prefix}_${randomBytes(16).toString('base64url')}`;
    },
  };
}

/** SHA-256 of a text, as lower-case hexadecimal. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
