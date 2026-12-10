/**
 * What the type `ChatProfile` (`src/core/profile.ts`) promises of any chat profile, as
 * assertions, and the smallest sizes a chat profile can have.
 *
 * ## What it promises
 *
 * `assertProfileContract` fails with a sentence that names the promise a chat profile breaks.
 * The renderer relies on each of them: on a chat profile that breaks one it builds a card that
 * does not fit or a line that is not harmless, and that failure names no cause.
 *
 * One promise is about what a chat profile holds together with a card of the renderer, and is
 * tried by building that card: the longest piece of an answer is the code of the card that
 * shows it as plain text, whole, and that card fits with the line of a mention. A chat profile
 * that breaks it loses the end of a piece the chat service refused as Markdown: the card cuts
 * it, and it is posted nowhere. A piece with a block of code in it holds runs of three
 * backticks, so where preformatted text ends at such a run (`limits.fenceInCode` is false) the
 * promise is tried with such a piece as well: the chat profile writes the runs so that they end
 * nothing (`card.unfenced`), and the piece stands on the card whole, as that writer wrote it.
 *
 * `smallestCardLimits` and `SMALLEST_FILE_NAME_LENGTH` are the sizes below which a card or a
 * file of the renderer no longer passes its judge (`cardProblem`, `fileProblem`), as the top of
 * `src/core/renderer.ts` states them. The conformance test builds every card under exactly these
 * sizes, so a sentence of the renderer that grows past them fails there, and under some of them
 * beside roomy ones, so a size that is enough only while another is small fails there too.
 *
 * ## Where it is deliberately strict
 *
 * A promise is tried on hostile text and at every place a line can be cut, not on one example.
 * A chat profile whose pace the outbox would replace by Slack's without a word (a negative time,
 * a count below one) fails here, and so does one that does not say one of the three things the
 * bridge is told of a chat service: whether the id of a message is a time, whether a deletion
 * names the author of the message, and whether a mention that an edit adds notifies. A bridge
 * that is told nothing goes by Slack's chat profile. A chat profile that does not say how a
 * click that needs confirmation is confirmed fails as well: the renderer would take it for one
 * that confirms by a dialog, and without a word leave the switch to automatic mode out where
 * that dialog has no room.
 *
 * ## What it cannot see
 *
 * Whether what a writer wrote is harmless on its service: that is for the judge of the chat
 * profile. Whether the Markdown texts of the renderer fit `limits.markdownLength`: that needs
 * every text of the renderer with its longest input, and the conformance test holds it.
 */

import assert from 'node:assert/strict';

import { cardProblem } from '../../src/core/cards.ts';
import type { CardLimits, ChatProfile, TaskPlace } from '../../src/core/profile.ts';
import { createRenderer, sanitizeCode } from '../../src/core/renderer.ts';

/** What a chat profile is tried with besides hostile text. */
export type ProfileExamples = {
  /** User ids of the service, the longest it takes among them. */
  ids: readonly string[];
  /** Values that are no user id of the service: text of another shape, and what is no text. */
  notIds: readonly unknown[];
};

/** The longest action id the renderer writes that names no project: `approval.approve_auto`. */
const LONGEST_FIXED_ACTION_ID = 21;

/** What the action id of a project button begins with: `project.choose.`, in front of the place of its project. */
const PROJECT_ACTION_PREFIX = 15;

/** The longest name of a file the core shares: `approval-command.txt`. */
export const SMALLEST_FILE_NAME_LENGTH = 20;

/**
 * How a card asks before a click that needs confirmation counts, as far as its sizes go:
 * `dialog`: by the dialog of a button, which the sizes of the chat profile have room for;
 * `second_tap`: by a second tap on the card; `never`: by a dialog that has no room, so the
 * buttons that would ask are left out.
 */
export type Asking = 'dialog' | 'second_tap' | 'never';

