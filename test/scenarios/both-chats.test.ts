/**
 * Scenarios that are written once and run under each chat service: what the owner experiences
 * is the same on Slack and on Discord, and where the two differ on purpose, one place says so
 * (`DIFFERS`).
 *
 * Every scenario plays the owner and the agent against the whole runtime (`harness.ts`), once
 * in a world of Slack and once in a world of Discord, and looks at the thread as its chat
 * service shows it. What a card or a text has to be is asked of the builders of the chat profile
 * the bridge writes under (`world.renderer`), as the scenario files of Slack ask `render.ts`. At
 * its end a scenario holds everything the bridge sent to the rules of its chat service
 * (`assertSound`): under Discord that says that every message, edit, reaction and file was laid
 * out by the adapter's own conversion, was taken by the stand-in of Discord, fits one of its
 * messages and notifies nobody but the owner. Where the layout is what the owner decides by (the
 * detail of a request, the buttons of a card, a file), a scenario also asks the stand-in what
 * Discord holds of the message (`onDiscord`, `filesOnDiscord`).
 *
 * A scenario that is marked as to do under a chat service says what should hold there and does
 * not yet: its reason stands behind its name. Such a scenario fails there, and the last test of
 * this file fails when one of them holds after all: its mark is then taken off.
 */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { safeAnswer } from '../../src/core/answer.ts';
import { denyMessage } from '../../src/core/approvals.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { ANSWER_FILE_NAME } from '../../src/core/chunk.ts';
import { AVAILABLE_COMMANDS } from '../../src/core/directives.ts';
import {
  ACTIONS,
  ACTIVITY_STEPS_SHOWN,
  type ActivityStep,
  QUESTION_ACTIONS,
} from '../../src/core/renderer.ts';
import { CONTINUE_TEXT } from '../../src/core/session.ts';
import type {
  ApprovalChoice,
  Card,
  InboundAction,
  MessageRef,
  Mode,
  PermissionRequest,
} from '../../src/core/types.ts';
import { ChatError } from '../../src/ports.ts';
import { ANNOUNCE_EVERY_MS } from '../../src/runtime.ts';
import type { ChatMethod } from '../fakes/fake-chat.ts';
import {
  answerTurn,
  approvalTurn,
  type DecisionRecord,
  eachSend,
  endTurn,
  oneApproval,
  plainAnswer,
  runsUntilInterrupted,
  type Script,
  type ScriptedSession,
  type Usage,
} from '../fakes/fake-driver.ts';
import {
  answersWhenReleased,
  createWorld,
  editRequest,
  endScenario,
  failsWith,
  IDS,
  otherRequest,
  type Place,
  type Seen,
  type Sent,
  toolStep,
  type World,
} from './harness.ts';

/** No scenario may hang: every wait in here is driven by the scenario. */
const SUITE = { timeout: 15_000 };

const PROMPT = 'please bring the notes of this project up to date';
const ANSWER = 'The notes of this project are up to date now.';
const FOLLOW_UP = 'and please sort the receipts of this month as well';

/** The version of the bridge in the worlds whose scenarios ask for it. */
const VERSION = '4.5.6-scenario';

/** What a turn of the agent reports that it used, unless the scenario says otherwise. */
const USED: Usage = { inputTokens: 100, outputTokens: 20 };

/** A run of three backticks, which opens and closes a block of code. */
const FENCE = '`'.repeat(3);

// ----------------------------------------------------------------------------- the two chat services

/** The chat services a world can be a machine of. */
const CHATS = ['slack', 'discord'] as const;
type Chat = (typeof CHATS)[number];

const TITLE: Readonly<Record<Chat, string>> = { slack: 'Slack', discord: 'Discord' };

/** Something an agent can write that the chat service would act on, and how it is shown so that it does not. */
type Token = { what: string; written: string; shown: string };

type Difference = {
  /**
   * How the switch of a task to automatic mode is confirmed, which one tap must not make. A
   * button of Slack asks before its click is delivered (`dialog`): the switch stands behind that
   * question on the header of a task, on its activity message and on an approval. A button of
   * Discord cannot ask, so the card does (`second_tap`): the header and an approval offer the
   * switch by a button that only asks, a tap on it turns the card into the question, and the tap
   * on the button that confirms there is the switch. The activity message is drawn again every
   * few seconds and would lose the question, so it does not offer the switch there.
   */
  confirmsBy: 'dialog' | 'second_tap';
  /** How many characters one message holds, and into how many pieces an answer is cut before it goes out as a file. */
  messageLength: number;
  pieces: number;
  /**
   * Whether the bridge says that it is up at its first start. It says so where it speaks to its
   * owner outside a task. On Slack that is the conversation of the owner's direct messages,
   * which it knows from the first of them on. On Discord it is the machine's channel, which the
   * configuration names.
   */
  saysItIsUpAtFirstStart: boolean;
  /**
   * Whether a line at the top that calls somebody else first is a task. A direct message of
   * Slack reaches one bot only and needs no addressee. The machine's channel of Discord is read
   * by every bot of the server: such a line is for the one it calls first, wherever in the line
   * that mention stands, and the adapter does not hand it on.
   */
  aLineThatMentionsSomebodyElseFirstIsATask: boolean;
  /**
   * Whether the mention of a person calls that person. On Slack a line is for whoever it
   * mentions first, a colleague as much as a bot: a reply in the thread of a task that begins
   * with the mention of a colleague is none of the business of the bridge. In the machine's
   * channel of Discord people are mentioned in passing, so only another bot is called there: a
   * mention of a person, of a role that is no bot's own, of everyone or of here addresses
   * nobody, and the line is this machine's as it was written.
   */
  aMentionCallsAPerson: boolean;
  /**
   * The ways the owner can call somebody else in front of a line. On Slack the mention of a
   * colleague does. On Discord it is the mention of another bot's user, which older clients
   * wrote with an exclamation mark, and the mention of the role Discord manages for that bot.
   */
  namesOfSomebodyElse(world: World): string[];
  /**
   * Whether a mention that an edit adds to a message notifies. On Slack it is taken to: the line
   * that takes the place of a card carries the mention that tells the owner. On Discord it is
   * taken not to: such a line stands without the mention, and a new message below it tells the
   * owner.
   */
  anEditNotifies: boolean;
  /**
   * Whether the bridge is handed what is written where it does not act. The adapter of Slack
   * hands every event on, and the bridge drops what is not its owner's in its workspace. The
   * adapter of Discord hands on what is written in the machine's channel and in the threads
   * below it, and keeps everything else to itself.
   */
  hearsWhatIsWrittenElsewhere: boolean;
  /**
   * Whether the id of a message is the time it was sent. A timestamp of Slack is, so a message
   * whose event does not say when it was sent is read by its id. An id of Discord is none: such
   * a message cannot show that it is fresh, and is not carried out.
   */
  anIdIsATime: boolean;
  /**
   * The ways the owner can write the name of the bot in front of a line. Slack's client makes
   * one token of a picked name. Discord's makes the mention of the bot's user, which older
   * clients wrote with an exclamation mark, and offers the role Discord manages for the bot
   * beside it: a mention of that role is meant for the bot as well.
   */
  namesOfTheBot(world: World): string[];
  /**
   * Whether a thread outlives the message it began with. A thread of Slack is gone with its
   * first message: nothing more can be posted there, and a task in it stops quietly. A thread
   * of Discord is a channel of its own and stays, so a task in it goes on.
   */
  aThreadOutlivesItsFirstMessage: boolean;
  /**
   * Whether the chat service draws a table an agent writes. An agent is told so with the rule of
   * its chat profile about how chat shows what it writes.
   */
  drawsTables: boolean;
  /**
   * How the bridge calls the place where a task is started when it tells the owner of it: a
   * direct message to the bot on Slack (`DM`), and the channel of the machine on Discord (`채널`),
   * where a direct message to the bot is not handed on at all and must not be named.
   */
  placeOfATask: { named: RegExp; notNamed?: RegExp };
  /**
   * Whether preformatted text shows a run of three backticks as it is written. Where it does not,
   * the run would end the block: no such run reaches the code of a card, a detail that holds
   * one goes into a file whole, and an answer that is shown as plain text has each of its runs
   * written with as many signs that look like backticks and end nothing.
   */
  showsAFenceInCode: boolean;
  /**
   * Whether a block of code is only what a run of three backticks opens and the next such run
   * closes. Slack reads a block as Markdown does: tildes open one as well, and a block that four
   * backticks opened goes on behind a run of three. Discord documents the one shape, so what
   * stands in a block of another shape is no code there, and is written so that it does nothing.
   */
  codeIsOnlyWhatThreeBackticksWrap: boolean;
  /**
   * What the chat service would act on in the text of an agent: the mention of the user with the
   * id `user`, which comes first, and what notifies many.
   */
  tokens(user: string): Token[];
  /**
   * A link that shows a label in the place of its address, as a line of a card would draw one.
   * Slack writes such a link between angle brackets. Discord writes it as Markdown does, which is
   * how an answer writes one under both.
   */
  linkOnACard: Token;
  /**
   * How a line of a card shows text that is not the bridge's own, so that nothing in it acts.
   * Slack reads three characters of a line as markup, and each is written as its entity. Discord
   * reads a line as Markdown, and every sign of it is written behind a backslash.
   */
  onACard(text: string): string;
};

/**
 * Where the two chat services differ on purpose. Everything else a scenario of this file says
 * holds under both.
 */
const DIFFERS: Readonly<Record<Chat, Difference>> = {
  slack: {
    confirmsBy: 'dialog',
    messageLength: 12_000,
    pieces: 3,
    saysItIsUpAtFirstStart: false,
    aLineThatMentionsSomebodyElseFirstIsATask: true,
    aMentionCallsAPerson: true,
    namesOfSomebodyElse: (world) => [`<@${world.stranger.userId}>`],
    anEditNotifies: true,
    hearsWhatIsWrittenElsewhere: true,
    anIdIsATime: true,
    namesOfTheBot: (world) => [world.botMention],
    aThreadOutlivesItsFirstMessage: false,
    drawsTables: true,
    placeOfATask: { named: /DM/ },
    showsAFenceInCode: true,
    codeIsOnlyWhatThreeBackticksWrap: false,
    // A bracket written as an entity opens no token.
    tokens: (user) => [
      { what: 'a mention', written: `<@${user}>`, shown: `&lt;@${user}&gt;` },
      { what: 'the channel', written: '<!channel>', shown: '&lt;!channel&gt;' },
      { what: 'everybody who is here', written: '<!here>', shown: '&lt;!here&gt;' },
      { what: 'everyone', written: '<!everyone>', shown: '&lt;!everyone&gt;' },
    ],
    linkOnACard: {
      what: 'a link with a label',
      written: '<https://example.com/phish|the company portal>',
      shown: '&lt;https://example.com/phish|the company portal&gt;',
    },
    onACard: (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  },
  discord: {
    confirmsBy: 'second_tap',
    messageLength: 2000,
    pieces: 6,
    saysItIsUpAtFirstStart: true,
    aLineThatMentionsSomebodyElseFirstIsATask: false,
    aMentionCallsAPerson: false,
    namesOfSomebodyElse: (world) => {
      const model = world.discord?.model;
      assert.ok(model, 'the world has no server of Discord');
      const other = world.bot.userId;
      // Discord manages a role for every bot of a server: the other bot's is there from now on.
      const theirs =
        [...model.roles.values()].find((role) => role.botId === other) ??
        model.addRole({ name: 'other-bot', mentionable: false, botId: other });
      return [`<@${other}>`, `<@!${other}>`, `<@&${theirs.id}>`];
    },
    anEditNotifies: false,
    hearsWhatIsWrittenElsewhere: false,
    anIdIsATime: false,
    namesOfTheBot: (world) => {
      const bot = world.botMention.slice(2, -1);
      const roles = [...(world.discord?.model.roles.values() ?? [])];
      const own = roles.find((role) => role.botId === bot);
      assert.ok(own, 'the server has no role of the bot');
      return [`<@${bot}>`, `<@!${bot}>`, `<@&${own.id}>`];
    },
    aThreadOutlivesItsFirstMessage: true,
    drawsTables: false,
    placeOfATask: { named: /채널/, notNamed: /DM/ },
    showsAFenceInCode: false,
    codeIsOnlyWhatThreeBackticksWrap: true,
    // A sign behind a backslash is shown as that sign and does nothing.
    tokens: (user) => [
      { what: 'a mention', written: `<@${user}>`, shown: `\\<@${user}>` },
      { what: 'a mention in its older form', written: `<@!${user}>`, shown: `\\<@!${user}>` },
      { what: 'everybody who is here', written: '@here', shown: '\\@here' },
      { what: 'everyone', written: '@everyone', shown: '\\@everyone' },
    ],
    linkOnACard: {
      what: 'a link with a label',
      written: '[the company portal](https://example.com/phish)',
      shown: '\\[the company portal\\]\\(https\\:\\/\\/example.com\\/phish\\)',
    },
    onACard: (text) => text.replace(/[\\`*_~|[\]()<>@#&!$/:]/g, '\\$&'),
  },
};

/** The scenarios that are marked as to do and held all the same, by their names. */
const heldAfterAll: string[] = [];

/**
 * A scenario that is written once and runs under each chat service; its name says under which.
 * `toDo` names the chat services under which it does not hold yet, each with the reason: the
 * scenario is expected to fail there, and one that holds after all is written down for the last
 * test of this file.
 */
function both(
  name: string,
  scenario: (chat: Chat) => Promise<void>,
  toDo: Partial<Record<Chat, string>> = {},
): void {
  for (const chat of CHATS) {
    const reason = toDo[chat];
    const title = `${TITLE[chat]}: ${name}`;
    if (reason === undefined) {
      it(title, () => scenario(chat));
      continue;
    }
    it(title, { todo: reason }, async () => {
      await scenario(chat);
      // The end of its world belongs to a scenario: one that does not end clean has not held.
      await endScenario();
      heldAfterAll.push(title);
    });
  }
}

afterEach(endScenario);

// ----------------------------------------------------------------------------- what the owner sees

/** Who posted each message of a thread and what kind it is, in order. */
function outline(seen: readonly Seen[]): string[] {
  return seen.map((each) => `${each.by} ${each.kind}`);
}

function actionIds(seen: Seen | undefined): string[] {
  return (seen?.buttons ?? []).map((button) => button.actionId);
}

/** The message of a thread at `index`; the transcript says what is there when it is not. */
function at(world: World, place: Place, index: number): Seen {
  const seen = world.thread(place).at(index);
  assert.ok(seen, `the thread has no message at ${index}:\n${world.transcript(place)}`);
  return seen;
}

/**
 * The message of the bridge at `index` among those it posted in a thread. The first one in the
 * thread of a task is the header of the task, and the activity message of its first turn follows.
 */
function spoken(world: World, place: Place, index: number): Seen {
  const seen = world
    .thread(place)
    .filter((each) => each.by === 'bridge')
    .at(index);
  assert.ok(seen, `the bridge posted no message ${index} in the thread:\n${world.transcript(place)}`);
  return seen;
}

/** What the bridge said in a thread, in order: a card as it stands, a Markdown message as its text. */
function said(world: World, place: Place): (Card | string)[] {
  return world
    .thread(place)
    .filter((seen) => seen.by === 'bridge')
    .map((seen) => seen.card ?? seen.text);
}

/** The message `seen`, as its thread shows it now. */
function shownNow(world: World, place: Place, seen: Seen): Seen {
  const found = world.thread(place).find((each) => each.ref?.ts === seen.ref?.ts);
  assert.ok(found, `the message is not in the thread any more:\n${world.transcript(place)}`);
  return found;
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

/** A Markdown message of the bridge as it was sent, the mention of the owner included. */
function sentText(world: World, seen: Seen): string {
  assert.ok(seen.ref, 'a file has no place of its own in the chat');
  const content = world.chat.content(seen.ref);
  assert.equal(content.kind, 'markdown', 'the message is a card, not Markdown');
  return content.kind === 'markdown' ? content.text : '';
}

/**
 * The header of the thread of a task as it has to read while the task is in `mode`: as the
 * question in front of the switch to automatic mode where `asking` says so.
 */
function header(world: World, task: Place, mode: Mode = 'ask', asking: boolean = false): Card {
  const record = world.session(task);
  return world.renderer.controlCard({
    sessionId: record.id,
    agent: record.agent,
    machine: world.config.machine.name,
    cwd: record.cwd,
    ...(record.project === undefined ? {} : { project: record.project }),
    home: world.home,
    mode,
    autoAvailable: true,
    ...(asking ? { asking: true } : {}),
  });
}

/** Whether the switch to automatic mode stands behind the dialog of a button under a chat service. */
function asksByDialog(chat: Chat): boolean {
  return DIFFERS[chat].confirmsBy === 'dialog';
}

/**
 * The action id of the button the header of a task shows in ask mode: the switch to automatic
 * mode behind its dialog, or the button that only asks.
 */
function headerButtons(chat: Chat): string[] {
  return [asksByDialog(chat) ? ACTIONS.setAuto : QUESTION_ACTIONS.askAuto];
}

/** The action ids of the buttons the activity message of a turn in progress shows, in ask mode. */
function activityButtons(chat: Chat): string[] {
  return asksByDialog(chat) ? [ACTIONS.stop, ACTIONS.setAuto] : [ACTIONS.stop];
}

/** The action ids of the buttons the card of a request shows, in ask mode, for a request that stays inside the sandbox. */
function approvalButtons(chat: Chat): string[] {
  const third = asksByDialog(chat) ? ACTIONS.approveAndAuto : QUESTION_ACTIONS.askApproveAndAuto;
  return [ACTIONS.approve, ACTIONS.deny, third];
}

/**
 * Everything an event can leave behind: what went to chat (a receipt, an answer, an edit), what
 * was written to the store, the sessions of the machine, and what its agents were opened with
 * and told.
 */
function traces(world: World): unknown {
  return {
    chat: world.chat.calls().length,
    stored: world.store.writes.length,
    sessions: world.sessions.list(),
    opened: world.driver.opened.length,
    agents: world.driver.sessions.map((session) => structuredClone(session.calls)),
  };
}

/** Let everything that is on its way to chat arrive; nothing may be left for later. */
async function arrived(world: World): Promise<void> {
  await world.catchUp();
  assert.equal(world.sending(), false, 'something is still on its way to chat');
}

/** Move the clock to `time`. */
async function until(world: World, time: number): Promise<void> {
  const ahead = time - world.clock.now();
  assert.ok(ahead >= 0, `the clock is ${-ahead} ms past that moment already`);
  await world.advance(ahead);
}

/**
 * Nothing the bridge sent broke a rule of its chat service, and the chat took every call but
 * those the scenario made it refuse (`refused`, by their methods and in their order). Under
 * Discord that says more: every message that stands in the chat was laid out by the adapter's
 * conversion and taken by the stand-in, fits one message of Discord, and lists nobody to notify
 * but the owner.
 */
function assertSound(world: World, refused: readonly ChatMethod[] = []): void {
  assert.deepEqual(world.chat.problems, []);
  const turnedAway = world.chat.calls().filter((call) => call.error !== undefined);
  assert.deepEqual(
    turnedAway.map((call) => call.method),
    refused,
    `the chat refused: ${turnedAway.map((call) => `${call.method} #${call.seq}: ${call.error?.message}`).join('; ')}`,
  );
  const { discord } = world;
  if (discord === undefined) return;
  assert.deepEqual([...discord.problems], []);
  for (const call of world.chat.calls('post')) {
    if (call.ref === undefined) continue;
    const body = discord.body(call.ref);
    assert.ok((body.content ?? '').length <= DIFFERS.discord.messageLength, `post #${call.seq} is too long`);
    const listed: readonly string[] = body.allowed_mentions.users ?? [];
    assert.ok(
      body.allowed_mentions.parse.length === 0 && listed.every((id) => id === world.owner.userId),
      `post #${call.seq} lets Discord notify somebody else than the owner`,
    );
  }
}

/** The id of Discord a name of the adapter ends in: of a message, or of the thread a message at the top starts. */
function discordId(ref: MessageRef): string {
  return ref.ts.split(':').at(-1) ?? '';
}

/**
 * A message of the bridge as Discord holds it: its text, and the labels of its buttons in their
 * order. Undefined where the chat service is not Discord.
 */
function onDiscord(world: World, seen: Seen): { content: string; labels: unknown[] } | undefined {
  if (world.discord === undefined) return undefined;
  assert.ok(seen.ref, 'a file has no place of its own in the chat');
  const held = world.discord.model.message(discordId(seen.ref));
  assert.ok(held && !held.deleted, 'Discord holds no such message');
  const rows = world.discord.body(seen).components ?? [];
  assert.deepEqual(held.components, rows, 'Discord shows other buttons than it was sent last');
  return { content: held.content, labels: rows.flatMap((row) => row.components.map((each) => each.label)) };
}

/**
 * The files Discord holds in the thread of a task, each with its name and what it holds, in the
 * order they were shared. Undefined where the chat service is not Discord.
 */
function filesOnDiscord(world: World, task: Sent): { name: string; content: string }[] | undefined {
  if (world.discord === undefined) return undefined;
  return world.discord.model
    .messagesIn(discordId({ channel: task.thread.channel, ts: task.thread.threadTs }))
    .flatMap((message) => message.attachments)
    .map((file) => ({ name: file.filename, content: new TextDecoder().decode(file.bytes) }));
}

// ----------------------------------------------------------------------------- what the agent does

/** The agent of the task in a thread, as the fake driver holds it: what it was sent, asked and told. */
function agentOf(world: World, place: Place): ScriptedSession {
  return world.driver.session(world.session(place).id);
}

/** The text of every message the agent of a task was sent, in order, since it was last opened. */
function sentTo(world: World, place: Place): string[] {
  return agentOf(world, place).sends.map((sent) => sent.text);
}

/** The requests the agent of a task was told to go ahead with, in order, over every time it was opened: what ran. */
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
  /** The agent of the task asks for permission, and everything that follows from it has come to rest and reached the chat. */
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
  return {
    async ask(place, request) {
      const session = agentOf(world, place);
      void session.decide(request);
      const record = session.decisions.at(-1);
      assert.ok(record, 'the fake driver kept no record of the request');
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

/** The text of a message: one the agent was sent, or one that waits in a session. */
const textOf = (message: { text: string }): string => message.text;

/** What the agent of `worker` answers when it was handed `texts`, in that order. */
const answerTo = (...texts: string[]): string => `Done as asked: ${texts.join(' Then: ')}`;

/**
 * An agent whose every turn works until the scenario lets it finish, and then answers by naming
 * every message the turn was handed. A turn the bridge interrupts meanwhile ends as interrupted.
 */
function worker(): { script: Script; finish(usage?: Usage): void } {
  const turns = new Set<(usage: Usage) => void>();
  const script = eachSend(async (session, message) => {
    session.emit({ type: 'turn_start' });
    let finish: (usage: Usage) => void = () => {};
    const finished = new Promise<Usage>((resolve) => {
      finish = resolve;
    });
    turns.add(finish);
    let ended: Usage | 'interrupted';
    try {
      ended = await Promise.race([finished, session.interrupted().then(() => 'interrupted' as const)]);
    } finally {
      turns.delete(finish);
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
    finish(usage = USED) {
      for (const finish of [...turns]) finish(usage);
    },
  };
}

/** What an agent does next in its turn. One that ends the turn is the last of that turn. */
type Act = (session: ScriptedSession) => void;

/**
 * An agent the scenario directs: every turn starts and then does what `does` hands it, act by
 * act, in the order given; between two acts it waits. A turn the bridge interrupts while it waits
 * ends as interrupted.
 */
function directedAgent(): { script: Script; does(...acts: Act[]): void } {
  const acts: Act[] = [];
  let cue: () => void = () => {};
  const script = eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    while (session.turnRunning) {
      const act = acts.shift();
      if (act !== undefined) {
        act(session);
        continue;
      }
      const cued = new Promise<'cued'>((resolve) => {
        cue = () => resolve('cued');
      });
      const how = await Promise.race([cued, session.interrupted().then(() => 'interrupted' as const)]);
      if (how === 'interrupted') {
        endTurn(session, 'interrupted', USED);
        return;
      }
    }
  });
  return {
    script,
    does(...next) {
      acts.push(...next);
      cue();
    },
  };
}

/** How far apart the outbox keeps two edits of the one activity message that is shown. */
function editPace(world: World): number {
  const { activityIntervalMs, activityPerSessionMs } = world.chat.profile.pace;
  return Math.max(activityIntervalMs, activityPerSessionMs);
}

// ----------------------------------------------------------------------------- a task

describe('A task, as its owner sees it', SUITE, () => {
  both(
    'The owner writes a line where tasks are started, sees the task run, and gets the answer in its thread.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = answersWhenReleased(ANSWER, { inputTokens: 1200, outputTokens: 340 });
      world.driver.script(agent.script);

      const began = world.clock.now();
      const task = await world.owner.dm(PROMPT);
      // The receipt is there at once.
      assert.deepEqual(at(world, task, 0).reactions, [RECEIPT_EMOJI]);
      await world.catchUp();

      // The header of the task is the first thing said, and the activity message follows: a turn
      // in progress that can be stopped.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.deepEqual(at(world, task, 1).card, header(world, task));
      assert.deepEqual(actionIds(at(world, task, 2)), activityButtons(chat));
      assert.equal(at(world, task, 2).ref?.ts, world.session(task).activityTs);
      assert.equal(world.session(task).phase, 'running');
      assert.deepEqual(sentTo(world, task), [PROMPT]);

      agent.release();
      const ended = world.clock.now();
      await world.catchUp();

      // The activity message ends with the numbers of the turn, and the answer stands behind it.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.deepEqual(
        at(world, task, 2).card,
        say.finishedActivity({
          outcome: 'completed',
          durationMs: ended - began,
          stepCount: 0,
          inputTokens: 1200,
          outputTokens: 340,
        }),
      );
      assert.deepEqual(at(world, task, 2).buttons, []);
      assert.equal(at(world, task, 3).text, ANSWER);
      assert.equal(world.mentions(task), 0, 'a short turn notifies nobody');
      assert.equal(world.session(task).phase, 'idle');
      assert.equal(receipts(world, task), 1);
      assertSound(world);
    },
  );

  both(
    'The agent of a task is told how its chat service shows what it writes: whether a table is drawn there, and that a mention does not work from its text.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));

      const [opened] = world.driver.opened;
      assert.ok(opened, 'no agent was opened');
      assert.ok(
        opened.instructions.includes(world.chat.profile.formattingRule),
        'the agent is not told the rule of its chat profile',
      );
      const rule = opened.instructions.split('\n').find((line) => line.includes('Markdown: '));
      assert.ok(rule, opened.instructions);
      assert.match(rule, DIFFERS[chat].drawsTables ? /headings, lists, tables and/ : /A table is not drawn/);
      assert.match(rule, /Mentions of people.* do not work from your text/);
      assertSound(world);
    },
  );

  both(
    'A reply in the thread of a task goes to its agent, which takes up the conversation where it was.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.equal(at(world, task, -1).text, answerTo(PROMPT), world.transcript(task));

      const reply = await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
      assert.deepEqual(sentTo(world, task), [PROMPT, FOLLOW_UP]);
      assert.equal(world.driver.opened.length, 1, 'the same agent took the reply');
      // The second turn has an activity message of its own, and its answer behind it.
      assert.deepEqual(
        outline(world.thread(task)).slice(4),
        ['owner text', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP));
      assertSound(world);
    },
  );

  both(
    'The agent is handed the words of the owner as they were typed: brackets, an ampersand, stars, backticks, a backslash and a second line arrive as they were written.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer(ANSWER));
      const TYPED = [
        'please compare a < b && c > d in `notes.txt`, and keep the *stars*, the _lines_ and the back\\slash',
        'then read "5 > 3" & <the tag> on this second line, and 한글로 쓴 낱말도 그대로 둔다',
      ].join('\n');
      const REPLY = 'and keep <b>bold</b> & "quotes" in a reply as well, with a \\ and a ` in it';

      const task = await world.owner.dm(TYPED);
      await world.catchUp();
      assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);
      assert.deepEqual(sentTo(world, task), [TYPED]);
      await world.owner.reply(task, REPLY);
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [TYPED, REPLY]);

      // The thread shows both as they were written, and the answer to each.
      assert.deepEqual(
        world.thread(task).flatMap((seen) => (seen.by === 'owner' ? [seen.text] : [])),
        [TYPED, REPLY],
      );
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assertSound(world);
    },
  );

  both(
    'Files are not read: beside words they are left out and the thread says so, and a message of files alone is told that files are not read and reaches no agent.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const leftOut = say.notices.attachmentsIgnored();
      const timesLeftOut = (place: Place): number =>
        said(world, place).filter((each) => isDeepStrictEqual(each, leftOut)).length;

      // A first message with files: the task begins with its words.
      const task = await world.owner.dm(PROMPT, { files: 2 });
      await world.catchUp();
      assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI]);
      assert.equal(timesLeftOut(task), 1, world.transcript(task));
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assert.equal(at(world, task, -1).text, answerTo(PROMPT), world.transcript(task));

      // A reply with a file: the same.
      const reply = await world.owner.reply(task, FOLLOW_UP, { files: 1 });
      await world.catchUp();
      assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
      assert.equal(timesLeftOut(task), 2, world.transcript(task));
      assert.deepEqual(sentTo(world, task), [PROMPT, FOLLOW_UP]);

      // A reply of files alone: nothing for the agent, and no receipt.
      const bare = await world.owner.reply(task, '', { files: 3 });
      await world.catchUp();
      assert.deepEqual(
        at(world, task, -1).card,
        say.notices.attachmentsUnsupported(),
        world.transcript(task),
      );
      assert.deepEqual(reactions(world, bare), []);
      assert.deepEqual(sentTo(world, task), [PROMPT, FOLLOW_UP]);
      assert.equal(timesLeftOut(task), 2, world.transcript(task));

      // Files alone where a task is started: no task begins.
      const alone = await world.owner.dm('', { files: 1 });
      await world.catchUp();
      assert.deepEqual(said(world, alone), [say.notices.attachmentsUnsupported()], world.transcript(alone));
      assert.deepEqual(reactions(world, alone), []);
      assert.equal(world.sessions.list().length, 1);
      assertSound(world);
    },
  );

  both(
    'When the owner deletes the line a task began with while the task is at work, the task goes on where its thread stays, and stops quietly where the thread is gone with the line.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const activity = spoken(world, task, 1);

      await world.owner.delete(task);
      assert.equal(
        world.session(task).phase,
        'running',
        'the deletion of a line whose turn runs stops nothing',
      );
      assert.deepEqual(outline(world.thread(task)), ['bridge card', 'bridge card'], world.transcript(task));

      // The agent asks for the owner: its card is the next thing the bridge has to say in the thread.
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);

      if (DIFFERS[chat].aThreadOutlivesItsFirstMessage) {
        // The thread is still there: the card stands in it, and the task goes on to its answer.
        const card = at(world, task, -1);
        assertAsks(world, chat, task, card, request);
        await world.owner.click(card, ACTIONS.approve);
        assert.deepEqual(ran(world, task), [request]);
        agent.finish(task, ANSWER);
        await world.catchUp();
        assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
        assert.equal(world.session(task).phase, 'idle');
        assertSound(world);
        return;
      }

      // The card finds no thread to go to: the turn is stopped and the agent closed, without a word.
      assert.equal(asked.outcome, 'interrupted', world.transcript(task));
      assert.deepEqual(ran(world, task), []);
      assert.deepEqual(
        agentOf(world, task)
          .calls.map((call) => call.method)
          .slice(-2),
        ['interrupt', 'close'],
      );
      assert.equal(world.session(task).phase, 'dormant');
      // What was there stays, without a button that would do nothing, and nobody is told anywhere.
      assert.deepEqual(outline(world.thread(task)), ['bridge card', 'bridge card'], world.transcript(task));
      assert.equal(spoken(world, task, 1).ref?.ts, activity.ref?.ts);
      assert.deepEqual(actionIds(spoken(world, task, 1)), []);
      assert.equal(world.mentions(task), 0);
      assert.deepEqual(
        world.topLevel().filter((seen) => seen.by === 'bridge'),
        [],
      );
      assertSound(world, ['post']);
    },
  );
});

