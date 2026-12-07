/**
 * The turn in progress: what the agent has done so far, how long it has worked, and which of its
 * text is the answer.
 *
 * A turn begins when the bridge hands the agent a message and ends with the agent's `turn_end`.
 * Text the agent writes before a tool call is narration: its first line is shown as a passing note
 * and nothing of it is posted. Text after the last tool call is the answer. A turn that ends
 * without such text answers with its last narration, whole, so that what the agent said just
 * before a final tool call is not lost.
 *
 * Time that does not count against the turn's limit: waiting for the owner to decide a request,
 * and the machine being away (asleep). Time that is both is left out once.
 *
 * A message that is handed to the agent while the turn runs is counted (`handed`). The agent
 * takes such a message in where one of its steps ends, and tells nobody that it did: a turn that
 * is left to end by itself took what it was handed or leaves it to a turn of its own, and of a
 * turn that is cut nobody knows. The count is all a turn can say about it.
 *
 * What an agent sends is not trusted: text, ids and labels may be any string of any size, a driver
 * may hand over values the types rule out, and a time may be no number at all. Every function here
 * returns for all of that, and the text a turn keeps is bounded: `ANSWER_KEPT` characters of
 * answer, as many of narration, and a note of `NOTE_LIMIT`. It remembers `OPEN_STEPS_KEPT` open
 * calls and lists `ACTIVITY_STEPS_SHOWN` steps; their ids and labels are kept as the driver gave
 * them. Sizes are counted the way `String.length` counts.
 *
 * Pure: no I/O, no state between calls; no function changes the turn it is given. A call that
 * changes nothing returns the turn it was given.
 */

import type { ActivityStep, FinishedView } from './renderer.ts';
import { ACTIVITY_STEPS_SHOWN } from './renderer.ts';
import type { TurnOutcome } from './types.ts';

/** Longest note shown on the activity message, in characters. */
export const NOTE_LIMIT = 300;

/** Most characters of answer text kept for one turn; what comes before is dropped and counted. */
export const ANSWER_KEPT = 400_000;

/** Most tool calls remembered as running at once; an agent that starts more loses track of the oldest. */
export const OPEN_STEPS_KEPT = 100;

export type TurnState = {
  startedAt: number;
  /** Milliseconds of this turn that do not count against its limit, without the wait in progress. */
  uncountedMs: number;
  /**
   * When the wait for the owner began; present exactly while a request is open. Time the machine
   * was away since then moves it that much later (`addAway`).
   */
  waitingSince?: number;
  /** Tool calls that have started and not ended, oldest first; each id once. */
  open: { id: string; label: string }[];
  /** The most recent steps, oldest first; at most `ACTIVITY_STEPS_SHOWN`. */
  steps: ActivityStep[];
  /** Counts for the whole turn: every step, listed or not, and how many of them failed. */
  totals: { steps: number; failed: number };
  /** The first line of the latest narration, at most `NOTE_LIMIT` characters. */
  note?: string;
  /** Text blocks since the last tool call began. The oldest may have lost its beginning (`dropped`). */
  answer: string[];
  /** The latest narration, whole. */
  narration?: string;
  /**
   * Characters of answer text that were dropped because the turn wrote more than `ANSWER_KEPT`:
   * what is missing from the start of `answer`, or of `narration` while no text has followed it.
   */
  dropped: number;
  /** Policy rules the owner was already told about in this turn. */
  told: string[];
  /**
   * Messages that were handed to the agent while this turn ran, after the one that began it. A
   * whole number from zero to `Number.MAX_SAFE_INTEGER`.
   */
  handed: number;
  inputTokens: number;
  /** The part of `inputTokens` that was read from a cache. */
  cachedInputTokens: number;
  outputTokens: number;
  /** Present once the agent reported a cost. */
  costUsd?: number;
};

/**
 * A turn that begins at `now`.
 *
 * Nothing is done, said, waited for, handed over or used yet. A `now` that is not a number begins
 * the turn at no time: every duration of such a turn is zero.
 */
export function startTurn(now: number): TurnState {
  return {
    startedAt: typeof now === 'number' ? now : Number.NaN,
    uncountedMs: 0,
    open: [],
    steps: [],
    totals: { steps: 0, failed: 0 },
    answer: [],
    dropped: 0,
    told: [],
    handed: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };
}

