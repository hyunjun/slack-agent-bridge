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
 *   puts into a line, a fallback or a Markdown text is an entity.
 *
 * Sizes: every card has a non-empty fallback and stays under 40 lines of under 3,000 characters.
 * No card grows with the length of a turn.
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
 * the card shows an excerpt. One block of chat text holds 3,000 characters; counting the escaped
 * size keeps a detail inside one block however the adapter renders it.
 */
export const INLINE_DETAIL_LIMIT = 2500;

/** Steps listed on the activity card; older ones are only counted. */
export const ACTIVITY_STEPS_SHOWN = 5;

const EXCERPT_LIMIT = 1500;
const ERROR_MESSAGE_LIMIT = 1000;
const LINE_LIMIT = 2900;
const FALLBACK_LIMIT = 300;
const NAMES_SHOWN = 20;
const PATHS_SHOWN = 3;
/** Long enough that a real path is shown whole: its last part, the file, is what the owner decides on. */
const PATH_LIMIT = 200;
const SESSIONS_SHOWN = 20;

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

/** A cost reported by an agent is an estimate, and the text says so. Nothing when there is no cost. */
function costText(costUsd: number | undefined): string | undefined {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd <= 0) return undefined;
  const amount = costUsd < 0.01 ? '$0.01 미만' : `약 $${costUsd.toFixed(2)}`;
  return `예상 비용 ${amount} (추정치)`;
}

