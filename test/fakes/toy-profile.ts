/**
 * The chat profile of a chat service that does not exist, and the judge of what that service
 * would act on.
 *
 * ## What it is for
 *
 * The core is to write for any chat service from the chat profile it is handed
 * (`src/core/profile.ts`). The toy differs from Slack's chat profile in everything the type
 * allows, so a builder that writes a Slack sign itself, reads a Slack size, or cuts a written
 * line in a way only Slack forgives builds something here that does not fit or is not harmless.
 *
 * ## The service
 *
 * - An at sign notifies. `@{100000000000000001}` mentions the user with that id, and an id is a
 *   1 followed by 17 digits.
 * - In a card line and in a fallback, text between U+27E8 and U+27E9 (two angle brackets of
 *   mathematics) is inline code, and an at sign inside a span that is closed does nothing. A
 *   span that is left open protects nothing: that is what makes a cut in the middle of a written
 *   line harmful here, where Slack forgives it. Two underscores on each side set text in bold.
 * - In a Markdown message nothing protects an at sign, code or not, and a closing square bracket
 *   directly in front of an opening parenthesis makes a link with a hidden target.
 * - Preformatted text ends at a run of three backticks, so the toy writes such a run with the
 *   full-width form of the backtick. No button asks a question before its click is delivered:
 *   a click that needs confirmation takes a second tap on the card.
 * - A message, a card, a line, a file name and an answer hold far less than on Slack, and the
 *   outbox may send faster.
 * - The id of a message is no time, whatever it looks like: a message says when it was sent
 *   (`InboundMessage.sentAt`), and one that does not say counts as late.
 * - A task is started by a line in the lobby of the service, and the sentences that say so are
 *   the toy's own.
 * - A deletion does not say who wrote the message, and a mention that an edit adds notifies
 *   nobody.
 *
 * ## The writers
 *
 * Every writer replaces the ampersand, the two angle brackets and the asterisk of untrusted text
 * by their full-width forms, so nothing the renderer wrote under this chat profile holds an
 * entity, a lone asterisk or a Slack mention, although hostile input holds all three. A card
 * line writes an at sign as `(at)`, so text grows; a code span of a card leaves the at sign as
 * it is and relies on being closed.
 *
 * ## Where it is deliberately strict
 *
 * `toySafety` reports every at sign of a card line or a fallback that stands outside a closed
 * span, also one that names nobody, and holds a Markdown text to being a fixed point of the
 * toy's neutraliser, as the fake chat holds Slack's Markdown to Slack's.
 */

import type { ChatProfile } from '../../src/core/profile.ts';
import type { Outgoing } from '../../src/core/types.ts';

/** The owner of a bridge under test with the toy: an id of the toy's shape, and synthetic. */
export const TOY_OWNER = '100000000000000001';

/** Somebody else on the toy service: a mention of this id is never the bridge's to write. */
export const TOY_STRANGER = '100000000000000002';

/** The two signs around inline code in a card line of the toy. */
export const TOY_SPAN_OPEN = '⟨';
export const TOY_SPAN_CLOSE = '⟩';

/**
 * What stands in for each sign the toy service reads, where untrusted text holds it: one
 * character each. The full-width form of the sign, and for the two signs of a span the
 * ornamental angle brackets U+276C and U+276D.
 */
const LOOK_ALIKE: Readonly<Record<string, string>> = {
  '&': '＆',
  '<': '＜',
  '>': '＞',
  '*': '＊',
  _: '＿',
  '@': '＠',
  '`': '｀',
  '[': '［',
  ']': '］',
  [TOY_SPAN_OPEN]: '❬',
  [TOY_SPAN_CLOSE]: '❭',
};

/** `text` with every character of `signs` replaced by its look-alike. */
function disguise(text: string, signs: string): string {
  let written = '';
  for (const char of text) written += signs.includes(char) ? (LOOK_ALIKE[char] ?? char) : char;
  return written;
}

/** A run of three or more backticks, which ends preformatted text on the toy service. */
const FENCE_RUN = /`{3,}/g;

/** `text` with every backtick of a run of three or more as its look-alike: the run ends no preformatted text. */
function unfenced(text: string): string {
  return text.replace(FENCE_RUN, (run) => disguise(run, '`'));
}

/** What a user id of the toy looks like: a 1, then 17 digits. */
const USER_ID = /^1\d{17}$/;

/** A mention of the toy with the id it names. */
const MENTION = /@\{([^}]*)\}/g;

/** Inline code of a card line that is closed. */
const CLOSED_SPAN = new RegExp(`${TOY_SPAN_OPEN}[^${TOY_SPAN_OPEN}${TOY_SPAN_CLOSE}]*${TOY_SPAN_CLOSE}`, 'g');

/** The signs `card.plain` removes: the header of a toy card is shown as it is written, and these act there. */
const NOT_PLAIN = new RegExp(`[@_${TOY_SPAN_OPEN}${TOY_SPAN_CLOSE}]`, 'g');

function neutralize(text: string): string {
  if (typeof text !== 'string') return '';
  // The at signs first: what stands in for one holds a parenthesis, which the second rule reads.
  return text.replaceAll('@', '(at)').replace(/\](?=\()/g, '] ');
}

/** A line whose last span was left open by a cut loses everything from the sign that opens it on. */
function afterCut(line: string): string {
  const open = line.lastIndexOf(TOY_SPAN_OPEN);
  return open === -1 || line.indexOf(TOY_SPAN_CLOSE, open) !== -1 ? line : `${line.slice(0, open)}…`;
}

