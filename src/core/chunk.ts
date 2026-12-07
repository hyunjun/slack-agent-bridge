/**
 * Splits a long Markdown answer into messages a chat service accepts.
 *
 * Pure string functions. A chunk is one contiguous slice of the answer. When the slice starts or
 * ends inside a fenced code block, the opening fence is repeated above it or a closing fence is
 * added below it, so every chunk renders correctly on its own.
 *
 * Where a chunk ends. Among the places that leave it at least half full, the best of:
 *   1. a blank line outside code (a paragraph break)
 *   2. a line break outside code
 *   3. a blank line inside a code block
 *   4. a line break inside a code block, or between two rows of a table
 * A place that would strand a heading at the bottom of a chunk, or leave an empty code block on
 * either side, is used only when there is no other. When nothing leaves the chunk half full, it is
 * topped up with the head of the next line if that line has to be cut anyway, and otherwise it
 * ends at its last line break.
 *
 * A line is cut only when it could not fit in a chunk by itself. A table row is a line, so a row
 * that fits is never cut.
 *
 * Known limits:
 * - A fence is recognised at any indentation (answers nest code in lists), but not inside a block quote.
 *   Inside a block, a fence line indented four or more columns deeper than the opening line is content.
 * - A fence line longer than a quarter of the limit is treated as ordinary text.
 * - A line that has to be cut is never cut right before a run of three backticks or tildes, so no
 *   later piece of it reads as a fence. Two cases remain: a line that itself begins with such a run
 *   and is too long to be a fence (see above), and a run longer than a whole chunk.
 * - A table continued in the next chunk does not get its header row repeated.
 */

import { slackProfile } from './profile.ts';

/**
 * Default chunk size: that of Slack's chat profile (`answer.chunkLength`), below what one Slack
 * message holds with room for what the chat adapter adds.
 */
export const DEFAULT_CHUNK_LIMIT = slackProfile.answer.chunkLength;

/**
 * An answer that needs more chunks than this is sent as a file instead. The default is that of
 * Slack's chat profile (`answer.maxChunks`).
 */
export const DEFAULT_MAX_CHUNKS = slackProfile.answer.maxChunks;

/** Smallest limit `chunkMarkdown` accepts; below it a re-opened code block has no room for content. */
export const MIN_CHUNK_LIMIT = 16;

/** Name of the file that carries an answer too long for chat messages. */
export const ANSWER_FILE_NAME = 'answer.md';

/** Longest excerpt of the answer quoted in the message that accompanies the file. */
const SUMMARY_EXCERPT_LIMIT = 1000;

const ATTACHED_NOTE = `답변이 길어 전체 내용을 \`${ANSWER_FILE_NAME}\` 파일로 첨부합니다.`;
const EXCERPT_CUT_NOTE = '… (이어지는 내용은 첨부하는 파일에 있습니다)';

/** How far around a forced cut to look for the edge of a character made of several code points. */
const CLUSTER_WINDOW = 64;

/** Up to any indentation: a run of three or more backticks or tildes, then the rest of the line. */
const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/s;
const TABLE_ROW = /^\s*\|/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const SPACE = /\s/;
const FENCE_CHARS = '`~';
/** A line indented this many columns more than the fence that opened a block cannot close it. */
const DEEPER_IS_CONTENT = 4;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** How good a place is to end a chunk; higher is better. */
const Rank = { poor: 0, inner: 1, innerBlank: 2, line: 3, paragraph: 4 } as const;

type Fence = {
  /** The opening line, repeated when a later chunk starts inside this block. */
  open: string;
  /** A line that closes the block: the same indentation, character and length, no info string. */
  close: string;
  char: string;
  size: number;
  /** Columns the opening line is indented by. */
  indent: number;
};

type Line = {
  /** Offset of the line in the text. */
  start: number;
  text: string;
  blank: boolean;
  /** The code block a chunk starting at this line would have to re-open. */
  before: Fence | undefined;
  /** The code block a chunk ending with this line would have to close. */
  after: Fence | undefined;
  table: boolean;
  /** How good it is to end a chunk after this line. */
  rank: number;
};

type Cursor = { line: number; offset: number };

/** A place to end a chunk. */
type Stop = {
  /** Offset in the text just past the chunk. */
  end: number;
  /** Closing fence the chunk needs, or ''. */
  close: string;
  /** Where the following chunk starts looking. */
  next: Cursor;
};

