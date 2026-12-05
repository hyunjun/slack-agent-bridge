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
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebClient,
} from '@slack/web-api';

import type { Button, Card, Inbound, MessageRef, Outgoing } from '../core/types.ts';
import type { ChatPort, Logger, PostTarget } from '../ports.ts';
import { ChatError } from '../ports.ts';
import type { SlackPayload } from './slack-text.ts';
import { toInboundAction, toInboundMessage } from './slack-text.ts';

// ----------------------------------------------------------------------------- public types

/** Whether a Socket Mode connection that can deliver events is open. */
export type ConnectionState = 'connected' | 'disconnected';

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
   * a token or does not say who the app is, and when `stop()` is called before it is done. It can be
   * called once: an adapter that was started cannot be started again, whatever became of the start.
   */
  start(): Promise<SlackIdentity>;
  /**
   * Close the connection for good. Resolves once the socket is closed; `onConnection` is not called
   * for it. A `start()` that is still under way rejects and opens no socket afterwards. If the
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

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Longest text of one section block. */
const SECTION_TEXT_LIMIT = 3000;
/**
 * Longest code in one rich_text block. Slack documents no limit for these blocks, so this stays at
 * the limit that is documented for section text.
 */
const CODE_BLOCK_LIMIT = 3000;
const BUTTON_LABEL_LIMIT = 75;
/** Longest text of a ChatError. */
const ERROR_TEXT_LIMIT = 300;

/**
 * Platform errors that mean Slack will never accept this message as it is. Everything else, from an
 * unknown channel to a revoked token, is reported as `unavailable`.
 */
const REJECTED_BY_SLACK: ReadonlySet<string> = new Set([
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
]);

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

/** Split `text` into pieces of at most `limit` characters whose concatenation is `text` again. */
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
  if (lineEnd >= limit / 2) return lineEnd + 1;
  const last = text.charCodeAt(limit - 1);
  const splitsSurrogatePair = last >= 0xd800 && last <= 0xdbff;
  return splitsSurrogatePair ? limit - 1 : limit;
}

/** Escape the three characters Slack treats as markup control, so plain text stays plain text. */
function escapeMrkdwn(plain: string): string {
  return plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sections(mrkdwn: string): SlackBlock[] {
  return pieces(mrkdwn, SECTION_TEXT_LIMIT).map((text) => ({
    type: 'section',
    text: { type: 'mrkdwn', text },
  }));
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

function buttonLabel(label: string): string {
  const characters = [...label];
  if (characters.length <= BUTTON_LABEL_LIMIT) return label;
  return `${characters.slice(0, BUTTON_LABEL_LIMIT - 1).join('')}…`;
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
 * are already chat-formatted. Empty lines are left out because Slack refuses an empty section.
 */
function cardBlocks(card: Card): SlackBlock[] {
  const blocks: SlackBlock[] = [];
  if (card.header !== undefined && card.header !== '') {
    blocks.push(...sections(`*${escapeMrkdwn(card.header)}*`));
  }
  for (const line of card.lines) {
    if (line.trim() !== '') blocks.push(...sections(line));
  }
  if (card.code !== undefined) blocks.push(...codeBlocks(card.code));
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

// ----------------------------------------------------------------------------- sending

function platformCode(error: unknown): string | undefined {
  return error instanceof WebAPIPlatformError ? error.data.error : undefined;
}

/** The delay Slack asked for in milliseconds, never negative; undefined when it named none. */
function retryAfterMs(seconds: number | undefined): number | undefined {
  return seconds === undefined || Number.isNaN(seconds) ? undefined : Math.max(0, seconds * 1000);
}

/**
 * The text of a ChatError: tokens redacted first, then cut. What stands in for Slack's error code
 * can be the whole page of a proxy, and callers log the text.
 */
function errorText(text: string, redact: (line: string) => string): string {
  const safe = redact(text);
  return safe.length <= ERROR_TEXT_LIMIT ? safe : `${safe.slice(0, ERROR_TEXT_LIMIT)}…`;
}

function platformChatError(
  method: string,
  error: WebAPIPlatformError,
  redact: (line: string) => string,
): ChatError {
  const code = error.data.error;
  const message = errorText(`${method}: ${code}`, redact);
  if (code === 'ratelimited' || code === 'rate_limited') {
    return new ChatError('rate_limited', message, retryAfterMs(error.data.response_metadata?.retryAfter));
  }
  return new ChatError(REJECTED_BY_SLACK.has(code) ? 'rejected' : 'unavailable', message);
}

/**
 * Map a failed Web API call to the three outcomes the outbox knows. Anything that is not clearly a
 * rate limit or a refused message is `unavailable`: network errors, timeouts, HTTP errors.
 */
function toChatError(method: string, error: unknown, redact: (line: string) => string): ChatError {
  if (error instanceof ChatError) return error;
  if (error instanceof WebAPIRateLimitedError) {
    return new ChatError('rate_limited', `${method}: rate limited`, retryAfterMs(error.retryAfter));
  }
  if (error instanceof WebAPIPlatformError) return platformChatError(method, error, redact);
  const invalidUpload =
    error instanceof WebAPIFileUploadInvalidArgumentsError ||
    error instanceof WebAPIFileUploadReadFileDataError;
  const message = errorText(`${method}: ${describe(error)}`, redact);
  return new ChatError(invalidUpload ? 'rejected' : 'unavailable', message);
}

/**
 * The outbound side. Each operation is one request through a client that belongs to this adapter:
 * it rejects a rate limit at once instead of holding back its other calls, gives up after a
 * timeout and never retries. Pacing and retries belong to the outbox.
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
      const result = await call('chat.postMessage', () =>
        client.chat.postMessage(postArguments(to, message)),
      );
      if (typeof result.ts !== 'string' || result.ts === '') {
        throw new ChatError('unavailable', 'chat.postMessage: the answer names no message');
      }
      return { channel: result.channel ?? to.channel, ts: result.ts };
    },

    async update(ref, message) {
      await call('chat.update', () => client.chat.update(updateArguments(ref, message)));
    },

    async react(ref, emoji) {
      const name = emoji.replace(/^:|:$/g, '');
      try {
        await client.reactions.add({ channel: ref.channel, timestamp: ref.ts, name });
      } catch (error) {
        // The reaction is already there, which is what was asked for.
        if (platformCode(error) === 'already_reacted') return;
        throw toChatError('reactions.add', error, redact);
      }
    },

    async upload(to, file) {
      // Three steps inside the client: files.getUploadURLExternal, the upload itself, then
      // files.completeUploadExternal with the channel and thread.
      await call('files.upload', () => client.filesUploadV2(uploadArguments(to, file)));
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
  const { botToken, appToken, logger, onInbound, onConnection } = options;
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
      logger.warn('slack: dropped a message event that names no channel or timestamp');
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

  const stopWatching = watchConnection(receiver.client, (state) => {
    try {
      onConnection?.(state);
    } catch (error) {
      logger.error('slack: connection callback failed', { error: redact(describe(error)) });
    }
  });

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
    await app.start();
    refuseWhenStopped();
    return { botUserId: auth.user_id, teamId: auth.team_id, appId: helloApp ?? auth.app_id };
  }

  async function start(): Promise<SlackIdentity> {
    if (started) throw new Error('the Slack adapter was already started');
    started = true;
    const { botUserId, teamId, appId } = await connect().catch((error: unknown) => {
      // Whatever a stop() in the middle made the clients fail with, the reason is the stop.
      refuseWhenStopped();
      throw error;
    });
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
