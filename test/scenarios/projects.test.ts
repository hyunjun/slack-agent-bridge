/**
 * Scenarios about the project of a new task: a direct message that names none, on a machine with
 * several, as its owner sees it in the thread.
 *
 * The promise of the area: such a task starts nowhere by itself. The thread asks, with a button
 * for every project; the click starts the task in that project's directory and in no other; and
 * a card that is cancelled, taken back, left alone for too long or outlived by a restart never
 * starts anything, and never starts a task twice.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { createProjects } from '../../src/adapters/launch.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import {
  ACTIONS,
  controlCard,
  notices,
  noUsableProjectText,
  PROJECTS_OFFERED,
  projectChoiceCard,
  projectChoiceEnded,
  statusText,
  withMention,
} from '../../src/core/render.ts';
import type { Card, SessionRecord } from '../../src/core/types.ts';
import { CARD_LIMITS } from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { NO_SANDBOX } from '../../src/runtime.ts';
import { plainAnswer } from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  endScenario,
  IDS,
  type Place,
  type Seen,
  type Sent,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 10_000 };

const PROMPT = 'please bring the notes of this project up to date';
const ANSWER = 'The notes of this project are up to date now.';

/** A machine with three projects. The first is the default project of its configuration. */
const THREE = ['scratch', 'website', 'docs'] as const;

/** The action id of the button for the project at `place` among the ones a card offers. */
const choose = (place: number): string => `${ACTIONS.chooseProject}.${place}`;

afterEach(endScenario);

// ----------------------------------------------------------------------------- what the owner sees

/** Who posted each message of a thread and what kind it is, in order. */
function outline(seen: readonly Seen[]): string[] {
  return seen.map((each) => `${each.by} ${each.kind}`);
}

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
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

/** Whether a message offers a choice of project at this moment: it has the button that cancels one. */
function asks(seen: Seen): boolean {
  return seen.buttons.some((button) => button.actionId === ACTIONS.cancelChoice);
}

/** The messages of a thread that ask for a project now. */
function cards(world: World, place: Place): Seen[] {
  return world.thread(place).filter(asks);
}

/** The one card that asks for the project of a task; the transcript says what is there otherwise. */
function asking(world: World, task: Sent): Seen {
  const found = cards(world, task);
  assert.equal(found.length, 1, `the thread has ${found.length} cards that ask:\n${world.transcript(task)}`);
  return found[0] as Seen;
}

/** The labels of the buttons of a message, in order. */
function labels(seen: Seen): string[] {
  return seen.buttons.map((button) => button.label);
}

/**
 * The card this machine is to ask with for the task that waits in a thread: every project with
 * its directory, the default first. `unusable` names the projects that cannot be opened, each
 * with its reason.
 */
function cardFor(world: World, task: Sent, unusable: Readonly<Record<string, string>> = {}): Card {
  const waiting = world.store.findChoiceByThread(task.thread);
  assert.ok(waiting !== undefined, `no task waits for its project in the thread:\n${world.transcript(task)}`);
  const aliases = Object.keys(world.config.projects);
  return projectChoiceCard({
    choiceId: waiting.id,
    home: world.home,
    defaultAlias: world.config.defaults.project,
    projects: aliases.map((alias) => {
      const problem = Object.hasOwn(unusable, alias) ? unusable[alias] : undefined;
      return problem === undefined ? { alias, cwd: world.project(alias).cwd } : { alias, cwd: '', problem };
    }),
  }).card;
}

/** The header of the thread of a task as the bridge posts it. */
function header(world: World, record: SessionRecord): Card {
  return controlCard({
    sessionId: record.id,
    agent: record.agent,
    machine: world.config.machine.name,
    cwd: record.cwd,
    ...(record.project === undefined ? {} : { project: record.project }),
    home: world.home,
    mode: record.mode,
    autoAvailable: true,
  });
}

/** The directories the agents of this world were opened in, in the order they were opened. */
function openedIn(world: World): string[] {
  return world.driver.opened.map((spec) => spec.fence.cwd);
}

/** The text of every message an agent was handed, in the order it got them. */
function handed(world: World, sessionId: string): string[] {
  return world.driver.session(sessionId).sends.map((sent) => sent.text);
}

/**
 * Why a project of the world cannot be used, in the words the configuration check has for it:
 * what `Projects.open` throws, which is what a task, the card and `!projects` are all to show.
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

/** The time at which the choice of a waiting task is over, by the clock of the world. */
function overAt(world: World, task: Sent): number {
  const waiting = world.store.findChoiceByThread(task.thread);
  assert.ok(waiting !== undefined, world.transcript(task));
  return waiting.createdAt + world.limits.approvalTtlMs;
}

// ----------------------------------------------------------------------------- asking and choosing

