/**
 * Runs the sessions of one machine.
 *
 * `session.ts` says what a session does; this module makes it happen. For every session it keeps a
 * mailbox, calls `reduce`, stores what changed, turns what is to be said into messages
 * (`present.ts`) and carries the effects out through the ports. Whatever an effect leads to (an
 * agent that opened, a message that was posted, a timer that fired) comes back as a new input for
 * the same mailbox.
 *
 * ## Applying an input
 *
 * Inputs of one session are applied one at a time, in the order they were handed in; only a
 * permission request that is on its way goes in front of what the owner did (see "Permission
 * requests"). An input that is handed in while no other input of that session is being applied
 * is applied before the call returns: `reduce`, the store, and the START of every effect, in
 * order. No effect is awaited before the next input: a post that is retried for an hour, or an
 * agent that does not answer, never keeps a stop from being applied.
 *
 * Everything one input writes (the record, approvals, durable messages and replacements, the
 * day's tokens) is one `Store.batch` of the runner's own; callers do not wrap `begin` or
 * `deliver` in a batch of theirs. Memory is the truth while the process lives: an input is
 * applied and its effects are carried out whether or not the write succeeds. When a write fails,
 * the failure is logged, the record is written again with the next input of that session, and
 * the owner is told once per outage, in the thread of the session that hit it. A session touched
 * since the start stays in memory until it is dormant or failed with nothing waiting; a record
 * read from the store later that a previous run left at work is settled as in `recover` before
 * any input is applied to it.
 *
 * ## Once the runner is over
 *
 * The runner is over when `shutdown` has resolved, and from then on no input is applied but one.
 * The outbox goes on sending what is left for a while (`Outbox.drained`), and a message of a
 * session that is posted in that time answers `posted` like any other: a message with a slot,
 * and the first activity message of a turn. That input is still applied: `reduce`, then one
 * write with the record and with what the effects hand to the store and to the outbox
 * (`put_approval`, `usage`, and everything that goes to chat). No other effect is carried out:
 * no timer is started, no slot is taken or given back, nothing is done on an agent, and no
 * `log` effect is written. Every other input is dropped.
 *
 * Without it the record would not name a message that stands in the thread. The mode button of
 * a control card would switch the mode and leave the card as it is, and a control card that was
 * on its way while the mode was switched would go on showing the mode before. The card of a
 * request that the stop decided before the card arrived would offer its buttons for good. The
 * session draws such a control card again, and replaces such a card of a request, when it
 * learns its place (`posted` in `session.ts`). What it puts there is durable, and the outbox
 * stores a durable item at the moment it is handed one, whether or not it still sends: a
 * replacement that does not leave before the outbox stops is in the store with the record that
 * names the place, and the next run sends it (`Outbox.recover`).
 *
 * ## Effects
 *
 * - `say`, `redraw_control`, `approval_outcome`, `activity`, `activity_done`: `present`, then the
 *   outbox, in the session's thread. A post with a slot answers `posted` when the message exists
 *   and `post_failed` when it was given up as `rejected` or for its `attachment`; the first
 *   activity message of a turn answers `posted` with slot `activity`. A post or an upload that
 *   was given up because its place is `gone` answers `thread_gone`. The outbox says why it gave
 *   something up for those two only: an activity message that could not be shown and a
 *   replacement that was not applied answer nothing, so a thread that is gone is noticed with
 *   the next post into it. A post, an upload and a replacement are handed to the outbox as
 *   durable where the presentation says so, and the outbox stores a durable item at the moment
 *   it is handed one: inside the write of the input. So the line that replaces the card of a
 *   decided approval is in the store with the decided record or not at all, and a control card
 *   that is drawn again is there with the record that holds its mode or not at all: a run that
 *   goes away before either was sent leaves it to the next (`Outbox.recover`). A `say` that
 *   names a place (`Saying.redraw`: a card the owner tapped is drawn again, as the question in
 *   front of the switch to automatic mode or without it) is presented as a replacement that is
 *   not durable, in place of a post, and answers nothing.
 * - `agent_open`: first kill what the record still names of an earlier run (`ProcessPort`), and
 *   answer `open_failed` when something survives; groups without a reading time are left alone,
 *   as in `recover`, and keep no agent from opening. Then build the spec from the record and
 *   `deps.launch`, open the driver's session and start reading its events: each becomes an
 *   `agent` input, the end of the stream `agent_ended`; a read that rejects becomes a `fatal`
 *   event followed by `agent_ended`. Answer `opened`. Anything thrown, and an open that has not
 *   settled after `openTimeoutMs`, answers `open_failed`; a session that arrives after that is
 *   closed, and while such an open has still not settled the session is not opened again
 *   (`agent_open` answers `open_failed` at once): one session never has two agents.
 * - A `session` event whose model is not the one the agent was opened with never reaches the
 *   session as it is: the agent is closed and the session gets a `fatal` event (not resumable)
 *   that names both models. A bridge runs the model it was configured for or nothing.
 * - `agent_send`, `agent_set_mode`: the calls of the same name; a mode that was applied answers
 *   `mode_applied`. A send that rejects answers `send_failed` while its agent is still the
 *   session's own; once the session was told that this agent is over, the rejection is logged
 *   and dropped.
 * - `agent_stop`: one chain: `interrupt()`, then `close()` whether the interrupt resolved or
 *   rejected. `agent_close`: `close()`. When the stream of events has not ended `closeTimeoutMs`
 *   after either, the runner calls `close()` where an interrupt that has not answered kept the
 *   chain from it, kills the session's process groups itself (the record's and a last
 *   `processGroups()`, through `ProcessPort.killGroups` with the present time), logs what
 *   survived, and hands in `agent_ended`; events of that agent that arrive later are dropped.
 * - `permit`: resolve the `decide` call it names. See "Permission requests".
 * - `slot_request`, `slot_release`: see "Slots". `timer`, `put_approval`, `usage` (added to the
 *   day with `addTokens`), `log`: as they say.
 *
 * The runner has no words of its own for the owner. Where it is the runner that refuses an open
 * or gives one up (`OpenRefusal`), the reason in `open_failed` is the line `agentFailures.open`
 * of `renderer.ts` has for it. A reason that `deps.launch` threw is passed on as it is, cut to
 * what a message can show: a launch throws a sentence for the owner. A driver throws words for
 * a log, which can name a path of the machine, and the text of what it threw never reaches the
 * session. An `open` that the driver refused answers `open_failed` with the line that says the
 * reason is in the log (`agentFailures.open('driver')`). Of a `send`, a `setMode`, an `interrupt` or a
 * `close` that failed the session hears at most that it failed (`send_failed`). A read of the
 * events that rejects is told with `agentFailures.brokenStream`, which names the kind of the
 * error; that line and `agentFailures.wrongModel` are the messages of the `fatal` events the
 * runner makes up. What an agent reports in an event of its own (the message of a `fatal`
 * event, the error of a turn) is passed on with the event. The log names the reason or the
 * kind of the error and never holds a line of `renderer.ts`. What the runner itself says in
 * chat (that the store fails, the line of an approval a restart cancelled, the card of an
 * activity a restart cut) it builds with the renderer of the voice it says it with (see
 * "Voices"), which is also the one `present` gets in its context; a voice that names none says
 * it with the renderer of Slack's chat profile.
 *
 * ## Voices
 *
 * How the runner speaks in the places of one chat service is a voice (`Voice`): the outbox
 * that sends there, the owner who is mentioned there, and the renderer that writes for there.
 * The runner of a machine of one chat service is handed the three among what it is made with,
 * and they are its one voice, in every place. The runner of a machine of several chat services
 * is handed their voices (`Voices`), which say for every conversation whose it is.
 *
 * A session has the voice of the conversation its thread stands in, from the moment it comes
 * into memory for as long as it stays there. Everything it says goes through that voice: what
 * `present` builds is built for its owner and by its renderer, what the runner says itself is
 * built by its renderer, and all of it is handed to its outbox. The line that replaces the card
 * of an approval whose session is at rest or gone goes through the voice of the conversation
 * the card stands in. `settled` waits for the outbox of every voice.
 *
 * Everything else is one for the machine, whatever voice a session has: the store and its
 * batches, the slots, the tokens of the day, the timers and the agents, and that the owner is
 * told once of an outage of the store.
 *
 * ## Permission requests
 *
 * A `DriverHost` is made for one opened agent. For every `decide` call the runner mints a call
 * id of its own and keeps the request and the way to answer under it; the driver's request id is
 * never used as a key. The call is handed to the session as `permission` on the next turn of the
 * event loop (`Clock.soon`), so that every event the driver emitted before it has been applied.
 *
 * An input of the owner does not overtake a call that is on that way. When the turn of an input
 * that came through `deliver` has come, every call of the session's agent that has not reached
 * the session is handed in and applied in front of it, in the order the calls were made. The
 * session then judges what the owner did with the request open (by the rules of `session.ts` a
 * message answers it, a stop cancels it, a click finds it), and what the owner wrote is never
 * sent to an agent whose request is still on its way. A call that was handed in like this is
 * not handed in again when its turn of the event loop comes, and it can reach the session ahead
 * of an event the driver emitted just before it asked. Every other input (an event of the
 * agent, a timer, a slot) leaves the calls on their way.
 *
 * The promise never rejects. When the driver's signal fires for a call the session has been
 * handed, the session gets `permission_void`, and the call is denied (`cancelled`) unless the
 * session answered it with that input. A signal that fires before the call has reached the
 * session, or that has fired when the driver asks, denies the call at once (`cancelled`), and
 * the session sees nothing of it.
 *
 * A `permit` that allows with a `subjectHash` is passed on as allow only when the digest of
 * `approvalSubject` of the request kept for that call equals it; otherwise the call is denied
 * (`unverified`) and an error is logged. A `decide` on the host of an agent whose stream has
 * ended is denied at once and never reaches the session, and calls still unanswered when a
 * stream ends are denied (`cancelled`). The words of the runner's own denials come from
 * `denyMessage` in `approvals.ts`, like the session's.
 *
 * ## Slots
 *
 * A session holds a slot from the grant until its agent has ended, and at most
 * `limits.maxRunningTurns` are held. After every input of any session, and while requests wait:
 * a free slot goes to the request that has waited longest; otherwise, for each waiting request
 * that has no eviction under way, the session that has been idle longest and was not yet asked
 * since it became idle is sent `evict`. Every waiting session is told its place (`slot`, not
 * granted) when it asks and whenever the place changes. `slot_release` from a session that holds
 * neither a slot nor a place does nothing.
 *
 * A slot that was given back is free only when no agent can still run for it. One that a
 * session gave back before its agent had ended stays taken until that agent has ended. One
 * whose open timed out stays taken until that open settles and, when an agent arrives from it
 * after all (it is closed at once), until that agent has ended or the runner has removed it.
 * The session whose open timed out is no exception: while no other slot is free it waits in the
 * queue for its own earlier open.
 *
 * ## While an agent is open
 *
 * Its process groups are read when it has opened, about a second after every step that starts,
 * and every `GROUPS_POLL_MS`; they are handed to the session as `groups` when they changed, and
 * at least every `GROUPS_REFRESH_MS`, with the time the driver read them.
 *
 * While any session has a turn in progress the machine is kept awake (`AwakePort`).
 *
 * ## Time away
 *
 * The clock is looked at before any input is applied, with every timer that fires, and at least
 * every `HEARTBEAT_MS`. The gap is the lateness of the pending timer that is due first: what the
 * clock shows beyond the moment that timer was due. A gap of at least `AWAY_MS` means that the
 * machine was away (asleep). The gap is never longer than the machine was away, and shorter by
 * at most what that timer had left when the machine went away, which the heartbeat keeps at
 * `HEARTBEAT_MS` or less.
 *
 * When the machine was away, every pending timer of a session or of an agent is moved by the
 * gap, the timer that revealed the gap included: it is started again with the time it had left
 * when the gap began. So a timer that kept counting while the machine slept, and fell due
 * meanwhile, does not run for it: it goes on with what it had left when the machine went away,
 * less what the first timer had left then. Time away that is measured shorter than `AWAY_MS`
 * is not given back to the timers that counted it. Every session that is not dormant gets
 * `wake` with the length of the gap, BEFORE the input or timer that revealed it is applied
 * (`wake` carries no time, so a session must still be as it was during the gap when it gets it).
 *
 * ## A log line
 *
 * names things and never quotes them: ids, stages, types, counts and durations, never message
 * text, a request's content, an agent's text or an environment. An error is logged by its kind.
 * One line holds the text of an error as well: what a driver threw from `open`, cut to
 * `ERROR_LOGGED` characters. The owner is told the runner's own line in its place, so the log is
 * where the reason can be read: a file only the owner can read, out of which the logger strikes
 * the secrets of the machine (`adapters/logger.ts`).
 */