/** What may arrive in place of a `Shape` at run time: any value in any field. */
type Untyped<Shape> = { [Field in keyof Shape]?: unknown };

// ----------------------------------------------------------------------------- text

/** What stands between two blocks of an answer: a blank line. */
const BLOCK_GAP = '\n\n';

/** Text is blank when it holds nothing but whitespace. */
const NOT_BLANK = /\S/;

/**
 * Characters that render as nothing, the same ones `renderer.ts` removes from a line: controls,
 * format characters (bidirectional overrides, zero-width characters, tags) and the Hangul fillers.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\u115f\u1160\u3164\uffa0]/gu;

/** A character that shows something: neither whitespace nor invisible. */
const VISIBLE = /[^\s\p{Cc}\p{Cf}\u115f\u1160\u3164\uffa0]/u;

/** Where a line ends. */
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;

/** Whether a cut in front of `text[at]` would fall between the two halves of a surrogate pair. */
function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Cut to `max` characters, ending in an ellipsis when something was cut. Never splits a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = splitsPair(text, max - 1) ? max - 2 : max - 1;
  return `${text.slice(0, end)}…`;
}

/**
 * The first line of `text` that shows anything, as a note: one line without line breaks, control
 * characters or other invisible characters, whitespace reduced to single spaces, well-formed, at
 * most `NOTE_LIMIT` characters and ending in `…` when it was cut. Undefined when nothing shows.
 */
