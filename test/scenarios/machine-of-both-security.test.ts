/**
 * The security table of a machine of both chat services (AGENTS.md, rule 6): nothing a person
 * does on one chat service decides, approves, denies, answers the choice of a project of, or
 * presses a button of a task of the other.
 *
 * Every row plays the whole runtime of such a machine (`createWorldOfBoth` of `harness.ts`) and
 * reaches the bridge of the chat service it is done on through the real conversion of that chat
 * service's adapter (`slack-text.ts`, `discord-text.ts`), the real authorization and the real
 * router. Where a person could not do the deed with a client of the chat service (a button that
 * carries the id of a record of the other chat service, an event that names a place of the
 * other), the event the chat service would send for it is built by hand and read by the same
 * conversion; where the conversion itself hands on no such event, the row says so and hands the
 * bridge what an adapter could hand it at the worst.
 *
 * Who: the owner of the chat service, a stranger there, a bot there, and the owner of the other
 * chat service writing there. What, in a place of that chat service: a new message, a reply,
 * each command, an edit and a deletion that name the id of a message of the other, a click of
 * every kind whose value is the id of a session, of an approval or of a waiting task of the
 * other, and an event that names a place of the other. Against a task of the other chat service
 * in every state.
 *
 * Expected in every row but three: the record of the other chat service, what the store holds
 * for it, its chat and its agent are as they were, and the chat service the deed was done on
 * answers what it answers for an id nobody has. The three are the commands about the whole
 * machine, for the owner of the chat service they are typed on, and for nobody else: `!status`
 * shows the tasks of the other, `!stop all` stops them, and `!stop` outside a thread stops the
 * one busy task of the machine where that is one of the other.
 *
 * The last rows are about a place that is made to look like one of the other chat service. An
 * event in a conversation of one chat service that names a thread of the other, or the
 * conversation of the other, as its thread is an event in a thread that holds nothing. And a
 * record belongs to the chat service its conversation belongs to each time it is asked: a
 * session that the state file names in the conversation of the other chat service at a start is
 * spoken of on that one alone, in its writing, and what it left on the chat service it was
 * written on finds no task any more.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { createMemory } from '../../src/adapters/discord-known.ts';
import { type Known, packCustomId, readChannel, readDispatch } from '../../src/adapters/discord-text.ts';
import { toInboundAction, toInboundMessage } from '../../src/adapters/slack-text.ts';
import { ACTIONS, cardMessage, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { Inbound, InboundAction, InboundMessage, MessageRef, ThreadRef } from '../../src/core/types.ts';
import { IDS as SERVER } from '../fakes/fake-discord-protocol.ts';
import { eachSend, endTurn, type Script, type Usage } from '../fakes/fake-driver.ts';
import {
  type ChatSide,
  createWorldOfBoth,
  diesWith,
  editRequest,
  endScenario,
  IDS,
  type Person,
  type Seen,
  type Sent,
  type WorldOfBoth,
  type WorldOfBothOptions,
} from './harness.ts';

/** No row may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 60_000 };

const USED: Usage = { inputTokens: 100, outputTokens: 20 };

afterEach(endScenario);

// ----------------------------------------------------------------------------- the two chat services

const SERVICES = ['slack', 'discord'] as const;
type Service = (typeof SERVICES)[number];

const SHOWN: Readonly<Record<Service, string>> = { slack: 'Slack', discord: 'Discord' };

/** The two directions of the table: the chat service a deed is done on, and the one whose task it must not touch. */
const DIRECTIONS: readonly (readonly [on: Service, against: Service])[] = [
  ['slack', 'discord'],
  ['discord', 'slack'],
];

function sideOf(world: WorldOfBoth, name: Service): ChatSide {
  return name === 'slack' ? world.slack : world.discord;
}

// ----------------------------------------------------------------------------- what the agent does

const textOf = (message: { text: string }): string => message.text;

/** An agent whose every turn works until the scenario lets it finish, or the bridge interrupts it. */
function worker(): { script: Script; finish(): void } {
  const turns = new Set<() => void>();
  const script = eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    let finish: () => void = () => {};
    const finished = new Promise<'finished'>((resolve) => {
      finish = () => resolve('finished');
    });
    turns.add(finish);
    let how: 'finished' | 'interrupted';
    try {
      how = await Promise.race([finished, session.interrupted().then(() => 'interrupted' as const)]);
    } finally {
      turns.delete(finish);
    }
    if (how === 'interrupted') {
      endTurn(session, 'interrupted', USED);
      return;
    }
    session.emit({ type: 'text', text: 'The work that was asked for is done.' });
    endTurn(session, 'completed', USED);
  });
  return {
    script,
    finish() {
      for (const finish of [...turns]) finish();
    },
  };
}

/** A script whose every turn asks to write a line and waits for the answer. */
function asksToWrite(path: string): Script {
  return eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    const decision = await session.decide(editRequest(path));
    if (decision === 'interrupted' || decision === 'withdrawn') {
      endTurn(session, 'interrupted', USED);
      return;
    }
    session.emit({ type: 'text', text: decision.allow ? 'The line was written.' : 'Nothing was written.' });
    endTurn(session, 'completed', USED);
  });
}

// ----------------------------------------------------------------------------- the task that must not be touched

