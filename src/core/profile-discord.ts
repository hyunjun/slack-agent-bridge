/**
 * Discord's chat profile: what the core says and assumes about how Discord writes text and how
 * much of it fits into one message (`profile.ts`). This module is the one place of the core
 * where a size, a sign or a sentence of Discord is written; the rule that makes Markdown of an
 * agent harmless for Discord stands beside Slack's in `markdown-safety.ts`.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation, or of its Help Center, it was
 * read on, and "recalled, to be measured" marks what no page says. A recipe that rests on a
 * recalled fact is provisional, and names the question of the trial of the real service that
 * settles it: g1 and T3a (what keeps a sign literal), g2 and T3b (how a token that may not
 * notify is drawn, and whether code keeps everything literal), T3c (which links hide their
 * address), T3d (what an answer looks like), U1 (sizes), U2 (what Discord stores as a mention),
 * U4 and U5 (pace).
 *
 * What the sizes and the writers are made for. The adapter sends a Markdown message as the
 * `content` of a message, and a card as `content` too: its header in bold on a line of its own,
 * its lines as they are, its code in a fence of three backticks; the buttons go beside it, and
 * the fallback is not sent. So a line of a card and a Markdown message are one language,
 * Discord's Markdown, and `card` and `markdown` share their writers.
 *
 * The daemon names this chat profile in one place, as the chat profile of a machine that is
 * configured for Discord (`chat.ts`).
 *
 * This module imports `markdown-safety.ts`, and the type of a chat profile.
 *
 * Pure: no I/O, no state.
 */

import { neutralizeDiscordMarkdown } from './markdown-safety.ts';
import type { ChatProfile } from './profile.ts';

/**
 * The signs Discord's Markdown and its tokens are written with, and the backslash itself.
 *
 * documented: Help Center (Markdown Text 101): `*` and `_` set text in italics, in bold and
 * under a line, `~` strikes it out, `|` hides it, the backtick makes code of it, `#` a header,
 * `>` a quote, and `[`, `]`, `(` and `)` a link that shows its label. documented: reference
 * (Message Formatting): a token stands between `<` and `>` and is told by `@`, `@!`, `@&`, `@$`,
 * `#`, `/`, `:`, `a:`, `t:` or `id:`. documented: resources/message (Allowed Mentions Object):
 * `@everyone` and `@here` notify as bare words.
 *
 * A hyphen, a plus sign and a full stop are signs only where they make a list item of a line
 * (`LIST_MARK`).
 */
