/**
 * `doctor` on a machine whose configuration names Discord: which rows its report has, what the
 * row of `discord.env` says, that nothing is asked of Slack and nothing said of it, that no hint
 * names `init`, and that the form a deploy runs passes there. What the report of a machine of
 * Slack says is held by `test/unit/doctor.test.ts`; the two tests at the end of this file hold
 * where the two reports part.
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { isSendableToken } from '../../src/adapters/discord-rest-shape.ts';
import {
  type CheckResult,
  type CheckStatus,
  type DoctorDeps,
  type DoctorReport,
  formatReport,
  runDoctor,
} from '../../src/doctor.ts';
import { type Health, healthFile, writeHealth } from '../../src/health.ts';

/** Planted values that no result may hold. Assembled at run time: no token-shaped literal sits in this file. */
const DISCORD_TOKEN = ['planted', 'discord', 'bot', 'token', 'marker'].join('.');
const BEDROCK_KEY = ['planted', 'bedrock', 'key', 'marker'].join('-');
const SLACK_TOKENS = [
  ['xoxb', 'planted', 'bot', 'marker'].join('-'),
  ['xapp', '1', 'planted', 'app', 'marker'].join('-'),
] as const;

/** The owner's server, the machine channel, the owner and the application, as the configuration names them. */
const SERVER = '100000000000000301';
const MACHINE_CHANNEL = '100000000000000302';
const OWNER = '100000000000000303';
const APPLICATION = '100000000000000304';
const IDS_OF_THE_CONFIGURATION: readonly string[] = [SERVER, MACHINE_CHANNEL, OWNER, APPLICATION];

const MODEL = 'claude-test-model';
const PID = 4242;

/** The ids of the checks of a machine of Discord, in the order of the table. */
const ROWS: readonly string[] = [
  'node',
  'config',
  'secrets.discord',
  'secrets.agent',
  'state',
  'projects',
  'agent.claude',
  'sandbox',
  'service',
  'health',
  'live.claude',
];

/** The ids of the checks of a machine of Slack, in the order of the table. */
const ROWS_OF_SLACK: readonly string[] = [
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

const shared = (): Record<string, unknown> => ({
  machine: { name: 'testbox' },
  defaults: { agent: 'claude', project: 'scratch' },
  projects: { scratch: { path: '~/scratch' } },
  agents: { claude: { model: MODEL, region: 'us-east-1' } },
});

const SECTION = {
  guildId: SERVER,
  channelId: MACHINE_CHANNEL,
  ownerUserId: OWNER,
  applicationId: APPLICATION,
};

const discordConfig = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...shared(),
  discord: SECTION,
  ...changes,
});

const slackConfig = (): Record<string, unknown> => ({
  ...shared(),
  slack: { teamId: 'T0000000042', ownerUserId: 'U0000000042' },
});

const DISCORD_ENV = `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`;
const SLACK_ENV = `SLACK_BOT_TOKEN=${SLACK_TOKENS[0]}\nSLACK_APP_TOKEN=${SLACK_TOKENS[1]}\n`;
const AGENT_ENV = `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}\n`;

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
  /** The content of `config.json`, of a machine of Discord unless the test says otherwise; null leaves the file out. */
  config?: unknown;
  /** The content of `discord.env`; null leaves the file out. */
  discordEnv?: string | null;
  /** The content of `slack.env`; a machine of Discord has none unless the test puts one there. */
  slackEnv?: string;
  /** The content of `agent.env`, which holds a key unless the test says otherwise; null leaves the file out. */
  agentEnv?: string | null;
  /** The health record of a daemon; without it the state directory is absent. */
  daemon?: Health;
  deps?: Partial<DoctorDeps>;
};

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function secretsFile(file: string, content: string, mode = 0o600): void {
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, mode);
}

function fixture(options: FixtureOptions = {}): Fixture {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-doctor-discord-')));
  homes.push(home);
  const configDir = join(home, '.config', 'slack-agent-bridge');
  const stateDir = join(home, '.local', 'state', 'slack-agent-bridge');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'scratch'));
  mkdirSync(join(home, 'tmp'));
  if (options.config !== null) {
    const config = options.config ?? discordConfig();
    writeFileSync(
      join(configDir, 'config.json'),
      typeof config === 'string' ? config : JSON.stringify(config),
    );
  }
  if (options.discordEnv !== null) {
    secretsFile(join(configDir, 'discord.env'), options.discordEnv ?? DISCORD_ENV);
  }
  if (options.slackEnv !== undefined) secretsFile(join(configDir, 'slack.env'), options.slackEnv);
  if (options.agentEnv !== null) secretsFile(join(configDir, 'agent.env'), options.agentEnv ?? AGENT_ENV);
  if (options.daemon !== undefined) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeHealth(healthFile(stateDir), options.daemon);
  }
  const asked: string[] = [];
  const deps: DoctorDeps = {
    home,
    base: { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') },
    platform: 'darwin',
    nodeVersion: '26.14.0',
    manifest: { oauth_config: { scopes: { bot: ['chat:write'] } } },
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
      askBotToken: async () => {
        asked.push('slack bot');
        return { ok: true, teamId: 'T0000000042', botUserId: 'U0000000043', scopes: ['chat:write'] };
      },
      askAppToken: async () => {
        asked.push('slack app');
        return { ok: true };
      },
    },
    live: async (agent, config) => {
      asked.push(`live ${agent} ${config.agents.claude.model} ${Object.keys(config).join(',')}`);
      return { model: MODEL, answer: 'OK' };
    },
    ...options.deps,
  };
  return { home, configDir, stateDir, asked, deps };
}