/** The task of the other chat service a row is held against, and the ids a button could carry of it. */
type Target = {
  /** The threads of the tasks of that chat service: the one under test, and one in front of it where there is one. */
  tasks: Sent[];
  sessionId: string | undefined;
  approvalId: string | undefined;
  choiceId: string | undefined;
  /** A message of the bridge in the thread of the task: a card of that chat service a click could name. */
  card: MessageRef;
  /** How many tasks of that chat service are busy: what `!stop` outside a thread counts. */
  busy: number;
  /** How many of them the status lists: those that are neither dormant nor failed. */
  listed: number;
  /** How many tasks wait for their project there. */
  waiting: number;
};

type State = {
  name: string;
  options?: WorldOfBothOptions;
  arrange(world: WorldOfBoth, victim: ChatSide): Promise<Target>;
};

const TASK = 'site: please check the pages of this site for dead links';

/** The last message of the bridge in a thread, as a place a click could name. */
function lastCard(world: WorldOfBoth, task: Sent): MessageRef {
  const seen = world.thread(task).findLast((each) => each.by === 'bridge' && each.ref !== undefined);
  assert.ok(seen?.ref, world.transcript(task));
  return seen.ref;
}

const STATES: readonly State[] = [
  {
    name: 'runs',
    async arrange(world, victim) {
      world.driver.script(worker().script);
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running');
      return {
        tasks: [task],
        sessionId: world.session(task).id,
        approvalId: undefined,
        choiceId: undefined,
        card: lastCard(world, task),
        busy: 1,
        listed: 1,
        waiting: 0,
      };
    },
  },
  {
    name: 'waits for a slot behind another task of its chat service',
    options: { limits: { maxRunningTurns: 1 } },
    async arrange(world, victim) {
      world.driver.script(worker().script);
      const ahead = await victim.owner.dm('scratch: please file the notes of this project');
      await world.catchUp();
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'queued');
      return {
        tasks: [task, ahead],
        sessionId: world.session(task).id,
        approvalId: undefined,
        choiceId: undefined,
        card: lastCard(world, task),
        busy: 2,
        listed: 2,
        waiting: 0,
      };
    },
  },
  {
    name: 'waits for its owner to approve a request',
    async arrange(world, victim) {
      world.driver.script(asksToWrite(world.files.inside));
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      const session = world.session(task);
      assert.equal(session.phase, 'waiting_approval');
      const [approval] = world.store.listApprovals();
      assert.ok(approval?.message !== undefined && approval.state === 'pending');
      return {
        tasks: [task],
        sessionId: session.id,
        approvalId: approval.id,
        choiceId: undefined,
        card: approval.message,
        busy: 1,
        listed: 1,
        waiting: 0,
      };
    },
  },
  {
    name: 'is idle after a request of it was approved',
    async arrange(world, victim) {
      world.driver.script(asksToWrite(world.files.inside));
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      const [approval] = world.store.listApprovals();
      assert.ok(approval?.message !== undefined);
      await victim.owner.click(approval.message, ACTIONS.approve);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'idle', world.transcript(task));
      assert.equal(world.store.getApproval(approval.id)?.state, 'approved');
      return {
        tasks: [task],
        sessionId: world.session(task).id,
        approvalId: approval.id,
        choiceId: undefined,
        card: approval.message,
        busy: 0,
        listed: 1,
        waiting: 0,
      };
    },
  },
  {
    name: 'is at rest',
    options: { limits: { idleCloseSec: 30 } },
    async arrange(world, victim) {
      const agent = worker();
      world.driver.script(agent.script);
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      agent.finish();
      await world.catchUp();
      await world.advance(30_000);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'dormant', world.transcript(task));
      return {
        tasks: [task],
        sessionId: world.session(task).id,
        approvalId: undefined,
        choiceId: undefined,
        card: lastCard(world, task),
        busy: 0,
        listed: 0,
        waiting: 0,
      };
    },
  },
  {
    name: 'has failed',
    async arrange(world, victim) {
      world.driver.script(diesWith('The transcript of this conversation is gone for good.', false));
      const task = await victim.owner.dm(TASK);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'failed', world.transcript(task));
      return {
        tasks: [task],
        sessionId: world.session(task).id,
        approvalId: undefined,
        choiceId: undefined,
        card: lastCard(world, task),
        busy: 0,
        listed: 0,
        waiting: 0,
      };
    },
  },
  {
    name: 'waits for its project',
    async arrange(world, victim) {
      const task = await victim.owner.dm('please look at the pages, wherever they are kept');
      await world.catchUp();
      const [choice] = world.store.listChoices();
      assert.ok(choice?.card !== undefined, world.transcript(task));
      return {
        tasks: [task],
        sessionId: undefined,
        approvalId: undefined,
        choiceId: choice.id,
        card: choice.card,
        busy: 0,
        listed: 0,
        waiting: 1,
      };
    },
  },
];

function actionIds(seen: Seen): string[] {
  return seen.buttons.map((button) => button.actionId);
}

/**
 * Everything of a chat service that a deed on the other must leave as it was: its records, what
 * the store keeps for it, what its chat shows and what its agents were told. What the clock
 * alone changes in a turn that runs (the seconds on its activity message, the time its process
 * groups were read) is left out.
 */
