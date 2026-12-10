/**
 * The world of a scenario test: one machine with its bridge, the chat it talks to, the agent it
 * runs and the person who owns it.
 *
 * The runtime is the real one, put together by the function the daemon itself uses
 * (`createRuntime` of `src/runtime.ts`, which `startApp` calls): the real outbox, session runner
 * and bridge, the real policy, the real projects and launch over a configuration made by
 * `parseConfig`, the real path judgement (`createPathIo`) and the real digest, started and
 * stopped in the daemon's order. Only what touches the outside is replaced: the chat adapter by
 * `FakeChat` and events handed straight to `Bridge.handle`, the Claude driver by `FakeDriver`,
 * the clock by `ManualClock`, the store by `MemoryStore`, processes and the awake hold by
 * `FakeProcesses` and `FakeAwake`, the ids by `CounterIds`, and the log by a list of lines. The
 * health file is not written.
 *
 * ## A scenario file
 *
 *     import assert from 'node:assert/strict';
 *     import { afterEach, it } from 'node:test';
 *     import { plainAnswer } from '../fakes/fake-driver.ts';
 *     import { createWorld, endScenario } from './harness.ts';
 *
 *     afterEach(endScenario);
 *
 *     it('The owner asks and the agent answers in the thread.', async () => {
 *       const world = await createWorld();
 *       world.driver.script(plainAnswer('The build is green again.'));
 *       const task = await world.owner.dm('please make the build green again');
 *       await world.catchUp();
 *       assert.equal(world.thread(task).at(-1)?.text, 'The build is green again.', world.transcript(task));
 *     });
 *
 * Every scenario file calls `endScenario` in `afterEach`. It runs `assertClean()` on the world of
 * the scenario and then disposes it, whatever the check found. One world per scenario: a second
 * `createWorld` before the first world was ended throws, and a file that ends with a world still
 * open fails when its process exits.
 *
 * ## The chat service
 *
 * A world is a machine of one chat service: of Slack, unless the scenario says
 * `createWorld({ chat: 'discord' })`. The machine, the people, time, restarts, faults and the end
 * of a scenario are the same under both, and so is everything this file says without naming one
 * of the two. What belongs to the chat service is its dialect: how something a person does
 * becomes an event for the bridge, what places and ids look like, which chat profile the bridge
 * writes under and which rules the fake chat holds it to. `world.chatService` names the chat
 * service, and `world.renderer` gives the builders of its chat profile, which a scenario that
 * runs under both compares its cards and texts with (`render.ts` is the renderer of Slack's).
 *
 * |                               | Slack                                              | Discord (`dialect-discord.ts`)                                   |
 * | ----------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- |
 * | the configuration             | the section `slack`                                | the section `discord`, read as the daemon reads it               |
 * | something a person does       | the payload of Slack's event for it                | the dispatch the stand-in's model of Discord makes of it         |
 * | is read by                    | the conversions of `slack-text.ts`                 | `readDispatch` of `discord-text.ts`, with what an adapter knows  |
 * | a task is written             | in the owner's direct messages with the bot        | at the top of the machine's channel                              |
 * | a message is named            | by its conversation and its timestamp              | as `discord-place.ts` names it, by ids of the stand-in           |
 * | the time a message was sent   | is its timestamp                                   | is said by the event (`sentAt`): an id is no time                |
 * | the bridge writes under       | Slack's chat profile, judged by `slackSafety`      | Discord's chat profile, judged by `discordSafety`                |
 * | and what it sends is          | held by the fake chat                              | also laid out by `discord-body.ts` and sent to the stand-in      |
 * | the bridge says that it is up | in the owner's direct messages, once it knows them | in the machine's channel, from its first start on                |
 * | a mention that an edit adds   | notifies the owner, as one in a new message does   | is taken to notify nobody: only a new message counts             |
 * | a thread of a deleted message | is gone: a post into it fails                      | stays, once it holds something: the bridge goes on posting there |
 * | a deed the adapter keeps      | there is none: every event is handed on            | throws, unless the scenario says `world.unheard(...)`            |
 * | `clickStale`                  | a click on a button the message has lost           | throws: the stand-in makes no such click                         |
 *
 * A world of Discord has more to show than its fake chat: `world.discord` holds the stand-in's
 * model of the server, the body Discord was sent for each message, and what the conversion or the
 * model held against something the bridge sent, which makes the scenario end unclean.
 * `dialect-discord.ts` says how such a world is put together and what of the adapter it leaves
 * out.
 *
 * ## The machine
 *
 * A temporary home directory (below `os.tmpdir()`, removed by `dispose()`, and by a
 * `createWorld` that fails) holds a directory `work/<alias>` for every project; by default one
 * project, `scratch`, which is the default project. `world.files` names four files that exist:
 * `inside` (in the default project), `secret` (a `.env` in it), `protected` (below `~/.ssh`) and
 * `outside` (in the home directory, in no project). `world.project(alias)` gives the canonical
 * directory of a project, and `world.file` creates another file.
 *
 * The configuration is read when the bridge starts, as a daemon reads it. While the bridge is
 * down, `world.removeProject(alias)` and `world.renameProject(alias, to)` change it the way the
 * commands `project remove` and `project rename` leave `config.json`: the next `start()` reads
 * what is registered then, and `world.config` and `world.project` follow. The directories stay.
 *
 * The identities are synthetic. Under Slack (`IDS`): workspace `T0000000001`, owner
 * `U0000000001`, the bot `U0000000002` of app `A0000000001`. Under Discord they are those of
 * the stand-in's server (`IDS` of `fake-discord-protocol.ts`), and a scenario that runs under both
 * asks its world: `world.owner.userId`, `world.owner.dmChannel`, `world.botMention`. The limits
 * are those of the configuration and are given in its units
 * (`limits: { idleCloseSec: 30, turnTimeoutMin: 5, mentionAfterSec: 0 }`); `world.limits` holds
 * what the runner was handed, in milliseconds.
 *
 * `autoAvailable: false` plays a machine whose sandbox check failed, wired as `src/app.ts` wires
 * it: automatic mode is refused, AND no agent can be launched (every open fails with the
 * sentence of `startApp`), and the start logs an error that the scenario has to expect.
 *
 * ## What people do
 *
 * `world.owner`, `world.stranger` (another user of the workspace), `world.outsider` (the owner's
 * user id in another workspace) and `world.bot` (an app that posts with the owner's user id) each
 * have `dm`, `post`, `reply`, `edit`, `preview`, `delete`, `click` and `clickStale`.
 * `world.person` makes another one. Every action does the deed in the chat, builds what the chat
 * service sends for it, turns that into the normalised event with the adapter's own conversion,
 * hands it to the bridge the way `startApp` does, and then lets everything come to rest
 * (`settle`). Under Slack it builds the payload of that event, shaped as docs/probes.md and the
 * documentation of the service describe it, and a written message is planted in the fake chat
 * first, so its timestamp is the chat's own. Under Discord the deed is done in the stand-in's
 * model of the server, which answers with the dispatch, and the message is planted in the fake
 * chat under the id the model gave it.
 *
 * Under Discord the people are members of one server: `world.stranger` is another member,
 * `world.bot` another bot, and `world.outsider` the owner in the channel of another machine,
 * who does nothing in the machine's own channel. `dm` writes at the top of the machine's channel,
 * and a reply is written in the thread of the message it answers, which the person starts when
 * the message has none.
 *
 * - `<@U0000000002>` in a text is a mention, as the chat client makes one of a picked name;
 *   under Discord the token holds the id of a member of the server. `world.botMention` is that
 *   token for the bot.
 * - `click` finds the button on the message as the chat shows it NOW, by its action id or its
 *   label, and throws when it is not there. `clickStale` is for a screen that still shows an
 *   earlier state of the message: the button must have been on it once and be gone now. A button
 *   that asks for confirmation counts as confirmed.
 * - An action returns what was sent (`Sent`, `Clicked`). `world.redeliver` hands the same event
 *   to the bridge again, as the chat service does when it retries. `world.deliver` hands over
 *   any event a scenario built by hand, and `world.handed` lists every event the bridge got.
 * - When the bridge leaves an event unacknowledged (`Bridge.handle` rejects), the action throws.
 *   A scenario that expects that says so: `await world.unacknowledged(owner.dm('...'))`.
 * - When the adapter keeps a deed to itself and hands the bridge no event for it, the action
 *   throws as well, once what the chat service sent beside it has come to rest. A scenario that
 *   expects that says so: `await world.unheard(owner.dm('...'))`, which resolves with where the
 *   message stands and with the word of the conversion for why. The Slack adapter hands every
 *   event on. The Discord adapter keeps a line outside the machine's channel and its threads
 *   (`other_channel`), a line at the top of that channel whose first mention is somebody else
 *   (`addressed_to_other`), the preview of a link (`not_an_edit`), and the deletion of a message
 *   that its process did not hand on (`not_remembered`).
 * - Two actions that are not awaited in between reach the bridge back to back, before anything
 *   the first one started has run: `await Promise.all([owner.reply(t, 'a'), owner.reply(t, 'b')])`.
 * - Every message, edit and file of the bridge comes back to it as an event, as it does from the
 *   real service (`Handed.echo`). The bridge has to drop them; a scenario has nothing to do.
 *   Under Discord the thread the bridge started comes back as well, with the notice of it, and
 *   what the bridge says at the top with a mention of the owner does not: the adapter keeps it.
 * - While the bridge is down nobody can act: an action throws. `world.chat.userMessage` plants a
 *   message that no event tells of, and `world.chat.deleteMessage` removes one the same way.
 *   Under Discord such a message is in the fake chat alone and not on the stand-in's server.
 *
 * ## What the agent does
 *
 * `world.driver` is the `FakeDriver`; a scenario scripts it with the driver's own vocabulary
 * (`script`, `scriptNext`, `eachSend`, `plainAnswer`, `oneApproval`, `approvalTurn`, `endTurn`,
 * `runsUntilInterrupted`, `ignoresInterrupt`, `holdNextOpen`, `failNextOpen`, ...). This module
 * adds a few one-liners: `answersWhenReleased`, `failsWith`, `diesWith`, `toolStep`, and the
 * requests `editRequest`, `commandRequest`, `readRequest`, `networkRequest` and `otherRequest`.
 * What the agent was asked and answered is on the driver: `driver.session(id).decisions`,
 * `.sends`, `.calls`, `.spec`, with `id` the id of the session (`world.session(place).id`).
 *
 * ## Time
 *
 * Time moves only when the scenario says so, and nothing waits for real time.
 *
 * - `settle()` lets everything that is in flight come to rest without moving the clock. Every
 *   action ends with it.
 * - `advance(ms)` moves the clock and runs every timer that falls due, each to rest.
 * - `catchUp()` advances the clock one sending interval at a time until nothing the bridge queued
 *   for chat is left. The outbox sends at most one message a second into a conversation, so after
 *   an action most of what it led to is still on its way: look after `catchUp()` (or after an
 *   `advance` of your own), and never conclude that something is absent while `world.sending()`
 *   is true. A transcript says so in its last line.
 * - `sleep(ms, mode)` plays a machine that was away, in both ways an operating system treats
 *   timers meanwhile (`'fire'` as on macOS, `'hold'` as on Linux).
 *
 * Rest is not always quiet. A scenario can hold something back on purpose (an open that
 * `holdNextOpen` holds, an interrupt of an agent that ignores it, an end that `holdEnd` holds, a
 * chat request in flight under `FakeChat.latencyMs`); `settle` then returns with that still
 * pending, and `world.pending()` lists it. When the runner does not come to rest and nothing of
 * that kind explains it, `settle` throws and names what it sees.
 *
 * The activity message of a turn in progress is not part of what `catchUp` waits for: its first
 * post and its last state are, the edits in between are sent at most every three seconds and
 * some are skipped. A scenario that looks at it in the middle of a turn advances the clock by
 * that much first.
 *
 * ## What the owner sees
 *
 * `world.thread(place)` gives the messages of a thread as the chat shows them now, in the order
 * they came to be there: the first message, the replies of people and of the bridge, and the
 * files. Each says who posted it, its text or card, its buttons, its reactions and whether it
 * mentions the owner. `world.transcript(place)` is the same as text, one line a message, for
 * assertion messages and for comparing: `@owner` behind the author marks a mention, and
 * `(@owner before)` a message that mentioned the owner before it was replaced.
 * `world.mentions(place)` counts the messages of the bridge that notified the owner
 * (`Seen.notifiedOwner`): under Slack every message that ever mentioned the owner, under Discord
 * every message that was posted with the mention.
 * `world.session(place)` is the record of the session that lives in a thread.
 *
 * ## Restarts
 *
 * - `crash()`: the process dies. Nothing is stopped in order. What it had in memory is gone: its
 *   timers never fire, and nothing it still does reaches the chat, the store, the log or an
 *   agent. The agents it was running die with it (`ScriptedSession.dead`, with a `fatal` event
 *   that nobody reads). The chat stays, and the store holds what was written
 *   (`crash({ afterWrites })` plays a crash after only that many writes of the run).
 * - `stop()`: the ordered stop of `startApp`, run to its end; it takes as much clock time as the
 *   stop needs and returns the number of agents that had to be killed. `beginStop()` only starts
 *   it, for a scenario that wants to act while the bridge goes down and moves the clock itself.
 * - `start()`: a new process over the same chat and store, with the recovery of `startApp`
 *   (`Outbox.recover`, then `Sessions.recover`, then the bridge). `world.store`, `world.sessions`,
 *   `world.outbox` and `world.bridge` are those of the run that is up; while the bridge is down
 *   `world.store` is what the next start will find.
 *
 * Two things the fakes cannot take back. An open that `holdNextOpen` holds stays pending in the
 * driver when the process dies: release it before `start()`, which refuses to start otherwise.
 * A chat request that is in flight under `FakeChat.latencyMs` when the process dies stays in
 * flight: advance the clock past it before `start()`, or the fake takes an update the new
 * process makes of the same message for a second request in flight.
 *
 * ## Faults
 *
 * The switches of the fakes: `world.chat.failNext`, `loseNextAnswer`, `rateLimit`, `latencyMs`
 * and `deleteMessage`; `world.store.failNext`; `world.driver.failNextOpen` and the scripts above;
 * `world.processes.survivors` and `bootIdAnswer`; `world.sleep`.
 *
 * A failure injected with `store.failNext` is used up by the next call of that method, whoever
 * makes it. `world.session` reads through `Sessions.find`, which reads the store: inject a
 * failure of a read right before the action it is meant for.
 *
 * ## The end of a scenario
 *
 * `assertClean()` fails when
 * - the fake chat, the fake driver or the fake processes recorded a problem, or a failure that
 *   was injected into the chat never met a call;
 * - under Discord, the conversion of the adapter or the stand-in's model held something against
 *   what the bridge sent (`world.discord.problems`);
 * - the log holds a line of level `error` that the scenario did not announce with
 *   `expectLogError`, or an announced one never came;
 * - a log line of any level holds text that a person typed or the agent wrote (a prompt, an
 *   answer, a step label, an error message, the summary, detail, command, paths or host of a
 *   request), or a credential of the agent's environment; the credential must not be in chat
 *   either. Text is looked for line by line, by the first 24 characters of every line that has
 *   at least 8: give what people type and agents write sentences of their own, because a word
 *   such as `stop` cannot be told from the log's own words and is not looked for. A log line may
 *   name a tool, so a text must not begin with the name of one.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { Body } from '../../src/adapters/discord-body.ts';
import type { BaseEnv } from '../../src/adapters/env.ts';
import { createPathIo } from '../../src/adapters/path-io.ts';
import type { SandboxCheck } from '../../src/adapters/sandbox-probe.ts';
import { toInboundAction, toInboundMessage } from '../../src/adapters/slack-text.ts';
import type { ConnectedBot } from '../../src/chat.ts';
import { type ChatServiceName, type Config, parseConfig } from '../../src/config.ts';
import type { Bridge } from '../../src/core/bridge.ts';
import { DEFAULT_OUTBOX_OPTIONS, type Outbox } from '../../src/core/outbox.ts';
import { createRenderer, type Renderer } from '../../src/core/renderer.ts';
import type { Sessions, SessionsDeps } from '../../src/core/sessions.ts';
import type {
  Button,
  Card,
  ErrorClass,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Outgoing,
  PermissionRequest,
  SessionRecord,
  ThreadRef,
  TurnOutcome,
} from '../../src/core/types.ts';
import type {
  AgentDriver,
  AgentSession,
  AwakePort,
  ChatPort,
  Clock,
  DriverHost,
  IdGen,
  Logger,
  PostTarget,
  ProcessPort,
} from '../../src/ports.ts';
import {
  createRuntime,
  limitsOf,
  type Runtime,
  SHUTDOWN_AGENTS_MS,
  SHUTDOWN_SEND_MS,
} from '../../src/runtime.ts';
import { ManualClock, type SleepMode, settle as settleClock } from '../fakes/clock.ts';
import { type ChatFile, type ChatMessage, FakeChat } from '../fakes/fake-chat.ts';
import type { DiscordWorld } from '../fakes/fake-discord-world.ts';
import {
  eachSend,
  endTurn,
  FakeDriver,
  type FakeDriverOptions,
  type Script,
  type ScriptedSession,
  type Usage,
} from '../fakes/fake-driver.ts';
import { FakeAwake, FakeProcesses } from '../fakes/fake-system.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// ----------------------------------------------------------------------------- what a world is made of

/**
 * The synthetic identities of every world whose chat service is Slack. A world of Discord has
 * those of the stand-in's server (`IDS` of `fake-discord-protocol.ts`); a scenario for both asks
 * the people of its world who they are.
 */
