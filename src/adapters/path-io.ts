/**
 * The file-system side of path judgement: `PathIo` backed by `node:fs`.
 *
 * Read-only. Nothing here creates, changes or deletes a file.
 */

import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { PathIo } from '../core/paths.ts';
import { canonicalize } from '../core/paths.ts';

/** How many dangling links may be followed for one path. The kernel gives up at a similar depth. */
const MAX_LINK_DEPTH = 40;

/**
 * Root directories of macOS through which every file has a second name that `realpath(3)` does not
 * translate back: `/.vol/<device>/<inode>` addresses a file by number, `/.nofollow/<path>` and
 * `/.resolve/<flags>/<path>` are the same file as `<path>`, and `/.file` backs file references.
 * Measured on macOS 27: a file is readable through the first three, and `realpath` answers
 * "missing", the unchanged alias, or an error. A path below them cannot be judged by its name.
 */
const ALIAS_ROOT = /^\/\.(?:vol|nofollow|resolve|file)(?:\/|$)/i;

/**
 * Where macOS mounts the data volume. Its directories are also reachable without this prefix
 * (`/System/Volumes/Data/Users` is `/Users`), and `realpath(3)` keeps whichever spelling it was given.
 */
const DATA_VOLUME = '/System/Volumes/Data';

/** Read-only directory questions, injectable so that both kinds of volume can be tested anywhere. */
export type DirectoryProbe = {
  /** Names in a directory, or undefined when it cannot be listed. */
  list(dir: string): string[] | undefined;
  /** Whether a name exists, without following a symbolic link in its last segment. */
  exists(path: string): boolean;
};

const nodeProbe: DirectoryProbe = {
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return undefined;
    }
  },
  exists(path) {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Build the `PathIo` of this machine.
 *
 * - `realpath` uses the operating system's `realpath(3)`, which returns the spelling stored on disk
 *   (so a differently-cased request for an existing file comes back in its real case). It returns
 *   undefined when nothing exists at the path (`ENOENT`, `ENOTDIR`) and throws every other error.
 * - A symbolic link whose target does not exist is followed by hand: the result is where a file
 *   created through the link would land. Chains deeper than 40 links throw.
 * - One file has one answer on macOS too: a path on the data volume is answered in its short
 *   spelling (`/Users/you`, not `/System/Volumes/Data/Users/you`), and a path below `/.vol`,
 *   `/.nofollow`, `/.resolve` or `/.file` throws, whether it was given or reached through a link.
 * - `caseInsensitive` is measured once, here, by `detectCaseInsensitive(home)`.
 */
export function createPathIo(options: { home: string }): PathIo {
  let depth = 0;
  const io: PathIo = {
    home: options.home,
    caseInsensitive: detectCaseInsensitive(options.home),
    realpath(path) {
      const resolved = realpathOrUndefined(path);
      if (resolved !== undefined) return withoutDataVolumePrefix(resolved);
      const target = danglingLinkTarget(path);
      if (target === undefined) return undefined;
      if (depth >= MAX_LINK_DEPTH) throw new Error(`too many levels of symbolic links: ${path}`);
      depth += 1;
      try {
        return canonicalize(target, io);
      } finally {
        depth -= 1;
      }
    },
  };
  return io;
}

/**
 * Whether the volume holding `home` treats names that differ only by case as the same file.
 *
 * How: without writing anything. Take a name that exists in `home` and contains an ASCII letter,
 * swap the case of its letters, and ask whether that spelling exists too. If the directory listing
 * shows both spellings as separate entries the volume is case-sensitive; otherwise the swapped
 * spelling resolves only on a case-insensitive volume. When `home` is empty or cannot be listed the
 * same test is done on the name of `home` inside its parent directory. When that is impossible as
 * well the answer is `fallback`.
 *
 * The answer describes one volume. A project on a different volume with the other behaviour is
 * judged by the rule of the home volume.
 *
 * @param fallback Used when nothing can be probed. Defaults to true on macOS, false elsewhere,
 *   matching the default file systems.
 */
export function detectCaseInsensitive(
  home: string,
  probe: DirectoryProbe = nodeProbe,
  fallback: boolean = process.platform === 'darwin',
): boolean {
  const inHome = probeDirectory(home, probe.list(home) ?? [], probe);
  if (inHome !== undefined) return inHome;
  const parent = dirname(home);
  const siblings = probe.list(parent) ?? [];
  const own = basename(home);
  return probeDirectory(parent, siblings.includes(own) ? [own] : [], probe, siblings) ?? fallback;
}

/**
 * Test the first usable candidate name in `dir`. Undefined when no candidate has an ASCII letter
 * or still exists.
 * @param listing Every name in `dir`, to recognise a swapped spelling that is a separate entry.
 */
function probeDirectory(
  dir: string,
  candidates: readonly string[],
  probe: DirectoryProbe,
  listing: readonly string[] = candidates,
): boolean | undefined {
  for (const name of candidates) {
    const swapped = swapAsciiCase(name);
    if (swapped === name) continue;
    if (listing.includes(swapped)) return false;
    if (!probe.exists(join(dir, name))) continue;
    return probe.exists(join(dir, swapped));
  }
  return undefined;
}

function swapAsciiCase(name: string): string {
  return name.replace(/[a-zA-Z]/g, (letter) => {
    const upper = letter.toUpperCase();
    return letter === upper ? letter.toLowerCase() : upper;
  });
}

function realpathOrUndefined(path: string): string | undefined {
  refuseAliasRoot(path);
  try {
    const resolved = realpathSync.native(path);
    refuseAliasRoot(resolved);
    return resolved;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function refuseAliasRoot(path: string): void {
  if (ALIAS_ROOT.test(path)) throw new Error(`cannot judge a path below an alias root: ${path}`);
}

/** The short spelling of a resolved path on the macOS data volume, when both name the same file. */
function withoutDataVolumePrefix(resolved: string): string {
  if (!resolved.startsWith(`${DATA_VOLUME}/`)) return resolved;
  const short = resolved.slice(DATA_VOLUME.length);
  return isSameFile(resolved, short) ? short : resolved;
}

function isSameFile(one: string, other: string): boolean {
  try {
    const a = statSync(one, { bigint: true });
    const b = statSync(other, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/** Where a symbolic link at `path` points, when its target is missing. Undefined when `path` is not a link. */
function danglingLinkTarget(path: string): string | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) return undefined;
    const target = readlinkSync(path);
    return target.startsWith('/') ? target : `${dirname(path)}/${target}`;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