const SIGN = /[\\`*_~|[\]()<>@#&!$/:]/g;

/**
 * What makes a list item of the line it begins: a hyphen or a plus sign, or a number and its
 * full stop. documented: Help Center (Markdown Text 101): a list item begins with `-`, `*` or
 * `1.`, and a line of small text with `-#`. recalled, to be measured: that `+` begins one too.
 * The asterisk is a sign wherever it stands (`SIGN`). A full stop the text begins with is taken
 * for such a mark as well: behind a number that was written in front of the text, it is one.
 */
const LIST_MARK = /^\s*(?:[-+]|\d*\.)/;

/**
 * Untrusted text of one line as text that does nothing wherever it stands in a line: a backslash
 * in front of every sign, and in front of a list mark the text begins with. So two texts that
 * are written one after the other put no sign together that either of them holds half of.
 *
 * recalled, to be measured (g1, T3a): Discord shows a sign that has a backslash in front of it as
 * that sign, and nothing of the backslash, and a list mark with one makes no list item. Which
 * signs need one, and whether a backslash keeps a token from being stored as a mention (U2), is
 * what the trial asks. Until then every sign gets one, so that no two signs of a token stand
 * next to each other.
 */
function inert(text: string): string {
  const written = text.replace(SIGN, '\\$&');
  const mark = LIST_MARK.exec(written);
  if (mark === null) return written;
  // The backslash goes in front of the last character of the mark: the hyphen, the plus sign or the full stop.
  const at = mark[0].length - 1;
  return `${written.slice(0, at)}\\${written.slice(at)}`;
}

/**
 * Untrusted text of one line as inline code: a backtick inside is shown as U+02CB, and nothing is
 * escaped. documented: Help Center (Markdown Text 101): text between two backticks is code.
 * recalled, to be measured (g1, T3a): Discord reads no token, no sign and no backslash inside it.
 */
function code(text: string): string {
  return `\`${text.replaceAll('`', 'ˋ')}\``;
}

/** A run of three or more backticks: the fence the adapter shows code in ends at the first of them. */
const FENCE_RUN = /`{3,}/g;

/**
 * Text of several lines for the code of a card: every backtick of a run of three or more is
 * shown as U+02CB, as inline code shows a backtick, so that no such run ends the fence the
 * adapter shows the code in. A backtick alone and two in a row end nothing there, and stay.
 * recalled, to be measured (g1, T3a): Discord reads nothing inside a fence but the run of three
 * backticks that ends it, and U+02CB is the letter it looks like.
 */
function unfenced(text: string): string {
  return text.replace(FENCE_RUN, (run) => 'ˋ'.repeat(run.length));
}

/** A run of asterisks that no backslash and no inline code keeps from being read: where it starts, and how long it is. */
type Asterisks = { at: number; length: number };

/**
 * A written line that was cut, without what the cut left half of. Read from left to right as
 * the writers of this chat profile write a line (a sign behind a backslash, inline code between
 * two backticks, bold between two pairs of asterisks), three things can be cut in half:
 *
 * 1. Inline code. Without its closing backtick it is no code, and what it holds is read as
 *    markup. It is closed in front of the ellipsis, one character shorter so that the line
 *    grows by none: the start of a name stays to be read, as code. It is removed from its
 *    opening backtick on where nothing of it would be left, and where it stands right behind
 *    other inline code: two backticks in a row are no end of one code and start of the next.
 * 2. Bold. Asterisks that are left without their partners are removed, and the words stay.
 *    Where they stood between two backticks, a space takes their place, for the same reason.
 *    recalled, to be measured: Discord looks for the partner of such a pair on the lines below.
 * 3. A sign and its backslash. A backslash the cut left alone in front of the ellipsis is
 *    removed.
 */
function afterCut(line: string): string {
  const runs: Asterisks[] = [];
  let kept = line;
  let at = 0;
  while (at < line.length) {
    const char = line.charAt(at);
    if (char === '\\') {
      at += 2;
    } else if (char === '`') {
      const close = line.indexOf('`', at + 1);
      if (close === -1) {
        const front = line.slice(0, at);
        kept = `${front}${front.endsWith('`') ? '' : closedCode(line.slice(at + 1))}…`;
        break;
      }
      at = close + 1;
    } else if (char === '*') {
      let length = 1;
      while (line.charAt(at + length) === '*') length += 1;
      runs.push({ at, length });
      at += length;
    } else {
      at += 1;
    }
  }
  return withoutLoneBackslash(withoutOpenBold(kept, runs));
}

/**
 * What stands in the place of inline code that a cut left open: the code closed again, without
 * its last character, so that it and its closing backtick are no longer than what was there.
 * Nothing where the line was not cut, and where no visible character of the code would be left.
 *
 * @param open What the line holds behind the backtick that opens the code, the ellipsis included.
 */
function closedCode(open: string): string {
  if (!open.endsWith('…')) return '';
  let end = open.length - 2;
  // The half of a surrogate pair is no character: where the last one goes, both halves go.
  const last = open.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const start = open.slice(0, Math.max(0, end));
  return start.trim() === '' ? '' : `\`${start}\``;
}

/**
 * `line` without the asterisks a cut left over. A pair of asterisks opens bold and the next pair
 * closes it, so the pairs of a whole line are even in number and no asterisk stands alone. A cut
 * can only break that at its end: the last run loses an asterisk that is one too many, and a
 * last pair that opens bold and is never closed goes as well. Asterisks that stood between two
 * backticks leave a space behind, so that the inline code on either side stays two.
 */
