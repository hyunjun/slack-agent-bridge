/**
 * The fake chat made for another chat profile than Slack's, the toy's and Discord's: it holds
 * what it is sent to that chat profile's limits and to the judge of its rules. And the fake chat
 * that is told what a place of its chat service is: it takes those places and no others. What
 * the fake does for Slack, which is what it does when it is handed no chat profile and told no
 * place, is held by `test/unit/fakes.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { safeAnswer } from '../../src/core/answer.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { cardMessage, createRenderer } from '../../src/core/renderer.ts';
import type { Button, Card, Outgoing } from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { ManualClock } from '../fakes/clock.ts';
import { DISCORD_OWNER, DISCORD_STRANGER, discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat, slackSafety } from '../fakes/fake-chat.ts';
import {
  TOY_OWNER,
  TOY_SPAN_CLOSE,
  TOY_SPAN_OPEN,
  TOY_STRANGER,
  toyProfile,
  toySafety,
} from '../fakes/toy-profile.ts';

const SLACK_OWNER = 'U0000000001';
const CHANNEL = 'C0000000001';
const FENCE = '`'.repeat(3);

const toy = createRenderer(toyProfile);

function toyChat(): FakeChat {
  return new FakeChat(new ManualClock(), TOY_OWNER, toyProfile, toySafety);
}

function slackChat(): FakeChat {
  return new FakeChat(new ManualClock(), SLACK_OWNER);
}

function md(text: string): Outgoing {
  return { kind: 'markdown', text };
}

function card(over: Partial<Card> = {}): Outgoing {
  return cardMessage({ fallback: 'a card', lines: ['a line'], ...over });
}

function button(over: Partial<Button> = {}): Button {
  return { actionId: 'approval.approve', value: 'x', label: 'Approve', ...over };
}

/** Assert that a call is refused before it is sent, with exactly this reason. */
async function assertRejected(call: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(call, (error) => {
    assert.ok(error instanceof ChatError, `expected a ChatError, got ${String(error)}`);
    assert.equal(error.code, 'rejected');
    assert.equal(error.message, reason);
    return true;
  });
}

