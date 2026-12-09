import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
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
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';

import { type ChecksAnswer, commitRuns } from '../../src/adapters/github-checks.ts';
import {
  type CommandResult,
  createLaunchdService,
  DEFAULT_SERVICE_LABEL,
  LaunchdError,
  plistPath,
} from '../../src/adapters/service-launchd.ts';
import { createSystemdService, SystemdError, unitPath } from '../../src/adapters/service-systemd.ts';
import { inspectStateFile, SCHEMA_VERSION } from '../../src/adapters/store-file.ts';
import { bridgePaths } from '../../src/config.ts';
import {
  type DeployDeps,
  type DeployResult,
  deploy,
  HEALTH_POLL_MS,
  HEALTH_TIMEOUT_MS,
  RELEASES_KEPT,
  STATE_BACKUP,
} from '../../src/deploy.ts';
import { type Health, type HealthState, healthFile, writeHealth } from '../../src/health.ts';
import { bridgeVersion, RELEASE_FILE, readRelease, writeRelease } from '../../src/release.ts';

// ----------------------------------------------------------------------------- the machine

/** A commit id of one repeated digit: commits, like versions, are told apart by their first seven. */
const commit = (digit: string): string => digit.repeat(40);

const NEW = commit('a');
const OLD = commit('b');

/** The version a release of the scripted commit gives itself. */
const versionOf = (sha: string): string => `1.2.3+${sha.slice(0, 7)}`;

const NODE = '/opt/node/bin/node';
const T0 = Date.UTC(2026, 5, 1);

/** No deploy here waits in real time. The limit ends a test that hangs, also on a busy machine. */
const LIMIT = { timeout: 120_000 };

/** How often the health file is read again before a wait is given up. */
const NAPS = HEALTH_TIMEOUT_MS / HEALTH_POLL_MS;

/** The files of the scripted commit, as the scripted `tar` unpacks them. `null` is a directory. */
const FILES: Readonly<Record<string, string | null>> = {
  'package.json': `${JSON.stringify({ name: 'slack-agent-bridge', version: '1.2.3' })}\n`,
  'src/cli.ts': '// the command line\n',
};

/** A state file as the store writes it, with one session in each of the phases given. */
const stateText = (phases: readonly string[] = []): string =>
  `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    claims: [],
    sessions: phases.map((phase, index) => ({
      id: `s-${index}`,
      thread: { channel: 'D0000000001', threadTs: `1700000000.00${index}100` },
      agent: 'claude',
      cwd: '/home/user/agent-scratch',
      mode: 'ask',
      phase,
      title: `task ${index}`,
      waiting: [],
      createdAt: T0,
      activeAt: T0,
      processGroups: [],
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    })),
    approvals: [],
    pendingPosts: [],
    values: [],
  })}\n`;

/** The state the machine holds before a deploy: nothing is at work. */
const STATE = stateText(['idle', 'dormant']);

/** What a daemon of the new release makes of the state file once it runs. */
const CHANGED = '{"schemaVersion":2,"written":"by the new release"}\n';

type Call = { command: string; args: readonly string[]; cwd: string | undefined };
type Program = 'head' | 'status' | 'gh' | 'remote' | 'archive' | 'tar' | 'npm' | 'doctor';
type Answer = Partial<CommandResult>;
/** `letGo` is what `hold` returned. */
type Dependency =
  | 'service.loaded'
  | 'service.stop'
  | 'service.start'
  | 'isAlive'
  | 'now'
  | 'sleep'
  | 'say'
  | 'hold'
  | 'letGo';

/**
 * One call of `hold` or of what it returned: the last line said by then, and what the service was
 * asked by then.
 */
type Held = { what: 'hold' | 'let go'; after: string | undefined; service: readonly string[] };

/** One dependency that fails once. */
type Fault = {
  at: Dependency;
  /** Which of its calls fails, counted from the beginning of step 6. */
  nth: number;
  /** `throws` at the call itself; `rejects` through the promise the call returns. */
  how: 'throws' | 'rejects';
  /** What was asked for happened all the same, before the failure. */
  lands?: boolean;
  /** Count the calls from the beginning of the deploy instead. */
  fromStart?: boolean;
};

type Options = {
  force?: boolean;
  ciCheck?: boolean;
  /** `absent`: no service is installed on the machine. Otherwise one is, loaded or not. */
  service?: 'absent';
  /**
   * What a program answers in place of success, also by how it was called. It has done its work
   * first, as far as it does any.
   */
  programs?: Partial<Record<Program, Answer | ((call: Call) => Answer)>>;
  /**
   * A runner that breaks its contract: what it resolves with for a program, made from the answer
   * the program gave, in place of that answer.
   */
  broken?: Partial<Record<Program, (answer: CommandResult) => unknown>>;
  /**
   * What GitHub itself answers about the runs of a commit, asked without `gh`. Without it nobody
   * may ask: a deploy that does has left the script.
   */
  checks?: (remote: string, sha: string) => unknown;
  /** The files of the commit. */
  files?: Readonly<Record<string, string | null>>;
  /** Run the real `git` and `tar`, in a minimal environment. */
  real?: boolean;
  /** What the daemon of a version says of itself once it runs; nothing: it writes no health file. */
  reports?: (version: string) => Partial<Health> | undefined;
  /** Called while the service stops the daemon. */
  onStop?: () => void;
  /** Called when the service has started the daemon of a version. */
  onStart?: (version: string | undefined) => void;
  /** The clock, in place of one that every nap moves on. */
  now?: () => number;
  fault?: Fault;
  /** The terminal is gone from this line on: it takes none of them. */
  goneFrom?: number;
};

/** The line that begins each step from 6 on: it tells in which step a dependency was called. */
const STEP_LINES: readonly (readonly [number, RegExp])[] = [
  [6, /^서비스를 멈춥니다\.$/],
  [7, /^새 릴리스로 전환합니다\.$/],
  [8, /^서비스를 시작하고 /],
  [9, /되돌립니다/],
  [10, /^오래된 릴리스를 정리합니다\.$/],
];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function execute(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  env: Record<string, string>,
): Promise<CommandResult> {
  return new Promise((resolveRun) => {
    execFile(command, [...args], { cwd, env, encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolveRun({ code, stdout, stderr });
    });
  });
}

/**
 * One machine in a temporary directory: a home directory with the real file system, a working
 * copy, scripted programs, a scripted service that runs a scripted daemon, and a clock that
 * every nap moves on.
 */
function machine(options: Options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-deploy-')));
  roots.push(root);
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  mkdirSync(home);
  mkdirSync(checkout);
  const { installDir, stateDir } = bridgePaths(home);
  const releases = join(installDir, 'releases');
  const current = join(installDir, 'current');
  const stateFile = join(stateDir, 'state.json');
  const backup = join(stateDir, STATE_BACKUP);
  const health = healthFile(stateDir);

  const calls: Call[] = [];
  /** Every question put to GitHub itself, without `gh`. */
  const direct: { remote: string; sha: string }[] = [];
  const lines: string[] = [];
  const naps: number[] = [];
  const serviceLog: string[] = [];
  const holds: Held[] = [];
  /** Every call of a dependency from step 6 on, with the step it fell into. */
  const trace: { at: Dependency; nth: number; step: number }[] = [];
  /** Where the script was not followed: a program nobody scripted, a wait without end. */
  const problems: string[] = [];
  const counted = { all: new Map<Dependency, number>(), late: new Map<Dependency, number>() };
  let clock = T0;
  let loaded = false;
  /** The version of the daemon the service runs, and its process id: a new one with every start. */
  let daemon: string | undefined;
  let pid = 4000;
  let late = false;
  let step = 6;
  /** Whether the deploy is held: from `hold` until what it returned is called. */
  let holding = false;
  /** The deploy has let go of its hold: it is over, and calls nothing any more. */
  let over = false;

  /** The environment of the real programs: nothing of this process's own. */
  const environment = {
    PATH: '/usr/bin:/bin',
    HOME: home,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CEILING_DIRECTORIES: root,
    GIT_TERMINAL_PROMPT: '0',
  };

  /** Counts a call and says whether the fault of this machine strikes it. */
  const struck = (name: Dependency): boolean => {
    if (over) problems.push(`${name} was called after the deploy had let go of its hold`);
    const all = (counted.all.get(name) ?? 0) + 1;
    counted.all.set(name, all);
    let nth: number | undefined;
    if (late) {
      nth = (counted.late.get(name) ?? 0) + 1;
      counted.late.set(name, nth);
      trace.push({ at: name, nth, step });
    }
    const fault = options.fault;
    return fault !== undefined && fault.at === name && fault.nth === (fault.fromStart === true ? all : nth);
  };

  /** The message of a failure holds a path, which no line may repeat. */
  const failure = (name: Dependency): Error => new Error(`${name} failed below ${root}`);

  /** A dependency that answers at once. */
  const atOnce = <T>(name: Dependency, effect: () => T): T => {
    if (!struck(name)) return effect();
    if (options.fault?.lands === true) effect();
    throw failure(name);
  };

  /** A dependency that answers with a promise: it can fail at the call or through the promise. */
  const later = <T>(name: Dependency, effect: () => T): Promise<T> => {
    if (!struck(name)) return Promise.resolve(effect());
    if (options.fault?.lands === true) effect();
    if (options.fault?.how === 'rejects') return Promise.reject(failure(name));
    throw failure(name);
  };

  const versionOfCurrent = (): string | undefined => {
    try {
      return bridgeVersion(realpathSync(current));
    } catch {
      return undefined;
    }
  };

  /** What the running daemon says of itself; `otherwise` for a daemon that is asked to stop. */
  const report = (otherwise: Partial<Health> = {}): void => {
    if (!loaded || daemon === undefined) return;
    const said = options.reports === undefined ? {} : options.reports(daemon);
    if (said === undefined) return;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeHealth(health, {
      pid,
      version: daemon,
      startedAt: new Date(T0).toISOString(),
      state: 'connected',
      updatedAt: new Date(clock).toISOString(),
      ...said,
      ...otherwise,
    });
  };

  const programOf = (command: string, args: readonly string[]): Program | undefined => {
    if (command === 'git' && args[0] === 'rev-parse') return 'head';
    if (command === 'git' && args[0] === 'status') return 'status';
    if (command === 'git' && args[0] === 'archive') return 'archive';
    if (command === 'git' && args[0] === 'remote') return 'remote';
    if (command === 'gh' || command === 'tar' || command === 'npm') return command;
    return command === NODE ? 'doctor' : undefined;
  };

  /** What each program leaves behind when it runs. */
  const work = (program: Program, args: readonly string[], cwd: string | undefined): void => {
    if (program === 'archive') {
      const output = args.find((arg) => arg.startsWith('--output='))?.slice('--output='.length);
      if (output === undefined) problems.push('git archive was given no --output');
      else writeFileSync(output, 'the archive of the commit\n');
    }
    if (program === 'tar') {
      const into = args[args.indexOf('-C') + 1];
      if (!args.includes('-C') || into === undefined) {
        problems.push('tar was given no -C');
        return;
      }
      for (const [name, text] of Object.entries(options.files ?? FILES)) {
        mkdirSync(dirname(join(into, name)), { recursive: true });
        if (text === null) mkdirSync(join(into, name));
        else writeFileSync(join(into, name), text);
      }
    }
    if (program === 'npm') {
      if (cwd === undefined) {
        problems.push('npm was given no directory');
        return;
      }
      mkdirSync(join(cwd, 'node_modules', 'dep'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules', 'dep', 'index.js'), 'export {};\n');
    }
  };

  const answers: Record<Program, Answer> = {
    head: { stdout: `${NEW}\n` },
    status: {},
    gh: { stdout: JSON.stringify([{ status: 'completed', conclusion: 'success' }]) },
    // The working copy of these machines has no remote, unless a test gives it one.
    remote: { code: 2, stderr: "error: No such remote 'origin'\n" },
    archive: {},
    tar: {},
    npm: { stdout: 'added 1 package in 1s\n' },
    doctor: { stdout: '✔ 설정 파일\n' },
  };

  const service: NonNullable<DeployDeps['service']> = {
    loaded: () => {
      serviceLog.push('loaded');
      return later('service.loaded', () => loaded);
    },
    stop: () => {
      serviceLog.push('stop');
      if (!holding) problems.push('the service was stopped while nothing held the deploy');
      return later('service.stop', () => {
        options.onStop?.();
        report({ state: 'stopping' });
        loaded = false;
        daemon = undefined;
      });
    },
    start: () => {
      serviceLog.push('start');
      return later('service.start', () => {
        if (loaded) return;
        loaded = true;
        pid += 1;
        daemon = versionOfCurrent();
        options.onStart?.(daemon);
      });
    },
  };

  const deps: DeployDeps = {
    home,
    checkout,
    node: NODE,
    force: options.force ?? false,
    ciCheck: options.ciCheck ?? true,
    ...(options.service === 'absent' ? {} : { service }),
    run: async (command, args, runOptions) => {
      const call: Call = { command, args: [...args], cwd: runOptions?.cwd };
      calls.push(call);
      if (over) problems.push(`${command} was run after the deploy had let go of its hold`);
      if (options.real === true && (command === 'git' || command === 'tar')) {
        return execute(command, args, runOptions?.cwd, environment);
      }
      const program = programOf(command, args);
      if (program === undefined) {
        problems.push(`a program nobody scripted: ${command} ${args.join(' ')}`);
        return { code: 127, stdout: '', stderr: '' };
      }
      const scripted = options.programs?.[program];
      const answer = typeof scripted === 'function' ? scripted(call) : scripted;
      work(program, args, runOptions?.cwd);
      if (program === 'doctor') late = true;
      const result: CommandResult = { code: 0, stdout: '', stderr: '', ...answers[program], ...answer };
      const broken = options.broken?.[program];
      return broken === undefined ? result : (broken(result) as CommandResult);
    },
    checks: async (remote, sha) => {
      direct.push({ remote, sha });
      if (over) problems.push('GitHub was asked after the deploy had let go of its hold');
      if (options.checks === undefined) {
        problems.push('GitHub was asked itself, and nobody scripted its answer');
        return { ok: false, problem: 'unreachable' };
      }
      return options.checks(remote, sha) as ChecksAnswer;
    },
    isAlive: (candidate) => atOnce('isAlive', () => loaded && daemon !== undefined && candidate === pid),
    now: () => atOnce('now', () => (options.now === undefined ? clock : options.now())),
    sleep: (ms) =>
      later('sleep', () => {
        naps.push(ms);
        clock += ms;
        report();
      }).then(async () => {
        // Other timers get their turn, so that a wait without end meets the time limit of its test.
        await new Promise<void>((resolveTurn) => {
          setImmediate(resolveTurn);
        });
        if (naps.length > NAPS * 4) {
          problems.push('the deploy waits without end');
          throw new Error('the deploy waits without end');
        }
      }),
    say: (line) => {
      if (late) step = STEP_LINES.find(([, begins]) => begins.test(line))?.[0] ?? step;
      atOnce('say', () => {
        if ((counted.all.get('say') ?? 0) >= (options.goneFrom ?? Number.POSITIVE_INFINITY))
          throw failure('say');
        lines.push(line);
      });
    },
    hold: () => {
      holds.push({ what: 'hold', after: lines.at(-1), service: [...serviceLog] });
      return atOnce('hold', () => {
        if (holding) problems.push('the deploy was held a second time');
        holding = true;
        return () => {
          holds.push({ what: 'let go', after: lines.at(-1), service: [...serviceLog] });
          if (!holding) problems.push('what hold returned was called a second time');
          holding = false;
          try {
            atOnce('letGo', () => {});
          } finally {
            over = true;
          }
        };
      });
    },
  };

  return {
    root,
    home,
    checkout,
    installDir,
    stateDir,
    releases,
    current,
    stateFile,
    backup,
    health,
    calls,
    direct,
    lines,
    naps,
    serviceLog,
    /** Every call of `hold` and of what it returned. */
    holds,
    trace,
    deps,
    environment,
    isLoaded: (): boolean => loaded,
    /** The version of the daemon the service runs. */
    running: (): string | undefined => (loaded ? daemon : undefined),

    /** A complete release, as an earlier deploy left it. */
    addRelease(sha: string, createdAt = '2026-01-01T00:00:00.000Z'): string {
      const dir = join(releases, sha);
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), FILES['package.json'] ?? '');
      writeFileSync(join(dir, 'src', 'cli.ts'), '// the command line of an earlier commit\n');
      writeRelease(dir, { sha, createdAt });
      return dir;
    },
    pointAt(sha: string): void {
      mkdirSync(installDir, { recursive: true });
      symlinkSync(`releases/${sha}`, current);
    },
    writeState(text: string): void {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(stateFile, text, { mode: 0o600 });
    },
    /** The service is loaded and runs the daemon of the release `current` leads to, if any. */
    serve(): void {
      loaded = true;
      pid += 1;
      daemon = versionOfCurrent();
      report();
    },

    /**
     * Deploys. What holds for every deploy is asserted here: the script was followed; the service
     * is stopped only while the deploy is held, and the hold is let go of once, at the very end;
     * and no line holds more than one line, a path of the machine or the message of an error.
     */
    async deploy(): Promise<DeployResult> {
      over = false;
      const result = await deploy(deps);
      if (holding) problems.push('the deploy ended without letting go of its hold');
      assert.deepEqual(problems, []);
      for (const line of lines) {
        assert.equal(/[\n\r]/.test(line), false, `one line: ${line}`);
        assert.equal(line.includes(root), false, `no path of the machine: ${line}`);
      }
      return result;
    },
  };
}

type Machine = ReturnType<typeof machine>;

/** A machine on which the release of `OLD` runs as a service and has written a state file. */
function installed(options: Options = {}): Machine {
  const m = machine(options);
  m.addRelease(OLD);
  m.pointAt(OLD);
  m.writeState(STATE);
  m.serve();
  return m;
}

/**
 * An installed machine whose daemon writes its state file anew while the release is built: by
 * the time the service is to be stopped, the state is another than the one the deploy saw first.
 */
function writingMeanwhile(state: string, options: Options = {}): Machine {
  const m: Machine = installed({
    ...options,
    programs: {
      ...options.programs,
      npm: () => {
        m.writeState(state);
        return {};
      },
    },
  });
  return m;
}

/** Every entry below a directory: what it is, and for a file its mode and content. */
function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const key = relative(root, path);
      if (stat.isSymbolicLink()) entries[key] = `link to ${readlinkSync(path)}`;
      else if (stat.isDirectory()) {
        entries[key] = 'directory';
        walk(path);
      } else {
        const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
        entries[key] = `file ${(stat.mode & 0o777).toString(8)} ${digest}`;
      }
    }
  };
  walk(root);
  return entries;
}

/** A snapshot without one release directory and what it holds. */
function withoutRelease(m: Machine, entries: Record<string, string>, sha: string): Record<string, string> {
  const release = relative(m.root, join(m.releases, sha));
  return Object.fromEntries(
    Object.entries(entries).filter(([key]) => key !== release && !key.startsWith(`${release}/`)),
  );
}

/** Whether a directory holds a complete release of a commit. */
function isComplete(m: Machine, sha: string): boolean {
  const dir = join(m.releases, sha);
  return readRelease(dir)?.sha === sha && existsSync(join(dir, 'node_modules'));
}

const linkOf = (m: Machine): string | undefined =>
  lstatSync(m.current, { throwIfNoEntry: false }) === undefined ? undefined : readlinkSync(m.current);

const textOf = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, 'utf8') : undefined;

const refused = (reason: Extract<DeployResult, { outcome: 'refused' }>['reason']): DeployResult => ({
  outcome: 'refused',
  reason,
});

const deployed = (started: boolean, sha = NEW): DeployResult => ({
  outcome: 'deployed',
  sha,
  version: versionOf(sha),
  started,
});

/** A result in a few words, for the name of a test. */
const called = (result: DeployResult): string =>
  'reason' in result ? `${result.outcome} (${result.reason})` : result.outcome;

/** A daemon of the new release that never comes up, beside one of the old release that does. */
const onlyOldComesUp = (version: string): Partial<Health> | undefined =>
  version === versionOf(NEW) ? undefined : {};

// ----------------------------------------------------------------------------- the way that works

