/**
 * Discord adapter: the gateway client for what comes in, the REST client for what goes out, and
 * the pure conversions between Discord and the core. No client library, and no environment
 * variable is read: everything the adapter needs it is handed when it is made.
 *
 * Nothing here has met Discord. A fact of Discord carries where it comes from: "documented:
 * <page>" names the page of Discord's developer documentation it was read on, and "recalled, to
 * be measured" marks what no page says.
 *
 * # What it acts on
 *
 * One server, one text channel of it (the machine channel) and the threads below that channel,
 * as the adapter is told when it is made. A task is a thread on a message of the owner in the
 * machine channel. A place is named for the core as `discord-place.ts` names it, an event is
 * read by `discord-text.ts` and a request is built by `discord-body.ts`. This file adds no rule
 * to theirs. It owns what they leave to their caller: what is asked of Discord and in which
 * order, and what is remembered between two events (`discord-known.ts`).
 *
 * # Starting
 *
 * `start()` asks three things over HTTP, in this order, and then connects:
 *
 * 1. who the bot is (GET /users/@me);
 * 2. which application it belongs to, and what the flags of that application say
 *    (GET /applications/@me);
 * 3. what the machine channel is (GET /channels/{id}).
 *
 * It refuses to go on, with one sentence each (`REFUSED`), when
 *
 * - Discord refuses the token, or there is none to send. A 401 is a refused token whatever its
 *   body is, the page of something in front of the API included (`discord-rest-shape.ts`);
 * - the flags of the application do not show the switch for the content of messages: every
 *   message of the owner would arrive empty. An application that shows no flags, with `null` in
 *   their place, without them, or in a form that is not read as flags (`showsMessageContent`),
 *   shows no switch;
 * - the machine channel is not a text channel of the configured server that the bot can see;
 * - an answer does not say who the bot is, or which application it belongs to.
 *
 * Each of these sentences says what is wrong and, behind it, what a person does about it. Where
 * Discord refused the question, what it refused it with follows in brackets. `start()` rejects
 * with a `StartRefusedError` then, which carries beside that message the word for what is wrong
 * (`reason`) and the sentence alone (`sentence`): the sentence is one of this file and holds
 * nothing Discord sent, also where the message does.
 *
 * The caller may judge the bot as well (`judgeBot`). It is asked once, when the first two
 * answers have said who the bot is and which application it belongs to, before the flags of
 * the application are read and the machine channel is asked for. What it throws ends the start,
 * which rejects with that. So a bot the caller does not take is refused before the gateway is
 * connected: it costs no session start, however often the start is made again.
 *
 * While Discord cannot be reached (no answer, a failure on its side, a rate limit) the question
 * is asked again, after a wait that grows as the waits of the gateway client grow, for as long
 * as it takes: `start()` stays pending, and the adapter says that Discord cannot be reached
 * ("The connection"). Every question is one request, and a question that was answered is not
 * asked again.
 *
 * Then the gateway client is started, with the intents GUILDS, GUILD_MESSAGES and
 * MESSAGE_CONTENT and no other, and `start()` resolves with its first READY: with who the bot is
 * and which application it is, beside the server and the channel the adapter was told. A READY
 * that names another bot or another application than the HTTP API did ends the start, and
 * nothing that came with it is read: what the gateway client hands on before `start()` has
 * made that comparison waits, in its order, and is taken in only when the session is this
 * bot's. The adapter knows who the bot is before the first event arrives, so no event is read
 * without it.
 *
 * `start()` can be called once. A `stop()` during it rejects it, and nothing is opened
 * afterwards.
 *
 * # What comes in
 *
 * Every dispatch of the gateway goes through `readDispatch` with what the adapter knows, and
 * what that function answers with is done here, in its order:
 *
 * - A message, an edit or a deletion is handed to `onInbound`, in the order of arrival. The call
 *   is not waited for; what it rejects with is logged by the class of the error.
 * - A click is acknowledged first, with the answer that leaves the message to be changed later
 *   (documented: interactions/receiving-and-responding, Interaction Callback Type:
 *   DEFERRED_UPDATE_MESSAGE, "ACK an interaction and edit the original message later"), and
 *   handed on only when Discord took the acknowledgement. documented: the same page: the first
 *   answer has to be sent "within 3 seconds of receiving the event", and after that the token of
 *   the click is invalid: so it is Discord that says whether a click was taken in time. A click
 *   whose acknowledgement fails is logged and not handed on. A click the conversion gives no
 *   action for is neither acknowledged nor handed on. The token of a click is read in one place,
 *   where the acknowledgement is made: it is in no log line, in no error and in nothing that is
 *   kept or handed on.
 * - A channel that is not known is looked up once (GET /channels/{id}), and the dispatch waits.
 *   Later dispatches that need the same channel wait behind it, in their order, up to
 *   `WAITING_PER_LOOKUP` of them; dispatches of other channels go on meanwhile. When the lookup
 *   says what the channel is, or the gateway or a call of `chat` says so first, the adapter
 *   learns it and takes the waiting dispatches in again, in their order. What came beyond them
 *   is dropped, and a log line says how many when the channel is a thread below the machine
 *   channel: what waited for a channel elsewhere comes to nothing anyway. A channel is learned
 *   to be `elsewhere` only when Discord says where it hangs. When the lookup fails, or its
 *   answer cannot be read as the channel that was asked for, nothing is learned: the dispatches
 *   that waited are dropped, a log line says how many, and the next event of that channel asks
 *   again.
 *   At most `LOOKUPS_AT_A_TIME` of these lookups are under way at one time. The lookup of a
 *   further channel waits its turn, in the order in which the first dispatch of each channel
 *   came, and the dispatches of that channel wait for it as they wait for one that is under way.
 *   A lookup that a call of `chat` makes is a request of that call and waits for no turn.
 * - What the conversion asks to be remembered, learned or forgotten is, the role it says is
 *   the bot's own is kept as that (`discord-text.ts`, "The bot's own role"), and so is every
 *   role it says is another bot's own ("The roles of other bots").
 * - Of what comes to nothing, a log line names the event and the reason when the reason says
 *   that something is wrong (`LOGGED`): a field that cannot be read, a click for another
 *   application, a button the bridge did not write.
 *
 * The adapter keeps no record of what it has taken and filters nothing a second time. It rests
 * on what the gateway client promises of `onDispatch` (`discord-gateway.ts`): every dispatch in
 * the order of its sequence number, and each sequence number of a session once, also across a
 * resume. So a connection that drops and is resumed loses nothing and repeats nothing
 * (documented: events/gateway, Resuming: a session that is resumed is sent the events it
 * missed). A session that cannot be resumed is followed by a new one, which lists the open
 * threads and the roles of the server once more. recalled, to be measured: a new session is
 * sent nothing of what happened before it began, so an event of that time is lost.
 *
 * A log line about something that is lost (an event the core failed at, a click that was not
 * acknowledged, what waited for a channel) says what a person does about it: Discord sends
 * nothing a second time.
 *
 * What the adapter remembers (`discord-known.ts`) is bounded, the oldest goes first, and none of
 * it outlives the process: after a restart a deletion of an earlier message is handed on
 * without a user, because nobody remembers who wrote the message. The core lets such a
 * deletion take back the message while it still waits, and nothing else (`core/bridge.ts`, "A
 * deletion that names no user").
 *
 * # What goes out
 *
 * `chat` is `ChatPort` as `ports.ts` describes it: each call is one attempt, nothing is
 * repeated here, and every failure is a `ChatError`. What is wrong with a place, a message, a
 * file or a reaction is refused as `rejected` before any request, for the reason
 * `discord-body.ts` gives, the place first. A failed request is reported with the class the
 * table of `discord-rest-shape.ts` gives its answer (`chatErrorCodeOf`) and with the line
 * `describeFailure` writes, which holds no id and no token. Four answers are read here by their
 * code, as the calls below say.
 *
 * Every body of a message is the one the conversion built: the adapter adds nothing to it and
 * sends none of its own.
 *
 * ## Where a request may go
 *
 * To the machine channel, and to a channel the adapter has learned to be a thread below the
 * machine channel: from the gateway, from a lookup, or because it started the thread itself.
 * The core and the state file can hold the id of a thread that is wrong or old. So nothing is
 * ever written into a channel only because a call names it. The most that is asked of such a
 * channel is what it is:
 *
 * - a call for a channel that was learned to hang elsewhere fails as `gone`, without a request;
 * - an edit or a reaction for a thread that is not learned looks the channel of that id up
 *   first, once (GET /channels/{id}). A thread below the machine channel is learned, and the
 *   call goes on. A channel that hangs elsewhere, or is no thread, is learned as that, and the
 *   call fails as `gone` without another request. A lookup that fails is what its failure says,
 *   and an answer that cannot be read is `unavailable`. So a thread that was archived when the
 *   adapter started, which Discord does not list then, is found again when the bridge has
 *   something to change in it;
 * - a post or a file for a thread that is not learned starts that thread first.
 *
 * ## The calls
 *
 * - `post`, and `upload` in the same way. Into the machine channel, or into a thread that is
 *   learned: one request. Into a thread that is not learned, four at the most, in this order
 *   and each made once:
 *
 *   1. Start the thread from the message of that id in the machine channel (documented:
 *      resources/channel, Start Thread from Message: the thread gets the id of the message).
 *      Its name is the first line of that message as the adapter remembers having handed it on,
 *      or `UNNAMED_THREAD` when it remembers none (`discord-known.ts`), and it is hidden after
 *      the longest time Discord offers, 10080 minutes without a message. A thread that was
 *      started is learned. An unknown message (10008) is `gone`: the owner deleted it.
 *   2. Only when Discord refuses the name, and the name was a first line: start the thread
 *      once more, under `UNNAMED_THREAD`. Discord refuses a name with the refusal of the form
 *      whose first error stands at `name` (50035), or with the code for a title that automatic
 *      moderation blocks (200001). What this start is answered with stands in the place of the
 *      first answer: the thread is started, was started before, or the call ends with it.
 *   3. Only when Discord answers that a thread has already been started for the message
 *      (160004): look up the channel of that id. A thread below the machine channel is learned;
 *      a channel that hangs elsewhere is `gone`; a lookup that fails is what its failure says,
 *      and an answer that cannot be read is `unavailable`.
 *   4. Post into the thread.
 *
 *   A call that failed half-way can be made again without harm, as `core/outbox.ts` makes it:
 *   a thread that was started is learned or is found by step 3, a name that was refused is
 *   offered and replaced once more, and a message is posted only by the last request. A message
 *   has one thread at the most, so no call starts a second one. Only a post whose answer was
 *   lost is posted twice when it is made again, as with any chat service.
 * - `update`: an edit of a message at the top, or in a thread. A thread that is not learned is
 *   looked up first, as said above. When Discord answers that the thread is archived (50083),
 *   the thread is opened again once (its own PATCH, `archived: false`) and the edit is made once
 *   more; whatever that second edit is answered with is the answer. When the thread cannot be
 *   opened, that failure is the answer. So an edit is four requests at the most, in this order
 *   and each made once: the lookup, the edit, the opening and the edit once more.
 * - `react`: the bot's reaction to a message at the top, or in a thread. A thread that is not
 *   learned is looked up first, as said above: two requests at the most. A name the bridge does
 *   not use is refused before any.
 *
 * `chat` can be used before `start()` and after `stop()`. Until `start()` has learned who the
 * bot is, no channel can be read, so a call for a thread that is not learned fails as
 * `unavailable`, without a request.
 *
 * A message without a mention is sent with its sound unless the adapter is made with `silent`
 * (`discord-body.ts`, Flags): whether it should be silent is a question of the trial.
 *
 * # The connection
 *
 * The adapter says what its connection is through one listener, `onStatus`, as one of five
 * statuses (`DiscordStatus`):
 *
 * - `connecting`: no session runs, and one is being made: `start()` asks its questions, or the
 *   gateway client connects. The adapter starts out so, and says it only once it has said
 *   something else: a start that has nothing to wait for says `connected` first.
 * - `waiting`: no session runs, and none is begun before a time, because few session starts are
 *   left (`discord-gateway-state.ts`, "The budget of session starts"). The status names that
 *   time and how many are left. When the time has come the gateway client goes on, and the
 *   adapter is `connecting`.
 * - `unreachable`: no session runs, and Discord cannot be reached. Either a question of
 *   `start()` got no answer and is asked again, which holds until that question is answered:
 *   the adapter is `connecting` then. Or an attempt of the gateway client to connect came to
 *   nothing, while `start()` is under way or long after it, which holds through the attempts
 *   that follow until the gateway client says something else (`discord-gateway-state.ts`, "What
 *   is said about the connection"). A connection that is lost is `connecting`: it is
 *   `unreachable` only once an attempt to have it again has come to nothing.
 * - `connected`: a session of the gateway runs.
 * - `ended`: the gateway client has ended for good (Discord refused the token, an intent is not
 *   allowed, or another of `GatewayEndReason`). The status carries the reason, the close code
 *   where one said so, and one sentence: what the gateway client says of the end and, behind
 *   it, what a person does about it (`REPAIR`). It is said once, and nothing after it. A log
 *   line says the reason and that advice, and a `start()` that is still pending rejects with
 *   the sentence, the error of the gateway client as its cause.
 *
 * The same status is never said twice in a row. A stop is not said, and nothing is said once
 * `stop()` was called. What the listener throws is logged by the class of the error and changes
 * nothing. A start the adapter refuses itself (`REFUSED`) is no end of the connection and is
 * said by no status: its rejection says it.
 *
 * Nothing but the end of the gateway client ends the connection for good. The gateway client
 * asks GET /gateway/bot through a function of this file, which reports `unauthorized` only when
 * Discord refused the token itself (`tokenWasRefused`). Every other failure of that request, a
 * missing permission and a token that could not be read included, is an attempt that failed,
 * and is made again.
 *
 * # Stopping
 *
 * `stop()` stops the gateway client, which closes the session, and starts nothing new: no
 * event is read after it, a wait of `start()` is given up, and `start()` rejects. That holds
 * for an event that waited for the lookup of its channel as well, whoever teaches the adapter
 * that channel afterwards: it is dropped without a line in the log, so nothing is handed on
 * and no click is acknowledged once `stop()` was called. A request the adapter itself has
 * under way (a question of `start()`, a lookup, the acknowledgement of a click) is not cut off:
 * it finishes, or ends when its time is over. A lookup that waited its turn is not begun any
 * more. `stop()` resolves when the gateway client has stopped and those requests have ended:
 * within the longer of `timing.closeTimeoutMs` (five seconds) and `requestTimeoutMs` (fifteen
 * seconds). No timer, socket or listener of the adapter is left then. `chat` stays usable, for
 * what the outbox still has to send. `stop()` does nothing before `start()`.
 *
 * # The token
 *
 * The token is a function that returns it. The adapter hands that function to its two clients
 * and never calls it itself: the token is in no log line, in no error and in nothing the
 * adapter keeps. A log line of the adapter is a fixed sentence with words and numbers of its
 * own, never what Discord wrote: of an error somebody else made it holds the class; of a request
 * that failed the call, the kind of failure, the status and the code (`summaryOf`); of an event
 * that came to nothing its name in the table of `discord-text.ts`, the reason and the name of the
 * field; of an end for good the reason, the close code and one of the sentences of `REPAIR`.
 * The text of a `ChatError`, and of a `start()` that was refused, holds what Discord wrote
 * where `describeFailure` passes it on: those requests carry the token, and the REST client
 * strikes it out of what it passes on of their answers.
 *
 * The adapter installs no signal handlers and writes nothing to stdout or stderr: everything it
 * has to say goes to the injected logger.
 */

