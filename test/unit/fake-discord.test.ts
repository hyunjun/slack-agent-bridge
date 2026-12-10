import assert from 'node:assert/strict';
import net from 'node:net';
import type { TestContext } from 'node:test';
import { after, describe, it } from 'node:test';
import { WebSocket as PackageSocket } from 'ws';

import type {
  FakeDiscordOptions,
  FakeDispatch,
  FakeFrame,
  FakeResponse,
  HandshakeAnswer,
  InteractionPayload,
  Json,
  MessagePayload,
} from '../fakes/fake-discord.ts';
import {
  ALL_INTENTS,
  API_PREFIX,
  API_VERSION,
  APPLICATION_FLAG,
  AUTO_ARCHIVE_MINUTES,
  answers,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  BUTTON_STYLE,
  CALLBACK_TYPE,
  CHANNEL_TYPE,
  CLOSE,
  CLOSE_WITHOUT_RECONNECT,
  COMPONENT_TYPE,
  DISCORD_EPOCH_MS,
  DiscordWorld,
  discordTime,
  FakeDiscord,
  FIRST_MADE_ID,
  IDS,
  INTENT,
  INTERACTION_CONTEXT,
  INTERACTION_TYPE,
  JSON_ERRORS,
  LIMITS,
  MESSAGE_FLAG,
  MESSAGE_TYPE,
  OP,
  PRIVILEGED_INTENTS,
  ROUTES,
  routeParams,
  snowflakeOf,
  snowflakeTime,
  timeOfDiscord,
} from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';

// The stand-in carries every test of the Discord clients and of the adapter, so its own rules are
// pinned here, each once: what it answers, what it refuses and with which code, what it records, and
// what it sends when something happens in its server. It is driven with the fetch and the WebSocket
// of Node; the two tests that need what those cannot do (a ping of the WebSocket protocol, a reset in
// the middle of a handshake) say so.
installLoopbackGuard();
after(() => {
  assert.deepEqual(blockedConnections, [], 'a test tried to leave the machine');
});

/** No test here waits for real time beyond a few milliseconds; one that hangs is a bug and fails fast. */
const SUITE = { timeout: 20_000 };
/**
 * The moment the clock of every stand-in here stands at, unless a test hands in a clock it moves
 * itself: no rule about time is left to how fast the machine happens to be.
 */
const NOW = 1_800_000_000_000;
const USER_AGENT = 'DiscordBot (https://example.com/stand-in, 0.0.0)';
const EYES = '\u{1F440}';
const CHECK = '✅';
/** The intents a bridge in a server asks for. */
const BRIDGE_INTENTS =
  INTENT.GUILDS |
  INTENT.GUILD_MESSAGES |
  INTENT.GUILD_MESSAGE_REACTIONS |
  INTENT.DIRECT_MESSAGES |
  INTENT.MESSAGE_CONTENT;

// ----------------------------------------------------------------------------- helpers

/** A stand-in that is stopped when the test ends, and that must not have failed inside itself. */
async function setup(t: TestContext, options: FakeDiscordOptions = {}): Promise<FakeDiscord> {
  const fake = await new FakeDiscord({
    heartbeatIntervalMs: 60_000,
    identifyWindowMs: 0,
    now: () => NOW,
    ...options,
  }).start();
  t.after(async () => {
    await fake.stop();
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
  });
  return fake;
}

type Answer = { status: number; headers: Headers; text: string; json: Json; list: Json[] };

type CallOptions = {
  body?: unknown;
  /** The whole Authorization header; null for none. Default: the bot's. */
  authorization?: string | null;
  headers?: Record<string, string>;
  form?: FormData;
  raw?: string;
  signal?: AbortSignal;
};

/** One request to the HTTP API as a bot's client makes it. */
async function call(
  fake: FakeDiscord,
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Answer> {
  const headers: Record<string, string> = { 'user-agent': USER_AGENT, ...options.headers };
  const authorization = options.authorization === undefined ? `Bot ${BOT_TOKEN}` : options.authorization;
  if (authorization !== null) headers.authorization = authorization;
  const init: RequestInit = { method, headers, redirect: 'manual' };
  if (options.signal !== undefined) init.signal = options.signal;
  if (options.form !== undefined) init.body = options.form;
  else if (options.raw !== undefined) init.body = options.raw;
  else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${fake.apiUrl}${path}`, init);
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Json) : {},
    list: Array.isArray(parsed) ? (parsed as Json[]) : [],
  };
}

/** The status and the JSON error code of an answer. */
function refused(answer: Answer): { status: number; code: unknown } {
  return { status: answer.status, code: answer.json.code };
}

function post(fake: FakeDiscord, channel: string, body: unknown): Promise<Answer> {
  return call(fake, 'POST', `/channels/${channel}/messages`, { body });
}

function button(customId: string, label = 'Approve', style: number = BUTTON_STYLE.PRIMARY): Json {
  return { type: COMPONENT_TYPE.BUTTON, style, label, custom_id: customId };
}

function row(...components: Json[]): Json {
  return { type: COMPONENT_TYPE.ACTION_ROW, components };
}

/** The path to the first error of an "Invalid Form Body" answer, as dotted keys. */
function errorPath(answer: Answer): string {
  const keys: string[] = [];
  let at: unknown = answer.json.errors;
  while (typeof at === 'object' && at !== null && !('_errors' in at)) {
    const [key, value] = Object.entries(at)[0] ?? [];
    if (key === undefined) break;
    keys.push(key);
    at = value;
  }
  return keys.join('.');
}

type Payload = { op: number; d: unknown; s: number | null; t: string | null };

/** A plain WebSocket to the stand-in's gateway, with what arrived on it in order. */
type Wire = {
  socket: WebSocket;
  /** The next payload that has not been taken yet; fails when none arrives in time. */
  take(ms?: number): Promise<Payload>;
  /** The next dispatch with this name; what arrives before it is taken and dropped. */
  dispatch(name: string, ms?: number): Promise<Payload>;
  /**
   * Everything that arrived and was not taken yet, once the stand-in has answered a heartbeat sent
   * now: frames keep their order on a socket, so nothing the stand-in sent before is still under way.
   */
  settled(): Promise<Payload[]>;
  send(payload: unknown): void;
  /** Identify, and return READY's data. */
  identify(intents?: number, fields?: Json): Promise<Json>;
  /** The close event, once the socket has closed. */
  closed: Promise<{ code: number; clean: boolean }>;
};

function open(t: TestContext, url: string): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const arrived: Payload[] = [];
    const waiting: (() => void)[] = [];
    let closedWith: (event: { code: number; clean: boolean }) => void = () => {};
    const closed = new Promise<{ code: number; clean: boolean }>((done) => {
      closedWith = done;
    });
    const take = async (ms = 5000): Promise<Payload> => {
      const deadline = Date.now() + ms;
      while (arrived.length === 0) {
        const left = deadline - Date.now();
        if (left <= 0) {
          // A machine that stood still finds the limit passed before it has read what arrived
          // meanwhile: look once more after the event loop has taken its input.
          for (let turns = 0; turns < 4 && arrived.length === 0; turns += 1) {
            await new Promise<void>((turn) => setImmediate(turn));
          }
          if (arrived.length > 0) break;
          throw new Error('no payload arrived in time');
        }
        await new Promise<void>((wake) => {
          const timer = setTimeout(wake, left);
          waiting.push(() => {
            clearTimeout(timer);
            wake();
          });
        });
      }
      return arrived.shift() as Payload;
    };
    const wire: Wire = {
      socket,
      take,
      async dispatch(name, ms = 5000) {
        for (;;) {
          const payload = await take(ms);
          if (payload.op === OP.DISPATCH && payload.t === name) return payload;
        }
      },
      async settled() {
        socket.send(JSON.stringify({ op: OP.HEARTBEAT, d: null }));
        const before: Payload[] = [];
        for (;;) {
          const payload = await take();
          if (payload.op === OP.HEARTBEAT_ACK) return before;
          before.push(payload);
        }
      },
      send: (payload) => socket.send(JSON.stringify(payload)),
      async identify(intents = BRIDGE_INTENTS, fields = {}) {
        wire.send({
          op: OP.IDENTIFY,
          d: {
            token: BOT_TOKEN,
            intents,
            properties: { os: 'test', browser: 'test', device: 'test' },
            ...fields,
          },
        });
        return (await wire.dispatch('READY')).d as Json;
      },
      closed,
    };
    socket.addEventListener('message', (event) => {
      arrived.push(JSON.parse(String(event.data)) as Payload);
      for (const wake of waiting.splice(0)) wake();
    });
    socket.addEventListener('open', () => resolve(wire));
    socket.addEventListener('error', () => reject(new Error(`the socket to ${url} failed`)));
    socket.addEventListener('close', (event) => closedWith({ code: event.code, clean: event.wasClean }));
    t.after(() => socket.close());
  });
}

/** A socket on the stand-in's gateway address with Discord's query, after Hello. */
async function connect(t: TestContext, fake: FakeDiscord, address = fake.gatewayAddress): Promise<Wire> {
  const wire = await open(t, `${address}?v=10&encoding=json`);
  const hello = await wire.take();
  assert.equal(hello.op, OP.HELLO);
  return wire;
}

/** A socket with a session on it. */
async function session(
  t: TestContext,
  fake: FakeDiscord,
  intents = BRIDGE_INTENTS,
): Promise<{ wire: Wire; ready: Json }> {
  const wire = await connect(t, fake);
  const ready = await wire.identify(intents);
  if ((intents & INTENT.GUILDS) !== 0) await wire.dispatch('GUILD_CREATE');
  return { wire, ready };
}

/** What an attempt to open a socket comes to: the stand-in says something on it, or the code it closed with. */
function attempt(url: string): Promise<{ greeted: boolean; code?: number }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.addEventListener('message', () => {
      resolve({ greeted: true });
      socket.close();
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', (event) => resolve({ greeted: false, code: event.code }));
  });
}

/** The value at a path of keys inside a payload; undefined where the path ends early. */
function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

/** Every run of 17 to 20 digits in a value: the ids in it. */
function idsIn(value: unknown): string[] {
  return JSON.stringify(value).match(/(?<![0-9])[0-9]{17,20}(?![0-9])/g) ?? [];
}

// ============================================================================= the numbers

describe('FakeDiscord: the numbers of the protocol', SUITE, () => {
  // The stand-in and its tests speak of these numbers by name, so a slip in one of them would
  // show nowhere else. Each is written out here once, as the documentation has it.
  it('are the opcodes and close codes of the gateway as the documentation lists them', () => {
    // documented: topics/opcodes-and-status-codes (Gateway Opcodes): the thirteen rows of the table.
    assert.deepEqual(OP, {
      DISPATCH: 0,
      HEARTBEAT: 1,
      IDENTIFY: 2,
      PRESENCE_UPDATE: 3,
      VOICE_STATE_UPDATE: 4,
      RESUME: 6,
      RECONNECT: 7,
      REQUEST_GUILD_MEMBERS: 8,
      INVALID_SESSION: 9,
      HELLO: 10,
      HEARTBEAT_ACK: 11,
      REQUEST_SOUNDBOARD_SOUNDS: 31,
      REQUEST_CHANNEL_INFO: 43,
    });
    assert.deepEqual(CLOSE, {
      UNKNOWN_ERROR: 4000,
      UNKNOWN_OPCODE: 4001,
      DECODE_ERROR: 4002,
      NOT_AUTHENTICATED: 4003,
      AUTHENTICATION_FAILED: 4004,
      ALREADY_AUTHENTICATED: 4005,
      INVALID_SEQ: 4007,
      RATE_LIMITED: 4008,
      SESSION_TIMED_OUT: 4009,
      INVALID_SHARD: 4010,
      SHARDING_REQUIRED: 4011,
      INVALID_API_VERSION: 4012,
      INVALID_INTENTS: 4013,
      DISALLOWED_INTENTS: 4014,
    });
    assert.deepEqual([...CLOSE_WITHOUT_RECONNECT].sort(), [4004, 4010, 4011, 4012, 4013, 4014]);
    assert.equal(API_VERSION, 10);
  });

  it('are the intents as the documentation lists them', () => {
    assert.deepEqual(INTENT, {
      GUILDS: 1,
      GUILD_MEMBERS: 2,
      GUILD_MODERATION: 4,
      GUILD_EXPRESSIONS: 8,
      GUILD_INTEGRATIONS: 16,
      GUILD_WEBHOOKS: 32,
      GUILD_INVITES: 64,
      GUILD_VOICE_STATES: 128,
      GUILD_PRESENCES: 256,
      GUILD_MESSAGES: 512,
      GUILD_MESSAGE_REACTIONS: 1024,
      GUILD_MESSAGE_TYPING: 2048,
      DIRECT_MESSAGES: 4096,
      DIRECT_MESSAGE_REACTIONS: 8192,
      DIRECT_MESSAGE_TYPING: 16_384,
      MESSAGE_CONTENT: 32_768,
      GUILD_SCHEDULED_EVENTS: 65_536,
      AUTO_MODERATION_CONFIGURATION: 1_048_576,
      AUTO_MODERATION_EXECUTION: 2_097_152,
      GUILD_MESSAGE_POLLS: 16_777_216,
      DIRECT_MESSAGE_POLLS: 33_554_432,
    });
    assert.equal(ALL_INTENTS, 53_608_447);
    assert.equal(PRIVILEGED_INTENTS, 2 + 256 + 32_768);
  });

  it('are the types and flags of messages, channels, components and clicks as the documentation lists them', () => {
    assert.deepEqual(MESSAGE_FLAG, {
      SUPPRESS_EMBEDS: 4,
      HAS_THREAD: 32,
      EPHEMERAL: 64,
      LOADING: 128,
      SUPPRESS_NOTIFICATIONS: 4096,
      IS_VOICE_MESSAGE: 8192,
      IS_COMPONENTS_V2: 32_768,
    });
    assert.deepEqual(MESSAGE_TYPE, {
      DEFAULT: 0,
      RECIPIENT_ADD: 1,
      RECIPIENT_REMOVE: 2,
      CHANNEL_NAME_CHANGE: 4,
      CHANNEL_PINNED_MESSAGE: 6,
      USER_JOIN: 7,
      THREAD_CREATED: 18,
      REPLY: 19,
      CHAT_INPUT_COMMAND: 20,
      THREAD_STARTER_MESSAGE: 21,
    });
    assert.deepEqual(CHANNEL_TYPE, {
      GUILD_TEXT: 0,
      DM: 1,
      GUILD_CATEGORY: 4,
      GUILD_ANNOUNCEMENT: 5,
      ANNOUNCEMENT_THREAD: 10,
      PUBLIC_THREAD: 11,
      PRIVATE_THREAD: 12,
      GUILD_FORUM: 15,
      GUILD_MEDIA: 16,
    });
    assert.deepEqual(AUTO_ARCHIVE_MINUTES, [60, 1440, 4320, 10_080]);
    assert.deepEqual(COMPONENT_TYPE, {
      ACTION_ROW: 1,
      BUTTON: 2,
      STRING_SELECT: 3,
      USER_SELECT: 5,
      ROLE_SELECT: 6,
      MENTIONABLE_SELECT: 7,
      CHANNEL_SELECT: 8,
      SECTION: 9,
      TEXT_DISPLAY: 10,
      THUMBNAIL: 11,
      MEDIA_GALLERY: 12,
      FILE: 13,
      SEPARATOR: 14,
      CONTAINER: 17,
    });
    assert.deepEqual(BUTTON_STYLE, { PRIMARY: 1, SECONDARY: 2, SUCCESS: 3, DANGER: 4, LINK: 5, PREMIUM: 6 });
    assert.deepEqual(INTERACTION_TYPE, { MESSAGE_COMPONENT: 3 });
    assert.deepEqual(CALLBACK_TYPE, {
      CHANNEL_MESSAGE_WITH_SOURCE: 4,
      DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
      DEFERRED_UPDATE_MESSAGE: 6,
      UPDATE_MESSAGE: 7,
    });
    assert.deepEqual(INTERACTION_CONTEXT, { GUILD: 0, BOT_DM: 1 });
    // documented: resources/application (Application Flags): the ten rows of the table.
    assert.deepEqual(APPLICATION_FLAG, {
      APPLICATION_AUTO_MODERATION_RULE_CREATE_BADGE: 64,
      GATEWAY_PRESENCE: 4096,
      GATEWAY_PRESENCE_LIMITED: 8192,
      GATEWAY_GUILD_MEMBERS: 16_384,
      GATEWAY_GUILD_MEMBERS_LIMITED: 32_768,
      VERIFICATION_PENDING_GUILD_LIMIT: 65_536,
      EMBEDDED: 131_072,
      GATEWAY_MESSAGE_CONTENT: 262_144,
      GATEWAY_MESSAGE_CONTENT_LIMITED: 524_288,
      APPLICATION_COMMAND_BADGE: 8_388_608,
    });
  });

  it('are the sizes and times as the documentation has them', () => {
    assert.deepEqual(LIMITS, {
      content: 2000,
      nonce: 25,
      embeds: 10,
      files: 10,
      fileBytes: 20 * 1024 * 1024,
      requestBytes: 25 * 1024 * 1024,
      reactions: 20,
      rows: 5,
      components: 40,
      textDisplay: 4000,
      buttonsPerRow: 5,
      customId: 100,
      buttonLabel: 80,
      selectOptions: 25,
      threadName: 100,
      gatewayPayloadBytes: 4096,
      gatewaySends: 120,
      gatewaySendsWindowMs: 60_000,
      identifyWindowMs: 5000,
      sessionStarts: 1000,
      sessionStartsWindowMs: 86_400_000,
      interactionDeadlineMs: 3000,
      heartbeatIntervalMs: 45_000,
      nonceWindowMs: 300_000,
    });
  });

  it('are the statuses and texts the stand-in answers for each JSON error code', () => {
    const statuses = Object.fromEntries(
      Object.entries(JSON_ERRORS).map(([code, entry]) => [code, entry.status]),
    );

    assert.deepEqual(statuses, {
      0: 400,
      10003: 404,
      10004: 404,
      10007: 404,
      10008: 404,
      10013: 404,
      10014: 400,
      10062: 404,
      30010: 403,
      30015: 400,
      40005: 413,
      40058: 400,
      40060: 400,
      40333: 403,
      50001: 403,
      50005: 403,
      50006: 400,
      50007: 403,
      50008: 400,
      50013: 403,
      50021: 403,
      50024: 400,
      50033: 400,
      50035: 400,
      50083: 400,
      50109: 400,
      160004: 400,
      160005: 403,
      200001: 400,
    });
    assert.equal(JSON_ERRORS[10008].message, 'Unknown message');
    assert.equal(JSON_ERRORS[50035].message, 'Invalid Form Body');
    assert.equal(JSON_ERRORS[40060].message, 'Interaction has already been acknowledged');
    assert.equal(JSON_ERRORS[10062].message, 'Unknown interaction');
    assert.equal(JSON_ERRORS[200001].message, 'Title was blocked by automatic moderation');
  });

  it('are synthetic where they are ids, and no token stands in a file', () => {
    assert.deepEqual(IDS, {
      guild: '100000000000000001',
      bot: '100000000000000002',
      application: '100000000000000003',
      owner: '100000000000000004',
      otherBot: '100000000000000005',
      otherApplication: '100000000000000006',
      stranger: '100000000000000007',
      webhook: '100000000000000008',
      channel: '100000000000000009',
      otherChannel: '100000000000000010',
      forum: '100000000000000011',
      dm: '100000000000000012',
      role: '100000000000000013',
      botRole: '100000000000000014',
    });
    assert.equal(BOT_TOKEN_PARTS[0], Buffer.from(IDS.bot).toString('base64url'));
    assert.match(BOT_TOKEN, /^[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{38}$/);
  });
});

// ============================================================================= the HTTP API

describe('FakeDiscord: where it listens and who may ask', SUITE, () => {
  it('listens on 127.0.0.1 only, and names its addresses by that', async (t) => {
    const fake = await setup(t);
    const port = new URL(fake.origin).port;

    assert.equal(fake.origin, `http://127.0.0.1:${port}`);
    assert.equal(fake.apiUrl, `http://127.0.0.1:${port}/api/v10`);
    assert.equal(API_PREFIX, '/api/v10');
    assert.equal(fake.gatewayAddress, `ws://127.0.0.1:${port}/gateway/`);
    assert.equal(fake.resumeAddress, `ws://127.0.0.1:${port}/resume`);
    // Nothing answers on the same port of another address of this machine.
    const elsewhere = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: '::1', port: Number(port) });
      socket.once('connect', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'failed'));
    });
    assert.notEqual(elsewhere, 'connected');
  });

  it('hands out its own gateway address and the session start limit the test set', async (t) => {
    const fake = await setup(t);
    fake.setSessionStarts({ remaining: 417, resetAfterMs: 60_000, total: 1000, maxConcurrency: 1 });

    const withToken = await call(fake, 'GET', '/gateway/bot');
    const withoutToken = await call(fake, 'GET', '/gateway', { authorization: null });

    assert.equal(withToken.status, 200);
    assert.equal(withToken.json.url, fake.gatewayAddress);
    assert.equal(withToken.json.shards, 1);
    assert.deepEqual(withToken.json.session_start_limit, {
      total: 1000,
      remaining: 417,
      reset_after: 60_000,
      max_concurrency: 1,
    });
    assert.deepEqual(withoutToken.json, { url: fake.gatewayAddress });
  });

  it('hands out another gateway address when the test sets one', async (t) => {
    const fake = await setup(t);
    fake.gatewayUrl = 'wss://gateway.stand-in.invalid/';

    assert.equal((await call(fake, 'GET', '/gateway/bot')).json.url, 'wss://gateway.stand-in.invalid/');
  });

  it('gives all session starts back once the time to the reset has passed', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    fake.setSessionStarts({ remaining: 3, resetAfterMs: 5000 });

    clock += 4999;
    const before = fake.sessionStartLimit;
    clock += 1;
    const after = fake.sessionStartLimit;

    assert.deepEqual(before, { total: 1000, remaining: 3, reset_after: 1, max_concurrency: 1 });
    assert.deepEqual(after, {
      total: 1000,
      remaining: 1000,
      reset_after: 24 * 60 * 60 * 1000,
      max_concurrency: 1,
    });
  });

  it('answers 401 to a request without the bot token, to another token and to another scheme', async (t) => {
    const fake = await setup(t);

    const none = await call(fake, 'GET', '/users/@me', { authorization: null });
    const other = await call(fake, 'GET', '/users/@me', { authorization: 'Bot not-the-token' });
    const scheme = await call(fake, 'GET', '/users/@me', { authorization: `Bearer ${BOT_TOKEN}` });
    const bare = await call(fake, 'GET', '/users/@me', { authorization: BOT_TOKEN });

    for (const answer of [none, other, scheme, bare]) {
      assert.deepEqual(answer.json, { message: '401: Unauthorized', code: 0 });
      assert.equal(answer.status, 401);
    }
    assert.deepEqual(
      fake.requests.map((request) => [request.authScheme, request.tokenKind]),
      [
        ['', 'none'],
        ['Bot', 'other'],
        ['Bearer', 'bot'],
        ['', 'bot'],
      ],
    );
  });

  it('accepts the token a test hands it in place of its own', async (t) => {
    const fake = await setup(t, { token: 'another.token.entirely' });

    assert.equal((await call(fake, 'GET', '/users/@me')).status, 401);
    assert.equal(
      (await call(fake, 'GET', '/users/@me', { authorization: 'Bot another.token.entirely' })).status,
      200,
    );
    fake.botToken = BOT_TOKEN;
    assert.equal((await call(fake, 'GET', '/users/@me')).status, 200);
  });

  it('refuses a request whose User-Agent is not of the form Discord asks for', async (t) => {
    const fake = await setup(t);

    const plain = await call(fake, 'GET', '/users/@me', { headers: { 'user-agent': 'node' } });
    const withMore = await call(fake, 'GET', '/users/@me', {
      headers: { 'user-agent': `${USER_AGENT} Node/26` },
    });
    fake.requireUserAgent = false;
    const unasked = await call(fake, 'GET', '/users/@me', { headers: { 'user-agent': 'node' } });

    assert.deepEqual(refused(plain), { status: 403, code: 40333 });
    assert.equal(withMore.status, 200);
    assert.equal(unasked.status, 200);
  });

  it('answers 404 outside the REST base and for a route it has not, and 405 for another method', async (t) => {
    const fake = await setup(t);

    const outside = await fetch(`${fake.origin}/users/@me`, {
      headers: { authorization: `Bot ${BOT_TOKEN}`, 'user-agent': USER_AGENT },
    });
    const otherVersion = await fetch(`${fake.origin}/api/v9/users/@me`, {
      headers: { authorization: `Bot ${BOT_TOKEN}`, 'user-agent': USER_AGENT },
    });
    const unknown = await call(fake, 'GET', '/voice/regions');
    const otherMethod = await call(fake, 'DELETE', '/users/@me');

    assert.equal(outside.status, 404);
    assert.equal(otherVersion.status, 404);
    assert.deepEqual(refused(unknown), { status: 404, code: 0 });
    assert.deepEqual(otherMethod.json, { message: '405: Method Not Allowed', code: 0 });
    assert.equal(otherMethod.status, 405);
    assert.deepEqual(
      fake.requests.map((request) => [request.inApi, request.path, request.route]),
      [
        [false, '/users/@me', ''],
        [false, '/api/v9/users/@me', ''],
        [true, '/voice/regions', ''],
        [true, '/users/@me', ''],
      ],
    );
    assert.deepEqual(fake.calls(ROUTES.currentUser), []);
  });

  it('refuses a body that is no JSON with 50109 and a content type the API does not take with 50035', async (t) => {
    const fake = await setup(t);
    const path = `/channels/${IDS.channel}/messages`;

    const broken = await call(fake, 'POST', path, {
      raw: '{"content": ',
      headers: { 'content-type': 'application/json' },
    });
    const plain = await call(fake, 'POST', path, { raw: 'hello', headers: { 'content-type': 'text/plain' } });

    assert.deepEqual(refused(broken), { status: 400, code: 50109 });
    assert.deepEqual(refused(plain), { status: 400, code: 50035 });
    assert.deepEqual(
      fake.requests.map((request) => request.bodyProblem),
      ['json', 'type'],
    );
    assert.deepEqual(fake.world.botMessages(), []);
  });

  it('names the time of its own clock in the Date header of every answer, in whole seconds, whatever the answer says', async (t) => {
    let clock = NOW + 999;
    const fake = await setup(t, { now: () => clock });
    fake.script(ROUTES.currentApplication, () => answers.serverError(503));

    const taken = await call(fake, 'GET', '/users/@me');
    const refusedToken = await call(fake, 'GET', '/users/@me', { authorization: 'Bot not-the-token' });
    const unknown = await call(fake, 'GET', `/channels/${String(FIRST_MADE_ID + 900n)}`);
    const failed = await call(fake, 'GET', '/applications/@me');
    const outside = await fetch(`${fake.origin}/nowhere`);
    await outside.text();
    clock += 86_400_000;
    const aDayLater = await call(fake, 'GET', '/gateway/bot');

    assert.equal(new Date(NOW).toUTCString(), 'Fri, 15 Jan 2027 08:00:00 GMT');
    assert.deepEqual(
      [taken, refusedToken, unknown, failed].map((answer) => [answer.status, answer.headers.get('date')]),
      [
        [200, 'Fri, 15 Jan 2027 08:00:00 GMT'],
        [401, 'Fri, 15 Jan 2027 08:00:00 GMT'],
        [404, 'Fri, 15 Jan 2027 08:00:00 GMT'],
        [503, 'Fri, 15 Jan 2027 08:00:00 GMT'],
      ],
    );
    assert.equal(outside.headers.get('date'), 'Fri, 15 Jan 2027 08:00:00 GMT');
    assert.equal(aDayLater.headers.get('date'), 'Sat, 16 Jan 2027 08:00:00 GMT');
    // The record of an answer holds the header as it was sent.
    assert.equal(fake.requests[0]?.response?.headers.date, 'Fri, 15 Jan 2027 08:00:00 GMT');
  });

  it('sends no Date header when the test says so, and keeps the one a scripted answer names', async (t) => {
    const fake = await setup(t);
    fake.script(ROUTES.currentUser, (_request, next) =>
      next().then((answer) => ({ ...answer, headers: { ...answer.headers, Date: 'yesterday' } })),
    );

    const scripted = await call(fake, 'GET', '/users/@me');
    fake.sendsDate = false;
    const without = await call(fake, 'GET', '/users/@me');
    const refusedToken = await call(fake, 'GET', '/users/@me', { authorization: null });
    fake.script(ROUTES.currentUser, () => answers.json(200, {}, { date: 'Thu, 01 Jan 1970 00:00:00 GMT' }));
    const named = await call(fake, 'GET', '/users/@me');

    assert.equal(scripted.headers.get('date'), 'yesterday');
    assert.deepEqual([without.status, without.headers.get('date')], [200, null]);
    assert.deepEqual([refusedToken.status, refusedToken.headers.get('date')], [401, null]);
    assert.equal(named.headers.get('date'), 'Thu, 01 Jan 1970 00:00:00 GMT');
  });

  it('sends no Date header for a clock that names no time a date can say', async (t) => {
    for (const time of [Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1]) {
      // Snowflakes that count: the model reads its clock for no id here.
      const fake = await setup(t, { now: () => time });
      const answer = await call(fake, 'GET', '/users/@me');
      assert.deepEqual([answer.status, answer.headers.get('date')], [200, null], String(time));
    }
  });
});