describe('A task that names no project', SUITE, () => {
  it('On a machine with several projects it gets its receipt and a card that asks, and the click on a project starts it in that directory and in no other.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));

    const task = await world.owner.dm(PROMPT);
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the receipt is there at once');
    await world.catchUp();

    // Nothing has started: the thread holds the card, and the card holds nothing of the message.
    assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card'], world.transcript(task));
    const card = asking(world, task);
    assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
    assert.deepEqual(labels(card), ['scratch', 'website', 'docs', '취소']);
    assert.deepEqual(
      card.buttons.map((button) => button.actionId),
      [choose(0), choose(1), choose(2), ACTIONS.cancelChoice],
    );
    assert.deepEqual(
      card.buttons.map((button) => button.style),
      ['primary', undefined, undefined, undefined],
      'the default project is the first choice',
    );
    const [waiting] = world.store.listChoices();
    assert.deepEqual(waiting?.offered, [...THREE]);
    for (const button of card.buttons) assert.equal(button.value, waiting?.id, button.label);
    for (const alias of THREE)
      assert.ok(card.text.includes(world.project(alias).cwd.replace(world.home, '~')));
    assert.equal(JSON.stringify(card.card).includes(PROMPT), false, 'the card does not repeat the message');
    assert.equal(card.mentionsOwner, false);
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.deepEqual(openedIn(world), []);

    await world.owner.click(card, 'website');
    await world.catchUp();

    // One line stands where the card was, and the task runs as any task does, in that project.
    const record = world.session(task);
    assert.deepEqual([record.project, record.cwd], ['website', world.project('website').cwd]);
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    assert.deepEqual(at(world, task, 1).card, projectChoiceEnded('chosen', 'website'));
    assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts, 'the line took the place of the card');
    assert.deepEqual(at(world, task, 1).buttons, []);
    assert.deepEqual(at(world, task, 2).card, header(world, record));
    assert.equal(at(world, task, -1).text, ANSWER);
    assert.deepEqual(openedIn(world), [world.project('website').cwd], 'one agent, in that directory');
    assert.deepEqual(handed(world, record.id), [PROMPT]);
    assert.equal(receipts(world, task), 1, 'the message has the one receipt it got when it was kept');
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('On a machine with one project it starts there at once, and nobody is asked.', async () => {
    const world = await createWorld();
    world.driver.script(plainAnswer(ANSWER));

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    assert.equal(world.session(task).project, 'scratch');
    assert.deepEqual(at(world, task, 1).card, header(world, world.session(task)), world.transcript(task));
    assert.equal(at(world, task, -1).text, ANSWER);
    assert.deepEqual(openedIn(world), [world.project('scratch').cwd]);
    const asked = world.chat
      .calls('post')
      .filter((call) => JSON.stringify(call.message).includes(ACTIONS.cancelChoice));
    assert.deepEqual(asked, [], 'no card that asks for a project was ever posted');
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('A message that names its project starts there at once, whatever else is registered, and nobody is asked.', async () => {
    const world = await createWorld({ projects: THREE, limits: { maxRunningTurns: 8 } });
    world.driver.script(plainAnswer(ANSWER));

    const typed: [text: string, project: string][] = [
      [`docs: ${PROMPT}`, 'docs'],
      [`[website] ${PROMPT}`, 'website'],
      // The default project is a project like any other when it is named.
      [`scratch: ${PROMPT}`, 'scratch'],
      [`auto: [docs] ${PROMPT}`, 'docs'],
    ];
    for (const [text, project] of typed) {
      const task = await world.owner.dm(text);
      await world.catchUp();
      assert.equal(world.session(task).project, project, world.transcript(task));
      assert.deepEqual(at(world, task, 1).card, header(world, world.session(task)), world.transcript(task));
      assert.deepEqual(cards(world, task), [], text);
    }
    assert.deepEqual(
      openedIn(world),
      typed.map(([, project]) => world.project(project).cwd),
    );
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('An agent this machine does not run is refused before anybody is asked, as for a task that names its project.', async () => {
    const world = await createWorld({ projects: THREE });
    const told = notices.agentUnavailable('codex', ['claude']);

    const unnamed = await world.owner.dm(`codex: ${PROMPT}`);
    const named = await world.owner.dm(`codex: docs: ${PROMPT}`);
    await world.catchUp();

    for (const sent of [unnamed, named]) {
      assert.deepEqual(said(world, sent), [told], world.transcript(sent));
      assert.deepEqual(reactions(world, sent), []);
    }
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(openedIn(world), []);
  });

  it('With files it is told when the card is posted that the files were not read, and not again when the task starts.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const leftOut = notices.attachmentsIgnored();

    const task = await world.owner.dm(PROMPT, { files: 2 });
    await world.catchUp();
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);
    assert.deepEqual(said(world, task), [cardFor(world, task), leftOut], world.transcript(task));
    // Nothing has been handed to an agent at that moment, and the notice does not say that
    // anything was: it says that the files were not read and that the text is what is used.
    assert.deepEqual(openedIn(world), []);
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.equal(
      at(world, task, -1).text,
      '첨부 파일은 아직 지원하지 않아 읽지 않았습니다. 메시지의 글만 사용합니다.',
    );
    assert.doesNotMatch(at(world, task, -1).text, /전달|에이전트/);

    await world.owner.click(asking(world, task), 'docs');
    await world.catchUp();
    assert.equal(times(world, task, leftOut), 1, world.transcript(task));
    assert.deepEqual(handed(world, world.session(task).id), [PROMPT]);
    assert.equal(at(world, task, -1).text, ANSWER);
  });
});

// ----------------------------------------------------------------------------- the status

describe('`!status` on a machine where tasks wait for their project', SUITE, () => {
  it('says how many wait, with one and with two, counts a task that started as a session, and holds no word about waiting once none waits.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    /** The status of this machine with these sessions, and with that many tasks waiting when one does. */
    const status = (sessions: SessionRecord[], waitingForProject?: number): string =>
      statusText({
        machine: world.config.machine.name,
        home: world.home,
        version: '0.0.0-scenario',
        maxRunningTurns: world.limits.maxRunningTurns,
        sessions,
        ...(waitingForProject === undefined ? {} : { waitingForProject }),
      });
    /** What `!status` answers at this moment, typed as a message of its own. */
    const ask = async (): Promise<string> => {
      const asked = await world.owner.dm('!status');
      await world.catchUp();
      assert.deepEqual(outline(world.thread(asked)), ['owner text', 'bridge text'], world.transcript(asked));
      return at(world, asked, -1).text;
    };
    const WAITING = /프로젝트 선택을 기다리는 작업이 (\d+)개 있습니다/;

    // Nothing waits: the status is the one it always was.
    assert.equal(await ask(), status([]));

    const first = await world.owner.dm(PROMPT);
    await world.catchUp();
    const one = await ask();
    assert.equal(one, status([], 1));
    assert.equal(WAITING.exec(one)?.[1], '1');
    assert.equal(one.split('\n').filter((line) => WAITING.test(line)).length, 1, 'in one line');

    const second = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    const two = await ask();
    assert.equal(two, status([], 2));
    assert.equal(WAITING.exec(two)?.[1], '2');
    // Typed in the thread of one of them it is the same status: that of the machine.
    await world.owner.reply(second, '!status');
    await world.catchUp();
    assert.equal(at(world, second, -1).text, two, world.transcript(second));

    // One of them is given its project: it is a session from then on, and one still waits.
    await world.owner.click(asking(world, first), 'docs');
    await world.catchUp();
    assert.equal(at(world, first, -1).text, ANSWER, world.transcript(first));
    assert.equal(await ask(), status([world.session(first)], 1));

    // The other is cancelled: no task waits, and the status holds no word about waiting.
    await world.owner.click(asking(world, second), '취소');
    await world.catchUp();
    const none = await ask();
    assert.equal(none, status([world.session(first)]));
    assert.doesNotMatch(none, WAITING);
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('does not count a task whose time ran out, from the moment it is over.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const status = (waitingForProject: number): string =>
      statusText({
        machine: world.config.machine.name,
        home: world.home,
        version: '0.0.0-scenario',
        maxRunningTurns: world.limits.maxRunningTurns,
        sessions: [],
        waitingForProject,
      });

    // A few seconds before its time is over the task waits, and the status says so.
    await world.advance(overAt(world, task) - world.clock.now() - 5_000);
    const early = await world.owner.dm('!status');
    await world.catchUp();
    assert.equal(at(world, early, -1).text, status(1), world.transcript(early));

    await world.advance(5_000);
    await world.catchUp();
    const late = await world.owner.dm('!status');
    await world.catchUp();
    assert.equal(at(world, late, -1).text, status(0), world.transcript(late));
  });
});

// ----------------------------------------------------------------------------- the card

describe('The card that asks for a project', SUITE, () => {
  it('lists a project that cannot be opened with its reason and without a button, and offers the others.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    // The default project is the one that is gone: no button is the first choice then.
    rmSync(world.project('scratch').cwd, { recursive: true });
    const reason = whyUnusable(world, 'scratch');

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const card = asking(world, task);
    assert.deepEqual(card.card, cardFor(world, task, { scratch: reason }), world.transcript(task));
    assert.deepEqual(labels(card), ['website', 'docs', '취소']);
    assert.ok(card.text.includes(reason), 'the reason stands in place of the directory');
    assert.deepEqual(
      card.buttons.map((button) => button.style),
      [undefined, undefined, undefined],
    );

    await world.owner.click(card, 'docs');
    await world.catchUp();
    assert.deepEqual(openedIn(world), [world.project('docs').cwd]);
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('is not posted when none of the projects can be opened: the thread is told so once, with every project and its reason, and the message gets no receipt.', async () => {
    const world = await createWorld({ projects: ['scratch', 'website'] });
    for (const alias of ['scratch', 'website']) rmSync(world.project(alias).cwd, { recursive: true });

    const task = await world.owner.dm(PROMPT);
    const listed = await world.owner.dm('!projects');
    await world.catchUp();

    const told = noUsableProjectText({
      machine: world.config.machine.name,
      home: world.home,
      defaultAlias: 'scratch',
      projects: ['scratch', 'website'].map((alias) => ({
        alias,
        cwd: '',
        problem: whyUnusable(world, alias),
      })),
    });
    assert.deepEqual(said(world, task), [told], world.transcript(task));
    assert.deepEqual(reactions(world, task), [], 'a task that cannot start gets no receipt');
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(openedIn(world), []);
    // Each project is listed as `!projects` lists it.
    const [projects] = said(world, listed);
    assert.ok(typeof projects === 'string');
    for (const line of told.split('\n').filter((entry) => entry.startsWith('- '))) {
      assert.ok(projects.includes(line), line);
    }
  });

  it('offers as many projects as it has buttons for, says how many more there are, and those are chosen by their alias in front of the message.', async () => {
    const aliases = Array.from({ length: 30 }, (_, index) => `p${String(index + 1).padStart(2, '0')}`);
    const world = await createWorld({ projects: aliases, limits: { maxRunningTurns: 4 } });
    world.driver.script(plainAnswer(ANSWER));

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const card = asking(world, task);
    assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
    assert.equal(card.buttons.length, CARD_LIMITS.buttons);
    assert.deepEqual(labels(card), [...aliases.slice(0, PROJECTS_OFFERED), '취소']);
    assert.equal(
      card.text.split('\n').at(-1),
      '나머지 6개는 메시지 앞에 `[별칭]`을 붙여 고릅니다. 전체 목록은 `!projects`로 봅니다.',
    );
    assert.equal(card.text.includes('`p25`'), false, 'a project without a button is not listed');

    // The last button of a project is the twenty-fourth, and it starts the task there.
    await world.owner.click(card, 'p24');
    await world.catchUp();
    assert.equal(world.session(task).project, 'p24');

    // A project the card has no room for is chosen by its alias, as the card says.
    const beyond = await world.owner.dm(`[p30] ${PROMPT}`);
    await world.catchUp();
    assert.equal(world.session(beyond).project, 'p30');
    assert.deepEqual(cards(world, beyond), []);
    assert.deepEqual(openedIn(world), [world.project('p24').cwd, world.project('p30').cwd]);
  });

  it('that the chat service refuses ends the choice at once: the thread says that the card could not be posted and how the project is named without one, and nothing waits for a click nobody can make.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    world.driver.script(plainAnswer(ANSWER));
    world.chat.failNext('post', new ChatError('rejected', 'the chat service refused the card'));
    const unshowable = projectChoiceEnded('unshowable');

    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the message was kept');
    assert.deepEqual(said(world, task), [unshowable], world.transcript(task));
    assert.deepEqual(world.store.listChoices(), []);
    assert.equal(world.sessions.find(task.thread), undefined);

    // A reply is not sent to a card that is not there, and the time of the choice says nothing later.
    await world.owner.reply(task, 'is anybody there');
    await world.catchUp();
    await world.advance(world.limits.approvalTtlMs);
    await world.catchUp();
    assert.deepEqual(said(world, task), [unshowable, notices.noSession()], world.transcript(task));
    assert.equal(world.mentions(task), 0);
    assert.deepEqual(openedIn(world), []);

    // The owner does what the line says, and the task starts in that project.
    const named = await world.owner.dm(`[docs] ${PROMPT}`);
    await world.catchUp();
    assert.equal(world.session(named).project, 'docs');
    assert.equal(at(world, named, -1).text, ANSWER, world.transcript(named));
    assert.deepEqual(openedIn(world), [world.project('docs').cwd]);
  });
});

// ----------------------------------------------------------------------------- ending a choice

describe('A choice that is not made', SUITE, () => {
  it('The cancel button ends it: one line says that nothing was started, and nothing is.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);

    await world.owner.click(card, '취소');
    await world.catchUp();

    assert.deepEqual(said(world, task), [projectChoiceEnded('cancelled')], world.transcript(task));
    assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts);
    assert.deepEqual(at(world, task, 1).buttons, []);
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.deepEqual(openedIn(world), []);
    assert.deepEqual(world.store.listChoices(), []);

    // A screen that still shows the buttons starts nothing either: the card says that it is over.
    await world.owner.clickStale(card, 'website');
    await world.catchUp();
    assert.deepEqual(said(world, task), [projectChoiceEnded('over')], world.transcript(task));
    assert.deepEqual(openedIn(world), []);
    // And a reply finds no task in the thread.
    await world.owner.reply(task, 'please start it after all');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notices.noSession(), world.transcript(task));
  });

  it('While the card is open a reply is told that nothing has started, `!status` is answered as anywhere, `!mode auto` is told the same as a reply, and `!stop` cancels the choice.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);
    const notStarted = notices.projectNotChosen();

    const reply = await world.owner.reply(task, 'and please sort the receipts as well');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notStarted, world.transcript(task));
    assert.deepEqual(reactions(world, reply), [], 'a reply that is not kept gets no receipt');

    // The status is the one of the machine, as anywhere: nothing runs, and this task waits.
    await world.owner.reply(task, '!status');
    await world.catchUp();
    assert.equal(
      at(world, task, -1).text,
      statusText({
        machine: world.config.machine.name,
        home: world.home,
        version: '0.0.0-scenario',
        maxRunningTurns: world.limits.maxRunningTurns,
        sessions: [],
        waitingForProject: 1,
      }),
      world.transcript(task),
    );

    await world.owner.reply(task, '!mode auto');
    await world.catchUp();
    assert.deepEqual(at(world, task, -1).card, notStarted, world.transcript(task));
    assert.equal(times(world, task, notStarted), 2);

    // Through all of it the card stands as it stood, and the task still waits.
    assert.deepEqual(asking(world, task).card, card.card);
    assert.equal(world.store.listChoices().length, 1);
    assert.deepEqual(openedIn(world), []);

    const stop = await world.owner.reply(task, '!stop');
    await world.catchUp();
    assert.deepEqual(at(world, task, 1).card, projectChoiceEnded('cancelled'), world.transcript(task));
    assert.deepEqual(cards(world, task), []);
    assert.equal(at(world, task, -1).ref?.ts, stop.ref.ts, 'the line on the card is all the stop says');
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(openedIn(world), [], 'nothing of the reply or of the message was handed to an agent');
  });

  it('A stop that is typed anywhere else leaves an open card alone, and stops what runs.', async () => {
    const world = await createWorld({ projects: THREE });
    const agent = answersWhenReleased(ANSWER);
    world.driver.script(agent.script);
    const running = await world.owner.dm(`docs: ${PROMPT}`);
    const task = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    assert.equal(world.session(running).phase, 'running');

    for (const typed of ['!stop', '!stop all']) {
      await world.owner.dm(typed);
      await world.catchUp();
      assert.equal(asking(world, task).buttons.length, 4, world.transcript(task));
      assert.equal(world.store.listChoices().length, 1, typed);
    }
    assert.notEqual(world.session(running).phase, 'running', 'the task that ran was stopped');
  });

  it('An edit that changes what is asked takes the task back, and so does a deletion; a link preview changes nothing.', async () => {
    const world = await createWorld({ projects: THREE, limits: { maxRunningTurns: 4 } });
    world.driver.script(plainAnswer(ANSWER));
    const retracted = projectChoiceEnded('retracted');

    // The chat service adds a preview a moment after the message: the card stays, and works.
    const previewed = await world.owner.dm('please read https://example.invalid/page and sum it up');
    await world.catchUp();
    const card = asking(world, previewed);
    await world.owner.preview(previewed);
    await world.catchUp();
    assert.deepEqual(asking(world, previewed).card, card.card, world.transcript(previewed));
    await world.owner.click(asking(world, previewed), 'docs');
    await world.catchUp();
    assert.equal(world.session(previewed).project, 'docs');
    assert.deepEqual(handed(world, world.session(previewed).id), [previewed.text]);

    // The owner changes the words: the task is not started with the old ones, or at all.
    const edited = await world.owner.dm(PROMPT);
    await world.catchUp();
    await world.owner.edit(edited, `${PROMPT}, and quickly`);
    await world.catchUp();
    assert.deepEqual(said(world, edited), [retracted], world.transcript(edited));
    assert.equal(world.sessions.find(edited.thread), undefined);

    // The owner deletes the message.
    const deleted = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    const gone = asking(world, deleted);
    await world.owner.delete(deleted);
    await world.catchUp();
    assert.deepEqual(world.chat.message(gone.ref as { channel: string; ts: string }).content, {
      kind: 'card',
      card: retracted,
    });
    assert.equal(world.sessions.find(deleted.thread), undefined);

    assert.deepEqual(openedIn(world), [world.project('docs').cwd], 'only the task that was chosen began');
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('When nobody chooses in time the card says that the task was not started and to send it again, and the owner is mentioned once.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);

    // A second before its time the card is open.
    await world.advance(overAt(world, task) - world.clock.now() - 1_000);
    assert.deepEqual(asking(world, task).card, card.card, world.transcript(task));
    assert.equal(world.mentions(task), 0);

    await world.advance(1_000);
    await world.catchUp();
    const line = at(world, task, 1);
    assert.deepEqual(
      line.card,
      withMention(projectChoiceEnded('expired'), IDS.owner),
      world.transcript(task),
    );
    assert.equal(line.ref?.ts, card.ref?.ts);
    assert.deepEqual(line.buttons, []);
    assert.equal(line.mentionsOwner, true);
    assert.equal(world.mentions(task), 1);
    assert.deepEqual(world.store.listChoices(), []);

    // Nothing starts from it afterwards, whatever is clicked on a screen that was not redrawn.
    await world.owner.clickStale(card, 'scratch');
    await world.catchUp();
    assert.deepEqual(openedIn(world), []);
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.equal(world.mentions(task), 1, 'the owner was mentioned once');
  });
});