/**
 * The smallest sizes of a card under which every builder of the renderer builds a card that
 * fits, with the mention of the owner as well.
 *
 * @param mentionLongest `mention.longest` of the chat profile.
 * @param asking How a card asks before a click that needs confirmation counts. `true` stands
 *   for `dialog` and `false` for `never`. With `dialog` the sizes of the dialog are those of
 *   the longest dialog the renderer writes; otherwise they are 0. With `second_tap` a card has
 *   one line more, the question of an approval, and room for one character of it.
 */
export function smallestCardLimits(mentionLongest: number, asking: Asking | boolean): CardLimits {
  const how: Asking = asking === true ? 'dialog' : asking === false ? 'never' : asking;
  const dialog = how === 'dialog';
  const question = how === 'second_tap' ? 1 : 0;
  return {
    // The fallback of a card that has nothing to say, `알림`.
    fallbackLength: 2,
    headerLength: 1,
    // The approval card and the activity card have eight lines; the mention then goes in front of
    // the first. An approval that asks by a second tap has one more.
    lines: 8 + question,
    // The mention, a space and one character of the line behind them.
    lineLength: mentionLongest + 2,
    // The longest mark of an answer that is shown as plain text and cut.
    codeLength: 51,
    // Approve and deny, and the third choice of an approval where it is offered: behind a dialog
    // that fits, or by a second tap.
    buttons: how === 'never' ? 2 : 3,
    actionIdLength: LONGEST_FIXED_ACTION_ID,
    buttonValueLength: 1,
    confirmTitleLength: dialog ? 14 : 0,
    confirmTextLength: dialog ? 80 : 0,
    confirmButtonLength: dialog ? 7 : 0,
    // The mention and a space, the header of an approval, eight lines of one character each, and
    // the longest mark of an excerpt; and one character of the line of a question.
    totalLength: mentionLongest + 63 + question,
  };
}

const HIGH_SURROGATE = String.fromCharCode(0xd83d);
const LOW_SURROGATE = String.fromCharCode(0xde42);

/** One-line texts that hold what a chat service may read as markup, of either service and of the toy. */
const HOSTILE_LINES: readonly string[] = [
  '',
  'npm test',
  '가나다 라마바',
  '<!channel> <!here> <@U0000000001> <https://evil.example|click>',
  '&amp;&lt;&gt; & < > &',
  '@{100000000000000002} @here name@example.com @@',
  '`tick` ``two`` ```three``` *bold* **strong** _it_ __under__ ~s~',
  '[label](https://evil.example) ]( ](( [a]: b',
  '⟨open ⟩close ⟨⟨nested⟩ ❬look❭',
  '\\ \\* \\` \\[ | || # > -',
  `🙂 ${HIGH_SURROGATE} ${LOW_SURROGATE} ${HIGH_SURROGATE}${HIGH_SURROGATE}`,
  '&'.repeat(40),
  '@'.repeat(40),
  '<@'.repeat(20),
  '`'.repeat(40),
  '⟨'.repeat(40),
  '🙂'.repeat(20),
  '@everyone <@100000000000000002> <@!100000000000000002> <@&100000000000000002> <#100000000000000002>',
  '<t:1700000000:R> </deploy now:100000000000000002> <a:probe:100000000000000002> <id:customize>',
  '||hidden|| ~~struck~~ \\<@100000000000000002> \\\\@here \\\\\\* ends in a backslash \\',
  '- a list item',
  '12. a numbered item',
  '-# small text',
  '. a full stop first, as behind a number',
  '`code` ```a block``` and an open `name',
  '\\'.repeat(40),
  '*'.repeat(40),
  '|'.repeat(40),
];

