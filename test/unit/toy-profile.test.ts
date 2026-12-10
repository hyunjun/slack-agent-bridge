/**
 * The toy chat profile keeps the promises of the type, differs from Slack's in every member, and
 * its judge finds what it is there to find. The conformance test stands on both.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type CardLimits, type ChatProfile, slackProfile, type TaskPlace } from '../../src/core/profile.ts';
import type { Card, Outgoing } from '../../src/core/types.ts';
import { assertProfileContract } from '../fakes/profile-contract.ts';
import {
  TOY_OWNER,
  TOY_SPAN_CLOSE,
  TOY_SPAN_OPEN,
  TOY_STRANGER,
  toyProfile,
  toySafety,
} from '../fakes/toy-profile.ts';

const MENTION = toyProfile.mention.write(TOY_OWNER);

/** Text that is hostile to Slack and to the toy at once. */
const HOSTILE = `<!channel> <@U0000000001> &amp; *bold* @{${TOY_STRANGER}} @here _it_ ${TOY_SPAN_OPEN}x${TOY_SPAN_CLOSE} \`t\` [a](b)`;

function card(lines: string[], fallback: string = 'a card'): Outgoing {
  const of: Card = { fallback, lines };
  return { kind: 'card', card: of };
}

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

/** `text` cut to `max` characters with an ellipsis at its end, as the renderer cuts a line. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

describe('the toy chat profile', () => {
  it('keeps every promise a chat profile makes', () => {
    assertProfileContract(toyProfile, {
      ids: [TOY_OWNER, TOY_STRANGER],
      notIds: [
        '',
        '1',
        'U0000000001',
        '200000000000000001',
        `${TOY_OWNER}0`,
        ` ${TOY_OWNER}`,
        42,
        undefined,
        null,
      ],
    });
  });

  it("differs from Slack's chat profile in every size", () => {
    const sizes = (profile: typeof toyProfile): Record<string, unknown> => ({
      ...profile.limits.card,
      markdownLength: profile.limits.markdownLength,
      fenceInCode: profile.limits.fenceInCode,
      fileNameLength: profile.limits.fileNameLength,
      ...profile.answer,
      ...profile.pace,
      longest: profile.mention.longest,
      room: profile.mention.room,
      formattingRule: profile.formattingRule,
      ...profile.taskPlace,
      confirmation: profile.confirmation,
      messageIdIsTime: profile.messageIdIsTime,
      deletionNamesAuthor: profile.deletionNamesAuthor,
      editNotifies: profile.editNotifies,
    });
    const slack = sizes(slackProfile);
    for (const [name, value] of Object.entries(sizes(toyProfile))) {
      assert.notEqual(value, slack[name], `${name} is Slack's`);
    }
  });

  it("writes bold, inline code, inert text, a plain name and a mention in another way than Slack's", () => {
    const writers = (profile: typeof toyProfile): Record<string, string> => ({
      bold: profile.card.bold('x'),
      code: profile.card.code('x'),
      inert: profile.card.inert(HOSTILE),
      afterCut: profile.card.afterCut(`a ${TOY_SPAN_OPEN}b &am…`),
      plain: profile.card.plain('mac_mini@home & co'),
      markdownInert: profile.markdown.inert(HOSTILE),
      markdownCode: profile.markdown.code('x'),
      neutralize: profile.neutralize(HOSTILE),
      mention: profile.mention.write(TOY_OWNER),
    });
    const slack = writers(slackProfile);
    for (const [name, text] of Object.entries(writers(toyProfile))) {
      assert.notEqual(text, slack[name], `${name} writes what Slack's writes`);
    }
    assert.equal(slackProfile.mention.isUserId(TOY_OWNER), false);
    assert.equal(toyProfile.mention.isUserId('U0000000001'), false);
  });

  it('writes no entity, no asterisk, no angle bracket and no at sign into inert text of a card line', () => {
    const line = toyProfile.card.inert(HOSTILE);
    assert.doesNotMatch(line, /[&<>*@_]/);
    assert.ok(!line.includes(TOY_SPAN_OPEN) && !line.includes(TOY_SPAN_CLOSE), 'a sign of a span');
    assert.ok(line.length > HOSTILE.length, 'text grows where it holds an at sign');
  });

  it('closes inline code of a card line, and leaves the at sign inside as it is', () => {
    const span = toyProfile.card.code(HOSTILE);
    assert.ok(span.startsWith(TOY_SPAN_OPEN) && span.endsWith(TOY_SPAN_CLOSE));
    assert.equal(span.length, HOSTILE.length + 2);
    assert.ok(span.includes(`@{${TOY_STRANGER}}`));
    assert.doesNotMatch(span, /[&<>*]/);
    assert.equal(span.split(TOY_SPAN_OPEN).length, 2, 'one sign that opens');
    assert.equal(span.split(TOY_SPAN_CLOSE).length, 2, 'one sign that closes');
  });

  it('removes the at sign, the underscore and the two signs of a span from a name for a header, and nothing else', () => {
    const { plain } = toyProfile.card;
    assert.equal(
      plain(`mac_mini@home ${TOY_SPAN_OPEN}x${TOY_SPAN_CLOSE} & <co> *y* ~z~`),
      'macminihome x & <co> *y* ~z~',
    );
    assert.equal(plain('mac-mini.local (2)'), 'mac-mini.local (2)');
  });

  it('removes a span that a cut left open, from the sign that opens it on', () => {
    const { afterCut, code } = toyProfile.card;
    assert.equal(afterCut(`도구 ${TOY_SPAN_OPEN}npm te…`), '도구 …');
    assert.equal(afterCut(`${code('a')} · ${TOY_SPAN_OPEN}b…`), `${code('a')} · …`);
    assert.equal(afterCut(`${code('a')} · ${code('b')} c…`), `${code('a')} · ${code('b')} c…`);
    assert.equal(afterCut('no span…'), 'no span…');
  });

  it('writes a run of three backticks or more for preformatted text with full-width backticks, one for each, and nothing else: Slack has no such writer', () => {
    const { unfenced } = toyProfile.card;
    assert.ok(unfenced);
    const fence = '`'.repeat(3);
    assert.equal(unfenced(`${fence}sh\nnpm test\n${fence}`), '｀｀｀sh\nnpm test\n｀｀｀');
    assert.equal(unfenced(`a ${'`'.repeat(5)} b`), 'a ｀｀｀｀｀ b');
    assert.equal(unfenced(`\`one\` \`\`two\`\` ${HOSTILE}`), `\`one\` \`\`two\`\` ${HOSTILE}`);
    assert.equal(unfenced(''), '');
    assert.equal(toyProfile.limits.fenceInCode, false);
    assert.equal(slackProfile.limits.fenceInCode, true);
    assert.equal('unfenced' in slackProfile.card, false);
  });

  it('makes Markdown harmless by writing every at sign as (at), code or not, and parting a bracket from a parenthesis', () => {
    assert.equal(toyProfile.neutralize('@here `@code` a@b'), '(at)here `(at)code` a(at)b');
    assert.equal(toyProfile.neutralize('[label](target) ]@x'), '[label] (target) ] (at)x');
    assert.equal(toyProfile.neutralize(toyProfile.neutralize(HOSTILE)), toyProfile.neutralize(HOSTILE));
  });

  it('writes untrusted text of Markdown without a sign either service reads', () => {
    assert.doesNotMatch(toyProfile.markdown.inert(HOSTILE), /[&<>*@`_[\]]/);
    const span = toyProfile.markdown.code(HOSTILE);
    assert.ok(span.startsWith('``') && span.endsWith('``'));
    assert.equal(span.length, HOSTILE.length + 4, 'nothing grows inside a code span');
    assert.doesNotMatch(span.slice(2, -2), /[&<>*@`]/);
  });
});

describe('the contract check of a chat profile', () => {
  const examples = { ids: [TOY_OWNER, TOY_STRANGER], notIds: ['', 'U0000000001', 42, undefined] };
  const { card, mention, pace, limits, answer, taskPlace: place } = toyProfile;

  /** The toy with other writers of a card line, another mention, or other sizes of a card. */
  const withCard = (writers: Partial<ChatProfile['card']>): ChatProfile => ({
    ...toyProfile,
    card: { ...card, ...writers },
  });
  const withMention = (other: Partial<ChatProfile['mention']>): ChatProfile => ({
    ...toyProfile,
    mention: { ...mention, ...other },
  });
  const withSizes = (sizes: Partial<CardLimits>): ChatProfile => ({
    ...toyProfile,
    limits: { ...limits, card: { ...limits.card, ...sizes } },
  });
  /** A chat profile that confirms by the dialog of a button, where the toy takes a second tap. */
  const byDialog = (profile: ChatProfile): ChatProfile => ({ ...profile, confirmation: 'dialog' });

  /** A copy of the toy that breaks one promise of the type, and the words the check says of it. */
  const broken: readonly (readonly [what: string, profile: ChatProfile, says: RegExp])[] = [
    [
      'a neutraliser that makes text of what is none',
      { ...toyProfile, neutralize: (text) => toyProfile.neutralize(String(text)) },
      /neutralize: .* is no text and gives no text/,
    ],
    [
      'a neutraliser that changes what it left',
      {
        ...toyProfile,
        neutralize: (text) => (typeof text === 'string' ? `${toyProfile.neutralize(text)}!` : ''),
      },
      /neutralize: applied twice/,
    ],
    [
      'a neutraliser that reads a text differently behind a mention',
      {
        ...toyProfile,
        neutralize: (text) => {
          const inert = toyProfile.neutralize(text);
          return inert.startsWith('(at){') ? inert.toUpperCase() : inert;
        },
      },
      /neutralize: .* reads differently behind a mention and a blank line/,
    ],
    [
      'an inert writer that writes a longer text shorter',
      withCard({ inert: (text) => (text.length > 5 ? 'x' : card.inert(text)) }),
      /card\.inert: the first 6 characters .* are written shorter than the first 5/,
    ],
    [
      'a repair that lengthens a cut line',
      withCard({ afterCut: (line) => `${line}…` }),
      /card\.afterCut: .* got longer/,
    ],
    [
      'a repair that takes the ellipsis off',
      withCard({ afterCut: (line) => line.slice(0, -1) }),
      /card\.afterCut: .* no longer ends in an ellipsis/,
    ],
    [
      'a repair that goes on repairing',
      withCard({ afterCut: (line) => (line.length > 3 ? `${line.slice(0, -2)}…` : line) }),
      /card\.afterCut: .*, applied twice/,
    ],
    [
      'a plain writer that goes on removing',
      withCard({ plain: (text) => text.slice(1) }),
      /card\.plain: applied twice/,
    ],
    [
      'a writer that breaks a line',
      withCard({ bold: (inner) => `\n${inner}` }),
      /card\.bold: .* is written on more than one line/,
    ],
    [
      'preformatted text that ends at a run of three backticks, and no writer for such a run',
      withCard({ unfenced: undefined }),
      /card\.unfenced: a chat profile whose preformatted text ends at a run of three backticks writes such a run so that it ends nothing/,
    ],
    [
      'a writer for such a run that leaves it as it is',
      withCard({ unfenced: (text) => text }),
      /card\.unfenced: .* is written with a run of three backticks/,
    ],
    [
      'a writer for such a run that writes it shorter',
      withCard({ unfenced: (text) => text.replace(/`{3,}/g, '｀') }),
      /card\.unfenced: .* is written longer or shorter than it is/,
    ],
    [
      'a writer for such a run that changes what stands outside it',
      withCard({ unfenced: (text) => (card.unfenced?.(text) ?? text).toUpperCase() }),
      /card\.unfenced: .* is changed outside a run of three backticks/,
    ],
    [
      'a writer for such a run that shows nothing in the place of its backticks',
      withCard({ unfenced: (text) => text.replace(/`{3,}/g, (run) => ' '.repeat(run.length)) }),
      /card\.unfenced: .* shows a backtick of a run as what is a backtick, white space or nothing to see/,
    ],
    [
      'a writer for such a run that goes on writing',
      withCard({
        unfenced: (text) => (card.unfenced?.(text) ?? text).replace('｀｀', '＇＇'),
      }),
      /card\.unfenced: .*, applied twice/,
    ],
    [
      'a shape of a user id that any value has',
      withMention({ isUserId: () => true }),
      /mention\.isUserId: .* is no user id/,
    ],
    [
      'a shape of a user id that no value has',
      withMention({ isUserId: () => false }),
      /mention\.isUserId: .* is a user id/,
    ],
    [
      'a mention that is longer than it says',
      withMention({ longest: 20 }),
      /more than mention\.longest \(20\)/,
    ],
    [
      'no room for the blank line behind a mention',
      withMention({ room: mention.longest + 1 }),
      /mention\.room holds the longest mention and the blank line behind it/,
    ],
    [
      'one size of a dialog without the others',
      withSizes({ confirmTextLength: 80 }),
      /the three sizes of the dialog are all 0 or all positive/,
    ],
    [
      'a dialog and two buttons',
      byDialog(
        withSizes({ confirmTitleLength: 14, confirmTextLength: 80, confirmButtonLength: 7, buttons: 2 }),
      ),
      /limits\.card\.buttons is 2: an approval card needs more/,
    ],
    [
      'a chat profile that does not say how a click that needs confirmation is confirmed',
      { ...toyProfile, confirmation: undefined as unknown as ChatProfile['confirmation'] },
      /confirmation says how a click that needs confirmation is confirmed: `dialog` or `second_tap`/,
    ],
    [
      'a word of its own in the place of the way a click is confirmed',
      { ...toyProfile, confirmation: 'twice' as ChatProfile['confirmation'] },
      /confirmation says how a click that needs confirmation is confirmed: `dialog` or `second_tap`/,
    ],
    [
      'a flag in the place of the way a click is confirmed',
      { ...toyProfile, confirmation: true as unknown as ChatProfile['confirmation'] },
      /confirmation says how a click that needs confirmation is confirmed: `dialog` or `second_tap`/,
    ],
    [
      'room for a dialog where a click is confirmed by a second tap',
      withSizes({ confirmTitleLength: 14, confirmTextLength: 80, confirmButtonLength: 7 }),
      /the three sizes of the dialog are 0 where a click is confirmed by a second tap/,
    ],
    [
      'eight lines where a card asks by a second tap, which is one line more of an approval',
      withSizes({ lines: 8 }),
      /limits\.card\.lines is 8: below 9/,
    ],
    [
      'two buttons where a card asks by a second tap',
      withSizes({ buttons: 2 }),
      /limits\.card\.buttons is 2: an approval card needs more/,
    ],
    [
      'a whole card with no room for the line of a question where a card asks by a second tap',
      withSizes({ totalLength: mention.longest + 63 }),
      /limits\.card\.totalLength is 84: below 85/,
    ],
    [
      'more buttons than an action id can count',
      withSizes({ buttons: 2_000_000_000 }),
      /limits\.card\.actionIdLength is 24: too short/,
    ],
    [
      'a size that is no whole number',
      withSizes({ lineLength: 200.5 }),
      /limits\.card\.lineLength is a whole number/,
    ],
    [
      'a line shorter than a mention',
      withSizes({ lineLength: mention.longest + 1 }),
      /limits\.card\.lineLength is 22: below 23/,
    ],
    [
      'a file name too short for the detail of a request',
      { ...toyProfile, limits: { ...limits, fileNameLength: 19 } },
      /limits\.fileNameLength is 19: below 20/,
    ],
    [
      'a message that holds no more than the room for a mention',
      { ...toyProfile, limits: { ...limits, markdownLength: mention.room } },
      /limits\.markdownLength is a whole number above mention\.room/,
    ],
    [
      'a pace with a negative time',
      { ...toyProfile, pace: { ...pace, activityIntervalMs: -1 } },
      /pace\.activityIntervalMs/,
    ],
    [
      'a pace without an edit in a minute',
      { ...toyProfile, pace: { ...pace, activityPerMinute: 0 } },
      /pace\.activityPerMinute is a whole number of at least 1/,
    ],
    ['a blank formatting rule', { ...toyProfile, formattingRule: ' ' }, /formattingRule is a sentence/],
    [
      'a formatting rule on two lines',
      { ...toyProfile, formattingRule: 'One.\nTwo.' },
      /formattingRule is one line/,
    ],
    [
      'a formatting rule with the mark of a list item',
      { ...toyProfile, formattingRule: '- Use lists.' },
      /formattingRule comes without the mark of a list item/,
    ],
    [
      'a chat profile that does not say whether the id of a message is a time',
      { ...toyProfile, messageIdIsTime: undefined as unknown as boolean },
      /messageIdIsTime is a flag/,
    ],
    [
      'a word in the place of the flag about the id of a message',
      { ...toyProfile, messageIdIsTime: 'no' as unknown as boolean },
      /messageIdIsTime is a flag/,
    ],
    [
      'a chat profile that does not say whether a deletion names the author of the message',
      { ...toyProfile, deletionNamesAuthor: undefined as unknown as boolean },
      /deletionNamesAuthor is a flag/,
    ],
    [
      'a word in the place of the flag about a deletion',
      { ...toyProfile, deletionNamesAuthor: 'no' as unknown as boolean },
      /deletionNamesAuthor is a flag/,
    ],
    [
      'a chat profile that does not say whether a mention that an edit adds notifies',
      { ...toyProfile, editNotifies: undefined as unknown as boolean },
      /editNotifies is a flag/,
    ],
    [
      'a number in the place of the flag about an edit',
      { ...toyProfile, editNotifies: 0 as unknown as boolean },
      /editNotifies is a flag/,
    ],
    [
      'a chat profile that does not name the place where a task is started',
      { ...toyProfile, taskPlace: undefined as unknown as TaskPlace },
      /taskPlace\.starts is a sentence/,
    ],
    [
      'a blank sentence about how a task is started',
      { ...toyProfile, taskPlace: { ...place, starts: ' ' } },
      /taskPlace\.starts is a sentence/,
    ],
    [
      'a sentence about a message without a project on two lines',
      {
        ...toyProfile,
        taskPlace: { ...place, withoutProject: '하나면 거기서 실행합니다.\n여러 개면 묻습니다.' },
      },
      /taskPlace\.withoutProject is one line/,
    ],
    [
      'a sentence about the buttons with a space behind it',
      { ...toyProfile, taskPlace: { ...place, asksForProject: `${place.asksForProject} ` } },
      /taskPlace\.asksForProject has no white space around it/,
    ],
    [
      'a sentence about the default project with the mark of a list item',
      { ...toyProfile, taskPlace: { ...place, runsInDefault: `- ${place.runsInDefault}` } },
      /taskPlace\.runsInDefault comes without the mark of a list item/,
    ],
    [
      'a piece of an answer that is longer than the code of a card',
      { ...toyProfile, answer: { ...answer, chunkLength: limits.card.codeLength + 1 } },
      /answer\.chunkLength is 501: of a piece of 501 characters, the card that shows it as plain text holds the first 4\d\d\b/,
    ],
    [
      'a piece of an answer that the card has no room for beside its two lines and the line of a mention',
      {
        ...toyProfile,
        limits: {
          ...limits,
          card: { ...limits.card, totalLength: answer.chunkLength + mention.longest + 49 },
        },
      },
      /answer\.chunkLength is 500: of a piece of 500 characters, the card that shows it as plain text holds the first 4\d\d\b/,
    ],
  ];

  for (const [what, profile, says] of broken) {
    it(`refuses ${what}`, () => {
      assert.throws(
        () => assertProfileContract(profile, examples),
        (error) => {
          assert.ok(error instanceof assert.AssertionError, String(error));
          assert.match(error.message, says);
          return true;
        },
      );
    });
  }

  it('takes the toy with a dialog that fits and a third button, and needs a user id to try', () => {
    const asking = byDialog(
      withSizes({
        confirmTitleLength: 14,
        confirmTextLength: 80,
        confirmButtonLength: 7,
        buttons: 3,
      }),
    );
    assertProfileContract(asking, examples);
    assert.throws(
      () => assertProfileContract(toyProfile, { ids: [], notIds: [] }),
      /needs a user id of the service to try/,
    );
  });
});

