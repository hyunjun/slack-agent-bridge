/**
 * The session runtime of one machine, put together from its ports: the session runner, and for
 * each chat service of the machine a front, the bridge's side of that chat service: its outbox
 * and its bridge, with the configuration turned into what each of them needs.
 *
 * `startApp` (`app.ts`) builds the ports from the machine (the connection to the chat service,
 * the state file, the agent drivers) and hands them here; the scenario tests hand in stand-ins.
 * Everything between the ports is the same code in both, so what the scenarios show holds for
 * the daemon.
 *
 * Which chat services the machine has, its configuration says, and the runtime reads it once
 * (`chatsOf` of `chat.ts`): for each of them, who the owner is, where the owner is spoken to
 * outside a task, which bot may connect, and the chat profile. It names no chat service itself.
 *
 * A front writes for one chat profile (`core/profile.ts`): the one of its chat service, and for
 * the first chat service of the machine the one the caller of the runtime names, where it names
 * one. It is read here once and handed on from here: its renderer to the session runner and the
 * bridge, what it says of the id of a message, of a deletion and of a mention that an edit adds
 * to the bridge, its pace to the outbox, and what it has an agent told about formatting to what
 * an agent of a task of that chat service is opened with. Nothing behind the runtime names a
 * chat profile of its own. The bridge is told that the id of a message is a time only where the
 * chat profile says exactly that: one that does not say has no id read as a time. In the same
 * way it is told that a deletion names no author, and that a mention that an edit adds
 * notifies, only where the chat profile says exactly that: under one that does not say, a
 * deletion that names no user is dropped, and no mention is added by an edit.
 *
 * ## One chat service, or several
 *
 * A machine of one chat service has one front, and nothing stands between that front and the
 * machine: the runner speaks through its outbox in every place, and its bridge and its outbox
 * are handed the runner, the store and the logger themselves. `outbox`, `open(identity)` and
 * `bridge()` of the runtime are those of that front, for a caller that handed the runtime the
 * one chat port of the machine.
 *
 * A machine of several chat services still has one runner and one store. Every place, and with
 * it every record that stands in it, belongs to exactly one chat service (`ownerOfPlace` of
 * `chat.ts`), and three things keep each front to the places of its own:
 *
 * - The door. The bridge a front hands out drops an event that names a place of another chat
 *   service before anything of it is stored: one warning, which names the chat service and no
 *   id, and the event counts as taken. An event that names no place goes on to the bridge,
 *   which drops it.
 * - The gate. Between the outbox of a front and the port of its connection, a request for a
 *   place of another chat service is rejected (`rejected`) before the port is asked, whoever
 *   handed it to the outbox, and whether the front is open or not.
 * - The views (`core/front.ts`). The bridge and the outbox of a front are handed the runner and
 *   the store as that front sees them: its own records, and no other.
 *
 * One thing crosses them. The commands that are about the whole machine (its status, a stop
 * outside the thread of a task, the stop of every task) show and stop the tasks of every chat
 * service, for the owner of the chat service they are typed on. For them the bridge of a front
 * is handed what the other chat services hold (`Elsewhere` of `core/front.ts`): their
 * sessions, each under the name its chat service is shown by (`ChatService.shown`), how many of
 * their tasks wait for their project, and the way to hand one of their sessions a stop of the
 * owner. A task that is stopped that way says so in its own thread, through its own front.
 *
 * The runner speaks in the thread of a session through the front that thread belongs to
 * (`Voices` of `core/sessions.ts`): through its outbox, for its owner, by its renderer. The
 * agent of that session is opened with what that front has an agent told about formatting.
 * Every line the outbox and the bridge of a front write into the log names the chat service, in
 * the field `service`; the lines of the runner name sessions, and no chat service.
 *
 * What the store keeps for a front beside its records has a key of its own: the conversation of
 * the owner's direct messages, and when the owner was last told that the bridge is up. The
 * first chat service keeps them under the keys of a machine of one (`OWNER_DM_KEY`,
 * `ANNOUNCED_KEY`), and each further one under those keys with a dot and its name behind them:
 * a machine that gets a second chat service finds the keys of its first where it left them. A
 * front never speaks to the owner in a stored conversation that is no place of its own: under
 * the key of the first chat service stands what the machine kept while it had one chat service
 * alone, which may have been another.
 *
 * ## The life of a runtime, in order
 *
 * 1. `createRuntime(parts)` builds it. Nothing is read, sent or started yet.
 * 2. `recover()` settles what the previous run left: what was still to be sent is queued again,
 *    by the outbox of each front for the places of that front (`Outbox.recover`), then the
 *    sessions are settled (`Sessions.recover`): what they left running is killed at once,
 *    whatever a chat service does. It comes before the first event is taken. Nothing is sent to
 *    chat yet: every request to the chat port of a front waits for step 3 of that front, in the
 *    order it was made, and what is to be kept is in the store meanwhile.
 * 3. `Front.open(identity, chat)`, once the connection of that chat service says who the bot
 *    is, makes the bridge of the front, for the port of that connection: from here on events
 *    can be handed to it, and what waited for chat there leaves. `open(identity)` of the
 *    runtime is that of the first front, with the port the runtime was handed. It throws when
 *    the bot that connected is not the one the configuration names (`ChatService.ownerOf`);
 *    nothing is taken then and nothing is ever sent with its tokens: what the previous run left
 *    to say stays in the store, for a start that can work. The bridge takes up the tasks the
 *    previous run left waiting for their project: each has the lifetime of an approval
 *    (`limits.approvalTtlSec`), counted from the message that asked for it. The owner is told
 *    that the bridge is up, at most once in `ANNOUNCE_EVERY_MS`, in the conversation the bridge
 *    speaks to the owner in outside a task (`ChatService.ownerChannel`). Where the
 *    configuration names that conversation, the owner is told from the first start on. Where it
 *    does not, it is the conversation of the owner's direct messages with the bot, and the
 *    owner is told once the bridge knows which that is: from the first direct message on.
 *    A front that is opened again, for a new connection, hands what it says to the port of
 *    that connection from then on, closes the bridge it made before and makes a new one. That
 *    is also how a front comes back that was set aside (step 4): from then on it is a front
 *    like any other, and what its outbox still holds leaves through the new port when the
 *    outbox asks again, by its own rules.
 * 4. `close()`: the bridge of every front takes no more events, and the timers of the tasks
 *    that wait for their project are stopped. The caller closes the connections after it.
 *    `Front.setAside()` is for a front whose connection is gone for good while the machine goes
 *    on: its bridge takes no more events, and its tasks that are at work are stopped as a stop
 *    of the machine stops them (the agent is ended, the slot is free, and the thread is told
 *    with the card of a shutdown). Its outbox and its gate stay as they are: what those tasks
 *    say is in the store, and the outbox goes on asking its port by its own rules.
 * 5. `stop()`: every agent is stopped, and killed when it has not ended after
 *    `SHUTDOWN_AGENTS_MS`. A `recover()` that is still under way is waited for, however early
 *    the stop comes: the runtime is not over before what the previous run left running is
 *    killed and its sessions are settled (`ProcessPort` bounds how long a kill takes). What is
 *    still to be sent gets `SHUTDOWN_SEND_MS` to leave, on every front that was opened at once
 *    and in that one time for all of them; then nothing is sent any more. Two kinds of front
 *    let nothing leave and are not waited for: one that was never opened, and, on a machine of
 *    several chat services, one that is set aside and cannot send, because its chat service
 *    refused the app the last time the front asked it something. What such a front still has
 *    to say would sit out the whole of that time for nothing. A front that is set aside while
 *    its chat service takes what it sends is waited for as any other.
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
 * a chat profile gives the outbox, and `SHUTDOWN_SEND_MS`. Such a test names shorter ones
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
import { type ChatService, type ConnectedBot, chatsOf, ownerOfPlace } from './chat.ts';
import { type Config, defaultMaxRunningTurns } from './config.ts';
import { type Bridge, createBridge, OWNER_DM_KEY, type Projects } from './core/bridge.ts';
import { elsewhereOf, type Owns, ownSessions, ownStore } from './core/front.ts';
import { createOutbox, type Outbox } from './core/outbox.ts';
import type { PathIo } from './core/paths.ts';
import type { ChatProfile } from './core/profile.ts';
import { cardMessage, createRenderer, type Renderer } from './core/renderer.ts';
import {
  createSessions,
  type Launch,
  type Sessions,
  type SessionsDeps,
  type Voice,
} from './core/sessions.ts';
import type { AgentKind, Inbound, SessionRecord } from './core/types.ts';
import {
  type AgentDriver,
  type AwakePort,
  ChatError,
  type ChatPort,
  type Clock,
  type IdGen,
  type Logger,
  type ProcessPort,
  type Store,
} from './ports.ts';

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

/**
 * The key under which the store keeps when the owner was last told that the bridge is up. On a
 * machine of several chat services it is the key of the first; a further one has this key with a
 * dot and its name behind it.
 */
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
  /**
   * The chat port of a machine of one chat service, for a caller that opens the runtime with
   * `Runtime.open(identity)`. A caller that opens each front with the port of its connection
   * (`Front.open`) hands in none.
   */
  chat?: ChatPort;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  drivers: Partial<Record<AgentKind, AgentDriver>>;
  processes: ProcessPort;
  awake?: AwakePort;
  /** Builds the environment of agent processes in place of the real one; tests point agents at a stand-in model. */
  agentEnvironment?: typeof agentEnvironment;
  /**
   * Wraps the outbox of a front before anything uses it; tests watch what is on its way.
   * `service` is the name of the chat service that outbox sends to.
   */
  wrapOutbox?: (outbox: Outbox, service: string) => Outbox;
  /**
   * The chat profile of the first front: how the runtime writes for the chat service behind
   * `chat`, how much fits into one of its messages, and how fast it may be sent to. Absent
   * means the chat profile of the first chat service the configuration names.
   */
  profile?: ChatProfile;
  /** Waits in place of the runtime's own; a test of the whole bridge names them. Absent means none. */
  waits?: RuntimeWaits;
};

