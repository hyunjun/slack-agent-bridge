/**
 * Shared vocabulary of the bridge. Pure data: no I/O, no SDK types.
 *
 * How much of it fits into one chat message, and how its text is written, is said by a chat
 * profile (`profile.ts`). `MARKDOWN_LIMIT` and `CARD_LIMITS` are the two sizes of Slack's under
 * the names they had before there was one.
 */

import { slackProfile } from './profile.ts';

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
  /**
   * When the message was sent, in milliseconds since the epoch. The adapter of a chat service
   * whose message id is not a time sets it on every new message; an edit or a deletion is not
   * asked for it. Where it is absent, the timestamp of the message (`ref.ts`) is read as that
   * time, in seconds since the epoch, if the chat profile says that the id of a message is a
   * time (`ChatProfile.messageIdIsTime`); under any other chat profile a new message without it
   * names no time. What is there and is no finite number names no time. Only the rule about
   * late messages reads it (`LATE_MS` in `bridge.ts`); it is neither stored nor handed on.
   */
  sentAt?: number;
  surface: 'dm' | 'channel';
  teamId: string;
  /**
   * Absent for some system messages; authorization fails closed when it is. It is absent as
   * well from a deletion whose chat service does not say who wrote the message, where the
   * adapter does not remember that itself (`ChatProfile.deletionNamesAuthor`): such a deletion
   * can take back the message of its id that still waits, and nothing else (`bridge.ts`, "A
   * deletion that names no user").
   */
  userId?: string;
  /**
   * Present when a bot or app authored the message: its bot id or, when the event names only an
   * app, its app id. Either way the message was not typed by a person. When the event marks an
   * author of that kind in a way that cannot be read, the adapter still sets this, to a mark that
   * is no id.
   */
  botId?: string;
  /** The kind of event when it is not a plain new message. A mark that is no subtype when it cannot be read. */
  subtype?: string;
  /** Prompt text restored from the event, with chat markup decoded. */
  text: string;
  /**
   * User ids mentioned in the message, in order of appearance. A mention that names nobody
   * readable, or a part of the message that may hold one and cannot be read, stands in the list
   * as a mark that is no user id, so that it still counts as somebody else being addressed.
   * The first of them is whom the message addresses (`router.ts`), so the adapter of a chat
   * service on which some mentions address nobody leaves those out.
   */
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
  /**
   * When the click happened, as the chat service stamps it. With the message and the action it
   * tells one click from the next; absent when the service did not say.
   */
  actionTs?: string;
};

export type Inbound = InboundMessage | InboundAction;

/** A message on its way to an agent: one of the owner, or the one the continue button makes. */
export type OwnerMessage = {
  /** Unique within its session: the chat timestamp of the message, or a generated id. */
  id: string;
  text: string;
  /**
   * Only on the message a session began with: the choices that message made besides its text
   * (agent, project, mode), written in one fixed form by the bridge. The project is the one the
   * owner chose with a button where the message named none. It lets the bridge tell an edit that
   * changes what was asked for from one that changes nothing, and it is how the session knows
   * the message it began with when that message is taken back (any value that is not undefined
   * marks it). Never shown, never sent to an agent.
   */
  directives?: string;
  /**
   * Only on the message the bridge makes for the continue button, and then `true`: its text is
   * the bridge's and carries nothing the owner asked for. It goes on with a conversation and
   * means nothing without one, so it waits only in a record that knows an agent session id and
   * is dropped where that conversation is forgotten or lost. It is not a message of the owner:
   * no number that tells the owner of messages (kept, not carried out, taken back, possibly
   * unread) counts it. Never shown.
   */
  continuation?: true;
};

// ----------------------------------------------------------------------------- outbound

export type Button = {
  /** Says what the button does. Unique within one card. */
  actionId: string;
  /** An approval id, a session id or the id of a task that waits for its project, never text to act on. */
  value: string;
  label: string;
  style?: 'primary' | 'danger';
  /** Ask for confirmation before the click is delivered. */
  confirm?: { title: string; text: string; confirm: string; deny: string };
};

/**
 * A structured message with optional buttons. The adapter lays it out with what its chat service
 * has for that, not as Markdown. What a card may hold is said by the chat profile
 * (`ChatLimits.card`).
 */
