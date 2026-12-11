/**
 * Slack adapter: Bolt over Socket Mode for what comes in, a Web API client of its own for what
 * goes out.
 *
 * Its shape follows what the pinned Bolt version was measured to do (docs/probes.md):
 *
 * - The receiver is built by hand and the app is initialised explicitly. The `socketMode: true`
 *   short form sends an `auth.test` nobody awaits and shares one options object between clients.
 * - Bolt acknowledges an event before any listener runs. Messages are therefore handed to the core
 *   from inside `processEvent`, before Bolt sees them: a message is acknowledged only once the core
 *   has taken it, and Slack delivers it again otherwise.
 * - Every message event is passed on, whoever wrote it. Bolt's own `ignoreSelf` filter misses edits
 *   and other bots, so it is switched off and filtering is left to the core.
 * - A click that no listener matches is never acknowledged, and an acknowledgement cannot be sent
 *   twice. One listener takes every action id and acknowledges first.
 * - With default settings a rate limit on one call stalls every call of that client, a request never
 *   times out, and a long outage ends in an unhandled rejection. The sending client rejects rate
 *   limits at once and does not retry; the receiving clients retry for ever at a capped interval.
 * - The Socket Mode client makes its connection again by calling its own `start()`: after a socket
 *   is lost, and when Slack asks for a planned refresh. When Slack then refuses the app-level
 *   token (`APP_TOKEN_REFUSALS`), the client gives the connection up and rejects inside its own
 *   listener, where nobody waits for it: a process would end over a rejection nothing handled.
 *   The adapter stands in front of that `start()` and takes the refusal itself ("The connection").
 *
 * # The connection
 *
 * The adapter says whether a socket that delivers events is open (`onConnection`). While Slack
 * cannot be reached, or answers the question for a new connection with anything but a refusal of
 * the app-level token, the clients go on asking, and nothing is said but that.
 *
 * The connection has ended for good when no socket is open and Slack refuses the app-level token
 * for the next one: the token was revoked, or the app, the account or the workspace behind it
 * was disabled. The adapter then says so once (`onEnded`), after it said that the connection is
 * gone: with the reason, and with one sentence that names the answer of Slack and says what a
 * person does about it. A line of the log says it as well. No connection is made again: a
 * person has to repair something first. A `start()` that is still under way when that happens
 * (its first socket was lost before Slack said hello) rejects with the sentence. Where Slack
 * refuses the token for the new connection of a planned refresh, the one that is open stays and
 * goes on delivering events: a line of the log says so, and the end is said when that connection
 * is gone in its turn. The same holds where the socket that is still open is one a planned
 * refresh had replaced, and the newer one was lost: the Socket Mode client asks for no
 * connection once that socket is gone, so the end is said then, with the answer Slack gave.
 * Nothing is said once `stop()` was called. What `onEnded` throws is logged and changes nothing.
 *
 * A refusal of the token for the first connection, the one `start()` asks for, is no end of a
 * connection: `start()` rejects with the answer of Slack, as it does for every token Slack
 * refuses. Whatever else the Socket Mode client rejects with inside its own listeners is left
 * as it is. None of the answers of `APP_TOKEN_REFUSALS` was observed on the real service.
 *
 * What goes out follows `ChatPort` in `ports.ts`. Not everything about it was measured on the real
 * service. The error codes Slack answers with and what each of them means are written from memory
 * (`SLACK_ERROR_CODES`). Which HTTP statuses it answers with is not known; one that comes without
 * an error code is read as HTTP defines it (`chatErrorCodeOfStatus`). The sizes Slack accepts, the
 * shape of the id of a conversation and what `verbatim` does to the text of a card are taken from
 * its documentation. Whether Markdown that replaces a card removes the card's blocks and buttons
 * is not known.
 *
 * The adapter installs no signal handlers and writes nothing to stdout or stderr: everything Bolt
 * and the Slack clients would print goes to the injected logger.
 */

import type { AppOptions, ReceiverEvent, Logger as SlackLogger, types } from '@slack/bolt';
import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import type {
  ChatPostMessageArguments,
  ChatUpdateArguments,
  FilesUploadV2Arguments,
  WebClientOptions,
} from '@slack/web-api';
import {
  WebAPIFileUploadInvalidArgumentsError,
  WebAPIFileUploadReadFileDataError,
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebClient,
} from '@slack/web-api';

import { fileProblem, outgoingProblem } from '../core/cards.ts';
import type { Button, Card, Inbound, MessageRef, Outgoing } from '../core/types.ts';
import type { ChatErrorCode, ChatPort, Logger, PostTarget } from '../ports.ts';
import { ChatError } from '../ports.ts';
import type { SlackPayload } from './slack-text.ts';
import { toInboundAction, toInboundMessage } from './slack-text.ts';

// ----------------------------------------------------------------------------- public types

/** Whether a Socket Mode connection that can deliver events is open. */
export type ConnectionState = 'connected' | 'disconnected';

/** The word of the adapter for why a connection ended for good: Slack refused the app-level token. */
export type SlackEndReason = 'app_token_refused';

/** A connection that has ended for good: none is made again before a person has repaired something. */
export type SlackEnd = {
  reason: SlackEndReason;
  /**
   * What happened and what a person does about it: one sentence in fixed words of the adapter,
   * with the error code Slack answered with, which is one of `APP_TOKEN_REFUSALS`. It holds no
   * token, no id and nothing else Slack sent.
   */
  sentence: string;
};

