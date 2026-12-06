/**
 * The bridge as a systemd user service of the owner's account on Linux: restarted when it exits,
 * with an environment that is written down here. It is started at boot where lingering is on
 * for the account, and at the account's first login otherwise.
 *
 * The unit is `<label>.service` in `~/.config/systemd/user`, driven through `systemctl --user`:
 * installing it needs no root. The operations are those of `service-launchd.ts` and their
 * answers mean the same, so that the command line, a deploy and `doctor` treat the two alike.
 *
 * The environment. The unit names PATH, HOME and LANG and nothing else. A user manager also
 * hands every service its own environment and a few variables about the service; those are not
 * in the definition, and the test against a real user manager prints which they are
 * (`test/contract/service-systemd.test.ts`). Nothing of the shell that runs `systemctl` reaches
 * the daemon.
 *
 * `systemdUnit` is pure. `createSystemdService` talks to `systemctl` and `loginctl` through an
 * injected runner. `installedProgram` reads what an install wrote and asks nobody.
 *
 * Loaded is not running. systemd goes on knowing a unit whose service was stopped, so what
 * `status` answers is read from the state of the service, not from whether systemd knows it.
 * Loaded means that systemd holds the service up: its daemon runs, is being started, is being
 * stopped and not gone yet, or has exited and is started again after `THROTTLE_SEC` seconds. A
 * service that was stopped by hand, that failed for good or that was never started is not
 * loaded. Running means that the daemon process runs and is not on its way out.
 *
 * | `ActiveState`                         | `SubState`, for example              | `status`                                 |
 * | ------------------------------------- | ------------------------------------ | ---------------------------------------- |
 * | `active`, `reloading`, `refreshing`   | `running`                            | loaded; running when it has a main process |
 * | `activating`                          | `start`, `auto-restart`              | loaded, not running                      |
 * | `deactivating`                        | `stop-sigterm`, `final-sigkill`      | loaded, not running                      |
 * | `inactive`, `failed`                  | `dead`, `failed`                     | not loaded                               |
 * | `inactive`, `failed`                  | one that ends in `-before-auto-restart` | loaded, not running                   |
 * | any other                             |                                      | loaded, not running                      |
 *
 * The last exit code is given where systemd knows how the last daemon ended and no new one has
 * been started: what it exited with, or, for a daemon a signal ended, 128 plus the number of the
 * signal, as a shell says it. systemd forgets it when it starts the daemon again.
 *
 * `stop` resolves only once the service is not loaded, so once the daemon is gone, and `start`
 * takes only a service that is loaded and running for one that is up: for one that is loaded and
 * not running it waits until the service is running or not loaded, and starts it when it is not
 * loaded.
 *
 * The user manager. `systemctl --user` talks to the manager of the account through the runtime
 * directory of the account (`XDG_RUNTIME_DIR`). This module hands it to every program it runs:
 * the one it was given, and `/run/user/<uid>` where it was given none. The command line gives
 * the one of its environment only where a directory of the account stands there: a shell
 * entered with plain `su` keeps the runtime directory of the account it came from. Where the
 * account has no session of its own (a shell entered with `su` or `sudo -u` is none) and
 * lingering is off, there is no such directory or no manager behind it. That is a failure of
 * its own: the error says so in its field `unreachable`, whatever the verb was.
 *
 * Lingering. A user manager, and with it the service, is started at boot only where lingering
 * is on for the account; otherwise it starts with the first login and ends with the last
 * logout. `lingering` says whether it is on, and `enableLinger` asks logind for it. Whether an
 * ordinary account may turn it on differs by distribution, so a refusal is an answer, not an
 * error. `lingerCommand` is the same request as a person makes it with root.
 *
 * Every failure of the service is a `SystemdError`, which says in its fields what failed: the
 * verb of `systemctl` and what it exited with, or the definition itself. What an injected runner
 * or wait throws is not this module's own and is passed on as it is.
 */

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import {
  type CommandResult,
  EXIT_TIMEOUT_SEC,
  type InstalledProgram,
  SERVICE_POLL_MS,
  type ServiceSpec,
  type ServiceStatus,
  STOP_WAIT_MS,
  THROTTLE_SEC,
} from './service.ts';

