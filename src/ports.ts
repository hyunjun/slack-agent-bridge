/**
 * Everything outside the core sits behind one of these interfaces and is injected.
 * `src/core/` imports this file and `core/types.ts`, never an SDK.
 */

import type {
  AgentEvent,
  AgentKind,
  ApprovalRecord,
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
   * The service refused this message as it is (too long, malformed). Sending it again cannot
   * work; a shorter or plainer message may.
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
  /** The service could not be reached or failed; the same call may succeed later. */
  | 'unavailable';

export class ChatError extends Error {
  readonly code: ChatErrorCode;
  /** Only with `rate_limited`, and not always then. Zero is possible. */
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
   * driver then ignores the result.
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
   * that stops early loses events. The stream ends after `close()` and after a `fatal` event,
   * once the driver has removed the processes of the session.
   */
  readonly events: AsyncIterable<AgentEvent>;
  /**
   * Send text from the owner.
   *
   * Resolves when the agent process has the message, which is before the agent acts on it.
   * Rejects when the session ends first; the message was then not delivered and the caller still
   * owns it. With no turn running the message starts one. While a turn runs it normally joins
   * that turn; when the turn was already ending, or is one the agent started by itself, the
   * message gets a turn of its own right after it. The bridge does not send while a permission
   * request is open: it answers the request instead. A message sent while `interrupt()` is under
   * way is held back until that is over; in which order it and a message sent just afterwards
   * reach the agent is not defined. A message an interrupt drops before the agent took it up is
   * gone, although its `send` resolved.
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
   * unless the turn had ended by itself just before); with no turn running it resolves at once.
   * The session stays open.
   *
   * A driver does not wait for ever: an agent process that does not end its turn in time is
   * killed, and the session ends with a `fatal` event that is resumable when the agent session
   * id is known. Commands the agent left running in the background are not stopped by an
   * interrupt; `close()` stops them.
   */
  interrupt(): Promise<void>;
  /**
   * End the agent process and everything it started. Resolves when nothing of it is running any
   * more. Can be called at any time and more than once. The conversation can be continued later
   * by a new session object, from the agent session id.
   */
  close(): Promise<void>;
  /**
   * Process groups of the agent process and of the commands it is running, as last observed. A
   * command's group shows up to about a second after the step that started it. The bridge stores
   * them so that the next start can remove what a crash left behind.
   */
  processGroups(): number[];
}

export interface AgentDriver {
  readonly agent: AgentKind;
  /**
   * Start a new session or resume one. The agent process may start lazily on the first `send`,
   * so a session that cannot be resumed may only say so then, with a `fatal` event.
   */
  open(spec: SessionSpec, host: DriverHost): Promise<AgentSession>;
}

// ----------------------------------------------------------------------------- persistence

/** A message that must reach the owner even if the daemon restarts first. */
export type PendingPost = {
  id: string;
  to: PostTarget;
  message: Outgoing;
  createdAt: number;
};

/**
 * Durable state of one machine's bridge. Calls are synchronous and each mutation is on disk
 * before it returns.
 */
export interface Store {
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
   * The group of the bridge itself is never killed. Never rejects.
   * @param startedBefore Epoch milliseconds.
   * @returns The groups it killed that still have processes afterwards. When the processes of
   *   the system cannot be read, nothing is killed and every group is returned.
   */
  killGroups(groups: readonly number[], startedBefore: number): Promise<number[]>;
}

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Run `fn` once after `ms`. Returns a function that cancels it. */
  after(ms: number, fn: () => void): () => void;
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