/** Who this app is, as Slack reports it once connected. */
export type SlackIdentity = { botUserId: string; teamId: string; appId: string };

/** What `createSlackAdapter` needs. */
export type SlackAdapterOptions = {
  /** Bot token (`xoxb-…`). Kept in memory only and never logged. */
  botToken: string;
  /** App-level token (`xapp-…`) that opens the Socket Mode connection. */
  appToken: string;
  /**
   * Base URL of the Web API, `https://slack.com/api/` by default. Plain `http:` is accepted for a
   * loopback host only, so the tokens cannot leave the machine unencrypted.
   */
  slackApiUrl?: string;
  logger: Logger;
  /**
   * Receives every message event and every button click.
   *
   * For a message it is called in arrival order and awaited before the event is acknowledged, so it
   * should record the message and return; calls overlap when it is slow. When it rejects, the
   * event is not acknowledged and Slack delivers it again.
   * A click is acknowledged first and handed over afterwards, so a click and a message that arrive
   * together may be handed over in either order; a rejection is logged.
   */
  onInbound(inbound: Inbound): Promise<void>;
  /** Called when the connection state changes, never twice in a row with the same state. */
  onConnection?(state: ConnectionState): void;
  /**
   * Called once when the connection has ended for good, after `onConnection` heard that it is
   * gone, and never once `stop()` was called. What it throws is logged and changes nothing.
   */
  onEnded?(end: SlackEnd): void;
  /**
   * How long one Web API request may take before it fails, 30 seconds by default. A whole number
   * from 1 to 600000; there is no way to switch the timeout off.
   */
  requestTimeoutMs?: number;
};

/** One machine's connection to Slack: the outbound port plus the lifecycle of the inbound socket. */
export type SlackAdapter = {
  /** Outbound operations. Usable before `start()` and after `stop()`: it has its own client. */
  chat: ChatPort;
  /**
   * Check the bot token, open the Socket Mode connection and report who this app is.
   *
   * While Slack cannot be reached this keeps trying and stays pending. It rejects when Slack refuses
   * a token or does not say who the app is, and when `stop()` is called before it is done. It
   * rejects with the sentence of the end when the connection ends for good while it is under
   * way, which `onEnded` has heard by then. It can be called once: an adapter that was started
   * cannot be started again, whatever became of the start.
   */
  start(): Promise<SlackIdentity>;
  /**
   * Close the connection for good. Resolves once the socket is closed; neither `onConnection` nor
   * `onEnded` is called for it. A `start()` that is still under way rejects and opens no socket afterwards. If the
   * adapter is trying to reach Slack at that moment, the attempt in flight still finishes and is
   * the last one. Does nothing before `start()`.
   */
  stop(): Promise<void>;
};

// ----------------------------------------------------------------------------- settings

const DEFAULT_API_URL = 'https://slack.com/api/';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REQUEST_TIMEOUT_MS = 600_000;
/** Longest wait between two attempts to reach Slack while receiving. */
const RECONNECT_MAX_DELAY_MS = 15_000;
/** How long `stop()` waits for the socket to close before it gives up waiting. */
const STOP_DEADLINE_MS = 5_000;

/** Why a `start()` or a reconnect ended when `stop()` was called in the middle of it. */
const STOPPED = 'the Slack adapter was stopped';

/**
 * The error codes with which Slack refuses the app-level token for good where a connection is
 * asked for (`apps.connections.open`): the ones over which the pinned Socket Mode client gives
 * the connection up (its `UnrecoverableSocketModeStartError`). The list is copied from that
 * client. None of the codes was observed on the real service, and neither was which of them
 * Slack answers with for a token that was revoked and which for an app that was disabled.
 */
export const APP_TOKEN_REFUSALS: readonly string[] = Object.freeze([
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'user_removed_from_team',
  'team_disabled',
]);

/** What a person does about an app-level token Slack refuses, as the sentence of an end says it. */
const APP_TOKEN_REPAIR =
  'give the bridge a valid app-level token of an app that is installed and enabled in its workspace, and start it again';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Longest code in one rich_text block. Slack documents no limit for these blocks, so this stays at
 * the limit that is documented for section text.
 */
const CODE_BLOCK_LIMIT = 3000;
/** Longest text of a button, as Slack documents it. */
const BUTTON_LABEL_LIMIT = 75;
/** Longest text of a ChatError that quotes an answer of Slack or a failure of the client. */
const ERROR_TEXT_LIMIT = 300;

/**
 * The id of a conversation as Slack documents its ids: a channel (C), a direct message (D) or a
 * group (G), then capital letters and digits. The id of a user (U, W) is not one. By its
 * documentation Slack takes one as a target all the same and posts into the direct message between
 * the app and that user, which is another conversation than the one the caller means.
 */
const CONVERSATION_ID = /^[CDG][A-Z0-9]+$/;

/** The API base URL to use. Throws unless it is `https:`, or `http:` on a loopback host. */
function resolveApiUrl(value: string | undefined): string {
  let url: URL;
  try {
    url = new URL(value ?? DEFAULT_API_URL);
  } catch {
    throw new Error('slackApiUrl is not a URL');
  }
  const encrypted = url.protocol === 'https:';
  const local = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!encrypted && !local) {
    throw new Error('slackApiUrl must use https; plain http is accepted for a loopback host only');
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

/**
 * The request timeout to use. Throws for a value the Web API client would take as "no timeout" or
 * could not arm, because a request without a timeout can wait for ever.
 */
function resolveTimeout(value: number | undefined): number {
  const timeoutMs = value ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
    throw new Error('requestTimeoutMs must be a whole number of milliseconds between 1 and 600000');
  }
  return timeoutMs;
}