describe('FakeDiscord: who the bot is and where', SUITE, () => {
  it('answers the bot, its application, its server and the channels of that server', async (t) => {
    const fake = await setup(t);

    fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a thread is not in the list of channels');
    const user = await call(fake, 'GET', '/users/@me');
    const application = await call(fake, 'GET', '/applications/@me');
    const guilds = await call(fake, 'GET', '/users/@me/guilds?with_counts=true');
    const guild = await call(fake, 'GET', `/guilds/${IDS.guild}`);
    const channels = await call(fake, 'GET', `/guilds/${IDS.guild}/channels`);

    assert.equal(user.json.id, IDS.bot);
    assert.equal(user.json.bot, true);
    assert.equal(application.json.id, IDS.application);
    assert.equal((application.json.owner as Json).id, IDS.owner);
    assert.equal((application.json.bot as Json).id, IDS.bot);
    assert.equal(application.json.flags, APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED);
    assert.equal(application.json.flags_new, String(APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED));
    assert.equal(application.json.interactions_endpoint_url, null);
    assert.deepEqual(
      guilds.list.map((entry) => [entry.id, entry.approximate_member_count]),
      [[IDS.guild, 4]],
    );
    assert.equal(guild.json.id, IDS.guild);
    assert.equal(guild.json.owner_id, IDS.owner);
    assert.deepEqual(
      channels.list.map((channel) => [channel.id, channel.type, channel.guild_id]),
      [
        [IDS.channel, CHANNEL_TYPE.GUILD_TEXT, IDS.guild],
        [IDS.otherChannel, CHANNEL_TYPE.GUILD_TEXT, IDS.guild],
        [IDS.forum, CHANNEL_TYPE.GUILD_FORUM, IDS.guild],
      ],
    );
  });

  it('shows in the application what the test switched in the Developer Portal', async (t) => {
    const fake = await setup(t);
    fake.world.privilegedIntents = 0;
    fake.world.interactionsEndpointUrl = 'https://example.com/interactions';

    const application = await call(fake, 'GET', '/applications/@me');

    fake.world.privilegedIntents = INTENT.GUILD_MEMBERS | INTENT.MESSAGE_CONTENT;
    const withTwo = await call(fake, 'GET', '/applications/@me');
    fake.world.privilegedIntents = PRIVILEGED_INTENTS;
    const withAll = await call(fake, 'GET', '/applications/@me');

    assert.deepEqual([application.json.flags, application.json.flags_new], [0, '0']);
    assert.equal(application.json.interactions_endpoint_url, 'https://example.com/interactions');
    assert.equal(
      withTwo.json.flags,
      APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED | APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED,
    );
    // documented: resources/application (Application Flags): a bot in under 100 servers shows each
    // switch as the flag whose name ends in LIMITED, and never as the flag of a bot in more.
    const limited =
      APPLICATION_FLAG.GATEWAY_PRESENCE_LIMITED |
      APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED |
      APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
    assert.deepEqual([withAll.json.flags, withAll.json.flags_new], [limited, String(limited)]);
  });

  it('shows the flags of the application as null, or not at all, when the test says so', async (t) => {
    const fake = await setup(t);
    const shown = async (): Promise<[boolean, unknown, boolean, unknown]> => {
      const { json } = await call(fake, 'GET', '/applications/@me');
      return ['flags' in json, json.flags, 'flags_new' in json, json.flags_new];
    };
    const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;

    const set = await shown();
    fake.world.applicationFlagsShown = 'null';
    const asNull = await shown();
    fake.world.applicationFlagsShown = 'missing';
    const missing = await shown();

    assert.deepEqual(set, [true, LIMITED, true, String(LIMITED)]);
    assert.deepEqual(asNull, [true, null, true, null]);
    assert.deepEqual(missing, [false, undefined, false, undefined]);
    // What the switch of the Developer Portal says is the same all along: only the answer leaves it out.
    assert.equal(fake.world.applicationFlags(), LIMITED);
  });

  it('shows in the application whether anybody may add the bot: nobody but its owner, unless the test switched Public Bot on', async (t) => {
    // documented: resources/application (Application Structure): `bot_public`, "When `false`, only
    // the app owner can add the app to guilds".
    const fake = await setup(t);

    const asMade = await call(fake, 'GET', '/applications/@me');
    fake.world.botPublic = true;
    const switchedOn = await call(fake, 'GET', '/applications/@me');

    assert.equal(asMade.json.bot_public, false);
    assert.equal(switchedOn.json.bot_public, true);
  });

  it('shows in the application whether the bot joins a server only through the full code grant: it does not, unless the test switched Requires OAuth2 Code Grant on', async (t) => {
    // documented: resources/application (Application Structure): `bot_require_code_grant`, "When
    // `true`, the app's bot will only join upon completion of the full OAuth2 code grant flow".
    const fake = await setup(t);

    const asMade = await call(fake, 'GET', '/applications/@me');
    fake.world.botRequiresCodeGrant = true;
    const switchedOn = await call(fake, 'GET', '/applications/@me');

    assert.equal(asMade.json.bot_require_code_grant, false);
    assert.equal(switchedOn.json.bot_require_code_grant, true);
    // It is a switch of its own: whether anybody may add the bot stays as it was.
    assert.deepEqual([asMade.json.bot_public, switchedOn.json.bot_public], [false, false]);
  });

  it('names who owns the application: the owner of the bridge, another person, a team with its owner and its members, or nobody', async (t) => {
    // documented: resources/application (Application Structure): `owner?`, "Partial user object for
    // the owner of the app", and `team`, "If the app belongs to a team, this will be a list of the
    // members of that team"; topics/teams (Team Object, Team Member Object, Membership State Enum);
    // resources/user (User Flags): `1 << 10`, "User is a team".
    const fake = await setup(t);
    const TEAM = String(FIRST_MADE_ID + 700n);
    const shown = async (): Promise<Json> => (await call(fake, 'GET', '/applications/@me')).json;

    const asMade = await shown();
    fake.world.applicationOwner = { user: IDS.stranger };
    const ofAnother = await shown();
    fake.world.applicationOwner = { team: TEAM, owner: IDS.stranger, members: [IDS.owner] };
    const ofATeam = await shown();
    fake.world.applicationOwner = 'unnamed';
    const ofNobody = await shown();

    assert.deepEqual([(asMade.owner as Json).id, asMade.team], [IDS.owner, null]);
    assert.deepEqual(asMade.owner, JSON.parse(JSON.stringify(fake.world.userJson(fake.world.ownerUser))));
    assert.deepEqual([(ofAnother.owner as Json).id, ofAnother.team], [IDS.stranger, null]);

    // The owner of an application of a team is the team, written as a user that is no person.
    assert.deepEqual(
      [(ofATeam.owner as Json).id, (ofATeam.owner as Json).flags, (ofATeam.owner as Json).bot],
      [TEAM, 1 << 10, undefined],
    );
    const team = ofATeam.team as Json;
    assert.deepEqual([team.id, team.owner_user_id], [TEAM, IDS.stranger]);
    assert.deepEqual(
      (team.members as Json[]).map((member) => [
        (member.user as Json).id,
        member.team_id,
        member.membership_state,
        member.role,
      ]),
      [
        // The owner of a team has no role of its own: the team names that user as its owner.
        [IDS.stranger, TEAM, 2, 'admin'],
        [IDS.owner, TEAM, 2, 'developer'],
      ],
    );

    assert.deepEqual(['owner' in ofNobody, ofNobody.team], [false, null]);
    // Whoever owns it, the application is the same one and the bot is its bot.
    for (const application of [asMade, ofAnother, ofATeam, ofNobody]) {
      assert.deepEqual(
        [application.id, (application.bot as Json).id, application.bot_public],
        [IDS.application, IDS.bot, false],
      );
    }
  });

  it('refuses to name an owner of the application it does not know', async (t) => {
    const fake = await setup(t);
    const nobody = String(FIRST_MADE_ID + 900n);

    fake.world.applicationOwner = { user: nobody };
    assert.throws(() => fake.world.applicationJson(), /the stand-in knows no user/);
    fake.world.applicationOwner = { team: String(FIRST_MADE_ID + 700n), owner: IDS.owner, members: [nobody] };
    assert.throws(() => fake.world.applicationJson(), /the stand-in knows no user/);
  });

  it('lists the role Discord manages for the bot among the roles of the server: named as the bot, with the bot in its tags', async (t) => {
    // documented: topics/permissions (Role Structure): `managed`, "whether this role is managed by
    // an integration", and `tags`; (Role Tags Structure): `bot_id`, "the id of the bot this role
    // belongs to".
    const fake = await setup(t);

    const guild = await call(fake, 'GET', `/guilds/${IDS.guild}`);

    const roles = guild.json.roles as Json[];
    assert.deepEqual(
      roles.map((role) => [role.id, role.name, role.managed, role.mentionable, role.position, role.tags]),
      [
        [IDS.guild, '@everyone', false, false, 0, undefined],
        [IDS.role, 'operators', false, true, 1, undefined],
        [IDS.botRole, 'bridge-bot', true, false, 2, { bot_id: IDS.bot }],
      ],
    );
    assert.equal(fake.world.bot.username, 'bridge-bot');
    // A role that belongs to nobody carries no tags at all, as an optional field is left out.
    assert.deepEqual(
      roles.map((role) => 'tags' in role),
      [false, false, true],
    );
    // The other fields are those of every role.
    for (const role of roles) {
      const { tags: _tags, ...rest } = role;
      assert.deepEqual(Object.keys(rest).sort(), [
        'color',
        'colors',
        'flags',
        'hoist',
        'id',
        'managed',
        'mentionable',
        'name',
        'permissions',
        'position',
      ]);
    }
  });

  it('answers a channel, a thread with the bot as its member, and the direct-message channel', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, {
      body: { name: 'task' },
    });

    const channel = await call(fake, 'GET', `/channels/${IDS.channel}`);
    const thread = await call(fake, 'GET', `/channels/${source.id}`);
    const dm = await call(fake, 'POST', '/users/@me/channels', { body: { recipient_id: IDS.owner } });
    const dmAgain = await call(fake, 'GET', `/channels/${IDS.dm}`);

    assert.equal(channel.json.name, 'machine-one');
    assert.equal(thread.json.type, CHANNEL_TYPE.PUBLIC_THREAD);
    assert.equal(thread.json.parent_id, IDS.channel);
    assert.equal((thread.json.member as Json).user_id, IDS.bot);
    assert.equal(dm.json.id, IDS.dm);
    assert.equal(dm.json.type, CHANNEL_TYPE.DM);
    assert.deepEqual(
      (dm.json.recipients as Json[]).map((user) => user.id),
      [IDS.owner],
    );
    assert.deepEqual(dmAgain.json, dm.json);
  });

  it('refuses what is not there with the code of its kind', async (t) => {
    const fake = await setup(t);
    const nobody = String(FIRST_MADE_ID + 900n);

    assert.deepEqual(refused(await call(fake, 'GET', `/guilds/${nobody}`)), { status: 404, code: 10004 });
    assert.deepEqual(refused(await call(fake, 'GET', `/channels/${nobody}`)), { status: 404, code: 10003 });
    assert.deepEqual(refused(await post(fake, nobody, { content: 'x' })), { status: 404, code: 10003 });
    assert.deepEqual(refused(await call(fake, 'GET', `/channels/${IDS.channel}/messages/${nobody}`)), {
      status: 404,
      code: 10008,
    });
    assert.deepEqual(
      refused(await call(fake, 'POST', '/users/@me/channels', { body: { recipient_id: nobody } })),
      {
        status: 400,
        code: 50033,
      },
    );
    assert.equal(JSON_ERRORS[10003].message, 'Unknown channel');
  });
});

// ============================================================================= messages

describe('FakeDiscord: messages', SUITE, () => {
  it('creates a message from JSON, returns it, and keeps flags, components and allowed_mentions as sent', async (t) => {
    const fake = await setup(t);
    const body = {
      content: `<@${IDS.owner}> approval needed`,
      flags: MESSAGE_FLAG.SUPPRESS_EMBEDS | MESSAGE_FLAG.SUPPRESS_NOTIFICATIONS,
      components: [row(button('approve:1'), button('deny:1', 'Deny', BUTTON_STYLE.DANGER))],
      allowed_mentions: { parse: [], users: [IDS.owner] },
    };

    const created = await post(fake, IDS.channel, body);

    assert.equal(created.status, 200);
    assert.equal(created.json.channel_id, IDS.channel);
    assert.equal((created.json.author as Json).id, IDS.bot);
    assert.equal(created.json.type, MESSAGE_TYPE.DEFAULT);
    assert.equal(created.json.edited_timestamp, null);
    assert.deepEqual(
      (created.json.mentions as Json[]).map((user) => user.id),
      [IDS.owner],
    );
    const kept = fake.world.message(created.json.id as string);
    assert.ok(kept !== undefined);
    assert.equal(kept.flags, body.flags);
    assert.deepEqual(kept.components, body.components);
    assert.deepEqual(kept.allowedMentions, body.allowed_mentions);
    assert.deepEqual(kept.sent, [{ kind: 'create', body }]);
    assert.deepEqual(fake.world.botMessages(), [kept]);
  });

  it('leaves out of a new message the flags a bot may not set', async (t) => {
    const fake = await setup(t);

    const created = await post(fake, IDS.channel, {
      content: 'x',
      flags: MESSAGE_FLAG.EPHEMERAL | MESSAGE_FLAG.HAS_THREAD | MESSAGE_FLAG.SUPPRESS_EMBEDS,
    });

    assert.equal(created.json.flags, MESSAGE_FLAG.SUPPRESS_EMBEDS);
  });

  it('creates a message from a multipart body with payload_json and files[n], and serves the files', async (t) => {
    const fake = await setup(t);
    const form = new FormData();
    form.set(
      'payload_json',
      JSON.stringify({
        content: 'the answer is attached',
        attachments: [{ id: 0, filename: 'answer.md', description: 'the whole answer' }, { id: 1 }],
      }),
    );
    form.set('files[0]', new Blob(['# Answer\n'], { type: 'text/markdown' }), 'upload.md');
    form.set(
      'files[1]',
      new Blob([new Uint8Array([0, 255, 7])], { type: 'application/octet-stream' }),
      'raw.bin',
    );

    const created = await call(fake, 'POST', `/channels/${IDS.channel}/messages`, { form });

    assert.equal(created.status, 200);
    const attachments = created.json.attachments as Json[];
    assert.deepEqual(
      attachments.map((file) => [file.filename, file.size, file.content_type, file.description]),
      [
        ['answer.md', 9, 'text/markdown', 'the whole answer'],
        ['raw.bin', 3, 'application/octet-stream', undefined],
      ],
    );
    const [request] = fake.calls(ROUTES.createMessage);
    assert.ok(request !== undefined);
    assert.match(request.contentType, /^multipart\/form-data/);
    assert.deepEqual((request.body as Json).content, 'the answer is attached');
    assert.deepEqual(
      request.files.map((file) => [file.field, file.filename, file.contentType, [...file.bytes]]),
      [
        ['files[0]', 'upload.md', 'text/markdown', [...Buffer.from('# Answer\n')]],
        ['files[1]', 'raw.bin', 'application/octet-stream', [0, 255, 7]],
      ],
    );
    const address = String(attachments[0]?.url);
    assert.ok(address.startsWith(`${fake.origin}/attachments/${IDS.channel}/`), address);
    const file = await fetch(address);
    assert.equal(file.headers.get('content-type'), 'text/markdown');
    assert.equal(await file.text(), '# Answer\n');
  });

  it('edits with a multipart body: new files are added, and of the old ones those the body lists stay', async (t) => {
    const fake = await setup(t);
    const path = `/channels/${IDS.channel}/messages`;
    const form = (payload: unknown, files: Record<string, string>): FormData => {
      const body = new FormData();
      body.set('payload_json', JSON.stringify(payload));
      for (const [index, name] of Object.keys(files).entries()) {
        body.set(`files[${index}]`, new Blob([files[name] ?? ''], { type: 'text/plain' }), name);
      }
      return body;
    };
    const names = (answer: Answer): unknown[] =>
      (answer.json.attachments as Json[]).map((file) => file.filename);
    const created = await call(fake, 'POST', path, {
      form: form({ content: 'two files' }, { 'a.txt': 'a', 'b.txt': 'b' }),
    });
    const first = (created.json.attachments as Json[])[0]?.id;
    const message = `${path}/${created.json.id}`;

    const replaced = await call(fake, 'PATCH', message, {
      form: form({ attachments: [{ id: first }, { id: 0, filename: 'c.txt' }] }, { 'upload.txt': 'c' }),
    });
    const appended = await call(fake, 'PATCH', message, { form: form({}, { 'd.txt': 'd' }) });
    const emptied = await call(fake, 'PATCH', message, { body: { attachments: [] } });

    assert.deepEqual(names(created), ['a.txt', 'b.txt']);
    assert.deepEqual(names(replaced), ['a.txt', 'c.txt']);
    assert.deepEqual(names(appended), ['a.txt', 'c.txt', 'd.txt']);
    assert.deepEqual(names(emptied), []);
    assert.equal(emptied.json.content, 'two files');
    assert.deepEqual(
      fake.calls(ROUTES.editMessage).map((request) => request.files.map((file) => file.filename)),
      [['upload.txt'], ['d.txt'], []],
    );
  });

  it('takes the fields of a multipart body without payload_json as they are', async (t) => {
    const fake = await setup(t);
    const form = new FormData();
    form.set('content', 'plain fields');

    const created = await call(fake, 'POST', `/channels/${IDS.channel}/messages`, { form });

    assert.equal(created.json.content, 'plain fields');
    assert.deepEqual(fake.requests[0]?.form, { content: 'plain fields' });
  });

  it('takes payload_json as the example of the documentation writes it, with a content type of its own', async (t) => {
    // documented: reference (Uploading Files): the example gives the part of payload_json the
    // header Content-Type: application/json, and the file a name and a type.
    const fake = await setup(t);
    const payload = { content: 'Hello, World!', attachments: [{ id: 0, filename: 'myfilename.txt' }] };
    const raw = [
      '--boundary',
      'Content-Disposition: form-data; name="payload_json"',
      'Content-Type: application/json',
      '',
      JSON.stringify(payload),
      '--boundary',
      'Content-Disposition: form-data; name="files[0]"; filename="myfilename.txt"',
      'Content-Type: text/plain',
      '',
      'the text of the file',
      '--boundary--',
      '',
    ].join('\r\n');

    const created = await call(fake, 'POST', `/channels/${IDS.channel}/messages`, {
      raw,
      headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
    });

    assert.equal(created.status, 200);
    assert.equal(created.json.content, 'Hello, World!');
    const [request] = fake.calls(ROUTES.createMessage);
    assert.deepEqual(request?.body, payload);
    assert.deepEqual(
      request?.files.map((file) => [file.field, file.filename, Buffer.from(file.bytes).toString('utf8')]),
      [['files[0]', 'myfilename.txt', 'the text of the file']],
    );
  });

  it('gets a message, lists the newest first, edits and deletes', async (t) => {
    const fake = await setup(t);
    const first = await post(fake, IDS.channel, { content: 'one' });
    const second = await post(fake, IDS.channel, { content: 'two' });
    const third = fake.owner.post(IDS.channel, 'three');
    const path = `/channels/${IDS.channel}/messages`;

    const got = await call(fake, 'GET', `${path}/${first.json.id}`);
    const listed = await call(fake, 'GET', `${path}?limit=2`);
    const after = await call(fake, 'GET', `${path}?after=${first.json.id}`);
    const before = await call(fake, 'GET', `${path}?before=${third.id}&limit=1`);
    const edited = await call(fake, 'PATCH', `${path}/${first.json.id}`, {
      body: { content: 'one, edited' },
    });
    const deleted = await call(fake, 'DELETE', `${path}/${second.json.id}`);
    const gone = await call(fake, 'GET', `${path}/${second.json.id}`);

    assert.equal(got.json.content, 'one');
    assert.deepEqual(
      listed.list.map((message) => message.content),
      ['three', 'two'],
    );
    assert.deepEqual(
      after.list.map((message) => message.content),
      ['three', 'two'],
    );
    assert.deepEqual(
      before.list.map((message) => message.content),
      ['two'],
    );
    assert.equal(edited.json.content, 'one, edited');
    assert.notEqual(edited.json.edited_timestamp, null);
    assert.equal(deleted.status, 204);
    assert.equal(deleted.text, '');
    assert.deepEqual(refused(gone), { status: 404, code: 10008 });
    assert.equal(fake.world.message(second.json.id as string)?.deleted, true);
    assert.deepEqual(
      fake.world.botMessages().map((message) => message.content),
      ['one, edited'],
    );
  });

  it('lists fifty messages unless asked, a hundred at most, and those around one', async (t) => {
    const fake = await setup(t);
    const posted = Array.from({ length: 120 }, (_, index) =>
      fake.owner.post(IDS.channel, `message ${index}`),
    );
    const path = `/channels/${IDS.channel}/messages`;
    const contents = (answer: Answer): unknown[] => answer.list.map((message) => message.content);

    const byDefault = await call(fake, 'GET', path);
    const many = await call(fake, 'GET', `${path}?limit=500`);
    const around = await call(fake, 'GET', `${path}?around=${posted[60]?.id}&limit=5`);

    assert.equal(byDefault.list.length, 50);
    assert.deepEqual(contents(byDefault).slice(0, 2), ['message 119', 'message 118']);
    assert.equal(many.list.length, 100);
    assert.deepEqual(contents(around), [
      'message 62',
      'message 61',
      'message 60',
      'message 59',
      'message 58',
    ]);
  });

  it('shows the reactions of a message, and whether the bot is among those who reacted', async (t) => {
    const fake = await setup(t);
    const message = fake.owner.post(IDS.channel, 'well done');
    fake.owner.react(message, CHECK);
    fake.stranger.react(message, CHECK);
    const own = `/channels/${IDS.channel}/messages/${message.id}/reactions/${encodeURIComponent(EYES)}/@me`;
    await call(fake, 'PUT', own);

    const got = await call(fake, 'GET', `/channels/${IDS.channel}/messages/${message.id}`);

    assert.deepEqual(
      (got.json.reactions as Json[]).map((reaction) => [reaction.emoji, reaction.count, reaction.me]),
      [
        [{ id: null, name: CHECK }, 2, false],
        [{ id: null, name: EYES }, 1, true],
      ],
    );
    assert.equal(fake.owner.post(IDS.channel, 'no reactions').reactions, undefined);
  });

  it('answers 10008 for a message asked for in another channel than its own, and 10003 for what was deleted', async (t) => {
    const fake = await setup(t);
    const message = fake.owner.post(IDS.channel, 'here');
    const thread = fake.owner.startThread(message, 'soon gone');
    const inThread = fake.owner.post(thread, 'in the thread');
    const reaction = `reactions/${encodeURIComponent(EYES)}/@me`;

    const elsewhere = await call(fake, 'GET', `/channels/${IDS.otherChannel}/messages/${message.id}`);
    const reactElsewhere = await call(
      fake,
      'PUT',
      `/channels/${IDS.otherChannel}/messages/${message.id}/${reaction}`,
    );
    fake.owner.remove(inThread);
    const reactToDeleted = await call(
      fake,
      'PUT',
      `/channels/${thread.id}/messages/${inThread.id}/${reaction}`,
    );
    fake.owner.deleteThread(thread);
    const intoDeleted = await post(fake, thread.id, { content: 'anybody?' });

    assert.deepEqual(refused(elsewhere), { status: 404, code: 10008 });
    assert.deepEqual(refused(reactElsewhere), { status: 404, code: 10008 });
    assert.deepEqual(refused(reactToDeleted), { status: 404, code: 10008 });
    assert.deepEqual(refused(intoDeleted), { status: 404, code: 10003 });
  });

  it('lets only the author edit a message, and delete another one only with the permission', async (t) => {
    const fake = await setup(t);
    const theirs = fake.owner.post(IDS.channel, 'mine, says the owner');
    const path = `/channels/${IDS.channel}/messages/${theirs.id}`;

    const edit = await call(fake, 'PATCH', path, { body: { content: 'changed by the bot' } });
    const remove = await call(fake, 'DELETE', path);
    fake.world.botManagesMessages = true;
    const allowed = await call(fake, 'DELETE', path);

    assert.deepEqual(refused(edit), { status: 403, code: 50005 });
    assert.deepEqual(refused(remove), { status: 403, code: 50013 });
    assert.equal(allowed.status, 204);
  });

  it('works out the mentions of an edit from that request alone, whatever the message was created with', async (t) => {
    const fake = await setup(t);
    const text = `<@${IDS.stranger}> <@&${IDS.role}> @everyone`;
    const created = await post(fake, IDS.channel, { content: text, allowed_mentions: { parse: [] } });
    const path = `/channels/${IDS.channel}/messages/${created.json.id}`;
    const mentioned = (answer: Answer): unknown[] => [
      (answer.json.mentions as Json[]).map((user) => user.id),
      answer.json.mention_roles,
      answer.json.mention_everyone,
    ];

    const withoutField = await call(fake, 'PATCH', path, { body: { content: `${text} again` } });
    const kept = fake.world.message(created.json.id as string);
    const afterBareEdit = kept?.allowedMentions;
    const withField = await call(fake, 'PATCH', path, {
      body: { content: `${text} once more`, allowed_mentions: { parse: [] } },
    });

    assert.deepEqual(mentioned(created), [[], [], false]);
    assert.deepEqual(mentioned(withoutField), [[IDS.stranger], [IDS.role], true]);
    assert.equal(afterBareEdit, undefined);
    assert.deepEqual(mentioned(withField), [[], [], false]);
    assert.deepEqual(kept?.allowedMentions, { parse: [] });
    assert.deepEqual(
      kept?.sent.map((request) => [request.kind, 'allowed_mentions' in request.body]),
      [
        ['create', true],
        ['edit', false],
        ['edit', true],
      ],
    );
  });

  it('mentions by the allowed_mentions of a new message: the kinds it parses and the ids it lists', async (t) => {
    const fake = await setup(t);
    const text = `<@${IDS.owner}> <@${IDS.stranger}> <@&${IDS.role}> @here`;
    const mentions = async (allowed: unknown): Promise<unknown[]> => {
      const body = allowed === undefined ? { content: text } : { content: text, allowed_mentions: allowed };
      const created = await post(fake, IDS.channel, body);
      const users = (created.json.mentions as Json[]).map((user) => user.id);
      return [users, created.json.mention_roles, created.json.mention_everyone];
    };

    assert.deepEqual(await mentions(undefined), [[IDS.owner, IDS.stranger], [IDS.role], true]);
    assert.deepEqual(await mentions({ parse: [] }), [[], [], false]);
    assert.deepEqual(await mentions({ parse: ['users'] }), [[IDS.owner, IDS.stranger], [], false]);
    assert.deepEqual(await mentions({ parse: [], users: [IDS.owner] }), [[IDS.owner], [], false]);
    assert.deepEqual(await mentions({ parse: ['everyone'], roles: [IDS.role] }), [[], [IDS.role], true]);
    fake.world.botCanMentionEveryone = false;
    assert.deepEqual(await mentions(undefined), [[IDS.owner, IDS.stranger], [IDS.role], false]);
    const toNobody = await post(fake, IDS.channel, {
      content: `<@${String(FIRST_MADE_ID + 900n)}> are you there?`,
    });
    assert.deepEqual(fake.world.message(toNobody.json.id as string)?.mentions, [], 'nobody has that id');
  });

  it('lists no mention that stands in code, and every mention that stands beside code', async (t) => {
    const fake = await setup(t);
    const tokens = `<@${IDS.stranger}> <@&${IDS.role}> @everyone`;
    const fence = '`'.repeat(3);
    const mentions = async (content: string): Promise<unknown[]> => {
      const created = await post(fake, IDS.channel, { content });
      const users = (created.json.mentions as Json[]).map((user) => user.id);
      return [users, created.json.mention_roles, created.json.mention_everyone];
    };
    const inCode = [
      `\`${tokens}\``,
      `see \`a\` and \`${tokens}\` here`,
      `\`\`${tokens}\`\``,
      `\`\`one \` backtick and ${tokens}\`\``,
      `\`over\n${tokens}\nlines\``,
      `${fence}\n${tokens}\n${fence}`,
      `${fence}ts\n${tokens}\n${fence}`,
      `${fence}${tokens}${fence}`,
      `${fence}\nan \`inline\` span and ${tokens}\n${fence}`,
      `${fence}\n${tokens}\n${fence}${fence}`,
    ];
    const besideCode = [
      tokens,
      `\`code\` ${tokens}`,
      `${tokens} \`code\``,
      `\`a\` ${tokens} \`b\``,
      `${fence}\ncode\n${fence}\n${tokens}`,
      // A backtick that finds no partner of its own length opens no code.
      `\`${tokens}`,
      `${tokens}\``,
      `\`\`${tokens}\``,
      `${fence}\n${tokens}`,
      `${fence}\n${tokens}\n\`\``,
      // A token behind a backslash counts.
      `\\<@${IDS.stranger}> \\<@&${IDS.role}> \\@everyone`,
    ];

    for (const content of inCode) assert.deepEqual(await mentions(content), [[], [], false], content);
    for (const content of besideCode) {
      assert.deepEqual(await mentions(content), [[IDS.stranger], [IDS.role], true], content);
    }
    // One of two: the token beside the code counts, the one inside does not.
    assert.deepEqual(await mentions(`\`<@${IDS.owner}>\` <@${IDS.stranger}> \`@everyone\``), [
      [IDS.stranger],
      [],
      false,
    ]);
  });

  it('does not read a backslash in front of a backtick, which opens and closes code like any other, unless the test says that Discord reads it as its clients do', async (t) => {
    const fake = await setup(t);
    const tokens = `<@${IDS.stranger}> <@&${IDS.role}> @everyone`;
    const mentions = async (content: string): Promise<unknown[]> => {
      const created = await post(fake, IDS.channel, { content });
      const users = (created.json.mentions as Json[]).map((user) => user.id);
      return [users, created.json.mention_roles, created.json.mention_everyone];
    };
    const all = [[IDS.stranger], [IDS.role], true];
    const nobody = [[], [], false];
    const behindBackslashes = `\\\`${tokens}\\\``;
    const oneFree = `\\\`a\` ${tokens} \`b\``;
    // Two backslashes are a backslash and no more: the backtick behind them is read by both.
    const behindTwo = `\\\\\`${tokens}\\\\\``;
    // Inside code a backslash is read by neither: the backtick behind it ends the code.
    const insideCode = `\`a\\\` ${tokens} \`b\``;
    const each = async (): Promise<unknown[]> => [
      await mentions(behindBackslashes),
      await mentions(oneFree),
      await mentions(behindTwo),
      await mentions(insideCode),
    ];

    assert.equal(fake.world.backslashKeepsBacktick, false);
    const unread = await each();
    fake.world.backslashKeepsBacktick = true;
    const read = await each();

    assert.deepEqual(unread, [nobody, all, nobody, all]);
    assert.deepEqual(read, [all, nobody, nobody, all]);
  });

  it('lists a role the server has and the author may mention, and no other', async (t) => {
    // documented: resources/message (Allowed Mentions Object): "To mention roles and notify their
    // members, the role's `mentionable` field must be set to `true`, or the bot must have the
    // `MENTION_EVERYONE` permission".
    const fake = await setup(t);
    const quiet = fake.world.addRole({ name: 'auditors', mentionable: false }).id;
    const nobody = String(FIRST_MADE_ID + 900n);
    const text = `<@&${IDS.role}> <@&${quiet}> <@&${nobody}> look`;
    const roles = async (): Promise<unknown> =>
      (await post(fake, IDS.channel, { content: text })).json.mention_roles;

    const withPermission = await roles();
    fake.world.botCanMentionEveryone = false;
    const without = await roles();
    const ofThePerson = fake.owner.post(IDS.channel, text).mention_roles;
    const guild = await call(fake, 'GET', `/guilds/${IDS.guild}`);

    assert.deepEqual(withPermission, [IDS.role, quiet], 'no role has the third id');
    assert.deepEqual(without, [IDS.role], 'only the role that is mentionable');
    assert.deepEqual(ofThePerson, [IDS.role, quiet], 'a person is not held to what the bot may do');
    assert.deepEqual(
      (guild.json.roles as Json[]).map((role) => [role.id, role.name, role.mentionable]),
      [
        [IDS.guild, '@everyone', false],
        [IDS.role, 'operators', true],
        [IDS.botRole, 'bridge-bot', false],
        [quiet, 'auditors', false],
      ],
    );
  });

  it("lists the bot's own role for whoever may mention it: a person, and the bot where it may mention every role", async (t) => {
    // documented: resources/message (Allowed Mentions Object): a role that is not mentionable is
    // mentioned only by an author with the `MENTION_EVERYONE` permission. The role Discord manages
    // for a bot is made as one that is not mentionable (recalled, to be measured).
    const fake = await setup(t);
    const text = `<@&${IDS.botRole}> fix the build`;
    const ofTheBot = async (): Promise<unknown> =>
      (await post(fake, IDS.channel, { content: text })).json.mention_roles;

    const ofTheOwner = fake.owner.post(IDS.channel, text);
    const withPermission = await ofTheBot();
    fake.world.botCanMentionEveryone = false;
    const without = await ofTheBot();

    assert.deepEqual([ofTheOwner.mention_roles, ofTheOwner.mentions], [[IDS.botRole], []]);
    assert.deepEqual(withPermission, [IDS.botRole]);
    assert.deepEqual(without, []);
  });

  it('lists a user the server knows, each once, and neither a webhook nor a token of another form', async (t) => {
    const fake = await setup(t);
    const users = async (content: string): Promise<unknown[]> =>
      ((await post(fake, IDS.channel, { content })).json.mentions as Json[]).map((user) => user.id);

    assert.deepEqual(await users(`<@${IDS.owner}> and <@!${IDS.stranger}>, <@${IDS.owner}> again`), [
      IDS.owner,
      IDS.stranger,
    ]);
    assert.deepEqual(await users(`<@${IDS.webhook}> deployed`), [], 'a webhook is no user');
    assert.deepEqual(
      await users(`<@ ${IDS.owner}> <@${IDS.owner} > <@!!${IDS.owner}> <@$${IDS.owner}> <#${IDS.owner}>`),
      [],
    );
  });

  it('refuses allowed_mentions that name a kind both in parse and by ids', async (t) => {
    const fake = await setup(t);

    const both = await post(fake, IDS.channel, {
      content: 'x',
      allowed_mentions: { parse: ['users'], users: [IDS.owner] },
    });
    const unknownKind = await post(fake, IDS.channel, {
      content: 'x',
      allowed_mentions: { parse: ['channels'] },
    });
    const emptyList = await post(fake, IDS.channel, {
      content: 'x',
      allowed_mentions: { parse: ['users'], users: [] },
    });

    const ids = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => String(FIRST_MADE_ID + BigInt(index)));
    const hundred = await post(fake, IDS.channel, { content: 'x', allowed_mentions: { users: ids(100) } });
    const tooMany = await post(fake, IDS.channel, { content: 'x', allowed_mentions: { users: ids(101) } });
    const noObject = await post(fake, IDS.channel, { content: 'x', allowed_mentions: 'none' });

    assert.deepEqual(refused(both), { status: 400, code: 50035 });
    assert.equal(errorPath(both), 'allowed_mentions');
    assert.deepEqual(refused(unknownKind), { status: 400, code: 50035 });
    assert.equal(emptyList.status, 200);
    assert.equal(hundred.status, 200);
    assert.deepEqual(
      [refused(tooMany), errorPath(tooMany)],
      [{ status: 400, code: 50035 }, 'allowed_mentions.users'],
    );
    assert.deepEqual(
      [refused(noObject), errorPath(noObject)],
      [{ status: 400, code: 50035 }, 'allowed_mentions'],
    );
  });

  it('makes a reply of a message that names another, and refuses one to a message that is not there', async (t) => {
    const fake = await setup(t);
    const asked = fake.owner.post(IDS.channel, 'what is the time?');
    const nobody = String(FIRST_MADE_ID + 900n);

    const reply = await post(fake, IDS.channel, {
      content: 'noon',
      message_reference: { message_id: asked.id },
      allowed_mentions: { parse: [] },
    });
    const missing = await post(fake, IDS.channel, {
      content: 'x',
      message_reference: { message_id: nobody },
    });
    const lenient = await post(fake, IDS.channel, {
      content: 'x',
      message_reference: { message_id: nobody, fail_if_not_exists: false },
    });

    assert.equal(reply.json.type, MESSAGE_TYPE.REPLY);
    assert.deepEqual(reply.json.message_reference, {
      message_id: asked.id,
      channel_id: IDS.channel,
      guild_id: IDS.guild,
    });
    assert.equal((reply.json.referenced_message as Json).id, asked.id);
    assert.deepEqual(refused(missing), { status: 400, code: 50035 });
    assert.equal(errorPath(missing), 'message_reference');
    assert.equal(lenient.json.type, MESSAGE_TYPE.DEFAULT);
  });

  it('mentions the author a reply answers only when allowed_mentions ask for it', async (t) => {
    // documented: resources/message (Allowed Mentions Object): `replied_user` says "whether to
    // mention the author of the message being replied to, defaults to false", and a regular
    // message without the field is read as one that sends `parse` with the three kinds, which
    // names no `replied_user`.
    const fake = await setup(t);
    const asked = fake.owner.post(IDS.channel, 'what is the time?');
    const replyWith = async (allowed?: Json, content = 'noon'): Promise<Answer> =>
      post(fake, IDS.channel, {
        content,
        message_reference: { message_id: asked.id },
        ...(allowed === undefined ? {} : { allowed_mentions: allowed }),
      });
    const mentioned = (answer: Answer): unknown[] => (answer.json.mentions as Json[]).map((user) => user.id);
    const edit = async (reply: Answer, body: Json): Promise<Answer> =>
      call(fake, 'PATCH', `/channels/${IDS.channel}/messages/${String(reply.json.id)}`, { body });

    const bare = await replyWith();
    const quiet = await replyWith({ parse: [] });
    const everyKind = await replyWith({ parse: ['users', 'roles', 'everyone'] });
    const refusing = await replyWith({ parse: ['users'], replied_user: false });
    const pinging = await replyWith({ parse: [], replied_user: true });
    const pingingEdited = await edit(pinging, { content: 'noon, sharp', allowed_mentions: { parse: [] } });
    const quietEdited = await edit(quiet, { content: 'noon, sharp' });
    const naming = await replyWith(undefined, `<@${IDS.owner}> noon`);
    const namingAndPinging = await replyWith(
      { parse: ['users'], replied_user: true },
      `<@${IDS.owner}> noon`,
    );
    const toWebhook = await post(fake, IDS.channel, {
      content: 'thanks',
      message_reference: { message_id: fake.webhook.post(IDS.channel, 'deployed').id },
      allowed_mentions: { parse: [], replied_user: true },
    });

    assert.deepEqual(
      mentioned(bare),
      [],
      'without allowed_mentions a reply mentions nobody it does not name',
    );
    assert.deepEqual(mentioned(quiet), []);
    assert.deepEqual(mentioned(everyKind), [], 'the three kinds are no word about the author it answers');
    assert.deepEqual(mentioned(refusing), []);
    assert.deepEqual(mentioned(pinging), [IDS.owner]);
    assert.deepEqual(
      mentioned(pingingEdited),
      [IDS.owner],
      'an edit does not take the mention of a reply back',
    );
    assert.deepEqual(mentioned(quietEdited), [], 'and does not add one');
    assert.deepEqual(
      mentioned(naming),
      [IDS.owner],
      'a token in the text mentions as it does in any message',
    );
    assert.deepEqual(
      mentioned(namingAndPinging),
      [IDS.owner],
      'once, also when the text names the same person',
    );
    assert.equal(toWebhook.json.type, MESSAGE_TYPE.REPLY);
    assert.deepEqual(mentioned(toWebhook), [], 'a webhook is nobody to mention');
    assert.deepEqual(
      [bare, quiet, pinging, naming].map((reply) => fake.world.message(String(reply.json.id))?.repliedUserId),
      [undefined, undefined, IDS.owner, undefined],
    );
  });

  it('returns the earlier message for a nonce it is asked to enforce, and makes no second one', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    const body = { content: 'once', nonce: 'attempt-1', enforce_nonce: true };

    const first = await post(fake, IDS.channel, body);
    const again = await post(fake, IDS.channel, body);
    const unenforced = await post(fake, IDS.channel, { content: 'once', nonce: 'attempt-1' });
    clock += LIMITS.nonceWindowMs + 1;
    const later = await post(fake, IDS.channel, body);

    assert.equal(first.json.nonce, 'attempt-1');
    assert.equal(again.json.id, first.json.id);
    assert.notEqual(unenforced.json.id, first.json.id);
    assert.notEqual(later.json.id, first.json.id);
    assert.equal(fake.world.botMessages().length, 3);
  });

  it('shows over HTTP no content the bot may not read once the Message Content switch is off', async (t) => {
    const fake = await setup(t);
    const plain = fake.owner.post(IDS.channel, 'a secret', { files: [{ name: 'notes.txt', data: 'notes' }] });
    const mentioning = fake.owner.post(IDS.channel, `<@${IDS.bot}> hello`);
    const direct = fake.owner.dm('hello in private');
    const own = await post(fake, IDS.channel, { content: 'the bot said this' });
    const read = async (channel: string, id: unknown): Promise<unknown[]> => {
      const got = await call(fake, 'GET', `/channels/${channel}/messages/${String(id)}`);
      return [got.json.content, (got.json.attachments as unknown[]).length];
    };

    const withSwitch = await read(IDS.channel, plain.id);
    fake.world.privilegedIntents = 0;
    const listed = await call(fake, 'GET', `/channels/${IDS.channel}/messages`);

    assert.deepEqual(withSwitch, ['a secret', 1]);
    assert.deepEqual(
      listed.list.map((message) => message.content),
      ['the bot said this', `<@${IDS.bot}> hello`, ''],
    );
    assert.deepEqual(await read(IDS.channel, plain.id), ['', 0]);
    assert.deepEqual(await read(IDS.channel, mentioning.id), [`<@${IDS.bot}> hello`, 0]);
    assert.deepEqual(await read(IDS.dm, direct.id), ['hello in private', 0]);
    assert.deepEqual(await read(IDS.channel, own.json.id), ['the bot said this', 0]);
  });
});

