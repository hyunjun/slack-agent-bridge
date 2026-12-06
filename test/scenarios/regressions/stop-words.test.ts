/**
 * What a thread is told when work stops: by a stop of the owner, by the turn limit, by the death
 * of an agent, in a conversation that is lost and in a thread that is gone. And what its cards
 * are good for afterwards: the continue button of a task that has nothing to continue, and the
 * buttons of a request that was decided.
 *
 * Each scenario plays one of them against the whole runtime (`harness.ts`), the way the owner
 * meets it, and reads the thread afterwards. The promise behind all of them: nothing the owner
 * sent goes without a word, a task that was cancelled before it began offers nothing to
 * continue, a continue that finds neither a conversation nor a waiting message starts no agent,
 * and the card of a request that was decided says how it ended also where the process went away
 * before the line that says so had left.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { RECEIPT_EMOJI } from '../../../src/core/bridge.ts';
import {
  ACTIONS,
  approvalResolved,
  cancelledBeforeStart,
  diedCard,
  endedActivity,
  notices,
  restartCard,
  stoppedCard,
  withMention,
} from '../../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../../src/core/session.ts';
import { SESSION_RETENTION_MS } from '../../../src/core/sessions.ts';
import type { Card } from '../../../src/core/types.ts';
import { ChatError } from '../../../src/ports.ts';
import {
  eachSend,
  endTurn,
  ignoresInterrupt,
  oneApproval,
  plainAnswer,
  type ScriptedSession,
  type SentMessage,
} from '../../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  diesWith,
  editRequest,
  endScenario,
  IDS,
  type Place,
  type Seen,
  type Sent,
  type World,
} from '../harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 20_000 };

const MIN = 60_000;

const PROMPT = 'please bring the change log of this project up to date';
const STEP = 'Reads the commits since the last release of the project';
const DEATH = 'The agent process ran out of memory and was killed by the system.';

/** The line of a card about waiting messages that went with a stop. */
const DROPPED = /메시지 \d+개[는도] 취소했습니다/;
/** The line of a card about messages the agent may not have read. */
const UNREAD = /읽히기 전에 턴이 끝났을 수 있습니다/;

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

/** The action id of every button the thread shows now. */
function buttonsIn(world: World, place: Place): string[] {
  return world.thread(place).flatMap((seen) => seen.buttons.map((button) => button.actionId));
}

/** The messages of the bridge in a thread whose text matches `line`. */
function saying(world: World, place: Place, line: RegExp): Seen[] {
  return world.thread(place).filter((seen) => seen.by === 'bridge' && line.test(seen.text));
}

/** The reactions on a message somebody wrote, as the thread shows them now. */
function reactions(world: World, sent: Sent): string[] {
  return world.chat.reactions(sent.ref);
}

/** The message of a thread that stands where `before` stood, as the thread shows it now. */
function stillAt(world: World, place: Place, before: Seen): Seen {
  const seen = world.thread(place).find((each) => each.ref?.ts === before.ref?.ts);
  assert.ok(seen, `the message is not in its thread any more:\n${world.transcript(place)}`);
  return seen;
}