/** The bridge's side of one chat service of the machine: see "One chat service, or several" in the header. */
export type Front = {
  /** The name of the chat service. */
  name: string;
  /** The outbox that sends to the places of this chat service. */
  outbox: Outbox;
  /**
   * Make the bridge of this chat service, for the bot that connected and the port of its
   * connection. Step 3 of the header. Called again, it makes a new bridge for a new connection
   * and closes the one before.
   * @throws when the bot that connected is not the one the configuration names.
   */
  open(identity: ConnectedBot, chat: ChatPort): Bridge;
  /** The bridge of this chat service, once `open` made it. */
  bridge(): Bridge | undefined;
  /**
   * The connection of this chat service is gone for good while the machine goes on: take no
   * more events of it, and stop its tasks that are at work. Step 4 of the header. It is set
   * aside until it is opened again.
   */
  setAside(): void;
};

export type Runtime = {
  /** The front of each chat service of the machine, in the order `chatsOf` names them. */
  fronts: readonly Front[];
  /** The outbox of the first front. */
  outbox: Outbox;
  sessions: Sessions;
  projects: Projects;
  /** The limits as the runner got them, in milliseconds. */
  limits: SessionsDeps['limits'];
  /** Settle what the previous run left. Step 2 of the header. */
  recover(): Promise<void>;
  /**
   * Make the bridge of the first front, for the chat port the runtime was handed. Step 3 of the
   * header.
   * @throws when the bot that connected is not the one the configuration names, and when the
   *   runtime was handed no chat port.
   */
  open(identity: ConnectedBot): Bridge;
  /** The bridge of the first front, once it was opened. */
  bridge(): Bridge | undefined;
  /** Take no more events, on any front. Step 4 of the header. Does nothing before a front is opened. */
  close(): void;
  /**
   * Stop the agents and let what is still to be sent leave. Step 5 of the header.
   * @returns The number of agents that had to be killed.
   */
  stop(): Promise<number>;
};

