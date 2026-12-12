/**
 * The command line and the table of `init` (the header of `src/init.ts`): what `init` looks at
 * before a run, in which order, and for which runs. First comes what `config.json` alone
 * decides: a run that changes nothing looks neither for a daemon nor at the release nor for the
 * app manifest, and tells nobody to stop a daemon. A file that cannot be read and `--force` on
 * a machine of the other chat service are refused by the command line itself, on the error
 * output, in the lines `init.ts` has for them, with nothing loaded. A run that goes on to a
 * conversation or to a removal looks for a running daemon before the terminal is touched, also
 * on a machine without a `config.json`, and the refusal beside a daemon names what stops that
 * daemon: `service stop` where the service runs it, and the place it was started where it was
 * started by hand. And the usage says what `--force` does on each machine. The conversations
 * and the removal themselves are held by `test/unit/init-table.test.ts`; a run that adds, and
 * the release it looks at, by `test/unit/cli-both.test.ts`.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createProcessPort } from '../../src/adapters/processes.ts';
import type { LaunchdService, ServiceStatus } from '../../src/adapters/service-launchd.ts';
import { LaunchdError } from '../../src/adapters/service-launchd.ts';
import type { SystemdService } from '../../src/adapters/service-systemd.ts';
import { SystemdError } from '../../src/adapters/service-systemd.ts';
import { type CliIo, createCommands, main, processWiring, usage, type Wiring } from '../../src/cli.ts';
import type { ChatServiceName } from '../../src/config.ts';
import { bridgePaths, CHAT_SERVICES, configFound } from '../../src/config.ts';
import { EXIT, LOCK_FILE } from '../../src/daemon.ts';
import type { DiscordInitDeps, InitDeps, RemoveResult } from '../../src/init.ts';
import { removeChatService, runDiscordInit, runInit } from '../../src/init.ts';
import { writeRelease } from '../../src/release.ts';

const REPO = join(import.meta.dirname, '..', '..');
const CLI = join(REPO, 'src', 'cli.ts');

/** Whether this account opens every file and enters every directory, as the superuser does. */
const OPENS_EVERYTHING = process.getuid?.() === 0;

