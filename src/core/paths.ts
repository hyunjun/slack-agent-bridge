/**
 * Path judgement for the permission policy.
 *
 * Every question about a path ("is it inside the working directory", "is it protected") is answered
 * on canonical paths made by `canonicalize()`, at the moment of each decision. Nothing is cached, so a
 * symbolic link created after an earlier decision is seen by the next one.
 *
 * Pure: the file system is reached only through the injected `PathIo`.
 */

import type { Fence } from './types.ts';

/** The file-system facts path judgement needs. Implemented by `adapters/path-io.ts`, faked in tests. */
export type PathIo = {
  /**
   * The location of `path` with every symbolic link resolved, in the spelling stored on disk.
   * Undefined when nothing exists at the path.
   *
   * A symbolic link whose target does not exist counts as existing: the implementation returns where
   * a file created through the link would land. Any other failure (a link loop, a directory that
   * cannot be searched) is thrown, and callers treat a throw as "do not allow".
   */
  realpath(path: string): string | undefined;
  /** True when names on the volume differ only by case refer to the same file. */
  caseInsensitive: boolean;
  /** Absolute home directory that `~` stands for. */
  home: string;
};

/**
 * Files and directories that later run code or steer later agent sessions, relative to a working
 * directory, as they are spelled on disk. The whole git directory (hooks, configuration, and the
 * repositories of submodules below `modules`), agent configuration and instructions, tool auto-run
 * files.
 */
const EXECUTION_RELEVANT: readonly (readonly string[])[] = [
  ['.git'],
  ['.claude'],
  ['.codex'],
  ['.mcp.json'],
  ['.envrc'],
  ['.husky'],
  ['.github', 'workflows'],
  ['.vscode', 'tasks.json'],
  ['CLAUDE.md'],
  ['AGENTS.md'],
];

/** The same entries, case-folded for comparison by name. */
const EXECUTION_RELEVANT_NAMES: readonly (readonly string[])[] = EXECUTION_RELEVANT.map((entry) =>
  entry.map(fold),
);

/**
 * Replace a leading `~` with the home directory.
 * Only `~` alone and `~/rest` expand. `~name` and a `~` anywhere else are returned unchanged.
 */
export function expandHome(path: string, home: string): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return `${home.replace(/\/+$/, '')}/${path.slice(2)}`;
  return path;
}

/**
 * The one canonical spelling of a path, for comparison.
 *
 * Guarantees:
 * - The result is absolute, has no `.`, `..` or empty segments, no trailing slash, and is in Unicode NFC.
 * - Symbolic links are resolved the way the kernel resolves them, segment by segment, so `link/..` is
 *   the parent of the link's target and not the directory that holds the link.
 * - A path that does not exist yet resolves through its deepest existing ancestor: a new file inside
 *   a symlinked directory lands where the link points. Segments below that ancestor are kept as
 *   spelled, with `..` applied textually.
 * - Nothing is cached; every call asks `io` again.
 *
 * @throws when the path is relative after home expansion or contains a NUL character, and whatever
 *   `io.realpath` throws.
 */
export function canonicalize(path: string, io: PathIo): string {
  const expanded = expandHome(path, io.home);
  if (!expanded.startsWith('/')) throw new Error(`cannot canonicalize a relative path: ${path}`);
  if (expanded.includes('\0')) throw new Error('cannot canonicalize a path that contains NUL');

  /** Canonical segments of the part that exists. */
  let real: string[] = [];
  /** Segments below it that do not exist yet. */
  const pending: string[] = [];
  for (const segment of expanded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (pending.length > 0) pending.pop();
      else real.pop();
    } else if (pending.length > 0) {
      pending.push(segment);
    } else {
      const resolved = io.realpath(joinSegments([...real, segment]));
      if (resolved === undefined) pending.push(segment);
      else real = splitSegments(resolved);
    }
  }
  return joinSegments([...real, ...pending]).normalize('NFC');
}

/**
 * Whether `child` is `parent` or lies below it. Equal paths count as inside.
 *
 * Compares whole segments, so `/x/programming-evil` is not inside `/x/programming`. Segments are
 * compared in NFC, and case-folded when `caseInsensitive` is true. Both arguments must be canonical
 * (the output of `canonicalize`).
 *
 * @throws when either path is relative or still contains a `.` or `..` segment, because the answer
 *   would be a guess.
 */
