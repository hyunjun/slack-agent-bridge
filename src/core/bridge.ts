/**
 * The way into the bridge: every message and every button click the chat adapter receives is
 * handed to `handle`, and nothing reaches a session any other way.
 *
 * `handle` awaits nothing between its steps, so two events are never handled out of order, and
 * what it posts (notices, reactions) is queued, not awaited. The adapter acknowledges a message
 * when `handle` resolves and leaves it unacknowledged, to be delivered again, when `handle`
 * rejects. A click it acknowledges before it hands the click over (`SlackAdapterOptions.onInbound`
 * in `adapters/slack.ts`): a click for which `handle` rejects is lost, and the owner clicks
 * again. The claim of an event is a write of its own, made before anything acts on the event;
 * what the runner writes for it follows in the runner's own batch. A crash between the two
 * leaves a message that was claimed and not carried out: it has no receipt, which tells the
 * owner to send it again.
 *
 * ## A message
 *
 * 1. `authorize`. Anything that is not a new message typed by the owner is dropped here, before
 *    anything is stored: the bridge's own posts and edits come back as events and must stay
 *    cheap. One exception: an edit or a deletion (subtype `message_changed` or `message_deleted`)
 *    of a message the owner wrote (no bot, the owner's user and workspace) goes to step 5.
 * 2. `route`. A message this bot does not act on is dropped.
 * 3. `Store.claim` with the key `message:<channel>:<ts>`; a message seen before is dropped.
 *    When the claim cannot be written, `handle` rejects and nothing has happened.
 * 4. A message that is older than `LATE_MS` when it arrives is not carried out, whatever it is:
 *    the owner went without a receipt for longer than the receipt promises and may have sent it
 *    again. Its thread is told that it came late and was not carried out.
 *    Otherwise act on the intent:
 *    - `new_task`: the agent is the directive's, else the default; the project the directive's,
 *      else the default project; the mode the directive's, else `ask`, and `ask` with a notice
 *      when the directive says `auto` on a machine where that is not available. `Projects.open`
 *      gives the working directory. Then `Sessions.begin` with a new record (the title is the
 *      first line of the prompt, cut to `TITLE_KEPT`) and the prompt. The message carries what
 *      it chose besides the prompt as `directives`: the agent, the project and the mode of the
 *      record, written as a JSON array in that order. Step 5 compares an edit with them; they
 *      are never shown and never handed to an agent. A task that cannot start (an agent this
 *      machine does not run, a project that cannot be opened) gets one notice in its thread and
 *      no record.
 *    - `follow_up`: the text goes to the session of the thread as `message`.
 *    - `command`: see below.
 *    - `notice`: the matching notice is posted into the thread.
 *    A `new_task` and a `follow_up` that were accepted get the receipt reaction, once the
 *    session has the message. When files were dropped from the message, the thread is told.
 * 5. An edit or a deletion: when the message is still waiting in the session of its thread and,
 *    for an edit, does not ask for the same any more, the session gets `retract`. Anything else
 *    is dropped. An edited message asks for the same when the text it would hand over now is the
 *    text that is waiting and, for the message a session began with (the one that carries
 *    `directives`), it would begin the same task: routed and resolved as in step 4, it is a
 *    `new_task` that can start, with the same agent, project and mode. So an edit that changes
 *    one of these three and nothing else takes the message back (one that only spells out a
 *    default does not), and so does an edit after which the message would not be handed over at
 *    all (a command, a notice, a blank text, a message for another bot) or would start nothing
 *    (an agent this machine does not run, a project that cannot be opened). The three are
 *    compared with what the waiting message chose, not with the record: a mode the owner
 *    switched with a button or a command does not touch the message, and no edit is taken for a
 *    change because of it. (The chat service also reports an edit when it adds a link preview to
 *    a message; the message then asks for the same. The deletion of a message that has replies
 *    is likely to arrive as an edit that replaces its text.)
 *
 * ## A click
 *
 * After `authorize`, a click is claimed (`action:<channel>:<message ts>:<action id>:<action ts>`)
 * so that one click delivered twice acts once. When the claim cannot be written, `handle` rejects
 * and nothing has happened; the adapter has acknowledged the click by then, so it does not come
 * again, and the owner clicks again. Then:
 * - An approval button: `checkClick` against `Sessions.approval(value)` and the thread of its
 *   session. A click that counts goes to the session as `approval_click`. A click on a card whose
 *   approval is no longer open (`not_pending`) replaces the clicked message with the line that
 *   says how it ended. The line is made with the rule the record keeps where the policy decided,
 *   so that a request the policy refused does not read as refused by the owner. A click for an
 *   approval nobody knows (`unknown`) replaces it with a line that says the request is no longer
 *   valid. Everything else is logged and dropped.
 * - A session button (stop, a mode switch, continue, start afresh): the value names a session.
 *   The click counts only when the clicked message is in that session's thread (same
 *   conversation; the thread timestamp of the click, or for a top-level message its own
 *   timestamp, equals the thread's). It goes to the session as `stop` (reason `owner`),
 *   `set_mode` (without announcement), `resume` or `fresh`. A button whose session is not known
 *   any more answers in the thread of the click that there is no task there.
 * - Any other action is logged and dropped.
 *
 * ## Commands
 *
 * In the thread of a session a command concerns that session.
 *
 * | command             | in a session's thread                  | elsewhere                               |
 * | ------------------- | -------------------------------------- | --------------------------------------- |
 * | `!help`             | the help text                          | the same                                |
 * | `!status`           | this machine's sessions that are not dormant or failed | the same               |
 * | `!projects`         | the projects of this machine           | the same                                |
 * | `!version`          | the version of the bridge              | the same                                |
 * | `!stop`             | `stop` (reason `owner`)                | with exactly one busy session, stop it; with several, say how many and how to stop one or all; with none, say so |
 * | `!stop all`         | stop every busy session, say how many  | the same                                |
 * | `!mode ask`, `auto` | `set_mode` with announcement           | say that it needs a thread              |
 * | `!mode`             | say which mode the session is in       | say that it needs a thread              |
 * | `!new`              | `fresh`                                | say that it needs a thread              |
 * | other commands      | say that the command is not available yet                                       |
 * | an unknown `!word`  | say so and list the commands                                                    |
 *
 * Busy means `queued`, `starting`, `running` or `waiting_approval`. `!mode` switches only with
 * exactly one argument that is `ask` or `auto`; anything else changes nothing and shows the
 * usage. `!projects` lists a project that cannot be used with the reason in place of its
 * directory: the reason `Projects.open` gives, which is the one a task started in that project
 * is told. A command is answered in the thread it was typed in, or in the thread its message
 * starts.
 *
 * ## Texts
 *
 * This module builds no card and no Markdown itself: every notice comes from `render.ts`, and
 * text typed by the owner or read from the configuration goes into a notice only as an argument
 * of such a function.
 *
 * ## The receipt
 *
 * The reaction `eyes` is the owner's proof that this machine has taken the message: it was
 * handed to its session. It does not say that the message is being carried out: on a day whose
 * token cap is used up the session answers with the cap notice, and the message carries the
 * receipt all the same. A message without it after ten seconds was not received.
 *
 * ## Also kept
 *
 * The conversation of the first direct message from the owner is stored under `OWNER_DM_KEY`, for
 * messages that belong to no thread.
 */