/** A machine of Discord on which everything is in place and a daemon runs. */
const healthy = (options: FixtureOptions = {}): Fixture => fixture({ daemon: health(), ...options });

function resultOf(report: DoctorReport, id: string): CheckResult {
  const found = report.checks.filter((check) => check.id === id);
  assert.equal(found.length, 1, `one result for ${id}`);
  return found[0] as CheckResult;
}

/** Run the checks of a machine and return the result of one. */
async function check(machine: Fixture, id: string): Promise<CheckResult> {
  return resultOf(await runDoctor(machine.deps), id);
}

const ids = (report: DoctorReport): string[] => report.checks.map((result) => result.id);

const statuses = (report: DoctorReport): Record<string, CheckStatus> =>
  Object.fromEntries(report.checks.map((result) => [result.id, result.status]));

/** Everything a report says to a person: every result, and the text the command prints. */
const everythingSaid = (report: DoctorReport): string => `${JSON.stringify(report)}\n${formatReport(report)}`;

/** The row of `discord.env` as a healthy machine has it. */
const ENV_FILE = '~/.config/slack-agent-bridge/discord.env';

// ----------------------------------------------------------------------------- the report

describe('runDoctor on a machine of Discord', () => {
  it('reports the rows of the machine in the order of the table, the row of discord.env where a machine of Slack has the one of slack.env, and passes a machine where all is in place', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(
      report.checks.map((result) => result.status),
      ROWS.map(() => 'ok'),
      JSON.stringify(report.checks.filter((result) => result.status !== 'ok')),
    );
    assert.equal(report.ok, true);
    assert.equal(ids(report).indexOf('secrets.discord'), ROWS_OF_SLACK.indexOf('secrets.slack'));
    assert.deepEqual(resultOf(report, 'secrets.discord'), {
      id: 'secrets.discord',
      title: 'Discord 토큰 파일',
      status: 'ok',
      detail: ENV_FILE,
    });
    assert.ok(formatReport(report).endsWith('실패 0건, 경고 0건\n'));
  });

  it('has the rows that concern no chat service as a machine of Slack has them, in the same words', async () => {
    const ofDiscord = await runDoctor(healthy().deps);
    const ofSlack = await runDoctor(healthy({ config: slackConfig(), slackEnv: SLACK_ENV }).deps);
    assert.deepEqual(ids(ofSlack), ROWS_OF_SLACK);
    const apart = ['secrets.discord', 'secrets.slack', 'slack.bot', 'slack.app', 'health'];
    const others = (report: DoctorReport): CheckResult[] =>
      report.checks.filter((result) => !apart.includes(result.id));
    assert.deepEqual(others(ofDiscord), others(ofSlack));
    assert.equal(others(ofDiscord).length, ROWS.length - 2);
  });

  it('asks nothing of Slack, although the run could, and says nothing of Slack', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('slack')),
      [],
    );
    assert.doesNotMatch(everythingSaid(report), /slack\.env|Slack|xox|workspace|워크스페이스/);
    // A run that must not use the network has the same rows: there is none to skip.
    const offline = await runDoctor(healthy({ deps: { slack: undefined } }).deps);
    assert.deepEqual(offline.checks, report.checks);
  });

  it('reads no slack.env: one that nobody could use changes nothing', async () => {
    const report = await runDoctor(healthy({ slackEnv: 'neither a key nor a value\n' }).deps);
    assert.deepEqual(ids(report), ROWS);
    assert.equal(report.ok, true);
    assert.doesNotMatch(everythingSaid(report), /slack\.env/);
  });

  it('has the row of Linux as well, where a machine of Slack has it', async () => {
    const machine = healthy({
      deps: {
        platform: 'linux',
        service: {
          status: async () => ({ loaded: true, running: true, pid: PID }),
          linger: { on: async () => true, command: 'loginctl enable-linger tester' },
        },
      },
    });
    const report = await runDoctor(machine.deps);
    const rows = [...ROWS];
    rows.splice(rows.indexOf('service') + 1, 0, 'service.boot');
    assert.deepEqual(ids(report), rows);
  });

  it('hands the real turn the configuration of the machine, with its section of Discord', async () => {
    const machine = healthy();
    assert.equal((await check(machine, 'live.claude')).status, 'ok');
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('live')),
      [`live claude ${MODEL} machine,discord,defaults,projects,agents,limits,notify`],
    );
  });

  it('holds no id of the configuration and no token in anything it says, whatever a dependency hands back', async () => {
    const quoting = `it quotes ${IDS_OF_THE_CONFIGURATION.join(' and ')}, ${DISCORD_TOKEN} and ${BEDROCK_KEY}`;
    const machine = healthy({
      deps: {
        sandbox: async () => ({ ok: false, reason: quoting }),
        agentVersion: () => ({ pinned: '2.1.336', reported: async () => quoting }),
        live: async () => {
          throw new Error(quoting);
        },
      },
    });
    const report = await runDoctor(machine.deps);
    const said = everythingSaid(report);
    for (const planted of [...IDS_OF_THE_CONFIGURATION, DISCORD_TOKEN, BEDROCK_KEY]) {
      assert.equal(said.includes(planted), false, `the report holds ${planted.slice(0, 6)}…`);
    }
    assert.match(
      resultOf(report, 'sandbox').detail ?? '',
      /it quotes \[가림\] and \[가림\] and \[가림\] and \[가림\]/,
    );
    assert.doesNotMatch(said, /\d{17,}/, 'no id of Discord is in a result');
  });
});

