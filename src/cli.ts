/**
 * The command line of the bridge: `node src/cli.ts <command>`.
 *
 * | command                                        | does                                                             |
 * | ---------------------------------------------- | ---------------------------------------------------------------- |
 * | `run`                                          | runs the daemon until it is told to stop (`runDaemon`)           |
 * | `doctor [--offline] [--live]`                  | checks this machine (`runDoctor`) and prints the report          |
 * | `init [--force]`                               | sets this machine up: tokens, owner, configuration (`runInit`)   |
 * | `service install [--dev] | uninstall | restart | status` | manages the service of the bridge on this machine      |
 * | `deploy [--force] [--no-ci-check]`             | makes the commit of this working copy the running release (`deploy`) |
 * | `version`                                      | prints the version (`bridgeVersion`)                             |
 * | `help`, `--help`, `-h`                         | prints the usage                                                 |
 *
 * `main` reads the command line, calls the command and resolves with the exit code; it never
 * ends the process. The file ends the process with that code only when it is run as a program.
 *
 * # Rules for every command
 *
 * - Exit codes are those of `EXIT` in `daemon.ts`: 0 when the command did what it was asked, 1
 *   when it could not, 2 when the command line was not understood (no command, an unknown
 *   command or option, a missing or surplus argument). For 2 the usage is printed to the error
 *   output and nothing else happens.
 * - `doctor` exits with 0 only when no check failed. `service status` exits with 0 when the
 *   service is loaded and running and with 1 otherwise.
 * - Of the environment of the process only `PATH`, `HOME`, `LANG`, `TMPDIR` and `USER` are ever
 *   read (`baseEnvOf`). Nothing else of it reaches the bridge, an agent or a command: the shell
 *   a person types in can hold credentials. A command that needs `HOME` or `PATH` and finds it
 *   missing, empty or not absolute says so and exits with 1.
 * - What is printed is for the person at the terminal, in Korean, one fact per line. It never
 *   holds a token, a key or a value of a secrets file. An error that is not one of the bridge's
 *   own is printed by its name, not by its message.
 * - A command never throws and `main` never rejects.
 *
 * # The commands
 *
 * `run`: `runDaemon` with the home directory, the base environment, the version of the directory
 * the program lives in, the machine's total memory, and a mirror of the log to the terminal when
 * the output is one. The result is the daemon's exit code.
 *
 * `doctor`: `runDoctor` with the real probes; `--offline` leaves Slack out, `--live` adds the
 * real turn. The report is printed with `formatReport`.
 *
 * `service`: on macOS the launchd agent of `service-launchd.ts`, under `DEFAULT_SERVICE_LABEL`.
 * `install` writes a definition that runs `run` with this Node binary from the current release
 * (`<installDir>/current`), and refuses when there is none: a service must not run from a
 * working copy that changes under it. `--dev` installs from the directory the program lives in
 * instead, for trying things out. The PATH written into the definition is the PATH of the
 * process without entries that are not absolute, each entry once. On another platform the
 * command says that the service is not supported there yet and exits with 1.
 *
 * `version`: one line, `slack-agent-bridge <version>`.
 */

import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, totalmem, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import { claudeBinaryPath, codexBinaryPath, installedVersion } from './adapters/binaries.ts';
import { type BaseEnv, buildChildEnv } from './adapters/env.ts';
import { createProcessPort } from './adapters/processes.ts';
import { probeSandbox } from './adapters/sandbox-probe.ts';
import {
  type CommandResult,
  createLaunchdService,
  DEFAULT_SERVICE_LABEL,
  type LaunchdService,
  STOP_WAIT_MS,
} from './adapters/service-launchd.ts';
import type { TerminalInput } from './adapters/terminal.ts';
import type { AppOptions } from './app.ts';
import { bridgePaths, type Config, loadSecrets } from './config.ts';
import type { AgentKind } from './core/types.ts';
import { type DaemonHost, EXIT, errorName, runDaemon } from './daemon.ts';
import type { DeployDeps } from './deploy.ts';
import type { DoctorDeps } from './doctor.ts';
import type { Logger } from './ports.ts';
import { bridgeVersion, readRelease } from './release.ts';

