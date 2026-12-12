/**
 * `doctor` on a machine whose configuration names both chat services: which rows its report
 * has and in which order, that each chat service is asked and the ids of both sections are
 * struck out, what the forms that ask less leave out, that no hint names `init`, and what the
 * row `health` says of a daemon of two: of each chat service that is not connected, of a daemon
 * that failed as a whole, and of a daemon that runs with other chat services than the
 * configuration names; and what the rows `health.slack` and `health.discord` say of the
 * connection of that daemon with each chat service: what it is, why, and when the daemon tries
 * a chat service again that it goes on without, or that it does not and what does. What the
 * report of a machine of one chat service says is held by `test/unit/doctor.test.ts` and
 * `test/unit/doctor-discord.test.ts`.
 */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  'health.slack',
  'health.discord',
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

/** The rows only a machine of both has: what its daemon says of its connection with each chat service. */
const OF_EACH_CONNECTION: readonly string[] = ['health.slack', 'health.discord'];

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
    const others = ROWS.filter(
      (id) =>
        !OF_SLACK.includes(id) &&
        !OF_DISCORD.includes(id) &&
        !OF_EACH_CONNECTION.includes(id) &&
        id !== 'health',
    );
    assert.deepEqual(rows(ofBoth, others), rows(ofSlack, others));
    assert.deepEqual(rows(ofBoth, others), rows(ofDiscord, others));
    // A machine of both has the rows of each, and two of its own: one for each connection of its daemon.
    assert.equal(
      ofSlack.checks.length + ofDiscord.checks.length - others.length - 1 + OF_EACH_CONNECTION.length,
      ROWS.length,
    );
    assert.deepEqual(rows(ofSlack, OF_EACH_CONNECTION), [], 'a machine of one has no such row');
    assert.deepEqual(rows(ofDiscord, OF_EACH_CONNECTION), []);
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

  it('names init in no hint about a missing file on a machine of Slack alone either: init changes nothing on a machine that is set up, and the hints say what to do with the same files there', async () => {
    const { discord: _discord, ...slackAlone } = bothConfig();
    const hints: string[] = [];
    for (const options of [{ agentEnv: null }, { slackEnv: null }] as const) {
      const report = await runDoctor(healthy({ config: slackAlone, daemon: health(), ...options }).deps);
      for (const result of report.checks) if (result.hint !== undefined) hints.push(result.hint);
    }
    assert.deepEqual(hints, [
      '~/.config/slack-agent-bridge/agent.env 파일을 만들어 주세요.',
      '~/.config/slack-agent-bridge/slack.env 파일을 만들고 두 토큰을 넣어 주세요 (받는 방법: docs/setup-slack-app.md).',
    ]);
  });

  it('the hints that name init, machine by machine: a hint names a form of init only where that form does on that machine what the hint says', async () => {
    const { discord: _discord, ...slackAlone } = bothConfig();
    const { slack: _slack, ...discordAlone } = bothConfig();
    const text = (config: unknown): string => JSON.stringify(config, null, 2);
    /** A key of Bedrock with a zero-width space a paste brought along. */
    const unseenKey = `AWS_BEARER_TOKEN_BEDROCK="${BEDROCK_KEY}${String.fromCodePoint(0x200b)}"\n`;
    const wrongs: readonly (readonly [what: string, FixtureOptions])[] = [
      ['nothing else is wrong', {}],
      ['slack.env is not there', { slackEnv: null }],
      ['agent.env is not there', { agentEnv: null }],
      ['agent.env holds a key nobody can use', { agentEnv: unseenKey }],
    ];
    /** What stands at config.json, and the rows whose hint names a form of init there, by what else is wrong. */
    const machines: readonly (readonly [
      what: string,
      put: (file: string) => void,
      names: readonly (readonly (readonly [row: string, form: string])[])[],
    ])[] = [
      [
        // `init` sets such a machine up, and writes both secrets files with it.
        'nothing',
        (file) => rmSync(file),
        [
          [['config', 'init']],
          [
            ['config', 'init'],
            ['secrets.slack', 'init'],
          ],
          [['config', 'init']],
          [['config', 'init']],
        ],
      ],
      [
        // `init` changes nothing there, and `init --force` starts the whole machine over: no hint sends an owner there for one file.
        'a configuration of Slack alone',
        (file) => writeFileSync(file, text(slackAlone)),
        [[], [], [], []],
      ],
      // `init` adds Slack there, and `init --force` changes nothing.
      [
        'a configuration of Discord alone',
        (file) => writeFileSync(file, text(discordAlone)),
        [[], [], [], []],
      ],
      // `init` changes nothing there, and `init --force` starts Slack over and writes no agent.env.
      ['a configuration of both', (file) => writeFileSync(file, text(bothConfig())), [[], [], [], []]],
      // No form of init changes a file that cannot be read as a configuration.
      [
        'a configuration of Slack with a key the bridge does not know',
        (file) => writeFileSync(file, text({ ...slackAlone, colour: 'blue' })),
        [[], [], [], []],
      ],
      [
        'a configuration of Slack that lost its last brace',
        (file) => writeFileSync(file, text(slackAlone).slice(0, -1)),
        [[], [], [], []],
      ],
      [
        'a link that leads nowhere',
        (file) => {
          rmSync(file);
          symlinkSync(join(file, '..', 'nowhere.json'), file);
        },
        [[], [], [], []],
      ],
      [
        'a directory',
        (file) => {
          rmSync(file);
          mkdirSync(file);
        },
        [[], [], [], []],
      ],
    ];
    for (const [what, put, names] of machines) {
      for (const [index, [wrong, options]] of wrongs.entries()) {
        const machine = fixture(options);
        put(join(machine.configDir, 'config.json'));

        const report = await runDoctor(machine.deps);

        const named = report.checks.flatMap((result) => {
          const form = /\binit\b(?: --force)?/.exec(result.hint ?? '')?.[0];
          return form === undefined ? [] : [[result.id, form]];
        });
        assert.deepEqual(named, names[index], `${what}; ${wrong}`);
        // No other word of a result names it either.
        for (const result of report.checks) assert.doesNotMatch(result.detail ?? '', /\binit\b/, what);
      }
    }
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

// ----------------------------------------------------------------------------- the connection with each chat service

describe('the rows about the connection of a daemon of both with each chat service', () => {
  type Service = { loaded: boolean; running?: boolean; pid?: number; lastExitCode?: number };
  const RUNS: Service = { loaded: true, running: true, pid: PID };

  /** A machine of both whose daemon wrote this record. */
  const recorded = (record: Health, deps: Partial<DoctorDeps> = {}): Fixture =>
    fixture({ daemon: record, deps: { service: { status: async () => RUNS as never }, ...deps } });

  /** What the two rows say of a record: the row of Slack, and the row of Discord. */
  const rowsOf = async (record: Health, deps: Partial<DoctorDeps> = {}): Promise<CheckResult[]> => {
    const report = await runDoctor(recorded(record, deps).deps);
    return [resultOf(report, 'health.slack'), resultOf(report, 'health.discord')];
  };

  /** What the row of one chat service says of what the record says of it, beside the other that is connected. */
  const said = async (chat: 'slack' | 'discord', of: ServiceHealth): Promise<(string | undefined)[]> => {
    const record =
      chat === 'slack' ? recordOf(of, { state: 'connected' }) : recordOf({ state: 'connected' }, of);
    const [ofSlack, ofDiscord] = await rowsOf(record);
    const row = chat === 'slack' ? ofSlack : ofDiscord;
    return [row?.status, row?.detail, row?.hint];
  };

  /** Run a test with the clock of the machine standing in one place: a time is shown as that clock shows it. */
  const inUtc = async (run: () => Promise<void>): Promise<void> => {
    const before = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      await run();
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  };

  /** The time of the next try as a record holds it, and as the clock of a machine in UTC shows it. */
  const AT = '2026-01-01T00:00:35.000Z';
  const SHOWN = '2026-01-01 00:00:35';

  const SLACK_FILE = '~/.config/slack-agent-bridge/slack.env';
  const DISCORD_FILE = '~/.config/slack-agent-bridge/discord.env';
  const CONFIG_FILE = '~/.config/slack-agent-bridge/config.json';

  const LATER = '잠시 뒤 다시 실행해 주세요.';
  const BY_ITSELF = '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.';
  /** What comes next for a chat service that failed: the daemon tries again by itself, or it does not. */
  const TRIES = `데몬이 스스로 다시 연결을 시도합니다. 다음 시도는 ${SHOWN}입니다.`;
  const NO_TRY_AFTER_REPAIR =
    '데몬은 스스로 다시 시도하지 않으니, 고친 뒤 service restart로 데몬을 다시 시작해 주세요.';
  const NO_TRY = '데몬은 스스로 다시 시도하지 않으니, service restart로 데몬을 다시 시작해 주세요.';
  const CONFIG_NEEDS_RESTART = 'config.json을 고쳤다면 service restart로 데몬을 다시 시작해야 반영됩니다.';

  const WITHOUT_DISCORD = '데몬이 Discord 없이 돌고 있습니다.';
  const NOT_STARTED = {
    slack: '데몬이 Slack 연결을 시작하지 못해 Slack 없이 돌고 있습니다.',
    discord: '데몬이 Discord 연결을 시작하지 못해 Discord 없이 돌고 있습니다.',
  } as const;

  const NEW_TOKEN = `${DISCORD_FILE} 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다.`;
  const SWITCH_ON =
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.';
  const UPDATE =
    '브리지를 새 버전으로 업데이트해 주세요. Discord가 이 버전의 연결 방식을 더는 받지 않습니다.';

  it('are two rows of a machine of both, behind the row about the daemon, each under the name of its chat service, and pass with what the daemon is connected to', async () => {
    const report = await runDoctor(healthy().deps);
    assert.deepEqual(
      report.checks.filter((result) => OF_EACH_CONNECTION.includes(result.id)),
      [
        { id: 'health.slack', title: 'Slack 연결', status: 'ok', detail: 'Slack에 연결되어 있습니다.' },
        { id: 'health.discord', title: 'Discord 연결', status: 'ok', detail: 'Discord에 연결되어 있습니다.' },
      ],
    );
    const at = ids(report).indexOf('health');
    assert.deepEqual(ids(report).slice(at, at + 3), ['health', 'health.slack', 'health.discord']);
    assert.ok(
      formatReport(report).includes(
        '\n✔ Slack 연결: Slack에 연결되어 있습니다.\n✔ Discord 연결: Discord에 연결되어 있습니다.\n',
      ),
    );
  });

  it('warn of a chat service that starts, is disconnected or stops, each in the words the one row has on a machine of that chat service, and say what the daemon waits for where the record says so', async () => {
    await inUtc(async () => {
      const waiting = { kind: 'session_starts', until: '2026-01-01T00:05:00.000Z' } as const;
      const unreachable = { kind: 'unreachable' } as const;
      const few = (subject: string): string =>
        `${subject} 하루에 허용하는 세션 시작 횟수가 얼마 남지 않아 2026-01-01 00:05:00까지 기다렸다가 연결합니다.`;
      const rows: readonly (readonly [
        chat: 'slack' | 'discord',
        of: ServiceHealth,
        detail: string,
        hint: string,
      ])[] = [
        ['slack', { state: 'starting' }, '데몬이 Slack에 연결하는 중입니다.', LATER],
        ['discord', { state: 'starting' }, '데몬이 Discord에 연결하는 중입니다.', LATER],
        [
          'discord',
          { state: 'starting', why: waiting },
          `데몬이 Discord에 연결하는 중입니다. ${few('Discord가')}`,
          '그 시각이 지난 뒤 다시 실행해 주세요.',
        ],
        [
          'discord',
          { state: 'starting', why: unreachable },
          '데몬이 Discord에 연결하는 중입니다. Discord에 연결하지 못해 계속 다시 시도하고 있습니다.',
          '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.',
        ],
        ['slack', { state: 'disconnected' }, '데몬이 Slack과 연결이 끊긴 상태입니다.', BY_ITSELF],
        ['discord', { state: 'disconnected' }, '데몬이 Discord와 연결이 끊긴 상태입니다.', BY_ITSELF],
        [
          'discord',
          { state: 'disconnected', why: unreachable },
          '데몬이 Discord와 연결이 끊긴 상태입니다. Discord에 연결하지 못해 계속 다시 시도하고 있습니다.',
          '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.',
        ],
        [
          'discord',
          { state: 'disconnected', why: waiting },
          `데몬이 Discord와 연결이 끊긴 상태입니다. ${few('Discord가')}`,
          '그 시각이 지난 뒤 다시 실행해 주세요.',
        ],
        ['slack', { state: 'stopping' }, '데몬이 멈추는 중입니다.', LATER],
        // What a daemon that stops waited for is not said, and a reason of a failure beside another state is none.
        ['discord', { state: 'stopping', why: unreachable }, '데몬이 멈추는 중입니다.', LATER],
        [
          'discord',
          { state: 'disconnected', why: { kind: 'ended', reason: 'token_refused' } },
          '데몬이 Discord와 연결이 끊긴 상태입니다.',
          BY_ITSELF,
        ],
        // A time of a try beside a chat service that has not failed says nothing.
        ['slack', { state: 'starting', retryAt: AT }, '데몬이 Slack에 연결하는 중입니다.', LATER],
      ];
      for (const [chat, of, detail, hint] of rows) {
        assert.deepEqual(await said(chat, of), ['warn', detail, hint], `${chat} ${JSON.stringify(of)}`);
      }
    });
  });

  it('say of a chat service of Discord that failed why, in the words a machine of Discord has for it, that the daemon runs on without it, what to repair, and that the daemon tries again by itself and when', async () => {
    await inUtc(async () => {
      const ended = (reason: string): ServiceHealth => ({
        state: 'failed',
        why: { kind: 'ended', reason },
        retryAt: AT,
      });
      const refused = (reason: string): ServiceHealth => ({
        state: 'failed',
        why: { kind: 'refused', reason, sentence: 'what is wrong: what to do' },
        retryAt: AT,
      });
      const rows: readonly (readonly [of: ServiceHealth, detail: string, hint: string])[] = [
        [ended('token_refused'), `Discord가 봇 토큰을 거부해 ${WITHOUT_DISCORD}`, `${NEW_TOKEN} ${TRIES}`],
        [
          ended('intents_not_allowed'),
          `Discord가 봇이 요청한 인텐트를 허용하지 않아 ${WITHOUT_DISCORD}`,
          `${SWITCH_ON} ${TRIES}`,
        ],
        [
          ended('no_token'),
          `봇 토큰을 Discord에 보낼 수 없어 ${WITHOUT_DISCORD}`,
          `${DISCORD_FILE} 파일의 DISCORD_BOT_TOKEN 값을 확인해 주세요. ${TRIES}`,
        ],
        [
          ended('no_identity'),
          `Discord가 봇이 누구인지 알려 주지 않아 ${WITHOUT_DISCORD}`,
          `${TRIES} 같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.`,
        ],
        [
          ended('a_reason_of_a_later_release'),
          'Discord와 연결이 완전히 끝나 데몬이 Discord 없이 돌고 있습니다 (a_reason_of_a_later_release).',
          `${LOGS} ${TRIES}`,
        ],
        [
          refused('token_refused'),
          `${NOT_STARTED.discord} Discord가 봇 토큰을 거부했습니다.`,
          `${NEW_TOKEN} ${TRIES}`,
        ],
        [
          refused('no_token'),
          `${NOT_STARTED.discord} Discord에 보낼 수 있는 봇 토큰이 없습니다.`,
          `${DISCORD_FILE} 파일의 DISCORD_BOT_TOKEN 값을 확인해 주세요. ${TRIES}`,
        ],
        [
          refused('no_bot'),
          `${NOT_STARTED.discord} Discord가 봇이 누구인지 알려 주지 않았습니다.`,
          `${TRIES} 같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.`,
        ],
        [
          refused('no_application'),
          `${NOT_STARTED.discord} Discord가 봇이 어느 애플리케이션에 속하는지 알려 주지 않았습니다.`,
          `${TRIES} 같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.`,
        ],
        [
          refused('message_content_off'),
          `${NOT_STARTED.discord} 애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.`,
          `${SWITCH_ON} ${TRIES}`,
        ],
        [
          refused('no_machine_channel'),
          `${NOT_STARTED.discord} 설정에 적힌 머신 채널이 설정에 적힌 서버의 텍스트 채널이 아니거나 봇이 볼 수 없는 채널입니다.`,
          `${CONFIG_FILE} 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. ${TRIES} ${CONFIG_NEEDS_RESTART}`,
        ],
        [
          refused('other_bot'),
          `${NOT_STARTED.discord} 게이트웨이가 알려 준 봇이나 애플리케이션이 HTTP API가 알려 준 것과 다릅니다.`,
          `${TRIES} 시작하는 동안 토큰이 바뀌었습니다.`,
        ],
        [
          refused('other_application'),
          `${NOT_STARTED.discord} 봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다.`,
          `${DISCORD_FILE} 파일의 DISCORD_BOT_TOKEN과 ${CONFIG_FILE} 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. ${TRIES} ${CONFIG_NEEDS_RESTART}`,
        ],
        [
          refused('secrets_unusable'),
          `${NOT_STARTED.discord} ${DISCORD_FILE} 파일을 쓸 수 없습니다.`,
          `${DISCORD_FILE} 파일을 고쳐 주세요. 무엇이 잘못되었는지는 Discord 토큰 파일 항목과 로그에 있습니다. ${TRIES}`,
        ],
        [
          refused('a_word_of_a_later_release'),
          '데몬이 Discord 연결을 시작하지 못해 Discord 없이 돌고 있습니다 (a_word_of_a_later_release).',
          `${LOGS} ${TRIES}`,
        ],
        [{ state: 'failed', retryAt: AT }, NOT_STARTED.discord, `${LOGS} ${TRIES}`],
      ];
      for (const [of, detail, hint] of rows) {
        assert.deepEqual(await said('discord', of), ['warn', detail, hint], JSON.stringify(of.why));
      }
    });
  });

  it('say that the daemon does not try again, and that service restart starts it again, where the record names no time of a try: after an end only the gateway could show whose one try failed, and after a close code that only another version mends, of which the hint says to update', async () => {
    const ended = (reason: string): ServiceHealth => ({ state: 'failed', why: { kind: 'ended', reason } });
    const refused = (reason: string): ServiceHealth => ({
      state: 'failed',
      why: { kind: 'refused', reason, sentence: 'what is wrong: what to do' },
    });
    const rows: readonly (readonly [of: ServiceHealth, detail: string, hint: string])[] = [
      [
        ended('intents_not_allowed'),
        `Discord가 봇이 요청한 인텐트를 허용하지 않아 ${WITHOUT_DISCORD}`,
        `${SWITCH_ON} ${NO_TRY_AFTER_REPAIR}`,
      ],
      [
        ended('token_refused'),
        `Discord가 봇 토큰을 거부해 ${WITHOUT_DISCORD}`,
        `${NEW_TOKEN} ${NO_TRY_AFTER_REPAIR}`,
      ],
      [
        ended('no_identity'),
        `Discord가 봇이 누구인지 알려 주지 않아 ${WITHOUT_DISCORD}`,
        `${NO_TRY} 같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.`,
      ],
      [ended('close_code'), `Discord가 다시 연결할 수 없다는 코드로 연결을 닫아 ${WITHOUT_DISCORD}`, UPDATE],
      [
        refused('other_bot'),
        `${NOT_STARTED.discord} 게이트웨이가 알려 준 봇이나 애플리케이션이 HTTP API가 알려 준 것과 다릅니다.`,
        `${NO_TRY} 시작하는 동안 토큰이 바뀌었습니다.`,
      ],
      [
        refused('no_machine_channel'),
        `${NOT_STARTED.discord} 설정에 적힌 머신 채널이 설정에 적힌 서버의 텍스트 채널이 아니거나 봇이 볼 수 없는 채널입니다.`,
        `${CONFIG_FILE} 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. ${NO_TRY_AFTER_REPAIR}`,
      ],
      [{ state: 'failed' }, NOT_STARTED.discord, `${LOGS} ${NO_TRY}`],
    ];
    for (const [of, detail, hint] of rows) {
      assert.deepEqual(await said('discord', of), ['warn', detail, hint], JSON.stringify(of.why));
    }
    // The update is the hint of that close code with a time of a try as well: no try mends it.
    assert.deepEqual((await said('discord', { ...ended('close_code'), retryAt: AT })).slice(2), [UPDATE]);
  });

  it('say of Slack that failed why in words of its own: that Slack refused the app token, which its connection says when it ends for good, that its secrets file cannot be used, or that its start failed, for which the log has the reason', async () => {
    await inUtc(async () => {
      const appToken = `${SLACK_FILE} 파일의 SLACK_APP_TOKEN에 유효한 앱 토큰을 넣고, Slack 앱이 워크스페이스에 설치되어 켜져 있는지 확인해 주세요.`;
      const rows: readonly (readonly [of: ServiceHealth, detail: string, hint: string])[] = [
        [
          { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' }, retryAt: AT },
          'Slack이 앱 토큰을 거부해 데몬이 Slack 없이 돌고 있습니다.',
          `${appToken} ${TRIES}`,
        ],
        [
          { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' } },
          'Slack이 앱 토큰을 거부해 데몬이 Slack 없이 돌고 있습니다.',
          `${appToken} ${NO_TRY_AFTER_REPAIR}`,
        ],
        // A start of Slack that failed says no reason: the log has it, and the rows that ask Slack.
        [{ state: 'failed', retryAt: AT }, NOT_STARTED.slack, `${LOGS} ${TRIES}`],
        [
          {
            state: 'failed',
            why: { kind: 'refused', reason: 'secrets_unusable', sentence: 'what is wrong: what to do' },
            retryAt: AT,
          },
          `${NOT_STARTED.slack} ${SLACK_FILE} 파일을 쓸 수 없습니다.`,
          `${SLACK_FILE} 파일을 고쳐 주세요. 무엇이 잘못되었는지는 Slack 토큰 파일 항목과 로그에 있습니다. ${TRIES}`,
        ],
        // A word of Discord under Slack is no word of Slack: it is named, and the log has the rest.
        [
          { state: 'failed', why: { kind: 'ended', reason: 'token_refused' }, retryAt: AT },
          'Slack과 연결이 완전히 끝나 데몬이 Slack 없이 돌고 있습니다 (token_refused).',
          `${LOGS} ${TRIES}`,
        ],
        [
          {
            state: 'failed',
            why: { kind: 'refused', reason: 'token_refused', sentence: 'what is wrong: what to do' },
          },
          '데몬이 Slack 연결을 시작하지 못해 Slack 없이 돌고 있습니다 (token_refused).',
          `${LOGS} ${NO_TRY}`,
        ],
      ];
      for (const [of, detail, hint] of rows) {
        assert.deepEqual(await said('slack', of), ['warn', detail, hint], JSON.stringify(of));
      }
    });
  });

  it('show the time of the next try as the clock of the machine shows it, wherever the machine stands, and name no time where the record holds none that can be read', async () => {
    const of: ServiceHealth = {
      state: 'failed',
      why: { kind: 'ended', reason: 'token_refused' },
      retryAt: AT,
    };
    const zones: readonly (readonly [zone: string, shown: string])[] = [
      ['Asia/Seoul', '2026-01-01 09:00:35'],
      ['America/New_York', '2025-12-31 19:00:35'],
      ['UTC', '2026-01-01 00:00:35'],
    ];
    const before = process.env.TZ;
    try {
      for (const [zone, shown] of zones) {
        process.env.TZ = zone;
        const [, , hint] = await said('discord', of);
        assert.equal(
          hint,
          `${NEW_TOKEN} 데몬이 스스로 다시 연결을 시도합니다. 다음 시도는 ${shown}입니다.`,
          zone,
        );
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
    for (const retryAt of ['soon', '2026-13-45T99:00:00Z', `<@${OWNER}>`]) {
      const [, , hint] = await said('discord', { ...of, retryAt });
      assert.equal(hint, `${NEW_TOKEN} 데몬이 스스로 다시 연결을 시도합니다.`, retryAt);
    }
  });

  it('say that the daemon is trying at this moment, and to run the check again in a moment, where the time the record names for a try is not after the time the record was written: the daemon writes its record when a try begins, with the time it began, and no time that has passed is named as the next try', async () => {
    await inUtc(async () => {
      const NOW = '데몬이 지금 다시 연결을 시도하고 있으니, 잠시 뒤 다시 실행해 주세요.';
      const tokenRefused: ServiceHealth = {
        state: 'failed',
        why: { kind: 'ended', reason: 'token_refused' },
        retryAt: AT,
      };
      /** The hint of the row of a chat service that failed, in a record that was written at a time. */
      const hintAt = async (
        chat: 'slack' | 'discord',
        of: ServiceHealth,
        updatedAt: string,
      ): Promise<string | undefined> => {
        const up: ServiceHealth = { state: 'connected' };
        const record = chat === 'slack' ? recordOf(of, up, { updatedAt }) : recordOf(up, of, { updatedAt });
        const [ofSlack, ofDiscord] = await rowsOf(record);
        const row = chat === 'slack' ? ofSlack : ofDiscord;
        assert.equal(row?.status, 'warn');
        return row?.hint;
      };

      // Written when the try began, a moment later, or hours later while the try is still under way.
      for (const updatedAt of [AT, '2026-01-01T00:00:35.001Z', '2026-01-01T03:00:00.000Z']) {
        assert.equal(await hintAt('discord', tokenRefused, updatedAt), `${NEW_TOKEN} ${NOW}`, updatedAt);
      }
      // A record that is older than the time it names, by however little, names a try to come.
      assert.equal(
        await hintAt('discord', tokenRefused, '2026-01-01T00:00:34.999Z'),
        `${NEW_TOKEN} ${TRIES}`,
      );

      // The sentence stands where each hint says what comes next.
      const refused = (reason: string): ServiceHealth => ({
        state: 'failed',
        why: { kind: 'refused', reason, sentence: 'what is wrong: what to do' },
        retryAt: AT,
      });
      const rows: readonly (readonly [chat: 'slack' | 'discord', of: ServiceHealth, hint: string])[] = [
        [
          'slack',
          { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' }, retryAt: AT },
          `${SLACK_FILE} 파일의 SLACK_APP_TOKEN에 유효한 앱 토큰을 넣고, Slack 앱이 워크스페이스에 설치되어 켜져 있는지 확인해 주세요. ${NOW}`,
        ],
        ['slack', { state: 'failed', retryAt: AT }, `${LOGS} ${NOW}`],
        [
          'slack',
          refused('secrets_unusable'),
          `${SLACK_FILE} 파일을 고쳐 주세요. 무엇이 잘못되었는지는 Slack 토큰 파일 항목과 로그에 있습니다. ${NOW}`,
        ],
        [
          'discord',
          refused('no_machine_channel'),
          `${CONFIG_FILE} 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. ${NOW} ${CONFIG_NEEDS_RESTART}`,
        ],
        ['discord', refused('other_bot'), `${NOW} 시작하는 동안 토큰이 바뀌었습니다.`],
        // No try mends that close code: the hint is the update, whatever the record says of a try.
        ['discord', { state: 'failed', why: { kind: 'ended', reason: 'close_code' }, retryAt: AT }, UPDATE],
      ];
      for (const [chat, of, hint] of rows) {
        assert.equal(await hintAt(chat, of, AT), hint, `${chat} ${JSON.stringify(of.why)}`);
      }

      // A time nobody can read is after no other and before none: where it is the time of the
      // try, the row names none, and where it is the time of the record, the try is one to come.
      assert.equal(
        await hintAt('discord', { ...tokenRefused, retryAt: 'soon' }, AT),
        `${NEW_TOKEN} 데몬이 스스로 다시 연결을 시도합니다.`,
      );
      assert.equal(await hintAt('discord', tokenRefused, 'a while ago'), `${NEW_TOKEN} ${TRIES}`);
    });
  });

  it('say of a chat service the daemon goes on without that it may fail again, and of no daemon that it stops again: where Discord did not say who the bot is, the hint ends as the hints of the refusals end, whatever comes next, and no row of a daemon that runs holds a word of a daemon that stopped', async () => {
    await inUtc(async () => {
      const NOW = '데몬이 지금 다시 연결을 시도하고 있으니, 잠시 뒤 다시 실행해 주세요.';
      const OR_UPDATE = '같은 이유로 또 실패하면 브리지를 새 버전으로 업데이트해야 합니다.';
      const noIdentity = { kind: 'ended', reason: 'no_identity' } as const;
      const up: ServiceHealth = { state: 'connected' };
      /** The row of Discord for a record that says this of it, written at a time. */
      const rowAt = async (of: ServiceHealth, updatedAt?: string): Promise<CheckResult | undefined> => {
        const record = updatedAt === undefined ? recordOf(up, of) : recordOf(up, of, { updatedAt });
        return (await rowsOf(record))[1];
      };
      const rows: readonly (readonly [what: string, row: CheckResult | undefined, next: string])[] = [
        ['a try to come', await rowAt({ state: 'failed', why: noIdentity, retryAt: AT }), TRIES],
        ['a try under way', await rowAt({ state: 'failed', why: noIdentity, retryAt: AT }, AT), NOW],
        ['no try', await rowAt({ state: 'failed', why: noIdentity }), NO_TRY],
      ];
      for (const [what, row, next] of rows) {
        assert.deepEqual(
          [row?.status, row?.detail, row?.hint],
          ['warn', `Discord가 봇이 누구인지 알려 주지 않아 ${WITHOUT_DISCORD}`, `${next} ${OR_UPDATE}`],
          what,
        );
      }

      // A daemon of both that stopped over the same end, because no chat service was left, is one
      // that may stop again: the row about the daemon says so, as on a machine of Discord alone.
      const stopped = recordOf(
        { state: 'failed' },
        { state: 'failed', why: noIdentity },
        { why: noIdentity },
      );
      const ofTheDaemon = await check(recorded(stopped), 'health');
      assert.deepEqual(
        [ofTheDaemon.status, ofTheDaemon.detail, ofTheDaemon.hint],
        [
          'fail',
          'Discord가 봇이 누구인지 알려 주지 않아 데몬이 멈췄습니다.',
          '데몬을 다시 시작해 주세요. 같은 이유로 또 멈추면 브리지를 새 버전으로 업데이트해야 합니다.',
        ],
      );

      // Every reason a connection of either chat service can give, with a try and without one:
      // the daemon of these rows runs, and none of them says that it stopped or may stop.
      const reasons = [
        'token_refused',
        'intents_not_allowed',
        'close_code',
        'no_token',
        'no_identity',
        'app_token_refused',
        'no_bot',
        'no_application',
        'message_content_off',
        'no_machine_channel',
        'other_bot',
        'other_application',
        'secrets_unusable',
        'a_word_of_a_later_release',
      ];
      for (const chat of ['slack', 'discord'] as const) {
        for (const reason of reasons) {
          for (const why of [
            { kind: 'ended', reason } as const,
            { kind: 'refused', reason, sentence: 'what is wrong: what to do' } as const,
          ]) {
            for (const retryAt of [AT, undefined]) {
              const of: ServiceHealth =
                retryAt === undefined ? { state: 'failed', why } : { state: 'failed', why, retryAt };
              const [status, detail, hint] = await said(chat, of);
              assert.equal(status, 'warn', `${chat} ${why.kind} ${reason}`);
              assert.doesNotMatch(`${detail} ${hint}`, /멈추|멈췄/, `${chat} ${why.kind} ${reason}`);
            }
          }
        }
      }
    });
  });

  it('never fail, whatever the record says of a chat service: a daemon that runs has not failed, and the report of such a machine stands or falls by its other rows', async () => {
    const worst = recordOf(
      { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' } },
      { state: 'connected' },
    );
    for (const service of [RUNS, { loaded: false }, { loaded: true, running: false }] as Service[]) {
      const report = await runDoctor(
        fixture({ daemon: worst, deps: { service: { status: async () => service as never } } }).deps,
      );
      assert.deepEqual(
        OF_EACH_CONNECTION.map((id) => resultOf(report, id).status),
        ['warn', 'ok'],
        JSON.stringify(service),
      );
    }
  });

  it('are skipped where there is no record of a daemon that lives and speaks of exactly the chat services of the configuration: the row about the daemon says what is wrong', async () => {
    const NO_RECORD = '데몬이 남긴 상태 기록이 없어 건너뜁니다.';
    const NOT_RUNNING = '데몬이 돌고 있지 않아 건너뜁니다.';
    const OTHER_SERVICES = '실행 중인 데몬이 지금 설정과 다른 채팅 서비스 구성으로 돌고 있어 건너뜁니다.';
    const connected: ServiceHealth = { state: 'connected' };
    const skipped = async (machine: Fixture): Promise<(string | undefined)[][]> => {
      const report = await runDoctor(machine.deps);
      return OF_EACH_CONNECTION.map((id) => {
        const { status, detail, hint } = resultOf(report, id);
        return [status, detail, hint];
      });
    };
    const twice = (detail: string): (string | undefined)[][] => [
      ['skip', detail, undefined],
      ['skip', detail, undefined],
    ];

    assert.deepEqual(await skipped(fixture()), twice(NO_RECORD));
    const failed = recordOf(
      { state: 'failed' },
      { state: 'failed', why: { kind: 'ended', reason: 'token_refused' } },
    );
    assert.deepEqual(await skipped(recorded(failed)), twice(NOT_RUNNING));
    const gone = recorded(recordOf(connected, { state: 'failed', retryAt: '2026-01-01T00:00:35.000Z' }), {
      isAlive: () => false,
    });
    assert.deepEqual(await skipped(gone), twice(NOT_RUNNING));
    for (const record of [
      health(),
      health({ services: { slack: connected } }),
      health({ services: { discord: connected } }),
      health({ services: { ...BOTH_CONNECTED, other: connected } }),
      health({ services: { slack: connected, other: connected } }),
    ]) {
      assert.deepEqual(
        await skipped(recorded(record)),
        twice(OTHER_SERVICES),
        JSON.stringify(record.services),
      );
    }
    // In the form a deploy runs they are left out as every row of the daemon that runs now.
    const fit = fixture({ daemon: failed, deps: { fit: true, live: undefined } });
    assert.deepEqual(await skipped(fit), twice('배포 전 점검에서는 건너뜁니다.'));
  });

  it('say of each chat service what the one record says that the row about the daemon read, and hold no id of either section and nothing but a plain word of what the record names as a reason', async () => {
    const quoting = `${OWNER} ${SLACK_OWNER} ${DISCORD_TOKEN}`;
    const record = recordOf(
      { state: 'failed', why: { kind: 'ended', reason: quoting } },
      {
        state: 'failed',
        why: { kind: 'refused', reason: `x${SERVER}`, sentence: quoting },
        retryAt: quoting,
      },
      { state: 'disconnected' },
    );
    const report = await runDoctor(recorded(record).deps);
    const text = everythingSaid(report);
    for (const planted of [...IDS_OF_THE_CONFIGURATION, DISCORD_TOKEN]) {
      assert.equal(text.includes(planted), false, planted);
    }
    assert.equal(
      resultOf(report, 'health.slack').detail,
      'Slack과 연결이 완전히 끝나 데몬이 Slack 없이 돌고 있습니다.',
    );
    assert.equal(resultOf(report, 'health.discord').detail, NOT_STARTED.discord);
  });

  it('speak of the record the row about the daemon read, also where the daemon has written its file again meanwhile: the rows of one report say the same of a chat service', async () => {
    const read = recordOf(
      { state: 'connected' },
      { state: 'failed', why: { kind: 'ended', reason: 'token_refused' }, retryAt: AT },
    );
    const machine = recorded(read);
    let asked = 0;
    const report = await runDoctor({
      ...machine.deps,
      // The daemon has the chat service back and writes its file while the run asks about its process.
      isAlive: (pid) => {
        asked += 1;
        writeHealth(healthFile(machine.stateDir), recordOf({ state: 'connected' }, { state: 'connected' }));
        return pid === PID;
      },
    });
    assert.ok(asked > 0, 'the run never asked whether the process lives');
    assert.equal(
      resultOf(report, 'health').detail,
      '데몬과 연결되지 않은 채팅 서비스가 있습니다. Discord: 실패 (token_refused).',
    );
    assert.deepEqual(
      [resultOf(report, 'health.slack').status, resultOf(report, 'health.discord').status],
      ['ok', 'warn'],
    );
    assert.equal(resultOf(report, 'health.discord').detail, `Discord가 봇 토큰을 거부해 ${WITHOUT_DISCORD}`);
  });
});

describe('the row about a daemon of both, of a chat service that failed and is tried again', () => {
  const NOT_ALL = '데몬과 연결되지 않은 채팅 서비스가 있습니다.';
  const AT = '2026-01-01T00:00:35.000Z';
  const TRIED_AGAIN =
    '실패한 채팅 서비스는 데몬이 스스로 다시 연결을 시도합니다. 원인과 다음 시도 시각은 그 채팅 서비스의 연결 항목을 확인해 주세요.';
  const RESTART = `실패한 채팅 서비스는 원인을 고친 뒤 service restart로 데몬을 다시 시작해야 연결됩니다. 원인은 그 채팅 서비스의 항목과 ${LOGS}`;
  const ended = { kind: 'ended', reason: 'token_refused' } as const;

  const said = async (record: Health): Promise<(string | undefined)[]> => {
    const row = await check(fixture({ daemon: record }), 'health');
    return [row.status, row.detail, row.hint];
  };

  it('says that the daemon tries again by itself, and points to the rows of the connections, where the record names the time of a try of every chat service that failed; where one names none, it says as before that only a restart mends it', async () => {
    const rows: readonly (readonly [
      slack: ServiceHealth,
      discord: ServiceHealth,
      detail: string,
      hint: string,
    ])[] = [
      [
        { state: 'connected' },
        { state: 'failed', why: ended, retryAt: AT },
        'Discord: 실패 (token_refused)',
        TRIED_AGAIN,
      ],
      [{ state: 'failed', retryAt: AT }, { state: 'connected' }, 'Slack: 실패', TRIED_AGAIN],
      [
        { state: 'failed', retryAt: AT },
        { state: 'starting' },
        'Slack: 실패, Discord: 시작하는 중',
        TRIED_AGAIN,
      ],
      // A time that nobody can read is still the word of a daemon that tries again.
      [{ state: 'connected' }, { state: 'failed', retryAt: 'soon' }, 'Discord: 실패', TRIED_AGAIN],
      [{ state: 'connected' }, { state: 'failed', why: ended }, 'Discord: 실패 (token_refused)', RESTART],
      // A time beside a chat service that has not failed says nothing of one that has.
      [
        { state: 'disconnected', retryAt: AT },
        { state: 'failed' },
        'Slack: 연결 끊김, Discord: 실패',
        RESTART,
      ],
    ];
    for (const [slack, discord, detail, hint] of rows) {
      assert.deepEqual(
        await said(recordOf(slack, discord)),
        ['warn', `${NOT_ALL} ${detail}.`, hint],
        `${JSON.stringify(slack)}, ${JSON.stringify(discord)}`,
      );
    }
  });
});

describe('the row about the daemon on a machine of Slack whose connection ended for good', () => {
  it('says that Slack refused the app token and that the daemon stopped, and what to do about it, in the place of its words about a start that failed; any other reason is named by its word, as before', async () => {
    const { discord: _discord, ...slackAlone } = bothConfig();
    const SLACK_FILE = '~/.config/slack-agent-bridge/slack.env';
    const said = async (
      reason: string,
      service: { loaded: boolean; running?: boolean; pid?: number },
    ): Promise<(string | undefined)[]> => {
      const machine = fixture({
        config: slackAlone,
        daemon: health({ state: 'failed', why: { kind: 'ended', reason } }),
        deps: { service: { status: async () => service as never } },
      });
      const report = await runDoctor(machine.deps);
      assert.deepEqual(
        ids(report).filter((id) => OF_EACH_CONNECTION.includes(id)),
        [],
        'a machine of one has no row for a connection',
      );
      const row = resultOf(report, 'health');
      return [row.status, row.detail, row.hint];
    };
    const mend = `${SLACK_FILE} 파일의 SLACK_APP_TOKEN에 유효한 앱 토큰을 넣고, Slack 앱이 워크스페이스에 설치되어 켜져 있는지 확인해 주세요. 고친 뒤 데몬이 다시 시작되면 연결됩니다.`;
    assert.deepEqual(await said('app_token_refused', { loaded: true, running: true, pid: PID }), [
      'fail',
      'Slack이 앱 토큰을 거부해 데몬이 멈췄습니다.',
      mend,
    ]);
    assert.deepEqual(await said('app_token_refused', { loaded: false }), [
      'warn',
      'Slack이 앱 토큰을 거부해 데몬이 멈췄습니다.',
      mend,
    ]);
    assert.deepEqual(await said('token_refused', { loaded: true, running: true, pid: PID }), [
      'fail',
      'Slack과 연결이 완전히 끝나 데몬이 멈췄습니다 (token_refused).',
      LOGS,
    ]);
  });
});
