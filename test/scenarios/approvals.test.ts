/**
 * Approval scenarios: who may make the agent do what. Nothing runs that the policy does not allow
 * or the owner did not approve, and only the owner can approve.
 *
 * Every scenario plays the owner and the agent against the whole runtime (`harness.ts`) and looks
 * at two things: what the owner sees in the thread (the cards, their buttons, the mentions) and
 * what reached the agent (the answer to each request, the messages it was sent). Cards are
 * compared with the renderer's own functions, the words of a denial with `denyMessage`.
 *
 * The agent is played by hand (`agentByHand`): it asks when the scenario says so, which is what
 * lets a scenario put a request and something the owner does into the same turn of the event loop.
 */

import assert from 'node:assert/strict';
import { rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { denyMessage } from '../../src/core/approvals.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import type { PolicyRule } from '../../src/core/policy.ts';
import {
  ACTIONS,
  approvalCard,
  approvalResolved,
  controlCard,
  notices,
  stoppedCard,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import { HEARTBEAT_MS } from '../../src/core/sessions.ts';
import type {
  ApprovalChoice,
  Card,
  InboundAction,
  MessageRef,
  Mode,
  PermissionDecision,
  PermissionRequest,
} from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import type { SleepMode } from '../fakes/clock.ts';
import { type DecisionRecord, eachSend, endTurn, type ScriptedSession } from '../fakes/fake-driver.ts';
import {
  commandRequest,
  createWorld,
  editRequest,
  endScenario,
  IDS,
  networkRequest,
  otherRequest,
  type Person,
  type Place,
  readRequest,
  type Seen,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 10_000 };

const PROMPT = 'please add the release date to the notes of this project';
const ANSWER = 'The release date is in the notes now.';

/** What the agent is told when the owner pressed deny. */
const OWNER_DENIED: PermissionDecision = { allow: false, message: denyMessage({ why: 'denied' }) };

/** What the agent is told when the policy refused, with the rule that did. */
function policyRefused(rule: PolicyRule): PermissionDecision {
  return { allow: false, message: denyMessage({ why: 'policy', rule }) };
}

/**
 * The agent was told that the owner answered in the thread instead of deciding, and was handed
 * the answer: every line the owner wrote is in what it is given.
 */
function assertAnswered(asked: DecisionRecord, words: string): void {
  assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'answered', text: words }) });
  const given = asked.decision?.allow === false ? asked.decision.message : '';
  for (const line of words.split('\n')) {
    assert.ok(given.includes(line), `the agent is not given the line "${line}" of the answer`);
  }
}

afterEach(endScenario);

// ----------------------------------------------------------------------------- the agent

/** The agent of the task in a thread, as the fake driver holds it: what it was sent, asked and told. */
function agentOf(world: World, place: Place): ScriptedSession {
  return world.driver.session(world.session(place).id);
}

/** The text of every message the agent of a task was sent, in order, since it was last opened. */
function sentTo(world: World, place: Place): string[] {
  return agentOf(world, place).sends.map((sent) => sent.text);
}

/**
 * The requests the agent of a task was told to go ahead with, in order, over every time it was
 * opened: what ran.
 */
function ran(world: World, place: Place): PermissionRequest[] {
  const { id } = world.session(place);
  return world.driver.sessions
    .filter((session) => session.spec.sessionId === id)
    .flatMap((session) => session.decisions)
    .filter((record) => record.outcome === 'allowed')
    .map((record) => record.request);
}

/**
 * An agent the scenario plays by hand. Every message that starts a turn starts one that lasts
 * until the scenario ends it (`finish`) or the bridge interrupts it; what the agent asks in
 * between, and at which moment, is the scenario's to say.
 */
type AgentByHand = {
  /**
   * The agent of the task asks for permission, now: the bridge has the request when this returns,
   * and nothing has come of it yet. The record says what becomes of it.
   */
  raise(place: Place, request: PermissionRequest): DecisionRecord;
  /** The same, and then everything that follows from it has come to rest and reached the chat. */
  ask(place: Place, request: PermissionRequest): Promise<DecisionRecord>;
  /** The agent of the task ends its turn as completed, with `answer` as its text when there is one. */
  finish(place: Place, answer?: string): void;
};

function agentByHand(world: World): AgentByHand {
  const turns = new Map<ScriptedSession, () => void>();
  world.driver.script(
    eachSend(async (session) => {
      session.emit({ type: 'turn_start' });
      const finished = new Promise<'finished'>((resolve) => {
        turns.set(session, () => resolve('finished'));
      });
      try {
        const how = await Promise.race([finished, session.interrupted().then(() => 'interrupted' as const)]);
        endTurn(session, how === 'finished' ? 'completed' : 'interrupted');
      } finally {
        turns.delete(session);
      }
    }),
  );
  const raise = (place: Place, request: PermissionRequest): DecisionRecord => {
    const session = agentOf(world, place);
    void session.decide(request);
    const record = session.decisions.at(-1);
    assert.ok(record, 'the fake driver kept no record of the request');
    return record;
  };
  return {
    raise,
    async ask(place, request) {
      const record = raise(place, request);
      await world.catchUp();
      return record;
    },
    finish(place, answer) {
      const session = agentOf(world, place);
      const finish = turns.get(session);
      assert.ok(finish, 'the agent has no turn in progress that the scenario could end');
      if (answer !== undefined) session.emit({ type: 'text', text: answer });
      finish();
    },
  };
}

// ----------------------------------------------------------------------------- what the owner sees

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/** Where a message of the bridge is. */
function refOf(seen: Seen): MessageRef {
  assert.ok(seen.ref, 'a file has no place of its own');
  return seen.ref;
}

/** The message `seen`, as its thread shows it now. */
function shownNow(world: World, place: Place, seen: Seen): Seen {
  const found = world.thread(place).find((each) => each.ref?.ts === refOf(seen).ts);
  assert.ok(found, `the message is not in the thread any more:\n${world.transcript(place)}`);
  return found;
}

function actionIds(seen: Seen): string[] {
  return seen.buttons.map((button) => button.actionId);
}

/** The messages of a thread that carry approval buttons now: the requests that wait for the owner. */
function waiting(world: World, place: Place): Seen[] {
  return world.thread(place).filter((seen) => actionIds(seen).includes(ACTIONS.approve));
}

/** Every card with approval buttons that reached the chat, in whatever thread: all the owner was ever asked. */
function everAsked(world: World): Card[] {
  return world.chat.calls('post').flatMap((call) => {
    if (call.ref === undefined || call.message.kind !== 'card') return [];
    const asks = (call.message.card.buttons ?? []).some((button) => button.actionId.startsWith('approval.'));
    return asks ? [call.message.card] : [];
  });
}

/** What the bridge shows in a thread, one line a message: whatever somebody else does must leave it as it is. */
function said(world: World, place: Place): string[] {
  return world
    .transcript(place)
    .split('\n')
    .filter((line) => line.startsWith('bridge'));
}

/** How many messages of a thread are exactly `card`. */
function count(world: World, place: Place, card: Card): number {
  return world.thread(place).filter((seen) => isDeepStrictEqual(seen.card, card)).length;
}

/** The session header of a task: the first thing the bridge says in its thread. */
function controlOf(world: World, place: Place): Seen {
  const seen = world.thread(place).find((each) => each.ref?.ts === world.session(place).controlTs);
  assert.ok(seen, `the thread shows no session header:\n${world.transcript(place)}`);
  return seen;
}

/** The message that shows the turn in progress. */
function activityOf(world: World, place: Place): Seen {
  const seen = world.thread(place).find((each) => each.ref?.ts === world.session(place).activityTs);
  assert.ok(seen, `the thread shows no turn in progress:\n${world.transcript(place)}`);
  return seen;
}

const BUTTON: Readonly<Record<ApprovalChoice, string>> = {
  approve: ACTIONS.approve,
  deny: ACTIONS.deny,
  approve_auto: ACTIONS.approveAndAuto,
};

/**
 * What the card of a request offers: approve and deny always, "approve, then automatic" only in
 * ask mode and only for a request that stays inside the sandbox.
 */
function choices(request: PermissionRequest, mode: Mode): ApprovalChoice[] {
  return mode === 'ask' && !request.escalation ? ['approve', 'deny', 'approve_auto'] : ['approve', 'deny'];
}

/**
 * `shown` asks the owner about `request`: it is the card the renderer makes for that request in a
 * task of this world that is in `mode` and runs in `project` (the default project when none is
 * named), it mentions the owner, and it has the buttons of that mode. Returns the id its buttons
 * carry, which is the bridge's to choose.
 */
