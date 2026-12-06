/**
 * A thread whose project is gone: the project a task was started in was taken out of the
 * configuration, or given another alias, and the daemon was started again.
 *
 * No agent can be opened for such a task: the launch refuses a project the configuration does
 * not hold. The thread used to learn that on a card that also said that a reply goes on and
 * offered a button to continue, `!new` answered that the next message starts a new conversation
 * there, and each of them led to the same refusal again.
 *
 * Each scenario plays one such thread against the whole runtime (`harness.ts`), the way the
 * owner meets it, and reads the thread afterwards. The promise behind all of them: whatever the
 * owner does there first, a reply, the continue button, `!new` or the button that starts afresh,
 * and whatever comes after it, the thread is told once each time that its project is no longer
 * in the configuration and that a new message outside the thread starts a new task; that word
 * has no button and promises nothing, and nothing is started. Messages that had their receipt
 * and still waited in the session are dropped with the first word, which says how many: none
 * waits on where nothing can start. A task whose project is still there goes on as it always
 * did, and so does the thread itself, with the conversation it kept, once a later start finds
 * its project in the configuration again.
 */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';

import { RECEIPT_EMOJI } from '../../../src/core/bridge.ts';
import {
  ACTIONS,
  notices,
  openFailedCard,
  restartCard,
  stoppedCard,
  withMention,
} from '../../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../../src/core/session.ts';
import type { Card, SessionRecord } from '../../../src/core/types.ts';
import { plainAnswer } from '../../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  endScenario,
  IDS,
  type Place,
  type Seen,
  type Sent,
  type World,
} from '../harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 20_000 };

const PROMPT = 'please bring the notes of this project up to date';
const FOLLOW_UP = 'and the appendix of the notes as well';
const ANSWER = 'The notes of this project are up to date now.';

/** A machine with three projects. The first is the default project of its configuration. */
const THREE = ['scratch', 'website', 'docs'] as const;

/** What the thread of a task that was started in `website` is told once that project is gone. */
const TOLD = notices.projectGone('website');

/** The same where `dropped` messages of the owner waited in the session, and went with the word. */
const toldWith = (dropped: number): Card => notices.projectGone('website', dropped);

/** What a card says when it promises that the thread goes on, and what the launch says of a project it does not hold. */
const PROMISES =
  /답글을 달면|이어서 진행|새 대화|새로 시작|계속 버튼|에이전트를 시작하지 못했습니다|설정에 없는 프로젝트입니다/;

afterEach(endScenario);

// ----------------------------------------------------------------------------- what the owner sees

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/** The reactions on a message a person wrote, as the chat shows them. */
function reactions(world: World, sent: Sent): string[] {
  return world.chat.reactions(sent.ref);
}

/** The directories the agents of this world were opened in, in the order they were opened. */
function openedIn(world: World): string[] {
  return world.driver.opened.map((spec) => spec.fence.cwd);
}

/** The text of every message the agent of a task was handed since it was last opened. */
function handed(world: World, place: Place): string[] {
  return world.driver.session(world.session(place).id).sends.map((sent) => sent.text);
}

/** A record without the time of its last activity, which everything the owner does in the thread sets. */
function apartFromActivity(record: SessionRecord): Omit<SessionRecord, 'activeAt'> {
  const { activeAt: _at, ...rest } = record;
  return rest;
}

/** The card of a thread that offers to continue and to start afresh, as the thread shows it now. */
function cardWithButtons(world: World, place: Place): Seen {
  const found = world
    .thread(place)
    .findLast((seen) => seen.buttons.some((button) => button.actionId === ACTIONS.resume));
  assert.ok(found, `no card of the thread offers to continue:\n${world.transcript(place)}`);
  return found;
}

// ----------------------------------------------------------------------------- the machine and its tasks

/** A world in which every turn works until the scenario lets it answer. */
async function machine(): Promise<{ world: World; agent: ReturnType<typeof answersWhenReleased> }> {
  const world = await createWorld({ projects: THREE });
  const agent = answersWhenReleased(ANSWER);
  world.driver.script(agent.script);
  return { world, agent };
}