function firstLine(text: string): string | undefined {
  const start = text.search(VISIBLE);
  if (start === -1) return undefined;
  const rest = text.slice(start);
  const end = rest.search(LINE_BREAK);
  const line = (end === -1 ? rest : rest.slice(0, end))
    .toWellFormed()
    .replace(/\s+/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  return clip(line, NOTE_LIMIT);
}

/**
 * The newest text of `blocks` that fits into `ANSWER_KEPT` characters once the blocks are joined,
 * and how many characters of the joined text went from its start. A block goes whole, together
 * with the gap after it, until the oldest block left is one to cut; a cut that would split a
 * surrogate pair takes one character more.
 */
function newest(blocks: string[]): { answer: string[]; dropped: number } {
  const joined = blocks.reduce(
    (length, block) => length + block.length + BLOCK_GAP.length,
    -BLOCK_GAP.length,
  );
  let excess = joined - ANSWER_KEPT;
  let dropped = 0;
  let from = 0;
  while (excess > 0) {
    const oldest = blocks[from] ?? '';
    const wanted = Math.min(excess, oldest.length);
    const cut = splitsPair(oldest, wanted) ? wanted + 1 : wanted;
    if (cut < oldest.length || from === blocks.length - 1) {
      return { answer: [oldest.slice(cut), ...blocks.slice(from + 1)], dropped: dropped + cut };
    }
    from += 1;
    dropped += oldest.length + BLOCK_GAP.length;
    excess -= oldest.length + BLOCK_GAP.length;
  }
  return { answer: from === 0 ? blocks : blocks.slice(from), dropped };
}

/**
 * A block of text from the agent. It joins the answer; blank text changes nothing. When the
 * answer grows beyond `ANSWER_KEPT` characters, the oldest text is dropped and counted in `dropped`.
 *
 * Guarantees:
 * - A block is kept as it was written. Blank means nothing but whitespace; text that is not a
 *   string changes nothing either.
 * - The blocks joined by a blank line are never longer than `ANSWER_KEPT`. They are the end of
 *   everything written since the last tool call began, and `dropped` is the number of characters
 *   in front of it: the first block after a tool call starts the count at zero.
 * - No surrogate pair is cut in half: one character more is dropped instead.
 */
export function applyText(turn: TurnState, text: string): TurnState {
  if (typeof text !== 'string' || !NOT_BLANK.test(text)) return turn;
  const { answer, dropped } = newest([...turn.answer, text]);
  return { ...turn, answer, dropped: (turn.answer.length === 0 ? 0 : turn.dropped) + dropped };
}

/** The turn with the text collected as the answer turned into narration; the turn itself when none was. */
function narrated(turn: TurnState): TurnState {
  if (turn.answer.length === 0) return turn;
  const { note: _replaced, ...rest } = turn;
  const narration = turn.answer.join(BLOCK_GAP);
  const note = firstLine(narration);
  return { ...rest, answer: [], narration, ...(note === undefined ? {} : { note }) };
}

// ----------------------------------------------------------------------------- steps

/** `value` when it is a string, otherwise the empty string. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** `steps` with `step` at its end, cut to the ones the activity message lists. */
function listed(steps: readonly ActivityStep[], step: ActivityStep): ActivityStep[] {
  return [...steps, step].slice(-ACTIVITY_STEPS_SHOWN);
}

/**
 * The place in `steps` of the entry of the open call that is `back` places from the newest open
 * call, or -1 when the list has moved past it.
 *
 * The list carries no ids. It does not need them: a running entry is added when its call starts
 * and entries leave the list oldest first, so the running entries are the newest open calls, in
 * the order of `open`.
 */
function runningEntry(steps: readonly ActivityStep[], back: number): number {
  let ahead = back;
  for (let place = steps.length - 1; place >= 0; place -= 1) {
    if (steps[place]?.status !== 'running') continue;
    if (ahead === 0) return place;
    ahead -= 1;
  }
  return -1;
}

/** A call starts: the text in front of it becomes narration; a call that is not open yet is listed and counted. */
function started(turn: TurnState, id: string, label: string): TurnState {
  const next = narrated(turn);
  if (next.open.some((call) => call.id === id)) return next;
  return {
    ...next,
    open: [...next.open, { id, label }].slice(-OPEN_STEPS_KEPT),
    steps: listed(next.steps, { label, status: 'running' }),
    totals: { ...next.totals, steps: next.totals.steps + 1 },
  };
}

/**
 * A call ends: its step is marked where it is listed, or listed again when the list has moved past
 * it. An end without a known start is a step of its own.
 */
function ended(turn: TurnState, id: string, label: string, ok: boolean): TurnState {
  const status = ok ? 'ok' : 'failed';
  const failed = turn.totals.failed + (ok ? 0 : 1);
  const at = turn.open.findIndex((call) => call.id === id);
  const call = turn.open[at];
  if (call === undefined) {
    const totals = { steps: turn.totals.steps + 1, failed };
    return { ...turn, steps: listed(turn.steps, { label, status }), totals };
  }
  const done: ActivityStep = { label: call.label, status };
  const place = runningEntry(turn.steps, turn.open.length - 1 - at);
  return {
    ...turn,
    open: turn.open.filter((_, index) => index !== at),
    steps:
      place === -1
        ? listed(turn.steps, done)
        : turn.steps.map((step, index) => (index === place ? done : step)),
    totals: { ...turn.totals, failed },
  };
}

/**
 * A tool call that starts or ends.
 *
 * Start: whatever text was collected as the answer becomes the narration (`narration` whole, its
 * first line as `note`), the answer is empty again, the step is listed as running and counted.
 * End: the step with that id is listed as done or failed (`ok` false) and no longer open. An end
 * without a known start is listed and counted as a step of its own.
 *
 * What that means in a stream that is not the plain one:
 * - Every start turns the collected text into narration, whatever its id. A start that finds no
 *   text (several calls start one after another) leaves `narration` and `note` as they are, so the
 *   narration stays the last text in front of the calls.
 * - The note is the first line of the narration that shows anything, without line breaks, control
 *   characters and other invisible characters, cut to `NOTE_LIMIT` with a visible `…`. A narration
 *   that shows nothing leaves no note.
 * - A start whose id is already open is the same call announced again: it is not listed or
 *   counted a second time, and the call keeps its first label. An id that starts again after it
 *   ended is a new step.
 * - With more than `OPEN_STEPS_KEPT` calls open, the oldest is forgotten. It stays counted, and
 *   its end, should it come, is an end without a known start.
 * - An end never changes the text. It is listed under the label the call started with, in place;
 *   when the list has moved past the step, the step is listed again at the end of the list. An end
 *   without a known start is listed under its own label. Only `ok` that is exactly false is a
 *   failure.
 * - A phase that is neither, and a step that is no object, changes nothing. An id or a label that
 *   is not a string is taken as an empty one.
 */
export function applyStep(
  turn: TurnState,
  step: { id: string; phase: 'start' | 'end'; label: string; ok?: boolean },
): TurnState {
  const event: Untyped<typeof step> = step ?? {};
  const id = stringOf(event.id);
  const label = stringOf(event.label);
  if (event.phase === 'start') return started(turn, id, label);
  if (event.phase === 'end') return ended(turn, id, label, event.ok !== false);
  return turn;
}

// ----------------------------------------------------------------------------- usage

/** `value` when it is a whole number of at least zero, otherwise zero. */
function wholeCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** The sum of two counts, which stops at `Number.MAX_SAFE_INTEGER`. */
function countSum(count: number, more: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, wholeCount(count) + more);
}

