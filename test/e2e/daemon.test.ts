import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import {
  ACTIONS,
  approvalResolved,
  controlCard,
  endedActivity,
  finishedActivity,
  projectChoiceCard,
  projectChoiceEnded,
  restartCard,
  stoppedCard,
  withMention,
} from '../../src/core/render.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import { STOP_DEADLINE_MS } from '../../src/daemon.ts';
import {
  call,
  descendantsOf,
  type FakeReply,
  type FakeToolUse,
  type ProcessRow,
  processTable,
  type SeenToolResult,
  sandboxedNoOpRuns,
  sandboxLeftoversIn,
  say,
  skipUnless,
  uniqueSleep,
} from '../fakes/fake-anthropic.ts';
import { APP_TOKEN, BOT_TOKEN, IDS, installLoopbackGuard } from '../fakes/fake-slack.ts';
import {
  Bench,
  contentShown,
  type Daemon,
  MACHINE_NAME,
  type Machine,
  OTHER_TEAM,
  PLANTED_KEY,
  PROCESSES_EVERY_MS,
  PROJECT_ALIAS,
  REPOSITORY,
  SECOND_ALIAS,
  type Shown,
  shownAs,
  type Typed,
  VERSION,
  WAIT_MS,
} from './bridge.ts';

// The bridge as one process, seen from outside: `test/e2e/entry.ts` runs the real daemon with the
// real Slack adapter, the real Claude driver and its binary, the real state file, log and health
// file, against a fake Slack and a fake model on 127.0.0.1. Nothing here may reach a real
// service. In this process every connection that is not loopback is refused and counted; a daemon
// refuses the same and says so on its error output; and an agent gets an environment that names
// the fake model and no credential, and every scenario with an agent asserts that the fake
// received the model traffic.
installLoopbackGuard();

const bench = new Bench();
after(async () => {
  try {
    await bench.assertNothingLeft();
  } finally {
    // A handle that was left open would keep this process alive for ever, and a daemon that could
    // not be ended is such a handle: it stops when this process is gone, and this process would
    // wait for it. Fail instead of hanging, whatever the account above said. The timer itself
    // does not keep the process alive.
    setTimeout(() => {
      console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
      process.exit(1);
    }, 5000).unref();
  }
});

/**
 * The daemon asks the system at its start whether the sandbox works, as it does in production,
 * and starts no agent where it does not: every scenario with an agent needs the OS sandbox. Where
 * the sandbox is required (CI) such a scenario runs and fails instead of being skipped.
 */
const needsSandbox = skipUnless(sandboxedNoOpRuns(), 'the OS sandbox');

/** A scenario with an agent ends in a few seconds; one that is stuck fails instead of hanging. */
const AGENT = { timeout: 90_000, skip: needsSandbox } as const;
/** A scenario in which no agent is started. */
const NO_AGENT = { timeout: 60_000 } as const;

/**
 * How a daemon ends, as the service manager sees it. The numbers are written out here: they are
 * what the world outside the bridge goes by, and must not change because a constant did.
 */
const STOPPED_IN_ORDER = { code: 0, signal: null };
const FAILED = { code: 1, signal: null };
const ANOTHER_ONE_RUNS = { code: 3, signal: null };

/**
 * The reaction that tells the owner that this machine has their message. Written out for the same
 * reason: it is what the owner goes by.
 */
const RECEIPT = 'eyes';

// ----------------------------------------------------------------------------- helpers

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Whether a message shows a button at this moment. */
const offers =
  (actionId: string) =>
  (message: Shown): boolean =>
    message.buttons.some((button) => button.actionId === actionId);

/** The message of a thread that offers a button, once there is one. */
function messageOffering(machine: Machine, task: Typed, actionId: string, what: string): Promise<Shown> {
  return machine.until(() => machine.chat.thread(task).find(offers(actionId)), what);
}

/** The Markdown message of a thread, which is the answer of the agent, once it is there. */
function answerIn(machine: Machine, task: Typed): Promise<Shown> {
  return machine.until(() => machine.chat.thread(task).find((message) => message.markdown), 'the answer');
}

/** A message as it stands once it offers no button any more. */
function withoutButtons(machine: Machine, message: Shown, what: string): Promise<Shown> {
  return machine.until(() => {
    const now = machine.chat.message(message.ts);
    return now !== undefined && now.buttons.length === 0 ? now : undefined;
  }, what);
}

/** The result of a tool call as the model was told it, once a request of the agent carries it. */
function resultSeenByModel(machine: Machine, toolUse: FakeToolUse): Promise<SeenToolResult> {
  return machine.until(
    () =>
      machine.model
        .modelRequests()
        .map((request) => request.view?.resultOf(toolUse))
        .find((result) => result !== undefined),
    `the result of ${toolUse.name} to reach the model`,
  );
}

/** Whether a message shows exactly what a card shows once the adapter has sent it. */
function showsCard(message: Shown | undefined, card: Parameters<typeof shownAs>[0]): boolean {
  return message !== undefined && isDeepStrictEqual(contentShown(message), shownAs(card));
}

/** How the fallback of an activity message begins once its turn has completed: the word for that outcome. */
const COMPLETED =
  finishedActivity({
    outcome: 'completed',
    durationMs: 0,
    stepCount: 0,
    inputTokens: 0,
    outputTokens: 0,
  }).fallback.split(' · ', 1)[0] ?? '';

/** The agent of a daemon among the processes below it: the child that leads a process group of its own. */
function agentOf(daemon: Daemon, below: readonly ProcessRow[]): ProcessRow | undefined {
  return below.find((row) => row.ppid === daemon.pid && row.pgid === row.pid);
}

