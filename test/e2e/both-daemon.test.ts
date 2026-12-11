import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { SessionRecord } from '../../src/core/types.ts';
import { STOP_DEADLINE_MS } from '../../src/daemon.ts';
import { SHUTDOWN_SEND_MS } from '../../src/runtime.ts';
import {
  call,
  descendantsOf,
  type FakeReply,
  type FakeRouter,
  type ProcessRow,
  processTable,
  sandboxedNoOpRuns,
  say,
  skipUnless,
  uniqueSleep,
} from '../fakes/fake-anthropic.ts';
import { IDS as DISCORD, ROUTES } from '../fakes/fake-discord.ts';
import { APP_TOKEN, IDS as SLACK, BOT_TOKEN as SLACK_TOKEN } from '../fakes/fake-slack.ts';
import { installLoopbackGuard } from '../fakes/loopback-guard.ts';
import {
  Bench,
  contentOnDiscord,
  contentOnSlack,
  type Daemon,
  MACHINE_NAME,
  type Machine,
  PLANTED_KEY,
  PROCESSES_EVERY_MS,
  QUICK_TRIES,
  type ShownOnDiscord,
  type ShownOnSlack,
  said,
  shownOnDiscord,
  shownOnSlack,
  TRY_WAIT_MS,
  type Typed,
  tokenIn,
  VERSION,
  WAIT_MS,
  type Written,
} from './both-bridge.ts';

// The bridge as one process on a machine that is configured for both chat services, seen from
// outside: `test/e2e/entry.ts` runs the real daemon with the real adapters of Slack and of
// Discord, the real Claude driver and its binary, the real state file, log and health file,
// against a stand-in for each chat service and a fake model on 127.0.0.1. Nothing here may
// reach a real service, as in the other two files: in this process every connection that is
// not loopback is refused and counted; a daemon refuses the same and says so on its error
// output; and an agent gets an environment that names the fake model and no credential.
//
// What a daemon of one chat service does is held by `daemon.test.ts` and
// `discord-daemon.test.ts`. Here stands what only a machine of both shows: that the two are
// one daemon with one set of slots, that each task stays on the chat service it began on, what
// becomes of the daemon when one chat service is lost, that it tries that chat service again
// by itself and has it back without a restart once the cause is repaired, what becomes of it
// when the last one is lost, what a session start of Discord is spent on while Slack fails, and
// what a stop and a kill in the middle of a turn of each leave behind, also for a daemon that
// is started without one of the two.
//
// A scenario that waits for a try of the daemon names short waits for it (`QUICK_TRIES`), and
// then goes by nothing that depends on how long its own steps take: the tries that failed are
// counted by what a stand-in refused, when each was to come is read from the log, which keeps
// every one, and a row of `doctor` about a try to come is read while the record of the daemon
// stands still. A daemon that is named no such wait names its first try thirty seconds on, as
// in production: the scenario that looks at that waits for no try.
installLoopbackGuard();

const bench = new Bench();
after(async () => {
  try {
    await bench.assertNothingLeft();
  } finally {
    // A handle that was left open would keep this process alive for ever, and a daemon that could
    // not be ended is such a handle. Fail instead of hanging, whatever the account above said.
    // The timer itself does not keep the process alive.
    setTimeout(() => {
      console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
      process.exit(1);
    }, 5000).unref();
  }
});

/**
 * The daemon asks the system at its start whether the sandbox works, as it does in production,
 * and starts no agent where it does not: every scenario with an agent needs the OS sandbox.
 */
const needsSandbox = skipUnless(sandboxedNoOpRuns(), 'the OS sandbox');

/** A scenario with two tasks, each with a request and an answer; one that is stuck fails instead of hanging. */
const TWO_TASKS = { timeout: 150_000, skip: needsSandbox } as const;
/** A scenario in which no agent is started. */
const NO_AGENT = { timeout: 60_000 } as const;

/**
 * How long a daemon that is named no other wait lets pass before it tries a chat service again
 * that it goes on without, the first time, and how near that a time it names for a try lies.
 * The number is written out here: it is what an owner waits by.
 */
const FIRST_TRY_MS = 30_000;
const NEAR_MS = 2000;

/**
 * A scenario in which a turn of each chat service is at work when the daemon is stopped or
 * killed: it has room for a stop that takes all the time the daemon gives one.
 */
const AT_WORK = { timeout: STOP_DEADLINE_MS + 60_000, skip: needsSandbox } as const;

/** How often a scenario starts a daemon that finds nothing repaired, as an owner or a service manager does. */
const STARTS = 3;

/** The code with which a WebSocket connection ends that was not closed: its peer was gone. */
const DROPPED = 1006;

/** A workspace that is not the one the tokens of the stand-in Slack belong to. */
const OTHER_WORKSPACE = 'T0000000099';

/**
 * How a daemon ends, as the service manager sees it. The numbers are written out here: they are
 * what the world outside the bridge goes by, and must not change because a constant did.
 */
const STOPPED_IN_ORDER = { code: 0, signal: null };
const FAILED = { code: 1, signal: null };
const NOT_UNDERSTOOD = { code: 2, signal: null };

/**
 * What the state directory holds once a daemon that ran a task has stopped in order: the home of
 * its agents, its log and the state file, and neither its lock nor its health file.
 */
const AFTER_A_TASK = ['claude-home', 'logs', 'state.json'];

/** Within how long a daemon whose last connection ended for good is gone. */
const ENDS_WITHIN_MS = 10_000;

/** Everything the bridge says on each chat service: the builders of the chat profile of that one. */
const onSlack = createRenderer(slackProfile);
const onDiscord = createRenderer(discordProfile);

/** The word that the bridge is up, as each chat service shows it once its adapter has sent it. */
const UP_ON_SLACK = shownOnSlack(
  onSlack.withMention(onSlack.notices.started(MACHINE_NAME, VERSION), SLACK.owner),
);
const UP_ON_DISCORD = shownOnDiscord(
  onDiscord.withMention(onDiscord.notices.started(MACHINE_NAME, VERSION), DISCORD.owner),
);

/** What the connection of Discord says when the gateway closes over a token Discord takes no longer. */
const TOKEN_ENDED =
  'Discord refused the bot token (close code 4004): give the bridge a valid token of the bot and start it again';

/** The one line a daemon that could not start prints. */
const COULD_NOT_START = 'the bridge could not start; its log has the reason\n';

/**
 * What the row of `doctor` about the daemon says of chat services that are not connected, and
 * of one that failed and that the daemon tries again by itself.
 */
const NOT_ALL = '데몬과 연결되지 않은 채팅 서비스가 있습니다.';
const TRIES_AGAIN =
  '실패한 채팅 서비스는 데몬이 스스로 다시 연결을 시도합니다. 원인과 다음 시도 시각은 그 채팅 서비스의 연결 항목을 확인해 주세요.';

/** How the hint of the row about one connection ends where the daemon tries again: with the time of the next try. */
const NEXT_TRY =
  /데몬이 스스로 다시 연결을 시도합니다\. 다음 시도는 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}입니다\.$/;

/** How that hint ends where a try was under way when the daemon wrote its record: with no time. */
const TRYING_NOW = '데몬이 지금 다시 연결을 시도하고 있으니, 잠시 뒤 다시 실행해 주세요.';

/** What the connection of Slack says when Slack refuses the app-level token as the connection is made again. */
const APP_TOKEN_ENDED =
  'Slack refused the app-level token when the connection was made again (invalid_auth): give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again';

/** A token Discord makes when it resets the one of a machine, as its owner writes it into `discord.env`. Assembled at run time. */
const REPAIRED_TOKEN = ['the', 'token', 'made', 'by', 'a', 'reset', '0789'].join('.');

// ----------------------------------------------------------------------------- helpers

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Whether a message of either chat service shows a button at this moment. */
const offers =
  (actionId: string) =>
  (message: { buttons: { actionId: string }[] }): boolean =>
    message.buttons.some((button) => button.actionId === actionId);

/** The card of a thread on Slack that asks the owner to decide, once there is one. */
function cardOnSlack(machine: Machine, task: Typed): Promise<ShownOnSlack> {
  return machine.until(
    () => machine.slack.thread(task).find(offers(ACTIONS.approve)),
    'the card of the request on Slack',
  );
}

/** The card of a thread on Discord that asks the owner to decide, once there is one. */
function cardOnDiscord(machine: Machine, task: Written): Promise<ShownOnDiscord> {
  return machine.until(
    () => machine.discord.thread(task).find(offers(ACTIONS.approve)),
    'the card of the request on Discord',
  );
}

/** The answer of the agent in a thread on Slack, which is its one Markdown message, once it is there. */
function answerOnSlack(machine: Machine, task: Typed): Promise<ShownOnSlack> {
  return machine.until(
    () => machine.slack.thread(task).find((message) => message.markdown),
    'the answer on Slack',
  );
}

/** The message of a thread on Discord that shows a text, once there is one. */
function sayingOnDiscord(machine: Machine, task: Written, text: string): Promise<ShownOnDiscord> {
  return machine.until(
    () => machine.discord.thread(task).find((message) => message.text === text),
    'the answer on Discord',
  );
}

/**
 * Whether a session is at rest between two turns: no turn is open, and its agent waits for the
 * next message or was closed, which the runner does to give its slot to a task that waits.
 */
function atRest(record: SessionRecord | undefined): boolean {
  return (record?.phase === 'idle' || record?.phase === 'dormant') && record.turnOpen === undefined;
}

/** The agents of a daemon: the processes right below it that lead a process group of their own. */
function agentsOf(daemon: Daemon): ProcessRow[] {
  return daemon.descendants().filter((row) => row.ppid === daemon.pid && row.pgid === row.pid);
}

/** Everything the bot asked of Slack so far, as one text: what it posted, replaced and reacted to. */
function everythingOnSlack(machine: Machine): string {
  return JSON.stringify(machine.slack.fake.requests.map((request) => request.params));
}