/** What `main` needs from the process. Tests replace all of it. */
export type CliIo = {
  /** The arguments after the program's own name. */
  argv: readonly string[];
  /** The environment of the process. Only the five variables named in the header are read. */
  env: Readonly<Record<string, string | undefined>>;
  /** Writes one line to the standard output. */
  print(line: string): void;
  /** Writes one line to the error output. */
  printError(line: string): void;
  /** Whether the standard output is a terminal. */
  isTerminal: boolean;
  /** The directory the program lives in: the root of the release or working copy. */
  root: string;
  platform: NodeJS.Platform;
};

/** What a command gets: the process, and its own arguments after the command word. */
export type CommandContext = { io: CliIo; args: readonly string[] };

/** A command: resolves with the exit code. */
export type Command = (context: CommandContext) => Promise<number>;

/** The commands by name. `main` uses the real ones unless a test hands in others. */
export type Commands = {
  run: Command;
  doctor: Command;
  init: Command;
  service: Command;
  deploy: Command;
  version: Command;
};

/**
 * An error of the command line itself. Its message is a Korean sentence for the person at the
 * terminal and holds nothing secret, so it is printed as it is; every other error is printed by
 * its name.
 */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

// ----------------------------------------------------------------------------- command line

const USAGE = [
  '사용법: node src/cli.ts <명령> [옵션]',
  '',
  '명령:',
  '  run                               데몬을 실행합니다. 중지 신호를 받을 때까지 돕니다.',
  '  doctor [--offline] [--live]       이 머신을 점검하고 결과를 출력합니다.',
  '  init [--force]                    이 머신을 설정합니다: 토큰, 소유자, 설정 파일.',
  '  service install [--dev]           브리지를 서비스로 설치합니다.',
  '  service uninstall                 서비스를 제거합니다.',
  '  service restart                   서비스를 다시 시작합니다.',
  '  service status                    서비스가 실행 중인지 알려 줍니다.',
  '  deploy [--force] [--no-ci-check]  이 작업 사본의 커밋을 실행 릴리스로 만듭니다.',
  '  version                           버전을 출력합니다.',
  '  help, --help, -h                  이 사용법을 출력합니다.',
  '',
  '옵션:',
  '  doctor --offline       Slack에 묻지 않습니다.',
  '  doctor --live          에이전트로 실제 턴을 한 번 실행합니다. 비용이 듭니다.',
  '  init --force           이미 있는 설정을 새로 만듭니다.',
  '  service install --dev  현재 릴리스 대신 이 디렉터리의 코드로 실행하게 설치합니다.',
  '  deploy --force         작업 중인 세션이 있어도 배포합니다.',
  '  deploy --no-ci-check   GitHub의 검사 결과를 확인하지 않습니다.',
  '',
  '종료 코드: 0 성공, 1 실패, 2 명령줄을 이해하지 못함.',
];

/** The usage text, in Korean, ending with a line break. It names every command of the table. */
export function usage(): string {
  return `${USAGE.join('\n')}\n`;
}

/** The three spellings of the request for the usage. */
const HELP: readonly string[] = ['help', '--help', '-h'];

/**
 * What may follow each command word: its options, or for a command with subcommands the
 * options of each. Everything else is a command line that was not understood.
 */
const ACCEPTS: {
  readonly [Name in keyof Commands]: readonly string[] | Readonly<Record<string, readonly string[]>>;
} = {
  run: [],
  doctor: ['--offline', '--live'],
  init: ['--force'],
  service: { install: ['--dev'], uninstall: [], restart: [], status: [] },
  deploy: ['--force', '--no-ci-check'],
  version: [],
};

function isCommand(word: string): word is keyof Commands {
  return Object.hasOwn(ACCEPTS, word);
}

/** Whether the arguments of a command are the ones it takes: known options, each at most once. */
function understood(name: keyof Commands, args: readonly string[]): boolean {
  const accepted = ACCEPTS[name];
  let options: readonly string[];
  let rest = args;
  if (Array.isArray(accepted)) {
    options = accepted;
  } else {
    const [sub, ...after] = args;
    const bySub = accepted as Readonly<Record<string, readonly string[]>>;
    if (sub === undefined || !Object.hasOwn(bySub, sub)) return false;
    options = bySub[sub] ?? [];
    rest = after;
  }
  return rest.every((arg, index) => options.includes(arg) && rest.indexOf(arg) === index);
}