/** The rows of `processes` that are in the process table now, each as a process id and a command. */
function stillRunning(processes: readonly ProcessRow[]): string[] {
  const table = processTable();
  return processes
    .filter((old) => table.some((row) => row.pid === old.pid && row.command === old.command))
    .map((row) => `${row.pid} ${row.command.slice(0, 80)}`);
}

/** What a daemon that printed one line and nothing else wrote: the line, as it is. */
function printed(line: string): string {
  return `${line}\n`;
}

/** The process the lock of a machine names; undefined when there is no lock that names one. */
function lockHolder(machine: Machine): number | undefined {
  try {
    const lock: unknown = JSON.parse(readFileSync(machine.files.lock, 'utf8'));
    const pid = typeof lock === 'object' && lock !== null ? (lock as { pid?: unknown }).pid : undefined;
    return typeof pid === 'number' ? pid : undefined;
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------------------- tasks

describe('The daemon with a task of its owner', () => {
  it('A direct message of the owner is received, worked on and answered in its thread.', AGENT, async (t) => {
    const prompt = 'Please greet the owner, owl-4711.';
    const greeting = 'Greetings from the fake model, heron-0815.';
    const machine = await bench.machine(t);
    // The model answers when the scenario has seen the turn in progress.
    const reply = deferred<FakeReply>();
    machine.script(() => reply.promise);
    const daemon = await machine.start();

    const task = await machine.owner.dm(prompt);

    // The receipt, the header of the session, and the message of the turn in progress.
    await machine.until(() => machine.chat.reactions(task).length > 0, 'the receipt');
    const asked = await machine.until(() => machine.model.modelRequests()[0], 'the model to be asked');
    const activity = await messageOffering(machine, task, ACTIONS.stop, 'the activity message');
    assert.deepEqual(machine.chat.reactions(task), [RECEIPT]);
    assert.ok(asked.view?.has(prompt), 'the model was asked what the owner typed');
    const begun = machine.session();
    assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
    const [control, second] = machine.chat.thread(task);
    assert.ok(
      showsCard(
        control,
        controlCard({
          sessionId: begun.id,
          agent: 'claude',
          machine: MACHINE_NAME,
          cwd: machine.project,
          project: PROJECT_ALIAS,
          home: machine.home,
          mode: 'ask',
          autoAvailable: true,
        }),
      ),
      machine.report(),
    );
    assert.equal(second?.ts, activity.ts, 'the activity message follows the header');

    reply.resolve(say(greeting));

    // The answer stands in the thread, and the activity message has ended with the turn.
    const answer = await answerIn(machine, task);
    const ended = await withoutButtons(machine, activity, 'the activity message to end');
    assert.equal(answer.text, greeting);
    assert.ok(COMPLETED !== '' && ended.text.startsWith(COMPLETED), ended.text);
    assert.deepEqual(
      machine.chat.thread(task).map((message) => message.ts),
      [control?.ts, activity.ts, answer.ts],
      machine.report(),
    );
    machine.model.assertReceivedModelRequest();

    // The state file holds the session at rest, and the health file the daemon that runs.
    const record = await machine.until(() => {
      const now = machine.session();
      return now?.phase === 'idle' ? now : undefined;
    }, 'the session to come to rest');
    assert.deepEqual(
      {
        id: record.id,
        thread: record.thread,
        agent: record.agent,
        project: record.project,
        cwd: record.cwd,
        mode: record.mode,
        waiting: record.waiting,
        turnOpen: record.turnOpen,
      },
      {
        id: begun.id,
        thread: { channel: IDS.dm, threadTs: task.ts },
        agent: 'claude',
        project: PROJECT_ALIAS,
        cwd: machine.project,
        mode: 'ask',
        waiting: [],
        turnOpen: undefined,
      },
    );
    assert.ok(typeof record.agentSessionId === 'string' && record.agentSessionId !== '');
    const health = machine.health();
    assert.deepEqual(
      { pid: health?.pid, version: health?.version, state: health?.state },
      { pid: daemon.pid, version: VERSION, state: 'connected' },
    );

    // The log tells that the daemon ran, and holds nothing of the conversation and no secret.
    const log = machine.logText();
    assert.ok(log.includes('"bridge: a task was started"'), 'the log tells of the task');
    const never: [string, string][] = [
      ['the bot token', BOT_TOKEN],
      ['the app token', APP_TOKEN],
      ['the key of agent.env', PLANTED_KEY],
      ['the message of the owner', prompt],
      ['a word of the message', 'owl-4711'],
      ['the answer', greeting],
      ['a word of the answer', 'heron-0815'],
    ];
    for (const [what, text] of never) assert.equal(log.includes(text), false, `the log holds ${what}`);
    assert.deepEqual([daemon.stdout, daemon.stderr], ['', ''], 'the daemon printed nothing');
  });

  it(
    'In ask mode an edit waits for the owner: the click of a stranger changes nothing, and the click of the owner writes the file.',
    AGENT,
    async (t) => {
      const content = 'first line\nsecond line\n';
      const done = 'The notes are written, wren-4712.';
      const machine = await bench.machine(t);
      const target = join(machine.project, 'notes.txt');
      const write = call('Write', { file_path: target, content });
      machine.script((view) => (view.resultOf(write) ? say(done) : write));
      const daemon = await machine.start();

      const task = await machine.owner.dm('Please write the notes of this project.');

      // The card shows what is to be written and where, and offers the choices to the owner.
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      assert.deepEqual(
        card.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      );
      assert.ok(card.sections.includes(`<@${IDS.owner}>`), 'the card mentions the owner');
      assert.ok(card.code.includes(target), 'the card shows the file');
      assert.ok(card.code.includes(content.trimEnd()), 'the card shows the content');
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      assert.equal(asked.state, 'pending');
      assert.equal(existsSync(target), false, 'nothing is written before the owner has decided');

      // Somebody else clicks approve. The bridge refuses the click, and nothing changes. (A bridge
      // that took the click would write the file, which ends the wait as well.)
      await machine.stranger.click(card, ACTIONS.approve);
      const refused = (): boolean =>
        machine
          .log()
          .some((line) => line.msg === 'bridge: an event was refused' && line.fields?.reason === 'not_owner');
      await machine.until(
        () => refused() || existsSync(target),
        'the click of the stranger to be dealt with',
      );
      assert.equal(existsSync(target), false, 'the click of a stranger wrote the file');
      assert.equal(refused(), true, 'the bridge refused the click of a stranger');
      assert.deepEqual(machine.chat.message(card.ts), card, 'the card stands as it stood');
      assert.equal(machine.chat.thread(task).length, 3, machine.report());
      assert.equal(machine.state()?.approvals[0]?.state, 'pending');

      await machine.owner.click(card, ACTIONS.approve);

      // The file is written as the model asked, one line stands where the card was, and the answer follows.
      const result = await resultSeenByModel(machine, write);
      assert.equal(result.isError, false, result.text);
      assert.equal(readFileSync(target, 'utf8'), content);
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, approvalResolved('approved', asked.summary)), machine.report());
      const answer = await answerIn(machine, task);
      assert.equal(answer.text, done);
      assert.deepEqual(
        machine.chat.thread(task).map((message) => (message.markdown ? 'text' : 'card')),
        ['card', 'card', 'card', 'text'],
        machine.report(),
      );
      assert.equal(machine.chat.thread(task).at(-2)?.ts, card.ts, 'the answer follows the line of the card');
      assert.equal(machine.state()?.approvals[0]?.state, 'approved');
      machine.model.assertReceivedModelRequest();
      assert.equal(daemon.stderr, '');
    },
  );

  it(
    'A command the owner approves runs inside the sandbox, and what it prints reaches the model.',
    AGENT,
    async (t) => {
      const proof = 'sandbox-proof-4713';
      const ran = 'The command ran, finch-4713.';
      const machine = await bench.machine(t);
      const escaped = join(machine.elsewhere, 'escaped.txt');
      // It writes a file in the project, tries to write one elsewhere on the machine, and prints the first.
      const command = `echo ${proof} > inside.txt; echo escaped > ${escaped}; cat inside.txt`;
      const run = call('Bash', { command, description: 'write a file and read it back' });
      machine.script((view) => (view.resultOf(run) ? say(ran) : run));
      const daemon = await machine.start();

      const task = await machine.owner.dm('Please run the command.');
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      assert.ok(card.code.includes(command), 'the card shows the whole command');
      assert.equal(
        existsSync(join(machine.project, 'inside.txt')),
        false,
        'nothing runs before the approval',
      );

      await machine.owner.click(card, ACTIONS.approve);

      // The command ran: the model is told what it printed, and its file is in the project. It ran
      // inside the sandbox: the file elsewhere on the machine was never written.
      const result = await resultSeenByModel(machine, run);
      assert.ok(result.text.includes(proof), result.text);
      assert.equal(readFileSync(join(machine.project, 'inside.txt'), 'utf8'), `${proof}\n`);
      assert.equal(existsSync(escaped), false, 'the command wrote outside the project');
      const answer = await answerIn(machine, task);
      assert.equal(answer.text, ran);
      machine.model.assertReceivedModelRequest();
      assert.equal(daemon.stderr, '');
    },
  );

  it(
    'On a machine with two projects a direct message that names none is asked which one, and the task runs in the project the owner clicks: what its command writes is in that directory and not in the other.',
    AGENT,
    async (t) => {
      const prompt = 'Please run the command, lark-4714.';
      const proof = 'chosen-project-4714';
      const ran = 'The command ran, crane-4714.';
      const machine = await bench.machine(t);
      machine.registerSecondProject();
      // The path is relative: the command writes where the agent runs.
      const command = `echo ${proof} > written.txt; cat written.txt`;
      const run = call('Bash', { command, description: 'write a file and read it back' });
      machine.script((view) => (view.resultOf(run) ? say(ran) : run));
      const daemon = await machine.start();

      const task = await machine.owner.dm(prompt);

      // The message has its receipt, and the thread asks: a button for each project, the default
      // first, and one that cancels. Nothing has started.
      const card = await messageOffering(machine, task, ACTIONS.cancelChoice, 'the card that asks');
      const waiting = await machine.until(() => machine.state()?.choices?.[0], 'the waiting task');
      assert.ok(
        showsCard(
          card,
          projectChoiceCard({
            choiceId: waiting.id,
            home: machine.home,
            defaultAlias: PROJECT_ALIAS,
            projects: [
              { alias: PROJECT_ALIAS, cwd: machine.project },
              { alias: SECOND_ALIAS, cwd: machine.second },
            ],
          }).card,
        ),
        machine.report(),
      );
      assert.deepEqual(
        card.buttons.map((button) => button.actionId),
        [`${ACTIONS.chooseProject}.0`, `${ACTIONS.chooseProject}.1`, ACTIONS.cancelChoice],
      );
      assert.deepEqual(machine.chat.reactions(task), [RECEIPT]);
      assert.equal(machine.chat.thread(task).length, 1, machine.report());
      assert.equal(machine.session(), undefined, 'no session before the owner has chosen');
      assert.equal(machine.model.modelRequests().length, 0, 'no agent before the owner has chosen');

      // The owner chooses the second project.
      await machine.owner.click(card, `${ACTIONS.chooseProject}.1`);

      // One line stands where the card was, and the task is one of that project.
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, projectChoiceEnded('chosen', SECOND_ALIAS)), machine.report());
      const begun = await machine.until(() => machine.session(), 'the session');
      assert.deepEqual([begun.project, begun.cwd], [SECOND_ALIAS, machine.second]);
      await machine.until(
        () =>
          machine.chat.thread(task).find((message) =>
            showsCard(
              message,
              controlCard({
                sessionId: begun.id,
                agent: 'claude',
                machine: MACHINE_NAME,
                cwd: machine.second,
                project: SECOND_ALIAS,
                home: machine.home,
                mode: 'ask',
                autoAvailable: true,
              }),
            ),
          ),
        'the header of the task to name the second project',
      );

      const approval = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      assert.ok(approval.code.includes(command), 'the card shows the whole command');
      await machine.owner.click(approval, ACTIONS.approve);

      // The command ran in the project that was chosen, and in no other.
      const result = await resultSeenByModel(machine, run);
      assert.ok(result.text.includes(proof), result.text);
      assert.equal(readFileSync(join(machine.second, 'written.txt'), 'utf8'), `${proof}\n`);
      assert.equal(existsSync(join(machine.project, 'written.txt')), false, 'the other project was written');
      const answer = await answerIn(machine, task);
      assert.equal(answer.text, ran);
      assert.ok(
        machine.model.modelRequests().some((request) => request.view?.has(prompt)),
        'the model was asked what the owner typed',
      );
      machine.model.assertReceivedModelRequest();

      // Nothing waits any more, the message has the one receipt, and the log holds nothing of it.
      await machine.until(() => machine.state()?.choices === undefined, 'the waiting task to be gone');
      assert.deepEqual(machine.chat.reactions(task), [RECEIPT]);
      const log = machine.logText();
      assert.ok(log.includes('"bridge: a task waits for its project"'), 'the log tells of the question');
      assert.ok(log.includes('"bridge: a task was started"'), 'the log tells of the task');
      for (const text of [prompt, 'lark-4714']) assert.equal(log.includes(text), false, text);
      assert.equal(daemon.stderr, '');
    },
  );
});

