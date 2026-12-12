/**
 * Scenarios of a machine of both chat services: what its owner experiences when one daemon
 * serves Slack and Discord.
 *
 * Every scenario plays the owner and the agent against the whole runtime of such a machine
 * (`createWorldOfBoth` of `harness.ts`): one runner, one store, one agent driver and one clock,
 * and for each chat service its own fake chat, its own people and the real conversions of its
 * adapter. What a card or a text has to be is asked of the builders of the chat profile of the
 * chat service it stands on (`side.renderer`).
 *
 * What holds throughout, and is looked at where a scenario ends: a task belongs to the chat
 * service it was started on, and is answered there, in that chat service's markup, with that
 * chat service's owner as the one who is mentioned. The machine is one: its slots, its tokens
 * of a day and the commands about the whole machine (`!status`, `!stop` outside a thread,
 * `!stop all`) are shared by both. A scenario that runs in both directions is written once and
 * run with each chat service in each part.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { OWNER_DM_KEY, RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { ACTIONS } from '../../src/core/renderer.ts';
import type { Card, Mode, PermissionRequest } from '../../src/core/types.ts';
import { weightedTokens } from '../../src/core/usage.ts';
import { ANNOUNCE_EVERY_MS, ANNOUNCED_KEY } from '../../src/runtime.ts';
import { eachSend, endTurn, type Script, type ScriptedSession, type Usage } from '../fakes/fake-driver.ts';
import {
  type ChatSide,
  createWorldOfBoth,
  editRequest,
  endScenario,
  type Place,
  type Seen,
  type Sent,
  type WorldOfBoth,
  type WorldOfBothOptions,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 30_000 };

/** What a turn of the agent reports that it used, unless the scenario says otherwise. */
const USED: Usage = { inputTokens: 100, outputTokens: 20 };

/**
 * Long enough for the latest state of every activity message to be shown: an edit of one waits
 * at most a few seconds for its turn, and `catchUp` does not wait for it.
 */
const ACTIVITY_SHOWN_MS = 10_000;

const NOTES = 'scratch: please bring the notes of this project up to date';
const PAGES = 'site: please check the pages of this site for dead links';
const RECEIPTS = 'scratch: please sort the receipts of this month by their date';
const FOLLOW_UP = 'and please keep the oldest entries of it where they are';

afterEach(endScenario);

// ----------------------------------------------------------------------------- the two chat services

const SERVICES = ['slack', 'discord'] as const;
type Service = (typeof SERVICES)[number];

/** The name each chat service is shown by to its owner. */
const SHOWN: Readonly<Record<Service, string>> = { slack: 'Slack', discord: 'Discord' };

/** The other chat service of the machine. */
const otherThan = (name: Service): Service => (name === 'slack' ? 'discord' : 'slack');

/** The two orders a scenario in both directions runs in: which chat service comes first. */
const ORDERS: readonly (readonly [first: Service, second: Service])[] = [
  ['slack', 'discord'],
  ['discord', 'slack'],
];

function sideOf(world: WorldOfBoth, name: Service): ChatSide {
  return name === 'slack' ? world.slack : world.discord;
}

/** A machine of both with two projects, so that a task names the one it runs in. */
function machineOfBoth(options: WorldOfBothOptions = {}): Promise<WorldOfBoth> {
  return createWorldOfBoth({ projects: ['scratch', 'site'], ...options });
}

// ----------------------------------------------------------------------------- what the owner sees

/** Who posted each message of a thread and what kind it is, in order. */
function outline(seen: readonly Seen[]): string[] {
  return seen.map((each) => `${each.by} ${each.kind}`);
}

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: WorldOfBoth, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/** What the bridge said in a thread, in order: its cards and its texts. */
function said(world: WorldOfBoth, place: Place): Seen[] {
  return world.thread(place).filter((seen) => seen.by === 'bridge');
}

/** The cards the bridge shows in a thread now, in order. */
function cards(world: WorldOfBoth, place: Place): (Card | undefined)[] {
  return said(world, place).map((seen) => seen.card);
}

function actionIds(seen: Seen | undefined): string[] {
  return (seen?.buttons ?? []).map((button) => button.actionId);
}

/** The header of a task, as the chat profile of its chat service draws it. */
function headerCard(world: WorldOfBoth, on: ChatSide, task: Place, alias: string, mode: Mode = 'ask'): Card {
  return on.renderer.controlCard({
    sessionId: world.session(task).id,
    agent: 'claude',
    machine: world.config.machine.name,
    cwd: world.project(alias).cwd,
    project: alias,
    home: world.home,
    mode,
    autoAvailable: true,
  });
}

/** The activity message of a task that waits for a slot: its place in the queue. */
function waitingCard(world: WorldOfBoth, on: ChatSide, task: Place, position: number): Card {
  return on.renderer.activityCard({
    sessionId: world.session(task).id,
    mode: 'ask',
    phase: 'queued',
    steps: [],
    elapsedMs: 0,
    queuedPosition: position,
  });
}

/** The lines of a status that begin an entry: its number, its phase, its agent, its place, its mode. */
function entries(status: Seen | undefined): string[] {
  return (status?.text ?? '').split('\n').filter((line) => /^\d+\. /.test(line));
}

/** The conversation a call of the bridge names. */
const conversationOf = (call: ReturnType<ChatSide['chat']['calls']>[number]): string =>
  'to' in call ? call.to.channel : call.ref.channel;

/**
 * The conversations in which a chat service took something from the bridge, each once. A call
 * the chat service refused before it was sent took nothing anywhere.
 */
function conversations(on: ChatSide): string[] {
  const taken = on.chat.calls().filter((call) => call.error === undefined || call.answerLost);
  return [...new Set(taken.map(conversationOf))];
}

/**
 * What every scenario of two chat services holds at its end: each chat was sent only what
 * belongs in its own conversations, and never the id of the owner of the other.
 */
function assertApart(world: WorldOfBoth): void {
  const { slack, discord } = world;
  const machineChannel = discord.owner.dmChannel;
  assert.deepEqual(
    conversations(discord).filter((channel) => channel !== machineChannel),
    [],
    'Discord was sent something outside the machine channel',
  );
  assert.equal(conversations(slack).includes(machineChannel), false, 'Slack was sent a place of Discord');
  assert.equal(JSON.stringify(slack.chat.calls()).includes(discord.owner.userId), false);
  assert.equal(JSON.stringify(discord.chat.calls()).includes(slack.owner.userId), false);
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
   * `usage` is what the turn reports as it ends.
   */
  finish(usage?: Usage, only?: string): void;
  /** How many turns are working. */
  working(): number;
};

/**
 * An agent whose every turn works until the scenario lets it finish. A turn the bridge
 * interrupts meanwhile ends as interrupted.
 */
function worker(): Worker {
  const turns = new Map<string, { finish(usage: Usage): void }>();
  const script = eachSend(async (session, message) => {
    const id = session.spec.sessionId;
    session.emit({ type: 'turn_start' });
    let finish: (usage: Usage) => void = () => {};
    const finished = new Promise<Usage>((resolve) => {
      finish = resolve;
    });
    const turn = { finish };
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
    working: () => turns.size,
  };
}

/**
 * A script whose every turn asks for `request` and waits for the answer; a turn the bridge
 * interrupts while it waits ends as interrupted.
 */
function asks(request: (session: ScriptedSession) => PermissionRequest): Script {
  return eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    const decision = await session.decide(request(session));
    if (decision === 'interrupted' || decision === 'withdrawn') {
      endTurn(session, 'interrupted', USED);
      return;
    }
    session.emit({ type: 'text', text: decision.allow ? 'The line was written.' : 'Nothing was written.' });
    endTurn(session, 'completed', USED);
  });
}

