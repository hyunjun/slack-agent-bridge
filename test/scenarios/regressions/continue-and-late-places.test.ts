/**
 * The message of the continue button, and the place of a message that is posted while the bridge
 * goes down.
 *
 * The continue button makes a message of the bridge's own: it asks an agent to go on with its
 * conversation and says nothing of the task. The promise behind the first half of this file: that
 * message goes where its conversation goes, so no agent that begins a new conversation is ever
 * handed it, and no number the owner is told counts it as a message of theirs.
 *
 * The promise behind the second half: a message of a task that leaves while the bridge is being
 * stopped is recorded like any other. The card of a request that the stop cancelled says so and
 * offers no button, the message of a turn that was cut is ended by the next start, and the
 * header of a task is the one its mode button draws again.
 *
 * Three more promises hold across the end of an agent and of the bridge. Start afresh is the
 * owner's word to go on: pressed while an agent that died is still going away, it begins the new
 * conversation with what waits as soon as that agent is gone; a bridge that is being stopped
 * begins nothing, and the thread then says what waits. The header of a task shows the mode the
 * task has: a switch is drawn on it also when the bridge dies or is stopped before the redraw
 * has left, and a header that shows another mode is put right by the click on it and by the
 * command. And a stop of the owner that took a message back is answered, also when the bridge
 * is stopped before the agent has ended.
 *
 * Each scenario plays one of them against the whole runtime (`harness.ts`), the way the owner
 * meets it, and reads the thread afterwards.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { RECEIPT_EMOJI } from '../../../src/core/bridge.ts';
import {
  ACTIONS,
  approvalResolved,
  controlCard,
  diedCard,
  endedActivity,
  notices,
  restartCard,
  stoppedCard,
  withMention,
} from '../../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../../src/core/session.ts';
import type { Card, MessageRef, Mode } from '../../../src/core/types.ts';
import { ChatError } from '../../../src/ports.ts';
import {
  eachSend,
  ignoresInterrupt,
  oneApproval,
  plainAnswer,
  runsUntilInterrupted,
  type Script,
  type ScriptedSession,
  type SentMessage,
} from '../../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  diesWith,
  editRequest,
  endScenario,
  failsWith,
  IDS,
  type Place,
  SEND_INTERVAL_MS,
  type Seen,
  type Sent,
  SHUTDOWN_AGENTS_MS,
  SHUTDOWN_SEND_MS,
  type World,
} from '../harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 20_000 };

const MIN = 60_000;

const PROMPT = 'please sort the reading list of this project by author';
const OTHER_PROMPT = 'please count the books on the shelf by the window';
const STEP = 'Sorts the entries of the reading list one by one';
const OUTAGE = 'The model service answered with an internal error.';
const DEATH = 'The agent process lost the transcript of its conversation.';

afterEach(endScenario);

// ----------------------------------------------------------------------------- what the owner sees

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/** The cards the bridge has put into a thread, in order. */
function cards(world: World, place: Place): (Card | undefined)[] {
  return world
    .thread(place)
    .filter((seen) => seen.by === 'bridge')
    .map((seen) => seen.card);
}

/** The message of a thread that stands at `ref`, as the thread shows it now. */
function standingAt(world: World, place: Place, ref: MessageRef | undefined): Seen {
  const seen = world.thread(place).find((each) => ref !== undefined && each.ref?.ts === ref.ts);
  assert.ok(seen, `the message is not in its thread:\n${world.transcript(place)}`);
  return seen;
}

/** The action id of every button a message shows. */
function actionIds(seen: Seen): string[] {
  return seen.buttons.map((button) => button.actionId);
}

