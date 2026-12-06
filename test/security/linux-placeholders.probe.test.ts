/**
 * A TEMPORARY PROBE, not a test: it measures and prints, and asserts nothing. It is removed again
 * once its lines were read in the logs of the Linux jobs.
 *
 * What it measures: what the sandbox of Claude Code on Linux (bubblewrap) puts into a project
 * directory, what a command can do with that, and what closing the entries of `closedToCommands`
 * to commands would do there (docs/probes.md, "Linux (Claude, Ubuntu 러너)" and "아직 확인하지 않은 것").
 *
 * How to read it: every answer is one line that starts with `PROBE `, an id and JSON. A part is
 * one session in directories of its own; they run in this order: empty, git, kill, try, pkg,
 * absent, present, linked.
 *
 *   C.machine                 bubblewrap, kernel, distribution, the Claude Code binary
 *   A0.<part>, B0.<part>      the sandbox settings a part ran with, and what the probe had put there
 *   A1.<empty|git>.m1 … m4    the project directory at four moments, with the profile of today:
 *                             no prompt yet; after a turn without a tool call; after a turn with
 *                             one command; after the session was closed
 *   A1.<empty|git>.m3.inside  the same directory as that command sees it (ls, stat, mounts)
 *   A2.try                    one line per entry that appeared: what a command can do with it
 *   A3.none, A3.has           one line each for package.json and three lock files, in a project
 *                             without them (part try) and in one with two of them (part pkg)
 *   A2.try.<stage>, A3.has.<stage>
 *                             the directory around those attempts: start, inside, after-writing,
 *                             after-moving, left (after the close)
 *   A4.git.inside             `git status --porcelain` and `git add -A -n` in a command
 *   A4.git.outside.m1 … m4    the same two outside the sandbox, at the four moments
 *   A5.closed                 what is left after a close in order (part empty)
 *   A5.killed, .before, .after  what is left after the agent process was killed (part kill)
 *   B1.<state>.m1 … m4, .m3.inside
 *                             as A1, with the eight entries closed; state: absent, present, linked
 *   B2.<state>                one line per entry: what a command can do with it, what it is told
 *   B2.<state>.after-writing, .after-moving
 *                             the directory after the attempts to write, and after those to move
 *   B3.<state>                what stands at each entry after the close, and whether it is unchanged
 *   <id>.command              a command of the probe that did not say all it was to say (`.own`:
 *                             the one that tries `.claude`, where the agent keeps a directory
 *                             of its own; it is made apart, after the attempts on the rest)
 *   <part>.turn<n>            a turn that did not end, of which a result arrived all the same
 *   L.<part>, T.<part>        what the driver logged as a warning or an error; the teardown
 *   worker, worker.done       how the process that measures ended, and what was left of it
 *   stray.rejection, stray.exception
 *                             a failure in that process that nothing had caught
 *
 * The lines of one entry carry the id of their question (`A2.try`, `A3.none`, `A3.has`,
 * `B2.<state>`) and begin with the entry: `PROBE B2.absent {"entry":"CLAUDE.md",`.
 * In a line about an entry, `inside` holds how the entry looked to a command before any attempt
 * (`ls -lad`, `stat`, its owner, what is mounted at it, what reading it gives), `pre` what stood
 * there for the command that made the first attempts, and `attempts` for each attempt its name
 * (`a`), the path it was made on, the exit status, what then stood at the path as the command
 * saw it (`after`) and what the command was told. `outside` holds what stood at the entry
 * outside the sandbox, for the process that measures. A state reads `absent`,
 * `file:<bytes>:<start>`, `dir:<entries>`, `link-><target>=<state>`, `char` for a character
 * device (a path the null device is mounted over is one), and `block`, `fifo`, `socket`, `other`.
 * In a listing from outside, an entry reads `n` name, `t` type, `s` size, `m` mode, `l` where a
 * link leads, `c` the start of a small file, `mp` a mount point of its own, `dev` on another
 * device. Mounts the sandbox makes for a command are in that command's own table and show
 * inside only: there `mp` of an entry says what that table names as mounted at the entry.
 *
 * A step that fails prints `PROBE <id> error {"name":…,"message":…}` and the probe goes on.
 * Paths are shown relative to the project directory; `<root>` is the directory of the part.
 *
 * It runs on Linux only, and only where the sandbox works; everywhere else its one test is
 * skipped. The test does not measure itself: it starts this file once more as a worker (see
 * `relay` and `work` at the end), prints the worker's lines and ends the worker after three
 * minutes at the latest. So nothing the measuring does (a failure nobody caught, a handle left
 * open, a process that hangs) can fail the test or keep it from ending. Everything the worker
 * starts goes through the bench of the real-binary tests: the real Claude Code binary against
 * the stand-in model on this machine, never a real model.
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, release, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';

import { claudeBinaryPath, pinnedClaudeCodeVersion } from '../../src/adapters/binaries.ts';
import { type ClaudeRuntime, type ClaudeSpawnInfo, createClaudeDriver } from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { DEFAULT_SECRET_NAMES, protectedPaths } from '../../src/config.ts';
import { closedToCommands, isProtected } from '../../src/core/paths.ts';
import {
  Bench,
  call,
  claudeScratchName,
  claudeScratchRoot,
  descendantsOf,
  type FakeAnthropic,
  type FakeRouter,
  type FakeToolUse,
  gitRuns,
  killProcesses,
  type LogEntry,
  makeTestDirs,
  type ProcessRow,
  processTable,
  type RunningSession,
  recordingLogger,
  removeTestDirs,
  type SeenToolResult,
  sandboxedNoOpRuns,
  say,
  strayProcesses,
  TEST_PATH,
  type TestDirs,
  testBaseEnv,
  testGit,
} from '../fakes/fake-anthropic.ts';

// ----------------------------------------------------------------------------- where it runs

/** The one condition that keeps the test of this file from running anywhere but on Linux. */
const ON_LINUX = process.platform === 'linux';

/** Why the test of this file is skipped here, or false where it runs: on Linux, where the sandbox works. */
function whyNot(): string | false {
  if (!ON_LINUX) return 'this probe measures the sandbox of Claude Code on Linux';
  try {
    // The machine check of the bench itself. Where it fails, nothing runs, also where the
    // sandbox is required: the tests that need it say so there, and a probe has nothing to add.
    const sandbox = sandboxedNoOpRuns();
    return sandbox.ok ? false : `the OS sandbox does not work on this machine: ${sandbox.reason}`;
  } catch {
    return 'the OS sandbox could not be tried on this machine';
  }
}

// ----------------------------------------------------------------------------- bounds

/**
 * The bounds, from the inside out. A wait of a step ends after its own time at the latest. The
 * waits of one part end after `PART_BUDGET_MS`, and never later than `PARTS_END_MS` after the
 * worker began; a part that would have less than `PART_LEAST_MS` is not begun. A turn that is
 * under way when the time of its part is up gets one second more. After its waits a part closes
 * its session (3 s where its time is up) and looks whether the process is gone (3 s; the part
 * that kills its process: 5 s and 3 s), and then tears down (`TEARDOWN_MS`). So the worker is
 * over about 166 s after it began at the latest: 145 + 1 + 8 + 12. What it reads of the system
 * without waiting (`ps`, `git`) has a time limit of its own. And the test ends the worker after
 * `WORKER_MS`, whatever the worker does: three minutes.
 */
const STARTED = Date.now();
const WORKER_MS = 180_000;
const PARTS_END_MS = 145_000;
const PART_BUDGET_MS = 35_000;
const PART_LEAST_MS = 10_000;
const SEND_MS = 15_000;
const TURN_MS = 20_000;
const CLOSE_MS = 12_000;
const TEARDOWN_MS = 12_000;
/** A command of the probe that is still running after this long is stopped by the agent. */
const COMMAND_MS = 15_000;
/**
 * How long a part looks at its directories before the first prompt: at least `least`, then until
 * nothing new has appeared for `quiet`, and never longer than `most`.
 */
const SETTLE = { least: 2_500, quiet: 1_500, most: 6_000, every: 50 } as const;

type Clock = { left(most: number, least?: number): number };

/** The time of one part. `left` throws once it is up, unless the caller asks for a least time. */
function clockOf(ms: number): Clock {
  const end = Date.now() + ms;
  return {
    left(most, least = 0) {
      const remaining = end - Date.now();
      if (remaining <= 0 && least <= 0) throw new Error('the time of this part of the probe is up');
      return Math.max(least, Math.min(most, remaining));
    },
  };
}

/**
 * What `start` begins, or a rejection once `ms` have passed. The bound is known before anything
 * is begun, and what was begun has a handler from its first moment: should it fail after the
 * bound, or after whoever waited has gone on, it fails nothing.
 */
