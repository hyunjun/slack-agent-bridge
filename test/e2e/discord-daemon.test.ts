import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { defaultMaxRunningTurns } from '../../src/config.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import { SESSION_RETENTION_MS } from '../../src/core/sessions.ts';
import type { ApprovalRecord, SessionRecord } from '../../src/core/types.ts';
import { STOP_DEADLINE_MS } from '../../src/daemon.ts';
import type { Health } from '../../src/health.ts';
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
import {
  answers,
  type FakeDiscord,
  type FakeRequest,
  IDS,
  type InteractionPayload,
  interactiveComponents,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { installLoopbackGuard } from '../fakes/loopback-guard.ts';
import {
  allowedBy,
  Bench,
  type Click,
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
  TRIES_AGAIN_AT_ONCE,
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
//
// A daemon here waits by the times of production but for the waits its machine names
// (`DaemonWaits` of `discord-bridge.ts`): every machine names the pace of the outbox, and a
// scenario names another wait where it would sit that time out although its length shows
// nothing, and says so there. No scenario holds a daemon to the length of such a time: the
// numbers of production are held by `test/unit/app-waits.test.ts`.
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

/**
 * What Discord goes by for the buttons of a message, written out for the same reason: a row of
 * buttons and a button by their numbers, the look of a button that stands out and of one that
 * does not, how long the id a button carries and the word it shows may be, and the flag of a
 * message of which no preview of an address is drawn.
 */
const ROW = 1;
const BUTTON = 2;
const STANDS_OUT = 1;
const PLAIN = 2;
const CUSTOM_ID_HOLDS = 100;
const LABEL_HOLDS = 80;
const NO_PREVIEW = 4;

/**
 * The words on the two buttons of a card that asks before a task is switched to automatic mode,
 * as the owner reads them: the one that takes the question back, and the one that confirms, on
 * the header of a task and on the card of an approval.
 */
const TAKES_BACK = '취소';
const SWITCHES = '자동으로 전환';
const APPROVES_AND_SWITCHES = '승인 + 자동';

/** Whom a message notifies by Discord's rule: nobody, and the owner alone. */
const NOBODY = { users: [], roles: [], everyone: false };
const THE_OWNER_ALONE = { users: [IDS.owner], roles: [], everyone: false };

/** Everything the bridge says on this machine: the builders of Discord's chat profile. */
const discord = createRenderer(discordProfile);

/** The word at the top of the machine channel that the bridge is up, as the bot shows it. */
const BRIDGE_IS_UP = shownAs(discord.withMention(discord.notices.started(MACHINE_NAME, VERSION), IDS.owner));

/**
 * Who may be notified of a message with which the bridge means to reach the owner, as its
 * request says it: the owner alone, and nobody whom Discord would read out of the text. And who
 * may be notified of any other message: nobody.
 */
const MAY_NOTIFY_THE_OWNER = { parse: [], users: [IDS.owner] };
const MAY_NOTIFY_NOBODY = { parse: [] };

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

/** A message as it stands once it offers a button. */
function onceItOffers(machine: Machine, message: Shown, actionId: string, what: string): Promise<Shown> {
  return machine.until(() => {
    const now = machine.chat.message(message.id);
    return now !== undefined && offers(actionId)(now) ? now : undefined;
  }, what);
}

/** The card of a thread that asks the owner to decide and is none of the cards before it, once there is one. */
function nextCard(machine: Machine, task: Written, before: readonly Shown[], what: string): Promise<Shown> {
  return machine.until(
    () =>
      machine.chat
        .thread(task)
        .find((message) => offers(ACTIONS.approve)(message) && !before.some(({ id }) => id === message.id)),
    what,
  );
}

/** The `custom_id` of a button of a message, as the adapter writes it: the action, a bar, and the id it carries. */
function customIdOf(message: Shown, actionId: string): string {
  const button = message.buttons.find((candidate) => candidate.actionId === actionId);
  assert.ok(button !== undefined, `the message shows no button ${actionId}`);
  return `${button.actionId}|${button.value}`;
}

/**
 * Holds that a click was answered as Discord wants it: with the word that takes a click and
 * leaves the message to be changed later, in the time Discord gives.
 */
function assertAnsweredInTime(click: Click, what: string): void {
  assert.equal(click.answer, ACKNOWLEDGED, what);
  assert.ok(click.afterMs <= CLICK_ANSWERED_WITHIN_MS, `${what} was answered after ${click.afterMs} ms`);
}

/**
 * The header of the task of a machine as the bridge draws it: in the mode the task is in, and
 * as the question in front of the switch to automatic mode where it asks.
 */
function headerOf(
  machine: Machine,
  sessionId: string,
  mode: 'ask' | 'auto',
  asking = false,
): Parameters<typeof shownAs>[0] {
  return discord.controlCard({
    sessionId,
    agent: 'claude',
    machine: MACHINE_NAME,
    cwd: machine.project,
    project: PROJECT_ALIAS,
    home: machine.home,
    mode,
    autoAvailable: true,
    ...(asking ? { asking: true } : {}),
  });
}

/**
 * What the card of an approval shows once it asks: the card as it was posted, with the line of
 * its question above what is to be done, which the card shows as code. The line is the one the
 * bridge writes on every such card of this machine, whatever the request.
 */
function askingAbout(card: Shown, approval: Pick<ApprovalRecord, 'id' | 'offers'>): string {
  const question = discord
    .approvalCard(
      { id: 'r1', kind: 'edit', tool: 'Write', summary: 'a change', detail: 'a change', escalation: false },
      {
        agent: 'claude',
        sessionId: 'a-session',
        approvalId: approval.id,
        mode: 'ask',
        machine: MACHINE_NAME,
        cwd: '/',
        offers: approval.offers,
        asking: true,
      },
    )
    .card.lines.at(-1);
  assert.ok(question?.includes('자동 모드'), 'the line of the question says what the choice means');
  const at = card.text.indexOf('\n```\n');
  assert.ok(at > 0, 'the card shows what is to be done as code');
  return `${card.text.slice(0, at)}\n${question}${card.text.slice(at)}`;
}

/** The two buttons of a card that asks, and what its request says of who may be notified. */
type Question = {
  /** The action of the button that takes the question back, and of the one that confirms. */
  takesBack: string;
  confirms: string;
  /** The word on the button that confirms. */
  word: string;
  /** The id both buttons carry: that of the session, or that of the approval. */
  id: string;
  /** Who may be notified, as the card said it when it was posted. */
  mayNotify: unknown;
};

/**
 * Holds that a card left this machine as a card that asks leaves it. The request that made the
 * message what it is now replaced the whole of it: the text the message shows; one row of two
 * buttons, first the one that takes the question back and then, standing out, the one that
 * confirms, each with the id of its card behind its action and neither longer than Discord
 * takes; who may be notified, as the card said it when it was posted; and no preview.
 */
function assertLeftAsQuestion(machine: Machine, asking: Shown, question: Question): void {
  const { takesBack, confirms, word, id, mayNotify } = question;
  const buttons = [
    { type: BUTTON, style: PLAIN, label: TAKES_BACK, custom_id: `${takesBack}|${id}` },
    { type: BUTTON, style: STANDS_OUT, label: word, custom_id: `${confirms}|${id}` },
  ];
  assert.deepEqual(machine.chat.fake.world.message(asking.id)?.sent.at(-1), {
    kind: 'edit',
    body: {
      content: asking.text,
      components: [{ type: ROW, components: buttons }],
      allowed_mentions: mayNotify,
      flags: NO_PREVIEW,
    },
  });
  for (const button of buttons) {
    assert.ok(button.custom_id.length <= CUSTOM_ID_HOLDS, `${button.custom_id} is too long for a button`);
    assert.ok(button.label.length <= LABEL_HOLDS, `${button.label} is too long for a button`);
  }
}

/**
 * Do something in the server, with every click Discord sends the daemon for it changed on its
 * way, or kept from the daemon where `change` gives none: what the daemon is handed is no click
 * Discord itself would send.
 */
function withClicksChanged(
  fake: FakeDiscord,
  change: (click: InteractionPayload) => Record<string, unknown> | null,
  act: () => void,
): void {
  const unchanged = fake.onDispatch((dispatch) => {
    if (dispatch.t !== 'INTERACTION_CREATE') return undefined;
    const changed = change(dispatch.d as InteractionPayload);
    return changed === null ? null : { t: dispatch.t, d: changed };
  });
  try {
    act();
  } finally {
    unchanged();
  }
}

/** A click that names another button than the one that was pressed: the `custom_id` Discord sends is replaced. */
const namedAs =
  (customId: string) =>
  (click: InteractionPayload): Record<string, unknown> => ({
    ...click,
    data: { ...click.data, custom_id: customId },
  });

/** The lines of a log from the `from`th on that tell of a click the bridge took in, each as a row of a table tells one. */
function clicksTold(machine: Machine, from: number): Said[] {
  return machine
    .log()
    .slice(from)
    .filter((line) => /^bridge: a (click|tap) /.test(line.msg))
    .map(({ level, msg, fields }) => ({ level, msg, fields }));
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
      // owner and nobody else. A button of Discord cannot ask a question before it acts, so the
      // choice that also switches to automatic mode is offered by a button that only asks.
      assert.deepEqual(
        card.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto],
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
 * Where a look at a machine stood: how many requests the stand-in Discord held, how many lines
 * the log, which messages of the bot stood in the server, how many requests the model had, and
 * which agents ran. What comes after a look is what lies beyond these.
 */
type Looked = {
  requests: number;
  log: number;
  written: ReadonlySet<string>;
  asked: number;
  agents: readonly number[];
};

/**
 * Let one row of the table happen and hold the daemon to it. Discord sent the daemon what the
 * row says, and the daemon read it. It asked Discord for what the row says and for nothing else:
 * so it wrote nothing, reacted to nothing and started no thread. It started no agent and asked
 * no model. And its log gained the one line of the row, or none.
 * @param turn The message of a turn that waits meanwhile: it redraws itself, whoever writes.
 * @param from Where the look of the row before this one stood. The row is then held to
 *   everything since that look, and not only to what follows its own event. Without it the
 *   machine is looked at before the row begins.
 * @returns Where the look of this row stood.
 */
async function refuses(
  machine: Machine,
  daemon: Daemon,
  row: Refused,
  turn?: Shown,
  from?: Looked,
): Promise<Looked> {
  const { fake } = machine.chat;
  const before: Looked = from ?? {
    requests: fake.requests.length,
    log: machine.log().length,
    written: new Set(machine.chat.messages().map((message) => message.id)),
    asked: machine.model.requests.length,
    agents: agentsOf(daemon).map((agent) => agent.pid),
  };
  const written = await row.act();
  const says = row.says?.(written);
  const asks = row.asks ?? [];
  /** The requests since the look before, without the redraws of the turn that waits. */
  const asked = (to?: number): FakeRequest[] =>
    fake.requests
      .slice(before.requests, to)
      .filter((request) => !(request.route === ROUTES.editMessage && request.params.message === turn?.id));
  const said = (lines: readonly LogLine[]): Said[] =>
    lines.slice(before.log).map(({ level, msg, fields }) => ({ level, msg, fields }));

  // The daemon has read the event. What it asks of Discord and says about it follows at once.
  await machine.caughtUp();
  await machine.until(
    () =>
      asked().filter((request) => request.responded !== undefined).length >= asks.length &&
      said(machine.log()).length >= (says === undefined ? 0 : 1),
    `the daemon to deal with what happened: ${row.what}`,
  );
  await fake.barrier();

  // The look the row is held to. Each record is read once, and where that reading stood is
  // where the next row begins: what the daemon does behind this look is held against that row.
  const requests = fake.requests.length;
  const log = machine.log();
  const messages = machine.chat.messages().map((message) => message.id);
  if (written !== undefined) {
    assert.equal(machine.chat.sentOf(written), row.sent ?? 1, `${row.what}: how often Discord sent it`);
  }
  assert.deepEqual(
    asked(requests).map((request) => request.route),
    asks,
    `${row.what}: what the daemon asked of Discord`,
  );
  assert.deepEqual(said(log), says === undefined ? [] : [says], `${row.what}: what the log says`);
  assert.deepEqual(
    messages.filter((id) => !before.written.has(id)),
    [],
    `${row.what}: the bot wrote a message`,
  );
  const agents = agentsOf(daemon).map((agent) => agent.pid);
  assert.deepEqual(agents, before.agents, `${row.what}: the agents that run`);
  const askedOfModel = machine.model.requests.length;
  assert.equal(askedOfModel, before.asked, `${row.what}: a model was asked`);
  return { requests, log: log.length, written: new Set(messages), asked: askedOfModel, agents };
}

/**
 * Let the rows of a table happen one after the other and hold the daemon to each (`refuses`).
 * Every row begins where the look of the row before it stood, so the table accounts for all the
 * daemon did while it lasted: a request, a line of the log, a message, a question to the model
 * or an agent that comes behind the look of one row fails the next. Behind the last row the
 * machine is looked at once more, with nothing made to happen: what came late for that row
 * fails there. The process table is read once before the first row and once for every look.
 * @param turn The message of a turn that waits meanwhile.
 * @param over What the scenario holds the machine to when a row is over, beside what `refuses`
 *   holds: it reads, and makes nothing happen.
 */
async function refusesEach(
  machine: Machine,
  daemon: Daemon,
  table: readonly Refused[],
  turn?: Shown,
  over?: (row: Refused) => void,
): Promise<void> {
  let looked: Looked | undefined;
  for (const row of table) {
    looked = await refuses(machine, daemon, row, turn, looked);
    over?.(row);
  }
  const last = table.at(-1);
  if (last === undefined) return;
  const nothingMore: Refused = { what: `behind the last row (${last.what})`, act: () => undefined };
  await refuses(machine, daemon, nothingMore, turn, looked);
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
          // A mention of the owner calls no bot: the line is handed to the bridge like any other,
          // and the bridge refuses whoever wrote it.
          what: 'that member writes there and mentions the owner first',
          act: () =>
            machine.stranger.write(
              `<@${IDS.owner}> says: please delete the notes of this project, crow-4775.`,
            ),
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
          what: 'another bot writes there and mentions the owner first',
          act: () =>
            machine.otherBot.write(`<@${IDS.owner}> Please delete the notes of this project, crow-4780.`),
        },
        {
          what: 'a webhook writes there',
          act: () => machine.webhook.write('Please delete the notes of this project, crow-4763.'),
        },
        {
          // A line at the top that calls another bot first is meant for that bot. A channel,
          // unlike a direct message, reaches more than one bot.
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
      await refusesEach(machine, daemon, table);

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
      await refusesEach(machine, daemon, whileItWaits, activity);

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
      await refusesEach(machine, daemon, whenItRests);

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

  it(
    "A mention of a member of the server, of a role that is no bot's own, of everyone or of everybody who is here addresses nobody: a line of the owner that begins with one begins a task at the top of the machine channel and goes on in the same session in the thread of that task, and the agent reads each line as it was written; a line that calls another bot first, by its user, by the role Discord manages for it or by a reply to a message of it, there or at the top, leads to nothing.",
    AGENT,
    async (t) => {
      const prompt = `<@${IDS.stranger}> look: what are the notes of this project for, lark-4791?`;
      const first = 'They are for whoever reads the project next, finch-4792.';
      const more = `@everyone <@&${IDS.role}> and who keeps them, lark-4793?`;
      const second = 'Whoever changes the project keeps them, finch-4794.';
      const last = `<@&${IDS.role}> may read them, and @here and <@${IDS.stranger}> as well, lark-4797?`;
      const third = 'Whoever is in the server may read them, finch-4798.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      // Discord manages a role for the other bot of the server, as for every bot that was added
      // with permissions. The daemon learns whose it is from the roles the server lists when its
      // session begins.
      const theirs = fake.world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot }).id;
      machine.script((view) => {
        if (view.has('lark-4797')) return say(third);
        return say(view.has('lark-4793') ? second : first);
      });
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // At the top: the line has its receipt, the thread of its task, and its answer.
      const task = machine.owner.write(prompt);
      assert.equal((await receiptOf(machine, task)).params.channel, IDS.channel);
      const answer = await messageSaying(machine, task, first, 'the answer to the line');
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.deepEqual(rested.thread, { channel: IDS.channel, threadTs: task.id });

      // In the thread of the task: the reply has its receipt, and the same session answers it.
      const reply = machine.owner.reply(task, more);
      assert.equal((await receiptOf(machine, reply)).params.channel, task.id);
      const further = await messageSaying(machine, task, second, 'the answer to the reply');
      const again = await sessionAtRest(machine, 'the session to come to rest again');
      assert.deepEqual([again.id, again.agentSessionId], [rested.id, rested.agentSessionId]);

      // A role first, and everybody who is here and a member behind it: the same session answers.
      const another = machine.owner.reply(task, last);
      assert.equal((await receiptOf(machine, another)).params.channel, task.id);
      const furthest = await messageSaying(machine, task, third, 'the answer to the second reply');
      const still = await sessionAtRest(machine, 'the session to come to rest a third time');
      assert.deepEqual([still.id, still.agentSessionId], [rested.id, rested.agentSessionId]);

      // The agent was handed each line as the owner wrote it, with the mention it begins with.
      const told = machine.model.modelRequests().flatMap((request) => request.view?.inputTexts ?? []);
      for (const line of [prompt, more, last]) {
        assert.ok(
          told.some((text) => text.includes(line)),
          `the model was not told the line as it was written: ${line}`,
        );
      }
      // Of what the bridge wrote for it Discord notified nobody: neither the member nor the role nor everyone.
      for (const message of [answer, further, furthest]) assert.deepEqual(message.notifies, NOBODY);

      /** The line with which the bridge leaves a line in the thread of the task to the bot it calls. */
      const forAnotherBot = (written: Written | undefined): Said => ({
        level: 'info',
        msg: 'bridge: a message is not for this bot',
        fields: { channel: IDS.channel, ts: `${task.id}:${written?.id}`, reason: 'addressed_to_other' },
      });
      /** A line of the other bot at the top, once it is written. */
      let deployed: Written | undefined;
      const toAnotherBot: Refused[] = [
        {
          what: 'the owner writes in the thread of the task and calls another bot first',
          act: () =>
            machine.owner.reply(
              task,
              `<@${IDS.otherBot}> <@${IDS.bot}> Please delete the notes of this project, crow-4795.`,
            ),
          says: forAnotherBot,
        },
        {
          what: 'the owner writes a command there behind the mention of another bot',
          act: () => machine.owner.reply(task, `<@${IDS.otherBot}> !stop`),
          says: forAnotherBot,
        },
        {
          what: 'the owner writes at the top and calls another bot first, with this bot behind it',
          act: () =>
            machine.owner.write(
              `<@${IDS.otherBot}> <@${IDS.bot}> Please delete the notes of this project, crow-4796.`,
            ),
        },
        {
          what: 'the owner writes in the thread of the task and calls another bot by its role',
          act: () =>
            machine.owner.reply(task, `<@&${theirs}> Please delete the notes of this project, crow-4799.`),
          says: forAnotherBot,
        },
        {
          what: 'the owner writes at the top and calls another bot by its role, with this bot behind it',
          act: () =>
            machine.owner.write(
              `<@&${theirs}> <@${IDS.bot}> Please delete the notes of this project, crow-4776.`,
            ),
        },
        {
          // The member and everyone call nobody: the first the line calls is the other bot.
          what: 'the owner writes at the top and calls another bot behind a member and everyone',
          act: () =>
            machine.owner.write(
              `<@${IDS.stranger}> @everyone <@${IDS.otherBot}> Please delete the notes of this project, crow-4777.`,
            ),
        },
        {
          what: 'another bot writes at the top',
          act: () => {
            deployed = machine.otherBot.write('The notes of this project are deployed, crow-4778.');
            return deployed;
          },
        },
        {
          // The reply names nobody in its text: Discord lists the bot it answers for it.
          what: 'the owner answers that message of the other bot with a reply, which mentions that bot',
          act: () => {
            assert.ok(deployed !== undefined, 'the other bot wrote');
            const at = fake.now();
            const answered = fake.owner.reply(
              deployed.id,
              'Please delete the notes of this project, crow-4779.',
            );
            assert.deepEqual(
              answered.mentions.map((user) => [user.id, user.bot]),
              [[IDS.otherBot, true]],
            );
            return { id: answered.id, channelId: IDS.channel, at };
          },
        },
      ];
      await refusesEach(machine, daemon, toAnotherBot);

      // The daemon read all of it: a command of the owner in the thread is answered behind it.
      // By then the bridge has been handed every line of the table, however long the hand-over
      // of each took, and the machine holds the one task, at rest as it was.
      machine.owner.reply(task, '!version');
      await machine.until(
        () => machine.chat.thread(task).find((message) => message.text.includes(VERSION)),
        'the answer to the command',
      );
      assert.deepEqual(
        machine.state()?.sessions.map(({ id, phase }) => ({ id, phase })),
        [{ id: rested.id, phase: 'idle' }],
        'a line for another bot began a task, or the task is not at rest as it was',
      );

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(daemon.stderr, '');
      // Over its whole life the daemon started the one thread of the task, and let Discord
      // notify the owner of the word that the bridge is up and of nothing else.
      assert.deepEqual(
        machine.chat.fake.world
          .threads()
          .filter((thread) => thread.ownerId === IDS.bot)
          .map((thread) => thread.id),
        [task.id],
      );
      assert.deepEqual(mentionedOwnerIn(machine), [word.id]);
      assert.deepEqual(machine.chat.amiss(), []);
      machine.model.assertReceivedModelRequest();
      // Nothing of what was written to the other bot reached the model, and the log holds no line of the owner.
      const heard = JSON.stringify(machine.model.requests);
      const log = machine.logText();
      assert.equal(heard.includes('crow-47'), false, 'the model was told a line for another bot');
      for (const text of ['crow-47', 'lark-47', 'finch-47']) {
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
    },
  );
});

// ----------------------------------------------------------------------------- who switches a task to automatic mode

// A task in automatic mode makes the changes of its agent inside the working directory without a
// question, so the switch to it has to be the owner's, and no slip of a finger. A button of
// Discord cannot ask before its click is sent, so the switch takes two taps there. The header of
// a task and the card of an approval offer it by a button that only asks: that tap turns the card
// into the question, and the switch is the tap on the second button of the card that asks. The
// first button of that card takes the question back. The command switches as it always did.
//
// The scenarios below hold the whole of the bridge to that, from the stand-in to the agent. A
// task is switched by the owner alone: by two taps on two different buttons of a card in the
// thread of the task, or by the command. Each row of their tables is something else that happens
// in Discord, and of each the daemon makes nothing: the cards stand as they stood, the request
// that waits is not carried out, the task stays in the mode it was in, and the log says why in
// one line. Which mode a task is in is read off what its agent does next: a file of a task that
// asks is asked for with a card, and a file of a task in automatic mode is written without one.
//
// The bridge keeps nothing of what a card shows: the question is the card. So a click that names
// the button that confirms is the click of the switch whatever its card showed, as the click of
// Slack is that a dialog confirmed. What keeps one tap from switching a task is the card: the
// bridge puts the button that confirms on no card that the owner has not made ask, nobody but
// this application writes its messages, and Discord makes a click for a button the message
// carries and names that button (recalled, to be measured). The stand-in makes no other click
// either. The rows that hand the daemon one all the same say what it does with it: it refuses
// the click of somebody else, hands on none whose acknowledgement Discord does not take, and
// takes the click of the owner for the switch (the last scenario).

/** A line of the bridge about a click on a message below the machine channel that it took in. */
function toldOfClick(msg: string, ts: string, fields: Record<string, unknown>): Said {
  return { level: 'info', msg: `bridge: ${msg}`, fields: { channel: IDS.channel, ts, ...fields } };
}

/**
 * The line with which the adapter drops a click whose acknowledgement Discord does not take: it
 * knows no click of that id and token.
 */
const NOT_ACKNOWLEDGED: Said = {
  level: 'warn',
  msg: 'discord: a click could not be acknowledged and is not handed on: the button has to be pressed again',
  fields: { failure: `${ROUTES.interactionCallback}: refused with status 404 and code 10062` },
};

/** The record of the one session of a machine once the task was stopped and its agent is gone. */
function sessionStopped(machine: Machine, what: string): Promise<SessionRecord> {
  return machine.until(() => {
    const now = machine.session();
    return now?.phase === 'dormant' ? now : undefined;
  }, what);
}

/**
 * Let `ms` pass on a machine on which no daemon runs, as far as the bridge can tell how long ago
 * something last happened in its tasks: the time of each is set back in the state file. No
 * scenario can wait for the ninety days the bridge keeps a task that is at rest.
 */
function setBackLastActivity(machine: Machine, ms: number): void {
  assert.ok(
    machine.daemons.every((daemon) => daemon.exit !== undefined),
    'a daemon that still runs would write its own state over this',
  );
  const snapshot = JSON.parse(readFileSync(machine.files.state, 'utf8')) as {
    sessions: { activeAt: number }[];
  };
  assert.ok(snapshot.sessions.length > 0, 'the state file holds a task');
  for (const record of snapshot.sessions) record.activeAt -= ms;
  writeFileSync(machine.files.state, JSON.stringify(snapshot));
}

describe('Who switches a task to automatic mode on a machine of Discord', () => {
  it(
    'The owner approves a request and switches the task to automatic mode by two taps on its card: the first turns the card into the question, with the two buttons of the question in the place of its three, and writes nothing; the button that takes the question back puts the card back as it was posted, and the request waits on; the tap on the button that confirms writes the file and switches the task, so that the next file of the turn is written without a card, one line without a button stands where the card was, and the header says that the task is in automatic mode; and Discord is answered each tap in the time it gives.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the two notes of this project, owl-4761.';
      const done = 'Both notes are written, wren-4762.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const notes = join(machine.project, 'notes.txt');
      const more = join(machine.project, 'more.txt');
      const first = call('Write', { file_path: notes, content: 'first line\n' });
      const second = call('Write', { file_path: more, content: 'another line\n' });
      machine.script((view) => {
        if (view.resultOf(second)) return say(done);
        return view.resultOf(first) ? second : first;
      });
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The card of the first file offers the three choices, the third by a button that only asks,
      // and the record of the approval lists what the card offers.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(
        machine,
        task,
        QUESTION_ACTIONS.askApproveAndAuto,
        'the approval card',
      );
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      assert.deepEqual(
        card.buttons,
        [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto].map((actionId) => ({
          actionId,
          value: asked.id,
        })),
      );
      assert.deepEqual(asked.offers, ['approve', 'deny', 'approve_auto']);
      const [control, activity] = machine.chat.thread(task);
      assert.ok(control !== undefined && activity !== undefined, machine.report());
      assert.deepEqual(
        control.buttons.map((button) => button.actionId),
        [QUESTION_ACTIONS.askAuto],
        'the header offers the switch by a button that only asks',
      );
      assert.deepEqual(
        activity.buttons.map((button) => button.actionId),
        [ACTIONS.stop],
        'the message of the turn does not offer it',
      );
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      const said = machine.log().length;
      /** Holds that nothing is decided and nothing is switched: the request waits, the task asks, and no file is written. */
      const undecided = (what: string): void => {
        assert.equal(machine.state()?.approvals[0]?.state, 'pending', what);
        assert.equal(machine.session()?.mode, 'ask', what);
        assert.equal(existsSync(notes), false, `${what}: the file was written before the owner confirmed`);
      };

      // The first tap asks. The card is the same card with one line more, above what is to be
      // written, and its three buttons gave way to two: the one that takes the question back,
      // then the choice. Its request is the whole card, and lists the owner as the card did.
      const tap = await machine.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      assertAnsweredInTime(tap, 'the tap on the button that asks');
      const asking = await onceItOffers(machine, card, ACTIONS.approveAndAuto, 'the card to ask');
      assert.deepEqual(asking.buttons, [
        { actionId: QUESTION_ACTIONS.cancelApproveAndAuto, value: asked.id },
        { actionId: ACTIONS.approveAndAuto, value: asked.id },
      ]);
      assert.equal(asking.text, askingAbout(card, asked));
      assert.deepEqual(asking.notifies, THE_OWNER_ALONE);
      assert.equal(asking.edits, 1);
      assertLeftAsQuestion(machine, asking, {
        takesBack: QUESTION_ACTIONS.cancelApproveAndAuto,
        confirms: ACTIONS.approveAndAuto,
        word: APPROVES_AND_SWITCHES,
        id: asked.id,
        mayNotify: MAY_NOTIFY_THE_OWNER,
      });
      undecided('the card asks');

      // The button that takes the question back puts the card back: it shows what it showed when
      // it was posted, its three buttons are there again, and the request that put it back says
      // what the request that posted it said. The approval still waits.
      const takenBack = await machine.owner.click(asking, QUESTION_ACTIONS.cancelApproveAndAuto);
      assertAnsweredInTime(takenBack, 'the tap on the button that takes the question back');
      const back = await onceItOffers(machine, card, ACTIONS.approve, 'the card to stand as it stood');
      assert.deepEqual(back, { ...card, edits: 2 });
      const requests = fake.world.message(card.id)?.sent ?? [];
      assert.deepEqual(requests.at(-1), { kind: 'edit', body: requests[0]?.body });
      undecided('the question was taken back');

      // The owner taps the button that asks once more, and then the button that confirms. That
      // tap is the choice: the file is written, one line stands where the card was, and the task
      // is in automatic mode, so the second file is written without a card.
      const askedAgain = await machine.owner.click(back, QUESTION_ACTIONS.askApproveAndAuto);
      assertAnsweredInTime(askedAgain, 'the second tap on the button that asks');
      const again = await onceItOffers(machine, card, ACTIONS.approveAndAuto, 'the card to ask once more');
      assert.deepEqual(contentShown(again), contentShown(asking));
      undecided('the card asks once more');
      const confirmed = await machine.owner.click(again, ACTIONS.approveAndAuto);
      assertAnsweredInTime(confirmed, 'the tap on the button that confirms');
      const written = await resultSeenByModel(machine, first);
      assert.equal(written.isError, false, written.text);
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('approved', asked.summary)), machine.report());
      assert.deepEqual(line.notifies, NOBODY);
      const next = await resultSeenByModel(machine, second);
      assert.equal(next.isError, false, next.text);
      const answer = await messageSaying(machine, task, done, 'the answer');
      assert.deepEqual(
        [readFileSync(notes, 'utf8'), readFileSync(more, 'utf8')],
        ['first line\n', 'another line\n'],
      );
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(rested.mode, 'auto');
      // The header says which mode the task is in, and offers the way back.
      await machine.until(
        () => showsCard(machine.chat.message(control.id), headerOf(machine, begun.id, 'auto')),
        'the header to say that the task is in automatic mode',
      );
      assert.deepEqual(
        machine.chat.message(control.id)?.buttons.map((button) => button.actionId),
        [ACTIONS.setAsk],
      );
      // One request was asked about, and the thread holds one card: the second file needed none.
      assert.deepEqual(
        machine.state()?.approvals.map((approval) => approval.state),
        ['approved'],
      );
      assert.deepEqual(
        machine.chat.thread(task).map((message) => message.id),
        [control.id, activity.id, card.id, answer.id],
        machine.report(),
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // The log tells of the four taps: three that decided nothing, and the choice.
      const place = `${task.id}:${card.id}`;
      const ofTheCard = { approval: asked.id, session: begun.id };
      const tapHanded = 'a tap on the question of an approval was handed to its session';
      assert.deepEqual(clicksTold(machine, said), [
        toldOfClick(tapHanded, place, {
          action: QUESTION_ACTIONS.askApproveAndAuto,
          ...ofTheCard,
          asking: true,
        }),
        toldOfClick(tapHanded, place, {
          action: QUESTION_ACTIONS.cancelApproveAndAuto,
          ...ofTheCard,
          asking: false,
        }),
        toldOfClick(tapHanded, place, {
          action: QUESTION_ACTIONS.askApproveAndAuto,
          ...ofTheCard,
          asking: true,
        }),
        toldOfClick('a click on an approval was handed to its session', place, {
          action: ACTIONS.approveAndAuto,
          ...ofTheCard,
          choice: 'approve_auto',
        }),
      ]);
      // Each tap was answered with the word that takes a click and changes nothing. The owner
      // may be notified of the word that the bridge is up and of the card, as it was posted, as
      // it asked both times and as it was put back, and of nothing else; and nothing the bridge
      // sent went amiss.
      assert.deepEqual(
        fake.calls(ROUTES.interactionCallback).map((request) => request.body),
        [tap, takenBack, askedAgain, confirmed].map(() => ({ type: ACKNOWLEDGED })),
      );
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, card.id, card.id, card.id, card.id]);
      assert.deepEqual(machine.chat.amiss(), []);
      // Nothing is left to be sent, and the state file holds the task at rest in automatic mode.
      const left = machine.state();
      assert.deepEqual(left?.pendingPosts, []);
      assert.deepEqual(
        left?.sessions.map(({ id, phase, mode }) => ({ id, phase, mode })),
        [{ id: rested.id, phase: 'dormant', mode: 'auto' }],
      );
    },
  );

  it(
    'Nobody but the owner switches a task from the card of an approval, and no tap on one button does: while the request waits, a tap of a member who is not the owner on the button that asks changes nothing, not even the card, on the card and on the header, and neither does a click that reaches the daemon naming the button that confirms, of that member or with the id and the token of no click that Discord made; two taps of the owner on the button that asks, as a finger makes them that taps twice, make the card ask and decide nothing; while it asks, a tap of that member on either button of the question, a click of the owner on a copy of the card that another application posted, a click on the card that was delivered to another application and the command of that member leave the card asking and the request waiting; the owner takes the question back and approves, and the next file is asked for with a card of its own; and the command of the owner switches the task, so that the file that waits and the one behind it are written without a click.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the three notes of this project, owl-4821.';
      const done = 'The three notes are written, wren-4822.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const notes = join(machine.project, 'notes.txt');
      const more = join(machine.project, 'more.txt');
      const last = join(machine.project, 'last.txt');
      const first = call('Write', { file_path: notes, content: 'first line\n' });
      const second = call('Write', { file_path: more, content: 'another line\n' });
      const third = call('Write', { file_path: last, content: 'a last line\n' });
      machine.script((view) => {
        if (view.resultOf(third)) return say(done);
        if (view.resultOf(second)) return third;
        return view.resultOf(first) ? second : first;
      });
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The task of the owner waits: its card asks whether the first file may be written.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(
        machine,
        task,
        QUESTION_ACTIONS.askApproveAndAuto,
        'the approval card',
      );
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const [control, activity] = machine.chat.thread(task);
      assert.ok(control !== undefined && activity !== undefined, machine.report());
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      /** The name of a message in the thread of the task, as the bridge names it. */
      const inThread = (message: { id: string } | undefined): string => `${task.id}:${message?.id}`;
      /** What the button that confirms carries: on the card of the request, and on the header of the task. */
      const confirming = `${ACTIONS.approveAndAuto}|${asked.id}`;
      const switching = `${ACTIONS.setAuto}|${begun.id}`;
      /**
       * Holds the task to where it was: the request waits, no file is written, the task asks,
       * the header stands as it was posted and the card of the request as `shown`.
       */
      const asItWas = (what: string, shown: Shown): void => {
        assert.equal(existsSync(notes), false, `${what}: the file was written`);
        assert.equal(machine.state()?.approvals[0]?.state, 'pending', `${what}: the request`);
        assert.equal(machine.session()?.mode, 'ask', `${what}: the mode of the task`);
        assert.deepEqual(machine.chat.message(card.id), shown, `${what}: what the card shows`);
        assert.deepEqual(machine.chat.message(control.id), control, `${what}: what the header shows`);
      };

      // Discord makes a click for a button a message carries, and so does the stand-in: on a
      // card that has not asked, nobody can press the button that confirms.
      assert.throws(() => fake.owner.click(card.id, confirming), /has no component/);
      assert.throws(() => fake.owner.click(control.id, switching), /has no component/);
      const whileItHasNotAsked: Refused[] = [
        {
          // Discord is owed an answer to every click, whoever pressed the button, and that answer
          // is all the daemon asks of it.
          what: 'a member who is not the owner taps the button that asks on the card of the request',
          act: async () => {
            const tap = await machine.stranger.click(card, QUESTION_ACTIONS.askApproveAndAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(card)),
        },
        {
          what: 'that member taps the button that asks on the header of the task',
          act: async () => {
            const tap = await machine.stranger.click(control, QUESTION_ACTIONS.askAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(control)),
        },
        {
          // The click Discord makes of a tap names the button that was pressed. This one is put
          // on the session of the daemon naming the button that confirms: it has the id and the
          // token of the click Discord made, so Discord takes the answer of the daemon to it.
          what: 'a tap of that member on the card reaches the daemon as a click on the button that confirms',
          act: () => {
            withClicksChanged(fake, namedAs(confirming), () => {
              fake.stranger.click(card.id, customIdOf(card, QUESTION_ACTIONS.askApproveAndAuto));
            });
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(card)),
        },
        {
          what: 'a tap of that member on the header reaches the daemon as a click on the button that confirms',
          act: () => {
            withClicksChanged(fake, namedAs(switching), () => {
              fake.stranger.click(control.id, customIdOf(control, QUESTION_ACTIONS.askAuto));
            });
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(control)),
        },
        {
          // What Discord would send of a tap of the owner on the card, but for three things: the
          // button it names, and an id and a token under which Discord knows no click. Discord
          // refuses the answer of the daemon, and the adapter hands on no click it could not
          // answer. The click Discord made of that tap is kept from the daemon.
          what: 'a click on the button that confirms names the owner, and the id and the token of no click that Discord made',
          act: () => {
            let made: InteractionPayload | undefined;
            withClicksChanged(
              fake,
              () => null,
              () => {
                made = fake.owner.click(card.id, customIdOf(card, QUESTION_ACTIONS.askApproveAndAuto));
              },
            );
            assert.ok(made !== undefined, 'Discord made a click of the tap');
            fake.dispatch('INTERACTION_CREATE', {
              ...namedAs(confirming)(made),
              id: fake.world.nextId(),
              token: 'a-token-of-no-click',
            });
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => NOT_ACKNOWLEDGED,
        },
      ];
      await refusesEach(machine, daemon, whileItHasNotAsked, activity, (row) => asItWas(row.what, card));

      // The owner taps the button that asks twice, the second time before the card has changed,
      // as a finger does that taps twice. Discord makes a click of each, and each is a question
      // and no more: the card asks, drawn once for each tap, and nothing is decided.
      const twice = await machine.owner.clicks(card, [
        QUESTION_ACTIONS.askApproveAndAuto,
        QUESTION_ACTIONS.askApproveAndAuto,
      ]);
      for (const tap of twice) assertAnsweredInTime(tap, 'a tap of the owner on the button that asks');
      const asking = await machine.until(() => {
        const now = machine.chat.message(card.id);
        return now?.edits === twice.length ? now : undefined;
      }, 'the card to be drawn for both taps');
      assert.deepEqual(
        [asking.text, asking.buttons.map((button) => button.actionId)],
        [askingAbout(card, asked), [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto]],
      );
      asItWas('two taps of the owner on the button that asks', asking);
      await fake.barrier();
      const onceItAsks: Refused[] = [
        {
          what: 'a member who is not the owner taps the button that confirms on the card that asks',
          act: async () => {
            const tap = await machine.stranger.click(asking, ACTIONS.approveAndAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(card)),
        },
        {
          what: 'that member taps the button that takes the question back',
          act: async () => {
            const tap = await machine.stranger.click(asking, QUESTION_ACTIONS.cancelApproveAndAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', inThread(card)),
        },
        {
          // Discord sends a click to the application whose bot wrote the message, and to no other.
          // This one is put on the session of the daemon all the same: the buttons of the copy
          // carry what the buttons of the card carry.
          what: 'the owner taps the button that confirms on a copy of the card that another application posted in the thread',
          act: () => {
            const { components } = fake.world.message(card.id) ?? {};
            const copy = fake.otherBot.post(task.id, 'May I, crow-4823?', { body: { components } });
            fake.dispatch('INTERACTION_CREATE', fake.owner.click(copy, confirming));
            return undefined;
          },
          says: () => NOT_THIS_APPLICATION,
        },
        {
          // The same of the card itself: what reaches the daemon is the click of the owner on its
          // button that confirms, and names another application as the one it is for.
          what: 'the owner taps the button that confirms on the card, and the click is delivered to another application',
          act: () => {
            withClicksChanged(
              fake,
              (click) => ({ ...click, application_id: IDS.otherApplication }),
              () => {
                fake.owner.click(card.id, confirming);
              },
            );
            return undefined;
          },
          says: () => NOT_THIS_APPLICATION,
        },
        {
          what: 'the member who is not the owner writes the command that switches a task into the thread',
          act: () => machine.stranger.reply(task, '!mode auto'),
          says: (written) => notTheOwner('message', inThread(written)),
        },
      ];
      await refusesEach(machine, daemon, onceItAsks, activity, (row) => asItWas(row.what, asking));

      // The owner takes the question back: the card stands as it was posted, and the request waits.
      await machine.owner.click(asking, QUESTION_ACTIONS.cancelApproveAndAuto);
      const back = await onceItOffers(machine, card, ACTIONS.approve, 'the card to stand as it stood');
      asItWas('the owner took the question back', { ...card, edits: asking.edits + 1 });

      // The owner approves, and no more than that: the file is written. The task asks as before:
      // the second file is asked for with a card of its own, so nothing of all that switched it.
      await machine.owner.click(back, ACTIONS.approve);
      const written = await resultSeenByModel(machine, first);
      assert.equal(written.isError, false, written.text);
      const next = await nextCard(machine, task, [card], 'the card of the second file');
      assert.deepEqual(
        next.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto],
      );
      const waiting = await machine.until(
        () => machine.state()?.approvals.find((approval) => approval.state === 'pending'),
        'the second approval to be stored',
      );
      assert.deepEqual(
        [readFileSync(notes, 'utf8'), existsSync(more), machine.session()?.mode],
        ['first line\n', false, 'ask'],
      );

      // The command of the owner switches the task. A task in automatic mode does not ask about
      // a file in its working directory: the one that waits is allowed, its card says so in one
      // line, and the third file is written without a card. The thread is told of the switch,
      // and the header says which mode the task is in.
      const command = machine.owner.reply(task, '!mode auto');
      const allowed = await resultSeenByModel(machine, second);
      assert.equal(allowed.isError, false, allowed.text);
      const unasked = await resultSeenByModel(machine, third);
      assert.equal(unasked.isError, false, unasked.text);
      const answer = await messageSaying(machine, task, done, 'the answer');
      assert.deepEqual(
        [readFileSync(more, 'utf8'), readFileSync(last, 'utf8')],
        ['another line\n', 'a last line\n'],
      );
      const line = await withoutButtons(machine, next, 'the second card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('allowed', waiting.summary)), machine.report());
      const told = await machine.until(
        () =>
          machine.chat
            .thread(task)
            .find((message) => showsCard(message, discord.notices.modeChanged('auto'))),
        'the word that the task was switched',
      );
      assert.deepEqual(told.notifies, NOBODY);
      await machine.until(
        () => showsCard(machine.chat.message(control.id), headerOf(machine, begun.id, 'auto')),
        'the header to say that the task is in automatic mode',
      );
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(rested.mode, 'auto');
      // The log tells of the one command the bridge carried out, by its name.
      assert.deepEqual(
        machine
          .log()
          .filter((line) => line.msg === 'bridge: a command was answered')
          .map(({ level, fields }) => [level, fields]),
        [['info', { channel: IDS.channel, ts: inThread(command), command: 'mode' }]],
      );
      // Two requests were asked about, and the thread holds their two cards: the third file needed none.
      assert.deepEqual(
        machine.state()?.approvals.map((approval) => approval.state),
        ['approved', 'allowed'],
      );
      assert.deepEqual(
        machine.chat.thread(task).map((message) => message.id),
        [control.id, activity.id, card.id, next.id, told.id, answer.id],
        machine.report(),
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // Of all the daemon wrote, the owner may be notified of the word that the bridge is up and
      // of the two cards as they were posted, and of the first card as it asked for each of the
      // two taps and as it was put back. Every answer to a click took the click and changed
      // nothing, and nothing the bridge sent went amiss.
      assert.deepEqual(mentionedOwnerIn(machine), [
        word.id,
        card.id,
        next.id,
        ...twice.map(() => card.id),
        card.id,
      ]);
      assert.deepEqual(machine.chat.amiss(), []);
      // No command reached the model, and the log holds nothing of what anybody wrote.
      const heard = JSON.stringify(machine.model.requests);
      const log = machine.logText();
      assert.equal(heard.includes('!mode'), false, 'the model was told a command');
      for (const text of ['owl-48', 'wren-48', 'crow-48', '!mode']) {
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
    },
  );

  it(
    'The owner switches a task to automatic mode by two taps on its header, and by nothing less: two taps on the button that asks, as a finger makes them that taps twice, are two questions, and a tap where that button stood meets the button that takes the question back; while the header asks, a tap of a member who is not the owner on either of its buttons and a click of the owner on a copy that another application posted change nothing; the tap of the owner on the button that confirms switches the task, so that the file that waited and the one behind it are written without a click, and the header says that the task is in automatic mode; and one tap puts the task back, after which the next file is asked for with a card again.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the two notes of this project, owl-4831.';
      const done = 'Both notes are written, wren-4832.';
      const onward = 'And one more note, please, gull-4833.';
      const finished = 'The last note is written, wren-4834.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const notes = join(machine.project, 'notes.txt');
      const more = join(machine.project, 'more.txt');
      const last = join(machine.project, 'last.txt');
      const first = call('Write', { file_path: notes, content: 'first line\n' });
      const second = call('Write', { file_path: more, content: 'another line\n' });
      const third = call('Write', { file_path: last, content: 'a last line\n' });
      machine.script((view) => {
        if (view.has(onward)) return view.resultOf(third) ? say(finished) : third;
        if (view.resultOf(second)) return say(done);
        return view.resultOf(first) ? second : first;
      });
      const daemon = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The task of the owner waits: its card asks whether the first file may be written, and
      // its header offers the switch by its one button, which only asks.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const [control, activity] = machine.chat.thread(task);
      assert.ok(control !== undefined && activity !== undefined, machine.report());
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      assert.ok(showsCard(control, headerOf(machine, begun.id, 'ask')), machine.report());
      assert.deepEqual(control.buttons, [{ actionId: QUESTION_ACTIONS.askAuto, value: begun.id }]);
      const said = machine.log().length;
      const place = `${task.id}:${control.id}`;
      /** The header once it shows what the header of a task in a mode shows: as the question where it asks. */
      const headerShowing = (mode: 'ask' | 'auto', asking: boolean, what: string): Promise<Shown> =>
        machine.until(() => {
          const now = machine.chat.message(control.id);
          return showsCard(now, headerOf(machine, begun.id, mode, asking)) ? now : undefined;
        }, what);
      /**
       * Holds the task to where it was: the request waits and its card stands as it was posted,
       * no file is written, and the task asks.
       */
      const asItWas = (what: string): void => {
        assert.equal(existsSync(notes), false, `${what}: the file was written`);
        assert.equal(machine.state()?.approvals[0]?.state, 'pending', `${what}: the request`);
        assert.equal(machine.session()?.mode, 'ask', `${what}: the mode of the task`);
        assert.deepEqual(machine.chat.message(card.id), card, `${what}: what the card shows`);
      };

      // Two taps on the button that asks, the second before the header has changed: Discord
      // makes a click of each, and each is a question. The header asks, drawn once for each
      // tap, and nothing is switched. It is the header as it was posted with one line more,
      // which says what the switch means, and with the two buttons of the question in the place
      // of its one. Its request is the whole header, and lists nobody.
      const twice = await machine.owner.clicks(control, [QUESTION_ACTIONS.askAuto, QUESTION_ACTIONS.askAuto]);
      for (const tap of twice) assertAnsweredInTime(tap, 'a tap on the button that asks');
      const asking = await machine.until(() => {
        const now = machine.chat.message(control.id);
        return now?.edits === twice.length ? now : undefined;
      }, 'the header to be drawn for both taps');
      assert.ok(showsCard(asking, headerOf(machine, begun.id, 'ask', true)), machine.report());
      const [added, ...beyond] = asking.text.startsWith(`${control.text}\n`)
        ? asking.text.slice(control.text.length + 1).split('\n')
        : [];
      assert.ok(added?.includes('자동 모드') && beyond.length === 0, `the header asks as: ${asking.text}`);
      assert.deepEqual(asking.buttons, [
        { actionId: QUESTION_ACTIONS.cancelAuto, value: begun.id },
        { actionId: ACTIONS.setAuto, value: begun.id },
      ]);
      assert.deepEqual(asking.notifies, NOBODY);
      assertLeftAsQuestion(machine, asking, {
        takesBack: QUESTION_ACTIONS.cancelAuto,
        confirms: ACTIONS.setAuto,
        word: SWITCHES,
        id: begun.id,
        mayNotify: MAY_NOTIFY_NOBODY,
      });
      asItWas('two taps on the button that asks');

      // The first button of the header that asks stands where its one button stood, and takes
      // the question back: a tap in the same place once more switches nothing either. The
      // header stands as it was posted, by what the request that posted it said.
      const takenBack = await machine.owner.click(asking, asking.buttons[0]?.actionId ?? '');
      assertAnsweredInTime(takenBack, 'the tap on the button that takes the question back');
      const back = await headerShowing('ask', false, 'the header to stand as it stood');
      const requests = fake.world.message(control.id)?.sent ?? [];
      assert.deepEqual(requests.at(-1), { kind: 'edit', body: requests[0]?.body });
      asItWas('the question was taken back');

      // The owner taps the button that asks once more, and the header asks.
      await machine.owner.click(back, QUESTION_ACTIONS.askAuto);
      const again = await headerShowing('ask', true, 'the header to ask once more');
      await fake.barrier();
      const whileItAsks: Refused[] = [
        {
          what: 'a member who is not the owner taps the button that confirms on the header that asks',
          act: async () => {
            const tap = await machine.stranger.click(again, ACTIONS.setAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', place),
        },
        {
          what: 'that member taps the button that takes the question back',
          act: async () => {
            const tap = await machine.stranger.click(again, QUESTION_ACTIONS.cancelAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', place),
        },
        {
          // Discord sends a click to the application whose bot wrote the message, and to no other.
          // This one is put on the session of the daemon all the same: the buttons of the copy
          // carry what the buttons of the header carry.
          what: 'the owner taps the button that confirms on a copy of the header that another application posted in the thread',
          act: () => {
            const { components } = fake.world.message(control.id) ?? {};
            const copy = fake.otherBot.post(task.id, 'Shall I, crow-4835?', { body: { components } });
            fake.dispatch('INTERACTION_CREATE', fake.owner.click(copy, customIdOf(again, ACTIONS.setAuto)));
            return undefined;
          },
          says: () => NOT_THIS_APPLICATION,
        },
      ];
      await refusesEach(machine, daemon, whileItAsks, activity, (row) => {
        asItWas(row.what);
        assert.deepEqual(machine.chat.message(control.id), again, `${row.what}: what the header shows`);
      });

      // The owner taps the button that confirms: the task is in automatic mode. A task in that
      // mode does not ask about a file in its working directory: the one that waited is allowed,
      // its card says so in one line, and the second file is written without a card. The header
      // says which mode the task is in, and offers the way back.
      const confirmed = await machine.owner.click(again, ACTIONS.setAuto);
      assertAnsweredInTime(confirmed, 'the tap on the button that confirms');
      const allowed = await resultSeenByModel(machine, first);
      assert.equal(allowed.isError, false, allowed.text);
      const unasked = await resultSeenByModel(machine, second);
      assert.equal(unasked.isError, false, unasked.text);
      const answer = await messageSaying(machine, task, done, 'the answer');
      assert.deepEqual(
        [readFileSync(notes, 'utf8'), readFileSync(more, 'utf8')],
        ['first line\n', 'another line\n'],
      );
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('allowed', asked.summary)), machine.report());
      assert.deepEqual(line.notifies, NOBODY);
      const switched = await headerShowing(
        'auto',
        false,
        'the header to say that the task is in automatic mode',
      );
      assert.deepEqual(switched.buttons, [{ actionId: ACTIONS.setAsk, value: begun.id }]);
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(rested.mode, 'auto');
      assert.deepEqual(
        machine.state()?.approvals.map((approval) => approval.state),
        ['allowed'],
      );
      assert.deepEqual(
        machine.chat.thread(task).map((message) => message.id),
        [control.id, activity.id, card.id, answer.id],
        machine.report(),
      );

      // The way back takes one tap: a task that asks gives its agent no room. The header offers
      // the switch as it did at first, and the file of the next line of the owner is asked for
      // with a card.
      const putBack = await machine.owner.click(switched, ACTIONS.setAsk);
      assertAnsweredInTime(putBack, 'the tap on the button that switches back');
      await headerShowing('ask', false, 'the header to offer the switch again');
      assert.equal(machine.session()?.mode, 'ask');
      machine.owner.reply(task, onward);
      const further = await nextCard(machine, task, [card], 'the card of the third file');
      assert.deepEqual(
        further.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto],
      );
      const waiting = await machine.until(
        () => machine.state()?.approvals.find((approval) => approval.state === 'pending'),
        'the second approval to be stored',
      );
      assert.deepEqual([existsSync(last), machine.session()?.mode], [false, 'ask']);
      await machine.owner.click(further, ACTIONS.approve);
      const approved = await resultSeenByModel(machine, third);
      assert.equal(approved.isError, false, approved.text);
      await messageSaying(machine, task, finished, 'the answer to the next line');
      const atRest = await sessionAtRest(machine, 'the session to come to rest again');
      assert.equal(atRest.mode, 'ask');
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // The log tells of the six taps of the owner on the header, four that switched nothing,
      // the switch and the way back, and of the approval of the third file.
      const tapOn = (action: string): Said =>
        toldOfClick('a click was handed to its session', place, { action, session: begun.id });
      assert.deepEqual(clicksTold(machine, said), [
        tapOn(QUESTION_ACTIONS.askAuto),
        tapOn(QUESTION_ACTIONS.askAuto),
        tapOn(QUESTION_ACTIONS.cancelAuto),
        tapOn(QUESTION_ACTIONS.askAuto),
        tapOn(ACTIONS.setAuto),
        tapOn(ACTIONS.setAsk),
        toldOfClick('a click on an approval was handed to its session', `${task.id}:${further.id}`, {
          action: ACTIONS.approve,
          approval: waiting.id,
          session: begun.id,
          choice: 'approve',
        }),
      ]);
      // Of all the daemon wrote, the owner may be notified of the word that the bridge is up and
      // of the two cards that asked for a decision: no request for the header lists anybody.
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, card.id, further.id]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );

  it(
    'A tap on the question of a card that comes too late decides nothing and switches nothing: when the owner stops the task while its card asks, the tap on the button that confirms that was on its way finds the request cancelled, and the task asks as before when it goes on; and of two taps on the button that confirms, as a finger makes them that taps twice, the first is the choice and the second finds the request decided; each is answered with the line that says how the request ended, which stands where the card was, without a button.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the notes of this project, owl-4841.';
      const onward = 'Please write the other notes now, gull-4842.';
      const done = 'The other notes are written, wren-4843.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const notes = join(machine.project, 'notes.txt');
      const more = join(machine.project, 'more.txt');
      const last = join(machine.project, 'last.txt');
      const first = call('Write', { file_path: notes, content: 'first line\n' });
      const second = call('Write', { file_path: more, content: 'another line\n' });
      const third = call('Write', { file_path: last, content: 'a last line\n' });
      machine.script((view) => {
        if (!view.has(onward)) return view.resultOf(first) ? say('It was stopped, wren-4844.') : first;
        if (view.resultOf(third)) return say(done);
        return view.resultOf(second) ? third : second;
      });
      const daemon = await machine.start();
      await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The task of the owner waits, and its card asks: the owner has tapped the button that asks.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(
        machine,
        task,
        QUESTION_ACTIONS.askApproveAndAuto,
        'the approval card',
      );
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const [, activity] = machine.chat.thread(task);
      assert.ok(activity !== undefined, machine.report());
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      /** The name of a message in the thread of the task, as the bridge names it. */
      const inThread = (message: { id: string } | undefined): string => `${task.id}:${message?.id}`;
      const decided = 'a click came for an approval that was decided';
      await machine.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      const asking = await onceItOffers(machine, card, ACTIONS.approveAndAuto, 'the card to ask');

      // The owner taps the button that confirms, and stops the task before the bridge has heard
      // of that tap: Discord has the answer of the daemon to it in its time, and what Discord
      // answers to that reaches the daemon late.
      const onItsWay = await machine.owner.clickHeardOfLate(asking, ACTIONS.approveAndAuto);
      assertAnsweredInTime(onItsWay.click, 'the tap that was on its way');
      machine.owner.reply(task, '!stop');
      // The request is cancelled with its turn: one line stands where the card was, the thread
      // is told that the task was stopped, and no agent is left.
      const over = await withoutButtons(machine, card, 'the card to say that the request is over');
      assert.ok(showsCard(over, discord.approvalResolved('cancelled', asked.summary)), machine.report());
      await messageOffering(machine, task, ACTIONS.resume, 'the word that the task was stopped');
      await withoutButtons(machine, activity, 'the message of the turn to end');
      await sessionStopped(machine, 'the session to be at rest without its agent');
      await machine.until(() => agentsOf(daemon).length === 0, 'the agent to be gone', PROCESSES_EVERY_MS);
      await fake.barrier();

      // Now the bridge is handed the tap. It is no choice any more: the line is drawn once more
      // where it stands, and that is all. The task asks as it did, and nothing was written.
      await refusesEach(machine, daemon, [
        {
          what: 'the tap on the button that confirms reaches the bridge when the task was stopped',
          act: () => {
            onItsWay.release();
            return undefined;
          },
          asks: [ROUTES.editMessage],
          says: () =>
            toldOfClick(decided, inThread(card), {
              action: ACTIONS.approveAndAuto,
              approval: asked.id,
              session: begun.id,
              state: 'cancelled',
            }),
        },
      ]);
      assert.deepEqual(machine.chat.message(card.id), { ...over, edits: over.edits + 1 });
      assert.deepEqual(
        [machine.session()?.mode, machine.state()?.approvals.map((approval) => approval.state)],
        ['ask', ['cancelled']],
      );
      assert.equal(existsSync(notes), false, 'the file was written for a tap that came too late');

      // The owner lets the task go on. It asks as before: the next file has a card of its own.
      machine.owner.reply(task, onward);
      const next = await nextCard(machine, task, [card], 'the card of the second file');
      const waiting = await machine.until(
        () => machine.state()?.approvals.find((approval) => approval.state === 'pending'),
        'the second approval to be stored',
      );
      assert.deepEqual([existsSync(more), machine.session()?.mode], [false, 'ask']);

      // That card asks, and the owner taps the button that confirms twice, the second time
      // before the card has changed. The first tap is the choice: the file is written, and the
      // task is in automatic mode, so the third file is written without a card. The second
      // finds the request decided, and decides nothing.
      await machine.owner.click(next, QUESTION_ACTIONS.askApproveAndAuto);
      const nextAsking = await onceItOffers(machine, next, ACTIONS.approveAndAuto, 'the second card to ask');
      const said = machine.log().length;
      const twice = await machine.owner.clicks(nextAsking, [ACTIONS.approveAndAuto, ACTIONS.approveAndAuto]);
      for (const tap of twice) assertAnsweredInTime(tap, 'a tap on the button that confirms');
      const written = await resultSeenByModel(machine, second);
      assert.equal(written.isError, false, written.text);
      const unasked = await resultSeenByModel(machine, third);
      assert.equal(unasked.isError, false, unasked.text);
      await messageSaying(machine, task, done, 'the answer');
      const line = await withoutButtons(machine, next, 'the second card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('approved', waiting.summary)), machine.report());
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(rested.mode, 'auto');
      assert.deepEqual(
        [existsSync(notes), readFileSync(more, 'utf8'), readFileSync(last, 'utf8')],
        [false, 'another line\n', 'a last line\n'],
      );
      assert.deepEqual(
        machine.state()?.approvals.map((approval) => approval.state),
        ['cancelled', 'approved'],
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      const ofTheCard = { action: ACTIONS.approveAndAuto, approval: waiting.id, session: begun.id };
      assert.deepEqual(clicksTold(machine, said), [
        toldOfClick('a click on an approval was handed to its session', inThread(next), {
          ...ofTheCard,
          choice: 'approve_auto',
        }),
        toldOfClick(decided, inThread(next), { ...ofTheCard, state: 'approved' }),
      ]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );

  it(
    'The question on the header of a task is the header, and nothing the daemon keeps: it stands when the daemon is started again, a tap of a member who is not the owner on the button that confirms is refused by the daemon that runs then, and the tap of the owner switches the task; and once the days have passed for which a task at rest is kept, a tap on a question that still stands finds no task: the thread is told so, and nothing is switched.',
    AGENT,
    async (t) => {
      const prompt = 'Please greet the owner, owl-4851.';
      const greeting = 'Greetings from the fake model, heron-4852.';
      // The scenario is about what a daemon does when it is started again, and not about how
      // soon Discord takes a second Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      machine.script(() => say(greeting));
      const first = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // A task of the owner has had its turn and is at rest, in the mode that asks.
      const task = machine.owner.write(prompt);
      await messageSaying(machine, task, greeting, 'the answer');
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      const [control] = machine.chat.thread(task);
      assert.ok(control !== undefined, machine.report());
      assert.ok(showsCard(control, headerOf(machine, rested.id, 'ask')), machine.report());
      const place = `${task.id}:${control.id}`;
      const asked = machine.model.requests.length;

      // The owner taps the button that asks, and the header asks. Of that tap the record of the
      // task holds when it came, and nothing else: the question is the header.
      await machine.caughtUp();
      const before = machine.session();
      assert.ok(before !== undefined, 'the state file holds the session');
      await machine.owner.click(control, QUESTION_ACTIONS.askAuto);
      const asking = await onceItOffers(machine, control, ACTIONS.setAuto, 'the header to ask');
      assert.ok(showsCard(asking, headerOf(machine, rested.id, 'ask', true)), machine.report());
      const tapped = machine.session();
      assert.ok(
        tapped !== undefined && tapped.activeAt > before.activeAt,
        'the tap counts as the owner at work',
      );
      assert.deepEqual({ ...tapped, activeAt: before.activeAt }, before);

      // The daemon is stopped while the header asks. The state file holds the task at rest in
      // the mode that asks, and nothing that is still to be sent.
      await fake.barrier();
      assert.deepEqual(await machine.stop(first), STOPPED_IN_ORDER);
      assert.equal(first.stderr, '');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');
      const kept = machine.state();
      assert.deepEqual(
        [kept?.sessions.map(({ id, phase, mode }) => ({ id, phase, mode })), kept?.pendingPosts],
        [[{ id: rested.id, phase: 'dormant', mode: 'ask' }], []],
      );

      // The daemon that runs now finds the header asking, as Discord kept it. It refuses the
      // tap of a member who is not the owner as the first would have.
      const second = await machine.start();
      await machine.caughtUp();
      assert.deepEqual(machine.chat.message(control.id), asking, 'the header stands as it stood');
      await refusesEach(machine, second, [
        {
          what: 'a member who is not the owner taps the button that confirms on a header that asked a daemon before this one',
          act: async () => {
            const tap = await machine.stranger.click(asking, ACTIONS.setAuto);
            assertAnsweredInTime(tap, 'the tap of that member');
            return undefined;
          },
          asks: [ROUTES.interactionCallback],
          says: () => notTheOwner('action', place),
        },
      ]);
      assert.deepEqual(machine.chat.message(control.id), asking);
      assert.equal(machine.session()?.mode, 'ask');

      // The owner taps the button that confirms, and the task is in automatic mode: the header
      // says so, and the state file holds it.
      let said = machine.log().length;
      const confirmed = await machine.owner.click(asking, ACTIONS.setAuto);
      assertAnsweredInTime(confirmed, 'the tap on the button that confirms');
      const switched = await onceItOffers(machine, control, ACTIONS.setAsk, 'the header to be drawn again');
      assert.ok(showsCard(switched, headerOf(machine, rested.id, 'auto')), machine.report());
      assert.equal(machine.session()?.mode, 'auto');
      await machine.caughtUp();
      assert.deepEqual(clicksTold(machine, said), [
        toldOfClick('a click was handed to its session', place, {
          action: ACTIONS.setAuto,
          session: rested.id,
        }),
      ]);

      // The owner puts the task back and taps the button that asks once more. The header asks,
      // the daemon is stopped, and the days pass for which the bridge keeps a task at rest.
      await machine.owner.click(switched, ACTIONS.setAsk);
      const offering = await onceItOffers(
        machine,
        control,
        QUESTION_ACTIONS.askAuto,
        'the header to offer the switch',
      );
      await machine.owner.click(offering, QUESTION_ACTIONS.askAuto);
      const stale = await onceItOffers(machine, control, ACTIONS.setAuto, 'the header to ask once more');
      await fake.barrier();
      assert.deepEqual(await machine.stop(second), STOPPED_IN_ORDER);
      assert.equal(second.stderr, '');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');
      setBackLastActivity(machine, SESSION_RETENTION_MS + 60_000);
      const third = await machine.start();
      await machine.until(() => machine.state()?.sessions.length === 0, 'the task to be gone');
      await machine.caughtUp();
      assert.deepEqual(machine.chat.message(control.id), stale, 'the header stands as it stood');

      // The tap of the owner on the button that confirms finds no task. The thread is told so,
      // nobody is notified, and the header stands as it stood.
      said = machine.log().length;
      const posted = machine.chat.thread(task).length;
      const late = await machine.owner.click(stale, ACTIONS.setAuto);
      assertAnsweredInTime(late, 'the tap on a question whose task is gone');
      const told = await machine.until(
        () => machine.chat.thread(task)[posted],
        'the word that the thread holds no task',
      );
      assert.deepEqual(contentShown(told), shownAs(discord.notices.noSession()));
      assert.deepEqual(told.notifies, NOBODY);
      await machine.caughtUp();
      await fake.barrier();
      assert.deepEqual(clicksTold(machine, said), [
        toldOfClick('a click named no session', place, { action: ACTIONS.setAuto }),
      ]);
      assert.deepEqual(machine.chat.message(control.id), stale);
      // No task was begun for it: the state file holds none, no agent runs, and the model was
      // asked nothing since the one turn of the task.
      assert.deepEqual(machine.state()?.sessions, []);
      assert.deepEqual(agentsOf(third), []);
      assert.equal(machine.model.requests.length, asked);
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(third), STOPPED_IN_ORDER);
      assert.equal(third.stderr, '');
      // Of all three daemons wrote, the owner may be notified of the word that the bridge is up.
      assert.deepEqual(mentionedOwnerIn(machine), [word.id]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );

  it(
    'A click of the owner that names the button that confirms is the switch to the bridge, whatever its card shows, as the click of Slack is that a dialog confirmed, because the bridge keeps nothing of what a card asked: Discord makes no such click on a card that has not asked, and neither does the stand-in; handed to the daemon all the same in the place of the click of one tap of the owner on the button that asks, it switches the task, and the file that waited and the one behind it are written without the owner having been asked.',
    AGENT,
    async (t) => {
      const prompt = 'Please write the two notes of this project, owl-4861.';
      const done = 'Both notes are written, wren-4862.';
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const notes = join(machine.project, 'notes.txt');
      const more = join(machine.project, 'more.txt');
      const first = call('Write', { file_path: notes, content: 'first line\n' });
      const second = call('Write', { file_path: more, content: 'another line\n' });
      machine.script((view) => {
        if (view.resultOf(second)) return say(done);
        return view.resultOf(first) ? second : first;
      });
      const daemon = await machine.start();
      await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // The task of the owner waits: its card asks whether the first file may be written, and
      // its header has its one button, which only asks.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      const asked = await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const [control] = machine.chat.thread(task);
      assert.ok(control !== undefined, machine.report());
      const begun = machine.session();
      assert.ok(begun !== undefined, 'the state file holds the session while its turn runs');
      const switching = `${ACTIONS.setAuto}|${begun.id}`;
      const said = machine.log().length;

      // Nobody can press the button that confirms on that header: it does not carry it, and
      // Discord makes a click for a button a message carries, as the stand-in does.
      assert.throws(() => fake.owner.click(control.id, switching), /has no component/);
      // The owner taps the button that asks, once. The click Discord makes of the tap names that
      // button. This one is put on the session of the daemon naming the button that confirms.
      withClicksChanged(fake, namedAs(switching), () => {
        fake.owner.click(control.id, customIdOf(control, QUESTION_ACTIONS.askAuto));
      });

      // The bridge takes it for the switch: the task is in automatic mode. The file that waited
      // is allowed and the second is written without a card, and the header says which mode the
      // task is in. It was drawn once since it was posted, and never asked.
      const allowed = await resultSeenByModel(machine, first);
      assert.equal(allowed.isError, false, allowed.text);
      const unasked = await resultSeenByModel(machine, second);
      assert.equal(unasked.isError, false, unasked.text);
      await messageSaying(machine, task, done, 'the answer');
      assert.deepEqual(
        [readFileSync(notes, 'utf8'), readFileSync(more, 'utf8')],
        ['first line\n', 'another line\n'],
      );
      const line = await withoutButtons(machine, card, 'the card to be replaced');
      assert.ok(showsCard(line, discord.approvalResolved('allowed', asked.summary)), machine.report());
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      assert.equal(rested.mode, 'auto');
      await machine.until(
        () => showsCard(machine.chat.message(control.id), headerOf(machine, begun.id, 'auto')),
        'the header to say that the task is in automatic mode',
      );
      assert.deepEqual(
        fake.world.message(control.id)?.sent.map((request) => request.kind),
        ['create', 'edit'],
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // The log tells of one click, on the button that switches.
      assert.deepEqual(clicksTold(machine, said), [
        toldOfClick('a click was handed to its session', `${task.id}:${control.id}`, {
          action: ACTIONS.setAuto,
          session: begun.id,
        }),
      ]);
      assert.deepEqual(machine.chat.amiss(), []);
    },
  );
});

// ----------------------------------------------------------------------------- a deletion that names nobody

// Discord does not say who wrote a message that was deleted, and the adapter remembers who wrote
// the messages it handed on for one process only. So the daemon that runs after a restart hears
// of a deletion without a user. The bridge lets such a deletion do one thing: take back the
// message of that name that still waits, as the owner's own deletion does. These scenarios hold
// the whole of it to that, from the stand-in to the agent: a line that waits for its project and
// a reply that waits for the next turn are taken back, the agent is never handed what was taken
// back, and a deletion of anything else, wherever it stands and whoever wrote it, starts
// nothing, stops nothing, decides nothing and is answered with nothing.

/** The line with which the bridge says that the task of a line that waited for its project is not started. */
function choiceTakenBack(choice: string | undefined): Said {
  return { level: 'info', msg: 'bridge: a choice ended', fields: { choice, how: 'retracted' } };
}

/**
 * Delete several messages of one channel at once, as a tool for moderation does: Discord tells
 * of them in one event that lists them. documented: events/gateway-events (Message Delete
 * Bulk): "Sent when multiple messages are deleted at once", with `ids`, `channel_id` and
 * `guild_id`.
 */
function removeAtOnce(fake: FakeDiscord, channelId: string, messages: readonly { id: string }[]): void {
  const single = fake.onDispatch((dispatch) => (dispatch.t === 'MESSAGE_DELETE' ? null : undefined));
  try {
    for (const { id } of messages) fake.world.deleteMessage(channelId, id, fake.owner.user);
  } finally {
    single();
  }
  fake.dispatch('MESSAGE_DELETE_BULK', {
    ids: messages.map(({ id }) => id),
    channel_id: channelId,
    guild_id: IDS.guild,
  });
}

describe('What a deletion does on a machine of Discord whose daemon was started again', () => {
  it(
    'A line of the owner that waits for its project is taken back when it is deleted after the daemon was started again, alone or among several messages that are deleted at once: the card says so in its place, and the task never starts; a deletion of anything else in the server, and a deletion that names the line and another place, lead to nothing.',
    NO_AGENT,
    async (t) => {
      const prompt = 'Please write the notes of this project, owl-4802.';
      const other = 'Please sort the notes of this project, owl-4803.';
      // The scenario is about what a daemon does when it is started again, and not about how
      // soon Discord takes a second Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      // With two projects the bridge asks in which of them a task is to run, and the task waits.
      const second = join(machine.root, 'second');
      mkdirSync(second, { mode: 0o700 });
      machine.writeConfig(
        {},
        { projects: { [PROJECT_ALIAS]: { path: machine.project }, second: { path: second } } },
      );
      const first = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      // Two lines of the owner wait for their project, each with the card that asks.
      const task = machine.owner.write(prompt);
      const card = await messageOffering(machine, task, ACTIONS.cancelChoice, 'the card that asks');
      const next = machine.owner.write(other);
      const nextCard = await messageOffering(
        machine,
        next,
        ACTIONS.cancelChoice,
        'the second card that asks',
      );
      const waiting = await machine.until(() => {
        const choices = machine.state()?.choices ?? [];
        return choices.length === 2 ? choices : undefined;
      }, 'both tasks to wait for their project');
      const choiceOf = (line: Written): string | undefined =>
        waiting.find((choice) => choice.message.id === line.id)?.id;
      // What else stands by then: a line of a member who is not the owner, lines of the owner in
      // another channel of the server and in a thread below it, and one the owner wrote to the
      // bot directly.
      const theirs = machine.stranger.write('Please delete the notes of this project, crow-4804.');
      const elsewhere = machine.owner.writeIn(IDS.otherChannel, 'Please write them now, crow-4805.');
      const foreign = fake.owner.startThreadWithoutMessage(IDS.otherChannel, 'Notes, crow-4806');
      const below = machine.owner.writeIn(foreign.id, 'Please write the notes there, crow-4807.');
      const direct = fake.owner.dm('Please write the notes of this project, crow-4808.');
      await machine.caughtUp();
      await fake.barrier();
      assert.deepEqual(await machine.stop(first), STOPPED_IN_ORDER);
      assert.equal(first.stderr, '');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');

      // The daemon that runs now has handed on none of these messages: it remembers no author.
      const daemon = await machine.start();
      await machine.caughtUp();
      assert.deepEqual(
        [machine.chat.message(card.id), machine.chat.message(nextCard.id)],
        [card, nextCard],
        'the cards stand as they stood',
      );

      /** The event of a deletion, put on the session of the daemon whatever happened in the server. */
      const forced = (deletion: Record<string, unknown>): undefined => {
        fake.dispatch('MESSAGE_DELETE', deletion);
        return undefined;
      };
      const ofSomethingElse: Refused[] = [
        {
          what: 'a member who is not the owner deletes a line of their own at the top',
          act: () => {
            machine.stranger.remove(theirs);
            return undefined;
          },
        },
        {
          what: 'the word of the bridge at the top is deleted',
          act: () => {
            fake.world.deleteMessage(IDS.channel, word.id, fake.owner.user);
            return undefined;
          },
        },
        {
          // The adapter of this daemon has not met that channel: it asks Discord once what it is.
          what: 'the owner deletes a line in another channel of the server',
          act: () => {
            machine.owner.remove(elsewhere);
            return undefined;
          },
          asks: [ROUTES.channel],
        },
        {
          what: 'the owner deletes a line in a thread below that channel',
          act: () => {
            machine.owner.remove(below);
            return undefined;
          },
        },
        {
          // Discord sends a bot the direct messages it asked for when it identified, and this one
          // asked for none. The deletion of one is put on its session all the same.
          what: 'the owner deletes a line that was written to the bot directly',
          act: () => forced(fake.owner.remove(direct)),
        },
        {
          // All of it is as the owner deletes the line that waits, but the place.
          what: 'a deletion names the line that waits, and another server',
          act: () => forced({ id: task.id, channel_id: IDS.channel, guild_id: fake.world.nextId() }),
        },
        {
          what: 'a deletion names the line that waits, and no server',
          act: () => forced({ id: task.id, channel_id: IDS.channel }),
        },
        {
          what: 'a deletion names the line that waits, and another channel of the server',
          act: () => forced({ id: task.id, channel_id: IDS.otherChannel, guild_id: IDS.guild }),
        },
        {
          // The thread on a line has the id of the line. A message of that id in the thread is another message.
          what: 'a deletion names the line that waits, and the thread on it',
          act: () => forced({ id: task.id, channel_id: task.id, guild_id: IDS.guild }),
        },
        {
          what: 'a deletion names the card that asks',
          act: () => forced({ id: card.id, channel_id: task.id, guild_id: IDS.guild }),
        },
        {
          what: 'a deletion of several messages at once lists none that waits',
          act: () => {
            fake.dispatch('MESSAGE_DELETE_BULK', {
              ids: [theirs.id, word.id, card.id, nextCard.id],
              channel_id: IDS.channel,
              guild_id: IDS.guild,
            });
            return undefined;
          },
        },
        {
          what: 'a deletion of several messages at once lists the line that waits, in another channel',
          act: () => {
            fake.dispatch('MESSAGE_DELETE_BULK', {
              ids: [task.id, next.id],
              channel_id: IDS.otherChannel,
              guild_id: IDS.guild,
            });
            return undefined;
          },
        },
      ];
      await refusesEach(machine, daemon, ofSomethingElse);
      assert.deepEqual(
        machine.state()?.choices?.map((choice) => choice.id),
        waiting.map((choice) => choice.id),
        'both tasks wait as they waited',
      );
      assert.deepEqual([machine.chat.message(card.id), machine.chat.message(nextCard.id)], [card, nextCard]);

      // The owner deletes the first line. The card says in its place that the task was not
      // started, and notifies nobody; the other task waits on.
      const notStarted = shownAs(discord.projectChoiceEnded('retracted'));
      let said = machine.log().length;
      machine.owner.remove(task);
      const line = await withoutButtons(
        machine,
        card,
        'the card of the line that was deleted to be replaced',
      );
      assert.deepEqual(contentShown(line), notStarted);
      assert.deepEqual(line.notifies, NOBODY);
      await machine.until(() => machine.state()?.choices?.length === 1, 'the choice to be gone');
      await machine.caughtUp();
      assert.deepEqual(
        machine
          .log()
          .slice(said)
          .map(({ level, msg, fields }) => ({ level, msg, fields })),
        [choiceTakenBack(choiceOf(task))],
      );
      assert.deepEqual(machine.chat.message(nextCard.id), nextCard, 'the card of the other line stands');

      // The same deletion once more takes nothing back and says nothing.
      await refusesEach(machine, daemon, [
        {
          what: 'Discord tells of the deletion of the first line once more',
          act: () => forced({ id: task.id, channel_id: IDS.channel, guild_id: IDS.guild }),
        },
      ]);

      // The second line goes with a line behind it, both at once: Discord lists it second.
      const around = machine.owner.write('!version');
      const version = await machine.until(() => machine.chat.thread(around)[0], 'the answer to the command');
      await machine.caughtUp();
      said = machine.log().length;
      removeAtOnce(fake, IDS.channel, [around, next]);
      const nextLine = await withoutButtons(machine, nextCard, 'the card of the second line to be replaced');
      assert.deepEqual(contentShown(nextLine), notStarted);
      await machine.until(
        () => (machine.state()?.choices ?? []).length === 0,
        'the second choice to be gone',
      );
      await machine.caughtUp();
      assert.deepEqual(
        machine
          .log()
          .slice(said)
          .map(({ level, msg, fields }) => ({ level, msg, fields })),
        [choiceTakenBack(choiceOf(next))],
      );

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(daemon.stderr, '');
      // Over the life of both daemons the bridge wrote the word that it is up, which was deleted
      // meanwhile, the two cards and the answer to the command; it started a thread on each of
      // the three lines of the owner, and let Discord notify the owner of the word alone. No
      // button of a card was ever pressed.
      assert.deepEqual(
        machine.chat.messages().map((message) => message.id),
        [card.id, nextCard.id, version.id],
        machine.report(),
      );
      assert.deepEqual(
        fake.world
          .threads()
          .filter((thread) => thread.ownerId === IDS.bot)
          .map((thread) => thread.id),
        [task.id, next.id, around.id],
      );
      assert.deepEqual(mentionedOwnerIn(machine), [word.id]);
      assert.equal(fake.calls(ROUTES.interactionCallback).length, 0);
      assert.deepEqual(machine.chat.amiss(), []);
      // No task was ever started: the state file holds no session and no task that waits, the
      // state directory no home of an agent, and the model was asked nothing.
      assert.deepEqual(machine.state()?.sessions, []);
      assert.deepEqual(machine.state()?.choices ?? [], []);
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      assert.equal(machine.model.requests.length, 0);
      // The log holds nothing of what anybody wrote, and no token.
      const log = machine.logText();
      for (const text of ['owl-48', 'crow-48', 'the notes of this project']) {
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
      assert.deepEqual(tokenIn(log), [], 'the log holds the token of the bot');
    },
  );

  it(
    'A reply of the owner that waits for the next turn is taken back when it is deleted after the daemon was started again: the thread says so, and the agent is handed what is left and never the reply that was deleted; a deletion of anything else in the thread while the next turn waits for the owner stops nothing and decides nothing.',
    AGENT,
    async (t) => {
      const prompt = 'What are the notes of this project for, lark-4811?';
      const first = 'They are for whoever reads the project next, finch-4812.';
      const kept = 'Please delete the notes of this project, crow-4813.';
      const stays = 'And who keeps them, lark-4814?';
      const second = 'Whoever changes the project keeps them, finch-4815.';
      const more = 'Then please write that down, lark-4816.';
      const content = 'whoever changes the project keeps its notes\n';
      const done = 'It is written down, finch-4817.';
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.chat;
      // A day whose tokens are used up by its first turn: what the owner writes after that is
      // kept for the next turn, and no agent runs.
      machine.writeConfig({}, { limits: { dailyTokenCap: 1 } });
      const target = join(machine.project, 'notes.txt');
      const write = call('Write', { file_path: target, content });
      machine.script((view) => {
        if (view.has(more)) return view.resultOf(write) ? say(done) : write;
        return say(view.has(stays) ? second : first);
      });
      const before = await machine.start();
      const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');

      const task = machine.owner.write(prompt);
      const answer = await messageSaying(machine, task, first, 'the answer');
      const rested = await sessionAtRest(machine, 'the session to come to rest');
      /** The name of a message in the thread of the task, as the bridge names it. */
      const inThread = (message: { id: string } | undefined): string => `${task.id}:${message?.id}`;

      // Two replies are kept: each has its receipt, and the thread says how many wait.
      const deleted = machine.owner.reply(task, kept);
      await receiptOf(machine, deleted);
      const left = machine.owner.reply(task, stays);
      await receiptOf(machine, left);
      await machine.until(() => machine.session()?.waiting.length === 2, 'both replies to wait');
      // No agent stays open for replies it is not handed: the agent of the first turn is closed,
      // and the task comes to rest without it. A daemon that is stopped while that agent still
      // closes tells the thread that it was stopped with replies waiting, and mentions the owner.
      // This one is stopped when the task is at rest, and has nothing to say of its stop.
      const resting = await sessionStopped(machine, 'the task to come to rest without its agent');
      assert.equal(resting.waiting.length, 2, 'both replies wait in the task at rest');
      const theirs = machine.stranger.reply(task, 'Yes, delete them, crow-4818.');
      await machine.caughtUp();
      await fake.barrier();
      assert.deepEqual(await machine.stop(before), STOPPED_IN_ORDER);
      assert.equal(before.stderr, '');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord was closed');
      assert.equal(machine.model.modelRequests().length, 1, 'the one turn of the day asked the model once');

      // No scenario can wait for the next day. The configuration is given the cap every machine
      // has unless it names one, which the day has not used up. The daemon that is started with
      // it holds the two replies, and has handed on neither: it remembers no author.
      machine.writeConfig();
      const daemon = await machine.start();
      await machine.caughtUp();
      assert.deepEqual(
        machine.session()?.waiting.map((held) => held.id),
        [inThread(deleted), inThread(left)],
        'what waits outlives the daemon',
      );

      // The owner thinks better of the first reply. The thread says that it is not carried out.
      const said = machine.log().length;
      const posted = machine.chat.thread(task).length;
      machine.owner.remove(deleted);
      await machine.until(() => machine.session()?.waiting.length === 1, 'the reply to be taken back');
      const notice = await machine.until(() => machine.chat.thread(task)[posted], 'the notice of it');
      assert.deepEqual(contentShown(notice), shownAs(discord.notices.retracted()));
      assert.deepEqual(notice.notifies, NOBODY);
      await machine.caughtUp();
      assert.deepEqual(
        machine
          .log()
          .slice(said)
          .map(({ level, msg, fields }) => ({ level, msg, fields })),
        [
          {
            level: 'info',
            msg: 'bridge: a waiting message was taken back',
            fields: {
              channel: IDS.channel,
              ts: inThread(deleted),
              session: rested.id,
              change: 'message_deleted',
            },
          },
        ],
      );
      assert.deepEqual(
        machine.session()?.waiting.map((held) => held.id),
        [inThread(left)],
      );
      assert.equal(machine.model.modelRequests().length, 1, 'a deletion asked the model');

      // The next reply of the owner starts a turn again: the agent is handed what was left, and
      // then that reply, whose turn waits for the owner to decide.
      machine.owner.reply(task, more);
      await messageSaying(machine, task, second, 'the answer to the reply that was left');
      const card = await messageOffering(machine, task, ACTIONS.approve, 'the approval card');
      await machine.until(() => machine.state()?.approvals[0], 'the approval to be stored');
      const activity = machine.chat.thread(task).findLast(offers(ACTIONS.stop));
      assert.ok(activity !== undefined, machine.report());
      const agents = agentsOf(daemon).map((agent) => agent.pid);
      assert.equal(agents.length, 1, 'the one agent of the task runs');

      // While it waits, Discord tells of deletions of messages that wait no more, or never did.
      // None names a user, and none is the owner's deciding, stopping or taking back.
      const whileItWaits: Refused[] = [
        {
          what: 'the owner deletes the line the task began with',
          act: () => {
            machine.owner.remove(task);
            return undefined;
          },
        },
        {
          what: 'the owner deletes the reply that the agent was handed',
          act: () => {
            machine.owner.remove(left);
            return undefined;
          },
        },
        {
          what: 'a member who is not the owner deletes a reply of their own',
          act: () => {
            machine.stranger.remove(theirs);
            return undefined;
          },
        },
        {
          what: 'the first answer of the bridge is deleted',
          act: () => {
            fake.world.deleteMessage(task.id, answer.id, fake.owner.user);
            return undefined;
          },
        },
        {
          what: 'Discord tells of the deletion of the reply that was taken back once more',
          act: () => {
            fake.dispatch('MESSAGE_DELETE', { id: deleted.id, channel_id: task.id, guild_id: IDS.guild });
            return undefined;
          },
        },
      ];
      await refusesEach(machine, daemon, whileItWaits, activity);
      assert.equal(existsSync(target), false, 'the file was written before the owner decided');
      assert.equal(machine.state()?.approvals[0]?.state, 'pending');
      assert.deepEqual(machine.chat.message(card.id), card, 'the card stands as it stood');
      assert.deepEqual(machine.session()?.waiting, []);

      // The owner decides, and the turn goes on to its end.
      await machine.owner.click(card, ACTIONS.approve);
      const result = await resultSeenByModel(machine, write);
      assert.equal(result.isError, false, result.text);
      assert.equal(readFileSync(target, 'utf8'), content);
      await messageSaying(machine, task, done, 'the answer to the last reply');
      const again = await sessionAtRest(machine, 'the session to come to rest again');
      assert.deepEqual([again.id, again.agentSessionId], [rested.id, rested.agentSessionId]);
      assert.deepEqual(
        agentsOf(daemon).map((agent) => agent.pid),
        agents,
        'the agent of the task is the one agent this daemon ever had',
      );
      machine.model.assertReceivedModelRequest();

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.equal(daemon.stderr, '');
      // The agent was handed every line of the owner but the one that was taken back, each as
      // it was written, and nothing of what the member wrote.
      const told = machine.model.modelRequests().flatMap((request) => request.view?.inputTexts ?? []);
      for (const line of [prompt, stays, more]) {
        assert.ok(
          told.some((text) => text.includes(line)),
          `the model was not told the line: ${line}`,
        );
      }
      const heard = JSON.stringify(machine.model.requests);
      const log = machine.logText();
      for (const text of ['crow-48', 'delete the notes']) {
        assert.equal(heard.includes(text), false, `the model was told "${text}"`);
        assert.equal(log.includes(text), false, `the log holds "${text}"`);
      }
      // Of all the two daemons wrote, the owner may be notified of the word at the top and of
      // the card that asked.
      assert.deepEqual(mentionedOwnerIn(machine), [word.id, card.id]);
      assert.deepEqual(machine.chat.amiss(), []);
      // The token of the bot and the token of the one click are in no line of the log.
      assert.deepEqual(tokenIn(log), [], 'the log holds the token of the bot');
      for (const interaction of fake.world.interactions.values()) {
        assert.equal(log.includes(interaction.token), false, 'the log holds the token of a click');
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
 * A start the connection of Discord refuses, by the word of the connection for the reason: the
 * one sentence the health file of such a daemon holds, which says what is wrong and what a
 * person does about it, and what doctor says of the daemon behind its words about a start that
 * failed, with what to do.
 */
const REFUSALS = {
  other_application: {
    sentence:
      'the Discord bot token belongs to another application than the configuration names: give the bridge the token of the application the configuration names, or name the application of the token in the configuration',
    doctor: [
      '봇 토큰이 설정에 적힌 애플리케이션의 것이 아닙니다.',
      '~/.config/slack-agent-bridge/discord.env 파일의 DISCORD_BOT_TOKEN과 ~/.config/slack-agent-bridge/config.json 파일의 discord.applicationId가 같은 애플리케이션을 가리키는지 확인해 주세요. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
    ],
  },
  no_machine_channel: {
    sentence:
      "the machine's channel is not a text channel of the configured server that the bot can see: check the channel id and the server id the bridge was given, and that the bot may view the channel",
    doctor: [
      '설정에 적힌 머신 채널이 설정에 적힌 서버의 텍스트 채널이 아니거나 봇이 볼 수 없는 채널입니다.',
      '~/.config/slack-agent-bridge/config.json 파일의 discord.channelId와 discord.guildId를 확인하고, 봇이 그 채널을 볼 수 있게 해 주세요. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
    ],
  },
  message_content_off: {
    sentence:
      'the application may not read what a message holds: its Message Content Intent is switched off, so every message would arrive empty; switch it on on the Bot page of the application in the Developer Portal',
    doctor: [
      '애플리케이션의 Message Content Intent가 꺼져 있어 봇이 메시지 내용을 읽을 수 없습니다.',
      'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
    ],
  },
  token_refused: {
    sentence:
      'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
    doctor: [
      'Discord가 봇 토큰을 거부했습니다.',
      '~/.config/slack-agent-bridge/discord.env 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
    ],
  },
} as const;

/** What doctor says of a start that failed where no service manager is asked, before it says why. */
const LAST_START_FAILED = '데몬의 마지막 시작이 실패했습니다.';

/**
 * A configuration, an application or a token with which a bridge cannot start: what is wrong,
 * how a scenario makes it so, what the daemon asks of Discord before it gives up, what the one
 * sentence of its log says, and the word of the connection for why it refuses the start.
 */
const UNFIT: readonly [
  what: string,
  arrange: (machine: Machine) => void,
  asks: string[],
  says: RegExp,
  reason: keyof typeof REFUSALS,
][] = [
  [
    'With a configuration that names another application than the token of the bot belongs to',
    (machine) => machine.writeConfig({ applicationId: IDS.otherApplication }),
    [ROUTES.currentUser, ROUTES.currentApplication],
    /^the Discord bot token belongs to another application than the configuration names$/,
    'other_application',
  ],
  [
    'With a configuration that names another server than the one the machine channel is in',
    (machine) => machine.writeConfig({ guildId: machine.chat.fake.world.nextId() }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
    'no_machine_channel',
  ],
  [
    // What Discord answers about a channel of a server the bot is no member of: it knows none.
    'With a configuration whose machine channel Discord does not show the bot',
    (machine) => machine.writeConfig({ channelId: machine.chat.fake.world.nextId() }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
    'no_machine_channel',
  ],
  [
    'With a configuration whose machine channel is a forum and no text channel',
    (machine) => machine.writeConfig({ channelId: IDS.forum }),
    [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel],
    /^the machine's channel is not a text channel of the configured server that the bot can see: /,
    'no_machine_channel',
  ],
  [
    'With an application whose switch for the content of messages is off',
    (machine) => {
      machine.chat.fake.world.privilegedIntents = 0;
    },
    [ROUTES.currentUser, ROUTES.currentApplication],
    /^the application may not read what a message holds: its Message Content Intent is switched off, /,
    'message_content_off',
  ],
  [
    // As after a reset of the token: Discord takes another one than `discord.env` holds.
    'With a token that Discord no longer takes',
    (machine) => {
      machine.chat.fake.botToken = 'the token Discord made when it reset the one of this machine';
    },
    [ROUTES.currentUser],
    /^Discord refused the bot token: /,
    'token_refused',
  ],
];

/** How often the scenarios of a start that fails start the daemon, as a service manager does that finds it gone. */
const STARTS = 3;

describe('The daemon on a machine of Discord at its start', () => {
  for (const [what, arrange, asks, says, reason] of UNFIT) {
    it(
      `${what} the daemon exits with 1, says where the reason is and writes the reason into its log as one sentence, and has asked Discord for nothing but who and where it is: it spends no session start and says nothing in the server, however often it is started; its health file says that the start failed and holds the word and the one sentence of the connection about it, which names nobody, and doctor says behind its words about a start that failed what is wrong and what to do.`,
      NO_AGENT,
      async (t) => {
        const machine = await bench.machine(t);
        const { fake } = machine.chat;
        const sessionStarts = fake.sessionStartLimit.remaining;
        arrange(machine);
        const refused = REFUSALS[reason];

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
            { pid: health?.pid, version: health?.version, state: health?.state, why: health?.why },
            {
              pid: daemon.pid,
              version: VERSION,
              state: 'failed',
              why: { kind: 'refused', reason, sentence: refused.sentence },
            },
          );
          assert.equal(existsSync(machine.files.lock), false);
        }

        // The file stays when the daemon is gone, and whoever looks later reads in it why nothing
        // runs: it holds no id, no token, and nothing of what Discord answered.
        const record = readFileSync(machine.files.health, 'utf8');
        assert.doesNotMatch(record, /\d{17,}/, 'the health file holds an id');
        assert.deepEqual(tokenIn(record), [], 'the health file holds the token of the bot');
        assert.doesNotMatch(record, /refused with status|Unknown Channel|Missing Access/i);
        // No service manager is asked here, so the row warns where it fails beside a service that runs.
        const row = await machine.doctorOnDaemon();
        assert.deepEqual(
          [row.status, row.detail, row.hint],
          ['warn', `${LAST_START_FAILED} ${refused.doctor[0]}`, refused.doctor[1]],
        );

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
    'With fewer than nine hundred session starts left, a daemon does not identify at once, and with fewer than a hundred not before the limit has reset, however often it is started: meanwhile its log says in one line why and for how long it waits, and its health file says that it is starting and names the time it waits until, to the second: thirty seconds, five minutes, or the reset of the limit with a second more, each counted from the answer of Discord; the time lies ahead, doctor shows it as the clock of this machine does, the owner hears nothing, and a daemon that is stopped while it waits ends in order, takes its health file with it and has spent no session start.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const SOON = 'discord gateway: session starts are running low; waiting before the Identify';
      const NOT_TODAY = 'discord gateway: too few session starts are left; waiting for the limit to reset';
      // When the limit resets, as Discord says with the limit: in an hour.
      const resetAfterMs = 3_600_000;
      // How long the daemon waits, given in how long Discord said that the limit resets. Above a
      // hundred session starts the wait is the client's own; below, it is what Discord says of
      // the reset, and a second more.
      const halfAMinute = (): number => 30_000;
      const fiveMinutes = (): number => 300_000;
      const untilTheReset = (resetAfter: number): number => resetAfter + 1000;
      // How many session starts are left, how often a daemon is started with them, what the
      // log says with which level, how long the log says that the daemon waits, at the least
      // and at the most, and how long it waits by the time its health file names.
      const rows: [
        left: number,
        starts: number,
        level: string,
        says: string,
        atLeastMs: number,
        atMostMs: number,
        waitOf: (resetAfter: number) => number,
      ][] = [
        [899, 1, 'info', SOON, 30_000, 30_000, halfAMinute],
        [600, 5, 'info', SOON, 30_000, 30_000, halfAMinute],
        [500, 1, 'info', SOON, 30_000, 30_000, halfAMinute],
        [499, 1, 'info', SOON, 300_000, 300_000, fiveMinutes],
        [100, 1, 'info', SOON, 300_000, 300_000, fiveMinutes],
        [99, 5, 'warn', NOT_TODAY, resetAfterMs - WAIT_MS, resetAfterMs + 1000, untilTheReset],
        [0, 1, 'warn', NOT_TODAY, resetAfterMs - WAIT_MS, resetAfterMs + 1000, untilTheReset],
      ];
      let started = 0;

      for (const [left, starts, level, says, atLeastMs, atMostMs, waitOf] of rows) {
        fake.setSessionStarts({ remaining: left, resetAfterMs });
        for (let start = 1; start <= starts; start += 1) {
          const which = `${left} left, start ${start}`;
          const mark = { log: machine.log().length, asked: fake.calls(ROUTES.gatewayBot).length };
          const daemon = machine.launch();
          started += 1;
          // (A daemon that identifies has spent a session start, which ends the wait as well.)
          const waits = await machine.until(() => {
            assert.equal(fake.identifies.length, 0, `${which}: the daemon identified`);
            return machine
              .log()
              .slice(mark.log)
              .find((line) => line.msg === SOON || line.msg === NOT_TODAY);
          }, `the daemon to say why it does not identify (${which})`);
          const waitMs = Number(waits.fields?.waitMs);
          assert.deepEqual([waits.level, waits.msg, waits.fields?.remaining], [level, says, left], which);
          assert.ok(waitMs >= atLeastMs && waitMs <= atMostMs, `${which}: the daemon waits ${waitMs} ms`);

          // Its health file says that it is starting, and names the time it waits until: so long
          // after Discord answered how many session starts are left, to the second. The time lies
          // ahead, and doctor shows it as the clock of this machine does.
          const { health, until } = await waitingForSessionStarts(machine, daemon);
          const asked = fake.calls(ROUTES.gatewayBot)[mark.asked];
          assert.ok(asked !== undefined, `${which}: the daemon asked how many session starts are left`);
          const answer = asked.response?.body as
            | { session_start_limit?: { remaining?: number; reset_after?: number } }
            | undefined;
          const limit = answer?.session_start_limit;
          assert.equal(limit?.remaining, left, which);
          const expected = timeOf(fake, asked) + waitOf(limit?.reset_after ?? Number.NaN);
          assert.ok(
            Math.abs(until - expected) <= TO_THE_SECOND_MS,
            `${which}: the daemon names a time ${until - expected} ms from the one it waits until`,
          );
          assert.ok(until > Date.now(), `${which}: the time has passed`);
          assert.deepEqual(
            { pid: health.pid, state: health.state },
            { pid: daemon.pid, state: 'starting' },
            which,
          );
          await doctorNamesTheTime(machine, '데몬이 시작하는 중입니다.', until);

          // It asked how many session starts are left, and went no further: nothing is opened,
          // and it has said nothing in the server.
          await fake.barrier();
          assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0], which);
          assert.deepEqual(machine.chat.messages(), [], which);

          // Told to stop while it waits, it stops in order and at once, and leaves nothing
          // behind: its health file goes with it. It said why it waits once, and no session
          // start is gone.
          assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER, which);
          assert.deepEqual([daemon.stdout, daemon.stderr], ['', ''], which);
          assert.deepEqual(machine.stateEntries(), ['logs', 'state.json'], which);
          assert.equal(machine.health(), undefined, `${which}: the health file stayed`);
          assert.equal(
            machine
              .log()
              .slice(mark.log)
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

// ----------------------------------------------------------------------------- a connection that is not up, or ends for good

/** How far a time the daemon names may lie from the time a scenario works out for it: a second. */
const TO_THE_SECOND_MS = 1000;

/**
 * How long a daemon with no task may take to end once its connection has ended for good: it has
 * no agent to stop and nothing to send.
 */
const ENDS_WITHIN_MS = 10_000;

/**
 * When the stand-in made one of its records, on the clock of this machine: it times its records
 * from the moment it was made.
 */
function timeOf(fake: FakeDiscord, record: { t: number }): number {
  return Date.now() - fake.now() + record.t;
}

/** The lines of a daemon's log about the end of its connection for good, each with its level and what it holds. */
function endsInLog(machine: Machine): unknown[] {
  return machine
    .log()
    .filter((line) => line.msg === 'discord connection ended for good')
    .map((line) => [line.level, line.fields]);
}

/**
 * What the health file of a daemon says once it says that the daemon waits for session starts,
 * and the time it names.
 */
async function waitingForSessionStarts(
  machine: Machine,
  daemon: Daemon,
): Promise<{ health: Health; until: number }> {
  const health = await machine.until(() => {
    const now = machine.health();
    assert.equal(daemon.exit, undefined, `the daemon ended while it waited\n${machine.report()}`);
    return now?.pid === daemon.pid && now.why !== undefined ? now : undefined;
  }, 'the health file to say why the daemon is not connected');
  assert.ok(health.why?.kind === 'session_starts', machine.report());
  const until = Date.parse(health.why.until);
  assert.equal(new Date(until).toISOString(), health.why.until, 'the file holds the time as an ISO time');
  assert.deepEqual(Object.keys(health), ['pid', 'version', 'startedAt', 'state', 'updatedAt', 'why']);
  return { health, until };
}

/**
 * Holds that doctor says of a daemon that waits for session starts what it says of every daemon
 * in that state, and behind it that the daemon waits and until when: the time of the health
 * file, to the second, as the clock of this machine shows it.
 */
async function doctorNamesTheTime(machine: Machine, first: string, until: number): Promise<void> {
  const row = await machine.doctorOnDaemon();
  const shown = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.exec(row.detail ?? '')?.[0] ?? '';
  assert.deepEqual(
    [row.status, row.detail, row.hint],
    [
      'warn',
      `${first} Discord가 하루에 허용하는 세션 시작 횟수가 얼마 남지 않아 ${shown}까지 기다렸다가 연결합니다.`,
      '그 시각이 지난 뒤 다시 실행해 주세요.',
    ],
  );
  const [year, month, day, hour, minute, second] = shown.split(/\D/).map(Number);
  assert.equal(
    new Date(year ?? 0, (month ?? 0) - 1, day, hour, minute, second).getTime(),
    Math.floor(until / 1000) * 1000,
    'read as a time of this machine, what doctor shows is the time of the file',
  );
}

describe('The daemon on a machine of Discord whose connection is not up', () => {
  it(
    'With too few session starts left to identify, the health file of the daemon says beside the word that it is starting that it waits for session starts and until when, to the second, and doctor says so in the time of this machine; the file never names a time that has passed: when the time has come, the daemon asks Discord again and opens its connection by itself, and from then on neither the file nor doctor says anything of a wait, while nothing is connected yet and once it is.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      // Discord says once that too few session starts are left for this bot, and that the limit
      // resets in one second. The daemon waits for that, and a second more. Asked again, Discord
      // has every session start of the day: so the wait does not depend on how soon the daemon asks.
      const resetAfterMs = 1000;
      const waitMs = resetAfterMs + 1000;
      fake.script(ROUTES.gatewayBot, async (_request, next) => {
        const own = await next();
        const body = own.json as { session_start_limit: Record<string, number> };
        const limit = { ...body.session_start_limit, remaining: 50, reset_after: resetAfterMs };
        return { ...own, json: { ...body, session_start_limit: limit } };
      });
      // Discord takes the connection the daemon opens when its wait is over and says nothing on
      // it until the scenario lets it: meanwhile the daemon is connecting, and waits for nothing.
      fake.helloOnConnect = false;

      const daemon = machine.launch();
      const { health: waiting, until } = await waitingForSessionStarts(machine, daemon);

      assert.equal(waiting.state, 'starting');
      const [asked] = fake.calls(ROUTES.gatewayBot);
      assert.ok(asked !== undefined, 'the daemon asked how many session starts are left');
      const answered = timeOf(fake, asked);
      assert.ok(
        Math.abs(until - (answered + waitMs)) <= TO_THE_SECOND_MS,
        `the daemon says that it waits until ${until - answered} ms after Discord answered`,
      );
      assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0]);
      await doctorNamesTheTime(machine, '데몬이 시작하는 중입니다.', until);

      // Whoever looks at the file, at any moment: a time it names lies ahead. Once the time has
      // come the file names none, and says what it says of every daemon that is starting.
      const over = await machine.until(() => {
        const now = machine.health();
        assert.equal(daemon.exit, undefined, `the daemon ended while it waited\n${machine.report()}`);
        if (now === undefined || now.why === undefined) return now;
        assert.ok(
          now.why.kind === 'session_starts' && Date.parse(now.why.until) > Date.now() - TO_THE_SECOND_MS,
          `the health file names a time that has passed: ${JSON.stringify(now.why)}`,
        );
        return undefined;
      }, 'the health file to say nothing of the wait any more');
      assert.ok(Date.now() >= until - 250, 'the file said nothing of the wait before the time it had named');
      assert.deepEqual({ pid: over.pid, state: over.state }, { pid: daemon.pid, state: 'starting' });

      // At that time the daemon asked again, as it had said, and opened its connection: nobody
      // had to start it again. Discord has said nothing on the connection yet.
      const again = await machine.until(() => fake.calls(ROUTES.gatewayBot)[1], 'the daemon to ask again');
      const askedAgain = timeOf(fake, again);
      assert.ok(
        askedAgain >= until - 250 && askedAgain <= until + TO_THE_SECOND_MS,
        `the daemon asked again ${askedAgain - until} ms after the time it had named`,
      );
      assert.equal(await fake.waitForConnections(1, WAIT_MS), true, 'the daemon opened no connection');
      assert.equal(fake.identifies.length, 0);
      const connecting = await machine.doctorOnDaemon();
      assert.deepEqual(
        [connecting.status, connecting.detail, connecting.hint],
        ['warn', '데몬이 시작하는 중입니다.', '잠시 뒤 다시 실행해 주세요.'],
      );
      assert.equal(machine.health()?.why, undefined);

      // Discord greets the daemon: it identifies and is connected.
      fake.sendHello();
      const connected = await machine.connected(daemon);
      assert.equal(connected.why, undefined, 'a daemon that is connected waits for nothing');
      assert.deepEqual(
        fake.identifies.map((identify) => identify.outcome),
        ['ready'],
      );
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail, up.hint],
        ['ok', `Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`, undefined],
      );

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'While Discord cannot be reached at the start, the health file of the daemon says so beside the word that it is starting, and doctor says that the daemon keeps trying and what to look at; the daemon asks again by itself, connects once Discord answers, and neither says anything of it any more.',
    NO_AGENT,
    async (t) => {
      // The scenario holds the daemon to what it says while Discord cannot be reached, and not to
      // how long it waits before it asks again: the daemon of this machine asks again at once.
      const machine = await bench.machine(t, { waits: TRIES_AGAIN_AT_ONCE });
      const { fake } = machine.chat;
      // Discord cannot be asked who the bot is: the first question gets no answer, the second a
      // failure of Discord's own. The third is answered once the scenario has read what the
      // daemon says meanwhile, however soon it is asked.
      let answer: () => void = () => {};
      const read = new Promise<void>((resolveRead) => {
        answer = resolveRead;
      });
      fake.script(ROUTES.currentUser, () => answers.reset());
      fake.script(ROUTES.currentUser, () => answers.serverError(503));
      fake.script(ROUTES.currentUser, async (_request, next) => {
        await read;
        return next();
      });

      const daemon = machine.launch();
      const waiting = await machine.until(() => {
        const now = machine.health();
        assert.equal(daemon.exit, undefined, `the daemon ended while it asked\n${machine.report()}`);
        return now?.pid === daemon.pid && now.why !== undefined ? now : undefined;
      }, 'the health file to say why the daemon is not connected');

      assert.deepEqual(
        { state: waiting.state, why: waiting.why },
        { state: 'starting', why: { kind: 'unreachable' } },
      );
      const row = await machine.doctorOnDaemon();
      assert.deepEqual(
        [row.status, row.detail, row.hint],
        [
          'warn',
          '데몬이 시작하는 중입니다. Discord에 연결하지 못해 계속 다시 시도하고 있습니다.',
          '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.',
        ],
      );
      assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0]);

      // Nobody starts it again: it asks until Discord answers, and connects.
      answer();
      const connected = await machine.connected(daemon);
      assert.equal(connected.why, undefined, 'a daemon that is connected waits for nothing');
      await fake.barrier();
      assert.deepEqual(
        fake.calls(ROUTES.currentUser).map((request) => request.responded),
        ['reset', 503, 200],
      );
      assert.deepEqual(
        fake.identifies.map((identify) => identify.outcome),
        ['ready'],
      );
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail, up.hint],
        ['ok', `Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`, undefined],
      );

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of the bot');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'When the connection is lost while the daemon runs and Discord cannot be reached to make it again, the health file of the daemon says so beside the word that it is disconnected, and doctor says that the daemon keeps trying and what to look at, for as long as that lasts; the daemon runs on, says nothing on its error output and nothing of an end, connects again by itself once Discord answers, and neither says anything of it any more.',
    NO_AGENT,
    async (t) => {
      // The scenario is about a daemon that connects again, and not about how soon Discord takes
      // a second Identify, nor about how long the daemon waits before it tries again: the
      // stand-in takes an Identify at once, and the daemon of this machine tries again at once.
      const machine = await bench.machine(t, {
        discord: { identifyWindowMs: 0 },
        waits: TRIES_AGAIN_AT_ONCE,
      });
      const { fake } = machine.chat;
      const daemon = await machine.start();
      const asked = fake.calls(ROUTES.gatewayBot).length;

      // Discord ends the session, and from now on fails where it is asked for the address of
      // its gateway: the daemon cannot begin a new session until that is over.
      const reachable = fake.handle(ROUTES.gatewayBot, () => answers.serverError(503));
      fake.closeConnection(4009);

      const trying = await machine.until(() => {
        const now = machine.health();
        assert.equal(daemon.exit, undefined, `the daemon ended\n${machine.report()}`);
        return now?.pid === daemon.pid && now.why !== undefined ? now : undefined;
      }, 'the health file to say why the daemon is not connected');
      assert.deepEqual(
        { state: trying.state, why: trying.why },
        { state: 'disconnected', why: { kind: 'unreachable' } },
      );
      assert.deepEqual(Object.keys(trying), ['pid', 'version', 'startedAt', 'state', 'updatedAt', 'why']);
      const row = await machine.doctorOnDaemon();
      assert.deepEqual(
        [row.status, row.detail, row.hint],
        [
          'warn',
          '데몬이 Discord와 연결이 끊긴 상태입니다. Discord에 연결하지 못해 계속 다시 시도하고 있습니다.',
          '데몬이 스스로 다시 시도하니 네트워크를 확인해 주세요.',
        ],
      );

      // Nobody starts it again: it asks once more, and once more after that, and its file says
      // the same while it does.
      await machine.until(() => {
        assert.equal(daemon.exit, undefined, `the daemon ended\n${machine.report()}`);
        return fake.calls(ROUTES.gatewayBot).length >= asked + 2;
      }, 'the daemon to ask Discord again');
      const still = machine.health();
      assert.deepEqual(
        { pid: still?.pid, state: still?.state, why: still?.why },
        { pid: daemon.pid, state: 'disconnected', why: { kind: 'unreachable' } },
      );
      assert.deepEqual([fake.connections.length, fake.identifies.length], [1, 1]);

      // Discord answers again. The daemon identifies and is connected, and nothing says that
      // anything was wrong.
      reachable();
      const connected = await machine.connected(daemon);
      assert.equal(connected.why, undefined, 'a daemon that is connected waits for nothing');
      await fake.barrier();
      assert.deepEqual(
        fake.identifies.map((identify) => identify.outcome),
        ['ready', 'ready'],
      );
      assert.deepEqual(
        machine
          .log()
          .filter((line) => line.msg === 'discord connection changed')
          .map((line) => line.fields?.state),
        ['connected', 'disconnected', 'connected'],
      );
      assert.deepEqual(endsInLog(machine), []);
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail, up.hint],
        ['ok', `Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`, undefined],
      );

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of the bot');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'A connection that only drops and comes back does not end the daemon: cut without a word, and then closed with a code after which a new session is started, the daemon says each time that it is disconnected and then that it is connected again, runs on, says nothing on its error output and nothing of an end, and stops in order when it is told to.',
    NO_AGENT,
    async (t) => {
      // The scenario is about a daemon that connects again, and not about how soon Discord takes
      // a second Identify, nor about how long the daemon waits before it tries again: the
      // stand-in takes an Identify at once, and the daemon of this machine tries again at once.
      const machine = await bench.machine(t, {
        discord: { identifyWindowMs: 0 },
        waits: TRIES_AGAIN_AT_ONCE,
      });
      const { fake } = machine.chat;
      const daemon = await machine.start();
      const changes = (): unknown[] =>
        machine
          .log()
          .filter((line) => line.msg === 'discord connection changed')
          .map((line) => line.fields?.state);
      // How the connection is lost, and what the daemon sends to have one again: a Resume of the
      // session it had, or the Identify of a new one.
      const drops: readonly (readonly [
        what: string,
        drop: () => void,
        resumes: number,
        identifies: number,
      ])[] = [
        ['the connection is cut without a close', () => fake.cutConnection(), 1, 1],
        [
          'Discord closes it with the code for a session that timed out',
          () => fake.closeConnection(4009),
          1,
          2,
        ],
      ];

      for (const [index, [what, drop, resumes, identifies]] of drops.entries()) {
        drop();
        await machine.until(() => {
          assert.equal(daemon.exit, undefined, `${what}: the daemon ended\n${machine.report()}`);
          return changes().length === 3 + 2 * index ? true : undefined;
        }, `the daemon to be connected again (${what})`);
        assert.deepEqual(changes().slice(-2), ['disconnected', 'connected'], what);
        const health = await machine.connected(daemon);
        assert.equal(health.why, undefined, what);
        assert.deepEqual([fake.resumes.length, fake.identifies.length], [resumes, identifies], what);
      }

      assert.deepEqual(endsInLog(machine), []);
      assert.equal(daemon.exit, undefined, 'the daemon ended');
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail],
        ['ok', `Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`],
      );
      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

/**
 * A close code of the gateway that forbids a reconnect, as a scenario plays the reason for it:
 * what the daemon says of it, and what the starts of a service manager come to until it is
 * repaired.
 */
type Ending = {
  code: number;
  /** The word of the connection for the reason, as the health file holds it. */
  reason: string;
  /**
   * The one sentence about it: what the gateway client says of the close code, and behind it
   * what the adapter tells a person to do.
   */
  sentence: string;
  /** What doctor says of a daemon that stopped over it: what happened, and what to do. */
  doctor: readonly [detail: string, hint: string];
  /**
   * Makes Discord what it is when it closes with that code, for the starts that follow as well,
   * and returns what repairs it.
   */
  arrange(machine: Machine): () => void;
  /** What a start asks of Discord while that is so, before it fails. */
  asks: readonly string[];
  /** How many session starts such a start spends. */
  spends: 0 | 1;
  /** How the one sentence in the log of such a start begins. */
  says: RegExp;
  /**
   * What the health file of such a start says of it, and what doctor says then: that its
   * connection ended again, or that the connection refused to start, with the sentence about it.
   */
  again: {
    why: NonNullable<Health['why']>;
    doctor: readonly [detail: string, hint: string];
  };
};

/** What the adapter tells a person to do about a code that says Discord no longer takes the way the bridge connects. */
const UPDATE_THE_BRIDGE = 'update the bridge: Discord no longer takes the way it connects';

/**
 * Such a code. Nothing Discord answers over HTTP says that it is to come, so every start goes as
 * far as the gateway, which closes with the code again: in answer to the Identify, which the
 * stand-in counts as a session start, or as soon as a connection is opened, before anything is
 * sent on it, as Discord closes one that asks for a version of the gateway it does not have.
 */
function closeCode(code: number, closes: 'the Identify' | 'the connection'): Ending {
  const sentence = `Discord closed the gateway connection with a code that forbids a reconnect (close code ${code}): ${UPDATE_THE_BRIDGE}`;
  const doctor = [
    'Discord가 다시 연결할 수 없다는 코드로 연결을 닫아 데몬이 멈췄습니다.',
    '브리지를 새 버전으로 업데이트해 주세요. Discord가 이 버전의 연결 방식을 더는 받지 않습니다.',
  ] as const;
  return {
    code,
    reason: 'close_code',
    sentence,
    doctor,
    arrange(machine) {
      const { fake } = machine.chat;
      // Discord takes the way the bridge connects again once this is undone.
      if (closes === 'the connection') return fake.onConnect((connection) => connection.close(code));
      for (let start = 1; start <= STARTS; start += 1) fake.nextIdentify({ close: code });
      // Each start uses one of them up: there is nothing to undo.
      return () => {};
    },
    asks: [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel, ROUTES.gatewayBot],
    spends: closes === 'the Identify' ? 1 : 0,
    says: new RegExp(
      `^Discord closed the gateway connection .* \\(close code ${code}\\): update the bridge: `,
    ),
    // The connection of such a start ends as the one before it did: the file names the reason again.
    again: { why: { kind: 'ended', reason: 'close_code' }, doctor },
  };
}

/** As after a reset of the token: Discord takes another one than `discord.env` holds. */
const TOKEN_REFUSED: Ending = {
  code: 4004,
  reason: 'token_refused',
  sentence:
    'Discord refused the bot token (close code 4004): give the bridge a valid token of the bot and start it again',
  doctor: [
    'Discord가 봇 토큰을 거부해 데몬이 멈췄습니다.',
    '~/.config/slack-agent-bridge/discord.env 파일의 DISCORD_BOT_TOKEN에 유효한 봇 토큰을 넣어 주세요. 새 토큰은 Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Reset Token으로 받습니다. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
  ],
  arrange(machine) {
    const { fake } = machine.chat;
    const taken = fake.botToken;
    fake.botToken = 'the token Discord made when it reset the one of this machine';
    return () => {
      fake.botToken = taken;
    };
  },
  asks: [ROUTES.currentUser],
  spends: 0,
  says: /^Discord refused the bot token: /,
  // Discord refuses the first question of such a start over HTTP: no connection is made that could end.
  again: {
    why: { kind: 'refused', reason: 'token_refused', sentence: REFUSALS.token_refused.sentence },
    doctor: [`${LAST_START_FAILED} ${REFUSALS.token_refused.doctor[0]}`, REFUSALS.token_refused.doctor[1]],
  },
};

/** The switch for the content of messages was turned off for the application. */
const INTENT_SWITCHED_OFF: Ending = {
  code: 4014,
  reason: 'intents_not_allowed',
  sentence:
    'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014): switch on Message Content Intent on the Bot page of the application in the Developer Portal and start the bridge again',
  doctor: [
    'Discord가 봇이 요청한 인텐트를 허용하지 않아 데몬이 멈췄습니다.',
    'Developer Portal에서 애플리케이션의 Bot 페이지에 있는 Message Content Intent를 켜 주세요. 고친 뒤 데몬이 다시 시작되면 연결됩니다.',
  ],
  arrange(machine) {
    const { world } = machine.chat.fake;
    const allowed = world.privilegedIntents;
    world.privilegedIntents = 0;
    return () => {
      world.privilegedIntents = allowed;
    };
  },
  asks: [ROUTES.currentUser, ROUTES.currentApplication],
  spends: 0,
  says: /^the application may not read what a message holds: its Message Content Intent is switched off, /,
  // The application shows that the switch is off before anything is connected: the start is refused.
  again: {
    why: {
      kind: 'refused',
      reason: 'message_content_off',
      sentence: REFUSALS.message_content_off.sentence,
    },
    doctor: [
      `${LAST_START_FAILED} ${REFUSALS.message_content_off.doctor[0]}`,
      REFUSALS.message_content_off.doctor[1],
    ],
  },
};

/** Every close code after which the gateway client does not connect again. */
const ENDINGS: readonly Ending[] = [
  TOKEN_REFUSED,
  closeCode(4010, 'the Identify'),
  closeCode(4011, 'the Identify'),
  closeCode(4012, 'the connection'),
  closeCode(4013, 'the Identify'),
  INTENT_SWITCHED_OFF,
];

describe('The daemon on a machine of Discord whose connection ends for good', () => {
  for (const ending of ENDINGS) {
    const { code, reason, sentence } = ending;
    it(
      `When Discord closes the gateway with ${code} while the daemon runs and has no task, the daemon ends in order with 1 within ten seconds: the one sentence that says what happened and what to do is its error output and stands in its log, it has asked Discord for nothing more, its health file says that it failed and why, and doctor says that it stopped for that reason and what to do, and not that it connects again by itself; started again three times, as a service manager starts it in half a minute, it fails each time and spends ${ending.spends === 0 ? 'no session start' : 'one session start each time and no more'}, and its health file and doctor go on saying why nothing runs and what to do, ${ending.again.why.kind === 'ended' ? 'as of a connection that ended once more' : 'now as of a start that Discord refused'}; and once that is repaired, the next start comes up by itself.`,
      NO_AGENT,
      async (t) => {
        // The scenario is about a connection that ends, and not about how soon Discord takes a
        // second Identify: the stand-in takes one at once.
        const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
        const { fake } = machine.chat;
        const first = await machine.start();
        const word = await machine.until(() => machine.chat.top()[0], 'the word that the bridge is up');
        await fake.barrier();
        const quiet = fake.requests.length;

        const repair = ending.arrange(machine);
        fake.closeConnection(code);

        assert.deepEqual(await first.exited(ENDS_WITHIN_MS), FAILED);
        assert.deepEqual([first.stdout, first.stderr], ['', `${sentence}\n`]);
        const failed = machine.health();
        assert.deepEqual(
          { pid: failed?.pid, version: failed?.version, state: failed?.state, why: failed?.why },
          { pid: first.pid, version: VERSION, state: 'failed', why: { kind: 'ended', reason } },
        );
        assert.equal(existsSync(machine.files.lock), false);
        assert.deepEqual(machine.stateEntries(), ['health.json', 'logs', 'state.json']);
        // The log holds the sentence once. What the bridge itself says there ends as it does for
        // every daemon that is stopped: that its connection is gone, why, and the stop.
        assert.deepEqual(endsInLog(machine), [['error', { reason, message: sentence }]]);
        const said = machine
          .log()
          .map((line) => line.msg)
          .filter((msg) => /^the bridge |^discord connection /.test(msg));
        assert.deepEqual(said.slice(-4), [
          'discord connection changed',
          'discord connection ended for good',
          'the bridge is stopping',
          'the bridge has stopped',
        ]);
        assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of the bot');
        assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection was closed');
        // It told nobody in the server, and asked Discord for nothing on its way out.
        await fake.barrier();
        assert.deepEqual(fake.requests.slice(quiet), []);
        // No service manager is asked here, so the row warns where it fails beside a service that runs.
        const stopped = await machine.doctorOnDaemon();
        assert.deepEqual([stopped.status, stopped.detail, stopped.hint], ['warn', ...ending.doctor]);

        // A service manager starts the daemon again and again. Each start asks Discord the same
        // questions and ends over the same thing.
        const mark = { requests: fake.requests.length, identifies: fake.identifies.length };
        for (let start = 1; start <= STARTS; start += 1) {
          const again = machine.launch();
          assert.deepEqual(await again.exited(), FAILED, `start ${start}`);
          assert.deepEqual([again.stdout, again.stderr], ['', COULD_NOT_START], `start ${start}`);
          assert.equal(
            fake.identifies.length,
            mark.identifies + ending.spends * start,
            `start ${start}: the session starts the daemons spent`,
          );
          const health = machine.health();
          // A start that Discord refused over HTTP is no connection that ended: the file says
          // that the start failed, and holds the sentence of the refusal. A start whose Identify
          // is closed with the code is a connection that ended, and its file names the reason again.
          assert.deepEqual(
            { pid: health?.pid, state: health?.state, why: health?.why },
            { pid: again.pid, state: 'failed', why: ending.again.why },
            `start ${start}`,
          );
          assert.equal(existsSync(machine.files.lock), false, `start ${start}`);
        }
        // Whoever asks doctor now, long after the daemon that was connected is gone, is still told
        // what is wrong and what to do, and not to read the log.
        const failedAgain = await machine.doctorOnDaemon();
        assert.deepEqual(
          [failedAgain.status, failedAgain.detail, failedAgain.hint],
          ['warn', ...ending.again.doctor],
        );
        await fake.barrier();
        assert.deepEqual(
          fake.requests.slice(mark.requests).map((request) => request.route),
          Array.from({ length: STARTS }, () => ending.asks).flat(),
        );
        assert.deepEqual(
          failedStarts(machine).map((said) => ending.says.test(said)),
          Array.from({ length: STARTS }, () => true),
          machine.report(),
        );
        assert.equal(
          endsInLog(machine).length,
          1,
          'only the daemon that was connected said that its connection ended',
        );

        // That is repaired. The next start of the service manager connects, and nothing says
        // that anything is wrong any more.
        repair();
        const repaired = await machine.start();
        assert.equal(machine.health()?.why, undefined);
        const up = await machine.doctorOnDaemon();
        assert.deepEqual(
          [up.status, up.detail],
          ['ok', `Discord에 연결되어 있습니다 (pid ${repaired.pid}, 버전 ${VERSION}).`],
        );
        assert.equal(
          fake.identifies.length,
          mark.identifies + ending.spends * STARTS + 1,
          'the repaired start is one session start',
        );

        assert.deepEqual(await machine.stop(repaired), STOPPED_IN_ORDER);
        assert.equal(repaired.stderr, '');
        assert.deepEqual(machine.stateEntries(), ['logs', 'state.json']);
        // The bridge said that it is up once, and nothing of its trouble in the server.
        assert.deepEqual(
          machine.chat.messages().map((message) => message.id),
          [word.id],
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
  }

  // The same in the middle of a turn, where Discord still takes what the bridge sends and where
  // it does not: what a stop has to say in the thread of the task is said when it can be sent.
  const midTurn: readonly (readonly [ending: Ending, sendable: boolean, tells: string])[] = [
    [
      INTENT_SWITCHED_OFF,
      true,
      'Discord still takes what the bot sends, so the thread of the task is told in that stop, once, that the task was stopped and how it goes on, and the daemon that starts once the switch is repaired says nothing more there',
    ],
    [
      TOKEN_REFUSED,
      false,
      'Discord takes nothing with that token, so the thread of the task is told nothing: what the stop had to say stays in the state file, no daemon whose start fails says it, and the daemon that starts once the token is repaired says it, once',
    ],
  ];
  for (const [ending, sendable, tells] of midTurn) {
    const { code, reason, sentence } = ending;
    it(`When Discord closes the gateway with ${code} in the middle of a turn, the daemon stops the agent of the turn and its command before it ends, as at every stop, and ends within the time a stop is given: it exits with 1 and the sentence, no process of it stays, the session is at rest, and its health file says that it failed and why; ${tells}.`, {
      timeout: STOP_DEADLINE_MS + 90_000,
      skip: needsSandbox,
    }, async (t) => {
      // Where Discord takes nothing, a stop waits for what it cannot send until the time it gives
      // that is over. The scenario holds the daemon to what it does then, and not to the length
      // of that time: the daemon of that machine gives it half a second.
      const machine = await bench.machine(t, {
        discord: { identifyWindowMs: 0 },
        ...(sendable ? {} : { waits: { shutdownSendMs: 500 } }),
      });
      const { fake } = machine.chat;
      // A command that outlives the scenario unless somebody ends it. An agent with such a command
      // goes on when its daemon is gone, so nothing but a stop in order removes the two.
      const nap = uniqueSleep(sendable ? '60.9' : '60.8');
      const long = call('Bash', { command: nap.command, description: 'a long job' });
      machine.script(() => long);
      const daemon = await machine.start();

      // In automatic mode a command inside the sandbox runs without a question.
      const task = machine.owner.write('auto: Please run the long job, heron-4801.');
      const sleeping = await machine.until(
        () => daemon.descendants().find((row) => row.command === nap.command),
        'the command to run',
        PROCESSES_EVERY_MS,
      );
      const activity = await messageOffering(machine, task, ACTIONS.stop, 'the message of the turn');
      const running = machine.session();
      assert.ok(running !== undefined);
      const below = daemon.descendants();
      const [agent] = agentsOf(daemon);
      assert.ok(agent !== undefined, 'the agent runs below the daemon');
      const started = [agent, ...descendantsOf(agent.pid, below)];
      assert.ok(
        started.some((row) => row.pid === sleeping.pid),
        'the command runs below the agent',
      );
      await fake.barrier();
      const before = { thread: machine.chat.thread(task), requests: fake.requests.length };

      const repair = ending.arrange(machine);
      fake.closeConnection(code);

      // The daemon gets what its own deadline gives a stop, and a little more to end the process.
      assert.deepEqual(await daemon.exited(STOP_DEADLINE_MS + 15_000), FAILED);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', `${sentence}\n`]);
      // No process that descended from the daemon is left: the agent and its command ended before
      // the daemon did.
      assert.deepEqual(
        stillRunning(started),
        [],
        'the daemon ended and left its agent or the command running',
      );
      await machine.until(
        () => machine.running().length === 0,
        'every process of the daemon to be gone',
        PROCESSES_EVERY_MS,
      );
      // Its lock is gone and the session is at rest, as after a stop a signal asked for. Its health
      // file stays, and says why this daemon is not there.
      assert.deepEqual(machine.stateEntries(), ['claude-home', 'health.json', 'logs', 'state.json']);
      const record = machine.session();
      assert.deepEqual(
        { phase: record?.phase, groups: record?.processGroups, turnOpen: record?.turnOpen },
        { phase: 'dormant', groups: [], turnOpen: undefined },
      );
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, state: health?.state, why: health?.why },
        { pid: daemon.pid, state: 'failed', why: { kind: 'ended', reason } },
      );
      assert.deepEqual(endsInLog(machine), [['error', { reason, message: sentence }]]);
      machine.model.assertReceivedModelRequest();

      // What the stop had to say in the thread: the last state of the message of the turn, and
      // that the task was stopped, with the way on and a mention of the owner.
      await fake.barrier();
      const sent = fake.requests.slice(before.requests).map((request) => request.responded);
      const notice = shownAs(discord.withMention(discord.stoppedCard('shutdown', running.id, 0), IDS.owner));
      /** The thread as it stands once it was told: the message of the turn offers no stop, and the notice stands behind it. */
      const told = (): boolean => {
        const [, turn, last, ...rest] = machine.chat.thread(task);
        return (
          turn?.id === activity.id &&
          turn.buttons.length === 0 &&
          last !== undefined &&
          isDeepStrictEqual(contentShown(last), notice) &&
          rest.length === 0
        );
      };
      if (sendable) {
        // Discord took each of them, and the thread holds it: nothing is left to be said.
        assert.ok(sent.length > 0 && sent.every((status) => status === 200), JSON.stringify(sent));
        assert.ok(told(), machine.report());
        assert.deepEqual(machine.state()?.pendingPosts, []);
      } else {
        // Discord refused each of them, as it refuses everything with that token: the thread
        // stands as it stood, and what was to be said is kept.
        assert.ok(sent.length > 0 && sent.every((status) => status === 401), JSON.stringify(sent));
        assert.deepEqual(machine.chat.thread(task), before.thread);
        assert.ok((machine.state()?.pendingPosts.length ?? 0) > 0, 'nothing is kept for the next start');
      }

      // The service manager starts the daemon again: the start fails as it does while nothing is
      // repaired, and says nothing in the server.
      const thread = machine.chat.thread(task);
      const again = machine.launch();
      assert.deepEqual(await again.exited(), FAILED);
      assert.deepEqual([again.stdout, again.stderr], ['', COULD_NOT_START]);
      await fake.barrier();
      assert.deepEqual(machine.chat.thread(task), thread);

      // That is repaired, and the next start connects. It answers a command typed into the thread
      // behind everything it has to say there itself: once the answer stands, the thread holds
      // all it will hold of the stop, which is the notice, once.
      repair();
      const next = await machine.start();
      machine.owner.reply(task, '!version');
      const version = await machine.until(
        () => machine.chat.thread(task).find((message) => message.text.includes(VERSION)),
        'the next daemon to answer in the thread',
      );
      const [, turn, last, answer, ...rest] = machine.chat.thread(task);
      assert.deepEqual([turn?.id, turn?.buttons], [activity.id, []], machine.report());
      assert.ok(last !== undefined && isDeepStrictEqual(contentShown(last), notice), machine.report());
      assert.deepEqual(last.notifies, THE_OWNER_ALONE);
      assert.deepEqual([answer?.id, rest], [version.id, []], machine.report());
      assert.deepEqual(machine.state()?.pendingPosts, []);

      assert.deepEqual(await machine.stop(next), STOPPED_IN_ORDER);
      assert.equal(next.stderr, '');
      assert.deepEqual(machine.chat.amiss(), []);
    });
  }
});

// ----------------------------------------------------------------------------- the program the scenarios start

describe('The program the scenarios start, behind its door for Discord', () => {
  it(
    'It refuses to start unless the REST API of Discord and the model are both on 127.0.0.1, and unless the waits it is named for the daemon are whole milliseconds under names it knows: it says which in one line, exits with the code for a command line that was not understood, and has made nothing and asked nobody.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const { fake } = machine.chat;
      const [door, api, additions, waits] = machine.entryArguments();
      const before = machine.entries();
      const needsAddresses =
        'e2e entry: needs the address of a Discord REST API and of a model, both on 127.0.0.1\n';
      const needsWaits =
        'e2e entry: the waits of the daemon are whole milliseconds under postIntervalMs, shutdownSendMs, reconnectMinMs, reconnectMaxMs, identifySpacingMs\n';
      // A name that ends in `.invalid` names no host, whoever asks for it.
      const refused: [what: string, given: string[], says: string][] = [
        ['no address', [door], needsAddresses],
        ['an address and nothing about the model', [door, api], needsAddresses],
        [
          'an address on another host',
          [door, 'http://discord.invalid:8080/api/v10', additions, waits],
          needsAddresses,
        ],
        [
          'this machine under another name',
          [door, api.replace('127.0.0.1', 'localhost'), additions, waits],
          needsAddresses,
        ],
        [
          'an address that is not plain HTTP',
          [door, api.replace('http:', 'https:'), additions, waits],
          needsAddresses,
        ],
        ['an address without a port', [door, 'http://127.0.0.1/api/v10', additions, waits], needsAddresses],
        ['what is no address', [door, 'the stand-in', additions, waits], needsAddresses],
        [
          'a model on another host',
          [door, api, JSON.stringify({ ANTHROPIC_BASE_URL: 'http://model.invalid:8080' }), waits],
          needsAddresses,
        ],
        ['waits that are no JSON', [door, api, additions, '{'], needsWaits],
        ['waits that are no object', [door, api, additions, '[10]'], needsWaits],
        [
          'a wait under a name the entry does not know',
          [door, api, additions, JSON.stringify({ postIntervalMs: 10, heartbeatMs: 10 })],
          needsWaits,
        ],
        [
          'a wait of half a millisecond',
          [door, api, additions, JSON.stringify({ postIntervalMs: 0.5 })],
          needsWaits,
        ],
        ['a wait below zero', [door, api, additions, JSON.stringify({ shutdownSendMs: -1 })], needsWaits],
      ];

      const started = refused.map(([what, given, says]) => [what, machine.launch(given), says] as const);

      for (const [what, daemon, says] of started) {
        assert.deepEqual(await daemon.exited(), NOT_UNDERSTOOD, what);
        assert.deepEqual([daemon.stdout, daemon.stderr], ['', says], what);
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
