import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { randomIds, sha256, systemClock } from '../../src/adapters/system.ts';

describe('systemClock', () => {
  it('tells the time of the system', () => {
    const before = Date.now();
    const now = systemClock().now();
    assert.ok(now >= before && now <= Date.now());
  });

  it('runs a function once after the delay and not before', async () => {
    const clock = systemClock();
    const started = performance.now();
    let runs = 0;
    await new Promise<void>((resolveDone) => {
      clock.after(30, () => {
        runs += 1;
        resolveDone();
      });
    });
    const waited = performance.now() - started;
    assert.equal(runs, 1);
    assert.ok(waited >= 30, `ran after ${waited} ms`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 40));
    assert.equal(runs, 1, 'and never again');
  });

  it('does not run a function before its time while the event loop is kept turning', {
    timeout: 20_000,
  }, async () => {
    const clock = systemClock();
    let turning = true;
    const turn = (): void => {
      if (turning) setImmediate(turn);
    };
    turn();
    try {
      for (let round = 0; round < 20; round += 1) {
        // Late in a millisecond of the clock the timers of Node count on: a timer set there
        // comes almost a millisecond before its time when the loop does not rest.
        await new Promise<void>((resolveLate) => {
          const look = (): void => {
            if (process.hrtime.bigint() % 1_000_000n > 850_000n) resolveLate();
            else setImmediate(look);
          };
          look();
        });
        const started = process.hrtime.bigint();
        const waited = await new Promise<number>((resolveDone) => {
          clock.after(5, () => resolveDone(Number(process.hrtime.bigint() - started) / 1e6));
        });
        assert.ok(waited >= 5, `ran after ${waited} ms`);
      }
    } finally {
      turning = false;
    }
  });

  it('does not run a function that was cancelled, and cancelling twice is harmless', async () => {
    const clock = systemClock();
    let ran = false;
    const cancel = clock.after(10, () => {
      ran = true;
    });
    cancel();
    cancel();
    await new Promise((resolveWait) => setTimeout(resolveWait, 40));
    assert.equal(ran, false);
  });

  it('runs a function whose delay is negative or no finite number without delay, but never inside the call', async () => {
    const clock = systemClock();
    for (const ms of [0, -5, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      let ran = false;
      const done = new Promise<void>((resolveDone) => {
        clock.after(ms, () => {
          ran = true;
          resolveDone();
        });
      });
      assert.equal(ran, false, `not inside the call (${ms})`);
      await done;
    }
  });

  it('refuses what is no function at the call, not when the time has come', () => {
    const clock = systemClock();
    for (const fn of [undefined, null, 'tick', 7, {}]) {
      assert.throws(() => clock.after(1, fn as never), TypeError, String(fn));
      assert.throws(() => clock.soon(fn as never), TypeError, String(fn));
    }
  });

  it('does not fire a delay longer than one timer can hold at once', async () => {
    const clock = systemClock();
    // Node says so when it is handed a delay it cannot hold, and then runs the timer at once.
    const warnings: string[] = [];
    const listen = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', listen);
    let ran = false;
    try {
      const cancel = clock.after(2 ** 31 + 1000, () => {
        ran = true;
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 30));
      cancel();
    } finally {
      process.off('warning', listen);
    }
    assert.equal(ran, false);
    assert.deepEqual(warnings, []);
  });

  describe('with the timers of Node in the hands of the test', () => {
    const LONGEST = 2 ** 31 - 1;

    /**
     * Node's timers and the clock they are checked against, in the hands of the test: `asked`
     * lists the delays Node was asked for, and `due()` lets the newest timer come due, `early`
     * milliseconds before its time.
     */
    const inHand = (t: TestContext) => {
      let passed = 0;
      const asked: number[] = [];
      let waiting: (() => void) | undefined;
      t.mock.method(performance, 'now', () => passed);
      t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms: number) => {
        asked.push(ms);
        waiting = fn;
        return undefined;
      }) as unknown as typeof setTimeout);
      const due = (early = 0): void => {
        const fn = waiting;
        waiting = undefined;
        passed += (asked.at(-1) ?? 0) - early;
        fn?.();
      };
      return { asked, due };
    };

    it('follows a timer of Node that came early with one for what is left', (t) => {
      const { asked, due } = inHand(t);
      let runs = 0;
      systemClock().after(5, () => {
        runs += 1;
      });
      due(0.85);
      assert.equal(runs, 0, 'the timer of Node came 0.85 ms early');
      due();
      assert.equal(runs, 1);
      assert.deepEqual(asked, [5, 1], 'what is left is rounded up to a whole millisecond');
    });

    it('waits out a delay longer than one timer can hold in timers that Node can hold, to its end and no longer', (t) => {
      const { asked, due } = inHand(t);
      let runs = 0;
      systemClock().after(2 * LONGEST + 1001, () => {
        runs += 1;
      });

      due();
      due();
      assert.equal(runs, 0, 'two timers of Node are over, the delay is not');
      due();
      assert.equal(runs, 1);
      assert.deepEqual(asked, [LONGEST, LONGEST, 1001]);
    });

    it('does not run a function that was cancelled between two timers of a long delay', (t) => {
      const { asked, due } = inHand(t);
      let runs = 0;
      const cancel = systemClock().after(LONGEST + 1001, () => {
        runs += 1;
      });
      due();
      cancel();
      due();
      due();
      assert.equal(runs, 0);
      assert.deepEqual(asked, [LONGEST, 1001], 'and no further timer is set');
    });
  });

  it('runs soon after what is already waiting, promises included', async () => {
    const clock = systemClock();
    const order: string[] = [];
    await new Promise<void>((resolveDone) => {
      clock.soon(() => {
        order.push('soon');
        resolveDone();
      });
      void Promise.resolve()
        .then(() => order.push('promise 1'))
        .then(() => order.push('promise 2'));
      order.push('sync');
    });
    assert.deepEqual(order, ['sync', 'promise 1', 'promise 2', 'soon']);
  });
});

