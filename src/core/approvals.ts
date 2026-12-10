/**
 * Approvals: the record of a request the owner must decide, the check of a click on its buttons,
 * and what a decision consists of.
 *
 * An approval ties together the request the agent made, the card the owner is shown, and the
 * buttons on that card. A button carries nothing but the id of the approval, which is random and
 * unguessable. A click counts only when the approval is still open, the click comes from a
 * message in the thread of the approval's session, and the button is one this approval offers.
 * Whether the click came from the owner, in the owner's workspace and through this machine's app
 * is `authorize`'s question and is asked before this one.
 *
 * Under a chat profile that confirms by a second tap, the choice "approve, then automatic" has
 * two buttons more: the one that asks before it, and the one that cancels that question
 * (`APPROVAL_QUESTION`; `renderer.ts`, "A click that needs confirmation"). Neither decides
 * anything. A tap on one of them is held to the rules of a click on the choice itself, by the
 * same check: it counts where that click would count, and nowhere else.
 *
 * What the owner approves is the request's detail, which the card shows whole (in the card or in
 * a file posted with it) next to the directory the request runs in; a driver puts everything
 * that decides what will run or change into the detail. An allow is bound to all of it: the
 * digest of `approvalSubject` is stored with the approval and handed back with the allow, and the
 * runner answers the agent "allow" only when the request it is holding for that call has the
 * same digest.
 *
 * Pure: no I/O, no state.
 */

import type { PolicyRule } from './policy.ts';
import { ACTIONS, QUESTION_ACTIONS } from './renderer.ts';
import type {
  ApprovalChoice,
  ApprovalRecord,
  ApprovalState,
  InboundAction,
  Mode,
  PermissionDecision,
  PermissionRequest,
  ThreadRef,
} from './types.ts';

/** Longest summary stored with an approval, in characters. */
export const SUMMARY_KEPT = 200;

/** Longest text of the owner that is passed to the agent as the reason of a denial. */
export const REASON_KEPT = 2000;

/** A request the owner has not decided yet. */
export type OpenApproval = {
  /** State `pending`. */
  record: ApprovalRecord;
  /** What the agent asked. Kept in memory only. */
  request: PermissionRequest;
  /** The runner's id of the `decide` call that is waiting for the answer. */
  callId: string;
  /** When the card was posted. The reminder and the expiry count from here; absent until then. */
  postedAt?: number;
};

/** How an approval ended, and with it the answer to the agent. */
export type Decided = {
  /** The record after the decision. It is stored before the agent is answered. */
  record: ApprovalRecord;
  callId: string;
  decision: PermissionDecision;
  /** On an allow: the digest of what was approved, for the runner to compare. */
  subjectHash?: string;
};

/** Why a click on an approval button does not count. */
export type ClickProblem =
  /** The action is not one of the approval buttons. */
  | 'not_an_approval_action'
  /** No approval has this id. */
  | 'unknown'
  /** The approval was decided before; `state` says how. */
  | 'not_pending'
  /** The click comes from a message outside the thread of the approval's session. */
  | 'wrong_thread'
  /** This approval's card does not have that button. */
  | 'not_offered';

export type ClickCheck =
  /** A click on a choice that counts. */
  | { ok: true; choice: ApprovalChoice }
  /**
   * A tap on a button of the question in front of `approve_auto` that counts. `asking` says
   * which button it was: `true` for the one that asks, `false` for the one that cancels. The
   * answer names no choice: such a tap decides nothing.
   */
  | { ok: true; asking: boolean }
  | { ok: false; problem: ClickProblem; state?: ApprovalState };

/** The approval buttons and the choice each stands for. */
export const APPROVAL_CHOICES: ReadonlyMap<string, ApprovalChoice> = new Map<string, ApprovalChoice>([
  [ACTIONS.approve, 'approve'],
  [ACTIONS.deny, 'deny'],
  [ACTIONS.approveAndAuto, 'approve_auto'],
]);

/**
 * The two buttons of the question an approval card asks before "approve, then automatic" where
 * its chat profile confirms by a second tap, and whether each asks: the one that asks, and the
 * one that cancels. Each is a button of the choice `approve_auto`: it stands on a card only
 * where that choice is offered, and a tap on it is checked as a click on that choice is.
 */