/** The action id of every button a message shows. */
function actionIds(seen: Seen): string[] {
  return seen.buttons.map((button) => button.actionId);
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

/** The text of every message an interrupt took from an agent that had it and had not read it, in order. */
function takenUnread(agent: ScriptedSession): string[] {
  return agent.calls.flatMap((call) =>
    call.method === 'interrupt' ? call.dropped.map((sent) => sent.text) : [],
  );
}

/** Every message is answered with what it said: what reached the agent can be read off the thread. */
function echo(message: Pick<SentMessage, 'text'>): string {
  return `The agent was told: ${message.text}`;
}

/**
 * An agent the scenario plays by hand: every message that starts a turn starts one that works
 * until the scenario lets it answer or the bridge interrupts it. A turn that answers takes what
 * it was handed meanwhile first, as an agent does where one of its steps ends, and then ends by
 * itself.
 */
function playedByHand(world: World): { answer(place: Place, text: string): void } {
  const turns = new Map<ScriptedSession, (text: string) => void>();
  world.driver.script(
    eachSend(async (session) => {
      session.emit({ type: 'turn_start' });
      const answered = new Promise<string>((resolve) => {
        turns.set(session, resolve);
      });
      try {
        const text = await Promise.race([answered, session.interrupted().then(() => undefined)]);
        if (text === undefined) {
          endTurn(session, 'interrupted');
          return;
        }
        session.takeJoined();
        session.emit({ type: 'text', text });
        endTurn(session);
      } finally {
        turns.delete(session);
      }
    }),
  );
  return {
    answer(place, text) {
      const answer = turns.get(agentOf(world, place));
      assert.ok(answer, 'the agent has no turn in progress that the scenario could end');
      answer(text);
    },
  };
}

/** An agent that has the message its task began with and has said nothing yet: no conversation, no turn, no word. */
async function silentSoFar(session: ScriptedSession): Promise<void> {
  await session.nextSend();
  await session.untilEnded();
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

// ----------------------------------------------------------------------------- a stop of the owner

describe('A stop of the owner', SUITE, () => {
  it('A task that the owner stops before it began reads as cancelled and offers nothing to continue, with the replies that waited behind it counted, and a later message starts a task of its own.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = answersWhenReleased('The task of this morning is done.');
    world.driver.script(agent.script);
    const first = await world.owner.dm('please take the first task of this morning');
    await world.catchUp();

    // One turn may run. A second task waits for the slot, and the owner stops it with the button
    // of its message.
    const alone = await world.owner.dm('please take the second task of this morning');
    await world.catchUp();
    assert.equal(world.session(alone).phase, 'queued', world.transcript(alone));
    await world.owner.click(at(world, alone, 2), ACTIONS.stop);
    await world.catchUp();
    assert.deepEqual(
      cards(world, alone).slice(1),
      [endedActivity('cancelled'), cancelledBeforeStart(0)],
      world.transcript(alone),
    );

    // A third task waits with a reply behind it, and the owner stops it with the command.
    const behind = await world.owner.dm('please take the third task of this morning');
    const reply = await world.owner.reply(behind, 'and please keep the list of this morning sorted');
    await world.catchUp();
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.equal(world.session(behind).waiting.length, 2);
    await world.owner.reply(behind, '!stop');
    await world.catchUp();
    assert.deepEqual(
      cards(world, behind).slice(1),
      [endedActivity('cancelled'), cancelledBeforeStart(1)],
      world.transcript(behind),
    );
    assert.equal(saying(world, behind, DROPPED).length, 1, world.transcript(behind));

    // A fourth has its slot and its agent is being started when the owner stops it.
    agent.release();
    await world.catchUp();
    const open = world.driver.holdNextOpen();
    const starting = await world.owner.dm('please take the fourth task of this morning');
    await world.catchUp();
    assert.equal(world.session(starting).phase, 'starting', world.transcript(starting));
    await world.owner.click(at(world, starting, 2), ACTIONS.stop);
    open();
    await world.catchUp();
    assert.deepEqual(
      cards(world, starting).slice(1),
      [endedActivity('cancelled'), cancelledBeforeStart(0)],
      world.transcript(starting),
    );
    assert.deepEqual(handed(world, starting), [], 'the agent that had been starting was told nothing');
    assert.equal(agentOf(world, starting).closed, true);

    // None of the three began, so none can be continued: no card offers it, nobody is called,
    // and nothing waits.
    for (const task of [alone, behind, starting]) {
      const where = world.transcript(task);
      assert.deepEqual(at(world, task, -1).buttons, [], where);
      assert.ok(!buttonsIn(world, task).includes(ACTIONS.resume), where);
      assert.ok(!buttonsIn(world, task).includes(ACTIONS.startFresh), where);
      assert.equal(world.mentions(task), 0, where);
      assert.equal(world.session(task).phase, 'dormant', where);
      assert.deepEqual(world.session(task).waiting, [], where);
    }
    assert.deepEqual(
      world.driver.opened.map((spec) => spec.sessionId),
      [world.session(first).id, world.session(starting).id],
      'no agent was opened for a task that was cancelled in the queue',
    );

    // A later message in the thread of a cancelled task starts a task of its own: its agent is
    // new, and is handed that message and nothing of what was cancelled.
    const again = await world.owner.reply(behind, 'please take the third task after all, without the list');
    await world.catchUp();
    assert.equal(agentOf(world, behind).spec.resume, undefined);
    assert.deepEqual(handed(world, behind), [again.text]);
  });

  it('A stop of the owner says how many waiting replies it took back: behind a turn that is being stopped, and in a task that waits for a slot to go on with its conversation.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    world.driver.scriptNext(ignoresInterrupt(STEP));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id, agentSessionId } = world.session(task);
    assert.ok(agentSessionId);

    // The owner stops the turn, and the agent takes its time to go. Two replies arrive meanwhile
    // and wait for the agent that follows; then the owner stops once more.
    await world.owner.click(at(world, task, 2), ACTIONS.stop);
    const replies = [
      await world.owner.reply(task, 'and please name every author in the change log'),
      await world.owner.reply(task, 'and please put the breaking changes first'),
    ];
    for (const reply of replies) assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], reply.text);
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      replies.map((reply) => reply.text),
    );
    await world.owner.reply(task, '!stop');
    assert.deepEqual(world.session(task).waiting, []);
    agentOf(world, task).giveUp();
    await world.catchUp();

    // The thread says once that the task stopped, and that the two replies went with it.
    const stopped = at(world, task, -1);
    assert.deepEqual(stopped.card, stoppedCard('owner', id, 0, { dropped: 2 }), world.transcript(task));
    assert.equal(saying(world, task, DROPPED).length, 1, world.transcript(task));
    assert.match(stopped.text, /중지할 때 대기 중이던 메시지 2개는 취소했습니다/);
    assert.equal(world.mentions(task), 0);

    // Continuing goes on with the conversation, and with nothing of what was taken back.
    await world.owner.click(stopped, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));

    // Another task takes the one slot. Two replies in the first thread wait for it, and the
    // owner stops that wait: the task has a conversation to go on with, so it reads as stopped,
    // with the two replies it took back.
    const busy = answersWhenReleased('The other task of this morning is done.');
    world.driver.scriptNext(busy.script);
    await world.owner.dm('please take another task while the change log rests');
    await world.catchUp();
    await world.owner.reply(task, 'and please link every entry to its commit');
    await world.owner.reply(task, 'and please leave the dates as they are');
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(
      cards(world, task).slice(-2),
      [endedActivity('cancelled'), stoppedCard('owner', id, 0, { dropped: 2 })],
      world.transcript(task),
    );
    assert.deepEqual(world.session(task).waiting, []);
    assert.equal(saying(world, task, DROPPED).length, 2, world.transcript(task));
  });

  it('A stop of the owner that follows the death of the agent says what it took back: a reply that waited while the agent was going away is named on the card of the death.', async () => {
    // The driver takes its time to remove the processes of an agent that has died.
    const world = await createWorld({ driver: { holdEnd: true } });
    world.driver.scriptNext(diesWith(DEATH));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id, agentSessionId } = world.session(task);
    assert.ok(agentSessionId);
    const dying = agentOf(world, task);
    assert.equal(dying.dead, true);
    assert.equal(dying.streamEnded, false, 'the agent is still going away');
    const before = cards(world, task);

    // A reply arrives meanwhile. It has its receipt, and waits for the agent that follows.
    const reply = await world.owner.reply(task, 'and please name every author in the change log');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );

    // The owner stops, which takes the reply back. Then the agent is gone.
    await world.owner.reply(task, '!stop');
    assert.deepEqual(world.session(task).waiting, []);
    await world.catchUp();
    assert.deepEqual(cards(world, task), before, 'nothing is said before the agent has ended');
    dying.releaseEnd();
    await world.catchUp();

    // The thread says once that the agent died, and on that card that the reply went with the stop.
    const died = at(world, task, -1);
    assert.deepEqual(
      died.card,
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0, dropped: 1 }), IDS.owner),
      world.transcript(task),
    );
    assert.deepEqual(cards(world, task).slice(0, -1), before, world.transcript(task));
    assert.match(died.text, /중지할 때 대기 중이던 메시지 1개는 취소했습니다/);
    assert.equal(saying(world, task, DROPPED).length, 1, world.transcript(task));
    assert.equal(world.mentions(task), 1);
    assert.equal(world.session(task).phase, 'dormant');

    // Continuing goes on with the conversation, and with nothing of what was taken back.
    await world.owner.click(died, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
  });
});

