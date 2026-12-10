/**
 * `present` with a context that holds the renderer of a chat profile: everything it hands to
 * the outbox is written for that chat profile and fits it. What `present` builds for Slack,
 * which is what it builds from a context that names no renderer, is held by
 * `test/unit/present.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { OpenApproval } from '../../src/core/approvals.ts';
import { fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import type { ChatEffect, Outbound, PresentContext } from '../../src/core/present.ts';
import { interruptedActivity, present, restartNotice } from '../../src/core/present.ts';
import type { ChatProfile } from '../../src/core/profile.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS, type Renderer } from '../../src/core/renderer.ts';
import type { Saying, SessionLimits, SessionState } from '../../src/core/session.ts';
import { applyStep, applyText, startTurn } from '../../src/core/turn.ts';
import type { Card, Outgoing, PermissionRequest, SessionRecord } from '../../src/core/types.ts';
import { ManualClock } from '../fakes/clock.ts';
import { DISCORD_OWNER, DISCORD_STRANGER, discordSafety } from '../fakes/discord-safety.ts';
import { FakeChat, type SafetyJudge, slackSafety } from '../fakes/fake-chat.ts';
import {
  TOY_OWNER,
  TOY_SPAN_CLOSE,
  TOY_SPAN_OPEN,
  TOY_STRANGER,
  toyProfile,
  toySafety,
} from '../fakes/toy-profile.ts';

// ----------------------------------------------------------------------------- fixtures

const SESSION = 'sess_0000000001';
const APPROVAL = 'appr_0000000001';
const SLACK_OWNER = 'U0000000001';
const CHANNEL = 'C0000000001';
const THREAD_TS = '1700000000.000100';
const CONTROL_TS = '1700000000.000200';
const HOME = '/Users/you';
const NOW = 1_700_000_100_000;
const FENCE = '`'.repeat(3);

const LIMITS: SessionLimits = {
  idleCloseMs: 600_000,
  approvalReminderMs: 600_000,
  approvalTtlMs: 3_600_000,
  turnTimeoutMs: 1_800_000,
  mentionAfterMs: 60_000,
  dailyTokenCap: 20_000_000,
};

/** Text that is hostile to Slack, to the toy and to Discord at once. */
const HOSTILE = `<!channel> <@U0000000003> &amp; *bold* @{${TOY_STRANGER}} @here _it_ ${TOY_SPAN_OPEN}@x${TOY_SPAN_CLOSE} [a](b) <@${DISCORD_STRANGER}> @everyone <t:1700000000:R> ||x|| \\<@&${DISCORD_STRANGER}>`;

type Subject = { name: string; profile: ChatProfile; judge: SafetyJudge; owner: string };

const SUBJECTS: readonly Subject[] = [
  { name: "Slack's chat profile", profile: slackProfile, judge: slackSafety, owner: SLACK_OWNER },
  { name: 'the toy chat profile', profile: toyProfile, judge: toySafety, owner: TOY_OWNER },
  { name: "Discord's chat profile", profile: discordProfile, judge: discordSafety, owner: DISCORD_OWNER },
];

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: SESSION,
    thread: { channel: CHANNEL, threadTs: THREAD_TS },
    agent: 'claude',
    project: 'bookmarks',
    cwd: `${HOME}/work/bookmarks`,
    mode: 'ask',
    phase: 'idle',
    title: '북마크 정리',
    waiting: [],
    controlTs: CONTROL_TS,
    createdAt: NOW - 600_000,
    activeAt: NOW - 1000,
    processGroups: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ...overrides,
  };
}

function state(overrides: Partial<SessionState> = {}): SessionState {
  return {
    record: record(),
    stage: 'idle',
    agent: 'open',
    slot: 'held',
    approvals: [],
    activity: false,
    decidedEarly: [],
    ...overrides,
  };
}

function context(subject: Subject, renderer: Renderer | undefined): PresentContext {
  return {
    now: NOW,
    machine: 'mbp',
    home: HOME,
    ownerUserId: subject.owner,
    limits: LIMITS,
    autoAvailable: true,
    ...(renderer === undefined ? {} : { renderer }),
  };
}