export type Card = {
  /**
   * What notifications and clients that cannot show the card display. Required. Chat markup that
   * the renderer has already made inert as the chat profile writes it (`ChatProfile.card`), sent
   * as it is: text from an agent, a file or a typed message must not reach it in any other way.
   */
  fallback: string;
  /** Plain text. The adapter escapes it and shows it in bold. */
  header?: string;
  /**
   * Short lines of chat markup, sent as they are. The renderer has already made text that came from
   * an agent or a file inert; the adapter adds no escaping and never asks the service to parse names.
   */
  lines: string[];
  /**
   * Raw preformatted detail such as a command or a diff. The renderer never cuts it silently:
   * where it shows only a part, the code says so. The adapter shows it preformatted, so nothing
   * inside it can act as markup; where the chat service ends preformatted text at a run of three
   * backticks (`ChatLimits.fenceInCode` is false), the renderer lets no such run reach it.
   */
  code?: string;
  buttons?: Button[];
};

export type Outgoing =
  /**
   * Standard Markdown, at most as long as the chat profile says (`ChatLimits.markdownLength`).
   * The chat service acts on what it finds in it (mentions, channel-wide notifications, links
   * with hidden targets), so whoever builds the message has passed text written by an agent
   * through the neutraliser of the chat profile first (`ChatProfile.neutralize`) and added a
   * mention of the owner, if any, afterwards, with a blank line between the two (`present.ts`
   * says why). The adapter sends it as it is, except that it replaces what is not well-formed
   * Unicode (half of a surrogate pair on its own).
   */
  { kind: 'markdown'; text: string } | { kind: 'card'; card: Card };

/**
 * Longest Markdown text one Slack message accepts: `limits.markdownLength` of Slack's chat
 * profile. Longer answers are split by `core/chunk.ts`.
 */
export const MARKDOWN_LIMIT = slackProfile.limits.markdownLength;

/**
 * What fits into one card on Slack: `limits.card` of Slack's chat profile, and the same object.
 * `CardLimits` (`profile.ts`) says what each size counts. A card inside these limits fits into
 * one Slack message however the adapter lays it out.
 */
export const CARD_LIMITS = slackProfile.limits.card;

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
  /**
   * The driver's own name for the request, for display and audit. Unique only among the open
   * requests of one agent process; the bridge never uses it as a key.
   */
  id: string;
  kind: PermissionKind;
  /** Tool name as the agent reports it, for display and audit. */
  tool: string;
  /** One line for notifications. */
  summary: string;
  /**
   * Full text of what will run or change: everything the owner has to see to decide (for a
   * command the command itself and how it is run, for an edit the paths and the change). Shown
   * to the owner unabridged.
   */
  detail: string;
  /**
   * Paths the request touches, when known: absolute, and spelled the way the tool will open them.
   * For a command, any attached path outside the working directory removes its automatic approval.
   */
  paths?: string[];
  command?: string;
  /**
   * The directory a command runs in, when the driver knows it: absolute, and spelled the way the
   * session's working directory is (symbolic links resolved). Defaults to the session's working
   * directory.
   */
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
   * and checks it against the home directory and the protected paths before use. The spelling
   * counts: a driver may end a session whose process does not start in exactly this directory.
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

/** Why a turn did not complete. The first three after `credentials` may pass when tried again. */
export type ErrorClass =
  /** The model service refused the credentials or the model. A person has to repair the machine. */
  | 'credentials'
  /** The model service asked for fewer requests. */
  | 'throttled'
  /** The model service failed on its own side. */
  | 'server'
  /** The model service could not be reached. */
  | 'network'
  /** A limit of the agent was reached (turns, budget). */
  | 'limit'
  /** The turn was stopped. */
  | 'interrupted'
  | 'unknown';

