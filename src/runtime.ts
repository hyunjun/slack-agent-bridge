/**
 * The session runtime of one machine, put together from its ports: the outbox, the session
 * runner and the bridge, with the configuration turned into what each of them needs.
 *
 * `startApp` (`app.ts`) builds the ports from the machine (the connection to the chat service,
 * the state file, the agent drivers) and hands them here; the scenario tests hand in stand-ins.
 * Everything between the ports is the same code in both, so what the scenarios show holds for
 * the daemon.
 *
 * Which chat service the machine has, its configuration says, and the runtime reads it once
 * (`chatOf` of `chat.ts`): who the owner is, where the owner is spoken to outside a task, which
 * bot may connect, and the chat profile. It names no chat service itself.
 *
 * The runtime writes for one chat profile (`core/profile.ts`): the one of the chat service the
 * configuration names, unless its caller names another. It is read here once and handed on from
 * here: its renderer to the session runner and the bridge, what it says of the id of a message,
 * of a deletion and of a mention that an edit adds to the bridge, its pace to the outbox, and
 * what it has an agent told about formatting to what an agent is opened with. Nothing behind
 * the runtime names a chat profile of its own. The bridge is told that the id of a message is a
 * time only where the chat profile says exactly that: one that does not say has no id read as a
 * time. In the same way it is told that a deletion names no author, and that a mention that an
 * edit adds notifies, only where the chat profile says exactly that: under one that does not
 * say, a deletion that names no user is dropped, and no mention is added by an edit.
 *
 * The life of a runtime, in order:
 *
 * 1. `createRuntime(parts)` builds it. Nothing is read, sent or started yet.
 * 2. `recover()` settles what the previous run left: what was still to be sent is queued again
 *    (`Outbox.recover`), then the sessions are settled (`Sessions.recover`): what they left
 *    running is killed at once, whatever the chat service does. It comes before the first event
 *    is taken. Nothing is sent to chat yet: every request to the chat port waits for step 3, in
 *    the order it was made, and what is to be kept is in the store meanwhile.
 * 3. `open(identity)`, once the connection says who the bot is, makes the bridge: from here on
 *    events can be handed to it, and what waited for chat leaves. It throws when the bot that
 *    connected is not the one the configuration names (`ChatService.ownerOf`); nothing is taken
 *    then and nothing is ever sent with its tokens: what the previous run left to say stays in
 *    the store, for a start that can work. The bridge takes up the tasks the previous run left
 *    waiting for their project: each has the lifetime of an approval (`limits.approvalTtlSec`),
 *    counted from the message that asked for it. The owner is told that the bridge is up, at
 *    most once in `ANNOUNCE_EVERY_MS`, in the conversation the bridge speaks to the owner in
 *    outside a task (`ChatService.ownerChannel`). Where the configuration names that
 *    conversation, the owner is told from the first start on. Where it does not, it is the
 *    conversation of the owner's direct messages with the bot, and the owner is told once the
 *    bridge knows which that is: from the first direct message on.
 * 4. `close()`: the bridge takes no more events, and the timers of the tasks that wait for their
 *    project are stopped. The caller closes the connection after it.
 * 5. `stop()`: every agent is stopped, and killed when it has not ended after
 *    `SHUTDOWN_AGENTS_MS`. A `recover()` that is still under way is waited for, however early
 *    the stop comes: the runtime is not over before what the previous run left running is
 *    killed and its sessions are settled (`ProcessPort` bounds how long a kill takes). What is
 *    still to be sent gets `SHUTDOWN_SEND_MS` to leave (a runtime that was never opened lets
 *    none of it leave and does not wait for it); then nothing is sent any more.
 *    Where a message of a session is posted in that time, its place is still recorded
 *    (`Sessions.shutdown`): the card of a request that the stop cancelled is replaced by its
 *    outcome, in the same stop where the time allows, and the header of a task keeps its place
 *    for the next run. Of what did not leave, the messages that matter beyond the moment
 *    (answers, notices of a stop, the last state of an activity message, the replacement of an
 *    activity message that a previous run left open, of the card of a request that was decided
 *    or that a start or the stop cancelled, and the redraw of the header of a task) are in the
 *    store and are sent by the next run; the rest is dropped. No timer of the runtime is left
 *    behind.
 *
 * A machine whose sandbox does not work starts no agent at all: a new task is refused with the
 * reason where it names its project, and a session that exists cannot be opened.
 *
 * Why a project or a session cannot be opened reaches the owner as it is thrown here, so only a
 * sentence for the owner is thrown (`LaunchError`). Anything else that goes wrong while what an
 * agent is opened with is built (an `agent.env` that holds a variable no agent may get) is
 * logged by its kind, and the owner is told `NO_LAUNCH`.
 *
 * Two of the times above are waits a test of the whole bridge would have to sit out: the pace
 * its chat profile gives the outbox, and `SHUTDOWN_SEND_MS`. Such a test names shorter ones
 * (`RuntimeWaits`). The daemon names none, and a runtime that is handed none waits by its own.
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
import { sha256 } from './adapters/system.ts';
import { type ConnectedBot, chatOf } from './chat.ts';
import { type Config, defaultMaxRunningTurns } from './config.ts';
import { type Bridge, createBridge, OWNER_DM_KEY, type Projects } from './core/bridge.ts';
import { createOutbox, type Outbox } from './core/outbox.ts';
import type { PathIo } from './core/paths.ts';
import type { ChatProfile } from './core/profile.ts';
import { cardMessage, createRenderer } from './core/renderer.ts';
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
 * How long messages that are still waiting get to leave when the bridge shuts down. It is sized
 * for the pace of the chat profiles the daemon names: one message a second goes into a
 * conversation, and a session whose turn was cut says up to three things (the last state of its
 * activity message, that it was stopped, its control card), so this is room for the sessions of
 * a machine that runs four turns at once.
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

/**
 * Waits of a runtime in place of its own, for a test of the whole bridge that would otherwise
 * have to sit them out. Nothing else is for it: a wait that is named here changes how long the
 * runtime waits and nothing of what it does. The daemon names none. A wait that is no time (no
 * finite number of milliseconds, or one below zero) is not taken: the runtime waits by its own.
 */
