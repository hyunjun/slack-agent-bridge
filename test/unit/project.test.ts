import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { createLaunch, createProjects, LaunchError } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { ConfigError, parseConfig, readConfigFile } from '../../src/config.ts';
import { projectChoiceCard } from '../../src/core/render.ts';
import type { SessionRecord } from '../../src/core/types.ts';
import type { ProjectDeps, ProjectResult } from '../../src/project.ts';
import {
  AT_WORK_MS,
  addProject,
  listProjects,
  moveProject,
  removeProject,
  renameProject,
  setDefaultProject,
} from '../../src/project.ts';

/** Hard limit of one test: a form that waits for a file fails its test instead of hanging. */
const LIMIT = { timeout: 60_000 };

/** The workspace, its owner and a channel of it, as the configuration names them. No line may hold one. */
const TEAM = 'T0000000001';
const OWNER = 'U0000000001';
const LOG_CHANNEL = 'C0000000001';

/** Planted in every argument a test makes up that is refused; no line may repeat it. */
const MARKER = 'marker-7f3a';

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const HANGUL = /[가-힣]/;

/** A check that depends on a permission the system denies cannot be made by an account that is denied nothing. */
const NOTHING_DENIED: string | false =
  process.getuid?.() === 0 ? 'this account reads and writes everything' : false;
const DENIED = { ...LIMIT, skip: NOTHING_DENIED };

// ----------------------------------------------------------------------------- what the command says

const NO_CONFIG = 'config.json 파일이 없습니다. 먼저 init 명령으로 이 머신을 설정해 주세요.';
/** What every form says of a `config.json` that is there and cannot be read: `doctor` says what is wrong, and no form of `init` is named. */
const unreadable = (why: string): string =>
  `config.json을 설정으로 읽을 수 없습니다 (${why}). doctor 명령으로 원인을 확인해 고쳐 주세요.`;

const NOT_A_DIRECTORY = '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.';
const THROUGH_A_LINK = '프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.';
const NOT_RESOLVED = '프로젝트 디렉터리의 경로를 확인할 수 없습니다.';
const HOME_OR_ABOVE = '홈 디렉터리나 그 위의 디렉터리는 작업 디렉터리로 쓸 수 없습니다.';
const PROTECTED = '보호된 경로는 작업 디렉터리로 쓸 수 없습니다.';
const HOLDS_THE_BRIDGE = '브리지의 설정·상태 디렉터리를 포함하는 경로는 작업 디렉터리로 쓸 수 없습니다.';
const BEHIND_A_LINK = '경로의 ".."이 심볼릭 링크를 거칩니다. ".." 없이 실제 경로를 적어 주세요.';
const PATH_RULE =
  '설정이 받지 않는 경로입니다. 제어 문자나 * ? [ ] { } 문자가 있는 경로, ' +
  '홈 디렉터리와 그 위의 디렉터리, 보호된 경로와 그것을 포함하는 디렉터리는 등록할 수 없습니다.';
const registered = (alias: string): string =>
  `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 별칭을 그대로 쓰면 됩니다.`;
const registeredUnderAnother = (alias: string): string =>
  `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 별칭을 그대로 쓰면 됩니다. ` +
  `별칭을 바꾸려면 project rename ${alias} <새 별칭>을 실행해 주세요.`;
const registeredUnusable = (alias: string): string =>
  `이미 등록된 디렉터리입니다 (별칭: ${alias}). 그 프로젝트는 지금 쓸 수 없습니다. ` +
  `project list로 이유를 확인하고, 디렉터리를 옮겼다면 project move ${alias} <디렉터리>를, ` +
  `더 쓰지 않는 등록이라면 project remove ${alias}를 실행해 주세요.`;

const NO_DEFAULT_ALIAS =
  '디렉터리 이름으로는 별칭을 정할 수 없습니다. project add <디렉터리> <별칭>처럼 별칭을 함께 적어 주세요.';
const ALIAS_RULE =
  '별칭은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, -, _만 쓸 수 있습니다. ' +
  '숫자만으로 된 이름과 다음 낱말은 쓸 수 없습니다: ' +
  'claude, codex, ask, auto, http, https, ftp, file, mailto, ws, wss, ssh, git, localhost';
const ALIAS_UNSEEN = '별칭에 제어 문자나 보이지 않는 문자가 섞여 있습니다.';
const taken = (alias: string, directory: string): string =>
  `이미 쓰이는 별칭입니다 (${alias}: ${directory}). 다른 별칭을 적어 주세요.`;

const notRegistered = (aliases: readonly string[]): string =>
  `등록되지 않은 별칭입니다. 등록된 별칭: ${aliases.join(', ')}`;
const isDefault = (alias: string): string =>
  '기본 프로젝트는 지울 수 없습니다. ' +
  '지우려면 먼저 project default <별칭>으로 다른 프로젝트를 기본 프로젝트로 정해 주세요. ' +
  `별칭을 바꾸려면 project rename ${alias} <새 별칭>을 실행해 주세요.`;
const SAME_ALIAS = '새 별칭이 지금 별칭과 같아 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.';
const SAME_DIRECTORY = '새 디렉터리가 지금 디렉터리와 같아 바꿀 것이 없습니다. 다른 디렉터리를 적어 주세요.';
const SAME_DEFAULT = '이미 기본 프로젝트여서 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.';

const NOT_WRITTEN = /^설정 파일을 쓰지 못했습니다 \([A-Z][A-Z0-9_]*\)\. 설정은 바뀌지 않았습니다\.$/;
const BUSY =
  '다른 명령이 설정 파일을 쓰는 중인 것 같아 아무것도 바꾸지 않았습니다. 잠시 뒤 다시 실행해 주세요.';
const CHANGED = '명령을 실행하는 사이에 설정 파일이 바뀌어 아무것도 바꾸지 않았습니다. 다시 실행해 주세요.';
const added = (alias: string, directory: string): string =>
  `프로젝트를 등록했습니다. 별칭: ${alias}, 디렉터리: ${directory}`;
const removed = (alias: string, directory: string): string =>
  `프로젝트 등록을 지웠습니다. 별칭: ${alias}, 디렉터리: ${directory}`;
const UNTOUCHED = '디렉터리와 그 안의 파일은 그대로 두었습니다.';
const renamed = (from: string, to: string, directory: string): string =>
  `프로젝트의 별칭을 바꿨습니다. 이전 별칭: ${from}, 새 별칭: ${to}, 디렉터리: ${directory}`;
const moved = (alias: string, from: string, to: string): string =>
  `프로젝트의 디렉터리를 바꿨습니다. 별칭: ${alias}, 이전 디렉터리: ${from}, 새 디렉터리: ${to}`;
const madeDefault = (alias: string, directory: string): string =>
  `기본 프로젝트를 바꿨습니다. 별칭: ${alias}, 디렉터리: ${directory}`;
const BACKED_UP = '이전 설정은 config.json.prev로 남겼습니다.';
const RESTART =
  '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.';
const THREADS =
  '이전 별칭으로 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
  '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.';
const MOVED_THREADS =
  '이전 디렉터리에서 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
  '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.';
const FIRST_CHOICE = '기본 프로젝트는 프로젝트를 묻는 카드에서 첫 번째 선택지입니다.';

// ----------------------------------------------------------------------------- the machine of a test

/**
 * A configuration as an owner keeps it: the sections in an order of their own, every setting a
 * project can have, a number in another spelling, and lines laid out by hand.
 */
const CONFIG = `{
  "notify": { "mentionAfterSec": 30 },
  "agents": { "claude": { "region": "us-east-1", "model": "a-model", "effort": "high" } },
  "projects": {
    "scratch": { "path": "~/agent-scratch" },
    "website": {
      "secretNames": [".env", "credentials.json"],
      "path": "~/projects/website",
      "instructions": false,
      "allowWrite": ["~/.npm"],
      "network": { "allowedDomains": ["registry.npmjs.org"] }
    }
  },
  "limits": { "dailyTokenCap": 2e7, "idleCloseSec": 120 },
  "defaults": { "project": "scratch", "agent": "claude" },
  "slack": { "ownerUserId": "${OWNER}", "teamId": "${TEAM}", "logChannelId": "${LOG_CHANNEL}" },
  "machine": { "name": "테스트 머신" }
}
`;

/** What `init --force` left in `config.json.bak`, where a test puts one there: no form changes it. */
const KEPT_BY_INIT = '{ "kept": "the configuration init --force replaced" }\n';

/** The text of `config.json` as the command writes it. */
const textOf = (json: unknown): string => `${JSON.stringify(json, null, 2)}\n`;

/** A configuration that was read from `text`, with `alias` put behind its projects for `path`. */
function withProject(text: string, alias: string, path: string): string {
  const json = JSON.parse(text);
  json.projects[alias] = { path };
  return textOf(json);
}

/** A configuration that was read from `text`, without the project of `alias`. */
function withoutProject(text: string, alias: string): string {
  const json = JSON.parse(text);
  delete json.projects[alias];
  return textOf(json);
}

/**
 * A configuration that was read from `text`, with the project of `alias` under the alias `to`:
 * where it stood among the projects, and named by `defaults.project` where that named it.
 */
function withAlias(text: string, alias: string, to: string): string {
  const json = JSON.parse(text);
  json.projects = Object.fromEntries(
    Object.entries(json.projects).map(([key, project]) => [key === alias ? to : key, project]),
  );
  if (json.defaults.project === alias) json.defaults.project = to;
  return textOf(json);
}

/**
 * A configuration that was read from `text`, with the project of `alias` in the directory
 * `path`: where it stood among the projects, with every other setting it has.
 */
function withDirectory(text: string, alias: string, path: string): string {
  const json = JSON.parse(text);
  json.projects[alias].path = path;
  return textOf(json);
}

/** A configuration that was read from `text`, with the project of `alias` as its default project. */
function withDefault(text: string, alias: string): string {
  const json = JSON.parse(text);
  json.defaults.project = alias;
  return textOf(json);
}

/** Opens every directory below `dir` to its owner, so that it can be removed. */
function unlock(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(dir, entry.name));
    }
  } catch {
    // What cannot be opened is left to the removal, which then says what is wrong.
  }
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    unlock(home);
    rmSync(home, { recursive: true, force: true });
  }
});

/** An empty home directory below the system's temporary directory, removed after the test. */
function newHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-project-')));
  homes.push(home);
  return home;
}

type Machine = {
  home: string;
  /** The configuration directory, and the two files of the command in it. */
  dir: string;
  file: string;
  backup: string;
  /** Where `init --force` keeps the configuration it replaced: no file of the command. */
  kept: string;
  /** The command is started in the home directory unless the test says otherwise. */
  deps: ProjectDeps;
};

/** Puts a file in its place with its mode, whatever the mask of the process is. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

/**
 * A machine that is set up: the configuration, with a mode others can read it by, the two
 * secrets files and a state file beside it, and the directories of the two projects.
 * @param config The text of `config.json`; null leaves the configuration directory out.
 */