/** What a driver reports. Plain data, so traces can be recorded and replayed in tests. */
export type AgentEvent =
  | { type: 'session'; agentSessionId: string; model: string }
  | { type: 'turn_start' }
  /** One complete block of assistant text. */
  | { type: 'text'; text: string }
  /**
   * A tool call starting or ending, for the activity display. `id` names the call while it is
   * open: a start whose id is still open is the same call announced again, and an end belongs to
   * the start with its id. `label` is one short line the driver has already cut to size.
   */
  | { type: 'step'; id: string; phase: 'start' | 'end'; label: string; ok?: boolean }
  /**
   * What the agent used since the previous `usage` event of the turn, or since the turn began.
   * Usually one event just before `turn_end`; a driver that learns it more often reports it more
   * often. `inputTokens` is all input the model processed and `cachedInputTokens` the part of it
   * that was read from a cache. `costUsd` is the agent's own estimate for the same span and is
   * absent when the agent cannot tell (for Claude, the first turn after a resume).
   */
  | {
      type: 'usage';
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      costUsd?: number;
    }
  /**
   * `error` says why a turn did not complete, as far as the driver knows; a driver may name
   * `interrupted` for a turn that was stopped or leave the error out. `more` is true when the
   * agent holds input that no turn has taken up: a turn for it starts by itself, and the session
   * is not idle in between. (Only an interrupt that drops that input first keeps the turn from
   * coming; nothing reports that but the interrupt itself.)
   */
  | {
      type: 'turn_end';
      outcome: TurnOutcome;
      error?: { class: ErrorClass; message: string };
      more?: boolean;
    }
  /**
   * The agent process died, the protocol broke, or the driver ended the process because it must
   * not go on (it started outside what it was opened with). No event follows and the stream
   * ends. When `resumable`, a new session object can continue the conversation: its id is known
   * (the agent announced it, or the session was opened to resume it and the agent did not refuse
   * that).
   */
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
  /** First line of the first prompt, cut short, for lists. */
  title: string;
  /**
   * The messages that wait to be handed to an agent, oldest first: the owner's, accepted and
   * not carried out yet, and in front of them the one the continue button made, where it made
   * one. They are kept so that a restart does not lose what the owner was given a receipt for.
   */
  waiting: OwnerMessage[];
  /** Message with the session header and controls. */
  controlTs?: string;
  /** Message that shows the turn in progress; absent between turns. */
  activityTs?: string;
  /**
   * True from the moment a turn of this session begins until the owner has been told how it
   * ended (with the answer, with the notice of an error, of a stop, or of the agent's death), or
   * the session has come to rest where nothing is said (its thread is gone). Absent otherwise.
   * A record that a run leaves behind with it set had a turn cut that nobody was told about,
   * whatever its phase says: the next run says so.
   */
  turnOpen?: boolean;
  createdAt: number;
  activeAt: number;
  /**
   * Process groups the agent of this session was running when they were last read. Integers of at
   * least 2. After a crash the next start removes what is left of them.
   */
  processGroups: number[];
  /**
   * When `processGroups` was read. A process that started later is not one of them, however its
   * group is numbered: the system gives the numbers of ended groups to new ones.
   */
  processGroupsAt?: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

export type ApprovalState =
  | 'pending'
  /** The owner approved it. */
  | 'approved'
  /** The policy allows it since the owner switched the session to automatic mode. */
  | 'allowed'
  /** The owner denied it, or the policy refused it: when the owner approved, or when it was judged again after a switch to automatic mode. */
  | 'denied'
  /** The owner answered in the thread instead; the answer was passed on as the reason for a denial. */
  | 'superseded'
  /** Nobody decided in time. */
  | 'expired'
  /**
   * The request no longer exists and nobody decided it: the turn was stopped or ended, the agent
   * took the request back, the session ended, the bridge restarted, or the card could not be
   * shown.
   */
  | 'cancelled';

/** What the owner can choose on an approval card. */
export type ApprovalChoice = 'approve' | 'deny' | 'approve_auto';

export type ApprovalRecord = {
  /** Random and unguessable; the only thing a button carries. */
  id: string;
  sessionId: string;
  /** The driver's own name for the request. For the audit trail; never used to find anything. */
  requestId: string;
  /**
   * Digest of everything in the request that decides what will run (`approvalSubject`). An allow
   * is handed to the agent only for a request with the same digest.
   */
  subjectHash: string;
  /** The request's one-line summary, cut short. */
  summary: string;
  /** The buttons the card has. A choice that is not among them does not count. */
  offers: ApprovalChoice[];
  /** The message with the buttons, once posted. */
  message?: MessageRef;
  state: ApprovalState;
  createdAt: number;
  resolvedAt?: number;
  /**
   * The rule of the policy that decided, when the policy decided and not the owner: a denial at
   * a click or after a switch to automatic mode, an allow after such a switch. One short word. A
   * request the policy refuses at once never becomes an approval and has no record.
   */
  rule?: string;
};

/**
 * A task that waits for the owner to choose its project: a direct message that named none, on a
 * machine with several. It is no session yet, and nothing of it has reached an agent.
 */
export type ChoiceRecord = {
  /** Random and unguessable; the only thing a button of the card carries. */
  id: string;
  /** The thread the message starts. A thread holds at most one such record. */
  thread: ThreadRef;
  /**
   * The message as a session will be handed it: the chat timestamp of the message as its id, and
   * the prompt. What it chooses besides the prompt is written down when the task starts.
   */
  message: { id: string; text: string };
  /** The agent the message named. Absent when it named none: the default at the start applies. */
  agent?: AgentKind;
  /** The mode the message named. Absent when it named none: the default at the start applies. */
  mode?: Mode;
  /**
   * The aliases the card offers, in the order of its buttons. A project button names one of them
   * by its place in this list, and a place the list does not have names nothing.
   */
  offered: string[];
  /** The message with the buttons, once the outbox has said where it is. */
  card?: MessageRef;
  createdAt: number;
};