const SLACK = { teamId: 'T0000000009', ownerUserId: 'U0000000009' };
const DISCORD = {
  guildId: '100000000000000931',
  channelId: '100000000000000932',
  ownerUserId: '100000000000000933',
  applicationId: '100000000000000934',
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

const OF_SLACK = configOf({ slack: SLACK });
const OF_DISCORD = configOf({ discord: DISCORD });
const OF_BOTH = configOf({ slack: SLACK, discord: DISCORD });
const OF: Readonly<Record<ChatServiceName, string>> = { slack: OF_SLACK, discord: OF_DISCORD };
const OTHER: Readonly<Record<ChatServiceName, ChatServiceName>> = { slack: 'discord', discord: 'slack' };
const NAMED: Readonly<Record<ChatServiceName, string>> = { slack: 'Slack', discord: 'Discord' };

/** The command of a chat service's conversation, as a line names it, and the arguments that name the chat service. */
const COMMAND: Readonly<Record<ChatServiceName, string>> = { slack: 'init', discord: 'init --discord' };
const ARGS: Readonly<Record<ChatServiceName, readonly string[]>> = { slack: [], discord: ['--discord'] };

/** A command with the particle it takes as what a sentence names. */
const eul = (command: string): string => `${command}${command.endsWith('init') ? '을' : '를'}`;

const LINES = {
  configured: '이 머신은 이미 설정되어 있습니다.',
  useForce: (service: ChatServiceName): string => `다시 설정하려면 ${COMMAND[service]} --force를 실행하세요.`,
  bothForms: (service: ChatServiceName): string =>
    `Slack과 Discord를 함께 쓰는 머신입니다. ${NAMED[service]} 설정만 다시 하려면 ${COMMAND[service]} --force를, ${service === 'slack' ? 'Slack을' : 'Discord를'} 빼려면 ${COMMAND[service]} --remove를 실행하세요.`,
  unreadable:
    'config.json을 설정으로 읽을 수 없어 아무것도 바꾸지 않았습니다. doctor 명령으로 원인을 확인해 고친 뒤 다시 실행해 주세요.',
  cannotOpen: (code: string): string =>
    `config.json 파일을 열 수 없어 아무것도 바꾸지 않았습니다 (${code}). 파일의 소유자와 권한을 고친 뒤 다시 실행해 주세요.`,
  fromTheBeginning: (commands: string): string =>
    `설정을 버리고 처음부터 다시 하려면, 데몬을 멈추고 config.json을 config.json.broken으로 옮긴 뒤 ${eul(commands)} 실행해 주세요.`,
  noAccess: (code: string): string =>
    `설정 디렉터리(~/.config/slack-agent-bridge)에 접근할 수 없습니다 (${code}).`,
  nothingWritten: '설정 파일은 쓰지 않았습니다.',
  otherStays: {
    slack: [
      '이 머신은 Discord로 설정되어 있어 아무것도 바꾸지 않았습니다. Slack을 더하려면 --force 없이 init을 실행해 주세요.',
      'Discord 대신 Slack을 쓰려면 Slack을 더한 뒤 init --discord --remove로 Discord를 빼 주세요.',
    ],
    discord: [
      '이 머신은 Slack으로 설정되어 있어 아무것도 바꾸지 않았습니다. Discord를 더하려면 --force 없이 init --discord를 실행해 주세요.',
      'Slack 대신 Discord를 쓰려면 Discord를 더한 뒤 init --remove로 Slack을 빼 주세요.',
    ],
  },
  notSetUp: '이 머신은 아직 설정되어 있지 않아 뺄 채팅 서비스가 없습니다.',
  notConfigured: (service: ChatServiceName): string =>
    `이 머신에는 ${service === 'slack' ? 'Slack이' : 'Discord가'} 설정되어 있지 않습니다.`,
  onlyService: (service: ChatServiceName): string =>
    `이 머신의 채팅 서비스는 ${NAMED[service]} 하나뿐이어서 뺄 수 없습니다.`,

  /** Beside a daemon the service runs. */
  beside: (named: string, pid: number): string =>
    `데몬이 실행 중이어서 ${eul(named)} 시작하지 않았습니다 (pid ${pid}).`,
  stopService: 'service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.',
  /** Beside a bridge that was started by hand: the words the service commands have for one. */
  besideByHand: (named: string, pid: number): string =>
    `직접 실행한 브리지(pid ${pid})가 실행 중이어서 ${eul(named)} 시작하지 않았습니다.`,
  stopWhereItRuns: 'node src/cli.ts run을 실행한 곳에서 그 브리지를 멈춘 뒤 다시 실행해 주세요.',
  untold: (named: string, error: string): string =>
    `데몬이 실행 중인지 확인하지 못해 ${eul(named)} 시작하지 않았습니다 (${error}).`,
  readsOne: (version: string, named: string): string =>
    `지금 릴리스(${version})는 Slack과 Discord 항목이 함께 있는 config.json을 읽지 못해 ${eul(named)} 시작하지 않았습니다.`,
  deployFirst: 'deploy로 이 버전을 먼저 배포한 뒤 다시 실행해 주세요.',
  noManifest: 'manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.',
} as const;

const scratches: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of scratches.splice(0)) {
    // A test may have closed the configuration directory or the file in it: both are opened again.
    const { configDir } = bridgePaths(dir);
    for (const [path, mode] of [
      [configDir, 0o700],
      [join(configDir, 'config.json'), 0o600],
    ] as const) {
      try {
        if (!lstatSync(path).isSymbolicLink()) chmodSync(path, mode);
      } catch {
        // Nothing stands there.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-cli-table-')));
  scratches.push(dir);
  return dir;
}

/** Puts a file in its place with its mode, whatever the mask of the process is. */
function place(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

type Machine = { home: string; configDir: string; config: string };

/** A home directory with that configuration, and the directory of its project. */
function machine(config: string | null): Machine {
  const home = scratch();
  const { configDir } = bridgePaths(home);
  mkdirSync(join(home, 'notes'));
  mkdirSync(join(home, 'tmp'));
  if (config !== null) place(join(configDir, 'config.json'), config, 0o644);
  return { home, configDir, config: join(configDir, 'config.json') };
}

/** Everything below a home, with its mode and what it holds; what is closed to the account is named as closed. */
function snapshot(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      found[`${dir.slice(home.length)}/`] = 'closed';
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      const key = path.slice(home.length);
      if (stat.isSymbolicLink()) found[key] = `link to ${readlinkSync(path)}`;
      else if (stat.isDirectory()) {
        found[key] = `directory ${mode}`;
        walk(path);
      } else if (stat.isFile()) {
        let held = 'closed';
        try {
          held = readFileSync(path, 'utf8');
        } catch {
          // A file the account cannot open: its mode says so.
        }
        found[key] = `file ${mode} ${held}`;
      } else found[key] = `no regular file ${mode}`;
    }
  };
  walk(home);
  return found;
}

/** A commit id of one repeated digit. */
const SHA = 'c'.repeat(40);

/** Makes `current` of a home lead to a release that reads the configuration of one chat service alone. */
function oldRelease(home: string): void {
  const { installDir } = bridgePaths(home);
  const dir = join(installDir, 'releases', SHA);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.0.0' }));
  writeRelease(dir, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
  symlinkSync(`releases/${SHA}`, join(installDir, 'current'));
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
  /** What the command asked the service manager, in order. */
  service: string[];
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
  platform?: NodeJS.Platform;
  /** What is found of a daemon of the account; a run that looks without being told fails its test. */
  daemon?: () => Promise<number | undefined>;
  /** How the service of the account stands, or what its manager fails with; a run that asks without being told fails its test. */
  service?: ServiceStatus | Error;
  /**
   * `real`: the conversations of `init.ts` themselves, on streams of the test whose input has
   * ended. Otherwise stand-ins that record what they were handed and end as configured.
   */
  conversations?: 'real';
  /** What takes a chat service away: the real one unless the test names another; null for a wiring that names none. */
  removal?: null | ((home: string, service: ChatServiceName) => RemoveResult);
};

type Ran = { code: number; out: string[]; err: string[]; said: string; seen: Seen };

/**
 * Run `init` through the command line in this process, on a wiring that records what the
 * command looked at, asked for and loaded.
 */
async function init(args: readonly string[], home: string, run: Run = {}): Promise<Ran> {
  const seen: Seen = {
    asked: [],
    service: [],
    loaded: [],
    terminals: 0,
    slack: [],
    discord: [],
    removed: [],
  };
  const input = new PassThrough();
  input.end();
  const output = new PassThrough();
  let said = '';
  output.setEncoding('utf8').on('data', (chunk: string) => {
    said += chunk;
  });
  const real = processWiring();
  const refuse = (name: string) => async (): Promise<never> =>
    assert.fail(`the ${name} module is not to be loaded for init`);
  const asks = (method: string) => async (): Promise<never> => {
    seen.service.push(method);
    return assert.fail(`the service manager is asked how the service stands and nothing else: ${method}`);
  };
  const service: LaunchdService & Pick<SystemdService, 'lingering' | 'enableLinger'> = {
    install: asks('install'),
    uninstall: asks('uninstall'),
    restart: asks('restart'),
    stop: asks('stop'),
    start: asks('start'),
    lingering: asks('lingering'),
    enableLinger: asks('enableLinger'),
    async status() {
      seen.service.push('status');
      if (run.service === undefined) return assert.fail('the service manager is not to be asked here');
      if (run.service instanceof Error) throw run.service;
      return run.service;
    },
  };
  const wiring: Wiring = {
    ...real,
    launchd: () => service,
    systemd: () => service,
    daemon(of) {
      seen.asked.push(of);
      if (run.daemon === undefined) return assert.fail('no daemon is to be looked for here');
      return run.daemon();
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
        removeChatService(of, chat) {
          seen.removed.push([of, chat]);
          return (run.removal ?? removeChatService)(of, chat);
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
          askBotToken: async () => assert.fail('Slack is not asked here'),
          askAppToken: async () => assert.fail('Slack is not asked here'),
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
    platform: run.platform ?? 'darwin',
  };
  const code = await main(io, createCommands(wiring));
  return { code, out, err, said, seen };
}

/** The process a daemon of these tests runs as, and a service that runs it. */
const PID = 4242;
const RUNS_IT: ServiceStatus = { loaded: true, running: true, pid: PID };

/**
 * Everything a form of `init` looks at before a run, each set so that it would refuse the run
 * in words of its own: a release that reads one chat service alone, a daemon that runs, and a
 * program without the app manifest. A run that changes nothing is refused by none of them.
 */
function everythingInTheWay(home: string): Run {
  oldRelease(home);
  return { root: programWithoutManifest(), daemon: async () => PID, service: RUNS_IT, conversations: 'real' };
}

/** The forms of `init` for one chat service: plain, with `--force`, with `--remove`. */
type Form = 'plain' | 'force' | 'remove';
const FORMS: readonly Form[] = ['plain', 'force', 'remove'];
const argsOf = (service: ChatServiceName, form: Form): string[] => [
  ...ARGS[service],
  ...(form === 'plain' ? [] : [`--${form}`]),
];
const namedAs = (service: ChatServiceName, form: Form): string =>
  ['init', ...argsOf(service, form)].join(' ');

/**
 * What a conversation of `init.ts` says on a home where it changes nothing and ends as failed,
 * with nothing to ask anybody with: its lines, as it says them itself.
 */
async function saidByInit(service: ChatServiceName, home: string, force: boolean): Promise<string[]> {
  const lines: string[] = [];
  const never = (): never => assert.fail('a run that changes nothing asks nothing');
  const common = {
    home,
    prompter: { say: (line: string) => void lines.push(line), ask: never },
    hostname: 'Other.local',
    force,
    pairingCode: never,
    after: never,
  };
  const result =
    service === 'slack'
      ? await runInit({
          ...common,
          manifest: {},
          slack: { askBotToken: never, askAppToken: never },
          pair: never,
        })
      : await runDiscordInit({
          ...common,
          discord: { askBot: never, askApplication: never, askGuilds: never },
          pair: never,
          prove: never,
        });
  assert.deepEqual(result, { outcome: 'failed' });
  return lines;
}

// ----------------------------------------------------------------------------- a file that cannot be read

/**
 * What can stand where `config.json` goes and cannot be read as a configuration, whichever
 * sections it names. `says` is the first line of a run about it.
 */
type Unreadable = { what: string; put(m: Machine): void; says: string; closed?: true };

const text = (content: string) => (m: Machine) => place(m.config, content, 0o644);

const UNREADABLE: readonly Unreadable[] = [
  {
    what: 'a configuration of Slack with a key the bridge does not know',
    put: text(configOf({ slack: SLACK, colour: 'blue' })),
    says: LINES.unreadable,
  },
  {
    what: 'a configuration of Discord whose channel is no id',
    put: text(configOf({ discord: { ...DISCORD, channelId: 'general' } })),
    says: LINES.unreadable,
  },
  {
    what: 'a configuration of both with a section that names nothing',
    put: text(configOf({ slack: {}, discord: DISCORD })),
    says: LINES.unreadable,
  },
  {
    what: 'a configuration that names neither chat service',
    put: text(configOf({})),
    says: LINES.unreadable,
  },
  {
    what: 'a configuration of Slack that lost a comma',
    put: text(OF_SLACK.replace('},\n  "defaults"', '}\n  "defaults"')),
    says: LINES.unreadable,
  },
  { what: 'half a configuration of both', put: text(OF_BOTH.slice(0, -20)), says: LINES.unreadable },
  { what: 'a file that holds nothing', put: text(''), says: LINES.unreadable },
  {
    what: 'a directory',
    put: (m) => mkdirSync(m.config, { recursive: true }),
    says: LINES.unreadable,
  },
  {
    what: 'a named pipe',
    put: (m) => {
      mkdirSync(m.configDir, { recursive: true, mode: 0o700 });
      execFileSync('mkfifo', [m.config], { env: { PATH: '/usr/bin:/bin' } });
    },
    says: LINES.unreadable,
  },
  {
    what: 'a link that leads nowhere',
    put: (m) => {
      mkdirSync(m.configDir, { recursive: true, mode: 0o700 });
      symlinkSync(join(m.configDir, 'nowhere.json'), m.config);
    },
    says: LINES.unreadable,
  },
  {
    what: 'a configuration of Slack the account cannot open',
    put: (m) => {
      place(m.config, OF_SLACK, 0o644);
      chmodSync(m.config, 0o000);
    },
    says: LINES.cannotOpen('EACCES'),
    closed: true,
  },
];

describe('init on a machine whose config.json is there and cannot be read: the command line refuses every form before it looks at anything else', {
  timeout: 60_000,
}, () => {
  for (const service of CHAT_SERVICES) {
    for (const form of FORMS) {
      const named = namedAs(service, form);
      // A conversation names its own command for a machine that is set up from the beginning; a removal names both.
      const second = LINES.fromTheBeginning(
        form === 'remove' ? 'init 또는 init --discord' : COMMAND[service],
      );

      it(`${named}: says the two lines of such a file on the error output and exits with 1, and has not asked whether a daemon runs, looked at the release or for the manifest, loaded anything or touched the terminal`, async (t) => {
        for (const row of UNREADABLE) {
          if (row.closed === true && OPENS_EVERYTHING) {
            t.diagnostic(`not checked as the superuser: ${row.what}`);
            continue;
          }
          const m = machine(null);
          row.put(m);
          const run = everythingInTheWay(m.home);
          const before = snapshot(m.home);

          const ran = await init(argsOf(service, form), m.home, { ...run, removal: null });

          assert.equal(ran.code, EXIT.failed, row.what);
          assert.deepEqual(ran.err, [row.says, second], row.what);
          assert.deepEqual([ran.out, ran.said], [[], ''], row.what);
          assert.deepEqual(
            [ran.seen.asked, ran.seen.service],
            [[], []],
            `${row.what}: nobody is told to stop a daemon for a run that changes nothing`,
          );
          assert.deepEqual(ran.seen.loaded, [], row.what);
          assert.equal(ran.seen.terminals, 0, row.what);
          assert.deepEqual(snapshot(m.home), before, row.what);
        }
      });
    }
  }

  it('takes the options of a form in whichever order they stand', async () => {
    const m = machine(configOf({ slack: SLACK, colour: 'blue' }));
    for (const args of [
      ['--force', '--discord'],
      ['--discord', '--force'],
      ['--remove', '--discord'],
    ]) {
      const ran = await init(args, m.home);
      const second = LINES.fromTheBeginning(
        args.includes('--remove') ? 'init 또는 init --discord' : 'init --discord',
      );
      assert.deepEqual([ran.code, ran.err], [EXIT.failed, [LINES.unreadable, second]], args.join(' '));
    }
  });

  it('says of such a file what the conversations and the removal of init.ts say of it, line for line: the two hold one text', async (t) => {
    for (const row of UNREADABLE) {
      if (row.closed === true && OPENS_EVERYTHING) {
        t.diagnostic(`not checked as the superuser: ${row.what}`);
        continue;
      }
      for (const service of CHAT_SERVICES) {
        const m = machine(null);
        row.put(m);
        for (const force of [false, true]) {
          const ran = await init(argsOf(service, force ? 'force' : 'plain'), m.home);
          assert.deepEqual(ran.err, await saidByInit(service, m.home, force), `${row.what}: ${service}`);
        }
        const removal = await init(argsOf(service, 'remove'), m.home);
        const refused = removeChatService(m.home, service);
        assert.deepEqual(
          [removal.err, refused.outcome],
          [refused.lines, 'refused'],
          `${row.what}: the removal of ${service}`,
        );
      }
    }
  });

  it('judges the file by the one judgement of config.ts: every file of these tests is one it calls unreadable, and no other is refused so', async (t) => {
    for (const row of UNREADABLE) {
      if (row.closed === true && OPENS_EVERYTHING) {
        t.diagnostic(`not checked as the superuser: ${row.what}`);
        continue;
      }
      const m = machine(null);
      row.put(m);
      assert.equal(configFound(m.config, { home: m.home }).is, 'unreadable', row.what);
    }
    for (const config of [null, OF_SLACK, OF_DISCORD, OF_BOTH, `${String.fromCodePoint(0xfeff)}${OF_BOTH}`]) {
      const m = machine(config);
      assert.notEqual(configFound(m.config, { home: m.home }).is, 'unreadable');
      for (const service of CHAT_SERVICES) {
        for (const form of FORMS) {
          const ran = await init(argsOf(service, form), m.home, {
            daemon: async () => undefined,
            removal: () => ({ outcome: 'refused', lines: ['거절했습니다.'] }),
          });
          assert.equal(
            ran.err.some((line) => line.includes('읽을 수 없어') || line.includes('열 수 없어')),
            false,
            namedAs(service, form),
          );
        }
      }
    }
  });

  it('a configuration directory the account cannot look into: every form says so and changes nothing, and none looks for a daemon, at the release or for the manifest', {
    skip: OPENS_EVERYTHING ? 'this account enters every directory' : false,
  }, async () => {
    for (const service of CHAT_SERVICES) {
      for (const form of FORMS) {
        const m = machine(OF[service]);
        const run = everythingInTheWay(m.home);
        chmodSync(m.configDir, 0o000);
        const before = snapshot(m.home);

        const ran = await init(argsOf(service, form), m.home, run);

        const named = namedAs(service, form);
        assert.equal(ran.code, EXIT.failed, named);
        assert.deepEqual([ran.seen.asked, ran.seen.service], [[], []], named);
        // A conversation says it on the terminal and adds that no file was written; a removal on the error output.
        if (form === 'remove') {
          assert.deepEqual([ran.err, ran.out, ran.said], [[LINES.noAccess('EACCES')], [], ''], named);
        } else {
          assert.deepEqual(
            [ran.err, ran.out, ran.said],
            [[], [], `${LINES.noAccess('EACCES')}\n${LINES.nothingWritten}\n`],
            named,
          );
        }
        assert.deepEqual(snapshot(m.home), before, named);
      }
    }
  });
});

// ----------------------------------------------------------------------------- the table

/** What a form does on a machine, as the command line sees it. */
type Cell =
  /** The run goes on to a conversation or to a removal: it looks for a running daemon first. */
  | { does: 'goes on' }
  /** The run adds: it looks at the release, and then for a running daemon. */
  | { does: 'adds' }
  /** The run changes nothing: the conversation says that the machine is set up, on the terminal. */
  | { does: 'set up'; says: (service: ChatServiceName) => readonly string[] }
  /** The run is refused by the command line itself, on the error output, with nothing loaded. */
  | { does: 'refused'; says: (service: ChatServiceName) => readonly string[] }
  /** The removal refuses in one line, on the error output. */
  | { does: 'nothing to remove'; says: (service: ChatServiceName) => string };

const goesOn: Cell = { does: 'goes on' };

/** The table of `init`, row by row: the machine, and what `init`, `init --force` and `init --remove` do on it. */
const TABLE: readonly (readonly [
  what: string,
  config: (service: ChatServiceName) => string | null,
  cells: Readonly<Record<Form, Cell>>,
])[] = [
  [
    'is not there',
    () => null,
    { plain: goesOn, force: goesOn, remove: { does: 'nothing to remove', says: () => LINES.notSetUp } },
  ],
  [
    'holds this chat service alone',
    (service) => OF[service],
    {
      plain: { does: 'set up', says: (service) => [LINES.configured, LINES.useForce(service)] },
      force: goesOn,
      remove: { does: 'nothing to remove', says: LINES.onlyService },
    },
  ],
  [
    'holds the other chat service alone',
    (service) => OF[OTHER[service]],
    {
      plain: { does: 'adds' },
      force: { does: 'refused', says: (service) => LINES.otherStays[service] },
      remove: { does: 'nothing to remove', says: LINES.notConfigured },
    },
  ],
  [
    'holds both',
    () => OF_BOTH,
    {
      plain: { does: 'set up', says: (service) => [LINES.configured, LINES.bothForms(service)] },
      force: goesOn,
      remove: goesOn,
    },
  ],
];

describe('init: what config.json alone decides comes first, and only a run that goes on looks for a daemon', {
  timeout: 60_000,
}, () => {
  for (const [what, configFor, cells] of TABLE) {
    for (const service of CHAT_SERVICES) {
      for (const form of FORMS) {
        const cell = cells[form];
        const named = namedAs(service, form);

        if (cell.does === 'set up') {
          it(`${named} where config.json ${what}: says that the machine is set up and exits with 0, and looks neither for a daemon nor at the release nor for the manifest`, async () => {
            const m = machine(configFor(service));
            const before = snapshot(m.home);

            const ran = await init(argsOf(service, form), m.home, everythingInTheWay(m.home));

            assert.deepEqual([ran.code, ran.out, ran.err], [EXIT.ok, [], []]);
            assert.equal(ran.said, `${cell.says(service).join('\n')}\n`);
            assert.deepEqual([ran.seen.asked, ran.seen.service], [[], []]);
            // But for the release this test put there, nothing below the home has changed.
            const { '/.local': _local, ...after } = snapshot(m.home);
            assert.deepEqual(
              Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith('/.local/'))),
              before,
            );
          });
          continue;
        }

        if (cell.does === 'refused') {
          it(`${named} where config.json ${what}: is refused on the error output with 1, in two lines, and nothing was looked at, loaded or asked`, async () => {
            const m = machine(configFor(service));
            place(join(m.configDir, 'config.json.bak'), 'what an earlier run kept\n');
            const before = snapshot(m.home);

            const ran = await init(argsOf(service, form), m.home, everythingInTheWay(m.home));

            assert.deepEqual([ran.code, ran.out, ran.said], [EXIT.failed, [], '']);
            assert.deepEqual(ran.err, cell.says(service));
            assert.deepEqual([ran.seen.asked, ran.seen.service, ran.seen.loaded], [[], [], []]);
            assert.equal(ran.seen.terminals, 0);
            const after = snapshot(m.home);
            assert.deepEqual(
              Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith('/.local'))),
              before,
            );
          });
          continue;
        }

        if (cell.does === 'nothing to remove') {
          it(`${named} where config.json ${what}: refuses in one line on the error output with 1, and tells nobody to stop a daemon`, async () => {
            const m = machine(configFor(service));
            const before = snapshot(m.home);

            const ran = await init(argsOf(service, form), m.home, everythingInTheWay(m.home));

            assert.deepEqual([ran.code, ran.out, ran.said], [EXIT.failed, [], '']);
            assert.deepEqual(ran.err, [cell.says(service)]);
            assert.deepEqual([ran.seen.asked, ran.seen.service], [[], []]);
            assert.deepEqual(ran.seen.removed, [[m.home, service]]);
            assert.equal(ran.seen.terminals, 0);
            const after = snapshot(m.home);
            assert.deepEqual(
              Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith('/.local'))),
              before,
            );
          });
          continue;
        }

        it(`${named} where config.json ${what}: looks for a running daemon before the terminal is touched${cell.does === 'adds' ? ', after the look at the release' : ''}, and beside one says so, names service stop, loads nothing and exits with 1`, async () => {
          const m = machine(configFor(service));
          const before = snapshot(m.home);

          const beside = await init(argsOf(service, form), m.home, {
            root: programWithoutManifest(),
            daemon: async () => PID,
            service: RUNS_IT,
          });

          assert.equal(beside.code, EXIT.failed);
          assert.deepEqual(beside.err, [LINES.beside(named, PID), LINES.stopService]);
          assert.deepEqual([beside.out, beside.said], [[], '']);
          assert.deepEqual([beside.seen.asked, beside.seen.service], [[m.home], ['status']]);
          assert.deepEqual(beside.seen.loaded, [], 'nothing that could ask or connect is loaded');
          assert.equal(beside.seen.terminals, 0, 'the terminal is not touched');
          assert.deepEqual(snapshot(m.home), before);

          // Without a daemon the run goes on: it is handed to the conversation, or to the removal.
          const alone = await init(argsOf(service, form), m.home, {
            daemon: async () => undefined,
            removal: () => ({ outcome: 'removed', lines: ['뺐습니다.'] }),
          });
          assert.deepEqual([alone.code, alone.err], [EXIT.ok, []]);
          assert.deepEqual([alone.seen.asked, alone.seen.service], [[m.home], []]);
          if (form === 'remove') assert.deepEqual(alone.seen.removed, [[m.home, service]]);
          else {
            const handed = service === 'slack' ? alone.seen.slack : alone.seen.discord;
            assert.deepEqual(
              handed.map((deps) => [deps.home, deps.force]),
              [[m.home, form === 'force']],
            );
          }

          // The release is looked at for a run that adds, before the daemon, and for no other.
          oldRelease(m.home);
          const behind = await init(argsOf(service, form), m.home, {
            daemon: async () => PID,
            service: RUNS_IT,
          });
          if (cell.does === 'adds') {
            assert.deepEqual(behind.err, [LINES.readsOne('0.0.0+ccccccc', named), LINES.deployFirst]);
            assert.deepEqual([behind.seen.asked, behind.seen.service], [[], []]);
          } else {
            assert.deepEqual(behind.err, [LINES.beside(named, PID), LINES.stopService]);
          }
        });
      }
    }
  }

  it('says of --force on a machine of the other chat service what the conversation of init.ts says of it, line for line: the two hold one text', async () => {
    for (const service of CHAT_SERVICES) {
      const m = machine(OF[OTHER[service]]);
      const ran = await init(argsOf(service, 'force'), m.home);
      assert.deepEqual(ran.err, await saidByInit(service, m.home, true), service);
      assert.equal(ran.err.length, 2, service);
    }
  });

  it('where the lock does not let it tell whether a daemon runs, a run that goes on says so and where the lock lies, asks nothing and exits with 1, also on a machine without config.json', async () => {
    for (const service of CHAT_SERVICES) {
      const m = machine(null);

      const ran = await init(ARGS[service], m.home, {
        daemon: () => Promise.reject(Object.assign(new Error('a lock nobody may read'), { code: 'EACCES' })),
      });

      assert.equal(ran.code, EXIT.failed);
      assert.deepEqual(ran.err, [
        LINES.untold(COMMAND[service], 'Error, EACCES'),
        `${join(bridgePaths(m.home).stateDir, LOCK_FILE)} 경로에 있는 것을 확인해 주세요.`,
      ]);
      assert.deepEqual([ran.seen.loaded, ran.seen.terminals, ran.seen.service], [[], 0, []]);
    }
  });

  it('a conversation for Slack that goes on needs the app manifest, and looks for a daemon first; one that changes nothing does not ask for the manifest', async () => {
    const fresh = machine(null);
    const root = programWithoutManifest();

    const beside = await init([], fresh.home, { root, daemon: async () => PID, service: RUNS_IT });
    assert.deepEqual(beside.err, [LINES.beside('init', PID), LINES.stopService]);
    const alone = await init([], fresh.home, { root, daemon: async () => undefined });
    assert.deepEqual([alone.code, alone.err, alone.said], [EXIT.failed, [LINES.noManifest], '']);
    assert.deepEqual(alone.seen.asked, [fresh.home], 'the daemon was asked about first');
    assert.deepEqual([alone.seen.loaded, alone.seen.terminals], [[], 0]);

    // A machine of Slack that is set up, and one of both: the conversation says so without the manifest.
    for (const config of [OF_SLACK, OF_BOTH]) {
      const m = machine(config);
      const ran = await init([], m.home, { root, conversations: 'real' });
      assert.deepEqual([ran.code, ran.err], [EXIT.ok, []]);
      assert.match(ran.said, /^이 머신은 이미 설정되어 있습니다\.\n/);
    }
  });

  it('a home directory in which the bridge cannot name its configuration: no form looks for a daemon, and none changes anything; the conversation and the removal say themselves that they end', async () => {
    const m = machine(OF_SLACK);
    const roundabout = `${m.home}/tmp/..`;
    const ended = '예상하지 못한 오류로 설정을 중단합니다.';
    for (const service of CHAT_SERVICES) {
      for (const form of FORMS) {
        const ran = await init(argsOf(service, form), roundabout, { conversations: 'real' });
        const named = namedAs(service, form);
        assert.equal(ran.code, EXIT.failed, named);
        assert.deepEqual([ran.seen.asked, ran.seen.service], [[], []], named);
        // Nothing can be told of such a machine: the run is handed on with nothing looked at.
        if (form === 'remove') assert.deepEqual([ran.err, ran.out, ran.said], [[ended], [], ''], named);
        else assert.deepEqual([ran.err, ran.out, ran.said], [[], [], `${ended}\n`], named);
      }
    }
    assert.equal(readFileSync(m.config, 'utf8'), OF_SLACK);
  });
});