/** `path` with the home directory written as `~`, when it lies inside it. */
function displayPath(path: string, home: string | undefined): string {
  const base = (home ?? '').replace(/\/+$/, '');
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

/** Assemble a card: drop empty lines, keep every line and the fallback within the chat service's sizes. */
function buildCard(parts: CardParts): Card {
  const lines: string[] = [];
  for (const line of parts.lines) {
    if (line !== undefined && line.trim() !== '') lines.push(clipMarkup(line, LINE_LIMIT));
  }
  const card: Card = { fallback: clipMarkup(parts.fallback.trim(), FALLBACK_LIMIT) || '알림', lines };
  if (parts.header !== undefined && parts.header.trim() !== '') card.header = parts.header;
  if (parts.code !== undefined && parts.code.trim() !== '') card.code = parts.code;
  if (parts.buttons !== undefined && parts.buttons.length > 0) card.buttons = [...parts.buttons];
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

const AUTO_EFFECT =
  '작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.';

function stopButton(sessionId: string): Button {
  return { actionId: ACTIONS.stop, value: sessionId, label: '중지', style: 'danger' };
}

/** The button that leaves `current`: it names the mode it switches to and is not a toggle. */
function modeButton(current: Mode, sessionId: string): Button {
  if (current === 'auto') return { actionId: ACTIONS.setAsk, value: sessionId, label: '승인 모드로' };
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
 * confirmation.
 */
export function controlCard(view: SessionView): Card {
  const agent = agentLabel(view.agent);
  const directory = displayPath(view.cwd, view.home);
  const mode = modeLabel(view.mode);
  const applies = view.modeApplies === 'next_turn' ? ' (다음 턴부터 적용)' : '';
  const place =
    view.project === undefined
      ? `디렉터리 ${codeSpan(directory)}`
      : `프로젝트 ${codeSpan(view.project, 60)} · ${codeSpan(directory)}`;
  return buildCard({
    fallback: `${inertLine(view.machine, 60)} · ${agent} · ${inertLine(directory, 120)} · ${mode} 모드`,
    header: `${agent} · ${plainName(view.machine)}`,
    lines: [
      place,
      `모드: *${mode}*${applies} · ${MODE_HINT[view.mode]}`,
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

const STEP_MARK: Readonly<Record<ActivityStep['status'], string>> = { running: '▶️', ok: '✅', failed: '❌' };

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
 */
export function activityCard(view: ActivityView): Card {
  const total = whole(view.totals?.steps ?? view.steps.length);
  const failed = whole(view.totals?.failed ?? view.steps.filter((step) => step.status === 'failed').length);
  const { mark, label } = PHASE_STATUS[view.phase];
  const facts = activityFacts(view, total, failed).join(' · ');
  const shown = view.steps.slice(-ACTIVITY_STEPS_SHOWN);
  const earlier = total - shown.length;
  const note = view.note === undefined ? '' : inertLine(view.note, 300);
  return buildCard({
    fallback: `${label} · ${facts}`,
    lines: [
      `${mark} *${label}* · ${facts}`,
      earlier > 0 ? `… 이전 단계 ${count(earlier)}개` : undefined,
      ...shown.map((step) => `${STEP_MARK[step.status]} ${inertLine(step.label, 120) || '(이름 없는 단계)'}`),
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

/**
 * The final state of the activity message.
 *
 * Guarantees: shows the outcome, the duration, the step count and the token counts. A cost is
 * shown only when it is a positive number and is always labelled as an estimate. No buttons: the
 * turn is over.
 */
export function finishedActivity(view: FinishedView): Card {
  const { mark, label } = OUTCOME[view.outcome];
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

/** The start of `text` that fits in `budget` once escaped, ended at a line break when one is near. */
function headWithin(text: string, budget: number): string {
  let end = 0;
  let cost = 0;
  while (end < text.length) {
    cost += ESCAPES[text.charAt(end)]?.length ?? 1;
    if (cost > budget) break;
    end += 1;
  }
  const high = text.charCodeAt(end - 1);
  if (end < text.length && high >= 0xd800 && high <= 0xdbff) end -= 1;
  const lineEnd = text.lastIndexOf('\n', end);
  return text.slice(0, lineEnd >= end / 2 ? lineEnd : end);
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
 *   line saying the full text is in the attached file just above.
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
  const inline = markupLength(detail.text) <= INLINE_DETAIL_LIMIT;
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
};

/** For a state the types rule out: it must not read as any of the real outcomes. */
const RESOLVED_UNKNOWN = '❔ 처리 결과를 알 수 없음';

/**
 * The one line that replaces an approval card once it is decided.
 *
 * Guarantees: one line naming the outcome and the request summary, made inert; no buttons, no code.
 * An outcome that is none of the four reads as unknown, never as approved.
 */
export function approvalResolved(outcome: ApprovalOutcome, summary: string): Card {
  const line = `${own(RESOLVED, outcome, RESOLVED_UNKNOWN)} · ${inertLine(summary, 200) || '요청'}`;
  return buildCard({ fallback: line, lines: [line] });
}

// ----------------------------------------------------------------------------- errors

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
 * because nothing the owner can click repairs it.
 */
export function errorCard(errorClass: ErrorClass, message: string, sessionId: string): Card {
  const { text, resume, fresh } = own(ERRORS, errorClass, ERRORS.unknown);
  const detail = sanitizeCode(message).text.trim();
  const cut = detail.length > ERROR_MESSAGE_LIMIT;
  const buttons: Button[] = [];
  if (resume) buttons.push(resumeButton(sessionId));
  if (fresh) buttons.push(startFreshButton(sessionId));
  return buildCard({
    fallback: text,
    lines: [`⚠️ ${text}`],
    code: cut ? `${clip(detail, ERROR_MESSAGE_LIMIT)}\n[오류 메시지가 길어 뒷부분을 생략했습니다]` : detail,
    buttons,
  });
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
 * Names typed by a person or read from configuration are shown as inert inline code.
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
    return notice('브리지가 다시 시작되어 진행 중이던 턴이 중단되었습니다.', [
      '이 스레드에 답글을 달면 이어서 진행합니다.',
    ]);
  },

  /** The machine was asleep or disconnected for a while. */
  offlineGap(minutes: number): Card {
    const total = whole(minutes);
    const span = total < 60 ? `${total}분` : `${Math.floor(total / 60)}시간 ${total % 60}분`;
    return notice(`${span}간 오프라인이었습니다. 그동안 보낸 메시지는 처리되지 않았을 수 있습니다.`);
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
 * other line, the fallback, the header, the code and the buttons are the same; a card whose first
 * line already is that mention is copied as it is, so applying this twice mentions once. The
 * fallback stays free of markup.
 *
 * @param ownerUserId The owner's user id from the bridge's configuration; see `mentionPrefix`.
 * @throws when `ownerUserId` is not shaped like a user id.
 */
export function withMention(card: Card, ownerUserId: string): Card {
  const mention = mentionPrefix(ownerUserId);
  const copy = structuredClone(card);
  if (copy.lines[0] !== mention) copy.lines.unshift(mention);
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
 * Static apart from the machine name, which is shown as inline code.
 */
export function helpText(options: HelpOptions = {}): string {
  const agents = (options.agents ?? ['claude', 'codex']).map((agent) => `\`${agent}:\``).join(' ');
  const title =
    options.machine === undefined ? '**사용법**' : `**사용법** (머신 ${markdownCode(options.machine, 60)})`;
  const commands = commandsFor(options.commands).map((command) => {
    const also = (command.also ?? []).map((word) => ` \`${word}\``).join('');
    return `- \`${command.usage}\`${also}: ${command.text}`;
  });
  return [
    title,
    '',
    '- 봇에게 DM을 보내거나 채널에서 메시지 맨 앞에 봇을 멘션하면 새 작업이 시작됩니다.',
    '- 작업 스레드에 답글을 달면 그 작업을 이어갑니다.',
    '- 메시지를 받으면 👀 반응을 답니다. 10초 안에 반응이 없으면 이 머신이 메시지를 받지 못한 것입니다.',
    '',
    '**지시어** (새 작업 메시지의 맨 앞에, 순서와 관계없이)',
    `- ${agents}: 에이전트 선택`,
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
  ].join('\n');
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
 * The answer to `!status`, as Markdown.
 *
 * Guarantees: names the machine, counts the sessions by phase and lists at most 20 of them with
 * agent, project or directory, mode, title, token counts and estimated cost; the rest are counted,
 * not dropped silently. Titles and paths are made inert. The text stays well under one message.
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
  const more = view.sessions.length - entries.length;
  const tail = more > 0 ? [`… 외 ${count(more)}개 세션`] : [];
  return [head.join(' · '), '', ...entries, ...tail].join('\n');
}
