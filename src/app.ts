/**
 * The bridge of one machine, put together: configuration and secrets, the store, the connection
 * to the chat service, the agent drivers, and the core that sits between them.
 *
 * This file decides nothing about what a session does. It reads what the machine's owner
 * configured, builds every port from it, hands them to `createRuntime` (`runtime.ts`), which
 * puts the core together, and starts and stops everything in the right order.
 *
 * It names no chat service. Which one the machine has, the configuration says, and `chatOf`
 * (`chat.ts`) turns that into what this file needs of it: the name of its secrets file, which
 * is the one such file of a chat service that is read here, the connection its tokens make, and
 * its name for a line of the log. `createRuntime` takes the rest of it from the configuration
 * in the same way.
 *
 * start: the log is opened first, and a log that cannot be written ends the start with nothing
 * else done. What the previous run left is settled before the first event is taken; events that
 * arrive while that is under way wait. The health file says `connected` only once the bridge
 * takes events. Nothing is sent to chat before the connection has said that its bot is the one
 * the configuration names (`createRuntime` holds it back): a start that fails there has said
 * nothing with the tokens of that bot, and what the previous run left to say is still in the
 * store for a start that can work. From the moment the health file exists, a start that
 * fails says so in it and writes the reason into the log, whether it fails while the bridge is
 * put together (`startApp` rejects) or on its way to the connection (`ready` rejects).
 *
 * a start the connection refuses (`ChatHooks.onRefused`): the connection says itself what is
 * wrong, in a word and in one sentence that says it and what a person does about it. The health
 * file holds both beside `failed` (`Health.why`), so that whoever looks later, when the log has
 * moved on, finds why nothing runs. The sentence is of the connection alone and holds no token,
 * no id and nothing anybody wrote in chat. What the chat service refused a question with stands
 * in the error of the start, which goes into the log as the reason of every start that fails,
 * and nowhere else. A start that fails over anything else leaves no reason in the file.
 *
 * not connected: where the connection says why it is not up (`ChatHooks.onWait` of `chat.ts`),
 * the health file says it beside `starting` and beside `disconnected` (`Health.why`): what the
 * connection waits for, and until when where it names a time, or that the chat service cannot
 * be reached. It says so until the connection says something else or is up, while the bridge
 * starts and while it runs. Beside any other state the file says nothing of a wait.
 *
 * a connection that ends for good (`ChatHooks.onEnded`): the chat service takes the bridge back
 * only once a person has repaired something. When that happens while the bridge takes events,
 * the bridge has failed. The health file says `failed`, and beside it why: that the connection
 * ended, with the reason the connection gave. The log holds the one sentence of the connection
 * that says what happened and what a person does about it, and `App.ended` resolves with it:
 * whoever runs the bridge stops it then, and the stop is the stop of a bridge whose start
 * failed. When it happens while the start is under way, the start has failed, as every start
 * that the connection refuses: `ready` rejects with that sentence, and the health file says why
 * beside `failed` here too.
 *
 * stop: no more events are taken, the connection is closed, every agent is stopped (and killed
 * after a deadline), what is still to be sent gets a moment to leave, the log is closed, and the
 * health file is removed (a daemon that failed leaves it, saying so: one whose start failed, and
 * one whose connection ended for good). A stop that comes before the start is through ends the
 * start as well: no connection is opened and no event is taken after it, and `ready` rejects.
 * Such a stop is not over before what the previous run left running is killed (`createRuntime`
 * waits for the settling that is under way): a daemon that is stopped while it starts does not
 * leave that to the next one.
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
import { createStore } from './adapters/store-file.ts';
import { randomIds, systemClock } from './adapters/system.ts';
import {
  type ChatOverrides,
  type ConnectedBot,
  type ConnectionEnd,
  type ConnectionWait,
  chatOf,
  type StartRefusal,
} from './chat.ts';
import {
  bridgePaths,
  CHAT_SERVICES,
  type Config,
  loadSecrets,
  readConfigFile,
  secretValues,
} from './config.ts';
import type { Bridge } from './core/bridge.ts';
import { canonicalize, inPlace, isProtected } from './core/paths.ts';
import type { AgentKind, Inbound } from './core/types.ts';
import {
  type Health,
  type HealthState,
  type HealthWhy,
  healthFile,
  removeHealth,
  writeHealth,
} from './health.ts';
import type { AgentDriver } from './ports.ts';
import { createRuntime, type RuntimeWaits } from './runtime.ts';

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
   * - the members of `ChatOverrides` (`chat.ts`): the address of a local stand-in for the chat
   *   service, in place of the real one.
   * - `agentEnvironment`: the environment of agent processes, to point them at a fake model.
   * - `sandbox`: the result of the sandbox check, to skip the real one.
   * - `drivers`: agent drivers to use instead of the real ones.
   * - `writeHealth`: writes the health file in place of `writeHealth`, to see every state.
   * - `waits`: waits of the bridge in place of its own (`RuntimeWaits` of `runtime.ts`): the
   *   pace of the outbox, and how long what is still to be sent gets to leave at a stop. A test
   *   names them so that it does not sit out a time whose length shows nothing: they change how
   *   long the bridge waits, and nothing of what it does.
   */
  overrides?: ChatOverrides & {
    agentEnvironment?: typeof agentEnvironment;
    sandbox?: SandboxCheck;
    drivers?: Partial<Record<AgentKind, AgentDriver>>;
    writeHealth?: typeof writeHealth;
    waits?: RuntimeWaits;
  };
};

