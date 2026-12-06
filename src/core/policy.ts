/**
 * The permission policy: one pure function that turns a request from an agent into
 * allow, ask or deny. Agents always ask; the bridge decides here.
 *
 * Fails closed. Whatever is not recognised is asked, and whatever cannot be judged is denied.
 * Nothing in this file performs I/O; the file system is seen through the injected `PathIo`.
 */

import type { PathIo } from './paths.ts';
import {
  assertNoWildcard,
  canonicalize,
  isExecutionRelevant,
  isInside,
  isProtected,
  matchesSecretName,
} from './paths.ts';
import type { Fence, Mode, PermissionRequest } from './types.ts';

/** `allow` runs the request, `ask` waits for the owner, `deny` refuses without asking. */
export type Verdict = 'allow' | 'ask' | 'deny';

/**
 * Stable identifier of the rule that produced a verdict. Written to the audit log, so an id is
 * never renamed or reused for another meaning.
 */
export type PolicyRule =
  /** A path of the request or of the fence could not be resolved, so the request cannot be judged. */
  | 'path-unresolvable'
  | 'protected-path'
  /** The request asks to leave the sandbox on a machine where an approval could not make that happen. */
  | 'escalation-unavailable'
  | 'escalation'
  | 'unclassified'
  | 'network-allowlisted'
  | 'network'
  | 'read-unknown-paths'
  | 'read-in-cwd'
  | 'read-outside'
  | 'edit-unknown-paths'
  | 'edit-outside'
  | 'edit-execution-path'
  | 'edit'
  | 'edit-auto'
  | 'command-unknown'
  | 'command-read-only'
  | 'command'
  | 'command-auto';

/** The outcome of one request: what to do, and the rule that said so. */
export type Decision = { verdict: Verdict; rule: PolicyRule };

/** Everything a decision depends on. The same input always gives the same decision for the same file system. */
export type DecideInput = {
  /** The session's mode at this moment. */
  mode: Mode;
  request: PermissionRequest;
  fence: Fence;
  /** The file system as seen now; paths are resolved again at every decision. */
  io: PathIo;
  /**
   * Whether a command the owner approves to run outside the sandbox really leaves it on this
   * machine (`AgentDriver.unsandboxed`). Absent means it does.
   */
  unsandboxed?: boolean;
};