describe('the command line loads init.ts only when a conversation or a removal runs', {
  timeout: 120_000,
}, () => {
  /**
   * What a form of `init` loads of the modules under `src/`, with the wiring of the program
   * itself in a process of its own, which has loaded nothing a test of this file needed. The
   * terminal is a pair of streams of that process whose input has ended, and the platform is
   * one without a service manager: nothing of this machine is asked.
   */
  function loadedByInit(
    args: readonly string[],
    home: string,
  ): { code: number; err: string[]; loaded: string[] } {
    const script = [
      "import { registerHooks } from 'node:module';",
      "import { PassThrough } from 'node:stream';",
      'const loaded = [];',
      'registerHooks({ load(url, context, nextLoad) { loaded.push(url); return nextLoad(url, context); } });',
      `const { createCommands, main, processWiring } = await import(${JSON.stringify(pathToFileURL(CLI).href)});`,
      'const [home, root, ...argv] = process.argv.slice(1);',
      'const input = new PassThrough();',
      'input.end();',
      'const output = new PassThrough();',
      'output.resume();',
      'const wiring = { ...processWiring(), terminal: () => ({ input, output }) };',
      'const err = [];',
      'const io = {',
      '  argv,',
      "  env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: home + '/tmp' },",
      '  print: () => {},',
      '  printError: (line) => err.push(line),',
      '  isTerminal: false,',
      '  root,',
      "  platform: 'freebsd',",
      '};',
      'const code = await main(io, createCommands(wiring));',
      "const modules = [...new Set(loaded.flatMap((url) => url.split('/src/').slice(1)))].sort();",
      'process.stdout.write(JSON.stringify({ code, err, loaded: modules }));',
    ].join('\n');
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', script, home, REPO, 'init', ...args],
      { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' },
    );
    return JSON.parse(output);
  }

  /** The modules of a conversation: `init.ts`, and what it talks to a person and to a chat service with. */
  const ofAConversation = (name: string): boolean =>
    /^(?:init\.ts|adapters\/(?:terminal|slack|slack-check|discord-check|discord-pairing)\.ts)$/.test(name);

  it('a run the command line refuses itself loads nothing of a conversation: a config.json that cannot be read, and --force on a machine of the other chat service', () => {
    const broken = machine(configOf({ slack: SLACK, colour: 'blue' }));
    for (const args of [[], ['--force'], ['--discord'], ['--discord', '--force'], ['--remove']]) {
      const ran = loadedByInit(args, broken.home);
      assert.equal(ran.code, EXIT.failed, args.join(' '));
      assert.equal(ran.err[0], LINES.unreadable, args.join(' '));
      assert.deepEqual(ran.loaded.filter(ofAConversation), [], args.join(' '));
      // The judgement is that of config.ts, which the command line holds itself.
      assert.ok(ran.loaded.includes('config.ts'), ran.loaded.join(' '));
    }
    for (const service of CHAT_SERVICES) {
      const m = machine(OF[OTHER[service]]);
      const ran = loadedByInit(argsOf(service, 'force'), m.home);
      assert.deepEqual([ran.code, ran.err], [EXIT.failed, [...LINES.otherStays[service]]], service);
      assert.deepEqual(ran.loaded.filter(ofAConversation), [], service);
    }
  });

  it('a conversation that says that the machine is set up, and a removal that refuses, load init.ts: the lines are its own', () => {
    const m = machine(OF_SLACK);

    const setUp = loadedByInit([], m.home);
    assert.equal(setUp.code, EXIT.ok);
    assert.ok(setUp.loaded.includes('init.ts'), setUp.loaded.join(' '));

    const refused = loadedByInit(['--remove'], m.home);
    assert.deepEqual([refused.code, refused.err], [EXIT.failed, [LINES.onlyService('slack')]]);
    assert.ok(refused.loaded.includes('init.ts'), refused.loaded.join(' '));
  });
});

