/**
 * Limit scenarios: more work than the machine takes at once, and the limits the bridge enforces.
 *
 * Slots and the queue (`sessions.ts`, "Slots"), a task that waits and is stopped or taken back,
 * the agent that is idle, the time of a turn, the tokens of a day (`session.ts`, `usage.ts`) and
 * when the end of a turn mentions the owner. Every scenario plays what the owner does and what
 * the agent does, and looks at what the owner sees in the thread and at what reached the agent.
 *
 * A limit is a moment: where a scenario says that something happens after a time, it looks one
 * millisecond before that time and at it. The clock is therefore moved to moments (`advanceTo`),
 * and `catchUp`, which moves it by as much as the outbox needs, is kept out of those stretches.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import {
  ACTIONS,
  activityCard,
  agentFailures,
  cancelledBeforeStart,
  cardMessage,
  controlCard,
  endedActivity,
  errorCard,
  finishedActivity,
  notices,
  openFailedCard,
  restartCard,
  stoppedCard,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import type { Card, Mode, TurnOutcome } from '../../src/core/types.ts';
import { weightedTokens } from '../../src/core/usage.ts';
import { OPEN_TIMEOUT_MS } from '../../src/runtime.ts';
import {
  approvalTurn,
  eachSend,
  endTurn,
  oneApproval,
  type Script,
  type ScriptedSession,
  type Usage,
} from '../fakes/fake-driver.ts';
import {
  createWorld,
  editRequest,
  endScenario,
  IDS,
  type Place,
  SEND_INTERVAL_MS,
  type Seen,
  type Sent,
  type World,
} from './harness.ts';

/**
 * No scenario may hang: every wait in here is driven by the scenario. The time is that of a
 * suite as a whole, so no scenario in it can take longer, and each inherits it as its own limit.
 */
const SUITE = { timeout: 15_000 };

/**
 * Long enough for the latest state of every activity message to be shown: an edit of one waits
 * at most a few seconds for its turn (`outbox.ts`, the activity lane), and `catchUp` does not
 * wait for it.
 */
const ACTIVITY_SHOWN_MS = 10_000;

/** What a turn of the agent reports that it used, unless the scenario says otherwise. */
const USED: Usage = { inputTokens: 100, outputTokens: 20 };

const FIRST = 'please tidy the changelog of the first release';
const SECOND = 'please sort the imports of the second module';
const THIRD = 'please rename the helpers of the third package';
const FOLLOW_UP = 'and keep the oldest entries of it where they are';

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

/** A message somebody wrote, as its thread shows it now. */
function seenOf(world: World, sent: Sent): Seen {
  const seen = world.thread(sent).find((each) => each.ref?.ts === sent.ref.ts);
  assert.ok(seen, `the thread does not show the message at ${sent.ref.ts}:\n${world.transcript(sent)}`);
  return seen;
}

/** What the bridge said in a thread, in order: its cards and its texts. */
function said(world: World, place: Place): Seen[] {
  return world.thread(place).filter((seen) => seen.by === 'bridge');
}

/** The header of a task, as the bridge draws it for the default project of the world. */
function headerCard(world: World, task: Place, mode: Mode = 'ask'): Card {
  const project = world.project();
  return controlCard({
    sessionId: world.session(task).id,
    agent: 'claude',
    machine: world.config.machine.name,
    cwd: project.cwd,
    project: project.alias,
    home: world.home,
    mode,
    autoAvailable: true,
  });
}

/** The activity message of a task that waits for a slot: its place, and how long it has waited. */
function waitingCard(world: World, task: Place, position: number, waitedMs = 0, mode: Mode = 'ask'): Card {
  return activityCard({
    sessionId: world.session(task).id,
    mode,
    phase: 'queued',
    steps: [],
    elapsedMs: waitedMs,
    queuedPosition: position,
  });
}

/** The last state of the activity message of a turn that took no step. */
function turnCard(outcome: TurnOutcome, durationMs: number, usage: Usage = USED): Card {
  return finishedActivity({
    outcome,
    durationMs,
    stepCount: 0,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  });
}

/** The notice of a day whose tokens are used up, for the messages that wait in the task of `place`. */
function capNotice(world: World, place: Place, usedTokens: number, kept: number): Card {
  return notices.dailyCapReached(usedTokens, world.limits.dailyTokenCap, {
    sessionId: world.session(place).id,
    undelivered: kept,
  });
}

// ----------------------------------------------------------------------------- what the agent does

/** The text of a message: one the agent was sent, or one that waits in a session. */
const textOf = (message: { text: string }): string => message.text;

/** What the agent of these scenarios answers when it was handed `texts`, in that order. */
const answerTo = (...texts: string[]): string => `Done as asked: ${texts.join(' Then: ')}`;

type Worker = {
  script: Script;
  /**
   * Let every turn that is working answer and complete, or only the turn of the session `only`.
   * The answer names every message the turn was handed, in order. `usage` is what the turn
   * reports as it ends.
   */
  finish(usage?: Usage, only?: string): void;
  /** Every turn that is working reports what it used so far, and works on. */
  report(usage: Usage): void;
  /** How many turns are working. */
  working(): number;
};

/**
 * An agent whose every turn works until the scenario lets it finish. A turn the bridge
 * interrupts meanwhile ends as interrupted.
 */
function worker(): Worker {
  const turns = new Map<string, { session: ScriptedSession; finish(usage: Usage): void }>();
  const script = eachSend(async (session, message) => {
    const id = session.spec.sessionId;
    session.emit({ type: 'turn_start' });
    let finish: (usage: Usage) => void = () => {};
    const finished = new Promise<Usage>((resolve) => {
      finish = resolve;
    });
    const turn = { session, finish };
    turns.set(id, turn);
    let ended: Usage | 'interrupted';
    try {
      ended = await Promise.race([finished, session.interrupted().then(() => 'interrupted' as const)]);
    } finally {
      if (turns.get(id) === turn) turns.delete(id);
    }
    if (ended === 'interrupted') {
      endTurn(session, 'interrupted', USED);
      return;
    }
    const handed = [message, ...session.takeJoined()].map(textOf);
    session.emit({ type: 'text', text: answerTo(...handed) });
    endTurn(session, 'completed', ended);
  });
  return {
    script,
    finish(usage = USED, only) {
      for (const [id, turn] of [...turns]) {
        if (only === undefined || only === id) turn.finish(usage);
      }
    },
    report(usage) {
      for (const { session } of turns.values()) session.emit({ type: 'usage', ...usage });
    },
    working: () => turns.size,
  };
}

/** The agent that was opened last for the task of a thread. */
function agentOf(world: World, task: Place): ScriptedSession {
  return world.driver.session(world.session(task).id);
}

/** The session ids of every open the driver was asked for, oldest first. */
function opens(world: World): string[] {
  return world.driver.opened.map((spec) => spec.sessionId);
}

/**
 * How many agents the driver holds: the sessions whose processes it has not removed, and the
 * opens it has not answered. That is what a slot stands for (`sessions.ts`, "Slots").
 */
function agentsHeld(world: World): number {
  return (
    world.driver.sessions.filter((session) => !session.streamEnded).length + world.driver.opening().length
  );
}