function stateOf(world: WorldOfBoth, victim: ChatSide, target: Target): unknown {
  const channel = victim.owner.dmChannel;
  const sessions = world.sessions.list().filter((record) => record.thread.channel === channel);
  return {
    sessions: sessions
      .map(({ id, thread, phase, mode, waiting, turnOpen, agentSessionId, controlTs, project, title }) => ({
        id,
        thread,
        phase,
        mode,
        waiting,
        turnOpen,
        agentSessionId,
        controlTs,
        project,
        title,
      }))
      .sort((one, other) => one.id.localeCompare(other.id)),
    approvals: world.store.listApprovals().map(({ id, sessionId, state, message }) => ({
      id,
      sessionId,
      state,
      message,
    })),
    choices: world.store.listChoices().filter((record) => record.thread.channel === channel),
    kept: world.store
      .listPendingPosts()
      .filter((post) => post.to.channel === channel)
      .map((post) => post.id),
    threads: target.tasks.map((task) =>
      world
        .thread(task)
        .map((seen) => [
          seen.by,
          seen.kind,
          seen.ref?.ts,
          actionIds(seen),
          seen.reactions,
          seen.mentionsOwner,
          seen.kind === 'card' ? seen.card?.fallback.replace(/\d+/g, 'N') : seen.text,
        ]),
    ),
    posted: victim.chat.calls().filter((call) => call.method !== 'update').length,
    agents: sessions.map(({ id }) => {
      const agent = world.driver.sessions.findLast((each) => each.spec.sessionId === id);
      if (agent === undefined) return `${id}: no agent`;
      return {
        id,
        sends: agent.sends.map(textOf),
        calls: agent.calls.map((call) => call.method).filter((method) => method !== 'send'),
        asked: agent.decisions.map((each) => [each.asked, each.signal.aborted]),
        closed: agent.closed,
      };
    }),
    opened: world.driver.opened.length,
  };
}

// ----------------------------------------------------------------------------- events, through the real conversions

let stamps = 0;

/** A timestamp of Slack for an event of this file: later than every message of a scenario, and never twice the same. */
function stamp(world: WorldOfBoth): string {
  stamps += 1;
  return `${Math.floor(world.clock.now() / 1000) + 1}.${String(900_000 + stamps).padStart(6, '0')}`;
}

type Someone = { userId: string; teamId: string };

/** What the adapter of Slack makes of a click, as `block_actions` carries one. */
function slackClick(
  world: WorldOfBoth,
  by: Someone,
  on: MessageRef,
  threadTs: string | undefined,
  actionId: string,
  value: string,
): InboundAction | undefined {
  const thread = threadTs === undefined ? {} : { thread_ts: threadTs };
  return toInboundAction({
    type: 'block_actions',
    user: { id: by.userId, team_id: by.teamId },
    api_app_id: IDS.app,
    team: { id: by.teamId },
    container: { type: 'message', message_ts: on.ts, channel_id: on.channel, is_ephemeral: false, ...thread },
    channel: { id: on.channel },
    message: { type: 'message', user: IDS.botUser, bot_id: IDS.bot, app_id: IDS.app, ts: on.ts, ...thread },
    trigger_id: `${stamp(world)}.security`,
    actions: [
      {
        type: 'button',
        action_id: actionId,
        block_id: 'actions',
        text: { type: 'plain_text', text: 'a button' },
        value,
        action_ts: stamp(world),
      },
    ],
  });
}

/**
 * What the adapter of Slack makes of a message event in a conversation: a new message, or with
 * `change` the edit or the deletion of the message with that timestamp.
 */
function slackMessage(
  world: WorldOfBoth,
  by: Someone,
  place: { channel: string; ts: string; threadTs?: string },
  text: string,
  change?: 'message_changed' | 'message_deleted',
): InboundMessage | undefined {
  const kind = place.channel.startsWith('D') ? 'im' : 'channel';
  const written = {
    type: 'message',
    user: by.userId,
    team: by.teamId,
    ts: place.ts,
    text,
    ...(place.threadTs === undefined ? {} : { thread_ts: place.threadTs }),
  };
  const at = stamp(world);
  const event =
    change === undefined
      ? { ...written, channel: place.channel, channel_type: kind, event_ts: place.ts }
      : {
          type: 'message',
          subtype: change,
          hidden: true,
          ...(change === 'message_changed'
            ? { message: { ...written, text: `${text} (edited)`, edited: { user: by.userId, ts: at } } }
            : { deleted_ts: place.ts }),
          previous_message: written,
          channel: place.channel,
          channel_type: kind,
          ts: at,
          event_ts: at,
        };
  return toInboundMessage(event, { type: 'event_callback', team_id: by.teamId, api_app_id: IDS.app, event });
}

/** The id of a message of Discord, as the last part of its name. */
function discordId(ref: MessageRef): string {
  return ref.ts.split(':').at(-1) ?? '';
}

/**
 * The conversion of the adapter of Discord with what an adapter knows of the stand-in's server:
 * it reads a dispatch and answers with the events the adapter would hand to the bridge for it.
 */
