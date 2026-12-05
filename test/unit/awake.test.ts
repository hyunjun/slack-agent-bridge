import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';

import { createAwakePort } from '../../src/adapters/awake.ts';
import type { Logger } from '../../src/ports.ts';

function quietLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return { warnings, info: () => {}, warn: (message) => warnings.push(message), error: () => {} };
}

describe('createAwakePort', () => {
  it('offers nothing on a system where the bridge cannot keep the machine awake', () => {
    assert.equal(createAwakePort({ logger: quietLogger(), platform: 'linux' }), undefined);
    assert.equal(createAwakePort({ logger: quietLogger(), platform: 'win32' }), undefined);
  });

  it('keeps the machine awake from the first hold to the last release', () => {
    const log: string[] = [];
    const port = createAwakePort({
      logger: quietLogger(),
      platform: 'darwin',
      pid: 4242,
      start: (pid) => {
        log.push(`start ${pid}`);
        return () => log.push('stop');
      },
    });
    assert.ok(port !== undefined);
    const first = port.hold();
    const second = port.hold();
    assert.deepEqual(log, ['start 4242']);
    first();
    assert.deepEqual(log, ['start 4242'], 'one hold is still there');
    second();
    assert.deepEqual(log, ['start 4242', 'stop']);
    const third = port.hold();
    third();
    assert.deepEqual(log, ['start 4242', 'stop', 'start 4242', 'stop']);
  });

  it('counts a hold that is released twice once', () => {
    const log: string[] = [];
    const port = createAwakePort({
      logger: quietLogger(),
      platform: 'darwin',
      start: () => {
        log.push('start');
        return () => log.push('stop');
      },
    });
    assert.ok(port !== undefined);
    const first = port.hold();
    const second = port.hold();
    first();
    first();
    assert.deepEqual(log, ['start'], 'the second hold is not released by releasing the first twice');
    second();
    assert.deepEqual(log, ['start', 'stop']);
  });

  it('does not throw when the helper cannot be started or ended, and says so once per start', () => {
    const logger = quietLogger();
    const failing = createAwakePort({
      logger,
      platform: 'darwin',
      start: () => {
        throw new Error('no such program');
      },
    });
    assert.ok(failing !== undefined);
    const release = failing.hold();
    release();
    assert.deepEqual(logger.warnings, ['the machine could not be kept awake']);

    const stubborn = createAwakePort({
      logger: quietLogger(),
      platform: 'darwin',
      start: () => () => {
        throw new Error('already gone');
      },
    });
    assert.ok(stubborn !== undefined);
    assert.doesNotThrow(() => stubborn.hold()());
  });

  it('starts the system helper for this process and ends it with the release', {
    skip: process.platform === 'darwin' ? false : 'the helper exists on macOS only',
    timeout: 20_000,
  }, async () => {
    const helpers = (): string[] =>
      execFileSync('ps', ['-A', '-o', 'command='], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      })
        .split('\n')
        .filter((line) => line.includes(`caffeinate -i -w ${process.pid}`));
    const port = createAwakePort({ logger: quietLogger() });
    assert.ok(port !== undefined);
    const release = port.hold();
    const deadline = Date.now() + 5000;
    while (helpers().length === 0 && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.equal(helpers().length, 1, 'the helper is running');
    release();
    while (helpers().length > 0 && Date.now() < deadline + 5000) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.deepEqual(helpers(), [], 'the helper has ended');
  });
});
