/**
 * Shared vocabulary of the bridge. Pure data: no I/O, no SDK types.
 */

export type AgentKind = 'claude' | 'codex';

/**
 * How edits and command execution are decided for one session.
 * Reading and searching inside the working directory is automatic in both modes.
 */
export type Mode = 'ask' | 'auto';

export type SessionPhase =
  /** Accepted, waiting for a free slot. */
  | 'queued'
  /** The agent process is being started or resumed. */
  | 'starting'
  /** A turn is in progress. */
  | 'running'
  /** A turn is paused on a decision from the owner. */
  | 'waiting_approval'
  /** The turn ended; the agent process is still warm. */
  | 'idle'
  /** No agent process; the session can be resumed from its agent session id. */
  | 'dormant'
  /** The session cannot continue (for example its transcript is gone). */
  | 'failed';

export type MessageRef = { channel: string; ts: string };
export type ThreadRef = { channel: string; threadTs: string };

// ----------------------------------------------------------------------------- inbound

/** A chat message, already normalized by the chat adapter. Nothing here is trusted yet. */
export type InboundMessage = {
  kind: 'message';
  /** `(channel, ts)` identifies a message and is the de-duplication key. */
  ref: MessageRef;
  /** Set when the message is a reply inside a thread. */
  threadTs?: string;
  surface: 'dm' | 'channel';
  teamId: string;
  /** Absent for some system messages; authorization fails closed when it is. */
  userId?: string;
  /** Present when a bot or app authored the message. */
  botId?: string;
  subtype?: string;
  /** Prompt text restored from the event, with chat markup decoded. */
  text: string;
  /** User ids mentioned in the message, in order of appearance. */
  mentions: string[];
  hasFiles: boolean;
};

/** A click on a button the bridge posted. */
export type InboundAction = {
  kind: 'action';
  teamId: string;
  userId?: string;
  /** The app the interaction was delivered to. */
  appId: string;
  /** The message that carries the button. */
  on: MessageRef;
  threadTs?: string;
  actionId: string;
  value: string;
};

export type Inbound = InboundMessage | InboundAction;

// ----------------------------------------------------------------------------- outbound

export type Button = {
  actionId: string;
  value: string;
  label: string;
  style?: 'primary' | 'danger';
  /** Ask for confirmation before the click is delivered. */
  confirm?: { title: string; text: string; confirm: string; deny: string };
};

/** A structured message with optional buttons. Rendered with chat blocks, not Markdown. */
export type Card = {
  /** Plain text for notifications and clients that cannot show the card. Required. */
  fallback: string;
  header?: string;
  /**
   * Short lines of chat markup, sent as they are. The renderer has already made text that came from
   * an agent or a file inert; the adapter adds no escaping and never asks the service to parse names.
   */
  lines: string[];
  /**
   * Raw preformatted detail such as a command or a diff. Never truncated by the renderer.
   * The adapter shows it as preformatted rich text, so nothing inside it can act as markup.
   */
  code?: string;
  buttons?: Button[];
};

export type Outgoing =
  /** Standard Markdown produced by an agent. At most `MARKDOWN_LIMIT` characters. */
  { kind: 'markdown'; text: string } | { kind: 'card'; card: Card };

/** Longest Markdown text one chat message accepts. Longer answers are split by `core/chunk.ts`. */
export const MARKDOWN_LIMIT = 12_000;

// ----------------------------------------------------------------------------- permissions

/** What an agent wants to do, classified by the driver that received the request. */
export type PermissionKind =
  /** Run a shell command. */
  | 'command'
  /** Create, change or delete files. */
  | 'edit'
  /** Read files outside what the agent may read on its own. */
  | 'read'
  /** Reach a network host. */
  | 'network'
  /** Anything the driver could not classify. Always asked. */
  | 'other';

