/**
 * A localhost fake of Slack for tests that run the real Bolt and Web API client: the Web API over
 * HTTP and a Socket Mode WebSocket endpoint, both on one 127.0.0.1 port.
 *
 * Everything the client sends is recorded (request bodies, acknowledgement frames with their time),
 * and every answer can be scripted per method: a rate limit, a platform error, a request that never
 * gets an answer, a connection reset, an answer held back until the test releases it. The socket
 * side can send disconnect frames, close, terminate or go silent.
 *
 * The payload builders in the second half follow Slack's documented shapes with synthetic ids. They
 * were not recorded from a workspace.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';

// ----------------------------------------------------------------------------- identities

/** Synthetic ids used by the fake and by the payload builders. */
export const IDS = {
  owner: 'U0000000001',
  channel: 'C0000000002',
  team: 'T0000000003',
  app: 'A0000000004',
  botUser: 'U0000000005',
  bot: 'B0000000006',
  dm: 'D0000000007',
  otherBotUser: 'U0000000008',
  otherBot: 'B0000000009',
  otherApp: 'A0000000010',
} as const;

/** The fake bot token. Assembled at run time so that no token-shaped literal sits in a file. */
export const BOT_TOKEN = ['xoxb', 'test'].join('-');
/** The fake app-level token, the only one `apps.connections.open` accepts. */
export const APP_TOKEN = ['xapp', 'test'].join('-');

// ----------------------------------------------------------------------------- loopback guard

/** Connection attempts the loopback guard refused. A test asserts that this stays empty. */
export const blockedConnections: { host: string; port: number }[] = [];

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

type ConnectTarget = { local: true } | { local: false; host: string; port: number };

function connectTarget(args: unknown[]): ConnectTarget {
  // net.connect() hands over an internally normalised [options, callback] array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: unknown; host?: unknown; hostname?: unknown; port?: unknown };
    if (typeof options.path === 'string') return { local: true };
    const host = String(options.host ?? options.hostname ?? 'localhost');
    return { local: LOOPBACK_HOSTS.has(host), host, port: Number(options.port) };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { local: true };
  const host = typeof args[1] === 'string' ? args[1] : 'localhost';
  return { local: LOOPBACK_HOSTS.has(host), host, port: Number(first) };
}

let guardInstalled = false;

/**
 * Refuse every outbound TCP connection of this process that is not loopback, before any DNS lookup,
 * and record the attempt. A client that was built without the fake's URL then fails locally instead
 * of reaching the real service. Stays installed for the life of the process.
 */
export function installLoopbackGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const original = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
  const guarded = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (target.local) return original.apply(this, args);
    blockedConnections.push({ host: target.host, port: target.port });
    const error = new Error(`loopback guard refused a connection to ${target.host}:${target.port}`);
    process.nextTick(() => this.destroy(error));
    return this;
  };
  net.Socket.prototype.connect = guarded as typeof net.Socket.prototype.connect;
}

// ----------------------------------------------------------------------------- records

/** One HTTP request as the fake received it. */
export type FakeRequest = {
  /** Milliseconds since the fake was created. */
  t: number;
  httpMethod: string;
  path: string;
  /** Web API method name such as `chat.postMessage`; the path itself for anything outside `/api/`. */
  method: string;
  contentType: string;
  /** Which of the two fake tokens authenticated the request. */
  tokenKind: 'bot' | 'app' | 'none' | 'other';
  rawBody: string;
  /** Body fields exactly as sent: form fields are strings. */
  params: Record<string, unknown>;
  /** The fields whose value was JSON (`blocks`, `files`), parsed. */
  decoded: Record<string, unknown>;
  /** HTTP status answered, or how the request ended without an answer. */
  responded?: number | 'reset' | 'hung';
};

/** What a scripted responder answers. `reset` destroys the connection, `hang` never answers. */
export type FakeResponse = {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
  reset?: boolean;
  hang?: boolean;
};

/** Decides the answer to one request. */
export type Responder = (request: FakeRequest) => FakeResponse;

/** One frame the client sent over the socket. Frames with an `envelopeId` are acknowledgements. */
export type FakeFrame = {
  t: number;
  connId: number;
  envelopeId?: string;
  json: unknown;
};

/** One WebSocket connection, numbered from 1 in the order they were opened. */
export type FakeConnection = {
  id: number;
  openedAt: number;
  closedAt?: number;
  closeCode?: number;
  url: string;
};

type LiveConnection = FakeConnection & { ws: WebSocket; raw: Duplex };

