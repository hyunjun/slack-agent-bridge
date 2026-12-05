/**
 * The bridge of one machine, put together: configuration and secrets, the store, the Slack
 * connection, the agent drivers, and the core that sits between them.
 *
 * This file decides nothing about what a session does. It reads what the machine's owner
 * configured, builds every port from it, hands them to `createRuntime` (`runtime.ts`), which
 * puts the core together, and starts and stops everything in the right order:
 *
 * start: what the previous run left is settled before the first event is taken; events that
 * arrive while that is under way wait.
 *
 * stop: no more events are taken, the connection is closed, every agent is stopped (and killed
 * after a deadline), what is still to be sent gets a moment to leave, the log is closed, and the
 * health file is removed (a daemon whose start failed leaves it, saying so). A stop that comes
 * before the start is through ends the start as well: no connection is opened and no event is
 * taken after it, and `ready` rejects.
 *
 * Nothing of the process's own environment is read here except through `options.base`, which the
 * caller builds from the few variables the service definition names.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { createAwakePort } from './adapters/awake.ts';
import { createClaudeDriver } from './adapters/claude.ts';
import type { BaseEnv } from './adapters/env.ts';
import type { agentEnvironment } from './adapters/launch.ts';
import { createFileLogger, type FileLogger } from './adapters/logger.ts';
import { createPathIo } from './adapters/path-io.ts';
import { createProcessPort } from './adapters/processes.ts';
import { probeSandbox, type SandboxCheck } from './adapters/sandbox-probe.ts';
import { createSlackAdapter, type SlackIdentity } from './adapters/slack.ts';
import { createStore } from './adapters/store-file.ts';
import { randomIds, systemClock } from './adapters/system.ts';
import { bridgePaths, type Config, loadSecrets, readConfigFile } from './config.ts';
import type { Bridge } from './core/bridge.ts';
import { canonicalize, isProtected } from './core/paths.ts';
import type { AgentKind, Inbound } from './core/types.ts';
import { type Health, type HealthState, healthFile, removeHealth, writeHealth } from './health.ts';
import type { AgentDriver } from './ports.ts';
import { createRuntime } from './runtime.ts';

export type AppOptions = {
  /** Home directory of the account the bridge runs as. */
  home: string;
  /** What the machine gives every agent process: PATH, HOME, TMPDIR. */
  base: BaseEnv;
  /** The version of the bridge, for `!version` and the health file. */
  version: string;
  /** Memory of the machine, for the number of turns that may run at once when the configuration names none. */
  totalMemoryBytes: number;
  /** Also receives every log line (a run in the foreground). */
  mirror?: (line: string) => void;
  /**
   * Replacements for tests of the whole bridge. Production passes none.
   * - `slackApiUrl`: a local fake of the Slack API.
   * - `agentEnvironment`: the environment of agent processes, to point them at a fake model.
   * - `sandbox`: the result of the sandbox check, to skip the real one.
   * - `drivers`: agent drivers to use instead of the real ones.
   */
  overrides?: {
    slackApiUrl?: string;
    agentEnvironment?: typeof agentEnvironment;
    sandbox?: SandboxCheck;
    drivers?: Partial<Record<AgentKind, AgentDriver>>;
  };
};

export type App = {
  /** Resolves when the bridge is connected and takes events; rejects when it could not start. */
  ready: Promise<SlackIdentity>;
  /**
   * Stop for good, in the order the top of this file gives. Can be called at any time, also
   * before `ready` has settled, and more than once: every call gets the same answer.
   * @returns The number of agents that had to be killed.
   */
  stop(): Promise<number>;
  /**
   * Record an error that nothing caught, in the bridge's own log, where the secrets of this
   * machine are struck out of every line. Never throws, also after `stop()`.
   */
  report(what: string, error: unknown): void;
};

