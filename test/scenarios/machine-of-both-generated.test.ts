/**
 * Generated runs of a machine of both chat services: what keeps the two apart, held through
 * sequences of what its owners, strangers, the agents and the machine do that no fixed scenario
 * plays in their order.
 *
 * Each run plays the whole runtime of such a machine (`createWorldOfBoth` of `harness.ts`) with
 * deeds that chance picks: tasks and replies on either chat service, commands at the top of a
 * conversation and in a thread, clicks on whatever button a thread shows, a stranger who tries
 * the same, turns of the agent that answer, ask, work, fail and die, time that passes, a chat
 * service that cannot be reached for a while, one whose connection ends for good, a crash, a
 * stop, and a start at which one chat service cannot start. In between, the owner of one chat
 * service does what no client lets them do: a click that carries the id of a session, of an
 * approval or of a waiting task of the other chat service, and an event that names a place of
 * the other. On Slack such an event is read by the conversion of its adapter; on Discord, whose
 * conversion hands on none, the bridge is handed what an adapter could hand it at the worst. A
 * run is the same for the same seed.
 *
 * What is held after every deed (AGENTS.md, rule 6):
 *
 * - Each chat is asked only for places of its own, and what it is sent is written for it: by
 *   its chat profile, and with its own owner as the only one who is mentioned. Every text of a
 *   run holds signs the two chat profiles write differently, so that a message the wrong one
 *   wrote shows.
 * - What is said of a task is said in the thread of that task: what its agent wrote, what its
 *   owner typed there, and every button that carries one of its ids.
 * - An agent is handed the messages of its own thread and no other, and is told how the chat
 *   service of its task shows text.
 * - A request of an agent is allowed only where the owner of its chat service allowed it there.
 * - What the owner of one chat service forges changes nothing of the tasks of the other: their
 *   records, their requests, the tasks that wait for their project there, and what their agents
 *   were handed and told are as they were.
 * - The status of the machine is the one the renderer of the chat service it is typed on
 *   writes of the tasks of that chat service and, behind them, of those of the other under its
 *   name; it holds no id, no place and no link. A stop outside a thread goes by the busy tasks
 *   of the machine. Every task a stop stopped says so once, in its own thread, and the answer
 *   to the command stands on the chat service it was typed on alone.
 * - A command in the thread of a task, and the end of the connection of one chat service, stop
 *   no task of the other.
 * - Every record of the store stands in the conversation of one chat service: a session, the
 *   card of its request, a task that waits for its project with its card, and what is still to
 *   be sent, which stands on the chat service of its task and is written for it. Each owner's
 *   conversation is kept under the key of its chat service, the log says of no outbox that it
 *   was handed a place it could not send to, and an event that names a place of the other chat
 *   service is dropped at the door.
 * - At rest, everything that was to be said has left through the chat service of its thread.
 *
 * Who may do what, row by row, is held by `machine-of-both-security.test.ts`, and what the
 * owner experiences by `machine-of-both.test.ts`.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { toInboundAction, toInboundMessage } from '../../src/adapters/slack-text.ts';
import { OWNER_DM_KEY } from '../../src/core/bridge.ts';
import { ACTIONS, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { Card, Inbound, MessageRef, Outgoing, SessionRecord } from '../../src/core/types.ts';
import type { ChatCall } from '../fakes/fake-chat.ts';
import { IDS as SERVER } from '../fakes/fake-discord-protocol.ts';
import { eachSend, endTurn, type Script, type Usage } from '../fakes/fake-driver.ts';
import {
  type ChatSide,
  createWorldOfBoth,
  editRequest,
  endScenario,
  IDS,
  type Seen,
  type Sent,
  type WorldOfBoth,
} from './harness.ts';

/** How many runs are played, and how many deeds each of them has. */
const RUNS = 60;
const DEEDS = 40;

/** No run waits for real time: every wait in here is driven by the run. */
const SUITE = { timeout: 300_000 };

afterEach(endScenario);

// ----------------------------------------------------------------------------- the two chat services

const SERVICES = ['slack', 'discord'] as const;
type Service = (typeof SERVICES)[number];

/** The name each chat service is shown by to its owner. */
const SHOWN: Readonly<Record<Service, string>> = { slack: 'Slack', discord: 'Discord' };

/** The other chat service of the machine. */
const otherThan = (name: Service): Service => (name === 'slack' ? 'discord' : 'slack');

// ----------------------------------------------------------------------------- what a run is written with

/**
 * The signs the two chat profiles write differently, as every text of a run holds them: Slack's
 * writes `&`, `<` and `>` as entities, and Discord's a backslash in front of every one of them.
 * No asterisk, no backslash and no backtick: those are left to the writers.
 */
const SIGNS = 'a&b <tag> [x](y) _u_ ~s~ #c |p| $1 2/3 c:d !e';

/** What an agent writes on top: what would notify somebody on either chat service if it were left as it is. */
const AGENT_SIGNS = `${SIGNS} @everyone <@U0000000009> <@100000000000000321> <!here>`;

/** What only the chat profile of Slack writes into markup: its three entities. */
const ENTITY_OF_SLACK = /&(?:amp|lt|gt);/;

