/**
 * `doctor` on a machine whose configuration names Discord: which rows its report has, what the
 * row of `discord.env` says, what the four rows say that ask Discord (the bot, the machine
 * channel, the session starts and the clock) and when they ask nothing, that nothing is asked of
 * Slack and nothing said of it, that no hint names `init`, and that the form a deploy runs
 * passes there and asks nobody. What the report of a machine of Slack says is held by
 * `test/unit/doctor.test.ts`; the tests under "the rows of a chat service" hold where the two
 * reports part. The questions themselves are held by `test/unit/discord-check.test.ts`.
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type {
  ApplicationAnswer,
  BotAnswer,
  ChannelAnswer,
  SessionStartsAnswer,
} from '../../src/adapters/discord-check.ts';
import { SESSION_START_PACE, sessionStartWait } from '../../src/adapters/discord-gateway-state.ts';
import { isSendableToken } from '../../src/adapters/discord-rest-shape.ts';
import type { DiscordRefusalReason } from '../../src/chat.ts';
import { HEALTH_TIMEOUT_MS } from '../../src/deploy.ts';
import {
  type CheckResult,
  type CheckStatus,
  CLOCK_FAIL_MS,
  CLOCK_WARN_MS,
  type DoctorDeps,
  type DoctorReport,
  formatReport,
  runDoctor,
  SESSION_STARTS_FAIL,
  SESSION_STARTS_WARN,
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

/** The user of the bot, another application, another server and another person, as Discord may name them. */
const BOT_USER = '100000000000000305';
const OTHER_APPLICATION = '100000000000000306';
const OTHER_SERVER = '100000000000000307';
const SOMEBODY_ELSE = '100000000000000308';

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
  'discord.bot',
  'discord.channel',
  'discord.starts',
  'discord.clock',
  'live.claude',
];

/** The rows of a machine of Discord that ask Discord, in the order of the table. */
const ASKING: readonly string[] = ['discord.bot', 'discord.channel', 'discord.starts', 'discord.clock'];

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

/** When the limit of session starts resets, as an answer of Discord names it on the clock of this machine. */
const RESETS_AT = Date.UTC(2026, 0, 1, 0, 5, 0);

type Yes<Answer> = Extract<Answer, { ok: true }>;

/** What Discord says of a machine on which all is in place: its clock is the one of this machine. */
const botAnswer = (fields: Partial<Yes<BotAnswer>> = {}): BotAnswer => ({
  ok: true,
  botUserId: BOT_USER,
  clockSkewMs: 0,
  ...fields,
});
const applicationAnswer = (fields: Partial<Yes<ApplicationAnswer>> = {}): ApplicationAnswer => ({
  ok: true,
  applicationId: APPLICATION,
  messageContent: true,
  interactionsEndpoint: false,
  publicBot: false,
  requiresCodeGrant: false,
  ownedByTeam: false,
  ownerUserId: OWNER,
  clockSkewMs: 0,
  ...fields,
});
const channelAnswer = (fields: Partial<Yes<ChannelAnswer>> = {}): ChannelAnswer => ({
  ok: true,
  channelId: MACHINE_CHANNEL,
  text: true,
  guildId: SERVER,
  clockSkewMs: 0,
  ...fields,
});
const startsAnswer = (fields: Partial<Yes<SessionStartsAnswer>> = {}): SessionStartsAnswer => ({
  ok: true,
  remaining: 998,
  total: 1000,
  resetAfterMs: 300_000,
  resetsAt: RESETS_AT,
  clockSkewMs: 0,
  ...fields,
});

/** What each question to Discord is answered with; a question the test names no answer for is answered with a yes. */
type Answers = { bot?: unknown; application?: unknown; channel?: unknown; starts?: unknown };

/**
 * Discord as a run is given it, with fixed answers. `asked` gets a line for each question, with
 * what it was asked with: the token, and the channel.
 */