/** The end of a complete line. */
type LineEnd = Stop & { size: number; rank: number };

type Overflow = { line: Line; index: number; offset: number; room: number };

type Window = {
  /** Every complete, non-blank line that fits, in order. */
  ends: LineEnd[];
  /** The first line that did not fit; absent when the rest of the text fit. */
  overflow?: Overflow;
};

/** Where one chunk comes from in the original text, and the fence lines added around it. */
export type ChunkSpan = {
  /** Offset of the first code unit of the original text that is in this chunk. */
  start: number;
  /** Offset just past the last one. */
  end: number;
  /** The opening fence repeated at the top because the chunk starts inside a code block; '' otherwise. */
  reopen: string;
  /** The closing fence added at the bottom because the chunk ends inside a code block; '' otherwise. */
  close: string;
};

/** How to deliver one answer. */
export type AnswerPlan =
  | { kind: 'chunks'; chunks: string[] }
  | { kind: 'file'; summary: string; file: { name: string; content: string } };

/**
 * Split Markdown into chunks of at most `limit` UTF-16 code units.
 *
 * The caller passes text that has already been through the neutraliser of its chat profile
 * (`ChatProfile.neutralize`): neutralising makes text longer, so it has to come before the split.
 *
 * Guarantees:
 * - Every chunk is at most `limit` long and holds some non-blank text of the original; the chunks
 *   are in the original order. Blank text gives no chunks.
 * - Joining the chunks gives back the original, except for the fence lines described below and
 *   the whitespace dropped where one chunk ends and the next begins. Indentation of the line a
 *   chunk starts with is kept unless that line had to be cut.
 * - Every chunk has balanced code fences: a chunk that starts inside a fenced block begins with a
 *   copy of the block's opening line (same indentation, fence characters and info string), and a
 *   chunk that ends inside one ends with a matching closing fence. Backtick and tilde fences of any
 *   length are tracked; a shorter or different fence inside a block is content, and so is one
 *   indented four or more columns deeper than the line that opened the block.
 * - A line is cut only when it is too long for a chunk of its own, and never inside a surrogate
 *   pair. The cut prefers a space, then the edge of a whole character such as a joined emoji. It
 *   moves back when the rest of the line would begin with three backticks or tildes, so a piece of
 *   a cut line does not read as a fence (see the limits at the top of this file).
 *
 * @throws RangeError when `limit` is not an integer of at least `MIN_CHUNK_LIMIT`.
 */
export function chunkMarkdown(text: string, limit: number = DEFAULT_CHUNK_LIMIT): string[] {
  return chunkSpans(text, limit).map((span) => renderSpan(text, span));
}

/**
 * The same split as `chunkMarkdown`, as positions in the original text.
 *
 * Guarantees: the spans are in order, never empty and never overlap; the text between two spans,
 * before the first and after the last is whitespace only. Chunk i of `chunkMarkdown` is `reopen`,
 * the slice from `start` to `end`, and `close`, joined by line breaks.
 *
 * @throws RangeError when `limit` is not an integer of at least `MIN_CHUNK_LIMIT`.
 */
export function chunkSpans(text: string, limit: number = DEFAULT_CHUNK_LIMIT): ChunkSpan[] {
  assertLimit(limit);
  const lines = scan(text, limit);
  const spans: ChunkSpan[] = [];
  let cursor = skipSpace(lines, { line: 0, offset: 0 });
  for (let first = lines[cursor.line]; first !== undefined; first = lines[cursor.line]) {
    const from = startOf(first, cursor, limit);
    const stop = chooseStop(fillWindow(lines, from, limit), limit);
    spans.push({
      start: first.start + from.offset,
      end: stop.end,
      reopen: first.before?.open ?? '',
      close: stop.close,
    });
    cursor = skipSpace(lines, stop.next);
  }
  return spans;
}