/** Ready-made scripted answers. */
export const answers = {
  /**
   * HTTP 429 as the Web API sends it. `retryAfter` is the value of its `Retry-After` header, a
   * number of seconds on the real service; without it the answer has no such header.
   */
  rateLimited(retryAfter?: number | string): FakeResponse {
    return {
      status: 429,
      headers: retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) },
      json: { ok: false, error: 'ratelimited' },
    };
  },
  /** HTTP 200 with `ok: false` and an error code: a platform error. */
  error(code: string): FakeResponse {
    return { json: { ok: false, error: code } };
  },
  /** An HTTP status other than 200 with an empty body. */
  status(status: number): FakeResponse {
    return { status, text: '' };
  },
  /** The request stays open and is never answered. */
  hang(): FakeResponse {
    return { hang: true };
  },
  /** The connection is destroyed without an answer. */
  reset(): FakeResponse {
    return { reset: true };
  },
};

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tokenKindOf(value: unknown): FakeRequest['tokenKind'] {
  if (value === BOT_TOKEN) return 'bot';
  if (value === APP_TOKEN) return 'app';
  return value === undefined || value === '' ? 'none' : 'other';
}

function parseBody(contentType: string, raw: string): Record<string, unknown> {
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  if (contentType.startsWith('application/json')) {
    const parsed = parseJson(raw);
    return isRecord(parsed) ? parsed : {};
  }
  return {};
}

function decodeJsonFields(params: Record<string, unknown>): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const parsed = parseJson(value);
    if (parsed !== undefined) decoded[key] = parsed;
  }
  return decoded;
}

// ----------------------------------------------------------------------------- the fake

/** A fake Slack workspace with one installed app. Create, `start()`, use, `stop()`. */
export class FakeSlack {
  /** Every HTTP request received, in order. */
  readonly requests: FakeRequest[] = [];
  /** Every frame received from the client, in order. */
  readonly frames: FakeFrame[] = [];
  /** Every frame the fake sent, in order. */
  readonly sent: { t: number; connId: number; frame: Record<string, unknown> }[] = [];
  /** Set to false before the client connects to keep the handshake open: no hello frame is sent. */
  helloOnConnect = true;

  readonly #t0 = performance.now();
  readonly #connections: LiveConnection[] = [];
  readonly #scripted = new Map<string, Responder[]>();
  readonly #handlers = new Map<string, Responder>();
  readonly #held = new Map<string, Promise<void>[]>();
  readonly #waiters = new Set<() => boolean>();
  readonly #sockets = new Set<Duplex>();
  readonly #server: http.Server;
  readonly #wss = new WebSocketServer({ noServer: true });
  #port = 0;
  #tsCounter = 0;
  #fileCounter = 0;