const discordOf = (answers: Answers = {}, asked: string[] = []): NonNullable<DoctorDeps['discord']> => {
  const answer = (key: keyof Answers, yes: unknown): unknown => (key in answers ? answers[key] : yes);
  return {
    askBot: async (token) => {
      asked.push(`discord bot ${token}`);
      return answer('bot', botAnswer()) as never;
    },
    askApplication: async (token) => {
      asked.push(`discord application ${token}`);
      return answer('application', applicationAnswer()) as never;
    },
    askChannel: async (token, channelId) => {
      asked.push(`discord channel ${token} ${channelId}`);
      return answer('channel', channelAnswer()) as never;
    },
    askSessionStarts: async (token) => {
      asked.push(`discord starts ${token}`);
      return answer('starts', startsAnswer()) as never;
    },
  };
};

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
    discord: discordOf({}, asked),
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
    const apart = ['secrets.discord', 'secrets.slack', 'slack.bot', 'slack.app', 'health', ...ASKING];
    const others = (report: DoctorReport): CheckResult[] =>
      report.checks.filter((result) => !apart.includes(result.id));
    assert.deepEqual(others(ofDiscord), others(ofSlack));
    assert.equal(others(ofDiscord).length, ROWS.length - 2 - ASKING.length);
  });

  it('asks nothing of Slack, although the run could, and says nothing of Slack', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('slack')),
      [],
    );
    assert.doesNotMatch(everythingSaid(report), /slack\.env|Slack|xox|workspace|워크스페이스/);
    // A run that was handed nothing to ask Slack with says the same: no row of it would have asked.
    const withoutSlack = await runDoctor(healthy({ deps: { slack: undefined } }).deps);
    assert.deepEqual(withoutSlack.checks, report.checks);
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

  it('fails when the file is missing, and says to make it, without naming init, as no hint of such a machine does', async () => {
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

  it('say of a missing agent.env to make the file, and of a key with a character nobody sees to repair its line, without naming init, which without an option sets a machine up for Slack', async () => {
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
      [
        'a token Discord refuses',
        { deps: { discord: discordOf({ bot: { ok: false, problem: 'token_refused', status: 401 } }) } },
      ],
      [
        'an application of another bot, with its switch off, an endpoint and a bot anybody may add',
        {
          deps: {
            discord: discordOf({
              application: applicationAnswer({
                applicationId: OTHER_APPLICATION,
                messageContent: false,
                interactionsEndpoint: true,
                publicBot: true,
              }),
            }),
          },
        },
      ],
      [
        'a machine channel that is none',
        { deps: { discord: discordOf({ channel: channelAnswer({ text: false, guildId: OTHER_SERVER }) }) } },
      ],
      [
        'a machine channel the bot may not see',
        { deps: { discord: discordOf({ channel: { ok: false, problem: 'not_visible', status: 403 } }) } },
      ],
      ['few session starts', { deps: { discord: discordOf({ starts: startsAnswer({ remaining: 7 }) }) } }],
      ['a clock far ahead', { deps: { discord: discordOf({ bot: botAnswer({ clockSkewMs: 60_000 }) }) } }],
      [
        'a Discord that cannot be reached',
        { deps: { discord: discordOf({ bot: { ok: false, problem: 'unreachable' } }) } },
      ],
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

  it('passes: the two checks of the daemon and the four that ask Discord are left out, every other row of the machine runs, and nothing is asked of Slack, of Discord or about the daemon', async () => {
    const machine = healthy({ deps: { fit: true } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(statuses(report), {
      ...Object.fromEntries(ROWS.map((id) => [id, 'ok'])),
      service: 'skip',
      health: 'skip',
      ...Object.fromEntries(ASKING.map((id) => [id, 'skip'])),
    });
    for (const id of ['service', 'health', ...ASKING]) assert.equal(resultOf(report, id).detail, LEFT_OUT);
    assert.equal(report.ok, true);
    assert.deepEqual(
      machine.asked.filter((line) => /^(?:service|alive|program|slack|discord)\b/.test(line)),
      [],
    );
  });

  it('passes on a machine without a daemon, without slack.env and without the network, as a new release finds it', async () => {
    const machine = fixture({
      deps: { fit: true, slack: undefined, discord: undefined, live: undefined, service: undefined },
    });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((result) => result.status === 'fail')));
    assert.deepEqual(
      Object.entries(statuses(report)).filter(([, status]) => status !== 'ok'),
      [['service', 'skip'], ['health', 'skip'], ...ASKING.map((id) => [id, 'skip']), ['live.claude', 'skip']],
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
      const machine = healthy({ config: slackConfig(), slackEnv: SLACK_ENV, discordEnv });
      const beside = await runDoctor(machine.deps);
      assert.deepEqual(beside.checks, plain.checks, 'a discord.env is nothing to a machine of Slack');
      assert.deepEqual(
        machine.asked.filter((line) => line.startsWith('discord')),
        [],
        'nothing is asked of Discord on a machine of Slack, although the run could',
      );
    }
    assert.doesNotMatch(everythingSaid(plain), /discord/i);
    // A run that was handed nothing to ask Discord with says the same of such a machine.
    const without = await runDoctor(
      healthy({ config: slackConfig(), slackEnv: SLACK_ENV, discordEnv: null, deps: { discord: undefined } })
        .deps,
    );
    assert.deepEqual(without.checks, plain.checks);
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

  /** What the check says of a start that failed, beside a service that runs and beside any other. */
  const START_FAILED = '데몬이 시작하지 못했다고 기록했습니다';
  const LAST_START_FAILED = '데몬의 마지막 시작이 실패했습니다';

  /** The configuration of the machine, as a hint names it. */
  const CONFIG_FILE = '~/.config/slack-agent-bridge/config.json';
  const AGAIN_OR_UPDATE =
    '데몬을 다시 시작해 주세요. 같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.';

  /**
   * Each reason for which the connection of Discord refuses a start: what the check says is
   * wrong, and what to do. A reason the connection gets and this table does not is an error of
   * the type checker.
   */
  const REFUSED: Readonly<Record<DiscordRefusalReason, readonly [why: string, hint: string]>> = {
    token_refused: [
      'Discord가 봇 토큰을 거부했습니다.',
      `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. ${THEN_IT_CONNECTS}`,
    ],
    no_token: [
      'Discord에 보낼 수 있는 봇 토큰이 없습니다.',
      `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN 값을 확인해 주세요. ${THEN_IT_CONNECTS}`,
    ],
    no_bot: ['Discord가 봇이 누구인지 알려 주지 않았습니다.', AGAIN_OR_UPDATE],
    no_application: ['Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다.', AGAIN_OR_UPDATE],
    message_content_off: [
      '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
      `Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. ${THEN_IT_CONNECTS}`,
    ],
    no_machine_channel: [
      '설정에 적힌 머신 채널이 설정에 적힌 서버의 텍스트 채널이 아니거나 봇이 볼 수 없는 채널입니다.',
      `${CONFIG_FILE} 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. ${THEN_IT_CONNECTS}`,
    ],
    other_bot: [
      '게이트웨이가 알려 준 봇이나 애플리케이션이 HTTP API가 알려 준 것과 다릅니다.',
      '데몬을 다시 시작해 주세요. 시작하는 동안 토큰이 바뀌었습니다.',
    ],
    other_application: [
      '봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다.',
      `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN과 ${CONFIG_FILE} 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. ${THEN_IT_CONNECTS}`,
    ],
  };

  /** The sentence a record of a refused start holds: English, and never what the check prints. */
  const SENTENCE = 'Discord refused the bot token: give the bridge a valid one';

  const refused = (reason: string, sentence = SENTENCE): Partial<Health> => ({
    state: 'failed',
    why: { kind: 'refused', reason, sentence },
  });

  it('says of a daemon whose start the connection refused what it says of every start that failed and, behind it, what is wrong, and what to do about that in the place of its pointer to the log', async () => {
    for (const [reason, [why, hint]] of Object.entries(REFUSED)) {
      for (const [service, status, first] of [
        [RUNS, 'fail', START_FAILED],
        [STOPPED, 'warn', LAST_START_FAILED],
        [NOT_LOADED, 'warn', LAST_START_FAILED],
        [null, 'warn', LAST_START_FAILED],
      ] as const) {
        const result = await check(recorded(refused(reason), service), 'health');
        assert.deepEqual(
          result,
          { id: 'health', title: '데몬 상태', status, detail: `${first}. ${why}`, hint },
          `${reason} ${JSON.stringify(service)}`,
        );
        // Such a daemon did not stop over a connection it had, and no word says that it did.
        assert.doesNotMatch(`${result.detail} ${result.hint}`, /멈췄습니다|스스로|로그를 확인/);
      }
    }
    assert.equal(Object.keys(REFUSED).length, 8);
  });

  it('says so whether or not the process of the record still lives: the record says that the start failed', async () => {
    const [why, hint] = REFUSED.message_content_off;
    for (const alive of [true, false]) {
      const machine = recorded(refused('message_content_off'));
      machine.deps.isAlive = () => alive;
      const result = await check(machine, 'health');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', `${START_FAILED}. ${why}`, hint],
        String(alive),
      );
    }
  });

  it('says it in its own words for the reason and never in the sentence of the record, whatever that sentence holds', async () => {
    const [why, hint] = REFUSED.token_refused;
    const sentences: readonly string[] = [
      SENTENCE,
      `a sentence that names ${OWNER} and holds ${DISCORD_TOKEN}`,
      'two\nlines, and a bell \u0007',
      'x'.repeat(5000),
    ];
    for (const sentence of sentences) {
      const report = await runDoctor(recorded(refused('token_refused', sentence)).deps);
      const result = resultOf(report, 'health');
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', `${START_FAILED}. ${why}`, hint],
      );
      const said = everythingSaid(report);
      assert.equal(
        said.includes(sentence.slice(0, 40)),
        false,
        'the sentence of the record is in the report',
      );
      assert.doesNotMatch(said, /\d{17,}/, 'no id of Discord is in a result');
      assert.equal(said.includes(DISCORD_TOKEN), false);
    }
  });

  it('names a reason of a refused start it has no words for by its word where that is a plain one, and points to the log', async () => {
    const rows: readonly (readonly [reason: string, detail: string])[] = [
      ['a_reason_of_a_later_release', `${START_FAILED} (a_reason_of_a_later_release).`],
      ['a reason of a later release', `${START_FAILED}.`],
      ['Token_Refused', `${START_FAILED}.`],
      [OWNER, `${START_FAILED}.`],
      [`refused_for_${OWNER}`, `${START_FAILED}.`],
      [`x${'y'.repeat(40)}`, `${START_FAILED}.`],
      ['toString', `${START_FAILED}.`],
    ];
    for (const [reason, detail] of rows) {
      const report = await runDoctor(recorded(refused(reason)).deps);
      const result = resultOf(report, 'health');
      assert.deepEqual([result.status, result.detail, result.hint], ['fail', detail, LOGS], reason);
      assert.doesNotMatch(everythingSaid(report), /\d{17,}/, 'no id of Discord is in a result');
    }
    const notRunning = await check(recorded(refused('a_reason_of_a_later_release'), NOT_LOADED), 'health');
    assert.deepEqual(
      [notRunning.status, notRunning.detail, notRunning.hint],
      ['warn', `${LAST_START_FAILED} (a_reason_of_a_later_release).`, LOGS],
    );
  });

  it('says nothing of a refused start beside a state it does not belong to: the row is the one of a record without it', async () => {
    const why: Why = { kind: 'refused', reason: 'token_refused', sentence: SENTENCE };
    for (const state of ['starting', 'connected', 'disconnected', 'stopping'] as const) {
      for (const service of [RUNS, NOT_LOADED]) {
        const plain = await check(recorded({ state }, service), 'health');
        const result = await check(recorded({ state, why }, service), 'health');
        assert.deepEqual(result, plain, state);
      }
    }
  });

  it('says of a start that failed and left no reason what it said before there were reasons', async () => {
    for (const [service, status, first] of [
      [RUNS, 'fail', START_FAILED],
      [NOT_LOADED, 'warn', LAST_START_FAILED],
    ] as const) {
      const result = await check(recorded({ state: 'failed' }, service), 'health');
      assert.deepEqual([result.status, result.detail, result.hint], [status, `${first}.`, LOGS]);
    }
  });

  it('prints the row of a refused start as one line with what to do below it, and has its words about a reason of Discord for a machine of Discord alone', async () => {
    const [why, hint] = REFUSED.no_machine_channel;
    const report = await runDoctor(recorded(refused('no_machine_channel')).deps);
    assert.ok(
      formatReport(report).includes(`\n✖ 데몬 상태: ${START_FAILED}. ${why}\n  ${hint}\n`),
      formatReport(report),
    );
    assert.equal(report.ok, false);

    const ofSlack = await check(
      recorded(refused('token_refused'), RUNS, { config: slackConfig(), slackEnv: SLACK_ENV }),
      'health',
    );
    assert.deepEqual(
      [ofSlack.status, ofSlack.detail, ofSlack.hint],
      ['fail', `${START_FAILED} (token_refused).`, LOGS],
    );
  });
});

// ----------------------------------------------------------------------------- the rows that ask Discord

/** The files of the machine, as a hint names them. */
const TOKEN_FILE_SHOWN = '~/.config/slack-agent-bridge/discord.env';
const CONFIG_FILE_SHOWN = '~/.config/slack-agent-bridge/config.json';

/** What a row says when Discord gave no answer, and what to do then. */
const NO_ANSWER = 'Discord에서 쓸 수 있는 답을 받지 못했습니다';
const CHECK_NETWORK = '네트워크 연결을 확인하고 다시 실행해 주세요.';
const TOO_MANY = 'Discord가 요청이 너무 많다며 답해 주지 않았습니다';
const A_MOMENT_LATER = '잠시 뒤 다시 실행해 주세요.';

/** What a row says of a token Discord refuses, and of one that cannot be sent. */
const TOKEN_REFUSED = 'Discord가 봇 토큰을 거부했습니다.';
const NEW_TOKEN = `${TOKEN_FILE_SHOWN} 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다.`;
const NO_TOKEN_TO_SEND = 'Discord에 보낼 수 있는 봇 토큰이 없습니다.';
const CHECK_TOKEN = `${TOKEN_FILE_SHOWN} 파일의 DISCORD_BOT_TOKEN 값을 확인해 주세요.`;

/** What to do about an answer of Discord the bridge does not read. */
const AGAIN_OR_NEWER = '다시 실행해 주세요. 같은 답이 이어지면 브리지를 새 버전으로 업데이트해야 합니다.';

/** What a check says that could not be run: the name of the error, never its message. */
const NOT_RUN = '검사를 실행하지 못했습니다 (TypeError).';

/** A refusal of Discord as the questions hand it on. */
type Refusal = { ok: false; problem: string; status?: unknown; code?: unknown };

/**
 * What every row says of an answer that is no yes and no word about its own question: the
 * refusal, what the row says, and what to do. `notSaid` stands where the row has words of its own.
 */
const refusals = (
  notSaid: string,
): readonly (readonly [refusal: Refusal, detail: string, hint: string])[] => [
  [{ ok: false, problem: 'unreachable' }, `${NO_ANSWER}.`, CHECK_NETWORK],
  [{ ok: false, problem: 'unreachable', status: 502 }, `${NO_ANSWER} (HTTP 502).`, CHECK_NETWORK],
  [
    { ok: false, problem: 'unreachable', status: 403, code: 40333 },
    `${NO_ANSWER} (HTTP 403, 코드 40333).`,
    CHECK_NETWORK,
  ],
  // Too many requests say nothing about the token or the network: the owner is told to wait.
  [{ ok: false, problem: 'unreachable', status: 429 }, `${TOO_MANY} (HTTP 429).`, A_MOMENT_LATER],
  [
    { ok: false, problem: 'unreachable', status: 429, code: 20016 },
    `${TOO_MANY} (HTTP 429, 코드 20016).`,
    A_MOMENT_LATER,
  ],
  [{ ok: false, problem: 'token_refused', status: 401 }, TOKEN_REFUSED, NEW_TOKEN],
  [{ ok: false, problem: 'token_refused', status: 403, code: 50014 }, TOKEN_REFUSED, NEW_TOKEN],
  [{ ok: false, problem: 'no_token' }, NO_TOKEN_TO_SEND, CHECK_TOKEN],
  [
    { ok: false, problem: 'refused', status: 403, code: 50001 },
    `${notSaid} (HTTP 403, 코드 50001).`,
    AGAIN_OR_NEWER,
  ],
  [{ ok: false, problem: 'refused', status: 400 }, `${notSaid} (HTTP 400).`, AGAIN_OR_NEWER],
  [{ ok: false, problem: 'refused' }, `${notSaid}.`, AGAIN_OR_NEWER],
];

/** What is no answer of Discord at all. */
const NO_ANSWERS: readonly unknown[] = [
  undefined,
  null,
  'ok',
  7,
  [],
  {},
  { ok: false },
  { ok: false, problem: 'tired' },
  { ok: false, problem: ['refused'] },
  { ok: 'true' },
  { ok: 1 },
];

describe('the rows that ask Discord', () => {
  const NOT_ASKED = '네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.';
  const LEFT_OUT = '배포 전 점검에서는 건너뜁니다.';
  const NO_USABLE_TOKEN = 'discord.env의 토큰을 쓸 수 없어 건너뜁니다.';
  const NO_CONFIGURATION = '설정 파일을 읽지 못해 건너뜁니다.';

  const askedOfDiscord = (machine: Fixture): string[] =>
    machine.asked.filter((line) => line.startsWith('discord'));

  it('ask who the bot is, which application it belongs to, what the machine channel is and how many session starts are left: each once, in that order, with the token of discord.env and the channel of the configuration', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assert.deepEqual(askedOfDiscord(machine), [
      `discord bot ${DISCORD_TOKEN}`,
      `discord application ${DISCORD_TOKEN}`,
      `discord channel ${DISCORD_TOKEN} ${MACHINE_CHANNEL}`,
      `discord starts ${DISCORD_TOKEN}`,
    ]);
    assert.deepEqual(
      ASKING.map((id) => resultOf(report, id)),
      [
        {
          id: 'discord.bot',
          title: 'Discord 봇',
          status: 'ok',
          detail: '봇 토큰과 애플리케이션 설정을 확인했습니다.',
        },
        {
          id: 'discord.channel',
          title: 'Discord 머신 채널',
          status: 'ok',
          detail: '설정에 적힌 서버의 텍스트 채널이고 봇이 볼 수 있습니다.',
        },
        {
          id: 'discord.starts',
          title: 'Discord 세션 시작 횟수',
          status: 'ok',
          detail: 'Discord가 하루에 허용하는 세션 시작 1000번 중 998번이 남았습니다.',
        },
        {
          id: 'discord.clock',
          title: '머신 시계',
          status: 'ok',
          detail: '이 머신의 시계가 Discord의 시계와 맞습니다.',
        },
      ],
    );
  });

  it('stand where a machine of Slack has its two rows that ask Slack: behind the row of the daemon and in front of the real turn', async () => {
    const report = await runDoctor(healthy().deps);
    const at = ids(report).indexOf('discord.bot');
    assert.deepEqual(ids(report).slice(at - 1, at + ASKING.length + 1), ['health', ...ASKING, 'live.claude']);
    assert.equal(at, ROWS_OF_SLACK.indexOf('slack.bot'));
  });

  it('are skipped in a run that must not use the network, say so, and fail nothing', async () => {
    const machine = healthy({ deps: { discord: undefined } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    for (const id of ASKING) {
      const result = resultOf(report, id);
      assert.deepEqual(result, { id, title: result.title, status: 'skip', detail: NOT_ASKED });
    }
    assert.equal(report.ok, true);
    // Every other row is what it is in a run that asks.
    const others = (of: DoctorReport): CheckResult[] =>
      of.checks.filter((result) => !ASKING.includes(result.id));
    assert.deepEqual(others(report), others(await runDoctor(healthy().deps)));
  });

  it('are skipped in the form a deploy runs, whether or not the run could ask: nothing is asked of Discord there', async () => {
    for (const discord of [discordOf(), undefined]) {
      const machine = healthy({ deps: { fit: true, discord } });
      const report = await runDoctor(machine.deps);
      for (const id of ASKING) {
        const result = resultOf(report, id);
        assert.deepEqual(result, { id, title: result.title, status: 'skip', detail: LEFT_OUT });
      }
      assert.equal(report.ok, true);
      assert.deepEqual(askedOfDiscord(machine), []);
    }
    // A machine whose bot Discord refuses fits a release all the same: the daemon is not what is deployed.
    const refused = { ok: false, problem: 'token_refused', status: 401 };
    const broken = (fit: boolean): Fixture =>
      healthy({
        deps: {
          ...(fit ? { fit } : {}),
          discord: discordOf({ bot: refused, application: refused, channel: refused, starts: refused }),
        },
      });
    assert.equal((await runDoctor(broken(false).deps)).ok, false);
    assert.equal((await runDoctor(broken(true).deps)).ok, true);
  });

  it('are that form only for a plain true', async () => {
    const plain = await runDoctor(healthy().deps);
    for (const fit of [false, null, 'true', 1, {}, []]) {
      const report = await runDoctor(healthy({ deps: { fit: fit as boolean } }).deps);
      assert.deepEqual(
        ASKING.map((id) => resultOf(report, id)),
        ASKING.map((id) => resultOf(plain, id)),
        JSON.stringify(fit),
      );
    }
  });

  it('are skipped when discord.env holds no token the daemon would send, and nothing is asked', async () => {
    for (const discordEnv of [null, '# nothing here\n', `DISCORD_BOT_TOKEN="${DISCORD_TOKEN} "\n`]) {
      const machine = healthy({ discordEnv });
      const report = await runDoctor(machine.deps);
      assert.equal(resultOf(report, 'secrets.discord').status, 'fail');
      for (const id of ASKING) {
        const result = resultOf(report, id);
        assert.deepEqual(result, { id, title: result.title, status: 'skip', detail: NO_USABLE_TOKEN });
      }
      assert.deepEqual(askedOfDiscord(machine), []);
    }
  });

  it('say why they are skipped: first for what the run was not given, then for what was not found', async () => {
    const offline = await check(healthy({ discordEnv: null, deps: { discord: undefined } }), 'discord.bot');
    assert.equal(offline.detail, NOT_ASKED);
    const fit = await check(
      healthy({ discordEnv: null, deps: { discord: undefined, fit: true } }),
      'discord.bot',
    );
    assert.equal(fit.detail, LEFT_OUT);
  });

  it('ask about everything but the machine channel when the configuration breaks a rule, and say what was not compared', async () => {
    const machine = healthy({ config: discordConfig({ discord: { ...SECTION, channelId: 'general' } }) });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(askedOfDiscord(machine), [
      `discord bot ${DISCORD_TOKEN}`,
      `discord application ${DISCORD_TOKEN}`,
      `discord starts ${DISCORD_TOKEN}`,
    ]);
    assert.deepEqual(resultOf(report, 'discord.bot'), {
      id: 'discord.bot',
      title: 'Discord 봇',
      status: 'ok',
      detail:
        '봇 토큰과 애플리케이션 설정을 확인했습니다. 애플리케이션은 설정을 읽지 못해 비교하지 않았습니다.',
    });
    assert.deepEqual(resultOf(report, 'discord.channel'), {
      id: 'discord.channel',
      title: 'Discord 머신 채널',
      status: 'skip',
      detail: NO_CONFIGURATION,
    });
    assert.deepEqual(
      ['discord.starts', 'discord.clock'].map((id) => resultOf(report, id).status),
      ['ok', 'ok'],
    );
  });

  it('each say what they found, also when the others fail: one that fails stops no other', async () => {
    const machine = healthy();
    machine.deps.discord = discordOf(
      {
        application: applicationAnswer({ messageContent: false }),
        channel: { ok: false, problem: 'not_found', status: 404, code: 10003 },
        starts: startsAnswer({ remaining: 7 }),
      },
      machine.asked,
    );
    const report = await runDoctor(machine.deps);
    assert.deepEqual(
      ASKING.map((id) => resultOf(report, id).status),
      ['fail', 'fail', 'fail', 'ok'],
    );
    assert.equal(askedOfDiscord(machine).length, 4);
    assert.equal(report.ok, false);
    assert.ok(formatReport(report).endsWith('실패 3건, 경고 0건\n'));
  });

  it('fail by the name of the error when what they ask with throws, and the others run', async () => {
    const throwing = (name: 'askBot' | 'askApplication' | 'askChannel' | 'askSessionStarts'): Fixture => {
      const machine = healthy();
      machine.deps.discord = Object.assign(discordOf({}, machine.asked), {
        [name]: () => Promise.reject(new RangeError(`it quotes ${DISCORD_TOKEN} and ${OWNER}`)),
      });
      return machine;
    };
    const rows: readonly (readonly [Parameters<typeof throwing>[0], id: string])[] = [
      ['askBot', 'discord.bot'],
      ['askApplication', 'discord.bot'],
      ['askChannel', 'discord.channel'],
      ['askSessionStarts', 'discord.starts'],
    ];
    for (const [name, id] of rows) {
      const report = await runDoctor(throwing(name).deps);
      for (const row of ASKING.filter((each) => each !== 'discord.clock')) {
        const result = resultOf(report, row);
        if (row === id) {
          assert.deepEqual(
            [result.status, result.detail, result.hint],
            ['fail', '검사를 실행하지 못했습니다 (RangeError).', undefined],
            name,
          );
        } else {
          assert.equal(result.status, 'ok', `${name}: ${row}`);
        }
      }
      const said = everythingSaid(report);
      assert.equal(said.includes(DISCORD_TOKEN) || said.includes(OWNER), false, name);
    }
  });

  it('hold no id and no token in anything they say, whatever Discord answers', async () => {
    const ids_ = [BOT_USER, OTHER_APPLICATION, OTHER_SERVER, SOMEBODY_ELSE, ...IDS_OF_THE_CONFIGURATION];
    const machines: readonly Answers[] = [
      {},
      {
        bot: botAnswer({ botUserId: SOMEBODY_ELSE }),
        application: applicationAnswer({
          applicationId: OTHER_APPLICATION,
          ownerUserId: SOMEBODY_ELSE,
          messageContent: false,
          interactionsEndpoint: true,
          publicBot: true,
        }),
        channel: channelAnswer({ guildId: OTHER_SERVER, text: false }),
        starts: startsAnswer({ remaining: 3 }),
      },
      // What stands where a number belongs and is none is not shown.
      {
        bot: { ok: false, problem: 'refused', status: OWNER, code: DISCORD_TOKEN },
        channel: { ok: false, problem: 'not_visible', status: Number(OWNER), code: Number(SERVER) },
        starts: { ok: false, problem: 'unreachable', status: [OWNER], code: { code: DISCORD_TOKEN } },
      },
    ];
    for (const answers of machines) {
      const report = await runDoctor(healthy({ deps: { discord: discordOf(answers) } }).deps);
      const said = everythingSaid(report);
      for (const planted of [...ids_, DISCORD_TOKEN]) {
        assert.equal(said.includes(planted), false, `the report holds ${planted.slice(0, 6)}…`);
      }
      assert.doesNotMatch(said, /\d{8,}/, 'no long number is in a result');
    }
  });

  it('never make a run reject, whatever the run is handed to ask Discord with: what cannot be asked through fails its row', async () => {
    for (const discord of ['yes', 7, {}, [], { askBot: 'not a function' }, { askBot: null, askChannel: 7 }]) {
      const report = await runDoctor(healthy({ deps: { discord: discord as never } }).deps);
      assert.deepEqual(ids(report), ROWS, JSON.stringify(discord));
      assert.deepEqual(
        ASKING.map((id) => [resultOf(report, id).status, resultOf(report, id).detail]),
        [
          ['fail', NOT_RUN],
          ['fail', NOT_RUN],
          ['fail', NOT_RUN],
          ['skip', 'Discord의 시각을 받지 못해 시계는 비교하지 않았습니다.'],
        ],
        JSON.stringify(discord),
      );
    }
    // Nothing at all to ask with is a run that must not use the network.
    for (const discord of [undefined, null]) {
      const report = await runDoctor(healthy({ deps: { discord: discord as never } }).deps);
      assert.deepEqual(
        ASKING.map((id) => resultOf(report, id).status),
        ['skip', 'skip', 'skip', 'skip'],
      );
    }
  });

  it('hold no id Discord named in the run, also where what a later check quotes repeats it', async () => {
    // The user of the bot, an application, an owner and a server that the configuration does not name.
    const named = [BOT_USER, OTHER_APPLICATION, SOMEBODY_ELSE, OTHER_SERVER];
    const machine = healthy({
      deps: {
        discord: discordOf({
          bot: botAnswer({ botUserId: BOT_USER }),
          application: applicationAnswer({ applicationId: OTHER_APPLICATION, ownerUserId: SOMEBODY_ELSE }),
          channel: channelAnswer({ guildId: OTHER_SERVER }),
        }),
        live: async () => {
          throw new Error(`the turn failed for ${named.join(' and ')}`);
        },
      },
    });
    const report = await runDoctor(machine.deps);
    const said = everythingSaid(report);
    for (const id of named) assert.equal(said.includes(id), false, `the report holds ${id.slice(0, 6)}…`);
    assert.equal(
      resultOf(report, 'live.claude').detail,
      'the turn failed for [가림] and [가림] and [가림] and [가림]',
    );
  });
});

// ----------------------------------------------------------------------------- the bot

describe('the discord.bot check', () => {
  const NO_BOT = 'Discord가 봇이 누구인지 알려 주지 않았습니다';
  const NO_APPLICATION = 'Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다';

  const OTHER_APPLICATION_SAID = '봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다.';
  const SAME_APPLICATION = `${TOKEN_FILE_SHOWN} 파일의 DISCORD_BOT_TOKEN과 ${CONFIG_FILE_SHOWN} 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. Application ID는 Developer Portal에서 애플리케이션의 General Information 페이지에 있습니다.`;
  const CONTENT_OFF =
    '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.';
  const SWITCH_IT_ON =
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.';
  const ENDPOINT_SET =
    '애플리케이션에 Interactions Endpoint URL이 설정되어 있어 버튼을 눌러도 브리지에 전해지지 않습니다.';
  const CLEAR_IT =
    'Developer Portal에서 애플리케이션의 General Information 페이지에 있는 Interactions Endpoint URL을 비워 주세요.';
  const ANYBODY = '누구나 이 봇을 자기 서버에 추가할 수 있습니다.';
  const SWITCH_IT_OFF = 'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Public Bot을 꺼 주세요.';
  const CODE_GRANT =
    '애플리케이션의 Requires OAuth2 Code Grant가 켜져 있어 봇을 서버에 추가하는 주소로는 봇을 추가할 수 없습니다.';
  const SWITCH_THE_GRANT_OFF =
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Requires OAuth2 Code Grant를 꺼 주세요.';

  const bot = (answers: Answers): Promise<CheckResult> =>
    check(healthy({ deps: { discord: discordOf(answers) } }), 'discord.bot');

  it('fails when Discord does not say who the bot is, with what Discord refused with as numbers, and does not ask for the application then', async () => {
    for (const [refusal, detail, hint] of refusals(NO_BOT)) {
      const machine = healthy();
      machine.deps.discord = discordOf({ bot: refusal }, machine.asked);
      const result = await check(machine, 'discord.bot');
      assert.deepEqual(
        result,
        { id: 'discord.bot', title: 'Discord 봇', status: 'fail', detail, hint },
        JSON.stringify(refusal),
      );
      assert.equal(machine.asked.includes(`discord application ${DISCORD_TOKEN}`), false);
    }
  });

  it('fails in the same words when Discord says who the bot is and not which application it belongs to', async () => {
    for (const [refusal, detail, hint] of refusals(NO_APPLICATION)) {
      const result = await bot({ application: refusal });
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', detail, hint],
        JSON.stringify(refusal),
      );
    }
  });

  it('shows a status and a code only where they are numbers a status and a code can be', async () => {
    const eighteenDigits = Number(`1${'0'.repeat(17)}`);
    const rows: readonly (readonly [status: unknown, code: unknown, shown: string])[] = [
      [403, 50001, ' (HTTP 403, 코드 50001)'],
      [100, 1, ' (HTTP 100, 코드 1)'],
      [999, 9_999_999, ' (HTTP 999, 코드 9999999)'],
      [403, undefined, ' (HTTP 403)'],
      [undefined, 50001, ' (코드 50001)'],
      [403, 0, ' (HTTP 403)'],
      [403, -50001, ' (HTTP 403)'],
      [403, 10_000_000, ' (HTTP 403)'],
      [403, 50001.5, ' (HTTP 403)'],
      [403, '50001', ' (HTTP 403)'],
      [403, eighteenDigits, ' (HTTP 403)'],
      [99, 50001, ' (코드 50001)'],
      [1000, 50001, ' (코드 50001)'],
      [403.5, 50001, ' (코드 50001)'],
      ['403', 50001, ' (코드 50001)'],
      [Number.NaN, Number.NaN, ''],
      [null, null, ''],
      [{ status: 403 }, [50001], ''],
    ];
    for (const [status, code, shown] of rows) {
      const result = await bot({ bot: { ok: false, problem: 'refused', status, code } });
      assert.equal(result.detail, `${NO_BOT}${shown}.`, JSON.stringify([status, code]));
    }
  });

  it('fails for an answer that is no answer, to either question', async () => {
    for (const answer of NO_ANSWERS) {
      for (const answers of [{ bot: answer }, { application: answer }]) {
        const result = await bot(answers);
        assert.deepEqual(
          [result.status, result.detail, result.hint],
          ['fail', NOT_RUN, undefined],
          JSON.stringify(answers),
        );
      }
    }
    // A yes that does not hold what the row reads of it is no answer either.
    const lacking: readonly Answers[] = [
      { bot: { ok: true } },
      { bot: { ok: true, botUserId: 7 } },
      { application: { ok: true } },
      { application: { ...applicationAnswer(), applicationId: 7 } },
      { application: { ...applicationAnswer(), messageContent: 'yes' } },
      { application: { ...applicationAnswer(), messageContent: undefined } },
      { application: { ...applicationAnswer(), interactionsEndpoint: 'https://example.com/' } },
      { application: { ...applicationAnswer(), interactionsEndpoint: undefined } },
    ];
    for (const answers of lacking) {
      const result = await bot(answers);
      assert.deepEqual([result.status, result.detail], ['fail', NOT_RUN], JSON.stringify(answers));
    }
  });

  it('fails when the token belongs to another application than the configured one, and names neither', async () => {
    const report = await runDoctor(
      healthy({
        deps: {
          discord: discordOf({ application: applicationAnswer({ applicationId: OTHER_APPLICATION }) }),
        },
      }).deps,
    );
    assert.deepEqual(resultOf(report, 'discord.bot'), {
      id: 'discord.bot',
      title: 'Discord 봇',
      status: 'fail',
      detail: OTHER_APPLICATION_SAID,
      hint: SAME_APPLICATION,
    });
    for (const id of [APPLICATION, OTHER_APPLICATION])
      assert.equal(everythingSaid(report).includes(id), false);
    // The user of the bot is not its application: a bot whose two ids differ is the configured one.
    assert.notEqual(BOT_USER, APPLICATION);
    assert.equal((await bot({})).status, 'ok');
  });

  it('fails when the switch for the content of messages is off, and when the application has an interactions endpoint', async () => {
    const off = await bot({ application: applicationAnswer({ messageContent: false }) });
    assert.deepEqual([off.status, off.detail, off.hint], ['fail', CONTENT_OFF, SWITCH_IT_ON]);
    const endpoint = await bot({ application: applicationAnswer({ interactionsEndpoint: true }) });
    assert.deepEqual([endpoint.status, endpoint.detail, endpoint.hint], ['fail', ENDPOINT_SET, CLEAR_IT]);
  });

  it('only warns when anybody may add the bot, and says nothing where Discord does not say whether anybody may', async () => {
    const report = await runDoctor(
      healthy({ deps: { discord: discordOf({ application: applicationAnswer({ publicBot: true }) }) } }).deps,
    );
    assert.deepEqual(resultOf(report, 'discord.bot'), {
      id: 'discord.bot',
      title: 'Discord 봇',
      status: 'warn',
      detail: ANYBODY,
      hint: SWITCH_IT_OFF,
    });
    assert.equal(report.ok, true);
    const { publicBot: _, ...unsaid } = applicationAnswer() as Yes<ApplicationAnswer>;
    for (const application of [unsaid, { ...unsaid, publicBot: 'true' }, { ...unsaid, publicBot: 1 }]) {
      assert.equal((await bot({ application })).status, 'ok', JSON.stringify(application));
    }
  });

  it('only warns when the bot joins a server only through the full OAuth2 code grant, and says nothing where Discord does not say whether it does', async () => {
    const report = await runDoctor(
      healthy({
        deps: { discord: discordOf({ application: applicationAnswer({ requiresCodeGrant: true }) }) },
      }).deps,
    );
    assert.deepEqual(resultOf(report, 'discord.bot'), {
      id: 'discord.bot',
      title: 'Discord 봇',
      status: 'warn',
      detail: CODE_GRANT,
      hint: SWITCH_THE_GRANT_OFF,
    });
    assert.equal(report.ok, true);
    // No hint of a machine of Discord names init, and neither does this row.
    assert.doesNotMatch(`${CODE_GRANT} ${SWITCH_THE_GRANT_OFF}`, /\binit\b|\n/);
    assert.match(CODE_GRANT, /[가-힣]/);
    assert.match(SWITCH_THE_GRANT_OFF, /Developer Portal.*Bot 페이지.*Requires OAuth2 Code Grant/);
    const { requiresCodeGrant: _, ...unsaid } = applicationAnswer() as Yes<ApplicationAnswer>;
    const notPlainlyOn = [
      unsaid,
      { ...unsaid, requiresCodeGrant: false },
      { ...unsaid, requiresCodeGrant: 'true' },
      { ...unsaid, requiresCodeGrant: 1 },
      { ...unsaid, requiresCodeGrant: null },
    ];
    for (const application of notPlainlyOn) {
      const result = await bot({ application });
      assert.deepEqual(
        [result.status, result.detail],
        ['ok', '봇 토큰과 애플리케이션 설정을 확인했습니다.'],
        JSON.stringify(application),
      );
    }
  });

  it('says both warnings, with the hints of both, of a bot anybody may add that joins only through the code grant, and neither hint beside a failure', async () => {
    const both = await bot({ application: applicationAnswer({ publicBot: true, requiresCodeGrant: true }) });
    assert.deepEqual(
      [both.status, both.detail, both.hint],
      ['warn', `${ANYBODY} ${CODE_GRANT}`, `${SWITCH_IT_OFF} ${SWITCH_THE_GRANT_OFF}`],
    );
    const beside = await bot({
      application: applicationAnswer({ messageContent: false, requiresCodeGrant: true }),
    });
    assert.deepEqual(
      [beside.status, beside.detail, beside.hint],
      ['fail', `${CONTENT_OFF} ${CODE_GRANT}`, SWITCH_IT_ON],
    );
  });

  it('says everything it found, with the status and the hints of the worst of it', async () => {
    const everything = await bot({
      application: applicationAnswer({
        applicationId: OTHER_APPLICATION,
        messageContent: false,
        interactionsEndpoint: true,
        publicBot: true,
      }),
    });
    assert.deepEqual(everything, {
      id: 'discord.bot',
      title: 'Discord 봇',
      status: 'fail',
      detail: [OTHER_APPLICATION_SAID, CONTENT_OFF, ENDPOINT_SET, ANYBODY].join(' '),
      // What to do about a warning is not said beside what to do about a failure.
      hint: [SAME_APPLICATION, SWITCH_IT_ON, CLEAR_IT].join(' '),
    });
    const two = await bot({ application: applicationAnswer({ messageContent: false, publicBot: true }) });
    assert.deepEqual([two.status, two.detail, two.hint], ['fail', `${CONTENT_OFF} ${ANYBODY}`, SWITCH_IT_ON]);
  });

  it('says of the token, the switch and the application what the row about the daemon says of a start that was refused over them', async () => {
    const refusedStart = async (reason: DiscordRefusalReason): Promise<string> => {
      const record = health({ state: 'failed', why: { kind: 'refused', reason, sentence: 'a sentence' } });
      const result = await check(healthy({ daemon: record }), 'health');
      return (result.detail ?? '').replace('데몬이 시작하지 못했다고 기록했습니다. ', '');
    };
    const rows: readonly (readonly [DiscordRefusalReason, Answers])[] = [
      ['token_refused', { bot: { ok: false, problem: 'token_refused', status: 401 } }],
      ['no_token', { bot: { ok: false, problem: 'no_token' } }],
      ['no_bot', { bot: { ok: false, problem: 'refused' } }],
      ['no_application', { application: { ok: false, problem: 'refused' } }],
      ['message_content_off', { application: applicationAnswer({ messageContent: false }) }],
      ['other_application', { application: applicationAnswer({ applicationId: OTHER_APPLICATION }) }],
    ];
    for (const [reason, answers] of rows) {
      assert.equal((await bot(answers)).detail, await refusedStart(reason), reason);
    }
  });

  it('prints its row as one line with what to do below it', async () => {
    const report = await runDoctor(
      healthy({ deps: { discord: discordOf({ application: applicationAnswer({ messageContent: false }) }) } })
        .deps,
    );
    assert.ok(
      formatReport(report).includes(`\n✖ Discord 봇: ${CONTENT_OFF}\n  ${SWITCH_IT_ON}\n`),
      formatReport(report),
    );
    assert.equal(report.ok, false);
  });
});

// ----------------------------------------------------------------------------- the machine channel

describe('the discord.channel check', () => {
  const NOT_SAID = 'Discord가 머신 채널이 어떤 채널인지 알려 주지 않았습니다';
  const NO_TEXT = '설정에 적힌 머신 채널이 텍스트 채널이 아닙니다.';
  const TEXT_CHANNEL = `${CONFIG_FILE_SHOWN} 파일의 discord.channelId에 서버의 텍스트 채널 ID를 넣어 주세요.`;
  const OTHER_SERVER_SAID = '설정에 적힌 머신 채널이 설정에 적힌 서버의 채널이 아닙니다.';
  const BOTH_IDS = `${CONFIG_FILE_SHOWN} 파일의 discord.guildId와 discord.channelId를 확인해 주세요.`;
  const HIDDEN = '봇이 설정에 적힌 머신 채널을 볼 수 없습니다';
  const LET_IT_SEE =
    '봇이 설정에 적힌 서버에 들어와 있는지 확인하고, 서버에서 봇이 그 채널을 볼 수 있게(View Channel) 해 주세요.';
  const NOT_KNOWN = 'Discord가 설정에 적힌 머신 채널을 모른다고 답했습니다';
  const ID_AND_SERVER = `${CONFIG_FILE_SHOWN} 파일의 discord.channelId를 확인해 주세요. ID가 맞다면 봇이 설정에 적힌 서버에 들어와 있는지 확인해 주세요.`;

  const channel = (answer: unknown): Promise<CheckResult> =>
    check(healthy({ deps: { discord: discordOf({ channel: answer }) } }), 'discord.channel');

  it('fails when the channel is no text channel, or belongs to another server than the configured one, and names no id', async () => {
    const rows: readonly (readonly [Partial<Yes<ChannelAnswer>>, detail: string, hint: string])[] = [
      [{ text: false }, NO_TEXT, TEXT_CHANNEL],
      [{ guildId: OTHER_SERVER }, OTHER_SERVER_SAID, BOTH_IDS],
      [
        { text: false, guildId: OTHER_SERVER },
        `${NO_TEXT} ${OTHER_SERVER_SAID}`,
        `${TEXT_CHANNEL} ${BOTH_IDS}`,
      ],
    ];
    for (const [fields, detail, hint] of rows) {
      const result = await channel(channelAnswer(fields));
      assert.deepEqual(
        result,
        { id: 'discord.channel', title: 'Discord 머신 채널', status: 'fail', detail, hint },
        JSON.stringify(fields),
      );
      assert.doesNotMatch(JSON.stringify(result), /\d{17,}/);
    }
    // A channel that belongs to no server, as the one of a direct message, is none of the configured server.
    const { guildId: _, ...ofNoServer } = channelAnswer({ text: false }) as Yes<ChannelAnswer>;
    const direct = await channel(ofNoServer);
    assert.deepEqual([direct.status, direct.detail], ['fail', `${NO_TEXT} ${OTHER_SERVER_SAID}`]);
  });

  it('fails when the bot may not see the channel, and when Discord does not know the channel, each in its own words', async () => {
    const rows: readonly (readonly [Refusal, detail: string, hint: string])[] = [
      [
        { ok: false, problem: 'not_visible', status: 403, code: 50001 },
        `${HIDDEN} (HTTP 403, 코드 50001).`,
        LET_IT_SEE,
      ],
      [{ ok: false, problem: 'not_visible', status: 403 }, `${HIDDEN} (HTTP 403).`, LET_IT_SEE],
      [{ ok: false, problem: 'not_visible' }, `${HIDDEN}.`, LET_IT_SEE],
      [
        { ok: false, problem: 'not_found', status: 404, code: 10003 },
        `${NOT_KNOWN} (HTTP 404, 코드 10003).`,
        ID_AND_SERVER,
      ],
      [{ ok: false, problem: 'not_found' }, `${NOT_KNOWN}.`, ID_AND_SERVER],
    ];
    for (const [refusal, detail, hint] of rows) {
      const result = await channel(refusal);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', detail, hint],
        JSON.stringify(refusal),
      );
    }
  });

  it('says of a channel Discord does not know what is true whichever way Discord answers for a channel of a server the bot is not in: that Discord does not know it, and to look at the id and at whether the bot is in the server', async () => {
    const unknown = await channel({ ok: false, problem: 'not_found', status: 404, code: 10003 });
    // It does not say that there is no such channel: a channel of a server the bot was never
    // added to is there, and Discord may answer for it as for one that is not.
    assert.doesNotMatch(unknown.detail ?? '', /없습니다/);
    assert.match(unknown.hint ?? '', /discord\.channelId/);
    assert.match(unknown.hint ?? '', /서버에 들어와 있는지/);
    // The answer for a channel the bot may not see names the server as well: the two rows cover
    // a bot that is not in the server, whichever of the two Discord answers with.
    const hidden = await channel({ ok: false, problem: 'not_visible', status: 403, code: 50001 });
    assert.match(hidden.hint ?? '', /서버에 들어와 있는지/);
  });

  it('fails for every other answer that is no yes in the words every row has for it', async () => {
    for (const [refusal, detail, hint] of refusals(NOT_SAID)) {
      const result = await channel(refusal);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', detail, hint],
        JSON.stringify(refusal),
      );
    }
  });

  it('fails for an answer that is no answer', async () => {
    const lacking = [
      { ok: true },
      { ...channelAnswer(), text: 'yes' },
      { ...channelAnswer(), text: undefined },
      { ...channelAnswer(), channelId: 7 },
    ];
    for (const answer of [...NO_ANSWERS, ...lacking]) {
      const result = await channel(answer);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', NOT_RUN, undefined],
        JSON.stringify(answer),
      );
    }
  });
});