type RetryConfig = NonNullable<WebClientOptions['retryConfig']>;

/**
 * Options for a client on the receiving side: it retries for ever, at most
 * `RECONNECT_MAX_DELAY_MS` apart, until `stopped()` says the adapter was stopped.
 *
 * Each caller gets a fresh object, because Bolt and the Socket Mode client both write into the
 * options they are given.
 */
function receivingClientOptions(apiUrl: string, timeoutMs: number, stopped: () => boolean): WebClientOptions {
  // The Web API client passes this object on to p-retry, which also reads `onFailedAttempt`:
  // throwing there ends the retries. It is the only way to end a retry loop that runs for ever.
  const retryConfig: RetryConfig & { onFailedAttempt(): void } = {
    forever: true,
    minTimeout: 1000,
    maxTimeout: RECONNECT_MAX_DELAY_MS,
    onFailedAttempt: () => {
      if (stopped()) throw new Error(STOPPED);
    },
  };
  return { slackApiUrl: apiUrl, timeout: timeoutMs, retryConfig };
}

// ----------------------------------------------------------------------------- logging

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A function that replaces every occurrence of a secret, so a token can never reach a log line. */
function redactor(secrets: readonly string[]): (line: string) => string {
  const present = secrets.filter((secret) => secret !== '');
  return (line) => present.reduce((out, secret) => out.replaceAll(secret, '[redacted]'), line);
}

/**
 * The logger Bolt and the Slack clients write to. Debug lines carry payloads and are dropped; the
 * rest goes to the injected logger with the tokens redacted.
 */
function slackLogger(logger: Logger, source: string, redact: (line: string) => string): SlackLogger {
  const line = (parts: unknown[]): string => redact(parts.map(describe).join(' '));
  return {
    debug: () => {},
    info: (...parts: unknown[]) => logger.info(line(parts), { source }),
    warn: (...parts: unknown[]) => logger.warn(line(parts), { source }),
    error: (...parts: unknown[]) => logger.error(line(parts), { source }),
    setLevel: () => {},
    getLevel: () => LogLevel.INFO,
    setName: () => {},
  };
}

// ----------------------------------------------------------------------------- receiving

/**
 * Bolt's app with a step in front of event processing. Bolt acknowledges inside `processEvent`, so
 * when the step rejects the envelope stays unacknowledged and no listener runs.
 */
class GatedApp extends App {
  readonly #gate: (event: ReceiverEvent) => Promise<void>;

  constructor(options: AppOptions, gate: (event: ReceiverEvent) => Promise<void>) {
    super(options);
    this.#gate = gate;
  }

  override async processEvent(event: ReceiverEvent): Promise<void> {
    await this.#gate(event);
    await super.processEvent(event);
  }
}

/** The app id in a Socket Mode hello frame, or undefined for any other frame. */
function helloAppId(data: unknown): string | undefined {
  if (typeof data !== 'string' || !data.includes('"hello"')) return undefined;
  try {
    const frame: unknown = JSON.parse(data);
    if (!isRecord(frame) || frame.type !== 'hello' || !isRecord(frame.connection_info)) return undefined;
    const appId = frame.connection_info.app_id;
    return typeof appId === 'string' && appId !== '' ? appId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Derive the connection state from the Socket Mode client's events and report each change.
 *
 * The client emits no `disconnected` event when it reconnects on its own, so the state is counted:
 * a socket is live from its hello frame (`connected`) until it closes (`close`), and the state is
 * `disconnected` when no socket is live. During a planned refresh the old socket stays live until
 * the new one is, so a refresh reports nothing.
 *
 * @returns A function that ends the reporting.
 */
function watchConnection(
  client: SocketModeReceiver['client'],
  report: (state: ConnectionState) => void,
): () => void {
  const live = new Set<unknown>();
  let state: ConnectionState = 'disconnected';
  let watching = true;
  const change = (next: ConnectionState): void => {
    if (!watching || next === state) return;
    state = next;
    report(next);
  };
  client.on('connected', () => {
    live.add(client.websocket);
    change('connected');
  });
  client.on('close', (socket: unknown) => {
    live.delete(socket);
    if (live.size === 0) change('disconnected');
  });
  return () => {
    watching = false;
  };
}

/** Resolves with `promise`, or after `ms` when it has not settled by then. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------------------------- rendering

type SlackBlock = types.KnownBlock;

/**
 * Split `text` into pieces of at most `limit` characters whose concatenation is `text` again.
 * Every piece but the last is longer than half of `limit`.
 */
function pieces(text: string, limit: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const cut = cutPoint(rest, limit);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return rest === '' ? out : [...out, rest];
}

/** Where to cut: after a line break in the second half of the piece, else at the limit. */
function cutPoint(text: string, limit: number): number {
  const lineEnd = text.lastIndexOf('\n', limit - 1);
  return lineEnd >= limit / 2 ? lineEnd + 1 : wholeCharacters(text, limit);
}

/** `limit`, or one less when a cut at `limit` would split a surrogate pair. */
function wholeCharacters(text: string, limit: number): number {
  const last = text.charCodeAt(limit - 1);
  return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/** Escape the three characters Slack treats as markup control, so plain text stays plain text. */
function escapeMrkdwn(plain: string): string {
  return plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * One section of chat markup. `verbatim` asks Slack to show the text as it is written: by its
 * documentation Slack otherwise links the URLs and channel names it finds in the text and parses
 * some mentions, so a bare `@here`, `@channel` or `#general` could notify or link. What is spelled
 * out as a token, such as `<@U0000000001>`, works either way.
 */
function section(mrkdwn: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text: mrkdwn, verbatim: true } };
}

/** Code as preformatted rich text: shown as typed, never read as markup, and complete. */
function codeBlocks(code: string): SlackBlock[] {
  return pieces(code, CODE_BLOCK_LIMIT).map((text) => ({
    type: 'rich_text',
    elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text }] }],
  }));
}

