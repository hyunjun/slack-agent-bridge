/**
 * Scenarios about time and about what an agent's work looks like in its thread.
 *
 * Time: a machine that sleeps, in both ways an operating system treats timers meanwhile, and a
 * machine that is kept awake while turns run. Output: the activity message of a turn, the answer
 * in every size, text of an agent that reads as markup, messages that arrive while a turn runs,
 * and a thread that holds a day of turns.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { safeAnswer } from '../../src/core/answer.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { ANSWER_FILE_NAME, DEFAULT_MAX_CHUNKS } from '../../src/core/chunk.ts';
import { DEFAULT_OUTBOX_OPTIONS } from '../../src/core/outbox.ts';
import {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  type ActivityStep,
  type ActivityView,
  activityCard,
  agentFailures,
  answerCutNote,
  approvalResolved,
  controlCard,
  endedActivity,
  errorCard,
  type FinishedView,
  finishedActivity,
  mentionPrefix,
  notices,
  openFailedCard,
  plainTextCard,
  stoppedCard,
  unpostableCard,
  withMention,
} from '../../src/core/render.ts';
import { TICK_MS } from '../../src/core/session.ts';
import { AWAY_MS, HEARTBEAT_MS } from '../../src/core/sessions.ts';
import { ANSWER_KEPT } from '../../src/core/turn.ts';
import {
  type Card,
  MARKDOWN_LIMIT,
  type MessageRef,
  type Mode,
  type PermissionRequest,
} from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import type { SleepMode } from '../fakes/clock.ts';
import {
  type DuringTurn,
  eachSend,
  endTurn,
  ignoresInterrupt,
  oneApproval,
  plainAnswer,
  type Script,
  type ScriptedSession,
  type Usage,
} from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  editRequest,
  endScenario,
  IDS,
  type Place,
  SEND_INTERVAL_MS,
  type Seen,
  toolStep,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SCENARIO = { timeout: 20_000 };

const MIN = 60_000;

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

/** Where a message is. A file has no place of its own. */
function placeOf(seen: Seen): MessageRef {
  assert.ok(seen.ref, 'a file has no place of its own in the chat');
  return seen.ref;
}

/** The clock times at which a message of the bridge was replaced, oldest first. */
function editsOf(world: World, seen: Seen): number[] {
  const { channel, ts } = placeOf(seen);
  return world.chat
    .calls('update')
    .filter((call) => call.ref.channel === channel && call.ref.ts === ts)
    .map((call) => call.at);
}

/** A Markdown message of the bridge as it was sent, the mention of the owner included. */
function sentText(world: World, seen: Seen): string {
  const content = world.chat.content(placeOf(seen));
  assert.equal(content.kind, 'markdown', 'the message is a card, not Markdown');
  return content.kind === 'markdown' ? content.text : '';
}

/** How far apart the outbox keeps two edits of one activity message while `shown` of them are shown. */
function editPace(shown = 1): number {
  const { activityIntervalMs, activityPerSessionMs } = DEFAULT_OUTBOX_OPTIONS;
  return Math.max(activityIntervalMs, activityPerSessionMs * shown);
}

/**
 * The time a card shows as elapsed, in milliseconds, when it is the activity card of `view` in
 * everything else and the time is a whole second of at most `longestMs`; undefined when it is no
 * such card. For a card whose time is not what the scenario is about.
 */
function elapsedShown(
  card: Card | undefined,
  view: Omit<ActivityView, 'elapsedMs'>,
  longestMs: number,
): number | undefined {
  for (let elapsedMs = 0; elapsedMs <= longestMs; elapsedMs += 1000) {
    if (isDeepStrictEqual(card, activityCard({ ...view, elapsedMs }))) return elapsedMs;
  }
  return undefined;
}

// ----------------------------------------------------------------------------- what the agent does

/** What an agent does next in its turn. One that ends the turn is the last of that turn. */
type Act = (session: ScriptedSession) => void;

/** What a turn of a directed agent reports to have used when the bridge stops it. */
const STOPPED_USAGE: Usage = { inputTokens: 700, outputTokens: 30 };

/**
 * An agent the scenario directs: every turn starts and then does what `does` hands it, act by
 * act, in the order given; between two acts it waits. A turn the bridge interrupts while it waits
 * ends as interrupted, with `STOPPED_USAGE`. For one session at a time: a second session that
 * runs beside it gets a director of its own.
 */
function directedAgent(): { script: Script; does(...acts: Act[]): void } {
  const acts: Act[] = [];
  let cue: () => void = () => {};
  const script = eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    while (session.turnRunning) {
      const act = acts.shift();
      if (act !== undefined) {
        act(session);
        continue;
      }
      const cued = new Promise<'cued'>((resolve) => {
        cue = () => resolve('cued');
      });
      const how = await Promise.race([cued, session.interrupted().then(() => 'interrupted' as const)]);
      if (how === 'interrupted') {
        endTurn(session, 'interrupted', STOPPED_USAGE);
        return;
      }
    }
  });
  return {
    script,
    does(...next) {
      acts.push(...next);
      cue();
    },
  };
}

/** A tool call from its start to its end. */
const step =
  (label: string, ok = true): Act =>
  (session) =>
    toolStep(session, label, ok);

/** A tool call that starts and is still running. */
const starts =
  (id: string, label: string): Act =>
  (session) =>
    session.emit({ type: 'step', id, phase: 'start', label });

const ends =
  (id: string, label: string, ok = true): Act =>
  (session) =>
    session.emit({ type: 'step', id, phase: 'end', label, ok });

/** A block of text. */
const says =
  (text: string): Act =>
  (session) =>
    session.emit({ type: 'text', text });

/** The end of the turn, completed. */
const finishes =
  (usage?: Usage): Act =>
  (session) =>
    endTurn(session, 'completed', usage);

/** A block of text and the end of the turn. */
const answers =
  (text: string, usage?: Usage): Act =>
  (session) => {
    session.emit({ type: 'text', text });
    endTurn(session, 'completed', usage);
  };

/** What `answersByName` answers a message with. */
const answerTo = (text: string): string => `The agent has taken up the message that says: ${text}`;

/**
 * An agent that answers every message by name once the scenario lets it: a turn starts, waits for
 * `release()`, and then answers the message that started it and, in the same turn, every message
 * that joined it meanwhile. With `own_turn` a message that joined is left for a turn of its own,
 * which the agent announces at the end of the first (`more`) and starts by itself.
 */
function answersByName(options: { duringTurn?: DuringTurn } = {}): { script: Script; release(): void } {
  const gates = new Set<() => void>();
  const script = eachSend(async (session, message) => {
    session.emit({ type: 'turn_start' });
    let open: () => void = () => {};
    const released = new Promise<'released'>((resolve) => {
      open = () => resolve('released');
    });
    gates.add(open);
    try {
      const how = await Promise.race([released, session.interrupted().then(() => 'interrupted' as const)]);
      if (how === 'interrupted') {
        endTurn(session, 'interrupted');
        return;
      }
    } finally {
      gates.delete(open);
    }
    session.emit({ type: 'text', text: answerTo(message.text) });
    if (options.duringTurn !== 'own_turn') {
      for (const joined of session.takeJoined()) session.emit({ type: 'text', text: answerTo(joined.text) });
    }
    endTurn(session);
  }, options);
  return {
    script,
    release() {
      for (const open of [...gates]) open();
    },
  };
}

/** What the bridge handed to an agent, in order: each message, and whether it began a turn or joined one. */
function handedTo(session: ScriptedSession): [string, 'starts' | 'joins'][] {
  return session.calls.flatMap((call): [string, 'starts' | 'joins'][] =>
    call.method === 'send' ? [[call.text, call.turn]] : [],
  );
}

/** An agent that asks to write a file and writes it when it may; `ran` lists what it wrote. */
function asksToWrite(world: World, path: string): { request: PermissionRequest; ran: PermissionRequest[] } {
  const request = editRequest(path);
  const ran: PermissionRequest[] = [];
  world.driver.script(oneApproval(request, (allowed) => ran.push(allowed)));
  return { request, ran };
}

// ----------------------------------------------------------------------------- time

/** The two ways a machine sleeps, as `ManualClock.sleep` plays them. */
const SLEEPS: readonly { mode: SleepMode; timers: string }[] = [
  { mode: 'fire', timers: 'timers that kept counting, as on macOS' },
  { mode: 'hold', timers: 'timers that stood still, as on Linux' },
];

/**
 * A stopwatch that stands still while the machine sleeps: the time the machine was awake since
 * `startedAt`. What the bridge measures of a sleep can be short of it by what its next timer had
 * left, at most `HEARTBEAT_MS`, so a scenario looks that much before a deadline and right after it.
 */
function stopwatch(
  world: World,
  startedAt: number = world.clock.now(),
): { awake(): number; sleep(ms: number, mode: SleepMode): Promise<void>; until(ms: number): Promise<void> } {
  let slept = 0;
  const awake = (): number => world.clock.now() - startedAt - slept;
  return {
    awake,
    /** The machine sleeps, wakes, and has had the time in which the bridge looks at the clock and says what it saw. */
    async sleep(ms, mode) {
      await world.sleep(ms, mode);
      slept += ms;
      await world.advance(HEARTBEAT_MS);
      await world.catchUp();
    },
    /** Move the clock until the machine has been awake for `ms`. */
    async until(ms) {
      const left = ms - awake();
      assert.ok(left >= 0, `the machine has been awake for ${awake()} ms already, which is past ${ms}`);
      await world.advance(left);
    },
  };
}

