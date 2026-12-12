/**
 * Per-machine configuration: the shape of `config.json` and the chat service it names, the rule
 * of a project's alias and the alias a directory gets when nobody names one, the bridge's own
 * directories, the paths no agent may touch, the secrets files with what in them is a secret,
 * and `readRegularFile`, the way to read a file that is known by its name without ever waiting
 * for it.
 *
 * `config.json` names the chat services of its machine by the sections it holds for them:
 * `slack`, `discord`, or both (`CHAT_SERVICES`). A reader of the configuration says which chat
 * services it takes. One that does not say takes Slack alone: for it the section `slack` has to
 * be there, and a `discord` section is an unknown key. The daemon and the commands that work on
 * the configuration of the machine they run on take both (`parseConfig`), and are handed a
 * configuration that holds the section of one of the two, or the sections of both
 * (`BothConfig`): a machine can have both chat services. A file that holds neither section is
 * refused. Each section is held to the rules of its own chat service, whether it stands alone
 * or beside the other, and no rule relates the two. The section `discord` names four things by
 * their ids, the server, the machine channel, the owner and the application, and the owner and
 * the application are the id of nothing else it names (`DISCORD_APART`).
 *
 * Which sections a file holds, `chatServicesOf` tells: every one of them, also where the file
 * breaks a rule. `chatServiceOf` tells the one chat service of a file that holds one section.
 * And what stands where the `config.json` of a machine goes, `configFound` tells the commands
 * that set a machine up: nothing, something that cannot be read as a configuration, with why,
 * or a configuration of one chat service or of both.
 *
 * Path checks here are lexical: they compare expanded absolute paths segment by segment when the
 * configuration is validated. Resolving symbolic links at run time belongs to `core/paths.ts`.
 *
 * Reading a file never waits for it: what stands in the place of a file and is no regular file (a
 * named pipe, a device, a socket) is refused before anything is read from it. That holds for
 * `config.json` and the secrets files, which are read here, and for the files other modules read
 * through `readRegularFile`: the state file, the health file, the `RELEASE` file, `package.json`
 * and the app manifest of a release, the `package.json` of a pinned agent package, and a person's
 * Claude Code settings. The function lives in this module because every one of those modules may
 * import this one, and this one imports none of them: of the bridge it takes a type, and the
 * judge of an id of Discord (`isDiscordId` of `adapters/discord-place.ts`), a module that takes
 * nothing but types itself.
 *
 * No error repeats a value of a file. For `config.json` an error names the file and the keys; for
 * a secrets file it names the file and the numbers of lines and no key, because a value on a line
 * of its own reads as one.
 */

import type { Stats } from 'node:fs';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from 'node:fs';

import { z } from 'zod';

import { isDiscordId } from './adapters/discord-place.ts';
import type { Fence } from './core/types.ts';

// ----------------------------------------------------------------------------- schema

/**
 * The chat services a machine can be configured for, each by the name of its section of
 * `config.json`. Frozen. A reader that takes both names them in this order.
 */
export const CHAT_SERVICES = Object.freeze(['slack', 'discord'] as const);

/** One of the chat services: the name of its section of `config.json`. */
export type ChatServiceName = (typeof CHAT_SERVICES)[number];

/** What a reader of the configuration takes when it does not say: Slack, and no other chat service. */
const SLACK_ALONE: readonly ChatServiceName[] = Object.freeze(['slack'] as const);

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

/**
 * The efforts the Claude agent can be given: the levels its driver takes. Frozen. The driver
 * throws for any other word when a session is opened, so the configuration refuses one first.
 */
export const CLAUDE_EFFORTS: readonly string[] = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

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
/**
 * What no name of one line holds: control characters, the Unicode line and paragraph separators,
 * and format characters, which are not seen and can reorder what stands around them (the
 * bidirectional overrides).
 */
const NOT_IN_A_NAME = '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}';
/** A name of one line that neither starts nor ends with white space. */
const NAME_PATTERN = new RegExp(
  `^[^\\s${NOT_IN_A_NAME}](?:[^${NOT_IN_A_NAME}]*[^\\s${NOT_IN_A_NAME}])?$`,
  'u',
);
/**
 * A model id: one word of visible ASCII characters, without a quote or a backslash. Model ids,
 * inference profile ids and their ARNs are written in ASCII; whatever else a paste leaves in
 * one (a zero-width space, a variation selector, a letter of another script that looks the
 * same) would be stored with it, and every turn would then fail at the model service with
 * nothing to see. No class of Unicode names every character nobody sees, so the rule names
 * what an id may hold.
 */
