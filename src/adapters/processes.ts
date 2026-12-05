/**
 * The operating system's processes, as far as the bridge touches them directly: removing what a
 * run that crashed left behind.
 *
 * A session record names the process groups its agent was running. After a crash those numbers
 * are all the next start has, and the system hands the number of an ended group to a new one, so
 * a number alone must never get a group killed. What tells the two apart is time: a group the
 * record means had processes when the record was written, and a group that was created later has
 * none that old. A group is therefore killed only when at least one of its processes started
 * before the record was written, as far as the process table tells: it tells ages in whole
 * seconds, so a process that started up to about two seconds after the record, and the time `ps`
 * took to start, can pass for an older one (`START_TOLERANCE_MS`). A process that did start
 * before the record is always taken for one that did.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import type { ProcessPort } from '../ports.ts';

/** One process as far as this module needs it. */
export type ProcessInfo = {
  pid: number;
  pgid: number;
  /**
   * Epoch milliseconds, as exactly as `ps` tells. The process started less than
   * `START_TOLERANCE_MS` before this, and after it by less than `START_TOLERANCE_MS` and the time
   * `ps` took to start. For a process whose age the table does not tell it is the moment the
   * reading began.
   */
  startedAt: number;
};

/**
 * How exactly `ps` tells when a process started. The age it prints is the difference of two
 * clock readings that are each cut to a whole second (measured on macOS: a process that started
 * 0.1 s ago is one second old as soon as a second has begun in between), so a start time
 * computed from it is off by up to a second, either way.
 */
export const START_TOLERANCE_MS = 1000;

/** How long `killGroups` waits for killed groups to disappear before it reports them. */
const SETTLE_MS = 2000;
const SETTLE_STEP_MS = 50;

/** How long `ps` and `sysctl` get before they are killed. */
const COMMAND_TIMEOUT_MS = 5000;

/**
 * How long one reading of the process table or of the boot id may take before the port goes on
 * without it. A little longer than the commands get, so that this only decides when one of them
 * cannot even be killed.
 */
const READ_LIMIT_MS = COMMAND_TIMEOUT_MS + 1000;

const PS_ENV = { PATH: '/usr/bin:/bin', LANG: 'C' } as const;

/**
 * Elapsed time as `ps` prints it, `[[dd-]hh:]mm:ss`, in seconds; undefined for anything else.
 */
export function parseElapsed(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (match === null) return undefined;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (((days ?? 0) * 24 + (hours ?? 0)) * 60 + (minutes ?? 0)) * 60 + (seconds ?? 0);
}

/**
 * The rows of `ps -A -o pid= -o pgid= -o stat= -o etime=`. A process that has exited and only
 * waits to be reaped is left out, and so is a line that does not read as a row.
 *
 * A row whose elapsed time cannot be read, or would put the start before the epoch (no process is
 * that old), is a process of unknown age. It is listed as started at `now`: it is there, and it
 * does not pass for an older one.
 * @param now Epoch milliseconds at which the reading began: taken before `ps` was started, never
 *   after it answered. `ps` counts the elapsed times from a moment after that one, so no start
 *   time computed here is more than `START_TOLERANCE_MS` later than the real one, however long
 *   `ps` took.
 */
export function parseProcesses(output: string, now: number): ProcessInfo[] {
  return readRows(output, now).map(({ pid, pgid, startedAt }) => ({ pid, pgid, startedAt }));
}

/** A row of the table, and whether it told how old the process is. */
type Row = ProcessInfo & { ageKnown: boolean };

function readRows(output: string, now: number): Row[] {
  const rows: Row[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (match === null || match[3]?.startsWith('Z')) continue;
    const elapsed = parseElapsed(match[4] ?? '');
    const ageKnown = elapsed !== undefined && elapsed * 1000 <= now;
    const startedAt = elapsed !== undefined && ageKnown ? now - elapsed * 1000 : now;
    rows.push({ pid: Number(match[1]), pgid: Number(match[2]), startedAt, ageKnown });
  }
  return rows;
}

/**
 * Which of `groups` to kill: the ones that have a process that started before `startedBefore`,
 * as far as its start time tells. A start time up to `START_TOLERANCE_MS` after `startedBefore`
 * counts as before it, since a process that started before it can show one that late.
 *
 * Never chosen, whatever the table says: a number that is not a whole number of at least 2 (0 and
 * 1 would signal the caller's own group and every process), and `ownGroup`, the group this process
 * belongs to.
 */
export function groupsToKill(
  groups: readonly number[],
  table: readonly ProcessInfo[],
  startedBefore: number,
  ownGroup: number | undefined,
): number[] {
  const chosen = new Set<number>();
  for (const group of groups) {
    if (!Number.isSafeInteger(group) || group < 2 || group === ownGroup) continue;
    const old = table.some(
      (row) => row.pgid === group && row.startedAt - START_TOLERANCE_MS <= startedBefore,
    );
    if (old) chosen.add(group);
  }
  return [...chosen];
}

function readTable(): Promise<string> {
  return new Promise((resolveTable, reject) => {
    const args = ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'etime='];
    // The environment is fixed: nothing of the bridge's own environment reaches `ps`. A `ps` that
    // takes too long is killed outright, so that one that was stopped ends as well.
    const options = {
      env: PS_ENV,
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    } as const;
    execFile('ps', args, options, (error, stdout) => {
      if (error === null) resolveTable(stdout);
      else reject(error);
    });
  });
}