describe('FakeDiscord: the sizes of a message', SUITE, () => {
  it('takes content of 2000 characters and refuses one more', async (t) => {
    const fake = await setup(t);

    const fits = await post(fake, IDS.channel, { content: 'x'.repeat(LIMITS.content) });
    const over = await post(fake, IDS.channel, { content: 'x'.repeat(LIMITS.content + 1) });
    const edit = await call(fake, 'PATCH', `/channels/${IDS.channel}/messages/${fits.json.id}`, {
      body: { content: 'x'.repeat(LIMITS.content + 1) },
    });

    assert.equal(LIMITS.content, 2000);
    assert.equal(fits.status, 200);
    assert.deepEqual(refused(over), { status: 400, code: 50035 });
    assert.equal(over.json.message, 'Invalid Form Body');
    assert.equal(errorPath(over), 'content');
    assert.deepEqual(refused(edit), { status: 400, code: 50035 });
  });

  it('counts characters in UTF-16 units unless the test asks for code points', async (t) => {
    const fake = await setup(t);
    const text = EYES.repeat(1001);

    const inUnits = await post(fake, IDS.channel, { content: text });
    fake.world.lengthUnit = 'codepoints';
    const inPoints = await post(fake, IDS.channel, { content: text });

    assert.equal(text.length, 2002);
    assert.deepEqual(refused(inUnits), { status: 400, code: 50035 });
    assert.equal(inPoints.status, 200);
  });

  it('refuses a row that holds a menu beside a button, a menu of twenty-six options, and a button that is none', async (t) => {
    const fake = await setup(t);
    const menu = (count: number): Json => ({
      type: COMPONENT_TYPE.STRING_SELECT,
      custom_id: 'project',
      options: Array.from({ length: count }, (_, index) => ({ label: `p${index}`, value: `p${index}` })),
    });
    const one = (...components: Json[]): Promise<Answer> =>
      post(fake, IDS.channel, { content: 'x', components });
    const link = { type: COMPONENT_TYPE.BUTTON, style: BUTTON_STYLE.LINK, label: 'docs' };
    const premium = { type: COMPONENT_TYPE.BUTTON, style: BUTTON_STYLE.PREMIUM };

    const fits = await one(
      row(menu(LIMITS.selectOptions)),
      row({ ...link, url: 'https://example.com/' }),
      row({ ...premium, sku_id: IDS.role }),
    );
    const beside = await one(row(menu(2), button('ok')));
    const tooMany = await one(row(menu(LIMITS.selectOptions + 1)));
    const noStyle = await one(row({ type: COMPONENT_TYPE.BUTTON, label: 'no style', custom_id: 'x' }));
    const noAddress = await one(row(link));
    const noSku = await one(row(premium));

    assert.equal(LIMITS.selectOptions, 25);
    assert.equal(fits.status, 200);
    assert.deepEqual(refused(beside), { status: 400, code: 50035 });
    assert.equal(errorPath(beside), 'components.0.components');
    assert.deepEqual(refused(tooMany), { status: 400, code: 50035 });
    assert.equal(errorPath(tooMany), 'components.0.components.0.options');
    assert.deepEqual(refused(noStyle), { status: 400, code: 50035 });
    assert.equal(errorPath(noStyle), 'components.0.components.0.style');
    assert.deepEqual(refused(noAddress), { status: 400, code: 50035 });
    assert.equal(errorPath(noAddress), 'components.0.components.0.url');
    assert.deepEqual(refused(noSku), { status: 400, code: 50035 });
    assert.equal(errorPath(noSku), 'components.0.components.0.sku_id');
  });

  it('refuses a nonce of twenty-six characters, an eleventh embed, and content that is no text', async (t) => {
    const fake = await setup(t);
    const embeds = (count: number): Json[] => Array.from({ length: count }, () => ({ description: 'e' }));

    const fits = await post(fake, IDS.channel, {
      nonce: 'n'.repeat(LIMITS.nonce),
      embeds: embeds(LIMITS.embeds),
    });
    const longNonce = await post(fake, IDS.channel, { content: 'x', nonce: 'n'.repeat(LIMITS.nonce + 1) });
    const manyEmbeds = await post(fake, IDS.channel, { embeds: embeds(LIMITS.embeds + 1) });
    const noText = await post(fake, IDS.channel, { content: 42 });
    const embedUnderFlag = await post(fake, IDS.channel, {
      flags: MESSAGE_FLAG.IS_COMPONENTS_V2,
      embeds: embeds(1),
      components: [{ type: COMPONENT_TYPE.TEXT_DISPLAY, content: 'a card' }],
    });

    assert.deepEqual([LIMITS.nonce, LIMITS.embeds], [25, 10]);
    assert.equal(fits.status, 200);
    assert.equal((fits.json.embeds as unknown[]).length, 10);
    assert.deepEqual([refused(longNonce), errorPath(longNonce)], [{ status: 400, code: 50035 }, 'nonce']);
    assert.deepEqual([refused(manyEmbeds), errorPath(manyEmbeds)], [{ status: 400, code: 50035 }, 'embeds']);
    assert.deepEqual([refused(noText), errorPath(noText)], [{ status: 400, code: 50035 }, 'content']);
    assert.deepEqual(
      [refused(embedUnderFlag), errorPath(embedUnderFlag)],
      [{ status: 400, code: 50035 }, 'embeds'],
    );
  });

  it('takes five rows of five buttons, and refuses a sixth row and a sixth button in a row', async (t) => {
    const fake = await setup(t);
    const rowOf = (count: number, prefix: string): Json =>
      row(...Array.from({ length: count }, (_, index) => button(`${prefix}:${index}`)));
    const rows = (count: number): Json[] =>
      Array.from({ length: count }, (_, index) => rowOf(5, `row${index}`));

    const fits = await post(fake, IDS.channel, { content: 'x', components: rows(5) });
    const sixthRow = await post(fake, IDS.channel, { content: 'x', components: rows(6) });
    const sixthButton = await post(fake, IDS.channel, { content: 'x', components: [rowOf(6, 'wide')] });
    const emptyRow = await post(fake, IDS.channel, { content: 'x', components: [row()] });
    const bare = await post(fake, IDS.channel, { content: 'x', components: [button('loose')] });

    assert.equal(fits.status, 200);
    assert.equal((fake.world.message(fits.json.id as string)?.components ?? []).length, 5);
    assert.deepEqual(refused(sixthRow), { status: 400, code: 50035 });
    assert.equal(errorPath(sixthRow), 'components');
    assert.deepEqual(refused(sixthButton), { status: 400, code: 50035 });
    assert.equal(errorPath(sixthButton), 'components.0.components');
    assert.deepEqual(refused(emptyRow), { status: 400, code: 50035 });
    assert.deepEqual(refused(bare), { status: 400, code: 50035 });
    assert.equal(errorPath(bare), 'components.0.type');
  });

  it('takes a custom_id of 100 characters and a label of 80, and refuses one more of either', async (t) => {
    const fake = await setup(t);
    const one = (customId: string, label: string): Promise<Answer> =>
      post(fake, IDS.channel, { content: 'x', components: [row(button(customId, label))] });

    const fits = await one('c'.repeat(LIMITS.customId), 'l'.repeat(LIMITS.buttonLabel));
    const longId = await one('c'.repeat(LIMITS.customId + 1), 'ok');
    const longLabel = await one('ok', 'l'.repeat(LIMITS.buttonLabel + 1));
    const noId = await post(fake, IDS.channel, {
      content: 'x',
      components: [row({ type: COMPONENT_TYPE.BUTTON, style: BUTTON_STYLE.PRIMARY, label: 'no id' })],
    });
    const twice = await post(fake, IDS.channel, {
      content: 'x',
      components: [row(button('same')), row(button('same'))],
    });

    assert.deepEqual([LIMITS.customId, LIMITS.buttonLabel], [100, 80]);
    assert.equal(fits.status, 200);
    assert.deepEqual(refused(longId), { status: 400, code: 50035 });
    assert.equal(errorPath(longId), 'components.0.components.0.custom_id');
    assert.deepEqual(refused(longLabel), { status: 400, code: 50035 });
    assert.equal(errorPath(longLabel), 'components.0.components.0.label');
    assert.deepEqual(refused(noId), { status: 400, code: 50035 });
    assert.deepEqual(refused(twice), { status: 400, code: 50035 });
    assert.equal(errorPath(twice), 'components.1.components.0.custom_id');
  });

  it('takes ten files and refuses an eleventh, and a file over the size limit', async (t) => {
    const fake = await setup(t);
    const withFiles = (count: number, size = 1): FormData => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ content: 'files' }));
      for (let index = 0; index < count; index += 1) {
        form.set(
          `files[${index}]`,
          new Blob(['x'.repeat(size)], { type: 'text/plain' }),
          `file-${index}.txt`,
        );
      }
      return form;
    };
    const path = `/channels/${IDS.channel}/messages`;

    const ten = await call(fake, 'POST', path, { form: withFiles(10) });
    const eleven = await call(fake, 'POST', path, { form: withFiles(11) });
    fake.world.limits.fileBytes = 16;
    const big = await call(fake, 'POST', path, { form: withFiles(1, 17) });

    assert.equal(LIMITS.files, 10);
    assert.equal((ten.json.attachments as unknown[]).length, 10);
    assert.deepEqual(refused(eleven), { status: 400, code: 30015 });
    assert.deepEqual(refused(big), { status: 413, code: 40005 });
  });

  it('refuses a request that is larger than a request may be', async (t) => {
    const fake = await setup(t);
    fake.world.limits.requestBytes = 64;

    const fits = await post(fake, IDS.channel, { content: 'short' });
    const tooLarge = await post(fake, IDS.channel, { content: 'x'.repeat(64) });

    assert.equal(LIMITS.requestBytes, 25 * 1024 * 1024);
    assert.equal(fits.status, 200);
    assert.deepEqual(refused(tooLarge), { status: 413, code: 40005 });
    assert.deepEqual(
      fake.requests.map((request) => request.bytes),
      [JSON.stringify({ content: 'short' }).length, JSON.stringify({ content: 'x'.repeat(64) }).length],
    );
  });

  it('refuses an empty message, and an edit that would leave one empty', async (t) => {
    const fake = await setup(t);

    const nothing = await post(fake, IDS.channel, {});
    const blank = await post(fake, IDS.channel, { content: '   ' });
    const buttonsOnly = await post(fake, IDS.channel, { components: [row(button('only'))] });
    const emptied = await call(fake, 'PATCH', `/channels/${IDS.channel}/messages/${buttonsOnly.json.id}`, {
      body: { components: [] },
    });

    assert.deepEqual(refused(nothing), { status: 400, code: 50006 });
    assert.deepEqual(refused(blank), { status: 400, code: 50006 });
    assert.equal(buttonsOnly.status, 200);
    assert.deepEqual(refused(emptied), { status: 400, code: 50006 });
  });

  it('takes components alone under the components flag, and neither content nor embeds beside them', async (t) => {
    const fake = await setup(t);
    const flags = MESSAGE_FLAG.IS_COMPONENTS_V2;
    const text = { type: COMPONENT_TYPE.TEXT_DISPLAY, content: 'a card' };
    const container = { type: COMPONENT_TYPE.CONTAINER, components: [text, row(button('approve:1'))] };
    const many = Array.from({ length: LIMITS.components + 1 }, () => text);

    const display = (length: number): Json => ({
      type: COMPONENT_TYPE.TEXT_DISPLAY,
      content: 'x'.repeat(length),
    });

    const card = await post(fake, IDS.channel, { flags, components: [container] });
    const withContent = await post(fake, IDS.channel, {
      flags,
      content: 'and text',
      components: [container],
    });
    const tooMany = await post(fake, IDS.channel, { flags, components: many });
    const withoutFlag = await post(fake, IDS.channel, { components: [container] });
    const textInRow = await post(fake, IDS.channel, { flags, components: [row(text)] });
    const fullText = await post(fake, IDS.channel, { flags, components: [display(3000), display(1000)] });
    const tooMuchText = await post(fake, IDS.channel, { flags, components: [display(3000), display(1001)] });

    assert.equal(card.status, 200);
    assert.equal(card.json.flags, flags);
    assert.deepEqual(refused(withContent), { status: 400, code: 50035 });
    assert.equal(errorPath(withContent), 'content');
    assert.deepEqual(refused(tooMany), { status: 400, code: 50035 });
    assert.deepEqual(refused(withoutFlag), { status: 400, code: 50035 });
    assert.equal(errorPath(withoutFlag), 'components.0.type');
    assert.deepEqual(refused(textInRow), { status: 400, code: 50035 });
    assert.equal(errorPath(textInRow), 'components.0.components.0.type');
    assert.equal(LIMITS.textDisplay, 4000);
    assert.equal(fullText.status, 200);
    assert.deepEqual(refused(tooMuchText), { status: 400, code: 50035 });
  });

  it('sets the components flag by an edit only when that edit empties the content', async (t) => {
    const fake = await setup(t);
    const flags = MESSAGE_FLAG.IS_COMPONENTS_V2;
    const container = {
      type: COMPONENT_TYPE.CONTAINER,
      components: [{ type: COMPONENT_TYPE.TEXT_DISPLAY, content: 'a card' }],
    };
    const plain = await post(fake, IDS.channel, { content: 'plain text' });
    const path = `/channels/${IDS.channel}/messages/${plain.json.id}`;

    const keepingContent = await call(fake, 'PATCH', path, { body: { flags, components: [container] } });
    const emptying = await call(fake, 'PATCH', path, {
      body: { flags, content: null, components: [container] },
    });
    const later = await call(fake, 'PATCH', path, { body: { flags: 0, components: [container, container] } });

    assert.deepEqual(refused(keepingContent), { status: 400, code: 50035 });
    assert.equal(errorPath(keepingContent), 'content');
    assert.deepEqual([emptying.status, emptying.json.content, emptying.json.flags], [200, '', flags]);
    assert.deepEqual([later.status, later.json.flags], [200, flags], 'the flag cannot be taken off again');
  });
});

describe('FakeDiscord: mentions under the components flag', SUITE, () => {
  it('counts a mention in a Text Display as one in the content, on a new message and on an edit', async (t) => {
    const fake = await setup(t);
    const flags = MESSAGE_FLAG.IS_COMPONENTS_V2;
    const display = (content: string): Json => ({ type: COMPONENT_TYPE.TEXT_DISPLAY, content });
    const container = (content: string): Json => ({
      type: COMPONENT_TYPE.CONTAINER,
      components: [display(content)],
    });
    const mentioned = (answer: Answer): unknown[] => (answer.json.mentions as Json[]).map((user) => user.id);

    const loud = await post(fake, IDS.channel, { flags, components: [container(`<@${IDS.stranger}> look`)] });
    const quiet = await post(fake, IDS.channel, {
      flags,
      components: [container(`<@${IDS.stranger}> look`)],
      allowed_mentions: { parse: [] },
    });
    const edited = await call(fake, 'PATCH', `/channels/${IDS.channel}/messages/${quiet.json.id}`, {
      body: { components: [container(`<@${IDS.owner}> look again`)] },
    });

    assert.deepEqual(mentioned(loud), [IDS.stranger]);
    assert.deepEqual(mentioned(quiet), []);
    assert.deepEqual(
      mentioned(edited),
      [IDS.owner],
      'an edit without allowed_mentions parses by the defaults',
    );
  });

  it('reads each Text Display on its own: a backtick of one opens no code that a backtick of the next closes', async (t) => {
    const fake = await setup(t);
    const flags = MESSAGE_FLAG.IS_COMPONENTS_V2;
    const display = (content: string): Json => ({ type: COMPONENT_TYPE.TEXT_DISPLAY, content });
    const mentioned = (answer: Answer): unknown[] => (answer.json.mentions as Json[]).map((user) => user.id);

    const apart = await post(fake, IDS.channel, {
      flags,
      components: [display('a ` b'), display(`<@${IDS.stranger}> c \` d`)],
    });
    const together = await post(fake, IDS.channel, {
      flags,
      components: [display(`a \` b <@${IDS.stranger}> c \` d`)],
    });

    assert.deepEqual(mentioned(apart), [IDS.stranger]);
    assert.deepEqual(mentioned(together), [], 'in one text the two backticks are one piece of code');
  });
});