describe('the judge of the toy', () => {
  const { inert, code, bold } = toyProfile.card;

  it('finds nothing in what the writers of the toy write', () => {
    const lines = [
      inert(HOSTILE),
      code(HOSTILE),
      bold(inert(HOSTILE)),
      `요청: ${inert(HOSTILE)} · 도구 ${code(HOSTILE)} · ${bold('모드')}`,
    ];
    assert.deepEqual(toySafety(card(lines, inert(HOSTILE)), TOY_OWNER), []);
    assert.deepEqual(toySafety(card([MENTION, ...lines]), TOY_OWNER), []);
    assert.deepEqual(toySafety(card([`${MENTION} ${lines[1]}`]), TOY_OWNER), []);
  });

  it('finds nothing in a line that was cut and repaired, wherever the cut falls', () => {
    const line = `요청: ${inert(HOSTILE)} · 도구 ${code(HOSTILE)} · ${code('@here')}`;
    for (let max = 1; max < line.length; max += 1) {
      const repaired = toyProfile.card.afterCut(cut(line, max));
      assert.deepEqual(toySafety(card([repaired]), TOY_OWNER), [], `cut to ${max}`);
    }
  });

  it('finds an at sign that stands outside a span', () => {
    assert.deepEqual(toySafety(card(['see @here']), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
    ]);
    assert.deepEqual(toySafety(card(['fine'], 'mail a@b'), TOY_OWNER), [
      'the card fallback holds an at sign outside a closed span',
    ]);
  });

  it('finds the at sign of a span that a cut left open', () => {
    const line = `도구 ${code('run @here now')}`;
    const open = cut(line, line.length - 3);
    assert.deepEqual(toySafety(card([open]), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
    ]);
    assert.deepEqual(toySafety(card([toyProfile.card.afterCut(open)]), TOY_OWNER), []);
  });

  it('finds a mention of somebody who is not the owner, and names them', () => {
    const stranger = toyProfile.mention.write(TOY_STRANGER);
    assert.deepEqual(toySafety(card([`${stranger} look`]), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
      `card line 1 mentions ${TOY_STRANGER}, who is not the owner`,
    ]);
    assert.deepEqual(toySafety(markdown(`ask ${stranger}`), TOY_OWNER), [
      'Markdown is not inert: the neutraliser of the toy would rewrite it',
      `it mentions ${TOY_STRANGER}, who is not the owner`,
    ]);
  });

  it('takes the mention of the owner at the start of a line, and nowhere else', () => {
    assert.deepEqual(toySafety(card([MENTION, 'text']), TOY_OWNER), []);
    assert.deepEqual(toySafety(card([`${MENTION} text`]), TOY_OWNER), []);
    assert.deepEqual(toySafety(card([`text ${MENTION}`]), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
    ]);
    assert.deepEqual(toySafety(card(['text'], MENTION), TOY_OWNER), [
      'the card fallback holds an at sign outside a closed span',
    ]);
    assert.deepEqual(toySafety(card([`${MENTION}text`]), TOY_OWNER), [
      'card line 1 holds an at sign outside a closed span',
    ]);
  });

  it('finds Markdown that is no fixed point of the neutraliser of the toy', () => {
    const problem = ['Markdown is not inert: the neutraliser of the toy would rewrite it'];
    assert.deepEqual(toySafety(markdown('see @here'), TOY_OWNER), problem);
    assert.deepEqual(toySafety(markdown('`@code`'), TOY_OWNER), problem);
    assert.deepEqual(toySafety(markdown('[label](target)'), TOY_OWNER), problem);
    assert.deepEqual(toySafety(markdown(`${MENTION}\n\nsee @here`), TOY_OWNER), problem);
  });

  it('takes Markdown that is a fixed point, alone and behind the mention of the owner', () => {
    const safe = toyProfile.neutralize(`**제목**\n\n- ${HOSTILE}`);
    assert.deepEqual(toySafety(markdown(safe), TOY_OWNER), []);
    assert.deepEqual(toySafety(markdown(`${MENTION}\n\n${safe}`), TOY_OWNER), []);
    assert.deepEqual(toySafety(markdown(`${MENTION} ${safe}`), TOY_OWNER), []);
  });
});
