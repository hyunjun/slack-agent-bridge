/**
 * The session runtime of one machine, put together from its ports: the outbox, the session
 * runner and the bridge, with the configuration turned into what each of them needs.
 *
 * `startApp` (`app.ts`) builds the ports from the machine (the Slack connection, the state file,
 * the agent drivers) and hands them here; the scenario tests hand in stand-ins. Everything
 * between the ports is the same code in both, so what the scenarios show holds for the daemon.
 *
 * The life of a runtime, in order:
 *
 * 1. `createRuntime(parts)` builds it. Nothing is read, sent or started yet.
 * 2. `recover()` settles what the previous run left: what was still to be sent is queued again
 *    (`Outbox.recover`), then the sessions are settled (`Sessions.recover`). It comes before the
 *    first event is taken.
 * 3. `open(identity)`, once the connection says who the app is, makes the bridge: from here on
 *    events can be handed to it. It throws when the tokens belong to another workspace than the
 *    configuration names; nothing is taken then. The owner is told that the bridge is up, in the
 *    conversation of their direct messages with the bot, once the bridge knows which that is
 *    (from the first direct message on), and at most once in `ANNOUNCE_EVERY_MS`.
 * 4. `close()`: the bridge takes no more events. The caller closes the connection after it.
 * 5. `stop()`: every agent is stopped, and killed when it has not ended after
 *    `SHUTDOWN_AGENTS_MS`; what is still to be sent gets `SHUTDOWN_SEND_MS` to leave; then
 *    nothing is sent any more. Of what did not leave, the messages that matter beyond the moment
 *    (answers, notices of a stop, the last state of an activity message, the replacement of an
 *    activity message that a previous run left open) are in the store and are sent by the next
 *    run; the rest is dropped. No timer of the runtime is left behind.
 *
 * A machine whose sandbox does not work starts no agent at all: a new task is refused with the
 * reason where it names its project, and a session that exists cannot be opened.
 *
 * Why a project or a session cannot be opened reaches the owner as it is thrown here, so only a
 * sentence for the owner is thrown (`LaunchError`). Anything else that goes wrong while what an
 * agent is opened with is built (an `agent.env` that holds a variable no agent may get) is
 * logged by its kind, and the owner is told `NO_LAUNCH`.
 */

import type { BaseEnv } from './adapters/env.ts';
import {
  type agentEnvironment,
  createJudge,
  createLaunch,
  createProjects,
  type LaunchDeps,
  LaunchError,
} from './adapters/launch.ts';
import type { SandboxCheck } from './adapters/sandbox-probe.ts';
import type { SlackIdentity } from './adapters/slack.ts';
import { sha256 } from './adapters/system.ts';
import { type Config, defaultMaxRunningTurns } from './config.ts';
import { type Bridge, createBridge, OWNER_DM_KEY, type Projects } from './core/bridge.ts';
import { createOutbox, type Outbox } from './core/outbox.ts';
import type { PathIo } from './core/paths.ts';
import { cardMessage, notices, withMention } from './core/render.ts';
import { createSessions, type Launch, type Sessions, type SessionsDeps } from './core/sessions.ts';
import type { AgentKind, SessionRecord } from './core/types.ts';
import type { AgentDriver, AwakePort, ChatPort, Clock, IdGen, Logger, ProcessPort, Store } from './ports.ts';

/**
 * How long agents get to stop when the bridge shuts down, before they are killed. Shorter than
 * `CLOSE_TIMEOUT_MS`, so that an agent that does not end is killed by the shutdown, which counts
 * it, and not by the runner's own deadline for a close.
 */
export const SHUTDOWN_AGENTS_MS = 40_000;

/**
 * How long messages that are still waiting get to leave when the bridge shuts down. One message
 * a second goes into a conversation, and a session whose turn was cut says up to three things
 * (the last state of its activity message, that it was stopped, its control card), so this is
 * room for the sessions of a machine that runs four turns at once.
 */
export const SHUTDOWN_SEND_MS = 15_000;

/** How long an agent may take to open. */
export const OPEN_TIMEOUT_MS = 60_000;

/** How long an agent may take to end after it was told to close. */
export const CLOSE_TIMEOUT_MS = 45_000;

