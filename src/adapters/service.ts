/**
 * What the two service adapters share: the definition of the bridge's service as the command line
 * hands it over, the answers of a service manager, and the times both managers are given.
 *
 * `service-launchd.ts` is the bridge as a launchd agent on macOS, `service-systemd.ts` as a
 * systemd user service on Linux. Each writes the definition in its manager's own form and offers
 * the same operations with the same meaning of their answers.
 */

/** The label the bridge registers under, by default. One bridge per account. */
export const DEFAULT_SERVICE_LABEL = 'slack-agent-bridge';

/** Seconds the service manager waits after asking the daemon to stop before it kills it. */
export const EXIT_TIMEOUT_SEC = 90;

/** Seconds the service manager waits before it starts the daemon again after an exit. */
export const THROTTLE_SEC = 10;

/**
 * How long `stop` waits for the service manager to let go of the service: the daemon's time to
 * stop, and a little more. `start` waits as long, at most, for a service that is loaded and not
 * running to be running or gone.
 */
export const STOP_WAIT_MS = (EXIT_TIMEOUT_SEC + 10) * 1000;

/** How often `stop` and `start` look again. `install` and `uninstall` wait and ask the same way. */
export const SERVICE_POLL_MS = 500;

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
  /** Where the service manager writes what the daemon prints outside its own log (a crash before the log opens). */
  outputDir: string;
};

/** What the installed definition of a service runs. */
export type InstalledProgram = {
  /** The Node binary that runs the daemon. */
  node: string;
  /** The daemon's entry file. */
  entry: string;
  /** Arguments after the entry file. */
  args: string[];
};

/** What a command answered. */
export type CommandResult = { code: number; stdout: string; stderr: string };

/** Runs a program and resolves with what it answered, also when it failed. */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<CommandResult>;

/**
 * What the service manager says about the service. Loaded is not running: the manager holds a
 * loaded service up, and its daemon runs or does not at this moment.
 */
export type ServiceStatus =
  | { loaded: false }
  | { loaded: true; running: boolean; pid?: number; lastExitCode?: number };
