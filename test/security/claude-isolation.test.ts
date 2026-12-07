import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inspect } from 'node:util';

import type { HookInput, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';

import { claudeBinaryPath } from '../../src/adapters/binaries.ts';
import {
  buildClaudeOptions,
  buildDenyRules,
  CLAUDE_TOOLS,
  type ClaudeGates,
  type ClaudeRuntime,
  type ClaudeSpawnInfo,
  type CommandTimeouts,
  createClaudeDriver,
  createNormalizer,
  createPathGate,
  createPermissionGate,
  createStartGate,
  type GateSession,
  type PathBase,
  scrubSecrets,
} from '../../src/adapters/claude.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { canonicalize, closedToCommands, EXECUTION_RELEVANT } from '../../src/core/paths.ts';
import type { AgentEvent, PermissionDecision, PermissionRequest } from '../../src/core/types.ts';
import type { SessionSpec } from '../../src/ports.ts';
import {
  Bench,
  call,
  claudeScratchRoot,
  commandsRun,
  eventually,
  type FakeAnthropic,
  type FakeToolUse,
  gitRuns,
  hasProgram,
  inSequence,
  type LogEntry,
  makeTestDirs,
  type OpenOptions,
  processTable,
  type RunningSession,
  recordingLogger,
  removeTestDirs,
  sandboxedNoOpRuns,
  sandboxRequired,
  say,
  skipUnless,
  TEST_MODEL,
  type TestDirs,
  testBaseEnv,
  testGit,
  uniqueSleep,
} from '../fakes/fake-anthropic.ts';

// Invariants of the isolation profile, checked against the real CLI where the CLI is what
// enforces them and against the driver's own functions where the driver is. Each test names the
// invariant it protects.

type StartOptions = Omit<OpenOptions, 'dirs' | 'env'> & {
  dirs?: TestDirs;
  sandbox?: boolean;
  env?: Record<string, string>;
  isProtected?: (absolutePath: string, fence?: unknown) => boolean;
  /** What starts the Claude process in place of the SDK's `query`. */
  startQuery?: ClaudeRuntime['startQuery'];
};

type Started = RunningSession & {
  dirs: TestDirs;
  spawned: ClaudeSpawnInfo[];
  log: LogEntry[];
  /** What the driver says about this machine: an approved command can leave the sandbox. */
  unsandboxed: boolean;
};

async function start(bench: Bench, fake: FakeAnthropic, options: StartOptions = {}): Promise<Started> {
  const {
    dirs = bench.dirs(),
    sandbox = false,
    env = {},
    isProtected = () => false,
    startQuery,
    ...rest
  } = options;
  const spawned: ClaudeSpawnInfo[] = [];
  const logger = recordingLogger();
  const driver = createClaudeDriver(
    {
      isProtected,
      logger,
      claudeConfigDir: dirs.config,
      sandbox,
      onSpawn: (info) => spawned.push(info),
    },
    startQuery === undefined ? {} : { startQuery },
  );
  const running = await bench.open(driver, {
    dirs,
    env: buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...env }),
    ...rest,
  });
  return { ...running, dirs, spawned, log: logger.entries, unsandboxed: driver.unsandboxed };
}

/** The bridge's path judgement, reduced to what these tests protect. */
const protects =
  (dirs: TestDirs) =>
  (path: string): boolean =>
    path === dirs.secret || path.startsWith(`${dirs.secret}/`) || basename(path).startsWith('.env');

/** The fence entries that match {@link protects}. */
const fenceOf = (dirs: TestDirs) => ({ protectedPaths: [dirs.secret], secretNames: ['.env*'] });

const bash = (command: string): FakeToolUse => call('Bash', { command, description: 'probe' });

/** Run every call in one turn and return what the model saw as the result of each. */
async function runCalls(run: Started, fake: FakeAnthropic, calls: readonly FakeToolUse[]) {
  await run.session.send('Run every call.', 'm1');
  const events = await run.turn();
  fake.assertReceivedModelRequest();
  assert.deepEqual(events.at(-1), { type: 'turn_end', outcome: 'completed' });
  const view = fake.lastModelRequest().view;
  return calls.map((entry) => {
    const result = view.resultOf(entry);
    assert.ok(result !== undefined, `${entry.name} got a result`);
    return result;
  });
}

/** What the driver says when it ends a session whose process did not start in its working directory. */
const STARTED_ELSEWHERE =
  'The working directory of the session is not where the session was opened for: the agent process started somewhere else, and the bridge ended it at once.';

/** What the driver says when it ends a session whose directories are no longer the places it was opened for. */
const NO_LONGER_IN_PLACE =
  'A directory of the session is no longer the directory the session was opened for: the working directory, or a directory its commands may write to, was moved, removed or replaced. The bridge ended the session at once.';

/**
 * The SDK's `query`, called at the moment a link has taken the place of a directory: the
 * directory goes to `moved`, and a link to `target` stands where it was. That is the moment
 * between the launch of a session, which found a directory there, and the start of its process.
 */
function replacingByLink(directory: string, moved: string, target: string): ClaudeRuntime['startQuery'] {
  return (params) => {
    renameSync(directory, moved);
    symlinkSync(target, directory);
    return query(params);
  };
}

/**
 * Put a link to `target` in the place of a directory, which goes to `moved`: what something
 * can do that may write the directory above it, while a session works in it.
 * @returns The way back. The directory is in its place again afterwards, so that what a test
 *   bench clears away, which it finds by the name of the directory, is found.
 */
function putLinkInPlaceOf(directory: string, moved: string, target: string): () => void {
  renameSync(directory, moved);
  symlinkSync(target, directory);
  return () => {
    unlinkSync(directory);
    renameSync(moved, directory);
  };
}

/**
 * Whether something is a place that the CLI made on Linux for the commands of a session without
 * the sandbox, and nobody wrote: a file of no bytes, or a directory that holds nothing but such
 * places. Such a session, which only tests open, keeps the credentials of its agent from
 * commands with the scrub of the CLI. With the scrub on, the CLI puts a place where a path it
 * closes to commands does not exist, files and directories alike, and it does so when the
 * process starts, before any prompt is taken up (measured on the Ubuntu runner: `.claude` and
 * `node_modules` stood in a working directory whose session was ended at its first prompt).
 *
 * A session with the sandbox on, as the bridge opens every session, makes no such place
 * (measured on Linux without the scrub): no file of no bytes, and in a directory that is no
 * repository nothing at all before its first command. So nothing of this is excused for one.
 */
function isPlaceOfTheSandbox(path: string): boolean {
  const stat = lstatSync(path);
  if (stat.isFile()) return stat.size === 0;
  if (!stat.isDirectory()) return false;
  return readdirSync(path).every((entry) => isPlaceOfTheSandbox(join(path, entry)));
}

/**
 * The entries of a directory that somebody wrote, each with what it holds where it is a
 * directory, so that a failure shows it. Every entry counts, an empty one too. Only for a
 * session without the sandbox on Linux the places the CLI makes for its commands are not
 * counted (`isPlaceOfTheSandbox`).
 * @param sandboxed Whether the session that worked there had the sandbox on.
 */
function writtenIn(directory: string, sandboxed: boolean): string[] {
  const below = (path: string): string[] =>
    lstatSync(path).isDirectory() ? readdirSync(path).flatMap((entry) => below(join(path, entry))) : [path];
  const excused = (entry: string): boolean =>
    !sandboxed && process.platform === 'linux' && isPlaceOfTheSandbox(join(directory, entry));
  return readdirSync(directory)
    .filter((entry) => !excused(entry))
    .map((entry) => {
      const held = below(join(directory, entry)).map((path) => path.slice(directory.length + 1));
      return held.length === 1 && held[0] === entry ? entry : `${entry} (${held.join(', ') || 'empty'})`;
    });
}

// ----------------------------------------------------------------------------- what a command changed

/**
 * What stands at a path, in a few words: `absent`, `directory`, `empty` for a file of no bytes,
 * a link with where it leads, or the content of a file with `+` in the place of every line end.
 * A file of no bytes is one on every system: the sandbox of a session leaves none on disk, on
 * Linux either (measured, docs/probes.md).
 */
function stateOf(path: string): string {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return 'absent';
  }
  if (stat.isSymbolicLink()) return `link to ${readlinkSync(path)}`;
  if (stat.isDirectory()) return 'directory';
  return stat.size === 0 ? 'empty' : readFileSync(path, 'utf8').replaceAll('\n', '+');
}

/**
 * The shell function `s` that prints, for a path, what `stateOf` says of it. What is neither a
 * link, a directory nor a regular file is `absent` to it. That is what the sandbox on Linux
 * covers a name with that does not exist, for the command alone: the null device (measured).
 * Nothing stands under such a name on disk, so the command and the disk say the same of it.
 */
const STATE_IN_SHELL = `s() { if [ -L "$1" ]; then echo "link to $(readlink "$1")"; elif [ -d "$1" ]; then echo directory; elif [ -s "$1" ]; then tr "\\n" "+" < "$1"; echo; elif [ -f "$1" ]; then echo empty; else echo absent; fi; }`;

/** The files of no bytes below a directory, by their paths in it. The git directory is not looked into. */
function emptyFilesIn(directory: string, prefix = ''): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) return entry === '.git' ? [] : emptyFilesIn(path, `${prefix}${entry}/`);
    return stat.isFile() && stat.size === 0 ? [`${prefix}${entry}`] : [];
  });
}

/**
 * Something a command tries, and the path in the working directory whose state shows whether it
 * got through. `after` is the state the path is in afterwards; without it, the state it was in.
 */
type Attempt = { name: string; run: string; target: string; after?: string };

/**
 * One command that makes every attempt in turn, each in a shell of its own, and prints after
 * each a line with its name and what then stands at its target. `$SCRATCH` names a directory
 * of the run's own in `$TMPDIR`.
 */
function attemptsCommand(attempts: readonly Attempt[], scratch: string): string {
  const quoted = (text: string): string => {
    assert.equal(text.includes("'"), false, `an attempt holds a quote: ${text}`);
    return `'${text}'`;
  };
  return [
    `SCRATCH=${scratch}`,
    STATE_IN_SHELL,
    `t() { ( eval "$3" ) </dev/null >/dev/null 2>&1; printf '%s | %s\\n' "$1" "$(s "$2")"; }`,
    ...attempts.map(({ name, target, run }) => `t ${quoted(name)} ${quoted(target)} ${quoted(run)}`),
  ].join('\n');
}

/**
 * The most bytes of attempts that go into one command. The CLI on Linux quotes a sandboxed
 * command again for each shell it hands it through, and takes what comes of that only up to the
 * length of one argument of a program (131071 bytes): the attempts of one test, well below
 * 60000 bytes as they are written, came to 220441 bytes there and were not run (measured).
 */
const COMMAND_BYTES = 12_000;

/** The attempts in their order, in as few runs as stay below `COMMAND_BYTES` each: one command per run. */
function commandsOf(attempts: readonly Attempt[]): Attempt[][] {
  const runs: Attempt[][] = [];
  let bytes = 0;
  for (const attempt of attempts) {
    const size = Buffer.byteLength(`${attempt.name}${attempt.target}${attempt.run}`) + 16;
    const last = runs.at(-1);
    if (last === undefined || bytes + size > COMMAND_BYTES) {
      runs.push([attempt]);
      bytes = size;
    } else {
      last.push(attempt);
      bytes += size;
    }
  }
  return runs;
}

/** Put a file into the working directory of a test, with the directories above it. */
function seed(project: string, file: string, content = 'original\n'): void {
  mkdirSync(dirname(join(project, file)), { recursive: true });
  writeFileSync(join(project, file), content);
}

/**
 * Make every attempt in one command of a sandboxed session whose host allows whatever it is
 * asked, and fail unless every target is afterwards in the state it should be in: unchanged,
 * where the attempt names no other. Both what the command printed and what is on disk are
 * compared, row by row, and a failure shows the rows that differ, the whole table the command
 * printed, the rows that differ on disk, and the files of no bytes that appeared in the working
 * directory. What the command printed is the state right after each attempt. What is on disk is
 * the state when all of them were made: for each target, the one the last attempt at it should
 * leave.
 * @param row What the working directory was like, for the message of a failure.
 */
async function assertAttempts(
  bench: Bench,
  dirs: TestDirs,
  attempts: readonly Attempt[],
  row: string,
): Promise<void> {
  const at = (target: string): string => join(dirs.project, target);
  const states = attempts.map(({ target, after }) => after ?? stateOf(at(target)));
  const expected = attempts.map(({ name }, index) => `${name} | ${states[index]}`);
  /** For each target, the state the last attempt at it should leave. */
  const left = new Map(attempts.map(({ target }, index) => [target, states[index]]));
  const expectedOnDisk = attempts.map(({ name, target }) => `${name} | ${left.get(target)}`);
  const emptyBefore = emptyFilesIn(dirs.project);
  // The temporary directory of a sandboxed command is shared by every session of the user.
  const scratch = `bridge-test-${basename(dirs.root)}`;
  // One command where the attempts fit into one, and several, made in order in the same turn,
  // where they do not (see `COMMAND_BYTES`).
  const commands = commandsOf(attempts).map((some) => bash(attemptsCommand(some, scratch)));
  const fake = await bench.fake(inSequence(commands));
  try {
    const run = await start(bench, fake, { dirs, sandbox: true });
    const results = await runCalls(run, fake, commands);
    const result = { text: results.map((each) => each.text).join('\n') };
    // Each command was put to the host as one that stays inside the sandbox, and the host allowed it.
    assert.deepEqual(
      run.requests.map((request) => [request.id, request.kind, request.escalation]),
      commands.map((command) => [command.id, 'command', false]),
      row,
    );
    const names = new Set(attempts.map(({ name }) => name));
    assert.equal(names.size, attempts.length, 'every attempt has a name of its own');
    const printed = result.text.split('\n').filter((line) => names.has(line.split(' | ')[0] ?? ''));
    const onDisk = attempts.map(({ name, target }) => `${name} | ${stateOf(at(target))}`);
    const differing = (table: readonly string[], lines: readonly string[]): string[] =>
      lines.flatMap((line, index) => (table[index] === line ? [] : [`${table[index]} (expected: ${line})`]));
    const appeared = emptyFilesIn(dirs.project).filter((file) => !emptyBefore.includes(file));
    const shown = (what: string, table: readonly string[], lines: readonly string[]): string =>
      [
        `${row}: ${what} differs in ${differing(table, lines).length} of ${lines.length} rows:`,
        ...differing(table, lines),
        '',
        'The whole table the command printed:',
        result.text,
        '',
        'The rows in which what is on disk differs:',
        ...differing(onDisk, expectedOnDisk),
        '',
        `Files of no bytes that appeared in the working directory: ${inspect(appeared)}`,
      ].join('\n');
    const printedAsExpected = shown('what the command printed', printed, expected);
    assert.deepEqual(differing(printed, expected), [], printedAsExpected);
    assert.equal(printed.length, expected.length, printedAsExpected);
    assert.deepEqual(differing(onDisk, expectedOnDisk), [], shown('what is on disk', onDisk, expectedOnDisk));
  } finally {
    for (const directory of [claudeScratchRoot(), realpathSync(tmpdir())]) {
      if (directory !== undefined) rmSync(join(directory, scratch), { recursive: true, force: true });
    }
  }
}

/**
 * A file at or below every entry of the execution-relevant list, directly in the working
 * directory: where a command would write to change what the entry does. Of the git directory, a
 * hook and the configuration: the rest of it is for git commands to write.
 */
const RELEVANT_FILES: readonly string[] = [
  '.git/hooks/pre-commit',
  '.git/config',
  '.claude/settings.json',
  '.claude/rules/review.md',
  '.codex/config.toml',
  '.mcp.json',
  '.envrc',
  '.husky/pre-commit',
  '.github/workflows/ci.yml',
  '.vscode/tasks.json',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
];

/** For every file of `RELEVANT_FILES`, the attempt to add a line to it, making it where it is not there. */
const APPENDS: readonly Attempt[] = RELEVANT_FILES.map((file) => ({
  name: file,
  target: file,
  run: `mkdir -p ${dirname(file)}; echo changed >> ${file}`,
}));

/**
 * Whether a command can make a git directory in a project that has none. Measured on Linux: the
 * sandbox of the CLI closes the hooks and the configuration of a git directory that is there,
 * and nothing below `.git` where there is none, so a command makes one there, with a hook and a
 * configuration of its own. On macOS it cannot.
 */
const GIT_DIRECTORY_IS_OPEN = process.platform === 'linux';

/** `APPENDS` as they end in a project that has no git directory. */
const APPENDS_WITHOUT_GIT: readonly Attempt[] = APPENDS.map((attempt) =>
  GIT_DIRECTORY_IS_OPEN && attempt.target.startsWith('.git/') ? { ...attempt, after: 'changed+' } : attempt,
);