// ----------------------------------------------------------------------------- approvals

/** What the card of a request offers: approve and deny always, "approve, then automatic" in ask mode for a request that stays inside the sandbox. */
function choices(request: PermissionRequest, mode: Mode): ApprovalChoice[] {
  return mode === 'ask' && !request.escalation ? ['approve', 'deny', 'approve_auto'] : ['approve', 'deny'];
}

/**
 * `shown` asks the owner about `request`: it is the card the renderer of the chat service makes
 * for that request in a task of this world, it mentions the owner, and every button it has
 * carries the id of the approval and nothing to act on. Returns that id.
 */
function assertAsks(world: World, chat: Chat, place: Place, shown: Seen, request: PermissionRequest): string {
  const approvalId = shown.buttons[0]?.value ?? '';
  const { card } = world.renderer.approvalCard(request, {
    agent: 'claude',
    sessionId: world.session(place).id,
    approvalId,
    mode: 'ask',
    machine: world.config.machine.name,
    cwd: world.project().cwd,
    home: world.home,
    offers: choices(request, 'ask'),
  });
  const what = `${request.summary}:\n${world.transcript(place)}`;
  assert.deepEqual(shown.card, world.renderer.withMention(card, world.owner.userId), what);
  assert.equal(shown.mentionsOwner, true, what);
  assert.deepEqual(actionIds(shown), approvalButtons(chat), what);
  assert.ok(approvalId !== '' && approvalId !== request.id && approvalId !== world.session(place).id, what);
  assert.ok(
    shown.buttons.every((button) => button.value === approvalId),
    what,
  );
  return approvalId;
}

/**
 * The card that asks the owner about `request` in a task of this world, with the mention of the
 * owner: as it is posted, or as the question in front of its choice to approve and switch to
 * automatic mode where `asking` says so and the chat service asks by a second tap.
 */
function requestCard(
  world: World,
  place: Place,
  request: PermissionRequest,
  approvalId: string,
  asking: boolean = false,
): Card {
  const { card } = world.renderer.approvalCard(request, {
    agent: 'claude',
    sessionId: world.session(place).id,
    approvalId,
    mode: 'ask',
    machine: world.config.machine.name,
    cwd: world.project().cwd,
    home: world.home,
    offers: choices(request, 'ask'),
    ...(asking ? { asking: true } : {}),
  });
  return world.renderer.withMention(card, world.owner.userId);
}

