/**
 * Restarts and failures, as the owner sees them: the process dies, the bridge is stopped in
 * order, the agent dies or cannot be started, the chat service fails, the store fails.
 *
 * The promise behind every scenario of this file: nothing the owner was given a receipt for is
 * lost without a word, nothing is said twice, and nothing keeps running that the owner believes
 * stopped.
 */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { safeAnswer } from '../../src/core/answer.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { ANSWER_FILE_NAME } from '../../src/core/chunk.ts';
import { DEFAULT_OUTBOX_OPTIONS } from '../../src/core/outbox.ts';
import {
  ACTIONS,
  agentFailures,
  approvalResolved,
  diedCard,
  endedActivity,
  finishedActivity,
  notices,
  openFailedCard,
  plainTextCard,
  restartCard,
  stoppedCard,
  unpostableCard,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT, TICK_MS } from '../../src/core/session.ts';
import { GROUPS_POLL_MS } from '../../src/core/sessions.ts';
import type { Card, PermissionRequest } from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { ANNOUNCE_EVERY_MS } from '../../src/runtime.ts';
import {
  eachSend,
  endTurn,
  ignoresInterrupt,
  oneApproval,
  plainAnswer,
  type Script,
  type SentMessage,
  stuckTurn,
} from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  diesWith,
  editRequest,
  endScenario,
  IDS,
  type Place,
  SEND_INTERVAL_MS,
  type Seen,
  type Sent,
  SHUTDOWN_AGENTS_MS,
  SHUTDOWN_SEND_MS,
  toolStep,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SCENARIO = { timeout: 20_000 };

const PROMPT = 'please make the build of this project green again';
const ANSWER = 'The build is green again: all twelve tests pass.';
const BUILD_PROMPT = 'please run the long build of this project';
const NOTES_PROMPT = 'please add a line to the notes of this project';
const RELEASE_PROMPT = 'please write the release notes of this project';
const FOLLOW_UP = 'and tell me which step of the build took the longest';
const STEP = 'Running the long build of the project';
const DEATH = 'The agent process ran out of memory and was killed by the system.';
const WRITTEN = 'The notes of the project have their new line.';
const NOT_WRITTEN = 'The notes of the project were left as they are.';

/** What an agent of these scenarios reports for a turn whose numbers a scenario looks at. */
const USAGE = { inputTokens: 1200, outputTokens: 340 };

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

/** Everything the bridge has put into a thread, in order. */
function said(world: World, place: Place): Seen[] {
  return world.thread(place).filter((seen) => seen.by === 'bridge');
}

/** The messages of the bridge in a thread that show exactly `card`. */
function showing(world: World, place: Place, card: Card): Seen[] {
  return said(world, place).filter((seen) => isDeepStrictEqual(seen.card, card));
}

/** The action id of every button the thread shows now. */
function buttonsIn(world: World, place: Place): string[] {
  return world.thread(place).flatMap(actionIds);
}

/** The message somebody wrote, as the thread shows it now. */
function written(world: World, sent: Sent): Seen {
  const seen = world.thread(sent).find((each) => each.ref?.ts === sent.ref.ts);
  assert.ok(seen, `the message is not in its thread:\n${world.transcript(sent)}`);
  return seen;
}

/** The notice of a start in the thread of a session whose turn the run before had cut. */
function interrupted(sessionId: string, undelivered = 0): Card {
  return withMention(restartCard(sessionId, { cut: true, undelivered }), IDS.owner);
}

// ----------------------------------------------------------------------------- what agents do

/** Every message is answered with what it said: what reached the agent can be read off the thread. */
function echo(message: Pick<SentMessage, 'text'>): string {
  return `The agent was told: ${message.text}`;
}

/** Every message starts a turn that works on one step until the bridge interrupts it. */
function worksUntilStopped(label: string = STEP): Script {
  return eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'step', id: 'work', phase: 'start', label });
    await session.interrupted();
    session.emit({ type: 'step', id: 'work', phase: 'end', label, ok: false });
    endTurn(session, 'interrupted', USAGE);
  });
}

/**
 * A point at which a script waits for the scenario: once the scenario says `pass()`, whatever
 * waits there goes on, and whatever comes there later does not wait.
 */
function checkpoint(): { passed: Promise<void>; pass(): void } {
  let open: () => void = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, pass: () => open() };
}

/**
 * A script whose turns work until the scenario says `ask()`, then ask for `request`, carry it out
 * when they may (`ran`) and answer with what came of it. A turn the bridge interrupts, before or
 * while it asks, ends as interrupted.
 */
function asksWhenTold(request: PermissionRequest): { script: Script; ask(): void; ran: PermissionRequest[] } {
  const told = checkpoint();
  const ran: PermissionRequest[] = [];
  const script = eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    const how = await Promise.race([
      told.passed.then(() => 'ask' as const),
      session.interrupted().then(() => 'stop' as const),
    ]);
    const decision = how === 'ask' ? await session.decide(request) : 'interrupted';
    if (decision === 'interrupted' || decision === 'withdrawn') {
      endTurn(session, 'interrupted');
      return;
    }
    if (decision.allow) ran.push(request);
    session.emit({ type: 'text', text: decision.allow ? WRITTEN : NOT_WRITTEN });
    endTurn(session);
  });
  return { script, ask: told.pass, ran };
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

/**
 * A store that cannot be written: until `end()`, or until the process is gone, the write of every
 * batch of the run that is up fails, through the fake's own `failNext`.
 */
function storeOutage(world: World): { end(): void } {
  const { store } = world;
  const working = store.batch.bind(store);
  let depth = 0;
  store.batch = <T>(fn: () => T): T => {
    // Only the outermost batch writes, so only that one takes a failure.
    if (depth === 0) store.failNext('batch');
    depth += 1;
    try {
      return working(fn);
    } finally {
      depth -= 1;
    }
  };
  return {
    end() {
      store.batch = working;
    },
  };
}

/** Move the clock until an ordered stop that was begun is over; resolves with the number of agents it killed. */
async function untilStopped(world: World, stopping: Promise<number>): Promise<number> {
  for (let waited = 0; world.running; waited += SEND_INTERVAL_MS) {
    assert.ok(waited <= SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS, 'the ordered stop did not come to its end');
    await world.advance(SEND_INTERVAL_MS);
  }
  return stopping;
}

// ----------------------------------------------------------------------------- the process dies