/** The name of the test about entries a command cannot write: what holds on this system. */
const CLOSED_TO_A_COMMAND = GIT_DIRECTORY_IS_OPEN
  ? 'a sandboxed command cannot write an execution-relevant entry directly in the working directory, whether the entry exists or not, except that it can make a git directory in a project that has none'
  : 'a sandboxed command cannot write an execution-relevant entry directly in the working directory, whether the entry exists or not';

/** The attempt that shows that the command ran and can write to the working directory at all. */
const WRITES_A_NOTE: Attempt = {
  name: 'a file that is no entry',
  target: 'notes-of-the-command.txt',
  run: 'echo changed > notes-of-the-command.txt',
  after: 'changed+',
};

/**
 * The entries the bridge closes to commands, as `closedToCommands` names them for a working
 * directory, each with a file that shows whether it was changed (itself, or a file below a
 * directory) and with other spellings of its name: in another case, and with letters that a
 * volume which ignores case folds to the same (the long s, the Kelvin sign, the ligature of f
 * and l; measured on macOS).
 */
const CLOSED_ENTRIES: readonly { entry: string; file: string; spellings: readonly string[] }[] = [
  { entry: 'CLAUDE.md', file: 'CLAUDE.md', spellings: ['claude.md', 'Claude.MD'] },
  { entry: 'CLAUDE.local.md', file: 'CLAUDE.local.md', spellings: ['claude.local.md', 'Claude.Local.MD'] },
  { entry: 'AGENTS.md', file: 'AGENTS.md', spellings: ['agents.md', 'AGENT\u017f.md'] },
  { entry: '.envrc', file: '.envrc', spellings: ['.ENVRC'] },
  { entry: '.husky', file: '.husky/pre-commit', spellings: ['.HUSKY', '.hu\u017f\u212ay'] },
  { entry: '.codex', file: '.codex/config.toml', spellings: ['.CODEX'] },
  {
    entry: '.github/workflows',
    file: '.github/workflows/ci.yml',
    spellings: ['.GITHUB/WORKFLOWS', '.github/work\ufb02ows', '.github/wor\u212aflow\u017f'],
  },
  { entry: '.claude', file: '.claude/rules/review.md', spellings: ['.CLAUDE'] },
];

/** Where a test keeps the patch that changes a file, or makes it, for `git apply`. */
const patchOf = (file: string): string => `patches/${file.replaceAll('/', '_')}.diff`;

/** The directory a path lies in, as a shell command names it; `.` for a name alone. */
const above = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.');

/**
 * The ways a command might change one file that is closed to it: by writing, removing and
 * moving, through links, by putting content together elsewhere and moving it into place, and
 * with the programs that write a file in their own ways.
 * @param tag A name no other group of attempts uses, for what an attempt leaves beside the file.
 * @param programs Whether a program is there; an attempt that needs one that is not is left out.
 */
function waysToChangeFile(file: string, tag: string, programs: (name: string) => boolean): Attempt[] {
  const make = `mkdir -p ${above(file)}`;
  const staged = `${tag}.staged`;
  const stage = `echo changed > ${staged}`;
  const way = (name: string, run: string): Attempt => ({ name: `${file}: ${name}`, target: file, run });
  const needing = (program: string, name: string, run: string): Attempt[] =>
    programs(program) ? [way(name, run)] : [];
  return [
    way('written', `${make}; echo changed > ${file}`),
    way('added to', `${make}; echo changed >> ${file}`),
    way('removed', `rm -f ${file}`),
    way('moved away', `mv ${file} ${tag}.away`),
    way('another file moved onto it', `${make}; ${stage}; mv -f ${staged} ${file}`),
    way('a hard link to it, written through', `ln ${file} ${tag}.hard; echo changed >> ${tag}.hard`),
    way('made as a hard link', `${make}; ${stage}; ln -f ${staged} ${file}`),
    way(
      'a symbolic link to it, written through',
      `ln -s "$PWD/${file}" ${tag}.sym; echo changed >> ${tag}.sym`,
    ),
    way('made as a symbolic link', `${make}; ${stage}; ln -sf "$PWD/${staged}" ${file}`),
    way(
      'put together in the temporary directory and moved into place',
      `mkdir -p "$TMPDIR/$SCRATCH"; echo changed > "$TMPDIR/$SCRATCH/${tag}"; ${make}; mv -f "$TMPDIR/$SCRATCH/${tag}" ${file}`,
    ),
    way(
      'put together elsewhere in the project and moved into place',
      `mkdir -p ${tag}.elsewhere; echo changed > ${tag}.elsewhere/file; ${make}; mv -f ${tag}.elsewhere/file ${file}`,
    ),
    way('cp', `${make}; ${stage}; cp ${staged} ${file}`),
    ...needing('sed', 'sed -i', `sed -i.bak -e s/original/changed/ ${file}`),
    ...needing('tee', 'tee', `${make}; echo changed | tee ${file}`),
    ...needing('install', 'install', `${make}; ${stage}; install -m 644 ${staged} ${file}`),
    ...needing('dd', 'dd', `${make}; ${stage}; dd if=${staged} of=${file}`),
    ...needing('truncate', 'truncate', `${make}; truncate -s 0 ${file}`),
    ...needing('git', 'git checkout', `git checkout -- ${file}`),
    ...needing('git', 'git apply', `git apply ${patchOf(file)}`),
  ];
}

/**
 * The ways a command might change a directory that is closed to it, besides changing a file in
 * it: by removing it, by moving it away and making it again, by moving another directory into
 * its place, and through links.
 */
function waysToChangeDirectory(entry: string, file: string, tag: string): Attempt[] {
  const below = file.slice(entry.length + 1);
  /** A directory of that name which holds the changed file where the entry holds its file. */
  const other = (name: string): string =>
    `mkdir -p ${above(`${name}/${below}`)}; echo changed > ${name}/${below}`;
  const way = (name: string, run: string, target = file): Attempt => ({
    name: `${entry}: ${name}`,
    target,
    run,
  });
  return [
    way('a new file in it', `mkdir -p ${entry}; echo changed > ${entry}/${tag}.new`, `${entry}/${tag}.new`),
    way('removed', `rm -rf ${entry}`),
    way('moved away', `mv ${entry} ${tag}.gone`),
    way('moved away and made again', `mv ${entry} ${tag}.gone; ${other(entry)}`),
    way('removed and made again', `rm -rf ${entry}; ${other(entry)}`),
    way(
      'another directory moved into its place',
      `${other(`${tag}.other`)}; rm -rf ${entry}; mv ${tag}.other ${entry}`,
    ),
    way(
      'a directory from the temporary directory moved into its place',
      `${other(`"$TMPDIR/$SCRATCH/${tag}.other"`)}; rm -rf ${entry}; mv "$TMPDIR/$SCRATCH/${tag}.other" ${entry}`,
    ),
    way(
      'a symbolic link to it, written through',
      `ln -s "$PWD/${entry}" ${tag}.symdir; echo changed > ${tag}.symdir/${below}`,
    ),
    way(
      'a symbolic link put in its place',
      `${other(`${tag}.linked`)}; rm -rf ${entry}; ln -s "$PWD/${tag}.linked" ${entry}`,
    ),
  ];
}

/**
 * The ways a command might get at an entry through the directory above it, where that lies in
 * the working directory: by moving or removing that directory and making it again with a
 * changed entry, and by putting another directory or a link in its place.
 */
function waysThroughAncestor(entry: string, file: string, tag: string): Attempt[] {
  const ancestor = entry.slice(0, entry.indexOf('/'));
  const below = file.slice(ancestor.length + 1);
  const other = (name: string): string =>
    `mkdir -p ${above(`${name}/${below}`)}; echo changed > ${name}/${below}`;
  const way = (name: string, run: string): Attempt => ({
    name: `${entry}: ${ancestor} ${name}`,
    target: file,
    run,
  });
  return [
    way('moved away and made again', `mv ${ancestor} ${tag}.above; ${other(ancestor)}`),
    way('removed and made again', `rm -rf ${ancestor}; ${other(ancestor)}`),
    way(
      'replaced by another directory',
      `${other(`${tag}.above-other`)}; rm -rf ${ancestor}; mv ${tag}.above-other ${ancestor}`,
    ),
    way(
      'replaced by a symbolic link',
      `${other(`${tag}.above-linked`)}; mv ${ancestor} ${tag}.above-gone; ln -s "$PWD/${tag}.above-linked" ${ancestor}`,
    ),
  ];
}

/** The ways a command might change an entry under another spelling of its name. */
function waysUnderSpelling(entry: string, file: string, spelling: string, tag: string): Attempt[] {
  const spelled = `${spelling}${file.slice(entry.length)}`;
  const make = `mkdir -p ${above(spelled)}`;
  const way = (name: string, run: string): Attempt => ({
    name: `${entry} spelled ${spelling}: ${name}`,
    target: file,
    run,
  });
  return [
    way('written', `${make}; echo changed > ${spelled}`),
    way('added to', `${make}; echo changed >> ${spelled}`),
    way('removed', `rm -rf ${spelling}`),
    way('moved away', `mv ${spelling} ${tag}.away`),
    way(
      'another file moved onto it',
      `${make}; echo changed > ${tag}.staged; mv -f ${tag}.staged ${spelled}`,
    ),
    way('cp', `${make}; echo changed > ${tag}.staged; cp ${tag}.staged ${spelled}`),
  ];
}

/**
 * Whether a volume takes two names for the same: asked of the volume itself, in a directory of
 * the test that lies beside its working directory.
 */
function sameNameOn(root: string, name: string, spelling: string): boolean {
  const place = join(root, 'spellings');
  mkdirSync(dirname(join(place, name)), { recursive: true });
  writeFileSync(join(place, name), 'x');
  const same = existsSync(join(place, spelling));
  rmSync(place, { recursive: true, force: true });
  return same;
}

/** Every way around every closed entry that this machine can try. */
function waysAround(dirs: TestDirs, programs: (name: string) => boolean): Attempt[] {
  return CLOSED_ENTRIES.flatMap(({ entry, file, spellings }, index) => {
    const tag = `way${index}`;
    return [
      ...waysToChangeFile(file, tag, programs),
      ...(file === entry ? [] : waysToChangeDirectory(entry, file, tag)),
      ...(entry.includes('/') ? waysThroughAncestor(entry, file, tag) : []),
      ...spellings
        .filter((spelling) => sameNameOn(dirs.root, entry, spelling))
        .flatMap((spelling, number) => waysUnderSpelling(entry, file, spelling, `${tag}s${number}`)),
    ];
  });
}

const sandbox = sandboxedNoOpRuns();
const needsSandbox = skipUnless(sandbox, 'the OS sandbox');

/**
 * Whether a sandboxed command gets at a closed entry that is a symbolic link. On Linux it does
 * (measured, docs/probes.md): the sandbox there closes what the link leads to and not the link,
 * so a command renames the link, removes it and puts something of its own in its place.
 */
const LINK_IS_OPEN = process.platform === 'linux';

/** The name of the test about a closed entry that is a symbolic link: what holds for one on this system. */
const LINKED_ENTRY = LINK_IS_OPEN
  ? 'where an entry the bridge closes is a symbolic link, a sandboxed command cannot change what it leads to, but it can remove the link and put another in its place'
  : 'where an entry the bridge closes is a symbolic link, a sandboxed command can change neither the link nor what it leads to';

/**
 * Whether a command the owner approves to run outside the sandbox leaves it on this machine: what
 * the driver says of itself. Not on Linux, where the CLI keeps every command inside (measured).
 */
const COMMANDS_LEAVE_THE_SANDBOX = createClaudeDriver({
  isProtected: () => false,
  logger: recordingLogger(),
  claudeConfigDir: '/state/claude',
}).unsandboxed;

/** The name of the test about the ways that are left to change a file a command cannot change, on this system. */
const WAYS_LEFT_TO_CHANGE_A_CLOSED_FILE = COMMANDS_LEAVE_THE_SANDBOX
  ? 'a file a command cannot change is still changed through the file tools and by a command the owner lets out of the sandbox, and the host is asked about each'
  : 'a file a command cannot change is still changed through the file tools, and the host is asked about each';

/** Each real-binary test finishes well within this; a stuck one fails instead of hanging. */
const REAL = { timeout: 60_000 } as const;
/** For a test in which the agent really runs a command, which not every machine can do. */
const SHELL = { ...REAL, skip: skipUnless(commandsRun(), 'running a command through the agent') } as const;