function plainText(text: string): types.PlainTextElement {
  return { type: 'plain_text', text, emoji: true };
}

/**
 * A label of at most `BUTTON_LABEL_LIMIT` characters, counted in UTF-16 code units as `core/cards.ts`
 * counts every other size of a card. A longer label is cut between two characters and ends in an
 * ellipsis.
 */
function buttonLabel(label: string): string {
  if (label.length <= BUTTON_LABEL_LIMIT) return label;
  return `${label.slice(0, wholeCharacters(label, BUTTON_LABEL_LIMIT - 1))}…`;
}

function buttonElement(button: Button): types.Button {
  const element: types.Button = {
    type: 'button',
    action_id: button.actionId,
    value: button.value,
    text: plainText(buttonLabel(button.label)),
  };
  if (button.style !== undefined) element.style = button.style;
  if (button.confirm !== undefined) {
    element.confirm = {
      title: plainText(button.confirm.title),
      text: plainText(button.confirm.text),
      confirm: plainText(button.confirm.confirm),
      deny: plainText(button.confirm.deny),
    };
  }
  return element;
}

/**
 * The blocks of a card: the header as a bold section, one section per line, the code as
 * preformatted rich text, and the buttons in one actions block. The header is plain text; lines
 * are already chat-formatted. A header, a line and a code that hold nothing but whitespace are
 * left out: Slack refuses an empty section and may refuse a block that only looks empty.
 *
 * The card is within `CARD_LIMITS`: `post` and `update` refuse any other before they get here.
 * The layout needs that to stay inside what Slack documents for a message. A section holds 3,000
 * characters: a line of `lineLength`, or a header of `headerLength` in which every character had
 * to be escaped. An actions block holds 25 elements, which is as many as a card has `buttons`,
 * and every element of a message needs an action id of its own: a card whose buttons share one
 * is refused before it gets here, like any other card outside `CARD_LIMITS`. A message holds 50
 * blocks, and the largest card makes 49: the header, `lines` lines, the buttons, and seven
 * blocks of code, because `pieces` cuts `codeLength` characters into no more than that.
 */
function cardBlocks(card: Card): SlackBlock[] {
  const blocks: SlackBlock[] = [];
  if (card.header !== undefined && card.header.trim() !== '') {
    blocks.push(section(`*${escapeMrkdwn(card.header)}*`));
  }
  for (const line of card.lines) {
    if (line.trim() !== '') blocks.push(section(line));
  }
  if (card.code !== undefined && card.code.trim() !== '') blocks.push(...codeBlocks(card.code));
  if (card.buttons !== undefined && card.buttons.length > 0) {
    blocks.push({ type: 'actions', elements: card.buttons.map(buttonElement) });
  }
  return blocks;
}

/** Arguments of `chat.postMessage`. Markdown goes alone in `markdown_text`; a card is blocks plus its fallback. */
function postArguments(to: PostTarget, message: Outgoing): ChatPostMessageArguments {
  const base = {
    channel: to.channel,
    unfurl_links: false,
    unfurl_media: false,
    ...(to.threadTs === undefined ? {} : { thread_ts: to.threadTs }),
  };
  if (message.kind === 'markdown') return { ...base, markdown_text: message.text };
  const blocks = cardBlocks(message.card);
  if (blocks.length === 0) return { ...base, text: message.card.fallback };
  return { ...base, text: message.card.fallback, blocks };
}

/** Arguments of `chat.update`. A card always sends its blocks, so buttons it no longer has disappear. */
function updateArguments(ref: MessageRef, message: Outgoing): ChatUpdateArguments {
  const base = { channel: ref.channel, ts: ref.ts };
  if (message.kind === 'markdown') return { ...base, markdown_text: message.text };
  return { ...base, text: message.card.fallback, blocks: cardBlocks(message.card) };
}

/** Arguments of the three-step file upload: the content as a file in the channel, or in the thread. */
function uploadArguments(
  to: PostTarget,
  file: { name: string; content: string; title?: string },
): FilesUploadV2Arguments {
  const base = {
    channel_id: to.channel,
    filename: file.name,
    title: file.title ?? file.name,
    content: file.content,
  };
  return to.threadTs === undefined ? base : { ...base, thread_ts: to.threadTs };
}

// ----------------------------------------------------------------------------- error codes

/**
 * What an error code of the Web API means to the caller: each list holds the codes that are
 * reported with the `ChatError` code it is named after, as `ports.ts` defines them. A code that is
 * in none of the lists is reported as `rejected`: Slack answered, nothing says that the same call
 * would pass later, and a call that is repeated for ever helps nobody. The one exception is
 * `already_reacted`, which `react` takes for success.
 *
 * The names are written from memory of the error lists Slack publishes for `chat.postMessage`,
 * `chat.update`, `reactions.add`, `files.getUploadURLExternal` and `files.completeUploadExternal`.
 * None of them was observed on the real service, and neither was the meaning given to them here.
 */
