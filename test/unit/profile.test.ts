/**
 * Slack's chat profile holds the sizes and writes the signs the core had for Slack before there
 * was a chat profile, written out here so that a changed value fails by its number.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MENTION_ROOM } from '../../src/core/answer.ts';
import { FILE_NAME_LIMIT } from '../../src/core/cards.ts';
import { DEFAULT_CHUNK_LIMIT, DEFAULT_MAX_CHUNKS } from '../../src/core/chunk.ts';
import { neutralizeMarkdown } from '../../src/core/markdown-safety.ts';
import { DEFAULT_OUTBOX_OPTIONS } from '../../src/core/outbox.ts';
import { type ChatProfile, profileOr, slackProfile } from '../../src/core/profile.ts';
import { plainTextCard } from '../../src/core/render.ts';
import { CARD_LIMITS, MARKDOWN_LIMIT } from '../../src/core/types.ts';
import { assertProfileContract } from '../fakes/profile-contract.ts';
import { TOY_OWNER, toyProfile } from '../fakes/toy-profile.ts';

const OWNER = 'U0000000001';

/** The longest user id Slack's chat profile takes: 40 characters. */
const LONGEST_OWNER = `W${'0'.repeat(39)}`;

describe("Slack's chat profile: the sizes", () => {
  it('holds a Markdown text of 12,000 characters and the twelve sizes of a card', () => {
    assert.equal(slackProfile.limits.markdownLength, 12_000);
    assert.deepEqual(slackProfile.limits.card, {
      fallbackLength: 300,
      headerLength: 150,
      lines: 40,
      lineLength: 3000,
      codeLength: 12_000,
      buttons: 25,
      actionIdLength: 255,
      buttonValueLength: 2000,
      confirmTitleLength: 100,
      confirmTextLength: 300,
      confirmButtonLength: 30,
      totalLength: 16_000,
    });
  });

  it('shows a run of three backticks in preformatted text as written, and names a file with up to 255 characters', () => {
    assert.equal(slackProfile.limits.fenceInCode, true);
    assert.equal(slackProfile.limits.fileNameLength, 255);
  });

  it('holds exactly these limits and no other', () => {
    assert.deepEqual(Object.keys(slackProfile.limits).sort(), [
      'card',
      'fenceInCode',
      'fileNameLength',
      'markdownLength',
    ]);
  });

  it('splits an answer into at most 3 messages of 11,500 characters', () => {
    assert.deepEqual(slackProfile.answer, { chunkLength: 11_500, maxChunks: 3 });
  });

  it('paces the outbox at a post a second, an edit every three seconds, two seconds for each message shown and 30 edits a minute', () => {
    assert.deepEqual(slackProfile.pace, {
      postIntervalMs: 1000,
      activityIntervalMs: 3000,
      activityPerSessionMs: 2000,
      activityPerMinute: 30,
    });
  });

  it('tells an agent to use standard Markdown, tables among it, and that mentions do not work', () => {
    assert.equal(
      slackProfile.formattingRule,
      'Use standard Markdown: headings, lists, tables and fenced code blocks. Mentions of people and channels do not work from your text, and a link is shown with its address.',
    );
  });

  it('says that the id of a message is the time it was sent', () => {
    assert.equal(slackProfile.messageIdIsTime, true);
  });

  it('says that a deletion names the author of the message, and that a mention an edit adds notifies', () => {
    assert.equal(slackProfile.deletionNamesAuthor, true);
    assert.equal(slackProfile.editNotifies, true);
  });

  it('names a direct message to the bot as the place where a task is started, in the four sentences the help and the list of projects have for it', () => {
    assert.deepEqual(slackProfile.taskPlace, {
      starts: '봇에게 DM을 보내면 새 작업이 시작됩니다.',
      withoutProject:
        '프로젝트를 고르지 않은 DM은 등록된 프로젝트가 하나면 그 프로젝트에서 실행하고, 여러 개면 어느 프로젝트에서 실행할지 버튼으로 묻습니다(기본 프로젝트가 첫 버튼).',
      asksForProject: '프로젝트를 고르지 않은 DM에는 어느 프로젝트에서 실행할지 버튼으로 묻습니다.',
      runsInDefault: '프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.',
    });
    for (const sentence of Object.values(slackProfile.taskPlace)) {
      assert.equal(slackProfile.neutralize(sentence), sentence);
    }
  });

  it('has no writer for a run of three backticks in preformatted text, which Slack shows as written: an answer shown as plain text keeps its fences', () => {
    assert.equal(slackProfile.limits.fenceInCode, true);
    assert.equal('unfenced' in slackProfile.card, false);
    const fence = '`'.repeat(3);
    const answer = `first line\n\n${fence}ts\nconst a = 1;\n${fence}\n\nlast line`;
    assert.equal(plainTextCard(answer).code, answer);
  });

  it('shows a piece of an answer as long as a piece gets whole on the card that takes its place when Slack refuses it as Markdown', () => {
    const { answer, limits, mention } = slackProfile;
    assert.ok(answer.chunkLength <= limits.card.codeLength);
    // What a card leaves beside the longest mention and a space and the two lines of that card.
    const lines =
      '서식을 적용하지 못해 일반 텍스트로 표시합니다.'.length +
      '⚠️ 길이 제한으로 뒷부분을 생략했습니다.'.length;
    assert.ok(answer.chunkLength <= limits.card.totalLength - (mention.longest + 1) - lines);
  });
});

