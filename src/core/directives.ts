/**
 * What the owner types, parsed: the directives that open a new task, and `!commands`.
 *
 * Pure string functions. Who handles a message, and whether it is a new task at all, is decided
 * by `router.ts`; a reply inside a session's thread is never passed through `parseTask`.
 *
 * Directive grammar (leading tokens of a new task, in any order, whitespace between them optional):
 *
 *   claude:  codex:        which agent runs the task
 *   ask:     auto:         the permission mode it starts in
 *   <alias>: [alias]       the project (working directory) it runs in
 *
 * - Keywords and aliases match case-insensitively. The colon is `:` or the full-width `：` and
 *   follows the word directly.
 * - A word before a colon is a directive only when it is a keyword or a known alias. Anything
 *   else is prose and ends directive parsing, so `todo: fix this` is all prompt.
 * - The colon must be followed by whitespace, by the end of the text, or directly by another
 *   directive (`auto:codex: fix`, `auto:[alias] fix`). A colon with anything else behind it is
 *   prose: `auto:complete 기능 설명해줘`, `codex:fix`, `auto:codex:fix`. `auto:` puts a task into
 *   unattended mode, and ordinary text must not do that by accident. Invisible characters such as
 *   a zero-width space are not whitespace here. The bracket form needs nothing after it:
 *   `[alias]fix` selects the project.
 * - A keyword wins over an alias of the same name.
 * - `[x]` with a known alias selects that project. `[x]` with anything else is an *alias attempt*
 *   only when x consists of ASCII letters, digits and `- _ / . ~` and has at least one lower-case
 *   letter (`[bookmark]`, `[my-app]`, `[~/code/app]`). An attempt is reported as `unknownProject`
 *   so the owner is asked instead of the task silently running somewhere else. Every other bracket
 *   is prose: `[긴급]`, `[WIP]`, `[P0]`, `[1/2]`, `[2026-12-04 12:00:01]`.
 * - When a family (agent, mode, project) appears more than once, the last one wins. A known
 *   project and an unknown one are the same family.
 *
 * Commands start with `!` (or the full-width `！`): `!help` `!status` `!projects` `!sessions`
 * `!stop [all]` `!mode ask|auto` `!new` `!diff` `!version` `!bind <alias>` `!unbind`, the short
 * forms `!auto` and `!ask`, and the Korean synonyms `!도움말` `!상태` `!중지` `!자동` `!승인`.
 */

import type { AgentKind, Mode } from './types.ts';

/** A new task as the owner wrote it: the recognised directives and the prompt that follows them. */
export type Task = {
  agent?: AgentKind;
  mode?: Mode;
  /** A known project alias, in its configured spelling. Never present together with `unknownProject`. */
  project?: string;
  /** What the owner put in `[...]` when it reads as a project alias but is not a known one. */
  unknownProject?: string;
  /** The text after the directives, trimmed. Empty when the message held nothing but directives. */
  prompt: string;
};

/** The canonical name of every `!command`. Korean synonyms and short forms map onto these. */
export type CommandName =
  | 'help'
  | 'status'
  | 'projects'
  | 'sessions'
  | 'stop'
  | 'mode'
  | 'new'
  | 'diff'
  | 'version'
  | 'bind'
  | 'unbind';

/**
 * The commands this version carries out. The others are recognised, so that they never reach an
 * agent, and answered as not available yet.
 */
export const AVAILABLE_COMMANDS: readonly CommandName[] = [
  'help',
  'status',
  'projects',
  'version',
  'stop',
  'mode',
  'new',
];

/** A recognised `!command`. Synonyms and short forms are already folded into `name` and `args`. */
export type Command = { name: CommandName; args: string[] };

/** A `!word` that is not a command. It is answered with help and never forwarded to an agent. */
export type UnknownCommand = { unknown: string };

type ProjectChoice = { project: string } | { unknownProject: string };