import type { Inbound, InboundAction, InboundMessage, MessageRef } from '../core/types.ts';
import type { ChatPort, Clock, Logger } from '../ports.ts';
import { ChatError } from '../ports.ts';
import { postRequest, reactRequest, updateRequest, uploadRequest } from './discord-body.ts';
import type {
  GatewayBotAnswer,
  GatewayConnection,
  GatewayDispatch,
  GatewayEndReason,
  GatewayTiming,
} from './discord-gateway.ts';
import { createDiscordGateway, GatewayEndedError, INTENT } from './discord-gateway.ts';
import { DEFAULT_TIMING, reconnectWait } from './discord-gateway-state.ts';
import { createMemory, UNNAMED_THREAD } from './discord-known.ts';
import { isDiscordId, nameMessage } from './discord-place.ts';
import type { DiscordApplication, DiscordChannel, RestFailure, RestResult } from './discord-rest.ts';
import { chatErrorCodeOf, createDiscordRest, describeFailure, ROUTE } from './discord-rest.ts';
import type { ChannelStanding, ClickCredentials, Known, NothingReason } from './discord-text.ts';
import { readChannel, readDispatch } from './discord-text.ts';
import { systemClock } from './system.ts';

// ----------------------------------------------------------------------------- public types

/**
 * What the adapter says of its connection through `onStatus`. "The connection" at the top of this
 * file says when it says which.
 */
