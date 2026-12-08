/**
 * The functions that take values of a chat profile, under other values than Slack's: the three
 * judges of `cards.ts`, `safeAnswer` and `agentInstructions`. What they do with Slack's values
 * is held by the tests of their own modules.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { safeAnswer } from '../../src/core/answer.ts';
import { cardProblem, fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { agentInstructions } from '../../src/core/instructions.ts';
import { type CardLimits, type ChatLimits, type ChatProfile, slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Button, Card, Outgoing } from '../../src/core/types.ts';
import { toyProfile } from '../fakes/toy-profile.ts';

const TOY = toyProfile.limits;

const long = (length: number): string => 'x'.repeat(length);

function card(over: Partial<Card> = {}): Card {
  return { fallback: 'approval needed', lines: ['line one'], ...over };
}

function button(over: Partial<Button> = {}): Button {
  return { actionId: 'approval.approve', value: 'appr_0000000001', label: 'Approve', ...over };
}

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

/** The toy's limits with other sizes for a card. */
function toyWith(sizes: Partial<CardLimits>): ChatLimits {
  return { ...TOY, card: { ...TOY.card, ...sizes } };
}

/** Limits under which a button can ask a question, with sizes that are neither Slack's nor none. */
const ASKING = toyWith({ confirmTitleLength: 16, confirmTextLength: 90, confirmButtonLength: 8 });

const CONFIRM = { title: 'Switch?', text: 'Edits will not ask.', confirm: 'Switch', deny: 'Cancel' };

/** For each size of a card: what holds exactly `size` of it, and what is said of one more. */
const SIZES: readonly {
  key: keyof CardLimits;
  limits?: ChatLimits;
  at: (size: number) => Card;
  over: (limit: number) => string;
}[] = [
  {
    key: 'fallbackLength',
    at: (size) => card({ fallback: long(size) }),
    over: (limit) => `card fallback has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'headerLength',
    at: (size) => card({ header: long(size) }),
    over: (limit) => `card header has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'lines',
    at: (size) => card({ lines: Array.from({ length: size }, () => 'line') }),
    over: (limit) => `card has ${limit + 1} lines (limit ${limit})`,
  },
  {
    key: 'lineLength',
    at: (size) => card({ lines: ['short', long(size)] }),
    over: (limit) => `card line 2 has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'codeLength',
    at: (size) => card({ lines: ['x'], code: long(size) }),
    over: (limit) => `card code has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'buttons',
    at: (size) =>
      card({ buttons: Array.from({ length: size }, (_, index) => button({ actionId: `action.${index}` })) }),
    over: (limit) => `card has ${limit + 1} buttons (limit ${limit})`,
  },
  {
    key: 'actionIdLength',
    at: (size) => card({ buttons: [button({ actionId: long(size) })] }),
    over: (limit) => `button 1 actionId has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'buttonValueLength',
    at: (size) => card({ buttons: [button({ value: long(size) })] }),
    over: (limit) => `button 1 value has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'confirmTitleLength',
    limits: ASKING,
    at: (size) => card({ buttons: [button({ confirm: { ...CONFIRM, title: long(size) } })] }),
    over: (limit) => `button 1 confirm title has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'confirmTextLength',
    limits: ASKING,
    at: (size) => card({ buttons: [button({ confirm: { ...CONFIRM, text: long(size) } })] }),
    over: (limit) => `button 1 confirm text has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'confirmButtonLength',
    limits: ASKING,
    at: (size) => card({ buttons: [button({ confirm: { ...CONFIRM, deny: long(size) } })] }),
    over: (limit) => `button 1 deny button has ${limit + 1} characters (limit ${limit})`,
  },
  {
    key: 'totalLength',
    // The header, four lines and the code hold the size together, each part within its own limit.
    at: (size) =>
      card({
        header: long(20),
        lines: [long(200), long(200), long(200), long(size - 20 - 600 - 300)],
        code: long(300),
      }),
    over: (limit) => `card header, lines and code have ${limit + 1} characters together (limit ${limit})`,
  },
];