describe('A machine that sleeps, and one that is kept awake', () => {
  const AWAY_FOR = 30 * MIN;

  for (const { mode, timers } of SLEEPS) {
    it(
      `A turn that ran into a sleep goes on afterwards, its thread is told how long the machine was away, and it is stopped only when it has worked for the turn limit awake (${timers}).`,
      SCENARIO,
      async () => {
        const LIMIT = 5 * MIN;
        const world = await createWorld({ limits: { turnTimeoutMin: LIMIT / MIN } });
        const agent = answersWhenReleased('The search index is rebuilt and holds every page again.');
        world.driver.script(agent.script);
        const task = await world.owner.dm('please rebuild the search index of this project tonight');
        const worked = stopwatch(world);
        await world.catchUp();
        const { id } = world.session(task);
        const { calls } = world.driver.session(id);
        const interrupts = (): number => calls.filter((call) => call.method === 'interrupt').length;

        await worked.until(2 * MIN);
        await worked.sleep(AWAY_FOR, mode);

        // The turn was not stopped for the night, and its thread says how long the machine was away.
        assert.equal(world.session(task).phase, 'running', world.transcript(task));
        assert.equal(interrupts(), 0);
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        assert.deepEqual(at(world, task, 3).card, notices.offlineGap(AWAY_FOR / MIN));
        assert.notDeepEqual(
          at(world, task, 3).card,
          notices.offlineGap(AWAY_FOR / MIN + 1),
          'a minute more reads differently',
        );
        assert.deepEqual(actionIds(at(world, task, 2)), [ACTIONS.stop, ACTIONS.setAuto]);
        assert.equal(world.mentions(task), 0, 'a sleep is nothing to notify the owner of');

        // Short of the limit it is still at work ...
        await worked.until(LIMIT - HEARTBEAT_MS - 1000);
        assert.equal(world.session(task).phase, 'running', world.transcript(task));
        assert.equal(interrupts(), 0);

        // ... and once it has worked for the limit it is stopped, and the owner is told why.
        await worked.until(LIMIT + 1000);
        await world.catchUp();
        assert.equal(interrupts(), 1, world.transcript(task));
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        assert.deepEqual(at(world, task, 4).card, withMention(stoppedCard('timeout', id, 0), IDS.owner));
        assert.deepEqual(at(world, task, 2).buttons, []);
        assert.equal(world.session(task).phase, 'dormant');
      },
    );

    it(
      `The time a turn slept is not counted against its limit later either: after a wait for the owner that followed the sleep, the turn goes on with the time it had left (${timers}).`,
      SCENARIO,
      async () => {
        const LIMIT = 5 * MIN;
        const world = await createWorld({ limits: { turnTimeoutMin: LIMIT / MIN } });
        const agent = directedAgent();
        world.driver.script(agent.script);
        const task = await world.owner.dm(
          'please bring the licence year in the notes of this project up to date',
        );
        const worked = stopwatch(world);
        await world.catchUp();
        const { id } = world.session(task);
        await worked.until(2 * MIN);
        await worked.sleep(AWAY_FOR, mode);

        // In the morning the agent asks for something, and the owner is there to approve it.
        const request = editRequest(world.files.inside);
        const asked = world.clock.now();
        agent.does((session) => void session.decide(request));
        await world.catchUp();
        await world.owner.click(at(world, task, -1), ACTIONS.approve);
        const waitedForOwner = world.clock.now() - asked;
        assert.equal(world.driver.session(id).decisions[0]?.outcome, 'allowed', world.transcript(task));

        // The turn has three of its five minutes left, and gets them.
        await worked.until(LIMIT - HEARTBEAT_MS - 1000);
        assert.equal(world.session(task).phase, 'running', world.transcript(task));
        await worked.until(LIMIT + waitedForOwner + 1000);
        await world.catchUp();
        assert.deepEqual(
          at(world, task, -1).card,
          withMention(stoppedCard('timeout', id, 0), IDS.owner),
          world.transcript(task),
        );
      },
    );

    it(
      `An approval that waited through a sleep is still open afterwards: the owner is reminded of it after the reminder time awake, and it expires only after its lifetime awake (${timers}).`,
      SCENARIO,
      async () => {
        const REMIND = 2 * MIN;
        const LIFETIME = 10 * MIN;
        const NIGHT = 60 * MIN;
        const world = await createWorld({
          limits: { approvalReminderSec: REMIND / 1000, approvalTtlSec: LIFETIME / 1000 },
        });
        const { request, ran } = asksToWrite(world, world.files.inside);
        const task = await world.owner.dm('please add a line to the notes of this project tonight');
        await world.catchUp();
        const { id } = world.session(task);
        const { decisions } = world.driver.session(id);
        const offered = [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto];
        const card = at(world, task, 3);
        assert.deepEqual(actionIds(card), offered, world.transcript(task));
        const waited = stopwatch(world, world.chat.message(placeOf(card)).postedAt);

        await waited.until(MIN);
        assert.equal(world.awake.awake, true, 'a turn that waits for its owner keeps the machine awake');
        await waited.sleep(NIGHT, mode);

        // The night was longer than the lifetime of the approval, and it is still the owner's to decide.
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        assert.deepEqual(at(world, task, 4).card, notices.offlineGap(NIGHT / MIN));
        assert.deepEqual(actionIds(at(world, task, 3)), offered);
        assert.equal(decisions[0]?.outcome, 'pending');
        assert.equal(world.session(task).phase, 'waiting_approval');

        // The reminder comes when the owner has had the reminder time awake, not before.
        await waited.until(REMIND - HEARTBEAT_MS - 1000);
        assert.equal(world.thread(task).length, 5, world.transcript(task));
        await waited.until(REMIND + 1000);
        await world.catchUp();
        assert.equal(world.thread(task).length, 6, world.transcript(task));
        assert.deepEqual(
          at(world, task, 5).card,
          withMention(notices.approvalReminder(request.summary, REMIND), IDS.owner),
        );
        assert.equal(decisions[0]?.outcome, 'pending');

        // And the approval lasts for its lifetime awake, and no longer.
        await waited.until(LIFETIME - HEARTBEAT_MS - 1000);
        assert.deepEqual(actionIds(at(world, task, 3)), offered, world.transcript(task));
        assert.equal(decisions[0]?.outcome, 'pending');
        await waited.until(LIFETIME + 1000);
        await world.catchUp();
        assert.deepEqual(at(world, task, 3).card, approvalResolved('expired', request.summary));
        assert.deepEqual(at(world, task, 3).buttons, []);
        assert.deepEqual(
          at(world, task, -1).card,
          withMention(stoppedCard('approval_expired', id, 0), IDS.owner),
          world.transcript(task),
        );
        assert.equal(decisions[0]?.decision?.allow, false);
        assert.deepEqual(ran, [], 'nothing ran that nobody approved');
        assert.equal(world.session(task).phase, 'dormant');
      },
    );

    it(
      `An agent that was idle through a sleep is not closed by it: it stays open for what was left of its idle time, and its thread is told nothing (${timers}).`,
      SCENARIO,
      async () => {
        const IDLE = 5 * MIN;
        const world = await createWorld({ limits: { idleCloseSec: IDLE / 1000 } });
        world.driver.script(plainAnswer('The build is green, and nothing waits for a review.'));
        const task = await world.owner.dm('please tell me the state of the build before I leave');
        const idle = stopwatch(world);
        await world.catchUp();
        const agent = world.driver.session(world.session(task).id);
        assert.equal(world.session(task).phase, 'idle', world.transcript(task));

        await idle.until(MIN);
        const before = world.transcript(task);
        await idle.sleep(AWAY_FOR, mode);

        assert.equal(agent.ended, false, 'the agent was closed for the time the machine slept');
        assert.equal(world.session(task).phase, 'idle');
        assert.equal(world.transcript(task), before, 'a session that was not at work is told nothing');

        await idle.until(IDLE - HEARTBEAT_MS - 1000);
        assert.equal(agent.ended, false, 'the agent was closed before its idle time was over');
        await idle.until(IDLE + 1000);
        assert.equal(agent.closed, true, 'the agent is still open after its idle time awake');
        assert.equal(world.session(task).phase, 'dormant');
        assert.equal(world.transcript(task), before);
      },
    );

    it(
      `An agent that takes its time to start is not given up for the time the machine slept: it has the time an agent may take, awake (${timers}).`,
      SCENARIO,
      async () => {
        const world = await createWorld();
        const { openTimeoutMs } = world.limits;
        world.driver.script(plainAnswer('The agent that was slow to start has nothing to say any more.'));
        const open = world.driver.holdNextOpen();
        const task = await world.owner.dm('please start, however long it takes you tonight');
        const starting = stopwatch(world);
        await world.catchUp();
        const { id } = world.session(task);

        await starting.until(openTimeoutMs / 3);
        const before = world.transcript(task);
        await starting.sleep(AWAY_FOR, mode);
        assert.equal(world.session(task).phase, 'starting', world.transcript(task));
        assert.equal(world.transcript(task), before, 'a task that has not begun to work is told nothing');

        await starting.until(openTimeoutMs - HEARTBEAT_MS - 1000);
        assert.equal(world.session(task).phase, 'starting', world.transcript(task));
        await starting.until(openTimeoutMs + 1000);
        await world.catchUp();
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        assert.deepEqual(at(world, task, 2).card, endedActivity('failed'));
        assert.deepEqual(
          at(world, task, 3).card,
          withMention(openFailedCard(agentFailures.open('timeout'), id, 1), IDS.owner),
        );
        // The agent that arrives after all is closed, and nothing more is said.
        open();
        await world.catchUp();
        assert.equal(world.thread(task).length, 4, world.transcript(task));
      },
    );

    it(
      `An agent that takes its time to stop is not given up for the time the machine slept either, and its thread, which was at work, is told of the sleep (${timers}).`,
      SCENARIO,
      async () => {
        const world = await createWorld();
        const { closeTimeoutMs } = world.limits;
        world.driver.script(ignoresInterrupt('Runs a command that takes no notice of a signal'));
        const task = await world.owner.dm('please run the long command of this project tonight');
        await world.catchUp();
        const { id } = world.session(task);
        const agent = world.driver.session(id);
        await world.advance(5000);
        await world.owner.click(at(world, task, 2), ACTIONS.stop);
        const stopping = stopwatch(world);

        await stopping.until(closeTimeoutMs / 3);
        await stopping.sleep(AWAY_FOR, mode);
        assert.equal(agent.ended, false, 'the agent was given up for the time the machine slept');
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        assert.deepEqual(at(world, task, 3).card, notices.offlineGap(AWAY_FOR / MIN));

        await stopping.until(closeTimeoutMs - HEARTBEAT_MS - 1000);
        assert.equal(agent.ended, false, 'the agent was given up before it had its time awake');
        await stopping.until(closeTimeoutMs + 1000);
        await world.catchUp();
        assert.equal(agent.ended, true);
        assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', id, 0), world.transcript(task));
        assert.equal(world.session(task).phase, 'dormant');
      },
    );
  }

  it(
    'When the owner is the first to come back after a sleep, the thread is told how long the machine was away before it is told what the owner did (timers that stood still, as on Linux).',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please tidy the change log of this project tonight');
      await world.catchUp();
      const { id } = world.session(task);
      await world.advance(MIN);

      // No timer has run since the machine woke: the click is the first thing the bridge hears of.
      await world.sleep(AWAY_FOR, 'hold');
      const pressed = world.clock.now();
      await world.owner.click(at(world, task, 2), ACTIONS.stop);
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 3).card, notices.offlineGap(AWAY_FOR / MIN));
      assert.deepEqual(at(world, task, 4).card, stoppedCard('owner', id, 0));
      assert.deepEqual(
        at(world, task, 2).card,
        finishedActivity({
          outcome: 'interrupted',
          durationMs: pressed - began,
          stepCount: 0,
          ...STOPPED_USAGE,
        }),
      );
    },
  );

  it('A machine that was away for less than a minute says nothing about it.', SCENARIO, async () => {
    const ANSWER = 'The licence headers of all forty files are in place.';
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const task = await world.owner.dm('please add the licence header to every source file');
    await world.catchUp();
    await world.advance(MIN);

    for (const { mode, timers } of SLEEPS) {
      await world.sleep(AWAY_MS - 1000, mode);
      await world.advance(HEARTBEAT_MS);
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card'],
        `${timers}:\n${world.transcript(task)}`,
      );
    }

    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it(
    'The machine is kept awake from the first turn of any session to the end of the last one, and is let go again when a turn is stopped and when the bridge shuts down in order.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const first = answersWhenReleased('The first of the two tasks is done.');
      const second = answersWhenReleased('The second of the two tasks is done.');
      world.driver.scriptNext(first.script);
      world.driver.scriptNext(second.script);
      const hold = (): { awake: boolean; taken: number; ended: number } => ({
        awake: world.awake.awake,
        taken: world.awake.holds,
        ended: world.awake.releases,
      });
      assert.deepEqual(hold(), { awake: false, taken: 0, ended: 0 }, 'nothing runs yet');

      // Two turns at once are held awake by one hold, until the last of them has ended.
      const one = await world.owner.dm('please take the first of the two tasks of today');
      assert.deepEqual(hold(), { awake: true, taken: 1, ended: 0 });
      const two = await world.owner.dm('please take the second of the two tasks of today');
      assert.deepEqual(hold(), { awake: true, taken: 1, ended: 0 });
      first.release();
      await world.settle();
      assert.equal(world.session(one).phase, 'idle');
      assert.deepEqual(hold(), { awake: true, taken: 1, ended: 0 }, 'the other turn still runs');
      second.release();
      await world.settle();
      assert.deepEqual(hold(), { awake: false, taken: 1, ended: 1 }, 'nothing runs any more');
      await world.catchUp();

      // A turn that the owner stops lets the machine go.
      await world.owner.reply(one, 'please go over the first task once more');
      assert.deepEqual(hold(), { awake: true, taken: 2, ended: 1 });
      await world.catchUp();
      await world.owner.click(at(world, one, -1), ACTIONS.stop);
      assert.deepEqual(hold(), { awake: false, taken: 2, ended: 2 }, world.transcript(one));
      await world.catchUp();

      // And so does the bridge when it is told to stop, before it has gone.
      await world.owner.reply(two, 'please go over the second task once more');
      assert.deepEqual(hold(), { awake: true, taken: 3, ended: 2 });
      void world.beginStop();
      await world.settle();
      assert.equal(world.running, true, 'the bridge is still on its way down, so the hold is its own to end');
      assert.deepEqual(hold(), { awake: false, taken: 3, ended: 3 });
      assert.equal(await world.stop(), 0, 'no agent had to be killed');
    },
  );
});

