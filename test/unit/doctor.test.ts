import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  DEFAULT_SERVICE_LABEL,
  launchdPlist,
  plistPath,
  type ServiceStatus,
} from '../../src/adapters/service-launchd.ts';
import { SystemdError, systemdUnit, unitPath } from '../../src/adapters/service-systemd.ts';
import type { BotTokenAnswer } from '../../src/adapters/slack-check.ts';
import {
  type CheckResult,
  type CheckStatus,
  CLOCK_FAIL_MS,
  CLOCK_WARN_MS,
  type DoctorDeps,
  type DoctorReport,
  formatReport,
  MIN_NODE_MAJOR,
  runDoctor,
} from '../../src/doctor.ts';
import { type Health, healthFile, removeHealth, writeHealth } from '../../src/health.ts';
import { listProjects, moveProject, removeProject } from '../../src/project.ts';
import { writeRelease } from '../../src/release.ts';

/** Planted values that no result may hold. Assembled at run time: no token-shaped literal sits in this file. */
const BOT_TOKEN = ['xoxb', 'planted', 'bot', 'marker'].join('-');
const APP_TOKEN = ['xapp', '1', 'planted', 'app', 'marker'].join('-');
const BEDROCK_KEY = ['planted', 'bedrock', 'key', 'marker'].join('-');
const SECRETS: readonly string[] = [BOT_TOKEN, APP_TOKEN, BEDROCK_KEY];

/** The workspace, its people and its places, as the configuration and Slack name them. */
const TEAM = 'T0000000042';
const OWNER = 'U0000000042';
const LOG_CHANNEL = 'C0000000042';
const BOT_USER = 'U0000000043';
const OTHER_TEAM = 'T0000000099';
const OTHER_APP = 'A0000000077';

const MODEL = 'claude-test-model';
const SCOPES: readonly string[] = ['chat:write', 'files:write', 'im:history', 'reactions:write'];
const PID = 4242;

/** The Node binary a service definition names. Nothing here looks for it on this machine. */
const NODE = '/opt/node/bin/node';

/** The ids of the checks, in the order of the table. */
const IDS: readonly string[] = [
  'node',
  'config',
  'secrets.slack',
  'secrets.agent',
  'state',
  'projects',
  'agent.claude',
  'sandbox',
  'service',
  'health',
  'slack.bot',
  'slack.app',
  'live.claude',
];

/** A check that depends on a permission the system denies cannot be made by an account that is denied nothing. */
const DENIED = { skip: process.getuid?.() === 0 ? 'this account reads everything' : false } as const;

const validConfig = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  machine: { name: 'testbox' },
  slack: { teamId: TEAM, ownerUserId: OWNER, logChannelId: LOG_CHANNEL },
  defaults: { agent: 'claude', project: 'scratch' },
  projects: { scratch: { path: '~/scratch' } },
  agents: { claude: { model: MODEL, region: 'us-east-1' } },
  ...changes,
});

const SLACK_ENV = `SLACK_BOT_TOKEN=${BOT_TOKEN}\nSLACK_APP_TOKEN=${APP_TOKEN}\n`;
const AGENT_ENV = `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}\n`;

const botAnswer = (fields: Partial<Extract<BotTokenAnswer, { ok: true }>> = {}): BotTokenAnswer => ({
  ok: true,
  teamId: TEAM,
  botUserId: BOT_USER,
  scopes: [...SCOPES],
  clockSkewMs: 300,
  ...fields,
});

const health = (fields: Partial<Health> = {}): Health => ({
  pid: PID,
  version: '0.1.0+abc1234',
  startedAt: '2026-01-01T00:00:00.000Z',
  state: 'connected',
  updatedAt: '2026-01-01T00:00:05.000Z',
  ...fields,
});

/** One machine: a home directory below the system's temporary directory, and what a run is given. */
type Fixture = {
  home: string;
  configDir: string;
  stateDir: string;
  /** What the run asked of what it was given, in order. */
  asked: string[];
  deps: DoctorDeps;
};

type FixtureOptions = {
  /** The content of `config.json`; null leaves the file out. */
  config?: unknown;
  /** The content of `slack.env`; null leaves the file out. */
  slackEnv?: string | null;
  /** The content of `agent.env`; null leaves the file out. */
  agentEnv?: string | null;
  /** The health record of a daemon; without it the state directory is absent. */
  daemon?: Health;
  /** The Node binary the installed definition of the service names; without it none is installed. */
  installed?: string;
  deps?: Partial<DoctorDeps>;
};

const homes: string[] = [];

/** Make every directory below `path` the owner's again, so that it can be removed. */
function unlock(path: string): void {
  if (!lstatSync(path).isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) unlock(join(path, name));
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    unlock(home);
    rmSync(home, { recursive: true, force: true });
  }
});

function secretsFile(file: string, content: string, mode = 0o600): void {
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, mode);
}

/** A commit a release of these machines was made from. */
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

/** Where the bridge keeps its releases below a home directory, and the link to the current one. */
const installDirOf = (home: string): string => join(home, '.local', 'share', 'slack-agent-bridge');

/**
 * The release link of a home directory, with the release a deploy made in its place: it is made
 * where there is none yet.
 */
function currentRelease(home: string): string {
  const release = join(installDirOf(home), 'current');
  if (lstatSync(release, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(join(installDirOf(home), 'releases', COMMIT, 'src'), { recursive: true });
    writeFileSync(join(installDirOf(home), 'releases', COMMIT, 'src', 'cli.ts'), '');
    // A deploy says which commit a release is: an install is made from a release that says so.
    writeRelease(join(installDirOf(home), 'releases', COMMIT), {
      sha: COMMIT,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    symlinkSync(join('releases', COMMIT), release);
  }
  return release;
}

/**
 * Write the definition of the service into a home directory, as `service install` writes it:
 * it runs the release link, and the release a deploy made before the install is in its place.
 */
function installService(home: string, node: string): void {
  const release = currentRelease(home);
  const file = plistPath(home, DEFAULT_SERVICE_LABEL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    launchdPlist({
      label: DEFAULT_SERVICE_LABEL,
      node,
      entry: join(release, 'src', 'cli.ts'),
      args: ['run'],
      workingDirectory: release,
      home,
      path: '/usr/bin:/bin',
      outputDir: join(home, '.local', 'state', 'slack-agent-bridge', 'logs'),
    }),
  );
}

function fixture(options: FixtureOptions = {}): Fixture {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-doctor-')));
  homes.push(home);
  const configDir = join(home, '.config', 'slack-agent-bridge');
  const stateDir = join(home, '.local', 'state', 'slack-agent-bridge');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'scratch'));
  mkdirSync(join(home, 'tmp'));
  if (options.config !== null) {
    const config = options.config ?? validConfig();
    writeFileSync(
      join(configDir, 'config.json'),
      typeof config === 'string' ? config : JSON.stringify(config),
    );
  }
  if (options.slackEnv !== null) secretsFile(join(configDir, 'slack.env'), options.slackEnv ?? SLACK_ENV);
  if (options.agentEnv !== null) secretsFile(join(configDir, 'agent.env'), options.agentEnv ?? AGENT_ENV);
  if (options.daemon !== undefined) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeHealth(healthFile(stateDir), options.daemon);
  }
  if (options.installed !== undefined) installService(home, options.installed);
  const asked: string[] = [];
  const deps: DoctorDeps = {
    home,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    platform: 'darwin',
    nodeVersion: '26.14.0',
    manifest: { oauth_config: { scopes: { bot: [...SCOPES] } } },
    sandbox: async (path) => {
      asked.push(`sandbox ${path}`);
      return { ok: true };
    },
    agentVersion: (agent) => {
      asked.push(`version ${agent}`);
      return { pinned: '2.1.336', reported: async () => '2.1.336 (Claude Code)' };
    },
    isAlive: (pid) => {
      asked.push(`alive ${pid}`);
      return true;
    },
    isProgram: (path) => {
      asked.push(`program ${path}`);
      return true;
    },
    service: {
      status: async () => {
        asked.push('service');
        return { loaded: true, running: true, pid: PID };
      },
    },
    slack: {
      askBotToken: async (token) => {
        asked.push(`bot ${token}`);
        return botAnswer();
      },
      askAppToken: async (token) => {
        asked.push(`app ${token}`);
        return { ok: true };
      },
    },
    live: async (agent, config) => {
      asked.push(`live ${agent} ${config.agents.claude.model}`);
      return { model: MODEL, answer: 'OK' };
    },
    ...options.deps,
  };
  return { home, configDir, stateDir, asked, deps };
}

/** A machine on which everything is in place, the service is installed and a daemon runs. */
const healthy = (options: FixtureOptions = {}): Fixture =>
  fixture({ daemon: health(), installed: NODE, ...options });

/**
 * The same machine as a run sees it when the home directory of the account is a symbolic link:
 * what the run is given names the link, and the machine's own `home` stays the real directory.
 */
function throughLink(machine: Fixture): DoctorDeps {
  const elsewhere = mkdtempSync(join(tmpdir(), 'bridge-doctor-link-'));
  homes.push(elsewhere);
  const link = join(elsewhere, 'home');
  symlinkSync(machine.home, link);
  return { ...machine.deps, home: link, base: { ...machine.deps.base, home: link } };
}

/** Replace the configuration of a machine. */
function configure(machine: Fixture, config: Record<string, unknown>): void {
  writeFileSync(join(machine.configDir, 'config.json'), JSON.stringify(config));
}

function resultOf(report: DoctorReport, id: string): CheckResult {
  const found = report.checks.filter((check) => check.id === id);
  assert.equal(found.length, 1, `one result for ${id}`);
  return found[0] as CheckResult;
}

/** Run the checks of a machine and return the result of one. */
async function check(machine: Fixture, id: string): Promise<CheckResult> {
  return resultOf(await runDoctor(machine.deps), id);
}

const statuses = (report: DoctorReport): Record<string, CheckStatus> =>
  Object.fromEntries(report.checks.map((result) => [result.id, result.status]));

/** A value as the message of a failed assertion names it. */
const show = (value: unknown): string => String(JSON.stringify(value));

/** Everything a report says to a person: every result, and the text the command prints. */
const everythingSaid = (report: DoctorReport): string => `${JSON.stringify(report)}\n${formatReport(report)}`;

/**
 * What every result holds, whatever the machine looks like.
 * @param ids The checks of the platform the run was told: those of every platform but Linux,
 *   unless the test names others.
 */
function assertWellFormed(report: DoctorReport, ids: readonly string[] = IDS): void {
  assert.deepEqual(
    report.checks.map((result) => result.id),
    ids,
    'one result per check, in the order of the table',
  );
  assert.equal(
    report.ok,
    report.checks.every((result) => result.status !== 'fail'),
  );
  for (const result of report.checks) {
    assert.match(result.title, /[가-힣]/, `${result.id} has a Korean title`);
    for (const text of [result.detail, result.hint]) {
      if (text === undefined) continue;
      assert.ok(
        text !== '' && !/[\n\r\p{Cc}]/u.test(text),
        `${result.id} says one line: ${JSON.stringify(text)}`,
      );
    }
    if (result.status === 'ok' || result.status === 'skip') {
      assert.equal(result.hint, undefined, `${result.id} gives a hint only when it warns or fails`);
    }
    if (result.status !== 'ok') assert.ok(result.detail, `${result.id} says what it found`);
  }
}

// ----------------------------------------------------------------------------- the report

describe('runDoctor', () => {
  it('reports every check of the table once, in its order, and passes a machine where all is in place', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assertWellFormed(report);
    assert.deepEqual(
      report.checks.map((result) => result.status),
      IDS.map(() => 'ok'),
      JSON.stringify(report.checks.filter((result) => result.status !== 'ok')),
    );
    assert.equal(report.ok, true);
  });

  it('is ok exactly when no check failed: warnings and skipped checks do not count', async () => {
    const quiet = fixture({ deps: { service: undefined, slack: undefined, live: undefined } });
    const without = await runDoctor(quiet.deps);
    assertWellFormed(without);
    assert.deepEqual(
      [...new Set(Object.values(statuses(without)))].sort(),
      ['ok', 'skip', 'warn'],
      JSON.stringify(statuses(without)),
    );
    assert.equal(without.ok, true);

    const broken = await runDoctor(healthy({ deps: { nodeVersion: '18.0.0' } }).deps);
    assertWellFormed(broken);
    assert.equal(resultOf(broken, 'node').status, 'fail');
    assert.equal(broken.ok, false);
  });

  it('passes the same machine when its home directory is reached through a symbolic link', async () => {
    const machine = healthy();
    // The project is named by where it really is: a path through the link is no place for one.
    configure(machine, validConfig({ projects: { scratch: { path: join(machine.home, 'scratch') } } }));
    const deps = throughLink(machine);
    const report = await runDoctor(deps);
    assertWellFormed(report);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((result) => result.status === 'fail')));
    assert.equal(everythingSaid(report).includes(deps.home), false, 'the home directory is written with ~');
    assert.equal(resultOf(report, 'config').detail, '~/.config/slack-agent-bridge/config.json');
    assert.ok(machine.asked.includes(`program ${NODE}`), 'the definition of the service was found');
  });

  it('fails the project of such a machine that is named through the link, and nothing else', async () => {
    const machine = healthy();
    const report = await runDoctor(throughLink(machine));
    assertWellFormed(report);
    assert.deepEqual(
      Object.entries(statuses(report)).filter(([, status]) => status !== 'ok'),
      [['projects', 'fail']],
    );
    assert.equal(
      resultOf(report, 'projects').detail,
      'scratch: 프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
    );
  });

  it('never rejects, whatever it is given', async () => {
    const strange: readonly unknown[] = [
      {},
      null,
      undefined,
      { home: 'relative/home' },
      { home: 7, base: null, manifest: null },
      { ...fixture().deps, home: '/' },
      { ...fixture().deps, base: undefined },
      { ...fixture().deps, sandbox: 'yes', agentVersion: null, isAlive: 7, service: {}, slack: {}, live: {} },
    ];
    for (const deps of strange) {
      const report = await runDoctor(deps as DoctorDeps);
      assertWellFormed(report);
      assert.equal(report.ok, false);
    }
  });
});

// ----------------------------------------------------------------------------- node

describe('the node check', () => {
  it('passes from the oldest supported major version on and fails below it', async () => {
    const rows: readonly (readonly [unknown, CheckStatus])[] = [
      [`${MIN_NODE_MAJOR}.0.0`, 'ok'],
      [`${MIN_NODE_MAJOR}.14.0`, 'ok'],
      [`${MIN_NODE_MAJOR + 1}.2.3`, 'ok'],
      ['100.0.0', 'ok'],
      [`v${MIN_NODE_MAJOR}.1.0`, 'ok'],
      [`${MIN_NODE_MAJOR}`, 'ok'],
      [`${MIN_NODE_MAJOR - 1}.99.99`, 'fail'],
      ['18.20.4', 'fail'],
      ['2.26.0', 'fail'],
      ['0.26.0', 'fail'],
      ['', 'fail'],
      ['latest', 'fail'],
      ['.26', 'fail'],
      [undefined, 'fail'],
      [MIN_NODE_MAJOR, 'fail'],
    ];
    for (const [nodeVersion, status] of rows) {
      const result = await check(fixture({ deps: { nodeVersion: nodeVersion as string } }), 'node');
      assert.equal(result.status, status, String(nodeVersion));
      if (status === 'fail') assert.match(result.hint ?? '', new RegExp(`Node ${MIN_NODE_MAJOR}`));
    }
  });

  it('names the version it found', async () => {
    assert.equal((await check(fixture(), 'node')).detail, 'Node 26.14.0');
    assert.match(
      (await check(fixture({ deps: { nodeVersion: '24.3.1' } }), 'node')).detail ?? '',
      /24\.3\.1/,
    );
  });
});

// ----------------------------------------------------------------------------- config

describe('the config check', () => {
  it('passes a configuration the daemon would start with, and names the file with ~', async () => {
    const result = await check(fixture(), 'config');
    assert.deepEqual(result, {
      id: 'config',
      title: result.title,
      status: 'ok',
      detail: '~/.config/slack-agent-bridge/config.json',
    });
  });

  it('fails when the file is missing, and points to init', async () => {
    const result = await check(fixture({ config: null }), 'config');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /config\.json 파일이 없습니다/);
    assert.match(result.hint ?? '', /init/);
  });

  it('fails for a link that leads nowhere in the place of config.json, says that no regular file stands there and names no form of init: none sets a machine up over the link', async () => {
    const machine = fixture({ config: null });
    const file = join(machine.configDir, 'config.json');
    symlinkSync(join(machine.home, 'a volume that is not mounted', 'config.json'), file);

    const result = await check(machine, 'config');

    assert.deepEqual(
      [result.status, result.detail, result.hint],
      [
        'fail',
        'config.json 자리에 일반 파일이 아닌 것이 있습니다.',
        '~/.config/slack-agent-bridge/config.json 경로를 비우고 파일로 다시 만들어 주세요.',
      ],
    );
    assert.equal(lstatSync(file).isSymbolicLink(), true, 'the link is as it was');
  });

  it('fails for a file that is no JSON, and says where', async () => {
    const result = await check(fixture({ config: '{\n  "machine": {,\n}' }), 'config');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /JSON이 아닙니다 \(2번째 줄 \d+번째 칸\)/);
    assert.match(result.hint ?? '', /~\/\.config\/slack-agent-bridge\/config\.json/);
  });

  it('fails with every issue the reader names', async () => {
    const config = validConfig({
      machine: { name: 'two\nlines' },
      agents: { claude: { model: MODEL, region: 'nowhere' } },
      surprise: true,
    });
    const result = await check(fixture({ config }), 'config');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /문제가 3건/);
    for (const key of ['machine.name', 'agents.claude.region', 'surprise']) {
      assert.ok(result.detail?.includes(`${key}: `), `names ${key}`);
    }
  });

  it('fails for a configuration that names what does not exist, a wrong shape and a place that is no file', async () => {
    const unusable: readonly unknown[] = [
      validConfig({ defaults: { agent: 'claude', project: 'missing' } }),
      validConfig({ projects: { scratch: { path: '~' } } }),
      validConfig({ projects: { scratch: { path: '~/.ssh/keys' } } }),
      [],
      'null',
      '"config"',
      '',
    ];
    for (const config of unusable) {
      const result = await check(fixture({ config }), 'config');
      assert.equal(result.status, 'fail', show(config));
    }
    const machine = fixture({ config: null });
    mkdirSync(join(machine.configDir, 'config.json'));
    const directory = await check(machine, 'config');
    assert.equal(directory.status, 'fail');
    assert.match(directory.detail ?? '', /EISDIR/);
  });

  it('fails for what is no regular file in the place of the file, and says to make it a file', async () => {
    const machine = fixture({ config: null });
    // A device that is at its end at once: nothing here can wait for it.
    symlinkSync('/dev/null', join(machine.configDir, 'config.json'));
    const result = await check(machine, 'config');
    assert.deepEqual(result, {
      id: 'config',
      title: result.title,
      status: 'fail',
      detail: 'config.json 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: '~/.config/slack-agent-bridge/config.json 경로를 비우고 파일로 다시 만들어 주세요.',
    });
  });

  it('fails for a file the account may not read', DENIED, async () => {
    const machine = fixture();
    chmodSync(join(machine.configDir, 'config.json'), 0o000);
    const result = await check(machine, 'config');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /EACCES/);
  });
});

// ----------------------------------------------------------------------------- secrets files