describe('The process dies in the middle of a turn', () => {
  it(
    'After the process dies while a request waits for the owner, the thread says once that the turn was interrupted, the request reads as cancelled, and a click on it decides nothing.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const request = editRequest(world.files.inside);
      const ran: PermissionRequest[] = [];
      world.driver.script(oneApproval(request, (allowed) => ran.push(allowed)));

      const task = await world.owner.dm(NOTES_PROMPT);
      await world.catchUp();
      const activity = at(world, task, 2);
      const card = at(world, task, 3);
      assert.deepEqual(actionIds(activity), [ACTIONS.stop, ACTIONS.setAuto], world.transcript(task));
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);

      await world.crash();
      const stored = world.session(task);
      assert.ok(stored.agentSessionId);
      const first = world.driver.session(stored.id);

      await world.start();
      await world.catchUp();

      // The activity message and the card stand where they stood, and say that it is over.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 2).ref?.ts, activity.ref?.ts);
      assert.deepEqual(at(world, task, 2).card, endedActivity('interrupted'));
      assert.equal(at(world, task, 3).ref?.ts, card.ref?.ts);
      assert.deepEqual(at(world, task, 3).card, approvalResolved('cancelled', request.summary));
      const notice = at(world, task, 4);
      assert.deepEqual(notice.card, interrupted(stored.id));
      // What is left to click: the mode of the session, and the way on.
      assert.deepEqual(buttonsIn(world, task), [ACTIONS.setAuto, ACTIONS.resume]);
      assert.equal(world.mentions(task), 2, 'the request when it was asked, and the notice');
      assert.equal(world.session(task).phase, 'dormant');

      // A screen that was not redrawn still shows the buttons of the request.
      const told = world.transcript(task);
      for (const choice of [ACTIONS.approve, ACTIONS.approveAndAuto, ACTIONS.deny]) {
        await world.owner.clickStale(card, choice);
        await world.catchUp();
        assert.equal(world.transcript(task), told, `a click on ${choice} changed the thread`);
      }
      assert.deepEqual(ran, [], 'nothing ran');
      assert.equal(first.decisions[0]?.outcome, 'abandoned');
      assert.equal(first.decisions[0]?.decision, undefined, 'the agent that asked was never answered');
      assert.equal(world.driver.opened.length, 1, 'no agent was opened for a request that is void');
      assert.equal(world.session(task).mode, 'ask');

      // The way on resumes the conversation the store named. The agent asks anew, and only that counts.
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const resumed = world.driver.session(stored.id);
      assert.notEqual(resumed, first);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(
        resumed.sends.map((sent) => sent.text),
        [CONTINUE_TEXT],
      );
      const again = at(world, task, -1);
      assert.deepEqual(
        actionIds(again),
        [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
        world.transcript(task),
      );
      assert.notEqual(again.ref?.ts, card.ref?.ts);
      assert.deepEqual(at(world, task, 3).card, approvalResolved('cancelled', request.summary));
      assert.deepEqual(ran, []);
      await world.owner.click(again, ACTIONS.approve);
      assert.deepEqual(ran, [request]);
    },
  );

  it(
    'What the agent was running when the process died is killed at the next start, and whatever survives keeps the task from going on until it is gone.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const groups = [2_000_000_001, 2_000_000_002];
      const readings: number[] = [];
      world.driver.script(
        eachSend(async (session, message) => {
          // The agent process and the command it runs, as the driver reads them when a turn begins.
          readings.push(world.clock.now());
          session.processGroups = { groups, readAt: world.clock.now() };
          session.emit({ type: 'turn_start' });
          if (session.spec.resume === undefined) {
            // The first conversation starts a command that never comes back.
            session.emit({ type: 'step', id: 'work', phase: 'start', label: STEP });
            await session.untilEnded();
          }
          session.emit({ type: 'text', text: echo(message) });
          endTurn(session);
        }),
      );

      const task = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      await world.advance(GROUPS_POLL_MS);
      const [readAt] = readings;
      assert.ok(readAt !== undefined);
      assert.deepEqual(world.session(task).processGroups, groups, 'the record names what the agent runs');

      const [gone, stubborn] = groups;
      assert.ok(gone !== undefined && stubborn !== undefined);
      world.processes.survivors.add(stubborn);
      await world.crash();
      const stored = world.session(task);
      await world.start();
      await world.catchUp();

      // Killed as they were read: a group that was given the same number later is not theirs.
      assert.deepEqual(world.processes.kills, [{ groups, startedBefore: readAt, survived: [stubborn] }]);
      const notice = at(world, task, -1);
      assert.deepEqual(notice.card, interrupted(stored.id), world.transcript(task));

      // While something of the run before lives, no second agent is started beside it.
      world.expectLogError('process groups of an earlier run survived, so no agent was opened');
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const refused = at(world, task, -1);
      assert.equal(refused.card?.code, agentFailures.open('leftovers'), world.transcript(task));
      assert.equal(refused.mentionsOwner, true);
      assert.deepEqual(actionIds(refused), [ACTIONS.resume]);
      assert.deepEqual(world.processes.kills.at(-1), {
        groups: [stubborn],
        startedBefore: readAt,
        survived: [stubborn],
      });
      assert.equal(world.driver.opened.length, 1, 'no agent was opened beside what survived');

      // Once it is gone, the same button goes on, with the conversation the store named.
      world.processes.survivors.clear();
      await world.owner.click(refused, ACTIONS.resume);
      await world.catchUp();
      assert.deepEqual(world.processes.kills.at(-1), {
        groups: [stubborn],
        startedBefore: readAt,
        survived: [],
      });
      assert.deepEqual(world.processes.killed(), [gone, stubborn]);
      const resumed = world.driver.session(stored.id);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(
        resumed.sends.map((sent) => sent.text),
        [CONTINUE_TEXT],
        'the owner continued twice and the agent is told once',
      );
      assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
    },
  );

  it(
    'After the machine itself was restarted no process group of the run before is killed, and where the system does not tell its boot they are killed as on the same boot.',
    SCENARIO,
    async () => {
      const groups = [2_000_000_001, 2_000_000_002];
      const rows = [
        { boot: 'boot-2', killed: false, what: 'after a restart of the machine' },
        { boot: undefined, killed: true, what: 'on a system that does not tell its boot' },
      ];
      for (const row of rows) {
        const world = await createWorld();
        let readAt = 0;
        world.driver.script(
          eachSend(async (session) => {
            readAt = world.clock.now();
            session.processGroups = { groups, readAt };
            session.emit({ type: 'turn_start' });
            await session.untilEnded();
          }),
        );
        const task = await world.owner.dm(BUILD_PROMPT);
        await world.catchUp();
        await world.advance(GROUPS_POLL_MS);
        assert.deepEqual(world.session(task).processGroups, groups, row.what);

        await world.crash();
        const stored = world.session(task);
        world.processes.bootIdAnswer = row.boot;
        await world.start();
        await world.catchUp();

        // After a restart of the machine the numbers belong to whoever was given them since.
        assert.deepEqual(
          world.processes.kills,
          row.killed ? [{ groups, startedBefore: readAt, survived: [] }] : [],
          row.what,
        );
        assert.deepEqual(world.session(task).processGroups, [], row.what);
        // The thread is told either way.
        assert.deepEqual(
          at(world, task, -1).card,
          interrupted(stored.id),
          `${row.what}:\n${world.transcript(task)}`,
        );

        world.assertClean();
        await world.dispose();
      }
    },
  );

  it(
    'Messages that were waiting when the process died are counted in the notice of their thread, and are what the agent gets first when the owner continues.',
    SCENARIO,
    async () => {
      const world = await createWorld({ limits: { maxRunningTurns: 1 } });
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);

      // One turn at a time: the second task waits for the first, and a reply waits with it.
      const first = await world.owner.dm(PROMPT);
      await world.catchUp();
      const second = await world.owner.dm(RELEASE_PROMPT);
      const reply = await world.owner.reply(second, FOLLOW_UP);
      await world.catchUp();
      assert.deepEqual(written(world, second).reactions, [RECEIPT_EMOJI]);
      assert.deepEqual(written(world, reply).reactions, [RECEIPT_EMOJI]);
      const waiting = at(world, second, -1);
      assert.deepEqual(actionIds(waiting), [ACTIONS.stop, ACTIONS.setAuto], world.transcript(second));

      await world.crash();
      const running = world.session(first);
      const queued = world.session(second);
      await world.start();
      await world.catchUp();

      // Each thread is told its own: a turn was cut in the first, and none in the second.
      assert.deepEqual(at(world, first, -1).card, interrupted(running.id), world.transcript(first));
      assert.deepEqual(
        outline(world.thread(second)),
        ['owner text', 'owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(second),
      );
      assert.equal(at(world, second, 3).ref?.ts, waiting.ref?.ts);
      assert.deepEqual(at(world, second, 3).card, endedActivity('interrupted'));
      const notice = at(world, second, 4);
      assert.deepEqual(
        notice.card,
        withMention(restartCard(queued.id, { cut: false, undelivered: 2 }), IDS.owner),
        world.transcript(second),
      );
      assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
      assert.deepEqual(
        world.driver.opened.map((spec) => spec.sessionId),
        [running.id],
        'nothing was started for the task that waits',
      );

      // The way on hands over what waited, as it was written and in its order, and adds nothing.
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const opened = world.driver.session(queued.id);
      assert.equal(opened.spec.resume, undefined, 'the task never had a conversation to resume');
      assert.deepEqual(opened.sends, [
        { text: RELEASE_PROMPT, id: second.ref.ts },
        { text: FOLLOW_UP, id: reply.ref.ts },
      ]);
      agent.release();
      await world.catchUp();
      assert.equal(at(world, second, -1).text, ANSWER, world.transcript(second));
    },
  );

  it(
    'An answer in several messages that the process dies in the middle of arrives whole after the start: every part once, and in its order.',
    SCENARIO,
    async () => {
      // Three paragraphs, each too long to share a message with another.
      const answer = ['first', 'second', 'third']
        .map(
          (which) =>
            `The ${which} part of the report on the build: ${'every package was built and tested, '.repeat(250)}and that is all of it.`,
        )
        .join('\n\n');
      const plan = safeAnswer(answer);
      assert.ok(plan.kind === 'chunks' && plan.chunks.length === 3, 'the answer takes three messages');

      const world = await createWorld();
      const agent = answersWhenReleased(answer, USAGE);
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const ended = world.clock.now();
      agent.release();

      // The process dies when the first part is in the thread and the others are not.
      const parts = (): string[] =>
        said(world, task)
          .filter((seen) => seen.kind === 'text')
          .map((seen) => seen.text);
      for (let waited = 0; parts().length === 0; waited += SEND_INTERVAL_MS) {
        assert.ok(waited < 10 * SEND_INTERVAL_MS, world.transcript(task));
        await world.advance(SEND_INTERVAL_MS);
      }
      assert.deepEqual(parts(), plan.chunks.slice(0, 1), world.transcript(task));
      await world.crash();
      assert.equal(world.sending(task), true, 'the store holds what has not left');

      await world.start();
      await world.catchUp();
      assert.deepEqual(parts(), plan.chunks, world.transcript(task));
      // The turn had ended and the owner is being told how: the start has nothing of its own to say.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge text', 'bridge text'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 2).card,
        finishedActivity({ outcome: 'completed', durationMs: ended - began, stepCount: 0, ...USAGE }),
      );
      assert.equal(world.mentions(task), 0);
      assert.deepEqual(world.store.listPendingPosts(), []);
    },
  );

  it(
    'A restart says nothing in the thread of a task that had been answered, or that the owner had stopped to its end.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      world.driver.scriptNext(plainAnswer(echo));
      world.driver.scriptNext(worksUntilStopped());
      world.driver.script(plainAnswer(echo));

      const answered = await world.owner.dm(PROMPT);
      await world.catchUp();
      const stopped = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      await world.owner.click(at(world, stopped, 2), ACTIONS.stop);
      await world.catchUp();
      assert.deepEqual(
        at(world, stopped, -1).card,
        stoppedCard('owner', world.session(stopped).id, 0),
        world.transcript(stopped),
      );

      const restarts = [
        { how: 'a crash', down: () => world.crash() },
        { how: 'an ordered stop', down: async () => assert.equal(await world.stop(), 0) },
      ];
      for (const restart of restarts) {
        // Each time the answered task is at rest with its agent still open, the stopped one without.
        await world.owner.reply(answered, FOLLOW_UP);
        await world.catchUp();
        assert.equal(at(world, answered, -1).text, echo({ text: FOLLOW_UP }), world.transcript(answered));
        assert.equal(world.session(answered).phase, 'idle');
        const before = { answered: world.transcript(answered), stopped: world.transcript(stopped) };

        await restart.down();
        await world.start();
        await world.catchUp();
        assert.equal(world.transcript(answered), before.answered, `after ${restart.how}`);
        assert.equal(world.transcript(stopped), before.stopped, `after ${restart.how}`);
      }
      assert.equal(world.mentions(answered) + world.mentions(stopped), 0);
    },
  );
});