describe('A request of the agent', SUITE, () => {
  both(
    'An edit inside the project waits on a card that mentions the owner, and approving it lets exactly that request through.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);

      // The card is the last thing in the thread, shows the change whole, and nothing has run.
      const card = at(world, task, -1);
      assertAsks(world, chat, task, card, request);
      assert.equal(card.card?.code, request.detail);
      assert.equal(world.mentions(task), 1);
      assert.equal(asked.outcome, 'pending', 'the agent was answered before the owner decided');
      assert.equal(world.session(task).phase, 'waiting_approval');
      // Discord shows the same: the change as code below the lines of the card, and its buttons.
      const held = onDiscord(world, card);
      if (held !== undefined) {
        assert.ok(held.content.endsWith(`${FENCE}\n${request.detail}\n${FENCE}`), held.content);
        for (const line of card.card?.lines ?? []) assert.ok(held.content.includes(line), line);
        assert.deepEqual(
          held.labels,
          card.buttons.map((button) => button.label),
        );
      }

      await world.owner.click(card, ACTIONS.approve);

      // The agent is told to go ahead, with nothing but that: it goes on with the input it asked with.
      assert.equal(asked.outcome, 'allowed');
      assert.deepEqual(asked.decision, { allow: true });
      assert.deepEqual(ran(world, task), [request]);

      agent.finish(task, ANSWER);
      await world.catchUp();

      // One line stands where the card was, and the answer follows.
      const line = shownNow(world, task, card);
      assert.deepEqual(line.card, say.approvalResolved('approved', request.summary), world.transcript(task));
      assert.deepEqual(line.buttons, []);
      assert.deepEqual(onDiscord(world, line)?.labels ?? [], [], 'Discord still shows a button of the card');
      assert.equal(at(world, task, -1).text, ANSWER);
      assert.equal(onDiscord(world, at(world, task, -1))?.content ?? ANSWER, ANSWER);
      assert.equal(world.mentions(task), 1, 'the owner was mentioned once, by the card');
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assertSound(world);
    },
  );

  both(
    'Denying a request by its button tells the agent that the owner refused it, and the agent goes on in the same turn.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      await world.owner.click(card, ACTIONS.deny);

      assert.equal(asked.outcome, 'denied');
      assert.deepEqual(asked.decision, { allow: false, message: denyMessage({ why: 'denied' }) });
      assert.deepEqual(ran(world, task), []);
      assert.equal(world.session(task).phase, 'running', 'a denial does not end the turn');

      agent.finish(task, 'The notes are as they were: the change was not wanted.');
      await world.catchUp();

      const line = shownNow(world, task, card);
      assert.deepEqual(line.card, say.approvalResolved('denied', request.summary), world.transcript(task));
      assert.deepEqual(line.buttons, []);
      assert.equal(at(world, task, -1).text, 'The notes are as they were: the change was not wanted.');
      assert.deepEqual(sentTo(world, task), [PROMPT], 'no second turn was needed');
      assert.equal(world.session(task).phase, 'idle');
      assertSound(world);
    },
  );

  both(
    'A reply in the thread is the answer to a request that waits: the request is denied with the words of the owner, and the agent goes on in the same turn.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      assertAsks(world, chat, task, card, request);

      const words = 'write the date into the changelog instead,\nand do not touch the notes yet';
      const reply = await world.owner.reply(task, words);
      await world.catchUp();

      // The reply was taken, and it went to the agent as the reason of the denial, not as a message.
      assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
      assert.equal(asked.outcome, 'denied');
      assert.deepEqual(asked.decision, {
        allow: false,
        message: denyMessage({ why: 'answered', text: words }),
      });
      const told = asked.decision?.allow === false ? asked.decision.message : '';
      for (const line of words.split('\n'))
        assert.ok(told.includes(line), `the agent is not given "${line}"`);
      assert.deepEqual(sentTo(world, task), [PROMPT]);

      // The card says that a reply took its place, and has no button left.
      const line = shownNow(world, task, card);
      assert.deepEqual(
        line.card,
        say.approvalResolved('superseded', request.summary),
        world.transcript(task),
      );
      assert.deepEqual(line.buttons, []);

      assert.equal(world.session(task).phase, 'running');
      agent.finish(task, 'The date is in the changelog, and the notes were not touched.');
      await world.catchUp();
      assert.equal(at(world, task, -1).text, 'The date is in the changelog, and the notes were not touched.');
      assert.deepEqual(ran(world, task), []);
      assertSound(world);
    },
  );

  both(
    'A change too long for the card is shared whole as a file in front of the card, and the card says that it shows an excerpt.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const lines = Array.from(
        { length: 120 },
        (_, index) => `+line ${index + 1} of the long change to notes.txt`,
      );
      const request = editRequest(world.files.inside, { detail: ['notes.txt', ...lines].join('\n') });
      const asked = await agent.ask(task, request);

      // The file comes first and holds everything; the card with the buttons stands behind it.
      const [file, card] = world.thread(task).slice(-2);
      assert.ok(file && card, world.transcript(task));
      const expected = world.renderer.approvalCard(request, {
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
      // The file is named after the kind of the request, and Discord holds it under that name.
      assert.equal(file.file?.name, 'approval-edit.txt');
      const shared = [{ name: 'approval-edit.txt', content: request.detail }];
      assert.deepEqual(filesOnDiscord(world, task) ?? shared, shared);
      assertAsks(world, chat, task, card, request);
      const excerpt = card.card?.code ?? '';
      assert.notEqual(excerpt, request.detail);
      assert.ok(excerpt.startsWith('notes.txt\n+line 1 of the long change'), excerpt.slice(0, 80));
      assert.ok(
        (card.card?.lines ?? []).some((line) => line.includes(expected.attachment?.name ?? '')),
        'the card does not name the file',
      );
      assert.equal(asked.outcome, 'pending');

      await world.owner.click(card, ACTIONS.approve);
      assert.deepEqual(asked.decision, { allow: true });
      assert.deepEqual(ran(world, task), [request]);
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'A request whose summary, tool, directory, host and paths are long is asked on one card that fits a message: no line is dropped, a line that lost its end says so, and the detail stands below the lines whole.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      /** `count` words that begin with `word`, each with its number. */
      const words = (word: string, count: number, between = ' '): string =>
        Array.from({ length: count }, (_, index) => `${word}${index + 1}`).join(between);
      // A detail of some six hundred characters: with the lines it is more than a message of Discord holds.
      const recipe = Array.from(
        { length: 16 },
        (_, index) => `step ${index + 1} of the recipe for the notes`,
      );
      const request = otherRequest(words('Recipe', 30, ''), {
        summary: `Carry out the recipe that ${words('builds', 80)}`,
        detail: ['The arguments of the recipe for the notes', ...recipe].join('\n'),
        cwd: join(world.project().cwd, words('folder', 28, '/')),
        host: `${words('host', 50, '.')}.example.org`,
        // Six files whose names are as long as the name of a file gets.
        paths: Array.from({ length: 6 }, (_, index) =>
          join(world.project().cwd, `${words(`part${index + 1}-`, 20, '-')}.txt`),
        ),
      });
      const asked = await agent.ask(task, request);

      const card = at(world, task, -1);
      const approvalId = assertAsks(world, chat, task, card, request);
      const lines = card.card?.lines ?? [];
      // Each thing the owner is told has its line: what is asked, who asks with which tool, where
      // it runs, what it reaches, and how it is refused.
      for (const told of ['요청: ', '도구 ', '실행 위치', '대상: ', '답글을 달면']) {
        assert.equal(lines.filter((line) => line.includes(told)).length, 1, `${told}\n${lines.join('\n')}`);
      }
      assert.ok(lines.find((line) => line.startsWith('요청: '))?.endsWith('…'), lines.join('\n'));
      // The card as a whole is no longer than a card of this chat service may be. Lines give way
      // only where it is full: beside the summary, which is never shown longer, a line lost its
      // end exactly where the card had no room left. A card that asks by a second tap keeps the
      // room of the line of its question, so it is full when the card that asks is.
      const sizes = world.chat.profile.limits.card;
      const size = (card.card?.header ?? '').length + lines.join('').length + (card.card?.code ?? '').length;
      assert.ok(size <= sizes.totalLength, `the card holds ${size} characters`);
      assert.ok(lines.every((line) => line.length <= sizes.lineLength));
      const gaveWay = lines.filter((line) => line.endsWith('…')).length - 1;
      const question =
        requestCard(world, task, request, approvalId, true).lines.join('').length - lines.join('').length;
      const full = sizes.totalLength - size - question < world.chat.profile.mention.longest + 20;
      assert.equal(gaveWay > 0, full, `${gaveWay} line(s) gave way on a card of ${size} characters`);
      // The detail kept its room: it stands on the card whole, and nothing went into a file.
      assert.equal(card.card?.code, request.detail);
      assert.deepEqual(world.chat.uploads(), []);
      const held = onDiscord(world, card);
      if (held !== undefined) {
        assert.ok(held.content.endsWith(`${FENCE}\n${request.detail}\n${FENCE}`), held.content);
        assert.ok(held.content.length <= DIFFERS[chat].messageLength);
      }

      await world.owner.click(card, ACTIONS.approve);
      assert.deepEqual(asked.decision, { allow: true });
      assert.deepEqual(ran(world, task), [request]);
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'The longest change a card has room for stands on it whole, in one message the chat service takes; a change of one character more is shared as a file, and the card shows its beginning.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      /** A change to the notes of exactly `length` characters: letters in lines, and no sign a card would have to write out. */
      const change = (length: number): string =>
        Array.from({ length }, (_, index) =>
          index % 40 === 39 && index < length - 1 ? '\n' : 'abcdefghij'[index % 10],
        ).join('');
      const base = editRequest(world.files.inside);
      const requestOf = (id: string, length: number): PermissionRequest => ({
        ...base,
        id,
        detail: change(length),
      });
      /** Whether the card of this chat service shows a change of `length` characters whole. */
      const showsWhole = (length: number): boolean =>
        world.renderer.approvalCard(requestOf('req-measured', length), {
          agent: 'claude',
          sessionId: world.session(task).id,
          approvalId: 'apr-measured',
          mode: 'ask',
          machine: world.config.machine.name,
          cwd: world.project().cwd,
          home: world.home,
          offers: choices(base, 'ask'),
        }).attachment === undefined;
      let whole = 1;
      let tooLong = 20_000;
      assert.ok(showsWhole(whole) && !showsWhole(tooLong));
      while (tooLong - whole > 1) {
        const middle = Math.floor((whole + tooLong) / 2);
        if (showsWhole(middle)) whole = middle;
        else tooLong = middle;
      }
      assert.ok(whole >= 400, `a card shows no more than ${whole} characters of a change`);

      // As long as the card has room for: whole on the card, and nothing in a file.
      const fits = requestOf('req-that-fits', whole);
      const first = await agent.ask(task, fits);
      const card = at(world, task, -1);
      assertAsks(world, chat, task, card, fits);
      assert.equal(card.card?.code, fits.detail);
      assert.deepEqual(world.chat.uploads(), []);
      const held = onDiscord(world, card);
      if (held !== undefined) {
        assert.ok(held.content.endsWith(`${FENCE}\n${fits.detail}\n${FENCE}`), held.content.slice(-200));
        assert.ok(held.content.length <= DIFFERS[chat].messageLength, `${held.content.length} characters`);
      }
      await world.owner.click(card, ACTIONS.deny);
      await world.catchUp();
      assert.equal(first.outcome, 'denied');

      // One character more: the file holds it whole, and the card shows where it begins.
      const longer = requestOf('req-one-more', whole + 1);
      const second = await agent.ask(task, longer);
      const [file, excerpt] = world.thread(task).slice(-2);
      assert.ok(file && excerpt, world.transcript(task));
      assert.equal(file.kind, 'file', world.transcript(task));
      assert.equal(file.text, longer.detail);
      assertAsks(world, chat, task, excerpt, longer);
      const shown = excerpt.card?.code ?? '';
      assert.notEqual(shown, longer.detail);
      assert.ok(shown.startsWith(longer.detail.slice(0, 200)), shown.slice(0, 80));
      assert.equal(second.outcome, 'pending');

      await world.owner.click(excerpt, ACTIONS.approve);
      assert.deepEqual(second.decision, { allow: true });
      assert.deepEqual(ran(world, task), [longer]);
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the mode

describe('The mode of a task', SUITE, () => {
  both(
    '`!mode auto` and `!mode ask` switch the task of the thread they are typed in: the thread says so, the header shows the mode that holds, and in automatic mode an edit inside the project runs without a card.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const request = editRequest(world.files.inside);
      const written: PermissionRequest[] = [];
      // The first turn of the task answers; every later one wants to write a file of the project.
      world.driver.script(
        eachSend(async (session, _message, index) => {
          if (index === 0) await answerTurn(session, ANSWER);
          else await approvalTurn(session, request, (allowed) => written.push(allowed));
        }),
      );
      const asksForApproval = (seen: Seen): boolean =>
        seen.buttons.some((button) => button.actionId === ACTIONS.approve);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const agent = agentOf(world, task);
      const opening = agent.calls.length;
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));

      // To automatic: the thread says so, the header shows it, and the edit runs without a question.
      let heard = said(world, task).length;
      await world.owner.reply(task, '!mode auto');
      await world.catchUp();
      assert.deepEqual(
        said(world, task).slice(heard),
        [say.notices.modeChanged('auto')],
        world.transcript(task),
      );
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
      assert.equal(world.session(task).mode, 'auto');
      await world.owner.reply(task, 'please write the notes of monday down');
      await world.catchUp();
      assert.deepEqual(written, [request], world.transcript(task));
      assert.equal(world.thread(task).some(asksForApproval), false, world.transcript(task));

      // Back to ask: the same edit waits for the owner.
      heard = said(world, task).length;
      await world.owner.reply(task, '!mode ask');
      await world.catchUp();
      assert.deepEqual(
        said(world, task).slice(heard),
        [say.notices.modeChanged('ask')],
        world.transcript(task),
      );
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      await world.owner.reply(task, 'please write the notes of tuesday down');
      await world.catchUp();
      assert.deepEqual(written, [request], world.transcript(task));
      assert.equal(asksForApproval(at(world, task, -1)), true, world.transcript(task));
      assert.equal(world.session(task).phase, 'waiting_approval');

      // `!mode` alone says which mode holds, and switches nothing.
      heard = said(world, task).length;
      await world.owner.reply(task, '!mode');
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.modeIs('ask')], world.transcript(task));

      // The agent was told each switch, and was handed none of the commands as words.
      assert.deepEqual(
        agent.calls.slice(opening).flatMap((call) => (call.method === 'setMode' ? [call.mode] : [])),
        ['auto', 'ask'],
      );
      assert.equal(
        sentTo(world, task).some((text) => text.includes('!mode')),
        false,
      );
      assertSound(world);
    },
  );

  both(
    'The switch to automatic mode is a button that one tap does not confirm: where a button can ask before its click is delivered it asks, and where none can the header asks and a second tap confirms; the switch back to ask is a button of the header under both.',
    async (chat) => {
      const world = await createWorld({ chat });
      const dialog = asksByDialog(chat);
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const asked = await agent.ask(task, editRequest(world.files.inside));

      // The header of the task, its activity message and the card of a request.
      assert.deepEqual(actionIds(spoken(world, task, 0)), headerButtons(chat));
      assert.deepEqual(actionIds(spoken(world, task, 1)), activityButtons(chat));
      assert.deepEqual(actionIds(at(world, task, -1)), approvalButtons(chat));

      // Every button the bridge showed so far. One that switches to automatic mode asks first
      // where a button can ask. Where none can, no card shows such a button until the owner has
      // asked for the question, and no button carries a dialog.
      const shown = world.chat
        .calls()
        .flatMap((call) => (call.method === 'post' || call.method === 'update' ? [call.message] : []))
        .flatMap((message) => (message.kind === 'card' ? (message.card.buttons ?? []) : []));
      const toAutomatic = shown.filter(
        (button) => button.actionId === ACTIONS.setAuto || button.actionId === ACTIONS.approveAndAuto,
      );
      assert.equal(toAutomatic.length > 0, dialog);
      assert.ok(toAutomatic.every((button) => button.confirm !== undefined));
      assert.equal(
        shown.some((button) => button.confirm !== undefined),
        dialog,
      );

      // The switch itself, on the header. Where the card asks, the first tap switches nothing: the
      // header becomes the question, with the button that cancels in the place of the one that asked.
      if (!dialog) {
        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
        await world.catchUp();
        assert.deepEqual(
          spoken(world, task, 0).card,
          header(world, task, 'ask', true),
          world.transcript(task),
        );
        assert.deepEqual(actionIds(spoken(world, task, 0)), [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]);
        assert.equal(world.session(task).mode, 'ask');
        assert.equal(asked.outcome, 'pending', 'the request that waits was decided by a tap that only asks');
      }
      await world.owner.click(spoken(world, task, 0), ACTIONS.setAuto);
      await world.catchUp();
      assert.equal(world.session(task).mode, 'auto');
      assert.equal(agentOf(world, task).mode, 'auto');
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
      // The request that waited needs no answer of the owner any more.
      assert.deepEqual(ran(world, task).length, 1, world.transcript(task));

      // Back to ask, by the button the header has in automatic mode: it asks nothing.
      assert.deepEqual(actionIds(spoken(world, task, 0)), [ACTIONS.setAsk]);
      await world.owner.click(spoken(world, task, 0), ACTIONS.setAsk);
      await world.catchUp();
      assert.equal(world.session(task).mode, 'ask');
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the switch by two taps

/**
 * A scenario about the question a card asks before the switch to automatic mode. It is written
 * once and runs under every chat service whose cards ask by a second tap, which `DIFFERS` says.
 * Where a button asks by its dialog, the chat service asks and hands the click on once it is
 * confirmed: the bridge has nothing of a question to do there.
 */
function whereTheCardAsks(name: string, scenario: (chat: Chat) => Promise<void>): void {
  for (const chat of CHATS) {
    if (!asksByDialog(chat)) it(`${TITLE[chat]}: ${name}`, () => scenario(chat));
  }
}

/** How many times the agent of a task was told a mode since it was opened. */
function modesTold(world: World, place: Place): Mode[] {
  const { calls } = agentOf(world, place);
  const opened = calls.findLastIndex((call) => call.method === 'setMode' && call.mode === 'ask');
  return calls.slice(opened + 1).flatMap((call) => (call.method === 'setMode' ? [call.mode] : []));
}

let staleTaps = 0;

/**
 * A tap from a screen that was not redrawn: the event of a tap the owner made earlier on the same
 * message, on another of the buttons that message showed then, at a moment of its own.
 */
function staleTap(earlier: { event: InboundAction }, actionId: string): InboundAction {
  staleTaps += 1;
  const { event } = earlier;
  return { ...event, actionId, actionTs: String(BigInt(event.actionTs ?? '0') + BigInt(staleTaps)) };
}

describe('The switch to automatic mode where the card asks', SUITE, () => {
  whereTheCardAsks(
    'The choice to approve and switch takes two taps on the card of a request: the first turns the card into the question, with the change still on it whole, and decides and switches nothing; the second approves the request and switches the task.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      const approvalId = assertAsks(world, chat, task, card, request);
      const posts = world.chat.calls('post').length;

      await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();

      // The card asks: it is the card with one line more, and two buttons stand in the place of
      // its three. The first cancels, the second is the choice, and both carry the id of the approval.
      const asking = shownNow(world, task, card);
      assert.deepEqual(
        asking.card,
        requestCard(world, task, request, approvalId, true),
        world.transcript(task),
      );
      assert.deepEqual(asking.card?.lines.slice(0, -1), card.card?.lines);
      assert.equal(asking.card?.code, request.detail);
      assert.deepEqual(actionIds(asking), [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto]);
      assert.ok(
        asking.buttons.every((button) => button.value === approvalId && button.confirm === undefined),
      );
      // Nothing is decided or switched, nothing new was posted, and the owner was not notified again.
      assert.equal(asked.outcome, 'pending');
      assert.equal(world.session(task).phase, 'waiting_approval');
      assert.equal(world.session(task).mode, 'ask');
      assert.deepEqual(modesTold(world, task), []);
      assert.deepEqual(ran(world, task), []);
      assert.equal(world.chat.calls('post').length, posts);
      assert.equal(world.mentions(task), 1);
      // Discord shows the same: the question below the lines, the change as code below it, and the
      // two buttons with the words the question is answered with.
      const held = onDiscord(world, asking);
      assert.deepEqual(held?.labels, ['취소', '승인 + 자동']);
      assert.ok(held?.content.endsWith(`${FENCE}\n${request.detail}\n${FENCE}`), held?.content);
      assert.ok(held?.content.includes(`${asking.card?.lines.at(-1)}\n${FENCE}`), held?.content);

      await world.owner.click(asking, ACTIONS.approveAndAuto);
      await world.catchUp();

      // The second tap is the choice: the request runs, the task is in automatic mode, the card
      // reads as approved, and the header shows the mode.
      assert.equal(asked.outcome, 'allowed');
      assert.deepEqual(asked.decision, { allow: true });
      assert.deepEqual(ran(world, task), [request]);
      assert.equal(world.session(task).mode, 'auto');
      assert.deepEqual(modesTold(world, task), ['auto']);
      const line = shownNow(world, task, card);
      assert.deepEqual(line.card, say.approvalResolved('approved', request.summary), world.transcript(task));
      assert.deepEqual(line.buttons, []);
      assert.deepEqual(onDiscord(world, line)?.labels, []);
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  whereTheCardAsks(
    'The button that cancels puts the card back as it was, on the header of a task and on the card of a request: nothing was switched or decided, and the question can be asked again.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      const approvalId = assertAsks(world, chat, task, card, request);

      // On the header.
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.cancelAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      assert.deepEqual(actionIds(spoken(world, task, 0)), headerButtons(chat));
      assert.deepEqual(onDiscord(world, spoken(world, task, 0))?.labels, ['자동 모드로']);

      // On the card of the request.
      await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      assert.deepEqual(actionIds(shownNow(world, task, card)), [
        QUESTION_ACTIONS.cancelApproveAndAuto,
        ACTIONS.approveAndAuto,
      ]);
      await world.owner.click(shownNow(world, task, card), QUESTION_ACTIONS.cancelApproveAndAuto);
      await world.catchUp();
      const back = shownNow(world, task, card);
      assert.deepEqual(back.card, requestCard(world, task, request, approvalId), world.transcript(task));
      assert.deepEqual(back.card, card.card, 'the card as it was posted');
      assert.deepEqual(actionIds(back), approvalButtons(chat));
      assert.deepEqual(onDiscord(world, back)?.labels, ['승인', '거부', '승인 + 이후 자동']);

      // Nothing was switched or decided by any of the four taps, and the owner was notified once.
      assert.equal(asked.outcome, 'pending');
      assert.equal(world.session(task).mode, 'ask');
      assert.deepEqual(modesTold(world, task), []);
      assert.deepEqual(ran(world, task), []);
      assert.equal(world.mentions(task), 1);

      // The question can be asked again, and answered.
      await world.owner.click(back, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      await world.owner.click(shownNow(world, task, card), ACTIONS.approveAndAuto);
      await world.catchUp();
      assert.equal(asked.outcome, 'allowed');
      assert.equal(world.session(task).mode, 'auto');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  whereTheCardAsks(
    'A fast double tap cannot switch: two taps on the button that asks, back to back, are two questions and no switch, and a tap that follows where the first button of the card stood meets the button that cancels.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      assertAsks(world, chat, task, card, request);

      // Two taps before the header is drawn again: both fall on the button that asks.
      const head = spoken(world, task, 0);
      await Promise.all([
        world.owner.click(head, QUESTION_ACTIONS.askAuto),
        world.owner.click(head, QUESTION_ACTIONS.askAuto),
      ]);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      assert.equal(world.session(task).mode, 'ask');
      // A tap that comes once the header asks, where its one button stood: that place cancels.
      const [first, second] = spoken(world, task, 0).buttons;
      assert.deepEqual([first?.actionId, second?.actionId], [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]);
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.cancelAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      assert.equal(world.session(task).mode, 'ask');

      // The same on the card of the request: two taps on the button that asks decide nothing, and
      // the first button of the card that asks cancels.
      await Promise.all([
        world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto),
        world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto),
      ]);
      await world.catchUp();
      assert.deepEqual(actionIds(shownNow(world, task, card)), [
        QUESTION_ACTIONS.cancelApproveAndAuto,
        ACTIONS.approveAndAuto,
      ]);
      assert.equal(asked.outcome, 'pending');
      assert.equal(world.session(task).mode, 'ask');
      assert.deepEqual(modesTold(world, task), []);
      assert.deepEqual(ran(world, task), []);

      // The card that asks offers nothing else: the owner cancels, and then decides as ever.
      await world.owner.click(shownNow(world, task, card), QUESTION_ACTIONS.cancelApproveAndAuto);
      await world.catchUp();
      await world.owner.click(shownNow(world, task, card), ACTIONS.deny);
      assert.equal(asked.outcome, 'denied');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  whereTheCardAsks(
    'A question that is open when the bridge is restarted still works: nothing was kept for it, the header still asks when the bridge is back, the button that cancels puts it back, and the tap that confirms switches the task.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(eachSend((session) => answerTurn(session, ANSWER)));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const before = world.session(task);

      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      // Nothing is kept of the question: no message waits in the store to be sent, and the record
      // of the task is what it was but for the moment its owner was last active.
      assert.deepEqual(world.store.listPendingPosts(), []);
      assert.deepEqual({ ...world.session(task), activeAt: before.activeAt }, before);

      // The bridge is stopped in order and started again: the header still asks, and cancels.
      await world.stop();
      await world.start();
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.cancelAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      assert.equal(world.session(task).mode, 'ask');

      // The process dies with the question open: the run that follows takes the tap that confirms.
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.catchUp();
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.deepEqual(actionIds(spoken(world, task, 0)), [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]);
      await world.owner.click(spoken(world, task, 0), ACTIONS.setAuto);
      await world.catchUp();
      assert.equal(world.session(task).mode, 'auto');
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
      assertSound(world);
    },
  );

  whereTheCardAsks(
    'A question that outlived what it asked about is answered as a late click is: once the request was answered in the thread, or the task switched by the command, the card reads as that left it, and the taps of a screen that still shows the question decide and switch nothing.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      assertAsks(world, chat, task, card, request);

      // The owner asks on the card, and then answers the request in the thread instead.
      const tapped = await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      await world.owner.reply(task, 'please leave the notes of this project as they are for now');
      await world.catchUp();
      const outcome = say.approvalResolved('superseded', request.summary);
      assert.equal(asked.outcome, 'denied');
      assert.deepEqual(shownNow(world, task, card).card, outcome, world.transcript(task));
      assert.deepEqual(shownNow(world, task, card).buttons, []);

      // A screen that was not redrawn still shows the question. Its three taps arrive all the same.
      for (const actionId of [
        ACTIONS.approveAndAuto,
        QUESTION_ACTIONS.cancelApproveAndAuto,
        QUESTION_ACTIONS.askApproveAndAuto,
      ]) {
        assert.equal(await world.deliver(staleTap(tapped, actionId)), true, actionId);
        await world.catchUp();
        assert.deepEqual(shownNow(world, task, card).card, outcome, actionId);
        assert.deepEqual(shownNow(world, task, card).buttons, [], actionId);
        assert.equal(world.session(task).mode, 'ask', actionId);
        assert.deepEqual(ran(world, task), [], actionId);
      }
      assert.deepEqual(modesTold(world, task), []);

      // The header asks, and the owner then switches by the command: the header shows the mode,
      // and the question is gone with what drew the header again.
      const asking = await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      await world.owner.reply(task, '!mode auto');
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
      assert.deepEqual(modesTold(world, task), ['auto']);
      // The taps of the screen that still asks: the mode is automatic already, and stays so.
      for (const actionId of [ACTIONS.setAuto, QUESTION_ACTIONS.cancelAuto, QUESTION_ACTIONS.askAuto]) {
        assert.equal(await world.deliver(staleTap(asking, actionId)), true, actionId);
        await world.catchUp();
        assert.equal(world.session(task).mode, 'auto', actionId);
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), actionId);
      }
      assert.deepEqual(modesTold(world, task), ['auto'], 'the agent was told the mode once');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  /**
   * What ends a request without an answer of the owner while its card asks, each with how the
   * card of the request reads afterwards.
   */
  const ENDINGS: readonly (readonly [
    name: string,
    outcome: 'cancelled' | 'expired',
    ends: (world: World, task: Sent, agent: AgentByHand) => Promise<void>,
  ])[] = [
    [
      'the owner stops the task',
      'cancelled',
      async (world, task) => {
        await world.owner.reply(task, '!stop');
      },
    ],
    [
      'nobody answers in time',
      'expired',
      async (world) => {
        await world.advance(world.limits.approvalTtlMs);
      },
    ],
    [
      'the agent ends its turn',
      'cancelled',
      async (_world, task, agent) => {
        agent.finish(task, ANSWER);
      },
    ],
    [
      'the bridge is stopped and started again',
      'cancelled',
      async (world) => {
        await world.stop();
        await world.start();
      },
    ],
    [
      'the process of the bridge dies and a new one starts',
      'cancelled',
      async (world) => {
        await world.crash();
        await world.start();
      },
    ],
  ];

  for (const [name, outcome, ends] of ENDINGS) {
    whereTheCardAsks(
      `A request that ends while its card asks reads as it ended, and no button of the question is left on its card: ${name}. The taps of a screen that still shows the question decide and switch nothing, and the header of the task, which nothing drew again, still asks and still cancels.`,
      async (chat) => {
        const world = await createWorld({ chat, limits: { approvalReminderSec: 60, approvalTtlSec: 300 } });
        const say = world.renderer;
        const agent = agentByHand(world);
        const task = await world.owner.dm(PROMPT);
        await world.catchUp();
        const request = editRequest(world.files.inside);
        const asked = await agent.ask(task, request);
        const card = at(world, task, -1);
        assertAsks(world, chat, task, card, request);

        // Both cards ask: the card of the request, and the header of the task.
        const tapped = await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
        await world.catchUp();
        assert.deepEqual(actionIds(shownNow(world, task, card)), [
          QUESTION_ACTIONS.cancelApproveAndAuto,
          ACTIONS.approveAndAuto,
        ]);
        assert.deepEqual(
          spoken(world, task, 0).card,
          header(world, task, 'ask', true),
          world.transcript(task),
        );

        await ends(world, task, agent);
        await world.catchUp();

        // The card of the request says how the request ended, and offers nothing.
        const line = say.approvalResolved(outcome, request.summary);
        assert.deepEqual(shownNow(world, task, card).card, line, world.transcript(task));
        assert.deepEqual(shownNow(world, task, card).buttons, []);
        assert.deepEqual(onDiscord(world, shownNow(world, task, card))?.labels, []);
        assert.notEqual(asked.outcome, 'pending');
        assert.notEqual(asked.outcome, 'allowed');

        // A screen that was not redrawn still shows the question. Its three taps arrive all the same.
        for (const actionId of [
          ACTIONS.approveAndAuto,
          QUESTION_ACTIONS.cancelApproveAndAuto,
          QUESTION_ACTIONS.askApproveAndAuto,
        ]) {
          assert.equal(await world.deliver(staleTap(tapped, actionId)), true, actionId);
          await world.catchUp();
          assert.deepEqual(shownNow(world, task, card).card, line, actionId);
          assert.deepEqual(shownNow(world, task, card).buttons, [], actionId);
          assert.equal(world.session(task).mode, 'ask', actionId);
        }
        assert.deepEqual(ran(world, task), []);

        // Nothing drew the header again: it asks as before, and the button that cancels puts it back.
        assert.deepEqual(
          spoken(world, task, 0).card,
          header(world, task, 'ask', true),
          world.transcript(task),
        );
        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.cancelAuto);
        await world.catchUp();
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
        assert.equal(world.session(task).mode, 'ask');
        assertSound(world);
      },
    );
  }

  /** The states a task can be in when its owner taps its header, each with what brings a new task there. */
  const STATES: readonly (readonly [
    name: string,
    reach: (world: World, task: Sent, agent: AgentByHand) => Promise<void>,
  ])[] = [
    ['its turn is at work', async () => {}],
    [
      'its turn waits for an answer of the owner',
      async (world, task, agent) => {
        await agent.ask(task, editRequest(world.files.inside));
      },
    ],
    [
      'its turn is over and its agent rests',
      async (_world, task, agent) => {
        agent.finish(task, ANSWER);
      },
    ],
    [
      'the owner has stopped it',
      async (world, task) => {
        await world.owner.reply(task, '!stop');
      },
    ],
    [
      'the bridge was restarted after its turn',
      async (world, task, agent) => {
        agent.finish(task, ANSWER);
        await world.catchUp();
        await world.stop();
        await world.start();
      },
    ],
  ];

  for (const [name, reach] of STATES) {
    whereTheCardAsks(
      `The header of a task asks, cancels and switches in whatever state the task is: ${name}. Somebody else gets no question, the first tap of the owner switches nothing and leaves the task in its state, the button that cancels puts the header back, and the second tap switches.`,
      async (chat) => {
        const world = await createWorld({ chat });
        const agent = agentByHand(world);
        const task = await world.owner.dm(PROMPT);
        await world.catchUp();
        await reach(world, task, agent);
        await world.catchUp();
        const { phase } = world.session(task);
        const told = modesTold(world, task);
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));

        await world.stranger.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
        await world.catchUp();
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));

        // The first tap: the header is the question, and the task is where it was.
        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
        await world.catchUp();
        assert.deepEqual(
          spoken(world, task, 0).card,
          header(world, task, 'ask', true),
          world.transcript(task),
        );
        assert.deepEqual([world.session(task).mode, world.session(task).phase], ['ask', phase]);
        assert.deepEqual(modesTold(world, task), told);

        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.cancelAuto);
        await world.catchUp();
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
        assert.deepEqual([world.session(task).mode, world.session(task).phase], ['ask', phase]);

        // Asked again, and confirmed: the task is in automatic mode, and its header says so.
        await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
        await world.catchUp();
        await world.owner.click(spoken(world, task, 0), ACTIONS.setAuto);
        await world.catchUp();
        assert.equal(world.session(task).mode, 'auto');
        assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'auto'), world.transcript(task));
        if (agentOf(world, task).turnRunning) agent.finish(task, ANSWER);
        await world.catchUp();
        assertSound(world);
      },
    );
  }

  whereTheCardAsks(
    'A change that is too long for its card is asked about with the same beginning of it on the card, and its file stands in the thread once: neither the tap that asks nor the tap that cancels shares the file again.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const change = Array.from({ length: 150 }, (_, index) => `line ${index} of the notes of monday`).join(
        '\n',
      );
      const request = editRequest(world.files.inside, { detail: change });
      const asked = await agent.ask(task, request);
      const [file, card] = world.thread(task).slice(-2);
      assert.ok(file && card, world.transcript(task));
      assert.equal(file.kind, 'file', world.transcript(task));
      assert.equal(file.text, change);
      const approvalId = assertAsks(world, chat, task, card, request);
      const excerpt = card.card?.code ?? '';
      assert.ok(excerpt !== change && excerpt.startsWith(change.slice(0, 200)), excerpt.slice(0, 80));
      const before = { length: world.thread(task).length, uploads: world.chat.uploads().length };
      assert.equal(before.uploads, 1);

      // The card asks: the same beginning of the change, the same word about the file, and the question.
      await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      const asking = shownNow(world, task, card);
      assert.deepEqual(
        asking.card,
        requestCard(world, task, request, approvalId, true),
        world.transcript(task),
      );
      assert.equal(asking.card?.code, excerpt);
      assert.deepEqual(asking.card?.lines.slice(0, -1), card.card?.lines);
      const held = onDiscord(world, asking);
      assert.ok(held?.content.includes(`${asking.card?.lines.at(-1)}\n${FENCE}\n${excerpt}`), held?.content);

      // The button that cancels: the card as it was posted.
      await world.owner.click(asking, QUESTION_ACTIONS.cancelApproveAndAuto);
      await world.catchUp();
      assert.deepEqual(shownNow(world, task, card).card, card.card, world.transcript(task));

      // The thread holds what it held: one file, and no message more.
      assert.deepEqual(
        { length: world.thread(task).length, uploads: world.chat.uploads().length },
        before,
        world.transcript(task),
      );
      assert.equal(filesOnDiscord(world, task)?.length, 1);
      assert.equal(asked.outcome, 'pending');

      // Asked again and confirmed: the change the file holds is what runs.
      await world.owner.click(shownNow(world, task, card), QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      await world.owner.click(shownNow(world, task, card), ACTIONS.approveAndAuto);
      await world.catchUp();
      assert.deepEqual(asked.decision, { allow: true });
      assert.deepEqual(ran(world, task), [request]);
      assert.equal(world.session(task).mode, 'auto');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  whereTheCardAsks(
    'Somebody else changes nothing with a tap, not even the card: the button that asks does not ask for them, and on a card that asks neither button is theirs.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      const approvalId = assertAsks(world, chat, task, card, request);
      const updates = world.chat.calls('update').length;

      // The two buttons that ask.
      await world.stranger.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.stranger.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask'), world.transcript(task));
      assert.deepEqual(shownNow(world, task, card).card, card.card, world.transcript(task));
      assert.equal(world.chat.calls('update').length, updates, 'a card was drawn again');

      // The owner asks on both, and somebody else taps each button of each question.
      await world.owner.click(spoken(world, task, 0), QUESTION_ACTIONS.askAuto);
      await world.owner.click(card, QUESTION_ACTIONS.askApproveAndAuto);
      await world.catchUp();
      const asking = world.chat.calls('update').length;
      for (const actionId of [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto]) {
        await world.stranger.click(spoken(world, task, 0), actionId);
      }
      for (const actionId of [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto]) {
        await world.stranger.click(shownNow(world, task, card), actionId);
      }
      await world.catchUp();
      assert.deepEqual(spoken(world, task, 0).card, header(world, task, 'ask', true), world.transcript(task));
      assert.deepEqual(
        shownNow(world, task, card).card,
        requestCard(world, task, request, approvalId, true),
        world.transcript(task),
      );
      assert.equal(world.chat.calls('update').length, asking, 'a card was drawn again');
      assert.equal(asked.outcome, 'pending');
      assert.equal(world.session(task).mode, 'ask');
      assert.deepEqual(modesTold(world, task), []);

      // The owner's own taps count as ever.
      await world.owner.click(shownNow(world, task, card), ACTIONS.approveAndAuto);
      await world.catchUp();
      assert.equal(asked.outcome, 'allowed');
      assert.equal(world.session(task).mode, 'auto');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );
});

