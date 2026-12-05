/**
 * The bridge as a launchd agent of the owner's account on macOS: started at login, restarted when
 * it exits, with an environment that is written down here and nowhere else.
 *
 * The environment matters. Everything an agent process inherits starts from the daemon's own
 * environment, so the service definition names exactly what the daemon gets (PATH, HOME, LANG) and
 * launchd adds nothing from a login shell: no credentials of an interactive session can leak in.
 *
 * `launchdPlist` is pure. `createLaunchdService` talks to `launchctl` through an injected runner.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** The label the bridge registers under, by default. One bridge per account. */
export const DEFAULT_SERVICE_LABEL = 'slack-agent-bridge';

/** Seconds launchd waits after asking the daemon to stop before it kills it. */
export const EXIT_TIMEOUT_SEC = 90;

/** Seconds launchd waits before it starts the daemon again after an exit. */
export const THROTTLE_SEC = 10;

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

function checkPath(what: string, value: string): void {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${what} must be an absolute path`);
  if (CONTROL.test(value)) throw new Error(`${what} must not hold control characters`);
}

function checkText(what: string, value: string): void {
  if (typeof value !== 'string' || value === '') throw new Error(`${what} must not be empty`);
  if (CONTROL.test(value)) throw new Error(`${what} must not hold control characters`);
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
 * - Its environment is exactly PATH, HOME and LANG as given (LANG defaults to `en_US.UTF-8`), and
 *   files it creates are readable by the owner only (umask 077).
 * - Every value is written as XML text, so no path or argument can add a key.
 *
 * @throws when the label is not a plain name, a path is not absolute, or a value is empty or
 *   holds a control character.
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
};

const LAUNCHCTL = '/bin/launchctl';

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
   * is unloaded first, so the new definition takes effect.
   * @throws when the list cannot be written or launchd refuses to load it.
   */
  install(spec: ServiceSpec): Promise<void>;
  /** Unload the service and remove its property list. Succeeds when there was none. */
  uninstall(label: string): Promise<void>;
  /** Stop the running daemon, if any, and start it again. @throws when the service is not loaded. */
  restart(label: string): Promise<void>;
  status(label: string): Promise<ServiceStatus>;
};

/** The bridge's service in launchd, for the account `uid`. */
export function createLaunchdService(deps: LaunchdDeps): LaunchdService {
  const domain = `gui/${deps.uid}`;
  const target = (label: string): string => `${domain}/${label}`;

  const status = async (label: string): Promise<ServiceStatus> => {
    const result = await deps.run(LAUNCHCTL, ['print', target(label)]);
    return result.code === 0 ? parseStatus(result.stdout) : { loaded: false };
  };

  const unload = async (label: string): Promise<void> => {
    if (!(await status(label)).loaded) return;
    const result = await deps.run(LAUNCHCTL, ['bootout', target(label)]);
    if (result.code !== 0 && (await status(label)).loaded) {
      throw new Error(`launchd did not unload the service (launchctl bootout exited with ${result.code})`);
    }
  };

  return {
    status,

    async install(spec) {
      const text = launchdPlist(spec);
      const file = plistPath(deps.home, spec.label);
      mkdirSync(dirname(file), { recursive: true });
      mkdirSync(spec.outputDir, { recursive: true, mode: 0o700 });
      await unload(spec.label);
      writeFileSync(file, text, { mode: 0o644 });
      const result = await deps.run(LAUNCHCTL, ['bootstrap', domain, file]);
      if (result.code !== 0) {
        throw new Error(`launchd did not load the service (launchctl bootstrap exited with ${result.code})`);
      }
    },

    async uninstall(label) {
      await unload(label);
      rmSync(plistPath(deps.home, label), { force: true });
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