// ----------------------------------------------------------------------------- discord.env

describe('the secrets.discord check', () => {
  it('passes a file only the owner can access that holds the token, and names the file with ~', async () => {
    for (const discordEnv of [
      DISCORD_ENV,
      `export DISCORD_BOT_TOKEN="${DISCORD_TOKEN}"\n`,
      `# the bot of this machine\n\nDISCORD_BOT_TOKEN='${DISCORD_TOKEN}'\nNOTE=kept\n`,
    ]) {
      const result = await check(fixture({ discordEnv }), 'secrets.discord');
      assert.deepEqual([result.status, result.detail, result.hint], ['ok', ENV_FILE, undefined], discordEnv);
    }
    const readOnly = fixture();
    chmodSync(join(readOnly.configDir, 'discord.env'), 0o400);
    assert.equal((await check(readOnly, 'secrets.discord')).status, 'ok');

    // A link to such a file is that file, as for every secrets file; the link itself has no mode to judge.
    const linked = fixture({ discordEnv: null });
    secretsFile(join(linked.home, 'the-token-of-the-bot'), DISCORD_ENV);
    symlinkSync(join(linked.home, 'the-token-of-the-bot'), join(linked.configDir, 'discord.env'));
    assert.deepEqual(await check(linked, 'secrets.discord'), {
      id: 'secrets.discord',
      title: 'Discord 토큰 파일',
      status: 'ok',
      detail: ENV_FILE,
    });
    chmodSync(join(linked.home, 'the-token-of-the-bot'), 0o644);
    assert.equal(
      (await check(linked, 'secrets.discord')).detail,
      'discord.env 파일에 소유자가 아닌 계정도 접근할 수 있습니다 (권한 0644).',
    );
  });

  it('fails when the token is missing or empty, and names the variable and the file', async () => {
    for (const discordEnv of [
      '',
      '# nothing here\n',
      'DISCORD_BOT_TOKEN=\n',
      'DISCORD_BOT_TOKEN=""\n',
      SLACK_ENV,
    ]) {
      const result = await check(fixture({ discordEnv }), 'secrets.discord');
      assert.deepEqual(
        result,
        {
          id: 'secrets.discord',
          title: 'Discord 토큰 파일',
          status: 'fail',
          detail: 'DISCORD_BOT_TOKEN 값이 없습니다.',
          hint: `${ENV_FILE} 파일에 DISCORD_BOT_TOKEN=<봇 토큰> 한 줄을 넣어 주세요.`,
        },
        JSON.stringify(discordEnv),
      );
    }
  });

  /** Values no token is written as: white space, what nobody sees, and what is no visible ASCII character. */
  const NO_TOKEN: readonly (readonly [what: string, value: string])[] = [
    ['a space', `${DISCORD_TOKEN} again`],
    ['a space at its end', `${DISCORD_TOKEN} `],
    ['a tab', `planted\t${DISCORD_TOKEN}`],
    ['a no-break space', `planted${String.fromCodePoint(0xa0)}${DISCORD_TOKEN}`],
    ['only a space', ' '],
    ['a zero-width space a paste brought along', `planted${String.fromCodePoint(0x200b)}${DISCORD_TOKEN}`],
    ['a word joiner', `${DISCORD_TOKEN}${String.fromCodePoint(0x2060)}planted`],
    ['a byte order mark inside', `planted${String.fromCodePoint(0xfeff)}${DISCORD_TOKEN}`],
    ['a control character', `planted${String.fromCodePoint(0x07)}${DISCORD_TOKEN}`],
    ['the character that deletes', `${DISCORD_TOKEN}${String.fromCodePoint(0x7f)}planted`],
    ['a letter of another script', `planted토큰${DISCORD_TOKEN}`],
    ['a letter with an accent', `plantedé${DISCORD_TOKEN}`],
  ];

  it('fails when the token holds white space, a character nobody sees or one no token is written in, and never shows the value', async () => {
    for (const [what, value] of NO_TOKEN) {
      const machine = fixture({ discordEnv: `DISCORD_BOT_TOKEN="${value}"\n` });
      const report = await runDoctor(machine.deps);
      const result = resultOf(report, 'secrets.discord');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        [
          'fail',
          'DISCORD_BOT_TOKEN 값에 공백이나 보이지 않는 문자, 또는 토큰에 쓰이지 않는 문자가 섞여 있습니다.',
          `${ENV_FILE} 파일에 DISCORD_BOT_TOKEN=<봇 토큰> 한 줄을 넣어 주세요.`,
        ],
        what,
      );
      assert.equal(everythingSaid(report).includes('planted'), false, what);
    }
  });

  it('passes exactly the tokens the adapter of the daemon would send: the two never disagree about a value', async () => {
    const values: readonly string[] = [
      DISCORD_TOKEN,
      'a',
      '!~',
      `${DISCORD_TOKEN}=`,
      'x'.repeat(200),
      ...NO_TOKEN.map(([, value]) => value),
    ];
    const passed: string[] = [];
    for (const value of values) {
      const result = await check(
        fixture({ discordEnv: `DISCORD_BOT_TOKEN="${value}"\n` }),
        'secrets.discord',
      );
      assert.equal(result.status === 'ok', isSendableToken(value), JSON.stringify(value));
      if (result.status === 'ok') passed.push(value);
    }
    assert.equal(passed.length, 5, 'the table holds values that pass and values that fail');
  });

  it('fails when the file is missing, and says to make it, without naming init, which does not make this file', async () => {
    const result = await check(fixture({ discordEnv: null }), 'secrets.discord');
    assert.deepEqual(result, {
      id: 'secrets.discord',
      title: 'Discord 토큰 파일',
      status: 'fail',
      detail: 'discord.env 파일이 없습니다.',
      hint: `${ENV_FILE} 파일을 만들고 DISCORD_BOT_TOKEN=<봇 토큰> 한 줄을 넣어 주세요.`,
    });
  });

  it('fails for a file that others can access, under the rule every secrets file is read under', async () => {
    for (const [mode, shown] of [
      [0o644, '0644'],
      [0o640, '0640'],
      [0o604, '0604'],
      [0o700, '0700'],
    ] as const) {
      const machine = fixture();
      chmodSync(join(machine.configDir, 'discord.env'), mode);
      const result = await check(machine, 'secrets.discord');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        [
          'fail',
          `discord.env 파일에 소유자가 아닌 계정도 접근할 수 있습니다 (권한 ${shown}).`,
          `chmod 600 ${ENV_FILE} 명령을 실행해 주세요.`,
        ],
      );
    }
  });

  it('fails for what is no regular file in its place, and for a line it cannot read, by the number of the line', async () => {
    const blocked = fixture({ discordEnv: null });
    mkdirSync(join(blocked.configDir, 'discord.env'));
    const directory = await check(blocked, 'secrets.discord');
    assert.deepEqual(
      [directory.status, directory.detail],
      ['fail', 'discord.env 자리에 일반 파일이 아닌 것이 있습니다.'],
    );

    const linked = fixture({ discordEnv: null });
    symlinkSync(join(linked.configDir, 'nowhere'), join(linked.configDir, 'discord.env'));
    assert.equal((await check(linked, 'secrets.discord')).detail, 'discord.env 파일이 없습니다.');

    const machine = fixture({ discordEnv: `# the bot\n${DISCORD_TOKEN}\n` });
    const report = await runDoctor(machine.deps);
    const unread = resultOf(report, 'secrets.discord');
    assert.deepEqual(
      [unread.status, unread.detail],
      ['fail', 'discord.env 파일의 2번째 줄: KEY=VALUE 형식이 아닙니다.'],
    );
    assert.equal(everythingSaid(report).includes(DISCORD_TOKEN), false);
  });

  it('runs although the configuration breaks a rule, as long as the file says that the machine is one of Discord', async () => {
    const broken: readonly (readonly [what: string, config: unknown, keys: RegExp])[] = [
      [
        'an id that is none',
        discordConfig({ discord: { ...SECTION, channelId: 'general' } }),
        /discord\.channelId/,
      ],
      ['an unknown key', discordConfig({ extra: 1 }), /extra: unknown key/],
      [
        'a project in a protected path',
        discordConfig({ projects: { scratch: { path: '~/.ssh' } } }),
        /projects\.scratch\.path/,
      ],
      ['nothing but the section', { discord: {} }, /machine/],
    ];
    for (const [what, config, keys] of broken) {
      const machine = fixture({ config, daemon: health() });
      const report = await runDoctor(machine.deps);
      assert.deepEqual(ids(report), ROWS, what);
      assert.equal(resultOf(report, 'config').status, 'fail', what);
      assert.match(resultOf(report, 'config').detail ?? '', keys, what);
      assert.equal(resultOf(report, 'secrets.discord').status, 'ok', what);
      assert.equal(
        resultOf(report, 'health').detail,
        `Discord에 연결되어 있습니다 (pid ${PID}, 버전 0.1.0+abc1234).`,
        what,
      );
      assert.doesNotMatch(everythingSaid(report), /slack\.env|Slack/, what);
    }
  });
});

