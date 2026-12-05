/**
 * `deploy`: makes one commit of the bridge the release that runs on this machine, and goes back
 * to the release before it when the new one does not come up.
 *
 * A person runs it in a terminal, in a working copy of the repository. The daemon never runs
 * from a working copy: it runs from `<installDir>/current`, a link to one directory below
 * `<installDir>/releases/`, each of which holds one commit and never changes once it is complete.
 *
 * # Steps, in order
 *
 * 1. **What.** The commit is `HEAD` of the working copy (`git rev-parse HEAD`). The working copy
 *    must have no uncommitted change and no untracked file (`git status --porcelain` prints
 *    nothing); otherwise `refused: dirty`. A directory that is no working copy: `refused:
 *    not_a_checkout`.
 * 2. **Tested.** Unless `ciCheck` is false, the commit's runs on GitHub are asked for
 *    (`gh run list --commit <sha> --json status,conclusion`, in the working copy). There must be
 *    at least one, and every one must be completed with the conclusion `success`; otherwise
 *    `refused: ci`, with a line that says what was found (none, still running, failed, or that
 *    `gh` could not be asked).
 * 3. **Idle.** Unless `force` is set, the state file must hold no session that is at work
 *    (`inspectStateFile`: phases `queued`, `starting`, `running`, `waiting_approval`); otherwise
 *    `refused: busy` with their number. A state file the daemon could not start from:
 *    `refused: state`, also with `force`.
 * 4. **Release.** `<installDir>/releases/<sha>`. One that is there with a `RELEASE` file naming
 *    this commit is used as it is. Otherwise it is built beside its final name and moved there
 *    only when complete: the commit's files (`git archive`, unpacked with `tar`), then
 *    `npm ci --omit=dev` inside it, then the `RELEASE` file (`writeRelease`). When a step fails,
 *    what was built is removed and the outcome is `failed: release`.
 * 5. **Fit for this machine.** The new release's own `doctor` is run with this machine's
 *    configuration (`<node> <release>/src/cli.ts doctor`). It must exit with 0; otherwise its
 *    output is shown and the outcome is `refused: doctor`. The release stays where it is.
 * 6. **Stop.** When the service is loaded it is stopped (`service.stop`), which lets the daemon
 *    finish in order. From here on nothing runs until step 8.
 * 7. **Switch.** The state file is copied to `state.json.before-deploy` (replacing an older
 *    copy), and `current` is pointed at the new release in one step (a link under another name,
 *    renamed over it). The link holds the relative path `releases/<sha>`.
 * 8. **Start and wait.** `service.start`, then the health file is read every `HEALTH_POLL_MS`
 *    until it names the new version (`bridgeVersion` of the release), the state `connected` and
 *    a process that exists. That is `deployed`.
 * 9. **Back.** When that has not happened after `HEALTH_TIMEOUT_MS`, or the service would not
 *    start: stop the service, put the copy of the state file back, point `current` at the
 *    release it pointed at before, start the service, and wait the same way for that version.
 *    The outcome is `rolled_back`, with `healthy` saying whether the old release came up. When
 *    there was no release before, there is nothing to go back to: the service is stopped, the
 *    link is removed, the state file is put back, and the outcome is `failed: unhealthy`.
 * 10. **Tidy.** After `deployed`, releases are removed until `RELEASES_KEPT` are left: never
 *    the new one or the one before it, oldest first. Directories left over from a build that
 *    did not finish are removed too. A failure here is said and changes nothing about the outcome.
 *
 * A machine without a service (`deps.service` absent, or the service not installed): steps 6, 8
 * and 9 are left out, the outcome is `deployed` with `started: false`, and a line says to run
 * `service install`.
 *
 * # Rules
 *
 * - Before step 6 nothing of the running bridge is touched: a refusal or a failure up to there
 *   leaves the machine exactly as it was, apart from a complete release directory.
 * - From step 6 on, every way out leaves the service started when it was loaded at the
 *   beginning and there is a release to run, also when a step throws: the deploy then goes
 *   back as in step 9.
 * - Programs are run through `deps.run` with a fixed argument list (never through a shell) and
 *   with the environment the caller built: the bridge's base variables, not the environment of
 *   the terminal.
 * - `deps.say` gets Korean lines, one per step begun and one per result. No secret can reach
 *   them: the deploy reads no secrets file. The output of `doctor` is passed on as it is.
 * - `deploy` never rejects.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { CommandResult } from './adapters/service-launchd.ts';
import { inspectStateFile } from './adapters/store-file.ts';
import { bridgePaths } from './config.ts';
import { healthFile, readHealth } from './health.ts';
import { bridgeVersion, isCommitId, readRelease, writeRelease } from './release.ts';

/** How long the new daemon gets to report itself connected. */
export const HEALTH_TIMEOUT_MS = 90_000;

/** How often the health file is read while waiting. */
export const HEALTH_POLL_MS = 1000;

/** How many releases are kept on the machine. */
export const RELEASES_KEPT = 3;