/** The lines of the log about a chat service that the bridge goes on without, or lost, each with its fields. */
function linesAbout(
  machine: Machine,
  what: RegExp,
): [msg: string, fields: Record<string, unknown> | undefined][] {
  return machine
    .log()
    .filter((line) => what.test(line.msg))
    .map((line) => [line.msg, line.fields]);
}

/**
 * How long after a record of the health file was written the daemon tries a chat service again,
 * as the record says it; NaN where it names no try of that chat service.
 */
function triedAfter(
  record: { updatedAt: string; services?: Record<string, { retryAt?: string }> },
  chat: string,
): number {
  return Date.parse(record.services?.[chat]?.retryAt ?? '') - Date.parse(record.updatedAt);
}

/** The lines of the log about a chat service the daemon goes on without and tries again, in order. */
function triesInLog(machine: Machine): string[] {
  return machine
    .log()
    .map((line) => line.msg)
    .filter((msg) => /will be tried again$|will not be tried again$|could not come back|is back$/.test(msg));
}

/**
 * What the log holds about a chat service that was tried again until it was back, where so many
 * tries failed before the one that worked.
 */
function triedUntilBack(chat: 'slack' | 'discord', failed: number): string[] {
  return [
    `${chat} will be tried again`,
    ...Array.from({ length: failed }, () => [
      `${chat} could not come back; the bridge goes on without it`,
      `${chat} will be tried again`,
    ]).flat(),
    `${chat} is back`,
  ];
}

/**
 * Whether a wait the daemon wrote down is the wait of the rule. The daemon reads its clock for
 * the time of a try and again for the line that names it, a moment apart: what it wrote is no
 * longer than the wait, and nearer to it than to the wait half as long, which is the one before.
 */
function isWait(written: number, wait: number): boolean {
  return written <= wait && written > wait * 0.6;
}

/**
 * Holds the daemon of a machine to the times of its tries, as its log has them, try by try:
 * the daemon named each try the wait of the rule ahead (the first wait, then twice the wait
 * before, the longest at the most), and made no try before the time it had named for it. The
 * log keeps every line, so this is so whenever it is read.
 */
function assertTriesOnTime(
  machine: Machine,
  chat: 'slack' | 'discord',
  waits: { tryFirstMs: number; tryLongestMs: number },
): void {
  const lines = machine
    .log()
    .filter((line) =>
      new RegExp(`^${chat} (will be tried again|could not come back|is back)`).test(line.msg),
    );
  /** The time the daemon named last for a try, and how many tries have failed since the chat service took events. */
  let named: number | undefined;
  let failures = 0;
  for (const line of lines) {
    const written = Date.parse(line.t);
    if (!line.msg.endsWith('will be tried again')) {
      assert.ok(
        named !== undefined && written >= named,
        `${line.msg} at ${line.t}, before the time the daemon had named for that try`,
      );
      named = undefined;
      if (line.msg.endsWith('is back')) failures = 0;
      continue;
    }
    const wait = Math.min(waits.tryLongestMs, waits.tryFirstMs * 2 ** failures);
    named = Date.parse(String(line.fields?.at));
    const ahead = named - written;
    assert.ok(
      isWait(ahead, wait),
      `try ${failures + 1} of ${chat} was named ${ahead} ms ahead, and the wait of the rule is ${wait} ms`,
    );
    failures += 1;
  }
}

/**
 * What a look at the daemon gives while its record names a try of a chat service that is still
 * to come. The daemon writes its record again when a try begins and when one has failed, so a
 * look that the record changed under is taken again: what is returned was seen of one record.
 */
async function whileATryIsToCome<T>(
  machine: Machine,
  chat: 'slack' | 'discord',
  look: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const before = await machine.until(() => {
      const record = machine.health();
      return record !== undefined && triedAfter(record, chat) > 0 ? record : undefined;
    }, `the record of the daemon to name a try of ${chat} that is to come`);
    const seen = await look();
    const after = machine.health();
    const same =
      after?.updatedAt === before.updatedAt &&
      after.services?.[chat]?.retryAt === before.services?.[chat]?.retryAt;
    if (same) return seen;
    assert.ok(Date.now() < deadline, `the record of the daemon never stood still\n${machine.report()}`);
  }
}

/** The rows of `processes` that are in the process table now, each as a process id and a command. */
function stillRunning(processes: readonly ProcessRow[]): string[] {
  const table = processTable();
  return processes
    .filter((old) => table.some((row) => row.pid === old.pid && row.command === old.command))
    .map((row) => `${row.pid} ${row.command.slice(0, 80)}`);
}

/** What a session holds once nothing of it runs any more: its agent is closed, no turn is open, and it names no process group. */
function settled(record: SessionRecord | undefined): unknown {
  return { phase: record?.phase, groups: record?.processGroups, turnOpen: record?.turnOpen };
}
const SETTLED = { phase: 'dormant', groups: [], turnOpen: undefined };

/** The limits of a machine on which a turn of each chat service runs at the same time. */
const TWO_SLOTS = { limits: { maxRunningTurns: 2 } } as const;

/** A daemon with a turn of each chat service at work, each on a command that runs until somebody ends it. */
type BothAtWork = {
  daemon: Daemon;
  taskOnSlack: Typed;
  taskOnDiscord: Written;
  /** The session of each task, as the state file has it while the command of its turn runs. */
  cutOnSlack: SessionRecord;
  cutOnDiscord: SessionRecord;
  /** The agents of both tasks and everything that runs below them. */
  started: ProcessRow[];
};

/**
 * Start a daemon on a machine of two slots, and a task of the owner on each chat service, in
 * automatic mode, whose agent runs a command that outlives the scenario unless somebody ends
 * it. Resolves once both commands run below an agent of their own, each session names the
 * process group of its command and the message of its turn, and each thread shows that message.
 * @param jobs The line each task begins with.
 * @param otherwise What the model answers to a request this returns something for, in place of
 *   the command of a task.
 */
async function bothAtWork(
  machine: Machine,
  jobs: { onSlack: string; onDiscord: string },
  otherwise: FakeRouter = () => undefined,
): Promise<BothAtWork> {
  machine.writeConfig({ more: TWO_SLOTS });
  const napOnSlack = uniqueSleep('60.7');
  const napOnDiscord = uniqueSleep('60.8');
  const longOnSlack = call('Bash', { command: napOnSlack.command, description: 'a long job' });
  const longOnDiscord = call('Bash', { command: napOnDiscord.command, description: 'a long job' });
  machine.script(async (view) => {
    const other = await otherwise(view);
    if (other !== undefined) return other;
    if (view.has(jobs.onSlack)) return longOnSlack;
    return view.has(jobs.onDiscord) ? longOnDiscord : undefined;
  });
  const daemon = await machine.start();

  // In automatic mode a command inside the sandbox runs without a question.
  const taskOnSlack = await machine.onSlack.owner.dm(`auto: ${jobs.onSlack}`);
  const taskOnDiscord = machine.onDiscord.owner.write(`auto: ${jobs.onDiscord}`);
  const [sleepingOnSlack, sleepingOnDiscord] = await machine.until(
    () => {
      const below = daemon.descendants();
      const onSlack = below.find((row) => row.command === napOnSlack.command);
      const onDiscord = below.find((row) => row.command === napOnDiscord.command);
      return onSlack !== undefined && onDiscord !== undefined ? ([onSlack, onDiscord] as const) : undefined;
    },
    'the command of each task to run',
    PROCESSES_EVERY_MS,
  );
  await machine.until(
    () => machine.slack.thread(taskOnSlack).some(offers(ACTIONS.stop)),
    'the message of the turn on Slack',
  );
  await machine.until(
    () => machine.discord.thread(taskOnDiscord).some(offers(ACTIONS.stop)),
    'the message of the turn on Discord',
  );
  const [cutOnSlack, cutOnDiscord] = await machine.until(() => {
    const ofSlack = machine.sessionIn(SLACK.dm);
    const ofDiscord = machine.sessionIn(DISCORD.channel);
    const known =
      ofSlack?.processGroups.includes(sleepingOnSlack.pgid) === true &&
      ofDiscord?.processGroups.includes(sleepingOnDiscord.pgid) === true &&
      ofSlack.activityTs !== undefined &&
      ofDiscord.activityTs !== undefined;
    return known ? ([ofSlack, ofDiscord] as const) : undefined;
  }, 'each record to name the group of its command and the message of its turn');

  const below = daemon.descendants();
  const agents = agentsOf(daemon);
  assert.equal(agents.length, 2, 'an agent of each task runs below the daemon');
  const started = agents.flatMap((agent) => [agent, ...descendantsOf(agent.pid, below)]);
  for (const sleeping of [sleepingOnSlack, sleepingOnDiscord]) {
    assert.ok(
      started.some((row) => row.pid === sleeping.pid),
      'each command runs below an agent',
    );
  }
  return { daemon, taskOnSlack, taskOnDiscord, cutOnSlack, cutOnDiscord, started };
}

// ----------------------------------------------------------------------------- both at work

