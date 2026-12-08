/**
 * The judge of Discord's chat profile: what a message of the bridge must not hold when it is
 * posted to Discord. The fake chat takes it for a chat profile that is not Slack's
 * (`fake-chat.ts`, "The chat profile").
 *
 * ## What it promises
 *
 * `discordSafety(message, owner)` gives one sentence for each finding, and nothing when the
 * message is safe to post. The matters are the three of the fake chat, worded for Discord:
 *
 * (a) Markdown is inert. Once one leading mention of the owner is taken off (the token, then a
 *     line break or a space), the text is a fixed point of `neutralizeDiscordMarkdown`
 *     (`core/markdown-safety.ts`), and neutralising the message as it is posted changes that
 *     mention and nothing else.
 * (b) A card acts on nothing. The adapter sends the lines of a card as they are and its header
 *     in bold, in the language of a Markdown message, so in a line and in the fallback, outside
 *     inline code:
 *     - no `<` and no `@` stands without a backslash in front of it: no token is drawn and no
 *       word notifies;
 *     - no `](` stands without one: no link shows a label in the place of its address;
 *     - every backtick stands alone and has its partner on the line: inline code is closed, in
 *       the one shape the chat profile writes it;
 *     - asterisks without a backslash stand in twos, and the twos of a line are even in number:
 *       bold that opens also closes;
 *     - no underscore, no two tildes and no two bars stand without one: nothing is set in
 *       italics or under a line, struck out or hidden, on its line or on the lines below;
 *     - no line begins with a mark that makes a header, small text, a quote or a list item of
 *       it. documented: Help Center (Markdown Text 101) for each of these signs and marks.
 *     The one exception is the mention of the owner at the start of a line: alone on the line,
 *     or followed by a space. The header holds no sign at all (`card.plain`).
 * (c) Nobody but the owner is mentioned: no `<@id>` and no `<@!id>` of another id stands where
 *     Discord would read it, which is in Markdown outside code and in a line or a fallback
 *     outside inline code.
 *
 * ## Where it is deliberately strict
 *
 * A `<` and an `@` are findings wherever they stand outside code, also where they start no
 * token and no word that notifies. Inline code is code only between two single backticks on one
 * line: a longer run of backticks is a finding, since the writers of the chat profile write
 * none. An asterisk that is left over is a finding although it draws nothing, because of what
 * it can do to the lines below it (see below). An underscore is a finding inside a word too,
 * where Discord is recalled to read none, and a mark at the start of a line is one whether a
 * hyphen, an asterisk or a plus sign, a number with a full stop or with a bracket stands there.
 *
 * ## What it cannot see
 *
 * Nothing here has met Discord, and the judge reads a line as the writers of Discord's chat
 * profile write one. recalled, to be measured (g1, T3a): a sign behind a backslash is shown as
 * that sign and does nothing; inline code holds nothing Discord reads. recalled, to be measured,
 * with no question of the trial for it: Discord reads a message as one text and looks for the
 * partner of a pair of asterisks, and of a backtick, on the lines below, so bold that a cut left
 * open can end inside the inline code of a later line and lay bare what that code holds.
 *
 * Who is notified is not a matter of the text on Discord: the adapter sends `allowed_mentions`
 * with every message, and the tests of the adapter hold that. The code of a card is for the
 * adapter to fence, and `cardProblem` keeps a run of three backticks out of it.
 */

import { neutralizeDiscordMarkdown } from '../../src/core/markdown-safety.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Outgoing } from '../../src/core/types.ts';
import type { SafetyJudge } from './fake-chat.ts';

/** The owner of a bridge under test with Discord's chat profile: a synthetic id. */
export const DISCORD_OWNER = '100000000000000001';

/** Somebody else on Discord: a mention of this id is never the bridge's to write. */
export const DISCORD_STRANGER = '100000000000000002';

/** The longest user id Discord's chat profile takes, so that its mention is as long as a mention gets: 20 digits. */
export const LONGEST_DISCORD_OWNER = `1${'0'.repeat(18)}1`;

/** A user mention where Discord reads one, with the id it names: `<@id>`, and the older `<@!id>`. */
const MENTION = /<@!?(\d+)/g;

/**
 * A user mention whose bracket stands behind an odd number of backslashes, which is how
 * `neutralizeDiscordMarkdown` leaves one. Backslashes between the bracket and the at sign are
 * passed over, as that function passes over them.
 */
const INERT_MENTION = /(?<!\\)(?:\\\\)*\\<\\*@!?(\d+)/g;

/** How many characters of a text a finding quotes. */
const EXCERPT_LENGTH = 40;

/** What a line or a fallback holds where Discord reads it, and what is wrong with its inline code. */
type Reading = {
  /** The text outside inline code, with a space in the place of each inline code and of each character behind a backslash. */
  live: string;
  /** Whether a backtick has no partner on the line, or does not stand alone. */
  brokenCode: boolean;
};

/**
 * Read a line from left to right: a backslash and the character behind it are that character
 * and no markup, a backtick and the next one are inline code. From a backtick that opens no such
 * code on, everything is read as it stands.
 */
function read(text: string): Reading {
  let live = '';
  let at = 0;
  while (at < text.length) {
    const char = text.charAt(at);
    if (char === '\\') {
      live += ' ';
      at += 2;
    } else if (char === '`') {
      const close = text.indexOf('`', at + 1);
      const alone = close > at + 1 && text.charAt(close + 1) !== '`';
      if (!alone) return { live: live + text.slice(at), brokenCode: true };
      live += ' ';
      at = close + 1;
    } else {
      live += char;
      at += 1;
    }
  }
  return { live, brokenCode: false };
}