type SlotWatch = {
  /** `script`, which also counts the agents at the moment each of them starts. */
  script: Script;
  /** Fails when the driver holds more agents than the machine has slots, now or when one started. */
  kept(when: string): void;
};

/**
 * Watch that the driver never holds more agents than the machine has slots. An agent starts
 * inside `open`, which is the moment at which there are most of them: the watch looks then, and
 * whenever the scenario asks.
 */
function watchSlots(world: World, script: Script): SlotWatch {
  const slots = world.limits.maxRunningTurns;
  const breaches: string[] = [];
  const look = (when: string): void => {
    const held = agentsHeld(world);
    if (held > slots) breaches.push(`${when} the driver held ${held} agents, and the machine has ${slots}`);
  };
  return {
    script: (session) => {
      look(`when the agent of ${session.spec.sessionId} started`);
      return script(session);
    },
    kept(when) {
      look(when);
      assert.deepEqual(breaches, []);
    },
  };
}

// ----------------------------------------------------------------------------- time

/** Move the clock to `time`, which must not lie behind. */
async function advanceTo(world: World, time: number): Promise<void> {
  const ahead = time - world.clock.now();
  assert.ok(ahead >= 0, `the clock is ${-ahead} ms past the moment the scenario wants to look at`);
  await world.advance(ahead);
}

// ----------------------------------------------------------------------------- slots

