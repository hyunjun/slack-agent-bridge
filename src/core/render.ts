/**
 * Every message the bridge posts, built by pure functions. Text shown to the owner is Korean.
 *
 * Conventions the chat adapter relies on:
 * - `Card.lines` and `Card.fallback` are chat markup (Slack mrkdwn) and are sent as they are. Text
 *   that comes from an agent, a file or a typed message goes through `inertLine` first: one visible
 *   line with `&`, `<` and `>` escaped, so it cannot mention anyone, broadcast to a channel, or
 *   show a link whose target is hidden.
 * - `Card.header`, button labels and confirm dialogs are plain text written in this file. They hold
 *   no agent text; the machine name in a header is reduced to plain characters.
 * - `Card.code` is raw text with invisible characters removed (`sanitizeCode`). The adapter shows
 *   it preformatted and must make sure nothing in it (a run of backticks, an angle bracket) is
 *   read as markup.
 * - A button carries an approval id or a session id, never text to act on. A mode button names the
 *   mode it switches TO, and the one that switches to automatic asks for confirmation.
 * - A live mention is written in two places only, `withMention` (cards) and `mentionPrefix`
 *   (Markdown). Both take the owner's user id from the bridge's configuration, accept nothing that
 *   is not shaped like a user id, and never take text from an agent. Every other `<` this file
 *   puts into a line or a fallback is an entity. In a Markdown text it is an entity too, except
 *   inside a code span on one line, where the chat service reads no token and decodes no entity
 *   (docs/probes.md): there fixed text and names from the configuration are shown as written.
 *
 * Sizes: every card built here fits into one chat message, which is to say that `cardProblem`
 * (`cards.ts`) finds nothing wrong with it, and still fits once `withMention` has added its line.
 * - `buildCard` cuts a line at `CARD_LIMITS.lineLength` and the fallback at 300 characters, both
 *   with a visible `…`, and leaves out a button whose id is empty or longer than
 *   `CARD_LIMITS.buttonValueLength`: a cut id would name something else.
 * - Each builder bounds what else it shows: a header holds a name of at most 60 characters, `code`
 *   stays within `CARD_LIMITS.codeLength`, and the lines and buttons of a card are a fixed few.
 * - No card grows with the length of a turn.
 * - A Markdown text built here (`helpText`, `statusText`, `projectsText`, `versionText`) stays
 *   within `MARKDOWN_LIMIT`: a list leaves out entries from its end, and counts them, until it fits.
 *
 * This holds for every value of the declared types: text of any length and content, numbers that
 * are negative or not finite, lists of any length, and a state, kind or mode this version does not
 * know (a record or a driver can hold one at run time). Such a value is named as unknown instead of
 * breaking the card.
 */