export const SLACK_ERROR_CODES: Readonly<Record<ChatErrorCode, readonly string[]>> = {
  /**
   * A rate limit that came as an error code. Slack normally answers with HTTP 429 instead. The
   * last one says that the workspace as a whole sends too many messages.
   */
  rate_limited: ['ratelimited', 'rate_limited', 'message_limit_exceeded'],

  /** Slack will never accept this message, reaction or request as it is. */
  rejected: [
    'msg_too_long',
    'msg_blocks_too_long',
    'no_text',
    'invalid_blocks',
    'invalid_blocks_format',
    'block_mismatch',
    'markdown_text_conflict',
    'invalid_arguments',
    'invalid_arg_name',
    'invalid_array_arg',
    'invalid_charset',
    'invalid_form_data',
    'invalid_post_type',
    'missing_post_type',
    'invalid_attachments',
    'too_many_attachments',
    'invalid_metadata_format',
    'invalid_metadata_schema',
    'metadata_too_large',
    'invalid_name',
    'too_many_emoji',
    'too_many_reactions',
    // The file of an upload that Slack does not find when it is to be shared. No place is gone:
    // the text can still be posted as a message.
    'file_not_found',
  ],

  /** The conversation, the thread or the message does not exist or is closed to the app. */
  gone: [
    // The conversation.
    'channel_not_found',
    'invalid_channel',
    'not_in_channel',
    'is_archived',
    'is_inactive',
    'restricted_action_read_only_channel',
    'restricted_action_thread_only_channel',
    'restricted_action_non_threadable_channel',
    // The thread.
    'thread_not_found',
    'invalid_thread_ts',
    'cannot_reply_to_message',
    'restricted_action_thread_locked',
    // The message to change or to react to.
    'message_not_found',
    'bad_timestamp',
    'cant_update_message',
    'edit_window_closed',
  ],

  /** The app itself is not accepted: its token, its scopes, or what the workspace lets it do. */
  unauthorized: [
    // The token.
    'not_authed',
    'invalid_auth',
    'account_inactive',
    'token_revoked',
    'token_expired',
    'not_allowed_token_type',
    // What the app may do.
    'missing_scope',
    'no_permission',
    'access_denied',
    'team_access_not_granted',
    'enterprise_is_restricted',
    'two_factor_setup_required',
    // What the workspace or the app's own settings allow.
    'ekm_access_denied',
    'restricted_action',
    'messages_tab_disabled',
    // Where the workspace lets the method be called from.
    'accesslimited',
  ],

  /** Slack failed on its own side, or is busy with itself for a while; the same call may pass later. */
  unavailable: [
    'internal_error',
    'fatal_error',
    'service_unavailable',
    'request_timeout',
    'update_failed',
    // The workspace is being moved into an organisation, or the conversation between workspaces.
    'team_added_to_org',
    'org_login_required',
    'external_channel_migrating',
  ],
};

/** The `ChatError` code of every error code in `SLACK_ERROR_CODES`. */
const CHAT_ERROR_CODE_OF: ReadonlyMap<string, ChatErrorCode> = new Map(
  (Object.keys(SLACK_ERROR_CODES) as ChatErrorCode[]).flatMap((code) =>
    SLACK_ERROR_CODES[code].map((slackCode): [string, ChatErrorCode] => [slackCode, code]),
  ),
);

/**
 * The shape of every error code Slack publishes: one word of small letters, digits and
 * underscores. An answer that holds anything else in that place is not one the Web API gives: the
 * client hands over the page of a proxy, or an empty answer, as if it were the error code.
 */
const ERROR_CODE = /^[a-z0-9_]+$/;

/**
 * What the pinned Web API client rejects with for an HTTP 429 that names no delay it can read: an
 * `Error` of no class of its own, which only this text tells from any other failure. A 429 with a
 * delay is a `WebAPIRateLimitedError`.
 */
const RATE_LIMIT_WITHOUT_DELAY = /^Retry header did not contain a valid timeout/;

// ----------------------------------------------------------------------------- sending

function platformCode(error: unknown): string | undefined {
  return error instanceof WebAPIPlatformError ? error.data.error : undefined;
}

/**
 * The delay Slack asked for in milliseconds, never negative; undefined when it named none. The
 * client's types promise a number of seconds. It reads one from the `Retry-After` header and
 * otherwise hands over whatever the body of the answer held in that place, and what is not a
 * finite number names no delay.
 */
function retryAfterMs(seconds: number | undefined): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : undefined;
}

/**
 * The text of a ChatError: tokens redacted first, then cut. What stands in for Slack's error code
 * can be the whole page of a proxy, and callers log the text.
 */
function errorText(text: string, redact: (line: string) => string): string {
  const safe = redact(text);
  return safe.length <= ERROR_TEXT_LIMIT ? safe : `${safe.slice(0, ERROR_TEXT_LIMIT)}…`;
}

/** What an answer holds in place of an error code, as the text of an error. */
function describeAnswer(said: unknown): string {
  return said === undefined || said === null || said === '' ? 'the answer names no error' : describe(said);
}

/**
 * An answer of Slack that reports a failure, as a `ChatError`. An error code is reported as the
 * code `SLACK_ERROR_CODES` lists it under, and as `rejected` when it is in none of the lists. An
 * answer that names no error code is `unavailable`: Slack failed, or something else answered in
 * its place.
 */
