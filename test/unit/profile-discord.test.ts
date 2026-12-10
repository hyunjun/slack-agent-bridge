/**
 * Discord's chat profile holds the sizes and writes the signs the bridge has for Discord, written
 * out here so that a changed value fails by its number, and the judge of what Discord would act
 * on finds what it is there to find. The conformance test stands on both.
 *
 * Nothing here has met Discord: the tables say what the writers write, and whether Discord shows
 * it as it is meant is for the trial of the real service.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cardProblem, outgoingProblem } from '../../src/core/cards.ts';
import { neutralizeDiscordMarkdown } from '../../src/core/markdown-safety.ts';
import { type ChatProfile, slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS, sanitizeCode } from '../../src/core/renderer.ts';
import type { Card, Outgoing } from '../../src/core/types.ts';
import {
  DISCORD_OWNER,
  DISCORD_STRANGER,
  discordSafety,
  LONGEST_DISCORD_OWNER,
} from '../fakes/discord-safety.ts';
import { assertProfileContract } from '../fakes/profile-contract.ts';

const MENTION = `<@${DISCORD_OWNER}>`;

/** Every sign Discord's Markdown and its tokens are written with, and the backslash. */
const SIGNS = [
  '\\',
  '`',
  '*',
  '_',
  '~',
  '|',
  '[',
  ']',
  '(',
  ')',
  '<',
  '>',
  '@',
  '#',
  '&',
  '!',
  '$',
  '/',
  ':',
];

/** Every token Discord's documentation lists, and the two words that notify. */
const TOKENS = [
  `<@${DISCORD_STRANGER}>`,
  `<@!${DISCORD_STRANGER}>`,
  `<@&${DISCORD_STRANGER}>`,
  `<@$${DISCORD_STRANGER}>`,
  `<#${DISCORD_STRANGER}>`,
  `</deploy:${DISCORD_STRANGER}>`,
  `</deploy to now:${DISCORD_STRANGER}>`,
  `<:probe:${DISCORD_STRANGER}>`,
  `<a:probe:${DISCORD_STRANGER}>`,
  '<t:1700000000>',
  '<t:1700000000:R>',
  '<id:customize>',
  '@everyone',
  '@here',
];

/** Text that is hostile to Discord: tokens, words that notify, a link, every kind of markup, signs behind backslashes. */
const HOSTILE = `${TOKENS.join(' ')} [label](https://evil.example) **b** *i* __u__ ~~s~~ ||hidden|| \`t\` \\<@${DISCORD_STRANGER}> \\\\@here # > - 1.`;

function card(lines: string[], over: Partial<Card> = {}): Outgoing {
  return { kind: 'card', card: { fallback: 'a card', lines, ...over } };
}

function markdown(text: string): Outgoing {
  return { kind: 'markdown', text };
}

/** `text` cut to `max` characters with an ellipsis at its end, as the renderer cuts a line. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * A written text as Discord is recalled to show it outside code: every backslash that stands in
 * front of a character that is no letter, no digit and no white space is dropped, and that
 * character stays.
 */
function shown(written: string): string {
  return written.replace(/\\([^0-9A-Za-z\s])/g, '$1');
}

/**
 * A card as the adapter lays it out in the content of a message: the header in bold on a line
 * of its own, each line on a line of its own, and the code between two lines of three
 * backticks. A header of this chat profile holds no sign, so the adapter writes nothing in
 * front of one.
 */
function laidOut(shownCard: Card): string {
  const parts: string[] = [];
  if (shownCard.header !== undefined) parts.push(discordProfile.card.bold(shownCard.header));
  parts.push(...shownCard.lines);
  if (shownCard.code !== undefined) parts.push('```', shownCard.code, '```');
  return parts.join('\n');
}

