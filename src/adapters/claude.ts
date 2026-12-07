/**
 * The Claude driver: one Claude Code process per session, started through the Claude Agent SDK
 * with streaming input, inside the bridge's isolation profile.
 *
 * Every choice below that looks arbitrary was measured against the pinned SDK and CLI: see
 * docs/probes.md, and the comments here where a finding is newer than that document.
 *  - `settingSources: []` keeps personal, project and local settings, hooks and MCP servers out.
 *  - Tools are opened with `tools`, never `allowedTools` (which hides calls from `canUseTool`).
 *  - Two gates see tool calls. Gate 1, a host PreToolUse hook, sees every call and denies protected
 *    paths. Gate 2, `canUseTool`, asks the bridge. Gate 1 never answers "allow", because that
 *    would skip gate 2, and never throws, because by default a throwing hook lets the call run.
 *  - Protected paths are also `permissions.deny` rules (the CLI enforces them for file tools,
 *    search and commands that name the path) and sandbox `denyRead` entries (the OS enforces
 *    them for commands that do not).
 *  - A sandboxed command cannot change what runs code later or steers later sessions directly
 *    in the working directory, except in the git directory outside its hooks and its
 *    configuration. The sandbox of the CLI closes some of that to commands by itself
 *    (measured: the hooks and the configuration of the git directory, `.mcp.json`, `.vscode`,
 *    and of `.claude` its settings, commands, agents, skills and hooks). What it leaves open
 *    (measured: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.envrc`, `.husky`, `.codex`,
 *    `.github/workflows`, and the rest of `.claude`, such as its rules) the driver closes with
 *    `sandbox.filesystem.denyWrite`, on every system: the paths `closedToCommands` of
 *    core/paths.ts names for the working directory of the fence, each one place and no
 *    pattern. Measured on macOS for such an entry, whether it exists or not: a command cannot
 *    write it, remove it, move it away, move or link another file into its place, or move a
 *    directory above it away; it holds under every spelling that the volume takes for the same
 *    name (another case, and letters the volume folds to the same); where the entry is a
 *    symbolic link, the place it leads to is closed as well; and a directory above an entry
 *    that does not exist yet cannot be made by a command (`.github`). Measured on Linux
 *    (docs/probes.md): an entry that is not there cannot be made by a command, and nothing
 *    stands on disk in its place once the command has ended; one that is there, a file or a
 *    directory, cannot be written, added to, given a new file, renamed or removed, and the
 *    directory above it cannot be moved away. One gap is left on Linux: where the entry is a
 *    symbolic link, what it leads to is closed, but a command can rename and remove the link
 *    itself, put a file of its own in its place, and move the directory above it away. Not
 *    measured on Linux: whether a command can make a git directory, with hooks and a
 *    configuration, in a working directory that has none. The mount table of a command there
 *    names the hooks and the configuration of a git directory that is there as read-only, and
 *    nothing below `.git` where there is none; the tests expect what holds on macOS, that a
 *    command cannot. The file tools are not bound by any of this: an edit of such a file is
 *    put to the bridge, which always asks. The rest of the git directory stays open, because
 *    git commands write there; that includes the hooks and the configuration of the
 *    repositories of submodules below `.git/modules`, which the CLI does not close (measured).
 *  - Chat text is delivered verbatim: the CLI neither expands "@path" nor runs "/commands".
 *  - The init message of every turn is checked against the profile; a deviation ends the session.
 *  - A session whose process does not start in its working directory is ended before the
 *    process does anything. The bridge opens no session for a working directory whose path goes
 *    through a symbolic link, but the directory can be replaced by a link after that was
 *    checked, and a process that starts then works where the link leads: its commands run there
 *    and the sandbox lets them write there (measured). The process says nothing until it is
 *    handed a message. Then it names the directory it stands in to the hook on its first
 *    prompt, and waits for the answer before it does anything with the prompt; the init message
 *    of its first turn names the directory again, after that answer and some tens of
 *    milliseconds before the first model request (all measured). The driver compares both, in
 *    the bridge's canonical spelling, with the working directory of the fence, which whoever
 *    opens a session hands over canonical. That directory is taken as it was handed over and
 *    not resolved again: resolved at that moment, a link that stands in its place would pass
 *    for it. A session that is opened with a path through a link therefore ends the same way.
 *    Where the process names another place, or one that cannot be resolved, or none, the driver
 *    kills the process on the spot, and the session ends with a `fatal` event that names no
 *    path: nothing is sent to the process any more and both gates deny. A process that is
 *    caught at the hook has asked no model. One that is caught only by its init message,
 *    because it put no prompt to the hook, is killed on its way to the model (measured: before
 *    its request left; nothing makes it wait). The event is resumable exactly when the session
 *    was opened to continue a conversation: that conversation is as its earlier run left it,
 *    and is not given up for one start that was refused. A session that was opened afresh has
 *    none, and the id its process announced is not passed on. Only the start is compared: with
 *    a later prompt, and in the init message of a later turn, the process names where its
 *    shell stands, which `cd` moves (measured).
 *  - A session whose directories are no longer the places it was opened for does nothing
 *    more. A link can take the place of the working directory of a warm session, between two
 *    turns or between two calls of one turn. The process then names the place the link leads
 *    to with its next prompt and with every tool call, and reads there with Read, Grep and
 *    commands; the bridge is asked about none of that, because the process takes it for a read
 *    inside its working directory (all measured). So the two places of the driver that see
 *    everything ask every time whether the directories of the fence are still in their places:
 *    the hook on a prompt, with every prompt, and gate 1, with every tool call. The judgement
 *    is `inPlace` of core/paths.ts, the one the bridge asks for every request it decides
 *    (`createJudge`, adapters/launch.ts). Where it says no, or fails, the prompt is blocked or
 *    the call denied, the process is killed on the spot, and the session ends with a `fatal`
 *    event that names no path. That event is resumable when the session holds a conversation:
 *    once the first turn of its process has begun, and before that exactly when the session
 *    was opened to continue one.
 *  - Where the process cannot be started, the owner reads one of two fixed sentences: that the
 *    working directory of the session is not there any more, when it is no directory at that
 *    moment, and otherwise that the process could not be started. What the SDK and the system
 *    say about a failed start names paths of this machine and can give a wrong reason
 *    (measured: with the working directory gone, the SDK says that the binary does not match
 *    the C library of the system), so it goes to the log and into no event and no rejection.
 *    A start that fails at once, as it does where a file stands in the place of the working
 *    directory (measured), ends the session the same way as one that fails a moment later.
 *  - An interrupt is a stop the owner asked for. A process that does not end its turn in time is
 *    killed and the session ends with a resumable `fatal` event, instead of waiting for ever.
 *    With nothing running there is nothing to stop, and the process is not even asked.
 *  - No command is left running in the background. Left to itself the process moves a command
 *    there that is still running at its timeout (two minutes when its call names none) or whose
 *    call asks for it. Such a command runs on after its turn has ended, the process starts a
 *    turn of its own when it ends, and it can raise a permission request while no turn runs
 *    (all measured). The profile switches that off (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`): the
 *    process then stops a command at its timeout and refuses a call that asks for the
 *    background before either gate sees it. Commands get more time instead
 *    (`BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`), and both gates refuse a call that asks
 *    for the background, should a process ever hand one over. What a command has detached from
 *    itself into a process group of its own is not stopped with it (measured on macOS), and not
 *    found by the driver either: see `ProcessTracker`.
 *  - No command names network hosts for itself. With the sandbox on, the Bash tool of the process
 *    takes a list of hosts with a call (`allowed_domains`), which the owner would never see. In a
 *    session of this profile the process does nothing with the list: a host the command reaches
 *    for is asked about all the same (measured). Nothing is left to that: both gates refuse a
 *    call that carries the list, whatever it holds, and tell the model to run the command
 *    without it.
 *  - A Bash call counts as a command only when the driver reads every field it carries. Where
 *    the process asks about a call with any other field, the call is put to the bridge whole, as
 *    a request of no known kind, which the owner is always asked about. (Measured: the process
 *    refuses a field that its tool does not declare before either gate sees the call.) A call
 *    whose command the process runs without asking reaches gate 1 alone, which refuses by name
 *    only: the tests of the driver fail when the tool of the process takes a parameter that the
 *    driver neither reads nor refuses.
 *  - The driver does not count on the process for the rest. A turn that the process starts on
 *    its own is reported like every other turn. The process withdraws the request of a tool
 *    call when it stops the turn of that call, but never the request of a command for a host:
 *    that one stays open when the command has ended or was stopped at its timeout, when its
 *    turn is interrupted and when its turn has ended (all measured). The driver voids what an
 *    interrupt leaves open, and every open request when the session ends.
 *  - A message that is sent while a turn runs joins that turn where one of its tool calls ends.
 *    A turn that makes no further call ends without the message, which then starts a turn of
 *    its own at once, as does a message that was still on its way. The `turn_end` before such a
 *    turn says `more`.
 *  - On Linux no command leaves the sandbox, approved or not. The driver says so (`unsandboxed`),
 *    so that the owner is not asked for something that cannot happen.
 *  - On Linux the driver clears away what the sandbox of the CLI leaves in a working directory.
 *    So that its sandbox has something to mount over, the process makes a few empty entries in
 *    the directory it works in, in `.claude` and in the git directory, and leaves them there
 *    when it ends, however it ends (measured). Before the driver starts a process it notes
 *    which of them are not there, and once the process has ended it removes those that are
 *    empty still, as the last thing before the events of the session end
 *    (adapters/sandbox-leftovers.ts). Sessions of one driver that run in one working directory
 *    at a time go by the note of the first of them, and nothing is removed before the last has
 *    ended. Nothing is removed from a working directory that is no longer in its place
 *    (`inPlace`), and nothing of this runs on any other system.
 */