/** The ways `loadSecrets` refuses a file, each with what a result says about it. */
const UNREADABLE_SECRETS: readonly {
  name: string;
  /** Puts the file in that state. */
  arrange(file: string): void;
  says: RegExp;
  hint: RegExp;
}[] = [
  {
    name: 'a file that grants access to the group',
    arrange: (file) => chmodSync(file, 0o640),
    says: /\(권한 0640\)/,
    hint: /chmod 600 ~\/\.config\/slack-agent-bridge\//,
  },
  {
    name: 'a file that everybody can read',
    arrange: (file) => chmodSync(file, 0o644),
    says: /\(권한 0644\)/,
    hint: /chmod 600 ~\/\.config\/slack-agent-bridge\//,
  },
  {
    name: 'a file that others can write',
    arrange: (file) => chmodSync(file, 0o602),
    says: /\(권한 0602\)/,
    hint: /chmod 600/,
  },
  {
    name: 'a directory in the place of the file',
    arrange: (file) => {
      rmSync(file);
      mkdirSync(file, { mode: 0o700 });
    },
    says: /일반 파일이 아닌/,
    hint: /~\/\.config\/slack-agent-bridge\//,
  },
  {
    name: 'a line without a name',
    arrange: (file) => secretsFile(file, `A=1\n${BOT_TOKEN}\n`),
    says: /2번째 줄: KEY=VALUE 형식이 아닙니다/,
    hint: /KEY=VALUE/,
  },
  {
    name: 'a name the reader does not take',
    arrange: (file) => secretsFile(file, `MY-KEY=${BEDROCK_KEY}\n`),
    says: /1번째 줄: KEY=VALUE 형식이 아닙니다/,
    hint: /KEY=VALUE/,
  },
  {
    name: 'a quote that is not closed',
    arrange: (file) => secretsFile(file, `A=1\nB=2\nSLACK_BOT_TOKEN="${BOT_TOKEN}\n`),
    says: /3번째 줄: 따옴표가 닫히지 않았습니다/,
    hint: /KEY=VALUE/,
  },
  {
    name: 'text after the closing quote',
    arrange: (file) => secretsFile(file, `SLACK_APP_TOKEN="${APP_TOKEN}" # the token\n`),
    says: /1번째 줄: 닫는 따옴표 뒤에 글자가 있습니다/,
    hint: /KEY=VALUE/,
  },
  {
    name: 'a bare value with a space',
    arrange: (file) => secretsFile(file, `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY} tail\n`),
    says: /1번째 줄: 공백이 있는 값은 따옴표로 감싸야 합니다/,
    hint: /KEY=VALUE/,
  },
  {
    name: 'a name that is set twice',
    arrange: (file) =>
      secretsFile(file, `SLACK_BOT_TOKEN=${BOT_TOKEN}\n# again\nexport SLACK_BOT_TOKEN=${BOT_TOKEN}\n`),
    says: /3번째 줄: 같은 이름이 두 번 나옵니다/,
    hint: /KEY=VALUE/,
  },
  {
    // A key pasted on a line of its own can end in "=" and read like a name: it is never repeated.
    name: 'a key on a line of its own, twice',
    arrange: (file) => secretsFile(file, `PLANTEDKEYMARKER=\nPLANTEDKEYMARKER=\n`),
    says: /2번째 줄: 같은 이름이 두 번 나옵니다/,
    hint: /KEY=VALUE/,
  },
];

describe('the secrets.slack check', () => {
  it('passes a file only the owner can access that holds both tokens in their shapes', async () => {
    const files: readonly string[] = [
      SLACK_ENV,
      `# tokens of this machine\nexport SLACK_BOT_TOKEN="${BOT_TOKEN}"\n\nSLACK_APP_TOKEN='${APP_TOKEN}'\nEXTRA=1\n`,
    ];
    for (const slackEnv of files) {
      const result = await check(fixture({ slackEnv }), 'secrets.slack');
      assert.equal(result.status, 'ok', slackEnv.replaceAll(BOT_TOKEN, '…'));
      assert.equal(result.detail, '~/.config/slack-agent-bridge/slack.env');
    }
    const readOnly = fixture();
    chmodSync(join(readOnly.configDir, 'slack.env'), 0o400);
    assert.equal((await check(readOnly, 'secrets.slack')).status, 'ok');
  });

  it('fails when a token is missing or does not have its shape, and names the variable, never the value', async () => {
    const rows: readonly (readonly [content: string, says: readonly RegExp[]])[] = [
      [`SLACK_APP_TOKEN=${APP_TOKEN}\n`, [/SLACK_BOT_TOKEN 값이 없습니다/]],
      [`SLACK_BOT_TOKEN=${BOT_TOKEN}\n`, [/SLACK_APP_TOKEN 값이 없습니다/]],
      [`SLACK_BOT_TOKEN=\nSLACK_APP_TOKEN=${APP_TOKEN}\n`, [/SLACK_BOT_TOKEN 값이 없습니다/]],
      ['', [/SLACK_BOT_TOKEN 값이 없습니다/, /SLACK_APP_TOKEN 값이 없습니다/]],
      [
        `SLACK_BOT_TOKEN=${APP_TOKEN}\nSLACK_APP_TOKEN=${BOT_TOKEN}\n`,
        [
          /SLACK_BOT_TOKEN 값이 봇 토큰\(xoxb-\) 모양이 아닙니다/,
          /SLACK_APP_TOKEN 값이 앱 토큰\(xapp-\) 모양이 아닙니다/,
        ],
      ],
      [`SLACK_BOT_TOKEN=replace-me\nSLACK_APP_TOKEN=${APP_TOKEN}\n`, [/SLACK_BOT_TOKEN 값이 봇 토큰/]],
      [`SLACK_BOT_TOKEN=${BOT_TOKEN}\nSLACK_APP_TOKEN=${BOT_TOKEN}\n`, [/SLACK_APP_TOKEN 값이 앱 토큰/]],
      [`slack_bot_token=${BOT_TOKEN}\nslack_app_token=${APP_TOKEN}\n`, [/SLACK_BOT_TOKEN 값이 없습니다/]],
    ];
    for (const [slackEnv, says] of rows) {
      const result = await check(fixture({ slackEnv }), 'secrets.slack');
      assert.equal(result.status, 'fail');
      for (const pattern of says) assert.match(result.detail ?? '', pattern);
      assert.match(result.hint ?? '', /~\/\.config\/slack-agent-bridge\/slack\.env/);
    }
  });

  it('fails when the file is missing', async () => {
    const result = await check(fixture({ slackEnv: null }), 'secrets.slack');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /slack\.env 파일이 없습니다/);
    assert.match(result.hint ?? '', /~\/\.config\/slack-agent-bridge\/slack\.env 파일을 만들/);
  });

  it('names init for a missing file only on a machine without config.json, which init sets up: on a machine of Slack that is set up init changes nothing, and the hint says what to put into the file', async () => {
    const without = await check(fixture({ config: null, slackEnv: null }), 'secrets.slack');
    assert.equal(
      without.hint,
      'init 명령을 실행하거나 ~/.config/slack-agent-bridge/slack.env 파일을 만들어 주세요.',
    );
    const setUp = await check(fixture({ slackEnv: null }), 'secrets.slack');
    assert.equal(
      setUp.hint,
      '~/.config/slack-agent-bridge/slack.env 파일을 만들고 두 토큰을 넣어 주세요 (받는 방법: docs/setup-slack-app.md).',
    );
  });

  it('names no form of init where config.json is there and cannot be read: no form of init changes such a machine, so the hint says what to put into the file', async () => {
    const PUT =
      '~/.config/slack-agent-bridge/slack.env 파일을 만들고 두 토큰을 넣어 주세요 (받는 방법: docs/setup-slack-app.md).';
    const unreadable: readonly (readonly [what: string, config: string, put?: (file: string) => void])[] = [
      [
        'a configuration of Slack with a key the bridge does not know',
        JSON.stringify(validConfig({ colour: 'blue' })),
      ],
      [
        'a configuration of Slack whose default project is not registered',
        JSON.stringify(validConfig({ defaults: { agent: 'claude', project: 'missing' } })),
      ],
      ['a configuration that names neither chat service', JSON.stringify(validConfig({ slack: undefined }))],
      ['a file that is no JSON', JSON.stringify(validConfig()).slice(0, -10)],
      ['a file that holds nothing', ''],
      [
        'a directory',
        '',
        (file) => {
          rmSync(file);
          mkdirSync(file);
        },
      ],
      [
        'a link that leads nowhere',
        '',
        (file) => {
          rmSync(file);
          symlinkSync(join(dirname(file), 'nowhere.json'), file);
        },
      ],
    ];
    for (const [what, config, put] of unreadable) {
      const machine = fixture({ config, slackEnv: null });
      put?.(join(machine.configDir, 'config.json'));
      const report = await runDoctor(machine.deps);
      assert.equal(resultOf(report, 'config').status, 'fail', what);
      const result = resultOf(report, 'secrets.slack');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', 'slack.env 파일이 없습니다.', PUT],
        what,
      );
      // No row of such a machine names a form of init, whatever else is wrong with it.
      for (const row of report.checks) {
        assert.doesNotMatch(`${row.detail} ${row.hint}`, /\binit\b/, `${what}: ${row.id}`);
      }
    }
  });

  for (const refusal of UNREADABLE_SECRETS) {
    it(`fails for ${refusal.name}`, async () => {
      const machine = fixture();
      refusal.arrange(join(machine.configDir, 'slack.env'));
      const result = await check(machine, 'secrets.slack');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', refusal.says);
      assert.match(result.detail ?? '', /^slack\.env/);
      assert.match(result.hint ?? '', refusal.hint);
    });
  }

  it('fails for a file the account may not read', DENIED, async () => {
    const machine = fixture();
    chmodSync(join(machine.configDir, 'slack.env'), 0o000);
    const result = await check(machine, 'secrets.slack');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /EACCES/);
  });
});

describe('the secrets.agent check', () => {
  it('passes a file from which an agent environment is built and that names a Bedrock credential', async () => {
    const files: readonly string[] = [
      AGENT_ENV,
      `AWS_ACCESS_KEY_ID=planted-id\nAWS_SECRET_ACCESS_KEY=${BEDROCK_KEY}\n`,
      `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}\nAWS_REGION=eu-west-9\nPATH=/somewhere/else\n`,
    ];
    for (const agentEnv of files) {
      const result = await check(fixture({ agentEnv }), 'secrets.agent');
      assert.equal(result.status, 'ok', agentEnv.replaceAll(BEDROCK_KEY, '…'));
      assert.equal(result.detail, '~/.config/slack-agent-bridge/agent.env');
    }
  });

  it('fails when a credential holds a space, a character nobody sees or a letter no key has, and names the variable, never its value', async () => {
    const chr = (code: number): string => String.fromCodePoint(code);
    const files: readonly (readonly [name: string, agentEnv: string])[] = [
      ['AWS_BEARER_TOKEN_BEDROCK', `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}${chr(0x200b)}\n`],
      ['AWS_BEARER_TOKEN_BEDROCK', `AWS_BEARER_TOKEN_BEDROCK="${BEDROCK_KEY} twice"\n`],
      ['AWS_BEARER_TOKEN_BEDROCK', `AWS_BEARER_TOKEN_BEDROCK=${chr(0xd55c)}${chr(0xae00)}${BEDROCK_KEY}\n`],
      [
        'AWS_SECRET_ACCESS_KEY',
        `AWS_ACCESS_KEY_ID=planted-id\nAWS_SECRET_ACCESS_KEY=${BEDROCK_KEY}${chr(0xfe0f)}\n`,
      ],
      [
        'AWS_ACCESS_KEY_ID',
        `AWS_ACCESS_KEY_ID=planted${chr(0x200b)}id\nAWS_SECRET_ACCESS_KEY=${BEDROCK_KEY}\n`,
      ],
      [
        'AWS_SESSION_TOKEN',
        `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}\nAWS_SESSION_TOKEN=session${chr(0x200b)}token\n`,
      ],
    ];
    for (const [name, agentEnv] of files) {
      const result = await check(fixture({ agentEnv }), 'secrets.agent');
      const label = `${name}: ${JSON.stringify(agentEnv.replaceAll(BEDROCK_KEY, '…'))}`;
      assert.equal(result.status, 'fail', label);
      assert.equal(
        result.detail,
        `agent.env 파일의 ${name} 값에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다.`,
        label,
      );
      // The hint says what to do with the file, and sends nobody to start the machine over for it.
      assert.equal(result.hint, '~/.config/slack-agent-bridge/agent.env 파일의 그 줄을 고쳐 주세요.', label);
      assert.equal(JSON.stringify(result).includes(BEDROCK_KEY), false, 'the value is not repeated');
    }
    // A variable that is no credential may hold what it likes.
    const plain = await check(
      fixture({ agentEnv: `${AGENT_ENV}AWS_PROFILE=${chr(0xd55c)}${chr(0xae00)}\n` }),
      'secrets.agent',
    );
    assert.equal(plain.status, 'ok');
  });

  it('warns when the environment is built and names no Bedrock credential', async () => {
    const files: readonly string[] = [
      '',
      '# nothing yet\n',
      'AWS_BEARER_TOKEN_BEDROCK=\n',
      'AWS_ACCESS_KEY_ID=planted-id\n',
      `AWS_SECRET_ACCESS_KEY=${BEDROCK_KEY}\n`,
      `AWS_ACCESS_KEY_ID=\nAWS_SECRET_ACCESS_KEY=${BEDROCK_KEY}\n`,
      'AWS_REGION=us-east-1\nAWS_PROFILE=bridge\n',
    ];
    for (const agentEnv of files) {
      const result = await check(fixture({ agentEnv }), 'secrets.agent');
      assert.equal(result.status, 'warn', agentEnv.replaceAll(BEDROCK_KEY, '…'));
      assert.match(result.detail ?? '', /Bedrock 자격증명이 없습니다/);
      assert.match(result.hint ?? '', /AWS_BEARER_TOKEN_BEDROCK/);
      // The file is named whole, also where it names a profile that is a part of that name.
      assert.match(result.hint ?? '', /~\/\.config\/slack-agent-bridge\/agent\.env 파일에/);
    }
  });

  it('fails when the file holds what must not reach an agent, and names the variable, never the value', async () => {
    const rows: readonly (readonly [extra: string, names: readonly string[]])[] = [
      [`SLACK_BOT_TOKEN=${BOT_TOKEN}`, ['SLACK_BOT_TOKEN']],
      [`SLACK_SIGNING_SECRET=${BOT_TOKEN}`, ['SLACK_SIGNING_SECRET']],
      [`DISCORD_BOT_TOKEN=${BOT_TOKEN}`, ['DISCORD_BOT_TOKEN']],
      [`GH_TOKEN=${BOT_TOKEN}`, ['GH_TOKEN']],
      [`SSH_AUTH_SOCK=/tmp/agent.sock`, ['SSH_AUTH_SOCK']],
      [`ANTHROPIC_API_KEY=${BEDROCK_KEY}x`, ['ANTHROPIC_API_KEY']],
      [
        `OPENAI_API_KEY=${BEDROCK_KEY}x\nANTHROPIC_AUTH_TOKEN=${BEDROCK_KEY}y`,
        ['ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY'],
      ],
    ];
    for (const [extra, names] of rows) {
      const result = await check(fixture({ agentEnv: `${AGENT_ENV}${extra}\n` }), 'secrets.agent');
      assert.equal(result.status, 'fail', names.join());
      for (const name of names) assert.ok(result.detail?.includes(name), `names ${name}`);
      assert.match(result.hint ?? '', /~\/\.config\/slack-agent-bridge\/agent\.env/);
    }
  });

  it('fails when the file is missing, and says to make the file: the row is of a machine that is set up, where init changes nothing', async () => {
    const result = await check(fixture({ agentEnv: null }), 'secrets.agent');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /agent\.env 파일이 없습니다/);
    assert.equal(result.hint, '~/.config/slack-agent-bridge/agent.env 파일을 만들어 주세요.');
  });

  for (const refusal of UNREADABLE_SECRETS) {
    it(`fails for ${refusal.name}`, async () => {
      const machine = fixture();
      refusal.arrange(join(machine.configDir, 'agent.env'));
      const result = await check(machine, 'secrets.agent');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', refusal.says);
      assert.match(result.detail ?? '', /^agent\.env/);
    });
  }

  it('builds the environment with the base variables it was given and the region of the configuration', async () => {
    // A base the builder cannot use shows that the daemon's own builder is asked.
    const machine = fixture({ deps: { base: undefined as unknown as DoctorDeps['base'] } });
    const result = await check(machine, 'secrets.agent');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /TypeError/);
  });
});

// ----------------------------------------------------------------------------- state

const EMPTY_STATE = {
  schemaVersion: 1,
  claims: [],
  sessions: [],
  approvals: [],
  pendingPosts: [],
  values: [],
};

const session = (id: string, phase: string): Record<string, unknown> => ({
  id,
  thread: { channel: 'D0000000007', threadTs: `1700000000.00010${id.length}` },
  agent: 'claude',
  cwd: '/work',
  mode: 'ask',
  phase,
  title: 'a task',
  waiting: [],
  createdAt: 0,
  activeAt: 0,
  processGroups: [],
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});

const approval = (id: string, state: string): Record<string, unknown> => ({
  id,
  sessionId: 's1',
  requestId: 'r1',
  subjectHash: 'h',
  summary: 'run',
  offers: ['approve', 'deny'],
  state,
  createdAt: 0,
});

describe('the state check', () => {
  const stateFile = (machine: Fixture, content: unknown, mode = 0o700): void => {
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 });
    chmodSync(machine.stateDir, mode);
    if (content !== undefined) {
      const text = typeof content === 'string' ? content : JSON.stringify(content);
      writeFileSync(join(machine.stateDir, 'state.json'), text, { mode: 0o600 });
    }
  };

  it('passes when the state directory is absent: the daemon makes it', async () => {
    const result = await check(fixture(), 'state');
    assert.equal(result.status, 'ok');
  });

  it('passes a directory only the owner can enter, with no state file or one the daemon starts from', async () => {
    const empty = fixture();
    stateFile(empty, undefined);
    assert.equal((await check(empty, 'state')).status, 'ok');

    const fresh = fixture();
    stateFile(fresh, EMPTY_STATE);
    assert.equal((await check(fresh, 'state')).status, 'ok');

    const busy = fixture();
    stateFile(busy, {
      ...EMPTY_STATE,
      sessions: [session('s1', 'running'), session('s22', 'dormant')],
      approvals: [approval('a1', 'pending'), approval('a2', 'approved')],
    });
    const result = await check(busy, 'state');
    assert.equal(result.status, 'ok');
    assert.match(result.detail ?? '', /세션 2개/);
    assert.match(result.detail ?? '', /승인 1건/);
  });

  it('passes a state directory that is a link to a directory only the owner can enter', async () => {
    const machine = fixture();
    mkdirSync(join(machine.home, 'elsewhere'), { mode: 0o700 });
    mkdirSync(join(machine.home, '.local', 'state'), { recursive: true });
    symlinkSync(join(machine.home, 'elsewhere'), machine.stateDir);
    assert.equal((await check(machine, 'state')).status, 'ok');
  });

  it('fails for a directory that others can enter, list or write to', async () => {
    for (const mode of [0o755, 0o750, 0o710, 0o701, 0o704, 0o720, 0o777]) {
      const machine = fixture();
      stateFile(machine, EMPTY_STATE, mode);
      const result = await check(machine, 'state');
      assert.equal(result.status, 'fail', mode.toString(8));
      assert.ok(result.detail?.includes(mode.toString(8)), `names the mode ${mode.toString(8)}`);
      assert.match(result.hint ?? '', /chmod 700 ~\/\.local\/state\/slack-agent-bridge/);
    }
  });

  it('fails when something that is no directory stands in the place of the state directory', async () => {
    const file = fixture();
    mkdirSync(join(file.home, '.local', 'state'), { recursive: true });
    writeFileSync(file.stateDir, 'not a directory', { mode: 0o600 });
    const inPlace = await check(file, 'state');
    assert.equal(inPlace.status, 'fail');
    assert.match(inPlace.detail ?? '', /디렉터리가 아닌 것/);

    const blocked = fixture();
    writeFileSync(join(blocked.home, '.local'), 'a file where a directory belongs');
    const result = await check(blocked, 'state');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /상태 디렉터리를 확인할 수 없습니다 \(ENOTDIR\)/);
  });

  it('fails for a state file the daemon could not start from, without a word of the file', async () => {
    const rows: readonly (readonly [content: unknown, says: RegExp])[] = [
      ['{ "schemaVersion": 1, PLANTED-STATE-TEXT', /JSON이 아닙니다/],
      ['', /JSON이 아닙니다/],
      [{ ...EMPTY_STATE, schemaVersion: 2 }, /더 새로운 버전/],
      [{ schemaVersion: 1 }, /이 버전이 읽을 수 없습니다/],
      [{ ...EMPTY_STATE, schemaVersion: 0 }, /이 버전이 읽을 수 없습니다/],
      [[], /이 버전이 읽을 수 없습니다/],
      [
        { ...EMPTY_STATE, sessions: [session('s1', 'idle'), session('s1', 'idle')] },
        /이 버전이 읽을 수 없습니다/,
      ],
      [{ ...EMPTY_STATE, sessions: [session('PLANTED-STATE-TEXT', 'flying')] }, /이 버전이 읽을 수 없습니다/],
      [{ ...EMPTY_STATE, 'PLANTED-STATE-TEXT': 1 }, /이 버전이 읽을 수 없습니다/],
    ];
    for (const [content, says] of rows) {
      const machine = fixture();
      stateFile(machine, content);
      const result = await check(machine, 'state');
      assert.equal(result.status, 'fail', show(content));
      assert.match(result.detail ?? '', says);
      assert.equal(`${result.detail} ${result.hint}`.includes('PLANTED-STATE-TEXT'), false);
    }
    const directory = fixture();
    stateFile(directory, undefined);
    mkdirSync(join(directory.stateDir, 'state.json'));
    const result = await check(directory, 'state');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /EISDIR/);
  });

  it('fails for what is no regular file in the place of the state file, and says to clear the path', async () => {
    const machine = fixture();
    stateFile(machine, undefined);
    // A device that is at its end at once: nothing here can wait for it.
    symlinkSync('/dev/null', join(machine.stateDir, 'state.json'));
    const result = await check(machine, 'state');
    assert.deepEqual(result, {
      id: 'state',
      title: result.title,
      status: 'fail',
      detail: 'state.json 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: '~/.local/state/slack-agent-bridge/state.json 경로를 비워 주세요.',
    });
  });

  it('fails for a state file the account may not read', DENIED, async () => {
    const machine = fixture();
    stateFile(machine, EMPTY_STATE);
    chmodSync(join(machine.stateDir, 'state.json'), 0o000);
    const result = await check(machine, 'state');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /EACCES/);
  });
});

