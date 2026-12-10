/**
 * What the black-box scenarios of the daemon share on a machine whose chat service is Discord:
 * what `bridge.ts` is for a machine of Slack. A machine in a temporary directory, the two
 * stand-ins it talks to, the daemon as a process of its own, and the proof that nothing of it
 * stays.
 *
 * A machine is a temporary root that holds everything a run writes: a home directory with the
 * configuration of a bridge whose chat service is Discord (the server, the machine channel,
 * the owner and the application of the stand-in), `discord.env` with the token the stand-in
 * accepts and `agent.env` with one planted value (all values fake), a project directory, and
 * the temporary directory of the daemon and its agents. Beside it stand a stand-in Discord and a
 * fake model, both on 127.0.0.1. The daemon is `test/e2e/entry.ts` behind its door for Discord,
 * started as `bridge.ts` starts one: a process of its own that leads its own process group,
 * with an environment of four variables (the search path, the home directory, the temporary
 * directory and the language) and nothing of the environment of the test.
 *
 * A daemon here waits by the times of production but for the waits its machine names
 * (`DaemonWaits`), which go through the door `entry.ts` has for them. A wait is named where a
 * scenario would otherwise sit it out although its length shows nothing: it changes how long
 * the daemon waits, and nothing of what it does. Every machine names the pace of the outbox
 * (`PACE_MS`), because hardly a scenario does not wait for a message of the bot; the others are
 * named by the scenario that would wait for them, which says why. What these times are in
 * production, and that a daemon that is named none waits by them, is held by unit tests
 * (`test/unit/app-waits.test.ts`).
 *
 * Chat is what the stand-in's model of the server holds (`FakeDiscord.world`). A person writes
 * and clicks through the builders of the stand-in, so Discord sends the daemon what it sends
 * for that, and what the bot wrote is read as the server shows it at that moment: a message at
 * the top of the machine channel, or in the thread that hangs on a message there, which is a
 * channel with the id of that message. What the daemon asked of Discord, request by request, is
 * in the records of the stand-in (`machine.chat.fake`), and `Chat.amiss` reads them for what a
 * bridge must never send: it is asked at the end of every machine.
 *
 * A person presses a button the message shows at that moment, and no other. Several taps can
 * follow each other faster than the daemon changes the message (`Person.clicks`), and what
 * Discord answers to the acknowledgement of a click can be kept back, so that the bridge is
 * handed that click behind what happens meanwhile (`Person.clickHeardOfLate`).
 *
 * Every wait in here is a wait for a fact (a record of a stand-in, a file, a process that is
 * gone) with a time limit, and a wait that runs out says what the machine looked like at that
 * moment. A fact is looked for every few milliseconds (`Machine.until`), and one that the
 * stand-in Discord records itself is waited for there (`Machine.recorded`): that wait is over
 * with the record. A daemon that refuses an event leaves no record at the stand-in;
 * `Machine.caughtUp` is the wait for that: Discord's own word of how far its client has read.
 *
 * What `doctor` says of a daemon is the row of the real checks about the health file the daemon
 * wrote, run in the test process (`Machine.doctorOnDaemon`). The command itself is not started:
 * it would ask the service manager of the account the tests run as.
 *
 * Nothing stays behind. `Bench.machine` ties the end of a machine to the end of its scenario,
 * however that ends: every process the machine started is killed, the stand-ins are closed and
 * the root is removed. What is still there afterwards is a finding, and so are a daemon that
 * tried to leave this machine, a stand-in that failed inside itself and what a daemon sent
 * that a bridge must never send; `Bench.assertNothingLeft`, which the test file calls in its
 * own `after` hook, fails the file over each. A test process that is told to end (an interrupt
 * at the terminal, a runner that gives up) ends its machines first. Only one that is killed
 * outright cleans up nothing: the daemon it leaves stops by itself (`entry.ts`), and the root
 * of the scenario that was running stays in the temporary directory of the system.
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { processExists } from '../../src/cli.ts';
import { bridgePaths } from '../../src/config.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { Card, SessionRecord } from '../../src/core/types.ts';
import { LOCK_FILE } from '../../src/daemon.ts';
import { type CheckResult, runDoctor } from '../../src/doctor.ts';
import { type Health, healthFile, readHealth } from '../../src/health.ts';
import {
  claudeScratchName,
  claudeScratchRoot,
  descendantsOf,
  FakeAnthropic,
  type FakeRouter,
  killProcesses,
  type ProcessRow,
  processTable,
  TEST_MODEL,
  TEST_PATH,
} from '../fakes/fake-anthropic.ts';
import {
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  CALLBACK_TYPE,
  FakeDiscord,
  type FakeDiscordOptions,
  type FakeInteraction,
  type FakeMessage,
  type FakeRequest,
  IDS,
  interactiveComponents,
  MESSAGE_FLAG,
  type Person as Member,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { blockedConnections } from '../fakes/loopback-guard.ts';
import {
  type Exit,
  type LogLine,
  MACHINE_NAME,
  PLANTED_KEY,
  PROJECT_ALIAS,
  REPOSITORY,
  type Snapshot,
  WAIT_MS,
} from './bridge.ts';

// ----------------------------------------------------------------------------- what every scenario knows

// A machine of Discord is the machine of `bridge.ts` with another chat service: its name, its
// project, the planted value and the patience of a wait are the same, and are said there.
export type { Exit, LogLine, Snapshot } from './bridge.ts';
export {
  MACHINE_NAME,
  PLANTED_KEY,
  PROCESSES_EVERY_MS,
  PROJECT_ALIAS,
  REPOSITORY,
  VERSION,
  WAIT_MS,
} from './bridge.ts';

/** The word that tells the entry that the address behind it is the REST API of Discord. */
const DISCORD_DOOR = 'discord';

/** How a line of a daemon's error output begins that reports a connection its loopback guard refused. */
const REFUSED_CONNECTION = 'e2e entry: refused a connection that leaves this machine: ';

/**
 * Waits of a daemon that a machine names in place of the times the daemon waits by in
 * production, in milliseconds, under the names `entry.ts` takes them by.
 */
export type DaemonWaits = {
  /** The least time between two messages into one conversation. A second in production. */
  postIntervalMs?: number;
  /** How long what is still to be sent gets to leave when the daemon stops. Fifteen seconds in production. */
  shutdownSendMs?: number;
  /**
   * The shortest and the longest wait before an attempt to reach Discord that follows a failed
   * one. One second and fifteen in production.
   */
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** The least time between two Identifies of one daemon. Five and a half seconds in production. */
  identifySpacingMs?: number;
};

