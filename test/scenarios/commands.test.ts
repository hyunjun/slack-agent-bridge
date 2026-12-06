/**
 * Scenarios about how a message finds its way into the bridge: who is obeyed, what starts a
 * task, what is a command, and what is ignored.
 *
 * The promise of the area: the bridge acts on the messages of its owner that are addressed to
 * it, on each of them exactly once, and on nothing else; and a command never reaches an agent.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { createProjects } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { UNREADABLE } from '../../src/adapters/slack-text.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import {
  ACTIONS,
  agentFailures,
  cancelledBeforeStart,
  controlCard,
  endedActivity,
  helpText,
  notices,
  openFailedCard,
  projectChoiceEnded,
  projectsText,
  restartCard,
  statusText,
  stoppedCard,
  versionText,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import type {
  Card,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Mode,
  PermissionRequest,
  SessionRecord,
} from '../../src/core/types.ts';
import {
  answerTurn,
  approvalTurn,
  eachSend,
  interruptedTurn,
  oneApproval,
  plainAnswer,
  runsUntilInterrupted,
} from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  type Clicked,
  createWorld,
  diesWith,
  editRequest,
  endScenario,
  IDS,
  type Person,
  type Place,
  type Seen,
  type Sent,
  SHUTDOWN_AGENTS_MS,
  SHUTDOWN_SEND_MS,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 10_000 };

/** The version of the bridge in the worlds whose scenarios ask for it. */
const VERSION = '4.5.6-scenario';

const PROMPT = 'please tidy the notes of this project';
const ANSWER = 'The notes of this project are tidy now.';

/** What an agent that answers each message by itself says to `text`. */
const echoed = (text: string): string => `This is done as it was asked: ${text}`;

afterEach(endScenario);

// ----------------------------------------------------------------------------- what the owner sees

/** Who posted each message of a thread and what kind it is, in order. */
function outline(seen: readonly Seen[]): string[] {
  return seen.map((each) => `${each.by} ${each.kind}`);
}

function actionIds(seen: Seen | undefined): string[] {
  return (seen?.buttons ?? []).map((button) => button.actionId);
}

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/**
 * The message of the bridge at `index` among those it posted in a thread. The first one in the
 * thread of a task is the header of the task, and the activity message of its first turn follows.
 */
function spoken(world: World, place: Place, index: number): Seen {
  const seen = world
    .thread(place)
    .filter((each) => each.by === 'bridge')
    .at(index);
  assert.ok(seen, `the bridge posted no message ${index} in the thread:\n${world.transcript(place)}`);
  return seen;
}

/** What the bridge said in a thread, in order: a card as it stands, a Markdown message as its text. */
function said(world: World, place: Place): (Card | string)[] {
  return world
    .thread(place)
    .filter((seen) => seen.by === 'bridge')
    .map((seen) => seen.card ?? seen.text);
}

/** How many times `card` stands among what the bridge said in a thread. */
function times(world: World, place: Place, card: Card): number {
  return said(world, place).filter((each) => isDeepStrictEqual(each, card)).length;
}

/** The reactions on a message a person wrote, as the chat shows them. */
function reactions(world: World, sent: Sent): string[] {
  return world.chat.reactions(sent.ref);
}

/** How many times the bridge put the receipt on a message. */
function receipts(world: World, sent: Sent): number {
  return world.chat
    .calls('react')
    .filter((call) => call.ref.channel === sent.ref.channel && call.ref.ts === sent.ref.ts)
    .filter((call) => call.emoji === RECEIPT_EMOJI && call.error === undefined).length;
}

/** The header of a session's thread as it has to read while the session is in `mode`. */
function header(world: World, record: SessionRecord, mode: Mode): Card {
  return controlCard({
    sessionId: record.id,
    agent: record.agent,
    machine: world.config.machine.name,
    cwd: record.cwd,
    ...(record.project === undefined ? {} : { project: record.project }),
    home: world.home,
    mode,
    autoAvailable: true,
  });
}

/** The text of every message an agent was handed, in the order it got them. */
function handed(world: World, sessionId: string): string[] {
  return world.driver.session(sessionId).sends.map((sent) => sent.text);
}

/**
 * Everything an event can leave behind: what went to chat (a receipt, an answer, an edit), what
 * was written to the store, the sessions of the machine, and what its agents were opened with
 * and told.
 */
function traces(world: World): unknown {
  return {
    chat: world.chat.calls().length,
    stored: world.store.writes.length,
    sessions: world.sessions.list(),
    opened: world.driver.opened.length,
    agents: world.driver.sessions.map((session) => structuredClone(session.calls)),
  };
}

/** Let everything that is on its way to chat arrive; nothing may be left for later. */
async function arrived(world: World): Promise<void> {
  await world.catchUp();
  assert.equal(world.sending(), false, 'something is still on its way to chat');
}

/**
 * Why a project of the world cannot be used, in the words the configuration check has for it:
 * what `Projects.open` throws, which is what a task and `!projects` are both to show.
 */