/**
 * A task in `project` that the owner stopped while it ran: its agent knows a conversation, and
 * its thread holds the card of the stop, which offers to continue and to start afresh.
 */
async function stoppedTask(world: World, project: string): Promise<Sent> {
  const task = await world.owner.dm(`${project}: ${PROMPT}`);
  await world.catchUp();
  assert.equal(world.session(task).phase, 'running', world.transcript(task));
  await world.owner.reply(task, '!stop');
  await world.catchUp();
  const record = world.session(task);
  assert.equal(record.phase, 'dormant', world.transcript(task));
  assert.deepEqual(at(world, task, -1).card, stoppedCard('owner', record.id), world.transcript(task));
  return task;
}

/**
 * How the configuration loses the project `website` while the daemon is down, and the alias a
 * new task is started under afterwards: another project, or the new alias of the same directory.
 */
const WAYS: readonly { name: string; change(world: World): void; anew: string }[] = [
  {
    name: 'taken out of the configuration',
    change: (world) => world.removeProject('website'),
    anew: 'docs',
  },
  {
    name: 'given another alias',
    change: (world) => world.renameProject('website', 'site'),
    anew: 'site',
  },
];

/** What the owner can do in the thread of a task to go on with it, or to stop it. */
type Step = 'a reply' | 'the continue button' | '`!new`' | 'the button that starts afresh' | '`!stop`';

/** The four ways to go on with a task, as the card of a stop of the owner offers them. */
const STEPS: readonly Step[] = ['a reply', 'the continue button', '`!new`', 'the button that starts afresh'];

/** The owner does one of these in the thread of `task`. A message that was typed comes back. */
async function take(world: World, task: Sent, step: Step): Promise<Sent | undefined> {
  switch (step) {
    case 'a reply':
      return world.owner.reply(task, FOLLOW_UP);
    case 'the continue button':
      await world.owner.click(cardWithButtons(world, task), ACTIONS.resume);
      return undefined;
    case '`!new`':
      return world.owner.reply(task, '!new');
    case 'the button that starts afresh':
      await world.owner.click(cardWithButtons(world, task), ACTIONS.startFresh);
      return undefined;
    case '`!stop`':
      return world.owner.reply(task, '!stop');
  }
}

/**
 * The owner does `step` in the thread of a task whose project is gone, and the thread is read:
 * one more message of the bridge stands there, the word about the project, and nothing else.
 * @param dropped How many messages of the owner waited in the session: the word names them.
 */
async function isTold(world: World, task: Sent, step: Step, dropped: number = 0): Promise<void> {
  const before = world.thread(task).length;
  const typed = await take(world, task, step);
  await world.catchUp();
  const added = world.thread(task).slice(before);
  const label = `${step}:\n${world.transcript(task)}`;
  assert.deepEqual(
    added.filter((seen) => seen.by === 'bridge').map((seen) => seen.card),
    [toldWith(dropped)],
    label,
  );
  assert.equal(added.filter((seen) => seen.by !== 'bridge').length, typed === undefined ? 0 : 1, label);
  const word = at(world, task, -1);
  assert.deepEqual(word.buttons, [], label);
  assert.equal(word.mentionsOwner, false, label);
  assert.doesNotMatch(word.text, PROMISES, label);
  // What was typed was not taken: it has no receipt.
  if (typed !== undefined) assert.deepEqual(reactions(world, typed), [], label);
}

/**
 * The thread of a task whose project is still there goes on as it always did, by each of the
 * four: the continue button and a reply reach the agent of its conversation, in its directory,
 * and `!new` and the button that starts afresh drop the conversation and say so.
 */