/**
 * The pace every machine names for its daemon: the least time between two messages into one
 * conversation, ten milliseconds where production waits a second. No scenario holds the daemon
 * to the length of that second, which is held with a clock of its own
 * (`test/unit/outbox.test.ts`, `test/unit/app-waits.test.ts`): a scenario would only sit it out
 * with every message of a thread. The pace is not nothing, so the outbox still gives every
 * message of a conversation its turn by the clock.
 */
export const PACE_MS = 10;

/**
 * The waits a scenario names whose daemon has to reach Discord again: it tries again at once,
 * where production waits one second and up to fifteen before an attempt that follows a failed
 * one, and five and a half between two Identifies. How long a daemon waits before it tries
 * again is held by the unit tests of the gateway client, with a clock of their own
 * (`test/unit/discord-gateway.test.ts`).
 */
export const TRIES_AGAIN_AT_ONCE: DaemonWaits = {
  reconnectMinMs: 20,
  reconnectMaxMs: 100,
  identifySpacingMs: 0,
};

/**
 * How often a fact that no event announces is looked at: a file of the daemon, and what the
 * stand-ins hold. A look reads a small file or a list in this process, so it costs next to
 * nothing, and what a wait takes beyond the fact it waits for is half of this on average.
 */
const LOOK_EVERY_MS = 10;

const ENTRY = join(import.meta.dirname, 'entry.ts');

function pause(ms: number): Promise<void> {
  return new Promise((resolvePause) => {
    setTimeout(resolvePause, ms);
  });
}

/** Remove a directory with everything in it. What cannot be removed stays, for the caller to find. */
function removeQuietly(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // The caller looks whether the directory is gone.
  }
}

// ----------------------------------------------------------------------------- chat, as a person sees it

/** A button of a message: what it does and the id it carries. */
export type ShownButton = { actionId: string; value: string };

/** What a message shows. */
export type Content = {
  /** The text of the message: Markdown as it was sent, or a card as the adapter lays one out. */
  text: string;
  buttons: ShownButton[];
};

/** One message of the bot as it stands now: as it was posted, or as its last replacement left it. */
export type Shown = Content & {
  /** The id Discord gave the message. */
  id: string;
  /** The channel the message stands in: the machine channel, or a thread, which is a channel of its own. */
  channelId: string;
  /**
   * Whom the message notifies by Discord's rule, which goes by the text and by what the request
   * that wrote it allowed: the users, the roles, and whether everyone.
   */
  notifies: { users: string[]; roles: string[]; everyone: boolean };
  /** How often the message was replaced since it was posted. */
  edits: number;
};

/**
 * A message a person wrote: where it is, and when it was written on the clock of the stand-in
 * (`FakeDiscord.now`), which is the clock of every record of a request. A message at the top of
 * the machine channel is where a thread can hang: the thread has the id of the message.
 */
export type Written = { id: string; channelId: string; at: number };

/** The thread that hangs on a message at the top of the machine channel. */
export type Thread = {
  id: string;
  name: string;
  parentId: string | undefined;
  startedBy: string | undefined;
};

/** What Discord has of a click once the click was answered. */
export type Click = {
  /** The id of the interaction, by which the records of the stand-in name the click. */
  id: string;
  /** The callback type of the answer, as Discord numbers them. */
  answer: number;
  /** How long after the click the answer came, in milliseconds. */
  afterMs: number;
};

/** What stands between the action id and the value of a button in the `custom_id` the adapter writes. */
const BETWEEN = '|';

/** The button a component of a message is, read back from its `custom_id`. */
function buttonOf(component: Record<string, unknown>): ShownButton {
  const customId = typeof component.custom_id === 'string' ? component.custom_id : '';
  const at = customId.indexOf(BETWEEN);
  return at < 0
    ? { actionId: customId, value: '' }
    : { actionId: customId.slice(0, at), value: customId.slice(at + 1) };
}

/** The `custom_id` of the button of a message that carries an action, as the message stands now. */
function customIdOf(message: FakeMessage | undefined, actionId: string): string | undefined {
  const component = interactiveComponents(message?.components).find(
    (candidate) => buttonOf(candidate).actionId === actionId,
  );
  return typeof component?.custom_id === 'string' ? component.custom_id : undefined;
}

/**
 * What a card shows once the Discord adapter has sent it: the header in bold on a line of its
 * own, the lines, and the code between two lines of three backticks, as one text; and of every
 * button its action and the id it carries. The fallback is not sent.
 */
export function shownAs(card: Card): Content {
  const { bold, inert } = discordProfile.card;
  const header = (card.header ?? '').trim();
  const code = card.code !== undefined && card.code.trim() !== '' ? card.code : undefined;
  return {
    text: [
      ...(header === '' ? [] : [bold(inert(header))]),
      ...card.lines.filter((line) => line.trim() !== ''),
      ...(code === undefined ? [] : [`\`\`\`\n${code}\n\`\`\``]),
    ].join('\n'),
    buttons: (card.buttons ?? []).map(({ actionId, value }) => ({ actionId, value })),
  };
}

/** What `message` shows and nothing else of it, to compare with what `shownAs` gives for a card. */
export function contentShown(message: Shown): Content {
  const { text, buttons } = message;
  return { text, buttons };
}

/** The token of the bot and each of its parts: none of them may stand where no token belongs. */
const TOKEN_TEXTS: readonly (readonly [what: string, text: string])[] = [
  ['the token of the bot', BOT_TOKEN],
  ...BOT_TOKEN_PARTS.map((part, index) => [`part ${index + 1} of the token of the bot`, part] as const),
];

/** What `text` holds of the token of the bot: the whole of it, or a part of it, each by its name. */
export function tokenIn(text: string): string[] {
  return TOKEN_TEXTS.filter(([, secret]) => text.includes(secret)).map(([what]) => what);
}

/** Who may be notified of the message a request writes, as the request says it. */
export function allowedBy(request: FakeRequest): unknown {
  return (request.body as { allowed_mentions?: unknown } | null | undefined)?.allowed_mentions;
}

/**
 * The answer to a click that takes the click and neither writes nor changes a message: the one
 * answer the bridge gives, whoever clicked.
 */
const ACKNOWLEDGEMENT = { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE };

/** A request as a finding names it: its number in the records of the stand-in, and its route. */
function named(request: FakeRequest, index: number): string {
  return `request ${index + 1}, ${request.route === '' ? `${request.method} ${request.path}` : request.route}`;
}

