import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { defaultMaxRunningTurns } from '../../src/config.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer } from '../../src/core/renderer.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import type { SessionRecord } from '../../src/core/types.ts';
import { ANNOUNCE_EVERY_MS, ANNOUNCED_KEY } from '../../src/runtime.ts';
import { discordSafety } from '../fakes/discord-safety.ts';
import {
  call,
  descendantsOf,
  type FakeToolUse,
  fail,
  type ProcessRow,
  processTable,
  type SeenToolResult,
  sandboxedNoOpRuns,
  say,
  skipUnless,
  uniqueSleep,
} from '../fakes/fake-anthropic.ts';
import { type FakeRequest, IDS, interactiveComponents, ROUTES } from '../fakes/fake-discord.ts';
import { installLoopbackGuard } from '../fakes/loopback-guard.ts';
import {
  allowedBy,
  Bench,
  contentShown,
  type Daemon,
  type LogLine,
  MACHINE_NAME,
  type Machine,
  PLANTED_KEY,
  PROCESSES_EVERY_MS,
  PROJECT_ALIAS,
  type Shown,
  shownAs,
  tokenIn,
  VERSION,
  WAIT_MS,
  type Written,
} from './discord-bridge.ts';

// The bridge as one process on a machine whose chat service is Discord, seen from outside:
// `test/e2e/entry.ts` runs the real daemon with the real Discord adapter, the real Claude driver
// and its binary, the real state file, log and health file, against a stand-in Discord and a
// fake model on 127.0.0.1. Nothing here may reach a real service, as in `daemon.test.ts`: in this
// process every connection that is not loopback is refused and counted; a daemon refuses the same
// and says so on its error output; and an agent gets an environment that names the fake model
// and no credential, and every scenario with an agent asserts that the fake received the model
// traffic. Nothing here has met Discord either: what passes says that the bridge and the
// stand-in read Discord's documentation alike.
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
/** The scenario that follows a task from its first line to the stop of its daemon: three turns, and a dozen waits. */
const WHOLE_TASK = { timeout: 150_000, skip: needsSandbox } as const;
/** A scenario in which no agent is started. */
const NO_AGENT = { timeout: 60_000 } as const;

/**
 * What tells an agent to ask the model once: left to itself it asks a model that has refused
 * ten times more, for minutes (measured, `test/contract/claude.test.ts`).
 */
const ASKS_ONCE = { CLAUDE_CODE_MAX_RETRIES: '0' } as const;

/**
 * How a daemon ends, as the service manager sees it. The numbers are written out here: they are
 * what the world outside the bridge goes by, and must not change because a constant did.
 */
const STOPPED_IN_ORDER = { code: 0, signal: null };
const FAILED = { code: 1, signal: null };
const NOT_UNDERSTOOD = { code: 2, signal: null };

/**
 * The reaction that tells the owner that this machine has their message, as the character Discord
 * takes for it (the eyes), and how long the owner waits for it before the message counts as not
 * received. Written out for the same reason: they are what the owner goes by.
 */
const RECEIPT = String.fromCodePoint(0x1f440);
const RECEIPT_WITHIN_MS = 10_000;

/**
 * What Discord goes by when a button is pressed: the application answers within three seconds,
 * and the answer with this number takes the click and leaves the message to be changed later.
 */
const CLICK_ANSWERED_WITHIN_MS = 3000;
const ACKNOWLEDGED = 6;

/** Whom a message notifies by Discord's rule: nobody, and the owner alone. */
const NOBODY = { users: [], roles: [], everyone: false };
const THE_OWNER_ALONE = { users: [IDS.owner], roles: [], everyone: false };

/** Everything the bridge says on this machine: the builders of Discord's chat profile. */
const discord = createRenderer(discordProfile);

/** The word at the top of the machine channel that the bridge is up, as the bot shows it. */
const BRIDGE_IS_UP = shownAs(discord.withMention(discord.notices.started(MACHINE_NAME, VERSION), IDS.owner));

/**
 * Who may be notified of a message with which the bridge means to reach the owner, as its
 * request says it: the owner alone, and nobody whom Discord would read out of the text.
 */
const MAY_NOTIFY_THE_OWNER = { parse: [], users: [IDS.owner] };

/**
 * The one line a daemon that could not start prints. It names no reason: the log has it, where
 * the secrets of the machine are struck out.
 */
const COULD_NOT_START = 'the bridge could not start; its log has the reason\n';

// ----------------------------------------------------------------------------- helpers

/** Whether a message shows a button at this moment. */
const offers =
  (actionId: string) =>
  (message: Shown): boolean =>
    message.buttons.some((button) => button.actionId === actionId);

/** The message of a thread that offers a button, once there is one. */
function messageOffering(machine: Machine, task: Written, actionId: string, what: string): Promise<Shown> {
  return machine.until(() => machine.chat.thread(task).find(offers(actionId)), what);
}

/** The message of a thread that shows a text, once there is one. */
function messageSaying(machine: Machine, task: Written, text: string, what: string): Promise<Shown> {
  return machine.until(() => machine.chat.thread(task).find((message) => message.text === text), what);
}