// ----------------------------------------------------------------------------- what stops that daemon

describe('init beside a running daemon: the refusal names what stops that daemon', {
  timeout: 60_000,
}, () => {
  /** How a service stands that runs the daemon of the lock, or cannot be told from one that does. */
  const ITS_OWN: readonly (readonly [string, ServiceStatus])[] = [
    ['the service runs the very daemon that holds the lock', { loaded: true, running: true, pid: PID }],
    [
      'the service is letting go of the very daemon that holds the lock',
      { loaded: true, running: false, pid: PID },
    ],
    ['the service runs a daemon and does not name its process', { loaded: true, running: true }],
  ];
  /** How a service stands that does not run the daemon of the lock: the bridge was started by hand. */
  const NOT_ITS_OWN: readonly (readonly [string, ServiceStatus])[] = [
    ['the service is not loaded', { loaded: false }],
    ['the service runs another process', { loaded: true, running: true, pid: 5151 }],
    [
      'the service is between two starts of a daemon that exits at once',
      { loaded: true, running: false, lastExitCode: 3 },
    ],
    ['the service is letting go of another process', { loaded: true, running: false, pid: 5151 }],
  ];
  /** The runs that look for a daemon, each on a machine it goes on: the form, and what `config.json` holds. */
  const RUNS: readonly (readonly [args: readonly string[], config: string | null])[] = [
    [[], null],
    [['--discord'], null],
    [['--force'], OF_SLACK],
    [['--discord'], OF_SLACK],
    [['--discord', '--force'], OF_BOTH],
    [['--remove'], OF_BOTH],
  ];
  const PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'linux'];

  for (const platform of PLATFORMS) {
    it(`on ${platform}: names service stop where the service manager runs the daemon`, async () => {
      for (const [args, config] of RUNS) {
        for (const [what, status] of ITS_OWN) {
          const m = machine(config);
          const named = ['init', ...args].join(' ');

          const ran = await init(args, m.home, { platform, daemon: async () => PID, service: status });

          assert.equal(ran.code, EXIT.failed, `${named}: ${what}`);
          assert.deepEqual(ran.err, [LINES.beside(named, PID), LINES.stopService], `${named}: ${what}`);
          assert.deepEqual(ran.seen.service, ['status'], `${named}: ${what}`);
        }
      }
    });

    it(`on ${platform}: where the bridge runs outside the service, says that a bridge started by hand is running and that it is stopped where it was started, in the words of the service commands, and never names service stop`, async () => {
      for (const [args, config] of RUNS) {
        for (const [what, status] of NOT_ITS_OWN) {
          const m = machine(config);
          const before = snapshot(m.home);
          const named = ['init', ...args].join(' ');

          const ran = await init(args, m.home, { platform, daemon: async () => PID, service: status });

          assert.equal(ran.code, EXIT.failed, `${named}: ${what}`);
          assert.deepEqual(
            ran.err,
            [LINES.besideByHand(named, PID), LINES.stopWhereItRuns],
            `${named}: ${what}`,
          );
          assert.equal(ran.err.join('\n').includes('service stop'), false, `${named}: ${what}`);
          assert.deepEqual([ran.out, ran.said, ran.seen.loaded], [[], '', []], `${named}: ${what}`);
          assert.deepEqual([ran.seen.asked, ran.seen.service], [[m.home], ['status']], `${named}: ${what}`);
          assert.deepEqual(snapshot(m.home), before, `${named}: ${what}`);
        }
      }
    });
  }

  it('the two lines beside a bridge started by hand are the ones service start has for it', async () => {
    const m = machine(null);
    const byHand = await init([], m.home, { daemon: async () => PID, service: { loaded: false } });
    assert.deepEqual(byHand.err, [
      `직접 실행한 브리지(pid ${PID})가 실행 중이어서 init을 시작하지 않았습니다.`,
      'node src/cli.ts run을 실행한 곳에서 그 브리지를 멈춘 뒤 다시 실행해 주세요.',
    ]);
  });

  it('names service stop where the service manager does not say how the service stands: whether the bridge runs outside the service cannot be told', async () => {
    const failures: readonly (readonly [NodeJS.Platform, Error])[] = [
      ['darwin', new LaunchdError('launchctl print exited with 1', 'print', 1)],
      ['linux', new SystemdError('systemctl show exited with 1', 'show', 1)],
      ['linux', new SystemdError('the user manager cannot be reached', 'show', 1, { unreachable: true })],
      ['darwin', new TypeError('nobody foresaw this')],
    ];
    for (const [platform, failure] of failures) {
      const m = machine(null);
      const ran = await init([], m.home, { platform, daemon: async () => PID, service: failure });
      assert.deepEqual(ran.err, [LINES.beside('init', PID), LINES.stopService], failure.message);
      assert.equal(ran.code, EXIT.failed);
    }
  });

  it('on a machine without a service manager the bridge can only have been started by hand: a Linux without systemd, and a platform the command line knows no service manager of', async () => {
    const m = machine(null);

    const without = await init([], m.home, {
      platform: 'linux',
      daemon: async () => PID,
      service: new SystemdError('systemctl could not be started', 'show', 127),
    });
    assert.deepEqual(without.err, [LINES.besideByHand('init', PID), LINES.stopWhereItRuns]);

    const unknown = await init(['--discord'], m.home, { platform: 'freebsd', daemon: async () => PID });
    assert.deepEqual(unknown.err, [LINES.besideByHand('init --discord', PID), LINES.stopWhereItRuns]);
    assert.deepEqual(unknown.seen.service, [], 'there is no service manager to ask');
  });

  it('asks the service manager nothing where no daemon runs', async () => {
    const m = machine(null);
    const ran = await init([], m.home, { daemon: async () => undefined });
    assert.deepEqual([ran.code, ran.seen.service], [EXIT.ok, []]);
  });
});