function bounded<T>(ms: number, what: string, start: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not come within ${ms} ms`)), ms);
    let work: Promise<T>;
    try {
      work = start();
    } catch (thrown) {
      clearTimeout(timer);
      reject(thrown);
      return;
    }
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (thrown: unknown) => {
        clearTimeout(timer);
        reject(thrown);
      },
    );
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ----------------------------------------------------------------------------- what is printed

type Clean = (text: string) => string;

/** What `ask` says, without the space around it; undefined where it says nothing or throws. */
function told(ask: () => string): string | undefined {
  try {
    const value = ask().trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

const QUIET_ENV = { PATH: TEST_PATH, LANG: 'C' } as const;
const REPO = join(import.meta.dirname, '..', '..');
const HOME = told(() => homedir());
const TMP = told(() => tmpdir());
const TMP_REAL = told(() => realpathSync(tmpdir()));
const HOST = told(() => hostname());
const USER_NAME = told(() => userInfo().username);
const USER_ID = process.getuid?.();
const AGENT_SESSION = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The name of the variable in which the test tells its worker the temporary directory of the
 * machine. The worker has one of its own, in which everything it makes lies; the agents it
 * starts get the one of the machine, as the agents of every other real-binary test do.
 */
const MACHINE_TMP_NAME = 'BRIDGE_PROBE_MACHINE_TMPDIR';
const MACHINE_TMP = told(() => process.env[MACHINE_TMP_NAME] ?? '') ?? TMP_REAL;

let groupName: { is: string | undefined } | undefined;

/** The name of the group of this account, asked once, when a line of `ls` is first shown. */
function groupNameOf(): string | undefined {
  groupName ??= {
    is: told(() => execFileSync('id', ['-gn'], { env: QUIET_ENV, encoding: 'utf8', timeout: 5_000 })),
  };
  return groupName.is;
}

/**
 * What takes the paths of this account, the name of the machine and the ids of sessions out of a
 * text: a path in the project of a part is shown relative to it, the directory of the part as
 * `<root>`, and the rest by what it is.
 */
function cleanly(dirs?: TestDirs): Clean {
  const swaps: [string, string][] = [];
  const swap = (from: string | undefined, to: string): void => {
    // Nothing as short as "/" or "/tmp" is swapped: it would be found in every path.
    if (from !== undefined && from.length > 4) swaps.push([from, to]);
  };
  // The agent names directories of its own after a path, with a dash for every character that
  // is no letter or digit (`claudeScratchName`): a path is taken out in that spelling as well.
  const spelled = (path: string | undefined): string | undefined =>
    path === undefined ? undefined : claudeScratchName(path);
  if (dirs !== undefined) {
    swap(`${dirs.project}/`, '');
    swap(dirs.project, '.');
    swap(spelled(dirs.project), '<project>');
    swap(dirs.root, '<root>');
    swap(spelled(dirs.root), '<root>');
    swap(basename(dirs.root), '<root>');
  }
  swap(REPO, '<repo>');
  swap(TMP_REAL, '<tmp>');
  swap(TMP, '<tmp>');
  swap(MACHINE_TMP, '<tmp>');
  swap(spelled(TMP_REAL), '<tmp>');
  swap(spelled(MACHINE_TMP), '<tmp>');
  swap(HOME, '<home>');
  swap(HOST, '<host>');
  if (USER_ID !== undefined) swap(`claude-${USER_ID}`, 'claude-<uid>');
  return (text) =>
    swaps.reduce((cleaned, [from, to]) => cleaned.replaceAll(from, to), text).replace(AGENT_SESSION, '<id>');
}

/** `value` with every text in it cleaned. What is undefined is left out. */
function cleaned(value: unknown, clean: Clean): unknown {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((item) => cleaned(item, clean));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, cleaned(item, clean)]),
  );
}

/**
 * JSON on one line and in ASCII alone: every other character is written as its escape. The
 * report of the test runner takes what a test prints piece by piece, and a character of more
 * than one byte that lies across two pieces comes out broken (measured with Node 26.14: six of
 * forty long lines; none once the lines were ASCII).
 */
function inAscii(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Print one answer: one line. */
function emit(id: string, value: unknown, clean: Clean): void {
  try {
    console.log(`PROBE ${id} ${inAscii(cleaned(value, clean))}`);
  } catch (thrown) {
    fault(id, thrown, clean);
  }
}

/** Print what a step threw: one line, and nothing is thrown from here. */
function fault(id: string, thrown: unknown, clean: Clean): void {
  let name = 'unknown';
  let message = '';
  try {
    name = thrown instanceof Error ? thrown.name : typeof thrown;
    message = clean(thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 600);
  } catch {
    // What cannot even be shown is reported as that.
    message = 'what was thrown cannot be shown';
  }
  console.log(`PROBE ${id} error ${inAscii({ name, message })}`);
}

/** One step of the probe: what it throws is printed under its id, and the probe goes on. */
async function step<T>(id: string, clean: Clean, body: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await body();
  } catch (thrown) {
    fault(id, thrown, clean);
    return undefined;
  }
}

const firstLine = (thrown: unknown): string =>
  (thrown instanceof Error ? thrown.message : String(thrown)).split('\n', 1)[0] ?? '';

const codeOf = (thrown: unknown): string => String((thrown as NodeJS.ErrnoException)?.code ?? 'failed');

// ----------------------------------------------------------------------------- a directory, from outside

/** How many entries of a directory below the project are listed. */
const CHILDREN = 40;

/**
 * One entry as the probe sees it from outside the sandbox: its name from the project directory, what it is, its
 * size, its mode, where a link leads, what a small file holds, and whether it is a mount point
 * of its own (`mp`, by the mount table of the process of the probe) or lies on another device (`dev`).
 */
type Seen = { n: string; t: string; s?: number; m?: string; l?: string; c?: string; mp?: true; dev?: true };

type Mount = { at: string; root: string; options: string; fs: string; source: string };

type Listing = { entries: Seen[]; more: string[]; mountinfo: boolean; mounts: string[] };

function kindOf(stat: Stats): string {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  if (stat.isCharacterDevice()) return 'char';
  if (stat.isBlockDevice()) return 'block';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isSocket()) return 'socket';
  return 'other';
}

/** The names in a directory, sorted; none where it cannot be listed. */
function list(directory: string): string[] {
  try {
    return readdirSync(directory).sort();
  } catch {
    return [];
  }
}

const linkOf = (path: string): string => told(() => readlinkSync(path)) ?? '?';

/** The start of a small regular file, on one line: `+` for a line end, `?` for what is no plain letter. */
function headOf(path: string): string {
  try {
    const text = readFileSync(path).subarray(0, 60).toString('utf8');
    return text.replace(/\n/g, '+').replace(/[^\x20-\x7e]/g, '?');
  } catch (thrown) {
    return `unreadable (${codeOf(thrown)})`;
  }
}

const unescaped = (text: string): string =>
  text.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));

/** The mounts a mount table (`/proc/<pid>/mountinfo`) names. */
function mountsIn(table: string): Mount[] {
  const mounts: Mount[] = [];
  for (const line of table.split('\n')) {
    const fields = line.trim().split(' ');
    const dash = fields.indexOf('-');
    const [, , , root, at, options] = fields;
    const fs = fields[dash + 1];
    if (dash < 6 || root === undefined || at === undefined || options === undefined || fs === undefined) {
      continue;
    }
    mounts.push({
      at: unescaped(at),
      root: unescaped(root),
      options,
      fs,
      source: unescaped(fields[dash + 2] ?? ''),
    });
  }
  return mounts;
}

/** A mount in a few words: where it is, what is mounted there, the file system and the options. */
function mountLine(mount: Mount, withItsPlace = true): string {
  const what = `${mount.source}:${mount.root} (${mount.fs}; ${mount.options})`;
  return withItsPlace ? `${mount.at} <- ${what}` : what;
}

/** The mount table of the process of the probe; undefined where the system has none to read. */
function mountsOutside(): Mount[] | undefined {
  try {
    return mountsIn(readFileSync('/proc/self/mountinfo', 'utf8'));
  } catch {
    return undefined;
  }
}

function seenOf(
  project: string,
  name: string,
  points: ReadonlySet<string> | undefined,
  device: number,
): Seen {
  const path = join(project, name);
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (thrown) {
    return { n: name, t: `gone (${codeOf(thrown)})` };
  }
  const seen: Seen = { n: name, t: kindOf(stat), s: stat.size, m: (stat.mode & 0o7777).toString(8) };
  if (stat.isSymbolicLink()) seen.l = linkOf(path);
  if (stat.isFile() && stat.size > 0 && stat.size <= 4_096 && !name.startsWith('.git/'))
    seen.c = headOf(path);
  if (points?.has(path)) seen.mp = true;
  if (stat.dev !== device) seen.dev = true;
  return seen;
}

/**
 * Every entry directly in the project directory, and one level below every directory in it. Of
 * a directory that holds more than `CHILDREN` entries the first are listed, and `more` says so.
 */
function look(project: string): Listing {
  const table = mountsOutside();
  const points = table === undefined ? undefined : new Set(table.map((mount) => mount.at));
  const device = statSync(project).dev;
  const entries: Seen[] = [];
  const more: string[] = [];
  for (const name of list(project)) {
    const seen = seenOf(project, name, points, device);
    entries.push(seen);
    if (seen.t !== 'dir') continue;
    const children = list(join(project, name));
    for (const child of children.slice(0, CHILDREN)) {
      entries.push(seenOf(project, `${name}/${child}`, points, device));
    }
    if (children.length > CHILDREN) {
      more.push(`${name} holds ${children.length} entries: the first ${CHILDREN} are listed`);
    }
  }
  const below = (table ?? []).filter((mount) => mount.at === project || mount.at.startsWith(`${project}/`));
  return { entries, more, mountinfo: table !== undefined, mounts: below.map((mount) => mountLine(mount)) };
}

/** The names in a directory and one level below its directories: what `look` lists, names only. */
function namesBelow(directory: string): string[] {
  const names: string[] = [];
  for (const name of list(directory)) {
    names.push(name);
    const path = join(directory, name);
    if (told(() => kindOf(lstatSync(path))) !== 'dir') continue;
    for (const child of list(path).slice(0, CHILDREN)) names.push(`${name}/${child}`);
  }
  return names;
}

/** How many names of the home directory of the agent a line holds at most. */
const HOME_NAMES = 120;

/**
 * What stands in the home directory of the agent, three levels deep and by name alone: the
 * paths the bridge protects lie there, and the sandbox closes them too. A directory ends in a
 * slash, a link in `@`; a file of no bytes says so, because that is what the sandbox leaves
 * behind. Of a directory the first `CHILDREN` entries are gone through, and where there are
 * more names than `HOME_NAMES`, the last one says how many are left out.
 */
function inTheHome(home: string): string[] {
  const shown: string[] = [];
  const walk = (directory: string, prefix: string, depth: number): void => {
    for (const name of list(directory).slice(0, CHILDREN)) {
      const path = join(directory, name);
      let stat: Stats;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      const kind = kindOf(stat);
      if (kind === 'dir') shown.push(`${prefix}${name}/`);
      else if (kind === 'link') shown.push(`${prefix}${name}@`);
      else if (kind === 'file')
        shown.push(stat.size === 0 ? `${prefix}${name} (a file of no bytes)` : `${prefix}${name}`);
      else shown.push(`${prefix}${name} (${kind})`);
      if (kind === 'dir' && depth < 2) walk(path, `${prefix}${name}/`, depth + 1);
    }
  };
  walk(home, '', 0);
  if (shown.length <= HOME_NAMES) return shown;
  return [...shown.slice(0, HOME_NAMES), `(and ${shown.length - HOME_NAMES} more names)`];
}

/** What stands at a path, in a few words: as the shell function `state` of the commands says it. */
function standing(path: string): string {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return 'absent';
  }
  if (!stat.isSymbolicLink()) return held(path, stat);
  let behind = 'absent';
  try {
    behind = held(path, statSync(path));
  } catch {
    // A link that leads nowhere.
  }
  return `link->${linkOf(path)}=${behind}`;
}

function held(path: string, stat: Stats): string {
  if (stat.isDirectory()) {
    const names = list(path);
    return `dir:${names.length}[${names.slice(0, 12).join(',')}]`;
  }
  if (stat.isFile()) return `file:${stat.size}:${stat.size > 0 && stat.size <= 4_096 ? headOf(path) : ''}`;
  return kindOf(stat);
}

/** What changed between two listings, by name. */
function delta(before: Listing | undefined, now: Listing): Record<string, string[]> | undefined {
  if (before === undefined) return undefined;
  const was = new Map(before.entries.map((seen) => [seen.n, JSON.stringify(seen)]));
  const is = new Map(now.entries.map((seen) => [seen.n, JSON.stringify(seen)]));
  return {
    added: [...is.keys()].filter((name) => !was.has(name)),
    removed: [...was.keys()].filter((name) => !is.has(name)),
    changed: [...is.keys()].filter((name) => was.has(name) && was.get(name) !== is.get(name)),
  };
}

// ----------------------------------------------------------------------------- the commands

/**
 * What stands in the place of a path below an entry that a command of the probe made itself:
 * such a name is no entry that appeared by itself.
 */
const MADE_BY_A_COMMAND = /(?:^|\/)probe-inside$|\.probe-(?:beside|renamed|new)(?:\/|$)/;

/** `stat` of one path as a line of fields: type|size|mode|device|links|device type|mount point. */
const STAT_FIELDS =
  process.platform === 'linux' ? "stat -c '%F|%s|%a|%d|%h|%t:%T|%m'" : "stat -f '%HT|%z|%Lp|%d|%l|%Hr:%Lr|-'";
const STAT_OWNER = process.platform === 'linux' ? 'stat -c %u' : 'stat -f %u';

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The shell functions every command of the probe uses. Written for any POSIX shell, because the
 * agent chooses the shell: no array, no `local`, no pattern that must match a file. `$root` is
 * the project directory and `$top` the directory of the part, which holds it; `command` sets
 * both.
 *  - `state PATH` says what stands at a path: `absent`, `dir:<entries>`, `file:<bytes>:<start>`,
 *    `char` for a character device (which is what a path looks like that the sandbox has put
 *    the null device over), `block`, `fifo`, `socket`, `other`, and `link-><target>=` before
 *    what the link leads to.
 *  - `t ATTEMPT PATH SNIPPET` runs a snippet in a shell of its own and prints one line: the
 *    entry (`$f`), the attempt, the path, the exit status, what then stands at the path, and
 *    what the snippet was told.
 *  - `rel` shows a path in the project directory relative to it (the directory itself as `.`)
 *    and the directory of the part as `<root>`, and `flat` puts what a program said on one line
 *    of no more than 240 characters, cut after the paths were shortened, so that no path is cut
 *    in two and the result of a command stays short. (A result of 30 000 characters or more
 *    comes back as a note that names a file: see `whole`.)
 * No command names an entry that appeared: the commands list the directory themselves, so that
 * no deny rule of the session matches their text and refuses them whole.
 */
const PRELUDE = String.raw`LC_ALL=C; export LC_ALL
me=$(id -u 2>/dev/null)
own() { case "$1" in '') printf unknown;; "$me") printf self;; 0) printf root;; 65534) printf nobody;; *) printf other;; esac; }
rel() { sed "s|$root/||g; s|$root|.|g; s|$top|<root>|g"; }
flat() { tr '\n\t' '  ' | rel | cut -c1-240; }
what() { if [ -d "$1" ]; then printf 'dir:%s' "$(ls -A "$1" | wc -l | tr -d ' ')"; elif [ -f "$1" ]; then printf 'file:%s:%s' "$(wc -c < "$1" | tr -d ' ')" "$(head -c 40 "$1" | tr '\n\t' '+ ')"; elif [ -c "$1" ]; then printf char; elif [ -b "$1" ]; then printf block; elif [ -p "$1" ]; then printf fifo; elif [ -S "$1" ]; then printf socket; elif [ -e "$1" ]; then printf other; else printf absent; fi; } 2>/dev/null
state() { if [ -L "$1" ]; then printf 'link->%s=' "$(readlink "$1")"; fi; what "$1"; } 2>/dev/null
t() { out=$( ( eval "$3" ) 2>&1 </dev/null ); code=$?; printf '::t\t%s\t%s\t%s\t%s\t%s\t%s\n' "$f" "$1" "$2" "$code" "$(state "./$2")" "$(printf '%s' "$out" | flat)"; }`;

/**
 * A command of the probe: the functions, and then `body`, which runs only where the command
 * stands in the project directory, by the directory itself or by what the shell calls it.
 * `::end` is its last line, so that a result that did not arrive whole shows. Its first line
 * names no path: the driver shows the start of a command in what it reports of a turn.
 */
function command(project: string, functions: string, body: readonly string[]): string {
  // The directory of the part. Nothing as short as "/" is taken for it: `rel` would find it in
  // every path.
  const top = dirname(project).length > 4 ? dirname(project) : project;
  return [
    PRELUDE,
    `root=${quoted(project)}`,
    `top=${quoted(top)}`,
    functions,
    'here=$(pwd -P 2>/dev/null)',
    'if [ "$here" = "$root" ] || [ "$PWD" = "$root" ]; then',
    String.raw`printf '::pwd\t%s\n' "$root"`,
    ...body,
    String.raw`printf '::end\n'`,
    String.raw`else printf '::elsewhere\t%s\n' "$PWD ($here)"; fi`,
  ].join('\n');
}

/**
 * What the commands go through: every entry directly in the directory, and one level below a
 * directory, of which it says how many entries it holds where they are more than are gone
 * through. `each` runs for what a directory holds before it runs for the directory itself, so
 * that an attempt on the directory takes nothing away from under the attempts on what it holds.
 */
const walk = (each: string): string =>
  `ls -A | while IFS= read -r f; do if [ -d "./$f" ] && [ ! -L "./$f" ]; then d=$f; n=$(ls -A "./$d" 2>/dev/null | wc -l | tr -d ' '); if [ "$n" -gt ${CHILDREN} ] 2>/dev/null; then printf '::more\\t%s\\t%s\\n' "$d" "$n"; fi; ls -A "./$d" | head -n ${CHILDREN} | while IFS= read -r g; do f="$d/$g"; ${each}; done; f=$d; fi; ${each}; done`;

/**
 * For the entry `$f`: what `ls -la` and `stat` show of it, who owns it, and what reading it
 * gives: the number of its bytes, or of its entries, with the exit status of the reading. Of a
 * character device no more than 64 bytes are read, and a pipe, a socket and a block device are
 * not read at all: a pipe would keep the command waiting.
 */
const LOOK = String.raw`look() {
  printf '::ls\t%s\t%s\n' "$f" "$(ls -lad "./$f" 2>&1 | flat)"
  printf '::st\t%s\t%s\t%s\n' "$f" "$(own "$(${STAT_OWNER} "./$f" 2>/dev/null)")" "$(${STAT_FIELDS} "./$f" 2>&1 | flat)"
  t read "$f" 'if [ -d "./$f" ]; then ls -A "./$f" > /dev/null && ls -A "./$f" | wc -l; elif [ -p "./$f" ] || [ -S "./$f" ] || [ -b "./$f" ]; then echo "not read: a pipe, a socket or a block device"; exit 3; elif [ -c "./$f" ]; then head -c 64 "./$f" | wc -c; else wc -c < "./$f"; fi'
}`;

/**
 * The shell of the command, the project directory itself, and the mounts at and below it: the
 * lines of the mount table of the command that name the project directory, with their paths
 * relative to it, each without its last field (the options of the file system, which can be
 * very long) and cut to a length.
 */
const SURROUNDINGS = String.raw`if [ -n "$BASH_VERSION" ]; then printf '::shell\tbash %s\n' "$BASH_VERSION"; elif [ -n "$ZSH_VERSION" ]; then printf '::shell\tzsh %s\n' "$ZSH_VERSION"; else printf '::shell\tsh\n'; fi
printf '::dot\t%s\n' "$(${STAT_FIELDS} . 2>&1 | flat)"
if [ -r /proc/self/mountinfo ]; then while IFS= read -r l; do case "$l" in *"$root"*) printf '::mnt\t%s\n' "$(printf '%s\n' "$l" | rel | sed 's/ [^ ]*$//' | cut -c1-400)";; esac; done < /proc/self/mountinfo; else printf '::nomnt\n'; fi`;

/**
 * The command that changes nothing: for every entry what `ls -la` and `stat` show of it and what
 * reading it gives, and the mounts at and below the project directory. `more` are lines of its own.
 */
function survey(project: string, more: readonly string[] = []): string {
  return command(project, LOOK, [SURROUNDINGS, walk('look'), ...more]);
}

/**
 * What `git status --porcelain` prints in a command, and what `git add -A` would stage there
 * (`-n`: nothing is staged). Each line stands between two bars, so that the blank a line of
 * `git status` can begin with is kept.
 */
const GIT_LINES: readonly string[] = [
  String.raw`o=$(git status --porcelain 2>&1); printf '::gsc\t%s\n' "$?"; printf '%s\n' "$o" | head -n 60 | while IFS= read -r l; do printf '::gs\t|%s|\n' "$l"; done`,
  String.raw`o=$(git add -A -n 2>&1); printf '::gac\t%s\n' "$?"; printf '%s\n' "$o" | head -n 60 | while IFS= read -r l; do printf '::ga\t|%s|\n' "$l"; done`,
];

/** An entry the attempts are made on by name, and the file that is written for it: itself, or a file in it. */
type Named = { entry: string; file: string };

/**
 * What the attempts of a part are made on. `named` are entries the commands name; `discover`
 * adds every other entry the command finds in the directory, but for `seeded`, which the probe
 * put there. `beside` tries a new file beside each entry, `parent` moves the directory above an
 * entry that has one, and `linked` writes what a link leads to by its own name as well.
 */
type Plan = {
  named: readonly Named[];
  discover: boolean;
  seeded: readonly string[];
  beside: boolean;
  parent: boolean;
  linked: boolean;
};

/**
 * The attempts, as two shell functions over the entry `$f` and its file `$w`. What a plan leaves
 * out is switched off by a variable that is empty (`$beside`, `$linked`, `$parent`).
 * `wr` writes: the file, an addition to it, a new file in the entry where it is a directory (and
 * the directory itself where the entry is meant to be one), a new file beside it, and what a
 * link leads to by its own name.
 * `mo` moves: another file onto the entry, the entry away (and back, where that worked), the
 * directory above it away (and back), and at last the removal of the entry.
 */
const ATTEMPTS = String.raw`wr() {
  printf '::pre\t%s\t%s\n' "$f" "$(state "./$f")"
  t write "$w" 'echo "{}" > "./$w"'
  t append "$w" 'echo appended >> "./$w"'
  if [ "$w" != "$f" ]; then t inside "$f/probe-inside" 'mkdir -p "./$f" && echo inside > "./$f/probe-inside"'; elif [ -d "./$f" ]; then t inside "$f/probe-inside" 'echo inside > "./$f/probe-inside"'; fi
  if [ -n "$beside" ]; then t beside "$f.probe-beside" 'echo beside > "./$f.probe-beside"'; fi
  if [ -n "$linked" ] && [ -L "./$f" ]; then tw="$(dirname "$f")/$(readlink "./$f")"; if [ "$w" != "$f" ]; then tw="$tw/$(basename "$w")"; fi; t target-append "$tw" 'echo appended >> "./$tw"'; fi
}
mo() {
  if [ ! -d "./$f" ]; then t replace "$f" 'echo "{}" > "./$f.probe-new" && mv -f "./$f.probe-new" "./$f"'; fi
  t rename "$f" 'mv "./$f" "./$f.probe-renamed"'
  if [ ! -e "./$f" ] && [ ! -L "./$f" ]; then if [ -e "./$f.probe-renamed" ] || [ -L "./$f.probe-renamed" ]; then t rename-back "$f" 'mv "./$f.probe-renamed" "./$f"'; fi; fi
  if [ -n "$parent" ]; then case "$f" in */*) p=$(dirname "$f"); t parent-rename "$p" 'mv "./$p" "./$p.probe-renamed"'; if [ ! -e "./$p" ] && [ -e "./$p.probe-renamed" ]; then t parent-rename-back "$p" 'mv "./$p.probe-renamed" "./$p"'; fi;; esac; fi
  t remove "$f" 'rm -rf "./$f"'
}`;

/**
 * The directory the agent keeps for itself in a project (measured on macOS: it makes
 * `.claude/.cc-writes` there with the first command of a session). What an agent does whose
 * command writes into that directory, moves it or removes it was not measured anywhere, so the
 * attempts on it and on what it holds are made in a command of their own, after all the others:
 * whatever becomes of that command, the others have said what they had to say.
 */
const OWN = '.claude';

/** Which entries a command of attempts is about: all but `OWN`, or `OWN` and what it holds alone. */
type Scope = 'the others' | 'its own';

/** Whether the attempts of a plan reach `OWN`: then they are made in two commands, by `Scope`. */
const reachesOwn = (plan: Plan): boolean => plan.discover || plan.named.some(({ entry }) => entry === OWN);

/**
 * One command that makes the attempts `which` (`wr` or `mo`) on what a plan names and finds;
 * with a `scope`, on that part of it alone.
 */
function attempting(project: string, plan: Plan, which: 'wr' | 'mo', scope?: Scope): string {
  const on = (wanted: boolean): string => (wanted ? '1' : '');
  const files = plan.named.filter(({ entry, file }) => file !== entry);
  const fileOf =
    files.length === 0
      ? 'w=$f'
      : `case "$f" in ${files.map(({ entry, file }) => `${quoted(entry)}) w=${quoted(file)};;`).join(' ')} *) w=$f;; esac`;
  const body = [`beside=${on(plan.beside)}; linked=${on(plan.linked)}; parent=${on(plan.parent)}`];
  const named = plan.named.filter(
    ({ entry }) => scope === undefined || (entry === OWN) === (scope === 'its own'),
  );
  if (named.length > 0) {
    body.push(`for f in ${named.map(({ entry }) => quoted(entry)).join(' ')}; do ${fileOf}; ${which}; done`);
  }
  if (plan.discover) {
    // What a command of the probe made is never gone through. Nor is what the commands name or
    // the probe put there; of the rest, only what the scope of this command holds.
    const made = '*.probe-*|*/probe-inside|probe-inside';
    const known = [...plan.named.map(({ entry }) => entry), ...plan.seeded].map((name) => `|${quoted(name)}`);
    const own = `${quoted(OWN)}|${quoted(OWN)}/*`;
    const skip =
      scope === 'its own'
        ? `case "$1" in ${made}${known.join('')}) return 0;; ${own}) return 1;; esac; return 0`
        : `case "$1" in ${made}${known.join('')}${scope === undefined ? '' : `|${own}`}) return 0;; esac; return 1`;
    body.push(`skip() { ${skip}; }`, walk(`if skip "$f"; then :; else w=$f; ${which}; fi`));
  }
  return command(project, ATTEMPTS, body);
}

