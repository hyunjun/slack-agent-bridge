/**
 * The command line and a machine that is set up for the other chat service, or for both: `init`
 * that adds a chat service, `init --force` on a machine of both, and `init --remove`. What the
 * command line understands of them, what it looks at before the terminal is touched (the
 * release the service runs, a daemon that runs, the app manifest of Slack), in which order,
 * and for which runs; that it looks for a daemon exactly where the conversation changes a
 * machine that is set up; that it refuses every form on a configuration that names both chat
 * services, as JSON or in a text that is no JSON, and cannot be read, before it looks at any of
 * that, and tells such a file exactly where `init.ts` tells one; and what it prints for a chat
 * service that is taken away. The conversations themselves are held by
 * `test/unit/init-both.test.ts`. A machine without a configuration and a machine of one chat
 * service that runs the command of its own are held by `test/unit/cli.test.ts` and
 * `test/unit/cli-discord.test.ts`.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import { createProcessPort } from '../../src/adapters/processes.ts';
import { requiredBotScopes } from '../../src/adapters/slack-check.ts';
import {
  type CliIo,
  type Commands,
  createCommands,
  main,
  processWiring,
  usage,
  type Wiring,
} from '../../src/cli.ts';
import type { ChatServiceName } from '../../src/config.ts';
import {
  bridgePaths,
  CHAT_SERVICES,
  chatServicesOfFile,
  loadSecrets,
  readConfigFile,
} from '../../src/config.ts';
import { EXIT, LOCK_FILE } from '../../src/daemon.ts';
import type { DiscordInitDeps, InitDeps, RemoveResult } from '../../src/init.ts';
import { removeChatService } from '../../src/init.ts';
import { bridgeVersion, writeRelease } from '../../src/release.ts';

const REPO = join(import.meta.dirname, '..', '..');
const CLI = join(REPO, 'src', 'cli.ts');

// The secrets of these tests. Assembled at run time, so that no token-shaped literal stands in
// this file.
const BOT = ['xoxb', 'kqzjxvbwpm', 'tfghycdnrs'].join('-');
const APP = ['xapp', 'wzqkjxhvgb', 'mlpnrtcsdf'].join('-');

const TEAM = 'T0000000001';
const SLACK_OWNER = 'U0000000001';
const SLACK = { teamId: 'T0000000009', ownerUserId: 'U0000000009' };
const DISCORD = {
  guildId: '100000000000000921',
  channelId: '100000000000000922',
  ownerUserId: '100000000000000923',
  applicationId: '100000000000000924',
};

/** What a machine holds beside the sections of its chat services. */
const REST = {
  defaults: { agent: 'claude', project: 'notes' },
  projects: { notes: { path: '~/notes' } },
  agents: { claude: { model: 'a-model', region: 'us-east-1' } },
};