// ----------------------------------------------------------------------------- who clicks, and how often

describe('A click on the card', SUITE, () => {
  it('of somebody who is not the owner changes nothing, and the owner can still choose.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);

    for (const person of [world.stranger, world.outsider]) {
      await person.click(card, 'website');
      await person.click(card, '취소');
      await world.catchUp();
      assert.deepEqual(asking(world, task).card, card.card, world.transcript(task));
      assert.equal(world.store.listChoices().length, 1, person.name);
      assert.deepEqual(openedIn(world), [], person.name);
    }

    await world.owner.click(card, 'website');
    await world.catchUp();
    assert.deepEqual(openedIn(world), [world.project('website').cwd]);
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
  });

  it('that is delivered twice starts the task once.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const clicked = await world.owner.click(asking(world, task), 'docs');
    await world.redeliver(clicked);
    await world.redeliver(clicked);
    await world.catchUp();

    assert.deepEqual(openedIn(world), [world.project('docs').cwd]);
    assert.equal(world.sessions.list().length, 1);
    assert.deepEqual(handed(world, world.session(task).id), [PROMPT]);
    assert.deepEqual(at(world, task, 1).card, projectChoiceEnded('chosen', 'docs'), world.transcript(task));
    assert.equal(times(world, task, header(world, world.session(task))), 1);
  });

  it('a second time, before the line of the first has replaced the card, leaves the card saying where the task started, and starts nothing more.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);
    const started = projectChoiceEnded('chosen', 'website');

    // The first tap starts the task. The line that replaces the card is still on its way.
    await world.owner.click(card, 'website');
    assert.equal(world.session(task).project, 'website');
    assert.equal(asking(world, task).buttons.length, 4, 'the card still shows its buttons');
    // The owner taps again: the same button, another project, and the button that cancels.
    await world.owner.click(asking(world, task), 'website');
    await world.owner.click(asking(world, task), 'docs');
    await world.owner.click(asking(world, task), '취소');
    await world.catchUp();

    const line = at(world, task, 1);
    assert.deepEqual(line.card, started, world.transcript(task));
    assert.equal(line.ref?.ts, card.ref?.ts, 'the line stands where the card stood');
    assert.deepEqual(line.buttons, []);
    // The card never read as a choice that is over, nor as one that was cancelled: after the
    // card that asked, every state of that message is the line of the task that began.
    const [asked, ...later] = world.chat.message(card.ref as { channel: string; ts: string }).versions;
    assert.deepEqual(asked, { kind: 'card', card: card.card });
    assert.ok(later.length > 0, 'the card was replaced');
    for (const version of later) assert.deepEqual(version, { kind: 'card', card: started });

    // One task, in the project of the first tap, as when the card is tapped once.
    assert.equal(world.sessions.list().length, 1);
    assert.deepEqual(openedIn(world), [world.project('website').cwd]);
    assert.deepEqual(handed(world, world.session(task).id), [PROMPT]);
    assert.equal(times(world, task, header(world, world.session(task))), 1);
    assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
    assert.equal(receipts(world, task), 1);
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('answers the card it is on: of two cards that are open, each starts its own task, in whatever order they are clicked.', async () => {
    const world = await createWorld({ projects: THREE, limits: { maxRunningTurns: 4 } });
    world.driver.script(plainAnswer((message) => `Done as it was asked: ${message.text}`));
    const first = await world.owner.dm(PROMPT);
    const second = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    assert.equal(world.store.listChoices().length, 2);
    assert.notEqual(asking(world, first).buttons[0]?.value, asking(world, second).buttons[0]?.value);

    // The second card first.
    await world.owner.click(asking(world, second), 'docs');
    await world.catchUp();
    assert.equal(world.session(second).project, 'docs');
    assert.equal(asking(world, first).buttons.length, 4, 'the other card is still open');
    await world.owner.click(asking(world, first), 'website');
    await world.catchUp();

    assert.equal(world.session(first).project, 'website');
    assert.deepEqual(handed(world, world.session(first).id), [first.text]);
    assert.deepEqual(handed(world, world.session(second).id), [second.text]);
    assert.equal(at(world, first, -1).text, `Done as it was asked: ${first.text}`);
    assert.equal(at(world, second, -1).text, `Done as it was asked: ${second.text}`);
    assert.deepEqual(openedIn(world), [world.project('docs').cwd, world.project('website').cwd]);
  });

  it('on a project that cannot be opened any more is told why, and the card stays open for another one.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);

    // The directory goes away between the card and the click.
    rmSync(world.project('website').cwd, { recursive: true });
    await world.owner.click(card, 'website');
    await world.catchUp();

    assert.deepEqual(
      at(world, task, -1).card,
      notices.projectUnavailable('website', whyUnusable(world, 'website')),
      world.transcript(task),
    );
    assert.deepEqual(asking(world, task).card, card.card, 'the card stands as it stood');
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.deepEqual(openedIn(world), []);

    await world.owner.click(asking(world, task), 'docs');
    await world.catchUp();
    assert.deepEqual(at(world, task, 1).card, projectChoiceEnded('chosen', 'docs'), world.transcript(task));
    assert.deepEqual(openedIn(world), [world.project('docs').cwd]);
    assert.equal(at(world, task, -1).text, ANSWER);
    assert.equal(receipts(world, task), 1);
  });

  it('starts a task that asked for automatic mode in that mode, in the project that was chosen.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(`auto: ${PROMPT}`);
    await world.catchUp();
    assert.deepEqual(said(world, task), [cardFor(world, task)], 'nothing is said about the mode yet');

    await world.owner.click(asking(world, task), 'website');
    await world.catchUp();

    const record = world.session(task);
    assert.deepEqual([record.mode, record.project], ['auto', 'website']);
    assert.deepEqual(at(world, task, 2).card, header(world, record), world.transcript(task));
    assert.equal(world.driver.opened[0]?.mode, 'auto');
    assert.deepEqual(handed(world, record.id), [PROMPT]);
  });

  it('on a day whose token cap is used up keeps the task as any task is kept on such a day: it waits, and has its one receipt.', async () => {
    const world = await createWorld({ projects: THREE, limits: { dailyTokenCap: 100 } });
    world.driver.script(plainAnswer(ANSWER, { inputTokens: 80, outputTokens: 40 }));
    // The first turn of the day uses up more than the day has.
    const earlier = await world.owner.dm(`docs: ${PROMPT}`);
    await world.catchUp();
    assert.equal(at(world, earlier, -1).text, ANSWER, world.transcript(earlier));

    const task = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    assert.deepEqual(said(world, task), [cardFor(world, task)], "the cap is not the card's to judge");

    await world.owner.click(asking(world, task), 'website');
    await world.catchUp();

    const record = world.session(task);
    assert.equal(record.project, 'website');
    assert.deepEqual(
      at(world, task, 1).card,
      projectChoiceEnded('chosen', 'website'),
      world.transcript(task),
    );
    assert.deepEqual(
      at(world, task, -1).card,
      notices.dailyCapReached(120, 100, { sessionId: record.id, undelivered: 1 }),
      world.transcript(task),
    );
    assert.deepEqual(
      record.waiting.map((message) => message.text),
      [task.text],
    );
    assert.equal(world.driver.opened.length, 1, 'no agent is started for it today');
    assert.equal(receipts(world, task), 1);
  });
});