/** The header of the task in a thread as it has to read while the task is in `mode`. */
function header(world: World, place: Place, mode: Mode): Card {
  const record = world.session(place);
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

// ----------------------------------------------------------------------------- what agents do

/** The agent of the task in a thread, as the fake driver holds it. */
function agentOf(world: World, place: Place): ScriptedSession {
  return world.driver.session(world.session(place).id);
}

/** The text of every message the agent of a task was handed, in order, since it was last opened. */
function handed(world: World, place: Place): string[] {
  return agentOf(world, place).sends.map((sent) => sent.text);
}

/**
 * What every agent that was opened with no conversation to resume was handed first. Such an
 * agent knows nothing but what that message says.
 */
function begunWith(world: World): string[] {
  return world.driver.sessions
    .filter((session) => session.spec.resume === undefined)
    .flatMap((session) => session.sends.slice(0, 1).map((sent) => sent.text));
}

/** Every message is answered with what it said: what reached the agent can be read off the thread. */
function echo(message: Pick<SentMessage, 'text'>): string {
  return `The agent was told: ${message.text}`;
}

/**
 * An agent whose first turn fails for the model service, and whose second turn dies: in a way
 * that no agent can resume, unless `resumable` says that one can.
 */
function failsThenDies(resumable = false): Script {
  return eachSend(async (session, _message, index) => {
    session.emit({ type: 'turn_start' });
    if (index > 0) {
      session.die(DEATH, resumable);
      return;
    }
    session.emit({ type: 'turn_end', outcome: 'failed', error: { class: 'server', message: OUTAGE } });
  });
}

// ----------------------------------------------------------------------------- faults the fakes have no switch for

/**
 * An outage of the chat service for everybody: until `end()` every call of the bridge fails as
 * `unavailable`, as a call that never reached the service. Each failure goes through the fake's
 * own `failNext`, at the moment of the call it is for, so none is left over when the outage ends.
 */
function chatOutage(world: World): { end(): void } {
  const { chat } = world;
  const down = (): ChatError => new ChatError('unavailable', 'the chat service is down for everybody');
  const working = {
    post: chat.post.bind(chat),
    update: chat.update.bind(chat),
    react: chat.react.bind(chat),
    upload: chat.upload.bind(chat),
  };
  chat.post = (to, message) => {
    chat.failNext('post', down());
    return working.post(to, message);
  };
  chat.update = (ref, message) => {
    chat.failNext('update', down());
    return working.update(ref, message);
  };
  chat.react = (ref, emoji) => {
    chat.failNext('react', down());
    return working.react(ref, emoji);
  };
  chat.upload = (to, file) => {
    chat.failNext('upload', down());
    return working.upload(to, file);
  };
  return { end: () => void Object.assign(chat, working) };
}

/** Move the clock until an ordered stop that was begun is over; resolves with the number of agents it killed. */
async function untilStopped(world: World, stopping: Promise<number>): Promise<number> {
  for (let waited = 0; world.running; waited += SEND_INTERVAL_MS) {
    assert.ok(waited <= SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS, 'the ordered stop did not come to its end');
    await world.advance(SEND_INTERVAL_MS);
  }
  return stopping;
}

// ----------------------------------------------------------------------------- the message of the continue button

/**
 * A task with a conversation whose owner pressed continue while another task holds the one slot:
 * the task waits for the slot, and what waits in it is the message of the continue button.
 * @returns The first message of the task.
 */
async function continuedAndWaiting(world: World): Promise<Sent> {
  world.driver.scriptNext(failsWith('server', OUTAGE));
  world.driver.scriptNext(answersWhenReleased('The books on the shelf are counted.').script);
  world.driver.script(plainAnswer(echo));
  const task = await world.owner.dm(PROMPT);
  await world.catchUp();
  const failed = at(world, task, -1);
  assert.deepEqual(actionIds(failed), [ACTIONS.resume], world.transcript(task));
  assert.ok(world.session(task).agentSessionId, 'the task has a conversation');

  // Another task takes the one slot, and the owner continues the first: it waits for the slot.
  await world.owner.dm(OTHER_PROMPT);
  await world.catchUp();
  await world.owner.click(failed, ACTIONS.resume);
  await world.catchUp();
  const waiting = world.session(task);
  assert.equal(waiting.phase, 'queued', world.transcript(task));
  assert.deepEqual(
    waiting.waiting.map((waits) => waits.text),
    [CONTINUE_TEXT],
  );
  return task;
}

describe('The message of the continue button', SUITE, () => {
  it('A continue that waits while the agent of its conversation closes goes with the conversation when the owner types `!new`: the command is answered, no agent is opened for the continue, and the next message starts a new conversation.', async () => {
    // The driver takes its time to remove the processes of an agent that was closed.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.scriptNext(failsWith('server', OUTAGE));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const failed = at(world, task, -1);
    assert.deepEqual(actionIds(failed), [ACTIONS.resume], world.transcript(task));
    assert.ok(world.session(task).agentSessionId, 'the task has a conversation');

    // The agent sits idle until its time is over, and is being closed.
    await world.advance(world.limits.idleCloseMs);
    const closing = agentOf(world, task);
    assert.equal(closing.closed, true);
    assert.equal(closing.streamEnded, false, 'the agent is still going away');

    // The owner continues meanwhile: the continue waits for the agent that follows.
    await world.owner.click(failed, ACTIONS.resume);
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [CONTINUE_TEXT],
    );

    // Then the owner drops the conversation. The command is answered, and the continue goes with
    // the conversation it was pressed for.
    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    assert.equal(world.session(task).agentSessionId, undefined);

    // The agent is gone. Nothing waits, so nothing starts and nothing more is said.
    const told = world.transcript(task);
    closing.releaseEnd();
    await world.catchUp();
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.equal(world.driver.opened.length, 1, 'no agent was opened for the continue');
    assert.equal(world.transcript(task), told);

    // The next message starts a new conversation, as the answer to the command said: its agent
    // is new, and is handed that message and nothing else.
    const again = await world.owner.reply(task, 'please sort the reading list by title after all');
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [again.text]);
    assert.equal(at(world, task, -1).text, echo(again), world.transcript(task));
    assert.ok(!begunWith(world).includes(CONTINUE_TEXT), 'no new conversation began with the continue');
  });

  it('A continue for a conversation that was just lost, pressed while its agent is still going away, is answered with the way to a new conversation: nothing waits for it, the card of the death names no message, and starting afresh opens no agent by itself.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.scriptNext(failsThenDies());
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id } = world.session(task);
    const failed = at(world, task, -1);
    assert.deepEqual(actionIds(failed), [ACTIONS.resume], world.transcript(task));

    // The owner asks once more, and the agent dies of it in a way that no agent can resume.
    await world.owner.reply(task, 'please try the reading list once more');
    await world.catchUp();
    const dying = agentOf(world, task);
    assert.equal(dying.dead, true);
    assert.equal(dying.streamEnded, false, 'the agent is still going away');

    // The owner presses continue on the card of the first failure meanwhile. The conversation
    // cannot go on, and the thread says so at once: no message of the button waits.
    await world.owner.click(failed, ACTIONS.resume);
    await world.catchUp();
    const refused = at(world, task, -1);
    assert.deepEqual(refused.card, notices.cannotContinue(id, 0), world.transcript(task));
    assert.deepEqual(actionIds(refused), [ACTIONS.startFresh]);
    assert.deepEqual(world.session(task).waiting, []);

    // The agent is gone. The card of its death says that the conversation is lost, and that no
    // message waits: none of the owner does.
    dying.releaseEnd();
    await world.catchUp();
    const died = at(world, task, -1);
    assert.deepEqual(
      died.card,
      withMention(diedCard(DEATH, id, { lost: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.doesNotMatch(died.text, /받아 둔 메시지/);
    assert.equal(world.session(task).phase, 'failed');

    // Starting afresh drops the conversation and starts nothing: there is no message to start with.
    await world.owner.click(died, ACTIONS.startFresh);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.equal(world.driver.opened.length, 1, 'no agent was opened for the continue');

    // The next message starts the new conversation, and is all its agent is handed.
    const again = await world.owner.reply(task, 'please sort the reading list by title after all');
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [again.text]);
    assert.equal(at(world, task, -1).text, echo(again), world.transcript(task));
    assert.ok(!begunWith(world).includes(CONTINUE_TEXT), 'no new conversation began with the continue');
  });

  it('A continue that waited for its slot when the bridge was stopped goes with the conversation when the owner types `!new` after the next start: a continue then finds nothing to continue, and no agent is opened.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const task = await continuedAndWaiting(world);
    assert.equal(await world.stop(), 0);
    await world.start();
    await world.catchUp();
    const stopped = at(world, task, -1);
    assert.deepEqual(actionIds(stopped), [ACTIONS.resume], world.transcript(task));
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [CONTINUE_TEXT],
      'the continue still waits',
    );
    const opened = world.driver.opened.length;

    // The owner drops the conversation: the continue that waited for it goes with it.
    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    assert.equal(world.session(task).agentSessionId, undefined);

    // The card of the stop still offers to continue. Pressed now, it finds nothing to continue.
    await world.owner.click(stopped, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.nothingToContinue(), world.transcript(task));
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.equal(world.driver.opened.length, opened, 'no agent was opened for the continue');
    assert.ok(!begunWith(world).includes(CONTINUE_TEXT), 'no new conversation began with the continue');
  });

  it('`!new` that is typed while the agent of the conversation closes is answered at once, and a reply that follows starts a new conversation when that agent has gone.', async () => {
    // The driver takes its time to remove the processes of an agent that was closed.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    assert.ok(world.session(task).agentSessionId, 'the task has a conversation');

    // The agent sits idle until its time is over, and is being closed when the owner types the command.
    await world.advance(world.limits.idleCloseMs);
    const closing = agentOf(world, task);
    assert.equal(closing.closed, true);
    assert.equal(closing.streamEnded, false, 'the agent is still going away');
    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.equal(world.session(task).agentSessionId, undefined);

    // A reply arrives while the agent is still going. It waits, and starts the new conversation
    // when the agent has gone: its agent is new, and is handed the reply and nothing else.
    const reply = await world.owner.reply(task, 'please sort the reading list by title this time');
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );
    closing.releaseEnd();
    await world.catchUp();
    assert.equal(world.driver.opened.length, 2);
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [reply.text]);
    assert.equal(at(world, task, -1).text, echo(reply), world.transcript(task));
  });

  it('`!new` that is typed while the agent of a conversation that was just lost is still going away drops that conversation: the death is told as one that lost nothing, and the next message starts a new conversation.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.scriptNext(diesWith(DEATH, false));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id, agentSessionId } = world.session(task);
    assert.ok(agentSessionId, 'the task has a conversation');
    const dying = agentOf(world, task);
    assert.equal(dying.dead, true);
    assert.equal(dying.streamEnded, false, 'the agent is still going away');

    // The owner drops the conversation, and is answered.
    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));

    // The agent is gone. No conversation is left that could be lost: the thread says that the
    // agent died, and the task is at rest like any other.
    dying.releaseEnd();
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.equal(world.session(task).agentSessionId, undefined);

    // The next message starts a new conversation, as the answer to the command said.
    const again = await world.owner.reply(task, 'please sort the reading list by title after all');
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [again.text]);
    assert.equal(at(world, task, -1).text, echo(again), world.transcript(task));
  });

  it('A continued task that waits for its slot when the bridge is stopped in order is told that the stop ended its wait, with no message named as waiting; the next start adds nothing, and the continue button then resumes the conversation.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const task = await continuedAndWaiting(world);
    const { id, agentSessionId } = world.session(task);
    const before = cards(world, task).length;

    // The stop ends the wait and says so. No message of the owner waits: the card names none.
    assert.equal(await world.stop(), 0);
    assert.deepEqual(
      cards(world, task).slice(before - 1),
      [endedActivity('interrupted'), withMention(stoppedCard('shutdown', id, 0), IDS.owner)],
      world.transcript(task),
    );
    const stopped = at(world, task, -1);
    assert.doesNotMatch(stopped.text, /받아 둔 메시지/);
    assert.deepEqual(actionIds(stopped), [ACTIONS.resume]);

    // The next start has nothing to add.
    const told = world.transcript(task);
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);

    // The button of the stop goes on with the conversation: its agent resumes it, and is handed
    // what the button says, once.
    await world.owner.click(stopped, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
  });

  it('A continued task that waits for its slot when the process dies is told by the next start that the bridge restarted, with no message named as waiting, and the continue button then resumes the conversation.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const task = await continuedAndWaiting(world);
    const { id, agentSessionId } = world.session(task);
    const before = cards(world, task).length;

    await world.crash();
    await world.start();
    await world.catchUp();

    // The notice of the start says that the bridge restarted between two turns. No message of
    // the owner waits: the notice names none.
    assert.deepEqual(
      cards(world, task).slice(before - 1),
      [endedActivity('interrupted'), withMention(restartCard(id, { cut: false, undelivered: 0 }), IDS.owner)],
      world.transcript(task),
    );
    const notice = at(world, task, -1);
    assert.doesNotMatch(notice.text, /받아 둔 메시지/);
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);

    // Its button goes on with the conversation: the agent resumes it, and is handed what the
    // button says, once.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
  });

  it('A stop of the owner that finds a continued task waiting for its slot says that the task stopped and names no message as taken back: the owner sent none.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const task = await continuedAndWaiting(world);
    const { id } = world.session(task);
    const before = cards(world, task).length;

    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(
      cards(world, task).slice(before - 1),
      [endedActivity('cancelled'), stoppedCard('owner', id, 0)],
      world.transcript(task),
    );
    assert.doesNotMatch(at(world, task, -1).text, /취소했습니다/);
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);

    // The conversation is still there to go on with: a continue waits for the slot again.
    await world.owner.click(at(world, task, -1), ACTIONS.resume);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [CONTINUE_TEXT],
    );
  });

  it('A continued task whose turn would begin on a day whose tokens are used up is told so, with no message named as waiting and no turn begun; once the day is over the continue button resumes the conversation.', async () => {
    /** A day of a thousand tokens, and a clock that starts half an hour before the day ends in UTC. */
    const CAP = 1000;
    const MIDNIGHT = Date.UTC(2026, 11, 6);
    const world = await createWorld({
      limits: { maxRunningTurns: 1, dailyTokenCap: CAP },
      startAt: MIDNIGHT - 30 * MIN,
    });
    // The task fails once and has a conversation. Another task works until the scenario lets it
    // go, and its turn uses up the day to the last token.
    const other = answersWhenReleased('The books on the shelf are counted.', {
      inputTokens: CAP,
      outputTokens: 0,
    });
    world.driver.scriptNext(failsWith('server', OUTAGE));
    world.driver.scriptNext(other.script);
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const failed = at(world, task, -1);
    const { agentSessionId } = world.session(task);
    assert.ok(agentSessionId, 'the task has a conversation');
    await world.owner.dm(OTHER_PROMPT);
    await world.catchUp();
    await world.owner.click(failed, ACTIONS.resume);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));
    const before = cards(world, task).length;

    // The other turn ends and the slot is free: the agent of the continued task opens, and the
    // day has no token left. The owner did nothing just now and is called. No message of the
    // owner waits: the notice names none, and has no button that would hand one over.
    other.release();
    await world.catchUp();
    assert.deepEqual(
      cards(world, task).slice(before - 1),
      [endedActivity('cancelled'), withMention(notices.dailyCapReached(CAP, CAP), IDS.owner)],
      world.transcript(task),
    );
    const told = at(world, task, -1);
    assert.doesNotMatch(told.text, /받아 둔 메시지/);
    assert.deepEqual(told.buttons, []);
    // No turn began: the agent that opened was handed nothing, and the continue still waits.
    assert.deepEqual(handed(world, task), []);
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [CONTINUE_TEXT],
    );

    // The next day the continue button of the first failure goes on with the conversation: its
    // agent resumes it, and is handed what the button says, once.
    await world.advance(31 * MIN);
    await world.owner.click(failed, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
  });
});