/** The agent that was opened last for the task of a thread. */
function agentOf(world: WorldOfBoth, task: Place): ScriptedSession {
  return world.driver.session(world.session(task).id);
}

/** The session ids of every open the driver was asked for, oldest first. */
function opens(world: WorldOfBoth): string[] {
  return world.driver.opened.map((spec) => spec.sessionId);
}

/** Whether the agent of a task was told to stop: interrupted, or closed. */
function wasStopped(world: WorldOfBoth, task: Place): boolean {
  return agentOf(world, task).calls.some((call) => call.method === 'interrupt');
}

// ----------------------------------------------------------------------------- a task on each chat service

describe('A task on each chat service of one machine', SUITE, () => {
  it('With a slot for each, a task of Slack and a task of Discord run at once, and each is answered on its own chat service, in its markup, by an agent that was told how that chat service shows text.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);

    const here = await slack.owner.dm(NOTES);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    assert.deepEqual([world.session(here).phase, world.session(there).phase], ['running', 'running']);
    assert.equal(agent.working(), 2, 'both turns are in progress at once');

    agent.finish();
    await world.catchUp();

    for (const [on, task, alias, prompt] of [
      [slack, here, 'scratch', NOTES],
      [discord, there, 'site', PAGES],
    ] as const) {
      const where = `${on.name}:\n${world.transcript(task)}`;
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        where,
      );
      assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI], where);
      assert.deepEqual(at(world, task, 1).card, headerCard(world, on, task, alias), where);
      assert.equal(at(world, task, -1).text, answerTo(prompt.replace(/^\w+: /, '')), where);
      assert.equal(world.mentions(task), 0, where);
      // The agent of a task is told how the chat service of that task shows text, and not the other's.
      const { instructions } = agentOf(world, task).spec;
      assert.ok(instructions.includes(on.renderer.profile.formattingRule), where);
      assert.equal(
        instructions.includes(sideOf(world, otherThan(on.name)).renderer.profile.formattingRule),
        false,
        where,
      );
    }
    // The two chat profiles write the same header differently: each thread has its own.
    assert.notDeepEqual(
      headerCard(world, slack, there, 'site'),
      headerCard(world, discord, there, 'site'),
      'the two chat profiles do not write a header alike',
    );
    assertApart(world);
  });

  for (const [first, second] of ORDERS) {
    it(`With one slot for the machine, a task of ${SHOWN[second]} waits behind a task of ${SHOWN[first]}: its card shows its place in the queue on its own chat service, and it starts by itself when the first is over.`, async () => {
      const world = await machineOfBoth({ limits: { maxRunningTurns: 1 } });
      const ahead = sideOf(world, first);
      const behind = sideOf(world, second);
      const agent = worker();
      world.driver.script(agent.script);

      const running = await ahead.owner.dm(NOTES);
      await world.catchUp();
      const waiting = await behind.owner.dm(PAGES);
      await world.catchUp();

      // Accepted on its own chat service: the receipt, the header, and its place in the queue of the machine.
      assert.deepEqual(
        [world.session(running).phase, world.session(waiting).phase],
        ['running', 'queued'],
        world.transcript(waiting),
      );
      assert.deepEqual(at(world, waiting, 0).reactions, [RECEIPT_EMOJI]);
      assert.deepEqual(
        cards(world, waiting),
        [headerCard(world, behind, waiting, 'site'), waitingCard(world, behind, waiting, 1)],
        world.transcript(waiting),
      );
      assert.deepEqual(opens(world), [world.session(running).id], 'no agent is opened for a task that waits');
      const before = ahead.chat.calls().length;

      // The turn of the first task is over: its agent makes room, and the task that waits starts.
      agent.finish();
      await world.catchUp();
      assert.equal(
        at(world, running, -1).text,
        answerTo(NOTES.replace(/^\w+: /, '')),
        world.transcript(running),
      );
      assert.equal(world.session(waiting).phase, 'running');
      assert.deepEqual(opens(world), [world.session(running).id, world.session(waiting).id]);

      agent.finish();
      await world.catchUp();
      assert.equal(
        at(world, waiting, -1).text,
        answerTo(PAGES.replace(/^\w+: /, '')),
        world.transcript(waiting),
      );
      // The thread of the first task heard of its own turn and of nothing else.
      assert.deepEqual(
        outline(world.thread(running)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(running),
      );
      assert.ok(ahead.chat.calls().length > before);
      assert.equal(
        world.mentions(running) + world.mentions(waiting),
        0,
        'a wait in the queue notifies nobody',
      );
      assertApart(world);
    });
  }

  it('Three tasks on two chat services start in the order they came, whichever chat service each was written on, and a task that waits is shown its place as it moves up.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 1 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);

    const first = await slack.owner.dm(NOTES);
    await world.catchUp();
    const second = await discord.owner.dm(PAGES);
    await world.catchUp();
    const third = await slack.owner.dm(RECEIPTS);
    await world.catchUp();
    assert.deepEqual(
      [first, second, third].map((task) => world.session(task).phase),
      ['running', 'queued', 'queued'],
    );
    assert.deepEqual(at(world, second, -1).card, waitingCard(world, discord, second, 1));
    assert.deepEqual(at(world, third, -1).card, waitingCard(world, slack, third, 2));

    // The task of Discord is next, although the one behind it stands on the chat service of the first.
    agent.finish();
    await world.catchUp();
    await world.advance(ACTIVITY_SHOWN_MS);
    assert.deepEqual(
      [first, second, third].map((task) => world.session(task).phase),
      ['dormant', 'running', 'queued'],
    );
    assert.deepEqual(at(world, third, -1).card, waitingCard(world, slack, third, 1), world.transcript(third));

    agent.finish();
    await world.catchUp();
    assert.equal(world.session(third).phase, 'running');
    agent.finish();
    await world.catchUp();
    assert.deepEqual(
      opens(world),
      [first, second, third].map((task) => world.session(task).id),
    );
    assert.equal(
      at(world, third, -1).text,
      answerTo(RECEIPTS.replace(/^\w+: /, '')),
      world.transcript(third),
    );
    assertApart(world);
  });
});

// ----------------------------------------------------------------------------- !status