async function goesOn(
  world: World,
  task: Sent,
  agent: ReturnType<typeof answersWhenReleased>,
  cwd: string,
): Promise<void> {
  const conversation = world.session(task).agentSessionId;
  assert.ok(conversation !== undefined, 'the task has a conversation to go on with');

  await take(world, task, 'the continue button');
  await world.catchUp();
  assert.equal(world.session(task).phase, 'running', world.transcript(task));
  assert.deepEqual(handed(world, task), [CONTINUE_TEXT]);
  assert.equal(world.driver.opened.at(-1)?.fence.cwd, cwd);
  assert.equal(world.driver.opened.at(-1)?.resume, conversation);
  agent.release();
  await world.catchUp();
  assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));

  const reply = await take(world, task, 'a reply');
  await world.catchUp();
  assert.ok(reply !== undefined);
  assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], world.transcript(task));
  assert.deepEqual(handed(world, task), [CONTINUE_TEXT, FOLLOW_UP]);
  agent.release();
  await world.catchUp();
  assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));

  for (const step of ['`!new`', 'the button that starts afresh'] as const) {
    await take(world, task, step);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.freshStart(), `${step}:\n${world.transcript(task)}`);
    assert.equal(world.session(task).agentSessionId, undefined, step);
  }
}

// ----------------------------------------------------------------------------- the scenarios

