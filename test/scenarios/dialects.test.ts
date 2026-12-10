/**
 * The chat service of a world: what the harness promises of its two dialects (`harness.ts`, "The
 * chat service").
 *
 * A world that is asked for no chat service is the machine of Slack the harness always made, to
 * the last character of what a scenario sees: the first scenario holds a record that was taken
 * with the harness as it was before it had a second dialect. A world of Discord is put together
 * as `dialect-discord.ts` says, and each of its promises has a scenario here that fails when the
 * promise is broken. And a world of either that cannot be made leaves no temporary home behind.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { DISCORD_INTENTS } from '../../src/adapters/discord.ts';
import { createBody, editBody } from '../../src/adapters/discord-body.ts';
import { findMessage, isDiscordId, nameMessage } from '../../src/adapters/discord-place.ts';
import { type Known, readDispatch } from '../../src/adapters/discord-text.ts';
import { chatOf } from '../../src/chat.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, cardMessage, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { Outgoing, PermissionRequest } from '../../src/core/types.ts';
import { CLOCK_EPOCH_MS } from '../fakes/clock.ts';
import { IDS as SERVER, snowflakeTime } from '../fakes/fake-discord-protocol.ts';
import { oneApproval, plainAnswer } from '../fakes/fake-driver.ts';
import { ADAPTER_INTENTS } from './dialect-discord.ts';
import {
  answersWhenReleased,
  createWorld,
  type DiscordSide,
  editRequest,
  endScenario,
  IDS,
  type Place,
  type Seen,
  type Sent,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 10_000 };

const PROMPT = 'please add a line to the notes of this project';
const ANSWER = 'The notes of this project have their new line.';

/** The numbers of a turn that ended: its card holds bold, which Slack and Discord write differently. */
const TURN = { outcome: 'completed', durationMs: 0, stepCount: 0, inputTokens: 0, outputTokens: 0 } as const;

/** The receipt of the bridge as the character Discord takes for it. */
const EYES = String.fromCodePoint(0x1f440);

afterEach(endScenario);

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/** The messages of the bridge in a thread that have a place of their own: its cards and its texts. */
function posted(world: World, place: Place): (Seen & { ref: NonNullable<Seen['ref']> })[] {
  return world
    .thread(place)
    .flatMap((seen) => (seen.by === 'bridge' && seen.ref !== undefined ? [{ ...seen, ref: seen.ref }] : []));
}

/** The detail of an edit that is too long to stand whole on a card of either chat service. */
function longChange(file: string): string {
  const lines = Array.from({ length: 120 }, (_, index) => `+line ${index + 1} of the long change to ${file}`);
  return [file, ...lines].join('\n');
}

/**
 * Two cards of the bridge in the thread of a task, as the thread shows them: one that was posted
 * without a mention and given the mention of the owner by an edit, and one that was posted with it.
 */
async function mentionedTwoWays(world: World): Promise<{ task: Sent; byEdit: Seen; whenPosted: Seen }> {
  world.driver.script(answersWhenReleased(ANSWER).script);
  const task = await world.owner.dm(PROMPT);
  await world.catchUp();
  const thread = { channel: task.thread.channel, threadTs: task.thread.threadTs };
  const line = world.renderer.notices.noAnswer();
  const mentioning = world.renderer.withMention(line, world.owner.userId);

  const first = world.outbox.post(thread, cardMessage(line));
  await world.catchUp();
  const posted = await first;
  assert.ok(posted.ok && posted.ref, 'the card was not posted');
  void world.outbox.update(posted.ref, cardMessage(mentioning), thread);
  void world.outbox.post(thread, cardMessage(mentioning));
  await world.catchUp();

  const [byEdit, whenPosted] = world.thread(task).slice(-2);
  assert.ok(byEdit && whenPosted, world.transcript(task));
  assert.deepEqual([byEdit.card, whenPosted.card], [mentioning, mentioning], world.transcript(task));
  assert.deepEqual([byEdit.updates, whenPosted.updates], [1, 0]);
  return { task, byEdit, whenPosted };
}

// ----------------------------------------------------------------------------- Slack, the default

/**
 * What one scenario left behind under the harness as it was before it had a second dialect: the
 * thread as its transcript shows it, who the people are, every event of a person as the bridge
 * was handed it, the first and the last event the bridge was told of itself, and every call to
 * the chat with the clock time it was made at.
 */