function withoutOpenBold(line: string, runs: readonly Asterisks[]): string {
  const last = runs.at(-1);
  if (last === undefined) return line;
  // Offsets of the asterisks that go, in the order they stand in.
  const drops: number[] = [];
  const pairs = runs.reduce((sum, run) => sum + Math.floor(run.length / 2), 0);
  const open = pairs % 2 === 1 ? runs.findLast((run) => run.length >= 2) : undefined;
  if (open !== undefined) {
    const end = open.at + open.length - (open.length % 2);
    drops.push(end - 2, end - 1);
  }
  if (last.length % 2 === 1) drops.push(last.at + last.length - 1);
  let kept = '';
  let from = 0;
  for (const [index, drop] of drops.entries()) {
    kept += line.slice(from, drop);
    from = drop + 1;
    const lastOfItsRun = drops[index + 1] !== from;
    if (lastOfItsRun && kept.endsWith('`') && line.charAt(from) === '`') kept += ' ';
  }
  return kept + line.slice(from);
}

/** `line` without a backslash that stands alone in front of the ellipsis it ends in: the last of an odd number. */
function withoutLoneBackslash(line: string): string {
  if (!line.endsWith('…')) return line;
  let slashes = 0;
  while (line.charAt(line.length - 2 - slashes) === '\\') slashes += 1;
  return slashes % 2 === 1 ? `${line.slice(0, -2)}…` : line;
}

/**
 * A user id: 17 to 20 digits, the first of them no zero. With `<@` and `>` around it that is the
 * longest mention, 23 characters.
 *
 * The shape of an id of Discord is said by `isDiscordId` of the adapter (`discord-place.ts`), which
 * the core does not import. This pattern says the same of every text, and a test holds it to that.
 */
const USER_ID = /^(?!0)\d{17,20}$/;

/**
 * Discord's chat profile: the one place where a Discord size, sign or sentence of the core is
 * written. The numbers are documented or the bridge's own; every writer is provisional until the
 * trial of the real service (see the top of this file).
 */