import { type ChildProcess, type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { createHash, randomUUID, type UUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';

import type { PathIo } from '../core/paths.ts';
import { canonicalize, closedToCommands, inPlace } from '../core/paths.ts';
import type { AgentEvent, ErrorClass, Fence, PermissionRequest } from '../core/types.ts';
import type { AgentDriver, AgentSession, DriverHost, Logger, SessionSpec } from '../ports.ts';
import { createPathIo } from './path-io.ts';
import { createSandboxLeftovers, type SandboxLeftovers } from './sandbox-leftovers.ts';

// ----------------------------------------------------------------------------- public surface

/** The only tools a bridge session offers the model. The init message must report exactly these. */
export const CLAUDE_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch'];

/**
 * How long a command of a session may run, in milliseconds. A command that is still running
 * when its time is up is stopped, never left running.
 */
export type CommandTimeouts = {
  /** What a call gets that names no timeout. */
  default: number;
  /** The most a call gets, whatever timeout it names. Not less than `default`. */
  max: number;
};

/**
 * What commands get unless the driver was created with other values: ten minutes, and an hour
 * for a call that asks for it. An hour is also how long the bridge lets a turn run by default.
 */
export const COMMAND_TIMEOUTS: CommandTimeouts = { default: 10 * 60_000, max: 60 * 60_000 };

/**
 * What the driver saw when it started the Claude process. Values are exactly what the child got:
 * `env` holds the credentials of the agent and must never be logged or stored.
 */
export type ClaudeSpawnInfo = {
  pid: number | undefined;
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
};

/** What the driver needs from the bridge. */
export type ClaudeDriverDeps = {
  /**
   * The bridge's single path judgement: true for a protected path and for a secret file name.
   * `fence` is the session's own, which says which file names are secrets in its project.
   */
  isProtected(absolutePath: string, fence: Fence): boolean;
  logger: Logger;
  /** The bridge-owned CLAUDE_CONFIG_DIR. Never the owner's personal one. */
  claudeConfigDir: string;
  /**
   * Run shell commands in the OS sandbox. Default true. Only tests switch it off (a test machine
   * may not provide one): without it a command that does not name a secret file can still read it.
   */
  sandbox?: boolean;
  /** Observer of each process start, for audits and for tests of the child environment. */
  onSpawn?(info: ClaudeSpawnInfo): void;
  /**
   * How long `interrupt()` waits for the process to end its turn before the driver gives the
   * process up: it is killed and the session ends with a `fatal` event. Default 10 000 ms; tests
   * shorten it.
   */
  interruptGraceMs?: number;
  /**
   * How long `close()` waits for the process to exit by itself before the driver kills what is
   * left of it, and then once more for the SDK to wind up. Default 5 000 ms; tests shorten it.
   */
  exitGraceMs?: number;
  /**
   * How long a command may run before the process stops it. Whole milliseconds from 1 to
   * 2 147 483 647 (about 25 days), the default not above the maximum: a driver cannot be created
   * with anything else. Default `COMMAND_TIMEOUTS`; tests shorten it.
   */
  commandTimeoutMs?: CommandTimeouts;
  /**
   * The bridge's canonical spelling of an absolute path, the one the working directory of a
   * session is spelled in: symbolic links resolved. Throws when the path cannot be resolved.
   * Default: `canonicalize` of the core over the file system of this machine.
   */
  canonicalize?(absolutePath: string): string;
  /**
   * Whether the directories of a session are still the places the session was opened for,
   * asked with every prompt and every tool call. A session ends when this says no or throws.
   * Default: `inPlace` of the core over the file system of this machine.
   */
  inPlace?(fence: Fence): boolean;
};

/** What the driver uses of the SDK's `Query`: the messages of the process, an interrupt and a close. */
export type ClaudeQuery = AsyncIterable<SDKMessage> & Pick<Query, 'interrupt' | 'close'>;

/**
 * The outside world as the driver reaches it. Only tests pass one. Tests of the session's own
 * logic play the Claude process themselves and start none.
 */
export type ClaudeRuntime = {
  /** Starts the Claude process: `query` of the Claude Agent SDK. */
  startQuery(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): ClaudeQuery;
  /** Reads the process table: `ps`. */
  readProcessTable(): Promise<ProcessRow[]>;
  /** The time in epoch milliseconds: `Date.now`. */
  now(): number;
  /** The operating system the driver runs on: `process.platform`. */
  platform: NodeJS.Platform;
};

/**
 * Whether a command that was approved to run outside the sandbox really leaves it. Not on Linux:
 * the sandbox is told there that no command leaves it (`buildSandbox`), and the CLI then runs a
 * command inside the sandbox whatever the command asked for and whatever was approved
 * (measured). Outside the sandbox a command on Linux would see the credentials of its agent.
 */
function commandsCanLeaveSandbox(platform: NodeJS.Platform): boolean {
  return platform !== 'linux';
}

/**
 * The longest time a command can be given: 2^31 - 1 milliseconds, about 25 days. The runtime of
 * the process says of a timer that is set for longer that it cuts the time down to this. A
 * longer time does not stop a command early (measured); when it does stop one was not measured.
 */
const LONGEST_COMMAND_TIMEOUT_MS = 2_147_483_647;

/**
 * The command timeouts of a driver, checked. The process reads these values in its own way
 * (measured): it ignores one that is not a whole number above zero and keeps its own (two
 * minutes, ten minutes), reads `1500.7` as 1500, and raises a maximum below the default to the
 * default. What it would read otherwise than the driver says on an approval card is refused,
 * and so is a time of which nobody knows how the process keeps it.
 * @throws when a value is not a whole number of milliseconds from 1 to
 *   `LONGEST_COMMAND_TIMEOUT_MS`, or the default is above the maximum.
 */
function commandTimeoutsOf(given: CommandTimeouts | undefined): CommandTimeouts {
  const { default: byDefault, max } = given ?? COMMAND_TIMEOUTS;
  const whole = (value: unknown): value is number =>
    Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= LONGEST_COMMAND_TIMEOUT_MS;
  if (!whole(byDefault) || !whole(max) || byDefault > max) {
    // A number is shown as it is and anything else by its type: the message never fails itself.
    const shown = (value: unknown): string => (typeof value === 'number' ? String(value) : typeof value);
    throw new Error(
      `command timeouts must be whole milliseconds from 1 to ${LONGEST_COMMAND_TIMEOUT_MS}, the default not above the maximum: default ${shown(byDefault)}, max ${shown(max)}`,
    );
  }
  return { default: byDefault, max };
}

/**
 * Create the `AgentDriver` for Claude Code.
 * @throws when `deps.commandTimeoutMs` holds values no session could run with.
 */
export function createClaudeDriver(
  deps: ClaudeDriverDeps,
  runtime: Partial<ClaudeRuntime> = {},
): AgentDriver {
  commandTimeoutsOf(deps.commandTimeoutMs);
  const platform = runtime.platform ?? process.platform;
  // One for all sessions of the driver: those that run in one working directory are counted together.
  const leftovers = createSandboxLeftovers({ platform, logger: deps.logger });
  return {
    agent: 'claude',
    unsandboxed: commandsCanLeaveSandbox(platform),
    open: async (spec, host) => openSession(deps, spec, host, runtime, leftovers),
  };
}

// ----------------------------------------------------------------------------- paths

const FILE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Edit', 'Write']);
const SEARCH_TOOLS: ReadonlySet<string> = new Set(['Glob', 'Grep']);

/**
 * Where relative and home-relative tool paths resolve, mirroring the agent process. `cwd` is where
 * the agent's shell stands: it starts in the working directory of the session and moves with `cd`
 * (measured: `cd sub` needs no approval, and every tool then resolves relative paths from there).
 * Gate 1 updates it from each tool call the CLI reports. Unknown values are undefined.
 *
 * The CLI reads that directory from the shell at the end of each command, with symbolic links
 * resolved, and puts a shell that a command has left outside the working directory back into it
 * (measured). It is kept here as the CLI names it: that is what the CLI resolves from.
 */
export type PathBase = { cwd?: string; home?: string };

/**
 * Resolve a path the way the CLI does (measured): surrounding whitespace is dropped, `~` and `~/…`
 * are the agent's home (`~name` is not expanded), anything relative hangs off the working
 * directory, and `..` is resolved lexically. The CLI resolves the path of Read, Edit and Write
 * before the gates see it, but hands them the path of Glob and Grep as the model wrote it.
 * Judging a different path than the one the CLI will open would be a hole, so input that cannot
 * be resolved with certainty returns undefined.
 */
export function resolveToolPath(raw: unknown, base: PathBase): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const path = raw.trim();
  if (path === '' || path.includes('\0')) return undefined;
  if (path === '~' || path.startsWith('~/')) {
    return base.home === undefined ? undefined : resolve(join(base.home, path.slice(1)));
  }
  if (isAbsolute(path)) return resolve(path);
  return base.cwd === undefined ? undefined : resolve(base.cwd, path);
}

/**
 * The part of a glob pattern before its first wildcard segment, as a directory prefix: "" when the
 * pattern starts below the search root, "/" when it starts at the root of the file system.
 * Undefined when a later segment is "..": where such a pattern leads cannot be told from its text.
 */
function globPrefix(pattern: string): string | undefined {
  const segments = pattern.split('/');
  const firstWild = segments.findIndex((segment) => /[*?[\]{}!]/.test(segment));
  const literal = firstWild === -1 ? segments.slice(0, -1) : segments.slice(0, firstWild);
  if (firstWild !== -1 && segments.slice(firstWild).includes('..')) return undefined;
  const prefix = literal.join('/');
  return prefix === '' && pattern.startsWith('/') ? '/' : prefix;
}

/**
 * Absolute paths a tool call names. An empty list means the tool takes no path; undefined means
 * the input of a path tool was malformed, which callers must treat as not classifiable.
 */
export function touchedPaths(toolName: string, input: unknown, base: PathBase): string[] | undefined {
  if (!FILE_TOOLS.has(toolName) && !SEARCH_TOOLS.has(toolName)) return [];
  if (typeof input !== 'object' || input === null) return undefined;
  const fields = input as Record<string, unknown>;
  if (FILE_TOOLS.has(toolName)) {
    const path = resolveToolPath(fields.file_path, base);
    return path === undefined ? undefined : [path];
  }
  const root = fields.path === undefined ? base.cwd : resolveToolPath(fields.path, base);
  if (root === undefined) return undefined;
  if (toolName !== 'Glob') return [root];
  if (typeof fields.pattern !== 'string') return undefined;
  // A pattern can leave the search root ("../other/**") or be absolute. Braces are not expanded:
  // for patterns this is best effort, and the deny rules are what holds.
  const prefix = globPrefix(fields.pattern);
  if (prefix === undefined) return undefined;
  const reach = prefix === '' ? root : resolveToolPath(prefix, { ...base, cwd: root });
  if (reach === undefined) return undefined;
  return reach === root ? [root] : [root, reach];
}

// ----------------------------------------------------------------------------- settings

const RULE_UNSAFE = /[()[\]{}*?!\\\n\r]/;

function rulePath(path: string): string {
  if (!isAbsolute(path) || RULE_UNSAFE.test(path)) {
    throw new Error(`protected path cannot be written as a deny rule: ${path}`);
  }
  // In permission rules "//" starts an absolute file-system path.
  return `/${resolve(path)}`;
}

/** A glob for `name` that matches it in any letter case: the fence compares names without case. */
function anyCase(name: string): string {
  const classes = [...name].map((char) => {
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    return lower !== upper && lower.length === 1 && upper.length === 1 ? `[${lower}${upper}]` : char;
  });
  return classes.join('');
}

/**
 * Globs for one entry of `secretNames`, by the rules of the fence: an exact name, or a prefix
 * when the entry ends in `*`; `.env.*` covers `.env` too; an empty entry matches nothing.
 */
function nameGlobs(entry: string): string[] {
  if (entry === '') return [];
  const prefix = entry.endsWith('*') ? entry.slice(0, -1) : entry;
  if (prefix.includes('/') || RULE_UNSAFE.test(prefix)) {
    throw new Error(`secret name cannot be written as a deny rule: ${entry}`);
  }
  const names = prefix === entry ? [prefix] : [`${prefix}*`];
  if (prefix !== entry && prefix.length > 1 && prefix.endsWith('.')) names.push(prefix.slice(0, -1));
  // As written and in any case: the CLI ignores case on a volume that does, this covers the rest.
  return [...new Set(names.flatMap((name) => [name, anyCase(name)]))];
}

/**
 * Deny rules that cover every protected path and secret name, for reading and for editing.
 * Throws when an entry cannot be expressed as a rule: starting without it would fail open.
 */
export function buildDenyRules(fence: Pick<Fence, 'protectedPaths' | 'secretNames'>): string[] {
  const targets: string[] = [];
  for (const path of fence.protectedPaths) {
    const absolute = rulePath(path);
    targets.push(absolute, `${absolute}/**`);
  }
  for (const glob of fence.secretNames.flatMap(nameGlobs)) {
    // Below the working directory, and anywhere on the file system.
    targets.push(`**/${glob}`, `//**/${glob}`);
  }
  return targets.flatMap((target) => [`Read(${target})`, `Edit(${target})`]);
}

/**
 * Whether the credentials of the agent are kept from its commands by the scrub of the CLI
 * (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`). Everywhere but on Linux with the sandbox on. Measured
 * there (docs/probes.md): the scrub runs every command in a frame of its own that leaves /home,
 * /root, /tmp and /var writable, and the limit the sandbox puts on writes is then not applied,
 * so a command writes anywhere below them. Without the scrub the sandbox keeps writes in the
 * working directory, and keeps the environment of the agent from commands itself
 * (`keptFromCommands`); it is told as well that no command leaves it, which the scrub saw to.
 */
function scrubsCommands(platform: NodeJS.Platform, sandboxed: boolean): boolean {
  return !(platform === 'linux' && sandboxed);
}

/**
 * What a command needs of the environment of its agent: where programs are, the home and the
 * temporary directory, the language and the name of the account.
 */
const FOR_COMMANDS: ReadonlySet<string> = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME']);

/**
 * The variables of the agent's environment that the sandbox unsets for commands where the scrub
 * of the CLI is not used: every one a command does not need, a credential or not. Whatever the
 * owner put into `agent.env` is for the agent, and nothing of it is for what the agent runs.
 */
function keptFromCommands(env: Readonly<Record<string, string>>): { name: string; mode: 'deny' }[] {
  return Object.keys(env)
    .filter((name) => !FOR_COMMANDS.has(name))
    .sort()
    .map((name) => ({ name, mode: 'deny' }));
}

function buildSandbox(
  fence: Fence,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string>>,
): NonNullable<Options['sandbox']> {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: false,
    failIfUnavailable: true,
    // Where the scrub is not used, the sandbox does what the scrub did: it lets no command out,
    // whatever the command asks for, and unsets the environment of the agent for commands.
    ...(scrubsCommands(platform, true)
      ? {}
      : { allowUnsandboxedCommands: false, credentials: { envVars: keptFromCommands(env) } }),
    filesystem: {
      allowWrite: [...fence.allowWrite],
      // What runs code later or steers later sessions directly in the working directory, as far
      // as the sandbox of the CLI leaves it open to a command (see the top of this file): the
      // same list on every system. On Linux it leaves one gap (measured): of an entry that is a
      // symbolic link the sandbox there closes what the link leads to and not the link, so a
      // command can rename the link, remove it and put a file of its own in its place.
      denyWrite: closedToCommands(fence.cwd),
      denyRead: [...fence.protectedPaths],
    },
    network: { allowedDomains: [...fence.allowedDomains] },
  };
}

