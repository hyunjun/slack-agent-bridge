/**
 * The bridge of one machine, put together: configuration and secrets, the store, the connection
 * to each chat service of the machine, the agent drivers, and the core that sits between them.
 *
 * This file decides nothing about what a session does. It reads what the machine's owner
 * configured, builds every port from it, hands them to `createRuntime` (`runtime.ts`), which
 * puts the core together, and starts and stops everything in the right order.
 *
 * It names no chat service. Which ones the machine has, the configuration says, and `chatsOf`
 * (`chat.ts`) turns that into what this file needs of each: the name of its secrets file, which
 * is the one such file of that chat service that is read here, the connection its tokens make,
 * and its name for a line of the log. `createRuntime` takes the rest of it from the
 * configuration in the same way.
 *
 * A machine has one chat service, or several. What there is one of for each chat service (its
 * secrets, its connection, what the health file says of it, and the bridge that takes its
 * events) is held as one life (`Life`), and a machine of one chat service has one life, whose
 * steps are the ones below in their order: everything here that speaks of "the connection" is
 * said of each life. What only a machine of several chat services meets stands under "several
 * chat services" below.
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
 * several chat services: the bridge is one, with one log, one store and one health file, and
 * each chat service has a life of its own beside the others. The secrets files are read in the
 * order of the chat services (`chatsOf`), and the log is told the secrets of every one that
 * could be read. The connections are made in that order, and each starts by itself once what
 * the previous run left is settled, which is asked for once. The bridge is ready (`ready`, and
 * the line of the log) when the first chat service takes events. The health file says of each
 * chat service what the file of a machine of one says of its own, with the reason beside it
 * (`Health.services`), and `state` is what they come to together (`wholeOf`): `connected` only
 * when every one is. Beside `state` such a file holds no reason while the bridge runs.
 *
 * A chat service that fails while another goes on is set aside, and the bridge goes on without
 * it. That is a chat service whose secrets file cannot be used, which is known before the log
 * is opened; one whose start rejects; and one whose connection ends for good while it takes
 * events. The log holds the reason (the error of the secrets file or of the start, in a line
 * that says that the bridge goes on without that chat service, or the line of an end with its
 * sentence), the health file says `failed` for it and why, its bridge takes no more events, its
 * tasks are stopped as a stop of the bridge stops them (`Front.setAside`), and its connection
 * is closed. Of a secrets file that cannot be used the file holds a reason of its own
 * (`SECRETS_UNUSABLE`), in a fixed sentence: the error, which names the file and the number of
 * a line and never a value, is in the log. Nothing is printed and nobody is told to stop the
 * bridge: `ended` stays pending.
 *
 * coming back: a chat service that was set aside is tried again by the bridge itself, without
 * a person and without a restart. A try is a start of that chat service from the beginning:
 * its secrets file is read again, the log is told what it holds (a token a person wrote since
 * the bridge started is a secret the log was never told), and a new connection is made from it
 * and started. When the connection says who its bot is and that bot is the configured one, the
 * chat service is back: its bridge takes events again, its tasks can be continued, the health
 * file says what its connection says, and a line of the log says that it is back. The owner is
 * told there that the bridge is up, where that was not said in the last ten minutes. A try that
 * fails closes what it opened, and the log holds why it failed, as a warning.
 *
 * The first try comes `TRY_AFTER_MS` after the failure, and each further one after twice the
 * wait of the one before, `TRY_AFTER_MAX_MS` at the most, for as long as it takes
 * (`tryAfterMs`). What a try may cost is the chat service's to say (`ChatService.again` of
 * `chat.ts`), by how the last start or connection of it failed, and the bridge counts the
 * failures since the chat service last took events that may have cost something. A failure
 * after which a try costs nothing is followed by a try, and leaves that count as it is. A
 * failure after which a try may cost something raises the count: after the first such failure
 * one try follows, and after the second none. A failure after which no try is to be made is
 * followed by none. A chat service that is not tried again stays failed until the bridge is
 * started again, and the log says so, as an error. So nothing a chat service counts is spent
 * again and again on a cause nobody saw repaired: one try at the most.
 *
 * While a chat service is set aside the health file says `failed` of it, and beside that why
 * its last start or try failed, where the connection said why, and when it is tried again
 * (`ServiceHealth.retryAt`); a try does not make it a chat service that starts. A try that
 * fails without a word of its connection leaves the reason of an end standing, since the chat
 * service is set aside over that end until it is back; every other reason is that of the last
 * start or try alone, and goes with a try that says nothing. When a try begins, the file is
 * written with the time the try began in the place of the time it was to come: a record that
 * is not older than the time it names for a try says that the try is under way. Where no try
 * is to come, the file names no time. The tries exist only for a chat service that is set
 * aside: a machine of one chat service has none, and neither has a bridge that has failed or
 * is being stopped, which calls off the try that waits and gives up the one that is under way.
 *
 * The bridge has failed only when no chat service is left: the last one that was not set aside
 * could not start, or its connection ended for good. Then everything is as on a machine of one,
 * also where another chat service waited for its next try. Where the bridge
 * never took events, `ready` rejects with the error of the start that failed last, and the log
 * says that the bridge could not start. Where it had taken events, `ended` resolves: with the
 * end of the connection that ended last, or, for a chat service that could not start when the
 * others were lost already, with one fixed sentence that points to the log
 * (`NO_CHAT_SERVICE_LEFT`), which holds the error of that start in a line that says that no
 * chat service is left. The health file says `failed` and stays, and beside `state` it holds
 * the reason of the chat service that was lost last, where its connection gave one
 * (`Health.why`). A machine none of whose chat services has a secrets file it can use does not
 * start at all, and says why as a machine of one does, before anything is written.
 *
 * A stop closes every connection at once: one after the other they could take longer than a
 * stop is given. The health file says `stopping` for every chat service that is not set aside
 * at that moment.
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
  type ChatConnection,
  type ChatHooks,
  type ChatOverrides,
  type ChatService,
  type ConnectedBot,
  type ConnectionEnd,
  type ConnectionFailure,
  type ConnectionState,
  type ConnectionWait,
  chatsOf,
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
  type ServiceHealth,
  wholeOf,
  writeHealth,
} from './health.ts';
import type { AgentDriver } from './ports.ts';
import { createRuntime, type Front, type RuntimeWaits } from './runtime.ts';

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
   * - `tries`: the waits before the tries that bring a chat service back, in place of the
   *   bridge's own (`TryWaits`), for the same reason.
   */
  overrides?: ChatOverrides & {
    agentEnvironment?: typeof agentEnvironment;
    sandbox?: SandboxCheck;
    drivers?: Partial<Record<AgentKind, AgentDriver>>;
    writeHealth?: typeof writeHealth;
    waits?: RuntimeWaits;
    tries?: TryWaits;
  };
};

