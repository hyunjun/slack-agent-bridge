/**
 * The bridge as a launchd agent of the owner's account on macOS: started at login, restarted when
 * it exits, with an environment that is written down here and nowhere else.
 *
 * The environment matters. Everything an agent process inherits starts from the daemon's own
 * environment, so the service definition names what the daemon is given (PATH, HOME, LANG) and
 * nothing else, and launchd takes nothing from a login shell: no credentials of an interactive
 * session can leak in. What launchd gives every agent of an account by itself is not in the
 * definition; which variables those are was not measured.
 *
 * `launchdPlist` is pure. `createLaunchdService` talks to `launchctl` through an injected runner.
 * `installedProgram` reads what an install wrote and asks nobody.
 *
 * Loaded is not running. A service that launchd is letting go of stays loaded, and not running,
 * until its daemon is gone (measured with a daemon that does not stop when it is asked to, see
 * docs/probes.md), and a service whose daemon has exited is loaded and not running until launchd
 * starts the daemon again. So `stop` resolves only once launchd no longer knows the service, and
 * `start` takes only a service that is loaded and running for one that is up: for one that is
 * loaded and not running it waits until the service is running or gone, and loads it when it is
 * gone.
 *
 * Every failure of the service is a `LaunchdError`, which says in its fields what failed: the
 * verb of `launchctl` and what it exited with, or the definition itself. What an injected runner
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

/** The label the bridge registers under, by default. One bridge per account. */
export const DEFAULT_SERVICE_LABEL = 'slack-agent-bridge';

/** Seconds launchd waits after asking the daemon to stop before it kills it. */
export const EXIT_TIMEOUT_SEC = 90;

/** Seconds launchd waits before it starts the daemon again after an exit. */
export const THROTTLE_SEC = 10;

/**
 * How long `stop` waits for launchd to let go of the service: the daemon's time to stop, and a
 * little more. `start` waits as long, at most, for a service that is loaded and not running to
 * be running or gone.
 */
export const STOP_WAIT_MS = (EXIT_TIMEOUT_SEC + 10) * 1000;

/** How often `stop` and `start` look again. `install` and `uninstall` wait and ask the same way. */
export const SERVICE_POLL_MS = 500;

/** How often `start` asks launchd to load the service before it gives up. */
export const START_ATTEMPTS = 3;

export type ServiceSpec = {
  label: string;
  /** Absolute path of the Node binary that runs the daemon. */
  node: string;
  /** Absolute path of the daemon's entry file. */
  entry: string;
  /** Arguments after the entry file. */
  args: readonly string[];
  /** The directory the daemon starts in. */
  workingDirectory: string;
  /** Home directory of the account. */
  home: string;
  /** PATH of the daemon and of every agent and command it starts. */
  path: string;
  lang?: string;
  /** Where launchd writes what the daemon prints outside its own log (a crash before the log opens). */
  outputDir: string;
};

/** What a failure is about: a verb of `launchctl`, or the definition of the service. */
export type LaunchdVerb = 'print' | 'bootstrap' | 'bootout' | 'kickstart' | 'plist';

/**
 * Why the service could not be defined, loaded, unloaded, restarted or asked about.
 *
 * - `verb` is the verb of `launchctl` that did not do what it was run for, or `plist` when the
 *   failure is about the definition and `launchctl` had no part in it: a definition that cannot
 *   be written (a value the system would misread, a file or a directory the system refuses) or
 *   cannot be read (a service that was never installed). `print` is run to learn how the service
 *   stands. That has failed when launchd could not be asked, and also when it answered, exiting
 *   with 0, and gave the same answer for as long as `start` waited for another: a service that
 *   stays loaded without running.
 * - `code` is what `launchctl` exited with, a whole number. It is `undefined` where there is no
 *   such number: for every failure of the definition, and for an answer of the runner that
 *   names none. Behind a file the system refused, its own error is the `cause`.
 *
 * Whoever shows a failure reads these fields; the message is English, for a log.
 */
export class LaunchdError extends Error {
  readonly verb: LaunchdVerb;
  readonly code: number | undefined;

  constructor(message: string, verb: LaunchdVerb, code?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LaunchdError';
    this.verb = verb;
    this.code = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
  }
}