type Directive =
  | { family: 'agent'; agent: AgentKind }
  | { family: 'mode'; mode: Mode }
  | { family: 'project'; choice: ProjectChoice };

/**
 * A directive read at some position of the text. `end` is the index right after it. A directive
 * written with a colon is only a candidate until what follows the colon is known.
 */
type Hit = { directive: Directive; end: number; colon: boolean };

const KEYWORDS: ReadonlyMap<string, Directive> = new Map<string, Directive>([
  ['claude', { family: 'agent', agent: 'claude' }],
  ['codex', { family: 'agent', agent: 'codex' }],
  ['ask', { family: 'mode', mode: 'ask' }],
  ['auto', { family: 'mode', mode: 'auto' }],
]);

/** A word directly followed by an ASCII or full-width (U+FF1A) colon. Sticky: matches at `lastIndex` only. */
const WORD_THEN_COLON = /([^\s:\uFF1A]+)[:\uFF1A]/uy;

/** A bracket that closes on the line it opens on. Sticky: matches at `lastIndex` only. */
const BRACKETED = /\[([^\]\n]*)\]/uy;

/** Whitespace, as `trimStart` understands it. Sticky: matches at `lastIndex` only. */
const WHITESPACE = /\s+/uy;

/**
 * Whitespace that takes up room: a space, a tab, a line break. The zero-width no-break space
 * (U+FEFF) is whitespace to `\s` but cannot be seen, so it does not end a word.
 */
const VISIBLE_SPACE = /[^\S\uFEFF]/u;

const ALIAS_CHARACTERS = /^[A-Za-z0-9._~/-]+$/;
const LOWER_CASE_LETTER = /[a-z]/;

/** Matches `!` and the full-width `！` (U+FF01). */
const BANG = /^[!\uFF01]/u;

/**
 * Whitespace and invisible format characters (zero-width space, direction marks, byte order mark)
 * at the start of a text. Pasted text carries them, and a `!stop` behind one is still a command.
 */
const LEADING_INVISIBLE = /^[\s\p{Cf}]+/u;

/** What a command word stands for: its canonical name and the arguments the word itself implies. */
type CommandSpec = { name: CommandName; args: readonly string[] };

const COMMANDS: ReadonlyMap<string, CommandSpec> = new Map<string, CommandSpec>([
  ['help', { name: 'help', args: [] }],
  ['도움말', { name: 'help', args: [] }],
  ['status', { name: 'status', args: [] }],
  ['상태', { name: 'status', args: [] }],
  ['projects', { name: 'projects', args: [] }],
  ['sessions', { name: 'sessions', args: [] }],
  ['stop', { name: 'stop', args: [] }],
  ['중지', { name: 'stop', args: [] }],
  ['mode', { name: 'mode', args: [] }],
  ['auto', { name: 'mode', args: ['auto'] }],
  ['자동', { name: 'mode', args: ['auto'] }],
  ['ask', { name: 'mode', args: ['ask'] }],
  ['승인', { name: 'mode', args: ['ask'] }],
  ['new', { name: 'new', args: [] }],
  ['diff', { name: 'diff', args: [] }],
  ['version', { name: 'version', args: [] }],
  ['bind', { name: 'bind', args: [] }],
  ['unbind', { name: 'unbind', args: [] }],
]);

/** Commands whose arguments are keywords (`all`, `ask`, `auto`) rather than names the owner chose. */
const KEYWORD_ARGUMENTS: ReadonlySet<CommandName> = new Set<CommandName>(['mode', 'stop']);

/**
 * Split the text of a NEW task into its leading directives and the prompt.
 *
 * Guarantees:
 * - Only leading tokens are read; the first token that is not a directive starts the prompt, and
 *   nothing after it is interpreted. The prompt is returned trimmed and otherwise untouched.
 * - A keyword or alias with a colon is a directive only when whitespace, the end of the text or
 *   another directive follows the colon. In particular `mode` is `auto` only for an `auto:` written
 *   that way; `auto:complete` is prompt.
 * - `project` is always one of `known.aliases`, in that spelling.
 * - `project` and `unknownProject` are never both present, and a key is absent rather than undefined
 *   when its directive was not given.
 * - Never throws. See the grammar at the top of this file for what counts as a directive.
 */