/** `promise`, or a rejection after `ms`: an answer that never comes must not keep the bridge waiting. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Where Linux keeps a value that is made anew at every start of the system. */
const LINUX_BOOT_ID = '/proc/sys/kernel/random/boot_id';

/**
 * A value that changes with every restart of the machine: the boot id of the kernel on Linux, the
 * boot session of the system on macOS. Undefined on other systems and when it cannot be read.
 */
async function readBootId(): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') return (await readFile(LINUX_BOOT_ID, 'utf8')).trim() || undefined;
    if (process.platform === 'darwin') {
      const output = await new Promise<string>((resolveOutput, reject) => {
        const args = ['-n', 'kern.bootsessionuuid'];
        const options = { env: PS_ENV, timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL' } as const;
        execFile('/usr/sbin/sysctl', args, options, (error, stdout) => {
          if (error === null) resolveOutput(stdout);
          else reject(error);
        });
      });
      return output.trim() || undefined;
    }
  } catch {
    // Not knowing is an answer the caller handles.
  }
  return undefined;
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // The group is already gone, or it is not ours to signal; the next reading tells.
  }
}

/** What `createProcessPort` uses; tests replace the parts that touch the system. */
export type ProcessPortDeps = {
  /** The output of `ps` in the format `parseProcesses` reads. */
  readTable?: () => Promise<string>;
  kill?: (pgid: number) => void;
  now?: () => number;
  /** The process whose group is never killed. A table that does not show it, with its age, is not believed. */
  ownPid?: number;
  /** How long to wait for killed groups to disappear. */
  settleMs?: number;
  /** Reads the value that changes with every restart of the machine. */
  readBootId?: () => Promise<string | undefined>;
  /** How long one reading of the table or of the boot id may take before the port goes on without it. */
  readLimitMs?: number;
};

/**
 * The process port of the bridge.
 *
 * Guarantees of `killGroups`:
 * - A group is signalled only when `groupsToKill` chooses it from a table read in this call. The
 *   start times of that table are counted back from the moment before `ps` was asked, so a `ps`
 *   that takes long never makes a process look younger than it is.
 * - Never rejects, and settles within a bounded time. When the process table cannot be read
 *   nothing is killed and every group that could have been meant (a whole number of at least 2)
 *   is returned, since nothing is known about it. A table that does not show the bridge itself
 *   and how old it is cannot be read either: it was cut off, is no table, or tells ages in a way
 *   this module does not read, and it would not tell which group is the bridge's own.
 * - Returns the groups it killed that still have processes after `settleMs`, and every group it
 *   killed when the table cannot be read afterwards. The wait is counted in looks as well as on
 *   the clock, so it also ends where the clock stands still or is set back.
 *
 * `bootId` never rejects and settles within a bounded time: a value that cannot be read, or is
 * not a short printable word, is undefined.
 */
export function createProcessPort(deps: ProcessPortDeps = {}): ProcessPort {
  const read = deps.readTable ?? readTable;
  const kill = deps.kill ?? killGroup;
  const now = deps.now ?? Date.now;
  const ownPid = deps.ownPid ?? process.pid;
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const bootIdOf = deps.readBootId ?? readBootId;
  const readLimitMs = deps.readLimitMs ?? READ_LIMIT_MS;

  const table = async (): Promise<ProcessInfo[]> => {
    // Before the table is asked for: `ps` counts every elapsed time from a moment after this one.
    const at = now();
    const rows = readRows(await within(read(), readLimitMs, 'reading the process table'), at);
    if (rows.find((row) => row.pid === ownPid)?.ageKnown !== true) {
      throw new Error('the process table does not tell of this process');
    }
    return rows;
  };

  return {
    async bootId() {
      try {
        const value = await within(bootIdOf(), readLimitMs, 'reading the boot id');
        return typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value) ? value : undefined;
      } catch {
        return undefined;
      }
    },

    async killGroups(groups, startedBefore) {
      const asked: readonly number[] = Array.isArray(groups) ? groups : [];
      let before: ProcessInfo[];
      try {
        before = await table();
      } catch {
        return [...new Set(asked.filter((group) => Number.isSafeInteger(group) && group >= 2))];
      }
      const ownGroup = before.find((row) => row.pid === ownPid)?.pgid;
      const chosen = groupsToKill(asked, before, startedBefore, ownGroup);
      for (const group of chosen) {
        try {
          kill(group);
        } catch {
          // The reading that follows tells whether the group is still there.
        }
      }
      if (chosen.length === 0) return [];

      const deadline = now() + settleMs;
      // A wait that is no positive number of milliseconds is no wait: the first look decides.
      for (let looksLeft = settleMs > 0 ? Math.ceil(settleMs / SETTLE_STEP_MS) : 0; ; looksLeft -= 1) {
        let alive: number[];
        try {
          const after = await table();
          alive = chosen.filter((group) => after.some((row) => row.pgid === group));
        } catch {
          return chosen;
        }
        if (alive.length === 0 || looksLeft <= 0 || now() >= deadline) return alive;
        await new Promise((resolveWait) => setTimeout(resolveWait, SETTLE_STEP_MS));
      }
    },
  };
}