  constructor() {
    this.#server = http.createServer((req, res) => this.#onRequest(req, res));
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    this.#server.on('upgrade', (req, socket, head) => {
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#onSocket(ws, socket, req));
    });
  }

  /** Listen on a free port of 127.0.0.1. */
  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  /** Close every connection and the server. */
  async stop(): Promise<void> {
    for (const connection of this.#connections) connection.ws.terminate();
    this.#wss.close();
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** Milliseconds since the fake was created; the clock of every record. */
  now(): number {
    return Math.round((performance.now() - this.#t0) * 1000) / 1000;
  }

  /** Base URL to give the client as `slackApiUrl`. */
  get apiUrl(): string {
    return `http://127.0.0.1:${this.#port}/api/`;
  }

  /** Every connection ever opened, without the live socket objects. */
  get connections(): FakeConnection[] {
    return this.#connections.map(({ ws: _ws, raw: _raw, ...record }) => record);
  }

  // --------------------------------------------------------------------------- scripting

  /** Answer the next call of `method` with `responder`. Several scripts for one method queue up. */
  script(method: string, responder: Responder): void {
    this.#scripted.set(method, [...(this.#scripted.get(method) ?? []), responder]);
  }

  /** Answer every call of `method` with `responder` once its one-shot scripts are used up. */
  handle(method: string, responder: Responder): void {
    this.#handlers.set(method, responder);
  }

  /**
   * Hold back the answer to the next call of `method`. The call is recorded when it arrives, so
   * `waitForCalls` tells when the client is waiting; the answer, scripted or default, is sent once
   * the returned function is called.
   */
  hold(method: string): () => void {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#held.set(method, [...(this.#held.get(method) ?? []), released]);
    return release;
  }

  // --------------------------------------------------------------------------- what was received

  /** Requests for one Web API method, in order. */
  calls(method: string): FakeRequest[] {
    return this.requests.filter((request) => request.method === method);
  }

  /** Acknowledgement frames received for one envelope. */
  acks(envelopeId: string): FakeFrame[] {
    return this.frames.filter((frame) => frame.envelopeId === envelopeId);
  }

  /** Connections that are open right now. */
  openConnections(): FakeConnection[] {
    return this.connections.filter((connection) => connection.closedAt === undefined);
  }

  /** The acknowledgement of `envelopeId`, or undefined when none arrives within `ms`. */
  waitForAck(envelopeId: string, ms = 3000): Promise<FakeFrame | undefined> {
    return this.#until(() => this.acks(envelopeId)[0], ms);
  }

  /** True once `count` connections have been opened in total, false after `ms`. */
  async waitForConnections(count: number, ms = 10_000): Promise<boolean> {
    return (await this.#until(() => (this.#connections.length >= count ? true : undefined), ms)) === true;
  }

  /** True once connection `connId` has closed, false after `ms`. */
  async waitForClose(connId: number, ms = 5000): Promise<boolean> {
    const closed = (): true | undefined =>
      this.#connection(connId).closedAt === undefined ? undefined : true;
    return (await this.#until(closed, ms)) === true;
  }

  /** True once no connection is open, false after `ms`. */
  async waitForNoConnections(ms = 5000): Promise<boolean> {
    return (await this.#until(() => (this.openConnections().length === 0 ? true : undefined), ms)) === true;
  }

  /** The requests of `method` once at least `count` have arrived, or undefined after `ms`. */
  waitForCalls(method: string, count = 1, ms = 3000): Promise<FakeRequest[] | undefined> {
    return this.#until(() => {
      const calls = this.calls(method);
      return calls.length >= count ? calls : undefined;
    }, ms);
  }

  /**
   * Resolves after a fresh HTTP round trip to the fake. Every frame and request the client had
   * sent before this call has been recorded by then, so "nothing arrived" can be asserted without
   * sleeping.
   */
  async barrier(): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${this.#port}/barrier`, { method: 'POST' });
    await response.text();
  }

  // --------------------------------------------------------------------------- socket control

  /** Send the hello frame that completes the Socket Mode handshake. */
  sendHello(connId?: number): void {
    this.#send(this.#connection(connId), {
      type: 'hello',
      num_connections: this.openConnections().length,
      debug_info: { host: 'applink-fake-1', build_number: 1, approximate_connection_time: 18_060 },
      connection_info: { app_id: IDS.app },
    });
  }

  /**
   * Deliver a Socket Mode envelope and return its envelope id.
   * @param type `events_api` for events, `interactive` for clicks.
   * @param extra Extra envelope fields, for example `{ retry_attempt: 1, retry_reason: 'timeout' }`.
   */
  sendEnvelope(
    type: 'events_api' | 'interactive',
    payload: Record<string, unknown>,
    options: { connId?: number; extra?: Record<string, unknown> } = {},
  ): string {
    const envelopeId = randomUUID();
    const retry = type === 'events_api' ? { retry_attempt: 0, retry_reason: '' } : {};
    this.#send(this.#connection(options.connId), {
      envelope_id: envelopeId,
      payload,
      type,
      accepts_response_payload: type !== 'events_api',
      ...retry,
      ...options.extra,
    });
    return envelopeId;
  }

  /** Send a disconnect frame. `refresh_requested` and `warning` ask the client for a new connection. */
  sendDisconnect(reason: string, connId?: number): void {
    this.#send(this.#connection(connId), {
      type: 'disconnect',
      reason,
      debug_info: { host: 'applink-fake-1' },
    });
  }

  /** Close a connection with a close frame. */
  closeConnection(connId?: number, code = 1000): void {
    this.#connection(connId).ws.close(code);
  }

  /** Destroy a connection without a close frame, as a dropped network path does. */
  terminateConnection(connId?: number): void {
    this.#connection(connId).ws.terminate();
  }

  /**
   * Stop reading from a connection: no pongs, no close handshake, as a sleeping peer behaves.
   * The fake no longer notices when the client gives that connection up, so it stays listed as open.
   */
  silence(connId?: number): void {
    this.#connection(connId).raw.pause();
  }

  // --------------------------------------------------------------------------- internals

  #until<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
    const ready = probe();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const waiter = (): boolean => {
        const value = probe();
        if (value === undefined) return false;
        clearTimeout(timer);
        resolve(value);
        return true;
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        resolve(undefined);
      }, ms);
      this.#waiters.add(waiter);
    });
  }

  #changed(): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter()) this.#waiters.delete(waiter);
    }
  }

  #connection(connId?: number): LiveConnection {
    const connection =
      connId === undefined
        ? this.#connections.findLast((candidate) => candidate.closedAt === undefined)
        : this.#connections[connId - 1];
    if (connection === undefined) {
      throw new Error(`FakeSlack: no open connection (asked for ${connId ?? 'the latest'})`);
    }
    return connection;
  }

  #send(connection: LiveConnection, frame: Record<string, unknown>): void {
    this.sent.push({ t: this.now(), connId: connection.id, frame });
    connection.ws.send(JSON.stringify(frame));
  }

  #onSocket(ws: WebSocket, raw: Duplex, req: IncomingMessage): void {
    const connection: LiveConnection = {
      id: this.#connections.length + 1,
      openedAt: this.now(),
      url: req.url ?? '',
      ws,
      raw,
    };
    this.#connections.push(connection);
    ws.on('message', (data, isBinary) => {
      const json = isBinary ? undefined : parseJson(data.toString());
      const frame: FakeFrame = { t: this.now(), connId: connection.id, json };
      if (isRecord(json) && typeof json.envelope_id === 'string') frame.envelopeId = json.envelope_id;
      this.frames.push(frame);
      this.#changed();
    });
    ws.on('close', (code) => {
      connection.closedAt = this.now();
      connection.closeCode = code;
      this.#changed();
    });
    ws.on('error', () => {});
    if (this.helloOnConnect) this.sendHello(connection.id);
    this.#changed();
  }

  #onRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/barrier') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
        return;
      }
      const request = this.#record(req, url, Buffer.concat(chunks).toString('utf8'));
      const response = this.#responseFor(request, url);
      const held = this.#held.get(request.method)?.shift();
      if (held === undefined) this.#respond(req, res, request, response);
      else held.then(() => this.#respond(req, res, request, response));
      this.#changed();
    });
  }

  #record(req: IncomingMessage, url: URL, rawBody: string): FakeRequest {
    const contentType = req.headers['content-type'] ?? '';
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const params = parseBody(contentType, rawBody);
    const isApi = url.pathname.startsWith('/api/');
    const request: FakeRequest = {
      t: this.now(),
      httpMethod: req.method ?? '',
      path: url.pathname,
      method: isApi ? url.pathname.slice('/api/'.length) : url.pathname,
      contentType,
      tokenKind: bearer === '' ? tokenKindOf(params.token) : tokenKindOf(bearer),
      rawBody,
      params,
      decoded: decodeJsonFields(params),
    };
    this.requests.push(request);
    return request;
  }

  #responseFor(request: FakeRequest, url: URL): FakeResponse {
    const scripted = this.#scripted.get(request.method)?.shift();
    if (scripted !== undefined) return scripted(request);
    const handler = this.#handlers.get(request.method);
    if (handler !== undefined) return handler(request);
    if (url.pathname.startsWith('/upload/')) return { text: `OK - ${request.rawBody.length}` };
    if (!url.pathname.startsWith('/api/')) return { status: 404, text: 'not found' };
    // Like the platform: the app-level token opens connections, the bot token does everything else.
    const expected = request.method === 'apps.connections.open' ? 'app' : 'bot';
    if (request.tokenKind !== expected) return answers.error('invalid_auth');
    return this.#defaultResponse(request);
  }

  #defaultResponse(request: FakeRequest): FakeResponse {
    const { params } = request;
    switch (request.method) {
      case 'auth.test':
        return {
          json: {
            ok: true,
            url: 'https://fake-workspace.invalid/',
            team: 'fake-workspace',
            user: 'bridge',
            team_id: IDS.team,
            user_id: IDS.botUser,
            bot_id: IDS.bot,
            is_enterprise_install: false,
          },
        };
      case 'apps.connections.open': {
        const ticket = this.calls(request.method).length;
        return { json: { ok: true, url: `ws://127.0.0.1:${this.#port}/link?ticket=${ticket}` } };
      }
      case 'chat.postMessage': {
        this.#tsCounter += 1;
        const ts = `1700000000.${String(this.#tsCounter).padStart(6, '0')}`;
        return {
          json: { ok: true, channel: params.channel, ts, message: { type: 'message', ts, bot_id: IDS.bot } },
        };
      }
      case 'chat.update':
        return { json: { ok: true, channel: params.channel, ts: params.ts, text: params.text ?? '' } };
      case 'reactions.add':
        return { json: { ok: true } };
      case 'files.getUploadURLExternal': {
        this.#fileCounter += 1;
        const fileId = `F${String(this.#fileCounter).padStart(10, '0')}`;
        const uploadUrl = `http://127.0.0.1:${this.#port}/upload/${fileId}`;
        return { json: { ok: true, upload_url: uploadUrl, file_id: fileId } };
      }
      case 'files.completeUploadExternal': {
        const files = Array.isArray(request.decoded.files) ? request.decoded.files : [];
        return { json: { ok: true, files: files.filter(isRecord).map((file) => ({ id: file.id })) } };
      }
      default:
        return { json: { ok: false, error: 'unknown_method', req_method: request.method } };
    }
  }

  #respond(req: IncomingMessage, res: ServerResponse, request: FakeRequest, response: FakeResponse): void {
    if (response.reset === true) {
      request.responded = 'reset';
      req.socket.destroy();
      return;
    }
    if (response.hang === true) {
      // Stays open until stop() destroys the socket.
      request.responded = 'hung';
      return;
    }
    const isJson = response.json !== undefined;
    request.responded = response.status ?? 200;
    res.writeHead(request.responded, {
      'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain',
      ...response.headers,
    });
    res.end(isJson ? JSON.stringify(response.json) : (response.text ?? ''));
  }
}