// ----------------------------------------------------------------------------- projects

describe('the projects check', () => {
  const twoProjects = validConfig({
    projects: { scratch: { path: '~/scratch' }, site: { path: '~/work/site' } },
  });

  /** The commands that mend a project that cannot be used, each with what it is for. */
  const MEND =
    'project list로 이유를 확인해 주세요. 디렉터리를 옮겼다면 project move <별칭> <디렉터리>를 실행하고' +
    '(프로젝트의 설정은 그대로 남습니다), 더 쓰지 않는 등록이라면 project remove <별칭>으로 지워 주세요.';

  it('passes when every project opens and its directory can be listed', async () => {
    const machine = fixture({ config: twoProjects });
    mkdirSync(join(machine.home, 'work', 'site'), { recursive: true });
    const result = await check(machine, 'projects');
    assert.equal(result.status, 'ok');
    assert.equal(result.detail, '2개: scratch, site');
  });

  it('fails naming each alias that does not open with the reason, and no other', async () => {
    const machine = fixture({ config: twoProjects });
    const result = await check(machine, 'projects');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /^site: 프로젝트 디렉터리가 없거나 디렉터리가 아닙니다\.$/);
    assert.equal(result.hint, MEND);

    rmSync(join(machine.home, 'scratch'), { recursive: true });
    const both = await check(machine, 'projects');
    assert.match(both.detail ?? '', /scratch: 프로젝트 디렉터리가 없거나/);
    assert.match(both.detail ?? '', /site: 프로젝트 디렉터리가 없거나/);
    assert.equal(both.hint, MEND);
  });

  it('names in its hint the three commands that mend a project, whatever keeps the project from being used', async () => {
    const rows: readonly (readonly [what: string, arrange: (home: string) => void])[] = [
      ['a directory that is not there', () => {}],
      ['a file in the place of the directory', (home) => writeFileSync(join(home, 'work'), 'a file')],
      [
        'a path through a symbolic link',
        (home) => {
          mkdirSync(join(home, 'moved', 'site'), { recursive: true });
          symlinkSync(join(home, 'moved'), join(home, 'work'));
        },
      ],
    ];
    for (const [what, arrange] of rows) {
      const machine = fixture({ config: twoProjects });
      arrange(machine.home);
      const report = await runDoctor(machine.deps);
      const result = resultOf(report, 'projects');
      assert.deepEqual([result.status, result.hint], ['fail', MEND], what);
      for (const command of ['project list', 'project move <별칭> <디렉터리>', 'project remove <별칭>']) {
        assert.equal(result.hint?.includes(command), true, `${what}: ${command}`);
      }
      // A project that is removed and added again loses its settings: the hint names no such way.
      assert.equal(result.hint?.includes('project add'), false, what);
      // The report prints the hint as it is, on a line of its own below the check.
      assert.equal(formatReport(report).split('\n').includes(`  ${MEND}`), true, what);
    }
  });

  it('names commands that mend: the list shows the reason of the check, and the project moved to where its directory really is passes it with every setting it had', async () => {
    const settings = { instructions: false, network: { allowedDomains: ['registry.npmjs.org'] } };
    const machine = fixture({
      config: validConfig({
        projects: { scratch: { path: '~/scratch' }, site: { path: '~/work/site', ...settings } },
      }),
    });
    // The directory of the project was moved, and a link was left where it had been.
    mkdirSync(join(machine.home, 'moved', 'site'), { recursive: true });
    mkdirSync(join(machine.home, 'work'));
    symlinkSync(join(machine.home, 'moved', 'site'), join(machine.home, 'work', 'site'));
    const failed = await check(machine, 'projects');
    assert.deepEqual(
      [failed.status, failed.detail, failed.hint],
      ['fail', 'site: 프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.', MEND],
    );

    const deps = { home: machine.home, cwd: () => machine.home };
    assert.deepEqual(listProjects(deps).lines, [
      'scratch: ~/scratch (기본)',
      'site: ~/work/site ✖ 프로젝트 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
    ]);
    assert.equal(moveProject(deps, 'site', '~/moved/site').outcome, 'done');

    const mended = await check(machine, 'projects');
    assert.deepEqual([mended.status, mended.detail, mended.hint], ['ok', '2개: scratch, site', undefined]);
    const written = JSON.parse(readFileSync(join(machine.configDir, 'config.json'), 'utf8'));
    assert.deepEqual(written.projects.site, { path: '~/moved/site', ...settings });
  });

  it('names a command that mends for a registration that is no longer wanted: once it is removed, the check passes', async () => {
    const machine = fixture({ config: twoProjects });
    const failed = await check(machine, 'projects');
    assert.deepEqual([failed.status, failed.hint], ['fail', MEND]);

    assert.equal(removeProject({ home: machine.home }, 'site').outcome, 'done');

    const mended = await check(machine, 'projects');
    assert.deepEqual([mended.status, mended.detail, mended.hint], ['ok', '1개: scratch', undefined]);
  });

  it('fails for a project the bridge would refuse as a working directory', async () => {
    // A path through a link is refused as that, wherever the link leads.
    const linked = /경로가 심볼릭 링크를 거칩니다\. 실제 경로를 적어 주세요\.$/;
    const rows: readonly (readonly [arrange: (home: string) => void, says: RegExp])[] = [
      [(home) => writeFileSync(join(home, 'work'), 'a file'), /디렉터리가 없거나 디렉터리가 아닙니다/],
      [(home) => symlinkSync(join(home, 'scratch'), join(home, 'work')), linked],
      [(home) => symlinkSync(home, join(home, 'work')), linked],
      [
        (home) => {
          mkdirSync(join(home, '.ssh'));
          symlinkSync(join(home, '.ssh'), join(home, 'work'));
        },
        linked,
      ],
      [(home) => symlinkSync(join(home, '.config'), join(home, 'work')), linked],
    ];
    for (const [arrange, says] of rows) {
      const machine = fixture({ config: validConfig({ projects: { scratch: { path: '~/work' } } }) });
      arrange(machine.home);
      const result = await check(machine, 'projects');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', says);
      assert.match(result.detail ?? '', /^scratch: /);
    }
  });

  it('fails for a project that really is the home directory, a protected path or a directory around the bridge', async () => {
    // Named by where they really are, on a machine whose home directory is reached through a
    // link: the configuration compares paths as they are written, and takes all of them.
    const rows: readonly (readonly [path: (home: string) => string, says: RegExp])[] = [
      [(home) => home, /홈 디렉터리/],
      [(home) => join(home, '.ssh', 'keys'), /보호된 경로/],
      [(home) => join(home, '.config'), /브리지의 설정·상태 디렉터리/],
    ];
    for (const [path, says] of rows) {
      const machine = fixture();
      mkdirSync(join(machine.home, '.ssh', 'keys'), { recursive: true });
      configure(machine, validConfig({ projects: { scratch: { path: path(machine.home) } } }));
      const report = await runDoctor(throughLink(machine));
      assert.equal(resultOf(report, 'config').status, 'ok');
      const result = resultOf(report, 'projects');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', says);
      assert.match(result.detail ?? '', /^scratch: /);
    }
  });

  it('fails for a project one of whose extra writable directories the bridge would refuse', async () => {
    const withExtra = (allowWrite: readonly string[]): Record<string, unknown> =>
      validConfig({ projects: { scratch: { path: '~/scratch', allowWrite } } });

    const taken = fixture({ config: withExtra(['~/caches/npm', '~/caches/not-there-yet']) });
    mkdirSync(join(taken.home, 'caches', 'npm'), { recursive: true });
    assert.equal((await check(taken, 'projects')).status, 'ok');

    const linked = fixture({ config: withExtra(['~/caches/npm', '~/caches/link']) });
    mkdirSync(join(linked.home, 'caches', 'npm'), { recursive: true });
    symlinkSync(join(linked.home, 'scratch'), join(linked.home, 'caches', 'link'));
    const result = await check(linked, 'projects');
    assert.equal(result.status, 'fail');
    assert.equal(
      result.detail,
      'scratch: 프로젝트의 추가 쓰기 디렉터리의 경로가 심볼릭 링크를 거칩니다. 실제 경로를 적어 주세요.',
    );
  });

  it('fails for a project whose directory cannot be listed', DENIED, async () => {
    const machine = fixture();
    chmodSync(join(machine.home, 'scratch'), 0o300);
    const result = await check(machine, 'projects');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /^scratch: 디렉터리의 내용을 읽을 수 없습니다 \(EACCES\)\.$/);
  });
});

// ----------------------------------------------------------------------------- agent binary

describe('the agent.claude check', () => {
  const binary = (pinned: unknown, reported: () => Promise<unknown>): Partial<DoctorDeps> => ({
    agentVersion: () => ({ pinned, reported }) as ReturnType<DoctorDeps['agentVersion']>,
  });

  it('passes when the binary reports the pinned version, warns when it reports another', async () => {
    const rows: readonly (readonly [pinned: unknown, reported: unknown, CheckStatus])[] = [
      ['2.1.336', '2.1.336 (Claude Code)', 'ok'],
      ['2.1.336', '2.1.336', 'ok'],
      ['2.1.336', '2.1.336\n', 'ok'],
      [' 2.1.336 ', 'claude 2.1.336.', 'ok'],
      ['0.174.0', 'codex-cli 0.174.0', 'ok'],
      ['2.1.336', '2.1.337 (Claude Code)', 'warn'],
      ['2.1.33', '2.1.336 (Claude Code)', 'warn'],
      ['2.1.336', '12.1.336 (Claude Code)', 'warn'],
      ['2.1.336', '2.1.336.1', 'warn'],
      ['2.1.336', '2.1.336-beta.1', 'warn'],
      ['2.1.336', 'v2.1.336', 'warn'],
      ['2.1.336', '', 'warn'],
      ['', '2.1.336', 'warn'],
      [undefined, '2.1.336', 'warn'],
    ];
    for (const [pinned, reported, status] of rows) {
      const machine = fixture({ deps: binary(pinned, async () => reported) });
      const result = await check(machine, 'agent.claude');
      assert.equal(result.status, status, `${String(pinned)} / ${String(reported)}`);
      if (status === 'warn') assert.match(result.hint ?? '', /npm ci/);
    }
  });

  it('names both versions when they differ', async () => {
    const machine = fixture({ deps: binary('2.1.336', async () => '2.1.400 (Claude Code)\n') });
    const result = await check(machine, 'agent.claude');
    assert.match(result.detail ?? '', /2\.1\.336/);
    assert.match(result.detail ?? '', /2\.1\.400 \(Claude Code\)/);
  });

  it('fails when the binary is missing or does not run, and names the code of the error, never its text', async () => {
    const missing = Object.assign(new Error(`spawn ${BOT_TOKEN} ENOENT`), { code: 'ENOENT' });
    const rows: readonly (readonly [Partial<DoctorDeps>, RegExp])[] = [
      [binary('2.1.336', () => Promise.reject(missing)), /ENOENT/],
      [binary('2.1.336', () => Promise.reject(new RangeError(`exit ${BOT_TOKEN}`))), /RangeError/],
      [
        {
          agentVersion: () => {
            throw missing;
          },
        },
        /ENOENT/,
      ],
      [binary('2.1.336', async () => 2), /TypeError/],
      // A code that does not read like one is not passed on: the error is named instead.
      [
        binary('2.1.336', () =>
          Promise.reject(Object.assign(new RangeError('no'), { code: `no code ${BOT_TOKEN}` })),
        ),
        /RangeError/,
      ],
    ];
    for (const [deps, says] of rows) {
      const result = await check(fixture({ deps }), 'agent.claude');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', says);
      assert.equal(JSON.stringify(result).includes(BOT_TOKEN), false);
    }
  });

  it('asks the binary with the base variables of the machine and nothing of a secrets file', async () => {
    const rows: readonly (readonly [Partial<DoctorDeps['base']>, Record<string, string>])[] = [
      [{}, { LANG: 'en_US.UTF-8' }],
      [{ lang: 'ko_KR.UTF-8' }, { LANG: 'ko_KR.UTF-8' }],
      [{ user: 'tester' }, { LANG: 'en_US.UTF-8', USER: 'tester', LOGNAME: 'tester' }],
    ];
    for (const [extra, expected] of rows) {
      const seen: unknown[] = [];
      const machine = fixture();
      machine.deps.base = { ...machine.deps.base, ...extra };
      machine.deps.agentVersion = (agent, env) => {
        seen.push([agent, { ...env }]);
        return { pinned: '2.1.336', reported: async () => '2.1.336' };
      };
      assert.equal((await check(machine, 'agent.claude')).status, 'ok');
      const { home } = machine;
      assert.deepEqual(seen, [
        ['claude', { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: join(home, 'tmp'), ...expected }],
      ]);
    }
  });

  it('runs although the configuration cannot be read', async () => {
    const machine = fixture({ config: null });
    assert.equal((await check(machine, 'agent.claude')).status, 'ok');
    assert.ok(machine.asked.includes('version claude'));
  });
});

// ----------------------------------------------------------------------------- sandbox

describe('the sandbox check', () => {
  it('passes when the sandbox works with the PATH of the agents', async () => {
    const machine = fixture();
    machine.deps.base = { ...machine.deps.base, path: '/opt/tools/bin:/usr/bin' };
    assert.equal((await check(machine, 'sandbox')).status, 'ok');
    assert.ok(machine.asked.includes('sandbox /opt/tools/bin:/usr/bin'));
  });

  it('fails with the reason, and says what to do on that platform', async () => {
    const reason = 'a user and PID namespace inside bubblewrap: bwrap exited with status 1';
    const rows: readonly (readonly [NodeJS.Platform, RegExp])[] = [
      ['darwin', /sandbox-exec/],
      // Every distribution needs the two programs; what else it needs (AppArmor on Ubuntu) the document says.
      ['linux', /bubblewrap.*socat.*docs\/linux\.md.*배포판/],
      ['win32', /macOS와 Linux/],
      ['constructor' as NodeJS.Platform, /macOS와 Linux/],
    ];
    for (const [platform, hint] of rows) {
      const machine = fixture({ deps: { platform, sandbox: async () => ({ ok: false, reason }) } });
      const result = await check(machine, 'sandbox');
      assert.equal(result.status, 'fail');
      assert.ok(result.detail?.endsWith(reason), result.detail);
      assert.match(result.hint ?? '', hint);
    }
  });

  it('fails for an answer that is no answer', async () => {
    for (const answer of [undefined, null, {}, { ok: 'yes' }, 'ok']) {
      const machine = fixture({ deps: { sandbox: async () => answer as never } });
      assert.equal((await check(machine, 'sandbox')).status, 'fail', show(answer));
    }
  });
});

// ----------------------------------------------------------------------------- service and daemon

const serviceOf = (status: ServiceStatus | Error): DoctorDeps['service'] => ({
  status: async () => {
    if (status instanceof Error) throw status;
    return status;
  },
});