/**
 * Decide how an answer is delivered: as chat messages, or as a file when it would take more than
 * `maxChunks` messages of `limit` code units. A caller that names neither gets the sizes of
 * Slack's chat profile: 3 messages of 11,500.
 *
 * The caller passes text that has already been through the neutraliser of its chat profile
 * (`ChatProfile.neutralize`), so the chunks and the summary are counted and cut as they will be
 * posted. The file therefore holds the neutralised text too.
 *
 * Guarantees:
 * - `chunks` are exactly what `chunkMarkdown(text, limit)` returns. A blank answer gives no chunks.
 * - `file.content` is the answer, unchanged, and `file.name` is `answer.md`.
 * - `summary` is Markdown: a Korean line saying the whole answer is attached, then the first
 *   paragraph of the answer (a title brings the paragraph under it). The paragraph is cut to 1,000
 *   code units with balanced code fences and a visible note when it was cut. The summary fits in
 *   `limit` whenever the Korean line does.
 *
 * @throws RangeError when `limit` is not an integer of at least `MIN_CHUNK_LIMIT`.
 */
export function planAnswer(text: string, options: { limit?: number; maxChunks?: number } = {}): AnswerPlan {
  const limit = options.limit ?? DEFAULT_CHUNK_LIMIT;
  const chunks = chunkMarkdown(text, limit);
  if (chunks.length <= (options.maxChunks ?? DEFAULT_MAX_CHUNKS)) return { kind: 'chunks', chunks };
  return {
    kind: 'file',
    summary: attachedSummary(text, limit),
    file: { name: ANSWER_FILE_NAME, content: text },
  };
}

// ----------------------------------------------------------------------------- reading the text

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < MIN_CHUNK_LIMIT) {
    throw new RangeError(`chunk limit must be an integer of at least ${MIN_CHUNK_LIMIT}, got ${limit}`);
  }
}

/** The lines of the text with their code-block state, without the blank lines at the end. */
function scan(source: string, limit: number): Line[] {
  const longestFence = Math.floor(limit / 4);
  const lines: Line[] = [];
  let fence: Fence | undefined;
  let start = 0;
  for (const text of source.split('\n')) {
    const before = fence;
    fence = fenceAfter(text, before, longestFence);
    const table = before === undefined && fence === undefined && TABLE_ROW.test(text);
    lines.push({ start, text, blank: text.trim() === '', before, after: fence, table, rank: Rank.poor });
    start += text.length + 1;
  }
  while (lines.at(-1)?.blank) lines.pop();
  rankBreaks(lines);
  return lines;
}

/** The code block that is open after `text`, given the one that was open before it. */
function fenceAfter(text: string, open: Fence | undefined, longest: number): Fence | undefined {
  const match = text.length <= longest ? FENCE_LINE.exec(text) : null;
  if (match === null) return open;
  const [, indent = '', run = '', rest = ''] = match;
  const char = run.charAt(0);
  if (open === undefined) {
    // A backtick fence cannot have a backtick in its info string: that is inline code.
    if (char === '`' && rest.includes('`')) return undefined;
    return { open: text.trimEnd(), close: indent + run, char, size: run.length, indent: columns(indent) };
  }
  const closes =
    char === open.char &&
    run.length >= open.size &&
    rest.trim() === '' &&
    // Four or more columns deeper than the opening line is content, such as a fence shown in a docstring.
    columns(indent) < open.indent + DEEPER_IS_CONTENT;
  return closes ? undefined : open;
}

/** Width of leading whitespace, a tab reaching the next multiple of four. */
function columns(indent: string): number {
  let width = 0;
  for (const char of indent) width = char === '\t' ? width + 4 - (width % 4) : width + 1;
  return width;
}

/** Give every non-blank line the rank of ending a chunk right after it. */
function rankBreaks(lines: readonly Line[]): void {
  let next: Line | undefined;
  let nextSolid: Line | undefined;
  for (const line of lines.toReversed()) {
    if (!line.blank) {
      if (next !== undefined && nextSolid !== undefined) line.rank = breakRank(line, next, nextSolid);
      nextSolid = line;
    }
    next = line;
  }
}

/**
 * @param next The line right after `line`.
 * @param nextSolid The first non-blank line after `line`: where the following chunk would start.
 */
function breakRank(line: Line, next: Line, nextSolid: Line): number {
  if (line.after !== undefined) {
    const opensBlock = line.before === undefined;
    const closesNext = nextSolid.before !== undefined && nextSolid.after === undefined;
    if (opensBlock || closesNext) return Rank.poor;
    return next.blank ? Rank.innerBlank : Rank.inner;
  }
  if (HEADING.test(line.text)) return Rank.poor;
  if (next.blank) return Rank.paragraph;
  return line.table && next.table ? Rank.inner : Rank.line;
}

