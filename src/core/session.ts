/**
 * One session as a state machine.
 *
 * A session is one task in one chat thread: one agent conversation and at most one agent process.
 * Everything that happens to it arrives as a `SessionInput`, one at a time (`sessions.ts` keeps a
 * mailbox per session), and `reduce` answers with the next state and the effects to carry out.
 * `reduce` performs no I/O and keeps nothing between calls: the same state, input and context
 * always give the same result, so every pair of stage and input can be tested as a table.
 *
 * This module decides WHAT happens. It builds no chat message: an effect names what to say
 * (`say`, `activity`, ...) and `present.ts` turns it into messages with `render.ts`. The turn in
 * progress is kept by `turn.ts`, the approval records and decisions by `approvals.ts`.
 *
 * ## Stages
 *
 * `stage` is the one thing every rule tests. `invariantProblem` checks this table, and `reduce`
 * returns only states that pass it.
 *
 * | stage            | slot      | agent   | turn  | open approvals | waiting       | activity message |
 * | ---------------- | --------- | ------- | ----- | -------------- | ------------- | ---------------- |
 * | queued           | requested | none    | no    | none           | at least one  | shown            |
 * | opening          | held      | opening | no    | none           | any           | shown            |
 * | running          | held      | open    | yes   | none           | none          | shown            |
 * | waiting_approval | held      | open    | yes   | at least one   | none          | shown            |
 * | idle             | held      | open    | no    | none           | none          | not shown        |
 * | closing          | held      | closing | maybe | none           | any           | with the turn    |
 * | dormant          | none      | none    | no    | none           | any           | not shown        |
 * | failed           | none      | none    | no    | none           | any           | not shown        |
 *
 * `record.phase` follows the stage: `opening` is stored as `starting`, `closing` as `idle`, the
 * others under their own name. `record.waiting` holds the messages that were accepted and not yet
 * handed to an agent, each as it was handed in; it is part of the record, so they survive a
 * restart.
 *
 * A turn begins where the bridge hands the agent a message, not when the agent reports that it
 * started: from that moment the session is `running`, so a second message, a stop or an eviction
 * that comes before the agent's first event finds a turn. "Hand over" below means: `agent_send`
 * for every waiting message in order, `waiting` empty, a new turn (`startTurn`), stage `running`,
 * the activity message shown, the `turn` timer started with the turn limit and the `tick` timer
 * started.
 *
 * ## What is said, and how
 *
 * Every message is a `say` effect. Durable (kept across a restart until it is posted): what a
 * completed turn says (`answer`, or `no_answer` when the turn wrote nothing), `turn_failed`,
 * `stopped`, `agent_died`, `open_failed`, and `daily_cap` for a queued task that did not start
 * (`opened`). Not durable: the control card, approval cards and reminders (void after a restart),
 * and the short answers to something the owner just did. A message mentions the owner when it
 * asks for a decision or reports that work ended without being asked to, or did not start:
 * approval cards and reminders, `turn_failed`, `agent_died`, `open_failed`, `stopped` for every
 * reason but `owner`, `daily_cap` at `opened`, and what a completed turn says when its wall time
 * was at least `limits.mentionAfterMs` (an answer on its first message).
 *
 * "Finish the activity message" means `activity_done`, the `tick` timer stopped and
 * `record.activityTs` removed. It happens whenever a turn ends (the effect then carries the
 * numbers of the turn) and whenever the session leaves `queued` or `opening` without one (the
 * effect then says how it ended: `cancelled` when the owner stopped it or took the message back,
 * and when the cap of the day kept the turn from starting; `failed` when the agent could not be
 * opened and no stop was requested meanwhile; `interrupted` otherwise).
 *
 * "Say `stopped`" means what a stop says once it is done, wherever it ends (`stop` in `queued`,
 * `open_failed`, `agent_ended`): nothing for the reason `thread_gone`, and nothing for `shutdown`
 * when no turn was cut and nothing is waiting. Otherwise `stopped` with the reason and the number
 * of waiting messages that stay behind until the owner acts; where the session goes on with them
 * by itself, the number is zero.
 *
 * `record.activeAt` is set to `ctx.now` by every input that comes from the owner and by every
 * `turn_end`; nothing else changes it.
 *
 * ## Deciding an approval
 *
 * Whatever decides an open approval (a click, a reply, a mode switch, a stop, the driver, the
 * expiry, the end of the turn or of the agent), deciding it always does these things, in this
 * order: `put_approval` with the decided record; `permit` for its call; the `remind:` and
 * `expire:` timers of the approval stopped; `approval_outcome` to replace its card (while the
 * card is on its way, the outcome and the decided record are kept in `decidedEarly`, and `posted`
 * replaces the card and stores the record again with its place).
 *
 * Where the policy decides and not the owner (an approval the owner approves and the policy,
 * asked again, refuses; a request that a switch to automatic mode allows or denies), the decided
 * record names the rule of the policy (`ApprovalRecord.rule`, through `resolved` of
 * `approvals.ts`, which records one short word and nothing else), and so does the
 * `approval_outcome`. What the owner decides with a button or a reply, an expiry and a
 * cancellation name no rule.
 *
 * When no approval stays open and the turn goes on: stage `running`, the wait added to the turn's
 * uncounted time, the `turn` timer started with what is left of the limit, the activity message
 * redrawn (it would go on saying that the turn waits, until the agent's next event) and the
 * `tick` timer started (one that fired during the wait started no next one).
 *
 * ## No turn on a day whose token cap is used up
 *
 * Wherever a message would start a turn (`begin`; `message` and `resume` in `idle` and `dormant`;
 * `opened`) and `ctx.tokensToday` has reached `limits.dailyTokenCap`, no turn starts and the
 * owner is told (`daily_cap`). No message of the owner is dropped for it: the message that would
 * have started the turn is kept in `waiting`, behind the ones that wait there, and `daily_cap`
 * names how many wait once the input is applied (`kept`), that message included, so that the
 * owner is told to continue with them and not to send them again. What was kept is handed over,
 * in the order it came and once, by whatever starts the next turn when the cap is no longer used
 * up: the continue button, or a later reply. A `resume` that is kept from starting a turn brings
 * no message of the owner: it adds nothing to what waits, and its `kept` is zero where nothing
 * waits. A message that joins a running turn or answers a request is not affected. Neither is
 * what only joins the messages that wait for an agent: a message in `queued` and `opening`, and
 * a message or the continue message of a `resume` in `closing` for any other reason than the
 * cap. The cap is looked at when the agent they wait for has opened. A turn is never stopped for
 * tokens: only the turn timer ends a turn.
 *
 * No agent stays open for messages it is not handed. At `opened`, and in `idle` where a message
 * was kept, the agent is closed, and the waiting messages stay behind when it has ended, as
 * after a shutdown: asking for a slot again would open the agent only to close it, for the rest
 * of the day. While that agent closes, a `message` and a `resume` are taken as in `dormant` on
 * such a day: the message is kept, the `resume` adds nothing, and each is answered with
 * `daily_cap`. One that arrives when the cap is no longer used up is taken as in `closing` at any
 * other time, and the session then goes on by itself when the agent has ended.
 *
 * `daily_cap` is durable and mentions the owner at `opened`, and nowhere else: there the owner
 * did nothing just now, and the task may have waited in the queue for long.
 *
 * ## The rules, input by input
 *
 * `begin` (the first message of a new session; stage `dormant`, nothing posted yet): say
 * `control`, keep the message in `waiting`, ask for a slot, stage `queued`. Cap used up: the
 * message is kept all the same, no slot is asked for and the stage stays `dormant`; say
 * `daily_cap`. In any other stage the session has begun: the `begin` is logged and taken as a
 * `message`.
 *
 * `message` (a reply in the thread):
 * - `waiting_approval`: not handed to the agent. The oldest open approval is decided `superseded`
 *   with the text as the reason, the others `superseded` with the reason that the owner answered.
 * - `running`: `agent_send`. The agent takes it into the running turn or gives it a turn of its
 *   own right after (`turn_end` then says `more`).
 * - `idle`: hand over; the `idle` timer stopped. Cap used up: keep it in `waiting`, say
 *   `daily_cap`, `agent_close`, stage `closing`.
 * - `dormant`: keep it in `waiting`, ask for a slot, stage `queued`. Cap used up: keep it in
 *   `waiting` and say `daily_cap`; the stage stays `dormant`.
 * - `queued`, `opening`: keep it in `waiting`.
 * - `closing`: keep it in `waiting`; where the cap of the day closes the agent (see above), also
 *   say `daily_cap`.
 * - `failed`: keep it in `waiting` and say `cannot_continue`.
 *
 * `resume` (the continue button): in `idle` and `dormant` as a `message` whose text is
 * `CONTINUE_TEXT`; when messages are already waiting, they are what continues and nothing is
 * added. Cap used up: say `daily_cap` and nothing else; no continue message is made. In `closing`
 * with nothing waiting: the continue message waits; where the cap of the day closes the agent
 * (see above), say `daily_cap` and nothing else. In `failed`: say `cannot_continue`. Otherwise
 * nothing. The continue message has an id of its own, from `ctx.newId`; where that gives none
 * that is usable, the `resume` changes nothing and the failure is logged.
 *
 * `fresh` (the start-afresh button or the command):
 * - `idle`: forget the agent session id, `agent_close`, stage `closing`, say `fresh_start`.
 * - `dormant`: forget the agent session id, say `fresh_start`.
 * - `failed`: forget the agent session id; with messages waiting ask for a slot and become
 *   `queued` (they start the new conversation), otherwise become `dormant` and say `fresh_start`.
 * - `closing`: forget the agent session id, also against a `session` event that is still to come.
 * - `queued`, `opening`, `running`, `waiting_approval`: say `busy`.
 *
 * `retract` (the owner changed or deleted a message that is still waiting): remove it from
 * `waiting` and say `retracted`. The message the session began with (the only one that carries
 * `directives`) takes the start of the task back as a whole: every other waiting message is
 * dropped with it, and `retracted` names how many (`dropped`; zero for any other message). A
 * `queued` session left with nothing waiting gives its place back, finishes the activity message
 * and becomes `dormant`. Where the start of the task was taken back, the mode then goes back to
 * `ask`, as by `set_mode` without announcement: it was chosen for that task, by its first message
 * or by a switch since. The record keeps its agent and its project, so a later reply starts a
 * conversation there, in `ask`. A message that is not waiting any more changes nothing.
 *
 * `slot`: granted in `queued`: stage `opening`, `agent_open` (resuming the record's agent session
 * id), redraw the activity message. Granted in any other stage: `slot_release`. Not granted, in
 * `queued`: remember the place and redraw the activity message.
 *
 * `opened` (in `opening`): a stop was requested meanwhile: `agent_close`, stage `closing`.
 * Messages waiting and the cap used up: say `daily_cap`, `agent_close`, stage `closing`.
 * Otherwise the agent stays open and is told the mode first, which may have been switched while
 * it was opening: `agent_set_mode` with the mode its requests are judged under (`permission`).
 * Then, with nothing waiting: stage `idle`, the activity message finished, the `idle` timer
 * started; with messages waiting: hand over.
 *
 * `open_failed` (in `opening`): the activity message finished, `slot_release`, stage `dormant`;
 * the waiting messages stay. Say `stopped` when a stop was requested meanwhile, otherwise
 * `open_failed`.
 *
 * `agent` (an event of the agent; accepted in `running`, `waiting_approval`, `idle` and
 * `closing`, otherwise logged):
 * - `session`: remember the agent session id, unless it was forgotten by `fresh` while closing.
 * - `turn_start`: with a turn in progress nothing. In `idle`: a turn begins (the agent took up
 *   input it was holding): stage `running`, the `idle` timer stopped, the turn timers started, the
 *   activity message shown. In `closing`: nothing.
 * - `text`, `step`: applied to the turn (`turn.ts`), the activity message redrawn. In `idle` a
 *   turn begins first, as for `turn_start`. In `closing` without a turn: nothing.
 * - `usage`: counts that are not whole numbers of at least zero count as zero. Added to the turn
 *   when there is one, to the record, and to the day (`usage` effect), in every stage.
 * - `turn_end`: without a turn nothing, except that in `idle` an event with `more` begins a turn.
 *   Otherwise: open approvals are decided `cancelled` first; the activity message is finished with
 *   the turn's numbers; the `turn` timer stopped. Then, in `running`: outcome `completed` says
 *   `answer` (or `no_answer` when the turn wrote nothing), any other outcome says `turn_failed`
 *   with the error's class (without one: `interrupted` for an interrupted turn, `limit` for a
 *   limit, `unknown` otherwise); with `more` a new turn begins at once, otherwise stage `idle` and
 *   the `idle` timer. In `closing`: a completed turn still says its `answer`; nothing else is said.
 * - `fatal`: open approvals are decided `cancelled`; a turn in progress is finished as failed;
 *   what happened is remembered for `agent_ended` (unless the session is being stopped); the
 *   conversation is lost when the event is not resumable and an agent session id is known. Stage
 *   `closing`. Nothing is said yet: the buttons would not work before the agent has ended.
 *
 * `agent_ended` (the stream of events ended; the process and what it started are gone; accepted
 * when the agent is open or closing, otherwise logged): open approvals are decided `cancelled`, a
 * turn still in progress is finished as interrupted, all timers of the session are stopped,
 * `record.processGroups` is emptied and the time they were read (`record.processGroupsAt`) goes
 * with them. At most one thing is said. In a thread that is gone
 * (`thread_gone`): nothing. After a `fatal` event that was remembered: `agent_died` with the
 * number of waiting messages, whatever stop came after it. After a stop: say `stopped`. Otherwise
 * nothing. Then: a lost conversation: `slot_release`, stage `failed`. After `shutdown`,
 * `thread_gone` (which also drops the waiting messages) or a remembered `fatal` event, and where
 * the cap of the day closed the agent (see above): `slot_release`, stage `dormant`: nothing is
 * opened again without the owner, and what still waits stays behind. With messages waiting:
 * `slot_release`, then `slot_request`, stage `queued`. Otherwise `slot_release`, stage `dormant`.
 * What a stop, a fatal event or the cap left in the state is cleared.
 *
 * `permission` (the agent asks; `callId` names the call that waits for the answer):
 * - Denied at once: no turn is in progress (any stage but `running` and `waiting_approval`), or
 *   an open approval has the same request id. Between turns a request can only come from a
 *   command the agent left running in the background; nobody is asked about it, and the agent is
 *   told that the turn is over (`no_turn`; while the agent is closing, `cancelled`). The words of
 *   every denial come from `denyMessage` in `approvals.ts`.
 * - Otherwise `ctx.judge` under the record's mode, or under `ask` when `ctx.autoAvailable` is
 *   false. Here and wherever else the policy is asked (`approval_click`, `set_mode`), only the
 *   verdict `allow` allows and only `ask` asks: any other verdict, and a judge that throws, is a
 *   `deny`. A verdict that names no rule, and a judge that throws, count under
 *   `path-unresolvable`, the rule of a request that could not be judged. A denial by the rules
 *   `protected-path` and `escalation-unavailable` is also told to the owner (`policy_denied`),
 *   once per turn and rule.
 * - `ask`: a new approval (`approvals.ts`): `put_approval`, say `approval` with a mention. With
 *   the first open approval the wait begins: the `turn` timer stopped, stage `waiting_approval`,
 *   the activity message redrawn. The reminder and expiry timers start when the card is posted.
 *
 * `permission_void` (the driver says a call no longer waits): an open approval of that call is
 * decided `cancelled`; otherwise nothing.
 *
 * `approval_click` (the owner pressed a button; `bridge.ts` has checked who pressed it and where):
 * an approval that is not open, and a choice it does not offer, change nothing. `deny` decides
 * `denied`. `approve` and `approve_auto` judge the request again under the mode of this moment:
 * the verdict `deny` decides `denied` with the policy's reason and says `policy_denied`; `allow`
 * and `ask` decide `approved`. `approve_auto` then switches the mode as `set_mode` to `auto`
 * would. The clicked message is replaced as well when it is not the recorded card.
 *
 * `set_mode`: `auto` where `ctx.autoAvailable` is false: say `auto_unavailable`, nothing changes.
 * The mode the session already has: with `announce` say `mode_is`, otherwise nothing. Otherwise:
 * store the mode; `agent_set_mode` when the agent is open; redraw the control card and the
 * activity message. On a switch to `auto` every open approval is judged again under `auto`:
 * `allow` decides `allowed`, `deny` decides `denied`, `ask` leaves it open. With `announce` say
 * `mode_changed`.
 *
 * `mode_applied`: remember when the mode takes effect; redraw the control card when that changed
 * what it shows.
 *
 * `stop`:
 * - `queued`: `slot_release`, the activity message finished, stage `dormant`. Reason `owner`: the
 *   waiting messages are dropped; say `stopped`. Reason `shutdown`: they stay; say `stopped` with
 *   their number. `thread_gone`: they are dropped and nothing is said.
 * - `opening`: remember the reason; `opened` or `open_failed` does the rest. A reason that is
 *   remembered already gives way only to `shutdown` and `thread_gone`, and `thread_gone` to
 *   nothing. Reason `owner` and `thread_gone` drop the waiting messages.
 * - `running`, `waiting_approval`: open approvals are decided `cancelled`; remember the reason
 *   and that a turn was cut; `agent_stop`; the `turn` timer stopped; stage `closing`; the activity
 *   message redrawn (it says that the task is being stopped and has no buttons).
 * - `idle`: reason `owner`: say `nothing_running`. Reason `shutdown` or `thread_gone`: remember
 *   it, `agent_close`, stage `closing`. Otherwise nothing.
 * - `closing`: no effect on the agent. A reason that is remembered gives way as in `opening`.
 *   Where the agent closes for a reason that is no stop (it was idle, it was evicted, it died,
 *   the cap of the day), the reasons `owner`, `shutdown` and `thread_gone` are remembered: a stop
 *   of the owner would otherwise get no answer and take back what waits without a word. The
 *   reason of a timer is not remembered there: no turn is left to end. Reason `owner` and
 *   `thread_gone` drop the waiting messages.
 * - `dormant`, `failed`: reason `owner`: the waiting messages are dropped; say `nothing_running`.
 *   `thread_gone`: they are dropped. Otherwise nothing.
 *
 * `evict` (another session needs the slot): in `idle`: `agent_close`, stage `closing`. Otherwise
 * nothing.
 *
 * `timer` (a timer that fires when its reason is gone changes nothing and starts no timer):
 * - `idle`: in `idle`: `agent_close`, stage `closing`.
 * - `turn`: with a turn in progress, no approval open and no stop requested: when the turn has
 *   worked for the limit (`workedMs`), as `stop` with reason `timeout`; when it has not, the timer
 *   is started again with what is left.
 * - `tick`: in `running`: redraw the activity message and start the next tick.
 * - `remind:<approval id>`: when that approval is open, posted, and younger than the approval
 *   lifetime: say `approval_reminder` with a mention.
 * - `expire:<approval id>`: when that approval is open and posted: when it is as old as the
 *   lifetime, decide it `expired` and go on as `stop` with reason `approval_expired`; when it is
 *   younger, start the timer again with what is left.
 *
 * `wake` (the machine was away, asleep, for `awayMs`; `sessions.ts` has moved the timers): the
 * time away is added to the uncounted time of a turn in progress and to the posting time of every
 * open approval. With a turn in progress or an approval open, say `offline_gap`.
 *
 * `posted`: `control`: remember the place; redraw at once when the card was drawn with another
 * mode than the session has now. `activity`: remember the place while an activity message is
 * shown, otherwise nothing. An approval: when it is open, remember the place and the time,
 * `put_approval`, and start its `remind:` and `expire:` timers; when it was decided before the
 * card arrived, replace the card with the outcome and store the place with the decided record.
 *
 * `post_failed` (a message with a slot could not be posted): an approval: decide it `cancelled`
 * with the reason that it could not be shown, and say `approval_unshowable` with a mention. The
 * control card: logged.
 *
 * `thread_gone`: as `stop` with that reason.
 *
 * `groups`: with an agent that is open or closing, store the groups and the time they were read;
 * otherwise nothing.
 *
 * `send_failed` (the agent ended before it had a message): say `send_again`, once until the agent
 * has ended, and not at all while the session is being stopped.
 *
 * ## Logging
 *
 * A `log` effect names things and never quotes them: ids, stage, input and event types, tool,
 * kind, verdict, rule, mode, counts and durations are fine; message text, a request's summary,
 * detail, command, paths or host, text from an agent, a step label and an error message are not.
 * Every `permit` is logged at `info` with the call id, tool, kind, the answer, and the rule or
 * the approval id that decided it.
 *
 * ## Not in this version
 *
 * Automatic continuation after a transient failure (`ErrorClass` tells which are transient), a
 * diff summary on the finished activity message, a line in a log channel, and a warning when two
 * sessions write to one directory attach here later; nothing in the rules above forbids them.
 */

