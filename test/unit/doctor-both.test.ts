/**
 * `doctor` on a machine whose configuration names both chat services: which rows its report
 * has and in which order, that each chat service is asked and the ids of both sections are
 * struck out, what the forms that ask less leave out, that no hint names `init`, and what the
 * row `health` says of a daemon of two: of each chat service that is not connected, of a daemon
 * that failed as a whole, and of a daemon that runs with other chat services than the
 * configuration names. What the report of a machine of one chat service says is held by
 * `test/unit/doctor.test.ts` and `test/unit/doctor-discord.test.ts`.
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  type CheckResult,
  type CheckStatus,
  type DoctorDeps,
  type DoctorReport,
  formatReport,
  runDoctor,
} from '../../src/doctor.ts';
import {
  type Health,
  type HealthState,
  healthFile,
  type ServiceHealth,
  wholeOf,
  writeHealth,
} from '../../src/health.ts';

/** Planted values that no result may hold. Assembled at run time: no token-shaped literal sits in this file. */
const DISCORD_TOKEN = ['planted', 'discord', 'bot', 'token', 'marker'].join('.');
const BEDROCK_KEY = ['planted', 'bedrock', 'key', 'marker'].join('-');
const SLACK_TOKENS = [
  ['xoxb', 'planted', 'bot', 'marker'].join('-'),
  ['xapp', '1', 'planted', 'app', 'marker'].join('-'),
] as const;

/** What the section of each chat service names: every one of them an id no result may hold. */
const WORKSPACE = 'T0000000042';
const SLACK_OWNER = 'U0000000042';
const LOG_CHANNEL = 'C0000000042';
const SERVER = '100000000000000401';
const MACHINE_CHANNEL = '100000000000000402';
const OWNER = '100000000000000403';
const APPLICATION = '100000000000000404';
const IDS_OF_THE_CONFIGURATION: readonly string[] = [
  WORKSPACE,
  SLACK_OWNER,
  LOG_CHANNEL,
  SERVER,
  MACHINE_CHANNEL,
  OWNER,
  APPLICATION,
];

const BOT_USER = '100000000000000405';
const MODEL = 'claude-test-model';
const PID = 4242;

/** The ids of the checks of a machine of both chat services, in the order of the table. */
const ROWS: readonly string[] = [
  'node',
  'config',
  'secrets.slack',
  'secrets.discord',
  'secrets.agent',
  'state',
  'projects',
  'agent.claude',
  'sandbox',
  'service',
  'health',
  'slack.bot',
  'slack.app',
  'discord.bot',
  'discord.channel',
  'discord.starts',
  'discord.clock',
  'live.claude',
];

/** The rows of each chat service, and the ones that ask it. */
const OF_SLACK: readonly string[] = ['secrets.slack', 'slack.bot', 'slack.app'];
const OF_DISCORD: readonly string[] = [
  'secrets.discord',
  'discord.bot',
  'discord.channel',
  'discord.starts',
  'discord.clock',
];
const ASKING_DISCORD: readonly string[] = [
  'discord.bot',
  'discord.channel',
  'discord.starts',
  'discord.clock',
];

const SLACK_SECTION = { teamId: WORKSPACE, ownerUserId: SLACK_OWNER, logChannelId: LOG_CHANNEL };
const DISCORD_SECTION = {
  guildId: SERVER,
  channelId: MACHINE_CHANNEL,
  ownerUserId: OWNER,
  applicationId: APPLICATION,
};

const shared = (): Record<string, unknown> => ({
  machine: { name: 'testbox' },
  defaults: { agent: 'claude', project: 'scratch' },
  projects: { scratch: { path: '~/scratch' } },
  agents: { claude: { model: MODEL, region: 'us-east-1' } },
});

const bothConfig = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...shared(),
  slack: SLACK_SECTION,
  discord: DISCORD_SECTION,
  ...changes,
});

const DISCORD_ENV = `DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`;
const SLACK_ENV = `SLACK_BOT_TOKEN=${SLACK_TOKENS[0]}\nSLACK_APP_TOKEN=${SLACK_TOKENS[1]}\n`;
const AGENT_ENV = `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY}\n`;