function platformChatError(
  method: string,
  error: WebAPIPlatformError,
  redact: (line: string) => string,
): ChatError {
  // The client's types promise a string. It hands over whatever the answer held.
  const said: unknown = error.data.error;
  if (typeof said !== 'string' || !ERROR_CODE.test(said)) {
    return new ChatError('unavailable', errorText(`${method}: ${describeAnswer(said)}`, redact));
  }
  const code = CHAT_ERROR_CODE_OF.get(said) ?? 'rejected';
  const message = errorText(`${method}: ${said}`, redact);
  if (code !== 'rate_limited') return new ChatError(code, message);
  return new ChatError(code, message, retryAfterMs(error.data.response_metadata?.retryAfter));
}

/**
 * What an HTTP status means that came without an error code. Slack answers a Web API call with
 * status 200 and puts what went wrong into the answer, and the client reports a 429 in a way of
 * its own, so a status that arrives here was sent by a server in front of the API or by one that
 * failed. None was observed on the real service; each is read as HTTP defines it:
 *
 * - 4xx blames the request, and the same request would be refused again: `rejected`. That is what
 *   413 says of a request that is too large.
 * - 408 is the exception. The server gave up waiting for the request, which is a timeout like the
 *   client's own: `unavailable`.
 * - Everything else is `unavailable`: 5xx says that the server failed, and a status that is no
 *   error at all is not an answer of the Web API either.
 */
function chatErrorCodeOfStatus(status: number): ChatErrorCode {
  if (status === 408) return 'unavailable';
  return status >= 400 && status < 500 ? 'rejected' : 'unavailable';
}

/**
 * Turn a failed Web API call into a `ChatError` with one of the five codes of `ports.ts`.
 *
 * - HTTP 429 is `rate_limited`, with the delay when Slack named one the client can read.
 * - An answer that reports a failure is what `platformChatError` makes of it.
 * - Any other HTTP status than 200 is what `chatErrorCodeOfStatus` says.
 * - A file the client refuses to upload is `rejected`.
 * - Whatever else went wrong came without an answer and is `unavailable`: the network, a timeout,
 *   and a failure inside the client.
 */
function toChatError(method: string, error: unknown, redact: (line: string) => string): ChatError {
  if (error instanceof ChatError) return error;
  if (error instanceof WebAPIRateLimitedError) {
    return new ChatError('rate_limited', `${method}: rate limited`, retryAfterMs(error.retryAfter));
  }
  if (error instanceof Error && RATE_LIMIT_WITHOUT_DELAY.test(error.message)) {
    return new ChatError('rate_limited', `${method}: rate limited`);
  }
  if (error instanceof WebAPIPlatformError) return platformChatError(method, error, redact);
  const message = errorText(`${method}: ${describe(error)}`, redact);
  if (error instanceof WebAPIHTTPError) {
    return new ChatError(chatErrorCodeOfStatus(error.statusCode), message);
  }
  const invalidUpload =
    error instanceof WebAPIFileUploadInvalidArgumentsError ||
    error instanceof WebAPIFileUploadReadFileDataError;
  return new ChatError(invalidUpload ? 'rejected' : 'unavailable', message);
}

/**
 * Throws `rejected` unless `place` names a conversation by its id. Every operation calls it before
 * it makes a request, so nothing is ever sent to a conversation the caller did not name.
 */
function refuseUnlessConversation(place: PostTarget | MessageRef): void {
  const channel: unknown = isRecord(place) ? place.channel : undefined;
  if (typeof channel !== 'string' || !CONVERSATION_ID.test(channel)) {
    throw new ChatError('rejected', 'channel is not the id of a conversation');
  }
}

/**
 * Throws `rejected` with the reason when `message` does not fit into one chat message. `post` and
 * `update` call it before they make a request, so nothing of such a message is sent.
 */
function refuseUnfit(message: Outgoing): void {
  const problem = outgoingProblem(message);
  if (problem !== undefined) throw new ChatError('rejected', problem);
}

/**
 * Throws `rejected` with the reason when `file` cannot be shared as `core/cards.ts` judges it.
 * `upload` calls it before it makes a request, so Slack is never sent a file in a shape that the
 * fake chat of the tests would have refused.
 */
function refuseUnfitFile(file: { name: string; content: string; title?: string }): void {
  const problem = fileProblem(file);
  if (problem !== undefined) throw new ChatError('rejected', problem);
}

/**
 * The arguments of a Web API call with every string in them as well-formed Unicode: each lone
 * surrogate becomes U+FFFD, the character any UTF-8 encoder writes in its place. Nothing else
 * changes, and no string changes its length.
 *
 * The pinned Web API client does not encode a lone surrogate that way in the fields of a form. At
 * the end of a field it throws before it makes a request, on every attempt. Anywhere else it sends
 * one wrong character in place of the surrogate and the character after it, so markup the core
 * left alone because it stood inside a code span would lose the backtick that opens the span.
 */
function wellFormed<T>(args: T): T {
  if (typeof args === 'string') return args.toWellFormed() as T;
  if (Array.isArray(args)) return args.map((part: unknown) => wellFormed(part)) as T;
  if (!isRecord(args)) return args;
  return Object.fromEntries(Object.entries(args).map(([key, part]) => [key, wellFormed(part)])) as T;
}