/** How long the bridge keeps quiet about a start after it told the owner of one. */
export const ANNOUNCE_EVERY_MS = 10 * 60_000;

/** The key under which the store keeps when the owner was last told that the bridge is up. */
export const ANNOUNCED_KEY = 'started.announced';

/** What the owner is told where an agent cannot be started because the sandbox does not work. */
export const NO_SANDBOX =
  '이 머신에서 샌드박스가 동작하지 않아 에이전트를 시작할 수 없습니다. doctor 명령으로 원인을 확인해 주세요.';

/**
 * What the owner is told where an agent cannot be started because what it is opened with cannot
 * be built. The reason is one `doctor` finds: it is no sentence, and can name what a chat thread
 * should not show.
 */
export const NO_LAUNCH = '에이전트를 시작할 준비를 하지 못했습니다. doctor 명령으로 원인을 확인해 주세요.';

export type RuntimeParts = {
  config: Config;
  /** Home directory of the account the bridge runs as. */
  home: string;
  /** The version of the bridge, for `!version`. */
  version: string;
  /** Memory of the machine, for the number of turns that may run at once when the configuration names none. */
  totalMemoryBytes: number;
  /** What the machine gives every agent process: PATH, HOME, TMPDIR. */
  base: BaseEnv;
  /** The content of `agent.env`. */
  agentSecrets: Readonly<Record<string, string>>;
  /** Whether the sandbox works on this machine. Without it no agent is started. */
  sandbox: SandboxCheck;
  io: PathIo;
  chat: ChatPort;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  drivers: Partial<Record<AgentKind, AgentDriver>>;
  processes: ProcessPort;
  awake?: AwakePort;
  /** Builds the environment of agent processes in place of the real one; tests point agents at a stand-in model. */
  agentEnvironment?: typeof agentEnvironment;
  /** Wraps the outbox before anything uses it; tests watch what is on its way. */
  wrapOutbox?: (outbox: Outbox) => Outbox;
};

export type Runtime = {
  outbox: Outbox;
  sessions: Sessions;
  projects: Projects;
  /** The limits as the runner got them, in milliseconds. */
  limits: SessionsDeps['limits'];
  /** Settle what the previous run left. Step 2 of the header. */
  recover(): Promise<void>;
  /**
   * Make the bridge. Step 3 of the header.
   * @throws when the tokens belong to another workspace than the configuration names.
   */
  open(identity: SlackIdentity): Bridge;
  /** The bridge, once `open` made it. */
  bridge(): Bridge | undefined;
  /** Take no more events. Step 4 of the header. Does nothing before `open`. */
  close(): void;
  /**
   * Stop the agents and let what is still to be sent leave. Step 5 of the header.
   * @returns The number of agents that had to be killed.
   */
  stop(): Promise<number>;
};

/** The limits of a configuration as the session runner takes them, in milliseconds. */
export function limitsOf(config: Config, totalMemoryBytes: number): SessionsDeps['limits'] {
  return {
    idleCloseMs: config.limits.idleCloseSec * 1000,
    approvalReminderMs: config.limits.approvalReminderSec * 1000,
    approvalTtlMs: config.limits.approvalTtlSec * 1000,
    turnTimeoutMs: config.limits.turnTimeoutMin * 60_000,
    mentionAfterMs: config.notify.mentionAfterSec * 1000,
    dailyTokenCap: config.limits.dailyTokenCap,
    maxRunningTurns: config.limits.maxRunningTurns ?? defaultMaxRunningTurns(totalMemoryBytes),
    openTimeoutMs: OPEN_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  };
}