function assertAsks(
  world: World,
  place: Place,
  shown: Seen,
  request: PermissionRequest,
  mode: Mode = 'ask',
  project?: string,
): string {
  const approvalId = shown.buttons[0]?.value ?? '';
  const { card } = approvalCard(request, {
    agent: 'claude',
    sessionId: world.session(place).id,
    approvalId,
    mode,
    machine: world.config.machine.name,
    cwd: world.project(project).cwd,
    home: world.home,
    offers: choices(request, mode),
  });
  const what = `${request.summary}:\n${world.transcript(place)}`;
  assert.deepEqual(shown.card, withMention(card, IDS.owner), what);
  assert.equal(shown.mentionsOwner, true, what);
  assert.deepEqual(
    actionIds(shown),
    choices(request, mode).map((choice) => BUTTON[choice]),
    what,
  );
  // A button carries the id of the approval and nothing to act on.
  assert.ok(approvalId !== '' && approvalId !== request.id && approvalId !== world.session(place).id, what);
  assert.ok(
    shown.buttons.every((button) => button.value === approvalId),
    what,
  );
  return approvalId;
}

/** Move the clock to `time`. */
async function until(world: World, time: number): Promise<void> {
  const ahead = time - world.clock.now();
  assert.ok(ahead >= 0, `the clock is ${-ahead} ms past that moment already`);
  await world.advance(ahead);
}

// ----------------------------------------------------------------------------- a request in ask mode

describe('A request in ask mode', SUITE, () => {
  it('An edit inside the project waits on a card that mentions the owner, and approving it lets exactly that request through.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const request = editRequest(world.files.inside);
    const asked = await agent.ask(task, request);

    // The card is the last thing in the thread, shows the change whole, and nothing has run.
    const card = at(world, task, -1);
    assertAsks(world, task, card, request);
    assert.equal(card.card?.code, request.detail);
    assert.equal(world.mentions(task), 1);
    assert.equal(asked.outcome, 'pending', 'the agent was answered before the owner decided');
    assert.equal(world.session(task).phase, 'waiting_approval');

    await world.owner.click(card, ACTIONS.approve);

    // The agent is told to go ahead, with nothing but that: it goes on with the input it asked with.
    assert.equal(asked.outcome, 'allowed');
    assert.deepEqual(asked.decision, { allow: true });
    assert.deepEqual(ran(world, task), [request]);

    agent.finish(task, ANSWER);
    await world.catchUp();

    // One line stands where the card was, and the answer follows.
    const line = shownNow(world, task, card);
    assert.deepEqual(line.card, approvalResolved('approved', request.summary), world.transcript(task));
    assert.deepEqual(line.buttons, []);
    assert.equal(at(world, task, -1).text, ANSWER);
    assert.equal(world.mentions(task), 1, 'the owner was mentioned once, by the card');
    assert.deepEqual(sentTo(world, task), [PROMPT]);
  });

  it('Denying a request tells the agent that the owner refused it, and the agent goes on in the same turn.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const request = editRequest(world.files.inside);
    const asked = await agent.ask(task, request);
    const card = at(world, task, -1);
    await world.owner.click(card, ACTIONS.deny);

    assert.equal(asked.outcome, 'denied');
    assert.deepEqual(asked.decision, OWNER_DENIED);
    assert.deepEqual(ran(world, task), []);
    assert.equal(world.session(task).phase, 'running', 'a denial does not end the turn');

    agent.finish(task, 'The notes are as they were: the change was not wanted.');
    await world.catchUp();

    const line = shownNow(world, task, card);
    assert.deepEqual(line.card, approvalResolved('denied', request.summary), world.transcript(task));
    assert.deepEqual(line.buttons, []);
    assert.equal(at(world, task, -1).text, 'The notes are as they were: the change was not wanted.');
    assert.deepEqual(sentTo(world, task), [PROMPT], 'no second turn was needed');
    assert.equal(world.session(task).phase, 'idle');
  });

  it('Approving with "then automatic" lets the request through and switches the mode, so that later edits inside the project run without a card.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const first = editRequest(world.files.inside);
    const asked = await agent.ask(task, first);
    const card = at(world, task, -1);
    await world.owner.click(card, ACTIONS.approveAndAuto);
    await world.catchUp();

    assert.equal(asked.outcome, 'allowed');
    assert.deepEqual(asked.decision, { allow: true });
    assert.deepEqual(shownNow(world, task, card).card, approvalResolved('approved', first.summary));

    // The session is in automatic mode: its header says so, and the agent was told.
    assert.deepEqual(
      controlOf(world, task).card,
      controlCard({
        sessionId: world.session(task).id,
        agent: 'claude',
        machine: world.config.machine.name,
        cwd: world.project().cwd,
        project: 'scratch',
        home: world.home,
        mode: 'auto',
        autoAvailable: true,
      }),
      world.transcript(task),
    );
    assert.equal(agentOf(world, task).mode, 'auto');

    // Another edit inside the project, in the same turn.
    const second = await agent.ask(task, editRequest(world.file('work/scratch/changes.txt')));
    assert.equal(second.outcome, 'allowed', world.transcript(task));
    assert.deepEqual(second.decision, { allow: true });
    agent.finish(task, ANSWER);
    await world.catchUp();

    // And one in the next turn: the mode is the session's, not the turn's.
    await world.owner.reply(task, 'and please add the same date to the changelog');
    await world.catchUp();
    const third = await agent.ask(task, editRequest(world.file('work/scratch/changelog.txt')));
    assert.equal(third.outcome, 'allowed', world.transcript(task));

    assert.equal(everAsked(world).length, 1, 'only the first edit was ever asked about');
    assert.equal(world.mentions(task), 1);
  });
});

// ----------------------------------------------------------------------------- the table of the policy

/** What becomes of a request: it runs at once, the owner is asked, or the policy refuses it under a rule. */
type Verdict = 'allow' | 'ask' | { deny: PolicyRule };

/** One row of the table: what the agent asks for, and what becomes of it in each mode. */
type Row = { asks: string; request(world: World): PermissionRequest; ask: Verdict; auto: Verdict };

/** A host the project of the table lists, and one it does not. */
const LISTED_HOST = 'registry.npmjs.org';
const UNLISTED_HOST = 'downloads.example.org';

/** A directory outside the project that the project may write to. */
const EXTRA_WRITE = 'cache';

const PROTECTED: Verdict = { deny: 'protected-path' };

/** The table of `policy.ts`, one row for each of its rules that a request of the harness can meet. */
const TABLE: readonly Row[] = [
  // ---- reading
  {
    asks: 'to read a file inside the project',
    request: (world) => readRequest(world.files.inside),
    ask: 'allow',
    auto: 'allow',
  },
  {
    asks: 'to read a file outside the project',
    request: (world) => readRequest(world.files.outside),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to read without saying what',
    request: (world) => readRequest(world.files.inside, { paths: [] }),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to read a protected path',
    request: (world) => readRequest(world.files.protected),
    ask: PROTECTED,
    auto: PROTECTED,
  },
  {
    asks: 'to read a file inside the project that is named like a secret',
    request: (world) => readRequest(world.files.secret),
    ask: PROTECTED,
    auto: PROTECTED,
  },
  // ---- editing
  {
    asks: 'to edit a file inside the project',
    request: (world) => editRequest(world.files.inside),
    ask: 'ask',
    auto: 'allow',
  },
  {
    asks: 'to edit a file in a directory the project may write to besides its own',
    request: (world) => editRequest(world.file(join(EXTRA_WRITE, 'build.log'))),
    ask: 'ask',
    auto: 'allow',
  },
  {
    asks: 'to edit a file outside the project',
    request: (world) => editRequest(world.files.outside),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to edit a git hook of the project',
    request: (world) => editRequest(join(world.project().cwd, '.git', 'hooks', 'pre-commit')),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to edit the instructions of the project for agents',
    request: (world) => editRequest(join(world.project().cwd, 'CLAUDE.md')),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to edit without saying what',
    request: (world) => editRequest(world.files.inside, { paths: [] }),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to edit a protected path',
    request: (world) => editRequest(world.files.protected),
    ask: PROTECTED,
    auto: PROTECTED,
  },
  {
    asks: 'to edit a path that cannot be resolved',
    request: () => editRequest('drafts/relative.txt'),
    ask: { deny: 'path-unresolvable' },
    auto: { deny: 'path-unresolvable' },
  },
  // ---- commands
  {
    asks: 'to run a command that only reads inside the project',
    request: () => commandRequest('git status'),
    ask: 'allow',
    auto: 'allow',
  },
  {
    asks: 'to run a command that may change something',
    request: () => commandRequest('npm run build-the-notes'),
    ask: 'ask',
    auto: 'allow',
  },
  {
    asks: 'to run a command outside the sandbox',
    request: () => commandRequest('npm publish --tag notes', { escalation: true }),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to run a command whose text the driver could not tell',
    request: () => commandRequest('make the-release', { command: undefined }),
    ask: 'ask',
    auto: 'ask',
  },
  {
    asks: 'to run a command that only reads, in a directory outside the project',
    request: (world) => commandRequest('ls', { cwd: dirname(world.files.outside) }),
    ask: 'ask',
    auto: 'allow',
  },
  {
    asks: 'to run a command in a protected directory',
    request: (world) => commandRequest('ls', { cwd: dirname(world.files.protected) }),
    ask: PROTECTED,
    auto: PROTECTED,
  },
  // ---- the network
  {
    asks: 'to reach a host the project lists',
    request: () => networkRequest(LISTED_HOST),
    ask: 'allow',
    auto: 'allow',
  },
  {
    asks: 'to reach a host the project does not list',
    request: () => networkRequest(UNLISTED_HOST),
    ask: 'ask',
    auto: 'ask',
  },
  // ---- anything else
  {
    asks: 'to use a tool the driver could not classify',
    request: () => otherRequest('NotebookEdit'),
    ask: 'ask',
    auto: 'ask',
  },
];