export type DiscordStatus =
  /** No session runs, and one is being made. This is also where the adapter starts. */
  | { state: 'connecting' }
  /**
   * No session runs, and none is begun before `until` (epoch milliseconds): `remaining` session
   * starts are left.
   */
  | { state: 'waiting'; until: number; remaining: number }
  /** No session runs, and Discord cannot be reached: the adapter goes on trying. */
  | { state: 'unreachable' }
  /** A session of the gateway runs. */
  | { state: 'connected' }
  /**
   * The connection has ended for good: none is made again before a person has repaired something.
   * `closeCode` is there when a close code of the gateway said so. `sentence` says what happened
   * and what a person does about it, in fixed words of the adapter and of its gateway client and
   * the number of that close code: it holds no token, no id and nothing else Discord sent.
   */
  | { state: 'ended'; reason: GatewayEndReason; closeCode?: number; sentence: string };

/**
 * Who the bot is, as Discord says, and where it acts, as the adapter was told. For the core the
 * server is the team of a message (`InboundMessage.teamId`) and the application the app of a
 * click (`InboundAction.appId`).
 */
export type DiscordIdentity = {
  /** The bot's own user. */
  botUserId: string;
  /**
   * The application the bot belongs to. It is told apart from the bot's user. recalled, to be
   * measured: on the real service the two are usually the same number.
   */
  applicationId: string;
  /** The server the adapter was told. */
  guildId: string;
  /** The machine channel the adapter was told. */
  channelId: string;
};

/** What `createDiscordAdapter` needs. */
export type DiscordAdapterOptions = {
  /**
   * Returns the bot token as Discord issued it, without the word `Bot`. It is called by the two
   * clients, each time a request or the gateway needs the token, and what it returns is kept
   * nowhere.
   */
  token(): string;
  /** The one server the bridge acts in. */
  guildId: string;
  /** The machine channel: the one text channel of this machine, in that server. */
  channelId: string;
  /** The owner: the one user a message of the bridge may ever notify. */
  ownerUserId: string;
  logger: Logger;
  /**
   * Receives every message event and every button click of the machine channel and of the
   * threads below it that `discord-text.ts` hands on, whoever wrote it: authorization is left
   * to the core.
   *
   * It is called in the order of arrival and is not waited for: calls overlap when it is slow.
   * A click is acknowledged first and handed over afterwards, so a click and a message that
   * arrive together may be handed over in either order. Discord delivers nothing a second time:
   * when a call rejects, the event is lost, and a log line says so.
   */
  onInbound(inbound: Inbound): Promise<void>;
  /**
   * Called when what there is to say of the connection changes, never twice in a row with the
   * same status, and never once `stop()` was called. What it throws is logged and changes nothing.
   */
  onStatus?(status: DiscordStatus): void;
  /**
   * Judges the bot the token belongs to. `start()` calls it once, when the HTTP API has said who
   * the bot is and which application it belongs to, before it asks for the machine channel and
   * before it connects to the gateway. What it throws ends the start, which rejects with that:
   * nothing is opened for a bot the caller does not take, and no session start is spent on one.
   */
  judgeBot?(bot: { botUserId: string; applicationId: string }): void;
  /** The clock of every wait and timer of the adapter; the system's by default. */
  clock?: Pick<Clock, 'now' | 'after'>;
  /**
   * Send a new message that notifies nobody without the sound and the banner of a new message.
   * Off unless it is `true`.
   */
  silent?: boolean;
  /**
   * The REST base, `https://discord.com/api/v10` by default. Plain `http` is accepted for a
   * loopback host only, so the token cannot leave the machine unencrypted.
   */
  restBaseUrl?: string;
  /**
   * The address every socket of the gateway goes to, in place of the one Discord hands out.
   * `wss:`, or `ws:` on a loopback host.
   */
  gatewayUrl?: string;
  /**
   * How long one HTTP request may take before it fails, 15 seconds by default. A whole number
   * from 1 to 600000; there is no way to switch the limit off.
   */
  requestTimeoutMs?: number;
  /**
   * Times of the gateway client other than its defaults (`GatewayTiming`). The waits of
   * `start()` between two attempts follow `reconnectMinMs` and `reconnectMaxMs` as well.
   */
  timing?: Partial<GatewayTiming>;
};