describe('the judges of cards.ts under the limits of another chat profile', () => {
  for (const { key, limits = TOY, at, over } of SIZES) {
    const limit = limits.card[key];

    it(`${key}: up to ${limit} fit, and not one more, where Slack takes both`, () => {
      assert.equal(cardProblem(at(limit), limits), undefined, `exactly the limit: ${limit}`);
      assert.equal(cardProblem(at(limit + 1), limits), over(limit), `one over the limit: ${limit + 1}`);
      assert.equal(outgoingProblem({ kind: 'card', card: at(limit + 1) }, limits), over(limit));
      assert.equal(
        cardProblem(at(limit + 1)),
        undefined,
        "Slack's limits are the ones of a caller that names none",
      );
      assert.equal(cardProblem(at(limit + 1), slackProfile.limits), undefined);
    });
  }

  it('has a boundary case for every size of a card', () => {
    assert.deepEqual(SIZES.map((size) => size.key).sort(), Object.keys(TOY.card).sort());
  });

  it('holds a Markdown text to the length of the limits it is handed', () => {
    assert.equal(outgoingProblem(markdown(long(TOY.markdownLength)), TOY), undefined);
    assert.equal(
      outgoingProblem(markdown(long(TOY.markdownLength + 1)), TOY),
      `markdown text has ${TOY.markdownLength + 1} characters (limit ${TOY.markdownLength})`,
    );
    assert.equal(outgoingProblem(markdown(long(TOY.markdownLength + 1))), undefined);
    assert.equal(outgoingProblem(markdown(' \n '), TOY), 'markdown text is empty');
  });

  it('holds the name of a file to the length of the limits it is handed', () => {
    const file = (name: string): { name: string; content: string } => ({ name, content: 'text' });
    assert.equal(fileProblem(file(long(TOY.fileNameLength)), TOY), undefined);
    assert.equal(
      fileProblem(file(long(TOY.fileNameLength + 1)), TOY),
      `file name has ${TOY.fileNameLength + 1} characters (limit ${TOY.fileNameLength})`,
    );
    assert.equal(fileProblem(file(long(TOY.fileNameLength + 1))), undefined);
    assert.equal(fileProblem(file('a/b'), TOY), 'file name holds a path separator or a control character');
    assert.equal(fileProblem({ name: 'a.txt', content: '' }, TOY), 'file content is empty');
  });

  it('refuses every dialog where the three sizes of the dialog are 0', () => {
    const asking = card({ buttons: [button({ confirm: CONFIRM })] });
    assert.equal(cardProblem(asking, TOY), 'button 1 confirm title has 7 characters (limit 0)');
    assert.equal(cardProblem(asking, ASKING), undefined);
    assert.equal(cardProblem(asking), undefined);
    const blank = card({ buttons: [button({ confirm: { title: '', text: '', confirm: '', deny: '' } })] });
    assert.equal(cardProblem(blank, TOY), 'button 1 confirm title is empty');
    assert.equal(
      cardProblem(card({ buttons: [button()] }), TOY),
      undefined,
      'a button without a dialog fits',
    );
  });

  it('refuses code with a run of three backticks where preformatted text cannot hold one', () => {
    const fenced = card({ code: 'npm test\n```\nrm -rf' });
    assert.equal(cardProblem(fenced, TOY), 'card code holds a run of three backticks');
    assert.equal(cardProblem(card({ code: '````' }), TOY), 'card code holds a run of three backticks');
    assert.equal(cardProblem(fenced, { ...TOY, fenceInCode: true }), undefined);
    assert.equal(cardProblem(fenced), undefined, 'Slack shows the run as written');
    assert.equal(
      cardProblem(card({ code: 'two `` and ` one' }), TOY),
      undefined,
      'a shorter run is no fence',
    );
    assert.equal(
      cardProblem(card({ lines: ['```'], header: '```' }), TOY),
      undefined,
      'only the code is preformatted',
    );
  });

  it('reports the first of several problems in the documented order, with the fence right behind the length of the code', () => {
    const wrong: Card = {
      fallback: long(TOY.card.fallbackLength + 1),
      header: long(TOY.card.headerLength + 1),
      lines: Array.from({ length: TOY.card.lines + 1 }, () => long(TOY.card.lineLength + 1)),
      code: `\`\`\`${long(TOY.card.codeLength)}`,
      buttons: Array.from({ length: TOY.card.buttons + 1 }, () => button({ confirm: CONFIRM })),
    };
    const repairs: readonly (readonly [problem: string, repair: (card: Card) => void])[] = [
      [
        'card fallback has 101 characters (limit 100)',
        (c) => {
          c.fallback = 'ok';
        },
      ],
      [
        'card header has 31 characters (limit 30)',
        (c) => {
          c.header = 'ok';
        },
      ],
      [
        'card has 11 lines (limit 10)',
        (c) => {
          c.lines.pop();
        },
      ],
      [
        'card line 1 has 201 characters (limit 200)',
        (c) => {
          c.lines = c.lines.map(() => long(200));
        },
      ],
      [
        'card code has 503 characters (limit 500)',
        (c) => {
          c.code = `\`\`\`${long(400)}`;
        },
      ],
      [
        'card code holds a run of three backticks',
        (c) => {
          c.code = long(403);
        },
      ],
      [
        'card header, lines and code have 2405 characters together (limit 1000)',
        (c) => {
          c.lines = ['ok'];
        },
      ],
      [
        'card has 5 buttons (limit 4)',
        (c) => {
          c.buttons?.pop();
        },
      ],
      [
        'button 1 confirm title has 7 characters (limit 0)',
        (c) => {
          c.buttons = [button()];
        },
      ],
    ];
    for (const [problem, repair] of repairs) {
      assert.equal(cardProblem(wrong, TOY), problem);
      repair(wrong);
    }
    assert.equal(cardProblem(wrong, TOY), undefined);
  });

  it('never throws over limits it cannot read', () => {
    const none = null as unknown as ChatLimits;
    assert.equal(cardProblem(card(), none), 'card cannot be read');
    assert.equal(outgoingProblem(markdown('text'), none), 'message cannot be read');
    assert.equal(fileProblem({ name: 'a.txt', content: 'text' }, none), 'file cannot be read');
  });
});