/** A state with one open approval for a request with this detail. */
function asking(detail: string, asked: Partial<PermissionRequest> = {}): SessionState {
  const open: OpenApproval = {
    record: {
      id: APPROVAL,
      sessionId: SESSION,
      requestId: 'req_1',
      subjectHash: 'digest-1',
      summary: 'npm test',
      offers: ['approve', 'deny', 'approve_auto'],
      state: 'pending',
      createdAt: NOW - 5000,
    },
    request: {
      id: 'req_1',
      kind: 'command',
      tool: 'Bash',
      summary: 'npm test',
      detail,
      escalation: false,
      ...asked,
    },
    callId: 'call-1',
  };
  return state({ stage: 'waiting_approval', approvals: [open] });
}

function say(what: Saying, mention: boolean): Extract<ChatEffect, { type: 'say' }> {
  return { type: 'say', what, durable: true, mention };
}

/** Every message an outbound can lead to: the message itself, what is tried in its place, and what follows a file that cannot be shared. */
function messagesOf(outbound: Outbound): Outgoing[] {
  switch (outbound.op) {
    case 'post':
      return [outbound.message, ...outbound.alternatives];
    case 'upload':
      return outbound.fallback;
    case 'update':
      return [outbound.message];
    default:
      return [{ kind: 'card', card: outbound.card }];
  }
}

/** The files an outbound shares: the one it uploads, or the one that goes in front of its message. */
function filesOf(outbound: Outbound): { name: string; content: string }[] {
  if (outbound.op === 'upload') return [outbound.file];
  return outbound.op === 'post' && outbound.attachment !== undefined ? [outbound.attachment] : [];
}

/** What must hold for everything `present` returns under a chat profile: it fits, and its judge finds nothing. */
function assertFits(subject: Subject, outbounds: readonly Outbound[], label: string): void {
  assert.ok(outbounds.length > 0, `${label}: nothing to send`);
  for (const outbound of outbounds) {
    for (const message of messagesOf(outbound)) {
      assert.equal(outgoingProblem(message, subject.profile.limits), undefined, label);
      assert.deepEqual(subject.judge(message, subject.owner), [], label);
    }
    for (const file of filesOf(outbound)) {
      assert.equal(fileProblem(file, subject.profile.limits), undefined, label);
    }
  }
}

function cardOf(message: Outgoing | undefined): Card {
  assert.ok(message !== undefined && message.kind === 'card', 'the message is no card');
  return message.card;
}

function textOf(message: Outgoing | undefined): string {
  assert.ok(message !== undefined && message.kind === 'markdown', 'the message is no Markdown');
  return message.text;
}

function postOf(outbound: Outbound | undefined): Extract<Outbound, { op: 'post' }> {
  assert.ok(outbound !== undefined && outbound.op === 'post', 'the outbound is no post');
  return outbound;
}

// ----------------------------------------------------------------------------- the tests