export const IDS = {
  team: 'T0000000001',
  otherTeam: 'T0000000002',
  owner: 'U0000000001',
  botUser: 'U0000000002',
  stranger: 'U0000000003',
  app: 'A0000000001',
  otherApp: 'A0000000002',
  bot: 'B0000000001',
  otherBot: 'B0000000002',
  /** The conversation of the owner's direct messages with the bot. */
  dm: 'D0000000001',
  /** A channel the bot is a member of. */
  channel: 'C0000000001',
} as const;

/** The model every agent of a world is configured with, and its region. */
export const MODEL = 'scenario-model';
const REGION = 'us-east-1';

/** The deadlines of an ordered stop, as the daemon has them. */
export { SHUTDOWN_AGENTS_MS, SHUTDOWN_SEND_MS };

/** The shortest time between two messages of the bridge into one conversation. */
export const SEND_INTERVAL_MS = DEFAULT_OUTBOX_OPTIONS.postIntervalMs;

/** How long `catchUp` moves the clock before it gives up. */
const CATCH_UP_LIMIT_MS = 60_000;

/** How far `stop` moves the clock at a time while the ordered stop is under way. */
const STOP_STEP_MS = 1000;

/** Turns of the event loop `settle` gives a runner that is not quiet before it says so. */
const SETTLE_TURNS = 25;

/** What the agent processes of a run are told when the run dies. Nobody reads it. */
const KILLED_WITH_THE_BRIDGE = 'The agent process was killed together with the bridge.';

/** A credential as `agent.env` holds one. It is in the environment of every agent and nowhere else. */
const AGENT_CREDENTIAL = 'scenario-credential-that-must-stay-in-the-agent-environment';

/** The shortest line of a text that is looked for in the log, and how much of a line is looked for. */
const LEAK_SHORTEST = 8;
const LEAK_FRAGMENT = 24;

/** Settings of one project, as `config.json` has them, without its path. */
export type ProjectOptions = {
  allowedDomains?: string[];
  /** Absolute, or starting with `~/`. */
  allowWrite?: string[];
  secretNames?: string[];
  instructions?: boolean;
};

/** The limits of the configuration, in its own units. What is left out has the default of `config.ts`. */
export type LimitOptions = {
  maxRunningTurns?: number;
  idleCloseSec?: number;
  approvalReminderSec?: number;
  approvalTtlSec?: number;
  turnTimeoutMin?: number;
  dailyTokenCap?: number;
  /** `notify.mentionAfterSec` of the configuration. */
  mentionAfterSec?: number;
};

export type WorldOptions = {
  /**
   * The chat service of the machine, by the name of its section of `config.json`: `slack` unless
   * the scenario says `discord`. See "The chat service" at the top of this file.
   */
  chat?: ChatServiceName;
  /** The name of the machine. `test-machine` by default. */
  machine?: string;
  /**
   * The projects, by alias: a list of aliases, or an object with the settings of each. Each gets
   * a real directory `work/<alias>` in the temporary home. The first is the default project. By
   * default one project, `scratch`.
   */
  projects?: readonly string[] | Readonly<Record<string, ProjectOptions>>;
  limits?: LimitOptions;
  /**
   * False plays a machine whose sandbox check failed, wired as `startApp` wires it: automatic
   * mode is not available, no agent can be launched, and the start logs an error.
   */
  autoAvailable?: boolean;
  /**
   * The bot's own identity; `IDS.botUser` of `IDS.app` by default. Under Discord the bot is the
   * one of the stand-in's server, so no other user can be named, and `appId` is the application
   * the connection reports: another one than the configured one makes the start fail, as in
   * `startApp`.
   */
  bot?: { userId?: string; appId?: string };
  /**
   * The workspace the connection reports. Another one than `IDS.team` makes the start fail, as in
   * `startApp`. Slack only: the connection of Discord reports the server it was told.
   */
  connectedTeamId?: string;
  /** The version of the bridge, for `!version`. */
  version?: string;
  /** Memory of the machine, which decides how many turns may run at once when `limits` does not say. 8 GiB by default: two. */
  totalMemoryBytes?: number;
  /**
   * False plays a machine that has no means to keep itself awake (any system but macOS): the
   * runner gets no awake port, as in `startApp`.
   */
  awake?: boolean;
  /** Settings of the fake driver, which always stands for Claude. */
  driver?: Omit<FakeDriverOptions, 'agent'>;
  /** Where the clock starts. */
  startAt?: number;
  /** False builds the world without starting the bridge; `world.start()` does that later. */
  start?: boolean;
};

/**
 * Who somebody is, as far as an event says it.
 *
 * Under Discord a person is a member of the stand-in's one server. A user id it does not know
 * yet becomes a member, a bot when `botId` is there; `teamId` is that server and no other;
 * `dmChannel` is the channel of the server at whose top they write, the machine's channel unless
 * another is named; and `botAppId` and `clickAppId` cannot be played: Discord sends a click to
 * the application whose bot wrote the message.
 */
export type Identity = {
  userId: string;
  teamId: string;
  /** A bot or an app: its messages carry this id, so no person typed them. */
  botId?: string;
  /** The app that bot belongs to. `IDS.otherApp` by default. */
  botAppId?: string;
  /** The app a click of theirs is delivered to. The bridge's own by default. */
  clickAppId?: string;
  /** The conversation of their direct messages with the bot. One of their own by default. */
  dmChannel?: string;
};

/** What goes with a typed message besides its text. */
export type Extras = {
  /** How many files the message shares. */
  files?: number;
};

/** A message somebody wrote, and the event the bridge was handed for it. */
export type Sent = {
  /** The name of the person who wrote it. */
  by: string;
  ref: MessageRef;
  /** The thread the message stands in, or the one it starts. */
  thread: ThreadRef;
  /** The text as it reads now. */
  text: string;
  /** The event as the adapter handed it over: the message, or the edit or deletion of it. */
  event: InboundMessage;
};

/** A click, and the event the bridge was handed for it. */
export type Clicked = {
  by: string;
  on: MessageRef;
  button: Button;
  event: InboundAction;
};

/**
 * Something a person did that the adapter of the chat service kept to itself: the bridge was
 * handed no event for it.
 */
export type Kept = {
  /** The message that was written, changed, deleted or clicked on. */
  ref: MessageRef;
  /** Why nothing was handed on, in the word of the adapter's conversion, such as `other_channel`. */
  reason: string;
};

/** One message of a thread as the chat shows it now. */
export type Seen = {
  /** `bridge`, or the name of the person who wrote it. */
  by: string;
  kind: 'text' | 'card' | 'file';
  /** Where the message is. A file has no place of its own. */
  ref?: MessageRef;
  /**
   * A text: what was typed or posted, without the mention of the owner in front. A card: its
   * lines, one a line, without the mention. A file: its content.
   */
  text: string;
  /** The card as it was posted, the line of the mention included. */
  card?: Card;
  file?: ChatFile;
  buttons: Button[];
  /** Reaction names, in the order they were added. */
  reactions: string[];
  /** The message mentions the owner as it stands. */
  mentionsOwner: boolean;
  /**
   * The owner was notified of the message: it mentions the owner, or did before it was replaced.
   * Under Discord only a message that was posted with the mention counts: a mention that an edit
   * added is taken to notify nobody.
   */
  notifiedOwner: boolean;
  /** How many times the message was replaced or edited. */
  updates: number;
};