// ----------------------------------------------------------------------------- a turn that was being stopped

/** A turn whose end the owner had not been told when the bridge went away. */
type CutTurn = {
  /** How the turn was cut, as the name of the scenario says it. */
  when: string;
  /** The driver needs time to remove the processes of an agent that has ended. */
  holdEnd?: boolean;
  /** What the agent of the task does until then. */
  agent(world: World): Script;
  /** From the task to a bridge that is down. Resolves with the task. */
  play(world: World): Promise<Sent>;
};

/** A task whose turn is in progress and shown. */
async function taskAtWork(world: World): Promise<Sent> {
  const task = await world.owner.dm(BUILD_PROMPT);
  await world.catchUp();
  return task;
}

/** The process group of the command an agent that hangs is running. Above any real process id. */
const HUNG_GROUP = 2_000_000_007;

const CUT_TURNS: readonly CutTurn[] = [
  {
    when: "the owner's stop, when the process dies before the agent has ended its turn",
    agent: () => ignoresInterrupt(STEP),
    async play(world) {
      const task = await taskAtWork(world);
      await world.owner.click(at(world, task, 2), ACTIONS.stop);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'idle', 'a task that is being stopped is stored as idle');
      await world.crash();
      return task;
    },
  },
  {
    when: "the owner's stop, when the process dies while the agent, its turn over, is still going away",
    holdEnd: true,
    agent: () => worksUntilStopped(),
    async play(world) {
      const began = world.clock.now();
      const task = await taskAtWork(world);
      const stoppedAt = world.clock.now();
      await world.owner.click(at(world, task, 2), ACTIONS.stop);
      await world.catchUp();
      // The turn is over and its message says so; that the task stopped is said when the agent is gone.
      assert.deepEqual(
        at(world, task, -1).card,
        finishedActivity({ outcome: 'interrupted', durationMs: stoppedAt - began, stepCount: 1, ...USAGE }),
        world.transcript(task),
      );
      await world.crash();
      return task;
    },
  },
  {
    when: 'an ordered stop that had to kill an agent which would not end',
    holdEnd: true,
    agent: (world) =>
      eachSend(async (session) => {
        // The agent runs a command, ignores the interrupt, and is not gone when it is closed either.
        session.processGroups = { groups: [HUNG_GROUP], readAt: world.clock.now() };
        await stuckTurn(session, STEP);
      }),
    async play(world) {
      const task = await taskAtWork(world);
      assert.equal(await world.stop(), 1, 'one agent had to be killed');
      assert.deepEqual(world.processes.killed(), [HUNG_GROUP], 'what the agent was running went with it');
      return task;
    },
  },
  {
    when: 'the death of the agent, when the process dies before the agent is gone',
    holdEnd: true,
    agent: () => diesWith(DEATH),
    async play(world) {
      const task = await taskAtWork(world);
      // The turn is over. Of the death nothing is said while the agent is still going away.
      assert.deepEqual(outline(said(world, task)), ['bridge card', 'bridge card'], world.transcript(task));
      await world.crash();
      return task;
    },
  },
  {
    when: "the owner's stop of a task whose activity message was never posted, when the process dies before the agent has ended",
    agent: () => ignoresInterrupt(STEP),
    async play(world) {
      // The chat is slow: the header of the task is on its way, and the activity message behind it.
      world.chat.latencyMs = 5 * SEND_INTERVAL_MS;
      const task = await world.owner.dm(BUILD_PROMPT);
      await world.owner.reply(task, '!stop');
      await world.crash();
      world.chat.latencyMs = 0;
      await world.advance(5 * SEND_INTERVAL_MS);
      assert.deepEqual(outline(said(world, task)), ['bridge card'], world.transcript(task));
      return task;
    },
  },
];