describe('FakeDiscord: reactions and typing', SUITE, () => {
  it('adds a reaction given as the character, percent-encoded, and takes it back', async (t) => {
    const fake = await setup(t);
    const message = fake.owner.post(IDS.channel, 'run the tests');
    const path = `/channels/${IDS.channel}/messages/${message.id}/reactions/${encodeURIComponent(EYES)}/@me`;

    const added = await call(fake, 'PUT', path);
    const again = await call(fake, 'PUT', path);
    const kept = [...(fake.world.message(message)?.reactions ?? [])].map(([emoji, who]) => [emoji, [...who]]);
    const removed = await call(fake, 'DELETE', path);

    assert.equal(added.status, 204);
    assert.equal(added.text, '');
    assert.equal(again.status, 204);
    assert.deepEqual(kept, [[EYES, [IDS.bot]]]);
    assert.equal(removed.status, 204);
    assert.equal(fake.world.message(message)?.reactions.size, 0);
    assert.equal(fake.calls(ROUTES.createReaction)[0]?.params.emoji, '%F0%9F%91%80');
    assert.equal(fake.world.eventsNamed('MESSAGE_REACTION_ADD').length, 1);
  });

  it('refuses a reaction given by a name with 10014', async (t) => {
    const fake = await setup(t);
    const message = fake.owner.post(IDS.channel, 'run the tests');
    const reaction = (emoji: string): Promise<Answer> =>
      call(fake, 'PUT', `/channels/${IDS.channel}/messages/${message.id}/reactions/${emoji}/@me`);

    assert.deepEqual(refused(await reaction('eyes')), { status: 400, code: 10014 });
    assert.deepEqual(refused(await reaction(':eyes:')), { status: 400, code: 10014 });
    assert.deepEqual(refused(await reaction(`custom:${IDS.role}`)), { status: 400, code: 10014 });
    assert.deepEqual(refused(await reaction('%E0%A4%A')), { status: 400, code: 10014 });
    assert.equal(fake.world.message(message)?.reactions.size, 0);
  });

  it('refuses a twenty-first kind of reaction on one message', async (t) => {
    const fake = await setup(t);
    const message = fake.owner.post(IDS.channel, 'popular');
    fake.world.limits.reactions = 2;
    const reaction = (emoji: string): Promise<Answer> =>
      call(
        fake,
        'PUT',
        `/channels/${IDS.channel}/messages/${message.id}/reactions/${encodeURIComponent(emoji)}/@me`,
      );
    fake.owner.react(message, EYES);

    const second = await reaction(CHECK);
    const sameAsOwner = await reaction(EYES);
    const third = await reaction('\u{1F525}');

    assert.equal(LIMITS.reactions, 20);
    assert.equal(second.status, 204);
    assert.equal(sameAsOwner.status, 204);
    assert.deepEqual(refused(third), { status: 403, code: 30010 });
  });

  it('shows the bot as typing', async (t) => {
    const fake = await setup(t);

    const typing = await call(fake, 'POST', `/channels/${IDS.channel}/typing`);

    assert.equal(typing.status, 204);
    const [event] = fake.world.eventsNamed('TYPING_START');
    assert.deepEqual(
      [event?.d.channel_id, event?.d.user_id, event?.d.guild_id],
      [IDS.channel, IDS.bot, IDS.guild],
    );
  });
});

// ============================================================================= threads

describe('FakeDiscord: threads', SUITE, () => {
  it('starts a thread on a message with the id of that message, and refuses a second one', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'fix the build');
    const path = `/channels/${IDS.channel}/messages/${source.id}/threads`;

    const started = await call(fake, 'POST', path, {
      body: { name: 'fix the build', auto_archive_duration: 10080 },
    });
    const second = await call(fake, 'POST', path, { body: { name: 'again' } });

    assert.equal(started.status, 201);
    assert.equal(started.json.id, source.id);
    assert.equal(started.json.type, CHANNEL_TYPE.PUBLIC_THREAD);
    assert.equal(started.json.parent_id, IDS.channel);
    assert.equal(started.json.owner_id, IDS.bot);
    assert.equal(started.json.name, 'fix the build');
    const metadata = started.json.thread_metadata as Json;
    assert.deepEqual(
      [metadata.archived, metadata.locked, metadata.auto_archive_duration],
      [false, false, 10080],
    );
    assert.deepEqual(refused(second), { status: 400, code: 160004 });
    assert.equal(JSON_ERRORS[160004].message, 'A thread has already been created for this message');
    const kept = fake.world.message(source);
    assert.equal(kept?.threadId, source.id);
    assert.equal((kept?.flags ?? 0) & MESSAGE_FLAG.HAS_THREAD, MESSAGE_FLAG.HAS_THREAD);
  });

  it('refuses a thread on a message that is not there, on a system message, and one with no name', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const notice = fake.owner.system(IDS.channel, MESSAGE_TYPE.USER_JOIN);
    const direct = fake.owner.dm('a task in private');
    const start = (channel: string, message: string, body: unknown): Promise<Answer> =>
      call(fake, 'POST', `/channels/${channel}/messages/${message}/threads`, { body });

    assert.deepEqual(refused(await start(IDS.channel, String(FIRST_MADE_ID + 900n), { name: 'x' })), {
      status: 404,
      code: 10008,
    });
    assert.deepEqual(refused(await start(IDS.channel, notice.id, { name: 'x' })), {
      status: 403,
      code: 50021,
    });
    assert.deepEqual(refused(await start(IDS.dm, direct.id, { name: 'x' })), { status: 400, code: 50024 });
    assert.deepEqual(refused(await start(IDS.channel, source.id, {})), { status: 400, code: 50035 });
    assert.deepEqual(refused(await start(IDS.channel, source.id, { name: 'n'.repeat(101) })), {
      status: 400,
      code: 50035,
    });
    assert.deepEqual(refused(await start(IDS.channel, source.id, { name: 'x', auto_archive_duration: 61 })), {
      status: 400,
      code: 50035,
    });
    assert.deepEqual(fake.world.threads(), []);
  });

  it('says which field it refuses of a thread: the name that is missing or too long by the measure of the test, or the minutes', async (t) => {
    // documented: reference (Error Messages): `errors` leads by the keys of the body to the
    // `_errors` of a field; resources/channel (Start Thread from Message): a name of 1 to 100
    // characters.
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const start = (body: unknown): Promise<Answer> =>
      call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, { body });

    const missing = await start({ auto_archive_duration: 10080 });
    const tooLong = await start({ name: 'n'.repeat(101), auto_archive_duration: 10080 });
    fake.world.limits.threadName = 5;
    const overTheLimitOfTheTest = await start({ name: 'abcdef' });
    const withinIt = await start({ name: 'abcde', auto_archive_duration: 61 });

    assert.deepEqual(
      [missing, tooLong, overTheLimitOfTheTest, withinIt].map((answer) => [
        answer.status,
        answer.json.code,
        errorPath(answer),
        at(answer.json, 'errors', errorPath(answer), '_errors', 0, 'code'),
      ]),
      [
        [400, 50035, 'name', 'BASE_TYPE_REQUIRED'],
        [400, 50035, 'name', 'BASE_TYPE_BAD_LENGTH'],
        [400, 50035, 'name', 'BASE_TYPE_BAD_LENGTH'],
        [400, 50035, 'auto_archive_duration', 'BASE_TYPE_CHOICES'],
      ],
    );
    assert.deepEqual(fake.world.threads(), []);
  });

  it('refuses a thread of the bot whose name the automatic moderation of the server blocks with 200001, and takes it under another name', async (t) => {
    // documented: topics/opcodes-and-status-codes (JSON Error Codes): 200001, "Title was blocked by
    // automatic moderation".
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'fix the build');
    const other = fake.owner.post(IDS.channel, 'fix the build, too');
    const start = (name: string): Promise<Answer> =>
      call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, { body: { name } });

    const unblocked = fake.world.blockedTitleWords;
    fake.world.blockedTitleWords = ['build'];
    const blocked = await start('fix the build');
    const startedMeanwhile = fake.world.threads().length;
    const taken = await start('작업');
    const renamed = await call(fake, 'PATCH', `/channels/${source.id}`, { body: { name: 'the build' } });
    // The owner of a server is not held to its automatic moderation.
    const ofTheOwner = fake.owner.startThread(other, 'fix the build, too');

    assert.deepEqual(unblocked, []);
    assert.deepEqual(refused(blocked), { status: 400, code: 200001 });
    assert.equal(blocked.json.message, 'Title was blocked by automatic moderation');
    assert.equal(startedMeanwhile, 0);
    assert.deepEqual([taken.status, taken.json.id, taken.json.name], [201, source.id, '작업']);
    assert.deepEqual(refused(renamed), { status: 400, code: 200001 });
    assert.equal(ofTheOwner.name, 'fix the build, too');
    assert.deepEqual(
      fake.world.threads().map((thread) => thread.name),
      ['작업', 'fix the build, too'],
    );
  });

  it('starts a thread without a message: private unless the body names another type', async (t) => {
    const fake = await setup(t);
    const path = `/channels/${IDS.channel}/threads`;

    const byDefault = await call(fake, 'POST', path, { body: { name: 'quiet' } });
    const asPublic = await call(fake, 'POST', path, {
      body: { name: 'open', type: CHANNEL_TYPE.PUBLIC_THREAD },
    });

    const otherType = await call(fake, 'POST', path, {
      body: { name: 'announcement', type: CHANNEL_TYPE.ANNOUNCEMENT_THREAD },
    });
    const inDirect = await call(fake, 'POST', `/channels/${IDS.dm}/threads`, { body: { name: 'private' } });

    assert.equal(byDefault.status, 201);
    assert.equal(byDefault.json.type, CHANNEL_TYPE.PRIVATE_THREAD);
    assert.equal(asPublic.json.type, CHANNEL_TYPE.PUBLIC_THREAD);
    assert.notEqual(asPublic.json.id, byDefault.json.id);
    assert.equal(asPublic.json.parent_id, IDS.channel);
    assert.deepEqual([refused(otherType), errorPath(otherType)], [{ status: 400, code: 50035 }, 'type']);
    assert.deepEqual(refused(inDirect), { status: 400, code: 50024 });
    assert.deepEqual(
      fake.world.messagesIn(IDS.channel).map((message) => [message.type, message.content]),
      [[MESSAGE_TYPE.THREAD_CREATED, 'open']],
      'a public thread leaves a notice in the channel, a private one does not',
    );
  });

  it('starts a post in a forum: a thread and a first message of the same id', async (t) => {
    const fake = await setup(t);

    const started = await call(fake, 'POST', `/channels/${IDS.forum}/threads`, {
      body: { name: 'release notes', message: { content: 'draft', allowed_mentions: { parse: [] } } },
    });
    const direct = await post(fake, IDS.forum, { content: 'not into a forum' });
    const withoutMessage = await call(fake, 'POST', `/channels/${IDS.forum}/threads`, {
      body: { name: 'nothing' },
    });

    assert.equal(started.status, 201);
    assert.equal(started.json.type, CHANNEL_TYPE.PUBLIC_THREAD);
    assert.equal(started.json.parent_id, IDS.forum);
    const first = started.json.message as Json;
    assert.equal(first.id, started.json.id);
    assert.equal(first.channel_id, started.json.id);
    assert.equal(first.content, 'draft');
    assert.deepEqual(fake.world.message(first.id as string)?.allowedMentions, { parse: [] });
    assert.deepEqual(refused(direct), { status: 400, code: 40058 });
    assert.deepEqual(refused(withoutMessage), { status: 400, code: 50006 });
    assert.deepEqual(
      fake.world.threads().map((thread) => thread.id),
      [started.json.id],
      'a post that is refused leaves no thread behind',
    );
    assert.equal(started.json.message_count, 0, 'the first message of a post is not counted');
    await post(fake, started.json.id as string, { content: 'a second message' });
    assert.equal((await call(fake, 'GET', `/channels/${String(started.json.id)}`)).json.message_count, 1);
  });

  it('posts into a thread by the id of the thread, and makes the bot a member of it', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const thread = fake.owner.startThread(source, 'a task');

    const posted = await post(fake, thread.id, { content: 'on it' });
    const members = await call(fake, 'GET', `/channels/${thread.id}/thread-members`);

    assert.equal(posted.json.channel_id, thread.id);
    assert.deepEqual(
      members.list.map((member) => member.user_id),
      [IDS.owner, IDS.bot],
    );
    assert.equal(fake.world.channels.get(thread.id)?.messageCount, 1);
  });

  it('archives a thread of the bot, takes no edit and no reaction in it, and reopens it with a message', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, {
      body: { name: 'task' },
    });
    const inThread = await post(fake, source.id, { content: 'working' });
    const message = `/channels/${source.id}/messages/${inThread.json.id}`;

    const archived = await call(fake, 'PATCH', `/channels/${source.id}`, { body: { archived: true } });
    const edit = await call(fake, 'PATCH', message, { body: { content: 'done' } });
    const reaction = await call(fake, 'PUT', `${message}/reactions/${encodeURIComponent(CHECK)}/@me`);
    const rename = await call(fake, 'PATCH', `/channels/${source.id}`, { body: { name: 'renamed' } });
    const join = await call(fake, 'PUT', `/channels/${source.id}/thread-members/@me`);
    const refusedPost = await post(fake, source.id, {
      content: 'a reply to nothing',
      message_reference: { message_id: String(FIRST_MADE_ID + 900n) },
    });
    const stillClosed = fake.world.channels.get(source.id)?.archived;
    const reopening = await post(fake, source.id, { content: 'back' });

    assert.equal((archived.json.thread_metadata as Json).archived, true);
    assert.deepEqual(
      [refusedPost.status, stillClosed],
      [400, true],
      'a message that is refused reopens nothing',
    );
    assert.deepEqual(refused(edit), { status: 400, code: 50083 });
    assert.deepEqual(refused(reaction), { status: 400, code: 50083 });
    assert.deepEqual(refused(rename), { status: 400, code: 50083 });
    assert.deepEqual(refused(join), { status: 400, code: 50083 });
    assert.equal(reopening.status, 200);
    assert.equal(fake.world.channels.get(source.id)?.archived, false);
  });

  it('unarchives with a PATCH, and renames a thread of its own', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, {
      body: { name: 'task' },
    });
    await call(fake, 'PATCH', `/channels/${source.id}`, { body: { archived: true } });

    const reopened = await call(fake, 'PATCH', `/channels/${source.id}`, { body: { archived: false } });
    const renamed = await call(fake, 'PATCH', `/channels/${source.id}`, {
      body: { name: 'the task, renamed' },
    });

    assert.equal((reopened.json.thread_metadata as Json).archived, false);
    assert.equal(renamed.json.name, 'the task, renamed');
  });

  it('keeps the bot out of a locked thread, and from changing a thread that is not its own', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const thread = fake.owner.startThread(source, 'the owner started this');
    const posted = await post(fake, thread.id, { content: 'on it' });

    const rename = await call(fake, 'PATCH', `/channels/${thread.id}`, { body: { name: 'mine now' } });
    const lock = await call(fake, 'PATCH', `/channels/${thread.id}`, { body: { locked: true } });
    fake.owner.lock(thread);
    const post2 = await post(fake, thread.id, { content: 'still here' });
    const edit = await call(fake, 'PATCH', `/channels/${thread.id}/messages/${posted.json.id}`, {
      body: { content: 'x' },
    });
    fake.owner.archive(thread);
    const reopen = await call(fake, 'PATCH', `/channels/${thread.id}`, { body: { archived: false } });
    const post3 = await post(fake, thread.id, { content: 'knock' });
    const channel = await call(fake, 'PATCH', `/channels/${IDS.channel}`, {
      body: { name: 'renamed-by-bot' },
    });

    assert.deepEqual(refused(rename), { status: 403, code: 50013 });
    assert.deepEqual(refused(lock), { status: 403, code: 50013 });
    assert.deepEqual(refused(post2), { status: 403, code: 160005 });
    assert.deepEqual(refused(edit), { status: 403, code: 160005 });
    assert.deepEqual(refused(reopen), { status: 403, code: 160005 });
    assert.deepEqual(refused(post3), { status: 403, code: 160005 });
    assert.equal(fake.world.channels.get(thread.id)?.archived, true);
    assert.deepEqual(refused(channel), { status: 403, code: 50013 });
  });

  it('lets a bot that manages threads do what a moderator does', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const thread = fake.owner.startThread(source, 'the owner started this');
    fake.world.botManagesThreads = true;

    const locked = await call(fake, 'PATCH', `/channels/${thread.id}`, {
      body: { locked: true, name: 'locked by the bot' },
    });
    const posted = await post(fake, thread.id, { content: 'a moderator may' });

    assert.equal((locked.json.thread_metadata as Json).locked, true);
    assert.equal(locked.json.name, 'locked by the bot');
    assert.equal(posted.status, 200);
  });

  it('changes the time after which a thread of its own is hidden', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, {
      body: { name: 'task' },
    });

    const changed = await call(fake, 'PATCH', `/channels/${source.id}`, {
      body: { auto_archive_duration: 60 },
    });
    const unknown = await call(fake, 'PATCH', `/channels/${source.id}`, {
      body: { auto_archive_duration: 61 },
    });

    assert.equal(at(changed.json, 'thread_metadata', 'auto_archive_duration'), 60);
    assert.deepEqual(refused(unknown), { status: 400, code: 50035 });
    assert.equal(fake.world.eventsNamed('THREAD_UPDATE').length, 1);
  });

  it('refuses a message into a category, and the members of what is no thread', async (t) => {
    const fake = await setup(t);
    const category = fake.world.addChannel({ type: CHANNEL_TYPE.GUILD_CATEGORY, name: 'machines' });

    const intoCategory = await post(fake, category.id, { content: 'x' });
    const joinChannel = await call(fake, 'PUT', `/channels/${IDS.channel}/thread-members/@me`);
    const leaveChannel = await call(fake, 'DELETE', `/channels/${IDS.channel}/thread-members/@me`);

    assert.deepEqual(refused(intoCategory), { status: 400, code: 50008 });
    assert.deepEqual(refused(joinChannel), { status: 400, code: 50024 });
    assert.deepEqual(refused(leaveChannel), { status: 400, code: 50024 });
  });

  it('joins, lists, shows and leaves the members of a thread, and adds somebody', async (t) => {
    const fake = await setup(t);
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'task');
    const members = `/channels/${thread.id}/thread-members`;

    const notYet = await call(fake, 'GET', `${members}/${IDS.bot}`);
    const joined = await call(fake, 'PUT', `${members}/@me`);
    const own = await call(fake, 'GET', `${members}/${IDS.bot}`);
    const added = await call(fake, 'PUT', `${members}/${IDS.stranger}`);
    const listed = await call(fake, 'GET', members);
    const nobody = await call(fake, 'PUT', `${members}/${String(FIRST_MADE_ID + 900n)}`);
    const removal = await call(fake, 'DELETE', `${members}/${IDS.stranger}`);
    const left = await call(fake, 'DELETE', `${members}/@me`);

    assert.deepEqual(refused(notYet), { status: 404, code: 10007 });
    assert.equal(joined.status, 204);
    assert.deepEqual(
      fake.world.messagesIn(thread.id).map((message) => [message.type, message.mentions]),
      [[MESSAGE_TYPE.RECIPIENT_ADD, [IDS.stranger]]],
      'joining leaves no notice, being added by somebody else does',
    );
    assert.deepEqual([own.json.id, own.json.user_id], [thread.id, IDS.bot]);
    assert.equal(added.status, 204);
    assert.deepEqual(
      listed.list.map((member) => member.user_id),
      [IDS.owner, IDS.bot, IDS.stranger],
    );
    assert.deepEqual(refused(nobody), { status: 404, code: 10013 });
    assert.deepEqual(refused(removal), { status: 403, code: 50013 });
    assert.equal(left.status, 204);
    assert.deepEqual(
      [...(fake.world.channels.get(thread.id)?.members.keys() ?? [])],
      [IDS.owner, IDS.stranger],
    );
  });

  it("lists the threads that are open, the newest first, with the bot's membership of them", async (t) => {
    const fake = await setup(t);
    const first = fake.owner.startThread(fake.owner.post(IDS.channel, 'one'), 'first');
    const second = fake.owner.startThread(fake.owner.post(IDS.channel, 'two'), 'second');
    const closed = fake.owner.startThread(fake.owner.post(IDS.channel, 'three'), 'closed');
    fake.owner.archive(closed);
    await post(fake, first.id, { content: 'the bot joins by writing' });

    const active = await call(fake, 'GET', `/guilds/${IDS.guild}/threads/active`);

    assert.deepEqual(
      (active.json.threads as Json[]).map((thread) => thread.id),
      [second.id, first.id],
    );
    assert.deepEqual(
      (active.json.members as Json[]).map((member) => [member.id, member.user_id]),
      [[first.id, IDS.bot]],
    );
  });

  it('lists the first message of a thread that was started from a message as a message of type 21', async (t) => {
    const fake = await setup(t);
    const source = fake.owner.post(IDS.channel, 'a task');
    const thread = fake.owner.startThread(source, 'task');
    fake.owner.post(thread.id, 'more about it');

    const listed = await call(fake, 'GET', `/channels/${thread.id}/messages`);

    assert.deepEqual(
      listed.list.map((message) => [message.type, message.id === thread.id, message.content]),
      [
        [MESSAGE_TYPE.DEFAULT, false, 'more about it'],
        [MESSAGE_TYPE.THREAD_STARTER_MESSAGE, true, ''],
      ],
    );
    const starter = listed.list[1] ?? {};
    assert.deepEqual(starter.message_reference, {
      message_id: source.id,
      channel_id: IDS.channel,
      guild_id: IDS.guild,
    });
    assert.equal((starter.referenced_message as Json).content, 'a task');
  });
});

// ============================================================================= clicks

describe('FakeDiscord: the interaction callback', SUITE, () => {
  /** A card of the bot with two buttons, and a click of the owner on the first. */
  async function clicked(
    fake: FakeDiscord,
  ): Promise<{ card: Answer; click: InteractionPayload; path: string }> {
    const card = await post(fake, IDS.channel, {
      content: 'Approval needed',
      components: [row(button('approve:1'), button('deny:1', 'Deny', BUTTON_STYLE.DANGER))],
      allowed_mentions: { parse: [] },
    });
    const click = fake.owner.click(card.json.id as string, 'approve:1');
    return { card, click, path: `/interactions/${click.id}/${click.token}/callback` };
  }

  it('takes one answer within the deadline, without any Authorization header', async (t) => {
    const fake = await setup(t);
    const { click, path } = await clicked(fake);

    const answered = await call(fake, 'POST', path, {
      body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE },
      authorization: null,
    });

    assert.equal(answered.status, 204);
    assert.equal(answered.text, '');
    const kept = fake.world.interactions.get(click.id);
    assert.equal(kept?.answered?.type, CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE);
    assert.deepEqual(kept?.refused, []);
    assert.equal(fake.calls(ROUTES.interactionCallback)[0]?.tokenKind, 'none');
  });

  it('refuses a second answer with 40060', async (t) => {
    const fake = await setup(t);
    const { click, path } = await clicked(fake);
    await call(fake, 'POST', path, { body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE } });

    const second = await call(fake, 'POST', path, { body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE } });

    assert.deepEqual(refused(second), { status: 400, code: 40060 });
    assert.deepEqual(
      fake.world.interactions.get(click.id)?.refused.map((entry) => entry.code),
      [40060],
    );
  });

  it('refuses an answer after the deadline the test set with 10062', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock, interactionDeadlineMs: 250 });
    const { click, path } = await clicked(fake);

    clock += 251;
    const late = await call(fake, 'POST', path, { body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE } });

    assert.deepEqual(refused(late), { status: 404, code: 10062 });
    assert.equal(fake.world.interactions.get(click.id)?.answered, undefined);
    assert.deepEqual(
      fake.world.interactions.get(click.id)?.refused.map((entry) => entry.code),
      [10062],
    );
  });

  it('takes an answer at the very end of the deadline, which is three seconds unless set', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    const { path } = await clicked(fake);

    clock += 3000;
    const inTime = await call(fake, 'POST', path, { body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE } });

    assert.equal(LIMITS.interactionDeadlineMs, 3000);
    assert.equal(fake.world.interactionDeadlineMs, 3000);
    assert.equal(inTime.status, 204);
  });

  it('refuses an answer to a click it does not know, or with another token', async (t) => {
    const fake = await setup(t);
    const { click } = await clicked(fake);
    const body = { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE };

    const wrongToken = await call(fake, 'POST', `/interactions/${click.id}/not-the-token/callback`, { body });
    const wrongId = await call(
      fake,
      'POST',
      `/interactions/${String(FIRST_MADE_ID + 900n)}/${click.token}/callback`,
      { body },
    );
    const badType = await call(fake, 'POST', `/interactions/${click.id}/${click.token}/callback`, {
      body: { type: 99 },
    });

    assert.deepEqual(refused(wrongToken), { status: 404, code: 10062 });
    assert.deepEqual(refused(wrongId), { status: 404, code: 10062 });
    assert.deepEqual(refused(badType), { status: 400, code: 50035 });
    assert.equal(fake.world.interactions.get(click.id)?.answered, undefined);
  });

  it('changes the message the button is on with type 7, and says what it made when asked', async (t) => {
    const fake = await setup(t);
    const { card, click, path } = await clicked(fake);
    const data = { content: 'Approved', components: [], allowed_mentions: { parse: [] } };

    const answered = await call(fake, 'POST', `${path}?with_response=true`, {
      body: { type: CALLBACK_TYPE.UPDATE_MESSAGE, data },
    });

    assert.equal(answered.status, 200);
    assert.deepEqual(answered.json.interaction, {
      id: click.id,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      response_message_id: card.json.id,
    });
    const resource = answered.json.resource as Json;
    assert.equal(resource.type, CALLBACK_TYPE.UPDATE_MESSAGE);
    assert.equal((resource.message as Json).content, 'Approved');
    const kept = fake.world.message(card.json.id as string);
    assert.deepEqual([kept?.content, kept?.components], ['Approved', []]);
    assert.deepEqual(kept?.sent.at(-1), { kind: 'callback', body: data });
  });

  it('parses only user mentions in an answer that brings no allowed_mentions', async (t) => {
    const fake = await setup(t);
    const { card, path } = await clicked(fake);

    await call(fake, 'POST', path, {
      body: {
        type: CALLBACK_TYPE.UPDATE_MESSAGE,
        data: { content: `<@${IDS.stranger}> <@&${IDS.role}> @everyone` },
      },
    });

    const kept = fake.world.message(card.json.id as string);
    assert.deepEqual(
      [kept?.mentions, kept?.mentionRoles, kept?.mentionEveryone],
      [[IDS.stranger], [], false],
    );
  });

  it('makes a message that is still loading with type 5', async (t) => {
    const fake = await setup(t);
    const { click, path } = await clicked(fake);

    const answered = await call(fake, 'POST', `${path}?with_response=true`, {
      body: { type: CALLBACK_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE },
    });

    const made = fake.world.botMessages().at(-1);
    assert.equal(answered.status, 200);
    assert.deepEqual([made?.content, made?.flags, made?.interactionId], ['', MESSAGE_FLAG.LOADING, click.id]);
    assert.deepEqual(at(answered.json, 'interaction', 'response_message_id'), made?.id);
    assert.deepEqual(at(fake.world.eventsNamed('MESSAGE_CREATE').at(-1)?.d, 'id'), made?.id);
  });

  it('posts a new message with type 4, for the clicker alone when it is ephemeral', async (t) => {
    const fake = await setup(t);
    const { click, path } = await clicked(fake);

    const answered = await call(fake, 'POST', `${path}?with_response=true`, {
      body: {
        type: CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: 'only you see this',
          flags: MESSAGE_FLAG.EPHEMERAL,
          allowed_mentions: { parse: [] },
        },
      },
    });

    const made = (answered.json.resource as Json).message as Json;
    assert.equal(made.content, 'only you see this');
    assert.equal(made.flags, MESSAGE_FLAG.EPHEMERAL);
    assert.equal((made.interaction_metadata as Json).id, click.id);
    const event = fake.world.eventsNamed('MESSAGE_CREATE').at(-1);
    assert.equal(event?.intent, INTENT.DIRECT_MESSAGES);
    assert.equal(event?.d.guild_id, undefined);
    assert.equal(event?.d.member, undefined);
  });
});

