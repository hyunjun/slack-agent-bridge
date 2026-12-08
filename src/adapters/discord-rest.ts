/**
 * The REST client of the Discord adapter: one function for each call the bridge makes, and each
 * call is exactly one HTTP request through the `fetch` of Node. `discord-rest-shape.ts` builds
 * the request and reads the answer, and is exported on from here; this file owns the connection,
 * the time and the token, and nothing else.
 *
 * What holds for every call:
 *
 * - One call is one request. Nothing is repeated here, whatever the answer was: pacing and
 *   retries belong to `core/outbox.ts`. `fetch` would make a request again by itself that was
 *   answered with 421, and no option of it says otherwise; the client hears of the answer before
 *   `fetch` acts on it and gives the call up (`watchFetch`). Such a call ends as `unreadable`,
 *   with the status 421.
 * - A call never throws and never rejects, whatever it is handed. It resolves with what Discord
 *   sent, or with a `RestFailure` that says what went wrong; `chatErrorCodeOf` says what that
 *   means to the bridge and `describeFailure` writes it as one line.
 * - A call has a time: `timeoutMs` of the call, or `requestTimeoutMs` of the client, 15 seconds
 *   unless said otherwise. The time covers the request and the reading of the answer. When it is
 *   over the call ends as `no_answer` with `timeout`, and so does it for a connection that could
 *   not be made or broke, with `network`. Nothing of what `fetch` threw is passed on.
 * - A caller can give a call up: when the `signal` of the call fires, the call ends as `no_answer`
 *   with `aborted` and its connection is closed. A call whose signal fired before it began sends
 *   nothing and does not ask for the token.
 * - Of an answer at most `MAX_ANSWER_BYTES` are read, and a redirect is never followed: both are
 *   `unreadable`.
 * - The token is asked of the function the client was handed, once for each request that carries
 *   it and just before that request is sent. It stands in the Authorization header of that request
 *   and nowhere else: it is not kept, not logged and not part of any failure, also when an answer
 *   repeats it. A function that throws, or returns what cannot stand in a header, ends the call as
 *   `no_token` before anything is sent. The answer to a click carries no token of the bot: the
 *   token in its address is its credential, and that one is kept out of failures in the same way.
 * - Every request goes to the REST base: Discord's own, or the one the client was handed, which
 *   must use `https`, or `http` on a loopback host. The client cannot be made for another base.
 * - Discord blocks an address for a time when it had to refuse too many of its requests. The
 *   client counts the answers Discord counts (`countsTowardBlock`), and while
 *   `INVALID_REQUEST_CEILING` of them lie in the last `INVALID_REQUEST_WINDOW_MS` it sends nothing:
 *   a call then ends as `no_answer` with `held_back`. It says so once in the log each time it
 *   begins to hold back. The count belongs to the client and is kept in memory only: another
 *   client, and a new process, start at zero.
 *
 * The client installs no handlers on the process or for a signal, writes nothing to stdout or
 * stderr, and holds nothing open between two calls that would keep a process alive: what it has
 * to say goes to the logger. From the first client on, the process listens to what `fetch`
 * reports of its requests (`watchFetch`), which keeps nothing alive.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

import type { Logger } from '../ports.ts';
import type {
  Answer,
  Answers,
  Built,
  DiscordApplication,
  DiscordChannel,
  DiscordGuild,
  DiscordMessage,
  DiscordUser,
  Due,
  GatewayBot,
  InteractionAnswer,
  MessageBody,
  RestFile,
  RestRequest,
  RestResult,
} from './discord-rest-shape.ts';
import {
  countsTowardBlock,
  DEFAULT_REQUEST_TIMEOUT_MS,
  INVALID_REQUEST_CEILING,
  INVALID_REQUEST_WINDOW_MS,
  isRequestTimeout,
  isSendableToken,
  MAX_ANSWER_BYTES,
  MISDIRECTED_STATUS,
  ROUTE,
  readAnswer,
  requests,
  resolveRestBase,
  resolveUserAgent,
  stillCounted,
} from './discord-rest-shape.ts';

export * from './discord-rest-shape.ts';

/** What `createDiscordRest` needs. */
export type DiscordRestOptions = {
  /**
   * Returns the bot token as Discord issued it, without the word `Bot`. It is called for each
   * request that carries the token, never before, and what it returns is not kept.
   */
  token: () => string;
  /** Hears when the client begins to hold requests back, and nothing else. */
  logger: Logger;
  /**
   * The REST base, `https://discord.com/api/v10` by default. Plain `http` is accepted for a
   * loopback host only, so the token cannot leave the machine unencrypted.
   */
  baseUrl?: string;
  /** The User-Agent of every request, of the form `DiscordBot (<address>, <version>)`. */
  userAgent?: string;
  /**
   * How long a call may take that names no time of its own, 15 seconds by default. A whole
   * number from 1 to 600000; there is no way to switch the limit off.
   */
  requestTimeoutMs?: number;
  /** The clock the refused requests are counted on, in milliseconds. Default: `Date.now`. */
  now?: () => number;
};