describe('A turn that was being stopped, or had died, when the bridge went away', () => {
  for (const cut of CUT_TURNS) {
    it(
      `After ${cut.when}, the next start says once that a turn was interrupted and offers to continue.`,
      SCENARIO,
      async () => {
        const world = await createWorld(cut.holdEnd === true ? { driver: { holdEnd: true } } : {});
        world.driver.scriptNext(cut.agent(world));
        world.driver.script(plainAnswer(echo));

        const task = await cut.play(world);
        const stored = world.session(task);
        assert.ok(stored.agentSessionId);
        const before = { said: said(world, task).length, mentions: world.mentions(task) };
        assert.equal(showing(world, task, interrupted(stored.id)).length, 0, world.transcript(task));

        await world.start();
        await world.catchUp();

        const notice = at(world, task, -1);
        assert.deepEqual(notice.card, interrupted(stored.id), world.transcript(task));
        assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
        assert.equal(said(world, task).length, before.said + 1, 'the start said one thing in the thread');
        assert.equal(world.mentions(task), before.mentions + 1);
        assert.ok(
          !buttonsIn(world, task).includes(ACTIONS.stop),
          `a message still offers to stop a turn that is gone:\n${world.transcript(task)}`,
        );
        assert.equal(world.session(task).phase, 'dormant');

        // Once: a bridge that dies and starts again finds nothing left to say.
        const told = world.transcript(task);
        await world.crash();
        await world.start();
        await world.catchUp();
        assert.equal(world.transcript(task), told);

        await world.owner.click(notice, ACTIONS.resume);
        await world.catchUp();
        const resumed = world.driver.session(stored.id);
        assert.equal(resumed.spec.resume, stored.agentSessionId);
        assert.deepEqual(
          resumed.sends.map((sent) => sent.text),
          [CONTINUE_TEXT],
        );
        assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
      },
    );
  }

  it(
    'After an ordered stop had to kill an agent, its thread is told exactly once that the turn was cut, by the stop or by the next start, and how to continue: where the agent is gone the moment it is killed, and where it is not.',
    SCENARIO,
    async () => {
      /** One task whose agent ignores the interrupt of an ordered stop, which then kills it. */
      async function killedByTheStop(agent: { gone: string; holdEnd: boolean }): Promise<void> {
        const world = await createWorld(agent.holdEnd ? { driver: { holdEnd: true } } : {});
        world.driver.scriptNext(ignoresInterrupt(STEP));
        world.driver.script(plainAnswer(echo));

        const task = await taskAtWork(world);
        const before = { said: said(world, task).length, mentions: world.mentions(task) };
        assert.equal(await world.stop(), 1, `one agent had to be killed, which ${agent.gone}`);
        const stored = world.session(task);
        assert.ok(stored.agentSessionId);

        await world.start();
        await world.catchUp();

        // The stop says that the shutdown stopped the task, or the start says that a turn was
        // interrupted: either tells the owner what happened, and the thread has exactly one of them.
        const where = `the agent ${agent.gone}:\n${world.transcript(task)}`;
        const byTheStop = withMention(stoppedCard('shutdown', stored.id, 0), IDS.owner);
        const byTheStart = interrupted(stored.id);
        const told = [...showing(world, task, byTheStop), ...showing(world, task, byTheStart)];
        assert.equal(told.length, 1, where);
        assert.equal(said(world, task).length, before.said + 1, where);
        assert.equal(world.mentions(task), before.mentions + 1, where);
        const notice = at(world, task, -1);
        assert.equal(notice.ref?.ts, told[0]?.ref?.ts, where);
        assert.deepEqual(actionIds(notice), [ACTIONS.resume], where);
        assert.ok(!buttonsIn(world, task).includes(ACTIONS.stop), where);
        assert.equal(world.session(task).phase, 'dormant', where);

        // Once: a bridge that dies and starts again finds nothing left to say.
        const heard = world.transcript(task);
        await world.crash();
        await world.start();
        await world.catchUp();
        assert.equal(world.transcript(task), heard, where);

        // The way on continues the conversation the agent that was killed had.
        await world.owner.click(notice, ACTIONS.resume);
        await world.catchUp();
        const resumed = world.driver.session(stored.id);
        assert.equal(resumed.spec.resume, stored.agentSessionId, where);
        assert.deepEqual(
          resumed.sends.map((sent) => sent.text),
          [CONTINUE_TEXT],
          where,
        );
        assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), where);

        world.assertClean();
        await world.dispose();
      }

      await killedByTheStop({ gone: 'is gone the moment it is killed', holdEnd: false });
      await killedByTheStop({ gone: 'is not gone when it is killed', holdEnd: true });
    },
  );
});

// ----------------------------------------------------------------------------- a second restart

describe('A second restart', () => {
  it(
    'When the process dies again before what the start queued has left, the thread is still told once, the activity message is ended once and nothing stays in the store, wherever the second death falls.',
    SCENARIO,
    async () => {
      /**
       * One task whose turn a first death cuts, and then a start that dies when its store holds
       * `cut` writes; without `cut` it lives until everything it queued has left. Resolves with the
       * writes that start made while it settled, and in all.
       */
      async function secondDeath(cut?: number): Promise<{ settling: number; writes: number }> {
        const world = await createWorld();
        world.driver.script(answersWhenReleased(ANSWER).script);
        const task = await world.owner.dm(PROMPT);
        await world.catchUp();
        const activity = at(world, task, 2);
        await world.crash();
        const stored = world.session(task);

        // The start settles the session while the chat takes nothing: what it queued cannot have left.
        const chat = chatOutage(world);
        await world.start();
        const settling = world.store.writes.length;
        if (cut === undefined) {
          chat.end();
          await world.catchUp();
        } else if (cut > settling) {
          // From here on one thing leaves in a second, and the store hears of it once it has left.
          chat.end();
          for (let waited = 0; world.store.writes.length < cut; waited += SEND_INTERVAL_MS) {
            assert.ok(waited < 60 * SEND_INTERVAL_MS, `the start never made ${cut} writes`);
            await world.advance(SEND_INTERVAL_MS);
          }
        }
        const writes = world.store.writes.length;

        if (cut !== undefined) {
          await world.crash({ afterWrites: cut });
          chat.end();
          await world.start();
          await world.catchUp();

          const where = `the second death after ${cut} writes:\n${world.transcript(task)}`;
          assert.deepEqual(
            outline(world.thread(task)),
            ['owner text', 'bridge card', 'bridge card', 'bridge card'],
            where,
          );
          assert.equal(at(world, task, 2).ref?.ts, activity.ref?.ts, where);
          assert.deepEqual(at(world, task, 2).card, endedActivity('interrupted'), where);
          assert.equal(at(world, task, 2).updates, activity.updates + 1, where);
          assert.deepEqual(at(world, task, 3).card, interrupted(stored.id), where);
          assert.equal(world.mentions(task), 1, where);
          // Nothing waits to be sent a second time, and the record is at rest.
          assert.deepEqual(world.store.listPendingPosts(), [], where);
          const { activityTs: _shown, turnOpen: _owed, processGroupsAt: _read, ...settled } = stored;
          assert.deepEqual(world.session(task), { ...settled, phase: 'dormant' }, where);
        }

        world.assertClean();
        await world.dispose();
        return { settling, writes };
      }

      // One start that lives tells how many writes there are to die behind.
      const { settling, writes } = await secondDeath();
      assert.ok(settling >= 1, 'the start settles the session in a write');
      assert.ok(
        writes >= settling + 2,
        'the notice and the last state of the activity message each leave the store',
      );
      for (let cut = 0; cut <= writes; cut += 1) await secondDeath(cut);
    },
  );

  it(
    'When the process dies again before what the start queued has left, the card of a request that the first start cancelled does not go on offering its buttons.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const request = editRequest(world.files.inside);
      world.driver.script(oneApproval(request));
      const task = await world.owner.dm(NOTES_PROMPT);
      await world.catchUp();
      const card = at(world, task, -1);
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);

      await world.crash();
      // The start cancels the request while the chat takes nothing, and dies before anything has left.
      const chat = chatOutage(world);
      await world.start();
      await world.crash();
      chat.end();
      await world.start();
      await world.catchUp();

      const shown = world.thread(task).find((seen) => seen.ref?.ts === card.ref?.ts);
      assert.deepEqual(shown?.card, approvalResolved('cancelled', request.summary), world.transcript(task));
      assert.deepEqual(actionIds(shown), []);
    },
  );
});

// ----------------------------------------------------------------------------- an ordered stop

