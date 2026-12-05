import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAwakePort, HELPER_STARTS } from '../../src/adapters/awake.ts';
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

  it('does not throw when the logger fails as well', () => {
    const broken: Logger = {
      info: () => {},
      error: () => {},
      warn: () => {
        throw new Error('the log is gone');
      },
    };
    const port = createAwakePort({
      logger: broken,
      platform: 'darwin',
      start: () => {
        throw new Error('no such program');
      },
    });
    assert.ok(port !== undefined);
    let release: () => void = () => {};
    assert.doesNotThrow(() => {
      release = port.hold();
    });
    assert.doesNotThrow(() => release());
  });

  it('starts the helper anew for a first hold that follows a start that failed', () => {
    let starts = 0;
    const port = createAwakePort({
      logger: quietLogger(),
      platform: 'darwin',
      start: () => {
        starts += 1;
        if (starts === 1) throw new Error('no such program');
        return () => {};
      },
    });
    assert.ok(port !== undefined);
    const first = port.hold();
    port.hold()();
    assert.equal(starts, 1, 'a second hold does not start it');
    first();
    port.hold()();
    assert.equal(starts, 2);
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

describe('the system helper', {
  skip: process.platform === 'darwin' ? false : 'the helper exists on macOS only',
}, () => {
  const scratch: string[] = [];
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** The process ids of the helpers that watch `pid`, as the system lists them now. */
  const helpersOf = (pid: number): number[] =>
    execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'command='], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    })
      .split('\n')
      .map((line) => /^\s*(\d+)\s.*caffeinate -i -w (\d+)\s*$/.exec(line))
      .filter((match) => match !== null && Number(match[2]) === pid)
      .map((match) => Number(match?.[1]));

  /** Looks every few milliseconds until `found` gives something, for five seconds at most. */
  const until = async <T>(found: () => T | undefined): Promise<T | undefined> => {
    for (const deadline = Date.now() + 5000; ; ) {
      const value = found();
      if (value !== undefined || Date.now() >= deadline) return value;
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  };

  const AGAIN = 'the helper that keeps the machine awake ended and is started again';
  const GIVEN_UP = 'the machine is no longer kept awake: its helper keeps ending';

  it('is started again when it ends by itself while a hold lasts', { timeout: 30_000 }, async () => {
    const logger = quietLogger();
    const port = createAwakePort({ logger });
    assert.ok(port !== undefined);
    const release = port.hold();
    try {
      const first = await until(() => helpersOf(process.pid)[0]);
      assert.ok(first !== undefined, 'the helper is running');
      // Somebody ends the helper: it watches this very process, so it is the one of this test.
      process.kill(first, 'SIGKILL');
      const second = await until(() => helpersOf(process.pid).find((pid) => pid !== first));
      assert.ok(second !== undefined, 'another helper is running');
      assert.deepEqual(helpersOf(process.pid), [second], 'and it is the only one');
      assert.deepEqual(logger.warnings, [AGAIN]);
    } finally {
      release();
    }
    assert.equal(await until(() => (helpersOf(process.pid).length === 0 ? true : undefined)), true);
    assert.deepEqual(logger.warnings, [AGAIN], 'the end that the release brings is not one to speak of');
  });

  it('is not started for ever when it cannot stay up, and the log says so', { timeout: 30_000 }, async () => {
    // A process id nothing has: the helper that is told to watch it ends at once.
    const gone = await new Promise<number>((resolveGone, reject) => {
      const child = spawn('/usr/bin/true', [], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
      child.once('error', reject);
      child.once('exit', () => resolveGone(child.pid ?? 0));
    });
    assert.ok(gone > 1);
    const logger = quietLogger();
    const port = createAwakePort({ logger, pid: gone });
    assert.ok(port !== undefined);
    const release = port.hold();
    assert.equal(await until(() => (logger.warnings.includes(GIVEN_UP) ? true : undefined)), true);
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    assert.deepEqual(logger.warnings, [...Array.from({ length: HELPER_STARTS - 1 }, () => AGAIN), GIVEN_UP]);
    assert.deepEqual(helpersOf(gone), []);
    assert.doesNotThrow(() => release());
  });

  it('ends when the process it watches dies without a release', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-awake-'));
    scratch.push(dir);
    const module = pathToFileURL(fileURLToPath(new URL('../../src/adapters/awake.ts', import.meta.url))).href;
    const script = join(dir, 'holder.mjs');
    writeFileSync(
      script,
      [
        `import { createAwakePort } from ${JSON.stringify(module)};`,
        'const port = createAwakePort({ logger: { info() {}, warn() {}, error() {} } });',
        'port.hold();',
        "process.stdout.write('held\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    // The child gets nothing of this process's environment.
    const holder = spawn(process.execPath, [script], {
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(holder);
    const pid = holder.pid;
    assert.ok(pid !== undefined);
    await new Promise<void>((resolveHeld, reject) => {
      holder.once('error', reject);
      holder.once('exit', () => reject(new Error('the holder ended before it held')));
      holder.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        if (chunk.includes('held')) resolveHeld();
      });
    });
    assert.ok((await until(() => helpersOf(pid)[0])) !== undefined, 'the helper of the holder is running');

    holder.kill('SIGKILL');

    assert.equal(
      await until(() => (helpersOf(pid).length === 0 ? true : undefined)),
      true,
      'the helper has ended',
    );
  });
});
