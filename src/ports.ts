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
  /** The chat service asked the caller to slow down; `retryAfterMs` says for how long. */
  | 'rate_limited'
  /** The service refused this message (too long, malformed). Retrying the same message cannot work. */
  | 'rejected'
  /** The service could not be reached or failed; the same call may succeed later. */
  | 'unavailable';

export class ChatError extends Error {
  readonly code: ChatErrorCode;
  readonly retryAfterMs: number | undefined;

  constructor(code: ChatErrorCode, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ChatError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export type PostTarget = { channel: string; threadTs?: string };

/** Outbound chat operations. Each call is one request; pacing and retries belong to `core/outbox.ts`. */
export interface ChatPort {
  post(to: PostTarget, message: Outgoing): Promise<MessageRef>;
  update(ref: MessageRef, message: Outgoing): Promise<void>;
  react(ref: MessageRef, emoji: string): Promise<void>;
  upload(to: PostTarget, file: { name: string; content: string; title?: string }): Promise<void>;
}

// ----------------------------------------------------------------------------- agents

export type SessionSpec = {
  sessionId: string;
  agent: AgentKind;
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
   * `signal` fires when the turn is interrupted; the driver then ignores the result.
   */
  decide(request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision>;
}

export interface AgentSession {
  /** Single consumer. Ends after `close()`. */
  readonly events: AsyncIterable<AgentEvent>;
  /**
   * Send text from the owner. While a turn runs the text joins that turn.
   * @param id Identifies this message so a later interrupt can drop it while it is still queued.
   */
  send(text: string, id: string): Promise<void>;
  /** Apply a mode change and say when it takes effect. */
  setMode(mode: Mode): Promise<'now' | 'next_turn'>;
  /** Stop the current turn and drop queued input. The session stays open. */
  interrupt(): Promise<void>;
  /** End the agent process. The session can be resumed later from its agent session id. */
  close(): Promise<void>;
  /** Process groups this session started, for cleanup after a stop or a crash. */
  processGroups(): number[];
}

export interface AgentDriver {
  readonly agent: AgentKind;
  /** Start a new session or resume one. The agent process may start lazily on the first `send`. */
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