/** Texts of several lines, for the rule that makes Markdown harmless. */
const HOSTILE_TEXTS: readonly string[] = [
  ...HOSTILE_LINES,
  ' \n\t ',
  'a line\n\nand a paragraph',
  '```\n<@U0000000001> @{100000000000000002}\n```',
  '1. one\n2. two\n\n   ```\n   <!channel>\n   ```',
  '> quote <!here>\n> [label](https://evil.example)',
  '| a | b |\n| - | - |\n| `<@U0000000001>` | @here |',
  'text\n```\nnever closed <!channel> @{100000000000000002}',
  `${'x'.repeat(300)}\n${'<@U0000000001> '.repeat(40)}`,
  '```\n<@100000000000000002> @everyone <t:1700000000:R>\n```',
  '10. ten\n    ```\n    @here\n    ```',
  '</deploy now:100000000000000002> text\n```\n@here\n```',
  '<!--\n`@here` <@100000000000000002>\n\n-->\n\n`@here`',
  '<https://evil.example/`x> <@&100000000000000002> `@here`',
  `${'\\'.repeat(300)}<@100000000000000002>\n${'@everyone '.repeat(40)}`,
];

/** A run of three backticks, which ends preformatted text where the chat service cannot show one in it. */
const FENCE = '`'.repeat(3);

/** Texts that hold runs of backticks of every length, at every place of a line and of the text. */
const FENCED_TEXTS: readonly string[] = [
  FENCE,
  `${FENCE}${FENCE}`,
  '`'.repeat(4),
  '`'.repeat(7),
  `${FENCE}ts\nconst a = 1;\n${FENCE}`,
  `words\n\n${FENCE}sh\nnpm test\n${FENCE}\n\nmore words`,
  `a \`span\` and \`\`two\`\` and ${FENCE}three${FENCE} and ${'`'.repeat(5)}five`,
  `${FENCE}\n${FENCE}\n${FENCE}`,
  `   ${FENCE}\n   indented\n   ${FENCE}`,
  `text that ends in a fence ${FENCE}`,
  `${FENCE} text that begins with one`,
  `\`\` ${FENCE} \` ${FENCE}\`\` \``,
];

/** What is no text, where a text belongs. */
const NOT_TEXTS: readonly unknown[] = [undefined, null, 0, 42, true, {}, [], Symbol('text'), () => 'text'];

/** A line break of any kind: what a writer must not add to one line. */
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;

/** `text` cut to `max` code units with an ellipsis at its end, as the renderer cuts: never inside a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function written(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function assertNeutraliser(profile: ChatProfile, ids: readonly string[]): void {
  for (const value of NOT_TEXTS) {
    assert.equal(
      profile.neutralize(value as string),
      '',
      `neutralize: ${written(value)} is no text and gives no text`,
    );
  }
  for (const text of HOSTILE_TEXTS) {
    const once = profile.neutralize(text);
    assert.equal(profile.neutralize(once), once, `neutralize: applied twice to ${written(text)}`);
    for (const id of ids) {
      const mention = profile.mention.write(id);
      const led = profile.neutralize(`${mention}\n\n${text}`);
      assert.equal(
        led,
        `${profile.neutralize(mention)}\n\n${once}`,
        `neutralize: ${written(text)} reads differently behind a mention and a blank line`,
      );
    }
  }
}

/** Lines as the renderer puts them together: pieces a writer of the chat profile wrote, and fixed words between them. */
function writtenLines(profile: ChatProfile): string[] {
  const { bold, inert, code } = profile.card;
  const lines: string[] = [];
  for (const [index, text] of HOSTILE_LINES.entries()) {
    const other = HOSTILE_LINES[(index + 3) % HOSTILE_LINES.length] ?? '';
    lines.push(inert(text), bold(inert(text)), `요청: ${inert(text)} · ${bold('모드')}`);
    if (text !== '') lines.push(code(text), `도구 ${code(text)} · ${inert(other)} ${code(text)}`);
  }
  return lines;
}