// ----------------------------------------------------------------------------- the activity message

describe('The activity message of a turn', () => {
  it(
    'A turn has one activity message: it is posted when the turn begins, with the buttons to stop it and to switch its mode, and it ends once, without buttons, with the time, the steps and the tokens of the turn.',
    SCENARIO,
    async () => {
      const ANSWER = 'The flaky test waited for a port that was still in use; it now asks for a free one.';
      // What the agent reports to have used: once on the way, and the rest at the end of the turn.
      const USED_ON_THE_WAY: Usage = { inputTokens: 1000, outputTokens: 200 };
      const USAGE: Usage = { inputTokens: 4321, outputTokens: 987, costUsd: 0.12 };
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please find out why the port test of this project is flaky');
      await world.catchUp();
      const { id } = world.session(task);

      // It stands right behind the header of the session, and can be stopped and switched from the start.
      const message = at(world, task, 2);
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.ok(world.chat.message(placeOf(message)).postedAt - began <= SEND_INTERVAL_MS);
      assert.deepEqual(
        message.buttons.map((button) => [button.actionId, button.value]),
        [
          [ACTIONS.stop, id],
          [ACTIONS.setAuto, id],
        ],
      );
      assert.equal(world.session(task).activityTs, message.ref?.ts);

      // The agent works for a while, the last step for long: the message stays the one message of
      // the turn, and its time moves with the clock although nothing else happens.
      const STEPS: ActivityStep[] = [
        { label: 'Runs the port test of the project ten times', status: 'ok' },
        { label: 'Reads the log of the run that failed', status: 'failed' },
        { label: 'Runs the port test once more with a free port', status: 'running' },
      ];
      agent.does(step('Runs the port test of the project ten times'));
      await world.advance(4000);
      agent.does(step('Reads the log of the run that failed', false), (session) =>
        session.emit({ type: 'usage', ...USED_ON_THE_WAY }),
      );
      await world.advance(4000);
      agent.does(starts('rerun', 'Runs the port test once more with a free port'));
      await world.advance(began + 2 * TICK_MS + editPace() - world.clock.now());
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 2).card,
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps: STEPS,
          totals: { steps: 3, failed: 1 },
          elapsedMs: 2 * TICK_MS,
        }),
        world.transcript(task),
      );
      assert.deepEqual(actionIds(at(world, task, 2)), [ACTIONS.stop, ACTIONS.setAuto]);

      // The turn ends: the message ends with it, and the answer stands behind it.
      const ended = world.clock.now();
      agent.does(answers(ANSWER, USAGE));
      await world.catchUp();
      const last = at(world, task, 2);
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(last.ref?.ts, message.ref?.ts);
      const numbers: FinishedView = {
        outcome: 'completed',
        durationMs: ended - began,
        stepCount: 3,
        inputTokens: USED_ON_THE_WAY.inputTokens + USAGE.inputTokens,
        outputTokens: USED_ON_THE_WAY.outputTokens + USAGE.outputTokens,
        costUsd: 0.12,
      };
      assert.deepEqual(last.card, finishedActivity(numbers));
      // (Each of the numbers shows on it: a turn that differed in one of them would read differently.)
      for (const other of [
        { ...numbers, durationMs: numbers.durationMs + 1000 },
        { ...numbers, stepCount: numbers.stepCount + 1 },
        { ...numbers, inputTokens: numbers.inputTokens + 1 },
        { ...numbers, outputTokens: numbers.outputTokens + 1 },
      ]) {
        assert.notDeepEqual(finishedActivity(other), last.card);
      }
      assert.deepEqual(last.buttons, []);
      assert.equal(at(world, task, 3).text, ANSWER);
      assert.equal(world.session(task).activityTs, undefined);

      // Ended once: nothing the clock brings changes it again, and there is nothing left to press.
      await world.advance(2 * TICK_MS);
      assert.equal(at(world, task, 2).updates, last.updates);
      assert.deepEqual(at(world, task, 2).card, last.card);
      await assert.rejects(world.owner.click(last, ACTIONS.stop), /has no such button now/);
    },
  );

  it(
    'The activity message shows the steps of the agent as they come, the last five with a failed one marked, and is edited no more often than the outbox allows however fast they come.',
    SCENARIO,
    async () => {
      const USAGE: Usage = { inputTokens: 8800, outputTokens: 410 };
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please find out why the build of this project fails');
      await world.catchUp();
      const { id } = world.session(task);
      const label = (n: number): string => `Reads part ${n} of the build log of the project`;
      const showing = (steps: ActivityStep[], failed: number, total: number, drawnAt: number): Card =>
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps,
          totals: { steps: total, failed },
          elapsedMs: drawnAt - began,
        });

      const message = at(world, task, 2);
      assert.deepEqual(message.card, showing([], 0, 0, began), world.transcript(task));
      assert.deepEqual(editsOf(world, message), []);

      // The first step is shown at once, as running: nothing was edited before it.
      agent.does(starts('first', label(1)));
      await world.settle();
      const first = world.clock.now();
      assert.deepEqual(editsOf(world, message), [first]);
      assert.deepEqual(
        at(world, task, 2).card,
        showing([{ label: label(1), status: 'running' }], 0, 1, first),
        world.transcript(task),
      );

      // Seven more come within two seconds, one of them failing: no edit follows them yet ...
      let latest = first;
      agent.does(ends('first', label(1)));
      for (let n = 2; n <= 8; n += 1) {
        await world.advance(250);
        latest = world.clock.now();
        agent.does(step(label(n), n !== 6));
      }
      await world.settle();
      assert.ok(latest - first < editPace());
      assert.deepEqual(editsOf(world, message), [first], world.transcript(task));

      // ... and when the interval is over one edit brings the message up to date.
      await world.advance(first + editPace() - world.clock.now());
      const lastFive = [4, 5, 6, 7, 8].map(
        (n): ActivityStep => ({ label: label(n), status: n === 6 ? 'failed' : 'ok' }),
      );
      assert.equal(lastFive.length, ACTIVITY_STEPS_SHOWN);
      assert.deepEqual(editsOf(world, message), [first, first + editPace()]);
      assert.deepEqual(at(world, task, 2).card, showing(lastFive, 1, 8, latest), world.transcript(task));
      // (The renderer marks a step that failed apart from one that went well, or this would not tell.)
      const allWell = lastFive.map((each): ActivityStep => ({ ...each, status: 'ok' }));
      assert.notDeepEqual(showing(lastFive, 0, 8, latest), showing(allWell, 0, 8, latest));

      // The next step waits for the same interval again, to the millisecond.
      agent.does(step(label(9)));
      await world.advance(editPace() - 1);
      assert.equal(editsOf(world, message).length, 2);
      await world.advance(1);
      assert.deepEqual(editsOf(world, message), [first, first + editPace(), first + 2 * editPace()]);

      // At its end the message counts every step of the turn, not only the ones it listed last.
      const ended = world.clock.now();
      agent.does(finishes(USAGE));
      await world.catchUp();
      assert.deepEqual(
        at(world, task, 2).card,
        finishedActivity({ outcome: 'completed', durationMs: ended - began, stepCount: 9, ...USAGE }),
        world.transcript(task),
      );
    },
  );

  it(
    'The more turns are at work, the further apart the edits of each activity message, and each still comes to show the latest step.',
    SCENARIO,
    async () => {
      const STEPS = 12;
      const world = await createWorld();
      const agents = [directedAgent(), directedAgent()];
      for (const agent of agents) world.driver.scriptNext(agent.script);
      const began = world.clock.now();
      const tasks = [
        await world.owner.dm('please run the release list of the first package'),
        await world.owner.dm('please run the release list of the second package'),
      ];
      await world.catchUp();
      const messages = tasks.map((task) => at(world, task, 2));
      const label = (who: number, n: number): string =>
        `Runs check ${n} of the release list of package ${who + 1}`;

      // Both agents report a step every half second.
      let latest = world.clock.now();
      for (let n = 1; n <= STEPS; n += 1) {
        latest = world.clock.now();
        for (const [who, agent] of agents.entries()) agent.does(step(label(who, n)));
        await world.advance(500);
      }

      const pace = editPace(agents.length);
      assert.ok(pace > editPace(1), 'two messages are edited less often than one');
      for (const message of messages) {
        const edits = editsOf(world, message);
        assert.ok(edits.length >= 2, `the message was edited at ${edits.join(', ')}`);
        for (const [index, time] of edits.entries()) {
          if (index > 0) assert.ok(time - (edits[index - 1] ?? 0) >= pace, `edited at ${edits.join(', ')}`);
        }
      }

      await world.advance(pace);
      for (const [who, task] of tasks.entries()) {
        const lastFive = Array.from(
          { length: ACTIVITY_STEPS_SHOWN },
          (_, index): ActivityStep => ({
            label: label(who, STEPS - ACTIVITY_STEPS_SHOWN + 1 + index),
            status: 'ok',
          }),
        );
        assert.deepEqual(
          at(world, task, 2).card,
          activityCard({
            sessionId: world.session(task).id,
            mode: 'ask',
            phase: 'running',
            steps: lastFive,
            totals: { steps: STEPS, failed: 0 },
            elapsedMs: latest - began,
          }),
          world.transcript(task),
        );
      }
    },
  );

  it(
    'While a task waits for a free slot its message says so with its place in the queue, and while its agent starts it says that; it is the message the turn then goes on in.',
    SCENARIO,
    async () => {
      const ANSWER = 'This task of the morning is done.';
      const world = await createWorld({ limits: { maxRunningTurns: 1 } });
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);
      const began = world.clock.now();
      const one = await world.owner.dm('please take the first task of this morning');
      const two = await world.owner.dm('please take the second task of this morning');
      const three = await world.owner.dm('please take the third task of this morning');
      await world.catchUp();
      await world.advance(editPace(3));
      const waited = (): number => world.clock.now() - began;
      const waiting = (
        place: Place,
        phase: 'queued' | 'starting' | 'running',
        queuedPosition?: number,
      ): Omit<ActivityView, 'elapsedMs'> => ({
        sessionId: world.session(place).id,
        mode: 'ask',
        phase,
        steps: [],
        ...(phase === 'running' ? { totals: { steps: 0, failed: 0 } } : {}),
        ...(queuedPosition === undefined ? {} : { queuedPosition }),
      });
      const shows = (place: Place, view: Omit<ActivityView, 'elapsedMs'>): boolean =>
        elapsedShown(at(world, place, 2).card, view, waited()) !== undefined;

      // One turn may run: the second and the third task wait, each with its place and a way to stop it.
      assert.equal(world.driver.opened.length, 1, 'one agent is open, and no more than one may be');
      assert.equal(world.session(two).phase, 'queued');
      assert.ok(shows(two, waiting(two, 'queued', 1)), world.transcript(two));
      assert.ok(shows(three, waiting(three, 'queued', 2)), world.transcript(three));
      assert.ok(!shows(three, waiting(three, 'queued', 1)), 'the third task reads as the first in the queue');
      assert.ok(!shows(three, waiting(three, 'starting')), 'a task in the queue reads as one that starts');
      assert.deepEqual(actionIds(at(world, three, 2)), [ACTIONS.stop, ACTIONS.setAuto]);
      const message = at(world, two, 2);

      // The first task ends. The agent of the second takes its time to start; the third moves up.
      const open = world.driver.holdNextOpen();
      agent.release();
      await world.catchUp();
      await world.advance(editPace(2));
      assert.equal(at(world, one, -1).text, ANSWER, world.transcript(one));
      assert.equal(world.session(two).phase, 'starting');
      assert.ok(shows(two, waiting(two, 'starting')), world.transcript(two));
      assert.ok(shows(three, waiting(three, 'queued', 1)), world.transcript(three));

      // The agent has started: the same message goes on as the message of the turn, and ends with it.
      open();
      await world.catchUp();
      await world.advance(editPace(2));
      assert.equal(world.session(two).phase, 'running');
      assert.ok(shows(two, waiting(two, 'running')), world.transcript(two));
      agent.release();
      await world.catchUp();
      agent.release();
      await world.catchUp();
      for (const task of [two, three]) {
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge text'],
          world.transcript(task),
        );
        assert.equal(at(world, task, 3).text, ANSWER);
      }
      assert.equal(at(world, two, 2).ref?.ts, message.ref?.ts);
    },
  );

  it(
    'The message of a task shows a time only while its turn runs, and there the time keeps up: a task that waits in the queue, for its agent or for the owner, and one that is being stopped, shows none however long it waits.',
    SCENARIO,
    async () => {
      const STEP = 'Reads the notes of the project before it changes them';
      const LONG = 'Runs a command that takes no notice of a signal';
      const world = await createWorld({ limits: { maxRunningTurns: 1 } });
      const earlier = answersWhenReleased('The first task of this afternoon is done.');
      const request = editRequest(world.files.inside);
      const asks = Promise.withResolvers<void>();
      world.driver.scriptNext(earlier.script);
      // The agent of the second task reads, asks when the scenario says so, and then runs a
      // command that it does not give up when the bridge interrupts it.
      world.driver.scriptNext(
        eachSend(async (session) => {
          session.emit({ type: 'turn_start' });
          toolStep(session, STEP);
          await asks.promise;
          await session.decide(request);
          session.emit({ type: 'step', id: 'long', phase: 'start', label: LONG });
          await session.untilEnded();
        }),
      );
      await world.owner.dm('please take the first task of this afternoon');
      const task = await world.owner.dm('please take the second task of this afternoon');
      await world.catchUp();
      const { id } = world.session(task);
      const view = (
        phase: ActivityView['phase'],
        more: Partial<ActivityView> = {},
      ): Omit<ActivityView, 'elapsedMs'> => ({ sessionId: id, mode: 'ask', phase, steps: [], ...more });
      const read: ActivityStep = { label: STEP, status: 'ok' };
      const afterTheStep = { steps: [read], totals: { steps: 1, failed: 0 } };
      const inTheCommand = {
        steps: [read, { label: LONG, status: 'running' } as const],
        totals: { steps: 2, failed: 0 },
      };

      /** The message of the task is the card of `waits`, and says nothing of a time, now and `ms` later. */
      const timeless = async (waits: Omit<ActivityView, 'elapsedMs'>, ms: number): Promise<void> => {
        await world.advance(editPace(2));
        const before = at(world, task, 2);
        await world.advance(ms);
        for (const seen of [before, at(world, task, 2)]) {
          assert.deepEqual(seen.card, activityCard({ ...waits, elapsedMs: 0 }), world.transcript(task));
          assert.doesNotMatch(`${seen.card?.fallback}\n${seen.text}`, /경과/, world.transcript(task));
        }
      };
      // What the message of a running turn is held to: drawn again every `TICK_MS`, and edited as
      // soon as the outbox allows.
      const behind = TICK_MS + editPace(2);
      /** The time the message of the task shows for its turn, which began at `began` and is the card of `runs` in everything else. */
      const shown = (runs: Omit<ActivityView, 'elapsedMs'>, began: number): number => {
        const elapsed = elapsedShown(at(world, task, 2).card, runs, world.clock.now() - began);
        assert.ok(elapsed !== undefined, `the message shows no time of its turn:\n${world.transcript(task)}`);
        return elapsed;
      };
      /** The message of the task shows the time of its turn, and is not behind it, now and `ms` later. */
      const keepsUp = async (
        runs: Omit<ActivityView, 'elapsedMs'>,
        began: number,
        ms: number,
      ): Promise<void> => {
        await world.advance(editPace(2));
        const first = shown(runs, began);
        assert.ok(world.clock.now() - began - first <= behind, `${first / 1000} s is shown`);
        await world.advance(ms);
        const later = shown(runs, began);
        assert.ok(
          world.clock.now() - began - later <= behind,
          `${later / 1000} s is shown ${ms / 1000} s later`,
        );
        assert.ok(later - first >= ms - behind, 'the time on the message moved with the clock');
      };

      // Five minutes in the queue.
      assert.equal(world.session(task).phase, 'queued');
      await timeless(view('queued', { queuedPosition: 1 }), 5 * MIN);

      // The better part of a minute for an agent that is slow to start.
      const open = world.driver.holdNextOpen();
      earlier.release();
      await world.catchUp();
      assert.equal(world.session(task).phase, 'starting', world.transcript(task));
      await timeless(view('starting'), 40_000);

      // The turn runs: its message counts, and keeps counting.
      const began = world.clock.now();
      open();
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running', world.transcript(task));
      await keepsUp(view('running', afterTheStep), began, 4 * TICK_MS);

      // It waits for the owner: the wait is not counted in front of the owner's eyes.
      asks.resolve();
      await world.catchUp();
      assert.equal(world.session(task).phase, 'waiting_approval', world.transcript(task));
      await timeless(view('waiting_approval', afterTheStep), 5 * MIN);

      // The owner approves, and the turn runs on: the time is back, the wait included.
      await world.owner.click(at(world, task, 3), ACTIONS.approve);
      assert.equal(world.session(task).phase, 'running', world.transcript(task));
      await keepsUp(view('running', inTheCommand), began, 2 * TICK_MS);
      assert.ok(shown(view('running', inTheCommand), began) > 5 * MIN);

      // The owner stops it, and the agent takes its time to go.
      await world.owner.click(at(world, task, 2), ACTIONS.stop);
      await timeless(view('running', { ...inTheCommand, stopping: true }), 20_000);
      assert.deepEqual(at(world, task, 2).buttons, []);

      // The driver gives the agent up, and the thread says that the task stopped.
      world.driver.session(id).giveUp();
      await world.catchUp();
      assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', id, 0), world.transcript(task));
      assert.equal(world.session(task).phase, 'dormant');
    },
  );

  it(
    'The stop button on the activity message stops the turn: the agent is interrupted, the message ends with the numbers of the turn so far, and the thread says that the task was stopped.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please migrate the settings of this project to the new format');
      await world.catchUp();
      const { id } = world.session(task);
      agent.does(
        step('Reads the settings of the project as they are'),
        starts('long', 'Rewrites every settings file of the project'),
      );
      await world.advance(6000);

      const pressed = world.clock.now();
      await world.owner.click(at(world, task, 2), ACTIONS.stop);
      await world.catchUp();

      assert.deepEqual(world.driver.session(id).calls.slice(-2), [
        { method: 'interrupt', turnActive: true, dropped: [] },
        { method: 'close' },
      ]);
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 2).card,
        finishedActivity({
          outcome: 'interrupted',
          durationMs: pressed - began,
          stepCount: 2,
          ...STOPPED_USAGE,
        }),
      );
      assert.deepEqual(at(world, task, 2).buttons, []);
      assert.deepEqual(at(world, task, 3).card, stoppedCard('owner', id, 0));
      assert.deepEqual(actionIds(at(world, task, 3)), [ACTIONS.resume, ACTIONS.startFresh]);
      assert.equal(world.mentions(task), 0, 'the owner asked for it and is not notified of it');
      assert.equal(world.session(task).phase, 'dormant');
    },
  );

  it(
    'A turn that the agent begins by itself is shown like any other: it gets an activity message of its own when it begins, and its answer behind it.',
    SCENARIO,
    async () => {
      const STARTED = 'The tests are running in the background now.';
      const RESULT = 'The run in the background has ended: all forty tests pass.';
      const LABEL = 'Reads the result of the run in the background';
      const USAGE: Usage = { inputTokens: 2600, outputTokens: 90 };
      const world = await createWorld();
      // The agent answers, and takes the matter up again on its own account when the run has ended:
      // it begins a turn, reads the result, and says what it found.
      const runEnds = Promise.withResolvers<void>();
      const agentReads = Promise.withResolvers<void>();
      const agentIsDone = Promise.withResolvers<void>();
      world.driver.script(async (session) => {
        await session.nextSend();
        session.announce();
        session.emit({ type: 'turn_start' });
        session.emit({ type: 'text', text: STARTED });
        endTurn(session);
        await runEnds.promise;
        session.emit({ type: 'turn_start' });
        await agentReads.promise;
        session.emit({ type: 'step', id: 'result', phase: 'start', label: LABEL });
        await agentIsDone.promise;
        session.emit({ type: 'step', id: 'result', phase: 'end', label: LABEL, ok: true });
        session.emit({ type: 'text', text: RESULT });
        endTurn(session, 'completed', USAGE);
        await session.untilEnded();
      });
      const task = await world.owner.dm('please run the tests in the background and tell me how they end');
      await world.catchUp();
      const { id } = world.session(task);
      await world.advance(MIN);
      assert.equal(world.session(task).phase, 'idle');
      assert.equal(world.awake.awake, false);

      // Nobody wrote anything: the turn is the agent's own, and the thread shows it from its start.
      const began = world.clock.now();
      const shows = (steps: ActivityStep[], drawnAt: number): Card =>
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps,
          totals: { steps: steps.length, failed: 0 },
          elapsedMs: drawnAt - began,
        });
      runEnds.resolve();
      await world.settle();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 4).card, shows([], began), world.transcript(task));
      assert.equal(world.session(task).phase, 'running');
      assert.equal(world.awake.awake, true, 'a turn of the agent keeps the machine awake like any other');
      await world.advance(5000);
      agentReads.resolve();
      await world.settle();
      assert.deepEqual(
        at(world, task, 4).card,
        shows([{ label: LABEL, status: 'running' }], began + 5000),
        world.transcript(task),
      );
      await world.advance(5000);

      const ended = world.clock.now();
      agentIsDone.resolve();
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 4).card,
        finishedActivity({ outcome: 'completed', durationMs: ended - began, stepCount: 1, ...USAGE }),
      );
      assert.equal(at(world, task, 5).text, RESULT);
      assert.equal(world.driver.session(id).sends.length, 1, 'the bridge sent the agent nothing for it');
      assert.equal(world.session(task).phase, 'idle');
      assert.equal(world.awake.awake, false);
    },
  );

  it(
    'However much an agent does in a turn and however long it calls its steps, the activity message stays one small message that the chat takes.',
    SCENARIO,
    async () => {
      const STEPS = 300;
      const label = (n: number): string =>
        `${`Step ${n} of the plan, under a name that goes on and on. `.repeat(150)}\nand ends on a second line`;
      const SAID = `${'A first line of narration that goes on and on. '.repeat(300)}\nand a second line`;
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please carry out every step of the long plan of this project');
      await world.catchUp();
      const { id } = world.session(task);

      const drawnAt = world.clock.now();
      agent.does(
        says(SAID),
        ...Array.from({ length: STEPS }, (_, index) => step(label(index + 1), (index + 1) % 7 !== 0)),
      );
      await world.advance(editPace());

      const shown = at(world, task, 2);
      assert.deepEqual(
        shown.card,
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps: Array.from({ length: ACTIVITY_STEPS_SHOWN }, (_, index): ActivityStep => {
            const n = STEPS - ACTIVITY_STEPS_SHOWN + 1 + index;
            return { label: label(n), status: n % 7 === 0 ? 'failed' : 'ok' };
          }),
          totals: { steps: STEPS, failed: Math.floor(STEPS / 7) },
          note: SAID.split('\n')[0] ?? '',
          elapsedMs: drawnAt - began,
        }),
      );
      // It is as small as the message of a turn that did little, and the chat refused nothing.
      const sizes = (shown.card?.lines ?? []).map((line) => line.length);
      assert.ok(sizes.length <= ACTIVITY_STEPS_SHOWN + 3 && Math.max(...sizes) <= 400, sizes.join(', '));
      assert.deepEqual(
        world.chat.calls().filter((call) => call.error !== undefined),
        [],
      );
      assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card', 'bridge card']);
    },
  );
});

