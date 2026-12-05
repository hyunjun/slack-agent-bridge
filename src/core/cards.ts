/**
 * Whether a message fits into one chat message, and whether text can be shared as a file.
 *
 * The limits themselves are in `types.ts` (`MARKDOWN_LIMIT`, `CARD_LIMITS`). The renderer keeps to
 * them, the chat adapter refuses a message that breaks them before it sends anything, and the fake
 * chat of the tests refuses the same messages for the same reasons, so a message that passes in a
 * test is not turned away by the real service for its size.
 *
 * A message or a file is judged as it is at run time, not as its type promises: a field of the
 * wrong kind or a missing one is a problem like any other, and nothing here throws over it.
 *
 * Pure: no I/O, no state.
 */

import type { Button, Card, Outgoing } from './types.ts';
import { CARD_LIMITS, MARKDOWN_LIMIT } from './types.ts';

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

function confirmProblem(what: string, confirm: NonNullable<Button['confirm']>): string | undefined {
  if (typeof confirm !== 'object' || confirm === null) return `${what} confirm dialog is not an object`;
  return (
    requiredProblem(`${what} confirm title`, confirm.title, CARD_LIMITS.confirmTitleLength) ??
    requiredProblem(`${what} confirm text`, confirm.text, CARD_LIMITS.confirmTextLength) ??
    requiredProblem(`${what} confirm button`, confirm.confirm, CARD_LIMITS.confirmButtonLength) ??
    requiredProblem(`${what} deny button`, confirm.deny, CARD_LIMITS.confirmButtonLength)
  );
}

function buttonProblem(what: string, button: Button): string | undefined {
  if (typeof button !== 'object' || button === null) return `${what} is not an object`;
  const problem =
    requiredProblem(`${what} actionId`, button.actionId, CARD_LIMITS.actionIdLength) ??
    // The adapter shortens a long label, so only a missing one is a problem.
    (isBlank(button.label) ? `${what} label is empty` : undefined) ??
    lengthProblem(`${what} value`, button.value, CARD_LIMITS.buttonValueLength);
  if (problem !== undefined) return problem;
  if (button.style !== undefined && button.style !== 'primary' && button.style !== 'danger') {
    return `${what} has an unknown style`;
  }
  return button.confirm === undefined ? undefined : confirmProblem(what, button.confirm);
}

function buttonsProblem(buttons: readonly Button[]): string | undefined {
  if (!Array.isArray(buttons)) return 'card buttons are not a list';
  if (buttons.length > CARD_LIMITS.buttons) {
    return `card has ${buttons.length} buttons (limit ${CARD_LIMITS.buttons})`;
  }
  const seen = new Set<string>();
  for (const [index, button] of buttons.entries()) {
    const what = `button ${index + 1}`;
    const problem = buttonProblem(what, button);
    if (problem !== undefined) return problem;
    if (seen.has(button.actionId)) return `${what} repeats actionId ${button.actionId}`;
    seen.add(button.actionId);
  }
  return undefined;
}