// ============================================================================= rate limits and scripts

describe('FakeDiscord: rate limits', SUITE, () => {
  it('puts the rate-limit headers on every answer it makes itself, also on a refusal', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    fake.setBucket(ROUTES.createMessage, { limit: 5, windowMs: 2000 });
    const limits = (answer: Answer): (string | null)[] =>
      ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-reset-after'].map(
        (name) => answer.headers.get(name),
      );

    const first = await post(fake, IDS.channel, { content: 'one' });
    clock += 500;
    const refusedOne = await post(fake, IDS.channel, {});
    const elsewhere = await call(fake, 'GET', '/users/@me');
    const unknown = await call(fake, 'GET', '/voice/regions');

    assert.deepEqual(limits(first), ['5', '4', '1800000002.000', '2.000']);
    assert.deepEqual(limits(refusedOne), ['5', '3', '1800000002.000', '1.500']);
    assert.equal(refusedOne.status, 400);
    assert.deepEqual(limits(elsewhere).slice(0, 2), ['10000', '9999']);
    assert.deepEqual(limits(unknown).slice(0, 2), ['10000', '9999']);
    const bucket = first.headers.get('x-ratelimit-bucket');
    assert.match(bucket ?? '', /^[0-9a-f]{32}$/);
    assert.equal(refusedOne.headers.get('x-ratelimit-bucket'), bucket);
    assert.notEqual(elsewhere.headers.get('x-ratelimit-bucket'), bucket);
  });

  it('answers a request beyond the bucket of its route with a 429 of the scope user', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    fake.setBucket(ROUTES.createMessage, { limit: 2, windowMs: 1500 });
    await post(fake, IDS.channel, { content: 'one' });
    await post(fake, IDS.channel, { content: 'two' });
    clock += 250;

    const limited = await post(fake, IDS.channel, { content: 'three' });
    const otherChannel = await post(fake, IDS.otherChannel, { content: 'another bucket' });
    clock += 1250;
    const afterReset = await post(fake, IDS.channel, { content: 'three' });

    assert.equal(limited.status, 429);
    assert.deepEqual(limited.json, {
      message: 'You are being rate limited.',
      global: false,
      retry_after: 1.25,
    });
    assert.equal(limited.headers.get('retry-after'), '2');
    assert.equal(limited.headers.get('x-ratelimit-scope'), 'user');
    assert.equal(limited.headers.get('x-ratelimit-global'), null);
    assert.equal(limited.headers.get('x-ratelimit-limit'), '2');
    assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
    assert.equal(limited.headers.get('x-ratelimit-reset-after'), '1.250');
    assert.equal(limited.headers.get('x-ratelimit-reset'), '1800000001.500', 'on the clock of the stand-in');
    assert.match(limited.headers.get('x-ratelimit-bucket') ?? '', /^[0-9a-f]{32}$/);
    assert.equal(otherChannel.status, 200);
    assert.equal(otherChannel.headers.get('x-ratelimit-bucket'), limited.headers.get('x-ratelimit-bucket'));
    assert.equal(afterReset.status, 200);
    assert.equal(fake.world.botMessages().length, 4);
  });

  it('answers a request beyond the limit on all requests with a 429 of the scope global', async (t) => {
    const clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock });
    fake.globalLimit = { limit: 2, windowMs: 4000 };
    await call(fake, 'GET', '/users/@me');
    await call(fake, 'GET', `/channels/${IDS.channel}`);
    const card = fake.world
      .person(IDS.bot)
      .post(IDS.channel, 'card', { body: { components: [row(button('ok'))] } });
    const click = fake.owner.click(card, 'ok');

    const limited = await call(fake, 'GET', '/applications/@me');
    const callback = await call(fake, 'POST', `/interactions/${click.id}/${click.token}/callback`, {
      body: { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE },
    });

    assert.equal(limited.status, 429);
    assert.deepEqual(limited.json, { message: 'You are being rate limited.', global: true, retry_after: 4 });
    assert.equal(limited.headers.get('retry-after'), '4');
    assert.equal(limited.headers.get('x-ratelimit-global'), 'true');
    assert.equal(limited.headers.get('x-ratelimit-scope'), 'global');
    assert.equal(limited.headers.get('x-ratelimit-bucket'), null);
    assert.equal(
      callback.status,
      204,
      'the routes of interactions are not bound to the limit on all requests',
    );
  });

  it('makes each kind of 429 for a script: of the route, of all requests, and of a shared resource', async (t) => {
    const fake = await setup(t);
    const answer = async (response: FakeResponse): Promise<Answer> => {
      fake.script(ROUTES.createMessage, () => response);
      return post(fake, IDS.channel, { content: 'x' });
    };
    const named = (response: Answer, names: string[]): (string | null)[] =>
      names.map((name) => response.headers.get(name));
    const all = [
      'retry-after',
      'x-ratelimit-scope',
      'x-ratelimit-global',
      'x-ratelimit-limit',
      'x-ratelimit-remaining',
      'x-ratelimit-reset-after',
      'x-ratelimit-bucket',
    ];

    const user = await answer(
      answers.rateLimited({ retryAfter: 0.3, limit: 5, bucket: 'abcd1234', now: NOW }),
    );
    const global = await answer(answers.rateLimited({ scope: 'global', retryAfter: 64.57 }));
    const before = Date.now();
    const shared = await answer(
      answers.rateLimited({ scope: 'shared', retryAfter: 1336.57, limit: 10, remaining: 9 }),
    );
    const after = Date.now();
    const bare = await answer(answers.rateLimited({ header: null, inBody: null }));
    const coded = await answer(answers.rateLimited({ retryAfter: 2, header: 'soon', code: 20028 }));

    assert.equal(user.status, 429);
    assert.deepEqual(user.json, { message: 'You are being rate limited.', global: false, retry_after: 0.3 });
    assert.deepEqual(named(user, all), ['1', 'user', null, '5', '0', '0.300', 'abcd1234']);
    assert.equal(
      user.headers.get('x-ratelimit-reset'),
      '1800000000.300',
      'counted from the time it was given',
    );
    assert.deepEqual(global.json, {
      message: 'You are being rate limited.',
      global: true,
      retry_after: 64.57,
    });
    assert.deepEqual(named(global, all), ['65', 'global', 'true', null, null, null, null]);
    assert.equal(global.headers.get('x-ratelimit-reset'), null);
    assert.deepEqual(shared.json, {
      message: 'The resource is being rate limited.',
      global: false,
      retry_after: 1336.57,
    });
    assert.deepEqual(named(shared, all).slice(0, 6), ['1337', 'shared', null, '10', '9', '1336.570']);
    const sharedReset = Number(shared.headers.get('x-ratelimit-reset')) * 1000;
    assert.ok(
      sharedReset >= before + 1_336_570 - 1 && sharedReset <= after + 1_336_570 + 1,
      'without a time it is counted from the clock of the machine',
    );
    assert.deepEqual(bare.json, { message: 'You are being rate limited.', global: false });
    assert.equal(bare.headers.get('retry-after'), null);
    assert.deepEqual(coded.json, {
      message: 'You are being rate limited.',
      global: false,
      retry_after: 2,
      code: 20028,
    });
    assert.equal(coded.headers.get('retry-after'), 'soon');
    assert.deepEqual(fake.world.botMessages(), []);
  });
});

describe('FakeDiscord: scripted answers', SUITE, () => {
  it('answers the next request of a route with a script, once, and several in the order they were set', async (t) => {
    const fake = await setup(t);
    fake.script(ROUTES.createMessage, () => answers.error(403, 50013));
    fake.script(ROUTES.createMessage, () => answers.error(404, 10003, 'Unknown Channel'));
    fake.script(ROUTES.editMessage, () => answers.status(500));

    const first = await post(fake, IDS.channel, { content: 'x' });
    const pending = fake.pendingScripts();
    const second = await post(fake, IDS.channel, { content: 'x' });
    const third = await post(fake, IDS.channel, { content: 'x' });

    assert.deepEqual(first.json, { message: 'You lack permissions to perform that action', code: 50013 });
    assert.equal(first.status, 403);
    assert.equal(
      first.headers.get('x-ratelimit-limit'),
      null,
      'a scripted answer is sent as it was scripted',
    );
    assert.deepEqual(pending, [ROUTES.createMessage, ROUTES.editMessage]);
    assert.deepEqual(second.json, { message: 'Unknown Channel', code: 10003 });
    assert.equal(third.status, 200);
    assert.deepEqual(fake.pendingScripts(), [ROUTES.editMessage]);
    assert.deepEqual(
      fake.calls(ROUTES.createMessage).map((request) => request.responded),
      [403, 404, 200],
    );
  });

  it("answers with any status, a 5xx with Discord's body, and a body that is no JSON", async (t) => {
    const fake = await setup(t);
    const answer = async (response: FakeResponse): Promise<Answer> => {
      fake.script('*', () => response);
      return call(fake, 'GET', '/users/@me');
    };

    const teapot = await answer(
      answers.json(418, { message: 'short and stout', code: 0 }, { 'x-test': 'yes' }),
    );
    const unavailable = await answer(answers.serverError(503));
    const page = await answer(answers.notJson());
    const okPage = await answer(answers.notJson(200, 'not what was asked for'));

    assert.equal(teapot.status, 418);
    assert.equal(teapot.headers.get('x-test'), 'yes');
    assert.deepEqual(unavailable.json, { message: '503: Service Unavailable', code: 0 });
    assert.equal(unavailable.status, 503);
    assert.equal(page.status, 502);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(page.text, /502 Bad Gateway/);
    assert.equal(okPage.status, 200);
    assert.equal(okPage.text, 'not what was asked for');
  });

  it('resets the connection, cuts an answer off, and leaves a request without an answer', async (t) => {
    const fake = await setup(t);
    const failure = async (response: FakeResponse, signal?: AbortSignal): Promise<string> => {
      fake.script(ROUTES.currentUser, () => response);
      const options = signal === undefined ? {} : { signal };
      return call(fake, 'GET', '/users/@me', options).then(
        () => 'answered',
        (error: Error) => error.name,
      );
    };

    const reset = await failure(answers.reset());
    const cut = await failure(answers.cut(answers.json(200, { id: IDS.bot, padding: 'x'.repeat(200) }), 20));
    const hung = await failure(answers.hang(), AbortSignal.timeout(100));
    const abandoned = await fake.until(() => fake.requests[2]?.abandonedAt);

    assert.equal(reset, 'TypeError');
    assert.equal(cut, 'TypeError');
    assert.equal(hung, 'TimeoutError');
    assert.deepEqual(
      fake.requests.map((request) => request.responded),
      ['reset', 'cut', 'hung'],
    );
    assert.ok(abandoned !== undefined, 'the stand-in did not notice that the client gave up');
    assert.equal((await call(fake, 'GET', '/users/@me')).status, 200);
  });

  it('holds an answer back until the test releases it, and has recorded the request meanwhile', async (t) => {
    const fake = await setup(t);
    const release = fake.hold(ROUTES.createMessage);
    let answered = false;

    const pending = post(fake, IDS.channel, { content: 'held' }).then((answer) => {
      answered = true;
      return answer;
    });
    const arrived = await fake.waitForCalls(ROUTES.createMessage);
    await fake.barrier();
    const before = { answered, made: fake.world.botMessages().length, responded: arrived?.[0]?.responded };
    const meanwhile = await post(fake, IDS.channel, { content: 'the next one is not held' });
    const stillHeld = !answered;
    release();
    const answer = await pending;

    assert.deepEqual(before, { answered: false, made: 0, responded: undefined });
    assert.deepEqual([meanwhile.status, stillHeld], [200, true]);
    assert.equal(answer.status, 200);
    assert.deepEqual(
      fake.world.botMessages().map((message) => message.content),
      ['the next one is not held', 'held'],
    );
  });

  it('answers a redirect that a client must not follow', async (t) => {
    const fake = await setup(t);
    fake.script(ROUTES.currentUser, () => answers.redirect(`${fake.origin}/elsewhere`));

    const redirected = await call(fake, 'GET', '/users/@me');

    assert.equal(redirected.status, 302);
    assert.equal(redirected.headers.get('location'), `${fake.origin}/elsewhere`);
    assert.deepEqual(
      fake.requests.map((request) => request.path),
      ['/users/@me'],
    );
  });

  it('refuses a route that is not written as a method and a path', async (t) => {
    const fake = await setup(t);

    assert.throws(() => fake.script('chat.postMessage', () => answers.status(200)), /is no route/);
    assert.throws(() => fake.handle('FETCH /users/@me', () => answers.status(200)), /is no route/);
    assert.throws(() => fake.hold('POST channels'), /is no route/);
    assert.throws(() => fake.setBucket('', { limit: 1, windowMs: 1 }), /is no route/);
    assert.throws(() => fake.calls('GET'), /is no route/);
  });
});

describe('FakeDiscord: what a test file adds', SUITE, () => {
  it('answers every request of a route with a registered handler, after its scripts are used up', async (t) => {
    const fake = await setup(t);
    fake.handle(ROUTES.currentUser, () => answers.json(200, { id: IDS.bot, handled: true }));
    fake.script(ROUTES.currentUser, () => answers.status(503));

    const scripted = await call(fake, 'GET', '/users/@me');
    const handled = await call(fake, 'GET', '/users/@me');
    const again = await call(fake, 'GET', '/users/@me');

    assert.equal(scripted.status, 503);
    assert.deepEqual(handled.json, { id: IDS.bot, handled: true });
    assert.deepEqual(again.json, { id: IDS.bot, handled: true });
  });

  it('lets a handler pass the request on, and change what the stand-in answers', async (t) => {
    const fake = await setup(t);
    const seen: string[] = [];
    fake.handle(ROUTES.createMessage, async (request, next) => {
      seen.push('first');
      if ((request.body as Json).content === 'refuse me') return answers.error(400, 20028, 'slow down');
      return next();
    });
    fake.handle(ROUTES.createMessage, async (_request, next) => {
      seen.push('last');
      const answer = await next();
      return { ...answer, headers: { ...answer.headers, 'x-seen': 'yes' } };
    });

    const passed = await post(fake, IDS.channel, { content: 'let me through' });
    const stopped = await post(fake, IDS.channel, { content: 'refuse me' });

    assert.equal(passed.status, 200);
    assert.equal(passed.json.content, 'let me through');
    assert.equal(passed.headers.get('x-seen'), 'yes');
    assert.equal(passed.headers.get('x-ratelimit-limit'), '10000');
    assert.deepEqual(refused(stopped), { status: 400, code: 20028 });
    assert.equal(stopped.headers.get('x-seen'), 'yes');
    assert.deepEqual(seen, ['last', 'first', 'last', 'first']);
    assert.equal(fake.world.botMessages().length, 1);
  });

  it('lets a script pass the request on as well', async (t) => {
    const fake = await setup(t);
    fake.script(ROUTES.createMessage, async (_request, next) => {
      const answer = await next();
      return { ...answer, status: 201 };
    });

    const created = await post(fake, IDS.channel, { content: 'made, with another status' });

    assert.equal(created.status, 201);
    assert.equal(created.json.content, 'made, with another status');
  });

  it('takes a route it does not know, with its parameters', async (t) => {
    const fake = await setup(t);
    const pins = 'GET /channels/:channel/messages/pins';
    fake.handle(pins, (request) => answers.json(200, { items: [], asked: routeParams(pins, request) }));

    const answer = await call(fake, 'GET', `/channels/${IDS.channel}/messages/pins`);
    const anyMethod = fake.calls('* /channels/:channel/messages/pins');

    assert.deepEqual(answer.json, { items: [], asked: { channel: IDS.channel } });
    assert.equal(fake.calls(pins).length, 1);
    assert.equal(anyMethod.length, 1);
    assert.equal(fake.requests[0]?.route, ROUTES.message, 'the stand-in itself reads the path as a message');
  });

  it('answers a refusal of the model that a handler lets through as it answers its own', async (t) => {
    const fake = await setup(t);
    const original = 'PATCH /webhooks/:application/:token/messages/@original';
    const card = await post(fake, IDS.channel, { content: 'a card' });
    fake.handle(original, (request) => {
      const edited = fake.world.editMessage(
        IDS.channel,
        String(card.json.id),
        fake.world.bot,
        request.body as Json,
      );
      return answers.json(200, fake.world.messageJson(edited));
    });
    const path = `/webhooks/${IDS.application}/a-token/messages/@original`;

    const changed = await call(fake, 'PATCH', path, { body: { content: 'changed' } });
    const tooLong = await call(fake, 'PATCH', path, { body: { content: 'x'.repeat(2001) } });

    assert.equal(changed.json.content, 'changed');
    assert.deepEqual(refused(tooLong), { status: 400, code: 50035 });
    assert.equal(errorPath(tooLong), 'content');
    assert.equal(fake.calls(original)[1]?.responded, 400);
    assert.deepEqual(fake.failures, []);
  });

  it('takes a registration back when the test says so', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const seen: string[] = [];
    const offHandle = fake.handle(ROUTES.currentUser, () => answers.status(503));
    const offConnect = fake.onConnect((_socket, next) => {
      seen.push('connect');
      next();
    });
    const offFrame = fake.onFrame((_frame, _socket, next) => {
      seen.push('frame');
      next();
    });
    const offDispatch = fake.onDispatch(() => null);

    const handled = await call(fake, 'GET', '/users/@me');
    fake.dispatch('DROPPED', {});
    await connect(t, fake);
    const withHooks = await wire.settled();
    for (const off of [offHandle, offConnect, offFrame, offDispatch]) off();
    const own = await call(fake, 'GET', '/users/@me');
    fake.dispatch('DELIVERED', {});
    await connect(t, fake);
    const withoutHooks = await wire.settled();

    assert.equal(handled.status, 503);
    assert.deepEqual(withHooks, []);
    assert.equal(own.status, 200);
    assert.deepEqual(
      withoutHooks.map((payload) => payload.t),
      ['DELIVERED'],
    );
    assert.deepEqual(seen, ['connect', 'frame']);
  });

  it('records each request with its method, path, headers, the body as sent and parsed, and the answer', async (t) => {
    const fake = await setup(t);
    const body = { content: 'recorded', allowed_mentions: { parse: [] } };

    const created = await call(fake, 'POST', `/channels/${IDS.channel}/messages?wait=true`, {
      body,
      headers: { 'x-audit-log-reason': 'a test' },
    });

    const [request] = fake.requests;
    assert.ok(request !== undefined);
    assert.equal(request.method, 'POST');
    assert.equal(request.path, `/channels/${IDS.channel}/messages`);
    assert.equal(request.url, `/api/v10/channels/${IDS.channel}/messages?wait=true`);
    assert.deepEqual(request.query, { wait: 'true' });
    assert.equal(request.route, ROUTES.createMessage);
    assert.deepEqual(request.params, { channel: IDS.channel });
    assert.equal(request.headers['user-agent'], USER_AGENT);
    assert.equal(request.headers['x-audit-log-reason'], 'a test');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual([request.authScheme, request.tokenKind], ['Bot', 'bot']);
    assert.equal(request.contentType, 'application/json');
    assert.equal(request.rawBody, JSON.stringify(body));
    assert.equal(request.bytes, JSON.stringify(body).length);
    assert.deepEqual(request.body, body);
    assert.equal(request.responded, 200);
    assert.equal(request.response?.status, 200);
    assert.equal(at(request.response?.body, 'id'), created.json.id);
    assert.equal(request.response?.headers['content-type'], 'application/json');
    assert.ok(request.t >= 0 && request.t <= fake.now());
  });
});

// ============================================================================= the gateway

describe('FakeDiscord: the gateway handshake', SUITE, () => {
  it('says Hello with the interval the test chose', async (t) => {
    const fake = await setup(t, { heartbeatIntervalMs: 1234 });

    const wire = await open(t, `${fake.gatewayAddress}?v=10&encoding=json`);
    const hello = await wire.take();

    assert.deepEqual([hello.op, hello.s, hello.t], [OP.HELLO, null, null]);
    assert.equal((hello.d as Json).heartbeat_interval, 1234);
    assert.deepEqual(
      fake.connections.map((connection) => [connection.id, connection.path, connection.query]),
      [[1, '/gateway/', { v: '10', encoding: 'json' }]],
    );
    assert.equal(LIMITS.heartbeatIntervalMs, 45_000);
  });

  it('keeps Hello back when told to, until the test sends it', async (t) => {
    const fake = await setup(t);
    fake.helloOnConnect = false;
    const wire = await open(t, `${fake.gatewayAddress}?v=10&encoding=json`);
    await fake.barrier();
    const before = fake.sent.length;

    fake.heartbeatIntervalMs = 77;
    fake.sendHello();

    assert.equal(before, 0);
    assert.equal(((await wire.take()).d as Json).heartbeat_interval, 77);
  });

  it('records an Identify by its token kind, intents and properties, and answers READY and GUILD_CREATE', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);
    const properties = { os: 'darwin', browser: 'bridge', device: 'bridge' };

    wire.send({
      op: OP.IDENTIFY,
      d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties, shard: [0, 1], compress: false },
    });
    const ready = await wire.take();
    const guild = await wire.take();

    assert.deepEqual([ready.op, ready.t, ready.s], [OP.DISPATCH, 'READY', 1]);
    const data = ready.d as Json;
    assert.equal(data.v, 10);
    assert.equal((data.user as Json).id, IDS.bot);
    assert.deepEqual(data.guilds, [{ id: IDS.guild, unavailable: true }]);
    // documented: events/gateway-events (Ready): the application "Contains `id`, `flags`, and
    // `flags_new`"; resources/application (Application Flags): `flags_new` is the same bits as text.
    assert.deepEqual(data.application, {
      id: IDS.application,
      flags: APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED,
      flags_new: String(APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED),
    });
    assert.equal(data.resume_gateway_url, fake.resumeAddress);
    assert.deepEqual(data.shard, [0, 1]);
    assert.match(String(data.session_id), /^[0-9a-f]{32}$/);
    assert.deepEqual([guild.t, guild.s], ['GUILD_CREATE', 2]);
    const server = guild.d as Json;
    assert.equal(server.id, IDS.guild);
    assert.deepEqual(
      (server.channels as Json[]).map((channel) => [channel.id, channel.guild_id]),
      [
        [IDS.channel, undefined],
        [IDS.otherChannel, undefined],
        [IDS.forum, undefined],
      ],
    );
    assert.deepEqual(
      (server.members as Json[]).map((member) => (member.user as Json).id),
      [IDS.bot],
    );
    assert.deepEqual(fake.identifies, [
      {
        t: fake.identifies[0]?.t,
        connId: 1,
        tokenKind: 'bot',
        intents: BRIDGE_INTENTS,
        properties,
        shard: [0, 1],
        compress: false,
        outcome: 'ready',
        sessionId: data.session_id,
        sessionStartsLeft: 999,
      },
    ]);
    assert.deepEqual(
      fake.sessions.map((entry) => [entry.id, entry.intents, entry.seq, entry.valid, entry.connId]),
      [[data.session_id, BRIDGE_INTENTS, 2, true, 1]],
    );
  });

  it('names the resume address the test set, and lists the threads that are open in GUILD_CREATE', async (t) => {
    const fake = await setup(t);
    fake.resumeGatewayUrl = 'wss://resume.stand-in.invalid';
    const open1 = fake.owner.startThread(fake.owner.post(IDS.channel, 'one'), 'open');
    const closed = fake.owner.startThread(fake.owner.post(IDS.channel, 'two'), 'closed');
    fake.owner.archive(closed);
    const wire = await connect(t, fake);

    const ready = await wire.identify();
    const guild = (await wire.dispatch('GUILD_CREATE')).d as Json;

    assert.equal(ready.resume_gateway_url, 'wss://resume.stand-in.invalid');
    assert.deepEqual(
      (guild.threads as Json[]).map((thread) => thread.id),
      [open1.id],
    );
    assert.equal(at(guild, 'threads', 0, 'member'), undefined, 'the bot is no member of that thread');
  });

  it('lists a thread the bot is a member of with its membership, without the ids of thread and user', async (t) => {
    const fake = await setup(t);
    const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'task');
    await post(fake, thread.id, { content: 'joining by writing' });
    const wire = await connect(t, fake);

    await wire.identify();
    const guild = (await wire.dispatch('GUILD_CREATE')).d as Json;

    assert.deepEqual(Object.keys(at(guild, 'threads', 0, 'member') as Json).sort(), [
      'flags',
      'join_timestamp',
    ]);
    assert.equal(at(guild, 'threads', 0, 'guild_id'), undefined);
    assert.equal(at(guild, 'member_count'), 4);
  });

  it('sends no GUILD_CREATE to a session without the guilds intent', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    await wire.identify(INTENT.GUILD_MESSAGES);

    assert.deepEqual(await wire.settled(), []);
  });

  it('shows in the application of READY what the test switched in the Developer Portal, as GET /applications/@me does', async (t) => {
    const fake = await setup(t);
    const readyWith = async (switched: number): Promise<Json> => {
      fake.world.privilegedIntents = switched;
      const wire = await connect(t, fake);
      const ready = await wire.identify(INTENT.GUILD_MESSAGES);
      const application = await call(fake, 'GET', '/applications/@me');
      assert.deepEqual(
        [(ready.application as Json).flags, (ready.application as Json).flags_new],
        [application.json.flags, application.json.flags_new],
      );
      return ready.application as Json;
    };

    const none = await readyWith(0);
    const content = await readyWith(INTENT.MESSAGE_CONTENT);
    const all = await readyWith(PRIVILEGED_INTENTS);

    assert.deepEqual(none, { id: IDS.application, flags: 0, flags_new: '0' });
    assert.equal(content.flags, APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED);
    assert.equal(
      all.flags,
      APPLICATION_FLAG.GATEWAY_PRESENCE_LIMITED |
        APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED |
        APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED,
    );
    assert.equal(all.flags_new, String(all.flags));
  });

  it('shows the flags of the application in READY as null, or not at all, when the test says so', async (t) => {
    const fake = await setup(t);
    const readyWith = async (shown: 'null' | 'missing'): Promise<unknown> => {
      fake.world.applicationFlagsShown = shown;
      const wire = await connect(t, fake);
      return (await wire.identify(INTENT.GUILD_MESSAGES)).application;
    };

    assert.deepEqual(await readyWith('null'), { id: IDS.application, flags: null, flags_new: null });
    assert.deepEqual(await readyWith('missing'), { id: IDS.application });
  });

  it("closes with Discord's code for a wrong token, intents that are none, and intents that are not allowed", async (t) => {
    const fake = await setup(t);
    fake.world.privilegedIntents = INTENT.MESSAGE_CONTENT;
    const closeOf = async (d: Json): Promise<number> => {
      const wire = await connect(t, fake);
      wire.send({ op: OP.IDENTIFY, d: { properties: {}, ...d } });
      return (await wire.closed).code;
    };

    const wrongToken = await closeOf({ token: 'not.the.token', intents: BRIDGE_INTENTS });
    const prefixed = await closeOf({ token: `Bot ${BOT_TOKEN}`, intents: BRIDGE_INTENTS });
    const noToken = await closeOf({ intents: BRIDGE_INTENTS });
    const unknownBit = await closeOf({ token: BOT_TOKEN, intents: 1 << 30 });
    const noIntents = await closeOf({ token: BOT_TOKEN });
    const members = await closeOf({ token: BOT_TOKEN, intents: INTENT.GUILDS | INTENT.GUILD_MEMBERS });
    const badShard = await closeOf({ token: BOT_TOKEN, intents: INTENT.GUILDS, shard: [3, 2] });
    fake.world.privilegedIntents = 0;
    const content = await closeOf({ token: BOT_TOKEN, intents: BRIDGE_INTENTS });

    assert.deepEqual([wrongToken, prefixed, noToken], [4004, 4004, 4004]);
    assert.deepEqual([unknownBit, noIntents], [4013, 4013]);
    assert.deepEqual([members, content], [4014, 4014]);
    assert.equal(badShard, 4010);
    assert.deepEqual(
      fake.identifies.map((identify) => [identify.tokenKind, identify.outcome, identify.closeCode]),
      [
        ['other', 'closed', 4004],
        ['other', 'closed', 4004],
        ['none', 'closed', 4004],
        ['bot', 'closed', 4013],
        ['bot', 'closed', 4013],
        ['bot', 'closed', 4014],
        ['bot', 'closed', 4010],
        ['bot', 'closed', 4014],
      ],
    );
    assert.deepEqual(fake.sessions, []);
    assert.deepEqual(
      [CLOSE.AUTHENTICATION_FAILED, CLOSE.INVALID_INTENTS, CLOSE.DISALLOWED_INTENTS, CLOSE.INVALID_SHARD],
      [4004, 4013, 4014, 4010],
    );
    for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) assert.ok(CLOSE_WITHOUT_RECONNECT.has(code));
    for (const code of [4000, 4001, 4002, 4003, 4005, 4007, 4008, 4009])
      assert.ok(!CLOSE_WITHOUT_RECONNECT.has(code));
    assert.equal(PRIVILEGED_INTENTS, INTENT.GUILD_MEMBERS | INTENT.GUILD_PRESENCES | INTENT.MESSAGE_CONTENT);
    assert.equal(ALL_INTENTS & (1 << 30), 0);
  });

  it("closes with Discord's code for what a client must not send", async (t) => {
    const fake = await setup(t);
    const closeAfter = async (act: (wire: Wire) => Promise<void> | void): Promise<number> => {
      const wire = await connect(t, fake);
      await act(wire);
      return (await wire.closed).code;
    };

    const twice = await closeAfter(async (wire) => {
      await wire.identify();
      wire.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
    });
    const tooEarly = await closeAfter((wire) =>
      wire.send({ op: OP.PRESENCE_UPDATE, d: { status: 'online' } }),
    );
    const unknownOp = await closeAfter((wire) => wire.send({ op: 5, d: null }));
    const notJson = await closeAfter((wire) => wire.socket.send('hello'));
    const noOp = await closeAfter((wire) => wire.send({ d: null }));
    const binary = await closeAfter((wire) => wire.socket.send(new Uint8Array([1, 2, 3])));
    const tooLarge = await closeAfter((wire) =>
      wire.send({ op: OP.HEARTBEAT, d: null, padding: 'x'.repeat(4096) }),
    );

    await fake.waitForNoConnections();

    assert.deepEqual([twice, tooEarly, unknownOp], [4005, 4003, 4001]);
    assert.deepEqual(
      fake.identifies.map((entry) => [entry.outcome, entry.closeCode, entry.sessionStartsLeft]),
      [
        ['ready', undefined, 999],
        ['closed', 4005, 999],
      ],
      'a second Identify on a connection takes no session start',
    );
    assert.deepEqual([notJson, noOp, binary, tooLarge], [4002, 4002, 4002, 4002]);
    assert.equal(LIMITS.gatewayPayloadBytes, 4096);
    assert.deepEqual(
      fake.frames
        .filter((frame) => frame.op === undefined)
        .map((frame) => [frame.binary, frame.text, frame.bytes]),
      [
        [false, 'hello', 5],
        [false, '{"d":null}', 10],
        [true, '', 3],
      ],
    );
    assert.deepEqual(
      fake.connections.map((connection) => connection.closedBy),
      Array.from({ length: 7 }, () => 'stand-in'),
    );
  });

  it('takes the size a payload may have from the limits a test set', async (t) => {
    const fake = await setup(t);
    fake.world.limits.gatewayPayloadBytes = 64;
    const within = await connect(t, fake);
    const beyond = await connect(t, fake);

    within.send({ op: OP.HEARTBEAT, d: null, padding: 'x'.repeat(20) });
    const acknowledged = await within.take();
    beyond.send({ op: OP.HEARTBEAT, d: null, padding: 'x'.repeat(64) });
    const closed = await beyond.closed;

    assert.equal(acknowledged.op, OP.HEARTBEAT_ACK);
    assert.equal(closed.code, 4002);
  });

  it('takes every other opcode the documentation lets a client send, of a session, without acting on it', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    wire.send({ op: OP.PRESENCE_UPDATE, d: { since: null, activities: [], status: 'online', afk: false } });
    wire.send({ op: OP.VOICE_STATE_UPDATE, d: { guild_id: IDS.guild, channel_id: null } });
    wire.send({ op: OP.REQUEST_GUILD_MEMBERS, d: { guild_id: IDS.guild, query: '', limit: 0 } });
    wire.send({ op: OP.REQUEST_SOUNDBOARD_SOUNDS, d: { guild_ids: [IDS.guild] } });
    wire.send({ op: OP.REQUEST_CHANNEL_INFO, d: { guild_id: IDS.guild, fields: ['status'] } });

    assert.deepEqual(await wire.settled(), []);
    assert.equal(fake.openConnections().length, 1);
  });

  it('closes with 4003 for each of them before an Identify, and with 4001 for a number that is no opcode of the table', async (t) => {
    const fake = await setup(t);
    const closeOf = async (op: number, identified: boolean): Promise<number> => {
      const wire = await connect(t, fake);
      if (identified) await wire.identify();
      wire.send({ op, d: null });
      return (await wire.closed).code;
    };
    const sendable = [
      OP.PRESENCE_UPDATE,
      OP.VOICE_STATE_UPDATE,
      OP.REQUEST_GUILD_MEMBERS,
      OP.REQUEST_SOUNDBOARD_SOUNDS,
      OP.REQUEST_CHANNEL_INFO,
    ];
    // The numbers next to the opcodes of the table.
    const others = [5, 12, 30, 32, 42, 44];
    assert.deepEqual(
      others.filter((op) => (Object.values(OP) as number[]).includes(op)),
      [],
    );

    const tooEarly: number[] = [];
    for (const op of sendable) tooEarly.push(await closeOf(op, false));
    const unknown: number[] = [];
    for (const op of others) unknown.push(await closeOf(op, true));

    assert.deepEqual(
      tooEarly,
      sendable.map(() => CLOSE.NOT_AUTHENTICATED),
    );
    assert.deepEqual(
      unknown,
      others.map(() => CLOSE.UNKNOWN_OPCODE),
    );
    assert.deepEqual([CLOSE.NOT_AUTHENTICATED, CLOSE.UNKNOWN_OPCODE], [4003, 4001]);
  });

  it('refuses a socket that asks for another version, another encoding or compression', async (t) => {
    const fake = await setup(t);

    const noVersion = await attempt(`${fake.gatewayAddress}?encoding=json`);
    const otherVersion = await attempt(`${fake.gatewayAddress}?v=9&encoding=json`);
    const otherEncoding = await attempt(`${fake.gatewayAddress}?v=10&encoding=etf`);
    const noQuery = await attempt(fake.gatewayAddress);
    const compressed = await attempt(`${fake.gatewayAddress}?v=10&encoding=json&compress=zlib-stream`);
    fake.requireGatewayQuery = false;
    const unasked = await open(t, fake.gatewayAddress);

    assert.deepEqual([noVersion.code, otherVersion.code], [4012, 4012]);
    assert.deepEqual([otherEncoding.code, noQuery.code, compressed.code], [1006, 1006, 1006]);
    assert.deepEqual(
      fake.refusedUpgrades.map((refusal) => refusal.url.slice('/gateway/'.length)),
      ['?v=10&encoding=etf', '', '?v=10&encoding=json&compress=zlib-stream'],
    );
    assert.equal((await unasked.take()).op, OP.HELLO);
    assert.equal(CLOSE.INVALID_API_VERSION, 4012);
  });
});