export type App = {
  /**
   * Resolves when the bridge is connected and takes events, with who its bot is; rejects when it
   * could not start.
   */
  ready: Promise<ConnectedBot>;
  /**
   * Resolves when the connection of the chat service has ended for good while the bridge took
   * events: with the reason, and with the one sentence that says what happened and what a
   * person does about it. By then the health file says so and the log holds the sentence; the
   * bridge is still to be stopped. It never rejects, and stays pending for as long as no such
   * end comes: an end that comes while the start is under way makes `ready` reject instead.
   * A stand-in for a bridge may leave it out.
   */
  ended?: Promise<ConnectionEnd>;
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

/**
 * What the health file says beside a state about why the daemon is not connected (`Health.why`).
 *
 * Beside `failed`: that the connection ended for good, with its reason, when it did; else that
 * the connection refused to start, with its word for what is wrong and its sentence about it,
 * when it did. Beside `starting` and `disconnected`: what the connection waits for, when it
 * said so, with the time it waits until as an ISO time. Beside every other state, and where the
 * connection said nothing, it says nothing. A wait until a time that no date holds is not said.
 *
 * @param wait What the connection said last about why it is not up.
 * @param over How the connection ended for good, once it has.
 * @param refused Why the connection refused to start, once it has.
 */
export function healthWhy(
  state: HealthState,
  wait: ConnectionWait | undefined,
  over: ConnectionEnd | undefined,
  refused?: StartRefusal,
): HealthWhy | undefined {
  if (state === 'failed') {
    if (over !== undefined) return { kind: 'ended', reason: over.reason };
    if (refused === undefined) return undefined;
    return { kind: 'refused', reason: refused.reason, sentence: refused.sentence };
  }
  if ((state !== 'starting' && state !== 'disconnected') || wait === undefined) return undefined;
  if (wait.kind === 'unreachable') return { kind: 'unreachable' };
  const until = new Date(wait.until);
  return Number.isNaN(until.getTime()) ? undefined : { kind: 'session_starts', until: until.toISOString() };
}

/**
 * Start the bridge of this machine.
 *
 * Rejects when the bridge cannot be put together; such a bridge has taken no event and opened no
 * connection. A configuration or a secrets file that cannot be used is found before anything is
 * written. What fails once the health file is written (a state file the bridge cannot start
 * from) is said there: the file then says `failed`, the log holds the reason, and the log is
 * closed. Everything later is reported through `ready`.
 */
export async function startApp(options: AppOptions): Promise<App> {
  const { home, base, version } = options;
  const paths = bridgePaths(home);
  const config: Config = readConfigFile(join(paths.configDir, 'config.json'), { home }, CHAT_SERVICES);
  const service = chatOf(config);
  // The secrets file of the machine's own chat service, and of no other.
  const chatFile = join(paths.configDir, service.secretsFile);
  const chatSecrets = loadSecrets(chatFile);
  const agentSecrets = loadSecrets(join(paths.configDir, 'agent.env'));
  const connect = service.connector(chatSecrets, chatFile);

  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const logger: FileLogger = createFileLogger({
    file: join(paths.stateDir, 'logs', 'bridge.log'),
    // What the secrets files hold that is no secret (a region, a model id) stays readable.
    secrets: [...secretValues(chatSecrets), ...secretValues(agentSecrets)],
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
  });
  // A daemon without a log would connect, take events and leave nothing to read when something
  // goes wrong. Opened now, a log that cannot be written ends the start, before anything else.
  logger.open();

  const clock = systemClock();
  const ids = randomIds();
  const startedAt = new Date(clock.now()).toISOString();
  const healthPath = healthFile(paths.stateDir);
  let sandboxProblem: string | undefined;
  /** The state the health file holds. */
  let fileSays: HealthState = 'starting';
  /** Why the connection is not up, as it said last; undefined when it said nothing, and once it is up. */
  let wait: ConnectionWait | undefined;
  /** How the connection ended for good, once it has. */
  let over: ConnectionEnd | undefined;
  /** Why the connection refused to start, once it has. */
  let refused: StartRefusal | undefined;

  const health = (state: HealthState): void => {
    fileSays = state;
    const body: Health = {
      pid: process.pid,
      version,
      startedAt,
      state,
      updatedAt: new Date(clock.now()).toISOString(),
    };
    if (sandboxProblem !== undefined) body.sandbox = sandboxProblem;
    const why = healthWhy(state, wait, over, refused);
    if (why !== undefined) body.why = why;
    try {
      (options.overrides?.writeHealth ?? writeHealth)(healthPath, body);
    } catch {
      logger.warn('the health file could not be written');
    }
  };

  /**
   * The start failed. The reason goes into the log, where the daemon points for it and where the
   * secrets of this machine are struck out of every line, and the health file says that the start
   * failed where it said that one was under way.
   */
  const startFailed = (error: unknown): void => {
    logger.error('the bridge could not start', {
      error: error instanceof Error ? error.name : 'error',
      message: error instanceof Error ? error.message : '',
    });
    health('failed');
  };

  health('starting');

  // From here on a health file says that a start is under way: whatever fails is said in it.
  try {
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
        // The same view of the file system the bridge judges every request with (`createJudge`).
        inPlace: (fence) => inPlace(fence, io),
        logger,
        claudeConfigDir: join(paths.stateDir, 'claude-home'),
      }),
    };

    // The health file says what the connection says only once the bridge takes events: a start
    // whose bot is not the configured one is connected for a moment, and whoever waits for the
    // file to say `connected` (the deploy) must not take that moment for a bridge that works.
    let connection: 'connected' | 'disconnected' = 'disconnected';
    let takesEvents = false;

    let announceBridge: (value: Bridge) => void = () => {};
    let refuseBridge: (reason: unknown) => void = () => {};
    const bridgeReady = new Promise<Bridge>((resolveBridge, rejectBridge) => {
      announceBridge = resolveBridge;
      refuseBridge = rejectBridge;
    });
    // An event that arrives before the bridge exists waits for it; one that arrives when the start
    // failed is left unacknowledged.
    bridgeReady.catch(() => {});

    let announceEnd: (end: ConnectionEnd) => void = () => {};
    const ended = new Promise<ConnectionEnd>((resolveEnded) => {
      announceEnd = resolveEnded;
    });

    const adapter = await connect({
      logger,
      onInbound: async (inbound: Inbound) => (await bridgeReady).handle(inbound),
      onConnection: (state) => {
        logger.info(`${service.name} connection changed`, { state });
        connection = state;
        // A connection that is up waits for nothing.
        if (state === 'connected') wait = undefined;
        if (takesEvents) health(state);
      },
      onWait: (waiting) => {
        wait = waiting;
        // Said beside the state the file holds, where that is one a daemon waits in.
        if (fileSays === 'starting' || fileSays === 'disconnected') health(fileSays);
      },
      onEnded: (end) => {
        over = end;
        // An end that comes while the start is under way rejects the start, which says the rest.
        if (takesEvents) endedForGood(end);
      },
      onRefused: (refusal) => {
        // The start rejects over it, and the health file says why beside the word that it failed.
        refused = refusal;
      },
      ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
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
      ...(options.overrides?.waits === undefined ? {} : { waits: options.overrides.waits }),
    });

    let stopping: Promise<number> | undefined;
    /**
     * The start failed, or the connection ended for good: the health file keeps saying so, also
     * after the stop.
     */
    let failed = false;

    /**
     * The connection ended for good while the bridge took events. The health file says that the
     * bridge failed and why, the log holds the sentence of the connection about it, and whoever
     * runs the bridge is told, to stop it.
     */
    const endedForGood = (end: ConnectionEnd): void => {
      failed = true;
      logger.error(`${service.name} connection ended for good`, {
        reason: end.reason,
        message: end.sentence,
      });
      health('failed');
      announceEnd(end);
    };

    const ready = (async (): Promise<ConnectedBot> => {
      await runtime.recover();
      // The start does not go on behind a stop. A stop that came meanwhile found no connection to
      // close: the adapter does nothing before its start, and would connect now, with nothing left
      // to close it. (A stop that comes while it connects makes its start reject by itself.)
      if (stopping !== undefined) throw new Error('the bridge was stopped before it had started');
      const identity = await adapter.start();
      announceBridge(runtime.open(identity));
      takesEvents = true;
      health(connection);
      logger.info('the bridge is ready', { version });
      return identity;
    })();

    ready.catch((error: unknown) => {
      refuseBridge(error);
      if (stopping !== undefined) return;
      failed = true;
      startFailed(error);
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
        // a process that is gone. One that failed leaves the file, which says so.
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

    return { ready, ended, stop, report };
  } catch (error) {
    // Nobody gets an app to stop: what this start opened is closed here.
    startFailed(error);
    logger.close();
    throw error;
  }
}