import type {
  AgentDriver,
  AgentSession,
  AwakePort,
  Clock,
  DriverHost,
  IdGen,
  Logger,
  PostTarget,
  ProcessPort,
  SessionSpec,
  Store,
} from '../ports.ts';
import { approvalSubject, denyMessage, resolved } from './approvals.ts';
import type { Delivery, Outbox, PostOptions, UpdateOptions } from './outbox.ts';
import type { Decision } from './policy.ts';
import type { ChatEffect, Outbound, PresentContext } from './present.ts';
import { interruptedActivity, present, restartNotice } from './present.ts';
import type { OpenRefusal, Renderer } from './renderer.ts';
import { agentFailures, cardMessage, rendererOr } from './renderer.ts';
import type {
  PostSlot,
  Reduced,
  SessionContext,
  SessionEffect,
  SessionInput,
  SessionLimits,
  SessionState,
  TimerName,
} from './session.ts';
import { initialState, reduce } from './session.ts';
import type {
  AgentEvent,
  AgentKind,
  ApprovalRecord,
  Fence,
  MessageRef,
  Mode,
  Outgoing,
  OwnerMessage,
  PermissionDecision,
  PermissionRequest,
  SessionRecord,
  ThreadRef,
} from './types.ts';
import { addTokens, tokensUsed, usageDay } from './usage.ts';

/** How often the process groups of an open agent are read. */
export const GROUPS_POLL_MS = 2000;

/** How long after the start of a step the process groups are read: the group of a command shows up within about a second. */
export const GROUPS_AFTER_STEP_MS = 1000;

/** How often the process groups are stored again while they do not change. */
export const GROUPS_REFRESH_MS = 30_000;

/** How often the clock is looked at for time away. */
export const HEARTBEAT_MS = 10_000;

/** A gap of at least this much between the clock and the timers means the machine was away. */
export const AWAY_MS = 60_000;

/** A session nobody touched for this long is removed from the store. */
export const SESSION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** A decided approval is removed from the store this long after its decision. */
export const APPROVAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** How often, after `recover`, the store is looked through for what is past its retention. */
export const RETENTION_EVERY_MS = 24 * 60 * 60 * 1000;

/** The store key of the boot id the previous run saw. */
export const BOOT_KEY = 'boot';

/** What is stored under `BOOT_KEY` by a run that could not tell its boot: no boot id reads like it. */
const BOOT_UNKNOWN = '';

/** What an agent of one session is opened with, besides what the record says. */
export type Launch = {
  /** The boundary of the session. `cwd` is the record's working directory, canonical. */
  fence: Fence;
  model: string;
  effort?: string;
  /** Chat rules and the project's own instructions (`instructions.ts`). */
  instructions: string;
  /** The complete environment of the agent process. Holds credentials: never logged or stored. */
  env: Record<string, string>;
};

/**
 * The inputs a caller outside this module may hand to a session: what the owner did, and
 * `project_gone` in its place where the project of the session is gone (`bridge.ts`).
 */
export type OwnerInput = Extract<
  SessionInput,
  {
    type:
      | 'message'
      | 'retract'
      | 'stop'
      | 'set_mode'
      | 'approval_click'
      | 'question'
      | 'resume'
      | 'fresh'
      | 'project_gone';
  }
>;

/**
 * How the runner speaks in the places of one chat service: see "Voices" at the top of this
 * file.
 */
export type Voice = {
  /** What is said there is handed to this outbox. */
  outbox: Outbox;
  /** The owner there: the one person a message mentions. */
  ownerUserId: string;
  /**
   * The builders of the chat profile that is posted under there, for the presentation and for
   * what the runner says itself. Absent means the renderer of Slack's chat profile.
   */
  renderer?: Renderer;
};

/** The voices of a machine of several chat services. */
export type Voices = {
  /**
   * The voice of the chat service a conversation belongs to. Every conversation has one: it
   * answers for whatever it is asked.
   */
  at(channel: string): Voice;
  /** Every voice of the machine, each once. */
  all(): readonly Voice[];
};

/**
 * What the session runner is made with: what is the machine's (`SharedSessionsDeps`), and how
 * it speaks. That is the one voice of a machine of one chat service, as its three members
 * `outbox`, `ownerUserId` and `renderer`, or the voices of a machine of several, as `voices`.
 * Where `voices` is there, it is what counts.
 */
export type SessionsDeps = SharedSessionsDeps & (Voice | { voices: Voices });

/** What the session runner is made with whatever chat services its machine has. */
type SharedSessionsDeps = {
  /** The driver of each agent this machine can run. */
  drivers: Partial<Record<AgentKind, AgentDriver>>;
  store: Store;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  processes: ProcessPort;
  /** Keeps the machine awake while turns run; absent where that is not possible. */
  awake?: AwakePort;
  machine: string;
  home?: string;
  limits: SessionLimits & {
    maxRunningTurns: number;
    /** How long an agent may take to open. A minute is plenty: a driver opens in milliseconds. */
    openTimeoutMs: number;
    /**
     * How long an agent may take to end after it was told to close, before the runner removes
     * its processes itself. The Claude driver needs up to about forty seconds in its worst case.
     */
    closeTimeoutMs: number;
  };
  /** False on a machine whose sandbox does not work. */
  autoAvailable: boolean;
  /**
   * What to open the agent of this session with. Called each time an agent is opened. Throws,
   * with a message fit for the owner, when the project or the agent cannot be used.
   */
  launch(record: SessionRecord): Launch;
  /**
   * The policy: the verdict on a request under a mode, inside a fence. `unsandboxed` says whether
   * a command approved to leave the sandbox can leave it on this machine (`AgentDriver.unsandboxed`).
   */
  judge(mode: Mode, request: PermissionRequest, fence: Fence, unsandboxed: boolean): Decision;
  /** A digest of a text: different texts give different digests, except with negligible probability. */
  digest(text: string): string;
  /**
   * The state machine and its presentation. Absent means the real ones (`session.ts` and
   * `present.ts`); tests of the runner put small scripted ones here.
   */
  rules?: SessionRules;
};

/** What the runner runs: the rules of a session and how what it says becomes messages. */
export type SessionRules = {
  reduce: typeof reduce;
  initialState: typeof initialState;
  present: typeof present;
  restartNotice: typeof restartNotice;
  /** The card that replaces the activity message a restart found open. */
  interruptedActivity: typeof interruptedActivity;
};

export interface Sessions {
  /**
   * Start a session with its first message. The record is in the store when this returns; its
   * phase must be `dormant` and nothing may be waiting in it. The message is handed to the
   * session whole, with what the bridge wrote down about it (`OwnerMessage.directives`).
   * @throws when a session with this id or in this thread exists, or the runner is shutting
   *   down; nothing was started then. A store that cannot keep the record does not make it throw.
   */
  begin(record: SessionRecord, message: OwnerMessage): void;
  /**
   * Hand an input to a session, which is read from the store when it is not in memory. It is
   * what the owner did: a permission request of the session's agent that is on its way reaches
   * the session first (see "Permission requests").
   * @returns False when this machine has no session with that id, or the runner is shutting down.
   */
  deliver(sessionId: string, input: OwnerInput): boolean;
  /** The session that lives in a thread, if any. */
  find(thread: ThreadRef): SessionRecord | undefined;
  get(sessionId: string): SessionRecord | undefined;
  /** Every session of this machine, most recently active first. */
  list(): SessionRecord[];
  /** An approval by its id: the open one from memory when there is one, else the stored record. */
  approval(approvalId: string): ApprovalRecord | undefined;
  /**
   * Settle what a previous run left behind. Call once, after `Outbox.recover()` and before the
   * first input. Nothing here waits for the chat service: messages are queued, not awaited.
   *
   * When the machine was restarted since the previous run (`ProcessPort.bootId` differs from the
   * stored one), no recorded process can be alive: none is killed, and a record that is settled
   * keeps none of its groups. A run that cannot tell its boot stores an empty id in place of the
   * one it finds, and an id that is empty or missing, stored or told, never counts as a restart:
   * what the records name is then killed as on the same boot.
   *
   * A record was at work when its phase says it was busy (any phase but `dormant` and `failed`),
   * when its activity message is still open (`activityTs`), and when it says that a turn is
   * still open (`turnOpen`), whatever its phase says. For every such session, in this order:
   * kill what is left of its process groups (`killGroups` with `processGroupsAt`); then, as one
   * write: queue the restart notice (durable, with a mention) when a turn was cut or anything is
   * waiting; replace its activity message, if the record names one, by the card for an
   * interrupted turn (`Outbox.update`, durable); cancel its approvals that are still `pending`
   * and replace the card of each (see below); store the record as `dormant` (as `failed` when
   * that was its phase) with no activity message and no open turn, the waiting messages kept,
   * `processGroups` holding only what survived.
   *
   * The notice names how many messages of the owner wait. The continue message (`resume` in
   * `session.ts`) is none and is not counted; where it is all that waits, the notice is posted
   * all the same and names no message: the owner asked to continue, and that has not happened.
   *
   * The notice is the word the owner was owed about the turn, so the record stops saying that a
   * turn is open in the write that queues the notice. The notice and the replacements are in
   * the store with the settled record or not at all: when the bridge goes away again before
   * they were sent, the next run finds a record at rest, sends them from the store
   * (`Outbox.recover`) and says nothing a second time. A write that fails takes nothing back:
   * the session is settled in memory, the notice and the replacements go out, and the record is
   * written with the next input of the session.
   *
   * A turn was cut when the record says that one is open (`turnOpen`), in every phase: the owner
   * was not told how it ended, even where the turn itself was over when the bridge went away (of
   * a turn that was stopped, and of one whose agent died, the owner is told only once the agent
   * has ended). A turn was cut as well when the phase is `running` or `waiting_approval`, and
   * when the activity message is open in any phase but `queued` and `starting`, where it shows a
   * wait: a session that is being stopped is stored as `idle` while its turn is still in
   * progress, and the notice says of that turn, too, that it was interrupted.
   *
   * Process groups without the time they were read (`processGroupsAt`) are never killed: such a
   * group cannot be told from a newer one that was given its number. On the same boot they are
   * logged and stay in the record.
   *
   * A record in `auto` on a machine where `autoAvailable` is false is stored as `ask`, whether
   * it was at work or at rest. No record enters the runner otherwise: `begin`, and a record that
   * is read from the store later, take `auto` as `ask` as well.
   *
   * Every approval that is still `pending` becomes `cancelled`, and its card is replaced by the
   * line that says so (`Outbox.update`, durable), in the thread of its session where the store
   * has that session. The replacement is queued in the write that stores the approval as
   * cancelled: for the approvals of a session that is settled that is the write that settles
   * it, for those of a session at rest and of one that is gone it is one write of their own. A
   * run that finds an approval cancelled queues nothing for it, so the replacement is in the
   * store with the cancelled record or not at all: when the bridge goes away again before it
   * was sent, the next run sends it from the store (`Outbox.recover`), and the card does not go
   * on offering its buttons. Where the write that settles a session fails, its approvals are
   * still `pending` in the store: the write that cancels the approvals of the sessions at rest
   * cancels them as well and queues the replacement of each card once more, and that
   * replacement is the one the store holds. An approval that a previous run decided is left as
   * it is: where that run knew the place of its card, the line that replaces the card was stored
   * with the decided record (see "Effects"), and `Outbox.recover` sends it where it had not
   * left. A card whose place that run did not learn is not replaced by this one either: no
   * record names where it stands.
   *
   * Retention, here and once a day: a session that is `dormant` or `failed`, has nothing waiting
   * and was last active more than `SESSION_RETENTION_MS` ago is removed, with its stored
   * messages; a decided approval older than `APPROVAL_RETENTION_MS` is removed. A session settled
   * in this call is never removed by it.
   */
  recover(): Promise<void>;
  /**
   * Stop for good. From this call on `begin` throws, `deliver` returns false, no slot is granted
   * and no agent is opened. Every session that is not dormant gets `stop` with reason `shutdown`.
   * After `timeoutMs` the process groups of every agent that has not ended are killed
   * (`ProcessPort`), and every such agent counts as killed, whatever becomes of it afterwards.
   * One whose stream of events ends before this call resolves reaches its session as
   * `agent_ended` like any other: the session says what it has to say and comes to rest. A
   * session whose agent has not ended by then is not told: its record stays at work, so the
   * next `recover` settles it. Either way the owner hears once of a turn that was cut: from the
   * session during the stop, or from the notice of the next `recover`.
   *
   * When this call has resolved the runner is over. The one input it still applies is `posted`:
   * the outbox goes on sending for a while (`Outbox.drained`), and a message of a session that
   * leaves then has a place its record does not know. The rules are asked as ever, and of what
   * they answer the runner carries out the writes to the store and the requests to the outbox,
   * as one write, and nothing else: no timer is started, no slot is taken or given back, nothing
   * is done on an agent, and no `log` effect is written. So the record names the place of a
   * control card that was posted late, and where the mode was switched while that card was on
   * its way, the card is drawn again in the write that stores its place. The card of a request
   * that the stop had decided is replaced by the line that says so, in the write that stores
   * its place with the decided record. Both replacements are durable: where one does not leave
   * before the outbox stops, it is in the store, and the next run sends it (`Outbox.recover`).
   * Every other input is dropped.
   *
   * A `recover` that is under way when the runner is over goes on to its end: what the previous
   * run left running is killed and its records are settled, and nothing is started for them.
   * Whoever stops the bridge waits for that `recover` (`Runtime.stop`): a bridge that ended
   * before it would leave those processes running.
   * @returns The number of agents that had to be killed.
   */
  shutdown(timeoutMs: number): Promise<number>;
  /**
   * Resolves when every mailbox is empty, no call on an agent (`open`, `send`, `setMode`,
   * `interrupt`, `close`) is in flight, the outbox of every voice is idle (`Outbox.idle`), and
   * one more turn of the event loop has brought no new input. A timer that has not fired, and a
   * request that waits for the clock, do not count; neither does an `open` or a close whose
   * timeout the runner has already answered.
   */
  settled(): Promise<void>;
}