describe('The status of a machine of both chat services', SUITE, () => {
  for (const [asked, elsewhere] of ORDERS) {
    it(`"!status" on ${SHOWN[asked]} lists the tasks of ${SHOWN[asked]} first and those of ${SHOWN[elsewhere]} behind them, each of those with the name of its chat service and without a link, and counts all of them by phase.`, async () => {
      const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
      const on = sideOf(world, asked);
      const off = sideOf(world, elsewhere);
      const agent = worker();
      world.driver.script(agent.script);

      // A task of each at work, one of each that waits for a slot, and one of each that waits for its project.
      const mine = await on.owner.dm(NOTES);
      const theirs = await off.owner.dm(PAGES);
      const queuedMine = await on.owner.dm(RECEIPTS);
      const queuedTheirs = await off.owner.dm('site: please count the words of every page');
      await on.owner.dm('please look at the notes, wherever they are kept');
      await off.owner.dm('please look at the pages, wherever they are kept');
      await world.catchUp();
      assert.deepEqual(
        [mine, theirs, queuedMine, queuedTheirs].map((task) => world.session(task).phase),
        ['running', 'running', 'queued', 'queued'],
      );
      assert.equal(world.store.listChoices().length, 2);

      const command = await on.owner.dm('!status');
      await world.catchUp();
      const status = at(world, command, -1);
      const own = world.sessions.list().filter((record) => record.thread.channel === mine.ref.channel);
      const others = world.sessions.list().filter((record) => record.thread.channel === theirs.ref.channel);
      assert.equal(own.length + others.length, 4);
      assert.equal(
        status.text,
        on.renderer.statusText({
          machine: world.config.machine.name,
          home: world.home,
          version: '0.0.0-scenario',
          maxRunningTurns: 2,
          sessions: [...own, ...others.map((record) => ({ ...record, service: SHOWN[elsewhere] }))],
          waitingForProject: 2,
        }),
        world.transcript(command),
      );

      // As the owner reads it: two entries of this chat service, then two that name the other.
      const listed = entries(status);
      const named = on.renderer.profile.markdown.code(SHOWN[elsewhere]);
      assert.equal(listed.length, 4, status.text);
      assert.deepEqual(
        listed.map((entry) => entry.endsWith(` · ${named}`)),
        [false, false, true, true],
        status.text,
      );
      assert.equal(
        listed.some((entry) => entry.includes(SHOWN[asked])),
        false,
        status.text,
      );
      assert.match(status.text.split('\n')[0] ?? '', /동시 실행 한도 2 · 실행 중 2 · 대기 중 2$/);
      assert.ok(
        status.text.endsWith(
          '프로젝트 선택을 기다리는 작업이 2개 있습니다. 각 작업의 카드에서 프로젝트를 고르면 시작합니다.',
        ),
      );
      assert.doesNotMatch(status.text, /https?:|\]\(|<#|<https/, 'no entry carries a link');

      // The answer stands where the command was typed, and a question stops nothing.
      assert.deepEqual(outline(world.thread(command)), ['owner text', 'bridge text']);
      assert.deepEqual(
        [mine, theirs, queuedMine, queuedTheirs].map((task) => world.session(task).phase),
        ['running', 'running', 'queued', 'queued'],
      );
      assertApart(world);
    });
  }

  it('With thirty tasks on the machine, the status on Discord fits one message of 2,000 characters: the tasks of Discord stand first, the rest are counted, and the head counts all thirty; on Slack twenty are listed.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 1 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);

    // Twelve tasks of Discord and eighteen of Slack, written in turns: one runs, the others wait.
    const ofDiscord: Sent[] = [];
    const ofSlack: Sent[] = [];
    for (let index = 0; index < 18; index += 1) {
      if (index < 12)
        ofDiscord.push(await discord.owner.dm(`site: please check page number ${index + 1} of the site`));
      ofSlack.push(await slack.owner.dm(`scratch: please file note number ${index + 1} of the project`));
    }
    await world.catchUp();
    assert.equal(world.sessions.list().length, 30);

    const there = await discord.owner.dm('!status');
    const here = await slack.owner.dm('!status');
    await world.catchUp();

    const onDiscord = at(world, there, -1);
    const limit = discord.renderer.profile.limits.markdownLength;
    assert.equal(limit, 2000);
    assert.ok(onDiscord.text.length <= limit, `${onDiscord.text.length} characters`);
    const listed = entries(onDiscord);
    assert.equal(listed.length, 16, `${listed.length} entries are listed`);
    // The entries are the tasks of Discord, in the order of the runner: none of Slack stands in front of one.
    const fromSlack = listed.filter((entry) => entry.endsWith(' · `Slack`')).length;
    assert.deepEqual(
      listed.map((entry) => entry.endsWith(' · `Slack`')),
      listed.map((_, index) => index >= listed.length - fromSlack),
      onDiscord.text,
    );
    assert.equal(listed.length - fromSlack, Math.min(12, listed.length), 'the tasks of Discord come first');
    assert.ok(onDiscord.text.includes(`\n… 외 ${30 - listed.length}개 세션`), onDiscord.text.slice(-80));
    assert.match(
      onDiscord.text.split('\n')[0] ?? '',
      /실행 중 1 · 대기 중 29$/,
      'the head counts every task',
    );
    assert.ok(limit - onDiscord.text.length < 200, 'as many as fit are listed');

    const onSlack = at(world, here, -1);
    const slackEntries = entries(onSlack);
    assert.equal(slackEntries.length, 20, onSlack.text);
    assert.deepEqual(
      slackEntries.map((entry) => entry.endsWith(' · `Discord`')),
      slackEntries.map((_, index) => index >= 18),
      'eighteen of Slack, then the first two of Discord',
    );
    assert.ok(onSlack.text.includes('\n… 외 10개 세션'));
    assert.match(onSlack.text.split('\n')[0] ?? '', /실행 중 1 · 대기 중 29$/);
    assertApart(world);
  });
});

// ----------------------------------------------------------------------------- !stop