for (const subject of SUBJECTS) {
  describe(`present under ${subject.name}`, () => {
    const { profile, owner } = subject;
    const renderer = createRenderer(profile);
    const ctx = context(subject, renderer);
    const mention = profile.mention.write(owner);
    const longest = Math.min(
      profile.answer.chunkLength,
      profile.limits.markdownLength - profile.mention.room,
    );

    it('posts an answer as pieces of its chat profile, the first behind the mention of the owner and a blank line', () => {
      // Two paragraphs that each fit one message and do not fit one together.
      const text = `${HOSTILE}\n\n${'word '.repeat(Math.floor((longest - 50) / 5))}`;
      const outbounds = present(say({ kind: 'answer', text, dropped: 0 }, true), state(), ctx);
      assertFits(subject, outbounds, 'an answer in pieces');
      assert.equal(outbounds.length, 2, 'a piece for each paragraph');
      const pieces = outbounds.map((outbound) => textOf(postOf(outbound).message));
      assert.ok(pieces[0]?.startsWith(`${mention}\n\n`), 'the first piece carries the mention');
      for (const [index, piece] of pieces.entries()) {
        const text = index === 0 ? piece.slice(mention.length + 2) : piece;
        assert.ok(text.length <= longest, `a piece of ${text.length} characters`);
        assert.equal(profile.neutralize(text), text, 'a piece is a fixed point of the neutraliser');
        assert.ok(!text.startsWith(mention), 'only the first piece carries the mention');
      }
      // What stands in for a piece: the piece as plain text, then the card that says it could not be posted.
      const stands = postOf(outbounds[0]).alternatives.map(cardOf);
      assert.equal(stands.length, 2);
      for (const card of stands)
        assert.equal(card.lines[0], mention, 'what stands in carries the mention too');
      assert.deepEqual(stands[1], renderer.withMention(renderer.unpostableCard(SESSION), owner));
    });

    it('attaches an answer that needs more messages than its chat profile allows, behind a summary that fits', () => {
      const paragraph = 'word '.repeat(Math.ceil(longest / 6)).trim();
      const text = `요약 @here\n\n${Array.from({ length: profile.answer.maxChunks + 2 }, () => paragraph).join('\n\n')}`;
      const outbounds = present(say({ kind: 'answer', text, dropped: 12 }, true), state(), ctx);
      assertFits(subject, outbounds, 'an answer as a file');
      assert.deepEqual(
        outbounds.map((outbound) => outbound.op),
        ['post', 'post', 'upload'],
      );
      assert.equal(textOf(postOf(outbounds[0]).message), `${mention}\n\n${renderer.answerCutNote(12)}`);
      const summary = textOf(postOf(outbounds[1]).message);
      assert.ok(summary.length <= longest);
      assert.equal(profile.neutralize(summary), summary);
      const upload = outbounds[2];
      assert.ok(upload !== undefined && upload.op === 'upload');
      assert.deepEqual(
        upload.file,
        { name: 'answer.md', content: text },
        'the file holds what the agent wrote',
      );
      assert.deepEqual(upload.fallback, [{ kind: 'card', card: renderer.unpostableCard(SESSION) }]);
    });

    it('asks for an approval whose detail holds a fence with a card that fits, and never with a fence its code cannot hold', () => {
      const detail = `npm test\n${FENCE}\nrm -rf ${HOSTILE}\n${FENCE}`;
      const outbounds = present(say({ kind: 'approval', approvalId: APPROVAL }, true), asking(detail), ctx);
      assertFits(subject, outbounds, 'an approval with a fence');
      const post = postOf(outbounds[0]);
      const card = cardOf(post.message);
      assert.equal(card.lines[0], mention);
      if (profile.limits.fenceInCode) {
        assert.equal(card.code, detail, 'the detail is shown whole');
        assert.equal(post.attachment, undefined);
        assert.equal(post.durable, true);
      } else {
        assert.deepEqual(post.attachment, { name: 'approval-command.txt', content: detail });
        assert.ok(!card.code?.includes(FENCE), 'no fence reaches the code');
        assert.ok(card.code?.startsWith('npm test\n…'), 'the excerpt ends in front of the fence');
        assert.equal(post.durable, false, 'a post behind a file is not kept across a restart');
      }
    });

    it('asks for an approval whose detail is too long for the card with an excerpt, and shares the whole detail as a file', () => {
      const detail = `${HOSTILE}\n${'x'.repeat(Math.min(2500, profile.limits.card.codeLength))}`;
      const outbounds = present(say({ kind: 'approval', approvalId: APPROVAL }, false), asking(detail), ctx);
      assertFits(subject, outbounds, 'an approval with a long detail');
      const post = postOf(outbounds[0]);
      const card = cardOf(post.message);
      assert.deepEqual(
        post.attachment,
        { name: 'approval-command.txt', content: detail },
        'the whole detail',
      );
      assert.match(card.code ?? '', /\n… \[발췌 끝: 전체 [\d,]+자 가운데 앞 [\d,]+자만 표시\]$/);
      assert.ok((card.code ?? '').length < detail.length);
      const offered = (card.buttons ?? []).map((button) => button.actionId);
      // The third choice stands behind its dialog where the chat profile confirms by one, and is
      // offered by a button that only asks where it confirms by a second tap.
      const third =
        profile.confirmation === 'second_tap' ? QUESTION_ACTIONS.askApproveAndAuto : ACTIONS.approveAndAuto;
      assert.deepEqual(offered, [ACTIONS.approve, ACTIONS.deny, third]);
    });

    it('draws the control card again where it was tapped, as the question in front of the switch to automatic mode or without it: one replacement that is not kept, and no post', () => {
      const on = { channel: CHANNEL, ts: CONTROL_TS };
      const view = {
        sessionId: SESSION,
        agent: 'claude',
        machine: 'mbp',
        cwd: `${HOME}/work/bookmarks`,
        project: 'bookmarks',
        home: HOME,
        mode: 'ask',
        autoAvailable: true,
      } as const;
      for (const asks of [true, false]) {
        const what: Saying = { kind: 'control', redraw: { on, asking: asks } };
        const outbounds = present(say(what, false), state(), ctx);
        assertFits(subject, outbounds, 'the control card, drawn again');
        const card = renderer.controlCard(asks ? { ...view, asking: true } : view);
        assert.deepEqual(outbounds, [
          { op: 'update', ref: on, message: { kind: 'card', card }, durable: false },
        ]);
      }
      // The card of the chat profile: with the two buttons of the question only where a card asks by a second tap.
      const [asked] = present(say({ kind: 'control', redraw: { on, asking: true } }, false), state(), ctx);
      assert.ok(asked !== undefined && asked.op === 'update');
      assert.deepEqual(
        (cardOf(asked.message).buttons ?? []).map((button) => button.actionId),
        profile.confirmation === 'second_tap'
          ? [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]
          : [ACTIONS.setAuto],
      );
    });

    it('draws the card of an approval again where it was tapped, with the mention it was posted with and the same detail, and shares no file a second time', () => {
      const on = { channel: CHANNEL, ts: '1700000000.000900' };
      // A detail the card shows whole, and one that went into a file when the card was posted.
      const details = [
        'npm test',
        `${HOSTILE}\n${'x'.repeat(Math.min(2500, profile.limits.card.codeLength))}`,
      ];
      for (const detail of details) {
        const session = asking(detail);
        const posted = postOf(
          present(say({ kind: 'approval', approvalId: APPROVAL }, true), session, ctx)[0],
        );
        for (const asks of [true, false]) {
          const what: Saying = { kind: 'approval', approvalId: APPROVAL, redraw: { on, asking: asks } };
          const outbounds = present(say(what, true), session, ctx);
          assertFits(subject, outbounds, 'an approval, drawn again');
          assert.equal(outbounds.length, 1, 'one replacement, and no file');
          const [update] = outbounds;
          assert.ok(update !== undefined && update.op === 'update');
          assert.deepEqual([update.ref, update.durable], [on, false]);
          const card = cardOf(update.message);
          const before = cardOf(posted.message);
          assert.equal(card.lines[0], mention, 'the mention of the card that was posted');
          assert.deepEqual(
            [card.header, card.code, card.fallback],
            [before.header, before.code, before.fallback],
          );
          if (asks && profile.confirmation === 'second_tap') {
            assert.deepEqual(card.lines.slice(0, -1), before.lines, 'the card with one line more');
            assert.deepEqual(
              (card.buttons ?? []).map((button) => button.actionId),
              [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto],
            );
          } else {
            assert.deepEqual(card, before, 'the card as it was posted');
          }
        }
      }
    });

    it('draws nothing again for an approval that is not open, and nothing where the place is no place', () => {
      const on = { channel: CHANNEL, ts: CONTROL_TS };
      const gone: Saying = { kind: 'approval', approvalId: 'appr_0000000009', redraw: { on, asking: true } };
      assert.deepEqual(present(say(gone, true), asking('npm test'), ctx), []);
      assert.deepEqual(present(say({ ...gone, approvalId: APPROVAL }, true), state(), ctx), []);
      for (const place of [undefined, null, {}, { channel: CHANNEL }, { channel: '', ts: CONTROL_TS }]) {
        const redraw = { on: place as unknown as typeof on, asking: true };
        assert.deepEqual(present(say({ kind: 'control', redraw }, false), state(), ctx), []);
        assert.deepEqual(
          present(say({ kind: 'approval', approvalId: APPROVAL, redraw }, true), asking('npm test'), ctx),
          [],
        );
      }
    });

    it('says that a turn failed with the text of the driver, cut to what the card has room for', () => {
      const message = `${HOSTILE}\n${'e'.repeat(3000)}`;
      const what: Saying = { kind: 'turn_failed', errorClass: 'server', message };
      const outbounds = present(say(what, true), state(), ctx);
      assertFits(subject, outbounds, 'a turn that failed');
      const card = cardOf(postOf(outbounds[0]).message);
      assert.deepEqual(card, renderer.withMention(renderer.errorCard('server', message, SESSION), owner));
      assert.ok(card.code?.endsWith('…\n[오류 메시지가 길어 뒷부분을 생략했습니다]'));
      assert.ok((card.code ?? '').length <= Math.min(1025, profile.limits.card.codeLength));
    });

    it('builds every other message of a session with the renderer of its context', () => {
      const turn = applyStep(applyText(startTurn(NOW - 65_000), HOSTILE), {
        id: 'call-1',
        phase: 'start',
        label: `Bash ${HOSTILE}`,
      });
      const running = state({ stage: 'running', activity: true, turn, record: record({ phase: 'running' }) });
      const cases: readonly (readonly [string, ChatEffect, SessionState, Outgoing])[] = [
        [
          'the control card',
          say({ kind: 'control' }, false),
          state(),
          {
            kind: 'card',
            card: renderer.controlCard({
              sessionId: SESSION,
              agent: 'claude',
              machine: 'mbp',
              cwd: `${HOME}/work/bookmarks`,
              project: 'bookmarks',
              home: HOME,
              mode: 'ask',
              autoAvailable: true,
            }),
          },
        ],
        [
          'a notice',
          say({ kind: 'mode_changed', mode: 'auto' }, false),
          state(),
          { kind: 'card', card: renderer.notices.modeChanged('auto') },
        ],
        [
          'the stop of a task',
          say({ kind: 'stopped', reason: 'owner', undelivered: 2, dropped: 1, unread: 0 }, true),
          state(),
          {
            kind: 'card',
            card: renderer.withMention(
              renderer.stoppedCard('owner', SESSION, 2, { dropped: 1, unread: 0 }),
              owner,
            ),
          },
        ],
        [
          'the outcome of an approval',
          {
            type: 'approval_outcome',
            refs: [{ channel: CHANNEL, ts: CONTROL_TS }],
            state: 'denied',
            summary: HOSTILE,
          },
          state(),
          { kind: 'card', card: renderer.approvalResolved('denied', HOSTILE) },
        ],
        [
          'the last state of an activity',
          { type: 'activity_done', ended: 'cancelled' },
          state(),
          { kind: 'card', card: renderer.endedActivity('cancelled') },
        ],
        [
          'the redraw of the control card',
          { type: 'redraw_control' },
          state({ record: record({ mode: 'auto' }) }),
          {
            kind: 'card',
            card: renderer.controlCard({
              sessionId: SESSION,
              agent: 'claude',
              machine: 'mbp',
              cwd: `${HOME}/work/bookmarks`,
              project: 'bookmarks',
              home: HOME,
              mode: 'auto',
              autoAvailable: true,
            }),
          },
        ],
      ];
      for (const [label, effect, session, expected] of cases) {
        const outbounds = present(effect, session, ctx);
        assertFits(subject, outbounds, label);
        assert.deepEqual(messagesOf(outbounds[0] as Outbound)[0], expected, label);
      }
      const shown = present({ type: 'activity' }, running, ctx);
      assertFits(subject, shown, 'the activity card');
      const activity = cardOf(messagesOf(shown[0] as Outbound)[0]);
      assert.ok(
        activity.lines[0]?.includes(profile.card.bold('작업 중')),
        'bold as the chat profile writes it',
      );
    });

    it('says what a restart did with the renderer of its context, and of the caller', () => {
      const notice = restartNotice(state(), ctx, { cut: true, undelivered: 1 });
      assertFits(subject, notice, 'the notice of a restart');
      assert.deepEqual(
        cardOf(postOf(notice[0]).message),
        renderer.withMention(renderer.restartCard(SESSION, { cut: true, undelivered: 1 }), owner),
      );
      assert.deepEqual(interruptedActivity(undefined, renderer), renderer.endedActivity('interrupted'));
      const finished = {
        outcome: 'completed' as const,
        durationMs: 1000,
        stepCount: 1,
        inputTokens: 2,
        outputTokens: 3,
      };
      assert.deepEqual(
        interruptedActivity(finished, renderer),
        renderer.finishedActivity({ ...finished, outcome: 'interrupted' }),
      );
    });

    it('sends nothing the fake chat of its chat profile refuses or records', async () => {
      const chat = new FakeChat(new ManualClock(), owner, profile, subject.judge);
      const root = chat.userMessage({ channel: CHANNEL }, 'a task');
      const thread = { channel: CHANNEL, threadTs: root.ts };
      const detail = `npm test\n${FENCE}\nrm -rf ${HOSTILE}`;
      const effects: readonly (readonly [ChatEffect, SessionState])[] = [
        [say({ kind: 'control' }, false), state()],
        [say({ kind: 'approval', approvalId: APPROVAL }, true), asking(detail, { summary: HOSTILE })],
        [say({ kind: 'answer', text: `${HOSTILE}\n\n${'word '.repeat(60)}`, dropped: 0 }, true), state()],
        [say({ kind: 'turn_failed', errorClass: 'unknown', message: detail }, true), state()],
      ];
      for (const [effect, session] of effects) {
        for (const outbound of present(effect, session, ctx)) {
          for (const file of filesOf(outbound)) await chat.upload(thread, file);
          if (outbound.op === 'post') await chat.post(thread, outbound.message);
        }
      }
      assert.ok(chat.thread(thread).length >= 4);
      assert.deepEqual(
        chat.calls().filter((call) => call.error !== undefined),
        [],
      );
      chat.assertClean();
    });
  });
}