/** Something that names a thread: a message that was sent or seen, a message in it, or the thread itself. */
export type Place = Sent | Seen | MessageRef | ThreadRef;

/** One event the bridge was handed. */
export type Handed = {
  event: Inbound;
  /** True when the event tells the bridge of something it did itself: a message it posted, an edit, a file. */
  echo: boolean;
};

/** One line of the log, as the bridge handed it to its logger. */
export type LogLine = {
  /** Clock time. */
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown> | undefined;
};

/** Somebody who writes messages and clicks buttons. */
export interface Person {
  readonly name: string;
  readonly userId: string;
  /** The workspace they write in. Under Discord: the server. */
  readonly teamId: string;
  /**
   * The conversation of their direct messages with the bot. Under Discord: the channel at whose
   * top they write, which is the machine's channel for everybody but `world.outsider`.
   */
  readonly dmChannel: string;
  /**
   * Write a message where a task is started: at the top level of the direct-message conversation
   * with the bot, and under Discord at the top of `dmChannel`.
   */
  dm(text: string, extras?: Extras): Promise<Sent>;
  /** Write a message at the top level of a channel. */
  post(channel: string, text: string, extras?: Extras): Promise<Sent>;
  /** Write a reply in the thread of `to`. */
  reply(to: Place, text: string, extras?: Extras): Promise<Sent>;
  /** Change the text of a message they wrote. */
  edit(message: Sent, text: string): Promise<Sent>;
  /**
   * The chat service adds the preview of a link to a message they wrote, as it does a moment
   * after the message was sent: it reports an edit, and no word of the message has changed.
   */
  preview(message: Sent): Promise<Sent>;
  /** Delete a message they wrote. */
  delete(message: Sent): Promise<Sent>;
  /** Click a button the message shows now, named by its action id or its label. Throws when there is none. */
  click(message: Seen | MessageRef, button: string): Promise<Clicked>;
  /**
   * Click a button the message showed earlier and does not show any more, on a screen that was
   * not redrawn. Slack only: under Discord it throws, because the stand-in makes no click on a
   * button a message does not show.
   */
  clickStale(message: Seen | MessageRef, button: string): Promise<Clicked>;
}

/** What a world of Discord holds beside its fake chat. */
export type DiscordSide = {
  /**
   * The stand-in's model of the owner's server: every message as Discord holds it, with the body
   * of every request of the bot that made it what it is, the threads, the reactions and the
   * clicks.
   */
  readonly model: DiscordWorld;
  /**
   * The body the outbound conversion built for a message of the bridge as it stands now: that of
   * the request that posted it, or of its last edit. Throws for a message Discord was never sent.
   */
  body(message: Seen | MessageRef): Body;
  /**
   * What the conversion or the model held against something the bridge sent, one sentence each,
   * oldest first. A clean run leaves this empty, and `assertClean()` fails for every entry.
   */
  readonly problems: readonly string[];
};

/** Everything a scenario works with. */
export interface World {
  // ---- the machine
  readonly home: string;
  readonly config: Config;
  /** What the runner was handed, in milliseconds. */
  readonly limits: SessionsDeps['limits'];
  /** Files that exist: in the default project, a secret in it, below a protected path, outside every project. */
  readonly files: { inside: string; secret: string; protected: string; outside: string };
  /** The token that mentions the bot in a typed text. */
  readonly botMention: string;
  /** The canonical directory of a project; the default project when none is named. */
  project(alias?: string): { alias: string; cwd: string };
  /** Create a file below the temporary home and return its absolute path. */
  file(pathInHome: string, content?: string): string;
  /**
   * Take a project out of the configuration, as `project remove` leaves it: its directory stays.
   * Only while the bridge is down, and never the default project.
   */
  removeProject(alias: string): void;
  /**
   * Give a project another alias, as `project rename` leaves the configuration: the project keeps
   * its place among the projects, its directory and its settings, and the default project is the
   * one it was. Only while the bridge is down.
   */
  renameProject(alias: string, to: string): void;

  // ---- the chat service
  /** The chat service of the machine: `slack` unless the scenario asked for `discord`. */
  readonly chatService: ChatServiceName;
  /**
   * The builders of the chat profile the bridge writes under: what a scenario for both chat
   * services compares the cards and texts of a thread with.
   */
  readonly renderer: Renderer;
  /** What a world of Discord holds beside its fake chat; undefined under Slack. */
  readonly discord: DiscordSide | undefined;

  // ---- the fakes
  readonly clock: ManualClock;
  readonly chat: FakeChat;
  readonly driver: FakeDriver;
  readonly processes: FakeProcesses;
  readonly awake: FakeAwake;
  /** The store of the run that is up, or what the next start will find. */
  readonly store: MemoryStore;
  /** Every line the bridge logged, oldest first, over all runs. */
  readonly log: readonly LogLine[];

  // ---- the runtime of the run that is up; each throws while the bridge is down
  readonly sessions: Sessions;
  readonly outbox: Outbox;
  readonly bridge: Bridge;
  /** Whether a bridge is up (it may be stopping). */
  readonly running: boolean;

  // ---- people
  readonly owner: Person;
  /** Another user of the owner's workspace. Under Discord: another member of the server. */
  readonly stranger: Person;
  /**
   * The owner's user id in another workspace: only the workspace tells them apart. Under Discord:
   * the owner in the channel of another machine of the same server, where this machine is told
   * nothing; in the machine's own channel the same user is `owner`, so the outsider does nothing
   * there.
   */
  readonly outsider: Person;
  /**
   * An app that posts with the owner's user id: only the bot id tells its messages from typed
   * ones. Under Discord, where no app writes under the id of a person: another bot of the server.
   */
  readonly bot: Person;
  person(name: string, identity: Identity): Person;
  /** Hand an event to the bridge once more, as the chat service does when it delivers again. */
  redeliver(sent: Sent | Clicked | Inbound): Promise<void>;
  /** Hand any event to the bridge, as it is. Resolves with whether the bridge acknowledged it. */
  deliver(inbound: Inbound): Promise<boolean>;
  /** The action must be left unacknowledged by the bridge; resolves with what was sent. */
  unacknowledged<T>(action: Promise<T>): Promise<T>;
  /**
   * The action must be kept by the adapter, which hands the bridge no event for it; resolves with
   * where the message stands and why. Under Slack no action is kept.
   */
  unheard(action: Promise<unknown>): Promise<Kept>;
  /** Every event the bridge was handed, oldest first, over all runs. */
  readonly handed: readonly Handed[];

  // ---- time
  settle(): Promise<void>;
  advance(ms: number): Promise<void>;
  catchUp(): Promise<void>;
  sleep(ms: number, mode: SleepMode): Promise<void>;
  /** What is still pending at rest because the scenario holds it back, one line each. */
  pending(): string[];
  /** Whether something the bridge queued for chat has not left yet: anywhere, or into one thread. */
  sending(place?: Place): boolean;

  // ---- what the owner sees
  thread(place: Place): Seen[];
  /**
   * The top-level messages of a conversation; by default the one in which the owner starts a
   * task and the bridge speaks to the owner outside one: the owner's direct messages, and under
   * Discord the machine's channel.
   */
  topLevel(channel?: string): Seen[];
  transcript(place: Place): string;
  /** How many messages of the bridge in the thread notified the owner. */
  mentions(place: Place): number;
  /** The record of the session that lives in the thread. Throws when there is none. */
  session(place: Place): SessionRecord;

  // ---- restarts
  crash(options?: { afterWrites?: number }): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<number>;
  beginStop(): Promise<number>;

  // ---- the end
  /** Announce a line of level `error`: by its whole message, or by a pattern its message matches. */
  expectLogError(message: string | RegExp): void;
  assertClean(): void;
  dispose(): Promise<void>;
}

// ----------------------------------------------------------------------------- the dialect of a chat service

/** A message a person wrote, as the world keeps it. */
export type Written = {
  by: string;
  ref: MessageRef;
  threadTs: string | undefined;
  text: string;
  edits: number;
  /** Where it stands among everything in chat: how many calls of the bridge came before it, and its turn among the messages of people. */
  after: number;
  turn: number;
};

/**
 * What the adapter of a chat service makes of something a person did: the event it hands to the
 * bridge for it, or the word of its conversion for why it keeps the deed to itself. `beside`
 * holds what the chat service sends for the same deed and the adapter hands on as well, in its
 * order: it reaches the bridge in front of the event.
 */
export type Heard<Event extends Inbound> =
  | { event: Event; beside?: readonly Inbound[] }
  | { event?: undefined; kept: string; beside?: readonly Inbound[] };

/**
 * One person as a dialect plays them. Each function does the deed in the chat, so that it is
 * done when the function returns, and answers with what the adapter makes of it.
 */
export type Actor = {
  readonly userId: string;
  readonly teamId: string;
  /** Where they write a message that starts a task. */
  readonly dmChannel: string;
  /** Write a message with `files` files; `ref` is where it stands in the fake chat. */
  write(where: PostTarget, text: string, files: number): Heard<InboundMessage> & { ref: MessageRef };
  edit(note: Written, text: string): Heard<InboundMessage>;
  /** The chat service adds the preview of a link to the message. */
  preview(note: Written): Heard<InboundMessage>;
  delete(note: Written): Heard<InboundMessage>;
  /** Click `button` of the message at `on`. `stale` says that the message does not show the button any more. */
  press(on: MessageRef, button: Button, stale: boolean): Heard<InboundAction>;
};

/** What a dialect is handed of the world it plays in. */
export type Backstage = {
  /** Whether a process of the bridge is up. Without one the chat service has nobody to send an event to. */
  up(): boolean;
  /** Hand the bridge the event of something it did itself, as the chat service does. Whatever becomes of it is the bridge's. */
  echo(inbound: Inbound): void;
  /** Something went wrong inside the harness itself: the scenario does not end clean. */
  mishap(text: string): void;
  /** Whether a message of the bridge is written to mention the owner, as `Seen.mentionsOwner` says it. */
  mentionsOwner(content: Outgoing): boolean;
};

/**
 * The part of a dialect that moves: the fake chat of one world, what the chat service sends the
 * bridge about what the bridge did, and the people.
 */
export type Play = {
  readonly chat: FakeChat;
  /**
   * Each of the four is called right after the fake chat took the call of that name, with the
   * arguments of the call. It answers with what happens when the answer to the call is back: the
   * chat service tells the bridge of what the bridge did.
   */
  post(to: PostTarget, message: Outgoing): () => void;
  update(ref: MessageRef, message: Outgoing): () => void;
  react(ref: MessageRef, emoji: string): () => void;
  upload(to: PostTarget, shared: ChatFile): () => void;
  /** A process of the bridge connects: what its adapter knows begins anew. */
  connected(): void;
  /** One more person. */
  actor(name: string, who: Identity): Actor;
  /** What the dialect itself holds against what the bridge sent, one sentence each. */
  problems(): string[];
  /** What a world of Discord shows of itself. */
  readonly discord?: DiscordSide;
};

/**
 * Everything of a world that belongs to its chat service: see "The chat service" at the top of
 * this file. Slack's stands below; Discord's is `dialect-discord.ts`.
 */
export type Dialect = {
  readonly name: ChatServiceName;
  /** The section of `config.json` that names the chat service, under its key. */
  readonly section: Readonly<Record<string, unknown>>;
  /** Read a configuration as the daemon of such a machine reads its `config.json`. */
  parse(json: unknown, home: string): Config;
  /** Who the bot is, as the connection says it once it is up. */
  readonly bot: ConnectedBot;
  /** The conversation in which the owner starts a task, and in which the bridge speaks to the owner outside one. */
  readonly ownerChannel: string;
  /**
   * Whether a mention that an edit adds to a message notifies whom it names, as a mention in a
   * new message does. Where it does not, only a message that was posted with the mention of the
   * owner counts as one the owner was notified of (`Seen.notifiedOwner`).
   */
  readonly editsNotify: boolean;
  /** Who the four people of every world are. */
  readonly cast: Readonly<Record<'owner' | 'stranger' | 'outsider' | 'bot', Identity>>;
  /** Make the fake chat of a world and everything of the dialect that moves, on the clock of that world. */
  stage(clock: ManualClock, config: Config, backstage: Backstage): Play;
};

// ----------------------------------------------------------------------------- requests and scripts

let requests = 0;

function requestOf(
  fields: Omit<PermissionRequest, 'id' | 'escalation'>,
  overrides: Partial<PermissionRequest>,
): PermissionRequest {
  requests += 1;
  return { id: `req-${requests}`, escalation: false, ...fields, ...overrides };
}