function required(secrets: Readonly<Record<string, string>>, name: string, file: string): string {
  const value = secrets[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${file} does not set ${name}`);
  return value;
}

/**
 * Start the bridge of this machine.
 *
 * Rejects when the configuration or a secrets file cannot be used; such a bridge has taken no
 * event and written nothing but its log directory. Everything later is reported through `ready`.
 */
export async function startApp(options: AppOptions): Promise<App> {
  const { home, base, version } = options;
  const paths = bridgePaths(home);
  const config: Config = readConfigFile(join(paths.configDir, 'config.json'), { home });
  const slackFile = join(paths.configDir, 'slack.env');
  const slackSecrets = loadSecrets(slackFile);
  const agentSecrets = loadSecrets(join(paths.configDir, 'agent.env'));
  const botToken = required(slackSecrets, 'SLACK_BOT_TOKEN', slackFile);
  const appToken = required(slackSecrets, 'SLACK_APP_TOKEN', slackFile);

  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const logger: FileLogger = createFileLogger({
    file: join(paths.stateDir, 'logs', 'bridge.log'),
    secrets: [...Object.values(slackSecrets), ...Object.values(agentSecrets)],
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
  });

  const clock = systemClock();
  const ids = randomIds();
  const startedAt = new Date(clock.now()).toISOString();
  const healthPath = healthFile(paths.stateDir);
  let sandboxProblem: string | undefined;
  const health = (state: HealthState): void => {
    const body: Health = {
      pid: process.pid,
      version,
      startedAt,
      state,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    if (sandboxProblem !== undefined) body.sandbox = sandboxProblem;
    try {
      writeHealth(healthPath, body);
    } catch {
      logger.warn('the health file could not be written');
    }
  };
  health('starting');

  const store = createStore({ file: join(paths.stateDir, 'state.json'), clock });
  const io = createPathIo({ home });

  // Asked before anything is built: whether an agent can be started at all depends on it.
  const sandbox: SandboxCheck = options.overrides?.sandbox ?? (await probeSandbox({ path: base.path }));
  if (!sandbox.ok) {
    sandboxProblem = sandbox.reason;
    health('starting');
  }

  const drivers: Partial<Record<AgentKind, AgentDriver>> = options.overrides?.drivers ?? {
    claude: createClaudeDriver({
      isProtected: (path, fence) => isProtected(path, fence, io),
      canonicalize: (path) => canonicalize(path, io),
      logger,
      claudeConfigDir: join(paths.stateDir, 'claude-home'),
    }),
  };

  let announceBridge: (value: Bridge) => void = () => {};
  let refuseBridge: (reason: unknown) => void = () => {};
  const bridgeReady = new Promise<Bridge>((resolveBridge, rejectBridge) => {
    announceBridge = resolveBridge;
    refuseBridge = rejectBridge;
  });
  // An event that arrives before the bridge exists waits for it; one that arrives when the start
  // failed is left unacknowledged.
  bridgeReady.catch(() => {});

  const adapter = createSlackAdapter({
    botToken,
    appToken,
    logger,
    ...(options.overrides?.slackApiUrl === undefined ? {} : { slackApiUrl: options.overrides.slackApiUrl }),
    onInbound: async (inbound: Inbound) => (await bridgeReady).handle(inbound),
    onConnection: (state) => {
      logger.info('slack connection changed', { state });
      health(state);
    },
  });

  const awake = createAwakePort({ logger });
  const runtime = createRuntime({
    config,
    home,
    version,
    totalMemoryBytes: options.totalMemoryBytes,
    base,
    agentSecrets,
    sandbox,
    io,
    chat: adapter.chat,
    store,
    clock,
    ids,
    logger,
    drivers,
    processes: createProcessPort(),
    ...(awake === undefined ? {} : { awake }),
    ...(options.overrides?.agentEnvironment === undefined
      ? {}
      : { agentEnvironment: options.overrides.agentEnvironment }),
  });

  let stopping: Promise<number> | undefined;
  /** The start failed: the health file keeps saying so, also after the stop. */
  let failed = false;

  const ready = (async (): Promise<SlackIdentity> => {
    await runtime.recover();
    // The start does not go on behind a stop. A stop that came meanwhile found no connection to
    // close: the adapter does nothing before its start, and would connect now, with nothing left
    // to close it. (A stop that comes while it connects makes its start reject by itself.)
    if (stopping !== undefined) throw new Error('the bridge was stopped before it had started');
    const identity = await adapter.start();
    announceBridge(runtime.open(identity));
    logger.info('the bridge is ready', { version });
    return identity;
  })();

  ready.catch((error: unknown) => {
    refuseBridge(error);
    if (stopping !== undefined) return;
    // The daemon points at this log for the reason, so the reason is written, in the log that
    // strikes the secrets of this machine out of every line.
    logger.error('the bridge could not start', {
      error: error instanceof Error ? error.name : 'error',
      message: error instanceof Error ? error.message : '',
    });
    failed = true;
    health('failed');
  });

  const stop = (): Promise<number> => {
    stopping ??= (async () => {
      if (!failed) health('stopping');
      logger.info('the bridge is stopping');
      runtime.close();
      await adapter.stop().catch(() => {});
      const killed = await runtime.stop();
      logger.info('the bridge has stopped', { killed });
      logger.close();
      // A daemon that stopped in order leaves no health file behind: what it says would be about
      // a process that is gone. One whose start failed leaves the file, which says so.
      if (!failed) removeHealth(healthPath);
      return killed;
    })();
    return stopping;
  };

  const report = (what: string, error: unknown): void => {
    try {
      const name = error instanceof Error ? error.name : typeof error;
      const message = error instanceof Error ? error.message : '';
      logger.error(what, { error: name, message });
    } catch {
      // The log is gone or the error cannot be read: there is nowhere left to say so.
    }
  };

  return { ready, stop, report };
}