describe('A stop of the tasks of a machine of both chat services', SUITE, () => {
  /** What the agent of these scenarios asks to write: a line in the notes of the default project. */
  const writes = (world: WorldOfBoth): PermissionRequest => editRequest(world.files.inside);

  for (const [typedOn, elsewhere] of ORDERS) {
    it(`"!stop all" typed on ${SHOWN[typedOn]} stops the tasks of both chat services: it is answered where it was typed, and each task says so in its own thread, on its own chat service and in its chat profile, with its own owner as the only one who is mentioned there.`, async () => {
      const world = await machineOfBoth({ limits: { maxRunningTurns: 4 } });
      const on = sideOf(world, typedOn);
      const off = sideOf(world, elsewhere);
      const agent = worker();
      const asking = asks(() => writes(world));

      // On each chat service: a task at work, and a task that waits for the owner to approve a request.
      world.driver.scriptNext(agent.script);
      const mine = await on.owner.dm(NOTES);
      world.driver.scriptNext(agent.script);
      const theirs = await off.owner.dm(PAGES);
      world.driver.scriptNext(asking);
      const askingMine = await on.owner.dm(RECEIPTS);
      world.driver.scriptNext(asking);
      const askingTheirs = await off.owner.dm('scratch: please add a line to the notes of this project');
      await world.catchUp();
      const tasks = [mine, theirs, askingMine, askingTheirs];
      assert.deepEqual(
        tasks.map((task) => world.session(task).phase),
        ['running', 'running', 'waiting_approval', 'waiting_approval'],
      );
      // The card of each request mentions the owner of the chat service it stands on.
      assert.deepEqual([world.mentions(askingMine), world.mentions(askingTheirs)], [1, 1]);

      const command = await on.owner.dm('!stop all');
      await world.catchUp();

      assert.deepEqual(cards(world, command), [on.renderer.notices.stoppedAll(4)], world.transcript(command));
      for (const [side, task] of [
        [on, mine],
        [off, theirs],
        [on, askingMine],
        [off, askingTheirs],
      ] as const) {
        const where = `${side.name}:\n${world.transcript(task)}`;
        const { id } = world.session(task);
        assert.deepEqual(at(world, task, -1).card, side.renderer.stoppedCard('owner', id), where);
        assert.deepEqual(actionIds(at(world, task, -1)), [ACTIONS.resume, ACTIONS.startFresh], where);
        assert.equal(at(world, task, -1).mentionsOwner, false, 'the owner asked for it, and is not notified');
        assert.equal(wasStopped(world, task), true, where);
        assert.notEqual(world.session(task).phase, 'running', where);
        assert.notEqual(world.session(task).phase, 'waiting_approval', where);
      }
      // The request of each waiting task is over, and its card says so in the words of its chat profile.
      for (const [side, task] of [
        [on, askingMine],
        [off, askingTheirs],
      ] as const) {
        const [approval] = world.store
          .listApprovals()
          .filter((each) => each.sessionId === world.session(task).id);
        assert.equal(approval?.state, 'cancelled', world.transcript(task));
        assert.ok(
          cards(world, task).some(
            (card) =>
              JSON.stringify(card) ===
              JSON.stringify(side.renderer.approvalResolved('cancelled', approval.summary)),
          ),
          world.transcript(task),
        );
        assert.equal(
          world.mentions(task),
          1,
          'only the request itself notified the owner of its chat service',
        );
      }
      // The answer to the command stands on the chat service it was typed on, and nowhere else.
      assert.equal(
        off.chat.calls().some((call) => JSON.stringify(call).includes('실행 중인 작업 4개')),
        false,
      );
      assertApart(world);
    });

    it(`"!stop" outside a thread on ${SHOWN[typedOn]} stops the one busy task of the machine when that runs on ${SHOWN[elsewhere]}, says how many there are when several are busy, and says so when none is.`, async () => {
      const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
      const on = sideOf(world, typedOn);
      const off = sideOf(world, elsewhere);
      const agent = worker();
      world.driver.script(agent.script);

      const mine = await on.owner.dm(NOTES);
      const theirs = await off.owner.dm(PAGES);
      await world.catchUp();

      // Two are busy, one on each chat service: the command names neither, and stops neither.
      const unclear = await on.owner.dm('!stop');
      await world.catchUp();
      assert.deepEqual(
        cards(world, unclear),
        [on.renderer.notices.severalBusy(2)],
        world.transcript(unclear),
      );
      assert.deepEqual([world.session(mine).phase, world.session(theirs).phase], ['running', 'running']);

      // In the thread of a task it is that task's, and no other is touched.
      await on.owner.reply(mine, '!stop');
      await world.catchUp();
      assert.deepEqual(at(world, mine, -1).card, on.renderer.stoppedCard('owner', world.session(mine).id));
      assert.equal(world.session(theirs).phase, 'running');
      assert.equal(wasStopped(world, theirs), false);

      // One task is busy on the whole machine, on the other chat service: it is the one that is stopped.
      const before = off.chat.calls().length;
      const clear = await on.owner.dm('!stop');
      await world.catchUp();
      assert.deepEqual(cards(world, clear), [on.renderer.notices.stoppedAll(1)], world.transcript(clear));
      assert.deepEqual(
        at(world, theirs, -1).card,
        off.renderer.stoppedCard('owner', world.session(theirs).id),
        world.transcript(theirs),
      );
      assert.equal(wasStopped(world, theirs), true);
      assert.ok(off.chat.calls().length > before, 'the task says so on its own chat service');

      // Nothing is busy any more: each chat service says so in its own words.
      const none = await on.owner.dm('!stop');
      const noneThere = await off.owner.dm('!stop all');
      await world.catchUp();
      assert.deepEqual(cards(world, none), [on.renderer.notices.stoppedAll(0)]);
      assert.deepEqual(cards(world, noneThere), [off.renderer.notices.stoppedAll(0)]);
      assertApart(world);
    });
  }

  it('A task that waits for a slot on the other chat service is stopped by "!stop all" as well, and is never started.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 1 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);

    const running = await slack.owner.dm(NOTES);
    await world.catchUp();
    const waiting = await discord.owner.dm(PAGES);
    await world.catchUp();
    assert.equal(world.session(waiting).phase, 'queued');

    const command = await slack.owner.dm('!stop all');
    await world.catchUp();
    assert.deepEqual(cards(world, command), [slack.renderer.notices.stoppedAll(2)]);
    assert.deepEqual(
      at(world, waiting, -1).card,
      discord.renderer.cancelledBeforeStart(),
      world.transcript(waiting),
    );
    assert.deepEqual(
      at(world, running, -1).card,
      slack.renderer.stoppedCard('owner', world.session(running).id),
    );
    assert.deepEqual(opens(world), [world.session(running).id], 'the task that waited was never started');
    assertApart(world);
  });

  it('A stranger, and the owner of the other chat service, stop nothing and are shown nothing: the commands about the machine are the owner’s of the chat service they are typed on.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const here = await slack.owner.dm(NOTES);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    const before = [slack.chat.calls().length, discord.chat.calls().length];

    // On Slack, somebody whose user id is that of the owner of Discord; on Discord, another member.
    const visitor = slack.person('visitor', { userId: discord.owner.userId, teamId: slack.owner.teamId });
    for (const command of ['!status', '!stop', '!stop all']) {
      await slack.stranger.dm(command);
      await visitor.dm(command);
      await discord.stranger.dm(command);
    }
    await world.catchUp();
    assert.deepEqual([slack.chat.calls().length, discord.chat.calls().length], before, 'nobody was answered');
    assert.deepEqual([world.session(here).phase, world.session(there).phase], ['running', 'running']);
    assert.deepEqual([wasStopped(world, here), wasStopped(world, there)], [false, false]);
  });
});

// ----------------------------------------------------------------------------- the tokens of a day

describe('The tokens of a day on a machine of both chat services', SUITE, () => {
  /** A turn that uses up a day of a thousand tokens to the last one. */
  const WHOLE_DAY: Usage = { inputTokens: 800, outputTokens: 200 };
  const CAP = 1000;

  /** The first moment of a day in UTC, and a clock that starts half an hour before it. */
  const MIDNIGHT = Date.UTC(2026, 11, 6);
  const EVENING = MIDNIGHT - 30 * 60_000;

  for (const [spent, kept] of ORDERS) {
    it(`The cap of a day is the machine’s: once a task of ${SHOWN[spent]} has used it up, a message on ${SHOWN[kept]} is kept, with its receipt and the notice of the cap in the words of ${SHOWN[kept]}, and is handed over on the next day.`, async () => {
      const world = await machineOfBoth({
        limits: { dailyTokenCap: CAP, maxRunningTurns: 2 },
        startAt: EVENING,
      });
      const spender = sideOf(world, spent);
      const keeper = sideOf(world, kept);
      const agent = worker();
      world.driver.script(agent.script);

      const first = await spender.owner.dm(NOTES);
      agent.finish(WHOLE_DAY);
      await world.catchUp();
      assert.equal(at(world, first, -1).text, answerTo(NOTES.replace(/^\w+: /, '')), world.transcript(first));

      // A new task on the other chat service: accepted, kept, and not started.
      const task = await keeper.owner.dm(PAGES);
      await world.catchUp();
      const notice = at(world, task, -1);
      assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI], world.transcript(task));
      assert.deepEqual(
        notice.card,
        keeper.renderer.notices.dailyCapReached(weightedTokens(WHOLE_DAY), CAP, {
          sessionId: world.session(task).id,
          undelivered: 1,
        }),
        world.transcript(task),
      );
      assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
      assert.deepEqual(world.session(task).waiting.map(textOf), [PAGES.replace(/^\w+: /, '')]);
      assert.deepEqual(
        opens(world),
        [world.session(first).id],
        'nothing was started on the day that is used up',
      );

      // The day is the machine's as well: after midnight in UTC one press hands the message over.
      await world.advance(MIDNIGHT - world.clock.now());
      await keeper.owner.click(at(world, task, -1), ACTIONS.resume);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running', world.transcript(task));
      agent.finish();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, answerTo(PAGES.replace(/^\w+: /, '')), world.transcript(task));
      assertApart(world);
    });
  }
});