/**
 * The outbound side, `ChatPort` as `ports.ts` describes it. Each operation is one attempt through
 * a client that belongs to this adapter: it rejects a rate limit at once instead of holding back
 * its other calls, gives up after a timeout and never retries. An upload is three requests in a
 * row, none of them repeated. Every failure is a `ChatError`; pacing, retries and what to do about
 * each of its codes belong to the outbox.
 *
 * Three things are refused as `rejected` before any request is made, the place first: a place
 * that is not a conversation, a message that does not fit into one chat message, and a file that
 * cannot be shared.
 *
 * Every string of a request is well-formed Unicode when it leaves (`wellFormed`).
 */
function createChatPort(client: WebClient, redact: (line: string) => string): ChatPort {
  async function call<T>(method: string, request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toChatError(method, error, redact);
    }
  }

  return {
    async post(to, message) {
      refuseUnlessConversation(to);
      refuseUnfit(message);
      const result = await call('chat.postMessage', () =>
        client.chat.postMessage(wellFormed(postArguments(to, message))),
      );
      if (typeof result.ts !== 'string' || result.ts === '') {
        throw new ChatError('unavailable', 'chat.postMessage: the answer names no message');
      }
      return { channel: result.channel ?? to.channel, ts: result.ts };
    },

    async update(ref, message) {
      refuseUnlessConversation(ref);
      refuseUnfit(message);
      await call('chat.update', () => client.chat.update(wellFormed(updateArguments(ref, message))));
    },

    async react(ref, emoji) {
      refuseUnlessConversation(ref);
      const name = emoji.replace(/^:|:$/g, '');
      try {
        await client.reactions.add(wellFormed({ channel: ref.channel, timestamp: ref.ts, name }));
      } catch (error) {
        // The reaction is already there, which is what was asked for.
        if (platformCode(error) === 'already_reacted') return;
        throw toChatError('reactions.add', error, redact);
      }
    },

    async upload(to, file) {
      refuseUnlessConversation(to);
      refuseUnfitFile(file);
      // Three steps inside the client: files.getUploadURLExternal, the upload itself, then
      // files.completeUploadExternal with the channel and thread.
      await call('files.upload', () => client.filesUploadV2(wellFormed(uploadArguments(to, file))));
    },
  };
}

// ----------------------------------------------------------------------------- the adapter

/** A payload from Bolt as untyped JSON; anything that is not an object becomes an empty one. */
function payload(value: unknown): SlackPayload {
  return isRecord(value) ? value : {};
}

/**
 * Connect this machine's bridge to Slack.
 *
 * Nothing is sent until `start()` or the first `chat` call. Throws when a token is empty, or the
 * API URL or the request timeout is not acceptable.
 */
