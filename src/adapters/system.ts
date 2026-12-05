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
 * `after` never fires early: when a timer of Node runs, the time that has really passed is read
 * from a clock that only moves forward, and what is left of the delay is waited out. Node runs a
 * timer up to a millisecond before its time (measured: a timer of 5 ms after 4.1 ms, whenever the
 * event loop is kept busy) and holds no delay beyond `LONGEST_TIMER_MS`. A delay that is negative
 * or no finite number runs on the next turn of the timers, never inside the call.
 *
 * `after` and `soon` throw a `TypeError` for what is no function, at the call: it would otherwise
 * be thrown into the event loop when the time has come. What `fn` itself throws is not caught: it
 * is an uncaught exception of the process.
 */
export function systemClock(): Clock {
  return {
    now: () => Date.now(),
    after(ms, fn) {
      if (typeof fn !== 'function') throw new TypeError('a timer runs a function');
      const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
      const started = performance.now();
      let timer: NodeJS.Timeout | undefined;
      let cancelled = false;
      const step = (): void => {
        if (cancelled) return;
        const left = wait - (performance.now() - started);
        if (left > 0) {
          timer = setTimeout(step, Math.min(Math.ceil(left), LONGEST_TIMER_MS));
          return;
        }
        fn();
      };
      timer = setTimeout(step, Math.min(Math.ceil(wait), LONGEST_TIMER_MS));
      return () => {
        cancelled = true;
        clearTimeout(timer);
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

/**
 * SHA-256 of a text as it is written in UTF-8, as lower-case hexadecimal. Half of a surrogate
 * pair has no such writing and is digested as the replacement character: texts that differ only
 * in such halves have one digest.
 */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