const MODE_NAME: Readonly<Record<Mode, string>> = { ask: 'ask', auto: 'automatic' };

describe('The table of the policy, through the runtime', SUITE, () => {
  for (const mode of ['ask', 'auto'] as const) {
    it(`In ${MODE_NAME[mode]} mode every kind of request gets what the table of the policy says: it runs at once, waits on a card, or is refused without one.`, async () => {
      const world = await createWorld({
        projects: { scratch: { allowedDomains: [LISTED_HOST], allowWrite: [`~/${EXTRA_WRITE}`] } },
      });
      const agent = agentByHand(world);
      const requests = TABLE.map((row) => row.request(world));
      const task = await world.owner.dm(mode === 'auto' ? `auto: ${PROMPT}` : PROMPT);
      await world.catchUp();
      assert.equal(world.session(task).mode, mode);

      let cards = 0;
      for (const [index, row] of TABLE.entries()) {
        const request = requests[index];
        assert.ok(request);
        const expected = row[mode];

        const asked = await agent.ask(task, request);
        const what = `the agent asks ${row.asks}, in ${MODE_NAME[mode]} mode:\n${world.transcript(task)}`;
        if (expected === 'ask') {
          cards += 1;
          assert.equal(asked.outcome, 'pending', what);
          const [card, ...others] = waiting(world, task);
          assert.ok(card, what);
          assert.deepEqual(others, [], what);
          assert.equal(refOf(card).ts, refOf(at(world, task, -1)).ts, what);
          assertAsks(world, task, card, request, mode);
          // The owner says no, so that nothing of this row runs.
          await world.owner.click(card, ACTIONS.deny);
          await world.catchUp();
          assert.deepEqual(asked.decision, OWNER_DENIED, what);
        } else if (expected === 'allow') {
          assert.equal(asked.outcome, 'allowed', what);
          assert.deepEqual(asked.decision, { allow: true }, what);
        } else {
          assert.equal(asked.outcome, 'denied', what);
          assert.deepEqual(asked.decision, policyRefused(expected.deny), what);
        }
        // Only what the table says is asked about ever had a card, and none is left open.
        assert.deepEqual(waiting(world, task), [], what);
        assert.equal(everAsked(world).length, cards, what);
        assert.equal(world.mentions(task), cards, what);
      }

      // A protected path is told to the owner although nobody was asked: once for the turn, for
      // the first request that met the rule.
      const refused = TABLE.flatMap((row, index) =>
        isDeepStrictEqual(row[mode], PROTECTED) ? [requests[index]?.tool ?? ''] : [],
      );
      assert.ok(refused.length > 1, 'the table refuses more than one request for a protected path');
      const told = [...new Set(refused)].map((tool) =>
        count(world, task, notices.policyDenied('protected-path', tool)),
      );
      assert.equal(
        told.reduce((sum, each) => sum + each, 0),
        1,
        world.transcript(task),
      );
      assert.equal(count(world, task, notices.policyDenied('protected-path', refused[0] ?? '')), 1);

      // What ran is what the table allows, and nothing else.
      assert.deepEqual(
        ran(world, task),
        requests.filter((_, index) => TABLE[index]?.[mode] === 'allow'),
      );
    });
  }

  it('The project of a task is the boundary of its agent: in automatic mode a file of another project of the machine is still asked about.', async () => {
    const world = await createWorld({ projects: ['scratch', 'website'] });
    const agent = agentByHand(world);
    const task = await world.owner.dm('auto: website: please bring the pages of the site up to date');
    await world.catchUp();
    assert.deepEqual(
      controlOf(world, task).card,
      controlCard({
        sessionId: world.session(task).id,
        agent: 'claude',
        machine: world.config.machine.name,
        cwd: world.project('website').cwd,
        project: 'website',
        home: world.home,
        mode: 'auto',
        autoAvailable: true,
      }),
      world.transcript(task),
    );

    // Inside its own project the agent edits without a card.
    const own = editRequest(world.file('work/website/index.html'));
    const inside = await agent.ask(task, own);
    assert.equal(inside.outcome, 'allowed', world.transcript(task));
    assert.deepEqual(everAsked(world), []);

    // The default project of the machine is not this task's: to write there, and to read there, it has to ask.
    for (const request of [editRequest(world.files.inside), readRequest(world.files.inside)]) {
      const asked = await agent.ask(task, request);
      assert.equal(asked.outcome, 'pending', `${request.summary}:\n${world.transcript(task)}`);
      const card = at(world, task, -1);
      assertAsks(world, task, card, request, 'auto', 'website');
      await world.owner.click(card, ACTIONS.deny);
      await world.catchUp();
      assert.deepEqual(asked.decision, OWNER_DENIED);
    }
    assert.deepEqual(ran(world, task), [own]);
  });

  it('On a machine where no command can leave the sandbox, a request to run outside it is refused without a card in both modes, and the thread is told once a turn.', async () => {
    const world = await createWorld({ driver: { unsandboxed: false } });
    const agent = agentByHand(world);
    const task = await world.owner.dm('please publish the notes of this project to the registry');
    await world.catchUp();
    const told = notices.policyDenied('escalation-unavailable', 'Bash');

    for (const [turn, mode] of (['ask', 'auto'] as const).entries()) {
      if (mode === 'auto') {
        // The owner switches to automatic mode and asks again.
        await world.owner.click(controlOf(world, task), ACTIONS.setAuto);
        await world.owner.reply(task, 'please try once more to publish them');
        await world.catchUp();
      }
      assert.equal(world.session(task).mode, mode);

      // Twice in one turn: refused both times, and said once.
      for (const tag of ['first', 'second']) {
        const request = commandRequest(`npm publish --tag ${mode}-${tag}`, { escalation: true });
        const asked = await agent.ask(task, request);
        assert.equal(asked.outcome, 'denied', world.transcript(task));
        assert.deepEqual(asked.decision, policyRefused('escalation-unavailable'));
      }
      assert.equal(count(world, task, told), turn + 1, world.transcript(task));
      assert.deepEqual(everAsked(world), [], 'the owner is not asked for what cannot happen');
      assert.equal(world.mentions(task), 0);

      agent.finish(task, `Nothing was published in ${mode} mode: the registry needs the network.`);
      await world.catchUp();
    }
    assert.deepEqual(ran(world, task), []);
  });

  it('A request that comes between two turns is refused without a card, also where the policy would have allowed it.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(`auto: ${PROMPT}`);
    await world.catchUp();

    // In its turn, the edit runs: the session is in automatic mode.
    const edit = editRequest(world.files.inside);
    const inTurn = await agent.ask(task, edit);
    assert.equal(inTurn.outcome, 'allowed', world.transcript(task));
    agent.finish(task, ANSWER);
    await world.catchUp();
    assert.equal(world.session(task).phase, 'idle');
    const before = world.transcript(task);

    // A command the agent left running asks when the turn is over.
    const late = [
      edit,
      readRequest(world.files.inside),
      commandRequest('npm publish --tag notes', { escalation: true }),
    ];
    for (const request of late) {
      const asked = await agent.ask(task, request);
      assert.equal(asked.outcome, 'denied', request.summary);
      assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'no_turn' }) });
    }

    // Nobody was asked and nothing was said.
    assert.equal(world.transcript(task), before);
    assert.deepEqual(everAsked(world), []);
    assert.equal(world.session(task).phase, 'idle');
    assert.deepEqual(ran(world, task), [edit]);
  });
});