/**
 * Decide one permission request. The first matching rule wins:
 *
 * 0. a protected path of the fence contains `*`: deny (`path-unresolvable`), whatever the request.
 *    Protected paths are plain paths; a pattern would protect nothing, so the fence is not used.
 * 1. a path of the request, or the directory it runs in (`request.cwd`), is protected: deny
 *    (`protected-path`)
 * 2. the request leaves the sandbox boundary on a machine where an approval cannot make that
 *    happen (`unsandboxed` is false): deny (`escalation-unavailable`), in every mode. Such an agent
 *    keeps the command inside the sandbox whatever the owner answers (docs/probes.md, Linux), so a
 *    question with a warning about leaving the sandbox would describe something that does not
 *    happen. The agent is told why, and can run the command inside the sandbox instead.
 * 3. the request leaves the sandbox boundary: ask (`escalation`), in every mode
 * 4. kind `other`, or a kind this function does not know: ask (`unclassified`)
 * 5. kind `network`: allow when the host is, or is a subdomain of, an allowed domain
 *    (`network-allowlisted`); otherwise ask (`network`)
 * 6. kind `read`: ask without paths (`read-unknown-paths`); allow when every path is inside the
 *    working directory (`read-in-cwd`); otherwise ask (`read-outside`)
 * 7. kind `edit`: ask without paths (`edit-unknown-paths`); ask when a path is outside the working
 *    directory and every extra write directory (`edit-outside`); ask when a path is
 *    execution-relevant, which includes everything at or below a `.git` (`edit-execution-path`);
 *    then ask in mode `ask` (`edit`) and allow in mode `auto` (`edit-auto`)
 * 8. kind `command`: ask without a command (`command-unknown`); allow a read-only command that runs
 *    inside the working directory, whose arguments resolve inside the working directory and to
 *    nothing protected, and whose request carries no path outside the working directory
 *    (`command-read-only`), in both modes; then ask in mode `ask` (`command`) and allow in mode
 *    `auto` (`command-auto`).
 *    Only the text of a command is judged here, not what the command does. A command that runs
 *    inside the sandbox, whether a rule allowed it or the owner did, is bounded by the OS sandbox
 *    of the agent and by nothing else: the sandbox keeps what the command writes inside the
 *    working directory, the extra write directories and the scratch directory of the agent, and
 *    it closes the execution-relevant entries directly in the working directory to the command
 *    (`closedToCommands` in paths.ts, and what the sandbox of the agent closes by itself), of
 *    the git directory only the hooks and the configuration. Changing a closed one takes an
 *    edit (`edit-execution-path`) or a command that leaves the sandbox (rules 2 and 3), and
 *    neither is allowed in any mode without the owner. What `closedToCommands` names is closed
 *    in that one place: a command can write a file of the same name in a subdirectory or in an
 *    extra write directory, though an edit of it asks. What a command reads is not bounded that
 *    way: it can read whatever is not protected, also outside the working directory.
 *
 * The directory a command runs in is `request.cwd` when the driver reports it and the working
 * directory of the fence otherwise. Arguments are resolved against that directory. A command whose
 * `request.cwd` lies outside the working directory is never `command-read-only`, with or without
 * arguments.
 *
 * Guarantees:
 * - Never throws. When a path cannot be canonicalised (a relative path, a link loop, a broken fence
 *   entry), or judging fails for any other reason, the verdict is deny (`path-unresolvable`). A
 *   `request.cwd` is such a path for every kind of request, also one that has no use for it.
 * - `allow` in mode `ask` is only ever given to reads inside the working directory, read-only
 *   commands and allowlisted hosts.
 * - A request that leaves the sandbox boundary is never allowed, in any mode: it is denied or the
 *   owner is asked. It is asked only where an approval makes it leave the sandbox.
 * - A mode other than `auto` is treated as `ask`, an `escalation` flag other than `false` as an
 *   escalation, and an `unsandboxed` that is neither `true` nor absent as `false`.
 */
export function decide(input: DecideInput): Decision {
  try {
    return evaluate(input);
  } catch {
    return { verdict: 'deny', rule: 'path-unresolvable' };
  }
}

function evaluate({ mode, request, fence, io, unsandboxed }: DecideInput): Decision {
  assertNoWildcard(fence.protectedPaths);
  const paths = request.paths ?? [];
  const named = request.cwd === undefined ? paths : [...paths, request.cwd];
  if (named.some((path) => isProtected(path, fence, io))) return { verdict: 'deny', rule: 'protected-path' };
  if (request.escalation !== false) {
    return canLeaveSandbox(unsandboxed)
      ? { verdict: 'ask', rule: 'escalation' }
      : { verdict: 'deny', rule: 'escalation-unavailable' };
  }
  switch (request.kind) {
    case 'network':
      return decideNetwork(request.host, fence);
    case 'read':
      return decideRead(paths, fence, io);
    case 'edit':
      return decideEdit(mode, paths, fence, io);
    case 'command':
      return decideCommand(mode, request.command, request.cwd, paths, fence, io);
    default:
      return { verdict: 'ask', rule: 'unclassified' };
  }
}

/**
 * Whether an approval lets a command leave the sandbox on this machine: when the driver says so,
 * and when it does not say. Any other value is read as a machine that cannot, which denies.
 */
function canLeaveSandbox(unsandboxed: boolean | undefined): boolean {
  return unsandboxed === undefined || unsandboxed === true;
}

// ----------------------------------------------------------------------------- network

/** One or more DNS labels of letters, digits and inner hyphens, already lower-cased. */
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function decideNetwork(host: string | undefined, fence: Fence): Decision {
  const name = normalizeHost(host ?? '');
  if (name !== undefined && fence.allowedDomains.some((entry) => hostMatchesEntry(name, entry))) {
    return { verdict: 'allow', rule: 'network-allowlisted' };
  }
  return { verdict: 'ask', rule: 'network' };
}