export type RuntimeWaits = {
  /**
   * The pace of the outbox: each member that is named stands in the place of the one the chat
   * profile gives (`ChatProfile.pace`), and the others stay the chat profile's.
   */
  pace?: Partial<ChatProfile['pace']>;
  /** How long what is still to be sent gets to leave at a stop, in place of `SHUTDOWN_SEND_MS`. */
  shutdownSendMs?: number;
};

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
  /**
   * The chat profile of the chat service behind `chat`: how the runtime writes for it, how much
   * fits into one of its messages, and how fast it may be sent to. Absent means the chat profile
   * of the chat service the configuration names.
   */
  profile?: ChatProfile;
  /** Waits in place of the runtime's own; a test of the whole bridge names them. Absent means none. */
  waits?: RuntimeWaits;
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
   * @throws when the bot that connected is not the one the configuration names.
   */
  open(identity: ConnectedBot): Bridge;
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

/**
 * The chat port as the outbox gets it: no request reaches the chat service before `open()`.
 * A request that is made earlier waits and goes out then, in the order the requests were made.
 * After `shut()` a request that still waits never goes out, and `open()` does nothing.
 */
function held(chat: ChatPort): { chat: ChatPort; open(): void; shut(): void; isOpen(): boolean } {
  let state: 'held' | 'open' | 'shut' = 'held';
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Open, a request goes straight through: the outbox sees the chat port itself.
  const pass = <T>(request: () => Promise<T>): Promise<T> =>
    state === 'open' ? request() : opened.then(request);
  return {
    chat: {
      post: (to, message) => pass(() => chat.post(to, message)),
      update: (ref, message) => pass(() => chat.update(ref, message)),
      react: (ref, emoji) => pass(() => chat.react(ref, emoji)),
      upload: (to, file) => pass(() => chat.upload(to, file)),
    },
    open() {
      if (state !== 'held') return;
      state = 'open';
      release();
    },
    shut() {
      // What waits goes on waiting for a promise that never resolves.
      if (state === 'held') state = 'shut';
    },
    isOpen: () => state === 'open',
  };
}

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

  // The one place the runtime reads its chat service and its chat profile: everything below is
  // handed what it needs of them.
  const service = chatOf(config);
  const profile = parts.profile ?? service.profile;
  const renderer = createRenderer(profile);

  const launchDeps: LaunchDeps = {
    config,
    env: { home },
    io,
    base,
    agentSecrets,
    logger,
    formattingRule: profile.formattingRule,
  };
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

  // Nothing is said with the tokens of a bot that is not known to be the configured one: see
  // step 3 of the header.
  const gate = held(parts.chat);
  // The pace is the chat profile's, but for a member a test of the whole bridge names. A wait
  // that is no time is not taken: the outbox keeps its own pace then, and so does the stop here.
  const pace = { ...profile.pace, ...parts.waits?.pace };
  const named = parts.waits?.shutdownSendMs;
  const sendMs = typeof named === 'number' && Number.isFinite(named) && named >= 0 ? named : SHUTDOWN_SEND_MS;
  const made = createOutbox({ chat: gate.chat, store, clock, ids, logger, options: pace });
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
    ownerUserId: service.ownerUserId,
    limits,
    autoAvailable: sandbox.ok,
    launch,
    judge: createJudge(io),
    digest: sha256,
    renderer,
  });

  let bridge: Bridge | undefined;

  /** The settling of what the previous run left, while it is under way. */
  let recovering: Promise<void> | undefined;

  /**
   * Tell the owner that the bridge is up, in the conversation the bridge speaks to the owner in
   * outside a task: the one the chat service names, and where it names none, the one the store
   * holds from the owner's first direct message. A machine that knows no such conversation never
   * heard from its owner and stays silent, and so does a bridge that said it less than
   * `ANNOUNCE_EVERY_MS` ago: a daemon that the service manager starts again and again must not
   * notify the owner each time.
   */
  const announce = (): void => {
    try {
      const channel = service.ownerChannel ?? store.getValue(OWNER_DM_KEY);
      if (typeof channel !== 'string' || channel === '') return;
      const now = clock.now();
      const last = Number(store.getValue(ANNOUNCED_KEY));
      if (Number.isFinite(last) && now - last >= 0 && now - last < ANNOUNCE_EVERY_MS) return;
      store.setValue(ANNOUNCED_KEY, String(now));
      const card = renderer.withMention(
        renderer.notices.started(config.machine.name, version),
        service.ownerUserId,
      );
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
      const settling = sessions.recover();
      recovering = settling;
      try {
        await settling;
      } finally {
        if (recovering === settling) recovering = undefined;
      }
    },

    open(identity) {
      // It throws for a bot that is not the configured one, before anything is let through.
      const owner = service.ownerOf(identity);
      gate.open();
      bridge = createBridge({
        owner,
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
        // A task waits for the owner to choose its project as long as a request waits for an answer.
        approvalTtlMs: limits.approvalTtlMs,
        maxRunningTurns: limits.maxRunningTurns,
        renderer,
        // Said in every case: a bridge that is told nothing reads the id as a time, so a chat
        // profile that does not say is handed on as one whose ids are no time.
        messageIdIsTime: profile.messageIdIsTime === true,
        // Said in every case as well: a deletion that names no user counts only where the chat
        // profile says exactly that a deletion names no author, and a mention is added by an
        // edit only where it says exactly that such a mention notifies.
        deletionNamesAuthor: profile.deletionNamesAuthor !== false,
        editNotifies: profile.editNotifies === true,
      });
      // A runtime that was stopped tells nobody that it is up: the word could not leave.
      if (gate.isOpen()) announce();
      return bridge;
    },

    bridge: () => bridge,

    close() {
      bridge?.close();
    },

    async stop() {
      const killed = await sessions.shutdown(SHUTDOWN_AGENTS_MS);
      // A stop that comes while what the previous run left is being settled does not end the
      // runtime before that run's processes are killed: see step 5 of the header.
      if (recovering !== undefined) await recovering.catch(() => {});
      if (gate.isOpen()) {
        let cancelDeadline: () => void = () => {};
        await Promise.race([
          // Asked twice: the first answers for the moment the last item left, and what its
          // sender handed in on being told (the line that replaces a card that left just now)
          // is what the second waits for.
          outbox.drained().then(() => outbox.drained()),
          new Promise<void>((resolveWait) => {
            cancelDeadline = clock.after(sendMs, resolveWait);
          }),
        ]);
        // When everything left in time, the deadline is not left to run out behind the stop.
        cancelDeadline();
      }
      // A runtime that was never opened lets nothing leave, now or later: there is nothing to wait for.
      gate.shut();
      outbox.stop();
      return killed;
    },
  };
}