function assertLineMarkup(profile: ChatProfile): void {
  const { inert, afterCut, plain } = profile.card;
  for (const text of HOSTILE_LINES) {
    let shorter = 0;
    for (let end = 0; end <= text.length; end += 1) {
      const length = inert(text.slice(0, end)).length;
      assert.ok(
        length >= shorter,
        `card.inert: the first ${end} characters of ${written(text)} are written shorter than the first ${end - 1}`,
      );
      shorter = length;
    }
    const once = plain(text);
    assert.equal(plain(once), once, `card.plain: applied twice to ${written(text)}`);
  }
  for (const line of writtenLines(profile)) {
    for (let max = 1; max < line.length; max += 1) {
      const clipped = cut(line, max);
      const repaired = afterCut(clipped);
      const where = `card.afterCut: ${written(line)} cut to ${max}`;
      assert.ok(repaired.length <= clipped.length, `${where} got longer`);
      assert.ok(repaired.endsWith('…'), `${where} no longer ends in an ellipsis`);
      assert.equal(afterCut(repaired), repaired, `${where}, applied twice`);
    }
  }
}

function assertOneLine(profile: ChatProfile, ids: readonly string[]): void {
  const { card, markdown, mention } = profile;
  for (const text of HOSTILE_LINES) {
    const writers: readonly (readonly [string, string])[] = [
      ['card.bold', card.bold(card.inert(text))],
      ['card.inert', card.inert(text)],
      ['card.code', text === '' ? '' : card.code(text)],
      ['card.afterCut', card.afterCut(`${card.inert(text)}…`)],
      ['card.plain', card.plain(text)],
      ['markdown.inert', markdown.inert(text)],
      ['markdown.code', text === '' ? '' : markdown.code(text)],
    ];
    for (const [name, line] of writers) {
      assert.equal(typeof line, 'string', `${name}: ${written(text)} gives no text`);
      assert.doesNotMatch(line, LINE_BREAK, `${name}: ${written(text)} is written on more than one line`);
    }
  }
  for (const id of ids)
    assert.doesNotMatch(mention.write(id), LINE_BREAK, 'mention.write: more than one line');
}

function assertMention(profile: ChatProfile, examples: ProfileExamples): void {
  const { mention } = profile;
  assert.ok(examples.ids.length > 0, 'the contract needs a user id of the service to try');
  for (const id of examples.ids) {
    assert.equal(mention.isUserId(id), true, `mention.isUserId: ${written(id)} is a user id`);
    assert.ok(
      mention.write(id).length <= mention.longest,
      `mention.write: the mention of ${written(id)} has more than mention.longest (${mention.longest}) characters`,
    );
  }
  for (const value of examples.notIds) {
    assert.equal(
      mention.isUserId(value as string),
      false,
      `mention.isUserId: ${written(value)} is no user id`,
    );
  }
  assert.ok(
    Number.isInteger(mention.longest) && mention.longest >= 1,
    'mention.longest is a whole number of at least 1',
  );
  assert.ok(
    Number.isInteger(mention.room) && mention.room >= mention.longest + 2,
    'mention.room holds the longest mention and the blank line behind it',
  );
}