export type PermissionRequest = {
  /** Unique per request; used to cancel and to bind an approval to what was shown. */
  id: string;
  kind: PermissionKind;
  /** Tool name as the agent reports it, for display and audit. */
  tool: string;
  /** One line for notifications. */
  summary: string;
  /** Full text of what will run or change. Shown to the owner unabridged. */
  detail: string;
  /**
   * Paths the request touches, when known: absolute, and spelled the way the tool will open them.
   * For a command, any attached path outside the working directory removes its automatic approval.
   */
  paths?: string[];
  command?: string;
  /** The directory a command runs in, when the driver knows it. Defaults to the session's working directory. */
  cwd?: string;
  /** A bare host name, lower or mixed case, without scheme, port or path. */
  host?: string;
  /**
   * True when approving lets the action leave the agent's sandbox boundary
   * (an unsandboxed command, or any request the agent escalated). Never auto-approved.
   */
  escalation: boolean;
};

export type PermissionDecision =
  | { allow: true }
  /** `message` is shown to the agent as the reason. */
  | { allow: false; message: string };

/** What the working directory boundary of a session looks like. */
export type Fence = {
  /**
   * Absolute working directory. Whoever starts a session canonicalises it (symbolic links resolved)
   * and checks it against the home directory and the protected paths before use.
   */
  cwd: string;
  /** Extra directories commands may write to, such as package caches. */
  allowWrite: string[];
  /** Hosts commands may reach without asking. */
  allowedDomains: string[];
  /** Paths no agent may read or write, in any mode. Plain absolute paths: no wildcards. */
  protectedPaths: string[];
  /**
   * File names that hold secrets wherever they appear, such as `.env`. Matched case-insensitively.
   * Only a trailing `*` is a wildcard; `.env.*` also matches `.env` itself.
   */
  secretNames: string[];
};

// ----------------------------------------------------------------------------- agent events

export type TurnOutcome =
  | 'completed'
  /** Stopped by the owner or by a shutdown. */
  | 'interrupted'
  /** Stopped by a limit of the bridge or the agent (turns, time, tokens). */
  | 'limit'
  | 'failed';

export type ErrorClass = 'credentials' | 'throttled' | 'network' | 'limit' | 'interrupted' | 'unknown';

/** What a driver reports. Plain data, so traces can be recorded and replayed in tests. */
export type AgentEvent =
  | { type: 'session'; agentSessionId: string; model: string }
  | { type: 'turn_start' }
  /** One complete block of assistant text. */
  | { type: 'text'; text: string }
  /** A tool call starting or ending, for the activity display. */
  | { type: 'step'; id: string; phase: 'start' | 'end'; label: string; ok?: boolean }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: 'turn_end'; outcome: TurnOutcome; error?: { class: ErrorClass; message: string } }
  /** The agent process died or the protocol broke. */
  | { type: 'fatal'; message: string; resumable: boolean };

// ----------------------------------------------------------------------------- records

export type SessionRecord = {
  id: string;
  thread: ThreadRef;
  agent: AgentKind;
  /** Project alias the session was started in, when one was used. */
  project?: string;
  cwd: string;
  mode: Mode;
  phase: SessionPhase;
  /** The agent's own session or thread id, known after the first turn starts. */
  agentSessionId?: string;
  /** First line of the first prompt, for lists and buttons. */
  title: string;
  /** Message with the session header and controls. */
  controlTs?: string;
  createdAt: number;
  activeAt: number;
  /** Process groups started for this session that the bridge must clean up. Integers of at least 2. */
  processGroups: number[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'superseded' | 'expired';

export type ApprovalRecord = {
  /** Random and unguessable; the only thing a button carries. */
  id: string;
  sessionId: string;
  requestId: string;
  /** Hash of the request detail the owner was shown. */
  detailHash: string;
  summary: string;
  /** The message with the buttons, once posted. */
  message?: MessageRef;
  state: ApprovalState;
  createdAt: number;
  resolvedAt?: number;
};
