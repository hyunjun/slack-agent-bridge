/**
 * Makes Markdown written by an agent safe to post in chat.
 *
 * An agent repeats what it reads: a web page, a file, the output of a command. Measured on the real
 * chat service (docs/probes.md), text in a Markdown message can do three things nobody asked for:
 *
 * - `<@USERID>` mentions a person and `<!here>`, `<!channel>`, `<!everyone>`, `<!subteam^...>`
 *   notify many; `<#CHANNELID>` links a channel;
 * - `<https://url|label>` and `<mailto:addr|label>` show a label in place of the address;
 * - `[label](url)` does the same in Markdown's own syntax.
 *
 * A backslash does not stop any of it. Writing the angle brackets as the entities `&lt;` and `&gt;`
 * does: the token is then shown as the characters it is written with. Inside an inline code span
 * and inside a fenced code block the tokens do nothing in the first place and entities are NOT
 * decoded, so code has to stay exactly as it is.
 *
 * Before anything is judged the text is made well-formed Unicode: half of a surrogate pair on its
 * own becomes U+FFFD, in code as anywhere else. The chat adapter replaces such a character anyway,
 * so the text that is judged here is the text that is sent. Measured with the real client
 * (docs/probes.md): a lone surrogate in front of a backtick went out as one wrong character in
 * place of the two, and the token behind it was no longer inside a code span.
 *
 * What `neutralizeMarkdown` changes after that, outside code only (the text behind an opening
 * fence, its info string, is not code: it is rewritten like prose, on its own):
 *
 * 1. Every `<` that is directly followed by `@`, `!`, `#` or a URI scheme and its colon (`https:`,
 *    `mailto:`, any `letters:`) becomes `&lt;`, and the next `>` on that line becomes `&gt;`. The
 *    `<` is replaced also when no `>` follows on its line: an opening bracket that is gone cannot
 *    be completed by anything, while one that is left is only harmless as long as every parser
 *    agrees where a line ends. Backslashes between the bracket and the sign, or inside the scheme,
 *    do not count (`<\@U…>`, `<https\://…>`): Markdown drops a backslash in front of punctuation,
 *    and the token is whole again. `a < b && c > d`, `<tag>`, `<div class=x>` and
 *    `Map<string, number>` are not such tokens and are left alone.
 * 2. `[label](url)` becomes `label (url)` and `![alt](url)` becomes `alt (url)`: the address is
 *    there to read. A link whose label is its address, character for character, is left as it is,
 *    and so is a bare URL. A `](` that belongs to no bracket on its line gets a space, `] (`,
 *    which is not link syntax in any dialect.
 * 3. A link definition, `[label]: url` at the start of a line (behind quote and list markers),
 *    becomes `[label]\: url`. Markdown does not show such a line; it gives `[text][label]` and
 *    `[label]` elsewhere in the text an address nobody sees. With the colon escaped the line is
 *    ordinary text, shown as it was written, and no reference in the text leads anywhere. A
 *    backslash and not a space: some dialects accept a space in front of the colon.
 *
 * What counts as code. Leaving text untouched is the risky answer, so it is given only where the
 * usual Markdown rules (CommonMark) and the plausible deviations from them agree:
 *
 * - A fenced block: three or more backticks or tildes, closed by a fence of the same character
 *   that is at least as long; a block that is never closed runs to the end. Block quotes and list
 *   items are followed the way CommonMark follows them, so a fence indented under a list item is
 *   code and ends where the item ends. A fence inside a block quote is NOT treated as code (the
 *   chunker does not keep such a block together), and neither is an indented code block. A line
 *   inside a block that some parsers take for its end (the fence again, at least as long, with
 *   something behind it or indented too far) ends all trust: nothing after it is code.
 * - A code span: a run of backticks and the next run of the same length ON THE SAME LINE, in a
 *   run of lines (from one blank line or code block to the next) in which EVERY backtick pairs up
 *   that way. One backtick without a partner on its line is literal text, and then nothing in
 *   that run of lines is code: where a span ends depends on where the paragraph ends, and at
 *   least one widespread parser (markdown-it) pairs the earlier backticks of such a paragraph
 *   differently. The same holds for a run of lines with a backslash-escaped backtick, with an
 *   HTML tag, link label or link definition that could swallow a backtick, and with a span that
 *   has a `|` in it next to a table.
 * - Lines of an HTML block are not code. Every line that starts with a tag starts one, whatever
 *   the tag's name and whatever comes before or after it: which names count, and whether such a
 *   line can interrupt a paragraph, differs between parsers and between versions of the rules.
 *   When such a block holds a fence or a list or quote marker, nothing after it is code: parsers
 *   with and without HTML blocks then disagree about everything that follows. The same goes for a
 *   line with a control character or a Unicode line separator in it, and for the few places
 *   where only a full parser can tell whether a line still belongs to a list item or a quote
 *   (right below a table; below what may be a link definition, which some parsers take out of
 *   the paragraph before they look at the next line; four columns in, where the line reads as a
 *   quote, a fence or a list marker to a parser that counts the columns differently), for a
 *   fence line that a parser may read as the header row of a table (it holds a `|` and a
 *   delimiter row follows), and for anything nested more than 32 quotes and list items deep.
 *
 * In each of these cases the price of being wrong is small. Text that turns out to be code is shown
 * with `&lt;` in it; text that turns out not to be code would have notified someone.
 *
 * Order of use. Neutralise the WHOLE text an agent wrote BEFORE it is split into messages: the
 * result can be longer than the input (`&lt;` is four characters where `<` was one), so it is the
 * neutralised text that `chunkMarkdown` has to measure. Pieces neutralised one by one and joined
 * afterwards are not safe, because a token can be put together across the joint. A mention of the
 * owner (`mentionPrefix` in `render.ts`) is added afterwards and never passed through here.
 *
 * Splitting can move text out of the code it was in: a line that is cut inside a code span, or the
 * rest of a block whose fence the chunker does not recognise, starts the next message as prose.
 * The function is idempotent, so applying it once more to each chunk costs nothing when nothing
 * was moved and neutralises what was.
 *
 * Measured afterwards (docs/probes.md): the chat service does resolve reference-style links, and
 * shows a definition whose colon is escaped as plain text. It also reads tilde fences, unclosed
 * fences and code spans on one line as code, and a code span that runs over two lines, a table
 * cell, a quote, a list item and an HTML block as prose in which a mention is live.
 *
 * The flavour for Discord. Everything above is Slack's and was measured on Slack;
 * `neutralizeMarkdown` is that flavour. `neutralizeDiscordMarkdown` makes the same text harmless
 * for Discord. Nothing of it has met Discord: a fact below is "documented: <page>", read in
 * Discord's developer documentation or in its Help Center, or "recalled, to be measured", and a
 * recipe that rests on a recalled fact names the question of the trial of the real service that
 * settles it (g1 and T3a: what keeps a sign literal; g2 and T3b: how a token that may not notify
 * is drawn, and whether code keeps everything literal; T3c: which links hide their address; U2:
 * what Discord stores as a mention). It differs from Slack's flavour in what it looks for, in
 * what it writes, and in what follows from that where code is looked for:
 *
 * - The tokens. documented: reference (Message Formatting): `<@id>`, `<@!id>`, `<@&id>` and
 *   `<@$id>` name a user, a role and a game profile, `<#id>` a channel, `</name:id>` a command,
 *   `<:name:id>` and `<a:name:id>` an emoji, `<t:seconds>` and `<t:seconds:style>` a time,
 *   `<id:type>` a place in the server. So a `<` counts when it is followed by `@`, `#` or `:`, by
 *   `a:`, `t:` or `id:` in letters of either case, or by `/` with a colon before the next bracket
 *   of its line, which is what tells a command from a closing tag. Backslashes behind the bracket
 *   and in front of the colon are passed over, as above. There is no `<url|label>` on Discord, so
 *   a URL in angle brackets is left as it is: its address shows.
 * - The words. documented: resources/message (Allowed Mentions Object): `@everyone` and `@here`
 *   notify without a bracket. They count in letters of either case and wherever they stand, also
 *   inside a longer word.
 * - What is written. recalled, to be measured (g1, T3a): Discord shows an entity as it is typed,
 *   and shows a sign that has a backslash in front of it as that sign. So no entity is written: a
 *   backslash goes in front of the `<` of a token and in front of the `@` of such a word, the
 *   `>` behind a token stays, and a bracket or an at sign that has a backslash in front of it
 *   already (an odd number of them) is left alone. Whether such a backslash also keeps Discord
 *   from storing a mention is another question (U2), and nothing rests on it: who is notified is
 *   decided by the `allowed_mentions` the adapter sends with every message. This function
 *   decides what a message shows. recalled, to be measured (g2, T3b): a token that may not
 *   notify is drawn as a name, a channel or a time all the same, which is why it is made inert.
 * - Links are rewritten by rules 2 and 3 as they are. documented: Help Center (Markdown Text
 *   101): `[label](url)` is a link that shows its label. recalled, to be measured (T3c): which
 *   other forms hide an address on Discord, and whether a link definition gives one.
 * - Code. What counts as code is judged as above, and so is what follows from a bracket that
 *   stays in the text. Slack's flavour writes the `<` of a comment, of a declaration and of a
 *   URL in angle brackets as an entity, because each begins like a token there. Here they stay,
 *   and the usual rules read them raw: a line that begins with `<!` starts an HTML block, and
 *   such a bracket, or a URL in angle brackets, with a backtick in front of its end closes the
 *   search for code in its run of lines. A token keeps its bracket behind the backslash, so it
 *   is asked about in the same way, and a line that begins with one starts no HTML block.
 * - Blocks. documented: Help Center (Markdown Text 101): a code block is text wrapped in three
 *   backticks, and two tildes strike text out. So a fenced block is code only where the usual
 *   rules and that sentence read it alike: a line that opens it with three backticks, lines
 *   that hold no run of three, and a line of three backticks that closes it. From the first
 *   line the two read differently, nothing is code, to the end of the text: a block that is
 *   opened by tildes or by more than three backticks; a block that no fence closes, to the end
 *   of the text or of its list item; a run of three backticks inside a block, which is also a
 *   closing fence of more than three; and a run of three backticks outside a block, in a quote
 *   or in the middle of a line. recalled, to be measured (T3b asks about the plain block only):
 *   what Discord makes of each of these.
 *
 * recalled, to be measured, and asked by no question of the trial beyond a code span on one line
 * and a block between two lines of three backticks (T3a, T3b): whether Discord reads as code
 * what is left alone as code here, and whether what stands in front of code can take it out of
 * it. The usual rules read a code span before anything else and end it with its line. Where
 * Discord pairs a backtick with one on a later line, or first reads bold, a link or an address
 * that begins in front of a code span or a block and ends inside it, a token or a link that
 * this flavour leaves alone as code is read by Discord.
 *
 * Pure: no I/O, no state between calls.
 */