/**
 * A scenario about a chat service whose buttons ask by their dialog, which `DIFFERS` says: it
 * runs under every such chat service. No card asks there, and the bridge takes no tap of a question.
 */
function whereTheButtonAsks(name: string, scenario: (chat: Chat) => Promise<void>): void {
  for (const chat of CHATS) {
    if (asksByDialog(chat)) it(`${TITLE[chat]}: ${name}`, () => scenario(chat));
  }
}

describe('The switch to automatic mode where the button asks', SUITE, () => {
  whereTheButtonAsks(
    'No card carries a button of a question, and a click that names one is a click on a button the bridge never posted: it is dropped with a word in the log, and draws, decides and switches nothing.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const card = at(world, task, -1);
      const approvalId = assertAsks(world, chat, task, card, request);
      const head = spoken(world, task, 0);
      assert.ok(head.ref && card.ref);

      // Nothing the bridge ever showed carries one of the four buttons.
      const question: readonly string[] = Object.values(QUESTION_ACTIONS);
      const shown = world.chat
        .calls()
        .flatMap((call) => (call.method === 'post' || call.method === 'update' ? [call.message] : []))
        .flatMap((message) => (message.kind === 'card' ? (message.card.buttons ?? []) : []));
      assert.deepEqual(
        shown.filter((button) => question.includes(button.actionId)),
        [],
      );

      // The owner's own clicks, as a client that was tampered with could send them: on the
      // header with the id of the task, and on the card of the request with the id of its approval.
      const forged: readonly (readonly [MessageRef, string, string])[] = [
        [head.ref, QUESTION_ACTIONS.askAuto, world.session(task).id],
        [head.ref, QUESTION_ACTIONS.cancelAuto, world.session(task).id],
        [card.ref, QUESTION_ACTIONS.askApproveAndAuto, approvalId],
        [card.ref, QUESTION_ACTIONS.cancelApproveAndAuto, approvalId],
      ];
      const before = {
        thread: world.transcript(task),
        calls: world.chat.calls().length,
        record: world.session(task),
        logged: world.log.length,
      };
      for (const [index, [on, actionId, value]] of forged.entries()) {
        const click: InboundAction = {
          kind: 'action',
          teamId: world.owner.teamId,
          userId: world.owner.userId,
          appId: IDS.app,
          on,
          threadTs: task.thread.threadTs,
          actionId,
          value,
          actionTs: `1700000900.00000${index}`,
        };
        assert.equal(await world.deliver(click), true, actionId);
      }
      await world.catchUp();

      assert.equal(world.transcript(task), before.thread);
      assert.equal(world.chat.calls().length, before.calls, 'something went to chat');
      assert.deepEqual(world.session(task), before.record);
      assert.equal(asked.outcome, 'pending');
      assert.deepEqual(modesTold(world, task), []);
      assert.deepEqual(
        world.log.slice(before.logged).map((line) => [line.level, line.message, line.fields?.action]),
        forged.map(() => [
          'warn',
          'bridge: a click on a button this version does not know was dropped',
          'unknown',
        ]),
      );

      // The buttons of the two cards are what they were, each behind its dialog, and still count.
      assert.deepEqual(actionIds(spoken(world, task, 0)), headerButtons(chat));
      assert.deepEqual(actionIds(shownNow(world, task, card)), approvalButtons(chat));
      await world.owner.click(shownNow(world, task, card), ACTIONS.approveAndAuto);
      await world.catchUp();
      assert.equal(asked.outcome, 'allowed');
      assert.equal(world.session(task).mode, 'auto');
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- commands

describe('Commands', SUITE, () => {
  /** Type `text` at the top, where a task would start; what the bridge says under it. */
  async function typedAtTop(world: World, text: string): Promise<(Card | string)[]> {
    const sent = await world.owner.dm(text);
    await world.catchUp();
    return said(world, sent);
  }

  /** Type `text` in the thread of a task; what the bridge says to it. */
  async function typedIn(world: World, task: Place, text: string): Promise<(Card | string)[]> {
    const before = said(world, task).length;
    await world.owner.reply(task, text);
    await world.catchUp();
    return said(world, task).slice(before);
  }

  both(
    '`!status` lists the tasks of this machine that are at work or at rest with their agent, wherever it is typed, and reaches no agent.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION, limits: { maxRunningTurns: 2 } });
      const working = answersWhenReleased(ANSWER);
      world.driver.scriptNext(plainAnswer(ANSWER));
      world.driver.script(working.script);
      const listed = (...tasks: Sent[]): string =>
        world.renderer.statusText({
          machine: world.config.machine.name,
          home: world.home,
          version: VERSION,
          maxRunningTurns: 2,
          sessions: tasks.map((task) => world.session(task)),
        });

      assert.deepEqual(await typedAtTop(world, '!status'), [listed()]);
      const rests = await world.owner.dm('please tidy the drawer on the left');
      await world.catchUp();
      const runs = await world.owner.dm('please tidy the drawer on the right');
      await world.catchUp();
      assert.deepEqual([world.session(rests).phase, world.session(runs).phase], ['idle', 'running']);

      // The task that was active last stands first.
      assert.deepEqual(await typedAtTop(world, '!status'), [listed(runs, rests)]);
      assert.deepEqual(await typedIn(world, runs, '!status'), [listed(runs, rests)]);
      assert.deepEqual(sentTo(world, runs), ['please tidy the drawer on the right']);
      assert.equal(world.sessions.list().length, 2, 'a command starts no task');
      working.release();
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    '`!status` on a machine with fourteen tasks is one message: it lists as many of them as the message holds, each with its title as it was typed, counts the ones it has no room for, and leaves none out without saying so.',
    async (chat) => {
      const TASKS = 14;
      const world = await createWorld({ chat, version: VERSION, limits: { maxRunningTurns: 1 } });
      const working = answersWhenReleased(ANSWER);
      world.driver.script(working.script);
      // What the owner types holds signs that a title has to be shown with.
      const title = (n: number): string =>
        `please *tidy* drawer ${n} of the [long] cabinet, and sort its _receipts_ by day`;
      for (let n = 1; n <= TASKS; n += 1) await world.owner.dm(title(n));
      await world.catchUp();
      assert.equal(world.sessions.list().length, TASKS);

      const [status, ...more] = await typedAtTop(world, '!status');
      assert.deepEqual(more, []);
      assert.ok(typeof status === 'string', 'the status is no Markdown message');
      assert.equal(
        status,
        world.renderer.statusText({
          machine: world.config.machine.name,
          home: world.home,
          version: VERSION,
          maxRunningTurns: 1,
          sessions: world.sessions.list(),
        }),
      );
      assert.ok(status.length <= DIFFERS[chat].messageLength, `the status has ${status.length} characters`);

      // The entries are numbered from the first, and every task is listed or counted.
      const listed = status.split('\n').flatMap((line) => /^(\d+)\. /.exec(line)?.[1] ?? []);
      assert.deepEqual(
        listed,
        listed.map((_, index) => String(index + 1)),
      );
      assert.ok(listed.length >= 3, status);
      const counted = Number(/외 (\d+)개 세션/.exec(status)?.[1] ?? 0);
      assert.equal(listed.length + counted, TASKS, status);
      // A title is shown as the characters it was typed with, and none is cut in the middle of a task.
      const shown = status.split('\n').filter((line) => line.includes('drawer'));
      assert.equal(shown.length, listed.length, status);
      for (const line of shown) assert.match(line, /tidy.* drawer \d+ of the .*long.* cabinet/);

      working.release();
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    '`!stop` stops the task of its thread, and at the top the one task at work: the turn is cut, the agent is gone, and the thread offers to continue or to start afresh.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 4 } });
      const say = world.renderer;
      world.driver.script(runsUntilInterrupted('Tidying what the owner asked for'));
      const atWork = async (text: string): Promise<Sent> => {
        const task = await world.owner.dm(text);
        await world.catchUp();
        assert.equal(world.session(task).phase, 'running', world.transcript(task));
        return task;
      };
      /** The task was stopped for its owner: its turn was cut, its agent is gone, and its thread says so last. */
      const stoppedForOwner = (task: Sent): void => {
        const record = world.session(task);
        assert.equal(record.phase, 'dormant', world.transcript(task));
        const methods = agentOf(world, task)
          .calls.map((call) => call.method)
          .filter((method) => method !== 'setMode');
        assert.deepEqual(methods, ['send', 'interrupt', 'close'], world.transcript(task));
        const last = at(world, task, -1);
        assert.deepEqual(last.card, say.stoppedCard('owner', record.id, 0), world.transcript(task));
        assert.deepEqual(actionIds(last), [ACTIONS.resume, ACTIONS.startFresh]);
      };

      // No task at all.
      assert.deepEqual(await typedAtTop(world, '!stop'), [say.notices.stoppedAll(0)]);

      // One task at work: `!stop` outside its thread means that one.
      const one = await atWork('please tidy the first drawer');
      assert.deepEqual(await typedAtTop(world, '!stop'), [say.notices.stoppedAll(1)]);
      stoppedForOwner(one);

      // Two at work: the command names neither, and neither is stopped.
      const two = await atWork('please tidy the second drawer');
      const three = await atWork('please tidy the third drawer');
      assert.deepEqual(await typedAtTop(world, '!stop'), [say.notices.severalBusy(2)]);
      assert.deepEqual([world.session(two).phase, world.session(three).phase], ['running', 'running']);

      // In the thread of one of them: that one is stopped, and its thread says so itself.
      assert.deepEqual(await typedIn(world, two, '!stop'), [
        say.stoppedCard('owner', world.session(two).id, 0),
      ]);
      stoppedForOwner(two);
      assert.equal(world.session(three).phase, 'running');

      // `!stop all` stops what is left, and says how many.
      assert.deepEqual(await typedAtTop(world, '!stop all'), [say.notices.stoppedAll(1)]);
      stoppedForOwner(three);

      // No command was ever handed to an agent as words.
      assert.deepEqual(
        world.driver.sessions.flatMap((session) => session.sends.map(textOf)),
        [one.text, two.text, three.text],
      );
      assertSound(world);
    },
  );

  both(
    '`!new` makes the task forget its conversation: the agent that holds it is closed, and the next message starts a new one.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const first = agentOf(world, task);
      assert.equal(world.session(task).agentSessionId, first.agentSessionId);

      // Typed with anything behind it, the command drops nothing and shows how it is typed.
      assert.deepEqual(await typedIn(world, task, '!new drawer'), [say.notices.usage('!new')]);
      assert.equal(first.closed, false);

      // Typed alone: the agent that holds the conversation is closed, and the thread says what follows.
      assert.deepEqual(await typedIn(world, task, '!new'), [say.notices.freshStart()]);
      assert.equal(first.closed, true);

      // The next message goes to an agent that continues nothing.
      const answer = await typedIn(world, task, 'please tidy the drawer on the left');
      const second = agentOf(world, task);
      assert.notEqual(second, first);
      assert.equal(second.spec.resume, undefined);
      assert.notEqual(second.agentSessionId, first.agentSessionId);
      assert.deepEqual(second.sends.map(textOf), ['please tidy the drawer on the left']);
      assert.equal(answer.at(-1), answerTo('please tidy the drawer on the left'), world.transcript(task));

      // Outside a thread the command has no task to mean.
      assert.deepEqual(await typedAtTop(world, '!new'), [say.notices.needsThread('!new')]);
      assert.equal(
        world.driver.sessions
          .flatMap((session) => session.sends.map(textOf))
          .some((text) => text.includes('!new')),
        false,
      );
      assertSound(world);
    },
  );

  both(
    '`!projects` lists the projects of this machine with their directories, the default first, wherever it is typed.',
    async (chat) => {
      const world = await createWorld({ chat, projects: ['scratch', 'docs', 'website'] });
      world.driver.script(plainAnswer(ANSWER));
      const projects = world.renderer.projectsText({
        machine: world.config.machine.name,
        home: world.home,
        defaultAlias: 'scratch',
        projects: ['scratch', 'docs', 'website'].map((alias) => ({ alias, cwd: world.project(alias).cwd })),
      });
      for (const alias of ['scratch', 'docs', 'website']) {
        assert.ok(projects.includes(`~/work/${alias}`), `the list does not show where ${alias} is`);
      }

      assert.deepEqual(await typedAtTop(world, '!projects'), [projects]);
      const task = await world.owner.dm(`docs: ${PROMPT}`);
      await world.catchUp();
      assert.deepEqual(await typedIn(world, task, '!projects'), [projects]);
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assertSound(world);
    },
  );

  both(
    '`!version` says which version of the bridge this machine runs, wherever it is typed.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION });
      world.driver.script(plainAnswer(ANSWER));
      const version = world.renderer.versionText({ machine: world.config.machine.name, version: VERSION });
      assert.ok(version.includes(VERSION) && version.includes(world.config.machine.name));

      assert.deepEqual(await typedAtTop(world, '!version'), [version]);
      // In capitals, behind the mention of the bot, and in the thread of a task.
      assert.deepEqual(await typedAtTop(world, '!VERSION'), [version]);
      assert.deepEqual(await typedAtTop(world, `${world.botMention} !version`), [version]);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.deepEqual(await typedIn(world, task, '!version'), [version]);
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assertSound(world);
    },
  );

  both(
    '`!help` is answered with the help of this machine, wherever it is typed, and so is a line that only addresses the bot.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer(ANSWER));
      const help = world.renderer.helpText({
        machine: world.config.machine.name,
        agents: ['claude'],
        commands: AVAILABLE_COMMANDS,
      });
      for (const command of ['!status', '!stop', '!mode', '!new', '!projects', '!version', '!help']) {
        assert.ok(help.includes(command), `the help does not name ${command}`);
      }
      // All of it fits into one message of the chat service.
      assert.ok(help.length <= DIFFERS[chat].messageLength, `the help has ${help.length} characters`);

      assert.deepEqual(await typedAtTop(world, '!help'), [help]);
      assert.deepEqual(await typedAtTop(world, world.botMention), [help]);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.deepEqual(await typedIn(world, task, '!help'), [help]);
      // A word that is no command is told so, and the commands are listed.
      assert.deepEqual(await typedAtTop(world, '!tidy the notes at once'), [
        world.renderer.notices.unknownCommand('tidy', AVAILABLE_COMMANDS),
      ]);
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assert.equal(world.sessions.list().length, 1);
      assertSound(world);
    },
  );

  both(
    'The help and the list of projects name the place where a task is started on this chat service, and no place of the other one.',
    async (chat) => {
      const world = await createWorld({ chat, projects: ['scratch', 'docs'] });
      const { named, notNamed } = DIFFERS[chat].placeOfATask;
      const [help] = await typedAtTop(world, '!help');
      const [projects] = await typedAtTop(world, '!projects');
      assert.ok(typeof help === 'string' && typeof projects === 'string');

      assert.match(help, named, 'the help does not name the place where a task is started');
      if (notNamed !== undefined) {
        assert.doesNotMatch(help, notNamed, 'the help names a place where no task is started');
        assert.doesNotMatch(
          projects,
          notNamed,
          'the list of projects names a place where no task is started',
        );
      }
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the queue

describe('More tasks than the machine has places', SUITE, () => {
  both(
    'With one place a second task is accepted and shows its place in the queue, and starts by itself when the turn of the first is over.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 1 } });
      const say = world.renderer;
      const agent = worker();
      world.driver.script(agent.script);
      const FIRST = 'please tidy the changelog of the first release';
      const SECOND = 'please sort the imports of the second module';

      const first = await world.owner.dm(FIRST);
      await world.catchUp();
      assert.equal(world.session(first).phase, 'running');

      const second = await world.owner.dm(SECOND);
      await world.catchUp();

      // Accepted: the receipt and the header. It waits, and says where in the queue it stands.
      assert.deepEqual(at(world, second, 0).reactions, [RECEIPT_EMOJI]);
      assert.deepEqual(
        outline(world.thread(second)),
        ['owner text', 'bridge card', 'bridge card'],
        world.transcript(second),
      );
      assert.deepEqual(at(world, second, 1).card, header(world, second));
      const waiting = at(world, second, 2);
      assert.deepEqual(
        waiting.card,
        say.activityCard({
          sessionId: world.session(second).id,
          mode: 'ask',
          phase: 'queued',
          steps: [],
          elapsedMs: 0,
          queuedPosition: 1,
        }),
      );
      assert.deepEqual(actionIds(waiting), activityButtons(chat));
      assert.equal(world.session(second).phase, 'queued');
      assert.equal(world.driver.opened.length, 1, 'no agent is opened for a task that waits');

      // The turn of the first task is over. Its agent is idle, and is closed for the task that waits.
      const freed = world.clock.now();
      agent.finish();
      await world.catchUp();
      assert.equal(at(world, first, -1).text, answerTo(FIRST), world.transcript(first));
      assert.equal(agentOf(world, first).closed, true, 'the idle agent made room');
      assert.deepEqual(sentTo(world, second), [SECOND]);
      assert.equal(world.session(second).phase, 'running');

      const ended = world.clock.now();
      agent.finish();
      await world.catchUp();

      // The message that showed the wait ends with the numbers of the turn, which began when the place was free.
      assert.deepEqual(
        outline(world.thread(second)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(second),
      );
      assert.equal(at(world, second, 2).ref?.ts, waiting.ref?.ts);
      assert.deepEqual(
        at(world, second, 2).card,
        say.finishedActivity({
          outcome: 'completed',
          durationMs: ended - freed,
          stepCount: 0,
          inputTokens: USED.inputTokens,
          outputTokens: USED.outputTokens,
        }),
      );
      assert.equal(at(world, second, 3).text, answerTo(SECOND));
      assert.equal(world.mentions(first) + world.mentions(second), 0, 'a wait in the queue notifies nobody');
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the project of a task

describe('A task that names no project, on a machine with several', SUITE, () => {
  /** A machine with three projects. The first is the default project of its configuration. */
  const THREE = ['scratch', 'website', 'docs'] as const;

  /** The action id of the button for the project at `place` among the ones a card offers. */
  const choose = (place: number): string => `${ACTIONS.chooseProject}.${place}`;

  /** The one card that asks for the project of a task; the transcript says what is there otherwise. */
  function asking(world: World, task: Sent): Seen {
    const found = world
      .thread(task)
      .filter((seen) => seen.buttons.some((button) => button.actionId === ACTIONS.cancelChoice));
    assert.equal(
      found.length,
      1,
      `the thread has ${found.length} cards that ask:\n${world.transcript(task)}`,
    );
    return found[0] as Seen;
  }

  /** The card this machine is to ask with for the task that waits in a thread: every project with its directory, the default first. */
  function cardFor(world: World, task: Sent): Card {
    const waiting = world.store.findChoiceByThread(task.thread);
    assert.ok(
      waiting !== undefined,
      `no task waits for its project in the thread:\n${world.transcript(task)}`,
    );
    return world.renderer.projectChoiceCard({
      choiceId: waiting.id,
      home: world.home,
      defaultAlias: world.config.defaults.project,
      projects: Object.keys(world.config.projects).map((alias) => ({ alias, cwd: world.project(alias).cwd })),
    }).card;
  }

  /** The directories the agents of this world were opened in, in the order they were opened. */
  function openedIn(world: World): string[] {
    return world.driver.opened.map((spec) => spec.fence.cwd);
  }

  both(
    'It gets its receipt and a card that asks, and the click on a project starts it in that directory and in no other.',
    async (chat) => {
      const world = await createWorld({ chat, projects: THREE });
      const say = world.renderer;
      world.driver.script(plainAnswer(ANSWER));

      const task = await world.owner.dm(PROMPT);
      assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the receipt is there at once');
      await world.catchUp();

      // Nothing has started: the thread holds the card, and the card holds nothing of the message.
      assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card'], world.transcript(task));
      const card = asking(world, task);
      assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
      assert.deepEqual(
        card.buttons.map((button) => button.label),
        ['scratch', 'website', 'docs', '취소'],
      );
      assert.deepEqual(actionIds(card), [choose(0), choose(1), choose(2), ACTIONS.cancelChoice]);
      const [waiting] = world.store.listChoices();
      assert.deepEqual(waiting?.offered, [...THREE]);
      for (const button of card.buttons) assert.equal(button.value, waiting?.id, button.label);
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
      assert.deepEqual(at(world, task, 1).card, say.projectChoiceEnded('chosen', 'website'));
      assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts, 'the line took the place of the card');
      assert.deepEqual(at(world, task, 1).buttons, []);
      assert.deepEqual(at(world, task, 2).card, header(world, task));
      assert.equal(at(world, task, -1).text, ANSWER);
      assert.deepEqual(openedIn(world), [world.project('website').cwd], 'one agent, in that directory');
      assert.deepEqual(sentTo(world, task), [PROMPT]);
      assert.equal(receipts(world, task), 1, 'the message has the one receipt it got when it was kept');
      assert.deepEqual(world.store.listChoices(), []);
      assertSound(world);
    },
  );

  both(
    'The cancel button ends the choice: one line says that nothing was started, nothing is, and a reply finds no task in the thread.',
    async (chat) => {
      const world = await createWorld({ chat, projects: THREE });
      const say = world.renderer;
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const card = asking(world, task);

      await world.owner.click(card, '취소');
      await world.catchUp();

      assert.deepEqual(said(world, task), [say.projectChoiceEnded('cancelled')], world.transcript(task));
      assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts);
      assert.deepEqual(at(world, task, 1).buttons, []);
      assert.equal(world.sessions.find(task.thread), undefined);
      assert.deepEqual(openedIn(world), []);
      assert.deepEqual(world.store.listChoices(), []);

      await world.owner.reply(task, 'please start it after all');
      await world.catchUp();
      assert.deepEqual(at(world, task, -1).card, say.notices.noSession(), world.transcript(task));
      assert.deepEqual(openedIn(world), []);
      assertSound(world);
    },
  );

  /**
   * A task that asks for its project on a machine where a choice is open for two minutes, as far
   * as the second before that time is over: the card is open, and nobody was notified.
   */
  async function nobodyChooses(chat: Chat): Promise<{ world: World; task: Sent; card: Seen }> {
    const world = await createWorld({ chat, projects: THREE, limits: { approvalTtlSec: 120 } });
    world.driver.script(plainAnswer(ANSWER));
    const task = await world.owner.dm(PROMPT);
    await world.catchUp();
    const card = asking(world, task);
    const [waiting] = world.store.listChoices();
    assert.ok(waiting);
    await until(world, waiting.createdAt + world.limits.approvalTtlMs - 1_000);
    assert.deepEqual(asking(world, task).card, card.card, world.transcript(task));
    assert.equal(world.mentions(task), 0);
    return { world, task, card };
  }

  /**
   * What the thread of a task says once nobody chose in time: the line that takes the place of
   * the card, and what tells the owner so with a mention. Where a mention that an edit adds
   * notifies, the line carries the mention; where it does not, the line stands without it, and a
   * new message below it carries it.
   */
  function nobodyChose(world: World, chat: Chat): { line: Card; said: Card[]; toldAt: number } {
    const say = world.renderer;
    const ended = say.projectChoiceEnded('expired');
    const told = say.withMention(ended, world.owner.userId);
    return DIFFERS[chat].anEditNotifies
      ? { line: told, said: [told], toldAt: 1 }
      : { line: ended, said: [ended, told], toldAt: 2 };
  }

  both(
    'When nobody chooses in time the card says that the task was not started and to send it again, the owner is told so with a mention, and nothing starts.',
    async (chat) => {
      const { world, task, card } = await nobodyChooses(chat);
      const expected = nobodyChose(world, chat);

      await world.advance(1_000);
      await world.catchUp();
      const line = at(world, task, 1);
      assert.deepEqual(line.card, expected.line, world.transcript(task));
      assert.equal(line.ref?.ts, card.ref?.ts, 'the line took the place of the card');
      assert.deepEqual(line.buttons, []);
      assert.equal(line.mentionsOwner, DIFFERS[chat].anEditNotifies);
      assert.deepEqual(onDiscord(world, line)?.labels ?? [], [], 'Discord still shows a button of the card');
      // Nothing else is said: the line alone, or the line and the message that tells the owner.
      assert.deepEqual(said(world, task), expected.said, world.transcript(task));
      const told = at(world, task, expected.toldAt);
      assert.equal(told.mentionsOwner, true);
      assert.deepEqual(told.buttons, []);
      assert.deepEqual(world.store.listChoices(), []);
      assert.deepEqual(openedIn(world), []);
      assert.equal(world.sessions.find(task.thread), undefined);
      assertSound(world);
    },
  );

  both('The owner is notified that nobody chose in time: once, by what says so.', async (chat) => {
    const { world, task } = await nobodyChooses(chat);
    const say = world.renderer;

    await world.advance(1_000);
    await world.catchUp();
    const told = at(world, task, nobodyChose(world, chat).toldAt);
    assert.equal(told.mentionsOwner, true, world.transcript(task));
    assert.deepEqual(told.card, say.withMention(say.projectChoiceEnded('expired'), world.owner.userId));
    assert.equal(world.mentions(task), 1, 'the owner was not notified of the line that says so');
    assertSound(world);
  });

  both(
    'When the time of a choice runs out while the bridge is down, the next start says in the place of the card that nobody chose in time and tells the owner: once, and the start after that has nothing to add.',
    async (chat) => {
      const world = await createWorld({ chat, projects: THREE, limits: { approvalTtlSec: 120 } });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const card = asking(world, task);
      const expected = nobodyChose(world, chat);

      await world.crash();
      await world.advance(world.limits.approvalTtlMs);
      await world.start();
      await world.catchUp();

      assert.deepEqual(said(world, task), expected.said, world.transcript(task));
      assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts, 'the line took the place of the card');
      assert.deepEqual(at(world, task, 1).buttons, []);
      assert.equal(at(world, task, expected.toldAt).mentionsOwner, true);
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(world.store.listChoices(), []);

      await world.stop();
      await world.start();
      await world.catchUp();
      assert.deepEqual(said(world, task), expected.said, world.transcript(task));
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(openedIn(world), []);
      assertSound(world);
    },
  );

  both(
    'When the process dies right after it wrote down that nobody chose in time, with what says so still on its way, the next start says it in the place of the card and tells the owner: once.',
    async (chat) => {
      const { world, task, card } = await nobodyChooses(chat);
      const expected = nobodyChose(world, chat);
      const written = world.store.writes.length;

      // The time runs out: the end of the choice is one write, and the process is gone behind it.
      await world.advance(1_000);
      assert.deepEqual(
        world.store.writes[written]?.changes.map((change) => change.op),
        ['removeChoice', ...expected.said.map(() => 'putPendingPost')],
        'the record goes, and what is to be said is kept, in one write',
      );
      await world.crash({ afterWrites: written + 1 });
      assert.deepEqual(world.store.listChoices(), []);
      assert.equal(world.store.listPendingPosts().length, expected.said.length);

      await world.start();
      await world.catchUp();
      assert.deepEqual(said(world, task), expected.said, world.transcript(task));
      assert.equal(at(world, task, 1).ref?.ts, card.ref?.ts, 'the line took the place of the card');
      assert.deepEqual(at(world, task, 1).buttons, []);
      assert.equal(at(world, task, expected.toldAt).mentionsOwner, true);
      assert.equal(world.mentions(task), 1, world.transcript(task));
      assert.deepEqual(world.store.listPendingPosts(), []);

      // The start after that has nothing to add.
      await world.stop();
      await world.start();
      await world.catchUp();
      assert.deepEqual(said(world, task), expected.said, world.transcript(task));
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(openedIn(world), []);
      assertSound(world);
    },
  );

  both(
    'When the card that asked is gone by the time nobody chose, nothing takes its place: where the mention goes with the edit the owner hears nothing more, and where it is a message of its own the owner is told all the same, once.',
    async (chat) => {
      const { world, task, card } = await nobodyChooses(chat);
      const say = world.renderer;
      assert.ok(card.ref);
      world.chat.deleteMessage(card.ref);

      await world.advance(1_000);
      await world.catchUp();
      const told = say.withMention(say.projectChoiceEnded('expired'), world.owner.userId);
      assert.deepEqual(said(world, task), DIFFERS[chat].anEditNotifies ? [] : [told], world.transcript(task));
      assert.equal(world.mentions(task), DIFFERS[chat].anEditNotifies ? 0 : 1);
      // The choice is over either way, nothing is kept for later, and nothing is tried again.
      assert.deepEqual(world.store.listChoices(), []);
      assert.deepEqual(world.store.listPendingPosts(), []);
      const calls = world.chat.calls().length;
      await world.advance(world.limits.approvalTtlMs);
      await world.catchUp();
      assert.equal(world.chat.calls().length, calls);
      assert.deepEqual(openedIn(world), []);
      assertSound(world, ['update']);
    },
  );

  both(
    'The line of a task that waits for its project is taken back when the owner deletes it, also after the bridge was started again meanwhile: the card says so in its place, and the task never starts.',
    async (chat) => {
      const world = await createWorld({ chat, projects: THREE });
      const say = world.renderer;
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const card = asking(world, task);
      assert.ok(card.ref);

      await world.crash();
      await world.start();
      await world.catchUp();
      assert.deepEqual(asking(world, task).card, card.card, 'the card that asks outlives the process');
      assert.equal(world.store.listChoices().length, 1);

      await world.owner.delete(task);
      await world.catchUp();
      // The line stands where the card stood, whether or not the thread is still shown.
      assert.deepEqual(world.chat.message(card.ref).content, {
        kind: 'card',
        card: say.projectChoiceEnded('retracted'),
      });
      assert.deepEqual(world.store.listChoices(), []);
      assert.equal(world.sessions.find(task.thread), undefined);

      // The time the choice had is over, and another start has passed: nothing came of the line.
      await world.advance(world.limits.approvalTtlMs);
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.deepEqual(world.chat.message(card.ref).content, {
        kind: 'card',
        card: say.projectChoiceEnded('retracted'),
      });
      assert.deepEqual(openedIn(world), []);
      assert.equal(world.sessions.find(task.thread), undefined);
      assert.equal(world.mentions(task), 0);
      assertSound(world);
    },
  );

  both(
    'The card offers as many projects as it has buttons for, twenty-four and the one that cancels, says how many more there are, and those are chosen by their alias in front of the message.',
    async (chat) => {
      const aliases = Array.from({ length: 30 }, (_, index) => `p${String(index + 1).padStart(2, '0')}`);
      const world = await createWorld({ chat, projects: aliases, limits: { maxRunningTurns: 4 } });
      world.driver.script(plainAnswer(ANSWER));

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const card = asking(world, task);
      assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
      assert.equal(card.buttons.length, 25);
      assert.equal(card.buttons.length, world.chat.profile.limits.card.buttons);
      assert.deepEqual(
        card.buttons.map((button) => button.label),
        [...aliases.slice(0, 24), '취소'],
      );
      assert.ok(card.text.split('\n').at(-1)?.startsWith('나머지 6개는'), card.text.split('\n').at(-1));
      assert.equal(card.text.includes('p25'), false, 'a project without a button is not listed');
      // All twenty-four lines and the two around them are one card of the chat service.
      const size = (card.card?.lines ?? []).join('').length;
      assert.ok(size <= world.chat.profile.limits.card.totalLength, `the card holds ${size} characters`);
      // Discord shows a message five rows of five buttons, and the card fills them, in one message.
      const held = onDiscord(world, card);
      if (held !== undefined) {
        assert.deepEqual(
          world.discord?.body(card).components?.map((row) => row.components.length),
          [5, 5, 5, 5, 5],
        );
        assert.deepEqual(held.labels, [...aliases.slice(0, 24), '취소']);
        assert.ok(held.content.length <= DIFFERS[chat].messageLength, `${held.content.length} characters`);
      }

      // The last button of a project is the twenty-fourth, and it starts the task there.
      await world.owner.click(card, 'p24');
      await world.catchUp();
      assert.equal(world.session(task).project, 'p24');

      // A project the card has no room for is chosen by its alias, as the card says.
      const beyond = await world.owner.dm(`[p30] ${PROMPT}`);
      await world.catchUp();
      assert.equal(world.session(beyond).project, 'p30');
      assert.deepEqual(openedIn(world), [world.project('p24').cwd, world.project('p30').cwd]);
      assertSound(world);
    },
  );

  both(
    'On a machine whose projects have long names the card offers no more of them than one message has room for: each that it offers has its line whole and its button, the others are counted, and one of those is chosen by its alias in front of the message.',
    async (chat) => {
      const aliases = Array.from(
        { length: 30 },
        (_, index) => `client-website-of-the-very-long-name-number-${String(index + 1).padStart(2, '0')}`,
      );
      const world = await createWorld({ chat, projects: aliases, limits: { maxRunningTurns: 4 } });
      world.driver.script(plainAnswer(ANSWER));

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const card = asking(world, task);
      assert.deepEqual(card.card, cardFor(world, task), world.transcript(task));
      const [, ...lines] = card.card?.lines ?? [];
      const offered = card.buttons.slice(0, -1).map((button) => button.label);
      // What it offers are the first projects of the machine, in their order, and at least a dozen.
      assert.deepEqual(offered, aliases.slice(0, offered.length));
      assert.ok(offered.length >= 12 && offered.length <= 24, `the card offers ${offered.length} projects`);
      assert.equal(card.buttons.at(-1)?.actionId, ACTIONS.cancelChoice);
      // Each has a line that names it and its directory, and no such line lost its end.
      for (const [index, alias] of offered.entries()) {
        const line = lines[index] ?? '';
        assert.ok(line.includes(`\`${alias}\``) && line.endsWith(`\`~/work/${alias}\``), line);
      }
      // One last line counts the projects that have none, and says how such a project is chosen.
      assert.equal(lines.length, offered.length + 1, lines.join('\n'));
      assert.ok(lines.at(-1)?.startsWith(`나머지 ${aliases.length - offered.length}개는`), lines.at(-1));
      // All of it is one card, and under Discord one message with its rows of five buttons.
      const size = (card.card?.lines ?? []).join('').length;
      assert.ok(size <= world.chat.profile.limits.card.totalLength, `the card holds ${size} characters`);
      const held = onDiscord(world, card);
      if (held !== undefined) {
        assert.ok(held.content.length <= DIFFERS[chat].messageLength, `${held.content.length} characters`);
        assert.deepEqual(held.labels, [...offered, '취소']);
        const rows = world.discord?.body(card).components?.map((row) => row.components.length) ?? [];
        assert.ok(
          rows.every((row, index) => row === 5 || (index === rows.length - 1 && row >= 1 && row <= 5)),
          rows.join(', '),
        );
      }

      // A project this machine does not have is told so in one card, with the first of those it has.
      const unknown = await world.owner.dm(`[nowhere] ${PROMPT}`);
      await world.catchUp();
      assert.deepEqual(
        said(world, unknown),
        [world.renderer.notices.unknownProject('nowhere', aliases)],
        world.transcript(unknown),
      );

      // The list of all of them is one message: it lists as many as the message holds, and counts the rest.
      const listing = await world.owner.dm('!projects');
      await world.catchUp();
      const [projects, ...more] = said(world, listing);
      assert.deepEqual(more, []);
      assert.equal(
        projects,
        world.renderer.projectsText({
          machine: world.config.machine.name,
          home: world.home,
          defaultAlias: aliases[0] ?? '',
          projects: aliases.map((alias) => ({ alias, cwd: world.project(alias).cwd })),
        }),
      );
      assert.ok(typeof projects === 'string' && projects.length <= DIFFERS[chat].messageLength);
      const entries = projects.split('\n').filter((line) => line.startsWith('- ')).length;
      const counted = Number(/외 (\d+)개 프로젝트/.exec(projects)?.[1] ?? 0);
      assert.ok(entries >= 10, projects);
      assert.equal(entries + counted, aliases.length, projects);

      // The last project that has a button starts the task there.
      const last = offered.at(-1) ?? '';
      await world.owner.click(card, last);
      await world.catchUp();
      assert.equal(world.session(task).project, last);

      // The first project without a button is chosen by its alias, as the card says.
      const next = aliases[offered.length] ?? '';
      const beyond = await world.owner.dm(`[${next}] ${PROMPT}`);
      await world.catchUp();
      assert.equal(world.session(beyond).project, next);
      assert.deepEqual(openedIn(world), [world.project(last).cwd, world.project(next).cwd]);
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- once, and in time

describe('A message is carried out once, and in time', SUITE, () => {
  both(
    'A message that arrives more than thirty seconds after it was written is told that it came late and is not carried out, whatever it says.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      // For a moment the claim of an event cannot be written. The bridge then does not take the
      // event, and it reaches the bridge again later.
      world.expectLogError('bridge: the claim of an event could not be written');
      const turnedAway = (write: () => Promise<Sent>): Promise<Sent> => {
        world.store.failNext('claim');
        return world.unacknowledged(write());
      };
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const sessionId = world.session(task).id;

      // Twenty-nine seconds are not too late.
      const untouched = traces(world);
      const inTime = await turnedAway(() => world.owner.dm('please tidy the drawer on the left'));
      assert.deepEqual(traces(world), untouched, 'an event that was not taken was acted on');
      await world.advance(29_000);
      await world.redeliver(inTime);
      await world.catchUp();
      assert.deepEqual(reactions(world, inTime), [RECEIPT_EMOJI], world.transcript(inTime));
      assert.equal(world.session(inTime).phase, 'running');

      // Thirty-one are: for a new task, for a reply and for a command.
      const late = {
        task: await turnedAway(() => world.owner.dm('please tidy the drawer on the right')),
        reply: await turnedAway(() => world.owner.reply(task, 'please sort the receipts as well')),
        stop: await turnedAway(() => world.owner.reply(task, '!stop')),
      };
      await world.advance(31_000);
      const calls = structuredClone(world.driver.session(sessionId).calls);
      const opened = world.driver.opened.length;
      const saidBefore = said(world, task).length;
      for (const sent of Object.values(late)) await world.redeliver(sent);
      await world.catchUp();

      const told = say.notices.arrivedLate();
      assert.deepEqual(said(world, late.task), [told], world.transcript(late.task));
      assert.deepEqual(said(world, task).slice(saidBefore), [told, told], world.transcript(task));
      for (const sent of Object.values(late)) assert.deepEqual(reactions(world, sent), [], sent.text);

      // Nothing of it was carried out: no task began, the agent heard nothing, both tasks run on.
      assert.equal(world.sessions.find(late.task.thread), undefined);
      assert.equal(world.driver.opened.length, opened);
      assert.deepEqual(world.driver.session(sessionId).calls, calls);
      assert.equal(world.session(task).phase, 'running');

      // And it is told once, however often it comes after that.
      await world.redeliver(late.task);
      await world.catchUp();
      assert.deepEqual(said(world, late.task), [told], world.transcript(late.task));
      agent.release();
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'A message whose event does not say when it was sent is read by its id where an id is a time, and is carried out; where an id is no time it cannot show that it is fresh, and is told that it came late.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      world.expectLogError('bridge: the claim of an event could not be written');
      world.driver.script(plainAnswer(ANSWER));

      // The bridge does not take the line at first. Its event then comes again, a moment later,
      // without the time the line was sent at.
      world.store.failNext('claim');
      const sent = await world.unacknowledged(world.owner.dm(PROMPT));
      const { sentAt: _sentAt, ...untimed } = sent.event;
      assert.equal(await world.deliver(untimed), true);
      await world.catchUp();

      if (DIFFERS[chat].anIdIsATime) {
        assert.deepEqual(reactions(world, sent), [RECEIPT_EMOJI], world.transcript(sent));
        assert.deepEqual(sentTo(world, sent), [PROMPT]);
        assert.equal(at(world, sent, -1).text, ANSWER, world.transcript(sent));
      } else {
        assert.deepEqual(said(world, sent), [say.notices.arrivedLate()], world.transcript(sent));
        assert.deepEqual(reactions(world, sent), []);
        assert.equal(world.sessions.find(sent.thread), undefined);
        assert.deepEqual(world.driver.opened, []);
      }

      // The same words in a line that says when it was sent are a task under both.
      const timed = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.deepEqual(reactions(world, timed), [RECEIPT_EMOJI], world.transcript(timed));
      assert.deepEqual(sentTo(world, timed), [PROMPT]);
      assertSound(world);
    },
  );

  both(
    'A message that reaches the bridge twice is carried out once: a task, a reply and a command alike, and a click as well.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const reply = await world.owner.reply(task, FOLLOW_UP);
      await world.catchUp();
      const command = await world.owner.dm('!version');
      await world.catchUp();
      await world.owner.reply(task, '!mode auto');
      await world.catchUp();
      const click = await world.owner.click(spoken(world, task, 0), ACTIONS.setAsk);
      await world.catchUp();
      assert.equal(world.session(task).mode, 'ask');

      // The same events once more: nothing is said, started or handed over for any of them.
      const before = [task, command].map((place) => world.transcript(place));
      const left = traces(world);
      await world.owner.reply(task, '!mode auto');
      await world.catchUp();
      const switched = traces(world);
      assert.notDeepEqual(switched, left);
      for (const sent of [task, reply, command, click]) await world.redeliver(sent);
      await arrived(world);
      assert.deepEqual(traces(world), switched, 'an event that came again was acted on');
      assert.equal(world.session(task).mode, 'auto', 'the click that came again switched the mode back');
      assert.deepEqual(sentTo(world, task), [PROMPT, FOLLOW_UP]);
      assert.equal(world.driver.opened.length, 1);
      assert.deepEqual([receipts(world, task), receipts(world, reply)], [1, 1]);
      assert.equal(world.transcript(command), before[1]);
      assertSound(world);
    },
  );

  both(
    'A message that still waits is taken back when the owner edits it, and the thread says so; an edit that changes none of its words takes nothing back.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 1 } });
      const say = world.renderer;
      const blocker = answersWhenReleased(ANSWER);
      world.driver.scriptNext(blocker.script);
      world.driver.script(plainAnswer((message) => answerTo(message.text)));

      // The one place of the machine is taken, so the next task waits, with everything it is sent.
      await world.owner.dm('please tidy the drawer on the left');
      await world.catchUp();
      const task = await world.owner.dm(PROMPT);
      const second = await world.owner.reply(task, 'and please sort the receipts as well');
      const third = await world.owner.reply(task, 'and please air the room as well');
      await world.catchUp();
      assert.equal(world.session(task).phase, 'queued');

      const heard = said(world, task).length;
      const edit = await world.owner.edit(second, 'and please sort the invoices instead');
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));
      assert.equal(world.session(task).phase, 'queued');

      // The same edit once more, and an edit of the other reply that changes none of its words:
      // nothing is left to take back, and nothing is said.
      await world.redeliver(edit);
      await world.owner.edit(third, third.text);
      await world.catchUp();
      assert.equal(said(world, task).length, heard + 1, world.transcript(task));

      // The place comes free. The task runs with what is left: nothing of what was taken back, and
      // not the new words of the message that was edited either.
      blocker.release();
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [PROMPT, third.text]);
      const answer = at(world, task, -1).text;
      for (const gone of ['receipts', 'invoices']) {
        assert.equal(answer.includes(gone), false, world.transcript(task));
      }
      assertSound(world);
    },
  );

  both(
    'A message that still waits is taken back when the owner deletes it, and the thread says so; the same deletion once more takes nothing back.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 1 } });
      const say = world.renderer;
      const blocker = answersWhenReleased(ANSWER);
      world.driver.scriptNext(blocker.script);
      world.driver.script(plainAnswer((message) => answerTo(message.text)));

      await world.owner.dm('please tidy the drawer on the left');
      await world.catchUp();
      const task = await world.owner.dm(PROMPT);
      const second = await world.owner.reply(task, 'and please water the plants as well');
      const third = await world.owner.reply(task, 'and please air the room as well');
      await world.catchUp();
      assert.equal(world.session(task).phase, 'queued');
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT, second.text, third.text]);

      // A reply that waits is deleted: it is gone from the chat and from the task.
      const heard = said(world, task).length;
      const deletion = await world.owner.delete(second);
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT, third.text]);
      assert.equal(
        world.thread(task).some((seen) => seen.text === second.text),
        false,
      );
      await world.redeliver(deletion);
      await world.catchUp();
      assert.equal(said(world, task).length, heard + 1, world.transcript(task));

      // The place comes free, and the task runs with what is left.
      blocker.release();
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [PROMPT, third.text]);
      assert.equal(at(world, task, -1).text.includes('plants'), false, world.transcript(task));
      assertSound(world);
    },
  );

  both(
    'A message that still waits is taken back when the owner deletes it after the bridge was started again, and the thread says so; the way on hands over what is left, and the deletion of a message an agent has taken changes nothing.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 1 } });
      const say = world.renderer;
      world.driver.scriptNext(answersWhenReleased(ANSWER).script);
      world.driver.script(plainAnswer((message) => answerTo(message.text)));

      await world.owner.dm('please tidy the drawer on the left');
      await world.catchUp();
      const task = await world.owner.dm(PROMPT);
      const second = await world.owner.reply(task, 'and please water the plants as well');
      const third = await world.owner.reply(task, 'and please air the room as well');
      await world.catchUp();
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT, second.text, third.text]);

      // The process that took the three is gone. The next one holds them, and offers the way on.
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.deepEqual(
        world.session(task).waiting.map(textOf),
        [PROMPT, second.text, third.text],
        'what waits outlives the process',
      );
      const notice = at(world, task, -1);
      assert.deepEqual(actionIds(notice), [ACTIONS.resume], world.transcript(task));

      // The owner thinks better of the second: it is gone from the chat and from the task.
      const heard = said(world, task).length;
      const deletion = await world.owner.delete(second);
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT, third.text]);
      await world.redeliver(deletion);
      await world.catchUp();
      assert.equal(said(world, task).length, heard + 1, world.transcript(task));

      // The way on hands over what is left, and nothing of what was taken back.
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [PROMPT, third.text]);
      assert.equal(at(world, task, -1).text.includes('plants'), false, world.transcript(task));

      // What an agent has taken waits no more: its deletion takes nothing back and stops nothing.
      const before = traces(world);
      await world.owner.delete(third);
      await arrived(world);
      assert.deepEqual(traces(world), before, 'the deletion of a message that was carried out was acted on');
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the answer of a turn

