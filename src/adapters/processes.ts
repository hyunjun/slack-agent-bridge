/**
 * The operating system's processes, as far as the bridge touches them directly: removing what a
 * run that crashed left behind.
 *
 * A session record names the process groups its agent was running. After a crash those numbers
 * are all the next start has, and the system hands the number of an ended group to a new one, so
 * a number alone must never get a group killed. What tells the two apart is time: a group the
 * record means had processes when the record was written, and a group that was created later has
 * none that old. A group is therefore killed only when at least one of its processes started
 * before the record was written.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import type { ProcessPort } from '../ports.ts';

/** One process as far as this module needs it. */
export type ProcessInfo = {
  pid: number;
  pgid: number;
  /** Epoch milliseconds, known to the second: no later than this plus `START_TOLERANCE_MS`. */
  startedAt: number;
};

/**
 * `ps` reports how long a process has run in whole seconds, so a start time computed from it can
 * be up to a second later than the real one.
 */
export const START_TOLERANCE_MS = 1000;

/** How long `killGroups` waits for killed groups to disappear before it reports them. */
const SETTLE_MS = 2000;
const SETTLE_STEP_MS = 50;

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
 * @param now Epoch milliseconds at which the table was read.
 */
export function parseProcesses(output: string, now: number): ProcessInfo[] {
  const rows: ProcessInfo[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (match === null || match[3]?.startsWith('Z')) continue;
    const elapsed = parseElapsed(match[4] ?? '');
    if (elapsed === undefined) continue;
    rows.push({ pid: Number(match[1]), pgid: Number(match[2]), startedAt: now - elapsed * 1000 });
  }
  return rows;
}

/**
 * Which of `groups` to kill: the ones that have a process that started before `startedBefore`.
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
    // The environment is fixed: nothing of the bridge's own environment reaches `ps`.
    execFile('ps', args, { env: PS_ENV, timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error === null) resolveTable(stdout);
      else reject(error);
    });
  });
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
        execFile('/usr/sbin/sysctl', args, { env: PS_ENV, timeout: 5000 }, (error, stdout) => {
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
  /** The process whose group is never killed. */
  ownPid?: number;
  /** How long to wait for killed groups to disappear. */
  settleMs?: number;
  /** Reads the value that changes with every restart of the machine. */
  readBootId?: () => Promise<string | undefined>;
};

/**
 * The process port of the bridge.
 *
 * Guarantees of `killGroups`:
 * - A group is signalled only when `groupsToKill` chooses it from a table read in this call.
 * - Never rejects. When the process table cannot be read nothing is killed and every group that
 *   could have been meant (a whole number of at least 2) is returned, since nothing is known about it.
 * - Returns the groups it killed that still have processes after `settleMs`.
 *
 * `bootId` never rejects: a value that cannot be read, or is not a short printable word, is undefined.
 */
export function createProcessPort(deps: ProcessPortDeps = {}): ProcessPort {
  const read = deps.readTable ?? readTable;
  const kill = deps.kill ?? killGroup;
  const now = deps.now ?? Date.now;
  const ownPid = deps.ownPid ?? process.pid;
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const bootIdOf = deps.readBootId ?? readBootId;

  const table = async (): Promise<ProcessInfo[]> => parseProcesses(await read(), now());

  return {
    async bootId() {
      try {
        const value = await bootIdOf();
        return typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value) ? value : undefined;
      } catch {
        return undefined;
      }
    },

    async killGroups(groups, startedBefore) {
      let before: ProcessInfo[];
      try {
        before = await table();
      } catch {
        return [...new Set(groups.filter((group) => Number.isSafeInteger(group) && group >= 2))];
      }
      const ownGroup = before.find((row) => row.pid === ownPid)?.pgid;
      const chosen = groupsToKill(groups, before, startedBefore, ownGroup);
      for (const group of chosen) kill(group);
      if (chosen.length === 0) return [];

      const deadline = now() + settleMs;
      for (;;) {
        let alive: number[];
        try {
          const after = await table();
          alive = chosen.filter((group) => after.some((row) => row.pgid === group));
        } catch {
          return chosen;
        }
        if (alive.length === 0 || now() >= deadline) return alive;
        await new Promise((resolveWait) => setTimeout(resolveWait, SETTLE_STEP_MS));
      }
    },
  };
}