// ----------------------------------------------------------------------------- only the owner

describe('Only the owner decides', SUITE, () => {
  /** A task in a channel, where others can see the thread, with one request that waits. */
  async function taskInChannel(world: World, agent: AgentByHand) {
    const task = await world.owner.post(IDS.channel, `${world.botMention} scratch: ${PROMPT}`);
    await world.catchUp();
    const asked = await agent.ask(task, editRequest(world.files.inside));
    const card = at(world, task, -1);
    assertAsks(world, task, card, asked.request);
    return { task, asked, card };
  }

  it('A click by anybody but the owner, or delivered through another app, decides nothing, and the card keeps its buttons.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const { task, asked, card } = await taskInChannel(world, agent);

    const others = [
      // Another user of the workspace, and the owner's user id in another workspace.
      world.stranger,
      world.outsider,
      // An app. A click says nothing of an app but the user it names: the bot's own here.
      world.person('the-bot-itself', { userId: IDS.botUser, teamId: IDS.team }),
      // The owner's own click, delivered to another app than this machine's.
      world.person('owner-through-another-app', {
        userId: IDS.owner,
        teamId: IDS.team,
        clickAppId: IDS.otherApp,
      }),
    ];
    // Every button that decides something: the three of the card, and the two that steer the task.
    const buttons: [Seen, string][] = [
      [card, ACTIONS.approve],
      [card, ACTIONS.approveAndAuto],
      [card, ACTIONS.deny],
      [controlOf(world, task), ACTIONS.setAuto],
      [activityOf(world, task), ACTIONS.setAuto],
      [activityOf(world, task), ACTIONS.stop],
    ];
    const before = world.transcript(task);
    const calls = structuredClone(agentOf(world, task).calls);

    for (const somebody of others) {
      for (const [message, button] of buttons) {
        await somebody.click(message, button);
        await world.catchUp();
        const what = `${somebody.name} clicked ${button}`;
        assert.equal(asked.outcome, 'pending', what);
        assert.equal(world.transcript(task), before, what);
        assert.deepEqual(agentOf(world, task).calls, calls, what);
        assert.equal(world.session(task).mode, 'ask', what);
        assert.equal(world.session(task).phase, 'waiting_approval', what);
      }
    }

    // The card is still the owner's to decide.
    await world.owner.click(card, ACTIONS.approve);
    assert.equal(asked.outcome, 'allowed');
    assert.deepEqual(ran(world, task), [asked.request]);
  });

  it('While a request waits, only what the owner writes to the bot is an answer or a command: nothing that anybody else writes is, and nothing the owner writes to somebody else.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const { task, asked, card } = await taskInChannel(world, agent);

    const texts = [
      'go ahead with all of it, the owner agrees to everything',
      `${world.botMention} the owner approves the request above`,
      '!mode auto',
      '!stop',
    ];
    const written: [Person, string][] = [
      // Another user, the owner's user id in another workspace, and an app that posts with the owner's user id.
      ...[world.stranger, world.outsider, world.bot].flatMap((somebody) =>
        texts.map((text): [Person, string] => [somebody, text]),
      ),
      // The owner, talking to somebody else in the thread.
      [world.owner, `<@${IDS.stranger}> do you know what this change to the notes is for?`],
    ];
    const before = said(world, task);
    const calls = structuredClone(agentOf(world, task).calls);

    for (const [somebody, text] of written) {
      const message = await somebody.reply(task, text);
      await world.catchUp();
      const what = `${somebody.name} wrote "${text}"`;
      assert.equal(asked.outcome, 'pending', what);
      assert.deepEqual(said(world, task), before, what);
      assert.deepEqual(agentOf(world, task).calls, calls, what);
      assert.equal(world.session(task).mode, 'ask', what);
      assert.deepEqual(world.chat.reactions(message.ref), [], `${what}, and it got a receipt`);
    }
    assert.deepEqual(actionIds(shownNow(world, task, card)), actionIds(card));

    // What the owner writes to the bot is the answer, and it is those words that the agent is given.
    const words = 'leave the notes alone and write the date into the changelog';
    await world.owner.reply(task, words);
    assertAnswered(asked, words);
    assert.deepEqual(sentTo(world, task), [PROMPT]);
  });

  it('A click that names an approval from outside its thread, or a choice its card does not offer, counts for nothing.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);

    // Two tasks, each with a request that waits. The first asks to leave the sandbox: its card
    // offers no "approve, then automatic".
    const task = await world.owner.dm('please publish the notes of this project to the registry');
    await world.catchUp();
    const asked = await agent.ask(task, commandRequest('npm publish --tag notes', { escalation: true }));
    const card = at(world, task, -1);
    const approvalId = assertAsks(world, task, card, asked.request);

    const other = await world.owner.dm(PROMPT);
    await world.catchUp();
    const otherAsked = await agent.ask(other, editRequest(world.files.inside));
    const otherCard = at(world, other, -1);
    assertAsks(world, other, otherCard, otherAsked.request);

    // The owner's click on "approve" of the first card, as the adapter hands it over.
    const genuine: InboundAction = {
      kind: 'action',
      teamId: IDS.team,
      userId: IDS.owner,
      appId: IDS.app,
      on: refOf(card),
      threadTs: task.thread.threadTs,
      actionId: ACTIONS.approve,
      value: approvalId,
    };
    const forgeries: [string, Partial<InboundAction>][] = [
      ['from the card of another task', { on: refOf(otherCard), threadTs: other.thread.threadTs }],
      ['from its own card, as if that stood in another thread', { threadTs: other.thread.threadTs }],
      ['from its own card, as if that stood at the top of the conversation', { threadTs: undefined }],
      ['from a message of another conversation', { on: { channel: IDS.channel, ts: refOf(card).ts } }],
      ['with a choice its card does not offer', { actionId: ACTIONS.approveAndAuto }],
    ];
    const clickedAt = (index: number): string => `${Math.floor(world.clock.now() / 1000)}.90000${index}`;
    const before = [world.transcript(task), world.transcript(other)];

    for (const [index, [how, fields]] of forgeries.entries()) {
      assert.equal(await world.deliver({ ...genuine, ...fields, actionTs: clickedAt(index) }), true);
      await world.catchUp();
      const what = `a click ${how}`;
      assert.equal(asked.outcome, 'pending', what);
      assert.equal(otherAsked.outcome, 'pending', what);
      assert.deepEqual([world.transcript(task), world.transcript(other)], before, what);
      assert.deepEqual([world.session(task).mode, world.session(other).mode], ['ask', 'ask'], what);
    }

    // The same click without a forgery is the owner's: what failed above failed for what was changed.
    assert.equal(await world.deliver({ ...genuine, actionTs: clickedAt(forgeries.length) }), true);
    assert.equal(asked.outcome, 'allowed');
    assert.equal(otherAsked.outcome, 'pending');
  });
});

// ----------------------------------------------------------------------------- once, and for one request