/** Put the runtime of one machine together. See the header. */
export function createRuntime(parts: RuntimeParts): Runtime {
  const { config, home, version, base, agentSecrets, sandbox, io, store, clock, ids, logger, drivers } =
    parts;

  if (!sandbox.ok) {
    logger.error('the sandbox does not work on this machine; no agent will be started', {
      reason: sandbox.reason,
    });
  }
  const refuseWithoutSandbox = (): void => {
    if (!sandbox.ok) throw new LaunchError(NO_SANDBOX);
  };

  const launchDeps: LaunchDeps = { config, env: { home }, io, base, agentSecrets, logger };
  const configured = createProjects(launchDeps);
  const projects: Projects = {
    ...configured,
    open: (alias) => {
      refuseWithoutSandbox();
      return configured.open(alias);
    },
  };

  const buildLaunch = createLaunch(launchDeps);
  const buildEnvironment = parts.agentEnvironment;
  const launch = (record: SessionRecord): Launch => {
    refuseWithoutSandbox();
    try {
      const built = buildLaunch(record);
      if (buildEnvironment === undefined) return built;
      const region = config.agents[record.agent]?.region ?? '';
      return { ...built, env: buildEnvironment(base, record.agent, region, agentSecrets) };
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      // The runner hands the text of what is thrown here to the owner. This text was written
      // for nobody: it names variables of `agent.env`, or is the message of a mistake.
      try {
        logger.error('what an agent is opened with could not be built', {
          sessionId: record.id,
          error: error instanceof Error ? error.name : typeof error,
        });
      } catch {
        // A logger that fails must not put its own words in the place of the sentence.
      }
      throw new LaunchError(NO_LAUNCH);
    }
  };

  const limits = limitsOf(config, parts.totalMemoryBytes);

  const made = createOutbox({ chat: parts.chat, store, clock, ids, logger });
  const outbox = parts.wrapOutbox === undefined ? made : parts.wrapOutbox(made);
  const sessions = createSessions({
    drivers,
    outbox,
    store,
    clock,
    ids,
    logger,
    processes: parts.processes,
    ...(parts.awake === undefined ? {} : { awake: parts.awake }),
    machine: config.machine.name,
    home,
    ownerUserId: config.slack.ownerUserId,
    limits,
    autoAvailable: sandbox.ok,
    launch,
    judge: createJudge(io),
    digest: sha256,
  });

  let bridge: Bridge | undefined;

  /**
   * Tell the owner that the bridge is up. A machine that never heard from its owner stays silent,
   * and so does a bridge that said it less than `ANNOUNCE_EVERY_MS` ago: a daemon that the service
   * manager starts again and again must not notify the owner each time.
   */
  const announce = (): void => {
    try {
      const channel = store.getValue(OWNER_DM_KEY);
      if (typeof channel !== 'string' || channel === '') return;
      const now = clock.now();
      const last = Number(store.getValue(ANNOUNCED_KEY));
      if (Number.isFinite(last) && now - last >= 0 && now - last < ANNOUNCE_EVERY_MS) return;
      store.setValue(ANNOUNCED_KEY, String(now));
      const card = withMention(notices.started(config.machine.name, version), config.slack.ownerUserId);
      void outbox.post({ channel }, cardMessage(card));
    } catch {
      logger.warn('the owner could not be told that the bridge is up');
    }
  };

  return {
    outbox,
    sessions,
    projects,
    limits,

    async recover() {
      outbox.recover();
      await sessions.recover();
    },

    open(identity) {
      if (identity.teamId !== config.slack.teamId) {
        throw new Error('the Slack tokens belong to another workspace than the configuration names');
      }
      bridge = createBridge({
        owner: { teamId: config.slack.teamId, ownerUserId: config.slack.ownerUserId, appId: identity.appId },
        selfUserId: identity.botUserId,
        machine: config.machine.name,
        home,
        version,
        sessions,
        outbox,
        store,
        clock,
        ids,
        logger,
        projects,
        agents: Object.keys(drivers) as AgentKind[],
        defaultAgent: config.defaults.agent,
        autoAvailable: sandbox.ok,
        maxRunningTurns: limits.maxRunningTurns,
      });
      announce();
      return bridge;
    },

    bridge: () => bridge,

    close() {
      bridge?.close();
    },

    async stop() {
      const killed = await sessions.shutdown(SHUTDOWN_AGENTS_MS);
      let cancelDeadline: () => void = () => {};
      await Promise.race([
        outbox.drained(),
        new Promise<void>((resolveWait) => {
          cancelDeadline = clock.after(SHUTDOWN_SEND_MS, resolveWait);
        }),
      ]);
      // When everything left in time, the deadline is not left to run out behind the stop.
      cancelDeadline();
      outbox.stop();
      return killed;
    },
  };
}