/** What `Runtime.open` throws where the runtime was handed no chat port. */
const NO_PORT = 'the runtime was handed no chat port: a front is opened with the port of its own connection';

/** What the gate of a front rejects a request for a place of another chat service with. */
const NOT_ITS_PLACE = 'the place belongs to another chat service of this machine';

/**
 * The conversation a place names: a message, a thread, or where a message goes. Undefined for
 * what names none.
 */
function conversationOf(place: unknown): string | undefined {
  if (typeof place !== 'object' || place === null) return undefined;
  const channel: unknown = (place as { channel?: unknown }).channel;
  return typeof channel === 'string' ? channel : undefined;
}

/** The gate between the outbox of a front and the port of its connection. */
type Gate = {
  /** The chat port as the outbox gets it. */
  chat: ChatPort;
  open(chat: ChatPort): void;
  shut(): void;
  isOpen(): boolean;
  /**
   * Whether the chat service refused the app (`unauthorized`) the last time the port of the
   * gate answered a request of a front that has places of its own. False for the one front of
   * a machine of one chat service, of which nobody asks.
   */
  refuses(): boolean;
};

/**
 * The chat port as the outbox of a front gets it: no request reaches the chat service before
 * `open(chat)`, which hands the gate the port of the connection. A request that is made earlier
 * waits and goes out then, in the order the requests were made, and from then on a request goes
 * straight through. A later `open(chat)` hands the gate the port of a new connection: what is
 * asked from then on goes to that one. After `shut()` a request that still waits never goes
 * out, and `open(chat)` does nothing.
 *
 * `owns`, where there is one, says which conversations are the front's own. A request for any
 * other place is rejected as `rejected` at once, before the port is asked and whether the gate
 * is open or not; a place that names no conversation is nobody's. Such a gate also keeps what
 * its port answered last, as far as that says whether the chat service accepts the app: a
 * request it refused as `unauthorized` says that it does not, one that got through says that it
 * does, and so does a new port. Nothing is put around a request for that: the outbox is handed
 * what the port returned.
 */