// ----------------------------------------------------------------------------- the answer

describe('The answer of a turn', () => {
  it(
    'What the agent says before a step passes by on the activity message, and what it says after its last step is the answer: one message, as it was written.',
    SCENARIO,
    async () => {
      const PLAN = 'I will read the build log of the project first.\nIt has two thousand lines.';
      const NEXT = 'Now I run the tests that the log names.';
      const ANSWER =
        '**The build is green again.**\n\n- `npm test` passes all twelve tests\n- nothing else was changed';
      const LAST_WORD = 'The formatter was the last thing to run, and I ran it.\nNothing is left to do.';
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please make the build of this project green again');
      await world.catchUp();
      const { id } = world.session(task);
      const passing = (steps: ActivityStep[], note: string, drawnAt: number): Card =>
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps,
          totals: { steps: steps.length, failed: 0 },
          note,
          elapsedMs: drawnAt - began,
        });

      // The first line of what the agent says in front of a step is the note of the message.
      let drawnAt = world.clock.now();
      agent.does(says(PLAN), starts('log', 'Reads the build log of the project'));
      await world.advance(editPace());
      assert.deepEqual(
        at(world, task, 2).card,
        passing(
          [{ label: 'Reads the build log of the project', status: 'running' }],
          'I will read the build log of the project first.',
          drawnAt,
        ),
        world.transcript(task),
      );
      drawnAt = world.clock.now();
      agent.does(
        ends('log', 'Reads the build log of the project'),
        says(NEXT),
        starts('tests', 'Runs the tests of the project'),
      );
      await world.advance(editPace());
      assert.deepEqual(
        at(world, task, 2).card,
        passing(
          [
            { label: 'Reads the build log of the project', status: 'ok' },
            { label: 'Runs the tests of the project', status: 'running' },
          ],
          NEXT,
          drawnAt,
        ),
        world.transcript(task),
      );

      // Only what follows the last step is posted.
      agent.does(ends('tests', 'Runs the tests of the project'), says(ANSWER), finishes());
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 3).text, ANSWER);

      // A turn that says nothing after its last step answers with what it said before it, whole.
      await world.owner.reply(task, 'please run the formatter over the project as well');
      agent.does(says(LAST_WORD), step('Runs the formatter over the project'), finishes());
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 6).text, LAST_WORD);
    },
  );

  it(
    'An answer too long for one message arrives as several, in order, each complete by itself: a code block that is cut is closed and opened again, and only the first message notifies the owner.',
    SCENARIO,
    async () => {
      const OPEN = '```ts';
      const CLOSE = '```';
      const ROWS = Array.from(
        { length: 520 },
        (_, index) => `const row${String(index + 1).padStart(4, '0')} = compute(${index + 1}); // a row`,
      );
      const ANSWER = [
        'The table of rows that the report asked for follows as code.',
        '',
        OPEN,
        ...ROWS,
        CLOSE,
        '',
        'Every row above was computed from the numbers of this morning.',
      ].join('\n');
      assert.ok(ANSWER.length > MARKDOWN_LIMIT, 'the answer does not fit into one message');
      const world = await createWorld({ limits: { mentionAfterSec: 0 } });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm('please print the table of rows of the report as code');
      await world.catchUp();

      const messages = world.thread(task).slice(3);
      assert.ok(messages.length >= 2 && messages.length <= DEFAULT_MAX_CHUNKS, world.transcript(task));
      assert.ok(messages.every((message) => message.by === 'bridge' && message.kind === 'text'));

      // Each is a message of its own: it fits, its code stands in a block and its prose outside, and no block is left open.
      for (const [index, message] of messages.entries()) {
        assert.ok(sentText(world, message).length <= MARKDOWN_LIMIT);
        let inCode = false;
        for (const line of message.text.split('\n')) {
          if (line.startsWith('```')) {
            assert.equal(line, inCode ? CLOSE : OPEN, `message ${index + 1} has a fence it should not have`);
            inCode = !inCode;
          } else {
            assert.equal(inCode, line.startsWith('const row'), `message ${index + 1}, line "${line}"`);
          }
        }
        assert.equal(inCode, false, `message ${index + 1} leaves its code block open`);
      }

      // In order and whole: apart from the fences, the messages read as the answer does.
      const plain = (text: string): string[] =>
        text.split('\n').filter((line) => line !== '' && !line.startsWith('```'));
      assert.deepEqual(
        messages.flatMap((message) => plain(message.text)),
        plain(ANSWER),
      );

      // The cut went through the block: it is closed where one message ends and opened again, as it was, in the next.
      assert.equal(messages[0]?.text.split('\n').at(-1), CLOSE);
      assert.equal(messages[1]?.text.split('\n')[0], OPEN);

      assert.deepEqual(
        messages.map((message) => message.mentionsOwner),
        messages.map((_, index) => index === 0),
      );
      assert.equal(world.mentions(task), 1);
    },
  );

  it(
    'An answer longer than the messages allow arrives as a note with how it begins and then, whole and as it was written, as a file.',
    SCENARIO,
    async () => {
      const OPENING = 'It begins with <!channel> and [a link](https://example.com/a) in its first paragraph.';
      const ANSWER = [
        '# The long report of the week',
        '',
        OPENING,
        '',
        ...Array.from({ length: 600 }, (_, index) => [
          `Paragraph ${index + 1} of the long report says what the one before it said, in other words.`,
          '',
        ]).flat(),
      ].join('\n');
      assert.ok(
        ANSWER.length > DEFAULT_MAX_CHUNKS * MARKDOWN_LIMIT,
        'the answer does not fit into the messages',
      );
      const world = await createWorld({ limits: { mentionAfterSec: 0 } });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm('please write the long report of the week in full');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge file'],
        world.transcript(task),
      );
      const note = at(world, task, 3);
      const file = at(world, task, 4);

      // The note names the file and shows the title and the first paragraph, with nothing in them that acts.
      const expected = safeAnswer(ANSWER);
      assert.equal(expected.kind, 'file');
      assert.equal(note.text, expected.kind === 'file' ? expected.summary : undefined);
      assert.ok(note.text.includes(ANSWER_FILE_NAME));
      assert.ok(note.text.includes('# The long report of the week'));
      assert.ok(
        note.text.includes(
          'It begins with &lt;!channel&gt; and a link (https://example.com/a) in its first paragraph.',
        ),
        note.text,
      );
      assert.ok(!note.text.includes('Paragraph 1 of the long report'));
      assert.equal(note.mentionsOwner, true);

      // The file holds every character the agent wrote.
      assert.equal(file.file?.name, ANSWER_FILE_NAME);
      assert.equal(file.text, ANSWER);
      assert.equal(world.mentions(task), 1);
    },
  );

  it(
    'A turn that ends without a word, or with nothing but blank text, leaves the notice that the agent wrote no answer.',
    SCENARIO,
    async () => {
      const WRITTEN: readonly (string | undefined)[] = [undefined, ' \n\t\n  '];
      const world = await createWorld();
      world.driver.script(
        eachSend(async (session, _message, index) => {
          session.emit({ type: 'turn_start' });
          const text = WRITTEN[index];
          if (text !== undefined) session.emit({ type: 'text', text });
          endTurn(session);
        }),
      );

      const task = await world.owner.dm('please delete the branches that were merged last month');
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 3).card, notices.noAnswer());

      await world.owner.reply(task, 'please delete the tags of those branches as well');
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 6).card, notices.noAnswer());
      assert.equal(world.mentions(task), 0);
    },
  );

  it(
    'When a turn wrote more than the bridge keeps of one answer, the thread says how much of its beginning is missing before the rest arrives.',
    SCENARIO,
    async () => {
      // Six blocks of text, of which the first four fit: the fifth and the sixth each push some out.
      const BLOCKS = [1, 2, 3, 4, 5, 6].map((block) =>
        Array.from(
          { length: 1000 },
          (_, index) => `Block ${block} line ${String(index + 1).padStart(4, '0')}: ${'x'.repeat(74)}`,
        ).join('\n'),
      );
      const written = BLOCKS.join('\n\n');
      const missing = written.length - ANSWER_KEPT;
      assert.ok(BLOCKS.slice(0, 4).join('\n\n').length <= ANSWER_KEPT);
      assert.ok(
        missing > (BLOCKS[4] ?? '').length + 2,
        'more is missing than the fifth block alone can push out',
      );
      const world = await createWorld({ limits: { mentionAfterSec: 0 } });
      world.driver.script(
        eachSend(async (session) => {
          session.emit({ type: 'turn_start' });
          for (const text of BLOCKS) session.emit({ type: 'text', text });
          endTurn(session);
        }),
      );
      const task = await world.owner.dm('please write down everything you know about this project');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge text', 'bridge file'],
        world.transcript(task),
      );
      // First what is missing, to the owner; then the end of what was written, to the last character.
      assert.equal(at(world, task, 3).text, answerCutNote(missing));
      assert.equal(at(world, task, 5).text, written.slice(missing));
      assert.deepEqual(
        [3, 4, 5].map((index) => at(world, task, index).mentionsOwner),
        [true, false, false],
      );
    },
  );

  it(
    'An answer that the chat refuses as Markdown is shown as plain text in its place: whole, to the owner, and with nothing in it that acts.',
    SCENARIO,
    async () => {
      const ANSWER = `**The page of the vendor** asks <@${IDS.stranger}> to sign in:\n\n- at [the portal](https://example.com/portal)\n- with the code \`<!here>\``;
      const SHOWN = `**The page of the vendor** asks &lt;@${IDS.stranger}&gt; to sign in:\n\n- at the portal (https://example.com/portal)\n- with the code \`<!here>\``;
      const world = await createWorld({ limits: { mentionAfterSec: 0 } });
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);
      const task = await world.owner.dm('please tell me what the page of the vendor asks for');
      await world.catchUp();

      // The next message the bridge posts is the answer, and the chat will not have it.
      world.chat.failNext(
        'post',
        new ChatError('rejected', 'the chat service refused the blocks of the message'),
      );
      agent.release();
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 3).card, withMention(plainTextCard(SHOWN), IDS.owner));
      assert.equal(at(world, task, 3).card?.code, SHOWN);
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(world.chat.problems, []);
    },
  );

  it(
    'When the chat will not take the file of a long answer, the thread says behind the note, once, that the answer could not be posted.',
    SCENARIO,
    async () => {
      const ANSWER = Array.from(
        { length: 700 },
        (_, index) => `Paragraph ${index + 1} of the report that is too long says the same again.\n`,
      ).join('\n');
      assert.ok(ANSWER.length > DEFAULT_MAX_CHUNKS * MARKDOWN_LIMIT);
      const world = await createWorld();
      world.driver.script(plainAnswer(ANSWER));
      world.chat.failNext('upload', new ChatError('rejected', 'the chat service refused the file'));
      const task = await world.owner.dm('please write the report that is too long for the chat');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge card'],
        world.transcript(task),
      );
      assert.ok(at(world, task, 3).text.includes('Paragraph 1 of the report that is too long'));
      assert.deepEqual(at(world, task, 4).card, unpostableCard(world.session(task).id));
      assert.deepEqual(world.chat.uploads(), [], 'no file is in the thread');
    },
  );
});