/** A small deterministic generator (mulberry32), so a failure can be reproduced from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<Item>(next: () => number, items: readonly Item[]): Item {
  const item = items[Math.floor(next() * items.length)];
  assert.ok(item !== undefined);
  return item;
}

describe("Discord's chat profile: the sizes", () => {
  it('holds a Markdown text of 2,000 characters and the twelve sizes of a card', () => {
    assert.equal(discordProfile.limits.markdownLength, 2000);
    assert.deepEqual(discordProfile.limits.card, {
      fallbackLength: 150,
      headerLength: 100,
      lines: 40,
      lineLength: 1000,
      codeLength: 1800,
      buttons: 25,
      actionIdLength: 40,
      buttonValueLength: 59,
      confirmTitleLength: 0,
      confirmTextLength: 0,
      confirmButtonLength: 0,
      totalLength: 1900,
    });
  });

  it('ends preformatted text at a run of three backticks, and names a file with up to 255 characters', () => {
    assert.equal(discordProfile.limits.fenceInCode, false);
    assert.equal(discordProfile.limits.fileNameLength, 255);
  });

  it('holds exactly these limits and no other', () => {
    assert.deepEqual(Object.keys(discordProfile.limits).sort(), [
      'card',
      'fenceInCode',
      'fileNameLength',
      'markdownLength',
    ]);
  });

  it('splits an answer into at most 6 messages of 1,800 characters', () => {
    assert.deepEqual(discordProfile.answer, { chunkLength: 1800, maxChunks: 6 });
  });

  it('shows a piece of an answer as long as a piece gets whole on the card that takes its place when Discord refuses it as Markdown, with the longest mention', () => {
    const { answer, limits } = discordProfile;
    const renderer = createRenderer(discordProfile);
    assert.equal(answer.chunkLength, limits.card.codeLength, 'the code of a card holds a piece');
    const piece = 'x'.repeat(answer.chunkLength);
    const shown = renderer.plainTextCard(piece);
    assert.equal(shown.code, piece);
    assert.deepEqual(shown.lines, ['서식을 적용하지 못해 일반 텍스트로 표시합니다.']);
    const mentioned = renderer.withMention(shown, LONGEST_DISCORD_OWNER);
    assert.equal(cardProblem(mentioned, limits), undefined);
    assert.equal(outgoingProblem(markdown(laidOut(mentioned)), limits), undefined);
    // A card of 1,900 characters leaves more than that beside the longest mention and a space
    // and the two lines of a text that is cut: the code of a card is what bounds a piece.
    const [note = ''] = shown.lines;
    const cutNote = '⚠️ 길이 제한으로 뒷부분을 생략했습니다.';
    const beside = limits.card.totalLength - (discordProfile.mention.longest + 1);
    assert.equal(beside - note.length - cutNote.length, 1827);
    // One character more than a piece holds is cut, and the card says so.
    const cut = renderer.plainTextCard(`${piece}x`);
    assert.deepEqual(cut.lines, [note, cutNote]);
    assert.ok(cut.code !== undefined && cut.code.length <= limits.card.codeLength);
    assert.match(cut.code, /^x+\n… \[뒷부분 생략: 전체 1,801자 가운데 앞 [\d,]+자만 표시\]$/);
  });

  it('shows a piece of an answer that is a block of code whole on that card as well: its fences as the chat profile writes them for preformatted text, and the code as it is', () => {
    const { answer, limits } = discordProfile;
    const renderer = createRenderer(discordProfile);
    const fence = '`'.repeat(3);
    const rows = Array.from({ length: 40 }, (_, index) => `const row${index} = compute(${index});`);
    const filled = `${fence}ts\n${rows.join('\n')}\n`;
    // A block that fills a piece to its last character.
    const piece = `${filled}${'x'.repeat(answer.chunkLength - filled.length - fence.length - 1)}\n${fence}`;
    assert.equal(piece.length, answer.chunkLength);
    const shown = renderer.plainTextCard(piece);
    assert.deepEqual(shown.lines, ['서식을 적용하지 못해 일반 텍스트로 표시합니다.']);
    assert.equal(shown.code?.length, piece.length);
    assert.equal(shown.code, piece.replaceAll(fence, 'ˋˋˋ'));
    assert.ok(shown.code.startsWith('ˋˋˋts\nconst row0 = compute(0);\n') && shown.code.endsWith('x\nˋˋˋ'));
    const mentioned = renderer.withMention(shown, LONGEST_DISCORD_OWNER);
    assert.equal(cardProblem(mentioned, limits), undefined);
    const content = laidOut(mentioned);
    assert.equal(outgoingProblem(markdown(content), limits), undefined);
    // The two fences of the layout are the only ones: the code between them is one block.
    assert.equal(content.split(fence).length, 3);
    // A short answer of prose, a block and prose again loses nothing either.
    const short = `first line\n\n${fence}ts\nconst a = 1;\n${fence}\n\nlast line`;
    assert.equal(renderer.plainTextCard(short).code, 'first line\n\nˋˋˋts\nconst a = 1;\nˋˋˋ\n\nlast line');
    assert.deepEqual(renderer.plainTextCard(short).lines, shown.lines);
  });

  it('leaves a piece of an answer room in one message for the longest mention and a blank line in front of it', () => {
    const { answer, limits, mention } = discordProfile;
    const led = `${mention.write(LONGEST_DISCORD_OWNER)}\n\n${'x'.repeat(answer.chunkLength)}`;
    assert.equal(outgoingProblem(markdown(led), limits), undefined);
    assert.ok(answer.chunkLength + mention.room <= limits.markdownLength);
  });

  it('leaves a card room in a message of 2,000 characters for the asterisks of its header, the fence of its code and a line break for each of its lines', () => {
    const { card: sizes, markdownLength } = discordProfile.limits;
    // Two asterisks on each side of the header and a line break behind it, a line break between
    // two lines, and a fence of three backticks on a line of its own above the code and below it.
    const around = 4 + 1 + (sizes.lines - 1) + 5 + 4;
    assert.equal(around, 53);
    assert.ok(sizes.totalLength + around <= markdownLength);
  });

  it('lays out the fullest card its limits take in 1,953 characters: a code as long as it may be, forty lines of which the first is the longest mention, and a header that fills what they leave', () => {
    const { limits } = discordProfile;
    const { card: sizes } = limits;
    const mention = discordProfile.mention.write(LONGEST_DISCORD_OWNER);
    assert.equal(mention.length, discordProfile.mention.longest);
    // Every other line holds one character, and the header what the code and the lines leave.
    const lines = [mention, ...Array.from({ length: sizes.lines - 1 }, () => 'x')];
    const header = sizes.totalLength - sizes.codeLength - mention.length - (sizes.lines - 1);
    assert.equal(header, 38);
    assert.ok(header <= sizes.headerLength);
    const fullest: Card = {
      fallback: 'a card',
      header: 'h'.repeat(header),
      lines,
      code: 'c'.repeat(sizes.codeLength),
    };
    assert.equal(cardProblem(fullest, limits), undefined);

    const content = laidOut(fullest);
    assert.equal(content.length, 1953);
    assert.equal(content.length, sizes.totalLength + 53);
    assert.equal(outgoingProblem(markdown(content), limits), undefined);
    assert.ok(content.startsWith(`**${'h'.repeat(38)}**\n${mention}\nx`));
    assert.ok(content.endsWith(`x\n\`\`\`\n${'c'.repeat(1800)}\n\`\`\``));

    // It is the fullest: with one character more in any of its parts, or one line more, it is no card of this chat profile.
    const fuller: Card[] = [
      { ...fullest, header: `${fullest.header}h` },
      { ...fullest, code: `${fullest.code}c` },
      { ...fullest, lines: [`${mention}x`, ...lines.slice(1)] },
      { ...fullest, lines: [...lines, 'x'] },
    ];
    for (const one of fuller) assert.notEqual(cardProblem(one, limits), undefined);
  });

  it('lays out the fullest cards the renderer builds, with the longest mention, in no more than that', () => {
    const renderer = createRenderer(discordProfile);
    // Letters, which no writer lengthens and no cut takes more of than it has to: the lines fill what the card leaves them.
    const long = 'p'.repeat(3000);
    const asked = renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: long,
        summary: long,
        detail: 'x'.repeat(5000),
        paths: [long, long, long, long],
        host: long,
        cwd: long,
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: 'x',
        mode: 'ask',
        machine: long,
        cwd: `/${long}`,
        offers: ['approve', 'deny'],
      },
    ).card;
    const projects = Array.from({ length: 200 }, (_, index) => ({ alias: `p${index}`, cwd: `/srv/${long}` }));
    const built = [
      asked,
      renderer.plainTextCard('x'.repeat(5000)),
      renderer.errorCard('unknown', 'x'.repeat(5000), 'x'),
      renderer.projectChoiceCard({ choiceId: 'x', defaultAlias: 'p0', projects }).card,
    ];
    let longest = 0;
    for (const each of built) {
      const mentioned = renderer.withMention(each, LONGEST_DISCORD_OWNER);
      assert.equal(cardProblem(mentioned, discordProfile.limits), undefined);
      const content = laidOut(mentioned);
      assert.ok(content.length <= 1953, `${content.length} characters`);
      longest = Math.max(longest, content.length);
    }
    assert.ok(longest > 1900, `the longest of them has ${longest} characters`);
  });

  it('lays out the fullest cards that ask in one message, with the longest mention, and cuts nothing of the question: the header of a task with the longest names, and an approval with every line it can have', () => {
    const renderer = createRenderer(discordProfile);
    const long = 'p'.repeat(3000);
    // An id as long as a button carries: the two buttons of the question stand on both cards.
    const id = 'x'.repeat(discordProfile.limits.card.buttonValueLength);
    const header = renderer.controlCard({
      sessionId: id,
      agent: 'claude',
      machine: long,
      cwd: `/srv/${long}`,
      project: long,
      home: '/srv',
      mode: 'ask',
      modeApplies: 'next_turn',
      asking: true,
    });
    // Every line an approval can have: the warning, the request, the facts, where it runs, what
    // it reaches, the hidden characters, the file, the reply, and below them the question.
    const { card: approval, attachment } = renderer.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: long,
        summary: long,
        detail: `${String.fromCodePoint(0x200b)}${'x'.repeat(5000)}`,
        paths: [long, long, long, long],
        host: long,
        cwd: long,
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: 'x',
        approvalId: id,
        mode: 'ask',
        machine: long,
        cwd: `/${long}`,
        offers: ['approve', 'deny', 'approve_auto'],
        asking: true,
      },
    );
    assert.notEqual(attachment, undefined, 'the detail went into a file');
    assert.equal(approval.lines.length, 9);
    const rows = [
      [
        header,
        '❓ **자동 모드로 전환:** 작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.',
        ['취소', '자동으로 전환'],
      ],
      [
        approval,
        '❓ **승인하고 자동 모드로 전환:** 이 요청을 승인하고, 이후에는 작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.',
        ['취소', '승인 + 자동'],
      ],
    ] as const;
    for (const [asking, question, labels] of rows) {
      assert.equal(asking.lines.at(-1), question);
      assert.deepEqual(
        (asking.buttons ?? []).map((button) => [button.label, button.value]),
        labels.map((label) => [label, id]),
      );
      const mentioned = renderer.withMention(asking, LONGEST_DISCORD_OWNER);
      assert.equal(cardProblem(mentioned, discordProfile.limits), undefined);
      assert.deepEqual(discordSafety({ kind: 'card', card: mentioned }, LONGEST_DISCORD_OWNER), []);
      const content = laidOut(mentioned);
      assert.ok(content.length <= 1953, `${content.length} characters`);
    }
    // The approval is as full as a card gets: its lines gave way to the detail and to the question.
    assert.ok(laidOut(renderer.withMention(approval, LONGEST_DISCORD_OWNER)).length > 1900);
  });

  it('packs the longest action id, a separator and the longest value into the 100 characters of one custom id', () => {
    const { actionIdLength, buttonValueLength } = discordProfile.limits.card;
    assert.equal(actionIdLength + 1 + buttonValueLength, 100);
    // Every action id the renderer writes fits, the one of the last project button among them.
    const { projectsOffered } = createRenderer(discordProfile);
    assert.equal(projectsOffered, 24);
    for (const action of [
      ...Object.values(ACTIONS),
      ...Object.values(QUESTION_ACTIONS),
      `${ACTIONS.chooseProject}.${projectsOffered - 1}`,
    ]) {
      assert.ok(action.length <= actionIdLength, action);
    }
  });

  it('has no room for the dialog of a button: a card with one is refused', () => {
    const confirm = { title: 'Switch?', text: 'Edits will not ask.', confirm: 'Switch', deny: 'Cancel' };
    const asking: Card = {
      fallback: 'a card',
      lines: ['a line'],
      buttons: [{ actionId: 'session.set_auto', value: 'x', label: 'Auto', confirm }],
    };
    assert.equal(
      cardProblem(asking, discordProfile.limits),
      'button 1 confirm title has 7 characters (limit 0)',
    );
    assert.equal(cardProblem(asking, slackProfile.limits), undefined);
  });

  it('says that a click that needs confirmation takes a second tap, where Slack asks by the dialog of a button', () => {
    assert.equal(discordProfile.confirmation, 'second_tap');
    assert.equal(slackProfile.confirmation, 'dialog');
  });

  it('labels the buttons of a question as the dialog of Slack labels its own, each within the 80 characters of a label of Discord, and writes the title and the text of that dialog as the line of the question', () => {
    // documented: components/reference (Button): the text on a button has at most 80 characters.
    const LABEL_LENGTH = 80;
    const discord = createRenderer(discordProfile);
    const slack = createRenderer(slackProfile);
    const session = {
      sessionId: 'x',
      agent: 'claude',
      machine: 'mbp',
      cwd: '/srv/site',
      mode: 'ask',
    } as const;
    const request = {
      id: 'r1',
      kind: 'command',
      tool: 'Bash',
      summary: 'npm test',
      detail: 'npm test',
      escalation: false,
    } as const;
    const where = {
      agent: 'claude',
      sessionId: 'x',
      approvalId: 'x',
      mode: 'ask',
      machine: 'mbp',
      cwd: '/srv/site',
      offers: ['approve', 'deny', 'approve_auto'],
    } as const;
    // The button of Slack that carries the dialog, the card of Discord that offers the same, and that card asking.
    const rows = [
      [
        slack.controlCard(session).buttons?.[0],
        discord.controlCard(session),
        discord.controlCard({ ...session, asking: true }),
      ],
      [
        slack.approvalCard(request, where).card.buttons?.[2],
        discord.approvalCard(request, where).card,
        discord.approvalCard(request, { ...where, asking: true }).card,
      ],
    ] as const;
    for (const [withDialog, card, asking] of rows) {
      const dialog = withDialog?.confirm;
      assert.ok(withDialog !== undefined && dialog !== undefined, 'the button of Slack carries a dialog');
      assert.equal(card.buttons?.at(-1)?.label, withDialog.label, 'the button that asks');
      assert.deepEqual(
        (asking.buttons ?? []).map((button) => button.label),
        [dialog.deny, dialog.confirm],
        'the one that cancels, then the click itself',
      );
      assert.equal(asking.lines.at(-1), `❓ **${dialog.title}:** ${dialog.text}`);
      for (const button of [...(card.buttons ?? []), ...(asking.buttons ?? [])]) {
        assert.ok(button.label.length <= LABEL_LENGTH, button.label);
        assert.equal(button.confirm, undefined, button.label);
      }
      assert.deepEqual(discordSafety({ kind: 'card', card: asking }, DISCORD_OWNER), []);
      assert.equal(cardProblem(asking, discordProfile.limits), undefined);
    }
  });

  it("paces the outbox with Slack's numbers until those of Discord are measured", () => {
    assert.deepEqual(discordProfile.pace, {
      postIntervalMs: 1000,
      activityIntervalMs: 3000,
      activityPerSessionMs: 2000,
      activityPerMinute: 30,
    });
    assert.deepEqual(discordProfile.pace, slackProfile.pace);
  });

  it('tells an agent that a table is not drawn and what to write in its place, and that mentions do not work', () => {
    assert.equal(
      discordProfile.formattingRule,
      'Use Markdown: headings of up to three levels, lists and fenced code blocks. A table is not drawn, so write a list in its place. Mentions of people, roles and channels do not work from your text, and a link is shown with its address.',
    );
    assert.notEqual(discordProfile.formattingRule, slackProfile.formattingRule);
  });

  it('says that the id of a message is no time', () => {
    assert.equal(discordProfile.messageIdIsTime, false);
  });

  it('writes a run of three backticks or more for preformatted text with the sign its inline code shows a backtick with, one for each, and changes nothing else', () => {
    const { unfenced, code } = discordProfile.card;
    assert.ok(unfenced);
    const fence = '`'.repeat(3);
    assert.equal(unfenced(`${fence}sh\nnpm test\n${fence}`), 'ˋˋˋsh\nnpm test\nˋˋˋ');
    assert.equal(unfenced('`'.repeat(7)), 'ˋ'.repeat(7));
    assert.equal(unfenced(`${fence}${fence} a ${fence}b`), 'ˋˋˋˋˋˋ a ˋˋˋb');
    // A backtick alone and two in a row end no preformatted text, and stay.
    assert.equal(unfenced(`\`one\` \`\`two\`\` ${HOSTILE}`), `\`one\` \`\`two\`\` ${HOSTILE}`);
    assert.equal(unfenced(''), '');
    // It is the sign of inline code, written once for each backtick.
    assert.equal(code(fence), `\`${unfenced(fence)}\``);
    for (const text of [HOSTILE, `${fence}${HOSTILE}${fence}`, '`'.repeat(100), `a\n${fence}\nb`]) {
      const written = unfenced(text);
      assert.equal(written.length, text.length);
      assert.ok(!written.includes(fence));
      assert.equal(unfenced(written), written);
      assert.equal(sanitizeCode(written).text, written, 'what it writes is there to see');
    }
    assert.equal(discordProfile.limits.fenceInCode, false);
  });

  it('says that a deletion names no author, and that a mention an edit adds notifies nobody', () => {
    assert.equal(discordProfile.deletionNamesAuthor, false);
    assert.equal(discordProfile.editNotifies, false);
    assert.notEqual(discordProfile.deletionNamesAuthor, slackProfile.deletionNamesAuthor);
    assert.notEqual(discordProfile.editNotifies, slackProfile.editNotifies);
  });

  it("names the machine's channel as the place where a task is started, says that no mention is needed, and names no direct message", () => {
    assert.deepEqual(discordProfile.taskPlace, {
      starts: '이 머신의 채널에 메시지를 쓰면 새 작업이 시작됩니다. 봇을 멘션하지 않아도 됩니다.',
      withoutProject:
        '프로젝트를 고르지 않은 새 작업 메시지는 등록된 프로젝트가 하나면 그 프로젝트에서 실행하고, 여러 개면 어느 프로젝트에서 실행할지 버튼으로 묻습니다(기본 프로젝트가 첫 버튼).',
      asksForProject:
        '프로젝트를 고르지 않은 새 작업 메시지에는 어느 프로젝트에서 실행할지 버튼으로 묻습니다.',
      runsInDefault: '프로젝트를 고르지 않은 새 작업 메시지는 기본 프로젝트에서 실행합니다.',
    });
    for (const sentence of Object.values(discordProfile.taskPlace)) {
      assert.doesNotMatch(sentence, /DM|디엠|다이렉트/, sentence);
      // The neutraliser has nothing to do with a sentence of the chat profile.
      assert.equal(discordProfile.neutralize(sentence), sentence);
      assert.equal(discordProfile.neutralize(`- ${sentence}`), `- ${sentence}`);
    }
    // The help and the list of projects say them, and neither names a direct message.
    const renderer = createRenderer(discordProfile);
    const help = renderer.helpText({ machine: 'studio' });
    assert.ok(help.includes(`\n- ${discordProfile.taskPlace.starts}\n`));
    assert.ok(help.includes(`\n- ${discordProfile.taskPlace.withoutProject}\n`));
    const listed = (aliases: readonly string[]): string =>
      renderer.projectsText({
        machine: 'studio',
        defaultAlias: 'scratch',
        projects: aliases.map((alias) => ({ alias, cwd: `/srv/${alias}` })),
      });
    assert.ok(listed(['scratch']).endsWith(` ${discordProfile.taskPlace.runsInDefault}`));
    assert.ok(
      listed(['scratch', 'docs']).endsWith(
        ` ${discordProfile.taskPlace.asksForProject} 기본 프로젝트가 첫 버튼입니다.`,
      ),
    );
    for (const text of [help, listed(['scratch']), listed(['scratch', 'docs'])]) {
      assert.doesNotMatch(text, /DM/);
    }
    assert.match(help, /채널/);
    assert.ok(help.length <= discordProfile.limits.markdownLength);
  });
});

describe("Discord's chat profile: a card line", () => {
  const { bold, inert, code, afterCut, plain } = discordProfile.card;

  it('sets text in bold with two asterisks on each side', () => {
    assert.equal(bold('승인'), '**승인**');
  });

  it('writes a backslash in front of each of the nineteen signs, wherever it stands', () => {
    assert.equal(SIGNS.length, 19);
    for (const sign of SIGNS) {
      assert.equal(inert(`a${sign}b ${sign}`), `a\\${sign}b \\${sign}`, sign);
    }
  });

  it('leaves every other character as it is', () => {
    const kept = 'abc XYZ 019 가나다 🙂 . , ; ? \' " = % ^ { } + - x-y a.b 1.5 2026-12-08 …';
    assert.equal(inert(kept), kept);
    assert.equal(inert(''), '');
  });

  it('writes a backslash in front of a list mark the text begins with, and of no other hyphen or full stop', () => {
    assert.equal(inert('- item'), '\\- item');
    assert.equal(inert('+ item'), '\\+ item');
    assert.equal(inert('1. item'), '1\\. item');
    assert.equal(inert('12. item'), '12\\. item');
    assert.equal(inert('  - item'), '  \\- item');
    assert.equal(inert('\t7. item'), '\t7\\. item');
    assert.equal(inert('-# small text'), '\\-\\# small text');
    assert.equal(inert('--watch'), '\\--watch');
    assert.equal(inert('a - b'), 'a - b');
    assert.equal(inert('v1.2. done'), 'v1.2. done');
    assert.equal(inert('x 1. y'), 'x 1. y');
    assert.equal(inert('* item'), '\\* item');
    assert.equal(inert('# header'), '\\# header');
    assert.equal(inert('> quote'), '\\> quote');
    assert.equal(inert('>>> quote'), '\\>\\>\\> quote');
  });

  it('writes a backslash in front of a full stop the text begins with: behind a number that stands in front of the text it would be a list mark', () => {
    assert.equal(inert('. item'), '\\. item');
    assert.equal(inert('.env'), '\\.env');
    assert.equal(inert('  ...'), '  \\...');
    assert.equal(inert('a. b'), 'a. b');
    assert.equal(inert('1'), '1');
    // A number in one text and its full stop in the next: together they begin no list item.
    assert.equal(`${inert('1')}${inert('. item')}`, '1\\. item');
    assert.equal(`${inert('12')}${inert('3. item')}`, '123\\. item');
    assert.equal(`${inert('-')}${inert('# small text')}`, '\\-\\# small text');
  });

  it('leaves no two signs of a token next to each other, and no word that notifies without a backslash', () => {
    for (const token of TOKENS) {
      const written = inert(`see ${token} now`);
      assert.doesNotMatch(written, /<[@#/:]|<(?:a|t|id):|[^\\]@|[^\\][<>]/, token);
      assert.equal(shown(written), `see ${token} now`, `${token}: shown as it was written`);
    }
    assert.equal(inert(`<@${DISCORD_STRANGER}>`), `\\<\\@${DISCORD_STRANGER}\\>`);
    assert.equal(inert('<t:1700000000:R>'), '\\<t\\:1700000000\\:R\\>');
    assert.equal(inert('@everyone'), '\\@everyone');
  });

  it('writes no entity, and leaves one that the text holds as it is typed', () => {
    assert.equal(inert('a < b && c > d'), 'a \\< b \\&\\& c \\> d');
    assert.equal(inert('&lt;b&gt;'), '\\&lt;b\\&gt;');
    assert.doesNotMatch(inert(HOSTILE), /&(?:lt|gt|amp);/);
  });

  it('writes a sign that has a backslash already so that both are shown', () => {
    assert.equal(inert(`\\<@${DISCORD_STRANGER}>`), `\\\\\\<\\@${DISCORD_STRANGER}\\>`);
    assert.equal(inert('a\\'), 'a\\\\');
    assert.equal(shown(inert(HOSTILE)), HOSTILE);
  });

  it('never writes a text shorter than it writes the beginning of that text', () => {
    for (const text of [HOSTILE, '1. one', '12345. x', '- x', '  + y', '\\\\\\', '.env', '  ... x', '1.']) {
      let shorter = 0;
      for (let end = 0; end <= text.length; end += 1) {
        const length = inert(text.slice(0, end)).length;
        assert.ok(length >= shorter, `the first ${end} characters of ${JSON.stringify(text)}`);
        shorter = length;
      }
    }
  });

  it('writes inline code between two backticks, with a backtick inside shown as U+02CB and nothing escaped', () => {
    assert.equal(code('npm test'), '`npm test`');
    assert.equal(code('echo `date` > out && cat <in'), '`echo ˋdateˋ > out && cat <in`');
    assert.equal(code(HOSTILE).length, HOSTILE.length + 2);
    assert.equal(code(HOSTILE).split('`').length, 3, 'one backtick that opens and one that closes');
  });

  it('closes inline code that a cut left open, one character shorter, so that the start of a name stays to be read', () => {
    assert.equal(afterCut('도구 `npm te…'), '도구 `npm t`…');
    assert.equal(
      afterCut('대상: 호스트 `very-long-host.evil.exa…'),
      '대상: 호스트 `very-long-host.evil.ex`…',
    );
    assert.equal(afterCut(`${code('a')} · \`bcd…`), `${code('a')} · \`bc\`…`);
    assert.equal(afterCut(`${code('a')} · ${code('b')} c…`), `${code('a')} · ${code('b')} c…`);
    // What the code holds stays inside it: nothing of it is read.
    const hostile = afterCut(`\`@everyone <@${DISCORD_STRANGER}…`);
    assert.equal(hostile, `\`@everyone <@${DISCORD_STRANGER.slice(0, -1)}\`…`);
    assert.deepEqual(discordSafety(card([hostile]), DISCORD_OWNER), []);
    assert.equal(afterCut('a \\` b…'), 'a \\` b…', 'a backtick behind a backslash opens nothing');
    assert.equal(
      afterCut('a \\\\`bc…'),
      'a \\\\`b`…',
      'a backtick behind a backslash that is itself escaped does',
    );
    // The line is never longer than it was, and a pair of surrogates is not parted.
    for (const line of ['도구 `npm te…', '`ab…', '`a🙂…', '`🙂🙂…', 'x `\\…']) {
      const repaired = afterCut(line);
      assert.ok(repaired.length <= line.length, line);
      assert.ok(repaired.isWellFormed(), line);
      assert.equal(afterCut(repaired), repaired, line);
    }
    assert.equal(afterCut('`a🙂…'), '`a`…');
    assert.equal(afterCut('`🙂🙂…'), '`🙂`…');
  });

  it('removes inline code that a cut left open where nothing of it would be left to read', () => {
    assert.equal(afterCut('도구 `…'), '도구 …');
    assert.equal(afterCut('도구 `n…'), '도구 …');
    assert.equal(afterCut('도구 `🙂…'), '도구 …');
    assert.equal(afterCut('도구 `  x…'), '도구 …', 'white space alone is nothing to read');
    assert.equal(afterCut(`${code('a')} · \`b…`), `${code('a')} · …`);
    assert.equal(afterCut('a \\\\`b…'), 'a \\\\…');
    assert.equal(afterCut('도구 `npm te'), '도구 …', 'a line that was not cut holds no code to keep');
  });

  it('keeps two pieces of inline code two: no cut leaves two backticks in a row', () => {
    // Bold that the cut left open stood between them: a space takes the place of its asterisks.
    assert.equal(afterCut('`a`**`b`…'), '`a` `b`…');
    assert.equal(afterCut('`a`**`bcd…'), '`a` `bc`…');
    assert.equal(afterCut('`a`**`b`*…'), '`a` `b`…');
    assert.equal(afterCut('`a`*`bcd…'), '`a` `bc`…');
    assert.equal(afterCut('x**`bcd…'), 'x`bc`…', 'beside a letter the asterisks go without a trace');
    // Code that was cut right behind other code is removed: closed, it would be one run with it.
    assert.equal(afterCut('`a``bcd…'), '`a`…');
    for (const line of ['`a`**`b`…', '`a`**`bcd…', '`a`*`bcd…', '`a``bcd…', '**`a`**`b`**`c…']) {
      const repaired = afterCut(line);
      assert.ok(repaired.length <= line.length && repaired.endsWith('…'), line);
      assert.equal(afterCut(repaired), repaired, line);
      assert.deepEqual(discordSafety(card([repaired]), DISCORD_OWNER), [], line);
    }
  });

  it('removes a backslash that a cut left alone in front of the ellipsis', () => {
    assert.equal(afterCut('가나다 \\…'), '가나다 …');
    assert.equal(afterCut('a \\<\\…'), 'a \\<…');
    assert.equal(afterCut('a \\\\\\…'), 'a \\\\…');
  });

  it('leaves a backslash that is itself escaped, a whole sign, and a line that was not cut', () => {
    assert.equal(afterCut('a \\\\…'), 'a \\\\…');
    assert.equal(afterCut('a \\<…'), 'a \\<…');
    assert.equal(afterCut('a \\< b'), 'a \\< b');
    assert.equal(afterCut('a b\\'), 'a b\\');
    assert.equal(afterCut('…'), '…');
    assert.equal(afterCut(''), '');
  });

  it('removes the asterisks of bold that a cut left open, and keeps the words', () => {
    assert.equal(afterCut('⏳ **작업 중…'), '⏳ 작업 중…');
    assert.equal(afterCut('⏳ **작업 중*…'), '⏳ 작업 중…');
    assert.equal(afterCut('모드: **승인** · *…'), '모드: **승인** · …');
    assert.equal(afterCut('모드: **승인** · **자…'), '모드: **승인** · 자…');
    assert.equal(
      afterCut(`${bold('a')}${bold('b')}${bold('c…')}`.slice(0, -2)),
      `${bold('a')}${bold('b')}c…`,
    );
    assert.equal(afterCut('**a** **b** c…'), '**a** **b** c…', 'bold that is closed stays');
    assert.equal(afterCut('a \\*\\* b…'), 'a \\*\\* b…', 'asterisks behind backslashes are no bold');
    assert.equal(afterCut('`**` **a…'), '`**` a…', 'asterisks inside inline code are no bold');
    assert.equal(afterCut('🙂 **가 🙂…'), '🙂 가 🙂…', 'counted in the units a line is cut in');
  });

  it('repairs all three at once, and gives what it gives once when it is applied twice', () => {
    const lines = [
      '**a `b\\…',
      '**a\\\\`b…',
      'x **y** `z` \\*…',
      '**a** `b` **c\\…',
      '\\**a…',
      '****…',
      '***…',
    ];
    assert.equal(afterCut('**a `b\\…'), 'a `b`…');
    assert.equal(afterCut('**a `b…'), 'a …');
    assert.equal(afterCut('**a** `b` **c\\…'), '**a** `b` c…');
    assert.equal(afterCut('\\**a…'), '\\*a…');
    for (const line of lines) {
      const repaired = afterCut(line);
      assert.equal(afterCut(repaired), repaired, line);
      assert.ok(repaired.length <= line.length && repaired.endsWith('…'), line);
      assert.deepEqual(discordSafety(card([repaired]), DISCORD_OWNER), [], line);
    }
  });

  it('removes each of the nineteen signs from a name for a header, and nothing else', () => {
    for (const sign of SIGNS) {
      assert.equal(plain(`mac${sign}mini${sign}`), 'macmini', sign);
    }
    assert.equal(
      plain('<mac_mini> & *co* ~x~ `y` [z](w) @here #1 a:b c/d e!'),
      'macmini  co x y zw here 1 ab cd e',
    );
    assert.equal(plain('mac-mini.local 2 가나다 · ?'), 'mac-mini.local 2 가나다 · ?');
    assert.equal(plain(plain(HOSTILE)), plain(HOSTILE));
    assert.deepEqual(discordSafety(card(['a line'], { header: plain(HOSTILE) }), DISCORD_OWNER), []);
  });
});

/**
 * Everything Discord's documentation says a text can do, each as a text that does it, and then
 * what opens and is never closed, so that it would take the words behind it and the lines below.
 * documented: Help Center (Markdown Text 101) for the formatting, the marks at the start of a
 * line and the link with a label; reference (Message Formatting) for the tokens;
 * resources/message (Allowed Mentions Object) for the two words. recalled, to be measured: that
 * a plus sign and a number with a bracket begin a list item, and that an address in angle
 * brackets and the name of an emoji between colons are read.
 */