/** A message as it stands once it offers no button any more. */
function withoutButtons(machine: Machine, message: Shown, what: string): Promise<Shown> {
  return machine.until(() => {
    const now = machine.chat.message(message.id);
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

/** The record of the one session of a machine once it is at rest between two turns. */
function sessionAtRest(machine: Machine, what: string): Promise<SessionRecord> {
  return machine.until(() => {
    const now = machine.session();
    return now?.phase === 'idle' ? now : undefined;
  }, what);
}

/** The agents of a daemon: the processes right below it that lead a process group of their own. */
function agentsOf(daemon: Daemon): ProcessRow[] {
  return daemon.descendants().filter((row) => row.ppid === daemon.pid && row.pgid === row.pid);
}

/**
 * The request with which the bot asked for its reaction to a message, once Discord has taken it.
 * The stand-in dates it on the clock by which the message was written.
 */
function receiptOf(machine: Machine, on: Written): Promise<FakeRequest> {
  return machine.until(
    () =>
      machine.chat.fake
        .calls(ROUTES.createReaction)
        .find((request) => request.params.message === on.id && request.responded === 204),
    'the receipt',
  );
}

/** The rows of `processes` that are in the process table now, each as a process id and a command. */
function stillRunning(processes: readonly ProcessRow[]): string[] {
  const table = processTable();
  return processes
    .filter((old) => table.some((row) => row.pid === old.pid && row.command === old.command))
    .map((row) => `${row.pid} ${row.command.slice(0, 80)}`);
}

/** The message a request of the bot made or replaced, by its id. */
function messageOf(request: FakeRequest): string | undefined {
  if (request.route === ROUTES.editMessage) return request.params.message;
  return (request.response?.body as { id?: string } | undefined)?.id;
}

/**
 * The messages of which the bridge allowed the owner to be notified, over the whole life of a
 * machine: the id of each message that a request made or replaced with the owner listed, in the
 * order of the requests. Every other request lists nobody (`Chat.amiss`).
 */
function mentionedOwnerIn(machine: Machine): (string | undefined)[] {
  const { fake } = machine.chat;
  return [...fake.calls(ROUTES.createMessage), ...fake.calls(ROUTES.editMessage)]
    .filter((request) => isDeepStrictEqual(allowedBy(request), MAY_NOTIFY_THE_OWNER))
    .map(messageOf);
}

/** The lines the daemon of a machine wrote into its log for a start that failed, each with its reason. */
function failedStarts(machine: Machine): string[] {
  return machine
    .log()
    .filter((line) => line.msg === 'the bridge could not start')
    .map((line) => String(line.fields?.message));
}

/**
 * Let `ms` pass on a machine on which no daemon runs, as far as the bridge can tell how long ago
 * it told its owner that it is up: the time of that word is set back in the state file. No
 * scenario can wait for the ten minutes the bridge keeps quiet after it.
 */
function setBackWordOfStart(machine: Machine, ms: number): void {
  assert.ok(
    machine.daemons.every((daemon) => daemon.exit !== undefined),
    'a daemon that still runs would write its own state over this',
  );
  const snapshot = JSON.parse(readFileSync(machine.files.state, 'utf8')) as {
    values: { key: string; value: string }[];
  };
  const told = snapshot.values.find((entry) => entry.key === ANNOUNCED_KEY);
  assert.ok(told !== undefined, 'the state file tells when the bridge last said that it is up');
  told.value = String(Number(told.value) - ms);
  writeFileSync(machine.files.state, JSON.stringify(snapshot));
}

// ----------------------------------------------------------------------------- tasks

describe('The daemon on a machine of Discord with a task of its owner', () => {
  it(
    'A line of the owner at the top of the machine channel becomes a task in a thread on it, with its receipt, its header, the request for approval and the answer; a reply there goes on in the same session, a turn that fails is told to the owner, and a command is answered; and the daemon that is then stopped leaves nothing behind, having let Discord notify the owner of what the bridge means the owner to see and nobody of anything else, and having sent its token nowhere it does not belong.',
    WHOLE_TASK,
    async (t) => {
      const prompt = 'Please write the notes of this project, owl-4741.';
      const content = 'first line\nsecond line\n';
      const done = 'The notes are written, wren-4742.';
      const more = 'And who should read them, gull-4743?';
      // What the model says to the second line begins as a message begins with which the bridge
      // itself mentions the owner, and would notify a stranger, a role and everybody as well,
      // were it left to Discord to read who is meant.
      const loud = `<@${IDS.owner}>\n\nEverybody should, tern-4744: @everyone <@${IDS.stranger}> <@&${IDS.role}>`;
      const last = 'And now the notes of last year, swan-4745.';
      const machine = await bench.machine(t, { agentEnvironment: ASKS_ONCE });
      const { fake } = machine.chat;
      const target = join(machine.project, 'notes.txt');
      const write = call('Write', { file_path: target, content });
      machine.script((view) => {
        // The model refuses the request of the third turn, as it refuses a key it does not know.
        if (view.has(last)) return fail(401, 'authentication_error', 'invalid x-api-key');
        if (view.has(more)) return say(loud);
        return view.resultOf(write) ? say(done) : write;
      });
      const daemon = await machine.start();
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, version: health?.version, state: health?.state },
        { pid: daemon.pid, version: VERSION, state: 'connected' },
      );

      // The owner is told at the top of the machine channel that the bridge is up, on the first
      // start and before anybody has written there.
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');
      assert.deepEqual(contentShown(word), BRIDGE_IS_UP);
      assert.deepEqual(word.notifies, THE_OWNER_ALONE);

      const task = machine.owner.write(prompt);

      // The receipt is asked for within the time the owner waits for it.
      const receipt = await receiptOf(machine, task);
      assert.ok(receipt.t - task.at <= RECEIPT_WITHIN_MS, `the receipt came after ${receipt.t - task.at} ms`);
      assert.equal(receipt.params.channel, IDS.channel);
      assert.deepEqual(machine.chat.reactions(task), [RECEIPT]);

      // The bot starts a thread on the message, named by its line, and the task is in there: the
      // header of the session, the message of the turn in progress, and the card that asks.
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      assert.deepEqual(machine.chat.threadOn(task), {
        id: task.id,
        name: prompt,
        parentId: IDS.channel,
        startedBy: IDS.bot,
      });
      const [control, activity, third] = machine.chat.thread(task);
      assert.ok(
        showsCard(
          control,
          discord.controlCard({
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
      assert.ok(activity !== undefined && offers(ACTIONS.stop)(activity), machine.report());
      assert.equal(third?.id, card.id, 'the card follows the header and the message of the turn');
      assert.deepEqual(begun.thread, { channel: IDS.channel, threadTs: task.id });

      // The card shows what is to be written and where, offers the choices, and mentions the
      // owner and nobody else. A button that asks a question before it acts cannot be shown on
      // Discord and is left out, so the choice that also switches to automatic mode is not offered.
      assert.deepEqual(
        card.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny],
      );
      assert.ok(card.text.split('\n').includes(`<@${IDS.owner}>`), 'the card mentions the owner');
      assert.deepEqual(card.notifies, THE_OWNER_ALONE);
      assert.ok(card.text.includes(target), 'the card shows the file');
      assert.ok(card.text.includes(content.trimEnd()), 'the card shows the content');
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      assert.equal(asked.state, 'pending');
      assert.equal(existsSync(target), false, 'nothing is written before the owner has decided');

      assert.equal(agentsOf(daemon).length, 1, 'the one agent of the task runs');

      const click = await machine.owner.click(card, ACTIONS.approve);

      // The click is acknowledged in the time Discord gives. The file is written as the model
      // asked, one line stands where the card was, without a button, and the answer follows.
      assert.equal(click.answer, ACKNOWLEDGED);
      assert.ok(
        click.afterMs <= CLICK_ANSWERED_WITHIN_MS,
        `the click was answered after ${click.afterMs} ms`,
      );
      const result = await resultSeenByModel(machine, write);
      assert.equal(result.isError, false, result.text);
      assert.equal(readFileSync(target, 'utf8'), content);
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('approved', asked.summary)), machine.report());
      assert.deepEqual(line.notifies, NOBODY);
      const answer = await messageSaying(machine, task, done, 'the answer');
      assert.deepEqual(
        machine.chat.thread(task).map((message) => message.id),
        [control?.id, activity.id, card.id, answer.id],
        machine.report(),
      );
      assert.equal(machine.state()?.approvals[0]?.state, 'approved');
      const rested = await sessionAtRest(machine, 'the session to come to rest');

      // A second line of the owner, in the thread, goes to the same session: it has its receipt,
      // and the model is asked with the first turn behind the request. What the model then says
      // stands in the thread with nothing left in it that Discord would act on, by the judge of
      // what a message of the bridge may hold there, and Discord notifies nobody of it: not the
      // owner either, whom only the bridge itself mentions.
      const reply = machine.owner.reply(task, more);
      assert.equal((await receiptOf(machine, reply)).params.channel, task.id);
      assert.deepEqual(machine.chat.reactions(reply), [RECEIPT]);
      const second = await machine.until(
        () => machine.model.modelRequests().find((request) => request.view?.has(more)),
        'the model to be asked again',
      );
      assert.ok(second.view?.has(prompt), 'the request carries the first line of the owner');
      assert.ok(second.view?.resultOf(write) !== undefined, 'the request carries the call of the first turn');
      const spoken = await machine.until(
        () => machine.chat.thread(task).find((message) => message.text.includes('tern-4744')),
        'the answer to the second line',
      );
      assert.deepEqual(discordSafety({ kind: 'markdown', text: spoken.text }, IDS.owner), []);
      assert.deepEqual(spoken.notifies, NOBODY, 'the text of an agent notified somebody');
      const again = await sessionAtRest(machine, 'the session to come to rest again');
      assert.deepEqual([again.id, again.agentSessionId], [begun.id, rested.agentSessionId]);
      assert.ok(typeof again.agentSessionId === 'string' && again.agentSessionId !== '');

      // The turn of a third line fails: the model refuses the request. The thread is told so, in
      // the sentence for a failure nothing the owner can click repairs, and the owner is mentioned,
      // who may not be watching.
      machine.owner.reply(task, last);
      const [mention, sentence] = discord.withMention(
        discord.errorCard('credentials', '', begun.id),
        IDS.owner,
      ).lines;
      assert.deepEqual([mention, typeof sentence], [`<@${IDS.owner}>`, 'string']);
      const failure = await machine.until(
        () =>
          machine.chat.thread(task).find((message) => message.text.startsWith(`${mention}\n${sentence}\n`)),
        'the word that the turn failed',
      );
      assert.deepEqual(failure.buttons, []);
      assert.deepEqual(failure.notifies, THE_OWNER_ALONE);
      const afterwards = await sessionAtRest(machine, 'the session to come to rest after the failure');
      assert.deepEqual([afterwards.id, afterwards.agentSessionId], [begun.id, rested.agentSessionId]);

      // A command at the top is answered in a thread on it: the status names this machine, the
      // turns it may run at once (as many as a machine of this memory gets when its
      // configuration names no number), and the one session.
      const question = machine.owner.write('!status');
      const status = await machine.until(() => machine.chat.thread(question)[0], 'the answer to the command');
      assert.equal(
        status.text,
        discord.statusText({
          machine: MACHINE_NAME,
          home: machine.home,
          version: VERSION,
          maxRunningTurns: defaultMaxRunningTurns(totalmem()),
          sessions: [afterwards],
          waitingForProject: 0,
        }),
      );
      assert.deepEqual(status.notifies, NOBODY);
      machine.model.assertReceivedModelRequest();

      // The daemon is stopped in order. It printed nothing, so its guard refused no connection;
      // its connection to Discord is closed; and no process of it is left.
      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the daemon to be gone',
        PROCESSES_EVERY_MS,
      );
      // Neither its lock nor its health file is left, the project holds what the task made and
      // nothing else, and the state file holds the session at rest and nothing still to be sent.
      assert.deepEqual(machine.stateEntries(), ['claude-home', 'logs', 'state.json']);
      assert.deepEqual(readdirSync(machine.project), ['notes.txt']);
      const left = machine.state();
      assert.deepEqual(
        left?.sessions.map(({ id, phase, waiting, processGroups, turnOpen }) => ({
          id,
          phase,
          waiting,
          processGroups,
          turnOpen,
        })),
        [{ id: begun.id, phase: 'dormant', waiting: [], processGroups: [], turnOpen: undefined }],
      );
      assert.deepEqual(
        [left?.approvals.map((approval) => approval.state), left?.pendingPosts],
        [['approved'], []],
      );

      // Discord took every request of the run, and each went to the machine channel or to a
      // thread on a line of the owner there.
      assert.deepEqual(
        fake.requests
          .filter((request) => typeof request.responded !== 'number' || request.responded >= 300)
          .map((request) => `${request.route} was answered with ${request.responded}`),
        [],
      );
      assert.deepEqual(
        [...new Set(fake.requests.flatMap((request) => request.params.channel ?? []))].sort(),
        [IDS.channel, task.id, question.id].sort(),
      );

      // Every message the bot wrote and every replacement of one says who may be notified, asks
      // for no preview of an address, and went nowhere but there (`Chat.amiss`). Who may be
      // notified is nobody, except in the three messages with which the bridge means to reach the
      // owner: the word at the top, the card that asks, and the word that a turn failed. The
      // answer to a click writes and changes nothing.
      assert.deepEqual(machine.chat.amiss(), []);
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, card.id, failure.id]);
      assert.deepEqual(
        fake.calls(ROUTES.interactionCallback).map((request) => request.body),
        [{ type: ACKNOWLEDGED }],
      );
      // So of all the bot wrote, as it stands now, Discord notifies the owner of the word at the
      // top and of the failure, and nobody of anything else: the card that asked was replaced by
      // its outcome.
      assert.deepEqual(
        machine.chat
          .messages()
          .filter((message) => !isDeepStrictEqual(message.notifies, NOBODY))
          .map((message) => [message.id, message.notifies]),
        [
          [word.id, THE_OWNER_ALONE],
          [failure.id, THE_OWNER_ALONE],
        ],
      );

      // The token went to Discord where a token belongs: with every request but the answer to
      // a click, whose address is its credential, and with the Identify of the session. The
      // stand-in keeps no token there, so whatever it recorded holds none.
      assert.deepEqual(
        fake.requests
          .filter((request) => request.route !== ROUTES.interactionCallback)
          .filter((request) => request.authScheme !== 'Bot' || request.tokenKind !== 'bot')
          .map((request) => request.route),
        [],
      );
      assert.deepEqual(
        fake.calls(ROUTES.interactionCallback).map((request) => request.tokenKind),
        ['none'],
      );
      assert.deepEqual(
        [...new Set([...fake.identifies, ...fake.resumes].map((handshake) => handshake.tokenKind))],
        ['bot'],
      );
      assert.deepEqual(tokenIn(fake.transcript()), [], 'the daemon sent its token where none belongs');
      // And it is in no file of the machine but `discord.env`, in nothing the model was asked
      // and in nothing the daemon printed.
      const files = machine
        .entries()
        .map((entry) => join(machine.root, entry))
        .filter((path) => lstatSync(path).isFile());
      assert.deepEqual(
        files.filter((file) => tokenIn(readFileSync(file, 'latin1')).length > 0),
        [machine.files.discordEnv],
      );
      assert.deepEqual(tokenIn(JSON.stringify(machine.model.requests)), []);

      // The log tells that the daemon ran, and holds nothing of the conversation and no secret.
      const log = machine.logText();
      assert.ok(log.includes('"bridge: a task was started"'), 'the log tells of the task');
      const never: [string, string][] = [
        ['the key of agent.env', PLANTED_KEY],
        ...[...fake.world.interactions.values()].map((interaction): [string, string] => [
          'the token of a click',
          interaction.token,
        ]),
        ['the line of the owner', prompt],
        ['a word of the line', 'owl-4741'],
        ['the answer', done],
        ['a word of the answer', 'wren-4742'],
        ['a word of the second line', 'gull-4743'],
        ['a word of the second answer', 'tern-4744'],
        ['a word of the third line', 'swan-4745'],
      ];
      for (const [what, text] of never) assert.equal(log.includes(text), false, `the log holds ${what}`);
    },
  );

  it(
    'Started again once ten minutes have passed, the daemon tells the owner at the top of the machine channel that the bridge is up once more, finds the thread of the earlier task without starting one, and carries a reply there on in the session it had.',
    AGENT,
    async (t) => {
      const prompt = 'Please greet the owner, owl-4751.';
      const greeting = 'Greetings from the fake model, heron-4752.';
      const later = 'And once more after the restart, lark-4753.';
      const again = 'Greetings once more, crane-4754.';
      // The scenario is about what a daemon says and does when it is started again, and not about
      // how soon Discord takes a second Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      machine.script((view) => say(view.has(later) ? again : greeting));
      const first = await machine.start();

      // The first daemon says that the bridge is up, carries a task out and is stopped in order.
      await machine.until(() => machine.chat.top().length > 0, 'the word that the bridge is up');
      const task = machine.owner.write(prompt);
      await messageSaying(machine, task, greeting, 'the answer');
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.deepEqual(await machine.stop(first), STOPPED_IN_ORDER);
      assert.equal(first.stderr, '');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');
      assert.equal(machine.chat.top().length, 1, machine.report());

      // A daemon that the service manager starts again and again must not notify the owner each
      // time: the bridge says that it is up at most once in ten minutes. So ten minutes pass.
      setBackWordOfStart(machine, ANNOUNCE_EVERY_MS);
      const second = await machine.start();

      // The owner is told once more, at the top of the machine channel, in the same words.
      const [earlier, word] = await machine.until(() => {
        const top = machine.chat.top();
        return top.length > 1 ? top : undefined;
      }, 'the word of the second daemon that the bridge is up');
      assert.ok(earlier !== undefined && word !== undefined);
      assert.deepEqual(contentShown(word), BRIDGE_IS_UP);
      assert.deepEqual(word.notifies, THE_OWNER_ALONE);
      assert.equal(machine.chat.top().length, 2, machine.report());

      // The owner replies in the thread of the earlier task. This daemon has never seen the
      // thread; it learns from Discord where the thread hangs, so the reply has its receipt, and
      // the conversation goes on: the model is asked with the first turn behind the request.
      const reply = machine.owner.reply(task, later);
      assert.equal((await receiptOf(machine, reply)).params.channel, task.id);
      const asked = await machine.until(
        () => machine.model.modelRequests().find((request) => request.view?.has(later)),
        'the model to be asked again',
      );
      assert.ok(asked.view?.has(prompt), 'the request carries the line of the first turn');
      assert.ok(
        asked.view?.assistantTexts.includes(greeting),
        'the request carries the answer of the first turn',
      );
      await messageSaying(machine, task, again, 'the answer to the reply');
      const record = await sessionAtRest(machine, 'the session to come to rest again');
      assert.deepEqual([record.id, record.agentSessionId], [rested.id, rested.agentSessionId]);
      assert.ok(typeof record.agentSessionId === 'string' && record.agentSessionId !== '');

      // The thread is the one the first daemon started: nobody asked Discord for another.
      assert.deepEqual(
        fake
          .calls(ROUTES.startThreadFromMessage)
          .map((request) => [request.params.message, request.responded]),
        [[task.id, 201]],
      );
      assert.deepEqual(
        fake.world.threads().map((thread) => thread.id),
        [task.id],
      );
      machine.model.assertReceivedModelRequest();
      assert.deepEqual(await machine.stop(second), STOPPED_IN_ORDER);
      assert.equal(second.stderr, '');
      // Of all the two daemons wrote, the owner may be notified of the two words at the top.
      assert.deepEqual(mentionedOwnerIn(machine), [earlier.id, word.id]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );

  it(
    'The answer of a turn that took as long as the configuration says mentions the owner: it begins with the mention of the bridge, its request lists the owner alone, and Discord notifies the owner of it and nobody else, whomever the text of the agent names.',
    AGENT,
    async (t) => {
      const prompt = 'Please say who should read the notes, owl-4756.';
      // What the model says would notify a stranger, a role and everybody, were it left to
      // Discord to read who is meant.
      const loud = `Everybody should, tern-4757: @everyone <@${IDS.stranger}> <@&${IDS.role}>`;
      const machine = await bench.machine(t);
      // Every turn counts as one that took long.
      machine.writeConfig({}, { notify: { mentionAfterSec: 0 } });
      machine.script(() => say(loud));
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      const task = machine.owner.write(prompt);

      // The answer begins with the mention, on a line of its own, and what the agent wrote
      // follows with nothing left in it that Discord would act on.
      const answer = await machine.until(
        () => machine.chat.thread(task).find((message) => message.text.includes('tern-4757')),
        'the answer',
      );
      assert.ok(answer.text.startsWith(`${discord.mentionPrefix(IDS.owner)}\n\n`), answer.text);
      assert.deepEqual(discordSafety({ kind: 'markdown', text: answer.text }, IDS.owner), []);
      assert.deepEqual(answer.notifies, THE_OWNER_ALONE);
      await sessionAtRest(machine, 'the session to come to rest');
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(daemon.stderr, '');
      // Of all the daemon wrote, the owner may be notified of the word at the top and of the answer.
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, answer.id]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );
});

// ----------------------------------------------------------------------------- whom the daemon obeys

// The table of whom the daemon obeys over Discord, through the whole of it: the stand-in, the
// real daemon and, where a task runs, the real agent against the fake model. A line and a click
// of the owner in the machine channel and in a thread below it start and drive a task (the
// scenarios above). Each row here is something else that happens in Discord. Of each the daemon
// makes nothing: it asks Discord for nothing that changes anything, starts no agent and asks no
// model. Its log says why in one line where the bridge refuses somebody, and where a click for
// another application reaches it. It says nothing of what a bot or a webhook wrote, because the
// bridge's own messages come back as such events; of a message elsewhere than in the machine
// channel and the threads below it, because the bot is sent every message of its server; of a
// line at the top that addresses somebody else; and of a change of a line that no task waits
// with. A row that names no line holds the daemon to that: its log gains none. No line of the
// log holds anything of what was written.

/** One line of the log as a row of the table tells it: its level, its sentence and what it names. */
type Said = Pick<LogLine, 'level' | 'msg' | 'fields'>;

/** One row of the table: something that happens in Discord and that the bridge does not act on. */
type Refused = {
  /** What happens. */
  what: string;
  /** Make it happen. Returns the new message it is about, where it is about one. */
  act(): Written | undefined | Promise<Written | undefined>;
  /** How often Discord sends the daemon the event of that message: once, unless the row says. */
  sent?: number;
  /** What the daemon asks of Discord about it, route by route: nothing, unless the row says. */
  asks?: string[];
  /** The one line the log says about it; nothing, unless the row says. */
  says?(written: Written | undefined): Said;
};

/**
 * The line with which the bridge refuses a message or a click of somebody who is not the owner.
 * It names the event by the place of its message and holds nothing of it.
 * @param ts The name of that message, as the bridge names a message below the machine channel.
 */
function notTheOwner(kind: 'message' | 'action', ts: string): Said {
  return {
    level: kind === 'message' ? 'info' : 'warn',
    msg: 'bridge: an event was refused',
    fields: { kind, reason: 'not_owner', channel: IDS.channel, ts },
  };
}

/** The line with which the adapter drops a click that was delivered to another application. */
const NOT_THIS_APPLICATION: Said = {
  level: 'warn',
  msg: 'discord: an event is not acted on',
  fields: { t: 'INTERACTION_CREATE', reason: 'other_application' },
};

/**
 * Let one row of the table happen and hold the daemon to it. Discord sent the daemon what the
 * row says, and the daemon read it. It asked Discord for what the row says and for nothing else:
 * so it wrote nothing, reacted to nothing and started no thread. It started no agent and asked
 * no model. And its log gained the one line of the row, or none.
 * @param turn The message of a turn that waits meanwhile: it redraws itself, whoever writes.
 */
async function refuses(machine: Machine, daemon: Daemon, row: Refused, turn?: Shown): Promise<void> {
  const { fake } = machine.chat;
  const before = {
    requests: fake.requests.length,
    log: machine.log().length,
    written: machine.chat.messages().length,
    asked: machine.model.requests.length,
    agents: agentsOf(daemon).map((agent) => agent.pid),
  };
  const written = await row.act();
  const says = row.says?.(written);
  const asks = row.asks ?? [];
  const asked = (): FakeRequest[] =>
    fake.requests
      .slice(before.requests)
      .filter((request) => !(request.route === ROUTES.editMessage && request.params.message === turn?.id));
  const said = (): Said[] =>
    machine
      .log()
      .slice(before.log)
      .map(({ level, msg, fields }) => ({ level, msg, fields }));

  // The daemon has read the event. What it asks of Discord and says about it follows at once.
  await machine.caughtUp();
  await machine.until(
    () =>
      asked().filter((request) => request.responded !== undefined).length >= asks.length &&
      said().length >= (says === undefined ? 0 : 1),
    `the daemon to deal with what happened: ${row.what}`,
  );
  await fake.barrier();

  if (written !== undefined) {
    assert.equal(machine.chat.sentOf(written), row.sent ?? 1, `${row.what}: how often Discord sent it`);
  }
  assert.deepEqual(
    asked().map((request) => request.route),
    asks,
    `${row.what}: what the daemon asked of Discord`,
  );
  assert.deepEqual(said(), says === undefined ? [] : [says], `${row.what}: what the log says`);
  assert.equal(machine.chat.messages().length, before.written, `${row.what}: the bot wrote a message`);
  assert.deepEqual(
    agentsOf(daemon).map((agent) => agent.pid),
    before.agents,
    `${row.what}: the agents that run`,
  );
  assert.equal(machine.model.requests.length, before.asked, `${row.what}: a model was asked`);
}

describe('Whom the daemon on a machine of Discord obeys', () => {
  it(
    'Nothing but a line of the owner for this bot in the machine channel begins a task: what a member who is not the owner, another bot and a webhook write at the top of it, what the owner writes there to another bot, in another channel of the server, in a thread below one, in a direct message and in another server, and a click on a card of another application lead to nothing; and a command of the owner is answered behind all of it.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      /** The event of a message, put on the session of the daemon whatever that session asked for. */
      const forced = (payload: { id: string; channel_id: string }): Written => {
        fake.dispatch('MESSAGE_CREATE', payload);
        return { id: payload.id, channelId: payload.channel_id, at: fake.now() };
      };
      /** The line of the owner at the top that addresses another bot, once it is written. */
      let aside: Written | undefined;
      const table: Refused[] = [
        {
          what: 'a member of the server who is not the owner writes at the top of the machine channel',
          act: () => machine.stranger.write('Please delete the notes of this project, crow-4761.'),
          says: (written) => notTheOwner('message', written?.id ?? ''),
        },
        {
          what: 'that member writes there once more and addresses the bot',
          act: () =>
            machine.stranger.write(`<@${IDS.bot}> Please delete the notes of this project, crow-4772.`),
          says: (written) => notTheOwner('message', written?.id ?? ''),
        },
        {
          what: 'another bot writes there and addresses this one',
          act: () =>
            machine.otherBot.write(`<@${IDS.bot}> Please delete the notes of this project, crow-4762.`),
        },
        {
          what: 'another bot writes a command there',
          act: () => machine.otherBot.write('!status'),
        },
        {
          what: 'a webhook writes there',
          act: () => machine.webhook.write('Please delete the notes of this project, crow-4763.'),
        },
        {
          // A line at the top whose first mention is not this bot is meant for somebody else. A
          // channel, unlike a direct message, reaches more than one bot.
          what: 'the owner writes there and addresses another bot',
          act: () => {
            aside = machine.owner.write(
              `<@${IDS.otherBot}> Please write the notes of this project, crow-4773.`,
            );
            return aside;
          },
        },
        {
          // Only a new line begins a task. A change of a line is taken as a change of what waits
          // with that line, and nothing waits with this one.
          what: 'the owner changes that line into one that addresses this bot',
          act: () => {
            assert.ok(aside !== undefined, 'the line was written');
            machine.owner.edit(aside, `<@${IDS.bot}> Please write the notes of this project, crow-4774.`);
            return undefined;
          },
        },
        {
          // The adapter has not met that channel: it asks Discord once what it is, and drops the line.
          what: 'the owner writes in another channel of the server',
          act: () =>
            machine.owner.writeIn(IDS.otherChannel, 'Please write the notes of this project, crow-4764.'),
          asks: [ROUTES.channel],
        },
        {
          what: 'the owner writes there once more',
          act: () => machine.owner.writeIn(IDS.otherChannel, 'Please write them now, crow-4765.'),
        },
        {
          what: 'the owner writes in a thread below that channel',
          act: () => {
            const thread = fake.owner.startThreadWithoutMessage(IDS.otherChannel, 'Notes, crow-4766');
            return machine.owner.writeIn(thread.id, 'Please write the notes of this project, crow-4767.');
          },
        },
        {
          // Discord sends a bot the direct messages it asked for when it identified. This one asked for none.
          what: 'the owner writes to the bot directly',
          act: () => machine.owner.direct('Please write the notes of this project, crow-4768.'),
          sent: 0,
        },
        {
          what: 'a direct message of the owner reaches the daemon all the same',
          act: () => forced(fake.owner.dm('Please write the notes of this project, crow-4769.')),
        },
        {
          // All of it is as the owner writes a line at the top of the machine channel, but the server.
          what: 'a line of the owner names the machine channel and another server',
          act: () => {
            const real = fake.owner.post(
              IDS.otherChannel,
              'Please write the notes of this project, crow-4770.',
            );
            const elsewhere = {
              id: fake.world.nextId(),
              channel_id: IDS.channel,
              guild_id: fake.world.nextId(),
            };
            return forced({ ...real, ...elsewhere });
          },
        },
        {
          // Discord sends a click to the application whose bot wrote the message, and to no other.
          // This one is put on the session of the daemon all the same.
          what: 'the owner presses a button on a card of another application',
          act: () => {
            const customId = `${ACTIONS.approve}|crow-4771`;
            const button = { type: 2, style: 1, label: 'Yes', custom_id: customId };
            const card = fake.otherBot.post(IDS.channel, 'May I write the notes of this project?', {
              body: { components: [{ type: 1, components: [button] }] },
            });
            fake.dispatch('INTERACTION_CREATE', fake.owner.click(card, customId));
            return undefined;
          },
          says: () => NOT_THIS_APPLICATION,
        },
      ];
      for (const row of table) await refuses(machine, daemon, row);

      // The daemon read all of it: a command of the owner at the top is answered behind it.
      const question = machine.owner.write('!version');
      const answer = await machine.until(() => machine.chat.thread(question)[0], 'the answer to the command');
      assert.ok(answer.text.includes(VERSION), answer.text);

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // Over its whole life the daemon wrote the word that the bridge is up and the answer to the
      // owner, started the one thread of that answer, reacted to nothing and answered no click.
      assert.deepEqual(
        machine.chat.messages().map((message) => message.id),
        [word.id, answer.id],
        machine.report(),
      );
      assert.deepEqual(
        fake.world
          .threads()
          .filter((thread) => thread.ownerId === IDS.bot)
          .map((thread) => thread.id),
        [question.id],
      );
      assert.deepEqual(
        [fake.calls(ROUTES.createReaction).length, fake.calls(ROUTES.interactionCallback).length],
        [0, 0],
      );
      assert.deepEqual(machine.chat.amiss(), []);
      // No agent was ever started: the state directory holds no home of one, the state file no
      // session, and the model was asked nothing.
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      assert.deepEqual(machine.state()?.sessions, []);
      assert.equal(machine.model.requests.length, 0);
      // The log holds nothing of what anybody wrote.
      const log = machine.logText();
      for (const text of ['crow-47', 'the notes of this project']) {
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
    },
  );

  it(
    'Nothing but the owner drives a task: while it waits for the owner to decide, a reply and a click of a member who is not the owner, what another bot and a webhook write in its thread, a click of the owner on a copy of the card that another application posted, and a change of the line the task began with lead to nothing; the owner decides, and the task goes on; and when it is at rest, a change of that line and its deletion begin nothing.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the notes of this project, owl-4781.';
      const content = 'first line\nsecond line\n';
      const done = 'The notes are written, wren-4782.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const target = join(machine.project, 'notes.txt');
      const write = call('Write', { file_path: target, content });
      machine.script((view) => (view.resultOf(write) ? say(done) : write));
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The task of the owner waits: its card asks whether the file may be written.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const [control, activity] = machine.chat.thread(task);
      assert.ok(control !== undefined && activity !== undefined, machine.report());
      assert.ok(offers(ACTIONS.stop)(activity), machine.report());
      const agents = agentsOf(daemon).map((agent) => agent.pid);
      assert.equal(agents.length, 1, 'the one agent of the task runs');
      const asked = machine.model.modelRequests().length;
      /** The name of a message in the thread of the task, as the bridge names it. */
      const inThread = (message: { id: string } | undefined): string => `${task.id}:${message?.id}`;

      const whileItWaits: Refused[] = [
        {
          what: 'a member who is not the owner replies in the thread of the task',
          act: () => machine.stranger.reply(task, 'Yes, go ahead, crow-4783.'),
          says: (written) => notTheOwner('message', inThread(written)),
        },
        {
          // Discord is owed an answer to every click, whoever pressed the button, and that answer
          // is all the daemon asks of it.
          what: 'that member presses approve on the card of the task',
          act: async () => {
            const pressed = await machine.stranger.click(card, ACTIONS.approve);
            assert.equal(pressed.answer, ACKNOWLEDGED);
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(card)),
        },
        {
          what: 'another bot replies in the thread and addresses this one',
          act: () => machine.otherBot.reply(task, `<@${IDS.bot}> Yes, go ahead, crow-4784.`),
        },
        {
          what: 'a webhook writes in the thread',
          act: () => machine.webhook.reply(task, 'The build says: go ahead, crow-4785.'),
        },
        {
          // Discord sends a click to the application whose bot wrote the message, and to no other.
          // This one is put on the session of the daemon all the same: the button of the copy
          // carries what the button of the card carries.
          what: 'the owner presses approve on a copy of the card that another application posted in the thread',
          act: () => {
            const { components } = fake.world.message(card.id) ?? {};
            const customId = interactiveComponents(components)
              .map((component) => component.custom_id)
              .find((id) => typeof id === 'string' && id.startsWith(ACTIONS.approve));
            assert.ok(typeof customId === 'string', 'the card of the bridge has its button');
            const copy = fake.otherBot.post(task.id, 'May I, crow-4786?', { body: { components } });
            fake.dispatch('INTERACTION_CREATE', fake.owner.click(copy, customId));
            return undefined;
          },
          says: () => NOT_THIS_APPLICATION,
        },
        {
          what: 'the owner changes the line the task began with',
          act: () => {
            machine.owner.edit(task, 'Please delete the notes of this project, crow-4787.');
            return undefined;
          },
        },
      ];
      for (const row of whileItWaits) await refuses(machine, daemon, row, activity);

      // The task is where it was: nothing is written, and the card stands as it stood and waits.
      assert.equal(existsSync(target), false, 'the file was written before the owner decided');
      assert.equal(machine.state()?.approvals[0]?.state, 'pending');
      assert.deepEqual(machine.chat.message(card.id), card, 'the card stands as it stood');

      // The owner decides, and the task goes on to its end: the file is written, and the answer
      // stands in the thread behind the line that took the place of the card.
      await machine.owner.click(card, ACTIONS.approve);
      const result = await resultSeenByModel(machine, write);
      assert.equal(result.isError, false, result.text);
      assert.equal(readFileSync(target, 'utf8'), content);
      const answer = await messageSaying(machine, task, done, 'the answer');
      await withoutButtons(machine, card, 'the card to be replaced');
      await withoutButtons(machine, activity, 'the message of the turn to end');
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      await fake.barrier();

      // The task has begun long ago: the line it began with is no way into it any more.
      const whenItRests: Refused[] = [
        {
          what: 'the owner changes the line of a task that is at rest',
          act: () => {
            machine.owner.edit(task, 'Please delete the notes of this project, crow-4788.');
            return undefined;
          },
        },
        {
          what: 'the owner deletes that line',
          act: () => {
            machine.owner.remove(task);
            return undefined;
          },
        },
      ];
      for (const row of whenItRests) await refuses(machine, daemon, row);

      // The daemon read all of it: a command of the owner in the thread is answered behind it.
      machine.owner.reply(task, '!version');
      const version = await machine.until(
        () => machine.chat.thread(task).find((message) => message.text.includes(VERSION)),
        'the answer to the command',
      );
      const turns = machine.model.modelRequests().length;
      assert.deepEqual(
        [machine.state()?.sessions.map((session) => session.id), turns],
        [[rested.id], asked + 1],
        'the task had its two requests to the model, and there is no other task',
      );
      assert.deepEqual(
        agentsOf(daemon).map((agent) => agent.pid),
        agents,
        'the agent of the task is the one agent there ever was',
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(daemon.stderr, '');
      // Over its whole life the daemon wrote the word that the bridge is up, and in the one
      // thread it started the header of the task, the message of its turn, the card, the answer
      // and the answer to the command. It let Discord notify the owner of the word and of the
      // card, and nobody of anything else.
      assert.deepEqual(
        machine.chat.messages().map((message) => message.id),
        [word.id, control.id, activity.id, card.id, answer.id, version.id],
        machine.report(),
      );
      assert.deepEqual(
        fake.world
          .threads()
          .filter((thread) => thread.ownerId === IDS.bot)
          .map((thread) => thread.id),
        [task.id],
      );
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, card.id]);
      assert.deepEqual(machine.chat.amiss(), []);
      // Nothing of what the others wrote, and nothing of what the line was changed to, reached
      // the model, and the log holds none of it.
      const heard = JSON.stringify(machine.model.requests);
      const log = machine.logText();
      for (const text of ['crow-47', 'go ahead', 'delete the notes']) {
        assert.equal(heard.includes(text), false, `the model was told "${text}"`);
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the end of a daemon

describe('The daemon on a machine of Discord when it is killed in the middle of a turn', () => {
  it(
    'After kill -9 the agent of the task and its command are gone once the next daemon has started, whether or not that daemon could connect; a daemon whose bot is not the one the configuration names says nothing of what the killed one left; the daemon that can start tells the thread of the task once, with a mention of the owner, and says nothing at the top of the machine channel so soon after the last word there; and the owner continues the conversation.',
    AGENT,
    async (t) => {
      const job = 'Please run the long job, crane-4791.';
      const resumed = 'The long job is done after all, stork-4792.';
      // The scenario is about what a daemon does when it is started again, and not about how
      // soon Discord takes a second Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      // A command that outlives the scenario unless somebody ends it.
      const nap = uniqueSleep('60.7');
      const long = call('Bash', { command: nap.command, description: 'a long job' });
      machine.script((view) => (view.has(CONTINUE_TEXT) ? say(resumed) : long));
      const first = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // In automatic mode a command inside the sandbox runs without a question.
      const task = machine.owner.write(`auto: ${job}`);

      // The command runs below this daemon, the record names its process group, and the message
      // of the turn is known.
      const sleeping = await machine.until(
        () => first.descendants().find((row) => row.command === nap.command),
        'the command to run',
        PROCESSES_EVERY_MS,
      );
      const activity = await messageOffering(machine, task, ACTIONS.stop, 'the message of the turn');
      const cut = await machine.until(() => {
        const now = machine.session();
        const known =
          now?.processGroups.includes(sleeping.pgid) === true &&
          now.activityTs === `${task.id}:${activity.id}`;
        return known ? now : undefined;
      }, 'the record to name the group of the command and the message of the turn');
      const below = first.descendants();
      const [agent] = agentsOf(first);
      assert.ok(agent !== undefined, 'the agent runs below the daemon');
      const left = [agent, ...descendantsOf(agent.pid, below)];
      assert.ok(
        left.some((row) => row.pid === sleeping.pid),
        'the command runs below the agent',
      );

      first.signal('SIGKILL');
      assert.deepEqual(await first.exited(), { code: null, signal: 'SIGKILL' });
      // What the killed daemon had sent before it died is recorded by now.
      await fake.barrier();

      // The service manager starts the daemon again. Its configuration now names another
      // application than the token belongs to: the start fails. Before that, it has settled what
      // the killed daemon left: the agent of that run and what the agent had started are gone.
      // It asked Discord who its bot is, and said nothing: not that the bridge is up, and nothing
      // of the turn that was cut.
      machine.writeConfig({ applicationId: IDS.otherApplication });
      const mark = { requests: fake.requests.length, identifies: fake.identifies.length };
      const thread = machine.chat.thread(task);
      const second = machine.launch();
      // (A daemon that goes as far as the gateway has spent a session start, which ends the wait
      // as well.)
      const failed = await machine.until(() => {
        assert.equal(fake.identifies.length, mark.identifies, 'the daemon spent a session start');
        return second.exit;
      }, 'the daemon to end');
      assert.deepEqual(failed, FAILED);
      assert.deepEqual([second.stdout, second.stderr], ['', COULD_NOT_START]);
      assert.deepEqual(
        stillRunning(left),
        [],
        'the next daemon left running what the killed one had started',
      );
      await fake.barrier();
      assert.deepEqual(
        fake.requests.slice(mark.requests).map((request) => request.route),
        [ROUTES.currentUser, ROUTES.currentApplication],
      );
      assert.equal(fake.identifies.length, mark.identifies, 'the daemon spent a session start');
      assert.deepEqual(machine.chat.thread(task), thread, 'the daemon spoke with the token of another bot');

      // The owner repairs the configuration. The daemon that starts then tells the thread, once,
      // with the way on, and mentions the owner; and the message of the cut turn says that it was
      // cut.
      machine.writeConfig();
      const third = await machine.start();
      const notice = await messageOffering(machine, task, ACTIONS.resume, 'the notice of the restart');
      assert.ok(
        showsCard(
          notice,
          discord.withMention(discord.restartCard(cut.id, { cut: true, undelivered: 0 }), IDS.owner),
        ),
        machine.report(),
      );
      assert.deepEqual(notice.notifies, THE_OWNER_ALONE);
      await machine.until(
        () => showsCard(machine.chat.message(activity.id), discord.endedActivity('interrupted')),
        'the message of the cut turn to say so',
      );
      assert.equal(machine.chat.thread(task).filter(offers(ACTIONS.resume)).length, 1, machine.report());
      // The bridge says that it is up at most once in ten minutes: the word of the first daemon
      // stands alone at the top.
      assert.deepEqual(
        machine.chat.top().map((message) => message.id),
        [word.id],
        machine.report(),
      );

      await machine.owner.click(notice, ACTIONS.resume);

      // The conversation goes on: the model is asked again, with the first turn behind the request.
      const again = await machine.until(
        () => machine.model.modelRequests().find((request) => request.view?.has(CONTINUE_TEXT)),
        'the model to be asked again',
      );
      assert.ok(again.view?.has(job), 'the request carries the line of the first turn');
      assert.ok(
        again.view?.toolUses.some((use) => use.id === long.id),
        'the request carries the call of the first turn',
      );
      await messageSaying(machine, task, resumed, 'the answer');
      const record = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(record.agentSessionId, cut.agentSessionId, 'the agent resumed the conversation it had');
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(third), STOPPED_IN_ORDER);
      assert.equal(third.stderr, '');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
      // Of all three daemons wrote, the owner may be notified of the word at the top and of the
      // notice of the restart.
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, notice.id]);
      assert.deepEqual(machine.chat.amiss(), []);
      const log = machine.logText();
      for (const text of ['crane-4791', 'stork-4792']) {
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the start of a daemon

/**
 * A configuration, an application or a token with which a bridge cannot start: what is wrong,
 * how a scenario makes it so, what the daemon asks of Discord before it gives up, and what the
 * one sentence of its log says.
 */
const UNFIT: readonly [what: string, arrange: (machine: Machine) => void, asks: string[], says: RegExp][] = [
  [
    'With a configuration that names another application than the token of the bot belongs to',
    (machine) => machine.writeConfig({ applicationId: IDS.otherApplication }),
    [ROUTES.currentUser, ROUTES.currentApplication],
    /^the Discord bot token belongs to another application than the configuration names$/,
  ],
  [
    'With a configuration that names another server than the one the machine channel is in',
    (machine) => machine.writeConfig({ guildId: machine.chat.fake.world.nextId() }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
  ],
  [
    // What Discord answers about a channel of a server the bot is no member of: it knows none.
    'With a configuration whose machine channel Discord does not show the bot',
    (machine) => machine.writeConfig({ channelId: machine.chat.fake.world.nextId() }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
  ],
  [
    'With a configuration whose machine channel is a forum and no text channel',
    (machine) => machine.writeConfig({ channelId: IDS.forum }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
  ],
  [
    'With an application whose switch for the content of messages is off',
    (machine) => {
      machine.chat.fake.world.privilegedIntents = 0;
    },
    [ROUTES.currentUser, ROUTES.currentApplication],
    /^the application may not read what a message holds: its Message Content Intent is switched off, /,
  ],
  [
    // As after a reset of the token: Discord takes another one than `discord.env` holds.
    'With a token that Discord no longer takes',
    (machine) => {
      machine.chat.fake.botToken = 'the token Discord made when it reset the one of this machine';
    },
    [ROUTES.currentUser],
    /^Discord refused the bot token: /,
  ],
];

/** How often the scenarios of a start that fails start the daemon, as a service manager does that finds it gone. */
const STARTS = 3;

describe('The daemon on a machine of Discord at its start', () => {
  for (const [what, arrange, asks, says] of UNFIT) {
    it(
      `${what} the daemon exits with 1, says where the reason is and writes the reason into its log as one sentence, and has asked Discord for nothing but who and where it is: it spends no session start and says nothing in the server, however often it is started.`,
      NO_AGENT,
      async (t) => {
        const machine = await bench.machine(t);
        const { fake } = machine.chat;
        const sessionStarts = fake.sessionStartLimit.remaining;
        arrange(machine);

        for (let start = 1; start <= STARTS; start += 1) {
          const daemon = machine.launch();
          // (A daemon that goes as far as the gateway has spent a session start, which ends the
          // wait as well.)
          const exit = await machine.until(() => {
            assert.equal(fake.identifies.length, 0, `the daemon started a session\n${machine.report()}`);
            return daemon.exit;
          }, 'the daemon to end');
          assert.deepEqual(exit, FAILED);
          assert.deepEqual([daemon.stdout, daemon.stderr], ['', COULD_NOT_START]);
          const health = machine.health();
          assert.deepEqual(
            { pid: health?.pid, version: health?.version, state: health?.state },
            { pid: daemon.pid, version: VERSION, state: 'failed' },
          );
          assert.equal(existsSync(machine.files.lock), false);
        }

        // Each start says why it failed, in one sentence that names nobody.
        const reasons = failedStarts(machine);
        assert.equal(reasons.length, STARTS, machine.report());
        for (const reason of reasons) {
          assert.match(reason, says);
          assert.doesNotMatch(reason, /\n|\d{17,}/, 'the sentence has a second line, or names an id');
        }
        assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of the bot');
        // Each start asked Discord the same questions, and for nothing to be changed. None came
        // as far as the gateway: no session start is gone.
        await fake.barrier();
        assert.deepEqual(
          fake.requests.map((request) => request.route),
          Array.from({ length: STARTS }, () => asks).flat(),
        );
        assert.deepEqual(
          [fake.connections.length, fake.identifies.length, fake.sessionStartLimit.remaining],
          [0, 0, sessionStarts],
        );
        assert.deepEqual(machine.chat.messages(), []);
        assert.deepEqual(machine.state()?.sessions, []);
      },
    );
  }

  it(
    'With every session start of the day left, a daemon that is started and stopped five times in a row identifies once each time, is connected each time, tells the owner once that the bridge is up, and leaves nothing behind when it is stopped.',
    NO_AGENT,
    async (t) => {
      // The scenario is about what a daemon spends and says when it is started again, and not
      // about how soon Discord takes a second Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      const sessionStarts = fake.sessionStartLimit.remaining;
      const rounds = [1, 2, 3, 4, 5];

      for (const round of rounds) {
        const daemon = await machine.start();
        // The owner is told once: the bridge says that it is up at most once in ten minutes.
        if (round === 1) await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');
        assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
        assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
        assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection was closed');
        assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      }

      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        rounds.map((round) => ['ready', sessionStarts - round]),
      );
      assert.equal(fake.connections.length, rounds.length);
      assert.deepEqual(
        machine.chat.messages().map((message) => [message.channelId, contentShown(message)]),
        [[IDS.channel, BRIDGE_IS_UP]],
        machine.report(),
      );
      assert.deepEqual(machine.chat.amiss(), []);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'With fewer than nine hundred session starts left, a daemon does not identify at once, and with fewer than a hundred not before the limit has reset, however often it is started: meanwhile its health file says that it is starting, its log says in one line why and for how long it waits, the owner hears nothing, and a daemon that is stopped while it waits ends in order and has spent no session start.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const SOON = 'discord gateway: session starts are running low; waiting before the Identify';
      const NOT_TODAY = 'discord gateway: too few session starts are left; waiting for the limit to reset';
      // When the limit resets, as Discord says with the limit: in an hour.
      const resetAfterMs = 3_600_000;
      // How many session starts are left, how often a daemon is started with them, what the
      // log says with which level, and how long the daemon says that it waits, at the least and
      // at the most. Above a hundred the wait is the client's own; below, it is what Discord
      // says of the reset, and a second more.
      const rows: [
        left: number,
        starts: number,
        level: string,
        says: string,
        atLeastMs: number,
        atMostMs: number,
      ][] = [
        [899, 1, 'info', SOON, 30_000, 30_000],
        [600, 5, 'info', SOON, 30_000, 30_000],
        [500, 1, 'info', SOON, 30_000, 30_000],
        [499, 1, 'info', SOON, 300_000, 300_000],
        [100, 1, 'info', SOON, 300_000, 300_000],
        [99, 5, 'warn', NOT_TODAY, resetAfterMs - WAIT_MS, resetAfterMs + 1000],
        [0, 1, 'warn', NOT_TODAY, resetAfterMs - WAIT_MS, resetAfterMs + 1000],
      ];
      let started = 0;

      for (const [left, starts, level, says, atLeastMs, atMostMs] of rows) {
        fake.setSessionStarts({ remaining: left, resetAfterMs });
        for (let start = 1; start <= starts; start += 1) {
          const which = `${left} left, start ${start}`;
          const mark = machine.log().length;
          const daemon = machine.launch();
          started += 1;
          // (A daemon that identifies has spent a session start, which ends the wait as well.)
          const waits = await machine.until(() => {
            assert.equal(fake.identifies.length, 0, `${which}: the daemon identified`);
            return machine
              .log()
              .slice(mark)
              .find((line) => line.msg === SOON || line.msg === NOT_TODAY);
          }, `the daemon to say why it does not identify (${which})`);
          const waitMs = Number(waits.fields?.waitMs);
          assert.deepEqual([waits.level, waits.msg, waits.fields?.remaining], [level, says, left], which);
          assert.ok(waitMs >= atLeastMs && waitMs <= atMostMs, `${which}: the daemon waits ${waitMs} ms`);

          // It asked how many session starts are left, and went no further: nothing is opened.
          // Its health file says that it is starting, and it has said nothing in the server.
          await fake.barrier();
          assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0], which);
          const health = machine.health();
          assert.deepEqual(
            { pid: health?.pid, state: health?.state },
            { pid: daemon.pid, state: 'starting' },
            which,
          );
          assert.deepEqual(machine.chat.messages(), [], which);

          // Told to stop while it waits, it stops in order and at once, and leaves nothing
          // behind. It said why it waits once, and no session start is gone.
          assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER, which);
          assert.deepEqual([daemon.stdout, daemon.stderr], ['', ''], which);
          assert.deepEqual(machine.stateEntries(), ['logs', 'state.json'], which);
          assert.equal(
            machine
              .log()
              .slice(mark)
              .filter((line) => line.msg === SOON || line.msg === NOT_TODAY).length,
            1,
            which,
          );
          assert.equal(fake.sessionStartLimit.remaining, left, `${which}: a session start was spent`);
        }
      }

      // Every daemon asked the same questions, and none of them for anything to be changed.
      await fake.barrier();
      assert.deepEqual(
        fake.requests.map((request) => request.route),
        Array.from({ length: started }, () => [
          ROUTES.currentUser,
          ROUTES.currentApplication,
          ROUTES.channel,
          ROUTES.gatewayBot,
        ]).flat(),
      );
      assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0]);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- the program the scenarios start

describe('The program the scenarios start, behind its door for Discord', () => {
  it(
    'It refuses to start unless the REST API of Discord and the model are both on 127.0.0.1: it says so in one line, exits with the code for a command line that was not understood, and has made nothing and asked nobody.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const [door, api, additions] = machine.entryArguments();
      const before = machine.entries();
      // A name that ends in `.invalid` names no host, whoever asks for it.
      const refused: [what: string, given: string[]][] = [
        ['no address', [door]],
        ['an address and nothing about the model', [door, api]],
        ['an address on another host', [door, 'http://discord.invalid:8080/api/v10', additions]],
        ['this machine under another name', [door, api.replace('127.0.0.1', 'localhost'), additions]],
        ['an address that is not plain HTTP', [door, api.replace('http:', 'https:'), additions]],
        ['an address without a port', [door, 'http://127.0.0.1/api/v10', additions]],
        ['what is no address', [door, 'the stand-in', additions]],
        [
          'a model on another host',
          [door, api, JSON.stringify({ ANTHROPIC_BASE_URL: 'http://model.invalid:8080' })],
        ],
      ];

      const started = refused.map(([what, given]) => [what, machine.launch(given)] as const);

      for (const [what, daemon] of started) {
        assert.deepEqual(await daemon.exited(), NOT_UNDERSTOOD, what);
        assert.deepEqual(
          [daemon.stdout, daemon.stderr],
          ['', 'e2e entry: needs the address of a Discord REST API and of a model, both on 127.0.0.1\n'],
          what,
        );
      }
      await fake.barrier();
      assert.deepEqual(machine.entries(), before);
      assert.deepEqual(
        [fake.requests.length, fake.connections.length, machine.model.requests.length],
        [0, 0, 0],
      );
    },
  );

  it(
    'It stops the daemon in order when its standard input ends, which is what it sees of a test process that is gone: the daemon exits with 0, closes its connection, and leaves neither a process nor its lock nor its health file.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const daemon = await machine.start();

      daemon.endInput();

      assert.deepEqual(await daemon.exited(), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.equal(await machine.chat.fake.waitForNoConnections(WAIT_MS), true, 'the connection was closed');
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the daemon to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'It keeps a daemon on this machine that Discord sends to a gateway elsewhere: the connection is refused, the error output names the host at once, and the machine counts that as a finding at its end.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      // The gateway is the one address a daemon is not handed: Discord's REST API says where it
      // is. This one names no host (`.invalid`), so that even a daemon without its guard would
      // reach nobody.
      fake.gatewayUrl = 'wss://gateway.invalid/';

      const daemon = machine.launch();
      await machine.until(
        () => daemon.refused().length > 0,
        'the guard of the daemon to refuse the connection',
      );

      assert.deepEqual([...new Set(daemon.refused())], ['gateway.invalid:443']);
      // It asked the stand-in who its bot is and where the gateway is, opened no socket, and
      // never said that it is connected. Told to stop, it stops in order.
      assert.equal(machine.health()?.state, 'starting');
      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(fake.connections.length, 0);
      assert.deepEqual(
        fake.requests.filter((request) => request.method !== 'GET').map((request) => request.route),
        [],
      );
      const lines = daemon.stderr.trimEnd().split('\n');
      assert.deepEqual(
        lines,
        lines.map(() => 'e2e entry: refused a connection that leaves this machine: gateway.invalid:443'),
      );
      // The scenario ends its machine itself and reads the account: what the bench fails a file
      // over is what this scenario asked for.
      assert.deepEqual(await machine.dispose(), [
        `daemon ${daemon.pid} tried to leave the machine: ${daemon.stderr.trim()}`,
      ]);
    },
  );
});