/** Print a text that ends with a line break, line by line. */
function printText(print: (line: string) => void, text: string): void {
  for (const line of text.replace(/\n$/, '').split('\n')) print(line);
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

/** An error as it may be shown: its name, and the error code of the system when it has one. */
function nameAndCode(error: unknown): string {
  const name = errorName(error);
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null | undefined)?.code;
  } catch {
    code = undefined;
  }
  return typeof code === 'string' && ERROR_CODE.test(code) ? `${name}, ${code}` : name;
}

/** The line that says why a command ended early. */
function failureLine(error: unknown): string {
  return error instanceof CliError ? error.message : `명령을 끝내지 못했습니다 (${nameAndCode(error)}).`;
}

/**
 * A command that never throws: what it throws or rejects with is said in one line and becomes
 * exit code 1, and a result that is no exit code becomes 1 as well.
 */
function guarded(command: Command): Command {
  return async (context) => {
    try {
      const code: unknown = await command(context);
      return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255
        ? code
        : EXIT.failed;
    } catch (error) {
      try {
        context.io.printError(failureLine(error));
      } catch {
        // The error output is gone: there is nowhere left to say it.
      }
      return EXIT.failed;
    }
  };
}

/**
 * Run one command line. See the header.
 * @param commands Replacements for single commands; tests use this.
 * @returns The exit code.
 */
export async function main(io: CliIo, commands: Partial<Commands> = {}): Promise<number> {
  try {
    const [word, ...args] = io.argv;
    if (word !== undefined && HELP.includes(word) && args.length === 0) {
      printText(io.print, usage());
      return EXIT.ok;
    }
    if (word === undefined || !isCommand(word) || !understood(word, args)) {
      printText(io.printError, usage());
      return EXIT.usage;
    }
    return await guarded(commands[word] ?? createCommands()[word])({ io, args });
  } catch {
    // Only the output itself can fail here, and then there is nowhere to say so.
    return EXIT.failed;
  }
}

// ----------------------------------------------------------------------------- environment

const CONTROL = /\p{Cc}/u;

/** The home directory of the account, from `HOME`. */
function homeOf(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME;
  if (typeof home !== 'string' || !home.startsWith('/')) {
    throw new CliError('HOME 환경 변수가 없거나 절대 경로가 아닙니다.');
  }
  return home;
}

/** A variable that is passed on as it is: set, not empty and without a control character. */
function passable(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' && !CONTROL.test(value) ? value : undefined;
}

/**
 * The base environment of agents, from the environment of this process.
 *
 * `path` is `PATH` without entries that are empty or not absolute, each entry once, in order.
 * `home` is `HOME`. `tmpdir` is `TMPDIR` without a trailing slash, or `/tmp` when it is not set.
 * `lang` and `user` are passed on when they are set and hold no control character.
 *
 * A `TMPDIR` that could not be a directory for agents (empty, not absolute, or with a control
 * character) counts as not set.
 *
 * @throws Error with a message fit to print when `HOME` or `PATH` is missing, empty or not
 *   absolute, or when `PATH` has no usable entry.
 */
export function baseEnvOf(env: Readonly<Record<string, string | undefined>>): BaseEnv {
  const home = homeOf(env);
  const entries = typeof env.PATH === 'string' ? env.PATH.split(':') : [];
  const path = [...new Set(entries.filter((entry) => entry.startsWith('/')))].join(':');
  if (path === '') throw new CliError('PATH 환경 변수가 없거나 절대 경로인 항목이 하나도 없습니다.');
  const temporary = passable(env.TMPDIR);
  const tmpdir = temporary?.startsWith('/') === true ? temporary.replace(/\/+$/, '') || '/' : '/tmp';
  const base: BaseEnv = { path, home, tmpdir };
  const lang = passable(env.LANG);
  if (lang !== undefined) base.lang = lang;
  const user = passable(env.USER);
  if (user !== undefined) base.user = user;
  return base;
}

