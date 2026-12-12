/**
 * The command line on a machine whose configuration names Discord, run as a program: `init`
 * adds Slack to the machine, and begins by asking for the tokens of Slack, `init --force`
 * changes nothing there, `init --discord`
 * says that the machine is set up and names the command that starts a machine of Discord over,
 * `project` works on the configuration and keeps its section, and `run` looks for `discord.env`
 * and for no other secrets file of a chat service. No command here gets as far as a connection.
 * `init --discord`, the conversation that sets a machine up for Discord: what the command line
 * understands of it, what it hands the conversation, and what it loads for it; the conversation
 * itself is held by `test/unit/init-discord.test.ts`. And `doctor`, run in this process with
 * the checks that need a program of the system and the real turn replaced: in the form a deploy
 * runs it passes and loads no check of Slack and none of Discord, and with `--live` the real
 * turn is handed the configuration of the machine. A plain `doctor` asks Discord with the token
 * of `discord.env` and the machine channel of the configuration, through a module it loads only
 * then; `--offline` asks nothing. Once the real questions are asked, of a stand-in Discord on
 * this machine. `doctor` does not ask for the app manifest of Slack on such a machine, and
 * neither does an `init` that changes nothing; an `init` that goes on to set Slack up, to add
 * it or to start it over asks for it. Everything else about the command line is held by
 * `test/unit/cli.test.ts`, and a machine of both by `test/unit/cli-both.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import type { PairingOptions } from '../../src/adapters/discord-pairing.ts';
import { PAIRING_CODE_DIGITS, pairInChannel, proveChannel } from '../../src/adapters/discord-pairing.ts';
import type { ServiceStatus } from '../../src/adapters/service-launchd.ts';
import { requiredBotScopes } from '../../src/adapters/slack-check.ts';
import type { TerminalPrompter } from '../../src/adapters/terminal.ts';
import { type CliIo, createCommands, type Modules, main, processWiring, type Wiring } from '../../src/cli.ts';
import { bridgePaths } from '../../src/config.ts';
import type { DoctorDeps } from '../../src/doctor.ts';
import type { DiscordInitDeps, InitResult } from '../../src/init.ts';
import { importClaudeSettings, runDiscordInit } from '../../src/init.ts';
import { BOT_TOKEN, FakeDiscord, IDS, ROUTES } from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// One test here asks the real questions to Discord, of a stand-in on 127.0.0.1. Nothing may reach
// the real service: every connection of this process that is not loopback is refused and counted,
// and the count is asserted to be zero when the file is done.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a command tried to leave the machine');
});

const REPO = join(import.meta.dirname, '..', '..');
const CLI = join(REPO, 'src', 'cli.ts');

/** The configuration of a machine of Discord, as its owner wrote it by hand. */
const SECTION = {
  guildId: '100000000000000701',
  channelId: '100000000000000702',
  ownerUserId: '100000000000000703',
  applicationId: '100000000000000704',
};
const CONFIG = `${JSON.stringify(
  {
    machine: { name: 'test' },
    discord: SECTION,
    defaults: { agent: 'claude', project: 'agent-scratch' },
    projects: { 'agent-scratch': { path: '~/agent-scratch' } },
    agents: { claude: { model: 'a-model', region: 'us-east-1' } },
  },
  null,
  2,
)}\n`;

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A home directory with the configuration of a machine of Discord, removed afterwards. */
function machine(): { home: string; configDir: string; stateDir: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-cli-discord-')));
  scratches.push(home);
  const { configDir, stateDir } = bridgePaths(home);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'agent-scratch'));
  mkdirSync(join(home, 'tmp'));
  writeFileSync(join(configDir, 'config.json'), CONFIG, { mode: 0o644 });
  return { home, configDir, stateDir };
}