// ----------------------------------------------------------------------------- the end of a daemon

describe('The daemon when it is killed or stopped in the middle of a turn', () => {
  it(
    'After kill -9 the next daemon removes what the agent left running and tells the thread, and the owner continues the conversation.',
    AGENT,
    async (t) => {
      const job = 'Please run the long job, crane-4714.';
      const resumed = 'The long job is done after all, crane-4714.';
      const machine = await bench.machine(t);
      // A command that outlives the scenario unless somebody ends it.
      const nap = uniqueSleep('60.4');
      const long = call('Bash', { command: nap.command, description: 'a long job' });
      machine.script((view) => (view.has(CONTINUE_TEXT) ? say(resumed) : long));
      const first = await machine.start();

      // In automatic mode a command inside the sandbox runs without a question.
      const task = await machine.owner.dm(`auto: ${job}`);

      // The command runs below this daemon, the record names its process group, and the activity
      // message is known.
      const sleeping = await machine.until(
        () => first.descendants().find((row) => row.command === nap.command),
        'the command to run',
        PROCESSES_EVERY_MS,
      );
      const activity = await messageOffering(machine, task, ACTIONS.stop, 'the activity message');
      const cut = await machine.until(() => {
        const now = machine.session();
        const known = now?.processGroups.includes(sleeping.pgid) === true && now.activityTs === activity.ts;
        return known ? now : undefined;
      }, 'the record to name the group of the command and the activity message');
      const below = first.descendants();
      const agent = agentOf(first, below);
      assert.ok(agent !== undefined, 'the agent runs below the daemon');
      const left = [agent, ...descendantsOf(agent.pid, below)];
      assert.ok(
        left.some((row) => row.pid === sleeping.pid),
        'the command runs below the agent',
      );

      first.signal('SIGKILL');
      assert.deepEqual(await first.exited(), { code: null, signal: 'SIGKILL' });

      // The service manager starts the daemon again. Before it takes an event, the agent of the
      // run that died and what that agent had started are gone.
      const second = await machine.start();
      assert.deepEqual(stillRunning(left), [], 'the next daemon removed what the killed one left running');

      // The thread is told, with the way on, and the message of the cut turn says that it was cut.
      const notice = await messageOffering(machine, task, ACTIONS.resume, 'the notice of the restart');
      assert.ok(
        showsCard(notice, withMention(restartCard(cut.id, { cut: true, undelivered: 0 }), IDS.owner)),
        machine.report(),
      );
      await machine.until(
        () => showsCard(machine.chat.message(activity.ts), endedActivity('interrupted')),
        'the activity message of the cut turn to say so',
      );

      await machine.owner.click(notice, ACTIONS.resume);

      // The conversation goes on: the model is asked again, with the first turn behind the request.
      const again = await machine.until(
        () => machine.model.modelRequests().find((request) => request.view?.has(CONTINUE_TEXT)),
        'the model to be asked again',
      );
      assert.ok(again.view?.has(job), 'the request carries the message of the first turn');
      assert.ok(
        again.view?.toolUses.some((use) => use.id === long.id),
        'the request carries the call of the first turn',
      );
      const answer = await answerIn(machine, task);
      assert.equal(answer.text, resumed);
      const record = await machine.until(() => {
        const now = machine.session();
        return now?.phase === 'idle' ? now : undefined;
      }, 'the session to come to rest');
      assert.equal(record.agentSessionId, cut.agentSessionId, 'the agent resumed the conversation it had');
      machine.model.assertReceivedModelRequest();
      assert.equal(second.stderr, '');
    },
  );

  it(
    'SIGTERM that comes while the next daemon still settles what a killed one left does not end it before the agent of the killed one and its command are gone: it exits with 0 and has said nothing, and the daemon after it tells the thread once.',
    AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      // A command that outlives the scenario unless somebody ends it.
      const nap = uniqueSleep('60.6');
      const long = call('Bash', { command: nap.command, description: 'a long job' });
      machine.script(() => long);
      const first = await machine.start();

      const task = await machine.owner.dm('auto: Please run the long job, swift-4716.');
      const sleeping = await machine.until(
        () => first.descendants().find((row) => row.command === nap.command),
        'the command to run',
        PROCESSES_EVERY_MS,
      );
      const activity = await messageOffering(machine, task, ACTIONS.stop, 'the activity message');
      const cut = await machine.until(() => {
        const now = machine.session();
        const known = now?.processGroups.includes(sleeping.pgid) === true && now.activityTs === activity.ts;
        return known ? now : undefined;
      }, 'the record to name the group of the command and the activity message');
      const below = first.descendants();
      const agent = agentOf(first, below);
      assert.ok(agent !== undefined, 'the agent runs below the daemon');
      const left = [agent, ...descendantsOf(agent.pid, below)];
      assert.ok(
        left.some((row) => row.pid === sleeping.pid),
        'the command runs below the agent',
      );

      first.signal('SIGKILL');
      assert.deepEqual(await first.exited(), { code: null, signal: 'SIGKILL' });

      // The service manager starts the daemon again, and it is told to stop as soon as it holds
      // its lock: before it has settled what the killed one left. Slack holds its greeting back,
      // so this daemon never gets to open its bridge, however long it takes to stop.
      machine.chat.fake.helloOnConnect = false;
      const mark = machine.chat.fake.requests.length;
      const second = machine.launch();
      await machine.until(() => lockHolder(machine) === second.pid, 'the second daemon to hold its lock', 5);
      assert.deepEqual(await machine.stop(second), STOPPED_IN_ORDER);
      assert.equal(second.stderr, '');

      // It did not end before what the killed daemon had started was gone and its session was at
      // rest. It said nothing: what the thread is owed is in its store.
      assert.deepEqual(
        stillRunning(left),
        [],
        'the daemon stopped and left running what the killed one had started',
      );
      const settled = machine.session();
      assert.deepEqual(
        { phase: settled?.phase, groups: settled?.processGroups, turnOpen: settled?.turnOpen },
        { phase: 'dormant', groups: [], turnOpen: undefined },
      );
      assert.deepEqual(machine.chat.said(mark), [], 'the daemon spoke although its bridge was never open');
      assert.deepEqual(machine.stateEntries(), ['claude-home', 'logs', 'state.json']);

      // The daemon that starts next tells the thread, once, and ends the message of the cut turn.
      machine.chat.fake.helloOnConnect = true;
      const third = await machine.start();
      const notice = await messageOffering(machine, task, ACTIONS.resume, 'the notice of the restart');
      assert.ok(
        showsCard(notice, withMention(restartCard(cut.id, { cut: true, undelivered: 0 }), IDS.owner)),
        machine.report(),
      );
      await machine.until(
        () => showsCard(machine.chat.message(activity.ts), endedActivity('interrupted')),
        'the activity message of the cut turn to say so',
      );
      assert.equal(machine.chat.thread(task).filter(offers(ACTIONS.resume)).length, 1, machine.report());
      machine.model.assertReceivedModelRequest();
      assert.equal(third.stderr, '');
    },
  );

  it('SIGTERM stops the task in order: the daemon exits with 0, the thread is told once, and no process, lock or health file stays.', {
    timeout: STOP_DEADLINE_MS + 45_000,
    skip: needsSandbox,
  }, async (t) => {
    const machine = await bench.machine(t);
    // A command that outlives the scenario unless somebody ends it. An agent with such a command
    // goes on when its daemon is gone, so nothing but a stop in order removes the two.
    const nap = uniqueSleep('60.5');
    const long = call('Bash', { command: nap.command, description: 'a long job' });
    machine.script(() => long);
    const daemon = await machine.start();

    const task = await machine.owner.dm('auto: Please run the long job, stork-4715.');
    const sleeping = await machine.until(
      () => daemon.descendants().find((row) => row.command === nap.command),
      'the command to run',
      PROCESSES_EVERY_MS,
    );
    const activity = await messageOffering(machine, task, ACTIONS.stop, 'the activity message');
    const running = machine.session();
    assert.ok(running !== undefined);
    const below = daemon.descendants();
    const agent = agentOf(daemon, below);
    assert.ok(agent !== undefined, 'the agent runs below the daemon');
    const started = [agent, ...descendantsOf(agent.pid, below)];
    assert.ok(
      started.some((row) => row.pid === sleeping.pid),
      'the command runs below the agent',
    );

    // The daemon gets what its own deadline gives a stop, and a little more to end the process.
    const exit = await machine.stop(daemon, STOP_DEADLINE_MS + 15_000);

    assert.deepEqual(exit, STOPPED_IN_ORDER);
    assert.equal(daemon.stderr, '');
    // No process that descended from the daemon is left: the agent and its command ended before
    // the daemon did, and the helper that kept the machine awake ends with it.
    assert.deepEqual(stillRunning(started), [], 'the daemon ended and left its agent or the command running');
    await machine.until(
      () => machine.running().length === 0,
      'every process of the daemon to be gone',
      PROCESSES_EVERY_MS,
    );
    // Neither its lock nor its health file is left, and the session is at rest.
    assert.deepEqual(machine.stateEntries(), ['claude-home', 'logs', 'state.json']);
    const record = machine.session();
    assert.deepEqual(
      { phase: record?.phase, groups: record?.processGroups, turnOpen: record?.turnOpen },
      { phase: 'dormant', groups: [], turnOpen: undefined },
    );
    // Nor is anything of the sandbox left in the project: on Linux, where the sandbox of the agent
    // makes entries of its own in a working directory and the driver clears them away once its
    // agent has ended. The project was empty when the task began and the command of the task wrote
    // nothing, so nothing at all stands there after a stop that came while the command ran
    // (measured): no file of no bytes under a name the sandbox covers either.
    if (process.platform === 'linux') {
      assert.deepEqual(sandboxLeftoversIn(machine.project), [], 'the stop left entries of the sandbox');
      assert.deepEqual(readdirSync(machine.project), [], 'the stop left something in the project');
    }

    // What the daemon could not send before it ended is in its store, and the daemon that starts
    // next sends it. That daemon answers a command typed into the thread behind everything it has
    // to say there itself, so once the answer stands, the thread holds all it will hold of the stop.
    const next = await machine.start();
    await machine.owner.reply(task, '!version');
    await machine.until(
      () => machine.chat.thread(task).some((message) => message.markdown && message.text.includes(VERSION)),
      'the next daemon to answer in the thread',
    );

    // The owner was told once that the shutdown stopped the task, by the one daemon or the other,
    // and nothing else: the next daemon found no turn of which the thread had not heard. The
    // message of the turn offers no stop any more.
    const [, turn, notice, ...rest] = machine.chat.thread(task);
    assert.ok(
      showsCard(notice, withMention(stoppedCard('shutdown', running.id, 0), IDS.owner)),
      machine.report(),
    );
    assert.deepEqual(
      rest.map((message) => (message.markdown ? 'text' : 'card')),
      ['text'],
      machine.report(),
    );
    assert.deepEqual([turn?.ts, turn?.buttons], [activity.ts, []], machine.report());
    assert.deepEqual(await machine.stop(next), STOPPED_IN_ORDER);
    machine.model.assertReceivedModelRequest();
  });
});