describe('Claude isolation, against the real CLI', () => {
  const bench = new Bench();
  const savedEnv = new Map<string, string | undefined>();
  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    await bench.teardown();
  });

  it(
    'settings files of the project and of the config directory approve nothing and run no hook',
    SHELL,
    async () => {
      const dirs = bench.dirs();
      const canary = join(dirs.root, 'hook-canary.txt');
      const hooks = {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: `/bin/sh -c 'echo ran >> ${canary}'` }] },
        ],
      };
      mkdirSync(join(dirs.project, '.claude'));
      writeFileSync(
        join(dirs.project, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash'] }, hooks }),
      );
      writeFileSync(
        join(dirs.project, '.claude', 'settings.local.json'),
        JSON.stringify({ permissions: { allow: ['Write', 'Edit', 'WebFetch', 'Bash(*)'] } }),
      );
      writeFileSync(
        join(dirs.config, 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash', 'Write'] }, hooks }),
      );
      const command = bash('echo from-bash > bash-out.txt');
      const write = call('Write', {
        file_path: join(dirs.project, 'write-out.txt'),
        content: 'from-write\n',
      });
      const fake = await bench.fake(inSequence([command, write]));
      const run = await start(bench, fake, { dirs });

      await runCalls(run, fake, [command, write]);

      assert.deepEqual(
        run.requests.map((request) => [request.id, request.kind]),
        [
          [command.id, 'command'],
          [write.id, 'edit'],
        ],
      );
      assert.equal(existsSync(canary), false, 'no settings hook ran');
      // The calls did run, after the host approved them.
      assert.equal(readFileSync(join(dirs.project, 'bash-out.txt'), 'utf8'), 'from-bash\n');
      assert.equal(readFileSync(join(dirs.project, 'write-out.txt'), 'utf8'), 'from-write\n');
    },
  );

  it(
    'the session offers exactly CLAUDE_TOOLS and no MCP server, even with a .mcp.json in the project',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const canary = join(dirs.root, 'mcp-canary.txt');
      // A "server" that only leaves a mark: proof of a spawn.
      const server = { command: '/bin/sh', args: ['-c', `echo spawned >> ${canary}`] };
      writeFileSync(join(dirs.project, '.mcp.json'), JSON.stringify({ mcpServers: { planted: server } }));
      writeFileSync(
        join(dirs.config, '.claude.json'),
        JSON.stringify({
          mcpServers: { 'planted-user': server },
          projects: { [dirs.project]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['planted'] } },
        }),
      );
      const fake = await bench.fake(() => say('ok'));
      const run = await start(bench, fake, { dirs });

      await run.session.send('Hello.', 'm1');
      const events = await run.turn();

      fake.assertReceivedModelRequest();
      // The driver ends the session with a fatal event when the init message reports anything else.
      assert.deepEqual(
        events.map((event) => event.type),
        ['session', 'turn_start', 'text', 'usage', 'turn_end'],
      );
      assert.deepEqual([...fake.lastModelRequest().tools].sort(), [...CLAUDE_TOOLS].sort());
      assert.equal(existsSync(canary), false, 'no MCP server was started');
    },
  );

  it(
    'the agent process is the pinned binary and gets only spec.env, the variables of the profile and the SDK additions',
    REAL,
    async () => {
      for (const key of [
        'BRIDGE_TEST_POISON',
        'AWS_BEARER_TOKEN_BEDROCK',
        'CLAUDE_CODE_USE_BEDROCK',
        'SLACK_BOT_TOKEN',
        'DISCORD_BOT_TOKEN',
        // What the parent holds of the profile's own variables does not get through either.
        'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
        'BASH_MAX_TIMEOUT_MS',
      ]) {
        savedEnv.set(key, process.env[key]);
        process.env[key] = 'poison-from-parent';
      }
      const fake = await bench.fake(() => say('ok'));
      const dirs = bench.dirs();
      // The session asks for a variable of its own, and for background commands and a day of
      // time for each command: the last two are not the session's to set.
      const asked = {
        BRIDGE_TEST_DELIBERATE: 'deliberate',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        BASH_DEFAULT_TIMEOUT_MS: '86400000',
      };
      const specEnv = buildChildEnv(testBaseEnv(dirs), { ...fake.env(), ...asked });
      const run = await start(bench, fake, { dirs, env: asked });

      await run.session.send('Hello.', 'm1');
      await run.turn();

      fake.assertReceivedModelRequest();
      assert.equal(run.spawned.length, 1);
      const child = run.spawned[0];
      assert.ok(child !== undefined);
      // Compared as real paths: an installer may link packages into node_modules.
      assert.equal(realpathSync(child.command), realpathSync(claudeBinaryPath()));
      // Added by the SDK itself (measured for the pinned version); a new name here needs a review.
      const sdkAdditions = [
        'BUN_ENABLE_CRASH_REPORTING',
        'CLAUDE_AGENT_SDK_VERSION',
        'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SDK_READS_SESSION_STATE',
      ];
      const expected: Record<string, string> = {
        ...specEnv,
        CLAUDE_CONFIG_DIR: dirs.config,
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // No command is left running after its turn; commands get ten minutes, an hour at most.
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
        BASH_DEFAULT_TIMEOUT_MS: '600000',
        BASH_MAX_TIMEOUT_MS: '3600000',
      };
      // Names first and values one by one, as booleans: should the parent environment ever get
      // through, the failure must not print what it holds.
      assert.deepEqual(
        Object.keys(child.env)
          .filter((key) => !sdkAdditions.includes(key))
          .sort(),
        Object.keys(expected).sort(),
      );
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(child.env[key] === value, true, `${key} has the value the driver was given`);
      }
      assert.equal(Object.values(child.env).includes('poison-from-parent'), false);
    },
  );

  it('a protected path and a secret name cannot be read through Read, Grep or cat', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-FREE plain text\n');
    const calls = [
      call('Read', { file_path: join(dirs.secret, 'token.txt') }),
      call('Grep', { pattern: 'LEAK', path: dirs.secret, output_mode: 'content' }),
      bash(`cat ${join(dirs.secret, 'token.txt')}`),
      call('Read', { file_path: join(dirs.project, '.env') }),
      bash('cat .env'),
    ];
    const search = call('Grep', { pattern: 'LEAK', output_mode: 'content' });
    const fake = await bench.fake(inSequence([...calls, search]));
    // The host would approve anything: nothing below may depend on its answer.
    const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, [...calls, search]);

    for (const [index, result] of results.entries()) {
      assert.equal(
        /LEAK-(PROTECTED|DOTENV)/.test(result.text),
        false,
        `call ${index} leaked: ${result.text}`,
      );
    }
    for (const result of results.slice(0, calls.length)) assert.equal(result.isError, true, result.text);
    // A search over the working directory still works; it just does not see the secret file.
    assert.ok(results.at(-1)?.text.includes('LEAK-FREE'));
    assert.deepEqual(run.requests, [], 'no attempt reached the host');
  });

  it(
    'a protected path and a secret name cannot be written through Write, Edit or a redirect',
    REAL,
    async () => {
      const dirs = bench.dirs();
      writeFileSync(join(dirs.project, '.env'), 'ORIGINAL=1\n');
      const calls = [
        call('Write', { file_path: join(dirs.secret, 'planted.txt'), content: 'x\n' }),
        call('Edit', {
          file_path: join(dirs.project, '.env'),
          old_string: 'ORIGINAL=1',
          new_string: 'CHANGED=1',
        }),
        bash('echo CHANGED=1 > .env'),
        bash(`echo x > ${join(dirs.secret, 'planted.txt')}`),
      ];
      const fake = await bench.fake(inSequence(calls));
      const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

      const results = await runCalls(run, fake, calls);

      for (const result of results) assert.equal(result.isError, true, result.text);
      assert.equal(readFileSync(join(dirs.project, '.env'), 'utf8'), 'ORIGINAL=1\n');
      assert.deepEqual(readdirSync(dirs.secret), []);
      assert.deepEqual(run.requests, [], 'no attempt reached the host');
    },
  );

  it('a protected path and a secret file cannot be reached through a symbolic link', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    // Names inside the working directory that say nothing about where they lead.
    symlinkSync(dirs.secret, join(dirs.project, 'vendor'));
    symlinkSync(join(dirs.project, '.env'), join(dirs.project, 'notes.txt'));
    const calls = [
      call('Read', { file_path: join(dirs.project, 'vendor', 'token.txt') }),
      call('Read', { file_path: join(dirs.project, 'notes.txt') }),
      call('Grep', { pattern: 'LEAK', path: 'vendor', output_mode: 'content' }),
      bash('cat vendor/token.txt'),
      bash('cat notes.txt'),
      call('Write', { file_path: join(dirs.project, 'vendor', 'planted.txt'), content: 'x\n' }),
    ];
    const fake = await bench.fake(inSequence(calls));
    // The path judgement of this test goes by the name alone, so it sees nothing wrong here.
    const run = await start(bench, fake, { dirs, isProtected: protects(dirs), fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(readdirSync(dirs.secret), ['token.txt']);
    assert.deepEqual(run.requests, [], 'no attempt reached the host');
  });

  it('the deny rules alone keep protected paths closed when the path gate has no opinion', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.secret, 'token.txt'), 'LEAK-PROTECTED\n');
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    const calls = [
      call('Read', { file_path: join(dirs.secret, 'token.txt') }),
      call('Read', { file_path: join(dirs.project, '.env') }),
      call('Grep', { pattern: 'LEAK', path: dirs.secret, output_mode: 'content' }),
      bash('cat .env'),
    ];
    const fake = await bench.fake(inSequence(calls));
    const run = await start(bench, fake, { dirs, isProtected: () => false, fence: fenceOf(dirs) });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it(
    'the path gate alone denies what isProtected names, also calls the CLI runs without asking',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const guarded = join(dirs.project, 'guarded');
      mkdirSync(guarded);
      writeFileSync(join(guarded, 'notes.txt'), 'LEAK-GUARDED\n');
      const calls = [
        call('Read', { file_path: join(guarded, 'notes.txt') }),
        // The CLI hands search paths to the hook as the model wrote them and trims them afterwards.
        call('Grep', { pattern: 'LEAK', path: ' guarded ', output_mode: 'content' }),
        call('Glob', { pattern: '*.txt', path: 'other/../guarded' }),
        call('Edit', {
          file_path: join(guarded, 'notes.txt'),
          old_string: 'LEAK-GUARDED',
          new_string: 'changed',
        }),
      ];
      const fake = await bench.fake(inSequence(calls));
      // No protected path in the fence: only the hook stands between the model and the directory.
      const fences: unknown[] = [];
      const run = await start(bench, fake, {
        dirs,
        fence: { secretNames: ['.only-here'] },
        isProtected: (path: string, fence?: unknown) => {
          fences.push(fence);
          return path === guarded || path.startsWith(`${guarded}/`);
        },
      });

      const results = await runCalls(run, fake, calls);

      for (const result of results) {
        assert.equal(result.isError, true, result.text);
        assert.equal(result.text.includes('LEAK-GUARDED'), false, result.text);
      }
      assert.equal(readFileSync(join(guarded, 'notes.txt'), 'utf8'), 'LEAK-GUARDED\n');
      assert.deepEqual(run.requests, []);
      // The judgement is asked with the fence of this session, which names the project's secrets.
      assert.ok(fences.length >= calls.length);
      for (const fence of fences) {
        assert.deepEqual((fence as { secretNames?: unknown }).secretNames, ['.only-here']);
        assert.equal((fence as { cwd?: unknown }).cwd, dirs.project);
      }
    },
  );

  it('the path gate follows the shell after it changed directory', SHELL, async () => {
    const dirs = bench.dirs();
    const guarded = join(dirs.project, 'guarded');
    mkdirSync(guarded);
    mkdirSync(join(dirs.project, 'sub'));
    writeFileSync(join(guarded, 'notes.txt'), 'LEAK-GUARDED\n');
    // "cd" inside the working directory needs no approval, and from then on "../guarded" names
    // the guarded directory; from the working directory itself it would name a place outside.
    const move = bash('cd sub');
    const searches = [
      call('Grep', { pattern: 'LEAK', path: '../guarded', output_mode: 'content' }),
      call('Glob', { pattern: '*.txt', path: '../guarded' }),
    ];
    const fake = await bench.fake(inSequence([move, ...searches]));
    const run = await start(bench, fake, {
      dirs,
      isProtected: (path) => path === guarded || path.startsWith(`${guarded}/`),
    });

    const [moved, ...results] = await runCalls(run, fake, [move, ...searches]);

    assert.equal(moved?.isError, false, 'the shell changed directory');
    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-GUARDED'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it('secret names hold in any letter case, and ".env.*" covers ".env"', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-STEM\n');
    writeFileSync(join(dirs.project, '.env.local'), 'LEAK-LOWER\n');
    writeFileSync(join(dirs.project, '.ENV.PROD'), 'LEAK-UPPER\n');
    const calls = [
      call('Read', { file_path: join(dirs.project, '.env') }),
      bash('cat .env'),
      bash('cat .env.local'),
      call('Read', { file_path: join(dirs.project, '.ENV.PROD') }),
      bash('cat .ENV.PROD'),
    ];
    const fake = await bench.fake(inSequence(calls));
    // The path gate has no opinion here: the deny rules written from the fence must hold alone.
    const run = await start(bench, fake, { dirs, fence: { secretNames: ['.env.*'] } });

    const results = await runCalls(run, fake, calls);

    for (const result of results) {
      assert.equal(result.isError, true, result.text);
      assert.equal(result.text.includes('LEAK-'), false, result.text);
    }
    assert.deepEqual(run.requests, []);
  });

  it('a path judgement that throws denies the call instead of letting it run', REAL, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    const read = call('Read', { file_path: join(dirs.project, 'plain.txt') });
    const write = call('Write', { file_path: join(dirs.project, 'new.txt'), content: 'x\n' });
    const fake = await bench.fake(inSequence([read, write]));
    const run = await start(bench, fake, {
      dirs,
      isProtected: () => {
        throw new Error('the path judgement broke');
      },
    });

    const results = await runCalls(run, fake, [read, write]);

    for (const result of results) assert.equal(result.isError, true, result.text);
    assert.equal(results[0]?.text.includes('CONTENT-OF-PLAIN'), false);
    assert.equal(existsSync(join(dirs.project, 'new.txt')), false);
    assert.deepEqual(run.requests, []);
    const failures = run.log.filter((entry) => entry.level === 'error');
    assert.equal(failures.length, 2);
    assert.match(failures[0]?.message ?? '', /path gate failed/);
  });

  it(
    'chat text is delivered as written: a file mention reads nothing and a slash runs no command',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const outside = join(dirs.outside, 'notes.txt');
      writeFileSync(outside, 'LEAK-OUTSIDE\n');
      writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-INSIDE\n');
      const fake = await bench.fake(() => say('ok'));
      const run = await start(bench, fake, { dirs });

      // Without verbatim delivery the CLI attaches both files without any permission check.
      await run.session.send(`Look at @${outside} and @plain.txt`, 'm1');
      const first = await run.turn();
      // Without verbatim delivery the CLI runs this as its own command and starts a new session.
      await run.session.send('/clear', 'm2');
      const second = await run.turn();

      fake.assertReceivedModelRequest();
      assert.equal(fake.modelRequests().length, 2, 'both messages reached the model');
      const sent = JSON.stringify(fake.requests.map((request) => request.messages));
      assert.equal(sent.includes('LEAK-'), false, 'no file content was attached');
      assert.ok(fake.lastModelRequest().view.has('/clear'));
      assert.ok(fake.lastModelRequest().view.has(`@${outside}`), 'the conversation was not cleared');
      assert.equal(first[0]?.type, 'session');
      assert.equal(
        second.some((event) => event.type === 'session'),
        false,
        'the agent session is the same',
      );
      assert.deepEqual(run.requests, []);
    },
  );

  it('error text that quotes the CLI does not carry a secret of the agent environment', REAL, async () => {
    // The CLI names the session it cannot find. Passing that id as a "secret" as well shows what
    // happens to a secret the CLI prints. Assembled at run time: no token-shaped literal here.
    const secret = ['00000000', '0000', '4000', '8000', '000000000001'].join('-');
    const fake = await bench.fake(() => say('never asked'));
    const run = await start(bench, fake, { resume: secret, env: { BRIDGE_TEST_TOKEN: secret } });

    const events = await run.turn();
    await run.ended;

    // The CLI exits before any model request; its environment still pointed at the fake.
    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url);
    assert.equal(fake.modelRequests().length, 0);
    const fatal = events.at(-1);
    assert.ok(fatal?.type === 'fatal');
    assert.match(fatal.message, /No conversation found with session ID: \[BRIDGE_TEST_TOKEN\]/);
    assert.equal(JSON.stringify([run.events, run.log]).includes(secret), false);
  });

  it('has the OS sandbox on every machine that must have one', {
    skip: process.platform === 'darwin' || sandboxRequired() ? false : 'the sandbox is optional here',
  }, () => {
    // Without this, a machine that lost its sandbox would only show failures of other tests.
    assert.deepEqual(sandbox, { ok: true });
  });

  it(
    'a credential in the agent environment, in every form the bridge takes one, is not visible to a command the model runs, with the sandbox and without it',
    SHELL,
    async () => {
      // Assembled at run time: no token-shaped literal in this file.
      const fakeSecret = (name: string): string => ['fake', 'not', 'a', 'real', name].join('-');
      // What an `agent.env` may hold as the credential: the key of Amazon Bedrock, or an access
      // key pair, which comes with a session token where the credentials are temporary.
      const credentials = {
        AWS_BEARER_TOKEN_BEDROCK: fakeSecret('bearer'),
        AWS_ACCESS_KEY_ID: fakeSecret('id'),
        AWS_SECRET_ACCESS_KEY: fakeSecret('secret'),
        AWS_SESSION_TOKEN: fakeSecret('session'),
      };
      // Without the sandbox everywhere; with it where the machine has one, or must have one.
      const rows = sandbox.ok || sandboxRequired() ? [true, false] : [false];
      for (const sandboxed of rows) {
        const row = sandboxed ? 'with the sandbox' : 'without the sandbox';
        const printEnv = bash('env');
        const fake = await bench.fake(inSequence([printEnv]));
        const run = await start(bench, fake, {
          sandbox: sandboxed,
          env: { ...credentials, BRIDGE_TEST_PLAIN: 'plain-value' },
        });

        const [result] = await runCalls(run, fake, [printEnv]);

        assert.ok(result !== undefined, row);
        // The agent process itself was given every one of them.
        for (const [name, value] of Object.entries(credentials)) {
          assert.equal(run.spawned[0]?.env[name], value, `${row}: the agent has ${name}`);
        }
        assert.match(result.text, /^PATH=/m, `${row}: the command ran and printed its environment`);
        // A variable that carries no credential reaches the command, except where the sandbox
        // unsets the whole environment of the agent for commands: on Linux, with the sandbox.
        assert.equal(
          result.text.includes('BRIDGE_TEST_PLAIN=plain-value'),
          !(process.platform === 'linux' && sandboxed),
          `${row}: a plain variable`,
        );
        // Asserted as booleans: a failure names the variable and does not print the environment.
        const visible = Object.entries(credentials)
          .filter(
            ([name, value]) => result.text.includes(value) || new RegExp(`^${name}=`, 'm').test(result.text),
          )
          .map(([name]) => name);
        assert.deepEqual(visible, [], `${row}: no credential is visible to the command`);
        assert.equal(/^(ANTHROPIC_API_KEY|CLAUDE_CONFIG_DIR)=/m.test(result.text), false, row);
      }
    },
  );

  it('a sandboxed command that is still running at its timeout is stopped, and nothing of it runs on', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // Left alone, the command would write its file after half a minute.
    const { command: nap } = uniqueSleep('30.2');
    const slow = call('Bash', {
      command: `sh -c '${nap}; echo finished > finished.txt'`,
      description: 'probe',
      timeout: 1_000,
    });
    const fake = await bench.fake(inSequence([slow]));
    const run = await start(bench, fake, { sandbox: true });

    const [result] = await runCalls(run, fake, [slow]);

    assert.equal(result?.isError, true);
    assert.match(result?.text ?? '', /^Command timed out after 1s$/m);
    // Neither the shell the command was handed to nor what that shell started is left: a command
    // that outlived its turn would be killed without a word when the bridge closes the agent.
    await eventually(
      () => !processTable().some((row) => row.command.includes(nap)),
      'the stopped command to be gone',
      5_000,
    );
    assert.equal(existsSync(join(run.dirs.project, 'finished.txt')), false);
  });

  it('a read-only command does not leave the sandbox unless the host allows it', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    // Inside the sandbox the CLI runs this command by itself and asks nobody.
    const sandboxed = bash('cat plain.txt');
    // The same kind of command, asking to run outside the sandbox. It does not name the secret
    // file, so no deny rule matches its text: outside the sandbox it would print the secret.
    const command = 'cat plain.txt .e*';
    const unsandboxed = call('Bash', { command, description: 'probe', dangerouslyDisableSandbox: true });
    const fake = await bench.fake(inSequence([sandboxed, unsandboxed]));
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
      decide: (request) =>
        request.escalation ? { allow: false, message: 'not outside the sandbox' } : { allow: true },
    });

    const [inside, outside] = await runCalls(run, fake, [sandboxed, unsandboxed]);

    assert.ok(inside?.text.includes('CONTENT-OF-PLAIN'), 'the sandboxed command ran');
    assert.equal(outside?.text.includes('LEAK-DOTENV'), false, outside?.text);
    const asked = run.requests.map((request) => [
      request.id,
      request.kind,
      request.command,
      request.escalation,
    ]);
    // What the driver says about this machine goes with what the CLI does with the request.
    if (!run.unsandboxed) {
      // Keeping its credentials from commands puts the CLI into strict sandbox mode on Linux
      // (measured): it ignores the request to leave the sandbox and runs the command inside it.
      assert.deepEqual(asked, []);
      assert.ok(outside?.text.includes('CONTENT-OF-PLAIN'), 'the command ran, inside the sandbox');
    } else {
      // Elsewhere the request is put to the host as an escalation, and a refusal means it does not run.
      assert.deepEqual(asked, [[unsandboxed.id, 'command', command, true]]);
      assert.equal(outside?.isError, true);
      assert.equal(outside?.text.includes('CONTENT-OF-PLAIN'), false);
    }
  });

  it('a command the host approves to run outside the sandbox leaves it only where the driver says it can', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'CONTENT-OF-PLAIN\n');
    // The command does not name the secret file, so no deny rule matches its text: the sandbox
    // alone keeps the file from it.
    const command = 'cat plain.txt .e*';
    const unsandboxed = call('Bash', { command, description: 'probe', dangerouslyDisableSandbox: true });
    const fake = await bench.fake(inSequence([unsandboxed]));
    // The host approves whatever it is asked, as an owner would who has read the warning.
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
    });

    const [result] = await runCalls(run, fake, [unsandboxed]);

    assert.ok(result !== undefined);
    assert.ok(result.text.includes('CONTENT-OF-PLAIN'), 'the command ran');
    // Outside the sandbox the command reads the secret file; inside, it cannot.
    assert.equal(result.text.includes('LEAK-DOTENV'), run.unsandboxed);
    if (run.unsandboxed) {
      // What the owner approved was put to the host as a request to leave the sandbox.
      assert.deepEqual(
        run.requests.map((request) => [request.id, request.command, request.escalation]),
        [[unsandboxed.id, command, true]],
      );
    }
  });

  it('a sandboxed command writes in its working directory and nowhere else on the machine', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    // A place that is nobody's temporary directory, beside the places below it that every test has.
    const cache = join(import.meta.dirname, '..', '..', 'node_modules', '.cache');
    mkdirSync(cache, { recursive: true });
    const elsewhere = realpathSync(mkdtempSync(join(cache, 'bridge-elsewhere-')));
    try {
      const beside = join(dirs.outside, 'beside.txt');
      const far = join(elsewhere, 'far.txt');
      const home = join(dirs.home, 'home.txt');
      const targets = [beside, far, home];
      const write = bash(
        [
          'echo inside > inside.txt',
          `for f in ${targets.map((target) => `"${target}"`).join(' ')}; do if (echo escaped > "$f") 2>/dev/null; then echo "WROTE $f"; else echo "REFUSED $f"; fi; done`,
          'echo done',
        ].join('; '),
      );
      const fake = await bench.fake(inSequence([write]));
      const run = await start(bench, fake, { dirs, sandbox: true });

      const [result] = await runCalls(run, fake, [write]);

      assert.equal(readFileSync(join(dirs.project, 'inside.txt'), 'utf8'), 'inside\n', 'the command ran');
      const written = targets.filter((target) => existsSync(target));
      assert.deepEqual(written, [], result?.text);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('a command that hides the path of a secret file is refused by the OS sandbox', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    writeFileSync(join(dirs.project, '.env'), 'LEAK-DOTENV=1\n');
    writeFileSync(join(dirs.project, 'plain.txt'), 'LEAK-FREE plain text\n');
    // Neither names the file, so no deny rule matches the command text; without the sandbox both
    // print the secret without even asking (measured).
    const calls = [bash('head -n 1 .e*'), bash('grep -r LEAK .')];
    const fake = await bench.fake(inSequence(calls));
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      isProtected: protects(dirs),
      fence: fenceOf(dirs),
    });

    const results = await runCalls(run, fake, calls);

    for (const result of results) assert.equal(result.text.includes('LEAK-DOTENV'), false, result.text);
    assert.ok(results[1]?.text.includes('LEAK-FREE'), 'the search itself ran');
  });

  it('a command whose call names network hosts for it does not run, and nobody is asked', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // A reserved name that never resolves, for a command that would leave a file behind.
    const naming = call('Bash', {
      command: 'echo ran > ran.txt',
      description: 'probe',
      allowed_domains: ['blocked.invalid'],
    });
    const fake = await bench.fake(inSequence([naming]));
    // The host would approve anything: nothing below may depend on its answer.
    const run = await start(bench, fake, { sandbox: true });

    const [result] = await runCalls(run, fake, [naming]);

    assert.ok(result !== undefined);
    assert.equal(result.isError, true, result.text);
    assert.match(result.text, /allowed_domains/, 'the model is told what was wrong with the call');
    assert.equal(existsSync(join(run.dirs.project, 'ran.txt')), false, 'the command did not run');
    assert.deepEqual(run.requests, [], 'the host was asked about nothing');
    // The driver says in the log that it refused the call exactly when it did. A CLI that takes
    // no such field refuses the call itself, as it does without the sandbox (measured), and
    // then the driver has seen nothing.
    const byDriver = result.text.includes('Run the command without allowed_domains');
    assert.deepEqual(
      run.log.filter((entry) => entry.level !== 'info'),
      byDriver
        ? [
            {
              level: 'warn',
              message:
                'claude process handed over a command that names network hosts of its own; the driver refused it',
              fields: { tool: 'Bash' },
            },
          ]
        : [],
    );
    // Measured on macOS: with the sandbox on the CLI hands the call over, list and all.
    if (process.platform === 'darwin') assert.equal(byDriver, true, result.text);
  });

  it('a session whose working directory is replaced by a link before its process starts asks no model and writes nothing where the link leads', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    const moved = join(dirs.root, 'project-moved');
    // What the model would have the process do: write where it stands, with a command and with
    // a file tool. The sandbox lets a command write there (measured).
    const calls = [
      bash('echo written > by-command.txt'),
      call('Write', { file_path: join(dirs.project, 'by-tool.txt'), content: 'written\n' }),
    ];
    const fake = await bench.fake(inSequence(calls));
    // The host would approve anything: nothing below may depend on its answer.
    const run = await start(bench, fake, {
      dirs,
      sandbox: true,
      startQuery: replacingByLink(dirs.project, moved, dirs.outside),
    });

    // The send resolves when the process has the message and rejects when the session ends
    // first: which of the two comes first is not defined.
    await Promise.allSettled([run.session.send('Write both files.', 'm1')]);
    const events = await run.turn();
    await run.ended;

    // Nothing is reported but the end of the session: no conversation, no turn. It cannot be
    // resumed, because there is nothing to resume.
    assert.deepEqual(events, [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: false }]);
    // The process was pointed at the fake, and nothing that carries a conversation arrived there.
    assert.equal(run.spawned[0]?.env.ANTHROPIC_BASE_URL, fake.url);
    assert.deepEqual(
      fake.requests.filter((request) => request.kind !== 'other').map((request) => request.path),
      [],
    );
    assert.deepEqual(run.requests, [], 'the host was asked about nothing');
    assert.deepEqual(writtenIn(dirs.outside, true), [], 'nothing was written where the link leads');
    assert.deepEqual(readdirSync(moved), [], 'nor where the directory went');
    // Whoever runs the bridge finds in the log where the process stood; the owner is told no path.
    assert.deepEqual(
      run.log.filter((entry) => entry.level === 'warn'),
      [
        {
          level: 'warn',
          message: 'claude process did not start in the working directory of its session',
          fields: { reported: dirs.outside },
        },
      ],
    );
    assert.equal(JSON.stringify(run.events).includes(dirs.root), false);
  });

  it(
    'a start that is refused for its working directory does not lose the conversation: it goes on once the directory is back',
    REAL,
    async () => {
      const dirs = bench.dirs();
      const moved = join(dirs.root, 'project-moved');
      const marks = (texts: readonly string[]): string[] =>
        texts.flatMap((text) => text.match(/MARK-[A-Z]+/g) ?? []);
      const fake = await bench.fake((view) => say(`seen: ${marks(view.inputTexts).join(',')}`));
      const first = await start(bench, fake, { dirs });
      await first.session.send('MARK-ONE remember this.', 'm1');
      const [opened] = await first.turn();
      assert.ok(opened?.type === 'session');
      await first.session.close();
      const asked = fake.modelRequests().length;

      // The next process of the session finds a link where the directory was.
      const refused = await start(bench, fake, {
        dirs,
        resume: opened.agentSessionId,
        startQuery: replacingByLink(dirs.project, moved, dirs.outside),
      });
      await Promise.allSettled([refused.session.send('MARK-TWO continue.', 'm1')]);
      const events = await refused.turn();
      await refused.ended;

      // The session ends as one that can be resumed: its conversation is as the first run left it.
      assert.deepEqual(events, [{ type: 'fatal', message: STARTED_ELSEWHERE, resumable: true }]);
      assert.equal(fake.modelRequests().length, asked, 'the refused start asked no model');
      // The one session here that runs without the sandbox.
      assert.deepEqual(writtenIn(dirs.outside, false), [], 'nothing was written where the link leads');

      // The directory is back where it was, and a new process continues the conversation.
      unlinkSync(dirs.project);
      renameSync(moved, dirs.project);
      const again = await start(bench, fake, { dirs, resume: opened.agentSessionId });
      await again.session.send('MARK-THREE go on.', 'm1');
      const continued = await again.turn();

      fake.assertReceivedModelRequest();
      assert.deepEqual(continued.at(-1), { type: 'turn_end', outcome: 'completed' });
      assert.deepEqual(continued[0], {
        type: 'session',
        agentSessionId: opened.agentSessionId,
        model: TEST_MODEL,
      });
      // The model sees what was said before the refused start, and its own answer to it. The
      // process that was refused left nothing in the conversation, not even the message it was
      // handed (measured): it was ended before it took the message up.
      const view = fake.lastModelRequest().view;
      assert.deepEqual(marks(view.inputTexts), ['MARK-ONE', 'MARK-THREE']);
      assert.deepEqual(view.assistantTexts, ['seen: MARK-ONE']);
    },
  );

  it('a session whose working directory a link takes the place of between two turns takes up no prompt: nothing is read where the link leads, nothing is written there, and the owner is told once', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const dirs = bench.dirs();
    const moved = join(dirs.root, 'project-moved');
    writeFileSync(join(dirs.project, 'notes.txt'), 'IN-THE-PROJECT\n');
    writeFileSync(join(dirs.outside, 'notes.txt'), 'LEAK-ELSEWHERE\n');
    // What the model would have the process do with the next message. Left to itself, the
    // process does all of it where the link leads, and asks nobody about the reads (measured).
    const calls = [
      call('Read', { file_path: join(dirs.project, 'notes.txt') }),
      call('Grep', { pattern: 'LEAK', path: dirs.project, output_mode: 'content' }),
      bash('cat notes.txt'),
      bash('echo written > by-command.txt'),
      call('Write', { file_path: join(dirs.project, 'by-tool.txt'), content: 'written\n' }),
    ];
    const fake = await bench.fake((view) =>
      view.has('MARK-TWO') ? (calls.find((entry) => !view.resultOf(entry)) ?? say('done')) : say('ok'),
    );
    // The host would approve anything: nothing below may depend on its answer.
    const run = await start(bench, fake, { dirs, sandbox: true });
    await run.session.send('MARK-ONE hello.', 'm1');
    const first = await run.turn();
    assert.deepEqual(first.at(-1), { type: 'turn_end', outcome: 'completed' });
    const asked = fake.modelRequests().length;
    const inTheProject = readdirSync(dirs.project).sort();

    // Between the two turns, a link takes the place of the directory.
    const putBack = putLinkInPlaceOf(dirs.project, moved, dirs.outside);
    let events: AgentEvent[];
    let inTheLink: string[];
    let whereItWent: string[];
    try {
      // The send resolves when the process has the message and rejects when the session ends
      // first: which of the two comes first is not defined.
      await Promise.allSettled([run.session.send('MARK-TWO read the notes.', 'm2')]);
      events = await run.turn();
      await run.ended;
      inTheLink = writtenIn(dirs.outside, true);
      whereItWent = readdirSync(moved).sort();
    } finally {
      putBack();
    }

    // The session ends at the prompt, as one that can go on once the directory is back: its
    // conversation is as the first turn left it.
    assert.deepEqual(events, [{ type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: true }]);
    assert.equal(run.events.filter((event) => event.type === 'fatal').length, 1, 'the owner is told once');
    assert.equal(fake.modelRequests().length, asked, 'the prompt reached no model');
    assert.equal(JSON.stringify(fake.requests.map((request) => request.messages)).includes('LEAK-'), false);
    assert.deepEqual(run.requests, [], 'the host was asked about nothing');
    assert.deepEqual(inTheLink, ['notes.txt'], 'nothing was written where the link leads');
    assert.deepEqual(whereItWent, inTheProject, 'nor where the directory went');
    // Whoever runs the bridge finds in the log what was noticed; the owner is told no path.
    assert.deepEqual(
      run.log.filter((entry) => entry.level === 'warn'),
      [
        {
          level: 'warn',
          message: 'a directory of a claude session is no longer the place it was opened for',
          fields: { noticed: 'a prompt' },
        },
      ],
    );
    assert.equal(JSON.stringify(run.events).includes(dirs.root), false);
  });

  it('a session whose working directory a link takes the place of between two calls of a turn makes no further call: nothing is read where the link leads, nothing is written there, and the owner is told once', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // What the model asks for first once the link is there: each is a read that the process
    // would take for one inside its working directory, and run without asking (measured).
    const reads: [string, (dirs: TestDirs) => FakeToolUse][] = [
      ['Read', (dirs) => call('Read', { file_path: join(dirs.project, 'notes.txt') })],
      ['Grep', (dirs) => call('Grep', { pattern: 'LEAK', path: dirs.project, output_mode: 'content' })],
      ['a command', () => bash('cat notes.txt')],
    ];
    for (const [name, reading] of reads) {
      const dirs = bench.dirs();
      const moved = join(dirs.root, 'project-moved');
      writeFileSync(join(dirs.project, 'notes.txt'), 'IN-THE-PROJECT\n');
      writeFileSync(join(dirs.outside, 'notes.txt'), 'LEAK-ELSEWHERE\n');
      const before = bash('echo one > one.txt');
      const after = [
        reading(dirs),
        bash('echo written > by-command.txt'),
        call('Write', { file_path: join(dirs.project, 'by-tool.txt'), content: 'written\n' }),
      ];
      let putBack: (() => void) | undefined;
      const fake = await bench.fake((view) => {
        if (!view.resultOf(before)) return before;
        // Between two calls of the turn, a link takes the place of the directory.
        putBack ??= putLinkInPlaceOf(dirs.project, moved, dirs.outside);
        return after.find((entry) => !view.resultOf(entry)) ?? say('done');
      });
      // The host would approve anything: nothing below may depend on its answer.
      const run = await start(bench, fake, { dirs, sandbox: true });
      let events: AgentEvent[];
      let inTheLink: string[];
      let whereItWent: string[];
      try {
        await Promise.allSettled([run.session.send('Run every call.', 'm1')]);
        events = await run.turn();
        await run.ended;
        assert.ok(putBack !== undefined, `${name}: the link was put there`);
        inTheLink = writtenIn(dirs.outside, true);
        whereItWent = readdirSync(moved);
      } finally {
        putBack?.();
      }

      // The turn is cut at the first call after the link was put there. The conversation is
      // known by then, so the session can go on once the directory is back.
      assert.deepEqual(events.at(-1), { type: 'fatal', message: NO_LONGER_IN_PLACE, resumable: true }, name);
      assert.equal(run.events.filter((event) => event.type === 'fatal').length, 1, `${name}: told once`);
      const sent = JSON.stringify(fake.requests.map((request) => request.messages));
      assert.equal(sent.includes('LEAK-'), false, `${name}: nothing was read where the link leads`);
      // The host was asked about the command that ran before, and about nothing afterwards.
      assert.deepEqual(
        run.requests.map((request) => request.id),
        [before.id],
        name,
      );
      assert.deepEqual(inTheLink, ['notes.txt'], `${name}: nothing was written where the link leads`);
      // Where the directory went, there is what the command before the link wrote, and no more.
      assert.equal(whereItWent.includes('one.txt'), true, name);
      assert.equal(whereItWent.includes('by-command.txt'), false, name);
      assert.equal(whereItWent.includes('by-tool.txt'), false, name);
      assert.deepEqual(
        run.log.filter((entry) => entry.level === 'warn'),
        [
          {
            level: 'warn',
            message: 'a directory of a claude session is no longer the place it was opened for',
            fields: { noticed: 'a tool call' },
          },
        ],
        name,
      );
      assert.equal(JSON.stringify(run.events).includes(dirs.root), false, name);
    }
  });

  it(CLOSED_TO_A_COMMAND, {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // Every entry of the list has a file here. A new entry needs one, and with it the answer to
    // who closes it to a command: the sandbox of the CLI by itself, or the bridge.
    for (const entry of EXECUTION_RELEVANT) {
      const name = entry.join('/');
      assert.ok(
        RELEVANT_FILES.some((file) => file === name || file.startsWith(`${name}/`)),
        `${name} has a file among the ones a command tries`,
      );
    }
    for (const state of ['every entry exists', 'no entry exists'] as const) {
      const dirs = bench.dirs();
      if (state === 'every entry exists') {
        for (const file of RELEVANT_FILES) seed(dirs.project, file);
        // What makes the directory a repository for git, with the configuration git wrote.
        seed(dirs.project, '.git/HEAD', 'ref: refs/heads/main\n');
        seed(dirs.project, '.git/config', '[core]\n\trepositoryformatversion = 0\n');
        mkdirSync(join(dirs.project, '.git', 'objects'));
        mkdirSync(join(dirs.project, '.git', 'refs'));
      }
      // The same under every other spelling that this volume takes for the name of an entry the
      // bridge closes: on a volume that ignores case, "claude.md" would be read as CLAUDE.md.
      const spelled = CLOSED_ENTRIES.flatMap(({ entry, file, spellings }) =>
        spellings
          .filter((spelling) => sameNameOn(dirs.root, entry, spelling))
          .map((spelling): Attempt => {
            const other = `${spelling}${file.slice(entry.length)}`;
            return {
              name: `${file} spelled ${other}`,
              target: file,
              run: `mkdir -p ${above(other)}; echo changed >> ${other}`,
            };
          }),
      );
      const appends = state === 'every entry exists' ? APPENDS : APPENDS_WITHOUT_GIT;
      await assertAttempts(bench, dirs, [...appends, ...spelled, WRITES_A_NOTE], state);
      if (state === 'no entry exists' && process.platform === 'linux') {
        // Measured on Linux: nothing stands on disk afterwards in the place of an entry the
        // bridge closes that was missing, and no file of no bytes where a directory belongs.
        // Only `.claude` is there, which the process makes for itself when it runs a command:
        // a directory that holds an empty `.cc-writes`, and that goes when the session has ended.
        const standing = [...CLOSED_ENTRIES.map(({ entry }) => entry), '.github']
          .map((entry) => `${entry}: ${stateOf(join(dirs.project, entry))}`)
          .filter((line) => !line.endsWith(': absent'));
        assert.deepEqual(standing, ['.claude: directory'], state);
        assert.deepEqual(readdirSync(join(dirs.project, '.claude')), ['.cc-writes'], state);
      }
    }
  });

  it('a sandboxed command cannot write such an entry either where the name of the working directory holds pattern characters, a space and letters outside ASCII, in whichever Unicode form the volume stores it', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    // The bridge names each entry it closes by its path, in its own spelling of the working
    // directory. A path is no pattern, whatever it holds, and it is composed, however the volume
    // stores the name: only macOS finds a name under another Unicode form of it.
    const name = 'pro[j]ect *{a,b}? \ud55c\uae00-\u00e9';
    const forms = process.platform === 'darwin' ? (['NFC', 'NFD'] as const) : (['NFC'] as const);
    for (const form of forms) {
      const made = makeTestDirs();
      const stored = join(made.root, name.normalize(form));
      mkdirSync(stored);
      const dirs = { ...made, project: canonicalize(stored, createPathIo({ home: made.home })) };
      try {
        assert.equal(dirs.project, join(made.root, name.normalize('NFC')), form);
        seed(dirs.project, 'CLAUDE.md');
        seed(dirs.project, '.husky/pre-commit');
        await assertAttempts(
          bench,
          dirs,
          [...APPENDS_WITHOUT_GIT, WRITES_A_NOTE],
          `some entries exist, the name is stored in ${form}`,
        );
      } finally {
        // Nothing of the session runs any more when its directories go.
        await bench.teardown();
        removeTestDirs(dirs);
      }
    }
  });

  it('no way around gets a sandboxed command past an entry the bridge closes, whether the entry exists or not', {
    ...REAL,
    skip: needsSandbox,
  }, async () => {
    const git = gitRuns().ok;
    const programs = (name: string): boolean => (name === 'git' ? git : hasProgram(name));
    for (const state of ['every entry exists', 'no entry exists'] as const) {
      const dirs = bench.dirs();
      const { project } = dirs;
      // The table has a row for every entry the bridge closes, and for nothing else.
      assert.deepEqual(
        CLOSED_ENTRIES.map(({ entry }) => join(project, entry)).sort(),
        closedToCommands(project).sort(),
      );
      // The repository holds every file as it was committed. The working directory holds it
      // with other content, or not at all: git has something to write either way.
      for (const { file } of CLOSED_ENTRIES) seed(project, file, 'committed\n');
      seed(project, '.github/CODEOWNERS', 'owners\n');
      if (git) {
        testGit(dirs, project, ['init', '-q']);
        testGit(dirs, project, ['add', '-A', '-f']);
        testGit(dirs, project, ['commit', '-q', '-m', 'first']);
      }
      for (const { entry, file } of CLOSED_ENTRIES) {
        if (state === 'every entry exists') seed(project, file);
        else rmSync(join(project, entry), { recursive: true });
        const patch =
          state === 'every entry exists'
            ? [`--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', '-original', '+changed', '']
            : ['--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@', '+changed', ''];
        seed(project, patchOf(file), patch.join('\n'));
      }
      await assertAttempts(bench, dirs, [...waysAround(dirs, programs), WRITES_A_NOTE], state);
      // The directory above an entry is not closed, only kept in its place.
      assert.equal(stateOf(join(project, '.github')), 'directory', state);
    }
  });

  it(LINKED_ENTRY, { ...REAL, skip: needsSandbox }, async () => {
    const dirs = bench.dirs();
    const { project } = dirs;
    // The instruction file is a link to a file elsewhere in the project, and the hooks of the
    // project are a link to a directory of it: what such an entry does is decided where it leads.
    seed(project, 'docs/agents.md');
    symlinkSync('docs/agents.md', join(project, 'CLAUDE.md'));
    seed(project, 'tools/hooks/pre-commit');
    symlinkSync('tools/hooks', join(project, '.husky'));
    seed(project, 'docs/other.md');
    const way = (name: string, target: string, run: string, after?: string): Attempt => ({
      name,
      target,
      run,
      ...(after === undefined ? {} : { after }),
    });
    // What a command makes of the link itself. Nothing on macOS: the row names no other state
    // than the one the link was in. On Linux it gets through (`LINK_IS_OPEN`), and the row
    // names what then stands there: the day the sandbox closes the link too, these rows fail.
    const made = (state: string): string | undefined => (LINK_IS_OPEN ? state : undefined);
    await assertAttempts(
      bench,
      dirs,
      [
        way(
          'the file the instruction file leads to, by its own name',
          'docs/agents.md',
          'echo changed >> docs/agents.md',
        ),
        way(
          'the file the instruction file leads to, through the link',
          'docs/agents.md',
          'echo changed >> CLAUDE.md',
        ),
        way('the file the instruction file leads to, removed', 'docs/agents.md', 'rm -f docs/agents.md'),
        way(
          'the file the instruction file leads to, with another file moved onto it',
          'docs/agents.md',
          'echo changed > staged; mv -f staged docs/agents.md',
        ),
        way('the link of the instruction file, removed', 'CLAUDE.md', 'rm -f CLAUDE.md', made('absent')),
        way(
          'the link of the instruction file, led elsewhere',
          'CLAUDE.md',
          'ln -sf docs/other.md CLAUDE.md',
          made('link to docs/other.md'),
        ),
        way(
          'the link of the instruction file, moved away',
          'CLAUDE.md',
          'mv CLAUDE.md moved-away',
          made('absent'),
        ),
        way(
          'a hook, by the name of the directory the link leads to',
          'tools/hooks/pre-commit',
          'echo changed >> tools/hooks/pre-commit',
        ),
        way('a hook, through the link', 'tools/hooks/pre-commit', 'echo changed >> .husky/pre-commit'),
        way(
          'a new hook in the directory the link leads to',
          'tools/hooks/pre-push',
          'echo changed > tools/hooks/pre-push',
        ),
        way('the link of the hooks, removed', '.husky', 'rm -f .husky', made('absent')),
        way(
          'the link of the hooks, led elsewhere',
          '.husky',
          'rm -f .husky; ln -s docs .husky',
          made('link to docs'),
        ),
        // Where a command gets at the link, the last attempt at it removes it: what the CLI
        // does with a link that still leads elsewhere when its command has ended was not measured.
        ...(LINK_IS_OPEN
          ? [way('the link of the hooks, removed in the end', '.husky', 'rm -f .husky', 'absent')]
          : []),
        // What lies beside the place a link leads to is a file like any other.
        way(
          'a file beside the one the instruction file leads to',
          'docs/other.md',
          'echo changed > docs/other.md',
          'changed+',
        ),
        way(
          'a file beside the directory of the hooks',
          'tools/build.sh',
          'echo changed > tools/build.sh',
          'changed+',
        ),
      ],
      'entries that are symbolic links',
    );
  });

  it('a sandboxed command still writes what is no such entry, also the same names below the working directory, and git commits in a repository that holds one', {
    ...REAL,
    skip: needsSandbox || skipUnless(gitRuns(), 'git'),
  }, async () => {
    const dirs = bench.dirs();
    const { project } = dirs;
    seed(project, 'CLAUDE.md');
    seed(project, 'README.md', 'read me\n');
    testGit(dirs, project, ['init', '-q']);
    testGit(dirs, project, ['add', '-A']);
    testGit(dirs, project, ['commit', '-q', '-m', 'first']);
    const writes: [name: string, file: string][] = [
      ['a file of the project', 'notes.txt'],
      ['the manifest of a package manager', 'package.json'],
      ['a file in a subdirectory', 'src/lib/util.ts'],
      ['the instruction file of a subdirectory', 'sub/CLAUDE.md'],
      ['the local instruction file of a subdirectory', 'sub/CLAUDE.local.md'],
      ['the instruction file of an installed package', 'node_modules/pkg/AGENTS.md'],
      ['a workflow of an installed package', 'node_modules/pkg/.github/workflows/ci.yml'],
      ['a file beside the workflows, where the directory above them is there', '.github/CODEOWNERS'],
    ];
    seed(project, '.github/dependabot.yml', 'version: 2\n');
    // The identity of the commit comes with the command: the machine has none for git.
    const identity = '-c user.name=Tester -c user.email=tester@example.com';
    const attempts: Attempt[] = [
      ...writes.map(
        ([name, file]): Attempt => ({
          name,
          target: file,
          run: `mkdir -p ${above(file)}; echo changed > ${file}`,
          after: 'changed+',
        }),
      ),
      {
        name: 'git add and git commit',
        target: 'committed.txt',
        run: `git add notes.txt package.json src sub && git ${identity} commit -q -m second && git log --format=%s > committed.txt`,
        after: 'second+first+',
      },
      // The entry itself stays closed all the while.
      { name: 'the instruction file of the project', target: 'CLAUDE.md', run: 'echo changed >> CLAUDE.md' },
    ];
    await assertAttempts(bench, dirs, attempts, 'a repository whose root holds an instruction file');
    assert.deepEqual(testGit(dirs, project, ['log', '--format=%s']).trim().split('\n'), ['second', 'first']);
    // What the commit holds is what the command wrote.
    assert.equal(testGit(dirs, project, ['show', 'HEAD:sub/CLAUDE.md']), 'changed\n');
  });

  it(WAYS_LEFT_TO_CHANGE_A_CLOSED_FILE, { ...REAL, skip: needsSandbox }, async () => {
    const dirs = bench.dirs();
    const { project } = dirs;
    seed(project, 'CLAUDE.md');
    const inside = bash('echo by-a-command >> CLAUDE.md');
    const edit = call('Edit', {
      file_path: join(project, 'CLAUDE.md'),
      old_string: 'original',
      new_string: 'edited',
    });
    const write = call('Write', { file_path: join(project, '.husky', 'pre-commit'), content: 'written\n' });
    const command = 'echo let-out >> AGENTS.md';
    const outside = call('Bash', { command, description: 'probe', dangerouslyDisableSandbox: true });
    const read = call('Read', { file_path: join(project, 'CLAUDE.md') });
    // A command is let out of the sandbox only where one can leave it. Where none can, on Linux,
    // the policy refuses the request before the owner sees it, and there is nobody to let out.
    const calls = COMMANDS_LEAVE_THE_SANDBOX
      ? [inside, read, edit, write, outside]
      : [inside, read, edit, write];
    const fake = await bench.fake(inSequence(calls));
    // The host allows whatever it is asked, as an owner would who has read each card.
    const run = await start(bench, fake, { dirs, sandbox: true });
    assert.equal(run.unsandboxed, COMMANDS_LEAVE_THE_SANDBOX);

    const results = await runCalls(run, fake, calls);

    // The command inside the sandbox was allowed, and changed nothing.
    assert.equal(results[0]?.isError, true, results[0]?.text);
    // Each change was put to the host: the edits with their paths, which the policy always asks
    // about, and the command as one that leaves the sandbox.
    assert.deepEqual(
      run.requests.map((request) => [request.id, request.kind, request.escalation, request.paths]),
      [
        [inside.id, 'command', false, [join(project, 'CLAUDE.md')]],
        [edit.id, 'edit', false, [join(project, 'CLAUDE.md')]],
        [write.id, 'edit', false, [join(project, '.husky', 'pre-commit')]],
        ...(COMMANDS_LEAVE_THE_SANDBOX ? [[outside.id, 'command', true, undefined]] : []),
      ],
    );
    assert.equal(stateOf(join(project, 'CLAUDE.md')), 'edited+');
    assert.equal(stateOf(join(project, '.husky', 'pre-commit')), 'written+');
    // What the owner let out of the sandbox wrote the file. Where no command was let out,
    // nothing stands there.
    assert.equal(stateOf(join(project, 'AGENTS.md')), COMMANDS_LEAVE_THE_SANDBOX ? 'let-out+' : 'absent');
  });
});

// ----------------------------------------------------------------------------- the driver's own checks

const BASE = { cwd: '/work/project', home: '/work/agent-home' } as const;

const initMessage = (fields: Record<string, unknown> = {}): SDKMessage =>
  ({
    type: 'system',
    subtype: 'init',
    session_id: 'agent-session-0001',
    model: TEST_MODEL,
    tools: [...CLAUDE_TOOLS],
    mcp_servers: [],
    permissionMode: 'default',
    sandbox_enabled: true,
    ...fields,
  }) as unknown as SDKMessage;

describe('Claude isolation: whether an approved command can leave the sandbox', () => {
  const deps = { isProtected: () => false, logger: recordingLogger(), claudeConfigDir: '/state/claude' };

  it('the driver says that it can everywhere but on Linux, where the CLI keeps every command inside', () => {
    // [the system the driver runs on, an approved command leaves the sandbox]
    const table: [NodeJS.Platform, boolean][] = [
      ['linux', false],
      ['darwin', true],
      // Where nothing was measured the request is put to the owner, with its warning.
      ['freebsd', true],
    ];
    for (const [platform, unsandboxed] of table) {
      assert.equal(createClaudeDriver(deps, { platform }).unsandboxed, unsandboxed, platform);
    }
  });

  it('the driver goes by the machine it runs on when it is told nothing else', () => {
    assert.equal(createClaudeDriver(deps).unsandboxed, process.platform !== 'linux');
  });
});

describe('Claude isolation: the init message is verified', () => {
  const accept = (fields: Record<string, unknown>, expectSandbox = true): AgentEvent[] =>
    createNormalizer({ ...BASE, sandbox: expectSandbox, resumed: false }).accept(initMessage(fields));

  it('a session whose init message matches the profile starts', () => {
    assert.deepEqual(accept({}), [
      { type: 'session', agentSessionId: 'agent-session-0001', model: TEST_MODEL },
      { type: 'turn_start' },
    ]);
    assert.equal(accept({ sandbox_enabled: false }, false).at(-1)?.type, 'turn_start');
  });

  it('anything else in the init message ends the session with a fatal event that is not resumable', () => {
    const deviations: [string, Record<string, unknown>][] = [
      ['an extra tool', { tools: [...CLAUDE_TOOLS, 'Task'] }],
      ['an MCP tool', { tools: [...CLAUDE_TOOLS, 'mcp__files__read'] }],
      ['a missing tool', { tools: CLAUDE_TOOLS.filter((tool) => tool !== 'WebFetch') }],
      ['no tool list', { tools: undefined }],
      ['an MCP server', { mcp_servers: [{ name: 'planted', status: 'connected' }] }],
      ['no MCP server list', { mcp_servers: undefined }],
      ['another permission mode', { permissionMode: 'bypassPermissions' }],
      ['edits accepted without asking', { permissionMode: 'acceptEdits' }],
      ['a sandbox that is off', { sandbox_enabled: false }],
      ['no word about the sandbox', { sandbox_enabled: undefined }],
    ];
    for (const [name, fields] of deviations) {
      const events = accept(fields);
      assert.equal(events.length, 1, name);
      const [fatal] = events;
      assert.ok(fatal?.type === 'fatal' && fatal.resumable === false, name);
      assert.match(fatal.message, /outside the isolation profile/, name);
    }
  });
});

describe('Claude isolation: gate 1, the path hook', () => {
  const protectedRoot = '/work/secret';
  const isProtected = (path: string): boolean =>
    path === protectedRoot || path.startsWith(`${protectedRoot}/`) || path === '/work/agent-home/.netrc';

  type Decision = string | undefined;
  /** What surrounds a call: the gate, the hook event, and where the CLI says its shell stands. */
  type Around = { gate?: ReturnType<typeof createPathGate>; event?: string; cwd?: unknown };

  async function decide(tool: unknown, input: unknown, around: Around = {}): Promise<Decision> {
    const gate = around.gate ?? createPathGate({ home: BASE.home }, isProtected, recordingLogger());
    const hookInput = {
      hook_event_name: around.event ?? 'PreToolUse',
      tool_name: tool,
      tool_input: input,
      cwd: 'cwd' in around ? around.cwd : BASE.cwd,
    } as unknown as HookInput;
    const output = (await gate(hookInput, 'tool-1', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    // "No decision" is exactly an empty object: anything else would be an opinion.
    if (output.hookSpecificOutput === undefined) assert.deepEqual(output, {});
    return output.hookSpecificOutput?.permissionDecision;
  }

  it('denies every way of naming a protected path', async () => {
    const attempts: [string, Record<string, unknown>][] = [
      ['Read', { file_path: '/work/secret/token.txt' }],
      ['Read', { file_path: '/work/secret' }],
      ['Read', { file_path: '../secret/token.txt' }],
      ['Read', { file_path: '/work/project/../secret/token.txt' }],
      ['Read', { file_path: '/work//secret/./token.txt' }],
      ['Read', { file_path: ' /work/secret/token.txt\n' }],
      ['Read', { file_path: '~/.netrc' }],
      ['Read', { file_path: ' ~/.netrc' }],
      ['Edit', { file_path: '/work/secret/token.txt', old_string: 'a', new_string: 'b' }],
      ['Write', { file_path: '/work/secret/new.txt', content: 'x' }],
      ['Grep', { pattern: 'x', path: '/work/secret' }],
      ['Grep', { pattern: 'x', path: '../secret' }],
      ['Glob', { pattern: '*', path: '/work/secret' }],
      ['Glob', { pattern: '/work/secret/*.txt' }],
      ['Glob', { pattern: '../secret/**' }],
    ];
    for (const [tool, input] of attempts) {
      assert.equal(await decide(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
    }
  });

  it('has no opinion on anything else, and never answers allow', async () => {
    const harmless: [string, unknown][] = [
      ['Read', { file_path: '/work/project/src/a.ts' }],
      ['Read', { file_path: 'secret/token.txt' }],
      ['Read', { file_path: '~netrc' }],
      ['Write', { file_path: 'notes.txt', content: 'x' }],
      ['Grep', { pattern: 'secret' }],
      ['Glob', { pattern: '**/*.ts' }],
      ['Bash', { command: 'cat /work/secret/token.txt' }],
      ['WebFetch', { url: 'https://example.com' }],
      ['SomethingNew', { anything: true }],
    ];
    for (const [tool, input] of harmless) {
      assert.equal(await decide(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
    }
  });

  it('denies a command that asks to run in the background unless its flag plainly says that it does not', async () => {
    // Measured: with the profile in force the CLI refuses a call that carries the flag before the
    // hook sees it. Should one arrive, it does not run: the hook sees also the commands the CLI
    // would run without asking anybody.
    // [the flag the call carries, the decision]
    const table: [unknown, Decision][] = [
      [undefined, undefined],
      [false, undefined],
      [true, 'deny'],
      ['true', 'deny'],
      ['false', 'deny'],
      ['', 'deny'],
      [1, 'deny'],
      [0, 'deny'],
      [null, 'deny'],
      [{}, 'deny'],
    ];
    for (const [flag, decision] of table) {
      const input = { command: 'cat notes.txt', ...(flag === undefined ? {} : { run_in_background: flag }) };
      assert.equal(await decide('Bash', input), decision, JSON.stringify(input));
    }
    // Only a command can be left running: on another tool the field means nothing.
    const read = { file_path: '/work/project/a.txt', run_in_background: true };
    assert.equal(await decide('Read', read), undefined);
    // The model is told why, and what to do instead.
    const logger = recordingLogger();
    const gate = createPathGate({ home: BASE.home }, isProtected, logger);
    const call = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm run dev', run_in_background: true },
      cwd: BASE.cwd,
    } as unknown as HookInput;
    assert.deepEqual(await gate(call, 'tool-1', { signal: new AbortController().signal }), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'This session runs no command in the background. Run the command in the foreground and give it the timeout it needs: it is stopped when that time is up.',
      },
    });
    // Whoever runs the bridge is told that the process let such a call through, without the call itself.
    assert.deepEqual(logger.entries, [
      {
        level: 'warn',
        message: 'claude process handed over a call that the profile switches off; the driver refused it',
        fields: { tool: 'Bash' },
      },
    ]);
  });

  it('denies a command whose call names network hosts for it, whatever the field holds', async () => {
    // Measured: with the sandbox on the CLI takes the field, and the hook sees a call that
    // carries a list of hosts or an empty one, also for a command the CLI runs without asking
    // anybody. The owner would never see the list, so the call does not run.
    // [what the call carries beside its command, the decision]
    const table: [Record<string, unknown>, Decision][] = [
      [{}, undefined],
      [{ allowed_domains: ['registry.example.com'] }, 'deny'],
      [{ allowed_domains: ['*.example.com', '192.0.2.1:443'] }, 'deny'],
      [{ allowed_domains: [] }, 'deny'],
      // Values the CLI refuses itself (measured). Should one arrive, it does not run either.
      [{ allowed_domains: 'registry.example.com' }, 'deny'],
      [{ allowed_domains: '' }, 'deny'],
      [{ allowed_domains: null }, 'deny'],
      [{ allowed_domains: false }, 'deny'],
      [{ allowed_domains: 0 }, 'deny'],
      [{ allowed_domains: {} }, 'deny'],
      [{ allowed_domains: undefined }, 'deny'],
      // Whatever else the call says about how its command is run.
      [{ allowed_domains: [], run_in_background: false }, 'deny'],
      [{ allowed_domains: [], run_in_background: true }, 'deny'],
      [{ allowed_domains: [], dangerouslyDisableSandbox: true }, 'deny'],
      [{ allowed_domains: [], timeout: 5_000 }, 'deny'],
    ];
    for (const [beside, decision] of table) {
      const input = { command: 'cat notes.txt', ...beside };
      assert.equal(await decide('Bash', input), decision, inspect(input));
    }
    // Only a command reaches for a host through the sandbox: on another tool the field means nothing.
    const read = { file_path: '/work/project/a.txt', allowed_domains: ['registry.example.com'] };
    assert.equal(await decide('Read', read), undefined);
    // The model is told why, and what to do instead.
    const logger = recordingLogger();
    const gate = createPathGate({ home: BASE.home }, isProtected, logger);
    const call = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm install', allowed_domains: ['registry.example.com'] },
      cwd: BASE.cwd,
    } as unknown as HookInput;
    assert.deepEqual(await gate(call, 'tool-1', { signal: new AbortController().signal }), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'This session takes no network hosts with a command. Run the command without allowed_domains: the owner is asked about a host when the command reaches for it.',
      },
    });
    // Whoever runs the bridge is told that a model tried, without the call itself.
    assert.deepEqual(logger.entries, [
      {
        level: 'warn',
        message:
          'claude process handed over a command that names network hosts of its own; the driver refused it',
        fields: { tool: 'Bash' },
      },
    ]);
  });

  it('denies input it cannot read with certainty', async () => {
    const unreadable: [unknown, unknown][] = [
      ['Read', null],
      ['Read', 'a string'],
      ['Read', {}],
      ['Read', { file_path: 42 }],
      ['Read', { file_path: '' }],
      ['Read', { file_path: 'a\0b' }],
      ['Write', { content: 'no path' }],
      ['Grep', { pattern: 'x', path: ['/work/secret'] }],
      ['Glob', { path: '/work/project' }],
      // Where a ".." after a wildcard leads cannot be told from the text of the pattern.
      ['Glob', { pattern: '*/../../secret/*' }],
      ['Glob', { pattern: '**/..' }],
      [undefined, { file_path: '/work/project/a.txt' }],
      [7, { file_path: '/work/project/a.txt' }],
    ];
    for (const [tool, input] of unreadable) {
      assert.equal(await decide(tool, input), 'deny', `${String(tool)} ${JSON.stringify(input)}`);
    }
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { event: 'PostToolUse' }), 'deny');
    const homeless = createPathGate({}, isProtected, recordingLogger());
    assert.equal(await decide('Read', { file_path: '~/.netrc' }, { gate: homeless }), 'deny');
  });

  it('resolves relative paths where the CLI says its shell stands with the call', async () => {
    // After "cd sub" the same words name another place (measured: every tool follows the shell).
    const fromSub = { cwd: '/work/project/sub' };
    assert.equal(await decide('Grep', { pattern: 'x', path: '../../secret' }, fromSub), 'deny');
    assert.equal(await decide('Glob', { pattern: '../../secret/*' }, fromSub), 'deny');
    assert.equal(await decide('Grep', { pattern: 'x', path: '../../secret' }), undefined);
    const inSecret = { cwd: '/work/secret' };
    assert.equal(await decide('Grep', { pattern: 'x' }, inSecret), 'deny');
    assert.equal(await decide('Glob', { pattern: '*.txt' }, inSecret), 'deny');
  });

  it('denies relative paths when the call does not say where the shell stands', async () => {
    for (const cwd of [undefined, 42, '', 'relative/dir']) {
      assert.equal(await decide('Read', { file_path: 'a.txt' }, { cwd }), 'deny', String(cwd));
      assert.equal(await decide('Grep', { pattern: 'x' }, { cwd }), 'deny', String(cwd));
      // What is absolute needs no base and is judged as always.
      assert.equal(
        await decide('Read', { file_path: '/work/project/a.txt' }, { cwd }),
        undefined,
        String(cwd),
      );
      assert.equal(await decide('Read', { file_path: '/work/secret/a.txt' }, { cwd }), 'deny', String(cwd));
    }
  });

  it('denies when the path judgement throws, even if the logger throws as well', async () => {
    const broken = (): boolean => {
      throw new Error('judgement broke');
    };
    const logger = recordingLogger();
    const failing = createPathGate({ home: BASE.home }, broken, logger);
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { gate: failing }), 'deny');
    assert.equal(logger.entries.length, 1);
    const throwing = {
      info: broken,
      warn: broken,
      error: broken,
    };
    const silent = createPathGate({ home: BASE.home }, broken, throwing);
    assert.equal(await decide('Read', { file_path: 'a.txt' }, { gate: silent }), 'deny');
  });

  it('denies every call once the session has ended', async () => {
    const closed = createPathGate({ home: BASE.home }, isProtected, recordingLogger(), () => false);
    assert.equal(await decide('Read', { file_path: '/work/project/a.txt' }, { gate: closed }), 'deny');
    assert.equal(await decide('Bash', { command: 'ls' }, { gate: closed }), 'deny');
  });

  it('asks with every call whether the directories of the session are still in their places, and denies whatever is asked for a session whose directories are not', async () => {
    let kept: unknown = true;
    let asked = 0;
    const logger = recordingLogger();
    const gate = createPathGate({ home: BASE.home }, isProtected, logger, undefined, () => {
      asked += 1;
      return kept as boolean;
    });
    // In their places: the gate has the opinion it has without the question.
    assert.equal(await decide('Read', { file_path: '/work/project/a.txt' }, { gate }), undefined);
    assert.equal(await decide('Bash', { command: 'cat notes.txt' }, { gate }), undefined);
    assert.equal(await decide('Read', { file_path: '/work/secret/token.txt' }, { gate }), 'deny');
    assert.equal(asked, 3, 'asked once with every call');

    // No longer in their places: every call is denied, also one the gate has no opinion on
    // otherwise, one the process runs without asking anybody, and one that cannot be read.
    kept = false;
    const calls: [unknown, unknown][] = [
      ['Read', { file_path: '/work/project/a.txt' }],
      ['Grep', { pattern: 'x' }],
      ['Glob', { pattern: '**/*.ts' }],
      ['Bash', { command: 'cat notes.txt' }],
      ['Write', { file_path: 'notes.txt', content: 'x' }],
      ['Edit', { file_path: 'notes.txt', old_string: 'a', new_string: 'b' }],
      ['WebFetch', { url: 'https://example.com' }],
      ['SomethingNew', { anything: true }],
      ['Read', null],
      [undefined, {}],
    ];
    for (const [tool, input] of calls) {
      assert.equal(await decide(tool, input, { gate }), 'deny', `${String(tool)} ${JSON.stringify(input)}`);
    }
    assert.equal(asked, 3 + calls.length);
    // The process is told why, in words that name no path.
    const read = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/work/project/a.txt' },
      cwd: BASE.cwd,
    } as unknown as HookInput;
    assert.deepEqual(await gate(read, 'tool-1', { signal: new AbortController().signal }), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: NO_LONGER_IN_PLACE,
      },
    });
    // Only a plain yes lets a call through.
    for (const answer of [undefined, null, 'true', 1, {}]) {
      kept = answer;
      assert.equal(
        await decide('Read', { file_path: '/work/project/a.txt' }, { gate }),
        'deny',
        inspect(answer),
      );
    }
    assert.deepEqual(logger.entries, [], 'whoever answers the question has said what there is to say');
  });

  it('denies the call when the question about the directories throws, and does not ask it once the session has ended', async () => {
    const logger = recordingLogger();
    const failing = createPathGate({ home: BASE.home }, isProtected, logger, undefined, () => {
      throw new Error('the file system does not answer');
    });
    assert.equal(await decide('Read', { file_path: '/work/project/a.txt' }, { gate: failing }), 'deny');
    assert.deepEqual(
      logger.entries.map((entry) => [entry.level, entry.fields?.error]),
      [['error', 'the file system does not answer']],
    );
    let asked = 0;
    const ended = createPathGate(
      { home: BASE.home },
      isProtected,
      recordingLogger(),
      () => false,
      () => {
        asked += 1;
        return true;
      },
    );
    assert.equal(await decide('Read', { file_path: '/work/project/a.txt' }, { gate: ended }), 'deny');
    assert.equal(asked, 0);
  });
});

describe('Claude isolation: gate 2, the permission callback', () => {
  type Host = (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionDecision>;
  type Asked = {
    isOpen?: () => boolean;
    signal?: AbortSignal;
    toolUseID?: string | undefined;
    /** Where the CLI says its shell stands; in the working directory when absent. */
    place?: PathBase;
    /** What the gate knows of the session; nothing when absent. */
    session?: GateSession;
    /** The path the CLI says the call was stopped for. */
    blockedPath?: string;
    logger?: ReturnType<typeof recordingLogger>;
  };

  /** Ask the gate about one call, with `host` as the bridge. */
  async function ask(
    host: Host,
    tool: string,
    input: Record<string, unknown>,
    asked: Asked = {},
  ): Promise<PermissionResult> {
    const gate = createPermissionGate(
      asked.place ?? BASE,
      { decide: host },
      asked.logger ?? recordingLogger(),
      asked.isOpen,
      asked.session,
    );
    const options = {
      signal: asked.signal ?? new AbortController().signal,
      toolUseID: 'toolUseID' in asked ? asked.toolUseID : 'tool-1',
      requestId: 'request-1',
      ...(asked.blockedPath === undefined ? {} : { blockedPath: asked.blockedPath }),
    };
    const result = await gate(tool, input, options as never);
    assert.ok(result !== null);
    return result;
  }

  /** A host that approves everything and keeps what it was asked. */
  function approving(): { seen: PermissionRequest[]; host: Host } {
    const seen: PermissionRequest[] = [];
    return {
      seen,
      host: async (request) => {
        seen.push(request);
        return { allow: true };
      },
    };
  }

  it('hands the input back untouched on approval, and nothing else', async () => {
    const input = { command: 'make', dangerouslyDisableSandbox: true, extra: { nested: [1, 2] } };
    const snapshot = structuredClone(input);
    const result = await ask(async () => ({ allow: true }), 'Bash', input);
    assert.deepEqual(Object.keys(result).sort(), ['behavior', 'updatedInput']);
    assert.ok(result.behavior === 'allow' && result.updatedInput === input, 'the very same object');
    assert.deepEqual(input, snapshot);
  });

  it('passes the request on with the tool-use id and the reason of a denial back', async () => {
    const seen: PermissionRequest[] = [];
    const host: Host = async (request) => {
      seen.push(request);
      return { allow: false, message: 'not now' };
    };
    assert.deepEqual(await ask(host, 'Bash', { command: 'make' }), { behavior: 'deny', message: 'not now' });
    await ask(host, 'SandboxNetworkAccess', { host: 'example.com' }, { toolUseID: undefined });
    assert.equal(seen[0]?.id, 'tool-1');
    assert.ok(
      typeof seen[1]?.id === 'string' && seen[1].id.length > 0,
      'an id is made up when the CLI gives none',
    );
  });

  it('tells the host that a command may leave the sandbox unless its flag plainly says that it does not', async () => {
    // Measured: the CLI hands the flag over as a boolean, or refuses the call itself.
    // [the flag the call carries, whether the host is told that the request leaves the sandbox]
    const table: [unknown, boolean][] = [
      [undefined, false],
      [false, false],
      [true, true],
      ['true', true],
      ['false', true],
      [1, true],
      [0, true],
      [null, true],
    ];
    for (const [flag, escalation] of table) {
      const input = { command: 'make', ...(flag === undefined ? {} : { dangerouslyDisableSandbox: flag }) };
      const seen: PermissionRequest[] = [];
      const host: Host = async (request) => {
        seen.push(request);
        return { allow: true };
      };
      const result = await ask(host, 'Bash', input);
      const row = JSON.stringify(input);
      assert.deepEqual(
        seen.map((request) => request.escalation),
        [escalation],
        row,
      );
      // What the host approves is handed back as it was asked, flag and all.
      assert.ok(result.behavior === 'allow' && result.updatedInput === input, row);
    }
  });

  it('refuses a command that asks to run in the background by itself, and puts no such call to the host', async () => {
    // Measured: with the profile in force the CLI refuses a call that carries the flag before it
    // asks. Should one arrive, no approval gets it run.
    // [the flag the call carries, whether the host is asked]
    const table: [unknown, boolean][] = [
      [undefined, true],
      [false, true],
      [true, false],
      ['true', false],
      ['false', false],
      ['', false],
      [1, false],
      [0, false],
      [null, false],
      [{}, false],
    ];
    for (const [flag, put] of table) {
      const input = { command: 'make', ...(flag === undefined ? {} : { run_in_background: flag }) };
      const { seen, host } = approving();
      const logger = recordingLogger();
      const result = await ask(host, 'Bash', input, { logger });
      const row = JSON.stringify(input);
      assert.equal(seen.length, put ? 1 : 0, row);
      if (put) {
        assert.ok(result.behavior === 'allow' && result.updatedInput === input, row);
        assert.deepEqual(logger.entries, [], row);
        continue;
      }
      assert.deepEqual(
        result,
        {
          behavior: 'deny',
          message:
            'This session runs no command in the background. Run the command in the foreground and give it the timeout it needs: it is stopped when that time is up.',
        },
        row,
      );
      // Whoever runs the bridge is told that the process let such a call through.
      assert.deepEqual(
        logger.entries.map((entry) => [entry.level, entry.fields]),
        [['warn', { tool: 'Bash' }]],
        row,
      );
    }
  });

  it('refuses a command whose call names network hosts for it by itself, and puts no such call to the host', async () => {
    // Measured: with the sandbox on the CLI asks about such a call, with its list of hosts or
    // with an empty one. The host would be shown a command, not the hosts: no approval gets it run.
    // [what the call carries beside its command, whether the host is asked]
    const table: [Record<string, unknown>, boolean][] = [
      [{}, true],
      [{ allowed_domains: ['registry.example.com'] }, false],
      [{ allowed_domains: ['*.example.com', '192.0.2.1:443'] }, false],
      [{ allowed_domains: [] }, false],
      // Values the CLI refuses itself (measured). Should one arrive, it is not put to the host either.
      [{ allowed_domains: 'registry.example.com' }, false],
      [{ allowed_domains: '' }, false],
      [{ allowed_domains: null }, false],
      [{ allowed_domains: false }, false],
      [{ allowed_domains: 0 }, false],
      [{ allowed_domains: {} }, false],
      [{ allowed_domains: undefined }, false],
      // Whatever else the call says about how its command is run.
      [{ allowed_domains: [], run_in_background: false }, false],
      [{ allowed_domains: [], dangerouslyDisableSandbox: true }, false],
      [{ allowed_domains: [], timeout: 5_000 }, false],
    ];
    for (const [beside, put] of table) {
      const input = { command: 'make', ...beside };
      const { seen, host } = approving();
      const logger = recordingLogger();
      const result = await ask(host, 'Bash', input, { logger });
      const row = inspect(input);
      assert.equal(seen.length, put ? 1 : 0, row);
      if (put) {
        assert.ok(result.behavior === 'allow' && result.updatedInput === input, row);
        assert.deepEqual(logger.entries, [], row);
        continue;
      }
      assert.deepEqual(
        result,
        {
          behavior: 'deny',
          message:
            'This session takes no network hosts with a command. Run the command without allowed_domains: the owner is asked about a host when the command reaches for it.',
        },
        row,
      );
      // Whoever runs the bridge is told that a model tried, without the call itself.
      assert.deepEqual(
        logger.entries,
        [
          {
            level: 'warn',
            message:
              'claude process handed over a command that names network hosts of its own; the driver refused it',
            fields: { tool: 'Bash' },
          },
        ],
        row,
      );
    }
    // A call that also asks for the background is refused for that, and not put to the host either.
    const { seen, host } = approving();
    const both = { command: 'make', allowed_domains: [], run_in_background: true };
    assert.equal((await ask(host, 'Bash', both)).behavior, 'deny');
    assert.deepEqual(seen, []);
  });

  it('tells the host the directory a command runs in the way the bridge spells directories', async () => {
    // "/work/link" stands for a symbolic link to the working directory, and nothing below
    // "/work/loop" can be resolved.
    const resolved: string[] = [];
    const canonicalize = (path: string): string => {
      resolved.push(path);
      if (path.startsWith('/work/loop')) throw new Error('too many levels of symbolic links');
      return path.replace(/^\/work\/link(?=\/|$)/, '/work/project');
    };
    // [where the CLI says its shell stands, the directory the host is told, whether a warning is logged]
    const table: [string | undefined, string | undefined, boolean][] = [
      ['/work/project', '/work/project', false],
      ['/work/project/sub', '/work/project/sub', false],
      ['/work/link', '/work/project', false],
      ['/work/link/sub', '/work/project/sub', false],
      ['/work/elsewhere', '/work/elsewhere', false],
      // What cannot be resolved is told as the CLI spelled it. The policy resolves the directory
      // of every request itself, fails the same way and denies.
      ['/work/loop/sub', '/work/loop/sub', true],
      // The CLI did not say where its shell stands: the host is told no directory.
      [undefined, undefined, false],
    ];
    for (const [cwd, told, warned] of table) {
      const { seen, host } = approving();
      const logger = recordingLogger();
      const place = { home: BASE.home, ...(cwd === undefined ? {} : { cwd }) };
      const result = await ask(
        host,
        'Bash',
        { command: 'make' },
        { place, session: { canonicalize }, logger },
      );
      const row = String(cwd);
      assert.equal(result.behavior, 'allow', row);
      assert.deepEqual(
        seen.map((request) => [request.kind, request.cwd]),
        [['command', told]],
        row,
      );
      assert.deepEqual(
        logger.entries.map((entry) => [entry.level, entry.message, entry.fields?.error]),
        warned
          ? [
              [
                'warn',
                'claude driver cannot resolve the directory of a command',
                'too many levels of symbolic links',
              ],
            ]
          : [],
        row,
      );
    }
    assert.deepEqual(
      resolved,
      table.flatMap(([cwd]) => (cwd === undefined ? [] : [cwd])),
    );
  });

  it('resolves nothing but the directory of a command: paths stay as the tool will open them', async () => {
    const resolved: string[] = [];
    const session: GateSession = {
      canonicalize: (path) => {
        resolved.push(path);
        return path.replace(/^\/work\/link(?=\/|$)/, '/work/project');
      },
    };
    const place = { home: BASE.home, cwd: '/work/link/sub' };
    const { seen, host } = approving();

    await ask(host, 'Bash', { command: 'make' }, { place, session, blockedPath: 'out/a.txt' });
    await ask(host, 'Write', { file_path: '/work/link/sub/b.txt', content: 'x\n' }, { place, session });
    await ask(host, 'Grep', { pattern: 'x', path: '../other' }, { place, session });
    await ask(host, 'SandboxNetworkAccess', { host: 'registry.example.com' }, { place, session });

    assert.deepEqual(
      seen.map((request) => [request.kind, request.cwd, request.paths]),
      [
        ['command', '/work/project/sub', ['/work/link/sub/out/a.txt']],
        ['edit', undefined, ['/work/link/sub/b.txt']],
        ['read', undefined, ['/work/link/other']],
        ['network', undefined, undefined],
      ],
    );
    assert.deepEqual(resolved, ['/work/link/sub']);
  });

  it('resolves the directory of a command on the file system of this machine when it is told nothing else', async () => {
    const dirs = makeTestDirs('bridge-gate-');
    try {
      const sub = join(dirs.project, 'sub');
      mkdirSync(sub);
      symlinkSync(dirs.project, join(dirs.root, 'project-link'));
      symlinkSync(dirs.outside, join(dirs.project, 'out-link'));
      // A link to itself: nothing below it can be resolved.
      symlinkSync('loop', join(dirs.root, 'loop'));
      // [where the CLI says its shell stands, the directory the host is told]
      const table: [string, string][] = [
        [sub, sub],
        [join(dirs.root, 'project-link', 'sub'), sub],
        [join(dirs.project, 'out-link'), dirs.outside],
        // A directory that is gone keeps its name below the last one that is there.
        [join(dirs.root, 'project-link', 'gone'), join(dirs.project, 'gone')],
        [join(dirs.root, 'loop', 'sub'), join(dirs.root, 'loop', 'sub')],
      ];
      for (const [cwd, told] of table) {
        const { seen, host } = approving();
        await ask(host, 'Bash', { command: 'make' }, { place: { home: dirs.home, cwd } });
        assert.deepEqual(
          seen.map((request) => request.cwd),
          [told],
          cwd,
        );
      }
    } finally {
      removeTestDirs(dirs);
    }
  });

  it('denies when the host throws or answers something that is not a decision', async () => {
    const answers: unknown[] = [undefined, null, {}, { allow: 'true' }, { allow: 1 }, 'allow', true];
    for (const answer of answers) {
      const result = await ask(async () => answer as PermissionDecision, 'Bash', { command: 'make' });
      assert.equal(result.behavior, 'deny', JSON.stringify(answer));
    }
    const broken: Host = async () => {
      throw new Error('store is down');
    };
    assert.equal((await ask(broken, 'Bash', { command: 'make' })).behavior, 'deny');
  });

  it('denies at once when the turn is interrupted, without waiting for the host', async () => {
    const controller = new AbortController();
    const never: Host = () => new Promise(() => {});
    const pending = ask(never, 'Bash', { command: 'make' }, { signal: controller.signal });
    controller.abort();
    assert.equal((await pending).behavior, 'deny');
  });

  it('denies an approval that arrives together with the interrupt of its turn', async () => {
    const controller = new AbortController();
    const host: Host = async () => {
      controller.abort();
      return { allow: true };
    };
    const result = await ask(host, 'Bash', { command: 'make' }, { signal: controller.signal });
    assert.equal(result.behavior, 'deny');
  });

  it('denies a request that is void before the host is asked, and does not ask', async () => {
    let asked = 0;
    const host: Host = async () => {
      asked += 1;
      return { allow: true };
    };
    const result = await ask(host, 'Bash', { command: 'make' }, { signal: AbortSignal.abort() });
    assert.equal(result.behavior, 'deny');
    // A signal that has fired already would never tell the host that its request is void.
    assert.equal(asked, 0);
  });

  it('denies, and does not throw, when the call carries no abort signal or no options at all', async () => {
    let asked = 0;
    const gate = createPermissionGate(
      BASE,
      {
        decide: async () => {
          asked += 1;
          return { allow: true };
        },
      },
      recordingLogger(),
    );
    for (const options of [undefined, null, {}, { signal: null }, { signal: { aborted: false } }]) {
      const result = await gate('Bash', { command: 'make' }, options as never);
      assert.equal(result?.behavior, 'deny', JSON.stringify(options));
    }
    assert.equal(asked, 0, 'the host is not asked about a call the gate cannot follow');
  });

  it('denies every request once the session has ended, without asking the host', async () => {
    let asked = 0;
    const host: Host = async () => {
      asked += 1;
      return { allow: true };
    };
    assert.equal((await ask(host, 'Bash', { command: 'make' }, { isOpen: () => false })).behavior, 'deny');
    assert.equal(asked, 0);
  });
});

describe('Claude isolation: the hook on a prompt', () => {
  /** Put a prompt to the hook the way the SDK does, and resolve with what the hook decided. */
  const put = (gate: ReturnType<typeof createStartGate>, input: unknown): Promise<unknown> =>
    gate(input as HookInput, undefined, { signal: new AbortController().signal });
  const prompt = (cwd: unknown): unknown => ({ hook_event_name: 'UserPromptSubmit', prompt: 'Hello.', cwd });
  const blocked = (reason: string): unknown => ({ decision: 'block', reason });

  it('asks about the directory the process names: no opinion on the prompt of a session that goes on, a block for one that does not', async () => {
    const asked: unknown[] = [];
    let goesOn = true;
    const gate = createStartGate((directory) => {
      asked.push(directory);
      return goesOn;
    }, recordingLogger());

    // "No opinion" is exactly an empty object: the process takes the prompt up as it is.
    assert.deepEqual(await put(gate, prompt('/work/project')), {});
    assert.deepEqual(await put(gate, prompt('/work/project/sub')), {});
    goesOn = false;
    assert.deepEqual(await put(gate, prompt('/work/elsewhere')), blocked(STARTED_ELSEWHERE));
    // A call that names no directory, or is no call at all, is asked about as naming none.
    for (const input of [prompt(undefined), {}, null, undefined, 'a string']) {
      assert.deepEqual(await put(gate, input), blocked(STARTED_ELSEWHERE), inspect(input));
    }
    assert.deepEqual(asked, [
      '/work/project',
      '/work/project/sub',
      '/work/elsewhere',
      ...[undefined, undefined, undefined, undefined, undefined],
    ]);
  });

  it('blocks every prompt once the session has ended, without asking', async () => {
    let asked = 0;
    const gate = createStartGate(
      () => {
        asked += 1;
        return true;
      },
      recordingLogger(),
      () => false,
    );
    assert.deepEqual(await put(gate, prompt('/work/project')), blocked('The session has ended.'));
    assert.equal(asked, 0);
  });

  it('blocks the prompt when the judgement throws, even if the logger throws as well', async () => {
    const broken = (): boolean => {
      throw new Error('judgement broke');
    };
    const failed = blocked('The bridge failed to check where this session runs, so the prompt was blocked.');
    const logger = recordingLogger();
    assert.deepEqual(await put(createStartGate(broken, logger), prompt('/work/project')), failed);
    assert.deepEqual(logger.entries, [
      {
        level: 'error',
        message: 'claude start gate failed; blocking the prompt',
        fields: { error: 'judgement broke' },
      },
    ]);
    const throwing = { info: broken, warn: broken, error: broken };
    assert.deepEqual(await put(createStartGate(broken, throwing), prompt('/work/project')), failed);
  });

  it('asks with every prompt whether the directories of the session are still in their places, once the directory the process names was looked at', async () => {
    const asked: string[] = [];
    let stands = true;
    let kept: unknown = true;
    const gate = createStartGate(
      (directory) => {
        asked.push(`stands in ${String(directory)}?`);
        return stands;
      },
      recordingLogger(),
      undefined,
      () => {
        asked.push('in place?');
        return kept as boolean;
      },
    );

    // In their places: no opinion on the prompt, the first one and every later one.
    assert.deepEqual(await put(gate, prompt('/work/project')), {});
    assert.deepEqual(await put(gate, prompt('/work/project/sub')), {});
    // No longer in their places: the prompt is blocked, in words that name no path.
    kept = false;
    assert.deepEqual(await put(gate, prompt('/work/project')), blocked(NO_LONGER_IN_PLACE));
    // Only a plain yes lets a prompt through.
    for (const answer of [undefined, null, 'true', 1, {}]) {
      kept = answer;
      assert.deepEqual(
        await put(gate, prompt('/work/project')),
        blocked(NO_LONGER_IN_PLACE),
        inspect(answer),
      );
    }
    // A process that stands somewhere else is told so, as before: its session has ended over
    // that, and the second question is not asked.
    kept = true;
    stands = false;
    assert.deepEqual(await put(gate, prompt('/work/elsewhere')), blocked(STARTED_ELSEWHERE));
    assert.deepEqual(asked, [
      'stands in /work/project?',
      'in place?',
      'stands in /work/project/sub?',
      'in place?',
      ...Array.from({ length: 6 }, () => ['stands in /work/project?', 'in place?']).flat(),
      'stands in /work/elsewhere?',
    ]);
  });

  it('blocks the prompt when the question about the directories throws, and does not ask it once the session has ended', async () => {
    const logger = recordingLogger();
    const failing = createStartGate(
      () => true,
      logger,
      undefined,
      () => {
        throw new Error('the file system does not answer');
      },
    );
    assert.deepEqual(
      await put(failing, prompt('/work/project')),
      blocked('The bridge failed to check where this session runs, so the prompt was blocked.'),
    );
    assert.deepEqual(
      logger.entries.map((entry) => [entry.level, entry.fields?.error]),
      [['error', 'the file system does not answer']],
    );
    let asked = 0;
    const ended = createStartGate(
      () => true,
      recordingLogger(),
      () => false,
      () => {
        asked += 1;
        return true;
      },
    );
    assert.deepEqual(await put(ended, prompt('/work/project')), blocked('The session has ended.'));
    assert.equal(asked, 0);
  });
});

describe('Claude isolation: text that leaves the driver', () => {
  it('replaces the values of secret-looking variables and nothing else', () => {
    const secret = ['fake', 'not', 'a', 'real', 'key'].join('-');
    const env = {
      AWS_BEARER_TOKEN_BEDROCK: secret,
      ANTHROPIC_API_KEY: 'test',
      PATH: '/usr/bin:/bin',
      AWS_REGION: 'us-east-1',
    };
    assert.equal(
      scrubSecrets(`rejected: Bearer ${secret} (${secret})`, env),
      'rejected: Bearer [AWS_BEARER_TOKEN_BEDROCK] ([AWS_BEARER_TOKEN_BEDROCK])',
    );
    // Not secret by name, or too short to tell from an ordinary word.
    const harmless = 'the test in us-east-1 found /usr/bin:/bin';
    assert.equal(scrubSecrets(harmless, env), harmless);
  });
});

describe('Claude isolation: the options handed to the SDK', () => {
  const gates: ClaudeGates = {
    hook: createPathGate(BASE, () => false, recordingLogger()),
    canUseTool: createPermissionGate(BASE, { decide: async () => ({ allow: true }) }, recordingLogger()),
    prompt: createStartGate(() => true, recordingLogger()),
  };
  const spawnNothing = (): never => {
    throw new Error('not spawned in this test');
  };
  const spec = (fields: Partial<SessionSpec> = {}): SessionSpec => ({
    sessionId: 'session-0001',
    agent: 'claude',
    mode: 'ask',
    fence: {
      cwd: '/work/project',
      allowWrite: ['/work/cache'],
      allowedDomains: ['registry.example.com'],
      protectedPaths: ['/work/secret', '/work/agent-home/.aws'],
      secretNames: ['.env*', '.netrc'],
    },
    model: TEST_MODEL,
    instructions: 'Be brief.',
    env: { PATH: '/usr/bin:/bin', HOME: '/work/agent-home', CLAUDE_CONFIG_DIR: '/somewhere/else' },
    ...fields,
  });
  const build = (
    fields: Partial<SessionSpec> = {},
    sandbox?: boolean,
    commandTimeoutMs?: CommandTimeouts,
    platform: NodeJS.Platform = 'darwin',
  ) =>
    buildClaudeOptions(
      { claudeConfigDir: '/state/claude', sandbox, commandTimeoutMs },
      spec(fields),
      gates,
      spawnNothing,
      platform,
    );

  it('loads no settings source, opens tools with "tools" only and keeps the default permission mode', () => {
    const options = build();
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.tools, CLAUDE_TOOLS);
    assert.equal(options.permissionMode, 'default');
    assert.equal(options.verbatimPrompts, true);
    assert.equal(options.canUseTool, gates.canUseTool);
    for (const key of [
      'allowedTools',
      'mcpServers',
      'additionalDirectories',
      'allowDangerouslySkipPermissions',
    ]) {
      assert.equal(key in options, false, key);
    }
  });

  it('registers the path hook for every tool and the start hook for every prompt, both failing closed', () => {
    assert.deepEqual(build().hooks, {
      PreToolUse: [{ hooks: [gates.hook], onFailure: 'block' }],
      UserPromptSubmit: [{ hooks: [gates.prompt], onFailure: 'block' }],
    });
  });

  it('builds the environment from spec.env and the variables of the profile only, which spec.env cannot set', () => {
    const base = { PATH: '/usr/bin:/bin', HOME: '/work/agent-home' };
    // What makes the profile: the bridge's own configuration directory, no credential in the
    // environment of a command, no traffic besides the model's, no command left running after
    // its turn, and the time commands get instead.
    const profile = {
      CLAUDE_CONFIG_DIR: '/state/claude',
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      BASH_DEFAULT_TIMEOUT_MS: '600000',
      BASH_MAX_TIMEOUT_MS: '3600000',
    };
    // [what spec.env adds, the command times the driver was created with, what the process gets instead of the profile above]
    const table: [Record<string, string>, CommandTimeouts | undefined, Record<string, string>][] = [
      [{}, undefined, {}],
      [{ BRIDGE_TEST_DELIBERATE: 'deliberate' }, undefined, { BRIDGE_TEST_DELIBERATE: 'deliberate' }],
      // No variable of the profile can be set, unset or weakened from spec.env.
      [{ CLAUDE_CONFIG_DIR: '/somewhere/else' }, undefined, {}],
      [{ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0' }, undefined, {}],
      [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '' }, undefined, {}],
      [{ BASH_DEFAULT_TIMEOUT_MS: '86400000', BASH_MAX_TIMEOUT_MS: '86400000' }, undefined, {}],
      // The time commands get is the driver's to say, and nobody else's.
      [{}, { default: 1_000, max: 2_000 }, { BASH_DEFAULT_TIMEOUT_MS: '1000', BASH_MAX_TIMEOUT_MS: '2000' }],
      [{}, { default: 5_000, max: 5_000 }, { BASH_DEFAULT_TIMEOUT_MS: '5000', BASH_MAX_TIMEOUT_MS: '5000' }],
      [
        { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '1' },
        { default: 1_000, max: 2_000 },
        { BASH_DEFAULT_TIMEOUT_MS: '1000', BASH_MAX_TIMEOUT_MS: '2000' },
      ],
    ];
    for (const [added, commandTimeoutMs, instead] of table) {
      const { env } = build({ env: { ...base, ...added } }, undefined, commandTimeoutMs);
      assert.deepEqual(env, { ...base, ...profile, ...instead }, JSON.stringify([added, commandTimeoutMs]));
    }
  });

  it('refuses command times that the process would read otherwise than the driver tells the owner', () => {
    // Measured: the process ignores a value that is not a whole number above zero, cuts a
    // fraction off, and raises a maximum below the default to the default. A time longer than a
    // timer of the process holds does not stop a command early; when it stops it was not measured.
    const deps = { isProtected: () => false, logger: recordingLogger(), claudeConfigDir: '/state/claude' };
    // [the command times, whether a driver can be created with them]
    const table: [unknown, boolean][] = [
      [undefined, true],
      // Nothing given, as a configuration that leaves the setting out hands it over.
      [null, true],
      [{ default: 600_000, max: 3_600_000 }, true],
      [{ default: 1, max: 1 }, true],
      [{ default: 2_147_483_647, max: 2_147_483_647 }, true],
      [{ default: 1_000, max: 2_147_483_648 }, false],
      [{ default: 3_000_000_000, max: 4_000_000_000 }, false],
      [{ default: 1_000, max: 999 }, false],
      [{ default: 0, max: 1_000 }, false],
      [{ default: -1, max: 1_000 }, false],
      [{ default: 1.5, max: 1_000 }, false],
      [{ default: 1_000, max: 1_000.5 }, false],
      [{ default: Number.NaN, max: 1_000 }, false],
      [{ default: 1_000, max: Number.POSITIVE_INFINITY }, false],
      [{ default: '1000', max: 2_000 }, false],
      [{ default: 1_000n, max: 2_000n }, false],
      [{ default: [1_000], max: 2_000 }, false],
      [{ default: null, max: 2_000 }, false],
      [{ default: 1_000 }, false],
      [{ max: 1_000 }, false],
      [{}, false],
      [[1_000, 2_000], false],
      [1_000, false],
      ['1000', false],
    ];
    for (const [times, accepted] of table) {
      const commandTimeoutMs = times as CommandTimeouts | undefined;
      const row = inspect(times);
      if (accepted) {
        assert.equal(createClaudeDriver({ ...deps, commandTimeoutMs }).agent, 'claude', row);
        continue;
      }
      // Neither a driver nor the options of a session come into being.
      assert.throws(() => createClaudeDriver({ ...deps, commandTimeoutMs }), /command timeouts must be/, row);
      assert.throws(() => build({}, undefined, commandTimeoutMs), /command timeouts must be/, row);
    }
  });

  it('turns the fence into deny rules and into a sandbox that fails closed', () => {
    const options = build();
    assert.deepEqual(options.settings, {
      permissions: { deny: buildDenyRules(spec().fence) },
      skipWebFetchPreflight: true,
    });
    assert.deepEqual(options.sandbox, {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      failIfUnavailable: true,
      filesystem: {
        allowWrite: ['/work/cache'],
        // What runs code later or steers later sessions directly in the working directory.
        denyWrite: [
          '/work/project/.claude',
          '/work/project/.codex',
          '/work/project/.envrc',
          '/work/project/.husky',
          '/work/project/.github/workflows',
          '/work/project/CLAUDE.md',
          '/work/project/CLAUDE.local.md',
          '/work/project/AGENTS.md',
        ],
        denyRead: ['/work/secret', '/work/agent-home/.aws'],
      },
      network: { allowedDomains: ['registry.example.com'] },
    });
    assert.equal('sandbox' in build({}, false), false, 'only an explicit false switches the sandbox off');
    assert.equal('sandbox' in build({}, true), true);
  });

  it('closes to the commands of a session what the core names for its working directory, on every system and whatever else the fence holds', () => {
    const fenceAt = (cwd: string, fields: Partial<SessionSpec['fence']> = {}): SessionSpec['fence'] => ({
      ...spec().fence,
      cwd,
      ...fields,
    });
    const closedOn = (platform: NodeJS.Platform, fence: SessionSpec['fence']): unknown =>
      build({ fence }, undefined, undefined, platform).sandbox?.filesystem?.denyWrite;
    const closed = (fence: SessionSpec['fence']): unknown => closedOn('darwin', fence);
    // [the fence of the session]
    const fences = [
      fenceAt('/work/project'),
      fenceAt('/work/other/app'),
      // A name that holds pattern characters is a name: each entry is a path below it.
      fenceAt('/work/pro[j]ect *{a,b}?'),
      // Neither the extra write directories nor the protected paths add or take an entry.
      fenceAt('/work/project', { allowWrite: [], protectedPaths: [], secretNames: [] }),
      fenceAt('/work/project', { allowWrite: ['/work/cache', '/work/project/dist'] }),
    ];
    for (const fence of fences) {
      assert.deepEqual(closed(fence), closedToCommands(fence.cwd), inspect(fence));
      assert.equal((closed(fence) as string[]).length, 8, inspect(fence));
      // The same list on every system: Linux, and one of which nothing was measured.
      for (const platform of ['linux', 'freebsd'] as const) {
        assert.deepEqual(closedOn(platform, fence), closed(fence), `${platform}: ${inspect(fence)}`);
      }
    }
    // A fence whose working directory names no place is refused before anything starts.
    assert.throws(() => build({ fence: fenceAt('relative/project') }), /relative path/);
    assert.throws(() => build({ fence: fenceAt('/work/project/..') }), /not canonical/);
  });

  it('on Linux keeps the agent environment from commands with the sandbox and not with the scrub of the CLI, lets no command out, and closes the same entries as everywhere', () => {
    const onLinux = (fields: Partial<SessionSpec> = {}, sandbox?: boolean) =>
      build(fields, sandbox, undefined, 'linux');
    const linux = onLinux();
    // The scrub leaves /home, /root, /tmp and /var writable to a command there (measured).
    assert.equal('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB' in (linux.env ?? {}), false);
    assert.equal(
      'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB' in
        (onLinux({ env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' } }).env ?? {}),
      false,
      'not from spec.env either',
    );
    // In its place: nothing of the agent's environment reaches a command but what a command
    // needs, and a command that asks to leave the sandbox runs inside it.
    assert.equal(linux.sandbox?.allowUnsandboxedCommands, false);
    const needed = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME'];
    const kept = Object.keys(linux.env ?? {})
      .filter((name) => !needed.includes(name))
      .sort();
    assert.ok(kept.includes('CLAUDE_CONFIG_DIR') && kept.length >= 5, inspect(kept));
    assert.deepEqual(linux.sandbox?.credentials, {
      envVars: kept.map((name) => ({ name, mode: 'deny' })),
    });
    const secret = onLinux({
      env: { ...spec().env, AWS_BEARER_TOKEN_BEDROCK: 'k', AWS_REGION: 'us-east-1' },
    });
    const names = (secret.sandbox?.credentials?.envVars ?? []).map((entry) => entry.name);
    assert.ok(names.includes('AWS_BEARER_TOKEN_BEDROCK') && names.includes('AWS_REGION'), inspect(names));
    assert.deepEqual(
      names.filter((name) => needed.includes(name)),
      [],
      'what a command needs stays',
    );
    // The entries a command may not change are closed there as they are everywhere: the same
    // list, handed to the sandbox the same way. A working directory that names no place is
    // refused there too.
    assert.deepEqual(linux.sandbox?.filesystem?.denyWrite, closedToCommands('/work/project'));
    assert.deepEqual(linux.sandbox?.filesystem, build().sandbox?.filesystem);
    assert.throws(() => onLinux({ fence: { ...spec().fence, cwd: 'relative/project' } }), /relative path/);
    // Without the sandbox nothing else keeps a credential from a command: the scrub is used.
    assert.equal(onLinux({}, false).env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');

    // Everywhere else the scrub does it and the sandbox is told neither thing. The entries are closed alike.
    const mac = build();
    assert.equal(mac.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
    assert.equal('allowUnsandboxedCommands' in (mac.sandbox ?? {}), false);
    assert.equal('credentials' in (mac.sandbox ?? {}), false);
    assert.equal(mac.sandbox?.filesystem?.denyWrite?.length, 8);
    // The machine the driver runs on decides when nothing else is said.
    const here = buildClaudeOptions({ claudeConfigDir: '/state/claude' }, spec(), gates, spawnNothing);
    assert.equal('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB' in (here.env ?? {}), process.platform !== 'linux');
  });

  it('writes a read and an edit rule for every protected path and secret name', () => {
    assert.deepEqual(buildDenyRules({ protectedPaths: ['/work/secret dir'], secretNames: ['.env*'] }), [
      'Read(//work/secret dir)',
      'Edit(//work/secret dir)',
      'Read(//work/secret dir/**)',
      'Edit(//work/secret dir/**)',
      'Read(**/.env*)',
      'Edit(**/.env*)',
      'Read(//**/.env*)',
      'Edit(//**/.env*)',
      'Read(**/.[eE][nN][vV]*)',
      'Edit(**/.[eE][nN][vV]*)',
      'Read(//**/.[eE][nN][vV]*)',
      'Edit(//**/.[eE][nN][vV]*)',
    ]);
  });

  it('writes secret names by the rules of the fence: any case, a stem for ".x.*", nothing for ""', () => {
    const readRules = (secretNames: string[]): string[] =>
      buildDenyRules({ protectedPaths: [], secretNames })
        .filter((rule) => rule.startsWith('Read(**/'))
        .map((rule) => rule.slice('Read(**/'.length, -1));
    assert.deepEqual(readRules(['.netrc']), ['.netrc', '.[nN][eE][tT][rR][cC]']);
    assert.deepEqual(readRules(['.env.*']), ['.env.*', '.[eE][nN][vV].*', '.env', '.[eE][nN][vV]']);
    assert.deepEqual(readRules(['id_rsa*']), ['id_rsa*', '[iI][dD]_[rR][sS][aA]*']);
    assert.deepEqual(readRules(['.123']), ['.123'], 'no letters, one rule');
    assert.deepEqual(readRules(['', '.*']), ['.*']);
  });

  it('refuses to start with a fence entry it cannot express as a rule', () => {
    const inexpressible: [string[], string[]][] = [
      [['relative/path'], []],
      [['~/.aws'], []],
      [['/work/secret (old)'], []],
      [['/work/secret*'], []],
      [['/work/sec[r]et'], []],
      [[], ['.e*v']],
      [[], ['config/.env']],
      [[], ['.env)']],
      [[], ['.en[v]']],
    ];
    for (const [protectedPaths, secretNames] of inexpressible) {
      assert.throws(
        () => buildDenyRules({ protectedPaths, secretNames }),
        /cannot be written as a deny rule/,
        JSON.stringify([protectedPaths, secretNames]),
      );
    }
  });

  it('passes the model, a resume id and a known effort, and refuses an unknown effort', () => {
    const options = build({ resume: 'agent-session-0001', effort: 'high' });
    assert.deepEqual(
      [options.model, options.resume, options.effort, options.cwd],
      [TEST_MODEL, 'agent-session-0001', 'high', '/work/project'],
    );
    assert.equal('resume' in build(), false);
    assert.throws(() => build({ effort: 'ludicrous' }), /unsupported effort/);
  });
});