describe('randomIds', () => {
  it('makes ids of the prefix and 128 random bits, never the same twice', () => {
    const ids = randomIds();
    const seen = new Set<string>();
    for (let index = 0; index < 1000; index += 1) seen.add(ids.next('apr'));
    assert.equal(seen.size, 1000);
    for (const id of seen) assert.match(id, /^apr_[A-Za-z0-9_-]{22}$/);
  });

  it('makes ids of at most 39 characters that need no escaping in a URL, whatever the prefix', () => {
    const ids = randomIds();
    for (const prefix of ['s', 'post', 'call', 'x'.repeat(16)]) {
      const id = ids.next(prefix);
      assert.equal(id.length, prefix.length + 23);
      assert.equal(id.startsWith(`${prefix}_`), true);
      assert.equal(encodeURIComponent(id), id);
    }
  });

  it('refuses a prefix that is not a short lower-case word', () => {
    const ids = randomIds();
    for (const prefix of ['', 'Apr', 'a b', 'a_b', '1a', 'x'.repeat(17), '<@U0000000001>']) {
      assert.throws(() => ids.next(prefix), TypeError, prefix);
    }
    assert.throws(() => ids.next(undefined as never), TypeError);
  });
});

describe('sha256', () => {
  it('gives the known digest of a known text', () => {
    assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('tells texts apart that differ in one character, and reads text as UTF-8', () => {
    assert.notEqual(sha256('rm -rf data'), sha256('rm -rf data '));
    assert.equal(sha256('한'), '89233692031a62c60e6ef602b4cd9f3cb52a6dd8013fe9873c36101a7e3920e0');
  });

  it('digests half of a surrogate pair as the replacement character, as UTF-8 writes it', () => {
    const half = String.fromCharCode(0xd800);
    const otherHalf = String.fromCharCode(0xdc00);
    const replacement = String.fromCharCode(0xfffd);
    assert.equal(sha256(`a${half}b`), sha256(`a${replacement}b`));
    assert.equal(sha256(`a${otherHalf}b`), sha256(`a${replacement}b`));
    assert.notEqual(
      sha256(`a${half}${otherHalf}b`),
      sha256(`a${replacement}${replacement}b`),
      'a whole pair is a character',
    );
  });
});