/**
 * The environment of the agent process: what the session was given, and on top of it what makes
 * the profile. A variable of the profile cannot be set from `spec.env`.
 */
function buildEnv(
  spec: SessionSpec,
  claudeConfigDir: string,
  timeouts: CommandTimeouts,
  scrub: boolean,
): Record<string, string> {
  // Never from `spec.env`: where the scrub is not used, the variable is not there at all.
  const { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: _given, ...given } = spec.env;
  // The SDK replaces the child environment with this object. Nothing comes from process.env.
  return {
    ...given,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    ...(scrub ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' } : {}),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // A command runs to its end inside its turn or is stopped (measured): with this, a command
    // that is still running at its timeout is ended instead of being moved to the background,
    // and the Bash tool takes no `run_in_background` at all.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    // The time commands get instead (measured: both are honoured, and the tool description tells
    // the model the two numbers).
    BASH_DEFAULT_TIMEOUT_MS: String(timeouts.default),
    BASH_MAX_TIMEOUT_MS: String(timeouts.max),
  };
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];

function effortOf(spec: SessionSpec): EffortLevel | undefined {
  if (spec.effort === undefined) return undefined;
  const level = EFFORT_LEVELS.find((candidate) => candidate === spec.effort);
  if (level === undefined) throw new Error(`unsupported effort for Claude: ${spec.effort}`);
  return level;
}

// ----------------------------------------------------------------------------- labels

const LABEL_LIMIT = 80;

function firstLine(text: string, limit = LABEL_LIMIT): string {
  const line = text.trim().split('\n', 1)[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

function displayPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined) return path;
  const inside = relative(cwd, path);
  return inside !== '' && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A short one-line label for a tool call, such as "Bash: npm test". */
export function toolLabel(toolName: string, input: unknown, base: PathBase): string {
  const fields = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  let subject = '';
  if (toolName === 'Bash') subject = text(fields.command);
  else if (FILE_TOOLS.has(toolName)) {
    const path = resolveToolPath(fields.file_path, base);
    subject = path === undefined ? text(fields.file_path) : displayPath(path, base.cwd);
  } else if (SEARCH_TOOLS.has(toolName)) subject = text(fields.pattern);
  else if (toolName === 'WebFetch') subject = text(fields.url);
  else if (toolName === 'SandboxNetworkAccess') subject = text(fields.host);
  const line = firstLine(subject, LABEL_LIMIT - toolName.length - 2);
  return line === '' ? toolName : `${toolName}: ${line}`;
}

// ----------------------------------------------------------------------------- gate 2: requests

/** What `canUseTool` knows about a call besides its name and input. */
export type PermissionContext = PathBase & {
  /** Request id: the tool-use id when the CLI gave one. */
  id: string;
  /** The path the CLI says triggered the request, when it named one. */
  blockedPath?: string;
  /** How long commands of the session may run. `COMMAND_TIMEOUTS` when absent. */
  timeouts?: CommandTimeouts;
};

function webHost(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? undefined : host;
  } catch {
    return undefined;
  }
}

function editDetail(path: string, fields: Record<string, unknown>): string {
  const scope = fields.replace_all === true ? ' (every occurrence)' : '';
  return [path, `--- old${scope}`, text(fields.old_string), '+++ new', text(fields.new_string)].join('\n');
}

function searchDetail(toolName: string, fields: Record<string, unknown>, paths: readonly string[]): string {
  const filter = typeof fields.glob === 'string' ? `, files matching ${fields.glob}` : '';
  return `${toolName} ${JSON.stringify(text(fields.pattern))} in ${paths.join(', ')}${filter}`;
}

/** A refusal of the driver's own: what the model is told, and what the log says about the call. */
type Refusal = { reason: string; logged: string };

/** What the model is told when a call asks to leave its command running in the background. */
const NO_BACKGROUND =
  'This session runs no command in the background. Run the command in the foreground and give it the timeout it needs: it is stopped when that time is up.';

/**
 * What a gate logs when it refuses a call that asks for the background. The process was expected
 * to refuse that call first, so a line of this kind says that the profile no longer holds what
 * was measured.
 */
const PROFILE_BREACH =
  'claude process handed over a call that the profile switches off; the driver refused it';

/** What the model is told when a call names network hosts for its command. */
const NO_HOST_LIST =
  'This session takes no network hosts with a command. Run the command without allowed_domains: the owner is asked about a host when the command reaches for it.';

/**
 * What a gate logs when it refuses a call that names network hosts for its command. With the
 * sandbox on, the tool of the process takes such a list, so a model can send one at any time: a
 * line of this kind says that one did, not that the profile is broken.
 */
const HOSTS_NAMED =
  'claude process handed over a command that names network hosts of its own; the driver refused it';

/**
 * Why the driver refuses a tool call by itself, whoever might approve it; undefined when it has
 * no such reason.
 *
 * A Bash call that asks to leave its command running in the background is refused: in a bridge
 * session a command runs to its end inside its turn or is stopped. As long as the profile holds,
 * the process refuses such a call before either gate sees it, whatever its flag says ("An
 * unexpected parameter `run_in_background` was provided", measured). Both gates ask here all
 * the same, so that a process which hands one over does not get it run, approved or not. A flag
 * that does not plainly say no counts as asking.
 *
 * A Bash call that names network hosts for its command (`allowed_domains`) is refused, whatever
 * the field holds, an empty list too: which hosts a command reaches is the owner's to say, host
 * by host, and the owner would never see the list. With the sandbox on, the tool of the process
 * takes the field and hands a call that carries a list of hosts, or an empty one, to both gates
 * as the model wrote it; a call whose command the process runs without asking reaches the hook
 * alone (all measured). In a session of this profile the process does nothing with the list: a
 * host the project does not allow is asked about all the same when that command reaches for it,
 * and a later command meets what it would have met without the list (measured). The gates
 * refuse the call regardless, so that nothing rests on that.
 */
function refusalOf(toolName: string, input: unknown): Refusal | undefined {
  if (toolName !== 'Bash' || typeof input !== 'object' || input === null) return undefined;
  const background = (input as Record<string, unknown>).run_in_background;
  if (background !== undefined && background !== false) {
    return { reason: NO_BACKGROUND, logged: PROFILE_BREACH };
  }
  return 'allowed_domains' in input ? { reason: NO_HOST_LIST, logged: HOSTS_NAMED } : undefined;
}

/**
 * What a Bash call says about how its command is run besides the command itself: the timeout it
 * names, in one line that says when the command is stopped because of it. The line stands in
 * front of the command in the detail, where the owner sees it even when only the beginning of a
 * long command is shown. A call that names no timeout gets no line: its command runs like every
 * command of the session, which is stopped after the default of the session.
 *
 * A command that is still running at its timeout is stopped (measured, with background commands
 * switched off: the process ends the command with what runs below it and in its process group,
 * kills what ignores that about a second and a half later, and reports the call as failed,
 * "Command timed out after …"). Which timeout applies was measured too: the one the call names
 * and never more than the maximum of the session; the default of the session when the call
 * names 0; and a number below zero stops the command as soon as it has started.
 *
 * Undefined when the call cannot be read with certainty: a timeout that is no finite number, or
 * a background flag that does not plainly say no (`refusalOf`). (Measured: the CLI turns
 * "600000" into a number before it asks, and refuses any other type itself.)
 */
function commandNotes(fields: Record<string, unknown>, timeouts: CommandTimeouts): string[] | undefined {
  const { run_in_background: background, timeout } = fields;
  if (background !== undefined && background !== false) return undefined;
  if (timeout === undefined) return [];
  if (typeof timeout !== 'number' || !Number.isFinite(timeout)) return undefined;
  const named = `# Timeout: ${timeout} ms`;
  if (timeout === 0) {
    return [`${named}, which counts as none: the command is stopped after ${timeouts.default} ms.`];
  }
  if (timeout < 0) return [`${named}. The command is stopped as soon as it has started.`];
  if (timeout > timeouts.max) {
    return [`${named}. That is more than a command gets here: it is stopped after ${timeouts.max} ms.`];
  }
  return [`${named}. The command is stopped when it has run that long.`];
}

/**
 * The fields of a Bash call that the driver reads: the command, how long it may run, whether it
 * stays in the foreground and whether it leaves the sandbox, and what the model says the command
 * is for, which is not what runs and is shown to nobody. What the process makes of any other
 * field the driver does not know, so a call that carries one is no command to judge by its text.
 * (`allowed_domains` is none of them: the gates refuse a call that carries it, see `refusalOf`.)
 */
const COMMAND_FIELDS: ReadonlySet<string> = new Set([
  'command',
  'timeout',
  'description',
  'run_in_background',
  'dangerouslyDisableSandbox',
]);

/**
 * Classify a `canUseTool` call for the bridge's policy. Anything that cannot be classified with
 * certainty becomes kind "other", which the policy always asks about and whose detail is the
 * whole call. A Bash call is a command only when every field it carries is one of
 * `COMMAND_FIELDS` and holds a value the driver can read.
 *
 * The directory of a command is reported as `context.cwd` spells it; gate 2 makes it canonical.
 */
export function describePermission(
  toolName: string,
  input: Record<string, unknown>,
  context: PermissionContext,
): PermissionRequest {
  const base = { id: context.id, tool: toolName, summary: toolLabel(toolName, input, context) };
  const other: PermissionRequest = {
    ...base,
    kind: 'other',
    detail: `${toolName} ${JSON.stringify(input, null, 2)}`,
    escalation: false,
  };
  const paths = touchedPaths(toolName, input, context);
  if (paths === undefined) return other;

  if (toolName === 'Bash') {
    // The flag that asks to leave the sandbox is a boolean when it is there (measured: the CLI
    // turns "true" into one before it asks, and refuses any other type itself).
    const leaves = input.dangerouslyDisableSandbox;
    const plain = leaves === undefined || typeof leaves === 'boolean';
    const notes = commandNotes(input, context.timeouts ?? COMMAND_TIMEOUTS);
    const known = Object.keys(input).every((field) => COMMAND_FIELDS.has(field));
    if (typeof input.command !== 'string' || notes === undefined || !plain || !known) {
      // A call that cannot be read, or that carries a field the driver does not read, is handed
      // back as it is, and what the CLI makes of it is not known: it asks to leave the sandbox
      // unless its flag plainly says that it does not.
      return { ...other, escalation: leaves !== undefined && leaves !== false };
    }
    const escalation = leaves === true;
    const blocked = resolveToolPath(context.blockedPath, context);
    return {
      ...base,
      kind: 'command',
      // The approval is bound to the detail: a command approved with one timeout is not approved
      // with another.
      detail: [...notes, input.command].join('\n'),
      command: input.command,
      escalation,
      // Where the command runs, and the path the CLI stopped it for: the policy judges the
      // command text against the session's working directory, which the shell may have left.
      ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
      ...(blocked === undefined ? {} : { paths: [blocked] }),
    };
  }
  if (toolName === 'Edit' || toolName === 'Write') {
    // The detail must show what changes. Text it cannot show as it is makes the call unreadable.
    const changes = toolName === 'Edit' ? [input.old_string, input.new_string] : [input.content];
    if (changes.some((change) => typeof change !== 'string')) return other;
    const path = paths[0] ?? '';
    const detail =
      toolName === 'Edit'
        ? editDetail(path, input)
        : [path, '+++ new content', text(input.content)].join('\n');
    return { ...base, kind: 'edit', detail, paths, escalation: false };
  }
  if (toolName === 'Read') {
    return { ...base, kind: 'read', detail: `Read ${paths.join(', ')}`, paths, escalation: false };
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    return { ...base, kind: 'read', detail: searchDetail(toolName, input, paths), paths, escalation: false };
  }
  if (toolName === 'WebFetch') {
    const host = webHost(input.url);
    if (host === undefined) return other;
    const detail = [text(input.url), text(input.prompt)].filter((part) => part !== '').join('\n\n');
    return { ...base, kind: 'network', detail, host, escalation: false };
  }
  if (toolName === 'SandboxNetworkAccess') {
    if (typeof input.host !== 'string' || input.host === '') return other;
    const host = input.host.toLowerCase();
    return {
      ...base,
      kind: 'network',
      // The process asks about a host, not about one command (measured). The request stays open
      // when the command that reached for the host has ended or was stopped at its timeout, and
      // a command that reaches for the host meanwhile waits for the same answer. An approval
      // opens the host to every later command until the process ends; a denial is forgotten,
      // and the next command that reaches for the host asks again.
      detail: [
        `A sandboxed command wants to reach ${host}.`,
        `An approval lets every command of this agent process reach ${host}, until the process ends.`,
      ].join('\n'),
      host,
      escalation: false,
    };
  }
  return other;
}

// ----------------------------------------------------------------------------- gates

function safeLog(
  logger: Logger,
  level: 'info' | 'warn' | 'error',
  message: string,
  fields?: Record<string, unknown>,
): void {
  try {
    logger[level](message, fields);
  } catch {
    // A failing logger must not turn a denial into an exception.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hookDeny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

type HookCall = { hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown; cwd?: unknown };

/**
 * What the `fatal` event says when a directory of a running session is no longer the directory
 * the session was opened for, and what a prompt or a tool call of such a session is answered
 * with. It names no path: the text reaches the owner.
 */
const NO_LONGER_IN_PLACE =
  'A directory of the session is no longer the directory the session was opened for: the working directory, or a directory its commands may write to, was moved, removed or replaced. The bridge ended the session at once.';

/**
 * Gate 1: the PreToolUse hook. Sees every tool call, including the ones the CLI allows by itself
 * (reads and searches inside the working directory, and commands that only read). Denies
 * protected paths and what the driver refuses by itself (`refusalOf`); has no opinion on anything
 * else, so gate 2 still runs. Any exception or unexpected input is a denial.
 *
 * Before anything else it asks `keepsPlace`, with every call: whether the directories of the
 * session are still the places the session was opened for. It denies the call of a session for
 * which they are not, whatever the call is; `keepsPlace` has ended that session when it says no.
 *
 * @param place Shared with gate 2. This gate records in it where the CLI says its shell stands
 *   with each call, so both gates resolve relative paths where the CLI will.
 */
export function createPathGate(
  place: PathBase,
  isProtected: (absolutePath: string) => boolean,
  logger: Logger,
  isOpen: () => boolean = () => true,
  keepsPlace: () => boolean = () => true,
): HookCallback {
  const judge = (input: unknown): HookJSONOutput => {
    if (!isOpen()) return hookDeny('The session has ended.');
    if (keepsPlace() !== true) return hookDeny(NO_LONGER_IN_PLACE);
    const call = input as HookCall | null;
    if (call?.hook_event_name !== 'PreToolUse' || typeof call.tool_name !== 'string') {
      return hookDeny('The bridge could not read this tool call, so it was denied.');
    }
    place.cwd = typeof call.cwd === 'string' && isAbsolute(call.cwd) ? call.cwd : undefined;
    const refusal = refusalOf(call.tool_name, call.tool_input);
    if (refusal !== undefined) {
      safeLog(logger, 'warn', refusal.logged, { tool: call.tool_name });
      return hookDeny(refusal.reason);
    }
    const paths = touchedPaths(call.tool_name, call.tool_input, place);
    if (paths === undefined)
      return hookDeny('The bridge could not read the path of this call, so it was denied.');
    const hit = paths.find((path) => isProtected(path));
    return hit === undefined ? {} : hookDeny(`${hit} is protected and cannot be read or changed.`);
  };
  return async (input) => {
    try {
      return judge(input);
    } catch (error) {
      safeLog(logger, 'error', 'claude path gate failed; denying the tool call', { error: errorText(error) });
      return hookDeny('The bridge failed to check this call, so it was denied.');
    }
  };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const abort = (): void => reject(new Error('the turn was interrupted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * The file system of this machine as the path judgement of the core sees it. It is first looked
 * at when it is asked for, and the same one is handed out from then on.
 * @param home What `~` stands for. No path the driver asks about begins with it.
 */
function pathIoOnDisk(home: string | undefined): () => PathIo {
  let io: PathIo | undefined;
  return () => {
    io ??= createPathIo({ home: home ?? '/' });
    return io;
  };
}

/**
 * The core's `canonicalize` over the file system of this machine: the spelling the bridge gives
 * the working directory of a session.
 * @param home What `~` stands for. No path the driver asks about begins with it.
 */
function canonicalizeOnDisk(home: string | undefined): (absolutePath: string) => string {
  const disk = pathIoOnDisk(home);
  return (path) => canonicalize(path, disk());
}

/** What gate 2 knows of the session besides where its shell stands. */
export type GateSession = {
  /** How long commands of the session may run. Default `COMMAND_TIMEOUTS`. */
  timeouts?: CommandTimeouts;
  /**
   * The bridge's canonical spelling of an absolute path; throws when the path cannot be
   * resolved. Default: `canonicalize` of the core over the file system of this machine.
   */
  canonicalize?: (absolutePath: string) => string;
};

/**
 * Gate 2: `canUseTool`. Builds a permission request and waits for the bridge. An approval hands
 * the input back untouched; a changed input would change what runs. Every failure is a denial,
 * and what the driver refuses by itself (`refusalOf`) is denied without asking the bridge.
 *
 * The directory a command runs in is reported in the bridge's canonical spelling, the one the
 * working directory of the session has, so that the two can be compared as text. The CLI names
 * the directory its shell stands in with symbolic links resolved (measured: after `cd` through a
 * link), but as it was when the command before ended. The next command follows a link that has
 * taken the place of that name since (measured: it then runs where the link leads, while the CLI
 * still names the old place), so the directory is resolved here, at the moment of the request.
 * One that cannot be resolved is reported as the CLI spelled it: the policy resolves it again,
 * fails likewise and denies.
 *
 * @param place Where relative paths resolve at the moment of each call; gate 1 keeps it current.
 */
export function createPermissionGate(
  place: PathBase,
  host: DriverHost,
  logger: Logger,
  isOpen: () => boolean = () => true,
  session: GateSession = {},
): CanUseTool {
  const { timeouts = COMMAND_TIMEOUTS, canonicalize: canonical = canonicalizeOnDisk(place.home) } = session;
  const spelled = (directory: string): string => {
    try {
      return canonical(directory);
    } catch (error) {
      safeLog(logger, 'warn', 'claude driver cannot resolve the directory of a command', {
        error: errorText(error),
      });
      return directory;
    }
  };
  return async (toolName, input, options): Promise<PermissionResult> => {
    try {
      if (!isOpen()) return { behavior: 'deny', message: 'The session has ended.' };
      const { signal, toolUseID, blockedPath } = options;
      // Without it an interrupt could not be told from an approval that came too late.
      if (!(signal instanceof AbortSignal)) throw new Error('the permission call carries no abort signal');
      // A request that is void already is not put to the bridge: its signal would never fire there.
      if (signal.aborted) {
        return { behavior: 'deny', message: 'The turn ended before this request was decided.' };
      }
      const refusal = refusalOf(toolName, input);
      if (refusal !== undefined) {
        safeLog(logger, 'warn', refusal.logged, { tool: toolName });
        return { behavior: 'deny', message: refusal.reason };
      }
      const id = typeof toolUseID === 'string' && toolUseID !== '' ? toolUseID : randomUUID();
      const request = describePermission(toolName, input, { ...place, id, blockedPath, timeouts });
      if (request.cwd !== undefined) request.cwd = spelled(request.cwd);
      // An interrupt aborts the signal; the bridge's answer no longer matters then.
      const decision = await Promise.race([host.decide(request, signal), untilAborted(signal)]);
      if (signal.aborted || !isOpen()) {
        return { behavior: 'deny', message: 'The turn ended before this request was decided.' };
      }
      if (decision.allow === true) return { behavior: 'allow', updatedInput: input };
      const message =
        typeof decision.message === 'string' && decision.message !== '' ? decision.message : 'Denied.';
      return { behavior: 'deny', message };
    } catch (error) {
      // Read with care: this handler must not throw, whatever the CLI handed over.
      if (options?.signal?.aborted !== true) {
        safeLog(logger, 'error', 'claude permission gate failed; denying the tool call', {
          tool: toolName,
          error: errorText(error),
        });
      }
      return { behavior: 'deny', message: 'The bridge could not decide this request, so it was denied.' };
    }
  };
}

// ----------------------------------------------------------------------------- the start

/**
 * What the `fatal` event says when the process of a session did not start in the working
 * directory of the session. It names no path: the text reaches the owner.
 */
const STARTED_ELSEWHERE =
  'The working directory of the session is not where the session was opened for: the agent process started somewhere else, and the bridge ended it at once.';

/**
 * Whether a process that says it stands in `reported` stands in `cwd`, the working directory of
 * its session. The two are compared as text, in the bridge's canonical spelling, which `cwd`
 * has already. What is no absolute path, or cannot be resolved, is taken for another place: a
 * process of which nobody knows where it stands is not left running.
 */
function standsIn(reported: unknown, cwd: string, canonical: (absolutePath: string) => string): boolean {
  if (typeof reported !== 'string' || !isAbsolute(reported)) return false;
  try {
    return canonical(reported) === cwd;
  } catch {
    return false;
  }
}

/** What the hook on a prompt answers to keep the process from taking the prompt up. */
function promptBlock(reason: string): HookJSONOutput {
  return { decision: 'block', reason };
}

/**
 * The hook on a prompt (`UserPromptSubmit`): where the process first says where it stands. The
 * process puts every prompt to it and waits for the answer before it does anything with the
 * prompt: the init message of the turn and the model request come after the answer, and a
 * prompt that is blocked reaches no model (measured). With the call the process names the
 * directory its shell stands in, which no command has moved before the first prompt.
 *
 * `holdsPlace` is asked about that directory. It says whether the session goes on, and has
 * ended the session when it says no. Then `keepsPlace` is asked, with every prompt: whether the
 * directories of the session are still the places the session was opened for; it too has ended
 * the session when it says no. The hook has no opinion on the prompt of a session that goes on,
 * and blocks the prompt of one that does not; any exception blocks the prompt.
 */
export function createStartGate(
  holdsPlace: (directory: unknown) => boolean,
  logger: Logger,
  isOpen: () => boolean = () => true,
  keepsPlace: () => boolean = () => true,
): HookCallback {
  return async (input) => {
    try {
      if (!isOpen()) return promptBlock('The session has ended.');
      const directory = (input as { cwd?: unknown } | null)?.cwd;
      if (!holdsPlace(directory)) return promptBlock(STARTED_ELSEWHERE);
      return keepsPlace() === true ? {} : promptBlock(NO_LONGER_IN_PLACE);
    } catch (error) {
      safeLog(logger, 'error', 'claude start gate failed; blocking the prompt', { error: errorText(error) });
      return promptBlock('The bridge failed to check where this session runs, so the prompt was blocked.');
    }
  };
}

/** The directory an SDK message names when it is the init message of a turn. */
function initDirectory(message: SDKMessage): { cwd: unknown } | undefined {
  const raw = message as unknown as Record<string, unknown>;
  return raw.type === 'system' && raw.subtype === 'init' ? { cwd: raw.cwd } : undefined;
}

/**
 * What the `fatal` event says when the process could not be started and no directory stands
 * where the working directory of the session is at that moment. It names no path: the text
 * reaches the owner.
 */
const NO_WORKING_DIRECTORY =
  'The working directory of the session is not there any more, so the Claude process could not be started.';

/**
 * What the `fatal` event says when the process could not be started for any other reason. What
 * the SDK and the system say about it names paths of this machine, and is in the log only.
 */
const NOT_STARTED = 'The Claude process could not be started; the log of the bridge says why.';

/** Whether a directory stands at a path at this moment. A symbolic link counts as what it leads to. */
function isDirectoryNow(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The query of a process that could not even be handed to the system: there is nothing to
 * interrupt or to close, and its messages fail with what was thrown at the start.
 */
function failedQuery(thrown: unknown): ClaudeQuery {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(thrown) }),
    interrupt: async () => {},
    close: () => {},
  };
}

// ----------------------------------------------------------------------------- normalization

/** The service refused the credentials, or the model: the CLI tags that `model_not_found` (measured). */
const CREDENTIAL_ERRORS =
  /authenticat|unauthori[sz]ed|invalid (x-)?api[ -]?key|credential|expired ?token|token (is |has )?expired|security token|access ?denied|forbidden|not authori[sz]ed|model_not_found|issue with the selected model/i;
const THROTTLE_ERRORS =
  /\b(429|529)\b|rate[ _-]?limit|throttl|too many requests|overloaded|service[ _-]?unavailable/i;
const NETWORK_ERRORS =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|connection (error|refused|reset|closed|dropped)|network|socket hang up|fetch failed|timed out|timeout|bad gateway/i;
/**
 * A failure on the service's own side, in the words of the API ("Internal server error", error
 * type `api_error`), of Bedrock and of the CLI ("This is a server-side issue", "Server error
 * mid-response"). The CLI calls an overloaded service and a failing gateway a server-side issue
 * as well (measured), so this wording is asked after the wording of the other classes.
 */
const SERVER_ERRORS =
  /internal[ _-]?server[ _-]?(error|exception)|internal[ _-]?failure|\bapi_error\b|\bserver error\b|server-side (issue|error)|model(stream)?errorexception/i;
/**
 * The CLI's tag for a model request that failed through no fault of its own. An answer of the
 * service with a 5xx status carries the tag together with that status. Without a status the tag
 * marks a request that got no answer: nothing to connect to, no route, a certificate that is not
 * trusted, a connection that broke off (measured: "Unable to connect to API (EADDRNOTAVAIL)"
 * comes with the tag and no status). It is asked last: the wording, where it is known, says more.
 */
const UNANSWERED = /\bserver_error\b/;
/** The status in the CLI's own wording of a failed model request, as in "API Error: 502 Bad gateway". */
const STATUS_IN_TEXT = /\bAPI Error: (\d{3})\b/;

function classOfStatus(status: number): ErrorClass | undefined {
  if (status === 401 || status === 403) return 'credentials';
  if (status === 429 || status === 503 || status === 529) return 'throttled';
  if (status === 408 || status === 502 || status === 504) return 'network';
  if (status >= 500 && status <= 599) return 'server';
  return undefined;
}

/**
 * The error class of a failed turn. The HTTP status of the model API decides when the CLI
 * reported one or wrote one into the text; otherwise the wording does, and where the wording says
 * nothing, the CLI's tag for a request that got no answer.
 *
 * @param message What the CLI said about the failure, followed by its tag for it, if any.
 */
export function classifyError(message: string, status?: number): ErrorClass {
  const written = STATUS_IN_TEXT.exec(message)?.[1];
  const known = status ?? (written === undefined ? undefined : Number(written));
  const byStatus = known === undefined ? undefined : classOfStatus(known);
  if (byStatus !== undefined) return byStatus;
  if (CREDENTIAL_ERRORS.test(message)) return 'credentials';
  if (THROTTLE_ERRORS.test(message)) return 'throttled';
  if (NETWORK_ERRORS.test(message)) return 'network';
  if (SERVER_ERRORS.test(message)) return 'server';
  if (UNANSWERED.test(message)) return 'network';
  return 'unknown';
}

type RawBlock = { type?: unknown; [key: string]: unknown };

function blocksOf(message: unknown): RawBlock[] {
  const content = (message as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? (content as RawBlock[]) : [];
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n');
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** What the session was started with, as far as it changes how messages are read. */
export type NormalizerProfile = PathBase & {
  /** The OS sandbox must be on; an init message that says otherwise ends the session. */
  sandbox: boolean;
  /**
   * The session continues an earlier one: its agent session id is known before the process
   * announces it, and the first cost total has no known baseline.
   */
  resumed: boolean;
};

/** Translates raw SDK messages into bridge events. Holds only what that translation needs. */
export type ClaudeNormalizer = {
  /** Translate one SDK message. A returned `fatal` event means the session must be closed. */
  accept(message: SDKMessage): AgentEvent[];
  /** While true, the error result of a turn means the bridge's own interrupt, not a failure. */
  setInterrupting(interrupting: boolean): void;
  /** The events that end the stream: open steps are closed, then `fatal`. */
  fail(message: string): AgentEvent[];
  readonly agentSessionId: string | undefined;
  readonly inTurn: boolean;
  /** How many messages of each kind were ignored, for spotting new kinds after an upgrade. */
  readonly ignored: ReadonlyMap<string, number>;
};

/** Create the normalizer of one session. */
export function createNormalizer(profile: NormalizerProfile): ClaudeNormalizer {
  let agentSessionId: string | undefined;
  let model: string | undefined;
  let inTurn = false;
  let interrupting = false;
  /** The process ended its start with an error of its own, such as a conversation it cannot find. */
  let refused = false;
  // total_cost_usd is a running total of the process and, after a resume, of the whole transcript.
  let costSoFar: number | undefined = profile.resumed ? undefined : 0;
  /** The newest assistant message of the turn that carried an error tag instead of an answer. */
  let apiError: { text: string; tag: string } | undefined;
  const openSteps = new Map<string, string>();
  const ignored = new Map<string, number>();

  const ignore = (kind: string): AgentEvent[] => {
    ignored.set(kind, (ignored.get(kind) ?? 0) + 1);
    return [];
  };
  const startTurn = (): AgentEvent[] => {
    if (inTurn) return [];
    inTurn = true;
    apiError = undefined;
    return [{ type: 'turn_start' }];
  };
  const closeSteps = (): AgentEvent[] => {
    const events = [...openSteps].map(
      ([id, label]): AgentEvent => ({ type: 'step', id, phase: 'end', label, ok: false }),
    );
    openSteps.clear();
    return events;
  };

  const violationOf = (init: Record<string, unknown>): string | undefined => {
    const tools = Array.isArray(init.tools) ? init.tools.map(String) : [];
    if (!sameSet(tools, CLAUDE_TOOLS)) return `unexpected tool set: ${tools.join(', ')}`;
    if (!Array.isArray(init.mcp_servers) || init.mcp_servers.length > 0) return 'an MCP server is attached';
    if (init.permissionMode !== 'default') return `permission mode is ${String(init.permissionMode)}`;
    if (profile.sandbox && init.sandbox_enabled !== true) return 'the sandbox is not enabled';
    return undefined;
  };

  const onInit = (init: Record<string, unknown>): AgentEvent[] => {
    const violation = violationOf(init);
    if (violation !== undefined) {
      const message = `Claude started outside the isolation profile: ${violation}.`;
      return [...closeSteps(), { type: 'fatal', message, resumable: false }];
    }
    const events: AgentEvent[] = [];
    const reportedId = text(init.session_id);
    const reportedModel = text(init.model);
    if (reportedId !== '' && (reportedId !== agentSessionId || reportedModel !== model)) {
      agentSessionId = reportedId;
      model = reportedModel;
      events.push({ type: 'session', agentSessionId: reportedId, model: reportedModel });
    }
    return [...events, ...startTurn()];
  };

  const onAssistant = (message: Record<string, unknown>): AgentEvent[] => {
    if (message.parent_tool_use_id != null) return ignore('assistant:subagent');
    const events = startTurn();
    const blocks = blocksOf(message.message);
    if (typeof message.error === 'string') {
      // A synthetic message that carries a model API failure: its text is the error, not an answer.
      apiError = {
        text: blocks
          .map((block) => text(block.text))
          .join(' ')
          .trim(),
        tag: message.error,
      };
      return events;
    }
    // A message cut off by an interrupt holds no complete block.
    if (message.aborted === true) return events;
    for (const block of blocks) {
      if (block.type === 'text' && text(block.text).trim() !== '') {
        events.push({ type: 'text', text: text(block.text) });
      } else if (block.type === 'tool_use' && typeof block.id === 'string') {
        const label = toolLabel(text(block.name), block.input, profile);
        openSteps.set(block.id, label);
        events.push({ type: 'step', id: block.id, phase: 'start', label });
      }
    }
    return events;
  };

  const onUser = (message: Record<string, unknown>): AgentEvent[] => {
    if (message.parent_tool_use_id != null) return ignore('user:subagent');
    const events: AgentEvent[] = [];
    for (const block of blocksOf(message.message)) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const label = openSteps.get(block.tool_use_id);
      if (label === undefined) continue;
      openSteps.delete(block.tool_use_id);
      events.push({ type: 'step', id: block.tool_use_id, phase: 'end', label, ok: block.is_error !== true });
    }
    return events;
  };

  const usageOf = (result: Record<string, unknown>): AgentEvent => {
    const usage = (typeof result.usage === 'object' && result.usage !== null ? result.usage : {}) as Record<
      string,
      unknown
    >;
    // The usage of a result covers every model request of its turn (measured). The API reports
    // input in three parts: fresh, written to a cache and read from a cache. All of it is input
    // the model processed; only what was read from a cache is cached input, so that part is never
    // more than the whole.
    const cachedInputTokens = count(usage.cache_read_input_tokens);
    const inputTokens =
      count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cachedInputTokens;
    const event: AgentEvent = {
      type: 'usage',
      inputTokens,
      outputTokens: count(usage.output_tokens),
      cachedInputTokens,
    };
    if (typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd)) {
      // Report what this turn added. Without a baseline (first turn after a resume) report nothing.
      if (costSoFar !== undefined) event.costUsd = Math.max(0, result.total_cost_usd - costSoFar);
      costSoFar = result.total_cost_usd;
    }
    return event;
  };

  const endOf = (result: Record<string, unknown>): AgentEvent => {
    // A model API failure ends with subtype "success" and is_error true (measured).
    if (result.subtype === 'success' && result.is_error !== true)
      return { type: 'turn_end', outcome: 'completed' };
    if (interrupting) {
      const error = { class: 'interrupted' as const, message: 'The turn was stopped.' };
      return { type: 'turn_end', outcome: 'interrupted', error };
    }
    if (result.subtype === 'error_max_turns' || result.subtype === 'error_max_budget_usd') {
      const limit = result.subtype === 'error_max_turns' ? 'turn' : 'budget';
      const error = { class: 'limit' as const, message: `The agent reached its ${limit} limit.` };
      return { type: 'turn_end', outcome: 'limit', error };
    }
    const status = typeof result.api_error_status === 'number' ? result.api_error_status : undefined;
    const reported = [
      ...(Array.isArray(result.errors) ? result.errors.map(String) : []),
      text(result.result),
    ];
    const said = reported.filter((part) => part !== '').join(' | ');
    const fallback = apiError?.text || `The turn ended with ${String(result.subtype)}.`;
    const message = said === '' ? fallback : said;
    const error = { class: classifyError(`${message} ${apiError?.tag ?? ''}`, status), message };
    return { type: 'turn_end', outcome: 'failed', error };
  };

  const onResult = (result: Record<string, unknown>): AgentEvent[] => {
    // Without a turn there is nothing to end: the CLI reports a start-up failure this way and exits.
    if (!inTurn) {
      if (agentSessionId === undefined && result.is_error === true) refused = true;
      return ignore('result:outside-turn');
    }
    const end = endOf(result);
    // A text that came with an error tag explains a failed turn. Should the turn complete after
    // all, it is passed on as text rather than lost.
    const completed = end.type === 'turn_end' && end.outcome === 'completed';
    const held: AgentEvent[] = completed && apiError?.text ? [{ type: 'text', text: apiError.text }] : [];
    inTurn = false;
    return [...held, ...closeSteps(), usageOf(result), end];
  };

  return {
    accept(message) {
      const raw = message as unknown as Record<string, unknown>;
      if (raw.type === 'system') {
        return raw.subtype === 'init' ? onInit(raw) : ignore(`system:${String(raw.subtype)}`);
      }
      if (raw.type === 'assistant') return onAssistant(raw);
      if (raw.type === 'user') return onUser(raw);
      if (raw.type === 'result') return onResult(raw);
      return ignore(String(raw.type));
    },
    setInterrupting(value) {
      interrupting = value;
    },
    fail(message) {
      inTurn = false;
      // The agent session id is known when the process announced it, or was asked to continue it
      // and did not say that it cannot. A process that dies before its first turn leaves the
      // conversation it was asked to continue as it was (measured).
      const resumable = agentSessionId !== undefined || (profile.resumed && !refused);
      return [...closeSteps(), { type: 'fatal', message, resumable }];
    },
    get agentSessionId() {
      return agentSessionId;
    },
    get inTurn() {
      return inTurn;
    },
    ignored,
  };
}

/**
 * Follows the bridge's own messages through the process, by uuid: when the process has taken a
 * message, when the turn that consumed it ended, and what a running interrupt still waits for.
 */
type MessageLedger = {
  /** A message is on its way to the process. Resolves once the process reports that it has it. */
  track(uuid: string): Promise<void>;
  /** Read what one raw SDK message says about tracked messages. `turnEnded`: it ended a turn. */
  note(message: SDKMessage, turnEnded: boolean): void;
  /** These messages will never start a turn: dropped before delivery, or cancelled by the process. */
  cancelled(uuids: readonly string[]): void;
  /** Begin an interrupt. Resolves when the running turn and every message tracked so far ended. */
  stop(turnRunning: boolean): Promise<void>;
  /** True while an interrupt waits; the error result of a turn then means "interrupted". */
  readonly stopping: boolean;
  /**
   * True while a tracked message is accounted for by no ended turn and no cancellation: the
   * process holds it, or is about to, and starts a turn for it by itself.
   */
  readonly pending: boolean;
  /** The session is over: pending sends fail with `reason`, a pending interrupt resolves. */
  abandon(reason: Error): void;
};

function createMessageLedger(): MessageLedger {
  const receipts = new Map<string, { resolve(): void; reject(error: Error): void }>();
  /** Tracked messages that no ended turn consumed and that were not cancelled. */
  const unsettled = new Set<string>();
  let stop: { ids: Set<string>; turn: boolean; waiters: (() => void)[] } | undefined;

  const received = (uuid: string): void => {
    receipts.get(uuid)?.resolve();
    receipts.delete(uuid);
  };
  const settle = (uuid: string): void => {
    received(uuid);
    unsettled.delete(uuid);
  };
  const release = (): void => {
    const waiters = stop?.waiters ?? [];
    stop = undefined;
    for (const resolveStop of waiters) resolveStop();
  };
  const check = (): void => {
    if (stop === undefined) return;
    for (const id of stop.ids) if (!unsettled.has(id)) stop.ids.delete(id);
    if (!stop.turn && stop.ids.size === 0) release();
  };
  return {
    track(uuid) {
      unsettled.add(uuid);
      return new Promise((resolve, reject) => receipts.set(uuid, { resolve, reject }));
    },
    note(message, turnEnded) {
      const raw = message as unknown as Record<string, unknown>;
      if (raw.type === 'command_lifecycle' && typeof raw.command_uuid === 'string') {
        // States seen: queued, started, completed, cancelled. Each proves the process has the message.
        if (raw.state === 'completed' || raw.state === 'cancelled') settle(raw.command_uuid);
        else received(raw.command_uuid);
      } else if (raw.type === 'result') {
        if (Array.isArray(raw.user_message_uuids)) {
          // The messages the turn consumed: the one that started it and those that joined it.
          for (const id of raw.user_message_uuids.map(String)) settle(id);
        } else if (!turnEnded) {
          // A result that names no message and ends no turn ends a start-up failure, after which
          // nothing sent before it starts a turn any more.
          unsettled.clear();
        }
        // The other result that names no message ends a turn the process started on its own and
        // no message joined (measured). Whatever a result leaves unsettled is queued behind its
        // turn, or still on its way, and starts the next turn within milliseconds (measured).
      }
      if (turnEnded && stop !== undefined) stop.turn = false;
      check();
    },
    cancelled(uuids) {
      for (const id of uuids) settle(id);
      check();
    },
    stop(turnRunning) {
      const current = stop ?? { ids: new Set<string>(), turn: false, waiters: [] };
      stop = current;
      for (const id of unsettled) current.ids.add(id);
      current.turn ||= turnRunning;
      return new Promise((resolve) => current.waiters.push(resolve));
    },
    get stopping() {
      return stop !== undefined;
    },
    get pending() {
      return unsettled.size > 0;
    },
    abandon(reason) {
      for (const receipt of receipts.values()) receipt.reject(reason);
      receipts.clear();
      unsettled.clear();
      release();
    },
  };
}

// ----------------------------------------------------------------------------- small queues

type EventQueue<T> = { push(item: T): void; end(): void; readonly iterable: AsyncIterable<T> };

function createEventQueue<T>(): EventQueue<T> {
  const items: T[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const next = async (): Promise<IteratorResult<T>> => {
    for (;;) {
      const item = items.shift();
      if (item !== undefined) return { value: item, done: false };
      if (ended) return { value: undefined, done: true };
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return {
    push(item) {
      if (ended) return;
      items.push(item);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({ next, return: async () => ({ value: undefined, done: true }) }),
    },
  };
}

/** The streaming input of one session: what `send` pushes and the SDK pulls. */
type Inbox = {
  readonly stream: AsyncIterable<SDKUserMessage>;
  push(message: SDKUserMessage): void;
  /** Take back the messages the SDK has not pulled yet. */
  dropWaiting(): SDKUserMessage[];
  /** Resolves when no message is half-way into the SDK: what it pulled, it has written. */
  flushed(): Promise<void>;
  /** End the input; messages still waiting are discarded. */
  end(): void;
};

function createInbox(): Inbox {
  const waiting: SDKUserMessage[] = [];
  let inFlight = false;
  let ended = false;
  let wake: (() => void) | undefined;
  let idle: (() => void)[] = [];

  const landed = (): void => {
    inFlight = false;
    for (const resolveIdle of idle) resolveIdle();
    idle = [];
  };
  async function* stream(): AsyncGenerator<SDKUserMessage> {
    try {
      for (;;) {
        const next = waiting.shift();
        if (next === undefined) {
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        inFlight = true;
        yield next;
        // The SDK asked for the next message, so it has written this one to the process.
        landed();
      }
    } finally {
      ended = true;
      landed();
    }
  }
  return {
    stream: stream(),
    push(message) {
      if (ended) return;
      waiting.push(message);
      wake?.();
    },
    dropWaiting: () => waiting.splice(0),
    flushed() {
      return inFlight ? new Promise<void>((resolve) => idle.push(resolve)) : Promise.resolve();
    },
    end() {
      ended = true;
      waiting.length = 0;
      landed();
      wake?.();
    },
  };
}

// ----------------------------------------------------------------------------- process groups

const PS_ENV = { PATH: '/usr/bin:/bin', LANG: 'C' } as const;
/** How often the process table is read while a tool call runs. */
const WATCH_BUSY_MS = 1_000;
/** The longest pause between readings while only left-over processes of earlier calls remain. */
const WATCH_IDLE_MS = 8_000;
/** How long `ps` gets before it is killed. */
const PS_TIMEOUT_MS = 5_000;
/**
 * How long one reading of the process table may take before the tracker goes on without it. A
 * little longer than `ps` gets, so that this only decides when `ps` cannot even be killed.
 */
const TABLE_READ_LIMIT_MS = PS_TIMEOUT_MS + 1_000;

/** One living process: its id, its parent and its process group. */
export type ProcessRow = { pid: number; ppid: number; pgid: number };

/** Rows of `ps` output. A process that has exited and only waits to be reaped is left out. */
function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (match === null || match[4]?.startsWith('Z')) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) });
  }
  return rows;
}

/**
 * The rows of an answer of `ps`, when the answer is a whole table.
 *
 * A table that does not show the very process that asked for it was cut off, or is no table at
 * all (an empty answer, the usage text of another `ps`); `ps` can end with status 0 all the
 * same. Believing it would make the tracker forget groups that still run, and nothing would
 * remove their commands later.
 *
 * @throws for an answer without a row of `ownPid`.
 */
export function wholeProcessTable(output: string, ownPid: number = process.pid): ProcessRow[] {
  const rows = parseProcessTable(output);
  if (!rows.some((row) => row.pid === ownPid)) {
    throw new Error('the process table does not show the process that asked for it');
  }
  return rows;
}

function readProcessTable(): Promise<ProcessRow[]> {
  return new Promise((resolveTable, reject) => {
    const args = ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat='];
    // The environment is fixed: nothing of the bridge's own environment reaches `ps`.
    const options = { env: PS_ENV, timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
    execFile('ps', args, options, (error, stdout) => {
      if (error !== null) {
        reject(error);
        return;
      }
      try {
        resolveTable(wholeProcessTable(stdout));
      } catch (problem) {
        reject(problem);
      }
    });
  });
}

/** `promise`, or a rejection after `ms`: for a wait whose end must not depend on somebody else. */
function orTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

/** Process ids below `root`, found by following parent links. */
function familyOf(root: number, table: readonly ProcessRow[]): Set<number> {
  const family = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of table) {
      if (!family.has(row.ppid) || family.has(row.pid)) continue;
      family.add(row.pid);
      grew = true;
    }
  }
  return family;
}

/**
 * Follows the process groups of one Claude process and of everything it starts. Tool commands run
 * in groups of their own and outlive the Claude process when it is killed (measured), so the
 * bridge needs their ids to clean up.
 *
 * A group is found through the parent links of its processes, at a reading of the process table.
 * What a command leaves behind when it ends before a reading saw it is therefore not found
 * (measured on macOS with `(sleep 300 &)`: the process is then a child of the init process, in a
 * group no reading ever saw, and survives the close of the session). Neither is a process that
 * a command has detached into a group of its own, even while the command runs on: the parent of
 * such a process ended at once, so no parent link leads to it (measured on macOS, where it also
 * survives the timeout of its command).
 */
export type ProcessTracker = {
  /** The Claude process started. Spawned detached, it leads a group of its own. */
  setRoot(pid: number): void;
  /** A tool call is running (or no longer). Its command starts some time after the call is seen. */
  setBusy(busy: boolean): void;
  /**
   * The groups that had a living member at the newest reading of the process table, and when
   * that reading began, in epoch milliseconds. The time is taken before the table is asked for,
   * never after: whoever kills these groups later spares every process that started after it,
   * and a group whose number the system gave to somebody else has only such processes. The group
   * of the Claude process is listed from the moment that process was started. No groups after
   * `killAll`.
   */
  groups(): { groups: number[]; readAt: number };
  /**
   * Kill every tracked group and report the groups that still have members afterwards. The
   * groups stay listed while this is under way. It ends within a bounded time, also when a group
   * does not go away or the table cannot be read, and ends the tracking: what could not be
   * removed is the caller's to report, and is no longer listed.
   */
  killAll(): Promise<number[]>;
};

/** What a tracker reaches the system through. Tests replace it: they have no processes to show. */
export type ProcessTrackerOptions = {
  /** Reads the process table. */
  readTable?: () => Promise<ProcessRow[]>;
  /** The time in epoch milliseconds. */
  now?: () => number;
  /** How long one reading may take before the tracker goes on without it. */
  readLimitMs?: number;
};

/** Create the tracker of one session. */
export function createProcessTracker(logger: Logger, options: ProcessTrackerOptions = {}): ProcessTracker {
  const readTable = options.readTable ?? readProcessTable;
  const now = options.now ?? Date.now;
  const readLimitMs = options.readLimitMs ?? TABLE_READ_LIMIT_MS;
  let root: number | undefined;
  const tracked = new Set<number>();
  /** When the reading began that `tracked` comes from. Before the first one: when nothing ran yet. */
  let readAt = now();
  let reading: Promise<void> | undefined;
  let rereading: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  let idleDelay = WATCH_BUSY_MS;
  let stopped = false;
  let warned = false;

  const update = (table: readonly ProcessRow[], at: number): void => {
    // The group of the bridge itself is never tracked: signalling it would kill the bridge.
    const own = table.find((row) => row.pid === process.pid)?.pgid;
    const family = root === undefined ? new Set<number>() : familyOf(root, table);
    for (const row of table) {
      if (family.has(row.pid) && row.pgid !== own && row.pgid > 1) tracked.add(row.pgid);
    }
    // Process ids are reused: a group without a living member must never be signalled later.
    const alive = new Set(table.map((row) => row.pgid));
    for (const pgid of tracked) if (!alive.has(pgid)) tracked.delete(pgid);
    readAt = at;
  };
  const read = (): Promise<void> => {
    // Before the table is asked for: what it shows was there at some moment after this one.
    const at = now();
    return orTimeout(readTable(), readLimitMs, 'reading the process table').then(
      (table) => update(table, at),
      (error: unknown) => {
        if (!warned)
          safeLog(logger, 'warn', 'claude driver cannot read the process table', { error: errorText(error) });
        warned = true;
      },
    );
  };
  /** Resolves once the table has been read at some time after this call. */
  const sample = (): Promise<void> => {
    if (reading === undefined) {
      reading = read().finally(() => {
        reading = undefined;
      });
      return reading;
    }
    // The reading under way began before this call and may miss what the caller wants seen (a
    // command that started between the start and the end of a short step): read once more.
    rereading ??= reading.then(() => {
      rereading = undefined;
      return sample();
    });
    return rereading;
  };
  const schedule = (): void => {
    clearTimeout(timer);
    timer = undefined;
    // Keep looking while a call runs, and afterwards until its left-over groups are gone.
    const leftovers = [...tracked].some((pgid) => pgid !== root);
    if (stopped || (!busy && !leftovers)) return;
    timer = setTimeout(() => void sample().then(schedule), busy ? WATCH_BUSY_MS : idleDelay);
    timer.unref();
    // Left-overs usually die at once; the ones that stay are looked at less and less often.
    if (!busy) idleDelay = Math.min(idleDelay * 2, WATCH_IDLE_MS);
  };
  return {
    setRoot(pid) {
      root = pid;
      // Known without a reading: the process was started a moment ago and leads this group.
      // Groups that are listed already keep the time of their reading, which is the earlier one.
      if (tracked.size === 0) readAt = now();
      tracked.add(pid);
    },
    setBusy(value) {
      busy = value;
      idleDelay = WATCH_BUSY_MS;
      void sample().then(schedule);
    },
    groups: () => ({ groups: [...tracked], readAt }),
    async killAll() {
      stopped = true;
      clearTimeout(timer);
      // Read, signal, and look again: a command can fork between the reading and the signal.
      for (let round = 0; round < 3; round += 1) {
        await sample();
        if (tracked.size === 0) break;
        for (const pgid of tracked) killGroup(pgid);
      }
      await sample();
      const left = [...tracked];
      tracked.clear();
      return left;
    },
  };
}

// ----------------------------------------------------------------------------- the session

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

/**
 * Replace the values of secret-looking variables of the agent environment in text that leaves the
 * driver: the log and error messages, which quote what the CLI printed.
 */
export function scrubSecrets(text: string, env: Readonly<Record<string, string>>): string {
  let scrubbed = text;
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) && value.length >= 6) scrubbed = scrubbed.replaceAll(value, `[${name}]`);
  }
  return scrubbed;
}