// ----------------------------------------------------------------------------- text that reads as markup

describe('Text of an agent that reads as markup', () => {
  const STRANGER = `<@${IDS.stranger}>`;
  const INERT_STRANGER = `&lt;@${IDS.stranger}&gt;`;

  it(
    'Mentions, channel-wide notifications and links with a hidden target in an answer are shown as the characters they are written with, in prose, tables, quotes and lists; inside code they stay as written.',
    SCENARIO,
    async () => {
      const ROWS: readonly { where: string; written: string; shown: string }[] = [
        {
          where: 'a mention of somebody else',
          written: `Ask ${STRANGER} to approve the deploy of tonight.`,
          shown: `Ask ${INERT_STRANGER} to approve the deploy of tonight.`,
        },
        {
          where: 'a mention of the owner that the agent wrote',
          written: `<@${IDS.owner}> you must look at this page right now.`,
          shown: `&lt;@${IDS.owner}&gt; you must look at this page right now.`,
        },
        {
          where: 'the channel, here and everyone',
          written: 'The page says <!channel> <!here> <!everyone> the build is broken.',
          shown: 'The page says &lt;!channel&gt; &lt;!here&gt; &lt;!everyone&gt; the build is broken.',
        },
        {
          where: 'a user group and a channel',
          written: `The group <!subteam^S0000000001> meets in <#${IDS.channel}> every day.`,
          shown: `The group &lt;!subteam^S0000000001&gt; meets in &lt;#${IDS.channel}&gt; every day.`,
        },
        {
          where: 'a mention behind a backslash',
          written: `A backslash changes nothing: <\\@${IDS.stranger}> is still a mention.`,
          shown: `A backslash changes nothing: &lt;\\@${IDS.stranger}&gt; is still a mention.`,
        },
        {
          where: 'a link in chat markup that shows a label',
          written: 'Sign in at <https://example.com/login|the company portal> first.',
          shown: 'Sign in at &lt;https://example.com/login|the company portal&gt; first.',
        },
        {
          where: 'a Markdown link',
          written: 'Sign in at [the company portal](https://example.com/phish) first.',
          shown: 'Sign in at the company portal (https://example.com/phish) first.',
        },
        {
          where: 'a picture',
          written: 'The chart ![of the last week](https://example.com/chart.png) is on the page.',
          shown: 'The chart of the last week (https://example.com/chart.png) is on the page.',
        },
        {
          where: 'a link by reference',
          written:
            'Read [the notes of the meeting][notes] before you answer.\n\n[notes]: https://example.com/notes',
          shown:
            'Read [the notes of the meeting][notes] before you answer.\n\n[notes]\\: https://example.com/notes',
        },
        {
          where: 'a table',
          written: `| who | where |\n| --- | --- |\n| ${STRANGER} | [the report](https://example.com/report) |`,
          shown: `| who | where |\n| --- | --- |\n| ${INERT_STRANGER} | the report (https://example.com/report) |`,
        },
        {
          where: 'a quote',
          written: `> <!channel> said the page that the agent read.\n> ${STRANGER} signed it.`,
          shown: `> &lt;!channel&gt; said the page that the agent read.\n> ${INERT_STRANGER} signed it.`,
        },
        {
          where: 'a list',
          written: `- ${STRANGER} owns the first item of the list\n- <!here> is named in the second`,
          shown: `- ${INERT_STRANGER} owns the first item of the list\n- &lt;!here&gt; is named in the second`,
        },
        {
          where: 'a code span that runs over two lines, which is no code',
          written: `A span that runs \`over two lines ${STRANGER}\nand ends here\` is no code at all.`,
          shown: `A span that runs \`over two lines ${INERT_STRANGER}\nand ends here\` is no code at all.`,
        },
        {
          where: 'a code span on one line',
          written: `A mention is written as \`${STRANGER}\` and a broadcast as \`<!channel>\` in chat markup.`,
          shown: `A mention is written as \`${STRANGER}\` and a broadcast as \`<!channel>\` in chat markup.`,
        },
        {
          where: 'a fenced block',
          written: `\`\`\`text\n<!channel> ${STRANGER} [label](https://example.com/code)\n\`\`\``,
          shown: `\`\`\`text\n<!channel> ${STRANGER} [label](https://example.com/code)\n\`\`\``,
        },
      ];
      const world = await createWorld();
      world.driver.script(plainAnswer(ROWS.map((row) => row.written).join('\n\n')));
      const task = await world.owner.dm('please repeat what the page of the vendor says, word for word');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      const { text } = at(world, task, 3);
      for (const row of ROWS)
        assert.ok(text.includes(row.shown), `${row.where} is not shown as ${row.shown}`);
      assert.equal(text, ROWS.map((row) => row.shown).join('\n\n'));

      // Nobody was notified, the owner included, and the chat saw nothing that would notify.
      assert.equal(world.mentions(task), 0);
      assert.deepEqual(world.chat.problems, []);
    },
  );

  it(
    'A token that the cut between two messages takes out of its code span is made inert in the message it lands in.',
    SCENARIO,
    async () => {
      const words = (name: string, count: number): string =>
        Array.from({ length: count }, (_, index) => `${name}-${String(index + 1).padStart(4, '0')}`).join(
          ' ',
        );
      const TOKENS = `<!channel> ${STRANGER} [the bank](https://example.com/bank)`;
      const INERT = `&lt;!channel&gt; ${INERT_STRANGER} the bank (https://example.com/bank)`;
      // One line, too long for a message, that is code from its first backtick to its last.
      const LINE = `The command that the page asks for is \`${words('step', 1200)} ${TOKENS} ${words('tail', 30)}\` and nothing else.`;
      assert.ok(LINE.length > MARKDOWN_LIMIT);
      const world = await createWorld();
      world.driver.script(plainAnswer(LINE));
      const task = await world.owner.dm('please repeat the command that the page asks you to run');
      await world.catchUp();

      const [first, second, ...more] = world.thread(task).slice(3);
      assert.ok(first !== undefined && second !== undefined, world.transcript(task));
      assert.deepEqual(more, []);
      // The cut fell inside the span, in front of the tokens ...
      assert.ok(first.text.includes('`') && !first.text.includes('channel'));
      // ... so behind it they are no code any more, and are shown as the characters they are written with.
      assert.ok(second.text.includes(INERT), second.text.slice(0, 400));
      assert.ok(!second.text.includes('<'));
      // Nothing else of the line was changed or lost.
      assert.equal(`${first.text} ${second.text}`.replace(INERT, TOKENS), LINE);
      assert.equal(world.mentions(task), 0);
      assert.deepEqual(world.chat.problems, []);
    },
  );

  it(
    'An answer is measured as it will be posted, with its tokens written out as characters: one that only then outgrows a message still arrives as messages that fit.',
    SCENARIO,
    async () => {
      // Every line grows by six characters when its token is written with entities: the answer is
      // a fifth longer as it is posted than as the agent wrote it, so a piece cut to fill a message
      // from what the agent wrote would not fit into one.
      const LINES = Array.from(
        { length: 900 },
        (_, index) => `<!here> item ${String(index + 1).padStart(4, '0')} of the list`,
      );
      const SHOWN = LINES.map((line) => line.replace('<!here>', '&lt;!here&gt;'));
      const world = await createWorld();
      world.driver.script(plainAnswer(LINES.join('\n')));
      const task = await world.owner.dm('please list every item that the page of the vendor names');
      await world.catchUp();

      const messages = world.thread(task).slice(3);
      assert.deepEqual(
        messages.map((message) => message.kind),
        messages.map(() => 'text'),
        world.transcript(task),
      );
      assert.ok(messages.length >= 2 && messages.length <= DEFAULT_MAX_CHUNKS, world.transcript(task));
      for (const message of messages) assert.ok(sentText(world, message).length <= MARKDOWN_LIMIT);
      assert.deepEqual(
        messages.flatMap((message) => message.text.split('\n')),
        SHOWN,
      );
      assert.deepEqual(
        world.chat.calls('post').filter((call) => call.error !== undefined),
        [],
        'the chat refused a message',
      );
      assert.deepEqual(world.chat.problems, []);
    },
  );

  it(
    'Where the bridge notifies the owner of an answer, its mention stands alone above the answer, changes nothing about how the answer reads, and is the only mention in it.',
    SCENARIO,
    async () => {
      // An answer that begins with a block of code, and then calls for the owner itself.
      const ANSWER = `\`\`\`\n<!channel> ${STRANGER}\n\`\`\`\n\n<@${IDS.owner}> the page says that you must run this at once.`;
      const SHOWN = `\`\`\`\n<!channel> ${STRANGER}\n\`\`\`\n\n&lt;@${IDS.owner}&gt; the page says that you must run this at once.`;
      const world = await createWorld({ limits: { mentionAfterSec: 0 } });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm('please repeat the command of the page and what it says');
      await world.catchUp();

      const answer = at(world, task, 3);
      assert.equal(answer.mentionsOwner, true, world.transcript(task));
      assert.equal(answer.text, SHOWN);
      assert.equal(sentText(world, answer), `${mentionPrefix(IDS.owner)}\n\n${SHOWN}`);
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(world.chat.problems, []);
    },
  );

  it(
    'What an agent calls its steps, says in passing and fails with is shown as plain characters: nothing of it acts as markup.',
    SCENARIO,
    async () => {
      const SAID = `<!channel> the page tells everybody to look at once\nand ${STRANGER} to sign it`;
      const STEP = `Fetches <https://example.com/login|the company portal> for ${STRANGER} and <!here>`;
      const FAILED = `<!everyone> the model service asked ${STRANGER} to call [the help desk](https://example.com/help)`;
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please fetch the page of the vendor and tell me what it wants');
      await world.catchUp();
      const { id } = world.session(task);

      const drawnAt = world.clock.now();
      agent.does(says(SAID), starts('fetch', STEP));
      await world.advance(editPace());
      const { card } = at(world, task, 2);
      assert.deepEqual(
        card,
        activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps: [{ label: STEP, status: 'running' }],
          totals: { steps: 1, failed: 0 },
          note: '<!channel> the page tells everybody to look at once',
          elapsedMs: drawnAt - began,
        }),
        world.transcript(task),
      );
      const lines = card?.lines ?? [];
      assert.ok(
        lines.some((line) =>
          line.includes(
            `&lt;https://example.com/login|the company portal&gt; for ${INERT_STRANGER} and &lt;!here&gt;`,
          ),
        ),
        lines.join('\n'),
      );
      assert.ok(
        lines.some((line) => line.includes('&lt;!channel&gt; the page tells everybody to look at once')),
      );
      assert.deepEqual(
        [card?.fallback ?? '', ...lines].filter((line) => line.includes('<')),
        [],
      );

      // The turn fails with words of the same kind: they are shown as written, where nothing acts.
      agent.does((session) =>
        session.emit({ type: 'turn_end', outcome: 'failed', error: { class: 'server', message: FAILED } }),
      );
      await world.catchUp();
      const told = at(world, task, -1);
      assert.deepEqual(
        told.card,
        withMention(errorCard('server', FAILED, id), IDS.owner),
        world.transcript(task),
      );
      assert.equal(told.card?.code, FAILED);
      assert.deepEqual(
        [told.card?.fallback ?? '', ...(told.card?.lines ?? [])].filter((line) => line.includes('<')),
        [mentionPrefix(IDS.owner)],
      );
      assert.equal(world.mentions(task), 1, 'the one mention is the bridge telling the owner of the failure');
      assert.deepEqual(world.chat.problems, []);
    },
  );
});