describe('deploy', () => {
  it('keeps the numbers and the name the contract gives', LIMIT, () => {
    assert.equal(HEALTH_TIMEOUT_MS, 90_000);
    assert.equal(HEALTH_POLL_MS, 1000);
    assert.equal(RELEASES_KEPT, 3);
    assert.equal(STATE_BACKUP, 'state.json.before-deploy');
  });

  it(
    'runs the programs in order with fixed arguments and makes the commit the running release',
    LIMIT,
    async () => {
      const m = installed();

      assert.deepEqual(await m.deploy(), deployed(true));

      const building = join(m.releases, `${NEW}.building`);
      const release = join(m.releases, NEW);
      assert.deepEqual(m.calls, [
        { command: 'git', args: ['rev-parse', 'HEAD'], cwd: m.checkout },
        { command: 'git', args: ['status', '--porcelain'], cwd: m.checkout },
        {
          command: 'gh',
          args: ['run', 'list', '--commit', NEW, '--json', 'status,conclusion'],
          cwd: m.checkout,
        },
        {
          command: 'git',
          args: ['archive', '--format=tar', `--output=${building}.tar`, NEW],
          cwd: m.checkout,
        },
        { command: 'tar', args: ['-xf', `${building}.tar`, '-C', building], cwd: building },
        { command: 'npm', args: ['ci', '--omit=dev', '--ignore-scripts'], cwd: building },
        { command: NODE, args: [join(release, 'src', 'cli.ts'), 'doctor', '--fit'], cwd: release },
      ]);
      assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start']);
      assert.equal(m.running(), versionOf(NEW));

      assert.deepEqual(readdirSync(m.installDir).sort(), ['current', 'releases']);
      assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD]);
      assert.equal(lstatSync(m.current).isSymbolicLink(), true);
      assert.equal(readlinkSync(m.current), `releases/${NEW}`, 'the link is relative');
      assert.equal(realpathSync(m.current), release);
      assert.deepEqual(readdirSync(release).sort(), [RELEASE_FILE, 'node_modules', 'package.json', 'src']);
      assert.deepEqual(readRelease(release), { sha: NEW, createdAt: new Date(T0).toISOString() });
      assert.equal(readFileSync(join(release, 'src', 'cli.ts'), 'utf8'), FILES['src/cli.ts']);

      assert.equal(readFileSync(m.backup, 'utf8'), STATE);
      assert.equal(statSync(m.backup).mode & 0o777, 0o600, 'only the owner reads the copy');
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    },
  );

  it('says one line for every step it begins and one for the result', LIMIT, async () => {
    const m = installed();
    await m.deploy();
    assert.deepEqual(m.lines, [
      '배포할 커밋을 확인합니다.',
      'GitHub에 커밋 aaaaaaa의 CI 결과를 묻습니다.',
      '작업 중인 세션이 있는지 확인합니다.',
      '릴리스를 만듭니다: aaaaaaa.',
      '새 릴리스의 doctor를 실행합니다.',
      '서비스를 멈춥니다.',
      '새 릴리스로 전환합니다.',
      `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_MS / 1000}초 기다립니다.`,
      '오래된 릴리스를 정리합니다.',
      '배포했습니다: 1.2.3+aaaaaaa.',
    ]);
  });

  it(
    'deploys over a daemon that exits at every start: the doctor is asked only whether the machine fits',
    LIMIT,
    async () => {
      const m = installed({
        // The daemon of the release that runs has failed and is gone. The one of the new release comes up.
        reports: (version) => (version === versionOf(OLD) ? { state: 'failed', pid: 99 } : {}),
        // The doctor of the bridge on such a machine: asked about everything, it finds the daemon failed.
        programs: {
          doctor: (call) => (call.args.includes('--fit') ? {} : { code: 1, stdout: '✖ 데몬 상태\n' }),
        },
      });

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.equal(m.running(), versionOf(NEW));
      assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    },
  );

  it(
    'copies the state and switches the link while nothing runs: after the stop, before the start',
    LIMIT,
    async () => {
      const seen: { when: string; link: string | undefined; copy: string | undefined }[] = [];
      const look = (when: string): void => {
        seen.push({ when, link: linkOf(m), copy: textOf(m.backup) });
      };
      const lastWords = stateText(['idle']);
      const m: Machine = installed({
        onStop: () => {
          look('stop');
          // A daemon writes its state for the last time while it stops.
          m.writeState(lastWords);
        },
        onStart: () => look('start'),
      });

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(seen, [
        { when: 'stop', link: `releases/${OLD}`, copy: undefined },
        { when: 'start', link: `releases/${NEW}`, copy: lastWords },
      ]);
    },
  );

  it('replaces the copy of the state an earlier deploy made', LIMIT, async () => {
    const m = installed();
    writeFileSync(m.backup, 'the state before an earlier deploy\n', { mode: 0o644 });

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.equal(readFileSync(m.backup, 'utf8'), STATE);
    assert.equal(statSync(m.backup).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
  });

  it('lets only the owner read the copy of the state, and the state it puts back', LIMIT, async () => {
    const m: Machine = installed({
      reports: onlyOldComesUp,
      onStart: (version) => {
        if (version === versionOf(NEW)) writeFileSync(m.stateFile, CHANGED, { mode: 0o644 });
      },
    });
    chmodSync(m.stateFile, 0o644);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.equal(statSync(m.backup).mode & 0o777, 0o600);
    assert.equal(statSync(m.stateFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
  });

  it('switches the link although an earlier deploy left one under the other name', LIMIT, async () => {
    const m = installed();
    symlinkSync(`releases/${commit('c')}`, join(m.installDir, 'current.next'));

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    assert.deepEqual(readdirSync(m.installDir).sort(), ['current', 'releases']);
  });

  it('reads no secrets file: it deploys where the configuration directory cannot be entered', {
    ...LIMIT,
    skip: process.getuid?.() === 0 ? 'the owner of every file can read it' : false,
  }, async () => {
    const m = installed();
    const { configDir } = bridgePaths(m.home);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    for (const name of ['slack.env', 'agent.env']) {
      writeFileSync(join(configDir, name), 'SECRET=value-of-a-secrets-file\n', { mode: 0o600 });
    }
    chmodSync(configDir, 0o000);

    try {
      assert.deepEqual(await m.deploy(), deployed(true));
    } finally {
      chmodSync(configDir, 0o700);
    }
    assert.equal(
      m.lines.some((line) => line.includes('value-of-a-secrets-file')),
      false,
    );
  });

  it('reads the health file every HEALTH_POLL_MS until the new version is connected', LIMIT, async () => {
    const m: Machine = installed({
      // The new daemon needs three looks' time to connect.
      reports: (version) => (version === versionOf(NEW) && m.naps.length < 3 ? { state: 'starting' } : {}),
    });

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(m.naps, [HEALTH_POLL_MS, HEALTH_POLL_MS, HEALTH_POLL_MS]);
  });

  it(
    'is not disturbed by what a health file says of why a daemon is not connected: it waits for a daemon that says so as for every daemon that is starting, and goes by the state alone',
    LIMIT,
    async () => {
      const reasons: readonly NonNullable<Health['why']>[] = [
        { kind: 'session_starts', until: '2026-01-01T00:05:00.000Z' },
        { kind: 'unreachable' },
      ];
      for (const why of reasons) {
        const waiting: Machine = installed({
          // The new daemon waits for three looks' time, says why, and connects.
          reports: (version) =>
            version === versionOf(NEW) && waiting.naps.length < 3 ? { state: 'starting', why } : {},
        });
        assert.deepEqual(await waiting.deploy(), deployed(true), why.kind);
        assert.deepEqual(waiting.naps, [HEALTH_POLL_MS, HEALTH_POLL_MS, HEALTH_POLL_MS], why.kind);

        // A record that holds such a member is a record like every other: one that says
        // `connected` is a daemon that is up.
        const up = installed({ reports: () => ({ why }) });
        assert.deepEqual(await up.deploy(), deployed(true), why.kind);
        assert.deepEqual(up.naps, [HEALTH_POLL_MS], 'taken for up at the first look at what it wrote');
      }
    },
  );

  it('uses a release that is there with a RELEASE file naming the commit as it is', LIMIT, async () => {
    const m = installed();
    const release = m.addRelease(NEW, '2026-02-02T00:00:00.000Z');
    writeFileSync(join(release, 'kept.txt'), 'from the build before\n');
    const before = snapshot(release);

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(
      m.calls.map((call) => [call.command, call.args[0]]),
      [
        ['git', 'rev-parse'],
        ['git', 'status'],
        ['gh', 'run'],
        [NODE, join(release, 'src', 'cli.ts')],
      ],
      'nothing is archived, unpacked or installed',
    );
    assert.deepEqual(snapshot(release), before);
    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    assert.ok(m.lines.includes('이미 있는 릴리스를 씁니다: aaaaaaa.'));
  });

  describe('builds the release anew unless a RELEASE file names the commit', () => {
    const there: readonly (readonly [string, string | undefined, boolean])[] = [
      ['a directory without a RELEASE file', undefined, true],
      ['a RELEASE file that names another commit', JSON.stringify({ sha: OLD, createdAt: 'x' }), true],
      ['a RELEASE file that is no JSON', '{', true],
      [
        'a RELEASE file that names a short commit id',
        JSON.stringify({ sha: 'aaaaaaa', createdAt: 'x' }),
        true,
      ],
      ['a RELEASE file without a time', JSON.stringify({ sha: NEW }), true],
      ['a RELEASE file that names the commit', JSON.stringify({ sha: NEW, createdAt: 'x' }), false],
    ];
    for (const [name, content, built] of there) {
      it(`${name}: ${built ? 'built' : 'used'}`, LIMIT, async () => {
        const m = installed();
        const release = join(m.releases, NEW);
        mkdirSync(join(release, 'src'), { recursive: true });
        writeFileSync(join(release, 'stale.txt'), 'what was there\n');
        writeFileSync(join(release, 'src', 'cli.ts'), '// what was there\n');
        writeFileSync(join(release, 'package.json'), FILES['package.json'] ?? '');
        if (content !== undefined) writeFileSync(join(release, RELEASE_FILE), content);

        assert.deepEqual(await m.deploy(), deployed(true));

        assert.equal(
          m.calls.some((call) => call.command === 'npm'),
          built,
        );
        assert.equal(existsSync(join(release, 'stale.txt')), !built);
        assert.equal(isComplete(m, NEW), built, 'what was built is complete');
        assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD], 'nothing is left beside the releases');
      });
    }
  });

  it('removes what an attempt that was cut off left before it builds', LIMIT, async () => {
    const m = installed();
    mkdirSync(join(m.releases, `${NEW}.building`, 'half'), { recursive: true });
    writeFileSync(join(m.releases, `${NEW}.building`, 'half', 'junk.txt'), 'from the attempt before\n');
    writeFileSync(join(m.releases, `${NEW}.building.tar`), 'half an archive');

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(readdirSync(join(m.releases, NEW)).sort(), [
      RELEASE_FILE,
      'node_modules',
      'package.json',
      'src',
    ]);
    assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD]);
  });

  describe('shows nothing of what git, gh, tar and npm print', () => {
    const noise = (name: string): Answer => ({
      stdout: `${name} printed credential-on-stdout\n`,
      stderr: `${name} printed credential-on-stderr\n`,
    });
    /** The programs of one deploy, each printing something, and how the deploy ends. */
    const table: readonly (readonly [string, Options['programs'], DeployResult])[] = [
      [
        'when all of them succeed',
        {
          status: { stderr: 'git printed credential-on-stderr\n' },
          gh: { stderr: 'gh printed credential-on-stderr\n' },
          archive: noise('git'),
          tar: noise('tar'),
          npm: noise('npm'),
          doctor: noise('doctor'),
        },
        deployed(true),
      ],
      ['when git rev-parse fails', { head: { code: 128, ...noise('git') } }, refused('not_a_checkout')],
      ['when git status prints changes', { status: noise('git') }, refused('dirty')],
      ['when gh fails', { gh: { code: 1, ...noise('gh') } }, refused('ci')],
      ['when gh prints no JSON', { gh: noise('gh') }, refused('ci')],
      [
        'when git archive fails',
        { archive: { code: 128, ...noise('git') } },
        { outcome: 'failed', reason: 'release' },
      ],
      ['when tar fails', { tar: { code: 2, ...noise('tar') } }, { outcome: 'failed', reason: 'release' }],
      ['when npm fails', { npm: { code: 1, ...noise('npm') } }, { outcome: 'failed', reason: 'release' }],
    ];
    for (const [name, programs, result] of table) {
      it(name, LIMIT, async () => {
        const m = installed({ ...(programs === undefined ? {} : { programs }) });

        assert.deepEqual(await m.deploy(), result);

        assert.equal(
          m.lines.some((line) => line.includes('credential') || line.includes('printed')),
          false,
        );
        for (const line of m.lines) assert.match(line, /[가-힣]/, 'every line is Korean');
      });
    }
  });
});

// ----------------------------------------------------------------------------- steps 1 to 5