// ----------------------------------------------------------------------------- inside the runner

/** One input in a mailbox. */
type Entry = {
  input: SessionInput;
  /** Whether the input is what the owner did: it came from outside, through `deliver`. */
  owner: boolean;
  /** Set when the input became void before its turn came: the grant or the place of a slot that was given back. */
  cancelled: boolean;
  /** Called once the input was applied. */
  applied: (() => void) | undefined;
};

/** One timer of the runner, kept so that it can be started again after time away. */
type Timer = {
  /** When it fires, on the clock, unless the machine is away in between. */
  due: number;
  /** Position among all timers ever started: timers due at the same moment keep this order. */
  order: number;
  run: () => void;
  cancel: () => void;
};

/** One `decide` call of a driver that waits for its answer. */
type Call = {
  id: string;
  /** The request as it was when the driver asked: a copy of the runner's own that nothing changes. */
  request: PermissionRequest;
  resolve: (decision: PermissionDecision) => void;
  /** Whether the session has been handed the request. */
  reached: boolean;
};

/**
 * One agent of one session, from the `agent_open` effect on. Every callback a driver gets is tied
 * to this object, and what comes back through it reaches the session only while `live` holds: that
 * is what keeps an agent the runner gave up on from being taken for the one that follows it.
 */
type Agent = {
  sess: Sess;
  /**
   * False once the session was told that this agent is over (`open_failed`, `agent_ended`) or the
   * runner gave up on it. Nothing it produces afterwards reaches the session.
   */
  live: boolean;
  /** The driver's session, once `open` has resolved. */
  port: AgentSession | undefined;
  /** The model it was opened with. */
  model: string;
  /** The boundary its requests are judged inside; known once `deps.launch` has answered. */
  fence: Fence | undefined;
  unsandboxed: boolean;
  /** The `decide` calls that wait for an answer, by call id. */
  calls: Map<string, Call>;
  /** Calls on the agent that have not settled. */
  flights: number;
  /** Whether those calls still keep `settled` waiting. */
  counted: boolean;
  /** The stream of events has ended. */
  ended: boolean;
  /** The session was handed a `fatal` event of this agent. No event follows one. */
  silenced: boolean;
  /** The session was asked to end: `close()`, or `interrupt()` with `close()` behind it. */
  ending: boolean;
  /** `close()` was called. */
  closeCalled: boolean;
  /** Settles when the chain that ends in `close()` has. Never rejects. */
  closed: Promise<void> | undefined;
  openTimer: Timer | undefined;
  closeTimer: Timer | undefined;
  pollTimer: Timer | undefined;
  stepTimer: Timer | undefined;
  /** When the groups are to be read for the step that started last. */
  stepAt: number;
  /** The process groups last handed to the session, and when that was. */
  groups: number[];
  groupsAt: number;
};

/** One session in memory. */
type Sess = {
  id: string;
  /** How the runner speaks in the thread of this session, for as long as the session is in memory. */
  voice: Voice;
  state: SessionState;
  /** The record as the store holds it; undefined while the store holds none. */
  stored: SessionRecord | undefined;
  mailbox: Entry[];
  /** An input of this session is being applied. */
  draining: boolean;
  /** Present while a record that a previous run left at work is being settled; inputs wait until it resolves. */
  settling: Promise<void> | undefined;
  /** The timers the session started, by name. */
  timers: Map<string, Timer>;
  /** The agent of the session: being opened, open or closing. */
  agent: Agent | undefined;
  /** An open that timed out and has not settled. The session is not opened again meanwhile. */
  lingering: Agent | undefined;
  slot: 'none' | 'requested' | 'held';
  /** Counts the grants, so that an eviction is tied to the slot it was asked for. */
  grants: number;
  /** The `slot` inputs that are still in the mailbox. */
  slotEntries: Entry[];
  /** The place in the queue as last told. */
  place: number | undefined;
  /** The eviction under way for this waiting session. */
  eviction: { target: Sess; grant: number; applied: boolean } | undefined;
  /** When the session became idle while it held a slot, as a position among such moments. */
  idleSince: number | undefined;
  /** Whether it was sent `evict` since it became idle. */
  asked: boolean;
  /** Whether an activity message was asked for since the last one ended. */
  activityShown: boolean;
  /** Counts the activity messages that ended, so that the place of an old one is not taken for the new one's. */
  activityRound: number;
  /** Requests to the outbox that have not resolved and may still hand in an input. */
  pending: number;
};

/** The effects that are carried out inside the batch of their input. */
type KeptEffect = ChatEffect | Extract<SessionEffect, { type: 'put_approval' | 'usage' }>;

const OWNER_INPUTS: ReadonlySet<string> = new Set<OwnerInput['type']>([
  'message',
  'retract',
  'stop',
  'set_mode',
  'approval_click',
  'question',
  'resume',
  'fresh',
  'project_gone',
]);

/** Longest reason of a launch that is passed on to the session. */
const REASON_SHOWN = 2000;

/** Longest text of an error that goes into the log. */
const ERROR_LOGGED = 1000;

/** What kind of error it is, for a log line: never its text. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The text of an error, cut for the one log line that holds it: the message of an error, or a
 * text that was thrown in place of one. Empty when it has none.
 */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : error;
  return typeof text === 'string' ? text.slice(0, ERROR_LOGGED) : '';
}

/** The text of an error that is fit to be shown, or `fallback` when it has none. */
function reasonOf(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : undefined;
  return typeof text === 'string' && text.trim() !== '' ? text.slice(0, REASON_SHOWN) : fallback;
}

/** Whether two plain values hold the same. A field that is absent and one that is undefined are the same. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => same(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!same(left[key], right[key])) return false;
  }
  return true;
}

function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) frozen(part);
  }
  return value;
}

/** A copy that shares nothing with `value`; `value` itself when it cannot be copied. */
function copyOf<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function isGroup(group: unknown): group is number {
  return typeof group === 'number' && Number.isInteger(group) && group >= 2;
}

/** The process groups in `list`, each once, in the order given. What is no process group is left out. */
function groupsIn(list: unknown): number[] {
  return Array.isArray(list) ? [...new Set(list.filter(isGroup))] : [];
}

function sameGroups(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const known = new Set(a);
  return b.every((group) => known.has(group));
}

/** Whether a record says that its session was doing something when it was written. */
function isBusy(record: SessionRecord): boolean {
  return record.phase !== 'dormant' && record.phase !== 'failed';
}

/**
 * Whether a previous run left a record at work: its phase says it was busy, its activity message
 * is still open, or it says that a turn is still open, whatever its phase says. A session
 * removes the place of that message from its record with everything that ends it, and the mark
 * of the open turn once it has told the owner how the turn ended.
 */
function wasAtWork(record: SessionRecord): boolean {
  return isBusy(record) || record.activityTs !== undefined || record.turnOpen === true;
}

/**
 * Whether a previous run left a turn that the owner was not told the end of. A record that says
 * a turn is open says so in every phase, even where the turn itself was over: of a turn that was
 * stopped, and of one whose agent died, the owner is told only once the agent has ended. The
 * phase says so, too, while the turn is in progress, except while it is being stopped: the
 * record then reads `idle`, and the activity message, which stays open until the turn has ended,
 * is what tells. In `queued` and `starting` that message shows a wait and no turn.
 */
function turnWasCut(record: SessionRecord): boolean {
  if (record.turnOpen === true) return true;
  if (record.phase === 'running' || record.phase === 'waiting_approval') return true;
  return record.activityTs !== undefined && record.phase !== 'queued' && record.phase !== 'starting';
}

/**
 * How many of the waiting messages of a record are the owner's. The continue message is none
 * (`OwnerMessage.continuation`): it waits with them and is not counted.
 */
function ownerWaiting(record: SessionRecord): number {
  return record.waiting.filter((message) => message.continuation !== true).length;
}

function threadOf(record: SessionRecord): PostTarget {
  return { channel: record.thread.channel, threadTs: record.thread.threadTs };
}

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs;
}

function drop<T>(list: T[], item: T): void {
  const index = list.indexOf(item);
  if (index !== -1) list.splice(index, 1);
}

function isKept(effect: SessionEffect): effect is KeptEffect {
  switch (effect.type) {
    case 'put_approval':
    case 'usage':
    case 'say':
    case 'redraw_control':
    case 'approval_outcome':
    case 'activity':
    case 'activity_done':
      return true;
    default:
      return false;
  }
}

/** The words of a denial the runner makes itself. */
function denial(why: 'cancelled' | 'unverified'): PermissionDecision {
  return { allow: false, message: denyMessage({ why }) };
}

/** The voices of a runner that is handed one voice: that one, in every place. */
function oneVoice(voice: Voice): Voices {
  const all: readonly Voice[] = [voice];
  return { at: () => voice, all: () => all };
}

/**
 * Create the session runner of one machine. It must be the only one that uses `deps.store`.
 *
 * Guarantees:
 * - Inputs of one session are applied one at a time, in the order they were handed in, except
 *   that no input of the owner is applied while a `decide` call of the session's agent has not
 *   reached the session: such a call is handed in and applied first.
 * - At most `limits.maxRunningTurns` agents are open or being opened at any moment.
 * - Every promise handed to a driver through `DriverHost.decide` is resolved, also when the
 *   session ends or the runner shuts down, and none rejects. A call is answered allow only by a
 *   `permit` effect of its own session for its own call id.
 * - No method throws except `begin`, and no failure of a port escapes as an unhandled rejection.
 * - After `shutdown` has resolved no agent of this runner is running and none is started.
 */