/** What a failure is about: a verb of `systemctl`, or the definition of the service. */
export type SystemdVerb =
  | 'show'
  | 'daemon-reload'
  | 'enable'
  | 'disable'
  | 'start'
  | 'stop'
  | 'restart'
  | 'unit';

/**
 * Why the service could not be defined, started, stopped, restarted, removed or asked about.
 *
 * - `verb` is the verb of `systemctl` that did not do what it was run for, or `unit` when the
 *   failure is about the definition and `systemctl` had no part in it: a definition that cannot
 *   be written (a value systemd would misread, a file or a directory the system refuses) or
 *   cannot be read (a service that was never installed). `show` is run to learn how the service
 *   stands. That has failed when systemd could not be asked, when its answer could not be read,
 *   and also when it answered, exiting with 0, and gave the same answer for as long as `start`
 *   waited for another: a service that stays loaded without running.
 * - `code` is what `systemctl` exited with, a whole number. It is `undefined` where there is no
 *   such number: for every failure of the definition, for an answer of `show` that could not be
 *   read, and for an answer of the runner that names none. Behind a file the system refused,
 *   its own error is the `cause`.
 * - `unreachable` is true when `systemctl` said that it could not reach the user manager of the
 *   account (see the header), and false for every other failure.
 *
 * Whoever shows a failure reads these fields; the message is English, for a log.
 */
export class SystemdError extends Error {
  readonly verb: SystemdVerb;
  readonly code: number | undefined;
  readonly unreachable: boolean;

  constructor(
    message: string,
    verb: SystemdVerb,
    code?: number,
    options?: ErrorOptions & { unreachable?: boolean },
  ) {
    super(message, options);
    this.name = 'SystemdError';
    this.verb = verb;
    this.code = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
    this.unreachable = options?.unreachable === true;
  }
}

/**
 * Do something to the files of the definition. What the system refuses becomes a failure of the
 * `unit` with the system's own words, and its error as the cause.
 */
function onDefinition<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof SystemdError) throw error;
    const message = error instanceof Error ? error.message : 'the service definition could not be written';
    throw new SystemdError(message, 'unit', undefined, { cause: error });
  }
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CONTROL = /\p{Cc}/u;

/**
 * A line that ends in a backslash which no backslash before it escapes. systemd joins such a
 * line with the one below it.
 */
const JOINS_NEXT = /(?:^|[^\\])(?:\\\\)*\\$/;

/**
 * Refuse what cannot stand on one line of a unit, or in a file at all: systemd reads a unit
 * line by line and as UTF-8, and half of a surrogate pair cannot be written.
 */
function checkReadBack(what: string, value: string): void {
  if (CONTROL.test(value)) throw new SystemdError(`${what} must not hold control characters`, 'unit');
  if (!value.isWellFormed()) {
    throw new SystemdError(`${what} must be text that is read back as it is written`, 'unit');
  }
}

function checkPath(what: string, value: string): void {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new SystemdError(`${what} must be an absolute path`, 'unit');
  }
  checkReadBack(what, value);
}

function checkText(what: string, value: string): void {
  if (typeof value !== 'string' || value === '') throw new SystemdError(`${what} must not be empty`, 'unit');
  checkReadBack(what, value);
}

/**
 * Refuse a Node binary systemd would not start as it is named. systemd takes no quote and no
 * backslash in the name of a program and no name that ends in a slash, and it expands variables
 * in the name it gives the process, where a dollar sign cannot be written as itself.
 */
function checkProgram(value: string): void {
  if (/["'\\$]/.test(value) || value.endsWith('/')) {
    throw new SystemdError(
      'the node binary must not hold a quote, a backslash or a dollar sign, or end with a slash',
      'unit',
    );
  }
}

/**
 * Refuse a path systemd would not keep as it is where it reads the rest of a line as a path: it
 * drops empty parts, `.` and a slash at the end, and refuses the unit over a `..`.
 */
function checkParts(what: string, value: string): void {
  const parts = value === '/' ? [] : value.split('/').slice(1);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new SystemdError(
      `${what} must be a path without empty parts, "." or "..", and without a slash at the end`,
      'unit',
    );
  }
}