function held(owns: Owns | undefined): Gate {
  let state: 'held' | 'open' | 'shut' = 'held';
  /** The port of the connection the gate was opened with last. */
  let port: ChatPort | undefined;
  /** Whether the last answer of the port said that the chat service does not accept the app. */
  let refusing = false;
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  /** Keep what a request comes to, and hand the request itself on. */
  const noting = <T>(asked: Promise<T>): Promise<T> => {
    asked.then(
      () => {
        refusing = false;
      },
      (error: unknown) => {
        if (error instanceof ChatError && error.code === 'unauthorized') refusing = true;
      },
    );
    return asked;
  };
  /**
   * Make a request of the port. There is one from the first `open` on, which is before any
   * request is let through.
   */
  const through = <T>(request: (chat: ChatPort) => Promise<T>): Promise<T> =>
    port === undefined
      ? Promise.reject(new ChatError('unavailable', 'the gate was handed no chat port'))
      : request(port);
  const pass = <T>(place: unknown, request: (chat: ChatPort) => Promise<T>): Promise<T> => {
    if (owns !== undefined) {
      const conversation = conversationOf(place);
      if (conversation === undefined || !owns(conversation)) {
        return Promise.reject(new ChatError('rejected', NOT_ITS_PLACE));
      }
      return noting(state === 'open' ? through(request) : opened.then(() => through(request)));
    }
    // Open, a request goes straight through: the outbox sees the chat port itself.
    return state === 'open' ? through(request) : opened.then(() => through(request));
  };
  return {
    chat: {
      post: (to, message) => pass(to, (chat) => chat.post(to, message)),
      update: (ref, message) => pass(ref, (chat) => chat.update(ref, message)),
      react: (ref, emoji) => pass(ref, (chat) => chat.react(ref, emoji)),
      upload: (to, file) => pass(to, (chat) => chat.upload(to, file)),
    },
    open(chat) {
      if (state === 'shut') return;
      port = chat;
      // Nothing says of the port of a new connection that its chat service refuses the app.
      refusing = false;
      if (state !== 'held') return;
      state = 'open';
      release();
    },
    shut() {
      // What waits goes on waiting for a promise that never resolves.
      if (state === 'held') state = 'shut';
    },
    isOpen: () => state === 'open',
    refuses: () => refusing,
  };
}