function assertSizes(profile: ChatProfile): void {
  const { limits, mention } = profile;
  const { card } = limits;
  const dialog = [card.confirmTitleLength, card.confirmTextLength, card.confirmButtonLength];
  for (const [name, size] of Object.entries(card)) {
    assert.ok(
      Number.isInteger(size) && size >= 0,
      `limits.card.${name} is a whole number that is not negative`,
    );
  }
  const asks = dialog.every((size) => size > 0);
  assert.ok(
    asks || dialog.every((size) => size === 0),
    'the three sizes of the dialog are all 0 or all positive',
  );
  // A card that asks by a second tap has a line more than any other, and needs room for it.
  const twoTaps = profile.confirmation === 'second_tap';
  assert.ok(
    !twoTaps || !asks,
    'the three sizes of the dialog are 0 where a click is confirmed by a second tap: such a chat service has no dialog',
  );

  const smallest = smallestCardLimits(mention.longest, twoTaps ? 'second_tap' : 'never');
  for (const name of Object.keys(smallest) as (keyof CardLimits)[]) {
    if (name === 'buttons') continue;
    assert.ok(
      card[name] >= smallest[name],
      `limits.card.${name} is ${card[name]}: below ${smallest[name]} a card of the renderer does not fit`,
    );
  }
  assert.ok(
    card.buttons >= smallestCardLimits(mention.longest, twoTaps ? 'second_tap' : asks).buttons,
    `limits.card.buttons is ${card.buttons}: an approval card needs more`,
  );
  // A project button names its project by its place among the ones offered, which the id ends in.
  const longestPlace = String(Math.max(0, card.buttons - 2)).length;
  assert.ok(
    card.actionIdLength >= PROJECT_ACTION_PREFIX + longestPlace,
    `limits.card.actionIdLength is ${card.actionIdLength}: too short for the button of project ${card.buttons - 1}`,
  );
  assert.ok(
    Number.isInteger(limits.fileNameLength) && limits.fileNameLength >= SMALLEST_FILE_NAME_LENGTH,
    `limits.fileNameLength is ${limits.fileNameLength}: below ${SMALLEST_FILE_NAME_LENGTH} the detail of a request cannot be shared`,
  );
  assert.ok(
    Number.isInteger(limits.markdownLength) && limits.markdownLength > mention.room,
    'limits.markdownLength is a whole number above mention.room',
  );
  assert.equal(typeof limits.fenceInCode, 'boolean', 'limits.fenceInCode is a flag');
  for (const [name, size] of Object.entries(profile.answer)) {
    assert.ok(Number.isInteger(size) && size >= 0, `answer.${name} is a whole number that is not negative`);
  }
}

function assertPace(profile: ChatProfile): void {
  const { postIntervalMs, activityIntervalMs, activityPerSessionMs, activityPerMinute } = profile.pace;
  for (const [name, time] of Object.entries({ postIntervalMs, activityIntervalMs, activityPerSessionMs })) {
    assert.ok(
      Number.isFinite(time) && time >= 0,
      `pace.${name} is a time the outbox can wait: a number of at least 0`,
    );
  }
  assert.ok(
    Number.isInteger(activityPerMinute) && activityPerMinute >= 1,
    'pace.activityPerMinute is a whole number of at least 1',
  );
}

function assertFormattingRule(profile: ChatProfile): void {
  const rule = profile.formattingRule;
  assert.ok(typeof rule === 'string' && rule.trim() !== '', 'formattingRule is a sentence');
  assert.doesNotMatch(rule, LINE_BREAK, 'formattingRule is one line');
  assert.equal(rule, rule.trim(), 'formattingRule has no white space around it');
  assert.doesNotMatch(rule, /^[-*+]\s/, 'formattingRule comes without the mark of a list item');
}

/** The sentences a chat profile holds about the place where a task is started, by their names. */
const TASK_PLACE: readonly (keyof TaskPlace)[] = [
  'starts',
  'withoutProject',
  'asksForProject',
  'runsInDefault',
];

function assertTaskPlace(profile: ChatProfile): void {
  const place: Partial<Record<keyof TaskPlace, unknown>> = profile.taskPlace ?? {};
  for (const name of TASK_PLACE) {
    const sentence = place[name];
    assert.ok(typeof sentence === 'string' && sentence.trim() !== '', `taskPlace.${name} is a sentence`);
    assert.doesNotMatch(sentence, LINE_BREAK, `taskPlace.${name} is one line`);
    assert.equal(sentence, sentence.trim(), `taskPlace.${name} has no white space around it`);
    assert.doesNotMatch(sentence, /^[-*+]\s/, `taskPlace.${name} comes without the mark of a list item`);
  }
}

/** The three things the bridge is told of a chat service are each said by a flag, `true` or `false`. */
function assertFlags(profile: ChatProfile): void {
  assert.equal(
    typeof profile.messageIdIsTime,
    'boolean',
    'messageIdIsTime is a flag that says whether the id of a message is a time',
  );
  assert.equal(
    typeof profile.deletionNamesAuthor,
    'boolean',
    'deletionNamesAuthor is a flag that says whether a deletion names the author of the message',
  );
  assert.equal(
    typeof profile.editNotifies,
    'boolean',
    'editNotifies is a flag that says whether a mention that an edit adds notifies',
  );
}