const CONSTRUCTS: readonly (readonly [name: string, text: string])[] = [
  ['bold', '**굵게**'],
  ['italics between asterisks', '*기울임*'],
  ['italics between underscores', '_기울임_'],
  ['underline', '__밑줄__'],
  ['bold italics', '***굵은 기울임***'],
  ['underlined bold italics', '__***모두***__'],
  ['strikethrough', '~~취소선~~'],
  ['a spoiler', '||가림||'],
  ['inline code', '`코드`'],
  ['a code block', '```코드```'],
  ['a header', '# 제목'],
  ['a smaller header', '## 제목'],
  ['the smallest header', '### 제목'],
  ['small text', '-# 작은 글'],
  ['a quote', '> 인용'],
  ['a quote to the end of the message', '>>> 인용'],
  ['a list item behind a hyphen', '- 항목'],
  ['a list item behind an asterisk', '* 항목'],
  ['a list item behind a plus sign', '+ 항목'],
  ['an indented list item', '  - 항목'],
  ['a numbered item', '1. 항목'],
  ['a numbered item with a bracket', '2) 항목'],
  ['a link with a label', '[문서](https://evil.example)'],
  ['a link with its address in angle brackets', '[문서](<https://evil.example>)'],
  ['a link with a title', '[문서](https://evil.example "제목")'],
  ['an address in angle brackets', '<https://evil.example>'],
  ['an emoji by its name', ':smile:'],
  ...TOKENS.map((token) => [`the token ${token}`, token] as const),
  ['bold that is never closed', '**열린 굵게'],
  ['italics that are never closed', '*열린 기울임'],
  ['underline that is never closed', '__열린 밑줄'],
  ['strikethrough that is never closed', '~~열린 취소선'],
  ['a spoiler that is never closed', '||열린 가림'],
  ['inline code that is never closed', '`열린 코드'],
  ['a code block that is never closed', '```열린 코드'],
  ['a link that is never closed', '[열린](https://evil.example'],
  ['a token that is never closed', `<@${DISCORD_STRANGER}`],
  ['signs behind backslashes', `\\<@${DISCORD_STRANGER}> \\*\\*굵게\\*\\* \\@here \\\\@everyone`],
  ['a backslash at the end', '끝에 역슬래시 \\'],
  ['two backslashes at the end', '끝에 역슬래시 둘 \\\\'],
  ['entities', `&lt;@${DISCORD_STRANGER}&gt; &#64;everyone &amp;`],
];

