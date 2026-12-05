/**
 * Per-machine configuration: the shape of `config.json`, the bridge's own directories, the paths no
 * agent may touch, and the secrets files.
 *
 * Path checks here are lexical: they compare expanded absolute paths segment by segment when the
 * configuration is validated. Resolving symbolic links at run time belongs to `core/paths.ts`.
 */

import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';

import { z } from 'zod';

import type { Fence } from './core/types.ts';

// ----------------------------------------------------------------------------- schema

/** Words that select an agent or a mode in a message, so no project may use them as its alias. Frozen. */
export const RESERVED_ALIASES: readonly string[] = Object.freeze(['claude', 'codex', 'ask', 'auto']);

/**
 * Words that ordinary text puts in front of a colon: URL schemes and `localhost`. A project of that
 * name would turn such text into a directive, so none may use them as its alias. Frozen.
 * A name made only of digits is refused for the same reason ("12: 30").
 */
export const AMBIGUOUS_ALIASES: readonly string[] = Object.freeze([
  'http',
  'https',
  'ftp',
  'file',
  'mailto',
  'ws',
  'wss',
  'ssh',
  'git',
  'localhost',
]);

/**
 * File names treated as secrets wherever they appear inside a working directory, for a project that
 * does not list its own. Frozen. A trailing `*` matches any suffix, so `.env.*` covers `.env.local`
 * but not `.envrc`.
 */
export const DEFAULT_SECRET_NAMES: readonly string[] = Object.freeze(['.env', '.env.*']);