describe("Slack's chat profile: a card line", () => {
  const { bold, inert, code, afterCut, plain } = slackProfile.card;

  it('sets text in bold with one asterisk on each side', () => {
    assert.equal(bold('승인'), '*승인*');
  });

  it('writes the ampersand and the two angle brackets of untrusted text as entities, and nothing else', () => {
    assert.equal(inert('a < b && c > d'), 'a &lt; b &amp;&amp; c &gt; d');
    assert.equal(inert('<!channel> <@U0000000001>'), '&lt;!channel&gt; &lt;@U0000000001&gt;');
    assert.equal(inert('*bold* _it_ `tick` ~s~'), '*bold* _it_ `tick` ~s~');
  });

  it('writes inline code between two backticks, with a backtick inside shown as U+02CB and the three signs as entities', () => {
    assert.equal(code('npm test'), '`npm test`');
    assert.equal(code('echo `date` > out && cat <in'), '`echo ˋdateˋ &gt; out &amp;&amp; cat &lt;in`');
  });

  it('removes half an entity that a cut left in front of the ellipsis', () => {
    for (const half of ['&', '&a', '&am', '&amp', '&l', '&lt', '&g', '&gt']) {
      assert.equal(afterCut(`가나다 ${half}…`), '가나다 …', half);
    }
  });

  it('leaves a whole entity, and a line that was not cut, as they are', () => {
    assert.equal(afterCut('a &amp;…'), 'a &amp;…');
    assert.equal(afterCut('a &lt;b…'), 'a &lt;b…');
    assert.equal(afterCut('a &amp; b'), 'a &amp; b');
    assert.equal(afterCut('…'), '…');
  });

  it('removes each of the seven signs of Slack markup from a name for a header', () => {
    for (const sign of ['&', '<', '>', '*', '_', '~', '`']) {
      assert.equal(plain(`mac${sign}mini${sign}`), 'macmini', sign);
    }
    assert.equal(plain('<mac_mini> & *co* ~x~ `y`'), 'macmini  co x y');
    assert.equal(plain('mac-mini.local (2)'), 'mac-mini.local (2)');
  });
});

