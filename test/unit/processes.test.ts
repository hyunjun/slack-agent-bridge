import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';

import {
  createProcessPort,
  groupsToKill,
  type ProcessInfo,
  parseElapsed,
  parseProcesses,
  START_TOLERANCE_MS,
} from '../../src/adapters/processes.ts';

const NOW = 1_700_000_000_000;

describe('parseElapsed', () => {
  const cases: readonly (readonly [string, number | undefined])[] = [
    ['00:00', 0],
    ['00:07', 7],
    ['01:05', 65],
    ['02:03:04', 2 * 3600 + 3 * 60 + 4],
    ['1-00:00:00', 86_400],
    ['08-05:25:22', 8 * 86_400 + 5 * 3600 + 25 * 60 + 22],
    ['  12:34  ', 12 * 60 + 34],
    ['', undefined],
    ['07', undefined],
    ['abc', undefined],
    ['1:2:3:4', undefined],
    ['1-02:03', undefined],
    ['-1:00', undefined],
    ['12:3x', undefined],
  ];
  for (const [text, seconds] of cases) {
    it(`reads ${JSON.stringify(text)} as ${seconds === undefined ? 'nothing' : `${seconds} s`}`, () => {
      assert.equal(parseElapsed(text), seconds);
    });
  }
});

describe('parseProcesses', () => {
  it('reads pid, group and start time, and leaves out exited processes and lines that are no row', () => {
    const output = [
      '    1     1 Ss   08-05:25:22',
      '  115   115 S       01:05',
      '  200   115 R+      00:00',
      '  300   300 Z       00:10',
      '  301   300 Z+      00:10',
      'garbage',
      '  400   400 S       not-a-time',
      '',
    ].join('\n');
    assert.deepEqual(parseProcesses(output, NOW), [
      { pid: 1, pgid: 1, startedAt: NOW - (8 * 86_400 + 5 * 3600 + 25 * 60 + 22) * 1000 },
      { pid: 115, pgid: 115, startedAt: NOW - 65_000 },
      { pid: 200, pgid: 115, startedAt: NOW },
    ]);
  });
});

describe('groupsToKill', () => {
  const RECORDED = NOW - 60_000;
  const row = (pid: number, pgid: number, startedAt: number): ProcessInfo => ({ pid, pgid, startedAt });
  const table: readonly ProcessInfo[] = [
    row(10, 10, RECORDED - 5000), // started before the record was written
    row(11, 10, RECORDED + 30_000), // a later child of the same group
    row(20, 20, RECORDED + 30_000), // a newer group that was given a recorded number
    row(30, 30, RECORDED + START_TOLERANCE_MS), // as old as the resolution of ps can tell
    row(40, 40, RECORDED + START_TOLERANCE_MS + 1),
    row(50, 50, RECORDED - 5000), // the group of this process
    row(1, 1, 0),
  ];

  const cases: readonly (readonly [string, readonly number[], readonly number[]])[] = [
    ['a group with a process older than the record', [10], [10]],
    ['a group whose processes all started after the record', [20], []],
    ['a start time within the resolution of ps counts as old', [30], [30]],
    ['one millisecond beyond that resolution does not', [40], []],
    ['a group without any process', [99], []],
    ['the group of the bridge itself, however old', [50], []],
    ['group 0, group 1 and a negative number', [0, 1, -10], []],
    ['numbers that are no whole numbers', [10.5, Number.NaN, Number.POSITIVE_INFINITY], []],
    ['a group named twice is chosen once', [10, 10], [10]],
    ['each group is judged on its own', [20, 10, 99, 30], [10, 30]],
    ['no groups', [], []],
  ];
  for (const [name, groups, expected] of cases) {
    it(name, () => {
      assert.deepEqual(groupsToKill(groups, table, RECORDED, 50), expected);
    });
  }

  it('without a known own group nothing else changes', () => {
    assert.deepEqual(groupsToKill([10, 50], table, RECORDED, undefined), [10, 50]);
  });
});