/**
 * The stand-in Discord of one machine, read the way a person reads the server: the messages of
 * the bot as they stand now, at the top of the machine channel and thread by thread.
 */
export class Chat {
  readonly fake: FakeDiscord;

  constructor(fake: FakeDiscord) {
    this.fake = fake;
  }

  #shown(message: FakeMessage): Shown {
    return {
      id: message.id,
      channelId: message.channelId,
      text: message.content,
      buttons: interactiveComponents(message.components).map(buttonOf),
      notifies: {
        users: [...message.mentions],
        roles: [...message.mentionRoles],
        everyone: message.mentionEveryone,
      },
      edits: message.sent.filter((request) => request.kind !== 'create').length,
    };
  }

  /**
   * Every message the bot wrote that stands in the server, in the order they were posted, each
   * as it stands now. A notice Discord itself leaves in the bot's name, as the one about a new
   * thread, is none of them.
   */
  messages(): Shown[] {
    return this.fake.world
      .botMessages()
      .filter((message) => message.sent.length > 0)
      .map((message) => this.#shown(message));
  }

  /** The messages of the bot at the top of the machine channel. */
  top(): Shown[] {
    return this.messages().filter((message) => message.channelId === IDS.channel);
  }

  /** The messages of the bot in the thread that hangs on a message at the top; none while there is no thread. */
  thread(start: Written): Shown[] {
    return this.messages().filter((message) => message.channelId === start.id);
  }

  /** The message with that id as it stands now. */
  message(id: string): Shown | undefined {
    return this.messages().find((message) => message.id === id);
  }

  /** The thread that hangs on a message at the top of the machine channel, once somebody has started it. */
  threadOn(start: Written): Thread | undefined {
    const channel = this.fake.world.channels.get(start.id);
    if (channel === undefined || channel.deleted || !this.fake.world.isThread(channel)) return undefined;
    return { id: channel.id, name: channel.name, parentId: channel.parentId, startedBy: channel.ownerId };
  }

  /** The characters the bot reacted to a message with, in the order the reactions first appeared. */
  reactions(on: Written): string[] {
    const reactions = this.fake.world.message(on.id)?.reactions ?? new Map<string, Set<string>>();
    return [...reactions.entries()].filter(([, who]) => who.has(IDS.bot)).map(([emoji]) => emoji);
  }

  /**
   * How often Discord sent a daemon the event of a new message with that id, over its gateway.
   * It sends a session only what the session asked for when it identified: nothing of a direct
   * message to a bot that did not ask for those.
   */
  sentOf(message: Written): number {
    return this.fake.sent.filter(
      (frame) => frame.name === 'MESSAGE_CREATE' && (frame.d as { id?: unknown } | null)?.id === message.id,
    ).length;
  }

  /** Whether a channel is the machine channel or a thread that hangs below it, as the server has it. */
  #isOfMachine(channelId: string | undefined): boolean {
    if (channelId === IDS.channel) return true;
    const channel = this.fake.world.channels.get(channelId ?? '');
    return channel !== undefined && this.fake.world.isThread(channel) && channel.parentId === IDS.channel;
  }

  /**
   * What a daemon sent that a bridge must never send, one line each, from the records of the
   * stand-in over the whole life of the machine:
   *
   * - a message, new or replaced, that does not say who may be notified, that leaves it to
   *   Discord to read that from the text, or that lists anybody but the owner; and a message
   *   of which Discord, by the rule of the stand-in, notifies anybody but the owner;
   * - one that does not ask Discord to draw no preview of an address in it;
   * - an answer to a click that is more than the acknowledgement: it would write or change a
   *   message, and by other rules of who is notified than a message of the bot has;
   * - a request for another channel than the machine channel and the threads below it. The one
   *   exception is the question what a channel is, which the adapter asks about a channel it
   *   has not met before it drops what happened there;
   * - a request the stand-in has no route for: where it would go and what it would write
   *   cannot be read from it;
   * - the token of the bot, or a part of it, anywhere but where a token belongs. The stand-in
   *   keeps no token there (the Authorization header of a request, the Identify and the Resume
   *   of a session), so whatever its records hold of one stood somewhere else.
   */
  amiss(): string[] {
    const findings: string[] = [];
    const nobody = { parse: [] };
    const theOwner = { parse: [], users: [IDS.owner] };
    for (const [index, request] of this.fake.requests.entries()) {
      const what = named(request, index);
      if (request.route === ROUTES.createMessage || request.route === ROUTES.editMessage) {
        const allowed = allowedBy(request);
        if (!isDeepStrictEqual(allowed, nobody) && !isDeepStrictEqual(allowed, theOwner)) {
          findings.push(`${what} may notify ${JSON.stringify(allowed ?? null)}`);
        }
        const flags = (request.body as { flags?: unknown } | null | undefined)?.flags;
        if (typeof flags !== 'number' || (flags & MESSAGE_FLAG.SUPPRESS_EMBEDS) === 0) {
          findings.push(`${what} does not suppress the preview of an address`);
        }
      }
      if (request.route === ROUTES.interactionCallback && !isDeepStrictEqual(request.body, ACKNOWLEDGEMENT)) {
        findings.push(`${what} is more than the acknowledgement of a click`);
      }
      if (request.route === '') findings.push(`${what} is no request the stand-in knows`);
      const { channel } = request.params;
      if (channel !== undefined && request.route !== ROUTES.channel && !this.#isOfMachine(channel)) {
        findings.push(`${what} went to a channel that is not this machine's`);
      }
    }
    // What the requests allow, and what Discord makes of it: the stand-in's own rule of whom a
    // message notifies, for every message of the bot as it stands now.
    for (const { id, notifies } of this.messages()) {
      if (
        notifies.everyone ||
        notifies.roles.length > 0 ||
        notifies.users.some((user) => user !== IDS.owner)
      ) {
        findings.push(`message ${id} notifies somebody else than the owner`);
      }
    }
    for (const what of tokenIn(this.fake.transcript())) {
      findings.push(`${what} was sent where no token belongs`);
    }
    return findings;
  }

  /** Every message of the bot in one line each, for a failure that has to show the conversation. */
  transcript(): string {
    const lines = this.messages().map((message) => {
      const where = message.channelId === IDS.channel ? 'top of the channel' : `thread ${message.channelId}`;
      const buttons = message.buttons.map((button) => button.actionId).join(', ');
      const text = JSON.stringify(message.text);
      return `  ${message.id} (${where}, replaced ${message.edits} times) ${text} [${buttons}]`;
    });
    return lines.length === 0 ? '  (the bot posted nothing)' : lines.join('\n');
  }
}