describe('FakeDiscord: heartbeats', SUITE, () => {
  it('acknowledges a heartbeat, before an Identify too, and records what it carried', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    wire.send({ op: OP.HEARTBEAT, d: null });
    const first = await wire.take();
    await wire.identify(INTENT.GUILD_MESSAGES);
    wire.send({ op: OP.HEARTBEAT, d: 1 });
    const second = await wire.take();

    assert.deepEqual(first, { t: null, s: null, op: OP.HEARTBEAT_ACK, d: null });
    assert.deepEqual(second, { t: null, s: null, op: OP.HEARTBEAT_ACK, d: null });
    assert.deepEqual(
      fake.heartbeats.map((beat) => [beat.connId, beat.seq, beat.acknowledged]),
      [
        [1, null, true],
        [1, 1, true],
      ],
    );
    assert.ok((fake.heartbeats[0]?.t ?? -1) >= 0);
  });

  it('leaves heartbeats without an acknowledgement when told to, and still sends what happens', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    fake.ackHeartbeats = false;

    wire.send({ op: OP.HEARTBEAT, d: 2 });
    await fake.waitForHeartbeats(1);
    fake.owner.post(IDS.channel, 'still delivered');
    const next = await wire.take();

    assert.equal(next.t, 'MESSAGE_CREATE');
    assert.deepEqual(
      fake.heartbeats.map((beat) => beat.acknowledged),
      [false],
    );
    assert.deepEqual(
      fake.sent.filter((frame) => frame.op === OP.HEARTBEAT_ACK),
      [],
    );
  });

  it('asks for a heartbeat when the test says so', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    fake.requestHeartbeat();

    assert.deepEqual(await wire.take(), { t: null, s: null, op: OP.HEARTBEAT, d: null });
  });

  it('leaves a ping of the WebSocket protocol without a pong unless told to answer', async (t) => {
    // The WebSocket of Node cannot send a ping; the client of the package "ws" can.
    const fake = await setup(t);
    const socket = new PackageSocket(`${fake.gatewayAddress}?v=10&encoding=json`);
    t.after(() => socket.terminate());
    let pongs = 0;
    socket.on('pong', () => {
      pongs += 1;
    });
    await new Promise<void>((resolve) => socket.once('message', () => resolve()));

    socket.ping();
    await fake.until(() => (fake.pings.length === 1 ? true : undefined));
    await fake.barrier();
    const unanswered = pongs;
    fake.answerPings = true;
    socket.ping();
    await new Promise<void>((resolve) => socket.once('pong', () => resolve()));

    assert.equal(unanswered, 0);
    assert.equal(pongs, 1);
    assert.deepEqual(
      fake.pings.map((ping) => ping.connId),
      [1, 1],
    );
  });

  it('closes a connection that sends more than the test allows with 4008', async (t) => {
    const fake = await setup(t);
    fake.sendLimit = { limit: 3, windowMs: 60_000 };
    const wire = await connect(t, fake);

    for (let count = 0; count < 4; count += 1) wire.send({ op: OP.HEARTBEAT, d: null });

    assert.equal((await wire.closed).code, CLOSE.RATE_LIMITED);
    assert.equal(fake.heartbeats.length, 3);
    assert.deepEqual([LIMITS.gatewaySends, LIMITS.gatewaySendsWindowMs], [120, 60_000]);
  });
});

describe('FakeDiscord: the budget of session starts', SUITE, () => {
  it("takes one from the session starts for each Identify with the bot's token", async (t) => {
    const fake = await setup(t);
    fake.setSessionStarts({ remaining: 10 });
    const identify = async (d: Json): Promise<void> => {
      const wire = await connect(t, fake);
      wire.send({ op: OP.IDENTIFY, d: { properties: {}, ...d } });
      await fake.waitForIdentifies(fake.identifies.length + 1);
    };

    await identify({ token: BOT_TOKEN, intents: BRIDGE_INTENTS });
    await identify({ token: 'not.the.token', intents: BRIDGE_INTENTS });
    await identify({ token: BOT_TOKEN, intents: BRIDGE_INTENTS });
    await identify({ token: BOT_TOKEN, intents: INTENT.GUILD_PRESENCES });

    assert.deepEqual(
      fake.identifies.map((entry) => [entry.outcome, entry.sessionStartsLeft]),
      [
        ['ready', 9],
        ['closed', 9],
        ['ready', 8],
        ['closed', 7],
      ],
    );
    assert.equal(((await call(fake, 'GET', '/gateway/bot')).json.session_start_limit as Json).remaining, 7);
    assert.deepEqual([LIMITS.sessionStarts, LIMITS.sessionStartsWindowMs], [1000, 86_400_000]);
  });

  it('gives the last session start to an Identify, resets the token at the next, and ends every session', async (t) => {
    const fake = await setup(t);
    fake.setSessionStarts({ remaining: 1 });
    const { wire: running } = await session(t, fake);
    const resetByTheLast = fake.tokenWasReset;
    const wire = await connect(t, fake);

    wire.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
    const closes = [(await wire.closed).code, (await running.closed).code];
    const afterwards = await call(fake, 'GET', '/users/@me');

    assert.equal(resetByTheLast, false);
    assert.deepEqual(closes, [4004, 4004]);
    assert.equal(fake.tokenWasReset, true);
    assert.notEqual(fake.botToken, BOT_TOKEN);
    assert.equal(afterwards.status, 401);
    assert.deepEqual(
      fake.sessions.map((entry) => entry.valid),
      [false],
    );
    assert.deepEqual(
      fake.identifies.map((entry) => [entry.outcome, entry.closeCode, entry.sessionStartsLeft]),
      [
        ['ready', undefined, 0],
        ['closed', 4004, 0],
      ],
    );
    assert.equal(fake.sessionStartLimit.remaining, 0);
  });

  it('answers a second Identify within the window with Invalid Session, and one after it with READY', async (t) => {
    let clock = 1_800_000_000_000;
    const fake = await setup(t, { now: () => clock, identifyWindowMs: 5000 });
    await session(t, fake);

    clock += 4999;
    const tooSoon = await connect(t, fake);
    tooSoon.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
    const refusal = await tooSoon.take();
    clock += 1;
    const inTime = await connect(t, fake);
    const ready = await inTime.identify();

    assert.deepEqual(refusal, { t: null, s: null, op: OP.INVALID_SESSION, d: false });
    assert.equal(typeof ready.session_id, 'string');
    assert.deepEqual(
      fake.identifies.map((entry) => [entry.outcome, entry.sessionStartsLeft]),
      [
        ['ready', 999],
        ['invalid_session', 998],
        ['ready', 997],
      ],
    );
    assert.equal(LIMITS.identifyWindowMs, 5000);
  });
});

describe('FakeDiscord: what a session receives', SUITE, () => {
  it('sends what a person does to a session whose intents ask for it, in the order it happened', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    const first = fake.owner.post(IDS.channel, 'one');
    const second = fake.owner.post(IDS.channel, 'two');
    fake.owner.edit(first, 'one, edited');
    fake.owner.remove(second);
    fake.owner.react(first, EYES);
    const arrived = await wire.settled();

    assert.deepEqual(
      arrived.map((payload) => [payload.op, payload.t, payload.s]),
      [
        [0, 'MESSAGE_CREATE', 3],
        [0, 'MESSAGE_CREATE', 4],
        [0, 'MESSAGE_UPDATE', 5],
        [0, 'MESSAGE_DELETE', 6],
        [0, 'MESSAGE_REACTION_ADD', 7],
      ],
    );
    assert.deepEqual(arrived[0]?.d, first);
    assert.deepEqual(arrived[3]?.d, { id: second.id, channel_id: IDS.channel, guild_id: IDS.guild });
    assert.deepEqual(
      fake.sessions[0]?.log.map((entry) => entry.t),
      [
        'READY',
        'GUILD_CREATE',
        'MESSAGE_CREATE',
        'MESSAGE_CREATE',
        'MESSAGE_UPDATE',
        'MESSAGE_DELETE',
        'MESSAGE_REACTION_ADD',
      ],
    );
  });

  it('sends nothing of an intent a session did not ask for', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake, INTENT.DIRECT_MESSAGES | INTENT.MESSAGE_CONTENT);

    const inChannel = fake.owner.post(IDS.channel, 'in the server');
    fake.owner.react(inChannel, EYES);
    fake.owner.typing(IDS.channel);
    const thread = fake.owner.startThread(inChannel, 'a thread');
    await call(fake, 'PUT', `/channels/${thread.id}/thread-members/@me`);
    const direct = fake.owner.dm('in private');
    fake.owner.react(direct, EYES);
    const arrived = await wire.settled();

    assert.deepEqual(
      arrived.map((payload) => [payload.t, (payload.d as Json).id]),
      [['MESSAGE_CREATE', direct.id]],
    );
  });

  it('lists the roles of the server in GUILD_CREATE, and sends a role that is made, changed or deleted to a session with the guilds intent alone', async (t) => {
    // documented: events/gateway (List of Intents): GUILDS carries GUILD_ROLE_CREATE,
    // GUILD_ROLE_UPDATE and GUILD_ROLE_DELETE; events/gateway-events (Guild Role Create, Guild
    // Role Update): `guild_id` and `role`; (Guild Role Delete): `guild_id` and `role_id`.
    const fake = await setup(t);
    const wire = await connect(t, fake);
    await wire.identify();
    const listed = (await wire.dispatch('GUILD_CREATE')).d as Json;
    const { wire: withoutGuilds } = await session(t, fake, INTENT.GUILD_MESSAGES);

    const auditors = fake.world.addRole({ name: 'auditors' });
    fake.world.changeRole(auditors.id, { name: 'reviewers', mentionable: false });
    fake.world.removeRole(auditors.id);
    fake.world.removeRole(IDS.botRole);
    const again = fake.world.addRole({ name: 'bridge-bot', mentionable: false, botId: IDS.bot });
    const arrived = await wire.settled();
    const withoutTheIntent = await withoutGuilds.settled();
    const guild = await call(fake, 'GET', `/guilds/${IDS.guild}`);

    assert.deepEqual(
      (listed.roles as Json[]).map((role) => [role.id, role.tags]),
      [
        [IDS.guild, undefined],
        [IDS.role, undefined],
        [IDS.botRole, { bot_id: IDS.bot }],
      ],
    );
    const role = (payload: Payload | undefined): Json => at(payload?.d, 'role') as Json;
    assert.deepEqual(
      arrived.map((payload) => [payload.t, (payload.d as Json).guild_id]),
      [
        ['GUILD_ROLE_CREATE', IDS.guild],
        ['GUILD_ROLE_UPDATE', IDS.guild],
        ['GUILD_ROLE_DELETE', IDS.guild],
        ['GUILD_ROLE_DELETE', IDS.guild],
        ['GUILD_ROLE_CREATE', IDS.guild],
      ],
    );
    assert.deepEqual(
      [arrived[0], arrived[1], arrived[4]].map((payload) => {
        const { id, name, mentionable, managed, tags } = role(payload);
        return [id, name, mentionable, managed, tags];
      }),
      [
        [auditors.id, 'auditors', true, false, undefined],
        [auditors.id, 'reviewers', false, false, undefined],
        [again.id, 'bridge-bot', false, true, { bot_id: IDS.bot }],
      ],
    );
    assert.deepEqual(arrived[2]?.d, { guild_id: IDS.guild, role_id: auditors.id });
    assert.deepEqual(arrived[3]?.d, { guild_id: IDS.guild, role_id: IDS.botRole });
    // What is left is what the server lists from now on, and a role that is gone can be named by nobody.
    assert.deepEqual(
      (guild.json.roles as Json[]).map((entry) => entry.id),
      [IDS.guild, IDS.role, again.id],
    );
    assert.deepEqual(fake.owner.post(IDS.channel, `<@&${IDS.botRole}> <@&${again.id}>`).mention_roles, [
      again.id,
    ]);
    assert.deepEqual(withoutTheIntent, []);
    assert.throws(() => fake.world.changeRole(auditors.id, { name: 'x' }), /no role/);
    assert.throws(() => fake.world.removeRole(auditors.id), /no role/);
  });

  it('sends reactions and typing under the intents of their own, apart for the server and for direct messages', async (t) => {
    const fake = await setup(t);
    const inChannel = fake.owner.post(IDS.channel, 'in the server');
    const direct = fake.owner.dm('in private');
    const { wire } = await session(t, fake, INTENT.DIRECT_MESSAGE_REACTIONS | INTENT.GUILD_MESSAGE_TYPING);
    const { wire: other } = await session(
      t,
      fake,
      INTENT.GUILD_MESSAGE_REACTIONS | INTENT.DIRECT_MESSAGE_TYPING,
    );

    fake.owner.react(inChannel, EYES);
    fake.owner.react(direct, EYES);
    fake.owner.typing(IDS.channel);
    fake.owner.typing(IDS.dm);
    const seen = (payloads: Payload[]): unknown[] =>
      payloads.map((payload) => [payload.t, (payload.d as Json).channel_id]);

    assert.deepEqual(seen(await wire.settled()), [
      ['MESSAGE_REACTION_ADD', IDS.dm],
      ['TYPING_START', IDS.channel],
    ]);
    assert.deepEqual(seen(await other.settled()), [
      ['MESSAGE_REACTION_ADD', IDS.channel],
      ['TYPING_START', IDS.dm],
    ]);
  });

  it('sends a click to every session, whatever its intents', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake, 0);
    const card = fake.world
      .person(IDS.bot)
      .post(IDS.channel, 'card', { body: { components: [row(button('ok'))] } });

    const click = fake.owner.click(card, 'ok');

    assert.deepEqual((await wire.take()).d, click);
  });

  it('sends a click on a card of another bot to no session of this bot', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const card = fake.otherBot.post(IDS.channel, 'card', { body: { components: [row(button('ok'))] } });
    await wire.settled();

    const click = fake.owner.click(card, 'ok');

    assert.deepEqual(await wire.settled(), []);
    assert.equal(click.application_id, IDS.otherApplication);
    assert.equal(fake.world.eventsNamed('INTERACTION_CREATE').length, 1);
    // What a test sends itself goes to the session all the same: the click as no Discord would deliver it.
    fake.dispatch('INTERACTION_CREATE', click);
    assert.deepEqual((await wire.take()).d, click);
  });

  it('sends no click over the gateway once the application has an interactions endpoint', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const card = fake.world
      .person(IDS.bot)
      .post(IDS.channel, 'card', { body: { components: [row(button('ok'))] } });
    await wire.settled();
    fake.world.interactionsEndpointUrl = 'https://example.com/interactions';

    const click = fake.owner.click(card, 'ok');

    assert.deepEqual(await wire.settled(), []);
    assert.equal(click.data.custom_id, 'ok');
    assert.equal(fake.world.eventsNamed('INTERACTION_CREATE').length, 1);
  });

  it('sends a message of the server without its content to a session without the content intent', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake, INTENT.GUILD_MESSAGES | INTENT.DIRECT_MESSAGES);
    const card = [row(button('ok'))];

    fake.owner.post(IDS.channel, 'a secret', {
      files: [{ name: 'notes.txt', data: 'notes' }],
      body: { components: card },
    });
    fake.owner.post(IDS.channel, `<@${IDS.bot}> to you`);
    fake.owner.dm('in private');
    fake.world.person(IDS.bot).post(IDS.channel, 'my own words');
    const arrived = (await wire.settled()).map((payload) => payload.d as MessagePayload);

    assert.deepEqual(
      arrived.map((message) => [message.content, message.attachments.length, message.components.length]),
      [
        ['', 0, 0],
        [`<@${IDS.bot}> to you`, 0, 0],
        ['in private', 0, 0],
        ['my own words', 0, 0],
      ],
    );
    assert.equal(arrived[0]?.author.id, IDS.owner, 'who wrote it is still there');
  });

  it("sends the bot's own posts, edits, deletions and reactions back as events", async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const path = `/channels/${IDS.channel}/messages`;

    const created = await post(fake, IDS.channel, { content: 'working', nonce: 'n-1' });
    await call(fake, 'PATCH', `${path}/${created.json.id}`, { body: { content: 'done' } });
    await call(fake, 'PUT', `${path}/${created.json.id}/reactions/${encodeURIComponent(CHECK)}/@me`);
    await call(fake, 'DELETE', `${path}/${created.json.id}/reactions/${encodeURIComponent(CHECK)}/@me`);
    await call(fake, 'DELETE', `${path}/${created.json.id}`);
    const arrived = await wire.settled();

    assert.deepEqual(
      arrived.map((payload) => payload.t),
      [
        'MESSAGE_CREATE',
        'MESSAGE_UPDATE',
        'MESSAGE_REACTION_ADD',
        'MESSAGE_REACTION_REMOVE',
        'MESSAGE_DELETE',
      ],
    );
    const [create, update, reaction, removal, deletion] = arrived.map((payload) => payload.d as Json);
    assert.deepEqual(
      [at(create, 'author', 'id'), create?.content, create?.nonce, create?.guild_id, create?.channel_type],
      [IDS.bot, 'working', 'n-1', IDS.guild, CHANNEL_TYPE.GUILD_TEXT],
    );
    assert.deepEqual(
      [update?.id, update?.content, update?.edited_timestamp !== null],
      [created.json.id, 'done', true],
    );
    assert.deepEqual(
      [
        reaction?.user_id,
        reaction?.message_id,
        reaction?.emoji,
        reaction?.message_author_id,
        reaction?.burst,
        reaction?.type,
      ],
      [IDS.bot, created.json.id, { id: null, name: CHECK }, IDS.bot, false, 0],
    );
    assert.equal(at(reaction, 'member', 'user', 'id'), IDS.bot);
    assert.deepEqual(
      [removal?.user_id, removal?.emoji, removal?.member],
      [IDS.bot, { id: null, name: CHECK }, undefined],
    );
    assert.deepEqual(deletion, { id: created.json.id, channel_id: IDS.channel, guild_id: IDS.guild });
  });

  it('sends what a thread start of the bot brings: the thread, its membership, the changed message, the notice', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const source = fake.owner.post(IDS.channel, 'a task');
    await wire.settled();

    await call(fake, 'POST', `/channels/${IDS.channel}/messages/${source.id}/threads`, {
      body: { name: 'the task' },
    });
    const arrived = await wire.settled();

    assert.deepEqual(
      arrived.map((payload) => payload.t),
      ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_UPDATE', 'MESSAGE_CREATE'],
    );
    const [thread, members, changed, notice] = arrived.map((payload) => payload.d as Json);
    assert.deepEqual([thread?.id, thread?.newly_created, thread?.parent_id], [source.id, true, IDS.channel]);
    assert.deepEqual(
      [at(members, 'added_members', 0, 'user_id'), at(members, 'added_members', 1)],
      [IDS.bot, undefined],
    );
    assert.deepEqual([changed?.id, at(changed, 'thread', 'id')], [source.id, source.id]);
    assert.equal(Number(changed?.flags) & MESSAGE_FLAG.HAS_THREAD, MESSAGE_FLAG.HAS_THREAD);
    assert.deepEqual(
      [notice?.type, notice?.content, notice?.channel_id, at(notice, 'author', 'id')],
      [MESSAGE_TYPE.THREAD_CREATED, 'the task', IDS.channel, IDS.bot],
    );
  });

  it('sends the thread itself to a bot that is added to a thread that exists, without the mark of a new one', async (t) => {
    // documented: events/gateway-events (Thread Create): "Sent when a thread is created, relevant
    // to the current user, or when the current user is added to a thread", with `newly_created`
    // when it is created and with a thread member object when the bot is added to a private
    // thread that exists; topics/threads (Gaining Access to Public Threads): "the Gateway will
    // send a Thread Create event when a user is added to _any_ thread".
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    const byWriting = fake.owner.startThread(fake.owner.post(IDS.channel, 'one'), 'by writing');
    const byJoining = fake.owner.startThread(fake.owner.post(IDS.channel, 'two'), 'by joining');
    const byInvitation = fake.owner.startThreadWithoutMessage(IDS.channel, 'by invitation', {
      private: true,
    });
    await wire.settled();

    await post(fake, byWriting.id, { content: 'on it' });
    const written = await wire.settled();
    await call(fake, 'PUT', `/channels/${byJoining.id}/thread-members/@me`);
    const joined = await wire.settled();
    fake.owner.addToThread(byInvitation, IDS.bot);
    const invited = await wire.settled();
    await post(fake, byWriting.id, { content: 'still on it' });
    fake.owner.addToThread(byWriting, IDS.stranger);
    const later = await wire.settled();

    const names = (payloads: Payload[]): unknown[] => payloads.map((payload) => payload.t);
    assert.deepEqual(names(written), ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_CREATE']);
    assert.deepEqual(names(joined), ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE']);
    assert.deepEqual(names(invited), ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_CREATE']);
    assert.deepEqual(
      names(later),
      ['MESSAGE_CREATE', 'MESSAGE_CREATE'],
      'a member is added no second time, and somebody else who is added is not this bot',
    );
    const threadOf = (payloads: Payload[]): Json => payloads[0]?.d as Json;
    assert.deepEqual(
      [written, joined, invited].map((payloads) => [
        threadOf(payloads).id,
        threadOf(payloads).type,
        threadOf(payloads).parent_id,
        'newly_created' in threadOf(payloads),
      ]),
      [
        [byWriting.id, CHANNEL_TYPE.PUBLIC_THREAD, IDS.channel, false],
        [byJoining.id, CHANNEL_TYPE.PUBLIC_THREAD, IDS.channel, false],
        [byInvitation.id, CHANNEL_TYPE.PRIVATE_THREAD, IDS.channel, false],
      ],
    );
    // The thread is the channel object, as the event of its creation held it.
    assert.deepEqual(
      Object.keys(threadOf(written)).sort(),
      Object.keys(byWriting)
        .filter((key) => key !== 'newly_created')
        .sort(),
    );
    assert.deepEqual(
      [threadOf(written).name, threadOf(written).guild_id, threadOf(written).owner_id],
      ['by writing', IDS.guild, IDS.owner],
    );
    assert.equal(byWriting.newly_created, true);
    assert.equal('member' in threadOf(written), false, 'a public thread comes without the membership');
    assert.deepEqual(
      [at(threadOf(invited), 'member', 'id'), at(threadOf(invited), 'member', 'user_id')],
      [byInvitation.id, IDS.bot],
      'a private thread comes with it',
    );
    assert.deepEqual(
      [written, joined, invited].map((payloads) => at(payloads[1]?.d, 'added_members', 0, 'user_id')),
      [IDS.bot, IDS.bot, IDS.bot],
    );
  });

  it('tells a session without the members intent of thread members only when the bot is one of them', async (t) => {
    const fake = await setup(t);
    fake.world.privilegedIntents = INTENT.MESSAGE_CONTENT | INTENT.GUILD_MEMBERS;
    const { wire } = await session(t, fake);
    const { wire: withMembers } = await session(t, fake, INTENT.GUILDS | INTENT.GUILD_MEMBERS);
    const source = fake.owner.post(IDS.channel, 'a task');
    await wire.settled();

    const thread = fake.owner.startThread(source, 'task');
    await post(fake, thread.id, { content: 'joining by writing' });
    const added = (payloads: Payload[]): unknown[] =>
      payloads
        .filter((payload) => payload.t === 'THREAD_MEMBERS_UPDATE')
        .map((payload) => ((payload.d as Json).added_members as Json[]).map((member) => member.user_id));

    assert.deepEqual(added(await wire.settled()), [[IDS.bot]]);
    assert.deepEqual(added(await withMembers.settled()), [[IDS.owner], [IDS.bot]]);
  });

  it('sends nothing more to a session that has ended', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);

    fake.invalidateSession(ready.session_id as string);
    fake.owner.post(IDS.channel, 'to nobody');
    fake.dispatch('SOMETHING_NEW', {});

    assert.deepEqual(await wire.settled(), []);
    assert.deepEqual(
      fake.sessions.map((entry) => [entry.valid, entry.log.map((logged) => logged.t)]),
      [[false, ['READY', 'GUILD_CREATE']]],
    );
  });

  it('sends a dispatch of the test whatever the intents, to every session or to the one it names', async (t) => {
    const fake = await setup(t);
    const first = await session(t, fake, 0);
    const second = await session(t, fake, 0);

    fake.dispatch('TO_BOTH', { n: 1 });
    fake.dispatch('TO_ONE', { n: 2 }, { sessionId: second.ready.session_id as string });

    assert.deepEqual(
      (await first.wire.settled()).map((payload) => [payload.t, payload.s]),
      [['TO_BOTH', 2]],
    );
    assert.deepEqual(
      (await second.wire.settled()).map((payload) => [payload.t, payload.s]),
      [
        ['TO_BOTH', 2],
        ['TO_ONE', 3],
      ],
    );
  });

  it('sends a dispatch the test hands it, and one of a megabyte, whole', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    fake.dispatch('SOMETHING_NEW', { anything: true });
    const large = fake.dispatchOfSize(1024 * 1024);
    const small = await wire.take();
    const big = await wire.take();

    assert.deepEqual(small, { t: 'SOMETHING_NEW', s: 3, op: OP.DISPATCH, d: { anything: true } });
    assert.deepEqual([big.t, big.s], ['GUILD_MEMBERS_CHUNK', 4]);
    assert.equal(JSON.stringify(big.d).length, 1024 * 1024);
    assert.deepEqual(big.d, large.d);
    assert.equal(fake.sent.at(-1)?.bytes, JSON.stringify(big).length);
  });
});