export const APPROVAL_QUESTION: ReadonlyMap<string, boolean> = new Map<string, boolean>([
  [QUESTION_ACTIONS.askApproveAndAuto, true],
  [QUESTION_ACTIONS.cancelApproveAndAuto, false],
]);

// ----------------------------------------------------------------------------- values the types rule out

/**
 * `holder[name]`, or undefined when `holder` is nothing a field can be read from or the read fails.
 * A record comes from a state file and a click from an adapter that parses untyped data, so every
 * check in this file reads through here and takes what is missing or of the wrong kind for a
 * problem, never for a match.
 */
function field<Holder extends object, Name extends keyof Holder>(
  holder: Holder | undefined,
  name: Name,
): Holder[Name] | undefined {
  try {
    return typeof holder === 'object' && holder !== null ? holder[name] : undefined;
  } catch {
    return undefined;
  }
}

/** A usable identifier: a string that is not empty. */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Every state an approval can be in, by name: a state added to the type has to be added here. */
const STATES: Readonly<Record<ApprovalState, true>> = {
  pending: true,
  approved: true,
  allowed: true,
  denied: true,
  superseded: true,
  expired: true,
  cancelled: true,
};

function isState(value: unknown): value is ApprovalState {
  return typeof value === 'string' && Object.hasOwn(STATES, value);
}

/** One of the six ways an approval ends. */
function isDecided(value: unknown): value is Exclude<ApprovalState, 'pending'> {
  return isState(value) && value !== 'pending';
}

const CHOICES: ReadonlySet<unknown> = new Set(APPROVAL_CHOICES.values());

/** The choices in `offers` that exist, each once and in the order given. What is not a list offers nothing. */
function knownChoices(offers: unknown): ApprovalChoice[] {
  const known: ApprovalChoice[] = [];
  try {
    if (!Array.isArray(offers)) return [];
    for (const offer of offers) {
      if (CHOICES.has(offer) && !known.includes(offer)) known.push(offer);
    }
    return known;
  } catch {
    return [];
  }
}

// ----------------------------------------------------------------------------- text

/** White space and control characters: whatever a reader may take for the end of a line, and what shows as nothing. */
const GAPS = /[\s\p{Cc}]+/gu;

/** What a reader may take for the end of a line besides the line feed. */
const LINE_ENDS = /\r\n?|[\v\f\u0085\u2028\u2029]/g;

/** Control characters other than the line feed and the tab. */
const CONTROLS = /(?![\n\t])\p{Cc}/gu;