function whyUnusable(world: World, alias: string): string {
  const projects = createProjects({
    config: world.config,
    env: { home: world.home },
    io: createPathIo({ home: world.home }),
    base: { path: '/usr/bin:/bin', home: world.home, tmpdir: world.home },
    agentSecrets: {},
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    projects.open(alias);
  } catch (error) {
    if (error instanceof Error && error.message !== '') return error.message;
  }
  return assert.fail(`the project ${alias} can be used, or the check has no words for why not`);
}

// ----------------------------------------------------------------------------- who

describe('Who is obeyed', SUITE, () => {
  it('Only the owner is obeyed: what anybody else writes or clicks gets no receipt and no answer, is not stored and reaches no agent.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const inChannel = (text: string): string => `${world.botMention} [scratch] ${text}`;

    // A task of the owner in a channel, where others can write and click, with its turn in progress.
    const task = await world.owner.post(IDS.channel, inChannel(PROMPT));
    await world.catchUp();
    const control = spoken(world, task, 0);
    const activity = spoken(world, task, 1);
    assert.deepEqual(actionIds(control), [ACTIONS.setAuto], world.transcript(task));
    assert.deepEqual(actionIds(activity), [ACTIONS.stop, ACTIONS.setAuto], world.transcript(task));
    const sessionId = world.session(task).id;

    // An app that writes as this bot does: its own messages come back to the bridge like this.
    const itself = world.person('the-bot-itself', {
      userId: IDS.botUser,
      teamId: IDS.team,
      botId: IDS.bot,
      botAppId: IDS.app,
      dmChannel: IDS.dm,
    });
    const throughAnotherApp = world.person('owner-through-another-app', {
      userId: IDS.owner,
      teamId: IDS.team,
      clickAppId: IDS.otherApp,
    });
    const writers: Person[] = [world.stranger, world.outsider, world.bot, itself];
    const clickers: Person[] = [world.stranger, world.outsider, throughAnotherApp];

    const state = (): unknown => ({ traces: traces(world), said: said(world, task) });
    const before = state();
    const ignored = async (what: string): Promise<void> => {
      await arrived(world);
      assert.deepEqual(state(), before, `${what} was acted on`);
    };

    for (const somebody of writers) {
      const { name } = somebody;
      const written: Sent[] = [];

      // A new message, as a direct message and in the channel with the bot addressed.
      written.push(await somebody.dm(`please start a task for ${name} in a direct message`));
      await ignored(`a direct message of ${name}`);
      written.push(await somebody.post(IDS.channel, inChannel(`please start a task for ${name} over here`)));
      await ignored(`a message of ${name} in the channel`);
      for (const sent of written) {
        assert.deepEqual(outline(world.thread(sent)), [`${name} text`], world.transcript(sent));
      }

      // A reply in the thread of the owner's task: words for the agent, and a command.
      written.push(await somebody.reply(task, `please go on with the notes the way ${name} says`));
      await ignored(`a reply of ${name}`);
      written.push(await somebody.reply(task, '!stop'));
      await ignored(`a command of ${name}`);

      for (const sent of written) assert.deepEqual(reactions(world, sent), [], `${name}: ${sent.text}`);
    }

    for (const somebody of clickers) {
      await somebody.click(activity, ACTIONS.stop);
      await ignored(`a click of ${somebody.name} on the stop button`);
      await somebody.click(control, ACTIONS.setAuto);
      await ignored(`a click of ${somebody.name} on the mode button`);
    }

    // The same from the owner is carried out, each of it.
    const direct = await world.owner.dm('please start a task for the owner in a direct message');
    const posted = await world.owner.post(
      IDS.channel,
      inChannel('please start a task for the owner over here'),
    );
    for (const sent of [direct, posted]) {
      assert.deepEqual(reactions(world, sent), [RECEIPT_EMOJI], world.transcript(sent));
      assert.equal(world.session(sent).thread.threadTs, sent.ref.ts);
    }
    const reply = await world.owner.reply(task, 'please go on with the notes the way the owner says');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.deepEqual(handed(world, sessionId), [PROMPT, reply.text]);
    await world.owner.click(control, ACTIONS.setAuto);
    assert.equal(world.session(task).mode, 'auto');
    await world.owner.click(activity, ACTIONS.stop);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'dormant');
    // The reply was handed to the agent in the middle of the turn that the stop then cut: nobody
    // knows whether the agent read it, and the card says so.
    assert.deepEqual(
      at(world, task, -1).card,
      stoppedCard('owner', sessionId, 0, { unread: 1 }),
      world.transcript(task),
    );
  });

  it('A click of the owner counts only on a message in the thread of the task its button names, and a button that names no task is told so.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(PROMPT);
    const beside = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const sessionId = world.session(task).id;
    const elsewhere = spoken(world, beside, 0).ref;
    assert.ok(elsewhere);

    // A click as the adapter hands it over: the button names one task, the message it was
    // clicked on stands somewhere else.
    let clicks = 0;
    const click = (actionId: string, value: string, on: MessageRef, threadTs?: string): InboundAction => {
      clicks += 1;
      return {
        kind: 'action',
        teamId: IDS.team,
        userId: IDS.owner,
        appId: IDS.app,
        on,
        ...(threadTs === undefined ? {} : { threadTs }),
        actionId,
        value,
        actionTs: `1700000999.${String(clicks).padStart(6, '0')}`,
      };
    };
    const state = (): unknown => ({
      chat: world.chat.calls().length,
      sessions: world.sessions.list(),
      agents: world.driver.sessions.map((session) => structuredClone(session.calls)),
    });
    const before = state();
    const misplaced: [string, InboundAction][] = [
      ['in the thread of another task', click(ACTIONS.stop, sessionId, elsewhere, beside.thread.threadTs)],
      ['in the thread of another task', click(ACTIONS.setAuto, sessionId, elsewhere, beside.thread.threadTs)],
      ['at the top level of the conversation', click(ACTIONS.stop, sessionId, elsewhere)],
      [
        'in another conversation',
        click(ACTIONS.stop, sessionId, { channel: IDS.channel, ts: task.ref.ts }, task.thread.threadTs),
      ],
    ];
    for (const [where, inbound] of misplaced) {
      assert.equal(await world.deliver(inbound), true);
      await arrived(world);
      assert.deepEqual(state(), before, `a click on ${inbound.actionId} ${where} counted`);
    }

    // A button the bridge never posted does nothing, also in the thread of the task it names.
    const own = spoken(world, task, 0).ref;
    assert.ok(own);
    assert.equal(await world.deliver(click('session.rename', sessionId, own, task.thread.threadTs)), true);
    await arrived(world);
    assert.deepEqual(state(), before, 'a click on a button nobody posted counted');

    // A button of a task this machine does not know: the thread of the click is told, nothing else.
    const heard = said(world, beside).length;
    assert.equal(await world.deliver(click(ACTIONS.stop, 's-999', elsewhere, beside.thread.threadTs)), true);
    await world.catchUp();
    assert.deepEqual(said(world, beside).slice(heard), [notices.noSession()], world.transcript(beside));
    assert.deepEqual([world.session(task).phase, world.session(beside).phase], ['running', 'running']);

    // In its own thread the button does what it says.
    await world.owner.click(spoken(world, task, 1), ACTIONS.stop);
    await world.catchUp();
    assert.deepEqual([world.session(task).phase, world.session(beside).phase], ['dormant', 'running']);
  });

  it('What an agent writes comes back to the bridge as a message of its own bot, and is not obeyed, whatever it reads like.', async () => {
    const world = await createWorld();
    const working = answersWhenReleased(ANSWER);
    world.driver.scriptNext(working.script);
    // The second agent answers with what would stop every task, with what would switch its own
    // task to automatic mode, and with words that could be a reply of the owner.
    const answers = ['!stop all', '!mode auto', 'please go on with the notes all by yourself'];
    world.driver.scriptNext(
      eachSend((session, _message, index) => answerTurn(session, answers[index] ?? ANSWER)),
    );

    const steady = await world.owner.dm(PROMPT);
    await world.catchUp();
    const task = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const replies = [
      await world.owner.reply(task, 'please wipe the drawer as well'),
      await world.owner.reply(task, 'please fill the drawer again'),
    ];
    await world.catchUp();

    // Each answer stands in the thread, and the bridge was handed the event of each.
    const posted = world.thread(task).filter((seen) => seen.by === 'bridge' && seen.kind === 'text');
    assert.deepEqual(
      posted.map((seen) => seen.text),
      answers,
      world.transcript(task),
    );
    const cameBack = world.handed.flatMap((handedOver) =>
      handedOver.echo && handedOver.event.kind === 'message' ? [handedOver.event.text] : [],
    );
    for (const answer of answers) assert.ok(cameBack.includes(answer), `no event came back for "${answer}"`);

    // Nothing was stopped, no mode was switched, and the agent was handed its own words by nobody.
    assert.deepEqual(
      [world.session(steady).phase, world.session(task).phase, world.session(task).mode],
      ['running', 'idle', 'ask'],
    );
    assert.deepEqual(handed(world, world.session(task).id), [
      task.text,
      ...replies.map((reply) => reply.text),
    ]);
    assert.equal(times(world, task, notices.modeChanged('auto')), 0, world.transcript(task));
    assert.equal(times(world, task, notices.stoppedAll(1)), 0, world.transcript(task));
    assert.equal(world.sessions.list().length, 2);
  });

  it('A message of the owner that was not simply typed is not acted on, except a reply that was also sent to the channel.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;

    /** A message of the owner as the chat service marks one that is more, or less, than typed words. */
    const marked = async (subtype: string, text: string, threadTs?: string): Promise<MessageRef> => {
      const where = { channel: IDS.dm, ...(threadTs === undefined ? {} : { threadTs }) };
      const ref = world.chat.userMessage(where, text);
      const event: InboundMessage = {
        kind: 'message',
        ref,
        ...(threadTs === undefined ? {} : { threadTs }),
        surface: 'dm',
        teamId: IDS.team,
        userId: IDS.owner,
        subtype,
        text,
        mentions: [],
        hasFiles: false,
      };
      assert.equal(await world.deliver(event), true);
      await arrived(world);
      return ref;
    };

    // What the service writes in a person's name, and what it marks in a way that cannot be read.
    const before = traces(world);
    for (const subtype of [
      'me_message',
      'channel_join',
      'pinned_item',
      'bot_message',
      'reminder_add',
      UNREADABLE,
    ]) {
      const top = await marked(subtype, `please tidy the cupboard, marked as ${subtype}`);
      const inThread = await marked(
        subtype,
        `please sort the letters, marked as ${subtype}`,
        task.thread.threadTs,
      );
      assert.deepEqual(traces(world), before, `a message marked ${subtype} was acted on`);
      for (const ref of [top, inThread]) assert.deepEqual(world.chat.reactions(ref), [], subtype);
    }

    // A reply that its author also sent to the channel is a reply like any other.
    const text = 'please sort the receipts as well';
    const shared = await marked('thread_broadcast', text, task.thread.threadTs);
    assert.deepEqual(world.chat.reactions(shared), [RECEIPT_EMOJI]);
    assert.deepEqual(handed(world, sessionId), [PROMPT, text]);
    assert.equal(at(world, task, -1).text, echoed(text), world.transcript(task));
  });

  it('An event that is no message and no click, or does not say which, is acknowledged and dropped.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const owner = { teamId: IDS.team, userId: IDS.owner };
    const typed = { surface: 'dm', text: '!stop', mentions: [], hasFiles: false };
    const clicked = {
      appId: IDS.app,
      actionId: ACTIONS.stop,
      value: sessionId,
      actionTs: '1700000999.000001',
    };

    // What an adapter that parses untyped data could hand over, each in the owner's name.
    const malformed: [string, unknown][] = [
      ['nothing', null],
      ['a text', '!stop'],
      ['an event of no kind', { ...owner, ...typed, ref: task.ref }],
      ['an event of another kind', { kind: 'reaction_added', ...owner, ...typed, ref: task.ref }],
      ['a message without a place', { kind: 'message', ...owner, ...typed }],
      ['a message without a time', { kind: 'message', ...owner, ...typed, ref: { channel: IDS.dm } }],
      ['a message whose text is none', { kind: 'message', ...owner, ...typed, ref: task.ref, text: 7 }],
      ['a click on no message', { kind: 'action', ...owner, ...clicked }],
      ['a click on no button', { kind: 'action', ...owner, ...clicked, on: task.ref, actionId: '' }],
    ];
    const before = traces(world);
    for (const [what, event] of malformed) {
      assert.equal(await world.deliver(event as Inbound), true, `${what} was left unacknowledged`);
      await arrived(world);
      assert.deepEqual(traces(world), before, `${what} was acted on`);
    }
    assert.equal(world.session(task).phase, 'running');
  });
});

// ----------------------------------------------------------------------------- once