describe('An ordered stop', () => {
  it(
    'A stop in order tells every task that was at work that the shutdown stopped it, starts nothing more and takes no event from then on.',
    SCENARIO,
    async () => {
      const world = await createWorld({ limits: { maxRunningTurns: 1 } });
      world.driver.scriptNext(worksUntilStopped());
      world.driver.script(plainAnswer(echo));

      const began = world.clock.now();
      const first = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      const second = await world.owner.dm(RELEASE_PROMPT);
      await world.catchUp();
      const running = world.session(first);
      const queued = world.session(second);
      assert.equal(queued.phase, 'queued');

      const stoppedAt = world.clock.now();
      const stopping = world.beginStop();

      // Whatever arrives now is left to the bridge that starts next: nothing is taken and nothing answered.
      const late = await world.unacknowledged(world.owner.reply(first, FOLLOW_UP));
      const lateTask = await world.unacknowledged(world.owner.dm(NOTES_PROMPT));
      await world.unacknowledged(world.owner.click(at(world, first, 1), ACTIONS.setAuto));
      assert.equal(await untilStopped(world, stopping), 0, 'no agent had to be killed');

      assert.deepEqual(written(world, late).reactions, [], 'no receipt for a message that was not taken');
      assert.deepEqual(outline(world.thread(lateTask)), ['owner text'], world.transcript(lateTask));
      assert.deepEqual(at(world, lateTask, 0).reactions, []);
      assert.equal(world.session(first).mode, 'ask');

      // The task that was running: its turn ended as interrupted, and the thread says what stopped it.
      assert.deepEqual(
        at(world, first, 2).card,
        finishedActivity({ outcome: 'interrupted', durationMs: stoppedAt - began, stepCount: 1, ...USAGE }),
        world.transcript(first),
      );
      assert.deepEqual(
        at(world, first, -1).card,
        withMention(stoppedCard('shutdown', running.id, 0), IDS.owner),
      );
      assert.deepEqual(buttonsIn(world, first), [ACTIONS.setAuto, ACTIONS.resume]);
      assert.equal(world.mentions(first), 1);

      // The task that waited for its turn: the wait is over, and its message is kept for the way on.
      assert.deepEqual(
        outline(world.thread(second)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(second),
      );
      assert.deepEqual(at(world, second, 2).card, endedActivity('interrupted'));
      assert.deepEqual(
        at(world, second, 3).card,
        withMention(stoppedCard('shutdown', queued.id, 1), IDS.owner),
      );
      assert.deepEqual(buttonsIn(world, second), [ACTIONS.setAuto, ACTIONS.resume]);
      assert.deepEqual(
        world.driver.opened.map((spec) => spec.sessionId),
        [running.id],
        'the place the first task gave back went to nobody',
      );

      // The start has nothing to add, and the button of the stop hands over what was kept.
      const told = { first: world.transcript(first), second: world.transcript(second) };
      await world.start();
      await world.catchUp();
      assert.equal(world.transcript(first), told.first);
      assert.equal(world.transcript(second), told.second);

      await world.owner.click(at(world, second, 3), ACTIONS.resume);
      await world.catchUp();
      assert.deepEqual(world.driver.session(queued.id).sends, [{ text: RELEASE_PROMPT, id: second.ref.ts }]);
      assert.equal(at(world, second, -1).text, echo({ text: RELEASE_PROMPT }), world.transcript(second));
    },
  );

  it(
    'A task whose agent was still being opened when the stop began is not started: its message is kept, the thread hears of it once, from the stop or from the next start, and continuing hands the message over.',
    SCENARIO,
    async () => {
      const rows = [
        { comesBack: true, what: 'the open comes back while the bridge goes down' },
        { comesBack: false, what: 'the open has not come back when the bridge is down' },
      ];
      for (const row of rows) {
        const world = await createWorld();
        world.driver.script(plainAnswer(echo));
        const release = world.driver.holdNextOpen();
        const task = await world.owner.dm(BUILD_PROMPT);
        await world.catchUp();
        const { id } = world.session(task);
        assert.deepEqual(actionIds(at(world, task, 2)), [ACTIONS.stop, ACTIONS.setAuto], row.what);

        const stopping = world.beginStop();
        if (row.comesBack) {
          await world.advance(SEND_INTERVAL_MS);
          release();
        }
        assert.equal(await untilStopped(world, stopping), 0, row.what);
        if (row.comesBack) {
          // The agent that opened into the stop was closed as it came, and never had the message.
          const late = world.driver.session(id);
          assert.equal(late.closed, true, row.what);
          assert.deepEqual(late.sends, [], row.what);
        } else {
          // The process is gone, and the open comes back to nobody.
          release();
        }

        await world.start();
        await world.catchUp();
        const where = `${row.what}:\n${world.transcript(task)}`;
        const word = row.comesBack
          ? stoppedCard('shutdown', id, 1)
          : restartCard(id, { cut: false, undelivered: 1 });
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card'],
          where,
        );
        assert.deepEqual(at(world, task, 2).card, endedActivity('interrupted'), where);
        const card = at(world, task, 3);
        assert.deepEqual(card.card, withMention(word, IDS.owner), where);
        assert.deepEqual(buttonsIn(world, task), [ACTIONS.setAuto, ACTIONS.resume], where);
        assert.equal(world.mentions(task), 1, where);

        await world.owner.click(card, ACTIONS.resume);
        await world.catchUp();
        assert.deepEqual(world.driver.session(id).sends, [{ text: BUILD_PROMPT, id: task.ref.ts }], row.what);
        assert.equal(at(world, task, -1).text, echo({ text: BUILD_PROMPT }), world.transcript(task));

        world.assertClean();
        await world.dispose();
      }
    },
  );

  it(
    'What a stop in order could not send in its time is sent by the next start, once and in the order of each thread.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      world.driver.script(worksUntilStopped());

      const tasks: { task: Sent; began: number }[] = [];
      for (const prompt of [BUILD_PROMPT, RELEASE_PROMPT]) {
        tasks.push({ began: world.clock.now(), task: await world.owner.dm(prompt) });
        await world.catchUp();
      }
      const shown = tasks.map(({ task }) => world.transcript(task));

      // The chat takes nothing while the bridge goes down: its time to send runs out.
      const chat = chatOutage(world);
      const stoppedAt = world.clock.now();
      assert.equal(await world.stop(), 0);
      chat.end();
      for (const [index, { task }] of tasks.entries()) {
        assert.equal(world.transcript(task), `${shown[index]}\n… (more is on its way to this thread)`);
      }

      const sent = world.chat.calls().length;
      await world.start();
      await world.catchUp();
      for (const { task, began } of tasks) {
        const { id } = world.session(task);
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge card'],
          world.transcript(task),
        );
        const activity = at(world, task, 2);
        const stopped = at(world, task, 3);
        assert.deepEqual(
          activity.card,
          finishedActivity({ outcome: 'interrupted', durationMs: stoppedAt - began, stepCount: 1, ...USAGE }),
          world.transcript(task),
        );
        assert.deepEqual(stopped.card, withMention(stoppedCard('shutdown', id, 0), IDS.owner));

        // In the order they were said: the end of the turn, then that the task was stopped. Each once.
        const made = world.chat
          .calls()
          .slice(sent)
          .filter((call) => call.error === undefined);
        const ended = made.filter((call) => call.method === 'update' && call.ref.ts === activity.ref?.ts);
        const told = made.filter((call) => call.method === 'post' && call.ref?.ts === stopped.ref?.ts);
        assert.equal(ended.length, 1, 'the activity message was ended once');
        assert.equal(told.length, 1);
        assert.ok((ended[0]?.seq ?? 0) < (told[0]?.seq ?? 0), 'the end of the turn left before the notice');
      }
      assert.deepEqual(world.store.listPendingPosts(), []);
    },
  );
});

// ----------------------------------------------------------------------------- the agent dies

describe('The agent dies', () => {
  it(
    'When the agent dies and its conversation can go on, the thread says so once the agent is gone and offers to continue, and continuing resumes the conversation with what the owner wrote meanwhile.',
    SCENARIO,
    async () => {
      const world = await createWorld({ driver: { holdEnd: true } });
      world.driver.scriptNext(diesWith(DEATH));
      world.driver.script(plainAnswer(echo));

      const task = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      const stored = world.session(task);
      assert.ok(stored.agentSessionId);
      const dying = world.driver.session(stored.id);

      // The turn is over. Of the death nothing is said while the agent is still going away.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 2).card,
        finishedActivity({ outcome: 'failed', durationMs: 0, stepCount: 0, inputTokens: 0, outputTokens: 0 }),
      );
      const reply = await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      assert.deepEqual(written(world, reply).reactions, [RECEIPT_EMOJI]);
      assert.equal(at(world, task, -1).by, 'owner', world.transcript(task));

      dying.releaseEnd();
      await world.catchUp();
      const card = at(world, task, -1);
      assert.deepEqual(
        card.card,
        withMention(diedCard(DEATH, stored.id, { lost: false, undelivered: 1 }), IDS.owner),
        world.transcript(task),
      );
      assert.deepEqual(actionIds(card), [ACTIONS.resume]);
      assert.equal(world.mentions(task), 1);

      await world.owner.click(card, ACTIONS.resume);
      await world.catchUp();
      const resumed = world.driver.session(stored.id);
      assert.notEqual(resumed, dying);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(resumed.sends, [{ text: FOLLOW_UP, id: reply.ref.ts }]);
      assert.equal(at(world, task, -1).text, echo({ text: FOLLOW_UP }), world.transcript(task));
    },
  );

  it(
    'When the agent dies and its conversation is lost, the thread offers to start afresh, a reply is kept and told why it cannot continue, and the command or the button starts a new conversation with it.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const lost = 'The agent process lost the transcript of its conversation.';
      const ways = [
        { how: 'the command', afresh: (task: Sent) => world.owner.reply(task, '!new') },
        {
          how: 'the button',
          afresh: (task: Sent) => world.owner.click(at(world, task, -1), ACTIONS.startFresh),
        },
      ];
      for (const way of ways) {
        world.driver.scriptNext(diesWith(lost, false));
        world.driver.scriptNext(plainAnswer(echo));
        const task = await world.owner.dm(BUILD_PROMPT);
        await world.catchUp();
        const stored = world.session(task);
        const opened = world.driver.opened.length;

        const card = at(world, task, -1);
        assert.deepEqual(
          card.card,
          withMention(diedCard(lost, stored.id, { lost: true, undelivered: 0 }), IDS.owner),
          world.transcript(task),
        );
        assert.deepEqual(actionIds(card), [ACTIONS.startFresh]);
        assert.equal(stored.phase, 'failed');

        // A restart has nothing to say here, and does not make a lost conversation one that can go on.
        const shown = world.transcript(task);
        await world.crash();
        await world.start();
        await world.catchUp();
        assert.equal(world.transcript(task), shown);

        // A reply would continue the conversation, and there is none: it is kept, and the thread says why.
        const reply = await world.owner.reply(task, FOLLOW_UP);
        await world.catchUp();
        assert.deepEqual(written(world, reply).reactions, [RECEIPT_EMOJI]);
        const refusal = at(world, task, -1);
        assert.deepEqual(refusal.card, notices.cannotContinue(stored.id, 1), world.transcript(task));
        assert.deepEqual(actionIds(refusal), [ACTIONS.startFresh]);
        assert.equal(
          world.driver.opened.length,
          opened,
          'nothing was started for a conversation that is lost',
        );

        await way.afresh(task);
        await world.catchUp();
        const fresh = world.driver.session(stored.id);
        assert.equal(fresh.spec.resume, undefined, `${way.how} resumed the conversation that is lost`);
        assert.deepEqual(fresh.sends, [{ text: FOLLOW_UP, id: reply.ref.ts }], way.how);
        assert.equal(at(world, task, -1).text, echo({ text: FOLLOW_UP }), world.transcript(task));
        assert.notEqual(world.session(task).agentSessionId, stored.agentSessionId);
        assert.equal(world.session(task).phase, 'idle');
        assert.equal(world.mentions(task), 1, 'the death, and nothing since');
      }
    },
  );
});