import type { DenyReason, OpenApproval } from './approvals.ts';
import { approvalSubject, decide, denyMessage, newApproval, offeredChoices, resolved } from './approvals.ts';
import type { Decision, PolicyRule } from './policy.ts';
import type { FinishedView } from './render.ts';
import type { TurnResult, TurnState } from './turn.ts';
import {
  addAway,
  applyStep,
  applyText,
  applyUsage,
  beginWait,
  endWait,
  finishTurn,
  markTold,
  startTurn,
  wasTold,
  workedMs,
} from './turn.ts';
import type {
  AgentEvent,
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  ErrorClass,
  MessageRef,
  Mode,
  OwnerMessage,
  PermissionDecision,
  PermissionRequest,
  SessionPhase,
  SessionRecord,
  TurnOutcome,
} from './types.ts';
import { weightedTokens } from './usage.ts';

/** How often the activity message is redrawn while a turn runs and nothing else changes it. */
export const TICK_MS = 15_000;

/** What the continue button sends to the agent. */
export const CONTINUE_TEXT = '중단된 지점부터 이어서 진행해 주세요.';

export type Stage =
  | 'queued'
  | 'opening'
  | 'running'
  | 'waiting_approval'
  | 'idle'
  | 'closing'
  | 'dormant'
  | 'failed';

/** Why a session is being stopped. */
export type StopReason =
  /** The owner pressed stop or typed the command. */
  | 'owner'
  /** The bridge is shutting down. */
  | 'shutdown'
  /** The turn worked longer than the limit. */
  | 'timeout'
  /** An approval was not decided in time. */
  | 'approval_expired'
  /** The thread no longer exists. */
  | 'thread_gone';

/** Which message of the session a post is, so that its place can be reported back. */
export type PostSlot = 'control' | { approval: string };