/**
 * Make agent-written Markdown inert; see the top of this file for the rules.
 *
 * Guarantees:
 * - The result is well-formed Unicode: half of a surrogate pair on its own is replaced by U+FFFD
 *   wherever it stands, and what is judged is the text with those replacements made. Text that is
 *   well-formed already is not changed by this step. A value that is not a string gives an empty
 *   text.
 * - Outside code the result holds no `<` followed by `@`, `!`, `#` or `letters:`, directly or
 *   behind backslashes, no `](` except in a link whose label is its address, and no line that
 *   starts with `[label]:`. "Outside code" is judged on the result itself:
 *   the text is processed until a pass changes nothing, so a rewrite that moves a later line into
 *   or out of a code block is seen.
 * - Code (a fenced block, a code span on one line) is returned as it is, apart from a lone
 *   surrogate in it and the last resort described below.
 * - Nothing else is changed but `<`, `>`, `[`, `![`, `](` and `]:` in the places described; no
 *   other character is added, removed or moved, and line endings are kept as they are.
 * - Idempotent: `neutralizeMarkdown(neutralizeMarkdown(x)) === neutralizeMarkdown(x)`.
 * - Never throws. If judging the structure fails or does not settle, every such `<`, every `](`
 *   and every `]:` in the text is neutralised, code included.
 * - The result is longer than the input by at most three characters for each `<` and `>` and one
 *   for each `](` and `]:`. Replacing a lone surrogate does not change the length.
 */
export function neutralizeMarkdown(text: string): string {
  return neutralize(text, SLACK);
}

/**
 * Make agent-written Markdown inert for Discord; see "The flavour for Discord" at the top of
 * this file for what it looks for and what it writes. Every recipe in it is provisional until
 * the trial of the real service.
 *
 * Guarantees, which are those of `neutralizeMarkdown` with a backslash in the place of an entity:
 * - The result is well-formed Unicode, and a value that is not a string gives an empty text.
 * - Outside code the result holds no `<` that starts a token of Discord and no `@everyone` or
 *   `@here` without an odd number of backslashes right in front of it, no `](` except in a link
 *   whose label is its address, and no line that starts with `[label]:`. "Outside code" is
 *   judged on the result itself.
 * - Code (a block wrapped in three backticks, a code span on one line) is returned as it is,
 *   apart from a lone surrogate in it and the last resort. A fenced block of any other shape is
 *   no code, and nothing behind it is.
 * - Nothing else is changed but `[`, `![`, `](` and `]:` in the places described, and a backslash
 *   that is added in front of a `<` or an `@`; no other character is added, removed or moved, no
 *   entity is written, and line endings are kept as they are.
 * - Idempotent, and it never throws. If judging the structure fails or does not settle, every
 *   such `<`, every such `@`, every `](` and every `]:` in the text is made inert, code included.
 * - The result is longer than the input by at most one character for each `<`, each `@`, each
 *   `](` and each `]:`.
 */
export function neutralizeDiscordMarkdown(text: string): string {
  return neutralize(text, DISCORD);
}

/** Make `text` inert as one flavour does it: pass by pass until nothing changes, then the last resort. */
function neutralize(text: string, flavour: Flavour): string {
  const source = typeof text === 'string' ? text.toWellFormed() : '';
  try {
    let current = source;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const next = neutralizeOnce(current, flavour);
      if (next === current) return current;
      current = next;
    }
    return neutralizeEverything(current, flavour);
  } catch {
    return neutralizeEverything(source, flavour);
  }
}