// ----------------------------------------------------------------------------- a message that is posted while the bridge goes down

describe('A message that is posted while the bridge goes down', SUITE, () => {
  /** The buttons of a request that waits for the owner. */
  const ASKING = [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto];

  // How the card of a request comes to be on its way when the bridge is stopped.
  const WAITS: readonly { how: string; down: (world: World) => Promise<number> }[] = [
    {
      how: 'waits for its turn behind the messages in front of it',
      down: (world) => world.stop(),
    },
    {
      how: 'waits behind an outage of the chat service that ends while the bridge goes down',
      down: async (world) => {
        const chat = chatOutage(world);
        const stopping = world.beginStop();
        await world.advance(3 * SEND_INTERVAL_MS);
        chat.end();
        return untilStopped(world, stopping);
      },
    },
  ];

  for (const { how, down } of WAITS) {
    it(`The card of a request that ${how} is posted after the stop cancelled the request, and reads as cancelled without buttons from then on.`, async () => {
      const world = await createWorld();
      const request = editRequest(world.files.inside);
      world.driver.script(oneApproval(request));
      const task = await world.owner.dm(PROMPT);
      const { id } = world.session(task);

      // The agent asks at once. The card of its request waits for its turn to be sent.
      const [asked] = world.store.listApprovals();
      assert.ok(asked, 'the request is open');
      assert.equal(asked.state, 'pending');
      assert.equal(asked.message, undefined, 'the card of the request is still on its way');

      // The bridge is stopped in order. The stop cancels the request, and what was on its way
      // leaves while the bridge goes down: the card of the request among it.
      assert.equal(await down(world), 0);
      const decided = world.store.getApproval(asked.id);
      assert.equal(decided?.state, 'cancelled');
      assert.ok(decided?.message, 'the record names the place of the card');

      // The card says how the request ended, and asks nobody any more.
      const card = standingAt(world, task, decided.message);
      assert.deepEqual(card.card, approvalResolved('cancelled', request.summary), world.transcript(task));
      assert.deepEqual(card.buttons, []);
      assert.equal(card.mentionsOwner, false);
      assert.equal(card.updates, 1, 'the card was replaced once');
      // Under it the thread says what ended the request: the shutdown stopped the task.
      assert.deepEqual(
        at(world, task, -1).card,
        withMention(stoppedCard('shutdown', id, 0), IDS.owner),
        world.transcript(task),
      );

      // Once: the next start has nothing to add, and neither has the one after a crash.
      const told = world.transcript(task);
      await world.start();
      await world.catchUp();
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.equal(world.transcript(task), told);
      assert.equal(standingAt(world, task, decided.message).updates, 1);
      assert.deepEqual(world.store.listPendingPosts(), []);
    });
  }

  it('The card of a request that is posted after the stop cancelled the request reads as cancelled after the next start, when the line that replaces it could not leave before the bridge was down.', async () => {
    const world = await createWorld();
    const request = editRequest(world.files.inside);
    world.driver.script(oneApproval(request));
    const task = await world.owner.dm(PROMPT);
    const [asked] = world.store.listApprovals();
    assert.ok(asked, 'the request is open');
    assert.equal(asked.message, undefined, 'the card of the request is still on its way');

    // The chat service takes the card while the bridge goes down, and asks for a long pause
    // before it takes the line that replaces the card: the time the stop has to send runs out.
    world.chat.failNext('update', new ChatError('rate_limited', 'slow down', MIN));
    assert.equal(await world.stop(), 0);
    const decided = world.store.getApproval(asked.id);
    assert.equal(decided?.state, 'cancelled');
    assert.ok(decided?.message, 'the record names the place of the card');
    assert.deepEqual(actionIds(standingAt(world, task, decided.message)), ASKING, world.transcript(task));
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.replaces),
      [decided.message],
      'the line that replaces the card is kept for the next start',
    );

    // The next start sends it: the card says that the request is over, and asks nobody any more.
    await world.start();
    await world.catchUp();
    const card = standingAt(world, task, decided.message);
    assert.deepEqual(card.card, approvalResolved('cancelled', request.summary), world.transcript(task));
    assert.deepEqual(card.buttons, []);
    assert.equal(card.updates, 1, 'the card was replaced once');

    // Once: a bridge that dies and starts again has nothing to add.
    const told = world.transcript(task);
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);
    assert.equal(standingAt(world, task, decided.message).updates, 1);
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('The card of a request that is the last message to leave while the bridge goes down, in a task whose agent would not end, reads as cancelled when the stop is over: the line that replaces it leaves in the same stop.', async () => {
    // The driver does not get done with the agent in the time the stop gives it.
    const world = await createWorld({ driver: { holdEnd: true } });
    const request = editRequest(world.files.inside);
    world.driver.script(oneApproval(request));
    const task = await world.owner.dm(PROMPT);
    const { id } = world.session(task);
    const [asked] = world.store.listApprovals();
    assert.ok(asked, 'the request is open');
    assert.equal(asked.message, undefined, 'the card of the request is still on its way');

    // The chat service asks for a pause that outlasts the time the agents get to stop: the
    // message of the turn and the card of the request leave only once the session runner is over.
    world.chat.failNext('post', new ChatError('rate_limited', 'slow down', SHUTDOWN_AGENTS_MS + 2000));
    const began = world.clock.now();
    assert.equal(await world.stop(), 1, 'the agent had to be killed');
    const took = world.clock.now() - began;
    assert.ok(took > SHUTDOWN_AGENTS_MS, 'the card left after the agents had their time');
    assert.ok(
      took < SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS,
      'the stop was over when the line had left: it waited for nothing after it',
    );

    // The record names the place of the card, and the card says what became of the request: the
    // line that replaces it was handed in when the card had left, and the stop let it leave too.
    // The task was not told that it stopped.
    const decided = world.store.getApproval(asked.id);
    assert.equal(decided?.state, 'cancelled');
    assert.ok(decided?.message, 'the record names the place of the card');
    const stopped = standingAt(world, task, decided.message);
    assert.deepEqual(stopped.card, approvalResolved('cancelled', request.summary), world.transcript(task));
    assert.deepEqual(stopped.buttons, []);
    assert.equal(stopped.updates, 1, 'the card was replaced once');
    assert.deepEqual(world.store.listPendingPosts(), [], 'nothing of it is left for the next start');
    assert.equal(world.session(task).turnOpen, true, 'the owner is still owed the end of the turn');

    // The next start leaves the card as it is, and says under it that the turn was interrupted.
    await world.start();
    await world.catchUp();
    const card = standingAt(world, task, decided.message);
    assert.deepEqual(card.card, approvalResolved('cancelled', request.summary), world.transcript(task));
    assert.deepEqual(card.buttons, []);
    assert.equal(card.updates, 1, 'the card was not replaced a second time');
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(restartCard(id, { cut: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('The message of a turn that is posted while the bridge goes down, in a task whose agent would not end, is ended by the next start: it does not go on showing a task that is being stopped.', async () => {
    // The agent ignores the interrupt, and the driver does not get done with it in the time the stop gives it.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.script(ignoresInterrupt(STEP));
    const task = await world.owner.dm(PROMPT);
    const { id } = world.session(task);
    assert.equal(world.session(task).phase, 'running');
    assert.equal(world.thread(task).length, 2, 'the header is there, the message of the turn is on its way');

    // The chat service asks for a pause that outlasts the time the agents get to stop: the
    // message of the turn leaves only once the session runner is over.
    world.chat.failNext('post', new ChatError('rate_limited', 'slow down', SHUTDOWN_AGENTS_MS + 2000));
    assert.equal(await world.stop(), 1, 'the agent had to be killed');
    const working = at(world, task, -1);
    assert.equal(world.thread(task).length, 3, world.transcript(task));
    assert.deepEqual(working.buttons, [], 'a task that is being stopped offers no button');
    assert.equal(
      world.session(task).activityTs,
      working.ref?.ts,
      'the record names the place of the message of the turn',
    );

    // The next start ends that message, and says under it that the turn was interrupted.
    await world.start();
    await world.catchUp();
    const ended = standingAt(world, task, working.ref);
    assert.deepEqual(ended.card, endedActivity('interrupted'), world.transcript(task));
    assert.equal(ended.updates, 1, 'the message was replaced once');
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(restartCard(id, { cut: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.session(task).activityTs, undefined);
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('The header of a task that is posted while the bridge goes down is the one its mode button draws again after the next start.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(echo));
    // Two tasks begin back to back. The header of the first leaves at once; the header of the
    // second waits for the next turn of the conversation, a second later.
    await world.owner.dm(OTHER_PROMPT);
    const task = await world.owner.dm(PROMPT);
    assert.equal(world.session(task).controlTs, undefined, 'the header of the task is still on its way');
    assert.deepEqual(cards(world, task), [], world.transcript(task));

    // The bridge is stopped in order, and what was on its way leaves while it goes down.
    assert.equal(await world.stop(), 0);
    const control = at(world, task, 1);
    assert.deepEqual(control.card, header(world, task, 'ask'), world.transcript(task));
    assert.equal(world.session(task).controlTs, control.ref?.ts, 'the record names the place of the header');

    // After the next start the button of the header switches the mode, and the header shows it:
    // the mode it names, and the button that switches back.
    await world.start();
    await world.catchUp();
    await world.owner.click(control, ACTIONS.setAuto);
    await world.catchUp();
    assert.equal(world.session(task).mode, 'auto');
    const redrawn = standingAt(world, task, control.ref);
    assert.deepEqual(redrawn.card, header(world, task, 'auto'), world.transcript(task));
    assert.deepEqual(actionIds(redrawn), [ACTIONS.setAsk]);
    assert.equal(redrawn.updates, 1);
  });
});

// ----------------------------------------------------------------------------- start afresh while an agent that died is going away

/** How a card speaks of messages that were taken and not carried out. */
const KEPT = /받아 둔 메시지/;

describe('Start afresh while an agent that died is still going away', SUITE, () => {
  /**
   * A task whose first turn failed, and whose agent died when the owner asked once more. The
   * driver has not removed that agent yet.
   */
  async function dying(
    world: World,
    resumable: boolean,
  ): Promise<{ task: Sent; failed: Seen; agent: ScriptedSession }> {
    world.driver.scriptNext(failsThenDies(resumable));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const failed = at(world, task, -1);
    assert.deepEqual(actionIds(failed), [ACTIONS.resume], world.transcript(task));
    assert.ok(world.session(task).agentSessionId, 'the task has a conversation');
    await world.owner.reply(task, 'please try the reading list once more');
    await world.catchUp();
    const agent = agentOf(world, task);
    assert.equal(agent.dead, true);
    assert.equal(agent.streamEnded, false, 'the agent is still going away');
    return { task, failed, agent };
  }

  /** A reply that arrives while the agent is going away: it has its receipt, and waits. */
  async function replyThatWaits(world: World, task: Sent): Promise<Sent> {
    const reply = await world.owner.reply(task, 'please sort the reading list by title instead');
    await world.catchUp();
    assert.deepEqual(standingAt(world, task, reply.ref).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );
    return reply;
  }

  it('A conversation is lost while a reply waits, and the owner presses continue and then start afresh while the agent is still going away: when the agent is gone the new conversation carries out the reply by itself, and the thread made no promise that it did not keep.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    const { task, failed, agent } = await dying(world, false);
    const { id } = world.session(task);
    const reply = await replyThatWaits(world, task);

    // The owner presses continue. The conversation cannot go on, and the thread says what
    // starting afresh does with the reply.
    await world.owner.click(failed, ACTIONS.resume);
    await world.catchUp();
    const refused = at(world, task, -1);
    assert.deepEqual(refused.card, notices.cannotContinue(id, 1), world.transcript(task));
    assert.deepEqual(actionIds(refused), [ACTIONS.startFresh]);

    // The owner presses start afresh while the agent is still going away, and is answered.
    await world.owner.click(refused, ACTIONS.startFresh);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.equal(world.driver.opened.length, 1, 'no agent is opened before the one that died is gone');
    const before = cards(world, task).length;

    // The agent is gone. The thread says that it died and names no message as kept: the reply
    // starts the new conversation by itself, as the thread said it would.
    agent.releaseEnd();
    await world.catchUp();
    assert.deepEqual(
      cards(world, task)[before],
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.driver.opened.length, 2);
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [reply.text]);
    assert.equal(at(world, task, -1).text, echo(reply), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    assert.ok(!begunWith(world).includes(CONTINUE_TEXT), 'no new conversation began with the continue');

    // One message of the thread spoke of the reply as kept: the one that said what starting
    // afresh does with it. Nothing asks the owner to continue for it.
    assert.deepEqual(
      world
        .thread(task)
        .filter((seen) => KEPT.test(seen.text))
        .map((seen) => seen.ref),
      [refused.ref],
      world.transcript(task),
    );
  });

  it('An agent dies in a way that can be resumed while a reply waits, and the owner types `!new` while it is still going away: the death is told with no message left behind, and the new conversation carries out the reply when the agent is gone.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    const { task, agent } = await dying(world, true);
    const { id } = world.session(task);
    const reply = await replyThatWaits(world, task);

    // The owner drops the conversation, and is answered. The reply goes on waiting.
    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    assert.equal(world.session(task).agentSessionId, undefined);
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );
    assert.equal(world.driver.opened.length, 1, 'no agent is opened before the one that died is gone');
    const before = cards(world, task).length;

    // The agent is gone. The thread says that it died, and the reply starts the new
    // conversation by itself: its agent resumes nothing, and is handed the reply and nothing else.
    agent.releaseEnd();
    await world.catchUp();
    assert.deepEqual(
      cards(world, task)[before],
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.driver.opened.length, 2);
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [reply.text]);
    assert.equal(at(world, task, -1).text, echo(reply), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    // No card of the thread asks the owner to continue for a message that was kept.
    assert.deepEqual(
      world.thread(task).filter((seen) => KEPT.test(seen.text)),
      [],
      world.transcript(task),
    );
  });

  it('`!new` that is typed while an agent that died is still going away, with nothing waiting, starts nothing: the death is told, the task comes to rest, and the next message begins the new conversation.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    const { task, agent } = await dying(world, true);
    const { id } = world.session(task);

    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));

    // The agent is gone. Nothing waits, so nothing starts: the thread says that the agent
    // died, and the task is at rest.
    agent.releaseEnd();
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.equal(world.driver.opened.length, 1, 'no agent was opened by itself');

    // The next message starts the new conversation, and is all its agent is handed.
    const again = await world.owner.reply(task, 'please sort the reading list by title after all');
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [again.text]);
    assert.equal(at(world, task, -1).text, echo(again), world.transcript(task));
  });

  it('The bridge is stopped in order after the owner typed `!new`, before the agent that died is gone: nothing is opened while it goes down, the death is told with the reply as kept, the next start says nothing more, and continue begins the new conversation with the reply.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    const { task, agent } = await dying(world, false);
    const { id } = world.session(task);
    const reply = await replyThatWaits(world, task);

    await world.owner.reply(task, '!new');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), world.transcript(task));
    const before = cards(world, task).length;

    // The bridge is stopped in order, and the agent is gone while it goes down. A bridge that is
    // being stopped goes on with nothing: the reply stays behind, and the thread says so.
    const stopping = world.beginStop();
    await world.settle();
    agent.releaseEnd();
    assert.equal(await untilStopped(world, stopping), 0);
    assert.deepEqual(
      cards(world, task).slice(before),
      [withMention(diedCard(DEATH, id, { lost: false, undelivered: 1 }), IDS.owner)],
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'dormant');
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );
    assert.equal(world.driver.opened.length, 1, 'no agent was opened by itself');
    assert.deepEqual(world.store.listPendingPosts(), []);

    // The next start has nothing to add: the thread was told what waits and how to go on.
    const told = world.transcript(task);
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);
    assert.equal(world.driver.opened.length, 1, 'no agent is opened without the owner');

    // Continuing hands the reply over, as the card of the death said, to a new conversation.
    await world.owner.click(at(world, task, -1), ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [reply.text]);
    assert.equal(at(world, task, -1).text, echo(reply), world.transcript(task));
    assert.ok(!begunWith(world).includes(CONTINUE_TEXT), 'no new conversation began with the continue');
  });
});

