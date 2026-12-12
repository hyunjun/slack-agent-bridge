import assert from 'node:assert/strict';
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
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
import { hostname, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { installedVersion, pinnedClaudeCodeVersion } from '../../src/adapters/binaries.ts';
import type { BaseEnv } from '../../src/adapters/env.ts';
import { createProcessPort } from '../../src/adapters/processes.ts';
import { probeSandbox } from '../../src/adapters/sandbox-probe.ts';
import {
  createLaunchdService,
  DEFAULT_SERVICE_LABEL,
  EXIT_TIMEOUT_SEC,
  LaunchdError,
  type LaunchdService,
  launchdPlist,
  plistPath,
  type ServiceSpec,
  type ServiceStatus,
  STOP_WAIT_MS,
} from '../../src/adapters/service-launchd.ts';
import {
  createSystemdService,
  SystemdError,
  type SystemdService,
  systemdUnit,
  unitPath,
} from '../../src/adapters/service-systemd.ts';
import type { TerminalPrompter } from '../../src/adapters/terminal.ts';
import {
  baseEnvOf,
  CliError,
  type CliIo,
  type Commands,
  createCommands,
  endOnUncaught,
  LAUNCHCTL_ENV,
  liveLogger,
  type Modules,
  main,
  type ProgramResult,
  pairingCode,
  pinnedAgent,
  printedVersion,
  processExists,
  processHost,
  processWiring,
  runProgram,
  SYSTEMCTL_ENV,
  serviceNode,
  usage,
  type Wiring,
} from '../../src/cli.ts';
import { bridgePaths, type Config } from '../../src/config.ts';
import { type DaemonOptions, EXIT, LOCK_FILE, runDaemon } from '../../src/daemon.ts';
import type { DeployDeps, DeployResult } from '../../src/deploy.ts';
import type { DoctorDeps, DoctorReport } from '../../src/doctor.ts';
import type { InitDeps, InitResult, PairingOptions } from '../../src/init.ts';
import type { LiveCheckDeps } from '../../src/live-check.ts';
import type { ProjectDeps, ProjectResult } from '../../src/project.ts';
import { bridgeVersion, writeRelease } from '../../src/release.ts';

/** The root of this working copy, and the program in it. */
const REPO = join(import.meta.dirname, '..', '..');
const CLI = join(REPO, 'src', 'cli.ts');
/** Planted in every error and every variable a test makes up; nothing printed or passed on may hold it. */
const MARKER = 'marker-4c1e-never-print';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const HANGUL = /[가-힣]/;

const scratches: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A directory of the test's own, removed afterwards. */
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-cli-')));
  scratches.push(dir);
  return dir;
}

/** A directory the program could live in: a package and the app manifest. */
function programRoot(version = '1.2.3'): string {
  const root = scratch();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  mkdirSync(join(root, 'manifest'));
  writeFileSync(
    join(root, 'manifest', 'slack-app.json'),
    JSON.stringify({ oauth_config: { scopes: { bot: ['chat:write', 'im:history'] } } }),
  );
  return root;
}

/** A file with that mode at that path, whatever the umask is. */
function fileAt(path: string, mode: number): string {
  writeFileSync(path, '');
  chmodSync(path, mode);
  return path;
}

/**
 * What can lie under the name of a Node binary, and whether the binary is there then: only a
 * program is, a file this account may run. `service install`, `doctor`, `deploy`, `service
 * start` and `service restart` have to judge every one of them alike. `put` puts it at
 * `<dir>/node` and returns that path.
 */
const BINARIES: readonly (readonly [name: string, there: boolean, put: (dir: string) => string])[] = [
  ['a file the account may run', true, (dir) => fileAt(join(dir, 'node'), 0o755)],
  [
    'a link to a file the account may run',
    true,
    (dir) => {
      symlinkSync(fileAt(join(dir, 'node-26'), 0o755), join(dir, 'node'));
      return join(dir, 'node');
    },
  ],
  ['nothing', false, (dir) => join(dir, 'node')],
  ['a file the account may not run', false, (dir) => fileAt(join(dir, 'node'), 0o644)],
  [
    'a directory',
    false,
    (dir) => {
      mkdirSync(join(dir, 'node'));
      return join(dir, 'node');
    },
  ],
  [
    'a link that leads nowhere',
    false,
    (dir) => {
      symlinkSync(join(dir, 'node-26'), join(dir, 'node'));
      return join(dir, 'node');
    },
  ],
  [
    'a link to a file the account may not run',
    false,
    (dir) => {
      symlinkSync(fileAt(join(dir, 'node-26'), 0o644), join(dir, 'node'));
      return join(dir, 'node');
    },
  ],
  [
    'a link to a directory',
    false,
    (dir) => {
      mkdirSync(join(dir, 'node-26'));
      symlinkSync(join(dir, 'node-26'), join(dir, 'node'));
      return join(dir, 'node');
    },
  ],
];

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

/**
 * One command line of the program in `root`, run through `main` in a process of its own with a
 * time limit. A command that waits for a file ends with that process, and the test fails
 * instead of holding the suite for ever. The commands are given no part of the machine but the
 * look for a daemon, which finds none: one that comes as far as to ask for another part ends
 * with a line that names a `TypeError`.
 */
function mainElsewhere(
  root: string,
  argv: readonly string[],
): { code: number; out: string[]; err: string[] } {
  const script = [
    `import { createCommands, main } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
    'const [root, ...argv] = process.argv.slice(1);',
    'const out = [];',
    'const err = [];',
    'const io = {',
    '  argv,',
    "  env: { HOME: '/home/user', PATH: '/usr/bin:/bin' },",
    '  print: (line) => out.push(line),',
    '  printError: (line) => err.push(line),',
    '  isTerminal: false,',
    '  root,',
    "  platform: 'linux',",
    '};',
    'const code = await main(io, createCommands({ modules: {}, daemon: async () => undefined }));',
    'process.stdout.write(JSON.stringify({ code, out, err }));',
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, root, ...argv], {
    env: { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(output);
}

type Recorded = { io: CliIo; out: string[]; err: string[] };

function fakeIo(argv: readonly string[], fields: Partial<CliIo> = {}): Recorded {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    argv,
    env: { HOME: '/home/user', PATH: '/usr/bin:/bin' },
    print: (line) => {
      out.push(line);
    },
    printError: (line) => {
      err.push(line);
    },
    isTerminal: false,
    root: REPO,
    platform: 'darwin',
    ...fields,
  };
  return { io, out, err };
}

type Call = { name: keyof Commands; args: readonly string[]; io: CliIo };

/** Commands that only record that they were called. */
function stubCommands(code: unknown = 0): { commands: Commands; calls: Call[] } {
  const calls: Call[] = [];
  const stub =
    (name: keyof Commands) =>
    async ({ io, args }: { io: CliIo; args: readonly string[] }): Promise<number> => {
      calls.push({ name, args, io });
      return code as number;
    };
  return {
    commands: {
      run: stub('run'),
      doctor: stub('doctor'),
      init: stub('init'),
      project: stub('project'),
      service: stub('service'),
      deploy: stub('deploy'),
      version: stub('version'),
    },
    calls,
  };
}

/** A text as the lines `print` would get for it. */
const linesOf = (text: string): string[] => text.replace(/\n$/, '').split('\n');

describe('usage', { timeout: 30_000 }, () => {
  it('is Korean, ends with one line break and names every command and option of the table', () => {
    const text = usage();
    assert.equal(text.endsWith('\n'), true);
    assert.equal(text.endsWith('\n\n'), false);
    assert.match(text, HANGUL);
    for (const word of [
      'run',
      'doctor [--offline] [--live] [--fit]',
      'init [--discord] [--force]',
      'init [--discord] --remove',
      'project add <디렉터리> [별칭]',
      'project list',
      'project remove <별칭>',
      'project rename <별칭> <새 별칭>',
      'project move <별칭> <디렉터리>',
      'project default <별칭>',
      'service install [--dev]',
      'service uninstall',
      'service restart',
      'service stop',
      'service start',
      'service status',
      'deploy [--force] [--no-ci-check]',
      'version',
      'help, --help, -h',
      'doctor --offline',
      'doctor --live',
      'doctor --fit',
      'init --force',
      'service install --dev',
      'deploy --force',
      'deploy --no-ci-check',
    ]) {
      assert.equal(
        linesOf(text).filter((line) => line.startsWith(`  ${word}  `)).length,
        1,
        `the usage has one line for ${word}`,
      );
    }
    for (const line of linesOf(text)) assert.equal(/\p{Cc}/u.test(line), false, line);
  });

  it('says what each command and option does at the same column', () => {
    const [commands, options] = usage()
      .split('\n\n')
      .slice(1, 3)
      .map((block) => linesOf(block).slice(1));
    assert.ok(commands !== undefined && options !== undefined);
    assert.equal(commands.length, 19);
    assert.equal(options.length, 7);
    /** How many columns a text takes on a terminal, where a Korean syllable takes two. */
    const width = (text: string): number => text.length + (text.match(/[가-힣]/g)?.length ?? 0);
    for (const block of [commands, options]) {
      // The explanation begins after two spaces or more, at the first Korean word or `Slack`.
      const starts = block.map((line) => line.search(/ {2}(?=[가-힣A-Z])/));
      assert.equal(starts.includes(-1), false, block.join('\n'));
      const columns = block.map((line, index) => width(line.slice(0, starts[index])));
      assert.equal(new Set(columns).size, 1, block.join('\n'));
    }
    // A form of `project` names what it takes in Korean, and still stands in the column of the others.
    const project = commands.filter((line) => line.startsWith('  project '));
    assert.equal(project.length, 6);
    assert.equal(
      project.some((line) => HANGUL.test(line.slice(0, line.search(/ {2}(?=[가-힣A-Z])/)))),
      true,
    );
  });
});

describe('main', { timeout: 30_000 }, () => {
  describe('calls the command a command line names, with its own arguments', () => {
    const understood: readonly (readonly string[])[] = [
      ['run'],
      ['doctor'],
      ['doctor', '--offline'],
      ['doctor', '--live'],
      ['doctor', '--offline', '--live'],
      ['doctor', '--live', '--offline'],
      ['doctor', '--fit'],
      ['doctor', '--fit', '--offline'],
      ['doctor', '--live', '--fit', '--offline'],
      ['init'],
      ['init', '--force'],
      ['project', 'add', 'work/site'],
      ['project', 'add', '/srv/work/site', 'site'],
      ['project', 'add', '~/work/My Site', 'Not An Alias'],
      ['project', 'add', '.'],
      ['project', 'add', './-site'],
      ['project', 'list'],
      ['project', 'remove', 'site'],
      ['project', 'remove', 'Not An Alias'],
      ['project', 'rename', 'site', 'web'],
      ['project', 'rename', 'Not An Alias', 'Nor This'],
      ['project', 'rename', 'site', 'site'],
      ['project', 'move', 'site', 'work/site'],
      ['project', 'move', 'Not An Alias', '~/work/My Site'],
      ['project', 'move', 'site', '.'],
      ['project', 'move', 'site', './-site'],
      ['project', 'default', 'site'],
      ['project', 'default', 'Not An Alias'],
      ['service', 'install'],
      ['service', 'install', '--dev'],
      ['service', 'uninstall'],
      ['service', 'restart'],
      ['service', 'stop'],
      ['service', 'start'],
      ['service', 'status'],
      ['deploy'],
      ['deploy', '--force'],
      ['deploy', '--no-ci-check'],
      ['deploy', '--force', '--no-ci-check'],
      ['deploy', '--no-ci-check', '--force'],
      ['version'],
    ];
    for (const line of understood) {
      it(line.join(' '), async () => {
        const { commands, calls } = stubCommands();
        const { io, out, err } = fakeIo(line);
        assert.equal(await main(io, commands), EXIT.ok);
        assert.deepEqual(
          calls.map((call) => [call.name, call.args]),
          [[line[0], line.slice(1)]],
        );
        assert.equal(calls[0]?.io, io, 'the command gets the process it was called in');
        assert.deepEqual([out, err], [[], []], 'main itself prints nothing');
      });
    }
  });

  describe('prints the usage to the standard output for a request for help', () => {
    for (const word of ['help', '--help', '-h']) {
      it(word, async () => {
        const { commands, calls } = stubCommands();
        const { io, out, err } = fakeIo([word]);
        assert.equal(await main(io, commands), EXIT.ok);
        assert.deepEqual(out, linesOf(usage()));
        assert.deepEqual(err, []);
        assert.deepEqual(calls, []);
      });
    }
  });

  describe('prints the usage to the error output, calls nothing and exits with 2 for a command line it does not understand', () => {
    const notUnderstood: readonly (readonly [string, readonly string[]])[] = [
      ['no command', []],
      ['an unknown command', ['nonsense']],
      ['a command in capitals', ['Run']],
      ['an empty word', ['']],
      ['an option where the command belongs', ['--force', 'init']],
      ['the version as an option', ['--version']],
      ['a name every object has', ['constructor']],
      ['another name every object has', ['toString']],
      ['the prototype', ['__proto__']],
      ['a name every object has, with a property of it', ['constructor', 'name']],
      ['another name every object has, with a property of it', ['valueOf', 'length']],
      ['help with an argument', ['help', 'run']],
      ['help twice', ['--help', '--help']],
      ['-h with a command', ['-h', 'doctor']],
      ['run with an argument', ['run', 'now']],
      ['run with an option', ['run', '--force']],
      ['run with help behind it', ['run', '--help']],
      ['doctor with an unknown option', ['doctor', '--online']],
      ['doctor with an option of another command', ['doctor', '--force']],
      ['doctor with an argument', ['doctor', 'slack']],
      ['doctor with an option twice', ['doctor', '--offline', '--offline']],
      ['doctor with the option of a deploy twice', ['doctor', '--fit', '--live', '--fit']],
      ['doctor with a value for an option', ['doctor', '--offline=1']],
      ['doctor with an empty argument', ['doctor', '']],
      ['doctor with two dashes', ['doctor', '--']],
      ['init with an unknown option', ['init', '--dev']],
      ['init with an option of doctor', ['init', '--fit']],
      ['init with an option twice', ['init', '--force', '--force']],
      ['init with an argument', ['init', 'again']],
      ['project without a form', ['project']],
      ['project with a word that is no form', ['project', 'show']],
      ['project with a form in capitals', ['project', 'List']],
      ['project with a name every object has', ['project', 'constructor']],
      ['project with only an option', ['project', '--help']],
      ['project add without a directory', ['project', 'add']],
      ['project add with a third argument', ['project', 'add', 'work/site', 'site', 'more']],
      ['project add with an empty directory', ['project', 'add', '']],
      ['project add with an empty alias', ['project', 'add', 'work/site', '']],
      ['project add with an option for a directory', ['project', 'add', '--force']],
      ['project add with an option behind the directory', ['project', 'add', 'work/site', '--force']],
      ['project add with a directory that begins like an option', ['project', 'add', '-site']],
      ['project add with two dashes', ['project', 'add', '--', 'work/site']],
      ['project list with an argument', ['project', 'list', 'site']],
      ['project list with an option', ['project', 'list', '--all']],
      ['project remove without an alias', ['project', 'remove']],
      ['project remove with two aliases', ['project', 'remove', 'site', 'other']],
      ['project remove with an empty alias', ['project', 'remove', '']],
      ['project remove with an option', ['project', 'remove', '--all']],
      ['project rename without an alias', ['project', 'rename']],
      ['project rename without a new alias', ['project', 'rename', 'site']],
      ['project rename with three aliases', ['project', 'rename', 'site', 'web', 'more']],
      ['project rename with an empty alias', ['project', 'rename', '', 'web']],
      ['project rename with an empty new alias', ['project', 'rename', 'site', '']],
      ['project rename with an option for the new alias', ['project', 'rename', 'site', '--force']],
      ['project rename with an option behind the aliases', ['project', 'rename', 'site', 'web', '--force']],
      ['project rename with a new alias that begins like an option', ['project', 'rename', 'site', '-web']],
      ['project rename in capitals', ['project', 'Rename', 'site', 'web']],
      ['project move without an alias', ['project', 'move']],
      ['project move without a directory', ['project', 'move', 'site']],
      ['project move with a third argument', ['project', 'move', 'site', 'work/site', 'more']],
      ['project move with an empty alias', ['project', 'move', '', 'work/site']],
      ['project move with an empty directory', ['project', 'move', 'site', '']],
      ['project move with an option for the directory', ['project', 'move', 'site', '--force']],
      [
        'project move with an option behind the directory',
        ['project', 'move', 'site', 'work/site', '--force'],
      ],
      ['project move with a directory that begins like an option', ['project', 'move', 'site', '-site']],
      ['project move with two dashes', ['project', 'move', 'site', '--', 'work/site']],
      ['project move in capitals', ['project', 'Move', 'site', 'work/site']],
      ['project default without an alias', ['project', 'default']],
      ['project default with two aliases', ['project', 'default', 'site', 'other']],
      ['project default with an empty alias', ['project', 'default', '']],
      ['project default with an option', ['project', 'default', '--force']],
      ['project default with an alias that begins like an option', ['project', 'default', '-site']],
      ['project default in capitals', ['project', 'Default', 'site']],
      ['project with two forms', ['project', 'list', 'remove']],
      ['service without a subcommand', ['service']],
      ['service with an unknown subcommand', ['service', 'reload']],
      ['service with the option before the subcommand', ['service', '--dev', 'install']],
      ['service with only an option', ['service', '--dev']],
      ['service with an option of another subcommand', ['service', 'uninstall', '--dev']],
      ['service stop with an option', ['service', 'stop', '--dev']],
      ['service start with an argument', ['service', 'start', 'now']],
      ['service with two subcommands', ['service', 'install', 'status']],
      ['service with stop and start at once', ['service', 'stop', 'start']],
      ['service with an option twice', ['service', 'install', '--dev', '--dev']],
      ['service status with an argument', ['service', 'status', 'now']],
      ['service with a name every object has', ['service', 'constructor']],
      ['deploy with an unknown option', ['deploy', '--ci-check']],
      ['deploy with an argument', ['deploy', 'main']],
      ['deploy with an option twice', ['deploy', '--force', '--no-ci-check', '--force']],
      ['version with an option', ['version', '--verbose']],
      ['version with an argument', ['version', 'please']],
    ];
    for (const [name, line] of notUnderstood) {
      it(`${name}: ${JSON.stringify(line.join(' '))}`, async () => {
        const { commands, calls } = stubCommands();
        const { io, out, err } = fakeIo(line);
        assert.equal(await main(io, commands), EXIT.usage);
        assert.equal(EXIT.usage, 2);
        assert.deepEqual(err, linesOf(usage()));
        assert.deepEqual(out, []);
        assert.deepEqual(calls, [], 'nothing else happens');
      });
    }
  });

  it('never echoes what it did not understand', async () => {
    const { io, out, err } = fakeIo(['init', MARKER]);
    assert.equal(await main(io, stubCommands().commands), EXIT.usage);
    assert.equal([...out, ...err].join('\n').includes(MARKER), false);
  });

  describe('resolves with the exit code of the command', () => {
    const codes: readonly (readonly [unknown, number])[] = [
      [0, 0],
      [1, 1],
      [3, 3],
      [255, 255],
      [256, EXIT.failed],
      [-1, EXIT.failed],
      [1.5, EXIT.failed],
      [Number.NaN, EXIT.failed],
      [undefined, EXIT.failed],
      ['0', EXIT.failed],
    ];
    for (const [given, expected] of codes) {
      it(`${String(given)} becomes ${expected}`, async () => {
        const { io } = fakeIo(['run']);
        assert.equal(await main(io, { run: async () => given as number }), expected);
      });
    }
  });

  describe('turns what a command throws into exit code 1 and one line with the name of the error, never its message', () => {
    class LaunchError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'LaunchError';
      }
    }
    const thrown: readonly (readonly [string, unknown, string])[] = [
      ['an error', new Error(`boom ${MARKER}`), '명령을 끝내지 못했습니다 (Error).'],
      ['a type error', new TypeError(MARKER), '명령을 끝내지 못했습니다 (TypeError).'],
      ['an error with a name of its own', new LaunchError(MARKER), '명령을 끝내지 못했습니다 (LaunchError).'],
      [
        'an error of the system',
        Object.assign(new Error(`EACCES: permission denied, open '/home/user/${MARKER}'`), {
          code: 'EACCES',
        }),
        '명령을 끝내지 못했습니다 (Error, EACCES).',
      ],
      [
        'an error whose code is no plain word',
        Object.assign(new Error(MARKER), { code: `code ${MARKER}` }),
        '명령을 끝내지 못했습니다 (Error).',
      ],
      [
        'an error whose name is a sentence',
        Object.assign(new Error(MARKER), { name: `Leaked ${MARKER}` }),
        '명령을 끝내지 못했습니다 (Error).',
      ],
      ['a text', `a text ${MARKER}`, '명령을 끝내지 못했습니다 (string).'],
      ['nothing', undefined, '명령을 끝내지 못했습니다 (undefined).'],
    ];
    for (const [name, error, line] of thrown) {
      for (const how of ['throws', 'rejects with'] as const) {
        it(`a command that ${how} ${name}`, async () => {
          const { io, out, err } = fakeIo(['doctor']);
          const code = await main(io, {
            doctor:
              how === 'throws'
                ? () => {
                    throw error;
                  }
                : () => Promise.reject(error),
          });
          assert.equal(code, EXIT.failed);
          assert.deepEqual(err, [line]);
          assert.deepEqual(out, []);
          assert.match(line, HANGUL);
        });
      }
    }

    it('prints an error of the command line itself as it is', async () => {
      const { io, err } = fakeIo(['doctor']);
      const code = await main(io, {
        doctor: async () => {
          throw new CliError('HOME 환경 변수가 없거나 절대 경로가 아닙니다.');
        },
      });
      assert.equal(code, EXIT.failed);
      assert.deepEqual(err, ['HOME 환경 변수가 없거나 절대 경로가 아닙니다.']);
    });
  });

  it('never rejects, also when nothing can be printed', async () => {
    const mute = (argv: readonly string[]): CliIo => ({
      ...fakeIo(argv).io,
      print: () => {
        throw new Error(MARKER);
      },
      printError: () => {
        throw new Error(MARKER);
      },
    });
    assert.equal(await main(mute(['help']), {}), EXIT.failed);
    assert.equal(await main(mute(['nonsense']), {}), EXIT.failed);
    assert.equal(
      await main(mute(['doctor']), {
        doctor: async () => {
          throw new Error(MARKER);
        },
      }),
      EXIT.failed,
    );
    assert.equal(await main({ ...fakeIo([]).io, argv: undefined as never }, {}), EXIT.failed);
  });

  it('uses the real command where a test hands in none', async () => {
    const root = programRoot('4.5.6');
    const { io, out, err } = fakeIo(['version'], { root, env: {} });
    assert.equal(await main(io), EXIT.ok);
    assert.deepEqual(out, ['slack-agent-bridge 4.5.6+dev']);
    assert.deepEqual(err, []);
  });
});

describe('baseEnvOf', { timeout: 30_000 }, () => {
  const HOME = '/home/user';
  const PATH = '/usr/local/bin:/usr/bin:/bin';
  const plain: BaseEnv = { path: PATH, home: HOME, tmpdir: '/tmp' };

  describe('builds the base environment from HOME, PATH, TMPDIR, LANG and USER', () => {
    const cases: readonly (readonly [string, Record<string, string | undefined>, BaseEnv])[] = [
      ['HOME and PATH alone', { HOME, PATH }, plain],
      [
        'PATH entries that are empty are left out',
        { HOME, PATH: ':/usr/bin::/bin:' },
        { ...plain, path: '/usr/bin:/bin' },
      ],
      [
        'PATH entries that are not absolute are left out, the rest keeps its order',
        { HOME, PATH: '/a:b:/c:./d:../e:~/bin:/f' },
        { ...plain, path: '/a:/c:/f' },
      ],
      [
        'a PATH entry stands once, where it stood first',
        { HOME, PATH: '/a:/b:/a:/c:/b:/a' },
        { ...plain, path: '/a:/b:/c' },
      ],
      ['one usable PATH entry is enough', { HOME, PATH: 'bin:/only' }, { ...plain, path: '/only' }],
      ['TMPDIR as it is', { HOME, PATH, TMPDIR: '/var/tmp' }, { ...plain, tmpdir: '/var/tmp' }],
      [
        'TMPDIR without its trailing slash',
        { HOME, PATH, TMPDIR: '/var/folders/zz/T/' },
        { ...plain, tmpdir: '/var/folders/zz/T' },
      ],
      [
        'TMPDIR without several trailing slashes',
        { HOME, PATH, TMPDIR: '/var/tmp///' },
        { ...plain, tmpdir: '/var/tmp' },
      ],
      ['a TMPDIR that is the root stays the root', { HOME, PATH, TMPDIR: '/' }, { ...plain, tmpdir: '/' }],
      ['TMPDIR that is not set', { HOME, PATH, TMPDIR: undefined }, plain],
      ['an empty TMPDIR counts as not set', { HOME, PATH, TMPDIR: '' }, plain],
      ['a TMPDIR that is not absolute counts as not set', { HOME, PATH, TMPDIR: 'tmp/' }, plain],
      ['a TMPDIR with a control character counts as not set', { HOME, PATH, TMPDIR: '/tmp/a\nb' }, plain],
      ['LANG is passed on', { HOME, PATH, LANG: 'ko_KR.UTF-8' }, { ...plain, lang: 'ko_KR.UTF-8' }],
      ['an empty LANG is not', { HOME, PATH, LANG: '' }, plain],
      ['a LANG with a line break is not', { HOME, PATH, LANG: 'en_US.UTF-8\n' }, plain],
      ['a LANG with a NUL is not', { HOME, PATH, LANG: 'C\u0000' }, plain],
      ['a LANG with an escape sequence is not', { HOME, PATH, LANG: '\u001b[31mC' }, plain],
      ['USER is passed on', { HOME, PATH, USER: 'user' }, { ...plain, user: 'user' }],
      ['an empty USER is not', { HOME, PATH, USER: '' }, plain],
      ['a USER with a tab is not', { HOME, PATH, USER: 'us\ter' }, plain],
      ['a USER with a delete character is not', { HOME, PATH, USER: 'user\u007f' }, plain],
      [
        'all five together',
        { HOME, PATH, TMPDIR: '/var/tmp/', LANG: 'C', USER: 'user' },
        { path: PATH, home: HOME, tmpdir: '/var/tmp', lang: 'C', user: 'user' },
      ],
    ];
    for (const [name, env, expected] of cases) {
      it(name, () => {
        assert.deepEqual(baseEnvOf(env), expected);
      });
    }
  });

  describe('refuses an environment without a usable HOME or PATH, in a sentence fit to print', () => {
    const cases: readonly (readonly [string, Record<string, string | undefined>, RegExp])[] = [
      ['HOME is missing', { PATH }, /^HOME /],
      ['HOME is empty', { HOME: '', PATH }, /^HOME /],
      ['HOME is a relative path', { HOME: 'home/user', PATH }, /^HOME /],
      ['HOME is a tilde', { HOME: '~', PATH }, /^HOME /],
      ['HOME is a dot', { HOME: '.', PATH }, /^HOME /],
      ['PATH is missing', { HOME }, /^PATH /],
      ['PATH is empty', { HOME, PATH: '' }, /^PATH /],
      ['PATH holds only colons', { HOME, PATH: ':::' }, /^PATH /],
      ['PATH holds only relative entries', { HOME, PATH: 'bin:./node_modules/.bin:~/bin' }, /^PATH /],
      ['both are missing: HOME is named', {}, /^HOME /],
    ];
    for (const [name, env, words] of cases) {
      it(name, () => {
        assert.throws(
          () => baseEnvOf(env),
          (error: unknown) => {
            assert.ok(error instanceof CliError);
            assert.ok(error instanceof Error);
            assert.match(error.message, words);
            assert.match(error.message, HANGUL);
            assert.equal(/[\n\r]/.test(error.message), false);
            return true;
          },
        );
      });
    }
  });

  /** An environment full of things that must stay behind, each with the marker in it. */
  const crowded = (): Record<string, string> => {
    const env: Record<string, string> = { HOME, PATH, TMPDIR: '/var/tmp', LANG: 'C', USER: 'user' };
    for (const name of [
      'SLACK_BOT_TOKEN',
      'SLACK_APP_TOKEN',
      'DISCORD_BOT_TOKEN',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_BEARER_TOKEN_BEDROCK',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'NPM_TOKEN',
      'SSH_AUTH_SOCK',
      'NODE_OPTIONS',
      'LOGNAME',
      'SHELL',
      'LC_ALL',
      'TMP',
      'TEMP',
      'PWD',
      'path',
      'Home',
      'PATH2',
      'HOME_DIR',
      'USERNAME',
      'LANGUAGE',
    ]) {
      env[name] = `${name.toLowerCase()}-${MARKER}`;
    }
    return env;
  };

  it('never lets a variable that is not one of the five into the result', () => {
    const base = baseEnvOf(crowded());
    assert.deepEqual(base, { path: PATH, home: HOME, tmpdir: '/var/tmp', lang: 'C', user: 'user' });
    assert.equal(JSON.stringify(base).includes(MARKER), false);
  });

  it('reads the five variables and nothing else of the environment', () => {
    const read = new Set<string>();
    let listed = false;
    const watched = new Proxy(crowded(), {
      get(target, key) {
        if (typeof key === 'string') read.add(key);
        return Reflect.get(target, key);
      },
      has(target, key) {
        if (typeof key === 'string') read.add(key);
        return Reflect.has(target, key);
      },
      ownKeys(target) {
        listed = true;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === 'string') read.add(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    baseEnvOf(watched);
    assert.deepEqual([...read].sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR', 'USER']);
    assert.equal(listed, false, 'the environment is never listed');
  });
});

// ----------------------------------------------------------------------------- the real commands

/** A service manager that records what it is asked and answers as the test says. */
function stubLaunchd(
  fields: {
    status?: ServiceStatus;
    fail?: Partial<Record<'install' | 'uninstall' | 'restart' | 'status' | 'stop' | 'start', unknown>>;
    /** Runs when the service manager is asked, before it answers. */
    onCall?: (method: string) => void;
  } = {},
): { launchd: Wiring['launchd']; calls: { method: string; home: string; argument: unknown }[] } {
  const calls: { method: string; home: string; argument: unknown }[] = [];
  const answer = (method: keyof NonNullable<typeof fields.fail>, home: string, argument: unknown): void => {
    calls.push({ method, home, argument });
    fields.onCall?.(method);
    if (fields.fail !== undefined && method in fields.fail) throw fields.fail[method];
  };
  const launchd = (home: string): LaunchdService => ({
    async install(spec) {
      answer('install', home, spec);
    },
    async uninstall(label) {
      answer('uninstall', home, label);
    },
    async restart(label) {
      answer('restart', home, label);
    },
    async stop(label) {
      answer('stop', home, label);
    },
    async start(label) {
      answer('start', home, label);
    },
    async status(label) {
      answer('status', home, label);
      return fields.status ?? { loaded: false };
    },
  });
  return { launchd, calls };
}

/** What the user manager of systemd and logind can be asked through the adapter. */
type SystemdMethod =
  | 'install'
  | 'uninstall'
  | 'restart'
  | 'status'
  | 'stop'
  | 'start'
  | 'lingering'
  | 'enableLinger';

/**
 * A user manager of systemd, with its logind, that records what it is asked and answers as the
 * test says. Lingering is on unless the test says otherwise, and a logind that is asked to turn
 * it on refuses unless the test says that it grants it.
 */
function stubSystemd(
  fields: {
    status?: ServiceStatus;
    fail?: Partial<Record<SystemdMethod, unknown>>;
    /** What logind says about lingering: on, off, or nothing at all. */
    linger?: 'on' | 'off' | 'unknown';
    /** Whether logind turns lingering on when it is asked to. */
    grants?: boolean;
    /** Runs when the service manager is asked, before it answers. */
    onCall?: (method: string) => void;
  } = {},
): {
  systemd: Wiring['systemd'];
  calls: { method: string; home: string; argument: unknown }[];
  /** The runtime directory each service was asked for with. */
  runtimeDirs: (string | undefined)[];
} {
  const calls: { method: string; home: string; argument: unknown }[] = [];
  const runtimeDirs: (string | undefined)[] = [];
  let linger = fields.linger ?? 'on';
  const answer = (method: SystemdMethod, home: string, argument: unknown): void => {
    calls.push({ method, home, argument });
    fields.onCall?.(method);
    if (fields.fail !== undefined && method in fields.fail) throw fields.fail[method];
  };
  const systemd = (home: string, runtimeDir: string | undefined): SystemdService => {
    runtimeDirs.push(runtimeDir);
    return {
      async install(spec) {
        answer('install', home, spec);
      },
      async uninstall(label) {
        answer('uninstall', home, label);
      },
      async restart(label) {
        answer('restart', home, label);
      },
      async stop(label) {
        answer('stop', home, label);
      },
      async start(label) {
        answer('start', home, label);
      },
      async status(label) {
        answer('status', home, label);
        return fields.status ?? { loaded: false };
      },
      async lingering() {
        answer('lingering', home, undefined);
        return linger === 'unknown' ? undefined : linger === 'on';
      },
      async enableLinger() {
        answer('enableLinger', home, undefined);
        if (fields.grants === true) linger = 'on';
        return fields.grants === true;
      },
    };
  };
  return { systemd, calls, runtimeDirs };
}

/**
 * The home directories whose lock a command looked at in the test that runs, on a wiring that
 * was not given what is found there. A command that goes on where the lock cannot be judged
 * would pass over the failure of the wiring, so the look is noted and fails the test afterwards.
 */
const unforeseenLooks: string[] = [];
afterEach(() => {
  assert.deepEqual(unforeseenLooks.splice(0), [], 'the lock of the daemon is not to be looked at here');
});

/** What a command that looks at the lock of the daemon finds on a machine where no daemon runs. */
const noDaemon: Wiring['daemon'] = async () => undefined;

/**
 * The wiring of a test: nothing of the machine may be touched and no module loaded, except
 * what the test puts in.
 */
function testWiring(parts: Partial<Omit<Wiring, 'modules'>> & { modules?: Partial<Modules> } = {}): Wiring {
  const { modules, ...rest } = parts;
  const refuse = (name: string) => async (): Promise<never> =>
    assert.fail(`the ${name} module is not to be loaded here`);
  return {
    node: '/opt/node/bin/node',
    uid: 4321,
    launchd: () => assert.fail('the service is not to be touched here'),
    systemd: () => assert.fail('the service is not to be touched here'),
    sandbox: async () => assert.fail('the sandbox is not to be tried here'),
    agentVersion: () => assert.fail('no agent binary is to be asked here'),
    runDaemon: async () => assert.fail('the daemon is not to be run here'),
    daemon: async (home) => {
      unforeseenLooks.push(home);
      return assert.fail('the lock of the daemon is not to be looked at here');
    },
    signals: {
      on: () => assert.fail('no signal is to be held here'),
      off: () => assert.fail('no signal is to be held here'),
    },
    terminal: () => assert.fail('the terminal is not to be touched here'),
    cwd: () => assert.fail('the directory the command was started in is not to be asked here'),
    fetch: async () => assert.fail('nothing is to be asked of the network here'),
    ...rest,
    modules: {
      doctor: refuse('doctor'),
      slackCheck: refuse('slack-check'),
      liveCheck: refuse('live-check'),
      init: refuse('init'),
      terminal: refuse('terminal'),
      project: refuse('project'),
      deploy: refuse('deploy'),
      ...modules,
    },
  };
}

/** Run one real command through `main`, on the wiring of the test. */
async function runReal(
  line: readonly [keyof Commands, ...string[]],
  wiring: Wiring,
  fields: Partial<CliIo> = {},
): Promise<Recorded & { code: number }> {
  const recorded = fakeIo(line, fields);
  const [name] = line;
  const code = await main(recorded.io, { [name]: createCommands(wiring)[name] });
  return { ...recorded, code };
}

/** Where the release link has the program: the entry file of a service that a deploy can replace. */
const releaseEntry = (home: string): string => join(bridgePaths(home).installDir, 'current', 'src', 'cli.ts');

/**
 * A home directory whose service is installed to run `entry`, with the definition an install
 * writes. The Node binary it names is a program of the test's own unless the test names another.
 */
const homeWithService = (
  entryOf: (home: string) => string,
  node: string = fileAt(join(scratch(), 'node'), 0o755),
): string => {
  const home = scratch();
  const entry = entryOf(home);
  const file = plistPath(home, DEFAULT_SERVICE_LABEL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    launchdPlist({
      label: DEFAULT_SERVICE_LABEL,
      node,
      entry,
      args: ['run'],
      workingDirectory: dirname(dirname(entry)),
      home,
      path: '/usr/bin:/bin',
      outputDir: join(bridgePaths(home).stateDir, 'logs'),
    }),
  );
  return home;
};

/** Puts a current release into a home directory, as a deploy leaves it. */
const withRelease = (home: string): void => {
  const { installDir } = bridgePaths(home);
  const release = join(installDir, 'releases', SHA);
  mkdirSync(join(release, 'src'), { recursive: true });
  writeFileSync(join(release, 'src', 'cli.ts'), '');
  writeRelease(release, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
  symlinkSync(join('releases', SHA), join(installDir, 'current'));
};

/** Every entry below a directory with what it is and holds: what touching it would change. */
const everythingBelow = (root: string): Record<string, string> => {
  const seen: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (entry.isDirectory()) {
        seen[`${prefix}${name}/`] = `directory ${entry.mtimeMs}`;
        walk(path, `${prefix}${name}/`);
      } else if (entry.isSymbolicLink()) {
        seen[`${prefix}${name}`] = `link to ${readlinkSync(path)}`;
      } else {
        seen[`${prefix}${name}`] = `file ${entry.mtimeMs} ${readFileSync(path, 'utf8')}`;
      }
    }
  };
  walk(root, '');
  return seen;
};

describe('version', { timeout: 30_000 }, () => {
  it('prints one line with the version of a working copy, and of a release', async () => {
    const root = programRoot('1.2.3');
    const working = await runReal(['version'], testWiring(), { root });
    assert.deepEqual(
      [working.code, working.out, working.err],
      [EXIT.ok, ['slack-agent-bridge 1.2.3+dev'], []],
    );

    writeRelease(root, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    const release = await runReal(['version'], testWiring(), { root });
    assert.deepEqual(
      [release.code, release.out, release.err],
      [EXIT.ok, ['slack-agent-bridge 1.2.3+0123456'], []],
    );
    assert.equal(release.out[0], `slack-agent-bridge ${bridgeVersion(root)}`);
  });

  it('needs nothing of the environment', async () => {
    const result = await runReal(['version'], testWiring(), { root: programRoot(), env: {} });
    assert.equal(result.code, EXIT.ok);
  });
});

describe('service', { timeout: 30_000 }, () => {
  /** A home directory with a current release in it, as a deploy leaves it. */
  const homeWithRelease = (): string => {
    const home = scratch();
    const { installDir } = bridgePaths(home);
    const release = join(installDir, 'releases', SHA);
    mkdirSync(join(release, 'src'), { recursive: true });
    writeFileSync(join(release, 'src', 'cli.ts'), '');
    writeRelease(release, { sha: SHA, createdAt: '2026-01-01T00:00:00.000Z' });
    symlinkSync(join('releases', SHA), join(installDir, 'current'));
    return home;
  };

  /** The line that stands before a wait for the daemon to stop. */
  const WAITS = `데몬이 멈추기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;
  const RUNNING: ServiceStatus = { loaded: true, running: true, pid: 4242 };

  /** What the service manager was asked, in order. */
  const asked = (stub: ReturnType<typeof stubLaunchd>): string[] => stub.calls.map((call) => call.method);

  describe('on a platform without a service manager it knows: says so and exits with 1', () => {
    for (const platform of ['win32', 'freebsd', 'aix'] as const) {
      for (const action of [
        ['install'],
        ['install', '--dev'],
        ['uninstall'],
        ['restart'],
        ['stop'],
        ['start'],
        ['status'],
      ]) {
        it(`${platform}: service ${action.join(' ')}`, async () => {
          const result = await runReal(['service', ...action], testWiring(), { platform, env: {} });
          assert.equal(result.code, EXIT.failed);
          assert.deepEqual(result.err, ['이 플랫폼에서는 아직 서비스를 지원하지 않습니다.']);
          assert.deepEqual(result.out, []);
        });
      }
    }
  });

  it('install: asks whether the service is loaded, then installs `run` from the current release with a PATH of absolute entries, each once', async () => {
    const home = homeWithRelease();
    const { installDir, stateDir } = bridgePaths(home);
    const stub = stubLaunchd();
    const result = await runReal(
      ['service', 'install'],
      testWiring({ launchd: stub.launchd, daemon: noDaemon }),
      {
        root: programRoot(),
        env: {
          HOME: home,
          PATH: ':/opt/node/bin:relative:/usr/bin:/opt/node/bin:./x:/bin:',
          [MARKER]: MARKER,
        },
      },
    );

    assert.equal(result.code, EXIT.ok);
    const spec: ServiceSpec = {
      label: 'slack-agent-bridge',
      node: '/opt/node/bin/node',
      entry: join(installDir, 'current', 'src', 'cli.ts'),
      args: ['run'],
      workingDirectory: join(installDir, 'current'),
      home,
      path: '/opt/node/bin:/usr/bin:/bin',
      outputDir: join(stateDir, 'logs'),
    };
    assert.deepEqual(stub.calls, [
      { method: 'status', home, argument: 'slack-agent-bridge' },
      { method: 'install', home, argument: spec },
    ]);
    assert.equal(DEFAULT_SERVICE_LABEL, 'slack-agent-bridge');
    assert.deepEqual(result.out, ['서비스를 설치했습니다.', '현재 릴리스로 실행합니다.']);
    assert.deepEqual(result.err, []);
  });

  describe('install: refuses when there is no current release, and installs nothing', () => {
    const without: readonly (readonly [string, (home: string) => void])[] = [
      ['nothing was ever deployed', () => {}],
      [
        'the link leads nowhere',
        (home) => {
          mkdirSync(bridgePaths(home).installDir, { recursive: true });
          symlinkSync(join('releases', SHA), join(bridgePaths(home).installDir, 'current'));
        },
      ],
      [
        'what the link leads to is no complete release',
        (home) => {
          const { installDir } = bridgePaths(home);
          mkdirSync(join(installDir, 'releases', SHA, 'src'), { recursive: true });
          writeFileSync(join(installDir, 'releases', SHA, 'src', 'cli.ts'), '');
          symlinkSync(join('releases', SHA), join(installDir, 'current'));
        },
      ],
    ];
    for (const [name, arrange] of without) {
      it(name, async () => {
        const home = scratch();
        arrange(home);
        const stub = stubLaunchd();
        const result = await runReal(['service', 'install'], testWiring({ launchd: stub.launchd }), {
          root: programRoot(),
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(stub.calls, [], 'the service manager is not even asked');
        assert.deepEqual(result.out, []);
        assert.equal(result.err.length, 2);
        assert.match(result.err[0] ?? '', /현재 릴리스가 없/);
        assert.match(result.err[1] ?? '', /deploy.*--dev/);
      });
    }
  });

  it('install --dev: runs from the directory the program lives in, with or without a current release', async () => {
    for (const home of [scratch(), homeWithRelease()]) {
      const root = programRoot();
      const stub = stubLaunchd();
      const result = await runReal(
        ['service', 'install', '--dev'],
        testWiring({ launchd: stub.launchd, daemon: noDaemon }),
        {
          root,
          env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'ko_KR.UTF-8' },
        },
      );
      assert.equal(result.code, EXIT.ok);
      const spec: ServiceSpec = {
        label: 'slack-agent-bridge',
        node: '/opt/node/bin/node',
        entry: join(root, 'src', 'cli.ts'),
        args: ['run'],
        workingDirectory: root,
        home,
        path: '/usr/bin:/bin',
        lang: 'ko_KR.UTF-8',
        outputDir: join(bridgePaths(home).stateDir, 'logs'),
      };
      assert.deepEqual(stub.calls, [
        { method: 'status', home, argument: 'slack-agent-bridge' },
        { method: 'install', home, argument: spec },
      ]);
      assert.deepEqual(result.out, ['서비스를 설치했습니다.', '이 디렉터리의 코드로 실행합니다.']);
    }
  });

  it('install: leaves a LANG that cannot be passed on out of the definition', async () => {
    const stub = stubLaunchd();
    const home = scratch();
    await runReal(['service', 'install', '--dev'], testWiring({ launchd: stub.launchd, daemon: noDaemon }), {
      root: programRoot(),
      env: { HOME: home, PATH: '/usr/bin', LANG: 'C\n' },
    });
    const installed = stub.calls.find((call) => call.method === 'install');
    assert.ok(installed);
    assert.equal(Object.hasOwn(installed.argument as object, 'lang'), false);
  });

  it('install: names node by the path on the PATH of the definition when that leads to the binary that runs the command', async () => {
    const machine = scratch();
    // The binary itself lies in a directory of its version; the PATH holds a link to it that an upgrade keeps.
    const versioned = join(machine, 'versions', '26.1.0', 'bin');
    const linked = join(machine, 'bin');
    mkdirSync(versioned, { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(versioned, 'node'), '');
    chmodSync(join(versioned, 'node'), 0o755);
    symlinkSync(join(versioned, 'node'), join(linked, 'node'));

    const installWith = async (path: string): Promise<unknown> => {
      const stub = stubLaunchd();
      const wiring = testWiring({ launchd: stub.launchd, daemon: noDaemon, node: join(versioned, 'node') });
      const result = await runReal(['service', 'install', '--dev'], wiring, {
        root: programRoot(),
        env: { HOME: scratch(), PATH: path },
      });
      assert.equal(result.code, EXIT.ok);
      const installed = stub.calls.find((call) => call.method === 'install');
      assert.ok(installed);
      return (installed.argument as ServiceSpec).node;
    };
    assert.equal(await installWith(`${linked}:/usr/bin:/bin`), join(linked, 'node'));
    assert.equal(
      await installWith(`${join(machine, 'empty')}:/usr/bin:/bin`),
      join(versioned, 'node'),
      'without such a path it is the path of the binary itself',
    );
  });

  describe('says that it waits for the daemon to stop before it unloads a loaded service, and at no other time', () => {
    const dev = ['서비스를 설치했습니다.', '이 디렉터리의 코드로 실행합니다.'];
    const cases: readonly (readonly [readonly string[], ServiceStatus, readonly string[]])[] = [
      [['install', '--dev'], RUNNING, [WAITS, ...dev]],
      [['install', '--dev'], { loaded: true, running: false }, [WAITS, ...dev]],
      [['install', '--dev'], { loaded: false }, dev],
      [['uninstall'], RUNNING, [WAITS, '서비스를 제거했습니다.']],
      [['uninstall'], { loaded: false }, ['서비스를 제거했습니다.']],
      [['stop'], RUNNING, [WAITS, '서비스를 멈췄습니다.']],
      [['stop'], { loaded: true, running: false }, [WAITS, '서비스를 멈췄습니다.']],
      [['stop'], { loaded: false }, ['서비스가 올라와 있지 않습니다.']],
      [['start'], RUNNING, ['서비스가 이미 올라와 있습니다.']],
      [['start'], { loaded: false }, ['서비스를 시작했습니다.']],
      [['restart'], RUNNING, ['서비스를 다시 시작했습니다.']],
    ];
    for (const [action, status, lines] of cases) {
      it(`service ${action.join(' ')} when the service says ${JSON.stringify(status)}`, async () => {
        const [method] = action;
        const out: string[] = [];
        /** What had been said at the moment the service manager was asked to act. */
        let saidBefore: string[] | undefined;
        const stub = stubLaunchd({
          status,
          onCall(called) {
            if (called === method) saidBefore = [...out];
          },
        });
        const result = await runReal(
          ['service', ...action],
          testWiring({ launchd: stub.launchd, daemon: noDaemon }),
          {
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
            print: (line) => {
              out.push(line);
            },
          },
        );

        assert.equal(result.code, EXIT.ok);
        assert.deepEqual(out, lines);
        assert.deepEqual(result.err, []);
        assert.deepEqual(
          saidBefore,
          lines.includes(WAITS) ? [WAITS] : [],
          'the line stands before the wait begins, not after it',
        );
        assert.deepEqual(asked(stub), method === 'restart' ? ['restart'] : ['status', method]);
        for (const line of out) assert.match(line, HANGUL);
      });
    }

    it('names how long the service manager waits for the daemon at most, in whole seconds', () => {
      assert.equal(Number.isInteger(STOP_WAIT_MS / 1000), true);
      assert.match(WAITS, /^데몬이 멈추기를 기다립니다 \(길면 [1-9][0-9]*초쯤\)\.$/);
    });
  });

  describe('start: takes only a service that is loaded and running for one that is up, and says before it waits for one that is loaded and not running', () => {
    /** The line that stands before the wait for a service that is loaded and not running. */
    const WAITS_FOR_SERVICE = `데몬이 실행되거나 서비스가 내려가기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;
    const UP_ALREADY = '서비스가 이미 올라와 있습니다.';
    const STARTED = '서비스를 시작했습니다.';
    const NOT_STARTED = [
      '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
      'doctor로 원인을 확인해 주세요.',
    ];

    const cases: readonly (readonly [ServiceStatus, readonly string[]])[] = [
      [RUNNING, [UP_ALREADY]],
      [{ loaded: true, running: true }, [UP_ALREADY]],
      [{ loaded: false }, [STARTED]],
      [{ loaded: true, running: false }, [WAITS_FOR_SERVICE, STARTED]],
      [{ loaded: true, running: false, pid: 4242 }, [WAITS_FOR_SERVICE, STARTED]],
      [{ loaded: true, running: false, lastExitCode: 78 }, [WAITS_FOR_SERVICE, STARTED]],
    ];
    for (const [status, lines] of cases) {
      it(`when the service says ${JSON.stringify(status)}`, async () => {
        const out: string[] = [];
        /** What had been said at the moment the service manager was asked to start the service. */
        let saidBefore: string[] | undefined;
        const stub = stubLaunchd({
          status,
          onCall(called) {
            if (called === 'start') saidBefore = [...out];
          },
        });
        const result = await runReal(
          ['service', 'start'],
          testWiring({ launchd: stub.launchd, daemon: noDaemon }),
          {
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
            print: (line) => {
              out.push(line);
            },
          },
        );

        assert.equal(result.code, EXIT.ok);
        assert.deepEqual(out, lines);
        assert.deepEqual(result.err, []);
        assert.deepEqual(
          saidBefore,
          lines.slice(0, -1),
          'the line stands before the wait begins, not after it',
        );
        assert.deepEqual(asked(stub), ['status', 'start']);
        for (const line of out) assert.match(line, HANGUL);
      });
    }

    it('names how long the service manager waits for such a service at most, in whole seconds', () => {
      assert.match(
        WAITS_FOR_SERVICE,
        /^데몬이 실행되거나 서비스가 내려가기를 기다립니다 \(길면 [1-9][0-9]*초쯤\)\.$/,
      );
    });

    /** What `launchctl print` says of a service, look by look. */
    type Look = 'running' | 'between two starts' | 'on its way out' | 'gone';
    const PRINTS: Readonly<Record<Look, { code: number; stdout: string }>> = {
      running: { code: 0, stdout: 'state = running\npid = 4242\n' },
      'between two starts': { code: 0, stdout: 'state = spawn scheduled\nlast exit code = 78: EX_CONFIG\n' },
      'on its way out': { code: 0, stdout: 'state = SIGTERMed\npid = 4242\n' },
      gone: { code: 113, stdout: '' },
    };

    /**
     * The launchd adapter over a stand-in for launchctl; no real launchctl is started. `print`
     * answers with `looks` in order and with the last of them from then on; once the service
     * was loaded it runs. `loads` holds what else launchctl was asked.
     */
    const adapterOver = (looks: readonly Look[]): { launchd: Wiring['launchd']; loads: string[] } => {
      const loads: string[] = [];
      let looked = 0;
      let loaded = false;
      const launchd: Wiring['launchd'] = (home) =>
        createLaunchdService({
          run: async (_command, args) => {
            if (args[0] !== 'print') {
              loads.push(args[0] ?? '');
              loaded = args[0] === 'bootstrap';
              return { code: 0, stdout: '', stderr: '' };
            }
            const look = loaded ? 'running' : (looks[Math.min(looked, looks.length - 1)] ?? 'gone');
            looked += 1;
            return { ...PRINTS[look], stderr: '' };
          },
          uid: 501,
          home,
          sleep: async () => {},
        });
      return { launchd, loads };
    };

    /** A home directory with a definition in the place where an install writes it. */
    const homeWithDefinition = (): string => {
      const home = scratch();
      const file = plistPath(home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '<plist/>');
      return home;
    };

    const startOver = async (looks: readonly Look[], home: string) => {
      const adapter = adapterOver(looks);
      const result = await runReal(
        ['service', 'start'],
        testWiring({ launchd: adapter.launchd, daemon: noDaemon }),
        {
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        },
      );
      return { ...result, loads: adapter.loads };
    };

    it('starts a service launchd is still letting go of, as after a stop that was cut off: it waits until the service is gone, loads it and says that it started it', async () => {
      const { code, out, err, loads } = await startOver(
        ['on its way out', 'on its way out', 'on its way out', 'gone'],
        homeWithDefinition(),
      );
      assert.deepEqual([code, out, err], [EXIT.ok, [WAITS_FOR_SERVICE, STARTED], []]);
      assert.deepEqual(loads, ['bootstrap']);
    });

    it('loads nothing where launchd starts the daemon again by itself during the wait, and says that the service was started', async () => {
      const { code, out, err, loads } = await startOver(
        ['between two starts', 'between two starts', 'running'],
        homeWithDefinition(),
      );
      assert.deepEqual([code, out, err], [EXIT.ok, [WAITS_FOR_SERVICE, STARTED], []]);
      assert.deepEqual(loads, []);
    });

    for (const look of ['between two starts', 'on its way out'] as const) {
      it(`says that the service is loaded without a daemon, and names doctor, when the service stays ${look} for the whole wait`, async () => {
        const { code, out, err, loads } = await startOver([look], homeWithDefinition());
        assert.deepEqual([code, out, err], [EXIT.failed, [WAITS_FOR_SERVICE], NOT_STARTED]);
        assert.deepEqual(loads, [], 'launchd was asked to load nothing, and to unload nothing');
        for (const line of err) assert.match(line, HANGUL);
      });
    }

    it('says that the service is not installed when it is gone after the wait and there is no definition', async () => {
      const { code, out, err, loads } = await startOver(['on its way out', 'gone'], scratch());
      assert.deepEqual(
        [code, out, err],
        [
          EXIT.failed,
          [WAITS_FOR_SERVICE],
          ['서비스가 설치되어 있지 않아 시작하지 못했습니다.', '먼저 service install을 실행해 주세요.'],
        ],
      );
      assert.deepEqual(loads, []);
    });

    it('says that a service that runs is up already, and one that is gone was started, without a wait', async () => {
      const up = await startOver(['running'], homeWithDefinition());
      assert.deepEqual([up.code, up.out, up.err, up.loads], [EXIT.ok, [UP_ALREADY], [], []]);
      const gone = await startOver(['gone'], homeWithDefinition());
      assert.deepEqual([gone.code, gone.out, gone.err, gone.loads], [EXIT.ok, [STARTED], [], ['bootstrap']]);
    });
  });

  describe('needs HOME, and PATH to install: says which is unusable and exits with 1', () => {
    const cases: readonly (readonly [readonly string[], Record<string, string>, RegExp])[] = [
      [['install'], { PATH: '/usr/bin' }, /^HOME /],
      [['install', '--dev'], { HOME: 'relative', PATH: '/usr/bin' }, /^HOME /],
      [['install', '--dev'], { HOME: '/home/user' }, /^PATH /],
      [['install', '--dev'], { HOME: '/home/user', PATH: 'bin' }, /^PATH /],
      [['uninstall'], { PATH: '/usr/bin' }, /^HOME /],
      [['restart'], { HOME: '' }, /^HOME /],
      [['stop'], { PATH: '/usr/bin' }, /^HOME /],
      [['start'], { HOME: 'home/user' }, /^HOME /],
      [['status'], {}, /^HOME /],
    ];
    for (const [action, env, words] of cases) {
      it(`service ${action.join(' ')} with ${JSON.stringify(env)}`, async () => {
        const stub = stubLaunchd();
        const result = await runReal(['service', ...action], testWiring({ launchd: stub.launchd }), {
          root: programRoot(),
          env,
        });
        assert.equal(result.code, EXIT.failed);
        assert.equal(result.err.length, 1);
        assert.match(result.err[0] ?? '', words);
        assert.deepEqual(stub.calls, []);
      });
    }
  });

  it('uninstall, restart, stop, start and status need no PATH', async () => {
    const sequences: readonly (readonly [string, readonly string[]])[] = [
      ['uninstall', ['status', 'uninstall']],
      ['restart', ['restart']],
      ['stop', ['status', 'stop']],
      ['start', ['status', 'start']],
      ['status', ['status']],
    ];
    for (const [action, methods] of sequences) {
      const stub = stubLaunchd({ status: { loaded: true, running: true } });
      const result = await runReal(
        ['service', action],
        testWiring({ launchd: stub.launchd, daemon: noDaemon }),
        {
          env: { HOME: '/home/user' },
        },
      );
      assert.equal(result.code, EXIT.ok, action);
      assert.deepEqual(
        stub.calls,
        methods.map((method) => ({ method, home: '/home/user', argument: 'slack-agent-bridge' })),
      );
    }
  });

  describe('status: exits with 0 only when the service is loaded and running', () => {
    const cases: readonly (readonly [ServiceStatus, number, readonly string[]])[] = [
      [
        { loaded: true, running: true, pid: 4242, lastExitCode: 0 },
        0,
        ['서비스가 실행 중입니다 (pid 4242).'],
      ],
      [{ loaded: true, running: true }, 0, ['서비스가 실행 중입니다.']],
      [
        { loaded: true, running: false, lastExitCode: 78 },
        1,
        ['서비스가 올라와 있지만 데몬이 실행 중이 아닙니다.', '마지막 종료 코드는 78입니다.'],
      ],
      [{ loaded: true, running: false }, 1, ['서비스가 올라와 있지만 데몬이 실행 중이 아닙니다.']],
      [{ loaded: false }, 1, ['서비스가 올라와 있지 않습니다.']],
    ];
    for (const [status, code, lines] of cases) {
      it(JSON.stringify(status), async () => {
        const stub = stubLaunchd({ status });
        const result = await runReal(['service', 'status'], testWiring({ launchd: stub.launchd }));
        assert.deepEqual([result.code, result.out, result.err], [code, lines, []]);
        assert.deepEqual(stub.calls, [
          { method: 'status', home: '/home/user', argument: 'slack-agent-bridge' },
        ]);
      });
    }
  });

  describe('names what the launchd adapter itself reports as failed: the verb with its exit code, or the definition', () => {
    /** What a stand-in for launchctl answers to a verb; no real launchctl is started. */
    type Answers = Partial<
      Record<'print' | 'bootout' | 'bootstrap' | 'kickstart', { code: number; stdout?: string }>
    >;
    const LOADED = { code: 0, stdout: 'state = running\npid = 4242\n' };
    const UNKNOWN = { code: 113 };
    const adapterWith = (answers: Answers): Wiring['launchd'] => {
      return (home) =>
        createLaunchdService({
          run: async (_command, args) => {
            const answer = answers[args[0] as keyof Answers] ?? { code: 0 };
            return { code: answer.code, stdout: answer.stdout ?? '', stderr: '' };
          },
          uid: 501,
          home,
          sleep: async () => {},
        });
    };
    /** A definition in the place where an install writes it. */
    const installed = (home: string): void => {
      const file = plistPath(home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '<plist/>');
    };
    /** A file where the directory of the definitions should be: the system refuses to write one. */
    const noPlaceForIt = (home: string): void => writeFileSync(join(home, 'Library'), '');

    type Case = {
      action: readonly string[];
      answers: Answers;
      out?: readonly string[];
      err: readonly string[];
      arrange?: (home: string) => void;
      path?: string;
    };
    const cases: readonly Case[] = [
      {
        action: ['status'],
        answers: { print: { code: 1 } },
        err: ['서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 1).'],
      },
      {
        action: ['status'],
        answers: { print: { code: 127 } },
        err: ['서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 127).'],
      },
      {
        action: ['restart'],
        answers: { kickstart: UNKNOWN },
        err: [
          '서비스를 다시 시작하지 못했습니다 (launchctl kickstart 종료 코드 113).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      },
      {
        action: ['install', '--dev'],
        answers: { print: UNKNOWN, bootstrap: { code: 5 } },
        err: ['서비스를 설치하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
      },
      {
        action: ['install', '--dev'],
        answers: { print: { code: 1 } },
        err: ['서비스를 설치하지 못했습니다 (launchctl print 종료 코드 1).'],
      },
      {
        action: ['install', '--dev'],
        answers: { print: LOADED, bootout: { code: 36 } },
        out: [WAITS],
        err: ['서비스를 설치하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      },
      {
        action: ['install', '--dev'],
        answers: { print: UNKNOWN },
        err: ['서비스를 설치하지 못했습니다 (서비스 정의 파일, ENOTDIR).'],
        arrange: noPlaceForIt,
      },
      {
        action: ['install', '--dev'],
        answers: { print: UNKNOWN },
        err: ['서비스를 설치하지 못했습니다 (서비스 정의에 쓸 수 없는 값).'],
        // An entry of the PATH with a tab in it: a value no definition may hold.
        path: `/usr/bin:/opt/a${String.fromCharCode(9)}b`,
      },
      {
        action: ['uninstall'],
        answers: { print: LOADED, bootout: { code: 36 } },
        out: [WAITS],
        err: ['서비스를 제거하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      },
      {
        action: ['uninstall'],
        answers: { print: { code: 1 } },
        err: ['서비스를 제거하지 못했습니다 (launchctl print 종료 코드 1).'],
      },
      {
        action: ['stop'],
        answers: { print: LOADED, bootout: { code: 36 } },
        out: [WAITS],
        err: ['서비스를 멈추지 못했습니다 (launchctl bootout 종료 코드 36).'],
      },
      {
        action: ['stop'],
        answers: { print: { code: 1 } },
        err: ['서비스를 멈추지 못했습니다 (launchctl print 종료 코드 1).'],
      },
      {
        action: ['start'],
        answers: { print: { code: 1 } },
        err: ['서비스를 시작하지 못했습니다 (launchctl print 종료 코드 1).'],
        arrange: installed,
      },
      {
        action: ['start'],
        answers: { print: UNKNOWN, bootstrap: { code: 5 } },
        err: ['서비스를 시작하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
        arrange: installed,
      },
      {
        action: ['start'],
        answers: { print: UNKNOWN },
        err: ['서비스가 설치되어 있지 않아 시작하지 못했습니다.', '먼저 service install을 실행해 주세요.'],
      },
    ];
    for (const { action, answers, out = [], err, arrange = () => {}, path = '/usr/bin:/bin' } of cases) {
      it(`service ${action.join(' ')}: ${err[0]}`, async () => {
        const home = scratch();
        arrange(home);
        const result = await runReal(
          ['service', ...action],
          testWiring({ launchd: adapterWith(answers), daemon: noDaemon }),
          {
            root: programRoot(),
            env: { HOME: home, PATH: path },
          },
        );
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, err);
        assert.deepEqual(result.out, out);
        for (const line of [...result.err, ...result.out]) assert.match(line, HANGUL);
      });
    }
  });

  describe('reads what failed from the fields of the error of the adapter, never from its message', () => {
    /** An error of the system, as the file system throws it. */
    const refused = (code: string): Error =>
      Object.assign(new Error(`${code}: refused, open '/home/user/${MARKER}'`), { code });
    const cases: readonly (readonly [readonly string[], string, unknown, readonly string[]])[] = [
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(`a message that says something else ${MARKER}`, 'bootstrap', 5),
        ['서비스를 설치하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(`${MARKER} (launchctl kickstart exited with 9)`, 'bootout', 36),
        ['서비스를 설치하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(MARKER, 'bootstrap', -1),
        ['서비스를 설치하지 못했습니다 (launchctl bootstrap 종료 코드 -1).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(MARKER, 'print'),
        ['서비스를 설치하지 못했습니다 (launchctl print 종료 코드 ?).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(MARKER, 'plist', undefined, { cause: refused('EACCES') }),
        ['서비스를 설치하지 못했습니다 (서비스 정의 파일, EACCES).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(MARKER, 'plist', undefined, { cause: new RangeError(MARKER) }),
        ['서비스를 설치하지 못했습니다 (서비스 정의 파일, RangeError).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(`PATH must not hold control characters ${MARKER}`, 'plist'),
        ['서비스를 설치하지 못했습니다 (서비스 정의에 쓸 수 없는 값).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new LaunchdError(MARKER, MARKER as 'print', 5),
        ['서비스를 설치하지 못했습니다 (LaunchdError).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new Error('launchd did not load the service (launchctl bootstrap exited with 5)'),
        ['서비스를 설치하지 못했습니다 (Error).'],
      ],
      [
        ['install', '--dev'],
        'install',
        Object.assign(new Error(`a message ${MARKER}`), { name: 'LaunchdError', verb: 'bootstrap', code: 5 }),
        ['서비스를 설치하지 못했습니다 (LaunchdError).'],
      ],
      [['install', '--dev'], 'install', refused('EACCES'), ['서비스를 설치하지 못했습니다 (Error, EACCES).']],
      [
        ['install', '--dev'],
        'status',
        new LaunchdError(MARKER, 'print', 1),
        ['서비스를 설치하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        new LaunchdError(MARKER, 'bootout', 36),
        ['서비스를 제거하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        new LaunchdError(MARKER, 'plist', undefined, { cause: refused('EPERM') }),
        ['서비스를 제거하지 못했습니다 (서비스 정의 파일, EPERM).'],
      ],
      [
        ['uninstall'],
        'status',
        new LaunchdError(MARKER, 'print', 1),
        ['서비스를 제거하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [
        ['restart'],
        'restart',
        new LaunchdError(MARKER, 'kickstart', 113),
        [
          '서비스를 다시 시작하지 못했습니다 (launchctl kickstart 종료 코드 113).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      ],
      [
        ['stop'],
        'stop',
        new LaunchdError(MARKER, 'bootout', 36),
        ['서비스를 멈추지 못했습니다 (launchctl bootout 종료 코드 36).'],
      ],
      [
        ['stop'],
        'status',
        new LaunchdError(MARKER, 'print', 1),
        ['서비스를 멈추지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [['stop'], 'stop', new TypeError(MARKER), ['서비스를 멈추지 못했습니다 (TypeError).']],
      [
        ['start'],
        'start',
        new LaunchdError(MARKER, 'bootstrap', 5),
        ['서비스를 시작하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
      ],
      [
        ['start'],
        'start',
        new LaunchdError(`not the words of the adapter ${MARKER}`, 'plist'),
        ['서비스가 설치되어 있지 않아 시작하지 못했습니다.', '먼저 service install을 실행해 주세요.'],
      ],
      [
        ['start'],
        'start',
        new Error('the service is not installed'),
        ['서비스를 시작하지 못했습니다 (Error).'],
      ],
      [
        // What `start` alone reports: launchd answered, and the service stayed loaded without running.
        ['start'],
        'start',
        new LaunchdError(`not the words of the adapter ${MARKER}`, 'print', 0),
        [
          '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
          'doctor로 원인을 확인해 주세요.',
        ],
      ],
      [
        ['start'],
        'start',
        Object.assign(new Error(`a message ${MARKER}`), { name: 'LaunchdError', verb: 'print', code: 0 }),
        ['서비스를 시작하지 못했습니다 (LaunchdError).'],
      ],
      [
        ['stop'],
        'stop',
        new LaunchdError(MARKER, 'print', 0),
        ['서비스를 멈추지 못했습니다 (launchctl print 종료 코드 0).'],
      ],
      [
        ['start'],
        'status',
        new LaunchdError(MARKER, 'print', 1),
        ['서비스를 시작하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [
        ['status'],
        'status',
        new LaunchdError(MARKER, 'print', 1),
        ['서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [['status'], 'status', new TypeError(MARKER), ['서비스 상태를 확인하지 못했습니다 (TypeError).']],
      [['status'], 'status', MARKER, ['서비스 상태를 확인하지 못했습니다 (string).']],
    ];
    for (const [action, method, error, lines] of cases) {
      it(`service ${action.join(' ')}, when ${method} fails: ${lines[0]}`, async () => {
        const stub = stubLaunchd({ fail: { [method]: error } });
        const result = await runReal(
          ['service', ...action],
          testWiring({ launchd: stub.launchd, daemon: noDaemon }),
          {
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, lines);
        assert.deepEqual(result.out, []);
        assert.equal(result.err.join('\n').includes(MARKER), false);
        assert.equal(asked(stub).at(-1), method, 'nothing is asked of the service after a failure');
      });
    }
  });
});

describe('run', { timeout: 30_000 }, () => {
  const runWith = async (fields: Partial<CliIo> = {}, code: number = EXIT.ok) => {
    const seen: DaemonOptions[] = [];
    const result = await runReal(
      ['run'],
      testWiring({
        runDaemon: async (options) => {
          seen.push(options);
          return code;
        },
      }),
      fields,
    );
    return { ...result, seen };
  };

  it('runs the daemon with the home, the base environment, the version of its directory and the memory of the machine', async () => {
    const root = programRoot('2.0.0');
    const env = {
      HOME: '/home/user',
      PATH: '/usr/bin::/bin:/usr/bin',
      TMPDIR: '/var/tmp/',
      LANG: 'C',
      USER: 'user',
    };
    const { code, seen, out, err } = await runWith({ root, env });

    assert.equal(code, EXIT.ok);
    assert.equal(seen.length, 1);
    const [options] = seen;
    assert.ok(options);
    assert.deepEqual(options.app, {
      home: '/home/user',
      base: { path: '/usr/bin:/bin', home: '/home/user', tmpdir: '/var/tmp', lang: 'C', user: 'user' },
      version: '2.0.0+dev',
      totalMemoryBytes: options.app.totalMemoryBytes,
    });
    assert.ok(Number.isSafeInteger(options.app.totalMemoryBytes) && options.app.totalMemoryBytes > 2 ** 20);
    assert.equal(options.start, undefined, 'the daemon starts the real bridge');
    assert.equal(options.host.pid, process.pid);
    assert.deepEqual([out, err], [[], []]);
  });

  it('mirrors the log to the standard output when that is a terminal, and only then', async () => {
    const piped = await runWith({ isTerminal: false });
    assert.equal(Object.hasOwn(piped.seen[0]?.app ?? {}, 'mirror'), false);

    const terminal = await runWith({ isTerminal: true });
    terminal.seen[0]?.app.mirror?.('{"msg":"a log line"}');
    assert.deepEqual(terminal.out, ['{"msg":"a log line"}']);
    assert.deepEqual(terminal.err, []);
  });

  it('passes what the daemon prints on to the error output, each line as it is', async () => {
    const { seen, out, err } = await runWith();
    // The lines of the daemon are English like its log; the command adds and changes nothing.
    const lines = [
      'another daemon is running (pid 4242)',
      'invalid configuration in /home/user/.config/slack-agent-bridge/config.json:',
      '  (file): cannot be read (ENOENT)',
      '',
    ];
    for (const line of lines) seen[0]?.host.print(line);
    assert.deepEqual(err, lines);
    assert.deepEqual(out, []);
  });

  it('exits with the exit code of the daemon', async () => {
    for (const code of [EXIT.ok, EXIT.failed, EXIT.alreadyRunning]) {
      assert.equal((await runWith({}, code)).code, code);
    }
  });

  describe('does not run the daemon without a usable HOME and PATH: says so and exits with 1', () => {
    const cases: readonly (readonly [Record<string, string>, RegExp])[] = [
      [{ PATH: '/usr/bin' }, /^HOME /],
      [{ HOME: 'home', PATH: '/usr/bin' }, /^HOME /],
      [{ HOME: '/home/user' }, /^PATH /],
      [{ HOME: '/home/user', PATH: ':relative:' }, /^PATH /],
    ];
    for (const [env, words] of cases) {
      it(JSON.stringify(env), async () => {
        const { code, seen, err, out } = await runWith({ env });
        assert.equal(code, EXIT.failed);
        assert.deepEqual(seen, []);
        assert.equal(err.length, 1);
        assert.match(err[0] ?? '', words);
        assert.match(err[0] ?? '', HANGUL);
        assert.deepEqual(out, []);
      });
    }
  });
});

describe('doctor', { timeout: 30_000 }, () => {
  const okReport: DoctorReport = { checks: [{ id: 'node', title: 'Node', status: 'ok' }], ok: true };

  /** Run `doctor` with a doctor module that records what it was given. */
  const doctorWith = async (
    args: readonly string[],
    parts: {
      report?: DoctorReport;
      text?: string;
      fields?: Partial<CliIo>;
      wiring?: Parameters<typeof testWiring>[0];
    } = {},
  ) => {
    const seen: DoctorDeps[] = [];
    const formatted: DoctorReport[] = [];
    const { modules, ...rest } = parts.wiring ?? {};
    const result = await runReal(
      ['doctor', ...args],
      testWiring({
        launchd: stubLaunchd().launchd,
        systemd: stubSystemd().systemd,
        ...rest,
        modules: {
          doctor: async () => ({
            runDoctor: async (deps) => {
              seen.push(deps);
              return parts.report ?? okReport;
            },
            formatReport: (report) => {
              formatted.push(report);
              return parts.text ?? '✔ Node 26\n검사 1개: 실패 0, 경고 0\n';
            },
          }),
          ...modules,
        },
      }),
      { root: programRoot(), ...parts.fields },
    );
    return { ...result, seen, formatted };
  };

  it('prints the report of the checks as it was formatted and exits with 0 when none failed', async () => {
    const { code, out, err, seen, formatted } = await doctorWith([]);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(out, ['✔ Node 26', '검사 1개: 실패 0, 경고 0']);
    assert.deepEqual(err, []);
    assert.equal(seen.length, 1);
    assert.deepEqual(formatted, [okReport]);
  });

  describe('exits with 1 when a check failed', () => {
    const reports: readonly (readonly [string, DoctorReport])[] = [
      ['the report says so', { checks: [{ id: 'node', title: 'Node', status: 'fail' }], ok: false }],
      [
        'the report says nothing failed, and a check did',
        { checks: [{ id: 'node', title: 'Node', status: 'fail' }], ok: true },
      ],
      ['the report is not ok without naming a failed check', { checks: [], ok: false }],
    ];
    for (const [name, report] of reports) {
      it(name, async () => {
        const { code, out } = await doctorWith([], { report });
        assert.equal(code, EXIT.failed);
        assert.equal(out.length, 2, 'the report is printed all the same');
      });
    }

    it('and with 0 when checks only warn or were skipped', async () => {
      const report: DoctorReport = {
        checks: [
          { id: 'service', title: '서비스', status: 'warn' },
          { id: 'slack.bot', title: 'Slack', status: 'skip' },
        ],
        ok: true,
      };
      assert.equal((await doctorWith([], { report })).code, EXIT.ok);
    });
  });

  it('checks this machine: the home, the base environment, the platform, this Node and the manifest of its directory', async () => {
    const root = programRoot();
    const { seen } = await doctorWith([], {
      fields: {
        root,
        platform: 'linux',
        env: { HOME: '/home/user', PATH: '/usr/bin:/bin:/usr/bin', TMPDIR: '/var/tmp/' },
      },
    });
    const [deps] = seen;
    assert.ok(deps);
    assert.equal(deps.home, '/home/user');
    assert.deepEqual(deps.base, { path: '/usr/bin:/bin', home: '/home/user', tmpdir: '/var/tmp' });
    assert.equal(deps.platform, 'linux');
    assert.equal(deps.nodeVersion, process.versions.node);
    assert.deepEqual(deps.manifest, { oauth_config: { scopes: { bot: ['chat:write', 'im:history'] } } });
    assert.equal(deps.isAlive(process.pid), true);
    assert.equal(deps.isAlive(2 ** 31), false);
  });

  it('asks the pinned binary of an agent in the environment the check built, and in no other', async () => {
    const asked: { agent: string; env: unknown }[] = [];
    const answer = { pinned: '2.1.0', reported: async () => '2.1.0' };
    const { seen } = await doctorWith([], {
      fields: { env: { HOME: '/home/user', PATH: '/usr/bin:/bin', [MARKER]: MARKER } },
      wiring: {
        agentVersion: (agent, env) => {
          asked.push({ agent, env });
          return answer;
        },
      },
    });
    assert.equal(asked.length, 0, 'no binary is asked before a check asks');

    const built = { PATH: '/usr/bin:/bin', HOME: '/home/user' };
    assert.equal(seen[0]?.agentVersion('claude', built), answer);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.agent, 'claude');
    assert.equal(asked[0]?.env, built, 'the very environment it was given');
  });

  describe('asks Slack unless it is offline, makes the real turn only when live, and looks at the service on macOS and on Linux', () => {
    const cases: readonly (readonly [
      readonly string[],
      NodeJS.Platform,
      { slack: boolean; live: boolean; service: boolean },
    ])[] = [
      [[], 'darwin', { slack: true, live: false, service: true }],
      [['--offline'], 'darwin', { slack: false, live: false, service: true }],
      [['--live'], 'darwin', { slack: true, live: true, service: true }],
      [['--offline', '--live'], 'darwin', { slack: false, live: true, service: true }],
      [['--live', '--offline'], 'darwin', { slack: false, live: true, service: true }],
      [['--fit'], 'darwin', { slack: true, live: false, service: true }],
      [['--fit', '--offline', '--live'], 'darwin', { slack: false, live: true, service: true }],
      [[], 'linux', { slack: true, live: false, service: true }],
      [['--offline'], 'linux', { slack: false, live: false, service: true }],
      [['--live'], 'linux', { slack: true, live: true, service: true }],
      [['--offline', '--live'], 'linux', { slack: false, live: true, service: true }],
      [['--fit'], 'linux', { slack: true, live: false, service: true }],
      [[], 'freebsd', { slack: true, live: false, service: false }],
      [['--offline', '--live'], 'win32', { slack: false, live: true, service: false }],
      [['--fit'], 'aix', { slack: true, live: false, service: false }],
    ];
    for (const [args, platform, expected] of cases) {
      it(`doctor ${args.join(' ')} on ${platform}`, async () => {
        const { seen } = await doctorWith(args, { fields: { platform } });
        const [deps] = seen;
        assert.ok(deps);
        assert.deepEqual(
          {
            slack: deps.slack !== undefined,
            live: deps.live !== undefined,
            service: deps.service !== undefined,
          },
          expected,
        );
      });
    }
  });

  describe('checks in the form a deploy runs before it replaces a release with --fit, and only then', () => {
    const cases: readonly (readonly [readonly string[], boolean])[] = [
      [[], false],
      [['--offline'], false],
      [['--live'], false],
      [['--offline', '--live'], false],
      [['--fit'], true],
      [['--fit', '--offline'], true],
      [['--live', '--fit'], true],
      [['--offline', '--live', '--fit'], true],
    ];
    for (const [args, fit] of cases) {
      it(`doctor ${args.join(' ')}`, async () => {
        const { seen, code } = await doctorWith(args);
        assert.equal(code, EXIT.ok);
        const [deps] = seen;
        assert.ok(deps);
        // The checks leave the daemon out for exactly `true`: nothing else may stand there.
        assert.equal(deps.fit, fit ? true : undefined);
        assert.equal(Object.hasOwn(deps, 'fit'), fit);
      });
    }
  });

  it('asks the sandbox of the platform it was told, with the PATH it is given', async () => {
    const asked: unknown[] = [];
    const { seen } = await doctorWith([], {
      fields: { platform: 'aix' },
      wiring: {
        sandbox: async (options) => {
          asked.push(options);
          return { ok: false, reason: 'no sandbox here' };
        },
      },
    });
    assert.equal(asked.length, 0, 'nothing is tried before a check asks');
    assert.deepEqual(await seen[0]?.sandbox('/opt/tools/bin:/usr/bin'), {
      ok: false,
      reason: 'no sandbox here',
    });
    assert.deepEqual(asked, [{ path: '/opt/tools/bin:/usr/bin', platform: 'aix' }]);
  });

  it('asks launchd about the service of the bridge', async () => {
    const stub = stubLaunchd({ status: { loaded: true, running: true, pid: 4242 } });
    const { seen } = await doctorWith([], { wiring: { launchd: stub.launchd } });
    assert.deepEqual(await seen[0]?.service?.status(), { loaded: true, running: true, pid: 4242 });
    assert.deepEqual(stub.calls, [{ method: 'status', home: '/home/user', argument: 'slack-agent-bridge' }]);
  });

  describe('hands the checks its own judgement of a binary: there when its path leads to a file this account may run', () => {
    for (const [name, there, put] of BINARIES) {
      it(`${name}: ${there ? 'there' : 'not there'}`, async () => {
        for (const platform of ['darwin', 'linux'] as const) {
          const { seen } = await doctorWith([], { fields: { platform } });
          assert.equal(seen[0]?.isProgram(put(scratch())), there, platform);
        }
      });
    }
  });

  /** What the checks themselves say of the service of a home directory, run by the command as it is. */
  const saidOfService = async (
    home: string,
    status: ServiceStatus = { loaded: true, running: true, pid: 4242 },
  ): Promise<string[]> => {
    const wiring = testWiring({
      launchd: stubLaunchd({ status }).launchd,
      sandbox: async () => ({ ok: true }),
      agentVersion: () => ({ pinned: '2.1.0', reported: async () => '2.1.0' }),
      modules: { doctor: () => import('../../src/doctor.ts') },
    });
    const { out } = await runReal(['doctor', '--offline'], wiring, {
      root: programRoot(),
      env: { HOME: home, PATH: '/usr/bin:/bin' },
    });
    const at = out.findIndex((line) => /^\S 서비스(?::|$)/.test(line));
    assert.notEqual(at, -1, out.join('\n'));
    return out.slice(at, out[at + 1]?.startsWith('  ') ? at + 2 : at + 1);
  };

  it('fails the service check for a definition whose Node binary lost its execute permission, and passes it once the binary may be run again', async () => {
    const home = scratch();
    const node = fileAt(join(home, 'node'), 0o755);
    // The release the definition runs is in its place, as the deploy before the install left it.
    withRelease(home);
    const release = join(bridgePaths(home).installDir, 'current');
    const definition = plistPath(home, DEFAULT_SERVICE_LABEL);
    mkdirSync(dirname(definition), { recursive: true });
    writeFileSync(
      definition,
      launchdPlist({
        label: DEFAULT_SERVICE_LABEL,
        node,
        entry: join(release, 'src', 'cli.ts'),
        args: ['run'],
        workingDirectory: release,
        home,
        path: '/usr/bin:/bin',
        outputDir: join(bridgePaths(home).stateDir, 'logs'),
      }),
    );

    assert.deepEqual(await saidOfService(home), ['✔ 서비스: 실행 중 (pid 4242)']);
    chmodSync(node, 0o644);
    assert.deepEqual(await saidOfService(home), [
      '✖ 서비스: 서비스 정의에 적힌 Node 실행 파일이 없습니다.',
      '  service install을 다시 실행해 주세요.',
    ]);
    chmodSync(node, 0o755);
    assert.deepEqual(await saidOfService(home), ['✔ 서비스: 실행 중 (pid 4242)']);
  });

  it('fails the service check for a service that is installed, not loaded and without a release to run, names deploy, and once the release is there says that the service is not up and names service start', async () => {
    const home = homeWithService(releaseEntry);
    const stopped: ServiceStatus = { loaded: false };

    assert.deepEqual(await saidOfService(home, stopped), [
      '✖ 서비스: 서비스가 실행할 현재 릴리스가 없습니다.',
      '  deploy로 릴리스를 만들어 주세요.',
    ]);
    withRelease(home);
    // The words are the ones `service stop` has for a service it finds so.
    assert.deepEqual(await saidOfService(home, stopped), [
      '⚠ 서비스: 서비스가 올라와 있지 않습니다.',
      '  service start로 서비스를 시작해 주세요.',
    ]);
  });

  it('asks Slack with the token alone, and loads the module that does so only then', async () => {
    const asked: unknown[][] = [];
    let loads = 0;
    const { seen } = await doctorWith([], {
      wiring: {
        modules: {
          slackCheck: async () => {
            loads += 1;
            return {
              askBotToken: async (...given: unknown[]) => {
                asked.push(['bot', ...given]);
                return { ok: false, problem: 'refused', code: 'invalid_auth' } as const;
              },
              askAppToken: async (...given: unknown[]) => {
                asked.push(['app', ...given]);
                return { ok: true } as const;
              },
            };
          },
        },
      },
    });
    assert.equal(loads, 0);
    assert.deepEqual(await seen[0]?.slack?.askBotToken('bot-token'), {
      ok: false,
      problem: 'refused',
      code: 'invalid_auth',
    });
    assert.deepEqual(await seen[0]?.slack?.askAppToken('app-token'), { ok: true });
    assert.deepEqual(asked, [
      ['bot', 'bot-token'],
      ['app', 'app-token'],
    ]);
  });

  describe('the real turn', () => {
    class StubLiveCheckError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'LiveCheckError';
      }
    }
    const CONFIG = { machine: { name: 'test' } } as unknown as Config;
    const KEY = `not-a-real-key-${MARKER}`;

    /** A home with an `agent.env`, and a doctor run with `--live` whose live turn the test plays. */
    const liveWith = async (
      liveTurn: (
        agent: string,
        config: Config,
        deps: LiveCheckDeps,
      ) => Promise<{ model: string; answer: string }>,
      arrange: (home: string) => void = (home) => {
        const { configDir } = bridgePaths(home);
        mkdirSync(configDir, { recursive: true });
        writeFileSync(join(configDir, 'agent.env'), `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`, { mode: 0o600 });
      },
    ) => {
      const home = scratch();
      arrange(home);
      const run = await doctorWith(['--live'], {
        fields: { env: { HOME: home, PATH: '/usr/bin:/bin' } },
        wiring: { modules: { liveCheck: async () => ({ liveTurn, LiveCheckError: StubLiveCheckError }) } },
      });
      const live = run.seen[0]?.live;
      assert.ok(live);
      return { home, live, out: run.out, err: run.err };
    };

    it('is made with the home, the base environment and the content of agent.env, and its answer is passed on', async () => {
      const given: { agent: string; config: Config; deps: LiveCheckDeps }[] = [];
      const { home, live, err } = await liveWith(async (agent, config, deps) => {
        given.push({ agent, config, deps });
        return { model: 'a-model', answer: 'OK' };
      });
      assert.deepEqual(await live('claude', CONFIG), { model: 'a-model', answer: 'OK' });
      const [call] = given;
      assert.ok(call);
      assert.equal(call.agent, 'claude');
      assert.equal(call.config, CONFIG);
      assert.equal(call.deps.home, home);
      assert.deepEqual(call.deps.base, { path: '/usr/bin:/bin', home, tmpdir: '/tmp' });
      assert.deepEqual(call.deps.agentSecrets, { AWS_BEARER_TOKEN_BEDROCK: KEY });
      assert.equal(call.deps.overrides, undefined, 'the real driver makes the turn');
      assert.deepEqual(err, [], 'a turn that logs nothing says nothing');
    });

    it('logs to the error output, so that an agent that could not be closed is not lost in silence', async () => {
      const { live, out, err } = await liveWith(async (_agent, _config, deps) => {
        deps.logger.warn('the agent of the live check could not be closed', { error: 'TypeError' });
        deps.logger.error('the agent of the live check did not end in time', {});
        deps.logger.error('claude processes survived close', { groups: [4242, 4243] });
        deps.logger.info('claude session ignored messages');
        return { model: 'a-model', answer: 'OK' };
      });
      const report = [...out];
      await live('claude', CONFIG);
      assert.deepEqual(err, [
        'warn: the agent of the live check could not be closed (error: TypeError)',
        'error: the agent of the live check did not end in time',
        'error: claude processes survived close (groups: 4242 4243)',
        'info: claude session ignored messages',
      ]);
      assert.deepEqual(out, report, 'nothing of it goes to the standard output');
    });

    it('strikes the secrets of agent.env out of what the turn logs, and leaves what is no secret readable', async () => {
      const { live, err } = await liveWith(
        async (_agent, _config, deps) => {
          deps.logger.warn(`the turn failed with ${KEY} in its words`, { key: KEY, model: 'a-model-id' });
          deps.logger.error('a line', { token: `prefix-${KEY}` });
          return { model: 'a-model', answer: 'OK' };
        },
        (home) => {
          const { configDir } = bridgePaths(home);
          mkdirSync(configDir, { recursive: true });
          writeFileSync(
            join(configDir, 'agent.env'),
            `AWS_BEARER_TOKEN_BEDROCK=${KEY}\nANTHROPIC_MODEL=a-model-id\n`,
            { mode: 0o600 },
          );
        },
      );
      await live('claude', CONFIG);
      assert.deepEqual(err, [
        'warn: the turn failed with [redacted] in its words (key: [redacted], model: a-model-id)',
        'error: a line (token: prefix-[redacted])',
      ]);
      assert.equal(err.join('\n').includes(MARKER), false);
    });

    it('passes on why the turn failed when the reason is fit for the owner', async () => {
      const reason = new StubLiveCheckError('모델이 응답하지 않았습니다.');
      const { live } = await liveWith(async () => {
        throw reason;
      });
      await assert.rejects(live('claude', CONFIG), (error) => error === reason);
    });

    it('names any other error and keeps its message to itself', async () => {
      const { live } = await liveWith(async () => {
        throw new TypeError(`unexpected ${MARKER}`);
      });
      await assert.rejects(live('claude', CONFIG), (error: unknown) => {
        assert.ok(error instanceof StubLiveCheckError);
        assert.equal(error.message, '실제 턴을 실행하지 못했습니다 (TypeError).');
        return true;
      });
    });

    describe('is not made without an agent.env it can read, and says so without the path or the content', () => {
      const broken: readonly (readonly [string, (home: string) => void])[] = [
        ['there is none', () => {}],
        [
          'others can read it',
          (home) => {
            const { configDir } = bridgePaths(home);
            mkdirSync(configDir, { recursive: true });
            writeFileSync(join(configDir, 'agent.env'), `AWS_BEARER_TOKEN_BEDROCK=${KEY}\n`, { mode: 0o644 });
            chmodSync(join(configDir, 'agent.env'), 0o644);
          },
        ],
        [
          'a line of it cannot be read',
          (home) => {
            const { configDir } = bridgePaths(home);
            mkdirSync(configDir, { recursive: true });
            writeFileSync(join(configDir, 'agent.env'), `${KEY} with spaces\n`, { mode: 0o600 });
          },
        ],
      ];
      for (const [name, arrange] of broken) {
        it(name, async () => {
          let turns = 0;
          const { home, live } = await liveWith(async () => {
            turns += 1;
            return { model: 'a-model', answer: 'OK' };
          }, arrange);
          await assert.rejects(live('claude', CONFIG), (error: unknown) => {
            assert.ok(error instanceof StubLiveCheckError);
            assert.equal(error.message, 'agent.env를 읽을 수 없어 실제 턴을 실행하지 못했습니다.');
            assert.equal(error.message.includes(home), false);
            assert.equal(error.message.includes(MARKER), false);
            return true;
          });
          assert.equal(turns, 0);
        });
      }
    });
  });

  describe('does not check a machine it cannot find its way on: says so and exits with 1', () => {
    it('without a usable HOME or PATH', async () => {
      for (const [env, words] of [
        [{ PATH: '/usr/bin' }, /^HOME /],
        [{ HOME: '/home/user', PATH: 'bin' }, /^PATH /],
      ] as const) {
        const { code, err, seen } = await doctorWith([], { fields: { env } });
        assert.equal(code, EXIT.failed);
        assert.equal(err.length, 1);
        assert.match(err[0] ?? '', words);
        assert.deepEqual(seen, []);
      }
    });

    it('without the manifest of the app in its directory', async () => {
      const missing = scratch();
      const broken = programRoot();
      writeFileSync(join(broken, 'manifest', 'slack-app.json'), `{ "oauth_config": ${MARKER}`);
      for (const root of [missing, broken]) {
        const { code, err, out, seen } = await doctorWith([], { fields: { root } });
        assert.equal(code, EXIT.failed);
        assert.deepEqual(err, ['manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.']);
        assert.deepEqual(out, []);
        assert.deepEqual(seen, []);
      }
    });
  });
});

describe('init', { timeout: 30_000 }, () => {
  type Seen = {
    deps: InitDeps[];
    streams: { input: unknown; output: unknown }[];
    paired: PairingOptions[];
    imported: string[];
    closed: number;
    order: string[];
    /** The modules the command loaded. */
    loaded: string[];
    /** The home directories whose daemon the command asked about. */
    asked: string[];
  };

  /**
   * Run `init` with modules that record what they were given; `runInit` ends as the test says.
   * The home of these runs holds no `config.json`: the conversation sets a machine up.
   * @param daemon What is found of a daemon of the account; none runs unless the test says so.
   * @param service How the service of the account stands, for a test that lets a daemon run:
   *   the command asks the service manager whether the service runs that daemon.
   */
  const initWith = async (
    args: readonly string[],
    outcome: InitResult | Error = { outcome: 'configured', files: [] },
    fields: Partial<CliIo> = {},
    onClose: () => void = () => {},
    daemon: () => Promise<number | undefined> = async () => undefined,
    service?: ServiceStatus,
  ) => {
    const seen: Seen = {
      deps: [],
      streams: [],
      paired: [],
      imported: [],
      closed: 0,
      order: [],
      loaded: [],
      asked: [],
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter: TerminalPrompter = {
      say() {},
      ask: async () => '',
      close() {
        seen.closed += 1;
        seen.order.push('close');
        onClose();
      },
    };
    const result = await runReal(
      ['init', ...args],
      testWiring({
        ...(service === undefined ? {} : { launchd: stubLaunchd({ status: service }).launchd }),
        daemon(home) {
          seen.asked.push(home);
          return daemon();
        },
        terminal: () => ({ input, output }),
        modules: {
          init: async () => {
            seen.loaded.push('init');
            return {
              PAIRING_CODE_DIGITS: 8,
              async runInit(deps) {
                seen.deps.push(deps);
                seen.order.push('runInit');
                if (outcome instanceof Error) throw outcome;
                return outcome;
              },
              async pairWithOwner(options) {
                seen.paired.push(options);
                return { userId: 'U0000000001' };
              },
              importClaudeSettings(home) {
                seen.imported.push(home);
                return { region: 'us-east-1' };
              },
            };
          },
          terminal: async () => {
            seen.loaded.push('terminal');
            return {
              createTerminalPrompter(given, written) {
                seen.streams.push({ input: given, output: written });
                return prompter;
              },
            };
          },
          slackCheck: async () => {
            seen.loaded.push('slackCheck');
            return {
              askBotToken: async (token) => ({ ok: false, problem: 'refused', code: token }) as const,
              askAppToken: async () => ({ ok: true }) as const,
            };
          },
        },
      }),
      { root: programRoot(), env: { HOME: '/home/user' }, ...fields },
    );
    return { ...result, seen, input, output, prompter };
  };

  it('holds the conversation on the terminal of the process, for the home of the account, and closes it afterwards', async () => {
    const { code, seen, input, output, prompter, out, err } = await initWith([]);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(seen.streams, [{ input, output }]);
    const [deps] = seen.deps;
    assert.ok(deps);
    assert.equal(deps.home, '/home/user');
    assert.equal(deps.prompter, prompter);
    assert.equal(deps.hostname, hostname());
    assert.deepEqual(deps.manifest, { oauth_config: { scopes: { bot: ['chat:write', 'im:history'] } } });
    assert.equal(deps.force, false);
    assert.deepEqual(seen.order, ['runInit', 'close']);
    assert.deepEqual([out, err], [[], []], 'the conversation is the prompter’s, not the command’s');
  });

  it('replaces an existing configuration only with --force', async () => {
    assert.equal((await initWith([])).seen.deps[0]?.force, false);
    assert.equal((await initWith(['--force'])).seen.deps[0]?.force, true);
  });

  it('asks whether a daemon of the account runs before a conversation that sets a machine up begins, with --force and without', async () => {
    for (const args of [[], ['--force']]) {
      const ran = await initWith(args, undefined, { env: { HOME: '/home/user' } });
      assert.equal(ran.code, EXIT.ok, args.join(' '));
      assert.deepEqual(ran.seen.asked, ['/home/user'], 'once, for the home of the account');
      assert.deepEqual(ran.seen.order, ['runInit', 'close'], 'no daemon runs: the conversation is held');
      assert.deepEqual([ran.out, ran.err], [[], []], args.join(' '));
    }
  });

  describe('--force beside a daemon of the account that the service runs: says so, names service stop, asks nothing and exits with 1', () => {
    for (const pid of [4242, 1, 2 ** 31 - 1]) {
      it(`a daemon runs as process ${pid}`, async () => {
        const { code, seen, out, err } = await initWith(
          ['--force'],
          undefined,
          {},
          undefined,
          async () => pid,
          { loaded: true, running: true, pid },
        );
        assert.equal(code, EXIT.failed);
        assert.deepEqual(err, [
          `데몬이 실행 중이어서 init --force를 시작하지 않았습니다 (pid ${pid}).`,
          'service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.',
        ]);
        assert.deepEqual(out, []);
        assert.deepEqual(seen.streams, [], 'the terminal is not touched');
        assert.deepEqual(seen.deps, [], 'the conversation is not begun');
        assert.deepEqual(seen.loaded, [], 'nothing that could ask or connect is loaded');
        for (const line of err) assert.match(line, HANGUL);
      });
    }

    it('also where the app manifest is missing: the daemon is what stands in the way first', async () => {
      const { code, err, seen } = await initWith(
        ['--force'],
        undefined,
        { root: scratch() },
        undefined,
        async () => 4242,
        { loaded: true, running: true, pid: 4242 },
      );
      assert.equal(code, EXIT.failed);
      assert.match(err[0] ?? '', /^데몬이 실행 중이어서 /);
      assert.equal(err.length, 2);
      assert.deepEqual(seen.streams, []);
    });
  });

  describe('--force when the lock does not let it tell whether a daemon runs: says so, asks nothing and exits with 1', () => {
    const failures: readonly (readonly [string, unknown, string])[] = [
      ['the lock cannot be read', Object.assign(new Error(MARKER), { code: 'EACCES' }), 'Error, EACCES'],
      [
        'a directory is under its name',
        Object.assign(new Error(MARKER), { code: 'EISDIR' }),
        'Error, EISDIR',
      ],
      ['an error without a code', new TypeError(MARKER), 'TypeError'],
      ['a text', MARKER, 'string'],
    ];
    for (const [name, failure, said] of failures) {
      it(name, async () => {
        const home = scratch();
        const { code, seen, out, err } = await initWith(
          ['--force'],
          undefined,
          { env: { HOME: home } },
          undefined,
          () => Promise.reject(failure),
        );
        assert.equal(code, EXIT.failed);
        assert.deepEqual(err, [
          `데몬이 실행 중인지 확인하지 못해 init --force를 시작하지 않았습니다 (${said}).`,
          `${join(bridgePaths(home).stateDir, LOCK_FILE)} 경로에 있는 것을 확인해 주세요.`,
        ]);
        assert.deepEqual(out, []);
        assert.equal(err.join('\n').includes(MARKER), false);
        assert.deepEqual(seen.streams, [], 'the terminal is not touched');
        assert.deepEqual(seen.deps, []);
        assert.deepEqual(seen.loaded, []);
      });
    }
  });

  it('gives the conversation Slack, the pairing, the person’s own Claude settings and a timer', async () => {
    const { seen } = await initWith([]);
    const [deps] = seen.deps;
    assert.ok(deps);

    assert.deepEqual(await deps.slack.askBotToken('a-token'), {
      ok: false,
      problem: 'refused',
      code: 'a-token',
    });
    assert.deepEqual(await deps.slack.askAppToken('a-token'), { ok: true });

    const signal = new AbortController().signal;
    const listening = (): void => {};
    assert.deepEqual(
      await deps.pair(
        { botToken: 'bot', appToken: 'app' },
        { code: '01234567', teamId: 'T0000000001' },
        signal,
        listening,
      ),
      { userId: 'U0000000001' },
    );
    assert.deepEqual(seen.paired, [
      { botToken: 'bot', appToken: 'app', code: '01234567', teamId: 'T0000000001', signal, listening },
    ]);
    assert.equal(seen.paired[0]?.signal, signal, 'the pairing is told to stop by the conversation itself');
    assert.equal(seen.paired[0]?.listening, listening, 'and tells the conversation itself that it listens');

    assert.deepEqual(deps.importClaude?.(), { region: 'us-east-1' });
    assert.deepEqual(seen.imported, ['/home/user']);

    const fired: string[] = [];
    const cancel = deps.after(1, () => fired.push('never'));
    cancel();
    const began = Date.now();
    await new Promise<void>((resolveFired) => {
      deps.after(100, () => {
        fired.push('once');
        resolveFired();
      });
    });
    assert.ok(Date.now() - began >= 90, 'not before the delay');
    assert.deepEqual(fired, ['once']);
  });

  it('makes pairing codes of as many digits as init asks for', async () => {
    const { seen } = await initWith([]);
    const codes = Array.from({ length: 50 }, () => seen.deps[0]?.pairingCode() ?? '');
    for (const code of codes) assert.match(code, /^[0-9]{8}$/);
    assert.ok(new Set(codes).size > 45, 'the codes differ');
  });

  describe('exits with 0 when the machine is set up, and with 1 when the conversation did not get there', () => {
    const outcomes: readonly (readonly [InitResult, number])[] = [
      [{ outcome: 'configured', files: ['slack.env', 'agent.env', 'config.json'] }, EXIT.ok],
      [{ outcome: 'already_configured' }, EXIT.ok],
      [{ outcome: 'cancelled' }, EXIT.failed],
      [{ outcome: 'failed' }, EXIT.failed],
    ];
    for (const [outcome, code] of outcomes) {
      it(outcome.outcome, async () => {
        const result = await initWith([], outcome);
        assert.equal(result.code, code);
        assert.equal(result.seen.closed, 1);
      });
    }
  });

  it('closes the terminal and exits with 1 when the conversation breaks off with an error', async () => {
    const { code, seen, err } = await initWith([], new RangeError(MARKER));
    assert.equal(code, EXIT.failed);
    assert.equal(seen.closed, 1);
    assert.deepEqual(err, ['명령을 끝내지 못했습니다 (RangeError).']);
  });

  describe('keeps the outcome of the conversation when the terminal cannot be let go of', () => {
    const outcomes: readonly (readonly [InitResult, number])[] = [
      [{ outcome: 'configured', files: ['slack.env', 'agent.env', 'config.json'] }, EXIT.ok],
      [{ outcome: 'cancelled' }, EXIT.failed],
    ];
    for (const [outcome, code] of outcomes) {
      it(outcome.outcome, async () => {
        const result = await initWith([], outcome, {}, () => {
          throw new Error(MARKER);
        });
        assert.equal(result.code, code);
        assert.equal(result.seen.closed, 1);
        assert.deepEqual([result.out, result.err], [[], []], 'the command adds no line of its own');
      });
    }
  });

  it('needs HOME and nothing else of the environment', async () => {
    assert.equal((await initWith([], undefined, { env: { HOME: '/home/user' } })).code, EXIT.ok);
    const without = await initWith([], undefined, { env: { PATH: '/usr/bin' } });
    assert.equal(without.code, EXIT.failed);
    assert.match(without.err[0] ?? '', /^HOME /);
    assert.deepEqual(without.seen.streams, [], 'the terminal is not touched');
  });

  it('does not begin without the manifest of the app', async () => {
    const { code, err, seen } = await initWith([], undefined, { root: scratch() });
    assert.equal(code, EXIT.failed);
    assert.deepEqual(err, ['manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.']);
    assert.deepEqual(seen.streams, []);
  });
});

describe('project', { timeout: 30_000 }, () => {
  type Seen = {
    added: { deps: ProjectDeps; directory: string; alias: string | undefined }[];
    listed: Pick<ProjectDeps, 'home'>[];
    removed: { deps: Pick<ProjectDeps, 'home'>; alias: string }[];
    renamed: { deps: Pick<ProjectDeps, 'home'>; alias: string; to: string }[];
    moved: { deps: ProjectDeps; alias: string; directory: string }[];
    madeDefault: { deps: Pick<ProjectDeps, 'home'>; alias: string }[];
    /** How often the command loaded the module of the forms. */
    loaded: number;
  };

  /**
   * Run `project` with forms that record what they were given and end as the test says. Nothing
   * else of the machine is there: a command that asked the service, a daemon or the terminal
   * would fail.
   * @param cwd The directory the command was started in; it is not to be asked unless the test says so.
   */
  const projectWith = async (
    args: readonly string[],
    result: ProjectResult | Error = { outcome: 'done', lines: [] },
    fields: Partial<CliIo> = {},
    cwd?: () => string,
  ) => {
    const seen: Seen = {
      added: [],
      listed: [],
      removed: [],
      renamed: [],
      moved: [],
      madeDefault: [],
      loaded: 0,
    };
    const end = (): ProjectResult => {
      if (result instanceof Error) throw result;
      return result;
    };
    const recorded = await runReal(
      ['project', ...args],
      testWiring({
        ...(cwd === undefined ? {} : { cwd }),
        modules: {
          project: async () => {
            seen.loaded += 1;
            return {
              addProject(deps, directory, alias) {
                seen.added.push({ deps, directory, alias });
                return end();
              },
              listProjects(deps) {
                seen.listed.push(deps);
                return end();
              },
              removeProject(deps, alias) {
                seen.removed.push({ deps, alias });
                return end();
              },
              renameProject(deps, alias, to) {
                seen.renamed.push({ deps, alias, to });
                return end();
              },
              moveProject(deps, alias, directory) {
                seen.moved.push({ deps, alias, directory });
                return end();
              },
              setDefaultProject(deps, alias) {
                seen.madeDefault.push({ deps, alias });
                return end();
              },
            };
          },
        },
      }),
      { env: { HOME: '/home/user' }, ...fields },
    );
    return { ...recorded, seen };
  };

  it('add: hands the form the home of the account, and the directory and the alias as they were typed', async () => {
    const named = await projectWith(['add', 'work/My Site', 'Not An Alias']);
    assert.equal(named.code, EXIT.ok);
    assert.deepEqual(
      named.seen.added.map(({ deps, directory, alias }) => [deps.home, directory, alias]),
      [['/home/user', 'work/My Site', 'Not An Alias']],
    );
    assert.deepEqual(
      [named.seen.listed, named.seen.removed, named.seen.renamed, named.seen.moved, named.seen.madeDefault],
      [[], [], [], [], []],
    );

    const unnamed = await projectWith(['add', '~/work/site']);
    assert.deepEqual(
      unnamed.seen.added.map(({ deps, directory, alias }) => [deps.home, directory, alias]),
      [['/home/user', '~/work/site', undefined]],
    );
  });

  it('add: asks for the directory the command was started in only when the form does, and hands on what the process says', async () => {
    // The wiring of the test fails when the directory is asked for: the command itself never asks.
    const { seen } = await projectWith(['add', 'work/site'], undefined, {}, () => '/started/here');
    assert.equal(seen.added[0]?.deps.cwd(), '/started/here');

    const failure = Object.assign(new Error(MARKER), { code: 'ENOENT' });
    const gone = await projectWith(['add', 'work/site'], undefined, {}, () => {
      throw failure;
    });
    assert.equal(gone.code, EXIT.ok, 'the form was not kept from running');
    assert.throws(
      () => gone.seen.added[0]?.deps.cwd(),
      (error: unknown) => error === failure,
    );
  });

  it('list: hands the form the home of the account', async () => {
    const { code, seen } = await projectWith(['list']);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(seen.listed, [{ home: '/home/user' }]);
    assert.deepEqual(
      [seen.added, seen.removed, seen.renamed, seen.moved, seen.madeDefault],
      [[], [], [], [], []],
    );
  });

  it('remove: hands the form the home of the account and the alias as it was typed', async () => {
    const { code, seen } = await projectWith(['remove', 'Not An Alias']);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(seen.removed, [{ deps: { home: '/home/user' }, alias: 'Not An Alias' }]);
    assert.deepEqual(
      [seen.added, seen.listed, seen.renamed, seen.moved, seen.madeDefault],
      [[], [], [], [], []],
    );
  });

  it('rename: hands the form the home of the account and the two aliases as they were typed, the old one first', async () => {
    const { code, seen } = await projectWith(['rename', 'Not An Alias', 'Nor This']);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(seen.renamed, [{ deps: { home: '/home/user' }, alias: 'Not An Alias', to: 'Nor This' }]);
    assert.deepEqual(
      [seen.added, seen.listed, seen.removed, seen.moved, seen.madeDefault],
      [[], [], [], [], []],
    );

    // The same alias twice is the form's to refuse: the command line hands both on.
    const twice = await projectWith(['rename', 'site', 'site']);
    assert.deepEqual(
      twice.seen.renamed.map(({ alias, to }) => [alias, to]),
      [['site', 'site']],
    );
  });

  it('move: hands the form the home of the account, and the alias and the directory as they were typed, the alias first', async () => {
    const { code, seen } = await projectWith(['move', 'Not An Alias', 'work/My Site']);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(
      seen.moved.map(({ deps, alias, directory }) => [deps.home, alias, directory]),
      [['/home/user', 'Not An Alias', 'work/My Site']],
    );
    assert.deepEqual(
      [seen.added, seen.listed, seen.removed, seen.renamed, seen.madeDefault],
      [[], [], [], [], []],
    );
  });

  it('move: asks for the directory the command was started in only when the form does, and hands on what the process says', async () => {
    // The wiring of the test fails when the directory is asked for: the command itself never asks.
    const { seen } = await projectWith(['move', 'site', 'work/site'], undefined, {}, () => '/started/here');
    assert.equal(seen.moved[0]?.deps.cwd(), '/started/here');

    const failure = Object.assign(new Error(MARKER), { code: 'ENOENT' });
    const gone = await projectWith(['move', 'site', 'work/site'], undefined, {}, () => {
      throw failure;
    });
    assert.equal(gone.code, EXIT.ok, 'the form was not kept from running');
    assert.throws(
      () => gone.seen.moved[0]?.deps.cwd(),
      (error: unknown) => error === failure,
    );
  });

  it('default: hands the form the home of the account and the alias as it was typed', async () => {
    const { code, seen } = await projectWith(['default', 'Not An Alias']);
    assert.equal(code, EXIT.ok);
    assert.deepEqual(seen.madeDefault, [{ deps: { home: '/home/user' }, alias: 'Not An Alias' }]);
    assert.deepEqual([seen.added, seen.listed, seen.removed, seen.renamed, seen.moved], [[], [], [], [], []]);
  });

  describe('prints the lines the form says and exits by how the form ended', () => {
    const lines = ['첫째 줄입니다.', '둘째 줄입니다.'];
    const forms: readonly (readonly string[])[] = [
      ['add', 'work/site'],
      ['list'],
      ['remove', 'site'],
      ['rename', 'site', 'web'],
      ['move', 'site', 'work/site'],
      ['default', 'site'],
    ];
    for (const form of forms) {
      it(`${form[0]}: to the standard output and with 0 when the form did what it was asked`, async () => {
        const { code, out, err } = await projectWith(form, { outcome: 'done', lines });
        assert.deepEqual([code, out, err], [EXIT.ok, lines, []]);
      });

      it(`${form[0]}: to the error output and with 1 when the form refused`, async () => {
        const { code, out, err } = await projectWith(form, { outcome: 'refused', lines });
        assert.deepEqual([code, out, err], [EXIT.failed, [], lines]);
      });

      it(`${form[0]}: names an error the form did not foresee, keeps its message to itself and exits with 1`, async () => {
        const { code, out, err } = await projectWith(form, new RangeError(MARKER));
        assert.deepEqual([code, out, err], [EXIT.failed, [], ['명령을 끝내지 못했습니다 (RangeError).']]);
      });
    }
  });

  it('needs HOME and nothing else of the environment, and loads the forms only once it has it', async () => {
    const withHome = await projectWith(['list'], undefined, { env: { HOME: '/home/user' } });
    assert.deepEqual([withHome.code, withHome.seen.loaded], [EXIT.ok, 1]);

    const without = await projectWith(['list'], undefined, { env: { PATH: '/usr/bin:/bin' } });
    assert.equal(without.code, EXIT.failed);
    assert.deepEqual(without.err, ['HOME 환경 변수가 없거나 절대 경로가 아닙니다.']);
    assert.deepEqual(without.out, []);
    assert.equal(without.seen.loaded, 0);
  });

  describe('with the forms of project.ts, in a home directory of the test', () => {
    const TEAM = 'T0000000001';
    const OWNER = 'U0000000001';
    const LOG_CHANNEL = 'C0000000001';
    const RESTART =
      '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.';
    const BACKED_UP = '이전 설정은 config.json.prev로 남겼습니다.';
    const THREADS =
      '이전 별칭으로 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
      '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.';
    const MOVED_THREADS =
      '이전 디렉터리에서 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. ' +
      '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.';
    const FIRST_CHOICE = '기본 프로젝트는 프로젝트를 묻는 카드에서 첫 번째 선택지입니다.';

    /** A home directory that is set up: a configuration with one project, and the directory of it. */
    const homeWithProject = (): { home: string; file: string } => {
      const home = scratch();
      const { configDir } = bridgePaths(home);
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      mkdirSync(join(home, 'agent-scratch'));
      const file = join(configDir, 'config.json');
      writeFileSync(
        file,
        `${JSON.stringify(
          {
            machine: { name: 'test' },
            slack: { teamId: TEAM, ownerUserId: OWNER, logChannelId: LOG_CHANNEL },
            defaults: { agent: 'claude', project: 'agent-scratch' },
            projects: { 'agent-scratch': { path: '~/agent-scratch' } },
            agents: { claude: { model: 'a-model', region: 'us-east-1' } },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      return { home, file };
    };

    /** Run one form of the real module, started in `cwd`, for the account of `home`. */
    const realProject = (args: readonly string[], home: string, cwd: string) =>
      runReal(
        ['project', ...args],
        testWiring({ cwd: () => cwd, modules: { project: () => import('../../src/project.ts') } }),
        { env: { HOME: home } },
      );

    const projectsIn = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8')).projects;

    it('adds a directory that is written relative to where the command was started, under the last name of it', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'work', 'Book Marks'), { recursive: true });

      const { code, out, err } = await realProject(['add', 'Book Marks'], home, join(home, 'work'));

      assert.deepEqual(
        [code, out, err],
        [
          EXIT.ok,
          ['프로젝트를 등록했습니다. 별칭: book-marks, 디렉터리: ~/work/Book Marks', BACKED_UP, RESTART],
          [],
        ],
      );
      assert.deepEqual(projectsIn(file), {
        'agent-scratch': { path: '~/agent-scratch' },
        'book-marks': { path: '~/work/Book Marks' },
      });
    });

    it('lists, adds under an alias that is typed and removes, and says each time what it did', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'bookmarks'));

      const added = await realProject(['add', '~/bookmarks', 'bm'], home, home);
      const listed = await realProject(['list'], home, home);
      const removed = await realProject(['remove', 'bm'], home, home);

      assert.deepEqual(
        [added.code, added.out, added.err],
        [EXIT.ok, ['프로젝트를 등록했습니다. 별칭: bm, 디렉터리: ~/bookmarks', BACKED_UP, RESTART], []],
      );
      assert.deepEqual(
        [listed.code, listed.out, listed.err],
        [EXIT.ok, ['agent-scratch: ~/agent-scratch (기본)', 'bm: ~/bookmarks'], []],
      );
      assert.deepEqual(
        [removed.code, removed.out, removed.err],
        [
          EXIT.ok,
          [
            '프로젝트 등록을 지웠습니다. 별칭: bm, 디렉터리: ~/bookmarks',
            '디렉터리와 그 안의 파일은 그대로 두었습니다.',
            BACKED_UP,
            RESTART,
          ],
          [],
        ],
      );
      assert.deepEqual(projectsIn(file), { 'agent-scratch': { path: '~/agent-scratch' } });
      assert.deepEqual(readdirOf(join(home, 'bookmarks')), []);
    });

    it('renames a project, also the default one, and says what it did and what becomes of its threads', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'bookmarks'));
      await realProject(['add', 'bookmarks'], home, home);

      const renamed = await realProject(['rename', 'agent-scratch', 'practice'], home, home);
      const other = await realProject(['rename', 'bookmarks', 'bm'], home, home);
      const listed = await realProject(['list'], home, home);

      assert.deepEqual(
        [renamed.code, renamed.out, renamed.err],
        [
          EXIT.ok,
          [
            '프로젝트의 별칭을 바꿨습니다. 이전 별칭: agent-scratch, 새 별칭: practice, 디렉터리: ~/agent-scratch',
            BACKED_UP,
            RESTART,
            THREADS,
          ],
          [],
        ],
      );
      assert.deepEqual(
        [other.code, other.out, other.err],
        [
          EXIT.ok,
          [
            '프로젝트의 별칭을 바꿨습니다. 이전 별칭: bookmarks, 새 별칭: bm, 디렉터리: ~/bookmarks',
            BACKED_UP,
            RESTART,
            THREADS,
          ],
          [],
        ],
      );
      assert.deepEqual(
        [listed.code, listed.out, listed.err],
        [EXIT.ok, ['practice: ~/agent-scratch (기본)', 'bm: ~/bookmarks'], []],
      );
      assert.deepEqual(projectsIn(file), {
        practice: { path: '~/agent-scratch' },
        bm: { path: '~/bookmarks' },
      });
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).defaults.project, 'practice');
      assert.deepEqual(readdirOf(join(home, 'bookmarks')), []);
    });

    it('moves a project to a directory that is written relative to where the command was started, and says what it did and what becomes of its threads', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'work', 'Book Marks'), { recursive: true });

      const moved = await realProject(['move', 'agent-scratch', 'Book Marks'], home, join(home, 'work'));
      const listed = await realProject(['list'], home, home);

      assert.deepEqual(
        [moved.code, moved.out, moved.err],
        [
          EXIT.ok,
          [
            '프로젝트의 디렉터리를 바꿨습니다. 별칭: agent-scratch, 이전 디렉터리: ~/agent-scratch, 새 디렉터리: ~/work/Book Marks',
            BACKED_UP,
            RESTART,
            MOVED_THREADS,
          ],
          [],
        ],
      );
      assert.deepEqual(
        [listed.code, listed.out, listed.err],
        [EXIT.ok, ['agent-scratch: ~/work/Book Marks (기본)'], []],
      );
      assert.deepEqual(projectsIn(file), { 'agent-scratch': { path: '~/work/Book Marks' } });
      assert.deepEqual(readdirOf(join(home, 'work', 'Book Marks')), []);
      assert.deepEqual(readdirOf(join(home, 'agent-scratch')), []);
    });

    it('names another project the default one, and says what it did and what the default project is for', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'bookmarks'));
      await realProject(['add', 'bookmarks'], home, home);

      const named = await realProject(['default', 'bookmarks'], home, home);
      const listed = await realProject(['list'], home, home);
      // What was the default project is one that can be removed now.
      const removed = await realProject(['remove', 'agent-scratch'], home, home);

      assert.deepEqual(
        [named.code, named.out, named.err],
        [
          EXIT.ok,
          [
            '기본 프로젝트를 바꿨습니다. 별칭: bookmarks, 디렉터리: ~/bookmarks',
            BACKED_UP,
            RESTART,
            FIRST_CHOICE,
          ],
          [],
        ],
      );
      assert.deepEqual(
        [listed.code, listed.out, listed.err],
        [EXIT.ok, ['agent-scratch: ~/agent-scratch', 'bookmarks: ~/bookmarks (기본)'], []],
      );
      assert.equal(removed.code, EXIT.ok);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).defaults.project, 'bookmarks');
      assert.deepEqual(projectsIn(file), { bookmarks: { path: '~/bookmarks' } });
    });

    it('keeps its backup as config.json.prev, and leaves a config.json.bak of init --force as it is', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, 'bookmarks'));
      const before = readFileSync(file, 'utf8');
      const kept = `${file}.bak`;
      writeFileSync(kept, 'what init --force kept\n', { mode: 0o600 });

      const added = await realProject(['add', 'bookmarks'], home, home);

      assert.equal(added.code, EXIT.ok);
      assert.deepEqual(readdirOf(dirname(file)).sort(), [
        'config.json',
        'config.json.bak',
        'config.json.prev',
      ]);
      assert.equal(readFileSync(`${file}.prev`, 'utf8'), before);
      assert.equal(readFileSync(kept, 'utf8'), 'what init --force kept\n');
    });

    it('says why it refuses in one Korean line on the error output, exits with 1 and leaves the configuration as it was', async () => {
      const { home, file } = homeWithProject();
      mkdirSync(join(home, '북마크'));
      const before = readFileSync(file, 'utf8');
      const refusals: readonly (readonly [readonly string[], string])[] = [
        [['add', 'nowhere'], '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.'],
        [
          ['add', 'agent-scratch'],
          '이미 등록된 디렉터리입니다 (별칭: agent-scratch). 그 별칭을 그대로 쓰면 됩니다.',
        ],
        [
          ['add', 'agent-scratch', 'practice'],
          '이미 등록된 디렉터리입니다 (별칭: agent-scratch). 그 별칭을 그대로 쓰면 됩니다. ' +
            '별칭을 바꾸려면 project rename agent-scratch <새 별칭>을 실행해 주세요.',
        ],
        [
          ['add', '북마크'],
          '디렉터리 이름으로는 별칭을 정할 수 없습니다. project add <디렉터리> <별칭>처럼 별칭을 함께 적어 주세요.',
        ],
        [
          ['add', '북마크', 'agent-scratch'],
          '이미 쓰이는 별칭입니다 (agent-scratch: ~/agent-scratch). 다른 별칭을 적어 주세요.',
        ],
        [['remove', 'nothing'], '등록되지 않은 별칭입니다. 등록된 별칭: agent-scratch'],
        [
          ['remove', 'agent-scratch'],
          '기본 프로젝트는 지울 수 없습니다. ' +
            '지우려면 먼저 project default <별칭>으로 다른 프로젝트를 기본 프로젝트로 정해 주세요. ' +
            '별칭을 바꾸려면 project rename agent-scratch <새 별칭>을 실행해 주세요.',
        ],
        [['rename', 'nothing', 'practice'], '등록되지 않은 별칭입니다. 등록된 별칭: agent-scratch'],
        [
          ['rename', 'agent-scratch', 'agent-scratch'],
          '새 별칭이 지금 별칭과 같아 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.',
        ],
        [
          ['rename', 'agent-scratch', 'Not An Alias'],
          '별칭은 영문 소문자나 숫자로 시작하고 영문 소문자, 숫자, -, _만 쓸 수 있습니다. ' +
            '숫자만으로 된 이름과 다음 낱말은 쓸 수 없습니다: ' +
            'claude, codex, ask, auto, http, https, ftp, file, mailto, ws, wss, ssh, git, localhost',
        ],
        [['move', 'nothing', '북마크'], '등록되지 않은 별칭입니다. 등록된 별칭: agent-scratch'],
        [['move', 'agent-scratch', 'nowhere'], '프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.'],
        [
          ['move', 'agent-scratch', 'agent-scratch'],
          '새 디렉터리가 지금 디렉터리와 같아 바꿀 것이 없습니다. 다른 디렉터리를 적어 주세요.',
        ],
        [['default', 'nothing'], '등록되지 않은 별칭입니다. 등록된 별칭: agent-scratch'],
        [['default', 'agent-scratch'], '이미 기본 프로젝트여서 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.'],
      ];
      for (const [args, line] of refusals) {
        const { code, out, err } = await realProject(args, home, home);
        assert.deepEqual([code, out, err], [EXIT.failed, [], [line]], args.join(' '));
        assert.match(line, HANGUL);
        assert.equal(readFileSync(file, 'utf8'), before, args.join(' '));
        assert.deepEqual(readdirOf(dirname(file)), ['config.json'], args.join(' '));
      }
    });

    it('names init in a home directory that is not set up, and exits with 1', async () => {
      const home = scratch();
      for (const args of [
        ['add', home],
        ['list'],
        ['remove', 'site'],
        ['rename', 'site', 'web'],
        ['move', 'site', home],
        ['default', 'site'],
      ]) {
        const { code, out, err } = await realProject(args, home, home);
        assert.deepEqual(
          [code, out, err],
          [EXIT.failed, [], ['config.json 파일이 없습니다. 먼저 init 명령으로 이 머신을 설정해 주세요.']],
          args.join(' '),
        );
      }
      assert.deepEqual(readdirOf(home), [], 'nothing of a setup was begun');
    });

    it('never prints an identifier of the workspace, of the owner or of a channel', async () => {
      const { home } = homeWithProject();
      mkdirSync(join(home, 'bookmarks'));
      mkdirSync(join(home, 'work'));
      const lines: string[] = [];
      for (const args of [
        ['list'],
        ['add', 'bookmarks'],
        ['add', 'bookmarks'],
        ['add', 'nowhere', 'Not An Alias'],
        ['rename', 'bookmarks', 'Not An Alias'],
        ['rename', 'bookmarks', 'bm'],
        ['list'],
        ['remove', 'agent-scratch'],
        ['move', 'bm', 'nowhere'],
        ['move', 'bm', 'work'],
        ['default', 'bm'],
        ['default', 'bm'],
        ['default', 'agent-scratch'],
        ['remove', 'bm'],
        ['remove', 'bm'],
      ]) {
        const { out, err } = await realProject(args, home, home);
        lines.push(...out, ...err);
      }
      assert.equal(lines.length > 31, true, 'the forms said what they did');
      for (const line of lines) {
        for (const id of [TEAM, OWNER, LOG_CHANNEL]) assert.equal(line.includes(id), false, line);
      }
    });
  });
});

describe('the app manifest of the directory the program lives in', { timeout: 60_000 }, () => {
  const UNREADABLE = 'manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.';
  /** The commands that need the manifest. */
  const NEED_IT: readonly (readonly string[])[] = [['doctor', '--offline'], ['init']];

  for (const [name, put] of ENDLESS) {
    for (const line of NEED_IT) {
      it(`is not waited for where ${name} stands in its place: ${line.join(' ')} says that it cannot be read and exits with 1`, () => {
        const root = programRoot();
        rmSync(join(root, 'manifest', 'slack-app.json'));
        put(join(root, 'manifest', 'slack-app.json'));
        assert.deepEqual(mainElsewhere(root, line), { code: EXIT.failed, out: [], err: [UNREADABLE] });
      });
    }
  }

  it('is read in a process of its own as it is read here: the command goes on to ask for the machine', () => {
    for (const line of NEED_IT) {
      assert.deepEqual(
        mainElsewhere(programRoot(), line),
        { code: EXIT.failed, out: [], err: ['명령을 끝내지 못했습니다 (TypeError).'] },
        line.join(' '),
      );
    }
  });
});

describe('deploy', { timeout: 30_000 }, () => {
  /** Run `deploy` with a deploy module that records what it was given. */
  const deployWith = async (
    args: readonly string[],
    result: DeployResult = { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true },
    fields: Partial<CliIo> = {},
    launchd: Wiring['launchd'] = stubLaunchd().launchd,
  ) => {
    const seen: DeployDeps[] = [];
    let loads = 0;
    const run = await runReal(
      ['deploy', ...args],
      testWiring({
        launchd,
        modules: {
          deploy: async () => {
            loads += 1;
            return {
              async deploy(deps) {
                seen.push(deps);
                return result;
              },
            };
          },
        },
      }),
      fields,
    );
    return { ...run, seen, loads: () => loads };
  };

  it('deploys the working copy the program lives in, with this Node binary, for the home of the account', async () => {
    const root = programRoot();
    const { code, seen, out, err } = await deployWith([], undefined, {
      root,
      env: { HOME: '/home/user', PATH: '/usr/bin' },
    });
    assert.equal(code, EXIT.ok);
    const [deps] = seen;
    assert.ok(deps);
    assert.equal(deps.home, '/home/user');
    assert.equal(deps.checkout, root);
    assert.equal(deps.node, '/opt/node/bin/node');
    assert.equal(deps.isAlive(process.pid), true);
    assert.equal(deps.isAlive(2 ** 31), false, 'a number no process can have names none');
    assert.ok(Math.abs(deps.now() - Date.now()) < 1000);
    const began = Date.now();
    await deps.sleep(100);
    assert.ok(Date.now() - began >= 90, 'a wait takes as long as it was asked to');
    deps.say('릴리스를 만듭니다.');
    assert.deepEqual(out, ['릴리스를 만듭니다.']);
    assert.deepEqual(err, []);
  });

  describe('reads its two options', () => {
    const cases: readonly (readonly [readonly string[], { force: boolean; ciCheck: boolean }])[] = [
      [[], { force: false, ciCheck: true }],
      [['--force'], { force: true, ciCheck: true }],
      [['--no-ci-check'], { force: false, ciCheck: false }],
      [['--force', '--no-ci-check'], { force: true, ciCheck: false }],
      [['--no-ci-check', '--force'], { force: true, ciCheck: false }],
    ];
    for (const [args, expected] of cases) {
      it(`deploy ${args.join(' ')}`, async () => {
        const { seen } = await deployWith(args);
        assert.deepEqual({ force: seen[0]?.force, ciCheck: seen[0]?.ciCheck }, expected);
      });
    }
  });

  it('starts programs with the base variables and nothing of the environment of this process', async () => {
    const home = scratch();
    const name = 'BRIDGE_CLI_TEST_VARIABLE';
    process.env[name] = MARKER;
    try {
      const { seen } = await deployWith([], undefined, {
        env: {
          HOME: home,
          PATH: '/usr/bin:/bin',
          TMPDIR: `${home}/`,
          USER: 'user',
          [name]: MARKER,
          GH_TOKEN: MARKER,
        },
      });
      const listed = await seen[0]?.run('/usr/bin/env', []);
      assert.equal(listed?.code, 0);
      assert.deepEqual(linesOf(listed?.stdout ?? '').sort(), [
        `HOME=${home}`,
        'LANG=en_US.UTF-8',
        'LOGNAME=user',
        'PATH=/usr/bin:/bin',
        `TMPDIR=${home}`,
        'USER=user',
      ]);
      const where = await seen[0]?.run('/bin/pwd', [], { cwd: home });
      assert.deepEqual([where?.code, where?.stdout], [0, `${home}\n`]);
      const missing = await seen[0]?.run(join(home, 'no-such-program'), []);
      assert.notEqual(missing?.code, 0);
    } finally {
      delete process.env[name];
    }
  });

  describe('hands the deploy the service of the account when its installed definition runs the release link with a Node binary that is there', () => {
    for (const [name, there, put] of BINARIES) {
      if (!there) continue;
      it(`the definition names ${name}`, async () => {
        const home = homeWithService(releaseEntry, put(scratch()));
        const stub = stubLaunchd({ status: { loaded: true, running: false } });
        const mac = await deployWith(
          [],
          undefined,
          { env: { HOME: home, PATH: '/usr/bin:/bin' } },
          stub.launchd,
        );
        assert.equal(mac.code, EXIT.ok);
        assert.deepEqual(mac.err, []);
        const service = mac.seen[0]?.service;
        assert.ok(service);
        assert.deepEqual(stub.calls, [], 'the service is asked nothing before the deploy asks');
        assert.equal(await service.loaded(), true);
        await service.stop();
        await service.start();
        assert.deepEqual(stub.calls, [
          { method: 'status', home, argument: 'slack-agent-bridge' },
          { method: 'stop', home, argument: 'slack-agent-bridge' },
          { method: 'start', home, argument: 'slack-agent-bridge' },
        ]);

        const unloaded = await deployWith(
          [],
          undefined,
          { env: { HOME: home, PATH: '/usr/bin:/bin' } },
          stubLaunchd().launchd,
        );
        assert.equal(await unloaded.seen[0]?.service?.loaded(), false);
      });
    }
  });

  it('hands the deploy, with the service, what service start says about a start that left the service loaded without a daemon: the same two lines, and nothing about any other failure', async () => {
    const home = homeWithService(releaseEntry);
    withRelease(home);
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    /** A launchd that keeps the service loaded and runs nothing, whatever it is asked. No launchctl is started. */
    const stuck: Wiring['launchd'] = (home) =>
      createLaunchdService({
        run: async (_command, args) => ({
          code: 0,
          stdout: args[0] === 'print' ? 'state = spawn scheduled\nlast exit code = 78: EX_CONFIG\n' : '',
          stderr: '',
        }),
        uid: 501,
        home,
        sleep: async () => {},
      });

    const started = await runReal(['service', 'start'], testWiring({ launchd: stuck, daemon: noDaemon }), {
      env,
    });
    assert.equal(started.code, EXIT.failed);
    assert.deepEqual(started.err, [
      '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
      'doctor로 원인을 확인해 주세요.',
    ]);

    const { seen } = await deployWith([], undefined, { env }, stuck);
    const service = seen[0]?.service;
    assert.ok(service);
    const refusal: unknown = await service.start().then(
      () => assert.fail('the start is to fail'),
      (error: unknown) => error,
    );
    assert.ok(refusal instanceof LaunchdError);
    assert.deepEqual(service.startFailure?.(refusal), started.err, 'the lines of service start, as they are');

    const others: readonly unknown[] = [
      new LaunchdError(MARKER, 'print', 1),
      new LaunchdError(MARKER, 'print'),
      new LaunchdError(MARKER, 'bootstrap', 0),
      new LaunchdError(MARKER, 'bootout', 0),
      new LaunchdError(MARKER, 'plist'),
      Object.assign(new Error(MARKER), { name: 'LaunchdError', verb: 'print', code: 0 }),
      new Error(MARKER),
      MARKER,
      undefined,
    ];
    for (const other of others) {
      assert.equal(service.startFailure?.(other), undefined, String(other));
    }
  });

  describe('hands the deploy no service, and asks the service manager nothing, where no definition runs the release link', () => {
    const without: readonly (readonly [string, () => string, NodeJS.Platform])[] = [
      ['no service was ever installed', () => scratch(), 'darwin'],
      [
        'what is in the place of the definition is none an install writes',
        () => {
          const home = scratch();
          const file = plistPath(home, DEFAULT_SERVICE_LABEL);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, '<plist version="1.0"><dict><key>Label</key></dict></plist>');
          return home;
        },
        'darwin',
      ],
      [
        'the platform has no launchd, whatever lies in the home directory',
        () => homeWithService(releaseEntry),
        'linux',
      ],
      [
        'the platform has no launchd, also where what lies there names a Node binary that is gone',
        () => homeWithService(releaseEntry, join(scratch(), 'node')),
        'linux',
      ],
    ];
    for (const [name, arrange, platform] of without) {
      it(name, async () => {
        const home = arrange();
        const { code, seen, err } = await deployWith(
          [],
          undefined,
          { platform, env: { HOME: home, PATH: '/usr/bin:/bin' } },
          () => assert.fail('the service manager is not to be asked'),
        );
        assert.equal(code, EXIT.ok);
        assert.deepEqual(err, []);
        assert.equal(seen.length, 1);
        assert.equal(Object.hasOwn(seen[0] ?? {}, 'service'), false);
      });
    }
  });

  /** The way out of a refusal over the installed service where nothing was ever deployed. */
  const UNINSTALL_FIRST = 'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.';

  describe('refuses when the installed service runs a working copy: says so and how to change that, exits with 1 and touches nothing', () => {
    const REFUSAL = '서비스가 작업 사본의 코드를 실행하도록 설치되어 있어 배포하지 않았습니다.';
    const INSTALL = 'service install을 실행해 현재 릴리스로 실행하게 바꾼 뒤 다시 배포해 주세요.';
    const elsewhere: readonly (readonly [string, (home: string) => string, boolean, string])[] = [
      [
        'it was installed with --dev, and there is a release it could run',
        () => join(programRoot(), 'src', 'cli.ts'),
        true,
        INSTALL,
      ],
      [
        'it was installed with --dev, and nothing was ever deployed: an install would be refused',
        () => join(programRoot(), 'src', 'cli.ts'),
        false,
        UNINSTALL_FIRST,
      ],
      [
        'it runs the directory of one release, not the link a deploy switches',
        (home) => join(bridgePaths(home).installDir, 'releases', SHA, 'src', 'cli.ts'),
        true,
        INSTALL,
      ],
      [
        'it runs another file below the release link',
        (home) => join(bridgePaths(home).installDir, 'current', 'src', 'daemon.ts'),
        true,
        INSTALL,
      ],
      ['it runs the release link of another home directory', () => releaseEntry('/home/user'), true, INSTALL],
    ];
    for (const [name, entryOf, released, hint] of elsewhere) {
      it(name, async () => {
        const home = homeWithService(entryOf);
        if (released) withRelease(home);
        const before = everythingBelow(home);
        const { code, seen, loads, out, err } = await deployWith(
          ['--force', '--no-ci-check'],
          undefined,
          { root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
          () => assert.fail('the service is not to be asked, let alone stopped'),
        );

        assert.equal(code, EXIT.failed);
        assert.deepEqual(err, [REFUSAL, hint]);
        assert.deepEqual(out, []);
        assert.deepEqual(seen, [], 'nothing is deployed');
        assert.equal(loads(), 0, 'the deploy is not even loaded');
        assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
        for (const line of err) assert.match(line, HANGUL);
        assert.match(hint, /service install/);
      });
    }

    it('says that, and nothing of the binary, where the definition also names a Node binary that is gone', async () => {
      const home = homeWithService(() => join(programRoot(), 'src', 'cli.ts'), join(scratch(), 'node'));
      withRelease(home);
      const { code, seen, err } = await deployWith(
        [],
        undefined,
        { root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
        () => assert.fail('the service is not to be asked, let alone stopped'),
      );
      assert.equal(code, EXIT.failed);
      assert.deepEqual(err, [REFUSAL, INSTALL]);
      assert.deepEqual(seen, [], 'nothing is deployed');
    });
  });

  describe('refuses when the installed service names a Node binary that is not there as a program: says so and how to change that, exits with 1 and touches nothing', () => {
    const REFUSAL = '서비스 정의에 적힌 Node 실행 파일이 없어 배포하지 않았습니다.';
    const INSTALL_AGAIN = 'service install을 다시 실행한 뒤 배포해 주세요.';
    for (const [name, there, put] of BINARIES) {
      if (there) continue;
      for (const released of [true, false]) {
        const state = released
          ? 'there is a release an install could run'
          : 'nothing was ever deployed: an install would be refused';
        it(`the definition names ${name}, and ${state}`, async () => {
          const home = homeWithService(releaseEntry, put(scratch()));
          if (released) withRelease(home);
          const before = everythingBelow(home);
          const { code, seen, loads, out, err } = await deployWith(
            ['--force', '--no-ci-check'],
            undefined,
            { root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
            () => assert.fail('the service is not to be asked, let alone stopped'),
          );

          assert.equal(code, EXIT.failed);
          assert.deepEqual(err, [REFUSAL, released ? INSTALL_AGAIN : UNINSTALL_FIRST]);
          assert.deepEqual(out, []);
          assert.deepEqual(seen, [], 'nothing is deployed');
          assert.equal(loads(), 0, 'the deploy is not even loaded');
          assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
          for (const line of err) assert.match(line, HANGUL);
          assert.match(err[1] ?? '', /service install/);
        });
      }
    }

    it('deploys again once the binary of the definition is there', async () => {
      const node = join(scratch(), 'node');
      const home = homeWithService(releaseEntry, node);
      const env = { HOME: home, PATH: '/usr/bin:/bin' };
      const refused = await deployWith([], undefined, { env }, () =>
        assert.fail('the service is not to be asked'),
      );
      assert.deepEqual([refused.code, refused.err[0], refused.seen], [EXIT.failed, REFUSAL, []]);

      fileAt(node, 0o755);
      const deployed = await deployWith([], undefined, { env });
      assert.deepEqual([deployed.code, deployed.err], [EXIT.ok, []]);
      assert.ok(deployed.seen[0]?.service, 'the deploy is handed the service');
    });
  });

  describe('holds the signals that would end it for as long as the deploy says', () => {
    const NOT_INTERRUPTED = '서비스를 멈추고 다시 시작하는 사이에는 배포를 중단할 수 없습니다.';
    const HELD = ['SIGHUP', 'SIGINT', 'SIGTERM'];

    /**
     * Run `deploy` on a process of the test's own. The deploy does `during` with what it was
     * given; `err` is what the command had said on the error output up to any moment.
     */
    const holding = async (
      during: (deps: DeployDeps, signals: EventEmitter, err: readonly string[]) => void | Promise<void>,
      printError?: (line: string) => void,
    ) => {
      const signals = new EventEmitter();
      const err: string[] = [];
      const run = await runReal(
        ['deploy'],
        testWiring({
          signals,
          modules: {
            deploy: async () => ({
              async deploy(deps) {
                await during(deps, signals, err);
                return { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true };
              },
            }),
          },
        }),
        {
          platform: 'linux',
          printError:
            printError ??
            ((line) => {
              err.push(line);
            }),
        },
      );
      return { ...run, signals, err };
    };
    const held = (signals: EventEmitter): string[] => signals.eventNames().map(String).sort();

    it('takes SIGINT, SIGHUP and SIGTERM from the process while it holds: the first says one line, the others nothing', async () => {
      const { code, signals, err, out } = await holding((deps, of, said) => {
        assert.deepEqual(held(of), [], 'nothing is held before the deploy asks');
        const letGo = deps.hold();
        assert.deepEqual(held(of), HELD);
        for (const name of HELD) assert.equal(of.listenerCount(name), 1, name);
        assert.deepEqual(said, [], 'holding alone says nothing');

        of.emit('SIGINT', 'SIGINT', 2);
        assert.deepEqual(said, [NOT_INTERRUPTED]);
        of.emit('SIGTERM', 'SIGTERM', 15);
        of.emit('SIGHUP', 'SIGHUP', 1);
        of.emit('SIGINT', 'SIGINT', 2);
        assert.deepEqual(said, [NOT_INTERRUPTED], 'it is said once');

        letGo();
        assert.deepEqual(held(of), [], 'afterwards nothing of it is left on the process');
      });
      assert.equal(code, EXIT.ok);
      assert.deepEqual(err, [NOT_INTERRUPTED]);
      assert.deepEqual(out, []);
      assert.deepEqual(held(signals), []);
      assert.match(NOT_INTERRUPTED, HANGUL);
    });

    for (const first of HELD) {
      it(`says the line whichever signal comes first: ${first}`, async () => {
        const { err } = await holding((deps, of) => {
          const letGo = deps.hold();
          of.emit(first, first);
          letGo();
        });
        assert.deepEqual(err, [NOT_INTERRUPTED]);
      });
    }

    it('says nothing when no signal arrives, and is not in the way of one that arrives before or after', async () => {
      const { err, signals } = await holding((deps, of) => {
        of.emit('SIGINT', 'SIGINT', 2);
        deps.hold()();
        of.emit('SIGTERM', 'SIGTERM', 15);
      });
      assert.deepEqual(err, []);
      assert.deepEqual(held(signals), []);
    });

    it('holds once for holds that overlap, until the last of them is let go; letting go twice lets go once', async () => {
      const { err } = await holding((deps, of) => {
        const first = deps.hold();
        const second = deps.hold();
        for (const name of HELD) assert.equal(of.listenerCount(name), 1, name);
        first();
        first();
        assert.deepEqual(held(of), HELD, 'the second hold is still out');
        of.emit('SIGTERM', 'SIGTERM', 15);
        second();
        assert.deepEqual(held(of), []);
        second();
        first();
        assert.deepEqual(held(of), []);
      });
      assert.deepEqual(err, [NOT_INTERRUPTED]);
    });

    it('says the line anew for a hold that begins after the one before it was let go', async () => {
      const { err } = await holding((deps, of) => {
        const first = deps.hold();
        of.emit('SIGINT', 'SIGINT', 2);
        of.emit('SIGINT', 'SIGINT', 2);
        first();
        const second = deps.hold();
        of.emit('SIGHUP', 'SIGHUP', 1);
        of.emit('SIGHUP', 'SIGHUP', 1);
        second();
      });
      assert.deepEqual(err, [NOT_INTERRUPTED, NOT_INTERRUPTED]);
    });

    it('holds although the line cannot be said', async () => {
      const { code, signals } = await holding(
        (deps, of) => {
          deps.hold();
          assert.doesNotThrow(() => of.emit('SIGINT', 'SIGINT', 2));
          assert.deepEqual(held(of), HELD);
        },
        () => {
          throw new Error(MARKER);
        },
      );
      assert.equal(code, EXIT.ok);
      assert.deepEqual(held(signals), []);
    });

    describe('lets go of what the deploy still holds once the deploy is over', () => {
      it('a deploy that resolves without letting go', async () => {
        let letGo: (() => void) | undefined;
        const { code, signals } = await holding((deps) => {
          deps.hold();
          letGo = deps.hold();
        });
        assert.equal(code, EXIT.ok);
        assert.deepEqual(held(signals), [], 'the signals act as before');
        assert.doesNotThrow(() => letGo?.());
        assert.deepEqual(held(signals), []);
      });

      it('a deploy that throws', async () => {
        const { code, signals, err } = await holding((deps) => {
          deps.hold();
          throw new RangeError(MARKER);
        });
        assert.equal(code, EXIT.failed);
        assert.deepEqual(held(signals), []);
        assert.deepEqual(err, ['명령을 끝내지 못했습니다 (RangeError).']);
      });
    });
  });

  describe('exits with 0 only when the commit was deployed', () => {
    const results: readonly (readonly [DeployResult, number])[] = [
      [{ outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true }, EXIT.ok],
      [{ outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: false }, EXIT.ok],
      [{ outcome: 'refused', reason: 'dirty' }, EXIT.failed],
      [{ outcome: 'refused', reason: 'ci' }, EXIT.failed],
      [{ outcome: 'refused', reason: 'doctor' }, EXIT.failed],
      [{ outcome: 'rolled_back', sha: SHA, healthy: true }, EXIT.failed],
      [{ outcome: 'rolled_back', sha: SHA, healthy: false }, EXIT.failed],
      [{ outcome: 'failed', reason: 'release' }, EXIT.failed],
      [{ outcome: 'failed', reason: 'unhealthy' }, EXIT.failed],
    ];
    for (const [result, code] of results) {
      it(JSON.stringify(result), async () => {
        assert.equal((await deployWith([], result)).code, code);
      });
    }
  });

  it('does not deploy without a usable HOME and PATH', async () => {
    for (const [env, words] of [
      [{ PATH: '/usr/bin' }, /^HOME /],
      [{ HOME: '/home/user', PATH: '' }, /^PATH /],
    ] as const) {
      const { code, err, seen } = await deployWith([], undefined, { env });
      assert.equal(code, EXIT.failed);
      assert.match(err[0] ?? '', words);
      assert.deepEqual(seen, []);
    }
  });
});

describe('a service whose definition runs a file that is not there', { timeout: 30_000 }, () => {
  /** How the first line of each of the two commands ends. */
  const NOT_DONE = {
    start: '서비스를 시작하지 않았습니다.',
    restart: '서비스를 다시 시작하지 않았습니다.',
  } as const;
  /** A launchd nobody may ask: nothing can run from such a definition. */
  const notAsked: Wiring['launchd'] = () =>
    assert.fail('launchd is not to be asked, let alone to start anything');
  const env = (home: string) => ({ HOME: home, PATH: '/usr/bin:/bin' });

  for (const action of ['start', 'restart'] as const) {
    it(`service ${action}: the release link without a current release is left alone, and the deploy that makes one is named`, async () => {
      const home = homeWithService(releaseEntry);
      const before = everythingBelow(home);
      const { code, out, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
        env: env(home),
      });
      assert.deepEqual(
        [code, out, err],
        [
          EXIT.failed,
          [],
          [`서비스가 실행할 현재 릴리스가 없어 ${NOT_DONE[action]}`, 'deploy로 릴리스를 만들어 주세요.'],
        ],
      );
      assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
    });

    it(`service ${action}: a working copy that is gone is left alone, and an install is named`, async () => {
      const home = homeWithService(() => join(scratch(), 'gone', 'src', 'cli.ts'));
      withRelease(home);
      const before = everythingBelow(home);
      const { code, out, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
        env: env(home),
      });
      assert.deepEqual(
        [code, out, err],
        [
          EXIT.failed,
          [],
          [
            `서비스 정의에 적힌 프로그램 파일이 없어 ${NOT_DONE[action]}`,
            'service install을 다시 실행해 주세요.',
          ],
        ],
      );
      assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
    });

    it(`service ${action}: a working copy that is gone on a machine without a release is told the way out a deploy names there, for an install would be refused`, async () => {
      const home = homeWithService(() => join(scratch(), 'gone', 'src', 'cli.ts'));
      const before = everythingBelow(home);
      const { code, out, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
        env: env(home),
      });
      assert.deepEqual(
        [code, out, err],
        [
          EXIT.failed,
          [],
          [
            `서비스 정의에 적힌 프로그램 파일이 없어 ${NOT_DONE[action]}`,
            'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.',
          ],
        ],
      );
      assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');

      // What the line names where there is a release is refused here, and so is a deploy,
      // which names the same way out.
      const install = await runReal(['service', 'install'], testWiring({ launchd: notAsked }), {
        root: programRoot(),
        env: env(home),
      });
      assert.equal(install.code, EXIT.failed);
      const deploy = await runReal(['deploy'], testWiring({ launchd: notAsked }), {
        root: programRoot(),
        env: env(home),
      });
      assert.deepEqual([deploy.code, deploy.err[1]], [EXIT.failed, err[1]]);
    });

    it(`service ${action}: a directory in the place of the file counts as no file`, async () => {
      const home = homeWithService(releaseEntry);
      withRelease(home);
      const entry = releaseEntry(home);
      rmSync(entry);
      mkdirSync(entry);
      const { code, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
        env: env(home),
      });
      assert.deepEqual(
        [code, err],
        [
          EXIT.failed,
          [`서비스가 실행할 현재 릴리스가 없어 ${NOT_DONE[action]}`, 'deploy로 릴리스를 만들어 주세요.'],
        ],
      );
    });

    it(`service ${action}: the Node binary is looked at first, and its way out is the one that is named`, async () => {
      const home = homeWithService(releaseEntry, join(scratch(), 'node'));
      const { code, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
        env: env(home),
      });
      assert.equal(code, EXIT.failed);
      assert.equal(err[0], `서비스 정의에 적힌 Node 실행 파일이 없어 ${NOT_DONE[action]}`);
    });
  }

  it('does not keep a deploy from making the release that is missing', async () => {
    const home = homeWithService(releaseEntry);
    let deploys = 0;
    const { code } = await runReal(
      ['deploy'],
      testWiring({
        launchd: stubLaunchd().launchd,
        modules: {
          deploy: async () => ({
            async deploy() {
              deploys += 1;
              return { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true };
            },
          }),
        },
      }),
      { env: env(home) },
    );
    assert.deepEqual([code, deploys], [EXIT.ok, 1]);
  });
});

describe('a service whose definition names a Node binary that is not there', { timeout: 30_000 }, () => {
  /** What each of the two commands of the service says that it did not do. */
  const NOT_DONE = {
    start: '서비스 정의에 적힌 Node 실행 파일이 없어 서비스를 시작하지 않았습니다.',
    restart: '서비스 정의에 적힌 Node 실행 파일이 없어 서비스를 다시 시작하지 않았습니다.',
  } as const;
  const INSTALL_AGAIN = 'service install을 다시 실행해 주세요.';
  /** The way out where nothing was ever deployed: an install would be refused. */
  const UNINSTALL_FIRST = 'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.';
  /** A launchd nobody may ask: such a service is loaded, unloaded and restarted by no command. */
  const notAsked: Wiring['launchd'] = () =>
    assert.fail('launchd is not to be asked, let alone to start anything');

  describe('is left alone by service start and service restart: they say so and the way out, exit with 1 and ask launchd nothing', () => {
    for (const action of ['start', 'restart'] as const) {
      for (const [name, there, put] of BINARIES) {
        if (there) continue;
        for (const released of [true, false]) {
          const state = released
            ? 'there is a release an install could run'
            : 'nothing was ever deployed: an install would be refused';
          it(`service ${action}: the definition names ${name}, and ${state}`, async () => {
            const home = homeWithService(releaseEntry, put(scratch()));
            if (released) withRelease(home);
            const before = everythingBelow(home);
            const { code, out, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
              env: { HOME: home, PATH: '/usr/bin:/bin' },
            });

            assert.equal(code, EXIT.failed);
            assert.deepEqual(err, [NOT_DONE[action], released ? INSTALL_AGAIN : UNINSTALL_FIRST]);
            assert.deepEqual(out, []);
            assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
            for (const line of err) assert.match(line, HANGUL);
            assert.match(err[1] ?? '', /service install/);
          });
        }
      }

      it(`service ${action}: also where the definition runs a working copy, which a deploy refuses for that`, async () => {
        const home = homeWithService(() => join(programRoot(), 'src', 'cli.ts'), join(scratch(), 'node'));
        withRelease(home);
        const { code, out, err } = await runReal(['service', action], testWiring({ launchd: notAsked }), {
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });
        assert.deepEqual([code, out, err], [EXIT.failed, [], [NOT_DONE[action], INSTALL_AGAIN]]);
      });
    }
  });

  describe('is the only one they leave alone: any other service is started and restarted as ever', () => {
    const asked = (stub: ReturnType<typeof stubLaunchd>): string[] => stub.calls.map((call) => call.method);
    const homes: readonly (readonly [string, () => string])[] = [
      ...BINARIES.filter(([, there]) => there).map(
        ([name, , put]) =>
          [
            `the definition names ${name}`,
            () => {
              const home = homeWithService(releaseEntry, put(scratch()));
              withRelease(home);
              return home;
            },
          ] as const,
      ),
      ['no service was ever installed', () => scratch()],
      [
        'what is in the place of the definition is none an install writes',
        () => {
          const home = scratch();
          const file = plistPath(home, DEFAULT_SERVICE_LABEL);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, '<plist version="1.0"><dict><key>Label</key></dict></plist>');
          return home;
        },
      ],
    ];
    for (const [name, arrange] of homes) {
      it(name, async () => {
        const env = { HOME: arrange(), PATH: '/usr/bin:/bin' };
        const starting = stubLaunchd();
        const started = await runReal(
          ['service', 'start'],
          testWiring({ launchd: starting.launchd, daemon: noDaemon }),
          {
            env,
          },
        );
        assert.deepEqual([started.code, started.out, started.err], [EXIT.ok, ['서비스를 시작했습니다.'], []]);
        assert.deepEqual(asked(starting), ['status', 'start']);

        const restarting = stubLaunchd();
        const restarted = await runReal(
          ['service', 'restart'],
          testWiring({ launchd: restarting.launchd, daemon: noDaemon }),
          {
            env,
          },
        );
        assert.deepEqual(
          [restarted.code, restarted.out, restarted.err],
          [EXIT.ok, ['서비스를 다시 시작했습니다.'], []],
        );
        assert.deepEqual(asked(restarting), ['restart']);
      });
    }
  });

  it('is judged alike by deploy, service start and service restart: they refuse for the same binaries, with the same words about the binary', async () => {
    const lines: readonly (readonly [keyof Commands, ...string[]])[] = [
      ['deploy'],
      ['service', 'start'],
      ['service', 'restart'],
    ];
    for (const [name, there, put] of BINARIES) {
      const home = homeWithService(releaseEntry, put(scratch()));
      withRelease(home);
      const stub = stubLaunchd({ status: { loaded: true, running: true } });
      const wiring = testWiring({
        launchd: stub.launchd,
        daemon: noDaemon,
        modules: {
          deploy: async () => ({
            deploy: async () => ({ outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true }),
          }),
        },
      });
      for (const line of lines) {
        const { code, err } = await runReal(line, wiring, { env: { HOME: home, PATH: '/usr/bin:/bin' } });
        const command = `${line.join(' ')}, where the definition names ${name}`;
        assert.equal(code, there ? EXIT.ok : EXIT.failed, command);
        assert.equal(err.length, there ? 0 : 2, command);
        if (there) continue;
        assert.match(err[0] ?? '', /^서비스 정의에 적힌 Node 실행 파일이 없어 [^.]+ 않았습니다\.$/, command);
        assert.match(err[1] ?? '', /^service install을 다시 실행/, command);
      }
      if (!there) assert.deepEqual(stub.calls, [], `${name}: none of the three asks launchd anything`);
    }
  });
});

// ----------------------------------------------------------------------------- the service on Linux

/** A home directory with a current release in it, as a deploy leaves it. */
const releasedHome = (): string => {
  const home = scratch();
  withRelease(home);
  return home;
};

/**
 * A home directory whose service is installed in the user manager of systemd to run `entry`,
 * with the unit an install writes. The Node binary it names is a program of the test's own
 * unless the test names another, and the home directory a new one unless the test has one.
 */
const homeWithUnit = (
  entryOf: (home: string) => string,
  node: string = fileAt(join(scratch(), 'node'), 0o755),
  home: string = scratch(),
): string => {
  const entry = entryOf(home);
  const file = unitPath(home, DEFAULT_SERVICE_LABEL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    systemdUnit({
      label: DEFAULT_SERVICE_LABEL,
      node,
      entry,
      args: ['run'],
      workingDirectory: dirname(dirname(entry)),
      home,
      path: '/usr/bin:/bin',
      outputDir: join(bridgePaths(home).stateDir, 'logs'),
    }),
  );
  return home;
};

/** launchd, which no command asks on Linux. */
const noLaunchd: Wiring['launchd'] = () => assert.fail('launchd is not to be asked on Linux');

/** The wiring of a command on Linux: the user manager of the test, and no launchd. */
const linuxWiring = (systemd: Wiring['systemd'], parts: Parameters<typeof testWiring>[0] = {}): Wiring =>
  testWiring({ launchd: noLaunchd, systemd, ...parts });

/** What `systemctl show` prints for a service, state by state. */
const SHOWS = {
  running: 'ActiveState=active\nSubState=running\nMainPID=4242\nExecMainCode=0\nExecMainStatus=0\n',
  'between two starts':
    'ActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainCode=1\nExecMainStatus=78\n',
  'on its way out': 'ActiveState=deactivating\nSubState=stop-sigterm\nMainPID=4242\n',
  gone: 'ActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainCode=0\nExecMainStatus=0\n',
} as const;

/** What a stand-in for systemctl and loginctl answers, by the verb of systemctl or the name of the other program. */
type SystemctlAnswers = Partial<Record<string, Partial<ProgramResult>>>;

/**
 * The systemd adapter over a stand-in for systemctl and loginctl: no real one is started. A verb
 * the test does not name succeeds, `show` says that the service is gone, and logind says that
 * the account lingers. `asked` holds the verbs that are no look at the service.
 */
const systemdOver = (answers: SystemctlAnswers): { systemd: Wiring['systemd']; asked: string[] } => {
  const asked: string[] = [];
  const systemd: Wiring['systemd'] = (home, runtimeDir) =>
    createSystemdService({
      run: async (command, args) => {
        const verb = command === 'systemctl' ? (args[1] ?? '') : command;
        if (verb !== 'show') asked.push(verb);
        const said = verb === 'show' ? SHOWS.gone : verb === 'loginctl' ? 'Linger=yes\n' : '';
        return { code: 0, stdout: said, stderr: '', ...answers[verb] };
      },
      uid: 4321,
      home,
      runtimeDir,
      sleep: async () => {},
    });
  return { systemd, asked };
};

describe('service on Linux', { timeout: 30_000 }, () => {
  const LINUX = { platform: 'linux' } as const;
  const WAITS = `데몬이 멈추기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;
  const WAITS_FOR_SERVICE = `데몬이 실행되거나 서비스가 내려가기를 기다립니다 (길면 ${STOP_WAIT_MS / 1000}초쯤).`;
  const NOT_STARTED = [
    '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
    'doctor로 원인을 확인해 주세요.',
  ];
  const NOT_INSTALLED = [
    '서비스가 설치되어 있지 않아 시작하지 못했습니다.',
    '먼저 service install을 실행해 주세요.',
  ];
  /** The line about a user manager that cannot be reached, for the account of the test's wiring. */
  const UNREACHABLE =
    '이 계정의 systemd 사용자 관리자에 연결하지 못했습니다. 이 계정으로 직접 로그인한 세션이 없고(su나 sudo로 들어온 셸은 세션이 아닙니다) lingering이 꺼져 있으면 그렇습니다. 이 계정으로 직접 로그인하거나 다음 명령을 실행한 뒤 다시 실행해 주세요: sudo loginctl enable-linger 4321';
  const RUNNING: ServiceStatus = { loaded: true, running: true, pid: 4242 };

  /** What the user manager and logind were asked, in order. */
  const asked = (stub: ReturnType<typeof stubSystemd>): string[] => stub.calls.map((call) => call.method);

  /** Every form of the command, and what the service manager is asked for it when nothing is in the way. */
  const ACTIONS: readonly (readonly [readonly string[], readonly string[]])[] = [
    [
      ['install', '--dev'],
      ['status', 'install'],
    ],
    [['uninstall'], ['status', 'uninstall']],
    [['stop'], ['status', 'stop']],
    [['start'], ['status', 'start']],
    [['restart'], ['restart']],
    [['status'], ['status']],
  ];

  it('install: asks whether the service is loaded, then installs `run` from the current release in the user manager of systemd, with the definition launchd gets on macOS', async () => {
    const home = releasedHome();
    const { installDir, stateDir } = bridgePaths(home);
    const env = {
      HOME: home,
      PATH: ':/opt/node/bin:relative:/usr/bin:/opt/node/bin:./x:/bin:',
      LANG: 'C.UTF-8',
      [MARKER]: MARKER,
    };
    const stub = stubSystemd();
    const result = await runReal(['service', 'install'], linuxWiring(stub.systemd, { daemon: noDaemon }), {
      ...LINUX,
      root: programRoot(),
      env,
    });

    assert.equal(result.code, EXIT.ok);
    const spec: ServiceSpec = {
      label: 'slack-agent-bridge',
      node: '/opt/node/bin/node',
      entry: join(installDir, 'current', 'src', 'cli.ts'),
      args: ['run'],
      workingDirectory: join(installDir, 'current'),
      home,
      path: '/opt/node/bin:/usr/bin:/bin',
      lang: 'C.UTF-8',
      outputDir: join(stateDir, 'logs'),
    };
    assert.deepEqual(stub.calls, [
      { method: 'status', home, argument: 'slack-agent-bridge' },
      { method: 'install', home, argument: spec },
      { method: 'lingering', home, argument: undefined },
    ]);
    assert.deepEqual(result.out, ['서비스를 설치했습니다.', '현재 릴리스로 실행합니다.']);
    assert.deepEqual(result.err, []);

    // The same command on macOS hands launchd the very same definition.
    const mac = stubLaunchd();
    await runReal(['service', 'install'], testWiring({ launchd: mac.launchd, daemon: noDaemon }), {
      root: programRoot(),
      env,
    });
    assert.deepEqual(mac.calls.at(-1)?.argument, spec);
  });

  it('install: refuses when there is no current release, and asks the user manager nothing', async () => {
    const stub = stubSystemd();
    const result = await runReal(['service', 'install'], linuxWiring(stub.systemd), {
      ...LINUX,
      root: programRoot(),
      env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
    });
    assert.equal(result.code, EXIT.failed);
    assert.deepEqual(stub.calls, []);
    assert.deepEqual(stub.runtimeDirs, [], 'the service is not even asked for');
    assert.deepEqual(result.err, [
      '현재 릴리스가 없어 서비스를 설치하지 않았습니다.',
      '먼저 deploy를 실행하세요. 시험해 보려면 service install --dev를 쓸 수 있습니다.',
    ]);
  });

  describe('does and says what the command does and says on macOS, whatever the service manager answers', () => {
    const statuses: readonly ServiceStatus[] = [
      RUNNING,
      { loaded: true, running: true },
      { loaded: true, running: false },
      { loaded: true, running: false, pid: 4242 },
      { loaded: true, running: false, lastExitCode: 78 },
      { loaded: false },
    ];
    for (const [action, methods] of ACTIONS) {
      for (const status of statuses) {
        it(`service ${action.join(' ')} when the service says ${JSON.stringify(status)}`, async () => {
          const fields = { root: programRoot(), env: { HOME: scratch(), PATH: '/usr/bin:/bin' } };
          const mac = stubLaunchd({ status });
          const onMac = await runReal(
            ['service', ...action],
            testWiring({ launchd: mac.launchd, daemon: noDaemon }),
            fields,
          );
          const linux = stubSystemd({ status });
          const onLinux = await runReal(
            ['service', ...action],
            linuxWiring(linux.systemd, { daemon: noDaemon }),
            {
              ...fields,
              ...LINUX,
            },
          );

          assert.deepEqual([onLinux.code, onLinux.out, onLinux.err], [onMac.code, onMac.out, onMac.err]);
          // An install goes on to look at lingering, which launchd does not have.
          assert.deepEqual(
            linux.calls.filter((call) => call.method !== 'lingering'),
            mac.calls,
            'the user manager is asked what launchd is asked, in that order',
          );
          assert.deepEqual(asked(linux).slice(0, methods.length), methods);
          for (const line of [...onLinux.out, ...onLinux.err]) assert.match(line, HANGUL);
        });
      }
    }
  });

  describe('says that it waits before it asks the user manager for what takes a wait, and at no other time', () => {
    const dev = ['서비스를 설치했습니다.', '이 디렉터리의 코드로 실행합니다.'];
    const cases: readonly (readonly [readonly string[], ServiceStatus, readonly string[]])[] = [
      [['install', '--dev'], RUNNING, [WAITS, ...dev]],
      [['install', '--dev'], { loaded: true, running: false }, [WAITS, ...dev]],
      [['install', '--dev'], { loaded: false }, dev],
      [['uninstall'], RUNNING, [WAITS, '서비스를 제거했습니다.']],
      [['uninstall'], { loaded: false }, ['서비스를 제거했습니다.']],
      [['stop'], RUNNING, [WAITS, '서비스를 멈췄습니다.']],
      [['stop'], { loaded: false }, ['서비스가 올라와 있지 않습니다.']],
      [['start'], RUNNING, ['서비스가 이미 올라와 있습니다.']],
      [['start'], { loaded: false }, ['서비스를 시작했습니다.']],
      [['start'], { loaded: true, running: false }, [WAITS_FOR_SERVICE, '서비스를 시작했습니다.']],
      [['restart'], RUNNING, ['서비스를 다시 시작했습니다.']],
    ];
    for (const [action, status, lines] of cases) {
      it(`service ${action.join(' ')} when the service says ${JSON.stringify(status)}`, async () => {
        const [method] = action;
        const out: string[] = [];
        /** What had been said at the moment the user manager was asked to act. */
        let saidBefore: string[] | undefined;
        const stub = stubSystemd({
          status,
          onCall(called) {
            if (called === method) saidBefore = [...out];
          },
        });
        const result = await runReal(
          ['service', ...action],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
            print: (line) => {
              out.push(line);
            },
          },
        );
        assert.equal(result.code, EXIT.ok);
        assert.deepEqual(out, lines);
        const waits = lines.filter((line) => line === WAITS || line === WAITS_FOR_SERVICE);
        assert.deepEqual(saidBefore, waits, 'the line stands before the wait begins, not after it');
      });
    }
  });

  describe('start, through the adapter: takes only a service that is loaded and running for one that is up', () => {
    type Look = keyof typeof SHOWS;
    /** The adapter over a systemctl whose `show` answers with `looks` in order, the last one from then on; once started, the service runs. */
    const startOver = async (looks: readonly Look[], home: string) => {
      let looked = 0;
      let started = false;
      const acts: string[] = [];
      const systemd: Wiring['systemd'] = (ofHome, runtimeDir) =>
        createSystemdService({
          run: async (_command, args) => {
            const verb = args[1] ?? '';
            if (verb !== 'show') {
              acts.push(verb);
              started = started || verb === 'start';
              return { code: 0, stdout: '', stderr: '' };
            }
            const look = started ? 'running' : (looks[Math.min(looked, looks.length - 1)] ?? 'gone');
            looked += 1;
            return { code: 0, stdout: SHOWS[look], stderr: '' };
          },
          uid: 4321,
          home: ofHome,
          runtimeDir,
          sleep: async () => {},
        });
      const result = await runReal(['service', 'start'], linuxWiring(systemd, { daemon: noDaemon }), {
        ...LINUX,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
      });
      return { ...result, acts };
    };
    /** A home directory with a unit in the place where an install writes it. */
    const homeWithDefinition = (): string => {
      const home = scratch();
      const file = unitPath(home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '[Service]\n');
      return home;
    };

    it('waits for a service systemd is still stopping, starts it once it is gone and says that it started it', async () => {
      const { code, out, err, acts } = await startOver(
        ['on its way out', 'on its way out', 'gone'],
        homeWithDefinition(),
      );
      assert.deepEqual([code, out, err], [EXIT.ok, [WAITS_FOR_SERVICE, '서비스를 시작했습니다.'], []]);
      assert.deepEqual(acts, ['daemon-reload', 'start']);
    });

    it('starts nothing where systemd starts the daemon again by itself during the wait', async () => {
      const { code, out, err, acts } = await startOver(
        ['between two starts', 'between two starts', 'running'],
        homeWithDefinition(),
      );
      assert.deepEqual([code, out, err], [EXIT.ok, [WAITS_FOR_SERVICE, '서비스를 시작했습니다.'], []]);
      assert.deepEqual(acts, []);
    });

    for (const look of ['between two starts', 'on its way out'] as const) {
      it(`says that the service is loaded without a daemon, and names doctor, when the service stays ${look} for the whole wait`, async () => {
        const { code, out, err, acts } = await startOver([look], homeWithDefinition());
        assert.deepEqual([code, out, err], [EXIT.failed, [WAITS_FOR_SERVICE], NOT_STARTED]);
        assert.deepEqual(acts, [], 'systemd was asked to start nothing, and to stop nothing');
      });
    }

    it('says that the service is not installed where there is no unit', async () => {
      const { code, out, err, acts } = await startOver(['gone'], scratch());
      assert.deepEqual([code, out, err], [EXIT.failed, [], NOT_INSTALLED]);
      assert.deepEqual(acts, []);
    });

    it('says that a service that runs is up already, and one that is gone was started, without a wait', async () => {
      const up = await startOver(['running'], homeWithDefinition());
      assert.deepEqual(
        [up.code, up.out, up.err, up.acts],
        [EXIT.ok, ['서비스가 이미 올라와 있습니다.'], [], []],
      );
      const gone = await startOver(['gone'], homeWithDefinition());
      assert.deepEqual(
        [gone.code, gone.out, gone.err, gone.acts],
        [EXIT.ok, ['서비스를 시작했습니다.'], [], ['daemon-reload', 'start']],
      );
    });
  });

  describe('names what the systemd adapter itself reports as failed: the verb with its exit code, or the definition', () => {
    const LOADED = { stdout: SHOWS.running };
    /** A unit in the place where an install writes it. */
    const installed = (home: string): void => {
      const file = unitPath(home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '[Service]\n');
    };
    /** A file where the directory of the units should be: the system refuses to write one. */
    const noPlaceForIt = (home: string): void => writeFileSync(join(home, '.config'), '');

    type Case = {
      action: readonly string[];
      answers: SystemctlAnswers;
      out?: readonly string[];
      err: readonly string[];
      arrange?: (home: string) => void;
      path?: string;
    };
    const cases: readonly Case[] = [
      {
        action: ['status'],
        answers: { show: { code: 1 } },
        err: ['서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).'],
      },
      {
        action: ['status'],
        answers: { show: { stdout: 'no state in this answer\n' } },
        err: ['서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 ?).'],
      },
      {
        action: ['restart'],
        answers: { restart: { code: 5 } },
        err: [
          '서비스를 다시 시작하지 못했습니다 (systemctl restart 종료 코드 5).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      },
      {
        action: ['install', '--dev'],
        answers: { 'daemon-reload': { code: 1 } },
        err: ['서비스를 설치하지 못했습니다 (systemctl daemon-reload 종료 코드 1).'],
      },
      {
        action: ['install', '--dev'],
        answers: { enable: { code: 1 } },
        err: ['서비스를 설치하지 못했습니다 (systemctl enable 종료 코드 1).'],
      },
      {
        action: ['install', '--dev'],
        answers: { start: { code: 3 } },
        err: ['서비스를 설치하지 못했습니다 (systemctl start 종료 코드 3).'],
      },
      {
        action: ['install', '--dev'],
        answers: { show: LOADED, restart: { code: 1 } },
        out: [WAITS],
        err: ['서비스를 설치하지 못했습니다 (systemctl restart 종료 코드 1).'],
      },
      {
        action: ['install', '--dev'],
        answers: { show: { code: 1 } },
        err: ['서비스를 설치하지 못했습니다 (systemctl show 종료 코드 1).'],
      },
      {
        action: ['install', '--dev'],
        answers: {},
        err: ['서비스를 설치하지 못했습니다 (서비스 정의 파일, ENOTDIR).'],
        arrange: noPlaceForIt,
      },
      {
        action: ['install', '--dev'],
        answers: {},
        err: ['서비스를 설치하지 못했습니다 (서비스 정의에 쓸 수 없는 값).'],
        // An entry of the PATH with a tab in it: a value no definition may hold.
        path: `/usr/bin:/opt/a${String.fromCharCode(9)}b`,
      },
      {
        action: ['uninstall'],
        answers: { show: LOADED, stop: { code: 5 } },
        out: [WAITS],
        err: ['서비스를 제거하지 못했습니다 (systemctl stop 종료 코드 5).'],
      },
      {
        action: ['uninstall'],
        answers: { disable: { code: 1 } },
        err: ['서비스를 제거하지 못했습니다 (systemctl disable 종료 코드 1).'],
        arrange: installed,
      },
      {
        action: ['stop'],
        answers: { show: LOADED, stop: { code: 1 } },
        out: [WAITS],
        err: ['서비스를 멈추지 못했습니다 (systemctl stop 종료 코드 1).'],
      },
      {
        action: ['stop'],
        answers: { show: { code: 1 } },
        err: ['서비스를 멈추지 못했습니다 (systemctl show 종료 코드 1).'],
      },
      {
        action: ['start'],
        answers: { start: { code: 1 } },
        err: ['서비스를 시작하지 못했습니다 (systemctl start 종료 코드 1).'],
        arrange: installed,
      },
      {
        action: ['start'],
        answers: { 'daemon-reload': { code: 1 } },
        err: ['서비스를 시작하지 못했습니다 (systemctl daemon-reload 종료 코드 1).'],
        arrange: installed,
      },
      { action: ['start'], answers: {}, err: NOT_INSTALLED },
    ];
    for (const { action, answers, out = [], err, arrange = () => {}, path = '/usr/bin:/bin' } of cases) {
      it(`service ${action.join(' ')}: ${err[0]}`, async () => {
        const home = scratch();
        arrange(home);
        const result = await runReal(
          ['service', ...action],
          linuxWiring(systemdOver(answers).systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: home, PATH: path },
          },
        );
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, err);
        assert.deepEqual(result.out, out);
        for (const line of [...result.err, ...result.out]) assert.match(line, HANGUL);
      });
    }
  });

  describe('reads what failed from the fields of the error of the adapter, never from its message', () => {
    /** An error of the system, as the file system throws it. */
    const refused = (code: string): Error =>
      Object.assign(new Error(`${code}: refused, open '/home/user/${MARKER}'`), { code });
    const INSTALL = ['install', '--dev'] as const;
    const cases: readonly (readonly [readonly string[], SystemdMethod, unknown, readonly string[]])[] = [
      [
        INSTALL,
        'install',
        new SystemdError(`a message that says something else ${MARKER}`, 'enable', 1),
        ['서비스를 설치하지 못했습니다 (systemctl enable 종료 코드 1).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(`${MARKER} (systemctl start exited with 9)`, 'restart', 5),
        ['서비스를 설치하지 못했습니다 (systemctl restart 종료 코드 5).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'daemon-reload', -1),
        ['서비스를 설치하지 못했습니다 (systemctl daemon-reload 종료 코드 -1).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'show'),
        ['서비스를 설치하지 못했습니다 (systemctl show 종료 코드 ?).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'unit', undefined, { cause: refused('EACCES') }),
        ['서비스를 설치하지 못했습니다 (서비스 정의 파일, EACCES).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'unit', undefined, { cause: new RangeError(MARKER) }),
        ['서비스를 설치하지 못했습니다 (서비스 정의 파일, RangeError).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(`PATH must not hold control characters ${MARKER}`, 'unit'),
        ['서비스를 설치하지 못했습니다 (서비스 정의에 쓸 수 없는 값).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, MARKER as 'show', 5),
        ['서비스를 설치하지 못했습니다 (SystemdError).'],
      ],
      // Each adapter names its failures in its own words: a verb of the other one is none.
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'bootstrap' as 'show', 5),
        ['서비스를 설치하지 못했습니다 (SystemdError).'],
      ],
      [
        INSTALL,
        'install',
        new SystemdError(MARKER, 'plist' as 'unit'),
        ['서비스를 설치하지 못했습니다 (SystemdError).'],
      ],
      [
        INSTALL,
        'install',
        new LaunchdError(MARKER, 'enable' as 'print', 1),
        ['서비스를 설치하지 못했습니다 (LaunchdError).'],
      ],
      [
        INSTALL,
        'install',
        new LaunchdError(MARKER, 'unit' as 'plist'),
        ['서비스를 설치하지 못했습니다 (LaunchdError).'],
      ],
      [
        INSTALL,
        'install',
        new Error('systemd did not enable the service (systemctl enable exited with 1)'),
        ['서비스를 설치하지 못했습니다 (Error).'],
      ],
      [
        INSTALL,
        'install',
        Object.assign(new Error(`a message ${MARKER}`), { name: 'SystemdError', verb: 'enable', code: 1 }),
        ['서비스를 설치하지 못했습니다 (SystemdError).'],
      ],
      [INSTALL, 'install', refused('EACCES'), ['서비스를 설치하지 못했습니다 (Error, EACCES).']],
      [
        INSTALL,
        'status',
        new SystemdError(MARKER, 'show', 1),
        ['서비스를 설치하지 못했습니다 (systemctl show 종료 코드 1).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        new SystemdError(MARKER, 'stop', 5),
        ['서비스를 제거하지 못했습니다 (systemctl stop 종료 코드 5).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        new SystemdError(MARKER, 'disable', 1),
        ['서비스를 제거하지 못했습니다 (systemctl disable 종료 코드 1).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        new SystemdError(MARKER, 'unit', undefined, { cause: refused('EPERM') }),
        ['서비스를 제거하지 못했습니다 (서비스 정의 파일, EPERM).'],
      ],
      [
        ['restart'],
        'restart',
        new SystemdError(MARKER, 'restart', 5),
        [
          '서비스를 다시 시작하지 못했습니다 (systemctl restart 종료 코드 5).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      ],
      [
        ['stop'],
        'stop',
        new SystemdError(MARKER, 'stop', 1),
        ['서비스를 멈추지 못했습니다 (systemctl stop 종료 코드 1).'],
      ],
      [['stop'], 'stop', new TypeError(MARKER), ['서비스를 멈추지 못했습니다 (TypeError).']],
      [
        ['start'],
        'start',
        new SystemdError(MARKER, 'start', 1),
        ['서비스를 시작하지 못했습니다 (systemctl start 종료 코드 1).'],
      ],
      [['start'], 'start', new SystemdError(`not the words of the adapter ${MARKER}`, 'unit'), NOT_INSTALLED],
      // The word launchd has for its definition is none of systemd.
      [
        ['start'],
        'start',
        new SystemdError(MARKER, 'plist' as 'unit'),
        ['서비스를 시작하지 못했습니다 (SystemdError).'],
      ],
      [
        ['start'],
        'start',
        new Error('the service is not installed'),
        ['서비스를 시작하지 못했습니다 (Error).'],
      ],
      [
        // What `start` alone reports: systemd answered, and the service stayed loaded without running.
        ['start'],
        'start',
        new SystemdError(`not the words of the adapter ${MARKER}`, 'show', 0),
        NOT_STARTED,
      ],
      [
        ['start'],
        'start',
        new SystemdError(MARKER, 'print' as 'show', 0),
        ['서비스를 시작하지 못했습니다 (SystemdError).'],
      ],
      [
        ['start'],
        'start',
        Object.assign(new Error(`a message ${MARKER}`), { name: 'SystemdError', verb: 'show', code: 0 }),
        ['서비스를 시작하지 못했습니다 (SystemdError).'],
      ],
      [
        ['stop'],
        'stop',
        new SystemdError(MARKER, 'show', 0),
        ['서비스를 멈추지 못했습니다 (systemctl show 종료 코드 0).'],
      ],
      [
        ['status'],
        'status',
        new SystemdError(MARKER, 'show', 1),
        ['서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).'],
      ],
      [['status'], 'status', new TypeError(MARKER), ['서비스 상태를 확인하지 못했습니다 (TypeError).']],
      [['status'], 'status', MARKER, ['서비스 상태를 확인하지 못했습니다 (string).']],
    ];
    for (const [action, method, error, lines] of cases) {
      it(`service ${action.join(' ')}, when ${method} fails: ${lines[0]}`, async () => {
        const stub = stubSystemd({ fail: { [method]: error } });
        const result = await runReal(
          ['service', ...action],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, lines);
        assert.deepEqual(result.out, []);
        assert.equal(result.err.join('\n').includes(MARKER), false);
        assert.equal(asked(stub).at(-1), method, 'nothing is asked of the service after a failure');
      });
    }
  });

  describe('says a user manager that cannot be reached in one line of its own, with its usual cause and what to do', () => {
    /** Every form of the command, and each thing it asks the user manager that can find it out of reach. */
    const asks: readonly (readonly [
      readonly string[],
      SystemdMethod,
      'show' | 'stop' | 'start' | 'restart' | 'enable',
    ])[] = [
      [['install', '--dev'], 'status', 'show'],
      [['install', '--dev'], 'install', 'enable'],
      [['uninstall'], 'status', 'show'],
      [['uninstall'], 'uninstall', 'stop'],
      [['stop'], 'status', 'show'],
      [['stop'], 'stop', 'stop'],
      [['start'], 'status', 'show'],
      [['start'], 'start', 'start'],
      [['restart'], 'restart', 'restart'],
      [['status'], 'status', 'show'],
    ];
    for (const [action, method, verb] of asks) {
      it(`service ${action.join(' ')}, when ${method} finds it out of reach`, async () => {
        const error = new SystemdError(`a message that says something else ${MARKER}`, verb, 1, {
          unreachable: true,
        });
        const stub = stubSystemd({ fail: { [method]: error } });
        const result = await runReal(
          ['service', ...action],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        assert.deepEqual([result.code, result.out, result.err], [EXIT.failed, [], [UNREACHABLE]]);
        assert.equal(asked(stub).at(-1), method, 'nothing more is asked of it');
      });
    }

    it('says so for every form of the command where systemctl itself cannot connect', async () => {
      const said: readonly string[] = [
        'Failed to connect to bus: No such file or directory\n',
        'Failed to connect to user scope bus via local transport: No medium found\n',
      ];
      for (const stderr of said) {
        const out = { code: 1, stderr };
        const everything = {
          show: out,
          restart: out,
          stop: out,
          start: out,
          enable: out,
          'daemon-reload': out,
        };
        for (const [action] of ACTIONS) {
          const { systemd, asked: acts } = systemdOver(everything);
          const result = await runReal(['service', ...action], linuxWiring(systemd, { daemon: noDaemon }), {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          });
          const command = `service ${action.join(' ')}`;
          assert.deepEqual([result.code, result.out, result.err], [EXIT.failed, [], [UNREACHABLE]], command);
          assert.deepEqual(acts, action[0] === 'restart' ? ['restart'] : [], command);
        }
      }
    });

    it('is one line of Korean that names the command to run for the account of this program, at its end', async () => {
      assert.match(UNREACHABLE, HANGUL);
      assert.equal(/[\n\r]/.test(UNREACHABLE), false);
      assert.match(UNREACHABLE, /su나 sudo/);
      const error = new SystemdError(MARKER, 'show', 1, { unreachable: true });
      const stub = stubSystemd({ fail: { status: error } });
      const result = await runReal(['service', 'status'], linuxWiring(stub.systemd, { uid: 1000 }), {
        ...LINUX,
        env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
      });
      assert.deepEqual(result.err, [UNREACHABLE.replace(/4321$/, '1000')]);
      assert.match(result.err[0] ?? '', /: sudo loginctl enable-linger 1000$/);
    });

    it('reads that from the field of the error of the systemd adapter, never from a message', async () => {
      const others: readonly (readonly [unknown, string])[] = [
        [
          new SystemdError('Failed to connect to bus: No such file or directory', 'show', 1),
          '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).',
        ],
        [
          new SystemdError(MARKER, 'show', 1, { unreachable: 'yes' as never }),
          '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).',
        ],
        // Only a plain yes in the field says so.
        [
          Object.assign(new SystemdError(MARKER, 'show', 1), { unreachable: 'yes' }),
          '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).',
        ],
        [
          Object.assign(new Error(MARKER), {
            name: 'SystemdError',
            verb: 'show',
            code: 1,
            unreachable: true,
          }),
          '서비스 상태를 확인하지 못했습니다 (SystemdError).',
        ],
        [
          Object.assign(new LaunchdError(MARKER, 'print', 1), { unreachable: true }),
          '서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 1).',
        ],
        [
          new Error('the user manager of the account could not be reached'),
          '서비스 상태를 확인하지 못했습니다 (Error).',
        ],
      ];
      for (const [error, line] of others) {
        const stub = stubSystemd({ fail: { status: error } });
        const result = await runReal(['service', 'status'], linuxWiring(stub.systemd), {
          ...LINUX,
          env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
        });
        assert.deepEqual(result.err, [line]);
      }
    });
  });

  describe('on a machine without systemd: says in one line that there is none to register the bridge with and how the bridge is run by hand, and exits with 1', () => {
    const NO_SYSTEMD =
      '이 머신에는 브리지를 서비스로 등록할 systemd가 없습니다. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.';
    /** What a runner answers for a program that is not there: nothing was started. */
    const NOT_THERE = { code: 127, stdout: '', stderr: '' };
    /** A machine on which neither systemctl nor loginctl is there. */
    const WITHOUT_SYSTEMD: SystemctlAnswers = {
      show: NOT_THERE,
      'daemon-reload': NOT_THERE,
      enable: NOT_THERE,
      disable: NOT_THERE,
      start: NOT_THERE,
      stop: NOT_THERE,
      restart: NOT_THERE,
      'reset-failed': NOT_THERE,
      loginctl: NOT_THERE,
    };
    /** Every form of the command. */
    const FORMS: readonly (readonly string[])[] = [
      ['install'],
      ['install', '--dev'],
      ['uninstall'],
      ['restart'],
      ['stop'],
      ['start'],
      ['status'],
    ];

    for (const action of FORMS) {
      it(`service ${action.join(' ')}, where systemctl cannot be started at all`, async () => {
        const home = releasedHome();
        const before = everythingBelow(home);
        const { systemd, asked: acts } = systemdOver(WITHOUT_SYSTEMD);
        const result = await runReal(['service', ...action], linuxWiring(systemd, { daemon: noDaemon }), {
          ...LINUX,
          root: programRoot(),
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });

        assert.deepEqual([result.code, result.out, result.err], [EXIT.failed, [], [NO_SYSTEMD]]);
        // The first thing the form asks finds it out, and nothing is asked after that.
        assert.deepEqual(acts, action[0] === 'restart' ? ['restart'] : []);
        assert.equal(existsSync(unitPath(home, DEFAULT_SERVICE_LABEL)), false, 'no unit was installed');
        // Nothing is left behind either: no directory for a unit or for the output of a daemon.
        assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
      });
    }

    it('says so beside a bridge that was started by hand as well, which is how the bridge runs on such a machine: nobody is told to stop it', async () => {
      for (const action of [['install'], ['install', '--dev'], ['start'], ['restart']]) {
        const { systemd } = systemdOver(WITHOUT_SYSTEMD);
        const result = await runReal(
          ['service', ...action],
          linuxWiring(systemd, { daemon: async () => 4242 }),
          { ...LINUX, root: programRoot(), env: { HOME: releasedHome(), PATH: '/usr/bin:/bin' } },
        );
        assert.deepEqual(
          [result.code, result.out, result.err],
          [EXIT.failed, [], [NO_SYSTEMD]],
          action.join(' '),
        );
      }
    });

    it('is one line of Korean that names the command, and no exit code of systemctl', () => {
      assert.match(NO_SYSTEMD, HANGUL);
      assert.equal(/[\n\r]/.test(NO_SYSTEMD), false);
      assert.equal(NO_SYSTEMD.includes('node src/cli.ts run'), true);
      assert.equal(/종료 코드|systemctl|127/.test(NO_SYSTEMD), false);
    });

    describe('says so whatever the form was about to ask the user manager', () => {
      /** Every form of the command, and each thing it asks the user manager that can find no systemctl. */
      const asks: readonly (readonly [
        readonly string[],
        SystemdMethod,
        'show' | 'stop' | 'start' | 'restart' | 'enable' | 'daemon-reload' | 'disable',
      ])[] = [
        [['install', '--dev'], 'status', 'show'],
        [['install', '--dev'], 'install', 'daemon-reload'],
        [['install', '--dev'], 'install', 'enable'],
        [['uninstall'], 'status', 'show'],
        [['uninstall'], 'uninstall', 'disable'],
        [['stop'], 'status', 'show'],
        [['stop'], 'stop', 'stop'],
        [['start'], 'status', 'show'],
        [['start'], 'start', 'start'],
        [['restart'], 'restart', 'restart'],
        [['status'], 'status', 'show'],
      ];
      for (const [action, method, verb] of asks) {
        it(`service ${action.join(' ')}, when ${method} finds no systemctl for ${verb}`, async () => {
          const error = new SystemdError(`a message that says something else ${MARKER}`, verb, 127);
          const stub = stubSystemd({ fail: { [method]: error } });
          const result = await runReal(
            ['service', ...action],
            linuxWiring(stub.systemd, { daemon: noDaemon }),
            { ...LINUX, root: programRoot(), env: { HOME: scratch(), PATH: '/usr/bin:/bin' } },
          );
          assert.deepEqual([result.code, result.out, result.err], [EXIT.failed, [], [NO_SYSTEMD]]);
          assert.equal(asked(stub).at(-1), method, 'nothing more is asked of it');
        });
      }
    });

    it('reads that from the fields of the error of the systemd adapter, never from a message', async () => {
      const others: readonly (readonly [unknown, string])[] = [
        [
          new SystemdError('systemctl: command not found (exit 127)', 'show', 1),
          '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 1).',
        ],
        [
          new SystemdError(MARKER, 'show', 126),
          '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 126).',
        ],
        [new SystemdError(MARKER, 'show'), '서비스 상태를 확인하지 못했습니다 (systemctl show 종료 코드 ?).'],
        [
          Object.assign(new Error(MARKER), { name: 'SystemdError', verb: 'show', code: 127 }),
          '서비스 상태를 확인하지 못했습니다 (SystemdError).',
        ],
        // launchctl is no program of systemd: its exit code says nothing about one.
        [
          new LaunchdError(MARKER, 'print', 127),
          '서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 127).',
        ],
        [Object.assign(new Error(MARKER), { code: 127 }), '서비스 상태를 확인하지 못했습니다 (Error).'],
      ];
      for (const [error, line] of others) {
        const stub = stubSystemd({ fail: { status: error } });
        const result = await runReal(['service', 'status'], linuxWiring(stub.systemd), {
          ...LINUX,
          env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
        });
        assert.deepEqual([result.code, result.err], [EXIT.failed, [line]]);
      }
    });

    it('says what is decided before the user manager is asked as on every machine: an install without a release, a start from a unit whose binary is gone', async () => {
      // Nobody is asked, so no systemctl is missed: the lines are those of a machine that has one.
      const systemd: Wiring['systemd'] = () => assert.fail('the user manager is not to be asked');
      const install = await runReal(['service', 'install'], linuxWiring(systemd), {
        ...LINUX,
        root: programRoot(),
        env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
      });
      assert.deepEqual(
        [install.code, install.err],
        [
          EXIT.failed,
          [
            '현재 릴리스가 없어 서비스를 설치하지 않았습니다.',
            '먼저 deploy를 실행하세요. 시험해 보려면 service install --dev를 쓸 수 있습니다.',
          ],
        ],
      );
      const home = homeWithUnit(releaseEntry, join(scratch(), 'node'));
      const start = await runReal(['service', 'start'], linuxWiring(systemd), {
        ...LINUX,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
      });
      assert.deepEqual(
        [start.code, start.err[0]],
        [EXIT.failed, '서비스 정의에 적힌 Node 실행 파일이 없어 서비스를 시작하지 않았습니다.'],
      );
    });

    it('is a line of Linux alone: on macOS a launchctl that cannot be started is named with what it exited with', async () => {
      const home = releasedHome();
      for (const action of FORMS) {
        const launchd: Wiring['launchd'] = (ofHome) =>
          createLaunchdService({ run: async () => NOT_THERE, uid: 501, home: ofHome, sleep: async () => {} });
        const result = await runReal(['service', ...action], testWiring({ launchd, daemon: noDaemon }), {
          root: programRoot(),
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });
        const command = `service ${action.join(' ')}`;
        assert.equal(result.code, EXIT.failed, command);
        assert.deepEqual(result.out, [], command);
        assert.match(result.err[0] ?? '', /^서비스.* \(launchctl [a-z]+ 종료 코드 127\)\.$/, command);
        assert.equal(result.err.includes(NO_SYSTEMD), false, command);
      }
    });
  });

  describe('install sees to lingering, once the service is installed', () => {
    const INSTALLED = ['서비스를 설치했습니다.', '이 디렉터리의 코드로 실행합니다.'];
    const TURNED_ON = '부팅할 때 브리지가 시작되도록 이 계정의 lingering을 켰습니다.';
    const NOT_AT_BOOT =
      'lingering을 켜지 못해 브리지는 부팅할 때가 아니라 이 계정이 로그인할 때 시작하고 로그아웃하면 멈춥니다. 부팅할 때 시작하게 하려면 다음 명령을 한 번 실행해 주세요: sudo loginctl enable-linger 4321';
    const broken = (): Error => new Error(`logind broke ${MARKER}`);

    type Row = readonly [
      name: string,
      logind: Parameters<typeof stubSystemd>[0],
      said: readonly string[],
      asked: readonly string[],
    ];
    const rows: readonly Row[] = [
      ['lingering is on: nothing is asked for, and nothing said', { linger: 'on' }, [], ['lingering']],
      [
        'lingering is off and logind turns it on: one line says so',
        { linger: 'off', grants: true },
        [TURNED_ON],
        ['lingering', 'enableLinger'],
      ],
      [
        'lingering is off and logind refuses: one line says what follows, and the command to run with root',
        { linger: 'off', grants: false },
        [NOT_AT_BOOT],
        ['lingering', 'enableLinger'],
      ],
      [
        'logind does not say whether it is on, and turns it on',
        { linger: 'unknown', grants: true },
        [TURNED_ON],
        ['lingering', 'enableLinger'],
      ],
      [
        'logind does not say whether it is on, and refuses',
        { linger: 'unknown', grants: false },
        [NOT_AT_BOOT],
        ['lingering', 'enableLinger'],
      ],
      [
        'logind cannot be asked whether it is on',
        { linger: 'off', grants: true, fail: { lingering: broken() } },
        [NOT_AT_BOOT],
        ['lingering'],
      ],
      [
        'logind cannot be asked to turn it on',
        { linger: 'off', fail: { enableLinger: broken() } },
        [NOT_AT_BOOT],
        ['lingering', 'enableLinger'],
      ],
    ];
    for (const [name, logind, said, methods] of rows) {
      it(name, async () => {
        const stub = stubSystemd(logind);
        const result = await runReal(
          ['service', 'install', '--dev'],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        // The service is installed whatever logind says.
        assert.deepEqual([result.code, result.out, result.err], [EXIT.ok, [...INSTALLED, ...said], []]);
        assert.deepEqual(asked(stub), ['status', 'install', ...methods]);
        for (const line of result.out) {
          assert.match(line, HANGUL);
          assert.equal(/[\n\r]/.test(line), false, 'one line');
        }
      });
    }

    it('takes only a plain yes for lingering that is on, and for a logind that turned it on', async () => {
      for (const answer of ['yes', 1, {}, null]) {
        const stub = stubSystemd();
        const odd: Wiring['systemd'] = (home, runtimeDir) => ({
          ...stub.systemd(home, runtimeDir),
          lingering: async () => answer as never,
          enableLinger: async () => answer as never,
        });
        const result = await runReal(
          ['service', 'install', '--dev'],
          linuxWiring(odd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        assert.deepEqual(result.out, [...INSTALLED, NOT_AT_BOOT], String(answer));
      }
    });

    it('names the command for the account of this program', async () => {
      const stub = stubSystemd({ linger: 'off' });
      const result = await runReal(
        ['service', 'install', '--dev'],
        linuxWiring(stub.systemd, { uid: 1000, daemon: noDaemon }),
        { ...LINUX, root: programRoot(), env: { HOME: scratch(), PATH: '/usr/bin:/bin' } },
      );
      assert.match(result.out.at(-1) ?? '', /: sudo loginctl enable-linger 1000$/);
    });

    it('looks at lingering only after an install that succeeded', async () => {
      for (const method of ['status', 'install'] as const) {
        const stub = stubSystemd({ linger: 'off', fail: { [method]: new SystemdError(MARKER, 'show', 1) } });
        const result = await runReal(
          ['service', 'install', '--dev'],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
          },
        );
        assert.equal(result.code, EXIT.failed);
        assert.equal(asked(stub).at(-1), method);
        assert.deepEqual(result.out, []);
      }
    });

    it('is the only form of the command that looks at lingering', async () => {
      for (const [action] of ACTIONS) {
        if (action[0] === 'install') continue;
        const stub = stubSystemd({ linger: 'off', status: RUNNING });
        await runReal(['service', ...action], linuxWiring(stub.systemd, { daemon: noDaemon }), {
          ...LINUX,
          env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
        });
        const about = asked(stub).filter((method) => method === 'lingering' || method === 'enableLinger');
        assert.deepEqual(about, [], action.join(' '));
      }
    });
  });

  it('asks for the user manager with the XDG_RUNTIME_DIR of its environment as it stands, once for a command', async () => {
    const dirs: readonly (readonly [Record<string, string>, string | undefined])[] = [
      [{ XDG_RUNTIME_DIR: '/run/user/4321' }, '/run/user/4321'],
      [{ XDG_RUNTIME_DIR: 'relative/dir' }, 'relative/dir'],
      [{ XDG_RUNTIME_DIR: '' }, ''],
      [{}, undefined],
    ];
    for (const [variables, dir] of dirs) {
      for (const [action] of ACTIONS) {
        const stub = stubSystemd({ status: RUNNING });
        const result = await runReal(
          ['service', ...action],
          linuxWiring(stub.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            root: programRoot(),
            env: { HOME: scratch(), PATH: '/usr/bin:/bin', ...variables },
          },
        );
        assert.equal(result.code, EXIT.ok, action.join(' '));
        assert.deepEqual(stub.runtimeDirs, [dir], action.join(' '));
      }
    }
  });

  it('needs HOME, and PATH to install, as on macOS', async () => {
    const cases: readonly (readonly [readonly string[], Record<string, string>, RegExp])[] = [
      [['install', '--dev'], { PATH: '/usr/bin' }, /^HOME /],
      [['install', '--dev'], { HOME: '/home/user' }, /^PATH /],
      [['status'], {}, /^HOME /],
    ];
    for (const [action, env, words] of cases) {
      const stub = stubSystemd();
      const result = await runReal(['service', ...action], linuxWiring(stub.systemd), {
        ...LINUX,
        root: programRoot(),
        env,
      });
      assert.equal(result.code, EXIT.failed);
      assert.match(result.err[0] ?? '', words);
      assert.deepEqual(stub.calls, []);
    }
  });

  describe('start and restart look at the installed unit before they ask the user manager anything', () => {
    const NOT_DONE = {
      start: '서비스를 시작하지 않았습니다.',
      restart: '서비스를 다시 시작하지 않았습니다.',
    } as const;
    const INSTALL_AGAIN = 'service install을 다시 실행해 주세요.';
    const UNINSTALL_FIRST =
      'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.';
    /** A user manager nobody may ask: nothing can run from such a definition. */
    const notAsked: Wiring['systemd'] = () => assert.fail('the user manager is not to be asked');
    const env = (home: string) => ({ HOME: home, PATH: '/usr/bin:/bin' });

    for (const action of ['start', 'restart'] as const) {
      for (const [name, there, put] of BINARIES) {
        if (there) continue;
        for (const released of [true, false]) {
          it(`service ${action}: a unit that names ${name} is left alone, ${released ? 'and an install is named' : 'and the way out without a release'}`, async () => {
            const home = homeWithUnit(releaseEntry, put(scratch()));
            if (released) withRelease(home);
            const before = everythingBelow(home);
            const { code, out, err } = await runReal(['service', action], linuxWiring(notAsked), {
              ...LINUX,
              env: env(home),
            });
            assert.deepEqual(
              [code, out, err],
              [
                EXIT.failed,
                [],
                [
                  `서비스 정의에 적힌 Node 실행 파일이 없어 ${NOT_DONE[action]}`,
                  released ? INSTALL_AGAIN : UNINSTALL_FIRST,
                ],
              ],
            );
            assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
          });
        }
      }

      it(`service ${action}: the release link without a current release is left alone, and the deploy that makes one is named`, async () => {
        const home = homeWithUnit(releaseEntry);
        const { code, out, err } = await runReal(['service', action], linuxWiring(notAsked), {
          ...LINUX,
          env: env(home),
        });
        assert.deepEqual(
          [code, out, err],
          [
            EXIT.failed,
            [],
            [`서비스가 실행할 현재 릴리스가 없어 ${NOT_DONE[action]}`, 'deploy로 릴리스를 만들어 주세요.'],
          ],
        );
      });

      it(`service ${action}: a working copy that is gone is left alone, and an install is named`, async () => {
        const home = homeWithUnit(() => join(scratch(), 'gone', 'src', 'cli.ts'));
        withRelease(home);
        const { code, out, err } = await runReal(['service', action], linuxWiring(notAsked), {
          ...LINUX,
          env: env(home),
        });
        assert.deepEqual(
          [code, out, err],
          [EXIT.failed, [], [`서비스 정의에 적힌 프로그램 파일이 없어 ${NOT_DONE[action]}`, INSTALL_AGAIN]],
        );
      });
    }

    it('start and restart a service whose unit names a Node binary and an entry file that are there, and one that is not installed', async () => {
      const homes: readonly (readonly [string, () => string])[] = [
        ...BINARIES.filter(([, there]) => there).map(
          ([name, , put]) =>
            [
              `the unit names ${name}`,
              () => {
                const home = homeWithUnit(releaseEntry, put(scratch()));
                withRelease(home);
                return home;
              },
            ] as const,
        ),
        ['no service was ever installed', () => scratch()],
      ];
      for (const [name, arrange] of homes) {
        const home = arrange();
        const starting = stubSystemd();
        const started = await runReal(
          ['service', 'start'],
          linuxWiring(starting.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            env: env(home),
          },
        );
        assert.deepEqual(
          [started.code, started.out, started.err],
          [EXIT.ok, ['서비스를 시작했습니다.'], []],
          name,
        );
        assert.deepEqual(asked(starting), ['status', 'start'], name);
        const restarting = stubSystemd();
        const restarted = await runReal(
          ['service', 'restart'],
          linuxWiring(restarting.systemd, { daemon: noDaemon }),
          {
            ...LINUX,
            env: env(home),
          },
        );
        assert.equal(restarted.code, EXIT.ok, name);
        assert.deepEqual(asked(restarting), ['restart'], name);
      }
    });

    it('each platform reads the definition of its own service manager, and not the one of the other that lies in the home directory', async () => {
      const gone = join(scratch(), 'node');
      // A property list of launchd on Linux, and a unit of systemd on macOS: neither is this machine's service.
      const plistOnLinux = homeWithService(releaseEntry, gone);
      const unitOnMac = homeWithUnit(releaseEntry, gone);
      for (const action of ['start', 'restart'] as const) {
        const linux = stubSystemd();
        const onLinux = await runReal(['service', action], linuxWiring(linux.systemd, { daemon: noDaemon }), {
          ...LINUX,
          env: env(plistOnLinux),
        });
        assert.deepEqual([onLinux.code, onLinux.err], [EXIT.ok, []], action);
        const mac = stubLaunchd();
        const onMac = await runReal(
          ['service', action],
          testWiring({ launchd: mac.launchd, daemon: noDaemon }),
          {
            env: env(unitOnMac),
          },
        );
        assert.deepEqual([onMac.code, onMac.err], [EXIT.ok, []], action);
      }
      // Each is found by the platform whose service manager it belongs to.
      const linux = await runReal(['service', 'start'], linuxWiring(notAsked), {
        ...LINUX,
        env: env(unitOnMac),
      });
      assert.match(linux.err[0] ?? '', /^서비스 정의에 적힌 Node 실행 파일이 없어 /);
      const mac = await runReal(
        ['service', 'start'],
        testWiring({ launchd: () => assert.fail('launchd is not to be asked') }),
        { env: env(plistOnLinux) },
      );
      assert.match(mac.err[0] ?? '', /^서비스 정의에 적힌 Node 실행 파일이 없어 /);
    });
  });
});

// ----------------------------------------------------------------------------- a bridge that runs by hand

describe('service beside a bridge that was started by hand', { timeout: 30_000 }, () => {
  /** The process of the bridge that holds the lock of the daemon. */
  const PID = 4242;
  const STOP_IT = 'node src/cli.ts run을 실행한 곳에서 그 브리지를 멈춘 뒤 다시 실행해 주세요.';
  /** What each of the three forms says that it did not do. */
  const NOT_DONE = {
    install: '서비스를 설치하지 않았습니다.',
    start: '서비스를 시작하지 않았습니다.',
    restart: '서비스를 다시 시작하지 않았습니다.',
  } as const;
  type Held = keyof typeof NOT_DONE;
  /** The two lines of the refusal. */
  const refusal = (form: Held, pid: number = PID): string[] => [
    `직접 실행한 브리지(pid ${pid})가 실행 중이어서 ${NOT_DONE[form]}`,
    STOP_IT,
  ];

  /** The forms that have the service start a daemon: they look at the lock first. */
  const HELD: readonly (readonly [Held, ...string[]])[] = [
    ['install'],
    ['install', '--dev'],
    ['start'],
    ['restart'],
  ];
  /** The forms that start nothing: they are not held up. */
  const NOT_HELD: readonly (readonly [form: string, asks: readonly string[]])[] = [
    ['uninstall', ['status', 'uninstall']],
    ['stop', ['status', 'stop']],
    ['status', ['status']],
  ];

  /** A machine whose service manager records what it is asked. */
  type Machine = {
    /** What the service manager was asked, in order. */
    asked(): string[];
    /**
     * Runs one form of the command for the account of `home`.
     * @param daemon What the look at the lock finds; a form that looks without one fails its test.
     */
    run(
      action: readonly string[],
      home: string,
      daemon?: Wiring['daemon'],
    ): Promise<Recorded & { code: number }>;
  };
  /** What the service manager of a test answers: how the service stands, and what it fails at. */
  type Answers = { status: ServiceStatus; fail?: { status: unknown } };
  /** The two platforms, each with a service manager that answers as the test says. */
  const PLATFORMS: readonly (readonly [name: 'macOS' | 'Linux', machine: (answers: Answers) => Machine])[] = [
    [
      'macOS',
      (answers) => {
        const stub = stubLaunchd(answers);
        return {
          asked: () => stub.calls.map((call) => call.method),
          run: (action, home, daemon) =>
            runReal(
              ['service', ...action],
              testWiring({ launchd: stub.launchd, ...(daemon === undefined ? {} : { daemon }) }),
              { root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
            ),
        };
      },
    ],
    [
      'Linux',
      (answers) => {
        const stub = stubSystemd(answers);
        return {
          asked: () => stub.calls.map((call) => call.method),
          run: (action, home, daemon) =>
            runReal(
              ['service', ...action],
              linuxWiring(stub.systemd, daemon === undefined ? {} : { daemon }),
              { platform: 'linux', root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
            ),
        };
      },
    ],
  ];

  /** How a service stands that does not run the daemon of the lock. */
  const NOT_ITS_OWN: readonly (readonly [string, ServiceStatus])[] = [
    ['the service is not loaded', { loaded: false }],
    ['the service runs another process', { loaded: true, running: true, pid: 5151 }],
    [
      'the service is between two starts of a daemon that exits at once',
      { loaded: true, running: false, lastExitCode: 3 },
    ],
    ['the service is letting go of another process', { loaded: true, running: false, pid: 5151 }],
  ];
  /** How a service stands that runs the daemon of the lock, or cannot be told from one that does. */
  const ITS_OWN: readonly (readonly [string, ServiceStatus])[] = [
    ['the service runs the very daemon that holds the lock', { loaded: true, running: true, pid: PID }],
    [
      'the service is letting go of the very daemon that holds the lock',
      { loaded: true, running: false, pid: PID },
    ],
    ['the service runs a daemon and does not name its process', { loaded: true, running: true }],
  ];

  for (const [platform, machineOf] of PLATFORMS) {
    describe(`on ${platform}`, () => {
      describe('install, start and restart change nothing, say that a bridge started by hand is running, with its process id, and that it has to be stopped where it runs, and exit with 1', () => {
        for (const [form, ...options] of HELD) {
          for (const [name, status] of NOT_ITS_OWN) {
            it(`service ${[form, ...options].join(' ')}, where ${name}`, async () => {
              const home = releasedHome();
              const before = everythingBelow(home);
              const machine = machineOf({ status });
              const looks: string[] = [];

              const result = await machine.run([form, ...options], home, async (of) => {
                looks.push(of);
                return PID;
              });

              assert.deepEqual([result.code, result.out, result.err], [EXIT.failed, [], refusal(form)]);
              assert.deepEqual(looks, [home], 'the lock is looked at once, for the home of the account');
              assert.deepEqual(
                machine.asked(),
                ['status'],
                'the service manager is asked how the service stands, and nothing else',
              );
              assert.deepEqual(everythingBelow(home), before, 'nothing below the home directory was touched');
              for (const line of result.err) assert.match(line, HANGUL);
            });
          }
        }
      });

      describe('install, start and restart go on where the service runs the daemon that holds the lock', () => {
        for (const [form, ...options] of HELD) {
          for (const [name, status] of ITS_OWN) {
            it(`service ${[form, ...options].join(' ')}, where ${name}`, async () => {
              const beside = machineOf({ status });
              const alone = machineOf({ status });

              const found = await beside.run([form, ...options], releasedHome(), async () => PID);
              const none = await alone.run([form, ...options], releasedHome(), noDaemon);

              assert.deepEqual([found.code, found.out, found.err], [none.code, none.out, none.err]);
              assert.deepEqual([found.code, found.err], [EXIT.ok, []]);
              assert.deepEqual(
                beside.asked(),
                ['status', ...alone.asked()],
                'one look at the service, and then what the form asks where no daemon runs',
              );
            });
          }
        }
      });

      describe('install, start and restart go on as where no daemon runs, where the lock names none or does not let it tell', () => {
        const refused = (code: string) => (): Promise<never> =>
          Promise.reject(Object.assign(new Error(`${code}: ${MARKER}`), { code }));
        const locks: readonly (readonly [string, Wiring['daemon']])[] = [
          ['the lock was left over by a daemon that is gone', noDaemon],
          ['the account may not read the lock', refused('EACCES')],
          ['a directory is under the name of the lock', refused('EISDIR')],
          ['the look at the lock fails in a way nobody foresaw', () => Promise.reject(new TypeError(MARKER))],
          [
            'the look at the lock throws',
            () => {
              throw new RangeError(MARKER);
            },
          ],
        ];
        for (const [form, ...options] of HELD) {
          for (const [name, daemon] of locks) {
            it(`service ${[form, ...options].join(' ')}, where ${name}`, async () => {
              // A service that is not loaded: beside a daemon that was found, the form would refuse.
              const looked = machineOf({ status: { loaded: false } });
              const alone = machineOf({ status: { loaded: false } });

              const result = await looked.run([form, ...options], releasedHome(), daemon);
              const none = await alone.run([form, ...options], releasedHome(), noDaemon);

              assert.deepEqual([result.code, result.out, result.err], [none.code, none.out, none.err]);
              assert.deepEqual([result.code, result.err], [EXIT.ok, []]);
              assert.deepEqual(
                looked.asked(),
                alone.asked(),
                'the service manager is asked what it is asked as ever',
              );
              assert.equal(result.out.join('\n').includes(MARKER), false);
            });
          }
        }
      });

      it('install, start and restart go on where the service manager does not say how the service stands, and say what they find themselves', async () => {
        const failure =
          platform === 'macOS' ? new LaunchdError(MARKER, 'print', 1) : new SystemdError(MARKER, 'show', 1);
        const exit = platform === 'macOS' ? 'launchctl print 종료 코드 1' : 'systemctl show 종료 코드 1';
        const rows: readonly (readonly [readonly string[], readonly string[], readonly string[], number])[] =
          [
            [
              ['install', '--dev'],
              ['status', 'status'],
              [`서비스를 설치하지 못했습니다 (${exit}).`],
              EXIT.failed,
            ],
            [['start'], ['status', 'status'], [`서비스를 시작하지 못했습니다 (${exit}).`], EXIT.failed],
            // A restart asks nothing about the service before it restarts it.
            [['restart'], ['status', 'restart'], [], EXIT.ok],
          ];
        for (const [action, asks, err, code] of rows) {
          const machine = machineOf({ status: { loaded: false }, fail: { status: failure } });
          const result = await machine.run(action, releasedHome(), async () => PID);
          assert.deepEqual([result.code, result.err], [code, err], action.join(' '));
          assert.deepEqual(machine.asked(), asks, action.join(' '));
        }
      });

      describe('uninstall, stop and status are not held up: they do not look at the lock', () => {
        for (const [form, asks] of NOT_HELD) {
          for (const [name, status] of [...NOT_ITS_OWN, ...ITS_OWN]) {
            it(`service ${form}, where ${name}`, async () => {
              const machine = machineOf({ status });
              // Not given what the look at the lock would find: a form that looked would fail the test.
              const result = await machine.run([form], releasedHome());

              assert.deepEqual(result.err, []);
              assert.deepEqual(machine.asked(), asks);
              assert.equal(result.out.join('\n').includes('직접 실행한'), false);
            });
          }
        }
      });

      it('a form that is refused anyway is refused for that, and does not look at the lock: an install without a release, a start and a restart from a definition whose binary is gone', async () => {
        const looks: string[] = [];
        const live: Wiring['daemon'] = async (of) => {
          looks.push(of);
          return PID;
        };
        const machine = machineOf({ status: { loaded: false } });

        const install = await machine.run(['install'], scratch(), live);
        assert.deepEqual(
          [install.code, install.err[0]],
          [EXIT.failed, '현재 릴리스가 없어 서비스를 설치하지 않았습니다.'],
        );
        const gone = join(scratch(), 'node');
        const home =
          platform === 'macOS' ? homeWithService(releaseEntry, gone) : homeWithUnit(releaseEntry, gone);
        for (const form of ['start', 'restart'] as const) {
          const result = await machine.run([form], home, live);
          assert.deepEqual(
            [result.code, result.err[0]],
            [EXIT.failed, `서비스 정의에 적힌 Node 실행 파일이 없어 ${NOT_DONE[form]}`],
            form,
          );
        }
        assert.deepEqual(looks, [], 'the lock was not looked at');
        assert.deepEqual(machine.asked(), [], 'and the service manager was asked nothing');
      });

      it('a start is told of the bridge first also where no service is installed, which only the service manager can say, and that none is installed once the bridge is stopped', async () => {
        // The adapter of the platform over a service manager that knows no service, on a machine
        // without a definition: the start itself finds that nothing is installed.
        const wiringWith = (daemon: Wiring['daemon']): Wiring =>
          platform === 'macOS'
            ? testWiring({
                launchd: (home) =>
                  createLaunchdService({
                    run: async () => ({ code: 113, stdout: '', stderr: '' }),
                    uid: 501,
                    home,
                    sleep: async () => {},
                  }),
                daemon,
              })
            : linuxWiring(systemdOver({}).systemd, { daemon });
        const fields: Partial<CliIo> = {
          platform: platform === 'macOS' ? 'darwin' : 'linux',
          env: { HOME: releasedHome(), PATH: '/usr/bin:/bin' },
        };

        const beside = await runReal(
          ['service', 'start'],
          wiringWith(async () => PID),
          fields,
        );
        const stopped = await runReal(['service', 'start'], wiringWith(noDaemon), fields);

        assert.deepEqual([beside.code, beside.out, beside.err], [EXIT.failed, [], refusal('start')]);
        assert.deepEqual(
          [stopped.code, stopped.out, stopped.err],
          [
            EXIT.failed,
            [],
            ['서비스가 설치되어 있지 않아 시작하지 못했습니다.', '먼저 service install을 실행해 주세요.'],
          ],
        );
      });

      it('names the process the lock names, and none where the lock names none', async () => {
        const named: readonly (readonly [number, string])[] = [
          [1, '직접 실행한 브리지(pid 1)가 실행 중이어서 서비스를 시작하지 않았습니다.'],
          [2 ** 31 - 1, '직접 실행한 브리지(pid 2147483647)가 실행 중이어서 서비스를 시작하지 않았습니다.'],
          [Number.NaN, '직접 실행한 브리지가 실행 중이어서 서비스를 시작하지 않았습니다.'],
          [0, '직접 실행한 브리지가 실행 중이어서 서비스를 시작하지 않았습니다.'],
          [-4242, '직접 실행한 브리지가 실행 중이어서 서비스를 시작하지 않았습니다.'],
          [1.5, '직접 실행한 브리지가 실행 중이어서 서비스를 시작하지 않았습니다.'],
        ];
        for (const [pid, line] of named) {
          const machine = machineOf({ status: { loaded: false } });
          const result = await machine.run(['start'], releasedHome(), async () => pid);
          assert.deepEqual(
            [result.code, result.out, result.err],
            [EXIT.failed, [], [line, STOP_IT]],
            String(pid),
          );
        }
      });

      it('judges the lock of the account as the daemon judges it, and leaves it as it is', async () => {
        const home = releasedHome();
        const { stateDir } = bridgePaths(home);
        const lockFile = join(stateDir, LOCK_FILE);
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        const bootId = (await createProcessPort().bootId()) ?? null;
        const lockOf = (pid: number, boot: string | null = bootId): string =>
          `${JSON.stringify({ pid, bootId: boot, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
        const child = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        await new Promise<void>((resolveExit, reject) => {
          child.once('error', reject);
          child.once('exit', () => resolveExit());
        });
        assert.ok(child.pid !== undefined);
        const STARTED = [EXIT.ok, ['서비스를 시작했습니다.'], []];
        /** The lock is judged by the wiring of the real process, as `init --force` has it judged. */
        const { daemon } = processWiring();

        // The first process of the system plays the bridge that runs by hand: it exists, and it is not this process.
        const locks: readonly (readonly [string, string, readonly unknown[]])[] = [
          ['a lock of this boot whose process exists', lockOf(1), [EXIT.failed, [], refusal('start', 1)]],
          [
            'a lock that names no boot and a process that exists',
            lockOf(1, null),
            [EXIT.failed, [], refusal('start', 1)],
          ],
          ['a lock whose process is gone', lockOf(child.pid), STARTED],
          ['a lock with the id of this very process, which is no daemon', lockOf(process.pid), STARTED],
          ['a text that is no lock', 'pid=1\n', STARTED],
          // Only a machine that tells its boot can tell that a lock is of an earlier one.
          [
            'a lock of an earlier boot',
            lockOf(1, 'boot-before'),
            bootId === null ? [EXIT.failed, [], refusal('start', 1)] : STARTED,
          ],
        ];
        for (const [name, lock, outcome] of locks) {
          writeFileSync(lockFile, lock, { mode: 0o600 });
          const machine = machineOf({ status: { loaded: false } });
          const result = await machine.run(['start'], home, daemon);
          assert.deepEqual([result.code, result.out, result.err], outcome, name);
          assert.equal(readFileSync(lockFile, 'utf8'), lock, `${name}: the lock is left as it was`);
          assert.deepEqual(readdirOf(stateDir), [LOCK_FILE], `${name}: nothing is put beside it`);
        }

        // What lies under the name of the lock says nothing about a daemon: the form goes on.
        rmSync(lockFile);
        mkdirSync(lockFile, { mode: 0o700 });
        const unreadable = machineOf({ status: { loaded: false } });
        const result = await unreadable.run(['start'], home, daemon);
        assert.deepEqual([result.code, result.out, result.err], STARTED);
        assert.deepEqual(readdirOf(lockFile), []);
      });
    });
  }
});

// ----------------------------------------------------------------------------- deploy and doctor on Linux

describe('deploy on Linux', { timeout: 30_000 }, () => {
  const DEPLOYED: DeployResult = { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true };

  /** Run `deploy` on Linux with a deploy module that records what it was given. */
  const deployOnLinux = async (
    env: Record<string, string>,
    systemd: Wiring['systemd'],
    args: readonly string[] = [],
  ) => {
    const seen: DeployDeps[] = [];
    let loads = 0;
    const run = await runReal(
      ['deploy', ...args],
      linuxWiring(systemd, {
        modules: {
          deploy: async () => {
            loads += 1;
            return {
              async deploy(deps) {
                seen.push(deps);
                return DEPLOYED;
              },
            };
          },
        },
      }),
      { platform: 'linux', root: programRoot(), env },
    );
    return { ...run, seen, loads: () => loads };
  };
  const notAsked: Wiring['systemd'] = () => assert.fail('the user manager is not to be asked');

  describe('is handed the systemd service of the account when its installed unit runs the release link with a Node binary that is there', () => {
    for (const [name, there, put] of BINARIES) {
      if (!there) continue;
      it(`the unit names ${name}`, async () => {
        const home = homeWithUnit(releaseEntry, put(scratch()));
        const stub = stubSystemd({ status: { loaded: true, running: false } });
        const linux = await deployOnLinux(
          { HOME: home, PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/4321' },
          stub.systemd,
        );
        assert.equal(linux.code, EXIT.ok);
        assert.deepEqual(linux.err, []);
        const service = linux.seen[0]?.service;
        assert.ok(service);
        assert.deepEqual(stub.calls, [], 'the service is asked nothing before the deploy asks');
        assert.deepEqual(stub.runtimeDirs, ['/run/user/4321']);
        assert.equal(await service.loaded(), true);
        await service.stop();
        await service.start();
        assert.deepEqual(stub.calls, [
          { method: 'status', home, argument: 'slack-agent-bridge' },
          { method: 'stop', home, argument: 'slack-agent-bridge' },
          { method: 'start', home, argument: 'slack-agent-bridge' },
        ]);

        const unloaded = await deployOnLinux({ HOME: home, PATH: '/usr/bin:/bin' }, stubSystemd().systemd);
        assert.equal(await unloaded.seen[0]?.service?.loaded(), false);
      });
    }
  });

  it('is handed no service, and asks the user manager nothing, where no unit is installed as an install writes one', async () => {
    const without: readonly (readonly [string, () => string])[] = [
      ['no service was ever installed', () => scratch()],
      [
        'what is in the place of the unit is none an install writes',
        () => {
          const home = scratch();
          const file = unitPath(home, DEFAULT_SERVICE_LABEL);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, '[Service]\nExecStart=/usr/bin/node /srv/bridge/src/cli.ts run\n');
          return home;
        },
      ],
    ];
    for (const [name, arrange] of without) {
      const { code, seen, err } = await deployOnLinux({ HOME: arrange(), PATH: '/usr/bin:/bin' }, notAsked);
      assert.deepEqual([code, err], [EXIT.ok, []], name);
      assert.equal(Object.hasOwn(seen[0] ?? {}, 'service'), false, name);
    }
  });

  it('refuses for a unit that runs a working copy, or names a Node binary that is not there, in the words it has on macOS, and touches nothing', async () => {
    const WORKING_COPY = '서비스가 작업 사본의 코드를 실행하도록 설치되어 있어 배포하지 않았습니다.';
    const NO_NODE = '서비스 정의에 적힌 Node 실행 파일이 없어 배포하지 않았습니다.';
    const UNINSTALL_FIRST =
      'service uninstall로 서비스를 제거하고 배포한 뒤 service install을 실행해 주세요.';
    const rows: readonly (readonly [string, () => string, boolean, readonly string[]])[] = [
      [
        'installed with --dev, with a release it could run',
        () => homeWithUnit(() => join(programRoot(), 'src', 'cli.ts')),
        true,
        [WORKING_COPY, 'service install을 실행해 현재 릴리스로 실행하게 바꾼 뒤 다시 배포해 주세요.'],
      ],
      [
        'installed with --dev, and nothing was ever deployed',
        () => homeWithUnit(() => join(programRoot(), 'src', 'cli.ts')),
        false,
        [WORKING_COPY, UNINSTALL_FIRST],
      ],
      [
        'a Node binary that is gone, with a release an install could run',
        () => homeWithUnit(releaseEntry, join(scratch(), 'node')),
        true,
        [NO_NODE, 'service install을 다시 실행한 뒤 배포해 주세요.'],
      ],
      [
        'a Node binary that is gone, and nothing was ever deployed',
        () => homeWithUnit(releaseEntry, join(scratch(), 'node')),
        false,
        [NO_NODE, UNINSTALL_FIRST],
      ],
    ];
    for (const [name, arrange, released, lines] of rows) {
      const home = arrange();
      if (released) withRelease(home);
      const before = everythingBelow(home);
      const { code, seen, loads, out, err } = await deployOnLinux(
        { HOME: home, PATH: '/usr/bin:/bin' },
        notAsked,
        ['--force', '--no-ci-check'],
      );
      assert.deepEqual([code, out, err], [EXIT.failed, [], lines], name);
      assert.deepEqual(seen, [], name);
      assert.equal(loads(), 0, `${name}: the deploy is not even loaded`);
      assert.deepEqual(everythingBelow(home), before, name);
    }
  });

  it('is handed, with the service, what service start says about a start that left the service loaded without a daemon, and nothing about any other failure', async () => {
    const home = homeWithUnit(releaseEntry);
    withRelease(home);
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    /** A systemd that keeps starting a daemon that exits, whatever it is asked. */
    const stuck = systemdOver({ show: { stdout: SHOWS['between two starts'] } }).systemd;

    const started = await runReal(['service', 'start'], linuxWiring(stuck, { daemon: noDaemon }), {
      platform: 'linux',
      env,
    });
    assert.equal(started.code, EXIT.failed);
    assert.deepEqual(started.err, [
      '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
      'doctor로 원인을 확인해 주세요.',
    ]);

    const { seen } = await deployOnLinux(env, stuck);
    const service = seen[0]?.service;
    assert.ok(service);
    const refusal: unknown = await service.start().then(
      () => assert.fail('the start is to fail'),
      (error: unknown) => error,
    );
    assert.ok(refusal instanceof SystemdError);
    assert.deepEqual(service.startFailure?.(refusal), started.err, 'the lines of service start, as they are');

    const others: readonly unknown[] = [
      new SystemdError(MARKER, 'show', 1),
      new SystemdError(MARKER, 'show'),
      new SystemdError(MARKER, 'start', 0),
      new SystemdError(MARKER, 'stop', 0),
      new SystemdError(MARKER, 'unit'),
      new SystemdError(MARKER, 'print' as 'show', 0),
      Object.assign(new Error(MARKER), { name: 'SystemdError', verb: 'show', code: 0 }),
      new Error(MARKER),
      MARKER,
      undefined,
    ];
    for (const other of others) assert.equal(service.startFailure?.(other), undefined, String(other));
  });

  it('says the line about a user manager that cannot be reached once, when the deploy meets it, and passes the error on', async () => {
    const home = homeWithUnit(releaseEntry);
    const out = { code: 1, stderr: 'Failed to connect to bus: No medium found\n' };
    const { systemd } = systemdOver({ show: out, stop: out, start: out });
    const { seen, err } = await deployOnLinux({ HOME: home, PATH: '/usr/bin:/bin' }, systemd);
    const service = seen[0]?.service;
    assert.ok(service);
    assert.deepEqual(err, [], 'nothing is said before the deploy asks');

    const unreached = (error: unknown): boolean => error instanceof SystemdError && error.unreachable;
    await assert.rejects(service.loaded(), unreached);
    assert.equal(err.length, 1);
    assert.match(
      err[0] ?? '',
      /^이 계정의 systemd 사용자 관리자에 연결하지 못했습니다\. .+: sudo loginctl enable-linger 4321$/,
    );
    await assert.rejects(service.stop(), unreached);
    await assert.rejects(service.start(), unreached);
    await assert.rejects(service.loaded(), unreached);
    assert.equal(err.length, 1, 'it is said once');
  });

  it('says nothing of its own about any other failure of the service: the deploy names it', async () => {
    const home = homeWithUnit(releaseEntry);
    const stub = stubSystemd({
      fail: {
        status: new SystemdError('Failed to connect to bus', 'show', 1),
        stop: new SystemdError(MARKER, 'stop', 5),
        start: new TypeError(MARKER),
      },
    });
    const { seen, err } = await deployOnLinux({ HOME: home, PATH: '/usr/bin:/bin' }, stub.systemd);
    const service = seen[0]?.service;
    assert.ok(service);
    await assert.rejects(service.loaded(), SystemdError);
    await assert.rejects(service.stop(), SystemdError);
    await assert.rejects(service.start(), TypeError);
    assert.deepEqual(err, []);
  });
});

describe('a platform whose service manager the command line does not know', { timeout: 30_000 }, () => {
  it('hands a deploy no service and asks no service manager, whatever definitions lie in the home directory', async () => {
    for (const platform of ['freebsd', 'win32', 'aix'] as const) {
      // A property list of launchd and a unit of systemd, each as an install writes it, and each
      // with a Node binary that is gone: on its own platform the deploy would be refused.
      const gone = join(scratch(), 'node');
      const home = homeWithUnit(releaseEntry, gone, homeWithService(releaseEntry, gone));
      const seen: DeployDeps[] = [];
      const result = await runReal(
        ['deploy'],
        testWiring({
          modules: {
            deploy: async () => ({
              async deploy(deps) {
                seen.push(deps);
                return { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: false };
              },
            }),
          },
        }),
        { platform, root: programRoot(), env: { HOME: home, PATH: '/usr/bin:/bin' } },
      );
      assert.deepEqual([result.code, result.err], [EXIT.ok, []], platform);
      assert.equal(seen.length, 1, platform);
      assert.equal(Object.hasOwn(seen[0] ?? {}, 'service'), false, platform);
    }
  });
});

describe('deploy: the question to GitHub itself', { timeout: 30_000 }, () => {
  it('hands the deploy commitRuns of the adapter with the fetch of the wiring, on every platform, and asks nothing before the deploy asks', async () => {
    const answer = JSON.stringify({
      total_count: 1,
      workflow_runs: [{ head_sha: SHA, status: 'completed', conclusion: 'success', name: 'ci' }],
    });
    for (const platform of ['darwin', 'linux', 'freebsd'] as const) {
      const asked: { url: string; init: RequestInit | undefined }[] = [];
      const fetchStub = (async (input: unknown, init?: RequestInit) => {
        asked.push({ url: String(input), init });
        return new Response(answer, { status: 200 });
      }) as typeof fetch;
      const seen: DeployDeps[] = [];
      const result = await runReal(
        ['deploy'],
        testWiring({
          fetch: fetchStub,
          modules: {
            deploy: async () => ({
              async deploy(deps) {
                seen.push(deps);
                return { outcome: 'refused', reason: 'ci' };
              },
            }),
          },
        }),
        {
          platform,
          root: programRoot(),
          env: { HOME: scratch(), PATH: '/usr/bin:/bin', GH_TOKEN: MARKER, GITHUB_TOKEN: MARKER },
        },
      );
      assert.equal(result.code, EXIT.failed);
      const [deps] = seen;
      assert.ok(deps);
      assert.equal(asked.length, 0, `${platform}: nothing is asked before the deploy asks`);

      assert.deepEqual(await deps.checks('https://github.com/example/bridge.git', SHA), {
        ok: true,
        runs: [{ status: 'completed', conclusion: 'success' }],
      });
      assert.deepEqual(
        asked.map((call) => call.url),
        [`https://api.github.com/repos/example/bridge/actions/runs?head_sha=${SHA}&per_page=100&page=1`],
        platform,
      );
      const headers = { ...(asked[0]?.init?.headers as Record<string, string>) };
      assert.deepEqual(headers, {
        'user-agent': 'slack-agent-bridge',
        accept: 'application/vnd.github+json',
      });
      assert.equal(asked[0]?.init?.redirect, 'manual');
      assert.equal(asked[0]?.init?.body, undefined);

      // An address that names no repository on github.com is not asked about.
      assert.deepEqual(await deps.checks('https://example.org/example/bridge.git', SHA), {
        ok: false,
        problem: 'not_github',
      });
      assert.equal(asked.length, 1);
    }
  });

  it('tells the deploy that a program is not there with 127, which is how the deploy knows a machine without gh', async () => {
    const seen: DeployDeps[] = [];
    const home = scratch();
    await runReal(
      ['deploy'],
      testWiring({
        modules: {
          deploy: async () => ({
            async deploy(deps) {
              seen.push(deps);
              return { outcome: 'refused', reason: 'ci' };
            },
          }),
        },
      }),
      { platform: 'linux', root: programRoot(), env: { HOME: home, PATH: `${home}:/usr/bin:/bin` } },
    );
    const [deps] = seen;
    assert.ok(deps);
    // Looked for by its name on the PATH of the deploy, as `gh` is, and by its path.
    const byName = await deps.run('no-such-program-of-the-bridge', ['run', 'list'], { cwd: home });
    assert.equal(byName.code, 127);
    assert.equal((await deps.run(join(home, 'no-such-program'), [])).code, 127);
    // A program that is there and fails says so with its own exit code.
    fileAt(join(home, 'there'), 0o755);
    writeFileSync(join(home, 'there'), '#!/bin/sh\nexit 4\n');
    assert.equal((await deps.run('there', [], { cwd: home })).code, 4);
  });
});

describe('doctor on Linux', { timeout: 30_000 }, () => {
  const okReport: DoctorReport = { checks: [{ id: 'node', title: 'Node', status: 'ok' }], ok: true };

  /** Run `doctor` on a platform with a doctor module that records what it was given. */
  const depsOf = async (
    platform: NodeJS.Platform,
    wiring: Parameters<typeof testWiring>[0],
    env: Record<string, string> = { HOME: '/home/user', PATH: '/usr/bin:/bin' },
    args: readonly string[] = [],
  ): Promise<DoctorDeps> => {
    const seen: DoctorDeps[] = [];
    const result = await runReal(
      ['doctor', ...args],
      testWiring({
        ...wiring,
        modules: {
          doctor: async () => ({
            runDoctor: async (deps) => {
              seen.push(deps);
              return okReport;
            },
            formatReport: () => '✔ Node 26\n',
          }),
        },
      }),
      { platform, root: programRoot(), env },
    );
    assert.equal(result.code, EXIT.ok);
    const [deps] = seen;
    assert.ok(deps);
    return deps;
  };

  it('asks the user manager of systemd about the service of the bridge, logind about lingering, and launchd nothing', async () => {
    const stub = stubSystemd({ status: { loaded: true, running: true, pid: 4242 }, linger: 'off' });
    const deps = await depsOf(
      'linux',
      { systemd: stub.systemd, launchd: noLaunchd },
      { HOME: '/home/user', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/4321' },
    );
    assert.deepEqual(stub.calls, [], 'nothing is asked before a check asks');
    assert.deepEqual(stub.runtimeDirs, ['/run/user/4321']);
    assert.deepEqual(await deps.service?.status(), { loaded: true, running: true, pid: 4242 });
    assert.equal(await deps.service?.linger?.on(), false);
    assert.deepEqual(stub.calls, [
      { method: 'status', home: '/home/user', argument: 'slack-agent-bridge' },
      { method: 'lingering', home: '/home/user', argument: undefined },
    ]);
    // The command a hint names is the one for the account of this program.
    assert.equal(deps.service?.linger?.command, 'sudo loginctl enable-linger 4321');
    const other = await depsOf('linux', { systemd: stubSystemd().systemd, launchd: noLaunchd, uid: 1000 });
    assert.equal(other.service?.linger?.command, 'sudo loginctl enable-linger 1000');
  });

  it('passes on what logind says about lingering as it says it: on, off, or nothing', async () => {
    for (const [linger, answer] of [
      ['on', true],
      ['off', false],
      ['unknown', undefined],
    ] as const) {
      const deps = await depsOf('linux', { systemd: stubSystemd({ linger }).systemd, launchd: noLaunchd });
      assert.equal(await deps.service?.linger?.on(), answer);
    }
  });

  it('hands the checks no lingering on macOS, where launchd starts the service at boot by itself', async () => {
    const deps = await depsOf('darwin', {
      launchd: stubLaunchd().launchd,
      systemd: () => assert.fail('the user manager of systemd is not to be asked on macOS'),
    });
    assert.ok(deps.service);
    assert.deepEqual(Object.keys(deps.service), ['status']);
  });

  it('hands the checks the service with --fit as well, and asks nothing of it', async () => {
    const stub = stubSystemd();
    const deps = await depsOf('linux', { systemd: stub.systemd, launchd: noLaunchd }, undefined, ['--fit']);
    assert.equal(deps.fit, true);
    assert.ok(deps.service?.linger);
    assert.deepEqual(stub.calls, []);
  });

  /** What the checks themselves say of the service and of its start at boot, run by the command as it is. */
  const saidOfService = async (
    home: string,
    systemd: Wiring['systemd'],
  ): Promise<{ service: string[]; boot: string[]; daemon: string[] }> => {
    const wiring = linuxWiring(systemd, {
      sandbox: async () => ({ ok: true }),
      agentVersion: () => ({ pinned: '2.1.0', reported: async () => '2.1.0' }),
      modules: { doctor: () => import('../../src/doctor.ts') },
    });
    const { out } = await runReal(['doctor', '--offline'], wiring, {
      platform: 'linux',
      root: programRoot(),
      env: { HOME: home, PATH: '/usr/bin:/bin' },
    });
    const rowOf = (title: string): string[] => {
      const at = out.findIndex((line) => new RegExp(`^\\S ${title}(?::|$)`).test(line));
      assert.notEqual(at, -1, out.join('\n'));
      return out.slice(at, out[at + 1]?.startsWith('  ') ? at + 2 : at + 1);
    };
    return { service: rowOf('서비스'), boot: rowOf('부팅 시 시작'), daemon: rowOf('데몬 상태') };
  };

  it('checks the service of a machine as the checks say it: the unit, the user manager and lingering', async () => {
    const node = fileAt(join(scratch(), 'node'), 0o755);
    const home = homeWithUnit(releaseEntry, node);
    withRelease(home);
    const running = stubSystemd({ status: { loaded: true, running: true, pid: 4242 }, linger: 'on' });
    assert.deepEqual(await saidOfService(home, running.systemd), {
      service: ['✔ 서비스: 실행 중 (pid 4242)'],
      boot: ['✔ 부팅 시 시작: lingering이 켜져 있어 부팅할 때 시작합니다.'],
      daemon: [
        '⚠ 데몬 상태: 데몬이 남긴 상태 기록이 없습니다.',
        '  서비스를 등록하고 시작했는지 확인해 주세요.',
      ],
    });

    // The Node binary of the unit lost its execute permission: the command line's own judgement of it.
    chmodSync(node, 0o644);
    assert.deepEqual((await saidOfService(home, running.systemd)).service, [
      '✖ 서비스: 서비스 정의에 적힌 Node 실행 파일이 없습니다.',
      '  service install을 다시 실행해 주세요.',
    ]);
    chmodSync(node, 0o755);

    const withoutLinger = stubSystemd({ status: { loaded: true, running: true, pid: 4242 }, linger: 'off' });
    assert.deepEqual((await saidOfService(home, withoutLinger.systemd)).boot, [
      '⚠ 부팅 시 시작: lingering이 꺼져 있어 브리지가 부팅할 때가 아니라 이 계정이 로그인할 때 시작하고 로그아웃하면 멈춥니다.',
      '  부팅할 때 시작하게 하려면 다음 명령을 한 번 실행해 주세요: sudo loginctl enable-linger 4321',
    ]);

    const out = { code: 1, stderr: 'Failed to connect to bus: No medium found\n' };
    assert.deepEqual((await saidOfService(home, systemdOver({ show: out }).systemd)).service, [
      '⚠ 서비스: 이 계정의 systemd 사용자 관리자에 연결하지 못해 서비스 상태를 알 수 없습니다.',
      '  이 계정으로 직접 로그인하거나(su나 sudo로 들어온 셸은 세션이 아닙니다) lingering을 켠 뒤 다시 실행해 주세요: sudo loginctl enable-linger 4321',
    ]);
  });

  it('names the order of a first installation, and the command that runs the bridge by hand, on a machine without a service', async () => {
    const said = await saidOfService(scratch(), stubSystemd({ linger: 'off' }).systemd);
    assert.deepEqual(said, {
      service: [
        '⚠ 서비스: 서비스가 등록되어 있지 않습니다.',
        '  먼저 deploy로 릴리스를 만들고, 그다음 service install로 서비스를 등록해 시작해 주세요.',
      ],
      boot: ['– 부팅 시 시작: 서비스가 설치되어 있지 않아 건너뜁니다.'],
      daemon: [
        '⚠ 데몬 상태: 데몬이 남긴 상태 기록이 없습니다.',
        '  deploy로 릴리스를 만든 다음 service install로 서비스를 등록해 시작해 주세요. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.',
      ],
    });
  });

  it('skips the service check on a Linux without systemd, where systemctl cannot be started; a systemctl that is there and fails is a check that could not be run', async () => {
    // The wiring of the process on its own runner, which looks for the two programs where there
    // are none: what it answers is what it answers on a machine that has no systemctl.
    const started: string[] = [];
    const without = processWiring((command, args, options) => {
      started.push(command);
      return runProgram(join(scratch(), command), args, options);
    });
    const said = await saidOfService(scratch(), without.systemd);
    assert.deepEqual(said, {
      service: ['– 서비스: 이 운영체제의 서비스 관리자는 아직 다루지 않습니다.'],
      boot: ['– 부팅 시 시작: 서비스가 설치되어 있지 않아 건너뜁니다.'],
      daemon: [
        '⚠ 데몬 상태: 데몬이 남긴 상태 기록이 없습니다.',
        '  deploy로 릴리스를 만든 다음 service install로 서비스를 등록해 시작해 주세요. 직접 실행하려면 node src/cli.ts run을 쓰면 됩니다.',
      ],
    });
    assert.deepEqual(started, ['systemctl'], 'the service manager was looked for, once');

    // A systemctl that is there and fails is a check that could not be run.
    const failing = await saidOfService(scratch(), systemdOver({ show: { code: 1 } }).systemd);
    assert.deepEqual(failing.service, ['✖ 서비스: 검사를 실행하지 못했습니다 (SystemdError).']);
  });
});

describe('the next steps init names', { timeout: 30_000 }, () => {
  it('are commands the command line carries out on Linux as on macOS: none says that the platform has no service', async () => {
    // The four lines of step 9 of `init`, in their order: doctor, deploy, service install, and
    // service install --dev for a try from the working copy.
    const steps: readonly (readonly [keyof Commands, ...string[]])[] = [
      ['doctor'],
      ['deploy'],
      ['service', 'install'],
      ['service', 'install', '--dev'],
    ];
    for (const platform of ['darwin', 'linux'] as const) {
      const wiring = testWiring({
        launchd: stubLaunchd().launchd,
        systemd: stubSystemd().systemd,
        daemon: noDaemon,
        signals: new EventEmitter(),
        modules: {
          doctor: async () => ({
            runDoctor: async () => ({ checks: [], ok: true }),
            formatReport: () => '\n',
          }),
          deploy: async () => ({
            deploy: async () => ({ outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: false }),
          }),
        },
      });
      const home = releasedHome();
      for (const step of steps) {
        const result = await runReal(step, wiring, {
          platform,
          root: programRoot(),
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });
        const command = `${step.join(' ')} on ${platform}`;
        assert.equal(result.code, EXIT.ok, command);
        assert.deepEqual(result.err, [], command);
      }
    }
  });
});

describe('the environment of the process', { timeout: 30_000 }, () => {
  it('is read by no command beyond HOME, PATH, TMPDIR, LANG and USER', async () => {
    const read = new Set<string>();
    const env = new Proxy<Record<string, string>>(
      { HOME: '/home/user', PATH: '/usr/bin:/bin', SLACK_BOT_TOKEN: MARKER, AWS_SECRET_ACCESS_KEY: MARKER },
      {
        get(target, key) {
          if (typeof key === 'string') read.add(key);
          return Reflect.get(target, key);
        },
        ownKeys: () => assert.fail('the environment is never listed'),
      },
    );
    const wiring = testWiring({
      launchd: stubLaunchd({ status: { loaded: true, running: true } }).launchd,
      runDaemon: async () => EXIT.ok,
      daemon: async () => undefined,
      signals: new EventEmitter(),
      terminal: () => ({ input: new PassThrough(), output: new PassThrough() }),
      cwd: () => '/started/here',
      modules: {
        doctor: async () => ({ runDoctor: async () => ({ checks: [], ok: true }), formatReport: () => '\n' }),
        slackCheck: async () => ({
          askBotToken: async () => ({ ok: false, problem: 'unreachable' }) as const,
          askAppToken: async () => ({ ok: false, problem: 'unreachable' }) as const,
        }),
        init: async () => ({
          PAIRING_CODE_DIGITS: 8,
          runInit: async () => ({ outcome: 'cancelled' }) as const,
          pairWithOwner: async () => ({ userId: 'U0000000001' }),
          importClaudeSettings: () => ({}),
        }),
        terminal: async () => ({
          createTerminalPrompter: () => ({ say() {}, ask: async () => '', close() {} }),
        }),
        project: async () => ({
          addProject: () => ({ outcome: 'done', lines: ['등록했습니다.'] }),
          listProjects: () => ({ outcome: 'done', lines: [] }),
          removeProject: () => ({ outcome: 'refused', lines: ['등록되지 않은 별칭입니다.'] }),
          renameProject: () => ({ outcome: 'done', lines: ['별칭을 바꿨습니다.'] }),
          moveProject: () => ({ outcome: 'done', lines: ['디렉터리를 바꿨습니다.'] }),
          setDefaultProject: () => ({ outcome: 'refused', lines: ['이미 기본 프로젝트입니다.'] }),
        }),
        deploy: async () => ({ deploy: async () => ({ outcome: 'refused', reason: 'dirty' }) as const }),
      },
    });
    const lines: readonly (readonly [keyof Commands, ...string[]])[] = [
      ['run'],
      ['doctor', '--live', '--fit'],
      ['init', '--force'],
      ['project', 'add', 'work/site', 'site'],
      ['project', 'list'],
      ['project', 'remove', 'site'],
      ['project', 'rename', 'site', 'web'],
      ['project', 'move', 'site', 'work/site'],
      ['project', 'default', 'site'],
      ['service', 'install', '--dev'],
      ['service', 'uninstall'],
      ['service', 'restart'],
      ['service', 'stop'],
      ['service', 'start'],
      ['service', 'status'],
      ['deploy', '--force'],
      ['version'],
    ];
    for (const line of lines) {
      const result = await runReal(line, wiring, { env, root: programRoot() });
      assert.equal(result.err.join('\n').includes(MARKER), false, line.join(' '));
      assert.equal(result.out.join('\n').includes(MARKER), false, line.join(' '));
    }
    assert.deepEqual([...read].sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR', 'USER']);
  });
});

describe('the environment of the process, on Linux', { timeout: 30_000 }, () => {
  /** An environment that notes what is read of it, and may not be listed. */
  const watched = (home: string): { env: Record<string, string>; read: Set<string> } => {
    const read = new Set<string>();
    const env = new Proxy<Record<string, string>>(
      {
        HOME: home,
        PATH: '/usr/bin:/bin',
        XDG_RUNTIME_DIR: '/run/user/4321',
        DBUS_SESSION_BUS_ADDRESS: MARKER,
        SLACK_BOT_TOKEN: MARKER,
        AWS_SECRET_ACCESS_KEY: MARKER,
        GH_TOKEN: MARKER,
      },
      {
        get(target, key) {
          if (typeof key === 'string') read.add(key);
          return Reflect.get(target, key);
        },
        ownKeys: () => assert.fail('the environment is never listed'),
      },
    );
    return { env, read };
  };

  it('is read by no command beyond the five variables and XDG_RUNTIME_DIR, which only a command that asks the user manager reads', async () => {
    const stub = stubSystemd({ status: { loaded: true, running: true } });
    const wiring = linuxWiring(stub.systemd, {
      runDaemon: async () => EXIT.ok,
      daemon: async () => undefined,
      signals: new EventEmitter(),
      terminal: () => ({ input: new PassThrough(), output: new PassThrough() }),
      cwd: () => '/started/here',
      modules: {
        doctor: async () => ({ runDoctor: async () => ({ checks: [], ok: true }), formatReport: () => '\n' }),
        slackCheck: async () => ({
          askBotToken: async () => ({ ok: false, problem: 'unreachable' }) as const,
          askAppToken: async () => ({ ok: false, problem: 'unreachable' }) as const,
        }),
        init: async () => ({
          PAIRING_CODE_DIGITS: 8,
          runInit: async () => ({ outcome: 'cancelled' }) as const,
          pairWithOwner: async () => ({ userId: 'U0000000001' }),
          importClaudeSettings: () => ({}),
        }),
        terminal: async () => ({
          createTerminalPrompter: () => ({ say() {}, ask: async () => '', close() {} }),
        }),
        project: async () => ({
          addProject: () => ({ outcome: 'done', lines: ['등록했습니다.'] }),
          listProjects: () => ({ outcome: 'done', lines: [] }),
          removeProject: () => ({ outcome: 'refused', lines: ['등록되지 않은 별칭입니다.'] }),
          renameProject: () => ({ outcome: 'done', lines: ['별칭을 바꿨습니다.'] }),
          moveProject: () => ({ outcome: 'done', lines: ['디렉터리를 바꿨습니다.'] }),
          setDefaultProject: () => ({ outcome: 'refused', lines: ['이미 기본 프로젝트입니다.'] }),
        }),
        deploy: async () => ({ deploy: async () => ({ outcome: 'refused', reason: 'dirty' }) as const }),
      },
    });
    const FIVE = ['HOME', 'LANG', 'PATH', 'TMPDIR', 'USER'];
    /** Each command line, and whether it asks the user manager of systemd for anything. */
    const lines: readonly (readonly [readonly [keyof Commands, ...string[]], boolean])[] = [
      [['run'], false],
      [['doctor', '--live', '--fit'], true],
      [['doctor', '--offline'], true],
      [['init', '--force'], false],
      [['project', 'add', 'work/site', 'site'], false],
      [['project', 'list'], false],
      [['project', 'move', 'site', 'work/site'], false],
      [['project', 'default', 'site'], false],
      [['service', 'install', '--dev'], true],
      [['service', 'uninstall'], true],
      [['service', 'restart'], true],
      [['service', 'stop'], true],
      [['service', 'start'], true],
      [['service', 'status'], true],
      // A machine without a service: the deploy has no user manager to ask.
      [['deploy', '--force'], false],
      [['version'], false],
    ];
    for (const [line, asks] of lines) {
      const { env, read } = watched('/home/user');
      const result = await runReal(line, wiring, { platform: 'linux', env, root: programRoot() });
      const command = line.join(' ');
      assert.equal(result.err.join('\n').includes(MARKER), false, command);
      assert.equal(result.out.join('\n').includes(MARKER), false, command);
      const beyond = [...read].filter((name) => !FIVE.includes(name));
      assert.deepEqual(beyond, asks ? ['XDG_RUNTIME_DIR'] : [], command);
    }

    // A deploy on a machine with a service asks the user manager, and reads where it is reached.
    const { env, read } = watched(homeWithUnit(releaseEntry));
    await runReal(['deploy'], wiring, { platform: 'linux', env, root: programRoot() });
    assert.deepEqual(
      [...read].filter((name) => !FIVE.includes(name)),
      ['XDG_RUNTIME_DIR'],
    );
  });

  it('hands XDG_RUNTIME_DIR to the user manager alone: an agent, a deploy and the daemon are given nothing of it', async () => {
    const seen: { base?: BaseEnv; deploy?: DeployDeps } = {};
    const stub = stubSystemd();
    const wiring = linuxWiring(stub.systemd, {
      runDaemon: async (options) => {
        seen.base = options.app.base;
        return EXIT.ok;
      },
      signals: new EventEmitter(),
      modules: {
        deploy: async () => ({
          async deploy(deps) {
            seen.deploy = deps;
            return { outcome: 'refused', reason: 'dirty' };
          },
        }),
      },
    });
    const env = { HOME: scratch(), PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: `/run/user/${MARKER}` };
    await runReal(['run'], wiring, { platform: 'linux', env, root: programRoot() });
    await runReal(['deploy'], wiring, { platform: 'linux', env, root: programRoot() });
    assert.equal(JSON.stringify(seen.base).includes(MARKER), false);
    const listed = await seen.deploy?.run('/usr/bin/env', []);
    assert.equal(listed?.code, 0);
    assert.equal(listed?.stdout.includes(MARKER), false);
    assert.equal(listed?.stdout.includes('XDG_RUNTIME_DIR'), false);
  });
});

// ----------------------------------------------------------------------------- the machine

describe('processExists', { timeout: 30_000 }, () => {
  const failing = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code });
  };

  describe('decides by what the system answers to a signal that does nothing', () => {
    const cases: readonly (readonly [string, (pid: number, signal: number) => unknown, boolean])[] = [
      ['the signal is delivered: the process exists', () => true, true],
      ['no such process: it is gone', failing('ESRCH'), false],
      ['not permitted: it exists and belongs to another account', failing('EPERM'), true],
      ['any other answer: it is not known to be gone', failing('EINVAL'), true],
    ];
    for (const [name, kill, expected] of cases) {
      it(name, () => {
        const asked: number[][] = [];
        const exists = processExists(4242, (pid, signal) => {
          asked.push([pid, signal]);
          return kill(pid, signal);
        });
        assert.equal(exists, expected);
        assert.deepEqual(asked, [[4242, 0]], 'the signal is 0, which is never delivered');
      });
    }
  });

  it('asks the system about no number that cannot be the id of a process', () => {
    for (const pid of [0, -1, -4242, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 2 ** 53]) {
      assert.equal(
        processExists(pid, () => assert.fail(`asked about ${pid}`)),
        false,
        String(pid),
      );
    }
    assert.equal(
      processExists(2 ** 31 - 1, () => true),
      true,
    );
  });

  it('knows this process, the first process of the system, and a process that has ended', async () => {
    assert.equal(processExists(process.pid), true);
    assert.equal(processExists(1), true);
    const child = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
    await new Promise<void>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('exit', () => resolveExit());
    });
    assert.ok(child.pid !== undefined);
    assert.equal(processExists(child.pid), false);
  });
});

describe('processHost', { timeout: 30_000 }, () => {
  const fakeProcess = () => {
    const kills: number[][] = [];
    return Object.assign(new EventEmitter(), {
      pid: 7777,
      kills,
      kill(pid: number, signal: number): boolean {
        kills.push([pid, signal]);
        if (pid === 99) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        return true;
      },
    });
  };

  it('takes signals and errors nothing caught from the process, and tells the daemon which', () => {
    const of = fakeProcess();
    const host = processHost(
      () => {},
      of,
      async () => 'boot-1',
    );
    assert.equal(host.pid, 7777);
    assert.deepEqual(of.eventNames(), [], 'nothing is watched before the daemon asks');

    const signals: string[] = [];
    host.onSignal(['SIGTERM', 'SIGINT', 'SIGHUP'], (signal) => signals.push(signal));
    assert.deepEqual(of.eventNames(), ['SIGTERM', 'SIGINT', 'SIGHUP']);
    of.emit('SIGINT', 'SIGINT', 2);
    of.emit('SIGTERM', 'SIGTERM', 15);
    of.emit('SIGHUP', 'SIGHUP', 1);
    of.emit('SIGINT', 'SIGINT', 2);
    assert.deepEqual(signals, ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGINT']);

    const errors: unknown[] = [];
    host.onUncaught((error) => errors.push(error));
    const thrown = new Error('thrown');
    const rejected = new Error('rejected');
    of.emit('uncaughtException', thrown, 'uncaughtException');
    of.emit('unhandledRejection', rejected, Promise.resolve());
    of.emit('unhandledRejection', 'a text', Promise.resolve());
    assert.deepEqual(errors, [thrown, rejected, 'a text']);
  });

  it('asks the process whether another one exists', () => {
    const of = fakeProcess();
    const host = processHost(
      () => {},
      of,
      async () => 'boot-1',
    );
    assert.equal(host.isAlive(12), true);
    assert.equal(host.isAlive(99), false);
    assert.equal(host.isAlive(0), false);
    assert.deepEqual(of.kills, [
      [12, 0],
      [99, 0],
    ]);
  });

  it('names the boot the system tells, and rejects when it tells none', async () => {
    assert.equal(
      await processHost(
        () => {},
        fakeProcess(),
        async () => 'boot-1',
      ).bootId(),
      'boot-1',
    );
    await assert.rejects(
      processHost(
        () => {},
        fakeProcess(),
        async () => undefined,
      ).bootId(),
    );
  });

  it('prints through the function it was given', () => {
    const lines: string[] = [];
    processHost(
      (line) => lines.push(line),
      fakeProcess(),
      async () => 'boot-1',
    ).print('one line');
    assert.deepEqual(lines, ['one line']);
  });

  it('calls a function once after its delay, unless it was called off first', async () => {
    const host = processHost(
      () => {},
      fakeProcess(),
      async () => 'boot-1',
    );
    const fired: string[] = [];
    host.after(1, () => fired.push('called off'))();
    const began = Date.now();
    await new Promise<void>((resolveFired) => {
      host.after(20, () => {
        fired.push('once');
        resolveFired();
      });
    });
    assert.ok(Date.now() - began >= 15, 'not before the delay');
    await new Promise((resolveLater) => setTimeout(resolveLater, 30));
    assert.deepEqual(fired, ['once']);
  });

  it('tells the boot of this machine when it is made from this process', async () => {
    const host = processHost(() => {});
    assert.equal(host.pid, process.pid);
    assert.equal(host.isAlive(process.pid), true);
    if (process.platform === 'darwin' || process.platform === 'linux') {
      assert.match(await host.bootId(), /^[\w.:-]{1,100}$/);
    }
  });
});

describe('runProgram', { timeout: 30_000 }, () => {
  const env = { PATH: '/usr/bin:/bin' };

  describe('resolves with the exit code and what the program printed', () => {
    const cases: readonly (readonly [string, string, readonly string[], number, string, string])[] = [
      ['a program that succeeds', '/bin/sh', ['-c', 'echo out; echo err >&2'], 0, 'out\n', 'err\n'],
      ['a program that fails', '/bin/sh', ['-c', 'echo before; exit 7'], 7, 'before\n', ''],
      ['a program that does not exist', '/no/such/program', [], 127, '', ''],
    ];
    for (const [name, command, args, code, stdout, stderr] of cases) {
      it(name, async () => {
        assert.deepEqual(await runProgram(command, args, { env }), { code, stdout, stderr });
      });
    }
  });

  describe('answers with a failure and the name of the signal for a program that a signal from elsewhere ended', () => {
    for (const [flag, signal] of [
      ['INT', 'SIGINT'],
      ['HUP', 'SIGHUP'],
      ['TERM', 'SIGTERM'],
      ['KILL', 'SIGKILL'],
    ] as const) {
      it(signal, async () => {
        const result = await runProgram('/bin/sh', ['-c', `echo before; kill -${flag} $$`], { env });
        assert.deepEqual(result, { code: 1, stdout: 'before\n', stderr: '', signal });
      });
    }
  });

  it('passes the arguments as they are, not through a shell', async () => {
    const result = await runProgram('/bin/echo', ['$HOME', ';', 'ls', '*', '`id`', 'a b'], { env });
    assert.deepEqual(result, { code: 0, stdout: '$HOME ; ls * `id` a b\n', stderr: '' });
  });

  it('gives the program exactly the environment it is given', async () => {
    const name = 'BRIDGE_CLI_TEST_VARIABLE';
    process.env[name] = MARKER;
    try {
      const result = await runProgram('/usr/bin/env', [], { env: { PATH: '/usr/bin:/bin', ONE: '1' } });
      assert.deepEqual(linesOf(result.stdout).sort(), ['ONE=1', 'PATH=/usr/bin:/bin']);
    } finally {
      delete process.env[name];
    }
  });

  it('runs the program in the directory it is given', async () => {
    const dir = scratch();
    assert.deepEqual(await runProgram('/bin/pwd', [], { env, cwd: dir }), {
      code: 0,
      stdout: `${dir}\n`,
      stderr: '',
    });
  });

  it('gives the program no input: one that reads its input to the end does not wait for ever', async () => {
    const began = Date.now();
    assert.deepEqual(await runProgram('/bin/cat', [], { env, timeoutMs: 5000 }), {
      code: 0,
      stdout: '',
      stderr: '',
    });
    assert.ok(Date.now() - began < 4000, 'it ended by itself, not at its time limit');
  });

  it('kills a program that is over its time and does not listen when it is asked to end', async () => {
    const began = Date.now();
    // The time is long enough for the program to stop listening before it is up.
    const result = await runProgram('/bin/sh', ['-c', 'trap "" TERM; exec /bin/sleep 5'], {
      env,
      timeoutMs: 500,
    });
    assert.equal(result.code, 1, 'it did not run to its end and pass for a program that worked');
    assert.ok(Date.now() - began < 4000);
  });

  it('ends a program that takes longer than its time and answers with a failure, and names no signal: the kill was its own', async () => {
    const began = Date.now();
    const result = await runProgram('/bin/sleep', ['20'], { env, timeoutMs: 100 });
    assert.deepEqual(result, { code: 1, stdout: '', stderr: '' });
    assert.ok(Date.now() - began < 10_000);
  });

  it('never rejects, whatever it is asked to run', async () => {
    assert.notEqual((await runProgram('', [], { env })).code, 0);
    assert.notEqual((await runProgram('/bin/echo', ['a\u0000b'], { env })).code, 0);
    assert.notEqual((await runProgram('/bin/echo', [], { env, cwd: '/no/such/directory' })).code, 0);
  });
});

describe('the wiring of the process', { timeout: 30_000 }, () => {
  it('runs launchctl in a small environment of its own', () => {
    assert.deepEqual(LAUNCHCTL_ENV, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
    assert.equal(Object.isFrozen(LAUNCHCTL_ENV), true);
  });

  it('is this Node binary, the real daemon and the launchd of this account, and does nothing until it is used', () => {
    const before = process.eventNames();
    const wiring = processWiring();
    assert.equal(wiring.node, process.execPath);
    assert.equal(wiring.runDaemon, runDaemon);
    assert.equal(wiring.sandbox, probeSandbox);
    assert.equal(wiring.agentVersion, pinnedAgent);
    assert.equal(wiring.signals, process, 'a deploy holds the signals of this very process');
    assert.deepEqual(Object.keys(wiring.modules).sort(), [
      'deploy',
      'doctor',
      'init',
      'liveCheck',
      'project',
      'slackCheck',
      'terminal',
    ]);
    assert.equal(
      wiring.cwd(),
      process.cwd(),
      'a relative directory is taken against where this process was started',
    );
    const service = wiring.launchd('/home/user');
    assert.deepEqual(Object.keys(service).sort(), [
      'install',
      'restart',
      'start',
      'status',
      'stop',
      'uninstall',
    ]);
    assert.deepEqual(process.eventNames(), before);
  });

  it('finds the daemon of an account by its lock, judged as the daemon judges it, and takes nothing', async () => {
    const before = process.eventNames();
    const wiring = processWiring();
    const home = scratch();
    assert.equal(await wiring.daemon(home), undefined, 'without a state directory no daemon runs');
    assert.deepEqual(readdirOf(home), [], 'and none is made');

    const { stateDir } = bridgePaths(home);
    const lockFile = join(stateDir, LOCK_FILE);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const bootId = (await createProcessPort().bootId()) ?? null;
    const lockOf = (pid: number, boot: string | null = bootId): string =>
      `${JSON.stringify({ pid, bootId: boot, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    const child = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
    await new Promise<void>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('exit', () => resolveExit());
    });
    assert.ok(child.pid !== undefined);

    // The first process of the system plays the daemon: it exists, and it is not this process.
    const found: readonly (readonly [string, string, number | undefined])[] = [
      ['a lock of this boot whose process exists', lockOf(1), 1],
      ['a lock that names no boot and a process that exists', lockOf(1, null), 1],
      ['a lock whose process is gone', lockOf(child.pid), undefined],
      ['a lock with the id of this very process, which is no daemon', lockOf(process.pid), undefined],
      ['a text that is no lock', 'pid=1\n', undefined],
      // Only a machine that tells its boot can tell that a lock is of an earlier one.
      ['a lock of an earlier boot', lockOf(1, 'boot-before'), bootId === null ? 1 : undefined],
    ];
    for (const [name, lock, pid] of found) {
      writeFileSync(lockFile, lock, { mode: 0o600 });
      assert.equal(await wiring.daemon(home), pid, name);
      assert.equal(readFileSync(lockFile, 'utf8'), lock, `${name}: the lock is left as it was`);
      assert.deepEqual(readdirOf(stateDir), [LOCK_FILE], `${name}: nothing is put beside it`);
    }
    assert.deepEqual(process.eventNames(), before, 'no signal and no error is taken from the process');
  });

  it('starts launchctl by its full path, in that environment alone, with a time limit, for the account of this process', async () => {
    const started: { command: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
    const name = 'BRIDGE_CLI_TEST_VARIABLE';
    process.env[name] = MARKER;
    try {
      // The runner of the test starts nothing: no launchctl runs here.
      const wiring = processWiring(async (command, args, options) => {
        started.push({ command, args, options: { ...options } });
        return { code: 113, stdout: '', stderr: '' };
      });
      assert.equal(started.length, 0, 'nothing is started before the service is asked about');
      assert.deepEqual(await wiring.launchd('/home/user').status(DEFAULT_SERVICE_LABEL), { loaded: false });
    } finally {
      delete process.env[name];
    }

    assert.equal(started.length, 1);
    const [call] = started;
    assert.ok(call);
    assert.equal(call.command, '/bin/launchctl');
    assert.deepEqual(call.args, ['print', `gui/${process.getuid?.()}/slack-agent-bridge`]);
    assert.deepEqual(Object.keys(call.options).sort(), ['env', 'timeoutMs']);
    assert.deepEqual(call.options.env, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
    const limit = call.options.timeoutMs;
    assert.ok(
      typeof limit === 'number' && Number.isSafeInteger(limit) && limit > EXIT_TIMEOUT_SEC * 1000,
      'launchctl gets longer than launchd gives the daemon to stop, and not for ever',
    );
    assert.ok(typeof limit === 'number' && limit <= 10 * 60_000);
  });

  describe('makes a call of launchctl again that a signal of the terminal ended', () => {
    const RUNNING: ProgramResult = { code: 0, stdout: 'state = running\npid = 4242\n', stderr: '' };
    const endedBy = (signal: NodeJS.Signals): ProgramResult => ({ code: 1, stdout: '', stderr: '', signal });

    /**
     * The wiring on a stand-in for launchctl that gives these answers in turn, the last one for
     * ever, and on a pause that takes no time. No launchctl runs here.
     */
    const answering = (answers: readonly ProgramResult[]) => {
      const started: { command: string; args: readonly string[]; options: unknown }[] = [];
      const pauses: number[] = [];
      const wiring = processWiring(
        async (command, args, options) => {
          const answer = answers[Math.min(started.length, answers.length - 1)];
          started.push({ command, args, options: { ...options } });
          assert.ok(answer);
          return answer;
        },
        async (ms) => {
          pauses.push(ms);
        },
      );
      return { service: wiring.launchd('/home/user'), started, pauses };
    };

    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) {
      it(`${signal}: the same call is made again after a pause, and its answer is the one that counts`, async () => {
        const { service, started, pauses } = answering([endedBy(signal), endedBy(signal), RUNNING]);
        assert.deepEqual(await service.status(DEFAULT_SERVICE_LABEL), {
          loaded: true,
          running: true,
          pid: 4242,
        });
        assert.equal(started.length, 3);
        assert.deepEqual(started[1], started[0], 'the very same call');
        assert.deepEqual(started[2], started[0]);
        assert.deepEqual(pauses, [250, 250]);
      });
    }

    it('passes the answer on as it is when forty more calls were ended as well', async () => {
      const { service, started, pauses } = answering([endedBy('SIGINT')]);
      await assert.rejects(service.status(DEFAULT_SERVICE_LABEL), (error: unknown) => {
        assert.ok(error instanceof LaunchdError);
        assert.deepEqual([error.verb, error.code], ['print', 1]);
        return true;
      });
      assert.equal(started.length, 41, 'the call and forty more');
      assert.equal(pauses.length, 40);
      assert.ok(
        pauses.reduce((sum, ms) => sum + ms, 0) >= 10_000,
        'it waits long enough for a key that is held down to be let go of',
      );
    });

    describe('makes no call again that ended in another way', () => {
      const once: readonly (readonly [string, ProgramResult])[] = [
        ['it answered', RUNNING],
        ['it knows no such service', { code: 113, stdout: '', stderr: '' }],
        ['it failed by itself', { code: 1, stdout: '', stderr: '' }],
        ['it was killed, which no command holds', endedBy('SIGKILL')],
        ['it broke down by itself', endedBy('SIGSEGV')],
      ];
      for (const [name, answer] of once) {
        it(name, async () => {
          const { service, started, pauses } = answering([answer, RUNNING]);
          await service.status(DEFAULT_SERVICE_LABEL).catch(() => {});
          assert.equal(started.length, 1);
          assert.deepEqual(pauses, []);
        });
      }
    });

    it('waits a quarter of a second of real time where no test replaces the pause', async () => {
      let calls = 0;
      const wiring = processWiring(async () => {
        calls += 1;
        return calls === 1 ? endedBy('SIGINT') : { code: 113, stdout: '', stderr: '' };
      });
      const began = Date.now();
      assert.deepEqual(await wiring.launchd('/home/user').status(DEFAULT_SERVICE_LABEL), { loaded: false });
      assert.equal(calls, 2);
      assert.ok(Date.now() - began >= 240, 'not before the pause');
    });
  });
});

describe('the wiring of the process, for the user manager of systemd', { timeout: 30_000 }, () => {
  const UNIT = 'slack-agent-bridge.service';
  const SHOW = [
    '--user',
    'show',
    '--property=ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus',
    UNIT,
  ];
  const GONE: ProgramResult = {
    code: 0,
    stdout: 'ActiveState=inactive\nSubState=dead\nMainPID=0\n',
    stderr: '',
  };
  const UP: ProgramResult = {
    code: 0,
    stdout: 'ActiveState=active\nSubState=running\nMainPID=4242\n',
    stderr: '',
  };
  const uid = process.getuid?.() ?? -1;

  it('runs systemctl and loginctl in a small environment of their own', () => {
    assert.deepEqual(SYSTEMCTL_ENV, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
    assert.equal(Object.isFrozen(SYSTEMCTL_ENV), true);
  });

  it('is the user manager of the account of this process and the fetch of this Node, and does nothing until it is used', () => {
    const before = process.eventNames();
    const wiring = processWiring(async () =>
      assert.fail('no program is started before the service is asked'),
    );
    assert.equal(wiring.uid, uid, 'the account of this very process');
    assert.equal(wiring.fetch, fetch);
    const service = wiring.systemd('/home/user', undefined);
    assert.deepEqual(Object.keys(service).sort(), [
      'enableLinger',
      'install',
      'lingering',
      'restart',
      'start',
      'status',
      'stop',
      'uninstall',
    ]);
    assert.deepEqual(process.eventNames(), before);
  });

  it('starts systemctl and loginctl by their names, in that environment and the runtime directory of the account alone, with a time limit', async () => {
    const started: { command: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
    const planted = ['BRIDGE_CLI_TEST_VARIABLE', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'];
    const before = planted.map((name) => process.env[name]);
    for (const name of planted) process.env[name] = MARKER;
    try {
      // The runner of the test starts nothing: no systemctl and no loginctl run here.
      const wiring = processWiring(async (command, args, options) => {
        started.push({ command, args, options: { ...options } });
        return command === 'systemctl' ? GONE : { code: 0, stdout: 'Linger=yes\n', stderr: '' };
      });
      const service = wiring.systemd('/home/user', undefined);
      assert.equal(started.length, 0, 'nothing is started before the service is asked about');
      assert.deepEqual(await service.status(DEFAULT_SERVICE_LABEL), { loaded: false });
      assert.equal(await service.lingering(), true);
      assert.equal(await service.enableLinger(), true);
    } finally {
      for (const [index, name] of planted.entries()) {
        if (before[index] === undefined) delete process.env[name];
        else process.env[name] = before[index];
      }
    }

    assert.deepEqual(
      started.map((call) => [call.command, call.args]),
      [
        ['systemctl', SHOW],
        ['loginctl', ['show-user', String(uid), '--property=Linger']],
        ['loginctl', ['--no-ask-password', 'enable-linger', String(uid)]],
      ],
    );
    for (const call of started) {
      assert.deepEqual(Object.keys(call.options).sort(), ['env', 'timeoutMs']);
      // The environment of the process is not where the user manager is looked for: only the command says that.
      assert.deepEqual(call.options.env, {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'C',
        XDG_RUNTIME_DIR: `/run/user/${uid}`,
      });
      const limit = call.options.timeoutMs;
      assert.ok(
        typeof limit === 'number' && Number.isSafeInteger(limit) && limit > EXIT_TIMEOUT_SEC * 1000,
        'systemctl gets longer than systemd gives the daemon to stop, and not for ever',
      );
      assert.ok(typeof limit === 'number' && limit <= 10 * 60_000);
    }
  });

  describe('reaches the user manager through the XDG_RUNTIME_DIR of the command only where a directory of the account stands there', () => {
    const DEFAULT = `/run/user/${uid}`;
    /** What the environment can name, and whether the user manager is looked for there. */
    const named: readonly (readonly [string, () => string | undefined, boolean])[] = [
      ['a directory of the account', () => scratch(), true],
      [
        'a link to a directory of the account',
        () => {
          const link = join(scratch(), 'runtime');
          symlinkSync(scratch(), link);
          return link;
        },
        true,
      ],
      ['nothing', () => undefined, false],
      ['an empty text', () => '', false],
      ['a path where nothing stands', () => join(scratch(), 'gone'), false],
      ['a file', () => fileAt(join(scratch(), 'file'), 0o600), false],
      [
        'a link that leads nowhere',
        () => {
          const link = join(scratch(), 'runtime');
          symlinkSync(join(scratch(), 'gone'), link);
          return link;
        },
        false,
      ],
      ['a path that is not absolute', () => '.', false],
      ['a text that is no path', () => 7 as never, false],
    ];
    for (const [name, make, own] of named) {
      it(`${name}: ${own ? 'there' : 'in /run/user/<uid>'}`, async () => {
        const envs: unknown[] = [];
        const wiring = processWiring(async (_command, _args, options) => {
          envs.push(options.env);
          return GONE;
        });
        const dir = make();
        await wiring.systemd('/home/user', dir).status(DEFAULT_SERVICE_LABEL);
        assert.deepEqual(envs, [{ ...SYSTEMCTL_ENV, XDG_RUNTIME_DIR: own ? dir : DEFAULT }]);
      });
    }

    it('a directory of another account, as a shell entered with plain su keeps it: in /run/user/<uid>', {
      skip: uid === 0 ? 'the directories of the system belong to this account' : false,
    }, async () => {
      // The root of the file system is a directory, and belongs to the first account of the system.
      assert.notEqual(lstatSync('/').uid, uid);
      for (const dir of ['/', '/usr']) {
        const envs: unknown[] = [];
        const wiring = processWiring(async (_command, _args, options) => {
          envs.push(options.env);
          return GONE;
        });
        await wiring.systemd('/home/user', dir).status(DEFAULT_SERVICE_LABEL);
        assert.deepEqual(envs, [{ ...SYSTEMCTL_ENV, XDG_RUNTIME_DIR: DEFAULT }], dir);
      }
    });
  });

  describe('makes a call of systemctl again that a signal of the terminal ended', () => {
    const endedBy = (signal: NodeJS.Signals): ProgramResult => ({ code: 1, stdout: '', stderr: '', signal });

    /** The wiring on a stand-in for systemctl that gives these answers in turn, the last one for ever. */
    const answering = (answers: readonly ProgramResult[]) => {
      const started: { command: string; args: readonly string[]; options: unknown }[] = [];
      const pauses: number[] = [];
      const wiring = processWiring(
        async (command, args, options) => {
          const answer = answers[Math.min(started.length, answers.length - 1)];
          started.push({ command, args, options: { ...options } });
          assert.ok(answer);
          return answer;
        },
        async (ms) => {
          pauses.push(ms);
        },
      );
      return { service: wiring.systemd('/home/user', undefined), started, pauses };
    };

    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) {
      it(`${signal}: the same call is made again after a pause, and its answer is the one that counts`, async () => {
        const { service, started, pauses } = answering([endedBy(signal), endedBy(signal), UP]);
        assert.deepEqual(await service.status(DEFAULT_SERVICE_LABEL), {
          loaded: true,
          running: true,
          pid: 4242,
        });
        assert.equal(started.length, 3);
        assert.deepEqual(started[1], started[0], 'the very same call');
        assert.deepEqual(started[2], started[0]);
        assert.deepEqual(pauses, [250, 250]);
      });
    }

    it('passes the answer on as it is when forty more calls were ended as well', async () => {
      const { service, started, pauses } = answering([endedBy('SIGINT')]);
      await assert.rejects(service.status(DEFAULT_SERVICE_LABEL), (error: unknown) => {
        assert.ok(error instanceof SystemdError);
        assert.deepEqual([error.verb, error.code, error.unreachable], ['show', 1, false]);
        return true;
      });
      assert.equal(started.length, 41, 'the call and forty more');
      assert.equal(pauses.length, 40);
    });

    it('makes no call again that ended in another way, and repeats a call of loginctl as one of systemctl', async () => {
      for (const answer of [UP, GONE, { code: 1, stdout: '', stderr: '' }, endedBy('SIGKILL')]) {
        const { service, started, pauses } = answering([answer, UP]);
        await service.status(DEFAULT_SERVICE_LABEL).catch(() => {});
        assert.equal(started.length, 1);
        assert.deepEqual(pauses, []);
      }
      const logind = answering([endedBy('SIGINT'), { code: 0, stdout: 'Linger=no\n', stderr: '' }]);
      assert.equal(await logind.service.lingering(), false);
      assert.deepEqual(
        logind.started.map((call) => call.command),
        ['loginctl', 'loginctl'],
      );
      assert.deepEqual(logind.pauses, [250]);
    });
  });
});

describe('printedVersion', { timeout: 30_000 }, () => {
  /** A program of the test's own; it is started directly, as an agent binary is. */
  const programOf = (script: string): string => {
    const file = join(scratch(), 'binary');
    writeFileSync(file, script, { mode: 0o755 });
    chmodSync(file, 0o755);
    return file;
  };

  it('asks the binary for its version in exactly the environment given, and resolves with what it printed', async () => {
    const binary = programOf('#!/bin/sh\necho "arguments: $*"\nexec /usr/bin/env\n');
    const name = 'BRIDGE_CLI_TEST_VARIABLE';
    process.env[name] = MARKER;
    try {
      const printed = await printedVersion(binary, { PATH: '/usr/bin:/bin', ONE: '1' });
      const lines = linesOf(printed);
      assert.equal(lines[0], 'arguments: --version');
      assert.ok(lines.includes('ONE=1'), printed);
      assert.ok(lines.includes('PATH=/usr/bin:/bin'), printed);
      assert.equal(
        printed.includes(MARKER),
        false,
        'nothing of the environment of this process reaches the binary',
      );
      // The shell that plays the binary adds a few variables of its own; nothing else may be there.
      const others = lines
        .slice(1)
        .map((line) => line.split('=')[0] ?? '')
        .filter((variable) => !['ONE', 'PATH', 'PWD', 'OLDPWD', 'SHLVL', '_'].includes(variable));
      assert.deepEqual(others, []);
    } finally {
      delete process.env[name];
    }
  });

  it('kills a binary that is over its time and does not listen, instead of taking it for one that answered', async () => {
    const began = Date.now();
    // The time is long enough for the binary to stop listening before it is up.
    await assert.rejects(
      printedVersion(
        programOf("#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 5\n"),
        { PATH: '/usr/bin:/bin' },
        500,
      ),
    );
    assert.ok(Date.now() - began < 4000);
  });

  it('rejects when the binary is not there or fails', async () => {
    await assert.rejects(
      printedVersion(join(scratch(), 'no-such-binary'), { PATH: '/usr/bin:/bin' }),
      (error: unknown) => (error as { code?: unknown }).code === 'ENOENT',
    );
    await assert.rejects(
      printedVersion(programOf('#!/bin/sh\necho 1.2.3\nexit 3\n'), { PATH: '/usr/bin:/bin' }),
      (error: unknown) => (error as { code?: unknown }).code === 3,
    );
  });
});

describe('endOnUncaught', { timeout: 30_000 }, () => {
  /** A process with the last resort on it, and what the last resort said and did. */
  const watched = () => {
    const of = Object.assign(new EventEmitter(), { pid: 7777, kill: (): boolean => true });
    const lines: string[] = [];
    const ends: number[] = [];
    endOnUncaught(
      of,
      (line) => {
        lines.push(line);
      },
      (code) => {
        ends.push(code);
      },
    );
    return { of, lines, ends };
  };

  /** Make the process tell of an error nothing caught, as Node does. */
  const tell = (of: EventEmitter, event: string, error: unknown): void => {
    of.emit(event, error, event === 'uncaughtException' ? event : Promise.resolve());
  };

  describe('says an error nothing caught in one line that names it, never its message, and ends the program with 1', () => {
    const errors: readonly (readonly [string, unknown, string])[] = [
      ['an error', new Error(`boom ${MARKER}`), '명령을 끝내지 못했습니다 (Error).'],
      ['a type error', new TypeError(MARKER), '명령을 끝내지 못했습니다 (TypeError).'],
      [
        'an error of the system',
        Object.assign(new Error(`read ECONNRESET ${MARKER}`), { code: 'ECONNRESET' }),
        '명령을 끝내지 못했습니다 (Error, ECONNRESET).',
      ],
      [
        'an error whose name is a sentence',
        Object.assign(new Error(MARKER), { name: `Leaked ${MARKER}` }),
        '명령을 끝내지 못했습니다 (Error).',
      ],
      ['a text', `a text ${MARKER}`, '명령을 끝내지 못했습니다 (string).'],
      ['nothing', undefined, '명령을 끝내지 못했습니다 (undefined).'],
    ];
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      for (const [name, error, line] of errors) {
        it(`${event}: ${name}`, () => {
          const { of, lines, ends } = watched();
          tell(of, event, error);
          assert.deepEqual(lines, [line]);
          assert.match(line, HANGUL);
          assert.deepEqual(ends, [EXIT.failed]);
        });
      }
    }
  });

  it('watches for the two kinds of error nothing caught, and for nothing else', () => {
    const { of, lines, ends } = watched();
    assert.deepEqual(of.eventNames(), ['uncaughtException', 'unhandledRejection']);
    assert.deepEqual([lines, ends], [[], []], 'watching alone says and ends nothing');
  });

  it('ends the program although the line cannot be said', () => {
    const of = new EventEmitter();
    const ends: number[] = [];
    endOnUncaught(
      of,
      () => {
        throw new Error(MARKER);
      },
      (code) => {
        ends.push(code);
      },
    );
    tell(of, 'uncaughtException', new Error(MARKER));
    assert.deepEqual(ends, [EXIT.failed]);
  });

  it('stands back while the daemon watches for such errors, and leaves them to it', () => {
    const { of, lines, ends } = watched();
    const errors: unknown[] = [];
    processHost(
      () => {},
      of,
      async () => 'boot-1',
    ).onUncaught((error) => errors.push(error));

    const thrown = new Error(`thrown ${MARKER}`);
    const rejected = new Error(`rejected ${MARKER}`);
    tell(of, 'uncaughtException', thrown);
    tell(of, 'unhandledRejection', rejected);
    assert.deepEqual(errors, [thrown, rejected]);
    assert.deepEqual(
      [lines, ends],
      [[], []],
      'the daemon stops the bridge in order; nothing ends the process under it',
    );
  });
});

describe('pairingCode', { timeout: 30_000 }, () => {
  it('is that many decimal digits, leading zeros included, and differs from call to call', () => {
    const codes = Array.from({ length: 2000 }, () => pairingCode(8));
    for (const code of codes) assert.match(code, /^[0-9]{8}$/);
    assert.ok(new Set(codes).size > 1990);
    assert.ok(
      codes.some((code) => code.startsWith('0')),
      'a code may begin with a zero',
    );
    for (const digit of '0123456789') {
      assert.ok(
        codes.some((code) => code.endsWith(digit)),
        `the digit ${digit} occurs`,
      );
    }
    assert.equal(pairingCode(4).length, 4);
    assert.equal(pairingCode(0), '');
  });
});

describe('pinnedAgent', { timeout: 30_000 }, () => {
  it('pins Claude Code at the version the Agent SDK names as the one it bundles, and Codex by its package', () => {
    assert.equal(pinnedAgent('claude', {}).pinned, pinnedClaudeCodeVersion());
    assert.match(pinnedAgent('claude', {}).pinned, /^[0-9]+\.[0-9]+\.[0-9]+/);
    assert.equal(pinnedAgent('codex', {}).pinned, installedVersion('@openai/codex'));
  });

  it('takes the version of Claude Code from what the SDK names, not from the number of the SDK itself', () => {
    const never = async (): Promise<string> => assert.fail('no binary is run for the pinned version');
    // A version no rule about the numbers of the SDK would arrive at.
    assert.equal(pinnedAgent('claude', {}, never, () => '9.8.7-named').pinned, '9.8.7-named');
    assert.equal(
      pinnedAgent('codex', {}, never, () => assert.fail('Codex is pinned by its own package')).pinned,
      installedVersion('@openai/codex'),
    );
  });

  it('throws when the Agent SDK does not name the version of Claude Code it bundles', () => {
    assert.throws(
      () =>
        pinnedAgent(
          'claude',
          {},
          async () => '',
          () => pinnedClaudeCodeVersion({ version: installedVersion('@anthropic-ai/claude-agent-sdk') }),
        ),
      /does not name the version of Claude Code/,
    );
  });

  describe('reports the version number the binary prints, run in exactly the environment given', () => {
    const cases: readonly (readonly ['claude' | 'codex', string, string])[] = [
      ['claude', '2.1.336 (Claude Code)\n', '2.1.336'],
      ['codex', 'codex-cli 0.174.0\n', '0.174.0'],
      ['claude', '2.2.0-beta.1 (Claude Code)\nand a second line 9.9.9\n', '2.2.0-beta.1'],
      ['claude', 'no version here\n', 'no version here'],
      ['claude', `\u001b[31m${'x'.repeat(200)}\n`, `[31m${'x'.repeat(76)}`],
      ['codex', '', ''],
    ];
    for (const [agent, printed, reported] of cases) {
      it(`${agent}: ${JSON.stringify(printed.slice(0, 40))}`, async () => {
        const runs: { binary: string; env: unknown }[] = [];
        const env = { PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: '/home/user/x' };
        const pinned = pinnedAgent(agent, env, async (binary, given) => {
          runs.push({ binary, env: given });
          return printed;
        });
        assert.equal(runs.length, 0, 'the binary is not run before it is asked');
        assert.equal(await pinned.reported(), reported);
        assert.equal(runs.length, 1);
        assert.equal(runs[0]?.env, env);
        assert.match(runs[0]?.binary ?? '', agent === 'claude' ? /^\/.*\/claude$/ : /^\/.*\/codex$/);
      });
    }
  });

  it('rejects when the binary does not run', async () => {
    const failure = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    await assert.rejects(
      pinnedAgent('claude', {}, async () => {
        throw failure;
      }).reported(),
      (error) => error === failure,
    );
  });
});

describe('serviceNode', { timeout: 30_000 }, () => {
  /**
   * A machine with a Node binary in the directory of its version, and directories a PATH can
   * name: `stable` holds a link to that binary, `other` another binary, `empty` none.
   */
  const machine = () => {
    const root = scratch();
    const dirs = {
      versioned: join(root, 'versions', '26.1.0', 'bin'),
      stable: join(root, 'stable'),
      other: join(root, 'other'),
      empty: join(root, 'empty'),
    };
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
    const program = (file: string, mode = 0o755): string => {
      writeFileSync(file, '');
      chmodSync(file, mode);
      return file;
    };
    const node = program(join(dirs.versioned, 'node'));
    symlinkSync(node, join(dirs.stable, 'node'));
    program(join(dirs.other, 'node'));
    return { root, node, program, ...dirs };
  };
  type Machine = ReturnType<typeof machine>;

  describe('is node as the PATH finds it when that leads to the binary that runs the command', () => {
    const cases: readonly (readonly [string, (m: Machine) => readonly [path: string, expected: string]])[] = [
      ['the PATH holds a link to the binary', (m) => [`${m.stable}:/usr/bin:/bin`, join(m.stable, 'node')]],
      [
        'the link is not in the first entry, and no entry before it holds a node',
        (m) => [`${m.empty}:${join(m.root, 'missing')}:${m.stable}`, join(m.stable, 'node')],
      ],
      ['the PATH holds the binary itself', (m) => [`${m.versioned}:${m.stable}`, m.node]],
      [
        'the link leads to the binary through other links',
        (m) => {
          const far = join(m.root, 'far');
          mkdirSync(far);
          symlinkSync(join(m.stable, 'node'), join(far, 'hop'));
          symlinkSync(join(far, 'hop'), join(far, 'node'));
          return [far, join(far, 'node')];
        },
      ],
      [
        'the link leads through a directory that is itself a link',
        (m) => {
          symlinkSync(m.versioned, join(m.root, 'current'));
          return [join(m.root, 'current'), join(m.root, 'current', 'node')];
        },
      ],
      [
        'an entry before it holds a directory of that name',
        (m) => {
          mkdirSync(join(m.empty, 'node'));
          return [`${m.empty}:${m.stable}`, join(m.stable, 'node')];
        },
      ],
      [
        'an entry before it holds a file of that name that may not be run',
        (m) => {
          m.program(join(m.empty, 'node'), 0o644);
          return [`${m.empty}:${m.stable}`, join(m.stable, 'node')];
        },
      ],
      [
        'an entry before it holds a link of that name that leads nowhere',
        (m) => {
          symlinkSync(join(m.root, 'gone'), join(m.empty, 'node'));
          return [`${m.empty}:${m.stable}`, join(m.stable, 'node')];
        },
      ],
      ['an entry before it is no absolute path', (m) => [`stable:.:${m.stable}`, join(m.stable, 'node')]],
    ];
    for (const [name, arrange] of cases) {
      it(name, () => {
        const m = machine();
        const [path, expected] = arrange(m);
        assert.equal(serviceNode(path, m.node), expected);
      });
    }

    it('also when the binary itself is named by a link', () => {
      const m = machine();
      const alias = join(m.root, 'alias');
      symlinkSync(m.node, alias);
      assert.equal(serviceNode(m.stable, alias), join(m.stable, 'node'));
    });
  });

  describe('is the path of the binary itself in every other case', () => {
    const cases: readonly (readonly [string, (m: Machine) => string])[] = [
      ['the PATH holds no node', (m) => `${m.empty}:${join(m.root, 'missing')}`],
      ['the PATH is empty', () => ''],
      ['the node of the PATH is another binary', (m) => m.other],
      [
        'the PATH finds another binary first, although a later entry leads to this one',
        (m) => `${m.other}:${m.stable}:${m.versioned}`,
      ],
      [
        'the node of the PATH is a program that only starts the binary',
        (m) => {
          writeFileSync(join(m.empty, 'node'), `#!/bin/sh\nexec ${m.node} "$@"\n`);
          chmodSync(join(m.empty, 'node'), 0o755);
          return `${m.empty}:${m.stable}`;
        },
      ],
      [
        'the node of the PATH is a copy of the binary, not a path to it',
        (m) => {
          m.program(join(m.empty, 'node'));
          return m.empty;
        },
      ],
      [
        'only an entry that is no absolute path leads to the binary: such an entry is no place to look',
        (m) => `${relative(process.cwd(), m.stable)}:${m.other}`,
      ],
    ];
    for (const [name, pathOf] of cases) {
      it(name, () => {
        const m = machine();
        assert.equal(serviceNode(pathOf(m), m.node), m.node);
      });
    }

    it('the path of the binary itself leads nowhere: it is passed on as it was given', () => {
      const m = machine();
      const gone = join(m.root, 'versions', '25.0.0', 'bin', 'node');
      assert.equal(serviceNode(`${m.stable}:${m.other}`, gone), gone);
    });
  });

  describe('finds node on the PATH only where one is there as a program, as doctor and deploy judge it', () => {
    for (const [name, there, put] of BINARIES) {
      const found = there ? 'it is the node of the PATH, another binary' : 'it is passed over';
      it(`${name} in an entry before the link to the binary: ${found}`, () => {
        const m = machine();
        put(m.empty);
        assert.equal(serviceNode(`${m.empty}:${m.stable}`, m.node), there ? m.node : join(m.stable, 'node'));
      });
    }
  });

  it('names the binary that runs these tests, by whichever of the two paths', () => {
    const directory = dirname(process.execPath);
    const named = serviceNode(directory, process.execPath);
    assert.equal(realpathSync(named), realpathSync(process.execPath));
    assert.ok([process.execPath, join(directory, 'node')].includes(named));
  });
});

describe('liveLogger', { timeout: 30_000 }, () => {
  const SECRET = `not-a-real-key-${MARKER}`;
  const ESCAPE = String.fromCharCode(27);
  const LINE_SEPARATOR = String.fromCharCode(0x2028);
  const ZERO_WIDTH = String.fromCharCode(0x200b);

  /** A logger and the lines it has said. */
  const logging = (secrets: readonly string[] = []) => {
    const lines: string[] = [];
    const logger = liveLogger((line) => {
      lines.push(line);
    }, secrets);
    return { logger, lines };
  };

  it('says one line for an entry: its level, its message and, in brackets, its fields', () => {
    const { logger, lines } = logging();
    logger.info('the live check began');
    logger.warn('the live check did not succeed', { reason: 'timed out while the agent opened' });
    logger.error('the agent of the live check did not end in time', {});
    logger.error('claude processes survived close', { groups: [4242, 4243] });
    logger.warn('a project instruction file was not read', { file: 'CLAUDE.md', reason: 'unknown' });
    assert.deepEqual(lines, [
      'info: the live check began',
      'warn: the live check did not succeed (reason: timed out while the agent opened)',
      'error: the agent of the live check did not end in time',
      'error: claude processes survived close (groups: 4242 4243)',
      'warn: a project instruction file was not read (file: CLAUDE.md, reason: unknown)',
    ]);
  });

  describe('shows a field that names something', () => {
    const shown: readonly (readonly [string, unknown, string])[] = [
      ['the name of an error', 'TypeError', 'TypeError'],
      ['a code of the system', 'ENOENT', 'ENOENT'],
      ['a reason in a few words', 'open failed:TypeError', 'open failed:TypeError'],
      ['the name of a tool', 'mcp__files__read', 'mcp__files__read'],
      ['the name of a file', 'AGENTS.md', 'AGENTS.md'],
      ['a name of eighty characters', 'n'.repeat(80), 'n'.repeat(80)],
      ['a whole number', 42, '42'],
      ['zero', 0, '0'],
      ['a negative fraction', -1.5, '-1.5'],
      ['yes', true, 'true'],
      ['no', false, 'false'],
      ['a list of one number', [4242], '4242'],
      [
        'a list of sixteen numbers',
        Array.from({ length: 16 }, (_, index) => index),
        '0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15',
      ],
    ];
    for (const [name, value, text] of shown) {
      it(name, () => {
        const { logger, lines } = logging();
        logger.warn('a line', { field: value });
        assert.deepEqual(lines, [`warn: a line (field: ${text})`]);
      });
    }
  });

  describe('leaves out a field that does not name something, with its key', () => {
    const left: readonly (readonly [string, unknown])[] = [
      ['the message of an error with a path', "ENOENT: no such file or directory, open '/home/user/notes'"],
      ['what an agent printed', `Error: the request failed\n    at run (file:///home/user/agent.js:1:1)`],
      ['a text of two lines', 'first\nsecond'],
      ['a text with a tab', `first${String.fromCharCode(9)}second`],
      ['a text with an escape sequence', `${ESCAPE}[31mred`],
      ['a text with a character that is not shown', `timed${ZERO_WIDTH}out`],
      ['a text with a line separator', `timed${LINE_SEPARATOR}out`],
      ['a text of eighty-one characters', 'n'.repeat(81)],
      ['an empty text', ''],
      ['a text that begins with a space', ' TypeError'],
      ['an assignment', 'AWS_REGION=us-east-1'],
      ['a call', 'run(now)'],
      ['a path', 'src/cli.ts'],
      ['a sentence with a comma', 'failed, and why'],
      ['a text in another script', '시간 초과'],
      ['an address', 'user@example.com'],
      ['nothing', undefined],
      ['null', null],
      ['a number that is none', Number.NaN],
      ['infinity', Number.POSITIVE_INFINITY],
      ['a number too large for a variable', 2n ** 80n],
      ['an empty list', []],
      ['a list of names', ['TypeError']],
      ['a list with a fraction', [1, 2.5]],
      ['a list of seventeen numbers', Array.from({ length: 17 }, (_, index) => index)],
      ['a list inside a list', [[1]]],
      ['a value inside a value', { name: 'TypeError' }],
      ['an error', new TypeError(MARKER)],
      ['a function', () => MARKER],
      ['a symbol', Symbol(MARKER)],
    ];
    for (const [name, value] of left) {
      it(name, () => {
        const { logger, lines } = logging();
        logger.error('claude session failed', { message: value, code: 1 });
        assert.deepEqual(lines, ['error: claude session failed (code: 1)']);
      });
    }

    it('and a field whose key is no plain word', () => {
      const { logger, lines } = logging();
      logger.info('a line', {
        'two words': 1,
        [`key ${MARKER}`]: 2,
        '': 3,
        '1st': 4,
        ['k'.repeat(41)]: 5,
        plain_key2: 6,
      });
      assert.deepEqual(lines, ['info: a line (plain_key2: 6)']);
    });
  });

  it('shows the first eight fields that name something, and no more', () => {
    const { logger, lines } = logging();
    logger.info('a line', { a: 1, b: 'text with / in it', c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10 });
    assert.deepEqual(lines, ['info: a line (a: 1, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9)']);
  });

  describe('strikes every secret out of a line, wherever it stands', () => {
    it('in the message, in a field, as a whole and as a part', () => {
      const { logger, lines } = logging([SECRET]);
      logger.error(`the service refused ${SECRET}`, {
        key: SECRET,
        part: `prefix-${SECRET}.suffix`,
        plain: 'kept',
      });
      assert.deepEqual(lines, [
        'error: the service refused [redacted] (key: [redacted], part: prefix-[redacted].suffix, plain: kept)',
      ]);
    });

    it('in a number whose digits are the secret', () => {
      const { logger, lines } = logging(['128000']);
      logger.info('a line', { limit: 128000, groups: [1128000, 7] });
      assert.deepEqual(lines, ['info: a line (limit: [redacted], groups: 1[redacted] 7)']);
    });

    it('the longest first, so that a secret that begins with another one is struck whole', () => {
      const { logger, lines } = logging(['abcdef', 'abcdefghij']);
      logger.info('abcdefghij and abcdef');
      assert.deepEqual(lines, ['info: [redacted] and [redacted]']);
    });

    it('before the message is cut, so that no half of it stays', () => {
      const { logger, lines } = logging([SECRET]);
      logger.info(`${'x'.repeat(190)} ${SECRET}`);
      assert.equal(lines.length, 1);
      assert.equal(lines[0]?.includes(SECRET.slice(0, 6)), false);
      assert.equal(lines[0], `info: ${'x'.repeat(190)} [redacted`);
    });

    it('spelled with line breaks that the line would lose', () => {
      const secret = 'line one\nline two';
      const { logger, lines } = logging([secret]);
      logger.info(`before ${secret} after`);
      assert.deepEqual(lines, ['info: before [redacted] after']);
    });

    it('but not a value shorter than six characters, which would take ordinary words with it', () => {
      const { logger, lines } = logging(['error', 'us', '']);
      logger.error('an error in us-east-1', { error: 'TypeError' });
      assert.deepEqual(lines, ['error: an error in us-east-1 (error: TypeError)']);
    });

    it('whatever the list of secrets holds beside texts', () => {
      const { logger, lines } = logging([SECRET, SECRET, undefined, 7, null] as unknown as string[]);
      logger.info(`a line with ${SECRET}`);
      assert.deepEqual(lines, ['info: a line with [redacted]']);
    });
  });

  it('puts a message on one line without characters that act on a terminal, and cuts it to two hundred characters', () => {
    const { logger, lines } = logging();
    logger.warn(
      `first\r\nsecond ${ESCAPE}[31mred${String.fromCharCode(7)} third${LINE_SEPARATOR}fourth${ZERO_WIDTH}fifth  `,
    );
    logger.warn('m'.repeat(500), { kept: true });
    assert.deepEqual(lines, [
      'warn: first second [31mred third fourth fifth',
      `warn: ${'m'.repeat(200)} (kept: true)`,
    ]);
    for (const line of lines) assert.equal(/[\p{Cc}\p{Cf}]/u.test(line), false);
  });

  it('never throws, whatever is logged and whatever the output does', () => {
    const mute = liveLogger(() => {
      throw new Error(MARKER);
    }, []);
    assert.doesNotThrow(() => {
      mute.info('a line', { key: 'value' });
      mute.warn('a line');
      mute.error('a line');
    });

    const { logger, lines } = logging();
    const hostile = {
      get field(): string {
        throw new Error(MARKER);
      },
    };
    const closed = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error(MARKER);
        },
      },
    );
    assert.doesNotThrow(() => {
      logger.warn('fields that cannot be read', hostile);
      logger.warn('fields that cannot be listed', closed);
      logger.warn('fields that are no fields', 'a text' as unknown as Record<string, unknown>);
      logger.warn(undefined as unknown as string, { code: 1 });
      logger.warn({ toString: () => MARKER } as unknown as string);
    });
    assert.deepEqual(lines, [
      'warn: fields that cannot be read',
      'warn: fields that cannot be listed',
      'warn: fields that are no fields',
      'warn: (code: 1)',
      'warn:',
    ]);
  });
});

// ----------------------------------------------------------------------------- as a program

describe('the file run as a program', { timeout: 120_000 }, () => {
  /**
   * Run `node src/cli.ts` with these arguments and nothing of this process's environment, started
   * in `cwd`: a directory of its own unless the test names one.
   */
  const program = (
    args: readonly string[],
    env: Record<string, string> = {},
    cwd: string = scratch(),
  ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolveRun) => {
      execFile(
        process.execPath,
        [CLI, ...args],
        { env: { PATH: '/usr/bin:/bin', ...env }, cwd, encoding: 'utf8', timeout: 100_000 },
        (error, stdout, stderr) => {
          const status: unknown = error === null ? 0 : error.code;
          resolveRun({ code: typeof status === 'number' ? status : null, stdout, stderr });
        },
      );
    });

  it('version: prints the version of this working copy and exits with 0', async () => {
    assert.deepEqual(await program(['version']), {
      code: 0,
      stdout: `slack-agent-bridge ${bridgeVersion(REPO)}\n`,
      stderr: '',
    });
  });

  it('nonsense: prints the usage to the error output and exits with 2', async () => {
    assert.deepEqual(await program(['nonsense']), { code: 2, stdout: '', stderr: usage() });
  });

  it('no command: prints the usage to the error output and exits with 2', async () => {
    assert.deepEqual(await program([]), { code: 2, stdout: '', stderr: usage() });
  });

  it('--help: prints the usage to the standard output and exits with 0', async () => {
    assert.deepEqual(await program(['--help']), { code: 0, stdout: usage(), stderr: '' });
  });

  it('project without a form it knows or with a wrong number of arguments: prints the usage to the error output and exits with 2', async () => {
    const home = scratch();
    for (const args of [
      ['project'],
      ['project', 'show'],
      ['project', 'add'],
      ['project', 'remove', 'one', 'two'],
      ['project', 'rename', 'one'],
      ['project', 'rename', 'one', 'two', 'three'],
      ['project', 'move', 'one'],
      ['project', 'default'],
    ]) {
      assert.deepEqual(
        await program(args, { HOME: home }),
        { code: 2, stdout: '', stderr: usage() },
        args.join(' '),
      );
    }
    assert.deepEqual(readdirOf(home), []);
  });

  it('project list in a home without a configuration: says so, names init and exits with 1', async () => {
    const home = scratch();
    assert.deepEqual(await program(['project', 'list'], { HOME: home }), {
      code: 1,
      stdout: '',
      stderr: 'config.json 파일이 없습니다. 먼저 init 명령으로 이 머신을 설정해 주세요.\n',
    });
    assert.deepEqual(readdirOf(home), [], 'nothing of a setup was begun');
  });

  it('project add .: registers the directory the program was started in under the last name of it, and exits with 0', async () => {
    const home = scratch();
    const { configDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'agent-scratch'));
    mkdirSync(join(home, 'work', 'bookmarks'), { recursive: true });
    const before = JSON.stringify({
      machine: { name: 'test' },
      slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
      defaults: { agent: 'claude', project: 'agent-scratch' },
      projects: { 'agent-scratch': { path: '~/agent-scratch' } },
      agents: { claude: { model: 'a-model', region: 'us-east-1' } },
    });
    writeFileSync(join(configDir, 'config.json'), before, { mode: 0o644 });

    assert.deepEqual(
      await program(['project', 'add', '.'], { HOME: home }, join(home, 'work', 'bookmarks')),
      {
        code: 0,
        stdout: [
          '프로젝트를 등록했습니다. 별칭: bookmarks, 디렉터리: ~/work/bookmarks',
          '이전 설정은 config.json.prev로 남겼습니다.',
          '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.',
          '',
        ].join('\n'),
        stderr: '',
      },
    );
    assert.deepEqual(await program(['project', 'list'], { HOME: home }), {
      code: 0,
      stdout: 'agent-scratch: ~/agent-scratch (기본)\nbookmarks: ~/work/bookmarks\n',
      stderr: '',
    });
    assert.deepEqual(readdirOf(configDir).sort(), ['config.json', 'config.json.prev']);
    assert.equal(readFileSync(join(configDir, 'config.json.prev'), 'utf8'), before);
    // Nothing but the configuration was touched: no state, no release, no service.
    assert.deepEqual(readdirOf(home).sort(), ['.config', 'agent-scratch', 'work']);
  });

  it('project rename: gives the project of the first alias the second one, says what becomes of its threads, and exits with 0; twice the same alias exits with 1', async () => {
    const home = scratch();
    const { configDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'agent-scratch'));
    const before = JSON.stringify({
      machine: { name: 'test' },
      slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: { scratch: { path: '~/agent-scratch' } },
      agents: { claude: { model: 'a-model', region: 'us-east-1' } },
    });
    writeFileSync(join(configDir, 'config.json'), before, { mode: 0o644 });

    assert.deepEqual(await program(['project', 'rename', 'scratch', 'agent-scratch'], { HOME: home }), {
      code: 0,
      stdout: [
        '프로젝트의 별칭을 바꿨습니다. 이전 별칭: scratch, 새 별칭: agent-scratch, 디렉터리: ~/agent-scratch',
        '이전 설정은 config.json.prev로 남겼습니다.',
        '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.',
        '이전 별칭으로 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. 새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
        '',
      ].join('\n'),
      stderr: '',
    });
    assert.deepEqual(await program(['project', 'list'], { HOME: home }), {
      code: 0,
      stdout: 'agent-scratch: ~/agent-scratch (기본)\n',
      stderr: '',
    });
    assert.equal(readFileSync(join(configDir, 'config.json.prev'), 'utf8'), before);
    assert.deepEqual(await program(['project', 'rename', 'agent-scratch', 'agent-scratch'], { HOME: home }), {
      code: 1,
      stdout: '',
      stderr: '새 별칭이 지금 별칭과 같아 바꿀 것이 없습니다. 다른 별칭을 적어 주세요.\n',
    });
    // Nothing but the configuration was touched: no state, no release, no service.
    assert.deepEqual(readdirOf(configDir).sort(), ['config.json', 'config.json.prev']);
    assert.deepEqual(readdirOf(home).sort(), ['.config', 'agent-scratch']);
  });

  it('project move and project default: give a project the directory the program was started in and make another the default one, keep a backup of their own beside the one of init --force, and exit with 0', async () => {
    const home = scratch();
    const { configDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'agent-scratch'));
    mkdirSync(join(home, 'work', 'site'), { recursive: true });
    mkdirSync(join(home, 'sites', 'web'), { recursive: true });
    const before = JSON.stringify({
      machine: { name: 'test' },
      slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001' },
      defaults: { agent: 'claude', project: 'scratch' },
      projects: {
        scratch: { path: '~/agent-scratch' },
        site: { path: '~/work/site', instructions: false, allowWrite: ['~/caches'] },
      },
      agents: { claude: { model: 'a-model', region: 'us-east-1' } },
    });
    writeFileSync(join(configDir, 'config.json'), before, { mode: 0o644 });
    // What `init --force` left of the configuration it replaced.
    writeFileSync(join(configDir, 'config.json.bak'), 'what init --force kept\n', { mode: 0o600 });

    assert.deepEqual(
      await program(['project', 'move', 'site', '.'], { HOME: home }, join(home, 'sites', 'web')),
      {
        code: 0,
        stdout: [
          '프로젝트의 디렉터리를 바꿨습니다. 별칭: site, 이전 디렉터리: ~/work/site, 새 디렉터리: ~/sites/web',
          '이전 설정은 config.json.prev로 남겼습니다.',
          '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.',
          '이전 디렉터리에서 시작한 스레드는 데몬을 다시 시작한 뒤에는 이어갈 수 없습니다. 새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
          '',
        ].join('\n'),
        stderr: '',
      },
    );
    assert.equal(readFileSync(join(configDir, 'config.json.prev'), 'utf8'), before);
    assert.deepEqual(await program(['project', 'default', 'site'], { HOME: home }), {
      code: 0,
      stdout: [
        '기본 프로젝트를 바꿨습니다. 별칭: site, 디렉터리: ~/sites/web',
        '이전 설정은 config.json.prev로 남겼습니다.',
        '실행 중인 데몬은 시작할 때 설정을 읽습니다. 반영하려면 node src/cli.ts service restart를 실행하세요.',
        '기본 프로젝트는 프로젝트를 묻는 카드에서 첫 번째 선택지입니다.',
        '',
      ].join('\n'),
      stderr: '',
    });
    assert.deepEqual(await program(['project', 'list'], { HOME: home }), {
      code: 0,
      stdout: 'scratch: ~/agent-scratch\nsite: ~/sites/web (기본)\n',
      stderr: '',
    });
    assert.deepEqual(await program(['project', 'move', 'site', '~/sites/web'], { HOME: home }), {
      code: 1,
      stdout: '',
      stderr: '새 디렉터리가 지금 디렉터리와 같아 바꿀 것이 없습니다. 다른 디렉터리를 적어 주세요.\n',
    });
    // The project has the settings it had, and the default project is the one that was named.
    const written = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
    assert.deepEqual(written.projects.site, {
      path: '~/sites/web',
      instructions: false,
      allowWrite: ['~/caches'],
    });
    assert.deepEqual(written.defaults, { agent: 'claude', project: 'site' });
    // Nothing but the configuration and the command's own backup was touched: what `init`
    // kept is as it was, and there is no state, no release and no service.
    assert.deepEqual(readdirOf(configDir).sort(), ['config.json', 'config.json.bak', 'config.json.prev']);
    assert.equal(readFileSync(join(configDir, 'config.json.bak'), 'utf8'), 'what init --force kept\n');
    assert.deepEqual(readdirOf(home).sort(), ['.config', 'agent-scratch', 'sites', 'work']);
  });

  it('run without HOME: says so and exits with 1', async () => {
    assert.deepEqual(await program(['run']), {
      code: 1,
      stdout: '',
      stderr: 'HOME 환경 변수가 없거나 절대 경로가 아닙니다.\n',
    });
  });

  it('run in a home without a configuration: the daemon says which file it cannot read, exits with 1 and leaves no lock', async () => {
    const home = scratch();
    const { configDir, stateDir } = bridgePaths(home);
    const result = await program(['run'], { HOME: home });
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `invalid configuration in ${join(configDir, 'config.json')}:\n  (file): cannot be read (ENOENT)\n`,
    });
    assert.deepEqual(readdirOf(stateDir), []);
  });

  /**
   * Start `node src/cli.ts` with these arguments; nothing it prints is read until the test does.
   * `closed` resolves with the exit code once the program has ended and its outputs are closed.
   */
  const startProgram = (
    args: readonly string[],
    env: Record<string, string> = {},
  ): { child: ChildProcess; closed: Promise<number | null> } => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: '/usr/bin:/bin', ...env },
      cwd: scratch(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const closed = new Promise<number | null>((resolveClosed, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolveClosed(code));
    });
    return { child, closed };
  };

  it('run with a configuration full of mistakes: every line the daemon printed reaches a reader that is slow to read', async () => {
    const home = scratch();
    const { configDir, stateDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true });
    // Many times more lines than a pipe and its reader hold between them.
    const keys = Array.from({ length: 20_000 }, (_, index) => `unknown_${String(index).padStart(5, '0')}`);
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify(Object.fromEntries(keys.map((key) => [key, 1]))),
    );

    const { child, closed } = startProgram(['run'], { HOME: home });
    let ended = false;
    closed.then(
      () => {
        ended = true;
      },
      () => {
        ended = true;
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    // On macOS a pipe takes what fits into it and the rest waits inside the program (measured:
    // without the flush before the exit, a reader that was slow got the beginning and no more).
    // So the reader stops reading until the daemon has taken its lock and given it back, which is
    // after its last line, and a moment longer: by then the program waits for its output to
    // leave, or has ended without it. Elsewhere the lines are read as they come.
    if (process.platform === 'darwin') {
      child.stderr?.pause();
      const lockFile = join(stateDir, LOCK_FILE);
      const patience = Date.now() + 20_000;
      let held = false;
      while (!ended && Date.now() < patience) {
        if (existsSync(lockFile)) held = true;
        else if (held) break;
        await delay(2);
      }
      await Promise.race([closed, delay(300)]);
      child.stderr?.resume();
    }

    assert.equal(await closed, 1);
    assert.equal(stdout, '');
    const lines = linesOf(stderr);
    assert.equal(lines[0], `invalid configuration in ${join(configDir, 'config.json')}:`);
    assert.equal(
      lines.filter((line) => /^ {2}unknown_[0-9]{5}: unknown key$/.test(line)).length,
      keys.length,
    );
    assert.equal(stderr.endsWith('\n'), true);
    assert.deepEqual(readdirOf(stateDir), []);
  });

  it('run with its output in a pipe: the log of the bridge is not mirrored to it', async (t) => {
    const home = scratch();
    const { configDir, stateDir } = bridgePaths(home);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, 'agent-scratch'));
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        machine: { name: 'test' },
        slack: { teamId: 'T0000000001', ownerUserId: 'U0000000001', logChannelId: null },
        defaults: { agent: 'claude', project: 'scratch' },
        projects: { scratch: { path: '~/agent-scratch' } },
        agents: { claude: { model: 'a-model', region: 'us-east-1' } },
      }),
    );
    writeFileSync(
      join(configDir, 'slack.env'),
      'SLACK_BOT_TOKEN=not-a-token\nSLACK_APP_TOKEN=not-a-token\n',
      {
        mode: 0o600,
      },
    );
    writeFileSync(join(configDir, 'agent.env'), 'AWS_BEARER_TOKEN_BEDROCK=not-a-key\n', { mode: 0o600 });
    // A bridge that cannot write its health file says so in its log, and one that cannot read its
    // state file does not start: a line is logged, and the bridge never comes near the network.
    mkdirSync(join(stateDir, 'health.json'), { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'state.json'), '{');

    const result = await program(['run'], { HOME: home });
    assert.equal(result.code, 1);
    assert.equal(linesOf(result.stderr).length, 1, 'the daemon says why the bridge did not start');
    let log = '';
    try {
      log = readFileSync(join(stateDir, 'logs', 'bridge.log'), 'utf8');
    } catch {
      // No log was begun.
    }
    if (!/"msg":"[^"]+"/.test(log)) {
      t.skip('this bridge logs nothing before it fails to start, so there is nothing a mirror could show');
      return;
    }
    assert.equal(result.stdout, '', 'the line is in the log and not on an output that is no terminal');
  });

  it('run while a daemon of the account runs: says so with its process id, exits with 3 and leaves the lock alone', async () => {
    const home = scratch();
    const { stateDir } = bridgePaths(home);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // This test process plays the daemon that runs: the lock names it and the boot of this machine.
    const bootId = (await createProcessPort().bootId()) ?? null;
    const lock = `${JSON.stringify({ pid: process.pid, bootId, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    writeFileSync(join(stateDir, LOCK_FILE), lock, { mode: 0o600 });

    assert.deepEqual(await program(['run'], { HOME: home }), {
      code: EXIT.alreadyRunning,
      stdout: '',
      stderr: `another daemon is running (pid ${process.pid})\n`,
    });
    assert.equal(EXIT.alreadyRunning, 3);
    assert.equal(readFileSync(join(stateDir, LOCK_FILE), 'utf8'), lock);
    assert.deepEqual(readdirOf(stateDir), [LOCK_FILE]);
  });

  /**
   * Run `node src/cli.ts` with its input at its end, and gather what it printed. A conversation
   * that began would end at once over the missing input, with lines of its own.
   */
  const programWithoutInput = async (
    args: readonly string[],
    env: Record<string, string>,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    const { child, closed } = startProgram(args, env);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    return { code: await closed, stdout, stderr };
  };

  it('init --force while a daemon of the account runs that the service runs: says so with its process id, names service stop, asks nothing and exits with 1', async () => {
    const home = scratch();
    const { stateDir } = bridgePaths(home);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // This test process plays the daemon that runs: the lock names it and the boot of this machine.
    const bootId = (await createProcessPort().bootId()) ?? null;
    const lock = `${JSON.stringify({ pid: process.pid, bootId, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    writeFileSync(join(stateDir, LOCK_FILE), lock, { mode: 0o600 });
    // The program is the command line run by an entry file of the test's own, whose service
    // manager is a stand-in that says the service runs that process: beside a daemon the command
    // asks how the service stands, and no test may ask that of the real account.
    const entry = join(scratch(), 'entry.mjs');
    writeFileSync(
      entry,
      [
        `import { createCommands, processWiring, runAsProgram } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
        `const service = { status: async () => ({ loaded: true, running: true, pid: ${process.pid} }) };`,
        'const wiring = { ...processWiring(), launchd: () => service, systemd: () => service };',
        'await runAsProgram({ init: createCommands(wiring).init });',
      ].join('\n'),
    );
    const child = spawn(process.execPath, [entry, 'init', '--force'], {
      env: { PATH: '/usr/bin:/bin', HOME: home },
      cwd: scratch(),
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
    const code = await new Promise<number | null>((resolveClosed, reject) => {
      child.once('error', reject);
      child.once('close', resolveClosed);
    });

    assert.deepEqual(
      { code, stdout, stderr },
      {
        code: 1,
        stdout: '',
        stderr: [
          `데몬이 실행 중이어서 init --force를 시작하지 않았습니다 (pid ${process.pid}).`,
          'service stop으로 데몬을 멈춘 뒤 다시 실행해 주세요.',
          '',
        ].join('\n'),
      },
    );
    assert.equal(readFileSync(join(stateDir, LOCK_FILE), 'utf8'), lock, 'the lock is not taken');
    assert.deepEqual(readdirOf(stateDir), [LOCK_FILE]);
    assert.deepEqual(readdirOf(home), ['.local'], 'nothing of a setup was begun');
  });

  it('init --force when what lies under the name of the lock is no lock: says that it cannot tell, asks nothing and exits with 1', async () => {
    const home = scratch();
    const { stateDir } = bridgePaths(home);
    mkdirSync(join(stateDir, LOCK_FILE), { recursive: true, mode: 0o700 });

    assert.deepEqual(await programWithoutInput(['init', '--force'], { HOME: home }), {
      code: 1,
      stdout: '',
      stderr: [
        '데몬이 실행 중인지 확인하지 못해 init --force를 시작하지 않았습니다 (Error, EISDIR).',
        `${join(stateDir, LOCK_FILE)} 경로에 있는 것을 확인해 주세요.`,
        '',
      ].join('\n'),
    });
    assert.deepEqual(readdirOf(home), ['.local'], 'nothing of a setup was begun');
  });

  describe('a deploy that holds, in a process of its own', () => {
    const NOT_INTERRUPTED = '서비스를 멈추고 다시 시작하는 사이에는 배포를 중단할 수 없습니다.';

    /**
     * The deploy command on the signals of a process of its own. The deploy it runs holds and
     * prints `holding`, lets go when the gate file appears and prints `let go`, and then stays
     * at work for longer than the test takes.
     */
    const HOLDER = `
      import { existsSync } from 'node:fs';
      import { createCommands, main, processWiring } from ${JSON.stringify(pathToFileURL(CLI).href)};

      const [gate] = process.argv.slice(2);
      const wiring = processWiring();
      wiring.modules.deploy = async () => ({
        async deploy(deps) {
          const letGo = deps.hold();
          process.stdout.write('holding\\n');
          while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 5));
          letGo();
          process.stdout.write('let go\\n');
          await new Promise((resolve) => setTimeout(resolve, 120_000));
          return { outcome: 'failed', reason: 'unhealthy' };
        },
      });
      const code = await main(
        {
          argv: ['deploy'],
          env: { HOME: process.env.HOME, PATH: process.env.PATH },
          print: (line) => process.stdout.write(line + '\\n'),
          printError: (line) => process.stderr.write(line + '\\n'),
          isTerminal: false,
          root: process.cwd(),
          platform: 'linux',
        },
        { deploy: createCommands(wiring).deploy },
      );
      process.exit(code);
    `;

    for (const last of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) {
      it(`is ended by none of SIGINT, SIGTERM and SIGHUP and says so once; when it has let go, ${last} ends it as before`, async () => {
        const dir = scratch();
        const script = join(dir, 'holder.mjs');
        writeFileSync(script, HOLDER);
        const gate = join(dir, 'gate');
        const child = spawn(process.execPath, [script, gate], {
          env: { PATH: '/usr/bin:/bin', HOME: dir },
          cwd: dir,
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
        const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveEnded, reject) => {
            child.once('error', reject);
            child.once('close', (code, signal) => resolveEnded({ code, signal }));
          },
        );
        const runs = (): boolean => child.exitCode === null && child.signalCode === null;
        /** Whether the condition came to hold while the process ran, within twenty seconds. */
        const comes = async (condition: () => boolean): Promise<boolean> => {
          const patience = Date.now() + 20_000;
          while (!condition() && runs() && Date.now() < patience) await delay(5);
          return condition();
        };

        assert.equal(await comes(() => stdout.includes('holding\n')), true, stderr);
        child.kill('SIGINT');
        assert.equal(await comes(() => stderr.includes('\n')), true, 'the first signal is answered');
        child.kill('SIGTERM');
        child.kill('SIGHUP');
        child.kill('SIGINT');
        // Long enough for a signal that still ended the process to have done so.
        await delay(300);
        assert.equal(runs(), true, 'no signal ended the process while it held');
        assert.equal(stderr, `${NOT_INTERRUPTED}\n`, 'the line was said once');

        writeFileSync(gate, '');
        assert.equal(await comes(() => stdout.includes('let go\n')), true, stderr);
        child.kill(last);
        // A process the signal did not end is not waited for longer than this.
        const outcome = await Promise.race([ended, delay(10_000, 'still running', { ref: false })]);
        assert.deepEqual(outcome, { code: null, signal: last }, 'the signal ends the process itself');
        assert.equal(stderr, `${NOT_INTERRUPTED}\n`);
        assert.equal(stdout, 'holding\nlet go\n');
      });
    }

    /**
     * The deploy command with a program of the test's own in the place of launchctl. The deploy
     * it runs holds, prints `holding`, asks the service whether it is loaded and prints the answer.
     */
    const ASKING = `
      import { createCommands, main, processWiring, runProgram } from ${JSON.stringify(pathToFileURL(CLI).href)};

      const [stand, starts] = process.argv.slice(2);
      const wiring = processWiring((command, args, options) => runProgram(stand, [starts, ...args], options));
      wiring.modules.deploy = async () => ({
        async deploy(deps) {
          const letGo = deps.hold();
          process.stdout.write('holding\\n');
          process.stdout.write('the service answered: ' + (await deps.service.loaded()) + '\\n');
          letGo();
          return { outcome: 'deployed', sha: '0'.repeat(40), version: '0.0.0', started: false };
        },
      });
      const code = await main(
        {
          argv: ['deploy'],
          env: { HOME: process.env.HOME, PATH: process.env.PATH },
          print: (line) => process.stdout.write(line + '\\n'),
          printError: (line) => process.stderr.write(line + '\\n'),
          isTerminal: false,
          root: process.cwd(),
          platform: 'darwin',
        },
        { deploy: createCommands(wiring).deploy },
      );
      process.exit(code);
    `;

    it('does not lose a call of launchctl to a signal the terminal sends to all its processes: the call is made again', async () => {
      const dir = scratch();
      const script = join(dir, 'asking.mjs');
      writeFileSync(script, ASKING);
      // What stands in for launchctl notes that it was started and then takes a second to answer.
      const stand = join(dir, 'launchctl');
      const starts = join(dir, 'starts');
      writeFileSync(stand, '#!/bin/sh\necho "$2" >> "$1"\nexec /bin/sleep 1\n');
      chmodSync(stand, 0o755);
      // The service of this home runs the release link, so the deploy is handed the service.
      const definition = plistPath(dir, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(definition), { recursive: true });
      writeFileSync(
        definition,
        launchdPlist({
          label: DEFAULT_SERVICE_LABEL,
          node: process.execPath,
          entry: join(bridgePaths(dir).installDir, 'current', 'src', 'cli.ts'),
          args: ['run'],
          workingDirectory: join(bridgePaths(dir).installDir, 'current'),
          home: dir,
          path: '/usr/bin:/bin',
          outputDir: join(bridgePaths(dir).stateDir, 'logs'),
        }),
      );

      // The command leads a process group of its own, as it does under a terminal.
      const child = spawn(process.execPath, [script, stand, starts], {
        env: { PATH: '/usr/bin:/bin', HOME: dir },
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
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
      const ended = new Promise<number | null>((resolveEnded, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolveEnded(code));
      });
      const started = (): string => (existsSync(starts) ? readFileSync(starts, 'utf8') : '');
      // Until the deploy holds and its first call is under way, as long as the command runs.
      const underWay = (): boolean => started() !== '' && stdout !== '';
      const patience = Date.now() + 20_000;
      while (!underWay() && child.exitCode === null && Date.now() < patience) await delay(5);
      assert.equal(started(), 'print\n', stderr);
      assert.equal(stdout, 'holding\n');
      assert.ok(child.pid !== undefined);

      // What a terminal does for Ctrl-C: the signal goes to the command and to what it started.
      process.kill(-child.pid, 'SIGINT');

      assert.equal(await Promise.race([ended, delay(20_000, 'still running', { ref: false })]), 0, stderr);
      assert.equal(stdout, 'holding\nthe service answered: true\n');
      assert.equal(stderr, `${NOT_INTERRUPTED}\n`);
      assert.equal(started(), 'print\nprint\n', 'the call that the signal ended was made once more');
    });
  });

  describe('a reader that has gone away: the program ends with its exit code and says nothing on the other output', () => {
    const gone: readonly (readonly [string, 'stdout' | 'stderr', 'stdout' | 'stderr', number])[] = [
      ['--help', 'stdout', 'stderr', 0],
      ['nonsense', 'stderr', 'stdout', 2],
    ];
    for (const [word, closedOutput, otherOutput, code] of gone) {
      it(`${word}, with nobody reading the ${closedOutput}`, async () => {
        const { child, closed } = startProgram([word]);
        child[closedOutput]?.destroy();
        let other = '';
        child[otherOutput]?.setEncoding('utf8').on('data', (chunk: string) => {
          other += chunk;
        });
        assert.deepEqual({ code: await closed, other }, { code, other: '' });
      });
    }
  });

  it('an error nothing caught while a command runs: the program names it, keeps its message to itself and exits with 1', async () => {
    // Loaded before the program. It throws once, outside everything the program awaits, right
    // after the first line the program writes to its error output.
    const thrower = `
      const write = process.stderr.write;
      let thrown = false;
      process.stderr.write = function (...args) {
        if (!thrown) {
          thrown = true;
          queueMicrotask(() => {
            throw new Error(${JSON.stringify(`nobody catches this ${MARKER}`)});
          });
        }
        return write.apply(this, args);
      };
    `;
    const result = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolveRun) => {
      execFile(
        process.execPath,
        [`--import=data:text/javascript,${encodeURIComponent(thrower)}`, CLI, 'nonsense'],
        { env: { PATH: '/usr/bin:/bin' }, cwd: scratch(), encoding: 'utf8', timeout: 100_000 },
        (error, stdout, stderr) => resolveRun({ code: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `${usage()}명령을 끝내지 못했습니다 (Error).\n`,
    });
  });

  it('does nothing when it is imported instead of run', async () => {
    const result = await new Promise<{ code: unknown; stdout: string; stderr: string }>((resolveRun) => {
      execFile(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `const before = process.eventNames().length;
           await import(${JSON.stringify(pathToFileURL(CLI).href)});
           console.log('imported', process.eventNames().length - before, process.exitCode ?? 'no exit code');`,
          'nonsense',
        ],
        { env: { PATH: '/usr/bin:/bin' }, cwd: scratch(), encoding: 'utf8', timeout: 100_000 },
        (error, stdout, stderr) => resolveRun({ code: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
    assert.deepEqual(result, { code: 0, stdout: 'imported 0 no exit code\n', stderr: '' });
  });
});

describe('runAsProgram, called by an entry file of its own', { timeout: 120_000 }, () => {
  /**
   * An entry file in a directory of the test's own: it imports the command line by the address
   * of its file and runs it as the program, with what `call` hands `runAsProgram`.
   */
  const entryOf = (call: string): string => {
    const file = join(scratch(), 'entry.mjs');
    writeFileSync(
      file,
      [
        "import { writeFileSync } from 'node:fs';",
        `import { runAsProgram } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
        `await runAsProgram(${call});`,
        "process.stdout.write('the program was not ended\\n');",
      ].join('\n'),
    );
    return file;
  };

  /** Start an entry file with these arguments and nothing of this process's environment. */
  const startEntry = (
    entry: string,
    args: readonly string[],
  ): { child: ChildProcess; closed: Promise<number | null> } => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: { PATH: '/usr/bin:/bin' },
      cwd: scratch(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const closed = new Promise<number | null>((resolveClosed, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolveClosed(code));
    });
    return { child, closed };
  };

  /** Run an entry file to its end and gather what it printed. */
  const runEntry = async (
    entry: string,
    args: readonly string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    const { child, closed } = startEntry(entry, args);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    return { code: await closed, stdout, stderr };
  };

  /** A command of the entry in the place of `version`: it says a line on each output and ends with 7. */
  const REPLACED = `{
    version: async ({ io, args }) => {
      io.print('the command of the entry, with ' + args.length + ' arguments');
      io.printError('said by the command of the entry');
      return 7;
    },
  }`;

  it('ends the process with the exit code of the command, which is the one the entry handed in', async () => {
    assert.deepEqual(await runEntry(entryOf(REPLACED), ['version']), {
      code: 7,
      stdout: 'the command of the entry, with 0 arguments\n',
      stderr: 'said by the command of the entry\n',
    });
  });

  it('runs the real program around the one command that was replaced: the usage, and the exit codes of the command line', async () => {
    const entry = entryOf(REPLACED);
    assert.deepEqual(await runEntry(entry, ['--help']), { code: 0, stdout: usage(), stderr: '' });
    assert.deepEqual(await runEntry(entry, ['nonsense']), { code: 2, stdout: '', stderr: usage() });
    assert.deepEqual(await runEntry(entry, ['version', '--loud']), { code: 2, stdout: '', stderr: usage() });
    assert.deepEqual(await runEntry(entry, ['run']), {
      code: 1,
      stdout: '',
      stderr: 'HOME 환경 변수가 없거나 절대 경로가 아닙니다.\n',
    });
  });

  it('runs the real commands where the entry hands in none', async () => {
    assert.deepEqual(await runEntry(entryOf(''), ['version']), {
      code: 0,
      stdout: `slack-agent-bridge ${bridgeVersion(REPO)}\n`,
      stderr: '',
    });
  });

  it('runs the command line the entry names in place of the arguments of the process', async () => {
    assert.deepEqual(
      await runEntry(entryOf(`${REPLACED}, ['version']`), ['nonsense', 'of', 'the', 'entry']),
      {
        code: 7,
        stdout: 'the command of the entry, with 0 arguments\n',
        stderr: 'said by the command of the entry\n',
      },
    );
  });

  describe('ends only when everything the command printed on both outputs has left the process, also into a pipe that is read late', () => {
    const count = 20_000;
    for (const late of ['stdout', 'stderr'] as const) {
      const early = late === 'stdout' ? 'stderr' : 'stdout';
      it(`the ${late} is read last`, async () => {
        const done = join(scratch(), 'done');
        // Many times more lines on each output than a pipe and its reader hold between them.
        const entry = entryOf(`{
          version: async ({ io }) => {
            for (let index = 0; index < ${count}; index += 1) {
              const line = String(index).padStart(6, '0') + ' ' + 'x'.repeat(60);
              io.print('stdout ' + line);
              io.printError('stderr ' + line);
            }
            writeFileSync(${JSON.stringify(done)}, '');
            return 3;
          },
        }`);
        const { child, closed } = startEntry(entry, ['version']);
        let ended = false;
        closed.then(
          () => {
            ended = true;
          },
          () => {
            ended = true;
          },
        );
        const printed = { stdout: '', stderr: '' };
        for (const name of ['stdout', 'stderr'] as const) {
          child[name]?.setEncoding('utf8').on('data', (chunk: string) => {
            printed[name] += chunk;
          });
        }
        // On macOS a pipe takes what fits into it and the rest waits inside the program. So nothing
        // is read until the command has returned; then one output is read to its end, and the other
        // only a moment after that. By then the program waits for that output to leave, or has
        // ended without it. Elsewhere the lines are read as they come.
        if (process.platform === 'darwin') {
          child.stdout?.pause();
          child.stderr?.pause();
          const patience = Date.now() + 20_000;
          while (!ended && !existsSync(done) && Date.now() < patience) await delay(2);
          child[early]?.resume();
          const whole = (): boolean =>
            linesOf(printed[early]).length >= count && printed[early].endsWith('\n');
          while (!ended && !whole() && Date.now() < patience) await delay(2);
          await Promise.race([closed, delay(300)]);
          child[late]?.resume();
        }

        assert.equal(await closed, 3);
        for (const name of ['stdout', 'stderr'] as const) {
          const lines = linesOf(printed[name]);
          assert.equal(lines.length, count, `every line of the ${name} arrived`);
          assert.equal(lines.at(-1), `${name} ${String(count - 1).padStart(6, '0')} ${'x'.repeat(60)}`);
          assert.equal(printed[name].endsWith('\n'), true);
        }
      });
    }
  });

  describe('names an error nothing caught while the command runs, keeps its message to itself and ends the process with 1', () => {
    const thrown: readonly (readonly [string, string, string])[] = [
      [
        'an error that is thrown outside everything the command awaits',
        `setTimeout(() => {
          throw new Error(${JSON.stringify(`nobody catches this ${MARKER}`)});
        }, 0);`,
        '명령을 끝내지 못했습니다 (Error).\n',
      ],
      [
        'a promise that rejects and that nobody holds',
        `Promise.reject(new TypeError(${JSON.stringify(`nobody holds this ${MARKER}`)}));`,
        '명령을 끝내지 못했습니다 (TypeError).\n',
      ],
    ];
    for (const [name, statement, said] of thrown) {
      it(name, async () => {
        // The command never comes back: only the error ends the program.
        const entry = entryOf(`{
          version: () =>
            new Promise(() => {
              ${statement}
              setTimeout(() => {}, 60_000);
            }),
        }`);
        assert.deepEqual(await runEntry(entry, ['version']), { code: 1, stdout: '', stderr: said });
      });
    }
  });
});

/** The names in a directory, or none when it does not exist. */
function readdirOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