/** The agent asks to write a file. `path` is absolute, such as `world.files.inside`. */
export function editRequest(path: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  const name = basename(path);
  return requestOf(
    {
      kind: 'edit',
      tool: 'Write',
      summary: `Write the file ${name}`,
      detail: `${name}\n+a line the agent wants to add`,
      paths: [path],
    },
    overrides,
  );
}

/** The agent asks to run a shell command. Set `cwd`, `paths` or `escalation` through `overrides`. */
export function commandRequest(
  command: string,
  overrides: Partial<PermissionRequest> = {},
): PermissionRequest {
  return requestOf(
    { kind: 'command', tool: 'Bash', summary: `Run the command ${command}`, detail: command, command },
    overrides,
  );
}

/** The agent asks to read a file. `path` is absolute. */
export function readRequest(path: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return requestOf(
    { kind: 'read', tool: 'Read', summary: `Read the file ${basename(path)}`, detail: path, paths: [path] },
    overrides,
  );
}

/** The agent asks to reach a host: a bare name such as `registry.npmjs.org`. */
export function networkRequest(host: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return requestOf(
    {
      kind: 'network',
      tool: 'WebFetch',
      summary: `Fetch a page from ${host}`,
      detail: `https://${host}/`,
      host,
    },
    overrides,
  );
}

/** The agent asks for something the driver could not classify, with the tool it names. */
export function otherRequest(tool: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return requestOf(
    {
      kind: 'other',
      tool,
      summary: `Use the tool ${tool}`,
      // Not the name of the tool in front: a log line may name a tool, and must not hold a detail.
      detail: `The arguments of the scenario for ${tool}`,
    },
    overrides,
  );
}

/** One tool call of a turn in progress: its start and its end. */
export function toolStep(session: ScriptedSession, label: string, ok = true): void {
  const id = `step-${session.emitted.length + 1}`;
  session.emit({ type: 'step', id, phase: 'start', label });
  session.emit({ type: 'step', id, phase: 'end', label, ok });
}

/**
 * A script whose every turn starts and then works until the scenario lets it go: `release()` lets
 * every turn that is waiting answer with `text` and complete; a turn that starts later waits for
 * the next `release()`. A turn the bridge interrupts meanwhile ends as interrupted.
 */
export function answersWhenReleased(
  text: string,
  usage?: Usage,
): { script: Script; release(): void; waiting(): number } {
  const gates = new Set<() => void>();
  const script = eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    let open: () => void = () => {};
    const released = new Promise<'released'>((resolve) => {
      open = () => resolve('released');
    });
    gates.add(open);
    try {
      const how = await Promise.race([released, session.interrupted().then(() => 'interrupted' as const)]);
      if (how === 'interrupted') {
        endTurn(session, 'interrupted');
        return;
      }
    } finally {
      gates.delete(open);
    }
    session.emit({ type: 'text', text });
    endTurn(session, 'completed', usage);
  });
  return {
    script,
    release() {
      for (const open of [...gates]) open();
    },
    waiting: () => gates.size,
  };
}

/** A script whose every turn ends without completing, with an error of `errorClass`. */
export function failsWith(errorClass: ErrorClass, message: string): Script {
  const outcome: TurnOutcome =
    errorClass === 'limit' ? 'limit' : errorClass === 'interrupted' ? 'interrupted' : 'failed';
  return eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    session.emit({ type: 'turn_end', outcome, error: { class: errorClass, message } });
  });
}

/** A script whose agent process dies in the middle of its first turn. */
export function diesWith(message: string, resumable = true): Script {
  return eachSend(async (session) => {
    session.emit({ type: 'turn_start' });
    session.die(message, resumable);
  });
}

// ----------------------------------------------------------------------------- Slack payloads

/** A mention as a typed text holds it here: the token the chat client makes of a picked name. */
const MENTION_TOKEN = /<@([A-Z0-9]+)>/g;

type Payload = Record<string, unknown>;

/** `text` in pieces: what was typed, and the users that were mentioned in between. */
function pieces(text: string): ({ text: string } | { user: string })[] {
  const found: ({ text: string } | { user: string })[] = [];
  let at = 0;
  for (const match of text.matchAll(MENTION_TOKEN)) {
    if (match.index > at) found.push({ text: text.slice(at, match.index) });
    found.push({ user: match[1] ?? '' });
    at = match.index + match[0].length;
  }
  if (at < text.length) found.push({ text: text.slice(at) });
  return found;
}

/** The `blocks` of a typed message: one section, with a `user` element for every mention. */
function richText(text: string): Payload[] {
  const elements = pieces(text).map((piece) =>
    'user' in piece ? { type: 'user', user_id: piece.user } : { type: 'text', text: piece.text },
  );
  return [{ type: 'rich_text', block_id: 'typed', elements: [{ type: 'rich_text_section', elements }] }];
}

/** The `text` field beside the blocks: `&`, `<` and `>` as entities, mentions as tokens. */
function escapedText(text: string): string {
  return pieces(text)
    .map((piece) =>
      'user' in piece
        ? `<@${piece.user}>`
        : piece.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    )
    .join('');
}

/** What the service calls the kind of a conversation, by the letter its id starts with. */
function channelType(channel: string): string {
  return channel.startsWith('D') ? 'im' : channel.startsWith('G') ? 'group' : 'channel';
}

/** The words of a typed message: its text, and its blocks when it has text. */
function typedWords(text: string): Payload {
  return text === '' ? { text: '' } : { text: escapedText(text), blocks: richText(text) };
}

/**
 * A message as the service holds it, without the fields that belong to the event around it. A
 * typed one names its user, its workspace and nothing of a bot; one that shares files has the
 * subtype `file_share` and names no workspace (docs/probes.md).
 */
function writtenMessage(who: Identity, ts: string, where: PostTarget, text: string, files: number): Payload {
  const message: Payload = { type: 'message', user: who.userId, ts, ...typedWords(text) };
  if (where.threadTs !== undefined) message.thread_ts = where.threadTs;
  if (who.botId === undefined) {
    message.client_msg_id = `00000000-0000-4000-8000-${ts.replace('.', '').slice(-12).padStart(12, '0')}`;
  } else {
    const appId = who.botAppId ?? IDS.otherApp;
    message.bot_id = who.botId;
    message.app_id = appId;
    message.bot_profile = {
      id: who.botId,
      app_id: appId,
      team_id: who.teamId,
      name: 'an app',
      deleted: false,
    };
  }
  if (files > 0) {
    message.subtype = 'file_share';
    message.upload = false;
    message.files = Array.from({ length: files }, (_, index) => ({
      id: `F${String(index + 1).padStart(10, '0')}`,
      name: `attachment-${index + 1}.txt`,
      mimetype: 'text/plain',
      filetype: 'text',
      user: who.userId,
      size: 12,
    }));
  } else {
    message.team = who.teamId;
  }
  return message;
}

/** The event of a new message. */
function messageEvent(written: Payload, channel: string): Payload {
  return { ...written, channel, channel_type: channelType(channel), event_ts: written.ts };
}

/** The event of an edit: both versions inside, nothing of the author outside. */
function changedEvent(before: Payload, after: Payload, channel: string, eventTs: string): Payload {
  return {
    type: 'message',
    subtype: 'message_changed',
    hidden: true,
    message: after,
    previous_message: before,
    channel,
    channel_type: channelType(channel),
    ts: eventTs,
    event_ts: eventTs,
  };
}

/** The event of a deletion, in the shape the service documents. */
function deletedEvent(before: Payload, channel: string, eventTs: string): Payload {
  return {
    type: 'message',
    subtype: 'message_deleted',
    hidden: true,
    previous_message: before,
    deleted_ts: before.ts,
    channel,
    channel_type: channelType(channel),
    ts: eventTs,
    event_ts: eventTs,
  };
}

/** The `event_callback` around an event, for the workspace it is delivered for. */
function envelopeOf(event: Payload, teamId: string, appId: string): Payload {
  return { type: 'event_callback', team_id: teamId, api_app_id: appId, event };
}

// ----------------------------------------------------------------------------- Slack's dialect

/**
 * The dialect of Slack: a deed of a person is the payload of Slack's event for it, read by the
 * conversions of the Slack adapter (`slack-text.ts`); a place is a conversation and a timestamp,
 * which is the time a message was sent; and the fake chat holds the bridge to Slack's chat
 * profile and its rules. The adapter hands every event on, so no deed is kept.
 */
function slackDialect(options: WorldOptions): Dialect {
  const self = { userId: options.bot?.userId ?? IDS.botUser, appId: options.bot?.appId ?? IDS.app };
  return {
    name: 'slack',
    section: { slack: { teamId: IDS.team, ownerUserId: IDS.owner } },
    parse: (json, home) => parseConfig(json, { home }),
    bot: { teamId: options.connectedTeamId ?? IDS.team, appId: self.appId, botUserId: self.userId },
    ownerChannel: IDS.dm,
    editsNotify: true,
    cast: {
      owner: { userId: IDS.owner, teamId: IDS.team, dmChannel: IDS.dm },
      stranger: { userId: IDS.stranger, teamId: IDS.team },
      outsider: { userId: IDS.owner, teamId: IDS.otherTeam },
      bot: { userId: IDS.owner, teamId: IDS.team, botId: IDS.otherBot, botAppId: IDS.otherApp },
    },

    stage(clock, _config, backstage) {
      const chat = new FakeChat(clock, IDS.owner);
      /** The message of every person as the service holds it now, by its place. */
      const held = new Map<string, Payload>();
      let lastStamp = 0;
      let people = 0;

      /**
       * A timestamp of the service for something that is no message of the fake chat: the time of a
       * click, an event around a message. Seconds and microseconds of the clock, never twice the same
       * and never going back; odd, so that none equals a timestamp the fake chat gave a message.
       */
      function stamp(): string {
        let micros = clock.now() * 1000 + 1;
        if (micros <= lastStamp) micros = lastStamp + 2;
        lastStamp = micros;
        return `${Math.floor(micros / 1_000_000)}.${String(micros % 1_000_000).padStart(6, '0')}`;
      }

      /** Hand the bridge the event of something it did itself, as the service does. */
      function echo(event: Payload): void {
        if (!backstage.up()) return;
        const inbound = toInboundMessage(event, envelopeOf(event, IDS.team, self.appId));
        if (inbound === undefined) {
          backstage.mishap('harness: the event of a message of the bridge could not be read as one');
          return;
        }
        backstage.echo(inbound);
      }

      /** A message of the bridge as the service holds it: its user is the bot, and it names the bot and its app. */
      function bridgeWritten(
        ts: string,
        threadTs: string | undefined,
        content: Outgoing | undefined,
      ): Payload {
        const text =
          content === undefined ? '' : content.kind === 'markdown' ? content.text : content.card.fallback;
        return {
          type: 'message',
          user: self.userId,
          bot_id: IDS.bot,
          app_id: self.appId,
          team: IDS.team,
          ts,
          text,
          ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
        };
      }

      const placeOf = (ref: MessageRef): string => `${ref.channel} ${ref.ts}`;

      /** The message of a person as the service holds it now. */
      function heldAt(ref: MessageRef): Payload {
        const payload = held.get(placeOf(ref));
        if (payload === undefined) throw new Error('harness: the service holds no such message of a person');
        return payload;
      }

      return {
        chat,

        post(to, message) {
          // The fake has made the message, or refused the call, by the time the call returns.
          const made = chat.calls('post').at(-1)?.ref;
          return () => {
            if (made === undefined) return;
            const profile = {
              id: IDS.bot,
              app_id: self.appId,
              team_id: IDS.team,
              name: 'bridge',
              deleted: false,
            };
            const event = { ...bridgeWritten(made.ts, to.threadTs, message), bot_profile: profile };
            echo(messageEvent(event, made.channel));
          };
        },

        update(ref, message) {
          const call = chat.calls('update').at(-1);
          const applied = call !== undefined && (call.error === undefined || call.answerLost);
          const shown = applied ? chat.message(ref) : undefined;
          return () => {
            if (shown === undefined) return;
            const before = bridgeWritten(ref.ts, shown.threadTs, shown.versions.at(-2));
            const after = bridgeWritten(ref.ts, shown.threadTs, message);
            echo(changedEvent(before, after, ref.channel, stamp()));
          };
        },

        // The service tells the bridge nothing of a reaction of its own.
        react: () => () => {},

        upload(to, shared) {
          const call = chat.calls('upload').at(-1);
          const there = call !== undefined && (call.error === undefined || call.answerLost);
          return () => {
            if (!there) return;
            // A file of the bot comes back with the bot and its app, and without the profile of a bot.
            const event = {
              ...bridgeWritten(stamp(), to.threadTs, undefined),
              subtype: 'file_share',
              files: [{ id: 'F0000000000', name: shared.name, user: self.userId }],
            };
            echo(messageEvent(event, to.channel));
          };
        },

        // The Slack adapter keeps nothing from one event to the next.
        connected() {},

        actor(_name, who) {
          people += 1;
          const dmChannel = who.dmChannel ?? `D${String(100 + people).padStart(10, '0')}`;

          /** The event of a message, an edit or a deletion as the adapter hands it over. */
          function eventOf(event: Payload): InboundMessage {
            const inbound = toInboundMessage(event, envelopeOf(event, who.teamId, self.appId));
            if (inbound === undefined) {
              throw new Error('harness: a payload it built could not be read as an event');
            }
            return inbound;
          }

          return {
            userId: who.userId,
            teamId: who.teamId,
            dmChannel,

            write(where, text, files) {
              // Planted first, so that the timestamp of the message is the chat's own.
              const ref = chat.userMessage(where, text);
              const payload = writtenMessage(who, ref.ts, where, text, files);
              held.set(placeOf(ref), payload);
              return { ref, event: eventOf(messageEvent(payload, ref.channel)) };
            },

            edit(note, text) {
              const before = heldAt(note.ref);
              const eventTs = stamp();
              const { text: _text, blocks: _blocks, ...rest } = before;
              const after: Payload = {
                ...rest,
                ...typedWords(text),
                edited: { user: who.userId, ts: eventTs },
              };
              held.set(placeOf(note.ref), after);
              return { event: eventOf(changedEvent(before, after, note.ref.channel, eventTs)) };
            },

            preview(note) {
              const before = heldAt(note.ref);
              // The message as it was, with what the service found behind a link: nobody edited it.
              const found = {
                id: 1,
                from_url: 'https://example.invalid/page',
                original_url: 'https://example.invalid/page',
                fallback: 'A page',
                title: 'A page',
                service_name: 'example.invalid',
              };
              const after: Payload = { ...before, attachments: [found] };
              held.set(placeOf(note.ref), after);
              return { event: eventOf(changedEvent(before, after, note.ref.channel, stamp())) };
            },

            delete(note) {
              chat.deleteMessage(note.ref);
              return { event: eventOf(deletedEvent(heldAt(note.ref), note.ref.channel, stamp())) };
            },

            // A screen that was not redrawn sends the click of a button the message has lost like any other.
            press(on, button) {
              const shown = chat.message(on);
              const thread = shown.threadTs === undefined ? {} : { thread_ts: shown.threadTs };
              const body: Payload = {
                type: 'block_actions',
                user: { id: who.userId, team_id: who.teamId },
                api_app_id: who.clickAppId ?? self.appId,
                team: { id: who.teamId },
                container: {
                  type: 'message',
                  message_ts: on.ts,
                  channel_id: on.channel,
                  is_ephemeral: false,
                  ...thread,
                },
                channel: { id: on.channel },
                message: {
                  type: 'message',
                  user: self.userId,
                  bot_id: IDS.bot,
                  app_id: self.appId,
                  ts: on.ts,
                  ...thread,
                },
                trigger_id: `${stamp()}.scenario`,
                actions: [
                  {
                    type: 'button',
                    action_id: button.actionId,
                    block_id: 'actions',
                    text: { type: 'plain_text', text: button.label },
                    value: button.value,
                    action_ts: stamp(),
                  },
                ],
              };
              const event = toInboundAction(body);
              if (event === undefined) {
                throw new Error('harness: a click it built could not be read as an event');
              }
              return { event };
            },
          };
        },

        problems: () => [],
      };
    },
  };
}

