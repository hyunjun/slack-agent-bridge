/**
 * Everything outside the core sits behind one of these interfaces and is injected.
 * `src/core/` imports this file and `core/types.ts`, never an SDK.
 */

import type {
  AgentEvent,
  AgentKind,
  ApprovalRecord,
  ChoiceRecord,
  Fence,
  MessageRef,
  Mode,
  Outgoing,
  PermissionDecision,
  PermissionRequest,
  SessionRecord,
  ThreadRef,
} from './core/types.ts';

// ----------------------------------------------------------------------------- chat

export type ChatErrorCode =
  /** The chat service asked the caller to slow down; `retryAfterMs` says for how long, when it said. */
  | 'rate_limited'
  /**
   * The service refused this message as it is (too long, malformed), or the adapter did before
   * it sent anything: a message that does not fit, a file without a name, a place that is not
   * the id of a conversation. Sending it again cannot work; a shorter or plainer message may.
   */
  | 'rejected'
  /**
   * The place the message was meant for is not there: the conversation, the first message of the
   * thread or the message to change does not exist or is closed to this app. Neither sending
   * again nor another wording can work.
   */
  | 'gone'
  /**
   * The service does not accept this app: its token is not valid or it lacks a permission.
   * Nothing can be sent until a person repairs the installation.
   */
  | 'unauthorized'
  /**
   * The service gave no answer (network, timeout), failed on its own side, or answered with
   * something that is no answer of the service at all (the page of a proxy); the same call may
   * succeed later. An error code the service answered with that the adapter does not know is not
   * this: it is `rejected`, because repeating it for ever would help nobody.
   */
  | 'unavailable';

export class ChatError extends Error {
  readonly code: ChatErrorCode;
  /**
   * Only with `rate_limited`, and not always then: a finite number of at least zero, or
   * undefined when the service named no delay. It can be very large.
   */
  readonly retryAfterMs: number | undefined;