describe('Once', SUITE, () => {
  it('A message that the chat service delivers twice is carried out once: a task, a reply and a command alike, also across a restart.', async () => {
    const world = await createWorld({ version: VERSION });
    world.driver.script(plainAnswer((message) => echoed(message.text)));

    const task = await world.owner.dm(PROMPT);
    await world.redeliver(task);
    await world.catchUp();
    const sessionId = world.session(task).id;
    assert.equal(world.sessions.list().length, 1);
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    assert.deepEqual(handed(world, sessionId), [PROMPT]);

    const reply = await world.owner.reply(task, 'please sort the receipts of this project as well');
    await world.redeliver(reply);
    await world.catchUp();
    assert.deepEqual(handed(world, sessionId), [PROMPT, reply.text]);
    assert.deepEqual(
      outline(world.thread(task)).slice(4),
      ['owner text', 'bridge card', 'bridge text'],
      world.transcript(task),
    );

    const command = await world.owner.dm('!version');
    await world.redeliver(command);
    await world.catchUp();
    assert.deepEqual(
      said(world, command),
      [versionText({ machine: world.config.machine.name, version: VERSION })],
      world.transcript(command),
    );

    // One receipt for each message that was taken, however often it came.
    assert.deepEqual([receipts(world, task), receipts(world, reply)], [1, 1]);

    // The process that starts next knows what the one before it has seen.
    const before = [task, command].map((place) => world.transcript(place));
    await world.stop();
    await world.start();
    for (const again of [task, reply, command]) await world.redeliver(again);
    await world.catchUp();
    assert.deepEqual(
      [task, command].map((place) => world.transcript(place)),
      before,
    );
    assert.equal(world.driver.opened.length, 1, 'a message that came again reached an agent');
    assert.deepEqual([receipts(world, task), receipts(world, reply)], [1, 1]);
  });

  it('A click that the chat service delivers twice counts once, and a second click of the owner counts again.', async () => {
    const world = await createWorld();
    world.driver.scriptNext(runsUntilInterrupted('Tidying the notes of the project'));
    world.driver.script(plainAnswer(ANSWER));

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    await world.owner.click(spoken(world, task, 1), ACTIONS.stop);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const stopped = at(world, task, -1);
    assert.deepEqual(stopped.card, stoppedCard('owner', sessionId, 0), world.transcript(task));

    // The owner continues: the task takes its turn and comes to rest.
    const click = await world.owner.click(stopped, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(handed(world, sessionId), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
    assert.equal(world.session(task).phase, 'idle');

    // The same click again: taken for a click of its own, it would continue the task once more.
    const before = world.transcript(task);
    await world.redeliver(click);
    await world.catchUp();
    assert.deepEqual(handed(world, sessionId), [CONTINUE_TEXT]);
    assert.equal(world.transcript(task), before);
    assert.equal(world.session(task).phase, 'idle');

    // The owner clicks the same button a second time, which is another click.
    await world.owner.click(stopped, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(handed(world, sessionId), [CONTINUE_TEXT, CONTINUE_TEXT]);
  });

  it('A click that the bridge could not write down as seen does nothing, and the next click of the owner counts.', async () => {
    const world = await createWorld();
    world.expectLogError('bridge: the claim of an event could not be written');
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const activity = spoken(world, task, 1);

    // The store fails for a moment. Nothing may come of a click that could be counted twice.
    const before = traces(world);
    world.store.failNext('claim');
    await world.unacknowledged(world.owner.click(activity, ACTIONS.stop));
    await arrived(world);
    assert.deepEqual(traces(world), before, 'a click that was not written down was acted on');

    // The chat service does not deliver a click again: the owner clicks once more.
    await world.owner.click(activity, ACTIONS.stop);
    await world.catchUp();
    const record = world.session(task);
    assert.equal(record.phase, 'dormant');
    assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', record.id, 0), world.transcript(task));
  });

  it('A message that arrives more than thirty seconds after it was written is told that it came late and is not carried out, whatever it says.', async () => {
    const world = await createWorld();
    // For a moment the claim of an event cannot be written. The bridge then leaves the event
    // unacknowledged, and the chat service delivers it again later.
    world.expectLogError('bridge: the claim of an event could not be written');
    const turnedAway = (write: () => Promise<Sent>): Promise<Sent> => {
      world.store.failNext('claim');
      return world.unacknowledged(write());
    };
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;

    // Twenty-nine seconds are not too late.
    const untouched = traces(world);
    const inTime = await turnedAway(() => world.owner.dm('please tidy the drawer on the left'));
    assert.deepEqual(traces(world), untouched, 'an event that was left unacknowledged was acted on');
    await world.advance(29_000);
    await world.redeliver(inTime);
    await world.catchUp();
    assert.deepEqual(reactions(world, inTime), [RECEIPT_EMOJI], world.transcript(inTime));
    assert.equal(world.session(inTime).phase, 'running');

    // Thirty-one are: for a new task, for a reply and for a command, in a thread and outside.
    const late = {
      task: await turnedAway(() => world.owner.dm('please tidy the drawer on the right')),
      reply: await turnedAway(() => world.owner.reply(task, 'please sort the receipts as well')),
      stop: await turnedAway(() => world.owner.reply(task, '!stop')),
      mode: await turnedAway(() => world.owner.reply(task, '!mode auto')),
      stopAll: await turnedAway(() => world.owner.dm('!stop all')),
    };
    await world.advance(31_000);
    const calls = structuredClone(world.driver.session(sessionId).calls);
    const opened = world.driver.opened.length;
    const saidBefore = said(world, task).length;
    for (const sent of Object.values(late)) await world.redeliver(sent);
    await world.catchUp();

    const told = notices.arrivedLate();
    assert.deepEqual(said(world, late.task), [told], world.transcript(late.task));
    assert.deepEqual(said(world, late.stopAll), [told], world.transcript(late.stopAll));
    assert.deepEqual(said(world, task).slice(saidBefore), [told, told, told], world.transcript(task));
    for (const sent of Object.values(late)) assert.deepEqual(reactions(world, sent), [], sent.text);

    // Nothing of it was carried out: no task began, the agent heard nothing, both tasks run on.
    assert.equal(world.sessions.find(late.task.thread), undefined);
    assert.equal(world.driver.opened.length, opened);
    assert.deepEqual(world.driver.session(sessionId).calls, calls);
    assert.deepEqual([world.session(task).phase, world.session(task).mode], ['running', 'ask']);
    assert.equal(world.session(inTime).phase, 'running');

    // And it is told once, however often it comes after that.
    await world.redeliver(late.task);
    await world.catchUp();
    assert.deepEqual(said(world, late.task), [told], world.transcript(late.task));
  });

  it('Messages that arrive back to back are each carried out, in the order they were written.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));

    // A task, and right behind it the command that stops the one task at work: the command finds it.
    const [task, stop] = await Promise.all([world.owner.dm(PROMPT), world.owner.dm('!stop')]);
    await world.catchUp();
    const stopped = world.session(task);
    assert.deepEqual(said(world, stop), [notices.stoppedAll(1)], world.transcript(stop));
    assert.equal(stopped.phase, 'dormant');
    // The stop found a task that had not begun: it is cancelled, and there is nothing to continue.
    assert.deepEqual(at(world, task, -1).card, cancelledBeforeStart(0), world.transcript(task));
    assert.deepEqual(at(world, task, -1).buttons, []);
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);
    assert.deepEqual(
      world.driver.sessions.flatMap((session) => session.sends),
      [],
      'the task was stopped before its agent had been told anything',
    );

    // Three replies, one right behind the other: the agent has them in the order they were written.
    const next = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const texts = [
      'first, please empty the drawer',
      'second, please wipe the drawer',
      'third, please fill the drawer again',
    ];
    const replies = await Promise.all(texts.map((text) => world.owner.reply(next, text)));
    await world.catchUp();
    assert.deepEqual(handed(world, world.session(next).id), [next.text, ...texts]);
    for (const reply of replies) assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], reply.text);
  });

  it('A message that arrives while the bridge goes down is not taken, and is carried out once when it comes again to the bridge that starts next.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;

    // The bridge is told to stop. What reaches it from then on is left unacknowledged.
    const stopping = world.beginStop();
    const [reply, next] = await Promise.all([
      world.unacknowledged(world.owner.reply(task, 'please sort the receipts as well')),
      world.unacknowledged(world.owner.dm('please tidy the drawer on the left')),
    ]);
    for (let waited = 0; world.running; waited += 1000) {
      assert.ok(waited <= SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS, 'the bridge did not go down in its time');
      await world.advance(1000);
    }
    await stopping;
    for (const sent of [reply, next]) assert.deepEqual(reactions(world, sent), [], sent.text);
    assert.deepEqual(handed(world, sessionId), [PROMPT]);
    assert.equal(world.store.findSessionByThread(next.thread), undefined);
    assert.deepEqual(world.store.findSessionByThread(task.thread)?.waiting, []);

    // The chat service delivers both again, the reply even twice, to the bridge that starts next.
    await world.start();
    for (const again of [reply, next, reply]) await world.redeliver(again);
    await world.catchUp();
    for (const sent of [reply, next]) {
      assert.deepEqual(reactions(world, sent), [RECEIPT_EMOJI], world.transcript(sent));
      assert.equal(receipts(world, sent), 1, sent.text);
    }
    assert.deepEqual(handed(world, sessionId), [reply.text]);
    assert.equal(at(world, task, -1).text, echoed(reply.text), world.transcript(task));
    assert.equal(at(world, next, -1).text, echoed(next.text), world.transcript(next));
  });
});

// ----------------------------------------------------------------------------- the receipt

describe('The receipt', SUITE, () => {
  it('The receipt is on every message that was handed to a session, whatever the session was doing, and on none that was refused.', async () => {
    const world = await createWorld({ projects: ['scratch', 'unplugged'], limits: { idleCloseSec: 30 } });
    rmSync(world.project('unplugged').cwd, { recursive: true });
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const open = world.driver.holdNextOpen();

    // A new task, and a reply while its agent is still starting. The machine has a second
    // project, so the task names the one it runs in.
    const task = await world.owner.dm(`scratch: ${PROMPT}`);
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the receipt of a new task is there at once');
    const taken: Sent[] = [task];
    /** A reply that finds the task in `phase`. Its receipt is there at once, whatever else waits to be sent. */
    const reply = async (phase: SessionRecord['phase'], text: string): Promise<void> => {
      await world.catchUp();
      assert.equal(world.session(task).phase, phase, world.transcript(task));
      const sent = await world.owner.reply(task, text);
      assert.deepEqual(reactions(world, sent), [RECEIPT_EMOJI], `a reply to a task that is ${phase}`);
      taken.push(sent);
    };
    await reply('starting', 'please sort the receipts while you start');

    // A reply into the turn that runs, one to the agent at rest, and one when the agent is gone.
    open();
    await reply('running', 'please sort the invoices while you work');
    agent.release();
    await reply('idle', 'please sort the letters now that you rest');
    agent.release();
    await world.catchUp();
    await world.advance(31_000);
    await reply('dormant', 'please sort the postcards although you left');
    agent.release();
    await world.catchUp();

    for (const sent of taken) {
      assert.deepEqual(reactions(world, sent), [RECEIPT_EMOJI], sent.text);
      assert.equal(receipts(world, sent), 1, sent.text);
    }
    assert.deepEqual(
      world.driver.sessions.flatMap((session) => session.sends.map((sent) => sent.text)),
      // The first message is handed over without the directive that names its project.
      taken.map((sent) => (sent === task ? PROMPT : sent.text)),
      'what carries the receipt is what the agent was handed',
    );

    // Refused: files without words, a project nobody knows, an agent this machine does not run,
    // a project whose directory is gone, a stranger, and a reply where no task is.
    const onlyFiles = await world.owner.dm('', { files: 2 });
    const refused: Sent[] = [
      onlyFiles,
      await world.owner.dm('[nowhere] please tidy the notes over there'),
      await world.owner.dm('codex: please tidy the notes with the other agent'),
      await world.owner.dm('unplugged: please tidy the notes on the disk that is gone'),
      await world.stranger.dm('please tidy the notes of a stranger'),
      await world.owner.reply(onlyFiles, 'please tidy the notes in this thread then'),
    ];
    await world.catchUp();
    for (const sent of refused) {
      assert.deepEqual(reactions(world, sent), [], world.transcript(sent));
      assert.equal(world.sessions.find(sent.thread), undefined, world.transcript(sent));
    }
    assert.equal(world.chat.calls('react').length, taken.length);
  });

  it('On a day whose token cap is used up a message is kept and not carried out, and carries the receipt all the same.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: 100 } });
    world.driver.script(plainAnswer(ANSWER, { inputTokens: 80, outputTokens: 40 }));

    // The first turn of the day uses up more than the day has.
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));

    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    const next = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();

    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], world.transcript(task));
    assert.deepEqual(
      at(world, task, -1).card,
      notices.dailyCapReached(120, 100, { sessionId, undelivered: 1 }),
      world.transcript(task),
    );
    assert.deepEqual(reactions(world, next), [RECEIPT_EMOJI], world.transcript(next));
    assert.deepEqual(
      at(world, next, -1).card,
      notices.dailyCapReached(120, 100, { sessionId: world.session(next).id, undelivered: 1 }),
      world.transcript(next),
    );
    // Kept, and handed to nobody.
    assert.deepEqual(handed(world, sessionId), [PROMPT]);
    assert.equal(world.driver.opened.length, 1);
  });

  it('A message that has its receipt on such a day is told that it waits, also when the bridge goes away before it could say so.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: 100 } });
    world.driver.script(plainAnswer(ANSWER, { inputTokens: 80, outputTokens: 40 }));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const kept = notices.dailyCapReached(120, 100, { sessionId, undelivered: 1 });

    // The reply has its receipt at once; what the bridge has to say about it waits for its second.
    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.equal(times(world, task, kept), 0, world.transcript(task));
    await world.crash();

    await world.start();
    await world.catchUp();
    assert.equal(times(world, task, kept), 1, world.transcript(task));
    assert.deepEqual(
      world.session(task).waiting.map((message) => message.text),
      [reply.text],
    );
  });
});

// ----------------------------------------------------------------------------- a new task