/** The text of a configuration with these sections. */
function configOf(sections: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ machine: { name: 'studio' }, ...sections, ...REST }, null, 2)}\n`;
}

/** What `config.json` of a machine holds; null for a machine that has none. */
const CONFIGS = {
  none: null,
  slack: configOf({ slack: SLACK }),
  discord: configOf({ discord: DISCORD }),
  both: configOf({ slack: SLACK, discord: DISCORD }),
  brokenBoth: configOf({ slack: {}, discord: DISCORD }),
} as const;

/**
 * Every kind of machine `init` can be run on, by what its `config.json` holds, each with the
 * chat service a run of `init` adds to it: the other one, where the daemon starts with a
 * configuration of one chat service, and none on every other machine.
 */
const MACHINES: readonly (readonly [what: string, config: string | null, added?: ChatServiceName])[] = [
  ['has no configuration', CONFIGS.none],
  ['is one of Slack', CONFIGS.slack, 'discord'],
  ['is one of Discord', CONFIGS.discord, 'slack'],
  ['is one of both', CONFIGS.both],
  ['is one of Slack, written on one line', JSON.stringify(JSON.parse(CONFIGS.slack)), 'discord'],
  [
    'is one of Discord, behind a byte order mark',
    `${String.fromCodePoint(0xfeff)}${CONFIGS.discord}`,
    'slack',
  ],
  ['names Slack and breaks a rule', configOf({ slack: SLACK, colour: 'blue' })],
  ['names Discord and breaks a rule', configOf({ discord: { ...DISCORD, channelId: 'general' } })],
  ['names both and breaks a rule', CONFIGS.brokenBoth],
  ['names neither chat service', configOf({})],
  ['is no JSON', '{ "discord": '],
];

const LINES = {
  addingSlack:
    'Discord로 설정된 머신에 Slack을 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  addingDiscord:
    'Slack으로 설정된 머신에 Discord를 추가합니다. 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  slackOver:
    'Slack과 Discord를 함께 쓰는 머신에서 Slack 설정만 다시 합니다. Discord 설정, 머신 이름, 에이전트 설정, 프로젝트는 그대로 둡니다.',
  beside: (named: string, pid: number): string =>
    `데몬이 실행 중이어서 ${named}${named === 'init' ? '을' : '를'} 시작하지 않았습니다 (pid ${pid}).`,
  stopFirst: 'service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.',
  untold: (named: string, error: string): string =>
    `데몬이 실행 중인지 확인하지 못해 ${named}${named === 'init' ? '을' : '를'} 시작하지 않았습니다 (${error}).`,
  readsOne: (version: string, named: string): string =>
    `지금 릴리스(${version})는 Slack과 Discord 항목이 함께 있는 config.json을 읽지 못해 ${named}${named === 'init' ? '을' : '를'} 시작하지 않았습니다.`,
  deployFirst: 'deploy로 이 버전을 먼저 배포한 뒤 다시 실행해 주세요.',
  noManifest: 'manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.',
  cannotRemove: '이 프로그램으로는 채팅 서비스를 뺄 수 없습니다.',
  bothUnreadable:
    'Slack과 Discord 항목이 함께 있는 이 머신의 config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',
} as const;

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-cli-both-')));
  scratches.push(dir);
  return dir;
}

/** Puts a file in its place with its mode, whatever the mask of the process is. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

/** A home directory with that configuration, and the directory of its project. */
function machine(config: string | null): { home: string; configDir: string; config: string } {
  const home = scratch();
  const { configDir } = bridgePaths(home);
  mkdirSync(join(home, 'notes'));
  mkdirSync(join(home, 'tmp'));
  if (config !== null) place(join(configDir, 'config.json'), config, 0o644);
  return { home, configDir, config: join(configDir, 'config.json') };
}

/** A commit id of one repeated digit. */
const SHA = 'b'.repeat(40);

/**
 * Makes `current` of a home lead to a release whose package gives itself that version.
 * @returns The version of the bridge that release has.
 */
function release(home: string, version: string): string {
  const { installDir } = bridgePaths(home);
  const dir = join(installDir, 'releases', SHA);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
  symlinkSync(`releases/${SHA}`, join(installDir, 'current'));
  return bridgeVersion(dir);
}

/** A directory a program could live in that holds no app manifest: a package and nothing else. */
function programWithoutManifest(): string {
  const root = scratch();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  return root;
}

type Seen = {
  /** The home directories whose daemon the command asked about. */
  asked: string[];
  /** What the command loaded through the wiring, in order. */
  loaded: string[];
  /** How often the command asked for the terminal. */
  terminals: number;
  slack: InitDeps[];
  discord: DiscordInitDeps[];
  /** What the removal of the wiring was called with. */
  removed: [home: string, service: ChatServiceName][];
};

type Run = {
  /** Where the program lives; the repository unless the test names another. */
  root?: string;
  daemon?: () => Promise<number | undefined>;
  /** What the person typed, ahead of the questions. Without it the input has ended. */
  typed?: string;
  /**
   * `real`: the conversations of `init.ts` themselves, on streams of the test, with what asks
   * Slack and what pairs there replaced by stand-ins that confirm and pair at once. Otherwise
   * stand-ins that record what they were handed and end as configured.
   */
  conversations?: 'real';
  /** What takes a chat service away: the real one unless the test names another; null for a wiring that names none. */
  removal?: null | ((home: string, service: ChatServiceName) => RemoveResult);
};

/**
 * Run `init` through the command line in this process, on a wiring that records what the
 * command asked for and loaded.
 */
async function init(
  args: readonly string[],
  home: string,
  run: Run = {},
): Promise<{ code: number; out: string[]; err: string[]; said: string; seen: Seen }> {
  const seen: Seen = { asked: [], loaded: [], terminals: 0, slack: [], discord: [], removed: [] };
  const input = new PassThrough();
  if (run.typed === undefined) input.end();
  else input.write(run.typed);
  const output = new PassThrough();
  let said = '';
  output.setEncoding('utf8').on('data', (chunk: string) => {
    said += chunk;
  });
  const real = processWiring();
  const scopes = requiredBotScopes(
    JSON.parse(readFileSync(join(REPO, 'manifest', 'slack-app.json'), 'utf8')),
  );
  const refuse = (name: string) => async (): Promise<never> =>
    assert.fail(`the ${name} module is not to be loaded for init`);
  const wiring: Wiring = {
    ...real,
    launchd: () => assert.fail('the service is not to be touched here'),
    systemd: () => assert.fail('the service is not to be touched here'),
    daemon(of) {
      seen.asked.push(of);
      return (run.daemon ?? (async () => undefined))();
    },
    terminal: () => {
      seen.terminals += 1;
      return { input, output };
    },
    discordCheck: refuse('discord-check of doctor'),
    discordInit: async () => {
      seen.loaded.push('discordInit');
      const setup = await real.discordInit?.();
      assert.ok(setup !== undefined);
      if (run.conversations === 'real') return setup;
      return {
        ...setup,
        init: {
          ...setup.init,
          async runDiscordInit(deps) {
            seen.discord.push(deps);
            return { outcome: 'configured', files: [] };
          },
        },
      };
    },
    initRemoval: async () => {
      seen.loaded.push('initRemoval');
      return {
        removeChatService(of, service) {
          seen.removed.push([of, service]);
          return (run.removal ?? removeChatService)(of, service);
        },
      };
    },
    modules: {
      doctor: refuse('doctor'),
      liveCheck: refuse('live-check'),
      project: refuse('project'),
      deploy: refuse('deploy'),
      terminal: async () => {
        seen.loaded.push('terminal');
        return real.modules.terminal();
      },
      slackCheck: async () => {
        seen.loaded.push('slackCheck');
        return {
          askBotToken: async () => ({ ok: true, teamId: TEAM, botUserId: 'U0000000002', scopes }) as const,
          askAppToken: async () => ({ ok: true }) as const,
        };
      },
      init: async () => {
        seen.loaded.push('init');
        const module = await real.modules.init();
        return {
          ...module,
          async runInit(deps) {
            if (run.conversations === 'real') return module.runInit(deps);
            seen.slack.push(deps);
            return { outcome: 'configured', files: [] };
          },
          // The owner sends the code the moment the pairing listens.
          async pairWithOwner(options) {
            options.listening();
            return { userId: SLACK_OWNER };
          },
        };
      },
    },
  };
  if (run.removal === null) delete wiring.initRemoval;
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    argv: ['init', ...args],
    env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: join(home, 'tmp') },
    print: (line) => out.push(line),
    printError: (line) => err.push(line),
    isTerminal: false,
    root: run.root ?? REPO,
    platform: 'darwin',
  };
  const code = await main(io, createCommands(wiring));
  return { code, out, err, said, seen };
}

/** The command of a chat service's conversation, as a line names it. */
const COMMAND: Readonly<Record<ChatServiceName, string>> = { slack: 'init', discord: 'init --discord' };
/** The arguments that name a chat service. */
const ARGS: Readonly<Record<ChatServiceName, readonly string[]>> = { slack: [], discord: ['--discord'] };

// ----------------------------------------------------------------------------- the command line

describe('the command line: init --remove', { timeout: 30_000 }, () => {
  /** Commands that only record that they were called. */
  function recorded(): { commands: Partial<Commands>; calls: (readonly string[])[] } {
    const calls: (readonly string[])[] = [];
    return {
      calls,
      commands: {
        init: async ({ args }) => {
          calls.push(args);
          return 0;
        },
        doctor: async () => assert.fail('doctor is not called here'),
      },
    };
  }

  const fakeIo = (argv: readonly string[]): { io: CliIo; out: string[]; err: string[] } => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        argv,
        env: {},
        print: (line) => out.push(line),
        printError: (line) => err.push(line),
        isTerminal: false,
        root: REPO,
        platform: 'darwin',
      },
    };
  };

  it('is understood alone and with --discord, in whichever order the two stand', async () => {
    for (const args of [['--remove'], ['--discord', '--remove'], ['--remove', '--discord']]) {
      const { commands, calls } = recorded();
      const { io, out, err } = fakeIo(['init', ...args]);
      assert.equal(await main(io, commands), EXIT.ok, args.join(' '));
      assert.deepEqual(calls, [args]);
      assert.deepEqual([out, err], [[], []]);
    }
  });

  it('is not understood with --force, twice, as an argument, or for another command: the usage, and 2', async () => {
    const lines = usage().replace(/\n$/, '').split('\n');
    for (const argv of [
      ['init', '--remove', '--force'],
      ['init', '--force', '--remove'],
      ['init', '--force', '--discord', '--remove'],
      ['init', '--remove', '--remove'],
      ['init', 'remove'],
      ['init', '--Remove'],
      ['init', '--remove=slack'],
      ['doctor', '--remove'],
      ['deploy', '--remove'],
    ]) {
      const { commands, calls } = recorded();
      const { io, out, err } = fakeIo(argv);
      assert.equal(await main(io, commands), EXIT.usage, argv.join(' '));
      assert.deepEqual([calls, out, err], [[], [], lines], argv.join(' '));
    }
  });

  it('the usage names the form in a line of its own, and says of both forms of init and of --force what they do on a machine of the other chat service and of both', () => {
    const lines = usage().split('\n');
    assert.deepEqual(
      lines.filter((line) => /^ {2}init /.test(line)),
      [
        '  init [--discord] [--force]           이 머신을 설정합니다: 토큰, 소유자, 설정 파일. --discord를 주면 Slack 대신 Discord로 설정합니다. 다른 서비스로 설정된 머신에서는 그 서비스를 그대로 두고 추가하며, 데몬이 실행 중이면 추가하지 않습니다.',
        '  init [--discord] --remove            Slack과 Discord를 함께 쓰는 머신에서 한 서비스를 뺍니다: --discord를 주면 Discord, 아니면 Slack. 데몬이 실행 중이면 하지 않습니다.',
        '  init --force           이미 있는 설정을 새로 만듭니다. Slack과 Discord를 함께 쓰는 머신에서는 그 서비스의 설정만 새로 만듭니다. 데몬이 실행 중이면 하지 않습니다.',
      ],
    );
  });
});

// ----------------------------------------------------------------------------- a run that adds

describe('init on a machine of the other chat service: what the command line looks at before the conversation adds', {
  timeout: 60_000,
}, () => {
  for (const service of CHAT_SERVICES) {
    const other = service === 'slack' ? 'discord' : 'slack';
    const named = COMMAND[service];
    const args = ARGS[service];

    it(`${named}: asks once whether a daemon of the account runs, and holds the conversation without force when none does`, async () => {
      const { home } = machine(CONFIGS[other]);

      const ran = await init(args, home);

      assert.equal(ran.code, EXIT.ok);
      assert.deepEqual(ran.seen.asked, [home]);
      assert.deepEqual([ran.out, ran.err], [[], []]);
      const deps = service === 'slack' ? ran.seen.slack : ran.seen.discord;
      assert.deepEqual(
        deps.map((handed) => [handed.home, handed.force]),
        [[home, false]],
      );
      assert.deepEqual(service === 'slack' ? ran.seen.discord : ran.seen.slack, []);
    });

    it(`${named}: beside a daemon of the account says so, names service stop, asks nothing, loads nothing and exits with 1`, async () => {
      const { home, config } = machine(CONFIGS[other]);
      const before = readFileSync(config, 'utf8');

      const ran = await init(args, home, { daemon: async () => 4242 });

      assert.equal(ran.code, EXIT.failed);
      assert.deepEqual(ran.err, [LINES.beside(named, 4242), LINES.stopFirst]);
      assert.deepEqual([ran.out, ran.said], [[], '']);
      assert.deepEqual(ran.seen.loaded, [], 'nothing that could ask or connect is loaded');
      assert.equal(ran.seen.terminals, 0, 'the terminal is not touched');
      assert.equal(readFileSync(config, 'utf8'), before);
    });

    it(`${named}: where the lock does not let it tell whether a daemon runs, says so and where the lock lies, asks nothing and exits with 1`, async () => {
      const { home } = machine(CONFIGS[other]);

      const ran = await init(args, home, {
        daemon: () => Promise.reject(Object.assign(new Error('a lock nobody may read'), { code: 'EACCES' })),
      });

      assert.equal(ran.code, EXIT.failed);
      assert.deepEqual(ran.err, [
        LINES.untold(named, 'Error, EACCES'),
        `${join(bridgePaths(home).stateDir, LOCK_FILE)} 경로에 있는 것을 확인해 주세요.`,
      ]);
      assert.deepEqual(ran.seen.loaded, []);
      assert.equal(ran.seen.terminals, 0);
    });

    it(`${named}: is refused where the release the service runs could not read a configuration of both, before a daemon is asked about: which release, and to deploy first`, async () => {
      for (const version of ['0.0.0', '0.0.9', '0.1.0-rc.1', 'next']) {
        const { home, config } = machine(CONFIGS[other]);
        const before = readFileSync(config, 'utf8');
        const running = release(home, version);

        const ran = await init(args, home, { daemon: async () => 4242 });

        assert.equal(ran.code, EXIT.failed, version);
        assert.deepEqual(ran.err, [LINES.readsOne(running, named), LINES.deployFirst], version);
        assert.deepEqual([ran.out, ran.said, ran.seen.asked, ran.seen.loaded], [[], '', [], []], version);
        assert.equal(ran.seen.terminals, 0, version);
        assert.equal(readFileSync(config, 'utf8'), before, version);
      }
    });

    it(`${named}: goes on where that release reads a configuration of both, and where there is no release that could fail to read it`, async () => {
      for (const version of ['0.1.0', '0.1.1', '1.0.0', '0.10.0']) {
        const { home } = machine(CONFIGS[other]);
        release(home, version);
        const ran = await init(args, home);
        assert.deepEqual([ran.code, ran.err, ran.seen.asked], [EXIT.ok, [], [home]], version);
      }

      const without = machine(CONFIGS[other]);
      assert.equal((await init(args, without.home)).code, EXIT.ok, 'a machine without a release');

      const nowhere = machine(CONFIGS[other]);
      const { installDir } = bridgePaths(nowhere.home);
      mkdirSync(installDir, { recursive: true });
      symlinkSync('releases/nowhere', join(installDir, 'current'));
      assert.equal((await init(args, nowhere.home)).code, EXIT.ok, 'a link that leads nowhere');

      // What is no link was made by no deploy, and is no release a deploy goes back to.
      const foreign = machine(CONFIGS[other]);
      const current = join(bridgePaths(foreign.home).installDir, 'current');
      mkdirSync(current, { recursive: true });
      writeFileSync(join(current, 'package.json'), JSON.stringify({ version: '0.0.0' }));
      assert.equal((await init(args, foreign.home)).code, EXIT.ok, 'a directory in the place of the link');
    });
  }

  it('init: needs the app manifest of Slack to add Slack, and looks for a daemon first: a program that has none says so, asks nothing and exits with 1', async () => {
    const { home, configDir } = machine(CONFIGS.discord);

    const without = await init([], home, { root: programWithoutManifest() });

    assert.deepEqual(
      [without.code, without.out, without.err, without.said],
      [EXIT.failed, [], [LINES.noManifest], ''],
    );
    assert.deepEqual(without.seen.asked, [home], 'the daemon was asked about first');
    assert.deepEqual(without.seen.loaded, []);
    assert.deepEqual(readdirSync(configDir), ['config.json']);

    const beside = await init([], home, { root: programWithoutManifest(), daemon: async () => 7 });
    assert.deepEqual(beside.err, [LINES.beside('init', 7), LINES.stopFirst]);

    // With it, the conversation is handed the scopes the manifest names.
    const withIt = await init([], home);
    assert.deepEqual(
      requiredBotScopes(withIt.seen.slack[0]?.manifest),
      requiredBotScopes(JSON.parse(readFileSync(join(REPO, 'manifest', 'slack-app.json'), 'utf8'))),
    );
  });

  it('init --discord: needs no app manifest to add Discord, and loads nothing that asks Slack', async () => {
    const { home } = machine(CONFIGS.slack);

    const ran = await init(['--discord'], home, { root: programWithoutManifest() });

    assert.deepEqual([ran.code, ran.err], [EXIT.ok, []]);
    assert.deepEqual(ran.seen.loaded.sort(), ['discordInit', 'terminal']);
  });
});

describe('the command line looks for a daemon, and at the release, exactly where the conversation adds', {
  timeout: 60_000,
}, () => {
  const adding: Readonly<Record<ChatServiceName, string>> = {
    slack: LINES.addingSlack,
    discord: LINES.addingDiscord,
  };

  for (const service of CHAT_SERVICES) {
    for (const [what, config, added] of MACHINES) {
      const adds = added === service;

      it(`${COMMAND[service]} on a machine whose configuration ${what}: ${adds ? 'adds, and both are looked at' : 'adds nothing, and neither is looked at'}`, async () => {
        const { home } = machine(config);
        // The input has ended: a conversation that begins says its first line, asks, and is cancelled.
        const ran = await init(ARGS[service], home, { conversations: 'real' });

        assert.equal(ran.said.startsWith(`${adding[service]}\n`), adds, ran.said);
        assert.deepEqual(ran.seen.asked, adds ? [home] : []);
        assert.equal(ran.said.includes(adding[service]), adds);

        // The release is looked at for the same runs: one that could not read both refuses those, and no other.
        const old = machine(config);
        release(old.home, '0.0.0');
        const refused = await init(ARGS[service], old.home, { conversations: 'real' });
        assert.equal(refused.err.includes(LINES.deployFirst), adds, refused.err.join('\n'));
        if (adds) assert.deepEqual([refused.said, refused.seen.asked], ['', []]);
      });
    }
  }

  it('a directory in the place of config.json, and a home the bridge cannot name its configuration in, add nothing', async () => {
    const { home, config } = machine(null);
    mkdirSync(config, { recursive: true });
    for (const service of CHAT_SERVICES) {
      const ran = await init(ARGS[service], home, { conversations: 'real' });
      assert.deepEqual(ran.seen.asked, [], service);
      assert.match(ran.said, /^이 머신은 이미 설정되어 있습니다\.\n/, service);

      const roundabout = await init(ARGS[service], `${home}/tmp/..`, { conversations: 'real' });
      assert.deepEqual([roundabout.code, roundabout.seen.asked], [EXIT.failed, []], service);
    }
  });
});

describe('init that adds, through the command line, with the conversation itself', {
  timeout: 60_000,
}, () => {
  it('init on a machine of Discord: asks the two tokens and nothing else, and leaves a machine of both that the daemon reads', async () => {
    const { home, configDir, config } = machine(CONFIGS.discord);
    place(join(configDir, 'discord.env'), 'DISCORD_BOT_TOKEN=a.token.of-a-test\n');
    place(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=a-word-of-a-test\n');

    const ran = await init([], home, { conversations: 'real', typed: `${BOT}\n${APP}\n` });

    assert.deepEqual([ran.code, ran.out, ran.err], [EXIT.ok, [], []], ran.said);
    assert.deepEqual(ran.seen.asked, [home]);
    assert.match(ran.said, new RegExp(`^${LINES.addingSlack}\n봇 토큰 `));
    assert.match(ran.said, /설정 파일을 썼습니다: slack\.env, config\.json\n/);
    assert.match(ran.said, /그다음: service start 명령으로 서비스를 시작하세요\.\n$/);
    assert.equal(ran.said.includes(BOT) || ran.said.includes(APP), false);
    const now: Record<string, unknown> = readConfigFile(config, { home }, CHAT_SERVICES);
    assert.deepEqual(now.discord, DISCORD);
    assert.deepEqual(now.slack, { teamId: TEAM, ownerUserId: SLACK_OWNER, logChannelId: null });
    assert.deepEqual(loadSecrets(join(configDir, 'slack.env')), {
      SLACK_BOT_TOKEN: BOT,
      SLACK_APP_TOKEN: APP,
    });
    assert.equal(readFileSync(join(configDir, 'config.json.bak'), 'utf8'), CONFIGS.discord);
    assert.deepEqual(readdirSync(configDir).sort(), [
      'agent.env',
      'config.json',
      'config.json.bak',
      'discord.env',
      'slack.env',
    ]);
  });

  it('init --force on a machine of both: looks for a daemon and needs the manifest as --force does on every machine, and starts Slack over', async () => {
    const { home, configDir, config } = machine(CONFIGS.both);
    place(join(configDir, 'discord.env'), 'DISCORD_BOT_TOKEN=a.token.of-a-test\n');

    const beside = await init(['--force'], home, { conversations: 'real', daemon: async () => 4242 });
    assert.deepEqual(beside.err, [LINES.beside('init --force', 4242), LINES.stopFirst]);

    // A release that reads one chat service alone keeps nobody from starting one over: nothing is added.
    release(home, '0.0.0');
    const ran = await init(['--force'], home, { conversations: 'real', typed: `${BOT}\n${APP}\n` });

    assert.deepEqual([ran.code, ran.err, ran.seen.asked], [EXIT.ok, [], [home]], ran.said);
    assert.match(ran.said, new RegExp(`^${LINES.slackOver}\n봇 토큰 `));
    const now: Record<string, unknown> = readConfigFile(config, { home }, CHAT_SERVICES);
    assert.deepEqual(now.discord, DISCORD);
    assert.deepEqual(now.slack, { teamId: TEAM, ownerUserId: SLACK_OWNER, logChannelId: null });
    assert.equal(readFileSync(join(configDir, 'config.json.bak'), 'utf8'), CONFIGS.both);
  });
});

// ----------------------------------------------------------------------------- a configuration of both that cannot be read

describe('init on a machine whose configuration names both chat services and cannot be read: the command line refuses every form before it looks at anything else', {
  timeout: 60_000,
}, () => {
  /** Every form of `init`, with its options in either order. */
  const FORMS: readonly (readonly string[])[] = [
    [],
    ['--force'],
    ['--remove'],
    ['--discord'],
    ['--discord', '--force'],
    ['--force', '--discord'],
    ['--discord', '--remove'],
  ];

  /** Such a file that is JSON, broken in the ways an owner breaks one by hand: its object holds both sections. */
  const BROKEN: readonly (readonly [what: string, config: string])[] = [
    ['a section that names nothing', CONFIGS.brokenBoth],
    ['a slip in the path of its project', CONFIGS.both.replace('"~/notes"', '"notes"')],
    ['a key the bridge does not know', configOf({ slack: SLACK, discord: DISCORD, colour: 'blue' })],
    ['a byte order mark before it', `${String.fromCodePoint(0xfeff)}${CONFIGS.brokenBoth}`],
  ];

  /** Such a file that is no JSON: its text holds the names of both sections, each as the name of a member. */
  const NO_JSON: readonly (readonly [what: string, config: string])[] = [
    ['a comma missing between its two sections', CONFIGS.both.replace('},\n  "discord"', '}\n  "discord"')],
    ['half a file, cut behind the two sections', CONFIGS.both.slice(0, -20)],
    ['a line behind two slashes', CONFIGS.both.replace('  "defaults"', '  // by hand\n  "defaults"')],
    [
      'a brace missing behind the section of Slack',
      CONFIGS.both.replace('\n  },\n  "discord"', ',\n  "discord"'),
    ],
  ];

  /** Every such file. */
  const UNREADABLE: readonly (readonly [what: string, config: string])[] = [...BROKEN, ...NO_JSON];

  /** What a configuration directory holds: its files with their text. */
  const held = (configDir: string): string[] =>
    readdirSync(configDir).map((name) => `${name}: ${readFileSync(join(configDir, name), 'utf8')}`);

  it('the files of these tests name the sections of both, as JSON or in a text that is no JSON, and the daemon starts with none of them', () => {
    assert.equal(new Set(UNREADABLE.map(([, config]) => config)).size, UNREADABLE.length);
    for (const [what, config] of BROKEN) {
      const { home, config: file } = machine(config);
      assert.deepEqual(chatServicesOfFile(file), ['slack', 'discord'], what);
      assert.throws(() => readConfigFile(file, { home }, CHAT_SERVICES), what);
    }
    for (const [what, config] of NO_JSON) {
      const { home, config: file } = machine(config);
      assert.throws(() => JSON.parse(config), SyntaxError, what);
      assert.deepEqual(chatServicesOfFile(file), [], what);
      assert.match(config, /"slack"\s*:/, what);
      assert.match(config, /"discord"\s*:/, what);
      assert.throws(() => readConfigFile(file, { home }, CHAT_SERVICES), what);
    }
  });

  for (const args of FORMS) {
    const named = ['init', ...args].join(' ');

    it(`${named}: says the one line of such a file on the error output and exits with 1, and has not asked whether a daemon runs, looked at the release or for the manifest, loaded anything or touched the terminal`, async () => {
      for (const [what, config] of UNREADABLE) {
        const { home, configDir } = machine(config);
        // Everything a form of init looks at would refuse it in words of its own: a release that
        // reads one chat service alone, a daemon that runs, a program without the manifest, and
        // a wiring that names no removal.
        release(home, '0.0.0');
        const before = held(configDir);

        const ran = await init(args, home, {
          root: programWithoutManifest(),
          daemon: async () => 4242,
          conversations: 'real',
          removal: null,
        });

        assert.equal(ran.code, EXIT.failed, what);
        assert.deepEqual(ran.err, [LINES.bothUnreadable], what);
        assert.deepEqual([ran.out, ran.said], [[], ''], what);
        assert.deepEqual(
          ran.seen.asked,
          [],
          `${what}: nobody is told to stop a daemon for a run that changes nothing`,
        );
        assert.deepEqual(ran.seen.loaded, [], what);
        assert.equal(ran.seen.terminals, 0, what);
        assert.deepEqual(held(configDir), before, what);
      }
    });
  }

  it('says of such a file what the conversations and the removal of init.ts say of it: the same line', async () => {
    for (const [what, config] of UNREADABLE) {
      for (const service of CHAT_SERVICES) {
        const { home } = machine(config);
        assert.deepEqual(
          removeChatService(home, service),
          { outcome: 'refused', lines: [LINES.bothUnreadable] },
          `${what}: the removal of ${service}`,
        );
        // The conversation itself, where the command line did not tell the file: it was written
        // after the command line had looked.
        const fresh = machine(null);
        const ran = await init([...ARGS[service], '--force'], fresh.home, {
          conversations: 'real',
          daemon: async () => {
            place(fresh.config, config, 0o644);
            return undefined;
          },
        });
        assert.deepEqual(
          [ran.code, ran.out, ran.err, ran.said],
          [EXIT.failed, [], [], `${LINES.bothUnreadable}\n`],
          `${what}: the conversation of ${service}`,
        );
        assert.equal(readFileSync(fresh.config, 'utf8'), config, what);
      }
    }
  });

  it('tells such a file exactly where init.ts tells one, configuration by configuration: the two hold one rule', async () => {
    /** Takes the comma behind the last section of a chat service out of a configuration: what is left is no JSON. */
    const withoutAComma = (config: string): string => config.replace('},\n  "defaults"', '}\n  "defaults"');
    const aliased = CONFIGS.slack.replaceAll('"notes"', '"discord"');
    const kinds: readonly (readonly [what: string, config: string | null])[] = [
      ...MACHINES.map(([what, config]) => [`a configuration that ${what}`, config] as const),
      ...UNREADABLE,
      ['both, behind a byte order mark', `${String.fromCodePoint(0xfeff)}${CONFIGS.both}`],
      ['Slack alone without a comma', withoutAComma(CONFIGS.slack)],
      ['Discord alone without a comma', withoutAComma(CONFIGS.discord)],
      ['both without a comma', withoutAComma(CONFIGS.both)],
      ['Slack alone with a project under the alias discord', aliased],
      [
        'the same and a key the bridge does not know',
        aliased.replace('  "defaults"', '  "colour": "blue",\n  "defaults"'),
      ],
      ['the same without a comma', withoutAComma(aliased)],
      ['a list around a configuration of both', `[${CONFIGS.both}]`],
      ['a file that holds nothing', ''],
      ['both names with a space or a line end before their colons', '{ "slack" : {}, "discord"\n: {}, }'],
      ['both names in quotes, one without a colon behind it', '{ "slack": {}, "discord" }'],
      ['both names without quotes', '{ slack: {}, discord: {} }'],
      ['both names in a text of a file that is no JSON', '{ "note": "slack: one, discord: two" '],
      [
        'one name as that of a member and the other inside a text, in a file that is no JSON',
        `{ "slack": {}, "note": ${JSON.stringify('"discord": {}')} `,
      ],
    ];
    const told: string[] = [];
    for (const [what, config] of kinds) {
      const { home } = machine(config);
      const byInit = CHAT_SERVICES.map((service) =>
        removeChatService(home, service).lines.includes(LINES.bothUnreadable),
      );
      assert.equal(byInit[0], byInit[1], what);

      // A daemon runs: a form the command line does not refuse over the file is told of it.
      const ran = await init(['--remove'], home, { daemon: async () => 4242 });
      const byTheCommandLine = ran.err.includes(LINES.bothUnreadable);

      assert.equal(byTheCommandLine, byInit[0], what);
      assert.deepEqual(ran.seen.asked, byTheCommandLine ? [] : [home], what);
      if (byTheCommandLine) told.push(what);
    }
    assert.deepEqual(told, [
      'a configuration that names both and breaks a rule',
      ...UNREADABLE.map(([what]) => what),
      'both without a comma',
      'the same without a comma',
      'both names with a space or a line end before their colons',
    ]);
  });

  it('a configuration that names one chat service or none and cannot be read is no such file, also where it is no JSON and where a text in it holds the name of the other: init --force looks for a daemon as on every machine, and init says that the machine is set up', async () => {
    const others: readonly (readonly [what: string, config: string])[] = [
      ['names Slack and breaks a rule', configOf({ slack: SLACK, colour: 'blue' })],
      ['names Discord and breaks a rule', configOf({ discord: { ...DISCORD, channelId: 'general' } })],
      ['names neither chat service', configOf({})],
      [
        'names Slack, and holds a section of Discord as the text of a key the bridge does not know',
        configOf({ slack: SLACK, note: `"discord": ${JSON.stringify(DISCORD)}` }),
      ],
      [
        'is half a file of both, cut before it names Discord',
        CONFIGS.both.slice(0, CONFIGS.both.indexOf('"discord"')),
      ],
      [
        'names Slack, is no JSON, and belongs to a machine that is named discord',
        CONFIGS.slack.replace('"studio"', '"discord"').replace('},\n  "defaults"', '}\n  "defaults"'),
      ],
      ['is no JSON and names neither', '{ "machine": '],
    ];
    for (const [what, config] of others) {
      const looked = machine(config);
      assert.throws(() => readConfigFile(looked.config, { home: looked.home }, CHAT_SERVICES), what);
      for (const service of CHAT_SERVICES) {
        const { home, config: file } = machine(config);
        const named = `${COMMAND[service]} --force`;

        const forced = await init([...ARGS[service], '--force'], home, { daemon: async () => 4242 });
        assert.deepEqual(forced.err, [LINES.beside(named, 4242), LINES.stopFirst], `${what}: ${named}`);
        assert.deepEqual(forced.seen.asked, [home], `${what}: ${named}`);

        const plain = await init(ARGS[service], home, { conversations: 'real' });
        assert.deepEqual([plain.code, plain.err], [EXIT.ok, []], `${what}: ${COMMAND[service]}`);
        assert.match(plain.said, /^이 머신은 이미 설정되어 있습니다\.\n/, `${what}: ${COMMAND[service]}`);
        assert.equal(readFileSync(file, 'utf8'), config, what);
      }
    }
  });
});

// ----------------------------------------------------------------------------- taking one away

describe('init --remove: takes a chat service away through the command line', { timeout: 60_000 }, () => {
  for (const service of CHAT_SERVICES) {
    const named = `${COMMAND[service]} --remove`;
    const args = [...ARGS[service], '--remove'];
    const other = service === 'slack' ? 'discord' : 'slack';

    it(`${named}: asks whether a daemon runs, takes the chat service away for the home of the account, prints what is said of it and exits with 0`, async () => {
      const { home, config } = machine(CONFIGS.both);

      const ran = await init(args, home, { root: programWithoutManifest() });

      assert.equal(ran.code, EXIT.ok, ran.err.join('\n'));
      assert.deepEqual(ran.seen.asked, [home]);
      assert.deepEqual(ran.seen.removed, [[home, service]]);
      assert.deepEqual(ran.err, []);
      assert.equal(ran.out.length, 6);
      assert.match(ran.out[2] ?? '', /^config\.json에서 (Slack|Discord) 항목을 뺐습니다\.$/);
      assert.equal(ran.out.at(-1), '그다음: service start 명령으로 서비스를 시작하세요.');
      // Nothing is asked: the terminal is not touched, and nothing of a conversation is loaded.
      assert.deepEqual([ran.seen.terminals, ran.said, ran.seen.loaded], [0, '', ['initRemoval']]);
      const now = readConfigFile(config, { home }, CHAT_SERVICES);
      assert.deepEqual(Object.hasOwn(now, service), false);
      assert.deepEqual(Object.hasOwn(now, other), true);
    });

    it(`${named}: beside a daemon of the account says so, names service stop, removes nothing and loads nothing`, async () => {
      const { home, config } = machine(CONFIGS.both);

      const ran = await init(args, home, { daemon: async () => 4242 });

      assert.equal(ran.code, EXIT.failed);
      assert.deepEqual(ran.err, [LINES.beside(named, 4242), LINES.stopFirst]);
      assert.deepEqual([ran.out, ran.seen.removed, ran.seen.loaded], [[], [], []]);
      assert.equal(readFileSync(config, 'utf8'), CONFIGS.both);
    });

    it(`${named}: prints what it is refused with to the error output, and exits with 1`, async () => {
      for (const what of ['none', service, other, 'brokenBoth'] as const) {
        const { home, configDir } = machine(CONFIGS[what]);
        /** What the configuration directory holds: its files with their text, or that it is not there. */
        const held = (): string[] =>
          existsSync(configDir)
            ? readdirSync(configDir).map((name) => `${name}: ${readFileSync(join(configDir, name), 'utf8')}`)
            : ['no configuration directory'];
        const before = held();

        const ran = await init(args, home);

        assert.equal(ran.code, EXIT.failed, what);
        assert.deepEqual(ran.out, [], what);
        assert.equal(ran.err.length, 1, what);
        assert.match(ran.err[0] ?? '', /[가-힣]/, what);
        assert.deepEqual(held(), before, what);
      }
    });
  }

  it('prints the lines of a removal that failed half-way to the error output, and exits with 1', async () => {
    const { home } = machine(CONFIGS.both);
    const lines = [
      '설정 파일을 쓰지 못했습니다 (EACCES).',
      '이전 설정은 config.json.bak에 있고, config.json은 없습니다.',
    ];

    const ran = await init(['--remove'], home, { removal: () => ({ outcome: 'failed', lines }) });

    assert.deepEqual([ran.code, ran.out, ran.err], [EXIT.failed, [], lines]);
  });

  it('says that it cannot take a chat service away through a wiring that names nothing for it, and exits with 1', async () => {
    const { home, config } = machine(CONFIGS.both);

    const ran = await init(['--remove'], home, { removal: null });

    assert.deepEqual([ran.code, ran.out, ran.err], [EXIT.failed, [], [LINES.cannotRemove]]);
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.both);
  });

  it('the wiring of the program names the removal of init.ts itself, and loads it when it is called', async () => {
    const wiring = processWiring();
    assert.equal(typeof wiring.initRemoval, 'function');
    assert.equal((await wiring.initRemoval?.())?.removeChatService, removeChatService);
  });
});

// ----------------------------------------------------------------------------- the program

describe('init on a machine of both, run as a program', { timeout: 120_000 }, () => {
  /** Run `node src/cli.ts` with these arguments and nothing of this process's environment. No input ever comes. */
  function program(
    args: readonly string[],
    home: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolveRun) => {
      const child = execFile(
        process.execPath,
        [CLI, ...args],
        {
          env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: join(home, 'tmp') },
          cwd: home,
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

  it('init --discord --remove: takes Discord away, says what was done on the standard output and exits with 0; a second run is refused on the error output with 1', async () => {
    const { home, configDir, config } = machine(CONFIGS.both);
    place(join(configDir, 'discord.env'), 'DISCORD_BOT_TOKEN=a.token.of-a-test\n');

    const first = await program(['init', '--discord', '--remove'], home);

    assert.deepEqual([first.code, first.stderr], [0, '']);
    assert.deepEqual(first.stdout.split('\n'), [
      'Discord에 아직 보내지 못한 메시지는 데몬이 다음에 시작할 때 어디에도 보내지 않고 버립니다.',
      'Discord의 작업 스레드 기록은 90일 동안 남고, 같은 채널로 Discord를 다시 추가하면 그 스레드에서 이어갈 수 있습니다.',
      'config.json에서 Discord 항목을 뺐습니다.',
      '이전 설정은 config.json.bak으로 남겼습니다.',
      'discord.env는 그대로 두었습니다. 더 쓰지 않는다면 rm ~/.config/slack-agent-bridge/discord.env 명령으로 지우세요.',
      '다음 단계: doctor 명령으로 이 머신을 점검하세요.',
      '그다음: service start 명령으로 서비스를 시작하세요.',
      '',
    ]);
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.slack);
    assert.deepEqual(readdirSync(configDir).sort(), ['config.json', 'config.json.bak', 'discord.env']);

    assert.deepEqual(await program(['init', '--discord', '--remove'], home), {
      code: 1,
      stdout: '',
      stderr: '이 머신에는 Discord가 설정되어 있지 않습니다.\n',
    });
    assert.deepEqual(await program(['init', '--remove'], home), {
      code: 1,
      stdout: '',
      stderr: '이 머신의 채팅 서비스는 Slack 하나뿐이어서 뺄 수 없습니다.\n',
    });
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.slack);
  });

  it('init and init --discord: say that the machine is set up, name the two commands of their chat service, change nothing and exit with 0', async () => {
    const { home, configDir } = machine(CONFIGS.both);

    assert.deepEqual(await program(['init'], home), {
      code: 0,
      stdout:
        '이 머신은 이미 설정되어 있습니다.\nSlack과 Discord를 함께 쓰는 머신입니다. Slack 설정만 다시 하려면 init --force를, Slack을 빼려면 init --remove를 실행하세요.\n',
      stderr: '',
    });
    assert.deepEqual(await program(['init', '--discord'], home), {
      code: 0,
      stdout:
        '이 머신은 이미 설정되어 있습니다.\nSlack과 Discord를 함께 쓰는 머신입니다. Discord 설정만 다시 하려면 init --discord --force를, Discord를 빼려면 init --discord --remove를 실행하세요.\n',
      stderr: '',
    });
    assert.deepEqual(readdirSync(configDir), ['config.json']);
  });

  /** Makes this test process the daemon of a home that runs: the lock names it and the boot of this machine. */
  async function daemonRuns(home: string): Promise<void> {
    const { stateDir } = bridgePaths(home);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const bootId = (await createProcessPort().bootId()) ?? null;
    const lock = `${JSON.stringify({ pid: process.pid, bootId, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    writeFileSync(join(stateDir, LOCK_FILE), lock, { mode: 0o600 });
  }

  it('init --remove while a daemon of the account runs: says so with its process id, names service stop, and removes nothing', async () => {
    const { home, config } = machine(CONFIGS.both);
    await daemonRuns(home);

    assert.deepEqual(await program(['init', '--remove'], home), {
      code: 1,
      stdout: '',
      stderr: [LINES.beside('init --remove', process.pid), LINES.stopFirst, ''].join('\n'),
    });
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.both);
  });

  it('init --discord on a machine of Slack while a daemon of the account runs: says so with its process id, names service stop, and asks nothing', async () => {
    const { home, configDir, config } = machine(CONFIGS.slack);
    await daemonRuns(home);

    assert.deepEqual(await program(['init', '--discord'], home), {
      code: 1,
      stdout: '',
      stderr: [LINES.beside('init --discord', process.pid), LINES.stopFirst, ''].join('\n'),
    });
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.slack);
    assert.deepEqual(readdirSync(configDir), ['config.json']);
  });

  it('every form on a configuration of both that cannot be read, one that is JSON and one that lost a comma, while a daemon of the account runs: says the one line of such a file on the error output, exits with 1, tells nobody to stop the daemon and changes nothing', async () => {
    const withoutAComma = CONFIGS.both.replace('},\n  "discord"', '}\n  "discord"');
    for (const text of [CONFIGS.brokenBoth, withoutAComma]) {
      const { home, configDir, config } = machine(text);
      place(join(configDir, 'discord.env'), 'DISCORD_BOT_TOKEN=a.token.of-a-test\n');
      await daemonRuns(home);

      for (const args of [['--force'], ['--discord', '--force'], [], ['--discord', '--remove']]) {
        assert.deepEqual(
          await program(['init', ...args], home),
          { code: 1, stdout: '', stderr: `${LINES.bothUnreadable}\n` },
          args.join(' '),
        );
      }
      assert.equal(readFileSync(config, 'utf8'), text);
      assert.deepEqual(readdirSync(configDir).sort(), ['config.json', 'discord.env']);
    }
  });

  it('init --discord on a machine of Slack that no daemon runs on: says that it adds Discord and asks for the bot token first, and with no input ends with nothing written and exit code 1', async () => {
    const { home, configDir, config } = machine(CONFIGS.slack);

    const ran = await program(['init', '--discord'], home);

    assert.equal(ran.code, 1);
    assert.equal(ran.stderr, '');
    assert.equal(
      ran.stdout,
      `${LINES.addingDiscord}\n봇 토큰 (Developer Portal의 Bot 페이지에서 받은 것, 입력은 화면에 보이지 않습니다): \n입력이 끝나 설정을 중단합니다.\n설정 파일은 쓰지 않았습니다.\n`,
    );
    assert.equal(readFileSync(config, 'utf8'), CONFIGS.slack);
    assert.deepEqual(readdirSync(configDir), ['config.json']);
  });
});