/**
 * Somebody who writes in the stand-in's server: a member, writing and clicking as the client of
 * a person does, or another bot or a webhook, writing as an application does.
 */
export class Person {
  readonly userId: string;
  readonly #machine: Machine;
  readonly #member: Member;

  constructor(machine: Machine, member: Member) {
    this.#machine = machine;
    this.#member = member;
    this.userId = member.id;
  }

  #post(channelId: string, text: string): Written {
    // The time is read first: no request the message leads to is recorded before it.
    const at = this.#machine.chat.fake.now();
    const message = this.#member.post(channelId, text);
    return { id: message.id, channelId, at };
  }

  /**
   * Write a line at the top of the machine channel and wait for nothing: Discord sends the
   * message once, and nothing tells that the daemon has it but what the daemon does about it.
   */
  write(text: string): Written {
    return this.#post(IDS.channel, text);
  }

  /** Write a line into the thread that hangs on a message at the top of the machine channel. */
  reply(thread: Written, text: string): Written {
    assert.ok(
      this.#machine.chat.threadOn(thread) !== undefined,
      `no thread hangs on that message yet\n${this.#machine.report()}`,
    );
    return this.#post(thread.id, text);
  }

  /**
   * Write a line somewhere else than in the machine channel and the threads below it: in
   * another channel of the server, or in a thread that hangs there.
   */
  writeIn(channelId: string, text: string): Written {
    return this.#post(channelId, text);
  }

  /**
   * Write to the bot directly, in the channel of direct messages between this person and the
   * bot. Discord sends the event of such a message only to a session that asked for them.
   */
  direct(text: string): Written {
    const at = this.#machine.chat.fake.now();
    const message = this.#member.dm(text);
    return { id: message.id, channelId: message.channel_id, at };
  }

  /** Change the text of a line this person wrote. Discord marks the message as edited. */
  edit(written: Written, text: string): void {
    this.#member.edit(written.id, text);
  }

  /** Delete a line this person wrote. */
  remove(written: Written): void {
    this.#member.remove(written.id);
  }

  /**
   * Press a button of a message of the bot, as the message shows it at this moment: a button that
   * is not on the message now cannot be pressed. Resolves once Discord has the answer to the
   * click, which the daemon owes it within three seconds whoever clicked, and which says nothing
   * about what the bridge made of the click.
   * @throws when Discord refused the answer: it came too late, or a second time.
   */
  async click(message: Shown, actionId: string): Promise<Click> {
    const [click] = await this.clicks(message, [actionId]);
    assert.ok(click !== undefined, 'the one tap is one click');
    return click;
  }

  /**
   * Press buttons of a message of the bot one after the other, faster than the daemon can change
   * the message: every tap finds the message as it shows at this moment, as the taps of a finger
   * that taps twice do, and Discord makes a click of each. Resolves with the clicks, in the order
   * of the taps, once Discord has the answer to every one of them.
   * @throws as `click` does, for each of the taps.
   */
  async clicks(message: Shown, actionIds: readonly string[]): Promise<Click[]> {
    const pressed = actionIds.map((actionId) => this.#press(message, actionId));
    const answered: Click[] = [];
    for (const [index, interaction] of pressed.entries()) {
      answered.push(await this.#answered(interaction, actionIds[index] ?? ''));
    }
    return answered;
  }

  /**
   * Press a button of a message of the bot as `click` does, and keep back what Discord answers
   * to the acknowledgement of that click until `release` is called. Discord has the answer of
   * the daemon in its time all the same. The adapter hands a click on once it has heard that
   * Discord took its acknowledgement: so the bridge is handed this click when `release` is
   * called, behind whatever happens in the server meanwhile.
   * @throws as `click` does.
   */
  async clickHeardOfLate(message: Shown, actionId: string): Promise<{ click: Click; release(): void }> {
    const { fake } = this.#machine.chat;
    let release: () => void = () => {};
    const released = new Promise<void>((resolveReleased) => {
      release = resolveReleased;
    });
    let kept: string | undefined;
    const takeBack = fake.handle(ROUTES.interactionCallback, async (request, next) => {
      const answer = await next();
      if (request.params.interaction === kept) await released;
      return answer;
    });
    // The click is named before the answer of the daemon to it can be read: that is read in a later turn.
    const interaction = this.#press(message, actionId);
    kept = interaction.id;
    const click = await this.#answered(interaction, actionId);
    return {
      click,
      release: () => {
        release();
        takeBack();
      },
    };
  }

  /** Press a button of a message of the bot as the message shows it at this moment: Discord makes the click. */
  #press(message: Shown, actionId: string): FakeInteraction {
    const machine = this.#machine;
    const { world } = machine.chat.fake;
    const customId = customIdOf(world.message(message.id), actionId);
    assert.ok(customId !== undefined, `the message shows no button ${actionId} now\n${machine.report()}`);
    const sent = this.#member.click(message.id, customId);
    const interaction = world.interactions.get(sent.id);
    assert.ok(interaction !== undefined, 'the stand-in kept the click');
    return interaction;
  }

  /** What Discord has of a click once the daemon has answered it. */
  async #answered(interaction: FakeInteraction, actionId: string): Promise<Click> {
    const machine = this.#machine;
    await machine.recorded(
      () => (interaction.answered !== undefined || interaction.refused.length > 0 ? true : undefined),
      `the daemon to answer a click on ${actionId}`,
    );
    const refused = interaction.refused.map((refusal) => refusal.code).join(', ');
    assert.ok(
      interaction.answered !== undefined,
      `Discord refused the answer to a click on ${actionId} (${refused})\n${machine.report()}`,
    );
    const { type, at } = interaction.answered;
    return { id: interaction.id, answer: type, afterMs: at - interaction.createdAt };
  }
}

// ----------------------------------------------------------------------------- the daemon

/** A `ps` that somebody runs to look at the system. It is gone a moment later, whoever started it. */
function isLooking(row: ProcessRow): boolean {
  return /^(\S*\/)?ps\b/.test(row.command);
}

/** One daemon process of a machine. */
export class Daemon {
  readonly pid: number;
  /** Everything the process wrote to its standard output so far. */
  stdout = '';
  /** Everything the process wrote to its error output so far. */
  stderr = '';
  /** How the process ended; undefined while it runs. */
  exit: Exit | undefined;
  readonly #machine: Machine;
  readonly #child: ChildProcess;
  readonly #ended: Promise<Exit>;