// ----------------------------------------------------------------------------- the agent cannot be started

/** A reason for which no agent starts, and what removes it. */
type FailedStart = {
  /** What keeps the agent from starting, as the name of the scenario says it. */
  when: string;
  idleCloseSec?: number;
  /** From a new world to a thread that ends on the card. Resolves with the task and with what removes the cause. */
  play(world: World): Promise<{ task: Sent; waiting: Sent; cure(): Promise<void> }>;
  /** The sentence of the renderer for it, where the renderer has one. */
  reason?: string;
  /** Text that must not reach the thread: what the driver threw. */
  never?: string;
  /** Why the scenario cannot pass yet. */
  todo?: string;
};

/** What a driver throws when it cannot start its agent: words for a log, with a path of the machine. */
const SPAWN_FAILURE =
  'spawn /opt/agents/bin/claude ENOENT: the agent binary is not where the driver looks for it';

const FAILED_STARTS: readonly FailedStart[] = [
  {
    when: "the project's directory is gone",
    idleCloseSec: 30,
    async play(world) {
      // The task has been answered and its agent closed; then the directory goes away.
      const task = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      await world.advance(30_000);
      assert.equal(world.session(task).phase, 'dormant');
      const { cwd } = world.project();
      rmSync(cwd, { recursive: true });
      const waiting = await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      return { task, waiting, cure: async () => void mkdirSync(cwd) };
    },
  },
  {
    when: 'the driver refuses to open the agent',
    never: SPAWN_FAILURE,
    async play(world) {
      world.driver.failNextOpen(new Error(SPAWN_FAILURE));
      const task = await world.owner.dm(BUILD_PROMPT);
      await world.catchUp();
      return { task, waiting: task, cure: async () => {} };
    },
  },
  {
    when: 'the agent takes longer to open than its time limit',
    reason: agentFailures.open('timeout'),
    async play(world) {
      const release = world.driver.holdNextOpen();
      const task = await world.owner.dm(BUILD_PROMPT);
      await world.advance(world.limits.openTimeoutMs - 1);
      assert.equal(world.mentions(task), 0, `the time limit is not over:\n${world.transcript(task)}`);
      assert.deepEqual(actionIds(at(world, task, -1)), [ACTIONS.stop, ACTIONS.setAuto]);
      await world.advance(1);
      await world.catchUp();
      return {
        task,
        waiting: task,
        async cure() {
          // The open comes back after all. Its agent is not wanted any more, and is closed unused.
          release();
          await world.settle();
          const late = world.driver.session(world.session(task).id);
          assert.equal(late.closed, true);
          assert.deepEqual(late.sends, []);
        },
      };
    },
  },
];