/**
 * Passes after which code is no longer looked for. Each pass but the last removes at least one
 * token or link, and real answers settle in two (one that changes the text, one that confirms it).
 */
const MAX_PASSES = 8;

/**
 * What differs between the chat services a text is made harmless for: what counts as a token, and
 * how one is made inert. Lines, blocks, code spans and links are judged in one way for both. The
 * two flavours stand at the end of this file.
 */
type Flavour = {
  /** A `<` and what makes it the start of a token, as a pattern that matches where it is put. */
  readonly token: RegExp;
  /**
   * An `@` and the word that makes it notify without a bracket, as a pattern that matches where
   * it is put. Absent where no word does.
   */
  readonly word: RegExp | undefined;
  /**
   * How a token is made inert. False: its `<` is written as the entity `&lt;` and the next `>` on
   * its line as `&gt;`, which no parser reads as a bracket. True: a backslash is put in front of
   * the `<` of a token and of the `@` of a word, and one that has a backslash in front of it
   * already is left alone. Such a bracket is still one to a parser that does not honour the
   * backslash, and a `<!` and a URI in angle brackets stay in the text, so where code is looked
   * for they are judged as the usual rules read them.
   */
  readonly backslash: boolean;
  /**
   * What the last resort makes inert wherever it stands, as a pattern for a whole text: every
   * `<` that starts a token and, where brackets become entities, every `>`; every `@` of a word.
   */
  readonly signs: RegExp;
  /**
   * Which fenced blocks are code. False: every block the usual rules read as one. True: only a
   * block as the chat service documents one, text wrapped in three backticks (`wrappedOnly`).
   */
  readonly wrappedBlocks: boolean;
};

// ----------------------------------------------------------------------------- lines

/**
 * What a line is for neutralising:
 * - `code`: inside a fenced block that is trusted to be one; returned untouched.
 * - `opener`: the line that opens such a block. Its info string is not code: a parser may drop it,
 *   show it, or not take the line for a fence. It is rewritten like prose, apart from the lines
 *   around it and with nothing in it taken for code. That cannot add a backtick, so the line
 *   opens the block afterwards as it did before.
 * - `blank`: only spaces and tabs; ends a run of text lines.
 * - `text`: prose, in which code spans are looked for.
 * - `untrusted`: prose in which nothing is taken for code.
 */
type LineKind = 'code' | 'opener' | 'blank' | 'text' | 'untrusted';

type SourceLine = { text: string; end: string };

/** A line ending as Markdown defines it: LF, CRLF, or a CR on its own. */
const LINE_BREAK = /\r\n|\n|\r/g;

function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let from = 0;
  for (const match of text.matchAll(LINE_BREAK)) {
    lines.push({ text: text.slice(from, match.index), end: match[0] });
    from = match.index + match[0].length;
  }
  lines.push({ text: text.slice(from), end: '' });
  return lines;
}

/** One pass: judge every line, then rewrite the prose of each run of text lines. */
function neutralizeOnce(text: string, flavour: Flavour): string {
  const lines = splitLines(text);
  const kinds = classifyLines(
    lines.map((line) => line.text),
    flavour,
  );
  const isProse = (index: number): boolean => kinds[index] === 'text' || kinds[index] === 'untrusted';
  let result = '';
  let index = 0;
  while (index < lines.length) {
    if (!isProse(index)) {
      const text = lines[index]?.text ?? '';
      result += kinds[index] === 'opener' ? rewriteProse(text, [], flavour) : text;
      result += lines[index]?.end ?? '';
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && isProse(end)) end += 1;
    const run = lines.slice(index, end);
    const firstUntrusted = kinds.slice(index, end).indexOf('untrusted');
    const rewritten = neutralizeRun(
      run.map((line) => line.text),
      firstUntrusted,
      flavour,
    );
    for (const [offset, line] of run.entries()) result += (rewritten[offset] ?? line.text) + line.end;
    index = end;
  }
  return result;
}

/**
 * Neutralise a run of consecutive text lines (no blank line and no code line between them).
 * @param firstUntrusted Index of the first line in which nothing counts as code; -1 when there is none.
 */
function neutralizeRun(lines: readonly string[], firstUntrusted: number, flavour: Flavour): string[] {
  const text = lines.join('\n');
  let stopAt = text.length;
  if (firstUntrusted >= 0) {
    stopAt = lines.slice(0, firstUntrusted).reduce((offset, line) => offset + line.length + 1, 0);
  }
  return rewriteProse(text, findCodeSpans(text, lines, stopAt, flavour), flavour).split('\n');
}

// ----------------------------------------------------------------------------- blocks

/**
 * How many block quotes and list items may be open at once. Following a container costs a pass
 * over the line, so without a bound a line of nothing but markers takes time with the square of
 * its length. No answer nests this deep; below it nothing is taken for code.
 */
const MAX_CONTAINERS = 32;

/** An open block quote, or an open list item whose content starts `width` columns in. */
type Container = { kind: 'quote' } | { kind: 'item'; width: number; empty: boolean };

type Fence = {
  char: string;
  length: number;
  /** How many open containers the block sits in; it ends when one of them does. */
  depth: number;
  /** False inside a block quote: such a block is followed, but its lines are not taken for code. */
  trusted: boolean;
};

/** An HTML block that may be open. `until` is the text that ends it; without one a blank line does. */
type HtmlBlock = { until: RegExp | undefined };

const BLANK = /^ *$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,}) *$/;
const FENCE_RUN = /^ {0,3}(?:`{3,}|~{3,})/;
/** A fence run behind any amount of white space of any kind. */
const FENCE_RUN_ANYWHERE = /^\s*(`{3,}|~{3,})/u;
const QUOTE_MARK = /^ {0,3}>/;
/** A `>` four or more columns in: no quote marker by the rules, one to a parser that does not count. */
const QUOTE_MARK_INDENTED = /^ {4,}>/;
const LIST_MARKER = /^( {0,3})(?:[-+*]|(\d{1,9})[.)])( *)(.*)$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?: |$)/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+) *$/;
/**
 * The first line of a paragraph that may be a link definition: a label that ends in `]:`, or one
 * that does not end on the line (a label may run over several). `[x] text` is no definition.
 */
const MAYBE_DEFINITION = /^ {0,3}\[(?:[^[\]\\]|\\.)*\\?(?:\]:|$)/;

/**
 * Characters that some parser may take for a line break or drop: C0 and C1 controls other than tab
 * (line feed and carriage return never reach a line), DEL, and the Unicode line and paragraph
 * separators. Where a line ends decides what is code, so a line with one of them ends all trust.
 */
const EXOTIC = /(?!\t)[\p{Cc}\u2028\u2029]/u;

const TAG_ATTRIBUTES = String.raw`(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?)*`;
const OPEN_TAG = String.raw`<[A-Za-z][A-Za-z0-9-]*${TAG_ATTRIBUTES}\s*/?>`;

/** HTML blocks that run to a closing tag, across blank lines. */
const HTML_RAW_TEXT = /^ {0,3}<(?:pre|script|style|textarea)(?:\s|>|$)/iu;
const HTML_RAW_TEXT_END = /<\/(?:pre|script|style|textarea)>/i;
/** A processing instruction, which runs to `?>`. */
const HTML_INSTRUCTION = /^ {0,3}<\?/;
const HTML_INSTRUCTION_END = /\?>/;
/**
 * A line that begins with `<!`: a comment, which runs to `-->`, a CDATA section, which runs to
 * `]]>`, or a declaration, which runs to `>`. Asked about only where such a bracket stays in the
 * text (`Flavour.backslash`).
 */
