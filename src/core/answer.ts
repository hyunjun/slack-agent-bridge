/**
 * Makes the text of an agent's answer fit to post: neutralised, split into messages, and each
 * message neutralised again.
 *
 * The rule that makes text harmless, the size of a message and the size of an answer are those
 * of a chat profile (`profile.ts`); a caller that names none gets Slack's.
 *
 * Why twice. A neutraliser can leave code alone, as Slack's does (`neutralizeMarkdown`), because
 * inside code a mention does nothing. Splitting can cut a line in the middle of a code span or
 * leave a code block the chunker did not recognise. Code then becomes ordinary text on both sides
 * of the cut: the message before it ends in a span that is never closed, the message after it
 * begins outside the span or the block, and a `<!channel>` that was harmless inside the code is
 * live there. So every piece is neutralised once more after the split. That can make a piece
 * longer; a piece that no longer fits is not posted at all, and the answer goes out as a file
 * instead.
 *
 * What may stand in front of a piece. A piece is judged as a message of its own, and what is code
 * in it depends on how it begins: right under a line of text `2.` starts no list item, and a
 * fence with text in front of it on its line opens no block, so the code below either one is
 * ordinary text again and a token in it is live. Whoever puts text of the bridge in front of a
 * piece (a mention of the owner, a note) therefore keeps that text to plain lines and ends it
 * with a blank line. Behind a blank line a piece reads as it does alone.
 *
 * Nothing else in the bridge turns agent text into Markdown for chat.
 *
 * Pure: no I/O, no state.
 */

import { ANSWER_FILE_NAME, planAnswer } from './chunk.ts';
import type { ChatProfile } from './profile.ts';
import { slackProfile } from './profile.ts';

/**
 * Characters kept free in the first message for a mention of the owner and the blank line that
 * has to stand between it and the answer (see the top of this file), on Slack: `mention.room`
 * of Slack's chat profile. Nothing else fits into it: a caller that puts more in front of the
 * answer asks for a limit that much lower.
 */
export const MENTION_ROOM = slackProfile.mention.room;

export type SafeAnswer =
  /** Nothing to post: the text was blank. */
  | { kind: 'empty' }
  /** One to `maxChunks` messages, in order. */
  | { kind: 'chunks'; chunks: string[] }
  /**
   * Too long for messages. `file.content` is the text exactly as the agent wrote it. `summary` is
   * Markdown to post next to the file, absent when no summary could be made safe within the limit.
   */
  | { kind: 'file'; summary?: string; file: { name: string; content: string } };

/**
 * Prepare an answer for posting.
 *
 * The procedure: neutralise the whole text (`profile.neutralize`); plan it with `planAnswer`
 * (`limit`, `maxChunks`); neutralise every chunk again, and the summary of a file plan; a chunk
 * that is then longer than `limit` turns the plan into a file, and a summary that is then longer
 * than `limit` is dropped.
 *
 * Guarantees:
 * - Every chunk and every summary is a fixed point of `profile.neutralize`, is not blank and is
 *   at most `limit` characters long, where `limit` leaves `profile.mention.room` below the size
 *   of one chat message (`profile.limits.markdownLength`).
 * - That is what makes a chunk or a summary safe as a message of its own, and as safe behind
 *   text of the bridge that ends in a blank line. It says nothing about a piece that stands
 *   directly behind other text, on the same line or on the next.
 * - Chunks keep the order of the text. Nothing of the text is dropped from a chunk plan except
 *   the whitespace `chunkMarkdown` drops: in front of the first chunk, between two chunks and
 *   behind the last.
 * - Never throws: when planning fails for any reason the answer is a file without a summary.
 * - Text that is blank, and what is not text at all, is `empty`, whatever the options are. Every
 *   other answer is posted or attached whole: the file of a plan that could not be made holds it
 *   as well.
 * - A plan that became a file because a chunk outgrew the limit has the summary `planAnswer`
 *   writes for a file, made safe and measured like any other.
 *
 * @param options `limit` defaults to `profile.answer.chunkLength`, `maxChunks` to
 *   `profile.answer.maxChunks`. A limit above what one message holds less `profile.mention.room`
 *   is lowered to that. An option that is not a number, and a limit `chunkMarkdown` refuses, make
 *   planning fail.
 * @param profile The chat profile the answer is posted under; Slack's when the caller names none.
 */
export function safeAnswer(
  text: string,
  options: { limit?: number; maxChunks?: number } = {},
  profile: ChatProfile = slackProfile,
): SafeAnswer {
  if (typeof text !== 'string' || text.trim() === '') return { kind: 'empty' };
  const file = { name: ANSWER_FILE_NAME, content: text };
  try {
    // Read as they are at run time: options that are null, or no object at all, hold nothing.
    const asked = options?.limit ?? profile.answer.chunkLength;
    const maxChunks = options?.maxChunks ?? profile.answer.maxChunks;
    if (typeof asked !== 'number' || typeof maxChunks !== 'number') return { kind: 'file', file };
    // The longest chunk or summary: what one chat message holds, less the room for a mention.
    const limit = Math.min(asked, profile.limits.markdownLength - profile.mention.room);

    const neutral = profile.neutralize(text);
    const plan = planAnswer(neutral, { limit, maxChunks });
    if (plan.kind === 'chunks') {
      const chunks = plan.chunks.map((chunk) => profile.neutralize(chunk));
      if (chunks.every((chunk) => chunk.length <= limit)) return { kind: 'chunks', chunks };
    }
    // With no chunk allowed, the plan of an answer that is not blank is a file with its summary.
    const attached = plan.kind === 'file' ? plan : planAnswer(neutral, { limit, maxChunks: 0 });
    const summary = attached.kind === 'file' ? profile.neutralize(attached.summary) : undefined;
    if (summary === undefined || summary.length > limit) return { kind: 'file', file };
    return { kind: 'file', summary, file };
  } catch {
    return { kind: 'file', file };
  }
}