function linesProblem(lines: readonly string[]): string | undefined {
  if (!Array.isArray(lines)) return 'card lines are missing';
  if (lines.length > CARD_LIMITS.lines) {
    return `card has ${lines.length} lines (limit ${CARD_LIMITS.lines})`;
  }
  for (const [index, line] of lines.entries()) {
    const problem = lengthProblem(`card line ${index + 1}`, line, CARD_LIMITS.lineLength);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * The header, the lines and the code counted together, as they are written: a line the adapter
 * leaves out counts too. Asked once each of the three is known to be text, or absent.
 */
function totalProblem(card: Card): string | undefined {
  let total = (card.header ?? '').length + (card.code ?? '').length;
  for (const line of card.lines) total += line.length;
  if (total <= CARD_LIMITS.totalLength) return undefined;
  return `card header, lines and code have ${total} characters together (limit ${CARD_LIMITS.totalLength})`;
}

function problemOfCard(card: Card): string | undefined {
  if (typeof card !== 'object' || card === null) return 'card is missing';
  return (
    requiredProblem('card fallback', card.fallback, CARD_LIMITS.fallbackLength) ??
    (card.header === undefined
      ? undefined
      : lengthProblem('card header', card.header, CARD_LIMITS.headerLength)) ??
    linesProblem(card.lines) ??
    (card.code === undefined ? undefined : lengthProblem('card code', card.code, CARD_LIMITS.codeLength)) ??
    totalProblem(card) ??
    (card.buttons === undefined ? undefined : buttonsProblem(card.buttons))
  );
}

function problemOfOutgoing(message: Outgoing): string | undefined {
  if (typeof message !== 'object' || message === null) return 'message is missing';
  if (message.kind === 'markdown') {
    if (isBlank(message.text)) return 'markdown text is empty';
    return message.text.length > MARKDOWN_LIMIT
      ? `markdown text has ${message.text.length} characters (limit ${MARKDOWN_LIMIT})`
      : undefined;
  }
  if (message.kind === 'card') return cardProblem(message.card);
  return 'message is of an unknown kind';
}

/**
 * What keeps `card` from fitting into one chat message, or undefined when it fits.
 *
 * An empty header, an empty line and an empty code are no problem: the adapter leaves them out.
 * A card needs a fallback that is not blank and has at most `CARD_LIMITS.fallbackLength`
 * characters. Its header, lines and code may each be as long as their own limit says, and
 * together hold at most `CARD_LIMITS.totalLength` characters: a card of forty full lines has a
 * problem although none of its lines has one. A button needs an action id of its own and a label;
 * the label may have any length, because the adapter shortens it.
 *
 * The same card always gets the same answer. When several things are wrong, the first in this
 * order is reported: the fallback (blank, then too long), the header, the number of lines, the
 * lines from the first to the last, the code, the size of header, lines and code together, the
 * number of buttons, then the buttons from the first to the last. For one button the order is its
 * action id, label, value, style and confirm dialog (title, text, confirm, deny), and last whether
 * an earlier button has the same action id.
 *
 * Never throws, whatever it is handed: a card whose fields cannot even be read is a problem too.
 */
export function cardProblem(card: Card): string | undefined {
  try {
    return problemOfCard(card);
  } catch {
    return 'card cannot be read';
  }
}

/**
 * What keeps `message` from being sent as one chat message, or undefined when nothing does.
 * Markdown must not be blank and holds at most `MARKDOWN_LIMIT` characters; a card is judged by
 * `cardProblem`. Never throws, whatever it is handed.
 */
export function outgoingProblem(message: Outgoing): string | undefined {
  try {
    return problemOfOutgoing(message);
  } catch {
    return 'message cannot be read';
  }
}

/** Longest name of a file that is shared as text. */
export const FILE_NAME_LIMIT = 255;

/**
 * A path separator of either kind, or a character that controls or breaks a line: the control
 * characters, tabs and line breaks among them, and the Unicode line and paragraph separators.
 */
const NOT_IN_A_FILE_NAME = /[/\\\p{Cc}\p{Zl}\p{Zp}]/u;

function fileNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || name.trim() === '') return 'file name is empty';
  if (name.length > FILE_NAME_LIMIT) {
    return `file name has ${name.length} characters (limit ${FILE_NAME_LIMIT})`;
  }
  return NOT_IN_A_FILE_NAME.test(name)
    ? 'file name holds a path separator or a control character'
    : undefined;
}

function problemOfFile(file: { name: string; content: string; title?: string }): string | undefined {
  if (typeof file !== 'object' || file === null) return 'file is missing';
  const nameProblem = fileNameProblem(file.name);
  if (nameProblem !== undefined) return nameProblem;
  const content: unknown = file.content;
  if (typeof content !== 'string' || content === '') return 'file content is empty';
  const title: unknown = file.title;
  return title === undefined || typeof title === 'string' ? undefined : 'file title is not text';
}

/**
 * What keeps text from being shared as a file, or undefined when nothing does.
 *
 * The name is text that is not blank, of at most `FILE_NAME_LIMIT` characters, with neither a
 * path separator (`/`, `\`) nor a control character or line separator in it: a name on one line,
 * not a path. The content is text and not empty; white space alone is content. The title may be
 * left out, and one that is given is text.
 *
 * The same file always gets the same answer. When several things are wrong, the first in this
 * order is reported: the file itself, its name (blank, then too long, then a character it must
 * not hold), its content, its title.
 *
 * Never throws, whatever it is handed: a file whose fields cannot even be read is a problem too.
 */
export function fileProblem(file: { name: string; content: string; title?: string }): string | undefined {
  try {
    return problemOfFile(file);
  } catch {
    return 'file cannot be read';
  }
}