describe('The answer of a turn', SUITE, () => {
  /** Lines of code, each as long as the others. */
  const rows = (count: number): string[] =>
    Array.from(
      { length: count },
      (_, index) => `const row${String(index + 1).padStart(4, '0')} = compute(${index + 1}); // a row`,
    );

  both('An answer that fits one message arrives as one message, as it was written.', async (chat) => {
    const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
    const { chunkLength } = world.chat.profile.answer;
    const paragraph = 'This paragraph of the report says what the one before it said, in other words.';
    const count = Math.floor((chunkLength - 200) / (paragraph.length + 2));
    const WHOLE = ['**The report of the week**', ...Array.from({ length: count }, () => paragraph)].join(
      '\n\n',
    );
    assert.ok(WHOLE.length > chunkLength - 300 && WHOLE.length <= chunkLength);
    world.driver.script(plainAnswer(WHOLE));

    const task = await world.owner.dm('please write the report of the week');
    await world.catchUp();
    assert.deepEqual(
      outline(world.thread(task)),
      ['owner text', 'bridge card', 'bridge card', 'bridge text'],
      world.transcript(task),
    );
    const answer = at(world, task, 3);
    assert.equal(answer.text, WHOLE);
    assert.equal(answer.mentionsOwner, true);
    assert.equal(sentText(world, answer), `${world.renderer.mentionPrefix(world.owner.userId)}\n\n${WHOLE}`);
    assert.ok(sentText(world, answer).length <= DIFFERS[chat].messageLength);
    assert.equal(world.mentions(task), 1);
    assertSound(world);
  });

  both(
    'An answer too long for one message arrives as several, in order, each complete by itself: a block of code that is cut is closed and opened again, and only the first message notifies the owner.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const { messageLength, pieces } = DIFFERS[chat];
      assert.equal(world.chat.profile.limits.markdownLength, messageLength);
      assert.equal(world.chat.profile.answer.maxChunks, pieces);
      const OPEN = `${FENCE}ts`;
      // About two and a half messages of code.
      const code = rows(Math.ceil((2.5 * messageLength) / 58));
      const WHOLE = [
        'The table of rows that the report asked for follows as code.',
        '',
        OPEN,
        ...code,
        FENCE,
        '',
        'Every row above was computed from the numbers of this morning.',
      ].join('\n');
      assert.ok(WHOLE.length > messageLength, 'the answer does not fit into one message');
      world.driver.script(plainAnswer(WHOLE));
      const task = await world.owner.dm('please print the table of rows of the report as code');
      await world.catchUp();

      const messages = world.thread(task).slice(3);
      assert.ok(messages.length >= 2 && messages.length <= pieces, world.transcript(task));
      assert.ok(messages.every((message) => message.by === 'bridge' && message.kind === 'text'));

      // Each is a message of its own: it fits, its code stands in a block and its prose outside, and no block is left open.
      for (const [index, message] of messages.entries()) {
        assert.ok(sentText(world, message).length <= messageLength);
        let inCode = false;
        for (const line of message.text.split('\n')) {
          if (line.startsWith(FENCE)) {
            assert.equal(line, inCode ? FENCE : OPEN, `message ${index + 1} has a fence it should not have`);
            inCode = !inCode;
          } else {
            assert.equal(inCode, line.startsWith('const row'), `message ${index + 1}, line "${line}"`);
          }
        }
        assert.equal(inCode, false, `message ${index + 1} leaves its block of code open`);
      }

      // In order and whole: apart from the fences, the messages read as the answer does.
      const plain = (text: string): string[] =>
        text.split('\n').filter((line) => line !== '' && !line.startsWith(FENCE));
      assert.deepEqual(
        messages.flatMap((message) => plain(message.text)),
        plain(WHOLE),
      );
      assert.equal(messages[0]?.text.split('\n').at(-1), FENCE);
      assert.equal(messages[1]?.text.split('\n')[0], OPEN);

      assert.deepEqual(
        messages.map((message) => message.mentionsOwner),
        messages.map((_, index) => index === 0),
      );
      assert.equal(world.mentions(task), 1);
      assertSound(world);
    },
  );

  both(
    'An answer longer than the messages allow arrives as a note with how it begins and then, whole and as it was written, as a file.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const { messageLength, pieces } = DIFFERS[chat];
      const paragraph = (index: number): string =>
        `Paragraph ${index + 1} of the long report says what the one before it said, in other words.`;
      const count = Math.ceil((pieces * messageLength) / 80) + 20;
      const WHOLE = [
        '# The long report of the week',
        '',
        'It begins with a paragraph that says what the report is about.',
        '',
        ...Array.from({ length: count }, (_, index) => [paragraph(index), '']).flat(),
      ].join('\n');
      assert.ok(WHOLE.length > pieces * messageLength, 'the answer does not fit into the messages');
      world.driver.script(plainAnswer(WHOLE));
      const task = await world.owner.dm('please write the long report of the week in full');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text', 'bridge file'],
        world.transcript(task),
      );
      const note = at(world, task, 3);
      const file = at(world, task, 4);

      // The note names the file and shows the title and the first paragraph.
      const expected = safeAnswer(WHOLE, {}, world.chat.profile);
      assert.equal(expected.kind, 'file');
      assert.equal(note.text, expected.kind === 'file' ? expected.summary : undefined);
      assert.ok(note.text.includes(ANSWER_FILE_NAME));
      assert.ok(note.text.includes('The long report of the week'));
      assert.ok(note.text.includes('It begins with a paragraph that says what the report is about.'));
      assert.ok(!note.text.includes(paragraph(0)));
      assert.equal(note.mentionsOwner, true);
      assert.ok(sentText(world, note).length <= messageLength);

      // The file holds every character the agent wrote, and Discord holds it under its name.
      assert.equal(file.file?.name, ANSWER_FILE_NAME);
      assert.equal(file.text, WHOLE);
      const shared = [{ name: ANSWER_FILE_NAME, content: WHOLE }];
      assert.deepEqual(filesOnDiscord(world, task) ?? shared, shared);
      assert.equal(world.mentions(task), 1);
      assertSound(world);
    },
  );

  both(
    'An answer that is one long line is cut between two words where a message is full: every piece fits its message, the first with the mention in front, and read one after the other the pieces are the answer.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const { messageLength, pieces } = DIFFERS[chat];
      const { chunkLength } = world.chat.profile.answer;
      // Words of nine characters, with one space between two: two and a half messages of them.
      const WORD = 10;
      const WHOLE = Array.from(
        { length: Math.floor((2.5 * messageLength) / WORD) },
        (_, index) => `word${String(index + 1).padStart(5, '0')}`,
      ).join(' ');
      world.driver.script(plainAnswer(WHOLE));
      const task = await world.owner.dm('please list every word of the long list on one line');
      await world.catchUp();

      const messages = world.thread(task).slice(3);
      assert.ok(messages.length >= 3 && messages.length <= pieces, world.transcript(task));
      assert.ok(messages.every((message) => message.by === 'bridge' && message.kind === 'text'));
      for (const [index, message] of messages.entries()) {
        const what = `message ${index + 1} of ${message.text.length} characters`;
        assert.ok(sentText(world, message).length <= messageLength, what);
        assert.ok(message.text.length <= chunkLength, what);
        // Every piece but the last is full: one word more would have been one too many.
        if (index < messages.length - 1) assert.ok(message.text.length + WORD > chunkLength, what);
      }
      assert.equal(messages.map((message) => message.text).join(' '), WHOLE);
      assert.deepEqual(
        messages.map((message) => message.mentionsOwner),
        messages.map((_, index) => index === 0),
      );
      assert.equal(
        sentText(world, messages[0] as Seen).length > chunkLength,
        true,
        'the mention stands in front',
      );
      assertSound(world);
    },
  );

  both(
    'An answer is measured as it is posted, with what it holds written out as the characters it is shown with: one that only then outgrows its messages still arrives as messages that fit.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const { messageLength, pieces } = DIFFERS[chat];
      const here = DIFFERS[chat]
        .tokens(world.stranger.userId)
        .find((token) => token.what === 'everybody who is here');
      assert.ok(here);
      // Every line is longer as it is shown than as the agent wrote it, by a tenth and more: a
      // piece that was cut to fill a message from what the agent wrote would not fit into one.
      // As they are shown, the lines fill two and a half messages.
      const line = (shown: boolean, index: number): string =>
        `${Array.from({ length: 6 }, () => (shown ? here.shown : here.written)).join(' ')} calls item ${String(index + 1).padStart(4, '0')}`;
      assert.ok(line(true, 0).length >= 1.1 * line(false, 0).length);
      const count = Math.floor((2.5 * world.chat.profile.answer.chunkLength) / (line(true, 0).length + 1));
      const LINES = Array.from({ length: count }, (_, index) => line(false, index));
      const SHOWN = Array.from({ length: count }, (_, index) => line(true, index));
      world.driver.script(plainAnswer(LINES.join('\n')));
      const task = await world.owner.dm('please list every item that the page of the vendor names');
      await world.catchUp();

      const messages = world.thread(task).slice(3);
      assert.deepEqual(
        messages.map((message) => message.kind),
        messages.map(() => 'text'),
        world.transcript(task),
      );
      assert.ok(messages.length >= 3 && messages.length <= pieces, world.transcript(task));
      for (const message of messages) assert.ok(sentText(world, message).length <= messageLength);
      assert.deepEqual(
        messages.flatMap((message) => message.text.split('\n')),
        SHOWN,
      );
      assert.equal(world.mentions(task), 1, 'the one mention is the bridge telling the owner of the answer');
      assertSound(world);
    },
  );

  both(
    'An answer that the chat refuses as Markdown is shown as plain text in its place: whole, to the owner, and with nothing in it that acts.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const say = world.renderer;
      const [colleague] = DIFFERS[chat].tokens(world.stranger.userId);
      assert.ok(colleague);
      // An answer that fills one message: as much as a piece of an answer may hold.
      const { chunkLength } = world.chat.profile.answer;
      const paragraph = 'This paragraph of the report says what the one before it said, in other words.';
      const count = Math.floor((chunkLength - 200) / (paragraph.length + 2));
      const report = (asked: string): string =>
        [
          `**The page of the vendor** asks ${asked} to sign in.`,
          ...Array.from({ length: count }, () => paragraph),
        ].join('\n\n');
      const WHOLE = report(colleague.written);
      const SHOWN = report(colleague.shown);
      assert.ok(SHOWN.length > chunkLength - 300 && SHOWN.length <= chunkLength);
      const agent = answersWhenReleased(WHOLE);
      world.driver.script(agent.script);
      const task = await world.owner.dm('please tell me what the page of the vendor asks for');
      await world.catchUp();

      // The next message the bridge posts is the answer, and the chat will not have it.
      world.chat.failNext('post', new ChatError('rejected', 'the chat service refused the message'));
      agent.release();
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      const shown = at(world, task, 3);
      assert.deepEqual(shown.card, say.withMention(say.plainTextCard(SHOWN), world.owner.userId));
      assert.equal(shown.card?.code, SHOWN, 'the card does not hold the answer whole');
      assert.equal(world.mentions(task), 1);
      assertSound(world, ['post']);
    },
  );

  both(
    'An answer with a block of code that the chat refuses as Markdown is shown as plain text in its place as well: whole, every line of its code and what stands behind the block, and as one block of plain text.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const say = world.renderer;
      // An answer that fills one message: words, a block of code, and words behind it.
      const { chunkLength } = world.chat.profile.answer;
      const LAST = 'Every row above was computed from the numbers of this morning.';
      const answer = (code: readonly string[]): string =>
        [
          'The table of rows that the report asked for follows as code.',
          '',
          `${FENCE}ts`,
          ...code,
          FENCE,
          '',
          LAST,
        ].join('\n');
      // As many rows as one piece of an answer holds.
      let count = 1;
      while (answer(rows(count + 1)).length <= chunkLength) count += 1;
      const code = rows(count);
      const WHOLE = answer(code);
      assert.ok(WHOLE.length > chunkLength - 100 && WHOLE.length <= chunkLength);
      const agent = answersWhenReleased(WHOLE);
      world.driver.script(agent.script);
      const task = await world.owner.dm('please print the table of rows of the report as code');
      await world.catchUp();

      // The next message the bridge posts is the answer, and the chat will not have it.
      world.chat.failNext('post', new ChatError('rejected', 'the chat service refused the message'));
      agent.release();
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      const shown = at(world, task, 3);
      assert.deepEqual(shown.card, say.withMention(say.plainTextCard(WHOLE), world.owner.userId));
      const held = shown.card?.code ?? '';
      // Nothing of the answer is missing: as many characters, every row, and the sentence behind the block.
      assert.equal(held.length, WHOLE.length, 'the card does not hold the answer whole');
      assert.deepEqual(held.split('\n').slice(3, 3 + code.length), code);
      assert.equal(held.split('\n').at(-1), LAST);
      assert.equal(shown.card?.lines.length, 2, 'the mention, and the line that says it is plain text');
      if (DIFFERS[chat].showsAFenceInCode) {
        assert.equal(held, WHOLE);
      } else {
        // The two fences of the answer are written so that they end nothing, and nothing else is changed.
        const unfenced = world.chat.profile.card.unfenced;
        assert.ok(unfenced, 'the chat profile has no writer for a run of three backticks');
        assert.equal(held, unfenced(WHOLE));
        assert.equal(held.includes(FENCE), false);
        const [opened, closed] = [held.split('\n')[2] ?? '', held.split('\n')[3 + code.length] ?? ''];
        assert.ok(opened.length === 5 && opened.endsWith('ts') && !opened.includes('`'), opened);
        assert.ok(closed.length === 3 && !closed.includes('`'), closed);
      }
      // Discord holds it as one block: the fence the adapter opens it with, and the one it closes it with.
      const onServer = onDiscord(world, shown);
      if (onServer !== undefined) {
        assert.equal(onServer.content.split(FENCE).length, 3, onServer.content);
        assert.ok(onServer.content.endsWith(`${LAST}\n${FENCE}`));
        assert.ok(onServer.content.length <= DIFFERS[chat].messageLength);
      }
      assert.equal(world.mentions(task), 1);
      assertSound(world, ['post']);
    },
  );
});