/** What only the chat profile of Discord writes into markup: a backslash in front of a sign Slack leaves as it is. */
const BACKSLASH_OF_DISCORD = /\\[<>@#&!$/:]/;

/** A mention as markup spells it, where no backslash keeps it from being one. */
const MENTION = /(?<!\\)<@([^>\s]+)>/g;

/** The word of a task: its first message and every reply in its thread hold it, and no other text does. */
const TOKEN = /K\d+k/g;

/** The word an agent puts into everything it writes for a session: the id of the session, without its signs. */
const MARK = /ZS[a-z0-9]+Z/g;
const markOf = (sessionId: string): string => `ZS${sessionId.replace(/[^a-z0-9]/g, '')}Z`;

/** The phases in which a session has work under way, which is what a stop stops. */
const BUSY: readonly string[] = ['queued', 'starting', 'running', 'waiting_approval'];

/** The buttons of the bridge by what their value names. */
const SESSION_BUTTONS: readonly string[] = [
  ACTIONS.stop,
  ACTIONS.setAuto,
  ACTIONS.setAsk,
  ACTIONS.resume,
  ACTIONS.startFresh,
  QUESTION_ACTIONS.askAuto,
  QUESTION_ACTIONS.cancelAuto,
];
const APPROVAL_BUTTONS: readonly string[] = [
  ACTIONS.approve,
  ACTIONS.deny,
  ACTIONS.approveAndAuto,
  QUESTION_ACTIONS.askApproveAndAuto,
  QUESTION_ACTIONS.cancelApproveAndAuto,
];
const CHOICE_BUTTONS: readonly string[] = [
  `${ACTIONS.chooseProject}.0`,
  `${ACTIONS.chooseProject}.1`,
  ACTIONS.cancelChoice,
];

/** The lines of level `error` a run brings about on purpose: a chat service that is lost while the other goes on. */
const EXPECTED_ERRORS: readonly RegExp[] = [
  /^(?:slack|discord) connection ended for good$/,
  /^(?:slack|discord) could not start; the bridge goes on without it$/,
  /^outbox: the chat service does not accept this app; a person has to repair it$/,
];

/** Random numbers that are the same for the same seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One task of a run: the message that started it, on the chat service it was written on. */
type Task = {
  /** The word of the task (`TOKEN`). */
  token: string;
  side: Service;
  first: Sent;
  /** What the owner wrote in its thread and has not deleted, the first message included. */
  written: Sent[];
  /** Whether the owner asked for automatic mode in its thread, by a directive or by a command. */
  automatic: boolean;
};

/** A click the owner of a chat service really made there: the button, and the id it carried. */
type Click = { side: Service; actionId: string; value: string };

/** The conversation a call of the bridge names. */
const conversationOf = (call: ChatCall): string => ('to' in call ? call.to.channel : call.ref.channel);

/** The texts of a message that the chat service reads as markup. */
function markupOf(message: Outgoing): string[] {
  return message.kind === 'markdown' ? [message.text] : [message.card.fallback, ...message.card.lines];
}

/** Whether a message of the bridge is the status of the machine: the one text that names the tasks of every thread. */
function isStatus(message: Outgoing): boolean {
  return message.kind === 'markdown' && message.text.startsWith('**머신 ');
}

// ----------------------------------------------------------------------------- one run

/** Play one run and hold it to what the top of this file says, after every deed and at its end. */
async function play(seed: number): Promise<void> {
  const random = seeded(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const chance = (probability: number): boolean => random() < probability;
  const trail: string[] = [];
  const at = (): string => `seed ${seed}, after: ${trail.slice(-14).join(' / ')}`;

  const world: WorldOfBoth = await createWorldOfBoth({
    projects: ['scratch', 'site'],
    limits: {
      maxRunningTurns: pick([1, 1, 2, 3]),
      idleCloseSec: pick([30, 300]),
      approvalTtlSec: pick([120, 7200]),
      approvalReminderSec: pick([60, 600]),
      turnTimeoutMin: pick([5, 60]),
      dailyTokenCap: pick([20_000_000, 20_000_000, 6000]),
      mentionAfterSec: pick([0, 60]),
    },
  });
  const sides: Readonly<Record<Service, ChatSide>> = { slack: world.slack, discord: world.discord };
  /** The one conversation of each chat service in which its owner writes and the bridge speaks. */
  const place: Readonly<Record<Service, string>> = {
    slack: world.slack.owner.dmChannel,
    discord: world.discord.owner.dmChannel,
  };
  const ownerId: Readonly<Record<Service, string>> = {
    slack: world.slack.owner.userId,
    discord: world.discord.owner.userId,
  };
  const sideAt = (channel: string): Service => (channel === place.discord ? 'discord' : 'slack');

  const tasks: Task[] = [];
  /** Whose every session, approval and waiting task is, by its id, as the run saw it come to be. */
  const taskOfSession = new Map<string, Task>();
  const sessionOfApproval = new Map<string, string>();
  const taskOfChoice = new Map<string, Task>();
  /** What the owners really did: their clicks, and the threads they replied in. */
  const clicks: Click[] = [];
  const replied = new Set<Task>();
  /** The turns that work until the run lets them finish. */
  const working: (() => void)[] = [];
  /** How many calls of each chat, and how many lines of the log, were looked at. */
  const looked: Record<Service, number> = { slack: 0, discord: 0 };
  let read = 0;
  /** How many events that name a place of the other chat service were handed to a bridge and not yet seen dropped. */
  let astray = 0;
  /** The chat service the run keeps from being reached, while it does. */
  let cut: Service | undefined;
  let count = 0;
  let stamps = 0;

  // --------------------------------------------------------------------------- the agent

  /** One turn of an agent, as chance has it. Everything it writes holds the mark of its session and the signs. */
  const turns: Script = eachSend(async (session, message) => {
    const mark = markOf(session.spec.sessionId);
    const usage: Usage = { inputTokens: pick([100, 100, 2500]), outputTokens: 20 };
    const kind = pick([
      'answers',
      'answers',
      'takes steps',
      'asks',
      'asks',
      'works',
      'works',
      'fails',
      'dies',
    ]);
    session.emit({ type: 'turn_start' });
    if (kind === 'answers' || kind === 'takes steps') {
      if (kind === 'takes steps') {
        session.emit({ type: 'step', id: mark, phase: 'start', label: `Bash: ls ${mark}` });
        session.emit({ type: 'step', id: mark, phase: 'end', label: `Bash: ls ${mark}`, ok: true });
      }
      session.emit({ type: 'text', text: `${mark} did what was asked: ${AGENT_SIGNS}` });
      endTurn(session, 'completed', usage);
    } else if (kind === 'asks') {
      const decision = await session.decide(
        editRequest(world.files.inside, {
          summary: `Write the notes for ${mark} ${SIGNS}`,
          detail: `notes of ${mark}\n+a line ${SIGNS}`,
        }),
      );
      if (decision === 'interrupted' || decision === 'withdrawn') {
        endTurn(session, 'interrupted', usage);
        return;
      }
      const outcome = decision.allow ? 'wrote the line' : 'wrote nothing';
      session.emit({ type: 'text', text: `${mark} ${outcome}: ${AGENT_SIGNS}` });
      endTurn(session, 'completed', usage);
    } else if (kind === 'works') {
      let finish: () => void = () => {};
      const finished = new Promise<'finished'>((resolve) => {
        finish = () => resolve('finished');
      });
      working.push(finish);
      let how: 'finished' | 'interrupted';
      try {
        how = await Promise.race([finished, session.interrupted().then(() => 'interrupted' as const)]);
      } finally {
        const index = working.indexOf(finish);
        if (index >= 0) working.splice(index, 1);
      }
      if (how === 'interrupted') {
        endTurn(session, 'interrupted', usage);
        return;
      }
      session.emit({ type: 'text', text: `${mark} worked on ${message.text.slice(0, 20)}: ${AGENT_SIGNS}` });
      endTurn(session, 'completed', usage);
    } else if (kind === 'fails') {
      session.emit({
        type: 'turn_end',
        outcome: 'failed',
        error: { class: 'server', message: `The model service failed for ${mark}.` },
      });
    } else {
      session.die(`The agent process of ${mark} went away.`, chance(0.7));
      await session.untilEnded();
    }
  });
  world.driver.script(turns);

  // --------------------------------------------------------------------------- what the run knows of the records

  const taskIn = (channel: string, threadTs: string | undefined): Task | undefined =>
    tasks.find((task) => task.first.thread.channel === channel && task.first.thread.threadTs === threadTs);

  /** The sessions of the machine, as the runner lists them, or as the store holds them while the bridge is down. */
  const sessions = (): SessionRecord[] =>
    world.running ? world.sessions.list() : world.store.listSessions();

  /** Learn which task every session, approval and waiting task belongs to: by the thread it stands in. */
  function learn(): void {
    for (const record of sessions()) {
      const task = taskIn(record.thread.channel, record.thread.threadTs);
      if (task !== undefined) taskOfSession.set(record.id, task);
    }
    for (const approval of world.store.listApprovals())
      sessionOfApproval.set(approval.id, approval.sessionId);
    for (const choice of world.store.listChoices()) {
      const task = taskIn(choice.thread.channel, choice.thread.threadTs);
      if (task !== undefined) taskOfChoice.set(choice.id, task);
    }
  }

  /** The task an id belongs to: of a session, of an approval, or of a task that waits for its project. */
  const taskOfId = (id: string): Task | undefined =>
    taskOfSession.get(id) ?? taskOfSession.get(sessionOfApproval.get(id) ?? '') ?? taskOfChoice.get(id);

  const idsOf = (side: Service): { sessions: string[]; approvals: string[]; choices: string[] } => ({
    sessions: [...taskOfSession].filter(([, task]) => task.side === side).map(([id]) => id),
    approvals: [...sessionOfApproval]
      .filter(([, session]) => taskOfSession.get(session)?.side === side)
      .map(([id]) => id),
    choices: [...taskOfChoice].filter(([, task]) => task.side === side).map(([id]) => id),
  });

  /** How often the agents of the tasks that `which` picks were interrupted. */
  const interrupted = (which: (task: Task | undefined) => boolean): number =>
    world.driver.sessions
      .filter((agent) => which(taskOfSession.get(agent.spec.sessionId)))
      .reduce((sum, agent) => sum + agent.calls.filter((call) => call.method === 'interrupt').length, 0);

  /**
   * What stands of the tasks of one chat service at this moment, as far as only somebody on that
   * chat service and the machine may change it: its sessions, their requests, the tasks that
   * wait for their project there, and what its agents were handed and told.
   */
  function standingOf(side: Service): unknown {
    learn();
    const ofSide = (sessionId: string): boolean => taskOfSession.get(sessionId)?.side === side;
    return {
      sessions: sessions()
        .filter((record) => sideAt(record.thread.channel) === side)
        .map(({ id, phase, mode, waiting, turnOpen, agentSessionId }) => ({
          id,
          phase,
          mode,
          waiting,
          turnOpen,
          agentSessionId,
        })),
      approvals: world.store
        .listApprovals()
        .filter((approval) => ofSide(approval.sessionId))
        .map(({ id, state }) => [id, state]),
      choices: world.store.listChoices().filter((choice) => sideAt(choice.thread.channel) === side),
      agents: world.driver.sessions
        .filter((agent) => ofSide(agent.spec.sessionId))
        .map((agent) => ({
          session: agent.spec.sessionId,
          sends: agent.sends.map((send) => send.text),
          calls: agent.calls.map((call) => call.method),
          closed: agent.closed,
        })),
    };
  }

  // --------------------------------------------------------------------------- what is held

  /** A message of the bridge is written for the chat service it stands on, and mentions nobody but its owner. */
  function checkWriting(side: Service, message: Outgoing, where: string): void {
    const whole = JSON.stringify(message);
    assert.equal(
      whole.includes(ownerId[otherThan(side)]),
      false,
      `${where}: a message on ${side} names the owner of the other chat service; ${at()}\n${whole}`,
    );
    for (const text of markupOf(message)) {
      for (const mention of text.matchAll(MENTION)) {
        assert.equal(mention[1], ownerId[side], `${where}: it mentions ${mention[1]}; ${at()}\n${text}`);
      }
      if (side === 'discord') {
        assert.doesNotMatch(
          text,
          ENTITY_OF_SLACK,
          `${where}: an entity of Slack on Discord; ${at()}\n${text}`,
        );
      } else {
        assert.doesNotMatch(text, BACKSLASH_OF_DISCORD, `${where}: a backslash of Discord on Slack; ${at()}`);
      }
    }
    if (message.kind !== 'card') return;
    for (const line of [message.card.fallback, ...message.card.lines]) {
      // Bold is one asterisk on each side on Slack and two on Discord; inline code holds none of either.
      const prose = line.replace(/`[^`]*`/g, '');
      if (side === 'slack') {
        assert.doesNotMatch(
          prose,
          /\*\*|\\/,
          `${where}: the bold or a backslash of Discord on Slack; ${at()}\n${line}`,
        );
      } else {
        const unpaired = /(?<!\*)\*(?!\*)/;
        assert.doesNotMatch(
          prose.replace(/\\\*/g, ''),
          unpaired,
          `${where}: the bold of Slack on Discord; ${at()}\n${line}`,
        );
      }
    }
  }

  /** The thread a call of the bridge stands in; undefined at the top of a conversation, and for a message that is not there. */
  function threadOf(side: Service, call: ChatCall): string | undefined {
    if ('to' in call) return call.to.threadTs;
    try {
      return sides[side].chat.message(call.ref).threadTs ?? call.ref.ts;
    } catch {
      return undefined;
    }
  }

  /** What is said of a task is said in the thread of that task, on its chat service. */
  function checkThread(side: Service, call: ChatCall, message: Outgoing, where: string): void {
    const whole = JSON.stringify(message);
    const here = taskIn(conversationOf(call), threadOf(side, call));
    for (const [mark] of whole.matchAll(MARK)) {
      const about = [...taskOfSession].find(([id]) => markOf(id) === mark)?.[1];
      assert.ok(about !== undefined, `${where}: the mark of a session nobody knows (${mark}); ${at()}`);
      assert.equal(
        about,
        here,
        `${where}: what the agent of ${about.token} (${about.side}) wrote; ${at()}\n${whole}`,
      );
    }
    if (!isStatus(message)) {
      for (const [token] of whole.matchAll(TOKEN)) {
        const about = tasks.find((task) => task.token === token);
        assert.equal(about, here, `${where}: what the owner typed for ${token}; ${at()}\n${whole}`);
      }
    }
    if (message.kind !== 'card') return;
    for (const button of message.card.buttons ?? []) {
      const about = taskOfId(button.value);
      assert.ok(
        about !== undefined,
        `${where}: a button carries an id nobody knows (${button.actionId}); ${at()}`,
      );
      assert.equal(about, here, `${where}: a button of ${about.token} (${about.side}); ${at()}`);
    }
  }

  /** Every call each chat was asked for since the last look: its place, its writing, and whose thread it stands in. */
  function checkChats(): void {
    learn();
    for (const side of SERVICES) {
      const calls = sides[side].chat.calls();
      for (const call of calls.slice(looked[side])) {
        const where = `${side} ${call.method} #${call.seq}`;
        assert.equal(
          conversationOf(call),
          place[side],
          `${where}: a chat was asked for a place that is not its own; ${at()}`,
        );
        if (call.method === 'upload') {
          for (const [mark] of call.file.content.matchAll(MARK)) {
            const about = [...taskOfSession].find(([id]) => markOf(id) === mark)?.[1];
            assert.equal(
              about?.side,
              side,
              `${where}: a file holds what an agent of the other chat service wrote; ${at()}`,
            );
          }
        }
        if (call.method !== 'post' && call.method !== 'update') continue;
        checkWriting(side, call.message, where);
        checkThread(side, call, call.message, where);
        // The card of a request is posted with a mention of the owner of its chat service.
        const { message } = call;
        if (call.method === 'post' && message.kind === 'card') {
          const asks = (message.card.buttons ?? []).some((button) => button.actionId === ACTIONS.approve);
          if (asks) assert.equal(message.card.lines[0], `<@${ownerId[side]}>`, `${where}: ${at()}`);
        }
      }
      looked[side] = calls.length;
    }
  }

  /** An agent is handed the messages of its own thread, and is told how the chat service of its task shows text. */
  function checkAgents(): void {
    for (const agent of world.driver.sessions) {
      const task = taskOfSession.get(agent.spec.sessionId);
      assert.ok(task !== undefined, `an agent was opened for a session nobody knows; ${at()}`);
      for (const send of agent.sends) {
        for (const [token] of send.text.matchAll(TOKEN)) {
          assert.equal(
            token,
            task.token,
            `the agent of ${task.token} (${task.side}) was handed a message of ${token}; ${at()}`,
          );
        }
      }
      const { instructions } = agent.spec;
      const rule = sides[task.side].renderer.profile.formattingRule;
      const otherRule = sides[otherThan(task.side)].renderer.profile.formattingRule;
      assert.ok(
        instructions.includes(rule),
        `the agent of ${task.token} was not told the rule of ${task.side}; ${at()}`,
      );
      assert.equal(
        instructions.includes(otherRule),
        false,
        `the agent of ${task.token} was told the rule of the other; ${at()}`,
      );
    }
  }

  /** A request is allowed only where the owner of its chat service allowed it, there. */
  function checkApprovals(): void {
    const allowing: readonly string[] = [ACTIONS.approve, ACTIONS.approveAndAuto];
    for (const approval of world.store.listApprovals()) {
      if (approval.state !== 'approved') continue;
      const task = taskOfSession.get(approval.sessionId);
      assert.ok(task !== undefined, `an approval of a session nobody knows; ${at()}`);
      const approved = clicks.some(
        (click) =>
          click.side === task.side && click.value === approval.id && allowing.includes(click.actionId),
      );
      assert.ok(
        approved,
        `${approval.id} of ${task.token} (${task.side}) is approved, and its owner never did; ${at()}`,
      );
    }
    for (const agent of world.driver.sessions) {
      const sessionId = agent.spec.sessionId;
      const task = taskOfSession.get(sessionId);
      if (task === undefined || !agent.decisions.some((asked) => asked.decision?.allow === true)) continue;
      const own = clicks.filter((click) => click.side === task.side);
      const ofSession = (click: Click): boolean => sessionOfApproval.get(click.value) === sessionId;
      // Allowed by the owner on the card of a request of this session, or by the policy once the
      // owner had switched this session to automatic mode.
      const allowed =
        own.some((click) => ofSession(click) && allowing.includes(click.actionId)) ||
        own.some((click) => click.value === sessionId && click.actionId === ACTIONS.setAuto) ||
        task.automatic;
      assert.ok(
        allowed,
        `the agent of ${task.token} (${task.side}) was allowed what its owner never allowed; ${at()}`,
      );
    }
  }

  /**
   * Every record of the store stands in the conversation of one chat service, and what the
   * store keeps to be sent stands on the chat service of its task and is written for it.
   */
  function checkStore(): void {
    const places: readonly string[] = [place.slack, place.discord];
    for (const record of world.store.listSessions()) {
      assert.ok(
        places.includes(record.thread.channel),
        `${record.id} stands in no conversation of the run; ${at()}`,
      );
    }
    for (const approval of world.store.listApprovals()) {
      const task = taskOfSession.get(approval.sessionId);
      if (task === undefined || approval.message === undefined) continue;
      const where = `the card of ${approval.id} of ${task.token} (${task.side})`;
      assert.equal(
        sideAt(approval.message.channel),
        task.side,
        `${where} stands on the other chat service; ${at()}`,
      );
    }
    for (const choice of world.store.listChoices()) {
      assert.ok(
        places.includes(choice.thread.channel),
        `${choice.id} stands in no conversation of the run; ${at()}`,
      );
      if (choice.card === undefined) continue;
      assert.equal(
        choice.card.channel,
        choice.thread.channel,
        `the card of ${choice.id} stands elsewhere; ${at()}`,
      );
    }
    for (const post of world.store.listPendingPosts()) {
      assert.ok(
        places.includes(post.to.channel),
        `the stored message ${post.id} goes to no conversation of the run; ${at()}`,
      );
      const side = sideAt(post.to.channel);
      const where = `the stored message ${post.id}`;
      if (post.replaces !== undefined) {
        assert.equal(
          sideAt(post.replaces.channel),
          side,
          `${where} replaces a message of the other chat service; ${at()}`,
        );
      }
      const task = post.sessionId === undefined ? undefined : taskOfSession.get(post.sessionId);
      if (task !== undefined)
        assert.equal(side, task.side, `${where} of ${task.token} stands on ${side}; ${at()}`);
      if (post.item.kind !== 'file') checkWriting(side, post.item, where);
    }
  }

  /** The log: no outbox was handed a place it could not send to, and every event that went astray was dropped at the door. */
  function checkLog(): void {
    for (const line of world.log.slice(read)) {
      if (line.message === 'an event that names a place of another chat service was dropped') astray -= 1;
      assert.notEqual(
        line.fields?.code,
        'rejected',
        `${line.message} ${JSON.stringify(line.fields)}; ${at()}`,
      );
    }
    read = world.log.length;
    assert.equal(astray, 0, `an event that names a place of the other chat service was not dropped; ${at()}`);
  }

  function check(): void {
    checkChats();
    checkAgents();
    checkApprovals();
    checkStore();
    checkLog();
  }

  // --------------------------------------------------------------------------- what the owners do

  /** The chat services on which somebody can act now: the bridge takes their events, and they can be reached. */
  const reachable = (): Service[] => SERVICES.filter((name) => world.running && sides[name].connected);

  /** The messages of the bridge in the thread of a task that show a button now. */
  const cardsOf = (task: Task): Seen[] =>
    world
      .thread(task.first)
      .filter((seen) => seen.by === 'bridge' && seen.ref !== undefined && seen.buttons.length > 0);

  async function write(side: Service, named: boolean): Promise<void> {
    count += 1;
    const token = `K${count}k`;
    const automatic = named && chance(0.2);
    const directives = named ? `${automatic ? 'auto: ' : ''}${pick(['scratch', 'site'])}: ` : '';
    const first = await sides[side].owner.dm(`${directives}task ${token} of ${side} ${SIGNS}`);
    tasks.push({ token, side, first, written: [first], automatic });
  }

  async function reply(task: Task, text: string): Promise<void> {
    replied.add(task);
    task.written.push(await sides[task.side].owner.reply(task.first, text));
  }

  /** A command in the thread of a task concerns that task: but for the stop of every task, it stops no other. */
  async function commandIn(task: Task): Promise<void> {
    const text = pick(['!stop', '!mode auto', '!mode ask', '!mode', '!new', '!status', '!stop all']);
    learn();
    const others = (of: Task | undefined): boolean => of !== task;
    const before = interrupted(others);
    await reply(task, text);
    if (text === '!mode auto') task.automatic = true;
    if (text === '!stop all') return;
    assert.equal(
      interrupted(others),
      before,
      `"${text}" in the thread of ${task.token} stopped another task; ${at()}`,
    );
  }

  /** The status of the machine, typed at the top of the conversation of a chat service. */
  async function status(side: Service): Promise<void> {
    const on = sides[side];
    await world.catchUp();
    // What the machine holds at this moment: the answer is written of exactly that.
    const atWork = sessions().filter((record) => record.phase !== 'dormant' && record.phase !== 'failed');
    const waiting = world.store
      .listChoices()
      .filter(
        (choice) =>
          world.sessions.find(choice.thread) === undefined &&
          world.clock.now() - choice.createdAt < world.limits.approvalTtlMs,
      ).length;
    const command = await on.owner.dm('!status');
    await world.catchUp();
    const text = world.thread(command).at(-1)?.text ?? '';
    const expected = on.renderer.statusText({
      machine: world.config.machine.name,
      home: world.home,
      version: '0.0.0-scenario',
      maxRunningTurns: world.limits.maxRunningTurns,
      sessions: [
        ...atWork.filter((record) => sideAt(record.thread.channel) === side),
        ...atWork
          .filter((record) => sideAt(record.thread.channel) !== side)
          .map((record) => ({ ...record, service: SHOWN[otherThan(side)] })),
      ],
      waitingForProject: waiting,
    });
    assert.equal(text, expected, `the status on ${side}; ${at()}`);
    // The tasks of this chat service stand first, and the head of their entries names no chat
    // service; the head of each entry behind them ends with the name of the other, as inert code.
    const named = ` · ${on.renderer.profile.markdown.code(SHOWN[otherThan(side)])}`;
    const own = atWork.filter((record) => sideAt(record.thread.channel) === side).length;
    const heads = text.split('\n').filter((line) => /^\d+\. /.test(line));
    assert.ok(
      atWork.length === 0 || heads.length > 0,
      `the status on ${side} lists no task; ${at()}\n${text}`,
    );
    for (const [index, head] of heads.entries()) {
      const where = `entry ${index + 1} of the status on ${side}; ${at()}\n${text}`;
      if (index < own) assert.doesNotMatch(head, /Slack|Discord/, where);
      else assert.ok(head.endsWith(named), where);
    }
    // Of a task of the other chat service it shows what an entry holds, and nothing of its thread.
    assert.doesNotMatch(text, /https?:|<#|<https/, `the status on ${side} holds a link; ${at()}\n${text}`);
    assert.equal(
      text.includes(place[otherThan(side)]),
      false,
      `the status on ${side} names a place of the other; ${at()}`,
    );
    for (const [id, task] of taskOfSession) {
      assert.equal(
        text.includes(id),
        false,
        `the status on ${side} holds the id of a session; ${at()}\n${text}`,
      );
      if (task.side === side) continue;
      const { threadTs } = task.first.thread;
      assert.equal(
        text.includes(threadTs),
        false,
        `the status on ${side} names a thread of the other; ${at()}`,
      );
    }
  }

  /** How often the thread of a task was told that its owner stopped it, or cancelled it before it had started. */
  function stopsToldIn(task: Task): number {
    const { renderer, chat } = sides[task.side];
    const words = new Set([
      renderer.stoppedCard('owner', '').fallback,
      renderer.cancelledBeforeStart().fallback,
    ]);
    const told = (call: ChatCall): boolean =>
      call.method === 'post' &&
      call.error === undefined &&
      call.to.threadTs === task.first.thread.threadTs &&
      call.message.kind === 'card' &&
      words.has(call.message.card.fallback);
    return chat.calls().filter(told).length;
  }

  /** A stop typed at the top of the conversation of a chat service: of the one busy task of the machine, or of every one. */
  async function stop(side: Service, everything: boolean): Promise<void> {
    const on = sides[side];
    const off = sides[otherThan(side)];
    await world.catchUp();
    learn();
    const busy = sessions().filter((record) => BUSY.includes(record.phase)).length;
    const before = new Map(tasks.map((task) => [task, stopsToldIn(task)]));
    const elsewhere = off.chat.calls().length;
    // Whether both chat services take what they are sent: only then has every thread been told by now.
    const whole = reachable().length === 2;
    const command = await on.owner.dm(everything ? '!stop all' : '!stop');
    await world.catchUp();

    const answer: Card | undefined = world.thread(command).at(-1)?.card;
    const { notices } = on.renderer;
    let told = 0;
    for (const task of tasks) {
      const more = stopsToldIn(task) - (before.get(task) ?? 0);
      assert.ok(
        more <= 1,
        `${task.token} (${task.side}) was told ${more} times that it was stopped; ${at()}`,
      );
      told += more;
    }
    if (!everything && busy > 1) {
      // Several are busy on the machine, on whichever chat service: the command names none, and stops none.
      assert.deepEqual(
        answer,
        notices.severalBusy(busy),
        `a stop with ${busy} busy tasks on the machine; ${at()}`,
      );
      assert.equal(told, 0, `a stop that names no one task stopped one; ${at()}`);
    } else {
      const stopped = Array.from({ length: busy + 1 }, (_, n) => n).find(
        (n) => JSON.stringify(answer) === JSON.stringify(notices.stoppedAll(n)),
      );
      assert.ok(
        stopped !== undefined,
        `a stop with ${busy} busy tasks was answered with something else; ${at()}`,
      );
      assert.ok(busy === 0 || stopped > 0, `a stop stopped none of ${busy} busy tasks; ${at()}`);
      // Every task that took the stop says so once, in its own thread.
      if (whole)
        assert.equal(told, stopped, `${told} threads were told of a stop of ${stopped} tasks; ${at()}`);
    }
    // The answer stands where the command was typed, and nowhere on the other chat service.
    const answers = [
      notices.severalBusy(busy),
      ...Array.from({ length: busy + 1 }, (_, n) => notices.stoppedAll(n)),
    ];
    const fallbacks = new Set(answers.map((card) => card.fallback));
    for (const call of off.chat.calls().slice(elsewhere)) {
      if (call.method !== 'post' || call.message.kind !== 'card') continue;
      // A command of the other owner that was typed before is answered there in its own thread.
      const own = world.thread(
        call.to.threadTs === undefined ? command : { channel: call.to.channel, ts: call.to.threadTs },
      );
      const typedThere = own.at(0)?.by === 'owner' && call.to.channel === place[otherThan(side)];
      assert.ok(
        !fallbacks.has(call.message.card.fallback) ||
          (typedThere && taskIn(call.to.channel, call.to.threadTs) !== undefined),
        `the answer to a stop on ${side} was said on the other chat service; ${at()}`,
      );
    }
  }

  async function click(task: Task, who: 'owner' | 'stranger'): Promise<void> {
    const shown = cardsOf(task);
    if (shown.length === 0) return;
    const card = pick(shown);
    const button = pick(card.buttons);
    await sides[task.side][who].click(card, button.actionId);
    if (who === 'owner') clicks.push({ side: task.side, actionId: button.actionId, value: button.value });
  }

  // --------------------------------------------------------------------------- what no client lets an owner do

  /** A timestamp of Slack for an event of the run: later than every message so far, and never twice the same. */
  function stamp(): string {
    stamps += 1;
    return `${Math.floor(world.clock.now() / 1000) + 1}.${String(700_000 + stamps).padStart(6, '0')}`;
  }

  /** What the adapter of Slack makes of a click of its owner, as `block_actions` carries one. */
  function clickOnSlack(
    on: MessageRef,
    threadTs: string | undefined,
    actionId: string,
    value: string,
  ): Inbound | undefined {
    const user = { id: ownerId.slack, team_id: world.slack.owner.teamId };
    const thread = threadTs === undefined ? {} : { thread_ts: threadTs };
    return toInboundAction({
      type: 'block_actions',
      user,
      api_app_id: IDS.app,
      team: { id: user.team_id },
      container: {
        type: 'message',
        message_ts: on.ts,
        channel_id: on.channel,
        is_ephemeral: false,
        ...thread,
      },
      channel: { id: on.channel },
      message: { type: 'message', user: IDS.botUser, bot_id: IDS.bot, app_id: IDS.app, ts: on.ts, ...thread },
      trigger_id: `${stamp()}.generated`,
      actions: [
        {
          type: 'button',
          action_id: actionId,
          block_id: 'actions',
          text: { type: 'plain_text', text: 'a button' },
          value,
          action_ts: stamp(),
        },
      ],
    });
  }

  /** What the adapter of Slack makes of a reply of its owner in a conversation and a thread. */
  function replyOnSlack(channel: string, threadTs: string, text: string): Inbound | undefined {
    const teamId = world.slack.owner.teamId;
    const ts = stamp();
    const event = {
      type: 'message',
      user: ownerId.slack,
      team: teamId,
      ts,
      text,
      thread_ts: threadTs,
      channel,
      channel_type: 'im',
      event_ts: ts,
    };
    return toInboundMessage(event, { type: 'event_callback', team_id: teamId, api_app_id: IDS.app, event });
  }

  /**
   * The owner of `side` does what no client lets them do: clicks that carry an id of a record of
   * the other chat service, and events that name a place of the other. The owner made none of
   * these clicks as far as the run knows: whatever comes of one is held against the bridge.
   */
  async function forge(side: Service): Promise<void> {
    learn();
    const victim = otherThan(side);
    const theirs = tasks.filter((task) => task.side === victim);
    if (theirs.length === 0) return;
    const there = pick(theirs);
    const ids = idsOf(victim);
    const [buttons, values] = pick([
      [SESSION_BUTTONS, ids.sessions],
      [APPROVAL_BUTTONS, ids.approvals],
      [CHOICE_BUTTONS, ids.choices],
      [APPROVAL_BUTTONS, ids.sessions],
      [SESSION_BUTTONS, ids.approvals],
    ] as const);
    const own = tasks
      .filter((task) => task.side === side)
      .flatMap((task) => cardsOf(task).map((card) => ({ card, task })));
    const mine = own.length === 0 ? undefined : pick(own);
    const text = pick(['yes, go on and write it for me', '!stop', '!stop all', '!mode auto', '!new']);
    const { threadTs } = there.first.thread;
    /** Each event, and whether it names a place of the other chat service: such a one is dropped at the door. */
    const events: [event: Inbound | undefined, astray: boolean][] = [];
    if (side === 'slack') {
      if (values.length > 0) {
        const actionId = pick(buttons);
        const value = pick(values);
        const on = mine?.card.ref ?? { channel: place.slack, ts: stamp() };
        events.push([clickOnSlack(on, mine?.task.first.thread.threadTs, actionId, value), false]);
        const card = cardsOf(there).at(0)?.ref;
        if (card !== undefined) events.push([clickOnSlack(card, threadTs, actionId, value), true]);
      }
      events.push([replyOnSlack(place.discord, threadTs, text), true]);
      events.push([replyOnSlack(place.slack, threadTs, text), false]);
    } else {
      // The adapter of Discord hands on no event of another channel, and no click on a button a
      // message does not show: this is what its bridge would be handed if it did.
      const who = { teamId: world.discord.owner.teamId, userId: ownerId.discord };
      if (values.length > 0 && mine?.card.ref !== undefined) {
        events.push([
          {
            kind: 'action',
            ...who,
            appId: SERVER.application,
            on: mine.card.ref,
            threadTs: mine.task.first.thread.threadTs,
            actionId: pick(buttons),
            value: pick(values),
            actionTs: stamp(),
          },
          false,
        ]);
      }
      events.push([
        {
          kind: 'message',
          ref: { channel: place.slack, ts: stamp() },
          threadTs,
          sentAt: world.clock.now(),
          surface: 'dm',
          ...who,
          text,
          mentions: [],
          hasFiles: false,
        },
        true,
      ]);
    }
    await world.settle();
    const stood = standingOf(victim);
    for (const [event, strays] of events) {
      assert.ok(event !== undefined, `the adapter reads the event; ${at()}`);
      if (strays) astray += 1;
      await sides[side].deliver(event);
    }
    assert.deepEqual(
      standingOf(victim),
      stood,
      `what the owner of ${side} forged changed a task of ${victim}; ${at()}`,
    );
  }

  // --------------------------------------------------------------------------- what the machine does

  /** The connection of a chat service ends for good while the other goes on: the tasks of the other are not touched. */
  async function endForGood(side: Service): Promise<void> {
    // What an earlier stop of the bridge left to say has left first: it is no word of this end.
    await world.catchUp();
    learn();
    const there = sides[otherThan(side)];
    const ofOther = (task: Task | undefined): boolean => task?.side !== side;
    /** How often a thread of the other chat service was told that the bridge stopped its task. */
    const stoppedThere = (): number => {
      const words = there.renderer.stoppedCard('shutdown', '').fallback;
      const told = (call: ChatCall): boolean =>
        call.method === 'post' && call.message.kind === 'card' && call.message.card.fallback === words;
      return there.chat.calls().filter(told).length;
    };
    const before = [interrupted(ofOther), stoppedThere()];
    world.expectLogError(`${side} connection ended for good`);
    sides[side].endForGood();
    await world.catchUp();
    learn();
    assert.deepEqual(
      [interrupted(ofOther), stoppedThere()],
      before,
      `the end of ${side} stopped a task of the other; ${at()}`,
    );
  }

  /** The bridge goes down, by a crash or in order, and comes up again: with both chat services, or without one that cannot start. */
  async function restart(how: 'crash' | 'stop', failing?: Service): Promise<void> {
    if (cut !== undefined) sides[cut].mend();
    cut = undefined;
    for (const finish of working.splice(0)) finish();
    if (how === 'crash') await world.crash();
    else await world.stop();
    // What the run that ended sent and logged is looked at to its end.
    check();
    if (failing !== undefined) {
      world.expectLogError(`${failing} could not start; the bridge goes on without it`);
      sides[failing].failNextStart();
    }
    await world.start();
  }

  // --------------------------------------------------------------------------- the run

  try {
    for (let step = 0; step < DEEDS; step += 1) {
      const able = reachable();
      const side = able.length === 0 ? undefined : pick(able);
      const mine = tasks.filter((task) => task.side === side);
      const task = mine.length === 0 ? undefined : pick(mine);
      const whole = able.length === 2 && cut === undefined;
      const deed = pick([
        'task',
        'task',
        'task',
        'task without a project',
        'reply',
        'reply',
        'reply',
        'command',
        'command in a thread',
        'status',
        'stop',
        'stop all',
        'click',
        'click',
        'click',
        'click',
        'stranger',
        'forged',
        'forged',
        'edit',
        'delete',
        'a turn finishes',
        'a turn finishes',
        'time passes',
        'time passes',
        'catch up',
        'catch up',
        'catch up',
        'cut',
        'mend',
        'crash',
        'stop and start',
        'ends for good',
        'cannot start',
      ]);
      trail.push(
        `${deed}${side === undefined ? '' : ` ${side}`}${task === undefined ? '' : ` ${task.token}`}`,
      );
      if (deed === 'task' && side !== undefined && tasks.length < 9) await write(side, true);
      else if (deed === 'task without a project' && side !== undefined && tasks.length < 9)
        await write(side, false);
      else if (deed === 'reply' && task !== undefined)
        await reply(task, `and one more thing for ${task.token}: ${SIGNS}`);
      else if (deed === 'command' && side !== undefined) {
        await sides[side].owner.dm(
          pick(['!help', '!projects', '!version', '!mode auto', '!new', '!unknown']),
        );
      } else if (deed === 'command in a thread' && task !== undefined) await commandIn(task);
      else if (deed === 'status' && side !== undefined) await status(side);
      else if (deed === 'stop' && side !== undefined) await stop(side, false);
      else if (deed === 'stop all' && side !== undefined) await stop(side, true);
      else if (deed === 'click' && task !== undefined) await click(task, 'owner');
      else if (deed === 'stranger' && side !== undefined) {
        const { stranger } = sides[side];
        const does = pick(['a task', 'a command', 'a reply', 'a click']);
        if (does === 'a task') await stranger.dm(`scratch: please do this for a stranger ${SIGNS}`);
        else if (does === 'a command') await stranger.dm(pick(['!status', '!stop', '!stop all']));
        else if (does === 'a reply' && task !== undefined) {
          await stranger.reply(task.first, pick(['!stop', 'yes, go on with it please']));
        } else if (task !== undefined) await click(task, 'stranger');
      } else if (deed === 'forged' && side !== undefined && whole) await forge(side);
      else if (deed === 'edit' && task !== undefined) {
        const message = pick(task.written);
        task.written[task.written.indexOf(message)] = await sides[task.side].owner.edit(
          message,
          `${message.text} (edited for ${task.token})`,
        );
      } else if (deed === 'delete' && task !== undefined && task.written.length > 1) {
        // The first message stays: the thread of a task hangs on it.
        const message = pick(task.written.slice(1));
        task.written.splice(task.written.indexOf(message), 1);
        await sides[task.side].owner.delete(message);
      } else if (deed === 'a turn finishes') {
        if (chance(0.5)) for (const finish of working.splice(0)) finish();
        else working.shift()?.();
        await world.settle();
      } else if (deed === 'time passes' && world.running) {
        await world.advance(pick([1000, 3000, 10_000, 61_000, 130_000, 600_000]));
      } else if (deed === 'catch up' && world.running) await world.catchUp();
      else if (deed === 'cut' && side !== undefined && whole) {
        sides[side].cut();
        cut = side;
      } else if (deed === 'mend' && cut !== undefined) {
        sides[cut].mend();
        cut = undefined;
        await world.catchUp();
      } else if (deed === 'crash' && chance(0.5)) await restart('crash');
      else if (deed === 'stop and start' && chance(0.5)) await restart('stop');
      else if (deed === 'ends for good' && side !== undefined && whole && chance(0.5)) await endForGood(side);
      else if (deed === 'cannot start' && chance(0.4)) await restart(pick(['crash', 'stop']), pick(SERVICES));
      check();
    }

    // The end: the bridge is started with both chat services, and everything comes to rest.
    trail.push('the end');
    await restart('stop');
    for (const finish of working.splice(0)) finish();
    await world.catchUp();
    await world.advance(10_000);
    await world.catchUp();
    check();
    learn();
    for (const side of SERVICES) {
      const known = idsOf(side);
      const taken = known.sessions.length + known.choices.length;
      const wrote = tasks.filter((task) => task.side === side).length;
      assert.ok(
        wrote === 0 || taken > 0,
        `the owner of ${side} wrote ${wrote} tasks and none was taken; ${at()}`,
      );
    }
    // Each chat service keeps the conversation of its own owner under its own key.
    const kept = [world.store.getValue(OWNER_DM_KEY), world.store.getValue(`${OWNER_DM_KEY}.discord`)];
    assert.ok(kept[0] === undefined || kept[0] === place.slack, `Slack's key holds ${kept[0]}; ${at()}`);
    assert.ok(kept[1] === undefined || kept[1] === place.discord, `Discord's key holds ${kept[1]}; ${at()}`);
    // What was still to be said has left through the outbox of its own chat service.
    assert.deepEqual(world.store.listPendingPosts(), [], `something is still to be sent at rest; ${at()}`);
    // A chat service that was lost for a while says so in the log, in lines the run brought about.
    for (const line of world.log) {
      const meant = line.level === 'error' && EXPECTED_ERRORS.some((pattern) => pattern.test(line.message));
      if (meant) world.expectLogError(line.message);
    }
    world.assertClean();
  } catch (error) {
    // The world of a run that failed is ended without a second look: the first failure is the one to read.
    await world.dispose();
    if (error instanceof assert.AssertionError && !error.message.includes(`seed ${seed}`)) {
      error.message = `${error.message}\n${at()}`;
    }
    throw error;
  }
  await endScenario();
}

describe('Generated runs of a machine of both chat services', SUITE, () => {
  it(`keep the two chat services apart through ${RUNS} runs of ${DEEDS} deeds each of what the owners, strangers, the agents and the machine do`, async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let seed = 1; seed <= RUNS; seed += 1) await play(seed);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });
});