/** Name of the copy of the state file a deploy makes before it switches. */
export const STATE_BACKUP = 'state.json.before-deploy';

export type DeployDeps = {
  /** Home directory of the account: install, state and configuration directories are below it. */
  home: string;
  /** The working copy to deploy from. */
  checkout: string;
  /** The Node binary that runs the new release's `doctor`: an absolute path. */
  node: string;
  /**
   * Runs a program and resolves with what it answered, also when it failed to start (then with
   * a code other than 0). `cwd` is the directory it runs in.
   */
  run(command: string, args: readonly string[], options?: { cwd?: string }): Promise<CommandResult>;
  /** The service of the bridge on this machine. Absent where the bridge knows no service manager. */
  service?: {
    loaded(): Promise<boolean>;
    stop(): Promise<void>;
    start(): Promise<void>;
  };
  /** Whether a process with that id exists. */
  isAlive(pid: number): boolean;
  /** The time, in milliseconds. */
  now(): number;
  /** Waits that long. */
  sleep(ms: number): Promise<void>;
  /** Shows one line to the person. */
  say(line: string): void;
  /** Deploy although sessions are at work. */
  force: boolean;
  /** Ask GitHub whether the commit passed its checks. */
  ciCheck: boolean;
};

export type DeployResult =
  | { outcome: 'deployed'; sha: string; version: string; started: boolean }
  | {
      outcome: 'refused';
      reason: 'not_a_checkout' | 'dirty' | 'ci' | 'busy' | 'state' | 'doctor';
    }
  | { outcome: 'rolled_back'; sha: string; healthy: boolean }
  | { outcome: 'failed'; reason: 'release' | 'unhealthy' };

// ----------------------------------------------------------------------------- what is said

const HEALTH_TIMEOUT_SEC = HEALTH_TIMEOUT_MS / 1000;

/**
 * An exit code as a line shows it. What a runner hands over in its place (a text, nothing at
 * all) is not repeated: a line holds no text the deploy did not make.
 */
const exitCode = (code: unknown): string =>
  typeof code === 'number' && Number.isInteger(code) ? String(code) : '?';

/**
 * Every line the deploy says of its own: one per step begun, one per result, and one for each
 * thing that could not be put back or tidied. A line names commits, versions, counts, exit codes
 * and the names of errors. It never holds a path, the output of a program or the message of an
 * error.
 */