// ----------------------------------------------------------------------------- what to do

describe('the hints of a machine of Discord', () => {
  const AGENT_FILE = '~/.config/slack-agent-bridge/agent.env';
  /** A key of Bedrock with a zero-width space a paste brought along. */
  const UNSEEN_KEY = `AWS_BEARER_TOKEN_BEDROCK="${BEDROCK_KEY}${String.fromCodePoint(0x200b)}"\n`;

  it('say of a missing agent.env to make the file, and of a key with a character nobody sees to repair its line, without naming init, which cannot set such a machine up', async () => {
    assert.deepEqual(await check(fixture({ agentEnv: null }), 'secrets.agent'), {
      id: 'secrets.agent',
      title: '에이전트 자격증명 파일',
      status: 'fail',
      detail: 'agent.env 파일이 없습니다.',
      hint: `${AGENT_FILE} 파일을 만들어 주세요.`,
    });
    assert.deepEqual(await check(fixture({ agentEnv: UNSEEN_KEY }), 'secrets.agent'), {
      id: 'secrets.agent',
      title: '에이전트 자격증명 파일',
      status: 'fail',
      detail:
        'agent.env 파일의 AWS_BEARER_TOKEN_BEDROCK 값에 공백이나 보이지 않는 문자, 또는 키에 쓰이지 않는 문자가 섞여 있습니다.',
      hint: `${AGENT_FILE} 파일의 그 줄을 고쳐 주세요.`,
    });
  });

  it('name init on a machine of Slack, which init sets up, in the same two rows', async () => {
    const ofSlack = (options: FixtureOptions): Fixture =>
      fixture({ config: slackConfig(), slackEnv: SLACK_ENV, ...options });
    assert.equal(
      (await check(ofSlack({ agentEnv: null }), 'secrets.agent')).hint,
      `init 명령을 실행하거나 ${AGENT_FILE} 파일을 만들어 주세요.`,
    );
    assert.equal(
      (await check(ofSlack({ agentEnv: UNSEEN_KEY }), 'secrets.agent')).hint,
      `${AGENT_FILE} 파일의 그 줄을 고치거나 init --force로 키를 다시 넣어 주세요.`,
    );
  });

  it('never name init, whatever is wrong with the machine: init --force would start it over for another chat service', async () => {
    const open = (name: string) => (machine: Fixture) => chmodSync(join(machine.configDir, name), 0o644);
    const wrong: readonly (readonly [what: string, FixtureOptions, change?: (machine: Fixture) => void])[] = [
      ['no discord.env', { discordEnv: null }],
      ['a discord.env without the token', { discordEnv: '# nothing here\n' }],
      ['a token with a space', { discordEnv: `DISCORD_BOT_TOKEN="${DISCORD_TOKEN} "\n` }],
      ['a discord.env others can read', {}, open('discord.env')],
      ['no agent.env', { agentEnv: null }],
      ['a key nobody can use', { agentEnv: UNSEEN_KEY }],
      ['an agent.env without a key', { agentEnv: 'AWS_REGION=us-east-1\n' }],
      ['an agent.env with a line that is none', { agentEnv: 'a key alone\n' }],
      ['an agent.env others can read', {}, open('agent.env')],
      ['an id that is none', { config: discordConfig({ discord: { ...SECTION, channelId: 'general' } }) }],
      [
        'a project that is not there',
        { config: discordConfig({ projects: { scratch: { path: '~/gone' } } }) },
      ],
      ['no daemon', {}],
      ['a daemon whose start failed', { daemon: health({ state: 'failed' }) }],
    ];
    for (const [what, options, change] of wrong) {
      const machine = fixture(options);
      change?.(machine);
      const report = await runDoctor(machine.deps);
      const troubled = report.checks.filter((result) => result.status === 'fail' || result.status === 'warn');
      assert.ok(troubled.length > 0, `${what}: something is said to be wrong`);
      for (const result of troubled) {
        assert.doesNotMatch(`${result.detail} ${result.hint}`, /\binit\b/, `${what}: ${result.id}`);
      }
    }
  });
});