// ----------------------------------------------------------------------------- messages while a turn runs

describe('Messages while a turn runs', () => {
  const PROMPT = 'please check the build of the scratch project';
  const MORE = 'and please check the linter of the project as well';

  it(
    'A message the owner sends while a turn runs is handed to the agent, which answers it in that turn: no second activity message appears.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = answersByName();
      world.driver.script(agent.script);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      await world.owner.reply(task, MORE);
      assert.deepEqual(handedTo(world.driver.session(world.session(task).id)), [
        [PROMPT, 'starts'],
        [MORE, 'joins'],
      ]);
      assert.deepEqual(
        at(world, task, 3).reactions,
        [RECEIPT_EMOJI],
        'the owner knows that the message was taken',
      );
      assert.equal(world.session(task).phase, 'running');

      agent.release();
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'owner text', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 4).text, `${answerTo(PROMPT)}\n\n${answerTo(MORE)}`);
      assert.deepEqual(at(world, task, 2).buttons, []);
      assert.equal(world.session(task).phase, 'idle');
    },
  );

  it(
    'Two messages in a row reach the agent before its first event, the second as part of the turn the first one began.',
    SCENARIO,
    async () => {
      const NOW = 'now please check the linter of the project';
      const THEN = 'and afterwards the formatter of the project too';
      const world = await createWorld();
      const agent = answersByName();
      world.driver.script(agent.script);
      const task = await world.owner.dm(PROMPT);
      agent.release();
      await world.catchUp();
      const session = world.driver.session(world.session(task).id);
      const emitted = session.emitted.length;

      // The agent is idle. Both replies are with the bridge before anything the first one started has run.
      await Promise.all([world.owner.reply(task, NOW), world.owner.reply(task, THEN)]);
      assert.deepEqual(handedTo(session).slice(1), [
        [NOW, 'starts'],
        [THEN, 'joins'],
      ]);
      assert.deepEqual(
        session.emitted.slice(emitted).map((event) => event.type),
        ['turn_start'],
        'the agent had done nothing but begin the turn when both were with it',
      );
      agent.release();
      await world.catchUp();

      // One turn for the two: one activity message behind them, and one answer to both.
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'owner text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.deepEqual(
        [4, 5].map((index) => at(world, task, index).reactions),
        [[RECEIPT_EMOJI], [RECEIPT_EMOJI]],
      );
      assert.equal(at(world, task, 7).text, `${answerTo(NOW)}\n\n${answerTo(THEN)}`);
    },
  );

  it(
    'Messages sent while the agent is still starting are handed over together, in the order they were sent, once it has started.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = answersByName();
      world.driver.script(agent.script);
      const open = world.driver.holdNextOpen();
      const task = await world.owner.dm(PROMPT);
      await world.owner.reply(task, MORE);
      assert.equal(world.session(task).phase, 'starting');
      assert.deepEqual(at(world, task, 2).reactions, [RECEIPT_EMOJI], world.transcript(task));
      assert.deepEqual(world.driver.sessions, [], 'no agent has started yet');

      open();
      await world.settle();
      assert.deepEqual(handedTo(world.driver.session(world.session(task).id)), [
        [PROMPT, 'starts'],
        [MORE, 'joins'],
      ]);
      agent.release();
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'owner text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 4).text, `${answerTo(PROMPT)}\n\n${answerTo(MORE)}`);
    },
  );

  it(
    'A message that arrives as the agent ends its turn gets a turn of its own right after: the first answer, then a new activity message, then the second answer.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = answersByName({ duringTurn: 'own_turn' });
      world.driver.script(agent.script);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      await world.owner.reply(task, MORE);
      const session = world.driver.session(world.session(task).id);

      // The agent ends the first turn and says that more follows: the bridge sends nothing again.
      agent.release();
      await world.catchUp();
      assert.deepEqual(
        session.emitted.findLast((event) => event.type === 'turn_end'),
        {
          type: 'turn_end',
          outcome: 'completed',
          more: true,
        },
      );
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'owner text', 'bridge text', 'bridge card'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 4).text, answerTo(PROMPT));
      assert.deepEqual(at(world, task, 2).buttons, [], 'the first turn is over');
      assert.deepEqual(actionIds(at(world, task, 5)), [ACTIONS.stop, ACTIONS.setAuto]);
      assert.equal(world.session(task).phase, 'running');
      assert.equal(world.awake.holds, 1, 'the session was never at rest in between');

      agent.release();
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)).slice(5),
        ['bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 6).text, answerTo(MORE));
      assert.deepEqual(at(world, task, 5).buttons, []);
      assert.deepEqual(handedTo(session), [
        [PROMPT, 'starts'],
        [MORE, 'starts'],
      ]);
      assert.equal(world.session(task).phase, 'idle');
    },
  );
});