describe('A new task', SUITE, () => {
  it('The directives its first message begins with choose the agent, the mode and the project, in any order and any case, and the rest is the prompt.', async () => {
    const world = await createWorld({
      projects: ['scratch', 'docs', 'web-app'],
      limits: { maxRunningTurns: 32 },
    });
    world.driver.script(plainAnswer(ANSWER));
    const work = 'please tidy the notes of the week';

    type Row = { typed: string; mode?: Mode; project?: string; prompt?: string };
    const rows: Row[] = [
      // Nothing chosen: the default agent and ask. The machine has several projects, so the
      // project is asked for, and the owner chooses the default one, which is offered first.
      { typed: work },
      // One directive of each family, a project by its word and in brackets.
      { typed: `claude: ${work}` },
      { typed: `ask: ${work}` },
      { typed: `auto: ${work}`, mode: 'auto' },
      { typed: `docs: ${work}`, project: 'docs' },
      { typed: `[docs] ${work}`, project: 'docs' },
      { typed: `[web-app]${work}`, project: 'web-app' },
      // Several together, in any order, with and without room between them, in any case.
      { typed: `auto: docs: claude: ${work}`, mode: 'auto', project: 'docs' },
      { typed: `claude:[docs]auto: ${work}`, mode: 'auto', project: 'docs' },
      { typed: `AUTO: [Web-App] Claude: ${work}`, mode: 'auto', project: 'web-app' },
      { typed: `Docs：Auto： ${work}`, mode: 'auto', project: 'docs' },
      // Of two directives of one family the last one holds.
      { typed: `docs: auto: web-app: ask: ${work}`, project: 'web-app' },
      // The prompt is everything behind the directives, line breaks included.
      {
        typed: `docs: ${work}\nand tell me what you moved`,
        project: 'docs',
        prompt: `${work}\nand tell me what you moved`,
      },
      // A word in front of a colon that is no directive is prose, and so is everything behind it.
      { typed: `todo: ${work}`, prompt: `todo: ${work}` },
      { typed: `note: auto: docs: ${work}`, prompt: `note: auto: docs: ${work}` },
      { typed: `[WIP] auto: ${work}`, prompt: `[WIP] auto: ${work}` },
      { typed: `docs: note: auto: ${work}`, project: 'docs', prompt: `note: auto: ${work}` },
      {
        typed: `${work}, in auto: and in docs: if you like`,
        prompt: `${work}, in auto: and in docs: if you like`,
      },
    ];

    for (const row of rows) {
      const task = await world.owner.dm(row.typed);
      await world.catchUp();
      // A message that names no project starts nothing by itself: the thread asks, the owner
      // clicks the first button, and the line that names the project stands where the card was.
      const asked = row.project === undefined;
      if (asked) {
        assert.equal(world.sessions.find(task.thread), undefined, row.typed);
        const card = spoken(world, task, 0);
        assert.deepEqual(actionIds(card).slice(0, 1), [`${ACTIONS.chooseProject}.0`], world.transcript(task));
        assert.equal(card.buttons[0]?.label, 'scratch', 'the default project is the first choice');
        await world.owner.click(card, `${ACTIONS.chooseProject}.0`);
        await world.catchUp();
        assert.deepEqual(spoken(world, task, 0).card, projectChoiceEnded('chosen', 'scratch'), row.typed);
      }
      const mode = row.mode ?? 'ask';
      const project = row.project ?? 'scratch';
      const prompt = row.prompt ?? work;
      const { cwd } = world.project(project);
      const record = world.session(task);

      // The record, the header of the thread, and what the agent was opened with and handed.
      assert.deepEqual(
        {
          agent: record.agent,
          mode: record.mode,
          project: record.project,
          cwd: record.cwd,
          title: record.title,
        },
        { agent: 'claude', mode, project, cwd, title: prompt.split('\n', 1)[0] },
        row.typed,
      );
      assert.deepEqual(spoken(world, task, asked ? 1 : 0).card, header(world, record, mode), row.typed);
      const agent = world.driver.session(record.id);
      assert.deepEqual(
        {
          agent: agent.spec.agent,
          mode: agent.mode,
          cwd: agent.spec.fence.cwd,
          handed: handed(world, record.id),
        },
        { agent: 'claude', mode, cwd, handed: [prompt] },
        row.typed,
      );
      assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], row.typed);
    }
  });

  it('A first message that cannot start a task is answered once, with what is wrong, and starts nothing.', async () => {
    const world = await createWorld({ projects: ['scratch', 'docs'] });
    world.driver.script(plainAnswer(ANSWER));
    const aliases = ['scratch', 'docs'];
    const help = helpText({
      machine: world.config.machine.name,
      agents: ['claude'],
      commands: AVAILABLE_COMMANDS,
    });

    const rows: { typed: string; files?: number; told: Card | string }[] = [
      // A project in brackets that is none of this machine: the owner is asked, nothing runs elsewhere.
      {
        typed: '[nowhere] please tidy the notes over there',
        told: notices.unknownProject('nowhere', aliases),
      },
      {
        typed: 'auto: [~/code/app] please tidy the notes',
        told: notices.unknownProject('~/code/app', aliases),
      },
      { typed: '[docs] [dcos] please tidy the notes', told: notices.unknownProject('dcos', aliases) },
      // An agent this machine does not run.
      {
        typed: 'codex: please tidy the notes with the other agent',
        told: notices.agentUnavailable('codex', ['claude']),
      },
      // Nothing to do: directives without a prompt show the help.
      { typed: 'auto: docs:', told: help },
      // Files without words.
      { typed: '', files: 2, told: notices.attachmentsUnsupported() },
      { typed: 'docs:', files: 1, told: notices.attachmentsUnsupported() },
    ];

    for (const row of rows) {
      const sent = await world.owner.dm(row.typed, { files: row.files ?? 0 });
      await world.catchUp();
      assert.deepEqual(said(world, sent), [row.told], world.transcript(sent));
      assert.deepEqual(reactions(world, sent), [], world.transcript(sent));
    }
    assert.deepEqual(world.sessions.list(), []);
    assert.deepEqual(world.driver.opened, []);
  });

  it('A project whose directory cannot be used is refused with the reason, and `!projects` shows the same reason for it.', async () => {
    const world = await createWorld({ projects: ['scratch', 'unplugged'] });
    world.driver.script(plainAnswer(ANSWER));
    rmSync(world.project('unplugged').cwd, { recursive: true });
    const reason = whyUnusable(world, 'unplugged');

    const task = await world.owner.dm('unplugged: please tidy the notes on the disk that is gone');
    const bracketed = await world.owner.dm('[unplugged] auto: please tidy the notes on that disk');
    const listed = await world.owner.dm('!projects');
    await world.catchUp();

    for (const sent of [task, bracketed]) {
      assert.deepEqual(
        said(world, sent),
        [notices.projectUnavailable('unplugged', reason)],
        world.transcript(sent),
      );
      assert.deepEqual(reactions(world, sent), []);
    }
    assert.deepEqual(
      said(world, listed),
      [
        projectsText({
          machine: world.config.machine.name,
          home: world.home,
          defaultAlias: 'scratch',
          projects: [
            { alias: 'scratch', cwd: world.project('scratch').cwd },
            { alias: 'unplugged', cwd: '', problem: reason },
          ],
        }),
      ],
      world.transcript(listed),
    );
    assert.deepEqual(world.sessions.list(), []);
    assert.deepEqual(world.driver.opened, []);

    // The project beside it is not affected.
    const other = await world.owner.dm(`scratch: ${PROMPT}`);
    await world.catchUp();
    assert.equal(at(world, other, -1).text, ANSWER, world.transcript(other));
  });

  it('Files are not read: beside words they are left out and the thread says so, and without words nothing is handed over.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const leftOut = notices.attachmentsIgnored();

    // A first message with files: the task begins with its words.
    const task = await world.owner.dm(PROMPT, { files: 2 });
    await world.catchUp();
    const sessionId = world.session(task).id;
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);
    assert.equal(times(world, task, leftOut), 1, world.transcript(task));
    assert.deepEqual(handed(world, sessionId), [PROMPT]);
    assert.equal(at(world, task, -1).text, echoed(PROMPT), world.transcript(task));

    // A reply with files: the same.
    const reply = await world.owner.reply(task, 'please sort the receipts as well', { files: 1 });
    await world.catchUp();
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.equal(times(world, task, leftOut), 2, world.transcript(task));
    assert.deepEqual(handed(world, sessionId), [PROMPT, reply.text]);

    // A reply of files alone: nothing for the agent, and no receipt.
    const bare = await world.owner.reply(task, '', { files: 3 });
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.attachmentsUnsupported(), world.transcript(task));
    assert.deepEqual(reactions(world, bare), []);
    assert.deepEqual(handed(world, sessionId), [PROMPT, reply.text]);
    assert.equal(times(world, task, leftOut), 2, world.transcript(task));
  });
});

// ----------------------------------------------------------------------------- replies

describe('Replies', SUITE, () => {
  it('A reply goes to the session of the thread it stands in, and to no other.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));

    const notes = await world.owner.dm(PROMPT);
    const drawer = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const [notesId, drawerId] = [world.session(notes).id, world.session(drawer).id];
    assert.notEqual(notesId, drawerId);

    const more = await world.owner.reply(drawer, 'please wipe the drawer as well');
    await world.catchUp();
    assert.deepEqual(handed(world, drawerId), [drawer.text, more.text]);
    assert.deepEqual(handed(world, notesId), [PROMPT]);
    assert.equal(at(world, drawer, -1).text, echoed(more.text), world.transcript(drawer));
    assert.equal(at(world, notes, -1).text, echoed(PROMPT), world.transcript(notes));

    const other = await world.owner.reply(notes, 'please sort the receipts as well');
    await world.catchUp();
    assert.deepEqual(handed(world, notesId), [PROMPT, other.text]);
    assert.deepEqual(handed(world, drawerId), [drawer.text, more.text]);
    assert.equal(at(world, notes, -1).text, echoed(other.text), world.transcript(notes));
  });

  it('A reply in a thread that has no session is told so and starts nothing, whatever it says.', async () => {
    const world = await createWorld({ version: VERSION });
    world.driver.script(plainAnswer(ANSWER));
    const told = notices.noSession();

    // Threads that hold no task: under a command, and under a message that was refused.
    const command = await world.owner.dm('!version');
    const refused = await world.owner.dm('[nowhere] please tidy the notes over there');
    await world.catchUp();

    for (const thread of [command, refused]) {
      const answered = said(world, thread).length;
      const replies = [
        await world.owner.reply(thread, 'please tidy the notes in this thread then'),
        await world.owner.reply(thread, 'auto: scratch: please tidy the notes in here'),
        await world.owner.reply(thread, '!status'),
      ];
      await world.catchUp();
      assert.deepEqual(said(world, thread).slice(answered), [told, told, told], world.transcript(thread));
      for (const reply of replies) assert.deepEqual(reactions(world, reply), [], reply.text);
    }
    assert.deepEqual(world.sessions.list(), []);
    assert.deepEqual(world.driver.opened, []);
  });
});

// ----------------------------------------------------------------------------- commands