// ----------------------------------------------------------------------------- the daemon

describe('the health check on a machine of Discord', () => {
  it('names Discord where it speaks of the connection of the daemon', async () => {
    const connected = await check(healthy(), 'health');
    assert.deepEqual(
      [connected.status, connected.detail],
      ['ok', `Discord에 연결되어 있습니다 (pid ${PID}, 버전 0.1.0+abc1234).`],
    );
    const disconnected = await check(healthy({ daemon: health({ state: 'disconnected' }) }), 'health');
    assert.deepEqual(
      [disconnected.status, disconnected.detail, disconnected.hint],
      [
        'warn',
        '데몬이 Discord와 연결이 끊긴 상태입니다.',
        '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.',
      ],
    );
  });

  it('says of every other state what it says on a machine of Slack', async () => {
    for (const state of ['starting', 'stopping', 'failed'] as const) {
      const ofDiscord = await check(healthy({ daemon: health({ state }) }), 'health');
      const ofSlack = await check(
        healthy({ config: slackConfig(), slackEnv: SLACK_ENV, daemon: health({ state }) }),
        'health',
      );
      assert.deepEqual(ofDiscord, ofSlack, state);
    }
  });
});

describe('the form a deploy runs, on a machine of Discord', () => {
  /** What the two checks of the daemon that runs now say in that form. */
  const LEFT_OUT = '배포 전 점검에서는 건너뜁니다.';

  it('passes: the two checks of the daemon are left out, every other row of the machine runs, and nothing is asked of Slack or about the daemon', async () => {
    const machine = healthy({ deps: { fit: true } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(statuses(report), {
      ...Object.fromEntries(ROWS.map((id) => [id, 'ok'])),
      service: 'skip',
      health: 'skip',
    });
    for (const id of ['service', 'health']) assert.equal(resultOf(report, id).detail, LEFT_OUT);
    assert.equal(report.ok, true);
    assert.deepEqual(
      machine.asked.filter((line) => /^(?:service|alive|program|slack)\b/.test(line)),
      [],
    );
  });

  it('passes on a machine without a daemon, without slack.env and without the network, as a new release finds it', async () => {
    const machine = fixture({ deps: { fit: true, slack: undefined, live: undefined, service: undefined } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((result) => result.status === 'fail')));
    assert.deepEqual(
      Object.entries(statuses(report)).filter(([, status]) => status !== 'ok'),
      [
        ['service', 'skip'],
        ['health', 'skip'],
        ['live.claude', 'skip'],
      ],
    );
  });

  it('still fails for what is wrong with the machine: its discord.env, its configuration', async () => {
    const wrong: readonly (readonly [id: string, FixtureOptions])[] = [
      ['secrets.discord', { discordEnv: null }],
      ['secrets.discord', { discordEnv: 'DISCORD_BOT_TOKEN=\n' }],
      ['config', { config: discordConfig({ discord: { ...SECTION, guildId: 'x' } }) }],
    ];
    for (const [id, options] of wrong) {
      const report = await runDoctor(fixture({ ...options, deps: { fit: true } }).deps);
      assert.equal(report.ok, false, id);
      assert.equal(resultOf(report, id).status, 'fail', id);
    }
  });
});

// ----------------------------------------------------------------------------- where the two reports part

describe('the rows of a chat service', () => {
  it('are those of Slack for a machine whose configuration names Slack, whatever lies beside its slack.env', async () => {
    const plain = await runDoctor(
      healthy({ config: slackConfig(), slackEnv: SLACK_ENV, discordEnv: null }).deps,
    );
    assert.deepEqual(ids(plain), ROWS_OF_SLACK);
    assert.equal(plain.ok, true, JSON.stringify(plain.checks.filter((result) => result.status === 'fail')));
    for (const discordEnv of [DISCORD_ENV, 'neither a key nor a value\n']) {
      const beside = await runDoctor(
        healthy({ config: slackConfig(), slackEnv: SLACK_ENV, discordEnv }).deps,
      );
      assert.deepEqual(beside.checks, plain.checks, 'a discord.env is nothing to a machine of Slack');
    }
    assert.doesNotMatch(everythingSaid(plain), /discord/i);
  });

  it('are those of Slack where the file does not say which chat service the machine has: no file, no JSON, both sections, neither', async () => {
    const unsaid: readonly (readonly [what: string, config: unknown])[] = [
      ['no file', null],
      ['what is no JSON', '{ "discord": '],
      ['both sections', { ...discordConfig(), slack: { teamId: 'T0000000042', ownerUserId: 'U0000000042' } }],
      ['neither section', shared()],
      ['a list', [discordConfig()]],
    ];
    for (const [what, config] of unsaid) {
      const report = await runDoctor(healthy({ config, slackEnv: SLACK_ENV }).deps);
      assert.deepEqual(ids(report), ROWS_OF_SLACK, what);
      assert.equal(resultOf(report, 'config').status, 'fail', what);
      assert.equal(resultOf(report, 'secrets.slack').status, 'ok', what);
      assert.equal(
        resultOf(report, 'health').detail,
        `Slack에 연결되어 있습니다 (pid ${PID}, 버전 0.1.0+abc1234).`,
        what,
      );
    }
    // The configuration that holds both sections, or neither, is told so, by the names of the two.
    const both = await check(
      healthy({ config: { ...discordConfig(), slack: {} }, slackEnv: SLACK_ENV }),
      'config',
    );
    assert.match(
      both.detail ?? '',
      /\(config\): must hold the section of one chat service, "slack" or "discord", and holds both/,
    );
    const neither = await check(healthy({ config: shared(), slackEnv: SLACK_ENV }), 'config');
    assert.match(neither.detail ?? '', /"slack" or "discord", and holds neither/);
  });
});

// ----------------------------------------------------------------------------- why the daemon is not connected

describe('the health check, where the record of the daemon says why it is not connected', () => {
  type Why = NonNullable<Health['why']>;
  type Service = { loaded: boolean; running?: boolean; pid?: number; lastExitCode?: number };

  const RUNS: Service = { loaded: true, running: true, pid: PID };
  const STOPPED: Service = { loaded: true, running: false, lastExitCode: 1 };
  const NOT_LOADED: Service = { loaded: false };

  /** The time a daemon that waits for session starts waits until, as its record holds it. */
  const UNTIL = '2026-01-01T00:05:00.000Z';

  const STARTING = '데몬이 시작하는 중입니다.';
  const DISCONNECTED = '데몬이 Discord와 연결이 끊긴 상태입니다.';
  const UNREACHABLE = 'Discord에 연결하지 못해 계속 다시 시도하고 있습니다.';
  const KEEPS_TRYING = '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.';
  const AFTER_THAT_TIME = '그 시각이 지난 뒤 다시 실행해 주세요.';
  const LOGS = '~/.local/state/slack-agent-bridge/logs 디렉터리의 로그를 확인해 주세요.';

  /** What the check says of few session starts: until when the daemon waits, in the time `shown`. */
  const fewStarts = (shown: string): string =>
    `Discord가 하루에 허용하는 세션 시작 횟수가 얼마 남지 않아 ${shown}까지 기다렸다가 연결합니다.`;

  /**
   * A machine of Discord whose daemon lives and wrote this record, under this service; null for
   * a run that was given no service.
   */
  const recorded = (
    record: Partial<Health>,
    service: Service | null = RUNS,
    options: FixtureOptions = {},
  ): Fixture =>
    fixture({
      ...options,
      daemon: health(record),
      deps: { service: service === null ? undefined : { status: async () => service as never } },
    });

  /** The time the detail of a result names, as the date and the time of day it is written in. */
  function timeIn(detail: string | undefined): string {
    const found = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.exec(detail ?? '');
    assert.ok(found !== null, `the detail names no time: ${detail}`);
    return found[0];
  }

  it('says beside the word that the daemon is starting that few session starts are left and until when it waits, in the time of this machine', async () => {
    const result = await check(
      recorded({ state: 'starting', why: { kind: 'session_starts', until: UNTIL } }),
      'health',
    );
    const shown = timeIn(result.detail);
    assert.deepEqual(result, {
      id: 'health',
      title: '데몬 상태',
      status: 'warn',
      detail: `${STARTING} ${fewStarts(shown)}`,
      hint: AFTER_THAT_TIME,
    });
    // Read as a time of this machine, what is shown is the time of the record.
    const [year, month, day, hour, minute, second] = shown.split(/\D/).map(Number);
    assert.equal(
      new Date(year ?? 0, (month ?? 0) - 1, day, hour, minute, second).getTime(),
      Date.parse(UNTIL),
    );
  });

  it('shows that time as the clock of the machine shows it, wherever the machine stands', async () => {
    const zones: readonly (readonly [zone: string, shown: string])[] = [
      ['Asia/Seoul', '2026-01-01 09:05:00'],
      ['America/New_York', '2025-12-31 19:05:00'],
      ['UTC', '2026-01-01 00:05:00'],
    ];
    const before = process.env.TZ;
    try {
      for (const [zone, shown] of zones) {
        process.env.TZ = zone;
        const result = await check(
          recorded({ state: 'starting', why: { kind: 'session_starts', until: UNTIL } }),
          'health',
        );
        assert.equal(result.detail, `${STARTING} ${fewStarts(shown)}`, zone);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('says beside it that Discord cannot be reached and that the daemon keeps trying', async () => {
    const result = await check(recorded({ state: 'starting', why: { kind: 'unreachable' } }), 'health');
    assert.deepEqual(
      [result.status, result.detail, result.hint],
      ['warn', `${STARTING} ${UNREACHABLE}`, KEEPS_TRYING],
    );
  });

  it('says the same beside the word that the daemon is disconnected', async () => {
    const waiting = await check(
      recorded({ state: 'disconnected', why: { kind: 'session_starts', until: UNTIL } }),
      'health',
    );
    assert.deepEqual(
      [waiting.status, waiting.detail, waiting.hint],
      ['warn', `${DISCONNECTED} ${fewStarts(timeIn(waiting.detail))}`, AFTER_THAT_TIME],
    );
    const unreachable = await check(
      recorded({ state: 'disconnected', why: { kind: 'unreachable' } }),
      'health',
    );
    assert.deepEqual(
      [unreachable.status, unreachable.detail, unreachable.hint],
      ['warn', `${DISCONNECTED} ${UNREACHABLE}`, KEEPS_TRYING],
    );
  });

  it('says that the daemon waits, and names no time, where the record holds none it can read', async () => {
    for (const until of ['soon', 'T', '2026-13-45T99:99:99.000Z']) {
      const result = await check(
        recorded({ state: 'starting', why: { kind: 'session_starts', until } }),
        'health',
      );
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        [
          'warn',
          `${STARTING} Discord가 하루에 허용하는 세션 시작 횟수가 얼마 남지 않아 기다렸다가 연결합니다.`,
          '잠시 뒤 다시 실행해 주세요.',
        ],
        until,
      );
    }
  });

  /** The secrets file of the machine, as a hint names it. */
  const TOKEN_FILE = '~/.config/slack-agent-bridge/discord.env';
  const THEN_IT_CONNECTS = '고친 뒤 데몬이 다시 시작되면 연결됩니다.';

  /** Each reason for which the connection of Discord ends for good: what the check says happened, and what to do. */
  const ENDED: readonly (readonly [reason: string, detail: string, hint: string])[] = [
    [
      'token_refused',
      'Discord가 봇 토큰을 거부해 데몬이 멈췄습니다.',
      `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. ${THEN_IT_CONNECTS}`,
    ],
    [
      'intents_not_allowed',
      'Discord가 봇이 요청한 인텐트를 허용하지 않아 데몬이 멈췄습니다.',
      `Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. ${THEN_IT_CONNECTS}`,
    ],
    [
      'close_code',
      'Discord가 다시 연결할 수 없다는 코드로 연결을 닫아 데몬이 멈췄습니다.',
      '브리지를 새 버전으로 업데이트해 주세요. Discord가 이 버전의 연결 방식을 더는 받지 않습니다.',
    ],
    [
      'no_token',
      '봇 토큰을 Discord에 보낼 수 없어 데몬이 멈췄습니다.',
      `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN 값을 확인해 주세요. ${THEN_IT_CONNECTS}`,
    ],
    [
      'no_identity',
      'Discord가 봇이 누구인지 알려 주지 않아 데몬이 멈췄습니다.',
      '데몬을 다시 시작해 주세요. 같은 이유로 또 멈추면 브리지를 새 버전으로 업데이트해야 합니다.',
    ],
  ];

  it('says of a daemon whose connection ended for good that it stopped and why, and what to do about that reason, in the place of its words about a start that failed', async () => {
    for (const [reason, detail, hint] of ENDED) {
      for (const [service, status] of [
        [RUNS, 'fail'],
        [STOPPED, 'warn'],
        [NOT_LOADED, 'warn'],
        [null, 'warn'],
      ] as const) {
        const result = await check(
          recorded({ state: 'failed', why: { kind: 'ended', reason } }, service),
          'health',
        );
        assert.deepEqual(
          result,
          { id: 'health', title: '데몬 상태', status, detail, hint },
          `${reason} ${JSON.stringify(service)}`,
        );
        // A daemon that stopped over it does not connect again by itself, and no word says that it does.
        assert.doesNotMatch(`${result.detail} ${result.hint}`, /스스로|시작하지 못했다고|마지막 시작/);
      }
    }
  });

  it('says so whether or not the process of the record still lives: the record says that the daemon failed', async () => {
    const [reason, detail, hint] = ENDED[0] ?? ['', '', ''];
    for (const alive of [true, false]) {
      const machine = recorded({ state: 'failed', why: { kind: 'ended', reason } });
      machine.deps.isAlive = () => alive;
      const result = await check(machine, 'health');
      assert.deepEqual([result.status, result.detail, result.hint], ['fail', detail, hint], String(alive));
    }
  });

  it('names a reason it has no words for by its word where that is a plain one, and points to the log', async () => {
    const rows: readonly (readonly [reason: string, detail: string])[] = [
      [
        'a_reason_of_a_later_release',
        'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다 (a_reason_of_a_later_release).',
      ],
      ['a reason of a later release', 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
      ['Token_Refused', 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
      [OWNER, 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
      [`ended_for_${OWNER}`, 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
      [`x${'y'.repeat(40)}`, 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
      ['toString', 'Discord와 연결이 완전히 끝나 데몬이 멈췄습니다.'],
    ];
    for (const [reason, detail] of rows) {
      const report = await runDoctor(recorded({ state: 'failed', why: { kind: 'ended', reason } }).deps);
      const result = resultOf(report, 'health');
      assert.deepEqual([result.status, result.detail, result.hint], ['fail', detail, LOGS], reason);
      assert.doesNotMatch(everythingSaid(report), /\d{17,}/, 'no id of Discord is in a result');
    }
  });

  it('says nothing of a reason beside a state it does not belong to: the row is the one of a record without it', async () => {
    const waits: readonly Why[] = [{ kind: 'session_starts', until: UNTIL }, { kind: 'unreachable' }];
    const ended: Why = { kind: 'ended', reason: 'token_refused' };
    const rows: readonly (readonly [Health['state'], readonly Why[]])[] = [
      ['connected', [...waits, ended]],
      ['stopping', [...waits, ended]],
      ['starting', [ended]],
      ['disconnected', [ended]],
      ['failed', waits],
    ];
    for (const [state, reasons] of rows) {
      for (const service of [RUNS, NOT_LOADED]) {
        const plain = await check(recorded({ state }, service), 'health');
        for (const why of reasons) {
          const result = await check(recorded({ state, why }, service), 'health');
          assert.deepEqual(result, plain, `${state} ${JSON.stringify(why)}`);
        }
      }
    }
  });

  it('says that the daemon is not running, and nothing of what it waited for, once its process is gone', async () => {
    for (const why of [{ kind: 'session_starts', until: UNTIL }, { kind: 'unreachable' }] as const) {
      const machine = recorded({ state: 'starting', why });
      machine.deps.isAlive = () => false;
      const result = await check(machine, 'health');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', `상태를 기록한 데몬(pid ${PID})이 실행 중이 아닙니다.`, LOGS],
      );
    }
  });

  it('prints the row as one line with what to do below it, as every row', async () => {
    const report = await runDoctor(recorded({ state: 'starting', why: { kind: 'unreachable' } }).deps);
    assert.ok(
      formatReport(report).includes(`\n⚠ 데몬 상태: ${STARTING} ${UNREACHABLE}\n  ${KEEPS_TRYING}\n`),
      formatReport(report),
    );
    const failed = await runDoctor(
      recorded({ state: 'failed', why: { kind: 'ended', reason: 'close_code' } }).deps,
    );
    assert.ok(
      formatReport(failed).includes(`\n✖ 데몬 상태: ${ENDED[2]?.[1]}\n  ${ENDED[2]?.[2]}\n`),
      formatReport(failed),
    );
    assert.equal(failed.ok, false);
  });

  it('names the chat service of the machine in these words as well, and has the words about a reason of Discord for a machine of Discord alone', async () => {
    const ofSlack = (record: Partial<Health>): Fixture =>
      recorded(record, RUNS, { config: slackConfig(), slackEnv: SLACK_ENV });
    const unreachable = await check(ofSlack({ state: 'starting', why: { kind: 'unreachable' } }), 'health');
    assert.deepEqual(
      [unreachable.status, unreachable.detail, unreachable.hint],
      ['warn', `${STARTING} Slack에 연결하지 못해 계속 다시 시도하고 있습니다.`, KEEPS_TRYING],
    );
    const ended = await check(
      ofSlack({ state: 'failed', why: { kind: 'ended', reason: 'token_refused' } }),
      'health',
    );
    assert.deepEqual(
      [ended.status, ended.detail, ended.hint],
      ['fail', 'Slack과 연결이 완전히 끝나 데몬이 멈췄습니다 (token_refused).', LOGS],
    );
  });
});