const HTML_DECLARATION = /^ {0,3}<!/;
const HTML_DECLARATION_END = />/;
const HTML_COMMENT = /^ {0,3}<!--/;
const HTML_COMMENT_END = /-->/;
const HTML_CDATA = /^ {0,3}<!\[CDATA\[/;
const HTML_CDATA_END = /\]\]>/;
/**
 * A line that starts with a tag, opening or closing: an HTML block that runs to a blank line.
 *
 * The usual rules name the tags that start such a block and let any other complete tag start one
 * when it is alone on its line and no paragraph is open. Parsers differ in the names (the list has
 * changed between versions of the rules), in what counts as "alone" (white space other than spaces
 * and tabs) and in what they take for an open paragraph, so the name, the rest of the line and the
 * line above are not looked at.
 */
const HTML_TAG_START = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/?>|$)/u;

/** Replace tabs by spaces up to the next multiple of four columns, as Markdown counts indentation. */
function expandTabs(line: string): string {
  if (!line.includes('\t')) return line;
  let expanded = '';
  for (const char of line) expanded += char === '\t' ? ' '.repeat(4 - (expanded.length % 4)) : char;
  return expanded;
}

function indentOf(text: string): number {
  let width = 0;
  while (text.charAt(width) === ' ') width += 1;
  return width;
}

/** Where the content of `container` starts on a line that continues it; undefined when the line does not. */
function continueContainer(container: Container, line: string, at: number): number | undefined {
  const rest = line.slice(at);
  if (container.kind === 'quote') {
    const mark = QUOTE_MARK.exec(rest);
    if (mark === null) return undefined;
    const after = at + mark[0].length;
    return line.charAt(after) === ' ' ? after + 1 : after;
  }
  // A blank line belongs to the list item; any other line has to be indented to its content.
  if (BLANK.test(rest)) return at;
  return indentOf(rest) >= container.width ? at + container.width : undefined;
}

type ListMarker = {
  /** Columns from the start of the marker's line to the item's content. */
  width: number;
  /** Nothing follows the marker on its line. */
  empty: boolean;
  /** The number of an ordered item; 1 for a bullet. */
  start: number;
};

function listMarker(rest: string): ListMarker | undefined {
  if (THEMATIC_BREAK.test(rest)) return undefined;
  const match = LIST_MARKER.exec(rest);
  if (match === null) return undefined;
  const [whole, , digits, spaces = '', content = ''] = match;
  if (spaces === '' && content !== '') return undefined;
  const marker = whole.length - spaces.length - content.length;
  const start = digits === undefined ? 1 : Number(digits);
  if (content === '') return { width: marker + 1, empty: true, start };
  // Five or more spaces after the marker: one belongs to the marker, the rest indents a code block.
  return { width: marker + (spaces.length > 4 ? 1 : spaces.length), empty: false, start };
}

function openingFence(rest: string): { char: string; length: number } | undefined {
  const match = FENCE_OPEN.exec(rest);
  if (match === null) return undefined;
  const [, run = '', info = ''] = match;
  // A backtick fence cannot have a backtick in its info string: that line is inline code.
  if (run.startsWith('`') && info.includes('`')) return undefined;
  return { char: run.charAt(0), length: run.length };
}

function closesFence(rest: string, fence: Fence): boolean {
  const run = FENCE_CLOSE.exec(rest)?.[1] ?? '';
  return run.startsWith(fence.char) && run.length >= fence.length;
}

/**
 * Whether a line that does not close a block starts like its closing fence all the same: the
 * fence character, at least as often, but indented four columns or more, behind white space other
 * than spaces, or with something behind it (` ```js `, ` ```~ `, a no-break space). By the usual
 * rules that is a line of the block. Parsers that are looser about a closing fence end the block
 * there, and what follows is prose to them.
 */
function almostClosesFence(rest: string, fence: Fence): boolean {
  const run = FENCE_RUN_ANYWHERE.exec(rest)?.[1] ?? '';
  return run.startsWith(fence.char) && run.length >= fence.length;
}

/** Whether a line can start an HTML block: it starts with a tag or a processing instruction. */
function startsHtmlBlock(rest: string): boolean {
  return HTML_TAG_START.test(rest) || HTML_INSTRUCTION.test(rest);
}

function htmlBlockEnd(rest: string): RegExp | undefined {
  if (HTML_RAW_TEXT.test(rest)) return HTML_RAW_TEXT_END;
  return HTML_INSTRUCTION.test(rest) ? HTML_INSTRUCTION_END : undefined;
}

/**
 * Whether a line that does not continue its containers starts a block of its own, so that it is not
 * a lazy continuation of the paragraph inside them. Any list marker does: the rule that an empty
 * item or a number other than 1 cannot interrupt a paragraph is for a line in the paragraph's own
 * container (the reference parsers agree on this), which is why `2.` after `1.` is a second item.
 */
function startsBlock(rest: string): boolean {
  const indent = indentOf(rest);
  if (indent >= 4) return false;
  if (rest.charAt(indent) === '>' || openingFence(rest) !== undefined) return true;
  return ATX_HEADING.test(rest) || THEMATIC_BREAK.test(rest) || listMarker(rest) !== undefined;
}

/** Whether a line would open a fence, a block quote or a list item if it were not inside an HTML block. */
function changesStructure(rest: string): boolean {
  const indent = indentOf(rest);
  if (indent >= 4) return false;
  return FENCE_RUN.test(rest) || rest.charAt(indent) === '>' || listMarker(rest) !== undefined;
}

/**
 * Follows the block structure of a document line by line: block quotes, list items, fenced code,
 * paragraphs (for lazy continuation lines) and HTML blocks. Everything else is prose to it.
 */
class BlockScanner {
  readonly #flavour: Flavour;
  #containers: Container[] = [];
  #fence: Fence | undefined;
  #html: HtmlBlock | undefined;
  /** The innermost open block is a paragraph. */
  #paragraph = false;
  /** That paragraph holds a line that reads as the delimiter row of a table. */
  #table = false;
  /** That paragraph begins like a link definition, so it may consist of definitions and nothing else. */
  #definitions = false;
  /** Nothing from here on is taken for code. */
  #tainted = false;

  constructor(flavour: Flavour) {
    this.#flavour = flavour;
  }