/** What every call takes besides what it sends. */
export type CallOptions = {
  /** How long this call may take. A whole number of milliseconds from 1 to 600000. */
  timeoutMs?: number;
  /** Fires when the caller no longer wants the answer. */
  signal?: AbortSignal;
};

/** The calls the bridge makes. See `requests` for what each sends and `Answers` for what it resolves with. */
export type DiscordRest = {
  currentUser(options?: CallOptions): Promise<RestResult<DiscordUser>>;
  currentApplication(options?: CallOptions): Promise<RestResult<DiscordApplication>>;
  gatewayBot(options?: CallOptions): Promise<RestResult<GatewayBot>>;
  guilds(options?: CallOptions): Promise<RestResult<DiscordGuild[]>>;
  channel(channelId: string, options?: CallOptions): Promise<RestResult<DiscordChannel>>;
  createMessage(
    channelId: string,
    body: MessageBody,
    options?: CallOptions & { file?: RestFile },
  ): Promise<RestResult<DiscordMessage>>;
  editMessage(
    channelId: string,
    messageId: string,
    body: MessageBody,
    options?: CallOptions,
  ): Promise<RestResult<DiscordMessage>>;
  deleteMessage(channelId: string, messageId: string, options?: CallOptions): Promise<RestResult<undefined>>;
  addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
    options?: CallOptions,
  ): Promise<RestResult<undefined>>;
  startThread(
    channelId: string,
    messageId: string,
    thread: { name: string; autoArchiveMinutes?: number },
    options?: CallOptions,
  ): Promise<RestResult<DiscordChannel>>;
  modifyThread(
    threadId: string,
    change: { archived?: boolean; locked?: boolean },
    options?: CallOptions,
  ): Promise<RestResult<DiscordChannel>>;
  answerInteraction(
    interactionId: string,
    token: string,
    answer: InteractionAnswer,
    options?: CallOptions,
  ): Promise<RestResult<undefined>>;
};

/**
 * The call whose `fetch` the code that runs at this moment belongs to, by what gives that call up
 * when its request was answered with 421.
 */
const calls = new AsyncLocalStorage<AbortController>();
/** The same for each request of `fetch`, by the object Node makes for the request. */
const callOf = new WeakMap<object, AbortController>();
let watching = false;

/** The object Node made for the request a message of one of its channels is about. */
function requestIn(message: unknown): object | undefined {
  const request = (message as { request?: unknown } | null | undefined)?.request;
  return typeof request === 'object' && request !== null ? request : undefined;
}

/**
 * Listen, once for the life of the process, to what `fetch` reports of its requests, and give up
 * a call whose request was answered with 421 before `fetch` makes that request again.
 *
 * Fetch Standard (HTTP-network-or-cache fetch): a request that was answered with 421 is made
 * again on a new connection, and nothing a caller of `fetch` passes switches that off. measured
 * on Node 26.14 against a server on this machine: every method, with and without a body, two
 * requests for one `fetch`.
 *
 * Node reports on two diagnostics channels: `undici:request:create` when it makes a request, in
 * the asynchronous context of the `fetch` the request is made for, and `undici:request:headers`
 * when the head of the answer has arrived, before `fetch` looks at it. The first says which call
 * a request belongs to, the second gives the call up when the answer is a 421, so that the second
 * request is never made (measured on Node 26.14, also through a proxy on this machine).
 *
 * The call is given up in a microtask, when Node's own code of that moment has run and before
 * `fetch` goes on. Node reports from the middle of its own work, and a signal that fires there
 * can end the process: measured on Node 26.14, one that fires while `fetch` is still setting a
 * request up fails an assertion of Node, which nothing catches.
 */