describe('present with a renderer of narrow lines', () => {
  // A card without a name and without bold is the same under Slack's chat profile and the toy's:
  // only its size tells which renderer built it.
  const narrow: ChatProfile = {
    ...toyProfile,
    limits: { ...toyProfile.limits, card: { ...toyProfile.limits.card, lineLength: 40 } },
  };
  const renderer = createRenderer(narrow);
  const toy: Subject = SUBJECTS[1] as Subject;
  const ctx = context(toy, renderer);

  it('says what a restart did with the renderer of its context: the lines of the notice are cut', () => {
    const what = { cut: true, undelivered: 3 };
    const expected = renderer.withMention(renderer.restartCard(SESSION, what), TOY_OWNER);
    assert.deepEqual(cardOf(postOf(restartNotice(state(), ctx, what)[0]).message), expected);
    assert.ok(expected.lines.every((line) => line.length <= 40));
    assert.ok(expected.lines.some((line) => line.endsWith('…')));
    const roomy = createRenderer(toyProfile);
    assert.notDeepEqual(expected, roomy.withMention(roomy.restartCard(SESSION, what), TOY_OWNER));
  });

  it('says a notice of a session at the size of its renderer', () => {
    const outbounds = present(say({ kind: 'cannot_continue', undelivered: 2 }, false), state(), ctx);
    const card = cardOf(postOf(outbounds[0]).message);
    assert.deepEqual(card, renderer.notices.cannotContinue(SESSION, 2));
    assert.ok(card.lines.every((line) => line.length <= 40));
  });
});