describe('More tasks than the machine has slots', SUITE, () => {
  it('With one slot a second task is accepted and shows its place in the queue, and starts by itself when the turn of the first is over.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    await world.catchUp();
    assert.equal(world.session(first).phase, 'running');

    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    slots.kept('with a second task at hand');

    // Accepted: the receipt and the header. It waits, and says where in the queue it stands.
    assert.deepEqual(at(world, second, 0).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(
      outline(world.thread(second)),
      ['owner text', 'bridge card', 'bridge card'],
      world.transcript(second),
    );
    assert.deepEqual(at(world, second, 1).card, headerCard(world, second));
    const waiting = at(world, second, 2);
    assert.deepEqual(waiting.card, waitingCard(world, second, 1));
    assert.deepEqual(actionIds(waiting), [ACTIONS.stop, ACTIONS.setAuto]);
    assert.deepEqual(opens(world), [world.session(first).id], 'no agent is opened for a task that waits');

    // The turn of the first task is over. Its agent is idle, and is closed for the task that waits.
    const freed = world.clock.now();
    agent.finish();
    await world.catchUp();
    slots.kept('when the first turn was over');

    assert.equal(at(world, first, -1).text, answerTo(FIRST), world.transcript(first));
    assert.equal(agentOf(world, first).closed, true, 'the idle agent made room');
    assert.equal(world.session(first).phase, 'dormant');
    assert.deepEqual(opens(world), [world.session(first).id, world.session(second).id]);
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);
    assert.equal(world.session(second).phase, 'running');

    const ended = world.clock.now();
    agent.finish();
    await world.catchUp();
    slots.kept('when the second turn was over');

    // The message that showed the wait ends with the numbers of the turn, which began when the slot was free.
    assert.deepEqual(
      outline(world.thread(second)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(second),
    );
    assert.equal(at(world, second, 2).ref?.ts, waiting.ref?.ts);
    assert.deepEqual(at(world, second, 2).card, turnCard('completed', ended - freed));
    assert.equal(at(world, second, 3).text, answerTo(SECOND));
    assert.equal(world.mentions(first) + world.mentions(second), 0, 'a wait in the queue notifies nobody');
  });

  it('Three tasks start in the order they came, and a task that waits is shown its place as it moves up.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const queuedAt = world.clock.now();
    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    const third = await world.owner.dm(THIRD);
    await world.catchUp();
    slots.kept('with three tasks at hand');

    assert.equal(world.session(first).phase, 'running');
    assert.deepEqual(at(world, second, 2).card, waitingCard(world, second, 1), world.transcript(second));
    assert.deepEqual(at(world, third, 2).card, waitingCard(world, third, 2), world.transcript(third));

    // The first turn is over: the second task starts, and the third is next in line.
    const movedAt = world.clock.now();
    agent.finish();
    await world.catchUp();
    await world.advance(ACTIVITY_SHOWN_MS);
    slots.kept('when the first turn was over');

    assert.equal(world.session(second).phase, 'running');
    assert.equal(world.session(third).phase, 'queued');
    assert.deepEqual(
      at(world, third, 2).card,
      waitingCard(world, third, 1, movedAt - queuedAt),
      world.transcript(third),
    );

    agent.finish();
    await world.catchUp();
    slots.kept('when the second turn was over');
    assert.equal(world.session(third).phase, 'running');

    agent.finish();
    await world.catchUp();
    slots.kept('when the third turn was over');

    const tasks = [
      { task: first, prompt: FIRST },
      { task: second, prompt: SECOND },
      { task: third, prompt: THIRD },
    ];
    assert.deepEqual(
      opens(world),
      tasks.map(({ task }) => world.session(task).id),
    );
    for (const { task, prompt } of tasks) {
      assert.deepEqual(agentOf(world, task).sends.map(textOf), [prompt]);
      assert.equal(at(world, task, -1).text, answerTo(prompt), world.transcript(task));
    }
  });

  it('A reply to a task whose idle agent was closed for another task waits for a slot and then resumes its conversation.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    agent.finish();
    await world.catchUp();
    const closedForAnother = agentOf(world, first);
    assert.equal(world.session(first).phase, 'idle');

    // Another task takes the slot of the idle agent.
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    slots.kept('with the second task running');
    assert.equal(closedForAnother.closed, true);
    assert.equal(world.session(second).phase, 'running');

    // The owner goes on with the first task: the reply is taken, and waits for the slot.
    const reply = await world.owner.reply(first, FOLLOW_UP);
    await world.catchUp();
    slots.kept('with a reply to the first task at hand');
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(at(world, first, -1).card, waitingCard(world, first, 1), world.transcript(first));
    assert.equal(opens(world).length, 2, 'the reply opens no agent beside the one that runs');

    // The second turn is over: now its agent makes room, and the first conversation goes on.
    agent.finish();
    await world.catchUp();
    slots.kept('when the second turn was over');
    const resumed = agentOf(world, first);
    assert.notEqual(resumed, closedForAnother);
    assert.equal(resumed.spec.resume, closedForAnother.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP]);
    assert.equal(agentOf(world, second).closed, true);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, first, -1).text, answerTo(FOLLOW_UP), world.transcript(first));
    assert.equal(at(world, second, -1).text, answerTo(SECOND), world.transcript(second));
  });

  it('With two slots the agent that has been idle longest is the one that is closed for a new task.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 2 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    // Two tasks run side by side. The one that came second is done first, so it is idle longest.
    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    assert.equal(agent.working(), 2);
    agent.finish(USED, world.session(second).id);
    await world.catchUp();
    agent.finish(USED, world.session(first).id);
    await world.catchUp();
    slots.kept('with two idle agents');
    assert.equal(world.session(first).phase, 'idle');
    assert.equal(world.session(second).phase, 'idle');

    const third = await world.owner.dm(THIRD);
    await world.catchUp();
    slots.kept('with a third task at hand');

    assert.equal(agentOf(world, second).closed, true, 'the agent that was idle longest made room');
    assert.equal(agentOf(world, first).ended, false, 'the other idle agent stays open');
    assert.equal(world.session(third).phase, 'running');

    // The agent that stayed is still the one a reply goes to, at once.
    await world.owner.reply(first, FOLLOW_UP);
    assert.deepEqual(agentOf(world, first).sends.map(textOf), [FIRST, FOLLOW_UP]);
    assert.equal(opens(world).length, 3);
    slots.kept('with two turns running');
  });

  it('The slot of an agent that is being closed is free only when the driver has removed its processes.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 }, driver: { holdEnd: true } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    agent.finish();
    await world.catchUp();
    const closing = agentOf(world, first);

    // The idle agent is told to close for the second task, and its driver takes its time.
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    assert.equal(closing.closed, true);
    assert.equal(closing.streamEnded, false);
    assert.deepEqual(world.pending(), [`the end of ${world.session(first).id} is held (holdEnd)`]);
    slots.kept('while the first agent was being closed');
    assert.deepEqual(
      opens(world),
      [world.session(first).id],
      'the second agent waits for the first to be gone',
    );
    assert.deepEqual(at(world, second, 2).card, waitingCard(world, second, 1), world.transcript(second));

    closing.releaseEnd();
    await world.catchUp();
    slots.kept('when the first agent was gone');
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);

    // Nothing is left held back at the end of the scenario.
    agentOf(world, second).releaseEnd();
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, second, -1).text, answerTo(SECOND), world.transcript(second));
  });

  it('A reply that comes while its idle agent is being closed for another task is kept: it waits behind that task and then resumes the conversation.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    agent.finish();
    await world.catchUp();
    const closing = agentOf(world, first);
    // The driver of this agent will take its time to remove it.
    closing.holdEnd = true;

    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    assert.equal(closing.closed, true);
    assert.equal(closing.streamEnded, false);

    // In that moment the owner goes on with the first task.
    const reply = await world.owner.reply(first, FOLLOW_UP);
    await world.catchUp();
    slots.kept('while the first agent was being closed');
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(opens(world), [world.session(first).id]);

    // The agent is gone. The task that asked first goes first, and the reply says that it waits.
    closing.releaseEnd();
    await world.catchUp();
    slots.kept('when the first agent was gone');
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);
    assert.deepEqual(at(world, first, -1).card, waitingCard(world, first, 1), world.transcript(first));
    assert.equal(opens(world).length, 2);

    agent.finish();
    await world.catchUp();
    slots.kept('when the second turn was over');
    const resumed = agentOf(world, first);
    assert.notEqual(resumed, closing);
    assert.equal(resumed.spec.resume, closing.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP]);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, first, -1).text, answerTo(FOLLOW_UP), world.transcript(first));
  });

  it('An agent that does not open in time keeps its slot until its open has settled, so the next task never runs beside it.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);
    const release = world.driver.holdNextOpen();

    // The agent of the first task does not come up, and the bridge gives up on it.
    const first = await world.owner.dm(FIRST);
    await world.advance(OPEN_TIMEOUT_MS);
    await world.catchUp();
    const failed = at(world, first, -1);
    assert.deepEqual(
      failed.card,
      withMention(openFailedCard(agentFailures.open('timeout'), world.session(first).id, 1), IDS.owner),
      world.transcript(first),
    );
    assert.deepEqual(actionIds(failed), [ACTIONS.resume]);
    assert.deepEqual(world.driver.opening(), [world.session(first).id], 'the open is still out');

    // A second task comes. The slot is not free while that open can still bring an agent.
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    slots.kept('while the first open was still out');
    assert.deepEqual(opens(world), [world.session(first).id]);
    assert.deepEqual(at(world, second, 2).card, waitingCard(world, second, 1), world.transcript(second));

    // The agent arrives after all. It is closed at once, and only then the second task starts.
    release();
    await world.catchUp();
    slots.kept('when the late agent was gone');
    const late = world.driver.sessions[0];
    assert.equal(late?.spec.sessionId, world.session(first).id);
    assert.equal(late?.closed, true);
    assert.deepEqual(late?.sends, [], 'an agent the bridge gave up on is handed nothing');
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);

    // The first task lost nothing: the owner continues it, and it gets the slot when it is free.
    await world.owner.click(failed, ACTIONS.resume);
    agent.finish();
    await world.catchUp();
    slots.kept('when the first task ran after all');
    assert.deepEqual(agentOf(world, first).sends.map(textOf), [FIRST]);
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, first, -1).text, answerTo(FIRST), world.transcript(first));
  });

  it('When the task that runs is stopped, the task that waits takes its slot.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    assert.equal(world.session(second).phase, 'queued');

    // The owner stops the turn in progress with the button of its activity message.
    await world.owner.click(at(world, first, 2), ACTIONS.stop);
    await world.catchUp();
    slots.kept('when the first task was stopped');

    assert.deepEqual(
      at(world, first, -1).card,
      stoppedCard('owner', world.session(first).id, 0),
      world.transcript(first),
    );
    assert.equal(agentOf(world, first).closed, true);
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, second, -1).text, answerTo(SECOND), world.transcript(second));
  });

  it('Where the configuration names no number of slots the memory of the machine decides: with 8 GiB two tasks run at once and the third waits.', async () => {
    const world = await createWorld({ totalMemoryBytes: 8 * 2 ** 30 });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    world.driver.script(slots.script);

    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    const third = await world.owner.dm(THIRD);
    await world.catchUp();
    slots.kept('with three tasks at hand');

    assert.equal(agentsHeld(world), 2);
    assert.equal(world.session(first).phase, 'running');
    assert.equal(world.session(second).phase, 'running');
    assert.deepEqual(at(world, third, 2).card, waitingCard(world, third, 1), world.transcript(third));

    // Either turn that ends makes room for the third.
    agent.finish(USED, world.session(second).id);
    await world.catchUp();
    slots.kept('when one of the two turns was over');
    assert.deepEqual(agentOf(world, third).sends.map(textOf), [THIRD]);
    assert.equal(agentOf(world, second).closed, true);
    assert.equal(agentOf(world, first).turnRunning, true, 'the turn that still runs is left alone');
  });
});

// ----------------------------------------------------------------------------- a task that waits

