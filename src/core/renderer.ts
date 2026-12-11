/**
 * Every message the bridge posts, built by pure functions that write for one chat profile
 * (`profile.ts`). Text shown to the owner is Korean.
 *
 * `createRenderer(profile)` gives the builders. `present.ts` turns what a session says into
 * messages with them, and `bridge.ts` answers commands and everything outside a session with
 * them. Nothing else in the core builds a card or a text for chat, so everything the runtime
 * says has its function here. Every size and every sign of a chat service comes from the chat
 * profile, and so does every sentence that names the place where a task is started
 * (`ChatProfile.taskPlace`): this module writes none itself, and `render.ts` is the renderer of
 * Slack's chat profile under the names its builders had before there was one.
 *
 * What reads no chat profile stands outside the renderer and is the same for every chat
 * service: the ids of the buttons (`ACTIONS`), what the runner says in the place of a driver's
 * reason (`agentFailures`), `sanitizeCode`, `cardMessage`, and the types of what a builder is
 * handed.
 *
 * Conventions the chat adapter relies on:
 * - `Card.lines` and `Card.fallback` are chat markup as the chat profile writes it
 *   (`ChatProfile.card`) and are sent as they are. Text that comes from an agent, a file or a
 *   typed message is written by `card.inert` (`inertLine`) or `card.code`, on one visible line,
 *   so it cannot mention anyone, notify a channel, or show a link whose target is hidden. Bold
 *   is written by `card.bold`. A written line is cut in one way only (`cutLine`), which hands
 *   the cut line to `card.afterCut`, so that a cut leaves nothing behind that it cut in half.
 * - `Card.header`, button labels and confirm dialogs are plain text written in this file. They
 *   hold no agent text; the machine name in a header is reduced to what the adapter can show
 *   there as it is (`card.plain`). The one label that is not written here is that of a project
 *   button: the alias of the project as the configuration spells it, on one visible line.
 * - `Card.code` is raw text with invisible characters removed (`sanitizeCode`). The adapter shows
 *   it preformatted and must make sure nothing in it is read as markup. Where the chat service
 *   ends preformatted text at a run of three backticks (`limits.fenceInCode` is false), no such
 *   run reaches `code`: what holds one is cut in front of it or goes into a file, and an answer
 *   shown as plain text has it written by the chat profile (`card.unfenced`).
 * - A button carries an approval id, a session id or the id of a task that waits for its project,
 *   never text to act on. A mode button names the mode it switches TO, and the switch to
 *   automatic is never offered without confirmation: see "A click that needs confirmation". A
 *   project button names its project by a number in its action id, never by the alias.
 * - A live mention is written in two places only, `withMention` (cards) and `mentionPrefix`
 *   (Markdown), both with `mention.write` of the chat profile. Both take the owner's user id from
 *   the bridge's configuration, accept nothing that is not shaped like a user id of the chat
 *   profile (`mention.isUserId`), and never take text from an agent.
 * - A Markdown text built here is standard Markdown: its bold, its lists and the code spans
 *   around its own words are written here, and names and titles are written by
 *   `markdown.inert` and `markdown.code` of the chat profile. Every such text passes through the
 *   neutraliser of the chat profile as its last step (`inertMarkdown`), so it is a fixed point of
 *   it, which is what every Markdown message of the bridge is held to. Such a text starts with a
 *   line of its own words, so a mention of the owner in front of it, on that line or on a line
 *   before it, changes nothing about how the text is read.
 *
 * A click that needs confirmation. The switch of a task to automatic mode gives the agent room,
 * so one tap must not make it. It is offered in three places: on the control card, on the
 * activity message, and as the choice "approve, then automatic" of an approval. How the owner
 * confirms it is the chat profile's to say (`ChatProfile.confirmation`):
 * - `dialog`: each of the three buttons carries the dialog of the chat service
 *   (`Button.confirm`), and its click is delivered once the owner has confirmed there. A button
 *   whose dialog does not fit the three sizes of a dialog is left out. What is not `second_tap`
 *   is read as `dialog`, so a chat profile that does not say offers nothing without a dialog.
 * - `second_tap`: no button carries a dialog, and the switch takes two taps. The control card
 *   and the card of an approval offer it by a button that only asks (`QUESTION_ACTIONS.askAuto`,
 *   `QUESTION_ACTIONS.askApproveAndAuto`), labelled as the button with the dialog is. The card
 *   that asks (`asking` of its view) is the same card with one line more, below its other lines:
 *   what the switch means, in the title and the text of the dialog. In the place of its buttons
 *   it has exactly two, labelled as the two buttons of the dialog are: the first cancels
 *   (`QUESTION_ACTIONS.cancelAuto`, `QUESTION_ACTIONS.cancelApproveAndAuto`), and the second is
 *   the click itself (`ACTIONS.setAuto`, `ACTIONS.approveAndAuto`). So a second tap on the
 *   first button of a card meets the button that cancels. A view that asks where its card
 *   offers no switch to automatic mode is built as the card without the question, and so is
 *   one whose buttons cannot carry their id: no card shows the line of a question without the
 *   two buttons that answer it. The activity message does not offer the switch there: it is
 *   drawn again every few seconds and would lose the question.
 *
 * Sizes: every card built here fits into one chat message, which is to say that `cardProblem`
 * (`cards.ts`) finds nothing wrong with it under the limits of the chat profile, and still fits
 * once `withMention` has added its line.
 * - One place makes a card fit, `fit`. It clips the header at `limits.card.headerLength` and
 *   cuts a line at `limits.card.lineLength`. The lines together get what `limits.card.totalLength`
 *   leaves beside the longest mention and a space, the header and the code; where they hold
 *   more, the longest of them are cut to one common length and a short line stays whole. A
 *   header gives way where the card has no room for it beside its code and one character of
 *   each line. What is cut ends in a visible `…`.
 * - `buildCard` cuts the fallback at `limits.card.fallbackLength`, and leaves out a button whose
 *   id is empty or longer than `limits.card.buttonValueLength` (a cut id would name something
 *   else) and a button whose dialog does not fit the three sizes of a dialog.
 * - A card that can ask by a second tap is fitted with the line of its question, whether or not
 *   it shows that line. So the card and the card that asks differ in that one line and in their
 *   buttons, whatever their sizes: no other line is cut differently, and an approval shows the
 *   same of its detail, whole or as the same excerpt of the same file, on both.
 * - A builder that carries code asks `fit` for the room its lines leave, never more than
 *   `limits.card.codeLength`, and shows no more: the detail of a request that does not fit, or
 *   that preformatted text cannot hold, goes into a file whole and the card shows an excerpt
 *   with its mark; the text of a failure and an answer shown as plain text are cut, with a mark.
 *   A piece of an answer is not cut for its length: a chat profile keeps its pieces within what
 *   the card that shows one as plain text holds beside its two lines and the line of a mention
 *   (`ChatProfile.answer`). It is not cut for a block of code in it either: where preformatted
 *   text cannot hold a run of three backticks, an answer shown as plain text has every such run
 *   as the chat profile writes it there (`card.unfenced`), and loses nothing.
 * - An approval keeps room for the detail of its request ahead of its lines, because the detail
 *   is what the owner decides on: a third of `limits.card.totalLength` and the mark of an
 *   excerpt, and never more than `limits.card.codeLength`. The lines get what the detail
 *   leaves once it is placed: where they hold more, the longest of them are cut as `fit` cuts
 *   them, down to one character each. So whatever the summary, the tool, the host and the paths
 *   hold, a detail that this room holds is shown whole (up to `INLINE_DETAIL_LIMIT`), and the
 *   excerpt of a longer one has that third to fill (up to `EXCERPT_LIMIT`): on a card of 1,900
 *   characters, 633 characters of the detail as the chat profile writes them. It is the least
 *   a detail gets: beside short lines it has what they leave. Under Slack's sizes it changes no
 *   card: beside the longest lines of an approval a detail has more room than it is ever shown
 *   in.
 * - Each builder bounds what else it shows: a header holds a name of at most 60 characters, and
 *   the lines and buttons of a card are a fixed few. The card that asks for a project is the one
 *   that grows with the configuration: it lists and offers as many projects as fit its lines,
 *   its room and its buttons, and counts the others in a line of its own.
 * - No card grows with the length of a turn.
 * - A Markdown text built here (`helpText`, `statusText`, `projectsText`, `noUsableProjectText`,
 *   `versionText`, `answerCutNote`, `answerAsFile`) stays within `limits.markdownLength`: a list
 *   leaves out entries from its end, and counts them, until it fits.
 *
 * The smallest sizes. Below them a card or a text of this file no longer fits, and nothing here
 * rescues such a chat profile:
 * - a fallback of 2 characters and a header of 1;
 * - 8 lines, which an approval and an activity can have, and 9 where a card asks by a second
 *   tap, which is one line more of an approval; the mention then goes in front of the first
 *   line, so a line holds at least the longest mention, a space and one character;
 * - code of 51 characters, the longest mark of an answer that is cut;
 * - 2 buttons, and 3 where the third choice of an approval is offered: behind a dialog that
 *   fits, or by a second tap; an action id of 21 characters (`approval.approve_auto`): a button
 *   whose action id is too long is not left out;
 * - a dialog of 14, 80 and 7 characters where the question is asked by one, and of 0 otherwise;
 * - header, lines and code of `mention.longest` + 63 characters together: the mention and a
 *   space, the header of an approval, eight lines of one character each, and the longest mark
 *   of an excerpt; and one character more where a card asks by a second tap, for its ninth line;
 * - a file name of 20 characters (`approval-command.txt`);
 * - a Markdown message as long as the help text with every agent, every command and a machine
 *   name of 60 characters (1,060 with Slack's writers and sentences), since the texts of this
 *   file's own words and the sentences of the chat profile cannot be cut; and `mention.room` of
 *   `mention.longest` + 2.
 * The sizes of a fallback, a header, the lines and the code hold together: where each is at
 * least its smallest, a card fits, whichever of them are larger. At these sizes every sentence
 * is cut to a few characters. With Slack's writers no sentence of this file's own is cut where
 * a line holds 138 characters, a fallback 90, a header 74, a card nine lines, and header, lines
 * and code 855 characters beside the mention.
 *
 * This holds whatever the arguments of a builder hold: text of any length and content, numbers
 * that are negative or not finite, lists of any length, and a state, kind or mode this version
 * does not know (a record or a driver can hold one at run time). Such a value is named as unknown
 * instead of breaking the card. A number that counts something is rounded to a whole number
 * first, and that is the number a builder speaks of where it says "at least one"; a negative
 * count, and one that is not finite, is zero.
 *
 * It also holds for a value of another type than the one declared, which data from behind an
 * adapter can be: what is not text counts as empty text, what is not a number as no number, what
 * is not a list as an empty list, what is not an object (in place of a view, a request, a context
 * or options) as an object without fields, and a flag counts for what its builder says. No
 * builder throws over what it is handed. `mentionPrefix` and `withMention` are no builders: they
 * throw, by design, for an owner id that is not shaped like a user id, and `withMention` takes a
 * card as this file builds them.
 */

import type { ChatProfile } from './profile.ts';
import { profileOr } from './profile.ts';
import type {
  AgentKind,
  ApprovalChoice,
  ApprovalState,
  Button,
  Card,
  ErrorClass,
  Mode,
  Outgoing,
  PermissionKind,
  PermissionRequest,
  SessionPhase,
  TurnOutcome,
} from './types.ts';

/**
 * Action ids of every button the bridge posts. A project button is the one whose id is not fixed:
 * `chooseProject`, a dot, and the place of its project among the ones its card offers, counted
 * from zero (`project.choose.0`). Every button of one card needs an action id of its own.
 */
export const ACTIONS = {
  approve: 'approval.approve',
  deny: 'approval.deny',
  approveAndAuto: 'approval.approve_auto',
  stop: 'session.stop',
  setAuto: 'session.set_auto',
  setAsk: 'session.set_ask',
  resume: 'session.resume',
  startFresh: 'session.fresh',
  chooseProject: 'project.choose',
  cancelChoice: 'project.cancel',
} as const;

/**
 * Action ids of the buttons of a question that a card asks by a second tap ("A click that needs
 * confirmation" at the top of this file): the one that asks and the one that cancels, on the
 * control card and on the card of an approval. Neither switches or decides anything. The button
 * that confirms is the click itself, under its own id (`ACTIONS.setAuto`,
 * `ACTIONS.approveAndAuto`). No card of a chat profile that confirms by the dialog of its chat
 * service carries one of these four.
 */
export const QUESTION_ACTIONS = {
  askAuto: 'session.ask_auto',
  cancelAuto: 'session.cancel_auto',
  askApproveAndAuto: 'approval.ask_auto',
  cancelApproveAndAuto: 'approval.cancel_auto',
} as const;

/**
 * Longest request detail shown inside an approval card, measured as the chat profile writes it
 * as inert text of a card line (on Slack `&` is 5 characters, `<` and `>` are 4). A longer
 * detail is posted as a file and the card shows an excerpt. One block of Slack text holds 3,000
 * characters; counting the written size keeps a detail inside one block however the adapter
 * renders it. Where a card has less room for code than this, that room is the limit.
 */
export const INLINE_DETAIL_LIMIT = 2500;

/** Steps listed on the activity card; older ones are only counted. */
export const ACTIVITY_STEPS_SHOWN = 5;

/** Longest excerpt of a detail that went into a file, measured like `INLINE_DETAIL_LIMIT`. */
const EXCERPT_LIMIT = 1500;
/**
 * How much of a whole card an approval keeps for the detail of its request ahead of its lines:
 * one part in this many. See "Sizes" at the top of this file.
 */
const DETAIL_SHARE = 3;
/**
 * Longest error message shown. Like the excerpt it becomes `code`, and where a card has less
 * room for code, that room is the limit.
 */
const ERROR_MESSAGE_LIMIT = 1000;
/** A run of three backticks, which ends preformatted text where the chat service cannot show one in it. */
const FENCE = '```';
const NAMES_SHOWN = 20;
const PATHS_SHOWN = 3;
/** Long enough that a real path is shown whole: its last part, the file, is what the owner decides on. */
const PATH_LIMIT = 200;
const SESSIONS_SHOWN = 20;
const PROJECTS_SHOWN = 40;

// ----------------------------------------------------------------------------- untrusted text

const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
const INVISIBLE_CLASS = '[\\p{Cc}\\p{Cf}\\u115F\\u1160\\u3164\\uFFA0]';
/**
 * Characters that render as nothing: controls, format characters (bidirectional overrides,
 * zero-width characters, tags) and the Hangul fillers.
 */
const INVISIBLE = new RegExp(INVISIBLE_CLASS, 'gu');
const INVISIBLE_IN_CODE = new RegExp(`(?![\\n\\t])${INVISIBLE_CLASS}`, 'gu');
const LINE_ENDINGS = /\r\n?|[\u0085\u2028\u2029]/g;

/**
 * `table[key]` when the table itself has that key, otherwise `fallback`. The types rule out other
 * keys, but a value read from a state file or reported by a driver is only a string at run time,
 * and a plain index would answer `constructor` or `toString` with an inherited function.
 */
function own<Value>(table: Readonly<Record<string, Value>>, key: string, fallback: Value): Value {
  return typeof key === 'string' && Object.hasOwn(table, key) ? (table[key] ?? fallback) : fallback;
}

/** `value` when it is text, otherwise empty text: a field read from untyped data can hold anything. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** `value` when it is a list, otherwise an empty list. */
function listOf<Entry>(value: readonly Entry[] | undefined): readonly Entry[] {
  return Array.isArray(value) ? value : [];
}

/** The entries of `value` that are objects, when it is a list: the records a list of records can be trusted to hold. */
function recordsOf<Entry extends object>(value: readonly Entry[] | undefined): readonly Entry[] {
  return listOf(value).filter((entry) => typeof entry === 'object' && entry !== null);
}

/**
 * `value` when it is an object, otherwise an object without fields: where a builder is handed
 * something else in place of a view, a request or its options, every field of it is absent.
 */
function fieldsOf<Fields extends object>(value: Fields): Fields {
  return typeof value === 'object' && value !== null ? value : ({} as Fields);
}