/** The longest wait a time limit may ask for: seven days. */
const WEEK_SEC = 7 * 24 * 60 * 60;
const WEEK_MIN = 7 * 24 * 60;
const DAY_SEC = 24 * 60 * 60;

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const ONLY_DIGITS = /^[0-9]+$/;
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
/** A host name of at least two labels, so nobody lists a whole top-level domain; `*.` may lead. */
const HOST_PATTERN = new RegExp(`^(?:\\*\\.)?${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-[0-9]+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;
/** Characters that turn a path into a pattern for the command sandbox and for permission rules. */
const GLOB_CHARACTER = /[*?[\]{}]/;
/** Characters that read as a pattern in a file name. `*` is judged apart: it may end a secret name. */
const NAME_PATTERN_CHARACTER = /[?[\]{}()!]/;

const countSchema = z.number().int().min(1);

/**
 * A wait that ends in a timer. Timers count milliseconds in 32 bits (about 24.8 days), and a longer
 * wait fires at once instead of late, so every such setting has an upper bound far below that.
 */
function waitSchema(min: number, max: number, unit: string): z.ZodNumber {
  return z.number().int().min(min).max(max, `must be at most ${max} ${unit}`);
}

const agentSchema = z.strictObject({
  /** Amazon Bedrock model or inference profile id. */
  model: z.string().regex(/^[^\s"'\\\p{Cc}]+$/u, 'must be a model id without spaces, quotes or backslashes'),
  effort: z
    .string()
    .regex(/^[a-z]+$/, 'must be a lower-case word such as "medium"')
    .optional(),
  region: z.string().regex(REGION_PATTERN, 'must be an AWS region such as "us-east-1"'),
});

const projectSchema = z.strictObject({
  /** Working directory. `parseConfig` returns it absolute. */
  path: z.string(),
  network: z
    .strictObject({
      /** Hosts commands may reach without asking: `example.com` or `*.example.com`; no scheme, port or path. */
      allowedDomains: z.array(
        z
          .string()
          .regex(
            HOST_PATTERN,
            'must be a lower-case host name such as "registry.npmjs.org" or "*.npmjs.org"',
          ),
      ),
    })
    .optional(),
  /** Extra directories commands may write to, such as package caches. Returned absolute. */
  allowWrite: z.array(z.string()).optional(),
  /**
   * File names that hold secrets wherever they appear in this project. When present the list
   * replaces `DEFAULT_SECRET_NAMES`, also when it is empty. Only a trailing `*` is a wildcard.
   */
  secretNames: z.array(z.string()).optional(),
  /** Whether the project's own instruction file is added to the agent's instructions. */
  instructions: z.boolean().default(true),
});

const limitsSchema = z.strictObject({
  /** Absent means `defaultMaxRunningTurns` of the machine's memory. */
  maxRunningTurns: countSchema.optional(),
  /** Seconds, 1 to seven days. */
  idleCloseSec: waitSchema(1, WEEK_SEC, 'seconds (7 days)').default(300),
  /** Seconds, 1 to seven days. */
  approvalReminderSec: waitSchema(1, WEEK_SEC, 'seconds (7 days)').default(600),
  /** Seconds, 1 to seven days. */
  approvalTtlSec: waitSchema(1, WEEK_SEC, 'seconds (7 days)').default(7200),
  /** Minutes, 1 to seven days. */
  turnTimeoutMin: waitSchema(1, WEEK_MIN, 'minutes (7 days)').default(60),
  dailyTokenCap: countSchema.default(20_000_000),
});

const notifySchema = z.strictObject({
  /** Seconds, 0 to one day. Zero mentions the owner at the end of every turn. */
  mentionAfterSec: waitSchema(0, DAY_SEC, 'seconds (1 day)').default(60),
});

/**
 * Shape of `config.json`. It holds no secrets. Unknown keys are errors, so a misspelled setting is
 * reported instead of ignored. The schema alone does not make a configuration safe to use: alias
 * names, references between sections and every path rule are checked by `parseConfig`, which also
 * makes the paths absolute.
 */
export const configSchema = z.strictObject({
  machine: z.strictObject({
    name: z
      .string()
      .max(40)
      .regex(/^[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u, 'must be a short single-line name'),
  }),
  slack: z.strictObject({
    teamId: z.string().regex(/^T[A-Z0-9]{8,}$/, 'must be a Slack workspace id such as "T0000000001"'),
    ownerUserId: z.string().regex(/^[UW][A-Z0-9]{8,}$/, 'must be a Slack user id such as "U0000000001"'),
    logChannelId: z
      .string()
      .regex(/^[CG][A-Z0-9]{8,}$/, 'must be a Slack channel id such as "C0000000001", or null')
      .nullable()
      .default(null),
  }),
  defaults: z.strictObject({
    agent: z.enum(['claude', 'codex']),
    project: z.string(),
  }),
  projects: z.record(z.string(), projectSchema),
  agents: z.strictObject({
    claude: agentSchema,
    codex: agentSchema.optional(),
  }),
  limits: limitsSchema.prefault({}),
  notify: notifySchema.prefault({}),
});

/** A validated configuration. Project paths and `allowWrite` entries are absolute. */
export type Config = z.output<typeof configSchema>;

/** One entry of `projects`. */
export type ProjectConfig = Config['projects'][string];

/** Model settings of one agent. */
export type AgentConfig = Config['agents']['claude'];

/** What validation needs to know about the machine. Passed in, never read from the process. */
export type ConfigEnv = {
  /** Absolute home directory of the account the daemon runs as. */
  home: string;
};

/** One problem found in a configuration, named by the key it belongs to. */
export type ConfigIssue = {
  /** Dotted path of the offending key, such as `projects.web.path` or `projects.web.allowWrite[0]`. */
  key: string;
  message: string;
};

/**
 * Thrown by `parseConfig` and `readConfigFile`. Carries every problem found, and its message lists
 * each one by key. Messages name keys and never repeat a value of the configuration.
 */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];
  /** The file the configuration came from, when it was read from one. */
  readonly file: string | undefined;

  constructor(issues: readonly ConfigIssue[], file?: string) {
    const heading = file === undefined ? 'invalid configuration:' : `invalid configuration in ${file}:`;
    super([heading, ...issues.map((issue) => `  ${issue.key}: ${issue.message}`)].join('\n'));
    this.name = 'ConfigError';
    this.issues = issues;
    this.file = file;
  }
}

// ----------------------------------------------------------------------------- capacity

/**
 * How many turns may run at once on a machine with this much memory when the configuration does not
 * say: `max(1, min(4, floor((GiB - 4) / 2)))`. Always between 1 and 4.
 */
export function defaultMaxRunningTurns(totalMemoryBytes: number): number {
  const turns = Math.floor((totalMemoryBytes / 2 ** 30 - 4) / 2);
  return Number.isFinite(turns) ? Math.max(1, Math.min(4, turns)) : 1;
}

// ----------------------------------------------------------------------------- paths

/** Segments of an absolute path. Empty and "." segments carry no meaning and are dropped. */
function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

function fromSegments(segments: readonly string[]): string {
  return `/${segments.join('/')}`;
}

/**
 * Case-fold a name for comparison. Upper-casing and then lower-casing approximates the full case
 * folding of the default macOS file system, where `ß` and `SS`, or the long `ſ` and `s`, are one name.
 */
function fold(name: string): string {
  return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}

/**
 * Names that differ only in case or Unicode form are the same entry on the default macOS file system.
 * Treating them as equal everywhere can only reject more, never less.
 */
function sameSegment(a: string, b: string): boolean {
  return fold(a) === fold(b);
}

/** True when `path` is `base` itself or lies below it. Whole segments: `/a/bc` is not inside `/a/b`. */
function isWithin(path: string, base: string): boolean {
  const pathSegments = segmentsOf(path);
  const baseSegments = segmentsOf(base);
  if (baseSegments.length > pathSegments.length) return false;
  return baseSegments.every((segment, index) => sameSegment(segment, pathSegments[index] ?? ''));
}

function normalizeHome(home: string): string {
  if (!home.startsWith('/') || segmentsOf(home).includes('..')) {
    throw new Error('home must be an absolute path without ".." segments');
  }
  return fromSegments(segmentsOf(home));
}

function under(home: string, relative: string): string {
  return fromSegments([...segmentsOf(home), ...segmentsOf(relative)]);
}

/** Directories the bridge owns on one machine. */
export type BridgePaths = {
  /** `config.json` and the secrets files. */
  configDir: string;
  /** State, logs and the agents' private homes. */
  stateDir: string;
  /** Installed releases and the link to the current one. */
  installDir: string;
};

/** The bridge's directories for a home directory, as absolute paths. Throws when `home` is not absolute. */
export function bridgePaths(home: string): BridgePaths {
  const root = normalizeHome(home);
  return {
    configDir: under(root, '.config/slack-agent-bridge'),
    stateDir: under(root, '.local/state/slack-agent-bridge'),
    installDir: under(root, '.local/share/slack-agent-bridge'),
  };
}

/** Entries of the home directory that hold credentials or a record of what the owner typed. */
const PROTECTED_HOME_ENTRIES: readonly string[] = [
  '.aws',
  '.ssh',
  '.gnupg',
  '.netrc',
  '.npmrc',
  '.config/gh',
  '.claude',
  '.claude.json',
  '.claude.json.backup',
  '.codex',
  'Library/Keychains',
  '.zsh_history',
  '.bash_history',
];

/**
 * Where the common browsers keep cookies and saved logins, on macOS and then on Linux. A best-effort
 * list of plain directories: a browser that is not named here is not covered.
 */
const BROWSER_PROFILE_ENTRIES: readonly string[] = [
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Library/Safari',
  'Library/Cookies',
  '.config/google-chrome',
  '.config/chromium',
  '.config/microsoft-edge',
  '.config/BraveSoftware',
  '.mozilla',
];

/**
 * Absolute paths no agent may read or write in any mode: the bridge's own directories, credential
 * stores, shell history and the profiles of common browsers. Every entry is a plain path without
 * wildcards, so each consumer (path judgement, deny rules, sandbox profiles) can use it as it is.
 * Throws when `home` is not absolute.
 */
export function protectedPaths(home: string): string[] {
  const root = normalizeHome(home);
  const bridge = bridgePaths(root);
  return [
    bridge.configDir,
    bridge.stateDir,
    bridge.installDir,
    ...[...PROTECTED_HOME_ENTRIES, ...BROWSER_PROFILE_ENTRIES].map((entry) => under(root, entry)),
  ];
}

type Resolved = { path: string; problem?: undefined } | { path?: undefined; problem: string };

/** Expand a leading "~" and tidy the path lexically, or say why it cannot be used. */
function resolvePath(input: string, home: string): Resolved {
  if (CONTROL_CHARACTER.test(input)) return { problem: 'must not contain control characters' };
  // A pattern is not a place: "~/.s*" lies inside no protected path and still covers "~/.ssh".
  if (GLOB_CHARACTER.test(input)) return { problem: 'must not contain the glob characters * ? [ ] { }' };
  let expanded = input;
  if (input === '~') expanded = home;
  else if (input.startsWith('~/')) expanded = `${home}${input.slice(1)}`;
  if (!expanded.startsWith('/')) return { problem: 'must be an absolute path or start with "~/"' };
  const segments = segmentsOf(expanded);
  if (segments.includes('..')) return { problem: 'must not contain ".." segments' };
  return { path: fromSegments(segments) };
}

/** Why `path` collides with a protected path, if it does: inside it, equal to it, or around it. */
function protectedOverlap(path: string, home: string): string | undefined {
  for (const guarded of protectedPaths(home)) {
    if (isWithin(path, guarded)) return `must not be or lie inside the protected path ${guarded}`;
    if (isWithin(guarded, path)) return `must not contain the protected path ${guarded}`;
  }
  return undefined;
}

function projectPathProblem(path: string, home: string): string | undefined {
  if (isWithin(home, path)) return 'must not be the home directory or one of its ancestors';
  return protectedOverlap(path, home);
}

// ----------------------------------------------------------------------------- validation

function keyOf(path: readonly PropertyKey[]): string {
  let key = '';
  for (const part of path) {
    if (typeof part === 'number') key += `[${part}]`;
    else key += key === '' ? String(part) : `.${String(part)}`;
  }
  return key === '' ? '(config)' : key;
}

function shapeIssues(error: z.ZodError): ConfigIssue[] {
  return error.issues.flatMap((issue) => {
    if (issue.code !== 'unrecognized_keys') return [{ key: keyOf(issue.path), message: issue.message }];
    return issue.keys.map((unknown) => ({ key: keyOf([...issue.path, unknown]), message: 'unknown key' }));
  });
}

/**
 * Project aliases exactly as the file spells them. The schema's output cannot be used for this: it
 * leaves out a key named "__proto__", and a project that was written must be reported, not dropped.
 */
function writtenAliases(json: unknown): string[] {
  const projects =
    typeof json === 'object' && json !== null ? (json as { projects?: unknown }).projects : null;
  return typeof projects === 'object' && projects !== null ? Object.keys(projects) : [];
}

function aliasIssues(json: unknown): ConfigIssue[] {
  return writtenAliases(json).flatMap((alias) => {
    const message = aliasProblem(alias);
    return message === undefined ? [] : [{ key: `projects.${alias}`, message }];
  });
}

function aliasProblem(alias: string): string | undefined {
  if (!ALIAS_PATTERN.test(alias)) {
    return 'alias must start with a lower-case letter or digit and use only lower-case letters, digits, "-" and "_"';
  }
  if (RESERVED_ALIASES.includes(alias)) {
    return `alias is a reserved word (${RESERVED_ALIASES.join(', ')})`;
  }
  // "12: 30" and "http: ..." are ordinary text, and an alias is read off the front of a message.
  if (ONLY_DIGITS.test(alias)) {
    return 'alias must not consist only of digits: ordinary text such as "12: 30" would select the project';
  }
  if (AMBIGUOUS_ALIASES.includes(alias)) {
    return `alias is a word ordinary text puts before a colon (${AMBIGUOUS_ALIASES.join(', ')})`;
  }
  return undefined;
}

/** Why an entry of `secretNames` cannot be used, if it cannot. Never repeats the entry. */
function secretNameProblem(entry: string): string | undefined {
  if (entry === '') return 'must not be empty';
  if (CONTROL_CHARACTER.test(entry)) return 'must not contain control characters';
  // ".env " never matches ".env": the list would look like protection and give none.
  if (entry !== entry.trim()) return 'must not start or end with white space';
  if (entry.includes('/') || entry.includes('\\')) {
    return 'must be a file name without a path separator; it is matched in every directory';
  }
  if (entry === '.' || entry === '..') return 'must be a file name';
  if (entry === '*') return 'must name something before the "*": alone it would make every file a secret';
  if (entry.slice(0, -1).includes('*')) return 'may contain "*" only at the end, as in ".env.*"';
  if (NAME_PATTERN_CHARACTER.test(entry)) {
    return 'must not contain the pattern characters ? [ ] { } ( ) !; only a trailing "*" is a wildcard';
  }
  return undefined;
}

function referenceIssues(config: Config): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  if (!Object.hasOwn(config.projects, config.defaults.project)) {
    issues.push({ key: 'defaults.project', message: 'names a project that is not defined under projects' });
  }
  if (config.defaults.agent === 'codex' && config.agents.codex === undefined) {
    issues.push({ key: 'defaults.agent', message: 'agent "codex" is not configured under agents' });
  }
  return issues;
}

/** Check one project's paths and return it with absolute paths. Problems are appended to `issues`. */
function resolveProject(
  alias: string,
  project: ProjectConfig,
  home: string,
  issues: ConfigIssue[],
): ProjectConfig {
  const key = `projects.${alias}`;
  const report = (at: string, message: string | undefined): void => {
    if (message !== undefined) issues.push({ key: at, message });
  };

  const resolved: ProjectConfig = { ...project };
  const root = resolvePath(project.path, home);
  report(`${key}.path`, root.problem ?? projectPathProblem(root.path, home));
  if (root.path !== undefined) resolved.path = root.path;

  if (project.allowWrite !== undefined) {
    resolved.allowWrite = project.allowWrite.map((entry, index) => {
      const target = resolvePath(entry, home);
      report(`${key}.allowWrite[${index}]`, target.problem ?? protectedOverlap(target.path, home));
      return target.path ?? entry;
    });
  }

  for (const [index, entry] of (project.secretNames ?? []).entries()) {
    report(`${key}.secretNames[${index}]`, secretNameProblem(entry));
  }
  return resolved;
}

/**
 * Validate a parsed `config.json` and return it with defaults applied and every project path and
 * `allowWrite` entry absolute ("~" expands to `env.home`).
 *
 * Defaults: `projects.<alias>.instructions` is true, and the limits and the mention delay have the
 * values shown in `config.example.json`. A project without `secretNames` keeps that key absent and
 * gets `DEFAULT_SECRET_NAMES` from `fenceFor`.
 *
 * Throws `ConfigError` naming each offending key. Beyond the shape it rejects:
 * - an alias that is not lower-case letters, digits, "-" or "_" starting with a letter or digit, that
 *   is a reserved word (`RESERVED_ALIASES`), that consists only of digits, or that is a word ordinary
 *   text puts before a colon (`AMBIGUOUS_ALIASES`);
 * - a `defaults.project` that is not defined, or a default agent that is not configured;
 * - a project path that is relative, contains "..", a control character or a glob character
 *   (`* ? [ ] { }`), is the home directory or one of its ancestors, or is inside, equal to or around
 *   a protected path (which includes the bridge's directories);
 * - an `allowWrite` entry that is relative, contains "..", a control character or a glob character,
 *   or overlaps a protected path in the same way;
 * - a `secretNames` entry that is empty, is not a single file name (a path separator, "." or ".."),
 *   starts or ends with white space, holds a control character, a "*" anywhere but at its end or
 *   as its only character, or one of the pattern characters `? [ ] { } ( ) !`;
 * - a time limit that is not a whole number in its range: `idleCloseSec`, `approvalReminderSec` and
 *   `approvalTtlSec` 1 to 604800 (seven days), `turnTimeoutMin` 1 to 10080 (seven days),
 *   `notify.mentionAfterSec` 0 to 86400 (one day). Each ends in a timer, and a timer cannot hold
 *   much more.
 *
 * Paths are compared lexically, by whole segments, without regard to case or Unicode form. Symbolic
 * links and other names for the same directory are not resolved here.
 *
 * Messages name the key and the rule. They never repeat a value from the configuration. The input
 * is not modified.
 */
export function parseConfig(json: unknown, env: ConfigEnv): Config {
  const home = normalizeHome(env.home);
  const shape = configSchema.safeParse(json);
  if (!shape.success) throw new ConfigError(shapeIssues(shape.error));

  const config = shape.data;
  const issues = [...aliasIssues(json), ...referenceIssues(config)];
  const projects = Object.fromEntries(
    Object.entries(config.projects).map(([alias, project]) => [
      alias,
      resolveProject(alias, project, home, issues),
    ]),
  );
  if (issues.length > 0) throw new ConfigError(issues);
  return { ...config, projects };
}

/**
 * Read `config.json` from disk: read the file, parse it as JSON and validate it with `parseConfig`.
 * A byte order mark at the start is tolerated.
 *
 * Throws `ConfigError` with `file` set when the file cannot be read (the system's error code is
 * given), is not JSON (with line and column when the parser reports them), or is not a valid
 * configuration (every offending key is listed). The message names the file. It never repeats text
 * or a value from the file, and no underlying error is attached as `cause`: the parser quotes the
 * text around a mistake, and a file that is not valid JSON may be a secrets file put in the wrong
 * place. Throws a plain `Error` when `env.home` is not absolute.
 */
export function readConfigFile(file: string, env: ConfigEnv): Config {
  normalizeHome(env.home);
  const json = parseJsonText(readText(file), file);
  try {
    return parseConfig(json, env);
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(error.issues, file);
    throw error;
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'error';
    throw new ConfigError([{ key: '(file)', message: `cannot be read (${reason})` }], file);
  }
}

/** Where the JSON parser stopped, taken from the only part of its message that is not file content. */
const JSON_ERROR_POSITION = /\(line (\d+) column (\d+)\)$/;

function parseJsonText(text: string, file: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    const position = JSON_ERROR_POSITION.exec(error instanceof Error ? error.message : '');
    const where = position === null ? '' : ` (line ${position[1]} column ${position[2]})`;
    throw new ConfigError([{ key: '(file)', message: `is not valid JSON${where}` }], file);
  }
}

/**
 * The boundary of sessions in one project: working directory, extra writable directories, hosts
 * reachable without asking, protected paths and secret file names. Each call returns fresh arrays.
 *
 * The secret names are the project's `secretNames` when it lists any, also an empty list, and
 * `DEFAULT_SECRET_NAMES` otherwise. The protected paths are the same for every project.
 *
 * Paths are absolute but lexical; the caller resolves symbolic links before relying on them.
 * Throws when `alias` is not a project of `config`.
 */
export function fenceFor(config: Config, alias: string, env: ConfigEnv): Fence {
  const project = Object.hasOwn(config.projects, alias) ? config.projects[alias] : undefined;
  if (project === undefined) throw new Error(`unknown project alias: ${alias}`);
  return {
    cwd: project.path,
    allowWrite: [...(project.allowWrite ?? [])],
    allowedDomains: [...(project.network?.allowedDomains ?? [])],
    protectedPaths: protectedPaths(env.home),
    secretNames: [...(project.secretNames ?? DEFAULT_SECRET_NAMES)],
  };
}

// ----------------------------------------------------------------------------- secrets

const SECRET_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/** Read a file only if nobody but its owner can access it. */
function readPrivateFile(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    throw new Error(`cannot open secrets file ${file}: ${code}`, { cause: error });
  }
  try {
    // Checked on the open descriptor, so the file that is read is the file that was checked.
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`secrets file ${file} is not a regular file`);
    const mode = stat.mode & 0o7777;
    if ((mode & ~0o600) !== 0) {
      throw new Error(
        `secrets file ${file} has mode ${mode.toString(8).padStart(4, '0')}; ` +
          `only its owner may access it. Run: chmod 600 ${file}`,
      );
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The value of one line without its quotes, or the reason it cannot be read. */
function secretValue(
  raw: string,
): { value: string; problem?: undefined } | { value?: undefined; problem: string } {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    // No escapes: the next quote of the same kind closes the value, and it must end the line.
    const closing = value.indexOf(quote, 1);
    if (closing === -1) return { problem: 'the quote is not closed' };
    if (closing !== value.length - 1) {
      return { problem: 'nothing may come after the closing quote, and a comment needs its own line' };
    }
    return { value: value.slice(1, -1) };
  }
  if (/\s/.test(value)) {
    return { problem: 'a value with spaces must be quoted, and a comment needs its own line' };
  }
  return { value };
}

/**
 * Read a secrets file of `KEY=VALUE` lines into a plain object.
 *
 * Blank lines and lines starting with "#" are ignored, a leading `export` is tolerated, and one pair
 * of single or double quotes around a value is removed; nothing else is interpreted. There are no
 * escapes, so a quoted value cannot hold its own kind of quote, and nothing may follow the value.
 *
 * Fails closed: it throws when the file is missing, is not a regular file, grants any access beyond
 * mode 0600, or holds a line it cannot read or a key twice. Errors name the file and the line number
 * and never repeat a line's content. Nothing is written to `process.env`.
 */
export function loadSecrets(file: string): Record<string, string> {
  const secrets = new Map<string, string>();
  const lines = readPrivateFile(file)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    const line = text.trim();
    if (line === '' || line.startsWith('#')) continue;
    const where = `secrets file ${file} line ${index + 1}`;
    const match = SECRET_LINE.exec(line);
    if (match === null) throw new Error(`${where}: expected KEY=VALUE`);
    const key = match[1] ?? '';
    const parsed = secretValue(match[2] ?? '');
    if (parsed.problem !== undefined) throw new Error(`${where}: ${parsed.problem}`);
    if (secrets.has(key)) throw new Error(`${where}: ${key} is set twice`);
    secrets.set(key, parsed.value);
  }
  return Object.fromEntries(secrets);
}