export function isInside(child: string, parent: string, caseInsensitive: boolean): boolean {
  const childSegments = comparableSegments(child, caseInsensitive);
  const parentSegments = comparableSegments(parent, caseInsensitive);
  // A parent longer than the child fails here too: the child has no segment to compare with.
  return parentSegments.every((segment, index) => segment === childSegments[index]);
}

/**
 * Whether the last segment of `path` is a secret file name.
 *
 * Rule for each entry of `secretNames`:
 * - Without a trailing `*` the name must equal the entry: `.env` matches only `.env`.
 * - With a trailing `*` the name must start with what precedes it: `.env*` matches `.env`,
 *   `.env.local` and `.envrc`.
 * - When the prefix ends in a dot the bare stem matches as well: `.env.*` matches `.env.local` and
 *   also `.env`, because someone who lists `.env.*` does not mean to leave `.env` readable.
 * - A `*` anywhere else is not a wildcard, and an empty entry matches nothing.
 *
 * Names are compared in NFC and without regard to case on every volume: treating `.ENV` as a secret
 * on a case-sensitive volume costs nothing, missing it on a case-insensitive one leaks the file.
 * The path may be relative; only its last segment is looked at. Trailing slashes and trailing `.`
 * segments are not a name and are skipped, so `.env/` and `.env/.` match like `.env`.
 */
export function matchesSecretName(path: string, secretNames: readonly string[]): boolean {
  const name = fold(splitSegments(path).findLast((segment) => segment !== '.') ?? '');
  if (name === '') return false;
  return secretNames.some((entry) => nameMatchesEntry(name, fold(entry)));
}

/**
 * Refuse a list of protected paths that holds a wildcard.
 *
 * An entry of `Fence.protectedPaths` is one place: an absolute path, optionally starting with `~`.
 * Patterns are not supported, so an entry such as `~/.claude*` would be compared as a file literally
 * named `.claude*` and protect nothing. Whoever wrote it expected protection, so the list as a whole
 * is refused instead: callers treat the throw as "cannot be judged" and deny.
 *
 * @throws when an entry contains `*`, or is not text.
 */
export function assertNoWildcard(protectedPaths: readonly string[]): void {
  for (const entry of protectedPaths) {
    if (typeof entry !== 'string') throw new Error('a protected path must be text');
    if (entry.includes('*')) throw new Error(`a protected path must not contain a wildcard: ${entry}`);
  }
}

/**
 * Whether no agent may read or write `path`.
 *
 * True when the canonical path is, or lies below, an entry of `fence.protectedPaths` (each
 * canonicalised the same way, so `~` and symbolic links in an entry are resolved), or when its file
 * name is a secret name. The name is checked both as requested and as resolved, so neither a link to
 * `.env` nor a link named `.env` gets through.
 *
 * Entries are plain paths and are compared by whole segments: `~/.claude` covers that directory and
 * everything below it, and neither `~/.claude.json` nor `~/.claude-backup`. There are no wildcards;
 * every file that needs protection is listed by its own path.
 *
 * @throws when the path or a protected entry cannot be canonicalised, and when any protected entry
 *   contains `*` (see `assertNoWildcard`), whatever the path is.
 */
export function isProtected(path: string, fence: Fence, io: PathIo): boolean {
  assertNoWildcard(fence.protectedPaths);
  const canonical = canonicalize(path, io);
  if (matchesSecretName(path, fence.secretNames)) return true;
  if (matchesSecretName(canonical, fence.secretNames)) return true;
  return fence.protectedPaths.some((entry) =>
    isInside(canonical, canonicalize(entry, io), io.caseInsensitive),
  );
}

