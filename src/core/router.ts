/**
 * Routing: which bot handles a message, and as what.
 *
 * There is no hub. Every machine's bot receives the same channel events and applies these rules on
 * its own, so they are deterministic and built so that at most one bot acts on a message:
 *
 * - The addressee of a message is its FIRST mention. A bot mentioned later is not addressed.
 * - A thread belongs to at most one bot: the one whose session started from the thread's first
 *   message, or whose task waits there, not started yet, for the owner to choose its project.
 * - In a channel a bot acts only when it is the addressee, or when nobody is addressed inside a
 *   thread it owns. A direct message reaches one bot only, so it needs no addressee.
 *
 * A `!command` is never handed to an agent. It is recognised at the start of the text and also
 * behind what may stand in front of it: mentions (`<@bot> <@other> !stop`), the comma or colon
 * people put after a name (`<@bot>, !stop`) and, in a new task, directives (`claude: !stop`).
 * What a directive is, `directives.ts` decides: a keyword glued to other text (`auto:complete`) is
 * none, so such a message is an ordinary prompt and selects no agent and no mode. A command glued
 * to a keyword (`auto:!stop`) is still that command: the keyword selects nothing, and the message
 * does not start a task whose prompt is `auto:!stop`.
 *
 * The message must already have passed `authorize`. Routing reads nothing but the message and
 * the context, and performs no I/O.
 */

import type { Command, Task, UnknownCommand } from './directives.ts';
import { parseCommand, parseTask, resolveAlias, skipDirectiveWords } from './directives.ts';
import type { InboundMessage, ThreadRef } from './types.ts';

/** What one bot knows when it routes a message. */
export type RouterContext = {
  /** This bot's own user id. While it is empty the bot handles nothing. */
  selfUserId: string;
  /**
   * Whether the thread is this machine's: a session of this machine lives in it, or a task of
   * this machine waits there for the owner to choose its project. A reply in such a thread is
   * routed the same way in both cases; what it leads to where no session lives yet is for the
   * bridge to say.
   */
  ownsThread(thread: ThreadRef): boolean;
  /**
   * The project alias this machine bound the channel to, if any. A binding that names none of
   * `aliases` (its project was removed from the configuration) counts as no binding.
   */
  boundProject(channel: string): string | undefined;
  /** Every configured project alias. Directives and bindings are resolved against this list. */
  aliases: readonly string[];
};

/** A one-line reply that explains why nothing was started. */
export type Notice =
  /** Addressed inside a channel thread that is not this machine's. */
  | 'foreign_thread'
  /** A reply inside a direct-message thread that is not this machine's: it holds no session and no task that waits. */
  | 'no_session'
  /** A channel task that names no project, in a channel this machine has no binding for. */
  | 'needs_binding'
  /** The message holds files and no text; files are not read yet. */
  | 'attachments_unsupported'
  /** `[x]` reads as a project alias but is not one; `detail` is x. */
  | 'unknown_project';

/**
 * What this bot does with a message. Every kind except `ignore` means this bot acts.
 *
 * - `ignore.reason` is for logs: `not_addressed`, `addressed_to_other` or `unconfigured`.
 * - `thread` is where the answer goes. For a top-level message it is the thread that message starts.
 * - `new_task.task` never carries `unknownProject` (that case is a notice). In a channel its `project`
 *   is always set, to one of `ctx.aliases`: the explicit directive, or else the channel's binding.
 *   In a direct message it is set only when the owner named a project.
 * - `new_task.task.prompt` and `follow_up.text` are never blank and never a `!command`. A message
 *   that leaves nothing to do (only a mention, only directives) comes back as the `help` command,
 *   or as the `attachments_unsupported` notice when it held files.
 * - `follow_up.text` is the message as typed, minus one leading mention of this bot (and a comma or
 *   colon directly after it). Directives in it are not interpreted.
 * - `attachmentsIgnored` says the message also held files that were dropped, so the owner can be told.
 */
export type Intent =
  | { kind: 'ignore'; reason: string }
  | { kind: 'new_task'; thread: ThreadRef; task: Task; attachmentsIgnored: boolean }
  | { kind: 'follow_up'; thread: ThreadRef; text: string; attachmentsIgnored: boolean }
  | { kind: 'command'; scope: 'thread' | 'top'; thread: ThreadRef; command: Command | UnknownCommand }
  | { kind: 'notice'; thread: ThreadRef; notice: Notice; detail?: string };