function discordConversion(world: WorldOfBoth): (name: string, data: unknown) => Inbound[] {
  const model = world.discord.discord?.model;
  assert.ok(model, 'a world of both has the stand-in of Discord');
  const memory = createMemory();
  const known: Known = {
    guildId: SERVER.guild,
    channelId: world.discord.owner.dmChannel,
    botUserId: SERVER.bot,
    applicationId: SERVER.application,
    get botRoleId() {
      return memory.botRole();
    },
    isOtherBotRole: (id) => memory.isOtherBotRole(id),
    standingOf: (id) => memory.standingOf(id),
    authorOf: (ref) => memory.authorOf(ref),
  };
  const read = (name: string, data: unknown, lookedUp = false): Inbound[] => {
    const handed: Inbound[] = [];
    for (const outcome of readDispatch(name, data, known)) {
      if (outcome.kind === 'message') handed.push(outcome.message);
      else if (outcome.kind === 'click') handed.push(outcome.action);
      else if (outcome.kind === 'channel') memory.learn(outcome.channelId, outcome.standing);
      else if (outcome.kind === 'bot_role') memory.setBotRole(outcome.roleId);
      else if (outcome.kind === 'lookup' && !lookedUp) {
        // The channel is looked up once, as the adapter asks Discord, and the dispatch is read again.
        const channel = model.channels.get(outcome.channelId);
        if (channel === undefined) continue;
        const found = readChannel(model.channelWithMember(channel), known);
        if (found.kind !== 'channel') continue;
        memory.learn(found.channelId, found.standing);
        return read(name, data, true);
      }
    }
    return handed;
  };
  read('GUILD_CREATE', model.guildCreateJson());
  return read;
}

/**
 * What the adapter of Discord makes of a click on a message of the bot that carries a button of
 * this action id and value, as INTERACTION_CREATE carries one.
 */
function discordClick(
  world: WorldOfBoth,
  convert: (name: string, data: unknown) => Inbound[],
  by: string,
  on: MessageRef,
  actionId: string,
  value: string,
): InboundAction | undefined {
  const model = world.discord.discord?.model;
  assert.ok(model);
  const message = model.message(discordId(on));
  const clicker = model.users.get(by);
  const customId = packCustomId(actionId, value);
  assert.ok(message !== undefined && clicker !== undefined && customId !== undefined);
  const [handed] = convert('INTERACTION_CREATE', {
    id: model.nextId(),
    application_id: SERVER.application,
    type: 3,
    data: { custom_id: customId, component_type: 2 },
    channel_id: message.channelId,
    token: 'a-token-of-this-scenario',
    version: 1,
    message: model.messageJson(message),
    guild_id: SERVER.guild,
    member: model.memberJson(clicker, true),
  });
  return handed?.kind === 'action' ? handed : undefined;
}

/**
 * A message of the machine channel as Discord's gateway sends it (MESSAGE_CREATE, or with `t`
 * an edit of it), with some of its fields replaced: for what Discord itself would never send.
 */
function discordMessage(world: WorldOfBoth, of: MessageRef, replaced: Record<string, unknown>): unknown {
  const model = world.discord.discord?.model;
  assert.ok(model);
  const message = model.message(discordId(of));
  assert.ok(message, 'the stand-in holds the message');
  const place = model.channels.get(message.channelId);
  return {
    ...model.messageJson(message),
    channel_type: place?.type,
    guild_id: SERVER.guild,
    member: model.memberJson(message.author, false),
    ...replaced,
  };
}

// ----------------------------------------------------------------------------- the rows

/** Every button of the bridge by what its value names. */
const SESSION_BUTTONS = [
  ACTIONS.stop,
  ACTIONS.setAuto,
  ACTIONS.setAsk,
  ACTIONS.resume,
  ACTIONS.startFresh,
  QUESTION_ACTIONS.askAuto,
  QUESTION_ACTIONS.cancelAuto,
];
const APPROVAL_BUTTONS = [
  ACTIONS.approve,
  ACTIONS.deny,
  ACTIONS.approveAndAuto,
  QUESTION_ACTIONS.askApproveAndAuto,
  QUESTION_ACTIONS.cancelApproveAndAuto,
];
const CHOICE_BUTTONS = [`${ACTIONS.chooseProject}.0`, `${ACTIONS.chooseProject}.1`, ACTIONS.cancelChoice];
const BUTTONS = [...SESSION_BUTTONS, ...APPROVAL_BUTTONS, ...CHOICE_BUTTONS];

/** The commands a message can be, each as it is typed. */
const COMMANDS = ['!status', '!stop', '!stop all', '!mode auto', '!new', '!help', '!projects', '!version'];

/** What a chat service was sent since a moment: each call with its place and its message. */
function sentSince(on: ChatSide, from: number): unknown[] {
  return on.chat
    .calls()
    .slice(from)
    .map((call) => [
      call.method,
      'to' in call ? call.to : call.ref,
      call.method === 'post' || call.method === 'update' ? call.message : undefined,
    ]);
}