// ----------------------------------------------------------------------------- the machine

/** The part of `process` the daemon's host is made of. */
export type ProcessLike = {
  pid: number;
  on(event: string, listener: (value: unknown) => void): unknown;
  kill(pid: number, signal: number): unknown;
};

/** The largest id a process can have: the system counts them in 32 bits with a sign. */
const LARGEST_PID = 2 ** 31 - 1;

/**
 * Whether a process with that id exists. Only the system's "no such process" says that it does
 * not: a process of another account answers "not permitted" and exists. A number that cannot
 * be the id of a process names none.
 */
export function processExists(
  pid: number,
  kill: (pid: number, signal: number) => unknown = (target, signal) => process.kill(target, signal),
): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > LARGEST_PID) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null | undefined)?.code !== 'ESRCH';
  }
}

/**
 * What the daemon needs from the process it runs in, made from that process: its signals, the
 * errors nothing caught, the system's processes and boot, and timers.
 */
export function processHost(
  print: (line: string) => void,
  of: ProcessLike = process,
  boot: () => Promise<string | undefined> = () => createProcessPort().bootId(),
): DaemonHost {
  return {
    pid: of.pid,
    onSignal(signals, handler) {
      for (const signal of signals) of.on(signal, () => handler(signal));
    },
    onUncaught(handler) {
      of.on('uncaughtException', (error) => handler(error));
      of.on('unhandledRejection', (reason) => handler(reason));
    },
    isAlive: (pid) => processExists(pid, (target, signal) => of.kill(target, signal)),
    async bootId() {
      const id = await boot();
      if (id === undefined) throw new Error('the system does not tell which boot this is');
      return id;
    },
    after(ms, fn) {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    print,
  };
}

/** The most a program may print before it is ended: the report of a doctor fits many times. */
const OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Run a program with a fixed argument list, never through a shell, in exactly the environment
 * given: nothing of this process's own environment reaches it.
 *
 * Resolves with what it answered, also when it failed: a program that could not be started
 * answers with 127, one that was ended by a signal or the time limit with 1. At its time limit a
 * program is killed, not asked to end: one that does not listen would run on, and pass for one
 * that worked when it ends well afterwards (docs/probes.md). The program gets no input: its
 * standard input is at its end from the start, so one that reads it does not wait for ever.
 */
export function runProgram(
  command: string,
  args: readonly string[],
  options: { env: Readonly<Record<string, string>>; cwd?: string; timeoutMs?: number },
): Promise<CommandResult> {
  return new Promise((resolveRun) => {
    try {
      const child = execFile(
        command,
        [...args],
        {
          env: { ...options.env },
          encoding: 'utf8',
          maxBuffer: OUTPUT_LIMIT,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, killSignal: 'SIGKILL' }),
        },
        (error, stdout, stderr) => {
          let code = 0;
          if (error !== null) {
            const status: unknown = error.code;
            if (typeof status === 'number' && status !== 0) code = status;
            else code = status === 'ENOENT' ? 127 : 1;
          }
          resolveRun({ code, stdout, stderr });
        },
      );
      // A program that has ended, or never started, has nothing left to close.
      child.stdin?.on('error', () => {});
      child.stdin?.end();
    } catch {
      resolveRun({ code: 127, stdout: '', stderr: '' });
    }
  });
}

/** The whole environment `launchctl` runs in. */
export const LAUNCHCTL_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  LANG: 'C',
});

/**
 * How long one call of `launchctl` may take. `bootout` answers at once, also while the daemon is
 * still stopping (docs/probes.md); how long `kickstart -k` takes to end a running daemon was not
 * measured, so a call gets longer than launchd gives the daemon to stop.
 */
const LAUNCHCTL_TIMEOUT_MS = STOP_WAIT_MS + 20_000;

/** How long a binary gets to print its version before it is killed. */
const VERSION_TIMEOUT_MS = 30_000;

/** `PAIRING_CODE_DIGITS` decimal digits from the system's cryptographic source. */
export function pairingCode(digits: number): string {
  let code = '';
  for (let index = 0; index < digits; index += 1) code += String(randomInt(10));
  return code;
}

