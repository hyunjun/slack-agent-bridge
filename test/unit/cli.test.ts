import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { installedVersion } from '../../src/adapters/binaries.ts';
import type { BaseEnv } from '../../src/adapters/env.ts';
import { createProcessPort } from '../../src/adapters/processes.ts';
import { probeSandbox } from '../../src/adapters/sandbox-probe.ts';
import {
  createLaunchdService,
  DEFAULT_SERVICE_LABEL,
  EXIT_TIMEOUT_SEC,
  type LaunchdService,
  type ServiceSpec,
  type ServiceStatus,
} from '../../src/adapters/service-launchd.ts';
import type { TerminalPrompter } from '../../src/adapters/terminal.ts';
import {
  baseEnvOf,
  CliError,
  type CliIo,
  type Commands,
  createCommands,
  endOnUncaught,
  LAUNCHCTL_ENV,
  type Modules,
  main,
  pairingCode,
  pinnedAgent,
  printedVersion,
  processExists,
  processHost,
  processWiring,
  runProgram,
  usage,
  type Wiring,
} from '../../src/cli.ts';
import { bridgePaths, type Config } from '../../src/config.ts';
import { type DaemonOptions, EXIT, LOCK_FILE, runDaemon } from '../../src/daemon.ts';
import type { DeployDeps, DeployResult } from '../../src/deploy.ts';
import type { DoctorDeps, DoctorReport } from '../../src/doctor.ts';
import type { InitDeps, InitResult, PairingOptions } from '../../src/init.ts';
import type { LiveCheckDeps } from '../../src/live-check.ts';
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
      'doctor [--offline] [--live]',
      'init [--force]',
      'service install [--dev]',
      'service uninstall',
      'service restart',
      'service status',
      'deploy [--force] [--no-ci-check]',
      'version',
      'help, --help, -h',
    ]) {
      assert.ok(
        linesOf(text).some((line) => line.trimStart().startsWith(word)),
        `the usage names ${word}`,
      );
    }
    for (const line of linesOf(text)) assert.equal(/\p{Cc}/u.test(line), false, line);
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
      ['init'],
      ['init', '--force'],
      ['service', 'install'],
      ['service', 'install', '--dev'],
      ['service', 'uninstall'],
      ['service', 'restart'],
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
      ['doctor with a value for an option', ['doctor', '--offline=1']],
      ['doctor with an empty argument', ['doctor', '']],
      ['doctor with two dashes', ['doctor', '--']],
      ['init with an unknown option', ['init', '--dev']],
      ['init with an option twice', ['init', '--force', '--force']],
      ['init with an argument', ['init', 'again']],
      ['service without a subcommand', ['service']],
      ['service with an unknown subcommand', ['service', 'start']],
      ['service with the option before the subcommand', ['service', '--dev', 'install']],
      ['service with only an option', ['service', '--dev']],
      ['service with an option of another subcommand', ['service', 'uninstall', '--dev']],
      ['service with two subcommands', ['service', 'install', 'status']],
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
  } = {},
): { launchd: Wiring['launchd']; calls: { method: string; home: string; argument: unknown }[] } {
  const calls: { method: string; home: string; argument: unknown }[] = [];
  const answer = (method: keyof NonNullable<typeof fields.fail>, home: string, argument: unknown): void => {
    calls.push({ method, home, argument });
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
    launchd: () => assert.fail('the service is not to be touched here'),
    sandbox: async () => assert.fail('the sandbox is not to be tried here'),
    agentVersion: () => assert.fail('no agent binary is to be asked here'),
    runDaemon: async () => assert.fail('the daemon is not to be run here'),
    terminal: () => assert.fail('the terminal is not to be touched here'),
    ...rest,
    modules: {
      doctor: refuse('doctor'),
      slackCheck: refuse('slack-check'),
      liveCheck: refuse('live-check'),
      init: refuse('init'),
      terminal: refuse('terminal'),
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

  describe('on a platform without a service manager it knows: says so and exits with 1', () => {
    for (const platform of ['linux', 'win32', 'freebsd'] as const) {
      for (const action of [['install'], ['install', '--dev'], ['uninstall'], ['restart'], ['status']]) {
        it(`${platform}: service ${action.join(' ')}`, async () => {
          const result = await runReal(['service', ...action], testWiring(), { platform, env: {} });
          assert.equal(result.code, EXIT.failed);
          assert.deepEqual(result.err, ['이 플랫폼에서는 아직 서비스를 지원하지 않습니다.']);
          assert.deepEqual(result.out, []);
        });
      }
    }
  });

  it('install: runs `run` from the current release with this Node binary and a PATH of absolute entries, each once', async () => {
    const home = homeWithRelease();
    const { installDir, stateDir } = bridgePaths(home);
    const stub = stubLaunchd();
    const result = await runReal(['service', 'install'], testWiring({ launchd: stub.launchd }), {
      root: programRoot(),
      env: { HOME: home, PATH: ':/opt/node/bin:relative:/usr/bin:/opt/node/bin:./x:/bin:', [MARKER]: MARKER },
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
      outputDir: join(stateDir, 'logs'),
    };
    assert.deepEqual(stub.calls, [{ method: 'install', home, argument: spec }]);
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
        assert.deepEqual(stub.calls, []);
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
      const result = await runReal(['service', 'install', '--dev'], testWiring({ launchd: stub.launchd }), {
        root,
        env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'ko_KR.UTF-8' },
      });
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
      assert.deepEqual(stub.calls, [{ method: 'install', home, argument: spec }]);
      assert.deepEqual(result.out, ['서비스를 설치했습니다.', '이 디렉터리의 코드로 실행합니다.']);
    }
  });

  it('install: leaves a LANG that cannot be passed on out of the definition', async () => {
    const stub = stubLaunchd();
    const home = scratch();
    await runReal(['service', 'install', '--dev'], testWiring({ launchd: stub.launchd }), {
      root: programRoot(),
      env: { HOME: home, PATH: '/usr/bin', LANG: 'C\n' },
    });
    assert.equal(Object.hasOwn(stub.calls[0]?.argument as object, 'lang'), false);
  });

  describe('needs HOME, and PATH to install: says which is unusable and exits with 1', () => {
    const cases: readonly (readonly [readonly string[], Record<string, string>, RegExp])[] = [
      [['install'], { PATH: '/usr/bin' }, /^HOME /],
      [['install', '--dev'], { HOME: 'relative', PATH: '/usr/bin' }, /^HOME /],
      [['install', '--dev'], { HOME: '/home/user' }, /^PATH /],
      [['install', '--dev'], { HOME: '/home/user', PATH: 'bin' }, /^PATH /],
      [['uninstall'], { PATH: '/usr/bin' }, /^HOME /],
      [['restart'], { HOME: '' }, /^HOME /],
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

  it('uninstall, restart and status need no PATH', async () => {
    for (const action of ['uninstall', 'restart', 'status']) {
      const stub = stubLaunchd({ status: { loaded: true, running: true } });
      const result = await runReal(['service', action], testWiring({ launchd: stub.launchd }), {
        env: { HOME: '/home/user' },
      });
      assert.equal(result.code, EXIT.ok, action);
      assert.deepEqual(stub.calls, [{ method: action, home: '/home/user', argument: 'slack-agent-bridge' }]);
    }
  });

  it('uninstall and restart say what they did', async () => {
    const uninstall = await runReal(['service', 'uninstall'], testWiring({ launchd: stubLaunchd().launchd }));
    assert.deepEqual(
      [uninstall.code, uninstall.out, uninstall.err],
      [EXIT.ok, ['서비스를 제거했습니다.'], []],
    );
    const restart = await runReal(['service', 'restart'], testWiring({ launchd: stubLaunchd().launchd }));
    assert.deepEqual(
      [restart.code, restart.out, restart.err],
      [EXIT.ok, ['서비스를 다시 시작했습니다.'], []],
    );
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

  describe('names the verb and the exit code of every refusal the launchd adapter itself reports', () => {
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
    const cases: readonly (readonly [readonly string[], Answers, readonly string[]])[] = [
      [
        ['status'],
        { print: { code: 1 } },
        ['서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [
        ['status'],
        { print: { code: 127 } },
        ['서비스 상태를 확인하지 못했습니다 (launchctl print 종료 코드 127).'],
      ],
      [
        ['restart'],
        { kickstart: UNKNOWN },
        [
          '서비스를 다시 시작하지 못했습니다 (launchctl kickstart 종료 코드 113).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      ],
      [
        ['install', '--dev'],
        { print: UNKNOWN, bootstrap: { code: 5 } },
        ['서비스를 설치하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
      ],
      [
        ['install', '--dev'],
        { print: { code: 1 } },
        ['서비스를 설치하지 못했습니다 (launchctl print 종료 코드 1).'],
      ],
      [
        ['uninstall'],
        { print: LOADED, bootout: { code: 36 } },
        ['서비스를 제거하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      ],
    ];
    for (const [action, answers, lines] of cases) {
      it(`service ${action.join(' ')}: ${lines[0]}`, async () => {
        const home = scratch();
        const result = await runReal(['service', ...action], testWiring({ launchd: adapterWith(answers) }), {
          root: programRoot(),
          env: { HOME: home, PATH: '/usr/bin:/bin' },
        });
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, lines);
        assert.deepEqual(result.out, []);
      });
    }
  });

  describe('says what launchd answered when it refuses, and nothing else of the error', () => {
    const refusal = (verb: string, code: number): Error =>
      new Error(`launchd did not load the service (launchctl ${verb} exited with ${code})`);
    const cases: readonly (readonly [readonly string[], string, unknown, readonly string[]])[] = [
      [
        ['install', '--dev'],
        'install',
        refusal('bootstrap', 5),
        ['서비스를 설치하지 못했습니다 (launchctl bootstrap 종료 코드 5).'],
      ],
      [
        ['install', '--dev'],
        'install',
        Object.assign(new Error(`EACCES: permission denied, open '/home/user/${MARKER}'`), {
          code: 'EACCES',
        }),
        ['서비스를 설치하지 못했습니다 (Error, EACCES).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new Error(`PATH must not hold control characters ${MARKER}`),
        ['서비스를 설치하지 못했습니다 (Error).'],
      ],
      [
        ['install', '--dev'],
        'install',
        new Error(`${MARKER} (launchctl bootstrap exited with 5) and more`),
        ['서비스를 설치하지 못했습니다 (Error).'],
      ],
      [
        ['uninstall'],
        'uninstall',
        refusal('bootout', 36),
        ['서비스를 제거하지 못했습니다 (launchctl bootout 종료 코드 36).'],
      ],
      [
        ['restart'],
        'restart',
        refusal('kickstart', 113),
        [
          '서비스를 다시 시작하지 못했습니다 (launchctl kickstart 종료 코드 113).',
          '서비스가 설치되어 있는지 service status로 확인해 주세요.',
        ],
      ],
      [['status'], 'status', new TypeError(MARKER), ['서비스 상태를 확인하지 못했습니다 (TypeError).']],
      [['status'], 'status', MARKER, ['서비스 상태를 확인하지 못했습니다 (string).']],
    ];
    for (const [action, method, error, lines] of cases) {
      it(`service ${action.join(' ')}: ${lines[0]}`, async () => {
        const stub = stubLaunchd({ fail: { [method]: error } });
        const result = await runReal(['service', ...action], testWiring({ launchd: stub.launchd }), {
          root: programRoot(),
          env: { HOME: scratch(), PATH: '/usr/bin:/bin' },
        });
        assert.equal(result.code, EXIT.failed);
        assert.deepEqual(result.err, lines);
        assert.deepEqual(result.out, []);
        assert.equal(result.err.join('\n').includes(MARKER), false);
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

  it('gives the daemon the error output to print its own lines to', async () => {
    const { seen, out, err } = await runWith();
    seen[0]?.host.print('another daemon is running (pid 4242)');
    assert.deepEqual(err, ['another daemon is running (pid 4242)']);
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

  describe('asks Slack unless it is offline, makes the real turn only when live, and looks at the service on macOS', () => {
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
      [[], 'linux', { slack: true, live: false, service: false }],
      [['--offline'], 'linux', { slack: false, live: false, service: false }],
      [['--live'], 'linux', { slack: true, live: true, service: false }],
      [['--offline', '--live'], 'linux', { slack: false, live: true, service: false }],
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
      return { home, live };
    };

    it('is made with the home, the base environment and the content of agent.env, and its answer is passed on', async () => {
      const given: { agent: string; config: Config; deps: LiveCheckDeps }[] = [];
      const { home, live } = await liveWith(async (agent, config, deps) => {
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
      assert.doesNotThrow(() => {
        call.deps.logger.info('a line', { key: KEY });
        call.deps.logger.warn('a line');
        call.deps.logger.error('a line');
      });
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
  };

  /** Run `init` with modules that record what they were given; `runInit` ends as the test says. */
  const initWith = async (
    args: readonly string[],
    outcome: InitResult | Error = { outcome: 'configured', files: [] },
    fields: Partial<CliIo> = {},
    onClose: () => void = () => {},
  ) => {
    const seen: Seen = { deps: [], streams: [], paired: [], imported: [], closed: 0, order: [] };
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
        terminal: () => ({ input, output }),
        modules: {
          init: async () => ({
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
          }),
          terminal: async () => ({
            createTerminalPrompter(given, written) {
              seen.streams.push({ input: given, output: written });
              return prompter;
            },
          }),
          slackCheck: async () => ({
            askBotToken: async (token) => ({ ok: false, problem: 'refused', code: token }) as const,
            askAppToken: async () => ({ ok: true }) as const,
          }),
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
    assert.deepEqual(
      await deps.pair(
        { botToken: 'bot', appToken: 'app' },
        { code: '01234567', teamId: 'T0000000001' },
        signal,
      ),
      { userId: 'U0000000001' },
    );
    assert.deepEqual(seen.paired, [
      { botToken: 'bot', appToken: 'app', code: '01234567', teamId: 'T0000000001', signal },
    ]);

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

describe('deploy', { timeout: 30_000 }, () => {
  /** Run `deploy` with a deploy module that records what it was given. */
  const deployWith = async (
    args: readonly string[],
    result: DeployResult = { outcome: 'deployed', sha: SHA, version: '1.2.3+0123456', started: true },
    fields: Partial<CliIo> = {},
    launchd: Wiring['launchd'] = stubLaunchd().launchd,
  ) => {
    const seen: DeployDeps[] = [];
    const run = await runReal(
      ['deploy', ...args],
      testWiring({
        launchd,
        modules: {
          deploy: async () => ({
            async deploy(deps) {
              seen.push(deps);
              return result;
            },
          }),
        },
      }),
      fields,
    );
    return { ...run, seen };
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

  it('hands the deploy the launchd service on macOS, and none elsewhere', async () => {
    const stub = stubLaunchd({ status: { loaded: true, running: false } });
    const mac = await deployWith([], undefined, { platform: 'darwin' }, stub.launchd);
    const service = mac.seen[0]?.service;
    assert.ok(service);
    assert.equal(await service.loaded(), true);
    await service.stop();
    await service.start();
    assert.deepEqual(stub.calls, [
      { method: 'status', home: '/home/user', argument: 'slack-agent-bridge' },
      { method: 'stop', home: '/home/user', argument: 'slack-agent-bridge' },
      { method: 'start', home: '/home/user', argument: 'slack-agent-bridge' },
    ]);
    assert.equal(
      await (await deployWith([], undefined, {}, stubLaunchd().launchd)).seen[0]?.service?.loaded(),
      false,
    );

    const linux = await deployWith([], undefined, { platform: 'linux' }, () =>
      assert.fail('there is no launchd on Linux'),
    );
    assert.equal(linux.code, EXIT.ok);
    assert.equal(linux.seen.length, 1);
    assert.equal(linux.seen[0]?.service, undefined);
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
      terminal: () => ({ input: new PassThrough(), output: new PassThrough() }),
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
        deploy: async () => ({ deploy: async () => ({ outcome: 'refused', reason: 'dirty' }) as const }),
      },
    });
    const lines: readonly (readonly [keyof Commands, ...string[]])[] = [
      ['run'],
      ['doctor', '--live'],
      ['init', '--force'],
      ['service', 'install', '--dev'],
      ['service', 'uninstall'],
      ['service', 'restart'],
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
      ['a program that is ended by a signal', '/bin/sh', ['-c', 'kill -9 $$'], 1, '', ''],
      ['a program that does not exist', '/no/such/program', [], 127, '', ''],
    ];
    for (const [name, command, args, code, stdout, stderr] of cases) {
      it(name, async () => {
        assert.deepEqual(await runProgram(command, args, { env }), { code, stdout, stderr });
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

  it('ends a program that takes longer than its time and answers with a failure', async () => {
    const began = Date.now();
    const result = await runProgram('/bin/sleep', ['20'], { env, timeoutMs: 100 });
    assert.equal(result.code, 1);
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
    assert.deepEqual(Object.keys(wiring.modules).sort(), [
      'deploy',
      'doctor',
      'init',
      'liveCheck',
      'slackCheck',
      'terminal',
    ]);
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
  it('pins Claude Code by the Agent SDK that bundles it, and Codex by its package', () => {
    const patch = installedVersion('@anthropic-ai/claude-agent-sdk').split('.')[2];
    assert.match(patch ?? '', /^[0-9]+$/);
    assert.equal(pinnedAgent('claude', {}).pinned, `2.1.${patch}`);
    assert.equal(pinnedAgent('codex', {}).pinned, installedVersion('@openai/codex'));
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

// ----------------------------------------------------------------------------- as a program

describe('the file run as a program', { timeout: 120_000 }, () => {
  /** Run `node src/cli.ts` with these arguments and nothing of this process's environment. */
  const program = (
    args: readonly string[],
    env: Record<string, string> = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolveRun) => {
      execFile(
        process.execPath,
        [CLI, ...args],
        { env: { PATH: '/usr/bin:/bin', ...env }, cwd: scratch(), encoding: 'utf8', timeout: 100_000 },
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

/** The names in a directory, or none when it does not exist. */
function readdirOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