/** One machine's connection to Discord: the outbound port plus the lifecycle of the gateway session. */
export type DiscordAdapter = {
  /**
   * Outbound operations. Usable before `start()` and after `stop()`; a thread is posted into
   * only once `start()` has learned who the bot is.
   */
  chat: ChatPort;
  /**
   * Check the token, the application and the machine channel, connect to the gateway and report
   * who the bot is.
   *
   * While Discord cannot be reached this keeps trying and stays pending. It rejects with one
   * sentence when a person has to repair something first: with a `StartRefusedError` when the
   * adapter itself refuses to go on, and with an error whose cause is the `GatewayEndedError`
   * of the gateway client when that ended for good, which `onStatus` hears as well. It
   * rejects with what `judgeBot` threw when the caller does not take the bot. And it rejects
   * when `stop()` is called before it is done. It can be called once: an adapter that was
   * started cannot be started again, whatever became of the start.
   */
  start(): Promise<DiscordIdentity>;
  /**
   * Close the connection for good and hand nothing more on. Resolves once the gateway client has
   * stopped and every request the adapter itself had under way has ended: within the longer of
   * the close timeout of the gateway client and the time of one request. `onStatus` is not
   * called for it. A `start()` that is still under way rejects. Does nothing before `start()`.
   */
  stop(): Promise<void>;
};

// ----------------------------------------------------------------------------- numbers of the protocol

/**
 * The events the bot asks for. documented: events/gateway (List of Intents): GUILDS carries what
 * happens to the threads of a server, GUILD_MESSAGES the messages of its channels and threads,
 * and MESSAGE_CONTENT lets the bot read what a message holds. A click needs no intent.
 */
export const DISCORD_INTENTS = INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT;

/**
 * documented: resources/application (Application Flags): GATEWAY_MESSAGE_CONTENT is the "Intent
 * required for bots in 100 or more servers to receive message content", and
 * GATEWAY_MESSAGE_CONTENT_LIMITED the one "for bots in under 100 servers", "found on the Bot
 * page in your app's settings".
 */
const GATEWAY_MESSAGE_CONTENT = 1 << 18;
const GATEWAY_MESSAGE_CONTENT_LIMITED = 1 << 19;

/**
 * What `flags_new` of an application looks like: a whole number written out, of no more digits
 * than a set of 128 flags needs. What is longer is not read as flags.
 */
const WHOLE_SET_OF_FLAGS = /^[0-9]{1,39}$/;

/** documented: resources/channel (Channel Types): GUILD_TEXT, "a text channel within a server". */
const GUILD_TEXT = 0;

/**
 * documented: resources/channel (Start Thread from Message): `auto_archive_duration` "can be set
 * to: 60, 1440, 4320, 10080". The longest of them.
 */
const LONGEST_AUTO_ARCHIVE_MINUTES = 10_080;

/**
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): "A thread has already been
 * created for this message".
 * recalled, to be measured: that the second attempt to start a thread from a message is
 * answered with it.
 */
const THREAD_ALREADY_STARTED = 160_004;

/**
 * The two answers with which Discord refuses the name of a thread.
 *
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): 50035, "Invalid form body
 * (returned for both `application/json` and `multipart/form-data` bodies), or invalid
 * `Content-Type` provided", and 200001, "Title was blocked by automatic moderation"; reference
 * (Error Messages): the `errors` of a refused form lead to a field by the keys of the body;
 * resources/channel (Start Thread from Message): the body holds the `name` of the thread.
 * recalled, to be measured: that the name of a thread is the title the second code speaks of,
 * and what Discord takes for a name beyond its 1 to 100 characters.
 */
const INVALID_FORM_BODY = 50_035;
const TITLE_BLOCKED = 200_001;

/**
 * What the place of the first error of a refused form looks like when that error stands at the
 * name of the thread, or below it (`RestFailure.detail`).
 */
const AT_THE_NAME = /^name[.:]/;

/**
 * documented: topics/opcodes-and-status-codes (JSON Error Codes): "Tried to perform an operation
 * on an archived thread, such as editing a message or adding a user to the thread"; resources/
 * channel (Modify Channel): "When setting `archived` to `false`, when `locked` is also `false`,
 * only the `SEND_MESSAGES` permission is required."
 */
const THREAD_IS_ARCHIVED = 50_083;

/**
 * The two codes of `DISCORD_ERROR_CODES.unauthorized` that speak of the token. documented:
 * topics/opcodes-and-status-codes (JSON Error Codes): 40001, "Unauthorized. Provide a valid
 * token and try again", and 50014, "Invalid authentication token provided".
 */
const TOKEN_CODES: ReadonlySet<number> = new Set([40_001, 50_014]);

/** How many dispatches wait for the lookup of one channel at the most; one more is dropped. */
export const WAITING_PER_LOOKUP = 100;

/**
 * How many channels are looked up at one time for the dispatches that wait to know them. A
 * server sends the events of many channels at once when a session begins, and each channel the
 * adapter does not know costs one request.
 */
export const LOOKUPS_AT_A_TIME = 8;

// ----------------------------------------------------------------------------- sentences

/** Why a `start()` ended when `stop()` was called in the middle of it. */
const STOPPED = 'the Discord adapter was stopped';

/**
 * Why `start()` does not go on, by the word for each reason. One sentence each: what is wrong,
 * and behind it what a person does about it. None repeats an id or anything Discord sent.
 *
 * documented: quick-start/getting-started: "On the Bot page under Token, click "Reset Token" to
 * generate a new bot token", and "Privileged intents can be toggled on the Bot page in your
 * app's settings".
 */
const REFUSED = {
  token_refused:
    'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
  no_token:
    'there is no bot token that can be sent to Discord: the bridge was given none, or one with a character no token holds; give it the token as the Developer Portal showed it',
  no_bot:
    'Discord did not say who the bot is: start the bridge again; when it says so again, it no longer reads what Discord answers and has to be updated',
  no_application:
    'Discord did not say which application the bot belongs to: start the bridge again; when it says so again, it no longer reads what Discord answers and has to be updated',
  message_content_off:
    'the application may not read what a message holds: its Message Content Intent is switched off, so every message would arrive empty; switch it on on the Bot page of the application in the Developer Portal',
  no_machine_channel:
    "the machine's channel is not a text channel of the configured server that the bot can see: check the channel id and the server id the bridge was given, and that the bot may view the channel",
  other_bot:
    'the gateway names another bot or another application than the HTTP API does: start the bridge again; the token was changed while it started',
} as const;

/** The word for each reason for which `start()` refuses to go on: small letters and underscores. */
export type StartRefusalReason = keyof typeof REFUSED;

/**
 * What `start()` rejects with when the adapter itself refuses to go on: a person has to repair
 * something before a start can work. Its message is the sentence of `REFUSED` for the reason
 * and, where Discord refused a question, what it refused it with behind it in brackets. Its name
 * is `Error`, as of every other error a start rejects with: its class tells it apart.
 */
export class StartRefusedError extends Error {
  /** The word for what is wrong. */
  readonly reason: StartRefusalReason;
  /**
   * What is wrong and what a person does about it: the sentence of `REFUSED` alone, which holds
   * no token, no id and nothing Discord sent.
   */
  readonly sentence: string;

  /** @param refusedWith What Discord refused the question with, as `describeFailure` writes it. */
  constructor(reason: StartRefusalReason, refusedWith?: string) {
    const sentence = REFUSED[reason];
    super(refusedWith === undefined ? sentence : `${sentence} (${refusedWith})`);
    this.reason = reason;
    this.sentence = sentence;
  }
}