/** The longest name DNS allows. */
const MAX_HOST_LENGTH = 253;

/** Lower-case and drop one trailing dot. Undefined for anything that is not a bare host name (a port, a URL). */
function normalizeHost(host: string): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name.length <= MAX_HOST_LENGTH && HOST_NAME.test(name) ? name : undefined;
}

/**
 * An entry `example.com` covers that host and its subdomains. An entry `*.example.com` covers the
 * subdomains only. Any other entry that is not a host name covers nothing.
 */
function hostMatchesEntry(name: string, entry: string): boolean {
  const subdomainsOnly = entry.startsWith('*.');
  const domain = normalizeHost(subdomainsOnly ? entry.slice(2) : entry);
  if (domain === undefined) return false;
  return name.endsWith(`.${domain}`) || (!subdomainsOnly && name === domain);
}

// ----------------------------------------------------------------------------- read and edit

function decideRead(paths: readonly string[], fence: Fence, io: PathIo): Decision {
  if (paths.length === 0) return { verdict: 'ask', rule: 'read-unknown-paths' };
  if (paths.every((path) => isWithin(path, [fence.cwd], io)))
    return { verdict: 'allow', rule: 'read-in-cwd' };
  return { verdict: 'ask', rule: 'read-outside' };
}

function decideEdit(mode: Mode, paths: readonly string[], fence: Fence, io: PathIo): Decision {
  if (paths.length === 0) return { verdict: 'ask', rule: 'edit-unknown-paths' };
  const roots = [fence.cwd, ...fence.allowWrite];
  if (!paths.every((path) => isWithin(path, roots, io))) return { verdict: 'ask', rule: 'edit-outside' };
  if (paths.some((path) => roots.some((root) => isExecutionRelevant(path, root, io)))) {
    return { verdict: 'ask', rule: 'edit-execution-path' };
  }
  return mode === 'auto' ? { verdict: 'allow', rule: 'edit-auto' } : { verdict: 'ask', rule: 'edit' };
}

/** Whether a path, once canonical, is inside at least one of the directories, each canonicalised too. */
function isWithin(path: string, roots: readonly string[], io: PathIo): boolean {
  const target = canonicalize(path, io);
  return roots.some((root) => isInside(target, canonicalize(root, io), io.caseInsensitive));
}

// ----------------------------------------------------------------------------- commands

function decideCommand(
  mode: Mode,
  command: string | undefined,
  runsIn: string | undefined,
  paths: readonly string[],
  fence: Fence,
  io: PathIo,
): Decision {
  if (command === undefined || command.trim() === '') return { verdict: 'ask', rule: 'command-unknown' };
  if (readsOnlyInside(command, runsIn, paths, fence, io)) {
    return { verdict: 'allow', rule: 'command-read-only' };
  }
  return mode === 'auto' ? { verdict: 'allow', rule: 'command-auto' } : { verdict: 'ask', rule: 'command' };
}

/**
 * Whether a command is read-only and reads nothing outside the working directory: the directory it
 * runs in (`runsIn`, when the driver reported one) is inside the working directory, every path the
 * driver attached to the request is inside it, and so is every argument that may name a file.
 *
 * Arguments are relative to the directory the command runs in, so they are resolved against
 * `runsIn`, and against `fence.cwd` only when the driver did not say. The shell of an agent keeps
 * its directory between commands: after `cd /elsewhere`, `cat notes.txt` or a bare `ls` reads
 * somewhere else, and is not approved on its own. The attached paths cover drivers that report the
 * file a command was stopped for instead of the directory.
 *
 * @throws when `runsIn` or `fence.cwd` cannot be canonicalised; `decide` then denies.
 */
function readsOnlyInside(
  command: string,
  runsIn: string | undefined,
  paths: readonly string[],
  fence: Fence,
  io: PathIo,
): boolean {
  const pieces = readOnlyPieces(command, fence);
  if (pieces === undefined) return false;
  if (runsIn !== undefined && !isWithin(runsIn, [fence.cwd], io)) return false;
  if (!paths.every((path) => isWithin(path, [fence.cwd], io))) return false;
  const base = runsIn ?? fence.cwd;
  return pieces.every((piece) => staysInside(piece, base, fence, io));
}