describe('Commands', SUITE, () => {
  it('A command is answered in the thread it was typed in, at top level and beside a turn that is running, and reaches no agent.', async () => {
    const world = await createWorld({ projects: ['scratch', 'docs'], version: VERSION });
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(`scratch: ${PROMPT}`);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const calls = structuredClone(world.driver.session(sessionId).calls);

    const machine = world.config.machine.name;
    const help = helpText({ machine, agents: ['claude'], commands: AVAILABLE_COMMANDS });
    const version = versionText({ machine, version: VERSION });
    const projects = projectsText({
      machine,
      home: world.home,
      defaultAlias: 'scratch',
      projects: ['scratch', 'docs'].map((alias) => ({ alias, cwd: world.project(alias).cwd })),
    });
    // The one task of this machine, as it is when the command is answered.
    const status = (): string =>
      statusText({
        machine,
        home: world.home,
        version: VERSION,
        maxRunningTurns: world.limits.maxRunningTurns,
        sessions: [world.session(task)],
      });
    const unknown = (word: string): Card => notices.unknownCommand(word, AVAILABLE_COMMANDS);

    type Answer = Card | string | (() => string);
    /** What a command is answered with: the same wherever it is typed, or one answer for each place. */
    type Row = { typed: string; answer?: Answer; inThread?: Answer; atTop?: Answer };
    const rows: Row[] = [
      // What this version carries out without a session.
      { typed: '!help', answer: help },
      { typed: '!status', answer: status },
      { typed: '!projects', answer: projects },
      { typed: '!version', answer: version },
      // In Korean, in capitals, with the full-width mark, behind a mention and behind what cannot be seen.
      { typed: '!도움말', answer: help },
      { typed: '!상태', answer: status },
      { typed: '!VERSION', answer: version },
      { typed: '！version', answer: version },
      { typed: `${world.botMention} !version`, answer: version },
      { typed: `${world.botMention}, !version`, answer: version },
      { typed: '\u200B !version', answer: version },
      // The bot is addressed and nothing is asked of it: it shows that it listens.
      { typed: world.botMention, answer: help },
      // At top level also behind directives, where a prompt would stand: nothing is started for it.
      { typed: 'auto: !version', atTop: version },
      { typed: 'auto:!version', atTop: version },
      { typed: 'claude: [docs] !version', atTop: version },
      // A word that is no command, and whatever else begins with the mark.
      { typed: '!tidy the notes at once', answer: unknown('tidy') },
      { typed: '!!! the notes, at once', answer: unknown('!!') },
      { typed: '!', answer: unknown('') },
      // Commands this version knows and does not carry out yet.
      { typed: '!diff', answer: notices.commandUnavailable('diff') },
      { typed: '!sessions', answer: notices.commandUnavailable('sessions') },
      { typed: '!bind docs', answer: notices.commandUnavailable('bind') },
      { typed: '!unbind', answer: notices.commandUnavailable('unbind') },
      // Commands that take a fixed form, typed in another one.
      { typed: '!mode sideways', answer: notices.usage('!mode ask|auto') },
      { typed: '!mode auto ask', answer: notices.usage('!mode ask|auto') },
      { typed: '!new conversation please', answer: notices.usage('!new') },
      // Commands about one task: in its thread they concern it, elsewhere they need a thread.
      { typed: '!mode', inThread: notices.modeIs('ask'), atTop: notices.needsThread('!mode') },
      { typed: '!new', inThread: notices.busy(), atTop: notices.needsThread('!new') },
      { typed: '!mode auto', atTop: notices.needsThread('!mode') },
      { typed: '!자동', atTop: notices.needsThread('!mode') },
      { typed: '!ask', atTop: notices.needsThread('!mode') },
    ];

    for (const row of rows) {
      for (const where of ['top', 'thread'] as const) {
        const answer = (where === 'top' ? row.atTop : row.inThread) ?? row.answer;
        if (answer === undefined) continue;
        const before = said(world, task).length;
        const sent =
          where === 'top' ? await world.owner.dm(row.typed) : await world.owner.reply(task, row.typed);
        await world.catchUp();
        const expected = typeof answer === 'function' ? answer() : answer;
        const answered = where === 'top' ? said(world, sent) : said(world, task).slice(before);
        assert.deepEqual(answered, [expected], `${row.typed} (${where}):\n${world.transcript(sent)}`);
        // Wherever it was answered, the thread of the task heard of it only when it was typed there.
        if (where === 'top') assert.equal(said(world, task).length, before, row.typed);
      }
    }

    // Nothing of it reached the agent or began a task, and the turn was not disturbed.
    assert.deepEqual(world.driver.session(sessionId).calls, calls);
    assert.equal(world.driver.opened.length, 1);
    assert.equal(world.sessions.list().length, 1);
    assert.deepEqual([world.session(task).phase, world.session(task).mode], ['running', 'ask']);
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('`!status` lists what runs, what waits and what rests, and leaves out what has gone to sleep or cannot go on.', async () => {
    const world = await createWorld({ version: VERSION, limits: { maxRunningTurns: 2 } });
    const working = answersWhenReleased(ANSWER);
    world.driver.scriptNext(diesWith('The transcript of this conversation is gone for good.', false));
    world.driver.scriptNext(plainAnswer(ANSWER));
    world.driver.scriptNext(working.script);
    world.driver.scriptNext(oneApproval(editRequest(world.files.inside)));
    const listed = (...tasks: Sent[]): string =>
      statusText({
        machine: world.config.machine.name,
        home: world.home,
        version: VERSION,
        maxRunningTurns: 2,
        sessions: tasks.map((task) => world.session(task)),
      });
    const phases = (...tasks: Sent[]): string[] => tasks.map((task) => world.session(task).phase);

    // One task lost its conversation. One has had its answer and rests with its agent still
    // there. A third one works.
    const lost = await world.owner.dm('please tidy the attic');
    await world.catchUp();
    const rests = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const runs = await world.owner.dm('please tidy the drawer on the right');
    await world.catchUp();
    assert.deepEqual(phases(lost, rests, runs), ['failed', 'idle', 'running']);
    const first = await world.owner.dm('!status');
    await world.catchUp();
    // The task that was active last stands first.
    assert.deepEqual(said(world, first), [listed(runs, rests)], world.transcript(first));

    // Another task takes the place of the one at rest, whose agent goes; it then asks its owner
    // for a decision. One more finds no place and waits for one.
    const asks = await world.owner.dm('please write the notes of the week down');
    await world.catchUp();
    const queued = await world.owner.dm('please tidy the cupboard as well');
    await world.catchUp();
    assert.deepEqual(phases(lost, rests, runs, asks, queued), [
      'failed',
      'dormant',
      'running',
      'waiting_approval',
      'queued',
    ]);
    const second = await world.owner.reply(queued, '!status');
    await world.catchUp();
    assert.deepEqual(at(world, second, -1).text, listed(queued, asks, runs), world.transcript(second));
  });

  it('`!mode ask` and `!mode auto` switch the task of the thread they are typed in, in every spelling, and say so; `!mode` alone says which mode holds.', async () => {
    const world = await createWorld({ limits: { idleCloseSec: 30 } });
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    const other = await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const record = world.session(task);
    const agent = world.driver.session(record.id);
    // What the agent was told about the mode since it began its work.
    const opening = agent.calls.length;
    const modesTold = (): string[] =>
      agent.calls.slice(opening).flatMap((call) => (call.method === 'setMode' ? [call.mode] : []));

    /** Type `text` in the thread of the task; what the bridge says to it, and the mode that then holds. */
    const typed = async (text: string): Promise<{ answer: (Card | string)[]; mode: Mode; header?: Card }> => {
      const before = said(world, task).length;
      await world.owner.reply(task, text);
      await world.catchUp();
      const header = spoken(world, task, 0).card;
      return {
        answer: said(world, task).slice(before),
        mode: world.session(task).mode,
        ...(header === undefined ? {} : { header }),
      };
    };
    const switchedTo = (mode: Mode): unknown => ({
      answer: [notices.modeChanged(mode)],
      mode,
      header: header(world, record, mode),
    });
    const still = (mode: Mode, answer: Card): unknown => ({
      answer: [answer],
      mode,
      header: header(world, record, mode),
    });

    const spellings: [toAuto: string, toAsk: string][] = [
      ['!mode auto', '!mode ask'],
      ['!auto', '!ask'],
      ['!자동', '!승인'],
      ['!MODE AUTO', '!Mode Ask'],
      ['！mode auto', '！mode ask'],
    ];
    const told: Mode[] = [];
    for (const [toAuto, toAsk] of spellings) {
      assert.deepEqual(await typed(toAuto), switchedTo('auto'), toAuto);
      assert.deepEqual(await typed(toAsk), switchedTo('ask'), toAsk);
      told.push('auto', 'ask');
    }
    // The agent of the task was told each switch, and was handed none of the commands.
    assert.deepEqual(modesTold(), told);
    assert.deepEqual(handed(world, record.id), [PROMPT]);

    // Asked for the mode that holds, or for no mode at all, nothing is switched.
    assert.deepEqual(await typed('!mode ask'), still('ask', notices.modeIs('ask')));
    assert.deepEqual(await typed('!mode'), still('ask', notices.modeIs('ask')));
    assert.deepEqual(await typed('!mode auto'), switchedTo('auto'));
    assert.deepEqual(await typed('!자동'), still('auto', notices.modeIs('auto')));
    assert.deepEqual(await typed('!mode'), still('auto', notices.modeIs('auto')));
    // A word that names no mode, and more than one word, switch nothing and show how it is typed.
    assert.deepEqual(await typed('!mode automatic'), still('auto', notices.usage('!mode ask|auto')));
    assert.deepEqual(await typed('!mode ask now'), still('auto', notices.usage('!mode ask|auto')));
    assert.deepEqual(modesTold(), [...told, 'auto']);

    // The task beside it was not touched by any of it.
    assert.equal(world.session(other).mode, 'ask');
    assert.deepEqual(spoken(world, other, 0).card, header(world, world.session(other), 'ask'));

    // A task whose agent has gone is switched all the same, and its next agent begins in that mode.
    await world.advance(31_000);
    assert.equal(world.session(task).phase, 'dormant');
    assert.deepEqual(await typed('!mode ask'), switchedTo('ask'));
    assert.deepEqual(await typed('!mode auto'), switchedTo('auto'));
    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    await world.catchUp();
    const next = world.driver.session(record.id);
    assert.notEqual(next, agent);
    assert.deepEqual([next.spec.mode, next.mode], ['auto', 'auto']);
    assert.deepEqual(handed(world, record.id), [reply.text]);
  });

  it('`!stop` stops the task of its thread; at top level it stops the one task at work, asks which when there are several, and says so when there is none; `!stop all` stops them all.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 4 } });
    world.driver.script(runsUntilInterrupted('Tidying what the owner asked for'));
    const atWork = async (text: string): Promise<Sent> => {
      const task = await world.owner.dm(text);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running', world.transcript(task));
      return task;
    };
    /** What the agent of a task was asked to do with its turn, in order. */
    const asked = (task: Sent): string[] =>
      world.driver
        .session(world.session(task).id)
        .calls.map((call) => call.method)
        .filter((method) => method !== 'setMode');
    const working = ['send'];
    const stopped = [...working, 'interrupt', 'close'];
    /** The task was stopped for its owner: its turn was cut, its agent is gone, and its thread says so last. */
    const stoppedForOwner = (task: Sent): void => {
      const record = world.session(task);
      assert.equal(record.phase, 'dormant', world.transcript(task));
      assert.deepEqual(asked(task), stopped, world.transcript(task));
      assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', record.id, 0), world.transcript(task));
    };
    /** Type `text` at top level; what the bridge says under it. */
    const typed = async (text: string): Promise<(Card | string)[]> => {
      const sent = await world.owner.dm(text);
      await world.catchUp();
      return said(world, sent);
    };

    // No task at all.
    assert.deepEqual(await typed('!stop'), [notices.stoppedAll(0)]);
    assert.deepEqual(await typed('!stop all'), [notices.stoppedAll(0)]);

    // One task at work: `!stop` outside its thread means that one.
    const one = await atWork('please tidy the first drawer');
    assert.deepEqual(await typed('!stop'), [notices.stoppedAll(1)]);
    stoppedForOwner(one);
    // A task that was stopped is not at work.
    assert.deepEqual(await typed('!stop'), [notices.stoppedAll(0)]);

    // Two at work: the command names neither, and neither is stopped.
    const two = await atWork('please tidy the second drawer');
    const three = await atWork('please tidy the third drawer');
    assert.deepEqual(await typed('!stop'), [notices.severalBusy(2)]);
    // A word behind the command that is not `all` changes nothing about it.
    assert.deepEqual(await typed('!stop both of them'), [notices.severalBusy(2)]);
    assert.deepEqual([asked(two), asked(three)], [working, working]);

    // In the thread of one of them, in Korean: that one is stopped, and its thread says so itself.
    const heard = said(world, two).length;
    await world.owner.reply(two, '!중지');
    await world.catchUp();
    stoppedForOwner(two);
    assert.deepEqual(said(world, two).slice(heard), [stoppedCard('owner', world.session(two).id, 0)]);
    assert.deepEqual(asked(three), working);

    // `!stop all`, typed in the thread of one task, stops every task at work and says how many.
    const four = await atWork('please tidy the fourth drawer');
    const before = said(world, three).length;
    await world.owner.reply(three, '!stop all');
    await world.catchUp();
    stoppedForOwner(three);
    stoppedForOwner(four);
    assert.deepEqual(
      said(world, three).slice(before),
      [notices.stoppedAll(2), stoppedCard('owner', world.session(three).id, 0)],
      world.transcript(three),
    );

    // No command was ever handed to an agent as words.
    assert.deepEqual(
      world.driver.sessions.flatMap((session) => session.sends.map((sent) => sent.text)),
      [one.text, two.text, three.text, four.text],
    );
  });

  it('Beside a turn that is running, `!mode auto` reaches the agent as a switch that holds for what the turn asks next, and `!stop` cuts the turn; neither reaches it as words.', async () => {
    const world = await createWorld();
    const request = editRequest(world.files.inside);
    const written: PermissionRequest[] = [];
    // The first turn works until the scenario lets it go on, and then wants to write a file of the
    // project. Every later turn works until it is stopped.
    const goOn = Promise.withResolvers<void>();
    world.driver.script(
      eachSend(async (session, _message, index) => {
        if (index > 0) return interruptedTurn(session, 'Tidying the notes once more');
        await goOn.promise;
        await approvalTurn(session, request, (allowed) => written.push(allowed));
      }),
    );
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const record = world.session(task);
    const agent = world.driver.session(record.id);
    const opening = agent.calls.length;
    /** What the agent was asked to do since its first turn began. */
    const since = (): string[] =>
      agent.calls
        .slice(opening)
        .map((call) => (call.method === 'setMode' ? `setMode ${call.mode}` : call.method));
    assert.equal(record.phase, 'running');

    // The mode is switched while the turn works: the agent is told, and works on.
    const heard = said(world, task).length;
    await world.owner.reply(task, '!mode auto');
    await world.catchUp();
    assert.deepEqual(said(world, task).slice(heard), [notices.modeChanged('auto')], world.transcript(task));
    assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'auto'), world.transcript(task));
    assert.deepEqual(since(), ['setMode auto']);
    assert.equal(world.session(task).phase, 'running');

    // What the turn asks for after that is judged in the new mode: it runs without a question.
    goOn.resolve();
    await world.catchUp();
    assert.deepEqual(written, [request]);
    assert.equal(at(world, task, -1).text, `Done: ${request.summary}`, world.transcript(task));
    assert.equal(
      world.thread(task).some((seen) => actionIds(seen).includes(ACTIONS.approve)),
      false,
      world.transcript(task),
    );

    // The next turn is cut by `!stop`.
    const reply = await world.owner.reply(task, 'please tidy the notes once more');
    await world.catchUp();
    assert.equal(world.session(task).phase, 'running');
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', record.id, 0), world.transcript(task));
    assert.deepEqual(since(), ['setMode auto', 'send', 'interrupt', 'close']);
    assert.deepEqual(handed(world, record.id), [PROMPT, reply.text]);
  });

  it('`!stop` in the thread of a task that is at rest and holds nothing says that nothing is running, and changes nothing.', async () => {
    const world = await createWorld({ limits: { idleCloseSec: 30 } });
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;

    // At rest with its agent still there.
    assert.equal(world.session(task).phase, 'idle');
    const first = world.driver.session(sessionId);
    const calls = structuredClone(first.calls);
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.nothingRunning(), world.transcript(task));
    assert.deepEqual(first.calls, calls);
    assert.equal(world.session(task).phase, 'idle');

    // At rest with its agent gone.
    await world.advance(31_000);
    assert.equal(world.session(task).phase, 'dormant');
    const heard = said(world, task).length;
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(said(world, task).slice(heard), [notices.nothingRunning()], world.transcript(task));

    // The conversation goes on where it was.
    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    await world.catchUp();
    assert.equal(world.driver.session(sessionId).spec.resume, first.agentSessionId);
    assert.equal(at(world, task, -1).text, echoed(reply.text), world.transcript(task));
  });

  it('`!stop` for a task at rest that holds messages it has not carried out takes them back and says how many.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const failure = 'The agent of this scenario cannot be started right now.';
    world.driver.failNextOpen(new Error(failure));
    const open = world.driver.holdNextOpen();

    // The agent of a new task does not come up: the task rests with the two messages it was sent.
    const task = await world.owner.dm(PROMPT);
    await world.owner.reply(task, 'please sort the receipts as well');
    open();
    await world.catchUp();
    const sessionId = world.session(task).id;
    assert.equal(world.session(task).phase, 'dormant');
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(openFailedCard(agentFailures.open('driver'), sessionId, 2), IDS.owner),
      world.transcript(task),
    );

    // The owner gives it up.
    const heard = said(world, task).length;
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(said(world, task).slice(heard), [notices.waitingDropped(2)], world.transcript(task));

    // What was taken back stays back: the next message is all the agent is handed.
    const next = await world.owner.reply(task, 'please tidy the drawer instead');
    await world.catchUp();
    assert.deepEqual(handed(world, sessionId), [next.text]);
    assert.equal(at(world, task, -1).text, echoed(next.text), world.transcript(task));
  });

  it('A `!stop` that the bridge could not answer before it went away is answered by the next start: the turn was cut, and the task can be continued.', async () => {
    // The agent takes its time to go once its turn was cut.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.script(runsUntilInterrupted('Tidying the notes of the project'));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const first = world.driver.session(sessionId);

    // The turn is cut at once. That the task has stopped is said when the agent is gone, and
    // the bridge dies before that.
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(world.pending(), [`the end of ${sessionId} is held (holdEnd)`]);
    assert.equal(first.turnRunning, false);
    const heard = said(world, task).length;
    await world.crash();

    await world.start();
    await world.catchUp();
    assert.deepEqual(
      said(world, task).slice(heard),
      [withMention(restartCard(sessionId, { cut: true, undelivered: 0 }), IDS.owner)],
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'dormant');

    // The way on that the notice offers is open.
    await world.owner.click(at(world, task, -1), ACTIONS.resume);
    await world.catchUp();
    const second = world.driver.session(sessionId);
    assert.notEqual(second, first);
    assert.equal(second.spec.resume, first.agentSessionId);
    assert.deepEqual(handed(world, sessionId), [CONTINUE_TEXT]);
  });

  it('`!new` makes the task forget its conversation: the next message starts a new one.', async () => {
    const world = await createWorld({ limits: { idleCloseSec: 30 } });
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const first = world.driver.session(sessionId);
    const typed = async (text: string): Promise<(Card | string)[]> => {
      const before = said(world, task).length;
      await world.owner.reply(task, text);
      await world.catchUp();
      return said(world, task).slice(before);
    };

    // Without the command a task goes on in its conversation, also after its agent has gone.
    await world.advance(31_000);
    assert.equal(world.session(task).phase, 'dormant');
    await typed('please sort the receipts as well');
    const second = world.driver.session(sessionId);
    assert.notEqual(second, first);
    assert.equal(second.spec.resume, first.agentSessionId);

    // Typed with anything behind it, the command drops nothing and shows how it is typed.
    assert.deepEqual(await typed('!new drawer'), [notices.usage('!new')]);
    assert.equal(world.session(task).agentSessionId, first.agentSessionId);
    assert.equal(second.closed, false);

    // Typed alone: the agent that holds the conversation is closed, and the thread says what follows.
    assert.deepEqual(await typed('!new'), [notices.freshStart()]);
    assert.equal(second.closed, true);

    // The next message goes to an agent that continues nothing.
    const answer = await typed('please tidy the drawer on the left');
    const third = world.driver.session(sessionId);
    assert.notEqual(third, second);
    assert.equal(third.spec.resume, undefined);
    assert.notEqual(third.agentSessionId, first.agentSessionId);
    assert.deepEqual(
      third.sends.map((sent) => sent.text),
      ['please tidy the drawer on the left'],
    );
    assert.equal(answer.at(-1), echoed('please tidy the drawer on the left'), world.transcript(task));
    // From there the task goes on in the new conversation.
    assert.equal(world.session(task).agentSessionId, third.agentSessionId);

    // No agent was ever handed the command.
    const everything = world.driver.sessions.flatMap((session) => session.sends.map((sent) => sent.text));
    assert.deepEqual(
      everything.filter((text) => text.includes('!new')),
      [],
    );
  });

  it('When the conversation of a task is lost, `!new` starts a new one with the messages the task was sent meanwhile.', async () => {
    const world = await createWorld();
    world.driver.scriptNext(diesWith('The transcript of this conversation is gone for good.', false));
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const sessionId = world.session(task).id;
    const first = world.driver.session(sessionId);
    assert.equal(world.session(task).phase, 'failed', world.transcript(task));

    // A reply cannot go on in that conversation: it is kept, and the thread says how to go on.
    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    await world.catchUp();
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.deepEqual(at(world, task, -1).card, notices.cannotContinue(sessionId, 1), world.transcript(task));
    assert.equal(world.driver.opened.length, 1);

    // The command opens an agent that continues nothing, and hands it what was kept.
    await world.owner.reply(task, '!new');
    await world.catchUp();
    const second = world.driver.session(sessionId);
    assert.notEqual(second, first);
    assert.equal(second.spec.resume, undefined);
    assert.deepEqual(handed(world, sessionId), [reply.text]);
    assert.equal(at(world, task, -1).text, echoed(reply.text), world.transcript(task));
  });
});