/**
 * Refuse a value that cannot end a line: systemd drops a space at the end of a line, and joins
 * a line that ends in a backslash with the next one.
 */
function checkEnd(what: string, value: string): void {
  if (value.endsWith(' ') || JOINS_NEXT.test(value)) {
    throw new SystemdError(`${what} must not end with a space or with a backslash`, 'unit');
  }
}

function checkLabel(label: string): void {
  if (typeof label !== 'string' || !LABEL.test(label)) {
    throw new SystemdError('the service label must be letters, digits, dots, dashes and underscores', 'unit');
  }
}

function checkSpec(spec: ServiceSpec): void {
  checkLabel(spec.label);
  checkPath('the node binary', spec.node);
  checkProgram(spec.node);
  checkPath('the entry file', spec.entry);
  checkPath('the working directory', spec.workingDirectory);
  checkParts('the working directory', spec.workingDirectory);
  checkEnd('the working directory', spec.workingDirectory);
  checkPath('the home directory', spec.home);
  checkPath('the output directory', spec.outputDir);
  checkParts('the output directory', spec.outputDir);
  checkText('PATH', spec.path);
  for (const part of spec.path.split(':')) {
    if (!isAbsolute(part)) throw new SystemdError('every entry of PATH must be an absolute path', 'unit');
  }
  if (spec.lang !== undefined) checkText('LANG', spec.lang);
  // A text in the place of the list would be taken letter by letter, each as an argument.
  if (!Array.isArray(spec.args)) throw new SystemdError('the arguments must be a list', 'unit');
  for (const arg of spec.args) checkText('an argument', arg);
}

/** `%` begins a specifier wherever systemd reads a value of a unit; `%%` is the sign itself. */
const percent = (value: string): string => value.replaceAll('%', '%%');

/** A word in double quotes: systemd takes a backslash before a backslash or a quote for that sign. */
const quoted = (value: string): string => `"${value.replace(/["\\]/g, (sign) => `\\${sign}`)}"`;

/**
 * A word of `ExecStart=`. systemd expands specifiers in it when it reads the unit and variables
 * when it starts the program; `$$` is the dollar sign itself.
 */
const execWord = (value: string): string => quoted(percent(value).replace(/\$/g, () => '$$'));

/** One variable of the daemon. systemd expands specifiers in the assignment, and no variables. */
const environment = (name: string, value: string): string =>
  `Environment=${quoted(percent(`${name}=${value}`))}`;

/**
 * The unit of the service.
 *
 * Guarantees:
 * - The daemon is the Node binary with the entry file and the arguments (`Type=simple`), started
 *   in the working directory. It is started again whenever it has exited, after `THROTTLE_SEC`
 *   seconds and without a limit on how often (`Restart=always`, `StartLimitIntervalSec=0`):
 *   systemd never gives up on it.
 * - To stop it, systemd asks the daemon alone, which stops its agents in order. What is left of
 *   its control group is killed once the daemon is gone, and the daemon with it after
 *   `EXIT_TIMEOUT_SEC` seconds (`KillMode=mixed`).
 * - When the kernel kills a process of the control group for want of memory (a command of an
 *   agent, say), the service goes on (`OOMPolicy=continue`): by default systemd would stop the
 *   whole service, and with it every session, over one command.
 * - The environment it defines is exactly PATH, HOME and LANG as given (LANG defaults to
 *   `C.UTF-8`, the UTF-8 locale a Linux has without a language pack), and files the daemon
 *   creates are readable by the owner only (`UMask=0077`).
 * - What the daemon prints goes to `daemon.out.log` and `daemon.err.log` in the output
 *   directory, added at their end.
 * - The service is wanted by `default.target`: once enabled, the user manager starts it when it
 *   starts itself.
 * - Every value is on a line of its own and written so that systemd reads back that value: a
 *   word of the program and an assignment of the environment in double quotes, with a backslash
 *   before each backslash and each quote; `%` as `%%` everywhere; `$` as `$$` in the program,
 *   where systemd would expand a variable. So no path or argument can add a directive.
 *
 * Which systemd the unit needs: `OOMPolicy=` came with systemd 243, `append:` for the two output
 * files with 240, `StartLimitIntervalSec=` in `[Unit]` with 230 and `KillMode=mixed` with 209;
 * the quoting is older than those. So the unit works with systemd 243 or newer.
 *
 * @throws a `SystemdError` of the `unit` when the label is not a plain name, a path is not
 *   absolute, the arguments are no list, or a value is empty, holds a control character (a line
 *   break among them) or would not be read back as it is: half of a surrogate pair anywhere; a
 *   quote, a backslash or a dollar sign in the Node binary, or a slash at its end; an empty
 *   part, `.`, `..` or a slash at the end in the working directory or the output directory; a
 *   space or a backslash at the end of the working directory.
 */