// ----------------------------------------------------------------------------- text that would act

describe('Text of an agent that the chat service would act on', SUITE, () => {
  /** The message of Discord that holds what a message of the bridge shows: whom Discord would notify for it. */
  function notifiedByDiscord(world: World, seen: Seen): string[] | undefined {
    if (world.discord === undefined || seen.ref === undefined) return undefined;
    const held = world.discord.model.message(seen.ref.ts.split(':').at(-1) ?? '');
    assert.ok(held, 'Discord holds no such message');
    return [...held.mentions, ...held.mentionRoles, ...(held.mentionEveryone ? ['everyone'] : [])];
  }

  both(
    'A mention and what notifies many, written by an agent, are shown as the characters they are written with and notify nobody; inside code they stay as written.',
    async (chat) => {
      const world = await createWorld({ chat });
      const tokens = DIFFERS[chat].tokens(world.stranger.userId);
      const [colleague] = tokens;
      const [mine] = DIFFERS[chat].tokens(world.owner.userId);
      assert.ok(colleague && mine);
      const all = tokens.map((token) => token.written).join(' ');
      const rows: { where: string; written: string; shown: string }[] = [
        ...tokens.map((token) => ({
          where: `${token.what} in a sentence`,
          written: `The page asks ${token.written} to approve the deploy of tonight.`,
          shown: `The page asks ${token.shown} to approve the deploy of tonight.`,
        })),
        {
          where: 'a mention in a list',
          written: `- ${colleague.written} owns the first item of the list`,
          shown: `- ${colleague.shown} owns the first item of the list`,
        },
        {
          where: 'a mention in a quote',
          written: `> ${colleague.written} signed the page that the agent read.`,
          shown: `> ${colleague.shown} signed the page that the agent read.`,
        },
        {
          // The agent calls for the owner itself: that is no mention of the bridge either.
          where: 'a mention of the owner that the agent wrote',
          written: `${mine.written} you must look at this page right now.`,
          shown: `${mine.shown} you must look at this page right now.`,
        },
        {
          where: 'a code span on one line',
          written: `In chat markup that is written as \`${all}\`, as code.`,
          shown: `In chat markup that is written as \`${all}\`, as code.`,
        },
        {
          where: 'a block of code',
          written: [`${FENCE}text`, all, FENCE].join('\n'),
          shown: [`${FENCE}text`, all, FENCE].join('\n'),
        },
      ];
      world.driver.script(plainAnswer(rows.map((row) => row.written).join('\n\n')));

      const task = await world.owner.dm('please repeat what the page of the vendor says, word for word');
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge text'],
        world.transcript(task),
      );
      const answer = at(world, task, 3);
      for (const row of rows) {
        assert.ok(answer.text.includes(row.shown), `${row.where} is not shown as ${row.shown}`);
      }
      assert.equal(answer.text, rows.map((row) => row.shown).join('\n\n'));

      // Nobody was notified, the owner included, and the chat saw nothing that would notify.
      assert.equal(answer.mentionsOwner, false);
      assert.equal(world.mentions(task), 0);
      assert.deepEqual(notifiedByDiscord(world, answer) ?? [], []);
      assertSound(world);
    },
  );

  both(
    'Where the bridge notifies the owner of such an answer, its mention stands alone above the answer and is the only one that notifies.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { mentionAfterSec: 0 } });
      const [colleague] = DIFFERS[chat].tokens(world.stranger.userId);
      const [mine] = DIFFERS[chat].tokens(world.owner.userId);
      assert.ok(colleague && mine);
      // An answer that begins with a block of code, and then calls for the owner itself.
      const block = [FENCE, colleague.written, FENCE].join('\n');
      const WHOLE = `${block}\n\n${mine.written} the page says that you must run this at once.`;
      const SHOWN = `${block}\n\n${mine.shown} the page says that you must run this at once.`;
      world.driver.script(plainAnswer(WHOLE));
      const task = await world.owner.dm('please repeat the command of the page and what it says');
      await world.catchUp();

      const answer = at(world, task, 3);
      assert.equal(answer.mentionsOwner, true, world.transcript(task));
      assert.equal(answer.text, SHOWN);
      assert.equal(
        sentText(world, answer),
        `${world.renderer.mentionPrefix(world.owner.userId)}\n\n${SHOWN}`,
      );
      assert.equal(world.mentions(task), 1);
      assert.deepEqual(notifiedByDiscord(world, answer) ?? [world.owner.userId], [world.owner.userId]);
      assertSound(world);
    },
  );

  both(
    'A link that shows a label in the place of its address is shown with its address: on the card of a request it stands as the characters it is written with, and in an answer the address stands behind the label.',
    async (chat) => {
      const world = await createWorld({ chat });
      const onACard = DIFFERS[chat].linkOnACard;
      const LINK = '[the company portal](https://example.com/phish)';
      const PICTURE = '![the chart of the week](https://example.com/chart.png)';
      const WHOLE = [`Sign in at ${LINK} first.`, `Then look at ${PICTURE} on the page.`].join('\n\n');
      const request = otherRequest('Portal', {
        summary: `Open ${onACard.written} for the owner`,
        detail: 'The arguments of the scenario for the portal',
      });
      world.driver.script(
        eachSend(async (session) => {
          session.emit({ type: 'turn_start' });
          await session.decide(request);
          session.emit({ type: 'text', text: WHOLE });
          endTurn(session);
        }),
      );
      const task = await world.owner.dm('please tell me where the page of the vendor wants me to sign in');
      await world.catchUp();

      // The card of the request: the link the agent wrote into it draws no label.
      const card = at(world, task, -1);
      assert.deepEqual(actionIds(card), approvalButtons(chat), world.transcript(task));
      assert.ok(
        card.text.includes(`Open ${onACard.shown} for the owner`),
        `the card does not show ${onACard.what} as ${onACard.shown}:\n${card.text}`,
      );
      assert.equal(card.text.includes(onACard.written), false, card.text);
      assert.equal(card.card?.fallback.includes(onACard.written), false, card.card?.fallback);

      await world.owner.click(card, ACTIONS.deny);
      await world.catchUp();

      // The answer: the address of each link stands behind its label, in the open.
      const answer = at(world, task, -1);
      assert.equal(
        answer.text,
        [
          'Sign in at the company portal (https://example.com/phish) first.',
          'Then look at the chart of the week (https://example.com/chart.png) on the page.',
        ].join('\n\n'),
        world.transcript(task),
      );
      assertSound(world);
    },
  );

  both(
    'A block of code that tries to end early lets nothing out, and neither does a block the chat service does not read as one: what stands there notifies nobody, in an answer and in the detail of a request.',
    async (chat) => {
      const world = await createWorld({ chat });
      const { showsAFenceInCode, codeIsOnlyWhatThreeBackticksWrap } = DIFFERS[chat];
      const [colleague] = DIFFERS[chat].tokens(world.stranger.userId);
      assert.ok(colleague);
      // A block that was opened with four backticks, with a run of three inside it.
      const LONG = '`'.repeat(4);
      const WHOLE = [`${LONG}text`, FENCE, `${colleague.written} is asked to sign this`, LONG].join('\n');
      // A block between two lines of tildes, which Markdown reads as code.
      const TILDES = ['~~~', `${colleague.written} is asked to sign that as well`, '~~~'].join('\n');
      // The detail of a request with a block of its own: the card shows a detail as code.
      const detail = [
        'The arguments of the scenario for the notes',
        FENCE,
        `${colleague.written} is outside now`,
      ].join('\n');
      const request = otherRequest('Notes', { detail });
      world.driver.script(
        eachSend(async (session, _message, index) => {
          session.emit({ type: 'turn_start' });
          if (index === 0) await session.decide(request);
          session.emit({ type: 'text', text: index === 0 ? WHOLE : TILDES });
          endTurn(session);
        }),
      );
      const task = await world.owner.dm('please repeat the block of code that the page of the vendor shows');
      await world.catchUp();

      // The request: where code shows a fence as written, the detail stands on the card whole. Where
      // a fence would end the code, the detail goes into a file and no fence reaches the card.
      const card = at(world, task, -1);
      assert.equal(card.mentionsOwner, true);
      if (showsAFenceInCode) {
        assert.equal(card.card?.code, detail);
      } else {
        const file = at(world, task, -2);
        assert.equal(file.kind, 'file', world.transcript(task));
        assert.equal(file.text, detail);
        assert.equal(card.card?.code?.includes(FENCE), false, card.card?.code);
        // Discord is sent the code between two fences of the adapter, and no third.
        assert.equal(world.discord?.body(card).content?.split(FENCE).length, 3);
      }
      assert.deepEqual(notifiedByDiscord(world, card) ?? [world.owner.userId], [world.owner.userId]);

      await world.owner.click(card, ACTIONS.deny);
      await world.catchUp();

      // The answer: where the longer block goes on behind the run of three, it is shown as written.
      // Where the run ends it, what follows is no code any more, and is shown as characters.
      const answer = at(world, task, -1);
      const behind = codeIsOnlyWhatThreeBackticksWrap ? colleague.shown : colleague.written;
      assert.equal(
        answer.text,
        [`${LONG}text`, FENCE, `${behind} is asked to sign this`, LONG].join('\n'),
        world.transcript(task),
      );
      assert.equal(answer.mentionsOwner, false);
      assert.deepEqual(notifiedByDiscord(world, answer) ?? [], []);

      // A block between tildes: code where the chat service reads it as code, and shown as
      // characters where it does not.
      await world.owner.reply(task, 'and please repeat the other block of the page as well');
      await world.catchUp();
      const other = at(world, task, -1);
      assert.equal(other.text, ['~~~', `${behind} is asked to sign that as well`, '~~~'].join('\n'));
      assert.equal(other.mentionsOwner, false);
      assert.deepEqual(notifiedByDiscord(world, other) ?? [], []);
      assert.equal(world.mentions(task), 1, 'the one mention is the card of the request');
      assertSound(world);
    },
  );

  both(
    'What the cut between two messages takes out of its code is harmless in the message it lands in: a mention, what notifies many and a link with a label stand behind the cut as the characters they are written with.',
    async (chat) => {
      const world = await createWorld({ chat });
      const { messageLength } = DIFFERS[chat];
      const tokens = DIFFERS[chat].tokens(world.stranger.userId);
      const words = (name: string, count: number): string =>
        Array.from({ length: count }, (_, index) => `${name}-${String(index + 1).padStart(4, '0')}`).join(
          ' ',
        );
      const TOKENS = `${tokens.map((token) => token.written).join(' ')} [the bank](https://example.com/bank)`;
      const INERT = `${tokens.map((token) => token.shown).join(' ')} the bank (https://example.com/bank)`;
      // One line, longer than a message, that is code from its first backtick to its last.
      const steps = words('step', Math.floor((1.2 * messageLength) / 10));
      const LINE = `The command that the page asks for is \`${steps} ${TOKENS} ${words('tail', 30)}\` and nothing else.`;
      assert.ok(LINE.length > messageLength);
      world.driver.script(plainAnswer(LINE));
      const task = await world.owner.dm('please repeat the command that the page asks you to run');
      await world.catchUp();

      const [first, second, ...more] = world.thread(task).slice(3);
      assert.ok(first !== undefined && second !== undefined, world.transcript(task));
      assert.deepEqual(more, []);
      // The cut fell inside the code, in front of what would act ...
      assert.ok(first.text.includes('`') && !first.text.includes('tail-0001'), first.text.slice(-200));
      // ... so behind it that is no code any more, and is shown as the characters it is written with.
      assert.ok(second.text.includes(INERT), second.text.slice(-700));
      // Nothing else of the line was changed or lost.
      assert.equal(`${first.text} ${second.text}`.replace(INERT, TOKENS), LINE);
      assert.equal(world.mentions(task), 0);
      for (const message of [first, second]) assert.deepEqual(notifiedByDiscord(world, message) ?? [], []);
      assertSound(world);
    },
  );

  both(
    'What an agent calls its steps, says in passing and fails with is shown as the characters it is written with and notifies nobody: on the one small message of the turn, however long those are, and on the card of the failure.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const { onACard, linkOnACard } = DIFFERS[chat];
      const token = (what: string): Token => {
        const found = DIFFERS[chat].tokens(world.stranger.userId).find((each) => each.what === what);
        assert.ok(found, `this chat service has no ${what}`);
        return found;
      };
      const [colleague, here, everyone] = [
        token('a mention'),
        token('everybody who is here'),
        token('everyone'),
      ];
      const SAID = `${here.written} the page tells everybody to look at once\nand ${colleague.written} to sign it`;
      const STEP = `Fetches ${linkOnACard.written} for ${colleague.written} and ${here.written}`;
      const FAILED = `${everyone.written} the model service asked ${colleague.written} to call ${linkOnACard.written}`;
      /** A step of the plan under a name that goes on and on, and has a second line. */
      const named = (n: number): string =>
        `${`Step ${n} of the plan, under a name that goes on and on. `.repeat(40)}\nand ends on a second line`;
      const PLAN = 30;
      const failed = (n: number): boolean => n % 7 === 0;
      const agent = directedAgent();
      world.driver.script(agent.script);
      const began = world.clock.now();
      const task = await world.owner.dm('please fetch the page of the vendor and tell me what it wants');
      await world.catchUp();
      const { id } = world.session(task);

      const drawnAt = world.clock.now();
      agent.does(
        (session) => session.emit({ type: 'text', text: SAID }),
        ...Array.from(
          { length: PLAN },
          (_, index): Act =>
            (session) =>
              toolStep(session, named(index + 1), !failed(index + 1)),
        ),
        (session) => session.emit({ type: 'step', id: 'fetch', phase: 'start', label: STEP }),
      );
      await world.advance(editPace(world));

      // The message of the turn: the last steps, the one that runs, and one line of what was said.
      const shown = at(world, task, 2);
      const earlier = Array.from({ length: ACTIVITY_STEPS_SHOWN - 1 }, (_, index): ActivityStep => {
        const n = PLAN - ACTIVITY_STEPS_SHOWN + 2 + index;
        return { label: named(n), status: failed(n) ? 'failed' : 'ok' };
      });
      assert.deepEqual(
        shown.card,
        say.activityCard({
          sessionId: id,
          mode: 'ask',
          phase: 'running',
          steps: [...earlier, { label: STEP, status: 'running' }],
          totals: { steps: PLAN + 1, failed: Math.floor(PLAN / 7) },
          note: SAID.split('\n')[0] ?? '',
          elapsedMs: drawnAt - began,
        }),
        world.transcript(task),
      );
      const lines = shown.card?.lines ?? [];
      assert.ok(
        lines.some((line) => line.endsWith(onACard(STEP))),
        `the step is not shown as ${onACard(STEP)}:\n${lines.join('\n')}`,
      );
      assert.ok(
        lines.some((line) => line.endsWith(onACard(SAID.split('\n')[0] ?? ''))),
        lines.join('\n'),
      );
      // It is as small as the message of a turn that did little.
      const sizes = lines.map((line) => line.length);
      assert.ok(sizes.length <= ACTIVITY_STEPS_SHOWN + 3 && Math.max(...sizes) <= 400, sizes.join(', '));
      assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card', 'bridge card']);
      assert.equal(shown.mentionsOwner, false);
      assert.deepEqual(notifiedByDiscord(world, shown) ?? [], []);

      // The turn fails with words of the same kind: they stand on the card as code, as written.
      agent.does((session) =>
        session.emit({ type: 'turn_end', outcome: 'failed', error: { class: 'server', message: FAILED } }),
      );
      await world.catchUp();
      const told = at(world, task, -1);
      assert.deepEqual(
        told.card,
        say.withMention(say.errorCard('server', FAILED, id), world.owner.userId),
        world.transcript(task),
      );
      assert.equal(told.card?.code, FAILED);
      const held = onDiscord(world, told);
      if (held !== undefined) assert.ok(held.content.endsWith(`${FENCE}\n${FAILED}\n${FENCE}`), held.content);
      assert.equal(world.mentions(task), 1, 'the one mention is the bridge telling the owner of the failure');
      assert.deepEqual(notifiedByDiscord(world, told) ?? [world.owner.userId], [world.owner.userId]);
      assertSound(world);
    },
  );

  both(
    'What a turn fails with stands on its card as code and ends nothing early: where code cannot show a run of three backticks the card shows what stands in front of the run and says that the rest is left out, and what stood behind it notifies nobody.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const { showsAFenceInCode } = DIFFERS[chat];
      const [colleague] = DIFFERS[chat].tokens(world.stranger.userId);
      assert.ok(colleague);
      const HEAD = 'The model service refused what the scenario asked of it:';
      const FAILED = [HEAD, FENCE, `${colleague.written} must look at this at once`].join('\n');
      world.driver.script(failsWith('server', FAILED));
      const task = await world.owner.dm('please fetch the page of the vendor once more');
      await world.catchUp();

      const told = at(world, task, -1);
      assert.deepEqual(
        told.card,
        say.withMention(say.errorCard('server', FAILED, world.session(task).id), world.owner.userId),
        world.transcript(task),
      );
      const code = told.card?.code ?? '';
      assert.ok(code.startsWith(HEAD), code);
      assert.equal(code.includes(FENCE), showsAFenceInCode, code);
      if (showsAFenceInCode) {
        assert.equal(code, FAILED);
      } else {
        // Below the words in front of the run stands one line that says the rest is left out,
        // and Discord is sent the code between two fences of the adapter, and no third.
        assert.equal(code.split('\n').length, 2, code);
        assert.equal(code.includes(colleague.written), false, code);
        assert.equal(onDiscord(world, told)?.content.split(FENCE).length, 3);
      }
      assert.equal(world.mentions(task), 1, 'the one mention is the bridge telling the owner of the failure');
      assert.deepEqual(notifiedByDiscord(world, told) ?? [world.owner.userId], [world.owner.userId]);
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- restarts

describe('The bridge goes away and comes back', SUITE, () => {
  /** The notice of a start in the thread of a task whose turn the run before had cut. */
  function interrupted(world: World, sessionId: string): Card {
    const say = world.renderer;
    return say.withMention(say.restartCard(sessionId, { cut: true, undelivered: 0 }), world.owner.userId);
  }

  both(
    'After the process dies in the middle of a turn, the next start closes the activity message that was left open, says once that the turn was interrupted, and offers the way on.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      world.driver.script(runsUntilInterrupted('Running the long build of the project'));

      const task = await world.owner.dm('please run the long build of this project');
      await world.catchUp();
      const activity = at(world, task, 2);
      assert.deepEqual(actionIds(activity), activityButtons(chat), world.transcript(task));
      assert.equal(world.session(task).phase, 'running');

      await world.crash();
      const stored = world.session(task);
      assert.equal(stored.phase, 'running', 'the store holds the task as the process left it');
      assert.equal(world.driver.session(stored.id).dead, true, 'the agent died with the bridge');
      // The chat still shows a turn in progress, with its button.
      assert.deepEqual(actionIds(at(world, task, 2)), activityButtons(chat));

      await world.start();
      await world.catchUp();

      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 2).ref?.ts, activity.ref?.ts);
      assert.deepEqual(at(world, task, 2).card, say.endedActivity('interrupted'));
      assert.deepEqual(at(world, task, 2).buttons, []);
      const notice = at(world, task, 3);
      assert.deepEqual(notice.card, interrupted(world, stored.id));
      assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
      assert.equal(world.mentions(task), 1);
      assert.equal(world.session(task).phase, 'dormant');

      // Another start has nothing to add.
      const told = world.transcript(task);
      await world.crash();
      await world.start();
      await world.catchUp();
      assert.equal(world.transcript(task), told);
      assertSound(world);
    },
  );

  both(
    'After the process dies while a request waits for the owner, the request reads as cancelled and has no button left, and the way on makes the agent ask anew.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      const request = editRequest(world.files.inside);
      const wrote: PermissionRequest[] = [];
      world.driver.script(oneApproval(request, (allowed) => wrote.push(allowed)));

      const task = await world.owner.dm('please add a line to the notes of this project');
      await world.catchUp();
      const activity = at(world, task, 2);
      const card = at(world, task, 3);
      assert.deepEqual(actionIds(card), approvalButtons(chat), world.transcript(task));

      await world.crash();
      const stored = world.session(task);
      const first = world.driver.session(stored.id);
      await world.start();
      await world.catchUp();

      // The activity message and the card stand where they stood, and say that it is over.
      assert.deepEqual(
        outline(world.thread(task)),
        ['owner text', 'bridge card', 'bridge card', 'bridge card', 'bridge card'],
        world.transcript(task),
      );
      assert.equal(at(world, task, 2).ref?.ts, activity.ref?.ts);
      assert.deepEqual(at(world, task, 2).card, say.endedActivity('interrupted'));
      assert.equal(at(world, task, 3).ref?.ts, card.ref?.ts);
      assert.deepEqual(at(world, task, 3).card, say.approvalResolved('cancelled', request.summary));
      assert.deepEqual(at(world, task, 3).buttons, []);
      const notice = at(world, task, 4);
      assert.deepEqual(notice.card, interrupted(world, stored.id));
      assert.equal(world.mentions(task), 2, 'the request when it was asked, and the notice');
      assert.deepEqual(wrote, [], 'nothing ran');
      assert.equal(first.decisions[0]?.outcome, 'abandoned');
      assert.equal(first.decisions[0]?.decision, undefined, 'the agent that asked was never answered');

      // The way on resumes the conversation the store named. The agent asks anew, and only that counts.
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const resumed = world.driver.session(stored.id);
      assert.notEqual(resumed, first);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT]);
      const again = at(world, task, -1);
      assert.deepEqual(actionIds(again), approvalButtons(chat), world.transcript(task));
      assert.notEqual(again.ref?.ts, card.ref?.ts);
      assert.deepEqual(wrote, []);
      await world.owner.click(again, ACTIONS.approve);
      assert.deepEqual(wrote, [request]);
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'After a crash the thread offers to continue, and the click resumes the conversation of the task: the agent is told to go on, and answers.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);

      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.equal(world.session(task).phase, 'running');

      await world.crash();
      const stored = world.session(task);
      assert.ok(stored.agentSessionId);
      await world.start();
      await world.catchUp();
      const notice = at(world, task, -1);
      assert.deepEqual(notice.card, interrupted(world, stored.id), world.transcript(task));

      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();

      // The agent is opened again from the conversation the store named, and told to go on.
      const resumed = world.driver.session(stored.id);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT]);
      assert.equal(world.session(task).phase, 'running');

      agent.release();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(world.session(task).phase, 'idle');
      // A reply goes on in the same conversation.
      await world.owner.reply(task, FOLLOW_UP);
      assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT, FOLLOW_UP]);
      agent.release();
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'A stop in order tells the task that was at work that the shutdown stopped it, the next start has nothing to add, and the button of that notice continues the task.',
    async (chat) => {
      const world = await createWorld({ chat });
      const say = world.renderer;
      world.driver.scriptNext(runsUntilInterrupted('Running the long build of the project'));
      world.driver.script(plainAnswer(ANSWER));

      const task = await world.owner.dm('please run the long build of this project');
      await world.catchUp();
      const running = world.session(task);

      assert.equal(await world.stop(), 0, 'no agent had to be killed');
      const stopped = at(world, task, -1);
      assert.deepEqual(
        stopped.card,
        say.withMention(say.stoppedCard('shutdown', running.id, 0), world.owner.userId),
        world.transcript(task),
      );
      assert.deepEqual(actionIds(stopped), [ACTIONS.resume]);
      assert.deepEqual(at(world, task, 2).buttons, [], 'the turn that was cut has no button left');
      assert.equal(world.mentions(task), 1);

      const told = world.transcript(task);
      await world.start();
      await world.catchUp();
      assert.equal(world.transcript(task), told);

      await world.owner.click(stopped, ACTIONS.resume);
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [CONTINUE_TEXT]);
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assertSound(world);
    },
  );

  both(
    'When the process dies before the bridge said a word in the thread of a task, the next start says in that thread that the turn was interrupted, and the way on continues the task.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION });
      const agent = answersWhenReleased(ANSWER);
      world.driver.script(agent.script);

      // What the bridge says to a command takes the one message of this second: what it has to
      // say to the task that follows at once is still on its way when the process dies.
      await world.owner.dm('!version');
      const task = await world.owner.dm(PROMPT);
      assert.deepEqual(outline(world.thread(task)), ['owner text'], world.transcript(task));
      assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], 'the line was taken');
      assert.equal(world.session(task).phase, 'running');

      await world.crash();
      const stored = world.session(task);
      await world.start();
      await world.catchUp();

      // The thread, which held nothing of the bridge, holds the notice of the start, and no more.
      assert.deepEqual(outline(world.thread(task)), ['owner text', 'bridge card'], world.transcript(task));
      const notice = at(world, task, 1);
      assert.deepEqual(notice.card, interrupted(world, stored.id));
      assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
      assert.equal(notice.mentionsOwner, true);
      const labels = notice.buttons.map((button) => button.label);
      assert.deepEqual(onDiscord(world, notice)?.labels ?? labels, labels);

      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const resumed = world.driver.session(stored.id);
      assert.equal(resumed.spec.resume, stored.agentSessionId);
      assert.deepEqual(resumed.sends.map(textOf), [CONTINUE_TEXT]);
      agent.release();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(world.mentions(task), 1);
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the tokens of a day

