/**
 * Whether a message fits into one chat message.
 *
 * The limits themselves are in `types.ts` (`MARKDOWN_LIMIT`, `CARD_LIMITS`). The renderer keeps to
 * them, the chat adapter refuses a message that breaks them before it sends anything, and the fake
 * chat of the tests refuses the same messages for the same reasons, so a message that passes in a
 * test is not turned away by the real service for its size.
 *
 * A message is judged as it is at run time, not as its type promises: a field of the wrong kind
 * or a missing one is a problem like any other, and nothing here throws over it.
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

function problemOfCard(card: Card): string | undefined {
  if (typeof card !== 'object' || card === null) return 'card is missing';
  if (isBlank(card.fallback)) return 'card fallback is empty';
  return (
    (card.header === undefined
      ? undefined
      : lengthProblem('card header', card.header, CARD_LIMITS.headerLength)) ??
    linesProblem(card.lines) ??
    (card.code === undefined ? undefined : lengthProblem('card code', card.code, CARD_LIMITS.codeLength)) ??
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
 * A card needs a fallback that is not blank. A button needs an action id of its own and a label;
 * the label may have any length, because the adapter shortens it.
 *
 * The same card always gets the same answer. When several things are wrong, the first in this
 * order is reported: the fallback, the header, the number of lines, the lines from the first to the
 * last, the code, the number of buttons, then the buttons from the first to the last. For one
 * button the order is its action id, label, value, style and confirm dialog (title, text, confirm,
 * deny), and last whether an earlier button has the same action id.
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