describe('the service check', () => {
  it('is skipped where the bridge knows no service manager', async () => {
    const result = await check(fixture({ deps: { service: undefined } }), 'service');
    assert.equal(result.status, 'skip');
    assert.ok(result.detail);
  });

  it('passes when the service is loaded and running, warns when it is not loaded, fails when it is loaded and not running', async () => {
    const rows: readonly (readonly [ServiceStatus, CheckStatus, RegExp])[] = [
      [{ loaded: true, running: true, pid: PID }, 'ok', /pid 4242/],
      [{ loaded: true, running: true }, 'ok', /실행 중/],
      // No definition is installed on the machine of this test.
      [{ loaded: false }, 'warn', /등록되어 있지 않습니다/],
      [
        { loaded: true, running: false, lastExitCode: 1 },
        'fail',
        /실행 중이 아닙니다 \(마지막 종료 코드 1\)/,
      ],
      [{ loaded: true, running: false, lastExitCode: -9 }, 'fail', /마지막 종료 코드 -9/],
      [{ loaded: true, running: false }, 'fail', /실행 중이 아닙니다\./],
    ];
    for (const [status, expected, says] of rows) {
      const result = await check(fixture({ deps: { service: serviceOf(status) } }), 'service');
      assert.equal(result.status, expected, show(status));
      assert.match(result.detail ?? '', says);
    }
  });

  it('names the order of a first installation where no service is installed, and the logs where it does not run', async () => {
    const absent = await check(fixture({ deps: { service: serviceOf({ loaded: false }) } }), 'service');
    // A deploy makes the release and starts nothing; installing the service comes after it.
    assert.match(absent.hint ?? '', /^먼저 deploy로 .+ 그다음 service install로 /);
    assert.doesNotMatch(absent.hint ?? '', /또는|service install.+deploy|service start/);
    const stopped = await check(
      fixture({ deps: { service: serviceOf({ loaded: true, running: false }) } }),
      'service',
    );
    assert.match(stopped.hint ?? '', /~\/\.local\/state\/slack-agent-bridge\/logs/);
    assert.match(stopped.hint ?? '', /service restart/);
  });

  it('says of a service that is installed and not loaded that it is not up, in the words service stop has for it, and names service start: its definition is there to load it from', async () => {
    const machine = fixture({ installed: NODE, deps: { service: serviceOf({ loaded: false }) } });
    const installed = await check(machine, 'service');
    assert.deepEqual(installed, {
      id: 'service',
      title: installed.title,
      status: 'warn',
      detail: '서비스가 올라와 있지 않습니다.',
      hint: 'service start로 서비스를 시작해 주세요.',
    });
  });

  it('says that no service is registered only of a machine without a definition, and names the order of a first installation there', async () => {
    const never = await check(fixture({ deps: { service: serviceOf({ loaded: false }) } }), 'service');
    assert.deepEqual(never, {
      id: 'service',
      title: never.title,
      status: 'warn',
      detail: '서비스가 등록되어 있지 않습니다.',
      hint: '먼저 deploy로 릴리스를 만들고, 그다음 service install로 서비스를 등록해 시작해 주세요.',
    });
  });

  /** What launchd can say of a service whose definition is installed, and what the check makes of it. */
  const ANSWERS: readonly (readonly [ServiceStatus, CheckStatus])[] = [
    [{ loaded: true, running: true, pid: PID }, 'ok'],
    [{ loaded: true, running: false, lastExitCode: 78 }, 'fail'],
    [{ loaded: false }, 'warn'],
  ];

  it('asks whether the Node binary that the installed definition names is there as a program, whatever launchd says', async () => {
    const node = '/opt/tools/node 26 & more/bin/node';
    for (const [status, expected] of ANSWERS) {
      const machine = fixture({ installed: node, deps: { service: serviceOf(status) } });
      const result = await check(machine, 'service');
      assert.equal(result.status, expected, show(status));
      assert.deepEqual(
        machine.asked.filter((line) => line.startsWith('program ')),
        [`program ${node}`],
        show(status),
      );
    }
  });

  it('looks for the definition below the home directory of the account, not below the home the agents are given', async () => {
    const asksAbout = (machine: Fixture): string[] =>
      machine.asked.filter((line) => line.startsWith('program '));

    const installed = fixture({ installed: NODE });
    installed.deps.base = { ...installed.deps.base, home: fixture().home };
    await check(installed, 'service');
    assert.deepEqual(asksAbout(installed), [`program ${NODE}`]);

    const bare = fixture();
    bare.deps.base = { ...bare.deps.base, home: fixture({ installed: NODE }).home };
    await check(bare, 'service');
    assert.deepEqual(asksAbout(bare), []);
  });

  it('fails when that binary is gone, loaded or not, and says to install the service again', async () => {
    for (const [status] of ANSWERS) {
      const machine = fixture({
        installed: NODE,
        deps: { service: serviceOf(status), isProgram: () => false },
      });
      const result = await check(machine, 'service');
      assert.deepEqual(
        result,
        {
          id: 'service',
          title: result.title,
          status: 'fail',
          detail: '서비스 정의에 적힌 Node 실행 파일이 없습니다.',
          hint: 'service install을 다시 실행해 주세요.',
        },
        show(status),
      );
    }
  });

  it('takes the binary for there only when that is plainly said', async () => {
    for (const answer of [undefined, null, 1, 'yes']) {
      const machine = fixture({ installed: NODE, deps: { isProgram: () => answer as never } });
      assert.equal((await check(machine, 'service')).status, 'fail', String(answer));
    }
  });

  /** Where the definition of the service lies in a home directory. */
  const definition = (home: string): string => plistPath(home, DEFAULT_SERVICE_LABEL);

  /** Machines without an installed service: no definition, or none that names a program. */
  const NOT_INSTALLED: readonly (readonly [name: string, arrange: (home: string) => void])[] = [
    ['nothing is installed', () => {}],
    [
      'the definition is empty',
      (home) => {
        installService(home, NODE);
        writeFileSync(definition(home), '');
      },
    ],
    [
      'the definition names a program by no absolute path',
      (home) => {
        installService(home, NODE);
        writeFileSync(definition(home), readFileSync(definition(home), 'utf8').replace(NODE, 'node'));
      },
    ],
    [
      'a directory stands in the place of the definition',
      (home) => mkdirSync(definition(home), { recursive: true }),
    ],
    [
      'the definition is that of another service',
      (home) => {
        installService(home, NODE);
        renameSync(definition(home), join(dirname(definition(home)), 'another-service.plist'));
      },
    ],
  ];

  it('asks about no binary where no definition is installed, or none that names a program', async () => {
    for (const [name, arrange] of NOT_INSTALLED) {
      for (const [status, expected] of ANSWERS) {
        const machine = fixture({ deps: { service: serviceOf(status) } });
        arrange(machine.home);
        const result = await check(machine, 'service');
        assert.equal(result.status, expected, `${name}: ${show(status)}`);
        assert.deepEqual(
          machine.asked.filter((line) => line.startsWith('program ')),
          [],
          name,
        );
      }
    }
  });

  it('takes a service for not installed where no definition names a program: not loaded, its hint is that of a first installation', async () => {
    for (const [name, arrange] of NOT_INSTALLED) {
      const machine = fixture({ deps: { service: serviceOf({ loaded: false }) } });
      arrange(machine.home);
      const result = await check(machine, 'service');
      assert.equal(result.status, 'warn', name);
      assert.match(result.hint ?? '', /^먼저 deploy로 .+ 그다음 service install로 /, name);
    }
  });

  /** Where the definition of these machines has the program: below the release link. */
  const entryOf = (home: string): string => join(installDirOf(home), 'current', 'src', 'cli.ts');

  /** What can have become of the release the definition runs; `gone` takes it away. */
  const NO_RELEASE: readonly (readonly [name: string, gone: (home: string) => void])[] = [
    ['there is no link to a current release', (home) => rmSync(join(installDirOf(home), 'current'))],
    [
      'the link leads to a release that was removed',
      (home) => rmSync(join(installDirOf(home), 'releases'), { recursive: true }),
    ],
    ['the release holds no command line', (home) => rmSync(entryOf(home))],
    [
      'a directory stands in the place of the command line',
      (home) => {
        rmSync(entryOf(home));
        mkdirSync(entryOf(home));
      },
    ],
  ];

  it('fails when the release the definition runs is not there, whatever launchd says, and says that deploy makes it', async () => {
    for (const [name, gone] of NO_RELEASE) {
      for (const [status] of ANSWERS) {
        const machine = fixture({ installed: NODE, deps: { service: serviceOf(status) } });
        gone(machine.home);
        const result = await check(machine, 'service');
        assert.deepEqual(
          result,
          {
            id: 'service',
            title: result.title,
            status: 'fail',
            detail: '서비스가 실행할 현재 릴리스가 없습니다.',
            hint: 'deploy로 릴리스를 만들어 주세요.',
          },
          `${name}: ${show(status)}`,
        );
      }
    }
  });

  it('names service start again once a deploy has made the release: only a service with something to run is one to start', async () => {
    const machine = fixture({ installed: NODE, deps: { service: serviceOf({ loaded: false }) } });
    const link = join(installDirOf(machine.home), 'current');
    rmSync(link);
    const without = await check(machine, 'service');
    assert.equal(without.status, 'fail');
    assert.doesNotMatch(without.hint ?? '', /service start/);

    symlinkSync(join('releases', COMMIT), link);
    const made = await check(machine, 'service');
    assert.deepEqual([made.status, made.hint], ['warn', 'service start로 서비스를 시작해 주세요.']);
  });

  it('looks at the Node binary before the release, and names the way out that works: an install where a release is registered, otherwise the service has to go first', async () => {
    // Without a registered release an install is refused, and so is a deploy while the service
    // is installed: the command line names the same way for this machine (`service start`).
    const registered = new Set([
      'the release holds no command line',
      'a directory stands in the place of the command line',
    ]);
    for (const [name, gone] of NO_RELEASE) {
      for (const [status] of ANSWERS) {
        const machine = fixture({
          installed: NODE,
          deps: { service: serviceOf(status), isProgram: () => false },
        });
        gone(machine.home);
        const result = await check(machine, 'service');
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          [
            'fail',
            '서비스 정의에 적힌 Node 실행 파일이 없습니다.',
            registered.has(name)
              ? 'service install을 다시 실행해 주세요.'
              : 'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.',
          ],
          `${name}: ${show(status)}`,
        );
      }
    }
  });

  it('fails for a definition that runs a file elsewhere which is not there, and says to install the service again: no deploy makes that file', async () => {
    for (const [status, expected] of ANSWERS) {
      const machine = fixture({ installed: NODE, deps: { service: serviceOf(status) } });
      // As `service install --dev` writes it: the service runs a working copy, which has moved away.
      const copy = join(machine.home, 'work', 'bridge');
      writeFileSync(
        definition(machine.home),
        readFileSync(definition(machine.home), 'utf8').replaceAll(
          join(installDirOf(machine.home), 'current'),
          copy,
        ),
      );
      const result = await check(machine, 'service');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', '서비스 정의에 적힌 프로그램 파일이 없습니다.', 'service install을 다시 실행해 주세요.'],
        show(status),
      );

      mkdirSync(join(copy, 'src'), { recursive: true });
      writeFileSync(join(copy, 'src', 'cli.ts'), '');
      assert.equal((await check(machine, 'service')).status, expected, 'with the file in its place');
    }
  });

  it('has no judgement of the binary of its own: what it is handed decides, whatever lies at the path', async () => {
    const machine = fixture();
    const node = join(machine.home, 'tools', 'bin', 'node');
    installService(machine.home, node);
    const found = async (answer: boolean): Promise<CheckStatus> => {
      machine.deps.isProgram = () => answer;
      return (await check(machine, 'service')).status;
    };

    assert.equal(await found(true), 'ok', 'nothing is there, and the run is told that a program is');
    mkdirSync(dirname(node), { recursive: true });
    writeFileSync(node, '');
    chmodSync(node, 0o755);
    assert.equal(await found(false), 'fail', 'a program is there, and the run is told that none is');
  });

  it('fails when it is handed nothing that judges the binary', async () => {
    for (const judgement of [undefined, null, true, 'yes']) {
      const machine = fixture({ installed: NODE, deps: { isProgram: judgement as never } });
      const result = await check(machine, 'service');
      assert.equal(result.status, 'fail', String(judgement));
      assert.match(result.detail ?? '', /TypeError/, String(judgement));
    }
  });

  it('tells the health check what launchd said also when the binary is gone', async () => {
    const machine = fixture({
      installed: NODE,
      daemon: health({ state: 'failed' }),
      deps: { isProgram: () => false },
    });
    const report = await runDoctor(machine.deps);
    assert.equal(resultOf(report, 'service').status, 'fail');
    assert.equal(resultOf(report, 'health').status, 'fail', 'the service runs, so the record counts');
  });

  it('fails for a status that is no status', async () => {
    for (const status of [
      undefined,
      null,
      {},
      { loaded: 'yes' },
      { loaded: true },
      { loaded: true, running: 1 },
    ]) {
      const machine = fixture({ deps: { service: { status: async () => status as never } } });
      assert.equal((await check(machine, 'service')).status, 'fail', show(status));
    }
  });
});

describe('the health check', () => {
  const RUNS: ServiceStatus = { loaded: true, running: true, pid: PID };
  const STOPPED: ServiceStatus = { loaded: true, running: false, lastExitCode: 1 };
  const NOT_LOADED: ServiceStatus = { loaded: false };

  type Row = readonly [
    state: Health['state'],
    alive: boolean,
    service: ServiceStatus | Error | undefined,
    expected: CheckStatus,
  ];

  /**
   * What the record of a daemon means. It fails only while the service says a daemon runs: with
   * the service stopped, not installed or unknown, the same record is a warning.
   */
  const TABLE: readonly Row[] = [
    ['connected', true, RUNS, 'ok'],
    ['connected', true, NOT_LOADED, 'ok'],
    ['connected', true, STOPPED, 'ok'],
    ['connected', true, undefined, 'ok'],
    ['connected', false, RUNS, 'fail'],
    ['connected', false, STOPPED, 'warn'],
    ['connected', false, NOT_LOADED, 'warn'],
    ['connected', false, undefined, 'warn'],
    ['connected', false, new Error('launchctl is gone'), 'warn'],
    ['starting', true, RUNS, 'warn'],
    ['starting', true, undefined, 'warn'],
    ['starting', false, RUNS, 'fail'],
    ['starting', false, NOT_LOADED, 'warn'],
    ['disconnected', true, RUNS, 'warn'],
    ['disconnected', false, RUNS, 'fail'],
    ['disconnected', false, undefined, 'warn'],
    ['stopping', true, RUNS, 'warn'],
    ['stopping', false, RUNS, 'fail'],
    ['stopping', false, NOT_LOADED, 'warn'],
    ['failed', true, RUNS, 'fail'],
    ['failed', false, RUNS, 'fail'],
    ['failed', true, STOPPED, 'warn'],
    ['failed', false, NOT_LOADED, 'warn'],
    ['failed', true, undefined, 'warn'],
    ['failed', false, new Error('launchctl is gone'), 'warn'],
  ];

  for (const [state, alive, service, expected] of TABLE) {
    const said = service instanceof Error ? 'cannot be asked' : JSON.stringify(service ?? 'absent');
    it(`is ${expected} for a daemon that says ${state} and is ${alive ? 'alive' : 'gone'} while the service ${said}`, async () => {
      const machine = fixture({
        daemon: health({ state }),
        deps: { isAlive: () => alive, service: service === undefined ? undefined : serviceOf(service) },
      });
      const result = await check(machine, 'health');
      assert.equal(result.status, expected);
    });
  }

  it('says that the daemon could not start while the service runs, and that the last start failed otherwise', async () => {
    const rows: readonly (readonly [ServiceStatus | Error | undefined, CheckStatus, string])[] = [
      [RUNS, 'fail', '데몬이 시작하지 못했다고 기록했습니다.'],
      [STOPPED, 'warn', '데몬의 마지막 시작이 실패했습니다.'],
      [NOT_LOADED, 'warn', '데몬의 마지막 시작이 실패했습니다.'],
      [undefined, 'warn', '데몬의 마지막 시작이 실패했습니다.'],
      [new Error('launchctl is gone'), 'warn', '데몬의 마지막 시작이 실패했습니다.'],
    ];
    for (const [service, status, detail] of rows) {
      for (const alive of [true, false]) {
        const machine = fixture({
          daemon: health({ state: 'failed' }),
          deps: { isAlive: () => alive, service: service === undefined ? undefined : serviceOf(service) },
        });
        const result = await check(machine, 'health');
        assert.deepEqual([result.status, result.detail], [status, detail]);
        assert.match(result.hint ?? '', /~\/\.local\/state\/slack-agent-bridge\/logs/);
      }
    }
  });

  it('warns for a machine whose daemon stopped in order: it has removed its record', async () => {
    for (const service of [RUNS, STOPPED, NOT_LOADED]) {
      const machine = fixture({
        daemon: health({ state: 'stopping' }),
        deps: { service: serviceOf(service) },
      });
      removeHealth(healthFile(machine.stateDir));
      const result = await check(machine, 'health');
      assert.deepEqual([result.status, result.detail], ['warn', '데몬이 남긴 상태 기록이 없습니다.']);
      assert.equal(
        machine.asked.some((line) => line.startsWith('alive')),
        false,
        'no process is asked about',
      );
    }
  });

  it('warns when there is no health file, or none that holds a health record', async () => {
    assert.equal((await check(fixture(), 'health')).status, 'warn');
    for (const content of [
      '',
      '{',
      '[]',
      JSON.stringify({ ...health(), pid: 0 }),
      JSON.stringify({ state: 'connected' }),
    ]) {
      const machine = fixture({ daemon: health() });
      writeFileSync(healthFile(machine.stateDir), content);
      assert.equal((await check(machine, 'health')).status, 'warn', content);
    }
  });

  it('asks whether the process of the record exists, and names it and its version', async () => {
    const machine = fixture({ daemon: health({ pid: 31337, version: '0.2.0+fedcba9' }) });
    const result = await check(machine, 'health');
    assert.equal(result.status, 'ok');
    assert.ok(machine.asked.includes('alive 31337'));
    assert.match(result.detail ?? '', /pid 31337/);
    assert.match(result.detail ?? '', /0\.2\.0\+fedcba9/);
  });

  it('takes a process for alive only when it is plainly said to be', async () => {
    for (const answer of [undefined, null, 1, 'yes']) {
      const machine = fixture({ daemon: health(), deps: { isAlive: () => answer as never } });
      assert.equal((await check(machine, 'health')).status, 'fail', String(answer));
    }
  });
});

describe('the form a deploy runs', () => {
  /** What the two checks of the daemon that runs now say in that form. */
  const LEFT_OUT = '배포 전 점검에서는 건너뜁니다.';

  /** What a run asks about the daemon that runs now: the service, a process, the binary of the definition. */
  const aboutDaemon = (line: string): boolean => /^(?:service|alive|program)\b/.test(line);

  function assertLeftOut(report: DoctorReport): void {
    assertWellFormed(report);
    for (const id of ['service', 'health']) {
      const result = resultOf(report, id);
      assert.deepEqual(result, { id, title: result.title, status: 'skip', detail: LEFT_OUT });
    }
  }

  it('leaves out the two checks of the daemon that runs now, says so, and asks nothing about it', async () => {
    const machine = healthy({ deps: { fit: true } });
    const report = await runDoctor(machine.deps);
    assertLeftOut(report);
    assert.deepEqual(statuses(report), {
      ...Object.fromEntries(IDS.map((id) => [id, 'ok'])),
      service: 'skip',
      health: 'skip',
    });
    assert.equal(report.ok, true);
    assert.deepEqual(machine.asked.filter(aboutDaemon), []);
  });

  it('runs every other check as always', async () => {
    const plain = healthy();
    const fit = healthy({ deps: { fit: true } });
    const others = (report: DoctorReport): CheckResult[] =>
      report.checks.filter((result) => result.id !== 'service' && result.id !== 'health');
    assert.deepEqual(others(await runDoctor(fit.deps)), others(await runDoctor(plain.deps)));
    assert.ok(plain.asked.filter(aboutDaemon).length >= 3, 'the plain form asks about the daemon');
    assert.deepEqual(
      fit.asked,
      plain.asked.filter((line) => !aboutDaemon(line)),
    );
  });

  it('passes a machine whose daemon exits at every start, which the plain form fails', async () => {
    type Moment = readonly [name: string, ServiceStatus, alive: boolean, fails: string];
    const moments: readonly Moment[] = [
      ['between two starts', { loaded: true, running: false, lastExitCode: 1 }, false, 'service'],
      ['while a start fails', { loaded: true, running: true, pid: PID }, true, 'health'],
    ];
    for (const [name, status, alive, fails] of moments) {
      const crashing = (fit: boolean): Fixture =>
        healthy({
          daemon: health({ state: 'failed' }),
          deps: { isAlive: () => alive, service: serviceOf(status), ...(fit ? { fit } : {}) },
        });
      const plain = await runDoctor(crashing(false).deps);
      assert.equal(plain.ok, false, name);
      assert.deepEqual(
        Object.entries(statuses(plain)).flatMap(([id, found]) => (found === 'fail' ? [id] : [])),
        [fails],
        name,
      );
      const fit = await runDoctor(crashing(true).deps);
      assertLeftOut(fit);
      assert.equal(fit.ok, true, name);
    }
  });

  it('leaves them out whatever stands behind them: no service manager, or one that cannot be asked', async () => {
    const gone = (): never => {
      throw new Error('gone');
    };
    const rows: readonly Partial<DoctorDeps>[] = [
      { service: undefined },
      { service: { status: () => Promise.reject(new Error('gone')) } },
      { isAlive: gone },
      { isProgram: gone },
    ];
    for (const deps of rows) {
      const report = await runDoctor(healthy({ deps: { ...deps, fit: true } }).deps);
      assertLeftOut(report);
      assert.equal(report.ok, true);
    }
  });

  it('still fails for everything else that is wrong with the machine', async () => {
    type Wrong = readonly [id: string, FixtureOptions, arrange?: (machine: Fixture) => void];
    const rows: readonly Wrong[] = [
      ['node', { deps: { nodeVersion: '18.0.0' } }],
      ['config', { config: '{' }],
      ['secrets.slack', { slackEnv: null }],
      ['secrets.agent', { agentEnv: `${AGENT_ENV}SLACK_BOT_TOKEN=${BOT_TOKEN}\n` }],
      ['state', {}, (machine) => writeFileSync(join(machine.stateDir, 'state.json'), '{', { mode: 0o600 })],
      ['projects', {}, (machine) => rmSync(join(machine.home, 'scratch'), { recursive: true })],
      [
        'agent.claude',
        { deps: { agentVersion: () => ({ pinned: '1', reported: () => Promise.reject(new Error('no')) }) } },
      ],
      ['sandbox', { deps: { sandbox: async () => ({ ok: false, reason: 'no' }) } }],
      ['slack.bot', { deps: { slack: slackOf({ ok: false, problem: 'refused', code: 'invalid_auth' }) } }],
      ['slack.app', { deps: { slack: slackOf(botAnswer(), { ok: false, problem: 'refused' }) } }],
      ['live.claude', { deps: { live: () => Promise.reject(new Error('no')) } }],
    ];
    for (const [id, options, arrange] of rows) {
      const machine = healthy({ ...options, deps: { ...options.deps, fit: true } });
      arrange?.(machine);
      const report = await runDoctor(machine.deps);
      assertLeftOut(report);
      assert.equal(resultOf(report, id).status, 'fail', id);
      assert.equal(report.ok, false, id);
    }
  });

  it('is that form only for a plain true', async () => {
    const stopped = (fit: unknown): Fixture =>
      healthy({
        daemon: health({ state: 'failed' }),
        deps: {
          isAlive: () => false,
          service: serviceOf({ loaded: true, running: false }),
          ...(fit === undefined ? {} : { fit: fit as boolean }),
        },
      });
    const plain = await runDoctor(stopped(undefined).deps);
    assert.deepEqual([resultOf(plain, 'service').status, resultOf(plain, 'health').status], ['fail', 'warn']);
    for (const fit of [false, null, 'true', 1, {}, []]) {
      const report = await runDoctor(stopped(fit).deps);
      assert.deepEqual(report, plain, show(fit));
    }
  });
});

// ----------------------------------------------------------------------------- Linux

/** The ids of the checks on Linux, in the order of the table: one more than elsewhere, after the service. */
const LINUX_IDS: readonly string[] = IDS.flatMap((id) => (id === 'service' ? [id, 'service.boot'] : [id]));

/** The command that turns lingering on, as the command line hands it in for the account. */
const LINGER = 'sudo loginctl enable-linger 1000';

/** Lingering as a run is given it: what logind says of it, or the failure of asking. */
const lingerOf = (on: unknown): NonNullable<NonNullable<DoctorDeps['service']>['linger']> => ({
  on: async () => {
    if (on instanceof Error) throw on;
    return on as boolean | undefined;
  },
  command: LINGER,
});

/**
 * The service of a machine on Linux: what the user manager of systemd says of it, and lingering,
 * which is on unless the test says otherwise.
 */
const systemdOf = (
  status: ServiceStatus | Error,
  ...lingering: [] | [on: unknown]
): NonNullable<DoctorDeps['service']> => ({
  status: async () => {
    if (status instanceof Error) throw status;
    return status;
  },
  // What logind says is handed in as it is, also where it says nothing.
  linger: lingerOf(lingering.length === 0 ? true : lingering[0]),
});

/**
 * Write the unit of the service into a home directory, as `service install` writes it on Linux:
 * it runs the release link, and the release a deploy made before the install is in its place.
 */
function installUnit(home: string, node: string): void {
  const release = currentRelease(home);
  const file = unitPath(home, DEFAULT_SERVICE_LABEL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    systemdUnit({
      label: DEFAULT_SERVICE_LABEL,
      node,
      entry: join(release, 'src', 'cli.ts'),
      args: ['run'],
      workingDirectory: release,
      home,
      path: '/usr/bin:/bin',
      outputDir: join(home, '.local', 'state', 'slack-agent-bridge', 'logs'),
    }),
  );
}

/**
 * A machine on Linux: the platform, and the service of its user manager, which runs unless the
 * test says otherwise. With `unit`, the service is installed with that Node binary.
 */