function watchFetch(): void {
  if (watching) return;
  watching = true;
  subscribe('undici:request:create', (message) => {
    const call = calls.getStore();
    const request = requestIn(message);
    if (call !== undefined && request !== undefined) callOf.set(request, call);
  });
  subscribe('undici:request:headers', (message) => {
    const request = requestIn(message);
    const call = request === undefined ? undefined : callOf.get(request);
    const status = (message as { response?: { statusCode?: unknown } }).response?.statusCode;
    if (call !== undefined && status === MISDIRECTED_STATUS) queueMicrotask(() => call.abort());
  });
}

/** What a request sends as its body, and the content type that has to be named for it. */
function bodyOf(request: RestRequest): { body?: string | FormData; contentType?: string } {
  if (request.body === undefined) return {};
  const { json, file } = request.body;
  if (file === undefined) return { body: json, contentType: 'application/json' };
  // documented: reference (Uploading Files): `payload_json` beside `files[n]`, each file with a
  // file name. The content type of a multipart body names its boundary, which `fetch` chooses.
  // The example of that page gives the part of `payload_json` a content type of its own; a text
  // field of `FormData` has none. recalled, to be measured: Discord reads the part without it.
  const form = new FormData();
  form.set('payload_json', json);
  form.set('files[0]', new Blob([file.data], { type: file.contentType }), file.name);
  return { body: form };
}

/** The bytes of an answer, or `too_large` once more than `MAX_ANSWER_BYTES` have arrived: the rest is not read. */
async function bytesOf(response: Response): Promise<Uint8Array | 'too_large'> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      // Not awaited: the connection is given up, and what it says to that changes nothing.
      reader.cancel().catch(() => {});
      return 'too_large';
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * A REST client for one bot.
 *
 * Nothing is sent until the first call. Throws when the token is not handed in as a function,
 * or the REST base, the User-Agent or the time of a request is not acceptable.
 */
