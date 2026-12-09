/**
 * The command line on a machine whose configuration names Discord, run as a program: `init`
 * says that it cannot set Discord up yet, `project` works on the configuration and keeps its
 * section, and `run` looks for `discord.env` and for no other secrets file of a chat service.
 * No command here gets as far as a connection. And `doctor`, run in this process with the checks
 * that need a program of the system and the real turn replaced: in the form a deploy runs it
 * passes and loads no check of Slack, and with `--live` the real turn is handed the
 * configuration of the machine. Everything else about the command line is held by
 * `test/unit/cli.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { type CliIo, createCommands, main, processWiring, type Wiring } from '../../src/cli.ts';
import { bridgePaths } from '../../src/config.ts';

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

describe('the command line on a machine of Discord', { timeout: 120_000 }, () => {
  it('init: says in one sentence that it cannot set Discord up yet and which files to edit by hand, changes nothing and exits with 0', async () => {
    const { home, configDir } = machine();
    assert.deepEqual(await program(['init'], home), {
      code: 0,
      stdout:
        '이 머신은 Discord로 설정되어 있는데, init은 아직 Discord를 설정하지 못해 아무것도 바꾸지 않았으니 설정을 바꾸려면 설정 디렉터리(~/.config/slack-agent-bridge)의 config.json, discord.env, agent.env를 직접 고쳐 주세요.\n',
      stderr: '',
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
    assert.deepEqual(namesIn(home), ['.config', 'agent-scratch', 'tmp']);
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

  /**
   * Run `doctor` through the command line in this process. The checks that need a program of
   * the system get an answer here (the sandbox, the pinned binary), the service manager and
   * the check of Slack say when they are asked, and the real turn is a stand-in that says what
   * it was handed.
   */
  async function doctor(
    args: readonly string[],
    home: string,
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
          throw new Error('the service is not asked about in the form a deploy runs');
        },
      }),
      modules: {
        ...real.modules,
        slackCheck: async () => {
          asked.push('the check of Slack');
          throw new Error('Slack is not asked on a machine of Discord');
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
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      argv: ['doctor', ...args],
      env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: join(home, 'tmp') },
      print: (line) => out.push(line),
      printError: (line) => err.push(line),
      isTerminal: false,
      root: REPO,
      platform: 'darwin',
    };
    const code = await main(io, createCommands(wiring));
    return { code, out, err, asked, turns };
  }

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

  it('doctor --fit, the form a deploy runs in a new release: passes, prints the rows of the machine, and loads no check of Slack although the run is not offline', async () => {
    const { home, configDir } = complete();

    const fit = await doctor(['--fit'], home);
    assert.equal(fit.code, 0);
    assert.deepEqual(fit.out, [
      ...FITS,
      '– Claude 실제 응답: 실제 턴은 비용이 들어 --live를 줄 때만 실행합니다.',
      '실패 0건, 경고 0건',
    ]);
    assert.deepEqual(fit.err, []);
    assert.deepEqual(fit.asked, [], 'neither Slack nor the service manager was asked anything');
    assert.deepEqual(fit.turns, [], 'no real turn was made');
    assert.equal(fit.out.join('\n').includes(TOKEN), false);

    // A run that must not use the network prints the same: there is nothing to leave out.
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
});