// ----------------------------------------------------------------------------- building one chunk

function reopenCost(fence: Fence | undefined): number {
  return fence === undefined ? 0 : fence.open.length + 1;
}

function closeCost(fence: Fence | undefined): number {
  return fence === undefined ? 0 : fence.close.length + 1;
}

/** Room for the text of `line` in a chunk that holds nothing else. */
function roomAlone(line: Line, limit: number): number {
  return limit - reopenCost(line.before) - closeCost(line.after);
}

/** Index of the first non-space character at or after `at`; the length of `text` when there is none. */
function solidFrom(text: string, at: number): number {
  let index = at;
  while (index < text.length && SPACE.test(text.charAt(index))) index += 1;
  return index;
}

/** Move past the whitespace between two chunks: the rest of a cut line's gap, then blank lines. */
function skipSpace(lines: readonly Line[], cursor: Cursor): Cursor {
  let line = cursor.line;
  const current = lines[line];
  if (cursor.offset > 0 && current !== undefined) {
    const offset = solidFrom(current.text, cursor.offset);
    if (offset < current.text.length) return { line, offset };
    line += 1;
  }
  while (lines[line]?.blank) line += 1;
  return { line, offset: 0 };
}

/** A line that has to be cut loses its indentation, so that no piece of it is blank. */
function startOf(first: Line, cursor: Cursor, limit: number): Cursor {
  if (cursor.offset > 0 || first.text.length <= roomAlone(first, limit)) return cursor;
  return { line: cursor.line, offset: solidFrom(first.text, 0) };
}

/** Take complete lines from `from` for as long as the chunk, with its fence lines, stays within `limit`. */
function fillWindow(lines: readonly Line[], from: Cursor, limit: number): Window {
  const ends: LineEnd[] = [];
  let size = reopenCost(lines[from.line]?.before);
  let offset = from.offset;
  for (let index = from.line; ; index += 1) {
    const line = lines[index];
    if (line === undefined) return { ends };
    const joint = index === from.line ? 0 : 1;
    const room = limit - size - joint - closeCost(line.after);
    const length = line.text.length - offset;
    if (length > room) return { ends, overflow: { line, index, offset, room } };
    size += joint + length;
    if (!line.blank) ends.push(lineEnd(line, index, size));
    offset = 0;
  }
}

function lineEnd(line: Line, index: number, size: number): LineEnd {
  return {
    end: line.start + line.text.trimEnd().length,
    close: line.after?.close ?? '',
    next: { line: index + 1, offset: 0 },
    size: size + closeCost(line.after),
    rank: line.rank,
  };
}

/** Pick where the chunk ends; see the order of preference at the top of this file. */
function chooseStop(window: Window, limit: number): Stop {
  const { ends, overflow } = window;
  const last = ends.at(-1);
  if (overflow === undefined && last !== undefined) return last;
  const sound = ends.filter((end) => end.rank > Rank.poor);
  const stop =
    bestOf(sound.filter((end) => end.size * 2 >= limit)) ??
    (overflow && cutLine(overflow, limit)) ??
    sound.at(-1) ??
    last;
  // Unreachable: a chunk starts on a non-blank line, which either fits or can be cut.
  if (stop === undefined) throw new Error('chunk: found no place to end a chunk');
  return stop;
}

/** The highest rank; among equals, the one that fills the chunk most. */
function bestOf(ends: readonly LineEnd[]): LineEnd | undefined {
  let best: LineEnd | undefined;
  for (const end of ends) {
    if (best === undefined || end.rank >= best.rank) best = end;
  }
  return best;
}

// ----------------------------------------------------------------------------- cutting a line

/** End the chunk inside the line that did not fit, when that line cannot fit in any chunk whole. */
function cutLine(overflow: Overflow, limit: number): Stop | undefined {
  const { line, index, offset, room } = overflow;
  const fitsAlone = line.text.length - offset <= roomAlone(line, limit);
  if (line.blank || fitsAlone || room < 2) return undefined;
  const cut = cutOffset(line.text, offset, room);
  if (cut === undefined) return undefined;
  return { end: line.start + cut, close: line.after?.close ?? '', next: { line: index, offset: cut } };
}