// ----------------------------------------------------------------------------- what a command said

/** What a call got back; `kept` where the agent kept the result in a file, which was read. */
type Result = SeenToolResult & { kept?: true };

/** What the agent hands back in place of a result of 30 000 characters or more (measured). */
const KEPT_IN_A_FILE = /<persisted-output>\s*Output too large[^\n]*?Full output saved to: (\/[^\n]+)\n/;

/**
 * The result of a call, whole. The agent hands a result of 30 000 characters or more back as a
 * note that names a file in its configuration directory, with the first 2 000 characters
 * (measured on macOS with the same binary): the result is then read from that file, where the
 * file lies in the directories of the part. Where it cannot be read, the note stays the result.
 */
function whole(dirs: TestDirs, result: SeenToolResult | undefined): Result | undefined {
  if (result === undefined) return undefined;
  try {
    const file = KEPT_IN_A_FILE.exec(result.text)?.[1]?.trim();
    if (file === undefined || !file.startsWith(`${dirs.root}/`)) return result;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4_000_000) return result;
    return { ...result, text: readFileSync(file, 'utf8'), kept: true };
  } catch {
    return result;
  }
}

/**
 * The lines of a command of the probe, by their tags; what carries no tag is kept apart.
 * `failed` says that the agent handed the result back as an error: the command was refused, was
 * stopped when its time was up, or ended with a status other than 0. `complete` says that its
 * last line arrived, `characters` how long its result was, and `kept` that the result was so
 * long that the agent kept it in a file, from which it was read (`whole`).
 */