describe('FakeDiscord: resuming', SUITE, () => {
  it('answers a Resume with what the session missed, in order, and then RESUMED', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);
    fake.owner.post(IDS.channel, 'seen');
    const seen = await wire.take();
    fake.cutConnection();
    await wire.closed;
    fake.owner.post(IDS.channel, 'missed, one');
    fake.owner.post(IDS.channel, 'missed, two');

    const again = await connect(t, fake, fake.resumeAddress);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: seen.s } });
    const replayed = [await again.take(), await again.take(), await again.take()];
    fake.owner.post(IDS.channel, 'after the resume');
    const live = await again.take();

    assert.deepEqual(
      replayed.map((payload) => [payload.t, payload.s, (payload.d as Json).content]),
      [
        ['MESSAGE_CREATE', 4, 'missed, one'],
        ['MESSAGE_CREATE', 5, 'missed, two'],
        ['RESUMED', 6, undefined],
      ],
    );
    assert.deepEqual([live.t, live.s], ['MESSAGE_CREATE', 7]);
    assert.deepEqual(fake.resumes, [
      {
        t: fake.resumes[0]?.t,
        connId: 2,
        tokenKind: 'bot',
        sessionId: ready.session_id,
        seq: 3,
        outcome: 'resumed',
        replayed: 2,
      },
    ]);
    assert.deepEqual(
      fake.connections.map((connection) => [connection.path, connection.sessionId === ready.session_id]),
      [
        ['/gateway/', true],
        ['/resume', true],
      ],
    );
    assert.equal(fake.identifies.length, 1, 'a resume is no Identify');
    assert.equal(fake.sessionStartLimit.remaining, 999, 'and takes no session start');
  });

  it('closes a Resume on a connection that already has a session with 4005, and leaves the session', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);

    wire.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
    const closed = await wire.closed;
    await fake.waitForNoConnections();

    assert.equal(closed.code, 4005);
    assert.deepEqual(
      fake.resumes.map((entry) => [entry.outcome, entry.closeCode]),
      [['closed', 4005]],
    );
    assert.deepEqual(
      fake.sessions.map((entry) => [entry.valid, entry.connId]),
      [[true, undefined]],
    );
  });

  it('answers a Resume of a session that is gone with Invalid Session, not resumable', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);
    fake.cutConnection();
    await wire.closed;
    fake.invalidateSession(ready.session_id as string);

    const again = await connect(t, fake, fake.resumeAddress);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
    const answer = await again.take();
    const unknown = await connect(t, fake, fake.resumeAddress);
    unknown.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: 'no-such-session', seq: 2 } });

    assert.deepEqual(answer, { t: null, s: null, op: OP.INVALID_SESSION, d: false });
    assert.deepEqual(await unknown.take(), answer);
    assert.deepEqual(
      fake.resumes.map((resume) => resume.outcome),
      ['invalid_session', 'invalid_session'],
    );
  });

  it('ends the session when the client closes with 1000, and keeps it after any other code', async (t) => {
    const fake = await setup(t);
    const first = await session(t, fake);
    const second = await session(t, fake);

    first.wire.socket.close(1000);
    second.wire.socket.close(4000);
    await fake.waitForNoConnections();

    assert.deepEqual(
      fake.sessions.map((entry) => [entry.id === first.ready.session_id, entry.valid, entry.connId]),
      [
        [true, false, undefined],
        [false, true, undefined],
      ],
    );
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [
        [1000, 'client'],
        [4000, 'client'],
      ],
    );
  });

  it('closes a Resume with a sequence number the session never had with 4007, and ends the session', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);
    fake.cutConnection();
    await wire.closed;

    const again = await connect(t, fake, fake.resumeAddress);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 99 } });
    const wrongToken = await connect(t, fake, fake.resumeAddress);
    wrongToken.send({ op: OP.RESUME, d: { token: 'not.the.token', session_id: ready.session_id, seq: 2 } });

    assert.equal((await again.closed).code, CLOSE.INVALID_SEQ);
    assert.equal((await wrongToken.closed).code, 4004);
    assert.equal(fake.sessions[0]?.valid, false);
    assert.deepEqual(
      fake.resumes.map((resume) => [resume.tokenKind, resume.outcome, resume.closeCode]),
      [
        ['bot', 'closed', 4007],
        ['other', 'closed', 4004],
      ],
    );
  });

  it('takes a Resume on the first address as well, and lets go of the connection that held the session', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);

    const again = await connect(t, fake);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
    const resumed = await again.take();

    assert.equal(resumed.t, 'RESUMED');
    assert.equal((await wire.closed).code, 4000);
    assert.equal(fake.sessions[0]?.connId, 2);
    assert.equal(fake.sessions[0]?.valid, true);
  });
});

describe('FakeDiscord: what the gateway does to a connection', SUITE, () => {
  it('sends Reconnect and Invalid Session when the test says so', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    fake.sendReconnect();
    fake.sendInvalidSession(true);
    const validAfterTrue = fake.sessions[0]?.valid;
    fake.sendInvalidSession(false);

    assert.deepEqual(await wire.take(), { t: null, s: null, op: OP.RECONNECT, d: null });
    assert.deepEqual(await wire.take(), { t: null, s: null, op: OP.INVALID_SESSION, d: true });
    assert.deepEqual(await wire.take(), { t: null, s: null, op: OP.INVALID_SESSION, d: false });
    assert.equal(validAfterTrue, true);
    assert.equal(fake.sessions[0]?.valid, false);
  });

  it('closes a connection with any code, and the session stays to be resumed', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    fake.closeConnection(4000, { reason: 'try again' });
    const closed = await wire.closed;
    await fake.waitForNoConnections();

    assert.deepEqual(closed, { code: 4000, clean: true });
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [[4000, 'stand-in']],
    );
    assert.equal(fake.sessions[0]?.valid, true);
  });

  it('ends the session when it closes with a code that says the session is over', async (t) => {
    const fake = await setup(t);
    const timedOut = await session(t, fake);
    fake.closeConnection(CLOSE.SESSION_TIMED_OUT);
    await timedOut.wire.closed;
    const badSeq = await session(t, fake);
    fake.closeConnection(CLOSE.INVALID_SEQ);
    await badSeq.wire.closed;
    const rateLimited = await session(t, fake);
    fake.closeConnection(CLOSE.RATE_LIMITED);
    await rateLimited.wire.closed;

    assert.deepEqual(
      fake.sessions.map((entry) => entry.valid),
      [false, false, true],
    );
  });

  it('cuts a connection without a close frame, and resets one', async (t) => {
    const fake = await setup(t);
    const first = await connect(t, fake);
    fake.cutConnection();
    const cut = await first.closed;
    const second = await connect(t, fake);
    fake.cutConnection({ reset: true });
    const reset = await second.closed;
    await fake.waitForNoConnections();

    assert.deepEqual(cut, { code: 1006, clean: false });
    assert.deepEqual(reset, { code: 1006, clean: false });
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [
        [1006, 'stand-in'],
        [1006, 'stand-in'],
      ],
    );
  });

  it('goes silent: no acknowledgement, no dispatch, no end to a close, and still a log for the resume', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);

    fake.silence();
    wire.send({ op: OP.HEARTBEAT, d: 2 });
    fake.owner.post(IDS.channel, 'while nobody listened');
    wire.socket.close(4000);
    await fake.barrier();
    const during = {
      heartbeats: fake.heartbeats.length,
      state: wire.socket.readyState,
      open: fake.openConnections().length,
    };
    const again = await connect(t, fake, fake.resumeAddress);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
    const replayed = await again.take();

    assert.deepEqual(during, { heartbeats: 0, state: WebSocket.CLOSING, open: 1 });
    assert.deepEqual([replayed.t, (replayed.d as Json).content], ['MESSAGE_CREATE', 'while nobody listened']);
    assert.deepEqual(
      fake.sent.filter((frame) => frame.connId === 1).map((frame) => frame.name ?? frame.op),
      [OP.HELLO, 'READY', 'GUILD_CREATE'],
      'what was not written does not count as sent',
    );
  });

  it('never completes a closing handshake when told to, and goes on answering until then', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);

    fake.neverCompleteClose();
    wire.send({ op: OP.HEARTBEAT, d: 2 });
    const stillAnswers = await wire.take();
    wire.socket.close(4000);
    await fake.barrier();
    await fake.barrier();

    assert.equal(stillAnswers.op, OP.HEARTBEAT_ACK);
    assert.equal(wire.socket.readyState, WebSocket.CLOSING);
    assert.deepEqual(
      fake.openConnections().map((connection) => connection.id),
      [1],
    );
  });

  it('sends a frame that is no JSON, and bytes, as they are', async (t) => {
    const fake = await setup(t);
    const texts: unknown[] = [];
    const socket = new WebSocket(`${fake.gatewayAddress}?v=10&encoding=json`);
    socket.binaryType = 'arraybuffer';
    t.after(() => socket.close());
    const three = new Promise<void>((resolve) => {
      socket.addEventListener('message', (event) => {
        texts.push(
          typeof event.data === 'string' ? event.data : [...new Uint8Array(event.data as ArrayBuffer)],
        );
        if (texts.length === 3) resolve();
      });
    });
    await fake.waitForConnections(1);

    fake.sendRaw('not json at all');
    fake.sendRaw(new Uint8Array([1, 2, 3]));
    await three;

    assert.deepEqual(texts.slice(1), ['not json at all', [1, 2, 3]]);
    assert.deepEqual(
      fake.sent.slice(1).map((frame) => [frame.op, frame.d, frame.bytes]),
      [
        [undefined, 'not json at all', 15],
        [undefined, new Uint8Array([1, 2, 3]), 3],
      ],
    );
  });
});

describe('FakeDiscord: scripted answers of the gateway', SUITE, () => {
  it('answers the next Identify as the test says: Invalid Session, a close, Reconnect, or nothing', async (t) => {
    const fake = await setup(t);
    fake.nextIdentify({ invalidSession: true });
    fake.nextIdentify({ close: 4000, reason: 'not now' });
    fake.nextIdentify({ reconnect: true });
    fake.nextIdentify('unanswered');
    const identify = async (): Promise<Wire> => {
      const wire = await connect(t, fake);
      wire.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
      return wire;
    };

    const invalid = await (await identify()).take();
    const closed = await (await identify()).closed;
    const reconnect = await (await identify()).take();
    const silent = await identify();
    const nothing = await silent.settled();
    const normal = await (await connect(t, fake)).identify();

    assert.deepEqual(invalid, { t: null, s: null, op: OP.INVALID_SESSION, d: true });
    assert.equal(closed.code, 4000);
    assert.equal(reconnect.op, OP.RECONNECT);
    assert.deepEqual(nothing, []);
    assert.equal(typeof normal.session_id, 'string');
    assert.deepEqual(
      fake.identifies.map((entry) => [entry.outcome, entry.closeCode, entry.sessionStartsLeft]),
      [
        ['invalid_session', undefined, 999],
        ['closed', 4000, 998],
        ['unanswered', undefined, 997],
        ['unanswered', undefined, 996],
        ['ready', undefined, 995],
      ],
      'an Identify takes a session start whatever answers it',
    );
    assert.equal(fake.sessionStartLimit.remaining, 995);
  });

  it('plays a scripted answer to an Identify also when no session start is left, and resets no token', async (t) => {
    const fake = await setup(t);
    fake.setSessionStarts({ remaining: 0 });
    fake.nextIdentify({ invalidSession: false });
    const wire = await connect(t, fake);

    wire.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
    const answer = await wire.take();

    assert.deepEqual(answer, { t: null, s: null, op: OP.INVALID_SESSION, d: false });
    assert.equal(fake.tokenWasReset, false);
    assert.deepEqual([fake.identifies[0]?.sessionStartsLeft, fake.sessionStartLimit.remaining], [0, 0]);
  });

  it('answers the next Resume as the test says', async (t) => {
    const fake = await setup(t);
    const { wire, ready } = await session(t, fake);
    fake.cutConnection();
    await wire.closed;
    fake.nextResume({ invalidSession: true });
    fake.nextResume({ close: 4000 });
    fake.nextResume({ reconnect: true });
    fake.nextResume('unanswered');
    const resume = async (): Promise<Wire> => {
      const again = await connect(t, fake, fake.resumeAddress);
      again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
      return again;
    };

    const invalid = await (await resume()).take();
    const closed = await (await resume()).closed;
    const reconnect = await (await resume()).take();
    const nothing = await (await resume()).settled();
    const normal = await (await resume()).take();

    assert.deepEqual(invalid, { t: null, s: null, op: OP.INVALID_SESSION, d: true });
    assert.equal(closed.code, 4000);
    assert.equal(reconnect.op, OP.RECONNECT);
    assert.deepEqual(nothing, []);
    assert.equal(normal.t, 'RESUMED', 'none of these answers says that the session is over');
    assert.deepEqual(
      fake.resumes.map((entry) => [entry.outcome, entry.closeCode]),
      [
        ['invalid_session', undefined],
        ['closed', 4000],
        ['unanswered', undefined],
        ['unanswered', undefined],
        ['resumed', undefined],
      ],
    );
  });

  it('ends the session a Resume named when the scripted answer says that it is over', async (t) => {
    const over: HandshakeAnswer[] = [
      { invalidSession: false },
      { close: CLOSE.INVALID_SEQ },
      { close: CLOSE.SESSION_TIMED_OUT },
    ];
    for (const answer of over) {
      const fake = await setup(t);
      const { wire, ready } = await session(t, fake);
      fake.cutConnection();
      await wire.closed;
      fake.nextResume(answer);
      const resume = async (): Promise<Wire> => {
        const again = await connect(t, fake, fake.resumeAddress);
        again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
        return again;
      };

      await resume();
      await fake.waitForResumes(1);
      const second = await (await resume()).take();

      assert.deepEqual(
        second,
        { t: null, s: null, op: OP.INVALID_SESSION, d: false },
        JSON.stringify(answer),
      );
      assert.equal(fake.sessions[0]?.valid, false, JSON.stringify(answer));
    }
  });

  it('refuses the next attempt to open the socket with a status, resets it, or leaves it without an answer', async (t) => {
    const fake = await setup(t);
    const address = `${fake.gatewayAddress}?v=10&encoding=json`;
    fake.nextUpgrade({ status: 503 });
    fake.nextUpgrade('reset');
    fake.nextUpgrade('hang');

    const refusedOne = await attempt(address);
    const resetOne = await attempt(address);
    const hanging = new WebSocket(address);
    t.after(() => hanging.close());
    await fake.until(() => (fake.refusedUpgrades.length === 3 ? true : undefined));
    await fake.barrier();
    const stateOfHanging = hanging.readyState;
    const accepted = await attempt(address);

    assert.deepEqual(
      [refusedOne, resetOne],
      [
        { greeted: false, code: 1006 },
        { greeted: false, code: 1006 },
      ],
    );
    assert.equal(stateOfHanging, WebSocket.CONNECTING);
    assert.deepEqual(
      fake.refusedUpgrades.map((refusal) => refusal.why),
      ['status 503', 'reset', 'left without an answer'],
    );
    assert.equal(accepted.greeted, true);
    assert.equal(fake.connections.length, 1);
  });
});

describe('FakeDiscord: hooks on the socket', SUITE, () => {
  it('lets a test act on a new socket in the place of Hello', async (t) => {
    const fake = await setup(t);
    fake.onConnect((socket, next) => {
      if (socket.id === 1) socket.send({ t: null, s: null, op: OP.RECONNECT, d: null });
      else next();
    });

    const first = await open(t, `${fake.gatewayAddress}?v=10&encoding=json`);
    const second = await open(t, `${fake.gatewayAddress}?v=10&encoding=json`);

    assert.equal((await first.take()).op, OP.RECONNECT);
    assert.equal((await second.take()).op, OP.HELLO);
    assert.deepEqual(await first.settled(), []);
  });

  it('lets a test see a frame first: answer it itself, keep it for later, or pass it on', async (t) => {
    const fake = await setup(t);
    const seen: FakeFrame[] = [];
    let release: () => void = () => {};
    fake.onFrame((frame, socket, next) => {
      seen.push(frame);
      if (frame.op === OP.HEARTBEAT && frame.d === 'answer it yourself') socket.close(4000, 'by the hook');
      else if (frame.op === OP.IDENTIFY) release = next;
      else next();
    });
    const wire = await connect(t, fake);

    wire.send({ op: OP.IDENTIFY, d: { token: BOT_TOKEN, intents: BRIDGE_INTENTS, properties: {} } });
    const held = await wire.settled();
    const before = fake.identifies.length;
    release();
    const ready = await wire.take();
    wire.send({ op: OP.HEARTBEAT, d: 'answer it yourself' });

    assert.deepEqual([held, before], [[], 0]);
    assert.equal(ready.t, 'READY');
    assert.equal((await wire.closed).code, 4000);
    assert.deepEqual(
      seen.map((frame) => frame.op),
      [OP.IDENTIFY, OP.HEARTBEAT, OP.HEARTBEAT],
    );
    assert.equal(fake.heartbeats.length, 1, 'the heartbeat the hook answered never reached the stand-in');
  });

  it('acts once on a frame that a hook handed on twice', async (t) => {
    const fake = await setup(t);
    fake.onFrame((_frame, _socket, next) => {
      next();
      next();
    });
    fake.onConnect((_socket, next) => {
      next();
      next();
    });
    const wire = await open(t, `${fake.gatewayAddress}?v=10&encoding=json`);

    const hello = await wire.take();
    await wire.identify();
    await wire.dispatch('GUILD_CREATE');

    assert.equal(hello.op, OP.HELLO);
    assert.deepEqual(await wire.settled(), []);
    assert.equal(fake.identifies.length, 1);
    assert.equal(fake.openConnections().length, 1);
  });

  it('lets a test change, repeat and drop dispatches', async (t) => {
    const fake = await setup(t);
    const { wire } = await session(t, fake);
    fake.onDispatch((dispatch): FakeDispatch | FakeDispatch[] | null | undefined => {
      if (dispatch.t === 'MESSAGE_DELETE') return null;
      if (dispatch.t === 'MESSAGE_UPDATE')
        return { t: dispatch.t, d: { ...(dispatch.d as Json), marked: true } };
      if (dispatch.t === 'MESSAGE_CREATE') return [dispatch, dispatch];
      return undefined;
    });

    const message = fake.owner.post(IDS.channel, 'twice');
    fake.owner.edit(message, 'changed');
    fake.owner.remove(message);
    fake.owner.typing(IDS.dm);
    fake.dispatch('SOMETHING_NEW', {});
    const arrived = await wire.settled();

    assert.deepEqual(
      arrived.map((payload) => [payload.t, payload.s, (payload.d as Json).marked]),
      [
        ['MESSAGE_CREATE', 3, undefined],
        ['MESSAGE_CREATE', 4, undefined],
        ['MESSAGE_UPDATE', 5, true],
        ['SOMETHING_NEW', 6, undefined],
      ],
    );
  });
});

describe('FakeDiscord: what it records of the socket, and what it never keeps', SUITE, () => {
  it('records every frame of the client with its time, and every frame it sent', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    await wire.identify(INTENT.GUILD_MESSAGES);
    wire.send({ op: OP.HEARTBEAT, d: 1 });
    await wire.take();

    assert.deepEqual(
      fake.frames.map((frame) => [
        frame.connId,
        frame.op,
        frame.binary,
        frame.bytes === frame.text.length || frame.op === OP.IDENTIFY,
      ]),
      [
        [1, OP.IDENTIFY, false, true],
        [1, OP.HEARTBEAT, false, true],
      ],
    );
    assert.ok(fake.frames.every((frame, index) => frame.t >= (fake.frames[index - 1]?.t ?? 0)));
    assert.deepEqual(
      fake.sent.map((frame) => [frame.connId, frame.op, frame.name, frame.s]),
      [
        [1, OP.HELLO, null, null],
        [1, OP.DISPATCH, 'READY', 1],
        [1, OP.HEARTBEAT_ACK, null, null],
      ],
    );
    assert.deepEqual(fake.frames[1]?.text, JSON.stringify({ op: OP.HEARTBEAT, d: 1 }));
  });

  it('keeps no token where a token belongs, and says which one it was', async (t) => {
    const fake = await setup(t);
    await call(fake, 'GET', '/users/@me');
    await call(fake, 'GET', '/users/@me', { authorization: 'Bot not-the-token' });
    const { wire, ready } = await session(t, fake);
    fake.cutConnection();
    await wire.closed;
    const again = await connect(t, fake, fake.resumeAddress);
    again.send({ op: OP.RESUME, d: { token: BOT_TOKEN, session_id: ready.session_id, seq: 2 } });
    await again.dispatch('RESUMED');

    const transcript = fake.transcript();

    assert.equal(BOT_TOKEN_PARTS.length, 3);
    assert.equal(BOT_TOKEN, BOT_TOKEN_PARTS.join('.'));
    for (const secret of [BOT_TOKEN, ...BOT_TOKEN_PARTS, 'not-the-token']) {
      assert.ok(!transcript.includes(secret), `the records hold ${secret}`);
    }
    assert.deepEqual(
      fake.frames.map((frame) => [frame.op, frame.tokenKind, (frame.d as Json).token]),
      [
        [OP.IDENTIFY, 'bot', '<bot-token>'],
        [OP.RESUME, 'bot', '<bot-token>'],
      ],
    );
    assert.match(fake.frames[0]?.text ?? '', /"token":"<bot-token>"/);
    assert.ok(transcript.includes(String(ready.session_id)), 'the transcript holds what was recorded');
  });

  it('keeps a token that stands where none belongs, for a test to find', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    await call(fake, 'GET', `/users/@me?token=${BOT_TOKEN}`);
    await post(fake, IDS.channel, { content: `my token is ${BOT_TOKEN}` });
    await wire.identify(BRIDGE_INTENTS, { properties: { os: BOT_TOKEN } });
    const form = new FormData();
    form.set('payload_json', JSON.stringify({ content: 'a file' }));
    form.set('files[0]', new Blob([`secret=${BOT_TOKEN}`]), 'env.txt');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages`, { form });

    assert.ok(fake.requests[0]?.url.includes(BOT_TOKEN));
    assert.ok(fake.requests[1]?.rawBody.includes(BOT_TOKEN));
    assert.ok(fake.frames[0]?.text.includes(BOT_TOKEN));
    assert.equal(fake.transcript().split(BOT_TOKEN).length - 1 >= 5, true);
  });

  it('holds in its transcript every kind of record: requests, their files, connections and frames', async (t) => {
    const fake = await setup(t);
    fake.nextUpgrade({ status: 503 });
    await attempt(`${fake.gatewayAddress}?v=10&encoding=json&mark=in-a-refused-upgrade`);
    const wire = await open(t, `${fake.gatewayAddress}?v=10&encoding=json&mark=in-the-address`);
    await wire.take();

    await call(fake, 'GET', '/users/@me?mark=in-a-query', { headers: { 'x-mark': 'in-a-header' } });
    await post(fake, IDS.channel, { content: 'mark in-a-body' });
    const form = new FormData();
    form.set('payload_json', JSON.stringify({ content: 'a file' }));
    form.set('files[0]', new Blob(['mark in-a-file']), 'notes.txt');
    await call(fake, 'POST', `/channels/${IDS.channel}/messages`, { form });
    await wire.identify(BRIDGE_INTENTS, { properties: { os: 'mark in-an-identify' } });
    wire.send({ op: OP.HEARTBEAT, d: 'mark in-a-heartbeat' });
    await wire.dispatch('GUILD_CREATE');
    fake.dispatch('MARKED', { mark: 'in-a-dispatch' });
    await wire.settled();
    const transcript = fake.transcript();

    for (const mark of [
      'in-a-refused-upgrade',
      'in-the-address',
      'in-a-query',
      'in-a-header',
      'in-a-body',
      'in-a-file',
      'in-an-identify',
      'in-a-heartbeat',
      'in-a-dispatch',
    ]) {
      assert.ok(transcript.includes(mark), `the transcript lacks what stood ${mark}`);
    }
    assert.equal(transcript.split('in-a-file').length - 1, 2, 'in the body as it was sent and in the file');
    assert.equal(
      transcript.split('in-an-identify').length - 1,
      3,
      'in the frame, twice, and in the Identify',
    );
    assert.equal(
      transcript.split('in-a-heartbeat').length - 1,
      3,
      'in the frame, twice, and in the heartbeat',
    );
  });

  it('counts what arrived before the limit of a wait, also when the process was too busy to read it', async (t) => {
    const fake = await setup(t);
    const wire = await connect(t, fake);

    const waiting = fake.until(() => (fake.heartbeats.length > 0 ? true : undefined), 20);
    wire.send({ op: OP.HEARTBEAT, d: null });
    // The process stands still for longer than the wait: its timer is due before the frame is read.
    const busyUntil = performance.now() + 80;
    while (performance.now() < busyUntil);
    const inTime = await waiting;
    const never = await fake.until(() => undefined, 5);

    assert.equal(inTime, true);
    assert.equal(never, undefined);
  });

  it('goes on when a client resets its connection in the middle of opening a socket', async (t) => {
    // A reset cannot be asked of the WebSocket of Node: the handshake is written by hand.
    const fake = await setup(t);
    const handshake = [
      'GET /gateway/?v=10&encoding=json HTTP/1.1',
      `Host: ${new URL(fake.origin).host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${Buffer.from('a key of sixteen').toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n');
    const uncaught: unknown[] = [];
    const note = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', note);
    t.after(() => process.off('uncaughtException', note));

    for (const answer of ['hang', { status: 503 }] as const) {
      fake.nextUpgrade(answer);
      const seen = fake.refusedUpgrades.length;
      const raw = net.connect(Number(new URL(fake.origin).port), '127.0.0.1');
      raw.on('error', () => {});
      await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
      raw.write(handshake);
      await fake.until(() => (fake.refusedUpgrades.length > seen ? true : undefined));
      raw.write('and more, which nobody reads');
      raw.resetAndDestroy();
      await fake.barrier();
      await fake.barrier();
    }

    assert.deepEqual(uncaught, []);
    assert.equal((await call(fake, 'GET', '/users/@me')).status, 200);
  });

  it('acts on the connection that was opened last unless told which, and waits for the one it is told', async (t) => {
    const fake = await setup(t);
    const first = await connect(t, fake);
    const second = await connect(t, fake);

    fake.sendReconnect();
    fake.requestHeartbeat(1);
    fake.closeConnection(4000, { connId: 1 });
    const firstClosed = await fake.waitForClose(1);
    const secondClosed = await fake.waitForClose(2, 10);

    assert.equal((await second.take()).op, OP.RECONNECT);
    assert.equal((await first.take()).op, OP.HEARTBEAT);
    assert.deepEqual([firstClosed, secondClosed], [true, false]);
    assert.deepEqual(
      fake.openConnections().map((connection) => connection.id),
      [2],
    );
    assert.throws(() => fake.sendReconnect(3), /no open connection/);
  });

  it('keeps the headers of the request that opened a socket', async (t) => {
    const fake = await setup(t);

    await connect(t, fake);

    const headers = fake.connections[0]?.headers ?? {};
    assert.equal(headers.upgrade, 'websocket');
    assert.equal(headers['sec-websocket-version'], '13');
    assert.equal(headers.host, new URL(fake.origin).host);
  });

  it('records nothing of its barrier, and says so when it fails itself', async (t) => {
    const fake = await setup(t);
    fake.script(ROUTES.currentUser, () => {
      throw new Error('a responder of the test went wrong');
    });

    await fake.barrier();
    const before = fake.requests.length;
    const failed = await call(fake, 'GET', '/users/@me');

    assert.equal(before, 0);
    assert.equal(failed.status, 500);
    assert.deepEqual(fake.failures.splice(0), ['Error: a responder of the test went wrong']);
  });

  it('leaves nothing open when it is stopped', async () => {
    const fake = await new FakeDiscord().start();
    const socket = new WebSocket(`${fake.gatewayAddress}?v=10&encoding=json`);
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener('close', (event) => resolve(event.code));
    });
    await fake.waitForConnections(1);
    fake.script(ROUTES.currentUser, () => answers.hang());
    const hanging = call(fake, 'GET', '/users/@me').then(
      () => 'answered',
      () => 'failed',
    );
    await fake.waitForCalls(ROUTES.currentUser);
    const waiting = fake.until(() => undefined, 600_000);

    await fake.stop();

    assert.equal(await waiting, undefined, 'a wait that was still open ends when the stand-in stops');
    assert.equal(await closed, 1006);
    assert.equal(await hanging, 'failed');
    assert.deepEqual(fake.openConnections(), []);
    await assert.rejects(fetch(`${fake.origin}/barrier`, { method: 'POST' }));
  });
});