describe('A task that waits for a slot', SUITE, () => {
  it('A task that is stopped while it waits gives its place up and says so, and is never started.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    world.driver.script(agent.script);

    const queuedAt = world.clock.now();
    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    const third = await world.owner.dm(THIRD);
    await world.catchUp();
    assert.deepEqual(at(world, third, 2).card, waitingCard(world, third, 2), world.transcript(third));

    // The owner stops the task that is next in line, with the button in its own thread.
    const stoppedAt = world.clock.now();
    await world.owner.click(at(world, second, 2), ACTIONS.stop);
    await world.catchUp();
    await world.advance(ACTIVITY_SHOWN_MS);

    assert.deepEqual(
      said(world, second).map((seen) => seen.card),
      [headerCard(world, second), endedActivity('cancelled'), cancelledBeforeStart(0)],
      world.transcript(second),
    );
    assert.deepEqual(at(world, second, 2).buttons, [], 'a wait that is over cannot be stopped again');
    assert.equal(world.mentions(second), 0, 'the owner asked for it and is not notified of it');
    assert.equal(world.session(second).phase, 'dormant');
    const stopped = world.transcript(second);

    // The place it gave up is the third task's now.
    assert.deepEqual(
      at(world, third, 2).card,
      waitingCard(world, third, 1, stoppedAt - queuedAt),
      world.transcript(third),
    );

    // The slot is free: the third task takes it, and the one that was stopped stays stopped.
    agent.finish();
    await world.catchUp();
    assert.deepEqual(agentOf(world, third).sends.map(textOf), [THIRD]);
    agent.finish();
    await world.catchUp();
    await world.advance(ACTIVITY_SHOWN_MS);
    assert.deepEqual(opens(world), [world.session(first).id, world.session(third).id]);
    assert.equal(world.transcript(second), stopped, 'nothing more happens in the thread of the stopped task');
  });

  it('"!stop all" stops the task that runs and the task that waits, and says how many.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    world.driver.script(agent.script);

    const began = world.clock.now();
    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    const running = agentOf(world, first);

    const stoppedAt = world.clock.now();
    const command = await world.owner.dm('!stop all');
    await world.catchUp();

    // The command is answered where it was typed, and each task says in its own thread that it stopped.
    assert.deepEqual(
      said(world, command).map((seen) => seen.card),
      [notices.stoppedAll(2)],
      world.transcript(command),
    );

    // The turn in progress was cut: interrupted, then closed.
    assert.deepEqual(
      running.calls.slice(-2),
      [{ method: 'interrupt', turnActive: true, dropped: [] }, { method: 'close' }],
      'the agent that ran',
    );
    assert.deepEqual(
      said(world, first).map((seen) => seen.card),
      [
        headerCard(world, first),
        turnCard('interrupted', stoppedAt - began),
        stoppedCard('owner', world.session(first).id, 0),
      ],
      world.transcript(first),
    );

    // The task that waited never started.
    assert.deepEqual(
      said(world, second).map((seen) => seen.card),
      [headerCard(world, second), endedActivity('cancelled'), cancelledBeforeStart(0)],
      world.transcript(second),
    );

    // Nothing runs and nothing waits: the slot that is free now starts nothing.
    await world.advance(60_000);
    assert.deepEqual(opens(world), [world.session(first).id]);
    assert.equal(agentsHeld(world), 0);
    assert.equal(world.session(first).phase, 'dormant');
    assert.equal(world.session(second).phase, 'dormant');
    assert.equal(world.mentions(first) + world.mentions(second) + world.mentions(command), 0);
  });

  it('A queued first message that is taken back withdraws the task as a whole, whether it is deleted, rewritten or corrected from auto to ask.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    world.driver.script(agent.script);

    // One task runs and keeps the only slot, so that every task after it waits.
    const blocker = await world.owner.dm(FIRST);
    await world.catchUp();

    type TakenBack = {
      how: string;
      prompt: string;
      /** The reply that waits behind the first message. */
      behind: string;
      /**
       * What the owner writes in the thread afterwards. None where the message is deleted: the
       * fake chat takes a thread whose first message was deleted for gone, so nothing can be
       * written or said in it any more.
       */
      later?: string;
      takeBack(first: Sent, prompt: string): Promise<Sent>;
    };
    const rows: TakenBack[] = [
      {
        how: 'deleted',
        prompt: 'please draft the notes of the release that was deleted',
        behind: 'and mention the people who reviewed the deleted draft',
        takeBack: (first) => world.owner.delete(first),
      },
      {
        how: 'rewritten',
        prompt: 'please draft the notes of the release that was rewritten',
        behind: 'and mention the people who reviewed the rewritten draft',
        later: 'please list what the rewritten draft is going to say',
        takeBack: (first) =>
          world.owner.edit(first, 'auto: please draft something else altogether for the release'),
      },
      {
        how: 'corrected from auto to ask',
        prompt: 'please draft the notes of the release that was corrected',
        behind: 'and mention the people who reviewed the corrected draft',
        later: 'please list what the corrected draft is going to say',
        takeBack: (first, prompt) => world.owner.edit(first, `ask: ${prompt}`),
      },
    ];

    const withdrawn: { first: Sent; later: string; how: string }[] = [];
    for (const row of rows) {
      // A task in automatic mode, and a reply behind its first message. Both are taken, and wait.
      const first = await world.owner.dm(`auto: ${row.prompt}`);
      await world.catchUp();
      const behind = await world.owner.reply(first, row.behind);
      await world.catchUp();
      assert.deepEqual(seenOf(world, behind).reactions, [RECEIPT_EMOJI], row.how);
      assert.deepEqual(
        said(world, first).map((seen) => seen.card),
        [headerCard(world, first, 'auto'), waitingCard(world, first, 1, 0, 'auto')],
        `${row.how}:\n${world.transcript(first)}`,
      );

      await row.takeBack(first, row.prompt);
      await world.catchUp();

      // The wait is over and the header shows ask again.
      const told = said(world, first).map((seen) => seen.card);
      assert.deepEqual(
        told.slice(0, 2),
        [headerCard(world, first, 'ask'), endedActivity('cancelled')],
        `${row.how}:\n${world.transcript(first)}`,
      );
      assert.equal(world.session(first).phase, 'dormant', row.how);
      assert.deepEqual(world.session(first).waiting, [], `${row.how}: the reply went with the task`);

      // The thread is told that the reply went with the task. Where the thread itself went with
      // its first message, the notice was sent all the same, and the chat had no place for it.
      const notice = notices.retracted(1);
      if (row.later === undefined) {
        const refused = world.chat
          .calls('post')
          .filter((call) => call.to.threadTs === first.thread.threadTs && call.error?.code === 'gone');
        assert.deepEqual(
          refused.map((call) => call.message),
          [cardMessage(notice)],
          row.how,
        );
        assert.deepEqual(told.slice(2), [], `${row.how}:\n${world.transcript(first)}`);
      } else {
        assert.deepEqual(told.slice(2), [notice], `${row.how}:\n${world.transcript(first)}`);
        withdrawn.push({ first, later: row.later, how: row.how });
      }
    }

    // The slot is free. Nothing that was taken back starts.
    agent.finish();
    await world.catchUp();
    await world.advance(60_000);
    assert.deepEqual(opens(world), [world.session(blocker).id]);

    // A later reply in such a thread starts the task in ask mode, with that reply and nothing else.
    for (const { first, later, how } of withdrawn) {
      await world.owner.reply(first, later);
      await world.catchUp();
      const started = agentOf(world, first);
      assert.equal(started.spec.mode, 'ask', how);
      assert.equal(started.mode, 'ask', how);
      assert.deepEqual(started.sends.map(textOf), [later], how);
      assert.deepEqual(at(world, first, 1).card, headerCard(world, first, 'ask'), how);
      agent.finish();
      await world.catchUp();
      assert.equal(at(world, first, -1).text, answerTo(later), `${how}:\n${world.transcript(first)}`);
    }
  });

  it('An edit that leaves a queued first message asking for the same takes nothing back.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1 } });
    const agent = worker();
    world.driver.script(agent.script);

    await world.owner.dm(FIRST);
    const first = await world.owner.dm(`auto: ${SECOND}`);
    await world.owner.reply(first, FOLLOW_UP);
    await world.catchUp();
    const before = said(world, first);
    assert.deepEqual(
      before.map((seen) => seen.card),
      [headerCard(world, first, 'auto'), waitingCard(world, first, 1, 0, 'auto')],
      world.transcript(first),
    );

    // The same text once more, and the same task with a default spelled out.
    for (const text of [`auto: ${SECOND}`, `claude: auto: ${SECOND}`]) {
      await world.owner.edit(first, text);
      await world.catchUp();
      await world.advance(ACTIVITY_SHOWN_MS);
      assert.deepEqual(
        said(world, first),
        before,
        `after the edit to "${text}":\n${world.transcript(first)}`,
      );
      assert.equal(world.session(first).phase, 'queued');
    }

    // Its turn comes: it starts as it was asked, in automatic mode, with both messages in order.
    agent.finish();
    await world.catchUp();
    const started = agentOf(world, first);
    assert.equal(started.spec.mode, 'auto');
    assert.deepEqual(started.sends.map(textOf), [SECOND, FOLLOW_UP]);
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, first, -1).text, answerTo(SECOND, FOLLOW_UP), world.transcript(first));
  });
});

