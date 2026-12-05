/**
 * Smoke scenarios: the whole runtime over the fakes, seen from the owner's side of the chat, and
 * the promises of the harness that every other scenario file leans on.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import {
  ACTIONS,
  approvalResolved,
  controlCard,
  endedActivity,
  finishedActivity,
  notices,
  restartCard,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import type { PermissionRequest } from '../../src/core/types.ts';
import { NO_SANDBOX } from '../../src/runtime.ts';
import { oneApproval, plainAnswer } from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  editRequest,
  endScenario,
  IDS,
  type LogLine,
  type Place,
  SEND_INTERVAL_MS,
  type Seen,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 10_000 };

const PROMPT = 'please make the build of this project green again';
const ANSWER = 'The build is green again: all twelve tests pass.';

afterEach(endScenario);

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

/** An agent that asks to write a file and writes it when it may; `ran` lists what it wrote. */
function asksToWrite(world: World, path: string): { request: PermissionRequest; ran: PermissionRequest[] } {
  const request = editRequest(path);
  const ran: PermissionRequest[] = [];
  world.driver.script(oneApproval(request, (allowed) => ran.push(allowed)));
  return { request, ran };
}

describe('A task, as its owner sees it', SUITE, () => {
  it('The owner asks in a direct message, sees the task run, and gets the answer in the thread.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER, { inputTokens: 1200, outputTokens: 340 });
    world.driver.script(agent.script);

    const began = world.clock.now();
    const task = await world.owner.dm(PROMPT);

    // The receipt is there at once, and the header of the session is the first thing said.
    assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI]);
    assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card'], world.transcript(task));
    const record = world.session(task);
    assert.deepEqual(
      at(world, task, 1).card,
      controlCard({
        sessionId: record.id,
        agent: 'claude',
        machine: world.config.machine.name,
        cwd: world.project().cwd,
        project: 'scratch',
        home: world.home,
        mode: 'ask',
        autoAvailable: true,
      }),
    );

    // The activity message follows, and shows a turn in progress that can be stopped.
    await world.catchUp();
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card'],
      world.transcript(task),
    );
    assert.deepEqual(actionIds(at(world, task, 2)), [ACTIONS.stop, ACTIONS.setAuto]);
    assert.equal(at(world, task, 2).ref?.ts, world.session(task).activityTs);
    assert.equal(world.session(task).phase, 'running');

    agent.release();
    const ended = world.clock.now();
    await world.catchUp();

    // The activity message ends with the numbers of the turn, and the answer stands behind it.
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    assert.deepEqual(
      at(world, task, 2).card,
      finishedActivity({
        outcome: 'completed',
        durationMs: ended - began,
        stepCount: 0,
        inputTokens: 1200,
        outputTokens: 340,
      }),
    );
    assert.deepEqual(at(world, task, 2).buttons, []);
    assert.equal(at(world, task, 3).text, ANSWER);
    assert.equal(world.mentions(task), 0, 'a short turn notifies nobody');
    assert.equal(world.session(task).phase, 'idle');
  });

  it('In ask mode an edit inside the project waits for the owner, and runs as it was asked once approved.', async () => {
    const world = await createWorld();
    const { request, ran } = asksToWrite(world, world.files.inside);

    const task = await world.owner.dm('please add a line to the notes of this project');
    await world.catchUp();

    // The card is the last message: it mentions the owner, shows the change and offers the choices.
    const card = at(world, task, -1);
    assert.deepEqual(
      actionIds(card),
      [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      world.transcript(task),
    );
    assert.equal(card.mentionsOwner, true);
    assert.equal(card.card?.code, request.detail);
    assert.equal(world.mentions(task), 1);
    assert.equal(world.session(task).phase, 'waiting_approval');
    assert.deepEqual(ran, [], 'nothing runs before the owner has decided');

    await world.owner.click(card, ACTIONS.approve);

    // The agent is told to go on, for the request it asked with and for nothing else.
    const [decision] = world.driver.session(world.session(task).id).decisions;
    assert.equal(decision?.outcome, 'allowed');
    assert.deepEqual(decision?.decision, { allow: true });
    assert.deepEqual(decision?.request, request);
    assert.deepEqual(ran, [request]);

    await world.catchUp();

    // One line stands where the card was, and the answer follows.
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    assert.deepEqual(at(world, task, 3).card, approvalResolved('approved', request.summary));
    assert.deepEqual(at(world, task, 3).buttons, []);
    assert.equal(at(world, task, 3).ref?.ts, card.ref?.ts);
    assert.equal(at(world, task, 4).text, `Done: ${request.summary}`);
    assert.equal(world.mentions(task), 1, 'the owner was mentioned exactly once');
    assert.equal(world.session(task).phase, 'idle');
  });

  it('A request for a protected path is refused without a card, and the owner is told.', async () => {
    const world = await createWorld();
    const { request, ran } = asksToWrite(world, world.files.protected);

    const task = await world.owner.dm('please add a line to the private key of this account');
    await world.catchUp();

    // No message of the bridge ever carried a button to approve it, and nobody was asked.
    const offered = world.chat
      .calls('post')
      .flatMap((call) => (call.message.kind === 'card' ? (call.message.card.buttons ?? []) : []))
      .filter((button) => button.actionId.startsWith('approval.'));
    assert.deepEqual(offered, [], world.transcript(task));
    assert.equal(world.mentions(task), 0);

    const [decision] = world.driver.session(world.session(task).id).decisions;
    assert.equal(decision?.outcome, 'denied');
    assert.deepEqual(ran, []);
    const told = notices.policyDenied('protected-path', request.tool);
    assert.ok(
      world.thread(task).some((seen) => isDeepStrictEqual(seen.card, told)),
      world.transcript(task),
    );
  });

  it('Somebody who is not the owner cannot approve by clicking the card.', async () => {
    const world = await createWorld();
    const { request, ran } = asksToWrite(world, world.files.inside);

    const task = await world.owner.dm('please add a line to the notes of this project');
    await world.catchUp();
    const card = at(world, task, -1);
    const before = world.transcript(task);
    const decisions = world.driver.session(world.session(task).id).decisions;

    // Another user of the workspace, the owner's user id in another workspace, and a click that
    // was delivered to another app.
    const elsewhere = world.person('owner-through-another-app', {
      userId: IDS.owner,
      teamId: IDS.team,
      clickAppId: IDS.otherApp,
    });
    for (const somebody of [world.stranger, world.outsider, elsewhere]) {
      await somebody.click(card, ACTIONS.approve);
      await world.catchUp();
      assert.equal(decisions[0]?.outcome, 'pending', `${somebody.name} decided the request`);
      assert.deepEqual(ran, []);
      assert.equal(world.transcript(task), before, `${somebody.name} changed the thread`);
      assert.equal(world.session(task).phase, 'waiting_approval');
    }

    // The card is still the owner's to decide.
    await world.owner.click(card, ACTIONS.approve);
    assert.equal(decisions[0]?.outcome, 'allowed');
    assert.deepEqual(ran, [request]);
  });

  it('After the process is killed in the middle of a turn, the thread offers to continue and the agent is resumed.', async () => {
    const world = await createWorld();
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'running');

    await world.crash();
    const stored = world.session(task);
    assert.equal(stored.phase, 'running', 'the store holds the session as the process left it');
    assert.ok(stored.agentSessionId);
    assert.equal(world.driver.session(stored.id).dead, true, 'the agent died with the bridge');

    await world.start();
    await world.catchUp();

    // The message of the turn that was cut says so, and a notice offers the way on.
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge card'],
      world.transcript(task),
    );
    assert.deepEqual(at(world, task, 2).card, endedActivity('interrupted'));
    assert.deepEqual(at(world, task, 2).buttons, []);
    const notice = at(world, task, 3);
    assert.deepEqual(
      notice.card,
      withMention(restartCard(stored.id, { cut: true, undelivered: 0 }), IDS.owner),
    );
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
    assert.equal(world.session(task).phase, 'dormant');

    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();

    // The agent is opened again from the conversation the store named, and told to go on.
    const resumed = world.driver.session(stored.id);
    assert.equal(resumed.spec.resume, stored.agentSessionId);
    assert.deepEqual(
      resumed.sends.map((sent) => sent.text),
      [CONTINUE_TEXT],
    );
    assert.equal(world.session(task).phase, 'running');

    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
    assert.equal(world.session(task).phase, 'idle');
  });
});

