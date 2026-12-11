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
 * 2. **Tested.** The commit's runs on GitHub are asked for. There must be at least one, and
 *    every one must be completed with the conclusion `success`; otherwise `refused: ci`, with a
 *    line that says what was found (none, still running, failed, or that GitHub could not be
 *    asked). There are two ways to ask, and what either answers is judged by that one rule.
 *    The first is `gh` (`gh run list --commit <sha> --json status,conclusion`, in the working
 *    copy). A `gh` that is there and fails (one that is not logged in, say) is an answer: the
 *    deploy is refused with its exit code, and the second way is not taken. Only where `gh` is
 *    not there, which a runner says with 127 for a program it could not start, a line says so
 *    and the public API of GitHub is asked, without credentials (`deps.checks`,
 *    `adapters/github-checks.ts`), about the repository that the remote `origin` of the working
 *    copy names (`git remote get-url origin`). That way says nothing where no repository on
 *    github.com is read from the address of the remote (there is no such remote, it is on
 *    another host, or its address has another form than the two the adapter reads: the line
 *    says that none was read, not where the repository is), the repository is not public, the
 *    network is away or the API has answered too many requests. Where neither way can say, the
 *    deploy is refused, and its line says what was tried, `gh` and the API, and names both
 *    ways out: to install `gh` and log in, or `--no-ci-check`. Only `ciCheck: false` leaves
 *    this step out: any other value, or none, asks.
 * 3. **Idle.** The state file must hold no session that is at work (`inspectStateFile`: phases
 *    `queued`, `starting`, `running`, `waiting_approval`); otherwise `refused: busy` with their
 *    number. Only `force: true` lets the deploy go on and cut them off: any other value, or
 *    none, refuses. A state file the daemon could not start from: `refused: state`, also with
 *    `force`.
 *    Then the way back is looked at, where `config.json` holds the sections of both chat
 *    services (`chatServicesOfFile`): the release `current` leads to has to be one that reads
 *    such a file (`readsBothChatServices` of `release.ts`). A release from before a machine
 *    could have both refuses the file, and a deploy that went back to it would leave a daemon
 *    that cannot start. Where `current` leads to such a release the outcome is `refused:
 *    way_back`, with `force` as without, in two lines: what is wrong, with the version of that
 *    release, and the way on (take the section of one chat service out, deploy, put it back,
 *    `service restart`). A machine without a current release has nothing to go back to and is
 *    not refused. On a machine whose `config.json` holds the section of one chat service, or
 *    of none, or cannot be read, nothing is asked: the file is looked at for its sections, and
 *    for nothing else.
 * 4. **Release.** `<installDir>/releases/<sha>`. One that is there with a `RELEASE` file naming
 *    this commit is used as it is. Otherwise it is built beside its final name and moved there
 *    only when complete: the commit's files (`git archive`, unpacked with `tar`), then
 *    `npm ci --omit=dev --ignore-scripts` inside it, then the `RELEASE` file (`writeRelease`).
 *    The packages are installed the way the checks on GitHub install them, so the release holds
 *    what was tested, and no install script of a package runs on this machine. When a step
 *    fails, what was built is removed and the outcome is `failed: release`.
 * 5. **Fit for this machine.** The new release's own `doctor` is run with this machine's
 *    configuration, in the form that asks only whether the machine fits the release
 *    (`<node> <release>/src/cli.ts doctor --fit`). That form leaves out the checks of the daemon
 *    that runs now, so a daemon that exits at every start does not stand in the way of the
 *    commit that mends it. It must exit with 0; otherwise its output is shown and the outcome
 *    is `refused: doctor`. The release stays where it is.
 * 6. **Stop.** When the service is loaded, the sessions are looked at a second time, as in
 *    step 3 and with its refusals: a release takes a minute to build, and a session can begin
 *    meanwhile. Then `deps.hold()` is called and the service is stopped (`service.stop`), which
 *    lets the daemon finish in order. From here on nothing runs until step 8.
 * 7. **Switch.** The state file is copied to `state.json.before-deploy` (replacing an older
 *    copy), and `current` is pointed at the new release in one step (a link under another name,
 *    renamed over it). The link holds the relative path `releases/<sha>`. Without a state file
 *    there is nothing to copy, and an older copy is removed: a copy that is there always holds
 *    the state before the last deploy that came this far.
 * 8. **Start and wait.** `service.start`, then the health file is read every `HEALTH_POLL_MS`
 *    until it names the new version (`bridgeVersion` of the release), the state `connected` and
 *    a process that exists. That is `deployed`.
 * 9. **Back.** When that has not happened after `HEALTH_TIMEOUT_MS`, or the service would not
 *    start: stop the service, put the copy of the state file back, point `current` at the
 *    release it pointed at before, start the service, and wait the same way for that version.
 *    Where the wait ran out and the health file of the new version says of each chat service of
 *    the machine what the daemon says of it (`Health.services`, which a daemon of several chat
 *    services writes), one line names, before the line that says that the deploy goes back,
 *    each chat service the file does not say is connected: by its name, with what the file says
 *    of it (it starts, is disconnected, stops or failed) and, beside a failure, the word of the
 *    reason where that is small letters and underscores alone. The daemon of a machine of one
 *    chat service writes no such member, and no such line is said there.
 *    The outcome is `rolled_back`: `sha` is the commit the deploy was for, as in `deployed`, and
 *    `healthy` says whether the old release came up. When there was no release before, there is
 *    nothing to go back to: the service is stopped, the link is removed, the state file is put
 *    back, and the outcome is `failed: unhealthy`.
 * 10. **Tidy.** After `deployed`, releases are removed until `RELEASES_KEPT` are left: never
 *    the new one or the one before it, oldest first. How old a release is, its `RELEASE` file
 *    says (`createdAt`), not the age of its directory; one whose time cannot be read is the
 *    oldest. Directories left over from a build that did not finish are removed too. A failure
 *    here is said and changes nothing about the outcome.
 *
 * A machine on which no service is loaded is one of two. `deps.service` is absent: no service is
 * installed. Or the service is there and says that it is not loaded: it is installed and was
 * stopped by hand (`service stop`). The caller tells the two apart the way `doctor` does, by the
 * definition of the service: it hands the deploy a service only where one is installed. On both
 * machines nothing is stopped, started or waited for (steps 6 and 8 are left out, and step 9 has
 * no service to stop or start), and the outcome is `deployed` with `started: false`. The last
 * two lines tell them apart: without a service they say to run `service install`, and for a
 * service that is not loaded they say that it is stopped and that `service start` starts it.
 *
 * From step 6 on, every way out but `deployed` and a refusal of the second look at the sessions
 * is the way back of step 9, whatever the cause, and has one of its two outcomes: `rolled_back`
 * when `current` led to a release before the deploy, `failed: unhealthy` when it did not, also
 * where the health of no daemon was asked about. Only what was done is undone. So where
 * `current` led to a release, a service that cannot say whether it is loaded ends the deploy as
 * `rolled_back` with nothing changed and nothing started, and a state file that cannot be
 * copied as `rolled_back` with the service, if it was stopped, started again; in both,
 * `healthy` says whether that release is up at the end. A `current` that is something other
 * than a link was made by no deploy and is replaced by none: it ends the deploy as `failed:
 * unhealthy`, with nothing changed and the service not asked.
 *
 * A stop that fails can have begun all the same: the service may be on its way out, with a
 * daemon that still runs and can still write its state. What is put back meanwhile can be
 * written over, and a start that comes meanwhile only waits until the service is gone before
 * it loads it (`service-launchd.ts`, `service-systemd.ts`). So the way back asks the service to
 * stop again, where the stop of step 6 failed and where its own stop fails, before it puts
 * anything back or starts the service.
 *
 * A start that fails is said with the name of its error. Where the service has words of its own
 * for the failure (`service.startFailure`: the service manager kept the service loaded without
 * running it for as long as the start waited), the deploy says those lines, which are the ones
 * `service start` says for it: in step 8 before the line that says the deploy goes back, and on
 * the way back in place of the line that names the error.
 *
 * # Rules
 *
 * - Before the service is stopped (before step 7, where nothing is stopped) nothing of the
 *   running bridge is touched: a refusal or a failure up to there leaves the machine exactly as
 *   it was, apart from a complete release directory.
 * - From step 6 on, every way out leaves the service started when it was loaded at the
 *   beginning and there is a release to run, also when a step throws: the deploy then goes
 *   back as in step 9.
 * - From the moment the service is about to be stopped until `deploy` resolves, nothing may cut
 *   the deploy off: what it leaves half done, nobody finishes. `deps.hold()` is called once,
 *   right before the stop, and what it returned is called once on every way out after that,
 *   also when a step throws. Where nothing is stopped (no service, a service that is not
 *   loaded, a deploy that ends before the stop), `hold` is not called at all. Without a hold
 *   (`hold` throws, or returns no function) the service is not stopped: the deploy goes back
 *   with nothing changed.
 * - Programs are run through `deps.run` with a fixed argument list (never through a shell) and
 *   with the environment the caller built: the bridge's base variables, not the environment of
 *   the terminal.
 * - No file is waited for. The state file is copied the way it is read (`readRegularFile`):
 *   what stands in its place and is no regular file (a named pipe, a device, a socket) cannot
 *   be copied, and the deploy goes back as for a state file the account may not read. The copy
 *   is read the same way when it is put back: what has taken its place and is no regular file
 *   is not put back, and no line says of it that the copy is left. A copy is written whole into
 *   a file the deploy has just made beside the copy's place, and renamed into that place: what
 *   stood under the name of that file (what an earlier deploy left, a link, a named pipe) is
 *   removed and never opened.
 * - `deps.say` gets Korean lines, one per step begun and one per result, one where step 2
 *   takes its second way, and one where step 9 names the chat services that were not
 *   connected. No secret can reach them: the deploy reads no secrets file, and of
 *   `config.json` only which sections it holds. The
 *   output of `doctor` is passed on as it is, and so is what the service says about a start
 *   that failed.
 * - `deploy` never rejects.
 */