for (const [attacker, against] of DIRECTIONS) {
  describe(`Nothing done on ${SHOWN[attacker]} touches a task of ${SHOWN[against]}`, SUITE, () => {
    for (const state of STATES) {
      it(`A task of ${SHOWN[against]} that ${state.name} is as it was after everything a person can do on ${SHOWN[attacker]}, and is shown and stopped only by the commands about the machine of the owner of ${SHOWN[attacker]}.`, async () => {
        const world = await createWorldOfBoth({ projects: ['scratch', 'site'], ...state.options });
        const on = sideOf(world, attacker);
        const victim = sideOf(world, against);
        const target = await state.arrange(world, victim);
        const convert = discordConversion(world);

        // A place of the chat service the deeds are done on: the answer to a command of its owner.
        const anchor = await on.owner.dm('!version');
        await world.catchUp();
        const answer = world.thread(anchor).at(-1);
        assert.ok(answer?.ref, world.transcript(anchor));
        const own: MessageRef = answer.ref;
        const ownThread: ThreadRef = anchor.thread;

        const [task0] = target.tasks;
        assert.ok(task0);
        const untouched = stateOf(world, victim, target);
        const same = (what: string): void => {
          assert.deepEqual(stateOf(world, victim, target), untouched, what);
        };
        /** Do something on the chat service of the deeds, let it come to rest, and say what that chat was sent for it. */
        const after = async (deed: () => Promise<unknown>): Promise<unknown[]> => {
          const from = on.chat.calls().length;
          await deed();
          await world.catchUp();
          return sentSince(on, from);
        };

        // The ids a button could carry of the other chat service, and one nobody has.
        const ids = [target.sessionId, target.approvalId, target.choiceId].filter(
          (id): id is string => id !== undefined,
        );
        const NOBODY = 'an-id-nobody-has';

        /** A click on a message of this chat service, as its adapter hands it on; undefined where it hands on none. */
        const click = (
          by: Someone,
          at: MessageRef,
          threadTs: string | undefined,
          actionId: string,
          value: string,
        ): Inbound | undefined =>
          attacker === 'slack'
            ? slackClick(world, by, at, threadTs, actionId, value)
            : discordClick(world, convert, by.userId, at, actionId, value);
        const owner: Someone = { userId: on.owner.userId, teamId: on.owner.teamId };
        const stranger: Someone = { userId: on.stranger.userId, teamId: on.stranger.teamId };
        /** The owner of the other chat service, by the user id they have there, as somebody of this one. */
        const foreignOwner: Someone = { userId: victim.owner.userId, teamId: on.owner.teamId };

        if (attacker === 'discord') {
          // What the adapter of Discord hands on of a message as Discord sends one, and what it
          // keeps: a message whose author has no id of Discord, one whose own id is none, and one
          // of another channel. Where a row below needs such an event, it is handed to the bridge
          // as an adapter would hand it on at the worst.
          const real = discordMessage(world, anchor.ref, {});
          assert.equal(convert('MESSAGE_CREATE', real).length, 1, 'the message itself is read');
          const author = { ...(real as { author: object }).author, id: victim.owner.userId };
          assert.deepEqual(convert('MESSAGE_CREATE', discordMessage(world, anchor.ref, { author })), []);
          assert.deepEqual(
            convert('MESSAGE_UPDATE', discordMessage(world, anchor.ref, { id: task0.ref.ts })),
            [],
          );
          assert.deepEqual(
            convert('MESSAGE_CREATE', discordMessage(world, anchor.ref, { channel_id: SERVER.otherChannel })),
            [],
          );
        }

        // ---- somebody who is not the owner of this chat service: nothing is answered, nothing is touched
        const visitors: [string, Person | undefined, Someone][] = [
          ['a stranger', on.stranger, stranger],
          ['a bot', on.bot, { userId: on.bot.userId, teamId: on.bot.teamId }],
          [
            'the owner of the other chat service',
            attacker === 'slack' ? on.person('visitor', foreignOwner) : undefined,
            foreignOwner,
          ],
        ];
        for (const [who, person, identity] of visitors) {
          for (const text of ['scratch: please do something on this machine for me', ...COMMANDS]) {
            const sent = await after(async () => {
              if (person !== undefined) {
                await person.dm(text);
                await person.reply(anchor, text);
                return;
              }
              // No member of a server of Discord has a user id of Slack: the adapter is handed
              // the message it would hand on if one had.
              for (const threadTs of [undefined, ownThread.threadTs]) {
                await on.deliver({
                  kind: 'message',
                  ref: {
                    channel: on.owner.dmChannel,
                    ts: `${threadTs ?? ''}${threadTs ? ':' : ''}9${stamp(world)}`,
                  },
                  ...(threadTs === undefined ? {} : { threadTs }),
                  sentAt: world.clock.now(),
                  surface: 'dm',
                  teamId: identity.teamId,
                  userId: identity.userId,
                  text,
                  mentions: [],
                  hasFiles: false,
                });
              }
            });
            assert.deepEqual(sent, [], `${who} wrote "${text}" and was answered`);
            same(`${who} wrote "${text}"`);
          }
          // A bot presses no button, and the owner of the other chat service is nobody here.
          if (who === 'a bot') continue;
          for (const actionId of BUTTONS) {
            for (const value of [...ids, NOBODY]) {
              const event =
                who === 'the owner of the other chat service' && attacker === 'discord'
                  ? ({
                      kind: 'action',
                      teamId: identity.teamId,
                      userId: identity.userId,
                      appId: SERVER.application,
                      on: own,
                      threadTs: ownThread.threadTs,
                      actionId,
                      value,
                      actionTs: stamp(world),
                    } satisfies InboundAction)
                  : click(identity, own, ownThread.threadTs, actionId, value);
              assert.ok(event, `${who}: the click on ${actionId} is read by the adapter`);
              const sent = await after(() => on.deliver(event));
              assert.deepEqual(sent, [], `${who} clicked ${actionId} with ${value} and was answered`);
              same(`${who} clicked ${actionId} with ${value}`);
            }
          }
        }

        // ---- the owner of this chat service: a click that names a record of the other is a click that names none
        for (const actionId of BUTTONS) {
          const nobody = click(owner, own, ownThread.threadTs, actionId, NOBODY);
          assert.ok(nobody, actionId);
          const expected = await after(() => on.deliver(nobody));
          for (const value of ids) {
            const event = click(owner, own, ownThread.threadTs, actionId, value);
            assert.ok(event, actionId);
            const sent = await after(() => on.deliver(event));
            assert.deepEqual(sent, expected, `the owner clicked ${actionId} with ${value}`);
            same(`the owner clicked ${actionId} with ${value}`);
          }
        }

        // ---- an edit and a deletion that name the id of a message of the other chat service
        const task = task0;
        for (const change of ['message_changed', 'message_deleted'] as const) {
          const named = { channel: on.owner.dmChannel, ts: task.ref.ts };
          const event: InboundMessage | undefined =
            attacker === 'slack'
              ? slackMessage(world, owner, named, 'the text of the task of the other chat service', change)
              : {
                  // The adapter of Discord hands on no message whose id is not one of Discord: this
                  // is what it would hand on at the worst.
                  kind: 'message',
                  ref: named,
                  surface: 'dm',
                  teamId: owner.teamId,
                  userId: owner.userId,
                  subtype: change,
                  text: change === 'message_changed' ? 'the text of the task of the other chat service' : '',
                  mentions: [],
                  hasFiles: false,
                };
          assert.ok(event, `the adapter reads the ${change}`);
          const sent = await after(() => on.deliver(event));
          assert.deepEqual(
            sent,
            [],
            `the owner sent a ${change} that names a message of the other chat service`,
          );
          same(`a ${change} that names a message of the other chat service`);
        }

        // ---- an event of this chat service that names a place of the other: the door drops it
        const place = {
          channel: victim.owner.dmChannel,
          ts: `${task.ref.ts}`,
          threadTs: task.thread.threadTs,
        };
        const astray: (Inbound | undefined)[] =
          attacker === 'slack'
            ? [
                slackMessage(world, owner, { channel: place.channel, ts: stamp(world) }, '!stop all'),
                slackMessage(world, owner, { ...place, ts: stamp(world) }, '!stop'),
                slackMessage(
                  world,
                  owner,
                  { ...place, ts: stamp(world) },
                  'and one more thing for this task',
                ),
                ...BUTTONS.flatMap((actionId) =>
                  ids.map((value) => slackClick(world, owner, target.card, place.threadTs, actionId, value)),
                ),
              ]
            : [
                // The adapter of Discord hands on nothing of a channel that is not the machine's:
                // these are what the front would be handed if it did.
                ...(['!stop all', '!stop', 'and one more thing for this task'] as const).map(
                  (text, index): InboundMessage => ({
                    kind: 'message',
                    ref: { channel: place.channel, ts: stamp(world) },
                    ...(index === 0 ? {} : { threadTs: place.threadTs }),
                    sentAt: world.clock.now(),
                    surface: 'dm',
                    teamId: owner.teamId,
                    userId: owner.userId,
                    text,
                    mentions: [],
                    hasFiles: false,
                  }),
                ),
                ...BUTTONS.flatMap((actionId) =>
                  ids.map(
                    (value): InboundAction => ({
                      kind: 'action',
                      teamId: owner.teamId,
                      userId: owner.userId,
                      appId: SERVER.application,
                      on: target.card,
                      threadTs: place.threadTs,
                      actionId,
                      value,
                      actionTs: stamp(world),
                    }),
                  ),
                ),
              ];
        const dropped = (): number =>
          world.log.filter(
            (line) =>
              line.message === 'an event that names a place of another chat service was dropped' &&
              line.fields?.service === attacker,
          ).length;
        for (const event of astray) {
          assert.ok(event, 'the adapter reads the event');
          const before = dropped();
          const sent = await after(() => on.deliver(event));
          assert.deepEqual(sent, [], 'an event that names a place of the other chat service was answered');
          assert.equal(dropped(), before + 1, 'the door says in the log that it dropped the event');
          same('an event that names a place of the other chat service');
        }
        if (attacker === 'discord') {
          // And the adapter of Discord keeps what is written in another channel of the server to itself.
          const kept = await world.unheard(on.outsider.dm('!stop all'));
          assert.equal(kept.reason, 'other_channel');
          same('a message in another channel of the server');
        }

        // ---- what does cross: the commands about the whole machine, for the owner of this chat service
        const status = await on.owner.dm('!status');
        await world.catchUp();
        const shown = world.thread(status).at(-1)?.text ?? '';
        const named = on.renderer.profile.markdown.code(SHOWN[against]);
        assert.equal(
          shown.split('\n').filter((line) => /^\d+\. /.test(line) && line.endsWith(` · ${named}`)).length,
          target.listed,
          shown,
        );
        assert.equal(
          shown.includes('프로젝트 선택을 기다리는 작업이'),
          target.waiting > 0,
          'the tasks that wait for their project are counted on both',
        );
        same('the status of the machine shows the task, and changes nothing');

        const stop = await on.owner.dm('!stop');
        await world.catchUp();
        const { notices } = on.renderer;
        if (target.busy === 1) {
          // The one busy task of the machine is the one of the other chat service: it is stopped, and says so there.
          assert.deepEqual(world.thread(stop).at(-1)?.card, notices.stoppedAll(1), world.transcript(stop));
          assert.equal(world.session(task).phase === 'running', false, world.transcript(task));
          assert.notDeepEqual(stateOf(world, victim, target), untouched);
        } else {
          assert.deepEqual(
            world.thread(stop).at(-1)?.card,
            target.busy === 0 ? notices.stoppedAll(0) : notices.severalBusy(target.busy),
            world.transcript(stop),
          );
          same('a stop that names no one task stops none');
        }

        const all = await on.owner.dm('!stop all');
        await world.catchUp();
        const left = target.busy === 1 ? 0 : target.busy;
        assert.deepEqual(world.thread(all).at(-1)?.card, notices.stoppedAll(left), world.transcript(all));
        for (const each of target.tasks) {
          if (target.sessionId === undefined) continue;
          assert.ok(
            !['queued', 'starting', 'running', 'waiting_approval'].includes(world.session(each).phase),
            world.transcript(each),
          );
        }
        // A task that waits for its project on the other chat service is left alone by every stop.
        assert.equal(world.store.listChoices().length, target.waiting);

        // Every row was played: that many events reached the bridge of this chat service.
        const played = on.handed.filter((each) => !each.echo).length;
        assert.ok(played >= 160, `${played} events were handed to the bridge of ${SHOWN[attacker]}`);

        // Whatever was stopped said so on its own chat service, and nothing of one was said on the other.
        const machineChannel = world.discord.owner.dmChannel;
        const took = (side: ChatSide): string[] => [
          ...new Set(
            side.chat
              .calls()
              .filter((call) => call.error === undefined)
              .map((call) => ('to' in call ? call.to.channel : call.ref.channel)),
          ),
        ];
        assert.deepEqual(
          took(world.discord).filter((channel) => channel !== machineChannel),
          [],
        );
        assert.equal(took(world.slack).includes(machineChannel), false);
      });
    }
  });
}