describe('The harness', SUITE, () => {
  it('An action returns when what it started has come to rest, and says what is still on its way.', async () => {
    const world = await createWorld();
    asksToWrite(world, world.files.inside);

    const task = await world.owner.dm('please add a line to the notes of this project');

    // The agent has asked, which takes a turn of the event loop; the card waits for its second.
    assert.equal(world.session(task).phase, 'waiting_approval');
    assert.equal(world.sending(task), true);
    assert.match(world.transcript(task), /\n… \(more is on its way to this thread\)$/);
    assert.deepEqual(actionIds(at(world, task, -1)), [ACTIONS.setAuto], 'only the header is there');

    await world.catchUp();
    assert.equal(world.sending(), false);
    assert.doesNotMatch(world.transcript(task), /on its way/);
    assert.equal(at(world, task, -1).mentionsOwner, true, world.transcript(task));
  });

  it('A process that was killed does nothing more: its timers are gone, and nothing of it reaches chat, store, log or agent.', async () => {
    const world = await createWorld({ limits: { approvalReminderSec: 60 } });
    asksToWrite(world, world.files.inside);
    const task = await world.owner.dm('please add a line to the notes of this project');
    await world.catchUp();
    // Long enough that the next message into the conversation would leave at once.
    await world.advance(2 * SEND_INTERVAL_MS);
    assert.equal(world.awake.awake, true, 'a turn in progress keeps the machine awake');
    const agent = world.driver.session(world.session(task).id);

    const left = (): unknown => ({
      calls: world.chat.calls().length,
      thread: world.transcript(task),
      log: world.log.length,
      sessions: world.store.listSessions(),
      approvals: world.store.listApprovals(),
      handed: world.handed.length,
    });
    const before = left();
    await world.crash();

    assert.equal(world.clock.pending(), 0, 'no timer of the process is left');
    assert.equal(world.awake.awake, false, 'the hold on the machine ended with the process');
    assert.equal(agent.dead, true);
    assert.equal(agent.decisions[0]?.outcome, 'abandoned');
    assert.equal(agent.decisions[0]?.decision, undefined, 'a process that died answers nobody');

    // The reminder of the run that died was due after a minute.
    await world.advance(10 * 60_000);
    assert.deepEqual(left(), before);

    // The next process finds what was written, and its ids go on where the last one stopped.
    await world.start();
    world.driver.script(plainAnswer(ANSWER));
    const next = await world.owner.dm(PROMPT);
    assert.notEqual(world.session(next).id, world.session(task).id);
  });

  it('What the bridge still had to send when it was killed is on its way again after the start.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(ANSWER));

    // The turn is over at once; its numbers and its answer wait for their second in the outbox.
    const task = await world.owner.dm(PROMPT);
    assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card']);
    await world.crash();
    assert.equal(world.sending(task), true, 'the store holds what was not sent');

    await world.start();
    await world.catchUp();
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    assert.equal(at(world, task, -1).text, ANSWER);
    assert.equal(world.sending(), false);
  });

  it('A button that is not on the message now cannot be clicked.', async () => {
    const world = await createWorld();
    asksToWrite(world, world.files.inside);
    const task = await world.owner.dm('please add a line to the notes of this project');
    await world.catchUp();
    const card = at(world, task, -1);

    await assert.rejects(world.owner.click(card, 'a button nobody posted'), /has no such button now/);
    await assert.rejects(world.owner.clickStale(card, ACTIONS.approve), /still shows that button/);
    await assert.rejects(
      world.owner.click(at(world, task, 0), ACTIONS.approve),
      /only a message of the bridge/,
    );

    await world.owner.click(card, ACTIONS.deny);
    await world.catchUp();
    await assert.rejects(world.owner.click(card, ACTIONS.approve), /has no such button now/);
    await assert.rejects(
      world.owner.clickStale(card, 'a button nobody posted'),
      /never showed such a button/,
    );
    // A screen that was not redrawn can still send the click; the bridge has to cope with it.
    await world.owner.clickStale(card, ACTIONS.approve);
    assert.deepEqual(at(world, task, 3).card, approvalResolved('denied', 'Write the file notes.txt'));
  });

  it('The bridge is handed the event of every message and edit it makes, and drops each without a word.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(ANSWER));
    await world.owner.dm(PROMPT);
    await world.catchUp();

    const made = world.chat.calls().filter((call) => call.method !== 'react' && call.error === undefined);
    const echoes = world.handed.filter((handed) => handed.echo);
    assert.ok(made.length >= 3);
    assert.equal(echoes.length, made.length);
    for (const { event } of echoes) {
      assert.equal(event.kind === 'message' && event.botId, IDS.bot);
    }
    assert.deepEqual(
      world.log.filter((line) => line.level !== 'info' || /refused|dropped|again|not for/.test(line.message)),
      [],
    );
  });

  it('Rest with something held back is rest: settle returns, and pending says what is held.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(ANSWER));
    const release = world.driver.holdNextOpen();

    const task = await world.owner.dm(PROMPT);
    assert.deepEqual(world.pending(), ['the open of s-1 is held (FakeDriver.holdNextOpen)']);
    await world.advance(30_000);
    assert.equal(world.session(task).phase, 'starting');

    release();
    await world.catchUp();
    assert.deepEqual(world.pending(), []);
    assert.equal(at(world, task, -1).text, ANSWER);
  });

  it('A scenario that does not end clean is told why.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(ANSWER));

    // An error in the log that nobody announced, then the same error announced.
    world.store.failNext('claim');
    await world.unacknowledged(world.owner.dm(PROMPT));
    assert.throws(() => world.assertClean(), /an error the scenario did not expect: bridge: the claim/);
    world.expectLogError('bridge: the claim of an event could not be written');
    world.assertClean();

    // An announced error that never came.
    world.expectLogError(/this never happens/);
    assert.throws(() => world.assertClean(), /expected an error in the log that never came/);

    // Text of the scenario in the log: a line as a careless module would write it.
    (world.log as LogLine[]).push({
      at: world.clock.now(),
      level: 'info',
      message: 'a message was taken',
      fields: { title: `${PROMPT.slice(0, 30)}…` },
    });
    assert.throws(() => world.assertClean(), /holds text a person typed: "please make the build of"/);

    // A fault that was set up and never happened.
    world.chat.loseNextAnswer('upload');
    assert.throws(() => world.assertClean(), /never met a call/);

    // One world per scenario, until it is ended.
    await assert.rejects(createWorld(), /the world of an earlier scenario is still open/);
    await world.dispose();
  });

  it('On a machine whose sandbox does not work no agent starts, and a new task is told why.', async () => {
    const world = await createWorld({ autoAvailable: false });
    world.expectLogError('the sandbox does not work on this machine; no agent will be started');

    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const said = world.thread(task).filter((seen) => seen.by === 'bridge');
    assert.equal(said.length, 1, world.transcript(task));
    assert.ok(
      (said[0]?.card?.lines ?? []).some((line) => line.includes('샌드박스가 동작하지 않아')),
      world.transcript(task),
    );
    assert.ok(NO_SANDBOX.includes('샌드박스가 동작하지 않아'));
    assert.deepEqual(world.driver.opened, []);
    assert.deepEqual(world.sessions.list(), []);
  });
});