/** What a daemon of both says in its record when both are connected. */
const BOTH_CONNECTED: Record<string, ServiceHealth> = {
  slack: { state: 'connected' },
  discord: { state: 'connected' },
};

const health = (fields: Partial<Health> = {}): Health => ({
  pid: PID,
  version: '0.1.0+abc1234',
  startedAt: '2026-01-01T00:00:00.000Z',
  state: 'connected',
  updatedAt: '2026-01-01T00:00:05.000Z',
  ...fields,
});

/** The record of a daemon of both: what it says of each chat service, and what the two come to. */
const recordOf = (slack: ServiceHealth, discord: ServiceHealth, fields: Partial<Health> = {}): Health =>
  health({ state: wholeOf([slack.state, discord.state]), ...fields, services: { slack, discord } });

type Fixture = {
  home: string;
  configDir: string;
  stateDir: string;
  /** What the run asked of what it was given, in order. */
  asked: string[];
  deps: DoctorDeps;
};

type FixtureOptions = {
  /** The content of `config.json`, of a machine of both unless the test says otherwise. */
  config?: unknown;
  /** The content of each secrets file; null leaves the file out. */
  slackEnv?: string | null;
  discordEnv?: string | null;
  agentEnv?: string | null;
  /** The health record of a daemon; without it the state directory is absent. */
  daemon?: Health;
  deps?: Partial<DoctorDeps>;
};

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(options: FixtureOptions = {}): Fixture {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-doctor-both-')));
  homes.push(home);
  const configDir = join(home, '.config', 'slack-agent-bridge');
  const stateDir = join(home, '.local', 'state', 'slack-agent-bridge');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'scratch'));
  mkdirSync(join(home, 'tmp'));
  const config = options.config ?? bothConfig();
  writeFileSync(join(configDir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  const secrets = (name: string, content: string | null | undefined, standard: string): void => {
    if (content === null) return;
    writeFileSync(join(configDir, name), content ?? standard, { mode: 0o600 });
    chmodSync(join(configDir, name), 0o600);
  };
  secrets('slack.env', options.slackEnv, SLACK_ENV);
  secrets('discord.env', options.discordEnv, DISCORD_ENV);
  secrets('agent.env', options.agentEnv, AGENT_ENV);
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
    sandbox: async () => ({ ok: true }),
    agentVersion: () => ({ pinned: '2.1.336', reported: async () => '2.1.336 (Claude Code)' }),
    isAlive: () => true,
    isProgram: () => true,
    service: { status: async () => ({ loaded: true, running: true, pid: PID }) },
    slack: {
      askBotToken: async (token) => {
        asked.push(`slack bot ${token}`);
        return {
          ok: true,
          teamId: WORKSPACE,
          botUserId: 'U0000000043',
          scopes: ['chat:write'],
          clockSkewMs: 0,
        };
      },
      askAppToken: async (token) => {
        asked.push(`slack app ${token}`);
        return { ok: true };
      },
    },
    discord: {
      askBot: async (token) => {
        asked.push(`discord bot ${token}`);
        return { ok: true, botUserId: BOT_USER, clockSkewMs: 0 };
      },
      askApplication: async (token) => {
        asked.push(`discord application ${token}`);
        return {
          ok: true,
          applicationId: APPLICATION,
          messageContent: true,
          interactionsEndpoint: false,
          publicBot: false,
          requiresCodeGrant: false,
          ownedByTeam: false,
          ownerUserId: OWNER,
          clockSkewMs: 0,
        };
      },
      askChannel: async (token, channelId) => {
        asked.push(`discord channel ${token} ${channelId}`);
        return { ok: true, channelId: MACHINE_CHANNEL, text: true, guildId: SERVER, clockSkewMs: 0 };
      },
      askSessionStarts: async (token) => {
        asked.push(`discord starts ${token}`);
        return { ok: true, remaining: 998, total: 1000, resetAfterMs: 300_000, resetsAt: 0, clockSkewMs: 0 };
      },
    },
    live: async (agent, liveConfig) => {
      asked.push(`live ${agent} ${Object.keys(liveConfig).join(',')}`);
      return { model: MODEL, answer: 'OK' };
    },
    ...options.deps,
  };
  return { home, configDir, stateDir, asked, deps };
}