export function createSessions(deps: SessionsDeps): Sessions {
  const { store, clock, ids, processes, limits } = deps;
  // The three members a runner of one chat service is handed are its one voice, as they are.
  const voices: Voices = 'voices' in deps ? deps.voices : oneVoice(deps);
  const autoAvailable = deps.autoAvailable === true;
  const rules = {
    reduce: deps.rules?.reduce ?? reduce,
    initialState: deps.rules?.initialState ?? initialState,
    present: deps.rules?.present ?? present,
    restartNotice: deps.rules?.restartNotice ?? restartNotice,
    interruptedActivity: deps.rules?.interruptedActivity ?? interruptedActivity,
  };

  /** The sessions in memory, by id. */
  const sessions = new Map<string, Sess>();
  /** Every agent the runner has not seen the end of: being opened, open, or given up and not gone yet. */
  const agents = new Set<Agent>();
  /** Every timer that has not fired: the sessions', the agents' and the heartbeat. */
  const timers = new Set<Timer>();
  /** The sessions that wait for a slot; the one that has waited longest comes first. */
  const waiting: Sess[] = [];
  /** How many slots are held. */
  let held = 0;
  /** `shutdown` was called. */
  let stopping = false;
  /**
   * `shutdown` has resolved: the runner is over. Nothing is started any more, and the one input
   * that is still applied and stored is `posted` (see "Once the runner is over").
   */
  let dead = false;
  /** The machine was restarted since the previous run: no recorded process group can be alive. */
  let rebooted = false;
  /** A write failed and none has succeeded since; the owner was told. */
  let storeDown = false;
  /** The tokens of the day as memory has them. */
  let today: { day: string; tokens: number } | undefined;
  /** The count of the day could not be read, and that was logged. */
  let usageUnread = false;
  let heartbeat: Timer | undefined;
  let cancelRetention: (() => void) | undefined;
  let releaseAwake: (() => void) | undefined;
  let shutdownResult: Promise<number> | undefined;
  let whenNoAgentIsLeft: (() => void) | undefined;
  /** How many inputs were handed in so far. */
  let handed = 0;
  /** Calls on agents that are in flight and count for `settled`. */
  let flights = 0;
  /** Other work in flight that ends by handing in an input: a kill, a record being settled. */
  let work = 0;
  let timerOrder = 0;
  let idleOrder = 0;
  let passing = false;
  let passAgain = false;
  const quietWaiters: (() => void)[] = [];

  function note(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void {
    try {
      deps.logger[level](message, fields);
    } catch {
      // A logger that fails must not stop a session.
    }
  }

  /** What the presentation is handed for something that is said with `voice`. */
  function presentContext(now: number, voice: Voice): PresentContext {
    const context: PresentContext = {
      now,
      machine: deps.machine,
      ownerUserId: voice.ownerUserId,
      limits,
      autoAvailable,
    };
    if (deps.home !== undefined) context.home = deps.home;
    // A voice that names no renderer names none here: the presentation then takes Slack's.
    if (voice.renderer !== undefined) context.renderer = voice.renderer;
    return context;
  }

  /** The record in the mode this machine can run it in: `auto` only where the sandbox works. */
  function usable(record: SessionRecord): SessionRecord {
    return record.mode === 'auto' && !autoAvailable ? { ...record, mode: 'ask' } : record;
  }

  /** Kill process groups. What cannot be told to be dead counts as alive. */
  async function kill(groups: readonly number[], startedBefore: number): Promise<number[]> {
    try {
      return groupsIn(await processes.killGroups(groups, startedBefore));
    } catch (error) {
      note('error', 'process groups could not be killed', { groups, error: errorName(error) });
      return [...groups];
    }
  }

  // ------------------------------------------------------------------------- time

  function arm(timer: Timer, ms: number): void {
    const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
    timer.due = clock.now() + wait;
    timer.cancel = clock.after(wait, () => fired(timer));
  }

  /**
   * Start a timer. Every timer started here is looked at when the runner asks whether the machine
   * was away. `keep` is handed the timer before it can fire, so that whoever started it holds it
   * even with a clock that runs a timer of no delay at once.
   */
  function startTimer(ms: number, run: () => void, keep: (timer: Timer) => void): void {
    timerOrder += 1;
    const timer: Timer = { due: 0, order: timerOrder, run, cancel: () => {} };
    timers.add(timer);
    keep(timer);
    arm(timer, ms);
    beat();
  }

  function stopTimer(timer: Timer | undefined): void {
    if (timer !== undefined && timers.delete(timer)) timer.cancel();
  }

  function fired(timer: Timer): void {
    if (dead || !timers.has(timer)) return;
    try {
      // After time away the timer is not due any more: it was started again like every other one.
      if (look()) return;
      timers.delete(timer);
      timer.run();
    } catch (error) {
      note('error', 'a timer failed', { error: errorName(error) });
    } finally {
      tend();
    }
  }

  /**
   * Look at the clock, and act when the machine was away.
   *
   * The time that has passed for the timers cannot be read, only bounded: the timer that is due
   * first has not fired, or fires this moment, so no more time has passed for the timers than up
   * to the moment it is due. What the clock shows beyond that moment is the gap. It is never
   * longer than the machine was really away, and shorter by at most the time that timer had left
   * when the machine went away, which the heartbeat keeps at `HEARTBEAT_MS` or less.
   *
   * Every timer is then moved by exactly the gap the sessions are told: it is started again with
   * what it had left when the gap began. The timer that revealed the gap had nothing left, so it
   * fires again at once, behind the `wake` that is handed in here. No timer runs before every
   * session has its `wake`: the timers are stopped first and started again last.
   *
   * @returns True when the machine was away.
   */
  function look(): boolean {
    if (dead) return false;
    let earliest = Number.POSITIVE_INFINITY;
    for (const timer of timers) earliest = Math.min(earliest, timer.due);
    const now = clock.now();
    const awayMs = now - earliest;
    if (!(awayMs >= AWAY_MS)) return false;
    const pending = [...timers].sort((a, b) => a.due - b.due || a.order - b.order);
    for (const timer of pending) {
      timer.cancel();
      timer.cancel = () => {};
      timer.due += awayMs;
    }
    note('info', 'the machine was away', { awayMs, timers: pending.length });
    for (const sess of [...sessions.values()]) {
      if (sess.state.record.phase !== 'dormant') handIn(sess, { type: 'wake', awayMs });
    }
    for (const timer of pending) {
      // A timer that a session stopped on waking is not started again.
      if (timers.has(timer)) arm(timer, timer.due - now);
    }
    return true;
  }

  /**
   * Keep the heartbeat running exactly while there is something for it to watch over: a timer,
   * or a session that is doing something. With neither, the runner holds no timer at all.
   */
  function beat(): void {
    const others = timers.size - (heartbeat === undefined ? 0 : 1);
    const needed = !dead && (others > 0 || [...sessions.values()].some((sess) => isBusy(sess.state.record)));
    if (needed && heartbeat === undefined) {
      timerOrder += 1;
      const timer: Timer = {
        due: 0,
        order: timerOrder,
        cancel: () => {},
        run: () => {
          heartbeat = undefined;
        },
      };
      heartbeat = timer;
      timers.add(timer);
      arm(timer, HEARTBEAT_MS);
    } else if (!needed && heartbeat !== undefined) {
      const timer = heartbeat;
      heartbeat = undefined;
      stopTimer(timer);
    }
  }

  // ------------------------------------------------------------------------- applying an input

  /**
   * Hand an input to a session. It is applied before this returns, unless another input of the
   * session is being applied or its record is still being settled: then it waits its turn. Once
   * the runner is over, `posted` is applied at once, and every other input is dropped.
   * @param owner Whether the input is what the owner did (`deliver`).
   */
  function handIn(target: Sess, input: SessionInput, applied?: () => void, owner = false): void {
    if (dead && input.type !== 'posted') return;
    try {
      look();
      const sess = sessions.get(target.id) ?? target;
      sessions.set(sess.id, sess);
      if (dead) {
        // No mailbox is involved: nothing else is applied any more.
        apply(sess, input);
        return;
      }
      const entry: Entry = { input, owner, cancelled: false, applied };
      if (input.type === 'slot') sess.slotEntries.push(entry);
      sess.mailbox.push(entry);
      handed += 1;
      drain(sess);
    } catch (error) {
      note('error', 'an input could not be handed in', {
        sessionId: target.id,
        input: input.type,
        error: errorName(error),
      });
    }
  }

  function drain(sess: Sess): void {
    if (dead || sess.draining || sess.settling !== undefined) return;
    sess.draining = true;
    try {
      for (let entry = sess.mailbox.shift(); entry !== undefined; entry = sess.mailbox.shift()) {
        if (entry.input.type === 'slot') drop(sess.slotEntries, entry);
        if (entry.cancelled) continue;
        // What the owner did is applied behind every request of the agent that is still on its way.
        if (entry.owner && callFirst(sess, entry)) continue;
        apply(sess, entry.input);
        entry.applied?.();
        idleSeen(sess);
        pass();
      }
    } finally {
      sess.draining = false;
    }
    tend(sess);
  }

  function context(sess: Sess, now: number): SessionContext {
    return {
      now,
      limits,
      tokensToday: tokensToday(now),
      autoAvailable,
      judge: (mode, request) => {
        const fence = sess.agent?.fence;
        if (sess.agent === undefined || fence === undefined) throw new Error('the session has no agent');
        return deps.judge(mode, request, fence, sess.agent.unsandboxed);
      },
      newId: (prefix) => ids.next(prefix),
      digest: (text) => deps.digest(text),
    };
  }

  /**
   * Apply one input: the rules, the store, then the start of every effect. Nothing is awaited.
   *
   * Inside the batch, in the order of the effects: the record first (when it is not what the
   * store holds), then `put_approval`, `usage`, and everything that goes to chat (`say`,
   * `redraw_control`, `approval_outcome`, `activity`, `activity_done`), because the outbox stores
   * a durable message or replacement at the moment it is handed one.
   *
   * After the batch, in the order of the effects: the calls on the agent (`agent_open`,
   * `agent_send`, `agent_set_mode`, `agent_stop`, `agent_close`), `permit`, `slot_request`,
   * `slot_release`, `timer` and `log`. An agent therefore hears of a decision only after the
   * write that holds it was made.
   *
   * A write that fails takes nothing back: the state stays, every effect is carried out, and the
   * record stays marked as not stored, so the next input of the session writes it again.
   *
   * Once the runner is over, what comes after the batch is left out: only the writes and what
   * goes to chat are carried out (see "Once the runner is over").
   */
  function apply(sess: Sess, input: SessionInput): void {
    const now = clock.now();
    let reduced: Reduced;
    try {
      reduced = rules.reduce(sess.state, input, context(sess, now));
    } catch (error) {
      note('error', 'the rules failed on an input, which changed nothing', {
        sessionId: sess.id,
        input: input.type,
        error: errorName(error),
      });
      reduced = { state: sess.state, effects: [] };
    }
    sess.state = reduced.state;
    const { effects } = reduced;
    const { record } = sess.state;
    const kept = effects.filter(isKept);
    const writeRecord = !same(record, sess.stored);

    if (writeRecord || kept.length > 0) {
      const outcome = { entered: false, wrote: false, failed: false, error: undefined as unknown };
      const write = (change: () => unknown): void => {
        try {
          if (change() !== false) outcome.wrote = true;
        } catch (error) {
          if (!outcome.failed) outcome.error = error;
          outcome.failed = true;
        }
      };
      const carry = (useStore: boolean): void => {
        if (useStore && writeRecord) write(() => store.putSession(record));
        for (const effect of kept) {
          if (effect.type === 'put_approval') {
            if (useStore) write(() => store.putApproval(effect.record));
          } else if (effect.type === 'usage') {
            const keep = count(now, effect.tokens);
            if (useStore) write(keep);
          } else {
            say(sess, effect, now);
          }
        }
      };
      try {
        store.batch(() => {
          outcome.entered = true;
          carry(true);
          // One change that failed takes the whole write back: a restart finds all of an input or none of it.
          if (outcome.failed) throw outcome.error;
        });
        if (writeRecord) sess.stored = record;
        if (outcome.wrote) storeDown = false;
      } catch (error) {
        // A store that refused before it ran anything has started nothing: the messages still go out.
        if (!outcome.entered) carry(false);
        storeFailed(sess, error);
      }
    }

    // A runner that is over carries out nothing else: no timer, no slot, nothing on an agent, no `log`.
    if (dead) return;
    for (const effect of effects) {
      if (!isKept(effect)) carryOut(sess, effect);
    }
  }

  function carryOut(sess: Sess, effect: Exclude<SessionEffect, KeptEffect>): void {
    try {
      switch (effect.type) {
        case 'agent_open':
          openAgent(sess, effect.resume);
          break;
        case 'agent_send':
          agentSend(sess, effect.message);
          break;
        case 'agent_set_mode':
          agentSetMode(sess, effect.mode);
          break;
        case 'agent_stop':
          endAgentOf(sess, true);
          break;
        case 'agent_close':
          endAgentOf(sess, false);
          break;
        case 'permit':
          permit(sess, effect);
          break;
        case 'slot_request':
          requestSlot(sess);
          break;
        case 'slot_release':
          releaseSlot(sess);
          break;
        case 'timer':
          setTimer(sess, effect.name, effect.ms);
          break;
        case 'log':
          note(effect.level, effect.message, { sessionId: sess.id, ...effect.fields });
          break;
        default:
          note('warn', 'an effect of a kind the runner does not know was left out', { sessionId: sess.id });
      }
    } catch (error) {
      note('error', 'an effect failed', { sessionId: sess.id, effect: effect.type, error: errorName(error) });
    }
  }

  // ------------------------------------------------------------------------- the store

  /** The tokens counted for the day of `now`. Memory has them once the store was read for that day. */
  function tokensToday(now: number): number {
    const day = usageDay(now);
    if (today?.day === day) return today.tokens;
    try {
      today = { day, tokens: tokensUsed(store, now) };
      usageUnread = false;
      return today.tokens;
    } catch (error) {
      // Asked again with every input until the store answers; said once.
      if (!usageUnread)
        note('error', 'the store could not be read', { what: 'usage', error: errorName(error) });
      usageUnread = true;
      return 0;
    }
  }

  /**
   * Add tokens to the day in memory.
   * @returns The write that brings the store up to what memory holds: it also makes up for
   *   tokens that an earlier write lost. It answers false when there was nothing to write.
   */
  function count(now: number, tokens: number): () => boolean {
    const added = Number.isInteger(tokens) && tokens > 0 ? tokens : 0;
    const day = usageDay(now);
    const total = Math.min(Number.MAX_SAFE_INTEGER, tokensToday(now) + added);
    today = { day, tokens: total };
    return () => {
      const stored = tokensUsed(store, now);
      // The store holds more than memory when memory could not read it at first: its count goes on.
      const target = Math.min(Number.MAX_SAFE_INTEGER, Math.max(total, stored + added));
      if (today?.day === day && today.tokens < target) today.tokens = target;
      if (target <= stored) return false;
      addTokens(store, now, target - stored);
      return true;
    };
  }

  /** A write failed. It is logged every time, and the owner is told once until a write succeeds again. */
  function storeFailed(sess: Sess, error: unknown): void {
    note('error', 'the store could not be written', { sessionId: sess.id, error: errorName(error) });
    if (storeDown) return;
    storeDown = true;
    send(sess, {
      op: 'post',
      message: cardMessage(rendererOr(sess.voice.renderer).notices.storeFailing()),
      alternatives: [],
      durable: false,
    });
  }

  // ------------------------------------------------------------------------- chat

  function say(sess: Sess, effect: ChatEffect, now: number): void {
    let outbounds: Outbound[];
    try {
      outbounds = rules.present(effect, sess.state, presentContext(now, sess.voice));
    } catch (error) {
      note('error', 'an effect could not be presented', {
        sessionId: sess.id,
        effect: effect.type,
        error: errorName(error),
      });
      return;
    }
    for (const outbound of outbounds) send(sess, outbound);
  }

  /**
   * Hand one thing to the outbox of the session's voice, in the thread of the session, and bring
   * back what comes of it.
   */
  function send(sess: Sess, outbound: Outbound): void {
    const to = threadOf(sess.state.record);
    const { outbox } = sess.voice;
    try {
      switch (outbound.op) {
        case 'post': {
          const { slot } = outbound;
          const options: PostOptions = {
            durable: outbound.durable,
            alternatives: outbound.alternatives,
            sessionId: sess.id,
          };
          if (outbound.attachment !== undefined) options.attachment = outbound.attachment;
          follow(sess, outbox.post(to, outbound.message, options), (delivery) =>
            delivered(sess, delivery, slot),
          );
          break;
        }
        case 'upload':
          follow(
            sess,
            outbox.upload(to, outbound.file, {
              durable: outbound.durable,
              fallback: outbound.fallback,
              sessionId: sess.id,
            }),
            (delivery) => delivered(sess, delivery, undefined),
          );
          break;
        case 'update': {
          const options: UpdateOptions = { durable: outbound.durable };
          follow(sess, outbox.update(outbound.ref, outbound.message, to, options), () => {});
          break;
        }
        case 'activity': {
          const first = !sess.activityShown;
          const round = sess.activityRound;
          sess.activityShown = true;
          follow(sess, outbox.activity(sess.id, to, outbound.card), (ref) => {
            // Only the first call for a message brings its place back, and only while that message is the one shown.
            if (first && ref !== undefined && round === sess.activityRound) {
              handIn(sess, { type: 'posted', slot: 'activity', ref });
            }
          });
          break;
        }
        case 'activity_done':
          sess.activityShown = false;
          sess.activityRound += 1;
          follow(sess, outbox.endActivity(sess.id, outbound.card), () => {});
          break;
        default:
          note('warn', 'something of a kind the outbox does not take was left out', { sessionId: sess.id });
      }
    } catch (error) {
      note('error', 'the outbox failed', { sessionId: sess.id, op: outbound.op, error: errorName(error) });
    }
  }

  /** What a post or an upload came to, as the session hears of it. */
  function delivered(sess: Sess, delivery: Delivery, slot: PostSlot | undefined): void {
    if (delivery.ok) {
      if (slot !== undefined && delivery.ref !== undefined) {
        handIn(sess, { type: 'posted', slot, ref: delivery.ref });
      }
    } else if (delivery.reason === 'gone') {
      handIn(sess, { type: 'thread_gone' });
    } else if (slot !== undefined && (delivery.reason === 'rejected' || delivery.reason === 'attachment')) {
      handIn(sess, { type: 'post_failed', slot });
    }
  }

  /** Wait for a request to the outbox without holding anything up. The session stays in memory meanwhile. */
  function follow<T>(sess: Sess, request: Promise<T>, then: (value: T) => void): void {
    sess.pending += 1;
    Promise.resolve(request)
      .then(then, (error: unknown) => {
        note('error', 'the outbox failed', { sessionId: sess.id, error: errorName(error) });
      })
      .catch((error: unknown) => {
        note('error', 'what the outbox answered could not be handled', {
          sessionId: sess.id,
          error: errorName(error),
        });
      })
      .then(() => {
        sess.pending -= 1;
        tend(sess);
      });
  }

  // ------------------------------------------------------------------------- agents

  function takeOff(agent: Agent): void {
    agent.flights += 1;
    if (agent.counted) flights += 1;
  }

  function land(agent: Agent): void {
    agent.flights -= 1;
    if (agent.counted) flights -= 1;
    quietCheck();
  }

  /** The calls of this agent no longer keep `settled` waiting: the runner has answered for it. */
  function discount(agent: Agent): void {
    if (!agent.counted) return;
    agent.counted = false;
    flights -= agent.flights;
    quietCheck();
  }

  /**
   * The runner has seen the end of an agent. Whatever waited for that goes on: a shutdown, and a
   * session that waits for the slot the agent still took although its session had given it back.
   */
  function gone(agent: Agent): void {
    if (!agents.delete(agent)) return;
    if (agents.size === 0) whenNoAgentIsLeft?.();
    pass();
  }

  function stopTimers(agent: Agent): void {
    for (const timer of [agent.openTimer, agent.closeTimer, agent.pollTimer, agent.stepTimer])
      stopTimer(timer);
    agent.openTimer = undefined;
    agent.closeTimer = undefined;
    agent.pollTimer = undefined;
    agent.stepTimer = undefined;
  }

  /**
   * Open the agent of a session. An agent is opened only for a session that holds a slot, has no
   * agent and has no earlier open still pending; that, and the limit on slots, is what keeps the
   * number of agents at `maxRunningTurns`.
   */
  function openAgent(sess: Sess, resume: string | undefined): void {
    const driver = deps.drivers[sess.state.record.agent];
    let refusal: OpenRefusal | undefined;
    if (stopping) refusal = 'shutdown';
    else if (sess.agent !== undefined) refusal = 'running';
    else if (sess.lingering !== undefined) refusal = 'pending';
    else if (sess.slot !== 'held') refusal = 'noSlot';
    else if (driver === undefined) refusal = 'noDriver';
    if (refusal !== undefined || driver === undefined) {
      note('warn', 'an agent was not opened', { sessionId: sess.id, reason: refusal });
      handIn(sess, { type: 'open_failed', message: agentFailures.open(refusal ?? 'noDriver') });
      return;
    }

    const agent: Agent = {
      sess,
      live: true,
      port: undefined,
      model: '',
      fence: undefined,
      unsandboxed: driver.unsandboxed === true,
      calls: new Map(),
      flights: 0,
      counted: true,
      ended: false,
      silenced: false,
      ending: false,
      closeCalled: false,
      closed: undefined,
      openTimer: undefined,
      closeTimer: undefined,
      pollTimer: undefined,
      stepTimer: undefined,
      stepAt: 0,
      groups: [],
      groupsAt: 0,
    };
    sess.agent = agent;
    agents.add(agent);
    takeOff(agent);
    startTimer(
      limits.openTimeoutMs,
      () => openTimedOut(agent),
      (timer) => {
        agent.openTimer = timer;
      },
    );
    opening(agent, driver, resume)
      .catch((error: unknown) => {
        note('error', 'opening an agent failed', { sessionId: sess.id, error: errorName(error) });
        if (agent.live) openFailed(agent, agentFailures.open('unknown'));
      })
      .then(() => {
        land(agent);
        if (sess.lingering === agent) sess.lingering = undefined;
        // Nothing was opened, so there is nothing whose end has to be seen.
        if (agent.port === undefined) gone(agent);
        tend(sess);
      });
  }

  /** What `agent_open` does, up to `opened` or `open_failed`. Runs without a pause as far as the call of `open`, unless something has to be killed first. */
  async function opening(agent: Agent, driver: AgentDriver, resume: string | undefined): Promise<void> {
    const { sess } = agent;
    const leftovers = groupsIn(sess.state.record.processGroups);
    const readAt = sess.state.record.processGroupsAt;
    if (leftovers.length > 0 && readAt === undefined) {
      // Without the time they were read, a group cannot be told from a newer one that was given its number.
      note('warn', 'process groups without a reading time were left alone', {
        sessionId: sess.id,
        groups: leftovers,
      });
    } else if (leftovers.length > 0 && readAt !== undefined) {
      const survivors = await kill(leftovers, readAt);
      if (!agent.live) return;
      if (survivors.length > 0) {
        note('error', 'process groups of an earlier run survived, so no agent was opened', {
          sessionId: sess.id,
          survivors,
        });
        openFailed(agent, agentFailures.open('leftovers'));
        return;
      }
      // A shutdown that began while they were being removed: nothing is opened any more.
      if (stopping) {
        note('warn', 'an agent was not opened', { sessionId: sess.id, reason: 'shutdown' });
        openFailed(agent, agentFailures.open('shutdown'));
        return;
      }
    }

    const record = sess.state.record;
    let launch: Launch;
    try {
      launch = deps.launch(copyOf(record));
    } catch (error) {
      // The text is for the owner and goes to the session, not into the log.
      note('warn', 'an agent could not be launched', { sessionId: sess.id, error: errorName(error) });
      openFailed(agent, reasonOf(error, agentFailures.open('unknown')));
      return;
    }
    agent.model = launch.model;
    agent.fence = launch.fence;
    const spec: SessionSpec = {
      sessionId: record.id,
      agent: record.agent,
      mode: usable(record).mode,
      fence: launch.fence,
      model: launch.model,
      instructions: launch.instructions,
      env: launch.env,
    };
    if (launch.effort !== undefined) spec.effort = launch.effort;
    if (resume !== undefined) spec.resume = resume;

    let port: AgentSession;
    try {
      port = await driver.open(spec, hostOf(agent));
    } catch (error) {
      // The text is for the log and goes nowhere else: the session hears the runner's own line.
      note('warn', 'a driver could not open an agent', {
        sessionId: sess.id,
        error: errorName(error),
        message: errorText(error),
      });
      if (agent.live) openFailed(agent, agentFailures.open('driver'));
      return;
    }
    // The open has settled. From here on the session can be opened again, also by the slot that
    // the end of an agent nobody waited for sets free.
    if (sess.lingering === agent) sess.lingering = undefined;
    if (agent.live) opened(agent, port);
    else discard(agent, port);
  }

  function opened(agent: Agent, port: AgentSession): void {
    agent.port = port;
    stopTimer(agent.openTimer);
    agent.openTimer = undefined;
    agent.groups = groupsIn(agent.sess.state.record.processGroups);
    agent.groupsAt = clock.now();
    void read(agent, port);
    handIn(agent.sess, { type: 'opened' });
    readGroups(agent);
    poll(agent);
  }

  function openFailed(agent: Agent, message: string): void {
    agent.live = false;
    stopTimers(agent);
    denyCalls(agent);
    if (agent.sess.agent === agent) agent.sess.agent = undefined;
    handIn(agent.sess, { type: 'open_failed', message });
  }

  /**
   * The driver has not answered in time. The session is told so and goes on; the open itself is
   * still out, and until it settles the session is not opened again.
   */
  function openTimedOut(agent: Agent): void {
    agent.openTimer = undefined;
    if (!agent.live || agent.port !== undefined) return;
    const { sess } = agent;
    agent.live = false;
    discount(agent);
    denyCalls(agent);
    if (sess.agent === agent) sess.agent = undefined;
    sess.lingering = agent;
    note('warn', 'an agent did not open in time', { sessionId: sess.id, ms: limits.openTimeoutMs });
    handIn(sess, { type: 'open_failed', message: agentFailures.open('timeout') });
  }

  /** An agent that opened after the runner had given up on it: it is closed, and what it says is read and dropped. */
  function discard(agent: Agent, port: AgentSession): void {
    agent.port = port;
    note('warn', 'an agent that opened too late is closed', { sessionId: agent.sess.id });
    void read(agent, port);
    endAgent(agent, false);
  }

  /** Read the events of an agent to the end of the stream, whatever has become of the agent meanwhile. */
  async function read(agent: Agent, port: AgentSession): Promise<void> {
    try {
      try {
        for await (const event of port.events) {
          if (agent.live && !agent.silenced) onEvent(agent, event);
        }
      } catch (error) {
        note('error', 'the events of an agent could not be read', {
          sessionId: agent.sess.id,
          error: errorName(error),
        });
        if (agent.live && !agent.silenced) {
          agent.silenced = true;
          const message = agentFailures.brokenStream(errorName(error));
          handIn(agent.sess, { type: 'agent', event: { type: 'fatal', message, resumable: true } });
        }
        // The driver may still hold the process. It is told to end it, and the session hears that
        // its agent has ended once that is done or the time for it is over.
        endAgent(agent, false);
        await agent.closed;
      }
      streamEnded(agent);
    } catch (error) {
      note('error', 'the end of an agent could not be handled', {
        sessionId: agent.sess.id,
        error: errorName(error),
      });
    }
  }

  function onEvent(agent: Agent, event: AgentEvent): void {
    if (typeof event !== 'object' || event === null) {
      note('warn', 'an agent reported something that is no event', { sessionId: agent.sess.id });
      return;
    }
    if (event.type === 'session' && event.model !== agent.model) {
      wrongModel(agent, event.model);
      return;
    }
    if (event.type === 'step' && event.phase === 'start') readGroupsSoon(agent);
    if (event.type === 'fatal') agent.silenced = true;
    handIn(agent.sess, { type: 'agent', event });
  }

  /** The agent runs another model than the bridge was configured for: it is closed, and nothing it says is passed on. */
  function wrongModel(agent: Agent, reported: string): void {
    agent.silenced = true;
    note('error', 'an agent runs another model than it was opened with and is closed', {
      sessionId: agent.sess.id,
    });
    endAgent(agent, false);
    const message = agentFailures.wrongModel(reported, agent.model);
    handIn(agent.sess, { type: 'agent', event: { type: 'fatal', message, resumable: false } });
  }

  function streamEnded(agent: Agent): void {
    if (agent.ended) return;
    agent.ended = true;
    stopTimers(agent);
    denyCalls(agent);
    if (agent.live) {
      agent.live = false;
      if (agent.sess.agent === agent) agent.sess.agent = undefined;
      handIn(agent.sess, { type: 'agent_ended' });
    }
    gone(agent);
    tend(agent.sess);
  }

  /** The open agent of a session: one that can still be called. */
  function openAgentOf(sess: Sess): { agent: Agent; port: AgentSession } | undefined {
    const agent = sess.agent;
    if (agent === undefined || !agent.live || agent.ended || agent.port === undefined) return undefined;
    return { agent, port: agent.port };
  }

  function agentSend(sess: Sess, message: OwnerMessage): void {
    const open = openAgentOf(sess);
    if (open === undefined) {
      note('warn', 'a message had no open agent to go to', { sessionId: sess.id, messageId: message.id });
      handIn(sess, { type: 'send_failed', id: message.id });
      return;
    }
    const { agent, port } = open;
    takeOff(agent);
    attempt(() => port.send(message.text, message.id))
      .catch((error: unknown) => {
        note('warn', 'an agent did not take a message', {
          sessionId: sess.id,
          messageId: message.id,
          error: errorName(error),
        });
        // Once the session was told that this agent is over, nothing of it reaches the session.
        if (agent.live) handIn(sess, { type: 'send_failed', id: message.id });
      })
      .then(() => land(agent));
  }

  function agentSetMode(sess: Sess, mode: Mode): void {
    const open = openAgentOf(sess);
    if (open === undefined) {
      note('warn', 'a mode had no open agent to go to', { sessionId: sess.id, mode });
      return;
    }
    const { agent, port } = open;
    takeOff(agent);
    attempt(() => port.setMode(mode))
      .then((when) => {
        // What an agent that is ending resolves with means nothing.
        const applied = agent.live && !agent.ending && !agent.silenced;
        if (applied && (when === 'now' || when === 'next_turn')) handIn(sess, { type: 'mode_applied', when });
      })
      .catch((error: unknown) => {
        note('warn', 'an agent did not take a mode', { sessionId: sess.id, mode, error: errorName(error) });
      })
      .then(() => land(agent));
  }

  function endAgentOf(sess: Sess, interruptFirst: boolean): void {
    const open = openAgentOf(sess);
    if (open === undefined) {
      note('warn', 'there was no open agent to end', { sessionId: sess.id });
      return;
    }
    endAgent(open.agent, interruptFirst);
  }

  /** One call on an agent that is waited for and never rejects. */
  async function call(agent: Agent, name: string, run: () => Promise<unknown>): Promise<void> {
    takeOff(agent);
    try {
      await run();
    } catch (error) {
      note('warn', 'a call on an agent failed', {
        sessionId: agent.sess.id,
        call: name,
        error: errorName(error),
      });
    } finally {
      land(agent);
    }
  }

  /**
   * Tell an agent to end: `close()`, behind `interrupt()` when a turn is to be stopped first. The
   * first request counts, also for the time the agent gets; a later one adds nothing.
   */
  function endAgent(agent: Agent, interruptFirst: boolean): void {
    const { port } = agent;
    if (port === undefined || agent.ending || agent.ended) return;
    agent.ending = true;
    if (!dead) {
      startTimer(
        limits.closeTimeoutMs,
        () => void closeTimedOut(agent),
        (timer) => {
          agent.closeTimer = timer;
        },
      );
    }
    const close = (): Promise<void> => closeNow(agent) ?? Promise.resolve();
    agent.closed = interruptFirst ? call(agent, 'interrupt', () => port.interrupt()).then(close) : close();
  }

  /** Call `close()` on the driver's session, once. Undefined when that was done before or there is nothing to close. */
  function closeNow(agent: Agent): Promise<void> | undefined {
    const { port } = agent;
    if (port === undefined || agent.closeCalled) return undefined;
    agent.closeCalled = true;
    return call(agent, 'close', () => port.close());
  }

  /**
   * The stream of events has not ended in time. The runner removes what the agent runs, tells the
   * session that its agent has ended, and from here on drops whatever that agent still says.
   */
  async function closeTimedOut(agent: Agent): Promise<void> {
    agent.closeTimer = undefined;
    if (agent.ended) return;
    const { sess } = agent;
    const mine = agent.live;
    agent.live = false;
    discount(agent);
    stopTimers(agent);
    denyCalls(agent);
    // The driver has to hear that the session is over, also when an interrupt that never answered
    // has kept the close from being made. Nobody waits for it.
    void closeNow(agent);
    const groups = groupsIn([...(mine ? sess.state.record.processGroups : []), ...readingOf(agent).groups]);
    work += 1;
    try {
      const survivors = groups.length > 0 ? await kill(groups, clock.now()) : [];
      note(
        survivors.length > 0 ? 'error' : 'warn',
        'an agent did not end in time and its process groups were killed',
        { sessionId: sess.id, groups, survivors },
      );
    } catch (error) {
      note('error', 'an agent that did not end in time could not be removed', {
        sessionId: sess.id,
        error: errorName(error),
      });
    }
    work -= 1;
    // The runner has removed what it could: for the slots, this agent is over.
    gone(agent);
    if (mine) {
      if (sess.agent === agent) sess.agent = undefined;
      handIn(sess, { type: 'agent_ended' });
    }
    tend(sess);
  }

  // ------------------------------------------------------------------------- process groups

  /** What the driver lists now. A list or a time that is none reads as nothing. */
  function readingOf(agent: Agent): { groups: number[]; readAt: number | undefined } {
    try {
      const reading = agent.port?.processGroups();
      const readAt = reading?.readAt;
      return {
        groups: groupsIn(reading?.groups),
        readAt: typeof readAt === 'number' && Number.isFinite(readAt) ? readAt : undefined,
      };
    } catch (error) {
      note('warn', 'the process groups of an agent could not be read', {
        sessionId: agent.sess.id,
        error: errorName(error),
      });
      return { groups: [], readAt: undefined };
    }
  }

  /** Read the groups and hand them to the session when they changed or were last handed in long ago. */
  function readGroups(agent: Agent): void {
    if (!agent.live || agent.ended) return;
    const { groups, readAt } = readingOf(agent);
    if (readAt === undefined) return;
    const now = clock.now();
    if (sameGroups(groups, agent.groups) && now - agent.groupsAt < GROUPS_REFRESH_MS) return;
    agent.groups = groups;
    agent.groupsAt = now;
    handIn(agent.sess, { type: 'groups', groups, readAt });
  }

  function poll(agent: Agent): void {
    if (!agent.live || agent.ended) return;
    startTimer(
      GROUPS_POLL_MS,
      () => {
        agent.pollTimer = undefined;
        readGroups(agent);
        poll(agent);
      },
      (timer) => {
        agent.pollTimer = timer;
      },
    );
  }

  /**
   * A step has started: read the groups about a second from now. One timer serves a run of steps:
   * it reads a second after the first of them and again a second after the last.
   */
  function readGroupsSoon(agent: Agent): void {
    agent.stepAt = clock.now() + GROUPS_AFTER_STEP_MS;
    if (agent.stepTimer === undefined) waitForStep(agent, GROUPS_AFTER_STEP_MS);
  }

  function waitForStep(agent: Agent, ms: number): void {
    if (!agent.live || agent.ended) return;
    startTimer(
      ms,
      () => {
        agent.stepTimer = undefined;
        readGroups(agent);
        const left = agent.stepAt - clock.now();
        if (left > 0) waitForStep(agent, left);
      },
      (timer) => {
        agent.stepTimer = timer;
      },
    );
  }

  // ------------------------------------------------------------------------- permission requests

  /** The request as the runner keeps it: a copy nothing can change, or the request itself when it cannot be copied. */
  function keptRequest(request: PermissionRequest): PermissionRequest {
    try {
      return frozen(structuredClone(request));
    } catch {
      return request;
    }
  }

  function denyCalls(agent: Agent): void {
    const open = [...agent.calls.values()];
    agent.calls.clear();
    for (const asked of open) asked.resolve(denial('cancelled'));
  }

  /** The way a driver reaches the runner, for one agent. */
  function hostOf(agent: Agent): DriverHost {
    return {
      decide: (request, signal) =>
        new Promise<PermissionDecision>((resolve) => {
          let taken: Call | undefined;
          try {
            // An agent the session was told is over gets no hearing, and neither does a request that is void already.
            if (!agent.live || signal?.aborted === true) {
              resolve(denial('cancelled'));
              return;
            }
            const id = ids.next('call');
            // A call is found by its id alone: under one that another open call has, that call would never be answered.
            if (typeof id !== 'string' || id === '' || agent.calls.has(id)) {
              throw new TypeError('a call id that is no id of its own');
            }
            const asked: Call = { id, request: keptRequest(request), resolve, reached: false };
            taken = asked;
            agent.calls.set(asked.id, asked);
            signal?.addEventListener('abort', () => voided(agent, asked), { once: true });
            // One turn of the event loop later, every event the driver emitted before it asked has been applied.
            clock.soon(() => {
              // A call the session was handed ahead of what the owner did is not handed in again.
              if (agent.calls.get(asked.id) !== asked || asked.reached) return;
              asked.reached = true;
              handIn(agent.sess, { type: 'permission', callId: asked.id, request: asked.request });
            });
          } catch (error) {
            note('error', 'a permission request could not be taken and was denied', {
              sessionId: agent.sess.id,
              error: errorName(error),
            });
            if (taken !== undefined) agent.calls.delete(taken.id);
            resolve(denial('cancelled'));
          }
        }),
    };
  }

  /**
   * Put the oldest call of a session's agent that has not reached the session in front of
   * `entry`, an input of the owner whose turn has come. The session has that call from here on:
   * the turn of the event loop it waits for brings nothing more, and a signal that fires is told
   * to the session.
   * @returns Whether there was such a call. `entry` then comes round again behind it, and goes
   *   behind the next call in the same way, until none is on its way.
   */
  function callFirst(sess: Sess, entry: Entry): boolean {
    const asked = [...(sess.agent?.calls.values() ?? [])].find((call) => !call.reached);
    if (asked === undefined) return false;
    asked.reached = true;
    const input: SessionInput = { type: 'permission', callId: asked.id, request: asked.request };
    handed += 1;
    sess.mailbox.unshift({ input, owner: false, cancelled: false, applied: undefined }, entry);
    return true;
  }

  /** The driver says a call no longer waits. The session hears of it when it has the request. */
  function voided(agent: Agent, asked: Call): void {
    if (agent.calls.get(asked.id) !== asked) return;
    if (asked.reached) handIn(agent.sess, { type: 'permission_void', callId: asked.id });
    // The driver ignores the answer. It gets one all the same, whatever the session made of it.
    if (agent.calls.get(asked.id) !== asked) return;
    agent.calls.delete(asked.id);
    asked.resolve(denial('cancelled'));
  }

  /**
   * Answer the call a `permit` names. Only a call of the session's own agent is found, so a
   * session cannot answer the call of another. An allow that carries what was approved is passed
   * on only for the request it was approved for.
   */
  function permit(sess: Sess, effect: Extract<SessionEffect, { type: 'permit' }>): void {
    const agent = sess.agent;
    const asked = agent?.calls.get(effect.callId);
    // No such call: it was answered when its agent ended or its request became void.
    if (agent === undefined || asked === undefined) return;
    agent.calls.delete(asked.id);
    const { decision } = effect;
    if (decision?.allow !== true) {
      // A denial is passed on with the words of the session; one that has none gets the runner's.
      const words = decision?.message;
      asked.resolve(typeof words === 'string' ? { allow: false, message: words } : denial('cancelled'));
      return;
    }
    if (effect.subjectHash !== undefined && !matches(asked.request, effect.subjectHash)) {
      note('error', 'an approval was not for the request that waits for it, which was denied', {
        sessionId: sess.id,
        callId: asked.id,
      });
      asked.resolve(denial('unverified'));
      return;
    }
    asked.resolve({ allow: true });
  }

  function matches(request: PermissionRequest, subjectHash: string): boolean {
    try {
      return deps.digest(approvalSubject(request)) === subjectHash;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------------- timers of a session

  function setTimer(sess: Sess, name: TimerName, ms: number | null): void {
    stopTimer(sess.timers.get(name));
    sess.timers.delete(name);
    if (ms === null) return;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      note('error', 'a timer without a usable time was not started', { sessionId: sess.id, timer: name });
      return;
    }
    startTimer(
      ms,
      () => {
        sess.timers.delete(name);
        handIn(sess, { type: 'timer', name });
      },
      (timer) => sess.timers.set(name, timer),
    );
  }

  // ------------------------------------------------------------------------- slots

  function requestSlot(sess: Sess): void {
    if (sess.slot !== 'none') return;
    sess.slot = 'requested';
    sess.place = undefined;
    sess.eviction = undefined;
    waiting.push(sess);
  }

  function releaseSlot(sess: Sess): void {
    if (sess.slot === 'none') return;
    if (sess.slot === 'held') held -= 1;
    else drop(waiting, sess);
    sess.slot = 'none';
    sess.place = undefined;
    sess.eviction = undefined;
    sess.idleSince = undefined;
    // A grant or a place that is still on its way belongs to what was just given back.
    for (const entry of sess.slotEntries.splice(0)) entry.cancelled = true;
  }

  /** Note when a session that holds a slot becomes idle, and when it stops being idle. */
  function idleSeen(sess: Sess): void {
    if (sess.slot !== 'held' || sess.state.stage !== 'idle') {
      sess.idleSince = undefined;
    } else if (sess.idleSince === undefined) {
      idleOrder += 1;
      sess.idleSince = idleOrder;
      sess.asked = false;
    }
  }

  /** The session that holds a slot, has been idle longest and was not asked to give it up since it became idle. */
  function longestIdle(): Sess | undefined {
    let found: Sess | undefined;
    for (const sess of sessions.values()) {
      if (sess.slot !== 'held' || sess.state.stage !== 'idle' || sess.idleSince === undefined || sess.asked)
        continue;
      if (found?.idleSince === undefined || sess.idleSince < found.idleSince) found = sess;
    }
    return found;
  }

  /**
   * How many slots are taken when `next` is the one to be granted: the slots that are held, and
   * one for every agent the runner has not seen the end of and that no held slot stands for. That
   * is the agent of another session that gave its slot back before the agent had ended, an open
   * that timed out and has not settled, and an agent that arrived too late and is still being
   * closed. A slot is taken until the agent has ended, whenever the session gave it back: that
   * keeps the agents that are open or being opened at `maxRunningTurns`.
   */
  function taken(next: Sess): number {
    let count = held;
    for (const agent of agents) {
      const { sess } = agent;
      // An agent whose stream has ended takes nothing, also while its session is still being told.
      if (agent.ended) continue;
      // The agent a session has is counted with the slot the session holds, and it does not keep
      // its own session waiting.
      if (sess.agent === agent && (sess.slot === 'held' || sess === next)) continue;
      count += 1;
    }
    return count;
  }

  /**
   * Hand out slots, after every input of any session: grants first, then evictions, then places.
   * What it hands in can lead back here; that only asks for one more round.
   */
  function pass(): void {
    if (passing) {
      passAgain = true;
      return;
    }
    passing = true;
    try {
      do {
        passAgain = false;
        for (let next = waiting[0]; next !== undefined && !stopping; next = waiting[0]) {
          if (!(taken(next) < limits.maxRunningTurns)) break;
          waiting.shift();
          next.slot = 'held';
          next.grants += 1;
          next.place = undefined;
          next.eviction = undefined;
          next.idleSince = undefined;
          held += 1;
          handIn(next, { type: 'slot', granted: true });
        }
        for (const sess of stopping ? [] : [...waiting]) {
          if (sess.slot !== 'requested') continue;
          const under = sess.eviction;
          if (under !== undefined) {
            // An eviction is under way until its target has given the slot up, or has heard of it and is not closing.
            const { target } = under;
            const holds = target.slot === 'held' && target.grants === under.grant;
            if (holds && (!under.applied || target.state.stage === 'closing')) continue;
            sess.eviction = undefined;
          }
          const target = longestIdle();
          if (target === undefined) continue;
          const eviction = { target, grant: target.grants, applied: false };
          target.asked = true;
          sess.eviction = eviction;
          handIn(target, { type: 'evict' }, () => {
            eviction.applied = true;
          });
        }
        for (const sess of [...waiting]) {
          const place = waiting.indexOf(sess) + 1;
          if (place === 0 || sess.place === place) continue;
          sess.place = place;
          handIn(sess, { type: 'slot', granted: false, position: place });
        }
      } while (passAgain);
    } finally {
      passing = false;
    }
  }

  // ------------------------------------------------------------------------- memory

  function create(record: SessionRecord, stored: SessionRecord | undefined): Sess {
    return {
      id: record.id,
      // The voices answer for whatever they are asked: also for a record that names no thread,
      // which the types rule out and a caller can hand in all the same.
      voice: voices.at(record.thread?.channel),
      state: rules.initialState(record),
      stored,
      mailbox: [],
      draining: false,
      settling: undefined,
      timers: new Map(),
      agent: undefined,
      lingering: undefined,
      slot: 'none',
      grants: 0,
      slotEntries: [],
      place: undefined,
      eviction: undefined,
      idleSince: undefined,
      asked: false,
      activityShown: false,
      activityRound: 0,
      pending: 0,
    };
  }

  /** Take a record of the store into memory. One that a previous run left at work is settled before anything is applied to it. */
  function admit(record: SessionRecord): Sess {
    const sess = create(usable(record), record);
    sessions.set(sess.id, sess);
    if (wasAtWork(record)) settle(sess, record);
    return sess;
  }

  /** The session in memory, read from the store when it is not there. */
  function loaded(id: string): Sess | undefined {
    const known = sessions.get(id);
    if (known !== undefined) return known;
    const record = storedSession(id);
    return record === undefined ? undefined : admit(record);
  }

  function storedSession(id: string): SessionRecord | undefined {
    try {
      return store.getSession(id);
    } catch (error) {
      note('error', 'the store could not be read', {
        what: 'session',
        sessionId: id,
        error: errorName(error),
      });
      return undefined;
    }
  }

  function storedSessions(): SessionRecord[] {
    try {
      return store.listSessions();
    } catch (error) {
      note('error', 'the store could not be read', { what: 'sessions', error: errorName(error) });
      return [];
    }
  }

  /**
   * Let go of a session that is at rest: dormant or failed with nothing waiting, nothing of it in
   * flight, and a record the store holds as memory has it. Its next input reads it again.
   */
  function forget(sess: Sess): void {
    if (sessions.get(sess.id) !== sess) return;
    const { record } = sess.state;
    if (isBusy(record) || record.waiting.length > 0) return;
    if (sess.draining || sess.settling !== undefined || sess.mailbox.length > 0 || sess.pending > 0) return;
    if (sess.agent !== undefined || sess.lingering !== undefined) return;
    if (sess.slot !== 'none' || sess.timers.size > 0) return;
    if (!same(record, sess.stored)) return;
    sessions.delete(sess.id);
  }

  /** Hold the machine awake exactly while a session has a turn in progress. */
  function stayAwake(): void {
    const { awake } = deps;
    if (awake === undefined) return;
    const working = !dead && [...sessions.values()].some((sess) => sess.state.turn !== undefined);
    try {
      if (working && releaseAwake === undefined) {
        releaseAwake = awake.hold();
      } else if (!working && releaseAwake !== undefined) {
        const release = releaseAwake;
        releaseAwake = undefined;
        release();
      }
    } catch (error) {
      note('warn', 'the machine could not be kept awake', { error: errorName(error) });
    }
  }

  /** What is looked after whenever something has happened: the hold on the machine, memory, the heartbeat, whoever waits for quiet. */
  function tend(sess?: Sess): void {
    stayAwake();
    if (sess !== undefined) forget(sess);
    beat();
    quietCheck();
  }

  // ------------------------------------------------------------------------- what a previous run left behind

  /** Settle a record that was just taken into memory and that a previous run left at work. Inputs of the session wait until that is done. */
  function settle(sess: Sess, record: SessionRecord): void {
    const { promise, resolve } = Promise.withResolvers<void>();
    sess.settling = promise;
    work += 1;
    settleRecord(sess, record)
      .catch((error: unknown) => {
        note('error', 'a session could not be settled', { sessionId: sess.id, error: errorName(error) });
      })
      .then(() => {
        sess.settling = undefined;
        work -= 1;
        drain(sess);
        resolve();
      });
  }

  /**
   * Settle the record of a session that was at work when the process that wrote it went away, in
   * the order `recover` promises: the kill, then one write with the notice, the last state of the
   * activity message and the record. The stored approvals of the session that nobody decided are
   * cancelled in that write, and the lines that replace their cards are queued in it.
   */
  async function settleRecord(sess: Sess, record: SessionRecord): Promise<void> {
    const cut = turnWasCut(record);
    const undelivered = ownerWaiting(record);

    const groups = groupsIn(record.processGroups);
    let survivors: number[] = [];
    if (groups.length > 0 && !rebooted) {
      if (record.processGroupsAt === undefined) {
        // Without the time they were read, a group cannot be told from a newer one that was given its number.
        note('warn', 'process groups without a reading time were left alone', { sessionId: sess.id, groups });
        survivors = groups;
      } else {
        survivors = await kill(groups, record.processGroupsAt);
      }
    }

    // Whether the notice is posted goes by everything that waits, the continue message included:
    // the owner asked to continue, and that has not happened. The number it names is the owner's.
    const notice = cut || record.waiting.length > 0 ? restartNoticeFor(sess, { cut, undelivered }) : [];
    const { activityTs: shown, turnOpen: _told, processGroupsAt: readAt, ...rest } = usable(record);
    // A conversation that cannot be continued is not made one that can by being settled.
    const phase = record.phase === 'failed' ? 'failed' : 'dormant';
    const next: SessionRecord = { ...rest, phase, processGroups: survivors };
    if (survivors.length > 0 && readAt !== undefined) next.processGroupsAt = readAt;
    const cancelled = cancelledApprovals((approval) => approval.sessionId === record.id);
    sess.state = rules.initialState(next);
    // The outbox stores a durable item at the moment it is handed one: handed in inside the write
    // of the record, the notice, the last state of the activity message and the lines that
    // replace the cards of the cancelled approvals are part of that write.
    const tell = (): void => {
      for (const outbound of notice) send(sess, outbound);
      if (shown !== undefined) replaceOpenActivity(sess, { channel: record.thread.channel, ts: shown });
      for (const approval of cancelled) replaceCancelledCard(sess, approval);
    };
    let entered = false;
    try {
      store.batch(() => {
        entered = true;
        tell();
        store.putSession(next);
        for (const approval of cancelled) store.putApproval(approval);
      });
      sess.stored = next;
      storeDown = false;
    } catch (error) {
      // A store that refused before it ran anything has started nothing: the messages still go out.
      if (!entered) tell();
      storeFailed(sess, error);
    }
    note('info', 'a session that was at work when the bridge went away was settled', {
      sessionId: sess.id,
      phase: record.phase,
      cut,
      undelivered,
      survivors,
    });
  }

  /**
   * Replace the activity message a previous run left open by the card for an interrupted turn.
   * The replacement is durable: the settled record does not name the message, so a replacement
   * that got lost would leave it showing a turn in progress, with its stop button, for good.
   */
  function replaceOpenActivity(sess: Sess, ref: MessageRef): void {
    let message: Outgoing;
    try {
      message = cardMessage(rules.interruptedActivity(undefined, rendererOr(sess.voice.renderer)));
    } catch (error) {
      note('error', 'an effect could not be presented', {
        sessionId: sess.id,
        effect: 'interrupted_activity',
        error: errorName(error),
      });
      return;
    }
    try {
      const to = threadOf(sess.state.record);
      follow(sess, sess.voice.outbox.update(ref, message, to, { durable: true }), () => {});
    } catch (error) {
      note('error', 'the outbox failed', { sessionId: sess.id, op: 'update', error: errorName(error) });
    }
  }

  /** The restart notice of a session, kept across another restart whatever the presentation says of it. */
  function restartNoticeFor(sess: Sess, what: { cut: boolean; undelivered: number }): Outbound[] {
    try {
      const context = presentContext(clock.now(), sess.voice);
      return rules.restartNotice(sess.state, context, what).map((outbound) => {
        if (outbound.op === 'upload') return { ...outbound, durable: true };
        // A message behind a file is the one thing the outbox does not keep.
        if (outbound.op === 'post' && outbound.attachment === undefined)
          return { ...outbound, durable: true };
        return outbound;
      });
    } catch (error) {
      note('error', 'an effect could not be presented', {
        sessionId: sess.id,
        effect: 'restart_notice',
        error: errorName(error),
      });
      return [];
    }
  }

  /** What replaces the card of an approval that a restart cancelled, as `voice` writes it. */
  function decidedCard(approval: ApprovalRecord, voice: Voice): Outgoing {
    return cardMessage(rendererOr(voice.renderer).approvalResolved('cancelled', approval.summary));
  }

  /**
   * Replace the card of an approval that the settling of its session cancels by the line that
   * says so; an approval whose card was never posted has nothing to replace. The replacement is
   * durable: a run that finds the approval cancelled queues nothing for it, so a replacement
   * that got lost would leave the card offering its buttons for good.
   */
  function replaceCancelledCard(sess: Sess, approval: ApprovalRecord): void {
    if (approval.message === undefined) return;
    try {
      const to = threadOf(sess.state.record);
      const { voice } = sess;
      const card = decidedCard(approval, voice);
      follow(sess, voice.outbox.update(approval.message, card, to, { durable: true }), () => {});
    } catch (error) {
      note('error', 'the outbox failed', { sessionId: sess.id, op: 'update', error: errorName(error) });
    }
  }

  /**
   * The stored approvals nobody decided, among those `belongs` picks, as they are once they are
   * cancelled. An approval that is open in memory is not one of them.
   */
  function cancelledApprovals(belongs: (approval: ApprovalRecord) => boolean): ApprovalRecord[] {
    let stored: ApprovalRecord[];
    try {
      stored = store.listApprovals();
    } catch (error) {
      note('error', 'the store could not be read', { what: 'approvals', error: errorName(error) });
      return [];
    }
    const open = new Set<string>();
    for (const sess of sessions.values()) {
      for (const approval of sess.state.approvals) open.add(approval.record.id);
    }
    const now = clock.now();
    return stored
      .filter((approval) => approval.state === 'pending' && !open.has(approval.id) && belongs(approval))
      .map((approval) => resolved(approval, 'cancelled', now));
  }

  /**
   * Cancel the stored approvals that no session settled: those of sessions that were at rest or
   * are gone, and those of a session whose settling could not be written. The lines that replace
   * their cards are durable, like those of a session that is settled, and are queued inside the
   * write that stores the approvals as cancelled: a restart finds both or neither.
   */
  function cancelOrphans(): void {
    const cancelled = cancelledApprovals(() => true);
    if (cancelled.length === 0) return;
    const cards = cancelled.flatMap((approval) => {
      if (approval.message === undefined) return [];
      const record = sessions.get(approval.sessionId)?.state.record ?? storedSession(approval.sessionId);
      const thread = record === undefined ? undefined : threadOf(record);
      // The card stands in a conversation, whatever became of its session: that is whose voice replaces it.
      const voice = voices.at(approval.message.channel);
      return [{ ref: approval.message, message: decidedCard(approval, voice), thread, voice }];
    });
    const replace = (): void => {
      for (const { ref, message, thread, voice } of cards) {
        try {
          Promise.resolve(voice.outbox.update(ref, message, thread, { durable: true })).catch(() => {});
        } catch (error) {
          note('error', 'the outbox failed', { op: 'update', error: errorName(error) });
        }
      }
    };
    let entered = false;
    try {
      store.batch(() => {
        entered = true;
        replace();
        for (const approval of cancelled) store.putApproval(approval);
      });
    } catch (error) {
      // A store that refused before it ran anything has started nothing: the replacements still go out.
      if (!entered) replace();
      note('error', 'the store could not be written', { what: 'approvals', error: errorName(error) });
    }
  }

  /**
   * Learn whether the machine was restarted since the previous run, and remember this boot for the
   * next one. The stored id vouches for every process group a record names: a run that cannot tell
   * its boot stores that it is not known, so that a later run of the same boot does not take the
   * id of an earlier one for a restart and leave alone what this run recorded.
   */
  async function readBoot(): Promise<void> {
    let boot: string | undefined;
    try {
      boot = await processes.bootId();
    } catch (error) {
      note('warn', 'the boot id could not be read', { error: errorName(error) });
    }
    const now = typeof boot === 'string' ? boot : BOOT_UNKNOWN;
    try {
      const before = store.getValue(BOOT_KEY) ?? BOOT_UNKNOWN;
      rebooted = now !== BOOT_UNKNOWN && before !== BOOT_UNKNOWN && before !== now;
      if (before !== now) store.setValue(BOOT_KEY, now);
    } catch (error) {
      note('error', 'the boot id could not be kept', { error: errorName(error) });
    }
  }

  /** Remove what is past its retention. `spared` are sessions that were only just settled. */
  function retain(spared: ReadonlySet<string>): void {
    try {
      const now = clock.now();
      const old = store
        .listSessions()
        .filter(
          (record) =>
            !isBusy(record) &&
            record.waiting.length === 0 &&
            now - record.activeAt > SESSION_RETENTION_MS &&
            !spared.has(record.id) &&
            !sessions.has(record.id),
        );
      const oldIds = new Set(old.map((record) => record.id));
      const posts =
        old.length === 0 ? [] : store.listPendingPosts().filter((post) => oldIds.has(post.sessionId ?? ''));
      const decided = store
        .listApprovals()
        .filter(
          (approval) =>
            approval.state !== 'pending' &&
            now - (approval.resolvedAt ?? approval.createdAt) > APPROVAL_RETENTION_MS,
        );
      if (old.length === 0 && decided.length === 0) return;
      store.batch(() => {
        for (const post of posts) store.removePendingPost(post.id);
        for (const record of old) store.removeSession(record.id);
        for (const approval of decided) store.removeApproval(approval.id);
      });
      note('info', 'what was past its retention was removed', {
        sessions: old.length,
        messages: posts.length,
        approvals: decided.length,
      });
    } catch (error) {
      note('error', 'what is past its retention could not be removed', { error: errorName(error) });
    }
  }

  /** Look through the store once a day from now on. The timer is the one thing the runner holds while nothing happens. */
  function scheduleRetention(): void {
    cancelRetention?.();
    cancelRetention = undefined;
    if (stopping) return;
    cancelRetention = clock.after(RETENTION_EVERY_MS, () => {
      cancelRetention = undefined;
      if (stopping) return;
      look();
      retain(new Set());
      scheduleRetention();
    });
  }

  async function recover(): Promise<void> {
    try {
      await readBoot();
      const settledNow = new Set<string>();
      for (const record of storedSessions()) {
        if (sessions.has(record.id)) continue;
        try {
          if (wasAtWork(record)) {
            settledNow.add(record.id);
            await admit(record).settling;
          } else if (usable(record) !== record) {
            store.putSession(usable(record));
          }
        } catch (error) {
          note('error', 'a session could not be recovered', {
            sessionId: record.id,
            error: errorName(error),
          });
        }
      }
      cancelOrphans();
      retain(settledNow);
      scheduleRetention();
    } catch (error) {
      note('error', 'what a previous run left behind could not be settled', { error: errorName(error) });
    }
  }

  // ------------------------------------------------------------------------- the end

  function shutdown(timeoutMs: number): Promise<number> {
    shutdownResult ??= shutDown(timeoutMs);
    return shutdownResult;
  }

  async function shutDown(timeoutMs: number): Promise<number> {
    let killed = 0;
    try {
      stopping = true;
      cancelRetention?.();
      cancelRetention = undefined;
      for (const sess of [...sessions.values()]) {
        if (sess.state.record.phase !== 'dormant') handIn(sess, { type: 'stop', reason: 'shutdown' });
      }
      if (!(await agentsEndWithin(timeoutMs))) killed = await killWhatIsLeft();
    } catch (error) {
      note('error', 'the runner could not shut down in order', { error: errorName(error) });
    }
    finish();
    return killed;
  }

  /** Whether every agent has ended before `ms` are over. */
  function agentsEndWithin(ms: number): Promise<boolean> {
    if (agents.size === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const cancel = clock.after(Number.isFinite(ms) && ms > 0 ? ms : 0, () => {
        whenNoAgentIsLeft = undefined;
        resolve(false);
      });
      whenNoAgentIsLeft = () => {
        whenNoAgentIsLeft = undefined;
        cancel();
        resolve(true);
      };
    });
  }

  /**
   * Kill the process groups of every agent that has not ended, and tell its driver that the
   * session is over. No session is told anything here. An agent whose stream of events ends
   * while the groups are being killed reaches its session as `agent_ended`, as the end of any
   * stream does; the record of a session whose agent has not ended when the runner is over
   * stays at work, and the next `recover` settles it.
   * @returns How many agents that were, whatever became of them since.
   */
  async function killWhatIsLeft(): Promise<number> {
    const left = [...agents].filter((agent) => agent.port !== undefined && !agent.ended);
    const now = clock.now();
    await Promise.all(
      left.map(async (agent) => {
        const { sess } = agent;
        const recorded = sess.agent === agent ? sess.state.record.processGroups : [];
        const groups = groupsIn([...recorded, ...readingOf(agent).groups]);
        // The driver is told that the session is over, whatever it was still waiting for.
        void closeNow(agent);
        const survivors = groups.length > 0 ? await kill(groups, now) : [];
        note(
          survivors.length > 0 ? 'error' : 'warn',
          'an agent had not ended at shutdown and its process groups were killed',
          { sessionId: sess.id, groups, survivors },
        );
      }),
    );
    return left.length;
  }

  /** The runner is over: every call that still waits is answered, and no timer is left behind. */
  function finish(): void {
    dead = true;
    // An agent the runner gave up on earlier has had its calls answered then: only the agents of sessions are left.
    for (const sess of sessions.values()) {
      if (sess.agent === undefined) continue;
      sess.agent.live = false;
      denyCalls(sess.agent);
    }
    for (const timer of timers) timer.cancel();
    timers.clear();
    heartbeat = undefined;
    stayAwake();
    quietCheck();
  }

  // ------------------------------------------------------------------------- quiet

  function isQuiet(): boolean {
    if (dead) return true;
    if (flights > 0 || work > 0) return false;
    for (const sess of sessions.values()) {
      if (sess.draining || sess.mailbox.length > 0) return false;
    }
    return true;
  }

  function quietCheck(): void {
    if (quietWaiters.length === 0 || !isQuiet()) return;
    for (const waiter of quietWaiters.splice(0)) waiter();
  }

  /**
   * One round is: wait until nothing is in a mailbox and no call is out, wait for the outbox of
   * every voice, wait one turn of the event loop. The runner is settled after a round in which
   * no input was handed in: an input may have started something the round did not wait for.
   */
  async function settled(): Promise<void> {
    try {
      for (;;) {
        if (!isQuiet()) {
          await new Promise<void>((resolve) => {
            quietWaiters.push(resolve);
          });
        }
        const seen = handed;
        for (const voice of voices.all()) {
          try {
            await voice.outbox.idle();
          } catch (error) {
            note('error', 'the outbox failed', { op: 'idle', error: errorName(error) });
          }
        }
        await new Promise<void>((resolve) => {
          clock.soon(resolve);
        });
        if (dead || (handed === seen && isQuiet())) return;
      }
    } catch (error) {
      note('error', 'waiting for quiet failed', { error: errorName(error) });
    }
  }

  // ------------------------------------------------------------------------- what the bridge calls

  /** Whether a session with this id or in this thread exists, in memory or in the store. */
  function exists(record: SessionRecord): boolean {
    if (sessions.has(record.id)) return true;
    for (const sess of sessions.values()) {
      if (sameThread(sess.state.record.thread, record.thread)) return true;
    }
    try {
      return (
        store.getSession(record.id) !== undefined || store.findSessionByThread(record.thread) !== undefined
      );
    } catch (error) {
      // Memory is what counts while the store cannot be read.
      note('error', 'the store could not be read', { what: 'session', error: errorName(error) });
      return false;
    }
  }

  function begin(record: SessionRecord, message: OwnerMessage): void {
    if (stopping) throw new Error('the session runner is shutting down');
    if (record.phase !== 'dormant' || record.waiting.length > 0) {
      throw new TypeError('a new session starts dormant, with nothing waiting');
    }
    if (exists(record)) throw new Error('a session with this id or in this thread exists');
    // Everything that can throw comes before the session exists: nothing is started when this throws.
    if (typeof message !== 'object' || message === null) {
      throw new TypeError('a new session starts with a message');
    }
    // The message is handed on whole, as a copy: what the bridge wrote down with it stays with it.
    const first: SessionInput = { type: 'begin', message: copyOf(message) };
    const sess = create(usable(copyOf(record)), undefined);
    sessions.set(sess.id, sess);
    handIn(sess, first);
  }

  function deliver(sessionId: string, input: OwnerInput): boolean {
    try {
      if (stopping) return false;
      if (typeof input !== 'object' || input === null || !OWNER_INPUTS.has(input.type)) {
        note('error', 'an input that only the runner hands in was refused', { sessionId });
        return false;
      }
      const sess = loaded(sessionId);
      if (sess === undefined) return false;
      handIn(sess, copyOf(input), undefined, true);
      return true;
    } catch (error) {
      note('error', 'an input could not be delivered', { sessionId, error: errorName(error) });
      return false;
    }
  }

  function find(thread: ThreadRef): SessionRecord | undefined {
    // What is no thread is the thread of no session.
    if (typeof thread !== 'object' || thread === null) return undefined;
    let found: SessionRecord | undefined;
    for (const sess of sessions.values()) {
      const { record } = sess.state;
      if (sameThread(record.thread, thread) && (found === undefined || record.createdAt >= found.createdAt)) {
        found = record;
      }
    }
    let stored: SessionRecord | undefined;
    try {
      stored = store.findSessionByThread(thread);
    } catch (error) {
      note('error', 'the store could not be read', { what: 'session', error: errorName(error) });
    }
    // Of a session that is in memory, memory has the newer word.
    if (stored !== undefined && !sessions.has(stored.id)) {
      if (found === undefined || stored.createdAt > found.createdAt) return stored;
    }
    return found === undefined ? undefined : copyOf(found);
  }

  function get(sessionId: string): SessionRecord | undefined {
    const sess = sessions.get(sessionId);
    return sess === undefined ? storedSession(sessionId) : copyOf(sess.state.record);
  }

  function list(): SessionRecord[] {
    const records = new Map<string, SessionRecord>();
    for (const record of storedSessions()) records.set(record.id, record);
    for (const sess of sessions.values()) records.set(sess.id, copyOf(sess.state.record));
    return [...records.values()].sort(
      (a, b) => b.activeAt - a.activeAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1),
    );
  }

  function approval(approvalId: string): ApprovalRecord | undefined {
    for (const sess of sessions.values()) {
      const open = sess.state.approvals.find((candidate) => candidate.record.id === approvalId);
      if (open !== undefined) return copyOf(open.record);
    }
    try {
      return store.getApproval(approvalId);
    } catch (error) {
      note('error', 'the store could not be read', { what: 'approval', error: errorName(error) });
      return undefined;
    }
  }

  return { begin, deliver, find, get, list, approval, recover, shutdown, settled };
}

/** The promise of a call that may also throw at once. */
function attempt<T>(run: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error);
  }
}