// ----------------------------------------------------------------------------- the usage

describe('the usage: what init and --force do on each machine', () => {
  const lines = usage().split('\n');

  it('says that init sets a machine up, adds beside the other chat service, and does neither beside a running daemon', () => {
    assert.deepEqual(
      lines.filter((line) => line.startsWith('  init [--discord] [--force] ')),
      [
        '  init [--discord] [--force]           이 머신을 설정합니다: 토큰, 소유자, 설정 파일. --discord를 주면 Slack 대신 Discord로 설정합니다. 다른 서비스로 설정된 머신에서는 그 서비스를 그대로 두고 추가합니다. 데몬이 실행 중이면 하지 않습니다.',
      ],
    );
  });

  it('says what --force does on a machine of this chat service alone and on a machine of both, and that on a machine of the other chat service alone it is refused: the command without --force adds', () => {
    assert.deepEqual(
      lines.filter((line) => line.startsWith('  init --force ')),
      [
        '  init --force           그 서비스만 쓰는 머신에서는 머신 설정을 처음부터 새로 만듭니다. Slack과 Discord를 함께 쓰는 머신에서는 그 서비스의 설정만 새로 만듭니다. 다른 서비스만 쓰는 머신에서는 아무것도 바꾸지 않습니다(--force 없이 실행하면 그 서비스를 추가합니다). config.json이 있는데 설정으로 읽을 수 없으면 어떤 옵션으로도 아무것도 바꾸지 않습니다. 데몬이 실행 중이면 하지 않습니다.',
      ],
    );
  });

  it('says that doctor --offline asks neither chat service', () => {
    assert.deepEqual(
      lines.filter((line) => line.startsWith('  doctor --offline ')),
      ['  doctor --offline       채팅 서비스(Slack, Discord)에 묻지 않습니다.'],
    );
  });
});