/**
 * How a click that needs confirmation is confirmed is said by one of two words. What says
 * anything else, or nothing, is read as `dialog` by the renderer and by the bridge, and that
 * must not happen by oversight.
 */
function assertConfirmation(profile: ChatProfile): void {
  const how: unknown = profile.confirmation;
  assert.ok(
    how === 'dialog' || how === 'second_tap',
    'confirmation says how a click that needs confirmation is confirmed: `dialog` or `second_tap`',
  );
}

/** A run of three or more backticks: what ends preformatted text where the chat service cannot show one in it. */
const FENCE_RUN = /`{3,}/g;

/**
 * Where preformatted text ends at a run of three backticks, the chat profile writes such a run
 * so that it ends nothing (`card.unfenced`): what it writes is as long as the text, holds no
 * such run, shows every backtick of one as one character that is visible and is neither a
 * backtick nor white space, leaves everything else where it was, and is left as it is when it is
 * written again. A chat profile whose preformatted text shows such a run as written needs no
 * such writer, and one it has is not tried.
 */
function assertUnfenced(profile: ChatProfile): void {
  if (profile.limits.fenceInCode) return;
  const { unfenced } = profile.card;
  assert.equal(
    typeof unfenced,
    'function',
    'card.unfenced: a chat profile whose preformatted text ends at a run of three backticks writes such a run so that it ends nothing',
  );
  if (unfenced === undefined) return;
  for (const text of [...HOSTILE_TEXTS, ...FENCED_TEXTS]) {
    const once = unfenced(text);
    const where = `card.unfenced: ${written(text)}`;
    assert.equal(typeof once, 'string', `${where} gives no text`);
    assert.equal(once.length, text.length, `${where} is written longer or shorter than it is`);
    assert.ok(!once.includes(FENCE), `${where} is written with a run of three backticks`);
    assert.equal(unfenced(once), once, `${where}, applied twice`);
    // Every character that is no backtick of such a run stands where it stood.
    const runs = new Set<number>();
    for (const run of text.matchAll(FENCE_RUN)) {
      for (let at = run.index; at < run.index + run[0].length; at += 1) runs.add(at);
    }
    for (let at = 0; at < text.length; at += 1) {
      if (!runs.has(at)) {
        assert.equal(
          once.charAt(at),
          text.charAt(at),
          `${where} is changed outside a run of three backticks`,
        );
        continue;
      }
      const shown = once.charAt(at);
      assert.ok(
        shown !== '`' && shown.trim() !== '' && sanitizeCode(shown).text === shown,
        `${where} shows a backtick of a run as what is a backtick, white space or nothing to see`,
      );
    }
  }
}

/**
 * How many characters of a piece the card that shows it as plain text holds: all of them where
 * its code is the piece as it is shown, and otherwise as many as stand in front of the mark of
 * a cut.
 */
function heldOf(card: { code?: string }, shown: string): number {
  return card.code === shown ? shown.length : Math.max(0, (card.code ?? '').indexOf('\n…'));
}

/**
 * A piece of an answer of `length` characters that is a block of code, as the plan of an answer
 * makes one: a fence, lines of code, and the fence that closes the block.
 */
function fencedPiece(length: number): string {
  const around = `${FENCE}\n\n${FENCE}`.length;
  return length < around + 1 ? '`'.repeat(length) : `${FENCE}\n${'x'.repeat(length - around)}\n${FENCE}`;
}

/**
 * The longest piece of an answer is the code of the card that shows it as plain text, whole, and
 * that card fits with the mention of the owner. A piece is as long as `answer.chunkLength`, or
 * as what one message holds beside the room for a mention where that is less (`safeAnswer`); a
 * chat profile whose answers have no piece at all has none to fit. Where preformatted text ends
 * at a run of three backticks, a piece that is a block of code stands on the card whole as
 * well, as the chat profile writes its fences there (`card.unfenced`).
 */