describe('The daemon on a machine of both chat services', () => {
  it(
    'Both chat services connect, and the health file says that the daemon is connected only once both are; the owner is told that the bridge is up where the bridge knows a place for that; a stranger on either is ignored; with one slot for the machine a task of each runs one after the other, each asks its owner on its own chat service in the markup of that one, is answered there by an agent that was told how that chat service shows its text, and nothing of one task is said in the other chat service; a daemon that is started again says on the other chat service too that the bridge is up, and leaves nothing behind when it is stopped.',
    TWO_TASKS,
    async (t) => {
      const promptOnSlack = 'Please write the notes of this project, owl-9101.';
      const promptOnDiscord = 'Please write the list of this project, heron-9102.';
      const doneOnSlack = 'The notes are written, wren-9103.';
      const doneOnDiscord = 'The list is written, crane-9104.';
      const machine = await bench.machine(t);
      // One turn at a time on the whole machine, whichever chat service it began on.
      machine.writeConfig({ more: { limits: { maxRunningTurns: 1 } } });
      const notes = join(machine.project, 'notes.txt');
      const list = join(machine.project, 'list.txt');
      const writeNotes = call('Write', { file_path: notes, content: 'said on one\n' });
      const writeList = call('Write', { file_path: list, content: 'said on the other\n' });
      machine.script((view) => {
        if (view.has(promptOnSlack)) return view.resultOf(writeNotes) ? say(doneOnSlack) : writeNotes;
        if (view.has(promptOnDiscord)) return view.resultOf(writeList) ? say(doneOnDiscord) : writeList;
        return undefined;
      });

      const daemon = await machine.start();

      // One record for the machine, with what is said of each chat service behind what the two come to.
      const health = machine.health();
      assert.deepEqual(
        { pid: health?.pid, version: health?.version, state: health?.state, services: health?.services },
        {
          pid: daemon.pid,
          version: VERSION,
          state: 'connected',
          services: { slack: { state: 'connected' }, discord: { state: 'connected' } },
        },
      );
      assert.deepEqual(Object.keys(health ?? {}).at(-1), 'services');
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail],
        ['ok', `Slack과 Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`],
      );
      // The owner is told at the top of the machine channel of Discord, from the first start on.
      // On Slack the bridge has not heard from its owner, and says nothing.
      const word = await machine.until(
        () => machine.discord.top()[0],
        'the word on Discord that the bridge is up',
      );
      assert.deepEqual(contentOnDiscord(word), UP_ON_DISCORD);
      assert.deepEqual(machine.slack.messages(), []);

      // Somebody who is not the owner writes on each chat service: nothing comes of it.
      await machine.onSlack.stranger.dm(`${promptOnSlack} Says a stranger.`);
      machine.onDiscord.stranger.write(`${promptOnDiscord} Says a stranger.`);
      const refusals = await machine.until(() => {
        const lines = linesAbout(machine, /^bridge: an event was refused$/);
        return lines.length >= 2 ? lines : undefined;
      }, 'both strangers to be refused');
      assert.deepEqual(refusals.map(([, fields]) => [fields?.service, fields?.reason]).sort(), [
        ['discord', 'not_owner'],
        ['slack', 'not_owner'],
      ]);
      assert.equal(machine.state()?.sessions.length ?? 0, 0, 'no task was started');
      assert.equal(machine.model.modelRequests().length, 0, 'and no agent asked the model');

      // The owner starts a task on Slack, which comes to its request and waits there.
      const taskOnSlack = await machine.onSlack.owner.dm(promptOnSlack);
      const askedOnSlack = await cardOnSlack(machine, taskOnSlack);
      assert.deepEqual(
        askedOnSlack.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, ACTIONS.approveAndAuto],
      );
      assert.ok(askedOnSlack.sections.includes(`<@${SLACK.owner}>`), 'the card mentions the owner of Slack');
      assert.ok(askedOnSlack.code.includes(notes), 'the card shows the file');

      // The task the owner starts on Discord meanwhile finds the one slot of the machine taken:
      // it waits in its own thread, and its agent has asked the model nothing.
      const taskOnDiscord = machine.onDiscord.owner.write(promptOnDiscord);
      await machine.until(
        () => machine.sessionIn(DISCORD.channel)?.phase === 'queued',
        'the task on Discord to wait for the slot',
      );
      assert.equal(machine.sessionIn(SLACK.dm)?.phase, 'waiting_approval');
      assert.equal(
        machine.model.modelRequests().some((request) => request.view?.has(promptOnDiscord)),
        false,
        'the task that waits has not asked the model',
      );
      assert.equal(agentsOf(daemon).length, 1, 'one agent runs on the machine');

      await machine.onSlack.owner.click(askedOnSlack, ACTIONS.approve);

      // The task on Slack is answered in its thread, in the markup of Slack.
      const answeredOnSlack = await answerOnSlack(machine, taskOnSlack);
      assert.equal(answeredOnSlack.text, doneOnSlack);
      assert.equal(readFileSync(notes, 'utf8'), 'said on one\n');

      // The slot is free: the task on Discord runs, asks its owner in its thread on Discord, in
      // the markup of Discord and with the buttons a card has there, and is answered there.
      const askedOnDiscord = await cardOnDiscord(machine, taskOnDiscord);
      assert.deepEqual(
        askedOnDiscord.buttons.map((button) => button.actionId),
        [ACTIONS.approve, ACTIONS.deny, QUESTION_ACTIONS.askApproveAndAuto],
      );
      assert.ok(
        askedOnDiscord.text.split('\n').includes(`<@${DISCORD.owner}>`),
        'the card mentions the owner of Discord',
      );
      assert.deepEqual(askedOnDiscord.notifies, { users: [DISCORD.owner], roles: [], everyone: false });
      assert.ok(askedOnDiscord.text.includes(list), 'the card shows the file');
      assert.equal(existsSync(list), false, 'nothing is written before the owner has decided');
      await machine.onDiscord.owner.click(askedOnDiscord, ACTIONS.approve);
      await sayingOnDiscord(machine, taskOnDiscord, doneOnDiscord);
      assert.equal(readFileSync(list, 'utf8'), 'said on the other\n');

      // Each agent was told how the chat service of its task shows its text.
      const toldOf = (prompt: string): string =>
        machine.model.modelRequests().find((request) => request.view?.has(prompt))?.view?.system ?? '';
      assert.ok(toldOf(promptOnSlack).includes(slackProfile.formattingRule), 'the rule of Slack');
      assert.ok(toldOf(promptOnDiscord).includes(discordProfile.formattingRule), 'the rule of Discord');
      assert.equal(toldOf(promptOnSlack).includes(discordProfile.formattingRule), false);
      assert.equal(toldOf(promptOnDiscord).includes(slackProfile.formattingRule), false);

      // Each task lives where it began, and nothing of it was said in the other chat service.
      await machine.until(
        () => atRest(machine.sessionIn(SLACK.dm)) && atRest(machine.sessionIn(DISCORD.channel)),
        'both sessions to come to rest',
      );
      assert.deepEqual(machine.sessionIn(SLACK.dm)?.thread, { channel: SLACK.dm, threadTs: taskOnSlack.ts });
      assert.deepEqual(machine.sessionIn(DISCORD.channel)?.thread, {
        channel: DISCORD.channel,
        threadTs: taskOnDiscord.id,
      });
      await machine.slack.fake.barrier();
      await machine.discord.fake.barrier();
      const slackHeard = everythingOnSlack(machine);
      const discordHeard = machine.discord.fake.transcript();
      for (const ofDiscord of ['heron-9102', 'crane-9104', DISCORD.channel, taskOnDiscord.id, list]) {
        assert.equal(slackHeard.includes(ofDiscord), false, `Slack was told ${ofDiscord}`);
      }
      for (const ofSlack of ['owl-9101', 'wren-9103', SLACK.dm, taskOnSlack.ts, notes]) {
        assert.equal(discordHeard.includes(ofSlack), false, `Discord was told ${ofSlack}`);
      }
      assert.deepEqual(
        [...new Set(machine.slack.messages().map((message) => message.channel))],
        [SLACK.dm],
        'everything on Slack stands in the conversation of the owner',
      );
      machine.model.assertReceivedModelRequest();

      // The log holds no secret of either chat service, and nothing of either conversation.
      const log = machine.logText();
      for (const [what, text] of [
        ['the bot token of Slack', SLACK_TOKEN],
        ['the app token of Slack', APP_TOKEN],
        ['the key of agent.env', PLANTED_KEY],
        ['a word of the task on Slack', 'owl-9101'],
        ['a word of the task on Discord', 'heron-9102'],
      ] as const) {
        assert.equal(log.includes(text), false, `the log holds ${what}`);
      }
      assert.deepEqual(tokenIn(log), [], 'the log holds the token of Discord');

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.stateEntries(), AFTER_A_TASK);
      assert.equal(await machine.slack.fake.waitForNoConnections(WAIT_MS), true);
      assert.equal(await machine.discord.fake.waitForNoConnections(WAIT_MS), true);

      // Started again, the daemon knows the conversation of the owner on Slack, and tells the
      // owner there that the bridge is up. On Discord it said so less than ten minutes ago.
      const again = await machine.start();
      const wordOnSlack = await machine.until(
        () => machine.slack.messages().find((message) => message.threadTs === undefined),
        'the word on Slack that the bridge is up',
      );
      assert.ok(isDeepStrictEqual(contentOnSlack(wordOnSlack), UP_ON_SLACK), machine.report());
      assert.equal(wordOnSlack.channel, SLACK.dm);
      await machine.discord.fake.barrier();
      assert.deepEqual(
        machine.discord.top().map((message) => message.id),
        [word.id],
        'Discord is told once in ten minutes',
      );

      assert.deepEqual(await machine.stop(again), STOPPED_IN_ORDER);
      assert.equal(again.stderr, '');
      assert.deepEqual(machine.stateEntries(), AFTER_A_TASK);
      assert.deepEqual(machine.discord.amiss(), []);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- one is lost