describe('The agent cannot be started', () => {
  for (const failed of FAILED_STARTS) {
    it(
      `When ${failed.when}, the thread says in the bridge's own words why no agent started, and the continue button works once the cause is gone.`,
      failed.todo === undefined ? SCENARIO : { ...SCENARIO, todo: failed.todo },
      async () => {
        const world = await createWorld(
          failed.idleCloseSec === undefined ? {} : { limits: { idleCloseSec: failed.idleCloseSec } },
        );
        world.driver.script(plainAnswer(echo));

        const { task, waiting, cure } = await failed.play(world);
        const { id, agentSessionId } = world.session(task);

        // The wait for the agent ended as failed, and the card under it says why and offers the way on.
        const card = at(world, task, -1);
        const reason = card.card?.code ?? '';
        assert.deepEqual(at(world, task, -2).card, endedActivity('failed'), world.transcript(task));
        assert.deepEqual(
          card.card,
          withMention(openFailedCard(reason, id, 1), IDS.owner),
          world.transcript(task),
        );
        assert.deepEqual(actionIds(card), [ACTIONS.resume]);
        assert.deepEqual(world.driver.openSessions(), [], 'no agent is running');

        // A sentence of the bridge: no text of an exception, and no path of this machine.
        if (failed.never !== undefined) {
          const shown = said(world, task)
            .map((seen) => JSON.stringify(seen.card ?? seen.text))
            .join('\n');
          for (const word of failed.never.split(' ').filter((each) => each.length > 4)) {
            assert.ok(!shown.includes(word), `the thread shows what the driver threw: ${word}`);
          }
        }
        assert.match(reason, /[가-힣]/, reason);
        assert.doesNotMatch(reason, /\//, reason);
        assert.ok(!reason.includes(world.home));
        if (failed.reason !== undefined) assert.equal(reason, failed.reason);

        // The message that was to start the turn is kept, and is what the agent gets when it starts.
        await cure();
        await world.owner.click(card, ACTIONS.resume);
        await world.catchUp();
        const agent = world.driver.session(id);
        assert.equal(agent.spec.resume, agentSessionId);
        assert.deepEqual(agent.sends, [{ text: waiting.text, id: waiting.ref.ts }]);
        assert.equal(at(world, task, -1).text, echo(waiting), world.transcript(task));
      },
    );
  }
});

// ----------------------------------------------------------------------------- the chat service fails

describe('The chat service fails', () => {
  it(
    'While the chat service is down for everybody nothing is given up, and when it works again every thread gets what it was owed, once and in its order.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const request = editRequest(world.files.inside);
      const answering = answersWhenReleased(ANSWER, USAGE);
      const asking = asksWhenTold(request);
      world.driver.scriptNext(answering.script);
      world.driver.scriptNext(asking.script);

      const began = world.clock.now();
      const answered = await world.owner.dm(PROMPT);
      await world.catchUp();
      const asked = await world.owner.dm(NOTES_PROMPT);
      await world.catchUp();
      const shown = { answered: world.transcript(answered), asked: world.transcript(asked) };

      // The service goes down. One agent finishes with its answer, the other asks for the owner.
      const chat = chatOutage(world);
      const ended = world.clock.now();
      answering.release();
      asking.ask();
      await world.advance(60 * 60_000);

      const waiting = '\n… (more is on its way to this thread)';
      assert.equal(world.transcript(answered), shown.answered + waiting);
      assert.equal(world.transcript(asked), shown.asked + waiting);
      assert.deepEqual(
        world.log.filter((line) => line.level !== 'info').map((line) => line.message),
        [],
        'nothing was given up',
      );
      assert.deepEqual(asking.ran, []);

      const failed = world.chat.calls().length;
      chat.end();
      await world.catchUp();

      // The answered task: the end of its turn, then the answer.
      assert.deepEqual(
        outline(world.thread(answered)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(answered),
      );
      const activity = at(world, answered, 2);
      assert.deepEqual(
        activity.card,
        finishedActivity({ outcome: 'completed', durationMs: ended - began, stepCount: 0, ...USAGE }),
      );
      assert.equal(at(world, answered, 3).text, ANSWER);
      const made = world.chat
        .calls()
        .slice(failed)
        .filter((call) => call.error === undefined);
      const finished = made.findIndex((call) => call.method === 'update' && call.ref.ts === activity.ref?.ts);
      const posted = made.findIndex(
        (call) => call.method === 'post' && call.ref?.ts === at(world, answered, 3).ref?.ts,
      );
      assert.ok(finished !== -1 && finished < posted, 'the end of the turn left before the answer');

      // The task that asks: its card, which the owner can now decide.
      assert.deepEqual(
        outline(world.thread(asked)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(asked),
      );
      const card = at(world, asked, 3);
      assert.deepEqual(actionIds(card), [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto]);
      assert.equal(card.mentionsOwner, true);
      assert.equal(world.mentions(asked), 1);
      await world.owner.click(card, ACTIONS.approve);
      await world.catchUp();
      assert.deepEqual(asking.ran, [request]);
      assert.equal(at(world, asked, -1).text, WRITTEN, world.transcript(asked));
    },
  );

  it(
    'After an outage of the chat service the activity message of a turn that began to wait for the owner meanwhile says so, as it does when the service never failed.',
    SCENARIO,
    async () => {
      /** What the activity message says the turn is doing: its first line, in front of the numbers. */
      const status = (card: Card | undefined): string => (card?.lines[0] ?? '').split(' · ')[0] ?? '';

      /**
       * The activity message of a turn while it works and a minute into its wait for the owner.
       * With `down`, the chat service is down when the wait begins, and works again ten seconds later.
       */
      async function activityOfAWait(down: boolean): Promise<{ working: string; waiting: string }> {
        const world = await createWorld();
        const agent = asksWhenTold(editRequest(world.files.inside));
        world.driver.script(agent.script);
        const task = await world.owner.dm(NOTES_PROMPT);
        await world.catchUp();
        const working = status(at(world, task, 2).card);

        const chat = down ? chatOutage(world) : undefined;
        agent.ask();
        await world.advance(10 * SEND_INTERVAL_MS);
        chat?.end();
        await world.catchUp();
        await world.advance(60_000);
        assert.deepEqual(
          actionIds(at(world, task, 3)),
          [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
          world.transcript(task),
        );
        const waiting = status(at(world, task, 2).card);
        world.assertClean();
        await world.dispose();
        return { working, waiting };
      }

      const calm = await activityOfAWait(false);
      assert.notEqual(calm.waiting, calm.working, 'a turn that waits for the owner says so');
      const afterOutage = await activityOfAWait(true);
      assert.equal(afterOutage.working, calm.working);
      assert.equal(afterOutage.waiting, calm.waiting);
    },
  );

  it(
    'A rate limit is waited out for as long as the service asked, or for the shortest wait of the bridge when it named none, and the message then arrives once.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);
      const rows = [
        { delay: 30_000, waited: 30_000, what: 'a limit that names thirty seconds' },
        { delay: undefined, waited: DEFAULT_OUTBOX_OPTIONS.retryMinMs, what: 'a limit that names no delay' },
      ];
      for (const row of rows) {
        const task = await world.owner.dm(PROMPT);
        await world.catchUp();
        const before = world.chat.calls('post').length;

        // The next message the bridge posts is the answer.
        world.chat.failNext('post', new ChatError('rate_limited', 'ratelimited', row.delay));
        agent.release();
        await world.catchUp();

        const posts = world.chat.calls('post').slice(before);
        const [limited, accepted] = posts;
        assert.equal(posts.length, 2, `${row.what}: the answer was tried ${posts.length} times`);
        assert.equal(limited?.error?.code, 'rate_limited');
        assert.equal(accepted?.error, undefined);
        assert.deepEqual(accepted?.message, limited?.message, 'the same message was sent again');
        assert.equal((accepted?.at ?? 0) - (limited?.at ?? 0), row.waited, row.what);
        assert.deepEqual(
          outline(world.thread(task)),
          ['owner text', 'bridge card', 'bridge card', 'bridge text'],
          world.transcript(task),
        );
        assert.equal(at(world, task, -1).text, ANSWER);
      }
    },
  );

  it(
    'A message the chat service refuses is replaced by its stand-in, and the thread goes on behind it.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const before = world.chat.calls('post').length;

      // The service takes everything but the answer as it is written.
      world.chat.failNext('post', new ChatError('rejected', 'the service cannot show this message'));
      agent.release();
      await world.catchUp();

      const posts = world.chat.calls('post').slice(before);
      assert.equal(posts.length, 2, 'what was refused was not sent again as it was');
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, -1).card, plainTextCard(ANSWER), world.transcript(task));

      await world.owner.reply(task, FOLLOW_UP);
      agent.release();
      await world.catchUp();
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, -1).text, ANSWER);
    },
  );

  it(
    'In a thread whose first message was deleted the task stops quietly: its agent is interrupted and closed, nothing more is posted there, and nobody is told anywhere else.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      const request = editRequest(world.files.inside);
      const agent = asksWhenTold(request);
      world.driver.script(agent.script);

      const task = await world.owner.dm(NOTES_PROMPT);
      await world.catchUp();
      const { id } = world.session(task);
      const activity = at(world, task, 2);
      await world.owner.delete(task);
      assert.equal(world.session(task).phase, 'running', 'nothing tells the bridge yet');

      // The agent asks for the owner, and the card has no thread to go to.
      const before = world.chat.calls('post').length;
      agent.ask();
      await world.catchUp();

      const posts = world.chat.calls('post').slice(before);
      assert.equal(posts.length, 1, 'one message found the thread gone');
      assert.equal(posts[0]?.error?.code, 'gone');
      const played = world.driver.session(id);
      assert.equal(played.decisions[0]?.outcome, 'interrupted');
      assert.deepEqual(agent.ran, []);
      assert.deepEqual(
        played.calls.map((call) => call.method).slice(-2),
        ['interrupt', 'close'],
        'the turn was stopped and the agent closed',
      );
      assert.deepEqual(world.driver.openSessions(), []);
      assert.equal(world.session(task).phase, 'dormant');
      assert.deepEqual(world.session(task).waiting, []);

      // What was there stays, without a button that would do nothing; and that is all, for good.
      assert.deepEqual(outline(world.thread(task)), ['bridge card', 'bridge card'], world.transcript(task));
      assert.equal(at(world, task, 1).ref?.ts, activity.ref?.ts);
      assert.deepEqual(actionIds(at(world, task, 1)), []);
      const calls = world.chat.calls().length;
      await world.advance(60 * 60_000);
      assert.equal(world.chat.calls().length, calls, 'the bridge went on calling the chat');
      assert.deepEqual(
        world.topLevel().filter((seen) => seen.by === 'bridge'),
        [],
      );
      assert.equal(world.mentions(task), 0);
    },
  );
});

// ----------------------------------------------------------------------------- an answer as a file