type Addressee = 'self' | 'other' | 'nobody';

/** A mention token at the start of the text: `<@USERID>`, or the labelled form `<@USERID|name>`. */
const LEADING_MENTION = /^<@([^<>|\s]+)(?:\|[^<>]*)?>/u;

/**
 * The comma or colon people put after a name ("@bot, do it"), ASCII or full-width. It belongs to
 * the mention only when whitespace or the end of the text follows, so `<@bot>:smile:` keeps its emoji.
 */
const ADDRESS_MARK = /^[,:\uFF0C\uFF1A](?=\s|$)/u;

/** Whitespace and invisible format characters (such as a pasted zero-width space) at the start of a text. */
const LEADING_INVISIBLE = /^[\s\p{Cf}]+/u;

/**
 * Decide what this bot does with an authorized message.
 *
 * Guarantees:
 * - Deterministic and total: the same message and context always give the same intent, and no
 *   well-typed message throws.
 * - A direct message at top level is a command when it starts with `!`, otherwise a new task.
 * - A thread reply is handled as a command or a follow-up only in a thread this bot owns, and only
 *   when nobody or this bot is addressed. Addressed in a thread it does not own, the bot answers
 *   with a notice; a direct-message thread without a session gets that notice even with no mention.
 * - A top-level channel message is handled only when this bot is the addressee, commands included.
 *   A new task there needs a project: named in the message, or bound to the channel.
 * - A `!command` is never returned as a task or a follow-up: neither a prompt nor a follow-up text
 *   starts with `!` (or `！`), also not behind leading mentions. In a new task a command behind
 *   directives is returned as that command and the directives are dropped; so is a command glued
 *   to a keyword or alias with a colon (`auto:!stop`), which is no directive and selects nothing.
 * - When two bots that own disjoint threads route the same channel message, at most one of them
 *   returns something other than `ignore`.
 */
export function route(message: InboundMessage, ctx: RouterContext): Intent {
  if (typeof ctx.selfUserId !== 'string' || ctx.selfUserId === '') return ignore('unconfigured');
  const addressee = addresseeOf(message, ctx.selfUserId);
  const text = stripLeadingMention(message.text, ctx.selfUserId);
  const parent = parentOf(message);
  if (parent !== undefined) return routeReply(message, ctx, parent, addressee, text);
  return routeTopLevel(message, ctx, addressee, text);
}

function routeReply(
  message: InboundMessage,
  ctx: RouterContext,
  thread: ThreadRef,
  addressee: Addressee,
  text: string,
): Intent {
  const direct = message.surface === 'dm';
  if (ctx.ownsThread(thread) === true) {
    return addressee === 'other' ? ignore('addressed_to_other') : routeOwnThread(message, thread, text);
  }
  if (addressee === 'self') return notice(thread, direct ? 'no_session' : 'foreign_thread');
  if (addressee === 'nobody' && direct) return notice(thread, 'no_session');
  return ignore(addressee === 'other' ? 'addressed_to_other' : 'not_addressed');
}

function routeOwnThread(message: InboundMessage, thread: ThreadRef, text: string): Intent {
  const command = commandIn(text);
  if (command !== undefined) return { kind: 'command', scope: 'thread', thread, command };
  if (text.trim() === '') return nothingToDo(message, 'thread', thread);
  return { kind: 'follow_up', thread, text, attachmentsIgnored: message.hasFiles };
}

function routeTopLevel(
  message: InboundMessage,
  ctx: RouterContext,
  addressee: Addressee,
  text: string,
): Intent {
  const direct = message.surface === 'dm';
  if (!direct && addressee !== 'self') {
    return ignore(addressee === 'other' ? 'addressed_to_other' : 'not_addressed');
  }
  const thread: ThreadRef = { channel: message.ref.channel, threadTs: message.ref.ts };
  const task = parseTask(text, { aliases: ctx.aliases });
  // A command wins over everything a task could be, also when directives stand in front of it:
  // "auto: !stop" must stop, not start a task whose prompt is "!stop". The same goes for a
  // keyword that is no directive because the command is glued to it: "auto:!stop".
  const command =
    commandIn(text) ??
    commandIn(task.prompt) ??
    commandIn(skipDirectiveWords(task.prompt, { aliases: ctx.aliases }));
  if (command !== undefined) return { kind: 'command', scope: 'top', thread, command };
  if (task.unknownProject !== undefined) return notice(thread, 'unknown_project', task.unknownProject);
  if (task.prompt === '') return nothingToDo(message, 'top', thread);
  if (direct) return { kind: 'new_task', thread, task, attachmentsIgnored: message.hasFiles };
  return routeChannelTask(message, ctx, thread, task);
}