// ----------------------------------------------------------------------------- the idle agent

describe('An agent that is idle', SUITE, () => {
  it('An idle agent is closed after the idle time without a word, and a reply resumes its conversation.', async () => {
    const world = await createWorld({ limits: { idleCloseSec: 30 } });
    const agent = worker();
    world.driver.script(agent.script);

    const task = await world.owner.dm(FIRST);
    const rested = world.clock.now();
    agent.finish();
    await world.catchUp();
    const idle = agentOf(world, task);
    const before = world.transcript(task);

    // One millisecond short of the idle time the agent is still there.
    await advanceTo(world, rested + world.limits.idleCloseMs - 1);
    assert.equal(idle.ended, false);
    assert.equal(world.session(task).phase, 'idle');

    await world.advance(1);
    await world.catchUp();
    assert.equal(idle.closed, true);
    assert.equal(agentsHeld(world), 0);
    assert.equal(world.session(task).phase, 'dormant');
    assert.equal(world.transcript(task), before, 'an agent that is closed for being idle says nothing');

    // The task rests, and is not over: a reply opens an agent for the conversation that was stored.
    const reply = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    const resumed = agentOf(world, task);
    assert.notEqual(resumed, idle);
    assert.equal(resumed.spec.resume, idle.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP]);
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP), world.transcript(task));
  });

  it('A reply before the idle time is over is handed to the same agent at once, and the idle time counts anew from the end of that turn.', async () => {
    const world = await createWorld({ limits: { idleCloseSec: 30 } });
    const agent = worker();
    world.driver.script(agent.script);

    const task = await world.owner.dm(FIRST);
    const rested = world.clock.now();
    agent.finish();
    await world.catchUp();
    const only = agentOf(world, task);

    // The reply comes in the last millisecond of the idle time.
    await advanceTo(world, rested + world.limits.idleCloseMs - 1);
    await world.owner.reply(task, FOLLOW_UP);
    assert.deepEqual(only.sends.map(textOf), [FIRST, FOLLOW_UP]);
    assert.deepEqual(opens(world), [world.session(task).id], 'no agent is opened for it');
    assert.equal(world.session(task).phase, 'running');

    // The agent works on it for longer than the idle time, and is left alone.
    await world.advance(3 * world.limits.idleCloseMs);
    assert.equal(only.ended, false);
    const restedAgain = world.clock.now();
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP), world.transcript(task));

    // From the end of that turn it has the whole idle time again.
    await advanceTo(world, restedAgain + world.limits.idleCloseMs - 1);
    assert.equal(only.ended, false);
    await world.advance(1);
    assert.equal(only.closed, true);
    assert.equal(world.session(task).phase, 'dormant');
  });
});

// ----------------------------------------------------------------------------- the time of a turn