/**
 * Runs a binary with `--version` in exactly the environment given, never through a shell;
 * resolves with what it printed and rejects when it could not be started, failed, or was killed
 * at its time limit.
 */
export function printedVersion(
  binary: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolveVersion, reject) => {
    execFile(
      binary,
      ['--version'],
      { env: { ...env }, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error === null) resolveVersion(stdout);
        else reject(error);
      },
    );
  });
}

const VERSION_NUMBER = /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/;

/**
 * The pinned binary of an agent, for `doctor`: the version the installed packages pin, and the
 * version number the binary prints when it is run in `env` (`2.1.336` of `2.1.336 (Claude
 * Code)`, `0.174.0` of `codex-cli 0.174.0`).
 *
 * Agent SDK 0.3.N bundles Claude Code 2.1.N; the Codex binary has the version of its package.
 * `reported` rejects when the binary is not installed for this platform or does not run.
 */
export function pinnedAgent(
  agent: AgentKind,
  env: Readonly<Record<string, string>>,
  run: (binary: string, env: Readonly<Record<string, string>>) => Promise<string> = printedVersion,
): { pinned: string; reported(): Promise<string> } {
  const claude = agent === 'claude';
  const pinned = claude
    ? `2.1.${installedVersion('@anthropic-ai/claude-agent-sdk').split('.')[2] ?? ''}`
    : installedVersion('@openai/codex');
  return {
    pinned,
    async reported() {
      const printed = await run(claude ? claudeBinaryPath() : codexBinaryPath(), env);
      const line = (printed.split('\n')[0] ?? '').replace(/\p{Cc}/gu, '').trim();
      return VERSION_NUMBER.exec(line)?.[0] ?? line.slice(0, 80);
    },
  };
}

/** The app manifest of the directory the program lives in: the scopes the Slack app needs. */
function readManifest(root: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, 'manifest', 'slack-app.json'), 'utf8'));
  } catch {
    throw new CliError('manifest/slack-app.json을 읽을 수 없습니다. 설치가 온전한지 확인해 주세요.');
  }
}

/** The modules that do the work of the commands. Each is loaded when a command needs it. */
export type Modules = {
  doctor(): Promise<Pick<typeof import('./doctor.ts'), 'runDoctor' | 'formatReport'>>;
  slackCheck(): Promise<Pick<typeof import('./adapters/slack-check.ts'), 'askBotToken' | 'askAppToken'>>;
  liveCheck(): Promise<Pick<typeof import('./live-check.ts'), 'liveTurn' | 'LiveCheckError'>>;
  init(): Promise<
    Pick<
      typeof import('./init.ts'),
      'runInit' | 'pairWithOwner' | 'importClaudeSettings' | 'PAIRING_CODE_DIGITS'
    >
  >;
  terminal(): Promise<Pick<typeof import('./adapters/terminal.ts'), 'createTerminalPrompter'>>;
  deploy(): Promise<Pick<typeof import('./deploy.ts'), 'deploy'>>;
};

/** What the real commands take from the machine. Tests replace parts of it. */
export type Wiring = {
  /** Absolute path of the Node binary that runs this program. */
  node: string;
  /** The service of the bridge in the account with that home directory. Only asked for on macOS. */
  launchd(home: string): LaunchdService;
  /** Whether the sandbox works on a platform with a PATH: `probeSandbox`. */
  sandbox: typeof probeSandbox;
  /** The pinned binary of an agent, asked in the environment it is given: `pinnedAgent`. */
  agentVersion(
    agent: AgentKind,
    env: Readonly<Record<string, string>>,
  ): { pinned: string; reported(): Promise<string> };
  runDaemon: typeof runDaemon;
  /** The streams `init` talks to the person on. */
  terminal(): { input: TerminalInput; output: NodeJS.WritableStream };
  modules: Modules;
};

/**
 * The wiring of this process. Building it does nothing: every part acts only when it is called.
 * @param run Starts the programs of the service manager; `runProgram` unless a test replaces it.
 */