/** Everything about one session. `record` is what the store keeps; the rest lives in memory. */
export type SessionState = {
  record: SessionRecord;
  stage: Stage;
  agent: 'none' | 'opening' | 'open' | 'closing';
  slot: 'none' | 'requested' | 'held';
  turn?: TurnState;
  approvals: OpenApproval[];
  /** Whether an activity message is shown. */
  activity: boolean;
  /** When the session entered `queued` or `opening`, for the time shown while it waits. */
  since?: number;
  /** The place in the queue, as last told. */
  queuePosition?: number;
  /** The mode and its timing the control card was last drawn with. */
  controlDrawn?: { mode: Mode; applies?: 'now' | 'next_turn' };
  /** When the current mode takes effect, as the agent last reported. */
  modeApplies?: 'now' | 'next_turn';
  /**
   * Approvals decided before their card was posted; `posted` replaces the card. `record` is the
   * decided record, which `posted` stores again with the place of the card.
   */
  decidedEarly: {
    id: string;
    state: Exclude<ApprovalState, 'pending'>;
    rule?: PolicyRule;
    record: ApprovalRecord;
  }[];
  /** From a stop request until the agent has ended (or the open failed). */
  stopping?: { reason: StopReason; cutTurn: boolean };
  /** A fatal event of the agent, kept until the agent has ended. `lost`: it cannot be resumed. */
  died?: { message: string; lost: boolean };
  /** The agent session id was forgotten while the agent was closing. */
  forgotten?: boolean;
  /** The owner was told to send a message again, for this agent. */
  resendTold?: boolean;
  /**
   * The agent is being closed because the day's token cap is used up: it had opened for messages
   * that wait, or a message arrived for it while it was idle. The messages that wait then stay
   * behind when it has ended: asking for a slot again would open the agent only to close it,
   * over and over, until the day is over. Meanwhile a message is kept and answered like one for
   * a session at rest on such a day; one that arrives when the cap is no longer used up ends
   * this.
   */
  capped?: boolean;
};

export type TimerName = 'idle' | 'turn' | 'tick' | `remind:${string}` | `expire:${string}`;

export type SessionInput =
  // ---- from the owner, already authorized, routed and de-duplicated by `bridge.ts`
  | { type: 'begin'; message: OwnerMessage }
  | { type: 'message'; message: OwnerMessage }
  | { type: 'retract'; messageId: string }
  | { type: 'stop'; reason: StopReason }
  | { type: 'set_mode'; mode: Mode; announce: boolean }
  | { type: 'approval_click'; approvalId: string; choice: ApprovalChoice; on: MessageRef }
  | { type: 'resume' }
  | { type: 'fresh' }
  // ---- from `sessions.ts`
  | { type: 'slot'; granted: true }
  | { type: 'slot'; granted: false; position: number }
  | { type: 'evict' }
  | { type: 'timer'; name: TimerName }
  | { type: 'wake'; awayMs: number }
  | { type: 'groups'; groups: number[]; readAt: number }
  // ---- from the agent driver, through `sessions.ts`
  | { type: 'opened' }
  | { type: 'open_failed'; message: string }
  | { type: 'agent'; event: AgentEvent }
  | { type: 'agent_ended' }
  | { type: 'permission'; callId: string; request: PermissionRequest }
  | { type: 'permission_void'; callId: string }
  | { type: 'send_failed'; id: string }
  | { type: 'mode_applied'; when: 'now' | 'next_turn' }
  // ---- from the outbox, through `sessions.ts`
  | { type: 'posted'; slot: PostSlot | 'activity'; ref: MessageRef }
  | { type: 'post_failed'; slot: PostSlot }
  | { type: 'thread_gone' };

/** What a `say` effect says. `present.ts` has the words. */
export type Saying =
  /** The session header with the mode switch. */
  | { kind: 'control' }
  /** The card that asks the owner to decide an open approval. */
  | { kind: 'approval'; approvalId: string }
  | { kind: 'approval_reminder'; approvalId: string; waitedMs: number }
  /** The card of an approval could not be posted; the request was denied. */
  | { kind: 'approval_unshowable'; summary: string }
  /** The answer of a completed turn: text as the agent wrote it. `dropped` characters are missing from its start. */
  | { kind: 'answer'; text: string; dropped: number }
  /** A turn completed without writing anything. */
  | { kind: 'no_answer' }
  /** A turn ended without completing. `message` is the driver's text, shown as it is. */
  | { kind: 'turn_failed'; errorClass: ErrorClass; message: string }
  /** The session was stopped. `undelivered` messages stay behind until the owner continues. */
  | { kind: 'stopped'; reason: StopReason; undelivered: number }
  /** The agent process died. `lost`: the conversation cannot be continued. `undelivered` as above. */
  | { kind: 'agent_died'; message: string; lost: boolean; undelivered: number }
  /** The agent could not be opened. */
  | { kind: 'open_failed'; message: string; undelivered: number }
  /** The conversation cannot be continued; offers to start afresh. `undelivered` messages wait for that. */
  | { kind: 'cannot_continue'; undelivered: number }
  /** The next message starts a new conversation. */
  | { kind: 'fresh_start' }
  /** A task is running in this thread; stop it first. */
  | { kind: 'busy' }
  | { kind: 'nothing_running' }
  | { kind: 'mode_changed'; mode: Mode }
  | { kind: 'mode_is'; mode: Mode }
  | { kind: 'auto_unavailable' }
  /**
   * The tokens of the day are used up, so no turn started. `kept` messages wait in the session
   * until the owner continues; a message that would have started the turn just now is one of them.
   */
  | { kind: 'daily_cap'; usedTokens: number; capTokens: number; kept: number }
  /**
   * A waiting message was changed or deleted by the owner and will not be carried out. `dropped`
   * other waiting messages went with it, because it was the message their task began with.
   */
  | { kind: 'retracted'; dropped: number }
  /** A message did not reach the agent; send it again. */
  | { kind: 'send_again' }
  /** The machine was away for a while. */
  | { kind: 'offline_gap'; awayMs: number }
  /** The policy refused a request the owner should know about. */
  | { kind: 'policy_denied'; rule: PolicyRule; tool: string };

/**
 * What `sessions.ts` carries out after a `reduce`, in the order given. The record is not an
 * effect: `sessions.ts` stores `state.record` whenever it differs from the one before.
 */
export type SessionEffect =
  /** Post a message into the session's thread. `slot` asks for `posted` or `post_failed`. */
  | { type: 'say'; what: Saying; durable: boolean; mention: boolean; slot?: PostSlot }
  /** Replace the control card with one drawn from the state as it is now. */
  | { type: 'redraw_control' }
  /** Replace the card of a decided approval, at each of `refs`, by the line that says how it ended. */
  | {
      type: 'approval_outcome';
      refs: MessageRef[];
      state: Exclude<ApprovalState, 'pending'>;
      summary: string;
      /** Present when the policy decided, not the owner. */
      rule?: PolicyRule;
    }
  /** Show the activity message as the state is now: posted on first use, then edited in place. */
  | { type: 'activity' }
  /**
   * The last state of the activity message: the numbers of the turn that ended, or, when no turn
   * ended, how the wait ended. Exactly one of the two is present.
   */
  | { type: 'activity_done'; finished?: FinishedView; ended?: 'cancelled' | 'interrupted' | 'failed' }
  | { type: 'slot_request' }
  /** Give the slot back, or the place in the queue. Harmless when the session holds neither. */
  | { type: 'slot_release' }
  /** Open the agent, resuming `resume` when present. Answered by `opened` or `open_failed`. */
  | { type: 'agent_open'; resume?: string }
  | { type: 'agent_send'; message: OwnerMessage }
  | { type: 'agent_set_mode'; mode: Mode }
  /** Interrupt the turn, then close. Answered by `agent_ended`. */
  | { type: 'agent_stop' }
  /** Close without interrupting first. Answered by `agent_ended`. */
  | { type: 'agent_close' }
  /** Answer the `decide` call `callId`. An allow after an approval carries what was approved. */
  | { type: 'permit'; callId: string; decision: PermissionDecision; subjectHash?: string }
  | { type: 'put_approval'; record: ApprovalRecord }
  /** Start the timer, replacing one of the same name; `ms` null stops it. Never negative. */
  | { type: 'timer'; name: TimerName; ms: number | null }
  /** Tokens to add to the day's total, cached input already weighted. */
  | { type: 'usage'; tokens: number }
  | {
      type: 'log';
      level: 'info' | 'warn' | 'error';
      message: string;
      fields?: Record<string, string | number | boolean>;
    };

/** Time limits of a session, in milliseconds, and the token cap of a day. */
export type SessionLimits = {
  idleCloseMs: number;
  approvalReminderMs: number;
  /** How long an approval may wait once its card is posted. */
  approvalTtlMs: number;
  /** How long a turn may work, waiting for the owner and time away not counted. */
  turnTimeoutMs: number;
  /** The answer of a turn whose wall time was at least this ends with a mention. Zero: always. */
  mentionAfterMs: number;
  dailyTokenCap: number;
};

/** What `reduce` may know besides the state and the input. */
export type SessionContext = {
  /** Epoch milliseconds of this input. */
  now: number;
  limits: SessionLimits;
  /** Tokens counted for today on this machine, before this input. */
  tokensToday: number;
  /** False on a machine whose sandbox does not work: requests are judged under `ask`, `auto` is refused. */
  autoAvailable: boolean;
  /** The policy's verdict on a request of this session under `mode`. May throw; that is a denial. */
  judge(mode: Mode, request: PermissionRequest): Decision;
  /** A new unguessable id. */
  newId(prefix: string): string;
  /** A digest of `text`: different texts give different digests, except with negligible probability. */
  digest(text: string): string;
};

export type Reduced = { state: SessionState; effects: SessionEffect[] };

// ----------------------------------------------------------------------------- the table of stages

/** One row of the table of stages, and the phase the record holds in that stage. */
type StageRow = {
  slot: SessionState['slot'];
  agent: SessionState['agent'];
  turn: 'yes' | 'no' | 'maybe';
  approvals: 'none' | 'some';
  waiting: 'none' | 'some' | 'any';
  activity: 'shown' | 'hidden' | 'with the turn';
  phase: SessionPhase;
};

function row(
  slot: StageRow['slot'],
  agent: StageRow['agent'],
  turn: StageRow['turn'],
  approvals: StageRow['approvals'],
  waiting: StageRow['waiting'],
  activity: StageRow['activity'],
  phase: SessionPhase,
): StageRow {
  return { slot, agent, turn, approvals, waiting, activity, phase };
}

/** The table of stages at the top of this file, column by column, with the phase of each stage. */
const STAGES: Readonly<Record<Stage, StageRow>> = {
  queued: row('requested', 'none', 'no', 'none', 'some', 'shown', 'queued'),
  opening: row('held', 'opening', 'no', 'none', 'any', 'shown', 'starting'),
  running: row('held', 'open', 'yes', 'none', 'none', 'shown', 'running'),
  waiting_approval: row('held', 'open', 'yes', 'some', 'none', 'shown', 'waiting_approval'),
  idle: row('held', 'open', 'no', 'none', 'none', 'hidden', 'idle'),
  closing: row('held', 'closing', 'maybe', 'none', 'any', 'with the turn', 'idle'),
  dormant: row('none', 'none', 'no', 'none', 'any', 'hidden', 'dormant'),
  failed: row('none', 'none', 'no', 'none', 'any', 'hidden', 'failed'),
};

/**
 * The state of a session that was just created or read from the store: no agent, no slot, no turn.
 * Stage `failed` when the record says so, otherwise `dormant`, whatever phase the record holds:
 * `sessions.ts` settles a record that says it was busy before it is used.
 */
export function initialState(record: SessionRecord): SessionState {
  // The record is kept as it is. Its phase follows the stage from the first `reduce` on.
  return {
    record,
    stage: record.phase === 'failed' ? 'failed' : 'dormant',
    agent: 'none',
    slot: 'none',
    approvals: [],
    activity: false,
    decidedEarly: [],
  };
}