/** Whether the asterisks of `live` stand in twos that are even in number. */
function boldIsClosed(live: string): boolean {
  let pairs = 0;
  for (const [run] of live.matchAll(/\*+/g)) {
    if (run.length % 2 === 1) return false;
    pairs += run.length / 2;
  }
  return pairs % 2 === 0;
}

/**
 * What makes a header, small text, a quote or a list item of the line it begins, with the space
 * behind it. documented: Help Center (Markdown Text 101): `#`, `##` and `###`, `-#`, `>` and
 * `>>>`, `-`, `*` and `1.`. A plus sign and a number with a bracket are taken for a list mark too.
 */
const LINE_MARK = /^\s*(?:#{1,3}|-#|>{1,3}|[-*+]|\d+[.)])\s/;

/**
 * What Discord would act on in a line or a fallback of a card.
 * @param text The line, without the mention of the owner it may begin with.
 * @param begins Whether `text` begins its line: behind that mention it does not.
 */
function lineProblems(what: string, text: string, owner: string, begins: boolean = true): string[] {
  const { live, brokenCode } = read(text);
  const problems: string[] = [];
  if (brokenCode) problems.push(`${what} holds a backtick that closes no inline code`);
  if (live.includes('<')) problems.push(`${what} holds a "<" that has no backslash in front of it`);
  if (live.includes('@')) problems.push(`${what} holds an "@" that has no backslash in front of it`);
  if (live.includes('](')) problems.push(`${what} holds a "](" that has no backslash in front of it`);
  if (!boldIsClosed(live)) problems.push(`${what} holds asterisks that do not open and close bold`);
  for (const sign of ['_', '~~', '||']) {
    if (live.includes(sign)) problems.push(`${what} holds "${sign}" without a backslash in front of it`);
  }
  // Read on the line as it is written: a mark behind a backslash, or inside inline code, is none.
  if (begins && LINE_MARK.test(text)) {
    problems.push(`${what} begins with a mark that makes a header, a quote or a list item of it`);
  }
  for (const id of new Set([...live.matchAll(MENTION)].map((match) => match[1] ?? ''))) {
    if (id !== owner) problems.push(`${what} mentions ${id}, who is not the owner`);
  }
  return problems;
}

function cardProblems(message: Extract<Outgoing, { kind: 'card' }>, owner: string): string[] {
  const { fallback, header, lines } = message.card;
  const mention = discordProfile.mention.write(owner);
  const problems = lineProblems('the card fallback', fallback, owner);
  if (header !== undefined && discordProfile.card.plain(header) !== header) {
    problems.push('the card header holds a sign Discord would read');
  }
  for (const [index, line] of lines.entries()) {
    // The mention of the owner at the start of a line is the one token the bridge writes.
    const led = line === mention || line.startsWith(`${mention} `);
    const rest = led ? line.slice(mention.length) : line;
    problems.push(...lineProblems(`card line ${index + 1}`, rest, owner, !led));
  }
  return problems;
}

/** How often each user id stands behind a mention bracket that a backslash keeps from being read. */
function inertMentions(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(INERT_MENTION)) {
    const id = match[1] ?? '';
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * The user ids Markdown `text` mentions where Discord reads a mention, which is everywhere but
 * in code. `neutralizeDiscordMarkdown` is the judge of what is code: a mention is read exactly
 * when neutralising the text puts a backslash in front of its bracket.
 */
function mentionedInMarkdown(text: string): string[] {
  const written = inertMentions(text);
  const read: string[] = [];
  for (const [id, count] of inertMentions(neutralizeDiscordMarkdown(text))) {
    if (count > (written.get(id) ?? 0)) read.push(id);
  }
  return read;
}

/** The part of `text` where the neutraliser would begin to rewrite it into `inert`, quoted. */
function rewrittenFrom(text: string, inert: string): string {
  let at = 0;
  while (at < text.length && at < inert.length && text.charAt(at) === inert.charAt(at)) at += 1;
  return JSON.stringify(text.slice(at, at + EXCERPT_LENGTH));
}

function markdownProblems(text: string, owner: string): string[] {
  const mention = discordProfile.mention.write(owner);
  const behind = text.charAt(mention.length);
  const led = text.startsWith(mention) && (behind === '\n' || behind === ' ');
  const rest = led ? text.slice(mention.length + 1) : text;
  const problems: string[] = [];
  const inert = neutralizeDiscordMarkdown(rest);
  if (inert !== rest) {
    problems.push(
      `Markdown is not inert: neutralizeDiscordMarkdown would rewrite it from ${rewrittenFrom(rest, inert)} on`,
    );
  } else if (led && neutralizeDiscordMarkdown(text) !== `\\${mention}${behind}${rest}`) {
    problems.push('the mention in front changes how the text behind it is read');
  }
  for (const id of new Set(mentionedInMarkdown(text))) {
    if (id !== owner) problems.push(`it mentions ${id}, who is not the owner`);
  }
  return problems;
}

/**
 * What Discord would act on in a message that the bridge must never have sent, one sentence for
 * each finding; nothing when the message is safe to post there. See the top of this file for
 * the rules.
 *
 * @param message A message that `outgoingProblem` accepts with the limits of Discord's chat profile.
 * @param owner The user id of the owner, the one user the bridge may mention.
 */
export const discordSafety: SafetyJudge = (message, owner) =>
  message.kind === 'markdown' ? markdownProblems(message.text, owner) : cardProblems(message, owner);