export function processWiring(run: typeof runProgram = runProgram): Wiring {
  return {
    node: process.execPath,
    launchd: (home) =>
      createLaunchdService({
        // launchctl gets a fixed environment of its own and nothing of this process's.
        run: (command, args) => run(command, args, { env: LAUNCHCTL_ENV, timeoutMs: LAUNCHCTL_TIMEOUT_MS }),
        uid: process.getuid?.() ?? userInfo().uid,
        home,
      }),
    sandbox: probeSandbox,
    agentVersion: pinnedAgent,
    runDaemon,
    terminal: () => ({ input: process.stdin, output: process.stdout }),
    modules: {
      doctor: () => import('./doctor.ts'),
      slackCheck: () => import('./adapters/slack-check.ts'),
      liveCheck: () => import('./live-check.ts'),
      init: () => import('./init.ts'),
      terminal: () => import('./adapters/terminal.ts'),
      deploy: () => import('./deploy.ts'),
    },
  };
}

// ----------------------------------------------------------------------------- commands

async function runCommand({ io }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  const app: AppOptions = {
    home: base.home,
    base,
    version: bridgeVersion(io.root),
    totalMemoryBytes: totalmem(),
  };
  if (io.isTerminal) app.mirror = (line) => io.print(line);
  return wiring.runDaemon({ app, host: processHost((line) => io.printError(line)) });
}

/** A logger that keeps nothing: what `doctor --live` has to say, it says in its report. */
const SILENT: Logger = { info() {}, warn() {}, error() {} };

/**
 * The real turn of `doctor --live`, with the machine's own `agent.env`. Whatever goes wrong, it
 * rejects with a `LiveCheckError`, whose message is fit for the owner.
 */
function liveTurnOf(wiring: Wiring, base: BaseEnv): NonNullable<DoctorDeps['live']> {
  return async (agent: AgentKind, config: Config) => {
    const { liveTurn, LiveCheckError } = await wiring.modules.liveCheck();
    let agentSecrets: Record<string, string>;
    try {
      agentSecrets = loadSecrets(join(bridgePaths(base.home).configDir, 'agent.env'));
    } catch {
      throw new LiveCheckError('agent.env를 읽을 수 없어 실제 턴을 실행하지 못했습니다.');
    }
    try {
      return await liveTurn(agent, config, { home: base.home, base, agentSecrets, logger: SILENT });
    } catch (error) {
      if (error instanceof LiveCheckError) throw error;
      throw new LiveCheckError(`실제 턴을 실행하지 못했습니다 (${errorName(error)}).`);
    }
  };
}

async function doctorCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  const deps: DoctorDeps = {
    home: base.home,
    base,
    platform: io.platform,
    nodeVersion: process.versions.node,
    manifest: readManifest(io.root),
    sandbox: (path) => wiring.sandbox({ path, platform: io.platform }),
    agentVersion: (agent, env) => wiring.agentVersion(agent, env),
    isAlive: (pid) => processExists(pid),
  };
  if (io.platform === 'darwin') {
    const service = wiring.launchd(base.home);
    deps.service = { status: () => service.status(DEFAULT_SERVICE_LABEL) };
  }
  if (!args.includes('--offline')) {
    deps.slack = {
      askBotToken: async (token) => (await wiring.modules.slackCheck()).askBotToken(token),
      askAppToken: async (token) => (await wiring.modules.slackCheck()).askAppToken(token),
    };
  }
  if (args.includes('--live')) deps.live = liveTurnOf(wiring, base);

  const { runDoctor, formatReport } = await wiring.modules.doctor();
  const report = await runDoctor(deps);
  printText(io.print, formatReport(report));
  const failed = report.ok !== true || report.checks.some((check) => check.status === 'fail');
  return failed ? EXIT.failed : EXIT.ok;
}