// ----------------------------------------------------------------------------- payload builders

let payloadCounter = 0;

function nextTs(): string {
  payloadCounter += 1;
  return `1700001000.${String(payloadCounter).padStart(6, '0')}`;
}

/** The `blocks` of a message typed as plain text. */
export function richText(text: string): Record<string, unknown>[] {
  return [
    {
      type: 'rich_text',
      block_id: `blk${payloadCounter}`,
      elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
    },
  ];
}

function botProfile(botId: string, appId: string): Record<string, unknown> {
  return {
    id: botId,
    deleted: false,
    name: 'bridge',
    updated: 1_700_000_000,
    app_id: appId,
    team_id: IDS.team,
  };
}

/** The `event_callback` body that Socket Mode carries inside an `events_api` envelope. */
export function eventCallback(event: Record<string, unknown>): Record<string, unknown> {
  payloadCounter += 1;
  return {
    token: 'fake-verification-token',
    team_id: IDS.team,
    context_team_id: IDS.team,
    context_enterprise_id: null,
    api_app_id: IDS.app,
    event,
    type: 'event_callback',
    event_id: `Ev${String(payloadCounter).padStart(10, '0')}`,
    event_time: 1_700_001_000 + payloadCounter,
    authorizations: [
      {
        enterprise_id: null,
        team_id: IDS.team,
        user_id: IDS.botUser,
        is_bot: true,
        is_enterprise_install: false,
      },
    ],
    is_ext_shared_channel: false,
    event_context: `4-fake-${payloadCounter}`,
  };
}