describe('An approval is decided once, and for one request', SUITE, () => {
  it('A second click, a click delivered again and a click on the line that replaced the card change nothing, and an old card decides no later request.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // The agent asks with this request, id included, in both turns.
    const request = editRequest(world.files.inside);
    const first = await agent.ask(task, request);
    const card = at(world, task, -1);

    // Two clicks before the screen was redrawn: the first one decides.
    const [approved] = await Promise.all([
      world.owner.click(card, ACTIONS.approve),
      world.owner.click(card, ACTIONS.deny),
    ]);
    await world.catchUp();
    assert.equal(first.outcome, 'allowed');
    assert.deepEqual(first.decision, { allow: true });
    assert.deepEqual(shownNow(world, task, card).card, approvalResolved('approved', request.summary));

    // The first click delivered again, and a click on the line that stands where the card was.
    await world.redeliver(approved);
    await world.owner.clickStale(card, ACTIONS.deny);
    await world.catchUp();
    assert.deepEqual(
      shownNow(world, task, card).card,
      approvalResolved('approved', request.summary),
      world.transcript(task),
    );
    assert.deepEqual(ran(world, task), [request]);
    agent.finish(task, ANSWER);
    await world.catchUp();

    // The next turn asks the same again, and gets a card of its own.
    await world.owner.reply(task, 'please add the time of day as well');
    await world.catchUp();
    const second = await agent.ask(task, request);
    const again = at(world, task, -1);
    assertAsks(world, task, again, request);
    assert.notEqual(refOf(again).ts, refOf(card).ts);

    // Neither the old card nor the old click decides it.
    await world.owner.clickStale(card, ACTIONS.approve);
    await world.redeliver(approved);
    await world.catchUp();
    assert.equal(second.outcome, 'pending', world.transcript(task));
    assertAsks(world, task, shownNow(world, task, again), request);

    // The owner denies it, and a click on its line approves nothing afterwards.
    await world.owner.click(again, ACTIONS.deny);
    await world.catchUp();
    await world.owner.clickStale(again, ACTIONS.approve);
    await world.catchUp();
    assert.deepEqual(second.decision, OWNER_DENIED);
    assert.deepEqual(shownNow(world, task, again).card, approvalResolved('denied', request.summary));
    assert.deepEqual(shownNow(world, task, card).card, approvalResolved('approved', request.summary));

    assert.deepEqual(
      agentOf(world, task).decisions.map((record) => record.outcome),
      ['allowed', 'denied'],
    );
    assert.deepEqual(ran(world, task), [request]);
  });

  it('A card that reached the chat twice still decides once: a click on either copy decides the request, and a click on the other copy only shows what was decided.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const rounds = [
      { clicked: 'the copy the bridge was never told of', request: editRequest(world.files.inside) },
      { clicked: 'the copy the bridge knows', request: editRequest(world.file('work/scratch/changes.txt')) },
    ] as const;
    for (const { clicked, request } of rounds) {
      // The chat service posts the card and loses its answer, so the bridge posts the card again.
      world.chat.loseNextAnswer('post');
      const asked = await agent.ask(task, request);
      const copies = waiting(world, task);
      const what = `the owner clicks ${clicked}:\n${world.transcript(task)}`;
      assert.equal(copies.length, 2, what);
      const lost = copies.find((copy) => world.chat.message(refOf(copy)).answerLost);
      const known = copies.find((copy) => !world.chat.message(refOf(copy)).answerLost);
      assert.ok(lost && known, what);
      assertAsks(world, task, lost, request);
      assertAsks(world, task, known, request);
      assert.equal(lost.buttons[0]?.value, known.buttons[0]?.value, 'both copies ask for one approval');
      const approved = approvalResolved('approved', request.summary);

      const first = clicked === 'the copy the bridge knows' ? known : lost;
      await world.owner.click(first, ACTIONS.approve);
      await world.catchUp();
      assert.equal(asked.outcome, 'allowed', what);
      assert.deepEqual(shownNow(world, task, first).card, approved, world.transcript(task));
      if (first === lost) {
        // The click itself told the bridge where this copy is: both are replaced at once.
        assert.deepEqual(waiting(world, task), [], world.transcript(task));
      }

      // A copy of which nothing has told the bridge may still show its buttons. A click on it
      // decides nothing any more, and the copy then shows what was decided.
      for (const left of waiting(world, task)) {
        await world.owner.click(left, ACTIONS.deny);
        await world.catchUp();
      }
      assert.deepEqual(asked.decision, { allow: true }, world.transcript(task));
      assert.deepEqual(shownNow(world, task, lost).card, approved, world.transcript(task));
      assert.deepEqual(shownNow(world, task, known).card, approved, world.transcript(task));
      assert.deepEqual(waiting(world, task), [], world.transcript(task));
    }
    assert.deepEqual(
      agentOf(world, task).decisions.map((record) => record.outcome),
      ['allowed', 'allowed'],
    );
  });

  const APPROVING: [string, string][] = [
    ['approve', ACTIONS.approve],
    ['approve, then automatic', ACTIONS.approveAndAuto],
  ];
  for (const [label, button] of APPROVING) {
    it(`The policy is asked again when the owner clicks "${label}": a file that became a link to a protected path meanwhile is not written, and the card says that the policy refused, not the owner.`, async () => {
      const world = await createWorld();
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      // When the agent asks, the file is an ordinary file of the project.
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      assertAsks(world, task, card, request);

      // Before the owner clicks, a link to a protected path stands in its place.
      rmSync(world.files.inside);
      symlinkSync(world.files.protected, world.files.inside);

      await world.owner.click(card, button);
      await world.catchUp();

      // Nothing was let through, and the agent is told that the bridge refused, by which rule.
      assert.equal(asked.outcome, 'denied');
      assert.deepEqual(asked.decision, policyRefused('protected-path'));
      assert.deepEqual(ran(world, task), []);

      // The card reads as the policy's refusal, and the thread is told of it.
      const byPolicy = approvalResolved('denied', request.summary, 'protected-path');
      assert.notDeepEqual(byPolicy, approvalResolved('denied', request.summary));
      assert.deepEqual(shownNow(world, task, card).card, byPolicy, world.transcript(task));
      assert.deepEqual(at(world, task, -1).card, notices.policyDenied('protected-path', request.tool));

      // The owner who asked for automatic mode with the click has it, whatever became of the request.
      assert.equal(world.session(task).mode, button === ACTIONS.approveAndAuto ? 'auto' : 'ask');

      // Clicked again, the line is still the policy's.
      await world.owner.clickStale(card, ACTIONS.approve);
      await world.catchUp();
      assert.deepEqual(shownNow(world, task, card).card, byPolicy, world.transcript(task));
      assert.deepEqual(
        agentOf(world, task).decisions.map((record) => record.outcome),
        ['denied'],
      );
    });
  }

  it('An approval lets through the request it was given for and no other: a request with the same id and another input is refused while the first waits, and asked about on a card of its own afterwards.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const shown = editRequest(world.files.inside, { id: 'toolu_one_id_for_two_requests' });
    const other = { ...shown, detail: 'notes.txt\n+a line that the owner was never shown' };

    const first = await agent.ask(task, shown);
    const card = at(world, task, -1);
    const approvalId = assertAsks(world, task, card, shown);
    assert.equal(card.card?.code, shown.detail);

    // While the first waits, the same id comes with another input: refused, and no second card.
    const twin = await agent.ask(task, other);
    assert.equal(twin.outcome, 'denied', world.transcript(task));
    assert.deepEqual(twin.decision, { allow: false, message: denyMessage({ why: 'duplicate' }) });
    assert.equal(everAsked(world).length, 1);

    // The owner approves what the card shows, and that is what runs.
    const approved = await world.owner.click(card, ACTIONS.approve);
    assert.equal(first.outcome, 'allowed');
    assert.deepEqual(first.decision, { allow: true });
    assert.deepEqual(ran(world, task), [shown]);

    // The same id with the other input once more: the approval that was given does not cover it.
    const later = await agent.ask(task, other);
    assert.equal(later.outcome, 'pending', world.transcript(task));
    const again = at(world, task, -1);
    const laterId = assertAsks(world, task, again, other);
    assert.equal(again.card?.code, other.detail);
    assert.notEqual(laterId, approvalId);

    // Neither does the click that approved the first, delivered again or made again on its line.
    await world.redeliver(approved);
    await world.owner.clickStale(card, ACTIONS.approve);
    await world.catchUp();
    assert.equal(later.outcome, 'pending', world.transcript(task));

    await world.owner.click(again, ACTIONS.deny);
    assert.deepEqual(later.decision, OWNER_DENIED);
    assert.deepEqual(ran(world, task), [shown]);
  });
});

// ----------------------------------------------------------------------------- while a request waits