import type {
  AgentKind,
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
import { CARD_LIMITS, MARKDOWN_LIMIT } from './types.ts';

/** Action ids of every button the bridge posts. */
export const ACTIONS = {
  approve: 'approval.approve',
  deny: 'approval.deny',
  approveAndAuto: 'approval.approve_auto',
  stop: 'session.stop',
  setAuto: 'session.set_auto',
  setAsk: 'session.set_ask',
  resume: 'session.resume',
  startFresh: 'session.fresh',
} as const;

/**
 * Longest request detail shown inside an approval card, measured as the chat service counts
 * escaped text (`&` is 5 characters, `<` and `>` are 4). A longer detail is posted as a file and
 * the card shows an excerpt. One block of chat text holds `CARD_LIMITS.lineLength` characters;
 * counting the escaped size keeps a detail inside one block however the adapter renders it.
 */
export const INLINE_DETAIL_LIMIT = 2500;

/** Steps listed on the activity card; older ones are only counted. */
export const ACTIVITY_STEPS_SHOWN = 5;

/** Longest excerpt of a detail that went into a file, measured like `INLINE_DETAIL_LIMIT`. */
const EXCERPT_LIMIT = 1500;
/** Longest error message shown. Like the excerpt it becomes `code`, far inside `CARD_LIMITS.codeLength`. */
const ERROR_MESSAGE_LIMIT = 1000;
/** A line is cut where it would stop fitting into a card. */
const LINE_LIMIT = CARD_LIMITS.lineLength;
/** `code` is cut where it would stop fitting into a card. Only an answer shown as plain text gets that long. */
const CODE_LIMIT = CARD_LIMITS.codeLength;
/** A button carries an id of at most this length. */
const BUTTON_VALUE_LIMIT = CARD_LIMITS.buttonValueLength;
/** Longest fallback: what a notification has room for. `CARD_LIMITS` sets no limit for it. */
const FALLBACK_LIMIT = 300;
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

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

/**
 * `table[key]` when the table itself has that key, otherwise `fallback`. The types rule out other
 * keys, but a value read from a state file or reported by a driver is only a string at run time,
 * and a plain index would answer `constructor` or `toString` with an inherited function.
 */
function own<Value>(table: Readonly<Record<string, Value>>, key: string, fallback: Value): Value {
  return Object.hasOwn(table, key) ? (table[key] ?? fallback) : fallback;
}

function oneLine(text: string): string {
  return text.toWellFormed().replace(LINE_BREAKS, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

/** Cut to `max` code units, ending in an ellipsis when something was cut. Never splits a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function escapeMarkup(text: string): string {
  return text.replace(/[&<>]/g, (char) => ESCAPES[char] ?? char);
}

/** Length of `text` once `&`, `<` and `>` are escaped. */
function markupLength(text: string): number {
  let length = text.length;
  for (const char of text.match(/[&<>]/g) ?? []) length += (ESCAPES[char] ?? char).length - 1;
  return length;
}

/**
 * Untrusted text as one line that is safe inside a card line or a fallback.
 *
 * Guarantees: line breaks become spaces; control characters, bidirectional controls and zero-width
 * characters are removed; `&`, `<` and `>` are escaped, so `<!channel>`, `<@U…>` and `<url|label>`
 * show as the characters they are written with; text longer than `max` code units (before
 * escaping) ends in `…`.
 */
export function inertLine(text: string, max: number = 300): string {
  return escapeMarkup(clip(oneLine(text), max));
}

/**
 * Untrusted text for `Card.code` or a file a person reads before deciding.
 *
 * Guarantees: nothing visible is changed or cut. Line endings become `\n`; tabs are kept; control
 * characters, bidirectional controls and zero-width characters are removed, and `hidden` says how
 * many, so the caller can tell the reader. A lone surrogate becomes U+FFFD.
 */
export function sanitizeCode(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const visible = text
    .toWellFormed()
    .replace(LINE_ENDINGS, '\n')
    .replace(INVISIBLE_IN_CODE, () => {
      hidden += 1;
      return '';
    });
  return { text: visible, hidden };
}

/** Untrusted text as inline code inside a card line. A backtick would end the span, so it is shown as U+02CB. */
function codeSpan(text: string, max: number = 200): string {
  const shown = clip(oneLine(text), max).replaceAll('`', 'ˋ');
  return shown === '' ? '(비어 있음)' : `\`${escapeMarkup(shown)}\``;
}

/** A name written in the bridge's own configuration, for plain-text places such as a header. */
function plainName(text: string): string {
  return clip(oneLine(text).replace(/[&<>*_~`]/g, ''), 60) || '?';
}

/**
 * `clip` for a line that is already escaped: a cut never leaves half an entity behind. Every `&` in
 * such a line starts an entity, so an `&` with no `;` after it at the cut is a broken one.
 */
function clipMarkup(line: string, max: number): string {
  return line.length <= max ? line : clip(line, max).replace(/&[a-z]{0,4}…$/, '…');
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
  const base = withoutTrailingSlashes(home ?? '');
  if (base === '') return path;
  if (path === base) return '~';
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}

/** The first `shown` names as inline code, each cut visibly at `max` characters, with a count of the ones left out. */
function nameList(names: readonly string[], shown: number, max: number = 60): string {
  const spans = names.slice(0, shown).map((name) => codeSpan(name, max));
  const more = names.length > shown ? ` 외 ${count(names.length - shown)}개` : '';
  return spans.join(', ') + more;
}

type CardParts = {
  fallback: string;
  header?: string;
  lines: readonly (string | undefined)[];
  code?: string | undefined;
  buttons?: readonly Button[];
};

/**
 * Whether a button can carry its id whole. An id is never cut to fit: the click would then name
 * nothing, or something else.
 */
function carriesItsId(button: Button): boolean {
  return typeof button.value === 'string' && button.value !== '' && button.value.length <= BUTTON_VALUE_LIMIT;
}

/**
 * Assemble a card: drop empty lines, cut a line or a fallback that is too long for the chat
 * service, and leave out a button that cannot carry its id.
 */
function buildCard(parts: CardParts): Card {
  const lines: string[] = [];
  for (const line of parts.lines) {
    if (line !== undefined && line.trim() !== '') lines.push(clipMarkup(line, LINE_LIMIT));
  }
  const card: Card = { fallback: clipMarkup(parts.fallback.trim(), FALLBACK_LIMIT) || '알림', lines };
  if (parts.header !== undefined && parts.header.trim() !== '') card.header = parts.header;
  if (parts.code !== undefined && parts.code.trim() !== '') card.code = parts.code;
  const buttons = (parts.buttons ?? []).filter(carriesItsId);
  if (buttons.length > 0) card.buttons = buttons;
  return card;
}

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
  auto: '작업 디렉터리 안에서는 묻지 않고 진행하고, 경계를 넘는 요청만 승인을 요청합니다',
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

function stopButton(sessionId: string): Button {
  return { actionId: ACTIONS.stop, value: sessionId, label: '중지', style: 'danger' };
}

/**
 * The button that leaves `current`: it names the mode it switches to and is not a toggle. Only
 * `ask` offers the switch to automatic; a mode this version does not know offers the way back to `ask`.
 */
function modeButton(current: Mode, sessionId: string): Button {
  if (current !== 'ask') return { actionId: ACTIONS.setAsk, value: sessionId, label: '승인 모드로' };
  return {
    actionId: ACTIONS.setAuto,
    value: sessionId,
    label: '자동 모드로',
    confirm: { title: '자동 모드로 전환', text: AUTO_EFFECT, confirm: '자동으로 전환', deny: '취소' },
  };
}

function approveAndAutoButton(approvalId: string): Button {
  return {
    actionId: ACTIONS.approveAndAuto,
    value: approvalId,
    label: '승인 + 이후 자동',
    confirm: {
      title: '승인하고 자동 모드로 전환',
      text: `이 요청을 승인하고, 이후에는 ${AUTO_EFFECT}`,
      confirm: '승인 + 자동',
      deny: '취소',
    },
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

/** How a task goes on after it stopped. */
const REPLY_CONTINUES = '이 스레드에 답글을 달면 이어서 진행합니다.';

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
};

/**
 * The session header posted when a task is accepted.
 *
 * Guarantees: shows the agent, the machine, the project or directory (relative to home as `~/...`
 * when it lies inside it), the mode, and that a reply in the thread continues the task. Its one
 * button switches to the other mode and carries the session id; switching to automatic asks for
 * confirmation and is offered in `ask` mode only, so a mode this version does not know shows the
 * switch to `ask`.
 */
export function controlCard(view: SessionView): Card {
  const agent = agentLabel(view.agent);
  const directory = displayPath(view.cwd, view.home);
  const mode = modeLabel(view.mode);
  const applies = view.modeApplies === 'next_turn' ? ' (다음 턴부터 적용)' : '';
  const hint = modeHint(view.mode);
  const place =
    view.project === undefined
      ? `디렉터리 ${codeSpan(directory)}`
      : `프로젝트 ${codeSpan(view.project, 60)} · ${codeSpan(directory)}`;
  return buildCard({
    fallback: `${inertLine(view.machine, 60)} · ${agent} · ${inertLine(directory, 120)} · ${mode} 모드`,
    header: `${agent} · ${plainName(view.machine)}`,
    lines: [
      place,
      `모드: *${mode}*${applies}${hint === undefined ? '' : ` · ${hint}`}`,
      '이 스레드에 답글을 달면 작업을 이어갑니다.',
    ],
    buttons: [modeButton(view.mode, view.sessionId)],
  });
}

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
};

const PHASE_STATUS: Readonly<Record<ActivityView['phase'], { mark: string; label: string }>> = {
  queued: { mark: '🕒', label: '대기 중' },
  starting: { mark: '🚀', label: '시작하는 중' },
  running: { mark: '⏳', label: '작업 중' },
  waiting_approval: { mark: '✋', label: '승인 대기 중' },
};

/** For a phase the types rule out: it must not read as any of the real ones. */
const PHASE_STATUS_UNKNOWN = { mark: '❔', label: '상태를 알 수 없음' };

const STEP_MARK: Readonly<Record<ActivityStep['status'], string>> = { running: '▶️', ok: '✅', failed: '❌' };

/** For a step whose status is none of the three: neither done nor failed. */
const STEP_MARK_UNKNOWN = '❔';

function activityFacts(view: ActivityView, total: number, failed: number): string[] {
  const facts: string[] = [];
  if (view.phase === 'queued' && view.queuedPosition !== undefined) {
    facts.push(`대기열 ${count(view.queuedPosition)}번째`);
  }
  facts.push(`${formatDuration(view.elapsedMs)} 경과`);
  if (total > 0) facts.push(`단계 ${count(total)}개${failed > 0 ? ` (실패 ${count(failed)}개)` : ''}`);
  return facts;
}

/**
 * The single message edited in place while a turn runs.
 *
 * Guarantees: its size does not depend on the length of the turn. It shows the phase, the elapsed
 * time, the number of steps and failures, the queue position while queued, the last five steps
 * with a status mark, and at most one line of narration. Step labels and narration are agent text
 * and are made inert. Buttons: stop, and the switch to the other mode; both carry the session id.
 * A phase or a step status that is none of the known ones is shown as unknown.
 */
export function activityCard(view: ActivityView): Card {
  const total = whole(view.totals?.steps ?? view.steps.length);
  const failed = whole(view.totals?.failed ?? view.steps.filter((step) => step.status === 'failed').length);
  const { mark, label } = own(PHASE_STATUS, view.phase, PHASE_STATUS_UNKNOWN);
  const facts = activityFacts(view, total, failed).join(' · ');
  const shown = view.steps.slice(-ACTIVITY_STEPS_SHOWN);
  const earlier = total - shown.length;
  const note = view.note === undefined ? '' : inertLine(view.note, 300);
  return buildCard({
    fallback: `${label} · ${facts}`,
    lines: [
      `${mark} *${label}* · ${facts}`,
      earlier > 0 ? `… 이전 단계 ${count(earlier)}개` : undefined,
      ...shown.map((step) => {
        const stepMark = own(STEP_MARK, step.status, STEP_MARK_UNKNOWN);
        return `${stepMark} ${inertLine(step.label, 120) || '(이름 없는 단계)'}`;
      }),
      note === '' ? undefined : `💬 ${note}`,
    ],
    buttons: [stopButton(view.sessionId), modeButton(view.mode, view.sessionId)],
  });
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

/**
 * The final state of the activity message.
 *
 * Guarantees: shows the outcome, the duration, the step count and the token counts. A cost is
 * shown only when it is a positive number and is always labelled as an estimate. No buttons: the
 * turn is over. An outcome that is none of the four reads as unknown, never as completed.
 */
export function finishedActivity(view: FinishedView): Card {
  const { mark, label } = own(OUTCOME, view.outcome, OUTCOME_UNKNOWN);
  const facts = `${formatDuration(view.durationMs)} · 단계 ${count(view.stepCount)}개`;
  const usage = [
    `토큰 입력 ${count(view.inputTokens)} · 출력 ${count(view.outputTokens)}`,
    costText(view.costUsd),
  ];
  return buildCard({
    fallback: `${label} · ${facts}`,
    lines: [`${mark} *${label}* · ${facts}`, usage.filter((part) => part !== undefined).join(' · ')],
  });
}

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
};

/** An approval card and, when the detail is too long to show whole, the file to post just before it. */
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
  return Object.hasOwn(KIND_LABEL, kind) ? kind : 'other';
}

const ESCALATION_WARNING: Readonly<Record<AgentKind, string>> = {
  claude:
    '⚠️ *샌드박스 밖 실행 요청입니다.* 승인하면 이 명령은 샌드박스 밖에서 실행되어, 자격증명을 포함해 이 계정이 접근할 수 있는 모든 것에 접근할 수 있습니다.',
  codex: '⚠️ *경계 밖 쓰기 요청입니다.* 승인하면 이 명령은 보호 경로를 제외한 어디에나 쓸 수 있습니다.',
};

/** The host and paths a request names, as one line; undefined when it names none. */
function targetLine(request: PermissionRequest, home: string | undefined): string | undefined {
  const parts: string[] = [];
  if (request.host !== undefined && request.host !== '') parts.push(`호스트 ${codeSpan(request.host)}`);
  const paths = (request.paths ?? []).map((path) => displayPath(path, home));
  if (paths.length > 0) parts.push(`경로 ${nameList(paths, PATHS_SHOWN, PATH_LIMIT)}`);
  return parts.length > 0 ? `대상: ${parts.join(' · ')}` : undefined;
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

/** The start of `text` that fits in `budget` once escaped, ended at a line break when one is near. */
function headWithin(text: string, budget: number): string {
  let end = 0;
  let cost = 0;
  while (end < text.length) {
    cost += ESCAPES[text.charAt(end)]?.length ?? 1;
    if (cost > budget) break;
    end += 1;
  }
  return headOf(text, end);
}

/** A marked excerpt of a detail that is too long to show whole. */
function excerptOf(text: string): string {
  const head = headWithin(text, EXCERPT_LIMIT).trimEnd();
  return `${head}\n… [발췌 끝: 전체 ${count(text.length)}자 가운데 앞 ${count(head.length)}자만 표시]`;
}

/** The request in one line: its summary, or the tool or kind when the agent gave none. */
function requestSummary(request: PermissionRequest): string {
  return inertLine(request.summary) || inertLine(request.tool, 60) || KIND_LABEL[knownKind(request.kind)];
}

/** Who asks, for what kind of action, with which tool, where, and in which mode. */
function requestFacts(request: PermissionRequest, context: ApprovalContext): string {
  return [
    agentLabel(context.agent),
    KIND_LABEL[knownKind(request.kind)],
    `도구 ${codeSpan(request.tool, 60)}`,
    `디렉터리 ${codeSpan(displayPath(context.cwd, context.home))}`,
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
      `📎 전체 내용(${count(detail.text.length)}자)은 바로 위에 올린 첨부 파일 ${codeSpan(attached)}에 있습니다. 아래는 앞부분 발췌이니 승인하기 전에 파일을 확인하세요.`,
    );
  }
  return notes;
}

function approvalButtons(context: ApprovalContext, escalation: boolean): Button[] {
  const buttons: Button[] = [
    {
      actionId: ACTIONS.approve,
      value: context.approvalId,
      label: '승인',
      style: escalation ? 'danger' : 'primary',
    },
    { actionId: ACTIONS.deny, value: context.approvalId, label: '거부' },
  ];
  if (!escalation && context.mode === 'ask') buttons.push(approveAndAutoButton(context.approvalId));
  return buttons;
}

/**
 * The message that asks the owner to approve or deny one request.
 *
 * Guarantees:
 * - The owner can see everything they approve. A detail of at most `INLINE_DETAIL_LIMIT` is the
 *   card's `code`, whole. A longer one comes back as `attachment` (the complete detail, to be
 *   posted just before the card); the card then shows an excerpt that says where it stops, and a
 *   line saying the full text is in the attached file just above. A detail that shows nothing
 *   (whitespace, however much of it) is no detail: the card says that there is none, and no file
 *   is made of it.
 * - Invisible characters are removed from everything shown, the attached file included. For the
 *   detail the card says how many were removed and that the real request holds them.
 * - The card shows the request summary, the agent, the kind of request, the tool, the working
 *   directory and any host or paths the request names (the first three paths, the rest counted);
 *   all agent text in lines is inert, and text that is cut ends in a visible `…`.
 * - An agent it does not know gets the Claude warning, the stronger of the two.
 * - A request that leaves the sandbox boundary (`escalation` is anything but `false`) starts with a
 *   warning written for the agent: for Claude, that the command runs outside the sandbox with access
 *   to everything the account can reach, credentials included; for Codex, that it may write
 *   anywhere except protected paths.
 * - Buttons carry the approval id only: approve, deny, and "approve, then automatic" with a confirm
 *   dialog. The last one is offered only in `ask` mode for a request that is not an escalation.
 * - The fallback is `<machine>: 승인 필요 - <summary>`.
 */
export function approvalCard(request: PermissionRequest, context: ApprovalContext): ApprovalMessage {
  const escalation = request.escalation !== false;
  const detail = sanitizeCode(request.detail);
  const inline = detail.text.trim() === '' || markupLength(detail.text) <= INLINE_DETAIL_LIMIT;
  const fileName = `approval-${knownKind(request.kind)}.txt`;
  const summary = requestSummary(request);
  const card = buildCard({
    fallback: `${inertLine(context.machine, 60)}: 승인 필요 - ${summary}`,
    header: '승인 필요',
    lines: [
      escalation ? own(ESCALATION_WARNING, context.agent, ESCALATION_WARNING.claude) : undefined,
      `요청: ${summary}`,
      requestFacts(request, context),
      targetLine(request, context.home),
      ...detailNotes(detail, inline ? undefined : fileName),
      '답글을 달면 그 내용을 사유로 이 요청을 거부합니다.',
    ],
    code: inline ? detail.text : excerptOf(detail.text),
    buttons: approvalButtons(context, escalation),
  });
  return inline ? { card } : { card, attachment: { name: fileName, content: detail.text } };
}

/** How an approval ended. */
export type ApprovalOutcome = Exclude<ApprovalState, 'pending'>;

const RESOLVED: Readonly<Record<ApprovalOutcome, string>> = {
  approved: '✅ 승인함',
  denied: '🚫 거부함',
  superseded: '↩️ 답글을 받아 거부함',
  expired: '⌛ 만료됨',
  cancelled: '⏹️ 작업 중지 또는 재시작으로 취소됨',
};

/** For a state the types rule out: it must not read as any of the real outcomes. */
const RESOLVED_UNKNOWN = '❔ 처리 결과를 알 수 없음';

/**
 * The one line that replaces an approval card once it is decided.
 *
 * Guarantees: one line naming the outcome and the request summary, made inert; no buttons, no code.
 * `cancelled` says why nobody decided: the task was stopped or the bridge restarted, and the
 * request no longer exists. An outcome that is none of the five reads as unknown, never as approved.
 */
export function approvalResolved(outcome: ApprovalOutcome, summary: string): Card {
  const line = `${own(RESOLVED, outcome, RESOLVED_UNKNOWN)} · ${inertLine(summary, 200) || '요청'}`;
  return buildCard({ fallback: line, lines: [line] });
}

// ----------------------------------------------------------------------------- errors and stops

const ERRORS: Readonly<Record<ErrorClass, { text: string; resume: boolean; fresh: boolean }>> = {
  credentials: {
    text: '자격증명 문제로 작업을 진행할 수 없습니다. 이 머신의 Bedrock 자격증명을 확인해 주세요.',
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

/**
 * The message posted when a turn fails, hits a limit or is stopped.
 *
 * Guarantees: one fixed Korean sentence per error class, which is also the fallback. `message`
 * (from the agent or its driver) is shown as preformatted text, cut to 1,000 characters with a
 * visible mark. Buttons carry the session id: continue for every class but `credentials`, and
 * start fresh for `limit`, `interrupted` and `unknown`. A credentials failure has no buttons,
 * because nothing the owner can click repairs it. A failure of the model service (`throttled`,
 * `server`) or of the network may pass when tried again, so it offers to continue and nothing else.
 */
export function errorCard(errorClass: ErrorClass, message: string, sessionId: string): Card {
  const { text, resume, fresh } = own(ERRORS, errorClass, ERRORS.unknown);
  const detail = sanitizeCode(message).text.trim();
  const cut = detail.length > ERROR_MESSAGE_LIMIT;
  return buildCard({
    fallback: text,
    lines: [`⚠️ ${text}`],
    code: cut ? `${clip(detail, ERROR_MESSAGE_LIMIT)}\n[오류 메시지가 길어 뒷부분을 생략했습니다]` : detail,
    buttons: sessionButtons(sessionId, resume, fresh),
  });
}

/** Why a task stopped, as far as the owner is told. A thread that is gone is told nothing. */
export type StoppedReason = 'owner' | 'shutdown' | 'timeout' | 'approval_expired';

const STOPPED: Readonly<Record<StoppedReason, { text: string; resume: boolean; fresh: boolean }>> = {
  owner: { text: '요청에 따라 작업을 중지했습니다.', resume: true, fresh: true },
  timeout: { text: '턴이 제한 시간을 넘겨 작업을 중지했습니다.', resume: true, fresh: true },
  approval_expired: { text: '승인 요청에 제때 답이 없어 작업을 중지했습니다.', resume: true, fresh: false },
  shutdown: { text: RESTARTED, resume: false, fresh: false },
};

/** For a reason the types rule out: it claims no cause, and the owner can still continue. */
const STOPPED_UNKNOWN = { text: '작업을 중지했습니다.', resume: true, fresh: true };

/**
 * The message that says why a task stopped.
 *
 * Guarantees: one fixed Korean sentence per reason, which is also the fallback, and a line saying
 * that a reply in the thread continues the task. Buttons carry the session id: continue and start
 * afresh after a stop the owner asked for and after a turn that ran past its time limit; continue
 * alone after an approval nobody decided in time; none after a shutdown, whose two lines are those
 * of `notices.restarted`. A reason that is none of the four names no cause and keeps both buttons.
 * No code: nothing here is agent text.
 */
export function stoppedCard(reason: StoppedReason, sessionId: string): Card {
  const { text, resume, fresh } = own(STOPPED, reason, STOPPED_UNKNOWN);
  return buildCard({
    fallback: text,
    lines: [`⏹️ ${text}`, REPLY_CONTINUES],
    buttons: sessionButtons(sessionId, resume, fresh),
  });
}

// ----------------------------------------------------------------------------- answers without Markdown

const PLAIN_TEXT_NOTE = '서식을 적용하지 못해 일반 텍스트로 표시합니다.';

/** `text` without the blank lines it starts with and the whitespace it ends in. Its first line keeps its indentation. */
function withoutBlankEdges(text: string): string {
  const first = text.search(/\S/);
  return first === -1 ? '' : text.slice(text.lastIndexOf('\n', first) + 1).trimEnd();
}

/** The mark that ends a text cut to `shown` of its `total` characters. */
function cutMark(total: number, shown: number): string {
  return `\n… [뒷부분 생략: 전체 ${count(total)}자 가운데 앞 ${count(shown)}자만 표시]`;
}

/**
 * An answer the chat service refused as Markdown, as text it cannot refuse for its markup.
 *
 * Guarantees:
 * - The text is the card's `code`: preformatted, so nothing in it acts as markup. Invisible
 *   characters, the blank lines it starts with and the whitespace it ends in are removed, and
 *   every line ending is written as a line feed (`sanitizeCode`); nothing visible is changed. A
 *   line above it says that formatting was not applied.
 * - A text longer than `CARD_LIMITS.codeLength` is cut so that it fits together with a mark at
 *   its end that says how much of it is shown; the cut lies at a line break when that keeps at
 *   least half of what fits, and a second line of the card says that the end is missing.
 * - The fallback is the first line of the text that is not blank, made inert.
 * - A blank text gives a card that says there is nothing to show.
 *
 * @param text The answer as the agent wrote it. It need not be neutralised first, and a text that
 *   was neutralised would show its entities as they are written.
 */
export function plainTextCard(text: string): Card {
  const body = withoutBlankEdges(sanitizeCode(text).text);
  if (body === '') return notice('표시할 내용이 없습니다.');
  const lineEnd = body.indexOf('\n');
  const fallback = inertLine(lineEnd === -1 ? body : body.slice(0, lineEnd));
  if (body.length <= CODE_LIMIT) return buildCard({ fallback, lines: [PLAIN_TEXT_NOTE], code: body });
  // The mark is longest when it names the largest count that can be shown, so this much room always holds it.
  const head = headOf(body, CODE_LIMIT - cutMark(body.length, CODE_LIMIT).length);
  return buildCard({
    fallback,
    lines: [PLAIN_TEXT_NOTE, '⚠️ 길이 제한으로 뒷부분을 생략했습니다.'],
    code: head + cutMark(body.length, head.length),
  });
}

/**
 * The last resort when an answer could not be posted in any form.
 *
 * Guarantees: three short lines of fixed text and one id, no code and no buttons, so that the chat
 * service has nothing to refuse. It says that the answer could not be posted, shows the session id
 * as inert inline code, and says that a reply in the thread can ask for the answer again.
 */
export function unpostableCard(sessionId: string): Card {
  return notice('답변을 채팅에 게시하지 못했습니다.', [
    `세션 ID: ${codeSpan(sessionId, 80)}`,
    '이 스레드에 답글을 달아 답변을 다시 요청할 수 있습니다.',
  ]);
}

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
    text: '승인 모드와 자동 모드를 전환합니다',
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
  return names === undefined ? COMMANDS : COMMANDS.filter((command) => names.includes(command.name));
}

function notice(
  text: string,
  more: readonly (string | undefined)[] = [],
  buttons: readonly Button[] = [],
): Card {
  return buildCard({ fallback: text, lines: [text, ...more], buttons });
}

function knownProjects(aliases: readonly string[]): string {
  return aliases.length === 0
    ? '등록된 프로젝트가 없습니다.'
    : `등록된 프로젝트: ${nameList(aliases, NAMES_SHOWN)}`;
}

/**
 * Short replies that explain why nothing was started, or what just happened to a session.
 *
 * Guarantees: every notice is a card of at most three lines whose first line is also its fallback.
 * Names typed by a person or read from configuration are shown as inert inline code; a summary
 * written by an agent and a reason found by a check are shown as one inert line. A notice has no
 * button, except the one that offers to start afresh.
 */
export const notices = {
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
    return notice(`모르는 명령입니다: ${codeSpan(`!${word}`, 60)}`, [
      `쓸 수 있는 명령: ${usages.join(' ')}`,
      `자세한 설명은 ${codeSpan('!help')}로 볼 수 있습니다.`,
    ]);
  },

  /** The task was accepted and waits for a free slot. */
  queued(position: number): Card {
    return notice(`대기열 ${count(position)}번째입니다. 자리가 나면 자동으로 시작합니다.`);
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
    const word = name.replace(/^[!！]/u, '');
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
   */
  cannotContinue(sessionId: string): Card {
    return notice(
      '이 대화는 더 이어갈 수 없습니다.',
      [`새로 시작 버튼이나 ${codeSpan('!new')}로 새 대화를 시작한 뒤 메시지를 다시 보내 주세요.`],
      [startFreshButton(sessionId)],
    );
  },

  /**
   * Messages the owner sent were not passed to the agent, because it ended first.
   * @param messages How many; the number is left out when it is not at least one.
   */
  undelivered(messages: number): Card {
    const total = whole(messages);
    const subject = total > 0 ? `메시지 ${count(total)}개가` : '메시지가';
    return notice(`${subject} 에이전트에 전달되지 않았습니다. 다시 보내 주세요.`);
  },

  /**
   * The tokens this machine may use in a day are used up, so no turn was started and the message
   * was not kept. A day is a calendar day in UTC (`usage.ts`), and the notice says so.
   */
  dailyCapReached(usedTokens: number, capTokens: number): Card {
    return notice('이 머신의 오늘 토큰 한도를 모두 써서 작업을 시작하지 않았습니다.', [
      `오늘 사용량 ${count(usedTokens)} 토큰 · 한도 ${count(capTokens)} 토큰`,
      '한도는 UTC 자정에 다시 채워집니다. 그 뒤에 메시지를 다시 보내 주세요.',
    ]);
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
   * A directive asked for an agent this machine cannot run, so nothing was started.
   * @param agent The agent as it was asked for.
   * @param available The agents this machine can run, by the word that selects them.
   */
  agentUnavailable(agent: string, available: readonly AgentKind[]): Card {
    return notice(
      `${codeSpan(agent, 60)} 에이전트는 이 머신에 설정되어 있지 않아 작업을 시작하지 않았습니다.`,
      [
        available.length === 0
          ? '이 머신에는 쓸 수 있는 에이전트가 없습니다.'
          : `쓸 수 있는 에이전트: ${nameList(available, NAMES_SHOWN)}`,
      ],
    );
  },

  /** The message held text and files: the text was passed on, the files were not read. */
  attachmentsIgnored(): Card {
    return notice('첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 전달했습니다.');
  },
} as const;

// ----------------------------------------------------------------------------- mentions

/**
 * What a chat user id looks like: `U` or `W`, then upper-case letters and digits, 40 characters at
 * most. Nothing else is ever put between `<@` and `>`.
 */
const USER_ID = /^[UW][A-Z0-9]{1,39}$/;

/**
 * The token that mentions the owner, for the start of a Markdown message: `<@U0000000001>`.
 *
 * The caller puts it in front of text that has ALREADY been through `neutralizeMarkdown`
 * (`core/markdown-safety.ts`); neutralising afterwards would turn the mention into plain text.
 * This function and `withMention` are the only places a live mention is produced.
 *
 * @param ownerUserId The owner's user id from the bridge's configuration. Never text from an agent,
 *   a file or a chat message.
 * @throws when `ownerUserId` is not shaped like a user id, so that `!channel`, a second token or
 *   any other markup can never be smuggled into a mention. The message does not repeat the value.
 */
export function mentionPrefix(ownerUserId: string): string {
  if (typeof ownerUserId !== 'string' || !USER_ID.test(ownerUserId)) {
    throw new TypeError('cannot mention: the value is not a chat user id');
  }
  return `<@${ownerUserId}>`;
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
 * A card that fits into one chat message still fits afterwards. Every card of this file has a
 * line to spare. A card with `CARD_LIMITS.lines` lines has none, so there the mention goes in front
 * of the first line instead, and that line is cut, visibly, if it no longer fits.
 *
 * @param ownerUserId The owner's user id from the bridge's configuration; see `mentionPrefix`.
 * @throws when `ownerUserId` is not shaped like a user id.
 */
export function withMention(card: Card, ownerUserId: string): Card {
  const mention = mentionPrefix(ownerUserId);
  const copy = structuredClone(card);
  const first = copy.lines[0];
  if (first === mention || first?.startsWith(`${mention} `) === true) return copy;
  if (first === undefined || copy.lines.length < CARD_LIMITS.lines) copy.lines.unshift(mention);
  else copy.lines[0] = clipMarkup(`${mention} ${first}`, LINE_LIMIT);
  return copy;
}

// ----------------------------------------------------------------------------- Markdown texts

/**
 * Untrusted text as one line of Markdown prose.
 *
 * `&`, `<` and `>` become entities: measured on the real service, that is what keeps `<@U…>`,
 * `<!here>` and `<url|label>` from acting inside Markdown text, and a backslash does not
 * (docs/probes.md). Markdown punctuation is backslash-escaped, parentheses included, so that
 * `[label](url)` cannot hide its target whether or not the service honours the escapes.
 */
function markdownLine(text: string, max: number): string {
  return escapeMarkup(clip(oneLine(text), max).replace(/[\\`*_[\]()~|]/g, '\\$&'));
}

/** Untrusted text as a Markdown code span. */
function markdownCode(text: string, max: number = 200): string {
  const shown = clip(oneLine(text), max).replaceAll('`', 'ˋ');
  return shown === '' ? '(비어 있음)' : `\`${shown}\``;
}

/** What `helpText` adapts to. */
export type HelpOptions = {
  /** This machine's name, shown in the title. */
  machine?: string;
  /** Agents that can be chosen with a directive; both when absent. */
  agents?: readonly AgentKind[];
  /** Names of the commands that are available (without `!`); all commands when absent. */
  commands?: readonly string[];
};

/**
 * The answer to `!help`, as Markdown.
 *
 * Guarantees: describes how a task starts and continues, the directives (and that a colon needs a
 * space after it to count), every available command with its Korean synonym, and the two modes.
 * Static apart from the machine name, which is shown as inline code. Agents and commands are named
 * from the lists in this file, each once and only when the caller says it is available, so nothing
 * the caller hands over is printed but the machine name.
 */
export function helpText(options: HelpOptions = {}): string {
  const agents = (Object.keys(AGENT_LABEL) as AgentKind[])
    .filter((agent) => options.agents === undefined || options.agents.includes(agent))
    .map((agent) => `\`${agent}:\``);
  const title =
    options.machine === undefined ? '**사용법**' : `**사용법** (머신 ${markdownCode(options.machine, 60)})`;
  const commands = commandsFor(options.commands).map((command) => {
    const also = (command.also ?? []).map((word) => ` \`${word}\``).join('');
    return `- \`${command.usage}\`${also}: ${command.text}`;
  });
  const lines = [
    title,
    '',
    '- 봇에게 DM을 보내거나 채널에서 메시지 맨 앞에 봇을 멘션하면 새 작업이 시작됩니다.',
    '- 작업 스레드에 답글을 달면 그 작업을 이어갑니다.',
    '- 메시지를 받으면 👀 반응을 답니다. 10초 안에 반응이 없으면 이 머신이 메시지를 받지 못한 것입니다.',
    '',
    '**지시어** (새 작업 메시지의 맨 앞에, 순서와 관계없이)',
    agents.length === 0 ? undefined : `- ${agents.join(' ')}: 에이전트 선택`,
    '- `ask:` `auto:`: 시작 모드 선택',
    '- `<별칭>:` 또는 `[별칭]`: 프로젝트 선택',
    '- 콜론 뒤는 띄어 씁니다(`auto: 고쳐줘`). `auto:complete`처럼 붙여 쓰면 지시어가 아니라 본문으로 읽습니다.',
    '',
    '**명령**',
    ...commands,
    '',
    '**모드**',
    `- 승인(ask): ${MODE_HINT.ask}.`,
    `- 자동(auto): ${MODE_HINT.auto}.`,
  ];
  return lines.filter((line) => line !== undefined).join('\n');
}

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

function statusEntry(session: StatusSession, index: number, home: string | undefined): string {
  const place =
    session.project === undefined
      ? markdownCode(displayPath(session.cwd, home), 120)
      : `${markdownCode(session.project, 60)} (${markdownCode(displayPath(session.cwd, home), 120)})`;
  const head = [
    `**${own(PHASE_LABEL, session.phase, '알 수 없음')}**`,
    agentLabel(session.agent),
    place,
    `${modeLabel(session.mode)} 모드`,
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
 * text fits: escaping can make an entry several times as long as what it shows.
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
    return [head, '', ...entries.slice(0, shown), ...rest, ...foot].join('\n');
  };
  let shown = entries.length;
  while (shown > 0 && textWith(shown).length > MARKDOWN_LIMIT) shown -= 1;
  return textWith(shown);
}

/**
 * The answer to `!status`, as Markdown.
 *
 * Guarantees: names the machine, counts the sessions by phase and lists at most 20 of them with
 * agent, project or directory, mode, title, token counts and estimated cost; the rest are counted,
 * not dropped silently. Titles and paths are made inert. The text fits into one message: fewer
 * sessions are listed when twenty of them, with everything escaped, would not.
 */
export function statusText(view: StatusView): string {
  const facts = [
    view.version === undefined ? undefined : `버전 ${markdownCode(view.version, 40)}`,
    view.maxRunningTurns === undefined ? undefined : `동시 실행 한도 ${count(view.maxRunningTurns)}`,
    view.sessions.length === 0 ? undefined : phaseTally(view.sessions),
  ];
  const head = [
    `**머신 ${markdownCode(view.machine, 60)} 상태**`,
    ...facts.filter((fact) => fact !== undefined),
  ];
  if (view.sessions.length === 0) return `${head.join(' · ')}\n\n진행 중인 작업이 없습니다.`;
  const entries = view.sessions
    .slice(0, SESSIONS_SHOWN)
    .map((session, index) => statusEntry(session, index, view.home));
  return listText(head.join(' · '), entries, view.sessions.length, '세션');
}

/** What `projectsText` lists. */
export type ProjectsView = {
  machine: string;
  /** Home directory of the account the bridge runs as; paths inside it are shown as `~/...`. */
  home?: string;
  /** The project a direct message without a directive runs in. */
  defaultAlias: string;
  /** Every configured project with its working directory, in the order they are to be listed. */
  projects: readonly { alias: string; cwd: string }[];
};

/**
 * The answer to `!projects`, as Markdown.
 *
 * Guarantees: names the machine, counts the projects, names the default one and lists at most 40
 * of them with alias and directory (relative to home as `~/...` when it lies inside it), the
 * default marked; the rest are counted, not dropped silently. It ends with how a project is
 * chosen. Aliases and paths are inert code. The text fits into one message.
 */
export function projectsText(view: ProjectsView): string {
  const title = `**머신 ${markdownCode(view.machine, 60)} 프로젝트**`;
  if (view.projects.length === 0) return `${title}\n\n등록된 프로젝트가 없습니다.`;
  const named = oneLine(view.defaultAlias) !== '';
  const head = [
    title,
    `${count(view.projects.length)}개`,
    named ? `기본 ${markdownCode(view.defaultAlias, 60)}` : undefined,
  ];
  const entries = view.projects.slice(0, PROJECTS_SHOWN).map((project) => {
    const mark = named && project.alias === view.defaultAlias ? ' (기본)' : '';
    const directory = markdownCode(displayPath(project.cwd, view.home), 120);
    return `- ${markdownCode(project.alias, 60)}${mark}: ${directory}`;
  });
  const how = [
    '새 작업 메시지를 `<별칭>:` 또는 `[별칭]`으로 시작하면 그 프로젝트에서 실행합니다.',
    named ? '프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.' : undefined,
  ];
  return listText(
    head.filter((part) => part !== undefined).join(' · '),
    entries,
    view.projects.length,
    '프로젝트',
    ['', how.filter((part) => part !== undefined).join(' ')],
  );
}

/** What `versionText` reports. */
export type VersionView = {
  machine: string;
  /** Bridge version, when known. */
  version?: string;
};

/**
 * The answer to `!version`, as Markdown.
 *
 * Guarantees: one line that names the machine and the version of the bridge, both as inert code,
 * or says that the version is not known.
 */
export function versionText(view: VersionView): string {
  const machine = `**머신 ${markdownCode(view.machine, 60)}**`;
  const version = view.version === undefined ? '' : oneLine(view.version);
  return version === ''
    ? `${machine} · 브리지 버전을 알 수 없습니다.`
    : `${machine} · 브리지 버전 ${markdownCode(version, 40)}`;
}