/**
 * Whether a piece of a read-only command, read as a file name relative to `base` (the directory the
 * command runs in), resolves to an unprotected place inside the working directory. Catches a
 * symbolic link that leads out.
 *
 * A piece is only a guess at a file name (it may be a search pattern), so one that cannot be
 * resolved is not an error: the command merely loses its automatic approval.
 */
function staysInside(piece: string, base: string, fence: Fence, io: PathIo): boolean {
  const path = `${base}/${piece}`;
  try {
    return isWithin(path, [fence.cwd], io) && !isProtected(path, fence, io);
  } catch {
    return false;
  }
}

/**
 * Whether a shell command only reads, judged from its text alone. Deliberately conservative: false
 * means "not proven harmless", and the caller then asks or applies the mode.
 *
 * True only when all of these hold:
 * - The command is text of at most 1,000 characters. A longer command is not judged, and neither
 *   is a value that is not text.
 * - No shell metacharacter appears anywhere, quoted or not: `; & | < > $ ( ) { }`, backtick,
 *   newline, any other control or invisible formatting character, any whitespace other than a space.
 * - Quotes are balanced. Inside single quotes everything is literal. Inside double quotes a
 *   backslash is rejected. Outside quotes a backslash and the glob characters `* ? [` are rejected,
 *   because the shell would expand a glob into names this function cannot see.
 * - The text is exactly one simple command whose program is one of `ls cat head tail wc pwd rg grep
 *   find tree stat file which echo git`, written as a bare name.
 * - No argument, no value after `=` in an argument, and no value glued to a short option is an
 *   absolute path, starts with `~` or `=`, has a `~` right after `=` or `:`, contains a `..` segment,
 *   or is named like a secret (`fence.secretNames`). For `git` the same holds for what follows a
 *   `:` (`HEAD:.env`).
 * - No option of the program that writes, executes, reads a list of files to open, follows
 *   symbolic links out of the tree, or never returns is present. Long options are also recognised
 *   when abbreviated or followed by `=value`; a short option is recognised anywhere in a
 *   single-dash argument. The lists cover the GNU and BSD tools and the two replacements that the
 *   shell of Claude Code puts in front of them (measured: `find` runs bfs and `grep` runs ugrep):
 *   - `find`: `-delete -rm -exec -execdir -ok -okdir -fprint -fprint0 -fprintf -fls -follow
 *     -files0-from`, and `-L` / `-H`. `-rm` is how bfs spells `-delete`.
 *   - `rg`: `--pre`, `--hostname-bin`, `--search-zip` / `-z`, `--follow` / `-L`
 *   - `grep`: `-R`, `-S`, `-O`, `--dereference-recursive`, `--dereference-files`, and the ugrep
 *     options `--from` (a list of files to search), `--filter`, `--pager`, `--view` (run a
 *     program), `--config`, `--save-config` (read and write an option file)
 *   - `ls`: `-L` / `--dereference`
 *   - `tree`: `-o`, `-R`, `-l`
 *   - `tail`: `-f`, `-F`, `--follow`, `--retry`. Following a file is read-only but never ends, and a
 *     command that is approved without a person must not hang the turn.
 *   - `wc`: `--files0-from`
 *   - `file`: `-f` / `--files-from`, `-m` / `--magic-file`, `-C` / `--compile`, `-z`, `-Z`,
 *     `--uncompress`, `--uncompress-noreport`
 * - `git`: the subcommand is the first word after `git` (no options before it) and is one of
 *   `status log diff show blame ls-files rev-parse describe`; or `branch` with nothing but listing
 *   flags (`-a -r -v -vv --all --remotes --verbose --list --show-current`); or `remote` alone or
 *   with `-v`; or `tag` with nothing but `-l` / `--list`. For every subcommand these are rejected:
 *   `--output`, `-o` (also with a value attached), `--ext-diff`, `--textconv`, `--show-signature`,
 *   `--help`, and any argument containing `%G` (a signature placeholder that runs the configured
 *   signature program).
 *
 * This function does not look at the file system, and it judges a program by its name: what the
 * name runs is decided by the shell (its `PATH`, aliases and functions). `decide` adds the file
 * system: it also requires the directory the command runs in, every argument read from that
 * directory, and every path attached to the request, to resolve inside the working directory.
 *
 * Never throws. A fence whose secret names cannot be read proves nothing about an argument, so a
 * command with arguments is then not read-only.
 */