async function initCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const home = homeOf(io.env);
  const manifest = readManifest(io.root);
  const [init, terminal, slack] = await Promise.all([
    wiring.modules.init(),
    wiring.modules.terminal(),
    wiring.modules.slackCheck(),
  ]);
  const { input, output } = wiring.terminal();
  const prompter = terminal.createTerminalPrompter(input, output);
  try {
    const result = await init.runInit({
      home,
      prompter,
      hostname: hostname(),
      manifest,
      force: args.includes('--force'),
      slack: {
        askBotToken: (token) => slack.askBotToken(token),
        askAppToken: (token) => slack.askAppToken(token),
      },
      pairingCode: () => pairingCode(init.PAIRING_CODE_DIGITS),
      pair: (tokens, expected, signal) =>
        init.pairWithOwner({
          botToken: tokens.botToken,
          appToken: tokens.appToken,
          code: expected.code,
          teamId: expected.teamId,
          signal,
        }),
      importClaude: () => init.importClaudeSettings(home),
      after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    });
    // A machine that is set up already is what was asked for; `init` has said that it changed nothing.
    return result.outcome === 'configured' || result.outcome === 'already_configured' ? EXIT.ok : EXIT.failed;
  } finally {
    try {
      prompter.close();
    } catch {
      // The conversation is over and its outcome stands, also when the terminal cannot be let go of.
    }
  }
}

/** What launchd answered, as far as the service adapter's error names it; else its name and code. */
function serviceFailure(error: unknown): string {
  const answer =
    error instanceof Error
      ? /\(launchctl (bootstrap|bootout|kickstart|print) exited with (-?\d{1,6})\)$/.exec(
          String(error.message),
        )
      : null;
  return answer === null ? nameAndCode(error) : `launchctl ${answer[1]} 종료 코드 ${answer[2]}`;
}

async function serviceCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  if (io.platform !== 'darwin') {
    io.printError('이 플랫폼에서는 아직 서비스를 지원하지 않습니다.');
    return EXIT.failed;
  }
  const [action] = args;
  const home = homeOf(io.env);
  const label = DEFAULT_SERVICE_LABEL;

  if (action === 'install') {
    const base = baseEnvOf(io.env);
    const paths = bridgePaths(home);
    const dev = args.includes('--dev');
    const directory = dev ? io.root : join(paths.installDir, 'current');
    if (!dev && readRelease(directory) === undefined) {
      io.printError('현재 릴리스가 없어 서비스를 설치하지 않았습니다.');
      io.printError('먼저 deploy를 실행하세요. 시험해 보려면 service install --dev를 쓸 수 있습니다.');
      return EXIT.failed;
    }
    try {
      await wiring.launchd(home).install({
        label,
        node: wiring.node,
        entry: join(directory, 'src', 'cli.ts'),
        args: ['run'],
        workingDirectory: directory,
        home,
        path: base.path,
        ...(base.lang === undefined ? {} : { lang: base.lang }),
        outputDir: join(paths.stateDir, 'logs'),
      });
    } catch (error) {
      io.printError(`서비스를 설치하지 못했습니다 (${serviceFailure(error)}).`);
      return EXIT.failed;
    }
    io.print('서비스를 설치했습니다.');
    io.print(dev ? '이 디렉터리의 코드로 실행합니다.' : '현재 릴리스로 실행합니다.');
    return EXIT.ok;
  }

  if (action === 'uninstall') {
    try {
      await wiring.launchd(home).uninstall(label);
    } catch (error) {
      io.printError(`서비스를 제거하지 못했습니다 (${serviceFailure(error)}).`);
      return EXIT.failed;
    }
    io.print('서비스를 제거했습니다.');
    return EXIT.ok;
  }

  if (action === 'restart') {
    try {
      await wiring.launchd(home).restart(label);
    } catch (error) {
      io.printError(`서비스를 다시 시작하지 못했습니다 (${serviceFailure(error)}).`);
      io.printError('서비스가 설치되어 있는지 service status로 확인해 주세요.');
      return EXIT.failed;
    }
    io.print('서비스를 다시 시작했습니다.');
    return EXIT.ok;
  }

  let status: Awaited<ReturnType<LaunchdService['status']>>;
  try {
    status = await wiring.launchd(home).status(label);
  } catch (error) {
    io.printError(`서비스 상태를 확인하지 못했습니다 (${serviceFailure(error)}).`);
    return EXIT.failed;
  }
  if (!status.loaded) {
    io.print('서비스가 올라와 있지 않습니다.');
    return EXIT.failed;
  }
  if (!status.running) {
    io.print('서비스가 올라와 있지만 데몬이 실행 중이 아닙니다.');
    if (status.lastExitCode !== undefined) io.print(`마지막 종료 코드는 ${status.lastExitCode}입니다.`);
    return EXIT.failed;
  }
  io.print(
    status.pid === undefined ? '서비스가 실행 중입니다.' : `서비스가 실행 중입니다 (pid ${status.pid}).`,
  );
  return EXIT.ok;
}

