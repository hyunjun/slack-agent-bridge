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
 */

import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** The label the bridge registers under, by default. One bridge per account. */
export const DEFAULT_SERVICE_LABEL = 'slack-agent-bridge';

/** Seconds launchd waits after asking the daemon to stop before it kills it. */
export const EXIT_TIMEOUT_SEC = 90;

/** Seconds launchd waits before it starts the daemon again after an exit. */
export const THROTTLE_SEC = 10;

/** How long `stop` waits for launchd to let go of the service: the daemon's time to stop, and a little more. */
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
  if (CONTROL.test(value)) throw new Error(`${what} must not hold control characters`);
  if (!value.isWellFormed() || value.startsWith('\uFEFF')) {
    throw new Error(`${what} must be text that is read back as it is written`);
  }
}

function checkPath(what: string, value: string): void {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${what} must be an absolute path`);
  checkReadBack(what, value);
}

function checkText(what: string, value: string): void {
  if (typeof value !== 'string' || value === '') throw new Error(`${what} must not be empty`);
  checkReadBack(what, value);
}

function checkSpec(spec: ServiceSpec): void {
  if (typeof spec.label !== 'string' || !LABEL.test(spec.label)) {
    throw new Error('the service label must be letters, digits, dots, dashes and underscores');
  }
  checkPath('the node binary', spec.node);
  checkPath('the entry file', spec.entry);
  checkPath('the working directory', spec.workingDirectory);
  checkPath('the home directory', spec.home);
  checkPath('the output directory', spec.outputDir);
  checkText('PATH', spec.path);
  for (const part of spec.path.split(':')) {
    if (!isAbsolute(part)) throw new Error('every entry of PATH must be an absolute path');
  }
  if (spec.lang !== undefined) checkText('LANG', spec.lang);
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
 * @throws when the label is not a plain name, a path is not absolute, or a value is empty, holds
 *   a control character or would not be read back as it is (half of a surrogate pair, a byte
 *   order mark in front).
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

/** Where the property list of a service lives in an account. */
export function plistPath(home: string, label: string): string {
  if (!LABEL.test(label))
    throw new Error('the service label must be letters, digits, dots, dashes and underscores');
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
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
   * @throws when the list cannot be written, when the loaded service is still loaded after
   *   `STOP_WAIT_MS` (the old list stays then), or when launchd has refused the new one
   *   `START_ATTEMPTS` times.
   */
  install(spec: ServiceSpec): Promise<void>;
  /**
   * Unload the service, the way `stop` unloads it, and remove its property list. Succeeds when
   * there was none.
   * @throws when the service is still loaded after `STOP_WAIT_MS`; the list stays then.
   */
  uninstall(label: string): Promise<void>;
  /** Stop the running daemon, if any, and start it again. @throws when the service is not loaded. */
  restart(label: string): Promise<void>;
  /**
   * Stop the daemon and keep it stopped: unload the service and leave its property list where it
   * is. launchd asks the daemon to stop and kills it after `EXIT_TIMEOUT_SEC` seconds. Resolves
   * once launchd no longer knows the service, and at once when it was not loaded.
   * @throws when the service is still loaded after `STOP_WAIT_MS`.
   */
  stop(label: string): Promise<void>;
  /**
   * Load the service from the property list an earlier `install` wrote, which starts the daemon.
   * Does nothing when the service is loaded already.
   * @throws when there is no property list (the service was never installed), or when launchd
   *   has refused it `START_ATTEMPTS` times.
   */
  start(label: string): Promise<void>;
  /**
   * What launchd says about the service. A service that is being stopped is still loaded, and not
   * running, until its daemon is gone.
   * @throws when launchd cannot be asked: only its own answer that it knows no such service
   *   counts as not loaded.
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
    throw new Error(
      `launchd did not say whether the service is loaded (launchctl print exited with ${result.code})`,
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
    throw new Error(`launchd did not unload the service (launchctl bootout exited with ${result.code})`);
  };

  /** Ask launchd to load the service from `file`, and again when it refuses, `START_ATTEMPTS` times at most. */
  const load = async (label: string, file: string): Promise<void> => {
    let code = 0;
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
      code = (await deps.run(LAUNCHCTL, ['bootstrap', domain, file])).code;
      if (code === 0 || (await status(label)).loaded) return;
      if (attempt < START_ATTEMPTS) await sleep(SERVICE_POLL_MS);
    }
    throw new Error(`launchd did not load the service (launchctl bootstrap exited with ${code})`);
  };

  return {
    status,

    async install(spec) {
      const text = launchdPlist(spec);
      const file = plistPath(deps.home, spec.label);
      mkdirSync(dirname(file), { recursive: true });
      mkdirSync(spec.outputDir, { recursive: true, mode: 0o700 });
      // Beside the list, under a name of its own: what cannot be written fails here, before the
      // service that runs is touched.
      const fresh = freshName(file);
      try {
        writeFresh(fresh, text);
        await letGo(spec.label);
        renameSync(fresh, file);
      } catch (error) {
        removeQuietly(fresh);
        throw error;
      }
      await load(spec.label, file);
    },

    async uninstall(label) {
      const file = plistPath(deps.home, label);
      await letGo(label);
      rmSync(file, { force: true });
      // What an install that was cut off left beside the list goes with it.
      removeQuietly(freshName(file));
    },

    async stop(label) {
      await letGo(label);
    },

    async start(label) {
      if ((await status(label)).loaded) return;
      const file = plistPath(deps.home, label);
      if (!existsSync(file)) throw new Error('the service is not installed');
      await load(label, file);
    },

    async restart(label) {
      const result = await deps.run(LAUNCHCTL, ['kickstart', '-k', target(label)]);
      if (result.code !== 0) {
        throw new Error(
          `launchd did not restart the service (launchctl kickstart exited with ${result.code})`,
        );
      }
    },
  };
}