/** A channel has no default directory: the task runs where it says, or where the channel is bound. */
function routeChannelTask(
  message: InboundMessage,
  ctx: RouterContext,
  thread: ThreadRef,
  task: Task,
): Intent {
  const project = task.project ?? boundProjectOf(ctx, thread.channel);
  if (project === undefined) return notice(thread, 'needs_binding');
  return { kind: 'new_task', thread, task: { ...task, project }, attachmentsIgnored: message.hasFiles };
}

/**
 * The channel's binding, in the configured spelling of its alias. A binding that names no
 * configured project is no binding: the task must not start somewhere the configuration no longer knows.
 */
function boundProjectOf(ctx: RouterContext, channel: string): string | undefined {
  const bound = ctx.boundProject(channel);
  return typeof bound === 'string' ? resolveAlias(bound, ctx.aliases) : undefined;
}

/** The thread a reply belongs to. A thread's first message is top level, also once it has replies. */
function parentOf(message: InboundMessage): ThreadRef | undefined {
  const { threadTs } = message;
  if (threadTs === undefined || threadTs === '' || threadTs === message.ref.ts) return undefined;
  return { channel: message.ref.channel, threadTs };
}

/** Only the first mention addresses anyone; a bot mentioned second stays silent. */
function addresseeOf(message: InboundMessage, selfUserId: string): Addressee {
  const first = message.mentions[0];
  if (first === undefined) return 'nobody';
  return first === selfUserId ? 'self' : 'other';
}

/** The mention the text starts with, and how much of the text it takes up (an address mark included). */
function readMention(text: string): { userId: string; length: number } | undefined {
  const match = LEADING_MENTION.exec(text);
  if (match === null) return undefined;
  const mark = ADDRESS_MARK.exec(text.slice(match[0].length));
  return { userId: match[1] ?? '', length: match[0].length + (mark?.[0].length ?? 0) };
}

/**
 * Remove one mention of this bot from the start of the text, with an address mark directly after
 * it and the whitespace around it. Text that does not start with such a mention is returned
 * exactly as it came.
 */
function stripLeadingMention(text: string, selfUserId: string): string {
  const start = text.trimStart();
  const mention = readMention(start);
  if (mention === undefined || mention.userId !== selfUserId) return text;
  return start.slice(mention.length).trimStart();
}

/**
 * The command a text holds, if any. Mentions in front of it are skipped, whoever they name: the
 * bot that handles the message runs the command, and no agent is handed a `!word` because the
 * owner addressed two bots or wrote the mention twice.
 */
function commandIn(text: string): Command | UnknownCommand | undefined {
  let rest = text.replace(LEADING_INVISIBLE, '');
  for (let mention = readMention(rest); mention !== undefined; mention = readMention(rest)) {
    rest = rest.slice(mention.length).replace(LEADING_INVISIBLE, '');
  }
  return parseCommand(rest);
}

/**
 * The owner typed nothing an agent could work on. Files are not read yet, so say so; otherwise
 * answer as `!help`, which also shows that this machine is listening.
 */
function nothingToDo(message: InboundMessage, scope: 'thread' | 'top', thread: ThreadRef): Intent {
  if (message.hasFiles) return notice(thread, 'attachments_unsupported');
  return { kind: 'command', scope, thread, command: { name: 'help', args: [] } };
}

function ignore(reason: string): Intent {
  return { kind: 'ignore', reason };
}

function notice(thread: ThreadRef, kind: Notice, detail?: string): Intent {
  return detail === undefined
    ? { kind: 'notice', thread, notice: kind }
    : { kind: 'notice', thread, notice: kind, detail };
}