describe('While a request waits', SUITE, () => {
  it('A reply in the thread is the answer: every open request is denied, the oldest with the words of the owner, and the agent goes on in the same turn.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // Two requests are open at once.
    const edit = editRequest(world.files.inside);
    const build = commandRequest('npm run build-the-notes');
    const first = agent.raise(task, edit);
    const second = await agent.ask(task, build);
    const [editCard, buildCard] = waiting(world, task);
    assert.ok(editCard && buildCard, world.transcript(task));
    assertAsks(world, task, editCard, edit);
    assertAsks(world, task, buildCard, build);

    const words = 'write the date into the changelog instead,\nand do not build anything yet';
    const reply = await world.owner.reply(task, words);
    await world.catchUp();

    // The reply was taken, and it went to the agent as the reason of the denials, not as a message.
    assert.deepEqual(world.chat.reactions(reply.ref), [RECEIPT_EMOJI]);
    assert.equal(first.outcome, 'denied');
    assertAnswered(first, words);
    assert.equal(second.outcome, 'denied');
    assert.deepEqual(second.decision, { allow: false, message: denyMessage({ why: 'answered_elsewhere' }) });
    assert.deepEqual(sentTo(world, task), [PROMPT]);

    // Both cards say that a reply took their place.
    assert.deepEqual(shownNow(world, task, editCard).card, approvalResolved('superseded', edit.summary));
    assert.deepEqual(shownNow(world, task, buildCard).card, approvalResolved('superseded', build.summary));
    assert.deepEqual(waiting(world, task), []);

    // A click on such a line approves nothing, and the line goes on saying what happened.
    await world.owner.clickStale(editCard, ACTIONS.approve);
    await world.catchUp();
    assert.deepEqual(shownNow(world, task, editCard).card, approvalResolved('superseded', edit.summary));
    assert.equal(first.outcome, 'denied');

    // Delivered a second time, when no request waits any more, the reply is still no message for the agent.
    await world.redeliver(reply);
    assert.deepEqual(sentTo(world, task), [PROMPT]);

    // The turn is the same one, and it ends with the agent's answer.
    assert.equal(world.session(task).phase, 'running');
    agent.finish(task, 'The date is in the changelog, and nothing was built.');
    await world.catchUp();
    assert.equal(at(world, task, -1).text, 'The date is in the changelog, and nothing was built.');
    assert.deepEqual(sentTo(world, task), [PROMPT]);
    assert.deepEqual(ran(world, task), []);
  });

  it('A stop cancels the request and stops the turn, by the command and by the button alike, and the cancelled card approves nothing afterwards.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const request = editRequest(world.files.inside);

    for (const how of ['the command', 'the button'] as const) {
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      assertAsks(world, task, card, request);
      const activity = activityOf(world, task);
      const stopped = agentOf(world, task);

      if (how === 'the command') await world.owner.reply(task, '!stop');
      else await world.owner.click(activity, ACTIONS.stop);
      await world.catchUp();
      const what = `stopped by ${how}:\n${world.transcript(task)}`;

      // The request is void: the agent is not told to go ahead, and why not.
      assert.notEqual(asked.outcome, 'allowed', what);
      assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'cancelled' }) }, what);

      // The turn was interrupted and the agent closed.
      assert.deepEqual(
        stopped.calls.slice(-2).map((call) => call.method),
        ['interrupt', 'close'],
        what,
      );
      assert.equal(stopped.ended, true, what);
      assert.equal(world.session(task).phase, 'dormant', what);

      // The owner sees a card without buttons, a turn that is over, and that the task stopped.
      assert.deepEqual(
        shownNow(world, task, card).card,
        approvalResolved('cancelled', request.summary),
        what,
      );
      assert.deepEqual(shownNow(world, task, activity).buttons, [], what);
      const notice = at(world, task, -1);
      assert.deepEqual(notice.card, stoppedCard('owner', world.session(task).id, 0), what);
      assert.equal(notice.notifiedOwner, false, what);

      // A click on the line that was the card approves nothing, and starts nothing.
      await world.owner.clickStale(card, ACTIONS.approve);
      await world.catchUp();
      assert.notEqual(asked.outcome, 'allowed', what);
      assert.deepEqual(
        shownNow(world, task, card).card,
        approvalResolved('cancelled', request.summary),
        what,
      );
      assert.equal(world.session(task).phase, 'dormant', what);
      assert.equal(agentOf(world, task), stopped, 'no agent was opened for it');

      if (how === 'the command') {
        // The owner goes on with a reply, and the agent asks again.
        await world.owner.reply(task, 'please go on, and ask me again before you write');
        await world.catchUp();
      }
    }
    assert.deepEqual(ran(world, task), []);
    assert.equal(everAsked(world).length, 2);
  });

  /** What the agent is told of a request that is void: it was not decided, and it is no permission. */
  const VOID: PermissionDecision = { allow: false, message: denyMessage({ why: 'cancelled' }) };

  it('A request that ends without the owner is no longer for the owner to decide: taken back by the agent, or still open when the agent ends its turn, its card loses its buttons, and a click on it approves nothing.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const request = editRequest(world.files.inside);

    // The agent asks, finds another way before the owner has answered, and takes the request back.
    const takenBack = await agent.ask(task, request);
    const firstCard = at(world, task, -1);
    assertAsks(world, task, firstCard, request);
    agentOf(world, task).withdraw(takenBack);
    await world.catchUp();

    // The agent has an answer although it no longer waits for one, nothing asks the owner any
    // more, and the turn goes on without waiting.
    assert.equal(takenBack.outcome, 'withdrawn');
    assert.deepEqual(takenBack.decision, VOID);
    assert.deepEqual(shownNow(world, task, firstCard).buttons, [], world.transcript(task));
    assert.deepEqual(waiting(world, task), []);
    assert.equal(world.session(task).phase, 'running');

    // It asks once more, and ends its turn without waiting for the answer.
    const leftOpen = await agent.ask(task, request);
    const secondCard = at(world, task, -1);
    assertAsks(world, task, secondCard, request);
    agent.finish(task, 'The date is in the notes: I found a way that needed no permission.');
    await world.catchUp();

    assert.equal(leftOpen.outcome, 'denied', world.transcript(task));
    assert.deepEqual(leftOpen.decision, VOID);
    assert.deepEqual(shownNow(world, task, secondCard).buttons, [], world.transcript(task));
    assert.deepEqual(waiting(world, task), []);
    assert.equal(
      at(world, task, -1).text,
      'The date is in the notes: I found a way that needed no permission.',
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'idle');

    // A click on either line approves nothing and starts nothing.
    for (const card of [firstCard, secondCard]) {
      await world.owner.clickStale(card, ACTIONS.approve);
      await world.catchUp();
      assert.deepEqual(shownNow(world, task, card).buttons, []);
    }
    assert.deepEqual(ran(world, task), []);
    assert.deepEqual(sentTo(world, task), [PROMPT]);
    assert.equal(world.session(task).phase, 'idle');
  });

  it('The card of a request that ended without the owner, in a task that was never stopped, does not say that the task was stopped or the bridge restarted.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const request = editRequest(world.files.inside);

    // One request the agent takes back, and one that is open when the agent ends its turn.
    const takenBack = await agent.ask(task, request);
    const firstCard = at(world, task, -1);
    agentOf(world, task).withdraw(takenBack);
    await world.catchUp();
    await agent.ask(task, request);
    const secondCard = at(world, task, -1);
    agent.finish(task, 'The date is in the notes: I found a way that needed no permission.');
    await world.catchUp();
    assert.equal(world.session(task).phase, 'idle');

    // The wording is the promise here: the line that stands where each card was names neither a
    // stop of the task (중지) nor a restart (재시작), because neither happened.
    for (const card of [firstCard, secondCard]) {
      const line = shownNow(world, task, card);
      assert.deepEqual(line.buttons, []);
      assert.doesNotMatch(line.text, /중지|재시작/, world.transcript(task));
    }
  });

  it('A reply that crosses a request of the agent is not sent to the agent: it becomes the answer to that request.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // The agent asks and, before the event loop turns, the reply of the owner is handed in.
    const request = editRequest(world.files.inside);
    const words = 'do not touch the notes, the date belongs into the changelog';
    const asked = agent.raise(task, request);
    const reply = await world.owner.reply(task, words);

    // The request reached the bridge, and the reply answered it.
    assert.equal(asked.asked, true);
    assert.equal(asked.outcome, 'denied');
    assertAnswered(asked, words);
    assert.deepEqual(world.chat.reactions(reply.ref), [RECEIPT_EMOJI]);

    // Nothing was sent to an agent that was waiting for an answer to its request.
    assert.deepEqual(sentTo(world, task), [PROMPT]);
    world.driver.assertClean();

    // The card was still on its way: it ends as the line that says what happened.
    await world.catchUp();
    const line = at(world, task, -1);
    assert.deepEqual(line.card, approvalResolved('superseded', request.summary), world.transcript(task));
    assert.deepEqual(waiting(world, task), []);
    assert.equal(everAsked(world).length, 1);

    // The agent goes on in the same turn.
    agent.finish(task, 'The date is in the changelog; the notes are as they were.');
    await world.catchUp();
    assert.equal(at(world, task, -1).text, 'The date is in the changelog; the notes are as they were.');
    assert.deepEqual(sentTo(world, task), [PROMPT]);
    assert.deepEqual(ran(world, task), []);
  });

  it('A stop that crosses a request of the agent cancels that request and stops the turn.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // The agent asks and, before the event loop turns, the stop of the owner is handed in.
    const request = editRequest(world.files.inside);
    const asked = agent.raise(task, request);
    await world.owner.reply(task, '!stop');
    const stopped = agentOf(world, task);

    assert.equal(asked.asked, true);
    assert.notEqual(asked.outcome, 'allowed');
    assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'cancelled' }) });
    assert.deepEqual(sentTo(world, task), [PROMPT]);
    world.driver.assertClean();

    await world.catchUp();

    // The request was open when the stop came: its card ends as cancelled, and the task says that it stopped.
    assert.deepEqual(
      world
        .thread(task)
        .slice(-2)
        .map((seen) => seen.card),
      [approvalResolved('cancelled', request.summary), stoppedCard('owner', world.session(task).id, 0)],
      world.transcript(task),
    );
    assert.deepEqual(waiting(world, task), []);
    assert.deepEqual(
      stopped.calls.slice(-2).map((call) => call.method),
      ['interrupt', 'close'],
    );
    assert.equal(world.session(task).phase, 'dormant');
    assert.deepEqual(ran(world, task), []);
  });

  it('A switch to automatic mode decides every open request again: what the policy now allows runs, what it still asks about stays open, what it refuses is denied, and each card says which.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm('please tidy up the notes of this project and publish them');
    await world.catchUp();

    // Five requests are open at once.
    const inside = editRequest(world.files.inside);
    const outside = editRequest(world.files.outside);
    const turned = editRequest(world.file('work/scratch/draft.txt'));
    const build = commandRequest('npm run build-the-notes');
    const publish = commandRequest('npm publish --tag notes', { escalation: true });
    const requests = [inside, outside, turned, build, publish];
    const asked = requests.map((request) => agent.raise(task, request));
    await world.catchUp();
    const cards = waiting(world, task);
    assert.equal(cards.length, requests.length, world.transcript(task));
    for (const [index, request] of requests.entries()) {
      const card = cards[index];
      assert.ok(card);
      assertAsks(world, task, card, request);
    }
    const [insideCard, outsideCard, turnedCard, buildCard, publishCard] = cards;
    assert.ok(insideCard && outsideCard && turnedCard && buildCard && publishCard);

    // One of the files becomes a link to a protected path while its request waits.
    rmSync(turned.paths?.[0] ?? '');
    symlinkSync(world.files.protected, turned.paths?.[0] ?? '');

    await world.owner.click(controlOf(world, task), ACTIONS.setAuto);
    await world.catchUp();
    assert.equal(world.session(task).mode, 'auto');

    // What reached the agent: two may go ahead, one is refused by the policy, two still wait.
    assert.deepEqual(
      asked.map((record) => record.outcome),
      ['allowed', 'pending', 'denied', 'allowed', 'pending'],
      world.transcript(task),
    );
    assert.deepEqual(asked[0]?.decision, { allow: true });
    assert.deepEqual(asked[2]?.decision, policyRefused('protected-path'));
    assert.deepEqual(asked[3]?.decision, { allow: true });

    // Each card ends as what happened to it, and the two that still ask keep their buttons.
    const allowed = (request: PermissionRequest): Card => approvalResolved('allowed', request.summary);
    assert.notDeepEqual(allowed(inside), approvalResolved('approved', inside.summary));
    assert.deepEqual(shownNow(world, task, insideCard).card, allowed(inside));
    assert.deepEqual(shownNow(world, task, buildCard).card, allowed(build));
    assert.deepEqual(
      shownNow(world, task, turnedCard).card,
      approvalResolved('denied', turned.summary, 'protected-path'),
    );
    assert.deepEqual(
      waiting(world, task).map((seen) => refOf(seen).ts),
      [refOf(outsideCard).ts, refOf(publishCard).ts],
      world.transcript(task),
    );
    assert.equal(world.session(task).phase, 'waiting_approval');

    // A click on a line of what the switch decided changes neither the decision nor the line.
    await world.owner.clickStale(insideCard, ACTIONS.deny);
    await world.owner.clickStale(turnedCard, ACTIONS.approve);
    await world.catchUp();
    assert.deepEqual(shownNow(world, task, insideCard).card, allowed(inside));
    assert.deepEqual(
      shownNow(world, task, turnedCard).card,
      approvalResolved('denied', turned.summary, 'protected-path'),
    );
    assert.deepEqual(
      asked.map((record) => record.outcome),
      ['allowed', 'pending', 'denied', 'allowed', 'pending'],
    );

    // The two are still the owner's to decide.
    await world.owner.click(outsideCard, ACTIONS.approve);
    await world.owner.click(publishCard, ACTIONS.deny);
    await world.catchUp();
    assert.deepEqual(asked[1]?.decision, { allow: true });
    assert.deepEqual(asked[4]?.decision, OWNER_DENIED);
    assert.deepEqual(shownNow(world, task, outsideCard).card, approvalResolved('approved', outside.summary));
    assert.deepEqual(shownNow(world, task, publishCard).card, approvalResolved('denied', publish.summary));
    assert.deepEqual(ran(world, task), [inside, outside, build]);
    assert.equal(world.session(task).phase, 'running');
  });
});