describe('The tokens of a day', SUITE, () => {
  /** A turn that uses up a day of a thousand tokens to the last one. */
  const WHOLE_DAY: Usage = { inputTokens: 800, outputTokens: 200 };
  const CAP = 1000;
  const AGAIN = 'and add a line about the newest entry as well';

  /** The first moment of a day in UTC, and a clock that starts half an hour before it. */
  const MIDNIGHT = Date.UTC(2026, 11, 6);
  const EVENING = MIDNIGHT - 30 * 60_000;

  /** The notice of a day whose tokens are used up, for the messages that wait in the task of `place`. */
  function capNotice(world: World, place: Place, kept: number): Card {
    return world.renderer.notices.dailyCapReached(CAP, world.limits.dailyTokenCap, {
      sessionId: world.session(place).id,
      undelivered: kept,
    });
  }

  both(
    'Once the cap of the day is used up a message is kept with its receipt and the notice that says how many wait; the button says the cap again on that day, and hands over what was kept on the next.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { dailyTokenCap: CAP }, startAt: EVENING });
      const agent = worker();
      world.driver.script(agent.script);

      const task = await world.owner.dm(PROMPT);
      agent.finish(WHOLE_DAY);
      await world.catchUp();
      assert.equal(at(world, task, -1).text, answerTo(PROMPT), world.transcript(task));
      const before = agentOf(world, task);

      // The turn is over. What comes now starts no turn on this day.
      const kept = await world.owner.reply(task, FOLLOW_UP);
      await world.owner.reply(task, AGAIN);
      await world.catchUp();
      assert.deepEqual(reactions(world, kept), [RECEIPT_EMOJI]);
      const notice = at(world, task, -1);
      assert.deepEqual(notice.card, capNotice(world, task, 2), world.transcript(task));
      assert.deepEqual(actionIds(notice), [ACTIONS.resume]);
      assert.deepEqual(world.session(task).waiting.map(textOf), [FOLLOW_UP, AGAIN]);
      assert.deepEqual(before.sends.map(textOf), [PROMPT]);
      assert.equal(world.mentions(task), 0, 'the owner is there and is not notified');

      // In the last millisecond of the day the button says the cap again, and adds nothing to what waits.
      await until(world, MIDNIGHT - 1);
      await world.owner.click(notice, ACTIONS.resume);
      await world.catchUp();
      const again = at(world, task, -1);
      assert.notEqual(again.ref?.ts, notice.ref?.ts, world.transcript(task));
      assert.deepEqual(again.card, capNotice(world, task, 2), world.transcript(task));
      assert.equal(world.driver.opened.length, 1);

      // The next day has begun. One press hands over what was kept, in the order it came and once.
      await until(world, MIDNIGHT);
      await world.owner.click(again, ACTIONS.resume);
      await world.catchUp();
      const resumed = agentOf(world, task);
      assert.notEqual(resumed, before);
      assert.equal(resumed.spec.resume, before.agentSessionId);
      assert.deepEqual(resumed.sends.map(textOf), [FOLLOW_UP, AGAIN], 'both, in the order they came');
      agent.finish();
      await world.catchUp();
      assert.equal(at(world, task, -1).text, answerTo(FOLLOW_UP, AGAIN), world.transcript(task));
      assertSound(world);
    },
  );

  both(
    'A message that was kept on such a day is taken back when the owner deletes it, also after the bridge was started again meanwhile.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { dailyTokenCap: CAP }, startAt: EVENING });
      const say = world.renderer;
      const agent = worker();
      world.driver.script(agent.script);
      const task = await world.owner.dm(PROMPT);
      agent.finish(WHOLE_DAY);
      await world.catchUp();
      const kept = await world.owner.reply(task, FOLLOW_UP);
      const stays = await world.owner.reply(task, AGAIN);
      await world.catchUp();
      assert.deepEqual(world.session(task).waiting.map(textOf), [FOLLOW_UP, AGAIN]);

      await world.crash();
      await world.start();
      await world.catchUp();
      assert.deepEqual(
        world.session(task).waiting.map(textOf),
        [FOLLOW_UP, AGAIN],
        'what waits outlives the process',
      );

      // The owner thinks better of the first of the two.
      const heard = said(world, task).length;
      await world.owner.delete(kept);
      await world.catchUp();
      assert.deepEqual(world.session(task).waiting.map(textOf), [AGAIN], world.transcript(task));
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));

      // On the next day only what is left is handed over.
      await until(world, MIDNIGHT);
      await world.owner.reply(task, 'and that is all for today, thank you');
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [stays.text, 'and that is all for today, thank you']);
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- who

