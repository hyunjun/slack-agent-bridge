/**
 * Pure conversions from what the bridge sends to what Discord's HTTP API takes.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * Each function is handed what the adapter knows (`Sender`) and one thing to send. It answers
 * with a request, which is where the thing goes and what the request holds, or with a refusal
 * and its reason. Nothing is cut to make it fit: what does not fit is refused. No function
 * throws, whatever it is handed, and none changes what it is handed. A message and a file are
 * read once, so that what is judged is what is sent. No I/O and no state.
 *
 * # The four requests
 *
 * | the bridge (`ChatPort`) | function        | the call of `discord-rest.ts` it is for        |
 * | ----------------------- | --------------- | ---------------------------------------------- |
 * | posts a message         | `postRequest`   | `createMessage(channelId, body)`               |
 * | replaces a message      | `updateRequest` | `editMessage(channelId, messageId, body)`      |
 * | reacts to a message     | `reactRequest`  | `addReaction(channelId, messageId, emoji)`     |
 * | shares text as a file   | `uploadRequest` | `createMessage(channelId, body, { file })`     |
 *
 * `createBody` and `editBody` build the body of a message alone, and `bodyProblem` judges one.
 *
 * # Where a request goes
 *
 * A place is read by `discord-place.ts`, and by nothing here. A post that names no thread goes
 * to the machine channel. A post into a thread goes to the channel that has the id of the
 * thread, and the request says which thread that is, so that the posted message can be named
 * below it. An edit and a reaction go to the message where the place module finds it: in the
 * machine channel, or in the thread, which is the channel of the request then.
 *
 * A thread is named by its id, and nothing here knows where the channel with that id hangs.
 * It is a thread below the machine channel for every place this adapter has handed to the
 * bridge: the thread of a message at the top has the id of that message (documented:
 * resources/channel, Start Thread from Message), and a message in a thread is handed on only
 * from a thread that hangs there (`discord-text.ts`). A request is not held to that here.
 * Whoever sends one is: a request for another channel than the machine channel goes only into
 * a channel the adapter has learned to be a thread below it, or has started itself from the
 * message of that id in the machine channel.
 *
 * # What is refused, and in which order
 *
 * Everything is refused before any request, as the Slack adapter refuses (`slack.ts`), and the
 * place first:
 *
 * 1. A place that is not named as the machine channel, as a thread below it or as a message of
 *    one of them.
 * 2. A message the chat profile of Discord has no room for (`outgoingProblem` of `core/cards.ts`
 *    with its limits), a file that cannot be shared (`fileProblem`), and a reaction the bridge
 *    does not use. A button that asks for confirmation is refused here: Discord has no such
 *    dialog, the three sizes of a dialog are 0 in its chat profile, and no dialog fits them.
 * 3. A card that cannot be laid out (see below).
 * 4. A body that is outside Discord's own sizes (`bodyProblem`): content of 2,000 characters,
 *    counted as `String.length` counts, five rows of five buttons, a `custom_id` of 100 and a
 *    label of 80 characters, and a message with nothing in it.
 *
 * A reason of this file is a fixed sentence with numbers in it: it repeats no text of the
 * message, of the file or of the place.
 *
 * # A message
 *
 * A Markdown message is sent as `content`, as it is.
 *
 * A card is `content` and rows of buttons, and its fallback is not sent:
 *
 * - The header, in bold on a line of its own. It is plain text, so it is written as the chat
 *   profile of Discord writes inert text (`card.inert`), inside its bold (`card.bold`): the one
 *   recipe for what keeps a sign literal stands there. White space around the header is not
 *   written, and a header that holds a line break is refused: it would not be one line.
 * - The lines, each on a line of its own, as they are.
 * - The code, between two lines of three backticks. recalled, to be measured (T3a): what
 *   stands there is shown as it is typed, without the line breaks at its two ends; and the
 *   first line of the code is not read as the name of a language, because it does not stand on
 *   the line of the fence.
 * - A header, a line and a code that hold nothing but white space are left out.
 * - The buttons, in rows of five. A button is its label, as it is, its style (primary, danger,
 *   or the neutral one) and a `custom_id` that `packCustomId` of `discord-text.ts` writes from
 *   its action id and its value. The inbound conversion reads a click back with
 *   `unpackCustomId` there; this file knows nothing of the format, and refuses a button that
 *   function cannot write.
 *
 * What is not well-formed Unicode goes out as U+FFFD, in the content and in a label, so that a
 * body is the text that leaves.
 *
 * # The code of a card stays code
 *
 * The core hands `code` over as raw text and leaves it to the adapter that nothing in it is
 * read as markup (`Card.code`). A run of three backticks in the code would end the fence, and
 * the chat profile lets none reach it. The lines above the fence are the other way out.
 * recalled, to be measured, and no question of the trial asks it: Discord reads a message as one
 * text from left to right, and a sign that opens something in one line finds its partner on a
 * line below, inside the fence too. What stands between the two is then no code, and can be
 * hidden or drawn as a link. So a card that has code is laid out only when no line above the
 * code leaves anything open. A line is read as the writers of the chat profile write one:
 *
 * - a backslash and the character behind it open nothing;
 * - a backtick stands alone, and the next backtick of the line, alone as well, closes its
 *   inline code, in which nothing is read;
 * - asterisks stand in twos: a pair opens bold and the next pair closes it, in the same line;
 * - no underscore, tilde, bar, opening square bracket or opening angle bracket stands without a
 *   backslash, in bold or outside it, and no backtick stands in bold. The one exception is the
 *   mention of a user at the start of a line, alone on it or with a space behind it, as the
 *   renderer writes the owner's.
 *
 * Any other card with code is refused. A card without code has nothing to keep closed, and its
 * lines go out whatever they hold.
 *
 * # Who is notified
 *
 * documented: resources/message (Allowed Mentions Object, Edit Message): a message without
 * `allowed_mentions` notifies every user and every role its text names, and everyone; an edit
 * without it is read by those defaults again, whatever the message was created with; and a
 * listed id notifies only when its mention stands in the text.
 *
 * Every body carries `allowed_mentions` with an empty `parse` list, so nothing in a text
 * notifies anybody by itself. One user is ever listed beside it, the configured owner, and only
 * in a message that begins with the mention of the owner as the bridge writes it
 * (`core/renderer.ts`: `mentionPrefix` in front of Markdown, `withMention` on a card):
 *
 * - Markdown that begins with the mention and a blank line;
 * - a card whose first line is the mention, or begins with the mention and a space.
 *
 * A mention anywhere else, in code, in another form or of another id lists nobody, and neither
 * does any message while the configured owner is not shaped like a user id of the chat profile,
 * which is the shape of an id of Discord (`isDiscordId` of `discord-place.ts`). A message with
 * a file has no text, and lists nobody.
 *
 * Listing the owner is what this file does; whether Discord then notifies the owner is
 * Discord's. recalled, to be measured (U2b): Discord takes no token that stands in code for a
 * mention. No page says what it takes for code when it looks for one, and no question of the
 * trial asks what a backslash in front of a backtick does there. The mention of a card stands
 * on the line below its header, and a backtick of the header is written behind a backslash.
 * Were that backtick read as the start of code all the same, the next backtick of the card
 * would end the code, the mention would stand inside it, and the owner would not be notified.
 * The renderer writes a header without any sign (`card.plain`), and Markdown begins with its
 * mention, so no message of the bridge depends on how that is read: only a card that somebody
 * else built with a backtick in its header does.
 *
 * # Flags
 *
 * documented: resources/message (Message Flags, Create Message, Edit Message).
 *
 * - SUPPRESS_EMBEDS is set on every body, so that Discord shows no preview of an address an
 *   agent wrote. recalled, to be measured (T3c): that it then does not fetch the address either.
 * - SUPPRESS_NOTIFICATIONS is set on a new message when the caller asks for it (`silent`) and
 *   the message lists nobody. Whether a message without a mention should be silent is a
 *   question of the trial (T2), so a caller that says nothing gets none that is. An edit never
 *   carries the flag: of the two, an edit sets and clears SUPPRESS_EMBEDS only, and a change of
 *   another flag is ignored without an error.
 *
 * # An edit
 *
 * An edit sends the whole message again: `content`, `components` (an empty list when the new
 * message has no button), `allowed_mentions` and the flag. So no button of the message that is
 * replaced stays behind, and the new text is read by this request and never by Discord's
 * defaults.
 *
 * # A reaction
 *
 * The bridge names a reaction, with or without colons (`ChatPort.react`), and Discord wants
 * the character. documented: resources/message (Create Reaction): the emoji stands in the
 * address of the request, which the REST client encodes. recalled, to be measured (T1, U3): a
 * standard emoji is named there by its character, and a name is answered with 10014. The
 * names the bridge uses have their character in `REACTIONS`; any other name is refused.
 *
 * # A file
 *
 * documented: reference (Uploading Files), resources/message (Attachment Request Structure): a
 * file is the part `files[n]` of a multipart request, beside the part that holds the JSON of
 * the message, and the JSON lists it in `attachments` under the id `n`, with its name and its
 * title. Text is shared as the one file of a new message that has no text. `uploadRequest`
 * answers with the two parts: the body, which lists the file under the id 0, and the file as
 * the REST client takes it and sends it, as `files[0]`. A title that is blank is not sent.
 */