async function deployCommand({ io, args }: CommandContext, wiring: Wiring): Promise<number> {
  const base = baseEnvOf(io.env);
  // Everything the deploy starts gets the base variables and nothing of the terminal's environment.
  const env = buildChildEnv(base);
  const deps: DeployDeps = {
    home: base.home,
    checkout: io.root,
    node: wiring.node,
    run: (command, programArgs, options) =>
      runProgram(command, programArgs, { env, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) }),
    isAlive: (pid) => processExists(pid),
    now: () => Date.now(),
    sleep: (ms) =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }),
    say: (line) => io.print(line),
    force: args.includes('--force'),
    ciCheck: !args.includes('--no-ci-check'),
  };
  if (io.platform === 'darwin') {
    const service = wiring.launchd(base.home);
    deps.service = {
      loaded: async () => (await service.status(DEFAULT_SERVICE_LABEL)).loaded,
      stop: () => service.stop(DEFAULT_SERVICE_LABEL),
      start: () => service.start(DEFAULT_SERVICE_LABEL),
    };
  }
  const { deploy } = await wiring.modules.deploy();
  const result = await deploy(deps);
  return result.outcome === 'deployed' ? EXIT.ok : EXIT.failed;
}

async function versionCommand({ io }: CommandContext): Promise<number> {
  io.print(`slack-agent-bridge ${bridgeVersion(io.root)}`);
  return EXIT.ok;
}

/**
 * The real commands. Each builds what its module needs from the machine and calls it; none
 * throws (see `guarded`).
 */
export function createCommands(wiring: Wiring = processWiring()): Commands {
  const bind = (command: (context: CommandContext, wiring: Wiring) => Promise<number>): Command =>
    guarded((context) => command(context, wiring));
  return {
    run: bind(runCommand),
    doctor: bind(doctorCommand),
    init: bind(initCommand),
    service: bind(serviceCommand),
    deploy: bind(deployCommand),
    version: bind(versionCommand),
  };
}

// ----------------------------------------------------------------------------- program

/** Resolves when everything written to a stream so far has left the process. */
function flushed(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolveFlush) => {
    try {
      stream.write('', () => resolveFlush());
    } catch {
      resolveFlush();
    }
  });
}

/** The part of `process` the last resort of the program is made of. */
export type Watched = {
  on(event: string, listener: (value: unknown) => void): unknown;
  listenerCount(event: string): number;
};

/**
 * The last resort of the program for an error nothing caught. Left to itself, Node prints such
 * an error with its message, which nothing has struck a secret out of. Here it is said like
 * every other error that is not one of the bridge's own, in one line that names it, and the
 * process is ended with `EXIT.failed`, at once, as Node would end it.
 *
 * It stands back while anybody else watches for such errors: the daemon does from the moment it
 * holds its lock (`processHost`), and stops the bridge in order.
 */
export function endOnUncaught(of: Watched, say: (line: string) => void, end: (code: number) => void): void {
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    of.on(event, (error) => {
      if (of.listenerCount(event) > 1) return;
      try {
        say(failureLine(error));
      } catch {
        // The error output is gone: the exit code still says it.
      }
      end(EXIT.failed);
    });
  }
}

if (import.meta.main) {
  // A reader that went away must not turn the last lines into an error nothing caught.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  endOnUncaught(
    process,
    (line) => {
      process.stderr.write(`${line}\n`);
    },
    (code) => process.exit(code),
  );
  const code = await main({
    argv: process.argv.slice(2),
    env: process.env,
    print: (line) => {
      process.stdout.write(`${line}\n`);
    },
    printError: (line) => {
      process.stderr.write(`${line}\n`);
    },
    isTerminal: process.stdout.isTTY === true,
    root: dirname(import.meta.dirname),
    platform: process.platform,
  });
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
}