export function parseTask(text: string, known: { aliases: readonly string[] }): Task {
  const { directives, rest } = takeDirectives(text, known.aliases);
  let agent: AgentKind | undefined;
  let mode: Mode | undefined;
  let choice: ProjectChoice | undefined;
  for (const directive of directives) {
    if (directive.family === 'agent') agent = directive.agent;
    else if (directive.family === 'mode') mode = directive.mode;
    else choice = directive.choice;
  }
  return {
    ...(agent !== undefined && { agent }),
    ...(mode !== undefined && { mode }),
    ...choice,
    prompt: rest.trim(),
  };
}

/**
 * The text behind the keyword and alias words (and bracketed aliases) a text starts with, whether
 * or not they count as directives: `!stop` for `auto:!stop`, `fix` for `codex:fix`. The text as it
 * came when it starts with none.
 *
 * For the router only. A keyword glued to what follows it is no directive, and `parseTask` leaves
 * it in the prompt; a `!command` glued to it is a command all the same, and the router has to see
 * it there so that it never reaches an agent as a prompt. Nothing is selected by the words skipped.
 */
export function skipDirectiveWords(text: string, known: { aliases: readonly string[] }): string {
  const run = readRun(text, skipWhitespace(text, 0), known.aliases);
  const last = run.at(-1);
  return last === undefined ? text : text.slice(last.end);
}

/**
 * Parse a `!command`.
 *
 * Guarantees:
 * - Returns undefined exactly when the first visible character of the text is not `!` (or the
 *   full-width `！`); whitespace and invisible format characters in front of it are skipped. Every
 *   other text yields a command or `{ unknown }`, so a caller that never forwards a defined result
 *   never forwards a `!word` to an agent.
 * - Command words match case-insensitively. Korean synonyms and the short forms `!auto` / `!ask`
 *   come back under their canonical name, with the implied argument first: `!자동` is
 *   `{ name: 'mode', args: ['auto'] }`.
 * - `args` are the remaining whitespace-separated words. They are lower-cased for `mode` and `stop`,
 *   whose arguments are keywords, and kept as typed for every other command.
 * - `{ unknown }` carries the word as typed, without the `!`. It is empty for a lone `!`.
 */
export function parseCommand(text: string): Command | UnknownCommand | undefined {
  const trimmed = text.replace(LEADING_INVISIBLE, '').trimEnd();
  if (!BANG.test(trimmed)) return undefined;
  const [word = '', ...typed] = trimmed.slice(1).split(/\s+/u);
  const command = COMMANDS.get(fold(word));
  if (command === undefined) return { unknown: word };
  const rest = KEYWORD_ARGUMENTS.has(command.name) ? typed.map((arg) => arg.toLowerCase()) : typed;
  return { name: command.name, args: [...command.args, ...rest] };
}

/**
 * Find the configured alias a typed name refers to.
 *
 * Guarantees: the match ignores case, surrounding whitespace and Unicode composition; the result
 * is the alias exactly as it appears in `aliases`, or undefined when there is none. An empty name
 * never matches. Directives use this rule; `!bind` should use it too so both agree.
 */
export function resolveAlias(name: string, aliases: readonly string[]): string | undefined {
  const wanted = fold(name.trim());
  if (wanted === '') return undefined;
  return aliases.find((alias) => fold(alias) === wanted);
}

/**
 * Read directives off the front of the text until something that is not one.
 *
 * The text is read as runs of directives written without whitespace between them
 * (`auto:codex:[alias]`), with whitespace between the runs. A loop, not a recursion: the text comes
 * from a chat message and may hold thousands of tokens.
 */