describe('An answer that goes out as a file', () => {
  it(
    'A long answer arrives as a note and then the file; when the file is refused the thread ends on the card that says so; and both hold after a restart that finds note and file in the store.',
    SCENARIO,
    async () => {
      const report = [
        'The report of the build follows in full, one paragraph for every package of the project.',
        ...Array.from(
          { length: 70 },
          (_, index) =>
            `Package number ${index + 1} of the project was built and tested: ${'its tests pass and its types check, '.repeat(18)}and nothing else was found.`,
        ),
      ].join('\n\n');
      const plan = safeAnswer(report);
      assert.ok(plan.kind === 'file' && plan.summary !== undefined, 'the answer is too long for messages');
      const note = plan.summary;

      const world = await createWorld();
      world.driver.script(plainAnswer(report));
      const rows = [
        { restart: false, refused: false },
        { restart: false, refused: true },
        { restart: true, refused: false },
        { restart: true, refused: true },
      ];
      for (const row of rows) {
        const what = `${row.restart ? 'after a restart' : 'without a restart'}, the file ${row.refused ? 'refused' : 'shared'}`;
        // The agent has answered by the time the message is taken; nothing of the answer has left.
        const task = await world.owner.dm('please report on the build of every package of this project');
        const { id } = world.session(task);
        if (row.restart) await world.crash();
        if (row.refused)
          world.chat.failNext('upload', new ChatError('rejected', 'the service refused the file'));
        if (row.restart) await world.start();
        await world.catchUp();

        const seen = world.thread(task);
        const where = `${what}:\n${world.transcript(task)}`;
        assert.equal(seen.at(-2)?.kind, 'text', where);
        assert.equal(seen.at(-2)?.text, note, where);
        if (row.refused) {
          assert.deepEqual(seen.at(-1)?.card, unpostableCard(id), where);
        } else {
          assert.equal(seen.at(-1)?.kind, 'file', where);
          assert.equal(seen.at(-1)?.file?.name, ANSWER_FILE_NAME, where);
          assert.equal(seen.at(-1)?.text, report, where);
        }
        // Nothing twice: one note, and the file or the card that it could not be posted.
        assert.equal(seen.filter((each) => each.text === note).length, 1, where);
        assert.equal(seen.filter((each) => each.kind === 'file').length, row.refused ? 0 : 1, where);
        assert.equal(showing(world, task, unpostableCard(id)).length, row.refused ? 1 : 0, where);
        assert.equal(world.mentions(task), 0, where);
        assert.deepEqual(world.store.listPendingPosts(), [], where);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the store fails

describe('The store fails to write', () => {
  it(
    'While the store cannot be written the task goes on from memory, the owner is told once for each outage, and the next thing that happens writes the record.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      world.expectLogError('the store could not be written');
      // An agent that reports a step and what it has used when it is told to, and answers when told to.
      const halfway = checkpoint();
      const done = checkpoint();
      world.driver.script(
        eachSend(async (session) => {
          session.emit({ type: 'turn_start' });
          await halfway.passed;
          toolStep(session, STEP);
          session.emit({ type: 'usage', ...USAGE });
          await done.passed;
          session.emit({ type: 'text', text: ANSWER });
          endTurn(session);
        }),
      );

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const { id } = world.session(task);
      const stored = () => world.store.getSession(id);
      const told = (): number => showing(world, task, notices.storeFailing()).length;
      const failures = (): number =>
        world.log.filter((line) => line.message === 'the store could not be written').length;

      // The first outage. The turn goes on, and what the agent has used so far is in memory alone.
      const atFirst = stored();
      let disk = storeOutage(world);
      halfway.pass();
      await world.catchUp();
      assert.equal(world.session(task).inputTokens, USAGE.inputTokens, 'the task went on from memory');
      assert.deepEqual(stored(), atFirst, 'the store holds what it held');
      assert.ok(failures() >= 2, 'more than one write failed in this outage');
      assert.equal(told(), 1, `the owner is told once for an outage:\n${world.transcript(task)}`);

      // The store works again. What happens next is that the turn is drawn again, which changes
      // nothing about the task: it writes the record all the same.
      disk.end();
      assert.deepEqual(stored(), atFirst, 'nothing writes by itself');
      await world.advance(TICK_MS);
      assert.equal(world.session(task).phase, 'running');
      assert.deepEqual(stored(), world.session(task), 'the store has caught up with memory');
      assert.equal(told(), 1);

      // A second outage is told again. The turn ends in it, and its answer arrives all the same.
      const atSecond = { record: stored(), failures: failures() };
      disk = storeOutage(world);
      done.pass();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(world.session(task).phase, 'idle');
      assert.deepEqual(stored(), atSecond.record);
      assert.ok(failures() - atSecond.failures >= 2);
      assert.equal(told(), 2, world.transcript(task));
      assert.equal(world.mentions(task), 0);

      disk.end();
      await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      assert.deepEqual(stored(), world.session(task));
      assert.equal(told(), 2);
    },
  );

  it(
    'A crash while the store cannot be written loses what could not be written and nothing else.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      world.expectLogError('the store could not be written');
      const agent = answersWhenReleased(ANSWER);
      world.driver.scriptNext(agent.script);
      world.driver.script(plainAnswer(echo));

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const before = world.session(task);
      assert.deepEqual(world.store.getSession(before.id), before);

      // The turn ends while nothing can be written. The owner has the answer, and the warning.
      storeOutage(world);
      agent.release();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(showing(world, task, notices.storeFailing()).length, 1);

      await world.crash();
      assert.deepEqual(world.session(task), before, 'the store holds what was written before the outage');
      await world.start();
      await world.catchUp();

      // What the store never learned is that the turn ended: the thread hears that it was cut, and
      // the answer the owner has is not sent again.
      const notice = at(world, task, -1);
      assert.deepEqual(notice.card, interrupted(before.id), world.transcript(task));
      assert.equal(world.thread(task).filter((seen) => seen.text === ANSWER).length, 1);
      assert.ok(!buttonsIn(world, task).includes(ACTIONS.stop), world.transcript(task));

      // What was written before is all there: the conversation goes on from where the store knew it.
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const resumed = world.driver.session(before.id);
      assert.equal(resumed.spec.resume, before.agentSessionId);
      assert.deepEqual(
        resumed.sends.map((sent) => sent.text),
        [CONTINUE_TEXT],
      );
      assert.equal(at(world, task, -1).text, echo({ text: CONTINUE_TEXT }), world.transcript(task));
    },
  );

  it(
    'When the store cannot be written while a start settles a task, the thread is told all the same, and what the owner does next goes on from the settled task and writes it.',
    SCENARIO,
    async () => {
      const world = await createWorld();
      world.expectLogError('the store could not be written');
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      await world.crash();
      const left = world.session(task);
      assert.equal(left.phase, 'running');

      // The first write of the next start is the one that settles the task, and it fails.
      world.store.failNext('batch');
      await world.start();
      await world.catchUp();
      assert.deepEqual(world.store.getSession(left.id), left, 'the store holds the task as it was left');
      assert.deepEqual(at(world, task, 2).card, endedActivity('interrupted'), world.transcript(task));
      assert.equal(showing(world, task, interrupted(left.id)).length, 1);
      assert.equal(showing(world, task, notices.storeFailing()).length, 1);
      assert.deepEqual(buttonsIn(world, task), [ACTIONS.setAuto, ACTIONS.resume]);

      // The owner goes on. The task is the settled one: nothing is said a second time, the
      // conversation is resumed, and the store has the task as memory has it.
      const reply = await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      assert.equal(showing(world, task, interrupted(left.id)).length, 1, world.transcript(task));
      const resumed = world.driver.session(left.id);
      assert.equal(resumed.spec.resume, left.agentSessionId);
      assert.deepEqual(resumed.sends, [{ text: FOLLOW_UP, id: reply.ref.ts }]);
      assert.deepEqual(world.store.getSession(left.id), world.session(task));
      agent.release();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(showing(world, task, notices.storeFailing()).length, 1);
    },
  );
});

// ----------------------------------------------------------------------------- the bridge is up

describe('The bridge says that it is up', () => {
  it(
    'After a start the owner is told once, in their direct messages, that the bridge of this machine is up: not before they ever wrote, and not again within ten minutes however often it starts.',
    SCENARIO,
    async () => {
      const version = '1.2.3-scenario';
      const world = await createWorld({ version });
      const up = withMention(notices.started(world.config.machine.name, version), IDS.owner);
      const announced = (): Seen[] => world.topLevel().filter((seen) => seen.by === 'bridge');
      const restart = async (): Promise<void> => {
        await world.crash();
        await world.start();
        await world.catchUp();
      };

      // A bridge that never heard from its owner does not know where to say it.
      await restart();
      assert.deepEqual(world.chat.calls(), []);

      world.driver.script(plainAnswer(ANSWER));
      await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.deepEqual(announced(), [], 'the bridge that was up all along has nothing to announce');

      // The first start after that says it: the machine, the version, and a mention.
      const first = world.clock.now();
      await restart();
      assert.equal(announced().length, 1);
      assert.deepEqual(announced()[0]?.card, up);
      assert.ok(announced()[0]?.text.includes(world.config.machine.name));
      assert.ok(announced()[0]?.text.includes(version));

      // However often and however it starts within ten minutes of that: nothing more.
      for (const minutes of [1, 2, 3]) {
        await world.advance(60_000);
        if (minutes === 2) assert.equal(await world.stop(), 0);
        else await world.crash();
        await world.start();
        await world.catchUp();
        assert.equal(announced().length, 1, `a start ${minutes} minute(s) later announced itself again`);
      }
      const lastQuiet = first + ANNOUNCE_EVERY_MS - 1;
      await world.crash();
      assert.ok(world.clock.now() < lastQuiet);
      await world.advance(lastQuiet - world.clock.now());
      await world.start();
      await world.catchUp();
      assert.equal(announced().length, 1, 'ten minutes are not over');

      // Ten minutes after it was said, a start says it again.
      await world.crash();
      assert.equal(world.clock.now(), lastQuiet);
      await world.advance(1);
      await world.start();
      await world.catchUp();
      assert.equal(announced().length, 2);
      assert.deepEqual(announced()[1]?.card, up);
    },
  );
});
