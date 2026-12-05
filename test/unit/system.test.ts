import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { randomIds, sha256, systemClock } from '../../src/adapters/system.ts';

describe('systemClock', () => {
  it('tells the time of the system', () => {
    const before = Date.now();
    const now = systemClock().now();
    assert.ok(now >= before && now <= Date.now());
  });

  it('runs a function once after the delay and not before', async () => {
    const clock = systemClock();
    const started = Date.now();
    let runs = 0;
    await new Promise<void>((resolveDone) => {
      clock.after(30, () => {
        runs += 1;
        resolveDone();
      });
    });
    assert.equal(runs, 1);
    assert.ok(Date.now() - started >= 29, 'not early');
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

  it('treats a negative delay and one that is not a number as no delay', async () => {
    const clock = systemClock();
    for (const ms of [-5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      await new Promise<void>((resolveDone) => {
        clock.after(ms, resolveDone);
      });
    }
  });

  it('does not fire a delay longer than one timer can hold at once', async () => {
    const clock = systemClock();
    let ran = false;
    const cancel = clock.after(2 ** 31 + 1000, () => {
      ran = true;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    cancel();
    assert.equal(ran, false);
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
});