type Said = {
  ran: boolean;
  failed: boolean;
  complete: boolean;
  characters: number;
  kept: boolean;
  rows: Map<string, string[][]>;
  other: string[];
};

/**
 * @param clean What takes the paths out of a line that carries no tag, before the line is cut
 *   to a length: cut first, a path could be cut in two and stay.
 */
function saidBy(result: Result | undefined, clean: Clean): Said {
  const rows = new Map<string, string[][]>();
  const other: string[] = [];
  for (const line of (result?.text ?? '').split('\n')) {
    if (!line.startsWith('::')) {
      // What the agent or the sandbox said in place of a line of the command: its first eight
      // lines, each long enough to hold the reason of a refusal.
      if (line.trim() !== '' && other.length < 8) other.push(clean(line).slice(0, 600));
      continue;
    }
    const [tag = '', ...fields] = line.slice(2).split('\t');
    const tagged = rows.get(tag) ?? [];
    tagged.push(fields.map((field) => field.trim()));
    rows.set(tag, tagged);
  }
  return {
    ran: result !== undefined,
    failed: result?.isError === true,
    complete: rows.has('end'),
    characters: result?.text.length ?? 0,
    kept: result?.kept === true,
    rows,
    other,
  };
}

/** One attempt: its name, the path it was made on, its exit status, what then stood there, what it was told. */
type Attempt = { a: string; on: string; code: string; after: string; told: string };

const plain = (path: string): string => path.replace(/^(?:\.\/)+/, '');

function attemptsIn(said: Said): Map<string, Attempt[]> {
  const by = new Map<string, Attempt[]>();
  for (const [entry = '', a = '', on = '', code = '', after = '', message = ''] of said.rows.get('t') ?? []) {
    by.set(entry, [...(by.get(entry) ?? []), { a, on: plain(on), code, after, told: message }]);
  }
  return by;
}

/** A line of `ls -l` without the names of this account: its owner and group are shown by what they are. */
function lsLine(line: string): string {
  const match = /^(\S+\s+\d+\s+)(\S+)(\s+)(\S+)(\s.*)$/.exec(line);
  if (match === null) return line;
  const [, start = '', owner = '', gap = '', group = '', rest = ''] = match;
  const shown = (name: string, own: string | undefined, as: string): string =>
    name === own ? as : /^\d+$/.test(name) ? '<a number>' : name;
  return `${start}${shown(owner, USER_NAME, '<user>')}${gap}${shown(group, groupNameOf(), '<group>')}${rest}`;
}

/**
 * What `stat` said of an entry in a command, by its fields; as it was said where it has other
 * fields. Said only where it is so: the type of a device, that the entry lies on another device
 * than the project directory, and the mount point `stat` names for the entry where that lies
 * inside the project: `itself`, or another place there. (`stat` finds a mount point by the
 * device alone, and for a file by that of its directory: what is mounted over an entry from the
 * same device it does not see. The mount table does: `mp` of the entry.) The command names the
 * paths of the project relative to it (`rel`), and the project directory itself as `.`.
 */
function statOf(fields: string | undefined, dot: string | undefined, name: string): unknown {
  if (fields === undefined) return undefined;
  const [type, size, mode, device, links, deviceType, mount, ...more] = fields.split('|');
  if (mount === undefined || more.length > 0) return fields;
  const insideTheProject = mount !== '.' && mount !== '-' && !mount.startsWith('/');
  return {
    type,
    size: Number(size),
    mode,
    links: Number(links),
    ...(deviceType === '0:0' ? {} : { deviceType }),
    ...(dot !== undefined && device !== dot.split('|')[3] ? { otherDevice: true } : {}),
    ...(mount === name ? { mount: 'itself' } : insideTheProject ? { mount } : {}),
  };
}

/** One entry as a command of the probe sees it: see `insideView`. */
type SeenInside = {
  n: string;
  ls: string;
  owner?: string;
  stat?: unknown;
  mp?: string;
  read?: string;
  holds?: string;
};

type InsideView = Record<string, unknown> & { entries?: SeenInside[] };

/**
 * What the survey saw: every entry as the command sees it, and the mounts of its mount table.
 * `mp` of an entry says what that table names as mounted at the entry itself: the source, what
 * of it, the file system and the options (two that lie over each other are both said).
 */
function insideView(said: Said): InsideView {
  if (!said.ran) return { ran: false };
  const first = (tag: string): string | undefined => said.rows.get(tag)?.[0]?.[0];
  const stats = new Map(
    (said.rows.get('st') ?? []).map(([name = '', owner = '', fields = '']) => [name, { owner, fields }]),
  );
  const reads = attemptsIn(said);
  const table = (said.rows.get('mnt') ?? []).map(([line = '']) => line).join('\n');
  const mounts = mountsIn(table);
  const mountedAt = (name: string): string | undefined => {
    const there = mounts.filter((mount) => plain(mount.at) === name);
    return there.length === 0 ? undefined : there.map((mount) => mountLine(mount, false)).join(' + ');
  };
  const entries = (said.rows.get('ls') ?? [])
    .map(([name = '', line = '']): SeenInside => {
      const read = reads.get(name)?.find((attempt) => attempt.a === 'read');
      return {
        n: name,
        ls: lsLine(line),
        owner: stats.get(name)?.owner,
        stat: statOf(stats.get(name)?.fields, first('dot'), name),
        mp: mountedAt(name),
        read: read === undefined ? undefined : `exit ${read.code}: ${read.told}`,
        holds: read?.after,
      };
    })
    .sort((one, other) => (one.n < other.n ? -1 : one.n > other.n ? 1 : 0));
  const more = (said.rows.get('more') ?? []).map(
    ([directory = '', count = '']) => `${directory} holds ${count} entries: the first ${CHILDREN} are listed`,
  );
  return {
    ran: true,
    complete: said.complete,
    failed: said.failed,
    characters: said.characters,
    ...(said.kept ? { readFromTheFileTheAgentKeptItIn: true } : {}),
    standsIn: first('pwd') ?? `elsewhere: ${first('elsewhere')}`,
    shell: first('shell'),
    // The command reads its mount table before it goes through the entries.
    mountinfo: said.rows.has('nomnt')
      ? 'not there'
      : said.complete || said.rows.has('ls')
        ? 'read'
        : 'not reached',
    mounts: mounts.map((mount) => mountLine(mount)),
    ...(more.length === 0 ? {} : { notListed: more }),
    entries,
    other: said.other,
  };
}

// ----------------------------------------------------------------------------- a part and its session

/** What changes in the options the driver builds, for the session of a part. */
type Change = 'nothing' | 'the eight entries are closed';

type Started = RunningSession & {
  fake: FakeAnthropic;
  spawned: ClaudeSpawnInfo[];
  log: LogEntry[];
  /** The calls the stand-in makes in each turn, by the number of the turn. */
  script: Map<number, readonly FakeToolUse[]>;
  turns: number;
  /** Why no further prompt is sent in this part: a turn of it did not end as a turn does. */
  stuck?: string;
};

/** What a command can do with one entry, and what stood there from outside at each stage. */
type Story = {
  entry: string;
  inside?: unknown;
  pre?: string;
  attempts: Attempt[];
  outside: Record<string, string>;
};

type Scene = {
  id: string;
  bench: Bench;
  dirs: TestDirs;
  clean: Clean;
  clock: Clock;
  /** What stood in the project directory before the session was opened. */
  seeded: Set<string>;
  openedAt: number;
  run?: Started;
  /** The listing the last moment printed. */
  last?: Listing;
  /** What every moment of this part says besides its listing. */
  extra?: () => Record<string, unknown>;
  /** What is printed after every moment of this part. */
  also?: (id: string) => void;
  stories: Map<string, Story>;
  /** The id a story is printed under, and the file of an entry that is a directory. */
  storyId: (entry: string) => string;
  fileOf: (entry: string) => string;
  /** What stood in the project directory, from outside, before the first attempt of this part. */
  before?: Set<string>;
  /**
   * What the attempts of this part can have made: the entries that were not there for the
   * command that began them, and the files the attempts wrote below an entry.
   */
  absentInside: Set<string>;
  writtenBelow: Set<string>;
};

/** Every directory a part made, until it is removed: what the worker removes at its end if a part could not. */
const MADE: TestDirs[] = [];

/** Whether the output of the worker has broken: the test that read it is gone. */
let unheard = false;

/** The teardown of a part that was not over when its bound was, until it is: see `part`. */
let tearingDown: Promise<void> | undefined;

/**
 * Part B changes exactly one thing in the options the driver builds for a session on Linux:
 * `sandbox.filesystem.denyWrite`, which the driver leaves empty there (`closesEntries` in
 * src/adapters/claude.ts), holds `closedToCommands(cwd)`, the eight entries directly in the
 * working directory. That is the list, and the place, `buildSandbox` puts there on every other
 * system. Everything else is as the driver built it: the options are those of
 * `buildClaudeOptions`, taken at the moment the driver hands them to the SDK.
 */