function linux(options: FixtureOptions & { unit?: string } = {}): Fixture {
  const { unit, ...rest } = options;
  const machine = fixture({
    ...rest,
    deps: {
      platform: 'linux',
      service: systemdOf({ loaded: true, running: true, pid: PID }),
      ...rest.deps,
    },
  });
  if (unit !== undefined) installUnit(machine.home, unit);
  return machine;
}

/** A machine on Linux on which everything is in place, the service is installed and a daemon runs. */
const healthyLinux = (options: FixtureOptions = {}): Fixture =>
  linux({ daemon: health(), unit: NODE, ...options });

describe('on Linux', () => {
  const NOT_LOADED: ServiceStatus = { loaded: false };
  const FIRST_INSTALLATION =
    '먼저 deploy로 릴리스를 만들고, 그다음 service install로 서비스를 등록해 시작해 주세요.';

  it('reports one more check than elsewhere, after the service: whether the bridge starts at boot; and passes a machine where all is in place', async () => {
    const machine = healthyLinux();
    const report = await runDoctor(machine.deps);
    assertWellFormed(report, LINUX_IDS);
    assert.deepEqual(
      report.checks.map((result) => result.status),
      LINUX_IDS.map(() => 'ok'),
      JSON.stringify(report.checks.filter((result) => result.status !== 'ok')),
    );
    assert.equal(LINUX_IDS.length, IDS.length + 1);
    assert.deepEqual(resultOf(report, 'service.boot'), {
      id: 'service.boot',
      title: '부팅 시 시작',
      status: 'ok',
      detail: 'lingering이 켜져 있어 부팅할 때 시작합니다.',
    });
    assert.match(
      formatReport(report),
      /\n✔ 서비스: 실행 중 \(pid 4242\)\n✔ 부팅 시 시작: [^\n]+\n✔ 데몬 상태: /,
    );
  });

  it('has no such row in the report of any other platform, whatever the run is given', async () => {
    for (const platform of ['darwin', 'freebsd', 'win32', 'Linux', 'linux ', undefined, null, 7]) {
      const machine = healthy({
        deps: {
          platform: platform as never,
          service: systemdOf({ loaded: true, running: true, pid: PID }, false),
        },
      });
      const report = await runDoctor(machine.deps);
      assertWellFormed(report);
      assert.equal(formatReport(report).includes('부팅'), false, String(platform));
    }
  });

  it('never rejects, whatever it is given, and reports every check of Linux', async () => {
    const strange: readonly unknown[] = [
      { platform: 'linux' },
      { platform: 'linux', home: 7, base: null, manifest: null },
      { ...linux().deps, service: {} },
      { ...linux().deps, service: { status: 7, linger: 7 } },
      { ...linux().deps, service: { status: 'yes', linger: { on: 'yes', command: 7 } } },
      { ...healthyLinux().deps, service: { linger: null }, isProgram: null },
    ];
    for (const deps of strange) {
      const report = await runDoctor(deps as DoctorDeps);
      assertWellFormed(report, LINUX_IDS);
      assert.equal(report.ok, false);
    }
  });

  describe('the service check: reads the unit of the user manager, and its hints name what works there', () => {
    it('passes when the service is loaded and running, warns when it is not loaded, fails when it is loaded and not running', async () => {
      type Row = readonly [
        name: string,
        ServiceStatus,
        unit: boolean,
        CheckStatus,
        detail: string,
        hint?: string,
      ];
      const rows: readonly Row[] = [
        ['not installed', NOT_LOADED, false, 'warn', '서비스가 등록되어 있지 않습니다.', FIRST_INSTALLATION],
        [
          'installed and not loaded',
          NOT_LOADED,
          true,
          'warn',
          '서비스가 올라와 있지 않습니다.',
          'service start로 서비스를 시작해 주세요.',
        ],
        [
          'loaded and not running, with its last exit code',
          { loaded: true, running: false, lastExitCode: 7 },
          true,
          'fail',
          '서비스가 등록되어 있지만 실행 중이 아닙니다 (마지막 종료 코드 7).',
          '~/.local/state/slack-agent-bridge/logs 디렉터리의 로그를 확인한 뒤 service restart를 실행해 주세요.',
        ],
        [
          'loaded and not running, a daemon a signal ended',
          { loaded: true, running: false, lastExitCode: 137 },
          true,
          'fail',
          '서비스가 등록되어 있지만 실행 중이 아닙니다 (마지막 종료 코드 137).',
          '~/.local/state/slack-agent-bridge/logs 디렉터리의 로그를 확인한 뒤 service restart를 실행해 주세요.',
        ],
        ['running', { loaded: true, running: true, pid: PID }, true, 'ok', '실행 중 (pid 4242)'],
        ['running, without a process id', { loaded: true, running: true }, true, 'ok', '실행 중'],
      ];
      for (const [name, status, unit, expected, detail, hint] of rows) {
        const machine = linux({ ...(unit ? { unit: NODE } : {}), deps: { service: systemdOf(status) } });
        const result = await check(machine, 'service');
        assert.deepEqual(
          result,
          {
            id: 'service',
            title: '서비스',
            status: expected,
            detail,
            ...(hint === undefined ? {} : { hint }),
          },
          name,
        );
      }
    });

    it('asks whether the Node binary of the unit is there as a program, whatever the user manager says, and fails when it is not', async () => {
      const node = '/opt/tools/node 26 & more/bin/node';
      const answers: readonly ServiceStatus[] = [
        { loaded: true, running: true, pid: PID },
        { loaded: true, running: false, lastExitCode: 78 },
        NOT_LOADED,
      ];
      for (const status of answers) {
        const there = linux({ unit: node, deps: { service: systemdOf(status) } });
        await check(there, 'service');
        assert.deepEqual(
          there.asked.filter((line) => line.startsWith('program ')),
          [`program ${node}`],
          show(status),
        );

        const gone = linux({ unit: node, deps: { service: systemdOf(status), isProgram: () => false } });
        assert.deepEqual(
          await check(gone, 'service'),
          {
            id: 'service',
            title: '서비스',
            status: 'fail',
            detail: '서비스 정의에 적힌 Node 실행 파일이 없습니다.',
            hint: 'service install을 다시 실행해 주세요.',
          },
          show(status),
        );
      }
    });

    it('fails when the release the unit runs is not there, and when a working copy it runs has gone', async () => {
      const released = linux({ unit: NODE, deps: { service: systemdOf(NOT_LOADED) } });
      rmSync(join(installDirOf(released.home), 'current'));
      const without = await check(released, 'service');
      assert.deepEqual(
        [without.status, without.detail, without.hint],
        ['fail', '서비스가 실행할 현재 릴리스가 없습니다.', 'deploy로 릴리스를 만들어 주세요.'],
      );

      const copied = linux({ unit: NODE });
      const unit = unitPath(copied.home, DEFAULT_SERVICE_LABEL);
      // As `service install --dev` writes it: the service runs a working copy, which has moved away.
      writeFileSync(
        unit,
        readFileSync(unit, 'utf8').replaceAll(
          join(installDirOf(copied.home), 'current'),
          join(copied.home, 'work', 'bridge'),
        ),
      );
      const moved = await check(copied, 'service');
      assert.deepEqual(
        [moved.status, moved.detail, moved.hint],
        ['fail', '서비스 정의에 적힌 프로그램 파일이 없습니다.', 'service install을 다시 실행해 주세요.'],
      );
    });

    it('reads the definition of the service manager of its platform alone: no property list on Linux, no unit elsewhere', async () => {
      // A property list in a home directory of Linux, with a binary that is gone: no service of this machine.
      const onLinux = fixture({
        installed: NODE,
        deps: { platform: 'linux', service: systemdOf(NOT_LOADED), isProgram: () => false },
      });
      const linuxResult = await check(onLinux, 'service');
      assert.deepEqual([linuxResult.status, linuxResult.hint], ['warn', FIRST_INSTALLATION]);

      const onMac = fixture({ deps: { service: serviceOf(NOT_LOADED), isProgram: () => false } });
      installUnit(onMac.home, NODE);
      const macResult = await check(onMac, 'service');
      assert.deepEqual([macResult.status, macResult.hint], ['warn', FIRST_INSTALLATION]);

      // Each is found on the platform it belongs to.
      onLinux.deps.platform = 'darwin';
      assert.equal((await check(onLinux, 'service')).status, 'fail');
      onMac.deps.platform = 'linux';
      assert.equal((await check(onMac, 'service')).status, 'fail');
    });
  });

  describe('a user manager that cannot be reached', () => {
    /** What the systemd adapter throws for it: the field says it, the message is for a log. */
    const unreached = (): Error =>
      new SystemdError(`the message of the adapter ${BOT_TOKEN}`, 'show', 1, { unreachable: true });
    const DETAIL = '이 계정의 systemd 사용자 관리자에 연결하지 못해 서비스 상태를 알 수 없습니다.';

    it('warns: nothing is known of the service, and the hint says how the manager comes up, with the command for lingering', async () => {
      for (const unit of [NODE, undefined]) {
        const machine = linux({
          ...(unit === undefined ? {} : { unit }),
          deps: { service: systemdOf(unreached()) },
        });
        const report = await runDoctor(machine.deps);
        assertWellFormed(report, LINUX_IDS);
        assert.deepEqual(resultOf(report, 'service'), {
          id: 'service',
          title: '서비스',
          status: 'warn',
          detail: DETAIL,
          hint: `이 계정으로 직접 로그인하거나(su나 sudo로 들어온 셸은 세션이 아닙니다) lingering을 켠 뒤 다시 실행해 주세요: ${LINGER}`,
        });
        assert.equal(everythingSaid(report).includes(BOT_TOKEN), false);
      }
    });

    it('names no command where the run was handed none', async () => {
      const machine = linux({ deps: { service: { status: () => Promise.reject(unreached()) } } });
      const result = await check(machine, 'service');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        [
          'warn',
          DETAIL,
          '이 계정으로 직접 로그인한 뒤(su나 sudo로 들어온 셸은 세션이 아닙니다) 다시 실행해 주세요.',
        ],
      );
    });

    it('still fails for a definition nothing can be started from: the unit is looked at all the same', async () => {
      const noBinary = linux({
        unit: NODE,
        deps: { service: systemdOf(unreached()), isProgram: () => false },
      });
      const binary = await check(noBinary, 'service');
      assert.deepEqual(
        [binary.status, binary.detail],
        ['fail', '서비스 정의에 적힌 Node 실행 파일이 없습니다.'],
      );

      const noRelease = linux({ unit: NODE, deps: { service: systemdOf(unreached()) } });
      rmSync(join(installDirOf(noRelease.home), 'current'));
      const release = await check(noRelease, 'service');
      assert.deepEqual([release.status, release.detail], ['fail', '서비스가 실행할 현재 릴리스가 없습니다.']);
    });

    it('is told from every other failure by the field of the error of the systemd adapter', async () => {
      const others: readonly (readonly [unknown, string])[] = [
        [new SystemdError('Failed to connect to bus: No medium found', 'show', 1), 'SystemdError'],
        [new SystemdError('a message', 'show', 1, { unreachable: 'yes' as never }), 'SystemdError'],
        // Only a plain yes in the field says so.
        [Object.assign(new SystemdError('a message', 'show', 1), { unreachable: 'yes' }), 'SystemdError'],
        [Object.assign(new SystemdError('a message', 'show', 1), { unreachable: 1 }), 'SystemdError'],
        [Object.assign(new Error('a message'), { unreachable: true }), 'Error'],
        [
          Object.assign(new RangeError('a message'), { name: 'SystemdError', unreachable: true }),
          'SystemdError',
        ],
      ];
      for (const [error, name] of others) {
        const machine = linux({ unit: NODE, deps: { service: { status: () => Promise.reject(error) } } });
        const result = await check(machine, 'service');
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          ['fail', `검사를 실행하지 못했습니다 (${name}).`, undefined],
        );
      }
    });

    it('tells the health check nothing about the service: what an earlier daemon left only warns', async () => {
      const machine = linux({
        unit: NODE,
        daemon: health({ state: 'failed' }),
        deps: { service: systemdOf(unreached()), isAlive: () => false },
      });
      const report = await runDoctor(machine.deps);
      assert.equal(resultOf(report, 'service').status, 'warn');
      assert.equal(resultOf(report, 'health').status, 'warn');
      assert.equal(report.ok, true);
    });
  });

  describe('a Linux without systemd', () => {
    /**
     * What the systemd adapter throws where `systemctl` could not be started: the exit code is the
     * one a runner gives a program that is not there.
     */
    const notThere = (): Error =>
      new SystemdError(`the message of the adapter ${BOT_TOKEN}`, 'show', 127, { unreachable: false });
    const NO_MANAGER = '이 운영체제의 서비스 관리자는 아직 다루지 않습니다.';

    it('skips the service check, in the words of a platform without a service manager: a bridge that is run by hand passes', async () => {
      const machine = linux({ daemon: health(), deps: { service: systemdOf(notThere(), undefined) } });
      const report = await runDoctor(machine.deps);
      assertWellFormed(report, LINUX_IDS);
      assert.deepEqual(resultOf(report, 'service'), {
        id: 'service',
        title: '서비스',
        status: 'skip',
        detail: NO_MANAGER,
      });
      // The same words as where the run is given no service at all.
      const without = await check(linux({ deps: { service: undefined } }), 'service');
      assert.deepEqual([without.status, without.detail], ['skip', NO_MANAGER]);
      assert.equal(resultOf(report, 'service.boot').status, 'skip', 'no unit can be installed there');
      assert.equal(resultOf(report, 'health').status, 'ok');
      assert.equal(report.ok, true);
      assert.deepEqual(
        report.checks.filter((result) => result.status === 'fail' || result.status === 'warn'),
        [],
      );
      assert.equal(everythingSaid(report).includes(BOT_TOKEN), false);
    });

    it('tells the health check nothing about the service, and names the command that runs the bridge by hand', async () => {
      const never = await check(linux({ deps: { service: systemdOf(notThere(), undefined) } }), 'health');
      assert.equal(never.status, 'warn');
      assert.match(never.hint ?? '', /node src\/cli\.ts run/);
      const left = linux({
        daemon: health({ state: 'failed' }),
        deps: { service: systemdOf(notThere(), undefined), isAlive: () => false },
      });
      assert.equal((await check(left, 'health')).status, 'warn');
    });

    it('is told from every other failure by the fields of the error of the systemd adapter: only a systemctl that could not be started', async () => {
      const others: readonly (readonly [unknown, string])[] = [
        [new SystemdError('a message', 'show', 1), 'SystemdError'],
        [new SystemdError('a message', 'show', 126), 'SystemdError'],
        [new SystemdError('a message', 'show'), 'SystemdError'],
        [new SystemdError('a message', 'show', 0), 'SystemdError'],
        [new SystemdError('a message', 'restart', 127), 'SystemdError'],
        [new SystemdError('a message', 'unit'), 'SystemdError'],
        [Object.assign(new SystemdError('a message', 'show', 1), { code: '127' }), 'SystemdError'],
        [
          Object.assign(new Error('a message'), { name: 'SystemdError', verb: 'show', code: 127 }),
          'SystemdError',
        ],
        [Object.assign(new RangeError('a message'), { verb: 'show', code: 127 }), 'RangeError'],
      ];
      for (const [error, name] of others) {
        const machine = linux({ deps: { service: { status: () => Promise.reject(error) } } });
        const result = await check(machine, 'service');
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          ['fail', `검사를 실행하지 못했습니다 (${name}).`, undefined],
          show(error),
        );
      }
    });
  });

  describe('the service.boot check', () => {
    const OFF =
      'lingering이 꺼져 있어 브리지가 부팅할 때가 아니라 이 계정이 로그인할 때 시작하고 로그아웃하면 멈춥니다.';
    const UNKNOWN =
      'lingering이 켜져 있는지 확인하지 못했습니다. 꺼져 있다면 브리지는 부팅할 때 시작하지 않습니다.';
    const HINT = `부팅할 때 시작하게 하려면 다음 명령을 한 번 실행해 주세요: ${LINGER}`;

    it('passes when lingering is on, warns when it is off and when logind did not say, and names the command that turns it on', async () => {
      const rows: readonly (readonly [unknown, CheckStatus, string, string | undefined])[] = [
        [true, 'ok', 'lingering이 켜져 있어 부팅할 때 시작합니다.', undefined],
        [false, 'warn', OFF, HINT],
        [undefined, 'warn', UNKNOWN, HINT],
        // Only a plain yes says that it is on, and only a plain no that it is off.
        ['yes', 'warn', UNKNOWN, HINT],
        [1, 'warn', UNKNOWN, HINT],
        [null, 'warn', UNKNOWN, HINT],
        [0, 'warn', UNKNOWN, HINT],
        ['', 'warn', UNKNOWN, HINT],
      ];
      for (const [on, status, detail, hint] of rows) {
        const machine = linux({ unit: NODE, deps: { service: systemdOf(NOT_LOADED, on) } });
        const report = await runDoctor(machine.deps);
        assertWellFormed(report, LINUX_IDS);
        assert.deepEqual(
          resultOf(report, 'service.boot'),
          {
            id: 'service.boot',
            title: '부팅 시 시작',
            status,
            detail,
            ...(hint === undefined ? {} : { hint }),
          },
          show(on),
        );
      }
    });

    it('never fails a run: lingering that is off is a warning', async () => {
      const report = await runDoctor(healthyLinux({ deps: { service: systemdOf(NOT_LOADED, false) } }).deps);
      assert.equal(resultOf(report, 'service.boot').status, 'warn');
      assert.equal(report.ok, true);
    });

    it('is judged whatever the user manager says of the service, also where it cannot be reached', async () => {
      const answers: readonly (ServiceStatus | Error)[] = [
        { loaded: true, running: true, pid: PID },
        { loaded: true, running: false, lastExitCode: 1 },
        NOT_LOADED,
        new SystemdError('a message', 'show', 1, { unreachable: true }),
        new Error('the user manager broke'),
      ];
      for (const status of answers) {
        const off = linux({ unit: NODE, deps: { service: systemdOf(status, false) } });
        assert.equal((await check(off, 'service.boot')).detail, OFF, show(status));
        const on = linux({ unit: NODE, deps: { service: systemdOf(status, true) } });
        assert.equal((await check(on, 'service.boot')).status, 'ok', show(status));
      }
    });

    it('is skipped where no service is installed, and logind is not asked: there is nothing to start at boot', async () => {
      let asked = 0;
      const machine = linux({
        deps: {
          service: {
            status: async () => NOT_LOADED,
            linger: {
              on: async () => {
                asked += 1;
                return false;
              },
              command: LINGER,
            },
          },
        },
      });
      assert.deepEqual(await check(machine, 'service.boot'), {
        id: 'service.boot',
        title: '부팅 시 시작',
        status: 'skip',
        detail: '서비스가 설치되어 있지 않아 건너뜁니다.',
      });
      assert.equal(asked, 0);

      // A unit that is none an install writes counts as no service.
      const file = unitPath(machine.home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '[Service]\nExecStart=/usr/bin/node /srv/bridge/src/cli.ts run\n');
      assert.equal((await check(machine, 'service.boot')).status, 'skip');
      assert.equal(asked, 0);
    });

    it('is skipped where the run was given no service', async () => {
      const result = await check(linux({ unit: NODE, deps: { service: undefined } }), 'service.boot');
      assert.equal(result.status, 'skip');
      assert.ok(result.detail);
    });

    it('fails when logind cannot be asked, or the run was handed nothing to ask it with', async () => {
      const broken = linux({
        unit: NODE,
        deps: { service: systemdOf(NOT_LOADED, new RangeError(BOT_TOKEN)) },
      });
      const report = await runDoctor(broken.deps);
      assertWellFormed(report, LINUX_IDS);
      assert.deepEqual(resultOf(report, 'service.boot'), {
        id: 'service.boot',
        title: '부팅 시 시작',
        status: 'fail',
        detail: '검사를 실행하지 못했습니다 (RangeError).',
      });
      assert.equal(everythingSaid(report).includes(BOT_TOKEN), false);

      for (const linger of [undefined, null, {}, { on: 'yes', command: LINGER }]) {
        const machine = linux({
          unit: NODE,
          deps: { service: { status: async () => NOT_LOADED, linger: linger as never } },
        });
        const result = await check(machine, 'service.boot');
        assert.equal(result.status, 'fail', show(linger));
        assert.match(result.detail ?? '', /^검사를 실행하지 못했습니다 \(TypeError\)\.$/, show(linger));
      }
    });

    it('names the command it was handed on one line and without a secret of the machine, and none where it was handed none', async () => {
      const withSecret = linux({
        unit: NODE,
        deps: {
          service: {
            status: async () => NOT_LOADED,
            linger: { on: async () => false, command: `sudo loginctl enable-linger 1000\n${BOT_TOKEN}` },
          },
        },
      });
      const report = await runDoctor(withSecret.deps);
      assertWellFormed(report, LINUX_IDS);
      assert.equal(everythingSaid(report).includes(BOT_TOKEN), false);
      assert.match(
        resultOf(report, 'service.boot').hint ?? '',
        /: sudo loginctl enable-linger 1000 \[가림\]$/,
      );

      // A text the run was handed is quoted as far as a command goes, and no further.
      const endless = linux({
        unit: NODE,
        deps: {
          service: {
            status: async () => NOT_LOADED,
            linger: { on: async () => false, command: `sudo loginctl enable-linger ${'1'.repeat(500)}` },
          },
        },
      });
      const quotedCommand = ((await check(endless, 'service.boot')).hint ?? '').split(': ')[1] ?? '';
      assert.equal(quotedCommand.length, 120);
      assert.match(quotedCommand, /^sudo loginctl enable-linger 1+…$/);

      for (const command of ['', undefined, 7, null]) {
        const machine = linux({
          unit: NODE,
          deps: {
            service: {
              status: async () => NOT_LOADED,
              linger: { on: async () => false, command: command as never },
            },
          },
        });
        const result = await check(machine, 'service.boot');
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          ['warn', OFF, '부팅할 때 시작하게 하려면 이 계정의 lingering을 켜 주세요.'],
          show(command),
        );
      }
    });
  });

  describe('the health check names what brings a daemon up there', () => {
    const BY_HAND =
      'deploy로 릴리스를 만든 다음 service install로 서비스를 등록해 시작해 주세요. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.';

    it('where no service is installed: deploy, then service install, and the command that runs the bridge by hand', async () => {
      const services: readonly DoctorDeps['service'][] = [
        systemdOf(NOT_LOADED),
        systemdOf(new SystemdError('a message', 'show', 1, { unreachable: true })),
        undefined,
      ];
      for (const service of services) {
        const never = await check(linux({ deps: { service } }), 'health');
        assert.deepEqual(
          [never.status, never.detail, never.hint],
          ['warn', '데몬이 남긴 상태 기록이 없습니다.', BY_HAND],
        );

        // What a daemon that was run by hand left behind when it was killed.
        const gone = linux({ daemon: health(), deps: { service, isAlive: () => false } });
        const result = await check(gone, 'health');
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          ['warn', '상태를 기록한 데몬(pid 4242)이 실행 중이 아닙니다.', BY_HAND],
        );
      }
      assert.match(BY_HAND, /deploy.+service install.+node src\/cli\.ts run/);
    });

    it('where a service is installed: the words it has everywhere', async () => {
      const never = await check(linux({ unit: NODE, deps: { service: systemdOf(NOT_LOADED) } }), 'health');
      assert.deepEqual([never.status, never.hint], ['warn', '서비스를 등록하고 시작했는지 확인해 주세요.']);
      const gone = linux({
        unit: NODE,
        daemon: health(),
        deps: { service: systemdOf(NOT_LOADED), isAlive: () => false },
      });
      assert.equal((await check(gone, 'health')).hint, '데몬을 돌리려면 서비스를 등록하거나 시작해 주세요.');
    });

    it('names the logs for a start that failed, and nothing for a daemon that is connected, as everywhere', async () => {
      const failed = await check(
        linux({ daemon: health({ state: 'failed' }), deps: { service: systemdOf(NOT_LOADED) } }),
        'health',
      );
      assert.deepEqual(
        [failed.status, failed.hint],
        ['warn', '~/.local/state/slack-agent-bridge/logs 디렉터리의 로그를 확인해 주세요.'],
      );
      // A bridge that is run by hand, without a service, is a daemon that is up.
      const byHand = await check(
        linux({ daemon: health(), deps: { service: systemdOf(NOT_LOADED) } }),
        'health',
      );
      assert.deepEqual([byHand.status, byHand.hint], ['ok', undefined]);
    });

    it('leaves the words of any other platform as they are, with or without a service', async () => {
      for (const platform of ['darwin', 'freebsd'] as const) {
        const never = await check(fixture({ deps: { platform, service: serviceOf(NOT_LOADED) } }), 'health');
        assert.equal(never.hint, '서비스를 등록하고 시작했는지 확인해 주세요.', platform);
        const gone = fixture({
          daemon: health(),
          deps: { platform, service: serviceOf(NOT_LOADED), isAlive: () => false },
        });
        assert.equal(
          (await check(gone, 'health')).hint,
          '데몬을 돌리려면 서비스를 등록하거나 시작해 주세요.',
        );
      }
    });
  });

  it('in the form a deploy runs, leaves out the three checks of the daemon and of how it is kept up, and asks nothing about them', async () => {
    const asked: string[] = [];
    const machine = healthyLinux({
      deps: {
        fit: true,
        service: {
          status: async () => {
            asked.push('status');
            return NOT_LOADED;
          },
          linger: {
            on: async () => {
              asked.push('lingering');
              return false;
            },
            command: LINGER,
          },
        },
      },
    });
    const report = await runDoctor(machine.deps);
    assertWellFormed(report, LINUX_IDS);
    for (const id of ['service', 'service.boot', 'health']) {
      const result = resultOf(report, id);
      assert.deepEqual(result, {
        id,
        title: result.title,
        status: 'skip',
        detail: '배포 전 점검에서는 건너뜁니다.',
      });
    }
    assert.equal(report.ok, true);
    assert.deepEqual(asked, []);
    assert.deepEqual(
      machine.asked.filter((line) => /^(?:service|alive|program)\b/.test(line)),
      [],
    );
  });

  it('writes, creates and removes nothing, whatever it finds', async () => {
    const entries = (root: string): string[] => {
      const found: string[] = [];
      const walk = (directory: string): void => {
        for (const name of readdirSync(directory).sort()) {
          const path = join(directory, name);
          const stat = lstatSync(path);
          found.push(`${path.slice(root.length)} ${stat.mode.toString(8)} ${stat.mtimeMs} ${stat.size}`);
          if (stat.isDirectory()) walk(path);
        }
      };
      walk(root);
      return found;
    };
    const machines: readonly Fixture[] = [
      healthyLinux(),
      linux(),
      linux({ unit: NODE, deps: { service: systemdOf(NOT_LOADED, false) } }),
      linux({
        unit: NODE,
        deps: {
          service: systemdOf(new SystemdError('a message', 'show', 1, { unreachable: true }), undefined),
        },
      }),
      healthyLinux({ deps: { fit: true } }),
    ];
    for (const machine of machines) {
      const before = entries(machine.home);
      formatReport(await runDoctor(machine.deps));
      assert.deepEqual(entries(machine.home), before);
    }
  });
});