describe('safeAnswer under another chat profile', () => {
  const limit = toyProfile.answer.chunkLength;
  const paragraph = (words: number): string => 'word '.repeat(words).trim();

  it('has nothing to post for a blank answer', () => {
    assert.deepEqual(safeAnswer(' \n\t ', {}, toyProfile), { kind: 'empty' });
  });

  it("makes a short answer harmless by the chat profile's rule, not by Slack's", () => {
    const text = 'ask @here and <@U0000000001> <!channel>, see [label](target)';
    assert.deepEqual(safeAnswer(text, {}, toyProfile), {
      kind: 'chunks',
      chunks: ['ask (at)here and <(at)U0000000001> <!channel>, see [label] (target)'],
    });
    assert.deepEqual(safeAnswer(text), {
      kind: 'chunks',
      chunks: ['ask @here and &lt;@U0000000001&gt; &lt;!channel&gt;, see label (target)'],
    });
  });

  it("splits an answer that is longer than a chunk of the chat profile, where Slack's posts it whole", () => {
    const text = `${paragraph(80)}\n\n${paragraph(80)}`;
    assert.ok(text.length > limit && text.length <= 2 * limit);
    const answer = safeAnswer(text, {}, toyProfile);
    assert.equal(answer.kind, 'chunks');
    assert.deepEqual(answer.kind === 'chunks' ? answer.chunks : [], [paragraph(80), paragraph(80)]);
    assert.deepEqual(safeAnswer(text), { kind: 'chunks', chunks: [text] });
  });

  it('attaches an answer that needs more messages than the chat profile allows, with a summary that fits', () => {
    // One paragraph more than the chat profile allows messages, each too long to share one.
    const text = Array.from({ length: toyProfile.answer.maxChunks + 1 }, () => paragraph(70)).join('\n\n');
    assert.ok(text.length > toyProfile.answer.maxChunks * limit);
    assert.equal(safeAnswer(text).kind, 'chunks', "Slack's chat profile allows that many messages");
    const answer = safeAnswer(`${text} @here`, {}, toyProfile);
    assert.equal(answer.kind, 'file');
    if (answer.kind !== 'file') return;
    assert.deepEqual(
      answer.file,
      { name: 'answer.md', content: `${text} @here` },
      'the file holds what the agent wrote',
    );
    assert.ok(answer.summary !== undefined && answer.summary.length <= limit, 'a summary within the limit');
    assert.equal(toyProfile.neutralize(answer.summary), answer.summary);
  });

  it('keeps every piece below what one message of the chat profile holds, less the room for a mention', () => {
    const narrow: ChatProfile = { ...toyProfile, limits: { ...TOY, markdownLength: 300 } };
    const longest = 300 - toyProfile.mention.room;
    const answer = safeAnswer(`${paragraph(50)}\n\n${paragraph(50)}`, { maxChunks: 9 }, narrow);
    assert.equal(answer.kind, 'chunks');
    const chunks = answer.kind === 'chunks' ? answer.chunks : [];
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) assert.ok(chunk.length <= longest, `a chunk of ${chunk.length}`);
    // A line of that length exactly is one piece: the room is the chat profile's, and no more.
    const whole = 'x'.repeat(longest);
    assert.deepEqual(safeAnswer(whole, { maxChunks: 9 }, narrow), { kind: 'chunks', chunks: [whole] });
    assert.equal(safeAnswer(`${whole}x`, { maxChunks: 9 }, narrow).kind, 'chunks');
    const cut = safeAnswer(`${whole}x`, { maxChunks: 9 }, narrow);
    assert.equal(cut.kind === 'chunks' ? cut.chunks.length : 0, 2, 'one character more is cut into two');
  });

  it('takes the limit and the number of chunks a caller names in place of the chat profile', () => {
    const text = `${paragraph(40)}\n\n${paragraph(40)}`;
    assert.equal(safeAnswer(text, {}, toyProfile).kind, 'chunks');
    assert.equal(safeAnswer(text, { maxChunks: 1, limit: 250 }, toyProfile).kind, 'file');
    const one = safeAnswer(text, { limit: 250, maxChunks: 5 }, toyProfile);
    assert.deepEqual(one.kind === 'chunks' ? one.chunks : [], [paragraph(40), paragraph(40)]);
  });

  it('attaches the answer without a summary where the limit is too small to plan with', () => {
    const tiny: ChatProfile = { ...toyProfile, answer: { chunkLength: 10, maxChunks: 2 } };
    assert.deepEqual(safeAnswer('a short answer', {}, tiny), {
      kind: 'file',
      file: { name: 'answer.md', content: 'a short answer' },
    });
  });

  it('never throws over a chat profile it cannot read: the answer is attached', () => {
    const file = { kind: 'file', file: { name: 'answer.md', content: 'an answer' } };
    assert.deepEqual(safeAnswer('an answer', {}, null as unknown as ChatProfile), file);
    const throwing: ChatProfile = {
      ...toyProfile,
      neutralize: () => {
        throw new Error('no rule');
      },
    };
    assert.deepEqual(safeAnswer('an answer', {}, throwing), file);
  });
});