/**
 * What the agent used. A count that is not a whole number of at least zero, and a cost that is
 * not a finite number of at least zero, adds nothing.
 *
 * Guarantees:
 * - Cached input is part of the input: it adds at most the input of the same report, so
 *   `cachedInputTokens` is never more than `inputTokens`.
 * - Every count of the turn stays a whole number from zero to `Number.MAX_SAFE_INTEGER`, where a
 *   sum stops, and the cost a finite number of at least zero.
 * - `costUsd` is present once a cost was reported, also a cost of zero.
 */
export function applyUsage(
  turn: TurnState,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; costUsd?: number },
): TurnState {
  const reported: Untyped<typeof usage> = usage ?? {};
  const input = wholeCount(reported.inputTokens);
  const cost = reported.costUsd;
  const used = {
    inputTokens: countSum(turn.inputTokens, input),
    cachedInputTokens: countSum(
      turn.cachedInputTokens,
      Math.min(wholeCount(reported.cachedInputTokens), input),
    ),
    outputTokens: countSum(turn.outputTokens, wholeCount(reported.outputTokens)),
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
      ? { costUsd: Math.min(Number.MAX_VALUE, positive(turn.costUsd) + cost) }
      : {}),
  };
  const same =
    used.inputTokens === turn.inputTokens &&
    used.cachedInputTokens === turn.cachedInputTokens &&
    used.outputTokens === turn.outputTokens &&
    (used.costUsd === undefined || used.costUsd === turn.costUsd);
  return same ? turn : { ...turn, ...used };
}

// ----------------------------------------------------------------------------- time

/** `value` when it is a finite number above zero, otherwise zero. */
function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Milliseconds from `from` to `to`; zero when `to` is not the later one or either is not a finite number. */
function span(from: unknown, to: unknown): number {
  return typeof from === 'number' && typeof to === 'number' ? positive(to - from) : 0;
}

/** The uncounted time of `turn` with `more` milliseconds added: finite and never negative. */
function uncounted(turn: TurnState, more: number): number {
  return Math.min(Number.MAX_VALUE, positive(turn.uncountedMs) + more);
}

/**
 * A request was opened: the wait for the owner begins, unless one is already in progress.
 *
 * A second call during a wait returns the turn as it is, so the wait keeps its beginning. A `now`
 * that is not a number begins the wait all the same; such a wait counts as no time.
 */
export function beginWait(turn: TurnState, now: number): TurnState {
  if (turn.waitingSince !== undefined) return turn;
  return { ...turn, waitingSince: typeof now === 'number' ? now : Number.NaN };
}

/**
 * The last open request was decided: the wait in progress, if any, is added to `uncountedMs`.
 *
 * Without a wait in progress nothing changes, so no wait is added twice. A wait never adds less
 * than nothing: one that ends before it began (the clock went back) adds zero.
 */
export function endWait(turn: TurnState, now: number): TurnState {
  if (turn.waitingSince === undefined) return turn;
  const { waitingSince, ...rest } = turn;
  return { ...rest, uncountedMs: uncounted(turn, span(waitingSince, now)) };
}

/**
 * The machine was away for `awayMs`: that time does not count. Negative or non-finite adds nothing.
 *
 * The call says how long the machine was away, not when. The time is taken to lie inside the
 * turn, and inside the wait for the owner when one is in progress. There it is part of the wait
 * and must not be left out a second time: the wait counts from that much later, so the two
 * together leave out the longer of them, never their sum.
 *
 * That is exact when this call is the first thing the turn hears of after the machine wakes.
 * What happens in between breaks it: a turn that began then has the time left out although it
 * never lost it; a wait that the time lay in and that ended then has it left out twice; and of a
 * wait that began then and the time away, the shorter counts as work.
 */
export function addAway(turn: TurnState, awayMs: number): TurnState {
  const away = positive(awayMs);
  if (away === 0) return turn;
  const uncountedMs = uncounted(turn, away);
  const waitingSince = turn.waitingSince === undefined ? undefined : turn.waitingSince + away;
  // Numbers that can grow no further are as they were: then nothing has changed.
  if (uncountedMs === turn.uncountedMs && Object.is(waitingSince, turn.waitingSince)) return turn;
  return waitingSince === undefined ? { ...turn, uncountedMs } : { ...turn, uncountedMs, waitingSince };
}