describe('deploy: a refusal before the service is stopped', () => {
  type Refusal = {
    name: string;
    options?: Options;
    arrange?: (m: Machine) => void;
    result: DeployResult;
    /** The programs that were run before it ended. */
    ran: readonly string[];
    line: RegExp;
    /** The release was complete by then and stays. */
    built?: boolean;
  };

  const refusals: readonly Refusal[] = [
    {
      name: 'a directory that is no working copy',
      options: { programs: { head: { code: 128, stdout: '', stderr: 'fatal: not a git repository\n' } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /^배포하지 않습니다: 이 디렉터리는 git 작업 사본이 아닙니다\.$/,
    },
    {
      name: 'a repository without a commit, which prints a word and fails',
      options: { programs: { head: { code: 128, stdout: 'HEAD\n' } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'an answer of git that is no full commit id',
      options: { programs: { head: { stdout: 'aaaaaaa\n' } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'a git that fails although it printed a commit id',
      options: { programs: { head: { code: 1, stdout: `${NEW}\n` } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'an answer of git that would lead out of the releases',
      options: { programs: { head: { stdout: '../../../../outside\n' } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'an answer of git that holds more than a commit id',
      options: { programs: { head: { stdout: `${NEW}\n../../outside\n` } } },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'a git that cannot be run',
      options: {
        programs: {
          head: () => {
            throw new Error('spawn git ENOENT');
          },
        },
      },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse'],
      line: /^배포하지 않습니다: 확인하는 중에 오류가 났습니다 \(Error\)\.$/,
    },
    {
      name: 'a repository without a working tree',
      options: {
        programs: { status: { code: 128, stderr: 'fatal: this operation must be run in a work tree\n' } },
      },
      result: refused('not_a_checkout'),
      ran: ['git rev-parse', 'git status'],
      line: /작업 사본이 아닙니다/,
    },
    {
      name: 'a change that is not committed',
      options: { programs: { status: { stdout: ' M src/app.ts\n' } } },
      result: refused('dirty'),
      ran: ['git rev-parse', 'git status'],
      line: /^배포하지 않습니다: 커밋하지 않은 변경이나 추적하지 않는 파일이 있습니다\.$/,
    },
    {
      name: 'a file that is not tracked',
      options: { programs: { status: { stdout: '?? notes.txt\n' } } },
      result: refused('dirty'),
      ran: ['git rev-parse', 'git status'],
      line: /추적하지 않는 파일/,
    },
    {
      name: 'a commit without a run on GitHub',
      options: { programs: { gh: { stdout: '[]\n' } } },
      result: refused('ci'),
      ran: ['git rev-parse', 'git status', 'gh run'],
      line: /^배포하지 않습니다: 이 커밋의 CI 실행이 없습니다\.$/,
    },
    {
      name: 'a gh that cannot be run',
      options: {
        programs: {
          gh: () => {
            throw new Error('spawn gh ENOENT');
          },
        },
      },
      result: refused('ci'),
      ran: ['git rev-parse', 'git status', 'gh run'],
      line: /^배포하지 않습니다: 확인하는 중에 오류가 났습니다 \(Error\)\.$/,
    },
    {
      name: 'a session that is at work',
      arrange: (m) => m.writeState(stateText(['running', 'idle'])),
      result: refused('busy'),
      ran: ['git rev-parse', 'git status', 'gh run'],
      line: /^배포하지 않습니다: 작업 중인 세션이 1개 있습니다\.$/,
    },
    {
      name: 'a state file the daemon could not start from',
      arrange: (m) => m.writeState('{"schemaVersion": 1, "claims": ['),
      result: refused('state'),
      ran: ['git rev-parse', 'git status', 'gh run'],
      line: /^배포하지 않습니다: 데몬이 읽을 수 없는 상태 파일입니다\.$/,
    },
    {
      name: 'a state file of a newer version of the bridge',
      arrange: (m) => m.writeState(CHANGED),
      result: refused('state'),
      ran: ['git rev-parse', 'git status', 'gh run'],
      line: /상태 파일/,
    },
    {
      name: 'a new release whose doctor fails',
      options: { programs: { doctor: { code: 1, stdout: '✖ 샌드박스\n' } } },
      result: refused('doctor'),
      ran: ['git rev-parse', 'git status', 'gh run', 'git archive', 'tar -xf', 'npm ci', `${NODE} doctor`],
      line: /^배포하지 않습니다: 새 릴리스의 doctor가 통과하지 못했습니다 \(종료 코드 1\)\.$/,
      built: true,
    },
    {
      name: 'a new release whose doctor cannot be run',
      options: {
        programs: {
          doctor: () => {
            throw new Error('spawn node ENOENT');
          },
        },
      },
      result: refused('doctor'),
      ran: ['git rev-parse', 'git status', 'gh run', 'git archive', 'tar -xf', 'npm ci', `${NODE} doctor`],
      line: /^배포하지 않습니다: 확인하는 중에 오류가 났습니다 \(Error\)\.$/,
      built: true,
    },
  ];

  for (const refusal of refusals) {
    it(`${refusal.name}: ${called(refusal.result)}, and the machine is as it was`, LIMIT, async () => {
      const m = installed(refusal.options);
      refusal.arrange?.(m);
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), refusal.result);

      assert.deepEqual(
        m.calls.map((call) => `${call.command} ${call.command === NODE ? call.args[1] : call.args[0]}`),
        refusal.ran,
      );
      assert.match(m.lines.at(-1) ?? '', refusal.line);
      assert.deepEqual(m.serviceLog, [], 'the service is not stopped, and not even asked');
      assert.deepEqual(m.holds, [], 'nothing is held for a deploy that stops nothing');
      assert.equal(m.running(), versionOf(OLD));
      const after = snapshot(m.root);
      if (refusal.built === true) {
        assert.equal(isComplete(m, NEW), true, 'the release stays where it is, complete');
        assert.deepEqual(withoutRelease(m, after, NEW), before);
      } else {
        assert.deepEqual(after, before);
      }
    });
  }

  it('passes on what the doctor of the new release printed, as it is', LIMIT, async () => {
    const m = installed({
      programs: {
        doctor: {
          code: 1,
          stdout:
            '✔ Node 버전\n  ✖ 샌드박스: sandbox-exec exited with status 71\n\n     doctor를 다시 실행하세요\n',
          stderr: 'a line on the error output\n',
        },
      },
    });

    assert.deepEqual(await m.deploy(), refused('doctor'));

    assert.deepEqual(m.lines.slice(-6), [
      '✔ Node 버전',
      '  ✖ 샌드박스: sandbox-exec exited with status 71',
      '',
      '     doctor를 다시 실행하세요',
      'a line on the error output',
      '배포하지 않습니다: 새 릴리스의 doctor가 통과하지 못했습니다 (종료 코드 1).',
    ]);
  });

  it('shows nothing of what the doctor printed when it passed', LIMIT, async () => {
    const m = installed({ programs: { doctor: { stdout: '⚠ 서비스: a warning of the doctor\n' } } });
    assert.deepEqual(await m.deploy(), deployed(true));
    assert.equal(
      m.lines.some((line) => line.includes('doctor\n') || line.includes('a warning')),
      false,
    );
  });

  it('leaves a machine that has nothing installed without a trace', LIMIT, async () => {
    for (const programs of [{ status: { stdout: '?? notes.txt\n' } }, { gh: { stdout: '[]' } }] as const) {
      const m = machine({ programs });
      const before = snapshot(m.root);
      assert.equal((await m.deploy()).outcome, 'refused');
      assert.deepEqual(snapshot(m.root), before);
    }
  });

  describe('goes on only when the doctor of the new release exits with the number 0', () => {
    /** What the doctor exits with, and how a line shows it; nothing: the deploy goes on. */
    const table: readonly (readonly [string, unknown, string | undefined])[] = [
      ['0', 0, undefined],
      ['1', 1, '1'],
      ['2', 2, '2'],
      ['3', 3, '3'],
      ['127', 127, '127'],
      ['255', 255, '255'],
      ['-1', -1, '-1'],
      ['the text "0"', '0', '?'],
      ['an empty text', '', '?'],
      ['nothing', undefined, '?'],
      ['null', null, '?'],
      ['false', false, '?'],
      ['true', true, '?'],
      ['an empty list', [], '?'],
      ['no number', Number.NaN, '?'],
      ['half a number', 0.5, '?'],
    ];
    for (const [name, code, shown] of table) {
      it(`${name}: ${shown === undefined ? 'deploys' : 'refused'}`, LIMIT, async () => {
        const m = installed({ programs: { doctor: { code: code as number, stdout: '✖ 서비스\n' } } });

        const result = await m.deploy();

        if (shown === undefined) {
          assert.deepEqual(result, deployed(true));
          return;
        }
        assert.deepEqual(result, refused('doctor'));
        assert.deepEqual(m.lines.slice(-2), [
          '✖ 서비스',
          `배포하지 않습니다: 새 릴리스의 doctor가 통과하지 못했습니다 (종료 코드 ${shown}).`,
        ]);
        assert.deepEqual(m.serviceLog, []);
        assert.equal(m.running(), versionOf(OLD));
        assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      });
    }
  });
});

describe('deploy: a runner that answers something else than the result of a program', () => {
  const HOSTILE = 'text-of-a-runner /etc/passwd';

  /** Every program of a deploy, and what the deploy ends as when the answer for it cannot be used. */
  const ends: readonly (readonly [Program, string, DeployResult])[] = [
    ['head', 'git rev-parse', refused('not_a_checkout')],
    ['status', 'git status', refused('not_a_checkout')],
    ['gh', 'gh run list', refused('ci')],
    ['archive', 'git archive', { outcome: 'failed', reason: 'release' }],
    ['tar', 'tar', { outcome: 'failed', reason: 'release' }],
    ['npm', 'npm ci', { outcome: 'failed', reason: 'release' }],
    ['doctor', 'the doctor of the new release', refused('doctor')],
  ];

  /** What the runner resolves with, made from the answer of a program that succeeded. */
  const answers: readonly (readonly [string, (answer: CommandResult) => unknown])[] = [
    ['nothing', () => undefined],
    ['null', () => null],
    ['a text', () => HOSTILE],
    ['a list', (answer) => [answer]],
    ['no exit code', (answer) => ({ stdout: answer.stdout, stderr: answer.stderr })],
    ['the text "0" as the exit code', (answer) => ({ ...answer, code: '0' })],
    ['an empty text as the exit code', (answer) => ({ ...answer, code: '' })],
    ['false as the exit code', (answer) => ({ ...answer, code: false })],
    ['an empty list as the exit code', (answer) => ({ ...answer, code: [] })],
    ['a text of its own as the exit code', (answer) => ({ ...answer, code: `1\n${HOSTILE}` })],
  ];

  for (const [program, spoken, end] of ends) {
    it(`${spoken}: ${called(end)}, with the machine as it was and no word of the answer`, LIMIT, async () => {
      for (const [name, broken] of answers) {
        const m = installed({ broken: { [program]: broken } });
        const before = snapshot(m.root);

        assert.deepEqual(await m.deploy(), end, name);

        assert.deepEqual(m.serviceLog, [], `${name}: the service is not asked`);
        assert.equal(m.running(), versionOf(OLD), name);
        const after = snapshot(m.root);
        if (program === 'doctor') {
          assert.equal(isComplete(m, NEW), true, `${name}: the release stays, complete`);
          assert.deepEqual(withoutRelease(m, after, NEW), before, name);
        } else {
          assert.deepEqual(after, before, name);
        }
        for (const line of m.lines) {
          assert.doesNotMatch(line, /text-of-a-runner|passwd|undefined|null|object|false/, name);
        }
        assert.match(m.lines.at(-1) ?? '', /^배포하지 (않습니다|못했습니다): /, name);
      }
    });
  }
});

describe('deploy: a release that cannot be built', () => {
  const cannotRun = (): Answer => {
    throw new Error('spawn failed');
  };

  const failures: readonly { name: string; options: Options; line: RegExp }[] = [
    {
      name: 'git archive fails',
      options: { programs: { archive: { code: 128, stderr: 'fatal: not a tree object\n' } } },
      line: /^배포하지 못했습니다: 릴리스를 만들지 못했습니다 \(git archive 종료 코드 128\)\.$/,
    },
    {
      name: 'tar fails after it has unpacked a part',
      options: { programs: { tar: { code: 2, stderr: 'tar: write error\n' } } },
      line: /\(tar 종료 코드 2\)\.$/,
    },
    {
      name: 'npm ci fails after it has installed a part',
      options: { programs: { npm: { code: 1, stderr: 'npm error network\n' } } },
      line: /\(npm ci 종료 코드 1\)\.$/,
    },
    {
      // A directory under the name the file is written under. Which call meets it first, and
      // with which of the two codes, is the writer's own business.
      name: 'the RELEASE file cannot be written',
      options: { files: { ...FILES, [`${RELEASE_FILE}.tmp`]: null } },
      line: /\((?:ERR_FS_)?EISDIR\)\.$/,
    },
    {
      name: 'the clock gives no time for the RELEASE file',
      options: { now: () => Number.NaN },
      line: /\(RangeError\)\.$/,
    },
    {
      name: 'git archive cannot be run',
      options: { programs: { archive: cannotRun } },
      line: /\(Error\)\.$/,
    },
    { name: 'tar cannot be run', options: { programs: { tar: cannotRun } }, line: /\(Error\)\.$/ },
    { name: 'npm cannot be run', options: { programs: { npm: cannotRun } }, line: /\(Error\)\.$/ },
  ];

  for (const failure of failures) {
    it(`${failure.name}: nothing half-built is left on a machine that runs a release`, LIMIT, async () => {
      const m = installed(failure.options);
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

      assert.deepEqual(snapshot(m.root), before);
      assert.match(m.lines.at(-1) ?? '', failure.line);
      assert.deepEqual(m.serviceLog, []);
      assert.equal(
        m.calls.some((call) => call.command === NODE),
        false,
        'no doctor is run',
      );
    });

    it(`${failure.name}: nothing at all is left on a machine without a release`, LIMIT, async () => {
      const m = machine(failure.options);
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

      assert.deepEqual(snapshot(m.root), before);
    });
  }

  it('keeps the directories that were there before the build that failed', LIMIT, async () => {
    const m = machine({ programs: { npm: { code: 1 } } });
    mkdirSync(m.installDir, { recursive: true });
    const before = snapshot(m.root);

    assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

    assert.deepEqual(snapshot(m.root), before);
    assert.equal(existsSync(m.installDir), true);
  });

  it(
    'does not replace what the running bridge runs from, even when that is no complete release',
    LIMIT,
    async () => {
      /** How the link to the directory is written: as a deploy writes it, and as a person might. */
      const spellings: readonly ((m: Machine) => string)[] = [
        () => `releases/${NEW}`,
        (m) => join(m.releases, NEW),
        () => `./releases/../releases/${NEW}/`,
      ];
      for (const spelling of spellings) {
        const m = machine();
        const release = m.addRelease(NEW);
        rmSync(join(release, RELEASE_FILE));
        symlinkSync(spelling(m), m.current);
        m.writeState(STATE);
        m.serve();
        const before = snapshot(m.root);

        assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

        assert.deepEqual(snapshot(m.root), before);
        assert.deepEqual(m.serviceLog, []);
        assert.match(m.lines.at(-1) ?? '', /current가 가리키는 디렉터리가 온전한 릴리스가 아닙니다/);
        assert.equal(
          m.calls.some((call) => ['tar', 'npm'].includes(call.command) || call.args[0] === 'archive'),
          false,
          'no build is made that could not be moved into its place',
        );
      }
    },
  );

  it('does not replace what `current` came to lead to while the release was built', LIMIT, async () => {
    const m: Machine = installed({
      programs: {
        npm: () => {
          // Meanwhile a directory appears under the final name and becomes what the bridge runs from.
          mkdirSync(join(m.releases, NEW, 'src'), { recursive: true });
          writeFileSync(join(m.releases, NEW, 'made-meanwhile.txt'), 'not of this deploy\n');
          rmSync(m.current);
          symlinkSync(`releases/${NEW}`, m.current);
          return {};
        },
      },
    });

    assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

    assert.equal(readFileSync(join(m.releases, NEW, 'made-meanwhile.txt'), 'utf8'), 'not of this deploy\n');
    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD], 'what was built is removed');
    assert.deepEqual(m.serviceLog, []);
    assert.match(m.lines.at(-1) ?? '', /current가 가리키는 디렉터리가 온전한 릴리스가 아닙니다/);
  });

  it('makes room at the final name although a removal that was cut off left its own', LIMIT, async () => {
    const m = installed();
    for (const name of [NEW, `${NEW}.removing`]) {
      mkdirSync(join(m.releases, name, 'half'), { recursive: true });
      writeFileSync(join(m.releases, name, 'half', 'junk.txt'), 'from an attempt before\n');
    }

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD]);
    assert.equal(isComplete(m, NEW), true);
    assert.equal(existsSync(join(m.releases, NEW, 'half')), false);
  });

  it('builds again after a build that failed', LIMIT, async () => {
    let tries = 0;
    const m = installed({
      programs: {
        npm: () => {
          tries += 1;
          return tries === 1 ? { code: 1 } : {};
        },
      },
    });
    assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });
    assert.deepEqual(await m.deploy(), deployed(true));
    assert.equal(isComplete(m, NEW), true);
  });
});

// ----------------------------------------------------------------------------- CI and busy sessions

describe('deploy: what GitHub says about the commit', () => {
  const run = (status: string, conclusion: unknown = ''): Record<string, unknown> => ({ status, conclusion });
  const passed = run('completed', 'success');
  const json = (value: unknown): Answer => ({ stdout: `${JSON.stringify(value)}\n` });

  /** The answer of `gh`, whether it lets the deploy go on, and the line that says what was found. */
  const table: readonly (readonly [string, Answer, RegExp | undefined])[] = [
    ['one run that succeeded', json([passed]), undefined],
    ['several runs that all succeeded', json([passed, passed, passed]), undefined],
    ['fields the deploy did not ask for', json([{ ...passed, name: 'ci', databaseId: 7 }]), undefined],
    ['no run', json([]), /이 커밋의 CI 실행이 없습니다/],
    ['a run in progress', json([run('in_progress')]), /CI 실행 1개 중 1개가 아직 끝나지 않았습니다/],
    ['a run that waits', json([passed, run('queued')]), /CI 실행 2개 중 1개가 아직 끝나지 않았습니다/],
    [
      'a run that failed',
      json([passed, run('completed', 'failure')]),
      /CI 실행 2개 중 1개가 성공하지 못했습니다/,
    ],
    ['a run that was cancelled', json([run('completed', 'cancelled')]), /1개가 성공하지 못했습니다/],
    ['a run that was skipped', json([run('completed', 'skipped')]), /1개가 성공하지 못했습니다/],
    ['a run that timed out', json([run('completed', 'timed_out')]), /1개가 성공하지 못했습니다/],
    ['a completed run without a conclusion', json([{ status: 'completed' }]), /1개가 성공하지 못했습니다/],
    ['a completed run whose conclusion is no text', json([run('completed', null)]), /성공하지 못했습니다/],
    ['a conclusion in other letters', json([run('completed', 'SUCCESS')]), /성공하지 못했습니다/],
    [
      'runs that succeeded, failed and still run',
      json([passed, run('completed', 'failure'), run('in_progress'), run('queued')]),
      /CI 실행 4개 중 1개가 성공하지 못했고 2개가 아직 끝나지 않았습니다/,
    ],
    [
      'a gh that is not installed',
      { code: 127, stderr: 'gh: command not found\n' },
      /물을 수 없습니다 \(종료 코드 127\)/,
    ],
    [
      'a gh that is not logged in',
      { code: 4, stderr: 'gh auth login\n' },
      /물을 수 없습니다 \(종료 코드 4\)/,
    ],
    [
      'a gh that fails although it printed runs that succeeded',
      { code: 1, stdout: JSON.stringify([passed]) },
      /물을 수 없습니다 \(종료 코드 1\)/,
    ],
    ['output that is no JSON', { stdout: 'no runs found\n' }, /gh가 답한 CI 결과를 읽을 수 없습니다/],
    ['no output', { stdout: '' }, /읽을 수 없습니다/],
    ['JSON that is no list', json({ status: 'completed', conclusion: 'success' }), /읽을 수 없습니다/],
    ['JSON null', json(null), /읽을 수 없습니다/],
    ['a list of something else', json(['completed']), /읽을 수 없습니다/],
    ['a list with an empty entry', json([passed, null]), /읽을 수 없습니다/],
    ['a list of lists', json([[passed]]), /읽을 수 없습니다/],
    ['a run without a status', json([{ conclusion: 'success' }]), /읽을 수 없습니다/],
    ['a run whose status is no text', json([run(7 as unknown as string, 'success')]), /읽을 수 없습니다/],
  ];

  for (const [name, gh, line] of table) {
    // `force` is about sessions at work: it changes nothing about what the checks must say.
    for (const force of [false, true]) {
      const title = `${name}${force ? ', with force' : ''}`;
      it(`${title}: ${line === undefined ? 'deploys' : 'refused'}`, LIMIT, async () => {
        const m = installed({ force, programs: { gh } });
        const result = await m.deploy();
        if (line === undefined) {
          assert.deepEqual(result, deployed(true));
          return;
        }
        assert.deepEqual(result, refused('ci'));
        assert.match(m.lines.at(-1) ?? '', line);
        assert.equal(m.lines.at(-1)?.startsWith('배포하지 않습니다: '), true);
        assert.deepEqual(m.serviceLog, []);
        assert.equal(
          existsSync(join(m.releases, NEW)),
          false,
          'nothing is built for a commit that is refused',
        );
      });

      it(`${title}: not asked without ciCheck`, LIMIT, async () => {
        const m = installed({ force, ciCheck: false, programs: { gh } });
        assert.deepEqual(await m.deploy(), deployed(true));
        assert.equal(
          m.calls.some((call) => call.command === 'gh'),
          false,
        );
        assert.ok(m.lines.includes('CI 결과는 확인하지 않습니다.'));
      });
    }
  }
});

describe('deploy: on a machine without gh, GitHub is asked itself', () => {
  /** What the runner of the command line answers for a program that is not there. */
  const NO_GH: Answer = { code: 127 };
  const ORIGIN = 'https://github.com/example/bridge.git';
  /** What git prints for the remote of a working copy that was cloned from there. */
  const REMOTE: Answer = { code: 0, stdout: `${ORIGIN}\n`, stderr: '' };
  const run = (status: string, conclusion: unknown = ''): Record<string, unknown> => ({ status, conclusion });
  const passed = run('completed', 'success');
  const said = (runs: unknown): ChecksAnswer => ({ ok: true, runs }) as ChecksAnswer;

  /** A machine without `gh`, whose working copy has that remote and for which the API answers that. */
  const without = (answer: unknown, options: Options = {}): Machine =>
    installed({
      ...options,
      programs: { gh: NO_GH, remote: REMOTE, ...options.programs },
      checks: () => answer,
    });

  /** The line of a deploy that is refused because neither way could say. */
  const neither = (api: string): string =>
    `배포하지 않습니다: gh로 CI 결과를 물을 수 없습니다 (종료 코드 127). ${api} gh를 설치해 로그인하거나 --no-ci-check를 붙여 배포해 주세요.`;
  const NOT_GITHUB = 'origin의 주소에서 github.com의 저장소를 읽지 못해 GitHub API에도 묻지 못했습니다.';
  const UNREACHABLE = 'GitHub API에도 연결하지 못했습니다.';
  const UNREAD = 'GitHub API가 답한 CI 결과도 읽을 수 없습니다.';

  it(
    'asks the API about the repository of the remote origin once gh could not be started, says so, and deploys a commit whose runs all succeeded',
    LIMIT,
    async () => {
      const m = without(said([passed, passed]));

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(m.calls.slice(0, 4), [
        { command: 'git', args: ['rev-parse', 'HEAD'], cwd: m.checkout },
        { command: 'git', args: ['status', '--porcelain'], cwd: m.checkout },
        {
          command: 'gh',
          args: ['run', 'list', '--commit', NEW, '--json', 'status,conclusion'],
          cwd: m.checkout,
        },
        { command: 'git', args: ['remote', 'get-url', 'origin'], cwd: m.checkout },
      ]);
      assert.deepEqual(m.direct, [{ remote: ORIGIN, sha: NEW }], 'the address without its line break');
      assert.deepEqual(m.lines.slice(0, 4), [
        '배포할 커밋을 확인합니다.',
        'GitHub에 커밋 aaaaaaa의 CI 결과를 묻습니다.',
        'gh가 없어 GitHub API에 직접 묻습니다.',
        '작업 중인 세션이 있는지 확인합니다.',
      ]);
      assert.equal(m.running(), versionOf(NEW));
    },
  );

  describe('judges what the API answers by the rule that judges the answer of gh', () => {
    /** The runs of a commit, and the line that says what was found; nothing: the deploy goes on. */
    const table: readonly (readonly [string, readonly unknown[], RegExp | undefined])[] = [
      ['one run that succeeded', [passed], undefined],
      ['several runs that all succeeded', [passed, passed, passed], undefined],
      ['no run', [], /^배포하지 않습니다: 이 커밋의 CI 실행이 없습니다\.$/],
      ['a run in progress', [run('in_progress', null)], /CI 실행 1개 중 1개가 아직 끝나지 않았습니다/],
      ['a run that waits', [passed, run('queued', null)], /CI 실행 2개 중 1개가 아직 끝나지 않았습니다/],
      [
        'a run that failed',
        [passed, run('completed', 'failure')],
        /CI 실행 2개 중 1개가 성공하지 못했습니다/,
      ],
      ['a run that was cancelled', [run('completed', 'cancelled')], /1개가 성공하지 못했습니다/],
      ['a completed run without a conclusion', [{ status: 'completed' }], /1개가 성공하지 못했습니다/],
      ['a conclusion in other letters', [run('completed', 'SUCCESS')], /성공하지 못했습니다/],
      [
        'runs that succeeded, failed and still run',
        [passed, run('completed', 'failure'), run('in_progress', null), run('queued', null)],
        /CI 실행 4개 중 1개가 성공하지 못했고 2개가 아직 끝나지 않았습니다/,
      ],
    ];
    for (const [name, runs, line] of table) {
      it(`${name}: ${line === undefined ? 'deploys' : 'refused'}`, LIMIT, async () => {
        const direct = without(said(runs));
        const result = await direct.deploy();
        // The same runs, answered by a gh that is there.
        const through = installed({ programs: { gh: { stdout: JSON.stringify(runs) } } });
        assert.deepEqual(result, await through.deploy(), 'both ways end alike');
        assert.equal(direct.lines.at(-1), through.lines.at(-1), 'and say the same about the runs');
        assert.deepEqual(through.direct, [], 'a gh that is there is the only one asked');

        if (line === undefined) {
          assert.deepEqual(result, deployed(true));
          return;
        }
        assert.deepEqual(result, refused('ci'));
        assert.match(direct.lines.at(-1) ?? '', line);
        assert.deepEqual(direct.serviceLog, []);
        assert.equal(existsSync(join(direct.releases, NEW)), false, 'nothing is built');
      });
    }
  });

  it('does not ask GitHub itself while gh is there, whatever gh answers', LIMIT, async () => {
    const there: readonly Answer[] = [
      {},
      { stdout: '[]' },
      { stdout: 'no runs found\n' },
      { code: 1, stderr: 'gh: could not connect\n' },
      { code: 4, stderr: 'gh auth login\n' },
      { code: 126, stderr: 'gh: permission denied\n' },
      { code: 128 },
      { code: -1 },
      { code: 1270 },
      { code: '127' as never },
    ];
    for (const gh of there) {
      const m = installed({
        programs: { gh, remote: REMOTE },
        checks: () => said([passed]),
      });
      await m.deploy();
      assert.deepEqual(m.direct, [], JSON.stringify(gh));
      assert.equal(
        m.calls.some((call) => call.command === 'git' && call.args[0] === 'remote'),
        false,
        'the remote is not even read',
      );
      assert.equal(m.lines.includes('gh가 없어 GitHub API에 직접 묻습니다.'), false);
    }
  });

  describe('refuses where neither way can say: its line says what was tried and names both ways out', () => {
    type Row = { name: string; remote?: Answer; answer?: unknown; line: string; asked: boolean };
    const rows: readonly Row[] = [
      {
        name: 'a working copy without a remote origin',
        remote: { code: 2, stderr: "error: No such remote 'origin'\n" },
        line: neither(NOT_GITHUB),
        asked: false,
      },
      {
        name: 'a git that cannot name the remote',
        remote: { code: 128, stdout: `${ORIGIN}\n` },
        line: neither(NOT_GITHUB),
        asked: false,
      },
      {
        name: 'a remote that is not on github.com',
        remote: { ...REMOTE, stdout: 'https://gitlab.com/example/bridge.git\n' },
        answer: { ok: false, problem: 'not_github' },
        line: neither(NOT_GITHUB),
        asked: true,
      },
      {
        name: 'a network that is away',
        answer: { ok: false, problem: 'unreachable' },
        line: neither(UNREACHABLE),
        asked: true,
      },
      {
        name: 'a repository that is not public',
        answer: { ok: false, problem: 'refused', status: 404 },
        line: neither('GitHub API는 공개 저장소가 아니거나 없는 저장소라고 답했습니다 (HTTP 404).'),
        asked: true,
      },
      {
        name: 'the limit on requests without credentials',
        answer: { ok: false, problem: 'refused', status: 403 },
        line: neither('GitHub API도 CI 결과를 주지 않았습니다 (HTTP 403).'),
        asked: true,
      },
      {
        name: 'too many requests',
        answer: { ok: false, problem: 'refused', status: 429 },
        line: neither('GitHub API도 CI 결과를 주지 않았습니다 (HTTP 429).'),
        asked: true,
      },
      {
        name: 'an API that is down',
        answer: { ok: false, problem: 'refused', status: 503 },
        line: neither('GitHub API도 CI 결과를 주지 않았습니다 (HTTP 503).'),
        asked: true,
      },
      {
        name: 'an answer that is not the runs of the commit',
        answer: { ok: false, problem: 'unreadable' },
        line: neither(UNREAD),
        asked: true,
      },
      { name: 'runs that are no list', answer: said('completed'), line: neither(UNREAD), asked: true },
      {
        name: 'a run without a status',
        answer: said([passed, { conclusion: 'success' }]),
        line: neither(UNREAD),
        asked: true,
      },
      { name: 'a run that is nothing', answer: said([passed, null]), line: neither(UNREAD), asked: true },
    ];
    for (const row of rows) {
      for (const force of [false, true]) {
        it(`${row.name}${force ? ', with force' : ''}`, LIMIT, async () => {
          const m = without(row.answer, {
            force,
            ...(row.remote === undefined ? {} : { programs: { remote: row.remote } }),
          });
          const before = snapshot(m.root);

          assert.deepEqual(await m.deploy(), refused('ci'));

          assert.equal(m.lines.at(-1), row.line);
          assert.equal(m.lines.at(-2), 'gh가 없어 GitHub API에 직접 묻습니다.');
          assert.equal(m.direct.length, row.asked ? 1 : 0);
          assert.deepEqual(m.serviceLog, [], 'the service is not stopped, and not even asked');
          assert.equal(m.running(), versionOf(OLD));
          assert.deepEqual(snapshot(m.root), before, 'the machine is as it was');
          assert.match(row.line, /gh를 설치해 로그인하거나 --no-ci-check를 붙여 배포해 주세요\.$/);
          assert.equal(/[\n\r]/.test(row.line), false, 'one line');
        });
      }
    }
  });

  it(
    'says of an address it does not read that it read no repository from it, also where the repository is on github.com, and sends, prints and keeps nothing of the address',
    LIMIT,
    async () => {
      /** What stands in an address in the place of a credential; nothing may repeat it. */
      const SECRET = 'not-a-real-token-4f1c';
      // Put together here: written out, an address with a user in front reads like an e-mail address.
      const at = (user: string, rest: string): string => [user, rest].join('@');
      const addresses: readonly string[] = [
        `https://${at(`someone:${SECRET}`, 'github.com/example/bridge.git')}`,
        `https://${at(SECRET, 'github.com/example/bridge.git')}`,
        `ssh://${at('git', 'github.com/example/bridge.git')}`,
        'git://github.com/example/bridge.git',
        `https://gitlab.com/example/bridge.git?token=${SECRET}`,
      ];
      for (const address of addresses) {
        const sent: unknown[] = [];
        const m = installed({
          programs: { gh: NO_GH, remote: { code: 0, stdout: `${address}\n`, stderr: '' } },
          // The adapter of the command line itself, on a `fetch` that notes what would leave the machine.
          checks: (remote, sha) =>
            commitRuns(remote, sha, {
              fetch: (async (...request: unknown[]) => {
                sent.push(request);
                throw new Error('nothing is to be sent');
              }) as typeof fetch,
            }),
        });
        const before = snapshot(m.root);

        assert.deepEqual(await m.deploy(), refused('ci'), address);

        assert.deepEqual(sent, [], 'nothing was sent');
        assert.equal(m.lines.at(-1), neither(NOT_GITHUB));
        for (const line of m.lines) {
          assert.equal(line.includes(SECRET), false, 'no line repeats a part of the address');
          assert.doesNotMatch(line, /someone|example|bridge\.git/);
        }
        assert.deepEqual(snapshot(m.root), before, 'the machine is as it was');
      }
      // The repository of three of those addresses is on github.com: the line does not say otherwise.
      assert.doesNotMatch(NOT_GITHUB, /저장소가 아니/);
      assert.match(NOT_GITHUB, /^origin의 주소에서 github\.com의 저장소를 읽지 못해 /);
    },
  );

  it(
    'takes an answer of another shape for one that cannot be read, deploys on none, and repeats no word of it',
    LIMIT,
    async () => {
      const HOSTILE = 'text-of-an-answer /etc/passwd';
      const shapes: readonly (readonly [string, unknown, string])[] = [
        ['an empty object', {}, neither(UNREAD)],
        ['a yes that is no true', { ok: 'yes', runs: [passed] }, neither(UNREAD)],
        ['a one', { ok: 1, runs: [passed] }, neither(UNREAD)],
        ['a yes without runs', { ok: true }, neither(UNREAD)],
        ['a no without a reason', { ok: false }, neither(UNREAD)],
        ['a no with runs that succeeded', { ok: false, runs: [passed] }, neither(UNREAD)],
        ['a reason nobody knows', { ok: false, problem: HOSTILE }, neither(UNREAD)],
        [
          'a status that is no number',
          { ok: false, problem: 'refused', status: HOSTILE },
          neither('GitHub API도 CI 결과를 주지 않았습니다 (HTTP ?).'),
        ],
        [
          'a refusal without a status',
          { ok: false, problem: 'refused' },
          neither('GitHub API도 CI 결과를 주지 않았습니다 (HTTP ?).'),
        ],
        ['a list', [passed], neither(UNREAD)],
        ['a text', HOSTILE, neither(UNREAD)],
        ['a number', 7, neither(UNREAD)],
        ['nothing', undefined, '배포하지 않습니다: 확인하는 중에 오류가 났습니다 (TypeError).'],
        ['null', null, '배포하지 않습니다: 확인하는 중에 오류가 났습니다 (TypeError).'],
      ];
      for (const [name, answer, line] of shapes) {
        const m = without(answer);
        assert.deepEqual(await m.deploy(), refused('ci'), name);
        assert.equal(m.lines.at(-1), line, name);
        for (const said of m.lines)
          assert.doesNotMatch(said, /text-of-an-answer|passwd|undefined|null|object/, name);
        assert.deepEqual(m.serviceLog, [], name);
        assert.equal(existsSync(join(m.releases, NEW)), false, name);
      }
    },
  );

  it('ends as refused when the question itself fails, or the remote cannot be read', LIMIT, async () => {
    const failing: readonly (readonly [string, Options])[] = [
      [
        'the question throws',
        {
          checks: () => {
            throw new Error('fetch failed below /home/user');
          },
        },
      ],
      ['the question rejects', { checks: () => Promise.reject(new RangeError('boom')) }],
      [
        'git cannot be run for the remote',
        {
          programs: {
            remote: () => {
              throw new Error('spawn git ENOENT');
            },
          },
          checks: () => said([passed]),
        },
      ],
      [
        'the runner answers nothing for the remote',
        { broken: { remote: () => undefined }, checks: () => said([passed]) },
      ],
      [
        'the runner answers no text for the remote',
        { broken: { remote: (answer) => ({ ...answer, code: 0, stdout: 7 }) }, checks: () => said([passed]) },
      ],
    ];
    for (const [name, options] of failing) {
      const m = installed({
        ...options,
        programs: { gh: NO_GH, remote: REMOTE, ...options.programs },
      });
      const before = snapshot(m.root);
      assert.deepEqual(await m.deploy(), refused('ci'), name);
      assert.match(
        m.lines.at(-1) ?? '',
        /^배포하지 않습니다: 확인하는 중에 오류가 났습니다 \((?:Error|RangeError|TypeError)\)\.$/,
        name,
      );
      assert.deepEqual(snapshot(m.root), before, name);
    }
  });

  it('asks neither way without ciCheck', LIMIT, async () => {
    const m = without(said([run('completed', 'failure')]), { ciCheck: false });
    assert.deepEqual(await m.deploy(), deployed(true));
    assert.deepEqual(m.direct, []);
    assert.equal(
      m.calls.some((call) => call.command === 'gh' || call.args[0] === 'remote'),
      false,
    );
    assert.ok(m.lines.includes('CI 결과는 확인하지 않습니다.'));
  });

  it(
    'asks about the commit that is deployed, on a machine that has nothing installed as well',
    LIMIT,
    async () => {
      const m = machine({
        service: 'absent',
        programs: { gh: NO_GH, remote: { ...REMOTE, stdout: `  ${ORIGIN}\n\n` } },
        checks: (_remote, sha) => said(sha === NEW ? [passed] : [run('completed', 'failure')]),
      });
      assert.deepEqual(await m.deploy(), deployed(false));
      assert.deepEqual(m.direct, [{ remote: ORIGIN, sha: NEW }]);
    },
  );
});

describe('deploy: sessions at work', () => {
  /** The phase of a session and whether it is at work. */
  const phases: readonly (readonly [string, boolean])[] = [
    ['queued', true],
    ['starting', true],
    ['running', true],
    ['waiting_approval', true],
    ['idle', false],
    ['dormant', false],
    ['failed', false],
  ];

  for (const [phase, atWork] of phases) {
    it(`a session that is ${phase} ${atWork ? 'stops' : 'does not stop'} a deploy`, LIMIT, async () => {
      const m = installed();
      m.writeState(stateText([phase]));
      assert.deepEqual(
        inspectStateFile(m.stateFile).sessions,
        { [phase]: 1 },
        'the daemon reads the fixture',
      );

      assert.deepEqual(await m.deploy(), atWork ? refused('busy') : deployed(true));
      assert.deepEqual(m.serviceLog, atWork ? [] : ['loaded', 'stop', 'start']);
    });

    it(
      `a session that came to be ${phase} while the release was built ${atWork ? 'stops' : 'does not stop'} a deploy`,
      LIMIT,
      async () => {
        const m = writingMeanwhile(stateText([phase]));

        assert.deepEqual(await m.deploy(), atWork ? refused('busy') : deployed(true));

        assert.deepEqual(
          inspectStateFile(m.stateFile).sessions,
          { [phase]: 1 },
          'the daemon reads the fixture',
        );
        assert.deepEqual(m.serviceLog, atWork ? ['loaded'] : ['loaded', 'stop', 'start']);
      },
    );
  }

  it('says how many sessions are at work', LIMIT, async () => {
    const m = installed();
    m.writeState(
      stateText(['running', 'idle', 'queued', 'waiting_approval', 'dormant', 'running', 'starting']),
    );
    assert.deepEqual(await m.deploy(), refused('busy'));
    assert.equal(m.lines.at(-1), '배포하지 않습니다: 작업 중인 세션이 5개 있습니다.');
  });

  describe('looks at the sessions a second time, right before the service is stopped', () => {
    /** When a session begins, each time after the first look; the last moment is the latest there is. */
    const moments: readonly (readonly [string, (begin: (m: Machine) => void) => Machine])[] = [
      [
        'while the packages are installed',
        (begin) => {
          const m: Machine = installed({
            programs: {
              npm: () => {
                begin(m);
                return {};
              },
            },
          });
          return m;
        },
      ],
      [
        'while the doctor of the new release runs',
        (begin) => {
          const m: Machine = installed({
            programs: {
              doctor: () => {
                begin(m);
                return {};
              },
            },
          });
          return m;
        },
      ],
      [
        'when the service has said that it is loaded',
        (begin) => {
          const m = installed();
          const service = m.deps.service;
          assert.ok(service !== undefined);
          m.deps.service = {
            ...service,
            loaded: async () => {
              const loaded = await service.loaded();
              begin(m);
              return loaded;
            },
          };
          return m;
        },
      ],
    ];

    for (const [moment, make] of moments) {
      it(`a session that begins ${moment}: refused (busy), and the machine is as it was`, LIMIT, async () => {
        const began = stateText(['idle', 'running']);
        const m = make((machine) => machine.writeState(began));
        const before = snapshot(m.root);

        assert.deepEqual(await m.deploy(), refused('busy'));

        assert.equal(m.lines.at(-1), '배포하지 않습니다: 작업 중인 세션이 1개 있습니다.');
        assert.deepEqual(m.serviceLog, ['loaded'], 'the service is asked, and not stopped');
        assert.deepEqual(m.holds, [], 'nothing is held for a deploy that stops nothing');
        assert.equal(m.running(), versionOf(OLD));
        assert.equal(isComplete(m, NEW), true, 'the release stays where it is, complete');
        assert.equal(readFileSync(m.stateFile, 'utf8'), began, 'the state is what the daemon wrote');
        const state = relative(m.root, m.stateFile);
        assert.deepEqual(
          { ...withoutRelease(m, snapshot(m.root), NEW), [state]: before[state] },
          before,
          'nothing but the release is new',
        );
      });
    }

    it('says how many sessions are at work by then', LIMIT, async () => {
      const m = writingMeanwhile(stateText(['running', 'idle', 'queued', 'waiting_approval']));
      assert.deepEqual(await m.deploy(), refused('busy'));
      assert.equal(m.lines.at(-1), '배포하지 않습니다: 작업 중인 세션이 3개 있습니다.');
    });

    it('refuses a state file the daemon could not start from any more, also with force', LIMIT, async () => {
      for (const force of [false, true]) {
        const m = writingMeanwhile('{"schemaVersion": 1, "claims": [', { force });

        assert.deepEqual(await m.deploy(), refused('state'), `force ${force}`);

        assert.equal(m.lines.at(-1), '배포하지 않습니다: 데몬이 읽을 수 없는 상태 파일입니다.');
        assert.deepEqual(m.serviceLog, ['loaded'], 'the service is asked, and not stopped');
        assert.deepEqual(m.holds, []);
        assert.equal(m.running(), versionOf(OLD));
        assert.equal(readlinkSync(m.current), `releases/${OLD}`);
        assert.equal(existsSync(m.backup), false, 'no copy is made of a state that is not switched from');
      }
    });

    it('does not look again where nothing is stopped: no session is cut off there', LIMIT, async () => {
      for (const service of ['absent', undefined] as const) {
        const m: Machine = machine({
          ...(service === undefined ? {} : { service }),
          programs: {
            npm: () => {
              m.writeState(stateText(['running']));
              return {};
            },
          },
        });
        m.addRelease(OLD);
        m.pointAt(OLD);
        m.writeState(STATE);

        assert.deepEqual(await m.deploy(), deployed(false));

        assert.equal(readlinkSync(m.current), `releases/${NEW}`);
        assert.deepEqual(m.serviceLog, service === 'absent' ? [] : ['loaded']);
      }
    });

    describe('with force, says how many sessions it cuts off, once for each number it finds', () => {
      const cut = (count: number): string => `작업 중인 세션 ${count}개를 중단하고 배포합니다.`;
      const working = (count: number): string =>
        stateText([...Array.from({ length: count }, () => 'running'), 'idle']);

      /** Sessions at work at the first look and at the second, and the numbers that are said. */
      const table: readonly (readonly [number, number, readonly number[]])[] = [
        [0, 0, []],
        [2, 2, [2]],
        [0, 1, [1]],
        [2, 3, [2, 3]],
        [2, 1, [2, 1]],
        [2, 0, [2]],
      ];
      for (const [first, second, said] of table) {
        const name = `${first} at work before the release is built and ${second} after it`;
        it(`${name}: ${said.length === 0 ? 'no line' : said.join(', then ')}`, LIMIT, async () => {
          const m = writingMeanwhile(working(second), { force: true });
          m.writeState(working(first));

          assert.deepEqual(await m.deploy(), deployed(true));

          assert.deepEqual(
            m.lines.filter((line) => line.includes('중단하고')),
            said.map(cut),
          );
          if (second > 0 && second !== first) {
            assert.equal(
              m.lines[m.lines.indexOf('서비스를 멈춥니다.') - 1],
              cut(second),
              'the number that is cut off is said right before the stop',
            );
          }
          assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start']);
        });
      }
    });

    it(
      'ends as a refusal when the terminal does not take what the second look says: nothing was touched',
      LIMIT,
      async () => {
        const m = writingMeanwhile(stateText(['running']), { force: true });
        const say = m.deps.say;
        m.deps.say = (line) => {
          if (line.includes('중단하고')) throw new Error('the terminal is gone');
          say(line);
        };
        const before = snapshot(m.root);

        assert.deepEqual(await m.deploy(), refused('state'));

        assert.equal(m.lines.at(-1), '배포하지 않습니다: 확인하는 중에 오류가 났습니다 (Error).');
        assert.deepEqual(m.serviceLog, ['loaded'], 'the service is asked, and not stopped');
        assert.deepEqual(m.holds, []);
        assert.equal(m.running(), versionOf(OLD));
        const state = relative(m.root, m.stateFile);
        assert.deepEqual(
          { ...withoutRelease(m, snapshot(m.root), NEW), [state]: before[state] },
          before,
          'nothing but the release is new',
        );
      },
    );
  });

  it('deploys without a state file: there is no session', LIMIT, async () => {
    const m = installed();
    rmSync(m.stateFile);
    assert.deepEqual(await m.deploy(), deployed(true));
  });

  describe('force and ciCheck, against sessions at work and a commit that failed its checks', () => {
    const failedRun: Answer = { stdout: JSON.stringify([{ status: 'completed', conclusion: 'failure' }]) };
    /** force, ciCheck, sessions at work, checks failed: the result. */
    const table: readonly (readonly [boolean, boolean, boolean, boolean, DeployResult])[] = [
      [false, true, false, false, deployed(true)],
      [false, true, true, false, refused('busy')],
      [false, true, false, true, refused('ci')],
      [false, true, true, true, refused('ci')],
      [true, true, false, false, deployed(true)],
      [true, true, true, false, deployed(true)],
      [true, true, false, true, refused('ci')],
      [true, true, true, true, refused('ci')],
      [false, false, false, false, deployed(true)],
      [false, false, true, false, refused('busy')],
      [false, false, false, true, deployed(true)],
      [false, false, true, true, refused('busy')],
      [true, false, false, false, deployed(true)],
      [true, false, true, false, deployed(true)],
      [true, false, false, true, deployed(true)],
      [true, false, true, true, deployed(true)],
    ];
    for (const [force, ciCheck, busy, failed, result] of table) {
      const name = `force ${force}, ciCheck ${ciCheck}, ${busy ? 'two sessions at work' : 'idle'}, checks ${failed ? 'failed' : 'passed'}`;
      it(`${name}: ${called(result)}`, LIMIT, async () => {
        const m = installed({ force, ciCheck, programs: failed ? { gh: failedRun } : {} });
        if (busy) m.writeState(stateText(['running', 'waiting_approval', 'idle']));

        assert.deepEqual(await m.deploy(), result);

        assert.equal(
          m.lines.includes('작업 중인 세션 2개를 중단하고 배포합니다.'),
          force && busy && result.outcome === 'deployed',
          'a forced deploy says how many sessions it cuts off',
        );
        if (result.outcome !== 'deployed') assert.deepEqual(m.serviceLog, []);
      });
    }
  });

  describe('takes only the two values of force and ciCheck for what they say', () => {
    const failedRun: Answer = { stdout: JSON.stringify([{ status: 'completed', conclusion: 'failure' }]) };

    /** What a caller hands over as `force`, and whether sessions at work are cut off. */
    const forces: readonly (readonly [string, unknown, boolean])[] = [
      ['true', true, true],
      ['false', false, false],
      ['nothing', undefined, false],
      ['null', null, false],
      ['the number 1', 1, false],
      ['the text "true"', 'true', false],
      ['the text "false"', 'false', false],
      ['an object', {}, false],
    ];
    for (const [name, force, cuts] of forces) {
      it(`force ${name}: sessions at work are ${cuts ? 'cut off' : 'not cut off'}`, LIMIT, async () => {
        const m = installed();
        m.deps.force = force as boolean;
        m.writeState(stateText(['running']));

        assert.deepEqual(await m.deploy(), cuts ? deployed(true) : refused('busy'));
        assert.deepEqual(m.serviceLog, cuts ? ['loaded', 'stop', 'start'] : []);
      });

      it(
        `force ${name}: sessions that began while the release was built are ${cuts ? 'cut off' : 'not cut off'}`,
        LIMIT,
        async () => {
          const m = writingMeanwhile(stateText(['running']));
          m.deps.force = force as boolean;

          assert.deepEqual(await m.deploy(), cuts ? deployed(true) : refused('busy'));
          assert.deepEqual(m.serviceLog, cuts ? ['loaded', 'stop', 'start'] : ['loaded']);
        },
      );
    }

    /** What a caller hands over as `ciCheck`, and whether GitHub is asked. */
    const checks: readonly (readonly [string, unknown, boolean])[] = [
      ['true', true, true],
      ['false', false, false],
      ['nothing', undefined, true],
      ['null', null, true],
      ['the number 0', 0, true],
      ['an empty text', '', true],
      ['the text "false"', 'false', true],
    ];
    for (const [name, ciCheck, asked] of checks) {
      it(`ciCheck ${name}: GitHub is ${asked ? 'asked' : 'not asked'}`, LIMIT, async () => {
        const m = installed({ programs: { gh: failedRun } });
        m.deps.ciCheck = ciCheck as boolean;

        assert.deepEqual(await m.deploy(), asked ? refused('ci') : deployed(true));
        assert.equal(
          m.calls.some((call) => call.command === 'gh'),
          asked,
        );
        if (asked) assert.deepEqual(m.serviceLog, []);
      });
    }
  });

  it('refuses a state file the daemon could not start from also with force', LIMIT, async () => {
    for (const content of ['', '[]', '{}', '{"schemaVersion": 99}', '{"schemaVersion": 1, "claims": [']) {
      const m = installed({ force: true, ciCheck: false });
      m.writeState(content);
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), refused('state'), content);

      assert.deepEqual(snapshot(m.root), before);
      assert.deepEqual(m.serviceLog, []);
    }
  });
});