describe('The time of a turn', SUITE, () => {
  it('A turn that works longer than the turn time is stopped: the thread says that the time limit was reached and offers to continue.', async () => {
    const world = await createWorld({ limits: { turnTimeoutMin: 1 } });
    const agent = worker();
    world.driver.script(agent.script);

    const began = world.clock.now();
    const task = await world.owner.dm(FIRST);
    const working = agentOf(world, task);

    // One millisecond short of the limit the turn is left alone.
    await advanceTo(world, began + world.limits.turnTimeoutMs - 1);
    assert.equal(world.session(task).phase, 'running');
    assert.equal(working.turnRunning, true);
    assert.deepEqual(
      working.calls.filter((call) => call.method === 'interrupt'),
      [],
    );

    await world.advance(1);
    await world.catchUp();

    // The agent was interrupted and closed, and the thread says why and how to go on.
    assert.deepEqual(working.calls.slice(-2), [
      { method: 'interrupt', turnActive: true, dropped: [] },
      { method: 'close' },
    ]);
    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [
        headerCard(world, task),
        turnCard('interrupted', world.limits.turnTimeoutMs),
        withMention(stoppedCard('timeout', world.session(task).id, 0), IDS.owner),
      ],
      world.transcript(task),
    );
    const notice = at(world, task, -1);
    assert.deepEqual(actionIds(notice), [ACTIONS.resume, ACTIONS.startFresh]);
    assert.equal(world.mentions(task), 1, 'nobody asked for this stop, so the owner is notified');
    assert.equal(world.session(task).phase, 'dormant');

    // The offer holds: the button opens the agent for the same conversation and tells it to go on.
    await world.owner.click(notice, ACTIONS.resume);
    const resumed = agentOf(world, task);
    assert.equal(resumed.spec.resume, working.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT]);
  });

  it('The time the owner takes to answer an approval does not count against the turn.', async () => {
    const world = await createWorld({ limits: { turnTimeoutMin: 1 } });
    const limit = world.limits.turnTimeoutMs;
    const request = editRequest(world.files.inside);

    // An agent that works, asks to write a file when the scenario says so, and works on until it is stopped.
    let ask: () => void = () => {};
    const asking = new Promise<'ask'>((resolve) => {
      ask = () => resolve('ask');
    });
    world.driver.script(
      eachSend(async (session) => {
        session.emit({ type: 'turn_start' });
        const stopped = session.interrupted().then(() => 'interrupted' as const);
        if ((await Promise.race([asking, stopped])) === 'ask') {
          const decision = await session.decide(request);
          if (decision !== 'interrupted') await session.interrupted();
        }
        endTurn(session, 'interrupted', USED);
      }),
    );

    // Twenty seconds of work, then the question.
    const began = world.clock.now();
    const task = await world.owner.dm(FIRST);
    const workedBefore = 20_000;
    await advanceTo(world, began + workedBefore);
    ask();
    await world.catchUp();
    const card = at(world, task, -1);
    assert.deepEqual(
      actionIds(card),
      [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      world.transcript(task),
    );

    // The owner takes five times the turn time to answer. The turn is not stopped for it.
    await world.advance(5 * limit);
    const working = agentOf(world, task);
    assert.equal(world.session(task).phase, 'waiting_approval');
    assert.equal(working.decisions[0]?.outcome, 'pending');
    const answered = world.clock.now();
    await world.owner.click(card, ACTIONS.approve);
    assert.equal(working.decisions[0]?.outcome, 'allowed');

    // What the turn has left is its limit less the twenty seconds it worked before it asked.
    await advanceTo(world, answered + limit - workedBefore - 1);
    assert.equal(world.session(task).phase, 'running');
    assert.deepEqual(
      working.calls.filter((call) => call.method === 'interrupt'),
      [],
    );

    await world.advance(1);
    await world.catchUp();
    assert.deepEqual(working.calls.slice(-2), [
      { method: 'interrupt', turnActive: true, dropped: [] },
      { method: 'close' },
    ]);
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(stoppedCard('timeout', world.session(task).id, 0), IDS.owner),
      world.transcript(task),
    );
  });

  it('An agent that ignores the stop at the turn time is removed by the bridge: the thread is told all the same, and the task that waits starts when the agent is gone.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1, turnTimeoutMin: 1 } });
    const agent = worker();
    const slots = watchSlots(world, agent.script);
    // The first agent hangs in a command and ends no turn, whatever it is told. The next one works.
    const command = 2_000_000_001;
    world.driver.scriptNext(async (session) => {
      await session.nextSend();
      session.announce();
      session.emit({ type: 'turn_start' });
      session.processGroups = { groups: [command], readAt: world.clock.now() };
      await session.untilEnded();
    });
    world.driver.script(slots.script);

    const began = world.clock.now();
    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    const hung = agentOf(world, first);

    // The turn time is over. The agent is told to stop, and does not.
    const stoppedAt = began + world.limits.turnTimeoutMs;
    await advanceTo(world, stoppedAt);
    assert.deepEqual(world.pending(), [
      `an interrupt of ${world.session(first).id} waits for its script to end the turn`,
    ]);

    // For as long as an agent is given to end, it keeps its slot.
    await advanceTo(world, stoppedAt + world.limits.closeTimeoutMs - 1);
    slots.kept('while the first agent ignored the stop');
    assert.equal(hung.ended, false);
    assert.deepEqual(world.processes.kills, []);
    assert.deepEqual(opens(world), [world.session(first).id]);
    assert.equal(world.session(second).phase, 'queued');

    // Then the bridge removes what the agent runs, and closes it.
    await world.advance(1);
    await world.catchUp();
    slots.kept('when the first agent was removed');
    assert.deepEqual(world.processes.killed(), [command]);
    assert.equal(hung.closed, true);
    assert.deepEqual(
      at(world, first, -1).card,
      withMention(stoppedCard('timeout', world.session(first).id, 0), IDS.owner),
      world.transcript(first),
    );
    assert.equal(world.session(first).phase, 'dormant');
    assert.deepEqual(agentOf(world, second).sends.map(textOf), [SECOND]);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, second, -1).text, answerTo(SECOND), world.transcript(second));
  });

  it('A turn that was stopped for its time limit is not passed over when the bridge dies before the agent has ended: after the start the thread says that a turn was interrupted and offers to continue.', async () => {
    const world = await createWorld({ limits: { turnTimeoutMin: 1 }, driver: { holdEnd: true } });
    const agent = worker();
    world.driver.script(agent.script);

    const began = world.clock.now();
    const task = await world.owner.dm(FIRST);
    await advanceTo(world, began + world.limits.turnTimeoutMs);
    await world.catchUp();

    // The agent ended its turn when it was interrupted, and its driver is still removing it. The
    // activity message has its last state, and the word about the stop is still owed.
    const working = agentOf(world, task);
    assert.deepEqual(world.pending(), [`the end of ${world.session(task).id} is held (holdEnd)`]);
    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [headerCard(world, task), turnCard('interrupted', world.limits.turnTimeoutMs)],
      world.transcript(task),
    );

    await world.crash();
    assert.equal(world.session(task).phase, 'idle', 'the record the next start finds reads as idle');
    await world.start();
    await world.catchUp();

    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [
        headerCard(world, task),
        turnCard('interrupted', world.limits.turnTimeoutMs),
        withMention(restartCard(world.session(task).id, { cut: true, undelivered: 0 }), IDS.owner),
      ],
      world.transcript(task),
    );
    const notice = at(world, task, -1);
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
    assert.equal(world.session(task).phase, 'dormant');

    await world.owner.click(notice, ACTIONS.resume);
    const resumed = agentOf(world, task);
    assert.equal(resumed.spec.resume, working.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT]);
  });
});

// ----------------------------------------------------------------------------- the tokens of a day