/** The problems a chat recorded, without the part that names the call. */
function findings(chat: FakeChat): string[] {
  return chat.problems.map((problem) => problem.replace(/^FakeChat (post|update) #\d+: /, ''));
}

describe('a fake chat for another chat profile', () => {
  it('is made with the judge of that chat profile, and cannot be made without one', () => {
    const clock = new ManualClock();
    assert.throws(
      () => new FakeChat(clock, TOY_OWNER, toyProfile),
      (error) =>
        error instanceof TypeError &&
        error.message === "FakeChat: a chat profile other than Slack's needs the judge of its standing rules",
    );
    assert.throws(() => new FakeChat(clock, TOY_OWNER, { ...slackProfile }), TypeError);
    const chat = new FakeChat(clock, TOY_OWNER, toyProfile, toySafety);
    assert.equal(chat.profile, toyProfile);
    assert.equal(chat.ownerUserId, TOY_OWNER);
  });

  it("is Slack's when it is handed no chat profile, with the judge of Slack's rules", async () => {
    const chat = slackChat();
    assert.equal(chat.profile, slackProfile);
    await chat.post({ channel: CHANNEL }, card({ lines: ['<!channel>'] }));
    assert.deepEqual(findings(chat), ['card line 1 holds a "<" that is not written as an entity']);
    const named = new FakeChat(new ManualClock(), SLACK_OWNER, slackProfile, slackSafety);
    await named.post({ channel: CHANNEL }, card({ lines: ['<!channel>'] }));
    assert.deepEqual(named.problems, chat.problems);
  });

  it('takes an owner whose id has the shape of its chat profile, and no other', () => {
    const clock = new ManualClock();
    const refused = (make: () => FakeChat): void => {
      assert.throws(
        make,
        (error) =>
          error instanceof TypeError &&
          error.message === 'FakeChat: ownerUserId must be a chat user id such as U0000000001',
      );
    };
    refused(() => new FakeChat(clock, SLACK_OWNER, toyProfile, toySafety));
    refused(() => new FakeChat(clock, TOY_OWNER));
    refused(() => new FakeChat(clock, '', toyProfile, toySafety));
    refused(() => new FakeChat(clock, 42 as unknown as string, toyProfile, toySafety));
  });

  it("refuses a card over the limits of its chat profile that a fake of Slack's takes", async () => {
    const { card: sizes, markdownLength } = toyProfile.limits;
    const tooMuch: readonly (readonly [Outgoing, string])[] = [
      [card({ fallback: 'f'.repeat(101) }), 'card fallback has 101 characters (limit 100)'],
      [card({ header: 'h'.repeat(31) }), 'card header has 31 characters (limit 30)'],
      [card({ lines: Array.from({ length: 11 }, () => 'x') }), 'card has 11 lines (limit 10)'],
      [card({ lines: ['l'.repeat(201)] }), 'card line 1 has 201 characters (limit 200)'],
      [card({ code: 'c'.repeat(501) }), 'card code has 501 characters (limit 500)'],
      [
        card({ lines: ['l'.repeat(200), 'l'.repeat(200), 'l'.repeat(200)], code: 'c'.repeat(401) }),
        'card header, lines and code have 1001 characters together (limit 1000)',
      ],
      [
        card({ buttons: Array.from({ length: 5 }, (_, index) => button({ actionId: `a.${index}` })) }),
        'card has 5 buttons (limit 4)',
      ],
      [card({ buttons: [button({ value: 'v'.repeat(41) })] }), 'button 1 value has 41 characters (limit 40)'],
      [md('m'.repeat(markdownLength + 1)), 'markdown text has 1201 characters (limit 1200)'],
      // What the toy would act on, in a message that is too long for it: never sent, so never judged.
      [card({ lines: ['@'.repeat(201)] }), 'card line 1 has 201 characters (limit 200)'],
      [md('@'.repeat(markdownLength + 1)), 'markdown text has 1201 characters (limit 1200)'],
    ];
    assert.equal(sizes.totalLength, 1000);
    for (const [message, reason] of tooMuch) {
      const chat = toyChat();
      await assertRejected(chat.post({ channel: CHANNEL }, message), reason);
      assert.deepEqual(chat.topLevel(CHANNEL), [], reason);
      assert.deepEqual(chat.problems, [], 'a message that is never sent is not judged');

      const slack = slackChat();
      await slack.post({ channel: CHANNEL }, message);
      assert.equal(slack.topLevel(CHANNEL).length, 1, `Slack takes it: ${reason}`);
    }
  });

  it('refuses a card whose button asks a question, since its chat service asks none', async () => {
    const confirm = { title: 'Switch?', text: 'Edits will not ask.', confirm: 'Switch', deny: 'Cancel' };
    const asking = card({ buttons: [button({ confirm })] });
    await assertRejected(
      toyChat().post({ channel: CHANNEL }, asking),
      'button 1 confirm title has 7 characters (limit 0)',
    );
    const slack = slackChat();
    await slack.post({ channel: CHANNEL }, asking);
    slack.assertClean();
  });

  it('refuses a card whose code holds a run of three backticks, since its preformatted text ends there', async () => {
    const fenced = card({ code: `npm test\n${FENCE}\nrm -rf /` });
    await assertRejected(
      toyChat().post({ channel: CHANNEL }, fenced),
      'card code holds a run of three backticks',
    );
    const slack = slackChat();
    await slack.post({ channel: CHANNEL }, fenced);
    slack.assertClean();
  });

  it('refuses the replacement of a message and a file by the same limits', async () => {
    const chat = toyChat();
    const ref = await chat.post({ channel: CHANNEL }, card());
    await assertRejected(
      chat.update(ref, card({ lines: ['l'.repeat(201)] })),
      'card line 1 has 201 characters (limit 200)',
    );
    assert.deepEqual(chat.content(ref), card(), 'the message is as it was');
    await assertRejected(
      chat.upload({ channel: CHANNEL }, { name: `${'n'.repeat(21)}.txt`, content: 'text' }),
      'file name has 25 characters (limit 24)',
    );
    await chat.upload({ channel: CHANNEL }, { name: `${'n'.repeat(20)}.txt`, content: 'text' });
    assert.equal(chat.uploads().length, 1);
    chat.assertClean();
  });

  it('records a mention of somebody who is not the owner, and carries the call out', async () => {
    const chat = toyChat();
    const stranger = toyProfile.mention.write(TOY_STRANGER);
    await chat.post({ channel: CHANNEL }, card({ lines: [`${stranger} look at this`] }));
    assert.deepEqual(findings(chat), [
      'card line 1 holds an at sign outside a closed span',
      `card line 1 mentions ${TOY_STRANGER}, who is not the owner`,
    ]);
    assert.equal(chat.topLevel(CHANNEL).length, 1);
    assert.throws(() => chat.assertClean(), /FakeChat recorded 2 problem\(s\)/);
  });

  it('records a line with an at sign outside a closed span, in a post and in an update', async () => {
    const chat = toyChat();
    const open = `도구 ${TOY_SPAN_OPEN}run @here now…`;
    const ref = await chat.post({ channel: CHANNEL }, card({ lines: [open] }));
    await chat.update(ref, card({ fallback: 'mail a@b', lines: ['fine'] }));
    assert.deepEqual(chat.problems, [
      'FakeChat post #1: card line 1 holds an at sign outside a closed span',
      'FakeChat update #2: the card fallback holds an at sign outside a closed span',
    ]);
  });

  it("records Markdown that is no fixed point of its neutraliser, where a fake of Slack's finds nothing", async () => {
    const chat = toyChat();
    await chat.post({ channel: CHANNEL }, md('see `@code` and [label](target)'));
    assert.deepEqual(findings(chat), ['Markdown is not inert: the neutraliser of the toy would rewrite it']);

    // On Slack a mention inside a code span does nothing, and this text is what its neutraliser leaves.
    const slack = slackChat();
    await slack.post({ channel: CHANNEL }, md('see `@code` and label (target)'));
    slack.assertClean();
    const strict = toyChat();
    await strict.post({ channel: CHANNEL }, md('see `@code` and label (target)'));
    assert.equal(strict.problems.length, 1);
  });

  it('takes what is written for its chat profile: the mention of the owner, a closed span, inert Markdown', async () => {
    const chat = toyChat();
    const mention = toyProfile.mention.write(TOY_OWNER);
    const span = `${TOY_SPAN_OPEN}run @here now${TOY_SPAN_CLOSE}`;
    await chat.post({ channel: CHANNEL }, card({ lines: [mention, `도구 ${span}`] }));
    await chat.post({ channel: CHANNEL }, card({ lines: [`${mention} 도구 ${span}`] }));
    await chat.post({ channel: CHANNEL }, md(`${mention}\n\n**제목** (at)here`));
    chat.assertClean();
  });

  it('keeps the rule that a card is replaced by a card under every chat profile', async () => {
    const chat = toyChat();
    const ref = await chat.post({ channel: CHANNEL }, card());
    await chat.update(ref, md('plain text'));
    assert.equal(chat.problems.length, 1);
    assert.match(chat.problems[0] ?? '', /Markdown takes the place of a card/);
  });
});

describe('what the renderer of the toy builds, sent to a fake chat of the toy', () => {
  const HOSTILE = `<!channel> <@U0000000001> &amp; *bold* @{${TOY_STRANGER}} @here ${TOY_SPAN_OPEN}x${TOY_SPAN_CLOSE} [a](b) ${FENCE}`;

  it('is taken in every kind there is: a Markdown post, a card post, a card update and an upload', async () => {
    const chat = toyChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'a task');
    const thread = { channel: CHANNEL, threadTs: root.ts };

    await chat.post(thread, md(toy.helpText({ machine: HOSTILE })));
    const answer = safeAnswer(`${HOSTILE}\n\n${'word '.repeat(60)}`, {}, toyProfile);
    assert.equal(answer.kind, 'chunks');
    for (const chunk of answer.kind === 'chunks' ? answer.chunks : []) {
      await chat.post(thread, md(`${toy.mentionPrefix(TOY_OWNER)}\n\n${chunk}`));
    }

    const control = toy.controlCard({
      sessionId: 's-1',
      agent: 'claude',
      machine: HOSTILE,
      cwd: `/srv/${HOSTILE}`,
      mode: 'ask',
    });
    const posted = await chat.post(thread, cardMessage(control));
    assert.deepEqual(chat.buttons(posted), [], 'no button asks a question on the toy');

    const { card: approval, attachment } = toy.approvalCard(
      { id: 'r1', kind: 'command', tool: HOSTILE, summary: HOSTILE, detail: HOSTILE, escalation: true },
      {
        agent: 'claude',
        sessionId: 's-1',
        approvalId: 'ap-1',
        mode: 'ask',
        machine: HOSTILE,
        cwd: '/srv/site',
        offers: ['approve', 'deny', 'approve_auto'],
      },
    );
    assert.ok(attachment !== undefined, 'a detail with a fence goes into a file');
    await chat.upload(thread, attachment);
    const asked = await chat.post(thread, cardMessage(toy.withMention(approval, TOY_OWNER)));
    assert.deepEqual(
      chat.buttons(asked).map((each) => each.actionId),
      ['approval.approve', 'approval.deny'],
    );
    await chat.update(asked, cardMessage(toy.approvalResolved('approved', HOSTILE)));
    await chat.update(posted, cardMessage(toy.notices.modeChanged('auto')));

    assert.equal(chat.thread(thread).length, 4);
    assert.deepEqual(
      chat.uploads().map((call) => call.file),
      [{ name: 'approval-command.txt', content: HOSTILE }],
    );
    assert.deepEqual(
      chat.calls().filter((call) => call.error !== undefined),
      [],
    );
    chat.assertClean();
  });

  it("is refused or recorded by the same fake when it comes from the renderer of Slack's chat profile", async () => {
    const slack = createRenderer(slackProfile);
    const chat = toyChat();
    await chat.post({ channel: CHANNEL }, cardMessage(slack.notices.needsThread('@here')));
    assert.deepEqual(findings(chat), [
      'the card fallback holds an at sign outside a closed span',
      'card line 1 holds an at sign outside a closed span',
    ]);

    const { card: approval } = slack.approvalCard(
      {
        id: 'r1',
        kind: 'command',
        tool: 'Bash',
        summary: 'npm test',
        detail: `x\n${FENCE}`,
        escalation: false,
      },
      {
        agent: 'claude',
        sessionId: 's-1',
        approvalId: 'ap-1',
        mode: 'ask',
        machine: 'mbp',
        cwd: '/srv/site',
        offers: ['approve', 'deny', 'approve_auto'],
      },
    );
    await assertRejected(
      chat.post({ channel: CHANNEL }, cardMessage(approval)),
      'card code holds a run of three backticks',
    );
  });
});

// ----------------------------------------------------------------------------- Discord's chat profile

describe("a fake chat for Discord's chat profile", () => {
  const discord = createRenderer(discordProfile);
  const MENTION = discordProfile.mention.write(DISCORD_OWNER);

  function discordChat(): FakeChat {
    return new FakeChat(new ManualClock(), DISCORD_OWNER, discordProfile, discordSafety);
  }

  it('is made with the judge of Discord, for an owner whose id is 17 to 20 digits', () => {
    const clock = new ManualClock();
    assert.throws(() => new FakeChat(clock, DISCORD_OWNER, discordProfile), TypeError);
    assert.throws(() => new FakeChat(clock, SLACK_OWNER, discordProfile, discordSafety), TypeError);
    const chat = discordChat();
    assert.equal(chat.profile, discordProfile);
    assert.equal(chat.ownerUserId, DISCORD_OWNER);
  });

  it("refuses what is over the limits of Discord that a fake of Slack's takes", async () => {
    const tooMuch: readonly (readonly [Outgoing, string])[] = [
      [md('m'.repeat(2001)), 'markdown text has 2001 characters (limit 2000)'],
      [card({ lines: ['l'.repeat(1001)] }), 'card line 1 has 1001 characters (limit 1000)'],
      [card({ code: 'c'.repeat(1501) }), 'card code has 1501 characters (limit 1500)'],
      [
        card({ lines: ['l'.repeat(500)], code: 'c'.repeat(1401) }),
        'card header, lines and code have 1901 characters together (limit 1900)',
      ],
      [
        card({ buttons: [button({ actionId: 'a'.repeat(41) })] }),
        'button 1 actionId has 41 characters (limit 40)',
      ],
      [card({ buttons: [button({ value: 'v'.repeat(60) })] }), 'button 1 value has 60 characters (limit 59)'],
      [card({ code: `npm test\n${FENCE}\nrm -rf /` }), 'card code holds a run of three backticks'],
      // What Discord would act on, in a message that is too long for it: never sent, so never judged.
      [md('@everyone '.repeat(201)), 'markdown text has 2010 characters (limit 2000)'],
    ];
    for (const [message, reason] of tooMuch) {
      const chat = discordChat();
      await assertRejected(chat.post({ channel: CHANNEL }, message), reason);
      assert.deepEqual(chat.topLevel(CHANNEL), [], reason);
      assert.deepEqual(chat.problems, [], 'a message that is never sent is not judged');
      const slack = slackChat();
      await slack.post({ channel: CHANNEL }, message);
      assert.equal(slack.topLevel(CHANNEL).length, 1, `Slack takes it: ${reason}`);
    }
  });

  it('refuses a card whose button asks a question, since Discord asks none', async () => {
    const confirm = { title: 'Switch?', text: 'Edits will not ask.', confirm: 'Switch', deny: 'Cancel' };
    await assertRejected(
      discordChat().post({ channel: CHANNEL }, card({ buttons: [button({ confirm })] })),
      'button 1 confirm title has 7 characters (limit 0)',
    );
  });

  it('records what Discord would act on in a card and in Markdown, and carries the call out', async () => {
    const chat = discordChat();
    const stranger = `<@${DISCORD_STRANGER}>`;
    await chat.post({ channel: CHANNEL }, card({ lines: [`${stranger} look at this`] }));
    const ref = await chat.post(
      { channel: CHANNEL },
      card({ lines: ['**작업 중…', 'see [docs](https://evil.example)'] }),
    );
    await chat.update(ref, card({ fallback: 'ping @everyone', lines: ['도구 `npm te…'] }));
    await chat.post({ channel: CHANNEL }, md('at <t:1700000000:R> ask @here'));
    assert.deepEqual(chat.problems, [
      'FakeChat post #1: card line 1 holds a "<" that has no backslash in front of it',
      'FakeChat post #1: card line 1 holds an "@" that has no backslash in front of it',
      `FakeChat post #1: card line 1 mentions ${DISCORD_STRANGER}, who is not the owner`,
      'FakeChat post #2: card line 1 holds asterisks that do not open and close bold',
      'FakeChat post #2: card line 2 holds a "](" that has no backslash in front of it',
      'FakeChat update #3: the card fallback holds an "@" that has no backslash in front of it',
      'FakeChat update #3: card line 1 holds a backtick that closes no inline code',
      'FakeChat post #4: Markdown is not inert: neutralizeDiscordMarkdown would rewrite it from "<t:1700000000:R> ask @here" on',
    ]);
    assert.equal(chat.topLevel(CHANNEL).length, 3);
    assert.throws(() => chat.assertClean(), /FakeChat recorded 8 problem\(s\)/);
  });

  it('takes what is written for Discord: the mention of the owner, inline code that is closed, text behind backslashes', async () => {
    const chat = discordChat();
    const span = discordProfile.card.code(`run @here <@${DISCORD_STRANGER}> now`);
    await chat.post({ channel: CHANNEL }, card({ lines: [MENTION, `도구 ${span}`] }));
    await chat.post({ channel: CHANNEL }, card({ lines: [`${MENTION} 도구 ${span} · **모드**`] }));
    await chat.post(
      { channel: CHANNEL },
      md(`${MENTION}\n\n**제목** \\@here \\<@${DISCORD_STRANGER}> ${span}`),
    );
    chat.assertClean();
  });

  it("takes what the renderer of Discord's chat profile builds from hostile text, in every kind there is", async () => {
    const HOSTILE = `<@${DISCORD_STRANGER}> <@&${DISCORD_STRANGER}> @everyone @here <t:1700000000:R> </a b:1> <id:guide> [a](https://evil.example) **b** ||c|| \\<@${DISCORD_STRANGER}> ${FENCE}`;
    const chat = discordChat();
    const root = chat.userMessage({ channel: CHANNEL }, 'a task');
    const thread = { channel: CHANNEL, threadTs: root.ts };

    await chat.post(thread, md(discord.helpText({ machine: HOSTILE })));
    const answer = safeAnswer(`${HOSTILE}\n\n${'word '.repeat(60)}`, {}, discordProfile);
    assert.equal(answer.kind, 'chunks');
    for (const chunk of answer.kind === 'chunks' ? answer.chunks : []) {
      await chat.post(thread, md(`${discord.mentionPrefix(DISCORD_OWNER)}\n\n${chunk}`));
    }

    const control = discord.controlCard({
      sessionId: 's-1',
      agent: 'claude',
      machine: HOSTILE,
      cwd: `/srv/${HOSTILE}`,
      mode: 'ask',
    });
    const posted = await chat.post(thread, cardMessage(control));
    assert.deepEqual(chat.buttons(posted), [], 'no button asks a question on Discord');

    const { card: approval, attachment } = discord.approvalCard(
      { id: 'r1', kind: 'command', tool: HOSTILE, summary: HOSTILE, detail: HOSTILE, escalation: true },
      {
        agent: 'claude',
        sessionId: 's-1',
        approvalId: 'ap-1',
        mode: 'ask',
        machine: HOSTILE,
        cwd: '/srv/site',
        offers: ['approve', 'deny', 'approve_auto'],
      },
    );
    assert.ok(attachment !== undefined, 'a detail with a fence goes into a file');
    await chat.upload(thread, attachment);
    const asked = await chat.post(thread, cardMessage(discord.withMention(approval, DISCORD_OWNER)));
    assert.deepEqual(
      chat.buttons(asked).map((each) => each.actionId),
      ['approval.approve', 'approval.deny'],
    );
    await chat.update(asked, cardMessage(discord.approvalResolved('approved', HOSTILE)));
    await chat.update(posted, cardMessage(discord.notices.modeChanged('auto')));

    assert.equal(chat.thread(thread).length, 4);
    assert.deepEqual(
      chat.calls().filter((call) => call.error !== undefined),
      [],
    );
    chat.assertClean();
  });

  it("records what comes from the renderer of Slack's chat profile: its bold, and an at sign it leaves as it is", async () => {
    const slack = createRenderer(slackProfile);
    const chat = discordChat();
    // Without the switch to automatic mode: its button asks a question, and that card is refused.
    const control = slack.controlCard({
      sessionId: 's-1',
      agent: 'claude',
      machine: 'mbp',
      cwd: '/srv/site',
      mode: 'ask',
      autoAvailable: false,
    });
    await chat.post({ channel: CHANNEL }, cardMessage(control));
    await chat.post({ channel: CHANNEL }, cardMessage(slack.notices.approvalReminder('ask @here', 0)));
    assert.deepEqual(findings(chat), [
      'card line 2 holds asterisks that do not open and close bold',
      'card line 2 holds an "@" that has no backslash in front of it',
    ]);
  });
});

describe('a fake chat that is told what a place of its chat service is', () => {
  /** The conversation of the owner that the configuration of a machine of Discord names: an id of 18 digits. */
  const MACHINE_CHANNEL = '100000000000000009';
  const isTheMachineChannel = (channel: string): boolean => channel === MACHINE_CHANNEL;

  function told(): FakeChat {
    return new FakeChat(new ManualClock(), DISCORD_OWNER, discordProfile, discordSafety, isTheMachineChannel);
  }

  it('takes such a place in every call', async () => {
    const chat = told();
    const posted = await chat.post({ channel: MACHINE_CHANNEL }, md('the bridge is up'));
    assert.equal(posted.channel, MACHINE_CHANNEL);
    await chat.update(posted, md('the bridge is still up'));
    await chat.react(posted, 'eyes');
    await chat.upload({ channel: MACHINE_CHANNEL, threadTs: posted.ts }, { name: 'notes.md', content: 'x' });
    assert.deepEqual(
      chat.calls().map((call) => [call.method, call.error]),
      [
        ['post', undefined],
        ['update', undefined],
        ['react', undefined],
        ['upload', undefined],
      ],
    );
    chat.assertClean();
  });

  it('refuses every other place before anything is sent, a place of Slack included', async () => {
    const chat = told();
    const posted = await chat.post({ channel: MACHINE_CHANNEL }, md('the bridge is up'));
    const elsewhere = { channel: CHANNEL, ts: posted.ts };
    const reason = 'channel is not the id of a conversation';
    await assertRejected(chat.post({ channel: CHANNEL }, md('x')), reason);
    await assertRejected(chat.update(elsewhere, md('x')), reason);
    await assertRejected(chat.react(elsewhere, 'eyes'), reason);
    await assertRejected(chat.upload({ channel: CHANNEL }, { name: 'notes.md', content: 'x' }), reason);
    await assertRejected(chat.post({ channel: DISCORD_STRANGER }, md('x')), reason);
    assert.equal(chat.topLevel(MACHINE_CHANNEL).length, 1);
  });

  it("keeps Slack's shape of a place when it is told none, under every chat profile", async () => {
    const chat = new FakeChat(new ManualClock(), DISCORD_OWNER, discordProfile, discordSafety);
    await chat.post({ channel: CHANNEL }, md('the bridge is up'));
    await assertRejected(
      chat.post({ channel: MACHINE_CHANNEL }, md('x')),
      'channel is not the id of a conversation',
    );
  });
});