export function createSlackAdapter(options: SlackAdapterOptions): SlackAdapter {
  const { botToken, appToken, logger, onInbound, onConnection, onEnded } = options;
  if (botToken === '' || appToken === '') throw new Error('Slack tokens must not be empty');
  const apiUrl = resolveApiUrl(options.slackApiUrl);
  const timeoutMs = resolveTimeout(options.requestTimeoutMs);
  const redact = redactor([botToken, appToken]);
  let started = false;
  let stopping: Promise<void> | undefined;
  const stopped = (): boolean => stopping !== undefined;

  /** Hand a message to the core before Bolt acknowledges it. Other events pass straight through. */
  async function gate(event: ReceiverEvent): Promise<void> {
    const inner = payload(event.body).event;
    if (!isRecord(inner) || inner.type !== 'message') return;
    const message = toInboundMessage(inner, payload(event.body));
    if (message === undefined) {
      logger.warn('slack: dropped a message event that identifies no message');
      return;
    }
    await onInbound(message);
  }

  const receiver = new SocketModeReceiver({
    appToken,
    logger: slackLogger(logger, 'slack-socket', redact),
    installerOptions: { clientOptions: receivingClientOptions(apiUrl, timeoutMs, stopped) },
    // Whatever went wrong, the event was not processed: leave it unacknowledged so it comes again.
    processEventErrorHandler: async ({ error }) => {
      logger.error('slack: event not acknowledged', { error: redact(describe(error)) });
      return false;
    },
  });

  const app = new GatedApp(
    {
      token: botToken,
      receiver,
      deferInitialization: true,
      ignoreSelf: false,
      convoStore: false,
      clientOptions: receivingClientOptions(apiUrl, timeoutMs, stopped),
      logger: slackLogger(logger, 'slack-bolt', redact),
    },
    gate,
  );

  // The only action listener. Bolt leaves a click unacknowledged when no listener matches it, and an
  // acknowledgement that failed cannot be sent again, so: match everything, acknowledge first, and
  // process the click whatever became of the acknowledgement.
  app.action(/.*/, async ({ ack, body }) => {
    try {
      await ack();
    } catch (error) {
      logger.warn('slack: click could not be acknowledged', { error: redact(describe(error)) });
    }
    const action = toInboundAction(payload(body));
    if (action === undefined) {
      logger.warn('slack: dropped a click that names no action or message');
      return;
    }
    try {
      await onInbound(action);
    } catch (error) {
      logger.error('slack: click was not processed', { error: redact(describe(error)) });
    }
  });

  app.error(async (error) => {
    logger.error('slack: listener failed', { error: redact(describe(error)) });
  });

  let helloApp: string | undefined;
  receiver.client.on('ws_message', (data: unknown) => {
    helloApp = helloAppId(data) ?? helloApp;
  });

  /** Whether a socket that delivers events is open, as `onConnection` heard last. */
  let connected = false;
  /**
   * A refusal of the app-level token that is said as the end once no socket is open: Slack gave
   * it while a socket was open after which the Socket Mode client asks for no connection.
   */
  let unsaid: { code: string; cause: unknown } | undefined;
  const stopWatching = watchConnection(receiver.client, (state) => {
    connected = state === 'connected';
    try {
      onConnection?.(state);
    } catch (error) {
      logger.error('slack: connection callback failed', { error: redact(describe(error)) });
    }
    if (!connected && unsaid !== undefined) end(unsaid.code, unsaid.cause);
  });

  /** How the connection ended for good, once it has. */
  let over: SlackEnd | undefined;
  /** Rejects a `start()` that is under way when the connection ends for good meanwhile. */
  let endStart: (error: Error) => void = () => {};
  const endedMeanwhile = new Promise<never>((_resolve, reject) => {
    endStart = reject;
  });
  // A start that is through, or was never made, does not ask what became of the connection.
  endedMeanwhile.catch(() => {});

  /**
   * Say that the connection has ended for good because Slack refused the app-level token: once,
   * and not once `stop()` was called.
   * @param code The error code Slack answered with: one of `APP_TOKEN_REFUSALS`.
   * @param cause What the Socket Mode client rejected with.
   */
  function end(code: string, cause: unknown): void {
    if (over !== undefined || stopped()) return;
    const sentence = `Slack refused the app-level token when the connection was made again (${code}): ${APP_TOKEN_REPAIR}`;
    over = { reason: 'app_token_refused', sentence };
    logger.error('slack: the connection has ended for good and is not made again', {
      reason: over.reason,
      code,
    });
    try {
      onEnded?.(over);
    } catch (error) {
      logger.error('slack: connection callback failed', { error: redact(describe(error)) });
    }
    endStart(new Error(sentence, { cause }));
  }

  // The Socket Mode client makes its connection again by calling its own `start()`, and what
  // that rejects with it throws on inside its own listener. So the adapter stands in front of
  // the method: a refusal of the app-level token for a call the client made itself is taken
  // here, and the call resolves for the client, which reads nothing out of it and leaves the
  // connection alone from then on.
  const socketMode = receiver.client;
  const makeConnection = socketMode.start.bind(socketMode);
  /**
   * True from the moment the adapter's own start asks for the first connection until the client's
   * `start()` is entered for that call: every other call of it is one the client made itself.
   */
  let ownCall = false;
  socketMode.start = async () => {
    const own = ownCall;
    ownCall = false;
    try {
      return await makeConnection();
    } catch (error) {
      const code = platformCode(error);
      // A refusal for the first connection is the rejection of `start()`, as for every token
      // Slack refuses. What is no refusal of the token is the client's own to deal with.
      if (own || code === undefined || !APP_TOKEN_REFUSALS.includes(code)) throw error;
      if (connected && !stopped()) {
        logger.warn(
          'slack: Slack refused the app-level token for a new connection; the one that is open stays',
          { code },
        );
        // The client asks again when the socket it uses is gone. Where that one is gone already,
        // the socket that is open is one a refresh had replaced, and nothing asks after it.
        if (socketMode.websocket?.readyState === undefined) unsaid = { code, cause: error };
      } else {
        end(code, error);
      }
      // The answer of Slack, as the Web API gives it: no connection was made.
      return { ok: false, error: code };
    }
  };

  const sender = new WebClient(botToken, {
    slackApiUrl: apiUrl,
    timeout: timeoutMs,
    rejectRateLimitedCalls: true,
    retryConfig: { retries: 0 },
    logger: slackLogger(logger, 'slack-web', redact),
  });

  /** Throws once `stop()` was called, so a start that is still under way never opens a socket after it. */
  function refuseWhenStopped(): void {
    if (stopped()) throw new Error(STOPPED);
  }

  /** Check the bot token, open the socket and return the ids Slack reported, some possibly missing. */
  async function connect(): Promise<{ botUserId?: string; teamId?: string; appId?: string }> {
    // Bolt checks the bot token here; awaited, so a refused token is a rejection of start().
    await app.init();
    refuseWhenStopped();
    const auth = await app.client.auth.test();
    // The Socket Mode client forgets an earlier disconnect() when it is started, so this check and
    // the call below must stay together, with nothing awaited in between.
    refuseWhenStopped();
    ownCall = true;
    await app.start();
    refuseWhenStopped();
    return { botUserId: auth.user_id, teamId: auth.team_id, appId: helloApp ?? auth.app_id };
  }

  async function start(): Promise<SlackIdentity> {
    if (started) throw new Error('the Slack adapter was already started');
    started = true;
    const connecting = connect();
    // A start that the end of the connection rejects goes on inside the clients until the adapter
    // is stopped: nobody asks what it comes to then.
    connecting.catch(() => {});
    const { botUserId, teamId, appId } = await Promise.race([connecting, endedMeanwhile]).catch(
      (error: unknown) => {
        // Whatever a stop() in the middle made the clients fail with, the reason is the stop.
        refuseWhenStopped();
        throw error;
      },
    );
    if (!botUserId || !teamId || !appId) {
      await stop();
      throw new Error('Slack did not report the bot user, team and app ids');
    }
    return { botUserId, teamId, appId };
  }

  async function disconnect(): Promise<void> {
    stopWatching();
    const closed = await settledWithin(receiver.client.disconnect(), STOP_DEADLINE_MS);
    if (!closed) logger.warn('slack: the socket did not close in time');
  }

  function stop(): Promise<void> {
    if (!started) return Promise.resolve();
    stopping ??= disconnect();
    return stopping;
  }

  return { chat: createChatPort(sender, redact), start, stop };
}