describe('agentInstructions with the formatting rule of a chat profile', () => {
  const SLACK_RULE = `- ${slackProfile.formattingRule}`;
  const before =
    '- Lead with the result and keep it short. The person is not looking at a terminal: do not paste long command output or whole files. Quote the few lines that matter and name the file they come from.';
  const after = '- The person cannot open files on this machine from the chat.';

  it('tells the agent the rule it is handed, as one item of the list, in the place of the rule of Slack', () => {
    const text = agentInstructions({ machine: 'mbp', formattingRule: toyProfile.formattingRule });
    assert.ok(text.includes(`${before}\n- ${toyProfile.formattingRule}\n${after}`));
    assert.ok(!text.includes(slackProfile.formattingRule));
    assert.ok(!text.includes('Use standard Markdown'));
  });

  it('differs from the instructions of Slack in that one line and nothing else', () => {
    const toy = agentInstructions({ machine: 'mbp', formattingRule: toyProfile.formattingRule });
    const slack = agentInstructions({ machine: 'mbp' });
    assert.equal(toy.replace(`- ${toyProfile.formattingRule}`, SLACK_RULE), slack);
  });

  it("tells the rule of Slack's chat profile where none is handed in, where it is blank and where it is no text", () => {
    const slack = agentInstructions({ machine: 'mbp' });
    assert.ok(slack.includes(`${before}\n${SLACK_RULE}\n${after}`));
    assert.equal(agentInstructions({ machine: 'mbp', formattingRule: slackProfile.formattingRule }), slack);
    for (const rule of ['', ' \n\t ', undefined, null, 42, {}, ['a rule']]) {
      assert.equal(
        agentInstructions({ machine: 'mbp', formattingRule: rule as string }),
        slack,
        String(rule),
      );
    }
  });
});