import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { ChecksAnswer } from './adapters/github-checks.ts';
import type { CommandResult } from './adapters/service-launchd.ts';
import { inspectStateFile } from './adapters/store-file.ts';
import { bridgePaths, chatServicesOfFile, readRegularFile } from './config.ts';
import { healthFile, readHealth } from './health.ts';
import { bridgeVersion, isCommitId, readRelease, readsBothChatServices, writeRelease } from './release.ts';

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
   * a code other than 0, and with 127 for a program that is not there). `cwd` is the directory
   * it runs in.
   */
  run(command: string, args: readonly string[], options?: { cwd?: string }): Promise<CommandResult>;
  /**
   * Asks GitHub itself for the runs of a commit, without `gh` and without credentials:
   * `commitRuns` of `adapters/github-checks.ts`. `remote` is the address of the remote `origin`
   * as `git` printed it. Resolves with every run of the commit, or with why there is none to
   * judge. It is called only where `gh` is not there.
   */
  checks(remote: string, sha: string): Promise<ChecksAnswer>;
  /**
   * The service of the bridge on this machine, where one is installed. Absent where none is:
   * a service that is handed in and says that it is not loaded counts as stopped by hand.
   */
  service?: {
    loaded(): Promise<boolean>;
    /** Resolves once the daemon is gone, and at once where the service is not loaded. */
    stop(): Promise<void>;
    /**
     * Loads the service, which starts the daemon. A service that is on its way out is waited
     * for and loaded once it is gone. Rejects when nothing was started.
     */
    start(): Promise<void>;
    /**
     * What the service itself says about a start that rejected with `error`: Korean lines for
     * the person, each one line without a path or a secret. Nothing where it has no words of
     * its own for the error; the deploy then names the error.
     */
    startFailure?(error: unknown): readonly string[] | undefined;
  };
  /** Whether a process with that id exists. */
  isAlive(pid: number): boolean;
  /** The time, in milliseconds. */
  now(): number;
  /** Waits that long. */
  sleep(ms: number): Promise<void>;
  /** Shows one line to the person. */
  say(line: string): void;
  /**
   * Holds back whatever could cut the deploy off from now on (a signal from the terminal), and
   * returns what lets go of it again.
   */
  hold(): () => void;
  /** Deploy although sessions are at work. Only `true` does. */
  force: boolean;
  /** Ask GitHub whether the commit passed its checks. Only `false` leaves the question out. */
  ciCheck: boolean;
};