// ----------------------------------------------------------------------------- slack

/** Slack as a run is given it, with fixed answers. Without an answer for it, the app-level token is confirmed. */
const slackOf = (bot: unknown, ...app: [] | [unknown]): DoctorDeps['slack'] => ({
  askBotToken: async () => bot as never,
  askAppToken: async () => (app.length === 0 ? { ok: true } : app[0]) as never,
});

describe('the slack.bot check', () => {
  it('is skipped in a run that must not use the network', async () => {
    const result = await check(fixture({ deps: { slack: undefined } }), 'slack.bot');
    assert.equal(result.status, 'skip');
  });

  it('asks Slack with the bot token of slack.env', async () => {
    const machine = fixture();
    assert.equal((await check(machine, 'slack.bot')).status, 'ok');
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('bot ')),
      [`bot ${BOT_TOKEN}`],
    );
  });

  it('fails when Slack cannot be reached or refuses the token, with its code when it is a plain word', async () => {
    const rows: readonly (readonly [unknown, RegExp, RegExp])[] = [
      [{ ok: false, problem: 'unreachable' }, /답을 받지 못했습니다/, /네트워크/],
      [
        { ok: false, problem: 'refused', code: 'invalid_auth' },
        /거부했습니다 \(invalid_auth\)/,
        /SLACK_BOT_TOKEN/,
      ],
      [{ ok: false, problem: 'refused', code: 'account_inactive' }, /\(account_inactive\)/, /slack\.env/],
      [{ ok: false, problem: 'refused' }, /거부했습니다\.$/, /SLACK_BOT_TOKEN/],
      [
        { ok: false, problem: 'refused', code: `Not A Word ${BOT_TOKEN}` },
        /거부했습니다\.$/,
        /SLACK_BOT_TOKEN/,
      ],
      [{ ok: false, problem: 'refused', code: 42 }, /거부했습니다\.$/, /SLACK_BOT_TOKEN/],
      // Too many requests say nothing about the token: the owner is not sent to look at it.
      [
        { ok: false, problem: 'refused', code: 'ratelimited' },
        /요청이 너무 많다며 .*\(ratelimited\)\.$/,
        /^잠시 뒤 다시 실행해 주세요\.$/,
      ],
    ];
    for (const [answer, says, hint] of rows) {
      const result = await check(fixture({ deps: { slack: slackOf(answer) } }), 'slack.bot');
      assert.equal(result.status, 'fail', show(answer));
      assert.match(result.detail ?? '', says);
      assert.match(result.hint ?? '', hint);
    }
  });

  it('fails for an answer that is no answer', async () => {
    for (const answer of [
      undefined,
      null,
      {},
      { ok: false },
      { ok: false, problem: 'tired' },
      { ok: 'true' },
      // Everything a confirmed token names, without the plain yes.
      { ...botAnswer(), ok: 'true' },
      { ...botAnswer(), ok: 1 },
    ]) {
      const result = await check(fixture({ deps: { slack: slackOf(answer) } }), 'slack.bot');
      assert.equal(result.status, 'fail', show(answer));
    }
  });

  it('fails when the token belongs to another workspace than the configured one, and names neither', async () => {
    const machine = fixture({ deps: { slack: slackOf(botAnswer({ teamId: OTHER_TEAM })) } });
    const result = await check(machine, 'slack.bot');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /워크스페이스/);
    assert.match(result.hint ?? '', /slack\.teamId/);
    for (const id of [TEAM, OTHER_TEAM]) assert.equal(JSON.stringify(result).includes(id), false);
  });

  it('compares the scopes of the token with the scopes of the manifest', async () => {
    const [chat, files, history, reactions] = SCOPES as [string, string, string, string];
    type Row = readonly [
      required: unknown,
      carried: readonly string[],
      CheckStatus,
      missing: readonly string[],
    ];
    const rows: readonly Row[] = [
      [SCOPES, [...SCOPES], 'ok', []],
      [SCOPES, [reactions, history, files, chat], 'ok', []],
      [SCOPES, [...SCOPES, 'users:read', 'channels:history'], 'ok', []],
      [SCOPES, [chat, history, reactions], 'fail', [files]],
      [SCOPES, [chat], 'fail', [files, history, reactions]],
      [SCOPES, [], 'fail', [...SCOPES]],
      [SCOPES, ['Chat:Write', files, history, reactions], 'fail', [chat]],
      [SCOPES, ['chat:write:bot', files, history, reactions], 'fail', [chat]],
      [[chat, chat, files], [chat], 'fail', [files]],
      [[chat], [chat], 'ok', []],
      // A manifest that asks for nothing is satisfied by any token.
      [[], [], 'ok', []],
      ['chat:write', [], 'ok', []],
    ];
    for (const [required, carried, status, missing] of rows) {
      const machine = fixture({
        deps: {
          manifest: { oauth_config: { scopes: { bot: required } } },
          slack: slackOf(botAnswer({ scopes: [...carried] })),
        },
      });
      const result = await check(machine, 'slack.bot');
      assert.equal(result.status, status, `${JSON.stringify(required)} / ${carried.join()}`);
      const named = /권한 \d+개가 없습니다 \(([^)]*)\)\.$/.exec(result.detail ?? '')?.[1]?.split(', ') ?? [];
      assert.deepEqual(named, missing);
      if (status === 'fail') assert.match(result.hint ?? '', /manifest\/slack-app\.json/);
    }
  });

  it('takes a token whose scopes are no list for one that carries none', async () => {
    // A text is no list of scopes, although it can be asked whether it includes one.
    for (const scopes of [undefined, null, SCOPES.join(','), { 0: 'chat:write' }]) {
      const answer = { ...botAnswer(), scopes };
      const result = await check(fixture({ deps: { slack: slackOf(answer) } }), 'slack.bot');
      assert.equal(result.status, 'fail', show(scopes));
      assert.match(result.detail ?? '', /권한 4개가 없습니다/, show(scopes));
    }
  });

  it('judges the clock by its thresholds: far ahead fails, off either way warns', async () => {
    const rows: readonly (readonly [skew: number | undefined, CheckStatus, says: RegExp | undefined])[] = [
      [0, 'ok', undefined],
      [CLOCK_WARN_MS - 1, 'ok', undefined],
      [-(CLOCK_WARN_MS - 1), 'ok', undefined],
      // The number of seconds stands right behind "보다": how far, never with a sign.
      [CLOCK_WARN_MS, 'warn', /Slack보다 5초 빠릅니다/],
      [-CLOCK_WARN_MS, 'warn', /Slack보다 5초 느립니다/],
      [CLOCK_FAIL_MS - 1, 'warn', /Slack보다 20초 빠릅니다/],
      [CLOCK_FAIL_MS, 'fail', /Slack보다 20초 빨라/],
      [CLOCK_FAIL_MS + 1, 'fail', /Slack보다 20초 빨라/],
      [3_600_000, 'fail', /Slack보다 3600초 빨라/],
      [-CLOCK_FAIL_MS, 'warn', /Slack보다 20초 느립니다/],
      [-3_600_000, 'warn', /Slack보다 3600초 느립니다/],
      // A skew the answer of Slack does not tell is not judged, and the result says so.
      [undefined, 'ok', /시계는 비교하지 않았습니다/],
      [Number.NaN, 'ok', /시계는 비교하지 않았습니다/],
      [Number.POSITIVE_INFINITY, 'ok', /시계는 비교하지 않았습니다/],
    ];
    for (const [clockSkewMs, status, says] of rows) {
      const answer = botAnswer();
      if (answer.ok) {
        if (clockSkewMs === undefined) delete answer.clockSkewMs;
        else answer.clockSkewMs = clockSkewMs;
      }
      const result = await check(fixture({ deps: { slack: slackOf(answer) } }), 'slack.bot');
      assert.equal(result.status, status, String(clockSkewMs));
      if (says !== undefined) assert.match(result.detail ?? '', says);
      if (status !== 'ok') assert.ok(result.hint);
    }
  });

  it('says everything it found, with the status and the hint of the worst of it', async () => {
    const answer = botAnswer({ teamId: OTHER_TEAM, scopes: ['chat:write'], clockSkewMs: -9000 });
    const result = await check(fixture({ deps: { slack: slackOf(answer) } }), 'slack.bot');
    assert.equal(result.status, 'fail');
    assert.match(result.detail ?? '', /워크스페이스/);
    assert.match(result.detail ?? '', /files:write, im:history, reactions:write/);
    assert.match(result.detail ?? '', /Slack보다 9초 느립니다/);
    assert.match(result.hint ?? '', /slack\.teamId/);
    assert.match(result.hint ?? '', /manifest\/slack-app\.json/);
    assert.doesNotMatch(result.hint ?? '', /시계/);
  });

  it('checks everything but the workspace when the configuration cannot be read, and says so', async () => {
    const fine = await check(
      fixture({ config: null, deps: { slack: slackOf(botAnswer({ teamId: OTHER_TEAM })) } }),
      'slack.bot',
    );
    assert.equal(fine.status, 'ok');
    assert.match(fine.detail ?? '', /워크스페이스는 설정을 읽지 못해 비교하지 않았습니다/);

    const lacking = await check(
      fixture({ config: null, deps: { slack: slackOf(botAnswer({ scopes: [] })) } }),
      'slack.bot',
    );
    assert.equal(lacking.status, 'fail');
    assert.match(lacking.detail ?? '', /권한 4개가 없습니다/);
    assert.match(lacking.detail ?? '', /비교하지 않았습니다/);
  });
});

describe('the slack.app check', () => {
  it('is skipped in a run that must not use the network', async () => {
    assert.equal((await check(fixture({ deps: { slack: undefined } }), 'slack.app')).status, 'skip');
  });

  it('asks Slack with the app-level token of slack.env', async () => {
    const machine = fixture();
    assert.equal((await check(machine, 'slack.app')).status, 'ok');
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('app ')),
      [`app ${APP_TOKEN}`],
    );
  });

  it('fails when Slack cannot be reached or refuses the token', async () => {
    const rows: readonly (readonly [unknown, RegExp, RegExp])[] = [
      [{ ok: false, problem: 'unreachable' }, /답을 받지 못했습니다/, /네트워크/],
      [
        { ok: false, problem: 'refused', code: 'not_allowed_token_type' },
        /\(not_allowed_token_type\)/,
        /SLACK_APP_TOKEN/,
      ],
      [{ ok: false, problem: 'refused' }, /거부했습니다\.$/, /connections:write/],
      [
        { ok: false, problem: 'refused', code: 'ratelimited' },
        /요청이 너무 많다며 .*\(ratelimited\)\.$/,
        /^잠시 뒤 다시 실행해 주세요\.$/,
      ],
      [undefined, /TypeError/, /^$/],
      [{ ok: false, problem: 'tired' }, /TypeError/, /^$/],
      // Only a plain yes confirms the token.
      [{ ok: 'true' }, /TypeError/, /^$/],
      [{ ok: 1 }, /TypeError/, /^$/],
    ];
    for (const [answer, says, hint] of rows) {
      const result = await check(fixture({ deps: { slack: slackOf(botAnswer(), answer) } }), 'slack.app');
      assert.equal(result.status, 'fail', show(answer));
      assert.match(result.detail ?? '', says);
      assert.match(result.hint ?? '', hint);
    }
  });
});

// ----------------------------------------------------------------------------- live turn

describe('the live.claude check', () => {
  it('is skipped unless a person asked for the real turn', async () => {
    const result = await check(fixture({ deps: { live: undefined } }), 'live.claude');
    assert.equal(result.status, 'skip');
    assert.match(result.detail ?? '', /--live/);
  });

  it('passes when the configured model answered, and says what it answered', async () => {
    const machine = fixture();
    const result = await check(machine, 'live.claude');
    assert.equal(result.status, 'ok');
    assert.ok(result.detail?.includes(MODEL));
    assert.ok(result.detail?.endsWith(': OK'));
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('live ')),
      [`live claude ${MODEL}`],
    );
  });

  it('fails when another model answered, nothing was answered or the answer is no answer', async () => {
    const rows: readonly (readonly [unknown, RegExp])[] = [
      [{ model: 'another-model', answer: 'OK' }, /다른 모델/],
      [{ model: `${MODEL} `, answer: 'OK' }, /다른 모델/],
      [{ model: MODEL, answer: '' }, /아무 답도/],
      [{ model: MODEL, answer: ' \n\t ' }, /아무 답도/],
      [{ model: MODEL }, /TypeError/],
      [{ answer: 'OK' }, /TypeError/],
      [undefined, /TypeError/],
      ['OK', /TypeError/],
    ];
    for (const [turn, says] of rows) {
      const result = await check(fixture({ deps: { live: async () => turn as never } }), 'live.claude');
      assert.equal(result.status, 'fail', show(turn));
      assert.match(result.detail ?? '', says);
    }
  });

  it('fails with the message of the rejection, which is written for the owner', async () => {
    const said = '모델 서비스가 자격증명이나 모델을 받아들이지 않아 턴이 실패했습니다.';
    const result = await check(
      fixture({ deps: { live: () => Promise.reject(new Error(said)) } }),
      'live.claude',
    );
    assert.equal(result.status, 'fail');
    assert.equal(result.detail, said);
    assert.match(result.hint ?? '', /agent\.env/);
  });

  it('fails with the name of what was thrown when it carries no message', async () => {
    const rows: readonly (readonly [unknown, RegExp])[] = [
      [new RangeError(''), /RangeError/],
      ['a text that was thrown', /string/],
      [undefined, /undefined/],
      [{ message: 'not an error' }, /object/],
    ];
    for (const [thrown, says] of rows) {
      const result = await check(fixture({ deps: { live: () => Promise.reject(thrown) } }), 'live.claude');
      assert.equal(result.status, 'fail');
      assert.match(result.detail ?? '', says);
      assert.equal(result.detail?.includes('a text that was thrown'), false);
    }
  });

  it('puts an answer and a message on one line, without what a terminal would act on', async () => {
    const answer = 'O\u001b[31mK\nsecond line\u0007\u202e and more';
    const ok = await check(
      fixture({ deps: { live: async () => ({ model: MODEL, answer }) } }),
      'live.claude',
    );
    assert.ok(ok.detail?.endsWith(': O [31mK second line and more'), ok.detail);

    const long = await check(
      fixture({ deps: { live: async () => ({ model: MODEL, answer: 'x'.repeat(5000) }) } }),
      'live.claude',
    );
    assert.ok((long.detail?.length ?? 0) < 400);

    const failed = await check(
      fixture({ deps: { live: () => Promise.reject(new Error('first\nsecond\u001b[2J')) } }),
      'live.claude',
    );
    assert.equal(failed.detail, 'first second [2J');
  });
});