function problemOf(state: SessionState): string | undefined {
  if (typeof state !== 'object' || state === null) return 'the state is not an object';
  const { stage, record, approvals, turn } = state;
  const shape = typeof stage === 'string' && Object.hasOwn(STAGES, stage) ? STAGES[stage] : undefined;
  if (shape === undefined) return 'the stage is none of the stages';
  if (typeof record !== 'object' || record === null) return 'the record is not an object';
  if (!Array.isArray(record.waiting)) return 'the waiting messages are not a list';
  if (!Array.isArray(approvals)) return 'the open approvals are not a list';
  const where = `in stage ${stage}`;
  if (state.slot !== shape.slot) return `${where} the slot is not ${shape.slot}`;
  if (state.agent !== shape.agent) return `${where} the agent is not ${shape.agent}`;
  if (shape.turn === 'yes' && turn === undefined) return `${where} no turn is in progress`;
  if (shape.turn === 'no' && turn !== undefined) return `${where} a turn is in progress`;
  if (shape.approvals === 'none' && approvals.length > 0) return `${where} an approval is open`;
  if (shape.approvals === 'some' && approvals.length === 0) return `${where} no approval is open`;
  if (shape.waiting === 'none' && record.waiting.length > 0) return `${where} a message is waiting`;
  if (shape.waiting === 'some' && record.waiting.length === 0) return `${where} no message is waiting`;
  const shown = shape.activity === 'shown' || (shape.activity === 'with the turn' && turn !== undefined);
  if (state.activity !== shown) return `${where} the activity message is ${shown ? 'not ' : ''}shown`;
  return undefined;
}

/** The first way in which `state` breaks the table of stages, or undefined when it holds. */
export function invariantProblem(state: SessionState): string | undefined {
  try {
    return problemOf(state);
  } catch {
    return 'the state cannot be read';
  }
}

// ----------------------------------------------------------------------------- values

/** The prefix of the id of an approval. */
export const APPROVAL_ID_PREFIX = 'apr';

/** The prefix of the id of a message the bridge writes itself: the one the continue button sends. */
export const MESSAGE_ID_PREFIX = 'msg';

/** The policy's own rule for a request that could not be judged. A judge that throws could not judge. */
const UNJUDGED: PolicyRule = 'path-unresolvable';

/** The rules whose denial the owner is told about although nobody was asked. */
const TOLD_TO_OWNER: ReadonlySet<string> = new Set<PolicyRule>(['protected-path', 'escalation-unavailable']);

/** What is always kept across a restart until it is posted. `daily_cap` decides case by case. */
const DURABLE: ReadonlySet<Saying['kind']> = new Set<Saying['kind']>([
  'answer',
  'no_answer',
  'turn_failed',
  'stopped',
  'agent_died',
  'open_failed',
]);

/**
 * What always mentions the owner. `stopped`, `daily_cap` and what a completed turn says decide case
 * by case.
 */
const MENTIONED: ReadonlySet<Saying['kind']> = new Set<Saying['kind']>([
  'approval',
  'approval_reminder',
  'approval_unshowable',
  'turn_failed',
  'agent_died',
  'open_failed',
]);

const CANCELLED: DenyReason = { why: 'cancelled' };

/**
 * `holder[name]`, or undefined when `holder` is nothing a field can be read from or the read
 * fails. What a driver hands over is read through here wherever the types are not to be trusted.
 */
function read<Holder extends object, Name extends keyof Holder>(
  holder: Holder | null | undefined,
  name: Name,
): Holder[Name] | undefined {
  try {
    return typeof holder === 'object' && holder !== null ? holder[name] : undefined;
  } catch {
    return undefined;
  }
}

/** `value` when it is text, otherwise the empty text. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A usable id: text that is not empty. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isMessage(value: unknown): value is OwnerMessage {
  return isId(read(value as OwnerMessage, 'id')) && typeof read(value as OwnerMessage, 'text') === 'string';
}

function isRef(value: unknown): value is MessageRef {
  return isId(read(value as MessageRef, 'channel')) && isId(read(value as MessageRef, 'ts'));
}

function sameRef(one: MessageRef, other: MessageRef): boolean {
  return one.channel === other.channel && one.ts === other.ts;
}

/** A name as a log line may repeat it: one short word of letters, digits and `_ . : -`. */
const NAME = /^[\w.:-]{1,80}$/;

/** What a log line says in place of a value that is no name. */
const NOT_A_NAME = '(not a name)';

/**
 * `value` for a log line. A log names things and never quotes them, and what an agent calls a
 * tool is still the agent's text: only what reads as one short word is repeated.
 */
function named(value: unknown): string {
  return typeof value === 'string' && NAME.test(value) ? value : NOT_A_NAME;
}

/**
 * A wait for a timer: never negative, never non-finite. What is no time at all is no wait, and a
 * time without end is the longest a timer can hold.
 */
function duration(ms: number): number {
  if (typeof ms !== 'number' || !(ms > 0)) return 0;
  return Math.min(ms, Number.MAX_SAFE_INTEGER);
}

/** Milliseconds from `from` to `to`; zero when `to` is not the later one or either is no time. */
function span(from: number | undefined, to: number): number {
  const length = typeof from === 'number' && typeof to === 'number' ? to - from : 0;
  return Number.isFinite(length) && length > 0 ? length : 0;
}

/** `value` when it is a whole number of at least zero, otherwise zero. */
function wholeCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Whether two objects hold the same values under the same names. */
function sameFields(one: object, other: object): boolean {
  const names = Object.keys(one);
  if (names.length !== Object.keys(other).length) return false;
  const left = one as Record<string, unknown>;
  const right = other as Record<string, unknown>;
  return names.every((name) => Object.hasOwn(right, name) && Object.is(left[name], right[name]));
}

// ----------------------------------------------------------------------------- one reduce

/**
 * What one `reduce` builds its answer in: a copy of the state and of its record, and the effects
 * so far. The copies are shallow. A rule sets fields of the two and replaces what they hold (a
 * list, the turn, an approval); nothing reached through them is changed in place, so the state
 * that was passed in stays as it was.
 */
type Draft = { state: SessionState; effects: SessionEffect[]; readonly ctx: SessionContext };

/*
 * Effects are in the order of the sentences of their rule. Where the rules name no order, this
 * one holds everywhere:
 *
 * - The log line of a `permit` follows it directly.
 * - Entering `queued`: `slot_request`, then the activity message.
 * - A turn the agent starts by itself: the `turn` timer, the `tick` timer, the activity message.
 * - Where a rule leaves `queued` or `opening` and does not name the end of the activity message,
 *   that end comes after the effects the rule names.
 * - `agent_ended`: the decisions, the end of the turn, the timers (`idle`, `turn`, `tick`), what
 *   is said, `slot_release`, and for a session that goes on `slot_request` and the activity
 *   message.
 * - `set_mode`: `agent_set_mode`, the control card, the activity message, the decisions of the
 *   approvals that were judged again, `mode_changed`.
 */

/*
 * Where the rules at the top leave a choice, this is how they are read. Each reading is said
 * again where it is carried out.
 *
 * - `record.activeAt` is set by every input of the owner, also one that changes nothing else; a
 *   `stop` is the owner's when its reason is `owner`.
 * - `usage` is counted in every stage, and logged like any event where the session has no agent.
 * - `retract` takes a waiting message that carries `directives` for the one the session began
 *   with, wherever it stands in `waiting`.
 */

function startTimer(d: Draft, name: TimerName, ms: number): void {
  d.effects.push({ type: 'timer', name, ms: duration(ms) });
}

function stopTimer(d: Draft, name: TimerName): void {
  d.effects.push({ type: 'timer', name, ms: null });
}

function note(
  d: Draft,
  level: 'info' | 'warn' | 'error',
  message: string,
  fields: Record<string, string | number | boolean>,
): void {
  d.effects.push({ type: 'log', level, message, fields });
}

function say(
  d: Draft,
  what: Saying,
  how: { durable?: boolean; mention?: boolean; slot?: PostSlot } = {},
): void {
  d.effects.push({
    type: 'say',
    what,
    durable: how.durable ?? DURABLE.has(what.kind),
    mention: how.mention ?? MENTIONED.has(what.kind),
    ...(how.slot === undefined ? {} : { slot: how.slot }),
  });
}

/** An input of the owner, or the end of a turn: the session was active just now. */
function touch(d: Draft): void {
  if (Number.isFinite(d.ctx.now)) d.state.record.activeAt = d.ctx.now;
}

// ----------------------------------------------------------------------------- the activity message

/** Show the activity message, or draw it again, as the state is when this `reduce` returns. */
function showActivity(d: Draft): void {
  d.effects.push({ type: 'activity' });
  d.state.activity = true;
}

type ActivityEnd = { finished: FinishedView } | { ended: 'cancelled' | 'interrupted' | 'failed' };

/** Finish the activity message: its last state, the `tick` timer stopped, its place forgotten. */
function finishActivity(d: Draft, how: ActivityEnd): void {
  d.effects.push({ type: 'activity_done', ...how });
  stopTimer(d, 'tick');
  d.state.activity = false;
  delete d.state.record.activityTs;
}

/** How the wait in `queued` or `opening` ended when a stop ended it: only the owner cancels. */
function endedBy(reason: StopReason): 'cancelled' | 'interrupted' {
  return reason === 'owner' ? 'cancelled' : 'interrupted';
}

// ----------------------------------------------------------------------------- turns

/**
 * Hand over: every waiting message goes to the agent, in order, and a turn begins with that,
 * before the agent reports anything.
 */
function handOver(d: Draft): void {
  const s = d.state;
  for (const message of s.record.waiting) d.effects.push({ type: 'agent_send', message });
  s.record.waiting = [];
  s.turn = startTurn(d.ctx.now);
  s.stage = 'running';
  showActivity(d);
  startTimer(d, 'turn', d.ctx.limits.turnTimeoutMs);
  startTimer(d, 'tick', TICK_MS);
}

/** A turn begins that the bridge did not start: the agent took up input it was holding. */
function turnBegins(d: Draft): void {
  const s = d.state;
  s.turn = startTurn(d.ctx.now);
  s.stage = 'running';
  startTimer(d, 'turn', d.ctx.limits.turnTimeoutMs);
  startTimer(d, 'tick', TICK_MS);
  showActivity(d);
}

/** The same in `idle`, where the `idle` timer is running. */
function turnBeginsInIdle(d: Draft): void {
  stopTimer(d, 'idle');
  turnBegins(d);
}

/** The turn in progress ends as `outcome`: the activity message is finished with its numbers. */
function endTurn(d: Draft, outcome: TurnOutcome): TurnResult | undefined {
  const turn = d.state.turn;
  if (turn === undefined) return undefined;
  const result = finishTurn(turn, outcome, d.ctx.now);
  finishActivity(d, { finished: result.finished });
  delete d.state.turn;
  return result;
}

// ----------------------------------------------------------------------------- waiting messages and the slot

function keep(d: Draft, message: OwnerMessage): void {
  d.state.record.waiting = [...d.state.record.waiting, message];
}

function dropWaiting(d: Draft): void {
  if (d.state.record.waiting.length > 0) d.state.record.waiting = [];
}

/** Ask for a slot: stage `queued`, with the activity message that shows the wait. */
function queueUp(d: Draft): void {
  const s = d.state;
  d.effects.push({ type: 'slot_request' });
  s.stage = 'queued';
  s.slot = 'requested';
  s.since = d.ctx.now;
  delete s.queuePosition;
  showActivity(d);
}

/** The session has neither an agent nor a slot any more: what a wait, a stop or the agent left behind goes. */
function rest(d: Draft, stage: 'dormant' | 'failed'): void {
  const s = d.state;
  s.stage = stage;
  s.agent = 'none';
  s.slot = 'none';
  delete s.since;
  delete s.queuePosition;
  delete s.stopping;
  delete s.died;
  delete s.forgotten;
  delete s.capped;
}