describe('The tokens of a day', SUITE, () => {
  /** A turn that uses up a day of a thousand tokens to the last one. */
  const WHOLE_DAY: Usage = { inputTokens: 800, outputTokens: 200 };
  const CAP = 1000;
  const AGAIN = 'and add a line about the newest entry as well';

  /** The first moment of a day in UTC, and a clock that starts half an hour before it. */
  const MIDNIGHT = Date.UTC(2026, 11, 6);
  const EVENING = MIDNIGHT - 30 * 60_000;

  it('A turn in progress is never stopped for tokens: it still takes a reply and ends with its answer, and only the next message meets the cap.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP } });
    const agent = worker();
    world.driver.script(agent.script);

    // The turn reports early what it used so far: five times the tokens of the day.
    const task = await world.owner.dm(FIRST);
    const early: Usage = { inputTokens: 4000, outputTokens: 1000 };
    agent.report(early);
    await world.catchUp();
    const working = agentOf(world, task);

    // Long after the day was used up the turn still runs, and a reply still joins it.
    await world.advance(10 * 60_000);
    const reply = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'running');
    assert.equal(working.turnRunning, true);
    assert.deepEqual(working.sends.map(textOf), [FIRST, FOLLOW_UP]);
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'owner text'],
      world.transcript(task),
    );

    const late: Usage = { inputTokens: 10, outputTokens: 5 };
    agent.finish(late);
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FIRST, FOLLOW_UP), world.transcript(task));
    assert.deepEqual(
      working.calls.filter((call) => call.method === 'interrupt' || call.method === 'close'),
      [],
    );

    // The turn is over. What comes now starts no turn on this day.
    await world.owner.reply(task, AGAIN);
    await world.catchUp();
    const used = weightedTokens(early) + weightedTokens(late);
    assert.deepEqual(at(world, task, -1).card, capNotice(world, task, used, 1), world.transcript(task));
    assert.deepEqual(working.sends.map(textOf), [FIRST, FOLLOW_UP]);
  });

  it('Input that was read from a cache counts a tenth toward the cap of the day.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP } });
    const agent = worker();
    world.driver.script(agent.script);

    // 4 tokens of fresh input, 8991 from the cache (a tenth, rounded up: 900) and 95 of output: 999.
    const task = await world.owner.dm(FIRST);
    agent.finish({ inputTokens: 8995, cachedInputTokens: 8991, outputTokens: 95 });
    await world.catchUp();

    // One token of the day is left, so the next message is carried out.
    await world.owner.reply(task, FOLLOW_UP);
    assert.deepEqual(agentOf(world, task).sends.map(textOf), [FIRST, FOLLOW_UP]);
    agent.finish({ inputTokens: 1, outputTokens: 0 });
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP), world.transcript(task));

    // That was the last token: the message after it is kept, and the notice names the count.
    await world.owner.reply(task, AGAIN);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, capNotice(world, task, CAP, 1), world.transcript(task));
    assert.deepEqual(agentOf(world, task).sends.map(textOf), [FIRST, FOLLOW_UP]);
  });

  it('Once the cap is used up, a reply to an idle agent, a reply to a task at rest and a new task are all kept: each gets the receipt and the notice that says how many messages wait, and nothing is started.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP } });
    const agent = worker();
    world.driver.script(agent.script);

    const first = await world.owner.dm(FIRST);
    agent.finish(WHOLE_DAY);
    await world.catchUp();
    const idle = agentOf(world, first);
    assert.equal(world.session(first).phase, 'idle');

    const rows = [
      {
        what: 'a reply to an agent that is idle',
        send: () => world.owner.reply(first, FOLLOW_UP),
        waits: [FOLLOW_UP],
      },
      {
        what: 'a reply to a task at rest',
        send: () => world.owner.reply(first, AGAIN),
        waits: [FOLLOW_UP, AGAIN],
      },
      { what: 'a new task', send: () => world.owner.dm(SECOND), waits: [SECOND] },
    ];
    const kept: Sent[] = [];
    for (const row of rows) {
      const sent = await row.send();
      kept.push(sent);
      await world.catchUp();
      const where = `${row.what}:\n${world.transcript(sent)}`;

      assert.deepEqual(seenOf(world, sent).reactions, [RECEIPT_EMOJI], where);
      const notice = at(world, sent, -1);
      assert.deepEqual(notice.card, capNotice(world, sent, CAP, row.waits.length), where);
      assert.deepEqual(actionIds(notice), [ACTIONS.resume], where);
      assert.deepEqual(world.session(sent).waiting.map(textOf), row.waits, where);

      // Nothing is started, and no agent stays open for messages it is not handed.
      assert.deepEqual(opens(world), [world.session(first).id], where);
      assert.deepEqual(idle.sends.map(textOf), [FIRST], where);
      assert.equal(idle.closed, true, where);
      assert.equal(world.session(sent).phase, 'dormant', where);
    }

    // The new task has its header and the notice, and no sign of a turn or a wait for one.
    const second = kept.at(-1);
    assert.ok(second);
    assert.deepEqual(
      said(world, second).map((seen) => seen.card),
      [headerCard(world, second), capNotice(world, second, CAP, 1)],
      world.transcript(second),
    );
    assert.equal(world.mentions(first) + world.mentions(second), 0, 'the owner is there and is not notified');
  });

  it('The continue button says the cap again until the UTC day is over, and then one press hands over what was kept, in the order it came and once.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP }, startAt: EVENING });
    const agent = worker();
    world.driver.script(agent.script);

    const task = await world.owner.dm(FIRST);
    agent.finish(WHOLE_DAY);
    await world.catchUp();
    const before = agentOf(world, task);
    await world.owner.reply(task, FOLLOW_UP);
    await world.owner.reply(task, AGAIN);
    await world.catchUp();
    const notice = at(world, task, -1);
    assert.deepEqual(notice.card, capNotice(world, task, CAP, 2), world.transcript(task));

    // In the last millisecond of the day the button says the cap again, and adds nothing to what waits.
    await advanceTo(world, MIDNIGHT - 1);
    await world.owner.click(notice, ACTIONS.resume);
    assert.equal(world.sending(), false);
    const again = at(world, task, -1);
    assert.notEqual(again.ref?.ts, notice.ref?.ts, world.transcript(task));
    assert.deepEqual(again.card, capNotice(world, task, CAP, 2), world.transcript(task));
    assert.deepEqual(opens(world), [world.session(task).id]);

    // The next day has begun. One press starts the task again, and its agent takes a moment to come up.
    await advanceTo(world, MIDNIGHT);
    const comeUp = world.driver.holdNextOpen();
    await world.owner.click(again, ACTIONS.resume);
    assert.deepEqual(world.driver.opening(), [world.session(task).id]);

    // A second press finds the messages still waiting for that agent, and adds nothing to them.
    await world.owner.click(notice, ACTIONS.resume);
    comeUp();
    await world.catchUp();
    const resumed = agentOf(world, task);
    assert.notEqual(resumed, before);
    assert.equal(resumed.spec.resume, before.agentSessionId);
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP, AGAIN], 'both, in the order they came');

    // Neither does a press while the turn is in progress.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP, AGAIN), world.transcript(task));
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP, AGAIN]);

    // What was handed over does not wait any more: the next reply goes to the agent alone.
    await world.owner.reply(task, THIRD);
    assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP, AGAIN, THIRD]);
    assert.equal(opens(world).length, 2);
  });

  it('A reply on the next day goes behind the messages that were kept, and the task starts with all of them in order.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP }, startAt: EVENING });
    const agent = worker();
    world.driver.script(agent.script);

    await world.owner.dm(FIRST);
    agent.finish(WHOLE_DAY);
    await world.catchUp();

    // A new task and a reply to it, both kept on the day that is used up.
    const task = await world.owner.dm(SECOND);
    await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, capNotice(world, task, CAP, 2), world.transcript(task));

    await advanceTo(world, MIDNIGHT);
    const reply = await world.owner.reply(task, AGAIN);
    await world.catchUp();
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(agentOf(world, task).sends.map(textOf), [SECOND, FOLLOW_UP, AGAIN]);

    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(SECOND, FOLLOW_UP, AGAIN), world.transcript(task));
    assert.equal(
      said(world, task).filter((seen) => seen.buttons.some((button) => button.actionId === ACTIONS.resume))
        .length,
      2,
      'the cap was said for the two messages of the day before, and not again',
    );
  });

  it('A task that was queued when the cap ran out is told with a mention when its turn would have come, and everything that waits in it is kept.', async () => {
    const world = await createWorld({ limits: { maxRunningTurns: 1, dailyTokenCap: CAP } });
    const agent = worker();
    world.driver.script(agent.script);

    const first = await world.owner.dm(FIRST);
    const second = await world.owner.dm(SECOND);
    await world.catchUp();
    assert.deepEqual(at(world, second, 2).card, waitingCard(world, second, 1), world.transcript(second));

    // The turn that runs reports that it has used up the day, and works on.
    agent.report(WHOLE_DAY);
    await world.settle();

    // A reply to the task that waits joins what waits for its agent: nobody looks at the cap yet.
    const waiting = said(world, second);
    const reply = await world.owner.reply(second, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(seenOf(world, reply).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(said(world, second), waiting, world.transcript(second));

    // The first turn is over. The slot is free, and the turn of the second task would begin.
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, first, -1).text, answerTo(FIRST), world.transcript(first));

    const used = weightedTokens(WHOLE_DAY) + weightedTokens(USED);
    assert.deepEqual(
      said(world, second).map((seen) => seen.card),
      [
        headerCard(world, second),
        endedActivity('cancelled'),
        withMention(capNotice(world, second, used, 2), IDS.owner),
      ],
      world.transcript(second),
    );
    assert.deepEqual(actionIds(at(world, second, -1)), [ACTIONS.resume]);
    assert.equal(world.mentions(second), 1, 'the owner did nothing just now, and is notified');

    // No turn began: the agent that opened for the task was handed nothing and is closed again.
    const opened = agentOf(world, second);
    assert.deepEqual(opened.sends, []);
    assert.equal(opened.closed, true);
    assert.equal(agentsHeld(world), 0);
    assert.equal(world.session(second).phase, 'dormant');
    assert.deepEqual(world.session(second).waiting.map(textOf), [SECOND, FOLLOW_UP]);
  });

  it('A stop of the owner for a task that rests with kept messages drops them and says how many.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP }, startAt: EVENING });
    const agent = worker();
    world.driver.script(agent.script);

    await world.owner.dm(FIRST);
    agent.finish(WHOLE_DAY);
    await world.catchUp();
    const task = await world.owner.dm(SECOND);
    await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, capNotice(world, task, CAP, 2), world.transcript(task));

    await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.waitingDropped(2), world.transcript(task));
    assert.deepEqual(at(world, task, -1).buttons, []);

    // What was dropped stays dropped: on the next day a reply starts the task with that reply alone.
    await advanceTo(world, MIDNIGHT);
    await world.owner.reply(task, AGAIN);
    await world.catchUp();
    assert.deepEqual(agentOf(world, task).sends.map(textOf), [AGAIN]);
  });

  it('After a crash right after a message was kept, the owner still gets the notice with the continue button.', async () => {
    const world = await createWorld({ limits: { dailyTokenCap: CAP }, startAt: EVENING });
    const agent = worker();
    world.driver.script(agent.script);

    await world.owner.dm(FIRST);
    agent.finish(WHOLE_DAY);
    await world.catchUp();
    // Long enough that the next message into the conversation leaves at once.
    await world.advance(2 * SEND_INTERVAL_MS);

    // The message has its receipt and its header. The notice waits for its second, and the process dies.
    const task = await world.owner.dm(SECOND);
    assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [headerCard(world, task)],
      world.transcript(task),
    );
    await world.crash();

    await world.start();
    await world.catchUp();
    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [headerCard(world, task), capNotice(world, task, CAP, 1)],
      world.transcript(task),
    );
    const notice = at(world, task, -1);
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
    assert.equal(world.mentions(task), 0);

    // The tokens of the day were not lost with the process either: the button says the cap again.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(
      said(world, task).map((seen) => seen.card),
      [headerCard(world, task), capNotice(world, task, CAP, 1), capNotice(world, task, CAP, 1)],
      world.transcript(task),
    );
    assert.equal(opens(world).length, 1);

    // On the next day it hands over the message that was kept.
    await advanceTo(world, MIDNIGHT);
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(agentOf(world, task).sends.map(textOf), [SECOND]);
  });
});