import type { Clock, IdGen, Logger, PostTarget, Store } from '../ports.ts';
import { APPROVAL_CHOICES, checkClick } from './approvals.ts';
import type { DenyReason, OwnerIdentity } from './authz.ts';
import { authorize } from './authz.ts';
import type { Command, Task, UnknownCommand } from './directives.ts';
import { AVAILABLE_COMMANDS } from './directives.ts';
import type { Outbox } from './outbox.ts';
import type { ProjectsView, StatusView } from './render.ts';
import {
  ACTIONS,
  approvalResolved,
  cardMessage,
  helpText,
  notices,
  projectsText,
  statusText,
  versionText,
} from './render.ts';
import type { Intent, RouterContext } from './router.ts';
import { route } from './router.ts';
import type { OwnerInput, Sessions } from './sessions.ts';
import type {
  AgentKind,
  Card,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  SessionPhase,
  SessionRecord,
  ThreadRef,
} from './types.ts';

/** The reaction that tells the owner this machine has the message. */
export const RECEIPT_EMOJI = 'eyes';

/** A message older than this when it arrives is not carried out. */
export const LATE_MS = 30_000;

/** Longest title stored with a session, in characters. */
export const TITLE_KEPT = 120;

/** The store key of the owner's direct-message conversation. */
export const OWNER_DM_KEY = 'owner.dm';

/** The projects of this machine, as far as the bridge needs them to start a session. */
export type Projects = {
  /** Every configured alias. */
  readonly aliases: readonly string[];
  /** The project a direct message without a directive runs in. */
  readonly defaultAlias: string;
  /**
   * The working directory of a project: the place the configuration names, an existing directory
   * with no symbolic link in its path, that is neither the home directory nor inside a
   * protected path.
   * @throws with a message fit for the owner when the directory, or an extra writable directory
   *   of the project, cannot be used.
   */
  open(alias: string): { cwd: string };
};

export type BridgeDeps = {
  /** Who may drive this bridge. The app id is known once the chat adapter is connected. */
  owner: OwnerIdentity;
  /** The user id of this machine's bot. */
  selfUserId: string;
  machine: string;
  home?: string;
  version?: string;
  sessions: Sessions;
  outbox: Outbox;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  projects: Projects;
  /** The agents this machine can run; a directive for another one is refused. */
  agents: readonly AgentKind[];
  defaultAgent: AgentKind;
  /** False on a machine whose sandbox does not work; a task that asks for `auto` starts in `ask`. */
  autoAvailable: boolean;
  /** Shown by `!status`. */
  maxRunningTurns?: number;
};