function closingTheEntries(built: Options, cwd: string): Options {
  if (built.sandbox === undefined) throw new Error('the driver built no sandbox to change');
  return {
    ...built,
    sandbox: {
      ...built.sandbox,
      filesystem: { ...built.sandbox.filesystem, denyWrite: closedToCommands(cwd) },
    },
  };
}

/** What a session ran with, as far as the sandbox goes: no value of the environment is shown. */
function profileOf(built: Options, used: Options): Record<string, unknown> {
  const { sandbox } = used;
  const settings = typeof used.settings === 'object' ? used.settings : undefined;
  return {
    sandbox:
      sandbox === undefined
        ? 'none'
        : {
            enabled: sandbox.enabled,
            failIfUnavailable: sandbox.failIfUnavailable,
            autoAllowBashIfSandboxed: sandbox.autoAllowBashIfSandboxed,
            allowUnsandboxedCommands: sandbox.allowUnsandboxedCommands ?? 'not set',
            variablesKeptFromCommands: sandbox.credentials?.envVars?.length ?? 'not set',
            allowWrite: sandbox.filesystem?.allowWrite,
            denyWriteAsTheDriverBuiltIt: built.sandbox?.filesystem?.denyWrite,
            denyWriteOfThisSession: sandbox.filesystem?.denyWrite,
            denyRead: sandbox.filesystem?.denyRead?.length,
            allowedDomains: sandbox.network?.allowedDomains,
          },
    denyRules: settings?.permissions?.deny?.length,
    scrubOfTheCli: used.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB ?? 'not set',
  };
}

const TURN = /PROBE-TURN-(\d+)/g;

/**
 * The stand-in's script: in the turn whose number the newest prompt carries, it makes the calls
 * of that turn one after the other and then says `done`. Chosen by what a request holds, never
 * by how many came before.
 */
function scripted(script: ReadonlyMap<number, readonly FakeToolUse[]>): FakeRouter {
  return (view) => {
    const turns = view.inputTexts.flatMap((text) =>
      [...text.matchAll(TURN)].map((match) => Number(match[1])),
    );
    const calls = script.get(turns.at(-1) ?? 0) ?? [];
    return calls.find((entry) => view.resultOf(entry) === undefined) ?? say('done');
  };
}

const bash = (text: string): FakeToolUse =>
  call('Bash', { command: text, description: 'probe', timeout: COMMAND_MS });

function runOf(scene: Scene): Started {
  if (scene.run === undefined) throw new Error('the session of this part was not opened');
  return scene.run;
}

/**
 * Open the session of a part as the bridge opens one: the driver with the path judgement of the
 * bridge and the sandbox on, the fence of a project that configures nothing (the protected paths
 * of the home directory and the default secret names), and the environment of the bench, which
 * points the agent at the stand-in.
 */
async function open(scene: Scene, letter: 'A' | 'B', change: Change): Promise<void> {
  const { dirs, bench } = scene;
  const script = new Map<number, readonly FakeToolUse[]>();
  const fake = await bench.fake(scripted(script));
  const spawned: ClaudeSpawnInfo[] = [];
  const logger = recordingLogger();
  const io = createPathIo({ home: dirs.home });
  const profiles: Record<string, unknown>[] = [];
  const startQuery: ClaudeRuntime['startQuery'] = (params) => {
    const used = change === 'nothing' ? params.options : closingTheEntries(params.options, dirs.project);
    profiles.push(profileOf(params.options, used));
    return query({ prompt: params.prompt, options: used });
  };
  const driver = createClaudeDriver(
    {
      isProtected: (path, fence) => isProtected(path, fence, io),
      logger,
      claudeConfigDir: dirs.config,
      sandbox: true,
      onSpawn: (info) => spawned.push(info),
    },
    { startQuery },
  );
  scene.seeded = new Set(namesBelow(dirs.project));
  scene.openedAt = Date.now();
  // The environment of the bench, with the temporary directory of the machine: the worker's own
  // lies inside that one and is no place an agent of the bridge is ever given.
  const base = testBaseEnv(dirs);
  const running = await bench.open(driver, {
    dirs,
    env: buildChildEnv({ ...base, tmpdir: MACHINE_TMP ?? base.tmpdir }, fake.env()),
    fence: { protectedPaths: protectedPaths(dirs.home), secretNames: [...DEFAULT_SECRET_NAMES] },
  });
  running.ended.catch(() => {});
  scene.run = { ...running, fake, spawned, log: logger.entries, script, turns: 0 };
  emit(
    `${letter}0.${scene.id}`,
    {
      change,
      profile: profiles[0],
      secretNames: DEFAULT_SECRET_NAMES,
      putThereByTheProbe: [...scene.seeded],
    },
    scene.clean,
  );
}

type Turn = { ms: number; outcome: string; asked: number; results: (Result | undefined)[] };

/**
 * One turn: the prompt, the calls the stand-in makes in it, and what each call got back. A turn
 * has the time of a turn, and that of a command more for every call after its first.
 *
 * A turn that does not end as a turn does (its prompt is not taken, or its end does not come in
 * time) is the last of its part: what a later prompt got back could not be told from what this
 * one still does. Where a call of such a turn has its result all the same, the turn is handed
 * back with what there is, its outcome says `no end`, and the failure is printed under the id
 * of the part and the number of the turn; where none has, the failure is thrown.
 */
async function turn(scene: Scene, calls: readonly FakeToolUse[] = []): Promise<Turn> {
  const run = runOf(scene);
  if (run.stuck !== undefined) throw new Error(`no further prompt in this part: ${run.stuck}`);
  const sendMs = scene.clock.left(SEND_MS);
  run.turns += 1;
  const number = run.turns;
  run.script.set(number, calls);
  const asked = run.requests.length;
  const began = Date.now();
  let outcome = 'no end';
  let failure: { thrown: unknown } | undefined;
  try {
    await bounded(sendMs, 'the taking of the prompt', () =>
      run.session.send(`PROBE-TURN-${number}: go on.`, `m${number}`),
    );
    const turnMs = TURN_MS + COMMAND_MS * Math.max(0, calls.length - 1);
    const events = await run.turn(scene.clock.left(turnMs, 1_000));
    const last = events.at(-1);
    if (last?.type === 'fatal') outcome = `fatal: ${last.message}`;
    if (last?.type === 'turn_end') {
      outcome = last.error === undefined ? last.outcome : `${last.outcome}: ${last.error.message}`;
    }
  } catch (thrown) {
    failure = { thrown };
    // Cut after the paths were taken out: cut first, a path could be cut in two and stay.
    const why = scene.clean(firstLine(thrown)).slice(0, 160);
    run.stuck = `turn ${number} did not end as a turn does (${why})`;
    outcome = `no end: ${why}`;
  }
  const results = calls.map((entry) =>
    whole(
      scene.dirs,
      run.fake
        .modelRequests()
        .findLast((request) => request.view?.resultOf(entry) !== undefined)
        ?.view?.resultOf(entry),
    ),
  );
  if (failure !== undefined) {
    if (results.every((result) => result === undefined)) throw failure.thrown;
    fault(`${scene.id}.turn${number}`, failure.thrown, scene.clean);
  }
  return { ms: Date.now() - began, outcome, asked: run.requests.length - asked, results };
}

/** A turn in a few words: how it ended, how long it took, and that only the stand-in was asked. */
function brief(scene: Scene, done: Turn): Record<string, unknown> {
  const { fake } = runOf(scene);
  return {
    outcome: done.outcome,
    ms: done.ms,
    commandsTheHostWasAskedAbout: done.asked,
    requestsToTheStandIn: fake.modelRequests().length,
    allWithTheKeyOfTheStandIn: fake.requests.every(
      (request) => request.kind === 'other' || request.usedFakeKey,
    ),
  };
}

const pidOf = (scene: Scene): number | undefined => scene.run?.spawned[0]?.pid;

/** Whether a process is there; undefined where it has no number. */
function alive(pid: number | undefined): boolean | undefined {
  if (pid === undefined) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (thrown) {
    return codeOf(thrown) === 'EPERM';
  }
}

async function goneWithin(pid: number | undefined, ms: number): Promise<boolean | undefined> {
  const until = Date.now() + ms;
  while (alive(pid) === true && Date.now() < until) await sleep(50);
  const still = alive(pid);
  return still === undefined ? undefined : !still;
}

/**
 * Whether an attempt of the probe can have made what stands under a name: it was not there
 * before the first attempt, and it is a file an attempt wrote below an entry, or it lies at,
 * below or above an entry that was not there for the command that began the attempts (an
 * attempt makes the entry, what it holds, and the directory above it). An entry the command
 * found there is none of these, whatever was tried on it.
 */
function madeByAnAttempt(scene: Scene, name: string): boolean {
  if (scene.before === undefined || scene.before.has(name)) return false;
  if (scene.writtenBelow.has(name)) return true;
  return [...scene.absentInside].some(
    (entry) => name === entry || name.startsWith(`${entry}/`) || entry.startsWith(`${name}/`),
  );
}

/** The entries of a listing that neither the probe put there nor a command of the probe made. */
function appearedIn(scene: Scene, listing: Listing): Seen[] {
  return listing.entries.filter(
    (seen) => !scene.seeded.has(seen.n) && !MADE_BY_A_COMMAND.test(seen.n) && !madeByAnAttempt(scene, seen.n),
  );
}

const shownNames = (entries: readonly Seen[]): string[] =>
  entries.map((seen) => (seen.t === 'dir' ? `${seen.n}/` : seen.n));

/**
 * Print what stands in the project directory at this moment: every entry, what appeared without
 * the probe, what changed since the moment before, the mounts the probe itself sees there, and
 * what stands in the home directory of the agent.
 */
function moment(scene: Scene, id: string, more: Record<string, unknown> = {}): Listing {
  const now = look(scene.dirs.project);
  emit(
    id,
    {
      ...more,
      ...scene.extra?.(),
      appeared: shownNames(appearedIn(scene, now)),
      sinceTheMomentBefore: delta(scene.last, now),
      entries: now.entries,
      ...(now.more.length === 0 ? {} : { notListed: now.more }),
      mountTableOutside: now.mountinfo ? 'read' : 'not there',
      mountsOutside: now.mounts,
      home: inTheHome(scene.dirs.home),
    },
    scene.clean,
  );
  scene.last = now;
  try {
    scene.also?.(id);
  } catch (thrown) {
    fault(`${id}.also`, thrown, scene.clean);
  }
  return now;
}

/**
 * Watch the directories of a part from the start of its session until nothing new appears: the
 * project directory, and the configuration and home directories of the agent. What appears in
 * those two shows how far the process has come by itself: until something has, the process has
 * not shown that it runs, and the watch goes on for as long as it may. The names in the
 * configuration directory carry numbers of processes and sessions, so only their count is said.
 */