const LINE = {
  commit: '배포할 커밋을 확인합니다.',
  ci: (commit: string): string => `GitHub에 커밋 ${commit}의 CI 결과를 묻습니다.`,
  ciSkipped: 'CI 결과는 확인하지 않습니다.',
  idle: '작업 중인 세션이 있는지 확인합니다.',
  forced: (count: number): string => `작업 중인 세션 ${count}개를 중단하고 배포합니다.`,
  build: (commit: string): string => `릴리스를 만듭니다: ${commit}.`,
  reuse: (commit: string): string => `이미 있는 릴리스를 씁니다: ${commit}.`,
  doctor: '새 릴리스의 doctor를 실행합니다.',
  stop: '서비스를 멈춥니다.',
  switch: '새 릴리스로 전환합니다.',
  start: `서비스를 시작하고 새 버전이 연결되기를 최대 ${HEALTH_TIMEOUT_SEC}초 기다립니다.`,
  tidy: '오래된 릴리스를 정리합니다.',

  notACheckout: '배포하지 않습니다: 이 디렉터리는 git 작업 사본이 아닙니다.',
  dirty: '배포하지 않습니다: 커밋하지 않은 변경이나 추적하지 않는 파일이 있습니다.',
  ciNotAsked: (code: unknown): string =>
    `배포하지 않습니다: gh로 CI 결과를 물을 수 없습니다 (종료 코드 ${exitCode(code)}).`,
  ciUnread: '배포하지 않습니다: gh가 답한 CI 결과를 읽을 수 없습니다.',
  ciNone: '배포하지 않습니다: 이 커밋의 CI 실행이 없습니다.',
  ciRunning: (total: number, running: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${running}개가 아직 끝나지 않았습니다.`,
  ciFailed: (total: number, failed: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${failed}개가 성공하지 못했습니다.`,
  ciMixed: (total: number, failed: number, running: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${failed}개가 성공하지 못했고 ${running}개가 아직 끝나지 않았습니다.`,
  busy: (count: number): string => `배포하지 않습니다: 작업 중인 세션이 ${count}개 있습니다.`,
  state: '배포하지 않습니다: 데몬이 읽을 수 없는 상태 파일입니다.',
  notBuilt: (what: string): string => `배포하지 못했습니다: 릴리스를 만들지 못했습니다 (${what}).`,
  exited: (program: string, code: unknown): string => `${program} 종료 코드 ${exitCode(code)}`,
  placeInUse: 'current가 가리키는 디렉터리가 온전한 릴리스가 아닙니다',
  doctorFailed: (code: unknown): string =>
    `배포하지 않습니다: 새 릴리스의 doctor가 통과하지 못했습니다 (종료 코드 ${exitCode(code)}).`,
  refusedOn: (error: string): string => `배포하지 않습니다: 확인하는 중에 오류가 났습니다 (${error}).`,
  failedOn: (error: string): string => `배포하지 못했습니다: 오류가 났습니다 (${error}).`,

  deployed: (version: string): string => `배포했습니다: ${version}.`,
  noService: '서비스가 없어 데몬은 시작하지 않았습니다.',
  installService: 'service install 명령으로 서비스를 설치해 주세요.',
  notTidied: (error: string): string => `오래된 릴리스를 정리하지 못했습니다 (${error}).`,
  someNotTidied: (count: number): string => `지우지 못한 릴리스 디렉터리가 ${count}개 있습니다.`,

  neverUp: `새 버전이 ${HEALTH_TIMEOUT_SEC}초 안에 연결되지 않아 되돌립니다.`,
  wouldNotStart: (error: string): string => `서비스가 시작되지 않아 되돌립니다 (${error}).`,
  threw: (error: string): string => `오류가 나서 되돌립니다 (${error}).`,
  foreignCurrent: 'current가 링크가 아니어서 바꾸지 않고 되돌립니다.',
  notStopped: (error: string): string => `서비스를 멈추지 못했습니다 (${error}).`,
  stateNotRestored: (error: string): string => `상태 파일을 되돌리지 못했습니다 (${error}).`,
  stateCopyKept: `상태 파일의 사본은 ${STATE_BACKUP}에 남아 있습니다.`,
  linkNotRestored: (error: string): string => `current 링크를 되돌리지 못했습니다 (${error}).`,
  notStarted: (error: string): string => `서비스를 시작하지 못했습니다 (${error}).`,
  backUp: (version: string): string => `되돌렸습니다: 이전 버전(${version})이 연결되어 있습니다.`,
  backDown: (version: string): string => `되돌렸지만 이전 버전(${version})이 연결되지 않았습니다.`,
  nothingBeforeStopped: '배포하지 못했습니다: 이전 릴리스가 없어 서비스를 멈춘 채로 둡니다.',
  nothingBefore: '배포하지 못했습니다: 되돌아갈 이전 릴리스가 없습니다.',
  nothingChanged: '배포하지 못했습니다: 아무것도 바꾸지 않았습니다.',
};

/**
 * `deps.say` for a line that must not change what happens next: a result that is already
 * decided, and everything on the way back. A line the terminal does not take is dropped.
 */
function quiet(deps: DeployDeps): (line: string) => void {
  return (line) => {
    try {
      deps.say(line);
    } catch {
      // The terminal is gone. What the deploy does to the machine does not depend on it.
    }
  };
}

/**
 * What is said about an error: its system code (`ENOENT`) or the name of its class, never its
 * message, which can hold a path of the machine.
 */
function nameOf(error: unknown): string {
  try {
    if (typeof error !== 'object' || error === null) return 'Error';
    const { code, name } = error as { code?: unknown; name?: unknown };
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
    return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

/** The lines of a program's output, as they are. The line break that ends the output adds none. */
function linesOf(output: string): string[] {
  const lines = output.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

const short = (sha: string): string => sha.slice(0, 7);

// ----------------------------------------------------------------------------- where things are

/** What a release is called while it is built, while its archive is unpacked, and while it is removed. */
const BUILDING = '.building';
const ARCHIVE = '.building.tar';
const REMOVING = '.removing';

/** An entry of `releases/` that a build or a removal which did not finish left behind. */
const LEFT_OVER = /^[0-9a-f]{40}\.(?:building(?:\.tar)?|removing)$/;

/** The name under which the new target of `current` is made before it is renamed over it. */
const NEXT_LINK = 'current.next';

/** The link `current` holds for a release: relative, so the install directory can be moved as a whole. */
const linkTo = (sha: string): string => `releases/${sha}`;

/** Where a deploy reads and writes, for one home directory. */
type Layout = {
  /** `<installDir>/releases`. */
  releases: string;
  /** `<installDir>/current`. */
  current: string;
  stateFile: string;
  /** The copy of the state file, beside it. */
  stateBackup: string;
  healthFile: string;
};

function layoutOf(home: string): Layout {
  const { installDir, stateDir } = bridgePaths(home);
  return {
    releases: join(installDir, 'releases'),
    current: join(installDir, 'current'),
    stateFile: join(stateDir, 'state.json'),
    stateBackup: join(stateDir, STATE_BACKUP),
    healthFile: healthFile(stateDir),
  };
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Removes what a step that failed left under a name of its own. The failure itself is what gets reported. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // What stays is in nobody's way: the next deploy removes it or writes over it.
  }
}

/** Whether two paths lead to the same entry. A path that cannot be resolved is the same as nothing. */
function sameEntry(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Removes a release, or what is left of one. A release is renamed first, so a removal that stops
 * half-way leaves a left-over under another name and never half a release under its own: a
 * directory called by a commit either holds all of it or is not there.
 */
function discard(path: string): void {
  let doomed = path;
  if (!LEFT_OVER.test(basename(path))) {
    doomed = `${path}${REMOVING}`;
    rmSync(doomed, { recursive: true, force: true });
    renameSync(path, doomed);
  }
  rmSync(doomed, { recursive: true, force: true });
}

// ----------------------------------------------------------------------------- steps 1 to 5

/** How a step before the stop ends: with what the next step needs, or with the result of the deploy. */
type Step<T> = { next: T } | { result: DeployResult };

const GO: Step<undefined> = { next: undefined };

type Refusal = Extract<DeployResult, { outcome: 'refused' }>['reason'];

const refused = (reason: Refusal): DeployResult => ({ outcome: 'refused', reason });

const FAILED_RELEASE: DeployResult = { outcome: 'failed', reason: 'release' };

/** Ends the deploy as refused. The line is the result's: it is said whether or not the terminal takes it. */
function refuse(deps: DeployDeps, reason: Refusal, line: string): { result: DeployResult } {
  quiet(deps)(line);
  return { result: refused(reason) };
}

/**
 * Runs one of the steps 1 to 5. A step in which anything throws (a program that could not be
 * run, the file system, the terminal) ends the deploy as that step's own failure: up to here
 * nothing of the running bridge has been touched, so there is nothing to go back from.
 */
async function attempt<T>(
  deps: DeployDeps,
  failure: DeployResult,
  step: () => Step<T> | Promise<Step<T>>,
): Promise<Step<T>> {
  try {
    return await step();
  } catch (error) {
    const line = failure.outcome === 'failed' ? LINE.failedOn : LINE.refusedOn;
    quiet(deps)(line(nameOf(error)));
    return { result: failure };
  }
}

/** Step 1: the commit to deploy, from a working copy that holds nothing but that commit. */
async function commitStep(deps: DeployDeps): Promise<Step<string>> {
  deps.say(LINE.commit);
  const head = await deps.run('git', ['rev-parse', 'HEAD'], { cwd: deps.checkout });
  const sha = head.stdout.trim();
  // A repository without a commit fails and still prints a word; only a full commit id counts.
  if (head.code !== 0 || !isCommitId(sha)) return refuse(deps, 'not_a_checkout', LINE.notACheckout);
  const status = await deps.run('git', ['status', '--porcelain'], { cwd: deps.checkout });
  // A repository without a working tree answers the first question and fails this one.
  if (status.code !== 0) return refuse(deps, 'not_a_checkout', LINE.notACheckout);
  if (status.stdout.trim() !== '') return refuse(deps, 'dirty', LINE.dirty);
  return { next: sha };
}

/** The runs of a commit, counted. */
type Runs = { total: number; unfinished: number; unsuccessful: number };

/**
 * What `gh run list --json status,conclusion` printed, as counts. Undefined for anything that is
 * not a list of runs with a status each: the answer of a program is never trusted to be well-formed.
 */
function runsOf(output: string): Runs | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const runs: Runs = { total: parsed.length, unfinished: 0, unsuccessful: 0 };
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const { status, conclusion } = entry as { status?: unknown; conclusion?: unknown };
    if (typeof status !== 'string') return undefined;
    if (status !== 'completed') runs.unfinished += 1;
    else if (conclusion !== 'success') runs.unsuccessful += 1;
  }
  return runs;
}

/** Why the runs of a commit do not allow a deploy; nothing when there is one and all succeeded. */
function ciProblem(runs: Runs | undefined): string | undefined {
  if (runs === undefined) return LINE.ciUnread;
  if (runs.total === 0) return LINE.ciNone;
  if (runs.unsuccessful > 0 && runs.unfinished > 0) {
    return LINE.ciMixed(runs.total, runs.unsuccessful, runs.unfinished);
  }
  if (runs.unsuccessful > 0) return LINE.ciFailed(runs.total, runs.unsuccessful);
  if (runs.unfinished > 0) return LINE.ciRunning(runs.total, runs.unfinished);
  return undefined;
}

/**
 * Step 2: the commit passed its checks on GitHub. Only `ciCheck: false` leaves the question out;
 * a caller that says nothing about it has not asked for less.
 */
async function testedStep(deps: DeployDeps, sha: string): Promise<Step<undefined>> {
  if (deps.ciCheck === false) {
    deps.say(LINE.ciSkipped);
    return GO;
  }
  deps.say(LINE.ci(short(sha)));
  const args = ['run', 'list', '--commit', sha, '--json', 'status,conclusion'];
  const answer = await deps.run('gh', args, { cwd: deps.checkout });
  if (answer.code !== 0) return refuse(deps, 'ci', LINE.ciNotAsked(answer.code));
  const problem = ciProblem(runsOf(answer.stdout));
  return problem === undefined ? GO : refuse(deps, 'ci', problem);
}

/** Phases in which a session is at work: a deploy would cut it off. */
const AT_WORK = ['queued', 'starting', 'running', 'waiting_approval'] as const;

/**
 * Step 3: no session is at work, and the state file is one a daemon can start from. Only
 * `force: true` lets a deploy cut sessions off.
 */
function idleStep(deps: DeployDeps): Step<Layout> {
  deps.say(LINE.idle);
  const layout = layoutOf(deps.home);
  let busy = 0;
  try {
    const { sessions } = inspectStateFile(layout.stateFile);
    for (const phase of AT_WORK) busy += sessions[phase] ?? 0;
  } catch {
    return refuse(deps, 'state', LINE.state);
  }
  if (busy > 0 && deps.force !== true) return refuse(deps, 'busy', LINE.busy(busy));
  if (busy > 0) deps.say(LINE.forced(busy));
  return { next: layout };
}

/** The release the deploy makes current. */
type NewRelease = { sha: string; dir: string; version: string };

/**
 * Whether the final name of a release is taken by what `current` leads to. What sits at that
 * name is no release of the commit (that was asked first), and it still cannot go: nothing the
 * running bridge runs from is touched before the service is stopped.
 */
function inUse(layout: Layout, dir: string): boolean {
  return exists(dir) && sameEntry(dir, layout.current);
}

/**
 * Builds the release of a commit under another name and moves it to `dir` once the `RELEASE`
 * file is written. Paths given to `git` and `tar` are made here from the home directory and the
 * commit id; none is taken from what a program printed.
 * @returns What failed, for the line that says so; nothing when the release is in place.
 */
async function assemble(
  deps: DeployDeps,
  layout: Layout,
  sha: string,
  dir: string,
): Promise<string | undefined> {
  const building = `${dir}${BUILDING}`;
  const archive = `${dir}${ARCHIVE}`;
  // Asked first, so that no build is made that could not be moved into its place.
  if (inUse(layout, dir)) return LINE.placeInUse;
  // What an attempt that was cut off left under these names.
  rmSync(building, { recursive: true, force: true });
  rmSync(archive, { recursive: true, force: true });

  const packed = await deps.run('git', ['archive', '--format=tar', `--output=${archive}`, sha], {
    cwd: deps.checkout,
  });
  if (packed.code !== 0) return LINE.exited('git archive', packed.code);
  mkdirSync(building, { mode: 0o700 });
  const unpacked = await deps.run('tar', ['-xf', archive, '-C', building], { cwd: building });
  if (unpacked.code !== 0) return LINE.exited('tar', unpacked.code);
  rmSync(archive, { force: true });
  const installed = await deps.run('npm', ['ci', '--omit=dev'], { cwd: building });
  if (installed.code !== 0) return LINE.exited('npm ci', installed.code);
  writeRelease(building, { sha, createdAt: new Date(deps.now()).toISOString() });

  // Complete. What still sits at the final name is no release of the commit and makes room.
  if (inUse(layout, dir)) return LINE.placeInUse;
  if (exists(dir)) discard(dir);
  renameSync(building, dir);
  return undefined;
}

/** Removes the directories a recursive `mkdir` made, the deepest first, as far as they are empty. */
function unmake(first: string | undefined, deepest: string): void {
  if (first === undefined) return;
  for (let dir = deepest; dir === first || dir.startsWith(`${first}/`); dir = dirname(dir)) {
    rmdirSync(dir);
  }
}

/**
 * Step 4: the release of the commit, complete, at `<installDir>/releases/<sha>`.
 *
 * Guarantees: a release that is there with a `RELEASE` file naming the commit is not touched.
 * When the build fails nothing of it is left, also no directory that was made to hold it.
 */
async function releaseStep(deps: DeployDeps, layout: Layout, sha: string): Promise<Step<NewRelease>> {
  const dir = join(layout.releases, sha);
  if (readRelease(dir)?.sha === sha) {
    deps.say(LINE.reuse(short(sha)));
    return { next: { sha, dir, version: bridgeVersion(dir) } };
  }
  deps.say(LINE.build(short(sha)));
  let made: string | undefined;
  let problem: string | undefined;
  try {
    made = mkdirSync(layout.releases, { recursive: true, mode: 0o700 });
    problem = await assemble(deps, layout, sha, dir);
  } catch (error) {
    problem = nameOf(error);
  }
  if (problem === undefined) return { next: { sha, dir, version: bridgeVersion(dir) } };

  for (const remove of [
    () => rmSync(`${dir}${BUILDING}`, { recursive: true, force: true }),
    () => rmSync(`${dir}${ARCHIVE}`, { recursive: true, force: true }),
    () => unmake(made, layout.releases),
  ]) {
    try {
      remove();
    } catch {
      // What cannot be removed now is a left-over the next deploy removes.
    }
  }
  quiet(deps)(LINE.notBuilt(problem));
  return { result: FAILED_RELEASE };
}

/** Step 5: the new release's own `doctor` finds this machine fit for it. */
async function fitStep(deps: DeployDeps, release: NewRelease): Promise<Step<undefined>> {
  deps.say(LINE.doctor);
  const cli = join(release.dir, 'src', 'cli.ts');
  const report = await deps.run(deps.node, [cli, 'doctor'], { cwd: release.dir });
  if (report.code === 0) return GO;
  // Both streams are its output: a doctor that could not even start says why on the second.
  for (const line of [...linesOf(report.stdout), ...linesOf(report.stderr)]) deps.say(line);
  return refuse(deps, 'doctor', LINE.doctorFailed(report.code));
}

// ----------------------------------------------------------------------------- steps 6 to 8

/** What `current` led to before the deploy. */
type Previous = {
  /** The text of the link, which the way back writes again as it was. */
  target: string;
  /** The directory the link led to, with every link resolved. */
  dir: string;
  /** The version that directory gives itself: what the way back waits for. */
  version: string;
};

/**
 * What the deploy has done to the machine from step 6 on, as far as the way back needs it.
 *
 * A mark that stands for a change (`stopped`, `switched`, `started`) is set before the change is
 * begun, so the record never says less than what may have happened. `state` stands for a safety
 * net and is set once the copy is whole, so the record never promises a copy that is not there.
 */
type Progress = {
  /** The new release: built, complete and fit for this machine. */
  release: NewRelease;
  /** What `current` led to. Absent: there is no release to go back to. */
  previous: Previous | undefined;
  /** Whether the service was loaded when the deploy came to step 6. Absent until that was asked. */
  loaded: boolean | undefined;
  /** `service.stop` was asked for. */
  stopped: boolean;
  /** `copied`: the state file is kept in `STATE_BACKUP`. `absent`: there was none to keep. */
  state: 'untouched' | 'copied' | 'absent';
  /** `current` was pointed at the new release, or that was begun. */
  switched: boolean;
  /** `service.start` was asked for: the new release may have run and written state. */
  started: boolean;
};

/**
 * What `current` leads to before the deploy touches it.
 * @returns The release to go back to; nothing when there is no `current` or it is a link that
 *   leads to no directory; `'foreign'` when it is something other than a link, which no deploy
 *   made and none replaces.
 */
function currentOf(layout: Layout): Previous | 'foreign' | undefined {
  const entry = lstatSync(layout.current, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!entry.isSymbolicLink()) return 'foreign';
  const target = readlinkSync(layout.current);
  try {
    const dir = realpathSync(layout.current);
    return statSync(dir).isDirectory() ? { target, dir, version: bridgeVersion(dir) } : undefined;
  } catch {
    return undefined;
  }
}

/** Points `current` at `target` in one step: a link under another name, renamed over it. */
function pointCurrent(layout: Layout, target: string): void {
  const next = join(dirname(layout.current), NEXT_LINK);
  rmSync(next, { force: true });
  symlinkSync(target, next);
  try {
    renameSync(next, layout.current);
  } catch (error) {
    removeQuietly(next);
    throw error;
  }
}

/**
 * Gives `current` the text it had before the deploy. Where there was no release before, the
 * link this deploy made is removed. A `current` that is already as it was, or that is not this
 * deploy's link, is not touched.
 */
function restoreCurrent(layout: Layout, release: NewRelease, previous: Previous | undefined): void {
  const entry = lstatSync(layout.current, { throwIfNoEntry: false });
  const text = entry?.isSymbolicLink() ? readlinkSync(layout.current) : undefined;
  if (previous !== undefined) {
    if (text !== previous.target) pointCurrent(layout, previous.target);
  } else if (text === linkTo(release.sha)) {
    rmSync(layout.current, { force: true });
  }
}

/** Copies a file of the state directory as a whole: under another name, then renamed. Owner only. */
function copyWhole(from: string, to: string, partial: string): void {
  try {
    copyFileSync(from, partial);
    chmodSync(partial, 0o600);
    renameSync(partial, to);
  } catch (error) {
    removeQuietly(partial);
    throw error;
  }
}

/**
 * Keeps the state file as it is now in `STATE_BACKUP`, replacing an older copy.
 *
 * Without a state file there is nothing to keep. An older copy is removed then, so that the
 * copy, where there is one, is always the state before the last deploy and never an earlier one.
 */
function keepState(layout: Layout): 'copied' | 'absent' {
  try {
    copyWhole(layout.stateFile, layout.stateBackup, `${layout.stateBackup}.tmp`);
    return 'copied';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || exists(layout.stateFile)) throw error;
    rmSync(layout.stateBackup, { force: true });
    return 'absent';
  }
}

/** Puts the state file back as `keepState` found it: the copy, or no file at all. */
function restoreState(layout: Layout, kept: 'copied' | 'absent'): void {
  if (kept === 'absent') rmSync(layout.stateFile, { force: true });
  else copyWhole(layout.stateBackup, layout.stateFile, `${layout.stateFile}.restoring`);
}

/**
 * Whether the health file shows the daemon of `version` connected, and its process exists. Only
 * a plain yes says that a process exists.
 */
function isUp(deps: DeployDeps, layout: Layout, version: string): boolean {
  const health = readHealth(layout.healthFile);
  return (
    health !== undefined &&
    health.version === version &&
    health.state === 'connected' &&
    deps.isAlive(health.pid) === true
  );
}

/**
 * Reads the health file every `HEALTH_POLL_MS` until it shows `version` up, for
 * `HEALTH_TIMEOUT_MS` at most. The number of looks is bounded as well, so the wait also ends
 * where the clock does not move.
 */
async function comesUp(deps: DeployDeps, layout: Layout, version: string): Promise<boolean> {
  const deadline = deps.now() + HEALTH_TIMEOUT_MS;
  for (let naps = Math.ceil(HEALTH_TIMEOUT_MS / HEALTH_POLL_MS); ; naps -= 1) {
    if (isUp(deps, layout, version)) return true;
    if (naps <= 0 || deps.now() >= deadline) return false;
    await deps.sleep(HEALTH_POLL_MS);
  }
}

/** How steps 6 to 8 ended, when nothing threw. */
type Switched = { up: true; started: boolean } | { up: false; why: string };

/**
 * Steps 6 to 8: stop, switch, start and wait. `progress` says at every moment how far it came,
 * also when something it calls throws.
 */
async function switchOver(deps: DeployDeps, layout: Layout, progress: Progress): Promise<Switched> {
  const { release } = progress;
  const service = deps.service;

  // Asked before anything is changed: what there is to go back to, and whether a service runs it.
  // "Loaded" is all a service tells, so one that is installed and was stopped by hand counts as
  // not installed: this deploy has nothing to stop and starts nothing.
  const current = currentOf(layout);
  if (current === 'foreign') return { up: false, why: LINE.foreignCurrent };
  progress.previous = current;
  const loaded: unknown = service === undefined ? false : await service.loaded();
  // An answer that is neither yes nor no is no answer. Taken for "not loaded", it would switch
  // the release under a daemon that runs and never start it again.
  if (typeof loaded !== 'boolean') throw new TypeError('the service did not say whether it is loaded');
  progress.loaded = loaded;

  if (service !== undefined && progress.loaded) {
    deps.say(LINE.stop);
    progress.stopped = true;
    await service.stop();
  }

  deps.say(LINE.switch);
  progress.state = keepState(layout);
  progress.switched = true;
  pointCurrent(layout, linkTo(release.sha));

  if (service === undefined || !progress.loaded) return { up: true, started: false };
  deps.say(LINE.start);
  progress.started = true;
  try {
    await service.start();
  } catch (error) {
    return { up: false, why: LINE.wouldNotStart(nameOf(error)) };
  }
  if (await comesUp(deps, layout, release.version)) return { up: true, started: true };
  return { up: false, why: LINE.neverUp };
}

// ----------------------------------------------------------------------------- step 9

/** How often the way back asks the service to start before it gives up. */
const START_TRIES = 2;

/**
 * Asks the service to start, again when a try throws: a single refusal must not leave a machine
 * that had a running bridge without one.
 * @returns Whether a try went through.
 */
async function startAgain(
  deps: DeployDeps,
  service: NonNullable<DeployDeps['service']>,
  say: (line: string) => void,
): Promise<boolean> {
  for (let attempt = 1; attempt <= START_TRIES; attempt += 1) {
    try {
      await service.start();
      return true;
    } catch (error) {
      say(LINE.notStarted(nameOf(error)));
    }
    if (attempt === START_TRIES) break;
    try {
      await deps.sleep(HEALTH_POLL_MS);
    } catch {
      // The next try does not depend on the pause.
    }
  }
  return false;
}

/**
 * Step 9, and the one way out of everything from step 6 on that is not `deployed`: brings the
 * machine back from whatever `progress` says was done.
 *
 * Guarantees:
 * - Only what the record names is undone, in the order of step 9, and each part is tried
 *   whether or not the part before it worked.
 * - The state file is put back only when the new release was started: until then nothing has
 *   written it, and it is what the copy holds.
 * - `current` gets the text it had. Where there was no release before, the link this deploy
 *   made is removed and the service is left as the deploy left it: stopped, when it was stopped.
 * - Where there is a release to go back to and the service was loaded at the beginning, the
 *   service is started, with `START_TRIES` tries, and `healthy` says whether that release came
 *   up. Where the service was not this deploy's to start, `healthy` says whether the release is
 *   up as things are.
 * - It never rejects, and it does not depend on the terminal.
 */
async function goBack(
  deps: DeployDeps,
  layout: Layout,
  progress: Progress,
  why: string,
): Promise<DeployResult> {
  const say = quiet(deps);
  const { release, previous } = progress;
  const service = deps.service;
  say(why);

  if (progress.started && service !== undefined) {
    // Nothing of the new release should run while the files are put back.
    try {
      await service.stop();
    } catch (error) {
      say(LINE.notStopped(nameOf(error)));
    }
  }
  if (progress.started && progress.state !== 'untouched') {
    try {
      restoreState(layout, progress.state);
    } catch (error) {
      say(LINE.stateNotRestored(nameOf(error)));
      // The copy stays where it was made, for the owner to put back by hand.
      if (existsSync(layout.stateBackup)) say(LINE.stateCopyKept);
    }
  }
  if (progress.switched) {
    try {
      restoreCurrent(layout, release, previous);
    } catch (error) {
      say(LINE.linkNotRestored(nameOf(error)));
    }
  }

  if (previous === undefined) {
    if (progress.stopped) say(LINE.nothingBeforeStopped);
    else say(progress.switched ? LINE.nothingBefore : LINE.nothingChanged);
    return { outcome: 'failed', reason: 'unhealthy' };
  }

  let healthy = false;
  try {
    if (progress.loaded === true && service !== undefined) {
      healthy = (await startAgain(deps, service, say)) && (await comesUp(deps, layout, previous.version));
    } else {
      healthy = isUp(deps, layout, previous.version);
    }
  } catch {
    // The clock or the process table could not be asked: nothing says that the release is up.
    healthy = false;
  }
  say(healthy ? LINE.backUp(previous.version) : LINE.backDown(previous.version));
  // `sha` names the commit this deploy was for, as it does in `deployed`.
  return { outcome: 'rolled_back', sha: release.sha, healthy };
}

// ----------------------------------------------------------------------------- step 10

/**
 * Step 10: removes releases until `RELEASES_KEPT` are left, the oldest first by the time their
 * `RELEASE` file names, and what unfinished builds and removals left behind.
 *
 * Guarantees: the new release and the one `current` led to before are never removed; an entry
 * of `releases/` that is neither called by a commit id nor a left-over is not touched; a failure
 * is said and never thrown.
 */
function tidy(say: (line: string) => void, layout: Layout, progress: Progress): void {
  say(LINE.tidy);
  const { release, previous } = progress;
  let failed = 0;
  try {
    const complete: { name: string; madeAt: number }[] = [];
    const doomed: string[] = [];
    let kept = 0;
    for (const name of readdirSync(layout.releases)) {
      const dir = join(layout.releases, name);
      const made = isCommitId(name) ? readRelease(dir) : undefined;
      const isRelease = made?.sha === name;
      if (name === release.sha || (previous !== undefined && sameEntry(dir, previous.dir))) {
        if (isRelease) kept += 1;
      } else if (isRelease) {
        // A time that cannot be read is the oldest: such a release is the first to go.
        const madeAt = Date.parse(made.createdAt);
        complete.push({ name, madeAt: Number.isNaN(madeAt) ? Number.NEGATIVE_INFINITY : madeAt });
      } else if (isCommitId(name) || LEFT_OVER.test(name)) {
        doomed.push(name);
      }
    }
    complete.sort((a, b) => a.madeAt - b.madeAt || (a.name < b.name ? -1 : 1));
    const surplus = Math.max(0, kept + complete.length - RELEASES_KEPT);
    for (const name of [...doomed, ...complete.slice(0, surplus).map((entry) => entry.name)]) {
      try {
        discard(join(layout.releases, name));
      } catch {
        failed += 1;
      }
    }
  } catch (error) {
    say(LINE.notTidied(nameOf(error)));
    return;
  }
  if (failed > 0) say(LINE.someNotTidied(failed));
}

// ----------------------------------------------------------------------------- deploy

/** Deploy the commit of the working copy. See the header. */
export async function deploy(deps: DeployDeps): Promise<DeployResult> {
  const commit = await attempt(deps, refused('not_a_checkout'), () => commitStep(deps));
  if ('result' in commit) return commit.result;
  const sha = commit.next;

  const tested = await attempt(deps, refused('ci'), () => testedStep(deps, sha));
  if ('result' in tested) return tested.result;

  const idle = await attempt(deps, refused('state'), () => idleStep(deps));
  if ('result' in idle) return idle.result;
  const layout = idle.next;

  const built = await attempt(deps, FAILED_RELEASE, () => releaseStep(deps, layout, sha));
  if ('result' in built) return built.result;
  const release = built.next;

  const fit = await attempt(deps, refused('doctor'), () => fitStep(deps, release));
  if ('result' in fit) return fit.result;

  // From here on the running bridge is touched, and every way out but `deployed` is `goBack`.
  const progress: Progress = {
    release,
    previous: undefined,
    loaded: undefined,
    stopped: false,
    state: 'untouched',
    switched: false,
    started: false,
  };
  let switched: Switched;
  try {
    switched = await switchOver(deps, layout, progress);
  } catch (error) {
    switched = { up: false, why: LINE.threw(nameOf(error)) };
  }
  if (!switched.up) return goBack(deps, layout, progress, switched.why);

  // Deployed. Nothing below changes that, whatever fails.
  const say = quiet(deps);
  tidy(say, layout, progress);
  say(LINE.deployed(release.version));
  if (!switched.started) {
    say(LINE.noService);
    say(LINE.installService);
  }
  return { outcome: 'deployed', sha, version: release.version, started: switched.started };
}