describe('A thread whose project is gone', SUITE, () => {
  for (const way of WAYS) {
    for (const first of STEPS) {
      it(`When its project was ${way.name}, ${first} as the first thing in the thread is told that the project is gone, and so is each of the other three after it; a task whose project is still there goes on as before.`, async () => {
        const { world, agent } = await machine();
        const website = world.project('website').cwd;
        const kept = await stoppedTask(world, 'docs');
        const gone = await stoppedTask(world, 'website');

        await world.stop();
        way.change(world);
        await world.start();
        await world.catchUp();

        // The start itself says nothing in a thread that was at rest: the card of the stop is
        // the last message, with its two buttons, as the run before left it.
        const found = world.session(gone);
        const opened = world.driver.opened.length;
        assert.equal(found.project, 'website');
        assert.deepEqual(at(world, gone, -1).card, stoppedCard('owner', found.id), world.transcript(gone));

        // Whatever the owner does there first, and then each of the others.
        for (const step of [first, ...STEPS.filter((each) => each !== first)]) {
          await isTold(world, gone, step);
        }

        // Nothing was started, and the session is what it was: its conversation is the one it
        // had, also after `!new` and the button that starts afresh.
        assert.equal(world.driver.opened.length, opened, 'no agent was opened');
        assert.deepEqual(
          apartFromActivity(world.session(gone)),
          apartFromActivity(found),
          world.transcript(gone),
        );
        assert.ok(found.agentSessionId !== undefined);

        // Beside it, the thread of a project that is still there goes on, by the same four.
        await goesOn(world, kept, agent, world.project('docs').cwd);

        // And a new message outside the thread starts a new task, as the thread was told: in
        // another project, or, after a rename, in the same directory under its new alias.
        const anew = await world.owner.dm(`[${way.anew}] ${PROMPT}`);
        await world.catchUp();
        const record = world.session(anew);
        assert.deepEqual([record.project, record.phase], [way.anew, 'running'], world.transcript(anew));
        assert.equal(record.cwd, world.project(way.anew).cwd);
        if (way.anew === 'site') assert.equal(record.cwd, website, 'the directory the old alias stood for');
        agent.release();
        await world.catchUp();
        assert.equal(at(world, anew, -1).text, ANSWER, world.transcript(anew));
      });
    }
  }

  it('The card an ordered restart left in the thread of a task that ran offers to continue: after the change its button is told that the project is gone, and so is a reply.', async () => {
    const { world } = await machine();
    const task = await world.owner.dm(`website: ${PROMPT}`);
    await world.catchUp();
    // A second message joins the task while it runs, and the daemon goes down in order.
    const more = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(reactions(world, more), [RECEIPT_EMOJI]);
    await world.stop();
    const left = at(world, task, -1);
    assert.deepEqual(
      left.card,
      withMention(stoppedCard('shutdown', world.session(task).id, 0, { unread: 1 }), IDS.owner),
      world.transcript(task),
    );

    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();
    const found = world.session(task);
    const opened = world.driver.opened.length;

    await isTold(world, task, 'the continue button');
    await isTold(world, task, 'a reply');
    assert.equal(world.driver.opened.length, opened, 'no agent was opened');
    assert.deepEqual(
      apartFromActivity(world.session(task)),
      apartFromActivity(found),
      world.transcript(task),
    );
  });

  it('It is told the same after every later start, for as long as the configuration does not hold the project, and goes on once it does.', async () => {
    const { world, agent } = await machine();
    const website = world.project('website').cwd;
    const task = await stoppedTask(world, 'website');
    const conversation = world.session(task).agentSessionId;

    await world.stop();
    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();
    await isTold(world, task, '`!new`');

    // Another start over the same configuration knows nothing of the last one, and says the same.
    await world.crash();
    await world.start();
    await world.catchUp();
    await isTold(world, task, 'the button that starts afresh');
    await isTold(world, task, 'a reply');
    const opened = world.driver.opened.length;

    // The project gets its alias back. From that start on the thread is what it was: the
    // conversation that `!new` and the button did not drop is the one the agent goes on with.
    await world.stop();
    world.renameProject('site', 'website');
    await world.start();
    await world.catchUp();
    const reply = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], world.transcript(task));
    assert.equal(world.driver.opened.length, opened + 1);
    assert.equal(world.driver.opened.at(-1)?.resume, conversation);
    assert.deepEqual(openedIn(world).at(-1), website);
    assert.deepEqual(handed(world, task), [FOLLOW_UP]);
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('Commands that do not concern the session are answered there as anywhere, and a stop of every task stops what runs elsewhere.', async () => {
    const { world } = await machine();
    const gone = await stoppedTask(world, 'website');
    await world.stop();
    world.removeProject('website');
    await world.start();
    await world.catchUp();
    const running = await world.owner.dm(`[docs] ${PROMPT}`);
    await world.catchUp();
    assert.equal(world.session(running).phase, 'running');

    // The projects of the machine as they are now: the alias of the thread is not among them.
    await world.owner.reply(gone, '!projects');
    await world.catchUp();
    const listed = at(world, gone, -1).text;
    assert.ok(listed.includes('`docs`') && listed.includes('`scratch`'), listed);
    assert.equal(listed.includes('website'), false, listed);

    // The commands for this thread are told that its project is gone.
    const said: (Card | undefined)[] = [];
    for (const typed of ['!stop', '!mode', '!mode auto']) {
      await world.owner.reply(gone, typed);
      await world.catchUp();
      said.push(at(world, gone, -1).card);
    }
    assert.deepEqual(said, [TOLD, TOLD, TOLD], world.transcript(gone));
    assert.equal(world.session(gone).mode, 'ask', 'the mode of the session is the one it had');
    assert.equal(world.session(running).phase, 'running', 'a stop for this thread stops nothing else');

    // A stop of every task is one for the machine, typed wherever.
    await world.owner.reply(gone, '!stop all');
    await world.catchUp();
    assert.deepEqual(at(world, gone, -1).card, notices.stoppedAll(1), world.transcript(gone));
    assert.notEqual(world.session(running).phase, 'running');
  });
});

// ----------------------------------------------------------------------------- messages that waited

/**
 * A machine on which one turn runs at a time. A task in `docs` holds that turn, and behind it a
 * task in `website` waits in the queue with its first message and a reply: both have their
 * receipt, and neither has reached an agent.
 */
async function queuedTask(): Promise<{
  world: World;
  agent: ReturnType<typeof answersWhenReleased>;
  task: Sent;
  more: Sent;
}> {
  const world = await createWorld({ projects: THREE, limits: { maxRunningTurns: 1 } });
  const agent = answersWhenReleased(ANSWER);
  world.driver.script(agent.script);
  await world.owner.dm(`docs: ${PROMPT}`);
  await world.catchUp();
  const task = await world.owner.dm(`website: ${PROMPT}`);
  await world.catchUp();
  const more = await world.owner.reply(task, FOLLOW_UP);
  await world.catchUp();
  assert.equal(world.session(task).phase, 'queued', world.transcript(task));
  assert.deepEqual([reactions(world, task), reactions(world, more)], [[RECEIPT_EMOJI], [RECEIPT_EMOJI]]);
  return { world, agent, task, more };
}