  constructor(machine: Machine, child: ChildProcess) {
    // A process that could not be started says so with an event, which must not end this process.
    child.on('error', () => {});
    assert.ok(child.pid !== undefined, 'the daemon process could not be started');
    this.pid = child.pid;
    this.#machine = machine;
    this.#child = child;
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stdout += chunk;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    // The other end of the daemon's standard input. Nothing is ever written to it: it closes with
    // this process, which is how a daemon that outlives its test learns that it has to stop.
    child.stdin?.on('error', () => {});
    this.#ended = new Promise((resolveEnded) => {
      // `close` comes after `exit`, when the output was read to its end.
      child.once('close', (code, signal) => {
        this.exit = { code, signal };
        resolveEnded(this.exit);
      });
    });
  }

  /**
   * The processes below the daemon at this moment, found by their parent links, without a `ps`
   * that is looking at the system. The machine remembers the group of each, so that the end of
   * the scenario finds them also when their parent is gone by then.
   */
  descendants(): ProcessRow[] {
    const table = processTable();
    const rows = descendantsOf(this.pid, table).filter((row) => !isLooking(row));
    this.#machine.watch(rows, table);
    return rows;
  }

  /**
   * The connections the loopback guard of the daemon refused so far, each as the host and the
   * port its error output names: every one is an attempt to leave this machine.
   */
  refused(): string[] {
    return this.stderr
      .split('\n')
      .filter((line) => line.startsWith(REFUSED_CONNECTION))
      .map((line) => line.slice(REFUSED_CONNECTION.length));
  }

  /** Send the daemon a signal, as the service manager or the system would. */
  signal(signal: NodeJS.Signals): void {
    // What runs below it now is noted first: a daemon that is killed leaves it without a parent.
    if (this.exit === undefined) this.descendants();
    this.#child.kill(signal);
  }

  /**
   * End the standard input of the daemon, which is what the daemon sees of it when the test
   * process is gone.
   */
  endInput(): void {
    if (this.exit === undefined) this.descendants();
    this.#child.stdin?.end();
  }

  /**
   * How the daemon ended, once it has.
   * @throws when it is still running after `ms`.
   */
  async exited(ms: number = WAIT_MS): Promise<Exit> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolveLate) => {
      timer = setTimeout(() => resolveLate(undefined), ms);
    });
    try {
      const exit = await Promise.race([this.#ended, late]);
      if (exit === undefined) {
        throw new Error(`daemon ${this.pid} was still running after ${ms} ms\n${this.#machine.report()}`);
      }
      return exit;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ----------------------------------------------------------------------------- the machine

/** The files of a machine that the scenarios read or plant. */
export type MachineFiles = {
  config: string;
  discordEnv: string;
  agentEnv: string;
  state: string;
  health: string;
  lock: string;
  log: string;
};

/** The section `discord` of a configuration: the four ids the bridge is told. */
export type DiscordSection = {
  guildId: string;
  channelId: string;
  ownerUserId: string;
  applicationId: string;
};

/** What a machine is made with, where it is not what every machine has. */
export type MachineOptions = {
  /** How the stand-in Discord differs from the service as its documentation describes it. */
  discord?: FakeDiscordOptions;
  /** What the agents of the machine get on top of what every machine gives them. */
  agentEnvironment?: Readonly<Record<string, string>>;
  /** The waits the machine names for its daemons beside the pace every machine names, or in its place. */
  waits?: DaemonWaits;
};

/** What the fake model of a machine answers at this moment. */
type Script = { router: FakeRouter };

/** A bridge's machine in a temporary directory, with a stand-in Discord and a fake model beside it. */
export class Machine {
  /** The temporary directory that holds everything a run writes. A real path: no part of it is a link. */
  readonly root: string;
  /** The home directory of the account the daemon runs as. */
  readonly home: string;
  /** The working directory of the one project. */
  readonly project: string;
  /** The temporary directory of the daemon and its agents. */
  readonly tmp: string;
  /** The state directory of the bridge. */
  readonly stateDir: string;
  readonly files: MachineFiles;
  readonly chat: Chat;
  readonly model: FakeAnthropic;
  /** The owner of the bridge, and a member of the server who is not. */
  readonly owner: Person;
  readonly stranger: Person;
  /** Who writes in the server and is no person: the bot of another application, and a webhook. */
  readonly otherBot: Person;
  readonly webhook: Person;
  /** Every daemon started on this machine, in order. */
  readonly daemons: Daemon[] = [];
  /** The process groups of everything that was seen running below a daemon of this machine. */
  readonly #groups = new Set<number>();
  readonly #script: Script;
  readonly #agentEnvironment: Readonly<Record<string, string>>;
  readonly #waits: DaemonWaits;
  #over = false;

  private constructor(
    root: string,
    discord: FakeDiscord,
    model: FakeAnthropic,
    script: Script,
    agentEnvironment: Readonly<Record<string, string>>,
    waits: DaemonWaits,
  ) {
    this.root = root;
    this.home = join(root, 'home');
    this.project = join(root, 'project');
    this.tmp = join(root, 'tmp');
    const paths = bridgePaths(this.home);
    this.stateDir = paths.stateDir;
    this.files = {
      config: join(paths.configDir, 'config.json'),
      discordEnv: join(paths.configDir, 'discord.env'),
      agentEnv: join(paths.configDir, 'agent.env'),
      state: join(paths.stateDir, 'state.json'),
      health: healthFile(paths.stateDir),
      lock: join(paths.stateDir, LOCK_FILE),
      log: join(paths.stateDir, 'logs', 'bridge.log'),
    };
    this.chat = new Chat(discord);
    this.model = model;
    this.#script = script;
    this.#agentEnvironment = agentEnvironment;
    this.#waits = waits;
    this.owner = new Person(this, discord.owner);
    this.stranger = new Person(this, discord.stranger);
    this.otherBot = new Person(this, discord.otherBot);
    this.webhook = new Person(this, discord.webhook);
  }

  /**
   * A machine that was set up and never started: the two stand-ins listen, and the home
   * directory holds a configuration for the server, the machine channel, the owner and the
   * application of the stand-in Discord, the token that stand-in accepts in `discord.env`, and
   * an `agent.env` with one planted value. There is no `slack.env`.
   */
  static async create(options: MachineOptions = {}): Promise<Machine> {
    // The bridge refuses a project whose path goes through a link, and the temporary directory
    // of macOS is reached through one.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-e2e-discord-')));
    const script: Script = { router: () => undefined };
    let discord: FakeDiscord | undefined;
    let model: FakeAnthropic | undefined;
    try {
      discord = await new FakeDiscord(options.discord).start();
      model = await FakeAnthropic.start((view) => script.router(view));
      const waits = { postIntervalMs: PACE_MS, ...options.waits };
      const machine = new Machine(root, discord, model, script, options.agentEnvironment ?? {}, waits);
      for (const directory of [machine.project, machine.tmp, dirname(machine.files.config)]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      }
      machine.writeConfig();
      writeFileSync(machine.files.discordEnv, `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`, { mode: 0o600 });
      writeFileSync(machine.files.agentEnv, `AWS_BEARER_TOKEN_BEDROCK=${PLANTED_KEY}\n`, { mode: 0o600 });
      return machine;
    } catch (error) {
      await discord?.stop();
      await model?.close();
      removeQuietly(root);
      throw error;
    }
  }

  /**
   * Write `config.json`: Discord as the chat service, one project, and Claude as the agent.
   * @param section What the section `discord` names in place of the ids of the stand-in.
   * @param more The sections a scenario sets beside these, each as it is to stand in the file.
   */
  writeConfig(section: Partial<DiscordSection> = {}, more: Readonly<Record<string, unknown>> = {}): void {
    const discord: DiscordSection = {
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      applicationId: IDS.application,
      ...section,
    };
    const config = {
      machine: { name: MACHINE_NAME },
      discord,
      defaults: { agent: 'claude', project: PROJECT_ALIAS },
      projects: { [PROJECT_ALIAS]: { path: this.project } },
      agents: { claude: { model: TEST_MODEL, region: 'us-east-1' } },
      ...more,
    };
    writeFileSync(this.files.config, `${JSON.stringify(config, null, 2)}\n`);
  }

  /** Say what the fake model answers from now on. Until then every request gets the fake's harmless default. */
  script(router: FakeRouter): void {
    this.#script.router = router;
  }

  // --------------------------------------------------------------------------- the daemon

  /**
   * What the entry of this machine is started with: the door for Discord, the REST API of the
   * stand-in, and what the agents get on top of the base environment. That is what points them
   * at the fake model, as in the contract tests, and one variable more: the place for the
   * scratch files of Claude Code, which it would otherwise keep in a directory of the system
   * that all its sessions of one user share (docs/probes.md). Told the temporary directory of
   * the machine, it keeps them inside the root, and they go with it. What the machine was made
   * with for its agents comes last. Behind them stand the waits the machine names for its
   * daemons.
   */
  entryArguments(): [door: string, address: string, additions: string, waits: string] {
    const additions = { ...this.model.env(), CLAUDE_CODE_TMPDIR: this.tmp, ...this.#agentEnvironment };
    return [DISCORD_DOOR, this.chat.fake.apiUrl, JSON.stringify(additions), JSON.stringify(this.#waits)];
  }

  /**
   * Start a daemon on this machine and return at once, whatever becomes of the start.
   *
   * The environment is the whole of it: the search path of the system, the home directory and the
   * temporary directory of this machine, and a language. The two stand-ins are named on the
   * command line.
   * @param given What the entry is started with; `entryArguments()` unless a scenario about the
   *   entry itself hands in something else.
   */
  launch(given: readonly string[] = this.entryArguments()): Daemon {
    this.#refuseWhenOver();
    const child = spawn(process.execPath, [ENTRY, ...given], {
      env: { PATH: TEST_PATH, HOME: this.home, TMPDIR: this.tmp, LANG: 'en_US.UTF-8' },
      cwd: REPOSITORY,
      stdio: ['pipe', 'pipe', 'pipe'],
      // As a service manager starts it: the daemon leads a process group of its own.
      detached: true,
    });
    const daemon = new Daemon(this, child);
    this.daemons.push(daemon);
    this.#groups.add(daemon.pid);
    return daemon;
  }

  /** Start a daemon and wait until its health file says that it is connected. */
  async start(): Promise<Daemon> {
    const daemon = this.launch();
    await this.connected(daemon);
    return daemon;
  }

  /**
   * What the health file says once it says that this daemon is connected. A health file can be
   * that of an earlier daemon, which a kill left behind: only one that names this process counts.
   */
  connected(daemon: Daemon): Promise<Health> {
    return this.until(() => {
      const health = this.health();
      if (health?.pid === daemon.pid && health.state === 'connected') return health;
      assert.equal(daemon.exit, undefined, `the daemon ended before it was connected\n${this.report()}`);
      return undefined;
    }, 'the health file to say that the daemon is connected');
  }

  /** Tell a daemon to stop, as the service manager does, and wait for its end. */
  stop(daemon: Daemon, ms: number = WAIT_MS): Promise<Exit> {
    daemon.signal('SIGTERM');
    return daemon.exited(ms);
  }

  // --------------------------------------------------------------------------- what the machine holds

  /** What the health file says; undefined when there is none or it holds no health record. */
  health(): Health | undefined {
    return readHealth(this.files.health);
  }

  /**
   * What `doctor` says of the daemon of this machine at this moment: the row of the real checks
   * about the health file, run in this process on the home directory of the machine. The run is
   * given no service manager, no network and no real turn, and it is told that the sandbox works
   * and the pinned binary answers: the row about the daemon reads none of that, and asks the
   * system only whether the process of the record exists.
   */
  async doctorOnDaemon(): Promise<CheckResult> {
    const report = await runDoctor({
      home: this.home,
      base: { path: TEST_PATH, home: this.home, tmpdir: this.tmp },
      platform: process.platform,
      nodeVersion: process.versions.node,
      manifest: undefined,
      sandbox: async () => ({ ok: true }),
      agentVersion: () => ({ pinned: '0.0.0', reported: async () => '0.0.0' }),
      isAlive: (pid) => processExists(pid),
      isProgram: () => true,
    });
    const row = report.checks.find((check) => check.id === 'health');
    assert.ok(row !== undefined, 'the report has a row about the daemon');
    return row;
  }

  /** The text of the log; empty when there is none. */
  logText(): string {
    try {
      return readFileSync(this.files.log, 'utf8');
    } catch {
      return '';
    }
  }

  /** The lines of the log that are complete. Each is one JSON object, as the logger promises. */
  log(): LogLine[] {
    const text = this.logText();
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LogLine);
  }

  /** What the state file holds; undefined when there is none. It is replaced as a whole, never half written. */
  state(): Snapshot | undefined {
    let text: string;
    try {
      text = readFileSync(this.files.state, 'utf8');
    } catch {
      return undefined;
    }
    return JSON.parse(text) as Snapshot;
  }

  /** The record of the one session of this machine; undefined while the state file holds none. */
  session(): SessionRecord | undefined {
    const sessions = this.state()?.sessions ?? [];
    assert.ok(sessions.length <= 1, `the state file holds ${sessions.length} sessions`);
    return sessions[0];
  }

  /** The names in the state directory, sorted; empty when there is no such directory. */
  stateEntries(): string[] {
    try {
      return readdirSync(this.stateDir).sort();
    } catch {
      return [];
    }
  }

  /**
   * Everything below the root of the machine, each entry by its path from there, sorted; a
   * directory ends in a slash. It tells of a file or a directory that was made anywhere on the
   * machine: in the home directory, in the project or in the temporary directory.
   */
  entries(): string[] {
    const entries: string[] = [];
    const walk = (directory: string): void => {
      let listed: Dirent[];
      try {
        listed = readdirSync(directory, { withFileTypes: true });
      } catch {
        // Gone since it was listed: it is not there to be told of.
        return;
      }
      for (const entry of listed) {
        const path = join(directory, entry.name);
        entries.push(`${path.slice(this.root.length + 1)}${entry.isDirectory() ? '/' : ''}`);
        if (entry.isDirectory()) walk(path);
      }
    };
    walk(this.root);
    return entries.sort();
  }

  // --------------------------------------------------------------------------- waiting

  /**
   * Wait for a fact: what `probe` returns once that is neither undefined nor false. What `probe`
   * throws ends the wait at once.
   * @param everyMs How often to look. A probe that reads the process table should look less often
   *   than the others: the reading takes a moment in which this process answers nobody.
   * @throws after `WAIT_MS`, with what the machine looked like then; and when the scenario is over.
   */
  async until<T>(
    probe: () => T | undefined | false,
    what: string,
    everyMs: number = LOOK_EVERY_MS,
  ): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      // A scenario that ran out of time is still waiting somewhere. It must not go on.
      this.#refuseWhenOver();
      const value = probe();
      if (value !== undefined && value !== false) return value;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${WAIT_MS} ms waiting for ${what}\n${this.report()}`);
      }
      await pause(everyMs);
    }
  }

  /**
   * Wait for a fact the stand-in Discord holds (a request, a frame, an answer to a click): what
   * `probe` returns once that is not undefined. The stand-in asks `probe` again whenever it has
   * recorded or answered something, so the wait is over with the record and not at the next
   * look. It is looked at as often as `until` looks all the same: the stand-in tells of what it
   * records, and not of what it makes of an answer it keeps back.
   * @throws after `WAIT_MS`, with what the machine looked like then; and when the scenario is over.
   */
  async recorded<T>(probe: () => T | undefined, what: string): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      // A stand-in that was stopped ends every wait at once: the scenario is over then.
      this.#refuseWhenOver();
      const value = await this.chat.fake.until(probe, LOOK_EVERY_MS);
      if (value !== undefined) return value;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${WAIT_MS} ms waiting for ${what}\n${this.report()}`);
      }
    }
  }

  /**
   * Wait until the daemon that is connected has read everything Discord sent it before this
   * call, and has done with it what it does at once. The stand-in asks for a heartbeat over the
   * same socket, and a heartbeat names the last event its client has taken (documented:
   * events/gateway, Sending Heartbeats): once one names the last event that was sent, the bridge
   * has been handed all of them, in their order.
   *
   * The stand-in asks twice. The first heartbeat can leave while the bridge is still at work on
   * an event that arrived in the same breath as the question: the client answers when it reads
   * the question, and the bridge goes on in the same turn of the daemon. The second question is
   * sent when the first was answered, so the daemon reads it in a later turn, with that work
   * behind it: by the second heartbeat the bridge has refused what it refuses and has written
   * what its log says about it, and whatever it asks of Discord for an event it takes is asked
   * or on its way.
   */
  async caughtUp(): Promise<void> {
    const { fake } = this.chat;
    const connection = fake.openConnections().at(-1);
    assert.ok(connection !== undefined, `no daemon is connected to the stand-in\n${this.report()}`);
    const sent = fake.sent.filter((frame) => frame.connId === connection.id);
    const last = Math.max(0, ...sent.map((frame) => frame.s ?? 0));
    for (const which of ['the first', 'the second']) {
      const from = fake.heartbeats.length;
      fake.requestHeartbeat(connection.id);
      await this.recorded(
        () =>
          fake.heartbeats
            .slice(from)
            .some((beat) => beat.connId === connection.id && typeof beat.seq === 'number' && beat.seq >= last)
            ? true
            : undefined,
        `the daemon to say that it has read what Discord sent it (${which} heartbeat)`,
      );
    }
  }

  /** What the machine looks like now, for a failure: its daemons, the end of its log and the conversation. */
  report(): string {
    const daemons = this.daemons.map((daemon) => {
      const how = daemon.exit === undefined ? 'running' : `ended with ${JSON.stringify(daemon.exit)}`;
      return `  daemon ${daemon.pid}: ${how}; error output: ${JSON.stringify(daemon.stderr)}`;
    });
    const { failures } = this.chat.fake;
    return [
      'the daemons:',
      ...(daemons.length === 0 ? ['  (none was started)'] : daemons),
      `the health file: ${JSON.stringify(this.health() ?? null)}`,
      'the end of the log:',
      ...this.logText()
        .trimEnd()
        .split('\n')
        .slice(-15)
        .map((line) => `  ${line}`),
      'what the bot posted:',
      this.chat.transcript(),
      ...(failures.length === 0 ? [] : ['where the stand-in Discord itself failed:', ...failures]),
    ].join('\n');
  }

  // --------------------------------------------------------------------------- what is left

  /**
   * Remember the process groups of `rows`: they belong to this machine until they are gone.
   * @param table The process table the rows come from, which also tells the group of this process.
   */
  watch(rows: readonly ProcessRow[], table: readonly ProcessRow[]): void {
    const own = table.find((row) => row.pid === process.pid)?.pgid;
    for (const row of rows) if (row.pgid > 1 && row.pgid !== own) this.#groups.add(row.pgid);
  }

  /**
   * What is running of this machine at this moment: every process in a group that was seen below
   * one of its daemons (a daemon leads such a group itself), every process whose command line
   * names the root of the machine, as that of the agent and of the shell of its commands do, and
   * everything below one of these. The first two need no parent link, so what a killed daemon
   * left behind is found as well.
   */
  running(table: readonly ProcessRow[] = processTable()): ProcessRow[] {
    const own = new Set<ProcessRow>();
    for (const row of table) {
      if (!this.#groups.has(row.pgid) && !row.command.includes(this.root)) continue;
      own.add(row);
      for (const child of descendantsOf(row.pid, table)) own.add(child);
    }
    // Never this process, whatever names it: it is the one that looks.
    return table.filter((row) => own.has(row) && row.pid !== process.pid);
  }

  /**
   * End the machine: kill every process of it, close the stand-ins and remove the root. Can be
   * called more than once; only the first call does anything. A step that fails does not keep
   * the steps behind it from being taken.
   * @returns What was still there when everything should have been gone, what a daemon or a
   *   stand-in did that it must not do, and what could not be done, one line each.
   */
  async dispose(): Promise<string[]> {
    if (this.#over) return [];
    this.#over = true;
    const findings: string[] = [];
    const step = async (what: string, action: () => unknown): Promise<void> => {
      try {
        await action();
      } catch (error) {
        const why = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
        findings.push(`${this.root}: ${what} failed (${why})`);
      }
    };

    await step('ending its processes', async () => {
      // What runs below a daemon is noted while its parent still tells of it.
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      const table = processTable();
      let left = this.running(table);
      killProcesses(left, table);
      const ended = await Promise.allSettled(this.daemons.map((daemon) => daemon.exited(10_000)));
      for (const [index, outcome] of ended.entries()) {
        if (outcome.status === 'rejected') {
          findings.push(`daemon ${this.daemons[index]?.pid} of ${this.root} could not be killed`);
        }
      }
      // Where that look found nothing of the machine running, nothing of it is there that could
      // start anything: the machine is at rest, and the one look was enough. Else a process that
      // was killed is gone a moment later, and one that started meanwhile is killed too.
      if (left.length > 0) {
        for (let round = 0; round < 40; round += 1) {
          const now = processTable();
          left = this.running(now);
          if (left.length === 0) break;
          killProcesses(left, now);
          await pause(50);
        }
        // What the last round killed gets one more look before it counts as still there.
        if (left.length > 0) left = this.running();
      }
      for (const row of left) {
        findings.push(`process ${row.pid} of ${this.root} is still running: ${row.command.slice(0, 120)}`);
      }
    });
    for (const daemon of this.daemons) {
      if (daemon.stderr.includes('refused a connection')) {
        findings.push(`daemon ${daemon.pid} tried to leave the machine: ${daemon.stderr.trim()}`);
      }
    }
    await step('reading what its daemons sent', () => {
      for (const sent of this.chat.amiss()) findings.push(`a daemon of ${this.root} sent amiss: ${sent}`);
    });
    await step('closing the stand-in Discord', () => this.chat.fake.stop());
    for (const failure of this.chat.fake.failures) {
      findings.push(`the stand-in Discord of ${this.root} failed inside itself: ${failure}`);
    }
    await step('closing the fake model', () => this.model.close());
    await step('looking for what the agent left outside the root', () => {
      // Where the agent keeps its scratch files when it is not told another place, one directory
      // for each working directory. The daemon told it a place inside the root, so a directory
      // here means that something was written outside.
      const shared = claudeScratchRoot();
      if (shared === undefined) return;
      const scratch = join(shared, claudeScratchName(this.project));
      if (!existsSync(scratch)) return;
      findings.push(`the agent left ${scratch} outside the root of the machine`);
      removeQuietly(scratch);
    });
    removeQuietly(this.root);
    if (existsSync(this.root)) findings.push(`${this.root} could not be removed`);
    return findings;
  }

  /**
   * End the machine at once and without waiting for anything, for a test process that was told
   * to end: every process of the machine is killed and the root is removed, as far as both can
   * be done on the spot. Nothing is reported, and nothing is thrown.
   */
  abandon(): void {
    this.#over = true;
    try {
      for (const daemon of this.daemons) if (daemon.exit === undefined) daemon.descendants();
      // A process that was killed is gone a moment later, and until then it can still write into
      // the root: the root is removed once none is left, or after twenty looks at the latest.
      const moment = new Int32Array(new SharedArrayBuffer(4));
      for (let round = 0; round < 20; round += 1) {
        const table = processTable();
        const left = this.running(table);
        if (left.length === 0) break;
        killProcesses(left, table);
        Atomics.wait(moment, 0, 0, 50);
      }
    } catch {
      // What could not be killed ends by itself: a daemon stops when this process is gone.
    }
    removeQuietly(this.root);
  }

  #refuseWhenOver(): void {
    if (this.#over) throw new Error('the scenario is over');
  }
}

// ----------------------------------------------------------------------------- the bench

/** The signals that end a test process from outside: an interrupt at the terminal, a runner that gives up. */
const ENDING: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Everything the scenarios of one file start, and the account of what they left. */
export class Bench {
  readonly #machines: Machine[] = [];
  readonly #findings: string[] = [];

  constructor() {
    // Left to itself, a test process that is told to end is gone at once, and no hook of a
    // scenario runs: its daemons would stop by themselves a while later, and their directories
    // would stay. So the machines are ended first, as far as that takes no waiting, and then the
    // signal is let through to end this process as it would have.
    for (const signal of ENDING) {
      process.once(signal, () => {
        for (const machine of this.#machines) machine.abandon();
        process.kill(process.pid, signal);
      });
    }
  }

  /**
   * A machine for one scenario. It ends with the scenario, also with one that fails or runs out
   * of time: every process of it is killed and its directory removed.
   */
  async machine(t: TestContext, options: MachineOptions = {}): Promise<Machine> {
    const machine = await Machine.create(options);
    this.#machines.push(machine);
    t.after(async () => {
      this.#findings.push(...(await machine.dispose()));
    });
    return machine;
  }

  /**
   * For the `after` hook of the file: fails when a scenario left a process or a directory behind,
   * when a stand-in failed inside itself, when a daemon sent what a bridge must never send
   * (`Chat.amiss`), and when this process or a daemon tried to open a connection that leaves
   * the machine.
   */
  async assertNothingLeft(): Promise<void> {
    for (const machine of this.#machines) this.#findings.push(...(await machine.dispose()));
    // One more look at everything at once, after the last scenario has ended.
    const table = processTable();
    for (const machine of this.#machines) {
      for (const row of machine.running(table)) {
        this.#findings.push(`process ${row.pid} of ${machine.root} is running: ${row.command.slice(0, 120)}`);
      }
      if (existsSync(machine.root)) this.#findings.push(`${machine.root} is still there`);
    }
    assert.deepEqual(
      this.#findings,
      [],
      'a scenario left something behind, a stand-in failed, or a daemon sent what it must not or tried to leave the machine',
    );
    assert.deepEqual(blockedConnections, [], 'the test process tried to leave the machine');
  }
}