import { fileProblem, outgoingProblem } from '../core/cards.ts';
import { discordProfile } from '../core/profile-discord.ts';
import type { Button, Card, MessageRef, Outgoing } from '../core/types.ts';
import type { PostTarget } from '../ports.ts';
import { findMessage, findTarget } from './discord-place.ts';
import type { RestFile } from './discord-rest-shape.ts';
import { CUSTOM_ID_LENGTH, packCustomId } from './discord-text.ts';

// ----------------------------------------------------------------------------- numbers of the protocol

/**
 * documented: resources/message (Create Message, Edit Message): "Message contents (up to 2000
 * characters)".
 * recalled, to be measured (U1): that Discord counts no more characters than `String.length`.
 */
const CONTENT_LENGTH = 2000;

/** documented: components/reference (Legacy Message Component Behavior): up to 5 action rows at the top of a message. */
const ROWS = 5;

/** documented: components/reference (Action Row): a row holds up to 5 buttons. */
const ROW_BUTTONS = 5;

/** documented: components/reference (Button): the text on a button has at most 80 characters. */
const LABEL_LENGTH = 80;

/** documented: components/reference (Component Types): an action row and a button. */
const ACTION_ROW = 1;
const BUTTON = 2;

/** documented: components/reference (Button Styles): Primary, Secondary and Danger. */
const STYLE = { primary: 1, neutral: 2, danger: 4 } as const;