/** A message the owner typed in the direct message with the bot. `extra` overrides any field. */
export function userMessage(
  text = 'hello bridge',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const ts = nextTs();
  return {
    user: IDS.owner,
    type: 'message',
    ts,
    client_msg_id: `00000000-0000-4000-8000-${String(payloadCounter).padStart(12, '0')}`,
    text,
    team: IDS.team,
    blocks: richText(text),
    channel: IDS.dm,
    event_ts: ts,
    channel_type: 'im',
    ...extra,
  };
}

/** A reply of the owner inside the thread that starts at `parentTs`. */
export function threadReply(parentTs: string, text = 'a reply in the thread'): Record<string, unknown> {
  return userMessage(text, { thread_ts: parentTs, parent_user_id: IDS.botUser });
}

/**
 * A message posted through `chat.postMessage` with a bot token: no subtype, `user` is the bot user,
 * `bot_id` is set. The defaults describe the bridge's own app.
 */
export function botMessage(
  options: { botUser?: string; botId?: string; appId?: string; text?: string } = {},
): Record<string, unknown> {
  const { botUser = IDS.botUser, botId = IDS.bot, appId = IDS.app, text = 'reply from a bot' } = options;
  const ts = nextTs();
  return {
    user: botUser,
    type: 'message',
    ts,
    bot_id: botId,
    app_id: appId,
    text,
    team: IDS.team,
    bot_profile: botProfile(botId, appId),
    blocks: richText(text),
    channel: IDS.dm,
    event_ts: ts,
    channel_type: 'im',
  };
}