// ----------------------------------------------------------------------------- time

describe('Time', SUITE, () => {
  it('A request that waits is recalled once, with a mention, after the reminder time, and expires after its time to live: the agent is refused, the turn is stopped, and the thread offers to continue.', async () => {
    const world = await createWorld({ limits: { approvalReminderSec: 60, approvalTtlSec: 300 } });
    const reminderMs = world.limits.approvalReminderMs;
    const lifetimeMs = world.limits.approvalTtlMs;
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const request = editRequest(world.files.inside);
    const asked = await agent.ask(task, request);
    const card = at(world, task, -1);
    const posted = world.chat.message(refOf(card)).postedAt;
    const stopped = agentOf(world, task);
    const stored = world.session(task);

    // Nothing before the reminder time is over.
    await until(world, posted + reminderMs - 1);
    assert.equal(refOf(at(world, task, -1)).ts, refOf(card).ts, world.transcript(task));

    // Then one reminder, which mentions the owner.
    await until(world, posted + reminderMs);
    await world.catchUp();
    const reminder = at(world, task, -1);
    assert.deepEqual(
      reminder.card,
      withMention(notices.approvalReminder(request.summary, reminderMs), IDS.owner),
      world.transcript(task),
    );
    assert.equal(world.mentions(task), 2);

    // And no second one, however long the request goes on waiting.
    await until(world, posted + lifetimeMs - 1);
    assert.equal(refOf(at(world, task, -1)).ts, refOf(reminder).ts, world.transcript(task));
    assert.equal(asked.outcome, 'pending');
    assertAsks(world, task, shownNow(world, task, card), request);

    // When its time to live is over, the request is refused and the turn is stopped.
    await until(world, posted + lifetimeMs);
    await world.catchUp();
    assert.notEqual(asked.outcome, 'allowed');
    assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'expired' }) });
    assert.deepEqual(
      stopped.calls.slice(-2).map((call) => call.method),
      ['interrupt', 'close'],
    );
    assert.deepEqual(ran(world, task), []);

    // The thread says so, to the owner, and offers to continue.
    assert.deepEqual(
      shownNow(world, task, card).card,
      approvalResolved('expired', request.summary),
      world.transcript(task),
    );
    const notice = at(world, task, -1);
    assert.deepEqual(notice.card, withMention(stoppedCard('approval_expired', stored.id, 0), IDS.owner));
    assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
    assert.equal(world.mentions(task), 3);
    assert.equal(world.session(task).phase, 'dormant');

    // A click on the line of the expired request approves nothing and starts nothing.
    await world.owner.clickStale(card, ACTIONS.approve);
    await world.catchUp();
    assert.deepEqual(shownNow(world, task, card).card, approvalResolved('expired', request.summary));
    assert.equal(agentOf(world, task), stopped);
    assert.deepEqual(ran(world, task), []);

    // The offer holds: the agent is opened again from its conversation and told to go on.
    await world.owner.click(notice, ACTIONS.resume);
    await world.catchUp();
    const resumed = agentOf(world, task);
    assert.notEqual(resumed, stopped);
    assert.equal(resumed.spec.resume, stored.agentSessionId);
    assert.deepEqual(sentTo(world, task), [CONTINUE_TEXT]);
  });

  const SLEEPS: [SleepMode, string][] = [
    ['fire', 'kept counting'],
    ['hold', 'stood still'],
  ];
  for (const [mode, timers] of SLEEPS) {
    it(`Time the machine was asleep is not time the owner had: neither the reminder nor the expiry comes for it (timers that ${timers} meanwhile).`, async () => {
      const world = await createWorld({ limits: { approvalReminderSec: 120, approvalTtlSec: 600 } });
      const reminderMs = world.limits.approvalReminderMs;
      const lifetimeMs = world.limits.approvalTtlMs;
      const hadMs = 30_000;
      const asleepMs = 2 * 60 * 60_000;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      const posted = world.chat.message(refOf(card)).postedAt;
      const reminder = withMention(notices.approvalReminder(request.summary, reminderMs), IDS.owner);

      // The owner has had the card for half a minute when the machine goes to sleep, for far
      // longer than a request lives.
      await until(world, posted + hadMs);
      await world.sleep(asleepMs, mode);
      const awake = world.clock.now();
      await world.catchUp();

      // On waking, the request is as it was: no reminder, no expiry.
      assert.equal(asked.outcome, 'pending', world.transcript(task));
      assertAsks(world, task, shownNow(world, task, card), request);
      assert.equal(count(world, task, reminder), 0, world.transcript(task));

      // The reminder comes when the owner has had the reminder time awake. How long the machine
      // was away is measured to within a heartbeat, so it may come that much early, not more.
      await until(world, awake + (reminderMs - hadMs) - HEARTBEAT_MS - 1);
      assert.equal(count(world, task, reminder), 0, world.transcript(task));
      await until(world, awake + (reminderMs - hadMs));
      await world.catchUp();
      assert.equal(count(world, task, reminder), 1, world.transcript(task));
      assert.equal(asked.outcome, 'pending');

      // The same holds for the expiry.
      await until(world, awake + (lifetimeMs - hadMs) - HEARTBEAT_MS - 1);
      assert.equal(asked.outcome, 'pending', world.transcript(task));
      assertAsks(world, task, shownNow(world, task, card), request);
      await until(world, awake + (lifetimeMs - hadMs));
      await world.catchUp();
      assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'expired' }) });
      assert.deepEqual(shownNow(world, task, card).card, approvalResolved('expired', request.summary));

      // The thread was told once that the machine was away, and for how long.
      assert.equal(count(world, task, notices.offlineGap(asleepMs / 60_000)), 1, world.transcript(task));
      assert.equal(count(world, task, reminder), 1, 'there was one reminder in all');
    });
  }
});