/** documented: resources/message (Message Flags). */
const SUPPRESS_EMBEDS = 1 << 2;
const SUPPRESS_NOTIFICATIONS = 1 << 12;

/** What opens and closes the block of code a card carries. */
const FENCE = '```';

/**
 * The reactions of the bridge, by the name the bridge gives each, and the character Discord
 * takes for it: the receipt of a message (`RECEIPT_EMOJI` of `core/bridge.ts`) and the mark of
 * a pairing (`PAIRING_REACTION` of `init.ts`).
 */
const REACTIONS: ReadonlyMap<string, string> = new Map([
  ['eyes', '\u{1F440}'],
  ['white_check_mark', '\u2705'],
]);

// ----------------------------------------------------------------------------- what goes in and out

/** What the adapter knows when it sends. */
export type Sender = {
  /** The machine channel: the one text channel of this machine. */
  channelId: string;
  /** The configured owner: the one user a message may ever notify. */
  ownerUserId: string;
};

/** What a caller says of a new message beside what it holds. */
export type CreateOptions = {
  /**
   * Send a message that lists nobody to notify without the sound and the banner of a new
   * message. Off unless it is `true`; a message that lists the owner is never silent.
   */
  silent?: boolean;
};

/** documented: components/reference (Button): a button that sends a click. */
export type ButtonComponent = { type: 2; style: 1 | 2 | 4; label: string; custom_id: string };

/** documented: components/reference (Action Row). */
export type ActionRow = { type: 1; components: ButtonComponent[] };

/**
 * The JSON body of a new message or of an edit, as `discord-rest.ts` sends it.
 * documented: resources/message (Create Message, Edit Message, Allowed Mentions Object,
 * Attachment Request Structure).
 */
export type Body = {
  /** Absent from a new message that has no text; the empty text in an edit to one. */
  content?: string;
  /** The rows of buttons. Absent from a new message without a button; always there in an edit. */
  components?: ActionRow[];
  /** Never without its empty `parse` list. `users` holds the configured owner, or is absent. */
  allowed_mentions: { parse: []; users?: [string] };
  flags: number;
  /** Only in a message with a file: the one file, under the id of its part. */
  attachments?: [{ id: 0; filename: string; title?: string }];
};

/** Why nothing is sent. */
export type Refusal = { ok: false; reason: string };

/** The body of a message. */
export type BuiltBody = { ok: true; body: Body };