/**
 * Where to cut `text` so the piece from `start` is at most `room` long: at the last space in the
 * second half of the room, else at the edge of a whole character; earlier than that when the next
 * piece would begin with a fence. Undefined when the piece would be blank.
 */
function cutOffset(text: string, start: number, room: number): number | undefined {
  const max = start + room;
  const preferred = lastSpace(text, start + Math.ceil(room / 2), max) ?? clusterEdge(text, start, max);
  const cut = solidEnd(text, start, beforeFenceRun(text, start, preferred));
  return cut > start ? cut : undefined;
}

/** `end` moved back over the whitespace right before it, no further than `start`. */
function solidEnd(text: string, start: number, end: number): number {
  let index = end;
  while (index > start && SPACE.test(text.charAt(index - 1))) index -= 1;
  return index;
}

/**
 * The last offset in (start, cut] after which the rest of the line does not begin with a run of
 * three backticks or tildes: a piece that began with one would open or close a code block in the
 * chunk it starts. `cut` itself when there is no such offset (the run fills the whole piece).
 */
function beforeFenceRun(text: string, start: number, cut: number): number {
  let at = cut;
  while (at > start && startsFenceRun(text, solidFrom(text, at))) {
    // The whitespace before the run goes with it; then give the next piece one more character.
    at = solidEnd(text, start, at);
    if (at > start) at -= splitsPair(text, at - 1) ? 2 : 1;
  }
  return at > start ? at : cut;
}

function startsFenceRun(text: string, at: number): boolean {
  const char = text.charAt(at);
  return char !== '' && FENCE_CHARS.includes(char) && text.startsWith(char.repeat(3), at);
}

function lastSpace(text: string, from: number, to: number): number | undefined {
  for (let index = to; index >= from; index -= 1) {
    if (SPACE.test(text.charAt(index))) return index;
  }
  return undefined;
}

/**
 * The last offset in (start, max] that does not split a character made of several code points
 * (an emoji joined from parts, a letter with combining marks). When the character is longer than
 * the window searched, only surrogate pairs are kept whole.
 */
function clusterEdge(text: string, start: number, max: number): number {
  const from = Math.max(start, max - CLUSTER_WINDOW);
  let edge = from;
  for (const { index } of graphemes.segment(text.slice(from, max + CLUSTER_WINDOW))) {
    if (from + index > max) break;
    edge = from + index;
  }
  // `from` is the start of the piece, or an arbitrary offset that may sit inside a character.
  if (edge > from) return edge;
  return splitsPair(text, max) ? max - 1 : max;
}

function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

// ----------------------------------------------------------------------------- output

function renderSpan(text: string, span: ChunkSpan): string {
  const top = span.reopen === '' ? '' : `${span.reopen}\n`;
  const bottom = span.close === '' ? '' : `\n${span.close}`;
  return top + text.slice(span.start, span.end) + bottom;
}

/** The message posted with the file: a note that the answer is attached, then how the answer begins. */
function attachedSummary(text: string, limit: number): string {
  const room = Math.min(SUMMARY_EXCERPT_LIMIT, limit - ATTACHED_NOTE.length - EXCERPT_CUT_NOTE.length - 4);
  if (room < MIN_CHUNK_LIMIT) return ATTACHED_NOTE;
  const [head, ...rest] = chunkMarkdown(firstParagraph(text, room), room);
  if (head === undefined) return ATTACHED_NOTE;
  return [ATTACHED_NOTE, head, ...(rest.length > 0 ? [EXCERPT_CUT_NOTE] : [])].join('\n\n');
}

/**
 * From the first non-blank line to the first blank line outside a code block that follows some
 * text other than a heading: a title alone says nothing, so it brings the paragraph under it.
 */
function firstParagraph(text: string, limit: number): string {
  let first: Line | undefined;
  let last: Line | undefined;
  let hasBody = false;
  for (const line of scan(text, limit)) {
    const outside = line.before === undefined && line.after === undefined;
    if (outside && line.blank) {
      if (hasBody) break;
      continue;
    }
    first ??= line;
    last = line;
    hasBody ||= !(outside && HEADING.test(line.text));
  }
  if (first === undefined || last === undefined) return '';
  return text.slice(first.start, last.start + last.text.length);
}