describe('The daemon on a machine of both chat services when one of them is lost', () => {
  it(
    'When Discord no longer takes the token of its bot while a task of Slack waits for its owner and a task of Discord runs, the daemon goes on with Slack: the health file names Discord as failed with the reason and with when the daemon tries it again, thirty seconds on for a daemon that is named no other wait, and the whole as not connected, doctor says so and names the time of that try, the task of Discord is stopped and its agent is gone, what it had to say stays in the state file, Slack hears nothing of it, the owner approves on Slack and is answered there, and Discord is asked for nothing but what the stopped task has to say and is spent no session start; told to stop while a try is still to come, the daemon ends in order, without sitting out the time it gives what is still to be sent for what Discord will not take and without waiting for the try, and leaves no health file.',
    TWO_TASKS,
    async (t) => {
      const promptOnSlack = 'Please write the notes of this project, finch-9201.';
      const promptOnDiscord = 'Please think about this project for a long time, lark-9202.';
      const doneOnSlack = 'The notes are written, swan-9203.';
      // A stop of this daemon gives what is still to be sent the time production gives it.
      const machine = await bench.machine(t, { waits: { shutdownSendMs: SHUTDOWN_SEND_MS } });
      machine.writeConfig({ more: { limits: { maxRunningTurns: 2 } } });
      const { fake } = machine.discord;
      const notes = join(machine.project, 'notes.txt');
      const writeNotes = call('Write', { file_path: notes, content: 'kept\n' });
      // The model takes its time over the task of Discord: that turn runs until somebody ends it.
      const thinking = deferred<FakeReply>();
      t.after(() => thinking.resolve(say('too late')));
      machine.script((view) => {
        if (view.has(promptOnSlack)) return view.resultOf(writeNotes) ? say(doneOnSlack) : writeNotes;
        return view.has(promptOnDiscord) ? thinking.promise : undefined;
      });
      const daemon = await machine.start();

      const taskOnSlack = await machine.onSlack.owner.dm(promptOnSlack);
      const asked = await cardOnSlack(machine, taskOnSlack);
      const taskOnDiscord = machine.onDiscord.owner.write(promptOnDiscord);
      await machine.until(
        () => machine.model.modelRequests().some((request) => request.view?.has(promptOnDiscord)),
        'the task on Discord to ask the model',
      );
      await machine.until(
        () => machine.discord.thread(taskOnDiscord).length >= 2,
        'its thread to show the turn',
      );
      assert.equal(agentsOf(daemon).length, 2, 'an agent of each task runs');
      await machine.slack.fake.barrier();
      const saidOnSlack = machine.slack.fake.requests.length;
      await fake.barrier();
      const askedOfDiscord = fake.requests.length;
      const stoodOnDiscord = machine.discord.messages();

      // As after a reset of the token: Discord takes another one, and closes the gateway for good.
      fake.botToken = 'the token Discord made when it reset the one of this machine';
      fake.closeConnection(4004);

      const ended = await machine.says(
        daemon,
        'disconnected {slack: connected, discord: failed (ended: token_refused)}',
      );
      assert.equal(daemon.exit, undefined, 'the daemon goes on');
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // The file says of Discord that it failed, why, and when the daemon tries it again.
      const { retryAt: firstTry, ...ofDiscord } = ended.services?.discord ?? {};
      assert.deepEqual(ofDiscord, { state: 'failed', why: { kind: 'ended', reason: 'token_refused' } });
      assert.ok(
        Math.abs(triedAfter(ended, 'discord') - FIRST_TRY_MS) < NEAR_MS,
        `the first try comes ${triedAfter(ended, 'discord')} ms after the end`,
      );
      assert.deepEqual(linesAbout(machine, /connection ended for good$/), [
        ['discord connection ended for good', { reason: 'token_refused', message: TOKEN_ENDED }],
      ]);
      const row = await machine.doctorOnDaemon();
      assert.deepEqual(
        [row.status, row.detail, row.hint],
        ['warn', `${NOT_ALL} Discord: 실패 (token_refused).`, TRIES_AGAIN],
      );
      const ofIt = await machine.doctorOnDaemon('health.discord');
      assert.deepEqual(
        [ofIt.status, ofIt.detail],
        ['warn', 'Discord가 봇 토큰을 거부해 데몬이 Discord 없이 돌고 있습니다.'],
      );
      assert.match(ofIt.hint ?? '', NEXT_TRY);
      const ofSlack = await machine.doctorOnDaemon('health.slack');
      assert.deepEqual([ofSlack.status, ofSlack.detail], ['ok', 'Slack에 연결되어 있습니다.']);

      // The task of Discord is stopped as a stop of the daemon stops one: its agent is gone, its
      // session is at rest, and what it has to say in its thread waits in the state file.
      await machine.until(
        () => agentsOf(daemon).length === 1,
        'the agent of the task on Discord to be gone',
        PROCESSES_EVERY_MS,
      );
      const stopped = await machine.until(() => {
        const record = machine.sessionIn(DISCORD.channel);
        return atRest(record) ? record : undefined;
      }, 'the session on Discord to come to rest');
      assert.equal(stopped.phase, 'dormant', 'its agent is closed, as a stop of the daemon closes one');
      const waiting = (): unknown[] =>
        (machine.state()?.pendingPosts ?? []).filter((post) =>
          JSON.stringify(post).includes(DISCORD.channel),
        );
      await machine.until(() => waiting().length > 0, 'what the task has to say to wait in the state file');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord is closed');

      // Slack heard nothing of it. Its task waits as before, is approved, and is answered there.
      await machine.slack.fake.barrier();
      assert.equal(machine.slack.fake.requests.length, saidOnSlack, 'Slack was told nothing meanwhile');
      assert.equal(machine.sessionIn(SLACK.dm)?.phase, 'waiting_approval');
      await machine.onSlack.owner.click(asked, ACTIONS.approve);
      const answer = await answerOnSlack(machine, taskOnSlack);
      assert.equal(answer.text, doneOnSlack);
      assert.equal(readFileSync(notes, 'utf8'), 'kept\n');
      assert.equal(
        everythingOnSlack(machine).includes('lark-9202'),
        false,
        'Slack was told of the other task',
      );
      assert.equal(fake.transcript().includes('finch-9201'), false, 'Discord was told of the task of Slack');
      assert.equal(daemon.exit, undefined, 'the daemon still runs');

      // The try the daemon named is still to come: the log told of it once, at the time the file
      // names. All the daemon asked of Discord since the end is what the stopped task has to
      // say, with the token Discord takes no longer (and, where this scenario took longer than
      // the thirty seconds to the try, who the bot is): no session was started and no connection
      // made. What a try does when its time has come is held by the scenario about coming back.
      await fake.barrier();
      assert.deepEqual([fake.connections.length, fake.identifies.length, fake.resumes.length], [1, 1, 0]);
      for (const request of fake.requests.slice(askedOfDiscord)) {
        assert.ok(
          request.route === ROUTES.currentUser ||
            request.route === ROUTES.createMessage ||
            request.route === ROUTES.editMessage,
          `the daemon asked Discord ${request.route}`,
        );
        assert.equal(request.responded, 401, 'Discord took something of a token it had reset');
      }
      const told = machine.log().find((line) => line.msg === 'discord will be tried again');
      assert.equal(triesInLog(machine)[0], 'discord will be tried again');
      assert.equal(told?.fields?.at, firstTry, 'the log names the time of the try that the file names');
      assert.deepEqual(machine.discord.messages(), stoodOnDiscord, 'Discord shows what it showed');
      assert.equal(daemon.exit, undefined, 'the daemon still runs');

      // What waits for Discord cannot leave: Discord refuses the app. The stop does not wait for
      // it, and not for the try that was to come.
      const stopBegan = Date.now();
      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      const stopTook = Date.now() - stopBegan;
      assert.ok(stopTook < SHUTDOWN_SEND_MS / 2, `the stop took ${stopTook} ms`);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      // It stopped in order: its health file is gone, and what waits for Discord is kept.
      assert.deepEqual(machine.stateEntries(), AFTER_A_TASK);
      assert.ok(waiting().length > 0, 'what was to be said on Discord is still in the state file');
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of Discord');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'When the last chat service is lost, the daemon ends with the failure status: with Slack set aside at the start, whose tokens belong to another workspace than the configuration names, the daemon runs with Discord alone and says so; when Discord then closes the gateway for good it prints the one sentence about that, exits with 1 and leaves its health file, which says that both failed and why the last one did; started again while nothing is repaired, it cannot start, says so and spends no session start.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.discord;
      machine.writeConfig({ workspace: OTHER_WORKSPACE });

      const daemon = machine.launch();
      const without = await machine.says(daemon, 'disconnected {slack: failed, discord: connected}');
      // A daemon that is named no other wait tries Slack again thirty seconds on, as in production.
      assert.ok(
        Math.abs(triedAfter(without, 'slack') - FIRST_TRY_MS) < NEAR_MS,
        `the first try comes ${triedAfter(without, 'slack')} ms after the start that failed`,
      );

      assert.deepEqual(linesAbout(machine, /could not start/), [
        [
          'slack could not start; the bridge goes on without it',
          {
            error: 'Error',
            message: 'the Slack tokens belong to another workspace than the configuration names',
          },
        ],
      ]);
      assert.equal(
        await machine.slack.fake.waitForNoConnections(WAIT_MS),
        true,
        'the connection to Slack is closed',
      );
      assert.deepEqual(machine.slack.said(), [], 'nothing was said with the tokens of Slack');
      const aside = await machine.doctorOnDaemon();
      assert.deepEqual(
        [aside.status, aside.detail, aside.hint],
        ['warn', `${NOT_ALL} Slack: 실패.`, TRIES_AGAIN],
      );
      await machine.until(() => machine.discord.top()[0], 'the word on Discord that the bridge is up');
      assert.equal(daemon.exit, undefined, 'the daemon runs with the chat service that is left');
      await fake.barrier();
      const identifies = fake.identifies.length;

      fake.botToken = 'the token Discord made when it reset the one of this machine';
      fake.closeConnection(4004);

      assert.deepEqual(await daemon.exited(ENDS_WITHIN_MS), FAILED);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', `${TOKEN_ENDED}\n`]);
      const failed = machine.health();
      assert.equal(failed?.pid, daemon.pid);
      assert.equal(
        said(failed),
        'failed (ended: token_refused) {slack: failed, discord: failed (ended: token_refused)}',
      );
      assert.equal(existsSync(machine.files.lock), false);
      assert.deepEqual(machine.stateEntries(), ['health.json', 'logs', 'state.json']);
      assert.deepEqual(
        machine
          .log()
          .map((line) => line.msg)
          .filter((msg) => /^the bridge |connection ended/.test(msg)),
        [
          'the bridge is ready',
          'discord connection ended for good',
          'the bridge is stopping',
          'the bridge has stopped',
        ],
      );
      // No service manager is asked here, so the row warns where it fails beside a service that runs.
      const lost = await machine.doctorOnDaemon();
      assert.deepEqual([lost.status, lost.detail], ['warn', 'Discord가 봇 토큰을 거부해 데몬이 멈췄습니다.']);

      // A service manager starts the daemon again. Neither chat service can start: the daemon
      // says that it could not start, and no session start of Discord is spent on it.
      const again = machine.launch();
      assert.deepEqual(await again.exited(), FAILED);
      assert.deepEqual([again.stdout, again.stderr], ['', COULD_NOT_START]);
      const still = machine.health();
      assert.deepEqual(
        [still?.pid, still?.state, still?.services?.slack?.state, still?.services?.discord],
        [
          again.pid,
          'failed',
          'failed',
          {
            state: 'failed',
            why: {
              kind: 'refused',
              reason: 'token_refused',
              sentence:
                'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
            },
          },
        ],
      );
      assert.equal(fake.identifies.length, identifies, 'no session start was spent');
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of Discord');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- coming back

describe('The daemon on a machine of both chat services when a chat service that was lost comes back', () => {
  it(
    'After Discord took its token no longer, the daemon has Discord back by itself, without a restart, through a try that fails and a try that works: the try it makes after the wait it was named reads discord.env, asks who the bot is and is refused, starts no session and makes no connection, the health file says why that try failed, and the daemon names the next try twice that wait on; once its owner has written the new token into discord.env, the next try reads the file again, passes the questions of a start and identifies once; no try is made before the time the daemon named for it, and each try that failed is one question Discord refused; the health file says that the daemon is connected, the log says that Discord is back and holds nothing of the new token, the owner is obeyed on Discord again, and what the task that was stopped still has to say there is kept; Slack was never touched, and the daemon is the process it was.',
    TWO_TASKS,
    async (t) => {
      const promptOnDiscord = 'Please think about this project for a long time, plover-9501.';
      // The daemon of this machine tries again after half a second, where production waits
      // thirty. So the try that works identifies sooner after the Identify of the start than
      // Discord takes a second one, which the thirty seconds keep a daemon from: the stand-in
      // takes an Identify at once, and the scenario holds the daemon to how many it sends.
      const machine = await bench.machine(t, { waits: QUICK_TRIES, discord: { identifyWindowMs: 0 } });
      const { fake } = machine.discord;
      const sessionStarts = fake.sessionStartLimit.remaining;
      // The model takes its time over the task of Discord: that turn runs until somebody ends it.
      const thinking = deferred<FakeReply>();
      t.after(() => thinking.resolve(say('too late')));
      machine.script((view) => (view.has(promptOnDiscord) ? thinking.promise : undefined));
      const daemon = await machine.start();
      const taskOnDiscord = machine.onDiscord.owner.write(promptOnDiscord);
      await machine.until(
        () => machine.model.modelRequests().some((request) => request.view?.has(promptOnDiscord)),
        'the task on Discord to ask the model',
      );
      await machine.until(
        () => machine.discord.thread(taskOnDiscord).length >= 2,
        'its thread to show the turn',
      );
      await machine.slack.fake.barrier();
      const connectionsOfSlack = machine.slack.fake.connections.length;
      await fake.barrier();
      const askedOfDiscord = fake.requests.length;
      /** The questions of tries that Discord refused since: who the bot is, asked with a token it takes no longer. */
      const refusedTries = (): number =>
        fake.requests
          .slice(askedOfDiscord)
          .filter((request) => request.route === ROUTES.currentUser && request.responded === 401).length;

      // Discord resets the token, and closes the gateway for good.
      fake.botToken = REPAIRED_TOKEN;
      fake.closeConnection(4004);

      // The daemon tries Discord again by itself. discord.env holds the token Discord takes no
      // longer: the try asks who the bot is, is refused, and goes no further. The file says why
      // that try failed, and names the next one.
      const refused = await machine.says(
        daemon,
        'disconnected {slack: connected, discord: failed (refused: token_refused)}',
        TRY_WAIT_MS,
      );
      assert.equal(daemon.exit, undefined, 'the daemon goes on');
      assert.deepEqual(linesAbout(machine, /connection ended for good$/), [
        ['discord connection ended for good', { reason: 'token_refused', message: TOKEN_ENDED }],
      ]);
      // What the file and doctor say of the try that failed while the next one is to come, of
      // one record of the daemon: why it failed, and the time of the next try, which is a time
      // the log told of.
      const toCome = await whileATryIsToCome(machine, 'discord', async () => ({
        record: machine.health(),
        ofDiscord: await machine.doctorOnDaemon('health.discord'),
      }));
      assert.equal(said(toCome.record), said(refused));
      const nextTry = toCome.record?.services?.discord?.retryAt;
      assert.ok(
        machine
          .log()
          .some((line) => line.msg === 'discord will be tried again' && line.fields?.at === nextTry),
        'the file names the time of a try that the log told of',
      );
      assert.deepEqual(
        [toCome.ofDiscord.status, toCome.ofDiscord.detail],
        [
          'warn',
          '데몬이 Discord 연결을 시작하지 못해 Discord 없이 돌고 있습니다. Discord가 봇 토큰을 거부했습니다.',
        ],
      );
      assert.match(toCome.ofDiscord.hint ?? '', NEXT_TRY);
      // No session is started and no connection is made by a try that is refused there. All the
      // daemon asked of Discord since the end is who the bot is, try by try, and what the stopped
      // task has to say, with the token Discord takes no longer.
      await fake.barrier();
      assert.ok(refusedTries() >= 1, 'a try asked who the bot is');
      assert.deepEqual([fake.connections.length, fake.identifies.length, fake.resumes.length], [1, 1, 0]);
      for (const request of fake.requests.slice(askedOfDiscord)) {
        assert.ok(
          request.route === ROUTES.currentUser ||
            request.route === ROUTES.createMessage ||
            request.route === ROUTES.editMessage,
          `the daemon asked Discord ${request.route}`,
        );
        assert.equal(request.responded, 401, 'Discord took something of a token it had reset');
      }
      // The task of Discord is stopped, and what it has to say there waits in the state file.
      const waiting = (): unknown[] =>
        (machine.state()?.pendingPosts ?? []).filter((post) =>
          JSON.stringify(post).includes(DISCORD.channel),
        );
      await machine.until(() => waiting().length > 0, 'what the task has to say to wait in the state file');
      await machine.until(
        () => agentsOf(daemon).length === 0,
        'the agent of the task on Discord to be gone',
        PROCESSES_EVERY_MS,
      );

      // Its owner writes the token Discord takes now into the secrets file, and starts nothing.
      // The next try reads the file again, and has Discord back.
      writeFileSync(machine.files.discordEnv, `DISCORD_BOT_TOKEN=${REPAIRED_TOKEN}\n`, { mode: 0o600 });

      await machine.says(daemon, 'connected {slack: connected, discord: connected}', TRY_WAIT_MS);
      assert.equal(daemon.exit, undefined, 'the daemon is the process it was');
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.health()?.services, {
        slack: { state: 'connected' },
        discord: { state: 'connected' },
      });
      // One session start for the start of the daemon, and one for the try that brought Discord
      // back: the tries that failed spent none.
      await fake.barrier();
      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [
          ['ready', sessionStarts - 1],
          ['ready', sessionStarts - 2],
        ],
      );
      // Every try that failed is one question Discord refused, and the try that followed the
      // last of them is the one that has Discord back: a try that fails, and then one that works.
      const failed = refusedTries();
      assert.ok(failed >= 1, 'a try failed before the one that worked');
      assert.deepEqual(triesInLog(machine), triedUntilBack('discord', failed));
      // The first try came half a second after the end, each further one twice the wait of the
      // one before after the failure before it, and none before the time the daemon had named.
      assertTriesOnTime(machine, 'discord', QUICK_TRIES);
      const up = await machine.doctorOnDaemon();
      assert.deepEqual(
        [up.status, up.detail],
        ['ok', `Slack과 Discord에 연결되어 있습니다 (pid ${daemon.pid}, 버전 ${VERSION}).`],
      );
      // The new token is a secret the log was told when the file was read again.
      assert.equal(machine.logText().includes(REPAIRED_TOKEN), false, 'the log holds the new token');
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of Discord');

      // The owner is obeyed on Discord again, by the daemon that never stopped.
      const askedOnDiscord = machine.onDiscord.owner.write('!version');
      await machine.until(
        () => machine.discord.thread(askedOnDiscord).find((message) => message.text.includes(VERSION)),
        'the answer on Discord after the return',
      );
      // What the stopped task has to say is kept: its outbox asks Discord again five minutes
      // after Discord refused it, and sends it then through the connection that is back.
      assert.ok(waiting().length > 0, 'what was to be said on Discord is still in the state file');
      // Slack heard nothing of all this.
      await machine.slack.fake.barrier();
      assert.equal(machine.slack.fake.connections.length, connectionsOfSlack);
      assert.deepEqual(machine.slack.said(), [], 'nothing was said on Slack');

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.discord.amiss(), []);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );

  it(
    'When Slack refuses the app-level token as the daemon makes its connection to Slack again, while a task of Discord waits for its owner, the daemon goes on: it ends over no error, the health file names Slack as failed with the reason and with when the daemon tries it again, the log holds the sentence of the end, doctor says so and names the time of the next try, and Discord is not touched: its task waits as before, its owner approves and it is answered there, on the connection it had, and no session start is spent; the tries the daemon makes meanwhile, each after the wait of the rule and none before its time, fail for as long as Slack refuses the token, one for each refusal; once Slack takes the token again, the next try has Slack back, and Slack obeys its owner.',
    TWO_TASKS,
    async (t) => {
      const promptOnDiscord = 'Please write the list of this project, curlew-9601.';
      const doneOnDiscord = 'The list is written, godwit-9602.';
      // The daemon of this machine tries again after half a second, where production waits thirty.
      const machine = await bench.machine(t, { waits: QUICK_TRIES });
      const { fake } = machine.discord;
      const slack = machine.slack.fake;
      const list = join(machine.project, 'list.txt');
      const writeList = call('Write', { file_path: list, content: 'kept\n' });
      machine.script((view) => {
        if (!view.has(promptOnDiscord)) return undefined;
        return view.resultOf(writeList) ? say(doneOnDiscord) : writeList;
      });
      const daemon = await machine.start();
      // The task of Discord comes to its request, and waits for its owner.
      const taskOnDiscord = machine.onDiscord.owner.write(promptOnDiscord);
      const asked = await cardOnDiscord(machine, taskOnDiscord);
      await machine.until(
        () => machine.sessionIn(DISCORD.channel)?.phase === 'waiting_approval',
        'the task on Discord to wait for its owner',
      );

      // As after the app-level token was revoked: Slack refuses it where a connection is asked
      // for, and the connection the daemon has is lost. The stand-in counts what it refuses.
      let refusals = 0;
      slack.handle('apps.connections.open', () => {
        refusals += 1;
        return { json: { ok: false, error: 'invalid_auth' } };
      });
      slack.terminateConnection();

      // A try that fails has no word of its own for the file, which goes on saying over which
      // end Slack is set aside: the line stands for as long as Slack refuses the token.
      await machine.says(
        daemon,
        'disconnected {slack: failed (ended: app_token_refused), discord: connected}',
      );
      assert.equal(daemon.exit, undefined, 'the daemon goes on');
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(linesAbout(machine, /connection ended for good$/), [
        ['slack connection ended for good', { reason: 'app_token_refused', message: APP_TOKEN_ENDED }],
      ]);
      assert.deepEqual(linesAbout(machine, /^an error/), [], 'the daemon ended over no error');
      // What the file and doctor say while a try is to come, of one record of the daemon.
      const toCome = await whileATryIsToCome(machine, 'slack', async () => ({
        record: machine.health(),
        row: await machine.doctorOnDaemon(),
        ofSlack: await machine.doctorOnDaemon('health.slack'),
      }));
      const { retryAt, ...ofIt } = toCome.record?.services?.slack ?? {};
      assert.deepEqual(ofIt, { state: 'failed', why: { kind: 'ended', reason: 'app_token_refused' } });
      assert.ok(
        machine.log().some((line) => line.msg === 'slack will be tried again' && line.fields?.at === retryAt),
        'the file names the time of a try that the log told of',
      );
      assert.deepEqual(
        [toCome.row.status, toCome.row.detail, toCome.row.hint],
        ['warn', `${NOT_ALL} Slack: 실패 (app_token_refused).`, TRIES_AGAIN],
      );
      assert.deepEqual(
        [toCome.ofSlack.status, toCome.ofSlack.detail],
        ['warn', 'Slack이 앱 토큰을 거부해 데몬이 Slack 없이 돌고 있습니다.'],
      );
      assert.match(toCome.ofSlack.hint ?? '', NEXT_TRY);
      assert.ok(toCome.ofSlack.hint?.includes('slack.env 파일의 SLACK_APP_TOKEN'), toCome.ofSlack.hint);

      // Discord is not touched: its task waits for its owner as before, and its agent runs on.
      // The owner approves, and the task writes its file and is answered in its thread.
      assert.equal(agentsOf(daemon).length, 1, 'the agent of the task on Discord runs on');
      assert.equal(machine.sessionIn(DISCORD.channel)?.phase, 'waiting_approval');
      assert.equal(existsSync(list), false, 'nothing is written before the owner has decided');
      await machine.onDiscord.owner.click(asked, ACTIONS.approve);
      await sayingOnDiscord(machine, taskOnDiscord, doneOnDiscord);
      assert.equal(readFileSync(list, 'utf8'), 'kept\n');
      await fake.barrier();
      assert.deepEqual(
        [fake.connections.length, fake.identifies.length, fake.resumes.length],
        [1, 1, 0],
        'the connection to Discord is the one the daemon had, and no session start was spent',
      );

      // Slack takes the token again. The next try asks Slack over HTTP, opens a connection, and
      // has Slack back.
      const address = `${slack.apiUrl.replace(/^http/, 'ws').replace(/\/api\/$/, '')}/link?ticket=again`;
      slack.handle('apps.connections.open', () => ({ json: { ok: true, url: address } }));
      await machine.says(daemon, 'connected {slack: connected, discord: connected}', TRY_WAIT_MS);
      // The first refusal ended the connection, and every further one was the try of the daemon
      // that failed over it: no try failed once Slack took the token again.
      assert.deepEqual(triesInLog(machine), triedUntilBack('slack', refusals - 1));
      for (const line of machine.log().filter((entry) => /^slack could not come back/.test(entry.msg))) {
        assert.deepEqual(line.fields, {
          error: 'WebAPIPlatformError',
          message: 'An API error occurred: invalid_auth',
        });
      }
      // The first try came half a second after the end, each further one twice the wait of the
      // one before after the failure before it, and none before the time the daemon had named.
      assertTriesOnTime(machine, 'slack', QUICK_TRIES);
      assert.equal(daemon.exit, undefined, 'the daemon is the process it was');
      const askedOnSlack = await machine.onSlack.owner.dm('!version');
      await machine.until(
        () => machine.slack.thread(askedOnSlack).find((message) => message.text.includes(VERSION)),
        'the answer on Slack after the return',
      );
      await fake.barrier();
      assert.deepEqual([fake.connections.length, fake.identifies.length], [1, 1]);

      assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER);
      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(machine.discord.amiss(), []);
      machine.model.assertReceivedModelRequest();
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- session starts

describe('The daemon on a machine of both chat services, and what a session start of Discord is spent on', () => {
  it(
    'A session start of Discord is spent where a daemon starts and Discord takes its bot, and on nothing else: with Slack set aside at the start the daemon identifies once; started again by its owner once Slack is repaired, it identifies once more; while the connection to Slack is lost and made again the health file names Slack as disconnected, Discord obeys its owner, and nothing is asked of its gateway; once Discord is set aside over a token it takes no longer, Slack obeys its owner, and the try the daemon makes after the wait it was named asks Discord who its bot is, is refused, and neither identifies nor connects; while that try is under way the health file names the time it began and doctor says that the daemon is trying at this moment, and names no time that has passed as the next try; and a daemon that is started again and again while Discord refuses the token, with Slack at work and with Slack failing as well, asks Discord who its bot is and never identifies.',
    NO_AGENT,
    async (t) => {
      // The scenario is about what is spent, and not about how soon Discord takes a second
      // Identify: the stand-in takes one at once.
      const machine = await bench.machine(t, { discord: { identifyWindowMs: 0 } });
      const { fake } = machine.discord;
      const slack = machine.slack.fake;
      const sessionStarts = fake.sessionStartLimit.remaining;
      /** What the daemons of this machine have spent at the gateway of Discord: Identifies, Resumes, connections. */
      const spent = (): number[] => [fake.identifies.length, fake.resumes.length, fake.connections.length];

      // Slack cannot start: the configuration names another workspace. Discord starts as ever.
      machine.writeConfig({ workspace: OTHER_WORKSPACE });
      const first = machine.launch();
      await machine.says(first, 'disconnected {slack: failed, discord: connected}');
      await machine.until(() => machine.discord.top()[0], 'the word on Discord that the bridge is up');
      await fake.barrier();
      assert.deepEqual(spent(), [1, 0, 1]);

      // The owner repairs the configuration and starts the service again: that is a new daemon,
      // and a new session of Discord. This daemon is the one that is to try a chat service
      // again: it does so after half a second, where production waits thirty.
      machine.writeConfig();
      assert.deepEqual(await machine.stop(first), STOPPED_IN_ORDER);
      assert.deepEqual(spent(), [1, 0, 1], 'the daemon that went on without Slack spent no more');
      const second = await machine.start(QUICK_TRIES);
      await fake.barrier();
      assert.deepEqual(
        fake.identifies.map((identify) => [identify.outcome, identify.sessionStartsLeft]),
        [
          ['ready', sessionStarts - 1],
          ['ready', sessionStarts - 2],
        ],
      );

      // The connection to Slack is lost, and Slack takes its time to say where to connect again.
      const answer = slack.hold('apps.connections.open');
      slack.terminateConnection();
      const away = await machine.says(second, 'disconnected {slack: disconnected, discord: connected}');
      assert.deepEqual(
        away.services?.slack,
        { state: 'disconnected' },
        'the connection of Slack names no reason',
      );
      const apart = await machine.doctorOnDaemon();
      assert.deepEqual(
        [apart.status, apart.detail, apart.hint],
        ['warn', `${NOT_ALL} Slack: 연결 끊김.`, '데몬이 스스로 다시 연결하니 네트워크를 확인해 주세요.'],
      );
      // Discord obeys its owner meanwhile.
      const askedOnDiscord = machine.onDiscord.owner.write('!version');
      await machine.until(
        () => machine.discord.thread(askedOnDiscord).find((message) => message.text.includes(VERSION)),
        'the answer on Discord while Slack is away',
      );
      answer();
      await machine.says(second, 'connected {slack: connected, discord: connected}');
      assert.deepEqual(spent(), [2, 0, 2], 'what the connection to Slack went through cost Discord nothing');
      assert.equal(second.exit, undefined, 'the daemon ran on');

      // Discord takes the token no longer: it is set aside, and tried again half a second later.
      // Discord takes its time over the question of that try: the stand-in holds its answer back
      // from before the end on, whenever the try comes.
      await fake.barrier();
      const before = fake.requests.length;
      const questions = fake.calls(ROUTES.currentUser).length;
      const answerTheTry = fake.hold(ROUTES.currentUser);
      fake.botToken = 'the token Discord made when it reset the one of this machine';
      fake.closeConnection(4004);
      await machine.says(second, 'disconnected {slack: connected, discord: failed (ended: token_refused)}');
      assert.equal(await fake.waitForNoConnections(WAIT_MS), true, 'the connection to Discord is closed');
      // Slack obeys its owner meanwhile.
      const askedOnSlack = await machine.onSlack.owner.dm('!version');
      await machine.until(
        () => machine.slack.thread(askedOnSlack).find((message) => message.text.includes(VERSION)),
        'the answer on Slack while Discord is set aside',
      );
      // While the try is under way the file names the time it began, which is not after the
      // time of the record, and doctor says that the daemon is trying at this moment.
      await machine.until(
        () => fake.calls(ROUTES.currentUser).length > questions,
        'the try to ask who the bot is',
        undefined,
        TRY_WAIT_MS,
      );
      const trying = machine.health();
      assert.equal(said(trying), 'disconnected {slack: connected, discord: failed (ended: token_refused)}');
      assert.ok(trying !== undefined && triedAfter(trying, 'discord') <= 0, JSON.stringify(trying));
      const tried = await machine.doctorOnDaemon('health.discord');
      assert.deepEqual(
        [tried.status, tried.detail],
        ['warn', 'Discord가 봇 토큰을 거부해 데몬이 Discord 없이 돌고 있습니다.'],
      );
      assert.ok(tried.hint?.endsWith(` ${TRYING_NOW}`), tried.hint);
      // The answer comes, and the stand-in holds back the answer to the question of the try
      // that follows: what Discord has answered the daemon is one question, however long this
      // scenario takes to look.
      answerTheTry();
      const answerTheNextTry = fake.hold(ROUTES.currentUser);
      // The try costs Discord nothing it counts: one question over HTTP, which is refused.
      await machine.says(
        second,
        'disconnected {slack: connected, discord: failed (refused: token_refused)}',
        TRY_WAIT_MS,
      );
      await fake.barrier();
      assert.deepEqual(spent(), [2, 0, 2]);
      const since = fake.requests.slice(before);
      assert.deepEqual(
        [...new Set(since.map((request) => request.route))],
        [ROUTES.currentUser],
        'what the daemon asked Discord once it had set it aside',
      );
      assert.deepEqual(
        since.flatMap((request) => (request.responded === undefined ? [] : [request.responded])),
        [401],
        'what Discord answered the one try',
      );
      assert.equal(second.exit, undefined, 'the daemon ran on');
      // The daemon made its try when the time it had named for it had come, and not before.
      assertTriesOnTime(machine, 'discord', QUICK_TRIES);
      answerTheNextTry();
      assert.deepEqual(await machine.stop(second), STOPPED_IN_ORDER);
      assert.deepEqual([second.stdout, second.stderr], ['', '']);
      await fake.barrier();
      const asked = fake.requests.length;

      // Nothing is repaired, and the daemon is started again and again: by an owner who starts
      // the service again, which stops a daemon that runs with Slack, ...
      for (let start = 1; start <= STARTS; start += 1) {
        const daemon = machine.launch();
        await machine.says(
          daemon,
          'disconnected {slack: connected, discord: failed (refused: token_refused)}',
        );
        assert.deepEqual(await machine.stop(daemon), STOPPED_IN_ORDER, `start ${start}`);
      }
      // ... and by a service manager that finds the daemon gone, where Slack cannot start either.
      machine.writeConfig({ workspace: OTHER_WORKSPACE });
      for (let start = 1; start <= STARTS; start += 1) {
        const daemon = machine.launch();
        assert.deepEqual(await daemon.exited(), FAILED, `start ${start}`);
        assert.deepEqual([daemon.stdout, daemon.stderr], ['', COULD_NOT_START], `start ${start}`);
        assert.equal(
          said(machine.health()),
          'failed {slack: failed, discord: failed (refused: token_refused)}',
          `start ${start}`,
        );
      }

      // Each of those starts asked Discord who the bot is, was refused, and went no further.
      await fake.barrier();
      assert.deepEqual(
        fake.requests.slice(asked).map((request) => [request.route, request.responded]),
        Array.from({ length: 2 * STARTS }, () => [ROUTES.currentUser, 401]),
      );
      assert.deepEqual(spent(), [2, 0, 2]);
      assert.equal(fake.sessionStartLimit.remaining, sessionStarts - 2);
      assert.deepEqual(tokenIn(machine.logText()), [], 'the log holds the token of Discord');
      assert.deepEqual(machine.discord.amiss(), []);
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- the end of a daemon

describe('The daemon on a machine of both chat services when it is stopped or killed in the middle of a turn of each', () => {
  it(
    'SIGTERM stops the tasks of both in order: the daemon exits with 0 within the time a stop is given, both connections are closed, no process of either task, no lock and no health file stays, and each session is at rest; each thread is told once that its task was stopped, on its own chat service, in the markup of that one and with a mention of the owner of that one.',
    AT_WORK,
    async (t) => {
      const machine = await bench.machine(t);
      const { daemon, taskOnSlack, taskOnDiscord, cutOnSlack, cutOnDiscord, started } = await bothAtWork(
        machine,
        {
          onSlack: 'Please run the long job, crane-9301.',
          onDiscord: 'Please run the long job, stork-9302.',
        },
      );

      // The daemon gets what its own deadline gives a stop, and a little more to end the process.
      assert.deepEqual(await machine.stop(daemon, STOP_DEADLINE_MS + 15_000), STOPPED_IN_ORDER);

      assert.deepEqual([daemon.stdout, daemon.stderr], ['', '']);
      assert.deepEqual(stillRunning(started), [], 'the daemon ended and left an agent or a command running');
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
      assert.deepEqual(machine.stateEntries(), AFTER_A_TASK);
      assert.equal(await machine.slack.fake.waitForNoConnections(WAIT_MS), true);
      assert.equal(await machine.discord.fake.waitForNoConnections(WAIT_MS), true);
      // The daemon closed both connections itself before it ended. One that a process leaves
      // open when it is gone ends without a close frame, which the other side sees as 1006.
      assert.deepEqual(
        machine.slack.fake.connections.map((connection) => connection.closeCode === DROPPED),
        [false],
        'the connection to Slack was left open',
      );
      assert.deepEqual(
        machine.discord.fake.connections.map((connection) => [
          connection.closedBy,
          connection.closeCode === DROPPED,
        ]),
        [['client', false]],
        'the connection to Discord was left open',
      );
      assert.deepEqual(settled(machine.sessionIn(SLACK.dm)), SETTLED);
      assert.deepEqual(settled(machine.sessionIn(DISCORD.channel)), SETTLED);

      // What the daemon could not say before it ended is in its store, and the daemon that
      // starts next says it. Once nothing waits in the store, each thread holds all it will hold
      // of the stop: the message of its turn offers no stop any more, and one card says that the
      // shutdown stopped the task, by the one daemon or the other.
      const next = await machine.start();
      await machine.until(
        () =>
          (machine.state()?.pendingPosts ?? []).length === 0 &&
          machine.slack.thread(taskOnSlack).some(offers(ACTIONS.resume)) &&
          machine.discord.thread(taskOnDiscord).some(offers(ACTIONS.resume)) &&
          !machine.slack.thread(taskOnSlack).some(offers(ACTIONS.stop)) &&
          !machine.discord.thread(taskOnDiscord).some(offers(ACTIONS.stop)),
        'each thread to be told that its task was stopped',
      );
      await machine.slack.fake.barrier();
      await machine.discord.fake.barrier();
      const toldOnSlack = machine.slack.thread(taskOnSlack).filter(offers(ACTIONS.resume));
      const toldOnDiscord = machine.discord.thread(taskOnDiscord).filter(offers(ACTIONS.resume));
      assert.deepEqual([toldOnSlack.length, toldOnDiscord.length], [1, 1], machine.report());
      const [onSlackSaid] = toldOnSlack;
      const [onDiscordSaid] = toldOnDiscord;
      assert.ok(onSlackSaid !== undefined && onDiscordSaid !== undefined);
      assert.ok(
        isDeepStrictEqual(
          contentOnSlack(onSlackSaid),
          shownOnSlack(onSlack.withMention(onSlack.stoppedCard('shutdown', cutOnSlack.id, 0), SLACK.owner)),
        ),
        machine.report(),
      );
      assert.ok(
        isDeepStrictEqual(
          contentOnDiscord(onDiscordSaid),
          shownOnDiscord(
            onDiscord.withMention(onDiscord.stoppedCard('shutdown', cutOnDiscord.id, 0), DISCORD.owner),
          ),
        ),
        machine.report(),
      );
      assert.deepEqual(onDiscordSaid.notifies, { users: [DISCORD.owner], roles: [], everyone: false });

      assert.deepEqual(await machine.stop(next), STOPPED_IN_ORDER);
      assert.equal(next.stderr, '');
      assert.deepEqual(machine.discord.amiss(), []);
      machine.model.assertReceivedModelRequest();
    },
  );

  it(
    'After kill -9 the next daemon removes what the agents of both tasks left running, also a daemon that is started without the section of Discord: it is the daemon of a machine of Slack alone, and says so; it tells the thread on Slack once, settles the session of Discord as well, and gives up what it would say there, with a line in its log for each and without a request to either chat service for it; when the section is back, a reply of the owner in the thread on Discord goes on with the conversation the agent had.',
    AT_WORK,
    async (t) => {
      const jobs = {
        onSlack: 'Please run the long job, crane-9401.',
        onDiscord: 'Please run the long job, stork-9402.',
      };
      const goOn = 'Please go on with the long job, wren-9403.';
      const done = 'The long job is done after all, heron-9404.';
      const machine = await bench.machine(t);
      const { fake } = machine.discord;
      const {
        daemon: first,
        taskOnSlack,
        taskOnDiscord,
        cutOnSlack,
        cutOnDiscord,
        started,
      } = await bothAtWork(machine, jobs, (view) => (view.has(goOn) ? say(done) : undefined));

      first.signal('SIGKILL');
      assert.deepEqual(await first.exited(), { code: null, signal: 'SIGKILL' });
      await fake.barrier();
      const askedOfDiscord = fake.requests.length;
      const logged = machine.log().length;

      // The owner takes Discord away, and the service manager starts the daemon again. Before it
      // takes an event, the agents of the run that died and what they had started are gone:
      // the agent of the task of Discord as well, although nothing of Discord is configured.
      machine.writeConfig({ without: 'discord', more: TWO_SLOTS });
      const second = machine.launch();
      const alone = await machine.says(second, 'connected {}');
      assert.deepEqual(stillRunning(started), [], 'the next daemon removed what the killed one left running');
      assert.deepEqual(Object.keys(alone), ['pid', 'version', 'startedAt', 'state', 'updatedAt']);
      const row = await machine.doctorOnDaemon();
      assert.deepEqual(
        [row.status, row.detail],
        ['ok', `Slack에 연결되어 있습니다 (pid ${second.pid}, 버전 ${VERSION}).`],
      );

      // The thread on Slack is told, with the way on.
      const notice = await machine.until(
        () => machine.slack.thread(taskOnSlack).find(offers(ACTIONS.resume)),
        'the notice of the restart on Slack',
      );
      assert.ok(
        isDeepStrictEqual(
          contentOnSlack(notice),
          shownOnSlack(
            onSlack.withMention(
              onSlack.restartCard(cutOnSlack.id, { cut: true, undelivered: 0 }),
              SLACK.owner,
            ),
          ),
        ),
        machine.report(),
      );

      // What the thread on Discord would be told is given up: the notice of the restart and the
      // last state of the message of the cut turn, each refused before any request, each with a
      // line in the log, and neither is kept.
      const givenUp = await machine.until(() => {
        const lines = machine
          .log()
          .slice(logged)
          .filter((line) => line.msg === 'outbox: an item was given up');
        return lines.length >= 2 ? lines : undefined;
      }, 'what was to be said on Discord to be given up');
      await machine.until(
        () => (machine.state()?.pendingPosts ?? []).length === 0,
        'nothing to wait in the state file',
      );
      const place = { channel: DISCORD.channel, thread: taskOnDiscord.id };
      assert.deepEqual(
        givenUp
          .map((line): [level: string, fields: Record<string, unknown> | undefined] => [
            line.level,
            line.fields,
          ])
          .sort(([, one], [, other]) => String(one?.item).localeCompare(String(other?.item))),
        [
          ['warn', { item: 'post', code: 'rejected', failures: 1, ...place }],
          ['warn', { item: 'update', code: 'rejected', failures: 1, ...place }],
        ],
      );
      assert.deepEqual(settled(machine.sessionIn(SLACK.dm)), SETTLED);
      assert.deepEqual(settled(machine.sessionIn(DISCORD.channel)), SETTLED);
      await machine.slack.fake.barrier();
      await fake.barrier();
      assert.deepEqual(
        [fake.requests.length, fake.connections.length],
        [askedOfDiscord, 1],
        'nothing was asked of Discord',
      );
      for (const ofDiscord of [DISCORD.channel, taskOnDiscord.id, 'stork-9402']) {
        assert.equal(everythingOnSlack(machine).includes(ofDiscord), false, `Slack was told ${ofDiscord}`);
      }
      assert.deepEqual(await machine.stop(second), STOPPED_IN_ORDER);
      assert.deepEqual([second.stdout, second.stderr], ['', '']);

      // The section of Discord is back, with the same machine channel: the thread of the task
      // is a place of Discord again, and a reply there goes on with what the agent had.
      machine.writeConfig({ more: TWO_SLOTS });
      const third = await machine.start();
      machine.onDiscord.owner.reply(taskOnDiscord, goOn);
      await sayingOnDiscord(machine, taskOnDiscord, done);
      const again = machine.model.modelRequests().find((request) => request.view?.has(goOn));
      assert.ok(again?.view?.has(jobs.onDiscord), 'the request carries the message of the first turn');
      const record = await machine.until(() => {
        const now = machine.sessionIn(DISCORD.channel);
        return now?.phase === 'idle' ? now : undefined;
      }, 'the session on Discord to come to rest');
      assert.equal(
        record.agentSessionId,
        cutOnDiscord.agentSessionId,
        'the agent resumed the conversation it had',
      );
      // The thread on Slack was told once, by the daemon that settled its session, and no more.
      await machine.slack.fake.barrier();
      assert.equal(
        machine.slack.thread(taskOnSlack).filter(offers(ACTIONS.resume)).length,
        1,
        machine.report(),
      );

      assert.deepEqual(await machine.stop(third), STOPPED_IN_ORDER);
      assert.equal(third.stderr, '');
      assert.deepEqual(machine.discord.amiss(), []);
      machine.model.assertReceivedModelRequest();
      await machine.until(
        () => machine.running().length === 0,
        'every process of the machine to be gone',
        PROCESSES_EVERY_MS,
      );
    },
  );
});

// ----------------------------------------------------------------------------- the entry

describe('The program the scenarios start, behind its door for both', () => {
  it(
    'It refuses to start unless the Slack API, the REST API of Discord and the model are all three on 127.0.0.1, and unless the waits it is named for the daemon are whole milliseconds under names it knows, the two waits of a try among them, which it knows behind this door alone: it says which in one line, exits with the code for a command line that was not understood, and has asked nobody.',
    NO_AGENT,
    async (t) => {
      const machine = await bench.machine(t);
      const [door, slack, discord, additions, waits] = machine.entryArguments();
      const needsAddresses =
        'e2e entry: needs the address of a Slack API, of a Discord REST API and of a model, all three on 127.0.0.1\n';
      const needsWaits =
        'e2e entry: the waits of the daemon are whole milliseconds under postIntervalMs, shutdownSendMs, reconnectMinMs, reconnectMaxMs, identifySpacingMs, tryFirstMs, tryLongestMs\n';
      // Behind the door for Discord alone the entry knows no wait of a try: a daemon of one chat
      // service makes none.
      const needsWaitsOfDiscord =
        'e2e entry: the waits of the daemon are whole milliseconds under postIntervalMs, shutdownSendMs, reconnectMinMs, reconnectMaxMs, identifySpacingMs\n';
      // A name that ends in `.invalid` names no host, whoever asks for it.
      const refused: [what: string, given: string[], says: string][] = [
        ['no address', [door], needsAddresses],
        ['one address', [door, slack], needsAddresses],
        ['two addresses and nothing about the model', [door, slack, discord], needsAddresses],
        ['one address and the model', [door, slack, additions], needsAddresses],
        [
          'a Slack API on another host',
          [door, 'http://slack.invalid:8080/api/', discord, additions, waits],
          needsAddresses,
        ],
        [
          'a REST API of Discord on another host',
          [door, slack, 'http://discord.invalid:8080/api/v10', additions, waits],
          needsAddresses,
        ],
        [
          'this machine under another name',
          [door, slack, discord.replace('127.0.0.1', 'localhost'), additions, waits],
          needsAddresses,
        ],
        [
          'an address that is not plain HTTP',
          [door, slack.replace('http:', 'https:'), discord, additions, waits],
          needsAddresses,
        ],
        [
          'a model on another host',
          [door, slack, discord, JSON.stringify({ ANTHROPIC_BASE_URL: 'http://model.invalid:8080' }), waits],
          needsAddresses,
        ],
        ['waits that are no JSON', [door, slack, discord, additions, '{'], needsWaits],
        [
          'a wait under a name the entry does not know',
          [door, slack, discord, additions, JSON.stringify({ heartbeatMs: 10 })],
          needsWaits,
        ],
        [
          'a wait of a try under a name the entry does not know',
          [door, slack, discord, additions, JSON.stringify({ tryFirstMs: 10, tryAfterMs: 10 })],
          needsWaits,
        ],
        [
          'a wait of a try of half a millisecond',
          [door, slack, discord, additions, JSON.stringify({ tryFirstMs: 0.5 })],
          needsWaits,
        ],
        [
          'a longest wait of a try below zero',
          [door, slack, discord, additions, JSON.stringify({ tryFirstMs: 10, tryLongestMs: -1 })],
          needsWaits,
        ],
        [
          'a wait of a try that is a text',
          [door, slack, discord, additions, JSON.stringify({ tryFirstMs: '10' })],
          needsWaits,
        ],
        [
          'a wait of a try behind the door for Discord alone',
          ['discord', discord, additions, JSON.stringify({ tryFirstMs: 10 })],
          needsWaitsOfDiscord,
        ],
      ];

      const started = refused.map(([what, given, says]) => [what, machine.launch(given), says] as const);

      for (const [what, daemon, says] of started) {
        assert.deepEqual(await daemon.exited(), NOT_UNDERSTOOD, what);
        assert.deepEqual([daemon.stdout, daemon.stderr], ['', says], what);
      }
      await machine.slack.fake.barrier();
      await machine.discord.fake.barrier();
      assert.deepEqual(
        [
          machine.slack.fake.requests.length,
          machine.discord.fake.requests.length,
          machine.model.requests.length,
          machine.stateEntries().length,
        ],
        [0, 0, 0, 0],
      );
    },
  );
});