// ----------------------------------------------------------------------------- edits and deletions

describe('Edits and deletions', SUITE, () => {
  it('An edit or a deletion of a message whose turn is running or over changes nothing.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const reply = await world.owner.reply(task, 'please sort the receipts as well');
    await world.catchUp();
    const sessionId = world.session(task).id;
    assert.deepEqual(handed(world, sessionId), [PROMPT, reply.text]);

    const state = (): unknown => ({ traces: traces(world), said: said(world, task) });
    let before = state();
    const unchanged = async (what: string): Promise<void> => {
      await arrived(world);
      assert.deepEqual(state(), before, `${what} changed something`);
    };

    // While the turn runs that the two messages belong to.
    await world.owner.edit(task, 'please tidy the notes of another project altogether');
    await unchanged('an edit of the first message, in its turn,');
    await world.owner.edit(reply, 'please sort the invoices instead');
    await unchanged('an edit of the reply, in its turn,');
    await world.owner.delete(reply);
    await unchanged('the deletion of the reply, in its turn,');
    assert.equal(world.session(task).phase, 'running');

    // And when it is over.
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
    before = state();
    await world.owner.edit(task, 'auto: please tidy the notes of a third project');
    await unchanged('an edit of the first message, after its turn,');
    assert.equal(world.session(task).mode, 'ask');
  });

  it('A message that still waits is taken back when the owner edits or deletes it, and the thread says so.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const blocker = answersWhenReleased(ANSWER);
    world.driver.scriptNext(blocker.script);
    world.driver.script(plainAnswer((message) => echoed(message.text)));

    // The one place of the machine is taken, so the next task waits, with everything it is sent.
    await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const task = await world.owner.dm(PROMPT);
    const second = await world.owner.reply(task, 'and please sort the receipts as well');
    const third = await world.owner.reply(task, 'and please water the plants as well');
    const fourth = await world.owner.reply(task, 'and please air the room as well');
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued');

    const heard = said(world, task).length;
    const edit = await world.owner.edit(second, 'and please sort the invoices instead');
    const deletion = await world.owner.delete(third);
    await world.catchUp();
    assert.deepEqual(
      said(world, task).slice(heard),
      [notices.retracted(), notices.retracted()],
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'queued');

    // The chat service tells of both once more: nothing is left to take back, and nothing is said.
    await world.redeliver(edit);
    await world.redeliver(deletion);
    // And it reports an edit of the last reply that changes none of its words, as it does when it
    // adds the preview of a link: that reply goes on waiting.
    await world.owner.edit(fourth, fourth.text);
    await world.catchUp();
    assert.equal(said(world, task).length, heard + 2, world.transcript(task));

    // The place comes free. The task runs with what is left: nothing of what was taken back, and
    // not the new words of the message that was edited either.
    blocker.release();
    await world.catchUp();
    assert.deepEqual(handed(world, world.session(task).id), [PROMPT, fourth.text]);
    const answer = at(world, task, -1).text;
    for (const kept of [PROMPT, fourth.text]) {
      assert.ok(answer.includes(echoed(kept)), world.transcript(task));
    }
    for (const gone of ['receipts', 'invoices', 'plants']) {
      assert.equal(answer.includes(gone), false, world.transcript(task));
    }
  });

  it('Taking back the message a task began with takes the start of the task back: what waited with it goes too, the task gives up its place, and its mode is ask again.', async () => {
    const world = await createWorld({ projects: ['scratch', 'docs'], limits: { maxRunningTurns: 1 } });
    const blocker = answersWhenReleased(ANSWER);
    world.driver.scriptNext(blocker.script);
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    await world.owner.dm('scratch: please tidy the drawer on the left');
    await world.catchUp();

    // A task that is to run in automatic mode waits for a place, and a reply waits with it.
    const task = await world.owner.dm(`auto: scratch: ${PROMPT}`);
    await world.owner.reply(task, 'and please sort the receipts as well');
    await world.catchUp();
    const record = world.session(task);
    assert.deepEqual([record.phase, record.mode, record.project], ['queued', 'auto', 'scratch']);
    assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'auto'), world.transcript(task));

    // The owner wants it done elsewhere, and says so by changing the first message.
    await world.owner.edit(task, `auto: docs: ${PROMPT}`);
    await world.catchUp();
    const after = world.session(task);
    assert.deepEqual([after.phase, after.mode, after.project], ['dormant', 'ask', 'scratch']);
    assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'ask'), world.transcript(task));
    assert.deepEqual(spoken(world, task, 1).card, endedActivity('cancelled'), world.transcript(task));
    assert.deepEqual(at(world, task, -1).card, notices.retracted(1), world.transcript(task));

    // Nothing of it runs when the place comes free.
    blocker.release();
    await world.catchUp();
    assert.equal(world.driver.opened.length, 1);
    assert.deepEqual(at(world, task, -1).card, notices.retracted(1), world.transcript(task));

    // A later reply starts a conversation where the task was begun, with that reply alone, in ask.
    const reply = await world.owner.reply(task, 'please tidy the notes after all');
    await world.catchUp();
    const agent = world.driver.session(record.id);
    assert.deepEqual(
      { handed: handed(world, record.id), mode: agent.mode, cwd: agent.spec.fence.cwd },
      { handed: [reply.text], mode: 'ask', cwd: world.project('scratch').cwd },
    );
    assert.equal(at(world, task, -1).text, echoed(reply.text), world.transcript(task));
  });

  it('An edit of the message a task began with takes the task back only when the message then asks for something else.', async () => {
    const world = await createWorld({
      projects: ['scratch', 'docs', 'unplugged'],
      limits: { maxRunningTurns: 1 },
    });
    rmSync(world.project('unplugged').cwd, { recursive: true });
    const blocker = answersWhenReleased(ANSWER);
    world.driver.scriptNext(blocker.script);
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    await world.owner.dm('scratch: please tidy the drawer on the left');
    await world.catchUp();

    /** How the first message reads after the edit, and whether it then still asks for the same. */
    type Row = { edited: (prompt: string) => string; same: boolean; switched?: boolean };
    const rows: Row[] = [
      // The chat service reports an edit when it adds the preview of a link: nothing was changed.
      // The message names no project, and still asks for the one the owner chose for it.
      { edited: (prompt) => prompt, same: true },
      // What the task runs with, spelled out: the default agent and mode, and the chosen project.
      { edited: (prompt) => `ask: ${prompt}`, same: true },
      { edited: (prompt) => `claude: scratch: ${prompt}`, same: true },
      { edited: (prompt) => `[Scratch]  ${prompt}  `, same: true },
      // The owner switched the mode with the button meanwhile: the message did not change for that.
      { edited: (prompt) => prompt, same: true, switched: true },
      { edited: (prompt) => `ask: ${prompt}`, same: true, switched: true },
      // Other words, another mode, another project.
      { edited: (prompt) => `${prompt}, and quickly`, same: false },
      { edited: (prompt) => `auto: ${prompt}`, same: false },
      { edited: (prompt) => `docs: ${prompt}`, same: false },
      // What would not start a task at all.
      { edited: (prompt) => `codex: ${prompt}`, same: false },
      { edited: (prompt) => `unplugged: ${prompt}`, same: false },
      { edited: (prompt) => `[nowhere] ${prompt}`, same: false },
      { edited: () => '!status', same: false },
      { edited: () => 'ask:', same: false },
    ];

    const tasks: { row: Row; task: Sent; prompt: string; sessionId: string }[] = [];
    for (const [index, row] of rows.entries()) {
      const prompt = `please tidy shelf number ${index + 1} of the cupboard`;
      const task = await world.owner.dm(prompt);
      await world.catchUp();
      // The machine has several projects: the task begins when the owner has chosen the default
      // one on the card, and the line that says so stands in front of its header.
      await world.owner.click(spoken(world, task, 0), `${ACTIONS.chooseProject}.0`);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, projectChoiceEnded('chosen', 'scratch'));
      if (row.switched === true) {
        await world.owner.click(spoken(world, task, 1), ACTIONS.setAuto);
        await world.catchUp();
      }
      const waiting = world.session(task);
      assert.equal(waiting.phase, 'queued', world.transcript(task));
      // The header of a task that waits shows the mode that holds for it, too.
      assert.deepEqual(
        spoken(world, task, 1).card,
        header(world, waiting, row.switched === true ? 'auto' : 'ask'),
        world.transcript(task),
      );

      const heard = said(world, task).length;
      const edited = row.edited(prompt);
      await world.owner.edit(task, edited);
      await world.catchUp();
      const record = world.session(task);
      if (row.same) {
        assert.deepEqual(said(world, task).slice(heard), [], `${edited}:\n${world.transcript(task)}`);
        assert.deepEqual(record, waiting, edited);
      } else {
        assert.deepEqual(
          said(world, task).slice(heard),
          [notices.retracted()],
          `${edited}:\n${world.transcript(task)}`,
        );
        assert.deepEqual([record.phase, record.waiting], ['dormant', []], edited);
      }
      tasks.push({ row, task, prompt, sessionId: record.id });
    }

    // The place comes free: every task that was not taken back has its turn, with the words it
    // was begun with, and no other is started.
    blocker.release();
    await world.catchUp();
    for (const { row, task, prompt, sessionId } of tasks) {
      const opened = world.driver.opened.filter((spec) => spec.sessionId === sessionId);
      const edited = row.edited(prompt);
      if (row.same) {
        assert.deepEqual(handed(world, sessionId), [prompt], edited);
        assert.equal(opened[0]?.mode, row.switched === true ? 'auto' : 'ask', edited);
        assert.equal(at(world, task, -1).text, echoed(prompt), world.transcript(task));
      } else {
        assert.deepEqual(opened, [], edited);
      }
    }
  });

  it("An edit or a deletion that is not the owner's takes nothing back.", async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const blocker = answersWhenReleased(ANSWER);
    world.driver.scriptNext(blocker.script);
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    await world.owner.dm('please tidy the drawer on the left');
    await world.catchUp();
    const task = await world.owner.dm(PROMPT);
    const waiting = await world.owner.reply(task, 'and please sort the receipts as well');
    await world.catchUp();
    assert.deepEqual(
      world.session(task).waiting.map((message) => message.text),
      [PROMPT, waiting.text],
    );

    const state = (): unknown => ({ traces: traces(world), said: said(world, task) });
    const before = state();
    const unchanged = async (what: string): Promise<void> => {
      await arrived(world);
      assert.deepEqual(state(), before, `${what} was acted on`);
    };

    // A stranger writes into the thread, and changes and removes what they wrote.
    const intruding = await world.stranger.reply(task, 'please tidy what a stranger wants tidied');
    await unchanged('the reply of a stranger');
    await world.stranger.edit(intruding, 'please tidy what a stranger wants tidied, at once');
    await unchanged('the edit of a stranger');
    await world.stranger.delete(intruding);
    await unchanged('the deletion of a stranger');

    // Events that name the message of the owner that waits, and not the owner as its author:
    // another user, the owner's id in another workspace, an app, nobody.
    const deleted: InboundMessage = {
      ...waiting.event,
      subtype: 'message_deleted',
      text: '',
      mentions: [],
      hasFiles: false,
    };
    const changed: InboundMessage = {
      ...waiting.event,
      subtype: 'message_changed',
      text: 'and please sort something else entirely',
    };
    for (const event of [deleted, changed]) {
      const { userId: _author, ...unsigned } = event;
      const forged: [string, InboundMessage][] = [
        ['another user', { ...event, userId: IDS.stranger }],
        ['another workspace', { ...event, teamId: IDS.otherTeam }],
        ['an app', { ...event, botId: IDS.otherBot }],
        ['nobody', unsigned],
      ];
      for (const [who, inbound] of forged) {
        assert.equal(await world.deliver(inbound), true);
        await unchanged(`${event.subtype} by ${who}`);
      }
    }

    // The owner's own deletion of that message is carried out.
    await world.owner.delete(waiting);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.retracted(), world.transcript(task));
    blocker.release();
    await world.catchUp();
    assert.deepEqual(handed(world, world.session(task).id), [PROMPT]);
  });
});