// ----------------------------------------------------------------------------- the session starts

describe('the discord.starts check', () => {
  const NOT_SAID = 'Discord가 남은 세션 시작 횟수를 알려 주지 않았습니다';
  const LEFT = (remaining: number): string =>
    `Discord가 하루에 허용하는 세션 시작 횟수가 ${remaining}번 남았습니다.`;
  /** The time `RESETS_AT` as the clock of this machine shows it. */
  const shownReset = (): string => {
    const at = new Date(RESETS_AT);
    const two = (part: number): string => String(part).padStart(2, '0');
    return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  };

  const starts = (answer: unknown): Promise<CheckResult> =>
    check(healthy({ deps: { discord: discordOf({ starts: answer }) } }), 'discord.starts');

  it('passes with five hundred session starts and more left, warns below that, and fails below a hundred', async () => {
    const rows: readonly (readonly [remaining: number, CheckStatus])[] = [
      [1000, 'ok'],
      [900, 'ok'],
      [501, 'ok'],
      [500, 'ok'],
      [499, 'warn'],
      [250, 'warn'],
      [101, 'warn'],
      [100, 'warn'],
      [99, 'fail'],
      [1, 'fail'],
      [0, 'fail'],
    ];
    for (const [remaining, status] of rows) {
      assert.equal((await starts(startsAnswer({ remaining }))).status, status, String(remaining));
    }
    assert.deepEqual([SESSION_STARTS_WARN, SESSION_STARTS_FAIL], [500, 100]);
  });

  it('says how many are left of how many where enough are left', async () => {
    assert.equal(
      (await starts(startsAnswer({ remaining: 500, total: 1000 }))).detail,
      'Discord가 하루에 허용하는 세션 시작 1000번 중 500번이 남았습니다.',
    );
  });

  it('warns that the daemon waits five minutes before it connects, which a deploy does not wait for, and names the time the limit resets', async () => {
    const result = await starts(startsAnswer({ remaining: 499 }));
    assert.deepEqual(result, {
      id: 'discord.starts',
      title: 'Discord 세션 시작 횟수',
      status: 'warn',
      detail: `${LEFT(499)} 500번 아래에서는 데몬이 새로 연결할 때마다 5분을 기다려, 배포가 새 릴리스를 기다리다 이전 릴리스로 돌아갑니다.`,
      hint: `횟수가 다시 채워지는 ${shownReset()} 뒤에 배포해 주세요.`,
    });
  });

  it('fails where the daemon does not connect before the limit resets, and names that time', async () => {
    const report = await runDoctor(
      healthy({ deps: { discord: discordOf({ starts: startsAnswer({ remaining: 99 }) }) } }).deps,
    );
    assert.deepEqual(resultOf(report, 'discord.starts'), {
      id: 'discord.starts',
      title: 'Discord 세션 시작 횟수',
      status: 'fail',
      detail: `${LEFT(99)} 100번 아래에서는 데몬이 횟수가 다시 채워지는 ${shownReset()}까지 새로 연결하지 않습니다.`,
      hint: '그 시각이 지나면 데몬이 스스로 연결합니다. 그때까지 서비스를 다시 시작하거나 배포하지 말아 주세요.',
    });
    assert.equal(report.ok, false);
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
        const failed = await starts(startsAnswer({ remaining: 3 }));
        assert.match(failed.detail ?? '', new RegExp(`다시 채워지는 ${shown}까지`), zone);
        const warned = await starts(startsAnswer({ remaining: 300 }));
        assert.equal(warned.hint, `횟수가 다시 채워지는 ${shown} 뒤에 배포해 주세요.`, zone);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('names no time where the answer holds none a date can say', async () => {
    const untimed = (remaining: number): unknown[] => {
      const { resetsAt: _, ...without } = startsAnswer({ remaining }) as Yes<SessionStartsAnswer>;
      return [
        without,
        { ...without, resetsAt: Number.NaN },
        { ...without, resetsAt: Number.POSITIVE_INFINITY },
        { ...without, resetsAt: 8.64e15 + 1 },
        { ...without, resetsAt: '2026-01-01T00:05:00.000Z' },
      ];
    };
    for (const answer of untimed(3)) {
      const result = await starts(answer);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        [
          'fail',
          `${LEFT(3)} 100번 아래에서는 데몬이 횟수가 다시 채워질 때까지 새로 연결하지 않습니다.`,
          '횟수가 다시 채워지면 데몬이 스스로 연결합니다. 그때까지 서비스를 다시 시작하거나 배포하지 말아 주세요.',
        ],
        JSON.stringify(answer),
      );
    }
    for (const answer of untimed(300)) {
      const result = await starts(answer);
      assert.deepEqual([result.status, result.hint], ['warn', '횟수가 다시 채워진 뒤에 배포해 주세요.']);
    }
  });

  it('warns exactly where the daemon waits longer before it connects than a deploy waits for it, and fails exactly where the daemon does not connect', async () => {
    // The two numbers of the check are what the pace of the gateway client and the patience of a
    // deploy come to: a change of either that makes a sentence of this row untrue fails here.
    for (let remaining = 0; remaining <= 1000; remaining += 1) {
      const wait = sessionStartWait(remaining);
      const expected: CheckStatus = wait === 'reset' ? 'fail' : wait > HEALTH_TIMEOUT_MS ? 'warn' : 'ok';
      const status: CheckStatus =
        remaining < SESSION_STARTS_FAIL ? 'fail' : remaining < SESSION_STARTS_WARN ? 'warn' : 'ok';
      assert.equal(status, expected, String(remaining));
    }
    // The five minutes the row names are the wait of the gateway client below the first number.
    assert.equal(sessionStartWait(SESSION_STARTS_WARN - 1), 5 * 60_000);
    assert.equal(sessionStartWait(SESSION_STARTS_FAIL), 5 * 60_000);
    assert.ok(SESSION_START_PACE.some((row) => row.atLeast === SESSION_STARTS_WARN));
    assert.ok(SESSION_START_PACE.some((row) => row.atLeast === SESSION_STARTS_FAIL));
  });

  it('says how many are left without the total where the answer names none, and shows no number that is no count', async () => {
    const { total: _, ...without } = startsAnswer({ remaining: 700 }) as Yes<SessionStartsAnswer>;
    for (const answer of [
      without,
      { ...without, total: -1 },
      { ...without, total: 1.5 },
      { ...without, total: '1000' },
    ]) {
      assert.equal((await starts(answer)).detail, LEFT(700), JSON.stringify(answer));
    }
  });

  it('fails for every answer that is no yes in the words every row has for it, and for an answer that is none', async () => {
    for (const [refusal, detail, hint] of refusals(NOT_SAID)) {
      const result = await starts(refusal);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', detail, hint],
        JSON.stringify(refusal),
      );
    }
    const lacking = [
      { ok: true },
      { ...startsAnswer(), remaining: '7' },
      { ...startsAnswer(), remaining: -1 },
      { ...startsAnswer(), remaining: 1.5 },
      { ...startsAnswer(), remaining: Number.NaN },
    ];
    for (const answer of [...NO_ANSWERS, ...lacking]) {
      const result = await starts(answer);
      assert.deepEqual(
        [result.status, result.detail, result.hint],
        ['fail', NOT_RUN, undefined],
        JSON.stringify(answer),
      );
    }
  });
});