const RECORD = {
  transcript: [
    'owner: please add a line to the notes of this project :eyes:',
    'bridge: [card] «Claude · test-machine» 프로젝트 `scratch` · `~/work/scratch` / 모드: *승인* · 수정과 명령 실행 전에 승인을 요청합니다 / 이 스레드에 답글을 달면 작업을 이어갑니다. [자동 모드로]',
    'bridge: [card] ✅ *완료* · 3초 · 단계 1개 / 토큰 입력 100 · 출력 20',
    'bridge: [card] 첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 사용합니다.',
    'bridge (@owner before): [card] ✅ 승인함 · Write the file notes.txt',
    'bridge: Done: Write the file notes.txt',
    'bridge: [card] ✋ *승인 대기 중* · 단계 1개 / ▶️ Write the file notes.txt [중지] [자동 모드로]',
    'bridge @owner: [card] «승인 필요» 요청: Write the file notes.txt / Claude · 파일 수정 · 도구 `Write` · 디렉터리 `~/work/scratch` · 승인 모드 / 대상: 경로 `~/work/scratch/notes.txt` / 답글을 달면 그 내용을 사유로 이 요청을 거부합니다. ⟦notes.txt ⏎ +a line the agent wants to add⟧ [승인] [거부] [승인 + 이후 자동]',
    'stranger: please add a line of mine as well',
  ],
  owner: ['U0000000001', 'T0000000001', 'D0000000001'],
  people: ['D0000000102', 'D0000000103', 'D0000000104', 'T0000000002'],
  botMention: '<@U0000000002>',
  events: {
    task: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000000.000100',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: 'please add a line to the notes of this project',
      mentions: [],
      hasFiles: true,
      userId: 'U0000000001',
      subtype: 'file_share',
    },
    clicked: {
      kind: 'action',
      teamId: 'T0000000001',
      appId: 'A0000000001',
      on: {
        channel: 'D0000000001',
        ts: '1700000003.000100',
      },
      actionId: 'approval.approve',
      value: 'apr-1',
      userId: 'U0000000001',
      threadTs: '1700000000.000100',
      actionTs: '1700000003.000003',
    },
    reply: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000006.000200',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: '<@U0000000002> and tell <@U0000000003> that it is done',
      mentions: ['U0000000002', 'U0000000003'],
      hasFiles: false,
      threadTs: '1700000000.000100',
      userId: 'U0000000001',
    },
    edited: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000006.000200',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: 'and tell nobody at all that it is done',
      mentions: [],
      hasFiles: false,
      threadTs: '1700000000.000100',
      userId: 'U0000000001',
      subtype: 'message_changed',
    },
    previewed: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000006.000200',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: 'and tell nobody at all that it is done',
      mentions: [],
      hasFiles: false,
      threadTs: '1700000000.000100',
      userId: 'U0000000001',
      subtype: 'message_changed',
    },
    deleted: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000006.000200',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: '',
      mentions: [],
      hasFiles: false,
      threadTs: '1700000000.000100',
      userId: 'U0000000001',
      subtype: 'message_deleted',
    },
    stranger: {
      kind: 'message',
      ref: {
        channel: 'D0000000001',
        ts: '1700000008.000200',
      },
      surface: 'dm',
      teamId: 'T0000000001',
      text: 'please add a line of mine as well',
      mentions: [],
      hasFiles: false,
      threadTs: '1700000000.000100',
      userId: 'U0000000003',
    },
  },
  refs: {
    task: {
      channel: 'D0000000001',
      ts: '1700000000.000100',
    },
    reply: {
      channel: 'D0000000001',
      ts: '1700000006.000200',
    },
    thread: {
      channel: 'D0000000001',
      threadTs: '1700000000.000100',
    },
    card: {
      channel: 'D0000000001',
      ts: '1700000003.000100',
    },
  },
  echoes: 10,
  firstEcho: {
    kind: 'message',
    ref: {
      channel: 'D0000000001',
      ts: '1700000000.000200',
    },
    surface: 'dm',
    teamId: 'T0000000001',
    text: 'test-machine · Claude · ~/work/scratch · 승인 모드',
    mentions: [],
    hasFiles: false,
    threadTs: '1700000000.000100',
    userId: 'U0000000002',
    botId: 'B0000000001',
  },
  lastEcho: {
    kind: 'message',
    ref: {
      channel: 'D0000000001',
      ts: '1700000008.000100',
    },
    surface: 'dm',
    teamId: 'T0000000001',
    text: 'test-machine: 승인 필요 - Write the file notes.txt',
    mentions: [],
    hasFiles: false,
    threadTs: '1700000000.000100',
    userId: 'U0000000002',
    botId: 'B0000000001',
  },
  calls: [
    'post 0',
    'react 0',
    'post 1000',
    'post 2000',
    'post 3000',
    'update 3000',
    'update 4000',
    'update 5000',
    'post 6000',
    'react 6000',
    'post 7000',
    'post 8000',
  ],
};

describe('A world that is asked for no chat service', SUITE, () => {
  it('is the machine of Slack it always was: the same thread, the same events and the same calls, to the last character.', async () => {
    const world = await createWorld();
    const request = editRequest(world.files.inside, { id: 'req-of-the-record' });
    world.driver.script(oneApproval(request));

    const task = await world.owner.dm(PROMPT, { files: 1 });
    await world.catchUp();
    const card = at(world, task, -1);
    const clicked = await world.owner.click(card, ACTIONS.approve);
    await world.catchUp();
    const reply = await world.owner.reply(
      task,
      `${world.botMention} and tell <@U0000000003> that it is done`,
    );
    await world.catchUp();
    const edited = await world.owner.edit(reply, 'and tell nobody at all that it is done');
    const previewed = await world.owner.preview(reply);
    const deleted = await world.owner.delete(reply);
    const stranger = await world.stranger.reply(task, 'please add a line of mine as well');
    await world.catchUp();

    assert.deepEqual(
      {
        transcript: world.transcript(task).split('\n'),
        owner: [world.owner.userId, world.owner.teamId, world.owner.dmChannel],
        people: [
          world.stranger.dmChannel,
          world.outsider.dmChannel,
          world.bot.dmChannel,
          world.outsider.teamId,
        ],
        botMention: world.botMention,
        events: {
          task: task.event,
          clicked: clicked.event,
          reply: reply.event,
          edited: edited.event,
          previewed: previewed.event,
          deleted: deleted.event,
          stranger: stranger.event,
        },
        refs: { task: task.ref, reply: reply.ref, thread: reply.thread, card: card.ref },
        echoes: world.handed.filter((each) => each.echo).length,
        firstEcho: world.handed.find((each) => each.echo)?.event,
        lastEcho: world.handed.findLast((each) => each.echo)?.event,
        calls: world.chat.calls().map((call) => `${call.method} ${call.at - CLOCK_EPOCH_MS}`),
      },
      RECORD,
    );
  });

  it('has the chat profile, the owner and the rules of Slack, nothing of Discord, and an adapter that keeps no deed to itself.', async () => {
    const world = await createWorld();
    const service = chatOf(world.config);
    assert.equal(world.chatService, 'slack');
    assert.equal(service.name, 'slack');
    assert.equal(world.chat.profile, slackProfile);
    assert.equal(world.chat.profile, service.profile);
    assert.equal(world.chat.ownerUserId, service.ownerUserId);
    assert.equal(world.discord, undefined);
    // The builders a scenario is handed are those of Slack's chat profile, and of no other.
    assert.deepEqual(
      world.renderer.finishedActivity(TURN),
      createRenderer(slackProfile).finishedActivity(TURN),
    );
    assert.notDeepEqual(
      world.renderer.finishedActivity(TURN),
      createRenderer(discordProfile).finishedActivity(TURN),
    );

    // Whatever a person does is handed to the bridge, also what is not for this bot.
    const handed = world.handed.length;
    await assert.rejects(
      world.unheard(world.owner.post(IDS.channel, 'a line in a channel that addresses nobody at all')),
      /the adapter handed the event on, and the scenario said it would keep it/,
    );
    await assert.rejects(
      world.unheard(world.outsider.dm('a line of the owner in another workspace')),
      /the adapter handed the event on/,
    );
    assert.equal(world.handed.length, handed + 2);
    assert.deepEqual(world.chat.calls(), [], 'and the bridge did nothing about either');
  });

  it('counts the owner as notified of a message that an edit gave its mention, as of one that was posted with it.', async () => {
    const world = await createWorld();
    const { task, byEdit, whenPosted } = await mentionedTwoWays(world);
    assert.deepEqual([byEdit.mentionsOwner, byEdit.notifiedOwner], [true, true]);
    assert.deepEqual([whenPosted.mentionsOwner, whenPosted.notifiedOwner], [true, true]);
    assert.equal(world.mentions(task), 2);
  });
});