export const discordProfile = {
  limits: {
    // documented: resources/message (Create Message): `content` holds up to 2000 characters.
    // recalled, to be measured (U1): that a character is counted as `String.length` counts it.
    markdownLength: 2000,
    card: {
      // The fallback is not sent. The size is the bridge's own, as the next four are.
      fallbackLength: 150,
      headerLength: 100,
      lines: 40,
      lineLength: 1000,
      // As much as a piece of an answer holds: the card that shows one as plain text holds it whole.
      codeLength: 1800,
      // documented: components/reference (Action Row): a message holds up to 5 rows of up to 5 buttons.
      buttons: 25,
      // documented: components/reference (Button): a `custom_id` holds up to 100 characters. The
      // adapter packs the action id, a separator and the value into it: 40 + 1 + 59.
      actionIdLength: 40,
      buttonValueLength: 59,
      // documented: components/reference (Button): a button has no field for a question that is
      // asked before its click is delivered. A card of this chat profile carries no dialog, and
      // what needs confirmation takes a second tap (`confirmation`).
      confirmTitleLength: 0,
      confirmTextLength: 0,
      confirmButtonLength: 0,
      // A card is sent as `content`, which holds 2,000 characters. What is left of them is for
      // what the adapter writes around header, lines and code: the asterisks of the header, the
      // fence of the code and a line break for each line.
      totalLength: 1900,
    },
    // The adapter shows code in a fence of three backticks, which a run of three backticks ends.
    // An answer that is shown as plain text has its runs written by `card.unfenced`.
    fenceInCode: false,
    // recalled, to be measured: no page says how long the name of an attached file may be.
    fileNameLength: 255,
  },

  // The bridge's own: pieces that fit one `content` behind the mention, and that fit the code of
  // a card beside the two lines of the card that shows a piece as plain text and the line of a
  // mention; and six of them before an answer goes out as a file.
  answer: { chunkLength: 1800, maxChunks: 6 },

  card: {
    // documented: Help Center (Markdown Text 101): two asterisks on each side.
    bold: (inner: string): string => `**${inner}**`,
    inert,
    code,
    afterCut,
    // The adapter sets the header in bold, so a sign in it would be read: every sign is removed.
    plain: (text: string): string => text.replace(SIGN, ''),
    unfenced,
  },

  // A Markdown message is the language of a card line, so untrusted text is written into both in one way.
  markdown: { inert, code },

  neutralize: neutralizeDiscordMarkdown,

  mention: {
    // documented: reference (Snowflakes): an id is a number of up to 64 bits, written as a string
    // of digits, 20 at the most, and its bits from 22 up are the milliseconds since the first
    // second of 2015: one that was made after January of 2015 has 17 digits at least. A number
    // is written without a zero in front.
    isUserId: (id: string): boolean => typeof id === 'string' && USER_ID.test(id),
    // documented: reference (Message Formatting): `<@USER_ID>`.
    write: (id: string): string => `<@${id}>`,
    longest: 23,
    // The longest mention and the blank line behind it. The adapter puts nothing else in front of an answer.
    room: 25,
  },

  // Slack's numbers. recalled, to be measured (U4, U5): the limits of Discord, which it reports
  // in the headers of its answers and does not publish.
  pace: { postIntervalMs: 1000, activityIntervalMs: 3000, activityPerSessionMs: 2000, activityPerMinute: 30 },

  // documented: Help Center (Markdown Text 101): headers of three levels, lists and code blocks
  // are drawn. recalled, to be measured (T3d): a table is shown as it is typed.
  formattingRule:
    'Use Markdown: headings of up to three levels, lists and fenced code blocks. A table is not drawn, so write a list in its place. Mentions of people, roles and channels do not work from your text, and a link is shown with its address.',

  // A task is started by a line at the top of the machine's channel, which needs no mention
  // (`adapters/discord-text.ts`). A direct message to the bot is not handed on, and no sentence
  // names one.
  taskPlace: {
    starts: '이 머신의 채널에 메시지를 쓰면 새 작업이 시작됩니다. 봇을 멘션하지 않아도 됩니다.',
    withoutProject:
      '프로젝트를 고르지 않은 새 작업 메시지는 등록된 프로젝트가 하나면 그 프로젝트에서 실행하고, 여러 개면 어느 프로젝트에서 실행할지 버튼으로 묻습니다(기본 프로젝트가 첫 버튼).',
    asksForProject: '프로젝트를 고르지 않은 새 작업 메시지에는 어느 프로젝트에서 실행할지 버튼으로 묻습니다.',
    runsInDefault: '프로젝트를 고르지 않은 새 작업 메시지는 기본 프로젝트에서 실행합니다.',
  },

  // documented: components/reference (Button): a button asks no question before its click is
  // delivered. The switch to automatic mode takes two taps on the card: the first asks, and the
  // second, on another button, is the click. recalled, to be measured: Discord lays the buttons
  // of a row out from the left, each as wide as its label, so the first button of the card that
  // asks stands where the first button of the card stood.
  confirmation: 'second_tap',

  // documented: reference (Snowflakes): the id of a message holds the time it was made, in
  // milliseconds since the first second of 2015 and in its upper bits. It is no decimal number of
  // seconds, and the adapter names a message in a thread by two ids: no id is read as a time.
  messageIdIsTime: false,

  // documented: events/gateway-events (Message Delete): the event carries the id of the message,
  // of its channel and of its server, and nothing of who wrote it.
  deletionNamesAuthor: false,

  // documented: resources/message (Edit Message): an edit rebuilds whom the message mentions.
  // recalled, to be measured: a client notifies for a mention when its message arrives, and not
  // when an edit adds one.
  editNotifies: false,
} as const satisfies ChatProfile;