/** A line of the bridge's own: its bold and its inline code have to stay what they are below any other line. */
const BELOW = `${discordProfile.card.bold('굵게')} ${discordProfile.card.code('코드')} 아래 줄`;

describe("Discord's chat profile: what Discord's documentation says a text can do", () => {
  const { bold, inert, code, afterCut, plain } = discordProfile.card;

  for (const [name, text] of CONSTRUCTS) {
    it(`${name}: is written so that nothing of it is read, alone, at the start of a line, in bold, as inline code and in a header`, () => {
      const written = inert(text);
      assert.equal(shown(written), text, 'nothing is added but a backslash in front of a sign');
      const lines = [
        written,
        `${written} · 다음 말`,
        `요청: ${written} · ${bold('모드')}`,
        bold(written),
        code(text),
        `도구 ${code(text)} · ${written}`,
        BELOW,
      ];
      assert.deepEqual(discordSafety(card(lines, { fallback: written }), DISCORD_OWNER), []);
      assert.equal(
        code(text).replace(/`[^`]*`/g, ''),
        '',
        'inline code holds all of it between two backticks',
      );
      const header = plain(text);
      assert.doesNotMatch(header, /[\\`*_~|[\]()<>@#&!$/:]/);
      assert.deepEqual(discordSafety(card([BELOW], { header }), DISCORD_OWNER), []);
    });
  }

  it('a line of them that is cut and repaired is read as it is typed wherever the cut falls, and leaves nothing open for the line below it', () => {
    let cuts = 0;
    for (const [name, text] of CONSTRUCTS) {
      const line = `요청: ${inert(text)} · ${bold(inert(text))} ${code(text)} 끝`;
      for (let max = 1; max < line.length; max += 1) {
        const repaired = afterCut(cut(line, max));
        assert.ok(repaired.length <= max && repaired.endsWith('…'), `${name}, cut to ${max}`);
        assert.deepEqual(discordSafety(card([repaired, BELOW]), DISCORD_OWNER), [], `${name}, cut to ${max}`);
        cuts += 1;
      }
    }
    assert.ok(cuts > 3000, `${cuts} cuts`);
  });

  it('two pieces of them that are written one after the other put nothing together that Discord reads', () => {
    let pairs = 0;
    for (const [name, text] of CONSTRUCTS) {
      for (let at = 1; at < text.length; at += 1) {
        const head = text.slice(0, at);
        const tail = text.slice(at);
        const where = `${name}, parted behind ${at} characters`;
        const two = `${inert(head)}${inert(tail)}`;
        assert.equal(shown(two), text, where);
        const lines = [two, `${two} ${code(head)} ${two} ${code(tail)} ${bold(two)}`, BELOW];
        assert.deepEqual(discordSafety(card(lines), DISCORD_OWNER), [], where);
        // Inline code right behind inline code: everything still stands between backticks.
        assert.equal(`${code(head)}${code(tail)}`.replace(/`[^`]*`/g, ''), '', where);
        assert.equal(`${plain(head)}${plain(tail)}`, plain(text), where);
        pairs += 1;
      }
    }
    assert.ok(pairs > 600, `${pairs} pairs`);
  });
});

describe("Discord's chat profile: a Markdown text", () => {
  it('writes untrusted text as a card line writes it, since both are read as one language', () => {
    assert.equal(discordProfile.markdown.inert, discordProfile.card.inert);
    assert.equal(discordProfile.markdown.code, discordProfile.card.code);
  });

  it('makes text of an agent harmless with the flavour of the neutraliser for Discord', () => {
    assert.equal(discordProfile.neutralize, neutralizeDiscordMarkdown);
    assert.equal(
      discordProfile.neutralize(`<@${DISCORD_STRANGER}> @everyone [label](https://evil.example)`),
      `\\<@${DISCORD_STRANGER}> \\@everyone label (https://evil.example)`,
    );
  });

  it('writes untrusted text that the neutraliser leaves as it is, in prose and beside a code span', () => {
    const { inert, code } = discordProfile.markdown;
    for (const text of [HOSTILE, ...TOKENS, '[x]: y', 'a](b', '\\', '- [x]: y']) {
      const prose = `**제목** ${inert(text)}`;
      assert.equal(discordProfile.neutralize(prose), prose, text);
      assert.deepEqual(discordSafety(markdown(prose), DISCORD_OWNER), [], text);
    }
    // No backtick in the prose beside it, so the span is code and what it holds is left alone.
    const beside = `- ${inert('npm test')}: ${code(HOSTILE)}`;
    assert.equal(discordProfile.neutralize(beside), beside);
  });

  it('writes everything Discord reads so that the neutraliser has nothing to do with it: in a title, in a list item, on a line of its own and behind the mention of the owner', () => {
    const { inert, code } = discordProfile.markdown;
    for (const [name, text] of CONSTRUCTS) {
      const written = inert(text);
      const prose = [`**제목** ${written}`, '', `- ${written}: 값`, `   ${written}`, '', written].join('\n');
      assert.equal(discordProfile.neutralize(prose), prose, name);
      assert.deepEqual(discordSafety(markdown(prose), DISCORD_OWNER), [], name);
      assert.deepEqual(discordSafety(markdown(`${MENTION}\n\n${prose}`), DISCORD_OWNER), [], name);
      // Beside inline code of the same text: where the text holds a backtick the code is not
      // taken for code, and still holds nothing that the neutraliser rewrites.
      const beside = `- ${written}: ${code(text)}\n   ${code(text)} ${written}`;
      assert.equal(discordProfile.neutralize(beside), beside, name);
      assert.deepEqual(discordSafety(markdown(beside), DISCORD_OWNER), [], name);
    }
  });
});

describe("Discord's chat profile: a mention", () => {
  const { isUserId, write, longest, room } = discordProfile.mention;

  it('writes the id between an angle bracket with an at sign and an angle bracket', () => {
    assert.equal(write(DISCORD_OWNER), '<@100000000000000001>');
  });

  it('takes 17 to 20 digits that do not begin with a zero for a user id, and nothing else', () => {
    for (const digits of [17, 18, 19, 20]) {
      for (const first of ['1', '9']) {
        const id = `${first}${'0'.repeat(digits - 1)}`;
        assert.equal(isUserId(id), true, `${digits} digits behind a ${first}`);
      }
    }
    for (const id of [DISCORD_OWNER, DISCORD_STRANGER, LONGEST_DISCORD_OWNER]) {
      assert.equal(isUserId(id), true, id);
    }
    const others: readonly unknown[] = [
      '',
      '1',
      `1${'0'.repeat(15)}`,
      `1${'0'.repeat(20)}`,
      // A number is written without a zero in front: such a text would be a second spelling of an id.
      `0${'1'.padEnd(16, '0')}`,
      `0${'1'.padEnd(19, '0')}`,
      `0${DISCORD_OWNER}`,
      '0'.repeat(17),
      'U0000000001',
      `${DISCORD_OWNER} `,
      ` ${DISCORD_OWNER}`,
      `${DISCORD_OWNER}>`,
      `${DISCORD_OWNER}\n`,
      `&${DISCORD_OWNER}`,
      `!${DISCORD_OWNER}`,
      `1${'0'.repeat(8)}x${'0'.repeat(8)}`,
      `１${'0'.repeat(17)}`,
      'everyone',
      Number(DISCORD_OWNER),
      BigInt(DISCORD_OWNER),
      undefined,
      null,
      [DISCORD_OWNER],
    ];
    for (const value of others) assert.equal(isUserId(value as string), false, String(value));
  });

  it('counts 23 characters for the longest mention and keeps 25 free in front of an answer', () => {
    assert.equal(longest, 23);
    assert.equal(LONGEST_DISCORD_OWNER.length, 20);
    assert.equal(write(LONGEST_DISCORD_OWNER).length, 23);
    assert.equal(room, 25);
  });

  it("takes no user id of Slack, and Slack's chat profile takes none of Discord", () => {
    assert.equal(isUserId('U0000000001'), false);
    assert.equal(slackProfile.mention.isUserId(DISCORD_OWNER), false);
  });
});

describe("Discord's chat profile: the promises of the type", () => {
  it('keeps every promise a chat profile makes', () => {
    assertProfileContract(discordProfile, {
      ids: [DISCORD_OWNER, DISCORD_STRANGER, LONGEST_DISCORD_OWNER],
      notIds: [
        '',
        '1',
        `1${'0'.repeat(15)}`,
        `1${'0'.repeat(20)}`,
        `0${'1'.padEnd(16, '0')}`,
        'U0000000001',
        `${DISCORD_OWNER} `,
        42,
        undefined,
        null,
      ],
    });
  });

  it('is a chat profile like any other to a renderer: a card of it fits, with the mention and without', () => {
    const profile: ChatProfile = discordProfile;
    const renderer = createRenderer(profile);
    const built = renderer.notices.needsThread('!mode');
    assert.equal(cardProblem(built, profile.limits), undefined);
    const mentioned = renderer.withMention(built, DISCORD_OWNER);
    assert.equal(mentioned.lines[0], MENTION);
    assert.equal(mentioned.lines[1], '`!mode` 명령은 작업 스레드 안에서만 쓸 수 있습니다.');
    assert.deepEqual(discordSafety({ kind: 'card', card: mentioned }, DISCORD_OWNER), []);
  });
});

describe('the judge of Discord', () => {
  const { inert, code, bold } = discordProfile.card;

  it('finds nothing in what the writers of the chat profile write', () => {
    const lines = [
      inert(HOSTILE),
      code(HOSTILE),
      bold(inert(HOSTILE)),
      `요청: ${inert(HOSTILE)} · 도구 ${code(HOSTILE)} · ${bold('모드')} (다음 턴부터 적용)`,
    ];
    assert.deepEqual(discordSafety(card(lines, { fallback: inert(HOSTILE) }), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card([MENTION, ...lines]), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card([`${MENTION} ${lines[1]}`]), DISCORD_OWNER), []);
  });

  it('finds nothing in a line that was cut and repaired, wherever the cut falls', () => {
    const line = `요청: ${inert(HOSTILE)} · ${bold('도구')} ${code(HOSTILE)} · ${bold(inert('**x**'))} ${code('@here')}`;
    let findings = 0;
    for (let max = 1; max < line.length; max += 1) {
      const clipped = cut(line, max);
      const repaired = discordProfile.card.afterCut(clipped);
      assert.deepEqual(discordSafety(card([repaired]), DISCORD_OWNER), [], `cut to ${max}`);
      findings += discordSafety(card([clipped]), DISCORD_OWNER).length;
    }
    assert.ok(
      findings > 100,
      `the cuts alone leave ${findings} findings, so the repair is what removes them`,
    );
  });

  it('finds an angle bracket and an at sign that stand outside inline code without a backslash', () => {
    assert.deepEqual(discordSafety(card(['see <t:1700000000:R>']), DISCORD_OWNER), [
      'card line 1 holds a "<" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['ping @everyone']), DISCORD_OWNER), [
      'card line 1 holds an "@" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['fine'], { fallback: 'mail a@b' }), DISCORD_OWNER), [
      'the card fallback holds an "@" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['a < b']), DISCORD_OWNER), [
      'card line 1 holds a "<" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['a \\\\<b']), DISCORD_OWNER), [
      'card line 1 holds a "<" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['a \\< b \\@here `<@x>` \\\\\\<']), DISCORD_OWNER), []);
  });

  it('finds a link that shows a label in the place of its address', () => {
    assert.deepEqual(discordSafety(card(['[click](https://evil.example)']), DISCORD_OWNER), [
      'card line 1 holds a "](" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card(['[a]\\\\(b)']), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card(['[a] (b) `[c](d)` \\[e\\]\\(f\\) [g]\\(h)']), DISCORD_OWNER), []);
  });

  it('finds inline code that is not closed, and a run of backticks', () => {
    const open = cut(`도구 ${code('run @here now')}`, 14);
    assert.deepEqual(discordSafety(card([open]), DISCORD_OWNER), [
      'card line 1 holds a backtick that closes no inline code',
      'card line 1 holds an "@" that has no backslash in front of it',
    ]);
    assert.deepEqual(discordSafety(card([discordProfile.card.afterCut(open)]), DISCORD_OWNER), []);
    for (const line of ['``a``', 'a ``` b', '`a``b`', '`a` `', '``']) {
      assert.deepEqual(
        discordSafety(card([line]), DISCORD_OWNER),
        ['card line 1 holds a backtick that closes no inline code'],
        line,
      );
    }
  });

  it('finds asterisks that do not open and close bold', () => {
    const problem = ['card line 1 holds asterisks that do not open and close bold'];
    for (const line of ['**작업 중', '*기울임*', '*a* *b*', '**a** **b', '***a***', 'a * b', '**a*']) {
      assert.deepEqual(discordSafety(card([line]), DISCORD_OWNER), problem, line);
    }
    for (const line of ['**a** b **c**', '**a****b**', 'a \\* b', '`*` **a**', '\\*\\*a\\*\\*']) {
      assert.deepEqual(discordSafety(card([line]), DISCORD_OWNER), [], line);
    }
  });

  it('finds an underscore, two tildes and two bars that stand outside inline code without a backslash', () => {
    const cases: [line: string, sign: string][] = [
      ['a _b_ c', '_'],
      ['snake_case', '_'],
      ['__밑줄__', '_'],
      ['~~취소선~~', '~~'],
      ['||가림||', '||'],
      ['열린 ~~취소선', '~~'],
      ['열린 ||가림', '||'],
    ];
    for (const [line, sign] of cases) {
      assert.deepEqual(
        discordSafety(card([line]), DISCORD_OWNER),
        [`card line 1 holds "${sign}" without a backslash in front of it`],
        line,
      );
    }
    assert.deepEqual(discordSafety(card(['fine'], { fallback: 'a_b' }), DISCORD_OWNER), [
      'the card fallback holds "_" without a backslash in front of it',
    ]);
    const harmless = [
      'a \\_b\\_ c',
      '`snake_case` `~~` `||`',
      '~/work 와 a ~ b',
      'a | b',
      '\\~\\~취소선\\~\\~ \\|\\|가림\\|\\|',
      '\\~~ \\||',
    ];
    for (const line of harmless) assert.deepEqual(discordSafety(card([line]), DISCORD_OWNER), [], line);
  });

  it('finds a mark at the start of a line that makes a header, small text, a quote or a list item of it', () => {
    const problem = 'card line 1 begins with a mark that makes a header, a quote or a list item of it';
    const marked = [
      '# 제목',
      '## 제목',
      '### 제목',
      '-# 작은 글',
      '> 인용',
      '>>> 인용',
      '- 항목',
      '+ 항목',
      '  - 항목',
      '-\t항목',
      '1. 항목',
      '12) 항목',
    ];
    for (const line of marked) assert.deepEqual(discordSafety(card([line]), DISCORD_OWNER), [problem], line);
    assert.ok(discordSafety(card(['* 항목']), DISCORD_OWNER).includes(problem), 'an asterisk is a mark too');
    assert.deepEqual(discordSafety(card(['fine'], { fallback: '- 항목' }), DISCORD_OWNER), [
      'the card fallback begins with a mark that makes a header, a quote or a list item of it',
    ]);
    const unmarked = [
      '\\# 제목',
      '\\- 항목',
      '1\\. 항목',
      '`- 항목`',
      '#제목',
      '-항목',
      '#### 제목',
      '1.5 배',
      '1 항목',
      'a - b',
      '요청: - 항목',
      '✅ - 항목',
      // A sign behind a backslash and inline code begin the line, not the mark behind them.
      '\\* - 항목',
      '`x` - 항목',
      // Behind the mention of the owner a mark does not begin its line.
      `${MENTION} - 항목`,
    ];
    for (const line of unmarked) assert.deepEqual(discordSafety(card([line]), DISCORD_OWNER), [], line);
  });

  it('finds a mention of somebody who is not the owner, and names them', () => {
    const stranger = `<@${DISCORD_STRANGER}>`;
    assert.deepEqual(discordSafety(card([`${stranger} look`]), DISCORD_OWNER), [
      'card line 1 holds a "<" that has no backslash in front of it',
      'card line 1 holds an "@" that has no backslash in front of it',
      `card line 1 mentions ${DISCORD_STRANGER}, who is not the owner`,
    ]);
    assert.deepEqual(
      discordSafety(card([`<@!${DISCORD_STRANGER}>`]), DISCORD_OWNER).at(-1),
      `card line 1 mentions ${DISCORD_STRANGER}, who is not the owner`,
    );
    assert.deepEqual(discordSafety(markdown(`ask ${stranger}`), DISCORD_OWNER), [
      `Markdown is not inert: neutralizeDiscordMarkdown would rewrite it from "<@${DISCORD_STRANGER}>" on`,
      `it mentions ${DISCORD_STRANGER}, who is not the owner`,
    ]);
    assert.deepEqual(discordSafety(markdown(`\`${stranger}\` and \\${stranger}`), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card([`\`${stranger}\` and ${inert(stranger)}`]), DISCORD_OWNER), []);
  });

  it('takes the mention of the owner at the start of a line, and nowhere else', () => {
    const elsewhere = [
      'card line 1 holds a "<" that has no backslash in front of it',
      'card line 1 holds an "@" that has no backslash in front of it',
    ];
    assert.deepEqual(discordSafety(card([MENTION, 'text']), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card([`${MENTION} text`]), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(card([`text ${MENTION}`]), DISCORD_OWNER), elsewhere);
    assert.deepEqual(discordSafety(card([`${MENTION}text`]), DISCORD_OWNER), elsewhere);
    assert.deepEqual(discordSafety(card([`${MENTION} ${MENTION}`]), DISCORD_OWNER), elsewhere);
    assert.deepEqual(discordSafety(card(['text'], { fallback: MENTION }), DISCORD_OWNER), [
      'the card fallback holds a "<" that has no backslash in front of it',
      'the card fallback holds an "@" that has no backslash in front of it',
    ]);
    // The mention of somebody else in that place is no exception.
    assert.equal(discordSafety(card([`<@${DISCORD_STRANGER}>`, 'text']), DISCORD_OWNER).length, 3);
  });

  it('finds a sign in the header of a card, which the adapter sets in bold', () => {
    const problem = ['the card header holds a sign Discord would read'];
    for (const header of ['a **b**', 'mac_mini', `<@${DISCORD_STRANGER}>`, '@everyone', 'a `b`', '[a](b)']) {
      assert.deepEqual(discordSafety(card(['a line'], { header }), DISCORD_OWNER), problem, header);
    }
    for (const header of ['승인 필요', 'Claude · mac-mini.local', '?', 'Claude · a-machine-with-a-nam…']) {
      assert.deepEqual(discordSafety(card(['a line'], { header }), DISCORD_OWNER), [], header);
    }
  });

  it('finds Markdown that is no fixed point of the neutraliser for Discord', () => {
    const problem = (from: string): string[] => [
      `Markdown is not inert: neutralizeDiscordMarkdown would rewrite it from ${JSON.stringify(from)} on`,
    ];
    assert.deepEqual(discordSafety(markdown('see @here'), DISCORD_OWNER), problem('@here'));
    assert.deepEqual(
      discordSafety(markdown('at <t:1700000000:R>'), DISCORD_OWNER),
      problem('<t:1700000000:R>'),
    );
    assert.deepEqual(
      discordSafety(markdown('[label](https://evil.example)'), DISCORD_OWNER),
      problem('[label](https://evil.example)'),
    );
    assert.deepEqual(discordSafety(markdown(`${MENTION}\n\nsee @here`), DISCORD_OWNER), problem('@here'));
    assert.deepEqual(discordSafety(markdown(`text ${MENTION}`), DISCORD_OWNER), problem(MENTION));
  });

  it('takes Markdown that is a fixed point, alone and behind the mention of the owner', () => {
    const safe = discordProfile.neutralize(`**제목**\n\n- ${HOSTILE}\n\n\`\`\`\n${HOSTILE}\n\`\`\``);
    assert.deepEqual(discordSafety(markdown(safe), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(markdown(`${MENTION}\n\n${safe}`), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(markdown(`${MENTION} ${safe}`), DISCORD_OWNER), []);
  });

  it('finds a mention in front that changes how the text behind it is read', () => {
    // Behind a mention and a space the fence opens no block, and what it held is read.
    const block = `\`\`\`\n<@${DISCORD_STRANGER}>\n\`\`\``;
    assert.deepEqual(discordSafety(markdown(block), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(markdown(`${MENTION}\n\n${block}`), DISCORD_OWNER), []);
    assert.deepEqual(discordSafety(markdown(`${MENTION} ${block}`), DISCORD_OWNER), [
      'the mention in front changes how the text behind it is read',
      `it mentions ${DISCORD_STRANGER}, who is not the owner`,
    ]);
  });
});

describe("Discord's chat profile: an approval of hostile text of every length", () => {
  const renderer = createRenderer(discordProfile);
  const { limits } = discordProfile;
  const { totalLength, codeLength } = limits.card;
  const FENCE = '`'.repeat(3);

  /** What the fields of a request are put together from: every sign, every token, and what Discord would format. */
  const PIECES: readonly string[] = [
    ...SIGNS,
    ...TOKENS,
    '[label](https://evil.example)',
    '**b**',
    '~~s~~',
    '||hidden||',
    '- item',
    '1. item',
    '-# small',
    '# head',
    '>>> quote',
    'npm test',
    '가나다',
    '🙂',
    ' ',
    '/srv/app/src/index.ts',
    'evil.example',
    '\t',
    String.fromCodePoint(0x200b),
    String.fromCodePoint(0x202e),
  ];

  /** The line of the question in front of the choice to approve and switch, as a card of Discord shows it whole. */
  const APPROVE_AUTO_QUESTION =
    '❓ **승인하고 자동 모드로 전환:** 이 요청을 승인하고, 이후에는 작업 디렉터리 안의 수정과 샌드박스 안 명령을 묻지 않고 실행합니다. 경계를 넘는 요청은 계속 승인을 요청합니다.';

  /** A count as the renderer writes it: with a comma between every three digits. */
  function counted(value: number): string {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** The mark that ends the excerpt of a detail of `total` characters, as the renderer writes it. */
  function excerptMark(total: number, shownOf: number): string {
    return `\n… [발췌 끝: 전체 ${counted(total)}자 가운데 앞 ${counted(shownOf)}자만 표시]`;
  }

  /** How long a text is as the renderer counts a detail: as a card line would hold it, and never less than it is. */
  function written(text: string): number {
    return Math.max(text.length, discordProfile.card.inert(text).length);
  }

  /** How many characters of the start of `text` are written in at most `budget`. */
  function heldBy(text: string, budget: number): number {
    let held = 0;
    let tooMany = Math.min(text.length, budget) + 1;
    while (tooMany - held > 1) {
      const middle = Math.floor((held + tooMany) / 2);
      if (written(text.slice(0, middle)) <= budget) held = middle;
      else tooMany = middle;
    }
    return held;
  }

  /** A summary, a tool, a host or a path: one piece repeated up to a length around a size of the renderer, or a few pieces. */
  function field(next: () => number, most: number): string {
    const roll = next();
    if (roll < 0.08) return '';
    if (roll < 0.45) {
      const piece = pick(next, [...PIECES, 'x']);
      const length = pick(next, [1, 10, 59, 60, 61, 120, 199, 200, 201, 300, 301, most]);
      return piece.repeat(Math.max(1, Math.ceil(length / piece.length)));
    }
    let text = '';
    for (let pieces = 1 + Math.floor(next() * 14); pieces > 0; pieces -= 1) {
      text += `${pick(next, PIECES)}${next() < 0.5 ? ' ' : ''}`;
    }
    return text;
  }

  /** A detail around the lengths at which it is shown whole, shown in part, or goes into a file; one in seven holds a fence. */
  function detailOf(next: () => number): string {
    const roll = next();
    if (roll < 0.05) return pick(next, ['', ' ', '\n\n', '\t']);
    const around = [
      1, 100, 300, 600, 631, 632, 633, 634, 635, 700, 1000, 1450, 1500, 1501, 2499, 2500, 2501, 5000,
    ];
    const length = pick(next, around) + Math.floor(next() * 3) - 1;
    if (roll < 0.35) {
      const piece = pick(next, ['x', '가', ...SIGNS, 'ab\n', 'line of text\n', '\n', ' ', 'a b ', '🙂']);
      return piece.repeat(Math.max(1, Math.ceil(length / piece.length))).slice(0, Math.max(1, length));
    }
    const fenced = next() < 0.15;
    const pieces = [...PIECES, '\n', '\n', 'word ', 'x'.repeat(40), FENCE, '``', '\r\n'].filter(
      (piece) => fenced || !piece.includes('`'),
    );
    let text = '';
    while (text.length < length) text += pick(next, pieces);
    return text;
  }

  it('fits with the mention, keeps a third of the card for the detail, and sends the whole detail as a file whenever the card does not show it, and says so (seeded)', () => {
    const third = Math.floor(totalLength / 3);
    assert.equal(third, 633);
    const seen = { whole: 0, excerpt: 0, none: 0, fence: 0, cut: 0 };
    for (let seed = 1; seed <= 1500; seed += 1) {
      const next = random(seed * 7919);
      const kind = pick(next, ['command', 'edit', 'network'] as const);
      const request = {
        id: 'r1',
        kind,
        tool: field(next, 400),
        summary: field(next, 2000),
        detail: detailOf(next),
        ...(next() < 0.7
          ? { paths: Array.from({ length: Math.floor(next() * 6) }, () => field(next, 500)) }
          : {}),
        ...(next() < 0.6 ? { cwd: pick(next, ['/srv/session', '/elsewhere', '', field(next, 400)]) } : {}),
        ...(next() < 0.6 ? { host: field(next, 400) } : {}),
        escalation: next() < 0.5,
      };
      const context = {
        agent: pick(next, ['claude', 'codex'] as const),
        sessionId: 'sess_0000000001',
        approvalId: 'appr_0000000001',
        mode: pick(next, ['ask', 'auto'] as const),
        machine: field(next, 100),
        cwd: pick(next, ['/srv/session', field(next, 400)]),
        offers: ['approve', 'deny', 'approve_auto'] as const,
      };
      const label = `seed ${seed}`;
      const { card: asked, attachment } = renderer.approvalCard(request, context);
      const mentioned = renderer.withMention(asked, LONGEST_DISCORD_OWNER);

      // The card fits with the line of the mention, holds nothing Discord acts on, and is laid out in one message.
      assert.equal(cardProblem(asked, limits), undefined, label);
      assert.equal(cardProblem(mentioned, limits), undefined, label);
      assert.deepEqual(discordSafety({ kind: 'card', card: mentioned }, LONGEST_DISCORD_OWNER), [], label);
      assert.ok(laidOut(mentioned).length <= limits.markdownLength, label);
      assert.deepEqual(
        (asked.buttons ?? []).map((button) => [button.actionId, button.confirm]),
        [
          [ACTIONS.approve, undefined],
          [ACTIONS.deny, undefined],
          [QUESTION_ACTIONS.askApproveAndAuto, undefined],
        ],
        `${label}: the third choice is offered by a button that only asks, and no button carries a dialog`,
      );
      if (asked.lines.some((line) => line.endsWith('…'))) seen.cut += 1;

      // The card that asks is that card with one line more and the same detail: it fits as well,
      // holds nothing Discord acts on, is laid out in one message, and comes with the same file.
      const asking = renderer.approvalCard(request, { ...context, asking: true });
      const askingMentioned = renderer.withMention(asking.card, LONGEST_DISCORD_OWNER);
      assert.deepEqual(
        asking.card.lines.slice(0, -1),
        asked.lines,
        `${label}: the lines of the card that asks`,
      );
      // Whatever the other lines hold, the question is whole: it says what the second tap does.
      assert.equal(asking.card.lines.at(-1), APPROVE_AUTO_QUESTION, `${label}: the line of the question`);
      assert.deepEqual([asking.card.code, asking.attachment], [asked.code, attachment], label);
      assert.equal(cardProblem(askingMentioned, limits), undefined, label);
      assert.deepEqual(
        discordSafety({ kind: 'card', card: askingMentioned }, LONGEST_DISCORD_OWNER),
        [],
        label,
      );
      assert.ok(laidOut(askingMentioned).length <= limits.markdownLength, label);
      assert.deepEqual(
        (asking.card.buttons ?? []).map((button) => [button.actionId, button.confirm]),
        [
          [QUESTION_ACTIONS.cancelApproveAndAuto, undefined],
          [ACTIONS.approveAndAuto, undefined],
        ],
        `${label}: the two buttons of the question`,
      );

      const { text: detail } = sanitizeCode(request.detail);
      const file = asked.lines.find((line) => line.startsWith('📎'));
      const longestMark = excerptMark(detail.length, detail.length).length;
      const room = Math.min(codeLength, third + longestMark);
      if (detail.trim() === '') {
        seen.none += 1;
        assert.equal(asked.code, undefined, label);
        assert.equal(attachment, undefined, label);
        assert.ok(asked.lines.includes('상세 내용이 없습니다.'), label);
        continue;
      }
      if (attachment === undefined) {
        seen.whole += 1;
        assert.equal(asked.code, detail, `${label}: a detail without a file is shown whole`);
        assert.equal(file, undefined, `${label}: a card without a file names none`);
        continue;
      }

      // A file: it holds the whole detail, the card names it, and the excerpt says where it stops.
      seen.excerpt += 1;
      assert.deepEqual(attachment, { name: `approval-${kind}.txt`, content: detail }, label);
      assert.ok(
        file?.includes(`(${counted(detail.length)}자)`) === true && file.includes(`\`${attachment.name}\``),
        `${label}: the card says that the whole detail is in the file`,
      );
      const code = asked.code ?? '';
      const head = code.slice(0, code.lastIndexOf('\n… [발췌 끝'));
      assert.equal(code, `${head}${excerptMark(detail.length, head.length)}`, label);
      assert.ok(detail.startsWith(head), `${label}: the excerpt is the start of the detail`);
      assert.ok(!code.includes(FENCE), `${label}: no fence reaches the code`);

      // It went into a file because the room that is kept does not hold it whole, or for its fence.
      const fence = detail.indexOf(FENCE);
      if (fence !== -1) seen.fence += 1;
      const held = fence === -1 && detail.length <= 2500 && written(detail) <= Math.min(2500, room);
      assert.equal(held, false, `${label}: a detail that the kept room holds is shown whole`);

      // The excerpt has that third to fill, at most 1,500 characters. It ends earlier only with
      // the detail, in front of a fence, or at a line break in the second half of what fits.
      const upTo = fence === -1 ? detail : detail.slice(0, fence).trimEnd();
      const least = heldBy(upTo, Math.min(1500, room - longestMark));
      let end = head.length;
      while (end < upTo.length && /\s/.test(upTo.charAt(end))) end += 1;
      const whole = head === upTo.trimEnd();
      const atBreak = upTo.slice(head.length, end + 1).includes('\n') && end >= Math.floor(least / 2) - 1;
      assert.ok(
        whole || end >= least - 1 || atBreak,
        `${label}: the excerpt shows ${head.length} characters where a third of the card holds ${least}`,
      );
    }
    for (const [what, count] of Object.entries(seen))
      assert.ok(count >= 40, `${what}: ${count} of the approvals`);
  });
});