export type DeployResult =
  | { outcome: 'deployed'; sha: string; version: string; started: boolean }
  | {
      outcome: 'refused';
      reason: 'not_a_checkout' | 'dirty' | 'ci' | 'busy' | 'state' | 'way_back' | 'doctor';
    }
  /** `sha` is the commit the deploy was for, as in `deployed`: not the release that runs again. */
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
 * thing that could not be put back or tidied. A line names commits, versions, counts, exit
 * codes, the status of an answer of GitHub, the names of errors and, of the health file, the
 * names of chat services with what the file says of each (`notConnected`). It never holds a
 * path, the output of a program or the message of an error.
 */
const LINE = {
  commit: '배포할 커밋을 확인합니다.',
  ci: (commit: string): string => `GitHub에 커밋 ${commit}의 CI 결과를 묻습니다.`,
  ciDirectly: 'gh가 없어 GitHub API에 직접 묻습니다.',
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
  ciNeither: (code: unknown, api: string): string =>
    `배포하지 않습니다: gh로 CI 결과를 물을 수 없습니다 (종료 코드 ${exitCode(code)}). ${api} gh를 설치해 로그인하거나 --no-ci-check를 붙여 배포해 주세요.`,
  apiNotGitHub: 'origin의 주소에서 github.com의 저장소를 읽지 못해 GitHub API에도 묻지 못했습니다.',
  apiUnreachable: 'GitHub API에도 연결하지 못했습니다.',
  apiNotPublic: 'GitHub API는 공개 저장소가 아니거나 없는 저장소라고 답했습니다 (HTTP 404).',
  apiRefused: (status: unknown): string =>
    `GitHub API도 CI 결과를 주지 않았습니다 (HTTP ${exitCode(status)}).`,
  apiUnread: 'GitHub API가 답한 CI 결과도 읽을 수 없습니다.',
  ciNone: '배포하지 않습니다: 이 커밋의 CI 실행이 없습니다.',
  ciRunning: (total: number, running: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${running}개가 아직 끝나지 않았습니다.`,
  ciFailed: (total: number, failed: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${failed}개가 성공하지 못했습니다.`,
  ciMixed: (total: number, failed: number, running: number): string =>
    `배포하지 않습니다: CI 실행 ${total}개 중 ${failed}개가 성공하지 못했고 ${running}개가 아직 끝나지 않았습니다.`,
  busy: (count: number): string => `배포하지 않습니다: 작업 중인 세션이 ${count}개 있습니다.`,
  state: '배포하지 않습니다: 데몬이 읽을 수 없는 상태 파일입니다.',
  noWayBack: (version: string): string =>
    `배포하지 않습니다: 지금 릴리스(${version})는 Slack과 Discord 항목이 함께 있는 config.json을 읽지 못해, 새 릴리스가 연결되지 않으면 되돌아갈 수 없습니다.`,
  wayOn:
    'config.json에서 한 서비스의 항목을 잠시 빼고 배포한 다음, 그 항목을 다시 넣고 service restart를 실행해 주세요.',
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
  stoppedService: '서비스가 멈춰 있어 데몬은 시작하지 않았습니다.',
  startService: 'service start 명령으로 서비스를 시작해 주세요.',
  notTidied: (error: string): string => `오래된 릴리스를 정리하지 못했습니다 (${error}).`,
  someNotTidied: (count: number): string => `지우지 못한 릴리스 디렉터리가 ${count}개 있습니다.`,

  notConnected: (services: readonly string[]): string =>
    `새 버전이 연결하지 못한 채팅 서비스가 있습니다. ${services.join(', ')}.`,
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

/** A text of one line: not empty, and without a character that breaks a line or acts on a terminal. */
const ONE_LINE = /^[^\p{Cc}\u2028\u2029]+$/u;

const isLine = (value: unknown): value is string => typeof value === 'string' && ONE_LINE.test(value);

/**
 * What the service itself says about a start that failed (`service.startFailure`), or no line
 * where it has no words of its own for the error. Only a list of texts of one line each is
 * taken for its words: any other answer, and a question that throws, counts as none.
 */
function ownWords(service: NonNullable<DeployDeps['service']>, error: unknown): string[] {
  try {
    const said: unknown = service.startFailure?.(error);
    const lines: readonly unknown[] = Array.isArray(said) ? said : [];
    return lines.every(isLine) ? [...lines] : [];
  } catch {
    // A service that cannot be asked has said nothing.
    return [];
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
  /** `config.json`, of which a deploy reads which sections it holds. */
  configFile: string;
};

function layoutOf(home: string): Layout {
  const { installDir, stateDir, configDir } = bridgePaths(home);
  return {
    configFile: join(configDir, 'config.json'),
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

/** Whether a regular file is at a path, also behind a link. The system is asked, and nothing is opened. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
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
 * Runs what comes before the stop: one of the steps 1 to 5, or the second look at the sessions.
 * A step in which anything throws (a program that could not be run, the file system, the
 * terminal) ends the deploy as that step's own failure: up to here nothing of the running bridge
 * has been touched, so there is nothing to go back from.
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
 * A list of runs, as counts: what either way of asking answered is counted here, and judged by
 * the one rule. Undefined for anything that is not a list of runs with a status each: an answer
 * is never trusted to be well-formed.
 */
function countRuns(listed: unknown): Runs | undefined {
  if (!Array.isArray(listed)) return undefined;
  const runs: Runs = { total: listed.length, unfinished: 0, unsuccessful: 0 };
  for (const entry of listed as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
    const { status, conclusion } = entry as { status?: unknown; conclusion?: unknown };
    if (typeof status !== 'string') return undefined;
    if (status !== 'completed') runs.unfinished += 1;
    else if (conclusion !== 'success') runs.unsuccessful += 1;
  }
  return runs;
}

/** What `gh run list --json status,conclusion` printed, as counts. Undefined for what is no JSON. */
function runsOf(output: string): Runs | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  return countRuns(parsed);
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
 * What a runner answers for a program it could not start because it is not there, as a shell
 * does. Only this answer of `gh` sends step 2 its second way.
 */
const NOT_THERE = 127;

/**
 * What the second way of step 2 came to: the runs of the commit, counted, or what it could not
 * do, as the line that names both ways out says it. An answer of another shape than the API's
 * adapter gives is one that cannot be read.
 */
function directAnswer(answer: ChecksAnswer): { runs: Runs } | { nothing: string } {
  const { ok, runs, problem, status } = answer as {
    ok?: unknown;
    runs?: unknown;
    problem?: unknown;
    status?: unknown;
  };
  if (ok === true) {
    const counted = countRuns(runs);
    return counted === undefined ? { nothing: LINE.apiUnread } : { runs: counted };
  }
  if (problem === 'not_github') return { nothing: LINE.apiNotGitHub };
  if (problem === 'unreachable') return { nothing: LINE.apiUnreachable };
  if (problem === 'refused') return { nothing: status === 404 ? LINE.apiNotPublic : LINE.apiRefused(status) };
  return { nothing: LINE.apiUnread };
}

/**
 * The second way of step 2, for a machine without `gh`: the public API of GitHub is asked about
 * the repository that the remote `origin` names. A working copy without such a remote names no
 * repository on github.com, and nothing is asked.
 * @param code What the runner answered for `gh`: the line of a refusal says what was tried.
 */
async function askedDirectly(deps: DeployDeps, sha: string, code: unknown): Promise<Step<undefined>> {
  deps.say(LINE.ciDirectly);
  const origin = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: deps.checkout });
  const said = directAnswer(
    origin.code === 0 ? await deps.checks(origin.stdout.trim(), sha) : { ok: false, problem: 'not_github' },
  );
  if ('nothing' in said) return refuse(deps, 'ci', LINE.ciNeither(code, said.nothing));
  const problem = ciProblem(said.runs);
  return problem === undefined ? GO : refuse(deps, 'ci', problem);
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
  if (answer.code === NOT_THERE) return askedDirectly(deps, sha, answer.code);
  if (answer.code !== 0) return refuse(deps, 'ci', LINE.ciNotAsked(answer.code));
  const problem = ciProblem(runsOf(answer.stdout));
  return problem === undefined ? GO : refuse(deps, 'ci', problem);
}

/** Phases in which a session is at work: a deploy would cut it off. */
const AT_WORK = ['queued', 'starting', 'running', 'waiting_approval'] as const;

/**
 * A look at the sessions: none is at work, and the state file is one a daemon can start from.
 * Only `force: true` lets a deploy cut sessions off. A line then says how many, once for each
 * number: a second look that finds what the first one said adds nothing.
 * @param said How many sessions the look before found at work; nothing for the first look.
 * @returns How many sessions are at work, which this deploy cuts off.
 */
function idleLook(deps: DeployDeps, layout: Layout, said?: number): Step<number> {
  let busy = 0;
  try {
    const { sessions } = inspectStateFile(layout.stateFile);
    for (const phase of AT_WORK) busy += sessions[phase] ?? 0;
  } catch {
    return refuse(deps, 'state', LINE.state);
  }
  if (busy > 0 && deps.force !== true) return refuse(deps, 'busy', LINE.busy(busy));
  if (busy > 0 && busy !== said) deps.say(LINE.forced(busy));
  return { next: busy };
}

/** Step 3: the first look at the sessions. */
function idleStep(deps: DeployDeps): Step<{ layout: Layout; busy: number }> {
  deps.say(LINE.idle);
  const layout = layoutOf(deps.home);
  const look = idleLook(deps, layout);
  return 'result' in look ? look : { next: { layout, busy: look.next } };
}

/**
 * The look at the way back, behind step 3. Where `config.json` holds the sections of both chat
 * services, the release `current` leads to has to read such a file: a deploy that went back to
 * one that does not would leave the machine with a daemon that cannot start. A machine without
 * a current release has nothing to go back to. Where the file holds the section of one chat
 * service or of none, nothing is asked, and nothing but the file is looked at.
 */
function wayBackStep(deps: DeployDeps, layout: Layout): Step<undefined> {
  if (chatServicesOfFile(layout.configFile).length < 2) return GO;
  const current = currentOf(layout);
  if (current === undefined || current === 'foreign' || readsBothChatServices(current.dir)) return GO;
  quiet(deps)(LINE.noWayBack(current.version));
  return refuse(deps, 'way_back', LINE.wayOn);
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
  // As the checks on GitHub install them: the packages of the lock file, and none of their scripts.
  const installed = await deps.run('npm', ['ci', '--omit=dev', '--ignore-scripts'], { cwd: building });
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

/**
 * Step 5: the new release's own `doctor` finds this machine fit for it. It is asked with
 * `--fit`, which leaves out the daemon that runs now: what is wrong with that one is no reason
 * to keep it.
 */
async function fitStep(deps: DeployDeps, release: NewRelease): Promise<Step<undefined>> {
  deps.say(LINE.doctor);
  const cli = join(release.dir, 'src', 'cli.ts');
  const report = await deps.run(deps.node, [cli, 'doctor', '--fit'], { cwd: release.dir });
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
 * What the deploy has done to the machine from step 6 on, as far as the way back and the end of
 * the deploy need it.
 *
 * A mark that stands for a change (`stopped`, `switched`, `started`) is set before the change is
 * begun, so the record never says less than what may have happened. `state` stands for a safety
 * net and is set once the copy is whole, so the record never promises a copy that is not there.
 * `atRest` is set once the stop has come through, so the record never takes a service for
 * stopped that may still be on its way out.
 */
type Progress = {
  /** The new release: built, complete and fit for this machine. */
  release: NewRelease;
  /** What `current` led to. Absent: there is no release to go back to. */
  previous: Previous | undefined;
  /** Whether the service was loaded when the deploy came to step 6. Absent until that was asked. */
  loaded: boolean | undefined;
  /** What `deps.hold` returned, until it has been called. Absent: nothing holds the deploy. */
  held: (() => void) | undefined;
  /** `service.stop` was asked for. */
  stopped: boolean;
  /** The stop of step 6 has come through: the daemon is gone. */
  atRest: boolean;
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

/**
 * Copies a file of the state directory as a whole, for the owner only: written under another
 * name, then renamed.
 *
 * Neither end is waited for. The file is read as the bridge reads its files (`readRegularFile`):
 * what stands in its place and is no regular file cannot be read, and nothing is read from it.
 * The copy is written into a file this call has made: what stood under the other name (what a
 * deploy that was cut off left, a link, a named pipe) is removed and never opened.
 * @throws what kept the file from being read or the copy from being made; nothing this call
 *   made is left under the other name then.
 */
function copyWhole(from: string, to: string, partial: string): void {
  try {
    const text = readRegularFile(from);
    rmSync(partial, { force: true });
    // Created exclusively: never written through a link or into what somebody else made.
    const fd = openSync(partial, 'wx', 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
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

/** How a line names each chat service a health file can speak of. Any other is named as the file names it. */
const CHAT_SERVICE_NAMES: Readonly<Record<string, string>> = { slack: 'Slack', discord: 'Discord' };

/** What a health file says of a chat service that is not connected, as a line words it. */
const NOT_CONNECTED_WORDS: Readonly<Record<string, string>> = {
  starting: '시작하는 중',
  disconnected: '연결 끊김',
  stopping: '멈추는 중',
  failed: '실패',
};

/** The word of a connection for a reason, when it is one a line may show: small letters and underscores. */
const REASON_WORD = /^[a-z][a-z_]{0,39}$/;

/**
 * The chat services the daemon of `version` does not say it is connected to, where its health
 * file says of each chat service what the daemon says of it: each by its name, with what the
 * file says of it and, beside a failure, the word of the reason where that is a plain one. None
 * where there is no such file, where it is that of another version, and where it speaks of no
 * chat service by its name, as the file of a machine of one chat service does not.
 */
function notConnected(layout: Layout, version: string): string[] {
  const health = readHealth(layout.healthFile);
  if (health === undefined || health.version !== version || health.services === undefined) return [];
  return Object.entries(health.services).flatMap(([name, { state, why }]) => {
    if (state === 'connected' || !Object.hasOwn(NOT_CONNECTED_WORDS, state)) return [];
    const reason = why?.kind === 'ended' || why?.kind === 'refused' ? why.reason : '';
    const named = state === 'failed' && REASON_WORD.test(reason) ? ` (${reason})` : '';
    const service = Object.hasOwn(CHAT_SERVICE_NAMES, name) ? CHAT_SERVICE_NAMES[name] : name;
    return [`${service}: ${NOT_CONNECTED_WORDS[state]}${named}`];
  });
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

/**
 * Has the caller hold back what could cut the deploy off, and gives what lets go of it again.
 * Only a function does that: after any other answer nothing says that the deploy is held, and
 * the service is not stopped.
 */
function holdOf(deps: DeployDeps): () => void {
  const held: unknown = deps.hold();
  if (typeof held !== 'function') throw new TypeError('the caller gave nothing that lets go of the hold');
  return held as () => void;
}

/**
 * Lets go of what `deps.hold` holds back, once: the deploy is over. What the caller's function
 * throws changes nothing about a result that stands.
 */
function letGo(progress: Progress): void {
  const held = progress.held;
  progress.held = undefined;
  if (held === undefined) return;
  try {
    held();
  } catch {
    // Whoever holds the deploy lets go of it at the latest when the process ends.
  }
}

/**
 * How steps 6 to 8 ended, when nothing threw. With a `result` they ended at the second look at
 * the sessions: nothing was touched, and there is nothing to go back from. `why` is what the
 * way back says first; its last line says why the deploy goes back.
 */
type Switched =
  | { up: true; started: boolean }
  | { up: false; why: readonly string[] }
  | { result: DeployResult };

/**
 * Steps 6 to 8: stop, switch, start and wait. `progress` says at every moment how far it came,
 * also when something it calls throws.
 * @param busy How many sessions step 3 found at work.
 */
async function switchOver(
  deps: DeployDeps,
  layout: Layout,
  progress: Progress,
  busy: number,
): Promise<Switched> {
  const { release } = progress;
  const service = deps.service;

  // Asked before anything is changed: what there is to go back to, and whether a service runs it.
  // A service that is not loaded was stopped by hand: this deploy has nothing to stop and starts
  // nothing, as on a machine without a service.
  const current = currentOf(layout);
  if (current === 'foreign') return { up: false, why: [LINE.foreignCurrent] };
  progress.previous = current;
  const loaded: unknown = service === undefined ? false : await service.loaded();
  // An answer that is neither yes nor no is no answer. Taken for "not loaded", it would switch
  // the release under a daemon that runs and never start it again.
  if (typeof loaded !== 'boolean') throw new TypeError('the service did not say whether it is loaded');
  progress.loaded = loaded;

  if (service !== undefined && progress.loaded) {
    // The release took its time to build, and a session can have begun meanwhile. The look comes
    // as late as it can: after it, only the hold stands between the deploy and the stop.
    const idle = await attempt(deps, refused('state'), () => idleLook(deps, layout, busy));
    if ('result' in idle) return idle;
    progress.held = holdOf(deps);
    deps.say(LINE.stop);
    progress.stopped = true;
    await service.stop();
    progress.atRest = true;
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
    // What the service says about the failure comes before the line that says what follows from it.
    return { up: false, why: [...ownWords(service, error), LINE.wouldNotStart(nameOf(error))] };
  }
  if (await comesUp(deps, layout, release.version)) return { up: true, started: true };
  // Which chat service kept the new version from being connected, where its health file says so.
  const apart = notConnected(layout, release.version);
  return { up: false, why: [...(apart.length === 0 ? [] : [LINE.notConnected(apart)]), LINE.neverUp] };
}

// ----------------------------------------------------------------------------- step 9

/** How often the way back asks the service to stop before it goes on without. */
const STOP_TRIES = 2;

/**
 * Asks the service to stop, again when a try throws. A stop that failed can have begun all the
 * same: the service is then on its way out, and its daemon runs until it is gone. Asked to stop
 * again, it is waited for until it is gone, so that nothing is put back under a daemon that
 * still writes and the start that follows finds a service it can load at once.
 */
async function stopAgain(
  service: NonNullable<DeployDeps['service']>,
  say: (line: string) => void,
): Promise<void> {
  for (let attempt = 1; attempt <= STOP_TRIES; attempt += 1) {
    try {
      await service.stop();
      return;
    } catch (error) {
      say(LINE.notStopped(nameOf(error)));
    }
  }
}

/** How often the way back asks the service to start before it gives up. */
const START_TRIES = 2;

/**
 * Asks the service to start, again when a try throws: a single refusal must not leave a machine
 * that had a running bridge without one. A try that failed is said in the service's own words
 * where it has any, and by the name of the error otherwise.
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
      const own = ownWords(service, error);
      for (const line of own.length > 0 ? own : [LINE.notStarted(nameOf(error))]) say(line);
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
 * Step 9, and the one way out of everything from step 6 on that is neither `deployed` nor a
 * refusal of the second look at the sessions: brings the machine back from whatever `progress`
 * says was done.
 *
 * Guarantees:
 * - Only what the record names is undone, in the order of step 9, and each part is tried
 *   whether or not the part before it worked.
 * - The service is brought to rest before anything is put back: it is asked to stop where the
 *   new release was started, and where the stop of step 6 was asked for and did not come
 *   through, with `STOP_TRIES` tries.
 * - The state file is put back only when the new release was started: until then nothing has
 *   written it, and it is what the copy holds. When it cannot be put back, one line says so,
 *   and a second one says where the copy is, as long as a regular file is there.
 * - `current` gets the text it had. Where there was no release before, the link this deploy
 *   made is removed and the service is left as the deploy left it: stopped, when it was stopped.
 * - Where there is a release to go back to and the service was loaded at the beginning, the
 *   service is started, with `START_TRIES` tries, and `healthy` says whether that release came
 *   up. Where the service was not this deploy's to start, `healthy` says whether the release is
 *   up as things are.
 * - It never rejects, and it does not depend on the terminal.
 *
 * @param why What is said first; its last line says why the deploy goes back.
 */
async function goBack(
  deps: DeployDeps,
  layout: Layout,
  progress: Progress,
  why: readonly string[],
): Promise<DeployResult> {
  const say = quiet(deps);
  const { release, previous } = progress;
  const service = deps.service;
  for (const line of why) say(line);

  // Nothing of the new release should run while the files are put back, and no stop should be
  // under way when the service is started again: one that failed can have begun all the same.
  if ((progress.started || (progress.stopped && !progress.atRest)) && service !== undefined) {
    await stopAgain(service, say);
  }
  if (progress.started && progress.state !== 'untouched') {
    try {
      restoreState(layout, progress.state);
    } catch (error) {
      say(LINE.stateNotRestored(nameOf(error)));
      // The copy stays where it was made, for the owner to put back by hand. What stands under
      // its name and is no regular file is no copy, and is not said to be one.
      if (isFile(layout.stateBackup)) say(LINE.stateCopyKept);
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
  const { layout, busy } = idle.next;

  const back = await attempt(deps, refused('way_back'), () => wayBackStep(deps, layout));
  if ('result' in back) return back.result;

  const built = await attempt(deps, FAILED_RELEASE, () => releaseStep(deps, layout, sha));
  if ('result' in built) return built.result;
  const release = built.next;

  const fit = await attempt(deps, refused('doctor'), () => fitStep(deps, release));
  if ('result' in fit) return fit.result;

  // From here on the running bridge is touched, and every way out but `deployed` and a refusal
  // of the second look at the sessions is `goBack`.
  const progress: Progress = {
    release,
    previous: undefined,
    loaded: undefined,
    held: undefined,
    stopped: false,
    atRest: false,
    state: 'untouched',
    switched: false,
    started: false,
  };
  try {
    let switched: Switched;
    try {
      switched = await switchOver(deps, layout, progress, busy);
    } catch (error) {
      switched = { up: false, why: [LINE.threw(nameOf(error))] };
    }
    if ('result' in switched) return switched.result;
    // Waited for here, so that the hold lasts until the machine is back.
    if (!switched.up) return await goBack(deps, layout, progress, switched.why);

    // Deployed. Nothing below changes that, whatever fails.
    const say = quiet(deps);
    tidy(say, layout, progress);
    say(LINE.deployed(release.version));
    if (!switched.started) {
      // A service the deploy was handed is installed: one that was not loaded was stopped by hand.
      const stopped = deps.service !== undefined;
      say(stopped ? LINE.stoppedService : LINE.noService);
      say(stopped ? LINE.startService : LINE.installService);
    }
    return { outcome: 'deployed', sha, version: release.version, started: switched.started };
  } finally {
    // The deploy is over, whichever way it went: nothing is left that must not be cut off.
    letGo(progress);
  }
}