/** Puts a secrets file in its place, for its owner alone. */
function secrets(file: string, text: string): void {
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/**
 * Run `node src/cli.ts` with these arguments and nothing of this process's environment, started
 * in `cwd`. The program gets no input: a question it asked would never be answered.
 */
function program(
  args: readonly string[],
  home: string,
  cwd: string = home,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: join(home, 'tmp') },
        cwd,
        encoding: 'utf8',
        timeout: 100_000,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        const status: unknown = error === null ? 0 : error.code;
        resolveRun({ code: typeof status === 'number' ? status : null, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** What every form of `init` says of a `config.json` that is there and cannot be read as a configuration. */
const UNREADABLE =
  'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.';
/** How a machine is set up from the beginning all the same, as the conversation for Slack names it. */
const FROM_THE_BEGINNING =
  '설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 init을 실행해 주세요.';
/** What `init --force` says on a machine of Discord alone. */
const DISCORD_STAYS: readonly string[] = [
  '이 머신은 Discord로 설정되어 있어 아무것도 바꾸지 않았습니다. Slack을 더하려면 --force 없이 init을 실행해 주세요.',
  'Discord 대신 Slack을 쓰려면 Slack을 더한 뒤 init --discord --remove로 Discord를 빼 주세요.',
];

describe('the command line on a machine of Discord', { timeout: 120_000 }, () => {
  it('init: adds Slack to the machine: says so and asks for the bot token of Slack first, and with no input ends with nothing written and exit code 1', async () => {
    const { home, configDir } = machine();
    assert.deepEqual(await program(['init'], home), {
      code: 1,
      stdout:
        'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.\n봇 토큰 (xoxb-로 시작, 입력은 화면에 보이지 않습니다): \n입력이 끝나 설정을 중단합니다.\n설정 파일은 쓰지 않았습니다.\n',
      stderr: '',
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
    assert.deepEqual(namesIn(home), ['.config', 'agent-scratch', 'tmp']);
  });

  it('init where the configuration of Discord breaks a rule: adds nothing, says on the error output that config.json cannot be read and how a machine is set up from the beginning, changes nothing and exits with 1', async () => {
    const { home, configDir } = machine();
    const broken = CONFIG.replace('"project": "agent-scratch"', '"project": "gone"');
    writeFileSync(join(configDir, 'config.json'), broken);
    assert.deepEqual(await program(['init'], home), {
      code: 1,
      stdout: '',
      stderr: `${UNREADABLE}\n${FROM_THE_BEGINNING}\n`,
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), broken);
    assert.deepEqual(namesIn(home), ['.config', 'agent-scratch', 'tmp']);
  });

  it('init --force: changes nothing on a machine of Discord, says on the error output that the machine is set up for Discord and names the command without --force that adds Slack, and exits with 1', async () => {
    const { home, configDir } = machine();
    assert.deepEqual(await program(['init', '--force'], home), {
      code: 1,
      stdout: '',
      stderr: `${DISCORD_STAYS.join('\n')}\n`,
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
    assert.deepEqual(namesIn(home), ['.config', 'agent-scratch', 'tmp']);
  });

  it('init --discord: says that the machine is set up and names init --discord --force, changes nothing and exits with 0', async () => {
    const { home, configDir } = machine();
    assert.deepEqual(await program(['init', '--discord'], home), {
      code: 0,
      stdout: '이 머신은 이미 설정되어 있습니다.\n다시 설정하려면 init --discord --force를 실행하세요.\n',
      stderr: '',
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
    assert.deepEqual(namesIn(home), ['.config', 'agent-scratch', 'tmp']);
  });

  it('init --discord on a machine that is not set up: asks for the machine name first, and with no input ends with nothing written, nothing asked of Discord and exit code 1', async () => {
    const { home, configDir } = machine();
    rmSync(join(configDir, 'config.json'));

    const ran = await program(['init', '--discord'], home);

    assert.equal(ran.code, 1);
    assert.equal(ran.stderr, '');
    assert.match(
      ran.stdout,
      /^이 머신의 이름: (?:\[[^\]\n]*\] )?\n입력이 끝나 설정을 중단합니다\.\n설정 파일은 쓰지 않았습니다\.\n$/,
    );
    assert.deepEqual(namesIn(configDir), []);
  });

  it('the usage names the flag, in the two lines of init and in no other', async () => {
    const { home } = machine();
    const help = await program(['help'], home);
    assert.equal(help.code, 0);
    assert.deepEqual(
      help.stdout.split('\n').filter((line) => line.includes('--discord')),
      [
        '  init [--discord] [--force]           이 머신을 설정합니다: 토큰, 소유자, 설정 파일. --discord를 주면 Slack 대신 Discord로 설정합니다. 다른 서비스로 설정된 머신에서는 그 서비스를 그대로 두고 추가합니다. 데몬이 실행 중이면 하지 않습니다.',
        '  init [--discord] --remove            Slack과 Discord를 함께 쓰는 머신에서 한 서비스를 뺍니다: --discord를 주면 Discord, 아니면 Slack. 데몬이 실행 중이면 하지 않습니다.',
      ],
    );
    // A command line that gives the flag twice, or to another command, is not understood.
    for (const args of [
      ['init', '--discord', '--discord'],
      ['doctor', '--discord'],
      ['init', '--Discord'],
      ['init', 'discord'],
    ]) {
      const refused = await program(args, home);
      assert.deepEqual([refused.code, refused.stdout, refused.stderr], [2, '', help.stdout], args.join(' '));
    }
  });

  it('project add and project list: register a directory in the configuration and keep its section of Discord', async () => {
    const { home, configDir } = machine();
    mkdirSync(join(home, 'work', 'bookmarks'), { recursive: true });

    assert.deepEqual(await program(['project', 'add', '.'], home, join(home, 'work', 'bookmarks')), {
      code: 0,
      stdout: [
        '프로젝트를 등록했습니다. 별칭: bookmarks, 디렉터리: ~/work/bookmarks',
        '이전 설정은 config.json.prev로 남겼습니다.',
        '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.',
        '',
      ].join('\n'),
      stderr: '',
    });
    assert.deepEqual(await program(['project', 'list'], home), {
      code: 0,
      stdout: 'agent-scratch: ~/agent-scratch (기본)\nbookmarks: ~/work/bookmarks\n',
      stderr: '',
    });
    const after = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.deepEqual(after.discord, SECTION);
    assert.deepEqual(Object.keys(after), ['machine', 'discord', 'defaults', 'projects', 'agents']);
    assert.equal(readFileSync(join(configDir, 'config.json.prev'), 'utf8'), CONFIG);
  });

  /** Assembled at run time: no token-shaped literal in this file. */
  const TOKEN = ['a', 'token', 'of', 'a', 'test'].join('.');

  /** A machine of Discord on which the daemon could start: its two secrets files, and a slack.env nobody could use. */
  function complete(): { home: string; configDir: string } {
    const { home, configDir } = machine();
    secrets(join(configDir, 'discord.env'), `DISCORD_BOT_TOKEN=${TOKEN}\n`);
    secrets(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=a-word-of-a-test\n');
    secrets(join(configDir, 'slack.env'), 'neither a key nor a value\n');
    return { home, configDir };
  }

  type Turn = { agent: string; sections: string[] };

  /** What asks Discord for the checks: the module of the command line's wiring. */
  type DiscordCheck = NonNullable<Wiring['discordCheck']>;

  /**
   * Run `doctor` through the command line in this process. The checks that need a program of
   * the system get an answer here (the sandbox, the pinned binary), the service manager, the
   * check of Slack and the check of Discord say when they are asked, and the real turn is a
   * stand-in that says what it was handed. A test that lets Discord be asked hands in what
   * answers (`discordCheck`), or null for a wiring that names no check of Discord, and a test
   * of a machine of Slack what answers for Slack (`slackCheck`). Such a run is no form a deploy
   * runs and asks about the service as well: the test says that no service is registered
   * (`unregistered`), which only warns.
   */
  async function doctor(
    args: readonly string[],
    home: string,
    program: {
      root?: string;
      handed?: DoctorDeps[];
      discordCheck?: DiscordCheck | null;
      slackCheck?: Modules['slackCheck'];
      unregistered?: true;
    } = {},
  ): Promise<{ code: number; out: string[]; err: string[]; asked: string[]; turns: Turn[] }> {
    const asked: string[] = [];
    const turns: Turn[] = [];
    const real = processWiring();
    class LiveCheckError extends Error {}
    const wiring: Wiring = {
      ...real,
      sandbox: async () => ({ ok: true }),
      agentVersion: () => ({ pinned: '2.1.336', reported: async () => '2.1.336 (Claude Code)' }),
      launchd: (of) => ({
        ...real.launchd(of),
        status: async () => {
          asked.push('the service');
          if (program.unregistered === true) return { loaded: false };
          throw new Error('the service is not asked about in the form a deploy runs');
        },
      }),
      discordCheck: async () => {
        asked.push('the check of Discord');
        if (program.discordCheck == null) throw new Error('Discord is not asked here');
        return program.discordCheck();
      },
      modules: {
        ...real.modules,
        // The real checks, with a look at what the command line hands them.
        doctor: async () => {
          const checks = await real.modules.doctor();
          return {
            ...checks,
            runDoctor: (deps) => {
              program.handed?.push(deps);
              return checks.runDoctor(deps);
            },
          };
        },
        slackCheck: async () => {
          asked.push('the check of Slack');
          if (program.slackCheck === undefined) throw new Error('Slack is not asked on a machine of Discord');
          return program.slackCheck();
        },
        liveCheck: async () => ({
          LiveCheckError,
          liveTurn: async (agent, config) => {
            turns.push({ agent, sections: Object.keys(config) });
            return { model: config.agents.claude.model, answer: 'OK' };
          },
        }),
      },
    };
    // A wiring may name no check of Discord at all.
    if (program.discordCheck === null) delete wiring.discordCheck;
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      argv: ['doctor', ...args],
      env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: join(home, 'tmp') },
      print: (line) => out.push(line),
      printError: (line) => err.push(line),
      isTerminal: false,
      root: program.root ?? REPO,
      platform: 'darwin',
    };
    const code = await main(io, createCommands(wiring));
    return { code, out, err, asked, turns };
  }

  /** What the four rows that ask Discord print in the form a deploy runs. */
  const NOT_BEFORE_A_DEPLOY: readonly string[] = [
    '– Discord 봇: 배포 전 점검에서는 건너뜁니다.',
    '– Discord 머신 채널: 배포 전 점검에서는 건너뜁니다.',
    '– Discord 세션 시작 횟수: 배포 전 점검에서는 건너뜁니다.',
    '– 머신 시계: 배포 전 점검에서는 건너뜁니다.',
  ];

  /** What they print in a run that must not use the network. */
  const NOT_OFFLINE: readonly string[] = [
    '– Discord 봇: 네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
    '– Discord 머신 채널: 네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
    '– Discord 세션 시작 횟수: 네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
    '– 머신 시계: 네트워크를 쓰지 않는 실행이라 Discord에 묻지 않았습니다.',
  ];

  /** What they print of a machine on which all is in place. */
  const ALL_IN_PLACE: readonly string[] = [
    '✔ Discord 봇: 봇 토큰과 애플리케이션 설정을 확인했습니다.',
    '✔ Discord 머신 채널: 설정에 적힌 서버의 텍스트 채널이고 봇이 볼 수 있습니다.',
    '✔ Discord 세션 시작 횟수: Discord가 하루에 허용하는 세션 시작 1000번 중 998번이 남았습니다.',
    '✔ 머신 시계: 이 머신의 시계가 Discord의 시계와 맞습니다.',
  ];

  /** The lines of a report about the rows that ask Discord, each with the hint below it. */
  const rowsOfDiscord = (out: readonly string[]): string[] => {
    const first = out.findIndex((line) => /^\S Discord 봇(?::|$)/.test(line));
    const last = out.findIndex((line) => /^\S Claude 실제 응답(?::|$)/.test(line));
    assert.ok(first >= 0 && last > first, out.join('\n'));
    return out.slice(first, last);
  };

  /** What `doctor --fit` prints of a machine of Discord where all is in place, but for its last two lines. */
  const FITS: readonly string[] = [
    `✔ Node 버전: Node ${process.versions.node}`,
    '✔ 설정 파일: ~/.config/slack-agent-bridge/config.json',
    '✔ Discord 토큰 파일: ~/.config/slack-agent-bridge/discord.env',
    '✔ 에이전트 자격증명 파일: ~/.config/slack-agent-bridge/agent.env',
    '✔ 상태 저장소: 저장된 상태가 아직 없습니다.',
    '✔ 프로젝트: 1개: agent-scratch',
    '✔ Claude 바이너리: 버전 2.1.336',
    '✔ 샌드박스',
    '– 서비스: 배포 전 점검에서는 건너뜁니다.',
    '– 데몬 상태: 배포 전 점검에서는 건너뜁니다.',
  ];

  it('doctor --fit, the form a deploy runs in a new release: passes, prints the rows of the machine, and loads no check of Slack and none of Discord although the run is not offline', async () => {
    const { home, configDir } = complete();

    const fit = await doctor(['--fit'], home);
    assert.equal(fit.code, 0);
    assert.deepEqual(fit.out, [
      ...FITS,
      ...NOT_BEFORE_A_DEPLOY,
      '– Claude 실제 응답: 실제 턴은 비용이 들어 --live를 줄 때만 실행합니다.',
      '실패 0건, 경고 0건',
    ]);
    assert.deepEqual(fit.err, []);
    assert.deepEqual(fit.asked, [], 'neither Slack, nor Discord, nor the service manager was asked anything');
    assert.deepEqual(fit.turns, [], 'no real turn was made');
    assert.equal(fit.out.join('\n').includes(TOKEN), false);

    // A run that must not use the network prints the same: that form asks nobody as it is.
    const offline = await doctor(['--fit', '--offline'], home);
    assert.deepEqual([offline.code, offline.out, offline.asked], [0, fit.out, []]);

    // Without its token the same machine does not fit, and the command says so with 1.
    secrets(join(configDir, 'discord.env'), '# the token is still to come\n');
    const without = await doctor(['--fit'], home);
    assert.equal(without.code, 1);
    assert.deepEqual(without.out.slice(2, 4), [
      '✖ Discord 토큰 파일: DISCORD_BOT_TOKEN 값이 없습니다.',
      '  ~/.config/slack-agent-bridge/discord.env 파일에 DISCORD_BOT_TOKEN=<봇 토큰> 한 줄을 넣어 주세요.',
    ]);
    assert.equal(without.out.at(-1), '실패 1건, 경고 0건');
    assert.deepEqual(without.asked, []);
  });

  it('doctor --live: makes the real turn with the configuration of the machine, its section of Discord in it, and asks Slack nothing', async () => {
    const { home } = complete();

    const live = await doctor(['--fit', '--live'], home);
    assert.equal(live.code, 0);
    assert.deepEqual(live.out, [
      ...FITS,
      ...NOT_BEFORE_A_DEPLOY,
      '✔ Claude 실제 응답: 설정한 모델(a-model)이 답했습니다: OK',
      '실패 0건, 경고 0건',
    ]);
    assert.deepEqual(live.turns, [
      {
        agent: 'claude',
        sections: ['machine', 'discord', 'defaults', 'projects', 'agents', 'limits', 'notify'],
      },
    ]);
    assert.deepEqual(live.asked, []);
  });

  /** A check of Discord that answers every question with a yes, and says what it was asked with. */
  function answering(askedWith: unknown[][]): DiscordCheck {
    return async () => ({
      askBot: async (...given: unknown[]) => {
        askedWith.push(['askBot', ...given]);
        return { ok: true, botUserId: '100000000000000705', clockSkewMs: 0 } as const;
      },
      askApplication: async (...given: unknown[]) => {
        askedWith.push(['askApplication', ...given]);
        return {
          ok: true,
          applicationId: SECTION.applicationId,
          messageContent: true,
          interactionsEndpoint: false,
          publicBot: false,
          ownedByTeam: false,
          clockSkewMs: 0,
        } as const;
      },
      askChannel: async (...given: unknown[]) => {
        askedWith.push(['askChannel', ...given]);
        return { ok: true, channelId: SECTION.channelId, text: true, guildId: SECTION.guildId } as const;
      },
      askSessionStarts: async (...given: unknown[]) => {
        askedWith.push(['askSessionStarts', ...given]);
        return { ok: true, remaining: 998, total: 1000, resetAfterMs: 60_000 } as const;
      },
    });
  }

  it('doctor: asks Discord with the token of discord.env and the machine channel of the configuration, with nothing else, and loads the module that asks only when a check asks', async () => {
    const { home } = complete();
    const askedWith: unknown[][] = [];
    const handed: DoctorDeps[] = [];

    const plain = await doctor([], home, { discordCheck: answering(askedWith), handed, unregistered: true });

    assert.equal(plain.code, 0, plain.out.join('\n'));
    assert.deepEqual(rowsOfDiscord(plain.out), ALL_IN_PLACE);
    assert.deepEqual(plain.err, []);
    // The token and the channel, and no word of where Discord is: the questions go to Discord itself.
    assert.deepEqual(askedWith, [
      ['askBot', TOKEN],
      ['askApplication', TOKEN],
      ['askChannel', TOKEN, SECTION.channelId],
      ['askSessionStarts', TOKEN],
    ]);
    assert.equal(plain.out.join('\n').includes(TOKEN), false);
    // Slack is not asked on such a machine, and the module that asks Discord was loaded for each question.
    assert.deepEqual(plain.asked, [
      'the service',
      'the check of Discord',
      'the check of Discord',
      'the check of Discord',
      'the check of Discord',
    ]);

    // What the checks are handed asks nothing by itself: where no check asks, no module is loaded.
    const fit = await doctor(['--fit'], home, { discordCheck: answering(askedWith), handed });
    assert.deepEqual(fit.asked, []);
    assert.ok(handed[1]?.discord !== undefined, 'the checks could have asked');
    assert.equal(askedWith.length, 4);
  });

  it('doctor --offline: hands the checks nothing to ask Discord with, loads no check of it, and the four rows say that nothing was asked', async () => {
    const { home } = complete();
    const askedWith: unknown[][] = [];
    const handed: DoctorDeps[] = [];

    for (const args of [['--offline'], ['--offline', '--live']]) {
      const offline = await doctor(args, home, { discordCheck: answering(askedWith), handed });
      assert.deepEqual(rowsOfDiscord(offline.out), NOT_OFFLINE, args.join(' '));
      assert.deepEqual(
        offline.asked.filter((line) => line !== 'the service'),
        [],
        args.join(' '),
      );
    }
    assert.deepEqual(askedWith, []);
    assert.deepEqual(
      handed.map((deps) => [deps.slack, deps.discord]),
      [
        [undefined, undefined],
        [undefined, undefined],
      ],
    );
  });

  it('doctor: asks nothing of Discord through a wiring that names no check of it, and says so as a run that must not use the network', async () => {
    const { home } = complete();
    const handed: DoctorDeps[] = [];

    const without = await doctor([], home, { discordCheck: null, handed });

    assert.deepEqual(rowsOfDiscord(without.out), NOT_OFFLINE);
    assert.deepEqual(
      without.asked.filter((line) => line !== 'the service'),
      [],
    );
    assert.equal(handed[0]?.discord, undefined);
    assert.ok(handed[0]?.slack !== undefined, 'what asks Slack is handed on as on every machine');
  });

  it('doctor: fails, and exits with 1, for what Discord says of the bot, with what to do below the row', async () => {
    const { home } = complete();
    const refusing: DiscordCheck = async () => ({
      ...(await answering([])()),
      askBot: async () => ({ ok: false, problem: 'token_refused', status: 401 }) as const,
    });

    assert.equal((await doctor([], home, { discordCheck: answering([]), unregistered: true })).code, 0);
    const refused = await doctor([], home, { discordCheck: refusing, unregistered: true });

    assert.equal(refused.code, 1);
    assert.deepEqual(rowsOfDiscord(refused.out).slice(0, 2), [
      '✖ Discord 봇: Discord가 봇 토큰을 거부했습니다.',
      '  ~/.config/slack-agent-bridge/discord.env 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다.',
    ]);
    assert.equal(refused.out.join('\n').includes(TOKEN), false);
  });

  it('doctor: asks the real questions of Discord, each once and none over the gateway: here of a stand-in on this machine', async (t) => {
    const fake = await new FakeDiscord().start();
    t.after(async () => {
      await fake.stop();
      assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    });
    // A machine that is set up for the server, the channel and the application of the stand-in.
    const { home, configDir } = complete();
    const section = {
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      applicationId: IDS.application,
    };
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ ...JSON.parse(CONFIG), discord: section }),
    );
    secrets(join(configDir, 'discord.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    // The module of the command line itself, pointed at the stand-in and at nothing else.
    const real = await import('../../src/adapters/discord-check.ts');
    const at = { restBaseUrl: fake.apiUrl };
    const pointed: DiscordCheck = async () => ({
      askBot: (token) => real.askBot(token, at),
      askApplication: (token) => real.askApplication(token, at),
      askChannel: (token, channelId) => real.askChannel(token, channelId, at),
      askSessionStarts: (token) => real.askSessionStarts(token, at),
    });

    const plain = await doctor([], home, { discordCheck: pointed, unregistered: true });

    assert.equal(plain.code, 0, plain.out.join('\n'));
    assert.deepEqual(rowsOfDiscord(plain.out), [
      ...ALL_IN_PLACE.slice(0, 2),
      '✔ Discord 세션 시작 횟수: Discord가 하루에 허용하는 세션 시작 1000번 중 1000번이 남았습니다.',
      ALL_IN_PLACE[3],
    ]);
    assert.deepEqual(plain.err, []);
    assert.deepEqual(
      fake.requests.map((request) => [request.method, request.route, request.tokenKind]),
      [
        ['GET', ROUTES.currentUser, 'bot'],
        ['GET', ROUTES.currentApplication, 'bot'],
        ['GET', ROUTES.channel, 'bot'],
        ['GET', ROUTES.gatewayBot, 'bot'],
      ],
    );
    assert.deepEqual(fake.connections, [], 'no socket of the gateway was opened');
    assert.equal(fake.sessionStartLimit.remaining, 1000, 'no session start was spent');
    for (const id of Object.values(section)) assert.equal(plain.out.join('\n').includes(id), false);
    assert.equal(plain.out.join('\n').includes(BOT_TOKEN), false);

    // The owner switches Message Content Intent off in the Developer Portal: the row says so.
    fake.world.privilegedIntents = 0;
    const switchedOff = await doctor([], home, { discordCheck: pointed, unregistered: true });
    assert.equal(switchedOff.code, 1);
    assert.deepEqual(rowsOfDiscord(switchedOff.out).slice(0, 2), [
      '✖ Discord 봇: 애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
      '  Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요.',
    ]);
  });

  /**
   * What `doctor` loads of the modules of the adapters, with the wiring of the program itself in
   * a process of its own, which loads nothing a test of this file needed. The checks that need a
   * program of the system get an answer there, and the platform is one without a service
   * manager: nothing of this machine is asked. Afterwards the process loads what the wiring
   * names for the questions to Discord, and says which questions that module has: so the look at
   * what was loaded is shown to see that module.
   */
  function loadedByDoctor(
    args: readonly string[],
    home: string,
  ): { code: number; out: string[]; byDoctor: string[]; afterwards: string[]; questions: string[] } {
    const script = [
      "import { registerHooks } from 'node:module';",
      'const loaded = [];',
      'registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });',
      `const { createCommands, main, processWiring } = await import(${JSON.stringify(pathToFileURL(CLI).href)});`,
      'const [home, root, ...argv] = process.argv.slice(1);',
      'const real = processWiring();',
      'const wiring = {',
      '  ...real,',
      '  sandbox: async () => ({ ok: true }),',
      "  agentVersion: () => ({ pinned: '2.1.336', reported: async () => '2.1.336 (Claude Code)' }),",
      '};',
      'const out = [];',
      'const io = {',
      '  argv,',
      "  env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: home + '/tmp' },",
      '  print: (line) => out.push(line),',
      '  printError: (line) => out.push(line),',
      '  isTerminal: false,',
      '  root,',
      "  platform: 'freebsd',",
      '};',
      'const code = await main(io, createCommands(wiring));',
      "const adapters = () => [...new Set(loaded.flatMap((url) => url.split('/src/adapters/').slice(1)))].sort();",
      'const byDoctor = adapters();',
      'const questions = Object.keys(await real.discordCheck()).filter((name) => /^ask/.test(name)).sort();',
      'process.stdout.write(JSON.stringify({ code, out, byDoctor, afterwards: adapters(), questions }));',
    ].join('\n');
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', script, home, REPO, 'doctor', ...args],
      { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' },
    );
    return JSON.parse(output);
  }

  it('doctor --fit and doctor --offline: load nothing that asks Discord, and no client of it; the wiring of the program names the module of the questions, which is loaded when it is called', () => {
    const { home } = complete();
    /** What asks Discord: the questions, and the client and the adapter they would go through. */
    const asksDiscord = (name: string): boolean =>
      /^discord(?:-check|-rest|-gateway|-socket)?\.ts$/.test(name);

    for (const args of [['--fit'], ['--offline'], ['--fit', '--offline']]) {
      const ran = loadedByDoctor(args, home);
      assert.deepEqual(ran.byDoctor.filter(asksDiscord), [], args.join(' '));
      // The checks did run, with what judges a token as the daemon does.
      assert.ok(ran.byDoctor.includes('discord-rest-shape.ts'), ran.byDoctor.join(' '));
      assert.ok(
        ran.out.includes('✔ Discord 토큰 파일: ~/.config/slack-agent-bridge/discord.env'),
        ran.out.join('\n'),
      );
      assert.equal(ran.code, 0, ran.out.join('\n'));
      // Called, the wiring loads the questions and the client they are asked through.
      assert.deepEqual(ran.afterwards.filter(asksDiscord), ['discord-check.ts', 'discord-rest.ts']);
      assert.deepEqual(ran.questions, [
        'askApplication',
        'askBot',
        'askChannel',
        'askGuilds',
        'askSessionStarts',
      ]);
    }
  });

  it('run: the daemon looks for discord.env and for no other secrets file of a chat service; without it, it says which file it cannot open, exits with 1 and leaves no lock', async () => {
    const { home, configDir, stateDir } = machine();
    // The secrets files of a machine of Slack are there, and are nothing to this one.
    secrets(join(configDir, 'slack.env'), 'SLACK_BOT_TOKEN=a-word-of-a-test\nSLACK_APP_TOKEN=another-word\n');
    secrets(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=a-word-of-a-test\n');

    assert.deepEqual(await program(['run'], home), {
      code: 1,
      stdout: '',
      stderr: `cannot open secrets file ${join(configDir, 'discord.env')}: ENOENT\n`,
    });
    assert.deepEqual(namesIn(stateDir), []);

    // A discord.env that does not set the token is said by its name and its variable.
    secrets(join(configDir, 'discord.env'), '# the token is still to come\n');
    assert.deepEqual(await program(['run'], home), {
      code: 1,
      stdout: '',
      stderr: `${join(configDir, 'discord.env')} does not set DISCORD_BOT_TOKEN\n`,
    });
    assert.deepEqual(namesIn(stateDir), []);
  });

  // --------------------------------------------------------------------------- the app manifest of Slack

  /** What `doctor` and `init` say when they need the app manifest of Slack and cannot read it. */
  const NO_MANIFEST = 'manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.';

  /** What `init --discord` says of a machine that is set up. */
  const INIT_DISCORD_ON_DISCORD =
    '이 머신은 이미 설정되어 있습니다.\n다시 설정하려면 init --discord --force를 실행하세요.\n';

  /** The scopes the app manifest of these tests names. */
  const SCOPES = ['chat:write', 'im:history'];

  /** A directory a program could live in that holds no app manifest: a package and nothing else. */
  function programWithoutManifest(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-cli-discord-root-')));
    scratches.push(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    return root;
  }

  /** Put the app manifest of Slack into the directory of a program. */
  function putManifest(root: string): void {
    mkdirSync(join(root, 'manifest'), { recursive: true });
    writeFileSync(
      join(root, 'manifest', 'slack-app.json'),
      JSON.stringify({ oauth_config: { scopes: { bot: SCOPES } } }),
    );
  }

  /**
   * Run `init` through the command line in this process, with the real conversation on streams
   * of the test: no input ever comes, and what the conversation says is collected.
   */
  async function init(
    args: readonly string[],
    home: string,
    root: string,
  ): Promise<{ code: number; said: string; out: string[]; err: string[]; askedAboutDaemon: number }> {
    const input = new PassThrough();
    input.end();
    const output = new PassThrough();
    let said = '';
    output.setEncoding('utf8').on('data', (chunk: string) => {
      said += chunk;
    });
    let askedAboutDaemon = 0;
    const wiring: Wiring = {
      ...processWiring(),
      daemon: async () => {
        askedAboutDaemon += 1;
        return undefined;
      },
      terminal: () => ({ input, output }),
    };
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      argv: ['init', ...args],
      env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: join(home, 'tmp') },
      print: (line) => out.push(line),
      printError: (line) => err.push(line),
      isTerminal: false,
      root,
      platform: 'darwin',
    };
    const code = await main(io, createCommands(wiring));
    return { code, said, out, err, askedAboutDaemon };
  }

  it('doctor: does not ask for the app manifest of Slack: a program that has none checks the machine as one that has it', async () => {
    const { home } = complete();

    const without = await doctor(['--fit'], home, { root: programWithoutManifest() });

    assert.equal(without.code, 0);
    assert.deepEqual(without.err, []);
    assert.deepEqual(without, await doctor(['--fit'], home));
    // Also in the form a person runs, which looks at the daemon: the whole report is printed,
    // and no line asks for the manifest.
    const plain = await doctor(['--offline'], home, { root: programWithoutManifest() });
    assert.deepEqual(plain.err, []);
    assert.deepEqual(plain.out.slice(0, 8), FITS.slice(0, 8));
    assert.ok(plain.out.includes('⚠ 데몬 상태: 데몬이 남긴 상태 기록이 없습니다.'), plain.out.join('\n'));
    assert.match(plain.out.at(-1) ?? '', /^실패 \d+건, 경고 \d+건$/);
    assert.equal(plain.out.join('\n').includes('manifest'), false);
  });

  it('doctor: hands the checks a manifest that is read when its scopes are asked for and not before, which no check of such a machine does', async () => {
    const { home } = complete();
    const root = programWithoutManifest();
    const handed: DoctorDeps[] = [];

    const ran = await doctor(['--fit'], home, { root, handed });

    assert.equal(ran.code, 0);
    const [deps] = handed;
    assert.ok(deps !== undefined, 'the checks were run');
    // What cannot be read names no scope, as every manifest that cannot be read.
    assert.deepEqual(requiredBotScopes(deps.manifest), []);
    // The file appears afterwards, and is read when the scopes are asked for.
    putManifest(root);
    assert.deepEqual(requiredBotScopes(deps.manifest), SCOPES);
  });

  it('init: adds Slack to such a machine and needs the manifest for that, after the look for a daemon: a program that has none says so, asks nothing and exits with 1', async () => {
    const { home, configDir } = machine();

    assert.deepEqual(await init([], home, programWithoutManifest()), {
      code: 1,
      said: '',
      out: [],
      err: [NO_MANIFEST],
      askedAboutDaemon: 1,
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
  });

  it('init: does not ask for it where the configuration of Discord breaks a rule: a program that has none says that the file cannot be read, changes nothing and exits with 1, and has not looked for a daemon', async () => {
    const { home, configDir } = machine();
    const broken = CONFIG.replace('"project": "agent-scratch"', '"project": "gone"');
    writeFileSync(join(configDir, 'config.json'), broken);

    assert.deepEqual(await init([], home, programWithoutManifest()), {
      code: 1,
      said: '',
      out: [],
      err: [UNREADABLE, FROM_THE_BEGINNING],
      askedAboutDaemon: 0,
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), broken);
  });

  it('init --discord: asks for the app manifest of Slack on no machine, with --force or without: a program that has none holds the conversation', async () => {
    const { home, configDir } = machine();
    const root = programWithoutManifest();

    assert.deepEqual(await init(['--discord'], home, root), {
      code: 0,
      said: INIT_DISCORD_ON_DISCORD,
      out: [],
      err: [],
      askedAboutDaemon: 0,
    });
    // With --force the conversation begins, after the look for a daemon: its first question is asked, and the input ends.
    const forced = await init(['--discord', '--force'], home, root);
    assert.deepEqual([forced.code, forced.out, forced.err, forced.askedAboutDaemon], [1, [], [], 1]);
    assert.match(forced.said, /^이 머신의 이름: /);
    assert.match(forced.said, /입력이 끝나 설정을 중단합니다\.\n설정 파일은 쓰지 않았습니다\.\n$/);
    // On a machine without a configuration as well, where plain init needs the manifest: the
    // conversation that sets a machine up begins after the look for a daemon.
    rmSync(join(configDir, 'config.json'));
    const fresh = await init(['--discord'], home, root);
    assert.deepEqual([fresh.code, fresh.out, fresh.err, fresh.askedAboutDaemon], [1, [], [], 1]);
    assert.match(fresh.said, /^이 머신의 이름: /);
    assert.deepEqual(namesIn(configDir), []);
  });

  it('init --force: changes nothing on such a machine, and asks neither for the manifest nor about a daemon: a program that has none says the two lines of a machine of the other chat service and exits with 1', async () => {
    const { home, configDir } = machine();

    assert.deepEqual(await init(['--force'], home, programWithoutManifest()), {
      code: 1,
      said: '',
      out: [],
      err: [...DISCORD_STAYS],
      askedAboutDaemon: 0,
    });
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
  });

  describe('on a machine that is not one of Discord, doctor asks for the app manifest of Slack, and init where its conversation goes on: a program that has none says so and exits with 1', () => {
    const slack = { teamId: 'T0000000701', ownerUserId: 'U0000000701' };
    const ofSlack = JSON.stringify({ ...JSON.parse(CONFIG), discord: undefined, slack });
    const SET_UP = '이 머신은 이미 설정되어 있습니다.';
    /** What `init` comes to on a machine: the conversation goes on, says that the machine is set up, or the file cannot be read. */
    type Init = 'goes on' | 'set up' | 'unreadable';
    /** The configuration of a machine, by what it says of its chat service; null for a machine without one. */
    const machines: readonly (readonly [what: string, config: string | null, init: Init])[] = [
      ['a configuration that names Slack', ofSlack, 'set up'],
      ['no configuration', null, 'goes on'],
      [
        'a configuration that holds the sections of both chat services',
        JSON.stringify({ ...JSON.parse(CONFIG), slack }),
        'set up',
      ],
      [
        'a configuration that holds the section of neither',
        JSON.stringify({ ...JSON.parse(CONFIG), discord: undefined }),
        'unreadable',
      ],
      ['a configuration that is no JSON', '{ "discord": ', 'unreadable'],
    ];
    for (const [what, config, comesTo] of machines) {
      it(what, async () => {
        const { home, configDir } = machine();
        if (config === null) rmSync(join(configDir, 'config.json'));
        else writeFileSync(join(configDir, 'config.json'), config);
        // The token file of Discord beside it makes no machine of Discord.
        secrets(join(configDir, 'discord.env'), `DISCORD_BOT_TOKEN=${TOKEN}\n`);
        const before = namesIn(configDir);

        for (const args of [[], ['--offline'], ['--fit']]) {
          const checked = await doctor(args, home, { root: programWithoutManifest() });
          assert.deepEqual([checked.code, checked.out, checked.err], [1, [], [NO_MANIFEST]], args.join(' '));
        }
        const asked = await init([], home, programWithoutManifest());
        if (comesTo === 'goes on') {
          // The conversation sets Slack up and needs the scopes of the app, after the look for a daemon.
          assert.deepEqual([asked.code, asked.said, asked.out, asked.err], [1, '', [], [NO_MANIFEST]]);
          assert.equal(asked.askedAboutDaemon, 1);
        } else if (comesTo === 'set up') {
          // A run that changes nothing needs no scope: it says that the machine is set up.
          assert.deepEqual([asked.code, asked.out, asked.err, asked.askedAboutDaemon], [0, [], [], 0]);
          assert.equal(asked.said.startsWith(`${SET_UP}\n`), true);
        } else {
          assert.deepEqual(
            [asked.code, asked.said, asked.out, asked.err, asked.askedAboutDaemon],
            [1, '', [], [UNREADABLE, FROM_THE_BEGINNING], 0],
          );
        }
        assert.deepEqual(namesIn(configDir), before);
      });
    }

    it('a machine of Slack: doctor asks Slack as ever, and loads no check of Discord although the checks are handed what asks it', async () => {
      const { home, configDir } = machine();
      writeFileSync(join(configDir, 'config.json'), ofSlack);
      // Assembled at run time: no token-shaped literal in this file.
      const bot = ['xoxb', 'a', 'token', 'of', 'a', 'test'].join('-');
      const app = ['xapp', '1', 'a', 'token', 'of', 'a', 'test'].join('-');
      secrets(join(configDir, 'slack.env'), `SLACK_BOT_TOKEN=${bot}\nSLACK_APP_TOKEN=${app}\n`);
      secrets(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=a-word-of-a-test\n');
      secrets(join(configDir, 'discord.env'), `DISCORD_BOT_TOKEN=${TOKEN}\n`);
      const scopes = requiredBotScopes(
        JSON.parse(readFileSync(join(REPO, 'manifest', 'slack-app.json'), 'utf8')),
      );
      const askedWith: unknown[][] = [];
      const handed: DoctorDeps[] = [];

      const checked = await doctor([], home, {
        unregistered: true,
        handed,
        discordCheck: answering(askedWith),
        slackCheck: async () => ({
          askBotToken: async () => ({
            ok: true,
            teamId: slack.teamId,
            botUserId: 'U0000000702',
            scopes,
            clockSkewMs: 0,
          }),
          askAppToken: async () => ({ ok: true }),
        }),
      });

      assert.equal(checked.code, 0, checked.out.join('\n'));
      assert.deepEqual(checked.asked, ['the service', 'the check of Slack', 'the check of Slack']);
      assert.deepEqual(askedWith, []);
      assert.ok(handed[0]?.discord !== undefined, 'the checks could have asked Discord');
      assert.doesNotMatch(checked.out.join('\n'), /Discord|discord/);
      assert.ok(
        checked.out.includes(`✔ Slack 봇 토큰: 권한 ${scopes.length}개와 시계를 확인했습니다.`),
        checked.out.join('\n'),
      );
    });

    it('a home directory in which the bridge cannot name its configuration: with the manifest, doctor checks what it can and prints its report', async () => {
      const { home } = machine();
      // The same directory under a name with a step back in it, which the bridge takes for no home.
      const roundabout = `${home}/tmp/..`;

      const without = await doctor(['--fit'], roundabout, { root: programWithoutManifest() });
      assert.deepEqual([without.code, without.out, without.err], [1, [], [NO_MANIFEST]]);

      const root = programWithoutManifest();
      putManifest(root);
      const checked = await doctor(['--fit'], roundabout, { root });
      assert.equal(checked.code, 1);
      assert.deepEqual(checked.err, []);
      assert.match(checked.out.at(-1) ?? '', /^실패 [1-9]\d*건, 경고 \d+건$/);
      assert.ok(
        checked.out.includes('✖ 설정 파일: 검사를 실행하지 못했습니다 (Error).'),
        checked.out.join('\n'),
      );
    });
  });
});

// ----------------------------------------------------------------------------- init --discord

describe('init --discord: what the command line hands the conversation', { timeout: 30_000 }, () => {
  type Setup = Awaited<ReturnType<NonNullable<Wiring['discordInit']>>>;

  type Seen = {
    deps: DiscordInitDeps[];
    streams: { input: unknown; output: unknown }[];
    /** What each question to Discord, the pairing and the proof were called with, by name. */
    called: [name: string, ...given: unknown[]][];
    imported: string[];
    closed: number;
    order: string[];
    /** What the command loaded through the wiring. */
    loaded: string[];
    /** The home directories whose daemon the command asked about. */
    asked: string[];
  };

  /** A synthetic id of Discord: no real id holds eight zeros in a row. */
  const SERVER = '100000000000000801';
  const PLACE = { channelId: '100000000000000802', messageId: '100000000000000803' };

  /**
   * Run `init --discord` with a conversation, questions, a pairing and a proof that record what
   * they were given; the conversation ends as the test says. Nothing of Slack may be loaded, and
   * nothing of the machine touched but the terminal and, where the test allows it, the lock.
   */
  const initWith = async (
    args: readonly string[],
    options: {
      outcome?: InitResult | Error;
      env?: CliIo['env'];
      root?: string;
      daemon?: () => Promise<number | undefined>;
      /** How the service of the account stands, for a test that lets a daemon run. */
      service?: ServiceStatus;
      onClose?: () => void;
      /** A wiring that names nothing for Discord. */
      unnamed?: true;
    } = {},
  ) => {
    const seen: Seen = {
      deps: [],
      streams: [],
      called: [],
      imported: [],
      closed: 0,
      order: [],
      loaded: [],
      asked: [],
    };
    const outcome = options.outcome ?? { outcome: 'configured', files: [] };
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter: TerminalPrompter = {
      say() {},
      ask: async () => '',
      close() {
        seen.closed += 1;
        seen.order.push('close');
        options.onClose?.();
      },
    };
    const noted =
      <Given extends unknown[], Answer>(name: string, answer: Answer) =>
      async (...given: Given): Promise<Answer> => {
        seen.called.push([name, ...given]);
        return answer;
      };
    const setup: Setup = {
      init: {
        async runDiscordInit(deps) {
          seen.deps.push(deps);
          seen.order.push('runDiscordInit');
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        importClaudeSettings(home) {
          seen.imported.push(home);
          return { region: 'us-east-1' };
        },
      },
      check: {
        askBot: noted('askBot', { ok: false, problem: 'unreachable' } as const),
        askApplication: noted('askApplication', { ok: false, problem: 'unreachable' } as const),
        askGuilds: noted('askGuilds', { ok: true, guilds: [] } as const),
      },
      pairing: {
        PAIRING_CODE_DIGITS,
        pairInChannel: noted('pairInChannel', {
          userId: '100000000000000804',
          ...PLACE,
          name: 'Owner',
          username: 'owner',
        }),
        proveChannel: noted('proveChannel', { ok: true } as const),
      },
    };
    const refuse = (name: string) => async (): Promise<never> =>
      assert.fail(`the ${name} module is not to be loaded for init --discord`);
    const real = processWiring();
    const touched = (): never => assert.fail('the service is asked how it stands, and is not touched');
    const wiring: Wiring = {
      ...real,
      launchd: () => ({
        install: touched,
        uninstall: touched,
        restart: touched,
        stop: touched,
        start: touched,
        status: async () => options.service ?? assert.fail('the service manager is not to be asked here'),
      }),
      systemd: () => assert.fail('the service of another platform is not to be touched here'),
      daemon(home) {
        seen.asked.push(home);
        return (options.daemon ?? (async () => undefined))();
      },
      terminal: () => ({ input, output }),
      discordCheck: refuse('discord-check of doctor'),
      discordInit: async () => {
        seen.loaded.push('discordInit');
        return setup;
      },
      modules: {
        doctor: refuse('doctor'),
        slackCheck: refuse('slack-check'),
        liveCheck: refuse('live-check'),
        init: refuse('init'),
        project: refuse('project'),
        deploy: refuse('deploy'),
        terminal: async () => {
          seen.loaded.push('terminal');
          return {
            createTerminalPrompter(given, written) {
              seen.streams.push({ input: given, output: written });
              return prompter;
            },
          };
        },
      },
    };
    if (options.unnamed === true) delete wiring.discordInit;
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      argv: ['init', ...args],
      env: options.env ?? { HOME: '/home/user' },
      print: (line) => out.push(line),
      printError: (line) => err.push(line),
      isTerminal: false,
      // A directory without an app manifest: the conversation for Discord needs none.
      root: options.root ?? join(REPO, 'test'),
      platform: 'darwin',
    };
    const code = await main(io, createCommands(wiring));
    return { code, out, err, seen, input, output, prompter };
  };

  it('holds the conversation for Discord on the terminal of the process, for the home of the account, and closes it afterwards', async () => {
    const { code, seen, input, output, prompter, out, err } = await initWith(['--discord']);

    assert.equal(code, 0);
    assert.deepEqual(seen.streams, [{ input, output }]);
    const [deps] = seen.deps;
    assert.ok(deps);
    assert.equal(deps.home, '/home/user');
    assert.equal(deps.prompter, prompter);
    assert.equal(deps.hostname, hostname());
    assert.equal(deps.force, false);
    assert.deepEqual(seen.order, ['runDiscordInit', 'close']);
    assert.deepEqual([out, err], [[], []], 'the conversation is the prompter’s, not the command’s');
    // The conversation of Slack, what asks Slack and the app manifest were not asked for.
    assert.deepEqual(seen.loaded.sort(), ['discordInit', 'terminal']);
    assert.deepEqual(
      seen.asked,
      ['/home/user'],
      'a conversation that sets a machine up asks about the daemon',
    );
  });

  it('hands the conversation the questions, the pairing and the proof, each with the token and what the conversation names, the pairing with how long this process has run as well, and with nothing else', async () => {
    const { seen } = await initWith(['--discord']);
    const [deps] = seen.deps;
    assert.ok(deps);

    assert.deepEqual(await deps.discord.askBot('a-token'), { ok: false, problem: 'unreachable' });
    assert.deepEqual(await deps.discord.askApplication('a-token'), { ok: false, problem: 'unreachable' });
    assert.deepEqual(await deps.discord.askGuilds('a-token'), { ok: true, guilds: [] });
    const signal = new AbortController().signal;
    const listening = (): void => {};
    const note = (): void => {};
    assert.deepEqual(
      await deps.pair('a-token', { code: '012345', guildId: SERVER }, signal, listening, note),
      {
        userId: '100000000000000804',
        ...PLACE,
        name: 'Owner',
        username: 'owner',
      },
    );
    assert.deepEqual(await deps.prove('a-token', PLACE, { threadName: 'a thread', text: 'a line' }), {
      ok: true,
    });

    // No word of where Discord is: the questions, the pairing and the proof go to Discord itself.
    const paired = seen.called[3]?.[1] as PairingOptions;
    const { ranForMs, ...named } = paired;
    assert.deepEqual(seen.called, [
      ['askBot', 'a-token'],
      ['askApplication', 'a-token'],
      ['askGuilds', 'a-token'],
      ['pairInChannel', paired],
      ['proveChannel', { token: 'a-token', ...PLACE, threadName: 'a thread', text: 'a line' }],
    ]);
    assert.deepEqual(named, {
      token: 'a-token',
      code: '012345',
      guildId: SERVER,
      signal,
      listening,
      onNote: note,
    });
    assert.equal(paired.signal, signal, 'the pairing is told to stop by the conversation itself');
    assert.equal(paired.listening, listening, 'and tells the conversation itself that it listens');
    assert.equal(paired.onNote, note, 'and where a code came that made nobody the owner');
    // How long this process has run: by that the pairing keeps its Identify apart from an earlier one.
    const before = performance.now();
    const ranFor = ranForMs?.();
    const after = performance.now();
    assert.ok(
      typeof ranFor === 'number' && ranFor >= before && ranFor <= after,
      'the pairing is not told how long this process has run',
    );
  });

  it('hands the conversation the person’s own Claude settings and a timer, and pairing codes of as many digits as the pairing of Discord takes', async (t) => {
    const { seen } = await initWith(['--discord']);
    const [deps] = seen.deps;
    assert.ok(deps);

    assert.deepEqual(deps.importClaude?.(), { region: 'us-east-1' });
    assert.deepEqual(seen.imported, ['/home/user']);

    // The timer fires once, after the time it is given and not before, unless it is cancelled.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fired: string[] = [];
    const cancel = deps.after(60_000, () => fired.push('never'));
    deps.after(300_000, () => fired.push('once'));
    cancel();
    t.mock.timers.tick(299_999);
    assert.deepEqual(fired, [], 'not before the delay');
    t.mock.timers.tick(1);
    assert.deepEqual(fired, ['once']);
    t.mock.timers.tick(600_000);
    assert.deepEqual(fired, ['once']);
    t.mock.timers.reset();

    assert.equal(PAIRING_CODE_DIGITS, 6);
    const codes = Array.from({ length: 50 }, () => deps.pairingCode());
    for (const code of codes) assert.match(code, /^[0-9]{6}$/);
    assert.ok(new Set(codes).size > 40, 'the codes differ');
  });

  it('hands the conversation force only with --force, in whichever order the two options stand, and asks whether a daemon runs before a conversation that sets a machine up, with --force and without', async () => {
    for (const args of [
      ['--discord', '--force'],
      ['--force', '--discord'],
    ]) {
      const forced = await initWith(args);
      assert.equal(forced.code, 0, args.join(' '));
      assert.equal(forced.seen.deps[0]?.force, true);
      assert.deepEqual(forced.seen.asked, ['/home/user'], 'once, for the home of the account');
      assert.deepEqual(
        forced.seen.order,
        ['runDiscordInit', 'close'],
        'no daemon runs: the conversation is held',
      );
    }
    const plain = await initWith(['--discord']);
    assert.equal(plain.seen.deps[0]?.force, false);
    assert.deepEqual(plain.seen.asked, ['/home/user'], 'once, for the home of the account');
  });

  it('--force beside a daemon of the account that the service runs: says so, names service stop, asks nothing, loads nothing and exits with 1', async () => {
    const beside = await initWith(['--discord', '--force'], {
      daemon: async () => 4242,
      service: { loaded: true, running: true, pid: 4242 },
    });

    assert.equal(beside.code, 1);
    assert.deepEqual(beside.err, [
      '데몬이 실행 중이어서 init --discord --force를 시작하지 않았습니다 (pid 4242).',
      'service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.',
    ]);
    assert.deepEqual(beside.out, []);
    assert.deepEqual(beside.seen.streams, [], 'the terminal is not touched');
    assert.deepEqual(beside.seen.deps, [], 'the conversation is not begun');
    assert.deepEqual(beside.seen.loaded, [], 'nothing that could ask or connect is loaded');

    const untold = await initWith(['--force', '--discord'], {
      daemon: () =>
        Promise.reject(Object.assign(new Error('a lock that cannot be read'), { code: 'EACCES' })),
    });
    assert.equal(untold.code, 1);
    assert.equal(
      untold.err[0],
      '데몬이 실행 중인지 확인하지 못해 init --discord --force를 시작하지 않았습니다 (Error, EACCES).',
    );
    assert.match(untold.err[1] ?? '', / 경로에 있는 것을 확인해 주세요\.$/);
    assert.equal(untold.err.length, 2);
    assert.deepEqual(untold.seen.loaded, []);
  });

  describe('exits with 0 when the machine is set up, and with 1 when the conversation did not get there', () => {
    const outcomes: readonly (readonly [InitResult, number])[] = [
      [{ outcome: 'configured', files: ['discord.env', 'agent.env', 'config.json'] }, 0],
      [{ outcome: 'already_configured' }, 0],
      [{ outcome: 'cancelled' }, 1],
      [{ outcome: 'failed' }, 1],
    ];
    for (const [outcome, code] of outcomes) {
      it(outcome.outcome, async () => {
        const result = await initWith(['--discord'], { outcome });
        assert.equal(result.code, code);
        assert.equal(result.seen.closed, 1);
        assert.deepEqual([result.out, result.err], [[], []], 'the command adds no line of its own');
      });
    }
  });

  it('closes the terminal and exits with 1 when the conversation breaks off with an error, which it names by its class alone', async () => {
    const { code, seen, err } = await initWith(['--discord'], {
      outcome: new RangeError('a-token of a test'),
    });
    assert.equal(code, 1);
    assert.equal(seen.closed, 1);
    assert.deepEqual(err, ['명령을 끝내지 못했습니다 (RangeError).']);
  });

  it('keeps the outcome of the conversation when the terminal cannot be let go of', async () => {
    const result = await initWith(['--discord'], {
      outcome: { outcome: 'cancelled' },
      onClose: () => {
        throw new Error('the terminal is gone');
      },
    });
    assert.equal(result.code, 1);
    assert.equal(result.seen.closed, 1);
    assert.deepEqual([result.out, result.err], [[], []]);
  });

  it('needs HOME and nothing else of the environment', async () => {
    assert.equal((await initWith(['--discord'], { env: { HOME: '/home/user' } })).code, 0);
    const without = await initWith(['--discord'], { env: { PATH: '/usr/bin' } });
    assert.equal(without.code, 1);
    assert.match(without.err[0] ?? '', /^HOME /);
    assert.deepEqual(without.seen.streams, [], 'the terminal is not touched');
    assert.deepEqual(without.seen.loaded, []);
  });

  it('says that it cannot set Discord up through a wiring that names nothing for it, touches no terminal and exits with 1', async () => {
    const { code, out, err, seen } = await initWith(['--discord'], { unnamed: true });

    assert.equal(code, 1);
    assert.deepEqual([out, err], [[], ['이 프로그램으로는 Discord를 설정할 수 없습니다.']]);
    assert.deepEqual(seen.streams, []);
    assert.deepEqual(seen.loaded, []);
  });

  it('the wiring of the program names the conversation for Discord, the questions and the pairing themselves, and loads them when it is called', async () => {
    const wiring = processWiring();
    assert.equal(typeof wiring.discordInit, 'function');

    const named = await wiring.discordInit?.();

    assert.equal(named?.init.runDiscordInit, runDiscordInit);
    assert.equal(named?.init.importClaudeSettings, importClaudeSettings);
    const check = await import('../../src/adapters/discord-check.ts');
    assert.equal(named?.check.askBot, check.askBot);
    assert.equal(named?.check.askApplication, check.askApplication);
    assert.equal(named?.check.askGuilds, check.askGuilds);
    assert.equal(named?.pairing.pairInChannel, pairInChannel);
    assert.equal(named?.pairing.proveChannel, proveChannel);
    assert.equal(named?.pairing.PAIRING_CODE_DIGITS, PAIRING_CODE_DIGITS);
    // What plain init loads is what it loaded before: the modules of the wiring are the same seven.
    assert.deepEqual(Object.keys(wiring.modules).sort(), [
      'deploy',
      'doctor',
      'init',
      'liveCheck',
      'project',
      'slackCheck',
      'terminal',
    ]);
  });
});