/** Close the agent without interrupting anything: stage `closing` until it has ended. */
function closeAgent(d: Draft): void {
  const s = d.state;
  d.effects.push({ type: 'agent_close' });
  s.stage = 'closing';
  s.agent = 'closing';
  delete s.since;
}

// ----------------------------------------------------------------------------- the daily cap

/**
 * Whether the tokens of the day are used up. A count or a cap that is no number counts as used
 * up: the cap guards against a runaway bill, and a guard that cannot be read does not open.
 */
function capUsedUp(ctx: SessionContext): boolean {
  return !(ctx.tokensToday < ctx.limits.dailyTokenCap);
}

/**
 * Say that the tokens of the day are used up, and how many messages wait in the session. They
 * are counted as they wait when this is called: call it once the input has done with them.
 * @param unasked The owner did nothing just now: a task that was queued did not start. The owner
 *   may not be watching, so the word is kept across a restart and mentions the owner.
 */
function sayCap(d: Draft, unasked: boolean = false): void {
  say(
    d,
    {
      kind: 'daily_cap',
      usedTokens: d.ctx.tokensToday,
      capTokens: d.ctx.limits.dailyTokenCap,
      kept: d.state.record.waiting.length,
    },
    { durable: unasked, mention: unasked },
  );
}

/**
 * The waiting messages start a turn, in `idle` or in `dormant`: at once where the agent is open,
 * and after a slot was granted where it is not. Only on a day whose cap is not used up.
 */
function start(d: Draft): void {
  if (d.state.stage === 'idle') {
    handOver(d);
    stopTimer(d, 'idle');
  } else {
    queueUp(d);
  }
}

/**
 * The cap of the day closes the agent: it would stay open for messages it is not handed. They
 * stay, and they stay behind when the agent has ended: see `capped`.
 */
function closeForCap(d: Draft): void {
  closeAgent(d);
  d.state.capped = true;
}

/**
 * Whether the cap that closes the agent is still used up. What waits then stays behind when the
 * agent has ended, so whoever adds to it or asks to continue is told about the cap, as in a
 * session at rest. Once the cap is no longer used up, the session goes on by itself again.
 */
function capStillCloses(d: Draft): boolean {
  const s = d.state;
  if (s.capped !== true) return false;
  if (capUsedUp(d.ctx)) return true;
  delete s.capped;
  return false;
}

// ----------------------------------------------------------------------------- permits and approvals

/** The mode requests are judged under at this moment: `ask` wherever automatic mode is not available. */
function modeNow(d: Draft): Mode {
  return d.ctx.autoAvailable === true && d.state.record.mode === 'auto' ? 'auto' : 'ask';
}

/**
 * The policy's verdict. Only `allow` allows and only `ask` asks: any other answer is a denial,
 * and so is a judge that throws.
 */
function judge(d: Draft, mode: Mode, request: PermissionRequest): Decision {
  try {
    const decision = d.ctx.judge(mode, request);
    const verdict = read(decision, 'verdict');
    const rule = read(decision, 'rule');
    return {
      verdict: verdict === 'allow' || verdict === 'ask' ? verdict : 'deny',
      rule: typeof rule === 'string' ? rule : UNJUDGED,
    };
  } catch {
    return { verdict: 'deny', rule: UNJUDGED };
  }
}

/** Answer a `decide` call, and log the answer with what decided it. */
function permit(
  d: Draft,
  request: PermissionRequest,
  answer: { callId: string; decision: PermissionDecision; subjectHash?: string },
  by: Record<string, string>,
): void {
  d.effects.push({
    type: 'permit',
    callId: answer.callId,
    decision: answer.decision,
    ...(answer.subjectHash === undefined ? {} : { subjectHash: answer.subjectHash }),
  });
  note(d, 'info', 'permit', {
    callId: named(answer.callId),
    tool: named(read(request, 'tool')),
    kind: named(read(request, 'kind')),
    answer: answer.decision.allow ? 'allow' : 'deny',
    ...by,
  });
}

/** Deny a request that never became an approval. */
function refuse(
  d: Draft,
  callId: string,
  request: PermissionRequest,
  reason: DenyReason,
  by: Record<string, string>,
): void {
  permit(d, request, { callId, decision: { allow: false, message: denyMessage(reason) } }, by);
}

/** How an open approval ends. */
type Outcome = {
  state: Exclude<ApprovalState, 'pending'>;
  /** Why it is denied, for the words the agent is given. */
  reason?: DenyReason;
  /** The policy rule that decided, when the policy did and not the owner. */
  rule?: PolicyRule;
  /** A message to replace besides the recorded card: the one that was clicked. */
  also?: MessageRef;
  /** The card will never be posted, so no `posted` has an outcome to apply. */
  unshowable?: boolean;
};

/**
 * Decide an open approval. Whatever decides it, this is all of it, in this order: the decided
 * record is stored, the agent is answered, the timers of the approval are stopped, and its card
 * is replaced (later, by `posted`, when the card is still on its way).
 */
function decideApproval(d: Draft, open: OpenApproval, how: Outcome): void {
  const s = d.state;
  const decided = decide(open, how.state, d.ctx.now, how.reason);
  // A decision of the policy is recorded with its rule, which `decide` is not told.
  const record =
    how.rule === undefined ? decided.record : resolved(open.record, how.state, d.ctx.now, how.rule);
  const state = record.state === 'pending' ? 'cancelled' : record.state;
  const rule = how.rule === undefined ? {} : { rule: how.rule };
  s.approvals = s.approvals.filter((other) => other !== open);
  d.effects.push({ type: 'put_approval', record });
  permit(d, open.request, decided, {
    approvalId: named(record.id),
    state,
    ...(how.rule === undefined ? {} : { rule: named(how.rule) }),
  });
  stopTimer(d, `remind:${record.id}`);
  stopTimer(d, `expire:${record.id}`);
  const card = record.message;
  const refs = card === undefined ? [] : [card];
  if (how.also !== undefined && !refs.some((ref) => sameRef(ref, how.also as MessageRef)))
    refs.push(how.also);
  if (refs.length > 0) {
    d.effects.push({ type: 'approval_outcome', refs, state, summary: record.summary, ...rule });
  }
  if (card === undefined && how.unshowable !== true) {
    s.decidedEarly = [...s.decidedEarly, { id: record.id, state, ...rule, record }];
  }
}

/**
 * No approval stays open and the turn goes on: the wait is over.
 *
 * The activity message is drawn again, because it would go on saying that the turn waits for an
 * approval until the agent's next event, which a long command does not send before it ends. The
 * `tick` is started, because one that fired during the wait started no next one.
 */
function waitOver(d: Draft): void {
  const s = d.state;
  if (s.stage !== 'waiting_approval' || s.approvals.length > 0 || s.turn === undefined) return;
  s.stage = 'running';
  s.turn = endWait(s.turn, d.ctx.now);
  startTimer(d, 'turn', duration(d.ctx.limits.turnTimeoutMs) - workedMs(s.turn, d.ctx.now));
  showActivity(d);
  startTimer(d, 'tick', TICK_MS);
}

/** Every open approval is decided `cancelled`: the turn or the agent they belong to is ending. */
function cancelApprovals(d: Draft): void {
  for (const open of d.state.approvals) decideApproval(d, open, { state: 'cancelled', reason: CANCELLED });
  if (d.state.turn !== undefined) d.state.turn = endWait(d.state.turn, d.ctx.now);
}

// ----------------------------------------------------------------------------- stop

/**
 * What a stop says once it is done. Nothing in a thread that is gone, and nothing for a shutdown
 * that cut no turn and leaves no message behind.
 * @param behind Whether the waiting messages stay behind until the owner acts. Their number is
 *   named only then: where the session goes on with them by itself, it is zero.
 */
function sayStopped(d: Draft, reason: StopReason, cutTurn: boolean, behind: boolean): void {
  const waiting = d.state.record.waiting.length;
  if (reason === 'thread_gone') return;
  if (reason === 'shutdown' && !cutTurn && waiting === 0) return;
  say(d, { kind: 'stopped', reason, undelivered: behind ? waiting : 0 }, { mention: reason !== 'owner' });
}

/**
 * The reason of a stop that is under way gives way only to a shutdown and to the thread being
 * gone. A thread that is gone stays gone: nothing can be said in it, whatever comes after.
 */
function replaceReason(d: Draft, reason: StopReason): void {
  const s = d.state;
  if (reason !== 'shutdown' && reason !== 'thread_gone') return;
  if (s.stopping?.reason === reason || s.stopping?.reason === 'thread_gone') return;
  s.stopping = { reason, cutTurn: s.stopping?.cutTurn ?? false };
}

/** What a stop does, stage by stage. */
function stopByStage(d: Draft, reason: StopReason): void {
  const s = d.state;
  // Only the owner, and a thread that is gone, take back what the owner sent.
  const drops = reason === 'owner' || reason === 'thread_gone';
  switch (s.stage) {
    case 'queued':
      d.effects.push({ type: 'slot_release' });
      finishActivity(d, { ended: endedBy(reason) });
      rest(d, 'dormant');
      if (drops) dropWaiting(d);
      sayStopped(d, reason, false, true);
      return;
    case 'opening':
      if (s.stopping === undefined) s.stopping = { reason, cutTurn: false };
      else replaceReason(d, reason);
      if (drops) dropWaiting(d);
      return;
    case 'running':
    case 'waiting_approval':
      cancelApprovals(d);
      s.stopping = { reason, cutTurn: true };
      d.effects.push({ type: 'agent_stop' });
      stopTimer(d, 'turn');
      s.stage = 'closing';
      s.agent = 'closing';
      showActivity(d);
      return;
    case 'idle':
      if (reason === 'owner') {
        say(d, { kind: 'nothing_running' });
      } else if (reason === 'shutdown' || reason === 'thread_gone') {
        s.stopping = { reason, cutTurn: false };
        closeAgent(d);
      }
      return;
    case 'closing':
      // A stop of the owner that finds the agent closing for another reason (it was idle, it was
      // evicted, it died, the cap of the day) is a stop request like any other: it is remembered,
      // so that the owner is answered when the agent has ended and what it takes back is not
      // dropped without a word.
      if (s.stopping === undefined && reason === 'owner') s.stopping = { reason, cutTurn: false };
      else replaceReason(d, reason);
      if (drops) dropWaiting(d);
      return;
    case 'dormant':
    case 'failed':
      if (drops) dropWaiting(d);
      if (reason === 'owner') say(d, { kind: 'nothing_running' });
      return;
  }
}

/** `stop`, and everything that goes on "as stop": the turn limit, an expired approval, a thread that is gone. */
function stop(d: Draft, reason: StopReason): void {
  stopByStage(d, reason);
  // No card is replaced in a thread that is gone: the outcomes kept for cards on their way go with it.
  if (reason === 'thread_gone' && d.state.decidedEarly.length > 0) d.state.decidedEarly = [];
}

// ----------------------------------------------------------------------------- the mode

type ControlDrawn = NonNullable<SessionState['controlDrawn']>;

/** What the control card would be drawn with now. */
function controlNow(s: SessionState): ControlDrawn {
  return { mode: s.record.mode, ...(s.modeApplies === undefined ? {} : { applies: s.modeApplies }) };
}

/** Whether the control card, drawn with `drawn`, shows what it would show now. Only `next_turn` is shown. */
function showsNow(s: SessionState, drawn: ControlDrawn | undefined): boolean {
  if (drawn === undefined) return false;
  return drawn.mode === s.record.mode && (drawn.applies === 'next_turn') === (s.modeApplies === 'next_turn');
}

/** Draw the control card again where it is. A card whose place is not known yet is drawn again by `posted`. */
function redrawControl(d: Draft): void {
  const s = d.state;
  if (s.record.controlTs === undefined) return;
  d.effects.push({ type: 'redraw_control' });
  s.controlDrawn = controlNow(s);
}