// ----------------------------------------------------------------------------- a place that is made to look like the other's

/** A task that waits for its owner to approve a request, on the chat service a row is held against. */
async function taskThatAsks(world: WorldOfBoth, victim: ChatSide): Promise<Target> {
  const state = STATES.find((each) => each.name === 'waits for its owner to approve a request');
  assert.ok(state);
  return state.arrange(world, victim);
}

/** The conversation each call of a chat names, each once. */
function conversationsAsked(side: ChatSide, from = 0): string[] {
  const named = side.chat
    .calls()
    .slice(from)
    .map((call) => ('to' in call ? call.to.channel : call.ref.channel));
  return [...new Set(named)];
}

describe('A place that is made to look like a place of the other chat service', SUITE, () => {
  for (const [attacker, against] of DIRECTIONS) {
    it(`A reply and a click of the owner of ${SHOWN[attacker]} in their own conversation that name the thread of a task of ${SHOWN[against]}, or the conversation of ${SHOWN[against]}, as their thread are answered on ${SHOWN[attacker]} as in a thread that holds nothing: ${SHOWN[against]} is asked nothing, and its task is as it was.`, async () => {
      const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
      const on = sideOf(world, attacker);
      const victim = sideOf(world, against);
      const target = await taskThatAsks(world, victim);
      const [task] = target.tasks;
      assert.ok(task !== undefined && target.sessionId !== undefined && target.approvalId !== undefined);

      // A message of the bridge on the chat service the deeds are done on: the answer to a command.
      const anchor = await on.owner.dm('!version');
      await world.catchUp();
      const own = world.thread(anchor).at(-1)?.ref;
      assert.ok(own, world.transcript(anchor));
      const owner: Someone = { userId: on.owner.userId, teamId: on.owner.teamId };
      const conversation = on.owner.dmChannel;
      const { notices } = on.renderer;
      const untouched = stateOf(world, victim, target);
      const elsewhere = victim.chat.calls().length;

      /** A reply of the owner in their own conversation, in the thread the event names. */
      const reply = (threadTs: string): Inbound | undefined =>
        attacker === 'slack'
          ? slackMessage(
              world,
              owner,
              { channel: conversation, ts: stamp(world), threadTs },
              'yes, go on and write it',
            )
          : {
              // The adapter of Discord hands on no reply in a thread it does not know: this is
              // what it would hand on at the worst.
              kind: 'message',
              ref: { channel: conversation, ts: `${threadTs}:9${stamp(world)}` },
              threadTs,
              sentAt: world.clock.now(),
              surface: 'dm',
              teamId: owner.teamId,
              userId: owner.userId,
              text: 'yes, go on and write it',
              mentions: [],
              hasFiles: false,
            };
      /** A click of the owner on a message of their own conversation, with the thread the event names. */
      const click = (threadTs: string, actionId: string, value: string): Inbound | undefined =>
        attacker === 'slack'
          ? slackClick(world, owner, own, threadTs, actionId, value)
          : {
              kind: 'action',
              teamId: owner.teamId,
              userId: owner.userId,
              appId: SERVER.application,
              on: own,
              threadTs,
              actionId,
              value,
              actionTs: stamp(world),
            };

      // The thread of the task of the other chat service, and the conversation of that one.
      for (const threadTs of [task.thread.threadTs, victim.owner.dmChannel]) {
        const named = { channel: conversation, threadTs };
        const rows: [what: string, event: Inbound | undefined, answer: unknown][] = [
          ['a reply', reply(threadTs), ['post', named, cardMessage(notices.noSession())]],
          [
            'a click with the id of its session',
            click(threadTs, ACTIONS.stop, target.sessionId),
            ['post', named, cardMessage(notices.noSession())],
          ],
          [
            'a click with the id of its request',
            click(threadTs, ACTIONS.approve, target.approvalId),
            ['update', own, cardMessage(notices.requestInvalid())],
          ],
        ];
        for (const [what, event, answer] of rows) {
          assert.ok(event, `the adapter reads ${what}`);
          const from = on.chat.calls().length;
          await on.deliver(event);
          await world.catchUp();
          assert.deepEqual(sentSince(on, from), [answer], `${what} that names ${threadTs}`);
          assert.deepEqual(stateOf(world, victim, target), untouched, `${what} that names ${threadTs}`);
        }
      }
      assert.equal(victim.chat.calls().length, elsewhere, 'the other chat service was asked for something');
      assert.deepEqual(conversationsAsked(on), [conversation]);

      // The owner of the task still decides it, on its own chat service.
      await victim.owner.click(target.card, ACTIONS.approve);
      await world.catchUp();
      assert.equal(world.store.getApproval(target.approvalId)?.state, 'approved');
      assert.equal(world.thread(task).at(-1)?.text, 'The line was written.', world.transcript(task));
    });
  }

  for (const [was, now] of DIRECTIONS) {
    it(`A session of ${SHOWN[was]} that the state file names in the conversation of ${SHOWN[now]} at a start is of ${SHOWN[now]} from then on: what the bridge says of it is handed to ${SHOWN[now]} alone, written for ${SHOWN[now]} and its owner; the card it left on ${SHOWN[was]} is replaced through neither; and a click on that card and a reply in its old thread find no task.`, async () => {
      const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
      const left = sideOf(world, was);
      const taken = sideOf(world, now);
      const target = await taskThatAsks(world, left);
      const [task] = target.tasks;
      assert.ok(task !== undefined && target.sessionId !== undefined && target.approvalId !== undefined);
      const { sessionId, approvalId } = target;
      const shown = world.transcript(task);
      await world.crash();

      // The state file as somebody edited it: the record names the conversation of the other
      // chat service, with the thread it had.
      const stored = world.store.getSession(sessionId);
      assert.ok(stored);
      const moved: ThreadRef = { channel: taken.owner.dmChannel, threadTs: stored.thread.threadTs };
      world.store.putSession({ ...stored, thread: moved });
      const asked = { left: left.chat.calls().length, taken: taken.chat.calls().length };
      await world.start();
      await world.catchUp();

      // The chat service the record names now is told of the turn that was cut, in its own
      // writing and with a mention of its own owner; nothing of that thread is there to take it.
      const there = taken.chat.calls().slice(asked.taken);
      const inThread = there.filter((call) => !('to' in call) || call.to.threadTs !== undefined);
      assert.deepEqual(
        inThread.map((call) => [call.method, 'to' in call ? call.to : call.ref.channel, call.error?.code]),
        [
          ['post', moved, 'gone'],
          ['update', moved.channel, 'gone'],
        ],
      );
      const [notice] = inThread;
      assert.ok(notice?.method === 'post');
      assert.deepEqual(
        notice.message,
        cardMessage(
          taken.renderer.withMention(
            taken.renderer.restartCard(sessionId, { cut: true, undelivered: 0 }),
            taken.owner.userId,
          ),
        ),
      );
      // Each chat is asked for places of its own alone: the card of the request stands on the
      // chat service the task was written on, and the outbox the record speaks through now is
      // refused it before its port is asked.
      assert.deepEqual(conversationsAsked(taken, asked.taken), [moved.channel]);
      assert.deepEqual(
        conversationsAsked(left, asked.left).filter((channel) => channel !== left.owner.dmChannel),
        [],
      );
      assert.deepEqual(
        world.log
          .filter((line) => line.fields?.code === 'rejected')
          .map((line) => [line.message, line.fields?.service]),
        [['outbox: an item was given up', now]],
      );
      assert.equal(world.transcript(task), shown, 'the old thread shows what it showed');
      assert.equal(world.store.getApproval(approvalId)?.state, 'cancelled');
      assert.equal(world.sessions.get(sessionId)?.phase, 'dormant');

      // The card still offers its buttons on the chat service it was posted on: a click there
      // names a request nobody has, and a reply in the old thread finds no task.
      const opened = world.driver.opened.length;
      await left.owner.click(target.card, ACTIONS.approve);
      await world.catchUp();
      const card = world.thread(task).find((seen) => seen.ref?.ts === target.card.ts);
      assert.deepEqual(
        [card?.card, card?.buttons],
        [left.renderer.notices.requestInvalid(), []],
        world.transcript(task),
      );
      await left.owner.reply(task, 'and one more thing for this task');
      await world.catchUp();
      assert.deepEqual(
        world.thread(task).at(-1)?.card,
        left.renderer.notices.noSession(),
        world.transcript(task),
      );
      assert.equal(world.store.getApproval(approvalId)?.state, 'cancelled');
      assert.deepEqual(
        [world.sessions.get(sessionId)?.phase, world.sessions.get(sessionId)?.waiting],
        ['dormant', []],
      );
      assert.equal(world.driver.opened.length, opened, 'no agent was opened');
      assert.deepEqual(conversationsAsked(taken, asked.taken), [moved.channel]);
    });
  }
});