describe('createProcessPort, with the system replaced', () => {
  const line = (pid: number, pgid: number, etime: string): string => `${pid} ${pgid} S ${etime}`;

  it('kills the chosen groups and reports none when they are gone', async () => {
    const killed: number[] = [];
    const tables = [
      [line(7, 7, '00:00'), line(100, 100, '10:00'), line(200, 200, '00:01')].join('\n'),
      line(7, 7, '00:00'),
    ];
    const port = createProcessPort({
      readTable: async () => tables.shift() ?? '',
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    // Group 200 started a second ago, long after the record of five minutes ago.
    assert.deepEqual(await port.killGroups([100, 200, 7], NOW - 300_000), []);
    assert.deepEqual(killed, [100]);
  });

  it('reports a killed group that still has processes once the wait is over', async () => {
    const port = createProcessPort({
      readTable: async () => line(100, 100, '10:00'),
      kill: () => {},
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    assert.deepEqual(await port.killGroups([100], NOW - 1000), [100]);
  });

  it('kills nothing and reads the table once when no group qualifies', async () => {
    let reads = 0;
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: async () => {
        reads += 1;
        return line(100, 100, '00:01');
      },
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
    });
    assert.deepEqual(await port.killGroups([100], NOW - 300_000), []);
    assert.deepEqual([reads, killed], [1, []]);
  });

  it('kills nothing when the process table cannot be read, and returns the groups it knows nothing about', async () => {
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: async () => {
        throw new Error('ps is not available');
      },
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
    });
    assert.deepEqual(await port.killGroups([100, 100, 1, 0, 2.5, 300], NOW), [100, 300]);
    assert.deepEqual(killed, []);
  });
});

describe('createProcessPort, with real processes', () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.pid === undefined) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });

  /** A process that leads a group of its own, with nothing of this process's environment. */
  const startSleeper = async (): Promise<{ child: ChildProcess; pgid: number; exited: Promise<void> }> => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
    children.push(child);
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
    });
    await new Promise<void>((resolveSpawn, reject) => {
      child.once('spawn', () => resolveSpawn());
      child.once('error', reject);
    });
    assert.ok(child.pid !== undefined);
    return { child, pgid: child.pid, exited };
  };

  it('removes a group that existed when the record was written', { timeout: 20_000 }, async () => {
    const { pgid, exited } = await startSleeper();
    const port = createProcessPort();
    assert.deepEqual(await port.killGroups([pgid], Date.now() + 5000), []);
    await exited;
  });

  it('leaves alone a group that was created after the record was written', { timeout: 20_000 }, async () => {
    const { child, pgid } = await startSleeper();
    const port = createProcessPort();
    assert.deepEqual(await port.killGroups([pgid], Date.now() - 60_000), []);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.doesNotThrow(() => process.kill(pgid, 0), 'the process is still running');
  });

  it('never signals the group of the process that asks', { timeout: 20_000 }, async () => {
    const own = await new Promise<number>((resolveOwn, reject) => {
      const ps = spawn('ps', ['-o', 'pgid=', '-p', String(process.pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      });
      let out = '';
      ps.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      ps.once('error', reject);
      ps.once('close', () => resolveOwn(Number(out.trim())));
    });
    assert.ok(Number.isSafeInteger(own) && own > 1);
    const port = createProcessPort();
    assert.deepEqual(await port.killGroups([own], Date.now() + 5000), []);
  });
});

describe('bootId', () => {
  it('passes on the value the system gives', async () => {
    const port = createProcessPort({ readBootId: async () => '0f3a9c1e-7b2d-4c55-9e10-aa41c0de5b17' });
    assert.equal(await port.bootId(), '0f3a9c1e-7b2d-4c55-9e10-aa41c0de5b17');
  });

  it('is undefined when the system does not tell, tells nonsense or cannot be asked', async () => {
    const answers: readonly (() => Promise<string | undefined>)[] = [
      async () => undefined,
      async () => '',
      async () => 'two words',
      async () => 'x'.repeat(101),
      async () => 7 as never,
      async () => {
        throw new Error('not readable');
      },
    ];
    for (const readBootId of answers) {
      assert.equal(await createProcessPort({ readBootId }).bootId(), undefined);
    }
  });

  it('reads the same value twice on this machine', async () => {
    const port = createProcessPort();
    const first = await port.bootId();
    assert.equal(await port.bootId(), first);
    if (process.platform === 'darwin' || process.platform === 'linux') {
      assert.ok(first !== undefined, 'macOS and Linux tell when the machine was started');
    }
  });
});