describe("Slack's chat profile: a Markdown text", () => {
  const { inert, code } = slackProfile.markdown;

  it('writes untrusted prose with a backslash in front of Markdown punctuation and the three signs as entities', () => {
    assert.equal(
      inert('fix `parse` [x](y) *a* _b_ ~c~ | d \\'),
      'fix \\`parse\\` \\[x\\]\\(y\\) \\*a\\* \\_b\\_ \\~c\\~ \\| d \\\\',
    );
    assert.equal(inert('<@U0000000001> & <!here>'), '&lt;@U0000000001&gt; &amp; &lt;!here&gt;');
  });

  it('writes a code span between two backticks, with a backtick inside shown as U+02CB and nothing escaped', () => {
    assert.equal(code('~/work/site'), '`~/work/site`');
    assert.equal(code('a `b` <c> & [d](e)'), '`a ˋbˋ <c> & [d](e)`');
  });
});

describe("Slack's chat profile: a mention", () => {
  const { isUserId, write, longest, room } = slackProfile.mention;

  it('writes the id between an angle bracket with an at sign and an angle bracket', () => {
    assert.equal(write(OWNER), '<@U0000000001>');
  });

  it('takes U or W and then 1 to 39 capital letters and digits for a user id', () => {
    for (const id of [OWNER, 'W0000000001', 'U0', LONGEST_OWNER]) assert.equal(isUserId(id), true, id);
    const others: readonly unknown[] = [
      '',
      'U',
      'u0000000001',
      'C0000000001',
      'U0000-00001',
      'U0000000001 ',
      'U0000000001>',
      '!channel',
      `U${'0'.repeat(40)}`,
      TOY_OWNER,
      undefined,
      null,
      42,
      ['U0000000001'],
    ];
    for (const value of others) assert.equal(isUserId(value as string), false, String(value));
  });

  it('counts 43 characters for the longest mention and keeps 64 free in front of an answer', () => {
    assert.equal(longest, 43);
    assert.equal(write(LONGEST_OWNER).length, 43);
    assert.equal(room, 64);
  });
});

describe("Slack's chat profile: the promises of the type", () => {
  it('keeps every promise a chat profile makes', () => {
    assertProfileContract(slackProfile, {
      ids: [OWNER, 'W0000000001', LONGEST_OWNER],
      notIds: ['', 'U', 'u0000000001', 'C0000000001', `U${'0'.repeat(40)}`, TOY_OWNER, 42, undefined, null],
    });
  });
});

describe("the names the core had for Slack's values before there was a chat profile", () => {
  it('are the members of the chat profile of Slack', () => {
    assert.equal(CARD_LIMITS, slackProfile.limits.card, 'CARD_LIMITS is the same object');
    assert.equal(MARKDOWN_LIMIT, slackProfile.limits.markdownLength);
    assert.equal(FILE_NAME_LIMIT, slackProfile.limits.fileNameLength);
    assert.equal(DEFAULT_CHUNK_LIMIT, slackProfile.answer.chunkLength);
    assert.equal(DEFAULT_MAX_CHUNKS, slackProfile.answer.maxChunks);
    assert.equal(MENTION_ROOM, slackProfile.mention.room);
    assert.equal(slackProfile.neutralize, neutralizeMarkdown);
  });

  it('give the outbox the pace of Slack and eight more numbers when it is handed no options', () => {
    assert.deepEqual(DEFAULT_OUTBOX_OPTIONS, {
      ...slackProfile.pace,
      retryMinMs: 1000,
      retryMaxMs: 30_000,
      unauthorizedRetryMs: 300_000,
      retryMaxWaitMs: 300_000,
      poisonAttempts: 5,
      updateAttempts: 5,
      reactAttempts: 3,
      reactWithinMs: 8000,
    });
  });
});

describe('profileOr', () => {
  it("gives Slack's chat profile where none is named", () => {
    assert.equal(profileOr(undefined), slackProfile);
  });

  it('gives the chat profile that is named', () => {
    assert.equal(profileOr(toyProfile), toyProfile);
    const other: ChatProfile = { ...slackProfile };
    assert.equal(profileOr(other), other);
  });
});