// ----------------------------------------------------------------------------- Discord

/** What a world of Discord holds beside its fake chat. */
function discordOf(world: World): DiscordSide {
  assert.ok(world.discord, 'the world is no world of Discord');
  return world.discord;
}

/** The id of a message, as the last part of its name. */
function idOf(ref: { ts: string }): string {
  return ref.ts.split(':').at(-1) ?? '';
}

/**
 * A task whose agent asks to make a change that is too long for a card, and makes it when it
 * may: the thread then holds the header, the activity message, the file with the whole change
 * and the card that asks.
 */
async function taskThatAsks(world: World): Promise<{ task: Sent; request: PermissionRequest }> {
  const request = editRequest(world.files.inside, { detail: longChange('notes.txt') });
  world.driver.script(oneApproval(request));
  const task = await world.owner.dm(PROMPT);
  await world.catchUp();
  return { task, request };
}

describe('A world of Discord', SUITE, () => {
  it('is the machine the daemon would run: its configuration names Discord, and the chat profile, the owner and the place of the bridge are what `chat.ts` reads out of it.', async () => {
    const version = '1.2.3-scenario';
    const world = await createWorld({ chat: 'discord', version });
    assert.equal(world.chatService, 'discord');
    assert.ok('discord' in world.config);
    assert.deepEqual(world.config.discord, {
      guildId: SERVER.guild,
      channelId: SERVER.channel,
      ownerUserId: SERVER.owner,
      applicationId: SERVER.application,
    });
    const service = chatOf(world.config);
    assert.equal(service.name, 'discord');
    assert.equal(service.profile, discordProfile);
    assert.equal(world.chat.profile, service.profile);
    assert.equal(world.chat.ownerUserId, service.ownerUserId);
    assert.deepEqual(
      [world.owner.userId, world.owner.teamId, world.owner.dmChannel],
      [service.ownerUserId, SERVER.guild, service.ownerChannel],
    );
    assert.equal(world.botMention, `<@${SERVER.bot}>`);

    // The bridge writes with the builders of that chat profile, and says that it is up where the
    // configuration names the place: in the machine's channel, from its first start on.
    const say = createRenderer(discordProfile);
    const up = say.withMention(say.notices.started(world.config.machine.name, version), SERVER.owner);
    assert.deepEqual(
      world.topLevel().map((seen) => [seen.by, seen.card, seen.ref?.channel]),
      [['bridge', up, SERVER.channel]],
    );
    assert.deepEqual(world.renderer.finishedActivity(TURN), say.finishedActivity(TURN));
    assert.notDeepEqual(
      world.renderer.finishedActivity(TURN),
      createRenderer(slackProfile).finishedActivity(TURN),
    );

    // That channel is the one place the chat takes.
    await assert.rejects(
      world.chat.post(
        { channel: SERVER.otherChannel },
        { kind: 'markdown', text: 'a line for another channel' },
      ),
      /channel is not the id of a conversation/,
    );
    await assert.rejects(
      world.chat.post({ channel: IDS.dm }, { kind: 'markdown', text: 'a line for a place of Slack' }),
      /channel is not the id of a conversation/,
    );
  });

  it('does not start with the bot of another application than the configuration names, as the daemon does not.', async () => {
    await assert.rejects(
      createWorld({ chat: 'discord', bot: { appId: SERVER.otherApplication } }),
      /the Discord bot token belongs to another application than the configuration names/,
    );
  });

  it('hands the bridge what the inbound conversion of the adapter makes of the dispatch Discord sends: a line at the top is a direct message of the server, and a line in a thread a reply in it.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const { model } = discordOf(world);
    world.driver.script(answersWhenReleased(ANSWER).script);

    const written = world.clock.now();
    const task = await world.owner.dm(PROMPT, { files: 2 });
    assert.deepEqual(task.event, {
      kind: 'message',
      ref: { channel: SERVER.channel, ts: idOf(task.ref) },
      surface: 'dm',
      teamId: SERVER.guild,
      userId: SERVER.owner,
      text: PROMPT,
      mentions: [],
      hasFiles: true,
      sentAt: written,
    });
    assert.deepEqual(task.thread, { channel: SERVER.channel, threadTs: task.ref.ts });
    assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI]);
    await world.catchUp();

    await world.advance(5_000);
    const words = `${world.botMention} and tell <@${SERVER.stranger}> that it is done`;
    const reply = await world.owner.reply(task, words);
    assert.deepEqual(reply.event, {
      kind: 'message',
      ref: { channel: SERVER.channel, ts: `${task.ref.ts}:${idOf(reply.ref)}` },
      threadTs: task.ref.ts,
      surface: 'dm',
      teamId: SERVER.guild,
      userId: SERVER.owner,
      text: words,
      // A person the line mentions is nobody the line calls: only the bot stands here.
      mentions: [SERVER.bot],
      hasFiles: false,
      sentAt: written + 5_000 + (world.clock.now() - written - 5_000),
    });
    assert.equal(reply.event.sentAt, world.clock.now());
    assert.deepEqual(reply.thread, task.thread);

    // The same two events, read once more out of what the stand-in sent, by the conversion itself.
    const known: Known = {
      guildId: SERVER.guild,
      channelId: SERVER.channel,
      botUserId: SERVER.bot,
      applicationId: SERVER.application,
      standingOf: (id) => (id === task.ref.ts ? 'thread' : undefined),
      authorOf: () => undefined,
    };
    for (const sent of [task, reply]) {
      const dispatch = model.eventsNamed('MESSAGE_CREATE').find((event) => event.d.id === idOf(sent.ref));
      assert.ok(dispatch, 'the stand-in sent no dispatch for the message');
      const [outcome] = readDispatch(dispatch.t, dispatch.d, known);
      assert.deepEqual(outcome, { kind: 'message', message: sent.event });
    }
  });

  it('hands two deeds that are not awaited in between to the bridge back to back: a task, and right behind it the command that stops it before it has begun.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const say = createRenderer(discordProfile);
    world.driver.script(plainAnswer(ANSWER));

    const [task, stop] = await Promise.all([world.owner.dm(PROMPT), world.owner.dm('!stop')]);
    await world.catchUp();

    // The command found the one task at work, and the task had not begun: nothing is left to continue.
    assert.deepEqual(
      world.thread(stop).map((seen) => seen.card ?? seen.text),
      ['!stop', say.notices.stoppedAll(1)],
      world.transcript(stop),
    );
    assert.equal(world.session(task).phase, 'dormant');
    assert.deepEqual(at(world, task, -1).card, say.cancelledBeforeStart(0), world.transcript(task));
    assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI]);
  });

  it('names every message by ids of Discord that are no time, and says of every new message when it was sent.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const { task } = await taskThatAsks(world);
    await world.owner.click(at(world, task, -1), ACTIONS.approve);
    await world.owner.reply(task, 'and please add the date to the line as well');
    await world.catchUp();

    const names = [
      ...world.thread(task).flatMap((seen) => (seen.ref === undefined ? [] : [seen.ref.ts])),
      ...world.topLevel().flatMap((seen) => (seen.ref === undefined ? [] : [seen.ref.ts])),
      ...world.handed.map(({ event }) => (event.kind === 'message' ? event.ref.ts : event.on.ts)),
    ];
    assert.ok(names.length >= 12, 'the scenario names too few messages to say anything');
    const YEAR_MS = 365 * 24 * 60 * 60_000;
    const nearNow = (ms: number): boolean => Math.abs(ms - world.clock.now()) < YEAR_MS;
    for (const name of names) {
      const ids = name.split(':');
      assert.ok(ids.length <= 2 && ids.every(isDiscordId), `${name} is no name of the adapter`);
      for (const id of ids) {
        // Neither as seconds since the epoch, as a timestamp of Slack is read, nor as the time a
        // real id of Discord carries does an id say when its message was sent.
        assert.equal(nearNow(Number(id) * 1000), false, `${id} reads as a time in seconds`);
        assert.equal(nearNow(snowflakeTime(id)), false, `${id} carries the time of the clock`);
      }
    }

    // A new message says when it was sent, whoever wrote it; an edit says nothing of it.
    const fresh = world.handed.flatMap(({ event }) =>
      event.kind === 'message' && event.subtype === undefined ? [event] : [],
    );
    assert.ok(fresh.length >= 6);
    for (const message of fresh) {
      assert.ok(
        typeof message.sentAt === 'number' && nearNow(message.sentAt),
        `the message ${message.ref.ts} does not say when it was sent`,
      );
    }
    const edits = world.handed.flatMap(({ event }) =>
      event.kind === 'message' && event.subtype === 'message_changed' ? [event] : [],
    );
    assert.ok(edits.length >= 1);
    for (const edit of edits) assert.equal(edit.sentAt, undefined);
  });

  it("names a message of the bridge as the adapter names places: by its id at the top of the machine's channel, and by its thread and its id in the thread Discord holds below that channel.", async () => {
    const world = await createWorld({ chat: 'discord' });
    const { model } = discordOf(world);
    const { task } = await taskThatAsks(world);
    const root = idOf(world.thread(task)[0]?.ref ?? { ts: '' });

    const [announcement] = world.topLevel();
    assert.ok(announcement?.ref);
    assert.deepEqual(findMessage(SERVER.channel, announcement.ref), {
      channelId: SERVER.channel,
      messageId: announcement.ref.ts,
    });
    assert.equal(model.message(announcement.ref.ts)?.channelId, SERVER.channel);

    const inThread = posted(world, task);
    assert.equal(inThread.length, 3, world.transcript(task));
    for (const seen of inThread) {
      const found = findMessage(SERVER.channel, seen.ref);
      assert.deepEqual(found, { channelId: root, messageId: idOf(seen.ref), threadId: root });
      assert.deepEqual(
        nameMessage(SERVER.channel, { messageId: idOf(seen.ref), threadId: root })?.ref,
        seen.ref,
      );
      const held = model.message(idOf(seen.ref));
      assert.deepEqual([held?.channelId, held?.author.id], [root, SERVER.bot], seen.ref.ts);
    }

    // The thread is the one Discord starts from the owner's message: it has the id of that
    // message, hangs below the machine's channel and is called by the first line of the message.
    const thread = model.channels.get(root);
    assert.deepEqual([thread?.parentId, thread?.ownerId, thread?.name], [SERVER.channel, SERVER.bot, PROMPT]);
    assert.deepEqual(
      model.threads().map((each) => each.id),
      [root],
    );
  });

  it('lays out every message, edit, file and reaction of the bridge with the outbound conversion of the adapter, and Discord holds what that conversion built.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    const { task, request } = await taskThatAsks(world);
    await world.owner.click(at(world, task, -1), ACTIONS.approve);
    await world.catchUp();

    const messages = [...posted(world, task), ...posted(world, world.topLevel()[0] ?? task)];
    assert.ok(messages.some((seen) => seen.updates > 0) && messages.some((seen) => seen.updates === 0));
    for (const seen of messages) {
      const content: Outgoing = world.chat.content(seen.ref);
      const built = seen.updates === 0 ? createBody(content, SERVER.owner) : editBody(content, SERVER.owner);
      assert.ok(built.ok, `the conversion refuses the message at ${seen.ref.ts}`);
      assert.deepEqual(discord.body(seen), built.body, seen.ref.ts);
      const held = discord.model.message(idOf(seen.ref));
      assert.equal(held?.content, built.body.content ?? '');
      assert.deepEqual(held?.components, built.body.components ?? []);
      assert.ok((held?.content.length ?? 0) <= 2000);
    }

    // The file with the whole change is a message of the bot with that one attachment.
    const file = world.thread(task).find((seen) => seen.kind === 'file');
    assert.ok(file?.file, world.transcript(task));
    const attached = discord.model.botMessages().filter((message) => message.attachments.length > 0);
    assert.equal(attached.length, 1);
    const [attachment] = attached[0]?.attachments ?? [];
    assert.equal(attachment?.filename, file.file.name);
    assert.equal(new TextDecoder().decode(attachment?.bytes), request.detail);
    assert.equal(attached[0]?.content, '');

    // The receipt is the bot's reaction to the owner's message, as the character Discord takes.
    const root = discord.model.message(idOf(world.thread(task)[0]?.ref ?? { ts: '' }));
    assert.deepEqual([...(root?.reactions.keys() ?? [])], [EYES]);
    assert.deepEqual([...(root?.reactions.get(EYES) ?? [])], [SERVER.bot]);
    assert.deepEqual([...discord.problems], []);
  });

  it('lets Discord notify the owner for a message that is written to mention the owner, and nobody for any other, whatever an agent wrote into it.', async () => {
    const world = await createWorld({ chat: 'discord', limits: { mentionAfterSec: 0 } });
    const discord = discordOf(world);
    const calls = `Ask <@${SERVER.stranger}> and @everyone and <@&${SERVER.role}> to look at this.`;
    const request = editRequest(world.files.inside, { summary: calls, detail: calls });
    world.driver.script(oneApproval(request));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    await world.owner.click(at(world, task, -1), ACTIONS.deny);
    await world.catchUp();

    const messages = posted(world, task);
    const notifies = messages.map((seen) => seen.mentionsOwner);
    assert.ok(notifies.includes(true) && notifies.includes(false), world.transcript(task));
    for (const seen of messages) {
      const expected = seen.mentionsOwner ? { parse: [], users: [SERVER.owner] } : { parse: [] };
      assert.deepEqual(discord.body(seen).allowed_mentions, expected, seen.ref.ts);
      const held = discord.model.message(idOf(seen.ref));
      assert.deepEqual(held?.mentions, seen.mentionsOwner ? [SERVER.owner] : [], seen.ref.ts);
      assert.deepEqual([held?.mentionRoles, held?.mentionEveryone], [[], false], seen.ref.ts);
    }
    assert.deepEqual([...discord.problems], []);
  });

  it('counts the owner as notified of a message that was posted with the mention, and of none that an edit gave it: Discord lists the owner for both, and only a new message is taken to notify.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    const { task, byEdit, whenPosted } = await mentionedTwoWays(world);
    assert.deepEqual([byEdit.mentionsOwner, byEdit.notifiedOwner], [true, false]);
    assert.deepEqual([whenPosted.mentionsOwner, whenPosted.notifiedOwner], [true, true]);
    assert.equal(world.mentions(task), 1);
    // The transcript shows who a message mentions as it stands, whoever was told of it.
    assert.deepEqual(
      world
        .transcript(task)
        .split('\n')
        .slice(-2)
        .map((line) => line.startsWith('bridge @owner: ')),
      [true, true],
    );
    // What Discord holds is the same for both, and the dialect holds nothing against either.
    for (const seen of [byEdit, whenPosted]) {
      assert.deepEqual(discord.model.message(idOf(seen.ref ?? { ts: '' }))?.mentions, [SERVER.owner]);
      assert.deepEqual(discord.body(seen).allowed_mentions, { parse: [], users: [SERVER.owner] });
    }
    assert.deepEqual([...discord.problems], []);
  });

  it('holds the bridge to the judge of Discord: a word that notifies everybody there is a problem of the chat, on a card that Slack would take.', async () => {
    const world = await createWorld({ chat: 'discord' });
    world.driver.script(answersWhenReleased(ANSWER).script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    world.assertClean();

    void world.outbox.post(
      { channel: task.thread.channel, threadTs: task.thread.threadTs },
      cardMessage({ fallback: 'a card', lines: ['the page asks @everyone to look at it'] }),
    );
    await world.catchUp();
    assert.deepEqual(
      world.chat.problems.map((problem) => problem.replace(/^FakeChat post #\d+: /, '')),
      ['card line 1 holds an "@" that has no backslash in front of it'],
    );
    assert.deepEqual(
      [...discordOf(world).problems],
      [],
      'the adapter would send it, and it would notify nobody',
    );
    assert.throws(() => world.assertClean(), /FakeChat recorded 1 problem/);
    // The scenario ends unclean on purpose.
    await world.dispose();
  });

  it('holds against the bridge what Discord would not take as it was meant: a message the conversion refuses, a mention Discord would not make, a request the stand-in refuses.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    world.driver.script(answersWhenReleased(ANSWER).script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const send = async (message: Outgoing): Promise<void> => {
      void world.outbox.post({ channel: task.thread.channel, threadTs: task.thread.threadTs }, message);
      await world.catchUp();
    };
    assert.deepEqual([...discord.problems], []);
    world.assertClean();

    // A card whose line leaves a sign open above its code: the chat profile and its judge take it,
    // the layout of the adapter does not.
    await send(cardMessage({ fallback: 'a card', lines: ['one | two'], code: 'the code of the card' }));
    // Markdown that begins with the mention and one line break: it reads as a mention of the owner,
    // and the adapter lists nobody for it.
    await send({ kind: 'markdown', text: `<@${SERVER.owner}>\nan answer that means to notify` });
    // A size of Discord that the stand-in holds and the conversion does not know.
    discord.model.limits.buttonLabel = 3;
    await send(
      cardMessage({
        fallback: 'a card',
        lines: ['a line'],
        buttons: [{ actionId: ACTIONS.stop, value: 's-1', label: 'a long label' }],
      }),
    );

    assert.deepEqual(
      discord.problems.map((problem) => problem.replace(/^FakeChat post #\d+: /, '')),
      [
        'the adapter would refuse the message: card line 1 holds a sign above the code that a later one could close',
        `Discord would notify nobody, and the message is written to notify ${SERVER.owner}`,
        'Discord refuses the request with 50035, Invalid Form Body at {"components":{"0":{"components":{"0":{"label":{"_errors":[{"code":"BASE_TYPE_MAX_LENGTH","message":"Must be 3 or fewer in length."}]}}}}}}',
      ],
    );
    assert.deepEqual(world.chat.problems, [], 'the judge of the chat profile found nothing in the three');
    assert.throws(() => world.assertClean(), /the scenario did not end clean, 3 problem\(s\)/);
    // The scenario ends unclean on purpose.
    await world.dispose();
  });

  it("holds against the bridge a message for a place that is no thread below the machine's channel: a thread below the channel of another machine, and a thread on a message Discord does not hold.", async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    const send = async (threadTs: string, text: string): Promise<void> => {
      void world.outbox.post({ channel: SERVER.channel, threadTs }, { kind: 'markdown', text });
      await world.catchUp();
    };

    // A thread of the owner below the channel of another machine: Discord holds it, and not here.
    const elsewhere = await world.unheard(world.outsider.dm('please tidy the notes of the other machine'));
    await world.unheard(world.outsider.reply(elsewhere.ref, 'and its receipts as well'));
    const foreign = discord.model.channels.get(elsewhere.ref.ts);
    assert.deepEqual([foreign?.parentId, foreign?.ownerId], [SERVER.otherChannel, SERVER.owner]);
    // The fake chat alone is told of a message of the machine's channel under each of two names:
    // the id of that thread, and an id Discord has given to nothing.
    const theirs = world.chat.userMessage(
      { channel: SERVER.channel },
      'a line of another machine',
      foreign?.id,
    );
    const nobodys = world.chat.userMessage(
      { channel: SERVER.channel },
      'a line nobody wrote',
      '100000000000009999',
    );
    assert.deepEqual([...discord.problems], []);

    await send(theirs.ts, 'a word for the thread of another machine');
    await send(nobodys.ts, 'a word for a thread that cannot be started');

    assert.deepEqual(
      discord.problems.map((problem) => problem.replace(/^FakeChat post #\d+: /, '')),
      [
        'the thread is not below the machine channel',
        'Discord refuses the request with 10008, Unknown message',
      ],
    );
    // Neither word reached Discord: the thread of the other machine holds what its owner wrote there.
    assert.deepEqual(
      discord.model.messagesIn(elsewhere.ref.ts).map((message) => message.author.id),
      [SERVER.owner],
    );
    assert.equal(discord.model.channels.has(nobodys.ts), false);
    assert.throws(() => world.assertClean(), /the scenario did not end clean, 2 problem\(s\)/);
    // The scenario ends unclean on purpose.
    await world.dispose();
  });

  it('makes a click on the button Discord holds, and hands the bridge the action of that button; a second click is another click.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    const { task } = await taskThatAsks(world);
    const card = at(world, task, -1);
    assert.ok(card.ref);
    const approvalId = card.buttons[0]?.value ?? '';

    // The buttons stand on Discord's message as the conversion packed them: to approve, to deny,
    // and the one that asks before the request is approved and the task switched to automatic mode.
    const held = discord
      .body(card)
      .components?.flatMap((row) => row.components.map((each) => each.custom_id));
    assert.deepEqual(held, [
      `${ACTIONS.approve}|${approvalId}`,
      `${ACTIONS.deny}|${approvalId}`,
      `${QUESTION_ACTIONS.askApproveAndAuto}|${approvalId}`,
    ]);

    // Somebody else may press: the click is handed on, and the bridge refuses it.
    const first = await world.stranger.click(card, ACTIONS.deny);
    assert.deepEqual(first.event, {
      kind: 'action',
      teamId: SERVER.guild,
      userId: SERVER.stranger,
      appId: SERVER.application,
      on: card.ref,
      threadTs: task.thread.threadTs,
      actionId: ACTIONS.deny,
      value: approvalId,
      actionTs: first.event.actionTs,
    });
    assert.ok(isDiscordId(first.event.actionTs));
    const second = await world.stranger.click(card, ACTIONS.deny);
    assert.notEqual(second.event.actionTs, first.event.actionTs);
    assert.equal(discord.model.interactions.size, 2);
    assert.equal(world.session(task).phase, 'waiting_approval');

    const mine = await world.owner.click(card, '승인');
    assert.deepEqual(
      [mine.event.actionId, mine.event.value, mine.event.userId],
      [ACTIONS.approve, approvalId, SERVER.owner],
    );
    await world.catchUp();
    assert.equal(at(world, task, -1).text, 'Done: Write the file notes.txt', world.transcript(task));
  });

  it('keeps what the adapter keeps to itself, and says why: a line of the owner in the channel of another machine, a line at the top that calls another bot, the preview of a link.', async () => {
    const world = await createWorld({ chat: 'discord' });
    world.driver.script(plainAnswer(ANSWER));
    const handed = world.handed.length;
    const calls = world.chat.calls().length;

    const elsewhere = await world.unheard(world.outsider.dm('please tidy the notes of the other machine'));
    assert.deepEqual([elsewhere.reason, elsewhere.ref.channel], ['other_channel', SERVER.otherChannel]);
    const below = await world.unheard(world.outsider.reply(elsewhere.ref, 'and its receipts as well'));
    assert.deepEqual([below.reason, below.ref.ts.split(':')[0]], ['other_channel', elsewhere.ref.ts]);
    const colleague = `<@${SERVER.otherBot}> can you look at the notes of this machine`;
    const forSomebody = await world.unheard(world.owner.dm(colleague));
    assert.deepEqual([forSomebody.reason, forSomebody.ref.channel], ['addressed_to_other', SERVER.channel]);
    assert.equal(world.handed.length, handed, 'the bridge was handed something of it');
    assert.equal(world.chat.calls().length, calls, 'the bridge did something about it');

    // Each of them stands in the chat as it was written, and none has a receipt.
    assert.deepEqual(
      world.thread(forSomebody.ref).map((seen) => [seen.by, seen.text, seen.reactions]),
      [['owner', colleague, []]],
    );
    assert.deepEqual(
      world.thread(elsewhere.ref).map((seen) => seen.by),
      ['outsider', 'outsider'],
    );

    // An action that is kept throws unless the scenario says that it expects that.
    await assert.rejects(
      world.owner.dm(colleague),
      /owner writes: the adapter handed the bridge no event for it \(addressed_to_other\)/,
    );

    // Discord adds the preview of a link to a message that was handed on: nobody edited it.
    const task = await world.owner.dm(PROMPT);
    const preview = await world.unheard(world.owner.preview(task));
    assert.deepEqual(preview, { ref: task.ref, reason: 'not_an_edit' });

    // In the machine's own channel the owner is the owner: the outsider does nothing there.
    await assert.rejects(world.outsider.reply(task, 'and the receipts'), /outside the machine's channel/);
    await assert.rejects(world.outsider.post(SERVER.channel, 'a line'), /outside the machine's channel/);

    // Somebody else of the server is heard, and it is the bridge that does not obey.
    const line = await world.stranger.dm('please start a task for me as well');
    assert.deepEqual([line.event.userId, line.ref.channel], [SERVER.stranger, SERVER.channel]);
    const joined = world.person('colleague', { userId: '100000000000000777', teamId: SERVER.guild });
    const theirs = await joined.reply(task, 'and a line of mine');
    assert.equal(theirs.event.userId, '100000000000000777');
    await world.catchUp();
    assert.equal(world.sessions.list().length, 1);
  });

  it('lets a person answer a message that has no thread as a person does on Discord, by starting one: the bridge is handed the notice of the thread in front of the reply, and answers the reply.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const { model } = discordOf(world);
    const say = createRenderer(discordProfile);
    // A line the adapter keeps: the bridge says nothing to it, so Discord has no thread on it.
    const line = await world.unheard(world.owner.dm(`<@${SERVER.otherBot}> can you look at the notes`));
    assert.deepEqual(
      model.threads().map((thread) => thread.id),
      [],
    );
    const handed = world.handed.length;

    const reply = await world.owner.reply(line.ref, 'and can the bridge look at them as well');
    await world.catchUp();

    // The thread is the owner's, on that message, and the reply stands in it.
    const thread = model.channels.get(line.ref.ts);
    assert.deepEqual([thread?.parentId, thread?.ownerId], [SERVER.channel, SERVER.owner]);
    assert.deepEqual(reply.event.ref, { channel: SERVER.channel, ts: `${line.ref.ts}:${idOf(reply.ref)}` });
    assert.equal(reply.event.threadTs, line.ref.ts);

    // What Discord wrote into the channel about the new thread came first, and is no message
    // anybody typed; then the reply, which the bridge answers: no task lives in that thread.
    const [notice, typed, ...more] = world.handed.slice(handed).filter((each) => !each.echo);
    assert.deepEqual(more, []);
    assert.ok(notice?.event.kind === 'message' && typed?.event.kind === 'message');
    assert.deepEqual(
      [notice.event.subtype, notice.event.userId, notice.event.threadTs],
      ['type_18', SERVER.owner, undefined],
    );
    assert.equal(typed.event, reply.event);
    assert.deepEqual(
      world.thread(reply).map((seen) => seen.card ?? seen.text),
      [`<@${SERVER.otherBot}> can you look at the notes`, reply.text, say.notices.noSession()],
      world.transcript(reply),
    );
  });

  it('keeps a thread when the message it was started from is deleted, as Discord does: the bridge goes on posting into it, and into a thread that was never started on a deleted message it cannot post.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const discord = discordOf(world);
    world.driver.script(answersWhenReleased(ANSWER).script);
    const send = async (threadTs: string, text: string) => {
      const sending = world.outbox.post({ channel: SERVER.channel, threadTs }, { kind: 'markdown', text });
      await world.catchUp();
      return sending;
    };

    // A task: the bridge started the thread of its line when it posted the header there.
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const root = idOf(task.ref);
    assert.equal(discord.model.channels.get(root)?.parentId, SERVER.channel);
    await world.owner.delete(task);
    assert.deepEqual(
      [discord.model.message(root)?.deleted, discord.model.channels.get(root)?.deleted],
      [true, false],
    );

    const stayed = await send(task.ref.ts, 'a word for the thread that stayed');
    assert.ok(stayed.ok && stayed.ref, 'the thread did not take the message');
    assert.equal(discord.model.message(idOf(stayed.ref))?.channelId, root);
    assert.equal(world.thread(task).at(-1)?.text, 'a word for the thread that stayed');

    // A line the bridge said nothing to: Discord has no thread on it, and none begins once it is deleted.
    const line = await world.stranger.dm('please start a task for me as well');
    assert.equal(discord.model.channels.has(idOf(line.ref)), false);
    await world.stranger.delete(line);
    const refused = await send(line.ref.ts, 'a word for a thread that never was');
    assert.deepEqual(refused, { ok: false, reason: 'gone' });
    assert.equal(discord.model.channels.has(idOf(line.ref)), false);
    assert.deepEqual([...discord.problems], []);
  });

  it('forgets with its process what an adapter remembers: after a restart the threads are known again, and the deletion of a message the process before handed on names no user.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const first = await world.owner.reply(task, 'and please add the date to the line');
    const second = await world.owner.reply(task, 'and please add the time to the line');

    // The process that handed a message on is told of its deletion.
    const gone = await world.owner.delete(first);
    assert.deepEqual(
      [gone.event.subtype, gone.event.userId, gone.event.ref],
      ['message_deleted', SERVER.owner, first.ref],
    );

    await world.crash();
    await world.start();
    await world.catchUp();

    // The server lists its open threads to the process that connects: a reply is heard at once.
    const third = await world.owner.reply(task, 'and please add the place to the line');
    assert.equal(third.event.threadTs, task.thread.threadTs);
    // An edit says who wrote the message. A deletion does not, and nobody remembers: it is
    // handed on without a user.
    const nameless = await world.owner.delete(second);
    assert.deepEqual(
      [nameless.event.subtype, 'userId' in nameless.event, nameless.event.ref],
      ['message_deleted', false, second.ref],
    );
    // What the new process handed on itself, it remembers.
    const edited = await world.owner.edit(third, 'and please add the room to the line');
    assert.equal(edited.event.subtype, 'message_changed');
    const again = await world.owner.delete(third);
    assert.equal(again.event.subtype, 'message_deleted');
  });

  it('tells the bridge of what the bridge did, as Discord does: its messages, its edits, its file and the notice of the thread it started, and the bridge drops each without a word.', async () => {
    const world = await createWorld({ chat: 'discord' });
    const { task } = await taskThatAsks(world);
    await world.owner.click(at(world, task, -1), ACTIONS.approve);
    await world.catchUp();

    const made = world.chat.calls().filter((call) => call.method !== 'react' && call.error === undefined);
    const edits = made.filter((call) => call.method === 'update').length;
    const atTheTop = made.filter((call) => call.method === 'post' && call.to.threadTs === undefined).length;
    const inTheThread = made.length - edits - atTheTop;
    assert.deepEqual([atTheTop, inTheThread >= 5, edits >= 3], [1, true, true], world.transcript(task));

    const echoes = world.handed.flatMap(({ event, echo }) =>
      echo && event.kind === 'message' ? [event] : [],
    );
    assert.equal(echoes.length, world.handed.filter((each) => each.echo).length);
    for (const event of echoes) assert.deepEqual([event.userId, event.botId], [SERVER.bot, SERVER.bot]);
    const of = (subtype: string | undefined): number =>
      echoes.filter((event) => event.subtype === subtype).length;
    assert.deepEqual(
      { messages: of(undefined), edits: of('message_changed'), notices: of('type_18') },
      // One notice: Discord writes into the channel that the bot started a thread there. And
      // every message the bridge posted: what it said at the top begins with the mention of the
      // owner, which addresses nobody, so the adapter hands that one on as well.
      { messages: inTheThread + atTheTop, edits, notices: 1 },
    );
    assert.equal(
      echoes.filter((event) => event.threadTs === undefined && event.subtype === undefined).length,
      atTheTop,
    );
    assert.equal(echoes.filter((event) => event.hasFiles).length, 1);
    assert.deepEqual(
      world.log.filter((line) => line.level !== 'info' || /refused|dropped|again|not for/.test(line.message)),
      [],
    );
  });

  it('is sent the events of the intents the adapter asks for.', () => {
    assert.equal(ADAPTER_INTENTS, DISCORD_INTENTS);
  });

  it('refuses what cannot be played under Discord, and says so.', async () => {
    await assert.rejects(
      createWorld({ chat: 'discord', connectedTeamId: IDS.otherTeam }),
      /connectedTeamId is for a machine of Slack/,
    );
    await assert.rejects(
      createWorld({ chat: 'discord', bot: { userId: SERVER.otherBot } }),
      /under Discord the bot is the one of the stand-in's server/,
    );

    const world = await createWorld({ chat: 'discord' });
    const { task } = await taskThatAsks(world);
    assert.throws(
      () => world.person('owner-in-another-server', { userId: SERVER.owner, teamId: '100000000000000099' }),
      /the stand-in of Discord has one server/,
    );
    assert.throws(
      () =>
        world.person('owner-through-another-app', {
          userId: SERVER.owner,
          teamId: SERVER.guild,
          clickAppId: SERVER.otherApplication,
        }),
      /botAppId and clickAppId cannot be played under Discord/,
    );
    assert.throws(
      () => world.person('owner-nowhere', { userId: SERVER.owner, teamId: SERVER.guild, dmChannel: IDS.dm }),
      /the server has no channel D0000000001/,
    );

    // A click on a button the message has lost: the stand-in makes none.
    const card = at(world, task, -1);
    await world.owner.click(card, ACTIONS.deny);
    await world.catchUp();
    await assert.rejects(
      world.owner.clickStale(card, ACTIONS.approve),
      /clickStale is not played under Discord/,
    );
  });
});

// ----------------------------------------------------------------------------- a world that cannot be made

describe('A world that cannot be made', SUITE, () => {
  for (const chat of ['slack', 'discord'] as const) {
    it(`leaves no temporary home behind, and one that is made keeps its home until it is disposed (${chat}).`, async () => {
      // A directory of this scenario's own in the place of the system's: whatever a world leaves
      // behind is left in there.
      const systems = process.env.TMPDIR;
      const homes = mkdtempSync(join(tmpdir(), 'scenario-homes-'));
      process.env.TMPDIR = homes;
      try {
        // The fake driver takes no reading of process groups that names the group 1: the world
        // fails while it is put together, after its home was made.
        await assert.rejects(
          createWorld({ chat, driver: { processGroups: { groups: [1], readAt: 0 } } }),
          /a process group is an integer of at least 2/,
        );
        assert.deepEqual(readdirSync(homes), []);

        const world = await createWorld({ chat });
        assert.deepEqual(
          readdirSync(homes).map((name) => join(realpathSync(homes), name)),
          [world.home],
        );
        await world.dispose();
        assert.deepEqual(readdirSync(homes), []);
      } finally {
        if (systems === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = systems;
        rmSync(homes, { recursive: true, force: true });
      }
    });
  }
});