// ----------------------------------------------------------------------------- dependencies between checks

describe('the dependencies between the checks', () => {
  it('skips what needs the configuration when it cannot be read, and runs the rest', async () => {
    const machine = healthy({ config: '{ not json' });
    const report = await runDoctor(machine.deps);
    assertWellFormed(report);
    assert.deepEqual(statuses(report), {
      node: 'ok',
      config: 'fail',
      'secrets.slack': 'ok',
      'secrets.agent': 'skip',
      state: 'ok',
      projects: 'skip',
      'agent.claude': 'ok',
      sandbox: 'ok',
      service: 'ok',
      health: 'ok',
      'slack.bot': 'ok',
      'slack.app': 'ok',
      'live.claude': 'skip',
    });
    for (const id of ['secrets.agent', 'projects', 'live.claude']) {
      assert.match(resultOf(report, id).detail ?? '', /설정 파일을 읽지 못해/);
    }
    assert.equal(
      machine.asked.some((line) => line.startsWith('live')),
      false,
      'no real turn was made',
    );
  });

  it('skips both Slack checks when slack.env cannot be used, and asks Slack nothing', async () => {
    for (const slackEnv of [null, `SLACK_BOT_TOKEN=${BOT_TOKEN}\n`, 'SLACK_BOT_TOKEN']) {
      const machine = healthy({ slackEnv });
      const report = await runDoctor(machine.deps);
      assertWellFormed(report);
      const found = statuses(report);
      assert.deepEqual(
        [found['secrets.slack'], found['slack.bot'], found['slack.app']],
        ['fail', 'skip', 'skip'],
      );
      assert.match(resultOf(report, 'slack.bot').detail ?? '', /slack\.env/);
      assert.equal(
        machine.asked.some((line) => line.startsWith('bot ') || line.startsWith('app ')),
        false,
      );
      // Everything else is as it was.
      assert.deepEqual(
        Object.entries(found).filter(([id, status]) => status !== 'ok' && !id.includes('slack')),
        [],
      );
    }
  });

  it('skips the real turn when the agent secrets, the sandbox or the binary are not there', async () => {
    const rows: readonly (readonly [name: string, FixtureOptions, says: RegExp])[] = [
      ['agent.env is missing', { agentEnv: null }, /agent\.env/],
      [
        'agent.env holds a Slack token',
        { agentEnv: `${AGENT_ENV}SLACK_BOT_TOKEN=${BOT_TOKEN}\n` },
        /agent\.env/,
      ],
      [
        'the sandbox does not work',
        { deps: { sandbox: async () => ({ ok: false, reason: 'no' }) } },
        /샌드박스/,
      ],
      [
        'the sandbox cannot be asked',
        { deps: { sandbox: () => Promise.reject(new Error('no')) } },
        /샌드박스/,
      ],
      [
        'the binary does not run',
        { deps: { agentVersion: () => ({ pinned: '1', reported: () => Promise.reject(new Error('no')) }) } },
        /바이너리/,
      ],
    ];
    for (const [name, options, says] of rows) {
      const machine = healthy(options);
      const result = await check(machine, 'live.claude');
      assert.equal(result.status, 'skip', name);
      assert.match(result.detail ?? '', says, name);
      assert.equal(
        machine.asked.some((line) => line.startsWith('live')),
        false,
        name,
      );
    }
  });

  it('makes the real turn although an earlier check only warned', async () => {
    const machine = healthy({
      agentEnv: '# credentials come from the machine\n',
      deps: { agentVersion: () => ({ pinned: '2.1.336', reported: async () => '2.1.400' }) },
    });
    const report = await runDoctor(machine.deps);
    const found = statuses(report);
    assert.deepEqual(
      [found['secrets.agent'], found['agent.claude'], found['live.claude']],
      ['warn', 'warn', 'ok'],
    );
  });

  it('says why a check is skipped: first for what the run was not given, then for what was not found', async () => {
    const machine = fixture({ config: null, slackEnv: null, deps: { slack: undefined, live: undefined } });
    const report = await runDoctor(machine.deps);
    assert.match(resultOf(report, 'slack.bot').detail ?? '', /네트워크/);
    assert.match(resultOf(report, 'live.claude').detail ?? '', /--live/);
  });
});

// ----------------------------------------------------------------------------- failing dependencies

describe('a dependency that throws or rejects', () => {
  /** What is thrown: an error whose text holds what no result may hold. */
  const thrown = (home: string): Error => new RangeError(`boom ${BOT_TOKEN} ${home}/private ${TEAM}`);

  type Breaking = readonly [name: string, id: string, deps: (error: Error) => Partial<DoctorDeps>];
  const BREAKING: readonly Breaking[] = [
    ['sandbox rejects', 'sandbox', (error) => ({ sandbox: () => Promise.reject(error) })],
    [
      'sandbox throws',
      'sandbox',
      (error) => ({
        sandbox: () => {
          throw error;
        },
      }),
    ],
    [
      'agentVersion throws',
      'agent.claude',
      (error) => ({
        agentVersion: () => {
          throw error;
        },
      }),
    ],
    [
      'the reported version rejects',
      'agent.claude',
      (error) => ({ agentVersion: () => ({ pinned: '2.1.336', reported: () => Promise.reject(error) }) }),
    ],
    [
      'isAlive throws',
      'health',
      (error) => ({
        isAlive: () => {
          throw error;
        },
      }),
    ],
    [
      'isProgram throws',
      'service',
      (error) => ({
        isProgram: () => {
          throw error;
        },
      }),
    ],
    ['service.status rejects', 'service', (error) => ({ service: { status: () => Promise.reject(error) } })],
    [
      'service.status throws',
      'service',
      (error) => ({
        service: {
          status: () => {
            throw error;
          },
        },
      }),
    ],
    [
      'slack.askBotToken rejects',
      'slack.bot',
      (error) => ({
        slack: { askBotToken: () => Promise.reject(error), askAppToken: async () => ({ ok: true }) },
      }),
    ],
    [
      'slack.askBotToken throws',
      'slack.bot',
      (error) => ({
        slack: {
          askBotToken: () => {
            throw error;
          },
          askAppToken: async () => ({ ok: true }),
        },
      }),
    ],
    [
      'slack.askAppToken rejects',
      'slack.app',
      (error) => ({
        slack: { askBotToken: async () => botAnswer(), askAppToken: () => Promise.reject(error) },
      }),
    ],
    [
      'slack.askAppToken throws',
      'slack.app',
      (error) => ({
        slack: {
          askBotToken: async () => botAnswer(),
          askAppToken: () => {
            throw error;
          },
        },
      }),
    ],
    ['live rejects', 'live.claude', (error) => ({ live: () => Promise.reject(error) })],
    [
      'live throws',
      'live.claude',
      (error) => ({
        live: () => {
          throw error;
        },
      }),
    ],
  ];

  for (const [name, id, deps] of BREAKING) {
    it(`fails ${id} and stops no other check when ${name}`, async () => {
      const machine = healthy();
      Object.assign(machine.deps, deps(thrown(machine.home)));
      const report = await runDoctor(machine.deps);
      assertWellFormed(report);
      assert.equal(resultOf(report, id).status, 'fail');
      assert.equal(report.ok, false);
      // Every check that does not depend on the broken one is as it was.
      const dependents: Readonly<Record<string, readonly string[]>> = {
        sandbox: ['live.claude'],
        'agent.claude': ['live.claude'],
      };
      const others = Object.entries(statuses(report)).filter(
        ([other]) => other !== id && !(dependents[id] ?? []).includes(other),
      );
      assert.deepEqual(
        others.filter(([, status]) => status !== 'ok'),
        [],
      );
      // The error is named, and its text is not passed on: only a real turn's message is shown.
      const said = everythingSaid(report);
      if (id === 'live.claude') {
        assert.match(resultOf(report, id).detail ?? '', /^boom /);
      } else {
        assert.equal(said.includes('boom'), false);
        assert.match(resultOf(report, id).detail ?? '', /RangeError/);
      }
      for (const hidden of [BOT_TOKEN, TEAM, machine.home]) assert.equal(said.includes(hidden), false);
    });
  }

  it('fails every check whose dependency breaks, all in one run', async () => {
    const machine = healthy();
    const error = thrown(machine.home);
    const throws = (): never => {
      throw error;
    };
    Object.assign(machine.deps, {
      sandbox: () => Promise.reject(error),
      agentVersion: throws,
      isAlive: throws,
      service: { status: () => Promise.reject(error) },
      slack: { askBotToken: throws, askAppToken: () => Promise.reject(error) },
      live: throws,
    } satisfies Partial<DoctorDeps>);
    const report = await runDoctor(machine.deps);
    assertWellFormed(report);
    assert.deepEqual(statuses(report), {
      node: 'ok',
      config: 'ok',
      'secrets.slack': 'ok',
      'secrets.agent': 'ok',
      state: 'ok',
      projects: 'ok',
      'agent.claude': 'fail',
      sandbox: 'fail',
      service: 'fail',
      health: 'fail',
      'slack.bot': 'fail',
      'slack.app': 'fail',
      'live.claude': 'skip',
    });
  });

  it('fails the check and stops no other when what a dependency throws cannot even be read', async () => {
    /** An error whose name, message and code throw when they are read. */
    const unreadable = (): Error =>
      new Proxy(new Error('hidden'), {
        get() {
          throw new RangeError('this error cannot be read');
        },
      });
    for (const [name, id, deps] of BREAKING) {
      const machine = healthy();
      Object.assign(machine.deps, deps(unreadable()));
      const report = await runDoctor(machine.deps);
      assertWellFormed(report);
      assert.equal(resultOf(report, id).status, 'fail', name);
      assert.equal(resultOf(report, 'slack.app').status === 'skip', false, `${name}: the run went on`);
      // A check that names the code of an error says what it found all the same.
      if (id === 'agent.claude') {
        assert.match(resultOf(report, id).detail ?? '', /바이너리가 실행되지 않습니다 \(Error\)/, name);
      }
    }
  });
});

// ----------------------------------------------------------------------------- what a result may say

describe('what a result says', () => {
  /**
   * What the machine holds and no result may: every secret of its secrets files, the identifiers
   * its configuration names, and its home directory, which is written with ~.
   */
  const hiddenIn = (machine: Fixture): readonly string[] => [
    ...SECRETS,
    TEAM,
    OWNER,
    LOG_CHANNEL,
    machine.home,
  ];

  /** @param named What Slack named in this run, besides what the machine holds. */
  function assertNothingHidden(
    machine: Fixture,
    report: DoctorReport,
    state: string,
    named: readonly string[] = [],
  ): void {
    assertWellFormed(report);
    const said = everythingSaid(report);
    for (const hidden of [...hiddenIn(machine), ...named]) {
      assert.equal(said.includes(hidden), false, `${state}: a result holds ${hidden.slice(0, 6)}…`);
    }
  }

  it('holds no token, no key and no identifier of the workspace or a person on a machine where all is in place', async () => {
    const machine = healthy();
    assertNothingHidden(machine, await runDoctor(machine.deps), 'healthy', [BOT_USER]);
  });

  for (const file of ['slack.env', 'agent.env']) {
    for (const refusal of UNREADABLE_SECRETS) {
      it(`holds none of them when ${file} is ${refusal.name}`, async () => {
        const machine = healthy();
        refusal.arrange(join(machine.configDir, file));
        const report = await runDoctor(machine.deps);
        assert.equal(
          resultOf(report, file === 'slack.env' ? 'secrets.slack' : 'secrets.agent').status,
          'fail',
        );
        assertNothingHidden(machine, report, refusal.name);
        assert.equal(everythingSaid(report).includes('PLANTEDKEYMARKER'), false);
      });
    }
  }

  it('holds none of them when every dependency fails with them in its words', async () => {
    const machine = healthy();
    const words = `leaked ${hiddenIn(machine).join(' ')}`;
    const failure = (): Error => Object.assign(new Error(words), { name: words, code: words });
    Object.assign(machine.deps, {
      sandbox: async () => ({ ok: false, reason: words }),
      agentVersion: () => ({ pinned: words, reported: async () => words }),
      isAlive: () => {
        throw failure();
      },
      service: { status: () => Promise.reject(failure()) },
      slack: { askBotToken: () => Promise.reject(failure()), askAppToken: () => Promise.reject(failure()) },
      live: () => Promise.reject(failure()),
    } satisfies Partial<DoctorDeps>);
    const report = await runDoctor(machine.deps);
    assertNothingHidden(machine, report, 'every dependency fails');
    assert.equal(report.ok, false);
    // What was thrown is named by a name that reads like one, and none of its words are passed on.
    for (const id of ['service', 'health', 'slack.bot', 'slack.app']) {
      const result = resultOf(report, id);
      assert.equal(result.status, 'fail', id);
      assert.equal(`${result.detail} ${result.hint}`.includes('leaked'), false, id);
    }
  });

  it('holds none of them when every dependency answers with them where a result quotes an answer', async () => {
    const machine = healthy();
    const words = `quoted ${hiddenIn(machine).join(' ')}`;
    Object.assign(machine.deps, {
      nodeVersion: `18.0.0 ${words}`,
      manifest: { oauth_config: { scopes: { bot: [words, BOT_TOKEN, 'chat:write'] } } },
      sandbox: async () => ({ ok: false, reason: words }),
      agentVersion: () => ({ pinned: '2.1.336', reported: async () => words }),
      service: { status: async () => ({ loaded: true, running: false, lastExitCode: 1, pid: 7 }) },
      slack: {
        askBotToken: async () => ({ ok: false, problem: 'refused', code: words }) as never,
        askAppToken: async () => ({ ok: false, problem: 'refused', code: BOT_TOKEN }) as never,
      },
      live: async () => ({ model: MODEL, answer: words }),
    } satisfies Partial<DoctorDeps>);
    assertNothingHidden(machine, await runDoctor(machine.deps), 'answers that quote');

    // A bot token that lacks the scope named like a secret, and a real turn that answers with one.
    const scoped = healthy({ agentEnv: `${AGENT_ENV}AWS_SESSION_TOKEN=2.1.3\n` });
    Object.assign(scoped.deps, {
      manifest: { oauth_config: { scopes: { bot: [BOT_TOKEN, `scope ${TEAM}`] } } },
      live: async () => ({ model: MODEL, answer: `the key is ${BEDROCK_KEY}` }),
    } satisfies Partial<DoctorDeps>);
    const report = await runDoctor(scoped.deps);
    assert.equal(resultOf(report, 'slack.bot').status, 'fail');
    assert.equal(resultOf(report, 'live.claude').status, 'ok');
    assertNothingHidden(scoped, report, 'scopes and answers that quote');
    assert.match(resultOf(report, 'live.claude').detail ?? '', /the key is \[가림\]/);
    // A value too short to be a secret is left alone: it would turn up inside ordinary words.
    assert.equal(resultOf(report, 'agent.claude').detail, '버전 2.1.336');
  });

  /** The words that mark the key of a credential. */
  const CREDENTIAL_WORDS: readonly string[] = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'BEARER', 'CREDENTIAL'];

  /**
   * Keys a credential can stand under in a secrets file: each word that marks one, in capitals,
   * in small letters and mixed, alone and inside what marks other keys as holding no secret.
   */
  const CREDENTIAL_KEYS: readonly string[] = CREDENTIAL_WORDS.flatMap((word) => {
    const small = word.toLowerCase();
    const mixed = `${word.slice(0, 1)}${small.slice(1)}`;
    return [
      `PLANTED_${word}`,
      `planted_${small}`,
      `Planted${mixed}`,
      `CLAUDE_CODE_${word}`,
      `MCP_SERVER_${word}S`,
      `BASH_${small}`,
      `DISABLE_${word}_CHECK`,
      `${word}_TIMEOUT_MS`,
      `${mixed}_MAX_RETRIES`,
      `ANTHROPIC_DEFAULT_${word}_MODEL`,
    ];
  });

  /** Keys nobody has heard of, and known ones in another spelling: what stands under them is a secret too. */
  const UNKNOWN_KEYS: readonly string[] = [
    'HTTPS_PROXY',
    'PLANTED_OTHER',
    'aws_region',
    'AWS_PROFILES',
    'MODEL',
  ];

  /**
   * Keys of the agent's own switches and numbers: what stands under them is a secret too when it
   * is neither a switch nor a number, as the address of a proxy can hold a password.
   */
  const SWITCH_KEYS: readonly string[] = [
    'CLAUDE_CODE_HTTPS_PROXY',
    'BASH_PLANTED',
    'MCP_PLANTED',
    'DISABLE_PLANTED',
    'PLANTED_TIMEOUT_MS',
    'PLANTED_MAX_RETRIES',
  ];

  /**
   * Keys known to hold no secret: a region, a model or a profile, and the agent's own switches
   * with a number under them, also where the name of the switch holds the word of a credential.
   */
  const NO_SECRETS: Readonly<Record<string, string>> = {
    AWS_REGION: 'eu-west-9',
    AWS_DEFAULT_REGION: 'eu-west-8',
    AWS_PROFILE: 'bridge',
    ANTHROPIC_MODEL: 'planted.model-v1:0',
    ANTHROPIC_SMALL_FAST_MODEL: 'planted.small-v1:0',
    ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'eu-west-7',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'planted.haiku-v1:0',
    CLAUDE_CODE_MAX_RETRIES: '123456',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
    API_TIMEOUT_MS: '600000',
    DISABLE_TELEMETRY: '1000000',
    MCP_TIMEOUT: '1234567',
    BASH_DEFAULT_TIMEOUT_MS: '7654321',
  };

  it('holds no value of a key that reads like a credential or that nobody has heard of, nor a word under a switch of the agent, and leaves alone what is known to be none', async () => {
    const secrets = [...CREDENTIAL_KEYS, ...UNKNOWN_KEYS, ...SWITCH_KEYS].map(
      (key, index) => [key, `planted-${index}-credential-marker`] as const,
    );
    const lines = [...secrets, ...Object.entries(NO_SECRETS)].map(([key, value]) => `${key}=${value}`);
    const machine = healthy({ agentEnv: `${AGENT_ENV}${lines.join('\n')}\n` });
    const hidden = secrets.map(([, value]) => value);
    const plain = `profile ${Object.values(NO_SECRETS).join(' ')}`;
    Object.assign(machine.deps, {
      // Each of them where a result quotes a text whole, and all of them where one is cut.
      manifest: { oauth_config: { scopes: { bot: [...hidden, 'chat:write'] } } },
      sandbox: async () => ({ ok: false, reason: plain }),
      agentVersion: () => ({ pinned: '2.1.336', reported: async () => hidden.join(' ') }),
      live: () => Promise.reject(new Error(`${hidden.join(' ')} ${plain}`)),
    } satisfies Partial<DoctorDeps>);
    const report = await runDoctor(machine.deps);
    assertNothingHidden(machine, report, 'keys of credentials');
    assert.equal(resultOf(report, 'secrets.agent').status, 'ok');
    assert.equal(resultOf(report, 'slack.bot').status, 'fail');
    assert.match(
      resultOf(report, 'slack.bot').detail ?? '',
      new RegExp(`권한 ${hidden.length}개가 없습니다`),
    );
    const said = everythingSaid(report);
    for (const [key, value] of secrets) {
      assert.equal(said.includes(value), false, `a result holds the value of ${key}`);
    }
    assert.equal(/planted-\d+-credential/.test(said), false);
    // What is no secret stands where it was quoted, and takes nothing out of the words around it.
    assert.equal(resultOf(report, 'sandbox').detail, `샌드박스가 동작하지 않습니다: ${plain}`);
    assert.equal(resultOf(report, 'config').detail, '~/.config/slack-agent-bridge/config.json');
  });

  it('says the same of a machine whether or not its agent.env names a region, a model or a profile', async () => {
    // Values that stand in the words of a result as well: in every path of the bridge, and where
    // the model is named.
    const named = `AWS_PROFILE=bridge\nAWS_REGION=us-east-1\nANTHROPIC_MODEL=${MODEL}\n`;
    const troubled = (agentEnv: string): Fixture => {
      const machine = healthy({
        agentEnv,
        daemon: health({ state: 'failed' }),
        deps: { isAlive: () => false, service: serviceOf({ loaded: true, running: false, lastExitCode: 1 }) },
      });
      chmodSync(join(machine.configDir, 'slack.env'), 0o644);
      return machine;
    };
    const without = await runDoctor(troubled(AGENT_ENV).deps);
    const withThem = await runDoctor(troubled(`${AGENT_ENV}${named}`).deps);
    assert.deepEqual(withThem, without);
    const said = everythingSaid(withThem);
    assert.equal(said.includes('[가림]'), false, said);
    for (const whole of [
      'chmod 600 ~/.config/slack-agent-bridge/slack.env',
      '~/.local/state/slack-agent-bridge/logs',
      `설정한 모델(${MODEL})`,
    ]) {
      assert.ok(said.includes(whole), `${whole} is said whole`);
    }
  });

  it('holds none of them when the configuration is refused for a value', async () => {
    const config = validConfig({
      slack: { teamId: TEAM, ownerUserId: `${OWNER}!`, logChannelId: LOG_CHANNEL },
      projects: { scratch: { path: '~/.config/slack-agent-bridge/inside' } },
    });
    const machine = healthy({ config });
    const report = await runDoctor(machine.deps);
    assert.equal(resultOf(report, 'config').status, 'fail');
    assertNothingHidden(machine, report, 'refused configuration');

    const protectedPath = healthy({
      config: validConfig({ projects: { scratch: { path: '~/.ssh/keys' } } }),
    });
    const refused = await runDoctor(protectedPath.deps);
    assertNothingHidden(protectedPath, refused, 'protected project path');
    assert.match(resultOf(refused, 'config').detail ?? '', /the protected path ~\/\.ssh/);
  });

  it('holds none of them when the workspace of the token is another one', async () => {
    const machine = healthy({
      deps: { slack: slackOf(botAnswer({ teamId: OTHER_TEAM, appId: OTHER_APP })) },
    });
    const report = await runDoctor(machine.deps);
    assert.equal(resultOf(report, 'slack.bot').status, 'fail');
    assertNothingHidden(machine, report, 'another workspace', [OTHER_TEAM, BOT_USER, OTHER_APP]);
  });

  it('holds no identifier Slack named in the run, also where a later answer repeats it', async () => {
    const named = [OTHER_TEAM, BOT_USER, OTHER_APP];
    const machine = healthy({
      config: null,
      deps: {
        slack: slackOf(botAnswer({ teamId: OTHER_TEAM, appId: OTHER_APP })),
        sandbox: async () => ({ ok: false, reason: `refused for ${named.join(' ')}` }),
      },
    });
    const report = await runDoctor(machine.deps);
    assert.equal(resultOf(report, 'slack.bot').status, 'ok');
    assert.ok(resultOf(report, 'sandbox').detail?.endsWith('refused for [가림] [가림] [가림]'));
    assertNothingHidden(machine, report, 'identifiers Slack named', named);
  });

  it('leaves no part of a secret where a text it quotes is cut', async () => {
    /** A text that, cut to `length` characters as it is, would end with the first 8 characters of the secret. */
    const ending = (length: number, secret: string): string => `${'x'.repeat(length - 10)} ${secret}`;
    const rows: readonly (readonly [id: string, deps: Partial<DoctorDeps>])[] = [
      ['sandbox', { sandbox: async () => ({ ok: false, reason: ending(300, BOT_TOKEN) }) }],
      [
        'agent.claude',
        { agentVersion: () => ({ pinned: '2.1.336', reported: async () => ending(60, BEDROCK_KEY) }) },
      ],
      ['slack.bot', { manifest: { oauth_config: { scopes: { bot: [ending(80, APP_TOKEN)] } } } }],
      ['live.claude', { live: () => Promise.reject(new Error(ending(300, BEDROCK_KEY))) }],
      ['live.claude', { live: async () => ({ model: MODEL, answer: ending(200, APP_TOKEN) }) }],
    ];
    for (const [id, deps] of rows) {
      const machine = healthy({ deps });
      const report = await runDoctor(machine.deps);
      assert.ok(resultOf(report, id).detail?.includes('[가림]'), `${id}: ${resultOf(report, id).detail}`);
      const said = everythingSaid(report);
      for (const secret of SECRETS) {
        assert.equal(said.includes(secret.slice(0, 8)), false, `${id}: a result holds the start of a secret`);
      }
    }
  });

  it('strikes a value out in whatever spelling one line gives it', async () => {
    const spaced = 'planted  spaced\tkey   marker';
    // A value that one line makes too short to be looked for: it is struck before that.
    const tabbed = 'k1\t\t\t\tz9';
    const machine = healthy({
      // Under a variable that is no credential of Bedrock: such a credential holds no space.
      agentEnv: `${AGENT_ENV}PLANTED_SPACED="${spaced}"\nPLANTED_OTHER="${tabbed}"\n`,
      deps: {
        // The values as the file holds them, and one as a text that is already on one line holds it.
        sandbox: async () => ({ ok: false, reason: `failed with ${spaced} in its words and ${tabbed}` }),
        agentVersion: () => ({ pinned: '2.1.336', reported: async () => 'planted spaced key marker' }),
      },
    });
    const report = await runDoctor(machine.deps);
    assert.equal(resultOf(report, 'secrets.agent').status, 'ok');
    assert.ok(
      resultOf(report, 'sandbox').detail?.endsWith('failed with [가림] in its words and [가림]'),
      resultOf(report, 'sandbox').detail,
    );
    assert.match(resultOf(report, 'agent.claude').detail ?? '', /"\[가림\]"/);
    assert.equal(/planted\s+spaced\s+key\s+marker/.test(everythingSaid(report)), false);

    // An identifier Slack names only after the text that repeats it was put on one line.
    const named = 'U0000  0000\t43';
    const late = healthy({
      deps: {
        sandbox: async () => ({ ok: false, reason: `refused for ${named}` }),
        slack: slackOf(botAnswer({ botUserId: named })),
      },
    });
    const lateReport = await runDoctor(late.deps);
    assert.ok(resultOf(lateReport, 'sandbox').detail?.endsWith('refused for [가림]'));
    assert.equal(/U0000\s+0000\s+43/.test(everythingSaid(lateReport)), false);
  });

  it('strikes a value whole that begins with another one', async () => {
    const short = 'planted-id-marker';
    const long = `${short}-and-its-secret-tail`;
    const machine = healthy({
      agentEnv: `AWS_ACCESS_KEY_ID=${short}\nAWS_SECRET_ACCESS_KEY=${long}\n`,
      deps: { sandbox: async () => ({ ok: false, reason: `quoted ${long} and ${short}` }) },
    });
    const result = await check(machine, 'sandbox');
    assert.ok(result.detail?.endsWith('quoted [가림] and [가림]'), result.detail);
  });

  it('writes a path below the home directory with ~, however the home directory is spelled', async () => {
    const machine = healthy();
    const reason = `${machine.home}/bin/tool failed, see "${machine.home}/logs/tool.log" (${machine.home}/x)`;
    machine.deps.sandbox = async () => ({ ok: false, reason });
    const direct = await check(machine, 'sandbox');
    assert.ok(direct.detail?.endsWith('~/bin/tool failed, see "~/logs/tool.log" (~/x)'), direct.detail);

    // The same directory, written with a doubled and a trailing slash.
    const spelled = healthy();
    const home = spelled.home;
    spelled.deps.home = `${home.replace(/\/([^/]+)$/, '//$1')}/`;
    const report = await runDoctor(spelled.deps);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((result) => result.status === 'fail')));
    assert.equal(everythingSaid(report).includes(home), false);
    assert.equal(resultOf(report, 'config').detail, '~/.config/slack-agent-bridge/config.json');

    // What a dependency says about the home directory in the spelling it was given.
    const given = spelled.deps.home.slice(0, -1);
    spelled.deps.sandbox = async () => ({ ok: false, reason: `${given}/bin/tool failed, see ${given}` });
    const quoting = await check(spelled, 'sandbox');
    assert.ok(quoting.detail?.endsWith(': ~/bin/tool failed, see ~'), quoting.detail);
  });

  it('leaves a path alone that only begins like the home directory', async () => {
    const machine = healthy();
    const reason = `${machine.home}-other/tool and /private${machine.home}/tool`;
    machine.deps.sandbox = async () => ({ ok: false, reason });
    const result = await check(machine, 'sandbox');
    assert.ok(result.detail?.endsWith(reason), result.detail);
  });
});