/**
 * Do something to the files of the definition. What the system refuses becomes a failure of the
 * `plist` with the system's own words, and its error as the cause.
 */
function onDefinition<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof LaunchdError) throw error;
    const message = error instanceof Error ? error.message : 'the service definition could not be written';
    throw new LaunchdError(message, 'plist', undefined, { cause: error });
  }
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CONTROL = /\p{Cc}/u;

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Refuse what the system does not read back as it was written. Measured with `plutil` over every
 * character of the Basic Multilingual Plane: all it changes is a byte order mark in front of a
 * value, which it drops. Half of a surrogate pair cannot be written at all: another character
 * takes its place.
 */
function checkReadBack(what: string, value: string): void {
  if (CONTROL.test(value)) throw new LaunchdError(`${what} must not hold control characters`, 'plist');
  if (!value.isWellFormed() || value.startsWith('\uFEFF')) {
    throw new LaunchdError(`${what} must be text that is read back as it is written`, 'plist');
  }
}

function checkPath(what: string, value: string): void {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new LaunchdError(`${what} must be an absolute path`, 'plist');
  }
  checkReadBack(what, value);
}

function checkText(what: string, value: string): void {
  if (typeof value !== 'string' || value === '') throw new LaunchdError(`${what} must not be empty`, 'plist');
  checkReadBack(what, value);
}

function checkSpec(spec: ServiceSpec): void {
  if (typeof spec.label !== 'string' || !LABEL.test(spec.label)) {
    throw new LaunchdError(
      'the service label must be letters, digits, dots, dashes and underscores',
      'plist',
    );
  }
  checkPath('the node binary', spec.node);
  checkPath('the entry file', spec.entry);
  checkPath('the working directory', spec.workingDirectory);
  checkPath('the home directory', spec.home);
  checkPath('the output directory', spec.outputDir);
  checkText('PATH', spec.path);
  for (const part of spec.path.split(':')) {
    if (!isAbsolute(part)) throw new LaunchdError('every entry of PATH must be an absolute path', 'plist');
  }
  if (spec.lang !== undefined) checkText('LANG', spec.lang);
  // A text in the place of the list would be taken letter by letter, each as an argument.
  if (!Array.isArray(spec.args)) throw new LaunchdError('the arguments must be a list', 'plist');
  for (const arg of spec.args) checkText('an argument', arg);
}

const string = (value: string): string => `<string>${escapeXml(value)}</string>`;

/**
 * The property list of the service.
 *
 * Guarantees:
 * - The daemon is started at load and whenever it has exited, at most every `THROTTLE_SEC`
 *   seconds, and gets `EXIT_TIMEOUT_SEC` seconds to stop before it is killed.
 * - The environment it defines is exactly PATH, HOME and LANG as given (LANG defaults to
 *   `en_US.UTF-8`), and files the daemon creates are readable by the owner only (umask 077).
 * - Every value is written as XML text, so no path or argument can add a key, and the system
 *   reads every value back as it was given.
 *
 * @throws a `LaunchdError` of the `plist` when the label is not a plain name, a path is not
 *   absolute, the arguments are no list, or a value is empty, holds a control character or would
 *   not be read back as it is (half of a surrogate pair, a byte order mark in front).
 */