describe('Messages that waited in a thread whose project is gone', SUITE, () => {
  /** What the owner does first in the thread whose card says that two messages wait and offers to continue. */
  const FIRST: readonly Step[] = ['a reply', 'the continue button', '`!new`', '`!stop`'];

  for (const first of FIRST) {
    it(`Two messages that an ordered restart left waiting are dropped with the first word, which says how many, when ${first} comes first; whatever comes later is told without them, and nothing waits on.`, async () => {
      const { world, task, more } = await queuedTask();
      await world.stop();
      // The run before said that both wait, on a card that offers to continue.
      const id = world.session(task).id;
      assert.deepEqual(
        at(world, task, -1).card,
        withMention(stoppedCard('shutdown', id, 2), IDS.owner),
        world.transcript(task),
      );
      world.removeProject('website');
      await world.start();
      await world.catchUp();
      // The start says nothing there, and the messages are in the record as they were.
      assert.deepEqual(
        world.session(task).waiting.map((waits) => waits.text),
        [PROMPT, FOLLOW_UP],
      );
      const opened = world.driver.opened.length;

      await isTold(world, task, first, 2);
      assert.deepEqual(world.session(task).waiting, [], world.transcript(task));
      // They had their receipt, and the word is what tells the owner that they were not carried out.
      assert.deepEqual([reactions(world, task), reactions(world, more)], [[RECEIPT_EMOJI], [RECEIPT_EMOJI]]);
      assert.match(at(world, task, -1).text, /받아 둔 메시지 2개는 처리하지 못하고 취소했습니다\./);

      // Each of the others afterwards is told the same, with nothing left to name.
      for (const step of FIRST.filter((each) => each !== first)) await isTold(world, task, step);
      assert.equal(
        world.thread(task).filter((seen) => seen.text.includes('받아 둔 메시지 2개는')).length,
        1,
        'the messages are named once',
      );
      assert.equal(world.driver.opened.length, opened, 'no agent was opened');
      assert.deepEqual(world.store.listPendingPosts(), [], 'nothing is left to be said');
    });
  }

  it('The thread goes on without them once its project is back: a reply then starts the task with the reply alone.', async () => {
    const { world, agent, task } = await queuedTask();
    const website = world.project('website').cwd;
    await world.stop();
    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();
    await isTold(world, task, 'a reply', 2);

    await world.stop();
    world.renameProject('site', 'website');
    await world.start();
    await world.catchUp();
    const opened = world.driver.opened.length;
    const again = await world.owner.reply(task, 'please start with the notes of this week');
    await world.catchUp();
    assert.deepEqual(reactions(world, again), [RECEIPT_EMOJI], world.transcript(task));
    assert.equal(world.driver.opened.length, opened + 1);
    assert.equal(world.driver.opened.at(-1)?.fence.cwd, website);
    assert.equal(
      world.driver.opened.at(-1)?.resume,
      undefined,
      'the task had not begun: there is no conversation',
    );
    assert.deepEqual(handed(world, task), ['please start with the notes of this week']);
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('Nothing is dropped while the owner does nothing there: when the project is back with the next start, the continue button hands over what waited, as the card of the stop said.', async () => {
    const { world, agent, task } = await queuedTask();
    await world.stop();
    const left = at(world, task, -1);
    const said = world.thread(task).length;
    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();
    // A whole run without the project, in which the thread is left alone: nothing is said there.
    assert.equal(world.thread(task).length, said, world.transcript(task));
    await world.stop();
    world.renameProject('site', 'website');
    await world.start();
    await world.catchUp();

    await world.owner.click(left, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(handed(world, task), [PROMPT, FOLLOW_UP], world.transcript(task));
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('A reply that the cap of a day kept is dropped the same way: the continue button of the notice about the cap is told that the project is gone, with that one message.', async () => {
    const world = await createWorld({ projects: THREE, limits: { dailyTokenCap: 1000 } });
    // The first turn uses up the tokens of the day.
    world.driver.script(plainAnswer(ANSWER, { inputTokens: 4000, outputTokens: 1000 }));
    const task = await world.owner.dm(`website: ${PROMPT}`);
    await world.catchUp();
    const kept = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    const capped = at(world, task, -1);
    assert.deepEqual(reactions(world, kept), [RECEIPT_EMOJI]);
    assert.deepEqual(
      capped.buttons.map((button) => button.actionId),
      [ACTIONS.resume],
      world.transcript(task),
    );
    assert.match(capped.text, /받아 둔 메시지 1개를 아직 처리하지 못했습니다/);
    const conversation = world.session(task).agentSessionId;

    await world.stop();
    world.removeProject('website');
    await world.start();
    await world.catchUp();
    const opened = world.driver.opened.length;

    await isTold(world, task, 'the continue button', 1);
    await isTold(world, task, 'a reply');
    const record = world.session(task);
    assert.deepEqual(record.waiting, []);
    assert.equal(record.agentSessionId, conversation, 'the conversation is still the one of the record');
    assert.equal(world.driver.opened.length, opened, 'no agent was opened');
  });

  it('Each thread of the project is told for itself: the one in which a message waited with its message, the other without.', async () => {
    const world = await createWorld({ projects: THREE, limits: { dailyTokenCap: 1000 } });
    // Each turn uses half the tokens of the day.
    world.driver.script(plainAnswer(ANSWER, { inputTokens: 400, outputTokens: 100 }));
    const one = await world.owner.dm(`website: ${PROMPT}`);
    await world.catchUp();
    const two = await world.owner.dm('website: please sort the letters of last week');
    await world.catchUp();
    // The two turns used the tokens of the day between them: the next reply is kept, in the first thread.
    await world.owner.reply(one, FOLLOW_UP);
    await world.catchUp();
    assert.equal(world.session(one).waiting.length, 1, world.transcript(one));
    assert.equal(world.session(two).waiting.length, 0);

    await world.stop();
    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();

    const before = [world.thread(one).length, world.thread(two).length];
    await isTold(world, two, 'a reply');
    assert.equal(world.thread(one).length, before[0], 'nothing was said in the other thread');
    await isTold(world, one, 'a reply', 1);
    assert.equal(world.thread(two).length, (before[1] ?? 0) + 2, 'nor in this one for the other');
    await isTold(world, two, '`!new`');
    await isTold(world, one, '`!new`');
    assert.deepEqual(world.driver.opened.length, 2, 'the two agents of the first turns, and no other');
  });

  it('After a crash the notice of the restart still offers to continue, as in any thread: its button is told that the project is gone, with the messages that waited, and a reply afterwards without them.', async () => {
    const { world, task } = await queuedTask();
    await world.crash();
    world.removeProject('website');
    await world.start();
    await world.catchUp();

    // The runner settles what the run before left and does not know the projects: its notice
    // is the one of any thread, with the messages that still wait and the button to continue.
    const record = world.session(task);
    const notice = at(world, task, -1);
    assert.deepEqual(
      notice.card,
      withMention(restartCard(record.id, { cut: false, undelivered: 2 }), IDS.owner),
      world.transcript(task),
    );
    const opened = world.driver.opened.length;

    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, toldWith(2), world.transcript(task));
    assert.deepEqual(world.session(task).waiting, []);
    await isTold(world, task, 'a reply');
    assert.equal(world.driver.opened.length, opened, 'no agent was opened');
  });

  it('A task of the project that ran as the daemon crashed is told by the restart that its turn was cut, and by the first thing the owner does there that the project is gone.', async () => {
    const { world } = await machine();
    const task = await world.owner.dm(`website: ${PROMPT}`);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'running');
    await world.crash();
    world.renameProject('website', 'site');
    await world.start();
    await world.catchUp();

    const record = world.session(task);
    const notice = at(world, task, -1);
    assert.deepEqual(
      notice.card,
      withMention(restartCard(record.id, { cut: true, undelivered: 0 }), IDS.owner),
      world.transcript(task),
    );
    const opened = world.driver.opened.length;
    await isTold(world, task, 'a reply');
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, TOLD, world.transcript(task));
    assert.equal(world.driver.opened.length, opened, 'no agent was opened');
  });
});

describe('A thread whose project is still in the configuration', SUITE, () => {
  it('and cannot be opened right now keeps the card that says a reply goes on, with its button: the thread goes on once the directory is back.', async () => {
    const { world, agent } = await machine();
    const website = world.project('website').cwd;
    const task = await stoppedTask(world, 'website');
    const record: SessionRecord = world.session(task);
    await world.stop();
    await world.start();
    await world.catchUp();

    // The directory of the project is not there for a while.
    rmSync(website, { recursive: true });
    const reply = await world.owner.reply(task, FOLLOW_UP);
    await world.catchUp();
    assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], 'the reply was taken, and waits');
    const failed = at(world, task, -1);
    assert.deepEqual(
      failed.card,
      withMention(openFailedCard('프로젝트 디렉터리가 없거나 디렉터리가 아닙니다.', record.id, 1), IDS.owner),
      world.transcript(task),
    );
    assert.deepEqual(
      failed.buttons.map((button) => button.actionId),
      [ACTIONS.resume],
    );
    assert.match(failed.text, /이 스레드에 답글을 달면 이어서 진행합니다/);

    // The directory is back: the button goes on with the message that waited.
    mkdirSync(website);
    await world.owner.click(failed, ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual(handed(world, task), [FOLLOW_UP]);
    agent.release();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });
});

// ----------------------------------------------------------------------------- the machine of these scenarios

describe('The configuration of a world', SUITE, () => {
  it('changes between two runs of the bridge and at no other time, the way `project remove` and `project rename` leave it, and the next start reads it.', async () => {
    const world = await createWorld({ projects: THREE });
    const website = world.project('website').cwd;
    const aliases = (): string[] => Object.keys(world.config.projects);

    // A daemon reads its configuration when it starts: nothing changes under one that runs.
    assert.throws(() => world.removeProject('website'), /the bridge is up/);
    assert.throws(() => world.renameProject('website', 'site'), /the bridge is up/);
    await world.stop();

    // What the commands refuse is refused here, and changes nothing.
    assert.throws(() => world.removeProject('scratch'), /the default project cannot be removed/);
    assert.throws(() => world.removeProject('nowhere'), /no project nowhere/);
    assert.throws(() => world.renameProject('nowhere', 'site'), /no project nowhere/);
    assert.throws(() => world.renameProject('website', 'docs'), /a project docs already/);
    assert.throws(() => world.renameProject('website', 'not an alias'));
    assert.deepEqual(aliases(), [...THREE]);
    assert.equal(world.project('website').cwd, website);

    // A project that is renamed keeps its place and its directory, and the default project its role.
    world.renameProject('website', 'site');
    assert.deepEqual(aliases(), ['scratch', 'site', 'docs']);
    assert.equal(world.project('site').cwd, website);
    assert.throws(() => world.project('website'), /no project website/);
    world.renameProject('scratch', 'main');
    assert.equal(world.config.defaults.project, 'main');
    assert.equal(world.project().alias, 'main');
    world.removeProject('docs');
    assert.deepEqual(aliases(), ['main', 'site']);

    // The bridge that starts next has the projects that are registered then.
    await world.start();
    const asked = await world.owner.dm('!projects');
    await world.catchUp();
    const listed = at(world, asked, -1).text;
    assert.deepEqual(
      [...listed.matchAll(/^- `([^`]+)`/gm)].map((entry) => entry[1]),
      ['main', 'site'],
      listed,
    );
    assert.ok(listed.includes('`main` (기본)'), listed);
  });
});