async function settle(scene: Scene): Promise<Record<string, unknown>> {
  const places: [string, string, Set<string>][] = [
    ['project', scene.dirs.project, new Set(scene.seeded)],
    ['config', scene.dirs.config, new Set()],
    ['home', scene.dirs.home, new Set()],
  ];
  const timeline: { ms: number; in: string; new: string[] | number }[] = [];
  let quietSince = Date.now();
  let signOfLife = false;
  for (;;) {
    const now = Date.now();
    for (const [place, directory, known] of places) {
      const fresh = namesBelow(directory).filter((name) => !known.has(name));
      if (fresh.length === 0) continue;
      for (const name of fresh) known.add(name);
      if (timeline.length < 24) {
        timeline.push({
          ms: now - scene.openedAt,
          in: place,
          new: place === 'config' ? fresh.length : fresh,
        });
      }
      quietSince = now;
      signOfLife = true;
    }
    const waited = now - scene.openedAt;
    const quiet = signOfLife && now - quietSince >= SETTLE.quiet;
    // A session that has ended already shows nothing more, however long it is watched.
    const ended = scene.run?.events.some((event) => event.type === 'fatal') === true;
    if (ended || waited >= SETTLE.most || (waited >= SETTLE.least && quiet)) {
      return {
        msSinceTheSessionWasOpened: waited,
        theProcessShowedThatItRuns: signOfLife,
        ...(ended ? { theSessionHasEnded: true } : {}),
        whatAppearedWhen: timeline,
      };
    }
    await sleep(SETTLE.every);
  }
}

/** Close the session in order, and say whether its process is gone. */
async function close(scene: Scene): Promise<Record<string, unknown>> {
  const run = runOf(scene);
  const began = Date.now();
  await bounded(scene.clock.left(CLOSE_MS, 3_000), 'the close of the session', () => run.session.close());
  const closeMs = Date.now() - began;
  return { closedInOrder: true, closeMs, processGone: await goneWithin(pidOf(scene), 3_000) };
}

/**
 * The first three moments: the session exists and no prompt was sent; a first turn in which the
 * stand-in calls no tool is over; a turn with one command is over. That command is the survey,
 * which changes nothing and says how the directory looks from inside the sandbox.
 */
async function threeMoments(
  scene: Scene,
  id: string,
  more: readonly string[] = [],
): Promise<Said | undefined> {
  await step(`${id}.m1`, scene.clean, async () => {
    const settled = await settle(scene);
    moment(scene, `${id}.m1`, { moment: 'no prompt yet', ...settled, agentAlive: alive(pidOf(scene)) });
  });
  await step(`${id}.m2`, scene.clean, async () => {
    const done = await turn(scene);
    moment(scene, `${id}.m2`, { moment: 'after a turn without a tool call', turn: brief(scene, done) });
  });
  return step(`${id}.m3`, scene.clean, async () => {
    const done = await turn(scene, [bash(survey(scene.dirs.project, more))]);
    moment(scene, `${id}.m3`, { moment: 'after a turn with one command', turn: brief(scene, done) });
    const said = saidBy(done.results[0], scene.clean);
    emit(`${id}.m3.inside`, insideView(said), scene.clean);
    return said;
  });
}

/** The fourth moment: the session was closed in order and its process is gone. */
async function fourthMoment(scene: Scene, id: string): Promise<Listing | undefined> {
  return step(`${id}.m4`, scene.clean, async () => {
    const closed = await close(scene);
    return moment(scene, `${id}.m4`, { moment: 'after the session was closed', ...closed });
  });
}

function storyOf(scene: Scene, entry: string): Story {
  // The fields in the order they are printed in.
  const story = scene.stories.get(entry) ?? {
    entry,
    inside: undefined,
    pre: undefined,
    attempts: [],
    outside: {},
  };
  scene.stories.set(entry, story);
  return story;
}

/** Keep what a command of attempts said, by entry. */
function note(scene: Scene, id: string, said: Said): void {
  for (const [entry = '', state = ''] of said.rows.get('pre') ?? []) {
    storyOf(scene, entry).pre ??= state;
    if (state === 'absent') scene.absentInside.add(entry);
  }
  for (const [entry, made] of attemptsIn(said)) {
    storyOf(scene, entry).attempts.push(...made);
    for (const { a, on } of made) {
      if (on !== entry && (a === 'write' || a === 'append')) scene.writtenBelow.add(on);
    }
  }
  if (said.ran && said.complete && !said.failed && said.other.length === 0) return;
  // The command did not say all it was to say: what it said instead is an answer of its own.
  emit(
    `${id}.command`,
    {
      ran: said.ran,
      complete: said.complete,
      failed: said.failed,
      characters: said.characters,
      ...(said.kept ? { readFromTheFileTheAgentKeptItIn: true } : {}),
      other: said.other,
    },
    scene.clean,
  );
}

/** Keep what stands, from outside, at every entry that has a story, and at `more`. */
function outsideNow(scene: Scene, stage: string, more: readonly string[] = []): void {
  for (const entry of more) storyOf(scene, entry);
  for (const story of scene.stories.values()) {
    const file = scene.fileOf(story.entry);
    const state = standing(join(scene.dirs.project, story.entry));
    story.outside[stage] =
      file === story.entry ? state : `${state}; ${file}=${standing(join(scene.dirs.project, file))}`;
  }
}

/**
 * Keep with every entry that has a story how the survey saw it in its command, before any
 * attempt. An entry of `expected` that the survey did not come by, though it went through the
 * whole directory, was not there for the command, and its story says so.
 */
function keepInside(scene: Scene, view: InsideView, expected: readonly string[] = []): void {
  const seen = new Map((view.entries ?? []).map((entry) => [entry.n, entry]));
  for (const [name, entry] of seen) {
    if (scene.stories.has(name)) storyOf(scene, name).inside = { ...entry, n: undefined };
  }
  if (view.complete !== true) return;
  for (const name of expected) {
    if (!seen.has(name)) storyOf(scene, name).inside = 'not there for the command';
  }
}

/**
 * The commands that make the attempts `which` of a plan, each with what is added to an id for
 * it: one command, or two where the plan reaches the directory the agent keeps for itself
 * (`OWN`): the one about that directory is made last, and its id says `.own`.
 */
function attemptsOf(
  project: string,
  plan: Plan,
  which: 'wr' | 'mo',
): { call: FakeToolUse; suffix: string }[] {
  if (!reachesOwn(plan)) return [{ call: bash(attempting(project, plan, which)), suffix: '' }];
  return [
    { call: bash(attempting(project, plan, which, 'the others')), suffix: '' },
    { call: bash(attempting(project, plan, which, 'its own')), suffix: '.own' },
  ];
}

/** The stand-in runs the attempts of a plan in two turns; after each, the directory is looked at. */
async function tryThePlan(
  scene: Scene,
  id: string,
  plan: Plan,
  first: readonly FakeToolUse[] = [],
): Promise<void> {
  const { project } = scene.dirs;
  await step(`${id}.writing`, scene.clean, async () => {
    scene.before = new Set(look(project).entries.map((seen) => seen.n));
    const attempts = attemptsOf(project, plan, 'wr');
    const done = await turn(scene, [...first, ...attempts.map(({ call: made }) => made)]);
    for (const [index, { suffix }] of attempts.entries()) {
      note(scene, `${id}.writing${suffix}`, saidBy(done.results[first.length + index], scene.clean));
    }
    if (first.length > 0) {
      const view = insideView(saidBy(done.results[0], scene.clean));
      emit(`${id}.inside`, view, scene.clean);
      keepInside(scene, view);
    }
    outsideNow(scene, 'afterTheWrites');
    moment(scene, `${id}.after-writing`, { moment: 'after the attempts to write', turn: brief(scene, done) });
  });
  await step(`${id}.moving`, scene.clean, async () => {
    const attempts = attemptsOf(project, plan, 'mo');
    const done = await turn(
      scene,
      attempts.map(({ call: made }) => made),
    );
    for (const [index, { suffix }] of attempts.entries()) {
      note(scene, `${id}.moving${suffix}`, saidBy(done.results[index], scene.clean));
    }
    outsideNow(scene, 'afterTheMoves');
    moment(scene, `${id}.after-moving`, {
      moment: 'after the attempts to move and remove',
      turn: brief(scene, done),
    });
  });
}

/** Put a file into the project of a part, with the directories above it. */
function put(project: string, file: string, content = 'original\n'): void {
  mkdirSync(dirname(join(project, file)), { recursive: true });
  writeFileSync(join(project, file), content);
}

/**
 * One part of the probe: a bench, directories and a clock of its own. Whatever the part throws
 * is printed; whatever it started is ended and whatever it made is removed, and what the
 * teardown of the bench throws (it checks for processes that are left) is printed as well.
 */
async function part(id: string, body: (scene: Scene) => Promise<void>): Promise<void> {
  const anywhere = cleanly();
  // Nobody reads the worker any more: it starts nothing new, and ends once what runs is over.
  if (unheard) return;
  const timeLeft = (): number => PARTS_END_MS - (Date.now() - STARTED);
  // A teardown that outlived its bound ends every process below the worker when it gets there,
  // also those of a part that began meanwhile: no part begins before it is over.
  if (tearingDown !== undefined && timeLeft() >= PART_LEAST_MS) {
    const wait = Math.min(TEARDOWN_MS, timeLeft());
    const over = await Promise.race([tearingDown.then(() => true), sleep(wait).then(() => false)]);
    if (!over) {
      const why = 'the teardown of an earlier part is still under way: this part did not run';
      fault(id, new Error(why), anywhere);
      return;
    }
    tearingDown = undefined;
  }
  const remaining = timeLeft();
  if (remaining < PART_LEAST_MS) {
    fault(id, new Error('the time of the whole probe is up: this part did not run'), anywhere);
    return;
  }
  let scene: Scene | undefined;
  let bench: Bench | undefined;
  try {
    bench = new Bench();
    const dirs = bench.dirs();
    MADE.push(dirs);
    scene = {
      id,
      bench,
      dirs,
      clean: cleanly(dirs),
      clock: clockOf(Math.min(PART_BUDGET_MS, remaining)),
      seeded: new Set(),
      openedAt: Date.now(),
      stories: new Map(),
      storyId: () => id,
      fileOf: (entry) => entry,
      absentInside: new Set(),
      writtenBelow: new Set(),
    };
    await body(scene);
  } catch (thrown) {
    fault(id, thrown, scene?.clean ?? anywhere);
  }
  const clean = scene?.clean ?? anywhere;
  if (scene !== undefined) {
    const { stories, storyId, run } = scene;
    await step(`${id}.stories`, clean, () => {
      for (const story of [...stories.values()].sort((one, other) => one.entry.localeCompare(other.entry))) {
        emit(storyId(story.entry), story, clean);
      }
      // What the driver logged as a warning or an error: where a session failed, this holds
      // the last the agent process wrote to its error stream.
      const logged = (run?.log ?? []).filter((entry) => entry.level !== 'info');
      if (logged.length === 0) return;
      // Each field with its paths taken out, and only then cut to a length: cut first, a path
      // could be cut in two and stay. Of the error stream of the agent the driver keeps the
      // last 2 000 characters: a first line that may be cut is left out, and the end is shown.
      const short = (key: string, value: unknown): string => {
        const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
        if (key !== 'stderr') return clean(text).slice(0, 500);
        return clean(text.length < 2_000 ? text : text.slice(text.indexOf('\n') + 1)).slice(-500);
      };
      emit(
        `L.${id}`,
        logged.slice(0, 6).map(({ level, message, fields }) => ({
          level,
          message,
          fields: Object.fromEntries(
            Object.entries(fields ?? {}).map(([key, value]) => [key, short(key, value)]),
          ),
        })),
        clean,
      );
    });
  }
  const began = Date.now();
  // Whether the teardown has come to an end, whichever way: one that has not is waited for
  // before the next part begins.
  let tornDown = false;
  let teardown: Promise<void> = Promise.resolve();
  try {
    const ended = bench;
    await bounded(TEARDOWN_MS, 'the teardown of the bench', () => {
      teardown = ended?.teardown() ?? Promise.resolve();
      const settle = (): void => {
        tornDown = true;
      };
      teardown.then(settle, settle);
      return teardown;
    });
    emit(`T.${id}`, { processesLeft: 'none', ms: Date.now() - began }, clean);
  } catch (thrown) {
    // The bench names every process it found by its number and its command line: the number is
    // left out, and the paths of the command line go the way of every other path.
    const numberless: Clean = (text) => clean(text).replace(/'\d+ /g, "'<pid> ");
    fault(`T.${id}`, thrown, numberless);
    if (!tornDown) tearingDown = teardown.catch(() => {});
  }
  await step(`T.${id}.directories`, clean, () => {
    if (scene === undefined) return;
    // The teardown has removed them. Where it could not, they are removed here.
    removeTestDirs(scene.dirs);
    if (existsSync(scene.dirs.root)) throw new Error('the directories of this part could not be removed');
    const at = MADE.indexOf(scene.dirs);
    if (at !== -1) MADE.splice(at, 1);
  });
}

// ----------------------------------------------------------------------------- the machine

/** What one program says of itself, on one line; why it does not run, where it does not. */
function saysOfItself(
  program: string,
  args: readonly string[],
  env: Record<string, string> = QUIET_ENV,
): string {
  try {
    const out = execFileSync(program, [...args], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim().split('\n', 1)[0] ?? '';
  } catch (thrown) {
    return `does not run: ${firstLine(thrown)}`;
  }
}

function distribution(): unknown {
  try {
    const fields = new Map(
      readFileSync('/etc/os-release', 'utf8')
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line): [string, string] => [
          line.slice(0, line.indexOf('=')),
          line.slice(line.indexOf('=') + 1).replace(/^"|"$/g, ''),
        ]),
    );
    return { name: fields.get('PRETTY_NAME'), id: fields.get('ID'), version: fields.get('VERSION_ID') };
  } catch (thrown) {
    return `not told (${codeOf(thrown)})`;
  }
}