export function launchdPlist(spec: ServiceSpec): string {
  checkSpec(spec);
  const program = [spec.node, spec.entry, ...spec.args].map((value) => `    ${string(value)}`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  ${string(spec.label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...program,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  ${string(spec.workingDirectory)}`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    ${string(spec.path)}`,
    '    <key>HOME</key>',
    `    ${string(spec.home)}`,
    '    <key>LANG</key>',
    `    ${string(spec.lang ?? 'en_US.UTF-8')}`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    `  <integer>${THROTTLE_SEC}</integer>`,
    '  <key>ExitTimeOut</key>',
    `  <integer>${EXIT_TIMEOUT_SEC}</integer>`,
    '  <key>Umask</key>',
    `  <integer>${0o077}</integer>`,
    '  <key>StandardOutPath</key>',
    `  ${string(join(spec.outputDir, 'daemon.out.log'))}`,
    '  <key>StandardErrorPath</key>',
    `  ${string(join(spec.outputDir, 'daemon.err.log'))}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Where the property list of a service lives in an account.
 * @throws a `LaunchdError` of the `plist` when the label is not a plain name.
 */
export function plistPath(home: string, label: string): string {
  if (!LABEL.test(label)) {
    throw new LaunchdError(
      'the service label must be letters, digits, dots, dashes and underscores',
      'plist',
    );
  }
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

/** What the installed definition of a service runs. */
export type InstalledProgram = {
  /** The Node binary that runs the daemon. */
  node: string;
  /** The daemon's entry file. */
  entry: string;
  /** Arguments after the entry file. */
  args: string[];
};

/** The most that is read of a property list. An install writes a few thousand characters. */
const PLIST_BYTES = 1024 * 1024;

/**
 * The text of a property list, or undefined when there is no regular file of a list's size under
 * that name. The open neither waits (a named pipe) nor follows a link in the name's place: an
 * install writes a file of its own there.
 */
function readList(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= PLIST_BYTES ? readFileSync(fd, 'utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The five characters `escapeXml` writes as entities. */
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&apos;', "'"],
]);

/** The text an XML value stands for, or undefined when it holds an entity an install never writes. */
function unescapeXml(text: string): string | undefined {
  let known = true;
  const plain = text.replace(/&[^;]*;?/g, (entity) => {
    const character = ENTITIES.get(entity);
    if (character === undefined) known = false;
    return character ?? '';
  });
  return known ? plain : undefined;
}

const PROGRAM_KEY = '<key>ProgramArguments</key>';
/** The key and its array of strings, with nothing else in the array. */
const PROGRAM = /<key>ProgramArguments<\/key>\s*<array>((?:\s*<string>[^<]*<\/string>)*)\s*<\/array>/;

/**
 * What the installed definition of a service runs: the `ProgramArguments` of the property list an
 * `install` wrote for the label, which are the Node binary, the entry file and the arguments.
 *
 * @returns The program, or undefined when there is no such file or it does not hold a program as
 *   `install` writes it: one `ProgramArguments` that is an array of nothing but strings, each
 *   with no other entity than the five `install` writes, of which the first two are absolute
 *   paths and every value is one `launchdPlist` would take; and no `Program`, which launchd
 *   would run instead. Where the key stands in the list and how the list is laid out does not
 *   matter. Whether the files it names exist is for the caller to see.
 *
 * It never throws, and never waits. It reads only that one file, and only when it is a regular
 * file of at most a mebibyte: a link in its place is not followed. It asks launchd nothing, so
 * it says what the service runs the next time it is loaded, not what a loaded service was
 * started from.
 */
export function installedProgram(home: string, label: string): InstalledProgram | undefined {
  try {
    // A home that is no absolute path names no account: the file would be looked for from wherever
    // this process happens to stand.
    if (!isAbsolute(home)) return undefined;
    const text = readList(plistPath(home, label));
    if (text === undefined || text.includes('<key>Program</key>')) return undefined;
    if (text.split(PROGRAM_KEY).length !== 2) return undefined;
    const written = PROGRAM.exec(text)?.[1];
    if (written === undefined) return undefined;
    const values: string[] = [];
    for (const match of written.matchAll(/<string>([^<]*)<\/string>/g)) {
      const value = unescapeXml(match[1] ?? '');
      if (value === undefined) return undefined;
      values.push(value);
    }
    const [node, entry, ...args] = values;
    if (node === undefined || entry === undefined) return undefined;
    checkPath('the node binary', node);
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

/** Where `install` writes a new list before it takes the place of the one at `file`. */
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

/** What a command answered. */
export type CommandResult = { code: number; stdout: string; stderr: string };

/** Runs a program and resolves with what it answered, also when it failed. */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<CommandResult>;

/** What launchd says about the service. */
export type ServiceStatus =
  | { loaded: false }
  | { loaded: true; running: boolean; pid?: number; lastExitCode?: number };

export type LaunchdDeps = {
  run: CommandRunner;
  /** The numeric user id of the account: the service lives in its `gui/<uid>` domain. */
  uid: number;
  home: string;
  /** Waits that long; a timer by default. Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

const LAUNCHCTL = '/bin/launchctl';

/**
 * What `launchctl print` and `launchctl kickstart` exit with for a service the domain does not
 * know (measured, see docs/probes.md). `bootout` of such a service exits with 3.
 */
const NOT_FOUND = 113;

/** What `launchctl print` says: `state = running`, `pid = 123`, `last exit code = 0`. */
function parseStatus(output: string): ServiceStatus {
  const state = /^\s*state = (.+)$/m.exec(output)?.[1]?.trim();
  const pid = /^\s*pid = (\d+)$/m.exec(output)?.[1];
  const exit = /^\s*last exit code = (-?\d+)/m.exec(output)?.[1];
  const status: ServiceStatus = { loaded: true, running: state === 'running' };
  if (pid !== undefined) status.pid = Number(pid);
  if (exit !== undefined) status.lastExitCode = Number(exit);
  return status;
}

export type LaunchdService = {
  /**
   * Write the property list and (re)load the service. A service of the same label that is loaded
   * is unloaded first, the way `stop` unloads it, so the new definition takes effect; launchd is
   * then asked to load the new one the way `start` asks it.
   *
   * The list is written as a whole, with mode 0644 whatever the umask is, and takes the place of
   * what was there: a list of another mode or a link is replaced, not written through. It is
   * written beside the old one before anything is unloaded, so a list that cannot be written
   * leaves the service that runs alone.
   * @throws a `LaunchdError`: of the `plist` when the definition is one `launchdPlist` refuses or
   *   the list cannot be written, of `bootout` when the loaded service is still loaded after
   *   `STOP_WAIT_MS` (the old list stays then), of `bootstrap` when launchd has refused the new
   *   one `START_ATTEMPTS` times, and of `print` when launchd cannot be asked about the service.
   */
  install(spec: ServiceSpec): Promise<void>;
  /**
   * Unload the service, the way `stop` unloads it, and remove its property list. Succeeds when
   * there was none.
   * @throws a `LaunchdError`: of `bootout` when the service is still loaded after `STOP_WAIT_MS`
   *   (the list stays then), of the `plist` when the list cannot be removed, and of `print` when
   *   launchd cannot be asked about the service.
   */
  uninstall(label: string): Promise<void>;
  /**
   * Stop the running daemon, if any, and start it again.
   * @throws a `LaunchdError` of `kickstart` when launchd does not do it: the service is not loaded.
   */
  restart(label: string): Promise<void>;
  /**
   * Stop the daemon and keep it stopped: unload the service and leave its property list where it
   * is. launchd asks the daemon to stop and kills it after `EXIT_TIMEOUT_SEC` seconds. Resolves
   * once launchd no longer knows the service, and at once when it was not loaded.
   * @throws a `LaunchdError`: of `bootout` when the service is still loaded after `STOP_WAIT_MS`,
   *   and of `print` when launchd cannot be asked about the service.
   */
  stop(label: string): Promise<void>;
  /**
   * Load the service from the property list an earlier `install` wrote, which starts the daemon.
   * Does nothing when the service is loaded and running.
   *
   * A service that is loaded and not running is neither up nor gone: launchd is letting go of
   * it, and it is gone once its daemon is, or its daemon has exited and launchd is about to
   * start it again. Loaded as it is, it cannot be loaded, and taken for started it would be gone
   * a moment later with nothing running. So `start` looks again every `SERVICE_POLL_MS`, for
   * `STOP_WAIT_MS` at most, until the service is running, and does nothing more then, or gone,
   * and loads it then.
   * @throws a `LaunchdError`: of the `plist` when there is no property list (the service was
   *   never installed; what stands under its name and is no file counts as none, and launchd
   *   is not handed it), of `bootstrap` when launchd has refused it `START_ATTEMPTS` times, and
   *   of `print` when launchd cannot be asked about the service, or, with the exit status 0,
   *   when the service is still loaded and not running after that wait: nothing was loaded.
   */
  start(label: string): Promise<void>;
  /**
   * What launchd says about the service. A service that is being stopped is still loaded, and not
   * running, until its daemon is gone.
   * @throws a `LaunchdError` of `print` when launchd cannot be asked: only its own answer that
   *   it knows no such service counts as not loaded.
   */
  status(label: string): Promise<ServiceStatus>;
};

/** The bridge's service in launchd, for the account `uid`. */
export function createLaunchdService(deps: LaunchdDeps): LaunchdService {
  const domain = `gui/${deps.uid}`;
  const target = (label: string): string => `${domain}/${label}`;
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }));

  const status = async (label: string): Promise<ServiceStatus> => {
    const result = await deps.run(LAUNCHCTL, ['print', target(label)]);
    if (result.code === 0) return parseStatus(result.stdout);
    if (result.code === NOT_FOUND) return { loaded: false };
    // Anything else says nothing about the service: launchctl could not be run, or took too long.
    throw new LaunchdError(
      `launchd did not say whether the service is loaded (launchctl print exited with ${result.code})`,
      'print',
      result.code,
    );
  };

  /** What `stop` promises: unload the service and wait until launchd has let go of it. */
  const letGo = async (label: string): Promise<void> => {
    if (!(await status(label)).loaded) return;
    const result = await deps.run(LAUNCHCTL, ['bootout', target(label)]);
    // launchd can answer before the daemon is gone, and with an error while it is still going.
    for (let waited = 0; waited < STOP_WAIT_MS; waited += SERVICE_POLL_MS) {
      if (!(await status(label)).loaded) return;
      await sleep(SERVICE_POLL_MS);
    }
    if (!(await status(label)).loaded) return;
    throw new LaunchdError(
      `launchd did not unload the service (launchctl bootout exited with ${result.code})`,
      'bootout',
      result.code,
    );
  };

  /**
   * How the service stands once it is running or gone. One that is loaded and not running is on
   * its way to one of the two (launchd is letting go of it, or is between two starts of its
   * daemon), so it is looked at again every `SERVICE_POLL_MS`, for `STOP_WAIT_MS` at most.
   * @returns What launchd said last: still loaded and not running when the wait was in vain.
   */
  const settled = async (label: string): Promise<ServiceStatus> => {
    let found = await status(label);
    for (let waited = 0; waited < STOP_WAIT_MS && found.loaded && !found.running; waited += SERVICE_POLL_MS) {
      await sleep(SERVICE_POLL_MS);
      found = await status(label);
    }
    return found;
  };

  /** Ask launchd to load the service from `file`, and again when it refuses, `START_ATTEMPTS` times at most. */
  const load = async (label: string, file: string): Promise<void> => {
    let code = 0;
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
      code = (await deps.run(LAUNCHCTL, ['bootstrap', domain, file])).code;
      if (code === 0 || (await status(label)).loaded) return;
      if (attempt < START_ATTEMPTS) await sleep(SERVICE_POLL_MS);
    }
    throw new LaunchdError(
      `launchd did not load the service (launchctl bootstrap exited with ${code})`,
      'bootstrap',
      code,
    );
  };

  return {
    status,

    async install(spec) {
      const text = launchdPlist(spec);
      const file = plistPath(deps.home, spec.label);
      onDefinition(() => {
        mkdirSync(dirname(file), { recursive: true });
        mkdirSync(spec.outputDir, { recursive: true, mode: 0o700 });
      });
      // Beside the list, under a name of its own: what cannot be written fails here, before the
      // service that runs is touched.
      const fresh = freshName(file);
      try {
        onDefinition(() => writeFresh(fresh, text));
        await letGo(spec.label);
        onDefinition(() => renameSync(fresh, file));
      } catch (error) {
        removeQuietly(fresh);
        throw error;
      }
      await load(spec.label, file);
    },

    async uninstall(label) {
      const file = plistPath(deps.home, label);
      await letGo(label);
      onDefinition(() => rmSync(file, { force: true }));
      // What an install that was cut off left beside the list goes with it.
      removeQuietly(freshName(file));
    },

    async stop(label) {
      await letGo(label);
    },

    async start(label) {
      const found = await settled(label);
      if (found.loaded) {
        if (found.running) return;
        throw new LaunchdError(
          'launchd kept the service loaded without running it (launchctl print exited with 0)',
          'print',
          0,
        );
      }
      const file = plistPath(deps.home, label);
      // launchctl opens what it is handed: only a file is, never a pipe it would wait on.
      if (!isFile(file)) throw new LaunchdError('the service is not installed', 'plist');
      await load(label, file);
    },

    async restart(label) {
      const result = await deps.run(LAUNCHCTL, ['kickstart', '-k', target(label)]);
      if (result.code !== 0) {
        throw new LaunchdError(
          `launchd did not restart the service (launchctl kickstart exited with ${result.code})`,
          'kickstart',
          result.code,
        );
      }
    },
  };
}
