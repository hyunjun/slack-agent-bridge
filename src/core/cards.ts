/**
 * Whether a message fits into one chat message, and whether text can be shared as a file.
 *
 * The limits are those of a chat profile (`ChatLimits` in `profile.ts`), handed in by the caller;
 * a caller that names none is judged by Slack's, which is what every caller was judged by before
 * there was a chat profile. The renderer keeps to the limits of its chat profile, the chat
 * adapter refuses a message that breaks them before it sends anything, and the fake chat of the
 * tests refuses the same messages for the same reasons, so a message that passes in a test is
 * not turned away by the real service for its size.
 *
 * A message or a file is judged as it is at run time, not as its type promises: a field of the
 * wrong kind or a missing one is a problem like any other, and nothing here throws over it.
 *
 * Pure: no I/O, no state.
 */

import type { CardLimits, ChatLimits } from './profile.ts';
import { slackProfile } from './profile.ts';
import type { Button, Card, Outgoing } from './types.ts';

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/** Text of at most `limit` characters; may be empty. */
function lengthProblem(what: string, value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return `${what} is not text`;
  if (value.length > limit) return `${what} has ${value.length} characters (limit ${limit})`;
  return undefined;
}

/** Text the chat service refuses when it is empty. */
function requiredProblem(what: string, value: unknown, limit: number): string | undefined {
  return isBlank(value) ? `${what} is empty` : lengthProblem(what, value, limit);
}

function confirmProblem(
  what: string,
  confirm: NonNullable<Button['confirm']>,
  limits: CardLimits,
): string | undefined {
  if (typeof confirm !== 'object' || confirm === null) return `${what} confirm dialog is not an object`;
  return (
    requiredProblem(`${what} confirm title`, confirm.title, limits.confirmTitleLength) ??
    requiredProblem(`${what} confirm text`, confirm.text, limits.confirmTextLength) ??
    requiredProblem(`${what} confirm button`, confirm.confirm, limits.confirmButtonLength) ??
    requiredProblem(`${what} deny button`, confirm.deny, limits.confirmButtonLength)
  );
}

function buttonProblem(what: string, button: Button, limits: CardLimits): string | undefined {
  if (typeof button !== 'object' || button === null) return `${what} is not an object`;
  const problem =
    requiredProblem(`${what} actionId`, button.actionId, limits.actionIdLength) ??
    // The adapter shortens a long label, so only a missing one is a problem.
    (isBlank(button.label) ? `${what} label is empty` : undefined) ??
    lengthProblem(`${what} value`, button.value, limits.buttonValueLength);
  if (problem !== undefined) return problem;
  if (button.style !== undefined && button.style !== 'primary' && button.style !== 'danger') {
    return `${what} has an unknown style`;
  }
  return button.confirm === undefined ? undefined : confirmProblem(what, button.confirm, limits);
}

function buttonsProblem(buttons: readonly Button[], limits: CardLimits): string | undefined {
  if (!Array.isArray(buttons)) return 'card buttons are not a list';
  if (buttons.length > limits.buttons) {
    return `card has ${buttons.length} buttons (limit ${limits.buttons})`;
  }
  const seen = new Set<string>();
  for (const [index, button] of buttons.entries()) {
    const what = `button ${index + 1}`;
    const problem = buttonProblem(what, button, limits);
    if (problem !== undefined) return problem;
    if (seen.has(button.actionId)) return `${what} repeats actionId ${button.actionId}`;
    seen.add(button.actionId);
  }
  return undefined;
}