/**
 * Milliseconds since the turn began, by `now`: wall time, with waits and time away. It is the
 * elapsed time for the activity message, and what `finishTurn` reports as the duration, so the
 * message of a running turn and its last state count the same way.
 *
 * Never negative: zero when `now` lies before the start or either time is not a finite number.
 */
export function elapsedMs(turn: TurnState, now: number): number {
  return span(turn.startedAt, now);
}

/**
 * Milliseconds this turn has worked by `now`: never negative, waits and time away left out.
 *
 * Guarantees: a finite number from zero to `elapsedMs(turn, now)`, for any `now`. A wait in
 * progress is left out up to `now`. Time is left out once, whatever the order of the calls: a
 * second `beginWait`, an `endWait` without a wait and time away during a wait add nothing twice.
 */
export function workedMs(turn: TurnState, now: number): number {
  const waited = turn.waitingSince === undefined ? 0 : span(turn.waitingSince, now);
  return positive(elapsedMs(turn, now) - positive(turn.uncountedMs) - waited);
}

// ----------------------------------------------------------------------------- what the owner was told

/** Whether the owner was already told about `rule` in this turn. */
export function wasTold(turn: TurnState, rule: string): boolean {
  return turn.told.includes(rule);
}

/** The turn with `rule` remembered as told. */
export function markTold(turn: TurnState, rule: string): TurnState {
  return wasTold(turn, rule) ? turn : { ...turn, told: [...turn.told, rule] };
}

// ----------------------------------------------------------------------------- what the agent was handed

/**
 * A message was handed to the agent while the turn runs: one more that the agent takes in where
 * one of its steps ends, or not at all when the turn is cut before that.
 *
 * The message that begins a turn is not counted: the turn is the agent taking it up. A message
 * that is handed over together with it is counted, because the agent has it while the turn that
 * the first one began runs. The count stops at `Number.MAX_SAFE_INTEGER`, where the call returns
 * the turn it was given, and a count that is no whole number of at least zero counts from zero.
 */
export function addHanded(turn: TurnState): TurnState {
  const handed = countSum(turn.handed, 1);
  return handed === turn.handed ? turn : { ...turn, handed };
}

// ----------------------------------------------------------------------------- the end

/** What a turn leaves behind when it ends. */
export type TurnResult = {
  /** The numbers for the last state of the activity message. `durationMs` is wall time, waits included. */
  finished: FinishedView;
  /**
   * The text to post as the answer: the answer blocks joined by a blank line, or the last
   * narration when there are none. Absent when the turn wrote nothing but blank text, and when
   * what is kept of that text is blank: a narration does not stand in for blocks that are there.
   */
  answer?: string;
  /** Characters of the answer that are missing from its beginning. */
  dropped: number;
  /**
   * Messages that were handed to the agent while the turn ran, after the one that began it.
   * Whether the agent read them is for whoever ends the turn to say: it knows how the turn ended.
   */
  handed: number;
};

/**
 * End the turn at `now` with `outcome`.
 *
 * Guarantees: `finished.stepCount` counts every step of the turn; a step still open counts as one;
 * the token counts are the turn's own. `answer` is present only when it is not blank. `handed` is
 * the count of the turn: a whole number of at least zero, whatever the turn held in its place.
 *
 * `finished.durationMs` is `elapsedMs(turn, now)`: a wait still in progress and time away are part
 * of it. The outcome is passed on as it is. The answer is at most `ANSWER_KEPT` characters long,
 * exactly as the agent wrote it.
 */
export function finishTurn(turn: TurnState, outcome: TurnOutcome, now: number): TurnResult {
  const finished: FinishedView = {
    outcome,
    durationMs: elapsedMs(turn, now),
    stepCount: turn.totals.steps,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    ...(turn.costUsd === undefined ? {} : { costUsd: turn.costUsd }),
  };
  const left = { dropped: turn.dropped, handed: wholeCount(turn.handed) };
  const text = turn.answer.length > 0 ? turn.answer.join(BLOCK_GAP) : turn.narration;
  return text !== undefined && NOT_BLANK.test(text)
    ? { finished, answer: text, ...left }
    : { finished, ...left };
}