// ----------------------------------------------------------------------------- a machine on which no service is loaded

describe('deploy: a machine on which no service is loaded', () => {
  /** The last lines on a machine without a service. */
  const NO_SERVICE = [
    '배포했습니다: 1.2.3+aaaaaaa.',
    '서비스가 없어 데몬은 시작하지 않았습니다.',
    'service install 명령으로 서비스를 설치해 주세요.',
  ];
  /** The last lines where the service is installed and not loaded: it was stopped by hand. */
  const STOPPED_SERVICE = [
    '배포했습니다: 1.2.3+aaaaaaa.',
    '서비스가 멈춰 있어 데몬은 시작하지 않았습니다.',
    'service start 명령으로 서비스를 시작해 주세요.',
  ];

  it('deploys for the first time: no link, no state file, no service manager', LIMIT, async () => {
    const m = machine({ service: 'absent' });

    assert.deepEqual(await m.deploy(), deployed(false));

    assert.deepEqual(readdirSync(m.installDir).sort(), ['current', 'releases']);
    assert.deepEqual(readdirSync(m.releases), [NEW]);
    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    assert.equal(isComplete(m, NEW), true);
    for (const dir of [m.installDir, m.releases, join(m.releases, NEW)]) {
      assert.equal(statSync(dir).mode & 0o777, 0o700, 'only the owner enters what the deploy makes');
    }
    assert.equal(existsSync(m.stateDir), false, 'there is no state to copy, and no directory is made for it');
    assert.deepEqual(m.naps, [], 'nothing is waited for');
    assert.deepEqual(m.lines.slice(-3), NO_SERVICE);
    assert.equal(
      m.lines.some((line) => /멈춥니다|시작하고/.test(line)),
      false,
      'steps 6 and 8 are left out',
    );
  });

  it(
    'deploys where the service is installed and was stopped by hand: it is asked, neither stopped nor started, and service start is named',
    LIMIT,
    async () => {
      const m = machine();
      m.addRelease(OLD);
      m.pointAt(OLD);
      m.writeState(STATE);

      assert.deepEqual(await m.deploy(), deployed(false));

      assert.deepEqual(m.serviceLog, ['loaded'], 'the service is asked, and neither stopped nor started');
      assert.equal(m.isLoaded(), false);
      assert.equal(readlinkSync(m.current), `releases/${NEW}`);
      assert.deepEqual(m.naps, []);
      assert.deepEqual(m.lines.slice(-3), STOPPED_SERVICE);
      assert.equal(
        m.lines.some((line) => /멈춥니다|시작하고/.test(line)),
        false,
        'steps 6 and 8 are left out',
      );
    },
  );

  it(
    'tells a service that was stopped by hand from a machine without a service by its last two lines, and by nothing else it says or does',
    LIMIT,
    async () => {
      const before = (m: Machine): Machine => {
        m.addRelease(OLD);
        m.pointAt(OLD);
        m.writeState(STATE);
        return m;
      };
      const stopped = before(machine());
      const without = before(machine({ service: 'absent' }));

      assert.deepEqual(await stopped.deploy(), await without.deploy());

      assert.deepEqual(stopped.lines.slice(-3), STOPPED_SERVICE);
      assert.deepEqual(without.lines.slice(-3), NO_SERVICE);
      assert.deepEqual(stopped.lines.slice(0, -2), without.lines.slice(0, -2));
      assert.deepEqual(
        withoutRelease(stopped, snapshot(stopped.root), NEW),
        withoutRelease(without, snapshot(without.root), NEW),
        'the two machines end alike',
      );
      for (const line of [...STOPPED_SERVICE, ...NO_SERVICE]) assert.match(line, /[가-힣]/);
    },
  );

  it(
    'deploys for the first time where a service is installed and not loaded, and names service start as well',
    LIMIT,
    async () => {
      const m = machine();

      assert.deepEqual(await m.deploy(), deployed(false));

      assert.deepEqual(m.serviceLog, ['loaded']);
      assert.equal(readlinkSync(m.current), `releases/${NEW}`);
      assert.deepEqual(m.lines.slice(-3), STOPPED_SERVICE);
    },
  );

  it('switches from the release before and keeps the state, without starting anything', LIMIT, async () => {
    const m = machine({ service: 'absent' });
    m.addRelease(OLD);
    m.pointAt(OLD);
    m.writeState(STATE);

    assert.deepEqual(await m.deploy(), deployed(false));

    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
    assert.equal(readFileSync(m.backup, 'utf8'), STATE);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD]);
  });

  it('leaves no copy of an earlier deploy where there is no state to copy', LIMIT, async () => {
    const m = machine({ service: 'absent' });
    mkdirSync(m.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(m.backup, 'the state before an earlier deploy\n');

    assert.deepEqual(await m.deploy(), deployed(false));

    assert.deepEqual(readdirSync(m.stateDir), [], 'a copy always holds the state before the last deploy');
  });

  it('goes back to the release before when the link cannot be switched', LIMIT, async () => {
    const m = machine({ service: 'absent' });
    m.addRelease(OLD);
    m.pointAt(OLD);
    m.writeState(STATE);
    // A directory under the name the new link is made under: it cannot be made.
    mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.match(m.lines.at(-2) ?? '', /^오류가 나서 되돌립니다 \(E[A-Z_]+\)\.$/);
    assert.equal(m.lines.at(-1), '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.');
  });

  it('starts no service on the way back that was not loaded at the beginning', LIMIT, async () => {
    const m = machine();
    m.addRelease(OLD);
    m.pointAt(OLD);
    m.writeState(STATE);
    mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.deepEqual(m.serviceLog, ['loaded'], 'the service is asked, and neither stopped nor started');
    assert.equal(m.isLoaded(), false);
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.deepEqual(m.naps, [], 'nothing is waited for');
  });

  it('says by one look whether a release it did not start is up after it went back', LIMIT, async () => {
    for (const state of ['connected', 'disconnected'] satisfies HealthState[]) {
      const m = machine({ service: 'absent' });
      m.addRelease(OLD);
      m.pointAt(OLD);
      m.writeState(STATE);
      // A daemon of the release before, started by hand, says how it is doing.
      writeHealth(m.health, {
        pid: 4242,
        version: versionOf(OLD),
        startedAt: new Date(T0).toISOString(),
        state,
        updatedAt: new Date(T0).toISOString(),
      });
      m.deps.isAlive = (pid) => pid === 4242;
      mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });

      assert.deepEqual(await m.deploy(), {
        outcome: 'rolled_back',
        sha: NEW,
        healthy: state === 'connected',
      });

      assert.deepEqual(m.naps, [], 'nothing is waited for');
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    }
  });

  it(
    'ends a first deploy that cannot make the link as failed, with no link and nothing started',
    LIMIT,
    async () => {
      const m = machine({ service: 'absent' });
      mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined);
      assert.equal(isComplete(m, NEW), true, 'the release stays');
      assert.match(m.lines.at(-2) ?? '', /^오류가 나서 되돌립니다 \(E[A-Z_]+\)\.$/);
      assert.equal(m.lines.at(-1), '배포하지 못했습니다: 되돌아갈 이전 릴리스가 없습니다.');
    },
  );

  it('touches no service that could not say whether it is loaded', LIMIT, async () => {
    for (const how of ['throws', 'rejects'] as const) {
      const m = machine({ fault: { at: 'service.loaded', nth: 1, how } });
      m.addRelease(OLD);
      m.pointAt(OLD);
      m.writeState(STATE);
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.deepEqual(m.serviceLog, ['loaded']);
      assert.equal(m.isLoaded(), false);
      assert.deepEqual(withoutRelease(m, snapshot(m.root), NEW), before, 'nothing but the release is new');
      assert.deepEqual(m.lines.slice(-2), [
        '오류가 나서 되돌립니다 (Error).',
        '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ]);
    }
  });

  it('leaves a `current` that is no link alone, and the service with it', LIMIT, async () => {
    for (const make of [
      (m: Machine) => mkdirSync(join(m.current, 'src'), { recursive: true }),
      (m: Machine) => writeFileSync(m.current, 'not a link\n'),
    ]) {
      const m = machine();
      m.addRelease(OLD);
      make(m);
      m.writeState(STATE);
      m.serve();
      const before = snapshot(m.root);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.deepEqual(withoutRelease(m, snapshot(m.root), NEW), before);
      assert.deepEqual(m.serviceLog, [], 'the service is not touched');
      assert.equal(m.isLoaded(), true);
      assert.deepEqual(m.lines.slice(-2), [
        'current가 링크가 아니어서 바꾸지 않고 되돌립니다.',
        '배포하지 못했습니다: 아무것도 바꾸지 않았습니다.',
      ]);
    }
  });
});