describe('present without a renderer in its context', () => {
  const slack: Subject = SUBJECTS[0] as Subject;
  const named = context(slack, createRenderer(slackProfile));
  const unnamed = context(slack, undefined);

  it("builds what the renderer of Slack's chat profile builds", () => {
    const detail = `npm test\n${FENCE}\nrm -rf ${HOSTILE}`;
    const cases: readonly (readonly [string, ChatEffect, SessionState])[] = [
      ['the control card', say({ kind: 'control' }, false), state()],
      ['an approval', say({ kind: 'approval', approvalId: APPROVAL }, true), asking(detail)],
      ['a long approval', say({ kind: 'approval', approvalId: APPROVAL }, true), asking('x'.repeat(3000))],
      [
        'an answer',
        say({ kind: 'answer', text: `${HOSTILE}\n\n${'word '.repeat(3000)}`, dropped: 3 }, true),
        state(),
      ],
      ['a long answer', say({ kind: 'answer', text: 'word '.repeat(9000), dropped: 0 }, true), state()],
      ['a failure', say({ kind: 'turn_failed', errorClass: 'limit', message: HOSTILE }, true), state()],
      ['a notice', say({ kind: 'busy' }, false), state()],
      ['the last state of an activity', { type: 'activity_done', ended: 'failed' }, state()],
      ['the redraw of the control card', { type: 'redraw_control' }, state()],
    ];
    for (const [label, effect, session] of cases) {
      const built = present(effect, session, unnamed);
      assert.ok(built.length > 0, label);
      assert.deepEqual(built, present(effect, session, named), label);
      assertFits(slack, built, label);
    }
    const what = { cut: false, undelivered: 0 };
    assert.deepEqual(restartNotice(state(), unnamed, what), restartNotice(state(), named, what));
    assert.deepEqual(interruptedActivity(), interruptedActivity(undefined, createRenderer(slackProfile)));
  });

  it("writes Slack's signs, which a context with the renderer of the toy does not", () => {
    const toy = context(SUBJECTS[1] as Subject, createRenderer(toyProfile));
    const effect = say({ kind: 'mode_changed', mode: 'auto' }, true);
    const onSlack = cardOf(postOf(present(effect, state(), unnamed)[0]).message);
    const onToy = cardOf(postOf(present(effect, state(), toy)[0]).message);
    assert.equal(onSlack.lines[0], '<@U0000000001>');
    assert.equal(onToy.lines[0], `@{${TOY_OWNER}}`);
    const control = say({ kind: 'control' }, false);
    assert.match(
      cardOf(postOf(present(control, state(), unnamed)[0]).message).lines[1] ?? '',
      /^모드: \*승인\*/,
    );
    assert.match(cardOf(postOf(present(control, state(), toy)[0]).message).lines[1] ?? '', /^모드: __승인__/);
  });
});