/** A new message for the channel `channelId`, which is the thread `threadId` when that is there. */
export type PostRequest = { ok: true; channelId: string; threadId?: string; body: Body };

/** A change of the message `messageId` of the channel `channelId`. */
export type UpdateRequest = { ok: true; channelId: string; messageId: string; body: Body };

/** The bot's reaction to the message `messageId` of the channel `channelId`: the character itself. */
export type ReactRequest = { ok: true; channelId: string; messageId: string; emoji: string };

/** A new message with one file beside it, for the channel `channelId`. */
export type UploadRequest = { ok: true; channelId: string; threadId?: string; body: Body; file: RestFile };

// ----------------------------------------------------------------------------- refusing

const NO_PLACE = 'the place is outside the machine channel and its threads';
const NO_REACTION = 'the reaction is none the bridge uses';
const UNREADABLE = 'the request cannot be built from what it was handed';

/** Says inside this file why something is not sent. It never leaves the file. */
class Unfit extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super('nothing is sent');
    this.reason = reason;
  }
}

function unfit(reason: string): never {
  throw new Unfit(reason);
}

/**
 * The reason an error of this file gives, and the one fixed sentence for whatever else was
 * thrown. What a field of a message throws need not be an error at all, and asking it what it
 * is can throw once more.
 */