// ----------------------------------------------------------------------------- the mention

describe('The mention at the end of a turn', SUITE, () => {
  it('The owner is mentioned at the end of a turn only when it took at least the configured time.', async () => {
    const world = await createWorld({ limits: { mentionAfterSec: 60 } });
    const agent = worker();
    world.driver.script(agent.script);

    // A turn that is one millisecond shorter ends without a mention.
    const began = world.clock.now();
    const task = await world.owner.dm(FIRST);
    await advanceTo(world, began + world.limits.mentionAfterMs - 1);
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(FIRST), world.transcript(task));
    assert.equal(world.mentions(task), 0, world.transcript(task));

    // A turn that takes exactly that long ends with one, on its answer.
    const again = world.clock.now();
    await world.owner.reply(task, FOLLOW_UP);
    await advanceTo(world, again + world.limits.mentionAfterMs);
    agent.finish();
    await world.catchUp();
    const answer = at(world, task, -1);
    assert.equal(answer.text, answerTo(FOLLOW_UP), world.transcript(task));
    assert.equal(answer.mentionsOwner, true, world.transcript(task));
    assert.equal(world.mentions(task), 1, world.transcript(task));
  });

  it('The time a turn waited for the owner counts for the mention: what decides is how long the turn took on the clock.', async () => {
    const world = await createWorld({ limits: { mentionAfterSec: 60 } });
    const request = editRequest(world.files.inside);
    world.driver.script(oneApproval(request));

    // The agent asks at once, and the owner answers when the configured time has passed since the
    // turn began. The agent itself needs no time at all.
    const began = world.clock.now();
    const task = await world.owner.dm(FIRST);
    await world.catchUp();
    const card = at(world, task, -1);
    assert.deepEqual(
      actionIds(card),
      [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      world.transcript(task),
    );
    await advanceTo(world, began + world.limits.mentionAfterMs);
    await world.owner.click(card, ACTIONS.approve);
    await world.catchUp();

    const answer = at(world, task, -1);
    assert.equal(answer.text, `Done: ${request.summary}`, world.transcript(task));
    assert.equal(answer.mentionsOwner, true, world.transcript(task));
  });

  it('An approval and an error mention the owner however short the turn was.', async () => {
    const world = await createWorld({ limits: { mentionAfterSec: 3600 } });
    const request = editRequest(world.files.inside);
    const failure = 'The model service answered with status 503 for this request.';
    // The first turn asks before it writes; every later turn fails at once.
    world.driver.script(
      eachSend(async (session, _message, index) => {
        if (index === 0) {
          await approvalTurn(session, request);
          return;
        }
        session.emit({ type: 'turn_start' });
        session.emit({ type: 'turn_end', outcome: 'failed', error: { class: 'server', message: failure } });
      }),
    );

    const task = await world.owner.dm(FIRST);
    await world.catchUp();
    const card = at(world, task, -1);
    assert.deepEqual(
      actionIds(card),
      [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      world.transcript(task),
    );
    assert.equal(card.mentionsOwner, true);
    assert.equal(world.mentions(task), 1);

    // The turn completes within seconds, so its answer notifies nobody.
    await world.owner.click(card, ACTIONS.approve);
    await world.catchUp();
    const answer = at(world, task, -1);
    assert.equal(answer.text, `Done: ${request.summary}`, world.transcript(task));
    assert.equal(answer.mentionsOwner, false);
    assert.equal(world.mentions(task), 1);

    await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(
      at(world, task, -1).card,
      withMention(errorCard('server', failure, world.session(task).id), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.mentions(task), 2);
  });

  it('With a mention time of zero every answer mentions the owner.', async () => {
    const world = await createWorld({ limits: { mentionAfterSec: 0 } });
    const agent = worker();
    world.driver.script(agent.script);

    const task = await world.owner.dm(FIRST);
    agent.finish();
    await world.catchUp();
    const answer = at(world, task, -1);
    assert.equal(answer.text, answerTo(FIRST), world.transcript(task));
    assert.equal(answer.mentionsOwner, true, 'a turn that took no time at all');
  });
});