/**
 * What a person does about each reason for which the gateway client ends for good. The log line
 * of that end holds the sentence beside the reason, and the status of the end and a `start()`
 * that the end rejects say it behind the sentence of the gateway client (`endSentence`).
 */
const REPAIR: Readonly<Record<GatewayEndReason, string>> = {
  token_refused: 'give the bridge a valid token of the bot and start it again',
  intents_not_allowed:
    'switch on Message Content Intent on the Bot page of the application in the Developer Portal and start the bridge again',
  close_code: 'update the bridge: Discord no longer takes the way it connects',
  no_token: 'give the bridge the token of the bot and start it again',
  no_identity:
    'start the bridge again; when it ends so again, it no longer reads what Discord sends and has to be updated',
};

/**
 * The one sentence about an end of the gateway client for good: what the client says of it and,
 * behind it, what a person does about it.
 */
function endSentence(end: GatewayEndedError): string {
  return `${end.message}: ${REPAIR[end.reason]}`;
}

/** Why a call for a thread makes no request. */
const NOT_BELOW = 'the thread is not below the machine channel';
const NOT_STARTED = 'the adapter has not learned who the bot is yet, so it can read no channel';

/** The reasons for which a log line says that an event came to nothing: each says that something is wrong. */
const LOGGED: ReadonlySet<NothingReason> = new Set(['unreadable', 'other_application', 'unknown_button']);

// ----------------------------------------------------------------------------- small rules

/** The classes of error a log line names. Any other error is an `Error` there: it chose its own name. */
const KNOWN_ERRORS: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'ChatError',
]);

/** What was thrown, in a word for a log line: the text of an error somebody else made is never logged. */
function nameOf(thrown: unknown): string {
  if (!(thrown instanceof Error)) return typeof thrown;
  return KNOWN_ERRORS.has(thrown.name) ? thrown.name : 'Error';
}

/**
 * Whether a failed request says that Discord refused the token itself: its answer is a 401, or
 * carries one of the two codes that speak of the token. A missing permission means
 * `unauthorized` as well and is not this, and neither is a token that could not be read: Discord
 * judged no token then.
 */
function tokenWasRefused(failure: RestFailure): boolean {
  if (failure.kind !== 'refused') return false;
  return failure.status === 401 || (failure.code !== undefined && TOKEN_CODES.has(failure.code));
}

/** A failed request as the error a call of `ChatPort` rejects with. */
function chatErrorOf(failure: RestFailure): ChatError {
  const delay = failure.kind === 'rate_limited' ? failure.retryAfterMs : undefined;
  return new ChatError(chatErrorCodeOf(failure), describeFailure(failure), delay);
}

/**
 * A failed request for a log line, in fixed words and numbers: the call, what kind of failure it
 * was, and the status and the code Discord answered with. Nothing Discord wrote stands in it. The
 * REST client keeps the credential of a request out of what it passes on of an answer, and the
 * acknowledgement of a click carries no token of the bot: an answer to it that repeated the bot
 * token would be passed on with it.
 */
function summaryOf(failure: RestFailure): string {
  if (failure.kind !== 'refused') return describeFailure(failure);
  const { route, status, code } = failure;
  return describeFailure(
    code === undefined ? { route, kind: 'refused', status } : { route, kind: 'refused', status, code },
  );
}

/** Whether Discord refused a request with this JSON error code. */
function wasRefusedWith(failure: RestFailure, code: number): boolean {
  return failure.kind === 'refused' && failure.code === code;
}

/**
 * Whether Discord refused the name a thread was to be started under: its automatic moderation
 * blocks the name, or the first error of the refused form stands at the name. A form that is
 * refused for another field, or without a field, is not this: another name would not mend it.
 */
function nameWasRefused(failure: RestFailure): boolean {
  if (failure.kind !== 'refused') return false;
  if (failure.code === TITLE_BLOCKED) return true;
  return failure.code === INVALID_FORM_BODY && AT_THE_NAME.test(failure.detail ?? '');
}

/**
 * Whether the flags of an application show the switch for the content of messages.
 *
 * documented: resources/application (Application Structure): `flags` is the "legacy public
 * flags", a number that "will not grow beyond 31 bits", and `flags_new` "a string-serialized
 * integer containing the full set of flag bits"; both may be missing. Either of them shows the
 * switch, in either of its two forms. Each is read in the form the page gives it, `flags` as a
 * whole number of at least zero and `flags_new` as a text of digits: what stands in the place
 * of one in any other form shows no flag, and neither does a place that is empty or holds
 * `null`. An application that shows no flag at all is one whose switch is off.
 * recalled, to be measured: that the application of a bot whose switch is on shows one of them.
 */
function showsMessageContent(application: DiscordApplication): boolean {
  const { flags, flags_new: whole } = application;
  // The REST client takes an application by its id: what stands in these two places is read here.
  const legacy = typeof flags === 'number' && Number.isSafeInteger(flags) && flags >= 0 ? BigInt(flags) : 0n;
  const full = typeof whole === 'string' && WHOLE_SET_OF_FLAGS.test(whole) ? BigInt(whole) : 0n;
  const either = BigInt(GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED);
  return ((legacy | full) & either) !== 0n;
}

/** Throws for an option that is not acceptable, before anything is made of the options. */
function checked(options: DiscordAdapterOptions): void {
  if (typeof options.token !== 'function') {
    throw new Error('the bot token is handed in as a function that returns it');
  }
  if (!isDiscordId(options.guildId)) throw new Error('guildId is not an id of Discord');
  if (!isDiscordId(options.channelId)) throw new Error('channelId is not an id of Discord');
  if (!isDiscordId(options.ownerUserId)) throw new Error('ownerUserId is not an id of Discord');
  if (typeof options.onInbound !== 'function') throw new Error('onInbound is not a function');
}

// ----------------------------------------------------------------------------- the adapter

/**
 * Connect this machine's bridge to Discord.
 *
 * Nothing is sent, nothing is opened and the token is not asked for until `start()` or the first
 * `chat` call. Throws when the token is not handed in as a function, when the server, the
 * machine channel or the owner is no id of Discord, and when the REST base, the gateway address,
 * the time of a request or a time of the gateway client is not acceptable.
 */
