/**
 * Clears away what the command sandbox of Claude Code leaves in a working directory on Linux.
 *
 * Measured for Claude Code 2.1.336 on Linux (docs/probes.md): so that its sandbox has something
 * to mount over, the process makes entries of its own in the directory it works in, and leaves
 * them there when it ends, however it ends. They are a fixed list (`LEFTOVERS`): in the git
 * directory of a repository, from the start of the process, five empty directories and a file
 * of no bytes; and once a command has run, `.claude` with an empty `.cc-writes` in it. The
 * list holds what was measured and no more. Looked at were the entries directly in a working
 * directory and one level below them, after a process that had ended between two of its
 * commands: what the sandbox leaves deeper in a git directory, or when its process ends while
 * a command runs, is not known and not cleared away.
 *
 * What the sandbox made and nobody used is removed. Nothing says who made an entry, so the
 * clean-up goes by what was there before and by what an entry holds:
 *  - Before a process is started in a working directory, `enter` notes which entries of the
 *    list are not there: nothing of any kind stands under the name.
 *  - When that process has ended, what `enter` returned removes each entry that was noted and is
 *    now an empty directory, or for `config.worktree` a regular file of no bytes; `.claude`
 *    after `.claude/.cc-writes`, and only when it is then empty. Everything else stays: an entry
 *    that was there before, a directory that holds something, a file that holds a byte, a
 *    symbolic link, and whatever is of another kind than the sandbox makes it. An entry of the
 *    list that somebody else made while the process ran, and left empty, goes like one of the
 *    sandbox.
 *  - Where several processes run in one working directory at a time, the note is that of the
 *    first to start, and nothing is removed before the last has ended: what the sandbox of one
 *    process made is there when the next one starts, and is not the project's own for that.
 *  - Nothing is removed from a working directory that is no longer in its place. The caller
 *    hands that judgement in, and it is asked at the moment of the clean-up.
 *
 * The clean-up looks with `lstat` and removes with `rmdir` and `unlink`, one name at a time. It
 * follows no link and so never leaves the working directory: an entry below `.git` or `.claude`
 * is looked at only where that is a directory itself. It never throws and never waits. What it
 * cannot remove stays, and the log gets one line that names no path. Nothing is locked between
 * the look at an entry and its removal: `rmdir` removes no directory that holds something by
 * then, and a file goes as it was looked at.
 *
 * On every other system nothing of this runs: nothing is noted, looked at or removed. Neither
 * for a working directory that is no absolute path: it names no place.
 */

import { lstatSync, rmdirSync, type Stats, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import type { Logger } from '../ports.ts';

/** One entry the sandbox makes: its path in a working directory, name by name, and what it is made as. */
type Leftover = { path: readonly string[]; madeAs: 'directory' | 'file' };

/**
 * The entries the sandbox makes in a working directory, exactly as they were measured, in the
 * order in which they are removed: a directory after what the sandbox makes in it.
 */
const LEFTOVERS: readonly Leftover[] = [
  { path: ['.claude', '.cc-writes'], madeAs: 'directory' },
  { path: ['.claude'], madeAs: 'directory' },
  { path: ['.git', 'NOTES_MERGE_WORKTREE'], madeAs: 'directory' },
  { path: ['.git', 'branches'], madeAs: 'directory' },
  { path: ['.git', 'glab-cli'], madeAs: 'directory' },
  { path: ['.git', 'remotes'], madeAs: 'directory' },
  { path: ['.git', 'worktrees'], madeAs: 'directory' },
  { path: ['.git', 'config.worktree'], madeAs: 'file' },
];

/**
 * Whether the clean-up runs on a system: on Linux alone, where the list was measured. (On macOS
 * the sandbox leaves entries of its own in a working directory as well, and they stay there.)
 */
function clearsAway(platform: NodeJS.Platform): boolean {
  return platform === 'linux';
}

/**
 * To be called once, when the process has ended, however it ended. `inPlace` says whether the
 * working directory is still the place it was when the process was started; one that throws
 * says no. It is asked only where there is something to decide: when no other process runs in
 * that working directory any more. A second call does nothing.
 */
export type ProcessEnded = (inPlace: () => boolean) => void;

/** The clean-up for the processes of one driver. */
export type SandboxLeftovers = {
  /**
   * A process is about to be started in the working directory `cwd`, an absolute path that is
   * spelled the same way for every process that works there. Never throws.
   * @returns What to call when that process has ended.
   */
  enter(cwd: string): ProcessEnded;
};

/** What stands under a name, as far as the clean-up tells things apart. */
type Standing = 'nothing' | 'a directory' | 'a file of no bytes' | 'something else';

function codeOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** What `lstat` says of a path: nothing where no entry stands there, undefined where it cannot be told. */
function lookAt(path: string): Stats | 'nothing' | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    return codeOf(error) === 'ENOENT' ? 'nothing' : undefined;
  }
}