// ----------------------------------------------------------------------------- a turn that is cut

describe('A turn that is cut', SUITE, () => {
  it('A reply that was handed to the agent in the middle of a turn is named as possibly unread when that turn is cut, by a stop of the owner, by the turn limit or by the death of the agent, and is not named when the turn went on to its end by itself.', async () => {
    const LIMIT = 5 * MIN;
    const world = await createWorld({ limits: { turnTimeoutMin: LIMIT / MIN } });
    const agent = playedByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id } = world.session(task);

    /** The owner writes into the turn that runs: the message has its receipt, and the agent has the message. */
    const duringTheTurn = async (text: string): Promise<void> => {
      const reply = await world.owner.reply(task, text);
      assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], text);
      assert.equal(handed(world, task).at(-1), text);
      assert.deepEqual(world.session(task).waiting, [], 'the reply went to the agent and does not wait');
    };
    /** The owner continues with the button of the last card, and a turn runs again. */
    const goOn = async (): Promise<void> => {
      await world.owner.click(at(world, task, -1), ACTIONS.resume);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running', world.transcript(task));
    };

    // The owner stops the turn.
    await duringTheTurn('and please mention the new command line as well');
    await world.owner.click(at(world, task, 2), ACTIONS.stop);
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      stoppedCard('owner', id, 0, { unread: 1 }),
      world.transcript(task),
    );
    assert.match(
      at(world, task, -1).text,
      /에이전트에 넘긴 메시지 1개는 읽히기 전에 턴이 끝났을 수 있습니다/,
    );

    // The turn runs into its limit.
    await goOn();
    await duringTheTurn('and please keep the entries of last year as they are');
    await world.advance(LIMIT + 1000);
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(stoppedCard('timeout', id, 0, { unread: 1 }), IDS.owner),
      world.transcript(task),
    );

    // The agent dies.
    await goOn();
    await duringTheTurn('and please write the dates the way the last release did');
    await duringTheTurn('and please leave out the commits that only touch tests');
    agentOf(world, task).die(DEATH);
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(diedCard(DEATH, id, { lost: false, undelivered: 0, unread: 2 }), IDS.owner),
      world.transcript(task),
    );

    // The agent is gone without a word of its driver: the stream of its events just ends.
    await goOn();
    await duringTheTurn('and please sort the entries by the day they were merged');
    await agentOf(world, task).port.close();
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(diedCard('', id, { lost: false, undelivered: 0, unread: 1 }), IDS.owner),
      world.transcript(task),
    );
    assert.equal(saying(world, task, UNREAD).length, 4, world.transcript(task));

    // The turn goes on to its end by itself: the agent took the reply, and nothing is said of it.
    await goOn();
    await duringTheTurn('and please add a line about the two new settings');
    agent.answer(task, 'The change log is up to date, the two new settings included.');
    await world.catchUp();
    assert.equal(at(world, task, -1).text, 'The change log is up to date, the two new settings included.');
    assert.equal(world.session(task).phase, 'idle', world.transcript(task));

    // Neither is it said of the next turn, which is stopped with nothing handed to it meanwhile.
    await world.owner.reply(task, 'please read the change log once more for typing mistakes');
    await world.catchUp();
    await world.owner.click(at(world, task, -1), ACTIONS.stop);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', id, 0), world.transcript(task));
    assert.equal(saying(world, task, UNREAD).length, 4, world.transcript(task));
  });

  it('A reply that the stop of the owner took from the agent before the agent read it is named as possibly unread also where the turn still ends with its answer and not as interrupted.', async () => {
    const ANSWER = 'The change log is up to date as far as it was asked for.';
    const world = await createWorld();
    // The agent is about to end its turn when the stop arrives: it takes in nothing more, writes
    // its answer and ends the turn by itself.
    world.driver.script(
      eachSend(async (session) => {
        session.emit({ type: 'turn_start' });
        await session.interrupted();
        session.emit({ type: 'text', text: ANSWER });
        endTurn(session);
      }),
    );
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id } = world.session(task);
    const agent = agentOf(world, task);

    // The owner writes into the turn that runs, and then stops it.
    const reply = await world.owner.reply(task, 'and please mention the new command line as well');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.deepEqual(handed(world, task), [PROMPT, reply.text]);
    await world.owner.click(at(world, task, 2), ACTIONS.stop);
    await world.catchUp();

    // The stop took the reply from the agent, which had not read it, and the turn ended all the
    // same the way a turn ends that has taken in everything.
    assert.deepEqual(takenUnread(agent), [reply.text]);
    assert.deepEqual(agent.emitted.at(-1), { type: 'turn_end', outcome: 'completed' });

    // The thread has the answer of the turn, and the card of the stop names the reply.
    assert.equal(at(world, task, -2).text, ANSWER, world.transcript(task));
    assert.deepEqual(
      at(world, task, -1).card,
      stoppedCard('owner', id, 0, { unread: 1 }),
      world.transcript(task),
    );
    assert.equal(saying(world, task, UNREAD).length, 1, world.transcript(task));
  });

  it('Replies that waited with a task for its agent are named as possibly unread when the first turn of the task is cut: the agent has them while the turn runs that the first message began.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const earlier = answersWhenReleased('The task of this morning is done.');
    world.driver.scriptNext(earlier.script);
    playedByHand(world);
    await world.owner.dm('please take the first task of this morning');
    await world.catchUp();

    // One turn may run. A second task waits for the slot, and two replies wait with it.
    const task = await world.owner.dm(PROMPT);
    const replies = [
      await world.owner.reply(task, 'and please name every author in the change log'),
      await world.owner.reply(task, 'and please put the breaking changes first'),
    ];
    await world.catchUp();
    for (const reply of replies) assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], reply.text);
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));

    // The slot is free. The agent of the task starts and is handed all three: the first begins
    // its turn, and the replies are with the agent for it to take in as the turn goes on.
    earlier.release();
    await world.catchUp();
    const { id } = world.session(task);
    const agent = agentOf(world, task);
    assert.equal(world.session(task).phase, 'running', world.transcript(task));
    assert.deepEqual(handed(world, task), [PROMPT, ...replies.map((reply) => reply.text)]);
    assert.deepEqual(
      agent.untaken.map((sent) => sent.text),
      replies.map((reply) => reply.text),
    );

    // The owner stops the turn before the agent took the replies in: the stop takes them from it.
    const working = world
      .thread(task)
      .find((seen) => seen.buttons.some((button) => button.actionId === ACTIONS.stop));
    assert.ok(working, world.transcript(task));
    await world.owner.click(working, ACTIONS.stop);
    await world.catchUp();
    assert.deepEqual(
      takenUnread(agent),
      replies.map((reply) => reply.text),
    );

    // The thread says that the task stopped, and that the two replies may not have been read.
    assert.deepEqual(
      at(world, task, -1).card,
      stoppedCard('owner', id, 0, { unread: 2 }),
      world.transcript(task),
    );
    assert.match(at(world, task, -1).text, /메시지 2개는 읽히기 전에 턴이 끝났을 수 있습니다/);
  });

  it('An agent whose stream of events ends in the middle of a turn is told as dead, with the way to continue, and continuing resumes its conversation.', async () => {
    const world = await createWorld();
    world.driver.scriptNext(answersWhenReleased('The change log is up to date.').script);
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const stored = world.session(task);
    assert.ok(stored.agentSessionId);
    assert.equal(stored.phase, 'running');
    const working = at(world, task, 2);
    assert.ok(working.buttons.some((button) => button.actionId === ACTIONS.stop));

    // The process of the agent is gone and its driver has no word about why: the stream of its
    // events just ends, in the middle of the turn.
    await agentOf(world, task).port.close();
    await world.catchUp();

    // The owner is called and told that the agent died, once, and how to go on.
    const died = at(world, task, -1);
    assert.deepEqual(
      died.card,
      withMention(diedCard('', stored.id, { lost: false, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.deepEqual(
      died.buttons.map((button) => button.actionId),
      [ACTIONS.resume],
    );
    assert.equal(world.mentions(task), 1);
    assert.equal(at(world, task, 2).ref?.ts, working.ref?.ts);
    assert.deepEqual(at(world, task, 2).buttons, [], 'the message of the turn that is over offers no stop');
    assert.equal(world.session(task).phase, 'dormant');

    // Once: a bridge that dies and starts again has nothing to add.
    const told = world.transcript(task);
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);

    // The way on resumes the conversation the agent had.
    await world.owner.click(died, ACTIONS.resume);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, stored.agentSessionId);
    assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
    assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
  });
});