/**
 * Whether editing `path` could run code later or steer a later agent session started in `cwd`.
 *
 * True when the path, relative to `cwd`, is or lies under one of: `.git`, `.claude`, `.codex`,
 * `.mcp.json`, `.envrc`, `.husky`, `.github/workflows`, `.vscode/tasks.json`, `CLAUDE.md`,
 * `AGENTS.md`.
 *
 * Decisions where the list alone does not say:
 * - Everything at or below a `.git` counts, not only its hooks and configuration: `.git/HEAD`,
 *   `.git/info/attributes`, and the repositories of submodules under `.git/modules`, each with hooks
 *   and configuration of its own. So does a `.git` that is a file, as in a submodule or a linked
 *   worktree, because it says where the repository is. Agents change a repository through git
 *   commands, which are judged as commands; an edit tool has no business there.
 * - An entry counts at any depth below `cwd`, not only at its root: `packages/app/CLAUDE.md` and the
 *   `.git` of a nested checkout (`vendor/lib/.git/HEAD`) take effect as soon as a tool or a session
 *   runs in that subdirectory.
 * - A directory that contains an entry counts too (`.github`, `.vscode`, and `cwd` itself):
 *   replacing or removing it replaces the entry.
 * - Names are compared without regard to case on every volume, so `claude.md` counts.
 * - Whole segments are compared: `.gitignore`, `.github/CODEOWNERS`, `.github/workflows-old` and
 *   `CLAUDE.md.bak` do not count.
 * - An entry at the root of `cwd` that is a symbolic link counts where it leads: when `CLAUDE.md`
 *   links to `docs/agents.md`, that file counts under either name, and when `.claude` links to a
 *   directory, everything below that directory counts. This is only followed for entries directly
 *   in `cwd`; a linked entry in a subdirectory is not found.
 * - Any other path outside `cwd` is not relevant to `cwd`: the result is false.
 *
 * @throws when the path, `cwd`, or an entry at the root of `cwd` cannot be canonicalised.
 */
export function isExecutionRelevant(path: string, cwd: string, io: PathIo): boolean {
  const target = canonicalize(path, io);
  const root = canonicalize(cwd, io);
  return namesAnEntry(target, root, io.caseInsensitive) || isBehindRootEntry(target, root, io);
}

/** Whether a canonical path inside `root` is, is under, or contains an entry, judged by its segments. */
function namesAnEntry(target: string, root: string, caseInsensitive: boolean): boolean {
  if (!isInside(target, root, caseInsensitive)) return false;
  const relative = splitSegments(target).slice(splitSegments(root).length).map(fold);
  if (relative.length === 0) return true;
  return relative.some((_, start) => {
    const tail = relative.slice(start);
    return EXECUTION_RELEVANT_NAMES.some((entry) => agreeOnSharedSegments(tail, entry));
  });
}

/** Whether a canonical path is, or is below, the place an entry directly in `root` resolves to. */
function isBehindRootEntry(target: string, root: string, io: PathIo): boolean {
  return EXECUTION_RELEVANT.some((entry) => {
    const resolved = canonicalize(joinSegments([...splitSegments(root), ...entry]), io);
    return isInside(target, resolved, io.caseInsensitive);
  });
}

/** True when the shorter list is a prefix of the longer one: the path is, is under, or contains the entry. */
function agreeOnSharedSegments(tail: readonly string[], entry: readonly string[]): boolean {
  return tail.slice(0, entry.length).every((segment, index) => segment === entry[index]);
}

function nameMatchesEntry(name: string, entry: string): boolean {
  if (!entry.endsWith('*')) return name === entry;
  const prefix = entry.slice(0, -1);
  if (name.startsWith(prefix)) return true;
  return prefix.endsWith('.') && name === prefix.slice(0, -1);
}

function comparableSegments(path: string, caseInsensitive: boolean): string[] {
  if (!path.startsWith('/')) throw new Error(`cannot compare a relative path: ${path}`);
  const segments = splitSegments(path);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`cannot compare a path that is not canonical: ${path}`);
  }
  return segments.map((segment) => comparable(segment, caseInsensitive));
}

function comparable(text: string, caseInsensitive: boolean): string {
  return caseInsensitive ? fold(text) : text.normalize('NFC');
}

/**
 * Case-fold for comparison. Upper-casing and then lower-casing approximates Unicode full case
 * folding (`ß` and `SS`, the long `ſ` and `s` compare equal) without a folding table.
 */
function fold(text: string): string {
  return text.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

function splitSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

function joinSegments(segments: readonly string[]): string {
  return `/${segments.join('/')}`;
}