/**
 * What stands at an entry of a working directory, looked at without following a link. Every name
 * above the entry has to be a directory itself: below a link, or a file, the entry would not be
 * one of the working directory, and what stands there is something else to the clean-up.
 */
function standingAt(cwd: string, path: readonly string[]): Standing {
  let place = cwd;
  for (const [index, name] of path.entries()) {
    place = join(place, name);
    const stat = lookAt(place);
    if (stat === 'nothing') return 'nothing';
    if (stat === undefined) return 'something else';
    if (index === path.length - 1) {
      if (stat.isDirectory()) return 'a directory';
      return stat.isFile() && stat.size === 0 ? 'a file of no bytes' : 'something else';
    }
    if (!stat.isDirectory()) return 'something else';
  }
  return 'something else';
}

/**
 * Remove an entry where it is what the sandbox makes it and holds nothing.
 * @returns The error code of the system where the entry is such a thing and could not be removed.
 */
function remove(cwd: string, entry: Leftover): string | undefined {
  const standing = standingAt(cwd, entry.path);
  const place = join(cwd, ...entry.path);
  try {
    if (entry.madeAs === 'directory' && standing === 'a directory') rmdirSync(place);
    if (entry.madeAs === 'file' && standing === 'a file of no bytes') unlinkSync(place);
    return undefined;
  } catch (error) {
    const code = codeOf(error) ?? 'unknown';
    // A directory that holds something stays, and what is gone by now needs no removing.
    return code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT' ? undefined : code;
  }
}

/**
 * Create the clean-up of a driver. See the top of this file for what it removes and what it
 * leaves alone.
 * @param options.platform The system the processes run on. Only on Linux does anything happen.
 */
export function createSandboxLeftovers(options: {
  platform: NodeJS.Platform;
  logger: Logger;
}): SandboxLeftovers {
  const { platform, logger } = options;
  /** For each working directory a process runs in: what was not there before the first one, and how many run. */
  const running = new Map<string, { absent: readonly Leftover[]; processes: number }>();

  const noteAbsent = (cwd: string): Leftover[] => {
    try {
      return LEFTOVERS.filter((entry) => standingAt(cwd, entry.path) === 'nothing');
    } catch {
      // What cannot be noted was not found absent: nothing is removed for it later.
      return [];
    }
  };

  const clear = (cwd: string, absent: readonly Leftover[], inPlace: () => boolean): void => {
    let kept = false;
    try {
      kept = inPlace() === true;
    } catch {
      // A working directory of which nobody knows where it is, is left as it is.
    }
    if (!kept) return;
    const failed = absent.flatMap((entry) => remove(cwd, entry) ?? []);
    if (failed.length === 0) return;
    logger.warn('claude driver could not remove what the sandbox left in a working directory', {
      entries: failed.length,
      errors: [...new Set(failed)].sort(),
    });
  };

  return {
    enter(cwd) {
      if (!clearsAway(platform) || typeof cwd !== 'string' || !isAbsolute(cwd)) return () => {};
      const noted = running.get(cwd) ?? { absent: noteAbsent(cwd), processes: 0 };
      running.set(cwd, noted);
      noted.processes += 1;
      let ended = false;
      return (inPlace) => {
        if (ended) return;
        ended = true;
        noted.processes -= 1;
        if (noted.processes > 0) return;
        running.delete(cwd);
        try {
          clear(cwd, noted.absent, inPlace);
        } catch {
          // Nothing of the clean-up, a logger that fails included, reaches whoever ended the process.
        }
      };
    },
  };
}