// ----------------------------------------------------------------------------- messages that are kept, and messages that are not

describe('A message the session keeps, and one it cannot keep', SUITE, () => {
  it('A reply to a task whose conversation is lost is kept, and the notice that says so still reaches the thread when the process dies before the notice has left.', async () => {
    const world = await createWorld();
    world.driver.scriptNext(diesWith(DEATH, false));
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id } = world.session(task);
    assert.equal(world.session(task).phase, 'failed', world.transcript(task));
    const before = cards(world, task);
    assert.deepEqual(
      before.at(-1),
      withMention(diedCard(DEATH, id, { lost: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );

    // The owner replies. The reply has its receipt and is kept; the notice about it waits for
    // its second behind the card that was just posted, and the process dies.
    const reply = await world.owner.reply(task, 'and please start with the entries of this month');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    assert.deepEqual(cards(world, task), before, 'the notice has not left yet');
    await world.crash();
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [reply.text],
    );

    // The next start delivers the notice, once: the reply waits, and starting afresh begins with it.
    await world.start();
    await world.catchUp();
    assert.deepEqual(cards(world, task), [...before, notices.cannotContinue(id, 1)], world.transcript(task));
    const notice = at(world, task, -1);
    assert.deepEqual(
      notice.buttons.map((button) => button.actionId),
      [ACTIONS.startFresh],
    );
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.deepEqual(cards(world, task), [...before, notices.cannotContinue(id, 1)]);

    await world.owner.click(notice, ACTIONS.startFresh);
    await world.catchUp();
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [reply.text]);
    assert.equal(at(world, task, -1).text, echo(reply), world.transcript(task));
  });

  it('A reply that arrives after the thread of a task was found gone is not kept: the task rests with nothing waiting, and its record goes when it is old.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(echo));
    // The agent of the task takes its time to start, and in the end cannot be started.
    world.driver.failNextOpen(new Error('The agent of this scenario cannot be started today.'));
    const open = world.driver.holdNextOpen();
    // The chat service says that the place of the first thing the bridge posts into the thread
    // is not there: the thread is gone as far as the bridge can tell.
    world.chat.failNext('post', new ChatError('gone', 'thread_not_found'));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'starting', world.transcript(task));
    assert.deepEqual(world.session(task).waiting, [], 'what waited went with the thread');

    // A reply arrives all the same, while the agent is still being started.
    const reply = await world.owner.reply(task, 'and please name every author in the change log');
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
    open();
    await world.catchUp();

    // The task is at rest. Nothing waits in a thread nobody can be told anything in, and nothing
    // was said there.
    const record = world.session(task);
    assert.equal(record.phase, 'dormant', world.transcript(task));
    assert.deepEqual(record.waiting, [], world.transcript(task));
    assert.equal(world.mentions(task), 0);
    assert.deepEqual(world.driver.sessions, [], 'no agent ever started');

    // A record that holds nothing is not kept for ever: the next start after its time removes it.
    await world.sleep(SESSION_RETENTION_MS + MIN, 'hold');
    await world.crash();
    await world.start();
    assert.throws(() => world.session(task), /no session lives in the thread/);
  });
});