// ----------------------------------------------------------------------------- restarts

describe('A restart of a machine of both chat services', SUITE, () => {
  /** The notice of a restart that cut a turn, as a chat service posts it: with a mention of its own owner. */
  const restartNotice = (world: WorldOfBoth, on: ChatSide, task: Place): Card =>
    on.renderer.withMention(
      on.renderer.restartCard(world.session(task).id, { cut: true, undelivered: 0 }),
      on.owner.userId,
    );

  /** A machine with a slot for each of two tasks, one of Slack and one of Discord, both at work. */
  const bothAtWork = async (): Promise<{ world: WorldOfBoth; agent: Worker; here: Sent; there: Sent }> => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const agent = worker();
    world.driver.script(agent.script);
    const here = await world.slack.owner.dm(NOTES);
    const there = await world.discord.owner.dm(PAGES);
    await world.catchUp();
    assert.deepEqual([world.session(here).phase, world.session(there).phase], ['running', 'running']);
    return { world, agent, here, there };
  };

  it('After the process is killed with a turn running on each chat service, each thread is told once, in its own chat profile and with a mention of its own owner, and each can go on by its continue button.', async () => {
    const { world, agent, here, there } = await bothAtWork();
    const { slack, discord } = world;

    await world.crash();
    await world.start();
    await world.catchUp();

    for (const [on, task, alias] of [
      [slack, here, 'scratch'],
      [discord, there, 'site'],
    ] as const) {
      const where = `${on.name}:\n${world.transcript(task)}`;
      assert.deepEqual(
        cards(world, task),
        [
          headerCard(world, on, task, alias),
          on.renderer.endedActivity('interrupted'),
          restartNotice(world, on, task),
        ],
        where,
      );
      assert.equal(world.mentions(task), 1, where);
      assert.equal(world.session(task).phase, 'dormant', where);
    }
    assert.deepEqual(
      world.store.listPendingPosts(),
      [],
      'everything that was kept has left, each by its own outbox',
    );
    assert.equal(world.sending(), false);

    // A second crash right away says nothing a second time.
    const seen = [world.transcript(here), world.transcript(there)];
    await world.crash();
    await world.start();
    await world.catchUp();
    assert.deepEqual([world.transcript(here), world.transcript(there)], seen);

    // Each thread goes on by itself: the button of Discord resumes the agent of Discord and no other.
    const conversation = world.session(there).agentSessionId;
    await discord.owner.click(at(world, there, -1), ACTIONS.resume);
    await world.catchUp();
    assert.deepEqual([world.session(here).phase, world.session(there).phase], ['dormant', 'running']);
    assert.ok(conversation !== undefined);
    assert.equal(agentOf(world, there).spec.resume, conversation, 'the conversation is resumed');
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, there, -1).by, 'bridge');
    assert.equal(at(world, there, -1).kind, 'text', world.transcript(there));
    assertApart(world);
  });

  it('An ordered stop with a task of each at work tells each thread on its own chat service that it was stopped, with a mention of its own owner, and after the start nothing is said again.', async () => {
    const { world, here, there } = await bothAtWork();
    const { slack, discord } = world;

    assert.equal(await world.stop(), 0, 'no agent had to be killed');
    for (const [on, task] of [
      [slack, here],
      [discord, there],
    ] as const) {
      const where = `${on.name}:\n${world.transcript(task)}`;
      const stopped = on.renderer.withMention(
        on.renderer.stoppedCard('shutdown', world.session(task).id),
        on.owner.userId,
      );
      assert.deepEqual(at(world, task, -1).card, stopped, where);
      assert.equal(world.mentions(task), 1, where);
    }
    const seen = [world.transcript(here), world.transcript(there)];

    await world.start();
    await world.catchUp();
    assert.deepEqual(
      [world.transcript(here), world.transcript(there)],
      seen,
      'the stop said all there was to say',
    );
    assertApart(world);
  });

  it('A chat service that cannot start is left out while the other goes on: what the run before left to say there waits, nobody can act there, and it arrives once the bridge is started with both.', async () => {
    const { world, here, there } = await bothAtWork();
    const { slack, discord } = world;
    await world.crash();
    const before = discord.chat.calls().length;

    discord.failNextStart();
    world.expectLogError('discord could not start; the bridge goes on without it');
    await world.start();
    await world.catchUp();

    // Slack is told of its turn. Discord is told nothing: nothing was sent with a bot that could not start.
    assert.deepEqual(at(world, here, -1).card, restartNotice(world, slack, here), world.transcript(here));
    assert.equal(discord.chat.calls().length, before);
    assert.deepEqual([slack.connected, discord.connected], [true, false]);
    assert.equal(world.sending(there), true, 'what is to be said on Discord is kept');
    assert.equal(world.sending(here), false);
    assert.deepEqual(
      world.store.listPendingPosts().map((post) => post.to.channel),
      [there.ref.channel, there.ref.channel],
    );
    assert.equal(world.session(there).phase, 'dormant', 'its record is settled all the same');
    await assert.rejects(discord.owner.dm(PAGES), /the bridge takes no events of discord now/);

    // The bridge that works answers as ever, and names no task at work.
    const status = await slack.owner.dm('!status');
    await world.catchUp();
    assert.deepEqual(entries(at(world, status, -1)), []);

    await world.stop();
    await world.start();
    await world.catchUp();
    assert.deepEqual(
      cards(world, there),
      [
        headerCard(world, discord, there, 'site'),
        discord.renderer.endedActivity('interrupted'),
        restartNotice(world, discord, there),
      ],
      world.transcript(there),
    );
    assert.equal(world.mentions(there), 1);
    assert.deepEqual(world.store.listPendingPosts(), []);
    assertApart(world);
  });
});

// ----------------------------------------------------------------------------- one chat service fails