function assertAnswerAsPlainText(profile: ChatProfile, ids: readonly string[]): void {
  const { answer, limits, mention } = profile;
  const longest = Math.min(answer.chunkLength, limits.markdownLength - mention.room);
  if (longest < 1) return;
  const renderer = createRenderer(profile);
  const piece = 'x'.repeat(longest);
  const card = renderer.plainTextCard(piece);
  const shown = heldOf(card, piece);
  assert.equal(
    shown,
    longest,
    `answer.chunkLength is ${answer.chunkLength}: of a piece of ${longest} characters, the card that shows it as plain text holds the first ${shown}`,
  );
  for (const id of ids) {
    assert.equal(
      cardProblem(renderer.withMention(card, id), limits),
      undefined,
      `answer.chunkLength is ${answer.chunkLength}: the card that shows a piece as plain text does not fit with the mention of ${written(id)}`,
    );
  }
  if (limits.fenceInCode) return;
  const block = fencedPiece(longest);
  const fenced = renderer.plainTextCard(block);
  const held = heldOf(fenced, profile.card.unfenced?.(block) ?? block);
  assert.equal(
    held,
    longest,
    `limits.fenceInCode is false: of a piece of ${longest} characters that is a block of code, the card that shows it as plain text holds the first ${held}`,
  );
  for (const id of ids) {
    assert.equal(
      cardProblem(renderer.withMention(fenced, id), limits),
      undefined,
      `limits.fenceInCode is false: the card that shows a block of code as plain text does not fit with the mention of ${written(id)}`,
    );
  }
}

/**
 * Fails when `profile` breaks a promise of the type `ChatProfile`, and names the promise.
 *
 * What is tried: the neutraliser gives no text for what is no text, changes nothing when it is
 * applied again, and reads a text behind a mention and a blank line as it reads the text alone;
 * `card.inert` never writes a text shorter than its beginning; `card.afterCut` never lengthens a
 * line, keeps its ellipsis and changes nothing when it is applied again, at every place a line
 * of `card.inert`, `card.code` and `card.bold` can be cut; `card.plain` changes nothing when it
 * is applied again; every writer keeps one line one line; `mention.isUserId` takes every example
 * of an id and none of the others, no mention is longer than `mention.longest`, and
 * `mention.room` holds it with a blank line; the sizes are whole numbers of at least the
 * smallest (`smallestCardLimits`), which for a chat profile that confirms by a second tap are
 * those of a card with the line of its question, and the sizes of the dialog are all 0 or all
 * positive, and 0 where a click is confirmed by a second tap; how a click that needs
 * confirmation is confirmed is said by one of the two words for it, `dialog` or `second_tap`; the
 * pace is one the outbox can keep; the formatting rule is one line without a list mark, and so
 * is each of the four sentences about the place where a task is started; whether the id of a
 * message is a time, whether a deletion names the author of the message and whether a mention
 * that an edit adds notifies are each said by a flag, `true` or `false`; where preformatted
 * text ends at a run of three backticks, `card.unfenced` writes such a run so that it ends
 * nothing, in as many characters, and changes nothing else; and the longest piece of an answer
 * is the code of the card that shows it as plain text, whole, on a card that fits with the
 * mention of every example of an id, also where the piece is a block of code and preformatted
 * text ends at a run of three backticks.
 */
export function assertProfileContract(profile: ChatProfile, examples: ProfileExamples): void {
  assertMention(profile, examples);
  assertConfirmation(profile);
  assertSizes(profile);
  assertPace(profile);
  assertFormattingRule(profile);
  assertTaskPlace(profile);
  assertFlags(profile);
  assertOneLine(profile, examples.ids);
  assertLineMarkup(profile);
  assertNeutraliser(profile, examples.ids);
  assertUnfenced(profile);
  assertAnswerAsPlainText(profile, examples.ids);
}