// ----------------------------------------------------------------------------- the header shows the mode the task has

describe('The header of a task shows the mode the task has', SUITE, () => {
  /** A task in approval mode whose turn is over, and its header, which offers the switch to automatic mode. */
  async function answered(world: World): Promise<{ task: Sent; control: Seen }> {
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const control = at(world, task, 1);
    assert.deepEqual(control.card, header(world, task, 'ask'), world.transcript(task));
    assert.deepEqual(actionIds(control), [ACTIONS.setAuto]);
    return { task, control };
  }

  /**
   * The header as the thread shows it now. It has to show `mode`, which is the mode of the
   * record, and to offer the switch to the other one.
   */
  function showing(world: World, task: Sent, control: Seen, mode: Mode): Seen {
    const shown = standingAt(world, task, control.ref);
    assert.equal(world.session(task).mode, mode, 'the mode of the record');
    assert.deepEqual(shown.card, header(world, task, mode), world.transcript(task));
    assert.deepEqual(actionIds(shown), [mode === 'auto' ? ACTIONS.setAsk : ACTIONS.setAuto]);
    return shown;
  }

  /** What the store keeps to replace a message, by the place of that message. */
  function replacements(world: World): (MessageRef | undefined)[] {
    return world.store.listPendingPosts().map((post) => post.replaces);
  }

  it('The bridge dies right after the owner switched the mode, before the redraw of the header has left: after the next start the header shows the mode the task has and offers the switch back, which works.', async () => {
    const world = await createWorld();
    const { task, control } = await answered(world);

    // The owner switches to automatic mode. The redraw of the header waits for its turn to be
    // sent, and the process dies first.
    await world.owner.click(control, ACTIONS.setAuto);
    assert.equal(world.session(task).mode, 'auto');
    assert.deepEqual(
      standingAt(world, task, control.ref).card,
      header(world, task, 'ask'),
      'the header is not redrawn yet',
    );
    await world.crash();

    // The next start sends what the run before did not: the header shows automatic mode.
    await world.start();
    await world.catchUp();
    const redrawn = showing(world, task, control, 'auto');
    assert.equal(redrawn.updates, 1, 'the header was redrawn once');
    assert.deepEqual(world.store.listPendingPosts(), []);

    // Its button switches back, and the header shows that.
    await world.owner.click(redrawn, ACTIONS.setAsk);
    await world.catchUp();
    assert.equal(showing(world, task, control, 'ask').updates, 2);
  });

  it('The time of an ordered stop runs out before the redraw of the header has left: the next start sends it, and the header shows the mode the task has.', async () => {
    const world = await createWorld();
    const { task, control } = await answered(world);

    // The owner switches to automatic mode, and the chat service asks for a long pause before
    // it takes the redraw of the header.
    world.chat.failNext('update', new ChatError('rate_limited', 'slow down', MIN));
    await world.owner.click(control, ACTIONS.setAuto);
    await world.advance(SEND_INTERVAL_MS);
    assert.equal(world.chat.pendingFailures(), 0, 'the chat service was asked, and asked for the pause');

    // The bridge is stopped in order, and the time it has to send runs out.
    assert.equal(await world.stop(), 0);
    assert.equal(world.session(task).mode, 'auto');
    assert.deepEqual(
      standingAt(world, task, control.ref).card,
      header(world, task, 'ask'),
      'the header still shows the mode before',
    );
    assert.deepEqual(replacements(world), [control.ref], 'the redraw is kept for the next start');

    await world.start();
    await world.catchUp();
    assert.equal(showing(world, task, control, 'auto').updates, 1, 'the header was redrawn once');
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('The mode is switched while the header of a task is still on its way, and the header is posted while the bridge goes down, too late for its redraw to leave: the next start sends the redraw, and the header shows the mode the task has.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(echo));
    // Two tasks begin back to back. The header of the first leaves at once; the header of the
    // second waits for the next turn of the conversation, a second later.
    await world.owner.dm(OTHER_PROMPT);
    const task = await world.owner.dm(PROMPT);
    assert.equal(world.session(task).controlTs, undefined, 'the header of the task is still on its way');

    // The owner switches the mode with the command meanwhile.
    await world.owner.reply(task, '!mode auto');
    assert.equal(world.session(task).mode, 'auto');
    assert.equal(world.session(task).controlTs, undefined, 'the header is still on its way');

    // The bridge is stopped in order. The header leaves while it goes down, as it was drawn when
    // the task began. The chat service asks for a long pause before it takes the redraw, and the
    // time the stop has to send runs out.
    world.chat.failNext('update', new ChatError('rate_limited', 'slow down', MIN));
    assert.equal(await world.stop(), 0);
    assert.equal(world.chat.pendingFailures(), 0, 'the chat service was asked, and asked for the pause');
    const controlTs = world.session(task).controlTs;
    assert.ok(controlTs, 'the record names the place of the header');
    const control = standingAt(world, task, { channel: task.thread.channel, ts: controlTs });
    assert.deepEqual(control.card, header(world, task, 'ask'), world.transcript(task));
    assert.deepEqual(replacements(world), [control.ref], 'the redraw is kept for the next start');

    await world.start();
    await world.catchUp();
    assert.equal(showing(world, task, control, 'auto').updates, 1, 'the header was redrawn once');
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('The redraw of a header that the bridge did not get to send before it died, and again before it was stopped, is sent by the start after that: the header shows the mode the task has, and was replaced once.', async () => {
    const world = await createWorld();
    const { task, control } = await answered(world);

    // The owner switches to automatic mode, and the process dies before the redraw has left.
    await world.owner.click(control, ACTIONS.setAuto);
    await world.crash();
    assert.deepEqual(replacements(world), [control.ref], 'the redraw is kept for the next start');

    // The next run takes the redraw from the store. The chat service asks it for a long pause,
    // and that run is stopped in order before the redraw has left.
    world.chat.failNext('update', new ChatError('rate_limited', 'slow down', MIN));
    await world.start();
    assert.equal(await world.stop(), 0);
    assert.equal(world.chat.pendingFailures(), 0, 'the chat service was asked, and asked for the pause');
    assert.deepEqual(
      standingAt(world, task, control.ref).card,
      header(world, task, 'ask'),
      'the header still shows the mode before',
    );
    assert.deepEqual(replacements(world), [control.ref], 'the redraw is still kept');

    // The start after that sends it.
    await world.start();
    await world.catchUp();
    assert.equal(showing(world, task, control, 'auto').updates, 1, 'the header was replaced once');
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  // How the owner asks for the mode the task already has, and what the thread is told then.
  const ASKS: readonly {
    how: string;
    ask: (world: World, task: Sent, control: Seen) => Promise<unknown>;
    answer: Card | undefined;
  }[] = [
    {
      how: 'a click on the button it offers',
      ask: (world, _task, control) => world.owner.click(control, ACTIONS.setAuto),
      answer: undefined,
    },
    {
      how: 'the command',
      ask: (world, task) => world.owner.reply(task, '!mode auto'),
      answer: notices.modeIs('auto'),
    },
  ];

  for (const { how, ask, answer } of ASKS) {
    it(`A header that shows another mode than the task has, because the chat service refused its redraw, is put right by ${how}, which asks for the mode the task has.`, async () => {
      const world = await createWorld();
      const { task, control } = await answered(world);

      // The owner switches to automatic mode, and the chat service refuses the redraw of the header.
      world.chat.failNext('update', new ChatError('rejected', 'the service refused the card'));
      await world.owner.click(control, ACTIONS.setAuto);
      await world.catchUp();
      assert.equal(world.session(task).mode, 'auto');
      const stale = standingAt(world, task, control.ref);
      assert.deepEqual(stale.card, header(world, task, 'ask'), 'the header shows approval mode');
      assert.deepEqual(actionIds(stale), [ACTIONS.setAuto], 'and offers the mode the task has');
      const before = cards(world, task).length;

      // The owner asks for automatic mode. The task has it: the mode stays as it is, and the
      // header is drawn as the task is.
      await ask(world, task, stale);
      await world.catchUp();
      assert.equal(showing(world, task, control, 'auto').updates, 1);
      assert.deepEqual(cards(world, task).slice(before), answer === undefined ? [] : [answer]);
    });
  }
});

// ----------------------------------------------------------------------------- a stop of the owner that took a reply back

describe(
  'A stop of the owner that took a reply back, in a bridge that is stopped before the agent is gone',
  SUITE,
  () => {
    /** How the agent of a task comes to be closing. */
    type Closes = {
      how: string;
      script: () => Script;
      close: (world: World, task: Sent) => Promise<unknown>;
    };

    const IDLE: Closes = {
      how: 'sat idle until its time was over',
      script: () => plainAnswer(echo),
      close: (world) => world.advance(world.limits.idleCloseMs),
    };
    const STOPPED: Closes = {
      how: 'had its turn stopped by the owner',
      script: () => runsUntilInterrupted(STEP),
      close: (world, task) => world.owner.reply(task, '!stop'),
    };

    /**
     * A task whose agent is being closed, which the driver takes its time over. A reply arrives
     * meanwhile, has its receipt and waits; then the owner stops, which takes the reply back.
     */
    async function stoppedWhileClosing(
      world: World,
      way: Closes,
    ): Promise<{ task: Sent; closing: ScriptedSession }> {
      world.driver.script(way.script());
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      await way.close(world, task);
      await world.catchUp();
      const closing = agentOf(world, task);
      assert.equal(closing.closed, true);
      assert.equal(closing.streamEnded, false, 'the agent is still going away');

      const reply = await world.owner.reply(task, 'please sort the reading list by title this time');
      await world.catchUp();
      assert.deepEqual(standingAt(world, task, reply.ref).reactions, [RECEIPT_EMOJI]);
      assert.deepEqual(
        world.session(task).waiting.map((waits) => waits.text),
        [reply.text],
      );

      // The answer to the stop waits for the agent to be gone.
      const told = cards(world, task).length;
      await world.owner.reply(task, '!stop');
      await world.catchUp();
      assert.deepEqual(world.session(task).waiting, [], 'the stop took the reply back');
      assert.equal(cards(world, task).length, told, world.transcript(task));
      return { task, closing };
    }

    for (const way of [IDLE, STOPPED]) {
      it(`The agent of a task ${way.how} and is being closed; a reply arrives, the owner stops, and the bridge is stopped in order before the agent is gone: the thread is told once that the task stopped and that the reply was taken back, and the next start says nothing more.`, async () => {
        // The driver takes its time to remove the processes of an agent that is closed.
        const world = await createWorld({ driver: { holdEnd: true } });
        const { task, closing } = await stoppedWhileClosing(world, way);
        const { id } = world.session(task);
        const before = cards(world, task).length;

        // The bridge is stopped in order, and the agent is gone while it goes down.
        const stopping = world.beginStop();
        await world.settle();
        closing.releaseEnd();
        assert.equal(await untilStopped(world, stopping), 0);

        // The thread says what ended the task, and what the stop of the owner took back.
        assert.deepEqual(
          cards(world, task).slice(before),
          [withMention(stoppedCard('shutdown', id, 0, { dropped: 1 }), IDS.owner)],
          world.transcript(task),
        );
        assert.match(at(world, task, -1).text, /메시지 1개는 취소했습니다/);
        assert.equal(world.session(task).phase, 'dormant');
        assert.deepEqual(world.store.listPendingPosts(), []);

        // Once: the next start has nothing to add.
        const told = world.transcript(task);
        await world.start();
        await world.catchUp();
        assert.equal(world.transcript(task), told);
        assert.deepEqual(world.store.listPendingPosts(), []);
      });
    }

    it('The word about such a stop that cannot leave before the bridge is down is sent by the next start, once, and that start says nothing of its own.', async () => {
      // The driver takes its time to remove the processes of an agent that is closed.
      const world = await createWorld({ driver: { holdEnd: true } });
      const { task, closing } = await stoppedWhileClosing(world, IDLE);
      const { id } = world.session(task);
      const before = cards(world, task).length;

      // The chat service asks for a long pause before it takes the word about the stop, and the
      // time the bridge has to send runs out.
      world.chat.failNext('post', new ChatError('rate_limited', 'slow down', MIN));
      const stopping = world.beginStop();
      await world.settle();
      closing.releaseEnd();
      assert.equal(await untilStopped(world, stopping), 0);
      assert.equal(world.chat.pendingFailures(), 0, 'the chat service was asked, and asked for the pause');
      assert.equal(cards(world, task).length, before, 'the thread is told nothing yet');
      assert.equal(world.store.listPendingPosts().length, 1, 'the word is kept for the next start');

      // The next start sends it. The task is at rest: the start has nothing of its own to say.
      await world.start();
      await world.catchUp();
      assert.deepEqual(
        cards(world, task).slice(before),
        [withMention(stoppedCard('shutdown', id, 0, { dropped: 1 }), IDS.owner)],
        world.transcript(task),
      );

      // Once: a bridge that dies and starts again has nothing to add.
      const told = world.transcript(task);
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.equal(world.transcript(task), told);
      assert.deepEqual(world.store.listPendingPosts(), []);
    });
  },
);