// ----------------------------------------------------------------------------- a release that does not come up

describe('deploy: a new release that does not come up', () => {
  /** What the daemon of the new release says of itself in place of "connected, and here I am". */
  const unwell: readonly (readonly [string, Partial<Health> | undefined])[] = [
    ['writes no health file', undefined],
    ['reports the version of another release', { version: versionOf(commit('c')) }],
    ['reports the version of a working copy', { version: '1.2.3+dev' }],
    ...(['starting', 'disconnected', 'stopping', 'failed'] satisfies HealthState[]).map(
      (state) => [`stays ${state}`, { state }] as const,
    ),
    ['reports a process that is gone', { pid: 99 }],
  ];

  for (const [name, said] of unwell) {
    for (const oldComesUp of [true, false]) {
      const title = `a daemon that ${name}: back to the release before, which ${oldComesUp ? 'comes up' : 'does not come up either'}`;
      it(title, LIMIT, async () => {
        const stops: unknown[] = [];
        const restarts: unknown[] = [];
        const m: Machine = installed({
          reports: (version) => (version === versionOf(NEW) ? said : oldComesUp ? {} : undefined),
          onStop: () => {
            if (m.running() === versionOf(NEW)) stops.push({ link: linkOf(m), state: textOf(m.stateFile) });
          },
          onStart: (version) => {
            if (version === versionOf(NEW)) m.writeState(CHANGED);
            else restarts.push({ version, link: linkOf(m), state: textOf(m.stateFile) });
          },
        });

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: oldComesUp });

        assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop', 'start']);
        assert.equal(m.isLoaded(), true);
        assert.equal(m.running(), versionOf(OLD));
        assert.deepEqual(
          stops,
          [{ link: `releases/${NEW}`, state: CHANGED }],
          'the new release is stopped before anything is put back',
        );
        assert.deepEqual(
          restarts,
          [{ version: versionOf(OLD), link: `releases/${OLD}`, state: STATE }],
          'the old release is started on its own link and its own state',
        );

        assert.equal(readlinkSync(m.current), `releases/${OLD}`);
        assert.deepEqual(readdirSync(m.installDir).sort(), ['current', 'releases']);
        assert.ok(readFileSync(m.stateFile).equals(Buffer.from(STATE)), 'the state is back byte for byte');
        assert.equal(statSync(m.stateFile).mode & 0o777, 0o600);
        assert.equal(readFileSync(m.backup, 'utf8'), STATE);
        assert.deepEqual(
          readdirSync(m.stateDir)
            .filter((entry) => entry !== 'health.json')
            .sort(),
          ['state.json', STATE_BACKUP],
        );
        assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD], 'the new release stays, complete');
        assert.equal(isComplete(m, NEW), true);

        assert.equal(m.naps.length, oldComesUp ? NAPS + 1 : NAPS * 2);
        assert.equal(
          m.naps.every((ms) => ms === HEALTH_POLL_MS),
          true,
        );
        assert.deepEqual(m.lines.slice(-2), [
          `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
          oldComesUp
            ? '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.'
            : '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
        ]);
      });
    }
  }

  it('waits HEALTH_TIMEOUT_MS for the new version and no longer', LIMIT, async () => {
    let gaveUpAt: number | undefined;
    const m: Machine = installed({
      reports: onlyOldComesUp,
      onStop: () => {
        if (m.serviceLog.length > 2) gaveUpAt = m.deps.now();
      },
    });
    await m.deploy();
    assert.equal(gaveUpAt, T0 + HEALTH_TIMEOUT_MS);
  });

  it('takes a new version that comes up with the last look', LIMIT, async () => {
    const m: Machine = installed({
      reports: (version) =>
        version !== versionOf(NEW) || m.naps.length === NAPS ? {} : { state: 'starting' },
    });
    assert.deepEqual(await m.deploy(), deployed(true));
    assert.equal(m.naps.length, NAPS);
  });

  it('ends the wait where the clock does not move', LIMIT, async () => {
    const m = installed({ reports: () => undefined, now: () => T0 });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.equal(m.naps.length, NAPS * 2);
    assert.equal(m.isLoaded(), true);
  });

  it(
    'gives up when HEALTH_TIMEOUT_MS have passed by the clock, however few looks that took',
    LIMIT,
    async () => {
      // Every nap takes a third of the time a daemon gets: the machine was busy, or asleep.
      const m: Machine = installed({
        reports: () => undefined,
        now: () => T0 + m.naps.length * (HEALTH_TIMEOUT_MS / 3),
      });

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.equal(m.naps.length, 3 + 3, 'three looks for the new release, three for the old');
    },
  );

  it('goes back when the state cannot be copied, and uses no copy of an earlier deploy', {
    ...LIMIT,
    skip: process.getuid?.() === 0 ? 'the owner of every file can read it' : false,
  }, async () => {
    const earlier = 'the state before an earlier deploy\n';
    const m: Machine = installed({
      // The state file turns unreadable while the daemon stops.
      onStop: () => chmodSync(m.stateFile, 0o000),
    });
    writeFileSync(m.backup, earlier, { mode: 0o600 });

    let result: DeployResult;
    try {
      result = await m.deploy();
    } finally {
      chmodSync(m.stateFile, 0o600);
    }

    assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE, 'the state is what the old daemon left');
    assert.equal(readFileSync(m.backup, 'utf8'), earlier, 'the earlier copy is neither replaced nor used');
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start']);
    assert.equal(m.running(), versionOf(OLD));
    assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    assert.equal(m.lines.at(-2), '오류가 나서 되돌립니다 (EACCES).');
  });

  it('leaves no half copy behind when the copy of the state cannot be put in its place', LIMIT, async () => {
    const m = installed();
    // A directory under the name of the copy: the copy is made beside it and cannot replace it.
    mkdirSync(join(m.backup, 'in the way'), { recursive: true });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    assert.deepEqual(readdirSync(m.backup), ['in the way']);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], 'the new release is not started');
  });

  it(
    'goes back when the state file is a link that leads nowhere: it is there and cannot be kept',
    LIMIT,
    async () => {
      const m = installed();
      rmSync(m.stateFile);
      symlinkSync('gone.json', m.stateFile);

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.equal(readlinkSync(m.stateFile), 'gone.json', 'the link is neither replaced nor removed');
      assert.equal(existsSync(m.backup), false);
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], 'the new release is not started');
      assert.equal(m.running(), versionOf(OLD));
      assert.equal(m.lines.at(-2), '오류가 나서 되돌립니다 (ENOENT).');
    },
  );

  it('goes back at once when the service would not start', LIMIT, async () => {
    for (const how of ['throws', 'rejects'] as const) {
      const m = installed({ fault: { at: 'service.start', nth: 1, how } });

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop', 'start']);
      assert.equal(m.running(), versionOf(OLD));
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.naps, [HEALTH_POLL_MS], 'only the old release is waited for');
      assert.equal(m.lines.at(-2), '서비스가 시작되지 않아 되돌립니다 (Error).');
    }
  });

  it('asks the service to start a second time on the way back, and no more often', LIMIT, async () => {
    const m = installed({ reports: onlyOldComesUp });
    const service = m.deps.service;
    assert.ok(service !== undefined);
    // The service starts the new release and then refuses every further start.
    let starts = 0;
    m.deps.service = {
      ...service,
      start: async () => {
        starts += 1;
        if (starts > 1) throw new Error('launchd did not load the service');
        await service.start();
      },
    };

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.equal(starts - 1, 2, 'two tries on the way back');
    assert.equal(m.isLoaded(), false);
    assert.equal(readlinkSync(m.current), `releases/${OLD}`, 'the link and the state are back all the same');
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.equal(m.naps.length, NAPS + 1, 'a release that was not started is not waited for');
    assert.deepEqual(m.lines.slice(-3), [
      '서비스를 시작하지 못했습니다 (Error).',
      '서비스를 시작하지 못했습니다 (Error).',
      '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
    ]);
  });

  describe('a start that fails, and what the service itself says about it', () => {
    /** What a service says of a start that left it loaded without a daemon, as `service start` says it. */
    const OWN_WORDS = [
      '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
      'doctor로 원인을 확인해 주세요.',
    ];

    /**
     * An installed machine whose service refuses the starts the test names, counted from 1, and
     * is asked what it says about each refusal. `asked` holds what it was asked about.
     */
    const refusing = (
      failing: readonly number[],
      startFailure: unknown,
      options: Options = {},
    ): { m: Machine; refusals: Error[]; asked: unknown[] } => {
      const m = installed(options);
      const service = m.deps.service;
      assert.ok(service !== undefined);
      const refusals: Error[] = [];
      const asked: unknown[] = [];
      let starts = 0;
      m.deps.service = {
        ...service,
        start: async () => {
          starts += 1;
          if (!failing.includes(starts)) return service.start();
          // The message holds a path, which no line may repeat.
          const refusal = new Error(`launchd kept the service loaded below ${m.root}`);
          refusals.push(refusal);
          throw refusal;
        },
        startFailure:
          typeof startFailure !== 'function'
            ? (startFailure as never)
            : (error: unknown) => {
                asked.push(error);
                return (startFailure as (error: unknown) => readonly string[] | undefined)(error);
              },
      };
      return { m, refusals, asked };
    };

    it(
      'says the words of the service before the line that says the deploy goes back, when the new release is not started',
      LIMIT,
      async () => {
        const { m, refusals, asked } = refusing([1], () => OWN_WORDS);

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

        assert.deepEqual(m.lines.slice(-5), [
          `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_MS / 1000}초 기다립니다.`,
          ...OWN_WORDS,
          '서비스가 시작되지 않아 되돌립니다 (Error).',
          '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
        ]);
        assert.equal(refusals.length, 1);
        assert.deepEqual(asked, refusals, 'the service is asked about the very error of the start');
        assert.equal(m.running(), versionOf(OLD));
      },
    );

    it(
      'says the words of the service in place of the name of the error, for each start that fails on the way back',
      LIMIT,
      async () => {
        const { m, refusals, asked } = refusing([2, 3], () => OWN_WORDS, { reports: onlyOldComesUp });

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

        assert.deepEqual(m.lines.slice(-6), [
          `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
          ...OWN_WORDS,
          ...OWN_WORDS,
          '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
        ]);
        assert.equal(refusals.length, 2, 'two tries on the way back');
        assert.deepEqual(asked, refusals);
        assert.equal(
          m.lines.some((line) => line.startsWith('서비스를 시작하지 못했습니다')),
          false,
          'the line that only names the error is not said beside them',
        );
      },
    );

    it('says the words for the start they are about, and names the error of another one', LIMIT, async () => {
      const first: unknown[] = [];
      const { m } = refusing(
        [2, 3],
        (error: unknown) => {
          first.push(error);
          return first.length === 1 ? OWN_WORDS : undefined;
        },
        { reports: onlyOldComesUp },
      );

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.deepEqual(m.lines.slice(-4), [
        ...OWN_WORDS,
        '서비스를 시작하지 못했습니다 (Error).',
        '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ]);
    });

    describe('names the error where the service has no words of its own for it', () => {
      /** What a service answers in place of lines, and a service that cannot be asked at all. */
      const answers: readonly (readonly [string, unknown])[] = [
        ['a service that is asked nothing of the kind', undefined],
        ['nothing', () => undefined],
        ['null', () => null],
        ['no line', () => []],
        ['a text that is no list', () => OWN_WORDS[0]],
        ['a list that holds something else than a text', () => [OWN_WORDS[0], 7]],
        ['a line that is empty', () => [OWN_WORDS[0], '']],
        ['a text of two lines', () => [OWN_WORDS.join('\n')]],
        ['a text that would act on a terminal', () => [`${OWN_WORDS[0]}\u001b[2J`]],
        ['a promise of lines', () => Promise.resolve(OWN_WORDS)],
        ['an object', () => ({ lines: OWN_WORDS })],
        [
          'a question that throws',
          () => {
            throw new Error('the service cannot say');
          },
        ],
        ['something that cannot be asked', 'no function'],
      ];
      for (const [name, startFailure] of answers) {
        it(name, LIMIT, async () => {
          const early = refusing([1], startFailure);
          assert.deepEqual(await early.m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });
          assert.deepEqual(early.m.lines.slice(-3), [
            `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_MS / 1000}초 기다립니다.`,
            '서비스가 시작되지 않아 되돌립니다 (Error).',
            '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
          ]);

          const late = refusing([2, 3], startFailure, { reports: onlyOldComesUp });
          assert.deepEqual(await late.m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });
          assert.deepEqual(late.m.lines.slice(-4), [
            `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
            '서비스를 시작하지 못했습니다 (Error).',
            '서비스를 시작하지 못했습니다 (Error).',
            '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
          ]);
        });
      }
    });

    it('asks the service about no failure but that of a start', LIMIT, async () => {
      const asked: unknown[] = [];
      const m = installed({ fault: { at: 'service.stop', nth: 1, how: 'rejects' } });
      const service = m.deps.service;
      assert.ok(service !== undefined);
      m.deps.service = {
        ...service,
        startFailure: (error) => {
          asked.push(error);
          return OWN_WORDS;
        },
      };

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.deepEqual(asked, []);
      assert.deepEqual(m.lines.slice(-2), [
        '오류가 나서 되돌립니다 (Error).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
    });
  });

  it(
    'asks a service whose stop failed to stop again on the way back, twice and no more often',
    LIMIT,
    async () => {
      const m = installed();
      const service = m.deps.service;
      assert.ok(service !== undefined);
      // The service refuses every stop and goes on running the old release.
      let stops = 0;
      m.deps.service = {
        ...service,
        stop: async () => {
          stops += 1;
          throw new Error('launchd did not unload the service');
        },
      };

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.equal(stops - 1, 2, 'two tries on the way back');
      assert.equal(m.running(), versionOf(OLD));
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.deepEqual(m.lines.slice(-4), [
        '오류가 나서 되돌립니다 (Error).',
        '서비스를 멈추지 못했습니다 (Error).',
        '서비스를 멈추지 못했습니다 (Error).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
    },
  );

  it(
    'asks the service to stop a second time on the way back when the first try fails, and no more often',
    LIMIT,
    async () => {
      const m = installed({ reports: onlyOldComesUp });
      const service = m.deps.service;
      assert.ok(service !== undefined);
      // The service stops for the switch and then refuses every further stop.
      let stops = 0;
      m.deps.service = {
        ...service,
        stop: async () => {
          stops += 1;
          if (stops > 1) throw new Error('launchd did not unload the service');
          await service.stop();
        },
      };

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.equal(stops - 1, 2, 'two tries on the way back');
      assert.equal(m.running(), versionOf(NEW), 'what would not stop still runs');
      assert.equal(
        readlinkSync(m.current),
        `releases/${OLD}`,
        'the link and the state are back all the same',
      );
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.lines.slice(-4), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '서비스를 멈추지 못했습니다 (Error).',
        '서비스를 멈추지 못했습니다 (Error).',
        '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ]);
    },
  );

  it('asks a service whose stop came through to stop no second time on the way back', LIMIT, async () => {
    const m = installed();
    const say = m.deps.say;
    // The service is stopped; then the terminal does not take the line that begins the switch.
    m.deps.say = (line) => {
      if (line === '새 릴리스로 전환합니다.') throw new Error('the terminal is gone');
      say(line);
    };

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start']);
    assert.equal(m.running(), versionOf(OLD));
  });

  it('removes on the way back a state file the new release made where there was none', LIMIT, async () => {
    const m: Machine = installed({
      reports: onlyOldComesUp,
      onStart: (version) => {
        if (version === versionOf(NEW)) m.writeState(CHANGED);
      },
    });
    rmSync(m.stateFile);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.equal(existsSync(m.stateFile), false);
    assert.equal(existsSync(m.backup), false);
  });

  it(
    'leaves the state file alone on the way back when the new release was never started',
    LIMIT,
    async () => {
      const written = stateText(['idle']);
      for (const before of [STATE, undefined]) {
        const m = installed();
        if (before === undefined) rmSync(m.stateFile);
        // The service is stopped and the link is switched; the line of step 8 is not taken. By
        // then something else than the new release has written the state file.
        const say = m.deps.say;
        m.deps.say = (line) => {
          if (!line.startsWith('서비스를 시작하고')) return say(line);
          m.writeState(written);
          throw new Error('the terminal is gone');
        };

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

        assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start'], 'the new release was never started');
        assert.equal(m.running(), versionOf(OLD));
        assert.equal(readFileSync(m.stateFile, 'utf8'), written, 'what is not of the new release stays');
        assert.equal(textOf(m.backup), before);
      }
    },
  );

  it('goes back to a link exactly as it was written', LIMIT, async () => {
    const m = machine({ reports: onlyOldComesUp });
    const old = m.addRelease(OLD);
    symlinkSync(old, m.current);
    m.writeState(STATE);
    m.serve();

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.equal(readlinkSync(m.current), old, 'an absolute link stays absolute');
  });

  it(
    'goes back to the commit itself when the commit that already runs is deployed again',
    LIMIT,
    async () => {
      for (const comesUpAgain of [true, false]) {
        let starts = 0;
        const m: Machine = machine({
          // The daemon does not come up after the deploy has started it, and may after the next start.
          reports: () => (starts === 0 || (starts === 2 && comesUpAgain) ? {} : undefined),
          onStart: () => {
            starts += 1;
            if (starts === 1) m.writeState(CHANGED);
          },
        });
        const release = m.addRelease(NEW);
        m.pointAt(NEW);
        m.writeState(STATE);
        m.serve();
        const before = snapshot(release);

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: comesUpAgain });

        assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop', 'start']);
        assert.equal(m.running(), versionOf(NEW));
        assert.equal(readlinkSync(m.current), `releases/${NEW}`);
        assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
        assert.deepEqual(snapshot(release), before, 'the release is used as it is');
      }
    },
  );

  it('says what could not be put back, and still starts the service', LIMIT, async () => {
    const m: Machine = installed({
      reports: onlyOldComesUp,
      onStart: () => {
        // The copy of the state is lost, and a link cannot be made a second time.
        rmSync(m.backup, { force: true });
        mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });
      },
    });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.equal(m.isLoaded(), true);
    assert.equal(m.running(), versionOf(NEW), 'the service runs what the link still leads to');
    assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop', 'start']);
    assert.deepEqual(m.lines.slice(-4), [
      `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
      '상태 파일을 되돌리지 못했습니다 (ENOENT).',
      'current 링크를 되돌리지 못했습니다 (ERR_FS_EISDIR).',
      '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
    ]);
  });

  it('says where the copy of the state is when it could not be put back', LIMIT, async () => {
    const m: Machine = installed({
      reports: onlyOldComesUp,
      onStart: (version) => {
        if (version !== versionOf(NEW)) return;
        m.writeState(CHANGED);
        // A directory under the name the state is put back under: it cannot be written.
        mkdirSync(`${m.stateFile}.restoring`);
      },
    });

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.equal(readFileSync(m.stateFile, 'utf8'), CHANGED, 'the state is what the new release left');
    assert.equal(readFileSync(m.backup, 'utf8'), STATE, 'the copy is kept');
    assert.equal(readlinkSync(m.current), `releases/${OLD}`, 'the link is put back all the same');
    // What stands under that name is removed before the state is written there, and a directory
    // is not removed. It is that error which is named, not one of clearing up after it.
    assert.equal(m.lines.at(-3), '상태 파일을 되돌리지 못했습니다 (ERR_FS_EISDIR).');
    assert.equal(statSync(`${m.stateFile}.restoring`).isDirectory(), true, 'the directory is left alone');
    assert.deepEqual(m.lines.slice(-2), [
      `상태 파일의 사본은 ${STATE_BACKUP}에 남아 있습니다.`,
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
    ]);
    assert.equal(m.lines.at(-4), `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`);
  });

  describe('when no release ran before', () => {
    /** A service that runs something else than a release: there is no `current` to go back to. */
    const fresh = (options: Options = {}): Machine => {
      const m: Machine = machine({
        reports: () => undefined,
        onStart: () => m.writeState(CHANGED),
        ...options,
      });
      m.serve();
      return m;
    };

    it('stops the service, removes the link and puts the state file back', LIMIT, async () => {
      const m = fresh();
      m.writeState(STATE);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.deepEqual(m.serviceLog, ['loaded', 'stop', 'start', 'stop']);
      assert.equal(m.isLoaded(), false, 'the service is stopped');
      assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined, 'the link is removed');
      assert.deepEqual(readdirSync(m.installDir), ['releases']);
      assert.ok(readFileSync(m.stateFile).equals(Buffer.from(STATE)), 'the state is back byte for byte');
      assert.equal(readFileSync(m.backup, 'utf8'), STATE);
      assert.equal(isComplete(m, NEW), true, 'the release stays');
      assert.equal(m.naps.length, NAPS);
      assert.deepEqual(m.lines.slice(-2), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '배포하지 못했습니다: 이전 릴리스가 없어 서비스를 멈춘 채로 둡니다.',
      ]);
    });

    it('removes the state file the new release made where there was none', LIMIT, async () => {
      const m = fresh();

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.equal(existsSync(m.stateFile), false);
      assert.equal(existsSync(m.backup), false);
      assert.equal(m.isLoaded(), false);
      assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined);
    });

    it('counts a link that leads nowhere as no release', LIMIT, async () => {
      const m = fresh();
      m.pointAt(OLD);
      m.writeState(STATE);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.equal(m.isLoaded(), false);
      assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    });

    it('counts a link that leads to a file as no release', LIMIT, async () => {
      const m = fresh();
      mkdirSync(m.installDir, { recursive: true });
      writeFileSync(join(m.installDir, 'a-file'), 'not a directory\n');
      symlinkSync('a-file', m.current);
      m.writeState(STATE);

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.equal(m.isLoaded(), false);
      assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    });

    it('leaves a link that leads nowhere as it was when it could not switch it', LIMIT, async () => {
      const m = fresh();
      m.pointAt(OLD);
      m.writeState(STATE);
      mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });

      assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

      assert.equal(readlinkSync(m.current), `releases/${OLD}`, 'only the link of this deploy is removed');
      assert.deepEqual(m.serviceLog, ['loaded', 'stop']);
      assert.equal(m.lines.at(-1), '배포하지 못했습니다: 이전 릴리스가 없어 서비스를 멈춘 채로 둡니다.');
    });

    it('deploys when the new release comes up', LIMIT, async () => {
      const m = fresh({ reports: () => ({}) });
      assert.deepEqual(await m.deploy(), deployed(true));
      assert.equal(m.running(), versionOf(NEW));
    });

    it(
      'leaves the service stopped when the state cannot be copied: there is nothing to start',
      LIMIT,
      async () => {
        const m = fresh();
        m.writeState(STATE);
        // A directory under the name of the copy: the copy is made beside it and cannot replace it.
        mkdirSync(join(m.backup, 'in the way'), { recursive: true });

        assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'unhealthy' });

        assert.deepEqual(m.serviceLog, ['loaded', 'stop'], 'the new release is not started');
        assert.equal(lstatSync(m.current, { throwIfNoEntry: false }), undefined, 'no link is made');
        assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
        assert.equal(m.lines.at(-1), '배포하지 못했습니다: 이전 릴리스가 없어 서비스를 멈춘 채로 둡니다.');
      },
    );
  });
});