function linesProblem(lines: readonly string[], limits: CardLimits): string | undefined {
  if (!Array.isArray(lines)) return 'card lines are missing';
  if (lines.length > limits.lines) {
    return `card has ${lines.length} lines (limit ${limits.lines})`;
  }
  for (const [index, line] of lines.entries()) {
    const problem = lengthProblem(`card line ${index + 1}`, line, limits.lineLength);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * What keeps `code` from being the code of a card: its length, and a run of three backticks
 * where the chat service ends preformatted text at one.
 */
function codeProblem(code: unknown, limits: ChatLimits): string | undefined {
  const problem = lengthProblem('card code', code, limits.card.codeLength);
  if (problem !== undefined) return problem;
  const ends = !limits.fenceInCode && typeof code === 'string' && code.includes('```');
  return ends ? 'card code holds a run of three backticks' : undefined;
}

/**
 * The header, the lines and the code counted together, as they are written: a line the adapter
 * leaves out counts too. Asked once each of the three is known to be text, or absent.
 */
function totalProblem(card: Card, limits: CardLimits): string | undefined {
  let total = (card.header ?? '').length + (card.code ?? '').length;
  for (const line of card.lines) total += line.length;
  if (total <= limits.totalLength) return undefined;
  return `card header, lines and code have ${total} characters together (limit ${limits.totalLength})`;
}

function problemOfCard(card: Card, limits: ChatLimits): string | undefined {
  if (typeof card !== 'object' || card === null) return 'card is missing';
  return (
    requiredProblem('card fallback', card.fallback, limits.card.fallbackLength) ??
    (card.header === undefined
      ? undefined
      : lengthProblem('card header', card.header, limits.card.headerLength)) ??
    linesProblem(card.lines, limits.card) ??
    (card.code === undefined ? undefined : codeProblem(card.code, limits)) ??
    totalProblem(card, limits.card) ??
    (card.buttons === undefined ? undefined : buttonsProblem(card.buttons, limits.card))
  );
}

function problemOfOutgoing(message: Outgoing, limits: ChatLimits): string | undefined {
  if (typeof message !== 'object' || message === null) return 'message is missing';
  if (message.kind === 'markdown') {
    if (isBlank(message.text)) return 'markdown text is empty';
    return message.text.length > limits.markdownLength
      ? `markdown text has ${message.text.length} characters (limit ${limits.markdownLength})`
      : undefined;
  }
  if (message.kind === 'card') return cardProblem(message.card, limits);
  return 'message is of an unknown kind';
}

/**
 * What keeps `card` from fitting into one chat message, or undefined when it fits.
 *
 * An empty header, an empty line and an empty code are no problem: the adapter leaves them out.
 * A card needs a fallback that is not blank and has at most `limits.card.fallbackLength`
 * characters. Its header, lines and code may each be as long as their own limit says, and
 * together hold at most `limits.card.totalLength` characters: on Slack a card of forty full
 * lines has a problem although none of its lines has one. Where the chat service ends
 * preformatted text at a run of three backticks (`limits.fenceInCode` is false), a code that
 * holds such a run is a problem. A button needs an action id of its own and a label; the label
 * may have any length, because the adapter shortens it. A dialog of a button fits where each of
 * its parts is within its size, so no card with a dialog fits where the three sizes are 0.
 *
 * The same card always gets the same answer. When several things are wrong, the first in this
 * order is reported: the fallback (blank, then too long), the header, the number of lines, the
 * lines from the first to the last, the code (its length, then a run of three backticks), the
 * size of header, lines and code together, the number of buttons, then the buttons from the
 * first to the last. For one button the order is its action id, label, value, style and confirm
 * dialog (title, text, confirm, deny), and last whether an earlier button has the same action id.
 *
 * Never throws, whatever it is handed: a card whose fields cannot even be read is a problem too.
 *
 * @param limits The limits of the chat profile the card is for; Slack's when the caller names none.
 */
export function cardProblem(card: Card, limits: ChatLimits = slackProfile.limits): string | undefined {
  try {
    return problemOfCard(card, limits);
  } catch {
    return 'card cannot be read';
  }
}

/**
 * What keeps `message` from being sent as one chat message, or undefined when nothing does.
 * Markdown must not be blank and holds at most `limits.markdownLength` characters; a card is
 * judged by `cardProblem`. Never throws, whatever it is handed.
 *
 * @param limits The limits of the chat profile the message is for; Slack's when the caller names none.
 */
export function outgoingProblem(
  message: Outgoing,
  limits: ChatLimits = slackProfile.limits,
): string | undefined {
  try {
    return problemOfOutgoing(message, limits);
  } catch {
    return 'message cannot be read';
  }
}

/** Longest name of a file that is shared as text on Slack: `limits.fileNameLength` of Slack's chat profile. */
export const FILE_NAME_LIMIT = slackProfile.limits.fileNameLength;

/**
 * A path separator of either kind, or a character that controls or breaks a line: the control
 * characters, tabs and line breaks among them, and the Unicode line and paragraph separators.
 */
const NOT_IN_A_FILE_NAME = /[/\\\p{Cc}\p{Zl}\p{Zp}]/u;

function fileNameProblem(name: unknown, limit: number): string | undefined {
  if (typeof name !== 'string' || name.trim() === '') return 'file name is empty';
  if (name.length > limit) {
    return `file name has ${name.length} characters (limit ${limit})`;
  }
  return NOT_IN_A_FILE_NAME.test(name)
    ? 'file name holds a path separator or a control character'
    : undefined;
}

function problemOfFile(
  file: { name: string; content: string; title?: string },
  limits: ChatLimits,
): string | undefined {
  if (typeof file !== 'object' || file === null) return 'file is missing';
  const nameProblem = fileNameProblem(file.name, limits.fileNameLength);
  if (nameProblem !== undefined) return nameProblem;
  const content: unknown = file.content;
  if (typeof content !== 'string' || content === '') return 'file content is empty';
  const title: unknown = file.title;
  return title === undefined || typeof title === 'string' ? undefined : 'file title is not text';
}

/**
 * What keeps text from being shared as a file, or undefined when nothing does.
 *
 * The name is text that is not blank, of at most `limits.fileNameLength` characters, with neither
 * a path separator (`/`, `\`) nor a control character or line separator in it: a name on one
 * line, not a path. The content is text and not empty; white space alone is content. The title
 * may be left out, and one that is given is text.
 *
 * The same file always gets the same answer. When several things are wrong, the first in this
 * order is reported: the file itself, its name (blank, then too long, then a character it must
 * not hold), its content, its title.
 *
 * Never throws, whatever it is handed: a file whose fields cannot even be read is a problem too.
 *
 * @param limits The limits of the chat profile the file is for; Slack's when the caller names none.
 */
export function fileProblem(
  file: { name: string; content: string; title?: string },
  limits: ChatLimits = slackProfile.limits,
): string | undefined {
  try {
    return problemOfFile(file, limits);
  } catch {
    return 'file cannot be read';
  }
}