// ----------------------------------------------------------------------------- the start of a daemon

describe('The daemon at its start', () => {
  /**
   * What a daemon that only looks may not change: everything below the home directory and what
   * Slack saw of the bridge. The time the state directory was last changed tells of a file that
   * came and went in it.
   */
  function untouched(machine: Machine): unknown {
    const read = (file: string): string | undefined =>
      existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    return {
      changed: statSync(machine.stateDir).mtimeMs,
      entries: machine.homeEntries(),
      lock: read(machine.files.lock),
      health: read(machine.files.health),
      state: read(machine.files.state),
      log: machine.logText(),
      requests: machine.chat.fake.requests.length,
      connections: machine.chat.fake.connections.length,
      open: machine.chat.fake.openConnections().length,
    };
  }

  it(
    'A second daemon on the same home exits with the code for one that is running and touches nothing; when the first has stopped, a new one starts.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const first = await machine.start();
      // The health file says connected a moment before the log says that the bridge is ready.
      // After that line a daemon that nobody talks to writes nothing more.
      await machine.until(
        () => machine.log().some((line) => line.msg === 'the bridge is ready'),
        'the first daemon to be ready',
      );
      const before = untouched(machine);

      const second = machine.launch();
      const exit = await second.exited();

      assert.deepEqual(exit, ANOTHER_ONE_RUNS);
      assert.deepEqual(
        [second.stdout, second.stderr],
        ['', printed(`another daemon is running (pid ${first.pid})`)],
      );
      assert.deepEqual(untouched(machine), before);
      // The first daemon still holds the connection and answers its owner.
      const asked = await machine.owner.dm('!version');
      const said = await machine.until(() => machine.chat.thread(asked)[0], 'the first daemon to answer');
      assert.ok(said.text.includes(VERSION), said.text);

      assert.deepEqual(await machine.stop(first), STOPPED_IN_ORDER);
      assert.equal(existsSync(machine.files.lock), false, 'the first daemon gave its lock back');

      const third = await machine.start();
      assert.equal(machine.health()?.pid, third.pid);
      assert.deepEqual(await machine.stop(third), STOPPED_IN_ORDER);
      assert.deepEqual([first.stderr, third.stderr], ['', '']);
    },
  );

  it(
    'With tokens of another workspace than the configuration names the daemon exits with 1, says where the reason is, and takes nothing from Slack.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      machine.writeConfig(OTHER_TEAM);
      // Slack holds its greeting back, so that a message of the owner is on the connection before
      // the bridge can know whose workspace this is.
      machine.chat.fake.helloOnConnect = false;

      const daemon = machine.launch();
      assert.equal(await machine.chat.fake.waitForConnections(1, WAIT_MS), true, machine.report());
      const message = machine.owner.send('Please do something in the wrong workspace.');
      machine.chat.fake.sendHello();
      const exit = await daemon.exited();

      assert.deepEqual(exit, FAILED);
      assert.deepEqual(
        [daemon.stdout, daemon.stderr],
        ['', printed('the bridge could not start; its log has the reason')],
      );
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, version: health?.version, state: health?.state },
        { pid: daemon.pid, version: VERSION, state: 'failed' },
      );
      const reason = machine.log().find((line) => line.msg === 'the bridge could not start');
      assert.equal(reason?.level, 'error');
      assert.match(String(reason?.fields?.message), /another workspace/);
      // The message was not acknowledged, so Slack delivers it again. The log tells that it was
      // left so because the start had failed, and not because the connection went away under an
      // acknowledgement. Nothing was answered or stored.
      assert.equal(await machine.chat.fake.waitForNoConnections(WAIT_MS), true, 'the connection was closed');
      assert.deepEqual(machine.chat.fake.acks(message.envelopeId), []);
      const unacknowledged = machine.log().find((line) => /event not acknowledged/.test(line.msg));
      assert.match(String(unacknowledged?.fields?.error), /another workspace/);
      assert.deepEqual(machine.chat.said(), []);
      assert.deepEqual([...new Set(machine.chat.fake.requests.map((request) => request.method))].sort(), [
        'apps.connections.open',
        'auth.test',
      ]);
      assert.deepEqual(machine.state()?.sessions, []);
      assert.equal(existsSync(machine.files.lock), false);
    },
  );

  it(
    'With tokens of another workspace the daemon says nothing of what the previous run left, and the start that can work tells the thread.',
    AGENT,
    async (t) => {
      // A daemon that was killed in the middle of a turn owes its thread two things: the notice
      // that the turn was cut, and the last state of the activity message. A start that finds that
      // its tokens belong to another workspace must not have spent them there, where a workspace
      // that does not have the conversation answers as Slack does (`channel_not_found`) and the
      // bridge takes the thread for gone.
      const machine = await bench.machine(t);
      // The model never answers: the turn is in progress for as long as the daemon lives.
      machine.script(() => new Promise<FakeReply>(() => {}));
      const first = await machine.start();
      const task = await machine.owner.dm('Please wait for a long time.');
      await machine.until(() => machine.model.modelRequests().length > 0, 'the model to be asked');
      const activity = await messageOffering(machine, task, ACTIONS.stop, 'the activity message');
      const cut = await machine.until(() => {
        const now = machine.session();
        return now?.turnOpen === true && now.activityTs === activity.ts ? now : undefined;
      }, 'the record to name the turn and the activity message');
      first.signal('SIGKILL');
      assert.deepEqual(await first.exited(), { code: null, signal: 'SIGKILL' });

      // The tokens now belong to another workspace than the configuration names, and that
      // workspace has none of the conversations of this one.
      machine.writeConfig(OTHER_TEAM);
      machine.chat.refuse('channel_not_found');
      const mark = machine.chat.fake.requests.length;
      const second = machine.launch();
      assert.deepEqual(await second.exited(), FAILED);
      assert.deepEqual(
        machine.chat.said(mark),
        [],
        'the daemon spoke before it knew whose workspace its tokens belong to',
      );
      // All it asked of Slack was who it is and where to connect.
      const asked = machine.chat.fake.requests.slice(mark).map((request) => request.method);
      assert.deepEqual([...new Set(asked)].sort(), ['apps.connections.open', 'auth.test']);

      // The owner repairs the configuration. The daemon that starts then tells the thread, once.
      machine.writeConfig();
      machine.chat.accept();
      await machine.start();
      const notice = await messageOffering(machine, task, ACTIONS.resume, 'the notice of the restart');
      assert.ok(
        showsCard(notice, withMention(restartCard(cut.id, { cut: true, undelivered: 0 }), IDS.owner)),
        machine.report(),
      );
      await machine.until(
        () => showsCard(machine.chat.message(activity.ts), endedActivity('interrupted')),
        'the activity message of the cut turn to say so',
      );
      assert.equal(machine.chat.thread(task).filter(offers(ACTIONS.resume)).length, 1, machine.report());
    },
  );

  it(
    'With a config.json that is no JSON the daemon exits with 1, names the file and the place, leaves no file behind and asks Slack nothing.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      // What a file in the wrong place could hold: the output must not repeat it. The text ends
      // in the middle of an object, so the place where it stops being JSON is its end.
      const broken = `{ "machine": { "name": "${PLANTED_KEY}" `;
      writeFileSync(machine.files.config, broken);
      const before = machine.homeEntries();

      const daemon = machine.launch();
      const exit = await daemon.exited();

      assert.deepEqual(exit, FAILED);
      // The lines of the daemon as they are: the file, and the place in it.
      assert.deepEqual(
        [daemon.stdout, daemon.stderr],
        [
          '',
          `invalid configuration in ${machine.files.config}:\n` +
            `  (file): is not valid JSON (line 1 column ${broken.length + 1})\n`,
        ],
      );
      assert.equal(daemon.stderr.includes(PLANTED_KEY), false, 'the output repeats the file');
      // The daemon made its state directory to take its lock in, and gave the lock back. Nothing
      // else was made anywhere in the home: no health file, no log, no state.
      assert.deepEqual(
        machine.homeEntries().filter((entry) => !before.includes(entry)),
        ['.local/', '.local/state/', '.local/state/slack-agent-bridge/'],
      );
      assert.deepEqual([machine.chat.fake.requests.length, machine.chat.fake.connections.length], [0, 0]);
    },
  );

  it(
    'With a state file that is no JSON the daemon exits with 1, says so in one line and in the health file, and neither changes the file nor asks Slack.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const damaged = 'this is no JSON\n';
      mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(machine.files.state, damaged, { mode: 0o600 });

      const daemon = machine.launch();
      const exit = await daemon.exited();

      assert.deepEqual(exit, FAILED);
      // The one line of the daemon as it is: the file, what is wrong with it, and what to do.
      assert.deepEqual(
        [daemon.stdout, daemon.stderr],
        [
          '',
          printed(
            `state file ${machine.files.state} is not valid JSON; restore a backup or move the file away`,
          ),
        ],
      );
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, version: health?.version, state: health?.state },
        { pid: daemon.pid, version: VERSION, state: 'failed' },
      );
      assert.equal(readFileSync(machine.files.state, 'utf8'), damaged, 'the state file is as it was');
      assert.equal(existsSync(machine.files.lock), false);
      assert.deepEqual([machine.chat.fake.requests.length, machine.chat.fake.connections.length], [0, 0]);
    },
  );
});