export function createDiscordAdapter(options: DiscordAdapterOptions): DiscordAdapter {
  checked(options);
  const { guildId, channelId, ownerUserId, logger } = options;
  const clock = options.clock ?? systemClock();
  const silent = options.silent === true;
  const readToken = (): string => options.token();

  /** Say something in the log. A logger that fails changes nothing of what the adapter does. */
  const say = (level: 'warn' | 'error', message: string, fields: Record<string, unknown>): void => {
    try {
      logger[level](message, fields);
    } catch {
      // There is nowhere left to say it.
    }
  };

  const memory = createMemory();
  /** What the conversions are told. Who the bot is stays empty until `start()` has asked. */
  const known: Known = {
    guildId,
    channelId,
    botUserId: '',
    applicationId: '',
    get botRoleId() {
      return memory.botRole();
    },
    isOtherBotRole: (id) => memory.isOtherBotRole(id),
    standingOf: (id) => memory.standingOf(id),
    authorOf: (ref) => memory.authorOf(ref),
  };
  const sender = { channelId, ownerUserId };

  let started = false;
  /** True from the moment `stop()` is called, before anything of the stop is done. */
  let halted = false;
  let stopping: Promise<void> | undefined;
  const stopped = (): boolean => halted;
  /** True once `start()` has learned who the bot is: from then on a channel can be read. */
  let identified = false;
  /** What was said last of the connection, as text. The adapter starts out as connecting. */
  let said = JSON.stringify({ state: 'connecting' } satisfies DiscordStatus);
  /** Gives up the wait `start()` is in, when it is in one. */
  let giveUpWait: (() => void) | undefined;
  /** The requests the adapter itself has under way, each as a promise that never rejects. */
  const underWay = new Set<Promise<void>>();
  /** The dispatches that wait for the lookup of a channel, by that channel, and how many were dropped. */
  const lookups = new Map<string, { waiting: GatewayDispatch[]; dropped: number }>();
  /** The channels whose lookup waits its turn, in the order in which the first dispatch of each came. */
  const inLine: string[] = [];
  /** How many lookups for waiting dispatches are under way. */
  let lookingUp = 0;
  /**
   * What the gateway client hands on before `start()` has held the first READY against what the
   * HTTP API said: that READY, and what Discord sent in the same breath. It waits here, in its
   * order. Undefined once `start()` has taken it in: from then on a dispatch is taken as it comes.
   */
  let early: GatewayDispatch[] | undefined = [];

  const rest = createDiscordRest({
    token: readToken,
    logger,
    now: () => clock.now(),
    ...(options.restBaseUrl === undefined ? {} : { baseUrl: options.restBaseUrl }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
  });

  /** Count a request of the adapter's own as under way until it has ended, whatever it comes to. */
  function track(request: Promise<unknown>): void {
    const done: Promise<void> = request.then(
      () => {},
      () => {},
    );
    underWay.add(done);
    void done.then(() => underWay.delete(done));
  }

  // --------------------------------------------------------------------------- the connection

  /**
   * Say what the connection is now, unless that was said last. The members of a status are
   * written in one order, so the same status is the same text. Nothing is said once `stop()`
   * was called.
   */
  function tell(status: DiscordStatus): void {
    if (stopped()) return;
    const text = JSON.stringify(status);
    if (text === said) return;
    said = text;
    try {
      options.onStatus?.(status);
    } catch (error) {
      say('error', 'discord: connection callback failed', { error: nameOf(error) });
    }
  }

  /** What the gateway client says about the connection. It says that it has ended for good once. */
  function onGatewayConnection(connection: GatewayConnection): void {
    switch (connection.state) {
      case 'connected':
        tell({ state: 'connected' });
        return;
      case 'reconnecting':
        tell({ state: 'connecting' });
        return;
      case 'retrying':
        tell({ state: 'unreachable' });
        return;
      case 'waiting':
        tell({ state: 'waiting', until: connection.until, remaining: connection.remaining });
        return;
      case 'ended': {
        const { reason, closeCode } = connection;
        const end = closeCode === undefined ? { reason } : { reason, closeCode };
        say('error', 'discord: the connection has ended for good and is not made again', {
          ...end,
          repair: REPAIR[reason],
        });
        tell({ state: 'ended', ...end, sentence: endSentence(new GatewayEndedError(reason, closeCode)) });
      }
    }
  }

  /**
   * GET /gateway/bot for the gateway client: one request. `unauthorized` is said only when
   * Discord refused the token itself, since that ends the gateway client for good; any other
   * failure is passed on as what the table says of it, or as `unavailable` where the table says
   * `unauthorized` for another reason.
   */
  async function getGatewayBot(signal: AbortSignal): Promise<GatewayBotAnswer> {
    const result = await rest.gatewayBot({ signal });
    if (result.ok) {
      const { url, session_start_limit: limit } = result.value;
      return {
        ok: true,
        url,
        sessionStartLimit: { remaining: limit.remaining, resetAfterMs: limit.reset_after },
      };
    }
    const { failure } = result;
    if (tokenWasRefused(failure)) return { ok: false, code: 'unauthorized' };
    const code = chatErrorCodeOf(failure);
    if (code === 'unauthorized') return { ok: false, code: 'unavailable' };
    if (failure.kind === 'rate_limited' && failure.retryAfterMs !== undefined) {
      return { ok: false, code, retryAfterMs: failure.retryAfterMs };
    }
    return { ok: false, code };
  }

  const gateway = createDiscordGateway({
    token: readToken,
    intents: DISCORD_INTENTS,
    getGatewayBot,
    // The gateway client hands nothing on once it was told to stop.
    onDispatch: (dispatch) => {
      if (early === undefined) take(dispatch);
      else early.push(dispatch);
    },
    onConnection: onGatewayConnection,
    logger,
    clock,
    ...(options.gatewayUrl === undefined ? {} : { gatewayUrl: options.gatewayUrl }),
    ...(options.timing === undefined ? {} : { timing: options.timing }),
  });
  /** The times of the waits of `start()`: those the gateway client was made with, which it has checked. */
  const timing: GatewayTiming = { ...DEFAULT_TIMING, ...options.timing };

  // --------------------------------------------------------------------------- what comes in

  /** Hand an event to the core. What the core throws or rejects with is logged by its class. */
  function handOn(inbound: Inbound): void {
    const failed = (error: unknown): void => {
      if (inbound.kind === 'action') {
        say(
          'error',
          'discord: a click was not processed and is lost: Discord sends it once, so the button has to be pressed again',
          { error: nameOf(error) },
        );
        return;
      }
      say(
        'error',
        'discord: a message was not processed and is lost: Discord sends it once, so whoever wrote it has to write it again',
        { error: nameOf(error) },
      );
    };
    try {
      options.onInbound(inbound).then(undefined, failed);
    } catch (error) {
      failed(error);
    }
  }

  /**
   * Remember the first line of a message a person wrote at the top of the machine channel, as it
   * is handed on: the name of the thread that may be started from it.
   */
  function noteFirstLine(message: InboundMessage): void {
    if (message.threadTs !== undefined || message.botId !== undefined) return;
    if (message.subtype !== undefined && message.subtype !== 'message_changed') return;
    memory.rememberFirstLine(message.ref.ts, message.text);
  }

  /**
   * Acknowledge a click, and hand it on when Discord took the acknowledgement. The token of the
   * click is read here and nowhere else.
   */
  function acknowledge(action: InboundAction, interaction: ClickCredentials): void {
    const acknowledged = async (): Promise<void> => {
      const result = await rest.answerInteraction(interaction.id, interaction.token(), {
        kind: 'acknowledge',
      });
      if (stopped()) return;
      if (result.ok) {
        handOn(action);
        return;
      }
      say(
        'warn',
        'discord: a click could not be acknowledged and is not handed on: the button has to be pressed again',
        { failure: summaryOf(result.failure) },
      );
    };
    track(acknowledged());
  }

  /** This is what a channel is from now on: learn it, and take in again what waited to know. */
  function teach(taughtId: string, standing: ChannelStanding): void {
    memory.learn(taughtId, standing);
    const lookup = lookups.get(taughtId);
    if (lookup === undefined) return;
    for (const dispatch of lookup.waiting.splice(0)) take(dispatch);
  }

  /**
   * What a channel object of Discord says the channel `asked` is, learned on the way. Undefined,
   * and nothing learned, when the object cannot be read as that channel.
   */
  function learnFrom(channel: unknown, asked: string): ChannelStanding | undefined {
    const outcome = readChannel(channel, known);
    if (outcome.kind !== 'channel' || outcome.channelId !== asked) return undefined;
    teach(asked, outcome.standing);
    return outcome.standing;
  }

  /** Look a channel up, once, for the dispatches that wait to know what it is. */
  async function lookUp(asked: string): Promise<void> {
    const result = await rest.channel(asked);
    const lookup = lookups.get(asked);
    lookups.delete(asked);
    if (stopped() || lookup === undefined) return;
    const standing = result.ok ? learnFrom(result.value, asked) : undefined;
    if (standing !== undefined) {
      for (const dispatch of lookup.waiting.splice(0)) take(dispatch);
      // What waited for a channel elsewhere came to nothing anyway: nothing of this machine was dropped.
      if (lookup.dropped === 0 || standing !== 'thread') return;
      say(
        'warn',
        'discord: more events waited for a thread than the adapter holds; the rest is dropped, and what was written there has to be written again',
        { dropped: lookup.dropped },
      );
      return;
    }
    // The gateway may have said what the channel is meanwhile: then nothing waits any more.
    const dropped = lookup.waiting.length + lookup.dropped;
    if (dropped === 0) return;
    say(
      'warn',
      'discord: a channel could not be looked up; the events that waited for it are dropped, and what was written in a thread of this machine has to be written again',
      {
        dropped,
        failure: result.ok ? 'the answer cannot be read as the channel' : summaryOf(result.failure),
      },
    );
  }

  /**
   * Begin the lookup of a channel, and when it has ended the lookup of the channel that waited
   * its turn the longest. Nothing is begun once the adapter was stopped.
   */
  function begin(asked: string): void {
    lookingUp += 1;
    const ended = (): void => {
      lookingUp -= 1;
      const next = stopped() ? undefined : inLine.shift();
      if (next !== undefined) begin(next);
    };
    track(lookUp(asked).then(ended, ended));
  }

  /**
   * Let a dispatch wait until its channel is known, behind those that wait for the same channel.
   * A channel nothing waits for yet is looked up: at once, or in its turn when
   * `LOOKUPS_AT_A_TIME` lookups are under way.
   */
  function wait(asked: string, dispatch: GatewayDispatch): void {
    let lookup = lookups.get(asked);
    if (lookup === undefined) {
      lookup = { waiting: [], dropped: 0 };
      lookups.set(asked, lookup);
      if (lookingUp < LOOKUPS_AT_A_TIME) begin(asked);
      else inLine.push(asked);
    }
    if (lookup.waiting.length < WAITING_PER_LOOKUP) lookup.waiting.push(dispatch);
    else lookup.dropped += 1;
  }

  /**
   * Do what one dispatch comes to: for one that arrives, and again for one that waited for its
   * channel. Nothing comes of a dispatch once the adapter was stopped, whoever hands it in.
   */
  function take(dispatch: GatewayDispatch): void {
    if (stopped()) return;
    for (const outcome of readDispatch(dispatch.t, dispatch.d, known)) {
      switch (outcome.kind) {
        case 'message':
          noteFirstLine(outcome.message);
          handOn(outcome.message);
          break;
        case 'click':
          acknowledge(outcome.action, outcome.interaction);
          break;
        case 'remember':
          memory.rememberAuthor(outcome.ref, outcome.userId);
          break;
        case 'lookup':
          wait(outcome.channelId, dispatch);
          break;
        case 'channel':
          teach(outcome.channelId, outcome.standing);
          break;
        case 'forget':
          memory.forget(outcome.channelId);
          break;
        case 'bot_role':
          memory.setBotRole(outcome.roleId);
          break;
        case 'other_bot_role':
          memory.learnOtherBotRole(outcome.roleId, outcome.is);
          break;
        case 'nothing':
          // Only an event of the table of `discord-text.ts` comes to one of these reasons: its name
          // is one of the names of that table, and no text of Discord's.
          if (LOGGED.has(outcome.reason)) {
            say('warn', 'discord: an event is not acted on', {
              t: dispatch.t,
              reason: outcome.reason,
              ...(outcome.field === undefined ? {} : { field: outcome.field }),
            });
          }
          break;
      }
    }
  }

  // --------------------------------------------------------------------------- what goes out

  /** Throws unless the channel object of an answer says that `asked` is a thread below the machine channel. */
  function refuseUnlessBelow(route: string, channel: DiscordChannel, asked: string): void {
    const standing = learnFrom(channel, asked);
    if (standing === 'thread') return;
    if (standing !== undefined) throw new ChatError('gone', NOT_BELOW);
    throw new ChatError('unavailable', `${route}: the answer cannot be read as the thread`);
  }

  /**
   * Whether a call for the channel `target` still has to find out what that channel is: false
   * for the machine channel and for a thread that is learned. Throws for a channel that was
   * learned to hang elsewhere, and while no channel can be read yet.
   */
  function isUnlearned(target: string): boolean {
    if (target === channelId) return false;
    const standing = memory.standingOf(target);
    if (standing === 'thread') return false;
    if (standing !== undefined) throw new ChatError('gone', NOT_BELOW);
    if (!identified) throw new ChatError('unavailable', NOT_STARTED);
    return true;
  }

  /**
   * Look the channel `thread` up for a call, once, and learn what it is. Throws unless it is a
   * thread below the machine channel: with what the lookup failed with, or as `gone` for a
   * channel that hangs elsewhere or is no thread.
   */
  async function lookUpForCall(thread: string): Promise<void> {
    const found = await rest.channel(thread);
    if (!found.ok) throw chatErrorOf(found.failure);
    refuseUnlessBelow(ROUTE.channel, found.value, thread);
  }

  /**
   * Make sure that an edit or a reaction can go where its request says. The machine channel and
   * a thread that is learned need nothing. A thread that is not learned is looked up: one
   * request.
   */
  async function find(target: string): Promise<void> {
    if (isUnlearned(target)) await lookUpForCall(target);
  }

  /**
   * Make sure that a post can go where its request says. The machine channel and a thread that
   * is learned need nothing. A thread that is not learned is started from the message of its id,
   * once more under the word for a task when Discord refuses its name, and looked up when
   * Discord says that it was started before: three requests at the most.
   */
  async function reach(thread: string | undefined): Promise<void> {
    if (thread === undefined || !isUnlearned(thread)) return;
    const start = (name: string): Promise<RestResult<DiscordChannel>> =>
      rest.startThread(channelId, thread, { name, autoArchiveMinutes: LONGEST_AUTO_ARCHIVE_MINUTES });
    const name = memory.threadNameFor(thread);
    let begun = await start(name);
    // A name Discord does not take gives way to the word for a task, once.
    if (!begun.ok && name !== UNNAMED_THREAD && nameWasRefused(begun.failure)) {
      begun = await start(UNNAMED_THREAD);
    }
    if (begun.ok) {
      refuseUnlessBelow(ROUTE.startThread, begun.value, thread);
      return;
    }
    if (!wasRefusedWith(begun.failure, THREAD_ALREADY_STARTED)) throw chatErrorOf(begun.failure);
    await lookUpForCall(thread);
  }

  /** The name of the message Discord answered a post with, which has to stand where the post went. */
  function placeOf(
    target: { channelId: string; threadId?: string },
    message: { id: string; channel_id: string },
  ): MessageRef {
    const named =
      message.channel_id === target.channelId
        ? nameMessage(channelId, { messageId: message.id, threadId: target.threadId })
        : undefined;
    if (named === undefined) {
      throw new ChatError(
        'unavailable',
        `${ROUTE.createMessage}: the answer names no message of the channel`,
      );
    }
    return named.ref;
  }

  /** What a request came to, or the `ChatError` its failure means. */
  function answerOf<T>(result: RestResult<T>): T {
    if (!result.ok) throw chatErrorOf(result.failure);
    return result.value;
  }

  const chat: ChatPort = {
    async post(to, message) {
      const request = postRequest(sender, to, message, { silent });
      if (!request.ok) throw new ChatError('rejected', request.reason);
      await reach(request.threadId);
      return placeOf(request, answerOf(await rest.createMessage(request.channelId, request.body)));
    },

    async update(ref, message) {
      const request = updateRequest(sender, ref, message);
      if (!request.ok) throw new ChatError('rejected', request.reason);
      const { channelId: target, messageId, body } = request;
      await find(target);
      const edited = await rest.editMessage(target, messageId, body);
      if (edited.ok) return;
      // Only a thread is opened again: the machine channel is never changed.
      if (target === channelId || !wasRefusedWith(edited.failure, THREAD_IS_ARCHIVED)) {
        throw chatErrorOf(edited.failure);
      }
      answerOf(await rest.modifyThread(target, { archived: false }));
      answerOf(await rest.editMessage(target, messageId, body));
    },

    async react(ref, emoji) {
      const request = reactRequest(sender, ref, emoji);
      if (!request.ok) throw new ChatError('rejected', request.reason);
      await find(request.channelId);
      answerOf(await rest.addReaction(request.channelId, request.messageId, request.emoji));
    },

    async upload(to, file) {
      const request = uploadRequest(sender, to, file, { silent });
      if (!request.ok) throw new ChatError('rejected', request.reason);
      await reach(request.threadId);
      answerOf(await rest.createMessage(request.channelId, request.body, { file: request.file }));
    },
  };

  // --------------------------------------------------------------------------- starting and stopping

  /** Throws once `stop()` was called, so a start that is still under way opens nothing after it. */
  function refuseWhenStopped(): void {
    if (stopped()) throw new Error(STOPPED);
  }

  /** Wait before the next attempt. Rejects at once when `stop()` gives the wait up. */
  function pause(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const cancel = clock.after(ms, () => {
        giveUpWait = undefined;
        resolve();
      });
      giveUpWait = () => {
        giveUpWait = undefined;
        cancel();
        reject(new Error(STOPPED));
      };
    });
  }

  /**
   * Ask Discord one thing until it answers: with what it sent, or with a failure that asking
   * again would not change. One request for each attempt. While the question gets no answer and
   * is asked again, the adapter says that Discord cannot be reached, and that it is connecting
   * once the question is over. Once the adapter was stopped nothing is asked and no wait is begun.
   */
  async function ask<T>(question: () => Promise<RestResult<T>>): Promise<RestResult<T>> {
    for (let failures = 1; ; failures += 1) {
      refuseWhenStopped();
      const asked = question();
      track(asked);
      const result = await asked;
      const means = result.ok ? undefined : chatErrorCodeOf(result.failure);
      if (result.ok || (means !== 'unavailable' && means !== 'rate_limited')) {
        // The question is not asked again: it is not Discord being out of reach that keeps the
        // start now, which goes on or is over.
        tell({ state: 'connecting' });
        return result;
      }
      const { failure } = result;
      // A stop that came while the question was under way is not followed by a wait.
      refuseWhenStopped();
      say('warn', 'discord: Discord could not be asked; the start goes on trying', {
        failure: summaryOf(failure),
      });
      tell({ state: 'unreachable' });
      const told = failure.kind === 'rate_limited' ? (failure.retryAfterMs ?? 0) : 0;
      await pause(Math.max(reconnectWait(failures, Math.random(), timing), told));
    }
  }

  /**
   * The error `start()` rejects with for a question Discord refused: the sentence of the reason,
   * and behind it in brackets what Discord refused the question with.
   */
  function refusal(failure: RestFailure, reason: StartRefusalReason): StartRefusedError {
    if (tokenWasRefused(failure)) return new StartRefusedError('token_refused');
    if (failure.kind === 'no_token') return new StartRefusedError('no_token');
    return new StartRefusedError(reason, describeFailure(failure));
  }

  /** Ask who the bot is and where it acts, then connect. Resolves with what READY says of the bot. */
  async function connect(): Promise<{ botUserId: string; applicationId: string }> {
    const user = await ask(() => rest.currentUser());
    if (!user.ok) throw refusal(user.failure, 'no_bot');
    if (!isDiscordId(user.value.id)) throw new StartRefusedError('no_bot');

    const application = await ask(() => rest.currentApplication());
    if (!application.ok) throw refusal(application.failure, 'no_application');
    if (!isDiscordId(application.value.id)) throw new StartRefusedError('no_application');
    // Whose bot this is comes before what it may do: the caller refuses one that is not its own.
    options.judgeBot?.({ botUserId: user.value.id, applicationId: application.value.id });
    if (!showsMessageContent(application.value)) throw new StartRefusedError('message_content_off');

    const channel = await ask(() => rest.channel(channelId));
    if (!channel.ok) throw refusal(channel.failure, 'no_machine_channel');
    const { id, type, guild_id: inGuild } = channel.value;
    if (id !== channelId || type !== GUILD_TEXT || inGuild !== guildId) {
      throw new StartRefusedError('no_machine_channel');
    }

    known.botUserId = user.value.id;
    known.applicationId = application.value.id;
    identified = true;
    // Nothing is awaited between this check and the start of the gateway client.
    refuseWhenStopped();
    const ready = await gateway.start();
    // A stop that came with the first READY, before this start could say so, rejects it all the same.
    refuseWhenStopped();
    return ready;
  }

  async function start(): Promise<DiscordIdentity> {
    if (started) throw new Error('the Discord adapter was already started');
    started = true;
    const ready = await connect().catch((error: unknown) => {
      // Whatever a stop() in the middle made the clients fail with, the reason is the stop.
      refuseWhenStopped();
      // The gateway client says what is wrong: what a person does about it stands behind that.
      if (error instanceof GatewayEndedError) throw new Error(endSentence(error), { cause: error });
      throw error;
    });
    if (ready.botUserId !== known.botUserId || ready.applicationId !== known.applicationId) {
      await stop();
      throw new StartRefusedError('other_bot');
    }
    // The session is this bot's: what came with its READY is taken in now, in its order.
    const waited = early ?? [];
    early = undefined;
    for (const dispatch of waited) take(dispatch);
    return { botUserId: known.botUserId, applicationId: known.applicationId, guildId, channelId };
  }

  async function disconnect(): Promise<void> {
    giveUpWait?.();
    await gateway.stop();
    // Nothing new is under way once the adapter is stopped: these end at their deadlines at the latest.
    await Promise.all(underWay);
  }

  function stop(): Promise<void> {
    if (!started) return Promise.resolve();
    halted = true;
    stopping ??= disconnect();
    return stopping;
  }

  return { chat, start, stop };
}