// ----------------------------------------------------------------------------- the mode

describe('The mode', SUITE, () => {
  it('Switching by command and by the button of the control card ends the same: the card shows the mode that holds, and the agent may do what that mode allows.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 4 } });
    const request = editRequest(world.files.inside);
    const written: PermissionRequest[] = [];
    // The first turn of a task answers; every later one wants to write a file of the project.
    world.driver.script(
      eachSend(async (session, _message, index) => {
        if (index === 0) await answerTurn(session, ANSWER);
        else await approvalTurn(session, request, (allowed) => written.push(allowed));
      }),
    );
    const asksForApproval = (seen: Seen): boolean =>
      seen.buttons.some((button) => button.actionId === ACTIONS.approve);

    type Way = {
      name: string;
      to(task: Sent, mode: Mode): Promise<Sent | Clicked>;
      /** What the bridge says in the thread about a switch to `mode`. */
      says(mode: Mode): Card[];
    };
    const ways: Way[] = [
      {
        name: 'the command',
        to: (task, mode) => world.owner.reply(task, `!mode ${mode}`),
        says: (mode) => [notices.modeChanged(mode)],
      },
      {
        name: 'the button',
        to: (task, mode) =>
          world.owner.click(spoken(world, task, 0), mode === 'auto' ? ACTIONS.setAuto : ACTIONS.setAsk),
        says: () => [],
      },
    ];

    const ends: unknown[] = [];
    for (const way of ways) {
      written.length = 0;
      const task = await world.owner.dm(`please keep the notes of this week, switched by ${way.name}`);
      await world.catchUp();
      const record = world.session(task);
      const agent = world.driver.session(record.id);
      const opening = agent.calls.length;
      assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'ask'), world.transcript(task));

      // To automatic: the header says so, and the edit inside the project runs without a question.
      let heard = said(world, task).length;
      await way.to(task, 'auto');
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), way.says('auto'), world.transcript(task));
      assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'auto'), world.transcript(task));
      await world.owner.reply(task, 'please write the notes of monday down');
      await world.catchUp();
      assert.deepEqual(written, [request], world.transcript(task));
      assert.equal(world.thread(task).some(asksForApproval), false, world.transcript(task));

      // Back to ask: the header says so, and the same edit waits for the owner.
      heard = said(world, task).length;
      await way.to(task, 'ask');
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), way.says('ask'), world.transcript(task));
      assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'ask'), world.transcript(task));
      await world.owner.reply(task, 'please write the notes of tuesday down');
      await world.catchUp();
      assert.deepEqual(written, [request], world.transcript(task));
      assert.equal(asksForApproval(at(world, task, -1)), true, world.transcript(task));
      assert.equal(world.session(task).phase, 'waiting_approval');

      // To automatic once more, while that request waits: it needs no answer of the owner any more.
      heard = said(world, task).length;
      await way.to(task, 'auto');
      await world.catchUp();
      assert.deepEqual(written, [request, request], world.transcript(task));
      assert.equal(world.thread(task).some(asksForApproval), false, world.transcript(task));
      assert.deepEqual(spoken(world, task, 0).card, header(world, record, 'auto'), world.transcript(task));
      assert.equal(at(world, task, -1).text, `Done: ${request.summary}`, world.transcript(task));

      // What became of it: the mode of the task, what its agent was told about the mode since its
      // first turn, what became of the two things it asked for, and what the thread heard at last.
      ends.push({
        mode: world.session(task).mode,
        told: agent.calls.slice(opening).flatMap((call) => (call.method === 'setMode' ? [call.mode] : [])),
        decided: agent.decisions.map((decision) => decision.outcome),
        announced: times(world, task, notices.modeChanged('auto')) > 0,
      });
    }
    assert.deepEqual(ends, [
      { mode: 'auto', told: ['auto', 'ask', 'auto'], decided: ['allowed', 'allowed'], announced: true },
      { mode: 'auto', told: ['auto', 'ask', 'auto'], decided: ['allowed', 'allowed'], announced: false },
    ]);
  });

  it('A task starts in automatic mode only when its first message says so with the directive `auto:`.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 32 } });
    world.driver.script(plainAnswer(ANSWER));
    const work = 'tidy the notes without asking me';

    /**
     * Begin a task with `typed`: the mode it starts in, the mode its agent is opened in, and what
     * the agent is handed. The header of its thread shows the mode of the task.
     */
    const begun = async (typed: string): Promise<{ mode: Mode; opened: Mode; prompt?: string }> => {
      const task = await world.owner.dm(typed);
      await world.catchUp();
      const record = world.session(task);
      const agent = world.driver.session(record.id);
      const [prompt] = handed(world, record.id);
      assert.deepEqual(spoken(world, task, 0).card, header(world, record, record.mode), typed);
      return { mode: record.mode, opened: agent.spec.mode, ...(prompt === undefined ? {} : { prompt }) };
    };

    // The directive, in any case, with either colon, alone on its line or among other directives.
    const automatic = [
      `auto: ${work}`,
      `Auto: ${work}`,
      `auto： ${work}`,
      `auto:\n${work}`,
      `claude:auto: ${work}`,
      `auto:[scratch] ${work}`,
    ];
    for (const typed of automatic) {
      assert.deepEqual(await begun(typed), { mode: 'auto', opened: 'auto', prompt: work }, typed);
    }

    // The word where it is no directive: the task asks, and the word is part of what the agent reads.
    const prose = [
      `auto ${work}`,
      `auto : ${work}`,
      `auto:${work}`,
      `auto：${work}`,
      `auto:\u200B ${work}`,
      `auto:complete the form and ${work}`,
      `auto:claude:${work}`,
      `automatic: ${work}`,
      `"auto: ${work}"`,
      `note: auto: ${work}`,
      `please ${work}, in auto: mode`,
    ];
    for (const typed of prose) {
      assert.deepEqual(await begun(typed), { mode: 'ask', opened: 'ask', prompt: typed }, typed);
    }

    // What begins no task at all: the command of that name, and a project of that name.
    const before = world.sessions.list().length;
    for (const typed of ['!auto', `!auto ${work}`, `[auto] ${work}`]) {
      const sent = await world.owner.dm(typed);
      await world.catchUp();
      assert.equal(world.sessions.find(sent.thread), undefined, typed);
    }
    assert.equal(world.sessions.list().length, before);

    // In a reply the directive is words like any others: it switches nothing, and the agent reads it.
    const asking = await world.owner.dm(`please ${work}, for once`);
    await world.catchUp();
    const reply = await world.owner.reply(asking, `auto: ${work}`);
    await world.catchUp();
    const record = world.session(asking);
    assert.equal(record.mode, 'ask');
    assert.deepEqual(spoken(world, asking, 0).card, header(world, record, 'ask'), world.transcript(asking));
    assert.deepEqual(handed(world, record.id), [asking.text, reply.text]);
    assert.equal(world.driver.session(record.id).mode, 'ask');
  });
});

