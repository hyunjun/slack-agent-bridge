import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      '  400   400 S',
      '  401   401 S       00:10 more',
      'PID  PGID STAT    ELAPSED',
      '',
    ].join('\n');
    assert.deepEqual(parseProcesses(output, NOW), [
      { pid: 1, pgid: 1, startedAt: NOW - (8 * 86_400 + 5 * 3600 + 25 * 60 + 22) * 1000 },
      { pid: 115, pgid: 115, startedAt: NOW - 65_000 },
      { pid: 200, pgid: 115, startedAt: NOW },
    ]);
  });

  it('lists a process whose age it cannot read as one that has only just started', () => {
    const output = [
      '  400   400 S       not-a-time',
      '  401   400 S          00:-1',
      '  402   400 S              -',
      // An elapsed time of three million years: the start would lie long before the epoch.
      '  403   400 S  1158050441-07:00:15',
      '  404   400 S       00:07',
    ].join('\n');
    assert.deepEqual(parseProcesses(output, NOW), [
      { pid: 400, pgid: 400, startedAt: NOW },
      { pid: 401, pgid: 400, startedAt: NOW },
      { pid: 402, pgid: 400, startedAt: NOW },
      { pid: 403, pgid: 400, startedAt: NOW },
      { pid: 404, pgid: 400, startedAt: NOW - 7000 },
    ]);
  });

  it('reads days written with one digit or with two, in columns of any width', () => {
    const output = [
      '    1     1 Ss   08-14:12:52',
      '      1       1 Ss   1-02:03:04',
      ' 215340  215337 Sl         12:34',
      '7 7 R 123-00:00:01',
    ].join('\n');
    assert.deepEqual(
      parseProcesses(output, NOW).map((row) => [row.pid, row.pgid, (NOW - row.startedAt) / 1000]),
      [
        [1, 1, 8 * 86_400 + 14 * 3600 + 12 * 60 + 52],
        [1, 1, 86_400 + 2 * 3600 + 3 * 60 + 4],
        [215_340, 215_337, 12 * 60 + 34],
        [7, 7, 123 * 86_400 + 1],
      ],
    );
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
  /** The row of the bridge itself, process 7: every table that is believed shows it. */
  const OWN = line(7, 7, '00:00');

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
      readTable: async () => [OWN, line(100, 100, '10:00')].join('\n'),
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
        return [OWN, line(100, 100, '00:01')].join('\n');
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

  it('takes a process that started before the record for old, however long ps takes to answer', async () => {
    // The clock moves by three seconds while the table is read: `ps` on a machine under load.
    let clock = NOW;
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: async () => {
        clock += 3000;
        return [OWN, line(100, 100, '00:00')].join('\n');
      },
      kill: (pgid) => killed.push(pgid),
      now: () => clock,
      ownPid: 7,
      settleMs: 0,
    });
    // `ps` was asked half a second after the record was written and found the group in its
    // first second: it can have started before the record, whenever the answer arrived.
    await port.killGroups([100], NOW - 500);
    assert.deepEqual(killed, [100]);
  });

  it('spares a group that started after the record, however long ps takes to answer', async () => {
    let clock = NOW;
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: async () => {
        clock += 3000;
        return [OWN, line(100, 100, '00:00')].join('\n');
      },
      kill: (pgid) => killed.push(pgid),
      now: () => clock,
      ownPid: 7,
      settleMs: 0,
    });
    // In its first second when `ps` began to read, and the record is older than the tolerance.
    assert.deepEqual(await port.killGroups([100], NOW - START_TOLERANCE_MS - 1), []);
    assert.deepEqual(killed, []);
  });

  it('takes a process whose age the table does not tell for one that is there and has only just started', async () => {
    const killed: number[] = [];
    const tables = [
      [OWN, line(100, 100, '10:00'), line(300, 300, '-')].join('\n'),
      // All that is left of group 100 is a process the table tells no age of.
      [OWN, line(101, 100, '-'), line(300, 300, '-')].join('\n'),
      [OWN, line(300, 300, '-')].join('\n'),
      OWN,
    ];
    const port = createProcessPort({
      readTable: async () => tables.shift() ?? '',
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    // Against a record of a minute ago group 300 is a newer group, and group 100 is still there.
    assert.deepEqual(await port.killGroups([100, 300], NOW - 60_000), [100]);
    assert.deepEqual(killed, [100]);
    // Against the present moment it is one of the groups to remove.
    assert.deepEqual(await port.killGroups([300], NOW), []);
    assert.deepEqual(killed, [100, 300]);
  });

  it('never kills the group of the bridge, however old the table says it is', async () => {
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: async () => [line(7, 42, '10:00'), line(8, 42, '10:00'), line(100, 100, '10:00')].join('\n'),
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    await port.killGroups([42, 100], NOW);
    assert.deepEqual(killed, [100]);
  });

  describe('believes no table that does not show the bridge itself and how old it is', () => {
    const tables: readonly (readonly [string, string])[] = [
      ['an empty answer', ''],
      ['a table that was cut off before the row of the bridge', line(100, 100, '10:00')],
      [
        'a table that was cut off inside the row of the bridge',
        [line(100, 100, '10:00'), '7 7 S'].join('\n'),
      ],
      ['an answer that is no table', 'ps: illegal option -- o\nusage: ps [-AaCcEefhjlMmrSTvwXx]'],
      ['a table in which the bridge has exited', [line(100, 100, '10:00'), '7 7 Z 00:00'].join('\n')],
      [
        'a table that tells ages in a way that cannot be read',
        [line(100, 100, '10m'), line(7, 7, '2h')].join('\n'),
      ],
      [
        'a table in which the bridge started before the epoch',
        [line(100, 100, '10:00'), line(7, 7, '1158050441-07:00:15')].join('\n'),
      ],
    ];
    for (const [name, output] of tables) {
      it(`${name}: nothing is killed and every group is returned`, async () => {
        const killed: number[] = [];
        const port = createProcessPort({
          readTable: async () => output,
          kill: (pgid) => killed.push(pgid),
          now: () => NOW,
          ownPid: 7,
          settleMs: 0,
        });
        assert.deepEqual(await port.killGroups([100, 7, 1, 300], NOW), [100, 7, 300]);
        assert.deepEqual(killed, []);
      });
    }

    it('after the kill: every killed group counts as alive', async () => {
      const tables = [[OWN, line(100, 100, '10:00'), line(300, 300, '10:00')].join('\n'), ''];
      const killed: number[] = [];
      const port = createProcessPort({
        readTable: async () => tables.shift() ?? '',
        kill: (pgid) => killed.push(pgid),
        now: () => NOW,
        ownPid: 7,
        settleMs: 0,
      });
      assert.deepEqual(await port.killGroups([100, 300], NOW), [100, 300]);
      assert.deepEqual(killed, [100, 300]);
    });
  });

  it('reports every killed group when the table cannot be read after the kill', async () => {
    let reads = 0;
    const port = createProcessPort({
      readTable: async () => {
        reads += 1;
        if (reads > 1) throw new Error('ps is not available any more');
        return [OWN, line(100, 100, '10:00'), line(300, 300, '10:00')].join('\n');
      },
      kill: () => {},
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    assert.deepEqual(await port.killGroups([100, 300], NOW), [100, 300]);
  });

  it('does not reject when a kill throws, and goes on to the next group', async () => {
    const tried: number[] = [];
    const tables = [
      [OWN, line(100, 100, '10:00'), line(300, 300, '10:00')].join('\n'),
      [OWN, line(100, 100, '10:00')].join('\n'),
    ];
    const port = createProcessPort({
      readTable: async () => tables.shift() ?? '',
      kill: (pgid) => {
        tried.push(pgid);
        if (pgid === 100) throw new Error('not permitted');
      },
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    assert.deepEqual(await port.killGroups([100, 300], NOW), [100]);
    assert.deepEqual(tried, [100, 300]);
  });

  it('takes what is no list of groups for no groups', async () => {
    const killed: number[] = [];
    const readable = createProcessPort({
      readTable: async () => [OWN, line(100, 100, '10:00')].join('\n'),
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    const unreadable = createProcessPort({
      readTable: async () => '',
      now: () => NOW,
      ownPid: 7,
      settleMs: 0,
    });
    for (const groups of [undefined, null, 100, '100', { 0: 100, length: 1 }]) {
      assert.deepEqual(await readable.killGroups(groups as never, NOW), []);
      assert.deepEqual(await unreadable.killGroups(groups as never, NOW), []);
    }
    assert.deepEqual(killed, []);
  });

  describe('the wait for killed groups to disappear', () => {
    /** A port whose clock moves by `step` milliseconds with every reading of the table. */
    const waiting = (tables: string[], settleMs: number, step = 50) => {
      let clock = NOW;
      let reads = 0;
      const port = createProcessPort({
        readTable: async () => {
          reads += 1;
          clock += step;
          return tables.length > 1 ? (tables.shift() ?? '') : (tables[0] ?? '');
        },
        kill: () => {},
        now: () => clock,
        ownPid: 7,
        settleMs,
      });
      return { port, reads: () => reads };
    };
    const BOTH = [OWN, line(100, 100, '10:00'), line(300, 300, '10:00')].join('\n');
    const ONE = [OWN, line(300, 300, '10:00')].join('\n');

    it('looks again until they are gone', { timeout: 10_000 }, async () => {
      const { port, reads } = waiting([BOTH, BOTH, ONE, ONE, OWN], 60_000);
      assert.deepEqual(await port.killGroups([100, 300], NOW + 60_000), []);
      assert.equal(reads(), 5, 'the table before the kill and four looks after it');
    });

    it('ends when the time is over and reports the groups that are left', { timeout: 10_000 }, async () => {
      const { port, reads } = waiting([BOTH, BOTH, ONE], 150);
      assert.deepEqual(await port.killGroups([100, 300], NOW + 60_000), [300]);
      assert.equal(reads() <= 5, true, `${reads()} readings`);
    });

    it('ends with the first look after the time is over, however long the looks take', {
      timeout: 10_000,
    }, async () => {
      // Every reading takes a second: `ps` on a machine under load.
      const { port, reads } = waiting([BOTH], 150, 1000);
      assert.deepEqual(await port.killGroups([100, 300], NOW + 60_000), [100, 300]);
      assert.equal(reads(), 2, 'the table before the kill and one look after it');
    });

    it('ends also where the clock stands still', { timeout: 10_000 }, async () => {
      const { port, reads } = waiting([BOTH], 100, 0);
      assert.deepEqual(await port.killGroups([100, 300], NOW), [100, 300]);
      assert.equal(
        reads(),
        4,
        'the table before the kill and one look for every step of the wait, and one more',
      );
    });

    it('is no wait at all when it is not a positive number of milliseconds', {
      timeout: 10_000,
    }, async () => {
      for (const settleMs of [0, -5, Number.NaN]) {
        const { port, reads } = waiting([BOTH], settleMs, 0);
        assert.deepEqual(await port.killGroups([100], NOW), [100], String(settleMs));
        assert.equal(reads(), 2, String(settleMs));
      }
    });
  });

  it('does not wait for a table that never comes', { timeout: 10_000 }, async () => {
    const killed: number[] = [];
    const port = createProcessPort({
      readTable: () => new Promise<string>(() => {}),
      kill: (pgid) => killed.push(pgid),
      now: () => NOW,
      ownPid: 7,
      readLimitMs: 20,
    });
    assert.deepEqual(await port.killGroups([100, 300], NOW), [100, 300]);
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

  /** The processes of a group that are running now, as the system lists them. */
  const membersOf = (pgid: number): number[] =>
    execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    })
      .split('\n')
      .map((row) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(row))
      .filter((match) => match !== null && Number(match[2]) === pgid && match[3]?.startsWith('Z') !== true)
      .map((match) => Number(match?.[1]));

  it('kills every process of a group, not only the one that leads it', { timeout: 20_000 }, async () => {
    // A shell that leads the group, and two commands that stay in it when only the shell is killed.
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & sleep 30 & wait'], {
      detached: true,
      stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin' },
    });
    children.push(child);
    await new Promise<void>((resolveSpawn, reject) => {
      child.once('spawn', () => resolveSpawn());
      child.once('error', reject);
    });
    const pgid = child.pid;
    assert.ok(pgid !== undefined);
    for (const deadline = Date.now() + 5000; membersOf(pgid).length < 3 && Date.now() < deadline; ) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    assert.equal(membersOf(pgid).length, 3, 'the shell and its two commands');

    // The record is written now, a moment after the commands started, as the bridge writes it.
    assert.deepEqual(await createProcessPort().killGroups([pgid], Date.now()), []);
    assert.deepEqual(membersOf(pgid), []);
  });

  it('asks the ps of the system, whatever the PATH of the bridge leads to', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-ps-'));
    const before = process.env.PATH;
    try {
      // A program called `ps` that answers nothing and leaves a mark beside itself when it is run.
      writeFileSync(join(dir, 'ps'), '#!/bin/sh\n: > "$0.ran"\n', { mode: 0o755 });
      process.env.PATH = `${dir}:${before ?? ''}`;
      // No process has this number, so nothing is killed whatever the table says.
      assert.deepEqual(await createProcessPort().killGroups([2_000_000_000], Date.now()), []);
      assert.equal(existsSync(join(dir, 'ps.ran')), false, 'the planted ps was not run');
    } finally {
      if (before === undefined) delete process.env.PATH;
      else process.env.PATH = before;
      rmSync(dir, { recursive: true, force: true });
    }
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
      () => {
        throw new Error('not even asked');
      },
    ];
    for (const readBootId of answers) {
      assert.equal(await createProcessPort({ readBootId }).bootId(), undefined);
    }
  });

  it('is undefined when the answer never comes', { timeout: 10_000 }, async () => {
    const port = createProcessPort({ readBootId: () => new Promise<string>(() => {}), readLimitMs: 20 });
    assert.equal(await port.bootId(), undefined);
  });

  it('takes a value of the characters an id has, up to a hundred of them', async () => {
    const answers: readonly (readonly [string, string | undefined])[] = [
      ['0F3A9C1E-7B2D-4C55-9E10-AA41C0DE5B17', '0F3A9C1E-7B2D-4C55-9E10-AA41C0DE5B17'],
      ['x'.repeat(100), 'x'.repeat(100)],
      ['boot_1.2:3-4', 'boot_1.2:3-4'],
      ['boot\n', undefined],
      ['boot id', undefined],
      ['<boot>', undefined],
    ];
    for (const [answer, expected] of answers) {
      assert.equal(await createProcessPort({ readBootId: async () => answer }).bootId(), expected, answer);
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