/** How long after a chat service failed the bridge tries it again for the first time. */
export const TRY_AFTER_MS = 30_000;

/** The longest wait before a try: the wait doubles with each failure, up to this. */
export const TRY_AFTER_MAX_MS = 5 * 60_000;

/** How many tries the bridge makes that may cost a chat service something, since that chat service last took events. */
const COSTLY_TRIES = 1;

/**
 * Waits before the tries that bring a chat service back, in place of the bridge's own, for a
 * test of the whole bridge that would otherwise have to sit them out. The daemon names none. A
 * wait that is no time (no finite number of milliseconds, or one below zero) is not taken.
 */
export type TryWaits = {
  /** The wait before the first try, in place of `TRY_AFTER_MS`. */
  firstMs?: number;
  /** The longest wait before a try, in place of `TRY_AFTER_MAX_MS`. */
  longestMs?: number;
};

/** A wait as a caller named it, where that is a time, and the bridge's own where it is none. */
function waitOr(named: unknown, own: number): number {
  return typeof named === 'number' && Number.isFinite(named) && named >= 0 ? named : own;
}

/**
 * How long the bridge waits before it tries a chat service again, after so many failures of
 * that chat service in a row: the first wait after one, twice the wait before after each
 * further one, and never more than the longest. What counts no failure waits as after one.
 */