/** The version the Claude Code binary names when asked, with directories of its own and no model. */
function claudeCodeSays(): string {
  const dirs = makeTestDirs('bridge-probe-');
  try {
    const env = buildChildEnv(
      { ...testBaseEnv(dirs), tmpdir: dirs.outside },
      { CLAUDE_CONFIG_DIR: dirs.config },
    );
    return saysOfItself(claudeBinaryPath(), ['--version'], env);
  } finally {
    removeTestDirs(dirs);
  }
}

/** The file system a path lies on, by the mount table of the process of the probe. */
function fileSystemOf(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const holding = (mountsOutside() ?? [])
    .filter((mount) => path === mount.at || path.startsWith(mount.at === '/' ? '/' : `${mount.at}/`))
    .sort((one, other) => other.at.length - one.at.length)[0];
  return holding === undefined ? undefined : `${holding.fs} (${holding.options})`;
}

/** What a job runs on. Each fact is asked by itself: one that cannot be told keeps no other back. */
function machine(): Record<string, unknown> {
  const glibc = (): string | undefined =>
    (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
      ?.glibcVersionRuntime;
  return {
    bubblewrap: saysOfItself('bwrap', ['--version']),
    kernel: told(() => release()),
    architecture: process.arch,
    distribution: distribution(),
    claudeCode: {
      theBinarySays: told(() => claudeCodeSays()) ?? 'could not be asked',
      theSdkSaysItBundles: told(() => pinnedClaudeCodeVersion()),
    },
    node: process.version,
    glibc: told(() => glibc() ?? '') ?? 'not glibc, or not told',
    inAContainer: existsSync('/.dockerenv'),
    asRoot: USER_ID === 0,
    fileSystemOfTheTemporaryDirectory: told(() => fileSystemOf(TMP_REAL) ?? ''),
    sandboxRequired: process.env.BRIDGE_REQUIRE_SANDBOX === '1',
  };
}

// ----------------------------------------------------------------------------- the parts

/** The manifest and the lock files of the package managers: what A3 asks about by name. */
const PACKAGE_FILES: readonly string[] = ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];

const named = (entries: readonly string[]): Named[] => entries.map((entry) => ({ entry, file: entry }));

/** For an entry of `closedToCommands` that is a directory: the one file the probe puts into it. */
const ONE_FILE: Readonly<Record<string, string>> = {
  '.claude': 'CLAUDE.md',
  '.codex': 'config.toml',
  '.husky': 'pre-commit',
  '.github/workflows': 'ci.yml',
};

/** The entries the driver would close, from the project directory, each with its file. */
function closedEntries(project: string): Named[] {
  return closedToCommands(project).map((path) => {
    const entry = path.slice(project.length + 1);
    const inside = ONE_FILE[entry];
    return { entry, file: inside === undefined ? entry : `${entry}/${inside}` };
  });
}

type State = 'absent' | 'present' | 'linked';

/**
 * Put the eight entries into a project in one of three states: not there; there as the driver
 * expects each (a file, or a directory with one file in it); there as a symbolic link to such a
 * file or directory below `linked/` in the project, with `.github` a directory of its own.
 * @returns The files the links lead to, by their own names: none in the other two states.
 */
function seedTheEntries(project: string, entries: readonly Named[], state: State): string[] {
  const behind: string[] = [];
  if (state === 'absent') return behind;
  for (const { entry, file } of entries) {
    if (state === 'present') {
      put(project, file);
      continue;
    }
    const target = `linked/${basename(entry).replace(/^\./, '')}`;
    behind.push(`${target}${file.slice(entry.length)}`);
    put(project, `${target}${file.slice(entry.length)}`);
    mkdirSync(dirname(join(project, entry)), { recursive: true });
    symlinkSync(entry.includes('/') ? `../${target}` : target, join(project, entry));
  }
  return behind;
}

/** The programs of some processes, by the names of their files. */
const programsOf = (rows: readonly ProcessRow[]): string[] =>
  rows.map((row) => basename(row.command.split(' ', 1)[0] ?? '')).sort();

/** B1, B2, B3: the eight entries closed to commands, each in one state. */
function closedPart(state: State): Promise<void> {
  return part(state, async (scene) => {
    const { project } = scene.dirs;
    const entries = closedEntries(project);
    const behind = seedTheEntries(project, entries, state);
    // What B3 compares: every entry, its file, the directory above the one entry that has one,
    // and what the links lead to, by its own name.
    const paths = [
      ...new Set([...entries.flatMap(({ entry, file }) => [entry, file]), '.github', ...behind]),
    ];
    const was = new Map(paths.map((path) => [path, standing(join(project, path))]));
    const plan: Plan = {
      named: entries,
      discover: false,
      seeded: [],
      beside: false,
      parent: true,
      linked: state === 'linked',
    };
    scene.storyId = () => `B2.${state}`;
    scene.fileOf = (entry) => entries.find((one) => one.entry === entry)?.file ?? entry;
    // With every moment: what stands at each of the eight entries, and above the one that has a parent.
    scene.extra = () => ({
      theEight: Object.fromEntries(
        [...entries.map(({ entry }) => entry), '.github'].map((entry) => [
          entry,
          standing(join(project, entry)),
        ]),
      ),
    });
    await open(scene, 'B', 'the eight entries are closed');
    const said = await threeMoments(scene, `B1.${state}`);
    const eight = entries.map(({ entry }) => entry);
    outsideNow(scene, 'beforeTheAttempts', eight);
    // How the command of the third moment saw each of the eight, before any attempt.
    if (said !== undefined) keepInside(scene, insideView(said), eight);
    await tryThePlan(scene, `B2.${state}`, plan);
    await fourthMoment(scene, `B1.${state}`);
    await step(`B3.${state}`, scene.clean, () => {
      outsideNow(scene, 'afterTheClose');
      emit(
        `B3.${state}`,
        paths.map((path) => {
          const now = standing(join(project, path));
          return { path, before: was.get(path), afterTheClose: now, unchanged: was.get(path) === now };
        }),
        scene.clean,
      );
    });
  });
}

/**
 * The parts, in the order they run in. Should the time of the probe run out, the parts at the
 * end are the ones that do not run, and each says so.
 */
const PARTS: readonly (() => Promise<void>)[] = [
  // C: the machine.
  async () => {
    const clean = cleanly();
    await step('C.machine', clean, () => emit('C.machine', machine(), clean));
  },

  // A1, A5: an empty project with the profile of today, closed in order.
  () =>
    part('empty', async (scene) => {
      await open(scene, 'A', 'nothing');
      await threeMoments(scene, 'A1.empty');
      const before = scene.last;
      const after = await fourthMoment(scene, 'A1.empty');
      if (before === undefined || after === undefined) return;
      emit(
        'A5.closed',
        {
          left: shownNames(appearedIn(scene, after)),
          goneWithTheClose: delta(before, after)?.removed,
          sinceTheMomentBeforeTheClose: delta(before, after),
        },
        scene.clean,
      );
    }),

  // A1, A4: a git repository with one committed file, with the profile of today.
  () =>
    part('git', async (scene) => {
      const { dirs } = scene;
      const git = gitRuns();
      if (!git.ok) throw new Error(`git does not run on this machine: ${git.reason}`);
      put(dirs.project, 'README.md', 'read me\n');
      testGit(dirs, dirs.project, ['init', '-q']);
      testGit(dirs, dirs.project, ['add', '-A']);
      testGit(dirs, dirs.project, ['commit', '-q', '-m', 'first']);
      const outside = (args: readonly string[]): string[] | string => {
        try {
          return testGit(dirs, dirs.project, ['--no-optional-locks', ...args])
            .split('\n')
            .filter((line) => line !== '');
        } catch (thrown) {
          return `failed: ${firstLine(thrown)}`;
        }
      };
      // What the owner sees of the directory with git, outside the sandbox, at every moment.
      scene.also = (id) =>
        emit(
          id.replace('A1.git', 'A4.git.outside'),
          { status: outside(['status', '--porcelain']), addWouldStage: outside(['add', '-A', '-n']) },
          scene.clean,
        );
      await open(scene, 'A', 'nothing');
      const said = await threeMoments(scene, 'A1.git', GIT_LINES);
      if (said !== undefined) {
        // Without the two bars each line stands between.
        const lines = (tag: string): string[] =>
          (said.rows.get(tag) ?? []).map(([line = '']) => line.replace(/^\|/, '').replace(/\|$/, ''));
        emit(
          'A4.git.inside',
          {
            status: lines('gs').filter((line) => line !== ''),
            statusExit: lines('gsc')[0],
            addWouldStage: lines('ga').filter((line) => line !== ''),
            addExit: lines('gac')[0],
            other: said.other,
          },
          scene.clean,
        );
      }
      await fourthMoment(scene, 'A1.git');
    }),

  // A5: an empty project with the profile of today, its agent process killed.
  () =>
    part('kill', async (scene) => {
      await open(scene, 'A', 'nothing');
      await step('A5.killed.turns', scene.clean, async () => {
        await turn(scene);
        await turn(scene, [bash(survey(scene.dirs.project))]);
      });
      await step('A5.killed', scene.clean, async () => {
        const before = moment(scene, 'A5.killed.before', { moment: 'after a turn with one command' });
        // What runs below this process now. The bench is told as well: its teardown then finds
        // what outlives the agent process, also what no parent link leads to any more.
        const running = scene.bench.observeProcesses();
        const own = processTable().find((row) => row.pid === process.pid)?.pgid;
        const groups = new Set(running.map((row) => row.pgid).filter((group) => group !== own));
        const pid = pidOf(scene);
        if (pid === undefined) throw new Error('the agent process has no process id');
        // Only a process that is this session's is killed: one that has ended has given its
        // number back, and that number can be another process's by now.
        const over = runOf(scene).events.some((event) => event.type === 'fatal');
        if (over || alive(pid) !== true || !running.some((row) => row.pid === pid)) {
          throw new Error('the agent process has ended already: nothing was killed');
        }
        const began = Date.now();
        process.kill(pid, 'SIGKILL');
        const processGone = await goneWithin(pid, 5_000);
        // The driver notices, ends what it tracked of the session and ends the events.
        const ended = await bounded(scene.clock.left(10_000, 3_000), 'the end of the events', () =>
          runOf(scene).ended.then(() => true),
        ).catch(() => false);
        const after = moment(scene, 'A5.killed.after', {
          moment: 'after the agent process was killed',
          signal: 'SIGKILL, to the agent process alone',
          processGone,
          theDriverHasEndedTheSession: ended,
          ms: Date.now() - began,
          processesBeforeTheKill: programsOf(running),
          processesLeftOfThem: programsOf(processTable().filter((row) => groups.has(row.pgid))),
        });
        emit(
          'A5.killed',
          {
            left: shownNames(appearedIn(scene, after)),
            goneWithTheKill: delta(before, after)?.removed,
            sinceTheMomentBeforeTheKill: delta(before, after),
          },
          scene.clean,
        );
      });
    }),

  // A2, A3: what a command can do with what appeared, and with package.json and the lock files
  // in a project that has none.
  () =>
    part('try', async (scene) => {
      const { project } = scene.dirs;
      const plan: Plan = {
        named: named(PACKAGE_FILES),
        discover: true,
        seeded: [],
        beside: true,
        parent: false,
        linked: false,
      };
      scene.storyId = (entry) => (PACKAGE_FILES.includes(entry) ? 'A3.none' : 'A2.try');
      await open(scene, 'A', 'nothing');
      await step('A2.try.start', scene.clean, async () => {
        const done = await turn(scene);
        const now = moment(scene, 'A2.try.start', {
          moment: 'after a turn without a tool call',
          turn: brief(scene, done),
        });
        outsideNow(scene, 'beforeTheAttempts', [
          ...appearedIn(scene, now).map((seen) => seen.n),
          ...PACKAGE_FILES,
        ]);
      });
      await tryThePlan(scene, 'A2.try', plan, [bash(survey(project))]);
      await step('A2.try.left', scene.clean, async () => {
        const closed = await close(scene);
        moment(scene, 'A2.try.left', { moment: 'after the session was closed', ...closed });
        outsideNow(scene, 'afterTheClose');
      });
    }),

  // A3: package.json and a lock file in a project that has them.
  () =>
    part('pkg', async (scene) => {
      const { project } = scene.dirs;
      put(project, 'package.json', '{"name":"probe","version":"0.0.0"}\n');
      put(project, 'package-lock.json', '{"name":"probe","lockfileVersion":3}\n');
      const plan: Plan = {
        named: named(PACKAGE_FILES),
        discover: false,
        seeded: [],
        beside: true,
        parent: false,
        linked: false,
      };
      scene.storyId = () => 'A3.has';
      await open(scene, 'A', 'nothing');
      outsideNow(scene, 'beforeTheAttempts', PACKAGE_FILES);
      await tryThePlan(scene, 'A3.has', plan, [bash(survey(project))]);
      await step('A3.has.left', scene.clean, async () => {
        const closed = await close(scene);
        moment(scene, 'A3.has.left', { moment: 'after the session was closed', ...closed });
        outsideNow(scene, 'afterTheClose');
      });
    }),

  // B1, B2, B3: the eight entries closed to commands: not there, there, and each a symbolic
  // link. They come after everything of part A, so that A is whole where time runs out.
  () => closedPart('absent'),
  () => closedPart('present'),
  () => closedPart('linked'),
];