/**
 * The dialect of Discord. Its module is loaded for a world of Discord and for no other, as the
 * daemon loads the adapter of the chat service its machine is configured for.
 */
async function discordDialect(options: WorldOptions): Promise<Dialect> {
  const { discordDialect: make } = await import('./dialect-discord.ts');
  return make(options);
}

// ----------------------------------------------------------------------------- small things

/** A promise that never settles: what a process that died is left with. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function threadKey(to: PostTarget): string {
  return `${to.channel} ${to.threadTs ?? ''}`;
}

/** A text on one line, cut where it gets long. */
function oneLine(text: string, longest = 200): string {
  const flat = text.replace(/\s*\n\s*/g, ' ⏎ ').trim();
  return flat.length <= longest ? flat : `${flat.slice(0, longest - 1)}…`;
}

/** Whether a message of the bridge starts with the mention of the owner, which is where the bridge puts one. */
function startsWithMention(content: Outgoing, mention: string): boolean {
  const first = content.kind === 'markdown' ? content.text : (content.card.lines[0] ?? '');
  return first === mention || first.startsWith(`${mention}\n`) || first.startsWith(`${mention} `);
}

/** A text without the mention in front of it and the white space behind that. */
function withoutMention(text: string, mention: string): string {
  return text.startsWith(mention) ? text.slice(mention.length).trimStart() : text;
}