// ----------------------------------------------------------------------------- what is addressed to the bot

describe('In a channel', SUITE, () => {
  it('The bot acts on a message of its owner only when it is the one addressed, or when nobody is addressed in the thread of its own task.', async () => {
    const world = await createWorld({ projects: ['scratch', 'docs'], version: VERSION });
    world.driver.script(plainAnswer((message) => echoed(message.text)));
    const bot = world.botMention;
    const colleague = `<@${IDS.stranger}>`;
    const version = versionText({ machine: world.config.machine.name, version: VERSION });
    /** What the owner writes here is not for this bot: no receipt, no answer, nothing stored, nothing for an agent. */
    const passedOver = async (write: () => Promise<Sent>): Promise<Sent> => {
      const before = traces(world);
      const sent = await write();
      await arrived(world);
      assert.deepEqual(traces(world), before, `"${sent.text}" was acted on`);
      assert.deepEqual(reactions(world, sent), [], sent.text);
      return sent;
    };

    // At top level: not addressed, and addressed to somebody else first.
    const unaddressed = await passedOver(() => world.owner.post(IDS.channel, `[docs] ${PROMPT}`));
    await passedOver(() => world.owner.post(IDS.channel, '!version'));
    await passedOver(() => world.owner.post(IDS.channel, `${colleague} ${bot} [docs] ${PROMPT}`));

    // Addressed, with a command: answered. Addressed, without a project: told what is missing.
    const command = await world.owner.post(IDS.channel, `${bot} !version`);
    const nowhere = await world.owner.post(IDS.channel, `${bot} ${PROMPT}`);
    await world.catchUp();
    assert.deepEqual(said(world, command), [version], world.transcript(command));
    assert.deepEqual(
      said(world, nowhere),
      [notices.needsBinding(['scratch', 'docs'])],
      world.transcript(nowhere),
    );
    assert.deepEqual(reactions(world, nowhere), []);
    assert.deepEqual(world.sessions.list(), []);

    // Addressed, with a project: a task, whose agent reads neither the mention nor the directive.
    const task = await world.owner.post(IDS.channel, `${bot}, docs: ${PROMPT}`);
    await world.catchUp();
    const record = world.session(task);
    assert.deepEqual([record.project, record.cwd], ['docs', world.project('docs').cwd]);
    assert.deepEqual(handed(world, record.id), [PROMPT]);
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);

    // In the thread of that task: a reply to nobody and a reply to the bot go to the agent ...
    const plain = await world.owner.reply(task, 'please sort the receipts as well');
    const addressed = await world.owner.reply(task, `${bot} please water the plants as well`);
    await world.catchUp();
    assert.deepEqual(handed(world, record.id), [PROMPT, plain.text, 'please water the plants as well']);
    assert.deepEqual(
      [reactions(world, plain), reactions(world, addressed)],
      [[RECEIPT_EMOJI], [RECEIPT_EMOJI]],
    );
    // ... a command is answered there ...
    const heard = said(world, task).length;
    await world.owner.reply(task, '!version');
    await world.catchUp();
    assert.deepEqual(said(world, task).slice(heard), [version], world.transcript(task));
    // ... and what the owner says to a colleague is none of the bot's business.
    await passedOver(() => world.owner.reply(task, `${colleague} what do you make of these notes`));
    await passedOver(() => world.owner.reply(task, `${colleague} ${bot} !stop`));

    // In a thread that holds no task of this machine: silence, unless the bot is addressed.
    await passedOver(() => world.owner.reply(unaddressed, 'please tidy these notes as well'));
    await passedOver(() => world.owner.reply(unaddressed, '!version'));
    const asked = await world.owner.reply(unaddressed, `${bot} please tidy these notes as well`);
    await world.catchUp();
    assert.deepEqual(
      said(world, unaddressed),
      [notices.foreignThread(world.config.machine.name)],
      world.transcript(unaddressed),
    );
    assert.deepEqual(reactions(world, asked), []);
    assert.equal(world.sessions.list().length, 1);
    assert.equal(world.driver.opened.length, 1);
  });
});