function oneLine(text: string): string {
  return textOf(text)
    .toWellFormed()
    .replace(LINE_BREAKS, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cut to `max` code units, ending in an ellipsis when something was cut. Never splits a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Untrusted text for `Card.code` or a file a person reads before deciding.
 *
 * Guarantees: nothing visible is changed or cut. Line endings become `\n`; tabs are kept; control
 * characters, bidirectional controls and zero-width characters are removed, and `hidden` says how
 * many, so the caller can tell the reader. A lone surrogate becomes U+FFFD. A value that is not
 * text gives an empty text.
 */
export function sanitizeCode(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const visible = textOf(text)
    .toWellFormed()
    .replace(LINE_ENDINGS, '\n')
    .replace(INVISIBLE_IN_CODE, () => {
      hidden += 1;
      return '';
    });
  return { text: visible, hidden };
}

// ----------------------------------------------------------------------------- small formatters

function whole(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** A count with thousands separators, the same on every machine. */
function count(value: number): string {
  return String(whole(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Whole seconds, rounded down: a turn that ran 59.9 seconds ran 59 seconds, not a minute. */
function formatDuration(ms: number): string {
  const total = Math.floor(whole(ms) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  if (minutes > 0) return `${minutes}분 ${total % 60}초`;
  return `${total}초`;
}

/** A span of whole minutes: `45분`, `2시간 5분`. */
function formatMinutes(minutes: number): string {
  const total = whole(minutes);
  return total < 60 ? `${total}분` : `${Math.floor(total / 60)}시간 ${total % 60}분`;
}

/**
 * How long something has been waiting: whole seconds below a minute, otherwise minutes, rounded,
 * because a timer set for ten minutes does not fire on the millisecond. Empty for less than a second.
 */
function formatWait(ms: number): string {
  const seconds = Math.floor(whole(ms) / 1000);
  if (seconds < 1) return '';
  return seconds < 60 ? `${seconds}초` : formatMinutes(seconds / 60);
}

/** A cost reported by an agent is an estimate, and the text says so. Nothing when there is no cost. */
function costText(costUsd: number | undefined): string | undefined {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd <= 0) return undefined;
  const amount = costUsd < 0.01 ? '$0.01 미만' : `약 $${costUsd.toFixed(2)}`;
  return `예상 비용 ${amount} (추정치)`;
}

/** `path` without the slashes it ends in. A loop: a pattern takes quadratic time on a long run of slashes. */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === '/') end -= 1;
  return path.slice(0, end);
}

/** `path` with the home directory written as `~`, when it lies inside it. */
function displayPath(path: string, home: string | undefined): string {
  const spelled = textOf(path);
  const base = withoutTrailingSlashes(textOf(home));
  if (base === '') return spelled;
  if (spelled === base) return '~';
  return spelled.startsWith(`${base}/`) ? `~${spelled.slice(base.length)}` : spelled;
}

/**
 * Whether `path` names a place inside `directory`, as far as the two spellings show: `directory` is
 * absolute, `path` goes on behind it after a slash, and no `..` leads back out. No file system is
 * asked, so a link is not followed and upper and lower case are different names. Where the
 * spellings do not show it, the answer is no.
 */
function liesInside(path: string, directory: string): boolean {
  if (!directory.startsWith('/')) return false;
  const base = withoutTrailingSlashes(directory);
  return path.startsWith(`${base}/`) && !path.slice(base.length).split('/').includes('..');
}

type CardParts = {
  fallback: string;
  header?: string;
  lines: readonly (string | undefined)[];
  /**
   * The line of the question a card can ask by a second tap, which stands below `lines` while
   * the card asks (`asked`). The card is fitted with it either way.
   */
  question?: { line: string; asked: boolean };
  code?: string | undefined;
  buttons?: readonly Button[];
};

/** Wrap a card as a message for `ChatPort.post` or `ChatPort.update`. */
export function cardMessage(card: Card): Outgoing {
  return { kind: 'card', card };
}

// ----------------------------------------------------------------------------- labels and buttons

const AGENT_LABEL: Readonly<Record<AgentKind, string>> = { claude: 'Claude', codex: 'Codex' };

const MODE_LABEL: Readonly<Record<Mode, string>> = { ask: '승인', auto: '자동' };

function agentLabel(agent: AgentKind): string {
  return own(AGENT_LABEL, agent, '알 수 없는 에이전트');
}

function modeLabel(mode: Mode): string {
  return own(MODE_LABEL, mode, '알 수 없는');
}

const MODE_HINT: Readonly<Record<Mode, string>> = {
  ask: '수정과 명령 실행 전에 승인을 요청합니다',
  auto: '작업 디렉터리 안의 수정과 샌드박스 안 명령은 묻지 않고 진행하고, 경계를 넘는 요청과 실행 관련 파일 수정은 승인을 요청합니다',
};

/** What a mode does, as a clause without a full stop; nothing for a mode this version does not know. */
function modeHint(mode: Mode): string | undefined {
  return own<string | undefined>(MODE_HINT, mode, undefined);
}

/** The same as a sentence of its own. */
function modeSentence(mode: Mode): string | undefined {
  const hint = modeHint(mode);
  return hint === undefined ? undefined : `${hint}.`;
}

const AUTO_EFFECT =
  '작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.';

/**
 * What is asked before a click that needs confirmation counts: the title and the text of the
 * question, and the words of the two answers. They are the dialog of a button where the chat
 * service has one, and the line and the two buttons of a card that asks by a second tap.
 */
type Question = { title: string; text: string; confirm: string; deny: string };

/** The question in front of the switch of a task to automatic mode. */
const AUTO_QUESTION: Question = {
  title: '자동 모드로 전환',
  text: AUTO_EFFECT,
  confirm: '자동으로 전환',
  deny: '취소',
};

/** The question in front of the choice of an approval that approves the request and switches to automatic mode. */
const APPROVE_AUTO_QUESTION: Question = {
  title: '승인하고 자동 모드로 전환',
  text: `이 요청을 승인하고, 이후에는 ${AUTO_EFFECT}`,
  confirm: '승인 + 자동',
  deny: '취소',
};

/** What the button that leads to automatic mode says, with its dialog and where it only asks. */
const TO_AUTO_LABEL = '자동 모드로';
const APPROVE_AUTO_LABEL = '승인 + 이후 자동';

function stopButton(sessionId: string): Button {
  return { actionId: ACTIONS.stop, value: sessionId, label: '중지', style: 'danger' };
}

/**
 * Whether a card may offer the switch to automatic mode: when its caller does not say, and when it
 * says `true`. Any other value stands for a machine where automatic mode cannot be used.
 */
function offersAuto(autoAvailable: boolean | undefined): boolean {
  return autoAvailable === undefined || autoAvailable === true;
}

/**
 * The button that leaves `current`, when there is one: it names the mode it switches to and is not
 * a toggle. Only `ask` offers the switch to automatic, and only where automatic mode can be used; a
 * mode this version does not know offers the way back to `ask`. The switch to automatic carries
 * the dialog of its question: it is the button of a chat profile that confirms by a dialog.
 */
function modeButtons(current: Mode, sessionId: string, autoAvailable: boolean | undefined): Button[] {
  if (current !== 'ask') return [{ actionId: ACTIONS.setAsk, value: sessionId, label: '승인 모드로' }];
  if (!offersAuto(autoAvailable)) return [];
  return [
    { actionId: ACTIONS.setAuto, value: sessionId, label: TO_AUTO_LABEL, confirm: { ...AUTO_QUESTION } },
  ];
}

/** The third choice of an approval with the dialog of its question, as a chat profile that confirms by a dialog has it. */
function approveAndAutoButton(approvalId: string): Button {
  return {
    actionId: ACTIONS.approveAndAuto,
    value: approvalId,
    label: APPROVE_AUTO_LABEL,
    confirm: { ...APPROVE_AUTO_QUESTION },
  };
}

function resumeButton(sessionId: string): Button {
  return { actionId: ACTIONS.resume, value: sessionId, label: '계속', style: 'primary' };
}

function startFreshButton(sessionId: string): Button {
  return { actionId: ACTIONS.startFresh, value: sessionId, label: '새로 시작' };
}

/** The ways on from a turn that failed or a task that stopped: continue, start afresh, both or neither. */
function sessionButtons(sessionId: string, resume: boolean, fresh: boolean): Button[] {
  const buttons: Button[] = [];
  if (resume) buttons.push(resumeButton(sessionId));
  if (fresh) buttons.push(startFreshButton(sessionId));
  return buttons;
}

/** What a thread is told when the bridge went away in the middle of a turn. */
const RESTARTED = '브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.';

/** The same when no turn of the task was running. */
const RESTARTED_BETWEEN_TURNS = '브리지가 다시 시작되었습니다.';

/** How a task goes on after it stopped. */
const REPLY_CONTINUES = '이 스레드에 답글을 달면 이어서 진행합니다.';

/** What becomes of messages that were accepted and not carried out: when the task goes on, and when it starts afresh. */
const HELD_GO_FIRST = '이어서 진행하면 그 메시지부터 에이전트에 전달합니다.';
const HELD_START_AFRESH = '새로 시작하면 그 메시지로 새 대화를 시작합니다.';

/**
 * The line about messages that were accepted and not carried out; nothing when there are none.
 * @param undelivered How many, rounded to a whole number. Less than one, or no number at all, is none.
 * @param next What becomes of them.
 */
function heldLine(undelivered: number, next: string): string | undefined {
  const held = whole(undelivered);
  return held > 0 ? `받아 둔 메시지 ${count(held)}개를 아직 처리하지 못했습니다. ${next}` : undefined;
}

// ----------------------------------------------------------------------------- session cards

/** What the session header shows. */
export type SessionView = {
  sessionId: string;
  agent: AgentKind;
  /** This machine's name from the bridge configuration. */
  machine: string;
  /** Absolute working directory. */
  cwd: string;
  /** Project alias, when the session was started from one. */
  project?: string;
  /** Home directory of the account the bridge runs as; paths inside it are shown as `~/...`. */
  home?: string;
  mode: Mode;
  /** When the current mode takes effect, as the agent session reported the last change. */
  modeApplies?: 'now' | 'next_turn';
  /** False on a machine where automatic mode cannot be used. Absent means true. */
  autoAvailable?: boolean;
  /**
   * The card asks whether to switch to automatic mode: the owner tapped the button that asks,
   * under a chat profile that confirms by a second tap. Only exactly `true` counts, and only
   * where the card offers that switch.
   */
  asking?: boolean;
};

/** One tool call on the activity card. */
export type ActivityStep = {
  /** What the agent reported, such as a tool name and its target. */
  label: string;
  status: 'running' | 'ok' | 'failed';
};

/** The state of a turn in progress. */
export type ActivityView = {
  sessionId: string;
  mode: Mode;
  phase: Extract<SessionPhase, 'queued' | 'starting' | 'running' | 'waiting_approval'>;
  /** Steps of this turn, oldest first. Any length: only the last five are listed. */
  steps: readonly ActivityStep[];
  /** Counts for the whole turn, when `steps` holds only the most recent ones. */
  totals?: { steps: number; failed: number };
  elapsedMs: number;
  /** Place in the queue, shown while the session is queued. */
  queuedPosition?: number;
  /** The agent's latest narration, shown as one short line. */
  note?: string;
  /** The task is being stopped: the card says so in place of the phase and has no buttons. */
  stopping?: boolean;
  /** False on a machine where automatic mode cannot be used. Absent means true. */
  autoAvailable?: boolean;
};

const PHASE_STATUS: Readonly<Record<ActivityView['phase'], { mark: string; label: string }>> = {
  queued: { mark: '🕒', label: '대기 중' },
  starting: { mark: '🚀', label: '시작하는 중' },
  running: { mark: '⏳', label: '작업 중' },
  waiting_approval: { mark: '✋', label: '승인 대기 중' },
};

/** For a phase the types rule out: it must not read as any of the real ones. */
const PHASE_STATUS_UNKNOWN = { mark: '❔', label: '상태를 알 수 없음' };

/** What stands in place of the phase while the task is being stopped. */
const STOPPING_STATUS = { mark: '⏹️', label: '중지하는 중' };

const STEP_MARK: Readonly<Record<ActivityStep['status'], string>> = { running: '▶️', ok: '✅', failed: '❌' };

/** For a step whose status is none of the three: neither done nor failed. */
const STEP_MARK_UNKNOWN = '❔';

function activityFacts(view: ActivityView, total: number, failed: number, stopping: boolean): string[] {
  const facts: string[] = [];
  if (!stopping && view.phase === 'queued' && view.queuedPosition !== undefined) {
    facts.push(`대기열 ${count(view.queuedPosition)}번째`);
  }
  // Only a running turn has its card redrawn as time passes: a time on any other card would
  // stand still and read as the truth to whoever opens the thread later.
  if (!stopping && view.phase === 'running') facts.push(`${formatDuration(view.elapsedMs)} 경과`);
  if (total > 0) facts.push(`단계 ${count(total)}개${failed > 0 ? ` (실패 ${count(failed)}개)` : ''}`);
  return facts;
}

/** The numbers of a turn that ended. */
export type FinishedView = {
  outcome: TurnOutcome;
  durationMs: number;
  stepCount: number;
  inputTokens: number;
  outputTokens: number;
  /** Cost as the agent estimated it; left out when the agent reports none. */
  costUsd?: number;
};

const OUTCOME: Readonly<Record<TurnOutcome, { mark: string; label: string }>> = {
  completed: { mark: '✅', label: '완료' },
  interrupted: { mark: '⏹️', label: '중단됨' },
  limit: { mark: '⛔', label: '한도 도달' },
  failed: { mark: '❌', label: '실패' },
};

/** For an outcome the types rule out: it must not read as completed. */
const OUTCOME_UNKNOWN = { mark: '❔', label: '결과를 알 수 없음' };

// ----------------------------------------------------------------------------- approvals

/** Where an approval is asked. `machine`, `cwd` and `home` are needed for the fallback and the directory line. */
export type ApprovalContext = {
  agent: AgentKind;
  /** The session the request belongs to. Not shown: approval buttons carry the approval id only. */
  sessionId: string;
  /** The id of the approval record; the only thing the buttons carry. */
  approvalId: string;
  mode: Mode;
  machine: string;
  /** Absolute working directory of the session. */
  cwd: string;
  home?: string;
  /**
   * The choices the approval record offers (`offeredChoices` in `approvals.ts`). The card has a
   * button for each of them and for nothing else: a click on any other choice would be refused.
   */
  offers: readonly ApprovalChoice[];
  /**
   * The card asks whether to approve the request and switch to automatic mode: the owner tapped
   * the button that asks, under a chat profile that confirms by a second tap. Only exactly
   * `true` counts, and only where the card offers that choice.
   */
  asking?: boolean;
};

/**
 * An approval card and, when the detail is too long to show whole, the file that holds all of
 * it. The file is shared in the thread before the card is posted; where it lands next to the
 * card is for the chat service to say, so the card only says that it is in the thread.
 */
export type ApprovalMessage = {
  card: Card;
  attachment?: { name: string; content: string };
};

const KIND_LABEL: Readonly<Record<PermissionKind, string>> = {
  command: '명령 실행',
  edit: '파일 수정',
  read: '파일 읽기',
  network: '네트워크 접속',
  other: '기타 요청',
};

/** A kind the types rule out (a driver bug) is shown and named as "other" instead of breaking the card. */
function knownKind(kind: PermissionKind): PermissionKind {
  return typeof kind === 'string' && Object.hasOwn(KIND_LABEL, kind) ? kind : 'other';
}

/** Where a request runs, when that is another place than the directory of its session. */
type Elsewhere = {
  /** The directory as the driver reported it. */
  path: string;
  /** Not inside the directory of the session, as far as the two spellings show. */
  outside: boolean;
};

/**
 * `path` as the name of a directory: without the slashes it ends in, and `/` for the root, whose
 * spelling is nothing but slashes. An empty spelling names no directory and stays empty.
 */
function directoryOf(path: string): string {
  const bare = withoutTrailingSlashes(path);
  return bare === '' && path !== '' ? '/' : bare;
}

/**
 * Where `request` runs, when its driver says so (`request.cwd` is present) and it is not the
 * directory of the session; undefined otherwise. Two spellings are the same directory when they
 * differ in nothing but the slashes they end in; the root is not the empty spelling. A directory
 * that is not text or is empty is no directory, so it is another place whatever the session's
 * directory is, and one whose spelling does not show that it lies inside the session's directory
 * is outside it.
 */
function runsElsewhere(request: PermissionRequest, context: ApprovalContext): Elsewhere | undefined {
  if (request.cwd === undefined) return undefined;
  const path = textOf(request.cwd);
  const session = textOf(context.cwd);
  const same = path !== '' && directoryOf(path) === directoryOf(session);
  return same ? undefined : { path, outside: !liesInside(path, session) };
}

/**
 * `text` when it has at most `length` code units, otherwise its start: cut at a line break when
 * one lies in the second half of those `length` code units, and never inside a surrogate pair.
 */
function headOf(text: string, length: number): string {
  if (length >= text.length) return text;
  let end = Math.max(0, length);
  const high = text.charCodeAt(end - 1);
  if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  const lineEnd = text.lastIndexOf('\n', end);
  return text.slice(0, lineEnd >= end / 2 ? lineEnd : end);
}

/** The mark that ends an excerpt: the first `shown` of the `total` characters of a detail. */
function excerptMark(total: number, shown: number): string {
  return `\n… [발췌 끝: 전체 ${count(total)}자 가운데 앞 ${count(shown)}자만 표시]`;
}

/** The order of the buttons on an approval card, whatever order they are offered in. */
const CHOICES: readonly ApprovalChoice[] = ['approve', 'deny', 'approve_auto'];

function approvalButton(choice: ApprovalChoice, approvalId: string, escalation: boolean): Button {
  switch (choice) {
    case 'approve':
      return {
        actionId: ACTIONS.approve,
        value: approvalId,
        label: '승인',
        style: escalation ? 'danger' : 'primary',
      };
    case 'deny':
      return { actionId: ACTIONS.deny, value: approvalId, label: '거부' };
    case 'approve_auto':
      return approveAndAutoButton(approvalId);
  }
}

/** One button for every choice that is offered, in the order of `CHOICES`. What is not a list offers nothing. */
function approvalButtons(context: ApprovalContext, escalation: boolean): Button[] {
  const offers = listOf(context.offers);
  return CHOICES.filter((choice) => offers.includes(choice)).map((choice) =>
    approvalButton(choice, context.approvalId, escalation),
  );
}

/** How an approval ended. */
export type ApprovalOutcome = Exclude<ApprovalState, 'pending'>;

const RESOLVED: Readonly<Record<ApprovalOutcome, string>> = {
  approved: '✅ 승인함',
  allowed: '✅ 자동 모드 전환으로 허용함',
  denied: '🚫 거부함',
  superseded: '↩️ 답글을 받아 거부함',
  expired: '⌛ 만료됨',
  cancelled: '⏹️ 취소됨',
};

/** For a state the types rule out: it must not read as any of the real outcomes. */
const RESOLVED_UNKNOWN = '❔ 처리 결과를 알 수 없음';

/** A denial that the policy of the bridge made, not the owner. */
const DENIED_BY_POLICY = '🚫 브리지 정책이 거부함';

/** A denial by the policy in the owner's words: the two lines of a notice, and the reason in a few words. */
type PolicyDenial = { text: string; more: string; brief: string };

/** The rules of `policy.ts` whose denial has words of its own, by rule id. Any other rule is told without a reason. */
const POLICY_DENIAL: Readonly<Record<string, PolicyDenial>> = {
  'protected-path': {
    text: '에이전트가 보호 경로에 접근하려고 해서 요청을 거부했습니다.',
    more: '보호 경로는 어떤 모드에서도 읽거나 쓸 수 없습니다.',
    brief: '보호 경로',
  },
  'escalation-unavailable': {
    text: '이 머신에서는 샌드박스 밖에서 명령을 실행할 수 없어 요청을 거부했습니다.',
    more: '에이전트는 같은 명령을 샌드박스 안에서 다시 시도할 수 있습니다.',
    brief: '샌드박스 밖 실행 불가',
  },
};

/** Whether a rule was named: a rule is text that is not blank. */
function namesRule(rule: string | undefined): rule is string {
  return typeof rule === 'string' && rule.trim() !== '';
}

/** How a denial by the policy reads, with the reason in a few words when the rule has one. */
function deniedByPolicy(rule: string): string {
  const reason = own<PolicyDenial | undefined>(POLICY_DENIAL, rule, undefined);
  return reason === undefined ? DENIED_BY_POLICY : `${DENIED_BY_POLICY} (${reason.brief})`;
}

// ----------------------------------------------------------------------------- errors and stops

const ERRORS: Readonly<Record<ErrorClass, { text: string; resume: boolean; fresh: boolean }>> = {
  credentials: {
    text: '모델 서비스가 자격증명 또는 모델을 거부해 작업을 진행할 수 없습니다. 이 머신의 Bedrock 자격증명과 모델 설정을 확인해 주세요.',
    resume: false,
    fresh: false,
  },
  throttled: {
    text: '모델 서비스가 요청을 제한하고 있어 턴을 마치지 못했습니다. 잠시 뒤에 이어서 진행해 주세요.',
    resume: true,
    fresh: false,
  },
  server: {
    text: '모델 서비스 쪽 오류로 턴을 마치지 못했습니다. 잠시 뒤에 이어서 진행해 주세요.',
    resume: true,
    fresh: false,
  },
  network: { text: '네트워크 오류로 턴을 마치지 못했습니다.', resume: true, fresh: false },
  limit: { text: '한도(턴 수·시간·토큰)에 도달해 작업을 멈췄습니다.', resume: true, fresh: true },
  interrupted: { text: '작업을 중단했습니다.', resume: true, fresh: true },
  unknown: { text: '알 수 없는 오류로 턴이 실패했습니다.', resume: true, fresh: true },
};

/** The line that ends the text of a failure of which only the start is shown. */
const FAILURE_CUT_MARK = '[오류 메시지가 길어 뒷부분을 생략했습니다]';

/** Why a task stopped, as far as the owner is told. A thread that is gone is told nothing. */
export type StoppedReason = 'owner' | 'shutdown' | 'timeout' | 'approval_expired';

/** What is said of a stop: the sentence, whether starting afresh is offered, and how the task goes on. */
type Stopped = { text: string; fresh: boolean; next: string };

/** What a stop or a death took with it, besides the turn. */
export type Lost = {
  /** Messages of the owner that waited and were dropped with the stop. */
  dropped?: number;
  /**
   * Messages that were handed to the agent behind the one that began the turn that was cut. The
   * agent takes such a message in at the end of one of its steps; nobody knows whether it still
   * did.
   */
  unread?: number;
};

/**
 * The line about waiting messages a stop dropped; nothing when there are none. It does not use
 * the words of `heldLine`, which can stand right above it: a reader has to tell the message that
 * still waits from the one that was cancelled.
 */
function droppedLine(dropped: unknown): string | undefined {
  const total = whole(dropped as number);
  return total > 0 ? `중지할 때 대기 중이던 메시지 ${count(total)}개는 취소했습니다.` : undefined;
}

/**
 * The line about messages the agent may not have read before its turn was cut; nothing when
 * there are none. It says what became of the messages, not when the owner sent them: some were
 * sent while the turn ran, others waited with the task and were handed over with it.
 */
function unreadLine(unread: unknown): string | undefined {
  const total = whole(unread as number);
  return total > 0
    ? `에이전트에 넘긴 메시지 ${count(total)}개는 읽히기 전에 턴이 끝났을 수 있습니다. 필요하면 다시 보내 주세요.`
    : undefined;
}

const STOPPED: Readonly<Record<StoppedReason, Stopped>> = {
  owner: { text: '요청에 따라 작업을 중지했습니다.', fresh: true, next: REPLY_CONTINUES },
  timeout: { text: '턴이 제한 시간을 넘겨 작업을 중지했습니다.', fresh: true, next: REPLY_CONTINUES },
  approval_expired: {
    text: '승인 요청에 제때 답이 없어 작업을 중지했습니다.',
    fresh: false,
    next: REPLY_CONTINUES,
  },
  // Posted while the bridge goes down: it has not restarted yet, and nothing continues before it has.
  shutdown: {
    text: '브리지가 다시 시작되는 중이어서 작업을 중지했습니다.',
    fresh: false,
    next: '브리지가 다시 켜진 뒤 계속 버튼을 누르거나 이 스레드에 답글을 달면 이어서 진행합니다.',
  },
};

/** For a reason the types rule out: it claims no cause, and the owner can still continue. */
const STOPPED_UNKNOWN: Stopped = { text: '작업을 중지했습니다.', fresh: true, next: REPLY_CONTINUES };

/** Why no agent of a session was opened, where the reason is the runner's to give. */
export type OpenRefusal =
  /** The driver did not answer in time. */
  | 'timeout'
  /** Processes an earlier run of the session left behind survived being stopped. */
  | 'leftovers'
  /** An earlier attempt to open the agent has not finished. */
  | 'pending'
  /** The session already has an agent. */
  | 'running'
  /** The session holds no slot. */
  | 'noSlot'
  /** The machine has no driver for the session's agent. */
  | 'noDriver'
  /** The bridge is shutting down. */
  | 'shutdown'
  /** The driver refused or failed to open the agent; what it said is in the bridge's log. */
  | 'driver'
  /** Something failed that left no reason behind. */
  | 'unknown';

const OPEN_REFUSALS: Readonly<Record<OpenRefusal, string>> = {
  timeout: '에이전트가 제한 시간 안에 시작되지 않았습니다.',
  leftovers: '이 작업이 이전에 남긴 프로세스가 아직 실행 중이고, 종료하지 못했습니다.',
  pending: '이 작업의 에이전트를 시작하려던 이전 시도가 아직 끝나지 않았습니다.',
  running: '이 작업의 에이전트가 이미 실행 중입니다.',
  noSlot: '이 작업에 배정된 실행 자리가 없습니다.',
  noDriver: '이 머신에는 이 작업의 에이전트를 실행할 드라이버가 없습니다.',
  shutdown: '브리지가 종료되는 중입니다.',
  driver: '에이전트 실행에 실패했습니다. 자세한 원인은 이 머신의 브리지 로그에 기록했습니다.',
  // Not the sentence of `openFailedCard`, which stands right above it: the card would say it twice.
  unknown: '시작하지 못한 원인을 알 수 없습니다.',
};

/** A name that came from an agent or an error, on one line and cut; says so when there is none. */
function shownName(text: unknown): string {
  const name = clip(oneLine(textOf(text)), 120);
  return name === '' ? '알 수 없음' : name;
}

/**
 * The session runner's own reasons for an agent that was not opened or that it gave up on:
 * where the runner found the failure, and where a driver refused (what the driver said goes to
 * the log, never to chat). Each is plain text for the `message` of `openFailedCard` or
 * `diedCard`, which show it as preformatted text: nothing in it acts as markup there.
 *
 * Guarantees: one line each, of fixed Korean text and, where named, names on one line of at most
 * 120 characters. Never throws.
 */
export const agentFailures = {
  /**
   * Why the runner did not open the agent. A reason that is none of the known ones reads as
   * `unknown`. None of the lines is the sentence of `openFailedCard`, under which each is shown.
   */
  open(reason: OpenRefusal): string {
    return own(OPEN_REFUSALS, reason, OPEN_REFUSALS.unknown);
  },

  /** The agent reports another model than the one it was opened with, and the bridge closed it. */
  wrongModel(reported: string, opened: string): string {
    return `에이전트가 보고한 모델(${shownName(reported)})이 설정한 모델(${shownName(opened)})과 달라 브리지가 에이전트를 닫았습니다.`;
  },

  /** The events of the agent could not be read any further. `errorName` is the kind of the error. */
  brokenStream(errorName: string): string {
    return `에이전트의 이벤트를 읽는 중 오류가 발생했습니다 (${shownName(errorName)}).`;
  },
};

/** Why an activity message ended without the numbers of a turn. */
export type EndedReason =
  /** The task was stopped, or had nothing left to do, while it was queued or starting. */
  | 'cancelled'
  /** A restart of the bridge cut the turn. */
  | 'interrupted'
  /** The agent could not be started. */
  | 'failed';

const ENDED: Readonly<Record<EndedReason, { mark: string; label: string }>> = {
  cancelled: { mark: '⏹️', label: '시작 전에 중지됨' },
  interrupted: { mark: '⏹️', label: '브리지 재시작으로 중단됨' },
  failed: { mark: '❌', label: '시작하지 못함' },
};

// ----------------------------------------------------------------------------- answers without Markdown

const PLAIN_TEXT_NOTE = '서식을 적용하지 못해 일반 텍스트로 표시합니다.';
const PLAIN_TEXT_CUT_NOTE = '⚠️ 길이 제한으로 뒷부분을 생략했습니다.';

/** `text` without the blank lines it starts with and the whitespace it ends in. Its first line keeps its indentation. */
function withoutBlankEdges(text: string): string {
  const first = text.search(/\S/);
  return first === -1 ? '' : text.slice(text.lastIndexOf('\n', first) + 1).trimEnd();
}

/** The mark that ends a text cut to `shown` of its `total` characters. */
function cutMark(total: number, shown: number): string {
  return `\n… [뒷부분 생략: 전체 ${count(total)}자 가운데 앞 ${count(shown)}자만 표시]`;
}

// ----------------------------------------------------------------------------- the choice of a project

/** One project as the configuration has it, with why it cannot be used right now, if it cannot. */
type ListedProject = { alias: string; cwd: string; problem?: string };

/** What the card that asks for a project shows. */
export type ProjectChoiceView = {
  /** The id of the record of the waiting task; the only thing the buttons carry. */
  choiceId: string;
  /** Home directory of the account the bridge runs as; paths inside it are shown as `~/...`. */
  home?: string;
  /** The default project of the configuration: offered first, as the primary button. */
  defaultAlias: string;
  /**
   * Every configured project with its working directory, in the order of the configuration.
   * `problem`: present when the project cannot be used right now, with the reason; such a
   * project is listed with the reason in place of its directory and is not offered.
   */
  projects: readonly ListedProject[];
};

/** The card that asks for a project, and the aliases it offers, in the order of its buttons. */
export type ProjectChoice = { card: Card; offered: string[] };

const CHOICE_QUESTION = '이 작업을 어느 프로젝트에서 실행할까요?';

/** Whether a project can be offered: it can be used, and it has an alias a button can name it by. */
function isOfferable(project: ListedProject): boolean {
  return project.problem === undefined && typeof project.alias === 'string' && project.alias !== '';
}

/** The label of a project button: the alias on one visible line, cut where it gets long. */
function projectLabel(alias: string): string {
  return clip(oneLine(alias), 60) || '(비어 있음)';
}

/** How the choice of a project ended, or that it is over when somebody still clicks. */
export type ChoiceOutcome =
  /**
   * The owner chose a project and the task started there. It is also what a later click on the
   * card of that task is told while its thread holds the session: the same line once more.
   */
  | 'chosen'
  /** The owner cancelled: with the button, or with a stop in the thread. */
  | 'cancelled'
  /** The message of the task was edited or deleted. */
  | 'retracted'
  /** Nobody chose in time. */
  | 'expired'
  /** The agent of the task cannot be run on this machine any more. */
  | 'unavailable'
  /** The card that asks could not be posted, so the owner had nothing to choose on. */
  | 'unshowable'
  /**
   * The choice ended earlier, in whatever way: what a click on a card that still shows its
   * buttons is told where its thread holds no session.
   */
  | 'over';

const CHOICE_OVER = '이 선택은 이미 끝났습니다.';

// ----------------------------------------------------------------------------- notices and help

type CommandHelp = { name: string; usage: string; also?: readonly string[]; text: string };

const COMMANDS: readonly CommandHelp[] = [
  { name: 'help', usage: '!help', also: ['!도움말'], text: '이 도움말을 보여 줍니다' },
  { name: 'status', usage: '!status', also: ['!상태'], text: '이 머신에서 진행 중인 작업을 보여 줍니다' },
  {
    name: 'stop',
    usage: '!stop [all]',
    also: ['!중지'],
    text: '이 스레드의 작업을 중지합니다 (all: 모든 작업)',
  },
  {
    name: 'mode',
    usage: '!mode ask|auto',
    also: ['!승인', '!자동'],
    text: '승인 모드와 자동 모드를 전환합니다 (인자 없이 쓰면 현재 모드를 보여 줍니다)',
  },
  { name: 'new', usage: '!new', text: '이 스레드에서 새 세션으로 다시 시작합니다' },
  { name: 'diff', usage: '!diff', text: '작업 디렉터리의 변경 사항을 보여 줍니다' },
  { name: 'sessions', usage: '!sessions', text: '이 머신의 세션 목록을 보여 줍니다' },
  { name: 'projects', usage: '!projects', text: '등록된 프로젝트 별칭을 보여 줍니다' },
  { name: 'bind', usage: '!bind <별칭>', text: '이 채널을 프로젝트에 연결합니다' },
  { name: 'unbind', usage: '!unbind', text: '이 채널의 프로젝트 연결을 해제합니다' },
  { name: 'version', usage: '!version', text: '브리지 버전을 보여 줍니다' },
];

/** The commands to describe: all of them, or the ones the caller says are available. */
function commandsFor(names: readonly string[] | undefined): readonly CommandHelp[] {
  if (names === undefined) return COMMANDS;
  const available = listOf(names);
  return COMMANDS.filter((command) => available.includes(command.name));
}

/** What a thread is told about messages that did not reach the agent; `subject` names them. */
function notDelivered(subject: string): string {
  return `${subject} 에이전트에 전달되지 않았습니다. 다시 보내 주세요.`;
}

// ----------------------------------------------------------------------------- Markdown texts

/** What `helpText` adapts to. */
export type HelpOptions = {
  /** This machine's name, shown in the title. */
  machine?: string;
  /** Agents that can be chosen with a directive; both when absent. */
  agents?: readonly AgentKind[];
  /** Names of the commands that are available (without `!`); all commands when absent. */
  commands?: readonly string[];
};

/** One session as `statusText` lists it. A `SessionRecord` can be passed as it is. */
export type StatusSession = {
  agent: AgentKind;
  cwd: string;
  project?: string;
  mode: Mode;
  phase: SessionPhase;
  /** First line of the first prompt. */
  title: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  /**
   * The name of the chat service the session runs on, as the owner reads it, where the list
   * holds sessions of another chat service than the one it is shown on. Absent for a session of
   * the chat service the list is shown on, and on a machine of one chat service.
   */
  service?: string;
};

/** What `statusText` reports. */
export type StatusView = {
  machine: string;
  home?: string;
  /** Bridge version, when known. */
  version?: string;
  /** How many turns may run at once, when the caller wants it shown. */
  maxRunningTurns?: number;
  sessions: readonly StatusSession[];
  /**
   * How many tasks wait for the owner to choose their project: they have not started, so none of
   * them is a session. Absent means none.
   */
  waitingForProject?: number;
};

const PHASE_LABEL: Readonly<Record<SessionPhase, string>> = {
  running: '실행 중',
  waiting_approval: '승인 대기',
  starting: '시작 중',
  queued: '대기 중',
  idle: '유휴',
  dormant: '휴면',
  failed: '실패',
};

function phaseTally(sessions: readonly StatusSession[]): string {
  const parts: string[] = [];
  for (const [phase, label] of Object.entries(PHASE_LABEL)) {
    const matching = sessions.filter((session) => session.phase === phase).length;
    if (matching > 0) parts.push(`${label} ${count(matching)}`);
  }
  return parts.join(' · ');
}

/**
 * The line of the status about tasks that wait for their project; nothing when none does.
 * @param waiting How many wait, rounded to a whole number. Less than one, or no number at all, is none.
 */
function waitingForProjectLine(waiting: unknown): string | undefined {
  const tasks = whole(waiting as number);
  return tasks > 0
    ? `프로젝트 선택을 기다리는 작업이 ${count(tasks)}개 있습니다. 각 작업의 카드에서 프로젝트를 고르면 시작합니다.`
    : undefined;
}

/** What `projectsText` lists. */
export type ProjectsView = {
  machine: string;
  /** Home directory of the account the bridge runs as; paths inside it are shown as `~/...`. */
  home?: string;
  /**
   * The default project of the configuration: the first choice of a direct message that names
   * no project, and the project it runs in where it is the only one.
   */
  defaultAlias: string;
  /**
   * Every configured project with its working directory, in the order they are to be listed.
   * `problem`: present when the project cannot be used right now, with the reason as the check
   * of the configuration says it; such a project is listed as unusable, with the reason when it
   * has words, in place of a directory.
   */
  projects: readonly ListedProject[];
};

/** What `versionText` reports. */
export type VersionView = {
  machine: string;
  /** Bridge version, when known. */
  version?: string;
};

// ----------------------------------------------------------------------------- the renderer of a chat profile

/** The builders of every message the bridge posts, writing for one chat profile. See the top of this file. */
export function createRenderer(profile: ChatProfile) {
  /** What fits into one card, and how a card line is written. */
  const sizes = profile.limits.card;
  const markup = profile.card;

  /** The sentences that name the place where a task is started on the chat service. */
  const taskPlace = profile.taskPlace;

  /**
   * Whether a click that needs confirmation takes a second tap on the card, as the chat profile
   * says. Anything else it says is the dialog of the chat service.
   */
  const twoTaps = profile.confirmation === 'second_tap';

  /** How many projects one card offers at most: a button each, and the last button of the card cancels. */
  const projectsOffered = Math.max(0, sizes.buttons - 1);

  /**
   * The part of a whole card an approval keeps for the detail of its request ahead of its lines,
   * in characters. The mark of an excerpt comes on top, and `fit` gives code no more than it may hold.
   */
  const detailShare = Math.floor(sizes.totalLength / DETAIL_SHARE);

  // ----------------------------------------------------------------------------- untrusted text

  /**
   * How long `text` is once it is written as inert text of a card line, and never less than the
   * text itself: the measure of a detail that is shown inside a card.
   */
  function writtenLength(text: string): number {
    return Math.max(text.length, markup.inert(text).length);
  }

  /**
   * Untrusted text as one line that is safe inside a card line or a fallback.
   *
   * Guarantees: line breaks become spaces; control characters, bidirectional controls and zero-width
   * characters are removed; the text is written as the chat profile writes inert text
   * (`card.inert`), so what the chat service would act on shows as the characters it is written
   * with; text longer than `max` code units (before it is written) ends in `…`. A value that is
   * not text gives an empty line, and a `max` that is no number counts as 300.
   */
  function inertLine(text: string, max: number = 300): string {
    const limit = typeof max === 'number' && !Number.isNaN(max) ? max : 300;
    return markup.inert(clip(oneLine(text), limit));
  }

  /**
   * Untrusted text as inline code inside a card line, as the chat profile writes it
   * (`card.code`). A text that shows nothing is said to be empty.
   */
  function codeSpan(text: string, max: number = 200): string {
    const shown = clip(oneLine(text), max);
    return shown === '' ? '(비어 있음)' : markup.code(shown);
  }

  /**
   * A name written in the bridge's own configuration, for plain-text places such as a header:
   * without the signs the adapter cannot show there as they are (`card.plain`).
   */
  function plainName(text: string): string {
    return clip(markup.plain(oneLine(text)), 60) || '?';
  }

  /**
   * `clip` for a line that is already written: the cut leaves nothing behind that it cut in half
   * (`card.afterCut` of the chat profile). The one way a written line is cut.
   */
  function cutLine(line: string, max: number): string {
    return line.length <= max ? line : markup.afterCut(clip(line, max));
  }

  // ----------------------------------------------------------------------------- small formatters

  /** The first `shown` names as inline code, each cut visibly at `max` characters, with a count of the ones left out. */
  function nameList(names: readonly string[], shown: number, max: number = 60): string {
    const all = listOf(names);
    const spans = all.slice(0, shown).map((name) => codeSpan(name, max));
    const more = all.length > shown ? ` 외 ${count(all.length - shown)}개` : '';
    return spans.join(', ') + more;
  }

  /**
   * Whether a button can carry its id whole. An id is never cut to fit: the click would then name
   * nothing, or something else.
   */
  function carriesItsId(button: Button): boolean {
    return (
      typeof button.value === 'string' &&
      button.value !== '' &&
      button.value.length <= sizes.buttonValueLength
    );
  }

  /**
   * Whether the question a button asks before its click is delivered can be asked: the button
   * has none, or each part of its dialog is within its size. Where the chat service asks no such
   * question the sizes are 0, and no dialog fits.
   */
  function canAsk(button: Button): boolean {
    const dialog = button.confirm;
    if (dialog === undefined) return true;
    return (
      dialog.title.length <= sizes.confirmTitleLength &&
      dialog.text.length <= sizes.confirmTextLength &&
      dialog.confirm.length <= sizes.confirmButtonLength &&
      dialog.deny.length <= sizes.confirmButtonLength
    );
  }

  /**
   * `lines` when they hold at most `budget` characters together. Otherwise the longest of them
   * are cut to one common length: the largest at which the lines, each counted as no longer than
   * that, hold the budget, and one character where even that is too much. A line that is no
   * longer than the common length stays whole.
   */
  function within(lines: string[], budget: number): string[] {
    const held = (longest: number): number => {
      let total = 0;
      for (const line of lines) total += Math.min(line.length, longest);
      return total;
    };
    let tooLong = 0;
    for (const line of lines) tooLong = Math.max(tooLong, line.length);
    if (held(tooLong) <= budget) return lines;
    let common = 1;
    while (tooLong - common > 1) {
      const middle = Math.floor((common + tooLong) / 2);
      if (held(middle) <= budget) common = middle;
      else tooLong = middle;
    }
    return lines.map((line) => cutLine(line, common));
  }

  /**
   * The header and the lines of a card as they fit into one message, and the room they leave
   * for code. The one place that makes a card fit; `buildCard` asks it, and a builder that
   * carries code asks it first to learn its room.
   *
   * 1. A line that is absent or blank is dropped, and every other line is cut to the size of a
   *    line (`cutLine`).
   * 2. A header that is not blank is clipped to the size of a header. Where the whole card
   *    leaves less beside the longest mention and a space, `reserve` and one character of each
   *    line, the header is clipped to that: it gives way before a line or the code is lost.
   * 3. The lines together get what the whole card may hold, less the longest mention and a
   *    space, the header, and `reserve` characters for code. Where they hold more, the longest
   *    of them are cut (`within`).
   * 4. The room for code is what then is left of the whole, and never more than `code` may hold.
   *
   * Fitting what fits changes nothing, so the lines of a card can be fitted a second time.
   *
   * @param reserve Characters the code of the card needs at least.
   */
  function fit(
    header: string | undefined,
    lines: readonly (string | undefined)[],
    reserve: number,
  ): { header: string | undefined; lines: string[]; room: number } {
    const kept: string[] = [];
    for (const line of lines) {
      if (line !== undefined && line.trim() !== '') kept.push(cutLine(line, sizes.lineLength));
    }
    const beside = sizes.totalLength - (profile.mention.longest + 1);
    const headerRoom = Math.max(1, Math.min(sizes.headerLength, beside - reserve - kept.length));
    const shown = header !== undefined && header.trim() !== '' ? clip(header, headerRoom) : undefined;
    const spare = beside - (shown === undefined ? 0 : shown.length);
    const fitted = within(kept, spare - reserve);
    let used = 0;
    for (const line of fitted) used += line.length;
    return { header: shown, lines: fitted, room: Math.max(0, Math.min(sizes.codeLength, spare - used)) };
  }

  /**
   * Assemble a card: drop empty lines, make the header and the lines fit beside the code
   * (`fit`), cut a fallback that is too long for the chat service, and leave out a button that
   * cannot carry its id or cannot ask its question. A card that can ask by a second tap
   * (`parts.question`) is fitted with the line of its question as its last line, and shows that
   * line only while it asks: the card and the card that asks are the same in every other line.
   * It asks with its buttons: where they cannot carry their id, none is left to answer, and the
   * card is built without the line of the question.
   */
  function buildCard(parts: CardParts): Card {
    const code = parts.code !== undefined && parts.code.trim() !== '' ? parts.code : undefined;
    const asks = parts.question;
    const fitted = fit(
      parts.header,
      asks === undefined ? parts.lines : [...parts.lines, asks.line],
      code === undefined ? 0 : code.length,
    );
    const buttons = (parts.buttons ?? []).filter((button) => carriesItsId(button) && canAsk(button));
    const card: Card = {
      fallback: cutLine(parts.fallback.trim(), sizes.fallbackLength) || '알림',
      // The line of a question is never blank, so it is the last of the lines that were fitted.
      lines:
        asks === undefined || (asks.asked && buttons.length > 0) ? fitted.lines : fitted.lines.slice(0, -1),
    };
    if (fitted.header !== undefined) card.header = fitted.header;
    if (code !== undefined) card.code = code;
    if (buttons.length > 0) card.buttons = buttons;
    return card;
  }

  /**
   * Whether preformatted text can show `text` whole: the chat service shows a run of three
   * backticks as written (`limits.fenceInCode`), or the text holds none.
   */
  function holds(text: string): boolean {
    return profile.limits.fenceInCode || !text.includes(FENCE);
  }

  /**
   * `text` as far as preformatted text can show it: all of it, or its start in front of the
   * first run of three backticks, without the white space that start ends in.
   */
  function upToFence(text: string): string {
    return holds(text) ? text : text.slice(0, text.indexOf(FENCE)).trimEnd();
  }

  /**
   * `text` as preformatted text can show it whole: as it is where preformatted text holds it,
   * and otherwise with its runs of three backticks as the chat profile writes them there
   * (`card.unfenced`), which is as long. Under a chat profile that has no such writer the text
   * stays as it is, and under one whose writer leaves such a run, a run is left: whoever shows
   * the text then cuts it in front of that run (`upToFence`).
   */
  function unfenced(text: string): string {
    return holds(text) || markup.unfenced === undefined ? text : markup.unfenced(text);
  }

  // ----------------------------------------------------------------------------- a question by a second tap

  /**
   * The line of a card that asks by a second tap: the title of the question in bold, and its
   * text. The words are the bridge's own and hold nothing the chat service acts on.
   */
  function questionLine(question: Question): string {
    return `❓ ${markup.bold(`${question.title}:`)} ${question.text}`;
  }

  /**
   * The two buttons of a card that asks by a second tap, which stand in the place of its
   * buttons: the one that cancels first, then the click that is confirmed, each with the word
   * the dialog has for it. Both carry `id`, as the buttons they stand for do.
   *
   * @param click The action id of the click itself, and the style of its button.
   */
  function questionButtons(
    cancel: string,
    click: { actionId: string; style: NonNullable<Button['style']> },
    id: string,
    question: Question,
  ): Button[] {
    return [
      { actionId: cancel, value: id, label: question.deny },
      { actionId: click.actionId, value: id, label: question.confirm, style: click.style },
    ];
  }

  /**
   * The buttons of an approval card that offers its third choice by a second tap. The card that
   * asks has the two buttons of the question and no other. Otherwise it has one button for every
   * choice that is offered, in the order of `CHOICES`, and the one of the third choice only asks.
   */
  function twoTapButtons(context: ApprovalContext, escalation: boolean, asked: boolean): Button[] {
    const { approvalId } = context;
    if (asked) {
      return questionButtons(
        QUESTION_ACTIONS.cancelApproveAndAuto,
        // The click approves the request, so its button looks as the approve button does.
        { actionId: ACTIONS.approveAndAuto, style: escalation ? 'danger' : 'primary' },
        approvalId,
        APPROVE_AUTO_QUESTION,
      );
    }
    const offers = listOf(context.offers);
    return CHOICES.filter((choice) => offers.includes(choice)).map((choice) =>
      choice === 'approve_auto'
        ? { actionId: QUESTION_ACTIONS.askApproveAndAuto, value: approvalId, label: APPROVE_AUTO_LABEL }
        : approvalButton(choice, approvalId, escalation),
    );
  }

  // ----------------------------------------------------------------------------- session cards

  /**
   * The session header posted when a task is accepted.
   *
   * Guarantees: shows the agent, the machine, the project or directory (relative to home as `~/...`
   * when it lies inside it), the mode, and that a reply in the thread continues the task. Its one
   * button switches to the other mode and carries the session id; switching to automatic asks for
   * confirmation and is offered in `ask` mode only, so a mode this version does not know shows the
   * switch to `ask`. Where automatic mode cannot be used (`autoAvailable` is anything but `true` or
   * absent) the switch to it is not offered, and a card in `ask` mode has no button.
   *
   * Under a chat profile that confirms by a second tap, the button that offers the switch to
   * automatic carries no dialog and only asks (`QUESTION_ACTIONS.askAuto`). The card that asks
   * (`asking` is exactly `true`, on a card that offers that switch) is that card with one line
   * more, the last, which says what automatic mode means, and with two buttons in the place of
   * the one: the first cancels (`QUESTION_ACTIONS.cancelAuto`), and the second is the switch
   * (`ACTIONS.setAuto`). Both carry the session id.
   */
  function controlCard(view: SessionView): Card {
    const fields = fieldsOf(view);
    const agent = agentLabel(fields.agent);
    const directory = displayPath(fields.cwd, fields.home);
    const mode = modeLabel(fields.mode);
    const applies = fields.modeApplies === 'next_turn' ? ' (다음 턴부터 적용)' : '';
    const hint = modeHint(fields.mode);
    const place =
      fields.project === undefined
        ? `디렉터리 ${codeSpan(directory)}`
        : `프로젝트 ${codeSpan(fields.project, 60)} · ${codeSpan(directory)}`;
    const parts: CardParts = {
      fallback: `${inertLine(fields.machine, 60)} · ${agent} · ${inertLine(directory, 120)} · ${mode} 모드`,
      header: `${agent} · ${plainName(fields.machine)}`,
      lines: [
        place,
        `모드: ${markup.bold(mode)}${applies}${hint === undefined ? '' : ` · ${hint}`}`,
        '이 스레드에 답글을 달면 작업을 이어갑니다.',
      ],
    };
    // Whether the card offers the switch to automatic mode by a button that only asks.
    if (!twoTaps || fields.mode !== 'ask' || !offersAuto(fields.autoAvailable)) {
      return buildCard({
        ...parts,
        buttons: modeButtons(fields.mode, fields.sessionId, fields.autoAvailable),
      });
    }
    const asked = fields.asking === true;
    return buildCard({
      ...parts,
      question: { line: questionLine(AUTO_QUESTION), asked },
      buttons: asked
        ? questionButtons(
            QUESTION_ACTIONS.cancelAuto,
            { actionId: ACTIONS.setAuto, style: 'primary' },
            fields.sessionId,
            AUTO_QUESTION,
          )
        : [{ actionId: QUESTION_ACTIONS.askAuto, value: fields.sessionId, label: TO_AUTO_LABEL }],
    });
  }

  /**
   * The single message edited in place while a turn runs.
   *
   * Guarantees: its size does not depend on the length of the turn. It shows the phase, the number
   * of steps and failures, the queue position while queued, the last five steps with a status mark,
   * and at most one line of narration. The elapsed time is shown for a running turn only, whose
   * card is redrawn as time passes; a task that waits (in the queue, for its agent, for the owner)
   * or is being stopped shows none, because nothing would keep it true. Step labels and narration are agent text
   * and are made inert. Buttons: stop, and the switch to the other mode; both carry the session id.
   * The switch to automatic is left out where automatic mode cannot be used (`autoAvailable` is
   * anything but `true` or absent), and under a chat profile that confirms by a second tap: this
   * message is drawn again every few seconds and would lose the question, so the switch is
   * offered on the control card there. A phase or a step status that is none of the known ones
   * is shown as unknown.
   *
   * While the task is being stopped (`stopping` is exactly `true`) the card says so in place of the
   * phase and the queue position, and has no buttons: a second stop would have nothing to do, and a
   * mode switch nothing to act on.
   */
  function activityCard(view: ActivityView): Card {
    const fields = fieldsOf(view);
    const steps = recordsOf(fields.steps);
    const stopping = fields.stopping === true;
    const total = whole(fields.totals?.steps ?? steps.length);
    const failed = whole(fields.totals?.failed ?? steps.filter((step) => step.status === 'failed').length);
    const { mark, label } = stopping
      ? STOPPING_STATUS
      : own(PHASE_STATUS, fields.phase, PHASE_STATUS_UNKNOWN);
    const facts = [label, ...activityFacts(fields, total, failed, stopping)];
    const shown = steps.slice(-ACTIVITY_STEPS_SHOWN);
    const earlier = total - shown.length;
    const note = fields.note === undefined ? '' : inertLine(fields.note, 300);
    return buildCard({
      fallback: facts.join(' · '),
      lines: [
        [`${mark} ${markup.bold(label)}`, ...facts.slice(1)].join(' · '),
        earlier > 0 ? `… 이전 단계 ${count(earlier)}개` : undefined,
        ...shown.map((step) => {
          const stepMark = own(STEP_MARK, step.status, STEP_MARK_UNKNOWN);
          return `${stepMark} ${inertLine(step.label, 120) || '(이름 없는 단계)'}`;
        }),
        note === '' ? undefined : `💬 ${note}`,
      ],
      buttons: stopping
        ? []
        : [
            stopButton(fields.sessionId),
            // The switch to automatic mode by a second tap is the control card's to offer.
            ...(twoTaps && fields.mode === 'ask'
              ? []
              : modeButtons(fields.mode, fields.sessionId, fields.autoAvailable)),
          ],
    });
  }

  /**
   * The final state of the activity message.
   *
   * Guarantees: shows the outcome, the duration, the step count and the token counts. A cost is
   * shown only when it is a positive number and is always labelled as an estimate. No buttons: the
   * turn is over. An outcome that is none of the four reads as unknown, never as completed.
   */
  function finishedActivity(view: FinishedView): Card {
    const fields = fieldsOf(view);
    const { mark, label } = own(OUTCOME, fields.outcome, OUTCOME_UNKNOWN);
    const facts = `${formatDuration(fields.durationMs)} · 단계 ${count(fields.stepCount)}개`;
    const usage = [
      `토큰 입력 ${count(fields.inputTokens)} · 출력 ${count(fields.outputTokens)}`,
      costText(fields.costUsd),
    ];
    return buildCard({
      fallback: `${label} · ${facts}`,
      lines: [
        `${mark} ${markup.bold(label)} · ${facts}`,
        usage.filter((part) => part !== undefined).join(' · '),
      ],
    });
  }

  // ----------------------------------------------------------------------------- approvals

  const ESCALATION_WARNING: Readonly<Record<AgentKind, string>> = {
    claude: `⚠️ ${markup.bold('샌드박스 밖 실행 요청입니다.')} 승인하면 이 명령은 샌드박스 밖에서 실행되어, 자격증명을 포함해 이 계정이 접근할 수 있는 모든 것에 접근할 수 있습니다.`,
    codex: `⚠️ ${markup.bold('경계 밖 쓰기 요청입니다.')} 승인하면 이 명령은 보호 경로를 제외한 어디에나 쓸 수 있습니다.`,
  };

  /** The host and paths a request names, as one line; undefined when it names none. */
  function targetLine(request: PermissionRequest, home: string | undefined): string | undefined {
    const parts: string[] = [];
    if (typeof request.host === 'string' && request.host !== '')
      parts.push(`호스트 ${codeSpan(request.host)}`);
    const paths = listOf(request.paths).map((path) => displayPath(path, home));
    if (paths.length > 0) parts.push(`경로 ${nameList(paths, PATHS_SHOWN, PATH_LIMIT)}`);
    return parts.length > 0 ? `대상: ${parts.join(' · ')}` : undefined;
  }

  /** The line that says where a request runs, marked as a warning when that is outside the session's directory. */
  function runsInLine(where: Elsewhere, home: string | undefined): string {
    const shown = codeSpan(displayPath(where.path, home), PATH_LIMIT);
    return where.outside
      ? `⚠️ ${markup.bold('실행 위치가 세션 디렉터리 밖입니다:')} ${shown}`
      : `실행 위치: ${shown}`;
  }

  /**
   * The longest start of `text` whose written length is at most `budget`, ended at a line break
   * when one is near. Found by halving: inert text is never written shorter than its beginning
   * (`card.inert`), and no start of more than `budget` characters can fit.
   */
  function headWithin(text: string, budget: number): string {
    let fits = 0;
    let tooLong = Math.min(text.length, Math.max(0, Math.floor(budget))) + 1;
    while (tooLong - fits > 1) {
      const middle = Math.floor((fits + tooLong) / 2);
      if (writtenLength(text.slice(0, middle)) <= budget) fits = middle;
      else tooLong = middle;
    }
    return headOf(text, fits);
  }

  /** A marked excerpt of a detail that is too long to show whole, or that preformatted text cannot hold. */
  function excerptOf(text: string, room: number): string {
    // The mark is longest when it names the whole text as shown, so this much room always holds it.
    const longestMark = excerptMark(text.length, text.length).length;
    const head = headWithin(upToFence(text), Math.min(EXCERPT_LIMIT, room - longestMark)).trimEnd();
    return head + excerptMark(text.length, head.length);
  }

  /** The request in one line: its summary, or the tool or kind when the agent gave none. */
  function requestSummary(request: PermissionRequest): string {
    return inertLine(request.summary) || inertLine(request.tool, 60) || KIND_LABEL[knownKind(request.kind)];
  }

  /**
   * Who asks, for what kind of action, with which tool, in which session directory, and in which
   * mode. The directory is named as the session's when the request runs somewhere else.
   */
  function requestFacts(request: PermissionRequest, context: ApprovalContext, elsewhere: boolean): string {
    return [
      agentLabel(context.agent),
      KIND_LABEL[knownKind(request.kind)],
      `도구 ${codeSpan(request.tool, 60)}`,
      `${elsewhere ? '세션 디렉터리' : '디렉터리'} ${codeSpan(displayPath(context.cwd, context.home))}`,
      `${modeLabel(context.mode)} 모드`,
    ].join(' · ');
  }

  /**
   * What the owner must know about the detail below the lines: that invisible characters were
   * removed, that there is none, or that it is an excerpt of the file named `attached`.
   */
  function detailNotes(detail: { text: string; hidden: number }, attached: string | undefined): string[] {
    const notes: string[] = [];
    if (detail.hidden > 0) {
      notes.push(
        `⚠️ 보이지 않는 제어 문자 ${count(detail.hidden)}개를 지우고 표시했습니다. 실제 요청에는 들어 있습니다.`,
      );
    }
    if (detail.text.trim() === '') notes.push('상세 내용이 없습니다.');
    if (attached !== undefined) {
      notes.push(
        `📎 전체 내용(${count(detail.text.length)}자)은 이 스레드에 올린 첨부 파일 ${codeSpan(attached)}에 있습니다. 아래는 앞부분 발췌이니 승인하기 전에 파일을 확인하세요.`,
      );
    }
    return notes;
  }

  /**
   * The message that asks the owner to approve or deny one request.
   *
   * Guarantees:
   * - The owner can see everything they approve. A detail of at most `INLINE_DETAIL_LIMIT` that
   *   the card has room for beside its lines is the card's `code`, whole. A longer one, and one
   *   that preformatted text cannot hold (a run of three backticks, where `limits.fenceInCode` is
   *   false), comes back as `attachment` (the complete detail, to be shared in the thread before
   *   the card is posted); the card then shows an excerpt that says where it stops, and a line
   *   saying that the full text is in the attached file in this thread. The excerpt is as long as
   *   the card has room for, at most 1,500 characters, and ends in front of such a run. A detail
   *   that shows nothing (whitespace, however much of it) is no detail: the card says that there
   *   is none, and no file is made of it.
   * - The card keeps room for the detail ahead of its lines: a third of the whole card and the
   *   mark of an excerpt, never more than code may hold ("Sizes" at the top of this file). Where
   *   the lines would leave less, the longest of them are cut, visibly, and none is dropped. So
   *   the card has that room for a detail, and the excerpt of a longer one has that third to
   *   fill, however long the summary, the tool, the host and the paths are.
   * - Invisible characters are removed from everything shown, the attached file included. For the
   *   detail the card says how many were removed and that the real request holds them.
   * - The card shows the request summary, the agent, the kind of request, the tool, the directory of
   *   the session and any host or paths the request names (the first three paths, the rest counted);
   *   all agent text in lines is inert, and text that is cut ends in a visible `…`.
   * - The owner can see where it runs. When the request names the directory it runs in
   *   (`request.cwd`) and that is not the directory of the session, a line of its own directly under
   *   the facts shows it, and the facts name the other one as the session's directory. The line is a
   *   warning unless the spelling shows that the place lies inside the session's directory: the
   *   shell of an agent moves with `cd` without asking, and a command approved for another
   *   directory than the owner had in mind is the classic accident. The comparison is one of
   *   spellings; no file system is asked. A directory that is not text, or is empty, names no
   *   place and gets the warning, also when the directory of the session is not known.
   * - An agent it does not know gets the Claude warning, the stronger of the two.
   * - A request that leaves the sandbox boundary (`escalation` is anything but `false`) starts with a
   *   warning written for the agent: for Claude, that the command runs outside the sandbox with access
   *   to everything the account can reach, credentials included; for Codex, that it may write
   *   anywhere except protected paths.
   * - The buttons are exactly the choices `context.offers` holds, each once, in the order approve,
   *   deny, "approve, then automatic" (with a confirm dialog), and carry the approval id only.
   *   Neither the mode nor the escalation decides which buttons there are; an escalation only gives
   *   the approve button the `danger` style. What is offered and is no choice gives no button, and
   *   offers that are not a list give none: a reply in the thread can still deny. Where the
   *   dialog of the third choice does not fit the sizes of the chat profile, that button is left
   *   out.
   * - Under a chat profile that confirms by a second tap, the button of the third choice carries
   *   no dialog and only asks (`QUESTION_ACTIONS.askApproveAndAuto`). The card that asks
   *   (`context.asking` is exactly `true`, on a card that offers that choice) is that card with
   *   one line more, the last, which says what the choice means, and with exactly two buttons in
   *   the place of its buttons: the first cancels (`QUESTION_ACTIONS.cancelApproveAndAuto`), and
   *   the second is the choice (`ACTIONS.approveAndAuto`), in the style of the approve button.
   *   Both carry the approval id. The card is measured with that line whether or not it asks, so
   *   both show the same of the detail and come with the same `attachment`.
   * - The fallback is `<machine>: 승인 필요 - <summary>`.
   */
  function approvalCard(request: PermissionRequest, context: ApprovalContext): ApprovalMessage {
    const asked = fieldsOf(request);
    const where = fieldsOf(context);
    const escalation = asked.escalation !== false;
    const detail = sanitizeCode(asked.detail);
    const fileName = `approval-${knownKind(asked.kind)}.txt`;
    const summary = requestSummary(asked);
    const elsewhere = runsElsewhere(asked, where);
    const header = '승인 필요';
    // The line of the question, where the card offers its third choice by a second tap.
    const question =
      twoTaps && listOf(where.offers).includes('approve_auto')
        ? questionLine(APPROVE_AUTO_QUESTION)
        : undefined;
    /** The lines a card is measured with: the ones it shows, and below them the line of its question where it can ask. */
    const measured = (shown: (string | undefined)[]): (string | undefined)[] =>
      question === undefined ? shown : [...shown, question];
    /** The lines of the card: those of a card that shows the detail whole, or an excerpt of the file named. */
    const linesWith = (attached: string | undefined): (string | undefined)[] => [
      escalation ? own(ESCALATION_WARNING, where.agent, ESCALATION_WARNING.claude) : undefined,
      `요청: ${summary}`,
      requestFacts(asked, where, elsewhere !== undefined),
      elsewhere === undefined ? undefined : runsInLine(elsewhere, where.home),
      targetLine(asked, where.home),
      ...detailNotes(detail, attached),
      '답글을 달면 그 내용을 사유로 이 요청을 거부합니다.',
    ];
    // The room that is kept for the detail ahead of the lines: its share of the card and the mark
    // of an excerpt at its longest, so that an excerpt always has room for its mark.
    const longestMark = excerptMark(detail.text.length, detail.text.length).length;
    const kept = detailShare + longestMark;
    /** How long a detail may be, written, to be shown whole: no longer than the room the lines leave it. */
    const inlineLimit = (): number =>
      Math.min(INLINE_DETAIL_LIMIT, fit(header, measured(linesWith(undefined)), kept).room);
    const inline =
      detail.text.trim() === '' ||
      (holds(detail.text) &&
        // Written text is never shorter than the text, so a long detail is not written to be measured.
        detail.text.length <= INLINE_DETAIL_LIMIT &&
        writtenLength(detail.text) <= inlineLimit());
    const lines = linesWith(inline ? undefined : fileName);
    const parts: CardParts = {
      fallback: `${inertLine(where.machine, 60)}: 승인 필요 - ${summary}`,
      header,
      lines,
      code: inline ? detail.text : excerptOf(detail.text, fit(header, measured(lines), kept).room),
    };
    const card =
      question === undefined
        ? buildCard({ ...parts, buttons: approvalButtons(where, escalation) })
        : buildCard({
            ...parts,
            question: { line: question, asked: where.asking === true },
            buttons: twoTapButtons(where, escalation, where.asking === true),
          });
    return inline ? { card } : { card, attachment: { name: fileName, content: detail.text } };
  }

  /**
   * The one line that replaces an approval card once it is decided.
   *
   * Guarantees: one line naming the outcome and the request summary, made inert; no buttons, no code.
   * `allowed` says that the request runs because the session was switched to automatic mode, not
   * because the owner approved it. `cancelled` says that the request no longer exists and names no
   * cause: the task was stopped, the bridge restarted, the agent took the request back or its turn
   * ended, and where a cause matters the thread has a message of its own for it. An outcome that is
   * none of the six reads as unknown, never as approved.
   *
   * @param rule The policy rule that decided, when the policy did and not the owner. With it a
   *   denial reads as the policy's: the owner approved and the policy refused at that moment, or
   *   the request was judged again after a mode switch. `protected-path` and
   *   `escalation-unavailable` are named in a few words; any other rule is not. The rule changes
   *   nothing about another outcome: a request that was approved or allowed has run, whatever rule
   *   is named with it. A rule that is not text, or is blank, is no rule.
   */
  function approvalResolved(outcome: ApprovalOutcome, summary: string, rule?: string): Card {
    const how =
      outcome === 'denied' && namesRule(rule)
        ? deniedByPolicy(rule)
        : own(RESOLVED, outcome, RESOLVED_UNKNOWN);
    const line = `${how} · ${inertLine(summary, 200) || '요청'}`;
    return buildCard({ fallback: line, lines: [line] });
  }

  // ----------------------------------------------------------------------------- errors and stops

  /**
   * The text of a driver or an agent about a failure, as `code`: invisible characters removed, the
   * white space around it dropped, and cut to `ERROR_MESSAGE_LIMIT` characters, or to the room
   * the card has beside `lines`, with a visible mark. Where preformatted text cannot hold a run of
   * three backticks, the cut lies in front of the first such run, and the mark stands alone when
   * nothing stands in front of it.
   */
  function failureCode(message: string, lines: readonly (string | undefined)[]): string {
    const detail = sanitizeCode(message).text.trim();
    // Room for the mark, the line break in front of it and one character is kept free of the lines.
    const { room } = fit(undefined, lines, FAILURE_CUT_MARK.length + 2);
    if (holds(detail) && detail.length <= Math.min(ERROR_MESSAGE_LIMIT, room)) return detail;
    const shown = Math.min(ERROR_MESSAGE_LIMIT, room - FAILURE_CUT_MARK.length - 1);
    const head = clip(upToFence(detail), shown);
    return head === '' ? FAILURE_CUT_MARK : `${head}\n${FAILURE_CUT_MARK}`;
  }

  /**
   * The message posted when a turn fails, hits a limit or is stopped.
   *
   * Guarantees: one fixed Korean sentence per error class, which is also the fallback. `message`
   * (from the agent or its driver) is shown as preformatted text, cut to 1,000 characters, or to
   * what the card has room for, with a visible mark. Buttons carry the session id: continue for
   * every class but `credentials`, and start fresh for `limit`, `interrupted` and `unknown`.
   * `credentials` stands for credentials and for a model that the model service refuses; it has no
   * buttons, because nothing the owner can click repairs either. A failure of the model service
   * (`throttled`, `server`) or of the network may pass when tried again, so it offers to continue
   * and nothing else.
   */
  function errorCard(errorClass: ErrorClass, message: string, sessionId: string): Card {
    const { text, resume, fresh } = own(ERRORS, errorClass, ERRORS.unknown);
    const lines = [`⚠️ ${text}`];
    return buildCard({
      fallback: text,
      lines,
      code: failureCode(message, lines),
      buttons: sessionButtons(sessionId, resume, fresh),
    });
  }

  /**
   * The message that says why a task stopped.
   *
   * Guarantees: one fixed Korean sentence per reason, which is also the fallback, and a line that
   * says how the task goes on: by a reply in the thread, and after a shutdown by the continue button
   * or a reply once the bridge is back. The card for a shutdown is posted while the bridge goes
   * down, so it says that the bridge is restarting and never that it has restarted. Every reason
   * offers to continue; a stop the owner asked for and a turn that ran past its time limit also
   * offer to start afresh. Buttons carry the session id. A reason that is none of the four names no
   * cause and keeps both buttons. No code: nothing here is agent text.
   *
   * @param undelivered How many messages of the owner were accepted and not carried out. With at least one, a
   *   line between the two says how many and that continuing hands them to the agent first. A
   *   value that is not a number of at least one adds no line.
   * @param lost What the stop took with it: a line each for waiting messages it dropped and for
   *   messages the agent may not have read, where their number is at least one.
   */
  function stoppedCard(
    reason: StoppedReason,
    sessionId: string,
    undelivered: number = 0,
    lost: Lost = {},
  ): Card {
    const { text, fresh, next } = own(STOPPED, reason, STOPPED_UNKNOWN);
    const taken = fieldsOf(lost);
    return buildCard({
      fallback: text,
      lines: [
        `⏹️ ${text}`,
        heldLine(undelivered, HELD_GO_FIRST),
        droppedLine(taken.dropped),
        unreadLine(taken.unread),
        next,
      ],
      buttons: sessionButtons(sessionId, true, fresh),
    });
  }

  /**
   * The message for a stop of the owner that found a task which had not begun: nothing of it ever
   * reached an agent, so there is nothing to continue.
   *
   * Guarantees: says that the task was cancelled before it began and how to ask for it again; a
   * line says how many waiting messages went with it when `dropped` is at least one. No buttons:
   * there is nothing to continue, and a continue asked for all the same starts nothing and is
   * answered with `notices.nothingToContinue`. No code.
   */
  function cancelledBeforeStart(dropped: number = 0): Card {
    const others = whole(dropped);
    return notice('⏹️ 아직 시작하지 않은 작업을 취소했습니다.', [
      others > 0 ? `함께 대기하던 메시지 ${count(others)}개도 취소했습니다.` : undefined,
      '아직 필요하면 새 메시지로 다시 보내 주세요.',
    ]);
  }

  /**
   * The message posted when the agent process ended without being asked to.
   *
   * Guarantees: says that the process ended unexpectedly; `message`, the driver's text, is shown as
   * preformatted text, cut like the message of `errorCard`. One button, which carries the session
   * id: continue, or start afresh when the conversation is lost. A lost conversation is said to be
   * one, with the way to a new one in place of the line about a reply.
   *
   * @param options `lost`: the conversation cannot be continued; only exactly `true` counts, so a
   *   card never offers to drop a conversation that can go on. `undelivered`: how many messages
   *   were accepted and not carried out; with at least one, a line says how many and what becomes of
   *   them: continuing hands them over first, starting afresh begins the new conversation with them.
   *   `unread`: how many messages were handed to the agent behind the one that began the turn
   *   that was cut; with at least one, a line says that the agent may not have read them.
   *   `dropped`: how many waiting messages a stop of the owner took back before the agent had
   *   ended; with at least one, a line says so.
   */
  function diedCard(
    message: string,
    sessionId: string,
    options: { lost: boolean; undelivered: number; unread?: number; dropped?: number },
  ): Card {
    const fields = fieldsOf(options);
    const lost = fields.lost === true;
    const text = lost
      ? '에이전트 프로세스가 예기치 않게 종료되었고, 이 대화는 더 이어갈 수 없습니다.'
      : '에이전트 프로세스가 예기치 않게 종료되었습니다.';
    const lines = [
      `⚠️ ${text}`,
      heldLine(fields.undelivered, lost ? HELD_START_AFRESH : HELD_GO_FIRST),
      droppedLine(fields.dropped),
      unreadLine(fields.unread),
      lost ? `새로 시작 버튼이나 ${codeSpan('!new')}로 새 대화를 시작해 주세요.` : REPLY_CONTINUES,
    ];
    return buildCard({
      fallback: text,
      lines,
      code: failureCode(message, lines),
      buttons: sessionButtons(sessionId, !lost, lost),
    });
  }

  /**
   * The message posted when the agent of a session could not be started.
   *
   * Guarantees: says so; `message`, the reason as the runner or the launch of the session gave it,
   * is shown as preformatted text, cut like the message of `errorCard`. With `undelivered` of at least one, a
   * line says how many messages of the owner were accepted and not carried out and that continuing hands them
   * over first. One button, continue, which carries the session id; a reply in the thread goes on
   * with the task as well. Where the task has neither a conversation nor a waiting message, the
   * button is answered with `notices.nothingToContinue` and a reply begins a conversation with the
   * reply alone.
   *
   * The card promises that the thread goes on, so it is for a failure that a later try can get
   * past. A thread whose project is no longer in the configuration is not such a one: the bridge
   * opens no agent for it, and what the owner does there is answered with `notices.projectGone`,
   * which promises nothing.
   */
  function openFailedCard(message: string, sessionId: string, undelivered: number): Card {
    const text = '에이전트를 시작하지 못했습니다.';
    const lines = [`⚠️ ${text}`, heldLine(undelivered, HELD_GO_FIRST), REPLY_CONTINUES];
    return buildCard({
      fallback: text,
      lines,
      code: failureCode(message, lines),
      buttons: sessionButtons(sessionId, true, false),
    });
  }

  /**
   * The message posted once the bridge is back from a crash or a restart, in the thread of a session
   * that the run before left at work: busy, or with a turn whose end the owner was never told.
   *
   * Guarantees: says that the bridge restarted, and that the turn in progress was interrupted unless
   * `what.cut` is exactly `false`: a turn that may have been cut is not passed over in silence. With
   * `what.undelivered` of at least one, a line says how many messages of the owner were accepted and not carried
   * out and that continuing hands them over first. One button, continue, which carries the session
   * id; a reply in the thread goes on with the task as well. Where the task has neither a
   * conversation nor a waiting message, the button is answered with `notices.nothingToContinue`
   * and a reply begins a conversation with the reply alone. No code: nothing here is agent text.
   */
  function restartCard(sessionId: string, what: { cut: boolean; undelivered: number }): Card {
    const fields = fieldsOf(what);
    const text = fields.cut === false ? RESTARTED_BETWEEN_TURNS : RESTARTED;
    return buildCard({
      fallback: text,
      lines: [`🔄 ${text}`, heldLine(fields.undelivered, HELD_GO_FIRST), REPLY_CONTINUES],
      buttons: sessionButtons(sessionId, true, false),
    });
  }

  /**
   * The last state of an activity message that ended without a turn to report: `finishedActivity`
   * is the one for a turn that ended with its numbers.
   *
   * Guarantees: one line that names how it ended, which is also the fallback. No buttons and no
   * code. A reason that is none of the three reads as unknown, never as completed.
   */
  function endedActivity(reason: EndedReason): Card {
    const { mark, label } = own(ENDED, reason, OUTCOME_UNKNOWN);
    return buildCard({ fallback: label, lines: [`${mark} ${markup.bold(label)}`] });
  }

  // ----------------------------------------------------------------------------- answers without Markdown

  /**
   * The room for a text of `length` characters that is shown as plain text. It fills `code`, and
   * the card holds its two lines and, once `withMention` was applied, the line of a mention
   * besides: all of it has to stay within `limits.card.totalLength`. The lines leave room for the
   * mark of a cut at its longest.
   */
  function plainTextRoom(length: number): number {
    return fit(undefined, [PLAIN_TEXT_NOTE, PLAIN_TEXT_CUT_NOTE], cutMark(length, length).length).room;
  }

  /**
   * An answer the chat service refused as Markdown, as text it cannot refuse for its markup.
   *
   * Guarantees:
   * - The text is the card's `code`: preformatted, so nothing in it acts as markup. Invisible
   *   characters, the blank lines it starts with and the whitespace it ends in are removed, and
   *   every line ending is written as a line feed (`sanitizeCode`); nothing visible is changed
   *   but what the next point names. A line above it says that formatting was not applied.
   * - Where preformatted text cannot hold a run of three backticks (`limits.fenceInCode` is
   *   false), every such run of the text is shown as the chat profile writes it there
   *   (`card.unfenced`): in as many characters, so a block of code in an answer keeps its place
   *   and the text is as long as it was.
   * - A text longer than `code` may be (`limits.card.codeLength`), or than the card has room for
   *   beside its lines and the line of a mention (`limits.card.totalLength`), is cut so that it fits
   *   together with a mark at its end that says how much of it is shown; the cut lies at a line
   *   break when that keeps at least half of what fits, and a second line of the card says that the
   *   end is missing. A piece of an answer is never that long (`ChatProfile.answer`). Under a
   *   chat profile that does not write a run of three backticks for preformatted text although
   *   that text cannot hold one, the text is cut in front of the run in the same way.
   * - The fallback is the first line of the text that is not blank, made inert.
   * - A blank text, and a value that is not text, gives a card that says there is nothing to show.
   *
   * @param text The answer, a piece of it, or the summary that goes with its file. It need not be
   *   neutralised first. `present.ts` hands in a piece or a summary as it would have been posted,
   *   which is neutralised: where the agent wrote a chat token outside code, the card then shows
   *   what the neutraliser put in its place, as it is written.
   */
  function plainTextCard(text: string): Card {
    const body = withoutBlankEdges(sanitizeCode(text).text);
    if (body === '') return notice('표시할 내용이 없습니다.');
    const lineEnd = body.indexOf('\n');
    const fallback = inertLine(lineEnd === -1 ? body : body.slice(0, lineEnd));
    const shown = unfenced(body);
    const room = plainTextRoom(shown.length);
    if (holds(shown) && shown.length <= room) {
      return buildCard({ fallback, lines: [PLAIN_TEXT_NOTE], code: shown });
    }
    // The mark is longest when it names the largest count that can be shown, so this much room always holds it.
    const head = headOf(upToFence(shown), room - cutMark(shown.length, room).length);
    return buildCard({
      fallback,
      lines: [PLAIN_TEXT_NOTE, PLAIN_TEXT_CUT_NOTE],
      code: head + cutMark(shown.length, head.length),
    });
  }

  /**
   * The last resort when an answer could not be posted in any form.
   *
   * Guarantees: three short lines of fixed text and one id, no code and no buttons, so that the chat
   * service has nothing to refuse. It says that the answer could not be posted, shows the session id
   * as inert inline code, and says that a reply in the thread can ask for the answer again.
   */
  function unpostableCard(sessionId: string): Card {
    return notice('답변을 채팅에 게시하지 못했습니다.', [
      `세션 ID: ${codeSpan(sessionId, 80)}`,
      '이 스레드에 답글을 달아 답변을 다시 요청할 수 있습니다.',
    ]);
  }

  // ----------------------------------------------------------------------------- the choice of a project

  /**
   * The line about the projects a card does not list. Where one of them can be used it says how
   * such a project is chosen; either way it says where all of them are listed.
   */
  function restLine(rest: number, choosable: boolean): string {
    const listed = `전체 목록은 ${codeSpan('!projects')}로 봅니다.`;
    return choosable
      ? `나머지 ${count(rest)}개는 메시지 앞에 ${codeSpan('[별칭]')}을 붙여 고릅니다. ${listed}`
      : `나머지 ${count(rest)}개는 지금 쓸 수 없습니다. ${listed}`;
  }

  /** The lines of one card that name a project: the question, the line about the rest and the line of a mention take the others. */
  const PROJECT_LINES = Math.max(0, sizes.lines - 3);

  /** The room the lines that name a project have together, beside the question, the line about the rest and a mention. */
  const PROJECT_LINES_ROOM =
    sizes.totalLength -
    CHOICE_QUESTION.length -
    restLine(Number.MAX_SAFE_INTEGER, true).length -
    profile.mention.longest -
    1;

  /** What stands in place of the directory of a project that cannot be used, in a line of a card. */
  function unusableLine(problem: unknown): string {
    const reason = inertLine(textOf(problem), 160);
    return reason === '' ? '⚠️ 사용할 수 없음' : `⚠️ 사용할 수 없음: ${reason}`;
  }

  /** The line of one project on the card: its alias, and its directory or why it cannot be used. */
  function projectLine(project: ListedProject, home: string | undefined, isDefault: boolean): string {
    const place =
      project.problem === undefined
        ? codeSpan(displayPath(project.cwd, home), PATH_LIMIT)
        : unusableLine(project.problem);
    return `${codeSpan(project.alias, 60)}${isDefault ? ' (기본)' : ''} · ${place}`;
  }

  /**
   * The card that asks the owner in which project a task is to run.
   *
   * Guarantees:
   * - It asks the question, which is also the fallback, and never repeats the message of the task.
   * - Every project it offers has a line of its own, with the alias and the directory (relative to
   *   home as `~/...` when it lies inside it), and a button labelled with the alias. The buttons
   *   stand in the order of the lines: the default project first, as the primary button, then the
   *   others in the order of the configuration. `offered` holds the aliases in that order, as the
   *   configuration spells them, and the action id of a button is `ACTIONS.chooseProject`, a dot
   *   and the place of its alias in `offered`. One last button cancels (`ACTIONS.cancelChoice`).
   *   Every button carries `choiceId` and nothing else.
   * - A project with a `problem` is listed below the offered ones, with the reason on one inert
   *   line of at most 160 characters in place of its directory, and gets no button.
   * - At most `projectsOffered` projects are offered, and no more lines are written than the card
   *   has room for, together with the line of a mention: `cardProblem` finds nothing wrong with the
   *   card, whatever the configuration holds. A project that is not listed is never dropped
   *   silently: one last line counts the projects the card does not list and says where all of
   *   them are listed, and, where one of them can be used, that it is chosen by its alias in front
   *   of the message.
   * - Aliases, directories and reasons are text of the configuration and of the system, and are
   *   inert in the lines like every such text.
   * - Without an id a button can carry (`choiceId` is no text, empty, or too long) the card has no
   *   button and offers nothing: `offered` is empty. Its lines are the same.
   */
  function projectChoiceCard(view: ProjectChoiceView): ProjectChoice {
    const fields = fieldsOf(view);
    const projects = recordsOf(fields.projects);
    const id = textOf(fields.choiceId);
    const carries = id !== '' && id.length <= sizes.buttonValueLength;
    const named = typeof fields.defaultAlias === 'string' && fields.defaultAlias !== '';
    const isDefault = (project: ListedProject): boolean => named && project.alias === fields.defaultAlias;
    const offerable = projects.filter(isOfferable);
    const candidates = [
      ...offerable.filter(isDefault),
      ...offerable.filter((project) => !isDefault(project)),
    ];

    const lines: string[] = [];
    let room = PROJECT_LINES_ROOM;
    /** Write the line of a project when the card has room for it. */
    const listed = (project: ListedProject): boolean => {
      const line = cutLine(projectLine(project, fields.home, isDefault(project)), sizes.lineLength);
      if (lines.length >= PROJECT_LINES || line.length > room) return false;
      lines.push(line);
      room -= line.length;
      return true;
    };

    /** The aliases of the projects that have a line and can be used, in the order of their lines. */
    const usable: string[] = [];
    for (const project of candidates) {
      if (usable.length >= projectsOffered || !listed(project)) break;
      usable.push(project.alias);
    }
    for (const project of projects) {
      if (project.problem !== undefined && !listed(project)) break;
    }

    // A button that cannot carry the id is left out, and a project without a button is not offered.
    const offered = carries ? usable : [];
    const buttons: Button[] = offered.map((alias, index) => ({
      actionId: `${ACTIONS.chooseProject}.${index}`,
      value: id,
      label: projectLabel(alias),
      ...(index === 0 && named && alias === fields.defaultAlias ? { style: 'primary' as const } : {}),
    }));
    if (carries) buttons.push({ actionId: ACTIONS.cancelChoice, value: id, label: '취소' });

    const rest = projects.length - lines.length;
    const card = buildCard({
      fallback: CHOICE_QUESTION,
      lines: [
        CHOICE_QUESTION,
        ...lines,
        rest > 0 ? restLine(rest, offerable.length > usable.length) : undefined,
      ],
      buttons,
    });
    return { card, offered };
  }

  const CHOICE_ENDED: Readonly<Record<Exclude<ChoiceOutcome, 'chosen'>, string>> = {
    cancelled: '취소했습니다. 작업을 시작하지 않았습니다.',
    retracted: '메시지가 수정되거나 삭제되어 작업을 시작하지 않았습니다.',
    expired: '프로젝트를 고르지 않아 작업을 시작하지 않았습니다. 메시지를 다시 보내 주세요.',
    unavailable: '에이전트를 실행할 수 없어 작업을 시작하지 않았습니다.',
    unshowable: `프로젝트 선택 카드를 게시하지 못해 작업을 시작하지 않았습니다. 메시지 앞에 ${codeSpan('[별칭]')}을 붙여 다시 보내 주세요. 별칭은 ${codeSpan('!projects')}로 봅니다.`,
    over: CHOICE_OVER,
  };

  /**
   * The one line that takes the place of the card that asked for a project, or stands in the
   * thread where that card has no place.
   *
   * Guarantees: one line, which is also the fallback; no buttons, no code. `chosen` names the
   * project as inert inline code and says that the task starts there; every other outcome says in
   * fixed words that the task was not started and why. `expired` asks for the message to be sent
   * again, and `unshowable` for it to be sent again with the alias of its project in front, which
   * needs no card, and says where the aliases are listed. `over` claims nothing about how the
   * choice ended. An outcome this version does not know reads as `over`, never as chosen.
   *
   * @param alias The project that was chosen; only `chosen` shows it.
   */
  function projectChoiceEnded(outcome: ChoiceOutcome, alias?: string): Card {
    const line =
      outcome === 'chosen'
        ? `${codeSpan(alias as string, 60)} 프로젝트에서 시작합니다.`
        : own(CHOICE_ENDED, outcome, CHOICE_OVER);
    return buildCard({ fallback: line, lines: [line] });
  }

  // ----------------------------------------------------------------------------- notices and help

  function notice(
    text: string,
    more: readonly (string | undefined)[] = [],
    buttons: readonly Button[] = [],
  ): Card {
    return buildCard({ fallback: text, lines: [text, ...more], buttons });
  }

  function knownProjects(aliases: readonly string[]): string {
    return listOf(aliases).length === 0
      ? '등록된 프로젝트가 없습니다.'
      : `등록된 프로젝트: ${nameList(aliases, NAMES_SHOWN)}`;
  }

  /**
   * Short replies that explain why nothing was started, or what just happened to a session.
   *
   * Guarantees: every notice is a card whose first line is also its fallback. It has at most three
   * lines, and a fourth only where it tells of messages that wait at the daily cap. Names typed by
   * a person or read from configuration, and names an agent reports, are shown as inert inline
   * code; a summary written by an agent and a reason found by a check are shown as one inert line.
   * A notice has no button, except the one that offers to start afresh and, where messages wait at
   * the daily cap, the one that offers to continue.
   */
  const notices = {
    /** The bot was addressed in a thread that holds no session of this machine. */
    foreignThread(machine: string): Card {
      return notice(
        `이 스레드에는 ${codeSpan(machine, 60)} 머신의 작업이 없습니다. 새 작업은 스레드 밖의 새 메시지로 시작해 주세요.`,
      );
    },

    /**
     * A reply in a direct-message thread that holds no session of this machine. There is nothing a
     * button could act on, so the notice has none: it says where a new task starts.
     */
    noSession(): Card {
      return notice(
        '이 스레드에는 이 머신의 작업이 없습니다. 새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
      );
    },

    /** A channel task that names no project, in a channel this machine is not bound to. */
    needsBinding(aliases: readonly string[]): Card {
      return notice('이 채널은 아직 이 머신의 프로젝트에 연결되어 있지 않습니다.', [
        `${codeSpan('!bind <별칭>')}으로 채널을 연결하거나, 메시지를 ${codeSpan('<별칭>:')}으로 시작해 주세요.`,
        knownProjects(aliases),
      ]);
    },

    /** The message held files; they are not read yet. */
    attachmentsUnsupported(): Card {
      return notice('첨부 파일은 아직 지원하지 않습니다. 내용을 글로 보내 주세요.');
    },

    /** `[alias]` named a project that is not configured. Lists the ones that are. */
    unknownProject(alias: string, aliases: readonly string[]): Card {
      return notice(`${codeSpan(alias, 60)} 프로젝트를 찾을 수 없어 작업을 시작하지 않았습니다.`, [
        knownProjects(aliases),
      ]);
    },

    /**
     * A `!word` that is not a command. Nothing was sent to an agent.
     * @param word The word as typed, without the `!`.
     * @param commands Names of the commands that are available; all commands when absent.
     */
    unknownCommand(word: string, commands?: readonly string[]): Card {
      const usages = commandsFor(commands).map((command) => codeSpan(command.usage));
      return notice(`모르는 명령입니다: ${codeSpan(`!${textOf(word)}`, 60)}`, [
        `쓸 수 있는 명령: ${usages.join(' ')}`,
        `자세한 설명은 ${codeSpan('!help')}로 볼 수 있습니다.`,
      ]);
    },

    /** The task was accepted and waits for a free slot. */
    queued(position: number): Card {
      return notice(`대기열 ${count(position)}번째입니다. 자리가 나면 자동으로 시작합니다.`);
    },

    /**
     * The bridge of this machine is up: after a boot, a restart or a deploy.
     * Machine name and version are shown as inert code; a version that is blank is left out.
     */
    started(machine: string, version: string): Card {
      const which = oneLine(textOf(version)) === '' ? '' : ` · 버전 ${codeSpan(version, 40)}`;
      return notice(`🟢 머신 ${codeSpan(machine, 60)}의 브리지가 시작되었습니다${which}`);
    },

    /** The bridge restarted while a turn was running. */
    restarted(): Card {
      return notice(RESTARTED, [REPLY_CONTINUES]);
    },

    /** The machine was asleep or disconnected for a while. */
    offlineGap(minutes: number): Card {
      return notice(
        `${formatMinutes(minutes)}간 오프라인이었습니다. 그동안 보낸 메시지는 처리되지 않았을 수 있습니다.`,
      );
    },

    /**
     * An approval is still undecided. Posted below the card that asks, which holds the buttons.
     * @param summary The summary of the request, as the approval card shows it. Agent text.
     * @param waitedMs How long the request has waited: shown in seconds below a minute, otherwise
     *   rounded to minutes. Left out when it is less than a second or not a time at all.
     */
    approvalReminder(summary: string, waitedMs: number): Card {
      const waited = formatWait(waitedMs);
      const request = inertLine(summary, 200);
      return notice(`승인 요청이 ${waited === '' ? '' : `${waited}째 `}답을 기다리고 있습니다.`, [
        request === '' ? undefined : `요청: ${request}`,
        '위의 승인 카드에서 승인하거나 거부해 주세요.',
      ]);
    },

    /**
     * The mode of the session was switched.
     * @param applies When the agent takes the mode up, as it reported; `next_turn` is said, `now` goes without saying.
     */
    modeChanged(mode: Mode, applies?: 'now' | 'next_turn'): Card {
      const when = applies === 'next_turn' ? ' 다음 턴부터 적용됩니다.' : '';
      return notice(`${modeLabel(mode)} 모드로 전환했습니다.${when}`, [modeSentence(mode)]);
    },

    /** The mode the session is in: the answer to `!mode` alone, and to a switch to the mode it already has. */
    modeIs(mode: Mode): Card {
      return notice(`현재 ${modeLabel(mode)} 모드입니다.`, [
        modeSentence(mode),
        `${codeSpan('!mode ask')} 또는 ${codeSpan('!mode auto')}로 바꿀 수 있습니다.`,
      ]);
    },

    /** Automatic mode was asked for on a machine whose sandbox does not work. The session is in `ask`. */
    autoUnavailable(): Card {
      return notice('이 머신에서는 샌드박스가 동작하지 않아 자동 모드를 쓸 수 없습니다.', [
        '승인 모드로 진행합니다.',
      ]);
    },

    /** A stop was asked for in a thread whose task is not running. */
    nothingRunning(): Card {
      return notice('이 스레드에는 실행 중인 작업이 없습니다.');
    },

    /**
     * The answer to `!stop all`.
     * @param stopped How many tasks were told to stop; each says in its own thread when it has stopped.
     */
    stoppedAll(stopped: number): Card {
      const total = whole(stopped);
      return notice(
        total === 0
          ? '이 머신에는 실행 중인 작업이 없습니다.'
          : `실행 중인 작업 ${count(total)}개를 중지합니다.`,
      );
    },

    /**
     * A command that concerns one task was typed outside the thread of a task.
     * @param usage The command as it is typed, such as `!stop`.
     */
    needsThread(usage: string): Card {
      return notice(`${codeSpan(usage, 60)} 명령은 작업 스레드 안에서만 쓸 수 있습니다.`, [
        '대상 작업의 스레드에 답글로 보내 주세요.',
      ]);
    },

    /**
     * A command this version knows but does not carry out yet. Nothing was sent to an agent.
     * @param name The name of the command, with or without the `!`.
     */
    commandUnavailable(name: string): Card {
      const word = textOf(name).replace(/^[!！]/u, '');
      return notice(`${codeSpan(`!${word}`, 60)} 명령은 이 버전에서 아직 쓸 수 없습니다.`, [
        `쓸 수 있는 명령은 ${codeSpan('!help')}로 볼 수 있습니다.`,
      ]);
    },

    /** The conversation of the thread was dropped: the answer to `!new` and to the start-afresh button. */
    freshStart(): Card {
      return notice('이 스레드의 다음 메시지부터 새 대화로 시작합니다.', [
        '이전 대화의 맥락은 이어지지 않습니다.',
      ]);
    },

    /** Something was asked that needs the task of the thread to be at rest, and it is running. */
    busy(): Card {
      return notice('이 스레드의 작업이 아직 진행 중입니다. 먼저 작업을 중지해 주세요.', [
        `중지 버튼이나 ${codeSpan('!stop')}으로 중지할 수 있습니다.`,
      ]);
    },

    /**
     * The conversation of the thread cannot be continued, and what was just sent was not passed on.
     * Its one button starts afresh and carries the session id.
     * @param undelivered How many messages of the owner were accepted and are kept for a new conversation. With
     *   at least one, the notice says that starting afresh begins the new conversation with them;
     *   otherwise it asks to send the message again afterwards.
     */
    cannotContinue(sessionId: string, undelivered: number = 0): Card {
      const held = whole(undelivered);
      const how = `새로 시작 버튼이나 ${codeSpan('!new')}`;
      return notice(
        '이 대화는 더 이어갈 수 없습니다.',
        [
          held > 0
            ? `${how}를 쓰면 받아 둔 메시지 ${count(held)}개로 새 대화를 시작합니다.`
            : `${how}로 새 대화를 시작한 뒤 메시지를 다시 보내 주세요.`,
        ],
        [startFreshButton(sessionId)],
      );
    },

    /**
     * Messages the owner sent were not passed to the agent, because it ended first.
     * @param messages How many; the number is left out when it is not at least one.
     */
    undelivered(messages: number): Card {
      const total = whole(messages);
      return notice(notDelivered(total > 0 ? `메시지 ${count(total)}개가` : '메시지가'));
    },

    /**
     * The tokens this machine may use in a day are used up, so no turn was started. A day is a
     * calendar day in UTC (`usage.ts`), and the notice says so.
     *
     * With `kept` naming at least one message, those messages were accepted and wait in the
     * session: the notice says how many, that continuing hands them over, and carries the continue
     * button of that session, so that nobody sends them a second time. Without `kept` no message
     * of the owner waits (the owner asked to continue a session that holds none), and the notice
     * says to try again once the cap is lifted.
     *
     * @param kept `undelivered`: how many messages wait; less than one, or no number, is none and
     *   gives the notice without `kept`, and so does a `kept` that is no object. `sessionId`: the
     *   session they wait in, which the continue button carries.
     */
    dailyCapReached(
      usedTokens: number,
      capTokens: number,
      kept: { sessionId: string; undelivered: number } = { sessionId: '', undelivered: 0 },
    ): Card {
      const text = '이 머신의 오늘 토큰 한도를 모두 써서 작업을 시작하지 않았습니다.';
      const usage = `오늘 사용량 ${count(usedTokens)} 토큰 · 한도 ${count(capTokens)} 토큰`;
      const fields = fieldsOf(kept);
      const held = heldLine(fields.undelivered, HELD_GO_FIRST);
      if (held === undefined) {
        return notice(text, [usage, '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 다시 시도해 주세요.']);
      }
      return notice(
        text,
        [
          usage,
          held,
          '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 계속 버튼을 누르거나 이 스레드에 답글을 달아 주세요.',
        ],
        sessionButtons(fields.sessionId, true, false),
      );
    },

    /**
     * The directory of a project cannot be used, so nothing was started.
     * @param reason What the check of the bridge's configuration found. Shown as one inert line.
     */
    projectUnavailable(alias: string, reason: string): Card {
      const why = inertLine(reason, 300);
      return notice(`${codeSpan(alias, 60)} 프로젝트의 디렉터리를 쓸 수 없어 작업을 시작하지 않았습니다.`, [
        why === '' ? undefined : `사유: ${why}`,
      ]);
    },

    /**
     * Something was sent into the thread of a task that still waits for its project: nothing of it
     * was passed on, and the notice says where the project is chosen.
     */
    projectNotChosen(): Card {
      return notice('아직 작업을 시작하지 않았습니다.', ['위 카드에서 프로젝트를 골라 주세요.']);
    },

    /**
     * The project a thread was started in is no longer in the configuration of this machine: it
     * was removed, or given another alias. No agent can be opened for the task of that thread,
     * whatever is sent or clicked there, so the notice promises nothing: it has no button and no
     * word about a reply, a continue or a new conversation in the thread. It says where a new
     * task starts.
     * @param alias The alias the thread was started under, as its record has it. Shown as inert code.
     * @param dropped How many messages of the owner had been accepted for that task and were
     *   dropped with this notice, because nothing can carry them out. With at least one, a line
     *   between the two says how many; less than one, or no number, is none.
     */
    projectGone(alias: string, dropped: number = 0): Card {
      const taken = whole(dropped);
      return notice(
        `${codeSpan(alias, 60)} 프로젝트가 더 이상 이 머신의 설정에 없어 이 스레드의 작업을 이어갈 수 없습니다.`,
        [
          taken > 0 ? `받아 둔 메시지 ${count(taken)}개는 처리하지 못하고 취소했습니다.` : undefined,
          '새 작업은 스레드 밖의 새 메시지로 시작해 주세요.',
        ],
      );
    },

    /**
     * A directive asked for an agent this machine cannot run, so nothing was started.
     * @param agent The agent as it was asked for.
     * @param available The agents this machine can run, by the word that selects them.
     */
    agentUnavailable(agent: string, available: readonly AgentKind[]): Card {
      return notice(
        `${codeSpan(agent, 60)} 에이전트는 이 머신에 설정되어 있지 않아 작업을 시작하지 않았습니다.`,
        [
          listOf(available).length === 0
            ? '이 머신에는 쓸 수 있는 에이전트가 없습니다.'
            : `쓸 수 있는 에이전트: ${nameList(available, NAMES_SHOWN)}`,
        ],
      );
    },

    /**
     * The message held text and files: the files were not read, and the text of the message is
     * what is used. It is said at two moments: when the message was handed to its session, and,
     * for a task that waits for its project, when the card that asks is posted, before anything
     * was handed to an agent. So it says what is used and never that anything was handed over.
     */
    attachmentsIgnored(): Card {
      return notice('첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 사용합니다.');
    },

    /**
     * The card of an approval could not be posted, so the owner could not decide and the request
     * was denied.
     * @param summary The summary of the request. Agent text; left out when it is blank.
     */
    approvalUnshowable(summary: string): Card {
      const request = inertLine(summary, 200);
      return notice('승인 카드를 게시하지 못해 요청을 거부했습니다.', [
        request === '' ? undefined : `요청: ${request}`,
      ]);
    },

    /** A turn completed and the agent wrote no answer. */
    noAnswer(): Card {
      return notice('에이전트가 답변 없이 턴을 마쳤습니다.');
    },

    /**
     * A message that was still waiting was changed or deleted by the owner: it will not be carried
     * out.
     * @param alsoDropped How many other waiting messages were dropped with it, because the message
     *   was the one their task began with; the notice then says so. Less than one, or no number, is
     *   none.
     */
    retracted(alsoDropped: number = 0): Card {
      const others = whole(alsoDropped);
      return notice('대기 중이던 메시지가 수정되거나 삭제되어 처리하지 않습니다.', [
        others > 0 ? `그 작업에 이어 받아 둔 메시지 ${count(others)}개도 함께 취소했습니다.` : undefined,
        '아직 필요하면 새 메시지로 다시 보내 주세요.',
      ]);
    },

    /**
     * The owner stopped a task that was at rest and held messages that had been accepted and not
     * carried out: they are dropped, and the notice says so, so that a stop is never answered with
     * "nothing is running" while it takes something back.
     * @param messages How many were dropped; the number is left out when it is not at least one.
     */
    waitingDropped(messages: number): Card {
      const total = whole(messages);
      return notice(
        total > 0 ? `받아 둔 메시지 ${count(total)}개를 취소했습니다.` : '받아 둔 메시지를 취소했습니다.',
        ['이 스레드에는 실행 중인 작업이 없습니다.'],
      );
    },

    /**
     * The owner asked to continue a task that has no conversation to continue and holds no
     * message: it was cancelled before it began, taken back, cut before its agent had a
     * conversation, or its conversation was dropped with `!new`. Nothing is started: an agent that
     * is handed only "continue" knows nothing.
     */
    nothingToContinue(): Card {
      return notice('이어갈 작업이 없습니다.', ['새 메시지로 작업을 다시 보내 주세요.']);
    },

    /** A message did not reach the agent, which ended first. */
    sendAgain(): Card {
      return notice(notDelivered('메시지가'));
    },

    /**
     * The policy refused a request, and the owner should know: nobody was asked.
     * @param rule The id of the rule that refused (`policy.ts`). `protected-path` says that the agent
     *   tried to reach a protected path, `escalation-unavailable` that this machine cannot run
     *   commands outside the sandbox. Any other rule gives a notice without a reason that names the
     *   rule as inert code.
     * @param tool The tool as the agent reports it. Agent text, shown as inert code; left out when blank.
     */
    policyDenied(rule: string, tool: string): Card {
      const used = oneLine(tool) === '' ? undefined : `도구: ${codeSpan(tool, 60)}`;
      const denial = own<PolicyDenial | undefined>(POLICY_DENIAL, rule, undefined);
      if (denial !== undefined) return notice(denial.text, [used, denial.more]);
      const named = oneLine(rule) === '' ? undefined : `규칙: ${codeSpan(rule, 60)}`;
      return notice('브리지 정책에 따라 에이전트의 요청을 거부했습니다.', [
        [used, named].filter((part) => part !== undefined).join(' · '),
      ]);
    },

    /**
     * A message was older than the bridge carries out when it arrived: the owner went without a
     * receipt and may have sent it again, so it was not carried out.
     */
    arrivedLate(): Card {
      return notice('메시지가 너무 늦게 도착해 처리하지 않았습니다.', ['아직 필요하면 다시 보내 주세요.']);
    },

    /** Replaces an approval card whose approval nobody knows any more. It has no buttons left to press. */
    requestInvalid(): Card {
      return notice('이 승인 요청은 더 이상 유효하지 않습니다.');
    },

    /**
     * A command was typed with arguments it does not take. Nothing was changed.
     * @param usage How the command is used, such as `!mode ask|auto`. Shown as inert code.
     */
    usage(usage: string): Card {
      return notice(`사용법: ${codeSpan(usage, 60)}`, [
        `자세한 설명은 ${codeSpan('!help')}로 볼 수 있습니다.`,
      ]);
    },

    /**
     * The bridge cannot write its state file. Work goes on from memory; told once per outage, in
     * the thread of the session that met the failure.
     */
    storeFailing(): Card {
      return notice('브리지가 상태 파일을 저장하지 못하고 있습니다.', [
        '작업은 계속 진행하지만, 지금 브리지가 다시 시작되면 진행 중인 내용을 잃을 수 있습니다.',
        '이 머신의 디스크 공간과 파일 권한을 확인해 주세요.',
      ]);
    },

    /**
     * `!stop` was typed outside the thread of a task while several tasks are running, so it names none.
     * @param tasks How many tasks are running; the number is left out when it is not at least two.
     */
    severalBusy(tasks: number): Card {
      const running = whole(tasks);
      const many = running >= 2 ? `${count(running)}개` : '여러 개';
      return notice(`실행 중인 작업이 ${many} 있어 어느 작업을 중지할지 알 수 없습니다.`, [
        `중지할 작업의 스레드에서 ${codeSpan('!stop')}을 보내거나, ${codeSpan('!stop all')}로 모두 중지해 주세요.`,
        `실행 중인 작업은 ${codeSpan('!status')}로 볼 수 있습니다.`,
      ]);
    },
  } as const;

  // ----------------------------------------------------------------------------- mentions

  /**
   * The token that mentions the owner, for the start of a Markdown message, as the chat profile
   * writes it (`mention.write`).
   *
   * The caller puts it in front of text that has ALREADY been through the neutraliser of the chat
   * profile; neutralising afterwards would turn the mention into plain text. This function and
   * `withMention` are the only places a live mention is produced.
   *
   * @param ownerUserId The owner's user id from the bridge's configuration. Never text from an agent,
   *   a file or a chat message.
   * @throws when `ownerUserId` is not shaped like a user id of the chat profile
   *   (`mention.isUserId`), so that a second token or any other markup can never be smuggled into
   *   a mention. The message does not repeat the value.
   */
  function mentionPrefix(ownerUserId: string): string {
    if (typeof ownerUserId !== 'string' || !profile.mention.isUserId(ownerUserId)) {
      throw new TypeError('cannot mention: the value is not a chat user id');
    }
    return profile.mention.write(ownerUserId);
  }

  /**
   * A copy of `card` that notifies the owner: its first line is a mention of them, on its own. For
   * approvals, failures and long turns.
   *
   * Guarantees: the card that was passed in is not changed and shares nothing with the copy; every
   * other line, the fallback, the header, the code and the buttons are the same; a card that already
   * starts with that mention is copied as it is, so applying this twice mentions once. The fallback
   * stays free of markup.
   *
   * A card that fits into one chat message still fits afterwards, provided its header, lines and
   * code are short of `limits.card.totalLength` by the mention and a space (`mention.longest` + 1
   * characters). Every card of this file is. A card with as many lines as a card may have
   * (`limits.card.lines`) has no line to spare, so there the mention goes in front of the first
   * line instead, and that line is cut, visibly, if it no longer fits.
   *
   * @param ownerUserId The owner's user id from the bridge's configuration; see `mentionPrefix`.
   * @throws when `ownerUserId` is not shaped like a user id.
   */
  function withMention(card: Card, ownerUserId: string): Card {
    const mention = mentionPrefix(ownerUserId);
    const copy = structuredClone(card);
    const first = copy.lines[0];
    if (first === mention || first?.startsWith(`${mention} `) === true) return copy;
    if (first === undefined || copy.lines.length < sizes.lines) copy.lines.unshift(mention);
    else copy.lines[0] = cutLine(`${mention} ${first}`, sizes.lineLength);
    return copy;
  }

  // ----------------------------------------------------------------------------- Markdown texts

  /**
   * Untrusted text as one line of Markdown prose, written as the chat profile writes it
   * (`markdown.inert`) so that nothing in it acts.
   */
  function markdownLine(text: string, max: number): string {
    return profile.markdown.inert(clip(oneLine(text), max));
  }

  /**
   * Untrusted text as a Markdown code span, as the chat profile writes it (`markdown.code`). A
   * text that shows nothing is said to be empty.
   */
  function markdownCode(text: string, max: number = 200): string {
    const shown = clip(oneLine(text), max);
    return shown === '' ? '(비어 있음)' : profile.markdown.code(shown);
  }

  /**
   * A Markdown text of this file as it is posted: a fixed point of the neutraliser of the chat
   * profile, whatever names and titles it was put together from. `present.ts` promises that of
   * every Markdown text it returns, and the fake chat of the tests records a Markdown message
   * that is not one as unsafe; what the bridge answers a command with is held to the same.
   *
   * The text is written inert where it is built, and that is what keeps it inert. This last step
   * is for the places where the neutraliser is stricter than the writers. Slack's also breaks a
   * `]:` behind an escaped bracket apart, which a title such as `arr[0]: undefined` holds, and it
   * takes nothing for code in a run of lines with an escaped backtick in it, which a title such
   * as ``fix `parse` `` puts next to the names in code spans. What the bridge wrote itself is
   * not changed by it.
   */
  function inertMarkdown(text: string): string {
    return profile.neutralize(text);
  }

  /**
   * The answer to `!help`, as Markdown.
   *
   * Guarantees: describes how a task starts and continues, the directives (and that a colon needs a
   * space after it to count), what becomes of a message that starts a task and names no project
   * (with one project it runs there, with several the owner is asked with buttons, the default
   * first), every available command with its Korean synonym, and the two modes. The place where
   * a task is started is named by the chat profile, in the two sentences that name it
   * (`taskPlace.starts` and `taskPlace.withoutProject`): no word of this file names one.
   * Static apart from the machine name, which is shown as inline code. Agents and commands are named
   * from the lists in this file, each once and only when the caller says it is available, so nothing
   * the caller hands over is printed but the machine name. The text is a fixed point of the
   * neutraliser of the chat profile whatever that name is.
   */
  function helpText(options: HelpOptions = {}): string {
    const fields = fieldsOf(options);
    const chosen = fields.agents === undefined ? undefined : listOf(fields.agents);
    const agents = (Object.keys(AGENT_LABEL) as AgentKind[])
      .filter((agent) => chosen === undefined || chosen.includes(agent))
      .map((agent) => `\`${agent}:\``);
    const title =
      fields.machine === undefined ? '**사용법**' : `**사용법** (머신 ${markdownCode(fields.machine, 60)})`;
    const commands = commandsFor(fields.commands).map((command) => {
      const also = (command.also ?? []).map((word) => ` \`${word}\``).join('');
      return `- \`${command.usage}\`${also}: ${command.text}`;
    });
    const lines = [
      title,
      '',
      `- ${taskPlace.starts}`,
      '- 작업 스레드에 답글을 달면 그 작업을 이어갑니다.',
      '- 메시지를 받으면 👀 반응을 답니다. 10초 안에 반응이 없으면 이 머신이 메시지를 받지 못한 것입니다.',
      '',
      '**지시어** (새 작업 메시지의 맨 앞에, 순서와 관계없이)',
      agents.length === 0 ? undefined : `- ${agents.join(' ')}: 에이전트 선택`,
      '- `ask:` `auto:`: 시작 모드 선택',
      '- `<별칭>:` 또는 `[별칭]`: 프로젝트 선택',
      `- ${taskPlace.withoutProject}`,
      '- 콜론 뒤는 띄어 씁니다(`auto: 고쳐줘`). `auto:complete`처럼 붙여 쓰면 지시어가 아니라 본문으로 읽습니다.',
      '',
      '**명령**',
      ...commands,
      '',
      '**모드**',
      `- 승인(ask): ${MODE_HINT.ask}.`,
      `- 자동(auto): ${MODE_HINT.auto}.`,
    ];
    return inertMarkdown(lines.filter((line) => line !== undefined).join('\n'));
  }

  /**
   * One session of the status: its head (phase, agent, project or directory, mode), its title,
   * and what it used. A session that names its chat service has that name behind its mode, as
   * inert code on the same line, cut at 40 characters; a name that is no text, or shows
   * nothing, is none, and the entry is written as one that names no chat service.
   */
  function statusEntry(session: StatusSession, index: number, home: string | undefined): string {
    const place =
      session.project === undefined
        ? markdownCode(displayPath(session.cwd, home), 120)
        : `${markdownCode(session.project, 60)} (${markdownCode(displayPath(session.cwd, home), 120)})`;
    const service = oneLine(textOf(session.service));
    const head = [
      `**${own(PHASE_LABEL, session.phase, '알 수 없음')}**`,
      agentLabel(session.agent),
      place,
      `${modeLabel(session.mode)} 모드`,
      ...(service === '' ? [] : [markdownCode(service, 40)]),
    ].join(' · ');
    const usage = [
      `토큰 입력 ${count(session.inputTokens)} · 출력 ${count(session.outputTokens)}`,
      costText(session.costUsd),
    ];
    return [
      `${index + 1}. ${head}`,
      `   ${markdownLine(session.title, 80) || '(제목 없음)'}`,
      `   ${usage.filter((part) => part !== undefined).join(' · ')}`,
    ].join('\n');
  }

  /**
   * A list as Markdown that fits into one message: `head`, a blank line, the entries, a line that
   * counts the entries that are not listed, then `foot`. Entries are left out from the end until the
   * text fits: written inert, an entry can be several times as long as what it shows. The text is
   * measured as it is posted (`inertMarkdown`).
   *
   * @param total How many entries there are in all, the ones the caller left out included.
   * @param noun What the counting line calls an entry.
   */
  function listText(
    head: string,
    entries: readonly string[],
    total: number,
    noun: string,
    foot: readonly string[] = [],
  ): string {
    const textWith = (shown: number): string => {
      const more = total - shown;
      const rest = more > 0 ? [`… 외 ${count(more)}개 ${noun}`] : [];
      return inertMarkdown([head, '', ...entries.slice(0, shown), ...rest, ...foot].join('\n'));
    };
    let shown = entries.length;
    while (shown > 0 && textWith(shown).length > profile.limits.markdownLength) shown -= 1;
    return textWith(shown);
  }

  /**
   * The answer to `!status`, as Markdown.
   *
   * Guarantees: names the machine, counts the sessions by phase and lists at most 20 of them with
   * agent, project or directory, mode, title, token counts and estimated cost; the rest are counted,
   * not dropped silently. Titles and paths are made inert, and the text is a fixed point of the
   * neutraliser of the chat profile whatever they hold. The text fits into one message: fewer
   * sessions are listed when twenty of them, written inert, would not.
   *
   * The sessions are listed in the order they are handed in, and those that are left out are
   * left out from the end: a caller that lists the sessions of several chat services puts first
   * what is to be seen first. A session that names the chat service it runs on
   * (`StatusSession.service`) is listed with that name behind its mode, inert as every name is;
   * one that names none is written as on a machine of one chat service. The count by phase is
   * of all of them, whatever chat service they run on.
   *
   * With `waitingForProject` of at least one, one last line, behind a blank one, says how many
   * tasks wait for their project and that each starts once its project is chosen on its card.
   * Without one the text holds no word about them.
   */
  function statusText(view: StatusView): string {
    const fields = fieldsOf(view);
    const sessions = recordsOf(fields.sessions);
    const facts = [
      fields.version === undefined ? undefined : `버전 ${markdownCode(fields.version, 40)}`,
      fields.maxRunningTurns === undefined ? undefined : `동시 실행 한도 ${count(fields.maxRunningTurns)}`,
      sessions.length === 0 ? undefined : phaseTally(sessions),
    ];
    const head = [
      `**머신 ${markdownCode(fields.machine, 60)} 상태**`,
      ...facts.filter((fact) => fact !== undefined),
    ];
    const waiting = waitingForProjectLine(fields.waitingForProject);
    const foot = waiting === undefined ? [] : ['', waiting];
    if (sessions.length === 0) {
      return inertMarkdown([head.join(' · '), '', '진행 중인 작업이 없습니다.', ...foot].join('\n'));
    }
    const entries = sessions
      .slice(0, SESSIONS_SHOWN)
      .map((session, index) => statusEntry(session, index, fields.home));
    return listText(head.join(' · '), entries, sessions.length, '세션', foot);
  }

  /** What stands in place of the directory of a project that cannot be used; nothing for one that can. */
  function unusable(problem: unknown): string | undefined {
    if (problem === undefined) return undefined;
    const reason = oneLine(textOf(problem));
    return reason === '' ? '⚠️ 사용할 수 없음' : `⚠️ 사용할 수 없음: ${markdownCode(reason, 160)}`;
  }

  /**
   * The first `PROJECTS_SHOWN` projects of a view as the entries of a list: the alias, the default
   * marked, and the directory or, for a project that cannot be used, the reason in its place.
   */
  function projectEntries(view: ProjectsView, projects: readonly ListedProject[]): string[] {
    const named = oneLine(view.defaultAlias) !== '';
    return projects.slice(0, PROJECTS_SHOWN).map((project) => {
      const mark = named && project.alias === view.defaultAlias ? ' (기본)' : '';
      const directory = unusable(project.problem) ?? markdownCode(displayPath(project.cwd, view.home), 120);
      return `- ${markdownCode(project.alias, 60)}${mark}: ${directory}`;
    });
  }

  /**
   * What becomes of a message that starts a task and names no project, on a machine with that
   * many projects and that default: the sentence of the chat profile for it, which names the
   * place where a task is started.
   */
  function withoutProject(projects: number, named: boolean): string | undefined {
    if (projects > 1) {
      const first = named ? ' 기본 프로젝트가 첫 버튼입니다.' : '';
      return `${taskPlace.asksForProject}${first}`;
    }
    return named ? taskPlace.runsInDefault : undefined;
  }

  /**
   * The answer to `!projects`, as Markdown.
   *
   * Guarantees: names the machine, counts the projects, names the default one and lists at most 40
   * of them with alias and directory (relative to home as `~/...` when it lies inside it), the
   * default marked; the rest are counted, not dropped silently. A project with a `problem` is
   * listed as unusable with the reason, on one inert line of at most 160 characters, in place of
   * its directory; a problem that is blank, or no text, is none. It ends with how a project is
   * chosen, and with what becomes of a message that starts a task and names none: with one
   * project it runs there, and with several the owner is asked with buttons, the default project
   * first. That last sentence is the chat profile's (`taskPlace.runsInDefault`,
   * `taskPlace.asksForProject`), which names the place where a task is started. Aliases, paths
   * and reasons are inert, and the text is a fixed point of the neutraliser of the chat profile
   * whatever they hold. The text fits into one message.
   */
  function projectsText(view: ProjectsView): string {
    const fields = fieldsOf(view);
    const projects = recordsOf(fields.projects);
    const title = `**머신 ${markdownCode(fields.machine, 60)} 프로젝트**`;
    if (projects.length === 0) return inertMarkdown(`${title}\n\n등록된 프로젝트가 없습니다.`);
    const named = oneLine(fields.defaultAlias) !== '';
    const head = [
      title,
      `${count(projects.length)}개`,
      named ? `기본 ${markdownCode(fields.defaultAlias, 60)}` : undefined,
    ];
    const how = [
      '새 작업 메시지를 `<별칭>:` 또는 `[별칭]`으로 시작하면 그 프로젝트에서 실행합니다.',
      withoutProject(projects.length, named),
    ];
    return listText(
      head.filter((part) => part !== undefined).join(' · '),
      projectEntries(fields, projects),
      projects.length,
      '프로젝트',
      ['', how.filter((part) => part !== undefined).join(' ')],
    );
  }

  /**
   * What a task is told that names no project on a machine where none of the projects can be used
   * right now, as Markdown.
   *
   * Guarantees: says that no project can be used and that the task was not started, and lists the
   * projects as `projectsText` lists them: at most 40, each with its alias and, in place of its
   * directory, the reason it cannot be used; the rest are counted, not dropped silently. Aliases
   * and reasons are inert, and the text is a fixed point of the neutraliser of the chat profile
   * whatever they hold. The text fits into one message.
   */
  function noUsableProjectText(view: ProjectsView): string {
    const fields = fieldsOf(view);
    const projects = recordsOf(fields.projects);
    const head = '쓸 수 있는 프로젝트가 없어 작업을 시작하지 못했습니다.';
    if (projects.length === 0) return inertMarkdown(`${head}\n\n등록된 프로젝트가 없습니다.`);
    return listText(head, projectEntries(fields, projects), projects.length, '프로젝트');
  }

  /**
   * The answer to `!version`, as Markdown.
   *
   * Guarantees: one line that names the machine and the version of the bridge, both as inert code,
   * or says that the version is not known. The line is a fixed point of the neutraliser of the
   * chat profile whatever the two hold.
   */
  function versionText(view: VersionView): string {
    const fields = fieldsOf(view);
    const machine = `**머신 ${markdownCode(fields.machine, 60)}**`;
    const version = fields.version === undefined ? '' : oneLine(fields.version);
    return inertMarkdown(
      version === ''
        ? `${machine} · 브리지 버전을 알 수 없습니다.`
        : `${machine} · 브리지 버전 ${markdownCode(version, 40)}`,
    );
  }

  /**
   * One line of Markdown for the front of an answer whose beginning is missing: the turn wrote more
   * than the bridge keeps of one answer, and the oldest text was dropped.
   *
   * Guarantees: a single line of fixed Korean text and a number, at most 80 characters long as
   * it is written here, passed through the neutraliser of the chat profile like every Markdown
   * text of this file (Slack's changes nothing in it), with no markup that acts. The number is
   * left out when `dropped` is not a number of at least one.
   *
   * @param dropped How many characters are missing from the start of the answer.
   */
  function answerCutNote(dropped: number): string {
    const missing = whole(dropped);
    return inertMarkdown(
      missing > 0
        ? `⚠️ 답변이 너무 길어 앞부분 ${count(missing)}자를 생략했습니다.`
        : '⚠️ 답변이 너무 길어 앞부분을 생략했습니다.',
    );
  }

  /**
   * One line of Markdown that says an answer is too long for messages and is attached as a file.
   *
   * Guarantees: a single line of fixed Korean text, passed through the neutraliser of the chat
   * profile like every Markdown text of this file (Slack's changes nothing in it). It is posted
   * in front of the file and says that the file is being attached to this thread, so it is true
   * before the file is there.
   */
  function answerAsFile(): string {
    return inertMarkdown('📎 답변이 길어 전체 내용을 이 스레드에 파일로 첨부합니다.');
  }

  return {
    profile,
    projectsOffered,
    inertLine,
    mentionPrefix,
    withMention,
    notices,
    controlCard,
    activityCard,
    finishedActivity,
    endedActivity,
    approvalCard,
    approvalResolved,
    errorCard,
    stoppedCard,
    cancelledBeforeStart,
    diedCard,
    openFailedCard,
    restartCard,
    plainTextCard,
    unpostableCard,
    projectChoiceCard,
    projectChoiceEnded,
    helpText,
    statusText,
    projectsText,
    noUsableProjectText,
    versionText,
    answerCutNote,
    answerAsFile,
  };
}

/** The builders of one chat profile: what `createRenderer` returns. */
export type Renderer = ReturnType<typeof createRenderer>;

/** The renderer of a caller that names none, made when it is first asked for. */
let unnamed: Renderer | undefined;

/**
 * The renderer a caller works with: the one it names, or the renderer of the chat profile of a
 * caller that names none (`profileOr`), which is Slack's.
 */
export function rendererOr(renderer: Renderer | undefined): Renderer {
  if (renderer !== undefined) return renderer;
  unnamed ??= createRenderer(profileOr(undefined));
  return unnamed;
}