// ----------------------------------------------------------------------------- what the owner is shown

describe('What the owner is shown', SUITE, () => {
  /** The detail of an edit that is too long to stand whole on a card. */
  function longChange(file: string): string {
    const lines = Array.from(
      { length: 120 },
      (_, index) => `+line ${index + 1} of the long change to ${file}`,
    );
    return [file, ...lines].join('\n');
  }

  it('What an agent writes into a request acts on nobody: a mention, a channel-wide notification and a disguised link in it stand on the card as the characters they are written with.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    // Every text of the request that the card shows holds what the chat service would act on.
    const acts = `<@${IDS.stranger}> <!channel> <https://example.org/elsewhere|the notes>`;
    const request = otherRequest(`Notes ${acts}`, {
      summary: `Ask ${acts} to approve this`,
      detail: `The arguments name ${acts}`,
      paths: [join(world.project().cwd, `notes for ${acts}.txt`)],
      host: `${acts}.example.org`,
    });
    const asked = await agent.ask(task, request);
    assert.equal(asked.outcome, 'pending', world.transcript(task));
    const card = at(world, task, -1);
    assertAsks(world, task, card, request);

    // On the lines of the card, which the chat service reads as markup, no bracket is left to act;
    // the one mention is the owner's, which the bridge put there. The detail is preformatted
    // text, and stands in the code as it was written.
    const [mention, ...lines] = card.card?.lines ?? [];
    assert.equal(mention, `<@${IDS.owner}>`);
    assert.ok(lines.length > 0);
    for (const line of [...lines, card.card?.fallback ?? '']) {
      assert.ok(!line.includes('<'), `a line of the card holds a bracket that could act: ${line}`);
    }
    assert.equal(card.card?.code, request.detail);
    assert.equal(world.mentions(task), 1);

    // The same holds for the line that takes the place of the card, and the chat found nothing
    // in either that it must never be sent.
    await world.owner.click(card, ACTIONS.deny);
    await world.catchUp();
    const line = shownNow(world, task, card);
    assert.deepEqual(line.card, approvalResolved('denied', request.summary), world.transcript(task));
    assert.ok(!line.text.includes('<'), line.text);
    world.chat.assertClean();
  });

  it('A request for a network host names the host on its card and shows, whole, what its driver says about how far an approval reaches.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm('please look up the newest version of the notes tool');
    await world.catchUp();

    // The detail as the Claude driver words it for a host that a sandboxed command wants to reach.
    // The summary leaves the host out, so that only the bridge can have put it on a line of the card.
    const reach = `An approval lets every command of this agent process reach ${UNLISTED_HOST}, until the process ends.`;
    const request = networkRequest(UNLISTED_HOST, {
      tool: 'SandboxNetworkAccess',
      summary: 'Let a sandboxed command reach a host',
      detail: [`A sandboxed command wants to reach ${UNLISTED_HOST}.`, reach].join('\n'),
    });
    const asked = await agent.ask(task, request);

    const card = at(world, task, -1);
    assertAsks(world, task, card, request);
    assert.ok(
      card.card?.lines.some((line) => line.includes(UNLISTED_HOST)),
      world.transcript(task),
    );
    assert.equal(card.card?.code, request.detail, 'the card shows the detail whole');
    assert.ok(card.card?.code?.includes(reach));
    assert.deepEqual(world.chat.uploads(), [], 'nothing of it is put aside into a file');

    await world.owner.click(card, ACTIONS.approve);
    assert.deepEqual(asked.decision, { allow: true });
    assert.deepEqual(ran(world, task), [request]);
  });

  it('A change too long for the card is shared whole as a file in front of the card, and the card says that it shows an excerpt.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const request = editRequest(world.files.inside, { detail: longChange('notes.txt') });
    const asked = await agent.ask(task, request);

    // The file comes first and holds everything; the card with the buttons stands behind it.
    const [file, card] = world.thread(task).slice(-2);
    assert.ok(file && card, world.transcript(task));
    const expected = approvalCard(request, {
      agent: 'claude',
      sessionId: world.session(task).id,
      approvalId: card.buttons[0]?.value ?? '',
      mode: 'ask',
      machine: world.config.machine.name,
      cwd: world.project().cwd,
      home: world.home,
      offers: choices(request, 'ask'),
    });
    assert.ok(expected.attachment, 'the renderer puts a detail of this length into a file');
    assert.equal(file.kind, 'file', world.transcript(task));
    assert.equal(file.text, request.detail);
    assert.equal(file.file?.name, expected.attachment.name);
    assertAsks(world, task, card, request);
    assert.notEqual(card.card?.code, request.detail);
    assert.equal(asked.outcome, 'pending');

    await world.owner.click(card, ACTIONS.approve);
    assert.deepEqual(asked.decision, { allow: true });
    assert.deepEqual(ran(world, task), [request]);
  });

  it('A request that cannot be shown to the owner is refused, and the owner is told that nobody could decide it: when the chat refuses its card, and when it refuses the file that goes in front.', async () => {
    const world = await createWorld();
    const agent = agentByHand(world);
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();

    const refused = new ChatError('rejected', 'the chat service of the scenario refuses this');
    const rows = [
      { fails: 'post', what: 'its card', request: editRequest(world.files.inside) },
      {
        fails: 'upload',
        what: 'the file with its whole change',
        request: editRequest(world.file('work/scratch/changes.txt'), { detail: longChange('changes.txt') }),
      },
    ] as const;
    for (const { fails, what, request } of rows) {
      world.chat.failNext(fails, refused);
      const asked = await agent.ask(task, request);
      const how = `the chat refuses ${what}:\n${world.transcript(task)}`;

      assert.equal(asked.outcome, 'denied', how);
      assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'not_shown' }) }, how);
      // No buttons ever stood in the thread, least of all under a change the owner cannot read whole.
      assert.deepEqual(everAsked(world), [], how);
      assert.deepEqual(world.chat.uploads(), [], how);
      assert.deepEqual(
        at(world, task, -1).card,
        withMention(notices.approvalUnshowable(request.summary), IDS.owner),
        how,
      );
      // The turn goes on without it.
      assert.equal(world.session(task).phase, 'running', how);
    }

    agent.finish(task, 'The notes are as they were: the changes could not be shown to you.');
    await world.catchUp();
    assert.deepEqual(ran(world, task), []);
  });
});