// ----------------------------------------------------------------------------- the program

describe('init run as a program: the looks of the command line, in a process of its own', {
  timeout: 120_000,
}, () => {
  /** Makes this test process the daemon of a home that runs: the lock names it and the boot of this machine. */
  async function daemonRuns(home: string): Promise<void> {
    const { stateDir } = bridgePaths(home);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const bootId = (await createProcessPort().bootId()) ?? null;
    const lock = `${JSON.stringify({ pid: process.pid, bootId, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    writeFileSync(join(stateDir, LOCK_FILE), lock, { mode: 0o600 });
  }

  /**
   * An entry file of the test's own: the command line run as the program, with the service
   * manager of the wiring replaced by one that answers `status` and nothing else. No real
   * service manager is asked: what it would say of the real account is nothing a test may
   * depend on.
   */
  function entryWith(status: ServiceStatus): string {
    const file = join(scratch(), 'entry.mjs');
    writeFileSync(
      file,
      [
        `import { createCommands, processWiring, runAsProgram } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
        `const status = ${JSON.stringify(status)};`,
        'const refused = async () => { throw new Error("the service manager is asked how the service stands and nothing else"); };',
        'const service = { status: async () => status, install: refused, uninstall: refused, restart: refused, stop: refused, start: refused, lingering: refused, enableLinger: refused };',
        'const wiring = { ...processWiring(), launchd: () => service, systemd: () => service };',
        'await runAsProgram({ init: createCommands(wiring).init });',
      ].join('\n'),
    );
    return file;
  }

  /** Run a program with these arguments and nothing of this process's environment. No input ever comes. */
  function program(
    file: string,
    args: readonly string[],
    home: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolveRun, reject) => {
      const child = spawn(process.execPath, [file, ...args], {
        env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: join(home, 'tmp') },
        cwd: home,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (code) => resolveRun({ code, stdout, stderr }));
    });
  }

  it('every form on a config.json of one chat service that cannot be read, while a daemon of the account runs: says the two lines on the error output, exits with 1, tells nobody to stop the daemon and changes nothing', async () => {
    const broken = configOf({ slack: SLACK, colour: 'blue' });
    const m = machine(broken);
    await daemonRuns(m.home);
    const before = snapshot(m.home);

    // The real program: for such a file it ends before it looks for a daemon, and asks no service manager.
    for (const [args, commands] of [
      [['init'], 'init'],
      [['init', '--force'], 'init'],
      [['init', '--discord'], 'init --discord'],
      [['init', '--discord', '--force'], 'init --discord'],
      [['init', '--remove'], 'init 또는 init --discord'],
      [['init', '--discord', '--remove'], 'init 또는 init --discord'],
    ] as const) {
      assert.deepEqual(
        await program(CLI, args, m.home),
        { code: 1, stdout: '', stderr: `${LINES.unreadable}\n${LINES.fromTheBeginning(commands)}\n` },
        args.join(' '),
      );
    }
    assert.deepEqual(snapshot(m.home), before);
  });

  it('init --force and init --discord --force on a machine of the other chat service alone, while a daemon of the account runs: say the two lines on the error output, exit with 1 and change nothing', async () => {
    for (const service of CHAT_SERVICES) {
      const m = machine(OF[OTHER[service]]);
      await daemonRuns(m.home);
      const before = snapshot(m.home);

      assert.deepEqual(await program(CLI, ['init', ...ARGS[service], '--force'], m.home), {
        code: 1,
        stdout: '',
        stderr: `${LINES.otherStays[service].join('\n')}\n`,
      });
      assert.deepEqual(snapshot(m.home), before);
    }
  });

  it('init and init --discord on a machine without config.json while a daemon of the account runs: say so with its process id, name what stops it, ask nothing and make nothing', async () => {
    for (const service of CHAT_SERVICES) {
      const m = machine(null);
      await daemonRuns(m.home);
      const before = snapshot(m.home);
      const args = ['init', ...ARGS[service]];

      // The service runs the daemon of the lock: service stop stops it.
      assert.deepEqual(
        await program(entryWith({ loaded: true, running: true, pid: process.pid }), args, m.home),
        {
          code: 1,
          stdout: '',
          stderr: `${LINES.beside(COMMAND[service], process.pid)}\n${LINES.stopService}\n`,
        },
        service,
      );
      // No service is loaded: the bridge was started by hand, and is stopped where it runs.
      assert.deepEqual(
        await program(entryWith({ loaded: false }), args, m.home),
        {
          code: 1,
          stdout: '',
          stderr: `${LINES.besideByHand(COMMAND[service], process.pid)}\n${LINES.stopWhereItRuns}\n`,
        },
        service,
      );
      assert.deepEqual(snapshot(m.home), before, service);
    }
  });

  it('init --discord on a machine without config.json and without a daemon: asks for the machine name first, and with no input ends with nothing written', async () => {
    const m = machine(null);

    const ran = await program(CLI, ['init', '--discord'], m.home);

    assert.equal(ran.code, 1);
    assert.equal(ran.stderr, '');
    assert.match(
      ran.stdout,
      /^이 머신의 이름: (?:\[[^\]\n]*\] )?\n입력이 끝나 설정을 중단합니다\.\n설정 파일은 쓰지 않았습니다\.\n$/,
    );
  });
});