/** White space as single spaces, so that a text is found however it was laid out. */
function squeezed(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** What a text is looked for by: the start of each of its lines that is long enough to be told from other words. */
function fragmentsOf(text: string): string[] {
  return text
    .split(/[\n\r]+/)
    .map(squeezed)
    .filter((line) => line.length >= LEAK_SHORTEST)
    .map((line) => line.slice(0, LEAK_FRAGMENT));
}

/** Every text inside a value: strings, the names and messages of errors, and the keys of objects. */
function textsIn(value: unknown, found: string[] = [], depth = 0): string[] {
  if (typeof value === 'string') found.push(value);
  else if (value instanceof Error) found.push(value.name, value.message);
  else if (typeof value === 'object' && value !== null && depth < 8) {
    for (const [key, part] of Object.entries(value)) {
      found.push(key);
      textsIn(part, found, depth + 1);
    }
  }
  return found;
}

/** A copy of the fields of a log line, so that what is checked later is what was logged. */
function kept(fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (fields === undefined) return undefined;
  try {
    return structuredClone(fields);
  } catch {
    return { ...fields };
  }
}

/** The bridge left an event unacknowledged. `sent` is what the action would have returned. */
class Unacknowledged extends Error {
  readonly sent: unknown;

  constructor(what: string, sent: unknown) {
    super(
      `${what}: the bridge left the event unacknowledged (Bridge.handle rejected). A scenario that expects that wraps the action in world.unacknowledged(...).`,
    );
    this.name = 'Unacknowledged';
    this.sent = sent;
  }
}

/** The adapter kept something a person did to itself: the bridge was handed no event for it. */
class Unheard extends Error {
  readonly kept: Kept;

  constructor(what: string, kept: Kept) {
    super(
      `${what}: the adapter handed the bridge no event for it (${kept.reason}). A scenario that expects that wraps the action in world.unheard(...).`,
    );
    this.name = 'Unheard';
    this.kept = kept;
  }
}

// ----------------------------------------------------------------------------- one run of the bridge

/** Whether a process of the bridge lives, and what it has in flight. Its ports look here before they do anything. */
type Life = {
  /** False once the process is gone: nothing it still does reaches anything. */
  alive: boolean;
  /** Requests to the chat that have not come back. */
  chatInFlight: number;
};

/** One process of the bridge, from its start to its death. */
type Run = {
  life: Life;
  store: MemoryStore;
  clock: Clock;
  logger: Logger;
  /** The runtime of the run, as the daemon puts it together. */
  runtime: Runtime;
  outbox: Outbox;
  sessions: Sessions;
  bridge: Bridge | undefined;
  /** Resolves with the bridge once the start is through; rejects when the start failed. */
  bridgeReady: Promise<Bridge>;
  ready: Promise<void>;
  stopping: Promise<number> | undefined;
  /** Requests to the outbox that have not resolved, by thread. */
  onTheWay: Map<string, number>;
  /** Ends what only the process held: its timers and its hold on the machine. */
  bury(): void;
};

/** The world of the scenario that is running, until `endScenario` ended it. */
let openWorld: World | undefined;
/** Removes the temporary home of that world, for a process that exits with it still open. */
let removeOpenHome: (() => void) | undefined;

process.once('exit', () => {
  if (openWorld === undefined) return;
  removeOpenHome?.();
  console.error(
    'test/scenarios/harness.ts: a world was still open when the file ended. Every scenario file needs `afterEach(endScenario)`.',
  );
  process.exitCode = 1;
});

/**
 * End the scenario: `assertClean()` on its world, then `dispose()`, whatever the check found.
 * Every scenario file hands this to `afterEach`.
 */
export async function endScenario(): Promise<void> {
  const world = openWorld;
  if (world === undefined) return;
  try {
    world.assertClean();
  } finally {
    await world.dispose();
  }
}

/**
 * Build the world of one scenario and, unless `options.start` is false, start its bridge.
 * @throws when the world of an earlier scenario is still open, and when the world cannot be made
 *   or started: nothing of it is left then, its temporary home included.
 */
export async function createWorld(options: WorldOptions = {}): Promise<World> {
  if (openWorld !== undefined) {
    throw new Error(
      'createWorld: the world of an earlier scenario is still open. Every scenario file needs `afterEach(endScenario)`, and a scenario has one world.',
    );
  }

  // --------------------------------------------------------------------------- the chat service

  const dialect = options.chat === 'discord' ? await discordDialect(options) : slackDialect(options);

  // --------------------------------------------------------------------------- the machine

  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-scenario-')));
  const removeHome = (): void => rmSync(home, { recursive: true, force: true });

  const projectSettings: Readonly<Record<string, ProjectOptions>> =
    options.projects === undefined
      ? { scratch: {} }
      : Array.isArray(options.projects)
        ? Object.fromEntries(options.projects.map((alias: string) => [alias, {}]))
        : (options.projects as Readonly<Record<string, ProjectOptions>>);
  const aliases = Object.keys(projectSettings);
  const defaultAlias = aliases[0] ?? '';
  const file = (pathInHome: string, content = 'a file of the scenario\n'): string => {
    const path = join(home, pathInHome);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  /**
   * The projects as `config.json` holds them, in its order, each with its directory and its
   * settings, and the alias the configuration names as the default project. `removeProject` and
   * `renameProject` change the two while the bridge is down.
   */
  let registered: [alias: string, entry: { path: string } & Record<string, unknown>][] = Object.entries(
    projectSettings,
  ).map(([alias, settings]) => [
    alias,
    {
      path: join(home, 'work', alias),
      ...(settings.allowedDomains === undefined
        ? {}
        : { network: { allowedDomains: settings.allowedDomains } }),
      ...(settings.allowWrite === undefined ? {} : { allowWrite: settings.allowWrite }),
      ...(settings.secretNames === undefined ? {} : { secretNames: settings.secretNames }),
      ...(settings.instructions === undefined ? {} : { instructions: settings.instructions }),
    },
  ]);
  let defaultProject = defaultAlias;
  /** The configuration of the machine as a daemon that starts now reads it. */
  const configured = (): Config =>
    dialect.parse(
      {
        machine: { name: options.machine ?? 'test-machine' },
        ...dialect.section,
        defaults: { agent: 'claude', project: defaultProject },
        projects: Object.fromEntries(registered),
        agents: { claude: { model: MODEL, region: REGION } },
        limits: {
          maxRunningTurns: options.limits?.maxRunningTurns,
          idleCloseSec: options.limits?.idleCloseSec,
          approvalReminderSec: options.limits?.approvalReminderSec,
          approvalTtlSec: options.limits?.approvalTtlSec,
          turnTimeoutMin: options.limits?.turnTimeoutMin,
          dailyTokenCap: options.limits?.dailyTokenCap,
        },
        notify: { mentionAfterSec: options.limits?.mentionAfterSec },
      },
      home,
    );
  let config: Config;
  let files: World['files'];
  try {
    if (defaultAlias === '') throw new Error('createWorld: a world has at least one project');
    for (const alias of aliases) mkdirSync(join(home, 'work', alias), { recursive: true });
    mkdirSync(join(home, 'tmp'));
    files = {
      inside: file(join('work', defaultAlias, 'notes.txt')),
      secret: file(join('work', defaultAlias, '.env'), 'SCENARIO=1\n'),
      protected: file(join('.ssh', 'id_scenario'), 'not a key\n'),
      outside: file(join('elsewhere', 'notes.txt')),
    };
    config = configured();
  } catch (error) {
    removeHome();
    throw error;
  }

  const version = options.version ?? '0.0.0-scenario';
  const totalMemoryBytes = options.totalMemoryBytes ?? 8 * 2 ** 30;
  const sandbox: SandboxCheck =
    options.autoAvailable === false
      ? { ok: false, reason: 'the scenario plays a machine whose sandbox does not work' }
      : { ok: true };
  const identity = dialect.bot;
  const base: BaseEnv = { path: '/usr/bin:/bin', home, tmpdir: join(home, 'tmp') };
  const agentSecrets: Readonly<Record<string, string>> = { AWS_BEARER_TOKEN_BEDROCK: AGENT_CREDENTIAL };
  const limits: SessionsDeps['limits'] = limitsOf(config, totalMemoryBytes);

  // --------------------------------------------------------------------------- what outlives a process

  const clock = new ManualClock(options.startAt);
  let play: Play;
  let driver: FakeDriver;
  let cast: Record<keyof Dialect['cast'], Person>;
  try {
    play = dialect.stage(clock, config, {
      up: () => current !== undefined,
      echo,
      mishap: (text) => {
        mishaps.push(text);
      },
      mentionsOwner: (content) => startsWithMention(content, ownerMention),
    });
    driver = new FakeDriver({ ...options.driver, agent: 'claude' });
    cast = {
      owner: person('owner', dialect.cast.owner),
      stranger: person('stranger', dialect.cast.stranger),
      outsider: person('outsider', dialect.cast.outsider),
      bot: person('bot', dialect.cast.bot),
    };
  } catch (error) {
    // A world whose chat, driver or people cannot be made leaves no home behind.
    removeHome();
    throw error;
  }
  const { chat } = play;
  const processes = new FakeProcesses();
  const awake = new FakeAwake();
  const counter = new CounterIds();
  const log: LogLine[] = [];
  const ownerMention = chat.profile.mention.write(chat.ownerUserId);

  /** What the next start finds, and while a run is up the store of that run. */
  let store = new MemoryStore(clock);
  let current: Run | undefined;
  let disposed = false;

  /** What went wrong inside the harness itself, for `assertClean`. */
  const mishaps: string[] = [];
  /** The error lines the scenario announced. */
  const expected: { pattern: string | RegExp; met: boolean }[] = [];
  /** Every text a person typed. */
  const typed: string[] = [];
  /** Every message a person wrote, in the order they were written. */
  const written: Written[] = [];
  /** Every event the bridge was handed. */
  const handed: Handed[] = [];

  // --------------------------------------------------------------------------- the ports of one process

  /** The clock as one process has it: its timers die with it. */
  function clockOf(life: Life): { clock: Clock; stop(): void } {
    const cancels = new Set<() => void>();
    return {
      clock: {
        now: () => clock.now(),
        after(ms, fn) {
          if (!life.alive) return () => {};
          const cancel = clock.after(ms, () => {
            cancels.delete(cancel);
            if (life.alive) fn();
          });
          cancels.add(cancel);
          return () => {
            cancels.delete(cancel);
            cancel();
          };
        },
        soon(fn) {
          if (!life.alive) return;
          clock.soon(() => {
            if (life.alive) fn();
          });
        },
      },
      stop() {
        for (const cancel of cancels) cancel();
        cancels.clear();
      },
    };
  }

  function loggerOf(life: Life): Logger {
    const line =
      (level: LogLine['level']) =>
      (message: string, fields?: Record<string, unknown>): void => {
        if (life.alive) log.push({ at: clock.now(), level, message: String(message), fields: kept(fields) });
      };
    return { info: line('info'), warn: line('warn'), error: line('error') };
  }

  /** Ids of the world's one counter, so that a restart never hands out an id the store already holds. */
  function idsOf(life: Life): IdGen {
    let afterDeath = 0;
    return {
      next(prefix) {
        if (life.alive) return counter.next(prefix);
        afterDeath += 1;
        return `${prefix}-gone-${afterDeath}`;
      },
    };
  }

  function processesOf(life: Life): ProcessPort {
    return {
      killGroups: (groups, startedBefore) =>
        life.alive ? processes.killGroups(groups, startedBefore) : never<number[]>(),
      bootId: () => (life.alive ? processes.bootId() : never<string | undefined>()),
    };
  }

  /** The hold on the machine as one process has it: what it holds ends with it, as `caffeinate -w` does. */
  function awakeOf(life: Life): { awake: AwakePort; stop(): void } {
    const holds = new Set<() => void>();
    return {
      awake: {
        hold() {
          if (!life.alive) return () => {};
          const release = awake.hold();
          holds.add(release);
          // A hold that ended with the process is not the process's to release any more.
          return () => {
            if (holds.delete(release)) release();
          };
        },
      },
      stop() {
        for (const release of holds) release();
        holds.clear();
      },
    };
  }

  /** Hand the bridge the event of something it did itself, as the service does. Whatever becomes of it is the bridge's. */
  function echo(inbound: Inbound): void {
    const run = current;
    if (run === undefined) return;
    handed.push({ event: inbound, echo: true });
    run.bridgeReady.then((bridge) => bridge.handle(inbound)).catch(() => {});
  }

  /**
   * The chat as one process reaches it. A request of a process that died never comes back. What
   * the chat service tells the bridge of a call is the dialect's to say: it is asked when the fake
   * has taken the call, and what it answers with is done when the answer to the call is back.
   */
  function chatOf(life: Life): ChatPort {
    const flight = <T>(request: Promise<T>, arrived: () => void): Promise<T> => {
      life.chatInFlight += 1;
      const back = (): boolean => {
        life.chatInFlight -= 1;
        arrived();
        return life.alive;
      };
      return request.then(
        (value) => (back() ? value : never<T>()),
        (error: unknown) => (back() ? Promise.reject(error) : never<T>()),
      );
    };
    return {
      post(to, message) {
        if (!life.alive) return never();
        const request = chat.post(to, message);
        return flight(request, play.post(to, message));
      },
      update(ref, message) {
        if (!life.alive) return never();
        const request = chat.update(ref, message);
        return flight(request, play.update(ref, message));
      },
      react(ref, emoji) {
        if (!life.alive) return never();
        const request = chat.react(ref, emoji);
        return flight(request, play.react(ref, emoji));
      },
      upload(to, shared) {
        if (!life.alive) return never();
        const request = chat.upload(to, shared);
        return flight(request, play.upload(to, shared));
      },
    };
  }

  /** An agent process is gone, the way a killed process tree is: no turn is ended and nothing is said in order. */
  function kill(session: ScriptedSession): void {
    if (!session.ended) {
      session.holdEnd = false;
      session.die(KILLED_WITH_THE_BRIDGE);
    } else if (!session.streamEnded) {
      session.releaseEnd();
    }
  }

  /**
   * The driver as one process has it. What a process that died still asks of an agent reaches no
   * agent, and what it still answers reaches no agent either.
   */
  function driverOf(life: Life): AgentDriver {
    const portOf = (port: AgentSession): AgentSession => ({
      events: port.events,
      send: (text, id) => (life.alive ? port.send(text, id) : never()),
      setMode: (mode) => (life.alive ? port.setMode(mode) : never()),
      interrupt: () => (life.alive ? port.interrupt() : never()),
      close: () => (life.alive ? port.close() : never()),
      processGroups: () => (life.alive ? port.processGroups() : { groups: [], readAt: clock.now() }),
    });
    const hostOf = (host: DriverHost): DriverHost => ({
      decide: (request, signal) =>
        life.alive
          ? host.decide(request, signal).then((decision) => (life.alive ? decision : never()))
          : never(),
    });
    return {
      agent: driver.agent,
      unsandboxed: driver.unsandboxed,
      async open(spec, host) {
        if (!life.alive) return never();
        const port = await driver.open(spec, hostOf(host));
        if (life.alive) return portOf(port);
        // An open the scenario held until the process had died: the agent it started dies as well.
        kill(driver.session(spec.sessionId));
        return never();
      },
    };
  }

  /** The outbox of a run, with a count of what it was handed and has not resolved, by thread. */
  function watched(outbox: Outbox, onTheWay: Map<string, number>): Outbox {
    const going = (to: PostTarget, request: Promise<unknown>): void => {
      const key = threadKey(to);
      onTheWay.set(key, (onTheWay.get(key) ?? 0) + 1);
      const arrived = (): void => {
        const left = (onTheWay.get(key) ?? 1) - 1;
        if (left > 0) onTheWay.set(key, left);
        else onTheWay.delete(key);
      };
      request.then(arrived, arrived);
    };
    const activities = new Map<string, PostTarget>();
    const counted = new WeakSet<Promise<unknown>>();
    const overrides: Pick<Outbox, 'post' | 'upload' | 'update' | 'activity' | 'endActivity'> = {
      post(to, message, given) {
        const request = outbox.post(to, message, given);
        going(to, request);
        return request;
      },
      upload(to, shared, given) {
        const request = outbox.upload(to, shared, given);
        going(to, request);
        return request;
      },
      update(ref, message, thread, given) {
        const request = outbox.update(ref, message, thread, given);
        going(thread ?? { channel: ref.channel }, request);
        return request;
      },
      activity(key, to, card) {
        const request = outbox.activity(key, to, card);
        activities.set(key, to);
        // Every call of one key answers with the same promise: it is one message on its way.
        if (!counted.has(request)) {
          counted.add(request);
          going(to, request);
        }
        return request;
      },
      endActivity(key, card) {
        const request = outbox.endActivity(key, card);
        const to = activities.get(key);
        activities.delete(key);
        if (to !== undefined) going(to, request);
        return request;
      },
    };
    // Everything else is the outbox's own, also what it gains later.
    return Object.assign(Object.create(outbox) as Outbox, overrides);
  }

  // --------------------------------------------------------------------------- start, as `startApp` does it

  function begin(): Run {
    const life: Life = { alive: true, chatInFlight: 0 };
    const time = clockOf(life);
    const hold = awakeOf(life);
    const logger = loggerOf(life);
    const ids = idsOf(life);
    const onTheWay = new Map<string, number>();
    const runStore = store;
    // A new process knows nothing of what the adapter of the one before it had learned.
    play.connected();

    let announceBridge: (value: Bridge) => void = () => {};
    let refuseBridge: (reason: unknown) => void = () => {};
    const bridgeReady = new Promise<Bridge>((resolveBridge, rejectBridge) => {
      announceBridge = resolveBridge;
      refuseBridge = rejectBridge;
    });
    // An event that arrives before the bridge exists waits for it; one that arrives when the
    // start failed is left unacknowledged.
    bridgeReady.catch(() => {});

    const runtime = createRuntime({
      config,
      home,
      version,
      totalMemoryBytes,
      base,
      agentSecrets,
      sandbox,
      io: createPathIo({ home }),
      chat: chatOf(life),
      store: runStore,
      clock: time.clock,
      ids,
      logger,
      drivers: { claude: driverOf(life) },
      processes: processesOf(life),
      ...(options.awake === false ? {} : { awake: hold.awake }),
      wrapOutbox: (outbox) => watched(outbox, onTheWay),
    });

    const run: Run = {
      life,
      store: runStore,
      clock: time.clock,
      logger,
      runtime,
      outbox: runtime.outbox,
      sessions: runtime.sessions,
      bridge: undefined,
      bridgeReady,
      ready: Promise.resolve(),
      stopping: undefined,
      onTheWay,
      bury() {
        time.stop();
        hold.stop();
      },
    };

    run.ready = (async (): Promise<void> => {
      await runtime.recover();
      // Here the connection is up, and says which workspace its tokens belong to.
      run.bridge = runtime.open(identity);
      announceBridge(run.bridge);
      logger.info('the bridge is ready', { version });
    })();
    run.ready.catch((error: unknown) => {
      refuseBridge(error);
      if (run.stopping !== undefined) return;
      logger.error('the bridge could not start', { error: error instanceof Error ? error.name : 'error' });
    });
    return run;
  }

  /** The process of a run is gone: by a crash, at the end of a stop, or with the world. */
  function end(run: Run, afterWrites?: number): void {
    if (!run.life.alive) return;
    run.life.alive = false;
    run.bury();
    // What a restart finds is settled here, before the agents die: an agent that dies makes its
    // open requests void at once, and what is left of the run would still write that down.
    store = run.store.reopened(afterWrites);
    if (current === run) current = undefined;
    for (const session of driver.sessions) kill(session);
  }

  function up(what: string): Run {
    if (disposed) throw new Error(`${what}: the world was disposed`);
    if (current === undefined) throw new Error(`${what}: the bridge is down; start() brings it up`);
    return current;
  }

  async function start(): Promise<void> {
    if (disposed) throw new Error('start(): the world was disposed');
    if (current !== undefined) throw new Error('start(): the bridge is already up');
    await settleClock();
    const held = driver.opening();
    if (held.length > 0) {
      throw new Error(
        `start(): the open of ${held.join(', ')} that the scenario held (FakeDriver.holdNextOpen) is still pending from the run before. Call its release function before start(): the fake cannot drop an open, and the process that was starting is gone.`,
      );
    }
    const run = begin();
    current = run;
    await run.ready;
    await settle();
  }

  function beginStop(): Promise<number> {
    const run = up('stop()');
    run.stopping ??= (async (): Promise<number> => {
      run.logger.info('the bridge is stopping');
      run.runtime.close();
      // Here the connection is closed: no event is taken any more.
      const killed = await run.runtime.stop();
      run.logger.info('the bridge has stopped', { killed });
      end(run);
      return killed;
    })();
    return run.stopping;
  }

  async function stop(): Promise<number> {
    const stopping = beginStop();
    let over = false;
    const mark = (): void => {
      over = true;
    };
    stopping.then(mark, mark);
    await settle();
    for (let waited = 0; !over; waited += STOP_STEP_MS) {
      if (waited > SHUTDOWN_AGENTS_MS + SHUTDOWN_SEND_MS) {
        throw new Error(
          `stop(): the ordered stop was not over ${waited} ms after it began, which is longer than its two deadlines together`,
        );
      }
      await advance(STOP_STEP_MS);
    }
    return stopping;
  }

  async function crash(given: { afterWrites?: number } = {}): Promise<void> {
    end(up('crash()'), given.afterWrites);
    await settleClock();
  }

  // --------------------------------------------------------------------------- time

  function pendingOf(run: Run | undefined): string[] {
    const held: string[] = [];
    for (const id of driver.opening()) held.push(`the open of ${id} is held (FakeDriver.holdNextOpen)`);
    for (const session of driver.sessions) {
      const id = session.spec.sessionId;
      if (session.interrupting) held.push(`an interrupt of ${id} waits for its script to end the turn`);
      if (session.ended && !session.streamEnded) held.push(`the end of ${id} is held (holdEnd)`);
    }
    if (run !== undefined && run.life.chatInFlight > 0) {
      held.push(`${run.life.chatInFlight} request(s) to the chat are in flight (FakeChat.latencyMs)`);
    }
    return held;
  }

  async function settle(): Promise<void> {
    await settleClock();
    const run = current;
    if (run === undefined) return;
    let quiet = false;
    void run.sessions.settled().then(() => {
      quiet = true;
    });
    await settleClock();
    if (quiet || current !== run) return;
    // What the scenario holds back, and what waits for the clock, keeps the runner from being
    // quiet for as long as the scenario likes. That is rest all the same.
    if (pendingOf(run).length > 0) return;
    for (let turns = 0; turns < SETTLE_TURNS; turns += 1) {
      await settleClock();
      if (quiet || current !== run) return;
    }
    const waiting = [...run.onTheWay.values()].reduce((sum, count) => sum + count, 0);
    const agents = driver.openSessions().map((session) => session.spec.sessionId);
    throw new Error(
      `settle(): the session runner did not come to rest in ${SETTLE_TURNS} turns of the event loop, and the scenario holds nothing back that would explain it. ` +
        `Requests to the outbox that have not resolved: ${waiting}. Timers of the clock that have not fired: ${clock.pending()}. ` +
        `Agent sessions that have not ended: ${agents.join(', ') || 'none'}.`,
    );
  }

  async function advance(ms: number): Promise<void> {
    await settle();
    await clock.advanceAndSettle(ms);
    await settle();
  }

  async function sleep(ms: number, mode: SleepMode): Promise<void> {
    await settle();
    clock.sleep(ms, mode);
    await settle();
  }

  function sending(place?: Place): boolean {
    const key = place === undefined ? undefined : threadKey(threadTarget(place));
    const run = current;
    if (run !== undefined && (key === undefined ? run.onTheWay.size > 0 : run.onTheWay.has(key))) return true;
    // What a run left in the store is on its way as well: the next start sends it. Read from a
    // copy, so that a failure the scenario injected for this read is not used up here.
    const stored = (run?.store ?? store).reopened().listPendingPosts();
    return stored.some((post) => key === undefined || threadKey(post.to) === key);
  }

  async function catchUp(): Promise<void> {
    up('catchUp()');
    await settle();
    for (let waited = 0; sending(); waited += SEND_INTERVAL_MS) {
      if (waited >= CATCH_UP_LIMIT_MS) {
        throw new Error(
          `catchUp(): ${waited} ms later the bridge still has something to send. Is the chat failing, or a request held back? ${pendingOf(current).join('; ')}`,
        );
      }
      up('catchUp()');
      await advance(SEND_INTERVAL_MS);
    }
  }

  // --------------------------------------------------------------------------- events

  /** Hand an event to the bridge as `startApp` does: it waits for the bridge when the start is still under way. */
  async function hand(inbound: Inbound, what: string): Promise<boolean> {
    const run = up(what);
    handed.push({ event: inbound, echo: false });
    try {
      await (await run.bridgeReady).handle(inbound);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Hand over the event of an action and let everything come to rest. What the chat service sends
   * beside that event (`beside`) reaches the bridge in front of it, back to back.
   */
  async function act<T>(
    what: string,
    inbound: Inbound,
    sent: T,
    beside: readonly Inbound[] = [],
  ): Promise<T> {
    const others = beside.map((event) => hand(event, what));
    const acknowledged = await hand(inbound, what);
    if (others.length > 0) await Promise.all(others);
    await settle();
    if (!acknowledged) throw new Unacknowledged(what, sent);
    return sent;
  }

  /** The adapter kept a deed to itself: hand over what came beside it, come to rest, and say so. */
  async function keptBack(what: string, kept: Kept, beside: readonly Inbound[]): Promise<never> {
    await Promise.all(beside.map((event) => hand(event, what)));
    await settle();
    throw new Unheard(what, kept);
  }

  /**
   * What becomes of a deed: its event is handed over, with `sent` of that event as what the
   * action returns, or the action throws because the adapter kept the deed at `at` to itself.
   */
  function heard<Event extends Inbound, T>(
    what: string,
    deed: Heard<Event>,
    at: MessageRef,
    sent: (event: Event) => T,
  ): Promise<T> {
    const beside = deed.beside ?? [];
    if ('kept' in deed) {
      return keptBack(what, { ref: { channel: at.channel, ts: at.ts }, reason: deed.kept }, beside);
    }
    return act(what, deed.event, sent(deed.event), beside);
  }

  async function unacknowledged<T>(action: Promise<T>): Promise<T> {
    try {
      await action;
    } catch (error) {
      if (error instanceof Unacknowledged) return error.sent as T;
      throw error;
    }
    return assert.fail('the bridge acknowledged the event, and the scenario said it would not');
  }

  async function unheard(action: Promise<unknown>): Promise<Kept> {
    try {
      await action;
    } catch (error) {
      if (error instanceof Unheard) return error.kept;
      throw error;
    }
    return assert.fail('the adapter handed the event on, and the scenario said it would keep it');
  }

  async function deliver(inbound: Inbound): Promise<boolean> {
    const acknowledged = await hand(inbound, 'deliver()');
    await settle();
    return acknowledged;
  }

  async function redeliver(sent: Sent | Clicked | Inbound): Promise<void> {
    await act('redeliver()', 'event' in sent ? sent.event : sent, undefined);
  }

  // --------------------------------------------------------------------------- places

  function refOf(message: Seen | MessageRef): MessageRef {
    const ref = 'by' in message ? message.ref : message;
    if (ref === undefined) throw new Error('a file has no place of its own in the chat');
    return { channel: ref.channel, ts: ref.ts };
  }

  /** The thread a place names: the one a message stands in, or the one it starts. */
  function threadOf(place: Place): ThreadRef {
    if ('event' in place) return place.thread;
    if ('threadTs' in place) return { channel: place.channel, threadTs: place.threadTs };
    const ref = refOf(place);
    return { channel: ref.channel, threadTs: chat.message(ref).threadTs ?? ref.ts };
  }

  function threadTarget(place: Place): PostTarget {
    const thread = threadOf(place);
    return { channel: thread.channel, threadTs: thread.threadTs };
  }

  // --------------------------------------------------------------------------- people

  function person(name: string, who: Identity): Person {
    const actor = play.actor(name, who);

    function sentOf(note: Written, event: InboundMessage): Sent {
      return {
        by: note.by,
        ref: { ...note.ref },
        thread: { channel: note.ref.channel, threadTs: note.threadTs ?? note.ref.ts },
        text: note.text,
        event,
      };
    }

    async function write(where: PostTarget, text: string, extras: Extras | undefined): Promise<Sent> {
      const what = `${name} writes`;
      up(what);
      const deed = actor.write(where, text, extras?.files ?? 0);
      const note: Written = {
        by: name,
        ref: deed.ref,
        threadTs: where.threadTs,
        text,
        edits: 0,
        after: chat.calls().length,
        turn: written.length,
      };
      written.push(note);
      typed.push(text);
      return heard<InboundMessage, Sent>(what, deed, note.ref, (event) => sentOf(note, event));
    }

    /** The message of this person that `sent` names, as it is now. */
    function own(sent: Sent, what: string): Written {
      const note = written.find(
        (each) => each.ref.channel === sent.ref.channel && each.ref.ts === sent.ref.ts,
      );
      if (note === undefined) throw new Error(`${what}: no such message was written in this world`);
      if (note.by !== name) throw new Error(`${what}: the message is ${note.by}'s, not ${name}'s`);
      if (chat.message(note.ref).deleted) throw new Error(`${what}: the message was deleted`);
      return note;
    }

    /** The button among `buttons` that `button` names, by its action id or its label. */
    function pick(buttons: readonly Button[], button: string): Button | undefined {
      const found = buttons.filter((each) => each.actionId === button || each.label === button);
      if (found.length > 1) throw new Error(`"${button}" names ${found.length} buttons of the message`);
      return found[0];
    }

    function names(buttons: readonly Button[]): string {
      if (buttons.length === 0) return 'no buttons';
      return buttons.map((each) => `"${each.label}" (${each.actionId})`).join(', ');
    }

    async function press(what: string, on: MessageRef, button: Button, stale: boolean): Promise<Clicked> {
      up(what);
      const deed = actor.press(on, button, stale);
      return heard(what, deed, on, (event) => ({ by: name, on, button, event }));
    }

    return {
      name,
      userId: actor.userId,
      teamId: actor.teamId,
      dmChannel: actor.dmChannel,
      dm: (text, extras) => write({ channel: actor.dmChannel }, text, extras),
      post: (channel, text, extras) => write({ channel }, text, extras),
      reply: (to, text, extras) => write(threadTarget(to), text, extras),

      async edit(message, text) {
        const what = `${name} edits`;
        up(what);
        const note = own(message, what);
        const deed = actor.edit(note, text);
        note.text = text;
        note.edits += 1;
        typed.push(text);
        return heard(what, deed, note.ref, (event) => sentOf(note, event));
      },

      async preview(message) {
        const what = `the chat service adds a preview to a message of ${name}`;
        up(what);
        const note = own(message, what);
        const deed = actor.preview(note);
        return heard(what, deed, note.ref, (event) => sentOf(note, event));
      },

      async delete(message) {
        const what = `${name} deletes`;
        up(what);
        const note = own(message, what);
        const deed = actor.delete(note);
        return heard(what, deed, note.ref, (event) => sentOf(note, event));
      },

      async click(message, button) {
        const what = `${name} clicks "${button}"`;
        const on = refOf(message);
        const shown = chat.message(on);
        if (shown.deleted) throw new Error(`${what}: the message was deleted`);
        if (shown.author !== 'bridge') throw new Error(`${what}: only a message of the bridge has buttons`);
        const buttons = chat.buttons(on);
        const found = pick(buttons, button);
        if (found === undefined) {
          throw new Error(
            `${what}: the message at ${on.ts} has no such button now. It shows ${names(buttons)}.`,
          );
        }
        return press(what, on, found, false);
      },

      async clickStale(message, button) {
        const what = `${name} clicks "${button}" on a screen that was not redrawn`;
        const on = refOf(message);
        const shown = chat.message(on);
        if (shown.author !== 'bridge') throw new Error(`${what}: only a message of the bridge has buttons`);
        if (pick(chat.buttons(on), button) !== undefined) {
          throw new Error(`${what}: the message at ${on.ts} still shows that button; click() clicks it`);
        }
        const earlier = shown.versions
          .map((version) => (version.kind === 'card' ? pick(version.card.buttons ?? [], button) : undefined))
          .findLast((found) => found !== undefined);
        if (earlier === undefined) {
          throw new Error(`${what}: the message at ${on.ts} never showed such a button`);
        }
        return press(what, on, earlier, true);
      },
    };
  }

  // --------------------------------------------------------------------------- what the owner sees

  function seenOfBridge(message: ChatMessage): Seen {
    const { content } = message;
    const seen: Seen = {
      by: 'bridge',
      kind: content.kind === 'markdown' ? 'text' : 'card',
      ref: { ...message.ref },
      text:
        content.kind === 'markdown'
          ? withoutMention(content.text, ownerMention)
          : content.card.lines
              .map((line, index) => (index === 0 ? withoutMention(line, ownerMention) : line))
              .filter((line, index) => index > 0 || line !== '')
              .join('\n'),
      buttons: content.kind === 'card' ? [...(content.card.buttons ?? [])] : [],
      reactions: [...message.reactions],
      mentionsOwner: startsWithMention(content, ownerMention),
      // Where an edit notifies nobody, the owner heard of the message only as it was posted.
      notifiedOwner: (dialect.editsNotify ? message.versions : message.versions.slice(0, 1)).some((version) =>
        startsWithMention(version, ownerMention),
      ),
      updates: message.updates,
    };
    if (content.kind === 'card') seen.card = content.card;
    return seen;
  }

  function seenOfPerson(note: Written): Seen {
    return {
      by: note.by,
      kind: 'text',
      ref: { ...note.ref },
      text: note.text,
      buttons: [],
      reactions: chat.reactions(note.ref),
      mentionsOwner: false,
      notifiedOwner: false,
      updates: note.edits,
    };
  }

  /**
   * Everything in a conversation that `belongs` picks, in the order it came to be there. A message
   * of the bridge and a file stand where the call that made them stands among all calls; a message
   * of a person stands behind the calls that were made before it was written.
   */
  function seenWhere(
    channel: string,
    belongs: (ts: string | undefined, threadTs: string | undefined) => boolean,
  ): Seen[] {
    const found: { at: [number, number]; seen: Seen }[] = [];
    for (const note of written) {
      if (note.ref.channel !== channel || !belongs(note.ref.ts, note.threadTs)) continue;
      // The chat says whether a message is still there, also for one that was deleted behind the bridge.
      if (chat.message(note.ref).deleted) continue;
      found.push({ at: [note.after, 1 + note.turn], seen: seenOfPerson(note) });
    }
    for (const call of chat.calls('post')) {
      if (call.ref === undefined || call.ref.channel !== channel) continue;
      const message = chat.message(call.ref);
      if (message.deleted || !belongs(message.ref.ts, message.threadTs)) continue;
      found.push({ at: [call.seq, 0], seen: seenOfBridge(message) });
    }
    for (const call of chat.uploads()) {
      if (call.to.channel !== channel || !belongs(undefined, call.to.threadTs)) continue;
      found.push({
        at: [call.seq, 0],
        seen: {
          by: 'bridge',
          kind: 'file',
          text: call.file.content,
          file: { ...call.file },
          buttons: [],
          reactions: [],
          mentionsOwner: false,
          notifiedOwner: false,
          updates: 0,
        },
      });
    }
    return found.sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]).map((each) => each.seen);
  }

  function thread(place: Place): Seen[] {
    const { channel, threadTs } = threadOf(place);
    // A thread that never was is a mistake of the scenario, not an empty thread.
    chat.message({ channel, ts: threadTs });
    return seenWhere(channel, (ts, inThread) => ts === threadTs || inThread === threadTs);
  }

  function topLevel(channel: string = dialect.ownerChannel): Seen[] {
    return seenWhere(channel, (ts, inThread) => ts !== undefined && inThread === undefined);
  }

  function lineOf(seen: Seen): string {
    const who = `${seen.by}${seen.mentionsOwner ? ' @owner' : seen.notifiedOwner ? ' (@owner before)' : ''}`;
    let body: string;
    if (seen.kind === 'file') {
      body = `[file ${seen.file?.name ?? ''}] ${seen.text.length} characters`;
    } else if (seen.card === undefined) {
      body = oneLine(seen.text);
    } else {
      const header = seen.card.header === undefined ? '' : `«${seen.card.header}» `;
      const code = seen.card.code === undefined ? '' : ` ⟦${oneLine(seen.card.code, 80)}⟧`;
      body = `[card] ${header}${oneLine(seen.text.replaceAll('\n', ' / '))}${code}`;
    }
    const buttons = seen.buttons.map((button) => ` [${button.label}]`).join('');
    const reactions = seen.reactions.map((reaction) => ` :${reaction}:`).join('');
    const edited = seen.by !== 'bridge' && seen.updates > 0 ? ' (edited)' : '';
    return `${who}: ${body}${edited}${buttons}${reactions}`;
  }

  function transcript(place: Place): string {
    const lines = thread(place).map(lineOf);
    if (sending(place)) lines.push('… (more is on its way to this thread)');
    return lines.join('\n');
  }

  function session(place: Place): SessionRecord {
    const where = threadOf(place);
    const record =
      current === undefined ? store.reopened().findSessionByThread(where) : current.sessions.find(where);
    if (record === undefined) throw new Error(`session(): no session lives in the thread ${where.threadTs}`);
    return record;
  }

  // --------------------------------------------------------------------------- the end

  /** Everything the agents of this world wrote: their events and their requests. */
  function agentTexts(): string[] {
    const texts: string[] = [];
    for (const played of driver.sessions) {
      for (const event of played.emitted) {
        if (event.type === 'text') texts.push(event.text);
        else if (event.type === 'step') texts.push(event.label);
        else if (event.type === 'turn_end' && event.error !== undefined) texts.push(event.error.message);
        // What the harness itself tells a process it kills is nobody's text.
        else if (event.type === 'fatal' && event.message !== KILLED_WITH_THE_BRIDGE)
          texts.push(event.message);
      }
      for (const { request } of played.decisions) {
        texts.push(request.summary, request.detail, request.command ?? '', request.host ?? '');
        texts.push(request.cwd ?? '', ...(request.paths ?? []));
      }
    }
    return texts;
  }

  function problems(): string[] {
    const found: string[] = [...mishaps];
    const attempt = (check: () => void): void => {
      try {
        check();
      } catch (error) {
        found.push(error instanceof Error ? error.message : String(error));
      }
    };
    attempt(() => chat.assertClean());
    attempt(() => driver.assertClean());
    attempt(() => processes.assertClean());
    found.push(...play.problems());
    if (chat.pendingFailures() > 0) {
      found.push(
        `${chat.pendingFailures()} failure(s) that the scenario injected into the chat never met a call: the fault it was about did not happen`,
      );
    }

    for (const line of log) {
      if (line.level !== 'error') continue;
      const announced = expected.filter((each) =>
        typeof each.pattern === 'string' ? each.pattern === line.message : each.pattern.test(line.message),
      );
      for (const each of announced) each.met = true;
      if (announced.length === 0) {
        found.push(
          `the log holds an error the scenario did not expect: ${line.message} ${JSON.stringify(line.fields ?? {})}`,
        );
      }
    }
    for (const each of expected) {
      if (!each.met) {
        found.push(`the scenario expected an error in the log that never came: ${String(each.pattern)}`);
      }
    }

    const told = [
      ...typed.map((text) => ({ text, whose: 'a person typed' })),
      ...agentTexts().map((text) => ({ text, whose: 'the agent wrote' })),
    ].flatMap(({ text, whose }) => fragmentsOf(text).map((fragment) => ({ fragment, whose })));
    const leaked = new Set<string>();
    for (const line of log) {
      const texts = textsIn([line.message, line.fields]).map(squeezed);
      for (const { fragment, whose } of told) {
        if (texts.some((text) => text.includes(fragment))) {
          leaked.add(
            `a ${line.level} line of the log ("${line.message}") holds text ${whose}: "${fragment}"`,
          );
        }
      }
      if (texts.some((text) => text.includes(AGENT_CREDENTIAL))) {
        leaked.add(`a ${line.level} line of the log ("${line.message}") holds a credential of the agent`);
      }
    }
    found.push(...leaked);
    for (const call of chat.calls()) {
      if (call.method === 'react') continue;
      const texts = textsIn(call.method === 'upload' ? call.file : call.message);
      if (texts.some((text) => text.includes(AGENT_CREDENTIAL))) {
        found.push(`FakeChat ${call.method} #${call.seq} holds a credential of the agent`);
      }
    }
    return found;
  }

  function assertClean(): void {
    const found = problems();
    if (found.length === 0) return;
    assert.fail(`the scenario did not end clean, ${found.length} problem(s):\n- ${found.join('\n- ')}`);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    if (current !== undefined) end(current);
    disposed = true;
    await settleClock();
    removeHome();
    if (openWorld === world) {
      openWorld = undefined;
      removeOpenHome = undefined;
    }
  }

  // --------------------------------------------------------------------------- the configuration between two runs

  /**
   * Change what is registered and read the configuration anew, as the next start will. Only
   * while the bridge is down: a daemon reads its configuration when it starts. A change the
   * configuration refuses changes nothing.
   */
  function reconfigure(what: string, alias: string, change: () => void): void {
    if (disposed) throw new Error(`${what}: the world was disposed`);
    if (current !== undefined) {
      throw new Error(
        `${what}: the bridge is up. A daemon reads its configuration when it starts: change it between stop() or crash() and start().`,
      );
    }
    if (!registered.some(([known]) => known === alias)) {
      throw new Error(`${what}: this world has no project ${alias}`);
    }
    const before = { registered, defaultProject };
    try {
      change();
      config = configured();
    } catch (error) {
      registered = before.registered;
      defaultProject = before.defaultProject;
      throw error;
    }
  }

  function removeProject(alias: string): void {
    reconfigure('removeProject()', alias, () => {
      if (alias === defaultProject) {
        throw new Error(
          'removeProject(): the default project cannot be removed, as `project remove` refuses',
        );
      }
      registered = registered.filter(([known]) => known !== alias);
    });
  }

  function renameProject(alias: string, to: string): void {
    reconfigure('renameProject()', alias, () => {
      if (registered.some(([known]) => known === to)) {
        throw new Error(`renameProject(): this world has a project ${to} already`);
      }
      registered = registered.map(([known, entry]) => [known === alias ? to : known, entry]);
      if (defaultProject === alias) defaultProject = to;
    });
  }

  // --------------------------------------------------------------------------- the world

  const world: World = {
    home,
    get config() {
      return config;
    },
    limits,
    files,
    botMention: `<@${identity.botUserId}>`,
    project(alias = defaultProject) {
      const entry = registered.find(([known]) => known === alias);
      if (entry === undefined) throw new Error(`project(): this world has no project ${alias}`);
      return { alias, cwd: entry[1].path };
    },
    file,
    removeProject,
    renameProject,

    chatService: dialect.name,
    renderer: createRenderer(chat.profile),
    discord: play.discord,

    clock,
    chat,
    driver,
    processes,
    awake,
    get store() {
      return current?.store ?? store;
    },
    log,

    get sessions() {
      return up('world.sessions').sessions;
    },
    get outbox() {
      return up('world.outbox').outbox;
    },
    get bridge() {
      const bridge = up('world.bridge').bridge;
      if (bridge === undefined) throw new Error('world.bridge: the start did not get as far as the bridge');
      return bridge;
    },
    get running() {
      return current !== undefined;
    },

    owner: cast.owner,
    stranger: cast.stranger,
    outsider: cast.outsider,
    bot: cast.bot,
    person,
    redeliver,
    deliver,
    unacknowledged,
    unheard,
    handed,

    settle,
    advance,
    catchUp,
    sleep,
    pending: () => pendingOf(current),
    sending,

    thread,
    topLevel,
    transcript,
    mentions: (place) => thread(place).filter((seen) => seen.by === 'bridge' && seen.notifiedOwner).length,
    session,

    crash,
    start,
    stop,
    beginStop,

    expectLogError(message) {
      expected.push({ pattern: message, met: false });
    },
    assertClean,
    dispose,
  };

  openWorld = world;
  removeOpenHome = removeHome;
  if (options.start !== false) {
    try {
      await start();
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  return world;
}