/** `promise`, or nothing after `ms`: for waits that must not hold up a close. */
function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolveLimit) => {
    timer = setTimeout(resolveLimit, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** UUID (version 5 layout) for one message of one session object. An identifier, not a secret. */
function messageUuid(nonce: string, id: string): UUID {
  const bytes = createHash('sha1').update(`${nonce}:${id}`).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * `interrupt({ cancelQueued: true })` is accepted by the SDK runtime and honoured by the CLI
 * (capability `interrupt_cancel_queued_v1`), but the typings of SDK 0.3.336 declare no parameter.
 * Without it a follow-up that was queued during the turn starts a turn of its own after the stop.
 */
type CancellingInterrupt = (
  this: ClaudeQuery,
  options: { cancelQueued: true },
) => Promise<{ still_queued?: string[]; cancelled?: string[] } | undefined>;

/**
 * How long `close` waits for the process to exit by itself, and then for the SDK to wind up,
 * unless the driver was created with another value.
 */
const EXIT_GRACE_MS = 5_000;

/** How long `interrupt` waits for the turn to end, unless the driver was created with another value. */
const INTERRUPT_GRACE_MS = 10_000;

/**
 * The two gates of a session, as the SDK takes them, and the hook on its prompts, which is
 * where the driver first hears where the process stands (`createStartGate`).
 */
export type ClaudeGates = { hook: HookCallback; canUseTool: CanUseTool; prompt: HookCallback };

/**
 * The SDK options of a bridge session: the isolation profile. Exported so that tests can assert
 * the profile itself, not only its effects.
 */
export function buildClaudeOptions(
  deps: Pick<ClaudeDriverDeps, 'claudeConfigDir' | 'sandbox' | 'commandTimeoutMs'>,
  spec: SessionSpec,
  gates: ClaudeGates,
  spawnProcess: (options: SpawnOptions) => SpawnedProcess,
  platform: NodeJS.Platform = process.platform,
): Options {
  const effort = effortOf(spec);
  const timeouts = commandTimeoutsOf(deps.commandTimeoutMs);
  const sandboxed = deps.sandbox !== false;
  const env = buildEnv(spec, deps.claudeConfigDir, timeouts, scrubsCommands(platform, sandboxed));
  return {
    cwd: spec.fence.cwd,
    // Never anything else: "project" runs project hooks without trust, "local" skips approvals.
    settingSources: [],
    permissionMode: 'default',
    model: spec.model,
    ...(effort === undefined ? {} : { effort }),
    ...(spec.resume === undefined ? {} : { resume: spec.resume }),
    // `tools`, never `allowedTools`: an allowed tool is not shown to canUseTool.
    tools: [...CLAUDE_TOOLS],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: spec.instructions },
    // Chat text is delivered as written. Without this the CLI expands "@path" mentions by reading
    // the file with no permission check at all (measured: files outside the working directory
    // too) and runs prompts that start with "/" as its own commands ("/clear" drops the session).
    verbatimPrompts: true,
    env,
    settings: { permissions: { deny: buildDenyRules(spec.fence) }, skipWebFetchPreflight: true },
    ...(sandboxed ? { sandbox: buildSandbox(spec.fence, platform, env) } : {}),
    // Neither hook ever throws. "block" is the second layer: should one ever fail, or answer
    // something invalid, the CLI refuses the call instead of running it, and drops the prompt
    // instead of taking it up (measured).
    hooks: {
      PreToolUse: [{ hooks: [gates.hook], onFailure: 'block' }],
      UserPromptSubmit: [{ hooks: [gates.prompt], onFailure: 'block' }],
    },
    canUseTool: gates.canUseTool,
    spawnClaudeCodeProcess: spawnProcess,
  };
}

function openSession(
  deps: ClaudeDriverDeps,
  spec: SessionSpec,
  host: DriverHost,
  runtime: Partial<ClaudeRuntime>,
  leftovers: SandboxLeftovers,
): AgentSession {
  const { logger } = deps;
  /** Where the shell of the process stands. Gate 1 moves it; both gates resolve paths from it. */
  const place: PathBase = { cwd: spec.fence.cwd, home: spec.env.HOME };
  const events = createEventQueue<AgentEvent>();
  const inbox = createInbox();
  const normalizer = createNormalizer({
    cwd: spec.fence.cwd,
    home: spec.env.HOME,
    sandbox: deps.sandbox !== false,
    resumed: spec.resume !== undefined,
  });
  const tracker = createProcessTracker(logger, { readTable: runtime.readProcessTable, now: runtime.now });
  const nonce = randomUUID();
  /** How long the process gets to exit by itself when the session ends, and the SDK to wind up. */
  const exitGrace = deps.exitGraceMs ?? EXIT_GRACE_MS;

  /** Bridge message ids already sent: the CLI silently drops a message whose uuid it has seen. */
  const sentIds = new Set<string>();
  const ledger = createMessageLedger();
  /** One controller for every permission request the bridge has not answered yet. */
  const openRequests = new Set<AbortController>();
  let openSteps = 0;
  let dead = false;
  let closing: Promise<void> | undefined;
  /** The interrupt under way. Messages sent meanwhile wait for it. */
  let interrupting: Promise<void> | undefined;
  /** How many sent messages wait for the interrupt under way. Each starts a turn once it is over. */
  let heldBack = 0;
  let announceOver: () => void = () => {};
  /** Resolves when the session starts to close, for waits that must not outlive it. */
  const over = new Promise<void>((resolveOver) => {
    announceOver = resolveOver;
  });
  let exited: Promise<void> = Promise.resolve();
  let stderrTail = '';
  /** The agent process, once it was started. */
  let agent: ChildProcess | undefined;
  /**
   * What kept the process from starting, when it could not be started: what the start threw, or
   * what the system said of a process that never got a process id.
   */
  let unstarted: { reason: unknown } | undefined;
  /** The first turn of the process has begun, in the working directory of the session. */
  let started = false;

  const isOpen = (): boolean => !dead && closing === undefined;

  const spawnProcess = (options: SpawnOptions): SpawnedProcess => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
    let child: ChildProcessWithoutNullStreams;
    try {
      // Detached: the process leads its own group, so the whole group can be signalled.
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: options.signal,
        detached: true,
      });
    } catch (error) {
      // The system refused the start at once (measured: a file in the place of the working
      // directory, a binary that is no program).
      unstarted ??= { reason: error };
      throw error;
    }
    // Nobody else reads stderr; an unread pipe would block the process once it fills.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2_000);
    });
    exited = new Promise((resolveExit) => {
      child.once('exit', () => resolveExit());
      child.once('error', (error) => {
        // An error of a process that has no process id says that it never started (measured:
        // a working directory that is gone, a binary that is not there or may not be run).
        if (child.pid === undefined) unstarted ??= { reason: error };
        resolveExit();
      });
    });
    agent = child;
    if (child.pid !== undefined) tracker.setRoot(child.pid);
    deps.onSpawn?.({ pid: child.pid, command: options.command, args: [...options.args], env });
    return child;
  };

  /** The requests that are open now are void: what the bridge answers to them no longer counts. */
  const voidRequests = (): void => {
    for (const request of [...openRequests]) request.abort();
  };
  const disk = pathIoOnDisk(spec.env.HOME);
  /** The bridge's spelling of a path: the one the working directory of the session is handed over in. */
  const canonical = deps.canonicalize ?? ((path: string): string => canonicalize(path, disk()));
  /** Whether the directories of a fence are still the places they were when the session was opened. */
  const stillInPlace = deps.inPlace ?? ((fence: Fence): boolean => inPlace(fence, disk()));
  const askBridge = createPermissionGate(place, host, logger, isOpen, {
    timeouts: commandTimeoutsOf(deps.commandTimeoutMs),
    canonicalize: canonical,
  });
  const gates: ClaudeGates = {
    hook: createPathGate(
      place,
      (path) => deps.isProtected(path, spec.fence),
      logger,
      isOpen,
      () => keepsPlace('a tool call'),
    ),
    prompt: createStartGate(
      (directory) => holdsPlace('prompt', directory),
      logger,
      isOpen,
      () => keepsPlace('a prompt'),
    ),
    // The signal the SDK hands over fires when the process drops a request and when the SDK winds
    // up. The bridge is given one that also fires when the driver itself voids the request.
    canUseTool: async (toolName, input, options) => {
      if (!(options?.signal instanceof AbortSignal)) return askBridge(toolName, input, options);
      const request = new AbortController();
      openRequests.add(request);
      try {
        const signal = AbortSignal.any([options.signal, request.signal]);
        return await askBridge(toolName, input, { ...options, signal });
      } finally {
        openRequests.delete(request);
      }
    },
  };
  // A spec that cannot be run is refused here, before anything is started.
  const options = buildClaudeOptions(deps, spec, gates, spawnProcess, runtime.platform ?? process.platform);
  // Noted before the process is started: on Linux its sandbox makes entries of its own in the
  // working directory from its first moment (measured), and only what is missing now can be
  // taken for one of them when the process has ended.
  const processEnded = leftovers.enter(spec.fence.cwd);
  let stream: ClaudeQuery;
  try {
    stream = (runtime.startQuery ?? query)({ prompt: inbox.stream, options });
  } catch (error) {
    // The session ends as it does when the start fails a moment later: with a `fatal` event.
    unstarted ??= { reason: error };
    stream = failedQuery(error);
  }

  const publish = (produced: readonly AgentEvent[]): void => {
    for (const event of produced) {
      // Error text quotes the CLI; the answer of the model is passed on as it is.
      if (event.type === 'fatal') event.message = scrubSecrets(event.message, spec.env);
      if (event.type === 'turn_end' && event.error !== undefined) {
        event.error.message = scrubSecrets(event.error.message, spec.env);
      }
      events.push(event);
      if (event.type === 'step') {
        openSteps += event.phase === 'start' ? 1 : -1;
        tracker.setBusy(openSteps > 0);
      } else if (event.type === 'fatal') {
        dead = true;
      }
    }
  };

  /**
   * End the session. Every wait in here has a limit of its own (for the process to exit, for each
   * reading of the process table, for the SDK to wind up), so the end comes within a bounded time
   * whatever the process and the system do.
   * @param exitGraceMs How long the process gets to exit by itself before its groups are killed.
   */
  const shutdown = (exitGraceMs: number): Promise<void> => {
    closing ??= (async () => {
      announceOver();
      inbox.end();
      ledger.abandon(new Error('the Claude session is closed'));
      voidRequests();
      try {
        stream.close();
      } catch (error) {
        safeLog(logger, 'warn', 'closing the Claude query failed', { error: errorText(error) });
      }
      if (exitGraceMs > 0) await within(exited, exitGraceMs);
      const survivors = await tracker.killAll();
      if (survivors.length > 0) {
        safeLog(logger, 'error', 'claude processes survived close', { groups: survivors });
      }
      await within(pumped, exitGrace);
      if (normalizer.ignored.size > 0) {
        safeLog(logger, 'info', 'claude session ignored messages', {
          kinds: Object.fromEntries(normalizer.ignored),
        });
      }
      // The process and what it started are gone: what its sandbox left in the working directory
      // goes now (on Linux), unless the directory is no longer the place the session was opened for.
      processEnded(() => stillInPlace(spec.fence));
      events.end();
    })();
    return closing;
  };
  const close = (): Promise<void> => shutdown(exitGrace);

  const fail = (message: string, exitGraceMs = exitGrace): void => {
    if (!isOpen()) return;
    safeLog(logger, 'error', 'claude session failed', {
      message: scrubSecrets(message, spec.env),
      stderr: scrubSecrets(stderrTail, spec.env),
    });
    publish(normalizer.fail(message));
    void shutdown(exitGraceMs);
  };

  /**
   * Kill the agent process, and what shares its group, without waiting for anything. A process
   * that has exited is left alone: its number can be somebody else's by now.
   */
  const killAgent = (): void => {
    if (agent?.pid === undefined || agent.exitCode !== null || agent.signalCode !== null) return;
    killGroup(agent.pid);
  };

  /**
   * End the session because it is not, or no longer, in the directories it was opened for. The
   * process is killed first, here and now: it is not left to take up the prompt it holds or to
   * run the call it asked about. The event is resumable when the agent session id is known, as
   * for every session that fails.
   * @param message What the `fatal` event says; it names no path.
   * @param logged What the log says, with `fields`, for whoever runs the bridge.
   */
  const leave = (message: string, logged: string, fields: Record<string, unknown>): void => {
    if (!isOpen()) return;
    killAgent();
    safeLog(logger, 'warn', logged, fields);
    fail(message, 0);
  };

  /**
   * End the session because its process did not start in its working directory. The process
   * holds the first message, and once it has said in its init message where it stands it asks
   * the model some tens of milliseconds later (measured). The agent session id is not known to
   * the session at this point unless it was opened with one, so the event is resumable exactly
   * then.
   */
  const refuseStart = (reported: unknown): void => {
    leave(STARTED_ELSEWHERE, 'claude process did not start in the working directory of its session', {
      reported: typeof reported === 'string' ? reported : `(${typeof reported})`,
    });
  };

  /**
   * Whether the session goes on in the directories it was opened for, asked with every prompt
   * and every tool call of the process (`inPlace` of core/paths.ts, see the top of this file).
   * The session is ended here when they are no longer the places they were, and when that
   * cannot be told: a session of which nobody knows where it works does nothing more.
   * @param noticed What the process asked about when it was found out, for the log.
   */
  const keepsPlace = (noticed: 'a prompt' | 'a tool call'): boolean => {
    if (!isOpen()) return false;
    let kept = false;
    try {
      kept = stillInPlace(spec.fence) === true;
    } catch (error) {
      safeLog(logger, 'error', 'claude driver cannot tell whether its session is in place', {
        error: errorText(error),
      });
    }
    if (!kept) {
      leave(NO_LONGER_IN_PLACE, 'a directory of a claude session is no longer the place it was opened for', {
        noticed,
      });
    }
    return kept;
  };

  /**
   * End the session because its process could not be started. The owner reads one of two fixed
   * sentences. What the system and the SDK said goes to the log, with the secrets of the agent
   * environment struck out, and nowhere else: it names paths of this machine.
   * @param said What the messages of the process failed with: the words of the SDK.
   */
  const failToStart = (said: unknown): void => {
    if (!isOpen()) return;
    const reason = unstarted?.reason;
    safeLog(logger, 'error', 'claude process could not be started', {
      reason: scrubSecrets(errorText(reason), spec.env),
      ...(said === reason ? {} : { said: scrubSecrets(errorText(said), spec.env) }),
    });
    fail(isDirectoryNow(spec.fence.cwd) ? NOT_STARTED : NO_WORKING_DIRECTORY);
  };

  /**
   * Whether the session goes on after the process has said where it stands. Until its first
   * turn has begun no command of the process has run, so its shell has not moved: a process
   * that stands in the working directory of the session names it, with the prompt it puts to
   * the hook and then in the init message of that turn. Each is compared with that directory,
   * and the session is ended here when one names another place. Once the first turn has begun
   * nothing is compared any more: from then on the process names where its shell stands.
   */
  const holdsPlace = (report: 'prompt' | 'init', directory: unknown): boolean => {
    if (started) return true;
    if (!standsIn(directory, spec.fence.cwd, canonical)) {
      refuseStart(directory);
      return false;
    }
    if (report === 'init') started = true;
    return true;
  };

  const pumped = (async () => {
    try {
      for await (const message of stream) {
        if (!isOpen()) continue;
        const init = initDirectory(message);
        if (init !== undefined && !holdsPlace('init', init.cwd)) continue;
        normalizer.setInterrupting(ledger.stopping);
        const produced = normalizer.accept(message);
        const end = produced.find((event) => event.type === 'turn_end');
        ledger.note(message, end !== undefined);
        // What the session holds and no ended turn consumed starts the next turn by itself,
        // without another word from the bridge: a message the process queued behind this turn or
        // has not read yet, and a message that waits for the interrupt under way to be over.
        if (end !== undefined && (ledger.pending || heldBack > 0)) end.more = true;
        publish(produced);
        if (dead) void close();
      }
      if (unstarted === undefined) fail('The Claude process ended unexpectedly.');
      else failToStart(unstarted.reason);
    } catch (error) {
      if (unstarted === undefined) fail(`The Claude process failed: ${errorText(error)}`);
      else failToStart(error);
    }
  })();

  /** Ask the process to stop, and wait until the running turn and the input sent so far are done. */
  const stopTurn = async (): Promise<void> => {
    ledger.cancelled(inbox.dropWaiting().map((message) => String(message.uuid)));
    await inbox.flushed();
    if (!isOpen()) return;
    // No turn runs and nothing handed over waits to start one: there is nothing to stop. The
    // process is not asked, so one that is slow or stuck holds nothing up and is not taken for a
    // turn that does not end. A request can be open all the same: that of a command for a host,
    // which the process leaves open when the command is gone and when its turn has ended
    // (measured), or one that was raised while no turn ran. The owner asked for a stop, so the
    // driver voids it.
    // Only a turn that starts at this very moment goes on, and is reported like any other.
    if (!normalizer.inTurn && !ledger.pending) {
      voidRequests();
      return;
    }
    const stopped = ledger.stop(normalizer.inTurn);
    try {
      const receipt = await (stream.interrupt as CancellingInterrupt).call(stream, { cancelQueued: true });
      ledger.cancelled(receipt?.cancelled ?? []);
    } catch (error) {
      safeLog(logger, 'warn', 'claude interrupt request failed', { error: errorText(error) });
      ledger.cancelled([]);
    }
    await stopped;
    // The process has withdrawn the requests of the tool calls of the turn it stopped. The
    // request of a command for a host is still open (measured), and void all the same.
    voidRequests();
  };

  const interrupt = (): Promise<void> => {
    if (!isOpen()) return Promise.resolve();
    interrupting ??= (async () => {
      const graceMs = deps.interruptGraceMs ?? INTERRUPT_GRACE_MS;
      // The owner asked for a stop. A process that does not end its turn is not waited for
      // forever and not left running: it is killed, and the session can be resumed.
      const giveUp = setTimeout(() => {
        fail(`The Claude process did not end its turn within ${graceMs} ms of an interrupt.`, 0);
      }, graceMs);
      try {
        await Promise.race([stopTurn(), over]);
      } finally {
        clearTimeout(giveUp);
        interrupting = undefined;
      }
    })();
    return interrupting;
  };

  return {
    events: events.iterable,
    async send(text, id) {
      if (!isOpen()) throw new Error('the Claude session is closed');
      if (sentIds.has(id)) throw new Error(`message ${id} was already sent to this Claude session`);
      sentIds.add(id);
      // A message sent while an interrupt is under way belongs to what comes after it. Handed
      // over now, it would be cancelled as queued input or hold the interrupt up for a whole turn.
      if (interrupting !== undefined) {
        heldBack += 1;
        try {
          while (interrupting !== undefined) await interrupting;
        } finally {
          heldBack -= 1;
        }
      }
      if (!isOpen()) throw new Error('the Claude session is closed');
      const uuid = messageUuid(nonce, id);
      const received = ledger.track(uuid);
      inbox.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid });
      await received;
    },
    async setMode() {
      // The bridge decides by mode inside host.decide; the process has nothing to change.
      return 'now';
    },
    interrupt,
    close,
    processGroups: () => tracker.groups(),
  };
}