describe("the same functions under Discord's chat profile", () => {
  const limit = discordProfile.answer.chunkLength;
  const paragraph = (words: number): string => 'word '.repeat(words).trim();

  it("makes a short answer harmless by Discord's rule: a backslash in front of what Discord reads, and no entity", () => {
    const text =
      'ask @here and <@100000000000000002> at <t:1700000000:R>, see [label](target) and <!channel>';
    assert.deepEqual(safeAnswer(text, {}, discordProfile), {
      kind: 'chunks',
      chunks: [
        'ask \\@here and \\<@100000000000000002> at \\<t:1700000000:R>, see label (target) and <!channel>',
      ],
    });
  });

  it("splits an answer at 1,900 characters that Slack's chat profile posts whole, and attaches one that needs more than six messages", () => {
    const two = `${paragraph(300)}\n\n${paragraph(300)}`;
    assert.ok(two.length > limit && two.length <= 2 * limit);
    assert.deepEqual(safeAnswer(two, {}, discordProfile), {
      kind: 'chunks',
      chunks: [paragraph(300), paragraph(300)],
    });
    assert.deepEqual(safeAnswer(two), { kind: 'chunks', chunks: [two] });

    const seven = Array.from({ length: 7 }, () => paragraph(300)).join('\n\n');
    assert.equal(safeAnswer(seven).kind, 'chunks', "Slack's chat profile posts it in one message");
    const six = Array.from({ length: 6 }, () => paragraph(300)).join('\n\n');
    assert.equal(safeAnswer(six, {}, discordProfile).kind, 'chunks', 'six messages are still posted');
    const answer = safeAnswer(`${seven} @everyone`, {}, discordProfile);
    assert.equal(answer.kind, 'file');
    if (answer.kind !== 'file') return;
    assert.deepEqual(answer.file, { name: 'answer.md', content: `${seven} @everyone` });
    assert.ok(answer.summary !== undefined && answer.summary.length <= limit, 'a summary within the limit');
    assert.equal(discordProfile.neutralize(answer.summary), answer.summary);
  });

  it('keeps every piece of an answer whose backslashes make it longer within one message behind the longest mention', () => {
    // Each word grows by one character, so the pieces are measured on the text that is posted.
    const text = '@everyone '.repeat(600);
    const answer = safeAnswer(text, {}, discordProfile);
    assert.equal(answer.kind, 'chunks');
    const chunks = answer.kind === 'chunks' ? answer.chunks : [];
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= limit, `a piece of ${chunk.length} characters`);
      assert.ok(!/(?<!\\)@everyone/.test(chunk), 'no word without its backslash');
      const led = `${discordProfile.mention.write(`1${'0'.repeat(19)}`)}\n\n${chunk}`;
      assert.equal(outgoingProblem(markdown(led), discordProfile.limits), undefined);
    }
  });

  it('holds a card to the sizes of Discord, where the judges of Slack take it', () => {
    const over: readonly (readonly [Card, string])[] = [
      [card({ lines: [long(1001)] }), 'card line 1 has 1001 characters (limit 1000)'],
      [card({ code: long(1501) }), 'card code has 1501 characters (limit 1500)'],
      [
        card({ lines: [long(500)], code: long(1401) }),
        'card header, lines and code have 1901 characters together (limit 1900)',
      ],
      [card({ buttons: [button({ value: long(60) })] }), 'button 1 value has 60 characters (limit 59)'],
      [card({ buttons: [button({ actionId: long(41) })] }), 'button 1 actionId has 41 characters (limit 40)'],
      [
        card({ buttons: [button({ confirm: CONFIRM })] }),
        'button 1 confirm title has 7 characters (limit 0)',
      ],
      [card({ code: 'npm test\n```\nrm -rf' }), 'card code holds a run of three backticks'],
    ];
    for (const [built, problem] of over) {
      assert.equal(cardProblem(built, discordProfile.limits), problem);
      assert.equal(cardProblem(built), undefined, problem);
    }
    assert.equal(outgoingProblem(markdown(long(2000)), discordProfile.limits), undefined);
    assert.equal(
      outgoingProblem(markdown(long(2001)), discordProfile.limits),
      'markdown text has 2001 characters (limit 2000)',
    );
  });

  it('tells an agent the formatting rule of Discord in the place of the rule of Slack, and nothing else differs', () => {
    const told = agentInstructions({ machine: 'mbp', formattingRule: discordProfile.formattingRule });
    assert.ok(told.includes(`\n- ${discordProfile.formattingRule}\n`));
    assert.ok(told.includes('A table is not drawn'));
    assert.ok(!told.includes(slackProfile.formattingRule));
    assert.equal(
      told.replace(`- ${discordProfile.formattingRule}`, `- ${slackProfile.formattingRule}`),
      agentInstructions({ machine: 'mbp' }),
    );
  });
});