describe('One chat service of a machine of both fails while the other goes on', SUITE, () => {
  it('When the connection of Discord ends for good while a task of it runs and a task of Slack waits for the slot, the task of Discord is stopped as a stop of the bridge stops it, the task of Slack takes the slot, and Slack hears nothing of it.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 1 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    const here = await slack.owner.dm(NOTES);
    await world.catchUp();
    assert.deepEqual([world.session(there).phase, world.session(here).phase], ['running', 'queued']);
    const theirs = world.session(there).id;
    const before = { slack: slack.chat.calls().length, discord: discord.chat.calls().length };

    world.expectLogError('discord connection ended for good');
    world.expectLogError('outbox: the chat service does not accept this app; a person has to repair it');
    discord.endForGood();
    await world.catchUp();

    // The task of Discord: its agent is ended, its slot is free, and what it has to say is kept.
    assert.equal(world.session(there).phase, 'dormant');
    assert.deepEqual(
      agentOf(world, there)
        .calls.map((call) => call.method)
        .filter((method) => method === 'interrupt' || method === 'close'),
      ['interrupt', 'close'],
    );
    assert.equal(
      discord.chat.calls().length,
      before.discord,
      'nothing reaches a chat service whose connection is over',
    );
    assert.equal(discord.connected, false);
    const shutdown = discord.renderer.withMention(
      discord.renderer.stoppedCard('shutdown', theirs),
      discord.owner.userId,
    );
    assert.ok(
      world.store
        .listPendingPosts()
        .some(
          (post) => post.item.kind === 'card' && JSON.stringify(post.item.card) === JSON.stringify(shutdown),
        ),
      'the card of a shutdown, with the continue button and a mention of the owner of Discord, is in the store',
    );
    assert.equal(world.sending(there), true);
    await assert.rejects(discord.owner.dm(PAGES), /the bridge takes no events of discord now/);

    // The task of Slack has the slot, and its thread holds nothing about the other chat service.
    assert.equal(world.session(here).phase, 'running', world.transcript(here));
    assert.deepEqual(opens(world), [theirs, world.session(here).id]);
    assert.equal(world.mentions(here), 0);
    const status = await slack.owner.dm('!status');
    await world.catchUp();
    assert.equal(entries(at(world, status, -1)).length, 1, 'the one task at work is the one of Slack');
    assert.equal(at(world, status, -1).text.includes('Discord'), false);
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, here, -1).text, answerTo(NOTES.replace(/^\w+: /, '')), world.transcript(here));
    assert.ok(slack.chat.calls().length > before.slack);
    assertApart(world);

    // The bridge is started again once the chat service is repaired: the card arrives, once, and the task goes on.
    await world.stop();
    await world.start();
    await world.catchUp();
    assert.deepEqual(at(world, there, -1).card, shutdown, world.transcript(there));
    assert.equal(world.mentions(there), 1);
    assert.deepEqual(world.store.listPendingPosts(), []);
    await discord.owner.click(at(world, there, -1), ACTIONS.resume);
    await world.catchUp();
    assert.equal(world.session(there).phase, 'running');
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, there, -1).kind, 'text', world.transcript(there));
    assertApart(world);
  });

  it('A task of Slack that is at work when the connection of Discord ends for good is not touched: its agent is not stopped, its thread is told nothing, and its turn ends with its answer.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const here = await slack.owner.dm(NOTES);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    const shown = world.transcript(here);
    const calls = slack.chat.calls().length;

    world.expectLogError('discord connection ended for good');
    world.expectLogError('outbox: the chat service does not accept this app; a person has to repair it');
    discord.endForGood();
    await world.catchUp();
    await world.advance(ACTIVITY_SHOWN_MS);

    assert.equal(world.session(there).phase, 'dormant');
    assert.equal(world.session(here).phase, 'running');
    assert.equal(wasStopped(world, here), false);
    assert.equal(world.transcript(here), shown);
    assert.equal(slack.chat.calls().length, calls, 'the chat service that works hears nothing of it');

    const reply = await slack.owner.reply(here, FOLLOW_UP);
    agent.finish(USED, world.session(here).id);
    await world.catchUp();
    assert.deepEqual(world.thread(reply).find((seen) => seen.ref?.ts === reply.ref.ts)?.reactions, [
      RECEIPT_EMOJI,
    ]);
    assert.equal(
      at(world, here, -1).text,
      answerTo(NOTES.replace(/^\w+: /, ''), FOLLOW_UP),
      world.transcript(here),
    );
    assertApart(world);
  });

  it('While Slack cannot be reached for an hour, Discord answers without a pause; nothing of Slack is given up, and all of it arrives in its order once Slack is back.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const here = await slack.owner.dm(NOTES);
    await world.catchUp();
    const calls = slack.chat.calls().length;
    const began = world.clock.now();

    slack.cut();
    assert.deepEqual([slack.connected, discord.connected], [false, true]);
    // The turn of Slack ends while Slack is away: its answer has nowhere to go yet.
    agent.finish(USED, world.session(here).id);
    await world.catchUp();
    assert.equal(world.sending(here), true);

    // Six tasks of Discord in that hour, each answered within the pace of its own conversation.
    for (let index = 0; index < 6; index += 1) {
      const asked = world.clock.now();
      const task = await discord.owner.dm(`site: please check page number ${index + 1} of this site`);
      agent.finish();
      await world.catchUp();
      assert.equal(at(world, task, -1).kind, 'text', world.transcript(task));
      assert.ok(
        world.clock.now() - asked <= 5000,
        `answered ${world.clock.now() - asked} ms after it was asked`,
      );
      await world.advance(10 * 60_000 - (world.clock.now() - asked));
    }
    assert.equal(world.clock.now() - began, 60 * 60_000);
    assert.equal(slack.chat.calls().length, calls, 'nothing reached Slack in that hour');
    assert.equal(world.sending(here), true, 'what is to be said there still waits');
    assert.deepEqual(
      world.log.filter((line) => line.level !== 'info'),
      [],
      'nothing was given up, and nothing is an error: the chat service is away, not broken',
    );

    slack.mend();
    await world.catchUp();
    assert.deepEqual(
      outline(world.thread(here)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(here),
    );
    assert.equal(at(world, here, -1).text, answerTo(NOTES.replace(/^\w+: /, '')));
    assert.equal(world.sending(), false);
    assertApart(world);
  });

  for (const [away, reached] of ORDERS) {
    it(`While ${SHOWN[away]} cannot be reached, its task still runs: the status on ${SHOWN[reached]} shows it, "!stop all" there stops it, and it says so on ${SHOWN[away]} once that is back.`, async () => {
      const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
      const gone = sideOf(world, away);
      const on = sideOf(world, reached);
      const agent = worker();
      world.driver.script(agent.script);
      const task = await gone.owner.dm(NOTES);
      await world.catchUp();
      const shown = world.transcript(task);

      gone.cut();
      const status = await on.owner.dm('!status');
      await world.catchUp();
      const listed = entries(at(world, status, -1));
      assert.equal(listed.length, 1, world.transcript(status));
      assert.ok(listed[0]?.endsWith(` · ${on.renderer.profile.markdown.code(SHOWN[away])}`), listed[0]);

      const stop = await on.owner.dm('!stop all');
      await world.catchUp();
      assert.deepEqual(cards(world, stop), [on.renderer.notices.stoppedAll(1)], world.transcript(stop));
      assert.equal(wasStopped(world, task), true);
      assert.equal(world.session(task).phase === 'running', false);
      // What the task has to say about it waits for its own chat service, and is said nowhere else.
      assert.equal(world.transcript(task), `${shown}\n… (more is on its way to this thread)`);

      gone.mend();
      await world.catchUp();
      assert.deepEqual(
        at(world, task, -1).card,
        gone.renderer.stoppedCard('owner', world.session(task).id),
        world.transcript(task),
      );
      assert.equal(world.sending(), false);
      assertApart(world);
    });
  }
});