export function tryAfterMs(failures: number, waits: TryWaits = {}): number {
  const first = waitOr(waits.firstMs, TRY_AFTER_MS);
  const longest = waitOr(waits.longestMs, TRY_AFTER_MAX_MS);
  // Beyond so many doublings every wait there can be is the longest one, and the number stays one.
  const doublings = Number.isSafeInteger(failures) && failures > 1 ? Math.min(failures - 1, 64) : 0;
  return Math.min(longest, first * 2 ** doublings);
}

export type App = {
  /**
   * Resolves when the bridge is connected and takes events, with who its bot is; rejects when it
   * could not start. On a machine of several chat services it resolves with the bot of the
   * first of them that takes events, at its start or through a try that brought it back, and
   * rejects, with the error of the start that failed last, when none of them could start.
   */
  ready: Promise<ConnectedBot>;
  /**
   * Resolves when the connection of the chat service has ended for good while the bridge took
   * events: with the reason, and with the one sentence that says what happened and what a
   * person does about it. By then the health file says so and the log holds the sentence; the
   * bridge is still to be stopped. It never rejects, and stays pending for as long as no such
   * end comes: an end that comes while the start is under way makes `ready` reject instead.
   * On a machine of several chat services it resolves only when no chat service is left, with
   * how the last of them was lost (see "several chat services" at the top of this file), and
   * stays pending while the bridge goes on without a chat service that was set aside.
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
 * What the health file says of a chat service whose secrets file cannot be used, on a machine
 * that goes on without it: the word for it, and one fixed sentence. What is wrong with the
 * file is in the log, in the error that names the file.
 */
export const SECRETS_UNUSABLE: StartRefusal = Object.freeze({
  reason: 'secrets_unusable',
  sentence:
    'the secrets file of the chat service cannot be used: repair the file the log of the bridge names, and start the bridge again',
});

/**
 * What `App.ended` resolves with where the last chat service of a machine could not start: the
 * bridge had taken events with another, which is lost, and is without a chat service now. The
 * error of that start is in the log.
 */
export const NO_CHAT_SERVICE_LEFT: ConnectionEnd = Object.freeze({
  reason: 'start_failed',
  sentence:
    'the last chat service of this machine could not start: the log of the bridge has the reason; repair it and start the bridge again',
});

/**
 * One chat service of the machine, from its secrets file to the bridge that takes its events:
 * what `startApp` holds of it while it runs.
 */
type Life = {
  service: ChatService;
  /** What its secrets file holds. Undefined where the file cannot be read. */
  secrets: Record<string, string> | undefined;
  /** What makes its connection. Undefined where its secrets cannot be used. */
  connect: ((hooks: ChatHooks) => Promise<ChatConnection>) | undefined;
  /** What kept its secrets from being used, where something did. */
  unusable: { error: unknown } | undefined;
  /** Its connection, once it is made. */
  connection: ChatConnection | undefined;
  /** What the connection said last of whether it is up. */
  link: ConnectionState;
  /** Whether its bridge takes events. */
  takesEvents: boolean;
  /** What the health file says of it. */
  says: HealthState;
  /** Why the connection is not up, as it said last; undefined when it said nothing, and once it is up. */
  wait: ConnectionWait | undefined;
  /** How the connection ended for good, once it has. */
  over: ConnectionEnd | undefined;
  /** Why the connection refused to start, once it has. */
  refused: StartRefusal | undefined;
  /** It failed while another chat service of the machine goes on, and the bridge goes on without it. */
  aside: boolean;
  /**
   * Why the health file says that it failed, while it is set aside: what its last start or try
   * said, and where a try said nothing, the end it is set aside over, where it said one before.
   * Undefined where neither says anything, and while it is not set aside.
   */
  failedFor: HealthWhy | undefined;
  /** Its starts and tries that failed since it last took events: each makes the next try wait longer. */
  failures: number;
  /** Those of them after which a try may cost the chat service something (`ChatService.again`). */
  costly: number;
  /**
   * When it is tried again, as an ISO time, while it is set aside and a try is to come; and
   * while a try is under way, when that try began.
   */
  retryAt: string | undefined;
  /** Calls off the try that waits for its time, while one does. */
  cancelTry: (() => void) | undefined;
  /** The bridge that takes the events of its connection, once there is one: of the start, and then of each try. */
  bridge: Promise<Bridge>;
  announceBridge(bridge: Bridge): void;
  refuseBridge(reason: unknown): void;
};

/** The bridge of one connection, still to come: what the events of that connection wait for. */
function bridgeToCome(): Pick<Life, 'bridge' | 'announceBridge' | 'refuseBridge'> {
  let announceBridge: (bridge: Bridge) => void = () => {};
  let refuseBridge: (reason: unknown) => void = () => {};
  const bridge = new Promise<Bridge>((resolveBridge, rejectBridge) => {
    announceBridge = resolveBridge;
    refuseBridge = rejectBridge;
  });
  // An event that arrives before the bridge exists waits for it; one that arrives when the start
  // failed is left unacknowledged.
  bridge.catch(() => {});
  return { bridge, announceBridge, refuseBridge };
}

/** The life of a chat service at the start of the bridge: nothing of it is read or made yet. */
function lifeOf(service: ChatService): Life {
  return {
    service,
    secrets: undefined,
    connect: undefined,
    unusable: undefined,
    connection: undefined,
    link: 'disconnected',
    takesEvents: false,
    says: 'starting',
    wait: undefined,
    over: undefined,
    refused: undefined,
    aside: false,
    failedFor: undefined,
    failures: 0,
    costly: 0,
    retryAt: undefined,
    cancelTry: undefined,
    ...bridgeToCome(),
  };
}

/** What a line of the log says of an error: its name and its message. */
function named(error: unknown): { error: string; message: string } {
  return {
    error: error instanceof Error ? error.name : 'error',
    message: error instanceof Error ? error.message : '',
  };
}

/**
 * One promise for several: the promise itself where there is one, so that nothing is put around
 * it, and otherwise a promise for all of them.
 */
function together(promises: readonly Promise<unknown>[]): Promise<unknown> {
  const [only] = promises;
  return promises.length === 1 && only !== undefined ? only : Promise.all(promises);
}

/**
 * Start the bridge of this machine.
 *
 * Rejects when the bridge cannot be put together; such a bridge has taken no event and opened no
 * connection. A configuration or a secrets file that cannot be used is found before anything is
 * written: on a machine of several chat services, `agent.env`, or the secrets file of every
 * chat service, in which case the error is that of the first of them. What fails once the
 * health file is written (a state file the bridge cannot start from) is said there: the file
 * then says `failed`, the log holds the reason, and the log is closed. Everything later is
 * reported through `ready`.
 */
export async function startApp(options: AppOptions): Promise<App> {
  const { home, base, version } = options;
  const paths = bridgePaths(home);
  const config: Config = readConfigFile(join(paths.configDir, 'config.json'), { home }, CHAT_SERVICES);
  const services = chatsOf(config);
  /** Whether the machine has several chat services: only then can one fail while another goes on. */
  const several = services.length > 1;
  // The secrets file of each of the machine's own chat services, and of no other.
  const lives: Life[] = services.map((service) => {
    const life = lifeOf(service);
    try {
      life.secrets = loadSecrets(join(paths.configDir, service.secretsFile));
    } catch (error) {
      // A machine of one chat service does not start without it.
      if (!several) throw error;
      life.unusable = { error };
    }
    return life;
  });
  const agentSecrets = loadSecrets(join(paths.configDir, 'agent.env'));
  for (const life of lives) {
    if (life.secrets === undefined) continue;
    try {
      life.connect = life.service.connector(life.secrets, join(paths.configDir, life.service.secretsFile));
    } catch (error) {
      if (!several) throw error;
      life.unusable = { error };
    }
  }
  // A machine none of whose chat services can be used does not start, as a machine of one does not.
  const [first] = lives;
  if (first?.unusable !== undefined && lives.every((life) => life.connect === undefined)) {
    throw first.unusable.error;
  }

  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const logger: FileLogger = createFileLogger({
    file: join(paths.stateDir, 'logs', 'bridge.log'),
    // What the secrets files hold that is no secret (a region, a model id) stays readable.
    secrets: [
      ...lives.flatMap((life) => (life.secrets === undefined ? [] : secretValues(life.secrets))),
      ...secretValues(agentSecrets),
    ],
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
  /** The chat service whose loss left the machine without one, once that has happened. */
  let lost: Life | undefined;

  /**
   * Why a chat service is not connected, as the health file says it beside what it says of that
   * one. Of a chat service that is set aside it is why its last start or try failed: the
   * connection of a try that is under way says nothing of that yet.
   */
  const whyOf = (life: Life): HealthWhy | undefined =>
    life.aside ? life.failedFor : healthWhy(life.says, life.wait, life.over, life.refused);

  /**
   * Write the health file: what the chat services of the machine come to together, and on a
   * machine of several what is said of each. Of one chat service that is what is said of it,
   * with its reason beside it.
   */
  const health = (): void => {
    const body: Health = {
      pid: process.pid,
      version,
      startedAt,
      state: wholeOf(lives.map((life) => life.says)),
      updatedAt: new Date(clock.now()).toISOString(),
    };
    if (sandboxProblem !== undefined) body.sandbox = sandboxProblem;
    // Of several chat services only a bridge that failed names a reason beside its state: that
    // of the chat service that was lost last. Every other reason stands with its chat service.
    const reasoned = several ? lost : first;
    const why = reasoned === undefined ? undefined : whyOf(reasoned);
    if (why !== undefined) body.why = why;
    if (several) {
      body.services = Object.fromEntries(
        lives.map((life): [string, ServiceHealth] => {
          const reason = whyOf(life);
          const said: ServiceHealth =
            reason === undefined ? { state: life.says } : { state: life.says, why: reason };
          // When it is tried again stands beside a chat service that failed: a life is told a
          // time only while it is set aside, and no longer once it is back or the tries are called off.
          if (life.retryAt !== undefined) said.retryAt = life.retryAt;
          return [life.service.name, said];
        }),
      );
    }
    try {
      (options.overrides?.writeHealth ?? writeHealth)(healthPath, body);
    } catch {
      logger.warn('the health file could not be written');
    }
  };

  /** Say in the health file what has become of a chat service. */
  const say = (life: Life, state: HealthState): void => {
    life.says = state;
    health();
  };

  /**
   * Call the tries off: the one that waits for its time is not made, and of no chat service is
   * a try said to come. A bridge that has failed or is being stopped tries nothing again.
   */
  const callOff = (): void => {
    for (const life of lives) {
      life.cancelTry?.();
      life.cancelTry = undefined;
      life.retryAt = undefined;
    }
  };

  /**
   * Judge the failure of a chat service the bridge goes on without, by the rule under "coming
   * back" at the top: what its connection said of the failure is counted, and the life is told
   * when it is tried again, or that it is not. The health file is still to be written, and the
   * try still to be armed (`arm`).
   */
  const judge = (life: Life): void => {
    life.cancelTry?.();
    life.cancelTry = undefined;
    life.retryAt = undefined;
    // What the connection said of this failure stands beside `failed`. Where it said nothing,
    // the reason of an end stays: the chat service is set aside over that end until it is back.
    const said = healthWhy('failed', undefined, life.over, life.refused);
    life.failedFor = said ?? (life.failedFor?.kind === 'ended' ? life.failedFor : undefined);
    const failure: ConnectionFailure = {};
    if (life.over !== undefined) failure.ended = life.over;
    if (life.refused !== undefined) failure.refused = life.refused;
    const cost = life.service.again(failure);
    if (cost === 'costs') life.costly += 1;
    if (cost === 'never' || life.costly > COSTLY_TRIES) {
      logger.error(`${life.service.name} will not be tried again`, { cost });
      return;
    }
    life.failures += 1;
    const wait = tryAfterMs(life.failures, options.overrides?.tries);
    life.retryAt = new Date(clock.now() + wait).toISOString();
    logger.info(`${life.service.name} will be tried again`, { at: life.retryAt });
  };

  /**
   * The start failed. The reason goes into the log, where the daemon points for it and where the
   * secrets of this machine are struck out of every line, and the health file says that the start
   * failed where it said that one was under way.
   */
  const startFailed = (error: unknown): void => {
    logger.error('the bridge could not start', named(error));
    callOff();
    for (const life of lives) life.says = 'failed';
    health();
  };

  // A chat service whose secrets cannot be used has failed before the bridge starts, and the
  // bridge goes on without it.
  for (const life of lives) {
    if (life.unusable === undefined) continue;
    life.says = 'failed';
    life.aside = true;
    life.refused = SECRETS_UNUSABLE;
    logger.error(
      `${life.service.name} could not start; the bridge goes on without it`,
      named(life.unusable.error),
    );
    judge(life);
  }
  health();

  // From here on a health file says that a start is under way: whatever fails is said in it.
  try {
    const store = createStore({ file: join(paths.stateDir, 'state.json'), clock });
    const io = createPathIo({ home });

    // Asked before anything is built: whether an agent can be started at all depends on it.
    const sandbox: SandboxCheck = options.overrides?.sandbox ?? (await probeSandbox({ path: base.path }));
    if (!sandbox.ok) {
      sandboxProblem = sandbox.reason;
      health();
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

    let announceEnd: (end: ConnectionEnd) => void = () => {};
    const ended = new Promise<ConnectionEnd>((resolveEnded) => {
      announceEnd = resolveEnded;
    });

    /**
     * What a connection of a chat service is made with: the one of its start, and of each try.
     * Its events wait for the bridge of that connection, and what it says of itself is said of
     * the life.
     *
     * The health file says what a connection says only once its bridge takes events: a start
     * whose bot is not the configured one is connected for a moment, and whoever waits for the
     * file to say `connected` (the deploy) must not take that moment for a bridge that works.
     */
    const hooksOf = (life: Life): ChatHooks => {
      const { bridge } = life;
      return {
        logger,
        onInbound: async (inbound: Inbound) => (await bridge).handle(inbound),
        onConnection: (state) => {
          logger.info(`${life.service.name} connection changed`, { state });
          life.link = state;
          // A connection that is up waits for nothing.
          if (state === 'connected') life.wait = undefined;
          if (life.takesEvents) say(life, state);
        },
        onWait: (waiting) => {
          life.wait = waiting;
          // Said beside the state the file holds, where that is one a daemon waits in.
          if (life.says === 'starting' || life.says === 'disconnected') health();
        },
        onEnded: (end) => {
          life.over = end;
          // An end that comes while the start is under way rejects the start, which says the rest.
          if (life.takesEvents) endedForGood(life, end);
        },
        onRefused: (refusal) => {
          // The start rejects over it, and the health file says why beside the word that it failed.
          life.refused = refusal;
        },
        ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
      };
    };

    for (const life of lives) {
      if (life.connect === undefined) continue;
      life.connection = await life.connect(hooksOf(life));
    }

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

    /** The bridge's side of a chat service in the runtime: the front of its name. */
    const frontOf = (life: Life): Front => {
      const front = runtime.fronts.find((candidate) => candidate.name === life.service.name);
      if (front === undefined) throw new Error('the runtime has no front for a chat service of the machine');
      return front;
    };

    let stopping: Promise<number> | undefined;
    /**
     * The bridge failed: its start failed, or its connection ended for good, and no chat
     * service is left. The health file keeps saying so, also after the stop.
     */
    let failed = false;
    /** Whether the bridge has taken events: a chat service of it has. */
    let up = false;

    /** Whether a chat service beside this one is left that the bridge has not gone on without. */
    const othersGoOn = (life: Life): boolean => lives.some((other) => other !== life && !other.aside);

    /**
     * Arm the try of a chat service that is set aside, for the time the life was told
     * (`Life.retryAt`). Nothing is armed for a life that was told none.
     */
    const arm = (life: Life): void => {
      if (life.retryAt === undefined) return;
      const wait = Math.max(0, Date.parse(life.retryAt) - clock.now());
      life.cancelTry = clock.after(wait, () => {
        life.cancelTry = undefined;
        void tryAgain(life);
      });
    };

    /**
     * A chat service has failed while another goes on: the bridge goes on without it. The health
     * file says that it failed, why, and when it is tried again, its bridge takes no more
     * events, its tasks are stopped as a stop of the bridge stops them, and its connection is
     * closed.
     */
    const setAside = (life: Life): void => {
      life.aside = true;
      life.takesEvents = false;
      judge(life);
      say(life, 'failed');
      arm(life);
      frontOf(life).setAside();
      void life.connection?.stop().catch(() => {});
    };

    /**
     * The connection ended for good while its bridge took events. The log holds the sentence of
     * the connection about it. Where another chat service goes on, this one is set aside. Where
     * none is left, the bridge has failed: the health file says so and why, and whoever runs the
     * bridge is told, to stop it.
     */
    const endedForGood = (life: Life, end: ConnectionEnd): void => {
      const last = !othersGoOn(life);
      if (last) failed = true;
      logger.error(`${life.service.name} connection ended for good`, {
        reason: end.reason,
        message: end.sentence,
      });
      if (!last) {
        setAside(life);
        return;
      }
      lost = life;
      callOff();
      say(life, 'failed');
      announceEnd(end);
    };

    /**
     * The start of a chat service failed. Where another chat service goes on, this one is set
     * aside, and the log holds the reason. Where none is left, the bridge has failed: its start,
     * where it never took events, and else the bridge that ran, of which whoever runs it is told.
     */
    const startFailedOf = (life: Life, error: unknown): void => {
      life.refuseBridge(error);
      if (stopping !== undefined) return;
      if (othersGoOn(life)) {
        logger.error(`${life.service.name} could not start; the bridge goes on without it`, named(error));
        setAside(life);
        return;
      }
      failed = true;
      lost = life;
      if (!up) {
        startFailed(error);
        return;
      }
      logger.error(`${life.service.name} could not start; no chat service is left`, named(error));
      callOff();
      say(life, 'failed');
      announceEnd(NO_CHAT_SERVICE_LEFT);
    };

    /** The settling of what the previous run left: asked for once, by the chat service that starts first. */
    let recovered: Promise<void> | undefined;

    /** The start of one chat service, from what the previous run left to a bridge that takes its events. */
    const begin = (life: Life, connection: ChatConnection): Promise<ConnectedBot> =>
      (async (): Promise<ConnectedBot> => {
        recovered ??= runtime.recover();
        await recovered;
        // The start does not go on behind a stop. A stop that came meanwhile found no connection to
        // close: the adapter does nothing before its start, and would connect now, with nothing left
        // to close it. (A stop that comes while it connects makes its start reject by itself.)
        if (stopping !== undefined) throw new Error('the bridge was stopped before it had started');
        const identity = await connection.start();
        life.announceBridge(frontOf(life).open(identity, connection.chat));
        life.takesEvents = true;
        say(life, life.link);
        if (!up) {
          up = true;
          logger.info('the bridge is ready', { version });
        }
        return identity;
      })();

    const starts = lives.flatMap((life) =>
      life.connection === undefined ? [] : [{ life, started: begin(life, life.connection) }],
    );
    const [alone] = starts;
    let announceReady: (bot: ConnectedBot) => void = () => {};
    let refuseReady: (reason: unknown) => void = () => {};
    // The start of one chat service is the start of the bridge, the promise itself. Of several,
    // the bridge has started when the first takes events, at its start or through a try, and
    // has not when none could start: also where one of them alone could be started at all.
    const ready: Promise<ConnectedBot> =
      !several && starts.length === 1 && alone !== undefined
        ? alone.started
        : new Promise<ConnectedBot>((resolveReady, rejectReady) => {
            announceReady = resolveReady;
            refuseReady = rejectReady;
          });
    let left = starts.length;
    for (const { life, started } of starts) {
      if (started !== ready) started.then(announceReady, () => {});
      started.catch((error: unknown) => {
        startFailedOf(life, error);
        left -= 1;
        if (left === 0) refuseReady(error);
      });
    }
    // What is said of a start that failed is said above: nobody has to ask `ready` for it.
    if (alone?.started !== ready) ready.catch(() => {});

    /**
     * Try a chat service again that the bridge goes on without: a start of it from its secrets
     * file on ("coming back" at the top). A try that works brings the chat service back. One
     * that fails closes what it opened and is judged as every failure of that chat service.
     * Never rejects, and does nothing once the bridge is being stopped or has failed.
     */
    const tryAgain = async (life: Life): Promise<void> => {
      /** Whether the bridge is over: a try does not go on behind a stop, nor once no chat service is left. */
      const bridgeOver = (): boolean => stopping !== undefined || failed;
      if (bridgeOver() || !life.aside) return;
      // The time of this try has come. The file is written with the time the try began: a record
      // that is not older than the time it names for a try says that the try is under way, and
      // nobody reads a time that has passed as the time of a try to come.
      life.retryAt = new Date(clock.now()).toISOString();
      health();
      // What this try comes to, its own connection says: nothing the one before said counts.
      life.link = 'disconnected';
      life.wait = undefined;
      life.over = undefined;
      life.refused = undefined;
      Object.assign(life, bridgeToCome());
      let connection: ChatConnection | undefined;
      try {
        const file = join(paths.configDir, life.service.secretsFile);
        let connect: NonNullable<Life['connect']>;
        try {
          const secrets = loadSecrets(file);
          // A token a person wrote since the bridge started is a secret the log was never told.
          logger.conceal(secretValues(secrets));
          connect = life.service.connector(secrets, file);
        } catch (error) {
          life.refused = SECRETS_UNUSABLE;
          throw error;
        }
        connection = await connect(hooksOf(life));
        if (bridgeOver()) throw new Error('the bridge was stopped before the chat service was back');
        life.connection = connection;
        const identity = await connection.start();
        if (bridgeOver()) throw new Error('the bridge was stopped before the chat service was back');
        life.announceBridge(frontOf(life).open(identity, connection.chat));
        life.aside = false;
        life.takesEvents = true;
        life.failedFor = undefined;
        life.failures = 0;
        life.costly = 0;
        life.retryAt = undefined;
        logger.info(`${life.service.name} is back`);
        say(life, life.link);
        if (!up) {
          up = true;
          logger.info('the bridge is ready', { version });
        }
        announceReady(identity);
      } catch (error) {
        try {
          life.refuseBridge(error);
          void connection?.stop().catch(() => {});
          if (bridgeOver()) return;
          logger.warn(
            `${life.service.name} could not come back; the bridge goes on without it`,
            named(error),
          );
          judge(life);
          health();
          arm(life);
        } catch {
          // A try never ends as an error nothing caught: the chat service stays set aside.
        }
      }
    };

    // A chat service whose secrets file could not be used was told its first try before the
    // health file was first written: the try is armed now that there is a runtime to open.
    for (const life of lives) if (life.aside) arm(life);

    const stop = (): Promise<number> => {
      stopping ??= (async () => {
        callOff();
        if (!failed) {
          for (const life of lives) if (!life.aside) life.says = 'stopping';
          health();
        }
        logger.info('the bridge is stopping');
        runtime.close();
        // Every connection at once: closed one after the other, they could take longer than a
        // stop is given. One that was closed before is closed once all the same, and waited for.
        await together(
          lives.flatMap((life) =>
            life.connection === undefined ? [] : [life.connection.stop().catch(() => {})],
          ),
        );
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