// ----------------------------------------------------------------------------- a continue that has nothing to continue

describe('A continue that has nothing to continue', SUITE, () => {
  it('A continue for a task whose first turn was cut before its agent knew a conversation says that there is nothing to continue and opens no agent, and a new message in the thread starts the task.', async () => {
    const world = await createWorld();
    world.driver.scriptNext(silentSoFar);
    world.driver.script(plainAnswer(echo));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // The task was handed to its agent, which has not said a word when the process dies.
    assert.equal(world.session(task).phase, 'running', world.transcript(task));
    assert.deepEqual(handed(world, task), [PROMPT]);
    assert.deepEqual(agentOf(world, task).emitted, []);
    await world.crash();
    const { id, agentSessionId, waiting } = world.session(task);
    assert.equal(agentSessionId, undefined, 'the record knows no conversation');
    assert.deepEqual(waiting, [], 'and holds no message: the task was handed over');

    // The next start says that a turn was interrupted, and offers to continue.
    await world.start();
    await world.catchUp();
    const notice = at(world, task, -1);
    assert.deepEqual(
      notice.card,
      withMention(restartCard(id, { cut: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);

    // The owner presses it. No agent would know what to go on with: the thread says so, and
    // nothing is started.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    const answer = at(world, task, -1);
    assert.deepEqual(answer.card, notices.nothingToContinue(), world.transcript(task));
    assert.deepEqual(answer.buttons, []);
    assert.equal(answer.mentionsOwner, false);
    assert.equal(world.driver.opened.length, 1, 'no agent was opened for the continue');
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);

    // A second press is answered the same, and starts as little.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.nothingToContinue(), world.transcript(task));
    assert.equal(world.driver.opened.length, 1);

    // A new message in the thread starts the task: its agent is new, and is handed that message.
    const again = await world.owner.reply(task, 'please bring the change log up to date after all');
    await world.catchUp();
    assert.equal(world.driver.opened.length, 2);
    assert.equal(agentOf(world, task).spec.resume, undefined);
    assert.deepEqual(handed(world, task), [again.text]);
    assert.equal(at(world, task, -1).text, echo(again), world.transcript(task));
  });

  it('A continue on an older card of a task that was cancelled since says that there is nothing to continue: no agent is opened for it, also when a slot is free, and nothing waits.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const busy = answersWhenReleased('The task of this morning is done.');
    world.driver.script(busy.script);
    const first = await world.owner.dm('please take the first task of this morning');
    await world.catchUp();

    // One turn may run. A second task waits for the slot when the process dies, and the next
    // start tells its thread that its message is kept and offers to continue.
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));
    await world.crash();
    await world.start();
    await world.catchUp();
    const { id } = world.session(task);
    const notice = at(world, task, -1);
    assert.deepEqual(
      notice.card,
      withMention(restartCard(id, { cut: false, undelivered: 1 }), IDS.owner),
      world.transcript(task),
    );

    // The first task goes on and takes the one slot again. The second is continued, and waits.
    await world.owner.click(at(world, first, -1), ACTIONS.resume);
    await world.catchUp();
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'queued', world.transcript(task));
    assert.deepEqual(
      world.session(task).waiting.map((waits) => waits.text),
      [PROMPT],
    );

    // The owner cancels it there: nothing of it ever reached an agent, and nothing waits.
    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, cancelledBeforeStart(0), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    assert.equal(world.session(task).agentSessionId, undefined);

    // The notice of the start still shows its button. Pressed now, it finds nothing to continue.
    const opened = world.driver.opened.length;
    assert.deepEqual(actionIds(stillAt(world, task, notice)), [ACTIONS.resume]);
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.nothingToContinue(), world.transcript(task));
    assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);

    // Nothing was left waiting for the slot either: when it is free, no agent is opened.
    const told = world.transcript(task);
    busy.release();
    await world.catchUp();
    assert.equal(world.session(first).phase, 'idle', world.transcript(first));
    assert.equal(world.driver.opened.length, opened, 'no agent was opened for the continue');
    assert.equal(world.transcript(task), told);
    assert.deepEqual(
      world.driver.opened.map((spec) => spec.sessionId).filter((sessionId) => sessionId === id),
      [],
      'no agent was ever opened for the task that was cancelled',
    );
  });
});