// ----------------------------------------------------------------------------- nothing is waited for

describe('the files a run reads', () => {
  /** What can stand in the place of a file and never gives its content, or never stops giving it. */
  const ENDLESS: readonly (readonly [name: string, put: (path: string) => void])[] = [
    [
      'a named pipe',
      (path) => {
        execFileSync('mkfifo', [path], { env: { PATH: '/usr/bin:/bin' } });
      },
    ],
    ['a link to a device that never ends', (path) => symlinkSync('/dev/zero', path)],
  ];

  /** The files a run reads by name, each with what the run says when it is no regular file. */
  const READ: readonly {
    name: string;
    place(machine: Fixture): string;
    id: string;
    status: CheckStatus;
    detail: string;
    hint: RegExp;
  }[] = [
    {
      name: 'config.json',
      place: (machine) => join(machine.configDir, 'config.json'),
      id: 'config',
      status: 'fail',
      detail: 'config.json 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: /^~\/\.config\/slack-agent-bridge\/config\.json 경로를 비우고 /,
    },
    {
      name: 'slack.env',
      place: (machine) => join(machine.configDir, 'slack.env'),
      id: 'secrets.slack',
      status: 'fail',
      detail: 'slack.env 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: /^~\/\.config\/slack-agent-bridge\/slack\.env 경로를 비우고 /,
    },
    {
      name: 'agent.env',
      place: (machine) => join(machine.configDir, 'agent.env'),
      id: 'secrets.agent',
      status: 'fail',
      detail: 'agent.env 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: /^~\/\.config\/slack-agent-bridge\/agent\.env 경로를 비우고 /,
    },
    {
      name: 'state.json',
      place: (machine) => join(machine.stateDir, 'state.json'),
      id: 'state',
      status: 'fail',
      detail: 'state.json 자리에 일반 파일이 아닌 것이 있습니다.',
      hint: /^~\/\.local\/state\/slack-agent-bridge\/state\.json 경로를 비워 /,
    },
    {
      // It counts as not there: a machine whose daemon left no record.
      name: 'the health file',
      place: (machine) => healthFile(machine.stateDir),
      id: 'health',
      status: 'warn',
      detail: '데몬이 남긴 상태 기록이 없습니다.',
      hint: /^서비스를 등록하고 시작했는지 /,
    },
    {
      // It counts as not there: a machine on which no service is installed.
      name: 'the definition of the service',
      place: (machine) => plistPath(machine.home, DEFAULT_SERVICE_LABEL),
      id: 'service',
      status: 'warn',
      detail: '서비스가 등록되어 있지 않습니다.',
      hint: /^먼저 deploy로 .+ 그다음 service install로 /,
    },
    {
      // It is never opened, and only a regular file counts as there: no release for the service to run.
      name: 'the file the service definition runs',
      place: (machine) => join(installDirOf(machine.home), 'current', 'src', 'cli.ts'),
      id: 'service',
      status: 'fail',
      detail: '서비스가 실행할 현재 릴리스가 없습니다.',
      hint: /^deploy로 릴리스를 /,
    },
  ];

  /**
   * The reports of the machines in these home directories, made in a process of its own with a
   * time limit. A run that waits for a file ends with that process, and the test fails instead
   * of holding the suite for ever. Each machine has its service installed and not loaded.
   */
  function reportedElsewhere(homes: readonly string[]): DoctorReport[] {
    const script = [
      `import { runDoctor } from ${JSON.stringify(new URL('../../src/doctor.ts', import.meta.url).href)};`,
      'const reports = [];',
      'for (const home of process.argv.slice(1)) {',
      '  reports.push(',
      '    await runDoctor({',
      '      home,',
      "      base: { path: '/usr/bin:/bin', home, tmpdir: home + '/tmp' },",
      "      platform: 'darwin',",
      "      nodeVersion: '26.14.0',",
      '      manifest: { oauth_config: { scopes: { bot: [] } } },',
      '      sandbox: async () => ({ ok: true }),',
      "      agentVersion: () => ({ pinned: '2.1.336', reported: async () => '2.1.336 (Claude Code)' }),",
      '      isAlive: () => true,',
      '      isProgram: () => true,',
      '      service: { status: async () => ({ loaded: false }) },',
      '    }),',
      '  );',
      '}',
      'process.stdout.write(JSON.stringify(reports));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, ...homes], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  for (const [name, put] of ENDLESS) {
    it(`are not waited for where ${name} stands in the place of one: the run says what it found there`, () => {
      const machines = READ.map(({ place }) => {
        const machine = healthy();
        rmSync(place(machine), { force: true });
        put(place(machine));
        return machine;
      });

      const reports = reportedElsewhere(machines.map((machine) => machine.home));

      assert.equal(reports.length, READ.length);
      for (const [index, { name: file, id, status, detail, hint }] of READ.entries()) {
        const report = reports[index] as DoctorReport;
        assertWellFormed(report);
        const result = resultOf(report, id);
        assert.deepEqual([result.status, result.detail], [status, detail], file);
        assert.match(result.hint ?? '', hint, file);
      }
    });
  }

  it('are read in a process of its own as they are read here', () => {
    const [report] = reportedElsewhere([healthy().home]);
    assert.ok(report);
    assertWellFormed(report);
    assert.deepEqual(Object.fromEntries(READ.map(({ id }) => [id, resultOf(report, id).status])), {
      config: 'ok',
      'secrets.slack': 'ok',
      'secrets.agent': 'ok',
      state: 'ok',
      health: 'ok',
      service: 'warn',
    });
    assert.equal(resultOf(report, 'service').hint, 'service start로 서비스를 시작해 주세요.');
  });
});

// ----------------------------------------------------------------------------- nothing is written

describe('a run', () => {
  /** Every entry below a directory with its kind, size, mode and modification time. */
  function snapshot(root: string): string[] {
    const entries: string[] = [];
    const walk = (directory: string): void => {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const stat = lstatSync(path);
        const kind = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file';
        const size = stat.isDirectory() ? '' : String(stat.size);
        entries.push(`${path.slice(root.length)} ${kind} ${size} ${stat.mode.toString(8)} ${stat.mtimeMs}`);
        if (stat.isDirectory()) walk(path);
      }
    };
    walk(root);
    return entries;
  }

  const broken = (): Error => new Error('broken');
  const STATES: readonly (readonly [name: string, make: () => Fixture])[] = [
    [
      'a home directory in which nothing is set up',
      () => fixture({ config: null, slackEnv: null, agentEnv: null }),
    ],
    ['a machine that is set up and has never run', () => fixture()],
    ['a machine on which everything is in place', () => healthy()],
    [
      'a machine with state, a stopped daemon and no service',
      () => {
        const machine = healthy({
          daemon: health({ state: 'stopping' }),
          deps: { isAlive: () => false, service: undefined },
        });
        writeFileSync(join(machine.stateDir, 'state.json'), JSON.stringify(EMPTY_STATE), { mode: 0o600 });
        return machine;
      },
    ],
    [
      'a machine whose files are all broken',
      () => {
        const machine = healthy({ config: '{', slackEnv: 'SLACK_BOT_TOKEN', agentEnv: 'A="' });
        writeFileSync(join(machine.stateDir, 'state.json'), '{', { mode: 0o600 });
        chmodSync(join(machine.configDir, 'slack.env'), 0o644);
        rmSync(join(machine.home, 'scratch'), { recursive: true });
        return machine;
      },
    ],
    [
      'a machine on which every dependency fails',
      () =>
        healthy({
          deps: {
            sandbox: () => Promise.reject(broken()),
            agentVersion: () => {
              throw broken();
            },
            isAlive: () => {
              throw broken();
            },
            isProgram: () => {
              throw broken();
            },
            service: { status: () => Promise.reject(broken()) },
            slack: {
              askBotToken: () => Promise.reject(broken()),
              askAppToken: () => Promise.reject(broken()),
            },
            live: () => Promise.reject(broken()),
          },
        }),
    ],
    [
      'an offline run without a service',
      () => healthy({ deps: { service: undefined, slack: undefined, live: undefined } }),
    ],
    [
      'a machine whose service definition names a binary that is gone',
      () =>
        healthy({
          deps: {
            isProgram: () => false,
            service: serviceOf({ loaded: true, running: false, lastExitCode: 78 }),
          },
        }),
    ],
    [
      'a machine whose service is installed and not loaded',
      () => healthy({ deps: { service: serviceOf({ loaded: false }) } }),
    ],
    [
      'a machine whose service is installed and has no release to run',
      () => {
        const machine = healthy({ deps: { service: serviceOf({ loaded: false }) } });
        rmSync(join(installDirOf(machine.home), 'current'));
        return machine;
      },
    ],
    ['the form a deploy runs', () => healthy({ deps: { fit: true } })],
  ];

  for (const [name, make] of STATES) {
    it(`writes, creates and removes nothing in ${name}`, async () => {
      const machine = make();
      const before = snapshot(machine.home);
      const report = await runDoctor(machine.deps);
      formatReport(report);
      assertWellFormed(report);
      assert.deepEqual(snapshot(machine.home), before);
    });
  }
});

// ----------------------------------------------------------------------------- formatReport

describe('formatReport', () => {
  const result = (status: CheckStatus, fields: Partial<CheckResult> = {}): CheckResult => ({
    id: `check.${status}`,
    title: `${status} 검사`,
    status,
    ...fields,
  });

  it('prints one line per check with its mark, title and detail, the hint on a line of its own, and the counts last', () => {
    const report: DoctorReport = {
      ok: false,
      checks: [
        result('ok'),
        result('ok', { detail: 'Node 26.14.0' }),
        result('warn', {
          detail: '서비스가 등록되어 있지 않습니다.',
          hint: 'service install을 실행해 주세요.',
        }),
        result('warn', { detail: '힌트가 없는 경고' }),
        result('warn', { hint: '설명이 없는 경고의 힌트' }),
        result('fail', {
          detail: 'config.json 파일이 없습니다.',
          hint: 'init 명령으로 이 머신을 설정해 주세요.',
        }),
        result('fail', { detail: '힌트가 없는 실패' }),
        result('fail'),
        result('skip', { detail: '설정 파일을 읽지 못해 건너뜁니다.' }),
        result('skip'),
      ],
    };
    assert.equal(
      formatReport(report),
      [
        '✔ ok 검사',
        '✔ ok 검사: Node 26.14.0',
        '⚠ warn 검사: 서비스가 등록되어 있지 않습니다.',
        '  service install을 실행해 주세요.',
        '⚠ warn 검사: 힌트가 없는 경고',
        '⚠ warn 검사',
        '  설명이 없는 경고의 힌트',
        '✖ fail 검사: config.json 파일이 없습니다.',
        '  init 명령으로 이 머신을 설정해 주세요.',
        '✖ fail 검사: 힌트가 없는 실패',
        '✖ fail 검사',
        '– skip 검사: 설정 파일을 읽지 못해 건너뜁니다.',
        '– skip 검사',
        '실패 3건, 경고 3건',
        '',
      ].join('\n'),
    );
  });

  it('counts failures and warnings in its last line, whatever the report says of itself', () => {
    const rows: readonly (readonly [readonly CheckStatus[], string])[] = [
      [[], '실패 0건, 경고 0건'],
      [['ok', 'skip'], '실패 0건, 경고 0건'],
      [['warn'], '실패 0건, 경고 1건'],
      [['fail'], '실패 1건, 경고 0건'],
      [['fail', 'warn', 'ok', 'fail', 'skip', 'warn', 'warn'], '실패 2건, 경고 3건'],
    ];
    for (const [found, last] of rows) {
      for (const ok of [true, false]) {
        const text = formatReport({ ok, checks: found.map((status) => result(status)) });
        assert.ok(text.endsWith(`${last}\n`), text);
        assert.equal(
          text.split('\n').length,
          found.length + 2,
          'one line per check, the counts, and the line break',
        );
      }
    }
  });

  it('keeps every result on its own lines, also one that holds a line break', () => {
    const text = formatReport({
      ok: false,
      checks: [result('fail', { title: 'two\nlines', detail: 'first\nsecond\u001b[2J', hint: 'do\r\nthis' })],
    });
    assert.equal(text, '✖ two lines: first second [2J\n  do this\n실패 1건, 경고 0건\n');
  });

  it('adds nothing a result does not say: every line is a result, a hint or the counts', async () => {
    const machine = healthy({
      config: null,
      deps: { service: serviceOf({ loaded: false }), nodeVersion: '18.0.0' },
    });
    const report = await runDoctor(machine.deps);
    const expected = report.checks.flatMap((found) => {
      const mark = { ok: '✔', warn: '⚠', fail: '✖', skip: '–' }[found.status];
      const head =
        found.detail === undefined ? `${mark} ${found.title}` : `${mark} ${found.title}: ${found.detail}`;
      return found.hint === undefined ? [head] : [head, `  ${found.hint}`];
    });
    const failures = report.checks.filter((found) => found.status === 'fail').length;
    const warnings = report.checks.filter((found) => found.status === 'warn').length;
    assert.ok(failures > 0 && warnings > 0);
    assert.equal(
      formatReport(report),
      `${[...expected, `실패 ${failures}건, 경고 ${warnings}건`].join('\n')}\n`,
    );
  });
});