/** The legacy integration shape: subtype `bot_message`, `bot_id` set, no `user`. */
export function legacyBotMessage(
  botId: string = IDS.otherBot,
  text = 'legacy bot message',
): Record<string, unknown> {
  const ts = nextTs();
  return {
    type: 'message',
    subtype: 'bot_message',
    text,
    ts,
    username: 'integration',
    bot_id: botId,
    channel: IDS.dm,
    event_ts: ts,
    channel_type: 'im',
  };
}

function withoutChannelFields(message: Record<string, unknown>): Record<string, unknown> {
  const { channel: _channel, event_ts: _eventTs, channel_type: _channelType, ...rest } = message;
  return rest;
}

/** The `message_changed` event for `original` after its text became `newText`. */
export function messageChanged(
  original: Record<string, unknown>,
  newText = 'edited text',
): Record<string, unknown> {
  const ts = nextTs();
  return {
    type: 'message',
    subtype: 'message_changed',
    message: {
      ...withoutChannelFields(original),
      text: newText,
      blocks: richText(newText),
      edited: { user: original.user ?? original.bot_id, ts },
      source_team: IDS.team,
      user_team: IDS.team,
    },
    previous_message: withoutChannelFields(original),
    channel: original.channel,
    hidden: true,
    ts,
    event_ts: ts,
    channel_type: original.channel_type,
  };
}

/** The `message_deleted` event for `original`. */
export function messageDeleted(original: Record<string, unknown>): Record<string, unknown> {
  const ts = nextTs();
  return {
    type: 'message',
    subtype: 'message_deleted',
    previous_message: withoutChannelFields(original),
    channel: original.channel,
    hidden: true,
    deleted_ts: original.ts,
    ts,
    event_ts: ts,
    channel_type: original.channel_type,
  };
}

/** A message of the owner that carries one uploaded file. Such messages have no `blocks` when empty. */
export function fileShare(text = ''): Record<string, unknown> {
  const { blocks: _blocks, ...base } = userMessage(text);
  return {
    ...base,
    ...(text === '' ? {} : { blocks: richText(text) }),
    files: [
      {
        id: 'F0000000012',
        created: 1_700_001_000,
        name: 'notes.txt',
        title: 'notes.txt',
        mimetype: 'text/plain',
        filetype: 'text',
        user: IDS.owner,
        size: 12,
        mode: 'snippet',
        url_private: 'https://files.fake-workspace.invalid/files-pri/T0000000003-F0000000012/notes.txt',
      },
    ],
    upload: false,
    display_as_bot: false,
    subtype: 'file_share',
  };
}

/**
 * A `block_actions` payload: a click on a button of a message the bot posted. `actionTs` is the
 * time of the click, a new one for every payload unless it is given: two payloads with the same
 * one are two deliveries of one click.
 */
export function blockActions(
  options: {
    actionId?: string;
    value?: string;
    channel?: string;
    messageTs?: string;
    threadTs?: string;
    user?: string;
    actionTs?: string;
  } = {},
): Record<string, unknown> {
  const {
    actionId = 'approve',
    value = 'ap-0123456789abcdef',
    channel = IDS.dm,
    messageTs = '1700000000.000001',
    threadTs,
    user = IDS.owner,
    actionTs = nextTs(),
  } = options;
  const thread = threadTs === undefined ? {} : { thread_ts: threadTs };
  return {
    type: 'block_actions',
    user: { id: user, username: 'owner', name: 'owner', team_id: IDS.team },
    api_app_id: IDS.app,
    token: 'fake-verification-token',
    container: {
      type: 'message',
      message_ts: messageTs,
      channel_id: channel,
      is_ephemeral: false,
      ...thread,
    },
    trigger_id: `1.${payloadCounter}.fake`,
    team: { id: IDS.team, domain: 'fake-workspace' },
    enterprise: null,
    is_enterprise_install: false,
    channel: { id: channel, name: 'directmessage' },
    message: {
      user: IDS.botUser,
      type: 'message',
      ts: messageTs,
      bot_id: IDS.bot,
      app_id: IDS.app,
      text: 'Approval needed',
      team: IDS.team,
      ...thread,
    },
    state: { values: {} },
    actions: [
      {
        action_id: actionId,
        block_id: 'controls',
        text: { type: 'plain_text', text: 'Approve', emoji: true },
        value,
        style: 'primary',
        type: 'button',
        action_ts: actionTs,
      },
    ],
  };
}