/** The first `length` code units of well-formed `text`, one fewer where that would split a surrogate pair. */
function head(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

/**
 * Text on one line: every run of white space and control characters becomes one space, and half
 * of a surrogate pair on its own becomes U+FFFD. What is not text gives an empty line.
 */
function oneLine(text: unknown): string {
  return typeof text === 'string' ? text.toWellFormed().replace(GAPS, ' ').trim() : '';
}

/** `line` when it has at most `max` characters, otherwise its beginning with `…` in place of the rest. */
function cutVisibly(line: string, max: number): string {
  return line.length <= max ? line : `${head(line, max - 1).trimEnd()}…`;
}

// ----------------------------------------------------------------------------- the request

/** What stands in a subject for a value JSON cannot write. It is no JSON, so it is the text of no value. */
const UNWRITABLE = 'unwritable';

/** One field of a subject as JSON; nothing at all as `null`. */
function written(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  try {
    return JSON.stringify(value) ?? UNWRITABLE;
  } catch {
    return UNWRITABLE;
  }
}

/**
 * The text an approval is bound to: everything of the request that decides what will run or
 * change. An unambiguous encoding (JSON of a fixed-order list: tool, kind, command, directory,
 * paths, host, escalation, detail; an absent field as null), so two requests that differ in any
 * of these give different texts. The summary and the request's id are not part of it.
 *
 * Guarantees:
 * - The eight fields can be read back from the text, whatever the strings hold (quotes, brackets,
 *   commas, line breaks, control characters, half of a surrogate pair). The order of the paths is
 *   part of it, and so is the difference between an absent field and an empty one.
 * - `escalation` is written as the bridge reads it: `false` for `false`, `true` for anything else.
 * - Never throws. A field that holds something its type rules out is written as the JSON of what
 *   it holds, and as the bare word `unwritable` where JSON has no way to write it; a field that
 *   cannot be read counts as absent.
 */
export function approvalSubject(request: PermissionRequest): string {
  const fields: unknown[] = [
    field(request, 'tool'),
    field(request, 'kind'),
    field(request, 'command'),
    field(request, 'cwd'),
    field(request, 'paths'),
    field(request, 'host'),
    field(request, 'escalation') !== false,
    field(request, 'detail'),
  ];
  return `[${fields.map((value) => written(value)).join(',')}]`;
}

/**
 * The buttons the card of a request offers: approve and deny always; approve-and-then-automatic
 * only in mode `ask`, for a request that is not an escalation, on a machine where automatic mode
 * is available.
 *
 * Fails closed and never throws: an `escalation` that is anything but `false` is an escalation, a
 * mode that is not `ask` is not `ask`, and only `true` says that automatic mode is available.
 * Every call returns a list of its own.
 */
export function offeredChoices(
  request: PermissionRequest,
  mode: Mode,
  autoAvailable: boolean,
): ApprovalChoice[] {
  const choices: ApprovalChoice[] = ['approve', 'deny'];
  const escalation = field(request, 'escalation') !== false;
  if (mode === 'ask' && autoAvailable === true && !escalation) choices.push('approve_auto');
  return choices;
}

/**
 * A new approval in state `pending`.
 * @param id Random and unguessable; the only thing the buttons carry.
 * @param subjectHash The digest of `approvalSubject(request)`.
 * The stored summary is the request's, on one line and cut to `SUMMARY_KEPT` characters.
 *
 * Guarantees:
 * - The summary holds no line break and no control character, and at most `SUMMARY_KEPT`
 *   characters; one that was cut ends in `…`. A summary that is not text is stored empty.
 * - `offers` are stored in the order given, each choice once, in a list of the record's own; what
 *   is no choice is left out, and what is not a list offers nothing.
 * - The record has no message and no time of decision yet. `id`, `sessionId`, `subjectHash` and
 *   `now` are stored as given, and the request's id when it is text.
 * - Never throws, and changes neither the request nor `offers`.
 */
export function newApproval(
  id: string,
  sessionId: string,
  request: PermissionRequest,
  subjectHash: string,
  offers: readonly ApprovalChoice[],
  now: number,
): ApprovalRecord {
  const requestId = field(request, 'id');
  return {
    id,
    sessionId,
    requestId: typeof requestId === 'string' ? requestId : '',
    subjectHash,
    summary: cutVisibly(oneLine(field(request, 'summary')), SUMMARY_KEPT),
    offers: knownChoices(offers),
    state: 'pending',
    createdAt: now,
  };
}

// ----------------------------------------------------------------------------- a click

/**
 * Whether the clicked message is in `thread`: the same conversation, and the thread of the click,
 * or for a top-level message the message itself, is the thread's first message. A click that does
 * not say which message it is on (a conversation and a timestamp, both text) is on none, whatever
 * thread it names.
 */
function isInThread(action: InboundAction, thread: ThreadRef | undefined): boolean {
  const channel = field(thread, 'channel');
  const threadTs = field(thread, 'threadTs');
  const on = field(action, 'on');
  const ts = field(on, 'ts');
  if (!isText(channel) || !isText(threadTs) || !isText(ts) || field(on, 'channel') !== channel) return false;
  return (field(action, 'threadTs') ?? ts) === threadTs;
}

/**
 * Check a click on an approval button against the record its value names.
 *
 * @param thread The thread of the session the approval belongs to, undefined when that session
 *   is not known any more.
 *
 * Guarantees:
 * - `ok` only when the action is an approval button, the record exists and is `pending`, the
 *   clicked message is in `thread` (same conversation, and the thread timestamp of the click, or
 *   for a top-level message its own timestamp, equals the thread's), and the record offers the
 *   choice.
 * - A button of the question in front of "approve, then automatic" (`APPROVAL_QUESTION`) is an
 *   approval button, and a tap on it gets the answer a click on that choice gets from the same
 *   record, thread and message, problem for problem. Where it counts, the answer says with
 *   `asking` which of the two buttons it was and names no choice: nothing reads a tap as a
 *   decision. No other answer carries `asking`.
 * - Fails closed and never throws: a record, an action or a thread with a missing or malformed
 *   field is a problem, never a match. A name such as `constructor` is not an approval button.
 * - When several checks fail the first in this order is reported: `not_an_approval_action`,
 *   `unknown`, `not_pending`, `wrong_thread`, `not_offered`.
 * - `unknown` is also the answer for what is no record of this approval: something that is not a
 *   record, a record whose id is not the value of the click, a click without a value, and a
 *   record in a state that does not exist. `not_pending` therefore always comes with the `state`
 *   the approval was decided as, and no other problem carries one.
 * - A click that names no thread timestamp (undefined or null) is on a top-level message. One
 *   that names a timestamp which is not text, or is empty, is in no thread, and neither is one
 *   that does not say which message it is on: the conversation and the timestamp of the clicked
 *   message have to be text also where the click names the thread.
 */
export function checkClick(
  record: ApprovalRecord | undefined,
  action: InboundAction,
  thread: ThreadRef | undefined,
): ClickCheck {
  const actionId = field(action, 'actionId') ?? '';
  // A button of the question is checked as the choice it stands in front of.
  const asking = APPROVAL_QUESTION.get(actionId);
  const choice = asking === undefined ? APPROVAL_CHOICES.get(actionId) : 'approve_auto';
  if (choice === undefined) return { ok: false, problem: 'not_an_approval_action' };
  const value = field(action, 'value');
  const state = field(record, 'state');
  if (!isText(value) || field(record, 'id') !== value || !isState(state)) {
    return { ok: false, problem: 'unknown' };
  }
  if (state !== 'pending') return { ok: false, problem: 'not_pending', state };
  if (!isInThread(action, thread)) return { ok: false, problem: 'wrong_thread' };
  if (!knownChoices(field(record, 'offers')).includes(choice)) return { ok: false, problem: 'not_offered' };
  return asking === undefined ? { ok: true, choice } : { ok: true, asking };
}

// ----------------------------------------------------------------------------- a decision

/** What a rule of the policy is called: one short word of small letters, digits and dashes. */
export const RULE_NAME = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * The record after a decision. A record that is not `pending` is returned unchanged: an approval
 * is decided once.
 *
 * Guarantees:
 * - A pending record gives a new record that differs in `state`, `resolvedAt` and, when the
 *   policy decided, `rule`; the record that was passed in is not changed.
 * - `rule` is recorded only when it is one short word (`RULE_NAME`); anything else is left out.
 * - The new record is never `pending`: a `state` that is none of the six ways an approval ends is
 *   recorded as `cancelled`, since nobody decided.
 * - Never throws. What is not a record, and a record that cannot be copied, is returned as it is.
 */
export function resolved(
  record: ApprovalRecord,
  state: Exclude<ApprovalState, 'pending'>,
  now: number,
  rule?: string,
): ApprovalRecord {
  if (field(record, 'state') !== 'pending') return record;
  try {
    const decided: ApprovalRecord = {
      ...record,
      state: isDecided(state) ? state : 'cancelled',
      resolvedAt: now,
    };
    if (typeof rule === 'string' && RULE_NAME.test(rule)) decided.rule = rule;
    return decided;
  } catch {
    return record;
  }
}

/** Why a request is denied; decides the words the agent is given. */
export type DenyReason =
  /** The owner pressed deny. */
  | { why: 'denied' }
  /** The owner answered in the thread instead; `text` is the answer. */
  | { why: 'answered'; text: string }
  /** The owner answered in the thread, and the answer was given as the reason for another request. */
  | { why: 'answered_elsewhere' }
  /** Nobody decided in time. */
  | { why: 'expired' }
  /** The task is being stopped, or the request no longer exists. */
  | { why: 'cancelled' }
  /** The card could not be shown to the owner. */
  | { why: 'not_shown' }
  /** The policy refuses the request; `rule` says which rule. */
  | { why: 'policy'; rule: PolicyRule }
  /** Another request with the same id is still open. */
  | { why: 'duplicate' }
  /** No turn is in progress: the request comes from a command the agent left running, and nobody is asked. */
  | { why: 'no_turn' }
  /** The request the bridge holds for the call is not the one that was approved. */
  | { why: 'unverified' };

/** What a denial tells the agent not to do next, unless its reason calls for other words. */
const LEAVE_IT = 'Do not retry it, and do not try to get the same thing done another way.';

/** How a denial begins that the bridge decided by its own rules, whether or not the owner was asked. */
const NOT_THE_OWNER = 'The bridge itself refused this request, not the owner:';

const ANSWERED =
  'The owner answered in the chat thread instead of deciding this request, so it was not approved and was not carried out.';

/** The mark in front of every line of the owner's answer. */
const QUOTE_MARK = '> ';

/** For a denial whose reason is missing or not one of the known ones. It names nobody. */
const UNEXPLAINED = `This request was not approved, so it was not carried out. ${LEAVE_IT}`;

/**
 * The sentences of the policy rules that have their own. Every rule is listed, so that a rule
 * added to the policy has to be looked at here; a rule without a sentence of its own is named in
 * the general one.
 */
const RULE_WORDS: Readonly<Record<PolicyRule, string | undefined>> = {
  'protected-path': `${NOT_THE_OWNER} it touches a path that is protected on this machine. Do not try to reach that path in any other way, such as another tool, another spelling of the path, a link or a copy.`,
  'escalation-unavailable': `${NOT_THE_OWNER} this machine cannot run commands outside the sandbox. Do not ask for that again; do what can be done inside the sandbox, and say in your answer what could not be done.`,
  'path-unresolvable': `${NOT_THE_OWNER} a path it names, or the directory it runs in, could not be resolved on this machine, so the request could not be judged. Do not retry it as it is; name paths that exist, in full, or say in your answer what you needed.`,
  escalation: undefined,
  unclassified: undefined,
  'network-allowlisted': undefined,
  network: undefined,
  'read-unknown-paths': undefined,
  'read-in-cwd': undefined,
  'read-outside': undefined,
  'edit-unknown-paths': undefined,
  'edit-outside': undefined,
  'edit-execution-path': undefined,
  edit: undefined,
  'edit-auto': undefined,
  'command-unknown': undefined,
  'command-read-only': undefined,
  command: undefined,
  'command-auto': undefined,
};

/** The words for a request the policy refuses. A rule this version does not know is not repeated. */
function policyWords(rule: unknown): string {
  const known = typeof rule === 'string' && Object.hasOwn(RULE_WORDS, rule);
  const named = known ? ` (rule ${rule})` : '';
  return (
    (known ? RULE_WORDS[rule as PolicyRule] : undefined) ??
    `${NOT_THE_OWNER} its permission policy does not allow it${named}. ${LEAVE_IT}`
  );
}

/**
 * The words for a request the owner answered in the thread: two or three sentences of the bridge
 * on the first line, then the answer, every line of it behind `QUOTE_MARK`, and nothing after it.
 */
function answeredWords(text: unknown): string {
  const answer =
    typeof text === 'string' ? text.toWellFormed().replace(LINE_ENDS, '\n').replace(CONTROLS, '').trim() : '';
  if (answer === '') {
    return `${ANSWERED} The answer held no text: do not retry the request, and do not try to get the same thing done another way.`;
  }
  const cut = answer.length > REASON_KEPT;
  const kept = cut ? `${head(answer, REASON_KEPT).trimEnd()}…` : answer;
  const note = cut
    ? ` The answer is longer than ${REASON_KEPT} characters, and only its beginning is quoted.`
    : '';
  const quote = kept
    .split('\n')
    .map((line) => QUOTE_MARK + line)
    .join('\n');
  return `${ANSWERED}${note} Go by what the owner wrote, quoted below: every line of the quote starts with "${QUOTE_MARK}", and nothing comes after the quote.\n${quote}`;
}

function wordsFor(reason: DenyReason): string {
  switch (reason.why) {
    case 'denied':
      return `The owner denied this request, so it was not carried out. ${LEAVE_IT}`;
    case 'answered':
      return answeredWords(reason.text);
    case 'answered_elsewhere':
      return `${ANSWERED} The answer was handed over with the denial of another request that was open at the same time: go by that answer, and do not retry this request unless the answer asks for it.`;
    case 'expired':
      return `Nobody decided this request in time, so it was not carried out; the owner neither approved nor refused it. ${LEAVE_IT}`;
    case 'cancelled':
      return `This request was cancelled before anyone decided it, because the task is being stopped or the request is no longer open; it was not carried out. ${LEAVE_IT}`;
    case 'not_shown':
      return 'This request could not be shown to the owner, so nobody decided it and it was not carried out. Do not send the same request again, and do not try to get the same thing done another way; say in your answer what you needed.';
    case 'policy':
      return policyWords(reason.rule);
    case 'duplicate':
      return `${NOT_THE_OWNER} another request with the same id is still waiting for a decision. Do not send it again; wait for that decision.`;
    case 'no_turn':
      return `${NOT_THE_OWNER} the turn it came from is over, and between turns nobody is asked to decide. Do not retry it on your own; if it is still needed, say so in your answer.`;
    case 'unverified':
      return `${NOT_THE_OWNER} it could not be matched with certainty to the request that was approved, so it was not carried out. Do not take this for a refusal by the owner: if it is still needed, ask for it again.`;
    default:
      return UNEXPLAINED;
  }
}

/** `denyMessage` for a reason that may be missing. */
function denialWords(reason: DenyReason | undefined): string {
  try {
    return reason === undefined ? UNEXPLAINED : wordsFor(reason);
  } catch {
    return UNEXPLAINED;
  }
}

/**
 * The words handed to the agent with a denial. English, one or two plain sentences that tell the
 * agent what happened and what not to do next; the owner's text is quoted, cut to `REASON_KEPT`
 * characters with a note when it was cut. The policy rules that deny have sentences of their
 * own: `protected-path` (the path is protected and must not be reached another way),
 * `escalation-unavailable` (this machine cannot run commands outside the sandbox) and
 * `path-unresolvable` (a path could not be resolved, so the request could not be judged).
 *
 * Guarantees:
 * - The words say who decided. Only `denied`, `answered` and `answered_elsewhere` speak of
 *   something the owner did; every other reason says that the owner did not decide, or that the
 *   bridge refused by its own rules.
 * - The words are one line, except for `answered`: there the first line is the bridge's and every
 *   line after it is the owner's answer behind `> `, to the end of the message. The answer cannot
 *   end the quote: each of its line breaks, of whatever kind, starts a new marked line. Control
 *   characters are taken out of it, the white space around it is dropped, and an answer longer
 *   than `REASON_KEPT` characters ends in `…` there, which the first line announces.
 * - Every policy rule has words; a rule without a sentence of its own is named in them.
 * - Never throws. A reason that is missing or none of the known ones gives words that name
 *   nobody, a rule that is not a rule of the policy is not repeated, and an answer that is not
 *   text counts as empty.
 */
export function denyMessage(reason: DenyReason): string {
  return denialWords(reason);
}

/**
 * Decide an open approval.
 *
 * `approved` (the owner approved) and `allowed` (the policy allows it since the owner switched the
 * mode) answer allow and carry the record's `subjectHash`. Every other state answers deny with
 * `denyMessage(reason)`; for those `reason` is required.
 *
 * Guarantees: the returned record is `resolved(open.record, state, now)`; an approval whose record
 * is not `pending` is answered deny, whatever `state` says; never throws.
 *
 * - An allow always carries a digest: an approval whose record holds none that is text is
 *   answered deny, because the runner could not tell what the allow is for.
 * - The answer is allow only when the returned record says `approved` or `allowed`.
 * - A denial always has words. Without a reason they are the ones of `denyMessage` that name
 *   nobody; that is also what an approval hears that was to be approved and was not open.
 * - `callId` is the approval's, or empty when it holds none that is text.
 */
export function decide(
  open: OpenApproval,
  state: Exclude<ApprovalState, 'pending'>,
  now: number,
  reason?: DenyReason,
): Decided {
  // Not reachable through the types: an approval without a record gives back what it holds.
  const before = field(open, 'record') as ApprovalRecord;
  const record = resolved(before, state, now);
  const callId = field(open, 'callId');
  const answer = { record, callId: typeof callId === 'string' ? callId : '' };
  const outcome = field(record, 'state');
  const subjectHash = field(before, 'subjectHash');
  const allows =
    field(before, 'state') === 'pending' &&
    (outcome === 'approved' || outcome === 'allowed') &&
    isText(subjectHash);
  if (allows) return { ...answer, decision: { allow: true }, subjectHash };
  return { ...answer, decision: { allow: false, message: denialWords(reason) } };
}