// ----------------------------------------------------------------------------- the place of each owner

describe('The owner of each chat service of one machine', SUITE, () => {
  /** The word that the bridge is up, as a chat service is told it: with a mention of its own owner. */
  const upOn = (world: WorldOfBoth, on: ChatSide): Card =>
    on.renderer.withMention(
      on.renderer.notices.started(world.config.machine.name, '0.0.0-scenario'),
      on.owner.userId,
    );
  /** The cards at the top of the conversation in which a chat service speaks to its owner outside a task. */
  const tops = (on: ChatSide): (Card | undefined)[] =>
    on
      .topLevel()
      .filter((seen) => seen.by === 'bridge')
      .map((seen) => seen.card);
  const DISCORD_DM_KEY = `${OWNER_DM_KEY}.discord`;
  const DISCORD_ANNOUNCED_KEY = `${ANNOUNCED_KEY}.discord`;

  it('Each chat service keeps the place of its own owner and is told once that the bridge is up: Discord in its machine channel from the first start, Slack in the direct messages of its owner once it knows them.', async () => {
    const world = await machineOfBoth();
    const { slack, discord } = world;
    await world.catchUp();

    // The first start: the configuration names the place of Discord's owner, and nothing names Slack's.
    assert.deepEqual(tops(discord), [upOn(world, discord)]);
    assert.deepEqual(slack.chat.calls(), []);
    assert.equal(world.store.getValue(ANNOUNCED_KEY), undefined);
    assert.equal(world.store.getValue(DISCORD_ANNOUNCED_KEY), String(world.clock.now()));

    // The first message of the owner of Discord leaves the place of the owner of Slack alone.
    await discord.owner.dm('!version');
    await world.catchUp();
    assert.equal(world.store.getValue(DISCORD_DM_KEY), discord.owner.dmChannel);
    assert.equal(world.store.getValue(OWNER_DM_KEY), undefined);
    await slack.owner.dm('!version');
    await world.catchUp();
    assert.equal(world.store.getValue(OWNER_DM_KEY), slack.owner.dmChannel);
    assert.equal(world.store.getValue(DISCORD_DM_KEY), discord.owner.dmChannel);

    // A start within ten minutes of the word on Discord: Slack is told for the first time, Discord not again.
    await world.stop();
    await world.start();
    await world.catchUp();
    assert.deepEqual(tops(slack), [upOn(world, slack)]);
    assert.deepEqual(tops(discord), [upOn(world, discord)]);

    // A start after more than ten minutes: each is told once more, on its own chat service.
    await world.stop();
    await world.clock.advanceAndSettle(ANNOUNCE_EVERY_MS);
    await world.start();
    await world.catchUp();
    assert.deepEqual(tops(slack), [upOn(world, slack), upOn(world, slack)]);
    assert.deepEqual(tops(discord), [upOn(world, discord), upOn(world, discord)]);
    assert.equal(world.store.getValue(ANNOUNCED_KEY), world.store.getValue(DISCORD_ANNOUNCED_KEY));
    assertApart(world);
  });
});

// ----------------------------------------------------------------------------- a task that waits for its project

describe('A task that waits for its project on a machine of both chat services', SUITE, () => {
  const WHEREVER = 'please look at the notes, wherever they are kept';

  for (const [asked, elsewhere] of ORDERS) {
    it(`A task that waits for its project on ${SHOWN[asked]} is counted by the status on ${SHOWN[elsewhere]}, is left alone by a stop there, and runs out of its time on ${SHOWN[asked]}: the line is said there, in the way of its chat profile.`, async () => {
      const world = await machineOfBoth({ limits: { approvalTtlSec: 90 } });
      const on = sideOf(world, asked);
      const off = sideOf(world, elsewhere);

      const task = await on.owner.dm(WHEREVER);
      await world.catchUp();
      assert.deepEqual(actionIds(at(world, task, -1)), [
        `${ACTIONS.chooseProject}.0`,
        `${ACTIONS.chooseProject}.1`,
        ACTIONS.cancelChoice,
      ]);

      const status = await off.owner.dm('!status');
      const stop = await off.owner.dm('!stop all');
      await world.catchUp();
      assert.ok(
        at(world, status, -1).text.endsWith(
          '프로젝트 선택을 기다리는 작업이 1개 있습니다. 각 작업의 카드에서 프로젝트를 고르면 시작합니다.',
        ),
        world.transcript(status),
      );
      assert.deepEqual(cards(world, stop), [off.renderer.notices.stoppedAll(0)]);
      assert.equal(world.store.listChoices().length, 1, 'a stop on the other chat service leaves it waiting');
      const before = off.chat.calls().length;

      await world.advance(90_000);
      await world.catchUp();
      const expired = on.renderer.projectChoiceEnded('expired');
      const mentioned = on.renderer.withMention(expired, on.owner.userId);
      // Where a mention that an edit adds notifies nobody, the line takes the place of the card
      // and is said once more with the mention.
      assert.deepEqual(
        cards(world, task),
        on.renderer.profile.editNotifies === true ? [mentioned] : [expired, mentioned],
        world.transcript(task),
      );
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(world.store.listChoices(), []);
      assert.equal(off.chat.calls().length, before, 'the other chat service hears nothing of it');
      assert.deepEqual(
        world.log
          .filter((line) => line.message === 'bridge: a choice ended')
          .map((line) => [line.fields?.service, line.fields?.how]),
        [[asked, 'expired']],
        'the bridge of its own chat service ended it, once',
      );
      assertApart(world);
    });
  }

  it('The card of a task that waits on Discord starts it there with one click, in the project that was chosen.', async () => {
    const world = await machineOfBoth();
    const { discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const task = await discord.owner.dm(WHEREVER);
    await world.catchUp();
    await discord.owner.click(at(world, task, -1), `${ACTIONS.chooseProject}.1`);
    await world.catchUp();
    assert.equal(world.session(task).project, 'site');
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, task, -1).text, answerTo(WHEREVER), world.transcript(task));
    assertApart(world);
  });
});

// ----------------------------------------------------------------------------- a chat service is taken away