// ----------------------------------------------------------------------------- a sandbox that does not work

describe('On a machine whose sandbox does not work', SUITE, () => {
  it('a task that asks for automatic mode and names no project is told that no project can be used, each with the reason, and nobody is asked.', async () => {
    const world = await createWorld({ projects: ['scratch', 'website'], autoAvailable: false });
    world.expectLogError('the sandbox does not work on this machine; no agent will be started');

    const task = await world.owner.dm(`auto: ${PROMPT}`);
    await world.catchUp();

    assert.deepEqual(
      said(world, task),
      [
        noUsableProjectText({
          machine: world.config.machine.name,
          home: world.home,
          defaultAlias: 'scratch',
          projects: ['scratch', 'website'].map((alias) => ({ alias, cwd: '', problem: NO_SANDBOX })),
        }),
      ],
      world.transcript(task),
    );
    assert.deepEqual(reactions(world, task), []);
    assert.deepEqual(cards(world, task), []);
    assert.deepEqual(world.store.listChoices(), []);
    assert.deepEqual(openedIn(world), []);
  });
});

// ----------------------------------------------------------------------------- restarts

describe('A card that outlives the bridge that posted it', SUITE, () => {
  it('works as before after a restart, in order or after a crash: the click starts the task, once.', async () => {
    const world = await createWorld({ projects: THREE, limits: { maxRunningTurns: 4 } });
    world.driver.script(plainAnswer(ANSWER));
    const stopped = await world.owner.dm(PROMPT);
    const crashed = await world.owner.dm('please sort the letters of last week');
    await world.catchUp();
    const cardsBefore = [asking(world, stopped).card, asking(world, crashed).card];

    await world.stop();
    await world.start();
    await world.catchUp();
    assert.deepEqual([asking(world, stopped).card, asking(world, crashed).card], cardsBefore);
    await world.owner.click(asking(world, stopped), 'website');
    await world.catchUp();
    assert.equal(world.session(stopped).project, 'website');
    assert.equal(at(world, stopped, -1).text, ANSWER, world.transcript(stopped));

    await world.crash();
    await world.start();
    await world.catchUp();
    assert.deepEqual(asking(world, crashed).card, cardsBefore[1], 'no card was posted a second time');
    await world.owner.click(asking(world, crashed), 'docs');
    await world.catchUp();
    assert.equal(world.session(crashed).project, 'docs');
    assert.equal(at(world, crashed, -1).text, ANSWER, world.transcript(crashed));

    for (const task of [stopped, crashed]) {
      assert.equal(receipts(world, task), 1, 'one receipt, from the run that kept the task');
      assert.deepEqual(handed(world, world.session(task).id), [task.text]);
    }
    assert.deepEqual(openedIn(world), [world.project('website').cwd, world.project('docs').cwd]);
    assert.deepEqual(world.store.listChoices(), []);
  });

  it('is posted once by the next start when the bridge died after the receipt and before the card had left.', async () => {
    const world = await createWorld({ projects: THREE });
    world.driver.script(plainAnswer(ANSWER));
    // The chat service is not reachable for a moment: the card stays behind.
    world.chat.failNext('post', new ChatError('unavailable', 'the chat service did not answer'));
    const task = await world.owner.dm(PROMPT);
    assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the message is kept');
    assert.deepEqual(outline(world.thread(task)), ['owner text'], world.transcript(task));
    assert.equal(world.store.listChoices().length, 1);

    await world.crash();
    await world.start();
    await world.catchUp();

    const card = asking(world, task);
    assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
    assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card'], 'the card is there once');
    assert.equal(receipts(world, task), 1);

    // Its buttons work, and the line takes the place of the card that was clicked.
    await world.owner.click(card, 'website');
    await world.catchUp();
    assert.deepEqual(
      at(world, task, 1).card,
      projectChoiceEnded('chosen', 'website'),
      world.transcript(task),
    );
    assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts);
    assert.deepEqual(openedIn(world), [world.project('website').cwd]);
    assert.equal(at(world, task, -1).text, ANSWER);
  });

  it('that the next start posted keeps its buttons when its time is over: the thread is told so below it, and a click on it is told that the choice is over.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    world.driver.script(plainAnswer(ANSWER));
    world.chat.failNext('post', new ChatError('unavailable', 'the chat service did not answer'));
    const task = await world.owner.dm(PROMPT);
    await world.crash();
    await world.start();
    await world.catchUp();
    const card = asking(world, task);
    const expired = withMention(projectChoiceEnded('expired'), IDS.owner);

    // No run learned where the card stands: the line is a message of its own.
    await world.advance(overAt(world, task) - world.clock.now());
    await world.catchUp();
    assert.deepEqual(said(world, task), [card.card, expired], world.transcript(task));
    assert.equal(world.mentions(task), 1);
    assert.deepEqual(world.store.listChoices(), []);

    await world.owner.click(card, 'website');
    await world.catchUp();
    assert.deepEqual(said(world, task), [projectChoiceEnded('over'), expired], world.transcript(task));
    assert.equal(world.sessions.find(task.thread), undefined);
    assert.deepEqual(openedIn(world), []);
  });

  it('is told that nobody chose in time by the next start, once, when its time ran out while the bridge was down.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);
    const expired = withMention(projectChoiceEnded('expired'), IDS.owner);

    await world.crash();
    await world.advance(world.limits.approvalTtlMs);
    await world.start();
    await world.catchUp();

    assert.deepEqual(at(world, task, 1).card, expired, world.transcript(task));
    assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts);
    assert.equal(world.mentions(task), 1);
    assert.deepEqual(world.store.listChoices(), []);

    // The start after that one has nothing to say about it.
    await world.stop();
    await world.start();
    await world.catchUp();
    assert.deepEqual(said(world, task), [expired], world.transcript(task));
    assert.equal(world.mentions(task), 1);
    assert.deepEqual(openedIn(world), []);
  });

  it('is waited for again by the next start for what is left of its time, not for a whole lifetime more.', async () => {
    const world = await createWorld({ projects: THREE, limits: { approvalTtlSec: 120 } });
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const over = overAt(world, task);

    await world.advance(60_000);
    await world.stop();
    await world.start();
    await world.catchUp();
    assert.equal(asking(world, task).buttons.length, 4, world.transcript(task));

    await world.advance(over - world.clock.now() - 1_000);
    assert.equal(cards(world, task).length, 1, 'a second before its time');
    await world.advance(1_000);
    await world.catchUp();
    assert.deepEqual(
      at(world, task, 1).card,
      withMention(projectChoiceEnded('expired'), IDS.owner),
      world.transcript(task),
    );
  });

  it('has its line also when the bridge goes away before the line could leave.', async () => {
    const world = await createWorld({ projects: THREE });
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);

    // The owner cancels, and the chat service is not reachable when the line is to replace the card.
    world.chat.failNext('update', new ChatError('unavailable', 'the chat service did not answer'));
    await world.owner.click(card, '취소');
    assert.equal(asking(world, task).buttons.length, 4, 'the card still shows its buttons');
    assert.deepEqual(world.store.listChoices(), [], 'and the choice is over');
    await world.crash();

    await world.start();
    await world.catchUp();
    assert.deepEqual(said(world, task), [projectChoiceEnded('cancelled')], world.transcript(task));
    assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts);
    assert.deepEqual(openedIn(world), []);
  });
});