export function systemdUnit(spec: ServiceSpec): string {
  checkSpec(spec);
  return [
    '# The service of the bridge. `service install` writes this file anew.',
    '[Unit]',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${[spec.node, spec.entry, ...spec.args].map(execWord).join(' ')}`,
    `WorkingDirectory=${percent(spec.workingDirectory)}`,
    environment('PATH', spec.path),
    environment('HOME', spec.home),
    environment('LANG', spec.lang ?? 'C.UTF-8'),
    'Restart=always',
    `RestartSec=${THROTTLE_SEC}`,
    `TimeoutStopSec=${EXIT_TIMEOUT_SEC}`,
    'KillMode=mixed',
    'OOMPolicy=continue',
    'UMask=0077',
    `StandardOutput=append:${percent(join(spec.outputDir, 'daemon.out.log'))}`,
    `StandardError=append:${percent(join(spec.outputDir, 'daemon.err.log'))}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** The name systemd knows the service of a label by. */
function unitName(label: string): string {
  checkLabel(label);
  return `${label}.service`;
}

/**
 * Where the unit of a service lives in an account: among the units of the account's own user
 * manager.
 * @throws a `SystemdError` of the `unit` when the label is not a plain name.
 */
export function unitPath(home: string, label: string): string {
  return join(home, '.config', 'systemd', 'user', unitName(label));
}

/** The most that is read of a unit. An install writes about a thousand characters. */
const UNIT_BYTES = 1024 * 1024;

/**
 * The text of a unit, or undefined when there is no regular file of a unit's size under that
 * name. The open neither waits (a named pipe) nor follows a link in the name's place: an install
 * writes a file of its own there.
 */
function readUnit(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= UNIT_BYTES ? readFileSync(fd, 'utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The blanks systemd drops around a line, a key and a value. */
const stripped = (text: string): string => text.replace(/^[ \t\r]+|[ \t\r]+$/g, '');

/** A program as `systemdUnit` writes it: words in double quotes with blanks between them. */
const PROGRAM = /^"(?:[^"\\]|\\["\\])*"(?:[ \t]+"(?:[^"\\]|\\["\\])*")*$/;

/**
 * The value a word of `ExecStart=` stands for once it is out of its quotes, or undefined when
 * it holds a specifier or a variable: an install writes `%%` and `$$` and neither of the two.
 */
function plainWord(word: string): string | undefined {
  let plain = true;
  const value = word.replace(/%%|\$\$|[%$]/g, (sign) => {
    if (sign.length === 1) plain = false;
    return sign.charAt(0);
  });
  return plain ? value : undefined;
}

/**
 * What the installed definition of a service runs: the `ExecStart=` of the unit an `install`
 * wrote for the label, which is the Node binary, the entry file and the arguments.
 *
 * @returns The program, or undefined when there is no such file or it does not hold a program as
 *   `install` writes it: one `ExecStart=` in the whole unit, in its `[Service]` section, that is
 *   nothing but words in double quotes, each with no other escape than the ones `install`
 *   writes, of which the first two are absolute paths and every value is one `systemdUnit`
 *   would take; and no line that systemd would join with the next. Where the line stands in the
 *   section and what else the unit holds does not matter. Whether the files it names exist is
 *   for the caller to see.
 *
 * It never throws, and never waits. It reads only that one file, and only when it is a regular
 * file of at most a mebibyte: a link in its place is not followed, and a drop-in beside the unit
 * is not looked at. It asks systemd nothing, so it says what the service runs once systemd has
 * read the unit again, not what a daemon that runs was started from.
 */
export function installedProgram(home: string, label: string): InstalledProgram | undefined {
  try {
    // A home that is no absolute path names no account: the file would be looked for from wherever
    // this process happens to stand.
    if (typeof home !== 'string' || !isAbsolute(home)) return undefined;
    const text = readUnit(unitPath(home, label));
    if (text === undefined) return undefined;
    let section = '';
    let program: string | undefined;
    let programs = 0;
    for (const line of text.split('\n')) {
      if (JOINS_NEXT.test(line)) return undefined;
      const written = stripped(line);
      if (written.startsWith('[')) {
        section = written;
        continue;
      }
      // A comment begins with `#` or `;`, which the key does not: it is no line of the program.
      const at = written.indexOf('=');
      if (at < 0 || stripped(written.slice(0, at)) !== 'ExecStart') continue;
      programs += 1;
      if (section === '[Service]') program = stripped(written.slice(at + 1));
    }
    if (programs !== 1 || program === undefined || !PROGRAM.test(program)) return undefined;
    const values: string[] = [];
    for (const match of program.matchAll(/"((?:[^"\\]|\\["\\])*)"/g)) {
      const value = plainWord((match[1] ?? '').replace(/\\(["\\])/g, '$1'));
      if (value === undefined) return undefined;
      values.push(value);
    }
    const [node, entry, ...args] = values;
    if (node === undefined || entry === undefined) return undefined;
    checkPath('the node binary', node);
    checkProgram(node);
    checkPath('the entry file', entry);
    for (const arg of args) checkText('an argument', arg);
    return { node, entry, args };
  } catch {
    return undefined;
  }
}

/** Whether a regular file is under a name, or behind the links there. A stat: nothing is opened. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Where `install` writes a new unit before it takes the place of the one at `file`. */
function freshName(file: string): string {
  return `${file}.new`;
}

/** Create `path` anew, with mode 0644 whatever the umask is, and write `text` into it. */
function writeFresh(path: string, text: string): void {
  rmSync(path, { force: true });
  // Exclusive create: never write through a link or into a file somebody else made.
  const fd = openSync(path, 'wx', 0o644);
  try {
    fchmodSync(fd, 0o644);
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: the caller is already reporting the failure that matters.
  }
}

/**
 * Runs a program of systemd with these variables in its environment, and resolves with what it
 * answered, also when it failed. What else that environment holds is the runner's to decide. It
 * must hold nothing that leads to another manager (`DBUS_SESSION_BUS_ADDRESS`): the runtime
 * directory alone says which manager is asked.
 */
export type SystemdRunner = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
) => Promise<CommandResult>;

export type SystemdDeps = {
  run: SystemdRunner;
  /** The numeric user id of the account: its runtime directory is `/run/user/<uid>` by default. */
  uid: number;
  home: string;
  /**
   * The runtime directory of the account, where the caller knows one: the command line hands in
   * `XDG_RUNTIME_DIR` of its environment where a directory of the account stands there. One that
   * is no absolute path, or holds a control character, counts as none.
   */
  runtimeDir?: string | undefined;
  /** Waits that long; a timer by default. Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

/** The two programs of systemd, as the PATH of the runner finds them. */
const SYSTEMCTL = 'systemctl';
const LOGINCTL = 'loginctl';

/**
 * What `systemctl` prints when it cannot reach the manager it was told to talk to: `Failed to
 * connect to bus: …` up to systemd 253 and `Failed to connect to user scope bus via local
 * transport: …` from 254 on.
 */
const NO_MANAGER = /Failed to connect to (?:\w+ scope )?bus\b/;

/**
 * What `loginctl show-user` prints about an account that has no session and does not linger:
 * `User ID … is not logged in or lingering`, and `No user … known or logged in` before that.
 */
const NOT_KNOWN = /not logged in or lingering|known or logged in/;

/**
 * The command that turns lingering on for the account `uid`, for a person to run where logind
 * refuses the account itself (`enableLinger`): the same request, made with root. It names the
 * account by its number, so it means that account from whichever shell it is run.
 */
export function lingerCommand(uid: number): string {
  return `sudo ${LOGINCTL} enable-linger ${uid}`;
}

/** What systemd asks about the service with: the properties `status` is read from. */
const SHOWN = 'ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus';

/** The states in which systemd does not hold the service up, and those in which its daemon is up. */
const NOT_HELD: readonly string[] = ['inactive', 'failed'];
const UP: readonly string[] = ['active', 'reloading', 'refreshing'];

/** How a sub-state ends that a service passes through on its way to being started again. */
const BEFORE_RESTART = '-before-auto-restart';

/** How the last daemon ended, as `ExecMainCode` numbers it: it exited, a signal killed it, or it dumped core. */
const EXITED = 1;
const KILLED = 2;
const DUMPED = 3;

/** A whole number that is not negative, as systemd prints one; undefined for anything else. */
function count(text: string | undefined): number | undefined {
  return text !== undefined && /^\d{1,15}$/.test(text) ? Number(text) : undefined;
}

/**
 * What `systemctl show` says, as the table of the header reads it: one `Name=value` per line.
 * Undefined when it does not name the state of the service.
 */
function readStatus(output: string): ServiceStatus | undefined {
  const said = new Map<string, string>();
  for (const line of output.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) said.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const active = said.get('ActiveState');
  if (active === undefined || active === '') return undefined;
  if (NOT_HELD.includes(active) && !(said.get('SubState') ?? '').endsWith(BEFORE_RESTART)) {
    return { loaded: false };
  }
  const pid = count(said.get('MainPID'));
  const alive = pid !== undefined && pid > 0;
  const status: ServiceStatus = { loaded: true, running: alive && UP.includes(active) };
  if (alive) status.pid = pid;
  const how = count(said.get('ExecMainCode'));
  const exit = count(said.get('ExecMainStatus'));
  if (exit !== undefined && how === EXITED) status.lastExitCode = exit;
  // A daemon a signal ended has no exit code of its own: the one a shell gives it.
  if (exit !== undefined && (how === KILLED || how === DUMPED)) status.lastExitCode = 128 + exit;
  return status;
}

export type SystemdService = {
  /**
   * Write the unit, have systemd read it, enable the service and start it; a service that is
   * loaded is restarted instead, so the new definition takes effect.
   *
   * The unit is written as a whole, with mode 0644 whatever the umask is, and takes the place of
   * what was there: a unit of another mode or a link is replaced, not written through. It is
   * written beside the old one, and systemd is asked how the service stands, before anything is
   * replaced: a unit that cannot be written, and a manager that cannot be reached, leave what
   * is installed alone. From then on the new unit is in place, also when a later step fails.
   * @throws a `SystemdError`: of the `unit` when the definition is one `systemdUnit` refuses or
   *   the unit cannot be written, of `show` when systemd cannot be asked about the service, and
   *   of `daemon-reload`, `enable`, `start` or `restart` when systemd does not do that.
   */
  install(spec: ServiceSpec): Promise<void>;
  /**
   * Stop the service, the way `stop` stops it, disable it, remove its unit and have systemd
   * forget it. Succeeds when there was none.
   *
   * At the end systemd is asked to forget as well that the service failed (`reset-failed`): a
   * service whose stop ended in a kill stays listed as failed under the name of a unit that is
   * gone. What systemd answers to that is not looked at: it refuses for a service it holds
   * nothing of, and the service is uninstalled either way.
   * @throws a `SystemdError`: of `show` when systemd cannot be asked about the service, of
   *   `stop` when the service is still loaded after `STOP_WAIT_MS` and of `disable` when systemd
   *   does not disable it (the unit stays then), of the `unit` when the unit cannot be removed,
   *   and of `daemon-reload` when systemd does not read its units again.
   */
  uninstall(label: string): Promise<void>;
  /**
   * Stop the running daemon, if any, and start it again, from the definition systemd has read.
   * A service that is installed and not loaded is started: systemd restarts what launchd
   * refuses.
   * @throws a `SystemdError` of `restart` when systemd does not do it: the service is not
   *   installed.
   */
  restart(label: string): Promise<void>;
  /**
   * Stop the daemon and keep it stopped, and leave the unit where it is: the service stays
   * enabled and starts again with the user manager. systemd asks the daemon to stop and kills it
   * after `EXIT_TIMEOUT_SEC` seconds. Resolves once the service is not loaded, and at once when
   * it was not.
   * @throws a `SystemdError`: of `stop` when the service is still loaded after `STOP_WAIT_MS`,
   *   and of `show` when systemd cannot be asked about the service.
   */
  stop(label: string): Promise<void>;
  /**
   * Start the service from the unit an earlier `install` wrote, which systemd reads again first.
   * Does nothing when the service is loaded and running.
   *
   * A service that is loaded and not running is neither up nor gone: systemd is stopping it, or
   * its daemon has exited and systemd is about to start it again. So `start` looks again every
   * `SERVICE_POLL_MS`, for `STOP_WAIT_MS` at most, until the service is running, and does
   * nothing more then, or not loaded, and starts it then.
   * @throws a `SystemdError`: of the `unit` when there is no unit (the service was never
   *   installed; what stands under its name and is no file counts as none), of `daemon-reload`
   *   or `start` when systemd does not do that, and of `show` when systemd cannot be asked about
   *   the service, or, with the exit status 0, when the service is still loaded and not running
   *   after that wait: nothing was started.
   */
  start(label: string): Promise<void>;
  /**
   * What systemd says about the service, by the table of the header. A service that is being
   * stopped is still loaded, and not running, until its daemon is gone.
   * @throws a `SystemdError` of `show` when systemd cannot be asked or its answer names no
   *   state: only its own answer that the service is inactive or failed counts as not loaded.
   */
  status(label: string): Promise<ServiceStatus>;
  /**
   * Whether lingering is on for the account: true or false as logind says it, and false as
   * well when logind knows no such account, which it says of one that has no session and does
   * not linger. Undefined when logind did not say. It never rejects with a `SystemdError`.
   */
  lingering(): Promise<boolean | undefined>;
  /**
   * Ask logind to turn lingering on for the account, without a question to the person: named
   * by its user id, which logind takes for the caller's own account whatever session the caller
   * sits in.
   * @returns Whether logind did it. A refusal is false, and so is a logind that could not be
   *   asked. It never rejects with a `SystemdError`.
   */
  enableLinger(): Promise<boolean>;
};

/** The bridge's service in the user manager of the account `uid`. */
export function createSystemdService(deps: SystemdDeps): SystemdService {
  const given = deps.runtimeDir;
  const runtimeDir =
    typeof given === 'string' && isAbsolute(given) && !CONTROL.test(given) ? given : `/run/user/${deps.uid}`;
  const env: Readonly<Record<string, string>> = Object.freeze({ XDG_RUNTIME_DIR: runtimeDir });
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }));

  const systemctl = (args: readonly string[]): Promise<CommandResult> =>
    deps.run(SYSTEMCTL, ['--user', ...args], env);

  /** The failure of a verb, from what `systemctl` answered: `what` is what systemd did not do. */
  const failure = (verb: SystemdVerb, result: CommandResult, what: string): SystemdError => {
    const unreachable = typeof result.stderr === 'string' && NO_MANAGER.test(result.stderr);
    return new SystemdError(
      unreachable
        ? `the user manager of the account could not be reached (systemctl ${verb} exited with ${result.code})`
        : `systemd did not ${what} (systemctl ${verb} exited with ${result.code})`,
      verb,
      result.code,
      { unreachable },
    );
  };

  /** Run a verb that has to succeed. */
  const done = async (verb: SystemdVerb, args: readonly string[], what: string): Promise<void> => {
    const result = await systemctl([verb, ...args]);
    if (result.code !== 0) throw failure(verb, result, what);
  };

  const status = async (label: string): Promise<ServiceStatus> => {
    const result = await systemctl(['show', `--property=${SHOWN}`, unitName(label)]);
    // Anything but 0 says nothing about the service: systemctl could not be run, or reached nobody.
    if (result.code !== 0) throw failure('show', result, 'say how the service stands');
    const found = typeof result.stdout === 'string' ? readStatus(result.stdout) : undefined;
    if (found === undefined) {
      throw new SystemdError(
        'systemd did not say how the service stands (systemctl show named no state)',
        'show',
      );
    }
    return found;
  };

  /** What `stop` promises: stop the service and wait until systemd no longer holds it. */
  const letGo = async (label: string): Promise<void> => {
    if (!(await status(label)).loaded) return;
    const result = await systemctl(['stop', unitName(label)]);
    // systemctl answers once the daemon is gone. Where it was ended before that, or answered
    // with an error while the service is still stopping, the service is looked at until it is.
    for (let waited = 0; waited < STOP_WAIT_MS; waited += SERVICE_POLL_MS) {
      if (!(await status(label)).loaded) return;
      await sleep(SERVICE_POLL_MS);
    }
    if (!(await status(label)).loaded) return;
    throw failure('stop', result, 'stop the service');
  };

  /**
   * How the service stands once it is running or not loaded. One that is loaded and not running
   * is on its way to one of the two (systemd is stopping it, or is between two starts of its
   * daemon), so it is looked at again every `SERVICE_POLL_MS`, for `STOP_WAIT_MS` at most.
   * @returns What systemd said last: still loaded and not running when the wait was in vain.
   */
  const settled = async (label: string): Promise<ServiceStatus> => {
    let found = await status(label);
    for (let waited = 0; waited < STOP_WAIT_MS && found.loaded && !found.running; waited += SERVICE_POLL_MS) {
      await sleep(SERVICE_POLL_MS);
      found = await status(label);
    }
    return found;
  };

  return {
    status,

    async install(spec) {
      const text = systemdUnit(spec);
      const file = unitPath(deps.home, spec.label);
      const unit = unitName(spec.label);
      onDefinition(() => {
        mkdirSync(dirname(file), { recursive: true });
        mkdirSync(spec.outputDir, { recursive: true, mode: 0o700 });
      });
      // Beside the unit, under a name of its own: what cannot be written fails here, and a
      // manager that cannot be reached is found out, before the unit that is installed is touched.
      const fresh = freshName(file);
      let loaded: boolean;
      try {
        onDefinition(() => writeFresh(fresh, text));
        loaded = (await status(spec.label)).loaded;
        onDefinition(() => renameSync(fresh, file));
      } catch (error) {
        removeQuietly(fresh);
        throw error;
      }
      await done('daemon-reload', [], 'read the unit');
      await done('enable', [unit], 'enable the service');
      if (loaded) await done('restart', [unit], 'restart the service');
      else await done('start', [unit], 'start the service');
    },

    async uninstall(label) {
      const file = unitPath(deps.home, label);
      await letGo(label);
      // Only a unit that is there can be disabled: systemd removes the links it made for it.
      if (isFile(file)) await done('disable', [unitName(label)], 'disable the service');
      onDefinition(() => rmSync(file, { force: true }));
      // What an install that was cut off left beside the unit goes with it.
      removeQuietly(freshName(file));
      await done('daemon-reload', [], 'read its units again');
      // The service is uninstalled. Whether systemd had a failure of it to forget does not matter.
      await systemctl(['reset-failed', unitName(label)]);
    },

    async stop(label) {
      await letGo(label);
    },

    async start(label) {
      const found = await settled(label);
      if (found.loaded) {
        if (found.running) return;
        throw new SystemdError(
          'systemd kept the service loaded without running it (systemctl show exited with 0)',
          'show',
          0,
        );
      }
      if (!isFile(unitPath(deps.home, label))) throw new SystemdError('the service is not installed', 'unit');
      // The unit as it stands in its file is what is started, also where it changed since systemd read it.
      await done('daemon-reload', [], 'read the unit');
      await done('start', [unitName(label)], 'start the service');
    },

    async restart(label) {
      await done('restart', [unitName(label)], 'restart the service');
    },

    async lingering() {
      const result = await deps.run(LOGINCTL, ['show-user', String(deps.uid), '--property=Linger'], env);
      if (result.code === 0) {
        const said =
          typeof result.stdout === 'string' ? /^Linger=(yes|no)$/m.exec(result.stdout)?.[1] : undefined;
        return said === undefined ? undefined : said === 'yes';
      }
      return typeof result.stderr === 'string' && NOT_KNOWN.test(result.stderr) ? false : undefined;
    },

    async enableLinger() {
      const result = await deps.run(LOGINCTL, ['--no-ask-password', 'enable-linger', String(deps.uid)], env);
      return result.code === 0;
    },
  };
}