describe('A chat service is taken out of the configuration, and put back', SUITE, () => {
  it('Started as a machine of Slack alone after a crash with a turn on each, the bridge tells Slack of its turn; what was left to say on Discord is given up without a word in either chat, its task rests, and when Discord is back the old thread goes on.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const here = await slack.owner.dm(NOTES);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    await world.crash();
    const before = discord.chat.calls().length;
    const shown = world.transcript(there);

    world.configure(['slack']);
    assert.deepEqual(world.configured, ['slack']);
    await world.start();
    await world.catchUp();

    // The one chat service that is left is told of its own turn, once.
    assert.deepEqual(
      at(world, here, -1).card,
      slack.renderer.withMention(
        slack.renderer.restartCard(world.session(here).id, { cut: true, undelivered: 0 }),
        slack.owner.userId,
      ),
      world.transcript(here),
    );
    assert.equal(world.mentions(here), 1);
    // What was to be said on Discord is tried by the chat service that is left, refused there
    // before any request, and given up: a line in the log for each, and no word in either chat.
    assert.equal(discord.chat.calls().length, before);
    assert.equal(world.transcript(there), shown);
    assert.deepEqual(
      slack.chat
        .calls()
        .filter((call) => conversationOf(call) === there.ref.channel)
        .map((call) => [call.method, call.error?.code]),
      [
        ['post', 'rejected'],
        ['update', 'rejected'],
      ],
      'the adapter of Slack takes no place of Discord',
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.deepEqual(
      world.log
        .filter((line) => line.level !== 'info')
        .map((line) => [line.level, line.message, line.fields?.code, line.fields?.channel]),
      [
        ['warn', 'outbox: an item was given up', 'rejected', there.ref.channel],
        ['warn', 'outbox: an item was given up', 'rejected', there.ref.channel],
      ],
    );
    // The task of Discord is settled like any other: at rest, with no turn open and its conversation kept.
    const rested = world.session(there);
    assert.deepEqual(
      [rested.phase, rested.turnOpen, rested.activityTs, typeof rested.agentSessionId],
      ['dormant', undefined, undefined, 'string'],
    );
    assert.equal(discord.connected, false);
    await assert.rejects(discord.owner.reply(there, FOLLOW_UP), /the bridge takes no events of discord now/);

    // A machine of one chat service again: its status names no chat service, and lists nothing at rest.
    const status = await slack.owner.dm('!status');
    await world.catchUp();
    assert.deepEqual(entries(at(world, status, -1)), []);
    assert.doesNotMatch(at(world, status, -1).text, /Slack|Discord/);

    // Discord is put back with the same machine channel: the old thread is its own again, and goes on.
    await world.stop();
    world.configure(['slack', 'discord']);
    await world.start();
    await world.catchUp();
    assert.deepEqual(world.configured, ['slack', 'discord']);
    await discord.owner.reply(there, FOLLOW_UP);
    await world.catchUp();
    assert.equal(world.session(there).phase, 'running', world.transcript(there));
    assert.equal(
      agentOf(world, there).spec.resume,
      rested.agentSessionId,
      'the conversation the record kept is resumed',
    );
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, there, -1).text, answerTo(FOLLOW_UP), world.transcript(there));
    // The words that were given up are gone: no notice of the restart ever stands in that thread.
    assert.equal(world.mentions(there), 0);
    assertApart(world);
  });

  it('Started as a machine of Discord alone after a crash with a turn on each, the bridge tells Discord of its turn; what was left to say on Slack is given up without a word in either chat, its task rests, and when Slack is back the old thread goes on.', async () => {
    const world = await machineOfBoth({ limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    const agent = worker();
    world.driver.script(agent.script);
    const here = await discord.owner.dm(PAGES);
    const there = await slack.owner.dm(NOTES);
    await world.catchUp();
    await world.crash();
    const before = slack.chat.calls().length;
    const shown = world.transcript(there);

    world.configure(['discord']);
    assert.deepEqual(world.configured, ['discord']);
    await world.start();
    await world.catchUp();

    // The one chat service that is left is told of its own turn, once.
    assert.deepEqual(
      at(world, here, -1).card,
      discord.renderer.withMention(
        discord.renderer.restartCard(world.session(here).id, { cut: true, undelivered: 0 }),
        discord.owner.userId,
      ),
      world.transcript(here),
    );
    assert.equal(world.mentions(here), 1);
    // What was to be said on Slack is tried by the chat service that is left, refused there
    // before any request, and given up: a line in the log for each, and no word in either chat.
    assert.equal(slack.chat.calls().length, before);
    assert.equal(world.transcript(there), shown);
    assert.deepEqual(
      discord.chat
        .calls()
        .filter((call) => conversationOf(call) === there.ref.channel)
        .map((call) => [call.method, call.error?.code]),
      [
        ['post', 'rejected'],
        ['update', 'rejected'],
      ],
      'the adapter of Discord takes no place of Slack',
    );
    assert.deepEqual(world.store.listPendingPosts(), []);
    assert.deepEqual(
      world.log
        .filter((line) => line.level !== 'info')
        .map((line) => [line.level, line.message, line.fields?.code, line.fields?.channel]),
      [
        ['warn', 'outbox: an item was given up', 'rejected', there.ref.channel],
        ['warn', 'outbox: an item was given up', 'rejected', there.ref.channel],
      ],
    );
    // The task of Slack is settled like any other: at rest, with no turn open and its conversation kept.
    const rested = world.session(there);
    assert.deepEqual(
      [rested.phase, rested.turnOpen, rested.activityTs, typeof rested.agentSessionId],
      ['dormant', undefined, undefined, 'string'],
    );
    assert.equal(slack.connected, false);
    await assert.rejects(slack.owner.reply(there, FOLLOW_UP), /the bridge takes no events of slack now/);

    // A machine of one chat service again: its status names no chat service, and lists nothing at rest.
    const status = await discord.owner.dm('!status');
    await world.catchUp();
    assert.deepEqual(entries(at(world, status, -1)), []);
    assert.doesNotMatch(at(world, status, -1).text, /Slack|Discord/);

    // Slack is put back with the same app: the old thread is its own again, and goes on.
    await world.stop();
    world.configure(['slack', 'discord']);
    await world.start();
    await world.catchUp();
    assert.deepEqual(world.configured, ['slack', 'discord']);
    await slack.owner.reply(there, FOLLOW_UP);
    await world.catchUp();
    assert.equal(world.session(there).phase, 'running', world.transcript(there));
    assert.equal(
      agentOf(world, there).spec.resume,
      rested.agentSessionId,
      'the conversation the record kept is resumed',
    );
    agent.finish();
    await world.catchUp();
    assert.equal(at(world, there, -1).text, answerTo(FOLLOW_UP), world.transcript(there));
    // The words that were given up are gone: no notice of the restart ever stands in that thread.
    assert.equal(world.mentions(there), 0);
    assertApart(world);
  });

  it('Started as a machine of Discord alone and then with both again, Slack does not speak in the machine channel that Discord left under the key of a machine of one, and has its own place again with the next direct message of its owner.', async () => {
    const world = await machineOfBoth();
    const { slack, discord } = world;
    await slack.owner.dm('!version');
    await world.catchUp();
    assert.equal(world.store.getValue(OWNER_DM_KEY), slack.owner.dmChannel);
    await world.stop();

    // A machine of one keeps its values under the plain keys: the place of Discord's owner now.
    world.configure(['discord']);
    await world.start();
    await discord.owner.dm('!version');
    await world.catchUp();
    assert.equal(world.store.getValue(OWNER_DM_KEY), discord.owner.dmChannel);
    await world.stop();
    await world.clock.advanceAndSettle(ANNOUNCE_EVERY_MS);

    world.configure(['slack', 'discord']);
    const calls = slack.chat.calls().length;
    const said = world.store.getValue(ANNOUNCED_KEY);
    await world.start();
    await world.catchUp();
    assert.equal(slack.chat.calls().length, calls, 'Slack says nothing in a place that is not its own');
    assert.deepEqual(
      world.log.filter((line) => line.level !== 'info'),
      [],
      'and tries nothing there: nothing had to be refused',
    );
    assert.equal(
      world.store.getValue(ANNOUNCED_KEY),
      said,
      'and does not count it as told that the bridge is up',
    );
    await slack.owner.dm('!version');
    await world.catchUp();
    assert.equal(world.store.getValue(OWNER_DM_KEY), slack.owner.dmChannel);
    assertApart(world);
  });
});