// ----------------------------------------------------------------------------- a connection that ends for good

describe('The daemon when its connection ends for good', () => {
  it(
    'When Slack refuses the app-level token as the daemon makes its connection again, the daemon ends as one whose connection ended for good: it prints the one sentence about it, exits with 1, and leaves its health file, which says that it failed and why; its log holds the sentence, and no error that nothing caught. Started again, it cannot start for as long as Slack refuses the token, and says so; once Slack takes the token again, it starts and obeys its owner.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const daemon = await machine.start();
      await machine.until(
        () => machine.log().some((line) => line.msg === 'the bridge is ready'),
        'the daemon to be ready',
      );

      // As after the app-level token was revoked, or the app was disabled: Slack refuses the
      // token where a connection is asked for, and the connection the daemon has is lost.
      fake.handle('apps.connections.open', () => ({ json: { ok: false, error: 'invalid_auth' } }));
      fake.terminateConnection();

      assert.deepEqual(await daemon.exited(), FAILED);
      const sentence =
        'Slack refused the app-level token when the connection was made again (invalid_auth): give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again';
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', printed(sentence)]);
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, version: health?.version, state: health?.state, why: health?.why },
        {
          pid: daemon.pid,
          version: VERSION,
          state: 'failed',
          why: { kind: 'ended', reason: 'app_token_refused' },
        },
      );
      assert.deepEqual(Object.keys(health ?? {}), [
        'pid',
        'version',
        'startedAt',
        'state',
        'updatedAt',
        'why',
      ]);
      assert.deepEqual(
        machine
          .log()
          .filter((line) => /^the bridge |^slack connection|^an error/.test(line.msg))
          .map((line) => [line.level, line.msg, line.fields?.state ?? line.fields?.reason]),
        [
          ['info', 'slack connection changed', 'connected'],
          ['info', 'the bridge is ready', undefined],
          ['info', 'slack connection changed', 'disconnected'],
          ['error', 'slack connection ended for good', 'app_token_refused'],
          ['info', 'the bridge is stopping', undefined],
          ['info', 'the bridge has stopped', undefined],
        ],
      );
      const ended = machine.log().find((line) => line.msg === 'slack connection ended for good');
      assert.deepEqual(ended?.fields, { reason: 'app_token_refused', message: sentence });
      assert.equal(existsSync(machine.files.lock), false);
      assert.deepEqual(machine.stateEntries(), ['health.json', 'logs', 'state.json']);
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true);
      // It asked for a new connection once, was refused, and did not ask again.
      assert.deepEqual(
        fake.calls('apps.connections.open').map((request) => request.responded),
        [200, 200],
      );
      for (const secret of [BOT_TOKEN, APP_TOKEN]) {
        assert.equal(machine.logText().includes(secret) || daemon.stderr.includes(secret), false);
      }

      // The service manager starts the daemon again. Slack still refuses the token: the start
      // fails, as every start does that Slack refuses a token of.
      const again = machine.launch();
      assert.deepEqual(await again.exited(), FAILED);
      assert.deepEqual(
        [again.stdout, again.stderr],
        ['', printed('the bridge could not start; its log has the reason')],
      );
      const refused = machine.health();
      assert.deepEqual(
        { pid: refused?.pid, state: refused?.state, why: refused?.why },
        { pid: again.pid, state: 'failed', why: undefined },
      );

      // Slack takes the token again: the next start works, and the daemon obeys its owner.
      const address = `${fake.apiUrl.replace(/^http/, 'ws').replace(/\/api\/$/, '')}/link?ticket=again`;
      fake.handle('apps.connections.open', () => ({ json: { ok: true, url: address } }));
      const third = await machine.start();
      const asked = await machine.owner.dm('!version');
      const said = await machine.until(() => machine.chat.thread(asked)[0], 'the daemon to answer');
      assert.ok(said.text.includes(VERSION), said.text);
      assert.deepEqual(await machine.stop(third), STOPPED_IN_ORDER);
      assert.equal(third.stderr, '');
    },
  );
});

// ----------------------------------------------------------------------------- the program the scenarios start

describe('The program the scenarios start', () => {
  // The daemon of these scenarios is the command line: the entry builds the command `run` with
  // the two doors of the bridge and hands it to the function the command line runs itself.
  it('It is the command line that runs: the entry hands its one command to the function the command line ends with, and repeats nothing of it.', () => {
    const cli = readFileSync(join(REPOSITORY, 'src', 'cli.ts'), 'utf8');
    const entry = readFileSync(join(REPOSITORY, 'test', 'e2e', 'entry.ts'), 'utf8');
    assert.ok(
      cli.trimEnd().endsWith('if (import.meta.main) await runAsProgram();'),
      'src/cli.ts as a program is one call of runAsProgram',
    );
    assert.ok(
      entry.trimEnd().endsWith("await runAsProgram({ run }, ['run']);"),
      'the entry ends with the same call, for its one command',
    );
    for (const own of ['process.exit(code)', 'endOnUncaught', 'main(']) {
      assert.equal(entry.includes(own), false, `the entry repeats ${own} of the command line`);
    }
  });
});