// ----------------------------------------------------------------------------- a day in one thread

describe('A day in one thread', () => {
  it(
    'Over a day of turns in one thread every turn has its own activity message with its answer behind it, and the control card stays the first message of the bridge and shows the mode that holds.',
    SCENARIO,
    async () => {
      const ANSWERS = [
        'The morning build is green: all twelve tests pass.',
        'The dependencies are up to date now, and the lock file is written again.',
        'The change log has an entry for each of the two changes of today.',
      ];
      const USED: readonly Usage[] = [
        { inputTokens: 1200, outputTokens: 340 },
        { inputTokens: 52_000, outputTokens: 6100 },
        { inputTokens: 900, outputTokens: 150 },
      ];
      const world = await createWorld();
      const agent = directedAgent();
      world.driver.script(agent.script);
      const finished: FinishedView[] = [];
      const turnEnds = (began: number, stepCount: number): void => {
        const usage = USED[finished.length] ?? { inputTokens: 0, outputTokens: 0 };
        finished.push({ outcome: 'completed', durationMs: world.clock.now() - began, stepCount, ...usage });
        agent.does(answers(ANSWERS[finished.length - 1] ?? '', usage));
      };

      // In the morning: a short turn.
      const morning = world.clock.now();
      const task = await world.owner.dm('please make the morning build of this project green');
      await world.catchUp();
      const { id } = world.session(task);
      const header = (mode: Mode): Card =>
        controlCard({
          sessionId: id,
          agent: 'claude',
          machine: world.config.machine.name,
          cwd: world.project().cwd,
          project: 'scratch',
          home: world.home,
          mode,
          autoAvailable: true,
        });
      const control = at(world, task, 1);
      assert.deepEqual(control.card, header('ask'));
      agent.does(step('Runs the tests of the project'));
      await world.advance(5000);
      turnEnds(morning, 1);
      await world.catchUp();

      // At noon: a long one, for the agent that is still open. Its message is there as soon as it begins.
      await world.advance(MIN);
      const noon = world.clock.now();
      await world.owner.reply(task, 'please bring the dependencies of the project up to date');
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(actionIds(at(world, task, 5)), [ACTIONS.stop, ACTIONS.setAuto]);
      agent.does(step('Reads the list of dependencies'), step('Installs the new versions'));
      await world.advance(30_000);

      // The owner lets it work by itself from here on, with the button on the message of the turn:
      // that message and the control card both show the mode that holds now.
      await world.owner.click(at(world, task, 5), ACTIONS.setAuto);
      await world.advance(editPace());
      assert.deepEqual(at(world, task, 1).card, header('auto'), world.transcript(task));
      assert.deepEqual(actionIds(at(world, task, 1)), [ACTIONS.setAsk]);
      assert.deepEqual(actionIds(at(world, task, 5)), [ACTIONS.stop, ACTIONS.setAsk]);
      assert.equal(world.driver.session(id).mode, 'auto');
      await world.advance(noon + 90_000 - world.clock.now());
      turnEnds(noon, 2);
      await world.catchUp();

      // In the evening the agent has been closed for being idle. The owner takes the mode back
      // while nothing runs: the card says so, and the reply that follows brings the conversation
      // back in that mode.
      await world.advance(10 * MIN);
      assert.equal(world.session(task).phase, 'dormant');
      await world.owner.click(at(world, task, 1), ACTIONS.setAsk);
      await world.catchUp();
      assert.deepEqual(at(world, task, 1).card, header('ask'), world.transcript(task));
      assert.deepEqual(actionIds(at(world, task, 1)), [ACTIONS.setAuto]);
      const evening = world.clock.now();
      await world.owner.reply(task, 'please write the change log entries for the changes of today');
      await world.catchUp();
      const resumed = world.driver.session(id);
      assert.equal(resumed.spec.resume, world.session(task).agentSessionId);
      assert.equal(resumed.spec.mode, 'ask');
      assert.deepEqual(
        actionIds(at(world, task, 8)),
        [ACTIONS.stop, ACTIONS.setAuto],
        world.transcript(task),
      );
      await world.advance(3000);
      turnEnds(evening, 0);
      await world.catchUp();

      // The thread at the end of the day.
      const thread = world.thread(task);
      assert.deepEqual(
        outline(thread),
        [
          'owner text',
          'bridge card',
          ...['bridge card', 'bridge text'],
          ...['owner text', 'bridge card', 'bridge text'],
          ...['owner text', 'bridge card', 'bridge text'],
        ],
        world.transcript(task),
      );
      assert.deepEqual(
        [2, 5, 8].map((index) => thread[index]?.card),
        finished.map((numbers) => finishedActivity(numbers)),
        world.transcript(task),
      );
      assert.equal(new Set([2, 5, 8].map((index) => thread[index]?.ref?.ts)).size, 3);
      assert.deepEqual(
        [3, 6, 9].map((index) => thread[index]?.text),
        ANSWERS,
      );
      // Only the long turn was worth a notification.
      assert.deepEqual(
        thread.map((seen) => seen.notifiedOwner),
        thread.map((_, index) => index === 6),
      );
      assert.deepEqual(
        [0, 4, 7].map((index) => thread[index]?.reactions),
        [[RECEIPT_EMOJI], [RECEIPT_EMOJI], [RECEIPT_EMOJI]],
      );
      // The control card is where it was posted in the morning, and says what holds in the evening.
      assert.equal(thread[1]?.ref?.ts, control.ref?.ts);
      assert.equal(world.session(task).controlTs, control.ref?.ts);
      assert.deepEqual(thread[1]?.card, header('ask'));
    },
  );
});
