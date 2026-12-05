/**
 * Pure conversions from Slack payloads to the bridge's inbound types.
 *
 * Payloads arrive as untyped JSON, so every field is checked before it is used and nothing here
 * throws on a malformed payload. No I/O and no SDK types.
 *
 * Prompt text is rebuilt from the `rich_text` blocks of a message when they exist. Slack's `text`
 * field escapes `&`, `<` and `>` and wraps links, which damages pasted code; the blocks hold what the
 * person typed.
 */

import type { InboundAction, InboundMessage } from '../core/types.ts';

/** A JSON object as Slack sent it. Nothing in it is trusted or assumed to be present. */
export type SlackPayload = Readonly<Record<string, unknown>>;

// ----------------------------------------------------------------------------- reading untyped JSON

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The objects of an array; anything else gives an empty list. */
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** A non-empty string, or undefined. Identifiers that are empty count as missing. */
function id(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// ----------------------------------------------------------------------------- code spans

function longestBacktickRun(value: string): number {
  let longest = 0;
  for (const run of value.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/** A Markdown code span that survives backticks inside the code. */
function codeSpan(code: string): string {
  const fence = '`'.repeat(longestBacktickRun(code) + 1);
  const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${code}${pad}${fence}`;
}

/** A fenced code block whose fence is longer than any backtick run inside the code. */
function codeBlock(code: string, language: string): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(code) + 1));
  const body = code.endsWith('\n') ? code : `${code}\n`;
  return `${fence}${language}\n${body}${fence}`;
}

// ----------------------------------------------------------------------------- rich text

function isCodeStyled(element: Record<string, unknown>): boolean {
  return record(element.style).code === true;
}

function emojiText(element: Record<string, unknown>): string {
  const points = text(element.unicode)
    .split('-')
    .map((hex) => Number.parseInt(hex, 16));
  const valid = points.every((point) => Number.isInteger(point) && point > 0 && point <= 0x10ffff);
  return valid ? String.fromCodePoint(...points) : `:${text(element.name)}:`;
}

/**
 * True when Slack turned something the person typed into a link by itself: the label is the URL
 * without the scheme Slack put in front. `README.md` and `main.rs` end in what Slack takes for a
 * top-level domain, so they arrive as links to `http://README.md` and `http://main.rs`.
 */
function isAutoLinked(url: string, label: string): boolean {
  const withoutScheme = url.replace(/^[a-z][a-z0-9+.-]*:(?:\/\/)?/i, '');
  // Compared without a final slash and without case: Slack may add the one and lower the other.
  const bare = (value: string): string => (value.endsWith('/') ? value.slice(0, -1) : value).toLowerCase();
  return label === url || bare(label) === bare(withoutScheme);
}

/** The target of a link as text: the address of a mail link, otherwise the URL. */
function linkTarget(url: string): string {
  return url.startsWith('mailto:') ? url.slice('mailto:'.length) : url;
}

/**
 * A link as the person meant it: its URL, unless the label is what was typed. That is the case for
 * a link Slack made by itself, and for every link inside code, where a label never hides a target.
 */
function linkText(element: Record<string, unknown>, inCode: boolean): string {
  const url = text(element.url);
  const label = id(element.text);
  if (label !== undefined && (inCode || isAutoLinked(url, label))) return label;
  return linkTarget(url);
}

function inlineText(element: Record<string, unknown>, inCode: boolean): string {
  switch (element.type) {
    case 'text':
      return text(element.text);
    case 'link':
      return linkText(element, inCode);
    case 'emoji':
      return emojiText(element);
    case 'user':
      return `<@${text(element.user_id)}>`;
    case 'channel':
      return `<#${text(element.channel_id)}>`;
    case 'usergroup':
      return `<!subteam^${text(element.usergroup_id)}>`;
    case 'broadcast':
      return `@${text(element.range)}`;
    case 'date':
      return text(element.fallback);
    case 'color':
      return text(element.value);
    default:
      return text(element.text);
  }
}

/**
 * The inline elements of a section as plain text. Neighbouring runs of inline code become one code
 * span. With `verbatim` (inside a preformatted section) nothing is wrapped.
 */
function inlineRun(elements: unknown, verbatim: boolean): string {
  let out = '';
  let pendingCode = '';
  for (const element of records(elements)) {
    const inCode = verbatim || isCodeStyled(element);
    const piece = inlineText(element, inCode);
    if (inCode && !verbatim) {
      pendingCode += piece;
      continue;
    }
    if (pendingCode !== '') out += codeSpan(pendingCode);
    pendingCode = '';
    out += piece;
  }
  return pendingCode === '' ? out : out + codeSpan(pendingCode);
}

function withoutFinalNewline(value: string): string {
  return value.endsWith('\n') ? value.slice(0, -1) : value;
}

function quoteLines(element: Record<string, unknown>): string {
  return withoutFinalNewline(inlineRun(element.elements, false))
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function listLines(element: Record<string, unknown>): string {
  const depth = typeof element.indent === 'number' && element.indent > 0 ? element.indent : 0;
  const indent = '  '.repeat(depth);
  return records(element.elements)
    .map((item) => `${indent}- ${inlineRun(item.elements, false).replaceAll('\n', `\n${indent}  `)}`)
    .join('\n');
}

/** One top-level element of a rich_text block: a paragraph, a list, a quote or a code block. */
function blockElementText(element: Record<string, unknown>): string {
  switch (element.type) {
    case 'rich_text_preformatted':
      return codeBlock(inlineRun(element.elements, true), text(element.language));
    case 'rich_text_quote':
      return quoteLines(element);
    case 'rich_text_list':
      return listLines(element);
    default:
      return inlineRun(element.elements, false);
  }
}

/** Join two pieces that each start on their own line, without doubling a break that is already there. */
function onNewLine(before: string, piece: string): string {
  if (before === '' || piece === '') return before + piece;
  return before.endsWith('\n') || piece.startsWith('\n') ? before + piece : `${before}\n${piece}`;
}

function richTextBlocks(message: SlackPayload): Record<string, unknown>[] {
  return records(message.blocks).filter((block) => block.type === 'rich_text');
}

function richTextBlockText(block: Record<string, unknown>): string {
  return records(block.elements).map(blockElementText).reduce(onNewLine, '');
}

/** The text of all rich_text blocks of a message; empty when it has none or they hold no text. */
function richText(message: SlackPayload): string {
  return richTextBlocks(message).map(richTextBlockText).reduce(onNewLine, '');
}

// ----------------------------------------------------------------------------- escaped text

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>' };

/** Slack control sequences: `<@U…>`, `<#C…|name>`, `<!here>`, `<https://…|label>`, `<mailto:…>`. */
const ANGLE_TOKEN = /<([^<>]+)>/g;

function specialText(name: string, label: string | undefined): string {
  if (name === 'here' || name === 'channel' || name === 'everyone') return `@${name}`;
  if (name.startsWith('subteam^')) return `<!${name}>`;
  if (name.startsWith('date^')) return label ?? '';
  return label ?? `<!${name}>`;
}

/** The plain text of one control sequence, or undefined when it is not one Slack produces. */
function angleTokenText(inner: string): string | undefined {
  const bar = inner.indexOf('|');
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const label = bar === -1 ? undefined : inner.slice(bar + 1);
  if (target.startsWith('@') || target.startsWith('#')) return `<${target}>`;
  if (target.startsWith('!')) return specialText(target.slice(1), label);
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  return label !== undefined && isAutoLinked(target, label) ? label : linkTarget(target);
}

/**
 * Undo the escaping of Slack's `text` field: unwrap links, normalise mentions to bare tokens and
 * decode the three entities. One pass over the entities, so `&amp;lt;` stays the literal `&lt;`.
 */
function unescapeText(escaped: string): string {
  return escaped
    .replace(ANGLE_TOKEN, (whole, inner: string) => angleTokenText(inner) ?? whole)
    .replace(/&(amp|lt|gt);/g, (_whole, name: string) => ENTITIES[name] ?? '');
}

// ----------------------------------------------------------------------------- public API

/**
 * The text a person typed, restored from a message.
 *
 * With `rich_text` blocks the text is rebuilt from them: text runs as they are, links as their URL,
 * inline code in backticks, preformatted sections as fenced code blocks, quotes as `> ` lines, list
 * items as `- ` lines, emoji as the character (or `:name:`), mentions as `<@USERID>` and
 * `<#CHANNELID>`, broadcasts as `@here` / `@channel`. Without blocks the `text` field is unescaped
 * and its links are unwrapped the same way. A link Slack made out of typed text, such as
 * `README.md`, comes back as that text. When the blocks hold no text at all, the `text` field is
 * used, so a message never loses its words to a block shape this decoder does not know.
 *
 * `message` is the message object itself; for an edit that is `event.message`. A mention token in
 * the result can also be literal text the person typed, so use `mentionsOf` to learn who was
 * mentioned.
 */
export function decodeText(message: SlackPayload): string {
  const rebuilt = richText(message);
  return rebuilt === '' ? unescapeText(text(message.text)) : rebuilt;
}

/**
 * How deep mentions are looked for below a rich_text block. Slack nests three levels (a list, its
 * items, their inline elements); the bound keeps a malformed payload from exhausting the stack.
 */
const MENTION_DEPTH = 8;

function mentionedIn(node: Record<string, unknown>, depth: number): string[] {
  if (node.type === 'user') return [id(node.user_id)].filter((user) => user !== undefined);
  if (depth >= MENTION_DEPTH) return [];
  return records(node.elements).flatMap((child) => mentionedIn(child, depth + 1));
}

/**
 * User ids mentioned in a message, each once, in the order they first appear. Taken from the
 * `rich_text` elements when `decodeText` reads the text from them, otherwise from `<@USERID>`
 * tokens in `text`, so the mentions always belong to the decoded text.
 */
export function mentionsOf(message: SlackPayload): string[] {
  const found =
    richText(message) !== ''
      ? richTextBlocks(message).flatMap((block) => mentionedIn(block, 0))
      : [...text(message.text).matchAll(/<@([A-Z0-9]+)(?:\|[^<>]*)?>/g)].map((match) => match[1] ?? '');
  return [...new Set(found)];
}

/**
 * What a message event says about the message it concerns. An edit and a deletion are events of
 * their own around that message: the timestamp of such an event, and every other field on its
 * outside, belongs to the event and says nothing about the message.
 */
type Subject = {
  /** The timestamp of the message; undefined when the event does not say which message it concerns. */
  ts: string | undefined;
  /**
   * The message as it was written: the event itself for a new message, the version before the
   * change for an edit or a deletion. It says who wrote the message and in which thread it stands.
   */
  written: SlackPayload;
  /** The message as it reads after the event; undefined after a deletion, which leaves nothing. */
  current: SlackPayload | undefined;
};

function subjectOf(event: SlackPayload): Subject {
  if (event.subtype === 'message_changed') {
    const current = record(event.message);
    const written = isRecord(event.previous_message) ? event.previous_message : current;
    return { ts: id(written.ts) ?? id(current.ts), written, current };
  }
  if (event.subtype === 'message_deleted') {
    const written = record(event.previous_message);
    return { ts: id(written.ts) ?? id(event.deleted_ts), written, current: undefined };
  }
  return { ts: id(event.ts), written: event, current: event };
}

/**
 * Normalise a `message` event for the core. Every message event is converted, whoever wrote it and
 * whatever its subtype: deciding what to ignore is the core's job.
 *
 * - `ref` names the message the event is about. For an edit (`message_changed`) and a deletion
 *   (`message_deleted`) that is the message that was changed or removed, never the event around it.
 * - `userId`, `botId` and `threadTs` say who wrote that message and in which thread it stands. For
 *   an edit and a deletion they are read from the version before the change (`previous_message`),
 *   which is the message the core may be holding. An edit that carries no earlier version is
 *   described by its new one; a deletion that carries none names no author.
 * - `text`, `mentions` and `hasFiles` are what the message holds after the event: those of the new
 *   version for an edit, nothing for a deletion.
 * - `botId` is the bot that posted the message: `bot_id`, else the id in `bot_profile`, else the
 *   `app_id` of a message that names an app but no bot.
 * - `threadTs` is set only for a reply: `thread_ts` present and different from the message's own ts.
 * - `teamId` is the workspace the event was delivered for; it is empty when the payload names none.
 *
 * Why the author of an edit is read from the earlier version: Slack is remembered to report the
 * deletion of a message that has replies as an edit whose new version is a placeholder written by
 * Slackbot. Read from the earlier version, such an event still names the person who wrote the
 * message. The real service was observed to send both versions with an edit (docs/probes.md). A
 * deletion of either kind was never observed; its shape here follows Slack's documentation.
 *
 * @param event The inner event of an `event_callback`.
 * @param envelope The `event_callback` body around it.
 * @returns undefined when the event names no channel, or does not say which message it concerns,
 *   so no message can be identified.
 */
export function toInboundMessage(event: SlackPayload, envelope: SlackPayload): InboundMessage | undefined {
  const { ts, written, current } = subjectOf(event);
  const channel = id(event.channel);
  if (channel === undefined || ts === undefined) return undefined;
  const message: InboundMessage = {
    kind: 'message',
    ref: { channel, ts },
    surface: event.channel_type === 'im' ? 'dm' : 'channel',
    teamId: id(envelope.team_id) ?? id(event.team) ?? '',
    text: current === undefined ? '' : decodeText(current),
    mentions: current === undefined ? [] : mentionsOf(current),
    hasFiles: current !== undefined && Array.isArray(current.files) && current.files.length > 0,
  };
  const threadTs = id(written.thread_ts);
  if (threadTs !== undefined && threadTs !== ts) message.threadTs = threadTs;
  const userId = id(written.user);
  if (userId !== undefined) message.userId = userId;
  // A message that names an app was posted through the API, also when a person's token was used
  // for it and no bot is named. It counts as authored by that app, so it is never taken for typed.
  const botId = id(written.bot_id) ?? id(record(written.bot_profile).id) ?? id(written.app_id);
  if (botId !== undefined) message.botId = botId;
  const subtype = id(event.subtype);
  if (subtype !== undefined) message.subtype = subtype;
  return message;
}

/**
 * Normalise a `block_actions` payload: a click on a button of a message.
 *
 * Only the first action is read; a button click carries exactly one. `teamId` and `appId` are empty
 * when the payload names none, which authorization treats as missing. `actionTs` is the
 * `action_ts` of that action, the time of the click as Slack stamps it; it is left out when the
 * action has none or it is not a non-empty string.
 *
 * @returns undefined when the payload has no action id or does not say which message was clicked.
 */
export function toInboundAction(body: SlackPayload): InboundAction | undefined {
  const first = records(body.actions)[0];
  const container = record(body.container);
  const message = record(body.message);
  const user = record(body.user);
  const actionId = id(first?.action_id);
  const channel = id(container.channel_id) ?? id(record(body.channel).id);
  const ts = id(container.message_ts) ?? id(message.ts);
  if (first === undefined || actionId === undefined || channel === undefined || ts === undefined) {
    return undefined;
  }
  const action: InboundAction = {
    kind: 'action',
    teamId: id(record(body.team).id) ?? id(user.team_id) ?? '',
    appId: id(body.api_app_id) ?? '',
    on: { channel, ts },
    actionId,
    value: text(first.value),
  };
  const userId = id(user.id);
  if (userId !== undefined) action.userId = userId;
  const threadTs = id(container.thread_ts) ?? id(message.thread_ts);
  if (threadTs !== undefined) action.threadTs = threadTs;
  const actionTs = id(first.action_ts);
  if (actionTs !== undefined) action.actionTs = actionTs;
  return action;
}