// ============================================================================= what a person does

describe('DiscordWorld: what a person does, as the dispatch Discord sends', SUITE, () => {
  it('a message in a channel of the server', () => {
    const world = new DiscordWorld({ now: () => 1_800_000_000_000 });

    const created = world.owner.post(IDS.channel, 'run the tests');

    assert.deepEqual(created, {
      id: String(FIRST_MADE_ID),
      channel_id: IDS.channel,
      author: { id: IDS.owner, username: 'owner', discriminator: '0', global_name: 'Owner', avatar: null },
      content: 'run the tests',
      timestamp: '2027-01-15T08:00:00.000000+00:00',
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      pinned: false,
      type: MESSAGE_TYPE.DEFAULT,
      flags: 0,
      components: [],
      channel_type: CHANNEL_TYPE.GUILD_TEXT,
      guild_id: IDS.guild,
      member: {
        nick: null,
        avatar: null,
        roles: [],
        joined_at: '2027-01-15T08:00:00.000000+00:00',
        premium_since: null,
        deaf: false,
        mute: false,
        flags: 0,
        pending: false,
      },
    });
    assert.deepEqual(
      world.emitted.map((event) => [event.t, event.intent]),
      [['MESSAGE_CREATE', INTENT.GUILD_MESSAGES]],
    );
    assert.equal(timeOfDiscord(created.timestamp), 1_800_000_000_000);
    assert.equal(discordTime(1_800_000_000_000), created.timestamp);
  });

  it('a message in a thread: its channel is the thread, and nothing names the parent', () => {
    const world = new DiscordWorld();
    const thread = world.owner.startThread(world.owner.post(IDS.channel, 'a task'), 'the task');

    const inThread = world.owner.post(thread, 'more about it');

    assert.deepEqual(
      [inThread.channel_id, inThread.channel_type, inThread.guild_id],
      [thread.id, CHANNEL_TYPE.PUBLIC_THREAD, IDS.guild],
    );
    assert.ok(!JSON.stringify(inThread).includes(IDS.channel));
  });

  it('a message in a direct message: no guild and no member', () => {
    const world = new DiscordWorld();

    const direct = world.owner.dm('hello in private');
    const fromStranger = world.stranger.dm('who are you?');

    assert.deepEqual([direct.channel_id, direct.channel_type], [IDS.dm, CHANNEL_TYPE.DM]);
    assert.ok(!('guild_id' in direct) && !('member' in direct));
    assert.notEqual(fromStranger.channel_id, IDS.dm);
    assert.equal(world.channels.get(fromStranger.channel_id)?.recipientId, IDS.stranger);
    assert.equal(world.emitted[0]?.intent, INTENT.DIRECT_MESSAGES);
  });

  it('a reply: type 19, a reference to the message, and that message beside it', () => {
    const world = new DiscordWorld();
    const card = world.person(IDS.bot).post(IDS.channel, 'Approval needed');

    const reply = world.owner.reply(card, 'no, because it is Friday');
    const quiet = world.owner.reply(card, 'and again', {
      body: { allowed_mentions: { replied_user: false } },
    });

    assert.equal(reply.type, MESSAGE_TYPE.REPLY);
    assert.deepEqual(reply.message_reference, {
      message_id: card.id,
      channel_id: IDS.channel,
      guild_id: IDS.guild,
    });
    assert.equal((reply.referenced_message as Json).id, card.id);
    assert.deepEqual(
      reply.mentions.map((user) => user.id),
      [IDS.bot],
    );
    assert.ok('member' in (reply.mentions[0] ?? {}));
    assert.deepEqual(quiet.mentions, []);
  });

  it('a reply of a person mentions the author it answers unless the person switches that off', () => {
    // documented: Help Center (Replies FAQ, Reply Ping Toggle): "Replies will ping the recipient
    // by default. You can toggle this off".
    const world = new DiscordWorld();
    const asked = world.stranger.post(IDS.channel, 'what is the time?');
    const mentioned = (message: MessagePayload): string[] => message.mentions.map((user) => user.id);

    const pinging = world.owner.reply(asked, 'noon');
    const silent = world.owner.reply(asked, 'noon', { ping: false });
    const naming = world.owner.reply(asked, `<@${IDS.bot}> what is the time?`, { ping: false });
    const both = world.owner.reply(asked, `<@${IDS.bot}> and @everyone, what is the time?`);
    const plain = world.owner.post(IDS.channel, 'no reply at all', { ping: true });
    const ofABot = world.otherBot.reply(asked, 'noon');
    const toItself = world.owner.reply(pinging, 'sharp');

    assert.deepEqual(mentioned(pinging), [IDS.stranger]);
    assert.deepEqual(mentioned(silent), []);
    assert.deepEqual(mentioned(naming), [IDS.bot], 'the switch is no word about what the text names');
    assert.deepEqual(
      [mentioned(both), both.mention_everyone],
      [[IDS.bot, IDS.stranger], true],
      'whom the text names, and behind them the author it answers',
    );
    assert.deepEqual(mentioned(plain), [], 'only a reply answers somebody');
    assert.deepEqual(mentioned(ofABot), [], 'a bot has no such switch: its reply is sent without the field');
    // guess: the author is mentioned also when it answers a message of its own.
    assert.deepEqual(mentioned(toItself), [IDS.owner]);
    assert.deepEqual(
      [pinging, silent, ofABot].map((reply) => world.message(reply)?.allowedMentions),
      [
        { parse: ['users', 'roles', 'everyone'], replied_user: true },
        { parse: ['users', 'roles', 'everyone'], replied_user: false },
        undefined,
      ],
    );
    assert.deepEqual(
      [pinging, silent].map((reply) => world.message(reply)?.repliedUserId),
      [IDS.stranger, undefined],
    );
  });

  it('an edit: the whole message again, with the time of the edit', () => {
    let clock = 1_800_000_000_000;
    const world = new DiscordWorld({ now: () => clock });
    const created = world.owner.post(IDS.channel, 'run the tsets');

    clock += 60_000;
    const edited = world.owner.edit(created, 'run the tests');

    assert.deepEqual(
      { ...edited, content: created.content, edited_timestamp: null },
      created,
      'an update has the fields of a create',
    );
    assert.equal(edited.content, 'run the tests');
    assert.equal(edited.edited_timestamp, '2027-01-15T08:01:00.000000+00:00');
    assert.equal(world.emitted.at(-1)?.t, 'MESSAGE_UPDATE');
  });

  it('a change nobody typed: the preview of a link arrives as an update, and the time of the edit stays', () => {
    const world = new DiscordWorld();
    const created = world.owner.post(IDS.channel, 'see https://example.com/page');

    const previewed = world.amend(created, {
      embeds: [{ type: 'link', url: 'https://example.com/page', title: 'A page' }],
    });

    assert.equal(world.emitted.at(-1)?.t, 'MESSAGE_UPDATE');
    assert.deepEqual(previewed.embeds, [{ type: 'link', url: 'https://example.com/page', title: 'A page' }]);
    assert.equal(previewed.edited_timestamp, null);
    assert.deepEqual({ ...previewed, embeds: [] }, created);
    assert.throws(() => world.amend(String(FIRST_MADE_ID + 900n), {}), /there is no message/);
  });

  it('a deletion: the ids of the message, the channel and the guild, and nothing of who or what', () => {
    const world = new DiscordWorld();
    const inChannel = world.owner.post(IDS.channel, 'never mind');
    const direct = world.owner.dm('never mind');

    assert.deepEqual(world.owner.remove(inChannel), {
      id: inChannel.id,
      channel_id: IDS.channel,
      guild_id: IDS.guild,
    });
    assert.deepEqual(world.owner.remove(direct), { id: direct.id, channel_id: IDS.dm });
    assert.throws(() => world.owner.remove(inChannel), /there is no message/);
  });

  it('a message with an attachment, and one that is only a file', () => {
    const world = new DiscordWorld();

    const withText = world.owner.postFile(IDS.channel, { name: 'log.txt', data: 'line\n' }, 'see the log');
    const fileOnly = world.owner.postFile(IDS.channel, { name: 'message.txt', data: 'x'.repeat(5000) });

    assert.equal(withText.content, 'see the log');
    assert.deepEqual(
      withText.attachments.map((file) => [file.filename, file.size, file.content_type]),
      [['log.txt', 5, 'text/plain; charset=utf-8']],
    );
    const address = String(withText.attachments[0]?.url);
    assert.ok(address.startsWith('https://files.fake-discord.invalid/attachments/'), address);
    assert.deepEqual([fileOnly.content, fileOnly.attachments[0]?.size], ['', 5000]);
    assert.equal(world.attachment(String(fileOnly.attachments[0]?.id))?.bytes.byteLength, 5000);
  });

  it('a click on a button in the server: the member with its user, the message, a token', () => {
    const world = new DiscordWorld();
    const card = world.person(IDS.bot).post(IDS.channel, 'Approval needed', {
      body: { components: [row(button('approve:7'), button('deny:7', 'Deny'))] },
    });

    const click = world.stranger.click(card, 'deny:7');

    assert.deepEqual(
      [click.type, click.application_id, click.channel_id, click.guild_id, click.context, click.version],
      [INTERACTION_TYPE.MESSAGE_COMPONENT, IDS.application, IDS.channel, IDS.guild, 0, 1],
    );
    assert.deepEqual(click.data, { custom_id: 'deny:7', component_type: COMPONENT_TYPE.BUTTON });
    assert.equal(((click.member as Json).user as Json).id, IDS.stranger);
    assert.ok(!('user' in click));
    assert.equal(click.message.id, card.id);
    assert.deepEqual(click.message.components, card.components);
    assert.match(click.token, /^[A-Za-z0-9_-]{100,}$/);
    assert.equal(world.emitted.at(-1)?.intent, 0);
    const kept = world.interactions.get(click.id);
    assert.deepEqual(
      [kept?.userId, kept?.customId, kept?.messageId, kept?.answered],
      [IDS.stranger, 'deny:7', card.id, undefined],
    );
  });

  it('a click in a direct message: the user itself, and no guild', () => {
    const world = new DiscordWorld();
    const card = world
      .person(IDS.bot)
      .post(IDS.dm, 'Approval needed', { body: { components: [row(button('approve:7'))] } });

    const click = world.owner.click(card, 'approve:7');

    assert.equal((click.user as Json).id, IDS.owner);
    assert.ok(!('member' in click) && !('guild_id' in click));
    assert.deepEqual([click.context, click.channel_id], [1, IDS.dm]);
  });

  it('a click on a card of another bot: for the application of that bot, and sent to no session of this one', () => {
    // documented: interactions/receiving-and-responding: "An Interaction is the message that your
    // application receives when a user uses an application command or a message component", and
    // `application_id` is the "ID of the application this interaction is for".
    const world = new DiscordWorld();
    const components = [row(button('approve:7'))];
    const own = world.person(IDS.bot).post(IDS.channel, 'Approval needed', { body: { components } });
    const theirs = world.otherBot.post(IDS.channel, 'Approval needed', { body: { components } });

    const mine = world.owner.click(own, 'approve:7');
    const foreign = world.owner.click(theirs, 'approve:7');

    assert.deepEqual([mine.application_id, foreign.application_id], [IDS.application, IDS.otherApplication]);
    assert.equal(foreign.message.id, theirs.id);
    assert.equal(((foreign.member as Json).user as Json).id, IDS.owner);
    const [toThisBot, toTheOther] = world.eventsNamed('INTERACTION_CREATE');
    assert.deepEqual([toThisBot?.d, toTheOther?.d], [mine, foreign]);
    assert.deepEqual(toThisBot?.for(0), mine);
    assert.equal(toTheOther?.for(ALL_INTENTS), undefined);
    assert.deepEqual(
      [world.interactions.get(mine.id)?.applicationId, world.interactions.get(foreign.id)?.applicationId],
      [IDS.application, IDS.otherApplication],
    );
  });

  it('no click on a message that no application wrote: there is nobody to send it to', () => {
    const world = new DiscordWorld();
    const components = [row(button('approve:7'))];
    const typed = world.owner.post(IDS.channel, 'a person sends no button', { body: { components } });
    const hooked = world.webhook.post(IDS.channel, 'deployed', { body: { components } });
    const added = world.addMember({ username: 'third-bot', bot: true });
    const ofAThirdBot = added.post(IDS.channel, 'the stand-in knows no application of this bot', {
      body: { components },
    });

    for (const message of [typed, hooked, ofAThirdBot]) {
      assert.throws(() => world.owner.click(message, 'approve:7'), /no application/);
    }
    assert.deepEqual(world.eventsNamed('INTERACTION_CREATE'), []);
    assert.equal(world.interactions.size, 0);
  });

  it('a choice from a menu, and no click on what is not there to be pressed', () => {
    const world = new DiscordWorld();
    const menu = {
      type: COMPONENT_TYPE.STRING_SELECT,
      custom_id: 'project',
      options: [{ label: 'a', value: 'a' }],
    };
    const off = { ...button('off'), disabled: true };
    const card = world
      .person(IDS.bot)
      .post(IDS.channel, 'choose', { body: { components: [row(menu), row(off)] } });

    const choice = world.owner.select(card, 'project', ['a']);

    assert.deepEqual(choice.data, {
      custom_id: 'project',
      component_type: COMPONENT_TYPE.STRING_SELECT,
      values: ['a'],
    });
    assert.throws(() => world.owner.click(card, 'missing'), /has no component/);
    assert.throws(() => world.owner.click(card, 'off'), /is disabled/);
  });

  it('a thread started on a message: the thread, the changed message, and a notice that is no typed message', () => {
    const world = new DiscordWorld();
    const source = world.owner.post(IDS.channel, 'fix the build');
    const from = world.emitted.length;

    const thread = world.owner.startThread(source, 'fix the build, please');

    assert.deepEqual(
      [thread.id, thread.type, thread.parent_id, thread.owner_id, thread.name, thread.newly_created],
      [source.id, CHANNEL_TYPE.PUBLIC_THREAD, IDS.channel, IDS.owner, 'fix the build, please', true],
    );
    const sent = world.emitted.slice(from);
    assert.deepEqual(
      sent.map((event) => event.t),
      ['THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_UPDATE', 'MESSAGE_CREATE'],
    );
    const notice = sent[3]?.d as MessagePayload;
    assert.deepEqual(
      [notice.type, notice.content, notice.channel_id, notice.author.id, notice.message_reference],
      [
        MESSAGE_TYPE.THREAD_CREATED,
        'fix the build, please',
        IDS.channel,
        IDS.owner,
        { channel_id: thread.id, guild_id: IDS.guild },
      ],
    );
    assert.throws(() => world.owner.startThread(source, 'again'), /already been created/);
    world.threadCreatedNotice = false;
    const other = world.emitted.length;
    world.owner.startThread(world.owner.post(IDS.channel, 'another'), 'quiet');
    assert.deepEqual(
      world.emitted.slice(other).map((event) => event.t),
      ['MESSAGE_CREATE', 'THREAD_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_UPDATE'],
    );
  });

  it('the system messages around a thread: renamed, somebody added, and any other type', () => {
    const world = new DiscordWorld();
    const thread = world.owner.startThread(world.owner.post(IDS.channel, 'a task'), 'the task');
    const from = world.emitted.length;

    const renamed = world.owner.renameThread(thread, 'the task, renamed');
    const rename = world.emitted.at(-1)?.d as MessagePayload;
    const added = world.owner.addToThread(thread, IDS.stranger);
    const joined = world.owner.system(IDS.channel, MESSAGE_TYPE.USER_JOIN);

    assert.equal(renamed.name, 'the task, renamed');
    assert.deepEqual(
      [rename.type, rename.content, rename.channel_id, rename.author.id],
      [MESSAGE_TYPE.CHANNEL_NAME_CHANGE, 'the task, renamed', thread.id, IDS.owner],
    );
    assert.deepEqual(
      [added.type, added.channel_id, added.author.id, added.mentions.map((user) => user.id)],
      [MESSAGE_TYPE.RECIPIENT_ADD, thread.id, IDS.owner, [IDS.stranger]],
    );
    assert.deepEqual(
      [joined.type, joined.content, joined.author.id],
      [MESSAGE_TYPE.USER_JOIN, '', IDS.owner],
    );
    assert.deepEqual(
      world.emitted.slice(from).map((event) => event.t),
      ['THREAD_UPDATE', 'MESSAGE_CREATE', 'THREAD_MEMBERS_UPDATE', 'MESSAGE_CREATE', 'MESSAGE_CREATE'],
    );
  });

  it('a thread closed, reopened by writing in it, locked and deleted', () => {
    const world = new DiscordWorld();
    const thread = world.owner.startThread(world.owner.post(IDS.channel, 'a task'), 'the task');
    world.owner.archive(thread);
    const beforeTheBotJoined = world.emitted.length;
    world.owner.unarchive(thread);
    const withoutTheBot = world.emitted.slice(beforeTheBotJoined).map((event) => event.t);
    world.person(IDS.bot).post(thread, 'on it');
    const state = (payload: Json): unknown[] => {
      const metadata = payload.thread_metadata as Json;
      return [metadata.archived, metadata.locked];
    };

    const closed = world.owner.archive(thread);
    const from = world.emitted.length;
    world.owner.post(thread, 'one more thing');
    const reopening = world.emitted.slice(from).map((event) => event.t);
    const locked = world.owner.lock(thread);
    const closedAgain = world.owner.archive(thread);
    const reopened = world.owner.unarchive(thread);
    assert.throws(
      () => world.owner.unarchive(thread),
      /sends no THREAD_UPDATE/,
      'an open thread is not reopened',
    );
    const deleted = world.owner.deleteThread(thread);

    assert.deepEqual(withoutTheBot, ['THREAD_UPDATE'], 'a membership is told only to a member');
    assert.deepEqual(state(closed), [true, false]);
    assert.deepEqual(reopening, ['THREAD_UPDATE', 'THREAD_MEMBER_UPDATE', 'MESSAGE_CREATE']);
    assert.deepEqual(state(locked), [false, true]);
    assert.deepEqual(state(closedAgain), [true, true]);
    assert.deepEqual(state(reopened), [false, true]);
    assert.deepEqual(deleted, {
      id: thread.id,
      guild_id: IDS.guild,
      parent_id: IDS.channel,
      type: CHANNEL_TYPE.PUBLIC_THREAD,
    });
    assert.deepEqual(world.threads(), []);
  });

  it('a thread without a message and a post in a forum', () => {
    const world = new DiscordWorld();

    const loose = world.owner.startThreadWithoutMessage(IDS.channel, 'loose');
    const hidden = world.owner.startThreadWithoutMessage(IDS.channel, 'hidden', { private: true });
    const { thread, message } = world.owner.startPost(IDS.forum, 'a title', 'the first message');

    assert.deepEqual([loose.type, hidden.type], [CHANNEL_TYPE.PUBLIC_THREAD, CHANNEL_TYPE.PRIVATE_THREAD]);
    assert.deepEqual(
      [thread.parent_id, thread.name, thread.type],
      [IDS.forum, 'a title', CHANNEL_TYPE.PUBLIC_THREAD],
    );
    assert.deepEqual(
      [message.id, message.channel_id, message.content],
      [thread.id, thread.id, 'the first message'],
    );
    assert.throws(() => world.owner.post(IDS.forum, 'straight into the forum'), /forum/);
  });

  it('a message of another bot and of a webhook', () => {
    const world = new DiscordWorld();

    const fromBot = world.otherBot.post(IDS.channel, 'I am another bot');
    const fromHook = world.webhook.post(IDS.channel, 'deployed');

    assert.deepEqual(
      [fromBot.author.id, fromBot.author.bot, fromBot.webhook_id],
      [IDS.otherBot, true, undefined],
    );
    assert.ok('member' in fromBot);
    assert.deepEqual(
      [fromHook.author.id, fromHook.author.bot, fromHook.author.discriminator, fromHook.webhook_id],
      [IDS.webhook, true, '0000', IDS.webhook],
    );
    assert.ok(!('member' in fromHook), 'a webhook is no member');
    assert.equal(fromHook.guild_id, IDS.guild);
  });

  it('a message of a webhook mentions the users it names and nobody else, unless its allowed_mentions say more', () => {
    // documented: resources/message (Allowed Mentions Object, Default Settings): "In interactions
    // and webhooks, only user mentions are parsed", which is the same as `{ "parse": ["users"] }`.
    const world = new DiscordWorld();
    const text = `<@${IDS.owner}> <@&${IDS.role}> @everyone`;
    const listed = (message: MessagePayload): unknown[] => [
      message.mentions.map((user) => user.id),
      message.mention_roles,
      message.mention_everyone,
    ];

    const bare = world.webhook.post(IDS.channel, text);
    const loud = world.webhook.post(IDS.channel, text, {
      body: { allowed_mentions: { parse: ['users', 'roles', 'everyone'] } },
    });
    const quiet = world.webhook.post(IDS.channel, text, { body: { allowed_mentions: { parse: [] } } });

    assert.deepEqual(listed(bare), [[IDS.owner], [], false]);
    assert.deepEqual(listed(loud), [[IDS.owner], [IDS.role], true]);
    assert.deepEqual(listed(quiet), [[], [], false]);
    // A person and another bot send a regular message: every kind is parsed.
    assert.deepEqual(listed(world.stranger.post(IDS.channel, text)), [[IDS.owner], [IDS.role], true]);
    assert.deepEqual(listed(world.otherBot.post(IDS.channel, text)), [[IDS.owner], [IDS.role], true]);
  });

  it('a reaction, typing, and a mention of the bot and of everyone', () => {
    const world = new DiscordWorld();
    const message = world.owner.post(IDS.channel, `<@${IDS.bot}> and @everyone and <@&${IDS.role}>`);

    const reaction = world.owner.react(message, EYES);
    const typing = world.owner.typing(IDS.channel);

    assert.deepEqual(
      [message.mentions.map((user) => user.id), message.mention_roles, message.mention_everyone],
      [[IDS.bot], [IDS.role], true],
    );
    assert.deepEqual(
      [reaction.user_id, reaction.message_id, reaction.channel_id, reaction.emoji],
      [IDS.owner, message.id, IDS.channel, { id: null, name: EYES }],
    );
    assert.deepEqual([typing.user_id, typing.channel_id], [IDS.owner, IDS.channel]);
    assert.throws(() => world.owner.react(message, EYES), /already reacted/);
    assert.deepEqual(world.owner.unreact(message, EYES).emoji, { id: null, name: EYES });
  });

  it("is not held to the bot's limits: a person may write more than a bot may send", () => {
    const world = new DiscordWorld();

    const long = world.owner.post(IDS.channel, 'x'.repeat(4000));

    assert.equal(long.content.length, 4000);
    assert.throws(() => world.person(IDS.bot).post(IDS.channel, 'x'.repeat(2001)), /Invalid Form Body/);
  });

  it('takes a new member into the server, and knows nobody it was not told of', () => {
    const world = new DiscordWorld();

    const newcomer = world.addMember({ username: 'newcomer' });
    const message = world.owner.post(IDS.channel, `welcome <@${newcomer.id}>`);

    assert.deepEqual(
      message.mentions.map((user) => [user.id, user.username]),
      [[newcomer.id, 'newcomer']],
    );
    assert.equal(world.guildJson(true).approximate_member_count, 5);
    assert.equal(world.person(newcomer.id).post(IDS.channel, 'hello').author.id, newcomer.id);
    assert.throws(() => world.person(String(FIRST_MADE_ID + 900n)), /knows no user/);
  });

  it('begins with three roles and no dispatch for them, and sends one for each role that is made, changed or deleted later', () => {
    const world = new DiscordWorld();
    const began = [...world.roles.values()].map((role) => [role.id, role.name, role.mentionable, role.botId]);
    const quiet = world.emitted.length;

    const made = world.addRole({ name: 'auditors' });
    world.changeRole(made.id, { mentionable: false });
    world.removeRole(made.id);

    assert.deepEqual(began, [
      [IDS.guild, '@everyone', false, undefined],
      [IDS.role, 'operators', true, undefined],
      [IDS.botRole, 'bridge-bot', false, IDS.bot],
    ]);
    assert.equal(quiet, 0);
    assert.deepEqual(
      world.emitted.map((event) => [event.t, event.intent, event.d.guild_id]),
      [
        ['GUILD_ROLE_CREATE', INTENT.GUILDS, IDS.guild],
        ['GUILD_ROLE_UPDATE', INTENT.GUILDS, IDS.guild],
        ['GUILD_ROLE_DELETE', INTENT.GUILDS, IDS.guild],
      ],
    );
    assert.deepEqual(
      world.emitted.slice(0, 2).map((event) => {
        const { id, name, mentionable } = event.d.role as Json;
        return [id, name, mentionable];
      }),
      [
        [made.id, 'auditors', true],
        [made.id, 'auditors', false],
      ],
    );
    assert.deepEqual(world.emitted[2]?.d, { guild_id: IDS.guild, role_id: made.id });
    assert.deepEqual([...world.roles.keys()], [IDS.guild, IDS.role, IDS.botRole]);
  });

  it('makes only synthetic ids: counted upwards, each with a long run of zeros', () => {
    const world = new DiscordWorld();
    world.owner.post(IDS.channel, 'one');
    const thread = world.owner.startThread(world.owner.post(IDS.channel, 'two'), 'thread');
    world.owner.postFile(thread, { name: 'a.txt', data: 'a' });
    const card = world.person(IDS.bot).post(IDS.dm, 'card', { body: { components: [row(button('ok'))] } });
    const click = world.owner.click(card, 'ok');
    const added = world.addMember({ username: 'newcomer' });

    const ids = idsIn([
      world.emitted.map((event) => event.d),
      world.guildCreateJson(),
      world.applicationJson(),
    ]);

    assert.ok(ids.length > 20);
    for (const id of ids) assert.match(id, /0{8}/, `${id} could be taken for a real id`);
    assert.deepEqual(
      Object.values(IDS).filter((id) => !/^10{14}[0-9]{3}$/.test(id)),
      [],
    );
    assert.equal(new Set(Object.values(IDS)).size, Object.values(IDS).length);
    assert.equal(world.owner.post(IDS.channel, 'three').id, String(BigInt(added.id) + 1n));
    assert.equal(BigInt(click.id) > BigInt(card.id), true);
    assert.equal(String(FIRST_MADE_ID), '100000000000001001');
  });

  it('makes ids that carry the present time when asked to', () => {
    let clock = 1_800_000_000_000;
    const world = new DiscordWorld({ now: () => clock, snowflakes: 'time' });

    const first = world.owner.post(IDS.channel, 'one');
    clock += 1000;
    const second = world.owner.post(IDS.channel, 'two');

    assert.equal(snowflakeTime(first.id), 1_800_000_000_000);
    assert.equal(snowflakeTime(second.id), 1_800_000_001_000);
    assert.equal(snowflakeOf(DISCORD_EPOCH_MS + 1), String(1n << 22n));
    assert.equal(DISCORD_EPOCH_MS, Date.UTC(2015, 0, 1));
  });
});