function takeDirectives(text: string, aliases: readonly string[]): { directives: Directive[]; rest: string } {
  const directives: Directive[] = [];
  let at = skipWhitespace(text, 0);
  for (;;) {
    const run = readRun(text, at, aliases);
    const counted = countedPrefix(text, run);
    const last = counted.at(-1);
    if (last === undefined) break;
    for (const hit of counted) directives.push(hit.directive);
    at = last.end;
    // The run ended in a colon that does not count: what follows is prose, glued to the directives.
    if (counted.length < run.length) break;
    at = skipWhitespace(text, at);
  }
  return { directives, rest: text.slice(at) };
}

/** Every directive candidate from `at` on, as long as each one starts where the one before it ends. */
function readRun(text: string, at: number, aliases: readonly string[]): Hit[] {
  const run: Hit[] = [];
  let end = at;
  for (
    let hit = readDirective(text, end, aliases);
    hit !== undefined;
    hit = readDirective(text, end, aliases)
  ) {
    run.push(hit);
    end = hit.end;
  }
  return run;
}

/**
 * The candidates of a run that are directives.
 *
 * A bracket always counts. A colon counts when whitespace or the end of the text follows it, or
 * when the next candidate counts. So the run counts up to its last candidate that is a bracket or
 * a properly ended colon, and the colons behind that one, which lead into prose, do not.
 */
function countedPrefix(text: string, run: readonly Hit[]): readonly Hit[] {
  const lastCounted = run.findLastIndex((hit) => !hit.colon || endsWord(text, hit.end));
  return run.slice(0, lastCounted + 1);
}

/** Whether the text ends at `index` or continues with whitespace that can be seen. */
function endsWord(text: string, index: number): boolean {
  return index >= text.length || VISIBLE_SPACE.test(text.charAt(index));
}

/** The index of the first character at or after `index` that is not whitespace. */
function skipWhitespace(text: string, index: number): number {
  const match = matchAt(WHITESPACE, text, index);
  return match === null ? index : index + match[0].length;
}

/** Match a sticky pattern exactly at `index`. */
function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function readDirective(text: string, at: number, aliases: readonly string[]): Hit | undefined {
  return readBracket(text, at, aliases) ?? readWord(text, at, aliases);
}

function readWord(text: string, at: number, aliases: readonly string[]): Hit | undefined {
  const match = matchAt(WORD_THEN_COLON, text, at);
  if (match === null) return undefined;
  const word = match[1] ?? '';
  const directive = KEYWORDS.get(fold(word)) ?? knownProject(word, aliases);
  return directive === undefined ? undefined : { directive, end: at + match[0].length, colon: true };
}

function readBracket(text: string, at: number, aliases: readonly string[]): Hit | undefined {
  const match = matchAt(BRACKETED, text, at);
  if (match === null) return undefined;
  const inner = (match[1] ?? '').trim();
  const directive = knownProject(inner, aliases) ?? attemptedProject(inner);
  return directive === undefined ? undefined : { directive, end: at + match[0].length, colon: false };
}

function knownProject(name: string, aliases: readonly string[]): Directive | undefined {
  const project = resolveAlias(name, aliases);
  return project === undefined ? undefined : { family: 'project', choice: { project } };
}

function attemptedProject(name: string): Directive | undefined {
  if (!looksLikeAliasAttempt(name)) return undefined;
  return { family: 'project', choice: { unknownProject: name } };
}

/**
 * Whether bracketed text reads as a project alias the owner mistyped, rather than a prose tag.
 * Aliases are short lower-case names or paths; prose tags are upper-case, numeric, spaced or not ASCII.
 */
function looksLikeAliasAttempt(name: string): boolean {
  return ALIAS_CHARACTERS.test(name) && LOWER_CASE_LETTER.test(name);
}

/** Case- and composition-insensitive form used to compare keywords, command words and aliases. */
function fold(text: string): string {
  return text.normalize('NFC').toLowerCase();
}