export interface Bridge {
  /**
   * Take one event from the chat adapter. Resolves once the event is claimed and handed on; what
   * it leads to happens afterwards. Rejects only when nothing has happened and the event should
   * come again: its claim could not be written, or the bridge is closed. The adapter then leaves
   * a message unacknowledged, and it is delivered again; a click it has acknowledged already,
   * and the owner has to click again.
   */
  handle(inbound: Inbound): Promise<void>;
  /**
   * Stop taking events: afterwards `handle` rejects without storing or posting anything, so a
   * message that arrives during a shutdown gets no receipt and counts as not received.
   */
  close(): void;
}

// ----------------------------------------------------------------------------- what the bridge knows by name

/**
 * Thrown inside `handle` when the claim of an event could not be written: the one failure that
 * makes it reject.
 */
class NotClaimed extends Error {}

/**
 * `error` when it says that the claim of an event could not be written, otherwise undefined. A
 * field of a malformed event can throw anything, also a value that fails when it is looked at:
 * that is no failed claim.
 */
function notClaimed(error: unknown): NotClaimed | undefined {
  try {
    return error instanceof NotClaimed ? error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a new task runs with: what its message chose, with the defaults of this machine applied.
 * `missing` names what a task cannot start without.
 */
type Choices =
  | {
      missing?: undefined;
      agent: AgentKind;
      project: string;
      /** The working directory of the project. */
      cwd: string;
      mode: Mode;
      /** The message asked for `auto` on a machine where that is not available, so the mode is `ask`. */
      autoRefused: boolean;
    }
  /** An agent this machine does not run. */
  | { missing: 'agent'; agent: AgentKind }
  /** A project that cannot be opened; `problem` says why, in words fit for the owner. */
  | { missing: 'project'; project: string; problem: string };

/** Busy: the phases in which a session has work under way, which is what `!stop` stops. */
const BUSY: ReadonlySet<SessionPhase> = new Set<SessionPhase>([
  'queued',
  'starting',
  'running',
  'waiting_approval',
]);

/** What a click on each session button hands to the session its value names. */
const SESSION_BUTTONS: ReadonlyMap<string, OwnerInput> = new Map<string, OwnerInput>([
  [ACTIONS.stop, { type: 'stop', reason: 'owner' }],
  [ACTIONS.setAuto, { type: 'set_mode', mode: 'auto', announce: false }],
  [ACTIONS.setAsk, { type: 'set_mode', mode: 'ask', announce: false }],
  [ACTIONS.resume, { type: 'resume' }],
  [ACTIONS.startFresh, { type: 'fresh' }],
]);

/** The action id of every button the bridge posts: the only ones a log line repeats. */
const KNOWN_ACTIONS: ReadonlySet<string> = new Set<string>(Object.values(ACTIONS));

/** What the id of a session starts with. */
const SESSION_ID_PREFIX = 's';

/** How the commands that take a fixed form are typed, as the notices about them show it. */
const MODE_USAGE = '!mode ask|auto';
const NEW_USAGE = '!new';

/** A chat timestamp: seconds since the epoch, written as a decimal number. */
const CHAT_TIME = /^\d+(?:\.\d+)?$/;

/** Where a reader may see a line end. */
const LINE_END = /[\n\r\v\f\u0085\u2028\u2029]/;

/** White space and control characters: what a title on one line holds as a single space. */
const GAPS = /[\s\p{Cc}]+/gu;

/** What an id looks like: a short word of letters, digits and the marks ids are written with. */
const ID_SHAPED = /^[\w.:-]{1,80}$/;

/**
 * Create the entry point of one bridge.
 *
 * Guarantees:
 * - `handle` never throws, and rejects only as its comment says.
 * - Nothing is stored, posted or handed to a session for an event that `authorize` refuses,
 *   except the `retract` of step 5.
 * - A message leads to at most one action, however often the chat service delivers it, and so
 *   does a click.
 * - A `!command` is never handed to an agent, and neither is the value of a button.
 * - A click reaches a session only for an open approval of that session, or from a message in
 *   that session's thread.
 * - A log line names things (ids, kinds, reasons) and never quotes a message or a button value.
 */
export function createBridge(deps: BridgeDeps): Bridge {
  let closed = false;

  // --------------------------------------------------------------------------- saying and logging

  /** Write a log line. A log that fails must not keep an event that was claimed from being carried out. */
  function log(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void {
    try {
      deps.logger[level](message, fields);
    } catch {
      // Nothing to tell anybody: the log is the place where it would be told.
    }
  }

  /**
   * Let a request to the outbox go without waiting for it. The outbox promises that nothing it
   * returns rejects; a promise that does all the same must not end the process.
   */
  function unawaited(queued: Promise<unknown>): void {
    Promise.resolve(queued).catch((error: unknown) => {
      log('error', 'bridge: the outbox rejected a request', { error: nameOf(error) });
    });
  }

  /** Queue a message for a thread. Not durable: it answers something the owner just did. */
  function say(thread: ThreadRef, message: Outgoing): void {
    const to: PostTarget = { channel: thread.channel, threadTs: thread.threadTs };
    unawaited(deps.outbox.post(to, message));
  }

  /** Queue the card that takes the place of the message a click was on. */
  function replaceClicked(action: InboundAction, card: Card): void {
    // The place of the replacement among the items of a thread: the thread the click names, or
    // the top level of the conversation for a message that stands there.
    const thread: PostTarget | undefined = isText(action.threadTs)
      ? { channel: action.on.channel, threadTs: action.threadTs }
      : undefined;
    unawaited(deps.outbox.update(refOf(action.on), cardMessage(card), thread));
  }

  /** Hand an input to a session. False, and a log line, when the runner did not take it. */
  function hand(sessionId: string, input: OwnerInput): boolean {
    const taken = deps.sessions.deliver(sessionId, input) === true;
    if (!taken)
      log('warn', 'bridge: a session did not take an input', { session: sessionId, input: input.type });
    return taken;
  }

  /**
   * Record that an event was seen. False when it was seen before.
   * @throws `NotClaimed` when the store cannot write it: the event then has to come again.
   */
  function claim(key: string): boolean {
    try {
      return deps.store.claim(key, deps.clock.now());
    } catch (error) {
      log('error', 'bridge: the claim of an event could not be written', { error: nameOf(error) });
      throw new NotClaimed('the claim of an event could not be written', { cause: error });
    }
  }

  // --------------------------------------------------------------------------- the way in

  function take(inbound: Inbound): void {
    const verdict = authorize(inbound, deps.owner);
    if (verdict.ok) {
      // `authorize` allows no other kind than these two.
      if (inbound.kind === 'message') takeMessage(inbound);
      else if (inbound.kind === 'action') takeClick(inbound);
      return;
    }
    if (verdict.reason === 'subtype' && isChange(inbound) && wroteIt(inbound)) {
      takeChange(inbound);
      return;
    }
    refuse(inbound, verdict.reason);
  }

  /**
   * Whether the owner wrote the message an edit or a deletion is about: as a new message, the same
   * event would be authorized (no bot, the owner's user and workspace).
   */
  function wroteIt(change: InboundMessage): boolean {
    return authorize({ ...change, subtype: undefined }, deps.owner).ok;
  }

  function refuse(inbound: Inbound, reason: DenyReason): void {
    const kind = kindOf(inbound);
    // The bridge's own posts and edits come back as events, one for every redraw of an activity
    // message. They are dropped without a line.
    if (kind === 'message' && (reason === 'bot' || reason === 'subtype')) return;
    log(kind === 'message' ? 'info' : 'warn', 'bridge: an event was refused', {
      kind: kind ?? 'unknown',
      reason,
      ...placeOf(inbound),
    });
  }

  function routing(): RouterContext {
    return {
      selfUserId: deps.selfUserId,
      ownsThread: (thread) => deps.sessions.find(thread) !== undefined,
      // No channel is bound to a project in this version: `!bind` is not available yet.
      boundProject: () => undefined,
      aliases: deps.projects.aliases,
    };
  }

  // --------------------------------------------------------------------------- a message

  function takeMessage(message: InboundMessage): void {
    if (!isMessage(message)) {
      log('warn', 'bridge: a message that is not shaped as one was dropped', {});
      return;
    }
    const place = placeOf(message);
    const intent = route(message, routing());
    if (intent.kind === 'ignore') {
      log('info', 'bridge: a message is not for this bot', { ...place, reason: intent.reason });
      return;
    }
    if (!claim(`message:${message.ref.channel}:${message.ref.ts}`)) {
      log('info', 'bridge: a message was delivered again', place);
      return;
    }
    rememberOwnerConversation(message);
    const now = deps.clock.now();
    const age = ageOf(message.ref.ts, now);
    // A timestamp that is no time cannot show that the message is fresh, so it counts as late.
    if (age === undefined || age > LATE_MS) {
      say(intent.thread, cardMessage(notices.arrivedLate()));
      log('warn', 'bridge: a message came late and was not carried out', { ...place, intent: intent.kind });
      return;
    }
    switch (intent.kind) {
      case 'new_task':
        startTask(message, intent, now);
        return;
      case 'follow_up':
        followUp(message, intent);
        return;
      case 'command':
        runCommand(intent.thread, intent.command);
        log('info', 'bridge: a command was answered', { ...place, command: commandName(intent.command) });
        return;
      case 'notice':
        say(intent.thread, cardMessage(noticeOf(intent)));
        log('info', 'bridge: a message was answered with a notice', { ...place, notice: intent.notice });
        return;
    }
  }

  /**
   * Keep the conversation of the owner's direct messages, for messages that belong to no thread.
   * There is one such conversation between an owner and a bot, so the value is written with the
   * first direct message and again only if it ever names another conversation.
   */
  function rememberOwnerConversation(message: InboundMessage): void {
    if (message.surface !== 'dm') return;
    try {
      if (deps.store.getValue(OWNER_DM_KEY) !== message.ref.channel) {
        deps.store.setValue(OWNER_DM_KEY, message.ref.channel);
      }
    } catch (error) {
      // The message is claimed: it is carried out whether or not this could be written.
      log('warn', 'bridge: the conversation of the owner could not be stored', { error: nameOf(error) });
    }
  }

  function startTask(
    message: InboundMessage,
    intent: Extract<Intent, { kind: 'new_task' }>,
    now: number,
  ): void {
    const { task, thread } = intent;
    const place = placeOf(message);
    const chosen = choicesOf(task);
    if (chosen.missing === 'agent') {
      const { agent } = chosen;
      say(thread, cardMessage(notices.agentUnavailable(agent, deps.agents)));
      log('warn', 'bridge: a task was not started', { ...place, reason: 'agent_unavailable', agent });
      return;
    }
    if (chosen.missing === 'project') {
      const { project } = chosen;
      say(thread, cardMessage(notices.projectUnavailable(project, chosen.problem)));
      log('warn', 'bridge: a task was not started', { ...place, reason: 'project_unavailable', project });
      return;
    }
    const { agent, project, cwd, mode, autoRefused } = chosen;
    const record: SessionRecord = {
      id: deps.ids.next(SESSION_ID_PREFIX),
      thread: { channel: thread.channel, threadTs: thread.threadTs },
      agent,
      project,
      cwd,
      mode,
      phase: 'dormant',
      title: titleOf(task.prompt),
      waiting: [],
      createdAt: now,
      activeAt: now,
      processGroups: [],
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    try {
      deps.sessions.begin(record, {
        id: message.ref.ts,
        text: task.prompt,
        directives: directivesOf(chosen),
      });
    } catch (error) {
      // Nothing was started, and the message gets no receipt: the owner sends it again.
      log('warn', 'bridge: a task was not started', { ...place, reason: 'not_begun', error: nameOf(error) });
      return;
    }
    deps.outbox.react(refOf(message.ref), RECEIPT_EMOJI);
    if (autoRefused) say(thread, cardMessage(notices.autoUnavailable()));
    if (intent.attachmentsIgnored) say(thread, cardMessage(notices.attachmentsIgnored()));
    log('info', 'bridge: a task was started', { ...place, session: record.id, agent, project, mode });
  }

  /**
   * What a task chooses besides its prompt, as step 4 says. One function for a new message and
   * for the edit of a waiting one, which is judged as the new message it would be.
   */
  function choicesOf(task: Task): Choices {
    const agent = task.agent ?? deps.defaultAgent;
    if (!deps.agents.includes(agent)) return { missing: 'agent', agent };
    const project = task.project ?? deps.projects.defaultAlias;
    const opened = openProject(project);
    if (opened.cwd === undefined) return { missing: 'project', project, problem: opened.problem };
    // Only `true` says that automatic mode can be used on this machine.
    const autoRefused = task.mode === 'auto' && deps.autoAvailable !== true;
    const mode: Mode = task.mode === 'auto' && !autoRefused ? 'auto' : 'ask';
    return { agent, project, cwd: opened.cwd, mode, autoRefused };
  }

  /** The working directory of a project, or why it cannot be used, in words fit for the owner. */
  function openProject(
    alias: string,
  ): { cwd: string; problem?: undefined } | { cwd?: undefined; problem: string } {
    try {
      const { cwd } = deps.projects.open(alias);
      return isText(cwd) ? { cwd } : { problem: '' };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : '' };
    }
  }

  function followUp(message: InboundMessage, intent: Extract<Intent, { kind: 'follow_up' }>): void {
    const place = placeOf(message);
    const session = deps.sessions.find(intent.thread);
    if (session === undefined) {
      // The router asked the same question a moment ago and was told that the thread has a session.
      log('warn', 'bridge: the session of a thread is gone', place);
      return;
    }
    if (!hand(session.id, { type: 'message', message: { id: message.ref.ts, text: intent.text } })) return;
    deps.outbox.react(refOf(message.ref), RECEIPT_EMOJI);
    if (intent.attachmentsIgnored) say(intent.thread, cardMessage(notices.attachmentsIgnored()));
    log('info', 'bridge: a message was handed to its session', { ...place, session: session.id });
  }

  function noticeOf(intent: Extract<Intent, { kind: 'notice' }>): Card {
    switch (intent.notice) {
      case 'foreign_thread':
        return notices.foreignThread(deps.machine);
      case 'no_session':
        return notices.noSession();
      case 'needs_binding':
        return notices.needsBinding(deps.projects.aliases);
      case 'attachments_unsupported':
        return notices.attachmentsUnsupported();
      case 'unknown_project':
        return notices.unknownProject(intent.detail ?? '', deps.projects.aliases);
    }
  }

  // --------------------------------------------------------------------------- commands

  /**
   * Carry out a command. It concerns the session that lives in `thread`, if one does; `thread` is
   * also where it is answered.
   */
  function runCommand(thread: ThreadRef, command: Command | UnknownCommand): void {
    if ('unknown' in command) {
      say(thread, cardMessage(notices.unknownCommand(command.unknown, AVAILABLE_COMMANDS)));
      return;
    }
    if (!AVAILABLE_COMMANDS.includes(command.name)) {
      say(thread, cardMessage(notices.commandUnavailable(command.name)));
      return;
    }
    const session = deps.sessions.find(thread);
    switch (command.name) {
      case 'help':
        say(
          thread,
          markdown(helpText({ machine: deps.machine, agents: deps.agents, commands: AVAILABLE_COMMANDS })),
        );
        return;
      case 'status':
        say(thread, markdown(statusText(statusView())));
        return;
      case 'projects':
        say(thread, markdown(projectsText(projectsView())));
        return;
      case 'version':
        say(thread, markdown(versionText({ machine: deps.machine, version: deps.version })));
        return;
      case 'stop':
        stop(thread, command.args, session);
        return;
      case 'mode':
        switchMode(thread, command.args, session);
        return;
      case 'new':
        startAfresh(thread, command.args, session);
        return;
      default:
        // Listed as available and without a branch here: not carried out either.
        say(thread, cardMessage(notices.commandUnavailable(command.name)));
    }
  }

  /** What `!status` shows: this machine's sessions that are neither dormant nor failed. */
  function statusView(): StatusView {
    return {
      machine: deps.machine,
      home: deps.home,
      version: deps.version,
      maxRunningTurns: deps.maxRunningTurns,
      sessions: deps.sessions
        .list()
        .filter((session) => session.phase !== 'dormant' && session.phase !== 'failed'),
    };
  }

  function projectsView(): ProjectsView {
    return {
      machine: deps.machine,
      home: deps.home,
      defaultAlias: deps.projects.defaultAlias,
      // A project whose directory cannot be used is still listed: with the reason a task started
      // in it is told, which the list shows in place of the directory.
      projects: deps.projects.aliases.map((alias) => {
        const opened = openProject(alias);
        return opened.cwd === undefined
          ? { alias, cwd: '', problem: opened.problem }
          : { alias, cwd: opened.cwd };
      }),
    };
  }

  /**
   * `!stop`. A stop is never refused over a word that follows it: `all` as the first argument
   * stops every busy session, and anything else is read as `!stop` alone.
   *
   * In the thread of a session the session answers. Elsewhere the bridge does, in the thread of
   * the command, as for every command: the sessions it stops say so in threads of their own.
   */
  function stop(thread: ThreadRef, args: readonly string[], session: SessionRecord | undefined): void {
    const everything = args[0] === 'all';
    if (!everything && session !== undefined) {
      hand(session.id, { type: 'stop', reason: 'owner' });
      return;
    }
    const busy = deps.sessions.list().filter((task) => BUSY.has(task.phase));
    if (!everything && busy.length > 1) {
      say(thread, cardMessage(notices.severalBusy(busy.length)));
      return;
    }
    let stopped = 0;
    for (const task of busy) {
      if (hand(task.id, { type: 'stop', reason: 'owner' })) stopped += 1;
    }
    say(thread, cardMessage(notices.stoppedAll(stopped)));
  }

  /**
   * `!mode`. Arguments that are neither none nor exactly one of `ask` and `auto` change nothing
   * and show the usage, wherever they were typed.
   */
  function switchMode(thread: ThreadRef, args: readonly string[], session: SessionRecord | undefined): void {
    const [word] = args;
    const wanted: Mode | undefined =
      args.length === 1 && (word === 'ask' || word === 'auto') ? word : undefined;
    if (args.length > 0 && wanted === undefined) {
      say(thread, cardMessage(notices.usage(MODE_USAGE)));
    } else if (session === undefined) {
      say(thread, cardMessage(notices.needsThread('!mode')));
    } else if (wanted === undefined) {
      say(thread, cardMessage(notices.modeIs(session.mode)));
    } else {
      hand(session.id, { type: 'set_mode', mode: wanted, announce: true });
    }
  }

  /**
   * `!new`. It drops a conversation, so it does that only when it was typed alone: with anything
   * behind it, nothing changes and the usage is shown.
   */
  function startAfresh(thread: ThreadRef, args: readonly string[], session: SessionRecord | undefined): void {
    if (args.length > 0) say(thread, cardMessage(notices.usage(NEW_USAGE)));
    else if (session === undefined) say(thread, cardMessage(notices.needsThread(NEW_USAGE)));
    else hand(session.id, { type: 'fresh' });
  }

  // --------------------------------------------------------------------------- an edit or a deletion

  /**
   * Step 5. Nothing is stored and nothing is posted here: the session says what a retraction
   * leads to, and a retraction that is delivered twice finds nothing waiting the second time.
   */
  function takeChange(change: InboundMessage): void {
    if (!isMessage(change)) {
      log('warn', 'bridge: a message that is not shaped as one was dropped', {});
      return;
    }
    const session = deps.sessions.find(threadOf(change));
    const waiting = session?.waiting.find((held) => held.id === change.ref.ts);
    if (session === undefined || waiting === undefined) return;
    // The chat service reports an edit for more than a change of the text (a link preview that
    // was added, for one). Only what the message asks for decides.
    if (change.subtype === 'message_changed' && asksTheSame(change, waiting)) return;
    if (!hand(session.id, { type: 'retract', messageId: waiting.id })) return;
    log('info', 'bridge: a waiting message was taken back', {
      ...placeOf(change),
      session: session.id,
      change: change.subtype,
    });
  }

  /**
   * Whether a message, as it reads now, still asks for what is waiting. A message that waits
   * without `directives` (a reply) does when it would hand over the same text. The message a
   * session began with carries what it chose: it does when, routed as a new message is, it would
   * begin a task with the same prompt and the same choices. A task that cannot start begins
   * nothing.
   */
  function asksTheSame(message: InboundMessage, waiting: OwnerMessage): boolean {
    if (waiting.directives === undefined) return textHandedOver(message) === waiting.text;
    const intent = route(message, routing());
    if (intent.kind !== 'new_task' || intent.task.prompt !== waiting.text) return false;
    const chosen = choicesOf(intent.task);
    return chosen.missing === undefined && directivesOf(chosen) === waiting.directives;
  }

  /**
   * The text a message would hand to an agent as it reads now, routed as a new message is;
   * undefined when it would not be handed over at all (it is a command now, a notice, or not for
   * this bot).
   */
  function textHandedOver(message: InboundMessage): string | undefined {
    const intent = route(message, routing());
    if (intent.kind === 'new_task') return intent.task.prompt;
    return intent.kind === 'follow_up' ? intent.text : undefined;
  }

  // --------------------------------------------------------------------------- a click

  function takeClick(action: InboundAction): void {
    if (!isClick(action)) {
      log('warn', 'bridge: a click that names no button or no message was dropped', {});
      return;
    }
    const what = { ...placeOf(action), action: actionName(action.actionId) };
    // A click that carries no time cannot be told from the next one on the same button: it then
    // counts once for that button of that message.
    const clickedAt = isText(action.actionTs) ? action.actionTs : '';
    if (!claim(`action:${action.on.channel}:${action.on.ts}:${action.actionId}:${clickedAt}`)) {
      log('info', 'bridge: a click was delivered again', what);
      return;
    }
    const input = SESSION_BUTTONS.get(action.actionId);
    if (APPROVAL_CHOICES.has(action.actionId)) approvalClick(action, what);
    else if (input !== undefined) sessionClick(action, input, what);
    else log('warn', 'bridge: a click on a button this version does not know was dropped', what);
  }

  function approvalClick(action: InboundAction, what: Record<string, unknown>): void {
    const record = isText(action.value) ? deps.sessions.approval(action.value) : undefined;
    const session = record === undefined ? undefined : deps.sessions.get(record.sessionId);
    const check = checkClick(record, action, session?.thread);
    if (record === undefined || (!check.ok && check.problem === 'unknown')) {
      replaceClicked(action, notices.requestInvalid());
      log('info', 'bridge: a click named no approval', what);
      return;
    }
    const named = { ...what, approval: record.id, session: record.sessionId };
    if (check.ok) {
      const on = refOf(action.on);
      if (
        hand(record.sessionId, { type: 'approval_click', approvalId: record.id, choice: check.choice, on })
      ) {
        log('info', 'bridge: a click on an approval was handed to its session', {
          ...named,
          choice: check.choice,
        });
      }
      return;
    }
    if (check.problem === 'not_pending' && check.state !== undefined && check.state !== 'pending') {
      // The record keeps the rule when the policy decided: the line then says that the policy did.
      replaceClicked(action, approvalResolved(check.state, record.summary, record.rule));
      log('info', 'bridge: a click came for an approval that was decided', { ...named, state: check.state });
      return;
    }
    log('warn', 'bridge: a click on an approval did not count', { ...named, problem: check.problem });
  }

  function sessionClick(action: InboundAction, input: OwnerInput, what: Record<string, unknown>): void {
    const session = isText(action.value) ? deps.sessions.get(action.value) : undefined;
    const clicked = threadOfClick(action);
    if (session === undefined) {
      if (clicked !== undefined) say(clicked, cardMessage(notices.noSession()));
      log('info', 'bridge: a click named no session', what);
      return;
    }
    if (clicked === undefined || !sameThread(clicked, session.thread)) {
      log('warn', 'bridge: a click from outside the thread of its session did not count', {
        ...what,
        session: session.id,
      });
      return;
    }
    // A copy: the session keeps what it is handed.
    if (hand(session.id, { ...input })) {
      log('info', 'bridge: a click was handed to its session', { ...what, session: session.id });
    }
  }

  return {
    handle(inbound) {
      // Closed: every event is turned away before it is looked at, whoever sent it, so that the
      // chat service delivers a message again to the bridge that starts next.
      if (closed) return Promise.reject(new Error('the bridge is closed'));
      try {
        take(inbound);
      } catch (error) {
        const unclaimed = notClaimed(error);
        if (unclaimed !== undefined) return Promise.reject(unclaimed.cause);
        log('error', 'bridge: an event could not be handled', { error: nameOf(error) });
      }
      return Promise.resolve();
    },
    close() {
      closed = true;
    },
  };
}

// ----------------------------------------------------------------------------- values the types rule out

/** A usable identifier: a string that is not empty. */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Whether `value` says which message it is: a conversation and a timestamp, both text. */
function namesMessage(value: unknown): value is MessageRef {
  if (typeof value !== 'object' || value === null) return false;
  const { channel, ts }: { channel?: unknown; ts?: unknown } = value;
  return isText(channel) && isText(ts);
}

/** `message` or `action` for an event of that kind, undefined for anything else. */
function kindOf(inbound: Inbound): Inbound['kind'] | undefined {
  if (typeof inbound !== 'object' || inbound === null) return undefined;
  return inbound.kind === 'message' || inbound.kind === 'action' ? inbound.kind : undefined;
}

/** Whether an event reports that a message was edited or deleted. */
function isChange(inbound: Inbound): inbound is InboundMessage {
  if (typeof inbound !== 'object' || inbound === null || inbound.kind !== 'message') return false;
  return inbound.subtype === 'message_changed' || inbound.subtype === 'message_deleted';
}

/**
 * Whether a message is shaped as its type says, as far as routing, the store and a session rely
 * on it. An adapter parses untyped data, and what passes here is handed on as it is.
 */
function isMessage(message: InboundMessage): boolean {
  const { ref, threadTs, text, mentions, hasFiles }: { [Field in keyof InboundMessage]?: unknown } = message;
  return (
    namesMessage(ref) &&
    (threadTs === undefined || typeof threadTs === 'string') &&
    typeof text === 'string' &&
    Array.isArray(mentions) &&
    typeof hasFiles === 'boolean'
  );
}

/** Whether a click says which button it is and which message carries it. */
function isClick(action: InboundAction): boolean {
  const { on, actionId }: { [Field in keyof InboundAction]?: unknown } = action;
  return namesMessage(on) && isText(actionId);
}

// ----------------------------------------------------------------------------- threads and time

/** The thread a message stands in: the one it replies in, or for a top-level message the one it starts. */
function threadOf(message: InboundMessage): ThreadRef {
  const root = isText(message.threadTs) ? message.threadTs : message.ref.ts;
  return { channel: message.ref.channel, threadTs: root };
}

/**
 * The thread the clicked message is in, judged as `checkClick` judges it: the thread the click
 * names, or for a top-level message the thread that message starts. A click that names a thread
 * timestamp which is not text, or is empty, is in no thread.
 */
function threadOfClick(action: InboundAction): ThreadRef | undefined {
  const threadTs: unknown = action.threadTs ?? action.on.ts;
  return isText(threadTs) ? { channel: action.on.channel, threadTs } : undefined;
}

/** A reference to the same message that holds nothing else, whatever the event carried in its place. */
function refOf(ref: MessageRef): MessageRef {
  return { channel: ref.channel, ts: ref.ts };
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

/** How old a message is at `now`, by its own timestamp; undefined when that is no time. */
function ageOf(ts: string, now: number): number | undefined {
  if (!CHAT_TIME.test(ts)) return undefined;
  const age = now - Number(ts) * 1000;
  return Number.isFinite(age) ? age : undefined;
}

// ----------------------------------------------------------------------------- text

/**
 * The title of a task: the first line of its prompt, on one line (white space and control
 * characters as single spaces), at most `TITLE_KEPT` characters. A longer line ends in `…`, and
 * the cut never splits a surrogate pair.
 */
function titleOf(prompt: string): string {
  const firstLine = prompt.split(LINE_END, 1)[0] ?? '';
  const line = firstLine.toWellFormed().replace(GAPS, ' ').trim();
  if (line.length <= TITLE_KEPT) return line;
  const last = line.charCodeAt(TITLE_KEPT - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? TITLE_KEPT - 2 : TITLE_KEPT - 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

/**
 * What the first message of a task chose besides its prompt, in the one form it is kept in: the
 * agent, the project and the mode of the record, as a JSON array in that order. Two messages
 * chose the same exactly when this text is the same for both.
 */
function directivesOf(chosen: { agent: AgentKind; project: string; mode: Mode }): string {
  return JSON.stringify([chosen.agent, chosen.project, chosen.mode]);
}

/** A text of `render.ts` as a message. */
function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

// ----------------------------------------------------------------------------- what a log line may hold

/**
 * The name of what was thrown. Its text is not logged: it can quote what the event held. A value
 * that fails when it is looked at, or whose name is no text, is named by a word of the bridge.
 */
function nameOf(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : typeof error;
    return typeof name === 'string' ? name : 'Error';
  } catch {
    return 'unknown';
  }
}

/** `value` when it is shaped like an id, otherwise a word that says it is none. */
function idOf(value: unknown): string {
  return typeof value === 'string' && ID_SHAPED.test(value) ? value : '(no id)';
}

/** The message an event is about, for a log line; nothing when the event does not say. */
function placeOf(inbound: Inbound): { channel?: string; ts?: string } {
  if (typeof inbound !== 'object' || inbound === null) return {};
  const place: unknown = inbound.kind === 'message' ? inbound.ref : inbound.on;
  return namesMessage(place) ? { channel: idOf(place.channel), ts: idOf(place.ts) } : {};
}

/** The id of a button the bridge posts, or a word for any other. */
function actionName(actionId: string): string {
  return KNOWN_ACTIONS.has(actionId) ? actionId : 'unknown';
}

/** The canonical name of a command, or a word for a `!word` that is none. The word itself is not logged. */
function commandName(command: Command | UnknownCommand): string {
  return 'unknown' in command ? 'unknown' : command.name;
}