/**
 * `set_mode`, the switch that the approve-and-automatic button asks for, and the way back to `ask`
 * where the start of a task is taken back.
 */
function setMode(d: Draft, mode: Mode, announce: boolean): void {
  const s = d.state;
  if (mode !== 'ask' && mode !== 'auto') return;
  if (mode === 'auto' && d.ctx.autoAvailable !== true) {
    say(d, { kind: 'auto_unavailable' });
    return;
  }
  if (s.record.mode === mode) {
    if (announce) say(d, { kind: 'mode_is', mode });
    return;
  }
  s.record.mode = mode;
  // The agent has said nothing yet about when this mode takes effect.
  delete s.modeApplies;
  if (s.agent === 'open') d.effects.push({ type: 'agent_set_mode', mode });
  redrawControl(d);
  if (s.activity) showActivity(d);
  if (mode === 'auto') {
    for (const open of s.approvals) {
      const { verdict, rule } = judge(d, 'auto', open.request);
      if (verdict === 'allow') decideApproval(d, open, { state: 'allowed', rule });
      else if (verdict === 'deny')
        decideApproval(d, open, { state: 'denied', reason: { why: 'policy', rule }, rule });
    }
    waitOver(d);
  }
  if (announce) say(d, { kind: 'mode_changed', mode });
}

// ----------------------------------------------------------------------------- the rules, input by input

function onBegin(d: Draft, message: OwnerMessage): void {
  const s = d.state;
  switch (s.stage) {
    case 'dormant':
      say(d, { kind: 'control' }, { slot: 'control' });
      s.controlDrawn = controlNow(s);
      onMessage(d, message);
      return;
    case 'queued':
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'failed':
      // Not a new session. What the owner wrote is not dropped for that: it is a reply like any other.
      note(d, 'warn', 'a first message for a session that has begun', { stage: s.stage });
      onMessage(d, message);
      return;
  }
}

function onMessage(d: Draft, message: OwnerMessage): void {
  const s = d.state;
  switch (s.stage) {
    case 'waiting_approval': {
      // Not handed to the agent, which waits for an answer to its request: the reply is that answer.
      for (const [place, open] of s.approvals.entries()) {
        const reason: DenyReason =
          place === 0 ? { why: 'answered', text: message.text } : { why: 'answered_elsewhere' };
        decideApproval(d, open, { state: 'superseded', reason });
      }
      waitOver(d);
      return;
    }
    case 'running':
      d.effects.push({ type: 'agent_send', message });
      return;
    case 'idle':
    case 'dormant':
      keep(d, message);
      if (!capUsedUp(d.ctx)) {
        start(d);
        return;
      }
      // No turn on such a day, and no message dropped for it: it waits, and the owner is told.
      sayCap(d);
      if (s.stage === 'idle') closeForCap(d);
      return;
    case 'queued':
    case 'opening':
      keep(d, message);
      return;
    case 'closing':
      keep(d, message);
      if (capStillCloses(d)) sayCap(d);
      return;
    case 'failed':
      keep(d, message);
      say(d, { kind: 'cannot_continue', undelivered: s.record.waiting.length });
      return;
  }
}

/**
 * What the continue button sends, as a message with an id of its own.
 * @throws when `ctx.newId` gives no usable id: a message without one could not be told from
 *   another, by the agent or by a retraction. `reduce` then changes nothing and logs it.
 */
function continueMessage(d: Draft): OwnerMessage {
  const id = d.ctx.newId(MESSAGE_ID_PREFIX);
  if (!isId(id)) throw new TypeError('the continue message got no id');
  return { id, text: CONTINUE_TEXT };
}

function onResume(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'idle':
    case 'dormant':
      // The button brings no message of the owner: on a day whose cap is used up nothing is kept for it.
      if (capUsedUp(d.ctx)) {
        sayCap(d);
        return;
      }
      // Messages that are already waiting are what continues, and nothing is added.
      if (s.record.waiting.length === 0) keep(d, continueMessage(d));
      start(d);
      return;
    case 'closing':
      if (capStillCloses(d)) sayCap(d);
      else if (s.record.waiting.length === 0) keep(d, continueMessage(d));
      return;
    case 'failed':
      say(d, { kind: 'cannot_continue', undelivered: s.record.waiting.length });
      return;
    case 'queued':
    case 'opening':
    case 'running':
    case 'waiting_approval':
      return;
  }
}

function onFresh(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'idle':
      delete s.record.agentSessionId;
      // The agent is closing from here on: a `session` event that is still to come must not bring the id back.
      s.forgotten = true;
      closeAgent(d);
      say(d, { kind: 'fresh_start' });
      return;
    case 'dormant':
      delete s.record.agentSessionId;
      say(d, { kind: 'fresh_start' });
      return;
    case 'failed':
      delete s.record.agentSessionId;
      if (s.record.waiting.length > 0) {
        queueUp(d);
      } else {
        s.stage = 'dormant';
        say(d, { kind: 'fresh_start' });
      }
      return;
    case 'closing':
      delete s.record.agentSessionId;
      s.forgotten = true;
      return;
    case 'queued':
    case 'opening':
    case 'running':
    case 'waiting_approval':
      say(d, { kind: 'busy' });
      return;
  }
}

function onRetract(d: Draft, messageId: string): void {
  const s = d.state;
  const taken = s.record.waiting.filter((message) => message.id === messageId);
  if (taken.length === 0) return;
  const others = s.record.waiting.filter((message) => message.id !== messageId);
  // Only the message a session began with carries `directives`, so a waiting message that does
  // is taken for it, wherever it stands. Taking it back takes the start of the task back: what
  // waits with it was sent to go on with that task, and goes with it.
  const began = taken.some((message) => message.directives !== undefined);
  s.record.waiting = began ? [] : others;
  say(d, { kind: 'retracted', dropped: began ? others.length : 0 });
  switch (s.stage) {
    case 'queued':
      if (s.record.waiting.length > 0) break;
      d.effects.push({ type: 'slot_release' });
      finishActivity(d, { ended: 'cancelled' });
      rest(d, 'dormant');
      break;
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      break;
  }
  // The mode was chosen for the task that was taken back, by its first message or by a switch since.
  if (began) setMode(d, 'ask', false);
}

function onSlotGranted(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'queued': {
      const resume = s.record.agentSessionId;
      s.stage = 'opening';
      s.slot = 'held';
      s.agent = 'opening';
      s.since = d.ctx.now;
      delete s.queuePosition;
      // What the owner was told about the agent before this one says nothing about this one.
      delete s.resendTold;
      d.effects.push({ type: 'agent_open', ...(resume === undefined ? {} : { resume }) });
      showActivity(d);
      return;
    }
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      d.effects.push({ type: 'slot_release' });
      return;
  }
}