/** The chat profile of the toy service. Every member differs from Slack's. */
export const toyProfile: ChatProfile = {
  limits: {
    markdownLength: 1200,
    card: {
      fallbackLength: 100,
      // Shorter than the longest header the renderer writes, so that the clip of a header is tried.
      headerLength: 30,
      lines: 10,
      lineLength: 200,
      codeLength: 500,
      buttons: 4,
      actionIdLength: 24,
      buttonValueLength: 40,
      confirmTitleLength: 0,
      confirmTextLength: 0,
      confirmButtonLength: 0,
      totalLength: 1000,
    },
    fenceInCode: false,
    fileNameLength: 24,
  },

  answer: { chunkLength: 500, maxChunks: 2 },

  card: {
    bold: (inner) => `__${inner}__`,
    inert: (text) => disguise(text, `&<>*_${TOY_SPAN_OPEN}${TOY_SPAN_CLOSE}`).replaceAll('@', '(at)'),
    code: (text) =>
      `${TOY_SPAN_OPEN}${disguise(text, `&<>*${TOY_SPAN_OPEN}${TOY_SPAN_CLOSE}`)}${TOY_SPAN_CLOSE}`,
    afterCut,
    plain: (text) => text.replace(NOT_PLAIN, ''),
    unfenced,
  },

  markdown: {
    inert: (text) => disguise(text, '&<>*`_[]').replaceAll('@', '(at)'),
    code: (text) => `\`\`${disguise(text, '&<>*`@')}\`\``,
  },

  neutralize,

  mention: {
    isUserId: (id) => typeof id === 'string' && USER_ID.test(id),
    write: (id) => `@{${id}}`,
    longest: 21,
    room: 24,
  },

  pace: { postIntervalMs: 250, activityIntervalMs: 700, activityPerSessionMs: 300, activityPerMinute: 12 },

  formattingRule:
    'Write short paragraphs and plain lists. Tables are not drawn, and a name with an at sign in front of it reaches nobody.',

  taskPlace: {
    starts: '장난감 서비스의 로비에 글을 쓰면 새 작업이 시작됩니다.',
    withoutProject:
      '프로젝트를 고르지 않은 로비 글은 프로젝트가 하나면 거기서 실행하고, 여러 개면 버튼으로 묻습니다.',
    asksForProject: '프로젝트를 고르지 않은 로비 글에는 버튼으로 프로젝트를 묻습니다.',
    runsInDefault: '프로젝트를 고르지 않은 로비 글은 기본 프로젝트에서 실행합니다.',
  },

  confirmation: 'second_tap',

  messageIdIsTime: false,

  deletionNamesAuthor: false,

  editNotifies: false,
};

/** The ids `text` mentions, read as the toy service reads all of it. */
function mentioned(text: string): string[] {
  return [...text.matchAll(MENTION)].map((match) => match[1] ?? '');
}

/** What the toy service would act on in a line or a fallback of a card: what stands outside its closed spans. */
function lineProblems(what: string, text: string, owner: string): string[] {
  const live = text.replace(CLOSED_SPAN, '');
  const problems = live.includes('@') ? [`${what} holds an at sign outside a closed span`] : [];
  for (const id of new Set(mentioned(live))) {
    if (id !== owner) problems.push(`${what} mentions ${id}, who is not the owner`);
  }
  return problems;
}

function cardProblems(fallback: string, lines: readonly string[], owner: string): string[] {
  const mention = toyProfile.mention.write(owner);
  const problems = lineProblems('the card fallback', fallback, owner);
  for (const [index, line] of lines.entries()) {
    // The mention of the owner at the start of a line is the one at sign the bridge writes.
    const rest = line === mention ? '' : line.startsWith(`${mention} `) ? line.slice(mention.length) : line;
    problems.push(...lineProblems(`card line ${index + 1}`, rest, owner));
  }
  return problems;
}

function markdownProblems(text: string, owner: string): string[] {
  const mention = toyProfile.mention.write(owner);
  const behind = text.charAt(mention.length);
  const led = text.startsWith(mention) && (behind === '\n' || behind === ' ');
  const rest = led ? text.slice(mention.length + 1) : text;
  const problems: string[] = [];
  if (neutralize(rest) !== rest) {
    problems.push('Markdown is not inert: the neutraliser of the toy would rewrite it');
  } else if (led && neutralize(text) !== `${neutralize(mention)}${behind}${rest}`) {
    problems.push('the mention in front changes how the text behind it is read');
  }
  for (const id of new Set(mentioned(rest))) {
    if (id !== owner) problems.push(`it mentions ${id}, who is not the owner`);
  }
  return problems;
}

/**
 * What the toy service would act on in a message that the bridge must never have sent, one
 * sentence for each finding; nothing when the message is safe to post there.
 *
 * - A card: in the fallback and in each line, an at sign outside a closed span is a problem, and
 *   so is a mention of anybody but the owner there. The mention of the owner at the start of a
 *   line, alone or followed by a space, is the one exception.
 * - Markdown: once one leading mention of the owner is taken off (the token, then a line break
 *   or a space), the text is a fixed point of the toy's neutraliser, and neutralising the
 *   message as it is posted changes that mention and nothing else. Nobody else is mentioned.
 *
 * @param message A message that `outgoingProblem` accepts with the toy's limits.
 * @param owner The user id of the owner.
 */
export function toySafety(message: Outgoing, owner: string): string[] {
  if (message.kind === 'markdown') return markdownProblems(message.text, owner);
  return cardProblems(message.card.fallback, message.card.lines, owner);
}