/** A machine of both on which everything is in place and a daemon of both runs, connected to both. */
const healthy = (options: FixtureOptions = {}): Fixture =>
  fixture({ daemon: health({ services: BOTH_CONNECTED }), ...options });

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

const LOGS = '~/.local/state/slack-agent-bridge/logs 디렉터리의 로그를 확인해 주세요.';

// ----------------------------------------------------------------------------- the report

describe('runDoctor on a machine of both chat services', () => {
  it('reports the rows of both in the order of the table, each row of one chat service behind the row of the other it stands for, and passes a machine where all is in place', async () => {
    const machine = healthy();
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(
      report.checks.map((result) => result.status),
      ROWS.map(() => 'ok'),
      JSON.stringify(report.checks.filter((result) => result.status !== 'ok')),
    );
    assert.equal(report.ok, true);
    assert.equal(resultOf(report, 'config').detail, '~/.config/slack-agent-bridge/config.json');
    assert.equal(resultOf(report, 'secrets.slack').detail, '~/.config/slack-agent-bridge/slack.env');
    assert.equal(resultOf(report, 'secrets.discord').detail, '~/.config/slack-agent-bridge/discord.env');
    assert.ok(formatReport(report).endsWith('실패 0건, 경고 0건\n'));
  });

  it('has the rows of each chat service as a machine of that one alone has them, in the same words, and every other row but the one about the daemon as both have it', async () => {
    const ofBoth = await runDoctor(healthy().deps);
    const { discord: _discord, ...slackAlone } = bothConfig();
    const { slack: _slack, ...discordAlone } = bothConfig();
    const ofSlack = await runDoctor(healthy({ config: slackAlone, daemon: health() }).deps);
    const ofDiscord = await runDoctor(healthy({ config: discordAlone, daemon: health() }).deps);
    const rows = (report: DoctorReport, which: readonly string[]): CheckResult[] =>
      report.checks.filter((result) => which.includes(result.id));
    assert.deepEqual(rows(ofBoth, OF_SLACK), rows(ofSlack, OF_SLACK));
    assert.deepEqual(rows(ofBoth, OF_DISCORD), rows(ofDiscord, OF_DISCORD));
    const others = ROWS.filter((id) => !OF_SLACK.includes(id) && !OF_DISCORD.includes(id) && id !== 'health');
    assert.deepEqual(rows(ofBoth, others), rows(ofSlack, others));
    assert.deepEqual(rows(ofBoth, others), rows(ofDiscord, others));
    assert.equal(ofSlack.checks.length + ofDiscord.checks.length - others.length - 1, ROWS.length);
  });

  it('asks each chat service with the token of its own secrets file, and hands the real turn the configuration with both sections', async () => {
    const machine = healthy();
    await runDoctor(machine.deps);
    assert.deepEqual(machine.asked, [
      `slack bot ${SLACK_TOKENS[0]}`,
      `slack app ${SLACK_TOKENS[1]}`,
      `discord bot ${DISCORD_TOKEN}`,
      `discord application ${DISCORD_TOKEN}`,
      `discord channel ${DISCORD_TOKEN} ${MACHINE_CHANNEL}`,
      `discord starts ${DISCORD_TOKEN}`,
      'live claude machine,slack,discord,defaults,projects,agents,limits,notify',
    ]);
  });

  it('holds no id of either section and no token of either secrets file in anything it says, whatever a dependency hands over', async () => {
    const quoting = [...IDS_OF_THE_CONFIGURATION, ...SLACK_TOKENS, DISCORD_TOKEN, BEDROCK_KEY].join(' ');
    // Asked or not: in a run that asks no chat service, the ids are known from the configuration alone.
    for (const offline of [false, true]) {
      const machine = healthy({
        deps: {
          sandbox: async () => ({ ok: false, reason: `no sandbox for ${quoting}` }),
          live: async () => ({ model: MODEL, answer: `an answer that quotes ${quoting}` }),
          ...(offline ? { slack: undefined, discord: undefined } : {}),
        },
      });
      const report = await runDoctor(machine.deps);
      const said = everythingSaid(report);
      assert.match(resultOf(report, 'sandbox').detail ?? '', /no sandbox for \[가림\]/);
      for (const planted of [...IDS_OF_THE_CONFIGURATION, ...SLACK_TOKENS, DISCORD_TOKEN, BEDROCK_KEY]) {
        assert.equal(said.includes(planted), false, `${planted}${offline ? ', asking nobody' : ''}`);
      }
    }
  });

  it('has the rows of both where the file names both and breaks a rule: the configuration fails, and each secrets file is still looked at', async () => {
    const broken: readonly (readonly [what: string, config: unknown, issue: RegExp])[] = [
      [
        'a wrong id in one section',
        bothConfig({ discord: { ...DISCORD_SECTION, guildId: 'x' } }),
        /discord\.guildId/,
      ],
      ['an unknown key in the other', bothConfig({ slack: { ...SLACK_SECTION, extra: 1 } }), /slack\.extra/],
      ['an unknown key beside both', bothConfig({ extra: true }), /extra: unknown key/],
      ['two sections that hold nothing', { ...shared(), slack: {}, discord: {} }, /slack\.teamId/],
    ];
    for (const [what, config, issue] of broken) {
      const report = await runDoctor(healthy({ config }).deps);
      assert.deepEqual(ids(report), ROWS, what);
      assert.equal(resultOf(report, 'config').status, 'fail', what);
      assert.match(resultOf(report, 'config').detail ?? '', issue, what);
      assert.doesNotMatch(resultOf(report, 'config').detail ?? '', /\(config\)/, what);
      assert.equal(resultOf(report, 'secrets.slack').status, 'ok', what);
      assert.equal(resultOf(report, 'secrets.discord').status, 'ok', what);
      assert.equal(report.ok, false, what);
    }
  });

  it('fails the row of the secrets file that cannot be used, and of no other: each chat service is judged by its own file', async () => {
    const withoutDiscord = await runDoctor(healthy({ discordEnv: null }).deps);
    assert.equal(resultOf(withoutDiscord, 'secrets.discord').status, 'fail');
    assert.equal(resultOf(withoutDiscord, 'secrets.slack').status, 'ok');
    assert.deepEqual(
      ASKING_DISCORD.map((id) => resultOf(withoutDiscord, id).status),
      ASKING_DISCORD.map(() => 'skip'),
    );
    assert.equal(resultOf(withoutDiscord, 'slack.bot').status, 'ok');

    const withoutSlack = await runDoctor(healthy({ slackEnv: null }).deps);
    assert.equal(resultOf(withoutSlack, 'secrets.slack').status, 'fail');
    assert.equal(resultOf(withoutSlack, 'secrets.discord').status, 'ok');
    assert.deepEqual(
      ['slack.bot', 'slack.app'].map((id) => resultOf(withoutSlack, id).status),
      ['skip', 'skip'],
    );
    assert.equal(resultOf(withoutSlack, 'discord.bot').status, 'ok');
  });

  it('names init in no hint: the command would set the machine up for one chat service alone', async () => {
    const hints: string[] = [];
    for (const options of [
      { agentEnv: null },
      { agentEnv: `AWS_BEARER_TOKEN_BEDROCK=${BEDROCK_KEY} x\n` },
      { agentEnv: 'AWS_BEARER_TOKEN_BEDROCK="a key with a space"\n' },
      { slackEnv: null },
      { discordEnv: null },
    ] as const) {
      const report = await runDoctor(healthy(options).deps);
      for (const result of report.checks) if (result.hint !== undefined) hints.push(result.hint);
    }
    assert.equal(hints.length, 5, hints.join('\n'));
    for (const hint of hints) assert.doesNotMatch(hint, /init/, hint);
    // Each says what to do with the file instead.
    assert.deepEqual(hints, [
      '~/.config/slack-agent-bridge/agent.env 파일을 만들어 주세요.',
      '~/.config/slack-agent-bridge/agent.env 파일을 한 줄에 KEY=VALUE 하나씩 적도록 고쳐 주세요.',
      '~/.config/slack-agent-bridge/agent.env 파일의 그 줄을 고쳐 주세요.',
      '~/.config/slack-agent-bridge/slack.env 파일을 만들고 두 토큰을 넣어 주세요 (받는 방법: docs/setup-slack-app.md).',
      '~/.config/slack-agent-bridge/discord.env 파일을 만들고 DISCORD_BOT_TOKEN=<봇 토큰> 한 줄을 넣어 주세요.',
    ]);
  });

  it('names init in the hints of a machine of Slack alone as before: the same files there', async () => {
    const { discord: _discord, ...slackAlone } = bothConfig();
    const hints: string[] = [];
    for (const options of [{ agentEnv: null }, { slackEnv: null }] as const) {
      const report = await runDoctor(healthy({ config: slackAlone, daemon: health(), ...options }).deps);
      for (const result of report.checks) if (result.hint !== undefined) hints.push(result.hint);
    }
    assert.deepEqual(hints, [
      'init 명령을 실행하거나 ~/.config/slack-agent-bridge/agent.env 파일을 만들어 주세요.',
      'init 명령을 실행하거나 ~/.config/slack-agent-bridge/slack.env 파일을 만들어 주세요.',
    ]);
  });

  it('asks neither chat service in a run that must not use the network, and says so in the rows that would', async () => {
    const machine = healthy({ deps: { slack: undefined, discord: undefined, live: undefined } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    assert.deepEqual(machine.asked, []);
    assert.equal(
      resultOf(report, 'slack.bot').detail,
      '네트워크를 쓰지 않는 실행이라 Slack에 묻지 않았습니다.',
    );
    for (const id of ASKING_DISCORD) {
      assert.equal(
        resultOf(report, id).detail,
        '네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
        id,
      );
    }
    assert.equal(report.ok, true);
  });

  it('in the form a deploy runs, leaves out the rows of the daemon and the four that ask Discord, and runs the rows of Slack as on a machine of Slack', async () => {
    // A daemon that failed: what it left says nothing about whether the release fits.
    const failed = recordOf({ state: 'failed' }, { state: 'failed' }, { state: 'failed' });
    const machine = fixture({ daemon: failed, deps: { fit: true, live: undefined } });
    const report = await runDoctor(machine.deps);
    assert.deepEqual(ids(report), ROWS);
    const skipped = '배포 전 점검에서는 건너뜁니다.';
    for (const id of ['service', 'health', ...ASKING_DISCORD]) {
      assert.deepEqual([resultOf(report, id).status, resultOf(report, id).detail], ['skip', skipped], id);
    }
    assert.deepEqual(
      [statuses(report)['slack.bot'], statuses(report)['slack.app'], statuses(report)['secrets.discord']],
      ['ok', 'ok', 'ok'],
    );
    assert.deepEqual(machine.asked, [`slack bot ${SLACK_TOKENS[0]}`, `slack app ${SLACK_TOKENS[1]}`]);
    assert.equal(report.ok, true);
  });
});

// ----------------------------------------------------------------------------- the daemon of both

describe('the health check on a machine of both chat services', () => {
  type Service = { loaded: boolean; running?: boolean; pid?: number; lastExitCode?: number };
  const RUNS: Service = { loaded: true, running: true, pid: PID };
  const NOT_LOADED: Service = { loaded: false };

  /** A machine of both whose daemon wrote this record, under this service. */
  const recorded = (record: Health, service: Service = RUNS, deps: Partial<DoctorDeps> = {}): Fixture =>
    fixture({ daemon: record, deps: { service: { status: async () => service as never }, ...deps } });

  const said = async (record: Health, service: Service = RUNS): Promise<(string | undefined)[]> => {
    const row = await check(recorded(record, service), 'health');
    return [row.status, row.detail, row.hint];
  };

  const NOT_ALL = '데몬과 연결되지 않은 채팅 서비스가 있습니다.';
  const LATER = '잠시 뒤 다시 실행해 주세요.';
  const BY_ITSELF = '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.';
  const RESTART = `실패한 채팅 서비스는 원인을 고친 뒤 service restart로 데몬을 다시 시작해야 연결됩니다. 원인은 그 채팅 서비스의 항목과 ${LOGS}`;

  it('passes when the daemon is connected to both, and names both', async () => {
    assert.deepEqual(await said(recordOf({ state: 'connected' }, { state: 'connected' })), [
      'ok',
      `Slack과 Discord에 연결되어 있습니다 (pid ${PID}, 버전 0.1.0+abc1234).`,
      undefined,
    ]);
  });

  it('warns and names each chat service that is not connected, with what the record says of it and, beside a failure, the word of its reason', async () => {
    const ended = { kind: 'ended', reason: 'token_refused' } as const;
    const refused = {
      kind: 'refused',
      reason: 'secrets_unusable',
      sentence: 'what is wrong: what to do',
    } as const;
    const rows: readonly (readonly [
      slack: ServiceHealth,
      discord: ServiceHealth,
      detail: string,
      hint: string,
    ])[] = [
      [{ state: 'starting' }, { state: 'starting' }, 'Slack: 시작하는 중, Discord: 시작하는 중', LATER],
      [{ state: 'connected' }, { state: 'starting' }, 'Discord: 시작하는 중', LATER],
      [{ state: 'starting' }, { state: 'connected' }, 'Slack: 시작하는 중', LATER],
      [{ state: 'disconnected' }, { state: 'connected' }, 'Slack: 연결 끊김', BY_ITSELF],
      [{ state: 'connected' }, { state: 'disconnected' }, 'Discord: 연결 끊김', BY_ITSELF],
      [
        { state: 'disconnected' },
        { state: 'disconnected' },
        'Slack: 연결 끊김, Discord: 연결 끊김',
        BY_ITSELF,
      ],
      [{ state: 'disconnected' }, { state: 'starting' }, 'Slack: 연결 끊김, Discord: 시작하는 중', LATER],
      [{ state: 'stopping' }, { state: 'stopping' }, 'Slack: 멈추는 중, Discord: 멈추는 중', LATER],
      [{ state: 'connected' }, { state: 'failed', why: ended }, 'Discord: 실패 (token_refused)', RESTART],
      [
        { state: 'connected' },
        { state: 'failed', why: refused },
        'Discord: 실패 (secrets_unusable)',
        RESTART,
      ],
      [{ state: 'failed' }, { state: 'connected' }, 'Slack: 실패', RESTART],
      [
        { state: 'failed', why: refused },
        { state: 'starting' },
        'Slack: 실패 (secrets_unusable), Discord: 시작하는 중',
        RESTART,
      ],
      [
        { state: 'stopping' },
        { state: 'failed', why: ended },
        'Slack: 멈추는 중, Discord: 실패 (token_refused)',
        RESTART,
      ],
      [{ state: 'disconnected' }, { state: 'failed' }, 'Slack: 연결 끊김, Discord: 실패', RESTART],
    ];
    for (const [slack, discord, detail, hint] of rows) {
      assert.deepEqual(
        await said(recordOf(slack, discord)),
        ['warn', `${NOT_ALL} ${detail}.`, hint],
        `${slack.state}, ${discord.state}`,
      );
    }
  });

  it('warns of every pair of states but the one in which both are connected, names exactly the chat services that are not connected, and never fails over a daemon that runs', async () => {
    const states: readonly HealthState[] = ['starting', 'connected', 'disconnected', 'stopping'];
    for (const slack of states) {
      for (const discord of states) {
        const [status, detail] = await said(recordOf({ state: slack }, { state: discord }));
        const both = slack === 'connected' && discord === 'connected';
        assert.equal(status, both ? 'ok' : 'warn', `${slack}, ${discord}`);
        assert.equal(/Slack:/.test(detail ?? ''), !both && slack !== 'connected', `${slack}, ${discord}`);
        assert.equal(/Discord:/.test(detail ?? ''), !both && discord !== 'connected', `${slack}, ${discord}`);
      }
    }
    // The same where no service manager keeps the daemon up: a daemon that runs has not failed.
    const [status] = await said(recordOf({ state: 'connected' }, { state: 'failed' }), NOT_LOADED);
    assert.equal(status, 'warn');
  });

  it('says of what a chat service waits for only that it is not connected: the reason beside any state but a failure is not named', async () => {
    const waiting = { kind: 'session_starts', until: '2026-01-01T00:05:00.000Z' } as const;
    assert.deepEqual(await said(recordOf({ state: 'connected' }, { state: 'starting', why: waiting })), [
      'warn',
      `${NOT_ALL} Discord: 시작하는 중.`,
      LATER,
    ]);
    assert.deepEqual(
      await said(recordOf({ state: 'connected' }, { state: 'disconnected', why: { kind: 'unreachable' } })),
      ['warn', `${NOT_ALL} Discord: 연결 끊김.`, BY_ITSELF],
    );
  });

  it('names the reason of a failure only when it is small letters and underscores alone: a word of a later release that is none is not printed', async () => {
    for (const reason of [
      'Token Refused',
      'a reason\nof two lines',
      '<@100000000000000403>',
      `x${'y'.repeat(40)}`,
    ]) {
      const [, detail] = await said(
        recordOf({ state: 'connected' }, { state: 'failed', why: { kind: 'ended', reason } }),
      );
      assert.equal(detail, `${NOT_ALL} Discord: 실패.`, reason);
    }
  });

  it('warns of a daemon that runs with other chat services than the configuration names, and says to start it again, and to deploy first where an older release runs: a record that says nothing of each chat service, or speaks of others', async () => {
    const expected = [
      'warn',
      `실행 중인 데몬(pid ${PID})이 지금 설정과 다른 채팅 서비스 구성으로 돌고 있습니다.`,
      'service restart로 데몬을 다시 시작해 주세요. 두 채팅 서비스를 함께 쓰지 못하는 이전 버전이 돌고 있다면 먼저 이 버전을 배포해 주세요.',
    ];
    const connected: ServiceHealth = { state: 'connected' };
    const records: readonly (readonly [what: string, record: Health])[] = [
      ['a daemon of one chat service that is connected', health()],
      ['a daemon of one chat service that is disconnected', health({ state: 'disconnected' })],
      ['a daemon of one that waits', health({ state: 'starting', why: { kind: 'unreachable' } })],
      ['a record that speaks of one of the two', health({ services: { slack: connected } })],
      ['a record that speaks of the other alone', health({ services: { discord: connected } })],
      [
        'a record that speaks of a third beside the two',
        health({ services: { ...BOTH_CONNECTED, other: connected } }),
      ],
      [
        'a record that speaks of one and of a third',
        health({ services: { slack: connected, other: connected } }),
      ],
    ];
    for (const [what, record] of records) {
      assert.deepEqual(await said(record), expected, what);
      assert.deepEqual(await said(record, NOT_LOADED), expected, what);
    }
  });

  it('says of no record, of a process that is gone and of a daemon that failed what it says on every machine', async () => {
    assert.deepEqual(
      [(await check(fixture(), 'health')).status, (await check(fixture(), 'health')).detail],
      ['warn', '데몬이 남긴 상태 기록이 없습니다.'],
    );
    const gone = recorded(recordOf({ state: 'connected' }, { state: 'connected' }), RUNS, {
      isAlive: () => false,
    });
    const row = await check(gone, 'health');
    assert.deepEqual(
      [row.status, row.detail, row.hint],
      ['fail', `상태를 기록한 데몬(pid ${PID})이 실행 중이 아닙니다.`, LOGS],
    );
    // A process that is gone is told so whatever its record says of its chat services, or does not say.
    const older = await check(recorded(health(), RUNS, { isAlive: () => false }), 'health');
    assert.equal(older.detail, row.detail);

    const failed = recordOf({ state: 'failed' }, { state: 'failed' });
    assert.deepEqual(await said(failed), ['fail', '데몬이 시작하지 못했다고 기록했습니다.', LOGS]);
    assert.deepEqual(await said(failed, NOT_LOADED), ['warn', '데몬의 마지막 시작이 실패했습니다.', LOGS]);
  });

  it('words the reason beside a daemon that failed for the chat service that was lost last, which the record tells by holding the same reason with it', async () => {
    const TOKEN_FILE = '~/.config/slack-agent-bridge/discord.env';
    const ended = { kind: 'ended', reason: 'token_refused' } as const;
    const refused = {
      kind: 'refused',
      reason: 'token_refused',
      sentence: 'Discord refused the bot token: give the bridge a valid one',
    } as const;
    const mend = `${TOKEN_FILE} 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. 고친 뒤 데몬이 다시 시작되면 연결됩니다.`;

    // The connection of Discord ended last, or refused the last start: its own words, as on a machine of Discord.
    assert.deepEqual(
      await said(recordOf({ state: 'failed' }, { state: 'failed', why: ended }, { why: ended })),
      ['fail', 'Discord가 봇 토큰을 거부해 데몬이 멈췄습니다.', mend],
    );
    assert.deepEqual(
      await said(
        recordOf({ state: 'failed' }, { state: 'failed', why: refused }, { why: refused }),
        NOT_LOADED,
      ),
      ['warn', '데몬의 마지막 시작이 실패했습니다. Discord가 봇 토큰을 거부했습니다.', mend],
    );
    // The same word under the other chat service is no word of Discord: it is named, and the log has the rest.
    assert.deepEqual(
      await said(recordOf({ state: 'failed', why: ended }, { state: 'failed' }, { why: ended })),
      ['fail', 'Slack과 연결이 완전히 끝나 데몬이 멈췄습니다 (token_refused).', LOGS],
    );
    assert.deepEqual(
      await said(recordOf({ state: 'failed', why: refused }, { state: 'failed' }, { why: refused })),
      ['fail', '데몬이 시작하지 못했다고 기록했습니다 (token_refused).', LOGS],
    );
    // A reason the record holds with no chat service: of a daemon that knew one chat service alone.
    assert.deepEqual(await said(health({ state: 'failed', why: ended })), [
      'fail',
      '채팅 서비스와 연결이 완전히 끝나 데몬이 멈췄습니다 (token_refused).',
      LOGS,
    ]);
    assert.deepEqual(await said(health({ state: 'failed', why: refused })), [
      'fail',
      '데몬이 시작하지 못했다고 기록했습니다 (token_refused).',
      LOGS,
    ]);
    // A chat service that was set aside earlier keeps its own reason: the one beside the whole decides.
    const aside = {
      kind: 'refused',
      reason: 'secrets_unusable',
      sentence: 'what is wrong: what to do',
    } as const;
    assert.deepEqual(
      await said(recordOf({ state: 'failed', why: aside }, { state: 'failed', why: ended }, { why: ended })),
      ['fail', 'Discord가 봇 토큰을 거부해 데몬이 멈췄습니다.', mend],
    );
  });
});

describe('the health check on a machine of one chat service whose daemon still runs with two', () => {
  it('warns that the daemon runs with other chat services than the configuration names, whichever of the two the configuration kept', async () => {
    for (const kept of ['slack', 'discord'] as const) {
      const { [kept === 'slack' ? 'discord' : 'slack']: _removed, ...config } = bothConfig();
      const machine = fixture({ config, daemon: health({ services: BOTH_CONNECTED }) });
      const row = await check(machine, 'health');
      assert.deepEqual(
        [row.status, row.detail, row.hint],
        [
          'warn',
          `실행 중인 데몬(pid ${PID})이 지금 설정과 다른 채팅 서비스 구성으로 돌고 있습니다.`,
          'service restart로 데몬을 다시 시작해 주세요. 두 채팅 서비스를 함께 쓰지 못하는 이전 버전이 돌고 있다면 먼저 이 버전을 배포해 주세요.',
        ],
        kept,
      );
      // The record of a daemon of that one chat service is told as always.
      const own = await check(fixture({ config, daemon: health() }), 'health');
      assert.equal(
        own.detail,
        `${kept === 'slack' ? 'Slack' : 'Discord'}에 연결되어 있습니다 (pid ${PID}, 버전 0.1.0+abc1234).`,
        kept,
      );
    }
  });
});