  /**
   * Judge the next line of the document.
   * @param following The line after it, when there is one: a fence above the delimiter row of a
   *   table is the header of that table to some parsers.
   */
  next(raw: string, following?: string): LineKind {
    if (this.#tainted || EXOTIC.test(raw)) return this.#taint();
    const line = expandTabs(raw);
    let at = 0;
    let matched = 0;
    for (const container of this.#containers) {
      const after = continueContainer(container, line, at);
      if (after === undefined) {
        // Whether the quote goes on decides which containers the lines below are in.
        if (container.kind === 'quote' && QUOTE_MARK_INDENTED.test(line.slice(at))) return this.#taint();
        break;
      }
      at = after;
      matched += 1;
    }
    const fence = this.#fence;
    if (fence !== undefined) {
      if (matched >= fence.depth) return this.#inFence(line.slice(at), fence);
      // The container of the block ended, and code has no lazy continuation: the block ends with it.
      this.#fence = undefined;
      this.#paragraph = false;
      this.#containers.length = matched;
    }
    if (BLANK.test(line.slice(at))) return this.#blank(line, matched);
    for (const container of this.#containers.slice(0, matched)) {
      if (container.kind === 'item') container.empty = false;
    }
    if (this.#html !== undefined) return this.#inHtml(raw, line.slice(at), matched);
    if (matched < this.#containers.length) {
      const rest = line.slice(at);
      if (this.#paragraph && !startsBlock(rest)) {
        // A lazy continuation line, if what it continues is a paragraph. With HTML blocks a line
        // that starts one is not; with tables the rows above are no paragraph; and a parser that
        // takes link definitions out as it meets them has no paragraph left. All are unknown.
        if (this.#startsHtml(rest) || this.#table || isTableDelimiter(rest) || this.#definitions) {
          return this.#taint();
        }
        // Four columns in, the line is a lazy one whatever it holds. A parser that measures the
        // indentation from the item it has just left (markdown-it) reads a fence, a quote or a
        // list marker there, and ends the paragraph and the item with it.
        if (indentOf(rest) >= 4 && this.#startsBlockOrHtml(rest.trimStart())) return this.#taint();
        return 'text';
      }
      this.#containers.length = matched;
      this.#paragraph = false;
    }
    const content = this.#openContainers(line, at);
    return content === undefined ? this.#taint() : this.#leaf(raw, line.slice(content), following);
  }

  #taint(): LineKind {
    this.#tainted = true;
    return 'untrusted';
  }

  /**
   * Whether a line can start an HTML block: as `startsHtmlBlock` says. Where a backslash is what
   * makes a token inert, two things differ. A `<!` stays in the text, so a line that begins with
   * one starts a block. And a line that begins with a token starts none: it gets its backslash,
   * and a line that begins with a backslash is no HTML to any parser.
   */
  #startsHtml(rest: string): boolean {
    if (!this.#flavour.backslash) return startsHtmlBlock(rest);
    if (HTML_DECLARATION.test(rest)) return true;
    return startsHtmlBlock(rest) && matchesAt(this.#flavour.token, rest, indentOf(rest)) === null;
  }

  #startsBlockOrHtml(rest: string): boolean {
    return startsBlock(rest) || this.#startsHtml(rest);
  }

  /** The text that ends the HTML block a line starts; undefined when a blank line ends it. */
  #htmlEnd(rest: string): RegExp | undefined {
    if (this.#flavour.backslash && HTML_DECLARATION.test(rest)) {
      if (HTML_COMMENT.test(rest)) return HTML_COMMENT_END;
      return HTML_CDATA.test(rest) ? HTML_CDATA_END : HTML_DECLARATION_END;
    }
    return htmlBlockEnd(rest);
  }

  #inFence(rest: string, fence: Fence): LineKind {
    if (closesFence(rest, fence)) this.#fence = undefined;
    else if (fence.trusted && almostClosesFence(rest, fence)) return this.#taint();
    return fence.trusted ? 'code' : 'text';
  }

  #blank(line: string, matched: number): LineKind {
    const html = this.#html;
    // An HTML block that runs to a closing tag would end here with its container; see `#inHtml`.
    if (html?.until !== undefined && matched < this.#containers.length) return this.#taint();
    this.#containers.length = matched;
    const last = this.#containers.at(-1);
    // A list item may begin with one blank line, not with two.
    if (last?.kind === 'item' && last.empty) this.#containers.pop();
    this.#paragraph = false;
    if (html !== undefined && html.until === undefined) this.#html = undefined;
    if (BLANK.test(line)) return 'blank';
    return this.#html === undefined ? 'text' : 'untrusted';
  }

  /**
   * A line of an HTML block. A parser without HTML blocks reads the same lines as a paragraph, so a
   * line that would end a container or open a fence, a quote or a list there leaves the two
   * readings with different structure for the rest of the document.
   */
  #inHtml(raw: string, rest: string, matched: number): LineKind {
    if (matched < this.#containers.length || changesStructure(rest)) return this.#taint();
    const html = this.#html;
    if (html === undefined) return 'untrusted';
    // A block that has met its closing text is over, and the next line may start another one that
    // runs to a closing text of its own. Until a blank line the lines stay untrusted either way.
    html.until ??= this.#htmlEnd(rest);
    if (html.until?.test(raw) === true) html.until = undefined;
    return 'untrusted';
  }

  /**
   * Open the block quotes and list items the line starts; returns where its own content begins.
   * Undefined when whether the line starts a list item cannot be told, or when it nests too deep.
   */
  #openContainers(line: string, from: number): number | undefined {
    let at = from;
    for (;;) {
      const rest = line.slice(at);
      const indent = indentOf(rest);
      if (indent >= 4) return at;
      const quote = rest.charAt(indent) === '>';
      if (this.#containers.length >= MAX_CONTAINERS && (quote || listMarker(rest) !== undefined)) {
        return undefined;
      }
      if (quote) {
        this.#containers.push({ kind: 'quote' });
        at += indent + 1;
        if (line.charAt(at) === ' ') at += 1;
        this.#paragraph = false;
        continue;
      }
      const marker = listMarker(rest);
      if (marker === undefined) return at;
      // An empty item, or an ordered one that does not start at 1, cannot interrupt a paragraph.
      // Below what may be link definitions there is a paragraph to one parser and none to another.
      if (this.#paragraph && (marker.empty || marker.start !== 1)) return this.#definitions ? undefined : at;
      this.#containers.push({ kind: 'item', width: marker.width, empty: marker.empty });
      this.#paragraph = false;
      if (marker.empty) return line.length;
      at += marker.width;
    }
  }

  /** The content of a line once its containers are known. */
  #leaf(raw: string, rest: string, following: string | undefined): LineKind {
    if (BLANK.test(rest)) {
      this.#paragraph = false;
      return 'text';
    }
    // Indented this far a line continues a paragraph or is an indented code block: prose either way.
    if (indentOf(rest) >= 4) return 'text';
    const fence = openingFence(rest);
    if (fence !== undefined) {
      const trusted = this.#containers.every((container) => container.kind === 'item');
      // A parser that looks for a table first (markdown-it) takes a line with a `|` above a
      // delimiter row for the header of one, markers and fence included, and what follows for rows.
      if (trusted && raw.includes('|') && following !== undefined && isTableDelimiter(following)) {
        return this.#taint();
      }
      this.#fence = { ...fence, depth: this.#containers.length, trusted };
      this.#paragraph = false;
      return trusted ? 'opener' : 'text';
    }
    if (this.#startsHtml(rest)) {
      const until = this.#htmlEnd(rest);
      this.#html = { until: until?.test(raw) === true ? undefined : until };
      this.#paragraph = false;
      return 'untrusted';
    }
    const continues = this.#paragraph;
    const breaks = ATX_HEADING.test(rest) || THEMATIC_BREAK.test(rest);
    const underlines = continues && !breaks && SETEXT_UNDERLINE.test(rest);
    // An underline makes a heading of the paragraph above it, unless that paragraph is nothing but
    // link definitions: then the underline is one more line of it. Telling which takes a link parser.
    if (underlines && this.#definitions) return this.#taint();
    this.#paragraph = !(breaks || underlines);
    this.#table = this.#paragraph && ((continues && this.#table) || isTableDelimiter(rest));
    if (!continues) this.#definitions = MAYBE_DEFINITION.test(rest);
    return 'text';
  }
}