function onSlotWaiting(d: Draft, position: number): void {
  const s = d.state;
  switch (s.stage) {
    case 'queued':
      if (typeof position === 'number' && Number.isFinite(position)) s.queuePosition = position;
      else delete s.queuePosition;
      showActivity(d);
      return;
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onOpened(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'opening': {
      if (s.stopping !== undefined) {
        closeAgent(d);
        finishActivity(d, { ended: endedBy(s.stopping.reason) });
        return;
      }
      if (s.record.waiting.length > 0 && capUsedUp(d.ctx)) {
        // Nobody asked just now: the task was queued, and the owner may long have looked away.
        sayCap(d, true);
        closeForCap(d);
        // Not `interrupted`: `render.ts` words that as a turn cut by a restart of the bridge.
        finishActivity(d, { ended: 'cancelled' });
        return;
      }
      s.agent = 'open';
      delete s.since;
      // The mode may have been switched while the agent was opening, and the agent was opened with
      // the one before. It is told the mode also where no turn follows at once: the next turn then
      // begins with a plain hand-over, which says nothing about the mode.
      d.effects.push({ type: 'agent_set_mode', mode: modeNow(d) });
      if (s.record.waiting.length === 0) {
        // Only the owner empties the list of a session that is opening, by taking messages back.
        s.stage = 'idle';
        finishActivity(d, { ended: 'cancelled' });
        startTimer(d, 'idle', d.ctx.limits.idleCloseMs);
        return;
      }
      handOver(d);
      return;
    }
    case 'queued':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      note(d, 'warn', 'an agent opened that the session was not opening', { stage: s.stage });
      return;
  }
}

function onOpenFailed(d: Draft, message: string): void {
  const s = d.state;
  switch (s.stage) {
    case 'opening': {
      const stopping = s.stopping;
      // The activity message ends the way the owner is told: a start that was stopped was stopped.
      finishActivity(d, { ended: stopping === undefined ? 'failed' : endedBy(stopping.reason) });
      d.effects.push({ type: 'slot_release' });
      rest(d, 'dormant');
      if (stopping === undefined) {
        say(d, { kind: 'open_failed', message, undelivered: s.record.waiting.length });
      } else {
        sayStopped(d, stopping.reason, stopping.cutTurn, true);
      }
      return;
    }
    case 'queued':
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      note(d, 'warn', 'an agent failed to open that the session was not opening', { stage: s.stage });
      return;
  }
}

// ----------------------------------------------------------------------------- events of the agent

function onSessionEvent(d: Draft, agentSessionId: string): void {
  const s = d.state;
  if (!isId(agentSessionId)) return;
  switch (s.stage) {
    case 'running':
    case 'waiting_approval':
    case 'idle':
      s.record.agentSessionId = agentSessionId;
      return;
    case 'closing':
      if (s.forgotten !== true) s.record.agentSessionId = agentSessionId;
      return;
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onTurnStart(d: Draft): void {
  switch (d.state.stage) {
    case 'idle':
      turnBeginsInIdle(d);
      return;
    case 'running':
    case 'waiting_approval':
    case 'closing':
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
  }
}

/** A `text` or a `step`: what the turn in progress did. `applied` is the turn with it. */
function onProgress(d: Draft, applied: (turn: TurnState) => TurnState): void {
  const s = d.state;
  switch (s.stage) {
    case 'idle':
      turnBeginsInIdle(d);
      if (s.turn !== undefined) s.turn = applied(s.turn);
      return;
    case 'running':
    case 'waiting_approval':
    case 'closing':
      if (s.turn === undefined) return;
      s.turn = applied(s.turn);
      showActivity(d);
      return;
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
  }
}

type UsageEvent = Extract<AgentEvent, { type: 'usage' }>;

/** What the agent used counts in every stage: for the turn when there is one, the record and the day. */
function onUsage(d: Draft, usage: UsageEvent): void {
  const s = d.state;
  // The counts of this report alone, read the way a turn reads them.
  const used = applyUsage(startTurn(d.ctx.now), usage);
  if (s.turn !== undefined) s.turn = applyUsage(s.turn, usage);
  const record = s.record;
  record.inputTokens = Math.min(Number.MAX_SAFE_INTEGER, wholeCount(record.inputTokens) + used.inputTokens);
  record.outputTokens = Math.min(
    Number.MAX_SAFE_INTEGER,
    wholeCount(record.outputTokens) + used.outputTokens,
  );
  const cost = typeof record.costUsd === 'number' && record.costUsd > 0 ? record.costUsd : 0;
  record.costUsd = Math.min(Number.MAX_VALUE, cost + (used.costUsd ?? 0));
  d.effects.push({ type: 'usage', tokens: weightedTokens(usage) });
}

type TurnEndEvent = Extract<AgentEvent, { type: 'turn_end' }>;

const ERROR_CLASSES: Readonly<Record<ErrorClass, true>> = {
  credentials: true,
  throttled: true,
  server: true,
  network: true,
  limit: true,
  interrupted: true,
  unknown: true,
};

/** Why a turn did not complete: the error's class, and without one what the outcome says. */
function failureOf(event: TurnEndEvent): { errorClass: ErrorClass; message: string } {
  const error = read(event, 'error');
  const named = read(error, 'class');
  const message = textOf(read(error, 'message'));
  if (typeof named === 'string' && Object.hasOwn(ERROR_CLASSES, named)) return { errorClass: named, message };
  const outcome = read(event, 'outcome');
  if (outcome === 'interrupted' || outcome === 'limit') return { errorClass: outcome, message };
  return { errorClass: 'unknown', message };
}

/** What a turn that completed says: its answer, or that it wrote none. A long turn mentions the owner. */
function sayAnswer(d: Draft, result: TurnResult, always: boolean): void {
  const mention = result.finished.durationMs >= d.ctx.limits.mentionAfterMs;
  if (result.answer !== undefined) {
    say(d, { kind: 'answer', text: result.answer, dropped: result.dropped }, { mention });
  } else if (always) {
    say(d, { kind: 'no_answer' }, { mention });
  }
}

function onTurnEnd(d: Draft, event: TurnEndEvent): void {
  const s = d.state;
  const stage = s.stage;
  switch (stage) {
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
      break;
  }
  touch(d);
  if (s.turn === undefined) {
    // Nothing ends. In `idle` the event can still announce the turn that follows it.
    if (stage === 'idle' && event.more === true) turnBeginsInIdle(d);
    return;
  }
  const outcome = read(event, 'outcome') as TurnOutcome;
  cancelApprovals(d);
  const result = endTurn(d, outcome);
  stopTimer(d, 'turn');
  if (result === undefined) return;
  if (stage === 'closing') {
    // The agent is being closed: a turn that completed all the same still says its answer.
    if (outcome === 'completed') sayAnswer(d, result, false);
    return;
  }
  if (outcome === 'completed') sayAnswer(d, result, true);
  else say(d, { kind: 'turn_failed', ...failureOf(event) });
  if (event.more === true) {
    turnBegins(d);
  } else {
    s.stage = 'idle';
    startTimer(d, 'idle', d.ctx.limits.idleCloseMs);
  }
}

type FatalEvent = Extract<AgentEvent, { type: 'fatal' }>;

function onFatal(d: Draft, event: FatalEvent): void {
  const s = d.state;
  switch (s.stage) {
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
      cancelApprovals(d);
      endTurn(d, 'failed');
      // A session that is being stopped is told that it stopped, not that the agent died of it.
      if (s.stopping === undefined && s.died === undefined) {
        const lost = read(event, 'resumable') === false && s.record.agentSessionId !== undefined;
        s.died = { message: textOf(read(event, 'message')), lost };
      }
      // Nothing is said yet: the buttons would not work before the agent has ended.
      s.stage = 'closing';
      s.agent = 'closing';
      return;
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onAgent(d: Draft, event: AgentEvent): void {
  const s = d.state;
  const type = read(event, 'type');
  switch (s.stage) {
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      // No agent is open, so no event is expected. Tokens were used all the same.
      if (type === 'usage') onUsage(d, event as UsageEvent);
      note(d, 'warn', 'an event of an agent the session does not have', {
        event: named(type),
        stage: s.stage,
      });
      return;
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
      break;
  }
  switch (event.type) {
    case 'session':
      onSessionEvent(d, event.agentSessionId);
      return;
    case 'turn_start':
      onTurnStart(d);
      return;
    case 'text':
      onProgress(d, (turn) => applyText(turn, event.text));
      return;
    case 'step':
      onProgress(d, (turn) => applyStep(turn, event));
      return;
    case 'usage':
      onUsage(d, event);
      return;
    case 'turn_end':
      onTurnEnd(d, event);
      return;
    case 'fatal':
      onFatal(d, event);
      return;
    default:
      note(d, 'warn', 'an event of the agent that is none of the known ones', {
        event: named(type),
        stage: s.stage,
      });
  }
}

function onAgentEnded(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      note(d, 'warn', 'the end of an agent the session does not have', { stage: s.stage });
      return;
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
      break;
  }
  cancelApprovals(d);
  // Every timer of the session is stopped once: the end of a turn has stopped the `tick`.
  const cut = endTurn(d, 'interrupted');
  stopTimer(d, 'idle');
  stopTimer(d, 'turn');
  if (cut === undefined) stopTimer(d, 'tick');
  // The groups of an agent and the time they were read are stored together and go together.
  if (s.record.processGroups.length > 0) s.record.processGroups = [];
  delete s.record.processGroupsAt;

  const { stopping, died } = s;
  const gone = stopping?.reason === 'thread_gone';
  if (gone) dropWaiting(d);
  // Nothing is opened again without the owner after a shutdown, in a thread that is gone, after
  // the agent died, and on a day whose cap closed the agent: the waiting messages stay behind.
  const behind = died !== undefined || s.capped === true || gone || stopping?.reason === 'shutdown';

  // One thing is said. An agent that died is only remembered when no stop was under way, so it is
  // what ended the agent whatever stop came afterwards.
  if (gone) {
    // Nobody is there to be told.
  } else if (died !== undefined) {
    say(d, {
      kind: 'agent_died',
      message: died.message,
      lost: died.lost,
      undelivered: s.record.waiting.length,
    });
  } else if (stopping !== undefined) {
    sayStopped(d, stopping.reason, stopping.cutTurn, behind);
  }

  d.effects.push({ type: 'slot_release' });
  rest(d, died?.lost === true ? 'failed' : 'dormant');
  delete s.resendTold;
  if (!behind && s.record.waiting.length > 0) queueUp(d);
}

// ----------------------------------------------------------------------------- permission requests

function onPermission(d: Draft, callId: string, request: PermissionRequest): void {
  const s = d.state;
  switch (s.stage) {
    case 'closing':
      refuse(d, callId, request, CANCELLED, { reason: 'cancelled' });
      return;
    case 'queued':
    case 'opening':
    case 'idle':
    case 'dormant':
    case 'failed':
      // Between turns a request can only come from a command the agent left running: nobody is asked.
      refuse(d, callId, request, { why: 'no_turn' }, { reason: 'no_turn' });
      return;
    case 'running':
    case 'waiting_approval':
      break;
  }
  const requestId = textOf(read(request, 'id'));
  const twin = s.approvals.find((open) => open.record.requestId === requestId);
  if (twin !== undefined) {
    refuse(
      d,
      callId,
      request,
      { why: 'duplicate' },
      { reason: 'duplicate', approvalId: named(twin.record.id) },
    );
    return;
  }
  const mode = modeNow(d);
  const { verdict, rule } = judge(d, mode, request);
  if (verdict === 'allow') {
    permit(d, request, { callId, decision: { allow: true } }, { rule: named(rule) });
    return;
  }
  if (verdict === 'deny') {
    refuse(d, callId, request, { why: 'policy', rule }, { rule: named(rule) });
    if (TOLD_TO_OWNER.has(rule) && s.turn !== undefined && !wasTold(s.turn, rule)) {
      s.turn = markTold(s.turn, rule);
      say(d, { kind: 'policy_denied', rule, tool: textOf(read(request, 'tool')) });
    }
    return;
  }
  const id = d.ctx.newId(APPROVAL_ID_PREFIX);
  if (!isId(id) || s.approvals.some((open) => open.record.id === id)) {
    // Without an id of its own the approval has no card and no buttons.
    refuse(d, callId, request, { why: 'not_shown' }, { reason: 'not_shown' });
    return;
  }
  const subjectHash = d.ctx.digest(approvalSubject(request));
  const offers = offeredChoices(request, mode, d.ctx.autoAvailable);
  const record = newApproval(id, s.record.id, request, subjectHash, offers, d.ctx.now);
  s.approvals = [...s.approvals, { record, request, callId }];
  d.effects.push({ type: 'put_approval', record });
  say(d, { kind: 'approval', approvalId: id }, { slot: { approval: id } });
  if (s.stage === 'running' && s.turn !== undefined) {
    // The first open approval: the wait for the owner begins.
    stopTimer(d, 'turn');
    s.stage = 'waiting_approval';
    s.turn = beginWait(s.turn, d.ctx.now);
    showActivity(d);
  }
}

function onPermissionVoid(d: Draft, callId: string): void {
  const s = d.state;
  switch (s.stage) {
    case 'waiting_approval': {
      const open = s.approvals.find((approval) => approval.callId === callId);
      if (open === undefined) return;
      decideApproval(d, open, { state: 'cancelled', reason: CANCELLED });
      waitOver(d);
      return;
    }
    case 'queued':
    case 'opening':
    case 'running':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onApprovalClick(d: Draft, approvalId: string, choice: ApprovalChoice, on: MessageRef): void {
  const s = d.state;
  switch (s.stage) {
    case 'waiting_approval': {
      const open = s.approvals.find((approval) => approval.record.id === approvalId);
      if (open === undefined || !open.record.offers.includes(choice)) return;
      const also = isRef(on) ? { channel: on.channel, ts: on.ts } : undefined;
      if (choice === 'deny') {
        decideApproval(d, open, { state: 'denied', reason: { why: 'denied' }, ...(also && { also }) });
        waitOver(d);
        return;
      }
      if (choice !== 'approve' && choice !== 'approve_auto') return;
      // What the owner approves is judged again: the mode, or the files, may not be what they were.
      const { verdict, rule } = judge(d, modeNow(d), open.request);
      if (verdict === 'deny') {
        decideApproval(d, open, {
          state: 'denied',
          reason: { why: 'policy', rule },
          rule,
          ...(also && { also }),
        });
        say(d, { kind: 'policy_denied', rule, tool: textOf(read(open.request, 'tool')) });
      } else {
        decideApproval(d, open, { state: 'approved', ...(also && { also }) });
      }
      waitOver(d);
      if (choice === 'approve_auto') setMode(d, 'auto', false);
      return;
    }
    case 'queued':
    case 'opening':
    case 'running':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

// ----------------------------------------------------------------------------- the runner's inputs

function onModeApplied(d: Draft, when: 'now' | 'next_turn'): void {
  const s = d.state;
  if (when !== 'now' && when !== 'next_turn') return;
  s.modeApplies = when;
  if (!showsNow(s, s.controlDrawn)) redrawControl(d);
}

function onEvict(d: Draft): void {
  switch (d.state.stage) {
    case 'idle':
      closeAgent(d);
      return;
    case 'queued':
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onIdleTimer(d: Draft): void {
  switch (d.state.stage) {
    case 'idle':
      closeAgent(d);
      return;
    case 'queued':
    case 'opening':
    case 'running':
    case 'waiting_approval':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onTurnTimer(d: Draft): void {
  const s = d.state;
  switch (s.stage) {
    case 'running': {
      // A turn in progress, no approval open and no stop requested: that is `running`.
      if (s.turn === undefined) return;
      const limit = duration(d.ctx.limits.turnTimeoutMs);
      const worked = workedMs(s.turn, d.ctx.now);
      if (worked >= limit) stop(d, 'timeout');
      else startTimer(d, 'turn', limit - worked);
      return;
    }
    case 'queued':
    case 'opening':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onTick(d: Draft): void {
  switch (d.state.stage) {
    case 'running':
      showActivity(d);
      startTimer(d, 'tick', TICK_MS);
      return;
    case 'queued':
    case 'opening':
    case 'waiting_approval':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

/** The open approval `id` and how long its card has been posted, when it is open and posted. */
function postedApproval(d: Draft, id: string): { open: OpenApproval; age: number } | undefined {
  const open = d.state.approvals.find((approval) => approval.record.id === id);
  if (open === undefined || open.postedAt === undefined) return undefined;
  return { open, age: span(open.postedAt, d.ctx.now) };
}

function onRemindTimer(d: Draft, approvalId: string): void {
  switch (d.state.stage) {
    case 'waiting_approval': {
      const posted = postedApproval(d, approvalId);
      if (posted === undefined || posted.age >= duration(d.ctx.limits.approvalTtlMs)) return;
      say(d, { kind: 'approval_reminder', approvalId, waitedMs: posted.age });
      return;
    }
    case 'queued':
    case 'opening':
    case 'running':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onExpireTimer(d: Draft, approvalId: string): void {
  switch (d.state.stage) {
    case 'waiting_approval': {
      const posted = postedApproval(d, approvalId);
      if (posted === undefined) return;
      const lifetime = duration(d.ctx.limits.approvalTtlMs);
      if (posted.age < lifetime) {
        startTimer(d, `expire:${approvalId}`, lifetime - posted.age);
        return;
      }
      decideApproval(d, posted.open, { state: 'expired', reason: { why: 'expired' } });
      stop(d, 'approval_expired');
      return;
    }
    case 'queued':
    case 'opening':
    case 'running':
    case 'idle':
    case 'closing':
    case 'dormant':
    case 'failed':
      return;
  }
}

const REMIND = 'remind:';
const EXPIRE = 'expire:';

function onTimer(d: Draft, name: TimerName): void {
  if (name === 'idle') onIdleTimer(d);
  else if (name === 'turn') onTurnTimer(d);
  else if (name === 'tick') onTick(d);
  else if (typeof name !== 'string') return;
  else if (name.startsWith(REMIND)) onRemindTimer(d, name.slice(REMIND.length));
  else if (name.startsWith(EXPIRE)) onExpireTimer(d, name.slice(EXPIRE.length));
}

function onWake(d: Draft, awayMs: number): void {
  const s = d.state;
  const away = span(0, awayMs);
  if (away === 0) return;
  switch (s.stage) {
    case 'running':
    case 'waiting_approval':
    case 'closing':
      // An approval is only open while a turn is in progress, so the turn decides.
      if (s.turn === undefined) return;
      s.turn = addAway(s.turn, away);
      s.approvals = s.approvals.map((open) =>
        open.postedAt === undefined ? open : { ...open, postedAt: open.postedAt + away },
      );
      say(d, { kind: 'offline_gap', awayMs: away });
      return;
    case 'queued':
    case 'opening':
    case 'idle':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onGroups(d: Draft, groups: number[], readAt: number): void {
  const s = d.state;
  switch (s.stage) {
    case 'running':
    case 'waiting_approval':
    case 'idle':
    case 'closing': {
      if (!Array.isArray(groups) || !Number.isFinite(readAt)) return;
      // A group is an integer of at least 2. Anything else is not stored, so that it is never killed.
      const kept = [...new Set(groups.filter((group) => Number.isSafeInteger(group) && group >= 2))];
      const before = s.record.processGroups;
      const same = kept.length === before.length && kept.every((group, place) => group === before[place]);
      if (!same) s.record.processGroups = kept;
      s.record.processGroupsAt = readAt;
      return;
    }
    case 'queued':
    case 'opening':
    case 'dormant':
    case 'failed':
      return;
  }
}

function onPostedControl(d: Draft, ref: MessageRef): void {
  const s = d.state;
  s.record.controlTs = ref.ts;
  // The card is where it is as it was drawn when it was said. What changed since is drawn now.
  if (!showsNow(s, s.controlDrawn)) redrawControl(d);
}

function onPostedActivity(d: Draft, ref: MessageRef): void {
  const s = d.state;
  if (s.activity) s.record.activityTs = ref.ts;
}

function onPostedApproval(d: Draft, approvalId: string, ref: MessageRef): void {
  const s = d.state;
  const open = s.approvals.find((approval) => approval.record.id === approvalId);
  if (open !== undefined) {
    // The reminder and the expiry count from the first time the card was posted.
    if (open.postedAt !== undefined) return;
    const record: ApprovalRecord = { ...open.record, message: ref };
    const posted: OpenApproval = { ...open, record, postedAt: d.ctx.now };
    s.approvals = s.approvals.map((approval) => (approval === open ? posted : approval));
    d.effects.push({ type: 'put_approval', record });
    startTimer(d, `remind:${approvalId}`, d.ctx.limits.approvalReminderMs);
    startTimer(d, `expire:${approvalId}`, d.ctx.limits.approvalTtlMs);
    return;
  }
  const early = s.decidedEarly.find((decided) => decided.id === approvalId);
  if (early === undefined) return;
  // Decided before the card arrived: the card has buttons that decide nothing any more.
  s.decidedEarly = s.decidedEarly.filter((decided) => decided !== early);
  const record: ApprovalRecord = { ...early.record, message: ref };
  d.effects.push({
    type: 'approval_outcome',
    refs: [ref],
    state: early.state,
    summary: record.summary,
    ...(early.rule === undefined ? {} : { rule: early.rule }),
  });
  d.effects.push({ type: 'put_approval', record });
}

function onPostFailedApproval(d: Draft, approvalId: string): void {
  const s = d.state;
  const open = s.approvals.find((approval) => approval.record.id === approvalId);
  if (open === undefined) {
    // Decided before the card could not be posted: there is no card left to replace.
    if (s.decidedEarly.some((decided) => decided.id === approvalId)) {
      s.decidedEarly = s.decidedEarly.filter((decided) => decided.id !== approvalId);
    }
    return;
  }
  decideApproval(d, open, { state: 'cancelled', reason: { why: 'not_shown' }, unshowable: true });
  say(d, { kind: 'approval_unshowable', summary: open.record.summary });
  waitOver(d);
}

function onSendFailed(d: Draft): void {
  const s = d.state;
  if (s.stopping !== undefined || s.resendTold === true) return;
  s.resendTold = true;
  say(d, { kind: 'send_again' });
}

// ----------------------------------------------------------------------------- reduce

function apply(d: Draft, input: SessionInput): void {
  switch (input.type) {
    case 'begin':
      if (!isMessage(input.message)) break;
      touch(d);
      onBegin(d, input.message);
      return;
    case 'message':
      if (!isMessage(input.message)) break;
      touch(d);
      onMessage(d, input.message);
      return;
    case 'retract':
      touch(d);
      onRetract(d, input.messageId);
      return;
    case 'stop':
      // A stop is the owner's when the owner asked for it: a shutdown or a time limit is nobody's activity.
      if (input.reason === 'owner') touch(d);
      stop(d, input.reason);
      return;
    case 'set_mode':
      touch(d);
      setMode(d, input.mode, input.announce === true);
      return;
    case 'approval_click':
      touch(d);
      onApprovalClick(d, input.approvalId, input.choice, input.on);
      return;
    case 'resume':
      touch(d);
      onResume(d);
      return;
    case 'fresh':
      touch(d);
      onFresh(d);
      return;
    case 'slot':
      if (input.granted === true) onSlotGranted(d);
      else onSlotWaiting(d, input.position);
      return;
    case 'evict':
      onEvict(d);
      return;
    case 'timer':
      onTimer(d, input.name);
      return;
    case 'wake':
      onWake(d, input.awayMs);
      return;
    case 'groups':
      onGroups(d, input.groups, input.readAt);
      return;
    case 'opened':
      onOpened(d);
      return;
    case 'open_failed':
      onOpenFailed(d, textOf(input.message));
      return;
    case 'agent':
      if (typeof input.event !== 'object' || input.event === null) break;
      onAgent(d, input.event);
      return;
    case 'agent_ended':
      onAgentEnded(d);
      return;
    case 'permission':
      if (!isId(input.callId)) break;
      onPermission(d, input.callId, input.request);
      return;
    case 'permission_void':
      onPermissionVoid(d, input.callId);
      return;
    case 'send_failed':
      onSendFailed(d);
      return;
    case 'mode_applied':
      onModeApplied(d, input.when);
      return;
    case 'posted': {
      if (!isRef(input.ref)) break;
      const ref = { channel: input.ref.channel, ts: input.ref.ts };
      if (input.slot === 'control') onPostedControl(d, ref);
      else if (input.slot === 'activity') onPostedActivity(d, ref);
      else if (isId(read(input.slot, 'approval'))) onPostedApproval(d, input.slot.approval, ref);
      else break;
      return;
    }
    case 'post_failed':
      if (input.slot === 'control') {
        note(d, 'warn', 'the control card could not be posted', { stage: d.state.stage });
      } else if (isId(read(input.slot, 'approval'))) {
        onPostFailedApproval(d, input.slot.approval);
      } else break;
      return;
    case 'thread_gone':
      stop(d, 'thread_gone');
      return;
  }
  // An input that is none of the above, or whose fields are not what its type says, changes nothing.
  note(d, 'warn', 'an input that is not what its type says', {
    input: named(read(input, 'type')),
    stage: d.state.stage,
  });
}

/** The answer of a `reduce` that went through: the phase follows the stage, and what did not change is what it was. */
function settled(before: SessionState, d: Draft): Reduced {
  const s = d.state;
  s.record.phase = STAGES[s.stage].phase;
  if (sameFields(s.record, before.record)) s.record = before.record;
  return { state: sameFields(s, before) ? before : s, effects: d.effects };
}

/**
 * The answer of a `reduce` that met something it was not written for: the state as it was, and a
 * log line that names the input and the stage. A permission request is denied with it, so that
 * its call is answered whatever went wrong; nothing of it was recorded.
 */
function unchanged(state: SessionState, input: SessionInput, error: unknown): Reduced {
  const effects: SessionEffect[] = [];
  try {
    const type = read(input, 'type');
    effects.push({
      type: 'log',
      level: 'error',
      message: 'an input could not be applied',
      fields: {
        input: named(type),
        stage: named(read(state, 'stage')),
        error: named(read(error as Error, 'name')),
      },
    });
    const callId = read(input as Extract<SessionInput, { type: 'permission' }>, 'callId');
    if (type === 'permission' && isId(callId)) {
      const request = read(input as Extract<SessionInput, { type: 'permission' }>, 'request');
      effects.push({
        type: 'permit',
        callId,
        decision: { allow: false, message: denyMessage({ why: 'not_shown' }) },
      });
      effects.push({
        type: 'log',
        level: 'info',
        message: 'permit',
        fields: {
          callId: named(callId),
          tool: named(read(request, 'tool')),
          kind: named(read(request, 'kind')),
          answer: 'deny',
          reason: 'not_shown',
        },
      });
    }
  } catch {
    // What could not even be named is not named.
  }
  return { state, effects };
}

/**
 * Apply one input. See the rules at the top of this file.
 *
 * Guarantees:
 * - Pure and total: no I/O, no exception for any state, input and context, and neither `state`
 *   nor anything it holds is modified.
 * - `invariantProblem` is undefined for the returned state whenever it was for `state`.
 * - Every `permission` input is answered by exactly one `permit` effect with its `callId`, in this
 *   call or a later one, whatever happens to the session in between, provided `agent_ended`
 *   eventually arrives.
 * - A `permit` allows only when `ctx.judge` returned `allow` for that request under the mode of
 *   that moment, or the owner approved that approval and `ctx.judge` returned `allow` or `ask` at
 *   that moment. `ctx.judge` is never asked under `auto` when `ctx.autoAvailable` is false.
 * - A decision is stored before the agent hears of it: `put_approval` comes before the `permit`.
 * - Text from an agent or a driver leaves only inside a `Saying`, a `FinishedView` or a turn's
 *   state, never inside a `log` effect.
 * - A `timer` effect never carries a negative or non-finite `ms`.
 */
export function reduce(state: SessionState, input: SessionInput, ctx: SessionContext): Reduced {
  try {
    const draft: Draft = { state: { ...state, record: { ...state.record } }, effects: [], ctx };
    apply(draft, input);
    return settled(state, draft);
  } catch (error) {
    return unchanged(state, input, error);
  }
}