// ----------------------------------------------------------------------------- the copy of the state

describe('deploy: the copy of the state file', () => {
  /** What lies elsewhere on the machine and is not the deploy's to write. */
  const ELSEWHERE = 'what lies elsewhere\n';
  const elsewhere = (m: Machine): string => join(m.root, 'elsewhere.txt');

  /** What can stand under the name a copy is written under before it is renamed into its place. */
  const IN_THE_WAY: readonly (readonly [name: string, put: (m: Machine, path: string) => void])[] = [
    [
      'what a deploy that was cut off left',
      (_m, path) => writeFileSync(path, 'half a copy', { mode: 0o644 }),
    ],
    ['a link to a file elsewhere', (m, path) => symlinkSync(elsewhere(m), path)],
    ['a link that leads nowhere', (_m, path) => symlinkSync('gone.json', path)],
  ];

  for (const [name, put] of IN_THE_WAY) {
    it(
      `keeps the state in a file of its own where ${name} stands under the name the copy is written under`,
      LIMIT,
      async () => {
        const m = installed();
        writeFileSync(elsewhere(m), ELSEWHERE);
        put(m, `${m.backup}.tmp`);

        assert.deepEqual(await m.deploy(), deployed(true));

        assert.equal(lstatSync(m.backup).isFile(), true, 'the copy is a file, not what stood there');
        assert.equal(readFileSync(m.backup, 'utf8'), STATE);
        assert.equal(statSync(m.backup).mode & 0o777, 0o600);
        assert.equal(readFileSync(elsewhere(m), 'utf8'), ELSEWHERE, 'nothing is written through a link');
        assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
      },
    );

    it(
      `puts the state back into a file of its own where ${name} stands under the name it is written under`,
      LIMIT,
      async () => {
        const m: Machine = installed({
          reports: onlyOldComesUp,
          onStart: (version) => {
            if (version !== versionOf(NEW)) return;
            m.writeState(CHANGED);
            put(m, `${m.stateFile}.restoring`);
          },
        });
        writeFileSync(elsewhere(m), ELSEWHERE);

        assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

        assert.equal(lstatSync(m.stateFile).isFile(), true, 'the state is a file, not what stood there');
        assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
        assert.equal(statSync(m.stateFile).mode & 0o777, 0o600);
        assert.equal(readFileSync(elsewhere(m), 'utf8'), ELSEWHERE, 'nothing is written through a link');
        assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
      },
    );
  }

  it(
    'gives the copy and the state it puts back the mode 0600, whatever the file mode mask of the process takes from a new file',
    LIMIT,
    async () => {
      const m: Machine = installed({
        reports: onlyOldComesUp,
        onStart: (version) => {
          if (version === versionOf(NEW)) writeFileSync(m.stateFile, CHANGED);
        },
      });
      // Nothing is built: under this mask a directory the deploy made could not be written into.
      m.addRelease(NEW);
      const usual = process.umask(0o277);
      let result: DeployResult;
      try {
        result = await m.deploy();
      } finally {
        process.umask(usual);
      }

      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.equal(statSync(m.backup).mode & 0o777, 0o600);
      assert.equal(statSync(m.stateFile).mode & 0o777, 0o600);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    },
  );

  /**
   * Somebody who puts a link to the file elsewhere under a name at the moment the deploy has
   * cleared it: between the removal of what stood there and the making of the file a copy is
   * written into. `letGo` ends the watch; `taken` says whether the name was taken.
   */
  const takenOnceCleared = (m: Machine, name: string): { letGo(): void; taken(): boolean } => {
    const remove = fs.rmSync;
    let taken = false;
    const watched = mock.method(fs, 'rmSync', ((path: fs.PathLike, options?: fs.RmOptions) => {
      remove(path, options);
      if (path === name && !taken) {
        taken = true;
        symlinkSync(elsewhere(m), name);
      }
    }) as typeof fs.rmSync);
    syncBuiltinESMExports();
    return {
      letGo() {
        watched.mock.restore();
        syncBuiltinESMExports();
      },
      taken: () => taken,
    };
  };

  it(
    'makes the file the copy is written into exclusively: what takes that name once it was cleared is not written into, and the deploy goes back',
    LIMIT,
    async () => {
      const m = installed();
      writeFileSync(elsewhere(m), ELSEWHERE);
      const watch = takenOnceCleared(m, `${m.backup}.tmp`);
      let result: DeployResult;
      try {
        result = await m.deploy();
      } finally {
        watch.letGo();
      }

      assert.equal(watch.taken(), true, 'the name was taken inside the window');
      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.deepEqual(m.lines.slice(-2), [
        '오류가 나서 되돌립니다 (EEXIST).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
      assert.equal(readFileSync(elsewhere(m), 'utf8'), ELSEWHERE, 'nothing is written through the link');
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json'], 'no copy is made');
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    },
  );

  it(
    'makes the file the state is put back into exclusively: what takes that name once it was cleared is not written into, and the copy is left',
    LIMIT,
    async () => {
      const m: Machine = installed({
        reports: onlyOldComesUp,
        onStart: (version) => {
          if (version === versionOf(NEW)) m.writeState(CHANGED);
        },
      });
      writeFileSync(elsewhere(m), ELSEWHERE);
      const watch = takenOnceCleared(m, `${m.stateFile}.restoring`);
      let result: DeployResult;
      try {
        result = await m.deploy();
      } finally {
        watch.letGo();
      }

      assert.equal(watch.taken(), true, 'the name was taken inside the window');
      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.deepEqual(m.lines.slice(-4), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '상태 파일을 되돌리지 못했습니다 (EEXIST).',
        `상태 파일의 사본은 ${STATE_BACKUP}에 남아 있습니다.`,
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
      assert.equal(readFileSync(elsewhere(m), 'utf8'), ELSEWHERE, 'nothing is written through the link');
      assert.equal(readFileSync(m.stateFile, 'utf8'), CHANGED, 'the state is what the new release left');
      assert.equal(readFileSync(m.backup, 'utf8'), STATE, 'the copy is kept');
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    },
  );

  /** The process the health file of these machines names: the daemon that is up. */
  const DAEMON = 4242;

  /**
   * A deploy of `NEW` on the files of a machine, made in a process of its own with a time limit.
   * A deploy that waits for a file ends with that process, and the test fails instead of holding
   * the suite for ever. The machine holds the releases of `OLD` and `NEW`, runs `OLD`, and its
   * service is loaded and does at once what it is asked.
   * @param scene `up`: the release whose daemon is up whenever the deploy looks. `pipe`: where a
   *   named pipe takes the place of what is there, while the service stops or while it starts
   *   the new release. `changed`: what the new release makes of the state file when it starts.
   */
  function deployedElsewhere(
    m: Machine,
    scene: { up: string; pipe?: { at: string; when: 'stop' | 'start' }; changed?: string },
  ): { result: DeployResult; lines: string[]; asked: string[] } {
    m.addRelease(OLD);
    m.addRelease(NEW);
    m.pointAt(OLD);
    m.writeState(STATE);
    writeHealth(m.health, {
      pid: DAEMON,
      version: versionOf(scene.up),
      startedAt: new Date(T0).toISOString(),
      state: 'connected',
      updatedAt: new Date(T0).toISOString(),
    });
    const script = [
      "import { execFileSync } from 'node:child_process';",
      "import { rmSync, writeFileSync } from 'node:fs';",
      `import { deploy } from ${JSON.stringify(new URL('../../src/deploy.ts', import.meta.url).href)};`,
      'const [home, checkout, sha, stateFile, daemon, pipeAt, pipeWhen, changed] = process.argv.slice(1);',
      'const lines = [];',
      'const asked = [];',
      'let clock = 0;',
      'let starts = 0;',
      'const putPipe = (when) => {',
      '  if (pipeWhen !== when) return;',
      '  rmSync(pipeAt, { force: true });',
      "  execFileSync('mkfifo', [pipeAt]);",
      '};',
      'const result = await deploy({',
      '  home,',
      '  checkout,',
      "  node: '/opt/node/bin/node',",
      '  force: false,',
      '  ciCheck: false,',
      '  run: async (command, args) => ({',
      '    code: 0,',
      "    stdout: command === 'git' && args[0] === 'rev-parse' ? sha + '\\n' : '',",
      "    stderr: '',",
      '  }),',
      '  service: {',
      '    loaded: async () => {',
      "      asked.push('loaded');",
      '      return true;',
      '    },',
      '    stop: async () => {',
      "      asked.push('stop');",
      "      putPipe('stop');",
      '    },',
      '    start: async () => {',
      "      asked.push('start');",
      '      starts += 1;',
      '      if (starts > 1) return;',
      "      if (changed !== '') writeFileSync(stateFile, changed, { mode: 0o600 });",
      "      putPipe('start');",
      '    },',
      '  },',
      '  isAlive: (pid) => pid === Number(daemon),',
      '  now: () => clock,',
      '  sleep: async (ms) => {',
      '    clock += ms;',
      '  },',
      '  say: (line) => {',
      '    lines.push(line);',
      '  },',
      '  hold: () => () => {},',
      '});',
      'process.stdout.write(JSON.stringify({ result, lines, asked }));',
    ].join('\n');
    const args = [
      m.home,
      m.checkout,
      NEW,
      m.stateFile,
      String(DAEMON),
      scene.pipe?.at ?? '',
      scene.pipe?.when ?? '',
      scene.changed ?? '',
    ];
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script, ...args], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    return JSON.parse(output);
  }

  const isPipe = (path: string): boolean => lstatSync(path).isFIFO();

  it(
    'is not waited for where a named pipe has taken the place of the state file by the time it is copied: the deploy goes back as for a state file it may not read',
    LIMIT,
    () => {
      const m = machine();

      const { result, lines, asked } = deployedElsewhere(m, {
        up: OLD,
        pipe: { at: m.stateFile, when: 'stop' },
      });

      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.deepEqual(lines.slice(-2), [
        '오류가 나서 되돌립니다 (NotRegularFileError).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
      assert.deepEqual(asked, ['loaded', 'stop', 'start'], 'the new release is not started');
      assert.equal(isPipe(m.stateFile), true, 'the pipe is neither read nor removed');
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json'], 'no copy is begun');
    },
  );

  it(
    'is written without a wait where a named pipe stands under the name the copy is written under: the pipe is removed and never opened',
    LIMIT,
    () => {
      const m = machine();
      mkdirSync(m.stateDir, { recursive: true, mode: 0o700 });
      execFileSync('mkfifo', [`${m.backup}.tmp`], { env: { PATH: '/usr/bin:/bin' } });

      const { result, asked } = deployedElsewhere(m, { up: NEW });

      assert.deepEqual(result, deployed(true));
      assert.deepEqual(asked, ['loaded', 'stop', 'start']);
      assert.equal(lstatSync(m.backup).isFile(), true);
      assert.equal(readFileSync(m.backup, 'utf8'), STATE);
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    },
  );

  it(
    'is put back without a wait where a named pipe stands under the name the state is written under: the pipe is removed and never opened',
    LIMIT,
    () => {
      const m = machine();

      const { result, lines, asked } = deployedElsewhere(m, {
        up: OLD,
        pipe: { at: `${m.stateFile}.restoring`, when: 'start' },
        changed: CHANGED,
      });

      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.equal(lines.at(-1), '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.');
      assert.deepEqual(asked, ['loaded', 'stop', 'start', 'stop', 'start']);
      assert.equal(lstatSync(m.stateFile).isFile(), true);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE, 'the state is back');
      assert.deepEqual(readdirSync(m.stateDir).sort(), ['health.json', 'state.json', STATE_BACKUP]);
    },
  );

  it(
    'is not waited for where a named pipe has taken the place of the copy by the time the state is put back: the deploy says that the state is not back, and of no copy that it is left',
    LIMIT,
    () => {
      const m = machine();

      const { result, lines, asked } = deployedElsewhere(m, {
        up: OLD,
        pipe: { at: m.backup, when: 'start' },
        changed: CHANGED,
      });

      assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true });
      assert.deepEqual(lines.slice(-3), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '상태 파일을 되돌리지 못했습니다 (NotRegularFileError).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
      assert.deepEqual(asked, ['loaded', 'stop', 'start', 'stop', 'start']);
      assert.equal(isPipe(m.backup), true, 'the pipe is neither read nor removed');
      assert.equal(readFileSync(m.stateFile, 'utf8'), CHANGED, 'the state is what the new release left');
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    },
  );
});

// ----------------------------------------------------------------------------- the hold

describe('deploy: the hold on what could cut it off', () => {
  const HELD: Held = { what: 'hold', after: '새 릴리스의 doctor를 실행합니다.', service: ['loaded'] };

  /** Each way out after the stop: the machine, the result, the last line, and what the service was asked. */
  const ways: readonly (readonly [string, () => Machine, DeployResult, string, readonly string[]])[] = [
    [
      'the new release comes up',
      () => installed(),
      deployed(true),
      '배포했습니다: 1.2.3+aaaaaaa.',
      ['loaded', 'stop', 'start'],
    ],
    [
      'the new release does not come up and the deploy goes back',
      () => installed({ reports: onlyOldComesUp }),
      { outcome: 'rolled_back', sha: NEW, healthy: true },
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ['loaded', 'stop', 'start', 'stop', 'start'],
    ],
    [
      'neither release comes up',
      () => installed({ reports: () => undefined }),
      { outcome: 'rolled_back', sha: NEW, healthy: false },
      '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ['loaded', 'stop', 'start', 'stop', 'start'],
    ],
    [
      'there is no release to go back to',
      () => {
        const m = machine({ reports: () => undefined });
        m.serve();
        return m;
      },
      { outcome: 'failed', reason: 'unhealthy' },
      '배포하지 못했습니다: 이전 릴리스가 없어 서비스를 멈춘 채로 둡니다.',
      ['loaded', 'stop', 'start', 'stop'],
    ],
    [
      'the service does not stop',
      () => installed({ fault: { at: 'service.stop', nth: 1, how: 'rejects' } }),
      { outcome: 'rolled_back', sha: NEW, healthy: true },
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ['loaded', 'stop', 'stop', 'start'],
    ],
    [
      'the state cannot be copied',
      () => {
        const m = installed();
        mkdirSync(join(m.backup, 'in the way'), { recursive: true });
        return m;
      },
      { outcome: 'rolled_back', sha: NEW, healthy: true },
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ['loaded', 'stop', 'start'],
    ],
    [
      'the terminal does not take the line that begins the stop',
      () => {
        const m = installed();
        const say = m.deps.say;
        m.deps.say = (line) => {
          if (line === '서비스를 멈춥니다.') throw new Error('the terminal is gone');
          say(line);
        };
        return m;
      },
      { outcome: 'rolled_back', sha: NEW, healthy: true },
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ['loaded', 'start'],
    ],
  ];

  for (const [name, make, result, last, service] of ways) {
    it(
      `holds once, right before the stop, and lets go once, at the very end, when ${name}`,
      LIMIT,
      async () => {
        const m = make();

        assert.deepEqual(await m.deploy(), result);

        assert.equal(m.lines.at(-1), last);
        assert.deepEqual(m.holds, [HELD, { what: 'let go', after: last, service }]);
      },
    );
  }

  describe('holds nothing where nothing is stopped', () => {
    const before = (m: Machine): Machine => {
      m.addRelease(OLD);
      m.pointAt(OLD);
      m.writeState(STATE);
      return m;
    };

    /** A deploy that comes past step 5 and stops no service, and how it ends. */
    const table: readonly (readonly [string, () => Machine, DeployResult])[] = [
      [
        'a machine that knows no service manager',
        () => before(machine({ service: 'absent' })),
        deployed(false),
      ],
      ['a service that is not loaded', () => before(machine()), deployed(false)],
      ['a first deploy', () => machine(), deployed(false)],
      [
        'a link that cannot be switched on a machine without a service',
        () => {
          const m = before(machine({ service: 'absent' }));
          mkdirSync(join(m.installDir, 'current.next', 'in the way'), { recursive: true });
          return m;
        },
        { outcome: 'rolled_back', sha: NEW, healthy: false },
      ],
      [
        'a service that cannot say whether it is loaded',
        () => installed({ fault: { at: 'service.loaded', nth: 1, how: 'rejects' } }),
        { outcome: 'rolled_back', sha: NEW, healthy: true },
      ],
      [
        'a service whose answer is neither yes nor no',
        () => {
          const m = installed();
          const service = m.deps.service;
          assert.ok(service !== undefined);
          m.deps.service = { ...service, loaded: async () => 'yes' as unknown as boolean };
          return m;
        },
        { outcome: 'rolled_back', sha: NEW, healthy: true },
      ],
      [
        'a `current` that is no link',
        () => {
          const m = machine();
          m.addRelease(OLD);
          mkdirSync(join(m.current, 'src'), { recursive: true });
          m.writeState(STATE);
          m.serve();
          return m;
        },
        { outcome: 'failed', reason: 'unhealthy' },
      ],
      [
        'a session that began while the release was built',
        () => writingMeanwhile(stateText(['running'])),
        refused('busy'),
      ],
    ];
    for (const [name, make, result] of table) {
      it(`${name}: ${called(result)}`, LIMIT, async () => {
        const m = make();

        assert.deepEqual(await m.deploy(), result);

        assert.deepEqual(m.holds, []);
        assert.equal(m.serviceLog.includes('stop'), false, 'the service is not stopped');
      });
    }
  });

  /** What a deploy that could not be held leaves: the machine as it was, and the service not stopped. */
  const notStopped = async (m: Machine, error: string): Promise<void> => {
    const before = snapshot(m.root);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(m.serviceLog, ['loaded', 'start'], 'the service is not stopped');
    assert.equal(m.running(), versionOf(OLD));
    assert.deepEqual(withoutRelease(m, snapshot(m.root), NEW), before, 'nothing but the release is new');
    assert.deepEqual(m.lines.slice(-3), [
      '새 릴리스의 doctor를 실행합니다.',
      `오류가 나서 되돌립니다 (${error}).`,
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
    ]);
  };

  it('does not stop the service when the hold cannot be got', LIMIT, async () => {
    const m = installed({ fault: { at: 'hold', nth: 1, how: 'throws' } });

    await notStopped(m, 'Error');

    assert.deepEqual(m.holds, [HELD], 'it is asked for once, and there is nothing to let go of');
  });

  describe('takes only a function for what lets go of the hold', () => {
    /** What `hold` returns in place of a function. */
    const answers: readonly (readonly [string, unknown])[] = [
      ['nothing', undefined],
      ['null', null],
      ['true', true],
      ['a number', 1],
      ['a text', 'held'],
      ['an object', { letGo: () => {} }],
      ['a promise of a function', Promise.resolve(() => {})],
    ];
    for (const [name, answer] of answers) {
      it(`${name}: the service is not stopped`, LIMIT, async () => {
        const m = installed();
        let asked = 0;
        m.deps.hold = () => {
          asked += 1;
          return answer as () => void;
        };

        await notStopped(m, 'TypeError');

        assert.equal(asked, 1);
      });
    }

    it('a caller that has no hold to give: the service is not stopped', LIMIT, async () => {
      const m = installed();
      Reflect.deleteProperty(m.deps, 'hold');

      await notStopped(m, 'TypeError');
    });
  });

  it('keeps its result when what lets go of the hold throws, and does not call it again', LIMIT, async () => {
    const ends: readonly (readonly [Options, DeployResult])[] = [
      [{}, deployed(true)],
      [{ reports: onlyOldComesUp }, { outcome: 'rolled_back', sha: NEW, healthy: true }],
    ];
    for (const [options, result] of ends) {
      const m = installed({ ...options, fault: { at: 'letGo', nth: 1, how: 'throws' } });

      assert.deepEqual(await m.deploy(), result);

      assert.deepEqual(
        m.holds.map(({ what }) => what),
        ['hold', 'let go'],
      );
    }
  });

  it(
    'holds while the old release is waited for on the way back, not only until it is asked to start',
    LIMIT,
    async () => {
      const m: Machine = machine({
        // The new release never connects, and the old one needs three looks' time to connect again.
        reports: (version) =>
          version === versionOf(NEW) ? undefined : m.naps.length < NAPS + 3 ? { state: 'starting' } : {},
      });
      m.addRelease(OLD);
      m.pointAt(OLD);
      m.writeState(STATE);
      m.serve();
      const napsWhenLetGo: number[] = [];
      const hold = m.deps.hold;
      m.deps.hold = () => {
        const letGo = hold();
        return () => {
          napsWhenLetGo.push(m.naps.length);
          letGo();
        };
      };

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.deepEqual(napsWhenLetGo, [NAPS + 3], 'every look at the health file came before');
    },
  );
});

// ----------------------------------------------------------------------------- failing dependencies

describe('deploy: a dependency that fails from step 6 on', () => {
  type Scenario = {
    name: string;
    /** The machine before the deploy, with the fault to inject. */
    make: (fault?: Fault) => Machine;
    /** What a run in which nothing fails ends in. */
    baseline: DeployResult;
    /** The steps the baseline goes through. */
    steps: readonly number[];
    /** What a run with a fault in a step may end in. */
    allowed: (step: number) => readonly string[];
  };

  const changingState =
    (get: () => Machine) =>
    (version: string | undefined): void => {
      if (version === versionOf(NEW)) get().writeState(CHANGED);
    };

  const scenarios: readonly Scenario[] = [
    {
      name: 'the new release comes up',
      make: (fault) => {
        const m: Machine = installed({
          ...(fault === undefined ? {} : { fault }),
          onStart: changingState(() => m),
        });
        return m;
      },
      baseline: deployed(true),
      steps: [6, 7, 8, 10],
      allowed: (step) => (step === 10 ? ['deployed'] : ['rolled_back']),
    },
    {
      name: 'the new release never comes up',
      make: (fault) => {
        const m: Machine = installed({
          ...(fault === undefined ? {} : { fault }),
          reports: onlyOldComesUp,
          onStart: changingState(() => m),
        });
        return m;
      },
      baseline: { outcome: 'rolled_back', sha: NEW, healthy: true },
      steps: [6, 7, 8, 9],
      allowed: () => ['rolled_back'],
    },
    {
      name: 'no release ran before and the new one never comes up',
      make: (fault) => {
        const m: Machine = machine({
          ...(fault === undefined ? {} : { fault }),
          reports: () => undefined,
          onStart: changingState(() => m),
        });
        m.writeState(STATE);
        m.serve();
        return m;
      },
      baseline: { outcome: 'failed', reason: 'unhealthy' },
      steps: [6, 7, 8, 9],
      allowed: () => ['failed'],
    },
    {
      name: 'a machine without a service',
      make: (fault) => {
        const m = machine({ ...(fault === undefined ? {} : { fault }), service: 'absent' });
        m.addRelease(OLD);
        m.pointAt(OLD);
        m.writeState(STATE);
        return m;
      },
      baseline: deployed(false),
      steps: [7, 10],
      allowed: (step) => (step === 10 ? ['deployed'] : ['rolled_back']),
    },
  ];

  const ASYNC: readonly Dependency[] = ['service.loaded', 'service.stop', 'service.start', 'sleep'];
  const ACTS: readonly Dependency[] = ['service.stop', 'service.start'];

  /** For every step and every dependency called in it: the first and the last call, in every way it can fail. */
  const faultsOf = (trace: Machine['trace']): { fault: Fault; step: number }[] => {
    const spots = new Map<string, { at: Dependency; step: number; calls: Set<number> }>();
    for (const call of trace) {
      const key = `${call.step} ${call.at}`;
      const spot = spots.get(key) ?? { at: call.at, step: call.step, calls: new Set<number>() };
      spot.calls.add(call.nth);
      spots.set(key, spot);
    }
    const faults: { fault: Fault; step: number }[] = [];
    for (const { at, step, calls } of spots.values()) {
      const all = [...calls];
      for (const nth of new Set([Math.min(...all), Math.max(...all)])) {
        for (const how of ASYNC.includes(at) ? (['throws', 'rejects'] as const) : (['throws'] as const)) {
          for (const lands of ACTS.includes(at) ? [false, true] : [false]) {
            faults.push({ fault: { at, nth, how, lands }, step });
          }
        }
      }
    }
    return faults;
  };

  for (const scenario of scenarios) {
    it(`${scenario.name}: deploy resolves and the machine is whole, whatever fails`, LIMIT, async (t) => {
      const clean = scenario.make();
      assert.deepEqual(await clean.deploy(), scenario.baseline);
      const faults = faultsOf(clean.trace);
      assert.deepEqual(
        [...new Set(faults.map(({ step }) => step))].sort((a, b) => a - b),
        scenario.steps,
        'the faults cover every step of the scenario',
      );

      for (const { fault, step } of faults) {
        const way = `${fault.how}${fault.lands === true ? ' after it took effect' : ''}`;
        await t.test(`step ${step}: ${fault.at} ${way} at its call ${fault.nth}`, async () => {
          const m = scenario.make(fault);
          const before = { link: linkOf(m), state: textOf(m.stateFile), loaded: m.isLoaded() };
          const result = await m.deploy();

          assert.ok(scenario.allowed(step).includes(result.outcome), `ended as ${JSON.stringify(result)}`);
          const link = linkOf(m);
          if (result.outcome === 'deployed') {
            assert.equal(link, `releases/${NEW}`);
          } else {
            assert.equal(link, before.link, 'the link is as it was');
            assert.equal(textOf(m.stateFile), before.state, 'the state is as it was');
          }
          assert.equal(existsSync(join(m.installDir, 'current.next')), false);
          assert.equal(isComplete(m, NEW), true);

          const runnable = link !== undefined && existsSync(m.current);
          if (before.loaded && runnable) assert.equal(m.isLoaded(), true, 'the service ends started');
          if (result.outcome === 'rolled_back' && result.healthy) {
            assert.equal(m.running(), versionOf(OLD), 'healthy means the old release runs');
          }
          if (result.outcome === 'failed')
            assert.deepEqual(result, { outcome: 'failed', reason: 'unhealthy' });

          // A hold that was got is let go of once, whatever threw, when all else is done.
          const asked = m.holds.map(({ what }) => what);
          const got = asked.length === 0 ? [] : fault.at === 'hold' ? ['hold'] : ['hold', 'let go'];
          assert.deepEqual(asked, got);
          if (m.serviceLog.includes('stop')) assert.deepEqual(asked, ['hold', 'let go']);
          if (asked.includes('let go')) {
            assert.deepEqual(m.holds.at(-1)?.service, m.serviceLog, 'the service is asked nothing after it');
            assert.equal(m.holds.at(-1)?.after, m.lines.at(-1), 'and nothing is said after it');
          }
          rmSync(m.root, { recursive: true, force: true });
        });
      }
    });
  }

  it(
    'resolves whichever line the terminal does not take, and touches nothing before step 6',
    LIMIT,
    async () => {
      const clean = installed();
      assert.deepEqual(await clean.deploy(), deployed(true));
      const firstLate = clean.lines.indexOf('서비스를 멈춥니다.') + 1;
      assert.ok(firstLate > 1);

      for (let nth = 1; nth <= clean.lines.length; nth += 1) {
        const m = installed({ fault: { at: 'say', nth, how: 'throws', fromStart: true } });
        const result = await m.deploy();

        if (nth < firstLate) {
          assert.notEqual(result.outcome, 'deployed', `line ${nth}`);
          assert.notEqual(result.outcome, 'rolled_back', `line ${nth}`);
          assert.deepEqual(m.serviceLog, [], `line ${nth}: the service is not touched`);
          assert.equal(readlinkSync(m.current), `releases/${OLD}`);
        }
        if (result.outcome !== 'deployed') {
          assert.equal(readlinkSync(m.current), `releases/${OLD}`, `line ${nth}`);
          assert.equal(readFileSync(m.stateFile, 'utf8'), STATE, `line ${nth}`);
          assert.equal(m.running(), versionOf(OLD), `line ${nth}: the old release runs`);
        }
        assert.equal(m.isLoaded(), true, `line ${nth}: the service is started`);
        rmSync(m.root, { recursive: true, force: true });
      }
    },
  );

  it(
    'ends each step before the stop as its own failure when the terminal refuses the line that begins it',
    LIMIT,
    async () => {
      const expected: readonly DeployResult[] = [
        refused('not_a_checkout'),
        refused('ci'),
        refused('state'),
        { outcome: 'failed', reason: 'release' },
        refused('doctor'),
      ];
      for (const [index, result] of expected.entries()) {
        const m = installed({ fault: { at: 'say', nth: index + 1, how: 'throws', fromStart: true } });
        assert.deepEqual(await m.deploy(), result);
        assert.equal(
          m.lines.at(-1),
          result.outcome === 'failed'
            ? '배포하지 못했습니다: 오류가 났습니다 (Error).'
            : '배포하지 않습니다: 확인하는 중에 오류가 났습니다 (Error).',
          'the line names the result: not done, or not attempted',
        );
      }
    },
  );

  it(
    'keeps the result of a refusal when the terminal does not take the line that says it',
    LIMIT,
    async () => {
      const m = installed({
        programs: { status: { stdout: ' M src/app.ts\n' } },
        fault: { at: 'say', nth: 2, how: 'throws', fromStart: true },
      });
      assert.deepEqual(await m.deploy(), refused('dirty'));
    },
  );

  it('ends whole when the terminal is gone for good, from whichever line on', LIMIT, async () => {
    const clean = installed();
    assert.deepEqual(await clean.deploy(), deployed(true));
    const stopLine = clean.lines.indexOf('서비스를 멈춥니다.') + 1;
    const tidyLine = clean.lines.indexOf('오래된 릴리스를 정리합니다.') + 1;

    for (let goneFrom = 1; goneFrom <= clean.lines.length; goneFrom += 1) {
      const m: Machine = installed({
        goneFrom,
        onStart: (version) => {
          if (version === versionOf(NEW)) m.writeState(CHANGED);
        },
      });
      const result = await m.deploy();

      assert.equal(m.lines.length, goneFrom - 1, 'the terminal took no later line');
      if (goneFrom < stopLine) {
        assert.deepEqual(m.serviceLog, [], `gone from line ${goneFrom}: the service is not touched`);
        assert.ok(result.outcome === 'refused' || result.outcome === 'failed', called(result));
      } else if (goneFrom < tidyLine) {
        // A step from 6 to 8 could not say its line: the deploy went back, without a word.
        assert.deepEqual(result, { outcome: 'rolled_back', sha: NEW, healthy: true }, `line ${goneFrom}`);
      } else {
        assert.deepEqual(result, deployed(true), `gone from line ${goneFrom}: the deploy was done`);
      }
      if (result.outcome !== 'deployed') {
        assert.equal(readlinkSync(m.current), `releases/${OLD}`);
        assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
        assert.equal(m.running(), versionOf(OLD));
      }
      assert.equal(m.isLoaded(), true);
      rmSync(m.root, { recursive: true, force: true });
    }
  });

  describe('what the service says about being loaded', () => {
    /** The answer of `service.loaded`, and what the deploy asks of the service after it. */
    const table: readonly (readonly [string, unknown, readonly string[], DeployResult])[] = [
      ['true', true, ['stop', 'start'], deployed(true)],
      ['false', false, [], deployed(false)],
      ['nothing', undefined, [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['null', null, [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['the text "yes"', 'yes', [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['the text "false"', 'false', [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['the number 1', 1, [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['the number 0', 0, [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
      ['an object', { loaded: true }, [], { outcome: 'rolled_back', sha: NEW, healthy: true }],
    ];
    for (const [name, answer, asked, result] of table) {
      it(
        `${name}: ${called(result)}${asked.length > 0 ? ', stopped and started' : ', the service untouched'}`,
        LIMIT,
        async () => {
          const m = installed();
          const service = m.deps.service;
          assert.ok(service !== undefined);
          m.deps.service = { ...service, loaded: async () => answer as boolean };
          const before = snapshot(m.root);

          assert.deepEqual(await m.deploy(), result);

          assert.deepEqual(m.serviceLog, asked);
          assert.equal(m.isLoaded(), true);
          if (result.outcome !== 'rolled_back') return;
          // No answer is no leave to switch: a daemon that runs would keep the old release for good.
          assert.equal(m.running(), versionOf(OLD));
          assert.deepEqual(
            withoutRelease(m, snapshot(m.root), NEW),
            before,
            'nothing but the release is new',
          );
          assert.deepEqual(m.lines.slice(-2), [
            '오류가 나서 되돌립니다 (TypeError).',
            '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
          ]);
        },
      );
    }
  });

  describe('what counts as a process that exists', () => {
    /** The answer of `isAlive` for the process the health file names, and whether the daemon counts as up. */
    const table: readonly (readonly [string, unknown, boolean])[] = [
      ['true', true, true],
      ['false', false, false],
      ['nothing', undefined, false],
      ['null', null, false],
      ['the number 1', 1, false],
      ['the text "yes"', 'yes', false],
      ['an object', {}, false],
      ['a promise of true', Promise.resolve(true), false],
    ];
    for (const [name, answer, up] of table) {
      it(`${name}: the daemon is ${up ? 'up' : 'not up'}`, LIMIT, async () => {
        const m = installed();
        m.deps.isAlive = () => answer as boolean;

        assert.deepEqual(
          await m.deploy(),
          up ? deployed(true) : { outcome: 'rolled_back', sha: NEW, healthy: false },
        );

        assert.equal(readlinkSync(m.current), `releases/${up ? NEW : OLD}`);
        assert.equal(m.isLoaded(), true);
      });
    }
  });
});

// ----------------------------------------------------------------------------- tidying

describe('deploy: tidying after a deploy', () => {
  const day = (n: number): string => `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  /** Older releases whose names do not sort the way their ages do. */
  const [R1, R2, R3, R4] = [commit('9'), commit('1'), commit('7'), commit('3')] as const;

  /** The releases on the machine by age, the first the oldest; the one `current` leads to; what is left. */
  const table: readonly {
    name: string;
    present: readonly string[];
    current: string;
    left: readonly string[];
  }[] = [
    { name: '2 releases: none is removed', present: [OLD], current: OLD, left: [OLD, NEW] },
    { name: '3 releases: none is removed', present: [R1, OLD], current: OLD, left: [R1, OLD, NEW] },
    { name: '4 releases: the oldest goes', present: [R1, R2, OLD], current: OLD, left: [R2, OLD, NEW] },
    {
      name: '6 releases: the three oldest go',
      present: [R1, R2, R3, R4, OLD],
      current: OLD,
      left: [R4, OLD, NEW],
    },
    {
      name: '6 releases of which the one before is the oldest: it stays, and the three oldest others go',
      present: [OLD, R1, R2, R3, R4],
      current: OLD,
      left: [OLD, R4, NEW],
    },
    {
      name: '5 releases of which the new one is the oldest and was built before: it stays',
      present: [NEW, R1, R2, R3, OLD],
      current: OLD,
      left: [NEW, R3, OLD],
    },
    {
      name: '4 releases and a deploy of the commit that already runs: the oldest other goes',
      present: [R1, R2, R3, NEW],
      current: NEW,
      left: [R2, R3, NEW],
    },
  ];

  for (const row of table) {
    it(row.name, LIMIT, async () => {
      assert.equal(RELEASES_KEPT, 3);
      const m = machine();
      for (const [index, sha] of row.present.entries()) m.addRelease(sha, day(index + 1));
      m.pointAt(row.current);
      m.writeState(STATE);
      m.serve();

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(readdirSync(m.releases).sort(), [...row.left].sort());
      for (const sha of row.left) assert.equal(isComplete(m, sha), true, 'what is left is whole');
      assert.equal(readlinkSync(m.current), `releases/${NEW}`);
      assert.equal(m.lines.at(-2), '오래된 릴리스를 정리합니다.');
    });
  }

  it('removes a release whose time cannot be read before any other', LIMIT, async () => {
    const m = machine();
    m.addRelease(R1, day(1));
    m.addRelease(R2, 'no time at all');
    m.addRelease(OLD, day(3));
    m.pointAt(OLD);
    m.serve();

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(readdirSync(m.releases).sort(), [R1, OLD, NEW].sort());
  });

  it(
    'takes the age of a release from its RELEASE file, not from its directory or its name',
    LIMIT,
    async () => {
      const m = machine();
      // The later a directory was made and changed, the earlier the day its RELEASE file names.
      const made: readonly (readonly [string, number])[] = [
        [R2, 3],
        [R1, 2],
        [R3, 1],
      ];
      for (const [index, [sha, madeOn]] of made.entries()) {
        const changed = new Date(Date.UTC(2020, 0, index + 1));
        utimesSync(m.addRelease(sha, day(madeOn)), changed, changed);
      }
      m.addRelease(OLD, day(9));
      m.pointAt(OLD);
      m.serve();

      assert.deepEqual(await m.deploy(), deployed(true));

      // By its directory R2 is the oldest, and by its name the first; its RELEASE file makes it the newest.
      assert.deepEqual(readdirSync(m.releases).sort(), [R2, OLD, NEW].sort());
    },
  );

  it(
    'removes what builds and removals that did not finish left, and nothing it does not know',
    LIMIT,
    async () => {
      const m = installed();
      const leftOvers = [`${commit('c')}.building`, `${commit('d')}.removing`, commit('e'), commit('f')];
      for (const name of leftOvers) {
        mkdirSync(join(m.releases, name, 'node_modules'), { recursive: true });
        writeFileSync(join(m.releases, name, 'package.json'), '{}');
      }
      writeFileSync(
        join(m.releases, commit('f'), RELEASE_FILE),
        JSON.stringify({ sha: OLD, createdAt: day(1) }),
      );
      writeFileSync(join(m.releases, `${commit('c')}.building.tar`), 'half an archive');
      mkdirSync(join(m.releases, 'kept by hand'));
      writeFileSync(join(m.releases, 'notes.txt'), 'not a release\n');
      writeFileSync(join(m.releases, `${commit('c')}.building.txt`), 'not a left-over either\n');

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(readdirSync(m.releases).sort(), [
        NEW,
        OLD,
        `${commit('c')}.building.txt`,
        'kept by hand',
        'notes.txt',
      ]);
    },
  );

  it('never removes the release before, even when it is no complete release', LIMIT, async () => {
    const m = machine();
    for (const [index, sha] of [R1, R2, R3].entries()) m.addRelease(sha, day(index + 1));
    const old = m.addRelease(OLD, day(4));
    rmSync(join(old, RELEASE_FILE));
    m.pointAt(OLD);
    m.serve();

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(readdirSync(m.releases).sort(), [R2, R3, OLD, NEW].sort());
    assert.equal(existsSync(join(old, 'src', 'cli.ts')), true);
  });

  it('never removes the release before, however the link to it was written', LIMIT, async () => {
    const m = machine();
    const old = m.addRelease(OLD, day(1));
    for (const [index, sha] of [R1, R2, R3].entries()) m.addRelease(sha, day(index + 2));
    // An absolute link, as a person might have made it by hand.
    symlinkSync(old, m.current);
    m.serve();

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(readdirSync(m.releases).sort(), [OLD, R3, NEW].sort());
    assert.equal(readlinkSync(m.current), `releases/${NEW}`);
  });

  it('removes nothing when the deploy went back', LIMIT, async () => {
    const m = machine({ reports: onlyOldComesUp });
    for (const [index, sha] of [R1, R2, R3, R4, OLD].entries()) m.addRelease(sha, day(index + 1));
    mkdirSync(join(m.releases, `${commit('c')}.building`));
    m.pointAt(OLD);
    m.serve();

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(
      readdirSync(m.releases).sort(),
      [R1, R2, R3, R4, OLD, NEW, `${commit('c')}.building`].sort(),
    );
  });

  it('says so when a release cannot be removed, removes the others and stays deployed', {
    ...LIMIT,
    skip: process.getuid?.() === 0 ? 'the owner of every file can remove it' : false,
  }, async () => {
    const m = machine();
    for (const [index, sha] of [R1, R2, R3, OLD].entries()) m.addRelease(sha, day(index + 1));
    m.pointAt(OLD);
    m.serve();
    const locked = join(m.releases, R1, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file.txt'), 'cannot be removed\n');
    chmodSync(locked, 0o500);

    try {
      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(m.lines.slice(-3), [
        '오래된 릴리스를 정리합니다.',
        '지우지 못한 릴리스 디렉터리가 1개 있습니다.',
        '배포했습니다: 1.2.3+aaaaaaa.',
      ]);
      assert.deepEqual(
        readdirSync(m.releases).sort(),
        [`${R1}.removing`, R3, OLD, NEW].sort(),
        'half a release is never left under the name of its commit',
      );
    } finally {
      for (const name of [R1, `${R1}.removing`]) {
        if (existsSync(join(m.releases, name, 'locked'))) chmodSync(join(m.releases, name, 'locked'), 0o700);
      }
    }
  });

  it('stays deployed when the releases cannot be listed', {
    ...LIMIT,
    skip: process.getuid?.() === 0 ? 'the owner of every file can list it' : false,
  }, async () => {
    const m: Machine = installed({
      // The new daemon is up; the releases turn unreadable before they are tidied.
      onStart: (version) => {
        if (version === versionOf(NEW)) chmodSync(m.releases, 0o300);
      },
    });

    try {
      assert.deepEqual(await m.deploy(), deployed(true));
      assert.deepEqual(m.lines.slice(-2), [
        '오래된 릴리스를 정리하지 못했습니다 (EACCES).',
        '배포했습니다: 1.2.3+aaaaaaa.',
      ]);
    } finally {
      chmodSync(m.releases, 0o700);
    }
    assert.deepEqual(readdirSync(m.releases).sort(), [NEW, OLD]);
  });
});

// ----------------------------------------------------------------------------- the launchd service

describe('deploy: with the launchd service of the bridge', () => {
  /**
   * Puts the launchd adapter between the deploy and the scripted service, as the command line
   * does: `launchctl` is scripted, and loads and unloads the scripted service. The property
   * list is the temporary home's own.
   * @param defined Whether an earlier `service install` left the definition of the service.
   * @returns What was asked of `launchctl`, apart from its status.
   */
  const throughLaunchd = (m: Machine, defined: boolean): string[] => {
    const scripted = m.deps.service;
    assert.ok(scripted !== undefined);
    const asked: string[] = [];
    const launchd = createLaunchdService({
      uid: 501,
      home: m.home,
      sleep: async () => {},
      run: async (_command, args) => {
        if (args[0] === 'print') {
          const loaded = await scripted.loaded();
          return { code: loaded ? 0 : 113, stdout: loaded ? '\tstate = running\n' : '', stderr: '' };
        }
        asked.push(args[0] ?? '');
        if (args[0] === 'bootout') await scripted.stop();
        if (args[0] === 'bootstrap') await scripted.start();
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    if (defined) {
      const plist = plistPath(m.home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(plist), { recursive: true });
      writeFileSync(plist, '<plist version="1.0"><dict/></plist>\n');
    }
    m.deps.service = {
      loaded: async () => (await launchd.status(DEFAULT_SERVICE_LABEL)).loaded,
      stop: () => launchd.stop(DEFAULT_SERVICE_LABEL),
      start: () => launchd.start(DEFAULT_SERVICE_LABEL),
    };
    return asked;
  };

  it('unloads the service, switches, and loads it again from its definition', LIMIT, async () => {
    const m = installed();
    const asked = throughLaunchd(m, true);

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(asked, ['bootout', 'bootstrap']);
    assert.equal(m.running(), versionOf(NEW));
  });

  it('goes back through the same service when the new release does not come up', LIMIT, async () => {
    const m = installed({ reports: onlyOldComesUp });
    const asked = throughLaunchd(m, true);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(asked, ['bootout', 'bootstrap', 'bootout', 'bootstrap']);
    assert.equal(m.running(), versionOf(OLD));
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
  });

  it(
    'asks nothing of a service that is not loaded, and names service start: a service it is handed is an installed one',
    LIMIT,
    async () => {
      // The deploy reads no definition itself. The command line hands it a service only where one
      // is installed, so the two homes here are the same machine to it.
      for (const defined of [false, true]) {
        const m = machine();
        const asked = throughLaunchd(m, defined);

        assert.deepEqual(await m.deploy(), deployed(false));

        assert.deepEqual(asked, []);
        assert.equal(m.isLoaded(), false);
        assert.deepEqual(m.lines.slice(-2), [
          '서비스가 멈춰 있어 데몬은 시작하지 않았습니다.',
          'service start 명령으로 서비스를 시작해 주세요.',
        ]);
      }
    },
  );

  it('goes back when the service that was stopped has lost its definition', LIMIT, async () => {
    const m = installed();
    const asked = throughLaunchd(m, false);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.deepEqual(asked, ['bootout'], 'there is nothing to load the service from');
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.deepEqual(m.lines.slice(-4), [
      '서비스가 시작되지 않아 되돌립니다 (LaunchdError).',
      '서비스를 시작하지 못했습니다 (LaunchdError).',
      '서비스를 시작하지 못했습니다 (LaunchdError).',
      '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
    ]);
  });

  it(
    'says what service start says when launchd keeps the service loaded without running it: nothing was started on the way back',
    LIMIT,
    async () => {
      const m = installed({ reports: onlyOldComesUp });
      const scripted = m.deps.service;
      assert.ok(scripted !== undefined);
      const asked: string[] = [];
      /** From the moment the new release is loaded, launchd keeps the service and runs nothing. */
      let stuck = false;
      const launchd = createLaunchdService({
        uid: 501,
        home: m.home,
        sleep: async () => {},
        run: async (_command, args) => {
          if (args[0] === 'print') {
            if (stuck) {
              return { code: 0, stdout: '\tstate = spawn scheduled\n\tlast exit code = 78\n', stderr: '' };
            }
            const loaded = await scripted.loaded();
            return { code: loaded ? 0 : 113, stdout: loaded ? '\tstate = running\n' : '', stderr: '' };
          }
          asked.push(args[0] ?? '');
          if (args[0] === 'bootout' && !stuck) await scripted.stop();
          if (args[0] === 'bootstrap') stuck = true;
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      const plist = plistPath(m.home, DEFAULT_SERVICE_LABEL);
      mkdirSync(dirname(plist), { recursive: true });
      writeFileSync(plist, '<plist version="1.0"><dict/></plist>\n');
      /** The words of the command line for the one failure only a start reports. */
      const ownWords = [
        '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
        'doctor로 원인을 확인해 주세요.',
      ];
      m.deps.service = {
        loaded: async () => (await launchd.status(DEFAULT_SERVICE_LABEL)).loaded,
        stop: () => launchd.stop(DEFAULT_SERVICE_LABEL),
        start: () => launchd.start(DEFAULT_SERVICE_LABEL),
        startFailure: (error) =>
          error instanceof LaunchdError && error.verb === 'print' && error.code === 0 ? ownWords : undefined,
      };

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.deepEqual(
        asked,
        ['bootout', 'bootstrap', 'bootout', 'bootout'],
        'launchd is asked to load nothing while it keeps the service',
      );
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.lines.slice(-8), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '서비스를 멈추지 못했습니다 (LaunchdError).',
        '서비스를 멈추지 못했습니다 (LaunchdError).',
        ...ownWords,
        ...ownWords,
        '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ]);
    },
  );

  /** How many more looks a daemon that was asked to stop is still there for. */
  const LOOKS = 3;

  /**
   * The launchd adapter over a launchd that lets go of a service as the real one does (measured,
   * docs/probes.md): `bootout` answers at once while the daemon is still stopping, the service
   * stays loaded until the daemon is gone, and loading it meanwhile is refused. The daemon says
   * at once that it is stopping. It is gone after `LOOKS` more looks, or as soon as time passes.
   * The definition of the service is in its place.
   * @param failing The `bootout`s, counted from 1, after which the next `print` fails by itself.
   * @returns What was asked of `launchctl`, apart from its status.
   */
  const throughSlowLaunchd = (m: Machine, failing: readonly number[]): string[] => {
    const scripted = m.deps.service;
    assert.ok(scripted !== undefined);
    const asked: string[] = [];
    const answer = (code: number, stdout = ''): CommandResult => ({ code, stdout, stderr: '' });
    /** The looks the daemon is still there for; 0 when no stop is under way. */
    let going = 0;
    let bootouts = 0;
    let failNext = false;
    const gone = async (): Promise<void> => {
      going = 0;
      await scripted.stop();
    };
    const launchd = createLaunchdService({
      uid: 501,
      home: m.home,
      sleep: async () => {},
      run: async (_command, args) => {
        if (args[0] === 'print') {
          if (failNext) {
            failNext = false;
            return answer(1);
          }
          if (going > 0) {
            going -= 1;
            if (going > 0) return answer(0, '\tstate = SIGTERMed\n');
            await gone();
          }
          return m.isLoaded() ? answer(0, '\tstate = running\n') : answer(113);
        }
        asked.push(args[0] ?? '');
        if (args[0] === 'bootout') {
          if (!m.isLoaded()) return answer(3);
          bootouts += 1;
          failNext = failing.includes(bootouts);
          if (going === 0) {
            going = LOOKS;
            try {
              const said = JSON.parse(readFileSync(m.health, 'utf8')) as Health;
              writeHealth(m.health, { ...said, state: 'stopping' });
            } catch {
              // A daemon that wrote no health file has nothing to say.
            }
          }
          return answer(0);
        }
        if (args[0] === 'bootstrap') {
          if (m.isLoaded()) return answer(5);
          await scripted.start();
        }
        return answer(0);
      },
    });
    const sleep = m.deps.sleep;
    m.deps.sleep = async (ms) => {
      // Time passes, and a daemon that was asked to stop is gone by then.
      if (going > 0) await gone();
      await sleep(ms);
    };
    const plist = plistPath(m.home, DEFAULT_SERVICE_LABEL);
    mkdirSync(dirname(plist), { recursive: true });
    writeFileSync(plist, '<plist version="1.0"><dict/></plist>\n');
    m.deps.service = {
      loaded: async () => (await launchd.status(DEFAULT_SERVICE_LABEL)).loaded,
      stop: () => launchd.stop(DEFAULT_SERVICE_LABEL),
      start: () => launchd.start(DEFAULT_SERVICE_LABEL),
    };
    return asked;
  };

  it('deploys through a launchd that takes its time to let go of the service', LIMIT, async () => {
    const m = installed();
    const asked = throughSlowLaunchd(m, []);

    assert.deepEqual(await m.deploy(), deployed(true));

    assert.deepEqual(asked, ['bootout', 'bootstrap']);
    assert.equal(m.running(), versionOf(NEW));
  });

  it(
    'starts the old release again when the stop failed while launchd was still letting go of the service',
    LIMIT,
    async () => {
      const m = installed();
      // The look that fails comes right after launchd was asked to unload the service.
      const asked = throughSlowLaunchd(m, [1]);

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.deepEqual(
        asked,
        ['bootout', 'bootout', 'bootstrap'],
        'the stop is waited out before the service is loaded again',
      );
      assert.equal(m.isLoaded(), true);
      assert.equal(m.running(), versionOf(OLD));
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.lines.slice(-2), [
        '오류가 나서 되돌립니다 (LaunchdError).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
    },
  );

  it(
    'starts the old release again when the stop of the new one failed while launchd was still letting go of it',
    LIMIT,
    async () => {
      const m: Machine = installed({
        reports: onlyOldComesUp,
        onStart: (version) => {
          if (version === versionOf(NEW)) m.writeState(CHANGED);
        },
      });
      // The second time launchd is asked to unload the service is the first stop of the way back.
      const asked = throughSlowLaunchd(m, [2]);

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

      assert.deepEqual(asked, ['bootout', 'bootstrap', 'bootout', 'bootout', 'bootstrap']);
      assert.equal(m.isLoaded(), true);
      assert.equal(m.running(), versionOf(OLD));
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.lines.slice(-3), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '서비스를 멈추지 못했습니다 (LaunchdError).',
        '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
      ]);
    },
  );
});

// ----------------------------------------------------------------------------- the systemd service

describe('deploy: with the systemd service of the bridge', () => {
  /** What `systemctl show` prints for a service that runs, one that is gone, and one between two starts. */
  const SHOWS = {
    running: 'ActiveState=active\nSubState=running\nMainPID=4242\n',
    gone: 'ActiveState=inactive\nSubState=dead\nMainPID=0\n',
    stopping: 'ActiveState=deactivating\nSubState=stop-sigterm\nMainPID=4242\n',
    waiting: 'ActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainCode=1\nExecMainStatus=78\n',
  } as const;
  const answer = (stdout = '', code = 0): CommandResult => ({ code, stdout, stderr: '' });

  /** Puts the unit of the service where an earlier `service install` left it. */
  const define = (m: Machine): void => {
    const unit = unitPath(m.home, DEFAULT_SERVICE_LABEL);
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, '[Service]\n');
  };

  /** Hands the deploy the service through the adapter, as the command line does on Linux. */
  const handOver = (m: Machine, systemd: ReturnType<typeof createSystemdService>): void => {
    m.deps.service = {
      loaded: async () => (await systemd.status(DEFAULT_SERVICE_LABEL)).loaded,
      stop: () => systemd.stop(DEFAULT_SERVICE_LABEL),
      start: () => systemd.start(DEFAULT_SERVICE_LABEL),
    };
  };

  /**
   * Puts the systemd adapter between the deploy and the scripted service: `systemctl` is
   * scripted, and starts and stops the scripted service. The unit is the temporary home's own.
   * @param defined Whether an earlier `service install` left the unit of the service.
   * @returns What was asked of `systemctl`, apart from how the service stands.
   */
  const throughSystemd = (m: Machine, defined: boolean): string[] => {
    const scripted = m.deps.service;
    assert.ok(scripted !== undefined);
    const asked: string[] = [];
    const systemd = createSystemdService({
      uid: 1000,
      home: m.home,
      sleep: async () => {},
      run: async (_command, args) => {
        const verb = args[1] ?? '';
        if (verb === 'show') return answer((await scripted.loaded()) ? SHOWS.running : SHOWS.gone);
        asked.push(verb);
        if (verb === 'stop') await scripted.stop();
        if (verb === 'start') await scripted.start();
        return answer();
      },
    });
    if (defined) define(m);
    handOver(m, systemd);
    return asked;
  };

  it(
    'stops the service, switches, and starts it again from its unit, which systemd reads again first',
    LIMIT,
    async () => {
      const m = installed();
      const asked = throughSystemd(m, true);

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(asked, ['stop', 'daemon-reload', 'start']);
      assert.equal(m.running(), versionOf(NEW));
    },
  );

  it('goes back through the same service when the new release does not come up', LIMIT, async () => {
    const m = installed({ reports: onlyOldComesUp });
    const asked = throughSystemd(m, true);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(asked, ['stop', 'daemon-reload', 'start', 'stop', 'daemon-reload', 'start']);
    assert.equal(m.running(), versionOf(OLD));
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
  });

  it('asks nothing of a service that was stopped by hand, and names service start', LIMIT, async () => {
    for (const defined of [false, true]) {
      const m = machine();
      const asked = throughSystemd(m, defined);

      assert.deepEqual(await m.deploy(), deployed(false));

      assert.deepEqual(asked, []);
      assert.equal(m.isLoaded(), false);
      assert.deepEqual(m.lines.slice(-2), [
        '서비스가 멈춰 있어 데몬은 시작하지 않았습니다.',
        'service start 명령으로 서비스를 시작해 주세요.',
      ]);
    }
  });

  it('goes back when the service that was stopped has lost its unit', LIMIT, async () => {
    const m = installed();
    const asked = throughSystemd(m, false);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

    assert.deepEqual(asked, ['stop'], 'there is nothing to start the service from');
    assert.equal(readlinkSync(m.current), `releases/${OLD}`);
    assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
    assert.deepEqual(m.lines.slice(-4), [
      '서비스가 시작되지 않아 되돌립니다 (SystemdError).',
      '서비스를 시작하지 못했습니다 (SystemdError).',
      '서비스를 시작하지 못했습니다 (SystemdError).',
      '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
    ]);
  });

  it(
    'waits for a daemon that is still stopping when systemctl was cut off, and switches only once it is gone',
    LIMIT,
    async () => {
      const m: Machine = installed({
        onStop: () => {
          // The release is switched only after the daemon is gone.
          assert.equal(readlinkSync(m.current), `releases/${OLD}`);
        },
      });
      const scripted = m.deps.service;
      assert.ok(scripted !== undefined);
      const asked: string[] = [];
      /** The looks the daemon is still there for; 0 when no stop is under way. */
      let going = 0;
      const systemd = createSystemdService({
        uid: 1000,
        home: m.home,
        sleep: async () => {},
        run: async (_command, args) => {
          const verb = args[1] ?? '';
          if (verb === 'show') {
            if (going > 0) {
              going -= 1;
              if (going > 0) return answer(SHOWS.stopping);
              await scripted.stop();
            }
            return answer(m.isLoaded() ? SHOWS.running : SHOWS.gone);
          }
          asked.push(verb);
          if (verb === 'stop') {
            // The program was ended before systemd had stopped the daemon.
            going = 3;
            return answer('', 1);
          }
          if (verb === 'start') await scripted.start();
          return answer();
        },
      });
      define(m);
      handOver(m, systemd);

      assert.deepEqual(await m.deploy(), deployed(true));

      assert.deepEqual(asked, ['stop', 'daemon-reload', 'start']);
      assert.equal(m.running(), versionOf(NEW));
    },
  );

  it(
    'says what service start says when systemd keeps the service loaded without running it: nothing was started on the way back',
    LIMIT,
    async () => {
      const m = installed({ reports: onlyOldComesUp });
      const scripted = m.deps.service;
      assert.ok(scripted !== undefined);
      const asked: string[] = [];
      /** From the moment the new release is started, systemd keeps starting a daemon that exits. */
      let stuck = false;
      const systemd = createSystemdService({
        uid: 1000,
        home: m.home,
        sleep: async () => {},
        run: async (_command, args) => {
          const verb = args[1] ?? '';
          if (verb === 'show') {
            if (stuck) return answer(SHOWS.waiting);
            return answer((await scripted.loaded()) ? SHOWS.running : SHOWS.gone);
          }
          asked.push(verb);
          if (verb === 'stop' && !stuck) await scripted.stop();
          if (verb === 'start') stuck = true;
          return answer();
        },
      });
      define(m);
      /** The words of the command line for the one failure only a start reports. */
      const ownWords = [
        '서비스가 올라와 있지만 데몬이 실행되지 않아 시작하지 못했습니다.',
        'doctor로 원인을 확인해 주세요.',
      ];
      handOver(m, systemd);
      assert.ok(m.deps.service !== undefined);
      m.deps.service.startFailure = (error) =>
        error instanceof SystemdError && error.verb === 'show' && error.code === 0 ? ownWords : undefined;

      assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: false });

      assert.deepEqual(
        asked,
        ['stop', 'daemon-reload', 'start', 'stop', 'stop'],
        'systemd is asked to start nothing while it keeps the service',
      );
      assert.equal(readlinkSync(m.current), `releases/${OLD}`);
      assert.equal(readFileSync(m.stateFile, 'utf8'), STATE);
      assert.deepEqual(m.lines.slice(-8), [
        `새 버전이 ${HEALTH_TIMEOUT_MS / 1000}초 안에 연결되지 않아 되돌립니다.`,
        '서비스를 멈추지 못했습니다 (SystemdError).',
        '서비스를 멈추지 못했습니다 (SystemdError).',
        ...ownWords,
        ...ownWords,
        '되돌렸지만 이전 버전(1.2.3+bbbbbbb)이 연결되지 않았습니다.',
      ]);
    },
  );

  it('goes back with nothing changed when the user manager cannot be reached', LIMIT, async () => {
    const m = installed();
    const asked: string[] = [];
    const systemd = createSystemdService({
      uid: 1000,
      home: m.home,
      sleep: async () => {},
      run: async (_command, args) => {
        asked.push(args[1] ?? '');
        return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found\n' };
      },
    });
    define(m);
    handOver(m, systemd);
    const before = snapshot(m.root);

    assert.deepEqual(await m.deploy(), { outcome: 'rolled_back', sha: NEW, healthy: true });

    assert.deepEqual(asked, ['show'], 'the user manager is asked once, how the service stands');
    assert.deepEqual(m.holds, [], 'nothing is held for a deploy that stops nothing');
    assert.equal(m.running(), versionOf(OLD));
    assert.deepEqual(withoutRelease(m, snapshot(m.root), NEW), before);
    assert.deepEqual(m.lines.slice(-2), [
      '오류가 나서 되돌립니다 (SystemdError).',
      '되돌렸습니다: 이전 버전(1.2.3+bbbbbbb)이 연결되어 있습니다.',
    ]);
  });
});

// ----------------------------------------------------------------------------- the real git and tar

describe('deploy: with the real git and tar', () => {
  const DEEP = `${'d'.repeat(60)}/${'e'.repeat(60)}/${'f'.repeat(60)}/deep.txt`;
  /** The files of the commit: an executable, a path longer than a tar header holds, an ignore rule. */
  const COMMITTED: Readonly<Record<string, string>> = {
    '.gitignore': 'local.txt\n',
    'package.json': `${JSON.stringify({ name: 'slack-agent-bridge', version: '0.9.0' })}\n`,
    'src/cli.ts': '// the command line\n',
    'docs/guide with spaces.md': '# Guide\n',
    'bin/tool.sh': '#!/bin/sh\nexit 0\n',
    [DEEP]: 'deep\n',
  };

  /** Runs the real git in the working copy and gives what it printed; it must succeed. */
  type Git = (...args: string[]) => Promise<string>;

  /** A machine without a service whose working copy is a real repository with one commit. */
  const repository = async (): Promise<{ m: Machine; sha: string; git: Git }> => {
    const m = machine({ service: 'absent', real: true });
    const git: Git = async (...args) => {
      const result = await execute('git', args, m.checkout, m.environment);
      assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout;
    };
    for (const [name, text] of Object.entries(COMMITTED)) {
      mkdirSync(dirname(join(m.checkout, name)), { recursive: true });
      writeFileSync(join(m.checkout, name), text);
    }
    chmodSync(join(m.checkout, 'bin', 'tool.sh'), 0o755);
    symlinkSync('docs/guide with spaces.md', join(m.checkout, 'guide'));
    await git('-c', 'init.defaultBranch=main', 'init', '-q', '.');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'first');
    return { m, sha: (await git('rev-parse', 'HEAD')).trim(), git };
  };

  /** Every file and link below a directory, by its path from there. */
  const filesBelow = (root: string, skip: readonly string[] = []): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (dir === root && skip.includes(name)) continue;
        if (lstatSync(path).isDirectory()) walk(path);
        else found.push(relative(root, path));
      }
    };
    walk(root);
    return found.sort();
  };

  it('puts exactly the files of the commit into the release', LIMIT, async () => {
    const { m, sha, git } = await repository();
    // Ignored, so the working copy is clean; and no part of the commit.
    writeFileSync(join(m.checkout, 'local.txt'), 'only in the working copy\n');

    assert.deepEqual(await m.deploy(), {
      outcome: 'deployed',
      sha,
      version: `0.9.0+${sha.slice(0, 7)}`,
      started: false,
    });

    const release = join(m.releases, sha);
    const committed = [...Object.keys(COMMITTED), 'guide'].sort();
    assert.deepEqual((await git('ls-tree', '-r', '--name-only', sha)).trim().split('\n').sort(), committed);
    assert.deepEqual(filesBelow(release, ['node_modules', RELEASE_FILE]), committed);
    for (const [name, text] of Object.entries(COMMITTED)) {
      assert.equal(readFileSync(join(release, name), 'utf8'), text, name);
    }
    assert.equal(readlinkSync(join(release, 'guide')), 'docs/guide with spaces.md');
    // Only the owner's bits are looked at: what tar gives the others depends on the umask of this process.
    assert.equal(statSync(join(release, 'bin', 'tool.sh')).mode & 0o100, 0o100, 'an executable stays one');
    assert.equal(statSync(join(release, 'src', 'cli.ts')).mode & 0o100, 0);
    assert.deepEqual(readRelease(release)?.sha, sha);
    assert.deepEqual(readdirSync(m.releases), [sha], 'the archive and the build directory are gone');
    assert.equal(readlinkSync(m.current), `releases/${sha}`);
    assert.deepEqual(
      filesBelow(m.checkout, ['.git']),
      [...committed, 'local.txt'].sort(),
      'the working copy is as it was',
    );
  });

  it('takes the commit the real git names as HEAD', LIMIT, async () => {
    const { m, sha, git } = await repository();
    await git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'second',
    );
    const head = (await git('rev-parse', 'HEAD')).trim();
    assert.notEqual(head, sha);

    assert.deepEqual(await m.deploy(), {
      outcome: 'deployed',
      sha: head,
      version: `0.9.0+${head.slice(0, 7)}`,
      started: false,
    });
    assert.deepEqual(readdirSync(m.releases), [head]);
  });

  it('refuses what the real git says is no clean working copy', LIMIT, async () => {
    const plain = machine({ service: 'absent', real: true });
    assert.deepEqual(await plain.deploy(), refused('not_a_checkout'), 'a directory that is no repository');
    assert.equal(existsSync(plain.installDir), false);

    const empty = machine({ service: 'absent', real: true });
    await execute(
      'git',
      ['-c', 'init.defaultBranch=main', 'init', '-q', '.'],
      empty.checkout,
      empty.environment,
    );
    assert.deepEqual(await empty.deploy(), refused('not_a_checkout'), 'a repository without a commit');

    const untracked = await repository();
    writeFileSync(join(untracked.m.checkout, 'notes.txt'), 'not tracked\n');
    assert.deepEqual(await untracked.m.deploy(), refused('dirty'), 'a file that is not tracked');
    assert.equal(existsSync(untracked.m.installDir), false);

    const changed = await repository();
    writeFileSync(join(changed.m.checkout, 'src', 'cli.ts'), '// changed\n');
    assert.deepEqual(await changed.m.deploy(), refused('dirty'), 'a change that is not committed');

    const staged = await repository();
    writeFileSync(join(staged.m.checkout, 'src', 'cli.ts'), '// changed\n');
    await staged.git('add', '-A');
    assert.deepEqual(await staged.m.deploy(), refused('dirty'), 'a change that is staged');
  });

  it('fails as a release that cannot be built when the real tar is given no archive', LIMIT, async () => {
    const { m } = await repository();
    const real = m.deps.run;
    m.deps.run = async (command, args, options) => {
      const result = await real(command, args, options);
      // The archive is damaged between the two programs.
      const output = args.find((arg) => arg.startsWith('--output='))?.slice('--output='.length);
      if (output !== undefined) writeFileSync(output, 'no archive');
      return result;
    };
    const before = snapshot(m.home);

    assert.deepEqual(await m.deploy(), { outcome: 'failed', reason: 'release' });

    assert.deepEqual(snapshot(m.home), before);
    assert.match(m.lines.at(-1) ?? '', /\(tar 종료 코드 \d+\)\.$/);
  });
});