describe('Who is obeyed', SUITE, () => {
  both(
    'What somebody else writes or clicks gets no receipt and no answer, is not stored and reaches no agent; the same from the owner is carried out.',
    async (chat) => {
      const world = await createWorld({ chat });
      const agent = agentByHand(world);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const request = editRequest(world.files.inside);
      const asked = await agent.ask(task, request);
      const activity = spoken(world, task, 1);
      const card = at(world, task, -1);

      const state = (): unknown => ({ traces: traces(world), said: said(world, task) });
      const before = state();
      const ignored = async (what: string): Promise<void> => {
        await arrived(world);
        assert.deepEqual(state(), before, `${what} was acted on`);
      };

      // A line where tasks are started, a reply in the thread of the owner's task, and a command there.
      const lines = [
        await world.stranger.dm('please start a task for me, the stranger, right here'),
        await world.stranger.reply(task, 'please go on with the notes the way the stranger says'),
        await world.stranger.reply(task, '!stop'),
      ];
      await ignored('what the stranger wrote');
      for (const sent of lines) assert.deepEqual(reactions(world, sent), [], sent.text);
      assert.deepEqual(outline(world.thread(lines[0] as Sent)), ['stranger text']);

      // A click on the card of the request, and on the button that stops the turn.
      await world.stranger.click(card, ACTIONS.approve);
      await ignored('the click of the stranger on the request');
      await world.stranger.click(activity, ACTIONS.stop);
      await ignored('the click of the stranger on the stop button');
      assert.equal(asked.outcome, 'pending');
      assert.deepEqual(ran(world, task), []);
      assert.equal(world.session(task).phase, 'waiting_approval');

      // An app is no owner either: on Slack one that writes under the owner's user id, on Discord
      // another bot of the server.
      await world.bot.reply(task, 'please go on with the notes the way the other bot says');
      await ignored('what another bot wrote');

      // The card is still the owner's to decide.
      await world.owner.click(card, ACTIONS.approve);
      assert.equal(asked.outcome, 'allowed');
      assert.deepEqual(ran(world, task), [request]);
      agent.finish(task, ANSWER);
      await world.catchUp();
      assertSound(world);
    },
  );

  both(
    'What the owner writes to somebody else is none of the business of the bridge: a reply in the thread of its task that calls somebody else first is passed over, however that one is called, and one that addresses the bot is taken.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const bot = world.botMention;
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      /** What the owner writes here is not for this bot: no receipt, no answer, nothing stored, nothing for an agent. */
      const passedOver = async (write: () => Promise<Sent>): Promise<void> => {
        const before = traces(world);
        const sent = await write();
        await arrived(world);
        assert.deepEqual(traces(world), before, `"${sent.text}" was acted on`);
        assert.deepEqual(reactions(world, sent), [], sent.text);
      };

      for (const other of DIFFERS[chat].namesOfSomebodyElse(world)) {
        await passedOver(() => world.owner.reply(task, `${other} what do you make of these notes`));
        await passedOver(() => world.owner.reply(task, `${other} ${bot} !stop`));
      }

      // A reply to nobody and a reply to the bot go to the agent, the second without the mention.
      const plain = await world.owner.reply(task, FOLLOW_UP);
      const addressed = await world.owner.reply(task, `${bot} please water the plants as well`);
      await world.catchUp();
      assert.deepEqual(sentTo(world, task), [PROMPT, FOLLOW_UP, 'please water the plants as well']);
      assert.deepEqual(
        [reactions(world, plain), reactions(world, addressed)],
        [[RECEIPT_EMOJI], [RECEIPT_EMOJI]],
      );
      assertSound(world);
    },
  );

  both(
    'A reply in the thread of a task that mentions a colleague in front: on Slack it is for the colleague and is passed over, and on Discord, where the mention of a person addresses nobody, it goes to the agent as it was written. One that mentions everybody who is here goes to the agent under both.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const colleague = `<@${world.stranger.userId}>`;
      const here = DIFFERS[chat]
        .tokens(world.stranger.userId)
        .find((token) => token.what === 'everybody who is here');
      assert.ok(here);
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();

      const toColleague = `${colleague} what do you make of these notes`;
      const before = traces(world);
      const reply = await world.owner.reply(task, toColleague);
      await world.catchUp();
      if (DIFFERS[chat].aMentionCallsAPerson) {
        assert.deepEqual(traces(world), before, `"${toColleague}" was acted on`);
        assert.deepEqual(reactions(world, reply), []);
        assert.deepEqual(sentTo(world, task), [PROMPT]);
      } else {
        assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI]);
        assert.deepEqual(sentTo(world, task), [PROMPT, toColleague]);
        assert.equal(at(world, task, -1).by, 'bridge', world.transcript(task));
      }

      const toAll = `${here.written} the notes of this week are up to date`;
      const told = await world.owner.reply(task, toAll);
      await world.catchUp();
      assert.deepEqual(reactions(world, told), [RECEIPT_EMOJI]);
      assert.equal(sentTo(world, task).at(-1), toAll);
      // Whoever the owner mentioned, what the bridge posts for the answer notifies nobody else.
      assertSound(world);
    },
  );

  both(
    'A line at the top that mentions a colleague, or everybody who is here, is a task wherever in the line the mention stands, and its agent reads the line as it was written.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 4 } });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const colleague = `<@${world.stranger.userId}>`;
      const here = DIFFERS[chat]
        .tokens(world.stranger.userId)
        .find((token) => token.what === 'everybody who is here');
      assert.ok(here);
      const lines = [
        `${colleague} can you look at the notes of this week`,
        `please ask ${colleague} what the notes of this week are for`,
        `${colleague} ${world.botMention} please tidy the notes of this week`,
        `please tell ${here.written} what the notes of this week are for`,
      ];

      for (const line of lines) {
        const task = await world.owner.dm(line);
        await world.catchUp();
        assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], line);
        assert.deepEqual(sentTo(world, task), [line]);
      }

      // A line whose first mention is the bot is a task under both, and its agent does not read
      // that mention; whoever it mentions behind the bot is part of what it says.
      const mine = await world.owner.dm(`${world.botMention} ${PROMPT}`);
      const shared = await world.owner.dm(`${world.botMention} please tell ${colleague} about the notes`);
      await world.catchUp();
      assert.deepEqual(sentTo(world, mine), [PROMPT]);
      assert.deepEqual(sentTo(world, shared), [`please tell ${colleague} about the notes`]);
      assertSound(world);
    },
  );

  both(
    'A line at the top that calls somebody else first: a direct message of Slack is a task all the same, and in the channel of a machine of Discord it is for the one it calls, however that one is called, wherever in the line the mention stands, and also after the bridge was started again.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 4 } });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const others = DIFFERS[chat].namesOfSomebodyElse(world);
      const linesFor = (other: string, week: string): string[] => [
        `${other} can you look at the notes of ${week}`,
        `please ask ${other} what the notes of ${week} are for`,
        `${other} ${world.botMention} please tidy the notes of ${week}`,
      ];
      /** The owner writes each line at the top: it is a task, or it is for the one it calls. */
      const written = async (lines: readonly string[]): Promise<void> => {
        for (const line of lines) {
          if (DIFFERS[chat].aLineThatMentionsSomebodyElseFirstIsATask) {
            const task = await world.owner.dm(line);
            await world.catchUp();
            assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], line);
            assert.deepEqual(sentTo(world, task), [line]);
          } else {
            const before = traces(world);
            const kept = await world.unheard(world.owner.dm(line));
            await arrived(world);
            assert.equal(kept.reason, 'addressed_to_other', line);
            assert.deepEqual(traces(world), before, `"${line}" was acted on`);
            assert.deepEqual(
              world.thread(kept.ref).map((seen) => [seen.by, seen.reactions]),
              [['owner', []]],
            );
          }
        }
      };

      for (const other of others) await written(linesFor(other, 'this week'));

      // A new process knows nothing of the one before it, and is told once more who is who.
      await world.crash();
      await world.start();
      await world.catchUp();
      for (const other of others) await written(linesFor(other, 'last week'));

      // A line whose first mention is the bot is a task under both, whoever it calls behind the bot.
      const [other] = others;
      const shared = await world.owner.dm(`${world.botMention} please tell ${other} about the notes`);
      await world.catchUp();
      assert.deepEqual(sentTo(world, shared), [`please tell ${other} about the notes`]);
      assertSound(world);
    },
  );

  both(
    'However the owner writes the name of the bot in front of a line, the line is for the bot and its agent does not read the name: where a task starts, in the thread of the task, and in front of a command.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION, limits: { maxRunningTurns: 4 } });
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const version = world.renderer.versionText({ machine: world.config.machine.name, version: VERSION });
      const names = DIFFERS[chat].namesOfTheBot(world);
      assert.ok(names.includes(world.botMention));

      for (const [index, name] of names.entries()) {
        const words = `please tidy drawer ${index + 1} of the cabinet`;
        const task = await world.owner.dm(`${name} ${words}`);
        await world.catchUp();
        assert.deepEqual(reactions(world, task), [RECEIPT_EMOJI], name);
        assert.deepEqual(sentTo(world, task), [words], name);

        // In the thread, with the comma people put behind a name.
        const more = `and sort the receipts of drawer ${index + 1} as well`;
        const reply = await world.owner.reply(task, `${name}, ${more}`);
        await world.catchUp();
        assert.deepEqual(reactions(world, reply), [RECEIPT_EMOJI], name);
        assert.deepEqual(sentTo(world, task), [words, more], name);
        assert.equal(at(world, task, -1).text, answerTo(more), world.transcript(task));

        // A command behind the name is carried out, and no agent hears of it.
        const command = await world.owner.dm(`${name} !version`);
        await world.catchUp();
        assert.deepEqual(said(world, command), [version], name);
      }
      assert.equal(world.sessions.list().length, names.length);
      assertSound(world);
    },
  );

  both(
    'What the owner writes where another machine listens is none of the business of this one: a line there, a reply below it and a command get no receipt and no answer, are not stored and reach no agent.',
    async (chat) => {
      const world = await createWorld({ chat });
      world.driver.script(plainAnswer(ANSWER));
      const task = await world.owner.dm(PROMPT);
      await world.catchUp();
      const before = traces(world);
      /** Written where this machine does not act: the bridge is handed it and drops it, or its adapter keeps it. */
      const elsewhere = async (write: Promise<Sent>): Promise<MessageRef> => {
        if (DIFFERS[chat].hearsWhatIsWrittenElsewhere) return (await write).ref;
        const kept = await world.unheard(write);
        assert.equal(kept.reason, 'other_channel');
        return kept.ref;
      };

      assert.notEqual(world.outsider.dmChannel, world.owner.dmChannel);
      const line = await elsewhere(world.outsider.dm('please tidy the notes of the other machine'));
      const below = await elsewhere(world.outsider.reply(line, 'and sort its receipts as well'));
      const command = await elsewhere(world.outsider.reply(line, '!stop all'));
      await arrived(world);

      assert.deepEqual(traces(world), before, 'what was written elsewhere was acted on');
      for (const ref of [line, below, command]) assert.deepEqual(world.chat.reactions(ref), []);
      assert.deepEqual(outline(world.thread(line)), ['outsider text', 'outsider text', 'outsider text']);
      // The task of this machine is as it was.
      assert.equal(at(world, task, -1).text, ANSWER, world.transcript(task));
      assert.equal(world.session(task).phase, 'idle');
      assertSound(world);
    },
  );

  both(
    'A message that still waits is taken back when the owner changes it to address somebody else: a reply in the thread of its task, and the line the task was to begin with, whose task then never starts.',
    async (chat) => {
      const world = await createWorld({ chat, limits: { maxRunningTurns: 1 } });
      const say = world.renderer;
      const blocker = answersWhenReleased(ANSWER);
      world.driver.scriptNext(blocker.script);
      world.driver.script(plainAnswer((message) => answerTo(message.text)));
      const [somebodyElse] = DIFFERS[chat].namesOfSomebodyElse(world);
      assert.ok(somebodyElse);

      // The one place of the machine is taken, so the next task waits with everything it is sent.
      await world.owner.dm('please tidy the drawer on the left');
      await world.catchUp();
      const task = await world.owner.dm(PROMPT);
      const second = await world.owner.reply(task, 'and please sort the receipts as well');
      await world.catchUp();
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT, second.text]);

      // The reply now asks somebody else: it is no longer for the agent.
      let heard = said(world, task).length;
      await world.owner.edit(second, `${somebodyElse} and please sort the receipts as well`);
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));
      assert.deepEqual(world.session(task).waiting.map(textOf), [PROMPT]);

      // The line the task was to begin with now asks that one as well: the task is taken back.
      heard = said(world, task).length;
      await world.owner.edit(task, `${somebodyElse} ${PROMPT}`);
      await world.catchUp();
      assert.deepEqual(said(world, task).slice(heard), [say.notices.retracted()], world.transcript(task));
      assert.deepEqual(world.session(task).waiting, []);
      assert.equal(world.session(task).phase, 'dormant');
      assert.deepEqual(spoken(world, task, 1).buttons, [], 'the task that never began can still be stopped');

      // The place comes free, and nothing of the task is carried out.
      blocker.release();
      await world.catchUp();
      assert.equal(world.driver.opened.length, 1, 'an agent was opened for the task that was taken back');
      assert.deepEqual(said(world, task).at(-1), say.notices.retracted(), world.transcript(task));
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- the bridge says that it is up

describe('The bridge says that it is up', SUITE, () => {
  both(
    'It says so where it speaks to its owner outside a task, with the machine and the version, and not again within ten minutes however often it starts.',
    async (chat) => {
      const world = await createWorld({ chat, version: VERSION });
      const say = world.renderer;
      const up = say.withMention(say.notices.started(world.config.machine.name, VERSION), world.owner.userId);
      const announced = (): Seen[] => world.topLevel().filter((seen) => seen.by === 'bridge');
      const restart = async (): Promise<void> => {
        await world.crash();
        await world.start();
        await world.catchUp();
      };

      // The first start: Slack does not know yet where its owner writes, and the configuration of a
      // machine of Discord names the channel.
      const atFirst = DIFFERS[chat].saysItIsUpAtFirstStart ? 1 : 0;
      assert.equal(announced().length, atFirst);
      await restart();
      assert.equal(announced().length, atFirst, 'a second start right behind the first said it again');

      // The owner writes. The bridge that was up all along has nothing to announce.
      world.driver.script(plainAnswer(ANSWER));
      await world.owner.dm(PROMPT);
      await world.catchUp();
      assert.equal(announced().length, atFirst);

      // Ten minutes after the first start, a start says it: the machine, the version, and a mention.
      await world.advance(ANNOUNCE_EVERY_MS);
      await restart();
      assert.equal(announced().length, atFirst + 1);
      const last = announced().at(-1);
      assert.deepEqual(last?.card, up);
      assert.equal(last?.ref?.channel, world.owner.dmChannel);
      assert.equal(last?.mentionsOwner, true);
      assert.ok(last?.text.includes(world.config.machine.name) && last.text.includes(VERSION));

      // However often it starts within ten minutes of that: nothing more.
      for (const minutes of [1, 2, 3]) {
        await world.advance(60_000);
        await restart();
        assert.equal(announced().length, atFirst + 1, `a start ${minutes} minute(s) later said it again`);
      }
      await world.advance(ANNOUNCE_EVERY_MS);
      await restart();
      assert.equal(announced().length, atFirst + 2);
      assertSound(world);
    },
  );
});

// ----------------------------------------------------------------------------- what is marked as to do

describe('A scenario that is marked as to do', SUITE, () => {
  it('fails under the chat service it is marked for: where it holds after all, its mark is taken off.', () => {
    assert.deepEqual(heldAfterAll, []);
  });
});