/** A logger that names a chat service in every line: the field `service` beside the fields of the line. */
function withService(logger: Logger, service: string): Logger {
  const named = (fields: Record<string, unknown> | undefined): Record<string, unknown> => ({
    ...fields,
    service,
  });
  return {
    info: (message, fields) => logger.info(message, named(fields)),
    warn: (message, fields) => logger.warn(message, named(fields)),
    error: (message, fields) => logger.error(message, named(fields)),
  };
}

/**
 * The conversation an event names: that of the message it is, or of the message a click was
 * on. Undefined for an event that names none, and for what is no event.
 */
function conversationOfEvent(inbound: Inbound): string | undefined {
  try {
    if (typeof inbound !== 'object' || inbound === null) return undefined;
    if (inbound.kind === 'message') return conversationOf(inbound.ref);
    return inbound.kind === 'action' ? conversationOf(inbound.on) : undefined;
  } catch {
    // An event whose members cannot be read names no place: the bridge is the one that drops it.
    return undefined;
  }
}

/**
 * One promise for several: the promise itself where there is one, so that nothing is put around
 * it, and otherwise a promise for all of them.
 */
function together(promises: readonly Promise<unknown>[]): Promise<unknown> {
  const [only] = promises;
  return promises.length === 1 && only !== undefined ? only : Promise.all(promises);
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

/** Everything of a runtime that there is one of for each chat service: what a front is made of. */
type Built = {
  service: ChatService;
  profile: ChatProfile;
  renderer: Renderer;
  /**
   * Which conversations are this front's own. Undefined on a machine of one chat service, where
   * every place is.
   */
  owns: Owns | undefined;
  gate: Gate;
  outbox: Outbox;
  /** The store and the logger as the outbox and the bridge of this front get them. */
  store: Store;
  logger: Logger;
  /** What the agent of a session of this chat service is opened with. */
  buildLaunch: (record: SessionRecord) => Launch;
  /** How the runner speaks in the places of this chat service. */
  voice: Voice;
  /**
   * The store keys of the conversation of the owner's direct messages, and of the last word that
   * the bridge is up.
   */
  ownerDmKey: string;
  announcedKey: string;
  bridge: Bridge | undefined;
  /** Whether the front is set aside: from `Front.setAside()` until it is opened again. */
  aside: boolean;
};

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

  // The one place the runtime reads its chat services and their chat profiles: everything below
  // is handed what it needs of them.
  const services = chatsOf(config);
  // Whose a place is, on a machine of several chat services. On a machine of one nobody is asked.
  const ownerAt = services.length > 1 ? ownerOfPlace(services) : undefined;

  const launchDeps: LaunchDeps = { config, env: { home }, io, base, agentSecrets, logger };
  const limits = limitsOf(config, parts.totalMemoryBytes);
  // A wait that is no time is not taken: the outbox keeps its own pace then, and so does the stop here.
  const named = parts.waits?.shutdownSendMs;
  const sendMs = typeof named === 'number' && Number.isFinite(named) && named >= 0 ? named : SHUTDOWN_SEND_MS;

  const built: Built[] = services.map((service, index) => {
    // The first front writes for the chat profile its caller names, where it names one.
    const profile = (index === 0 ? parts.profile : undefined) ?? service.profile;
    const renderer = createRenderer(profile);
    const owns = ownerAt === undefined ? undefined : (channel: string) => ownerAt(channel) === service;
    // Nothing is said with the tokens of a bot that is not known to be the configured one: see
    // step 3 of the header.
    const gate = held(owns);
    // The pace is the chat profile's, but for a member a test of the whole bridge names.
    const pace = { ...profile.pace, ...parts.waits?.pace };
    const frontStore = owns === undefined ? store : ownStore(store, owns);
    const frontLogger = owns === undefined ? logger : withService(logger, service.name);
    const made = createOutbox({
      chat: gate.chat,
      store: frontStore,
      clock,
      ids,
      logger: frontLogger,
      options: pace,
    });
    const outbox = parts.wrapOutbox === undefined ? made : parts.wrapOutbox(made, service.name);
    return {
      service,
      profile,
      renderer,
      owns,
      gate,
      outbox,
      store: frontStore,
      logger: frontLogger,
      buildLaunch: createLaunch({ ...launchDeps, formattingRule: profile.formattingRule }),
      voice: { outbox, ownerUserId: service.ownerUserId, renderer },
      // The first chat service keeps the keys of a machine of one; each further one has its own.
      ownerDmKey: index === 0 ? OWNER_DM_KEY : `${OWNER_DM_KEY}.${service.name}`,
      announcedKey: index === 0 ? ANNOUNCED_KEY : `${ANNOUNCED_KEY}.${service.name}`,
      bridge: undefined,
      aside: false,
    };
  });
  const [first] = built;
  if (first === undefined) throw new Error('a machine has at least one chat service');

  /** The front a conversation belongs to, on a machine of several chat services. */
  const frontOf = (owner: (channel: string) => ChatService, channel: string): Built =>
    built.find((front) => front.service === owner(channel)) ?? first;

  const configured = createProjects(launchDeps);
  const projects: Projects = {
    ...configured,
    open: (alias) => {
      refuseWithoutSandbox();
      return configured.open(alias);
    },
  };

  const buildEnvironment = parts.agentEnvironment;
  const launch = (record: SessionRecord): Launch => {
    refuseWithoutSandbox();
    try {
      // An agent is told about formatting what the chat service of its task has it told.
      const front = ownerAt === undefined ? first : frontOf(ownerAt, record.thread.channel);
      const launched = front.buildLaunch(record);
      if (buildEnvironment === undefined) return launched;
      const region = config.agents[record.agent]?.region ?? '';
      return { ...launched, env: buildEnvironment(base, record.agent, region, agentSecrets) };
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

  const shared = {
    drivers,
    store,
    clock,
    ids,
    logger,
    processes: parts.processes,
    ...(parts.awake === undefined ? {} : { awake: parts.awake }),
    machine: config.machine.name,
    home,
    limits,
    autoAvailable: sandbox.ok,
    launch,
    judge: createJudge(io),
    digest: sha256,
  };
  // One front is the one voice of the runner, in every place. Several are its voices: a session
  // speaks through the front its thread belongs to.
  const sessions =
    ownerAt === undefined
      ? createSessions({ ...shared, ...first.voice })
      : createSessions({
          ...shared,
          voices: {
            at: (channel) => frontOf(ownerAt, channel).voice,
            all: () => built.map((front) => front.voice),
          },
        });

  /** The settling of what the previous run left, while it is under way. */
  let recovering: Promise<void> | undefined;

  /**
   * Tell the owner that the bridge is up, in the conversation the front speaks to the owner in
   * outside a task: the one its chat service names, and where it names none, the one the store
   * holds from the owner's first direct message. A machine that knows no such conversation never
   * heard from its owner and stays silent, and so does a bridge that said it less than
   * `ANNOUNCE_EVERY_MS` ago: a daemon that the service manager starts again and again must not
   * notify the owner each time. A stored conversation that is no place of the front is no
   * conversation with its owner, and nothing is said there.
   */
  const announce = (front: Built): void => {
    try {
      const { service, renderer } = front;
      const channel = service.ownerChannel ?? store.getValue(front.ownerDmKey);
      if (typeof channel !== 'string' || channel === '') return;
      if (front.owns !== undefined && !front.owns(channel)) return;
      const now = clock.now();
      const last = Number(store.getValue(front.announcedKey));
      if (Number.isFinite(last) && now - last >= 0 && now - last < ANNOUNCE_EVERY_MS) return;
      store.setValue(front.announcedKey, String(now));
      const card = renderer.withMention(
        renderer.notices.started(config.machine.name, version),
        service.ownerUserId,
      );
      void front.outbox.post({ channel }, cardMessage(card));
    } catch {
      front.logger.warn('the owner could not be told that the bridge is up');
    }
  };

  /**
   * Make the bridge of a front, for the bot that connected and the port of its connection. Step 3
   * of the header.
   */
  const open = (front: Built, identity: ConnectedBot, chat: ChatPort): Bridge => {
    const { service, profile, renderer, owns } = front;
    // It throws for a bot that is not the configured one, before anything is let through.
    const owner = service.ownerOf(identity);
    // A front that was set aside is back with the connection it is opened for.
    front.aside = false;
    front.gate.open(chat);
    // The bridge of the connection before takes no more events: this one takes them from here on.
    front.bridge?.close();
    const bridge = createBridge({
      owner,
      selfUserId: identity.botUserId,
      machine: config.machine.name,
      home,
      version,
      sessions: owns === undefined ? sessions : ownSessions(sessions, owns),
      outbox: front.outbox,
      store: front.store,
      clock,
      ids,
      logger: front.logger,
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
      // On a machine of several chat services each bridge keeps the conversation of its own
      // owner, and is told of the other chat services what the commands about the whole machine
      // show and stop: their sessions, under the name each of them is shown by.
      ...(owns === undefined || ownerAt === undefined
        ? {}
        : {
            ownerDmKey: front.ownerDmKey,
            elsewhere: elsewhereOf({
              sessions,
              store,
              shownAt: (channel) => (owns(channel) ? undefined : ownerAt(channel).shown),
              choiceTtlMs: limits.approvalTtlMs,
            }),
          }),
    });
    // The door: an event that names a place of another chat service is dropped here, before the
    // bridge has stored anything of it. On a machine of one chat service there is no door.
    front.bridge =
      owns === undefined
        ? bridge
        : {
            handle(inbound) {
              const conversation = conversationOfEvent(inbound);
              if (conversation !== undefined && !owns(conversation)) {
                front.logger.warn('an event that names a place of another chat service was dropped');
                return Promise.resolve();
              }
              return bridge.handle(inbound);
            },
            close: () => bridge.close(),
          };
    // A runtime that was stopped tells nobody that it is up: the word could not leave.
    if (front.gate.isOpen()) announce(front);
    return front.bridge;
  };

  const fronts: Front[] = built.map((front) => ({
    name: front.service.name,
    outbox: front.outbox,
    open: (identity, chat) => open(front, identity, chat),
    bridge: () => front.bridge,
    setAside() {
      front.aside = true;
      front.bridge?.close();
      for (const record of sessions.list()) {
        if (ownerAt !== undefined && frontOf(ownerAt, record.thread.channel) !== front) continue;
        if (record.phase === 'dormant' || record.phase === 'failed') continue;
        sessions.deliver(record.id, { type: 'stop', reason: 'shutdown' });
      }
    },
  }));

  return {
    fronts,
    outbox: first.outbox,
    sessions,
    projects,
    limits,

    async recover() {
      for (const front of built) front.outbox.recover();
      const settling = sessions.recover();
      recovering = settling;
      try {
        await settling;
      } finally {
        if (recovering === settling) recovering = undefined;
      }
    },

    open(identity) {
      if (parts.chat === undefined) throw new Error(NO_PORT);
      return open(first, identity, parts.chat);
    },

    bridge: () => first.bridge,

    close() {
      for (const front of built) front.bridge?.close();
    },

    async stop() {
      const killed = await sessions.shutdown(SHUTDOWN_AGENTS_MS);
      // A stop that comes while what the previous run left is being settled does not end the
      // runtime before that run's processes are killed: see step 5 of the header.
      if (recovering !== undefined) await recovering.catch(() => {});
      // A front that is set aside and whose chat service refuses the app can send nothing: what
      // it still has to say would wait out the whole time for nothing.
      const sending = built.filter((front) => front.gate.isOpen() && !(front.aside && front.gate.refuses()));
      if (sending.length > 0) {
        let cancelDeadline: () => void = () => {};
        await Promise.race([
          // Asked twice: the first answers for the moment the last item left, and what its
          // sender handed in on being told (the line that replaces a card that left just now)
          // is what the second waits for.
          together(sending.map((front) => front.outbox.drained().then(() => front.outbox.drained()))),
          new Promise<void>((resolveWait) => {
            cancelDeadline = clock.after(sendMs, resolveWait);
          }),
        ]);
        // When everything left in time, the deadline is not left to run out behind the stop.
        cancelDeadline();
      }
      // A front that was not waited for lets nothing leave, now or later: there is nothing to wait for.
      for (const front of built) {
        front.gate.shut();
        front.outbox.stop();
      }
      return killed;
    },
  };
}