  constructor(code: ChatErrorCode, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ChatError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Where a message goes. `channel` is the id of a conversation (a channel, a group or a direct
 * message), never the id of a user: the conversation with the owner is known from the events the
 * owner sent. Without `threadTs` the message starts at the top level of the conversation.
 */
export type PostTarget = { channel: string; threadTs?: string };

/**
 * Outbound chat operations. Each call is one attempt, never repeated by the adapter, and rejects
 * with a `ChatError`; pacing, retries and what to do about each error code belong to
 * `core/outbox.ts`.
 */
export interface ChatPort {
  /** Post a new message. Resolves with where it is, for later updates. */
  post(to: PostTarget, message: Outgoing): Promise<MessageRef>;
  /**
   * Replace a message this app posted. A card that replaces a card removes what the new card
   * lacks, buttons included. What Markdown leaves of a card it replaces was never measured: the
   * bridge replaces a card by a card.
   */
  update(ref: MessageRef, message: Outgoing): Promise<void>;
  /**
   * Add a reaction to a message.
   * @param emoji The name of an emoji such as `eyes`, with or without colons, never the character.
   *   Adding a reaction that is already there succeeds.
   */
  react(ref: MessageRef, emoji: string): Promise<void>;
  /**
   * Share text as a file. Resolves when the file is in the conversation or thread. One attempt
   * is several requests; when a late one fails, the content may be uploaded and not shared, and
   * trying again uploads it again.
   */
  upload(to: PostTarget, file: { name: string; content: string; title?: string }): Promise<void>;
}

// ----------------------------------------------------------------------------- agents

export type SessionSpec = {
  sessionId: string;
  agent: AgentKind;
  /** The mode the session starts in. Later changes go through `AgentSession.setMode`. */
  mode: Mode;
  fence: Fence;
  model: string;
  effort?: string;
  /** Text appended to the agent's own system prompt: chat output rules and project instructions. */
  instructions: string;
  /** Agent session id to continue from; absent for a new session. */
  resume?: string;
  /** The complete environment of the agent process, built by `adapters/env.ts`. */
  env: Record<string, string>;
};

/** The only way a driver reaches back into the bridge. */
export interface DriverHost {
  /**
   * Decide a permission request. May take as long as a person needs.
   *
   * A driver calls this the moment the agent asks, which can be before the bridge has read the
   * events the driver emitted earlier in the turn (`session`, `turn_start`, the start of the
   * step); the bridge must not conclude anything from their absence. Several requests can be
   * open at once.
   *
   * `signal` fires when the request is void: the turn was interrupted, the session was closed,
   * the agent process died, or the agent itself withdrew the request while its turn goes on. The
   * driver then ignores the result. A request can outlive what asked for it: Claude Code keeps
   * the request of a command for a network host open after the command has ended, and one
   * approval of a host holds for every later command of that agent process.
   *
   * Must not reject. A driver treats a rejection as a denial.
   */
  decide(request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision>;
}

/**
 * One agent process and the conversation it holds.
 *
 * Calls on a session that has ended (after `close()`, or after a `fatal` event) never throw
 * synchronously: `send` rejects, `interrupt` and `close` resolve and do nothing, `setMode`
 * resolves and changes nothing (the value it resolves with means nothing then), and
 * `processGroups` lists nothing once the stream of events has ended.
 */
export interface AgentSession {
  /**
   * What the agent does, in order. One consumer, which reads until the stream ends: a consumer
   * that stops early loses events. An event is there to be read as soon as it was emitted: a
   * consumer that keeps reading has seen every event emitted before a `decide` call by the next
   * turn of the event loop. The stream ends after `close()` and after a `fatal` event, once the
   * driver has removed the processes of the session.
   */
  readonly events: AsyncIterable<AgentEvent>;
  /**
   * Send text from the owner.
   *
   * Resolves when the agent process has acknowledged the message, which is before the agent
   * acts on it. Rejects when the session ends before that; the caller then still owns the
   * message (the agent may or may not have read it). With no turn running the message starts
   * one. While a turn runs, the agent takes the message into that turn where one of its tool
   * calls ends; a turn that makes no further call ends without it, and the message gets a turn
   * of its own right after (that turn's `turn_end` says `more`). The bridge does not send while
   * a permission request is open: it answers the request instead. A message sent while
   * `interrupt()` is under way is held back until that is over; in which order it and a message
   * sent just afterwards reach the agent is not defined. A message an interrupt drops before
   * the agent took it up is gone, although its `send` resolved.
   *
   * @param text Must not be blank.
   * @param id Identifies the message. Unique among the messages sent to this session object.
   */
  send(text: string, id: string): Promise<void>;
  /**
   * Apply a mode change and say when it takes effect: `now` for the requests still to come in
   * the running turn, `next_turn` when the agent only takes it up with its next turn.
   */
  setMode(mode: Mode): Promise<'now' | 'next_turn'>;
  /**
   * Stop the running turn and drop input that was sent but not yet taken up. Open permission
   * requests become void. Resolves when the turn has ended (its `turn_end` says `interrupted`,
   * unless the turn had ended by itself just before). With no turn running and nothing sent
   * that waits for one, it resolves at once; input that waits for its turn is dropped first, and
   * a turn that a `turn_end` announced with `more` then never comes. The session stays open.
   *
   * A driver does not wait for ever: an agent process that does not end its turn in time is
   * killed, and the session ends with a `fatal` event that is resumable when the agent session
   * id is known. What a command of the turn left behind on purpose (a process it detached) is
   * not stopped by an interrupt; `close()` stops what the driver saw start.
   */
  interrupt(): Promise<void>;
  /**
   * End the agent process and everything the driver saw it start. Resolves within a bounded
   * time, normally when none of that is running any more; what a driver could not remove it
   * logs. A command that detached a process and ended before the driver looked can leave that
   * process behind. Can be called at any time and more than once; a call made while the session
   * is ending resolves when it has ended. The conversation can be continued later by a new
   * session object, from the agent session id.
   */
  close(): Promise<void>;
  /**
   * Process groups of the agent process and of the commands it is running, and when the driver
   * read them (epoch milliseconds). A command's group shows up to about a second after the step
   * that started it. `readAt` is never later than the reading itself. The bridge stores them so
   * that the next start can remove what a crash left behind: a group is only removed when it
   * has a process that started before `readAt`. While the driver is removing them they are
   * still listed; once the stream of events has ended the list is empty.
   */
  processGroups(): { groups: number[]; readAt: number };
}

export interface AgentDriver {
  readonly agent: AgentKind;
  /**
   * Whether a command the owner approves to run outside the sandbox really leaves it on this
   * machine. Where it cannot (Claude Code on Linux keeps every command inside), such a request is
   * refused instead of being put to the owner with a warning that would not be true.
   */
  readonly unsandboxed: boolean;
  /**
   * Start a new session or resume one. Settles within a bounded time. The agent process may
   * start lazily on the first `send`, so a session that cannot be resumed may only say so then,
   * with a `fatal` event; so may one whose process does not start in its working directory, or
   * cannot be started at all.
   */
  open(spec: SessionSpec, host: DriverHost): Promise<AgentSession>;
}

// ----------------------------------------------------------------------------- persistence

/** Something the outbox sends: a message, or text shared as a file. */
export type Sendable = Outgoing | { kind: 'file'; file: { name: string; content: string; title?: string } };

/** Something that must reach the owner even if the daemon restarts first. */
export type PendingPost = {
  id: string;
  to: PostTarget;
  item: Sendable;
  /** Present when `item` replaces this message instead of being posted as a new one. Only with a message, never with a file. */
  replaces?: MessageRef;
  /**
   * What to send instead when the chat service refuses `item`: for a message, tried in order in
   * its place; for a file, posted in order as messages.
   */
  alternatives?: Outgoing[];
  /** The session it belongs to, when it belongs to one. */
  sessionId?: string;
  /** For logs. The order in which pending posts are sent is the order the store lists them in. */
  createdAt: number;
};

/**
 * Durable state of one machine's bridge. Calls are synchronous. A mutation outside a batch is
 * on disk before it returns; the mutations of a batch are on disk when the outermost batch
 * returns.
 */
export interface Store {
  /**
   * Run `fn` and write every change it makes to the store as one: after a crash either all of
   * them are there or none. Calls can be nested; the write happens when the outermost returns.
   * When `fn` throws, or the write fails, none of the changes is kept and the error is thrown
   * on. A batch nested in another takes back only its own changes when its `fn` throws; if the
   * outer function catches that error, the outer batch goes on and is written. `fn` is not
   * awaited: what an asynchronous function changes after its first await is not part of the batch.
   * @returns What `fn` returned.
   */
  batch<T>(fn: () => T): T;

  /**
   * Record that an inbound message or click was seen. False when it was seen before.
   * @param at Epoch milliseconds on the Clock's timeline, normally `clock.now()`.
   */
  claim(key: string, at: number): boolean;

  getSession(id: string): SessionRecord | undefined;
  findSessionByThread(thread: ThreadRef): SessionRecord | undefined;
  listSessions(): SessionRecord[];
  putSession(record: SessionRecord): void;
  removeSession(id: string): void;

  getApproval(id: string): ApprovalRecord | undefined;
  listApprovals(): ApprovalRecord[];
  putApproval(record: ApprovalRecord): void;
  removeApproval(id: string): void;

  /** A task that waits for its project, by the id of its record. */
  getChoice(id: string): ChoiceRecord | undefined;
  /** The task that waits for its project in a thread: of several, the one that was made last. */
  findChoiceByThread(thread: ThreadRef): ChoiceRecord | undefined;
  /** In the order they were put. */
  listChoices(): ChoiceRecord[];
  putChoice(record: ChoiceRecord): void;
  removeChoice(id: string): void;

  /** In the order they were put. */
  listPendingPosts(): PendingPost[];
  putPendingPost(post: PendingPost): void;
  removePendingPost(id: string): void;

  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

// ----------------------------------------------------------------------------- system

/** The operating system's processes, as far as the bridge touches them directly. */
export interface ProcessPort {
  /**
   * Kill what a crashed run left behind. In each of `groups`, every process is killed when at
   * least one process of the group started before `startedBefore`; a group whose processes all
   * started later is a newer, unrelated group that was given the same number, and is left alone.
   * That holds as exactly as the system tells when a process started, which is to about two
   * seconds. The group of the bridge itself is never killed. Never rejects, and settles within a
   * bounded time also when the system does not answer.
   * @param startedBefore Epoch milliseconds.
   * @returns The groups it killed that still have processes afterwards. When the processes of
   *   the system cannot be read, nothing is killed and every group is returned.
   */
  killGroups(groups: readonly number[], startedBefore: number): Promise<number[]>;
  /**
   * A value that changes whenever the machine is restarted and stays the same in between;
   * undefined when the system does not tell. Process groups recorded under another value cannot
   * be alive.
   */
  bootId(): Promise<string | undefined>;
}

/** Keeps the machine from going to sleep by itself. */
export interface AwakePort {
  /**
   * Keep the machine awake from now on. Holds can overlap.
   * @returns A function that ends this hold; calling it again does nothing.
   */
  hold(): () => void;
}

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Run `fn` once after `ms`. Returns a function that cancels it. */
  after(ms: number, fn: () => void): () => void;
  /**
   * Run `fn` on the next turn of the event loop: after everything that is already waiting to
   * run, promises that are already settled included. Not tied to the time of `now`.
   */
  soon(fn: () => void): void;
}

export interface IdGen {
  /** A new unguessable id. Tests inject a counter. */
  next(prefix: string): string;
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