export function createDiscordRest(options: DiscordRestOptions): DiscordRest {
  const readToken = options.token;
  if (typeof readToken !== 'function') {
    throw new Error('the bot token is handed in as a function that returns it');
  }
  const base = resolveRestBase(options.baseUrl);
  const userAgent = resolveUserAgent(options.userAgent);
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!isRequestTimeout(defaultTimeoutMs)) {
    throw new Error('requestTimeoutMs must be a whole number of milliseconds from 1 to 600000');
  }
  const { logger } = options;
  const now = options.now ?? Date.now;
  watchFetch();

  /** When the answers arrived that Discord counts toward a block of the address. */
  let counted: number[] = [];
  /** True from the call that was first held back until a call is sent again. */
  let holding = false;

  /** Whether nothing may be sent now. Says so in the log when that begins. */
  function holdsBack(): boolean {
    counted = stillCounted(counted, now());
    const full = counted.length >= INVALID_REQUEST_CEILING;
    if (full && !holding) {
      try {
        logger.error('discord: no request is sent for now: too many were answered 401, 403 or 429', {
          refused: counted.length,
          withinMs: INVALID_REQUEST_WINDOW_MS,
        });
      } catch {
        // A logger that fails must not turn a call into a rejection.
      }
    }
    holding = full;
    return full;
  }

  /** The token to send, or undefined when the function gave none that can stand in a header. */
  function tokenToSend(): string | undefined {
    try {
      const token: unknown = readToken();
      return isSendableToken(token) ? token : undefined;
    } catch {
      // What the function threw is not passed on: it may hold anything.
      return undefined;
    }
  }

  async function call<D extends Due>(
    route: string,
    build: () => Built<D>,
    callOptions: CallOptions | undefined,
  ): Promise<RestResult<Answers[D]>> {
    let built: Built<D>;
    try {
      built = build();
    } catch {
      const what = 'the request cannot be built from what the call was handed';
      return { ok: false, failure: { route, kind: 'invalid', what } };
    }
    if (!built.ok) return built;
    const { request } = built;
    const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs;
    if (!isRequestTimeout(timeoutMs)) {
      const what = 'the time of the call is not a whole number of milliseconds from 1 to 600000';
      return { ok: false, failure: { route, kind: 'invalid', what } };
    }
    const givenUp = callOptions?.signal ?? undefined;
    if (givenUp !== undefined && !(givenUp instanceof AbortSignal)) {
      return {
        ok: false,
        failure: { route, kind: 'invalid', what: 'the signal of the call is not an AbortSignal' },
      };
    }
    if (givenUp?.aborted === true)
      return { ok: false, failure: { route, kind: 'no_answer', why: 'aborted' } };
    if (holdsBack()) return { ok: false, failure: { route, kind: 'no_answer', why: 'held_back' } };

    const headers: Record<string, string> = { 'user-agent': userAgent };
    const secrets: string[] = request.secret === undefined ? [] : [request.secret];
    if (request.authorized) {
      const token = tokenToSend();
      if (token === undefined) return { ok: false, failure: { route, kind: 'no_token' } };
      // documented: reference (Authentication): `Authorization: Bot <token>`.
      headers.authorization = `Bot ${token}`;
      secrets.push(token);
    }
    const { body, contentType } = bodyOf(request);
    if (contentType !== undefined) headers['content-type'] = contentType;

    const deadline = AbortSignal.timeout(timeoutMs);
    // Fires when the request was answered with 421, which `fetch` would answer by a second request.
    const misdirected = new AbortController();
    const ends = [deadline, misdirected.signal];
    if (givenUp !== undefined) ends.push(givenUp);
    const signal = AbortSignal.any(ends);
    const noAnswer = (): RestResult<Answers[D]> => {
      const why = givenUp?.aborted === true ? 'aborted' : deadline.aborted ? 'timeout' : 'network';
      return { ok: false, failure: { route, kind: 'no_answer', why } };
    };
    let response: Response;
    try {
      response = await calls.run(misdirected, () =>
        fetch(`${base}${request.path}`, {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: 'manual',
          signal,
        }),
      );
    } catch {
      // The 421 is the answer of this call. Nothing of its body was kept.
      if (misdirected.signal.aborted) {
        const answer = { status: MISDIRECTED_STATUS, header: () => null, body: new Uint8Array(0) };
        return readAnswer(request, answer, secrets);
      }
      return noAnswer();
    }
    const answered: Pick<Answer, 'status' | 'header'> = {
      status: response.status,
      header: (name) => response.headers.get(name),
    };
    // Discord counted the answer when it sent it, whatever becomes of its body here.
    if (countsTowardBlock(answered)) counted.push(now());
    let bytes: Uint8Array | 'too_large';
    try {
      bytes = await bytesOf(response);
    } catch {
      return noAnswer();
    }
    return readAnswer(request, { ...answered, body: bytes }, secrets);
  }

  return {
    currentUser: (callOptions) => call(ROUTE.currentUser, () => requests.currentUser(), callOptions),
    currentApplication: (callOptions) =>
      call(ROUTE.currentApplication, () => requests.currentApplication(), callOptions),
    gatewayBot: (callOptions) => call(ROUTE.gatewayBot, () => requests.gatewayBot(), callOptions),
    guilds: (callOptions) => call(ROUTE.guilds, () => requests.guilds(), callOptions),
    channel: (channelId, callOptions) => call(ROUTE.channel, () => requests.channel(channelId), callOptions),
    createMessage: (channelId, body, callOptions) =>
      call(
        ROUTE.createMessage,
        () => requests.createMessage(channelId, body, callOptions?.file),
        callOptions,
      ),
    editMessage: (channelId, messageId, body, callOptions) =>
      call(ROUTE.editMessage, () => requests.editMessage(channelId, messageId, body), callOptions),
    deleteMessage: (channelId, messageId, callOptions) =>
      call(ROUTE.deleteMessage, () => requests.deleteMessage(channelId, messageId), callOptions),
    addReaction: (channelId, messageId, emoji, callOptions) =>
      call(ROUTE.addReaction, () => requests.addReaction(channelId, messageId, emoji), callOptions),
    startThread: (channelId, messageId, thread, callOptions) =>
      call(ROUTE.startThread, () => requests.startThread(channelId, messageId, thread), callOptions),
    modifyThread: (threadId, change, callOptions) =>
      call(ROUTE.modifyThread, () => requests.modifyThread(threadId, change), callOptions),
    answerInteraction: (interactionId, token, answer, callOptions) =>
      call(
        ROUTE.answerInteraction,
        () => requests.answerInteraction(interactionId, token, answer),
        callOptions,
      ),
  };
}