function reasonGivenBy(thrown: unknown): string {
  try {
    return thrown instanceof Unfit ? thrown.reason : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

/**
 * What building a request comes to, also when it fails: what is unfit is refused for its
 * reason, and whatever else is thrown is refused in one fixed sentence.
 */
function guarded<Request>(build: () => Request): Request | Refusal {
  try {
    return build();
  } catch (thrown) {
    return { ok: false, reason: reasonGivenBy(thrown) };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ----------------------------------------------------------------------------- the lines above the code

/** A line break of any kind. */
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * The mention of a user at the start of a line, alone on the line or with a space behind it:
 * the one token a line of the bridge holds without a backslash.
 */
const LEADING_MENTION = /^<@(\d+)>(?= |$)/;

/** The signs that a later one of their kind closes, beside the backtick and the asterisk. */
const PAIRED: ReadonlySet<string> = new Set(['_', '~', '|', '[', '<']);

/** What a line holds above the code that keeps the card from being laid out. */
const LEFT_OPEN = {
  code: 'holds a backtick above the code that does not open or close inline code',
  bold: 'holds asterisks above the code that do not open and close bold',
  sign: 'holds a sign above the code that a later one could close',
} as const;

/**
 * Where the inline code that the backtick at `at` opens is closed, or -1 when that backtick
 * opens none: it does not stand alone, the line has no other, or the next one does not stand
 * alone.
 */
function closingBacktick(line: string, at: number): number {
  if (line.charAt(at + 1) === '`') return -1;
  const close = line.indexOf('`', at + 1);
  return close === -1 || line.charAt(close + 1) === '`' ? -1 : close;
}

/**
 * What a line leaves open for the lines below it, or undefined when it leaves nothing open; see
 * "The code of a card stays code" at the top of this file for how a line is read.
 */
function leftOpen(line: string): string | undefined {
  const mention = LEADING_MENTION.exec(line);
  let at = mention !== null && discordProfile.mention.isUserId(mention[1] ?? '') ? mention[0].length : 0;
  let bold = false;
  while (at < line.length) {
    const char = line.charAt(at);
    if (char === '\\') {
      at += 2;
    } else if (char === '`') {
      if (bold) return LEFT_OPEN.sign;
      const close = closingBacktick(line, at);
      if (close === -1) return LEFT_OPEN.code;
      at = close + 1;
    } else if (char === '*') {
      if (line.charAt(at + 1) !== '*' || line.charAt(at + 2) === '*') return LEFT_OPEN.bold;
      bold = !bold;
      at += 2;
    } else if (PAIRED.has(char)) {
      return LEFT_OPEN.sign;
    } else {
      at += 1;
    }
  }
  return bold ? LEFT_OPEN.bold : undefined;
}

// ----------------------------------------------------------------------------- laying a message out

/** A message as Discord shows it: its text, and its rows of buttons. */
type Laid = { content: string; rows: ActionRow[] };

/** The text of a card: the header in bold, the lines, and the code between two fences. */
function contentOf(card: Card): string {
  const parts: string[] = [];
  const header = card.header?.trim() ?? '';
  if (header !== '') {
    if (LINE_BREAK.test(header)) unfit('card header holds a line break');
    parts.push(discordProfile.card.bold(discordProfile.card.inert(header)));
  }
  const code = card.code !== undefined && card.code.trim() !== '' ? card.code : undefined;
  for (const [index, line] of card.lines.entries()) {
    if (line.trim() === '') continue;
    const open = code === undefined ? undefined : leftOpen(line);
    if (open !== undefined) unfit(`card line ${index + 1} ${open}`);
    parts.push(line);
  }
  if (code !== undefined) parts.push(`${FENCE}\n${code}\n${FENCE}`);
  return parts.join('\n');
}

function styleOf(button: Button): ButtonComponent['style'] {
  if (button.style === 'primary') return STYLE.primary;
  return button.style === 'danger' ? STYLE.danger : STYLE.neutral;
}

/** The buttons of a card in rows of five, in their order. */
function rowsOf(buttons: readonly Button[]): ActionRow[] {
  const components = buttons.map((button, index): ButtonComponent => {
    const customId = packCustomId(button.actionId, button.value);
    if (customId === undefined) return unfit(`button ${index + 1} cannot be written as a custom_id`);
    return { type: BUTTON, style: styleOf(button), label: button.label.toWellFormed(), custom_id: customId };
  });
  const rows: ActionRow[] = [];
  for (let from = 0; from < components.length; from += ROW_BUTTONS) {
    rows.push({ type: ACTION_ROW, components: components.slice(from, from + ROW_BUTTONS) });
  }
  return rows;
}

/** A message the chat profile has room for, laid out. */
function laidOut(message: Outgoing): Laid {
  if (message.kind === 'markdown') return { content: message.text.toWellFormed(), rows: [] };
  const { card } = message;
  return { content: contentOf(card).toWellFormed(), rows: rowsOf(card.buttons ?? []) };
}

// ----------------------------------------------------------------------------- who is notified

/**
 * The configured owner when `message` begins with the mention of the owner as the bridge writes
 * it, and undefined for every other message; see "Who is notified" at the top of this file.
 */
function ownerLed(message: Outgoing, ownerUserId: string): string | undefined {
  const { isUserId, write } = discordProfile.mention;
  if (!isUserId(ownerUserId)) return undefined;
  const mention = write(ownerUserId);
  if (message.kind === 'markdown') {
    return message.text.startsWith(`${mention}\n\n`) ? ownerUserId : undefined;
  }
  const [first] = message.card.lines;
  return first === mention || first?.startsWith(`${mention} `) === true ? ownerUserId : undefined;
}

// ----------------------------------------------------------------------------- a body

/**
 * How a body is built: `whole` for an edit, which says of every part of the message what it
 * is now, and `silent` for a new message that is to make no sound when it lists nobody.
 */
type Build = { whole: boolean; silent: boolean };

/** An edit: the whole message, and never silent. */
const EDIT: Build = { whole: true, silent: false };

/** A new message, silent when the caller says so. */
function creation(options: CreateOptions | undefined): Build {
  return { whole: false, silent: options?.silent === true };
}

/** What every body carries: who may be notified, and the flags. */
function carried(listed: string | undefined, silent: boolean): Pick<Body, 'allowed_mentions' | 'flags'> {
  return {
    allowed_mentions: listed === undefined ? { parse: [] } : { parse: [], users: [listed] },
    flags: silent && listed === undefined ? SUPPRESS_EMBEDS | SUPPRESS_NOTIFICATIONS : SUPPRESS_EMBEDS,
  };
}

/**
 * A copy of what a caller handed over, read once: what is judged is then what is sent, also
 * when a field answers differently each time it is read. What cannot be copied is refused, for
 * the reason its judge gives where the judge has one.
 */
function readOnce<Given>(given: Given, problemOf: (given: Given) => string | undefined): Given {
  try {
    return structuredClone(given);
  } catch {
    return unfit(problemOf(given) ?? UNREADABLE);
  }
}

/** The body of a message, held to the chat profile before it is laid out and to Discord's own sizes after. */
function messageBody(given: Outgoing, ownerUserId: string, { whole, silent }: Build): Body {
  const fits = (message: Outgoing): string | undefined => outgoingProblem(message, discordProfile.limits);
  const message = readOnce(given, fits);
  const problem = fits(message);
  if (problem !== undefined) unfit(problem);
  const { content, rows } = laidOut(message);
  const body: Body = {
    ...(whole || content !== '' ? { content } : {}),
    ...(whole || rows.length > 0 ? { components: rows } : {}),
    ...carried(ownerLed(message, ownerUserId), silent),
  };
  const own = bodyProblem(body);
  if (own !== undefined) unfit(own);
  return body;
}

/** What keeps one button of a body from being a button of Discord. */
function problemOfButton(what: string, button: unknown, seen: Set<string>): string | undefined {
  if (!isRecord(button)) return `${what} is not an object`;
  const { custom_id: customId, label } = button;
  if (typeof customId !== 'string' || customId === '') return `${what} has no custom_id`;
  if (customId.length > CUSTOM_ID_LENGTH) {
    return `${what} custom_id has ${customId.length} characters (limit ${CUSTOM_ID_LENGTH})`;
  }
  if (seen.has(customId)) return `${what} repeats the custom_id of an earlier button`;
  seen.add(customId);
  if (label === undefined) return undefined;
  if (typeof label !== 'string') return `${what} label is not text`;
  return label.length > LABEL_LENGTH
    ? `${what} label has ${label.length} characters (limit ${LABEL_LENGTH})`
    : undefined;
}

function problemOfBody(body: unknown): string | undefined {
  if (!isRecord(body)) return 'body is not an object';
  const { content, components, attachments } = body;
  if (content !== undefined && typeof content !== 'string') return 'content is not text';
  if (content !== undefined && content.length > CONTENT_LENGTH) {
    return `content has ${content.length} characters (limit ${CONTENT_LENGTH})`;
  }
  const rows: unknown = components ?? [];
  if (!Array.isArray(rows)) return 'components are not a list';
  if (rows.length > ROWS) return `message has ${rows.length} rows of buttons (limit ${ROWS})`;
  const seen = new Set<string>();
  let number = 0;
  for (const [index, row] of rows.entries()) {
    const buttons: unknown = isRecord(row) ? row.components : undefined;
    if (!Array.isArray(buttons) || buttons.length === 0) return `row ${index + 1} holds no button`;
    if (buttons.length > ROW_BUTTONS) {
      return `row ${index + 1} has ${buttons.length} buttons (limit ${ROW_BUTTONS})`;
    }
    for (const button of buttons) {
      number += 1;
      const problem = problemOfButton(`button ${number}`, button, seen);
      if (problem !== undefined) return problem;
    }
  }
  const files = Array.isArray(attachments) ? attachments.length : 0;
  const empty = (content ?? '').trim() === '' && rows.length === 0 && files === 0;
  return empty ? 'message is empty: it has no text, no button and no file' : undefined;
}

// ----------------------------------------------------------------------------- public API

/**
 * What keeps a body from being a message of Discord by Discord's own sizes, or undefined when
 * nothing does.
 *
 * `content`, when it is there, is text of at most 2,000 characters, counted as `String.length`
 * counts. `components`, when they are there, are a list of at most five rows; a row holds one
 * to five buttons; a button has a `custom_id` of 1 to 100 characters that no earlier button of
 * the message has, and its label, when it has one, is text of at most 80 characters. A body
 * whose content is blank and that has no button and lists no file is an empty message.
 *
 * documented: resources/message (Create Message): the size of the content, and that a message
 * needs content, a component or a file; components/reference (Legacy Message Component
 * Behavior, Action Row, Button, Custom ID): the rows, the buttons, the label and the
 * `custom_id`, which is "unique per component".
 *
 * The same body always gets the same answer. When several things are wrong, the first in this
 * order is reported: the content, the number of rows, then the rows from the first to the
 * last, each with its buttons in their order (for one button its `custom_id`, then its label),
 * and last whether the message is empty. A button is counted through the rows: the first
 * button of the second row is the sixth when the first row is full.
 *
 * Never throws, whatever it is handed: a body whose fields cannot even be read is a problem too.
 */
export function bodyProblem(body: unknown): string | undefined {
  try {
    return problemOfBody(body);
  } catch {
    return 'body cannot be read';
  }
}

/**
 * The body of a new message, or why there is none: the message is one the chat profile of
 * Discord has no room for, a card that cannot be laid out, or a body outside Discord's own
 * sizes. See the top of this file for the layout, for who is listed and for the flags.
 *
 * @param ownerUserId The configured owner. Listed only in a message that begins with the
 *   bridge's own mention of that user; what is not shaped like a user id is never listed.
 */
export function createBody(
  message: Outgoing,
  ownerUserId: string,
  options?: CreateOptions,
): BuiltBody | Refusal {
  return guarded(() => ({ ok: true, body: messageBody(message, ownerUserId, creation(options)) }));
}

/**
 * The body of an edit, or why there is none. It is the whole message: the content, the
 * components (an empty list when the message has no button), who is listed, and the flag
 * against previews. An edit is refused for what a new message is refused for.
 */
export function editBody(message: Outgoing, ownerUserId: string): BuiltBody | Refusal {
  return guarded(() => ({ ok: true, body: messageBody(message, ownerUserId, EDIT) }));
}

/**
 * The character Discord takes for a reaction the bridge names, with or without colons, or
 * undefined for a name the bridge does not use.
 */
export function reactionCharacter(name: string): string | undefined {
  return typeof name === 'string' ? REACTIONS.get(name.replace(/^:|:$/g, '')) : undefined;
}

/** The channel a post or a file goes to, and the thread that channel is when it is one. */
function addressOf(sender: Sender, to: PostTarget): { channelId: string; threadId?: string } {
  const target = findTarget(sender.channelId, to) ?? unfit(NO_PLACE);
  return target.threadId === undefined
    ? { channelId: target.channelId }
    : { channelId: target.channelId, threadId: target.threadId };
}

/**
 * A new message at the top of the machine channel, or in a thread below it.
 *
 * Refused, the place first: a place that is neither, then whatever `createBody` refuses.
 * The message Discord answers with is named by `nameMessage` of `discord-place.ts`, with the
 * `threadId` of the request.
 */
export function postRequest(
  sender: Sender,
  to: PostTarget,
  message: Outgoing,
  options?: CreateOptions,
): PostRequest | Refusal {
  return guarded(() => {
    const address = addressOf(sender, to);
    return { ok: true, ...address, body: messageBody(message, sender.ownerUserId, creation(options)) };
  });
}

/**
 * A change of a message at the top of the machine channel, or in a thread below it.
 *
 * Refused, the place first: a place that names no such message, then whatever `editBody`
 * refuses.
 */
export function updateRequest(sender: Sender, ref: MessageRef, message: Outgoing): UpdateRequest | Refusal {
  return guarded(() => {
    const { channelId, messageId } = findMessage(sender.channelId, ref) ?? unfit(NO_PLACE);
    return { ok: true, channelId, messageId, body: messageBody(message, sender.ownerUserId, EDIT) };
  });
}

/**
 * The bot's reaction to a message at the top of the machine channel, or in a thread below it.
 *
 * Refused, the place first: a place that names no such message, then a name that is no
 * reaction of the bridge.
 *
 * @param emoji The name of a reaction, as the bridge names one (`ChatPort.react`).
 */
export function reactRequest(sender: Sender, ref: MessageRef, emoji: string): ReactRequest | Refusal {
  return guarded(() => {
    const { channelId, messageId } = findMessage(sender.channelId, ref) ?? unfit(NO_PLACE);
    return { ok: true, channelId, messageId, emoji: reactionCharacter(emoji) ?? unfit(NO_REACTION) };
  });
}

/**
 * Text as a file of a new message at the top of the machine channel, or in a thread below it:
 * the body, and beside it the file as `createMessage` of `discord-rest.ts` takes it.
 *
 * Refused, the place first: a place that is neither, then a file that cannot be shared, for
 * the reason `fileProblem` gives under the limits of Discord's chat profile.
 */
export function uploadRequest(
  sender: Sender,
  to: PostTarget,
  file: { name: string; content: string; title?: string },
  options?: CreateOptions,
): UploadRequest | Refusal {
  return guarded(() => {
    const address = addressOf(sender, to);
    const shares = (given: typeof file): string | undefined => fileProblem(given, discordProfile.limits);
    const held = readOnce(file, shares);
    const problem = shares(held);
    if (problem !== undefined) unfit(problem);
    const { name, content, title } = held;
    const filename = name.toWellFormed();
    const body: Body = {
      ...carried(undefined, creation(options).silent),
      attachments: [
        title === undefined || title.trim() === ''
          ? { id: 0, filename }
          : { id: 0, filename, title: title.toWellFormed() },
      ],
    };
    return { ok: true, ...address, body, file: { name: filename, data: content.toWellFormed() } };
  });
}