// ----------------------------------------------------------------------------- the clock

describe('the discord.clock check', () => {
  const HINT = '이 머신의 시계를 자동으로 맞추도록 설정해 주세요.';
  const NOT_COMPARED = 'Discord의 시각을 받지 못해 시계는 비교하지 않았습니다.';

  /** A machine whose every answer of Discord tells this skew; undefined for answers that tell none. */
  const skewed = (clockSkewMs: number | undefined): Fixture => {
    const untold = <Answer extends { clockSkewMs?: number }>(answer: Answer): Answer => {
      const { clockSkewMs: _, ...rest } = answer;
      return (clockSkewMs === undefined ? rest : { ...rest, clockSkewMs }) as Answer;
    };
    return healthy({
      deps: {
        discord: discordOf({
          bot: untold(botAnswer() as Yes<BotAnswer>),
          application: untold(applicationAnswer() as Yes<ApplicationAnswer>),
          channel: untold(channelAnswer() as Yes<ChannelAnswer>),
          starts: untold(startsAnswer() as Yes<SessionStartsAnswer>),
        }),
      },
    });
  };

  it('judges the clock by the thresholds a machine of Slack is judged by: far ahead fails, off either way warns', async () => {
    const rows: readonly (readonly [skew: number, CheckStatus, detail: string])[] = [
      [0, 'ok', '이 머신의 시계가 Discord의 시계와 맞습니다.'],
      [CLOCK_WARN_MS - 1, 'ok', '이 머신의 시계가 Discord의 시계와 맞습니다.'],
      [-(CLOCK_WARN_MS - 1), 'ok', '이 머신의 시계가 Discord의 시계와 맞습니다.'],
      [CLOCK_WARN_MS, 'warn', '이 머신의 시계가 Discord보다 5초 빠릅니다.'],
      [-CLOCK_WARN_MS, 'warn', '이 머신의 시계가 Discord보다 5초 느립니다.'],
      [CLOCK_FAIL_MS - 1, 'warn', '이 머신의 시계가 Discord보다 20초 빠릅니다.'],
      [
        CLOCK_FAIL_MS,
        'fail',
        '이 머신의 시계가 Discord보다 20초 빨라 메시지가 늦게 도착한 것으로 보여 실행되지 않습니다.',
      ],
      [
        3_600_000,
        'fail',
        '이 머신의 시계가 Discord보다 3600초 빨라 메시지가 늦게 도착한 것으로 보여 실행되지 않습니다.',
      ],
      [-CLOCK_FAIL_MS, 'warn', '이 머신의 시계가 Discord보다 20초 느립니다.'],
      [-3_600_000, 'warn', '이 머신의 시계가 Discord보다 3600초 느립니다.'],
    ];
    for (const [skew, status, detail] of rows) {
      const result = await check(skewed(skew), 'discord.clock');
      assert.deepEqual(
        result,
        {
          id: 'discord.clock',
          title: '머신 시계',
          status,
          detail,
          ...(status === 'ok' ? {} : { hint: HINT }),
        },
        String(skew),
      );
    }
    assert.deepEqual([CLOCK_WARN_MS, CLOCK_FAIL_MS], [5000, 20_000]);
  });

  it('asks nothing of its own: it reads what the answers to the other rows told', async () => {
    const machine = skewed(9000);
    const plain = healthy();
    await runDoctor(plain.deps);
    const discord = discordOf({ bot: botAnswer({ clockSkewMs: 9000 }) }, machine.asked);
    machine.deps.discord = discord;
    const result = await check(machine, 'discord.clock');
    assert.equal(result.detail, '이 머신의 시계가 Discord보다 9초 빠릅니다.');
    assert.deepEqual(
      machine.asked.filter((line) => line.startsWith('discord')),
      plain.asked.filter((line) => line.startsWith('discord')),
    );
  });

  it('takes the skew the first answer told that told one, and no later one', async () => {
    const { clockSkewMs: _, ...silentBot } = botAnswer() as Yes<BotAnswer>;
    const rows: readonly (readonly [Answers, detail: string])[] = [
      [
        { bot: botAnswer({ clockSkewMs: 7000 }), application: applicationAnswer({ clockSkewMs: -30_000 }) },
        '이 머신의 시계가 Discord보다 7초 빠릅니다.',
      ],
      [
        { bot: silentBot, application: applicationAnswer({ clockSkewMs: -30_000 }) },
        '이 머신의 시계가 Discord보다 30초 느립니다.',
      ],
      // An answer that is no yes tells no skew, whatever it holds: the next yes does.
      [
        {
          bot: { ok: false, problem: 'token_refused', status: 401, clockSkewMs: 60_000 },
          channel: channelAnswer({ clockSkewMs: 8000 }),
          starts: startsAnswer({ clockSkewMs: -60_000 }),
        },
        '이 머신의 시계가 Discord보다 8초 빠릅니다.',
      ],
      // What is no number of milliseconds is no skew.
      [
        {
          bot: { ...silentBot, clockSkewMs: Number.NaN },
          application: { ...applicationAnswer(), clockSkewMs: '9000' },
          channel: { ...channelAnswer(), clockSkewMs: Number.POSITIVE_INFINITY },
          starts: startsAnswer({ clockSkewMs: 6000 }),
        },
        '이 머신의 시계가 Discord보다 6초 빠릅니다.',
      ],
    ];
    for (const [answers, detail] of rows) {
      const result = await check(healthy({ deps: { discord: discordOf(answers) } }), 'discord.clock');
      assert.equal(result.detail, detail);
    }
  });

  it('is skipped, and says that the clock was not compared, where no answer of Discord told its time', async () => {
    const untold = await check(skewed(undefined), 'discord.clock');
    assert.deepEqual(untold, {
      id: 'discord.clock',
      title: '머신 시계',
      status: 'skip',
      detail: NOT_COMPARED,
    });
    const refused = { ok: false, problem: 'unreachable' };
    const unreached = await check(
      healthy({ deps: { discord: discordOf({ bot: refused, channel: refused, starts: refused }) } }),
      'discord.clock',
    );
    assert.deepEqual([unreached.status, unreached.detail], ['skip', NOT_COMPARED]);
  });

  it('fails the run for a clock that makes every message late', async () => {
    const report = await runDoctor(skewed(CLOCK_FAIL_MS).deps);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.checks.filter((result) => result.status === 'fail').map((result) => result.id),
      ['discord.clock'],
    );
    assert.equal((await runDoctor(skewed(-CLOCK_FAIL_MS).deps)).ok, true);
  });
});