// ----------------------------------------------------------------------------- the card of a request that was decided

describe('The card of a request that was decided', SUITE, () => {
  /** The buttons of a request that waits for the owner. */
  const ASKING = [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto];

  it('A request the owner denied reads as denied and has no buttons after the next start, when the process died before the line that replaces its card had left.', async () => {
    const world = await createWorld();
    const request = editRequest(world.files.inside);
    world.driver.script(oneApproval(request));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = at(world, task, -1);
    assert.deepEqual(actionIds(card), ASKING, world.transcript(task));
    assert.equal(card.mentionsOwner, true);

    // The owner denies. The record says so at once; the line that replaces the card waits for
    // its second behind the card that was just posted, and the process dies.
    const click = await world.owner.click(card, ACTIONS.deny);
    assert.equal(world.store.getApproval(click.button.value)?.state, 'denied');
    assert.deepEqual(actionIds(stillAt(world, task, card)), ASKING, 'the line has not left yet');
    await world.crash();

    // The next start sends it: the card says how the request ended, and asks nobody any more.
    await world.start();
    await world.catchUp();
    const decided = stillAt(world, task, card);
    assert.deepEqual(decided.card, approvalResolved('denied', request.summary), world.transcript(task));
    assert.deepEqual(decided.buttons, []);
    assert.equal(decided.mentionsOwner, false);
    assert.equal(decided.updates, 1, 'the card was replaced once');
    assert.equal(world.store.getApproval(click.button.value)?.state, 'denied');

    // Once: a bridge that dies and starts again has nothing to add.
    const told = world.transcript(task);
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);
    assert.equal(stillAt(world, task, card).updates, 1);
    assert.deepEqual(world.store.listPendingPosts(), []);
  });

  it('A request that an ordered stop cancelled while the chat service was down reads as cancelled and has no buttons after the next start.', async () => {
    const world = await createWorld();
    const request = editRequest(world.files.inside);
    world.driver.script(oneApproval(request));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const { id } = world.session(task);
    const card = at(world, task, -1);
    assert.deepEqual(actionIds(card), ASKING, world.transcript(task));
    const approvalId = card.buttons[0]?.value ?? '';

    // The chat service takes nothing while the bridge goes down. The session cancels the request
    // as it stops, and the time the stop has to send runs out.
    const chat = chatOutage(world);
    assert.equal(await world.stop(), 0);
    chat.end();
    assert.equal(world.store.getApproval(approvalId)?.state, 'cancelled');
    assert.deepEqual(actionIds(stillAt(world, task, card)), ASKING, 'the card still offers its buttons');

    // The next start sends what the stop could not: the card says that the request is over.
    await world.start();
    await world.catchUp();
    const decided = stillAt(world, task, card);
    assert.deepEqual(decided.card, approvalResolved('cancelled', request.summary), world.transcript(task));
    assert.deepEqual(decided.buttons, []);
    assert.equal(decided.updates, 1, 'the card was replaced once');
    // Under it the thread says what ended the request: the shutdown stopped the task.
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(stoppedCard('shutdown', id, 0), IDS.owner),
      world.transcript(task),
    );

    // Once: a bridge that dies and starts again has nothing to add.
    const told = world.transcript(task);
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.equal(world.transcript(task), told);
    assert.equal(stillAt(world, task, card).updates, 1);
    assert.deepEqual(world.store.listPendingPosts(), []);
  });
});
