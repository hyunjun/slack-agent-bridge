/**
 * Pure conversions from Slack payloads to the bridge's inbound types.
 *
 * Payloads arrive as untyped JSON, so every field is checked before it is used and nothing here
 * throws on a malformed payload, whatever kind of value a field holds. What a payload can do by
 * its size alone is not bounded: one of many megabytes, whose decoded text fits into no string,
 * makes `decodeText` and `mentionsOf` throw. `toInboundMessage` and `toInboundAction` never
 * throw: an event that cannot be converted is no event (undefined), so that it is dropped and
 * acknowledged instead of coming again. No I/O and no SDK types.
 *
 * Reading fails closed. A place is a key of a payload that says what kind of event it is, who
 * wrote a message or clicked a button, or which message, thread, workspace or app an event
 * concerns.
 *
 * - A place is absent only when the payload does not hold the key, or holds `undefined` there.
 *   Whatever else it holds is there, and `null` is such a value.
 * - A place that is there and holds no non-empty string cannot be read. It is never read as
 *   absent, and never passed over for a second place that says the same thing.
 * - An event with such a place counts as written by a bot, as an event of a kind that is not
 *   accepted, or as naming no user, workspace or app. When the place is the one that says which
 *   message the event concerns, or in which thread that message stands, the event is dropped.
 *
 * Whom a message addresses is read the same way: what may be a mention and cannot be read is
 * listed as a mention that names nobody readable, never left out (`mentionsOf`).
 *
 * Slack is not known to send such values. The payloads recorded from the real service hold `null`
 * only in fields that are not read here. A message that a person typed carries no `bot_id`,
 * `bot_profile` or `app_id` in them, and a `subtype` only when it shares a file.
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

/** The identifier a value is: a non-empty string. Anything else, an empty string included, is none. */
function id(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// ----------------------------------------------------------------------------- places

/**
 * What a normalised event holds where the payload holds something that cannot be read.
 *
 * - `InboundMessage.botId`: the payload marks the message as written by a bot or an app and does
 *   not name it readably. `botId` is present, which is what says that no person typed the
 *   message; its value is no bot id and no app id.
 * - `InboundMessage.subtype`: the payload holds a subtype that is no non-empty string. It is a
 *   subtype, and not one that a typed message carries.
 * - An entry of `InboundMessage.mentions`: a mention that names nobody readable, or a part of the
 *   message that may hold a mention and cannot be read. It is the id of no user, so it never
 *   names the bot of a bridge.
 *
 * The value is not empty, so no test for presence takes it for absent. Its parentheses stand in
 * no Slack id (capital letters and digits) and in no subtype (small letters and underscores), so
 * it equals no real one. A payload that holds this very text in such a place is read the same way.
 */
export const UNREADABLE = '(unreadable)';

/** Whether a payload holds a key: with any value but `undefined`, so also with `null`. */
function isThere(value: unknown): boolean {
  return value !== undefined;
}

/**
 * The first of several places that is there, or undefined when none is. The places say the same
 * thing in order of authority, and one that is there is never passed over, whatever it holds.
 */
function firstThere(...places: unknown[]): unknown {
  return places.find(isThere);
}

/**
 * What the object in a place holds under `key`; undefined when the place is absent. A place that
 * is there and holds no object holds nothing readable: every key of it reads as `null`.
 */
function inside(place: unknown, key: string): unknown {
  if (place === undefined) return undefined;
  return isRecord(place) ? place[key] : null;
}

/** Whether a place is there and no identifier can be read from it. */
function isUnreadable(place: unknown): boolean {
  return isThere(place) && id(place) === undefined;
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
  // One call for each code point: a single call cannot take as many as a payload can list.
  return valid ? points.map((point) => String.fromCodePoint(point)).join('') : `:${text(element.name)}:`;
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

/**
 * The deepest level a list is indented to. How deep Slack nests lists was not measured; a list
 * typed in its editor is remembered to stop after a handful of levels. The bound keeps a
 * malformed payload from asking for an indentation that fits into no string.
 */
const LIST_DEPTH = 20;

function listLines(element: Record<string, unknown>): string {
  const level = typeof element.indent === 'number' && element.indent > 0 ? element.indent : 0;
  const indent = '  '.repeat(Math.min(level, LIST_DEPTH));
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

/**
 * The users mentioned in a rich_text node and below it, in order. Whatever may be a mention, or
 * may hold one, and cannot be read is listed as `UNREADABLE`: a mention that names nobody
 * readable, a node that is no object, a node whose `type` cannot be read, `elements` that are no
 * list, and whatever is nested deeper than mentions are looked for. A node whose `type` is text
 * other than `user`, or that names no type, is no mention, whatever else it holds; what stands
 * below it is read.
 */
function mentionedIn(node: unknown, depth: number): string[] {
  if (!isRecord(node) || isUnreadable(node.type)) return [UNREADABLE];
  if (node.type === 'user') return [id(node.user_id) ?? UNREADABLE];
  const below = node.elements;
  if (below === undefined) return [];
  if (!Array.isArray(below)) return [UNREADABLE];
  if (depth >= MENTION_DEPTH) return below.length > 0 ? [UNREADABLE] : [];
  return below.flatMap((child) => mentionedIn(child, depth + 1));
}

/**
 * The users mentioned in the blocks of a message, in order. Only `rich_text` blocks are read, as
 * for the text. A block that is no object, or whose `type` cannot be read, may be such a block
 * and is listed as `UNREADABLE`.
 */
function mentionedInBlocks(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block) => {
    if (!isRecord(block) || isUnreadable(block.type)) return [UNREADABLE];
    return block.type === 'rich_text' ? mentionedIn(block, 0) : [];
  });
}

/** A user id as it stands in a mention token: capital letters and digits. */
const USER_ID = /^[A-Z0-9]+$/;

/**
 * The users that the mention tokens of an escaped text name, in order: `<@USERID>` and
 * `<@USERID|label>`. A token that holds no user id is a mention all the same and is listed as
 * `UNREADABLE`. So is a text that is there and is no text: it may hold a mention.
 */
function mentionedInText(escaped: unknown): string[] {
  if (escaped === undefined) return [];
  if (typeof escaped !== 'string') return [UNREADABLE];
  const found: string[] = [];
  for (const [, inner = ''] of escaped.matchAll(ANGLE_TOKEN)) {
    if (!inner.startsWith('@')) continue;
    const user = inner.slice(1).split('|', 1)[0] ?? '';
    found.push(USER_ID.test(user) ? user : UNREADABLE);
  }
  return found;
}

/**
 * User ids mentioned in a message, each once, in the order they first appear. Taken from the
 * `rich_text` blocks when `decodeText` reads the text from them, otherwise from `<@USERID>`
 * tokens in `text`, so the mentions always belong to the decoded text.
 *
 * A mention that names nobody readable is listed as `UNREADABLE` where it stands, and so is
 * every part of what the mentions are taken from that may hold a mention and cannot be read. The
 * first mention of a message says whom it addresses: were such a part left out, the next mention
 * would take its place, or the message would address nobody.
 */
export function mentionsOf(message: SlackPayload): string[] {
  const found = richText(message) !== '' ? mentionedInBlocks(message.blocks) : mentionedInText(message.text);
  return [...new Set(found)];
}

/**
 * What a message event says about the message it concerns. An edit and a deletion are events of
 * their own around that message: the timestamp of such an event, and every other field on its
 * outside, belongs to the event and says nothing about the message.
 */
type Subject = {
  /**
   * The timestamp of the message; undefined when the event does not say which message it
   * concerns, or says it in a place that cannot be read.
   */
  ts: string | undefined;
  /**
   * The message as it was written: the event itself for a new message, the version before the
   * change for an edit or a deletion. It says who wrote the message and in which thread it stands.
   */
  written: SlackPayload;
  /** The message as it reads after the event; undefined after a deletion, which leaves nothing. */
  current: SlackPayload | undefined;
};

/**
 * The message an event is about. The earlier version of an edit or a deletion is the first place
 * that names the message. When it is there and is no object, nothing can be read from it, its
 * timestamp included: the subject then has no timestamp, whatever the rest of the event says.
 */
function subjectOf(event: SlackPayload): Subject {
  if (event.subtype === 'message_changed') {
    const earlier = event.previous_message;
    const current = record(event.message);
    const written = isThere(earlier) ? record(earlier) : current;
    return { ts: id(firstThere(inside(earlier, 'ts'), current.ts)), written, current };
  }
  if (event.subtype === 'message_deleted') {
    const earlier = event.previous_message;
    const ts = id(firstThere(inside(earlier, 'ts'), event.deleted_ts));
    return { ts, written: record(earlier), current: undefined };
  }
  return { ts: id(event.ts), written: event, current: event };
}

/**
 * The bot or app that wrote a message; undefined when the message names none, which is what a
 * message typed by a person looks like.
 *
 * `bot_id`, `bot_profile` and `app_id` each mark a message as posted by a bot or through the API.
 * The first of them that is there names the author: `bot_id` and `app_id` by their value,
 * `bot_profile` by its `id`. When no id can be read from that place, the author is `UNREADABLE`.
 * A message that names an app was posted through the API, also when a person's token was used
 * for it and no bot is named. It counts as written by that app, so it is never taken for typed.
 */
function botOf(written: SlackPayload): string | undefined {
  if (isThere(written.bot_id)) return id(written.bot_id) ?? UNREADABLE;
  if (isThere(written.bot_profile)) return id(inside(written.bot_profile, 'id')) ?? UNREADABLE;
  if (isThere(written.app_id)) return id(written.app_id) ?? UNREADABLE;
  return undefined;
}

/**
 * Normalise a `message` event for the core. Every message event that says which message it
 * concerns is converted, whoever wrote it and whatever its subtype: deciding what to ignore is
 * the core's job.
 *
 * - `ref` names the message the event is about. For an edit (`message_changed`) and a deletion
 *   (`message_deleted`) that is the message that was changed or removed, never the event around it.
 * - `userId`, `botId` and `threadTs` say who wrote that message and in which thread it stands. For
 *   an edit and a deletion they are read from the version before the change (`previous_message`),
 *   which is the message the core may be holding. An edit that carries no earlier version is
 *   described by its new one; a deletion that carries none names no author.
 * - `text`, `mentions` and `hasFiles` are what the message holds after the event: those of the new
 *   version for an edit, nothing for a deletion. Words and files that cannot be read are none.
 * - `subtype` is the subtype of the event. It is set whenever the event holds one: to
 *   `UNREADABLE` when what it holds is no non-empty string. Such an event is described as it
 *   stands, never as the edit or the deletion it may have been meant to be.
 * - `botId` is the bot or app that posted the message. It is set whenever the message holds
 *   `bot_id`, `bot_profile` or `app_id`: to the id in the first of them that is there, and to
 *   `UNREADABLE` when no id can be read from that one.
 * - `userId` is left out when the message names no user, or names one that cannot be read.
 * - `threadTs` is set only for a reply: `thread_ts` present and different from the message's own ts.
 * - `teamId` is the workspace the event was delivered for: the `team_id` of the envelope, or the
 *   `team` of the event when the envelope holds none. It is empty when neither is there, and
 *   when the first of them that is there cannot be read.
 * - `surface` is `dm` only for the `channel_type` `im`. Everything else is a channel, where a
 *   message has to address the bot to be acted on.
 *
 * Why the author of an edit is read from the earlier version: Slack is remembered to report the
 * deletion of a message that has replies as an edit whose new version is a placeholder written by
 * Slackbot. Read from the earlier version, such an event still names the person who wrote the
 * message. The real service was observed to send both versions with an edit (docs/probes.md). A
 * deletion of either kind was never observed; its shape here follows Slack's documentation.
 *
 * @param event The inner event of an `event_callback`.
 * @param envelope The `event_callback` body around it.
 * @returns undefined when the event does not say which message it concerns or where that message
 *   stands, so no message can be identified: it names no channel or no message, or the first
 *   place that is there for the channel, for the timestamp of the message or for its thread holds
 *   what cannot be read. An earlier version that is no object is such a place. Also undefined
 *   when the conversion fails for any other reason, such as a message too large to decode.
 */
export function toInboundMessage(event: SlackPayload, envelope: SlackPayload): InboundMessage | undefined {
  try {
    return readMessage(event, envelope);
  } catch {
    return undefined;
  }
}

function readMessage(event: SlackPayload, envelope: SlackPayload): InboundMessage | undefined {
  const { ts, written, current } = subjectOf(event);
  const channel = id(event.channel);
  if (channel === undefined || ts === undefined || isUnreadable(written.thread_ts)) return undefined;
  const message: InboundMessage = {
    kind: 'message',
    ref: { channel, ts },
    surface: event.channel_type === 'im' ? 'dm' : 'channel',
    teamId: id(firstThere(envelope.team_id, event.team)) ?? '',
    text: current === undefined ? '' : decodeText(current),
    mentions: current === undefined ? [] : mentionsOf(current),
    hasFiles: current !== undefined && Array.isArray(current.files) && current.files.length > 0,
  };
  const threadTs = id(written.thread_ts);
  if (threadTs !== undefined && threadTs !== ts) message.threadTs = threadTs;
  const userId = id(written.user);
  if (userId !== undefined) message.userId = userId;
  const botId = botOf(written);
  if (botId !== undefined) message.botId = botId;
  if (isThere(event.subtype)) message.subtype = id(event.subtype) ?? UNREADABLE;
  return message;
}

/**
 * The workspace a click was made in; empty when the payload names none that can be read.
 *
 * A `team` that is there names the workspace by its `id`, or nobody does. Only a click that holds
 * no `team` at all leaves the workspace to the `team_id` of the user. `null` is no such click:
 * Bolt documents it for an app that is installed for a whole organisation, which the manifest of
 * this app rules out. A click with `team: null` therefore names no workspace, and authorization
 * refuses it.
 */
function clickTeam(body: SlackPayload): string {
  const named = isThere(body.team) ? inside(body.team, 'id') : inside(body.user, 'team_id');
  return id(named) ?? '';
}

/**
 * Normalise a `block_actions` payload: a click on a button of a message.
 *
 * - Only the first entry of `actions` is read; a button click carries exactly one. `value` is
 *   empty when that action holds none, or one that is no text: an empty value names nothing.
 * - `on` and `threadTs` say which message was clicked and in which thread it stands. The
 *   `container` says so. What it does not hold is read from `channel` and `message`, which also
 *   say it all for a click without a container. `threadTs` is left out for a message that names
 *   no thread.
 * - `teamId` is the workspace the click was made in and `appId` the app it was delivered to. Both
 *   are empty, and `userId` is left out, when the payload names none or names it in a way that
 *   cannot be read. Authorization treats all three as missing.
 * - `actionTs` is the `action_ts` of the action, the time of the click as Slack stamps it. It is
 *   left out when the action has none or it is not a non-empty string.
 *
 * @returns undefined when the payload does not say what was clicked or where: the first entry of
 *   `actions` is no object or has no id, the payload names no conversation or no message, or the
 *   first place that is there for the conversation, for the message or for its thread holds what
 *   cannot be read. A `container`, a `channel` or a `message` that is no object is such a place
 *   for everything that would be read from it. Also undefined when the conversion fails for any
 *   other reason.
 */
export function toInboundAction(body: SlackPayload): InboundAction | undefined {
  try {
    return readAction(body);
  } catch {
    return undefined;
  }
}

function readAction(body: SlackPayload): InboundAction | undefined {
  const first: unknown = Array.isArray(body.actions) ? body.actions[0] : undefined;
  if (!isRecord(first)) return undefined;
  const actionId = id(first.action_id);
  const channel = id(firstThere(inside(body.container, 'channel_id'), inside(body.channel, 'id')));
  const ts = id(firstThere(inside(body.container, 'message_ts'), inside(body.message, 'ts')));
  const thread = firstThere(inside(body.container, 'thread_ts'), inside(body.message, 'thread_ts'));
  if (actionId === undefined || channel === undefined || ts === undefined || isUnreadable(thread)) {
    return undefined;
  }
  const action: InboundAction = {
    kind: 'action',
    teamId: clickTeam(body),
    appId: id(body.api_app_id) ?? '',
    on: { channel, ts },
    actionId,
    value: text(first.value),
  };
  const userId = id(inside(body.user, 'id'));
  if (userId !== undefined) action.userId = userId;
  const threadTs = id(thread);
  if (threadTs !== undefined) action.threadTs = threadTs;
  const actionTs = id(first.action_ts);
  if (actionTs !== undefined) action.actionTs = actionTs;
  return action;
}