function classifyLines(lines: readonly string[], flavour: Flavour): LineKind[] {
  const scanner = new BlockScanner(flavour);
  const kinds = lines.map((line, index) => scanner.next(line, lines[index + 1]));
  return flavour.wrappedBlocks ? wrappedOnly(lines, kinds) : kinds;
}

/** A run of three backticks: what a code block is wrapped in where a chat service documents no other fence. */
const WRAP = '```';
/** The fence of a line that opens a block: its first run of backticks or tildes, since no marker in front of it holds either. */
const FIRST_FENCE = /`{3,}|~{3,}/;
/** A line that is a run of three backticks and nothing else. */
const WRAP_LINE = /^\s*```\s*$/;

/**
 * The kinds of the lines of a text where a fenced block is code only as text wrapped in three
 * backticks: a line that opens the block with a run of three backticks, lines that hold no such
 * run, and a line of three backticks that closes it. From the first line that is not read the
 * same way by the usual rules and by "a run of three backticks opens a block and the next one
 * closes it", nothing is code:
 *
 * - a block that is opened by tildes or by more than three backticks, from its opening line;
 * - a block that is never closed by a fence, to the end of the text or of the list item it
 *   stands in, from its opening line;
 * - a line inside a block that holds a run of three backticks and is not three backticks alone,
 *   which is also a closing fence that is longer than three;
 * - a line outside a block that holds a run of three backticks: in a quote, in the middle of a
 *   line, or without a partner.
 */
function wrappedOnly(lines: readonly string[], kinds: LineKind[]): LineKind[] {
  const from = firstNotWrapped(lines, kinds);
  return from === undefined ? kinds : kinds.map((kind, index) => (index < from ? kind : 'untrusted'));
}

/** The first line from which a text is not read as `wrappedOnly` asks; undefined when all of it is. */
function firstNotWrapped(lines: readonly string[], kinds: readonly LineKind[]): number | undefined {
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (kinds[index] !== 'opener') {
      if (line.includes(WRAP)) return index;
      index += 1;
      continue;
    }
    if (FIRST_FENCE.exec(line)?.[0] !== WRAP) return index;
    let close = index + 1;
    while (kinds[close] === 'code' && !(lines[close] ?? '').includes(WRAP)) close += 1;
    // The lines of the block ended, with the text or with their list item, and no fence closed it.
    if (kinds[close] !== 'code') return index;
    if (!WRAP_LINE.test(lines[close] ?? '')) return close;
    index = close + 1;
  }
  return undefined;
}

// ----------------------------------------------------------------------------- code spans

type Span = { start: number; end: number };

/**
 * `<` followed by what makes it a chat token: `@`, `!`, `#`, or a URI scheme and its colon.
 * Backslashes behind the bracket and inside the scheme are passed over. Markdown removes a
 * backslash that stands in front of punctuation, so `<\@U…>` and `<https\://…>` are tokens again
 * once the text has been parsed; one in front of a letter stays, and then taking the bracket for a
 * token costs nothing.
 */
const TOKEN_OPENER = String.raw`<\\*(?:[@!#]|[A-Za-z][A-Za-z0-9+.\\-]*:)`;
const TOKEN_START = new RegExp(TOKEN_OPENER, 'y');
/**
 * `<` followed by what makes it a token of Discord: `@` (a user, a role, a game profile), `#` (a
 * channel), `:` or `a:` (an emoji), `t:` (a time), `id:` (a place in the server), or `/` with a
 * colon before the next bracket of the line (a command, which the colon tells from a closing
 * tag). documented: reference (Message Formatting). Backslashes are passed over as in
 * `TOKEN_OPENER`. recalled, to be measured: that the letters count in lower case only; they are
 * taken in either case, which costs nothing.
 */
const DISCORD_TOKEN_OPENER = String.raw`<\\*(?:[@#:]|/[^<>\n]*:|(?:[Aa]|[Tt]|[Ii][Dd])\\*:)`;
const DISCORD_TOKEN_START = new RegExp(DISCORD_TOKEN_OPENER, 'y');
/**
 * `@everyone` and `@here`, which notify without a bracket. documented: resources/message (Allowed
 * Mentions Object). recalled, to be measured: whether they count in another case or inside a
 * longer word; they are taken in either case, of the letters A to Z, and whatever follows.
 */
const DISCORD_WORD_START = /@(?:everyone|here)/iy;
const OPEN_TAG_AT = new RegExp(OPEN_TAG, 'y');
const EMAIL_AUTOLINK_AT =
  /<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/y;
/** A URI in angle brackets: a scheme and its colon, then no white space and no bracket up to the `>`. */
const URI_AUTOLINK_AT = /<[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]*>/y;
const LINK_LABEL = String.raw`\[(?:[^\[\]\\]|\\[\s\S]){1,999}\]`;
const LINK_LABEL_AT = new RegExp(LINK_LABEL, 'y');
/** What may stand in front of the content of a line: indentation, quote markers and list markers. */
const CONTAINER_MARKS = String.raw`(?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*`;
const CONTAINER_MARKS_AT = new RegExp(CONTAINER_MARKS, 'y');
/** A link reference definition at the start of a line, behind any quote and list markers. */
const LINK_DEFINITION = new RegExp(`^${CONTAINER_MARKS}${LINK_LABEL}:`);
const TABLE_DELIMITER_CELL = /^[ \t]*:?-+:?[ \t]*$/;

/** HTML tags tried per run of lines before giving up on finding code in the rest of it. */
const TAG_BUDGET = 200;

/** What the code-span search needs to know about a whole run of lines. */
type RunFacts = {
  /** Offset of the last `>`, `?>` and backtick; -1 when there is none. */
  lastGreater: number;
  lastInstructionEnd: number;
  lastTick: number;
  /** A line of the run reads as the delimiter row of a table. */
  table: boolean;
};

function isTableDelimiter(line: string): boolean {
  const row = line.replace(/^[ \t>]+/, '').trimEnd();
  if (!row.includes('|')) return false;
  const cells = row.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.every((cell) => TABLE_DELIMITER_CELL.test(cell));
}

function runFacts(text: string, lines: readonly string[]): RunFacts {
  return {
    lastGreater: text.lastIndexOf('>'),
    lastInstructionEnd: text.lastIndexOf('?>'),
    lastTick: text.lastIndexOf('`'),
    table: lines.some(isTableDelimiter),
  };
}

function matchesAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/** Offset of the next run of exactly `length` backticks in `text` before `end`; -1 when there is none. */
function closingRun(text: string, from: number, end: number, length: number): number {
  let at = text.indexOf('`', from);
  while (at !== -1 && at < end) {
    let after = at;
    while (text.charAt(after) === '`') after += 1;
    if (after - at === length) return at;
    at = text.indexOf('`', after);
  }
  return -1;
}