const MODEL_PATTERN = /^[!#-&(-[\]-~]+$/;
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
  /**
   * Amazon Bedrock model or inference profile id: one word of visible ASCII characters, without
   * a quote or a backslash.
   */
  model: z
    .string()
    .regex(
      MODEL_PATTERN,
      'must be a model id of visible ASCII characters, without spaces, quotes or backslashes',
    ),
  effort: z
    .string()
    .regex(/^[a-z]+$/, 'must be a lower-case word such as "medium"')
    .optional(),
  region: z.string().regex(REGION_PATTERN, 'must be an AWS region such as "us-east-1"'),
});

/** The Claude agent: its effort is one of `CLAUDE_EFFORTS`, and no other word. */
const claudeAgentSchema = agentSchema.extend({
  effort: z
    .string()
    .refine((effort) => CLAUDE_EFFORTS.includes(effort), `must be one of ${CLAUDE_EFFORTS.join(', ')}`)
    .optional(),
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

const machineSchema = z.strictObject({
  /**
   * Shown in every card and named in the agents' instructions: at most 40 characters on one
   * line, without white space at either end, and without a control character, a Unicode line or
   * paragraph separator, or a format character.
   */
  name: z.string().max(40).regex(NAME_PATTERN, 'must be a short single-line name'),
});

const slackSchema = z.strictObject({
  teamId: z.string().regex(/^T[A-Z0-9]{8,}$/, 'must be a Slack workspace id such as "T0000000001"'),
  ownerUserId: z.string().regex(/^[UW][A-Z0-9]{8,}$/, 'must be a Slack user id such as "U0000000001"'),
  logChannelId: z
    .string()
    .regex(/^[CG][A-Z0-9]{8,}$/, 'must be a Slack channel id such as "C0000000001", or null')
    .nullable()
    .default(null),
});

/** What is said of a value that is no id of Discord, whatever is wrong with it. */
const DISCORD_ID_RULE = 'must be a Discord id in quotes: 17 to 20 digits, the first of them no zero';

/**
 * An id of Discord, as `isDiscordId` judges it. It is written as text: a number of that many
 * digits does not survive being read as a number of JSON.
 */
const discordIdSchema = z.string(DISCORD_ID_RULE).refine(isDiscordId, DISCORD_ID_RULE);

const discordSchema = z.strictObject({
  /** The owner's server. For the bridge it is what the workspace is on Slack. */
  guildId: discordIdSchema,
  /** The machine channel: the one text channel of this machine in that server. */
  channelId: discordIdSchema,
  /** The owner: the one user this machine obeys. */
  ownerUserId: discordIdSchema,
  /** The application the bot of this machine belongs to. */
  applicationId: discordIdSchema,
});

type DiscordKey = keyof z.output<typeof discordSchema>;

/**
 * The ids of the section `discord` that are the id of nothing else the section names: each key
 * with the keys it is held apart from.
 *
 * documented: reference (Snowflakes): an id is "guaranteed to be unique across all of Discord,
 * except in some unique scenarios in which child objects share their parent's ID". The owner is
 * a person, and is neither the server, a channel of it nor the application; the application is
 * no child of a server or of a channel. So an owner or an application that has the id of
 * another key was pasted into the wrong place. Such a machine would not say so: with the id of
 * something else for its owner it starts, and obeys nobody.
 *
 * The machine channel is a child of its server and is held apart from nothing. recalled, to be
 * measured: the first channel of a server that was made before 2017 has the id of the server.
 * A bot has the id of its application as well (`DiscordIdentity` of `adapters/discord.ts`), and
 * the configuration names no bot.
 */
const DISCORD_APART: readonly (readonly [key: DiscordKey, from: readonly DiscordKey[]])[] = [
  ['ownerUserId', ['guildId', 'channelId', 'applicationId']],
  ['applicationId', ['guildId', 'channelId']],
];

/** What every configuration holds beside its machine and the section of its chat service. */
const sharedSections = {
  defaults: z.strictObject({
    agent: z.enum(['claude', 'codex']),
    project: z.string(),
  }),
  projects: z.record(z.string(), projectSchema),
  agents: z.strictObject({
    claude: claudeAgentSchema,
    codex: agentSchema.optional(),
  }),
  limits: limitsSchema.prefault({}),
  notify: notifySchema.prefault({}),
};

/**
 * Shape of the `config.json` of a machine whose chat service is Slack. It holds no secrets.
 * Unknown keys are errors, so a misspelled setting is reported instead of ignored. The schema
 * alone does not make a configuration safe to use: alias names, references between sections and
 * every path rule are checked by `parseConfig`, which also makes the paths absolute.
 */
export const configSchema = z.strictObject({ machine: machineSchema, slack: slackSchema, ...sharedSections });

/**
 * Shape of the `config.json` of a machine whose chat service is Discord: the same, with the
 * section `discord` in the place of `slack`. Its four ids are all required.
 */
const discordConfigSchema = z.strictObject({
  machine: machineSchema,
  discord: discordSchema,
  ...sharedSections,
});

/**
 * Shape of the `config.json` of a machine of both chat services: the two sections beside each
 * other, each as the configuration of its one chat service holds it. Nothing relates the two.
 */
const bothConfigSchema = z.strictObject({
  machine: machineSchema,
  slack: slackSchema,
  discord: discordSchema,
  ...sharedSections,
});

/** A configuration without the section of a chat service: what is left when it names none. */
const sharedSchema = z.strictObject({ machine: machineSchema, ...sharedSections });

/** The shape of a configuration by the chat service it names. */
const SCHEMAS = { slack: configSchema, discord: discordConfigSchema } as const;

/** A validated configuration of a machine whose chat service is Slack. */
export type SlackConfig = z.output<typeof configSchema>;

/** A validated configuration of a machine whose chat service is Discord. */
export type DiscordConfig = z.output<typeof discordConfigSchema>;

/** A validated configuration of a machine of both chat services: it holds both sections. */
export type BothConfig = z.output<typeof bothConfigSchema>;

/**
 * A validated configuration. Project paths and `allowWrite` entries are absolute. It holds the
 * section of one chat service, `slack` or `discord`, and no key of the other, or the sections
 * of both.
 */
export type Config = SlackConfig | DiscordConfig | BothConfig;

/**
 * The validated configurations a reader that takes the chat services `Service` is written for:
 * one that names one of them, and for a reader that takes every chat service one of both as
 * well.
 */
export type ConfigOf<Service extends ChatServiceName> =
  | { slack: SlackConfig; discord: DiscordConfig }[Service]
  | ([ChatServiceName] extends [Service] ? BothConfig : never);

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

// ----------------------------------------------------------------------------- files

/**
 * How a file that is read whole is opened: without waiting. A plain open of a named pipe waits
 * until somebody writes to it, which nobody may ever do; this one returns at once, and what it
 * opened is judged by its kind before anything is read.
 */
const READ_WITHOUT_WAITING = constants.O_RDONLY | constants.O_NONBLOCK;

/**
 * Whether what stands under a name is neither a regular file nor a directory. It is asked where
 * the open itself failed, because one such thing cannot be opened at all: a socket. Nothing is
 * opened to tell, so the question never waits; what cannot be told is taken for a file.
 */
function isSpecialFile(file: string): boolean {
  try {
    const stat = statSync(file);
    return !stat.isFile() && !stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Thrown by `readRegularFile` for what stands in the place of a file and would keep a reader
 * waiting or never let it come to an end: a named pipe, a device, a socket. Nothing was read
 * from it.
 */
export class NotRegularFileError extends Error {
  /** The name it stands under, as it was given. */
  readonly file: string;

  constructor(file: string) {
    super(`${file} is not a regular file`);
    this.name = 'NotRegularFileError';
    this.file = file;
  }
}

/**
 * The content of a regular file as text, read without ever waiting for it: the way to read a file
 * of the bridge that is known by its name.
 *
 * The file is opened without waiting, and what was opened is judged by its kind before anything
 * is read from it. The judgement is made on the open descriptor, so the file that is read is the
 * file that was judged. `inspect`, when given, is shown what the system says of a regular file on
 * that descriptor, before the file is read; what it throws is thrown on, and nothing is read then.
 *
 * @throws `NotRegularFileError` for a named pipe, a device or a socket in the place of the file,
 *   also behind a link. Everything else is the system's own error, as it is: `ENOENT` where there
 *   is nothing (also where a link leads nowhere), `EACCES` for what the account may not open, and
 *   `EISDIR` for a directory, which keeps nobody waiting and which the system itself refuses to
 *   read.
 */
export function readRegularFile(file: string, inspect?: (stat: Stats) => void): string {
  let fd: number;
  try {
    fd = openSync(file, READ_WITHOUT_WAITING);
  } catch (error) {
    throw isSpecialFile(file) ? new NotRegularFileError(file) : error;
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isFile()) inspect?.(stat);
    else if (!stat.isDirectory()) throw new NotRegularFileError(file);
    // A directory is left to the system, which refuses the read with its own error.
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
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

/**
 * Why a word cannot be the alias of a project, in the words of a `ConfigIssue`; undefined for an
 * alias the configuration takes. The one rule of an alias: `parseConfig` applies it to every
 * project of a configuration, and `aliasFromPath` to the alias it makes.
 */
export function aliasProblem(alias: string): string | undefined {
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

/** The most characters the alias has that a directory gets when nobody names one. */
const DEFAULT_ALIAS_LENGTH = 40;

/**
 * The alias a directory gets when nobody names one: the last name of its path, made into an
 * alias. Undefined for a directory that has no such alias.
 *
 * The last name is the last segment of the path as it is written: separators at its end and
 * `.` segments name nothing and are skipped, as everywhere in this module, and nothing is looked
 * up or resolved. The name is taken apart into its letters and the marks that decorate them
 * (Unicode NFD), and the marks go: an accent leaves the letter under it, and the alias does not
 * depend on which of two spellings that look alike a name has. It is put into lower case; every
 * run of characters that are no lower-case letter, digit or "_" becomes one "-", so that no two
 * "-" follow each other, while "_" stays as it is written; what an alias cannot begin with is
 * cut from its start. What is left is cut after `DEFAULT_ALIAS_LENGTH` characters, and a "-" at
 * its end is dropped, also one the cut has left there.
 *
 * What comes of that is returned only when it is an alias the configuration takes, by the very
 * check `parseConfig` applies (`aliasProblem`). So there is no default alias for a name of
 * digits only, for a reserved word (`RESERVED_ALIASES`), for a word ordinary text puts before a
 * colon (`AMBIGUOUS_ALIASES`), for a name without a letter or digit an alias can hold (a name in
 * another script), for a name of which the cut leaves digits only, and for a path without a
 * last name (`/`, `~`, `..`).
 */
export function aliasFromPath(path: string): string | undefined {
  const name = segmentsOf(path).at(-1) ?? '';
  const alias = name
    .normalize('NFD')
    .toLowerCase()
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, DEFAULT_ALIAS_LENGTH)
    .replace(/-+$/, '');
  return aliasProblem(alias) === undefined ? alias : undefined;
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

/** Keys as a message lists them: `a`, `a or b`, `a, b or c`. */
function oneOf(keys: readonly string[]): string {
  const last = keys.at(-1) ?? '';
  return keys.length < 2 ? last : `${keys.slice(0, -1).join(', ')} or ${last}`;
}

/**
 * What is wrong between the ids of a section `discord`: an id that another key holds as well,
 * where the two name different things (`DISCORD_APART`). One issue for each such key, which
 * names the keys that hold the same id and never the id. None for a configuration of Slack.
 */
function sameIdIssues(config: Config): ConfigIssue[] {
  if (!('discord' in config)) return [];
  const section = config.discord;
  return DISCORD_APART.flatMap(([key, from]) => {
    const same = from.filter((other) => section[other] === section[key]);
    if (same.length === 0) return [];
    const named = oneOf(same.map((other) => `discord.${other}`));
    return [{ key: `discord.${key}`, message: `must not be the same id as ${named}` }];
  });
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

/** Whether a value of JSON is an object with keys: no array, no null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The chat services whose sections a value of JSON holds, of those a reader takes, in the reader's order. */
function sectionsNamed(json: unknown, services: readonly ChatServiceName[]): ChatServiceName[] {
  return isRecord(json) ? services.filter((service) => Object.hasOwn(json, service)) : [];
}

/**
 * The shape by which a configuration is read: that of the chat service whose section it holds,
 * and that of both for a reader of both where it holds both sections.
 *
 * A reader that takes one chat service reads every configuration by the shape of that one, which
 * says what is wrong with a configuration that has no such section, or the section of the other.
 * So does a reader of both for what is no object of JSON, by the shape of the first it names.
 *
 * @throws `ConfigError` when the reader takes both chat services and the configuration holds
 *   the section of neither: one issue under `(config)` that names the two sections, and behind
 *   it every issue of the rest of the configuration. A plain `Error` when the reader takes no
 *   chat service at all.
 */
function shapeFor(
  json: unknown,
  services: readonly ChatServiceName[],
): (typeof SCHEMAS)[ChatServiceName] | typeof bothConfigSchema {
  const taken = [...new Set(services)];
  const [first] = taken;
  if (first === undefined) throw new Error('a reader of the configuration takes at least one chat service');
  const named = sectionsNamed(json, taken);
  if (!isRecord(json) || taken.length === 1 || named.length === 1) return SCHEMAS[named[0] ?? first];
  if (named.length > 1) return bothConfigSchema;
  const sections = taken.map((service) => `"${service}"`).join(' or ');
  const rest = sharedSchema.safeParse(Object.fromEntries(Object.entries(json)));
  throw new ConfigError([
    {
      key: '(config)',
      message: `must hold the section of one chat service, ${sections}, and holds neither`,
    },
    ...(rest.success ? [] : shapeIssues(rest.error)),
  ]);
}

/**
 * Validate a parsed `config.json` and return it with defaults applied and every project path and
 * `allowWrite` entry absolute ("~" expands to `env.home`).
 *
 * `services` are the chat services the caller takes (`CHAT_SERVICES` for both). The
 * configuration is read by the shape of the chat service whose section it holds, and the
 * section of a chat service the caller does not take is an unknown key. A caller that takes
 * both gets a configuration with the section of one, or with the sections of both where the
 * configuration holds both: each section is then held to the rules it is held to alone, and
 * what it does not know is named by its key (`discord.<key>`). A configuration that holds
 * neither section is rejected under the key `(config)`, in a message that names the two. A
 * caller that leaves `services` out takes Slack alone. A list without a chat service is a
 * mistake of the caller, and throws a plain `Error`.
 *
 * Defaults: `projects.<alias>.instructions` is true, and the limits and the mention delay have the
 * values shown in `config.example.json`. A project without `secretNames` keeps that key absent and
 * gets `DEFAULT_SECRET_NAMES` from `fenceFor`.
 *
 * Throws `ConfigError` naming each offending key. Beyond the shape it rejects:
 * - in the section `discord`, an `ownerUserId` that is the id another key of the section holds,
 *   and an `applicationId` that is the `guildId` or the `channelId`: the owner and the
 *   application are the id of nothing else (`DISCORD_APART`). The machine channel may have the id
 *   of its server;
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
export function parseConfig(json: unknown, env: ConfigEnv): SlackConfig;
export function parseConfig<Service extends ChatServiceName>(
  json: unknown,
  env: ConfigEnv,
  services: readonly Service[],
): ConfigOf<Service>;
export function parseConfig(
  json: unknown,
  env: ConfigEnv,
  services: readonly ChatServiceName[] = SLACK_ALONE,
): Config {
  const home = normalizeHome(env.home);
  const shape = shapeFor(json, services).safeParse(json);
  if (!shape.success) throw new ConfigError(shapeIssues(shape.error));

  const config: Config = shape.data;
  const issues = [...sameIdIssues(config), ...aliasIssues(json), ...referenceIssues(config)];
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
 * Read `config.json` from disk: read the file, parse it as JSON and validate it with `parseConfig`,
 * for the chat services the caller takes (`services`; Slack alone for a caller that names none).
 * A byte order mark at the start is tolerated.
 *
 * Throws `ConfigError` with `file` set when the file cannot be read (the system's error code is
 * given; `EISDIR` for a directory), is not a regular file, is not JSON (with line and column when
 * the parser reports them), or is not a valid configuration (every offending key is listed). The
 * message names the file. It never repeats text or a value from the file, and no underlying error
 * is attached as `cause`: the parser quotes the text around a mistake, and a file that is not valid
 * JSON may be a secrets file put in the wrong place. Throws a plain `Error` when `env.home` is not
 * absolute.
 *
 * It never waits for the file: what is no regular file (a named pipe, a device, a socket) is
 * refused before anything is read from it.
 */
export function readConfigFile(file: string, env: ConfigEnv): SlackConfig;
export function readConfigFile<Service extends ChatServiceName>(
  file: string,
  env: ConfigEnv,
  services: readonly Service[],
): ConfigOf<Service>;
export function readConfigFile(
  file: string,
  env: ConfigEnv,
  services: readonly ChatServiceName[] = SLACK_ALONE,
): Config {
  normalizeHome(env.home);
  const json = parseJsonText(readText(file), file);
  try {
    return parseConfig(json, env, services);
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(error.issues, file);
    throw error;
  }
}

/**
 * The chat service a parsed `config.json` names: the one whose section it holds, when it holds
 * the section of exactly one. Undefined when it holds both sections or neither, and for what is
 * no object of JSON.
 *
 * Nothing else of the value is checked: this is the question of a caller that has to tell the
 * chat service of a machine also where its configuration breaks a rule. It never throws.
 */
export function chatServiceOf(json: unknown): ChatServiceName | undefined {
  const named = sectionsNamed(json, CHAT_SERVICES);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * The chat service the `config.json` at `file` names (`chatServiceOf` of what it holds).
 * Undefined as well when the file cannot be read or is no JSON. It never waits for the file and
 * never throws.
 */
export function chatServiceOfFile(file: string): ChatServiceName | undefined {
  try {
    return chatServiceOf(JSON.parse(readRegularFile(file).replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
}

/**
 * The chat services a parsed `config.json` holds a section for, in the order of
 * `CHAT_SERVICES`: none, one or both. None for what is no object of JSON.
 *
 * Nothing else of the value is checked: this is the question of a caller that has to tell the
 * chat services of a machine also where its configuration holds the sections of both, or breaks
 * a rule. It never throws, and the list it answers with is the caller's own.
 */
export function chatServicesOf(json: unknown): ChatServiceName[] {
  return sectionsNamed(json, CHAT_SERVICES);
}

/**
 * The chat services the `config.json` at `file` holds a section for (`chatServicesOf` of what
 * it holds). None as well when the file cannot be read or is no JSON. It never waits for the
 * file and never throws.
 */
export function chatServicesOfFile(file: string): ChatServiceName[] {
  try {
    return chatServicesOf(JSON.parse(readRegularFile(file).replace(/^\uFEFF/, '')));
  } catch {
    return [];
  }
}

/** Why what stands where a `config.json` goes cannot be read as a configuration (`configFound`). */
export type ConfigUnreadable =
  /**
   * The directory the file would stand in cannot be looked into: whether a file is there
   * cannot be told. `code` is the system's own, where it gave one.
   */
  | { is: 'unseen'; code: string | undefined }
  /** A file is there and the system does not let the account open or read it. `code` is the system's own. */
  | { is: 'unopened'; code: string | undefined }
  /**
   * No regular file: a directory, a named pipe, a device, a socket, a link to one of them, a
   * link that leads back to itself, or a link that leads nowhere.
   */
  | { is: 'not_a_file' }
  /** A file whose text is no JSON. */
  | { is: 'not_json' }
  /** JSON that breaks a rule of the configuration: every issue `parseConfig` names, by its key. */
  | { is: 'breaks_rules'; issues: readonly ConfigIssue[] };

/** What stands where the `config.json` of a machine goes (`configFound`). */
export type ConfigFound =
  /** Nothing: no file and no link under the name, or a file in the place of a directory of the path. */
  | { is: 'absent' }
  /** Something that cannot be read as a configuration, or a place nobody can look at. */
  | { is: 'unreadable'; why: ConfigUnreadable }
  /** A configuration, as the daemon reads the configuration of a machine. */
  | {
      is: 'configuration';
      /** The chat services it holds a section for, in the order of `CHAT_SERVICES`: one, or both. */
      services: ChatServiceName[];
      /** What the file holds. */
      text: string;
      /** The text as JSON: every key as the file has it, in its order. */
      json: Readonly<Record<string, unknown>>;
      /** What the daemon makes of it: checked, with defaults applied and absolute paths. */
      config: Config;
    };

/**
 * What stands where the `config.json` of a machine goes: nothing, something that cannot be
 * read as a configuration, or a configuration. It is the one judgement of that for the commands
 * that set a machine up: the command line, the conversations of `init` and the removal of a
 * chat service decide by it what a run does, and none of them has a judgement of its own.
 * `doctor` and `project` ask it whether nothing is there, before they name `init` for a
 * machine that is not set up: `init` sets a machine up only where this says that nothing is
 * there.
 *
 * A configuration is what the daemon starts with: a regular file the account can open, whose
 * text is JSON (a byte order mark at the start is tolerated) and breaks no rule, read as the
 * configuration of a machine of either chat service or of both (`parseConfig` for
 * `CHAT_SERVICES`). Everything else that stands there cannot be read as one, and the answer
 * says why.
 *
 * Nothing is there where nothing stands under the name: where there is no file, and where a
 * file stands in the place of a directory of the path. A link that leads nowhere is not
 * nothing. A reader finds no file behind it, and it stands there all the same: somebody put it
 * there, and what it leads to may be back tomorrow, on a volume that is not mounted today. It
 * is no regular file, and cannot be read as a configuration. A directory that cannot be looked
 * into is none of that: whether a file is there cannot be told, which is said as its own
 * reason for not reading one.
 *
 * It reads and changes nothing, never waits for the file, and repeats no value of it: of a file
 * that breaks a rule it names the keys. It throws a plain `Error` when `env.home` is no
 * absolute path, as `readConfigFile` does, and nothing else.
 */
export function configFound(file: string, env: ConfigEnv): ConfigFound {
  normalizeHome(env.home);
  const unreadable = (why: ConfigUnreadable): ConfigFound => ({ is: 'unreadable', why });
  let text: string;
  try {
    text = readRegularFile(file);
  } catch (error) {
    if (error instanceof NotRegularFileError) return unreadable({ is: 'not_a_file' });
    const said: unknown = (error as NodeJS.ErrnoException).code;
    const code = typeof said === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(said) ? said : undefined;
    // No file was found: nothing stands under the name, or a link that leads nowhere does.
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return standsUnder(file) ? unreadable({ is: 'not_a_file' }) : { is: 'absent' };
    }
    // The system refuses to read a directory, and to follow a link that leads back to itself.
    if (code === 'EISDIR' || code === 'ELOOP') return unreadable({ is: 'not_a_file' });
    try {
      lstatSync(file);
    } catch {
      return unreadable({ is: 'unseen', code });
    }
    return unreadable({ is: 'unopened', code });
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return unreadable({ is: 'not_json' });
  }
  try {
    const config = parseConfig(json, env, CHAT_SERVICES);
    // A configuration `parseConfig` takes is an object of JSON.
    return {
      is: 'configuration',
      services: chatServicesOf(json),
      text,
      json: json as Record<string, unknown>,
      config,
    };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return unreadable({ is: 'breaks_rules', issues: error.issues });
  }
}

/**
 * Whether anything stands under a name where a reader found no file: a link that leads nowhere
 * does. The name itself is looked at and no link is followed. Where the look fails, a file
 * stands in the place of a directory of the path, and nothing can stand below it.
 */
function standsUnder(file: string): boolean {
  try {
    return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** The text of `config.json`. What keeps it from being read is said without a word of the file. */
function readText(file: string): string {
  const refused = (message: string): ConfigError => new ConfigError([{ key: '(file)', message }], file);
  try {
    return readRegularFile(file);
  } catch (error) {
    if (error instanceof NotRegularFileError) throw refused('is not a regular file');
    const code = (error as NodeJS.ErrnoException).code;
    const reason = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'error';
    throw refused(`cannot be read (${reason})`);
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

/** Read a file only if it is a regular file that nobody but its owner can access. Never waits for it. */
function readPrivateFile(file: string): string {
  /** Whether a regular file was opened: the inspection is shown such a file and no other. */
  let opened = false;
  try {
    // The mode is checked on the open descriptor, so the file that is read is the file that was checked.
    return readRegularFile(file, (stat) => {
      opened = true;
      const mode = stat.mode & 0o7777;
      if ((mode & ~0o600) !== 0) {
        throw new Error(
          `secrets file ${file} has mode ${mode.toString(8).padStart(4, '0')}; ` +
            `only its owner may access it. Run: chmod 600 ${file}`,
        );
      }
    });
  } catch (error) {
    // What went wrong with a file that was opened is thrown as it is: its mode, or the read.
    if (opened) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    // A directory is no regular file either: the system refuses to read one.
    if (error instanceof NotRegularFileError || code === 'EISDIR') {
      throw new Error(`secrets file ${file} is not a regular file`);
    }
    // Whatever else kept a file from being opened: what the system refused, and a name the
    // system is never asked about (one that holds a NUL).
    throw new Error(`cannot open secrets file ${file}: ${code ?? 'error'}`, { cause: error });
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
 * mode 0600, or holds a line it cannot read or a key twice. It never waits for the file: a named
 * pipe in its place is refused as no regular file, before anything is read from it.
 *
 * Errors name the file and line numbers and never repeat anything that stands on a line, not even
 * a key: a value pasted on a line of its own can end in "=" and read as one. A key that is set
 * twice is named by the line that set it first. Nothing is written to `process.env`.
 */
export function loadSecrets(file: string): Record<string, string> {
  const secrets = new Map<string, string>();
  /** The number of the line that set each key. */
  const setOn = new Map<string, number>();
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
    const first = setOn.get(key);
    if (first !== undefined) throw new Error(`${where}: the key of line ${first} is set twice`);
    setOn.set(key, index + 1);
    secrets.set(key, parsed.value);
  }
  return Object.fromEntries(secrets);
}

/** Keys of a secrets file that say where the model service is, which model is asked and as whom. */
const HARMLESS_KEYS: readonly string[] = [
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION',
];
/** The model a name such as `haiku` stands for: `ANTHROPIC_DEFAULT_HAIKU_MODEL` and its like. */
const HARMLESS_MODEL_KEY = /^ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL$/;
/** What the name of a credential holds, in any case. A name with such a word is no model setting. */
const CREDENTIAL_WORD = /KEY|TOKEN|SECRET|PASSWORD|BEARER|CREDENTIAL/i;
/** How the keys of the agent's own switches and numbers start and end. */
const SWITCH_PREFIXES: readonly string[] = ['CLAUDE_CODE_', 'BASH_', 'MCP_', 'DISABLE_'];
const SWITCH_SUFFIXES: readonly string[] = ['_TIMEOUT_MS', '_MAX_RETRIES'];
/**
 * What a switch or a number of the agent holds: a whole or decimal number, with a minus sign in
 * front when it is below zero, or one of the words `true`, `false`, `yes`, `no`, `on` and `off`
 * in any case. Nothing else: no exponent, no other base, no sign of grouping, no space.
 */
const SWITCH_OR_NUMBER = /^(?:-?[0-9]+(?:\.[0-9]+)?|true|false|yes|no|on|off)$/i;

/** Whether a key of a secrets file is one of the agent's own switches and numbers, by its name. */
function isSwitchKey(key: string): boolean {
  return (
    SWITCH_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    SWITCH_SUFFIXES.some((suffix) => key.endsWith(suffix))
  );
}

/** Whether what a secrets file holds under a key is a secret. */
function isSecret(key: string, value: string): boolean {
  // Under a key of the agent's switches the value decides, whatever else the name holds.
  if (isSwitchKey(key)) return !SWITCH_OR_NUMBER.test(value);
  if (CREDENTIAL_WORD.test(key)) return true;
  return !HARMLESS_KEYS.includes(key) && !HARMLESS_MODEL_KEY.test(key);
}

/**
 * Whether a text is written the way a credential of Amazon Bedrock is: in visible ASCII
 * characters only. A Bedrock key, an access key, its secret and a session token hold nothing
 * else; a space, a control character, a zero-width space a paste brought along or a letter of
 * another script makes a value that works in no agent, with nothing to see. The one rule of
 * it for `init`, which refuses such a key, and for `doctor`, which says so of one that is stored.
 */
export function isCredentialText(value: string): boolean {
  return /^[\x21-\x7E]+$/.test(value);
}

/**
 * The values of a secrets file that must never be shown or logged, each once, in the order of the
 * file. Whoever shows or logs anything strikes these out, and only these: a region, a model id or
 * the name of a profile is no secret, and struck out it would take ordinary words with it.
 *
 * Every value is a secret unless it is known to be none:
 * - whatever stands under a region or model setting (`AWS_REGION`, `AWS_DEFAULT_REGION`,
 *   `ANTHROPIC_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION` and
 *   `ANTHROPIC_DEFAULT_*_MODEL`) or under `AWS_PROFILE`. A name of the last form that holds KEY,
 *   TOKEN, SECRET, PASSWORD, BEARER or CREDENTIAL, in any case, is no model setting and holds a
 *   secret (`ANTHROPIC_DEFAULT_TOKEN_MODEL`);
 * - a switch or a number under a key of the agent's own switches and numbers: a key that starts
 *   with `CLAUDE_CODE_`, `BASH_`, `MCP_` or `DISABLE_`, or ends in `_TIMEOUT_MS` or
 *   `_MAX_RETRIES`. A number is whole or decimal (`128000`, `0.5`, `-1`); a switch is `true`,
 *   `false`, `yes`, `no`, `on` or `off`, in any case.
 *
 * Under a key of the agent's switches the value alone decides. Anything that is no switch and no
 * number is a secret there: such a key can as well hold the address of a proxy with a password in
 * it. And a switch or a number is none there, also when the name holds a credential word
 * (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`): struck out, a number takes its digits out of everything that
 * is shown.
 *
 * That list is all that is harmless. A key that is not on it holds a secret, a number as much as
 * a word, and also a key nobody has heard of yet, so a new credential variable is a secret from
 * its first day. Keys are compared as they are written: `aws_region` is not `AWS_REGION`. Empty
 * values are left out.
 */
export function secretValues(secrets: Readonly<Record<string, string>>): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value === 'string' && value !== '' && isSecret(key, value)) values.add(value);
  }
  return [...values];
}
