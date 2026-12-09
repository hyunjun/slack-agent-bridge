/**
 * The command line on a machine whose configuration names Discord, run as a program: `init`
 * says that it cannot set Discord up yet, `project` works on the configuration and keeps its
 * section, and `run` looks for `discord.env` and for no other secrets file of a chat service.
 * No command here gets as far as a connection. And `doctor`, run in this process with the checks
 * that need a program of the system and the real turn replaced: in the form a deploy runs it
 * passes and loads no check of Slack, and with `--live` the real turn is handed the
 * configuration of the machine. Neither `doctor` nor `init` asks for the app manifest of Slack
 * on such a machine, and both ask for it on every other. Everything else about the command
 * line is held by `test/unit/cli.test.ts`.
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
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import { requiredBotScopes } from '../../src/adapters/slack-check.ts';
import { type CliIo, createCommands, main, processWiring, type Wiring } from '../../src/cli.ts';
import { bridgePaths } from '../../src/config.ts';
import type { DoctorDeps } from '../../src/doctor.ts';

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
    program: { root?: string; handed?: DoctorDeps[] } = {},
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
      root: program.root ?? REPO,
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

  // --------------------------------------------------------------------------- the app manifest of Slack

  /** What `doctor` and `init` say when they need the app manifest of Slack and cannot read it. */
  const NO_MANIFEST = 'manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.';

  /** What `init` says of a machine of Discord, and of a machine that is set up for Slack. */
  const INIT_ON_DISCORD =
    '이 머신은 Discord로 설정되어 있는데, init은 아직 Discord를 설정하지 못해 아무것도 바꾸지 않았으니 설정을 바꾸려면 설정 디렉터리(~/.config/slack-agent-bridge)의 config.json, discord.env, agent.env를 직접 고쳐 주세요.\n';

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

  it('init: does not ask for it either: a program that has none says that it cannot set Discord up, changes nothing and exits with 0', async () => {
    const { home, configDir } = machine();

    assert.deepEqual(await init([], home, programWithoutManifest()), {
      code: 0,
      said: INIT_ON_DISCORD,
      out: [],
      err: [],
      askedAboutDaemon: 0,
    });
    assert.deepEqual(namesIn(configDir), ['config.json']);
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
  });

  it('init --force: starts the machine over for Slack and needs the manifest for that: a program that has none says so, asks nothing and exits with 1', async () => {
    const { home, configDir } = machine();

    assert.deepEqual(await init(['--force'], home, programWithoutManifest()), {
      code: 1,
      said: '',
      out: [],
      err: [NO_MANIFEST],
      askedAboutDaemon: 1,
    });
    assert.equal(readFileSync(join(configDir, 'config.json'), 'utf8'), CONFIG);
  });

  describe('on a machine that is not one of Discord, doctor and init ask for the app manifest of Slack: a program that has none says so and exits with 1', () => {
    const slack = { teamId: 'T0000000701', ownerUserId: 'U0000000701' };
    const ofSlack = JSON.stringify({ ...JSON.parse(CONFIG), discord: undefined, slack });
    /** The configuration of a machine, by what it says of its chat service; null for a machine without one. */
    const machines: readonly (readonly [what: string, config: string | null])[] = [
      ['a configuration that names Slack', ofSlack],
      ['no configuration', null],
      [
        'a configuration that holds the sections of both chat services',
        JSON.stringify({ ...JSON.parse(CONFIG), slack }),
      ],
      [
        'a configuration that holds the section of neither',
        JSON.stringify({ ...JSON.parse(CONFIG), discord: undefined }),
      ],
      ['a configuration that is no JSON', '{ "discord": '],
    ];
    for (const [what, config] of machines) {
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
        assert.deepEqual([asked.code, asked.said, asked.out, asked.err], [1, '', [], [NO_MANIFEST]]);
        assert.deepEqual(namesIn(configDir), before);
      });
    }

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