/**
 * Finds the code spans of a run of text lines that are code however the run is divided into
 * paragraphs: a backtick run and the next run of the same length on the same line.
 *
 * All or nothing. At the first place where parsers can disagree about which backticks pair up, the
 * search is over and the run has no code spans at all, the ones before that place included. A
 * backtick that finds no partner is enough for that: a parser that keeps notes while it looks for
 * a closing run (markdown-it does, and looks ahead from every `[`) then reads the spans in front of
 * it as stray backticks too.
 */
class SpanFinder {
  readonly #text: string;
  readonly #facts: RunFacts;
  readonly #flavour: Flavour;
  readonly #spans: Span[] = [];
  #tagBudget = TAG_BUDGET;
  /** Offset of the first backtick at or after the last offset asked about; the search only moves forward. */
  #tick = -1;
  /** The same for each text that ends a comment, a CDATA section or a declaration. */
  readonly #ends = new Map<string, number>();

  constructor(text: string, lines: readonly string[], flavour: Flavour) {
    this.#text = text;
    this.#facts = runFacts(text, lines);
    this.#flavour = flavour;
  }

  /** @param stopAt Offset of the first line in which nothing is taken for code; the length of the text when there is none. */
  find(stopAt: number): Span[] {
    // A backtick in the lines that are not searched may be the partner of one in those that are.
    if (this.#facts.lastTick >= stopAt) return [];
    let lineStart = 0;
    while (lineStart < stopAt) {
      const found = this.#text.indexOf('\n', lineStart);
      const lineEnd = found === -1 ? this.#text.length : found;
      if (!this.#scanLine(lineStart, lineEnd)) return [];
      lineStart = lineEnd + 1;
    }
    return this.#spans;
  }

  /** False when the run cannot be searched: which of its backticks pair up depends on the parser. */
  #scanLine(start: number, end: number): boolean {
    const text = this.#text;
    // A link definition is read raw, so a backtick in its label, address or title opens nothing.
    if (this.#facts.lastTick >= start && LINK_DEFINITION.test(text.slice(start, end))) return false;
    let at = start;
    while (at < end) {
      const char = text.charAt(at);
      if (char === '`') {
        const after = this.#span(at, end);
        if (after === undefined) return false;
        at = after;
      } else if (char === '\\') {
        const escaped = text.charAt(at + 1);
        // Whether an escaped backtick opens a span depends on whether the parser honours escapes.
        if (escaped === '`') return false;
        at += escaped === '\\' ? 2 : 1;
      } else {
        if (char === '<' && this.#hidesBacktick(at)) return false;
        if (char === ']' && text.charAt(at + 1) === '[' && this.#labelHidesBacktick(at + 1)) return false;
        at += 1;
      }
    }
    return true;
  }

  /** Handle the backtick run at `at`; returns where to go on, or undefined to give up the search. */
  #span(at: number, lineEnd: number): number | undefined {
    const text = this.#text;
    let length = 1;
    while (text.charAt(at + length) === '`') length += 1;
    const close = closingRun(text, at + length, lineEnd, length);
    // No partner on its line. With one on a later line it is a span only if both lines are one
    // paragraph, which is not known; with none it is text, and the spans before it are in doubt.
    if (close === -1) return undefined;
    // In a table a cell ends at `|`, also inside backticks.
    if (this.#facts.table && text.slice(at, close).includes('|')) return undefined;
    this.#spans.push({ start: at, end: close + length });
    return close + length;
  }

  /**
   * Whether the `<` at `at` may begin something a parser reads raw and that holds a backtick: an
   * HTML tag with a quoted attribute, a processing instruction, an e-mail autolink, a URI in
   * angle brackets, a comment or a declaration. Where the `<` of a token becomes an entity,
   * tokens are not asked about, and there a comment, a declaration and a URI in angle brackets
   * begin with one. Where it gets a backslash, a parser that does not honour the backslash still
   * reads a bracket, so every `<` is asked about.
   */
  #hidesBacktick(at: number): boolean {
    const text = this.#text;
    const facts = this.#facts;
    if (at >= facts.lastTick) return false;
    if (!this.#flavour.backslash && matchesAt(this.#flavour.token, text, at) !== null) return false;
    if (matchesAt(EMAIL_AUTOLINK_AT, text, at)?.[0].includes('`') === true) return true;
    if (matchesAt(URI_AUTOLINK_AT, text, at)?.[0].includes('`') === true) return true;
    const tick = this.#nextTick(at);
    const next = text.charAt(at + 1);
    if (next === '?') return tick < facts.lastInstructionEnd;
    if (next === '!') return tick < this.#declarationEnd(at);
    // A tag can only hold a backtick that comes before its closing `>`.
    if (!/[A-Za-z]/.test(next) || tick > facts.lastGreater) return false;
    this.#tagBudget -= 1;
    if (this.#tagBudget < 0) return true;
    return matchesAt(OPEN_TAG_AT, text, at)?.[0].includes('`') === true;
  }

  /** Offset of the first backtick at or after `at`. Only called while one exists. */
  #nextTick(at: number): number {
    if (this.#tick < at) this.#tick = this.#text.indexOf('`', at);
    return this.#tick;
  }

  /**
   * Where what begins with the `<!` at `at` ends, as the usual rules read it raw: a comment at
   * `-->`, a CDATA section at `]]>`, a declaration at `>`. The end of the text when it never ends:
   * what a parser makes of that is not known.
   */
  #declarationEnd(at: number): number {
    const text = this.#text;
    const end = text.startsWith('<!--', at) ? '-->' : text.startsWith('<![CDATA[', at) ? ']]>' : '>';
    const from = at + 2;
    const known = this.#ends.get(end);
    if (known !== undefined && known >= from) return known;
    const found = text.indexOf(end, from);
    const next = found === -1 ? text.length : found;
    this.#ends.set(end, next);
    return next;
  }

  /** Whether the `[` at `at`, right after a `]`, begins a link label with a backtick in it. */
  #labelHidesBacktick(at: number): boolean {
    return matchesAt(LINK_LABEL_AT, this.#text, at)?.[0].includes('`') === true;
  }
}

function findCodeSpans(text: string, lines: readonly string[], stopAt: number, flavour: Flavour): Span[] {
  return new SpanFinder(text, lines, flavour).find(stopAt);
}

// ----------------------------------------------------------------------------- prose

type Edit = { at: number; length: number; insert: string };

/** A label that is an address and nothing else: no space, no markup, nothing to balance. */
const PLAIN_TARGET = /^[^\s`<>()[\]\\]+$/;

/** Whether the character at `index` has an odd number of backslashes right before it. */
function isEscaped(text: string, index: number): boolean {
  let count = 0;
  while (text.charAt(index - 1 - count) === '\\') count += 1;
  return count % 2 === 1;
}

function applyEdits(text: string, edits: Edit[]): string {
  if (edits.length === 0) return text;
  edits.sort((a, b) => a.at - b.at);
  let result = '';
  let from = 0;
  for (const edit of edits) {
    result += text.slice(from, edit.at) + edit.insert;
    from = edit.at + edit.length;
  }
  return result + text.slice(from);
}

/**
 * Rewrites the prose of a run of lines: everything outside `spans`. Collects the edits in one pass
 * from left to right and applies them at the end, so every offset refers to the text as given.
 */
class ProseRewriter {
  readonly #text: string;
  readonly #flavour: Flavour;
  readonly #edits: Edit[] = [];
  /** Offsets of the `[` on the current line that no `]` has closed yet. */
  #brackets: number[] = [];
  /** Token openers on the current line whose closing `>` has not come yet; counted where a bracket becomes an entity. */
  #openTokens = 0;
  /** Where the content of the current line begins, behind its indentation and container markers. */
  #contentStart: number;

  constructor(text: string, flavour: Flavour) {
    this.#text = text;
    this.#flavour = flavour;
    this.#contentStart = this.#contentStartOf(0);
  }

  #contentStartOf(lineStart: number): number {
    return lineStart + (matchesAt(CONTAINER_MARKS_AT, this.#text, lineStart)?.[0].length ?? 0);
  }

  rewrite(spans: readonly Span[]): string {
    const text = this.#text;
    let nextSpan = 0;
    let at = 0;
    while (at < text.length) {
      const span = spans[nextSpan];
      if (span !== undefined && span.start === at) {
        at = span.end;
        nextSpan += 1;
      } else {
        at = this.#character(at);
      }
    }
    return applyEdits(text, this.#edits);
  }

  /** Handle the prose character at `at`; returns the offset to go on from. */
  #character(at: number): number {
    const text = this.#text;
    const char = text.charAt(at);
    if (char === '\n') {
      this.#brackets = [];
      this.#openTokens = 0;
      this.#contentStart = this.#contentStartOf(at + 1);
    } else if (char === '\\') {
      return this.#escape(at);
    } else if (char === '<') {
      if (matchesAt(this.#flavour.token, text, at) !== null) this.#token(at);
    } else if (char === '>') {
      if (this.#openTokens > 0) {
        this.#edits.push({ at, length: 1, insert: '&gt;' });
        this.#openTokens -= 1;
      }
    } else if (char === '@') {
      const word = this.#flavour.word;
      if (word !== undefined && matchesAt(word, text, at) !== null) {
        this.#edits.push({ at, length: 0, insert: '\\' });
      }
    } else if (char === '[') {
      this.#brackets.push(at);
    } else if (char === ']') {
      const open = this.#brackets.pop();
      const next = text.charAt(at + 1);
      if (next === '(') this.#link(open, at);
      else if (next === ':') this.#definition(open, at);
    }
    return at + 1;
  }

  /**
   * The `<` at `at`, which starts a token. Where a backslash makes it inert, one is put in front
   * of it; a `<` that has one already does not get here (`#escape`). Otherwise the bracket is
   * written as an entity, and so is the next `>` on its line.
   */
  #token(at: number): void {
    if (this.#flavour.backslash) {
      this.#edits.push({ at, length: 0, insert: '\\' });
      return;
    }
    this.#edits.push({ at, length: 1, insert: '&lt;' });
    this.#openTokens += 1;
  }

  /**
   * A backslash. An escaped bracket is no bracket to a parser that honours escapes and one to a
   * parser that does not, so it never opens a label, and a `](` or `]:` behind it is broken apart.
   * Where the bracket of a token becomes an entity, a `<` is looked at whatever stands before it:
   * that chat service ignores the backslash. Where a backslash is what makes a `<` or an `@`
   * inert, one that stands behind a backslash is passed over.
   */
  #escape(at: number): number {
    const text = this.#text;
    const escaped = text.charAt(at + 1);
    if (escaped === '\\' || escaped === '[') return at + 2;
    if (this.#flavour.backslash && (escaped === '<' || escaped === '@')) return at + 2;
    if (escaped !== ']') return at + 1;
    const next = text.charAt(at + 2);
    if (next === '(') this.#edits.push({ at: at + 2, length: 0, insert: ' ' });
    else if (next === ':') this.#edits.push({ at: at + 2, length: 0, insert: '\\' });
    return at + 2;
  }

  /**
   * The `]:` at `close`: the end of a link definition when its `[` starts the content of the line,
   * or stands on an earlier line (a label may run over several lines; `open` is then undefined).
   * Anywhere else, as in `a[0]: 1`, it is text.
   */
  #definition(open: number | undefined, close: number): void {
    if (open !== undefined && open !== this.#contentStart) return;
    this.#edits.push({ at: close + 1, length: 0, insert: '\\' });
  }

  /** The `](` at `close`. `open` is the `[` it belongs to, when there is one on the line. */
  #link(open: number | undefined, close: number): void {
    const text = this.#text;
    if (open === undefined) {
      this.#edits.push({ at: close + 1, length: 0, insert: ' ' });
      return;
    }
    const image = text.charAt(open - 1) === '!' && !isEscaped(text, open - 1);
    const label = text.slice(open + 1, close);
    if (!image && PLAIN_TARGET.test(label) && text.startsWith(`${label})`, close + 2)) return;
    this.#edits.push({ at: image ? open - 1 : open, length: image ? 2 : 1, insert: '' });
    this.#edits.push({ at: close, length: 2, insert: ' (' });
  }
}

function rewriteProse(text: string, spans: readonly Span[], flavour: Flavour): string {
  return new ProseRewriter(text, flavour).rewrite(spans);
}

// ----------------------------------------------------------------------------- last resort

const TOKEN_BRACKET = new RegExp(`<(?=${TOKEN_OPENER.slice(1)})|>`, 'g');
/** Every `<` that starts a token of Discord and the `@` of every word that notifies, wherever they stand. */
const DISCORD_SIGN = new RegExp(`<(?=${DISCORD_TOKEN_OPENER.slice(1)})|@(?=everyone|here)`, 'gi');

/**
 * Neutralise without looking for code: every token opener and the `>` after it, every `](` and
 * every `]:`, wherever they are. Where a backslash is what makes a token inert, every opener and
 * every word that notifies gets one, unless an odd number of them stands in front of it already.
 * Plain string replacement, so it cannot fail, and applying it twice changes nothing more.
 */
function neutralizeEverything(text: string, flavour: Flavour): string {
  const parted = text.replaceAll('](', '] (').replaceAll(']:', ']\\:');
  if (flavour.backslash) {
    return parted.replace(flavour.signs, (sign, at: number) => (isEscaped(parted, at) ? sign : `\\${sign}`));
  }
  const lines = parted.split('\n');
  return lines
    .map((line) => {
      let open = 0;
      return line.replace(flavour.signs, (bracket) => {
        if (bracket === '<') {
          open += 1;
          return '&lt;';
        }
        if (open === 0) return bracket;
        open -= 1;
        return '&gt;';
      });
    })
    .join('\n');
}

// ----------------------------------------------------------------------------- the two flavours

/** Slack's: a token is `<` and `@`, `!`, `#` or a URI scheme, and its brackets are written as entities. */
const SLACK: Flavour = {
  token: TOKEN_START,
  word: undefined,
  backslash: false,
  signs: TOKEN_BRACKET,
  wrappedBlocks: false,
};

/** Discord's: see "The flavour for Discord" at the top of this file. Provisional until the trial. */
const DISCORD: Flavour = {
  token: DISCORD_TOKEN_START,
  word: DISCORD_WORD_START,
  backslash: true,
  signs: DISCORD_SIGN,
  wrappedBlocks: true,
};