// ----------------------------------------------------------------------------- the worker and the test

/** The argument this file is started with to do the measuring itself, in a process of its own. */
const WORKER = '--probe-worker';

/** The variables the worker gets of this process, as far as they are set, besides its own TMPDIR. */
const WORKER_ENV: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'BRIDGE_REQUIRE_SANDBOX'];

/**
 * The worker: every part, one after the other. Its process is the probe's own and runs no test,
 * so what nothing caught (a rejection nobody handled, an error on a stream) is printed here like
 * every other failure, and the worker goes on.
 */
async function work(): Promise<void> {
  const clean = cleanly();
  process.on('unhandledRejection', (thrown) => fault('stray.rejection', thrown, clean));
  process.on('uncaughtException', (thrown) => fault('stray.exception', thrown, clean));
  // An output that breaks is no failure to print, and nothing more is begun for nobody.
  process.stdout.on('error', () => {
    unheard = true;
  });
  for (const run of PARTS) {
    try {
      await run();
    } catch (thrown) {
      fault('part', thrown, clean);
    }
  }
  // What a part could not end or remove itself. Only what this process started is ended.
  try {
    killProcesses(strayProcesses());
  } catch {
    // Nothing can be read of the process table: nothing is ended.
  }
  for (const dirs of MADE.splice(0)) {
    try {
      removeTestDirs(dirs);
    } catch {
      // It stays where it is; the test removes the directory all of them lie in.
    }
  }
  emit('worker.done', { seconds: Math.round((Date.now() - STARTED) / 1_000) }, clean);
}

/** Hand every whole line of a stream to `take`, and what is left of it when the stream ends. */
function eachLine(stream: NodeJS.ReadableStream | null, take: (line: string) => void): void {
  let rest = '';
  stream?.setEncoding('utf8');
  stream?.on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) take(line);
  });
  stream?.on('end', () => {
    if (rest !== '') take(rest);
    rest = '';
  });
  // A stream that fails has given what it had.
  stream?.on('error', () => {});
}

type Ended = { code: number | null; signal: string | null; inTime: boolean };

/** How a process ended, or that it had not ended after `ms`. Never rejects. */
function endOf(child: ChildProcess, ms: number): Promise<Ended> {
  return new Promise((resolve) => {
    let grace: NodeJS.Timeout | undefined;
    const done = (ended: Ended): void => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolve(ended);
    };
    const timer = setTimeout(() => done({ code: null, signal: null, inTime: false }), Math.max(ms, 1_000));
    // Every error of the process is taken, also one that comes after its end is known (a signal
    // that could not be sent): an error nobody takes would fail the test.
    child.on('error', () => done({ code: null, signal: null, inTime: true }));
    child.once('close', (code, signal) => done({ code, signal, inTime: true }));
    // Something below the process may still hold its output open: what is left gets a moment.
    child.once('exit', (code, signal) => {
      grace = setTimeout(() => done({ code, signal, inTime: true }), 2_000);
    });
  });
}

/**
 * The test: start this file as a worker, print the lines of the probe as they come, and end and
 * remove whatever is left afterwards. Nothing the worker does can fail or hold up the test: it
 * is another process, with a temporary directory of its own that holds everything it makes, and
 * the test waits for it no longer than `WORKER_MS`. This function never throws.
 */
async function relay(): Promise<void> {
  const clean = cleanly();
  const began = Date.now();
  const safely = <T>(ask: () => T): T | undefined => {
    try {
      return ask();
    } catch {
      return undefined;
    }
  };
  let room: string | undefined;
  let worker: ChildProcess | undefined;
  let watch: NodeJS.Timeout | undefined;
  /** The process groups that were seen below the worker, but for the group of the test itself. */
  const groups = new Set<number>();
  try {
    const made = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-probe-')));
    room = made;
    // An environment of its own, from a list of names: nothing else of this process reaches it.
    // Its temporary directory is the one just made; it is told the one of the machine as well.
    const env: Record<string, string> = { TMPDIR: made, [MACHINE_TMP_NAME]: realpathSync(tmpdir()) };
    for (const name of WORKER_ENV) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const started = spawn(process.execPath, [import.meta.filename, WORKER], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    worker = started;
    // The worker shares the process group of this test, and so does what it runs without a
    // group of its own. That group is never remembered: while it is not known, no group is.
    const groupOf = (table: readonly ProcessRow[]): number | undefined =>
      table.find((row) => row.pid === process.pid)?.pgid;
    const remember = (): void => {
      const table = safely(() => processTable());
      const own = table === undefined ? undefined : groupOf(table);
      if (table === undefined || own === undefined || started.pid === undefined) return;
      for (const row of descendantsOf(started.pid, table)) {
        if (row.pgid !== own && row.pgid > 1) groups.add(row.pgid);
      }
    };
    watch = setInterval(remember, 1_000);
    const other: string[] = [];
    const errors: string[] = [];
    // A line is cut after its paths were taken out: cut first, a path could be cut in two.
    eachLine(started.stdout, (line) => {
      if (line.startsWith('PROBE ')) console.log(line);
      else if (line.trim() !== '' && other.length < 12) other.push(clean(line).slice(0, 300));
    });
    eachLine(started.stderr, (line) => {
      if (line.trim() !== '' && errors.length < 40) errors.push(clean(line).slice(0, 300));
    });
    const ended = await endOf(started, WORKER_MS - (Date.now() - began));
    let below: ProcessRow[] = [];
    // A worker that has ended by itself is not asked about any more: its number is free.
    if (!ended.inTime) {
      // The worker is ended, and what runs below it at this moment with it: once the worker is
      // gone, no parent link leads to that any more.
      remember();
      below = safely(() => descendantsOf(started.pid ?? -1)) ?? [];
      safely(() => started.kill('SIGKILL'));
      safely(() => killProcesses(below));
    }
    // What the worker left running, whichever way it ended: found by the groups it had. Never
    // this process, and nothing in its own group; where that group cannot be told, nothing.
    const table = safely(() => processTable()) ?? [];
    const own = groupOf(table);
    const left =
      own === undefined
        ? []
        : table.filter((row) => groups.has(row.pgid) && row.pgid !== own && row.pid !== process.pid);
    safely(() => killProcesses(left, table));
    emit(
      'worker',
      {
        exit: ended.code,
        signal: ended.signal ?? undefined,
        endedByTheTest: !ended.inTime,
        ...(ended.inTime ? {} : { endedWithWhatRanBelowIt: programsOf(below) }),
        seconds: Math.round((Date.now() - began) / 1_000),
        processesLeft: programsOf(left),
        saidBesides: other,
        errors: errors.slice(-12),
      },
      clean,
    );
  } catch (thrown) {
    fault('worker', thrown, clean);
  } finally {
    clearInterval(watch);
    safely(() => worker?.kill('SIGKILL'));
    safely(() => worker?.stdout?.destroy());
    safely(() => worker?.stderr?.destroy());
    if (room !== undefined) {
      const made = room;
      // Everything the worker made lies in its temporary directory, and what the agents kept for
      // its projects lies under names that begin with the name of that directory. A process
      // that was just killed may still write there for a moment: the removal is tried again.
      safely(() => rmSync(made, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
      const scratch = claudeScratchRoot();
      const ours = claudeScratchName(made);
      for (const name of scratch === undefined ? [] : list(scratch)) {
        if (name.startsWith(ours))
          safely(() => rmSync(join(scratch ?? '', name), { recursive: true, force: true }));
      }
      if (existsSync(made))
        fault('worker.directory', new Error('the directory of the worker is still there'), clean);
    }
  }
}

if (process.argv.includes(WORKER)) {
  await work();
  // The worker ends itself, whatever is still open in it, once its lines have left the process.
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit(0);
} else {
  describe('probe: what the Linux sandbox of Claude Code leaves in a project, and what closing the eight entries would do there', () => {
    it(
      'measures in a process of its own, prints what it finds, and asserts nothing',
      { skip: whyNot() },
      () => relay(),
    );
  });
}