function machine(config: string | null = CONFIG): Machine {
  const home = newHome();
  const dir = join(home, '.config', 'slack-agent-bridge');
  const file = join(dir, 'config.json');
  if (config !== null) {
    place(file, config, 0o644);
    place(join(dir, 'slack.env'), 'SLACK_BOT_TOKEN=not-a-token\nSLACK_APP_TOKEN=not-a-token\n');
    place(join(dir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-key\n');
    place(join(home, '.local', 'state', 'slack-agent-bridge', 'state.json'), '{}\n');
  }
  mkdirSync(join(home, 'agent-scratch'));
  mkdirSync(join(home, 'projects', 'website'), { recursive: true });
  return {
    home,
    dir,
    file,
    backup: `${file}.prev`,
    kept: `${file}.bak`,
    deps: { home, cwd: () => home },
  };
}

/**
 * Everything below a directory: every entry with its kind and its mode, a file with the moment
 * it was last written and what it holds, and a directory with the moment an entry was last put
 * into it or taken out of it. So it also tells a file that was written anew with what it held,
 * and a file that was made and removed again.
 */
function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o777).toString(8);
      const key = `${prefix}${name}`;
      if (stat.isSymbolicLink()) {
        entries[key] = `link to ${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        entries[key] = `directory ${mode} changed at ${stat.mtimeMs}`;
        if ((stat.mode & 0o500) === 0o500) walk(path, `${key}/`);
      } else if (stat.isFile()) {
        const content =
          (stat.mode & 0o400) === 0 ? 'not readable' : JSON.stringify(readFileSync(path, 'utf8'));
        entries[key] = `file ${mode} number ${stat.ino} written at ${stat.mtimeMs} ${content}`;
      } else {
        // A named pipe has no content to read: whoever opened it would wait for a writer.
        entries[key] = `no regular file ${mode}`;
      }
    }
  };
  walk(root, '');
  return entries;
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

/** The configuration directory below a home directory, as a snapshot names it. */
const CONFIG_DIR = '.config/slack-agent-bridge';

/**
 * The entries of two snapshots that differ, by their names. The configuration directory itself
 * is left out: it changes with every file that is put into it or taken out of it.
 */
function touched(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => key !== CONFIG_DIR && before[key] !== after[key])
    .sort();
}

/** What the command changes when it does what it was asked: its two files. */
const ITS_OWN: readonly string[] = [`${CONFIG_DIR}/config.json`, `${CONFIG_DIR}/config.json.prev`];

/** The project of an alias as the daemon will open it: where its working directory really is. */
function opened(m: Machine, alias: string): string {
  const config = readConfigFile(m.file, { home: m.home });
  return createProjects({
    config,
    env: { home: m.home },
    io: createPathIo({ home: m.home }),
    base: { path: '/usr/bin:/bin', home: m.home, tmpdir: join(m.home, 'tmp') },
    agentSecrets: {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }).open(alias).cwd;
}

/**
 * The program of a process that runs one form of the command for the account of a home
 * directory, started in that directory: it prints what the form returned.
 */
const FORM_SCRIPT = [
  `import { addProject, listProjects, moveProject, removeProject, renameProject, setDefaultProject } from ${JSON.stringify(new URL('../../src/project.ts', import.meta.url).href)};`,
  'const [form, home, ...args] = process.argv.slice(1);',
  'const deps = { home, cwd: () => home };',
  'const forms = {',
  '  add: () => addProject(deps, args[0], args[1]),',
  '  list: () => listProjects(deps),',
  '  remove: () => removeProject(deps, args[0]),',
  '  rename: () => renameProject(deps, args[0], args[1]),',
  '  move: () => moveProject(deps, args[0], args[1]),',
  '  default: () => setDefaultProject(deps, args[0]),',
  '};',
  'process.stdout.write(JSON.stringify(forms[form]()));',
].join('\n');

/** The forms of the command, by the word that names each. */
type Form = 'add' | 'list' | 'remove' | 'rename' | 'move' | 'default';

/**
 * One form of the command for the account of `home`, started in that directory, in a process of
 * its own with a time limit. A form that waits for a file ends with that process, and the test
 * fails instead of holding the suite for ever.
 */
function elsewhere(form: Form, home: string, args: readonly string[] = []): ProjectResult {
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', FORM_SCRIPT, form, home, ...args],
    {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    },
  );
  return JSON.parse(output);
}

/**
 * One form in a process of its own, like `elsewhere`, without waiting for it: the processes of
 * several calls run at the same time.
 */
function meanwhile(form: Form, home: string, args: readonly string[]): Promise<ProjectResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=module', '--eval', FORM_SCRIPT, form, home, ...args],
      { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 40_000, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error === null) resolve(JSON.parse(stdout));
        else reject(error);
      },
    );
  });
}

function mkfifo(path: string): void {
  execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
}

/** Sets or clears a flag of a file, as macOS has them: `uchg` keeps a file from being changed, renamed or replaced. */
function chflags(flag: 'uchg' | 'nouchg', path: string): void {
  execFileSync('chflags', [flag, path], { env: { PATH: '/usr/bin:/bin' } });
}

/**
 * The six forms, each with arguments it would take on the machine of a test: as it is run
 * here, and as the same arguments are typed for a process of its own.
 */
const FORMS: readonly (readonly [
  name: Form,
  run: (deps: ProjectDeps) => ProjectResult,
  args: readonly string[],
])[] = [
  ['add', (deps) => addProject(deps, '~/projects', 'more'), ['~/projects', 'more']],
  ['list', (deps) => listProjects(deps), []],
  ['remove', (deps) => removeProject(deps, 'website'), ['website']],
  ['rename', (deps) => renameProject(deps, 'website', 'site'), ['website', 'site']],
  ['move', (deps) => moveProject(deps, 'website', '~/projects'), ['website', '~/projects']],
  ['default', (deps) => setDefaultProject(deps, 'website'), ['website']],
];

// ----------------------------------------------------------------------------- add

describe('addProject: a directory that is registered', () => {
  type Row = {
    what: string;
    /** What the test puts into the home directory before the command runs. */
    arrange?: (home: string) => void;
    /** The directory as it is typed. `outside` is a directory that is not below the home directory. */
    directory: (home: string, outside: string) => string;
    alias?: string;
    /** Where the command is started; the home directory unless the row says otherwise. */
    cwd?: (home: string) => string;
    /** The alias the project is registered under, and its directory as `config.json` holds it. */
    registers: (home: string, outside: string) => readonly [alias: string, path: string];
    /** Where the working directory of the project really is. */
    at: (home: string, outside: string) => string;
  };

  const table: readonly Row[] = [
    {
      what: 'a directory below the home directory, by its absolute path: written with ~, under its last name',
      directory: (home) => join(home, 'bookmarks'),
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory that is typed with ~',
      directory: () => '~/bookmarks',
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory that is typed relative to where the command was started',
      directory: () => 'bookmarks',
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a relative directory with separators and dots that name nothing',
      directory: () => './/bookmarks/./',
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory beside the one the command was started in',
      directory: () => '../bookmarks',
      cwd: (home) => join(home, 'projects'),
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'the directory the command was started in, by a dot: its last name is the alias',
      arrange: (home) => mkdirSync(join(home, 'work', 'My Repo'), { recursive: true }),
      directory: () => '.',
      cwd: (home) => join(home, 'work', 'My Repo'),
      registers: () => ['my-repo', '~/work/My Repo'],
      at: (home) => join(home, 'work', 'My Repo'),
    },
    {
      what: 'a directory with an alias that is typed',
      directory: () => '~/bookmarks',
      alias: 'bm',
      registers: () => ['bm', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory whose name makes no alias, with an alias that is typed',
      arrange: (home) => mkdirSync(join(home, '북마크')),
      directory: () => '~/북마크',
      alias: 'bookmarks-ko',
      registers: () => ['bookmarks-ko', '~/북마크'],
      at: (home) => join(home, '북마크'),
    },
    {
      what: 'an alias that is a name every object has',
      directory: () => '~/bookmarks',
      alias: 'constructor',
      registers: () => ['constructor', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory outside the home directory: written by its absolute path',
      directory: (_home, outside) => outside,
      registers: (_home, outside) => ['shared-notes', outside],
      at: (_home, outside) => outside,
    },
    {
      what: 'a directory inside one that is registered',
      arrange: (home) => mkdirSync(join(home, 'projects', 'website', 'docs')),
      directory: () => 'projects/website/docs',
      registers: () => ['docs', '~/projects/website/docs'],
      at: (home) => join(home, 'projects', 'website', 'docs'),
    },
    {
      what: 'a ".." behind a symbolic link that leads back to the same place',
      arrange: (home) => symlinkSync(join(home, 'projects'), join(home, 'jump')),
      directory: () => 'jump/../bookmarks',
      registers: () => ['bookmarks', '~/bookmarks'],
      at: (home) => join(home, 'bookmarks'),
    },
    {
      what: 'a directory whose name holds what is no letter of an alias: the alias is made of the rest',
      arrange: (home) => mkdirSync(join(home, '.dot files (copy)')),
      directory: () => '~/.dot files (copy)',
      registers: () => ['dot-files-copy', '~/.dot files (copy)'],
      at: (home) => join(home, '.dot files (copy)'),
    },
  ];

  for (const row of table) {
    it(row.what, LIMIT, () => {
      const m = machine();
      mkdirSync(join(m.home, 'bookmarks'));
      const outside = join(newHome(), 'Shared Notes');
      mkdirSync(outside);
      row.arrange?.(m.home);
      const cwd = row.cwd?.(m.home) ?? m.home;
      const before = snapshot(m.home);

      const result = addProject({ home: m.home, cwd: () => cwd }, row.directory(m.home, outside), row.alias);

      const [alias, path] = row.registers(m.home, outside);
      assert.deepEqual(result, { outcome: 'done', lines: [added(alias, path), BACKED_UP, RESTART] });
      // The project stands behind the ones that were there, and everything else is what it was.
      assert.equal(readFileSync(m.file, 'utf8'), withProject(CONFIG, alias, path));
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), [
        'scratch',
        'website',
        alias,
      ]);
      // The file as it was is beside it, and nothing else of the home directory was touched.
      assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      // The daemon reads the file and opens the project where the directory really is.
      assert.equal(opened(m, alias), row.at(m.home, outside));
    });
  }

  it(
    'asks for the directory the command was started in only for a directory that is typed relative',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(join(m.home, 'bookmarks'));
      const nowhere = (): string => assert.fail('the directory the command was started in was asked for');

      const absolute = addProject({ home: m.home, cwd: nowhere }, join(m.home, 'bookmarks'), 'one');
      const withTilde = addProject({ home: m.home, cwd: nowhere }, '~/bookmarks/../projects', 'two');

      assert.deepEqual(
        [absolute.lines[0], withTilde.lines[0]],
        [added('one', '~/bookmarks'), added('two', '~/projects')],
      );
    },
  );

  it('keeps every key and its order, and writes a number as a number', LIMIT, () => {
    const m = machine();
    mkdirSync(join(m.home, 'bookmarks'));

    addProject(m.deps, 'bookmarks');

    const before = JSON.parse(CONFIG);
    const after = JSON.parse(readFileSync(m.file, 'utf8'));
    assert.deepEqual(Object.keys(after), [
      'notify',
      'agents',
      'projects',
      'limits',
      'defaults',
      'slack',
      'machine',
    ]);
    assert.deepEqual(Object.keys(after.projects.website), [
      'secretNames',
      'path',
      'instructions',
      'allowWrite',
      'network',
    ]);
    assert.deepEqual(Object.keys(after.slack), ['ownerUserId', 'teamId', 'logChannelId']);
    assert.deepEqual(Object.keys(after.defaults), ['project', 'agent']);
    assert.equal(after.limits.dailyTokenCap, 20_000_000);
    assert.deepEqual({ ...after, projects: before.projects }, before, 'nothing but the projects differs');
    assert.deepEqual(after.projects, { ...before.projects, bookmarks: { path: '~/bookmarks' } });
    // The project holds its path and nothing else: every other setting is the default of the configuration.
    assert.deepEqual(readConfigFile(m.file, { home: m.home }).projects.bookmarks, {
      path: join(m.home, 'bookmarks'),
      instructions: true,
    });
  });

  it(
    'adds one project after another, each behind the ones before it, and keeps the last file as the backup',
    LIMIT,
    () => {
      const m = machine();
      for (const name of ['one', 'two', 'three']) mkdirSync(join(m.home, name));

      addProject(m.deps, 'one');
      addProject(m.deps, 'two');
      const second = readFileSync(m.file, 'utf8');
      addProject(m.deps, 'three');

      assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), [
        'scratch',
        'website',
        'one',
        'two',
        'three',
      ]);
      assert.equal(readFileSync(m.backup, 'utf8'), second, 'the older backup was replaced');
      assert.deepEqual(readdirSync(m.dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.prev',
        'slack.env',
      ]);
    },
  );

  it('creates nothing in the directory it registers, and leaves what is in it alone', LIMIT, () => {
    const m = machine();
    mkdirSync(join(m.home, 'bookmarks'), { mode: 0o755 });
    chmodSync(join(m.home, 'bookmarks'), 0o755);
    writeFileSync(join(m.home, 'bookmarks', 'README.md'), 'mine\n');
    const before = snapshot(join(m.home, 'bookmarks'));

    assert.equal(addProject(m.deps, 'bookmarks').outcome, 'done');

    assert.deepEqual(snapshot(join(m.home, 'bookmarks')), before);
    assert.equal(modeOf(join(m.home, 'bookmarks')), '755');
  });
});

describe('addProject: a directory or an alias that is refused', () => {
  type Row = {
    what: string;
    arrange?: (home: string) => void;
    directory: (home: string) => string;
    alias?: string;
    cwd?: () => string;
    says: string;
    /** Where the row cannot be checked: the reason. */
    skip?: (home: string) => string | undefined;
  };

  const directories: readonly Row[] = [
    { what: 'a place where nothing is', directory: () => 'nowhere', says: NOT_A_DIRECTORY },
    { what: 'a place below one where nothing is', directory: () => '~/no/such/place', says: NOT_A_DIRECTORY },
    {
      what: 'a file',
      arrange: (home) => writeFileSync(join(home, 'notes.txt'), 'notes\n'),
      directory: () => 'notes.txt',
      says: NOT_A_DIRECTORY,
    },
    {
      what: 'a symbolic link to a directory',
      arrange: (home) => {
        mkdirSync(join(home, 'real'));
        symlinkSync(join(home, 'real'), join(home, 'link'));
      },
      directory: () => 'link',
      says: THROUGH_A_LINK,
    },
    {
      what: 'a directory below a symbolic link',
      arrange: (home) => {
        mkdirSync(join(home, 'real', 'inside'), { recursive: true });
        symlinkSync(join(home, 'real'), join(home, 'link'));
      },
      directory: (home) => join(home, 'link', 'inside'),
      says: THROUGH_A_LINK,
    },
    {
      what: 'a symbolic link that leads nowhere',
      arrange: (home) => symlinkSync(join(home, 'missing'), join(home, 'link')),
      directory: () => 'link',
      says: THROUGH_A_LINK,
    },
    { what: 'the home directory, by its sign', directory: () => '~', says: HOME_OR_ABOVE },
    { what: 'the home directory, by its path', directory: (home) => home, says: HOME_OR_ABOVE },
    {
      what: 'the home directory, by a dot where the command was started',
      directory: () => '.',
      says: HOME_OR_ABOVE,
    },
    { what: 'the directory above the home directory', directory: () => '~/..', says: HOME_OR_ABOVE },
    { what: 'the root', directory: () => '/', says: HOME_OR_ABOVE },
    {
      what: 'a protected path',
      arrange: (home) => mkdirSync(join(home, '.ssh')),
      directory: () => '~/.ssh',
      says: PROTECTED,
    },
    {
      what: 'a directory below a protected path',
      arrange: (home) => mkdirSync(join(home, '.aws', 'profiles'), { recursive: true }),
      directory: () => '.aws/profiles',
      says: PROTECTED,
    },
    {
      what: 'the configuration directory of the bridge',
      directory: () => '~/.config/slack-agent-bridge',
      says: PROTECTED,
    },
    {
      what: 'a directory that is named as a file of secrets is',
      arrange: (home) => mkdirSync(join(home, 'work', '.env'), { recursive: true }),
      directory: () => 'work/.env',
      says: PROTECTED,
    },
    {
      what: 'a directory that holds the configuration directory of the bridge',
      directory: () => '~/.config',
      says: HOLDS_THE_BRIDGE,
    },
    {
      what: 'a directory that holds the state directory of the bridge',
      directory: () => '~/.local/state',
      says: HOLDS_THE_BRIDGE,
    },
    {
      what: 'a directory that holds another protected path',
      arrange: (home) => mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true }),
      directory: () => '~/Library',
      says: PATH_RULE,
    },
    {
      what: 'a directory whose name holds a character of a pattern',
      arrange: (home) => mkdirSync(join(home, 'site[1]')),
      directory: () => 'site[1]',
      says: PATH_RULE,
    },
    {
      what: 'a directory whose name holds a line break',
      arrange: (home) => mkdirSync(join(home, 'two\nlines')),
      directory: () => 'two\nlines',
      says: PATH_RULE,
    },
    {
      what: 'a ".." behind a symbolic link that leads elsewhere: the system and the text name two places',
      arrange: (home) => {
        mkdirSync(join(home, 'elsewhere', 'deep'), { recursive: true });
        mkdirSync(join(home, 'elsewhere', 'target'));
        mkdirSync(join(home, 'target'));
        symlinkSync(join(home, 'elsewhere', 'deep'), join(home, 'jump'));
      },
      directory: () => 'jump/../target',
      says: BEHIND_A_LINK,
    },
    {
      what: 'a ".." behind a symbolic link that leads to itself: the system finds no place at all',
      arrange: (home) => {
        mkdirSync(join(home, 'target'));
        symlinkSync(join(home, 'loop'), join(home, 'loop'));
      },
      directory: () => 'loop/../target',
      says: BEHIND_A_LINK,
    },
    {
      what: 'a directory whose content the account cannot list, as the list and doctor say of a project',
      arrange: (home) => {
        mkdirSync(join(home, 'locked'));
        chmodSync(join(home, 'locked'), 0o300);
      },
      directory: () => 'locked',
      says: '디렉터리의 내용을 읽을 수 없습니다 (EACCES).',
      skip: () => (NOTHING_DENIED === false ? undefined : NOTHING_DENIED),
    },
    { what: 'an empty word', directory: () => '', says: NOT_RESOLVED },
    { what: 'a path that holds a NUL', directory: () => 'book\0marks', says: NOT_RESOLVED },
    {
      what: 'a relative directory when the system does not say where the command was started',
      directory: () => 'bookmarks',
      cwd: () => {
        throw Object.assign(new Error(`ENOENT: no such file or directory, uv_cwd ${MARKER}`), {
          code: 'ENOENT',
        });
      },
      says: '현재 디렉터리를 알 수 없어 상대 경로를 쓸 수 없습니다 (ENOENT). 절대 경로로 적어 주세요.',
    },
    {
      what: 'a relative directory when where the command was started is no absolute path',
      directory: () => 'bookmarks',
      cwd: () => 'somewhere/relative',
      says: '현재 디렉터리를 알 수 없어 상대 경로를 쓸 수 없습니다. 절대 경로로 적어 주세요.',
    },
  ];

  // The line names `project rename` where the command would have given the directory another
  // alias than the one it has: the alias that was typed, or without one the alias of its name.
  const registeredAlready: readonly Row[] = [
    {
      what: 'by the path the configuration has, whose last name is another alias than the one it has',
      directory: () => '~/agent-scratch',
      says: registeredUnderAnother('scratch'),
    },
    {
      what: 'by its absolute path, whose last name is the alias it has',
      directory: (home) => join(home, 'projects', 'website'),
      says: registered('website'),
    },
    {
      what: 'by another spelling of its path',
      directory: () => 'projects/./website//',
      says: registered('website'),
    },
    {
      what: 'with another alias',
      directory: () => '~/agent-scratch',
      alias: 'practice',
      says: registeredUnderAnother('scratch'),
    },
    {
      what: 'with another alias, which the configuration would refuse',
      directory: () => '~/agent-scratch',
      alias: `Not ${MARKER}`,
      says: registeredUnderAnother('scratch'),
    },
    {
      what: 'with another alias, which is taken',
      directory: () => '~/agent-scratch',
      alias: 'website',
      says: registeredUnderAnother('scratch'),
    },
    {
      what: 'with the alias it has',
      directory: () => '~/agent-scratch',
      alias: 'scratch',
      says: registered('scratch'),
    },
    {
      what: 'by a path whose last name makes no alias',
      arrange: (home) => symlinkSync(join(home, 'projects', 'website'), join(home, '2024')),
      directory: () => '2024',
      says: registered('website'),
    },
    {
      what: 'through a symbolic link: it is judged by the place it really is',
      arrange: (home) => symlinkSync(join(home, 'projects', 'website'), join(home, 'site')),
      directory: () => 'site',
      says: registeredUnderAnother('website'),
    },
    {
      what: 'through a symbolic link above it',
      arrange: (home) => symlinkSync(join(home, 'projects'), join(home, 'all')),
      directory: () => 'all/website',
      says: registered('website'),
    },
    {
      what: 'in another case, where the volume takes the two names for one',
      directory: () => '~/Agent-Scratch',
      says: registeredUnderAnother('scratch'),
      skip: (home) =>
        createPathIo({ home }).caseInsensitive ? undefined : 'this volume tells the two names apart',
    },
  ];

  const aliases: readonly Row[] = [
    {
      what: 'no alias, for a directory whose name is in another script',
      arrange: (home) => mkdirSync(join(home, '북마크')),
      directory: () => '~/북마크',
      says: NO_DEFAULT_ALIAS,
    },
    {
      what: 'no alias, for a directory whose name is digits only',
      arrange: (home) => mkdirSync(join(home, '2024')),
      directory: () => '2024',
      says: NO_DEFAULT_ALIAS,
    },
    {
      what: 'no alias, for a directory whose name is a reserved word',
      arrange: (home) => mkdirSync(join(home, 'work', 'Auto'), { recursive: true }),
      directory: () => 'work/Auto',
      says: NO_DEFAULT_ALIAS,
    },
    {
      what: 'no alias, for a directory whose name is a word ordinary text puts before a colon',
      arrange: (home) => mkdirSync(join(home, 'git')),
      directory: () => 'git',
      says: NO_DEFAULT_ALIAS,
    },
    ...[
      `Book${MARKER}`,
      `my ${MARKER}`,
      `-${MARKER}`,
      `_${MARKER}`,
      `web.${MARKER}`,
      `${MARKER}/site`,
      '2024',
      'auto',
      'claude',
      'git',
      'localhost',
      '__proto__',
      '',
    ].map(
      (alias): Row => ({
        what: `the alias ${JSON.stringify(alias)}, which the configuration refuses`,
        directory: () => 'bookmarks',
        alias,
        says: ALIAS_RULE,
      }),
    ),
    {
      what: 'an alias that holds a character nobody sees',
      directory: () => 'bookmarks',
      alias: `book${ZERO_WIDTH_SPACE}marks`,
      says: ALIAS_UNSEEN,
    },
    {
      what: 'an alias that breaks the rule in plain sight and holds a character nobody sees',
      directory: () => 'bookmarks',
      alias: `Book Marks ${MARKER}${String.fromCharCode(0x202e)}`,
      says: ALIAS_UNSEEN,
    },
    {
      what: 'an alias that is taken',
      directory: () => 'bookmarks',
      alias: 'website',
      says: taken('website', '~/projects/website'),
    },
    {
      what: 'no alias, for a directory whose last name is an alias that is taken',
      arrange: (home) => mkdirSync(join(home, 'other', 'Scratch'), { recursive: true }),
      directory: () => 'other/Scratch',
      says: taken('scratch', '~/agent-scratch'),
    },
    {
      what: 'a path the configuration refuses, under an alias it refuses as well: the path is said first',
      arrange: (home) => mkdirSync(join(home, 'site[1]')),
      directory: () => 'site[1]',
      alias: 'Not An Alias',
      says: PATH_RULE,
    },
  ];

  const groups: readonly (readonly [string, readonly Row[]])[] = [
    ['a directory the bridge or the configuration does not take', directories],
    ['a directory that is registered already', registeredAlready],
    ['an alias', aliases],
  ];
  for (const [group, rows] of groups) {
    describe(group, () => {
      for (const row of rows) {
        it(`${row.what}: one line says why, and nothing on disk is changed`, LIMIT, (t) => {
          const m = machine();
          mkdirSync(join(m.home, 'bookmarks'));
          place(m.backup, 'an older backup\n');
          row.arrange?.(m.home);
          const reason = row.skip?.(m.home);
          if (reason !== undefined) {
            t.skip(reason);
            return;
          }
          const before = snapshot(m.home);

          const result = addProject(
            { home: m.home, cwd: row.cwd ?? (() => m.home) },
            row.directory(m.home),
            row.alias,
          );

          assert.deepEqual(result, { outcome: 'refused', lines: [row.says] });
          assert.deepEqual(snapshot(m.home), before);
          assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
          assert.equal(readFileSync(m.backup, 'utf8'), 'an older backup\n');
        });
      }
    });
  }

  it(
    'takes a directory for registered by the place a project really is at, however the configuration spells its path',
    LIMIT,
    () => {
      // The configuration takes a path as it is written. One through a symbolic link, and one in
      // another case than the volume has it, name the place the link leads to and the volume finds.
      const json = JSON.parse(CONFIG);
      json.projects.linked = { path: '~/site' };
      json.projects.shouted = { path: '~/NOTES' };
      const m = machine(textOf(json));
      mkdirSync(join(m.home, 'real-site'));
      symlinkSync(join(m.home, 'real-site'), join(m.home, 'site'));
      mkdirSync(join(m.home, 'notes'));
      const before = snapshot(m.home);

      // The bridge opens no project through a link: that alias cannot be used as it is.
      assert.deepEqual(addProject(m.deps, '~/real-site'), {
        outcome: 'refused',
        lines: [registeredUnusable('linked')],
      });
      if (createPathIo({ home: m.home }).caseInsensitive) {
        assert.deepEqual(addProject(m.deps, '~/notes', 'quiet'), {
          outcome: 'refused',
          lines: [registeredUnderAnother('shouted')],
        });
      }
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  describe('says that the alias of a registered directory can be used as it is only where the project can be worked in', () => {
    type Row = {
      what: string;
      /** Makes the project `website` one that cannot be worked in, or leaves it as it is. */
      arrange: (home: string) => void;
      /** The directory of `website` as it is typed. */
      directory: string;
      says: string;
      denied?: true;
    };
    const rows: readonly Row[] = [
      {
        what: 'a project that opens: its alias is the one to use, or to change',
        arrange: () => {},
        directory: '~/projects/website',
        says: registeredUnderAnother('website'),
      },
      {
        what: 'a project whose directory is gone',
        arrange: (home) => rmSync(join(home, 'projects', 'website'), { recursive: true }),
        directory: '~/projects/website',
        says: registeredUnusable('website'),
      },
      {
        what: 'a project whose directory was moved away and left a symbolic link behind, typed where it is now',
        arrange: (home) => {
          rmSync(join(home, 'projects', 'website'), { recursive: true });
          mkdirSync(join(home, 'moved', 'website'), { recursive: true });
          symlinkSync(join(home, 'moved', 'website'), join(home, 'projects', 'website'));
        },
        directory: '~/moved/website',
        says: registeredUnusable('website'),
      },
      {
        what: 'a project with a directory it may write to that is reached through a symbolic link',
        arrange: (home) => symlinkSync(join(home, 'agent-scratch'), join(home, '.npm')),
        directory: 'projects/website',
        says: registeredUnusable('website'),
      },
      {
        what: 'a project whose directory cannot be listed',
        arrange: (home) => chmodSync(join(home, 'projects', 'website'), 0o300),
        directory: '~/projects/website',
        says: registeredUnusable('website'),
        denied: true,
      },
    ];
    for (const row of rows) {
      it(row.what, row.denied === true ? DENIED : LIMIT, () => {
        const m = machine();
        row.arrange(m.home);
        const before = snapshot(m.home);

        assert.deepEqual(addProject(m.deps, row.directory, 'again'), {
          outcome: 'refused',
          lines: [row.says],
        });
        assert.deepEqual(snapshot(m.home), before);
        // The line and the list agree on whether the project can be worked in.
        const listed = listProjects(m.deps).lines.find((line) => line.startsWith('website: ')) ?? '';
        assert.equal(listed.includes('✖'), row.says === registeredUnusable('website'), listed);
      });
    }

    it(
      'names a way that works for a directory that was moved: its project is moved there, and keeps every setting it has',
      LIMIT,
      () => {
        const m = machine();
        rmSync(join(m.home, 'projects', 'website'), { recursive: true });
        mkdirSync(join(m.home, 'moved', 'website'), { recursive: true });
        symlinkSync(join(m.home, 'moved', 'website'), join(m.home, 'projects', 'website'));
        assert.deepEqual(addProject(m.deps, '~/moved/website').lines, [registeredUnusable('website')]);

        assert.equal(moveProject(m.deps, 'website', '~/moved/website').outcome, 'done');

        assert.equal(opened(m, 'website'), join(m.home, 'moved', 'website'));
        assert.equal(readFileSync(m.file, 'utf8'), withDirectory(CONFIG, 'website', '~/moved/website'));
        assert.deepEqual(listProjects(m.deps).lines, [
          'scratch: ~/agent-scratch (기본)',
          'website: ~/moved/website',
        ]);
      },
    );

    it(
      'names a way that works for a registration that is no longer wanted: it is removed, and the directory can be registered anew',
      LIMIT,
      () => {
        const m = machine();
        rmSync(join(m.home, 'projects', 'website'), { recursive: true });
        mkdirSync(join(m.home, 'moved', 'website'), { recursive: true });
        symlinkSync(join(m.home, 'moved', 'website'), join(m.home, 'projects', 'website'));
        assert.deepEqual(addProject(m.deps, '~/moved/website', 'site').lines, [
          registeredUnusable('website'),
        ]);

        assert.equal(removeProject(m.deps, 'website').outcome, 'done');

        assert.deepEqual(
          addProject(m.deps, '~/moved/website', 'site').lines[0],
          added('site', '~/moved/website'),
        );
        assert.equal(opened(m, 'site'), join(m.home, 'moved', 'website'));
      },
    );

    it(
      'names a way that works for a directory that is to stand under another alias: its project is renamed',
      LIMIT,
      () => {
        const m = machine();
        assert.deepEqual(addProject(m.deps, '~/agent-scratch', 'practice').lines, [
          registeredUnderAnother('scratch'),
        ]);

        assert.equal(renameProject(m.deps, 'scratch', 'practice').outcome, 'done');

        // Asked for under the alias it has now, the directory stands as the person wanted it.
        assert.deepEqual(addProject(m.deps, '~/agent-scratch', 'practice').lines, [registered('practice')]);
        assert.equal(opened(m, 'practice'), join(m.home, 'agent-scratch'));
      },
    );
  });

  it(
    'refuses a directory by the place it really is where the home directory is reached through a link',
    LIMIT,
    () => {
      // The configuration compares paths as they are written, and takes these by their real paths.
      const real = machine();
      const link = join(newHome(), 'home');
      symlinkSync(real.home, link);
      mkdirSync(join(real.home, '.ssh', 'keys'), { recursive: true });
      mkdirSync(join(real.home, 'bookmarks'));
      const deps: ProjectDeps = { home: link, cwd: () => real.home };
      const before = snapshot(real.home);

      assert.deepEqual(addProject(deps, real.home), { outcome: 'refused', lines: [HOME_OR_ABOVE] });
      assert.deepEqual(addProject(deps, join(real.home, '.ssh', 'keys')), {
        outcome: 'refused',
        lines: [PROTECTED],
      });
      assert.deepEqual(addProject(deps, join(real.home, '.config')), {
        outcome: 'refused',
        lines: [HOLDS_THE_BRIDGE],
      });
      // Below the home directory as it is written, the path goes through the link.
      assert.deepEqual(addProject(deps, '~/bookmarks'), { outcome: 'refused', lines: [THROUGH_A_LINK] });
      assert.deepEqual(snapshot(real.home), before);

      // By its real path the directory is taken, and that path is what the configuration holds.
      const result = addProject(deps, 'bookmarks');
      assert.deepEqual(result.lines[0], added('bookmarks', join(real.home, 'bookmarks')));
      assert.equal(
        readFileSync(real.file, 'utf8'),
        withProject(CONFIG, 'bookmarks', join(real.home, 'bookmarks')),
      );
    },
  );
});

// ----------------------------------------------------------------------------- list

describe('listProjects', () => {
  it(
    'says one line for each project in the order of the configuration, and marks the default project',
    LIMIT,
    () => {
      const m = machine();
      const before = snapshot(m.home);

      assert.deepEqual(listProjects(m.deps), {
        outcome: 'done',
        lines: ['scratch: ~/agent-scratch (기본)', 'website: ~/projects/website'],
      });
      assert.deepEqual(snapshot(m.home), before, 'it changes nothing');
    },
  );

  it('follows the order of the file, not of the alphabet, wherever the default project stands', LIMIT, () => {
    const json = JSON.parse(CONFIG);
    json.projects = {
      zeta: { path: '~/z' },
      website: { path: '~/projects/website' },
      alpha: { path: '~/a' },
    };
    json.defaults.project = 'alpha';
    const m = machine(textOf(json));
    mkdirSync(join(m.home, 'z'));
    mkdirSync(join(m.home, 'a'));

    assert.deepEqual(listProjects(m.deps).lines, [
      'zeta: ~/z',
      'website: ~/projects/website',
      'alpha: ~/a (기본)',
    ]);
  });

  it('names a directory as the configuration spells it', LIMIT, () => {
    const shared = join(newHome(), 'shared');
    mkdirSync(shared);
    const json = JSON.parse(CONFIG);
    const m = machine();
    json.projects = {
      scratch: { path: '~/agent-scratch/' },
      absolute: { path: join(m.home, 'projects', 'website') },
      outside: { path: shared },
      dotted: { path: '~/./projects//website' },
    };
    place(m.file, textOf(json));

    assert.deepEqual(listProjects(m.deps).lines, [
      'scratch: ~/agent-scratch/ (기본)',
      `absolute: ${join(m.home, 'projects', 'website')}`,
      `outside: ${shared}`,
      'dotted: ~/./projects//website',
    ]);
  });

  describe('says behind a project that cannot be worked in why, as doctor says it, and is done all the same', () => {
    const rows: readonly (readonly [
      what: string,
      arrange: (home: string) => void,
      says: string,
      denied?: true,
    ])[] = [
      [
        'its directory is not there',
        (home) => rmSync(join(home, 'projects', 'website'), { recursive: true }),
        NOT_A_DIRECTORY,
      ],
      [
        'a file is in the place of its directory',
        (home) => {
          rmSync(join(home, 'projects', 'website'), { recursive: true });
          writeFileSync(join(home, 'projects', 'website'), 'a file');
        },
        NOT_A_DIRECTORY,
      ],
      [
        'a symbolic link is in the place of its directory',
        (home) => {
          rmSync(join(home, 'projects', 'website'), { recursive: true });
          symlinkSync(join(home, 'agent-scratch'), join(home, 'projects', 'website'));
        },
        THROUGH_A_LINK,
      ],
      [
        'a directory it may write to is reached through a symbolic link',
        (home) => symlinkSync(join(home, 'agent-scratch'), join(home, '.npm')),
        '프로젝트의 추가 쓰기 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
      ],
      [
        'its directory cannot be listed',
        (home) => chmodSync(join(home, 'projects', 'website'), 0o300),
        '디렉터리의 내용을 읽을 수 없습니다 (EACCES).',
        true,
      ],
    ];
    for (const [what, arrange, says, denied] of rows) {
      it(what, denied === true ? DENIED : LIMIT, () => {
        const m = machine();
        arrange(m.home);

        assert.deepEqual(listProjects(m.deps), {
          outcome: 'done',
          lines: ['scratch: ~/agent-scratch (기본)', `website: ~/projects/website ✖ ${says}`],
        });
      });
    }

    it('says so of the default project as of any other, behind its mark', LIMIT, () => {
      const m = machine();
      rmSync(join(m.home, 'agent-scratch'), { recursive: true });

      assert.deepEqual(listProjects(m.deps).lines, [
        `scratch: ~/agent-scratch (기본) ✖ ${NOT_A_DIRECTORY}`,
        'website: ~/projects/website',
      ]);
    });
  });
});

// ----------------------------------------------------------------------------- remove

describe('removeProject', () => {
  it(
    'takes the project out of the configuration, keeps the file as it was beside it, and leaves the directory alone',
    LIMIT,
    () => {
      const m = machine();
      writeFileSync(join(m.home, 'projects', 'website', 'index.html'), '<p>mine</p>\n');
      const before = snapshot(m.home);

      const result = removeProject(m.deps, 'website');

      assert.deepEqual(result, {
        outcome: 'done',
        lines: [removed('website', '~/projects/website'), UNTOUCHED, BACKED_UP, RESTART],
      });
      assert.equal(readFileSync(m.file, 'utf8'), withoutProject(CONFIG, 'website'));
      assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      assert.deepEqual([modeOf(m.file), modeOf(m.backup)], ['600', '600']);
      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      assert.equal(readFileSync(join(m.home, 'projects', 'website', 'index.html'), 'utf8'), '<p>mine</p>\n');
      // The daemon reads what is left.
      assert.deepEqual(Object.keys(readConfigFile(m.file, { home: m.home }).projects), ['scratch']);
    },
  );

  it(
    'removes a project whose directory is gone, and one between two others, and keeps the order of the rest',
    LIMIT,
    () => {
      const json = JSON.parse(CONFIG);
      json.projects = {
        one: { path: '~/one' },
        scratch: json.projects.scratch,
        gone: { path: '~/gone' },
        two: { path: '~/two' },
      };
      const m = machine(textOf(json));

      assert.equal(removeProject(m.deps, 'gone').lines[0], removed('gone', '~/gone'));

      assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), [
        'one',
        'scratch',
        'two',
      ]);
      assert.equal(readFileSync(m.file, 'utf8'), withoutProject(textOf(json), 'gone'));
    },
  );

  describe('refuses with one line that says why, and changes nothing on disk', () => {
    const rows: readonly (readonly [what: string, alias: string, says: string])[] = [
      ['an alias that is not registered', `no-${MARKER}`, notRegistered(['scratch', 'website'])],
      ['an alias in another case', 'Website', notRegistered(['scratch', 'website'])],
      ['an empty alias', '', notRegistered(['scratch', 'website'])],
      ['a name every object has', 'constructor', notRegistered(['scratch', 'website'])],
      ['another name every object has', 'toString', notRegistered(['scratch', 'website'])],
      ['the prototype', '__proto__', notRegistered(['scratch', 'website'])],
      ['a path in the place of an alias', '~/projects/website', notRegistered(['scratch', 'website'])],
      ['the project defaults.project names', 'scratch', isDefault('scratch')],
    ];
    for (const [what, alias, says] of rows) {
      it(what, LIMIT, () => {
        const m = machine();
        place(m.backup, 'an older backup\n');
        const before = snapshot(m.home);

        assert.deepEqual(removeProject(m.deps, alias), { outcome: 'refused', lines: [says] });
        assert.deepEqual(snapshot(m.home), before);
      });
    }
  });

  it('removes what was the default project once defaults.project names another one', LIMIT, () => {
    const json = JSON.parse(CONFIG);
    json.defaults.project = 'website';
    const m = machine(textOf(json));

    assert.deepEqual(removeProject(m.deps, 'website'), { outcome: 'refused', lines: [isDefault('website')] });
    assert.equal(removeProject(m.deps, 'scratch').outcome, 'done');
    assert.deepEqual(listProjects(m.deps).lines, ['website: ~/projects/website (기본)']);
  });

  it(
    'names a way that works for a default project that is to go: another project is made the default one, and it is removed',
    LIMIT,
    () => {
      const m = machine();
      assert.deepEqual(removeProject(m.deps, 'scratch').lines, [isDefault('scratch')]);

      assert.equal(setDefaultProject(m.deps, 'website').outcome, 'done');

      assert.equal(removeProject(m.deps, 'scratch').lines[0], removed('scratch', '~/agent-scratch'));
      assert.deepEqual(listProjects(m.deps).lines, ['website: ~/projects/website (기본)']);
      assert.equal(readConfigFile(m.file, { home: m.home }).defaults.project, 'website');
    },
  );

  it(
    'names a way that works for a default project that is only to get another alias: it is renamed, and is the default project still',
    LIMIT,
    () => {
      const m = machine();
      assert.deepEqual(removeProject(m.deps, 'scratch').lines, [isDefault('scratch')]);

      assert.equal(renameProject(m.deps, 'scratch', 'practice').outcome, 'done');

      assert.deepEqual(listProjects(m.deps).lines, [
        'practice: ~/agent-scratch (기본)',
        'website: ~/projects/website',
      ]);
      assert.equal(opened(m, 'practice'), join(m.home, 'agent-scratch'));
    },
  );
});

// ----------------------------------------------------------------------------- rename

describe('renameProject', () => {
  it(
    'gives the project its new alias where it stood, with every setting it has, and keeps the file as it was beside it',
    LIMIT,
    () => {
      const m = machine();
      writeFileSync(join(m.home, 'projects', 'website', 'index.html'), '<p>mine</p>\n');
      const settings = readConfigFile(m.file, { home: m.home }).projects.website;
      const before = snapshot(m.home);

      const result = renameProject(m.deps, 'website', 'site');

      assert.deepEqual(result, {
        outcome: 'done',
        lines: [renamed('website', 'site', '~/projects/website'), BACKED_UP, RESTART, THREADS],
      });
      assert.equal(readFileSync(m.file, 'utf8'), withAlias(CONFIG, 'website', 'site'));
      const written = JSON.parse(readFileSync(m.file, 'utf8'));
      assert.deepEqual(Object.keys(written.projects), ['scratch', 'site']);
      // What stands under the new alias is what stood under the old one, key for key and in its order.
      assert.deepEqual(written.projects.site, JSON.parse(CONFIG).projects.website);
      assert.deepEqual(Object.keys(written.projects.site), [
        'secretNames',
        'path',
        'instructions',
        'allowWrite',
        'network',
      ]);
      assert.equal(written.defaults.project, 'scratch', 'the default project is another one, and stays');
      assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      assert.deepEqual([modeOf(m.file), modeOf(m.backup)], ['600', '600']);
      // Nothing but its two files was touched: the directory and what is in it are as they were.
      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      // The daemon reads the file, and the project it finds under the new alias is the one it had.
      const config = readConfigFile(m.file, { home: m.home });
      assert.deepEqual(Object.keys(config.projects), ['scratch', 'site']);
      assert.deepEqual(config.projects.site, settings);
      assert.equal(opened(m, 'site'), join(m.home, 'projects', 'website'));
    },
  );

  describe('leaves the project where it stands among the others', () => {
    const rows: readonly (readonly [what: string, alias: string, order: readonly string[]])[] = [
      ['the first', 'one', ['renamed', 'scratch', 'gone', 'two']],
      ['the default project, between two others', 'scratch', ['one', 'renamed', 'gone', 'two']],
      ['one whose directory is gone', 'gone', ['one', 'scratch', 'renamed', 'two']],
      ['the last', 'two', ['one', 'scratch', 'gone', 'renamed']],
    ];
    for (const [what, alias, order] of rows) {
      it(what, LIMIT, () => {
        const json = JSON.parse(CONFIG);
        json.projects = {
          one: { path: '~/one' },
          scratch: json.projects.scratch,
          gone: { path: '~/gone' },
          two: { path: '~/two' },
        };
        const m = machine(textOf(json));

        assert.equal(renameProject(m.deps, alias, 'renamed').outcome, 'done');

        assert.deepEqual(Object.keys(JSON.parse(readFileSync(m.file, 'utf8')).projects), order);
        assert.equal(readFileSync(m.file, 'utf8'), withAlias(textOf(json), alias, 'renamed'));
        assert.deepEqual(Object.keys(readConfigFile(m.file, { home: m.home }).projects), order);
      });
    }
  });

  it(
    'makes defaults.project name the new alias where it named the old one, and leaves it where it names another project',
    LIMIT,
    () => {
      const m = machine();

      assert.deepEqual(renameProject(m.deps, 'scratch', 'practice'), {
        outcome: 'done',
        lines: [renamed('scratch', 'practice', '~/agent-scratch'), BACKED_UP, RESTART, THREADS],
      });

      const written = JSON.parse(readFileSync(m.file, 'utf8'));
      assert.deepEqual(written.defaults, { project: 'practice', agent: 'claude' });
      assert.deepEqual(Object.keys(written.defaults), ['project', 'agent']);
      assert.deepEqual(Object.keys(written.projects), ['practice', 'website']);
      assert.equal(readFileSync(m.file, 'utf8'), withAlias(CONFIG, 'scratch', 'practice'));
      // The daemon takes the file, and its default project is the one that was renamed.
      assert.equal(readConfigFile(m.file, { home: m.home }).defaults.project, 'practice');
      assert.deepEqual(listProjects(m.deps).lines, [
        'practice: ~/agent-scratch (기본)',
        'website: ~/projects/website',
      ]);

      assert.equal(renameProject(m.deps, 'website', 'site').outcome, 'done');
      assert.equal(JSON.parse(readFileSync(m.file, 'utf8')).defaults.project, 'practice');
    },
  );

  it(
    'changes nothing but the alias: every other key stays, in its order, and a number is written as a number',
    LIMIT,
    () => {
      const m = machine();

      renameProject(m.deps, 'scratch', 'practice');

      const before = JSON.parse(CONFIG);
      const after = JSON.parse(readFileSync(m.file, 'utf8'));
      assert.deepEqual(Object.keys(after), [
        'notify',
        'agents',
        'projects',
        'limits',
        'defaults',
        'slack',
        'machine',
      ]);
      assert.deepEqual(Object.keys(after.slack), ['ownerUserId', 'teamId', 'logChannelId']);
      assert.equal(after.limits.dailyTokenCap, 20_000_000);
      assert.deepEqual(
        { ...after, projects: before.projects, defaults: before.defaults },
        before,
        'nothing but the projects and the default project differs',
      );
      assert.deepEqual(after.projects, {
        practice: before.projects.scratch,
        website: before.projects.website,
      });
      assert.deepEqual(after.defaults, { ...before.defaults, project: 'practice' });
    },
  );

  it(
    'renames a project that cannot be worked in like any other, and makes no directory for it',
    LIMIT,
    () => {
      const m = machine();
      rmSync(join(m.home, 'projects', 'website'), { recursive: true });
      const before = snapshot(m.home);

      assert.equal(
        renameProject(m.deps, 'website', 'site').lines[0],
        renamed('website', 'site', '~/projects/website'),
      );

      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      assert.deepEqual(listProjects(m.deps).lines, [
        'scratch: ~/agent-scratch (기본)',
        `site: ~/projects/website ✖ ${NOT_A_DIRECTORY}`,
      ]);
    },
  );

  it('takes as the new alias what the configuration takes, also a name every object has', LIMIT, () => {
    for (const to of ['s', 'x-', '9lives', 'web_site', '2024-site', 'git2', 'constructor']) {
      const m = machine();

      assert.equal(
        renameProject(m.deps, 'website', to).lines[0],
        renamed('website', to, '~/projects/website'),
        to,
      );

      assert.equal(readFileSync(m.file, 'utf8'), withAlias(CONFIG, 'website', to), to);
      assert.equal(opened(m, to), join(m.home, 'projects', 'website'), to);
    }
  });

  it(
    'gives an alias back and sets the old one free: renamed twice, the configuration holds what it held',
    LIMIT,
    () => {
      const m = machine();

      assert.equal(renameProject(m.deps, 'scratch', 'practice').outcome, 'done');
      // The alias the project had is one another project can take.
      assert.equal(renameProject(m.deps, 'website', 'scratch').outcome, 'done');
      assert.deepEqual(listProjects(m.deps).lines, [
        'practice: ~/agent-scratch (기본)',
        'scratch: ~/projects/website',
      ]);
      const once = readFileSync(m.file, 'utf8');
      assert.equal(renameProject(m.deps, 'scratch', 'website').outcome, 'done');
      assert.equal(renameProject(m.deps, 'practice', 'scratch').outcome, 'done');

      assert.equal(readFileSync(m.file, 'utf8'), textOf(JSON.parse(CONFIG)));
      assert.equal(readFileSync(m.backup, 'utf8'), withAlias(once, 'scratch', 'website'));
    },
  );

  describe('refuses with one line that says why, and changes nothing on disk', () => {
    const NOT_REGISTERED = notRegistered(['scratch', 'website']);
    /** What the configuration takes for no alias, as a person might type it. */
    const refusedAliases: readonly string[] = [
      `Book${MARKER}`,
      `my ${MARKER}`,
      `-${MARKER}`,
      `_${MARKER}`,
      `web.${MARKER}`,
      `${MARKER}/site`,
      'Website',
      '2024',
      'auto',
      'claude',
      'git',
      'localhost',
      '__proto__',
      '',
    ];
    const rows: readonly (readonly [what: string, alias: string, to: string, says: string])[] = [
      ['an alias that is not registered', `no-${MARKER}`, 'other', NOT_REGISTERED],
      ['an alias in another case', 'Website', 'site', NOT_REGISTERED],
      ['an empty alias', '', 'site', NOT_REGISTERED],
      ['a name every object has', 'constructor', 'site', NOT_REGISTERED],
      ['the prototype', '__proto__', 'site', NOT_REGISTERED],
      ['a path in the place of an alias', '~/projects/website', 'site', NOT_REGISTERED],
      // What is wrong with the alias of the project is said before anything about the new one.
      ['an alias that is not registered, twice', `no-${MARKER}`, `no-${MARKER}`, NOT_REGISTERED],
      ['an alias that is not registered, for one that is taken', `no-${MARKER}`, 'scratch', NOT_REGISTERED],
      [
        'an alias that is not registered, for one the configuration refuses',
        `no-${MARKER}`,
        `Not ${MARKER}`,
        NOT_REGISTERED,
      ],
      ['the alias the project has', 'website', 'website', SAME_ALIAS],
      ['the alias the default project has', 'scratch', 'scratch', SAME_ALIAS],
      ['a new alias that is taken', 'website', 'scratch', taken('scratch', '~/agent-scratch')],
      [
        'a new alias that is taken, for the default project',
        'scratch',
        'website',
        taken('website', '~/projects/website'),
      ],
      ...refusedAliases.flatMap((to): [string, string, string, string][] => [
        [`the new alias ${JSON.stringify(to)}, which the configuration refuses`, 'website', to, ALIAS_RULE],
        [`the new alias ${JSON.stringify(to)} for the default project`, 'scratch', to, ALIAS_RULE],
      ]),
      ['a new alias that holds a character nobody sees', 'website', `si${ZERO_WIDTH_SPACE}te`, ALIAS_UNSEEN],
      [
        'a new alias that breaks the rule in plain sight and holds a character nobody sees',
        'scratch',
        `Site ${MARKER}${String.fromCharCode(0x202e)}`,
        ALIAS_UNSEEN,
      ],
    ];
    for (const [what, alias, to, says] of rows) {
      it(what, LIMIT, () => {
        const m = machine();
        place(m.backup, 'an older backup\n');
        const before = snapshot(m.home);

        assert.deepEqual(renameProject(m.deps, alias, to), { outcome: 'refused', lines: [says] });
        assert.deepEqual(snapshot(m.home), before);
        assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
        assert.equal(readFileSync(m.backup, 'utf8'), 'an older backup\n');
      });
    }
  });

  it(
    'says of the threads what holds: with the new configuration no session is opened that was started under the old alias',
    LIMIT,
    () => {
      const m = machine();
      assert.equal(renameProject(m.deps, 'website', 'site').lines.at(-1), THREADS);

      const launch = createLaunch({
        config: readConfigFile(m.file, { home: m.home }),
        env: { home: m.home },
        io: createPathIo({ home: m.home }),
        base: { path: '/usr/bin:/bin', home: m.home, tmpdir: join(m.home, 'tmp') },
        agentSecrets: {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const cwd = join(m.home, 'projects', 'website');
      /** A session of a thread as `state.json` keeps it, started in that project. */
      const session = (project: string): SessionRecord => ({
        id: 'ses_1',
        thread: { channel: 'D0000000001', threadTs: '1700000000.000100' },
        agent: 'claude',
        project,
        cwd,
        mode: 'ask',
        phase: 'dormant',
        title: 'a task',
        waiting: [],
        createdAt: 0,
        activeAt: 0,
        processGroups: [],
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });

      assert.throws(
        () => launch(session('website')),
        (error: unknown) => error instanceof LaunchError && error.message === '설정에 없는 프로젝트입니다.',
      );
      // A task that a new message starts runs under the new alias, in the same directory.
      assert.equal(launch(session('site')).fence.cwd, cwd);
    },
  );
});

// ----------------------------------------------------------------------------- move

describe('moveProject: a directory that is taken', () => {
  type Row = {
    what: string;
    /** What the test puts into the home directory before the command runs. */
    arrange?: (home: string) => void;
    /** The project that moves; `website` unless the row says otherwise. */
    alias?: 'scratch' | 'website';
    /** The directory as it is typed. `outside` is a directory that is not below the home directory. */
    directory: (home: string, outside: string) => string;
    /** Where the command is started; the home directory unless the row says otherwise. */
    cwd?: (home: string) => string;
    /** The directory as `config.json` holds it afterwards; `~/sites/web` unless the row says otherwise. */
    written?: (home: string, outside: string) => string;
    /** Where the working directory of the project really is afterwards; `sites/web` below the home directory unless the row says otherwise. */
    at?: (home: string, outside: string) => string;
  };

  const table: readonly Row[] = [
    {
      what: 'a directory below the home directory, by its absolute path: written with ~',
      directory: (home) => join(home, 'sites', 'web'),
    },
    { what: 'a directory that is typed with ~', directory: () => '~/sites/web' },
    {
      what: 'a directory that is typed relative to where the command was started',
      directory: () => 'sites/web',
    },
    {
      what: 'a relative directory with separators and dots that name nothing',
      directory: () => './/sites/./web/',
    },
    {
      what: 'a directory beside the one the command was started in',
      directory: () => '../sites/web',
      cwd: (home) => join(home, 'projects'),
    },
    {
      what: 'the directory the command was started in, by a dot',
      directory: () => '.',
      cwd: (home) => join(home, 'sites', 'web'),
    },
    {
      what: 'a ".." behind a symbolic link that leads back to the same place',
      arrange: (home) => symlinkSync(join(home, 'projects'), join(home, 'jump')),
      directory: () => 'jump/../sites/web',
    },
    {
      what: 'a directory outside the home directory: written by its absolute path',
      directory: (_home, outside) => outside,
      written: (_home, outside) => outside,
      at: (_home, outside) => outside,
    },
    {
      what: 'a directory whose name makes no alias: the project keeps the alias it has',
      arrange: (home) => mkdirSync(join(home, '북마크')),
      directory: () => '~/북마크',
      written: () => '~/북마크',
      at: (home) => join(home, '북마크'),
    },
    {
      what: 'a directory inside the one the project has',
      arrange: (home) => mkdirSync(join(home, 'projects', 'website', 'docs')),
      directory: () => 'projects/website/docs',
      written: () => '~/projects/website/docs',
      at: (home) => join(home, 'projects', 'website', 'docs'),
    },
    {
      what: 'the directory above the one the project has',
      directory: () => '~/projects',
      written: () => '~/projects',
      at: (home) => join(home, 'projects'),
    },
    {
      what: 'a directory inside the one of another project',
      arrange: (home) => mkdirSync(join(home, 'agent-scratch', 'inside')),
      directory: () => '~/agent-scratch/inside',
      written: () => '~/agent-scratch/inside',
      at: (home) => join(home, 'agent-scratch', 'inside'),
    },
    {
      what: 'a directory that holds the one of another project',
      alias: 'scratch',
      directory: () => '~/projects',
      written: () => '~/projects',
      at: (home) => join(home, 'projects'),
    },
    {
      what: 'the default project: it is the default project still',
      alias: 'scratch',
      directory: () => '~/sites/web',
    },
    {
      what: 'the place its directory was moved to, where a symbolic link was left behind: its own registration does not stand in the way',
      arrange: (home) => {
        rmSync(join(home, 'projects', 'website'), { recursive: true });
        symlinkSync(join(home, 'sites', 'web'), join(home, 'projects', 'website'));
      },
      directory: () => '~/sites/web',
    },
    {
      what: 'a project whose directory is gone',
      arrange: (home) => rmSync(join(home, 'projects', 'website'), { recursive: true }),
      directory: () => 'sites/web',
    },
  ];

  for (const row of table) {
    it(row.what, LIMIT, () => {
      const m = machine();
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
      const outside = join(newHome(), 'Shared Site');
      mkdirSync(outside);
      place(m.kept, KEPT_BY_INIT);
      row.arrange?.(m.home);
      const cwd = row.cwd?.(m.home) ?? m.home;
      const alias = row.alias ?? 'website';
      const before = snapshot(m.home);

      const result = moveProject({ home: m.home, cwd: () => cwd }, alias, row.directory(m.home, outside));

      const from = alias === 'website' ? '~/projects/website' : '~/agent-scratch';
      const path = row.written?.(m.home, outside) ?? '~/sites/web';
      assert.deepEqual(result, {
        outcome: 'done',
        lines: [moved(alias, from, path), BACKED_UP, RESTART, MOVED_THREADS],
      });
      // The project stands where it stood, with every setting it has, and everything else is what it was.
      assert.equal(readFileSync(m.file, 'utf8'), withDirectory(CONFIG, alias, path));
      // The file as it was is beside it under the command's own name, and what `init --force`
      // kept is as it was: nothing else of the home directory was touched.
      assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      assert.equal(readFileSync(m.kept, 'utf8'), KEPT_BY_INIT);
      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      // The daemon reads the file and opens the project where the directory really is.
      assert.equal(opened(m, alias), row.at?.(m.home, outside) ?? join(m.home, 'sites', 'web'));
    });
  }

  it(
    'asks for the directory the command was started in only for a directory that is typed relative, and never for an alias that is not registered',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
      const nowhere = (): string => assert.fail('the directory the command was started in was asked for');
      const deps: ProjectDeps = { home: m.home, cwd: nowhere };

      const absolute = moveProject(deps, 'website', join(m.home, 'sites', 'web'));
      const withTilde = moveProject(deps, 'scratch', '~/sites/../projects');
      const unknown = moveProject(deps, `no-${MARKER}`, 'sites/web');

      assert.deepEqual(
        [absolute.lines[0], withTilde.lines[0], unknown.lines[0]],
        [
          moved('website', '~/projects/website', '~/sites/web'),
          moved('scratch', '~/agent-scratch', '~/projects'),
          notRegistered(['scratch', 'website']),
        ],
      );
    },
  );

  it('keeps every key and its order, and every setting of the project but its directory', LIMIT, () => {
    const m = machine();
    mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
    const had = readConfigFile(m.file, { home: m.home }).projects.website;

    moveProject(m.deps, 'website', 'sites/web');

    const before = JSON.parse(CONFIG);
    const after = JSON.parse(readFileSync(m.file, 'utf8'));
    assert.deepEqual(Object.keys(after), [
      'notify',
      'agents',
      'projects',
      'limits',
      'defaults',
      'slack',
      'machine',
    ]);
    assert.deepEqual(Object.keys(after.projects), ['scratch', 'website']);
    assert.deepEqual(Object.keys(after.projects.website), [
      'secretNames',
      'path',
      'instructions',
      'allowWrite',
      'network',
    ]);
    assert.equal(after.limits.dailyTokenCap, 20_000_000);
    assert.deepEqual({ ...after, projects: before.projects }, before, 'nothing but the projects differs');
    assert.deepEqual(after.projects, {
      scratch: before.projects.scratch,
      website: { ...before.projects.website, path: '~/sites/web' },
    });
    assert.deepEqual(after.defaults, before.defaults, 'the default project is not touched');
    // The daemon finds the project with the settings it had, in its new directory.
    assert.deepEqual(readConfigFile(m.file, { home: m.home }).projects.website, {
      ...had,
      path: join(m.home, 'sites', 'web'),
    });
  });

  it(
    'creates nothing in the directory the project moves to, and leaves the old directory and what is in it alone',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true, mode: 0o755 });
      chmodSync(join(m.home, 'sites', 'web'), 0o755);
      writeFileSync(join(m.home, 'sites', 'web', 'README.md'), 'mine\n');
      writeFileSync(join(m.home, 'projects', 'website', 'index.html'), '<p>mine</p>\n');
      const before = [snapshot(join(m.home, 'sites')), snapshot(join(m.home, 'projects'))];

      assert.equal(moveProject(m.deps, 'website', 'sites/web').outcome, 'done');

      assert.deepEqual([snapshot(join(m.home, 'sites')), snapshot(join(m.home, 'projects'))], before);
      assert.equal(modeOf(join(m.home, 'sites', 'web')), '755');
    },
  );

  it(
    'gives a directory back and sets the old one free: moved twice, the configuration holds what it held',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });

      assert.equal(moveProject(m.deps, 'website', 'sites/web').outcome, 'done');
      // The directory the project had is one another project can take.
      assert.equal(moveProject(m.deps, 'scratch', '~/projects/website').outcome, 'done');
      const once = readFileSync(m.file, 'utf8');
      assert.equal(moveProject(m.deps, 'scratch', '~/agent-scratch').outcome, 'done');
      assert.equal(moveProject(m.deps, 'website', '~/projects/website').outcome, 'done');

      assert.equal(readFileSync(m.file, 'utf8'), textOf(JSON.parse(CONFIG)));
      assert.equal(readFileSync(m.backup, 'utf8'), withDirectory(once, 'scratch', '~/agent-scratch'));
    },
  );

  it(
    'judges the directory as the working directory of the project that moves there: with the names that project has for files of secrets',
    LIMIT,
    () => {
      // `website` names `credentials.json` a file of secrets, `plain` names none, and `scratch`
      // has the names of every project that names none of its own.
      const json = JSON.parse(CONFIG);
      json.projects.plain = { path: '~/plain', secretNames: [] };
      const m = machine(textOf(json));
      for (const name of ['plain', 'work/credentials.json', 'work/.env']) {
        mkdirSync(join(m.home, name), { recursive: true });
      }

      assert.deepEqual(moveProject(m.deps, 'website', 'work/credentials.json').lines, [PROTECTED]);
      assert.deepEqual(moveProject(m.deps, 'scratch', 'work/.env').lines, [PROTECTED]);
      assert.equal(moveProject(m.deps, 'scratch', 'work/credentials.json').outcome, 'done');
      assert.equal(moveProject(m.deps, 'plain', 'work/.env').outcome, 'done');

      // What was taken is what the bridge opens, and no line of the list says otherwise.
      assert.equal(opened(m, 'scratch'), join(m.home, 'work', 'credentials.json'));
      assert.equal(opened(m, 'plain'), join(m.home, 'work', '.env'));
      assert.deepEqual(listProjects(m.deps).lines, [
        'scratch: ~/work/credentials.json (기본)',
        'website: ~/projects/website',
        'plain: ~/work/.env',
      ]);
    },
  );

  it(
    'looks at the directory and not at what the project may write to beside it: a project that could not be opened over that is moved, and cannot be opened over it still',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
      symlinkSync(join(m.home, 'agent-scratch'), join(m.home, '.npm'));
      const reason =
        '프로젝트의 추가 쓰기 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.';
      assert.deepEqual(listProjects(m.deps).lines.at(-1), `website: ~/projects/website ✖ ${reason}`);

      assert.equal(
        moveProject(m.deps, 'website', 'sites/web').lines[0],
        moved('website', '~/projects/website', '~/sites/web'),
      );

      assert.deepEqual(listProjects(m.deps).lines.at(-1), `website: ~/sites/web ✖ ${reason}`);
    },
  );

  describe('says of the threads what holds: with the new configuration no session is opened that was started in the old directory, and its thread is told that the place of the project has changed', () => {
    const rows: readonly (readonly [what: string, arrange: (home: string) => void])[] = [
      ['the old directory stands where it stood', () => {}],
      [
        'the directory was moved away, and a symbolic link was left where it stood',
        (home) => {
          rmSync(join(home, 'sites', 'web'), { recursive: true });
          renameSync(join(home, 'projects', 'website'), join(home, 'sites', 'web'));
          symlinkSync(join(home, 'sites', 'web'), join(home, 'projects', 'website'));
        },
      ],
      ['the old directory is gone', (home) => rmSync(join(home, 'projects', 'website'), { recursive: true })],
    ];
    for (const [what, arrange] of rows) {
      it(what, LIMIT, () => {
        const m = machine();
        mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
        const launchOf = (): ReturnType<typeof createLaunch> =>
          createLaunch({
            config: readConfigFile(m.file, { home: m.home }),
            env: { home: m.home },
            io: createPathIo({ home: m.home }),
            base: { path: '/usr/bin:/bin', home: m.home, tmpdir: join(m.home, 'tmp') },
            agentSecrets: {},
            logger: { info: () => {}, warn: () => {}, error: () => {} },
          });
        /** A session of a thread as `state.json` keeps it, started in the project `website` in that directory. */
        const session = (cwd: string): SessionRecord => ({
          id: 'ses_1',
          thread: { channel: 'D0000000001', threadTs: '1700000000.000100' },
          agent: 'claude',
          project: 'website',
          cwd,
          mode: 'ask',
          phase: 'dormant',
          title: 'a task',
          waiting: [],
          createdAt: 0,
          activeAt: 0,
          processGroups: [],
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        });
        const old = join(m.home, 'projects', 'website');
        const now = join(m.home, 'sites', 'web');
        // The session was started while the project was where the configuration had it.
        assert.equal(launchOf()(session(old)).fence.cwd, old);
        arrange(m.home);

        assert.equal(moveProject(m.deps, 'website', '~/sites/web').lines.at(-1), MOVED_THREADS);

        assert.throws(
          () => launchOf()(session(old)),
          (error: unknown) =>
            error instanceof LaunchError &&
            error.message ===
              '이 작업을 시작한 뒤 프로젝트의 위치가 바뀌었습니다. 새 작업으로 시작해 주세요.',
        );
        // A task that a new message starts runs under the same alias, in the new directory.
        assert.equal(launchOf()(session(now)).fence.cwd, now);
      });
    }
  });
});

describe('moveProject: an alias or a directory that is refused', () => {
  type Row = {
    what: string;
    arrange?: (home: string) => void;
    /** The alias as it is typed; `website` unless the row says otherwise. */
    alias?: string;
    directory: (home: string) => string;
    cwd?: () => string;
    says: string;
    /** Where the row cannot be checked: the reason. */
    skip?: (home: string) => string | undefined;
  };

  const NOT_REGISTERED = notRegistered(['scratch', 'website']);
  const aliases: readonly Row[] = [
    ...[`no-${MARKER}`, 'Website', '', 'constructor', 'toString', '__proto__', '~/projects/website'].map(
      (alias): Row => ({
        what: `the alias ${JSON.stringify(alias)}, which is not registered`,
        alias,
        directory: () => '~/sites/web',
        says: NOT_REGISTERED,
      }),
    ),
    // What is wrong with the alias of the project is said before anything about the directory.
    {
      what: 'an alias that is not registered, for a directory that is not there',
      alias: `no-${MARKER}`,
      directory: () => `no-such-${MARKER}`,
      says: NOT_REGISTERED,
    },
    {
      what: 'an alias that is not registered, for the directory of a project',
      alias: `no-${MARKER}`,
      directory: () => '~/agent-scratch',
      says: NOT_REGISTERED,
    },
    {
      what: 'an alias that is not registered, where the system does not say where the command was started',
      alias: `no-${MARKER}`,
      directory: () => 'sites/web',
      cwd: () => {
        throw Object.assign(new Error(`ENOENT: uv_cwd ${MARKER}`), { code: 'ENOENT' });
      },
      says: NOT_REGISTERED,
    },
  ];

  const directories: readonly Row[] = [
    { what: 'a place where nothing is', directory: () => 'nowhere', says: NOT_A_DIRECTORY },
    { what: 'a place below one where nothing is', directory: () => '~/no/such/place', says: NOT_A_DIRECTORY },
    {
      what: 'a file',
      arrange: (home) => writeFileSync(join(home, 'notes.txt'), 'notes\n'),
      directory: () => 'notes.txt',
      says: NOT_A_DIRECTORY,
    },
    {
      what: 'a symbolic link to a directory',
      arrange: (home) => symlinkSync(join(home, 'sites', 'web'), join(home, 'link')),
      directory: () => 'link',
      says: THROUGH_A_LINK,
    },
    {
      what: 'a directory below a symbolic link',
      arrange: (home) => symlinkSync(join(home, 'sites'), join(home, 'link')),
      directory: (home) => join(home, 'link', 'web'),
      says: THROUGH_A_LINK,
    },
    {
      what: 'a symbolic link that leads nowhere',
      arrange: (home) => symlinkSync(join(home, 'missing'), join(home, 'link')),
      directory: () => 'link',
      says: THROUGH_A_LINK,
    },
    { what: 'the home directory, by its sign', directory: () => '~', says: HOME_OR_ABOVE },
    { what: 'the home directory, by its path', directory: (home) => home, says: HOME_OR_ABOVE },
    { what: 'the directory above the home directory', directory: () => '~/..', says: HOME_OR_ABOVE },
    { what: 'the root', directory: () => '/', says: HOME_OR_ABOVE },
    {
      what: 'a protected path',
      arrange: (home) => mkdirSync(join(home, '.ssh')),
      directory: () => '~/.ssh',
      says: PROTECTED,
    },
    {
      what: 'the configuration directory of the bridge',
      directory: () => '~/.config/slack-agent-bridge',
      says: PROTECTED,
    },
    {
      what: 'a directory that is named as a file of secrets is',
      arrange: (home) => mkdirSync(join(home, 'work', '.env'), { recursive: true }),
      directory: () => 'work/.env',
      says: PROTECTED,
    },
    {
      what: 'a directory that holds the configuration directory of the bridge',
      directory: () => '~/.config',
      says: HOLDS_THE_BRIDGE,
    },
    {
      what: 'a directory that holds the state directory of the bridge',
      directory: () => '~/.local/state',
      says: HOLDS_THE_BRIDGE,
    },
    {
      what: 'a directory that holds another protected path',
      arrange: (home) => mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true }),
      directory: () => '~/Library',
      says: PATH_RULE,
    },
    {
      what: 'a directory whose name holds a character of a pattern',
      arrange: (home) => mkdirSync(join(home, 'site[1]')),
      directory: () => 'site[1]',
      says: PATH_RULE,
    },
    {
      what: 'a directory whose name holds a line break',
      arrange: (home) => mkdirSync(join(home, 'two\nlines')),
      directory: () => 'two\nlines',
      says: PATH_RULE,
    },
    {
      what: 'a ".." behind a symbolic link that leads elsewhere: the system and the text name two places',
      arrange: (home) => {
        mkdirSync(join(home, 'elsewhere', 'deep'), { recursive: true });
        mkdirSync(join(home, 'elsewhere', 'target'));
        mkdirSync(join(home, 'target'));
        symlinkSync(join(home, 'elsewhere', 'deep'), join(home, 'jump'));
      },
      directory: () => 'jump/../target',
      says: BEHIND_A_LINK,
    },
    {
      what: 'a ".." behind a symbolic link that leads to itself: the system finds no place at all',
      arrange: (home) => {
        mkdirSync(join(home, 'target'));
        symlinkSync(join(home, 'loop'), join(home, 'loop'));
      },
      directory: () => 'loop/../target',
      says: BEHIND_A_LINK,
    },
    {
      what: 'a directory whose content the account cannot list, as the list and doctor say of a project',
      arrange: (home) => {
        mkdirSync(join(home, 'locked'));
        chmodSync(join(home, 'locked'), 0o300);
      },
      directory: () => 'locked',
      says: '디렉터리의 내용을 읽을 수 없습니다 (EACCES).',
      skip: () => (NOTHING_DENIED === false ? undefined : NOTHING_DENIED),
    },
    { what: 'an empty word', directory: () => '', says: NOT_RESOLVED },
    { what: 'a path that holds a NUL', directory: () => 'book\0marks', says: NOT_RESOLVED },
    {
      what: 'a relative directory when the system does not say where the command was started',
      directory: () => 'sites/web',
      cwd: () => {
        throw Object.assign(new Error(`ENOENT: no such file or directory, uv_cwd ${MARKER}`), {
          code: 'ENOENT',
        });
      },
      says: '현재 디렉터리를 알 수 없어 상대 경로를 쓸 수 없습니다 (ENOENT). 절대 경로로 적어 주세요.',
    },
    {
      what: 'a relative directory when where the command was started is no absolute path',
      directory: () => 'sites/web',
      cwd: () => 'somewhere/relative',
      says: '현재 디렉터리를 알 수 없어 상대 경로를 쓸 수 없습니다. 절대 경로로 적어 주세요.',
    },
  ];

  // The directory the configuration names for the project, written in whatever way.
  const itsOwn: readonly Row[] = [
    {
      what: 'by the path the configuration has',
      directory: () => '~/projects/website',
      says: SAME_DIRECTORY,
    },
    {
      what: 'by its absolute path',
      directory: (home) => join(home, 'projects', 'website'),
      says: SAME_DIRECTORY,
    },
    {
      what: 'by another spelling of its path',
      directory: () => 'projects/./website//',
      says: SAME_DIRECTORY,
    },
    {
      what: 'by a path with dots that lead back to it',
      directory: () => '~/agent-scratch/../projects/website',
      says: SAME_DIRECTORY,
    },
    {
      what: 'in another case, where the volume takes the two names for one',
      directory: () => '~/Projects/Website',
      says: SAME_DIRECTORY,
      skip: (home) =>
        createPathIo({ home }).caseInsensitive ? undefined : 'this volume tells the two names apart',
    },
    {
      what: 'by the path the configuration has, where a symbolic link stands there now',
      arrange: (home) => {
        rmSync(join(home, 'projects', 'website'), { recursive: true });
        symlinkSync(join(home, 'sites', 'web'), join(home, 'projects', 'website'));
      },
      directory: () => '~/projects/website',
      says: SAME_DIRECTORY,
    },
    {
      what: 'by the path the configuration has, where nothing is there any more',
      arrange: (home) => rmSync(join(home, 'projects', 'website'), { recursive: true }),
      directory: () => 'projects/website',
      says: SAME_DIRECTORY,
    },
    {
      what: 'for the default project',
      alias: 'scratch',
      directory: () => '~/agent-scratch',
      says: SAME_DIRECTORY,
    },
  ];

  const ofAnother: readonly Row[] = [
    {
      what: 'by the path the configuration has',
      directory: () => '~/agent-scratch',
      says: registered('scratch'),
    },
    {
      what: 'for the default project',
      alias: 'scratch',
      directory: (home) => join(home, 'projects', 'website'),
      says: registered('website'),
    },
    {
      what: 'through a symbolic link: it is judged by the place it really is',
      arrange: (home) => symlinkSync(join(home, 'agent-scratch'), join(home, 'practice')),
      directory: () => 'practice',
      says: registered('scratch'),
    },
    {
      what: 'in another case, where the volume takes the two names for one',
      directory: () => '~/Agent-Scratch',
      says: registered('scratch'),
      skip: (home) =>
        createPathIo({ home }).caseInsensitive ? undefined : 'this volume tells the two names apart',
    },
    {
      what: 'of a project that cannot be worked in: its alias is not one to use as it is',
      arrange: (home) => {
        rmSync(join(home, 'agent-scratch'), { recursive: true });
        mkdirSync(join(home, 'moved', 'scratch'), { recursive: true });
        symlinkSync(join(home, 'moved', 'scratch'), join(home, 'agent-scratch'));
      },
      directory: () => '~/moved/scratch',
      says: registeredUnusable('scratch'),
    },
  ];

  const groups: readonly (readonly [string, readonly Row[]])[] = [
    ['an alias that is not registered', aliases],
    ['a directory the bridge or the configuration does not take', directories],
    ['the directory the project has', itsOwn],
    ['the directory of another project', ofAnother],
  ];
  for (const [group, rows] of groups) {
    describe(group, () => {
      for (const row of rows) {
        it(`${row.what}: one line says why, and nothing on disk is changed`, LIMIT, (t) => {
          const m = machine();
          mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
          place(m.backup, 'an older backup\n');
          place(m.kept, KEPT_BY_INIT);
          row.arrange?.(m.home);
          const reason = row.skip?.(m.home);
          if (reason !== undefined) {
            t.skip(reason);
            return;
          }
          const before = snapshot(m.home);

          const result = moveProject(
            { home: m.home, cwd: row.cwd ?? (() => m.home) },
            row.alias ?? 'website',
            row.directory(m.home),
          );

          assert.deepEqual(result, { outcome: 'refused', lines: [row.says] });
          assert.deepEqual(snapshot(m.home), before);
          assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
          assert.equal(readFileSync(m.backup, 'utf8'), 'an older backup\n');
          assert.equal(readFileSync(m.kept, 'utf8'), KEPT_BY_INIT);
        });
      }
    });
  }

  it(
    'refuses the directory the project has through a symbolic link by its path, not as the place it is',
    LIMIT,
    () => {
      const m = machine();
      symlinkSync(join(m.home, 'projects', 'website'), join(m.home, 'site'));
      const before = snapshot(m.home);

      assert.deepEqual(moveProject(m.deps, 'website', 'site'), {
        outcome: 'refused',
        lines: [THROUGH_A_LINK],
      });
      assert.deepEqual(snapshot(m.home), before);
    },
  );

  it(
    'refuses a directory by the place it really is where the home directory is reached through a link, and takes it by its real path',
    LIMIT,
    () => {
      // The configuration compares paths as they are written, and takes these by their real paths.
      const real = machine();
      const link = join(newHome(), 'home');
      symlinkSync(real.home, link);
      mkdirSync(join(real.home, 'sites', 'web'), { recursive: true });
      mkdirSync(join(real.home, '.ssh', 'keys'), { recursive: true });
      const deps: ProjectDeps = { home: link, cwd: () => real.home };
      const before = snapshot(real.home);

      assert.deepEqual(moveProject(deps, 'website', real.home), {
        outcome: 'refused',
        lines: [HOME_OR_ABOVE],
      });
      assert.deepEqual(moveProject(deps, 'website', join(real.home, '.ssh', 'keys')), {
        outcome: 'refused',
        lines: [PROTECTED],
      });
      // Below the home directory as it is written, the path goes through the link.
      assert.deepEqual(moveProject(deps, 'website', '~/sites/web'), {
        outcome: 'refused',
        lines: [THROUGH_A_LINK],
      });
      assert.deepEqual(snapshot(real.home), before);

      // By its real path the directory is taken, and that path is what the configuration holds.
      const result = moveProject(deps, 'website', 'sites/web');
      assert.equal(result.lines[0], moved('website', '~/projects/website', join(real.home, 'sites', 'web')));
      assert.equal(
        readFileSync(real.file, 'utf8'),
        withDirectory(CONFIG, 'website', join(real.home, 'sites', 'web')),
      );
    },
  );
});

// ----------------------------------------------------------------------------- default

describe('setDefaultProject', () => {
  it(
    'makes the project the default one, changes nothing else, and keeps the file as it was beside it',
    LIMIT,
    () => {
      const m = machine();
      place(m.kept, KEPT_BY_INIT);
      const before = snapshot(m.home);

      const result = setDefaultProject(m.deps, 'website');

      assert.deepEqual(result, {
        outcome: 'done',
        lines: [madeDefault('website', '~/projects/website'), BACKED_UP, RESTART, FIRST_CHOICE],
      });
      assert.equal(readFileSync(m.file, 'utf8'), withDefault(CONFIG, 'website'));
      const written = JSON.parse(readFileSync(m.file, 'utf8'));
      assert.deepEqual(written.defaults, { project: 'website', agent: 'claude' });
      assert.deepEqual(Object.keys(written.defaults), ['project', 'agent']);
      // Every project is what it was, where it stood.
      assert.deepEqual(written.projects, JSON.parse(CONFIG).projects);
      assert.deepEqual(Object.keys(written.projects), ['scratch', 'website']);
      // The file as it was is beside it under the command's own name, and what `init --force`
      // kept is as it was: nothing else of the home directory was touched.
      assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      assert.equal(readFileSync(m.kept, 'utf8'), KEPT_BY_INIT);
      assert.deepEqual([modeOf(m.file), modeOf(m.backup)], ['600', '600']);
      assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
      // The daemon reads the file, and its default project is the one that was named.
      const config = readConfigFile(m.file, { home: m.home });
      assert.equal(config.defaults.project, 'website');
      assert.deepEqual(Object.keys(config.projects), ['scratch', 'website']);
      assert.deepEqual(listProjects(m.deps).lines, [
        'scratch: ~/agent-scratch',
        'website: ~/projects/website (기본)',
      ]);
    },
  );

  it(
    'changes nothing but the default project: every other key stays, in its order, and a number is written as a number',
    LIMIT,
    () => {
      const m = machine();

      setDefaultProject(m.deps, 'website');

      const before = JSON.parse(CONFIG);
      const after = JSON.parse(readFileSync(m.file, 'utf8'));
      assert.deepEqual(Object.keys(after), [
        'notify',
        'agents',
        'projects',
        'limits',
        'defaults',
        'slack',
        'machine',
      ]);
      assert.deepEqual(Object.keys(after.projects.website), [
        'secretNames',
        'path',
        'instructions',
        'allowWrite',
        'network',
      ]);
      assert.deepEqual(Object.keys(after.slack), ['ownerUserId', 'teamId', 'logChannelId']);
      assert.equal(after.limits.dailyTokenCap, 20_000_000);
      assert.deepEqual(
        { ...after, defaults: before.defaults },
        before,
        'nothing but the default project differs',
      );
    },
  );

  describe('names any project of the configuration, and leaves every project where it stands', () => {
    const rows: readonly (readonly [what: string, alias: string, directory: string])[] = [
      ['the first', 'one', '~/one'],
      ['one whose directory is gone', 'gone', '~/gone'],
      ['the last', 'two', '~/two'],
      ['one whose alias is a name every object has', 'constructor', '~/built'],
    ];
    for (const [what, alias, directory] of rows) {
      it(what, LIMIT, () => {
        const json = JSON.parse(CONFIG);
        json.projects = {
          one: { path: '~/one' },
          scratch: json.projects.scratch,
          gone: { path: '~/gone' },
          constructor: { path: '~/built' },
          two: { path: '~/two' },
        };
        const m = machine(textOf(json));
        place(m.kept, KEPT_BY_INIT);
        const before = snapshot(m.home);

        assert.deepEqual(setDefaultProject(m.deps, alias), {
          outcome: 'done',
          lines: [madeDefault(alias, directory), BACKED_UP, RESTART, FIRST_CHOICE],
        });

        assert.equal(readFileSync(m.file, 'utf8'), withDefault(textOf(json), alias));
        assert.equal(readFileSync(m.backup, 'utf8'), textOf(json));
        assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
        const config = readConfigFile(m.file, { home: m.home });
        assert.equal(config.defaults.project, alias);
        assert.deepEqual(Object.keys(config.projects), ['one', 'scratch', 'gone', 'constructor', 'two']);
      });
    }
  });

  it('names a project that cannot be worked in like any other, and makes no directory for it', LIMIT, () => {
    const m = machine();
    rmSync(join(m.home, 'projects', 'website'), { recursive: true });
    const before = snapshot(m.home);

    assert.equal(setDefaultProject(m.deps, 'website').lines[0], madeDefault('website', '~/projects/website'));

    assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
    assert.deepEqual(listProjects(m.deps).lines, [
      'scratch: ~/agent-scratch',
      `website: ~/projects/website (기본) ✖ ${NOT_A_DIRECTORY}`,
    ]);
  });

  it('names one project and then the other again: the configuration holds what it held', LIMIT, () => {
    const m = machine();

    assert.equal(setDefaultProject(m.deps, 'website').outcome, 'done');
    assert.deepEqual(setDefaultProject(m.deps, 'website'), { outcome: 'refused', lines: [SAME_DEFAULT] });
    assert.equal(setDefaultProject(m.deps, 'scratch').lines[0], madeDefault('scratch', '~/agent-scratch'));

    assert.equal(readFileSync(m.file, 'utf8'), textOf(JSON.parse(CONFIG)));
    assert.equal(readFileSync(m.backup, 'utf8'), withDefault(CONFIG, 'website'));
  });

  it(
    'follows a project that was renamed: the default project is named by the alias it has now',
    LIMIT,
    () => {
      const m = machine();

      assert.equal(renameProject(m.deps, 'website', 'site').outcome, 'done');
      assert.deepEqual(setDefaultProject(m.deps, 'website').lines, [notRegistered(['scratch', 'site'])]);
      assert.equal(setDefaultProject(m.deps, 'site').outcome, 'done');

      assert.deepEqual(listProjects(m.deps).lines, [
        'scratch: ~/agent-scratch',
        'site: ~/projects/website (기본)',
      ]);
    },
  );

  describe('refuses with one line that says why, and changes nothing on disk', () => {
    const NOT_REGISTERED = notRegistered(['scratch', 'website']);
    const rows: readonly (readonly [what: string, alias: string, says: string])[] = [
      ['an alias that is not registered', `no-${MARKER}`, NOT_REGISTERED],
      ['an alias in another case', 'Website', NOT_REGISTERED],
      ['an empty alias', '', NOT_REGISTERED],
      ['a name every object has', 'constructor', NOT_REGISTERED],
      ['another name every object has', 'toString', NOT_REGISTERED],
      ['the prototype', '__proto__', NOT_REGISTERED],
      ['a path in the place of an alias', '~/projects/website', NOT_REGISTERED],
      ['the project that is the default one already', 'scratch', SAME_DEFAULT],
    ];
    for (const [what, alias, says] of rows) {
      it(what, LIMIT, () => {
        const m = machine();
        place(m.backup, 'an older backup\n');
        place(m.kept, KEPT_BY_INIT);
        const before = snapshot(m.home);

        assert.deepEqual(setDefaultProject(m.deps, alias), { outcome: 'refused', lines: [says] });
        assert.deepEqual(snapshot(m.home), before);
        assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
        assert.equal(readFileSync(m.backup, 'utf8'), 'an older backup\n');
        assert.equal(readFileSync(m.kept, 'utf8'), KEPT_BY_INIT);
      });
    }
  });

  it(
    'says of the default project what holds: on the card that asks for a project it is the first choice',
    LIMIT,
    () => {
      const m = machine();
      assert.equal(setDefaultProject(m.deps, 'website').lines.at(-1), FIRST_CHOICE);

      const projects = createProjects({
        config: readConfigFile(m.file, { home: m.home }),
        env: { home: m.home },
        io: createPathIo({ home: m.home }),
        base: { path: '/usr/bin:/bin', home: m.home, tmpdir: join(m.home, 'tmp') },
        agentSecrets: {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });
      // The card as the bridge makes it: from the projects of the configuration and its default one.
      const { offered } = projectChoiceCard({
        choiceId: 'choice_1',
        home: m.home,
        defaultAlias: projects.defaultAlias,
        projects: projects.aliases.map((alias) => ({ alias, cwd: projects.open(alias).cwd })),
      });

      // The configuration has the project second, and the card offers it first.
      assert.deepEqual(projects.aliases, ['scratch', 'website']);
      assert.deepEqual(offered, ['website', 'scratch']);
    },
  );
});

// ----------------------------------------------------------------------------- the configuration

describe('every form: a configuration that is not there or cannot be read as one', () => {
  /** How many rules `parseConfig` says a text breaks. */
  const broken = (text: string): number => {
    try {
      parseConfig(JSON.parse(text), { home: '/home/user' });
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      return error.issues.length;
    }
    return assert.fail('the configuration of the test breaks no rule');
  };
  const unknownKey = textOf({ ...JSON.parse(CONFIG), colour: 'blue' });
  const noDefault = textOf({ ...JSON.parse(CONFIG), defaults: { agent: 'claude', project: 'missing' } });

  type Row = {
    what: string;
    /** Puts what the row is about where `config.json` goes. The configuration directory is there. */
    put: (file: string, home: string) => void;
    says: string;
    /** The form is run in a process of its own: read by mistake, what stands there would never end. */
    endless?: true;
    denied?: true;
  };
  const rows: readonly Row[] = [
    { what: 'no file', put: () => {}, says: NO_CONFIG },
    {
      what: 'a symbolic link that leads nowhere',
      put: (file, home) => symlinkSync(join(home, 'nowhere.json'), file),
      says: unreadable('일반 파일이 아님'),
    },
    { what: 'a directory', put: (file) => mkdirSync(file), says: unreadable('EISDIR') },
    {
      what: 'a named pipe',
      put: (file) => mkfifo(file),
      says: unreadable('일반 파일이 아님'),
      endless: true,
    },
    {
      what: 'a symbolic link to a device that never ends',
      put: (file) => symlinkSync('/dev/zero', file),
      says: unreadable('일반 파일이 아님'),
      endless: true,
    },
    {
      what: 'a file the account may not read',
      put: (file) => place(file, CONFIG, 0o000),
      says: unreadable('EACCES'),
      denied: true,
    },
    { what: 'an empty file', put: (file) => place(file, ''), says: unreadable('JSON이 아님') },
    {
      what: 'a text that is no JSON',
      put: (file) => place(file, `${MARKER} is not json`),
      says: unreadable('JSON이 아님'),
    },
    {
      what: 'half of a configuration',
      put: (file) => place(file, CONFIG.slice(0, CONFIG.length / 2)),
      says: unreadable('JSON이 아님'),
    },
    {
      what: 'JSON that is no configuration',
      put: (file) => place(file, '{}\n'),
      says: unreadable(`규칙에 맞지 않는 항목 ${broken('{}')}건`),
    },
    { what: 'a list', put: (file) => place(file, '[]\n'), says: unreadable('규칙에 맞지 않는 항목 1건') },
    {
      what: 'a configuration with a key the bridge does not know',
      put: (file) => place(file, unknownKey),
      says: unreadable('규칙에 맞지 않는 항목 1건'),
    },
    {
      what: 'a configuration whose default project is not defined',
      put: (file) => place(file, noDefault),
      says: unreadable('규칙에 맞지 않는 항목 1건'),
    },
  ];

  for (const row of rows) {
    for (const [name, run, args] of FORMS) {
      it(`${name}: ${row.what} in the place of config.json`, row.denied === true ? DENIED : LIMIT, () => {
        const m = machine(null);
        mkdirSync(m.dir, { recursive: true, mode: 0o700 });
        row.put(m.file, m.home);
        const before = snapshot(m.home);

        const result = row.endless === true ? elsewhere(name, m.home, args) : run(m.deps);

        assert.deepEqual(result, { outcome: 'refused', lines: [row.says] });
        assert.deepEqual(snapshot(m.home), before);
        // Where something is there that cannot be read, no form of init is named: none starts
        // such a machine over. Only where nothing is there does the line name the command that sets one up.
        assert.equal(/\binit\b/.test(row.says), row.says === NO_CONFIG, row.says);
        assert.doesNotMatch(row.says, /--force/);
      });
    }
  }

  it('says that there is no file where there is no configuration directory, and makes none', LIMIT, () => {
    for (const [name, run] of FORMS) {
      const m = machine(null);
      const before = snapshot(m.home);

      assert.deepEqual(run(m.deps), { outcome: 'refused', lines: [NO_CONFIG] }, name);
      assert.deepEqual(snapshot(m.home), before, name);
    }
  });

  it(
    'names the code of the system where a file stands in the place of a directory above the file',
    LIMIT,
    () => {
      for (const [name, run] of FORMS) {
        const m = machine(null);
        writeFileSync(join(m.home, '.config'), 'in the way');

        assert.deepEqual(run(m.deps), { outcome: 'refused', lines: [unreadable('ENOTDIR')] }, name);
      }
    },
  );

  it(
    'reads a configuration through a symbolic link to a file, and one that starts with a byte order mark',
    LIMIT,
    () => {
      const linked = machine(null);
      place(join(linked.home, 'kept', 'bridge.json'), CONFIG);
      mkdirSync(linked.dir, { recursive: true, mode: 0o700 });
      symlinkSync(join(linked.home, 'kept', 'bridge.json'), linked.file);
      const marked = machine(`${String.fromCharCode(0xfeff)}${CONFIG}`);

      for (const m of [linked, marked]) {
        assert.deepEqual(listProjects(m.deps), {
          outcome: 'done',
          lines: ['scratch: ~/agent-scratch (기본)', 'website: ~/projects/website'],
        });
      }
    },
  );
});

// ----------------------------------------------------------------------------- writing

describe('writing: the configuration is replaced as a whole', () => {
  /**
   * A form that writes, on the machine of a test: as it is run here, the same arguments as they
   * are typed for a process of its own, and the configuration it writes.
   */
  const WRITERS: readonly (readonly [
    name: Form,
    run: (m: Machine) => ProjectResult,
    args: readonly string[],
    text: string,
  ])[] = [
    [
      'add',
      (m) => addProject(m.deps, '~/projects', 'more'),
      ['~/projects', 'more'],
      withProject(CONFIG, 'more', '~/projects'),
    ],
    ['remove', (m) => removeProject(m.deps, 'website'), ['website'], withoutProject(CONFIG, 'website')],
    [
      'rename',
      (m) => renameProject(m.deps, 'website', 'site'),
      ['website', 'site'],
      withAlias(CONFIG, 'website', 'site'),
    ],
    [
      'move',
      (m) => moveProject(m.deps, 'website', '~/projects'),
      ['website', '~/projects'],
      withDirectory(CONFIG, 'website', '~/projects'),
    ],
    ['default', (m) => setDefaultProject(m.deps, 'website'), ['website'], withDefault(CONFIG, 'website')],
  ];

  for (const [name, run, args, text] of WRITERS) {
    describe(name, () => {
      it(
        'makes the file readable by its owner alone, and the backup too, whatever the mask of the process is',
        LIMIT,
        () => {
          for (const mask of [0o022, 0o000, 0o077, 0o400]) {
            const m = machine();
            assert.equal(modeOf(m.file), '644', 'the file of the test can be read by others');
            const before = process.umask(mask);
            try {
              assert.equal(run(m).outcome, 'done');
            } finally {
              process.umask(before);
            }

            const label = `umask ${mask.toString(8)}`;
            assert.deepEqual([modeOf(m.file), modeOf(m.backup)], ['600', '600'], label);
            assert.equal(readFileSync(m.file, 'utf8'), text, label);
          }
        },
      );

      it('puts a new file in the place of the old one, and never writes into the old one', LIMIT, () => {
        const m = machine();
        const old = statSync(m.file).ino;
        // Whoever holds the old file open goes on reading what it held.
        const held = openSync(m.file, 'r');
        try {
          assert.equal(run(m).outcome, 'done');

          assert.notEqual(statSync(m.file).ino, old, 'the file under the name is another one');
          assert.equal(readFileSync(held, 'utf8'), CONFIG, 'the old file holds what it held');
        } finally {
          closeSync(held);
        }
        assert.equal(readFileSync(m.file, 'utf8'), text);
      });

      it(
        'keeps what the file held beside it byte for byte, also a byte order mark and line ends of another kind',
        LIMIT,
        () => {
          const odd = `${String.fromCharCode(0xfeff)}${CONFIG.replaceAll('\n', '\r\n')}\r\n\t \n`;
          const m = machine(odd);
          const bytes = readFileSync(m.file);

          assert.equal(run(m).outcome, 'done');

          assert.deepEqual(readFileSync(m.backup), bytes);
          // What is written anew is the configuration alone, as `init` writes one.
          assert.equal(readFileSync(m.file, 'utf8'), text);
        },
      );

      it(
        'keeps what the file held under a name of its own, config.json.prev, and leaves config.json.bak as it is: there init --force keeps the configuration it replaced',
        LIMIT,
        () => {
          const m = machine();
          place(m.kept, KEPT_BY_INIT, 0o644);
          const before = snapshot(m.home);

          assert.equal(run(m).outcome, 'done');

          assert.equal(m.backup, join(m.dir, 'config.json.prev'));
          assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
          // The file `init` left is the file it was, with what it held, its mode and its time: it
          // was neither written nor renamed nor put back.
          assert.equal(m.kept, join(m.dir, 'config.json.bak'));
          assert.deepEqual(touched(before, snapshot(m.home)), ITS_OWN);
          assert.equal(readFileSync(m.kept, 'utf8'), KEPT_BY_INIT);
          assert.deepEqual(readdirSync(m.dir).sort(), [
            'agent.env',
            'config.json',
            'config.json.bak',
            'config.json.prev',
            'slack.env',
          ]);
        },
      );

      it('replaces a symbolic link in the place of config.json, and writes nothing through it', LIMIT, () => {
        const m = machine(null);
        const kept = join(m.home, 'kept', 'bridge.json');
        place(kept, CONFIG, 0o644);
        mkdirSync(m.dir, { recursive: true, mode: 0o700 });
        symlinkSync(kept, m.file);
        const before = snapshot(join(m.home, 'kept'));

        assert.equal(run(m).outcome, 'done');

        assert.deepEqual(snapshot(join(m.home, 'kept')), before, 'the file the link led to is as it was');
        assert.equal(lstatSync(m.file).isFile(), true, 'a file of its own stands under the name');
        assert.equal(readFileSync(m.file, 'utf8'), text);
        assert.equal(lstatSync(m.backup).isFile(), true);
        assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
      });

      it(
        'replaces what stands in the place of the backup, of the two temporary files and of a backup a run that died left aside, and writes through no link',
        LIMIT,
        () => {
          const m = machine();
          const kept = join(m.home, 'kept');
          for (const file of ['bak', 'tmp', 'bak-tmp', 'bak-old']) place(join(kept, file), `kept ${file}\n`);
          symlinkSync(join(kept, 'bak'), m.backup);
          symlinkSync(join(kept, 'tmp'), `${m.file}.tmp`);
          symlinkSync(join(kept, 'bak-tmp'), `${m.backup}.tmp`);
          symlinkSync(join(kept, 'bak-old'), `${m.backup}.old`);
          const before = snapshot(kept);

          assert.equal(run(m).outcome, 'done');

          assert.deepEqual(snapshot(kept), before, 'the files the links led to are as they were');
          assert.equal(lstatSync(m.backup).isFile(), true);
          assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
          assert.equal(readFileSync(m.file, 'utf8'), text);
          assert.deepEqual(readdirSync(m.dir).sort(), [
            'agent.env',
            'config.json',
            'config.json.prev',
            'slack.env',
          ]);
        },
      );

      it(
        'does not wait for a named pipe in the place of the backup, of a temporary file or of a backup that was left aside: it gives way',
        LIMIT,
        () => {
          const m = machine();
          mkfifo(m.backup);
          mkfifo(`${m.file}.tmp`);
          mkfifo(`${m.backup}.tmp`);
          mkfifo(`${m.backup}.old`);

          const result = elsewhere(name, m.home, args);

          assert.equal(result.outcome, 'done');
          assert.equal(lstatSync(m.backup).isFile(), true);
          assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
          assert.equal(readFileSync(m.file, 'utf8'), text);
          assert.deepEqual(readdirSync(m.dir).sort(), [
            'agent.env',
            'config.json',
            'config.json.prev',
            'slack.env',
          ]);
        },
      );

      it(
        'refuses while the temporary file of a command at work stands, and leaves that file and its own two as they were',
        LIMIT,
        () => {
          // A command that writes has made its temporary file a moment ago, or a few seconds ago.
          for (const age of [0, AT_WORK_MS / 2]) {
            const m = machine();
            place(m.backup, 'an older backup\n');
            place(`${m.file}.tmp`, 'what another command is writing\n');
            const made = new Date(Date.now() - age);
            utimesSync(`${m.file}.tmp`, made, made);
            const before = snapshot(m.home);

            assert.deepEqual(run(m), { outcome: 'refused', lines: [BUSY] }, `made ${age} ms ago`);
            assert.deepEqual(snapshot(m.home), before, `made ${age} ms ago`);
          }
        },
      );

      it('takes the place of a temporary file that a run that died left behind', LIMIT, () => {
        // Further from now than a command has its file for: a little, a day, and an hour ahead
        // of a clock that was set back since.
        for (const age of [AT_WORK_MS + 4000, 24 * 60 * 60_000, -60 * 60_000]) {
          const m = machine();
          place(`${m.file}.tmp`, 'half of a configuration');
          const made = new Date(Date.now() - age);
          utimesSync(`${m.file}.tmp`, made, made);

          assert.equal(run(m).outcome, 'done', `made ${age} ms ago`);
          assert.equal(readFileSync(m.file, 'utf8'), text);
          assert.equal(readFileSync(m.backup, 'utf8'), CONFIG);
          assert.deepEqual(readdirSync(m.dir).sort(), [
            'agent.env',
            'config.json',
            'config.json.prev',
            'slack.env',
          ]);
        }
      });

      it(
        'reads no secrets file and no state file: named pipes in their places keep it from nothing',
        LIMIT,
        () => {
          const m = machine();
          for (const file of [
            join(m.dir, 'slack.env'),
            join(m.dir, 'agent.env'),
            join(m.home, '.local', 'state', 'slack-agent-bridge', 'state.json'),
          ]) {
            rmSync(file);
            mkfifo(file);
          }
          mkfifo(join(m.home, '.local', 'state', 'slack-agent-bridge', 'daemon.lock'));

          assert.equal(elsewhere(name, m.home, args).outcome, 'done');
          assert.equal(elsewhere('list', m.home).outcome, 'done');
          assert.equal(readFileSync(m.file, 'utf8'), text);
        },
      );

      describe('says that the files could not be written, with the code of the system, and leaves both files as they were', () => {
        type Blocked = {
          what: string;
          block: (m: Machine) => void;
          /** Takes back what `block` did, where the directory of the test could not be removed otherwise. */
          unblock?: (m: Machine) => void;
          /** Why the row cannot be checked here, if it cannot. */
          skip?: string | false;
        };
        const blocked: readonly Blocked[] = [
          {
            what: 'a directory with something in it where the new file is made ready',
            block: (m) => place(join(`${m.file}.tmp`, 'in the way'), 'x'),
          },
          {
            what: 'a directory with something in it where the backup is made ready',
            block: (m) => place(join(`${m.backup}.tmp`, 'in the way'), 'x'),
          },
          {
            what: 'a directory with something in it where the older backup stands aside',
            block: (m) => place(join(`${m.backup}.old`, 'in the way'), 'x'),
          },
          {
            what: 'a directory with something in it in the place of the backup',
            block: (m) => {
              rmSync(m.backup);
              place(join(m.backup, 'in the way'), 'x');
            },
          },
          {
            what: 'a configuration directory nothing can be put into',
            block: (m) => chmodSync(m.dir, 0o500),
            unblock: (m) => chmodSync(m.dir, 0o700),
            skip: NOTHING_DENIED,
          },
          {
            // The last step is the one that fails: the backup had taken its place by then.
            what: 'a configuration that is locked against being replaced: the older backup goes back to its place',
            block: (m) => chflags('uchg', m.file),
            unblock: (m) => chflags('nouchg', m.file),
            skip: process.platform === 'darwin' ? NOTHING_DENIED : 'only macOS locks a file in this way',
          },
          {
            what: 'a configuration that is locked against being replaced, on a machine without a backup: none is left',
            block: (m) => {
              rmSync(m.backup);
              chflags('uchg', m.file);
            },
            unblock: (m) => chflags('nouchg', m.file),
            skip: process.platform === 'darwin' ? NOTHING_DENIED : 'only macOS locks a file in this way',
          },
        ];
        for (const { what, block, unblock, skip } of blocked) {
          it(what, { ...LIMIT, skip: skip ?? false }, () => {
            const m = machine();
            place(m.backup, 'an older backup\n');
            place(m.kept, KEPT_BY_INIT);
            block(m);
            let before: Record<string, string>;
            let result: ProjectResult;
            try {
              before = snapshot(m.home);
              result = run(m);
            } finally {
              unblock?.(m);
            }

            assert.equal(result.outcome, 'refused');
            assert.equal(result.lines.length, 1);
            assert.match(result.lines[0] ?? '', NOT_WRITTEN);
            // But for the moment a file was put into the directory or taken out of it, nothing
            // differs: both files are the files they were, and no other file is left.
            assert.deepEqual(touched(before, snapshot(m.home)), []);
            assert.equal(readFileSync(m.file, 'utf8'), CONFIG);
          });
        }
      });
    });
  }

  it(
    'refuses when the configuration was written while the form ran, and leaves it as it was written',
    LIMIT,
    () => {
      const rewritten: readonly (readonly [what: string, text: string])[] = [
        ['another command has added a project', withProject(CONFIG, 'other', '~/projects')],
        // As long as it was, to the byte, and not what it was.
        ['a person has changed one letter', CONFIG.replace('"a-model"', '"b-model"')],
      ];
      for (const [what, written] of rewritten) {
        const m = machine();
        mkdirSync(join(m.home, 'bookmarks'));
        place(m.backup, 'an older backup\n');
        // The form asks where the command was started once it has read the configuration: here
        // the configuration is written at that very moment.
        const cwd = (): string => {
          place(m.file, written, 0o644);
          return m.home;
        };
        const before = snapshot(m.home);

        const result = addProject({ home: m.home, cwd }, 'bookmarks');

        assert.deepEqual(result, { outcome: 'refused', lines: [CHANGED] }, what);
        // What was written meanwhile is there, and nothing of this form.
        assert.equal(readFileSync(m.file, 'utf8'), written, what);
        assert.deepEqual(touched(before, snapshot(m.home)), [`${CONFIG_DIR}/config.json`], what);
        // Run again, the form reads what is there now and adds to it.
        assert.equal(addProject(m.deps, 'bookmarks').outcome, 'done', what);
        assert.equal(readFileSync(m.file, 'utf8'), withProject(written, 'bookmarks', '~/bookmarks'), what);
        assert.equal(readFileSync(m.backup, 'utf8'), written, what);
      }
    },
  );

  it('refuses when the configuration is gone since the form read it, and makes none', LIMIT, () => {
    const m = machine();
    mkdirSync(join(m.home, 'bookmarks'));
    const cwd = (): string => {
      rmSync(m.file);
      return m.home;
    };

    assert.deepEqual(addProject({ home: m.home, cwd }, 'bookmarks'), {
      outcome: 'refused',
      lines: [CHANGED],
    });
    assert.deepEqual(readdirSync(m.dir).sort(), ['agent.env', 'slack.env']);
  });

  it(
    'with several commands at once, each says what became of its own change, and no change of one that said done is lost',
    LIMIT,
    async () => {
      // Two projects more than the machine of a test has, so that every form has a project of
      // its own to change: what one command does is nothing another one is refused over.
      const json = JSON.parse(CONFIG);
      json.projects.notes = { path: '~/notes' };
      json.projects.archive = { path: '~/archive' };
      const m = machine(textOf(json));
      place(m.kept, KEPT_BY_INIT);
      const names = ['one', 'two', 'three', 'four', 'five'];
      for (const name of [...names, 'notes', 'archive', 'moved-notes']) mkdirSync(join(m.home, name));
      const kept = snapshot(m.home)[`${CONFIG_DIR}/config.json.bak`];

      const results = await Promise.all([
        ...names.map((name) => meanwhile('add', m.home, [name])),
        meanwhile('remove', m.home, ['website']),
        meanwhile('rename', m.home, ['scratch', 'practice']),
        meanwhile('move', m.home, ['notes', '~/moved-notes']),
        meanwhile('default', m.home, ['archive']),
      ]);

      const config = readConfigFile(m.file, { home: m.home });
      const aliases = Object.keys(config.projects);
      const asked = [
        ...names.map((name) => `add ${name}`),
        'remove website',
        'rename scratch practice',
        'move notes ~/moved-notes',
        'default archive',
      ];
      const changes = [
        ...names.map((name) => aliases.includes(name)),
        !aliases.includes('website'),
        aliases.includes('practice') && !aliases.includes('scratch'),
        config.projects.notes?.path === join(m.home, 'moved-notes'),
        config.defaults.project === 'archive',
      ];
      for (const [index, result] of results.entries()) {
        const label = `${asked[index]}: ${result.lines[0]}`;
        // A form that did not write says that another command was writing or has written.
        if (result.outcome === 'refused')
          assert.equal([BUSY, CHANGED].includes(result.lines[0] ?? ''), true, label);
        assert.equal(changes[index], result.outcome === 'done', label);
      }
      // The first to write found the configuration as it had read it.
      assert.equal(
        results.some((result) => result.outcome === 'done'),
        true,
      );
      // The project that was the default one is there under one of its two aliases, and it is
      // the default project still unless the command that names another one has written.
      assert.equal(aliases.includes('scratch') !== aliases.includes('practice'), true);
      const first = aliases.includes('practice') ? 'practice' : 'scratch';
      assert.equal(config.defaults.project, results.at(-1)?.outcome === 'done' ? 'archive' : first);
      // The project that was moved is in one of its two directories, with nothing else changed.
      assert.equal(
        config.projects.notes?.path,
        join(m.home, results.at(-2)?.outcome === 'done' ? 'moved-notes' : 'notes'),
      );
      // Every command is through: what is left is the configuration and the one before it,
      // beside what `init --force` kept, which is the file it was.
      assert.deepEqual(readdirSync(m.dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'config.json.prev',
        'slack.env',
      ]);
      assert.doesNotThrow(() => readConfigFile(m.backup, { home: m.home }));
      assert.equal(snapshot(m.home)[`${CONFIG_DIR}/config.json.bak`], kept);
    },
  );

  it(
    'keeps through one command after another the configuration of the command before as config.json.prev, and config.json.bak as init --force left it',
    LIMIT,
    () => {
      const m = machine();
      place(m.kept, KEPT_BY_INIT);
      mkdirSync(join(m.home, 'bookmarks'));
      mkdirSync(join(m.home, 'sites', 'web'), { recursive: true });
      const kept = snapshot(m.home)[`${CONFIG_DIR}/config.json.bak`];
      /** One command after another, each with whether it writes the configuration. */
      const commands: readonly (readonly [what: string, run: () => ProjectResult, writes: boolean])[] = [
        ['add', () => addProject(m.deps, 'bookmarks'), true],
        ['add what is registered', () => addProject(m.deps, 'bookmarks'), false],
        ['list', () => listProjects(m.deps), false],
        ['rename', () => renameProject(m.deps, 'bookmarks', 'marks'), true],
        ['move', () => moveProject(m.deps, 'website', 'sites/web'), true],
        ['move to where it is', () => moveProject(m.deps, 'website', 'sites/web'), false],
        ['default', () => setDefaultProject(m.deps, 'marks'), true],
        ['default again', () => setDefaultProject(m.deps, 'marks'), false],
        ['remove', () => removeProject(m.deps, 'scratch'), true],
        ['remove the default', () => removeProject(m.deps, 'marks'), false],
      ];

      let previous = '';
      for (const [what, run, writes] of commands) {
        const before = readFileSync(m.file, 'utf8');
        run();
        assert.equal(readFileSync(m.file, 'utf8') !== before, writes, what);
        if (writes) previous = before;
        // The command's own backup is the configuration before the last command that wrote.
        assert.equal(readFileSync(m.backup, 'utf8'), previous, what);
        assert.equal(snapshot(m.home)[`${CONFIG_DIR}/config.json.bak`], kept, what);
      }

      assert.deepEqual(listProjects(m.deps).lines, ['website: ~/sites/web', 'marks: ~/bookmarks (기본)']);
      assert.deepEqual(readdirSync(m.dir).sort(), [
        'agent.env',
        'config.json',
        'config.json.bak',
        'config.json.prev',
        'slack.env',
      ]);
    },
  );
});

// ----------------------------------------------------------------------------- what a form says

describe('what the forms say', () => {
  /** Every form in every way it can end on the machine of a test: what it was asked, and what it said. */
  function everything(): { asked: string; result: ProjectResult }[] {
    const m = machine();
    mkdirSync(join(m.home, 'bookmarks'));
    mkdirSync(join(m.home, '북마크'));
    mkdirSync(join(m.home, 'site[1]'));
    mkdirSync(join(m.home, '.ssh'));
    symlinkSync(join(m.home, 'bookmarks'), join(m.home, 'link'));
    symlinkSync(join(m.home, 'projects', 'website'), join(m.home, 'jump'));
    const d = m.deps;
    const said: { asked: string; result: ProjectResult }[] = [
      { asked: 'list', result: listProjects(d) },
      { asked: 'add nowhere', result: addProject(d, `no-such-${MARKER}`) },
      { asked: 'add a link', result: addProject(d, 'link') },
      { asked: 'add the home directory', result: addProject(d, '~') },
      { asked: 'add a protected path', result: addProject(d, '.ssh') },
      { asked: 'add what holds the bridge', result: addProject(d, '.config') },
      { asked: 'add a path the configuration refuses', result: addProject(d, 'site[1]') },
      { asked: 'add with dots behind a link', result: addProject(d, 'jump/../bookmarks') },
      { asked: 'add without an alias', result: addProject(d, '북마크') },
      { asked: 'add with a refused alias', result: addProject(d, 'bookmarks', `${MARKER} Alias`) },
      {
        asked: 'add with an unseen character',
        result: addProject(d, 'bookmarks', `${MARKER}${ZERO_WIDTH_SPACE}`),
      },
      { asked: 'add with a taken alias', result: addProject(d, 'bookmarks', 'website') },
      { asked: 'add', result: addProject(d, 'bookmarks') },
      { asked: 'add again', result: addProject(d, 'bookmarks', 'again') },
      { asked: 'add again under a refused alias', result: addProject(d, 'bookmarks', `${MARKER} Alias`) },
      { asked: 'rename nothing', result: renameProject(d, `no-${MARKER}`, `to-${MARKER}`) },
      { asked: 'rename to a refused alias', result: renameProject(d, 'bookmarks', `${MARKER} Alias`) },
      {
        asked: 'rename to an unseen character',
        result: renameProject(d, 'bookmarks', `${MARKER}${ZERO_WIDTH_SPACE}`),
      },
      { asked: 'rename to a taken alias', result: renameProject(d, 'bookmarks', 'website') },
      { asked: 'rename to the same alias', result: renameProject(d, 'bookmarks', 'bookmarks') },
      { asked: 'rename', result: renameProject(d, 'bookmarks', 'marks') },
      { asked: 'move nothing', result: moveProject(d, `no-${MARKER}`, `to-${MARKER}`) },
      { asked: 'move to nowhere', result: moveProject(d, 'marks', `no-such-${MARKER}`) },
      { asked: 'move to a link', result: moveProject(d, 'marks', 'link') },
      { asked: 'move to a path the configuration refuses', result: moveProject(d, 'marks', 'site[1]') },
      { asked: 'move with dots behind a link', result: moveProject(d, 'marks', 'jump/../북마크') },
      { asked: 'move to the same directory', result: moveProject(d, 'marks', 'bookmarks') },
      {
        asked: 'move to the directory of another project',
        result: moveProject(d, 'marks', '~/agent-scratch'),
      },
      {
        asked: 'move without where it was started',
        result: moveProject({ ...d, cwd: () => MARKER }, 'marks', '북마크'),
      },
      { asked: 'move', result: moveProject(d, 'marks', '북마크') },
      { asked: 'default nothing', result: setDefaultProject(d, `no-${MARKER}`) },
      { asked: 'default again', result: setDefaultProject(d, 'scratch') },
      { asked: 'default', result: setDefaultProject(d, 'marks') },
      { asked: 'default back', result: setDefaultProject(d, 'scratch') },
      { asked: 'remove the default', result: removeProject(d, 'scratch') },
      { asked: 'remove nothing', result: removeProject(d, `no-${MARKER}`) },
      { asked: 'remove', result: removeProject(d, 'marks') },
      {
        asked: 'add without where it was started',
        result: addProject({ ...d, cwd: () => MARKER }, 'bookmarks'),
      },
    ];
    rmSync(join(m.home, 'projects', 'website'), { recursive: true });
    said.push({ asked: 'list with a project that is gone', result: listProjects(d) });
    place(m.file, `${MARKER} ${TEAM} ${OWNER}`);
    for (const [name, run] of FORMS) said.push({ asked: `${name} without JSON`, result: run(d) });
    rmSync(m.file);
    for (const [name, run] of FORMS) said.push({ asked: `${name} without a file`, result: run(d) });
    return said;
  }

  it(
    'say one line for a refusal, and each line is one line without a character that acts on a terminal',
    LIMIT,
    () => {
      const said = everything();
      assert.deepEqual(
        said.filter(({ result }) => result.outcome === 'done').map(({ asked }) => asked),
        [
          'list',
          'add',
          'rename',
          'move',
          'default',
          'default back',
          'remove',
          'list with a project that is gone',
        ],
      );
      for (const { asked, result } of said) {
        if (result.outcome === 'refused') assert.equal(result.lines.length, 1, asked);
        assert.equal(result.lines.length > 0, true, asked);
        for (const line of result.lines) {
          assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line), false, `${asked}: ${JSON.stringify(line)}`);
          assert.notEqual(line.trim(), '', asked);
        }
      }
    },
  );

  it('say it in Korean, but for a line of the list, which is an alias and a directory', LIMIT, () => {
    for (const { asked, result } of everything()) {
      if (asked.startsWith('list') && result.outcome === 'done') continue;
      for (const line of result.lines) assert.match(line, HANGUL, `${asked}: ${line}`);
    }
  });

  it(
    'never name the workspace, the owner or a channel, and never repeat an argument that was refused',
    LIMIT,
    () => {
      for (const { asked, result } of everything()) {
        for (const line of result.lines) {
          for (const text of [TEAM, OWNER, LOG_CHANNEL, MARKER]) {
            assert.equal(line.includes(text), false, `${asked}: ${line}`);
          }
        }
      }
    },
  );

  it(
    'show a character of a directory that is not seen as a question mark, and register the directory by its name',
    LIMIT,
    () => {
      const m = machine();
      const name = `odd${ZERO_WIDTH_SPACE}${String.fromCharCode(0x202e)}name`;
      mkdirSync(join(m.home, name));
      mkdirSync(join(m.home, 'bookmarks'));

      assert.deepEqual(addProject(m.deps, name, 'odd').lines[0], added('odd', '~/odd?name'));
      assert.deepEqual(listProjects(m.deps).lines.at(-1), 'odd: ~/odd?name');
      assert.deepEqual(addProject(m.deps, '~/bookmarks', 'odd').lines, [taken('odd', '~/odd?name')]);
      assert.deepEqual(renameProject(m.deps, 'website', 'odd').lines, [taken('odd', '~/odd?name')]);
      assert.equal(renameProject(m.deps, 'odd', 'even').lines[0], renamed('odd', 'even', '~/odd?name'));
      assert.equal(removeProject(m.deps, 'even').lines[0], removed('even', '~/odd?name'));
      assert.equal(JSON.parse(readFileSync(m.backup, 'utf8')).projects.even.path, `~/${name}`);
    },
  );

  it(
    'show a path of a file that was written by hand as well-formed text, also where the file holds half a character',
    LIMIT,
    () => {
      // The configuration takes such a path: in the file it is an escape, and no character at all.
      const json = JSON.parse(CONFIG);
      json.projects.odd = { path: `~/odd${String.fromCharCode(0xd800)}name` };
      const m = machine(textOf(json));
      assert.match(readFileSync(m.file, 'utf8'), /~\/odd\\ud800name/);

      const lines = [
        ...listProjects(m.deps).lines,
        ...renameProject(m.deps, 'odd', 'even').lines.slice(0, 1),
        ...removeProject(m.deps, 'even').lines,
      ];

      const shown = `~/odd${String.fromCharCode(0xfffd)}name`;
      assert.equal(lines[2], `odd: ${shown} ✖ ${NOT_A_DIRECTORY}`);
      assert.equal(lines[3], renamed('odd', 'even', shown));
      assert.equal(lines[4], removed('even', shown));
      for (const line of lines) assert.equal(line.isWellFormed(), true, JSON.stringify(line));
      // Under its new alias the project holds the path the file held, half a character and all.
      assert.match(readFileSync(m.backup, 'utf8'), /"even": \{\s+"path": "~\/odd\\ud800name"/);
    },
  );

  it(
    'never throw: a home directory that is no absolute path is said in one line, and nothing is looked for beside the program',
    LIMIT,
    () => {
      const dir = newHome();
      place(join(dir, 'relative', '.config', 'slack-agent-bridge', 'config.json'), CONFIG);
      const before = snapshot(dir);
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        for (const home of ['relative', './relative', '', '~', '/srv/../etc']) {
          for (const [name, run] of FORMS) {
            assert.deepEqual(
              run({ home, cwd: () => dir }),
              { outcome: 'refused', lines: ['예상하지 못한 오류로 명령을 끝내지 못했습니다 (Error).'] },
              `${name} for ${JSON.stringify(home)}`,
            );
          }
        }
      } finally {
        process.chdir(cwd);
      }
      assert.deepEqual(snapshot(dir), before);
    },
  );
});