export function isReadOnlyCommand(command: string, fence: Fence): boolean {
  try {
    return readOnlyPieces(command, fence) !== undefined;
  } catch {
    return false;
  }
}

/** Longest command that is judged. Keeps the work per decision small whatever an agent sends. */
const MAX_COMMAND_LENGTH = 1000;

/** Shell metacharacters, control and format characters, and whitespace other than a space. */
const UNSAFE_ANYWHERE = /[;&|<>$`(){}\p{Cc}\p{Cf}]|[^\S ]/u;

/** Characters the shell acts on outside quotes that this parser does not model. */
const UNSAFE_UNQUOTED = '\\*?[';

/** Options a program must not carry to count as read-only. */
type OptionRules = {
  /** Letters rejected anywhere in a single-dash argument. */
  short: string;
  /** Long options, rejected in full, abbreviated, or with `=value`. */
  long: readonly string[];
  /** Arguments rejected when spelled exactly so. */
  exact: readonly string[];
};

/** For a program that has no option which writes, executes or follows links. */
const NO_UNSAFE_OPTIONS: OptionRules = { short: '', long: [], exact: [] };

/** A `Map`, so that a program called `constructor` or `toString` finds nothing. */
const PROGRAMS: ReadonlyMap<string, OptionRules> = new Map([
  ['cat', NO_UNSAFE_OPTIONS],
  ['head', NO_UNSAFE_OPTIONS],
  ['pwd', NO_UNSAFE_OPTIONS],
  ['stat', NO_UNSAFE_OPTIONS],
  ['which', NO_UNSAFE_OPTIONS],
  ['echo', NO_UNSAFE_OPTIONS],
  ['git', NO_UNSAFE_OPTIONS],
  ['ls', { short: 'L', long: ['--dereference'], exact: [] }],
  ['tail', { short: 'fF', long: ['--follow', '--retry'], exact: [] }],
  ['wc', { short: '', long: ['--files0-from'], exact: [] }],
  [
    'grep',
    {
      short: 'RSO',
      long: [
        '--dereference-recursive',
        '--dereference-files',
        '--from',
        '--filter',
        '--pager',
        '--view',
        '--config',
        '--save-config',
      ],
      exact: [],
    },
  ],
  ['rg', { short: 'zL', long: ['--pre', '--hostname-bin', '--search-zip', '--follow'], exact: [] }],
  ['tree', { short: 'oRl', long: [], exact: [] }],
  [
    'file',
    {
      short: 'fmCzZ',
      long: ['--files-from', '--magic-file', '--compile', '--uncompress', '--uncompress-noreport'],
      exact: [],
    },
  ],
  [
    'find',
    {
      short: 'LH',
      long: [],
      exact: [
        '-delete',
        '-rm',
        '-exec',
        '-execdir',
        '-ok',
        '-okdir',
        '-fprint',
        '-fprint0',
        '-fprintf',
        '-fls',
        '-follow',
        '-files0-from',
      ],
    },
  ],
]);

const GIT_ANY_ARGUMENTS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'blame',
  'ls-files',
  'rev-parse',
  'describe',
]);
const GIT_BRANCH_FLAGS: ReadonlySet<string> = new Set([
  '-a',
  '-r',
  '-v',
  '-vv',
  '--all',
  '--remotes',
  '--verbose',
  '--list',
  '--show-current',
]);
const GIT_TAG_FLAGS: ReadonlySet<string> = new Set(['-l', '--list']);
const GIT_UNSAFE_LONG: readonly string[] = [
  '--output',
  '--ext-diff',
  '--textconv',
  '--show-signature',
  '--help',
];

/**
 * The pieces of a command's arguments that may name files, when the command is read-only.
 * Undefined when it is not.
 */
function readOnlyPieces(command: string, fence: Fence): string[] | undefined {
  const [program, ...args] = splitWords(command) ?? [];
  const rules = PROGRAMS.get(program ?? '');
  if (rules === undefined || !optionsAreSafe(args, rules)) return undefined;
  if (program === 'git' && !gitIsReadOnly(args)) return undefined;
  const separators = program === 'git' ? '=:' : '=';
  const pieces = args.flatMap((arg) => pathPieces(arg, separators));
  return pieces.some((piece) => isUnsafePiece(piece, fence)) ? undefined : pieces;
}

/**
 * Split a command into words the way a shell would, for the small subset that is modelled.
 * Undefined when the text contains anything outside that subset.
 */
function splitWords(command: string): string[] | undefined {
  if (typeof command !== 'string') return undefined;
  if (command.length > MAX_COMMAND_LENGTH || UNSAFE_ANYWHERE.test(command)) return undefined;
  const words: string[] = [];
  let word = '';
  /** True once the current word has begun, which an empty pair of quotes does too. */
  let started = false;
  let quote = '';
  for (const char of command) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"') return undefined;
      else word += char;
    } else if (char === ' ') {
      if (started) words.push(word);
      word = '';
      started = false;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (UNSAFE_UNQUOTED.includes(char)) {
      return undefined;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote !== '') return undefined;
  if (started) words.push(word);
  return words;
}

function optionsAreSafe(args: readonly string[], rules: OptionRules): boolean {
  return !args.some(
    (arg) => rules.exact.includes(arg) || isLongOption(arg, rules.long) || hasShortFlag(arg, rules.short),
  );
}

/** Whether an argument spells one of `names`, in full, as a prefix (an abbreviation), or with `=value`. */
function isLongOption(arg: string, names: readonly string[]): boolean {
  const name = arg.slice(0, `${arg}=`.indexOf('='));
  return name.startsWith('--') && name.length > 2 && names.some((blocked) => blocked.startsWith(name));
}

/** Whether a single-dash argument contains one of `letters`, alone or in a cluster such as `-qf`. */
function hasShortFlag(arg: string, letters: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--')) return false;
  return [...arg.slice(1)].some((char) => letters.includes(char));
}

function gitIsReadOnly(args: readonly string[]): boolean {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || rest.some(isUnsafeGitOption)) return false;
  if (GIT_ANY_ARGUMENTS.has(subcommand)) return true;
  if (subcommand === 'branch') return rest.every((arg) => GIT_BRANCH_FLAGS.has(arg));
  if (subcommand === 'tag') return rest.every((arg) => GIT_TAG_FLAGS.has(arg));
  if (subcommand === 'remote') return rest.length === 0 || (rest.length === 1 && rest[0] === '-v');
  return false;
}

function isUnsafeGitOption(arg: string): boolean {
  return isLongOption(arg, GIT_UNSAFE_LONG) || arg.startsWith('-o') || arg.includes('%G');
}

/**
 * Every part of an argument that a program might read as a file name: the argument itself, what
 * follows each of `separators` inside it (`--file=.env`, `HEAD:.env`), and every tail of a
 * single-dash argument, where a value can be glued to an option (`-f.env`, `-rf/etc/passwd`).
 */
function pathPieces(arg: string, separators: string): string[] {
  const pieces = new Set([arg]);
  const glued = arg.startsWith('-') && !arg.startsWith('--');
  for (let start = 1; start < arg.length; start += 1) {
    if ((glued && start >= 2) || separators.includes(arg.charAt(start - 1))) pieces.add(arg.slice(start));
  }
  return [...pieces];
}

/** A leading `/`, `~` or `=`, or a `~` after `=` or `:`, where some shells still expand it (`x=a:~/b`). */
const LEAVES_THE_TREE = /^[/~=]|[=:]~/;

function isUnsafePiece(piece: string, fence: Fence): boolean {
  return (
    LEAVES_THE_TREE.test(piece) ||
    piece.split('/').includes('..') ||
    matchesSecretName(piece, fence.secretNames)
  );
}
