import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { TestContext } from 'node:test';
import { after, before, describe, it } from 'node:test';
import { inspect, isDeepStrictEqual } from 'node:util';

import type { DiscordAdapter, DiscordAdapterOptions, DiscordStatus } from '../../src/adapters/discord.ts';
import {
  createDiscordAdapter,
  DISCORD_INTENTS,
  LOOKUPS_AT_A_TIME,
  StartRefusedError,
  WAITING_PER_LOOKUP,
} from '../../src/adapters/discord.ts';
import type { GatewayEndReason, GatewayTiming } from '../../src/adapters/discord-gateway.ts';
import { GatewayEndedError } from '../../src/adapters/discord-gateway.ts';
import { MEMORY_LIMITS, UNNAMED_THREAD } from '../../src/adapters/discord-known.ts';
import {
  DISCORD_ERROR_CODES,
  INVALID_REQUEST_CEILING,
  INVALID_REQUEST_WINDOW_MS,
  MAX_ANSWER_BYTES,
  ROUTE,
} from '../../src/adapters/discord-rest.ts';
import { NOT_A_USER } from '../../src/adapters/discord-text.ts';
import { buildChildEnv } from '../../src/adapters/env.ts';
import { systemClock } from '../../src/adapters/system.ts';
import { safeAnswer } from '../../src/core/answer.ts';
import type { OwnerIdentity } from '../../src/core/authz.ts';
import { authorize } from '../../src/core/authz.ts';
import { fileProblem, outgoingProblem } from '../../src/core/cards.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { ApprovalMessage, ProjectChoice, Renderer } from '../../src/core/renderer.ts';
import { ACTIONS, createRenderer, QUESTION_ACTIONS } from '../../src/core/renderer.ts';
import type { RouterContext } from '../../src/core/router.ts';
import { route } from '../../src/core/router.ts';
import type {
  Card,
  Inbound,
  InboundAction,
  InboundMessage,
  MessageRef,
  Outgoing,
} from '../../src/core/types.ts';
import type { ChatErrorCode, Logger, PostTarget } from '../../src/ports.ts';
import { ChatError } from '../../src/ports.ts';
import { ManualClock } from '../fakes/clock.ts';
import type {
  FakeDiscordOptions,
  FakeMessage,
  FakeResponse,
  Json,
  MessagePayload,
  Responder,
} from '../fakes/fake-discord.ts';
import {
  APPLICATION_FLAG,
  answers,
  BOT_TOKEN,
  BOT_TOKEN_PARTS,
  CALLBACK_TYPE,
  CHANNEL_TYPE,
  FakeDiscord,
  FIRST_MADE_ID,
  IDS,
  INTENT,
  interactiveComponents,
  MESSAGE_FLAG,
  MESSAGE_TYPE,
  OP,
  ROUTES,
} from '../fakes/fake-discord.ts';
import { blockedConnections, installLoopbackGuard } from '../fakes/loopback-guard.ts';
import type { ChildReport, ChildSettings } from './discord-child.ts';

// The Discord adapter with its real gateway client and its real REST client against the stand-in
// Discord on 127.0.0.1. Nothing here may reach the real service: every connection that is not
// loopback is refused and counted, and the count is asserted to be zero when the file is done.
// Nothing here has met Discord either: what passes says that the adapter and the stand-in read
// the documentation alike.
installLoopbackGuard();

/**
 * What this process wrote to its standard error, what it wrote to its standard output as text,
 * and what Node warned it of. The adapter and its clients write to neither stream: what they
 * have to say goes to the logger they are handed.
 */
const printed: { out: string[]; err: string[]; warnings: string[] } = { out: [], err: [], warnings: [] };
{
  const toOut = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  const toErr = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    // The test runner reports to the process that started it in bytes. A text is what somebody printed.
    if (typeof chunk === 'string') printed.out.push(chunk);
    return toOut(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    printed.err.push(typeof chunk === 'string' ? chunk : `${(chunk as Uint8Array).byteLength} bytes`);
    return toErr(chunk, ...rest);
  }) as typeof process.stderr.write;
  process.on('warning', (warning) => printed.warnings.push(`${warning.name}: ${warning.message}`));
}
/**
 * True when this file runs under `node --test`, which is how it is meant to be run. Run on its
 * own, the test runner prints its report as text into the same stream, and what is written to
 * standard output cannot be told apart from it.
 */
const REPORTS_IN_BYTES = process.env.NODE_TEST_CONTEXT === 'child-v8';

after(() => {
  assert.deepEqual(blockedConnections, [], 'a client tried to leave the machine');
  assert.deepEqual(printed.err, [], 'something was written to standard error');
  assert.deepEqual(printed.warnings, [], 'Node warned the process of something');
  if (REPORTS_IN_BYTES) assert.deepEqual(printed.out, [], 'something was written to standard output');
  // An adapter that was not stopped completely keeps trying to reconnect, and this process would
  // never end. Fail instead of hanging. The timer itself does not keep the process alive.
  setTimeout(() => {
    console.error('the test process could not exit; still active:', process.getActiveResourcesInfo());
    process.exit(1);
  }, 5000).unref();
});

/** Hard limit of one test. Nothing here waits longer than a second or two. */
const LIMIT = { timeout: 20_000 };
/** The interval the stand-in names where a test does not look at heartbeats: none falls into the test. */
const NO_HEARTBEATS_MS = 600_000;
/**
 * The times of the gateway client in these tests, small so that no test waits for longer than it
 * must. The waits of `start()` between two attempts follow `reconnectMinMs` and `reconnectMaxMs`.
 */
const QUICK: GatewayTiming = {
  askTimeoutMs: 3000,
  helloTimeoutMs: 2000,
  readyTimeoutMs: 2000,
  closeTimeoutMs: 1000,
  reconnectMinMs: 20,
  reconnectMaxMs: 100,
  stableAfterMs: 0,
  invalidSessionWaitMs: { min: 5, max: 20 },
  identifySpacingMs: 0,
  resetMarginMs: 20,
  shortestHeartbeatMs: 10,
};

/** The receipt of the bridge and the mark of a pairing, as the characters Discord takes. */
const EYES = String.fromCodePoint(0x1f440);
const CHECK_MARK = String.fromCodePoint(0x2705);

/** The id the stand-in makes as its `n`th. One far above what a test makes names nothing. */
const made = (n: number): string => String(FIRST_MADE_ID + BigInt(n));
const NOWHERE = made(900_000);

/** What every body of the adapter carries when it lists nobody: nothing may notify, and no preview is drawn. */
const NOBODY = { allowed_mentions: { parse: [] }, flags: MESSAGE_FLAG.SUPPRESS_EMBEDS };

// ----------------------------------------------------------------------------- helpers

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields?: Record<string, unknown> };

/** A list a test can wait on. */
type Watched<Item> = {
  items: Item[];
  add(item: Item): void;
  /** The first item that fits, also one that is there already; undefined after `ms`. */
  next<Found extends Item>(fits: (item: Item) => item is Found, ms?: number): Promise<Found | undefined>;
  next(fits: (item: Item) => boolean, ms?: number): Promise<Item | undefined>;
  /** True once the list holds `count` items, false after `ms`. */
  reach(count: number, ms?: number): Promise<boolean>;
  /** True once `holds` says so, asked again with every item that is added; false after `ms`. */
  when(holds: () => boolean, ms?: number): Promise<boolean>;
};

/** How many turns of the event loop a wait goes on after its limit, to read what had arrived by then. */
const LAST_LOOK_TURNS = 20;

function watched<Item>(): Watched<Item> {
  const items: Item[] = [];
  const waiters = new Set<() => void>();
  const until = <Found>(probe: () => Found | undefined, ms: number): Promise<Found | undefined> =>
    new Promise((resolve) => {
      const check = (): void => {
        const found = probe();
        if (found === undefined) return;
        waiters.delete(check);
        clearTimeout(timer);
        resolve(found);
      };
      // A process that stood still, as on a machine that slept, finds this timer due before it has
      // read what arrived meanwhile: the event loop takes its input for a few more turns first.
      const lastLook = (turnsLeft: number): void => {
        if (!waiters.has(check)) return;
        if (turnsLeft > 0) {
          setImmediate(() => lastLook(turnsLeft - 1));
          return;
        }
        waiters.delete(check);
        resolve(probe());
      };
      const timer = setTimeout(() => lastLook(LAST_LOOK_TURNS), ms);
      waiters.add(check);
      check();
    });
  return {
    items,
    add(item) {
      items.push(item);
      for (const waiter of [...waiters]) waiter();
    },
    next: (fits: (item: Item) => boolean, ms = 5000) => until(() => items.find(fits), ms),
    reach: async (count, ms = 5000) =>
      (await until(() => (items.length >= count ? true : undefined), ms)) === true,
    when: async (holds, ms = 5000) => (await until(() => (holds() ? true : undefined), ms)) === true,
  };
}

/** A logger that keeps its lines and lets a test wait for one. */
function logBook(): {
  lines: LogLine[];
  logger: Logger;
  next(pattern: RegExp): Promise<LogLine | undefined>;
  count(pattern: RegExp): number;
  /** True once `count` lines fit the pattern, false after five seconds. */
  reach(pattern: RegExp, count: number): Promise<boolean>;
} {
  const book = watched<LogLine>();
  const write =
    (level: LogLine['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      book.add(fields === undefined ? { level, message } : { level, message, fields });
    };
  return {
    lines: book.items,
    logger: { info: write('info'), warn: write('warn'), error: write('error') },
    next: (pattern) => book.next((line) => pattern.test(line.message)),
    count: (pattern) => book.items.filter((line) => pattern.test(line.message)).length,
    reach: (pattern, count) =>
      book.when(() => book.items.filter((line) => pattern.test(line.message)).length >= count),
  };
}

/**
 * Everything a value says, as one text to search: what `inspect` shows of it with nothing left out,
 * and of an error and of each of its causes the name, the message, the stack and every property
 * of its own besides.
 */
function everything(value: unknown): string {
  const said = [
    inspect(value, {
      depth: null,
      showHidden: true,
      getters: true,
      maxArrayLength: null,
      maxStringLength: null,
    }),
  ];
  const errors = Array.isArray(value) ? value.flat(3) : [value];
  for (const each of errors) {
    const thrown = each instanceof Error ? each : (each as { error?: unknown } | null | undefined)?.error;
    for (let error = thrown; error instanceof Error; error = error.cause) {
      const own = Object.getOwnPropertyNames(error).map((name) => String(Reflect.get(error as object, name)));
      said.push(error.name, error.message, error.stack ?? '', ...own);
    }
  }
  return said.join('\n');
}

/** Whether a text holds the token of these tests, or one of its parts. */
function holdsToken(text: string): boolean {
  return [BOT_TOKEN, ...BOT_TOKEN_PARTS].some((part) => text.includes(part));
}

/** The token of every click the stand-in has sent. */
function tokensOfClicks(fake: FakeDiscord): string[] {
  return [...fake.world.interactions.values()].map((interaction) => interaction.token);
}

/**
 * Everything the stand-in recorded of what the adapter sent it, as one text to search: every
 * request with its headers, its query, its body and its files, every socket and every frame. The
 * stand-in keeps no token of the bot where one belongs (the Authorization header, an Identify, a
 * Resume): a record says there which token it was. The address of a request that answers a click
 * is left out: that is where the token of the click belongs. What the stand-in answered is left
 * out as well: a test may make it send a token back.
 */
function sentByTheAdapter(fake: FakeDiscord): string {
  const requests = fake.requests.map(({ response: _answer, files, ...request }) => {
    const { path: _path, url: _url, params: _params, ...elsewhere } = request;
    return {
      ...(request.route === ROUTES.interactionCallback ? elsewhere : request),
      files: files.map((file) => ({ ...file, bytes: Buffer.from(file.bytes).toString('latin1') })),
    };
  });
  return JSON.stringify({
    requests,
    connections: fake.connections,
    frames: fake.frames,
    identifies: fake.identifies,
    resumes: fake.resumes,
    heartbeats: fake.heartbeats,
    refusedUpgrades: fake.refusedUpgrades,
  });
}

/** Whether a session of the gateway runs, as a status of the adapter says it. */
type Session = 'connected' | 'disconnected';

/** How a connection ended for good, as the status of the end says it: without the sentence about it. */
type Ended = { reason: GatewayEndReason; closeCode?: number };

type Harness = {
  fake: FakeDiscord;
  adapter: DiscordAdapter;
  /** What the adapter handed on, in order. */
  inbound: Watched<Inbound>;
  /** What it said of its connection, in order: every status its one listener heard. */
  statuses: Watched<DiscordStatus>;
  /**
   * Whether a session ran, as those statuses say it, each change once: `connected` for the
   * status of that name, `disconnected` for every other. An adapter starts out as disconnected.
   */
  states: Watched<Session>;
  /** The ends for good among those statuses, each by its reason and its close code. */
  ends: Watched<Ended>;
  log: ReturnType<typeof logBook>;
  /** How often the clients asked for the token. */
  tokenAsked(): number;
  /** What every call of the adapter came to: its value, or what it rejected with. */
  outcomes: ({ value: unknown } | { error: unknown })[];
  /** Connections of the stand-in that a test silenced: the stand-in never sees them close. */
  silenced: number[];
};

type SetupOptions = {
  fake?: FakeDiscordOptions;
  adapter?: Partial<DiscordAdapterOptions>;
  /** Keep the gateway from saying what a thread is, so that the adapter has to look every thread up. */
  threadsUnsaid?: boolean;
  /**
   * The test makes the stand-in send the token back to the adapter, so the records of the
   * stand-in hold it by the test's own doing.
   */
  sendsTheTokenBack?: boolean;
};

/**
 * Keep the gateway from saying what a thread is: the events about threads are not sent. The
 * adapter then learns of a thread only by looking it up, or by starting it. What the server lists
 * when a session begins is sent all the same, so a test starts its threads after that.
 */
function leaveThreadsUnsaid(fake: FakeDiscord): void {
  fake.onDispatch((dispatch) => (dispatch.t.startsWith('THREAD_') ? null : undefined));
}

/** The adapter with every call noted: what it resolved with, or what it rejected with. */
function recording(adapter: DiscordAdapter, outcomes: Harness['outcomes']): DiscordAdapter {
  const noted = <Value>(call: Promise<Value>): Promise<Value> => {
    call.then(
      (value) => outcomes.push({ value }),
      (error: unknown) => outcomes.push({ error }),
    );
    return call;
  };
  return {
    chat: {
      post: (to, message) => noted(adapter.chat.post(to, message)),
      update: (ref, message) => noted(adapter.chat.update(ref, message)),
      react: (ref, emoji) => noted(adapter.chat.react(ref, emoji)),
      upload: (to, file) => noted(adapter.chat.upload(to, file)),
    },
    start: () => noted(adapter.start()),
    stop: () => noted(adapter.stop()),
  };
}

/**
 * A stand-in Discord and an adapter pointed at it. Teardown stops both and checks that every
 * socket really closed, that the stand-in did not fail inside itself, and that the token is
 * nowhere but where it belongs: not in a log line, not in what was handed on, said or thrown,
 * and in the records of the stand-in only where a request carries it. The same holds for the
 * token of every click: it stands in the address of the request that answers the click alone.
 */
async function setup(t: TestContext, options: SetupOptions = {}): Promise<Harness> {
  const fake = await new FakeDiscord({
    heartbeatIntervalMs: NO_HEARTBEATS_MS,
    identifyWindowMs: 0,
    ...options.fake,
  }).start();
  if (options.threadsUnsaid === true) leaveThreadsUnsaid(fake);
  const log = logBook();
  const inbound = watched<Inbound>();
  const statuses = watched<DiscordStatus>();
  const states = watched<Session>();
  const ends = watched<Ended>();
  let session: Session = 'disconnected';
  const outcomes: Harness['outcomes'] = [];
  const silenced: number[] = [];
  let asked = 0;
  const adapter = createDiscordAdapter({
    token: () => {
      asked += 1;
      return BOT_TOKEN;
    },
    guildId: IDS.guild,
    channelId: IDS.channel,
    ownerUserId: IDS.owner,
    logger: log.logger,
    onInbound: async (event) => {
      inbound.add(event);
    },
    onStatus: (status) => {
      statuses.add(status);
      const now: Session = status.state === 'connected' ? 'connected' : 'disconnected';
      if (now !== session) {
        session = now;
        states.add(now);
      }
      if (status.state !== 'ended') return;
      const { reason, closeCode } = status;
      ends.add(closeCode === undefined ? { reason } : { reason, closeCode });
    },
    restBaseUrl: fake.apiUrl,
    timing: QUICK,
    ...options.adapter,
  });
  t.after(async () => {
    await adapter.stop();
    const closed = await fake.until(() => {
      const open = fake.openConnections().filter((connection) => !silenced.includes(connection.id));
      return open.length === 0 ? true : undefined;
    });
    const transcript = fake.transcript();
    await fake.stop();
    assert.equal(closed, true, 'a socket was still open after stop()');
    assert.deepEqual(fake.failures, [], 'the stand-in itself failed');
    // Whatever a test made the adapter go through, it said nothing of its connection twice in a row.
    for (const [index, status] of statuses.items.entries()) {
      if (index > 0)
        assert.notDeepEqual(status, statuses.items[index - 1], 'a status was said twice in a row');
    }
    assert.equal(
      holdsToken(everything([log.lines, inbound.items, statuses.items, outcomes])),
      false,
      'the token, or a part of it, was logged, handed on, said or thrown',
    );
    // The token of a click is nowhere but in the address of the request that answers that click.
    const said = everything([log.lines, inbound.items, statuses.items, outcomes]);
    const sent = sentByTheAdapter(fake);
    for (const token of tokensOfClicks(fake)) {
      assert.equal(said.includes(token), false, 'the token of a click was logged, handed on, said or thrown');
      assert.equal(sent.includes(token), false, 'the token of a click was sent where it does not belong');
    }
    // Whatever Discord sent back: the adapter sent the token of the bot in no place a record keeps.
    assert.equal(holdsToken(sent), false, 'the adapter sent the token where it does not belong');
    // What a person reads when something goes wrong names nobody and quotes nobody: a log line
    // and the sentence of an error hold no id, and no text that somebody wrote in the server.
    const read = [
      ...log.lines.map((line) => JSON.stringify(line)),
      ...outcomes.map((outcome) => ('error' in outcome ? String(outcome.error) : '')),
      ...statuses.items.map((status) => JSON.stringify(status)),
    ].join('\n');
    assert.doesNotMatch(read, /\d{17,}/, 'a log line, an error or a status holds an id');
    assert.deepEqual(
      writtenIn(fake).filter((text) => read.includes(text)),
      [],
      'a log line, an error or a status holds the text of a message',
    );
    if (options.sendsTheTokenBack === true) return;
    assert.equal(holdsToken(transcript), false, 'the token was sent where it does not belong');
  });
  return {
    fake,
    adapter: recording(adapter, outcomes),
    inbound,
    statuses,
    states,
    ends,
    log,
    tokenAsked: () => asked,
    outcomes,
    silenced,
  };
}

/**
 * What stands in the messages of the stand-in's server, each text once: what somebody wrote, as
 * far as it is long enough not to stand in a sentence of the adapter by accident.
 */
function writtenIn(fake: FakeDiscord): string[] {
  const texts = [...fake.world.channels.keys()].flatMap((channel) =>
    fake.world.messagesIn(channel).map((message) => message.content),
  );
  return [...new Set(texts)].filter((text) => text.length >= 12);
}

/** The `ChatError` a call failed with. */
async function chatFailure(call: Promise<unknown>): Promise<ChatError> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof ChatError, `expected a ChatError, got ${String(error)}`);
  return error;
}

/** What a promise rejected with; fails the test when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const outcome = await settled(promise);
  assert.ok('error' in outcome, 'expected a rejection');
  return outcome.error;
}

/** What became of a promise: its value, or what it rejected with. Never rejects itself. */
function settled<Value>(promise: Promise<Value>): Promise<{ value: Value } | { error: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

/**
 * Resolves once the adapter has taken every dispatch the stand-in sent before this call. The
 * stand-in asks for a heartbeat over the same socket, and the gateway client reads its frames in
 * their order: when the heartbeat is there, what came before it has been read.
 */
async function delivered(fake: FakeDiscord): Promise<void> {
  const before = fake.heartbeats.length;
  fake.requestHeartbeat();
  const answered = await fake.until(() => (fake.heartbeats.length > before ? true : undefined));
  assert.equal(answered, true, 'the adapter did not answer the heartbeat that was asked for');
}

/**
 * Let Discord do at once what the next request of a route asks for, and keep the answer back
 * until the returned function is called: the adapter then waits to hear of what has happened.
 */
function answerLate(fake: FakeDiscord, route: string): () => void {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  fake.script(route, async (_request, next) => {
    const answer = await next();
    await released;
    return answer;
  });
  return release;
}

/** Discord does what a request asks for, and its answer does not arrive: this comes in its place. */
function answerLost(instead: () => FakeResponse): Responder {
  return async (_request, next) => {
    await next();
    return instead();
  };
}

const markdown = (text: string): Outgoing => ({ kind: 'markdown', text });
const card = (value: Card): Outgoing => ({ kind: 'card', card: value });

/** The top of the machine channel, as a place to post to. */
const TOP: PostTarget = { channel: IDS.channel };
/** The thread on the message `messageId` of the machine channel, as a place to post to. */
const threadOf = (messageId: string): PostTarget => ({ channel: IDS.channel, threadTs: messageId });
/** The name of a message: at the top of the machine channel, or in the thread `threadId` below it. */
const nameOf = (messageId: string, threadId?: string): MessageRef => ({
  channel: IDS.channel,
  ts: threadId === undefined ? messageId : `${threadId}:${messageId}`,
});

function isMessage(event: Inbound): event is InboundMessage {
  return event.kind === 'message';
}

function isAction(event: Inbound): event is InboundAction {
  return event.kind === 'action';
}

/** The message with this name among what was handed on, once it is there. */
function handedOn(harness: Harness, ref: MessageRef): Promise<InboundMessage | undefined> {
  return harness.inbound.next(
    (event): event is InboundMessage =>
      isMessage(event) && event.ref.ts === ref.ts && event.subtype === undefined,
  );
}

/** A message of the owner at the top of the machine channel, once the adapter has handed it on. */
async function task(harness: Harness, text = 'fix the build'): Promise<MessagePayload> {
  const message = harness.fake.owner.post(IDS.channel, text);
  assert.ok(await handedOn(harness, nameOf(message.id)), 'the message of the owner was not handed on');
  return message;
}

/** The requests the stand-in received from the `from`th on, each as its route. */
function routes(fake: FakeDiscord, from = 0): string[] {
  return fake.requests
    .slice(from)
    .map((request) => (request.route === '' ? `${request.method} ${request.path}` : request.route));
}

/** The requests the stand-in received from the `from`th on, each as its method and its path. */
function paths(fake: FakeDiscord, from = 0): string[] {
  return fake.requests.slice(from).map((request) => `${request.method} ${request.path}`);
}

/** The body of the one request of a route the stand-in received from the `from`th on. */
function bodyOf(fake: FakeDiscord, route: string, from = 0): unknown {
  const fitting = fake.calls(route).filter((request) => fake.requests.indexOf(request) >= from);
  assert.equal(fitting.length, 1, `${fitting.length} requests of ${route}`);
  return fitting[0]?.body;
}

/** The message of the stand-in with this id. */
function messageOf(fake: FakeDiscord, id: string): FakeMessage {
  const message = fake.world.message(id);
  assert.ok(message !== undefined, 'the stand-in has no such message');
  return message;
}

/**
 * What the bot posted itself and did not delete, oldest first. The notice Discord leaves in a
 * channel when the bot starts a thread there has the bot as its author as well, and is not one.
 */
function botPosts(fake: FakeDiscord): FakeMessage[] {
  return fake.world.botMessages().filter((message) => message.type === MESSAGE_TYPE.DEFAULT);
}

/** The id of the message a name stands for: its second half when it stands in a thread. */
function idOf(ref: MessageRef): string {
  return ref.ts.split(':').at(-1) ?? '';
}

// ----------------------------------------------------------------------------- connecting

/**
 * The sentence a start ends with when it cannot go on: what is wrong, and behind a colon or a
 * semicolon what a person does about it. Where Discord refused a question, what it refused it
 * with follows in brackets.
 */
const SAID = {
  token:
    'Discord refused the bot token: give the bridge a valid one; Reset Token on the Bot page of the application in the Developer Portal makes a new one',
  noToken:
    'there is no bot token that can be sent to Discord: the bridge was given none, or one with a character no token holds; give it the token as the Developer Portal showed it',
  bot: 'Discord did not say who the bot is: start the bridge again; when it says so again, it no longer reads what Discord answers and has to be updated',
  application:
    'Discord did not say which application the bot belongs to: start the bridge again; when it says so again, it no longer reads what Discord answers and has to be updated',
  content:
    'the application may not read what a message holds: its Message Content Intent is switched off, so every message would arrive empty; switch it on on the Bot page of the application in the Developer Portal',
  channel:
    "the machine's channel is not a text channel of the configured server that the bot can see: check the channel id and the server id the bridge was given, and that the bot may view the channel",
  otherBot:
    'the gateway names another bot or another application than the HTTP API does: start the bridge again; the token was changed while it started',
} as const;

/** What the log says when the connection has ended for good, and what it tells a person to do for each reason. */
const ENDED = 'discord: the connection has ended for good and is not made again';
const REPAIRS = {
  token_refused: 'give the bridge a valid token of the bot and start it again',
  intents_not_allowed:
    'switch on Message Content Intent on the Bot page of the application in the Developer Portal and start the bridge again',
  close_code: 'update the bridge: Discord no longer takes the way it connects',
  no_token: 'give the bridge the token of the bot and start it again',
  no_identity:
    'start the bridge again; when it ends so again, it no longer reads what Discord sends and has to be updated',
} as const;

/**
 * What the log says of what is lost, each with what a person does about it: an event the core
 * failed at, a click Discord did not take the acknowledgement of, and what waited for a channel.
 */
const LOST = {
  message:
    'discord: a message was not processed and is lost: Discord sends it once, so whoever wrote it has to write it again',
  click:
    'discord: a click was not processed and is lost: Discord sends it once, so the button has to be pressed again',
  unacknowledged:
    'discord: a click could not be acknowledged and is not handed on: the button has to be pressed again',
  beyond:
    'discord: more events waited for a thread than the adapter holds; the rest is dropped, and what was written there has to be written again',
  lookup:
    'discord: a channel could not be looked up; the events that waited for it are dropped, and what was written in a thread of this machine has to be written again',
} as const;

/**
 * A 401 with every body it can come with: the JSON of the API with a code and without one, JSON
 * that is no object, a page, a page of more than the client reads of an answer, and nothing.
 */
const EVERY_401: [what: string, answer: () => FakeResponse][] = [
  ['JSON with the code that names nothing', () => answers.error(401, 0, '401: Unauthorized')],
  ['JSON with a code the table does not know', () => answers.error(401, 77_777, 'not this token')],
  ['JSON without a code', () => answers.json(401, { message: '401: Unauthorized' })],
  ['an empty JSON object', () => answers.json(401, {})],
  ['JSON that is a text', () => answers.json(401, 'Unauthorized')],
  ['JSON that is a list', () => answers.json(401, [{ message: '401: Unauthorized', code: 0 }])],
  ['JSON that is null', () => answers.json(401, null)],
  ['a page', () => answers.notJson(401, '<html><body><h1>401 Authorization Required</h1></body></html>')],
  ['a page of more than is read', () => answers.notJson(401, `<html>${'x'.repeat(MAX_ANSWER_BYTES)}</html>`)],
  ['a body that is empty', () => answers.status(401)],
];

/** A READY of the test's own, for a test that answers the Identify in the stand-in's place. */
function readyOf(fake: FakeDiscord): Json {
  return {
    v: 10,
    user: { id: IDS.bot, username: 'bridge-bot' },
    application: { id: IDS.application, flags: 0 },
    session_id: 'a-session-of-this-test',
    resume_gateway_url: fake.resumeAddress,
    guilds: [],
  };
}

/** A click of the owner on a button of `message`, as Discord would send it. */
function clickOn(message: Json): Json {
  return {
    id: made(900_100),
    application_id: IDS.application,
    type: 3,
    data: { component_type: 2, custom_id: 'approve|ap-1' },
    guild_id: IDS.guild,
    channel_id: message.channel_id,
    message,
    member: { user: { id: IDS.owner } },
    token: 'the-token-of-a-click-of-this-test',
  };
}

describe('Discord adapter: connecting', () => {
  it(
    'asks who the bot is, which application it is and what the machine channel is, connects, and reports the bot beside the server and the channel it was told',
    LIMIT,
    async (t) => {
      const { fake, adapter, states } = await setup(t);

      const identity = await adapter.start();

      assert.deepEqual(identity, {
        botUserId: IDS.bot,
        applicationId: IDS.application,
        guildId: IDS.guild,
        channelId: IDS.channel,
      });
      assert.deepEqual(paths(fake), [
        'GET /users/@me',
        'GET /applications/@me',
        `GET /channels/${IDS.channel}`,
        'GET /gateway/bot',
      ]);
      assert.equal(fake.openConnections().length, 1);
      assert.deepEqual(states.items, ['connected']);
    },
  );

  it(
    'asks for the events of the server, its messages and what they hold, and for nothing else',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);

      await adapter.start();

      const [identify] = fake.identifies;
      assert.equal(fake.identifies.length, 1);
      assert.equal(identify?.tokenKind, 'bot');
      assert.equal(identify?.intents, INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT);
      assert.equal(DISCORD_INTENTS, INTENT.GUILDS | INTENT.GUILD_MESSAGES | INTENT.MESSAGE_CONTENT);
      assert.equal(identify?.outcome, 'ready');
    },
  );

  it(
    'sends nothing, opens nothing and does not ask for the token until it is started or used',
    LIMIT,
    async (t) => {
      const { fake, tokenAsked } = await setup(t);
      await fake.barrier();

      assert.equal(fake.requests.length, 0);
      assert.equal(fake.connections.length, 0);
      assert.equal(tokenAsked(), 0);
    },
  );

  it('refuses to go on when Discord refuses the token, whichever question says so', LIMIT, async (t) => {
    // A 401, and the two codes that speak of the token whatever status they come with.
    const refusals: [what: string, answer: FakeResponse][] = [
      ['a 401', answers.error(401, 0, '401: Unauthorized')],
      ['the code 40001', answers.error(403, 40001)],
      ['the code 50014', answers.error(400, 50014)],
    ];
    const questions = [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel];
    const seen: [string, string, string, number, number][] = [];

    for (const [what, answer] of refusals) {
      for (const [index, question] of questions.entries()) {
        const { fake, adapter } = await setup(t);
        fake.script(question, () => answer);
        const error = await rejection(adapter.start());
        await fake.barrier();
        seen.push([what, question, (error as Error).message, fake.requests.length, fake.connections.length]);
        assert.deepEqual(seen.at(-1), [what, question, SAID.token, index + 1, 0]);
      }
    }
    assert.equal(seen.length, 9);
  });

  it('refuses to go on with a token the stand-in does not know', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    fake.botToken = 'the-stand-in-was-given-another-token';

    assert.equal(String(await rejection(adapter.start())), `Error: ${SAID.token}`);
    await fake.barrier();

    assert.deepEqual(paths(fake), ['GET /users/@me']);
    assert.equal(fake.connections.length, 0);
    assert.deepEqual(states.items, []);
  });

  it('refuses to go on, without a request, when there is no token to send', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t, { adapter: { token: () => '' } });

    assert.equal(String(await rejection(adapter.start())), `Error: ${SAID.noToken}`);
    await fake.barrier();

    assert.equal(fake.requests.length, 0);
    assert.equal(fake.connections.length, 0);
  });

  it(
    'goes on only when the flags of the application show the switch for the content of messages',
    LIMIT,
    async (t) => {
      const CONTENT = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT;
      const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
      const OTHERS =
        APPLICATION_FLAG.GATEWAY_PRESENCE_LIMITED | APPLICATION_FLAG.GATEWAY_GUILD_MEMBERS_LIMITED;
      // What the application shows as `flags`, the number, and as `flags_new`, the whole set as a text.
      const rows: [what: string, shown: Json, accepted: boolean][] = [
        ['the switch of a bot in few servers', { flags: LIMITED, flags_new: String(LIMITED) }, true],
        [
          'the switch of a bot in a hundred servers and more',
          { flags: CONTENT, flags_new: String(CONTENT) },
          true,
        ],
        ['both forms beside other flags', { flags: CONTENT | LIMITED | APPLICATION_FLAG.EMBEDDED }, true],
        ['the switch in the whole set alone', { flags_new: String(LIMITED) }, true],
        [
          'the switch in the whole set, beside a flag the number cannot hold',
          { flags: 0, flags_new: String(2n ** 40n + BigInt(CONTENT)) },
          true,
        ],
        ['no flag at all', { flags: 0, flags_new: '0' }, false],
        ['no flags of either kind', {}, false],
        ['the switches for presence and members alone', { flags: OTHERS, flags_new: String(OTHERS) }, false],
        ['the two flags beside those of the switch', { flags: (1 << 17) | (1 << 20) }, false],
        ['a whole set that is no number', { flags: 0, flags_new: 'all of them' }, false],
        [
          'a whole set of more digits than 128 flags need',
          { flags: 0, flags_new: String(2n ** 130n + BigInt(LIMITED)) },
          false,
        ],
        [
          'a whole set of as many digits as 128 flags need',
          { flags: 0, flags_new: String(2n ** 127n + BigInt(LIMITED)) },
          true,
        ],
        ['a whole set that is written as a number', { flags_new: LIMITED }, false],
      ];
      const seen: [string, boolean][] = [];

      for (const [what, shown, accepted] of rows) {
        const { fake, adapter } = await setup(t);
        fake.handle(ROUTES.currentApplication, async (_request, next) => {
          const answer = await next();
          const { flags: _flags, flags_new: _whole, ...rest } = answer.json as Json;
          return { ...answer, json: { ...rest, ...shown } };
        });
        const outcome = await settled(adapter.start());
        await fake.barrier();
        seen.push([what, 'value' in outcome]);
        if (accepted) continue;
        assert.match(
          String((outcome as { error: unknown }).error),
          /Message Content Intent is switched off/,
          what,
        );
        // The start ends with the application: the channel is not asked for, and nothing is opened.
        assert.deepEqual(paths(fake), ['GET /users/@me', 'GET /applications/@me'], what);
        assert.equal(fake.connections.length, 0, what);
      }

      assert.deepEqual(
        seen,
        rows.map(([what, , accepted]) => [what, accepted]),
      );
    },
  );

  it(
    'refuses to go on when the switch is off in the Developer Portal, as the stand-in shows it',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      fake.world.privilegedIntents = 0;

      assert.equal(String(await rejection(adapter.start())), `Error: ${SAID.content}`);

      assert.equal(fake.identifies.length, 0);
    },
  );

  it(
    'refuses to go on, and does not ask again, when the application shows no switch in the place of its flags, whatever stands there: nothing, null, or what is no whole number',
    LIMIT,
    async (t) => {
      const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
      /** What stands in the place of the number. Only a whole number of at least zero is read there. */
      const numbers: [what: string, shown: Json][] = [
        ['nothing', {}],
        ['null', { flags: null }],
        ['zero', { flags: 0 }],
        ['a text that writes the switch', { flags: String(LIMITED) }],
        ['a text that writes no number', { flags: 'all of them' }],
        ['a number with a fraction', { flags: LIMITED + 0.5 }],
        ['a number below zero', { flags: -LIMITED }],
        ['true', { flags: true }],
        ['a list', { flags: [LIMITED] }],
        ['an object', { flags: { bits: LIMITED } }],
      ];
      /** What stands beside it in the place of the whole set, and whether that shows the switch. */
      const sets: [what: string, shown: Json, switched: boolean][] = [
        ['nothing', {}, false],
        ['null', { flags_new: null }, false],
        ['a whole set without the switch', { flags_new: '0' }, false],
        ['a number that holds the switch', { flags_new: LIMITED }, false],
        ['a whole set with the switch', { flags_new: String(LIMITED) }, true],
      ];
      const seen: [string, string, boolean][] = [];
      const expected: typeof seen = [];

      /** Start an adapter at a stand-in of its own, and say what the start came to when it did not go on. */
      const started = async (what: string, arrange: (fake: FakeDiscord) => void): Promise<boolean> => {
        const { fake, adapter, log } = await setup(t);
        const before = fake.sessionStartLimit.remaining;
        arrange(fake);
        const outcome = await settled(adapter.start());
        await fake.barrier();
        if ('value' in outcome) return true;
        assert.equal(String(outcome.error), `Error: ${SAID.content}`, what);
        // The answer was read at once: the application was asked for once, nothing was opened,
        // and no session start was spent.
        assert.deepEqual(paths(fake), ['GET /users/@me', 'GET /applications/@me'], what);
        assert.equal(log.count(/could not be asked/), 0, what);
        assert.deepEqual(
          [fake.connections.length, fake.identifies.length, fake.sessionStartLimit.remaining],
          [0, 0, before],
          what,
        );
        return false;
      };

      for (const [number, shownAsNumber] of numbers) {
        for (const [set, shownAsSet, switched] of sets) {
          const went = await started(`${number}, and ${set}`, (fake) => {
            fake.handle(ROUTES.currentApplication, async (_request, next) => {
              const answer = await next();
              const { flags: _flags, flags_new: _whole, ...rest } = answer.json as Json;
              return { ...answer, json: { ...rest, ...shownAsNumber, ...shownAsSet } };
            });
          });
          seen.push([number, set, went]);
          // What the other of the two shows still counts.
          expected.push([number, set, switched]);
        }
      }
      assert.deepEqual(seen, expected);

      // The switch in the number counts beside null in the place of the whole set.
      assert.equal(
        await started('the switch in the number, and null', (fake) => {
          fake.handle(ROUTES.currentApplication, async (_request, next) => {
            const answer = await next();
            return { ...answer, json: { ...(answer.json as Json), flags: LIMITED, flags_new: null } };
          });
        }),
        true,
      );
      // And as the stand-in shows an application without flags: null in both places, or neither of them.
      for (const shown of ['null', 'missing'] as const) {
        const went = await started(`${shown}, as the stand-in shows it`, (fake) => {
          fake.world.applicationFlagsShown = shown;
        });
        assert.equal(went, false, shown);
      }
    },
  );

  it(
    'refuses to go on when a 401 answers one of its questions, whatever its body is: the question is asked once, and no session start is spent',
    LIMIT,
    async (t) => {
      const questions = [ROUTES.currentUser, ROUTES.currentApplication, ROUTES.channel];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [what, answer] of EVERY_401) {
        for (const [index, question] of questions.entries()) {
          const { fake, adapter, log } = await setup(t);
          const before = fake.sessionStartLimit.remaining;
          fake.script(question, answer);
          const error = await rejection(adapter.start());
          await fake.barrier();
          seen.push([
            what,
            question,
            (error as Error).message,
            fake.requests.length,
            fake.connections.length,
            fake.sessionStartLimit.remaining - before,
            log.count(/could not be asked/),
          ]);
          // The question was asked once, and the start is over: it does not go on trying.
          expected.push([what, question, SAID.token, index + 1, 0, 0, 0]);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  it(
    'rejects the start, without an Identify, when a 401 answers the question for the gateway address, whatever its body is',
    LIMIT,
    async (t) => {
      const said = 'Discord refused the bot token';

      for (const [what, answer] of EVERY_401) {
        const { fake, adapter, states, ends } = await setup(t);
        const before = fake.sessionStartLimit.remaining;
        fake.script(ROUTES.gatewayBot, answer);

        const error = await rejection(adapter.start());
        await fake.barrier();

        assert.ok(error instanceof Error && error.cause instanceof GatewayEndedError, what);
        assert.equal(error.message, `${said}: ${REPAIRS.token_refused}`, what);
        assert.deepEqual(ends.items, [{ reason: 'token_refused' }], what);
        assert.deepEqual(states.items, [], what);
        // The address was asked for once, no socket was opened, and no session start was spent.
        assert.deepEqual(
          [
            fake.calls(ROUTES.gatewayBot).length,
            fake.connections.length,
            fake.identifies.length,
            fake.sessionStartLimit.remaining,
          ],
          [1, 0, 0, before],
          what,
        );
      }
    },
  );

  it(
    'asks its caller about the bot once, when the HTTP API has said who it is and before anything else is asked, and goes on when the caller takes it',
    LIMIT,
    async (t) => {
      const judged: [bot: unknown, requestsByThen: string[]][] = [];
      const harness = await setup(t, {
        adapter: {
          judgeBot: (bot) => {
            judged.push([bot, paths(harness.fake)]);
          },
        },
      });

      await harness.adapter.start();

      assert.deepEqual(judged, [
        [{ botUserId: IDS.bot, applicationId: IDS.application }, ['GET /users/@me', 'GET /applications/@me']],
      ]);
      assert.equal(harness.fake.identifies.length, 1);
    },
  );

  it(
    'ends the start with what its caller throws about the bot: the channel is not asked for, nothing is opened and no session start is spent, and no thread can be reached with that token',
    LIMIT,
    async (t) => {
      const refused = new Error('the bot is not the one of this machine');
      const { fake, adapter, states } = await setup(t, {
        adapter: {
          judgeBot: () => {
            throw refused;
          },
        },
      });
      const before = fake.sessionStartLimit.remaining;

      assert.equal(await rejection(adapter.start()), refused);
      await fake.barrier();

      assert.deepEqual(paths(fake), ['GET /users/@me', 'GET /applications/@me']);
      assert.deepEqual(
        [fake.connections.length, fake.identifies.length, fake.sessionStartLimit.remaining],
        [0, 0, before],
      );
      assert.deepEqual(states.items, []);
      // The adapter has not learned who the bot is: a post into a thread makes no request.
      const failure = await chatFailure(
        adapter.chat.post({ channel: IDS.channel, threadTs: made(1) }, { kind: 'markdown', text: 'a word' }),
      );
      assert.equal(failure.code, 'unavailable');
      assert.deepEqual(paths(fake), ['GET /users/@me', 'GET /applications/@me']);
    },
  );

  it(
    'ends the start, without opening anything, when what it was handed to judge the bot with is no function',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t, {
        adapter: { judgeBot: 'not a function' as unknown as () => void },
      });

      assert.ok((await rejection(adapter.start())) instanceof TypeError);
      await fake.barrier();

      assert.deepEqual([fake.connections.length, fake.identifies.length], [0, 0]);
    },
  );

  it(
    'goes on only when the machine channel is a text channel of the configured server that the bot can see',
    LIMIT,
    async (t) => {
      /** Answer the question for the machine channel with the stand-in's own answer, changed. */
      const changed =
        (change: (channel: Json) => Json) =>
        (fake: FakeDiscord): string => {
          fake.handle(ROUTES.channel, async (_request, next) => {
            const answer = await next();
            return { ...answer, json: change(answer.json as Json) };
          });
          return IDS.channel;
        };
      // What the adapter is told as its machine channel, after the stand-in was arranged for it.
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord) => string,
        accepted: boolean,
        refusedWith?: string,
      ][] = [
        ['the text channel of the machine', () => IDS.channel, true],
        ['another text channel of the server', () => IDS.otherChannel, true],
        [
          'a channel that does not exist',
          () => NOWHERE,
          false,
          'GET /channels/:channel: refused with status 404 and code 10003: Unknown channel',
        ],
        [
          'a channel the bot may not see',
          (fake) => {
            fake.script(ROUTES.channel, () => answers.error(403, 50001));
            return IDS.channel;
          },
          false,
          'GET /channels/:channel: refused with status 403 and code 50001: Missing access',
        ],
        ['a forum', () => IDS.forum, false],
        [
          'an announcement channel',
          (fake) => fake.world.addChannel({ type: CHANNEL_TYPE.GUILD_ANNOUNCEMENT, name: 'news' }).id,
          false,
        ],
        [
          'a thread',
          (fake) => fake.owner.startThread(fake.owner.post(IDS.channel, 'a task'), 'a task').id,
          false,
        ],
        ['the direct messages with the owner', () => IDS.dm, false],
        [
          'a text channel of another server',
          changed((channel) => ({ ...channel, guild_id: IDS.otherApplication })),
          false,
        ],
        [
          'a text channel that names no server',
          changed(({ guild_id: _guild, ...channel }) => channel),
          false,
        ],
        [
          'an answer about another channel',
          changed((channel) => ({ ...channel, id: IDS.otherChannel })),
          false,
        ],
      ];
      const seen: [string, boolean][] = [];

      for (const [what, arrange, accepted, refusedWith] of rows) {
        const fake = await new FakeDiscord({
          heartbeatIntervalMs: NO_HEARTBEATS_MS,
          identifyWindowMs: 0,
        }).start();
        const channelId = arrange(fake);
        const adapter = createDiscordAdapter({
          token: () => BOT_TOKEN,
          guildId: IDS.guild,
          channelId,
          ownerUserId: IDS.owner,
          logger: logBook().logger,
          onInbound: async () => {},
          restBaseUrl: fake.apiUrl,
          timing: QUICK,
        });
        t.after(async () => {
          await adapter.stop();
          await fake.stop();
        });
        const outcome = await settled(adapter.start());
        await fake.barrier();
        seen.push([what, 'value' in outcome]);
        if (accepted) {
          assert.equal((outcome as { value: { channelId: string } }).value.channelId, channelId, what);
          continue;
        }
        // What is wrong, what to do about it, and behind them what Discord refused the question with.
        assert.equal(
          String((outcome as { error: unknown }).error),
          `Error: ${refusedWith === undefined ? SAID.channel : `${SAID.channel} (${refusedWith})`}`,
          what,
        );
        assert.equal(fake.calls(ROUTES.gatewayBot).length, 0, what);
        assert.equal(fake.connections.length, 0, what);
      }

      assert.deepEqual(
        seen,
        rows.map(([what, , accepted]) => [what, accepted]),
      );
    },
  );

  it(
    'refuses to go on when an answer does not say who the bot is, or which application it belongs to',
    LIMIT,
    async (t) => {
      const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
      const rows: [what: string, route: string, answer: FakeResponse, said: string][] = [
        [
          'a user whose id is no id of Discord',
          ROUTES.currentUser,
          answers.json(200, { id: '123', username: 'bridge-bot' }),
          SAID.bot,
        ],
        [
          'a refusal that names no reason',
          ROUTES.currentUser,
          answers.error(404, 0, '404: Not Found'),
          `${SAID.bot} (GET /users/@me: refused with status 404 and code 0: 404: Not Found)`,
        ],
        [
          'an application whose id is no id of Discord',
          ROUTES.currentApplication,
          answers.json(200, { id: '0', flags: LIMITED }),
          SAID.application,
        ],
        [
          'a permission that is missing',
          ROUTES.currentApplication,
          answers.error(403, 50001),
          `${SAID.application} (GET /applications/@me: refused with status 403 and code 50001: Missing access)`,
        ],
      ];

      for (const [what, route, answer, said] of rows) {
        const { fake, adapter } = await setup(t);
        fake.script(route, () => answer);
        assert.equal(String(await rejection(adapter.start())), `Error: ${said}`, what);
        await fake.barrier();
        assert.equal(fake.connections.length, 0, what);
        assert.equal(fake.calls(ROUTES.gatewayBot).length, 0, what);
      }
    },
  );

  it(
    'rejects a start it refuses itself with an error that carries the word for what is wrong and the one sentence about it: the sentence is of the adapter alone, also where the message holds what Discord wrote',
    LIMIT,
    async (t) => {
      const LIMITED = APPLICATION_FLAG.GATEWAY_MESSAGE_CONTENT_LIMITED;
      /** What makes a start refuse, the word for it, its sentence, and what the message holds behind the sentence. */
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord) => void,
        reason: string,
        sentence: string,
        behind: string,
      ][] = [
        [
          'Discord refuses the token',
          (fake) => fake.script(ROUTES.currentUser, () => answers.error(401, 0, 'not the token of this bot')),
          'token_refused',
          SAID.token,
          '',
        ],
        [
          'an answer does not say who the bot is',
          (fake) => fake.script(ROUTES.currentUser, () => answers.json(200, { id: '123' })),
          'no_bot',
          SAID.bot,
          '',
        ],
        [
          'Discord refuses to say who the bot is',
          (fake) => fake.script(ROUTES.currentUser, () => answers.error(404, 0, '404: Not Found')),
          'no_bot',
          SAID.bot,
          ' (GET /users/@me: refused with status 404 and code 0: 404: Not Found)',
        ],
        [
          'an answer does not say which application the bot belongs to',
          (fake) =>
            fake.script(ROUTES.currentApplication, () => answers.json(200, { id: '0', flags: LIMITED })),
          'no_application',
          SAID.application,
          '',
        ],
        [
          'Discord refuses to say which application the bot belongs to',
          (fake) => fake.script(ROUTES.currentApplication, () => answers.error(403, 50001)),
          'no_application',
          SAID.application,
          ' (GET /applications/@me: refused with status 403 and code 50001: Missing access)',
        ],
        [
          'the switch for the content of messages is off',
          (fake) => {
            fake.world.privilegedIntents = 0;
          },
          'message_content_off',
          SAID.content,
          '',
        ],
        [
          'the machine channel is no text channel',
          (fake) =>
            fake.script(ROUTES.channel, async (_request, next) => {
              const answer = await next();
              return { ...answer, json: { ...(answer.json as Json), type: CHANNEL_TYPE.GUILD_FORUM } };
            }),
          'no_machine_channel',
          SAID.channel,
          '',
        ],
        [
          'Discord does not show the bot the machine channel',
          (fake) => fake.script(ROUTES.channel, () => answers.error(404, 10003, 'Unknown Channel')),
          'no_machine_channel',
          SAID.channel,
          ' (GET /channels/:channel: refused with status 404 and code 10003: Unknown Channel)',
        ],
      ];

      for (const [what, arrange, reason, sentence, behind] of rows) {
        const { fake, adapter, statuses } = await setup(t);
        arrange(fake);

        const error = await rejection(adapter.start());
        await fake.barrier();

        assert.ok(error instanceof StartRefusedError, `${what}: ${String(error)}`);
        assert.deepEqual(
          [error.reason, error.sentence, error.message, error.name],
          [reason, sentence, `${sentence}${behind}`, 'Error'],
          what,
        );
        // A start that is refused is no connection that ended: nothing is said of one.
        assert.deepEqual(statuses.items, [], what);
        assert.equal(fake.connections.length, 0, what);
      }

      // Without a token to send, nothing is asked at all.
      const without = await setup(t, { adapter: { token: () => '' } });
      const none = await rejection(without.adapter.start());
      assert.ok(none instanceof StartRefusedError);
      assert.deepEqual([none.reason, none.sentence, none.message], ['no_token', SAID.noToken, SAID.noToken]);

      // A READY that names another bot than the HTTP API did comes over a connection that was made.
      const other = await setup(t);
      other.fake.onFrame((frame, socket, next) => {
        if (frame.op !== OP.IDENTIFY) {
          next();
          return;
        }
        const ready = readyOf(other.fake);
        socket.send({
          op: OP.DISPATCH,
          t: 'READY',
          s: 1,
          d: { ...ready, user: { ...(ready.user as Json), id: IDS.otherBot } },
        });
      });
      const another = await rejection(other.adapter.start());
      assert.ok(another instanceof StartRefusedError);
      assert.deepEqual(
        [another.reason, another.sentence, another.message],
        ['other_bot', SAID.otherBot, SAID.otherBot],
      );
      assert.deepEqual(other.statuses.items, [{ state: 'connected' }]);
    },
  );

  it(
    'rejects a start with what its caller threw about the bot, and with what the gateway client ended over, as errors that are no refusal of its own',
    LIMIT,
    async (t) => {
      const notTaken = new Error('this bot is not the one of the configuration');
      const judged = await setup(t, {
        adapter: {
          judgeBot: () => {
            throw notTaken;
          },
        },
      });
      assert.equal(await rejection(judged.adapter.start()), notTaken);

      const ended = await setup(t);
      ended.fake.nextIdentify({ close: 4004 });
      const error = await rejection(ended.adapter.start());
      assert.ok(error instanceof Error && error.cause instanceof GatewayEndedError);
      assert.equal(error instanceof StartRefusedError, false);
    },
  );

  it(
    'keeps trying while Discord cannot be reached, one request for each attempt, and stays pending meanwhile',
    LIMIT,
    async (t) => {
      const { fake, adapter, log } = await setup(t);
      for (const answer of [answers.reset(), answers.serverError(503), answers.notJson(502)]) {
        fake.script(ROUTES.currentUser, () => answer);
      }
      fake.script(ROUTES.currentApplication, () => answers.rateLimited({ retryAfter: 0.02, header: 0.02 }));
      fake.script(ROUTES.channel, () => answers.cut(answers.json(200, { id: IDS.channel, type: 0 }), 5));
      let done = false;

      const starting = adapter.start().finally(() => {
        done = true;
      });
      await fake.waitForCalls(ROUTES.currentUser, 3);
      const pendingAfterThree = !done;
      const identity = await starting;

      assert.equal(pendingAfterThree, true, 'the start was over while Discord could not be reached');
      assert.equal(identity.botUserId, IDS.bot);
      assert.deepEqual(paths(fake), [
        'GET /users/@me',
        'GET /users/@me',
        'GET /users/@me',
        'GET /users/@me',
        'GET /applications/@me',
        'GET /applications/@me',
        `GET /channels/${IDS.channel}`,
        `GET /channels/${IDS.channel}`,
        'GET /gateway/bot',
      ]);
      // One line for each attempt that failed: the call, the kind of failure, the status and the code.
      assert.deepEqual(
        log.lines.filter((line) => line.message.startsWith('discord: ')),
        [
          'GET /users/@me: no answer: the connection could not be made, or broke',
          'GET /users/@me: refused with status 503 and code 0',
          'GET /users/@me: status 502 with no answer of the API: no JSON',
          'GET /applications/@me: rate limited (user) for 20 ms',
          'GET /channels/:channel: no answer: the connection could not be made, or broke',
        ].map((failure) => ({
          level: 'warn',
          message: 'discord: Discord could not be asked; the start goes on trying',
          fields: { failure },
        })),
      );
      assert.deepEqual(fake.pendingScripts(), []);
    },
  );

  it('waits as long as a rate limit says before it asks again', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    // Far longer than the longest wait these tests give the adapter between two attempts.
    fake.script(ROUTES.currentUser, () => answers.rateLimited({ retryAfter: 0.4, header: 0.4 }));

    await adapter.start();

    const [first, second] = fake.calls(ROUTES.currentUser);
    assert.ok(first !== undefined && second !== undefined);
    assert.ok(second.t - first.t >= 400, `asked again after ${second.t - first.t} ms`);
  });

  it(
    'ends the start when the gateway names another bot or another application than the HTTP API, and takes in nothing that came with that READY',
    LIMIT,
    async (t) => {
      const others: [what: string, change: (ready: Json) => Json][] = [
        ['another bot', (ready) => ({ ...ready, user: { ...(ready.user as Json), id: IDS.otherBot } })],
        [
          'another application',
          (ready) => ({ ...ready, application: { id: IDS.otherApplication, flags: 0 } }),
        ],
      ];

      for (const [what, change] of others) {
        const { fake, adapter, inbound } = await setup(t);
        // The Identify is answered here in the stand-in's place: with a READY of the test's own
        // and, in the same breath, with a message of the owner and a click of the owner.
        fake.onFrame((frame, socket, next) => {
          if (frame.op !== OP.IDENTIFY) {
            next();
            return;
          }
          socket.send({ op: OP.DISPATCH, t: 'READY', s: 1, d: change(readyOf(fake)) });
          socket.send({ op: OP.DISPATCH, t: 'MESSAGE_CREATE', s: 2, d: messageWith({}) });
          socket.send({ op: OP.DISPATCH, t: 'INTERACTION_CREATE', s: 3, d: clickOn(messageWith({})) });
        });

        assert.equal(String(await rejection(adapter.start())), `Error: ${SAID.otherBot}`, what);
        await fake.barrier();

        assert.deepEqual(inbound.items, [], what);
        assert.equal(fake.calls(ROUTES.interactionCallback).length, 0, what);
        assert.equal(await fake.waitForNoConnections(), true, `${what}: the socket stayed open`);
        assert.deepEqual(
          fake.connections.map((connection) => connection.closedBy),
          ['client'],
          what,
        );
      }
    },
  );

  it(
    'takes in what came with the first READY once it has held that READY against the HTTP API, in its order',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      fake.onFrame((frame, socket, next) => {
        if (frame.op !== OP.IDENTIFY) {
          next();
          return;
        }
        socket.send({ op: OP.DISPATCH, t: 'READY', s: 1, d: readyOf(fake) });
        for (const [index, content] of ['one', 'two', 'three'].entries()) {
          const d = messageWith({ id: made(900_010 + index), content });
          socket.send({ op: OP.DISPATCH, t: 'MESSAGE_CREATE', s: 2 + index, d });
        }
      });

      const identity = await adapter.start();
      await delivered(fake);

      assert.equal(identity.botUserId, IDS.bot);
      assert.deepEqual(textsOf(harness), ['one', 'two', 'three']);
    },
  );

  it(
    'rejects the start with what is wrong and what a person does about it, and says so once, when the gateway ends for good before it is connected',
    LIMIT,
    async (t) => {
      // The close code, the reason, and what the gateway client says of it.
      const rows: [close: number, reason: keyof typeof REPAIRS, said: string][] = [
        [4004, 'token_refused', 'Discord refused the bot token (close code 4004)'],
        [
          4014,
          'intents_not_allowed',
          'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014)',
        ],
        [
          4013,
          'close_code',
          'Discord closed the gateway connection with a code that forbids a reconnect (close code 4013)',
        ],
      ];

      for (const [close, reason, said] of rows) {
        const { fake, adapter, states, ends, log } = await setup(t);
        fake.nextIdentify({ close });

        const error = await rejection(adapter.start());

        // The sentence of the gateway client, and behind it what to do; its error is the cause.
        assert.ok(error instanceof Error && error.cause instanceof GatewayEndedError, `close ${close}`);
        assert.equal(error.message, `${said}: ${REPAIRS[reason]}`);
        assert.deepEqual(
          [error.cause.reason, error.cause.closeCode, error.cause.message],
          [reason, close, said],
        );
        assert.deepEqual(ends.items, [{ reason, closeCode: close }]);
        // The log says what a person does about it, once.
        assert.deepEqual(
          log.lines.filter((line) => line.message.startsWith('discord: ')),
          [{ level: 'error', message: ENDED, fields: { reason, closeCode: close, repair: REPAIRS[reason] } }],
          `close ${close}`,
        );
        // It was never connected, so there is no change of the connection to report.
        assert.deepEqual(states.items, []);
        assert.equal(await fake.waitForNoConnections(), true);
      }
    },
  );

  it('rejects the start when the first READY does not say who the bot is', LIMIT, async (t) => {
    const { fake, adapter, ends, log } = await setup(t);
    fake.onFrame((frame, socket, next) => {
      if (frame.op !== OP.IDENTIFY) {
        next();
        return;
      }
      const { user: _user, ...nobody } = readyOf(fake);
      socket.send({ op: OP.DISPATCH, t: 'READY', s: 1, d: nobody });
    });

    const error = await rejection(adapter.start());

    assert.ok(error instanceof Error && error.cause instanceof GatewayEndedError);
    assert.equal(error.message, `Discord did not say who the bot is: ${REPAIRS.no_identity}`);
    assert.equal(error.cause.reason, 'no_identity');
    assert.deepEqual(ends.items, [{ reason: 'no_identity' }]);
    assert.deepEqual(
      log.lines.filter((line) => line.message.startsWith('discord: ')),
      [{ level: 'error', message: ENDED, fields: { reason: 'no_identity', repair: REPAIRS.no_identity } }],
    );
    assert.equal(await fake.waitForNoConnections(), true);
  });

  it('rejects the start when there is no token left to put into the Identify', LIMIT, async (t) => {
    // The token is there for the three questions and for the gateway address, and gone after them.
    let asked = 0;
    const { fake, adapter, ends } = await setup(t, {
      adapter: {
        token: () => {
          asked += 1;
          return asked <= 4 ? BOT_TOKEN : '';
        },
      },
    });

    const error = await rejection(adapter.start());

    assert.ok(error instanceof Error && error.cause instanceof GatewayEndedError);
    assert.equal(error.message, `the bot token could not be put into a gateway payload: ${REPAIRS.no_token}`);
    assert.deepEqual(ends.items, [{ reason: 'no_token' }]);
    assert.equal(fake.identifies.length, 0);
    assert.equal(await fake.waitForNoConnections(), true);
  });

  it(
    'opens its sockets to the gateway address it is told, in place of the one Discord hands out',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      // The stand-in takes a socket at any path, and records which one it was.
      const told = createDiscordAdapter({
        token: () => BOT_TOKEN,
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        logger: logBook().logger,
        onInbound: async () => {},
        restBaseUrl: fake.apiUrl,
        gatewayUrl: fake.gatewayAddress.replace('/gateway/', '/told'),
        timing: QUICK,
      });
      t.after(() => told.stop());

      await told.start();
      await adapter.start();

      assert.deepEqual(
        fake.connections.map((connection) => connection.path),
        ['/told', '/gateway/'],
      );
      await told.stop();
    },
  );

  it('cannot leave the machine: the loopback guard of this file refuses other hosts', LIMIT, async () => {
    const adapter = createDiscordAdapter({
      token: () => BOT_TOKEN,
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      logger: logBook().logger,
      onInbound: async () => {},
      // TEST-NET-1, reserved for documentation: even without the guard nothing real is there.
      restBaseUrl: 'https://192.0.2.1/api/v10',
    });

    const error = await chatFailure(adapter.chat.post(TOP, markdown('must not leave')));

    assert.equal(error.code, 'unavailable');
    assert.deepEqual(blockedConnections.splice(0), [{ host: '192.0.2.1', port: 443 }]);
  });

  it('cannot be made with an address that would carry the token unencrypted to another host', () => {
    const options: DiscordAdapterOptions = {
      token: () => BOT_TOKEN,
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      logger: logBook().logger,
      onInbound: async () => {},
    };

    assert.throws(
      () => createDiscordAdapter({ ...options, restBaseUrl: 'http://discord.example.com/api/v10' }),
      /the REST base must use https/,
    );
    assert.throws(
      () => createDiscordAdapter({ ...options, restBaseUrl: 'not an address' }),
      /not an address/,
    );
    assert.throws(
      () => createDiscordAdapter({ ...options, gatewayUrl: 'ws://gateway.example.com/' }),
      /gatewayUrl must be a URL that uses wss/,
    );
    assert.doesNotThrow(() =>
      createDiscordAdapter({
        ...options,
        restBaseUrl: 'http://127.0.0.1:9/api/v10',
        gatewayUrl: 'ws://127.0.0.1:9/',
      }),
    );
    assert.doesNotThrow(() => createDiscordAdapter(options));
  });

  it('cannot be made with a time that would let a request or an attempt wait for ever, or never', () => {
    const options: DiscordAdapterOptions = {
      token: () => BOT_TOKEN,
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      logger: logBook().logger,
      onInbound: async () => {},
      restBaseUrl: 'http://127.0.0.1:9/api/v10',
    };

    for (const requestTimeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001]) {
      assert.throws(() => createDiscordAdapter({ ...options, requestTimeoutMs }), /requestTimeoutMs/);
    }
    assert.throws(
      () => createDiscordAdapter({ ...options, timing: { reconnectMinMs: 0 } }),
      /reconnectMinMs/,
    );
    assert.throws(
      () => createDiscordAdapter({ ...options, timing: { closeTimeoutMs: -1 } }),
      /closeTimeoutMs/,
    );
  });

  it('cannot be made without the token as a function, or with a server, a channel or an owner that is no id', () => {
    const options: DiscordAdapterOptions = {
      token: () => BOT_TOKEN,
      guildId: IDS.guild,
      channelId: IDS.channel,
      ownerUserId: IDS.owner,
      logger: logBook().logger,
      onInbound: async () => {},
      restBaseUrl: 'http://127.0.0.1:9/api/v10',
    };
    const noIds = [
      '',
      'general',
      '#general',
      '123',
      `0${'1'.padEnd(17, '0')}`,
      `${IDS.channel} `,
      undefined,
      7,
    ];
    const thrown = (make: () => unknown): string => {
      try {
        make();
        return 'nothing';
      } catch (error) {
        return String(error);
      }
    };

    assert.equal(
      thrown(() => createDiscordAdapter({ ...options, token: BOT_TOKEN as unknown as () => string })),
      'Error: the bot token is handed in as a function that returns it',
    );
    for (const value of noIds) {
      const id = value as string;
      assert.equal(
        thrown(() => createDiscordAdapter({ ...options, guildId: id })),
        'Error: guildId is not an id of Discord',
      );
      assert.equal(
        thrown(() => createDiscordAdapter({ ...options, channelId: id })),
        'Error: channelId is not an id of Discord',
      );
      assert.equal(
        thrown(() => createDiscordAdapter({ ...options, ownerUserId: id })),
        'Error: ownerUserId is not an id of Discord',
      );
    }
    assert.equal(
      thrown(() =>
        createDiscordAdapter({ ...options, onInbound: undefined as unknown as () => Promise<void> }),
      ),
      'Error: onInbound is not a function',
    );
  });
});

// ----------------------------------------------------------------------------- inbound

/** The texts of the messages that were handed on, in order. */
function textsOf(harness: Harness): string[] {
  return harness.inbound.items.filter(isMessage).map((event) => event.text);
}

/** One row of buttons with one button, as a message of the stand-in carries it. */
function buttonRow(customId: string, label = 'Approve'): Json {
  return { type: 1, components: [{ type: 2, style: 1, label, custom_id: customId }] };
}

/** A card with one button, as the bridge posts one. */
const APPROVAL: Card = {
  fallback: 'Approval needed',
  header: 'Approval needed',
  lines: ['Run the tests'],
  buttons: [{ actionId: 'approve', value: 'ap-1', label: 'Approve', style: 'primary' }],
};
/** The `custom_id` the button of `APPROVAL` is sent with. */
const APPROVE = 'approve|ap-1';

describe('Discord adapter: inbound', () => {
  it(
    'hands on a message of the owner at the top of the machine channel, normalised, without asking anything',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound } = await setup(t);
      await adapter.start();
      const asked = fake.requests.length;

      const posted = fake.owner.post(IDS.channel, 'is a < b && c true?');
      await delivered(fake);
      await fake.barrier();

      assert.deepEqual(inbound.items, [
        {
          kind: 'message',
          ref: { channel: IDS.channel, ts: posted.id },
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          text: 'is a < b && c true?',
          mentions: [],
          hasFiles: false,
          sentAt: Date.parse(posted.timestamp),
        },
      ]);
      assert.deepEqual(paths(fake, asked), []);
    },
  );

  it(
    'hands on a message in a thread the gateway told it of, named below the machine channel, without asking',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      // One thread is open when the session begins, and one is started while it runs.
      const listed = fake.owner.startThread(
        fake.owner.post(IDS.channel, 'an earlier task'),
        'an earlier task',
      );
      await adapter.start();
      const asked = fake.requests.length;
      const source = await task(harness, 'a task');

      const begun = fake.owner.startThread(source, 'a task');
      const inBegun = fake.owner.post(begun.id, 'and one more thing');
      const inListed = fake.owner.post(listed.id, 'and this for the earlier one');
      await delivered(fake);
      await fake.barrier();

      const base = {
        kind: 'message',
        surface: 'dm',
        teamId: IDS.guild,
        userId: IDS.owner,
        mentions: [],
        hasFiles: false,
      };
      assert.deepEqual(inbound.items.slice(-2), [
        {
          ...base,
          ref: { channel: IDS.channel, ts: `${begun.id}:${inBegun.id}` },
          threadTs: begun.id,
          text: 'and one more thing',
          sentAt: Date.parse(inBegun.timestamp),
        },
        {
          ...base,
          ref: { channel: IDS.channel, ts: `${listed.id}:${inListed.id}` },
          threadTs: listed.id,
          text: 'and this for the earlier one',
          sentAt: Date.parse(inListed.timestamp),
        },
      ]);
      // The thread of a message has the id of that message.
      assert.equal(begun.id, source.id);
      assert.deepEqual(paths(fake, asked), []);
    },
  );

  it(
    'looks a channel up once when it does not know it: what needs it waits in order, other channels go on',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const source = await task(harness, 'a task');
      const thread = fake.owner.startThread(source, 'a task');
      const answer = fake.hold(ROUTES.channel);
      const asked = fake.requests.length;

      const first = fake.owner.post(thread.id, 'one');
      fake.owner.post(thread.id, 'two');
      const elsewhere = fake.owner.post(IDS.channel, 'at the top meanwhile');
      fake.owner.post(thread.id, 'three');
      assert.ok(
        await handedOn(harness, nameOf(elsewhere.id)),
        'the top of the channel waited for the thread',
      );
      const whileAsking = textsOf(harness);
      answer();
      assert.equal(
        await inbound.when(() => textsOf(harness).includes('three')),
        true,
        'what waited was not handed on',
      );
      fake.owner.post(thread.id, 'four');
      await delivered(fake);
      await fake.barrier();

      // The notice that a thread was started stands in the channel, and has the name of the thread as its text.
      assert.deepEqual(whileAsking, ['a task', 'a task', 'at the top meanwhile']);
      assert.deepEqual(textsOf(harness), [
        'a task',
        'a task',
        'at the top meanwhile',
        'one',
        'two',
        'three',
        'four',
      ]);
      assert.deepEqual(
        inbound.items.find((event) => isMessage(event) && event.text === 'one'),
        {
          kind: 'message',
          ref: { channel: IDS.channel, ts: `${thread.id}:${first.id}` },
          threadTs: thread.id,
          surface: 'dm',
          teamId: IDS.guild,
          userId: IDS.owner,
          text: 'one',
          mentions: [],
          hasFiles: false,
          sentAt: Date.parse(first.timestamp),
        },
      );
      // One question for four messages.
      assert.deepEqual(paths(fake, asked), [`GET /channels/${thread.id}`]);
    },
  );

  it(
    'takes what the gateway says of a channel meanwhile, and does not wait for the lookup',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log } = harness;
      let unsaid = true;
      fake.onDispatch((dispatch) => (unsaid && dispatch.t.startsWith('THREAD_') ? null : undefined));
      await adapter.start();
      const source = await task(harness, 'a task');
      const thread = fake.owner.startThread(source, 'a task');
      // The lookup is answered late, and with a failure: by then nothing waits for it any more.
      const answer = fake.hold(ROUTES.channel);
      fake.script(ROUTES.channel, () => answers.serverError(500));
      fake.owner.post(thread.id, 'one');
      const lookup = (await fake.waitForCalls(ROUTES.channel, 2))?.at(-1);

      unsaid = false;
      fake.owner.renameThread(thread, 'the task, renamed');
      await delivered(fake);
      const beforeTheAnswer = textsOf(harness);
      answer();
      fake.owner.post(thread.id, 'two');
      assert.equal(await inbound.when(() => textsOf(harness).includes('two')), true);
      await fake.barrier();

      // The message that waited, then the notice of the new name, which stands in the thread.
      assert.deepEqual(beforeTheAnswer.slice(2), ['one', 'the task, renamed']);
      assert.deepEqual(textsOf(harness).slice(2), ['one', 'the task, renamed', 'two']);
      // Nothing was dropped with the lookup that failed, and nothing is said of it.
      assert.equal(lookup?.responded, 500);
      assert.equal(log.count(/could not be looked up|more events waited/), 0);
      assert.equal(fake.calls(ROUTES.channel).length, 2);
    },
  );

  it(
    'hands nothing on from a channel that hangs elsewhere, and asks once what such a channel is',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const asked = fake.requests.length;

      const other = fake.owner.post(IDS.otherChannel, 'for another machine');
      fake.owner.post(IDS.otherChannel, 'and once more');
      const below = fake.owner.startThread(other, 'a task of another machine');
      fake.owner.post(below.id, 'in its thread');
      fake.owner.post(below.id, 'and once more');
      fake.owner.dm('to the bot alone');
      assert.ok(await fake.waitForCalls(ROUTES.channel, 3), 'the adapter did not ask what the channels are');
      await task(harness, 'for this machine');
      await fake.barrier();

      // The notice of the thread stands in the other channel and is nothing either.
      assert.deepEqual(textsOf(harness), ['for this machine']);
      assert.equal(inbound.items.length, 1);
      assert.deepEqual(paths(fake, asked), [
        `GET /channels/${IDS.otherChannel}`,
        `GET /channels/${below.id}`,
      ]);
      assert.equal(log.count(/not acted on|could not be looked up/), 0);
    },
  );

  it(
    'drops what waited when a lookup fails or cannot be read, says how many, learns nothing, and asks again for the next event',
    LIMIT,
    async (t) => {
      const CALL = 'GET /channels/:channel';
      const UNREADABLE = 'the answer cannot be read as the channel';
      // What the log says of each: the call, the kind of failure, the status and the code, and none of Discord's words.
      const failures: [what: string, answer: (thread: string) => FakeResponse, logged: string][] = [
        [
          'a failure of the server',
          () => answers.serverError(500),
          `${CALL}: refused with status 500 and code 0`,
        ],
        [
          'a channel Discord does not know',
          () => answers.error(404, 10003),
          `${CALL}: refused with status 404 and code 10003`,
        ],
        [
          'a channel the bot may not see',
          () => answers.error(403, 50001),
          `${CALL}: refused with status 403 and code 50001`,
        ],
        [
          'a connection that is reset',
          () => answers.reset(),
          `${CALL}: no answer: the connection could not be made, or broke`,
        ],
        [
          'a page that is no JSON',
          () => answers.notJson(502),
          `${CALL}: status 502 with no answer of the API: no JSON`,
        ],
        [
          'a rate limit',
          () => answers.rateLimited({ retryAfter: 0.01, header: 0.01 }),
          `${CALL}: rate limited (user) for 10 ms`,
        ],
        [
          'a thread that names no channel it hangs below',
          (thread) =>
            answers.json(200, { id: thread, type: CHANNEL_TYPE.PUBLIC_THREAD, guild_id: IDS.guild }),
          UNREADABLE,
        ],
        [
          'an answer about another channel',
          () =>
            answers.json(200, { id: IDS.otherChannel, type: CHANNEL_TYPE.GUILD_TEXT, guild_id: IDS.guild }),
          UNREADABLE,
        ],
      ];

      for (const [what, answer, logged] of failures) {
        const harness = await setup(t, { threadsUnsaid: true });
        const { fake, adapter, inbound, log } = harness;
        await adapter.start();
        const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
        const asked = fake.requests.length;
        const release = fake.hold(ROUTES.channel);
        fake.script(ROUTES.channel, () => answer(thread.id));

        fake.owner.post(thread.id, 'one');
        fake.owner.post(thread.id, 'two');
        await delivered(fake);
        release();
        const line = await log.next(/a channel could not be looked up/);
        const dropped = textsOf(harness);
        fake.owner.post(thread.id, 'three');
        assert.equal(await inbound.when(() => textsOf(harness).includes('three')), true, what);
        await fake.barrier();

        assert.deepEqual(
          { level: line?.level, message: line?.message, dropped: line?.fields?.dropped },
          {
            level: 'warn',
            message: LOST.lookup,
            dropped: 2,
          },
          what,
        );
        assert.equal(line?.fields?.failure, logged, what);
        assert.deepEqual(dropped, ['a task', 'a task'], what);
        assert.deepEqual(textsOf(harness), ['a task', 'a task', 'three'], what);
        // Nothing was learned from the first answer: the next event asked again, and that was the last question.
        assert.deepEqual(
          paths(fake, asked),
          [`GET /channels/${thread.id}`, `GET /channels/${thread.id}`],
          what,
        );
      }
    },
  );

  it(
    'lets a hundred dispatches wait for one lookup, drops what comes beyond, and says how many',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      const answer = fake.hold(ROUTES.channel);
      const beyond = 3;

      for (let n = 1; n <= WAITING_PER_LOOKUP + beyond; n += 1) fake.owner.post(thread.id, `message ${n}`);
      await delivered(fake);
      answer();
      const line = await log.next(/more events waited for a thread/);
      await inbound.when(() => textsOf(harness).includes(`message ${WAITING_PER_LOOKUP}`));

      assert.equal(WAITING_PER_LOOKUP, 100);
      assert.deepEqual(
        textsOf(harness).slice(2),
        Array.from({ length: WAITING_PER_LOOKUP }, (_, index) => `message ${index + 1}`),
      );
      assert.deepEqual(line, {
        level: 'warn',
        message: LOST.beyond,
        fields: { dropped: beyond },
      });
    },
  );

  /**
   * Threads below the machine channel of which nothing told the adapter, and a stand-in that
   * keeps every lookup of a channel waiting until the test lets it go: `waiting` holds what lets
   * each go, in the order the lookups arrived, and `most` says how many waited at one time.
   */
  async function unknownThreads(
    harness: Harness,
    count: number,
  ): Promise<{ threads: string[]; waiting: Watched<() => void>; most(): number }> {
    const { fake } = harness;
    const threads: string[] = [];
    for (let n = 1; n <= count; n += 1) {
      threads.push(fake.owner.startThread(await task(harness, `task ${n}`), `task ${n}`).id);
    }
    await quiet(harness);
    const waiting = watched<() => void>();
    let underWay = 0;
    let most = 0;
    fake.handle(LOOK_UP, async (_request, next) => {
      underWay += 1;
      most = Math.max(most, underWay);
      await new Promise<void>((letGo) => waiting.add(letGo));
      underWay -= 1;
      return next();
    });
    return { threads, waiting, most: () => most };
  }

  it(
    'looks up eight channels at a time at the most: a further one waits its turn, in the order in which its first event came, the events of each channel keep their order, and a channel that comes when no lookup is under way is asked for at once',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const count = LOOKUPS_AT_A_TIME + 3;
      const { threads: unknown, waiting, most } = await unknownThreads(harness, count + 2);
      // Two more threads: one is written in while lookups wait their turn, and one when all have ended.
      const threads = unknown.slice(0, count);
      const [meanwhile = '', afterwards = ''] = unknown.slice(count);
      const handed = textsOf(harness).length;
      const from = fake.requests.length;
      const lookUp = (thread: string): string => `GET /channels/${thread}`;

      // One event in each thread, the first thread first, and a second one in the first and in the last.
      for (const [index, thread] of threads.entries()) fake.owner.post(thread, `one in ${index + 1}`);
      fake.owner.post(threads[0] ?? '', 'two in 1');
      fake.owner.post(threads.at(-1) ?? '', `two in ${count}`);
      await delivered(fake);
      await fake.barrier();
      const atFirst = paths(fake, from);
      // The first lookup is answered: its turn goes to the channel that waited the longest.
      waiting.items[0]?.();
      assert.equal(await waiting.reach(LOOKUPS_AT_A_TIME + 1), true, 'no further lookup was begun');
      await fake.barrier();
      const afterOne = paths(fake, from);
      const handedAfterOne = textsOf(harness).slice(handed);
      // Eight are under way again: a channel that comes now waits behind those that wait already.
      fake.owner.post(meanwhile, `one in ${count + 1}`);
      await delivered(fake);
      await fake.barrier();
      const withOneMore = paths(fake, from);
      // The others are answered one after the other, each when what waited for the one before it was handed on.
      for (let answered = 1; answered <= count; answered += 1) {
        assert.equal(await waiting.reach(answered + 1), true, `lookup ${answered + 1} was not begun`);
        waiting.items[answered]?.();
        assert.equal(
          await inbound.when(() => textsOf(harness).includes(`one in ${answered + 1}`)),
          true,
          `what waited for thread ${answered + 1} was not handed on`,
        );
      }
      await quiet(harness);
      const duringTheBurst = paths(fake, from);
      const handedInTheBurst = textsOf(harness).slice(handed);
      // No lookup is under way any more: a channel that is not known is asked for at once again.
      fake.owner.post(afterwards, 'afterwards');
      assert.equal(await waiting.reach(count + 2), true, 'a channel waited for a turn that nobody had');
      waiting.items[count + 1]?.();
      assert.equal(await inbound.when(() => textsOf(harness).includes('afterwards')), true);
      await quiet(harness);

      assert.equal(LOOKUPS_AT_A_TIME, 8);
      assert.deepEqual(atFirst, threads.slice(0, LOOKUPS_AT_A_TIME).map(lookUp));
      assert.deepEqual(afterOne, threads.slice(0, LOOKUPS_AT_A_TIME + 1).map(lookUp));
      assert.deepEqual(withOneMore, afterOne);
      // Each channel was asked for once, in the order in which its first event came.
      assert.deepEqual(duringTheBurst, [...threads, meanwhile].map(lookUp));
      assert.deepEqual(paths(fake, from), [...threads, meanwhile, afterwards].map(lookUp));
      assert.equal(most(), LOOKUPS_AT_A_TIME);
      // What waited for a channel is handed on when that channel is known, in its order.
      assert.deepEqual(handedAfterOne, ['one in 1', 'two in 1']);
      assert.deepEqual(handedInTheBurst, [
        'one in 1',
        'two in 1',
        ...threads.slice(1, -1).map((_thread, index) => `one in ${index + 2}`),
        `one in ${count}`,
        `two in ${count}`,
        `one in ${count + 1}`,
      ]);
    },
  );

  it(
    'begins no lookup that waited its turn once it is stopped: stop() waits for those that are under way, and for no other',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter } = harness;
      await adapter.start();
      const { threads, waiting } = await unknownThreads(harness, LOOKUPS_AT_A_TIME + 3);
      const handed = textsOf(harness).length;
      const from = fake.requests.length;
      for (const [index, thread] of threads.entries()) fake.owner.post(thread, `one in ${index + 1}`);
      await delivered(fake);
      await fake.barrier();
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      assert.equal(await fake.waitForNoConnections(), true);
      await fake.barrier();
      const whileUnderWay = stopped;
      for (const letGo of waiting.items) letGo();
      await stopping;
      await fake.barrier();

      assert.equal(whileUnderWay, false, 'stop() did not wait for the lookups that were under way');
      assert.deepEqual(
        paths(fake, from),
        threads.slice(0, LOOKUPS_AT_A_TIME).map((thread) => `GET /channels/${thread}`),
      );
      assert.deepEqual(textsOf(harness).slice(handed), []);
    },
  );

  /** How many channels a server sends events of at once in the two tests of a flood. */
  const FLOOD = 1000;

  /**
   * As many threads below the machine channel as `count` says, of which nothing told the
   * adapter, neither as they were started nor afterwards, and a card of the bot with a button in
   * each thread whose place in the list `withCard` names.
   */
  function untold(
    harness: Harness,
    count: number,
    withCard: number[],
  ): { threads: string[]; cards: Map<string, string> } {
    const { fake } = harness;
    const unsaid = fake.onDispatch(() => null);
    const threads = Array.from(
      { length: count },
      (_, index) => fake.owner.startThread(fake.owner.post(IDS.channel, `task ${index}`), `task ${index}`).id,
    );
    const cards = new Map(
      withCard.map((index): [string, string] => {
        const thread = threads[index] ?? '';
        const shown = fake.world.person(IDS.bot).post(thread, 'Approval needed', {
          body: { components: [buttonRow(APPROVE)] },
        });
        return [thread, shown.id];
      }),
    );
    unsaid();
    return { threads, cards };
  }

  /** The lines of the adapter itself in the log: those of its two clients begin otherwise. */
  const saidByTheAdapter = (harness: Harness): LogLine[] =>
    harness.log.lines.filter((line) => line.message.startsWith('discord: '));

  it(
    'takes the events of a thousand channels it does not know at once: eight lookups are under way at the most, each channel is asked for once and in its turn, and every event is handed on in the order of its channel',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true, fake: { interactionDeadlineMs: 600_000 } });
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const { threads, cards } = untold(harness, FLOOD, [0, 7, 8, 9, 500, FLOOD - 1]);
      const from = fake.requests.length;
      const handed = inbound.items.length;
      // The stand-in counts the lookups it has not answered yet. It keeps the first ones until the
      // test lets them go, and every later one for a turn of its event loop, so that whatever the
      // adapter asks at one time is there at one time.
      const kept = watched<() => void>();
      let keeping = true;
      let underWay = 0;
      let most = 0;
      fake.handle(LOOK_UP, async (_request, next) => {
        underWay += 1;
        most = Math.max(most, underWay);
        await new Promise<void>((letGo) => {
          if (keeping) kept.add(letGo);
          else setImmediate(letGo);
        });
        underWay -= 1;
        return next();
      });

      // A line in every channel, a click where a card stands, and two more lines in every
      // channel: the channels the other way round, and once more in their order.
      for (const [index, thread] of threads.entries()) fake.owner.post(thread, `a ${index}`);
      for (const shown of cards.values()) fake.owner.click(shown, APPROVE);
      for (const [index, thread] of [...threads.entries()].reverse()) fake.owner.post(thread, `b ${index}`);
      for (const [index, thread] of threads.entries()) fake.owner.post(thread, `c ${index}`);
      assert.equal(await kept.reach(LOOKUPS_AT_A_TIME), true, 'eight lookups were not begun');
      await delivered(fake);
      await fake.barrier();
      const whileKept = paths(fake, from);
      const handedWhileKept = inbound.items.length - handed;
      keeping = false;
      for (const letGo of kept.items) letGo();
      const all = 3 * FLOOD + cards.size;
      assert.equal(
        await inbound.when(() => inbound.items.length - handed >= all, 15_000),
        true,
        `${inbound.items.length - handed} of ${all} events were handed on`,
      );
      await quiet(harness);

      const lookUp = (thread: string): string => `GET /channels/${thread}`;
      // Eight lookups and no ninth while none of them is answered, and nothing is handed on meanwhile.
      assert.deepEqual([...whileKept].sort(), threads.slice(0, LOOKUPS_AT_A_TIME).map(lookUp).sort());
      assert.equal(handedWhileKept, 0);
      assert.equal(most, LOOKUPS_AT_A_TIME);
      // Each channel was asked for once. A lookup is begun in the order in which the first event
      // of its channel came: when it reaches Discord, every lookup of a channel before its own
      // was begun, so at most seven of those are still on their way.
      const asked = paths(fake, from).filter((path) => path.startsWith('GET '));
      assert.deepEqual([...asked].sort(), threads.map(lookUp).sort());
      const place = new Map(threads.map((thread, index) => [lookUp(thread), index]));
      const turns = asked.map((path) => place.get(path) ?? FLOOD);
      const outOfTurn = turns.filter((turn, index) => {
        const arrived = new Set(turns.slice(0, index));
        let onTheirWay = 0;
        for (let before = 0; before < turn; before += 1) if (!arrived.has(before)) onTheirWay += 1;
        return onTheirWay >= LOOKUPS_AT_A_TIME;
      });
      assert.deepEqual(outOfTurn, []);
      // Nothing is lost, and the events of a channel are handed on in their order.
      const since = inbound.items.slice(handed);
      assert.equal(since.length, all);
      const texts = new Map<string | undefined, string[]>();
      for (const event of since.filter(isMessage)) {
        texts.set(event.threadTs, [...(texts.get(event.threadTs) ?? []), event.text]);
      }
      assert.deepEqual(
        threads.filter(
          (thread, index) =>
            !isDeepStrictEqual(texts.get(thread), [`a ${index}`, `b ${index}`, `c ${index}`]),
        ),
        [],
      );
      // Every click was acknowledged once, and handed on.
      assert.deepEqual(
        since
          .filter(isAction)
          .map((action) => action.threadTs)
          .sort(),
        [...cards.keys()].sort(),
      );
      assert.equal(fake.calls(ROUTES.interactionCallback).length, cards.size);
      assert.deepEqual(saidByTheAdapter(harness), []);
    },
  );

  it(
    'leaves nothing behind when it is stopped in the middle of a thousand lookups: it waits for the eight that are under way and begins no other, hands nothing on, acknowledges no click and says nothing, also when a call teaches it a channel afterwards',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true, fake: { interactionDeadlineMs: 600_000 } });
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      // A card stands in a thread whose lookup is under way when the adapter is stopped, and in one that waits its turn.
      const { threads, cards } = untold(harness, FLOOD, [0, 500]);
      const inLine = threads[500] ?? '';
      const from = fake.requests.length;
      const handed = inbound.items.length;
      // The stand-in keeps the lookups back until the adapter is stopped. Then it answers each
      // in another way: with the thread, with a failure of its own, with no such channel, with nothing.
      const late = [
        undefined,
        () => answers.serverError(500),
        () => answers.error(404, 10_003),
        () => answers.reset(),
      ];
      const kept = watched<() => void>();
      let keeping = true;
      fake.handle(LOOK_UP, async (_request, next) => {
        if (!keeping) return next();
        const answer = late[kept.items.length % late.length];
        await new Promise<void>((letGo) => kept.add(letGo));
        return answer === undefined ? next() : answer();
      });
      const written = threads.map((thread, index) => fake.owner.post(thread, `one in ${index}`));
      for (const shown of cards.values()) fake.owner.click(shown, APPROVE);
      assert.equal(await kept.reach(LOOKUPS_AT_A_TIME), true, 'eight lookups were not begun');
      await delivered(fake);
      await fake.barrier();
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      assert.equal(await fake.waitForNoConnections(), true);
      await fake.barrier();
      const whileUnderWay = stopped;
      keeping = false;
      for (const letGo of kept.items) letGo();
      await stopping;
      await fake.barrier();
      const whenStopped = paths(fake, from);
      // The outbox still sends after a stop: its receipt finds the thread whose lookup was never begun.
      await adapter.chat.react(nameOf(written[500]?.id ?? '', inLine), 'eyes');
      await fake.barrier();

      assert.equal(whileUnderWay, false, 'stop() did not wait for the lookups that were under way');
      const lookUp = (thread: string): string => `GET /channels/${thread}`;
      assert.deepEqual([...whenStopped].sort(), threads.slice(0, LOOKUPS_AT_A_TIME).map(lookUp).sort());
      assert.deepEqual(paths(fake, from).slice(whenStopped.length), [
        lookUp(inLine),
        `PUT /channels/${inLine}/messages/${written[500]?.id}/reactions/${encodeURIComponent(EYES)}/@me`,
      ]);
      assert.deepEqual(inbound.items.slice(handed), []);
      assert.equal(fake.calls(ROUTES.interactionCallback).length, 0);
      assert.deepEqual(saidByTheAdapter(harness), []);
    },
  );

  it(
    'takes in what waited for a channel as soon as a call learns that channel: an edit, a reaction, a post and a file, for a lookup that is under way and for one that waits its turn',
    LIMIT,
    async (t) => {
      const calls: [
        what: string,
        call: (adapter: DiscordAdapter, ref: MessageRef, thread: string) => Promise<unknown>,
      ][] = [
        ['an edit', (adapter, ref) => adapter.chat.update(ref, markdown('Approved.'))],
        ['a reaction', (adapter, ref) => adapter.chat.react(ref, 'eyes')],
        ['a post', (adapter, _ref, thread) => adapter.chat.post(threadOf(thread), markdown('on it'))],
        [
          'a file',
          (adapter, _ref, thread) =>
            adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' }),
        ],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [what, call] of calls) {
        // The first of the threads is looked up at once, the last one waits its turn behind eight.
        for (const [where, index] of [
          ['under way', 0],
          ['in line', LOOKUPS_AT_A_TIME],
        ] as const) {
          const harness = await setup(t, { threadsUnsaid: true, fake: { interactionDeadlineMs: 600_000 } });
          const { fake, adapter, inbound } = harness;
          await adapter.start();
          const { threads, cards } = untold(harness, LOOKUPS_AT_A_TIME + 1, [index]);
          const thread = threads[index] ?? '';
          const shown = cards.get(thread) ?? '';
          // The stand-in keeps the lookups for the events back, and answers the one a call makes.
          const kept = watched<() => void>();
          fake.handle(LOOK_UP, async (_request, next) => {
            if (kept.items.length < LOOKUPS_AT_A_TIME) await new Promise<void>((letGo) => kept.add(letGo));
            return next();
          });
          for (const [place, each] of threads.entries()) fake.owner.post(each, `one in ${place}`);
          fake.owner.click(shown, APPROVE);
          fake.owner.post(thread, `two in ${index}`);
          assert.equal(await kept.reach(LOOKUPS_AT_A_TIME), true, 'eight lookups were not begun');
          await delivered(fake);
          const handed = inbound.items.length;
          /** What the owner did and the adapter handed on since: what the bot itself writes comes back as well. */
          const ofTheOwner = (): Inbound[] =>
            inbound.items.slice(handed).filter((event) => event.userId === IDS.owner);

          await call(adapter, nameOf(shown, thread), thread);
          const came = await inbound.when(() => ofTheOwner().length >= 3);
          await fake.barrier();
          const whileKept = ofTheOwner();

          seen.push([
            what,
            where,
            came,
            whileKept.filter(isMessage).map((event) => [event.threadTs, event.text]),
            whileKept.filter(isAction).map((action) => [action.threadTs, action.on.ts]),
            fake.calls(ROUTES.interactionCallback).length,
          ]);
          // What waited is handed on in its order while every lookup for an event is still kept back.
          expected.push([
            what,
            where,
            true,
            [
              [thread, `one in ${index}`],
              [thread, `two in ${index}`],
            ],
            [[thread, `${thread}:${shown}`]],
            1,
          ]);
          for (const letGo of kept.items) letGo();
          await quiet(harness);
          // Nothing is handed on a second time when the lookups are answered, and nothing is said.
          assert.equal(ofTheOwner().length, 3 + LOOKUPS_AT_A_TIME, `${what}, ${where}`);
          assert.deepEqual(saidByTheAdapter(harness), [], `${what}, ${where}`);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  it(
    'passes on what a bot wrote, an edit, a deletion, a file and a notice, instead of dropping them',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound } = await setup(t);
      await adapter.start();

      const typed = fake.owner.post(IDS.channel, 'please start');
      const own = fake.world.person(IDS.bot).post(IDS.channel, 'working on it');
      fake.otherBot.post(IDS.channel, 'reply from a bot');
      fake.webhook.post(IDS.channel, 'deployed');
      fake.owner.edit(typed, 'please start now');
      fake.owner.postFile(IDS.channel, { name: 'notes.txt', data: 'the notes' }, 'see the attachment');
      fake.stranger.post(IDS.channel, 'me too');
      fake.owner.system(IDS.channel, MESSAGE_TYPE.CHANNEL_PINNED_MESSAGE);
      fake.owner.remove(typed);
      await delivered(fake);

      // An edit and a deletion name the message they are about.
      const named = (ts: string): string => (ts === typed.id ? 'typed' : ts === own.id ? 'own' : 'other');
      const seen = inbound.items
        .filter(isMessage)
        .map((event) => [
          named(event.ref.ts),
          event.userId,
          event.botId,
          event.subtype,
          event.text,
          event.hasFiles,
        ]);
      assert.deepEqual(seen, [
        ['typed', IDS.owner, undefined, undefined, 'please start', false],
        ['own', IDS.bot, IDS.bot, undefined, 'working on it', false],
        ['other', IDS.otherBot, IDS.otherBot, undefined, 'reply from a bot', false],
        ['other', IDS.webhook, IDS.webhook, undefined, 'deployed', false],
        ['typed', IDS.owner, undefined, 'message_changed', 'please start now', false],
        ['other', IDS.owner, undefined, undefined, 'see the attachment', true],
        ['other', IDS.stranger, undefined, undefined, 'me too', false],
        ['other', IDS.owner, undefined, 'type_6', '', false],
        ['typed', IDS.owner, undefined, 'message_deleted', '', false],
      ]);
      assert.equal(inbound.items.length, seen.length);
    },
  );

  it('does not hand on a new message at the top that is addressed to somebody else', LIMIT, async (t) => {
    const { fake, adapter, inbound } = await setup(t);
    await adapter.start();

    fake.owner.post(IDS.channel, `<@${IDS.otherBot}> this is for the other machine`);
    fake.owner.post(IDS.channel, `<@${IDS.bot}> and this is for this one`);
    await delivered(fake);

    assert.deepEqual(
      inbound.items.filter(isMessage).map((event) => [event.text, event.mentions]),
      [[`<@${IDS.bot}> and this is for this one`, [IDS.bot]]],
    );
  });

  it(
    "takes a mention of the bot's own role, as the server lists it when the session begins, for a mention of this bot: the line is handed on without the mention, and its thread is named by what is left",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      await adapter.start();

      const asked = fake.owner.post(IDS.channel, `<@&${IDS.botRole}> fix the build`);
      // A role that is no bot's own and a person address nobody: each line is handed on as it was written.
      const toOperators = `<@&${IDS.role}> this is for the operators`;
      const operators = fake.owner.post(IDS.channel, toOperators);
      const toColleague = `<@${IDS.stranger}> <@&${IDS.botRole}> and this names a colleague first`;
      const colleague = fake.owner.post(IDS.channel, toColleague);
      // Another bot is somebody else: a line at the top that calls it first is not handed on.
      fake.owner.post(IDS.channel, `<@${IDS.otherBot}> <@&${IDS.botRole}> and this is for somebody else`);
      const inThread = fake.owner.startThread(asked, 'a task');
      const reply = fake.owner.post(inThread.id, `<@&${IDS.botRole}>, and the tests`);
      await delivered(fake);

      const ofTheOwner = inbound.items
        .filter(isMessage)
        .filter((event) => event.userId === IDS.owner && event.subtype === undefined);
      assert.deepEqual(
        ofTheOwner.map((event) => [event.ref.ts, event.text, event.mentions]),
        [
          [asked.id, 'fix the build', [IDS.bot]],
          [operators.id, toOperators, []],
          [colleague.id, toColleague, [IDS.bot]],
          [`${inThread.id}:${reply.id}`, 'and the tests', [IDS.bot]],
        ],
      );
      // The core takes the first line for a task of this bot, whose prompt is the line without the mention.
      const [handed] = ofTheOwner;
      assert.ok(handed !== undefined);
      const intent = route(handed, {
        selfUserId: IDS.bot,
        ownsThread: () => false,
        boundProject: () => undefined,
        aliases: [],
      });
      assert.equal(intent.kind === 'new_task' && intent.task.prompt, 'fix the build');
    },
  );

  it(
    "names the thread of a task that was asked for through the bot's own role by the line without the mention",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = fake.owner.post(IDS.channel, `<@&${IDS.botRole}> fix the build\nand then the tests`);
      assert.ok(await handedOn(harness, nameOf(asked.id)), 'the line was not handed on');

      await adapter.chat.post(threadOf(asked.id), markdown('on it'));

      assert.equal(fake.world.channels.get(asked.id)?.name, 'fix the build');
    },
  );

  it(
    "takes a mention of a role it has not learned to be a bot's own for a mention of nobody: while the server has shown no role of the bot, a line that names that role is handed on as it was written",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      // The server lists its roles without one of the bot when the session begins, and nothing
      // tells the adapter of the role that is made for the bot afterwards.
      fake.world.removeRole(IDS.botRole);
      fake.onDispatch((dispatch) => (dispatch.t.startsWith('GUILD_ROLE_') ? null : undefined));
      await adapter.start();
      fake.world.addRole({ id: IDS.botRole, name: 'bridge-bot', mentionable: false, botId: IDS.bot });

      const sent = fake.owner.post(IDS.channel, `<@&${IDS.botRole}> fix the build`);
      await task(harness, 'and this is for this machine');

      assert.deepEqual(sent.mention_roles, [IDS.botRole]);
      assert.deepEqual(
        inbound.items.filter(isMessage).map((event) => [event.text, event.mentions]),
        [
          [`<@&${IDS.botRole}> fix the build`, []],
          ['and this is for this machine', []],
        ],
      );
    },
  );

  it(
    "learns the bot's own role from a role that is made while it is connected, and takes its mention for a mention of nobody again once the role is deleted or is the bot's no more",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      // The bot was invited without a role of its own.
      fake.world.removeRole(IDS.botRole);
      await adapter.start();

      const again = fake.world.addRole({ name: 'bridge-bot', mentionable: false, botId: IDS.bot });
      const one = fake.owner.post(IDS.channel, `<@&${again.id}> one`);
      assert.ok(
        await handedOn(harness, nameOf(one.id)),
        'a mention of the new role was not taken for this bot',
      );
      // Discord says that the role is not the bot's any more: what a message lists of it calls nobody.
      fake.dispatch('GUILD_ROLE_UPDATE', {
        guild_id: IDS.guild,
        role: { id: again.id, name: 'bridge-bot', tags: {} },
      });
      fake.owner.post(IDS.channel, `<@&${again.id}> two`);
      await task(harness, 'three');
      // The role is the bot's again, and then it is deleted.
      fake.world.changeRole(again.id, { name: 'bridge' });
      const four = fake.owner.post(IDS.channel, `<@&${again.id}> four`);
      assert.ok(await handedOn(harness, nameOf(four.id)), 'the role was not learned from its update');
      fake.world.removeRole(again.id);
      // Discord lists no role that is gone. A message that listed it all the same calls nobody.
      fake.dispatch('MESSAGE_CREATE', { ...four, id: made(900_001), content: `<@&${again.id}> five` });
      await task(harness, 'six');

      // A line that calls the bot is handed on without the mention, and one that calls nobody as it was written.
      assert.deepEqual(textsOf(harness), [
        'one',
        `<@&${again.id}> two`,
        'three',
        'four',
        `<@&${again.id}> five`,
        'six',
      ]);
    },
  );

  it(
    "learns the roles of other bots as the server lists them when the session begins and while it is connected: a line at the top that names such a role is for somebody else, and is handed on again once the role is no bot's any more or is deleted",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      const listed = fake.world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot });
      await adapter.start();

      // The role the server listed when the session began, wherever in the line it is named.
      fake.owner.post(IDS.channel, `<@&${listed.id}> one`);
      fake.owner.post(IDS.channel, `please ask <@&${listed.id}> for one more`);
      await task(harness, 'two');
      // A role that is made for another bot while the adapter is connected.
      const later = fake.world.addRole({
        name: 'third-bot',
        mentionable: false,
        botId: IDS.otherApplication,
      });
      fake.owner.post(IDS.channel, `<@&${later.id}> three`);
      await task(harness, 'four');
      // Discord says that the first is no bot's role any more.
      fake.dispatch('GUILD_ROLE_UPDATE', {
        guild_id: IDS.guild,
        role: { id: listed.id, name: 'other-bot', tags: {} },
      });
      fake.owner.post(IDS.channel, `<@&${listed.id}> five`);
      // The second is deleted. Discord lists no role that is gone: a message that listed it all
      // the same calls nobody.
      const six = fake.owner.post(IDS.channel, `<@&${later.id}> six`);
      fake.world.removeRole(later.id);
      fake.dispatch('MESSAGE_CREATE', { ...six, id: made(900_002), content: `<@&${later.id}> seven` });
      await task(harness, 'eight');

      assert.deepEqual(textsOf(harness), [
        'two',
        'four',
        `<@&${listed.id}> five`,
        `<@&${later.id}> seven`,
        'eight',
      ]);
      assert.equal(harness.log.count(/not acted on/), 0);
    },
  );

  it(
    'hands nothing on from another server, and nothing of an event that names no server',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const sample = await task(harness, 'a message of this server');

      fake.dispatch('MESSAGE_CREATE', { ...sample, id: made(900_001), guild_id: IDS.otherApplication });
      const { guild_id: _guild, ...nowhere } = sample;
      fake.dispatch('MESSAGE_CREATE', { ...nowhere, id: made(900_002) });
      fake.dispatch('MESSAGE_DELETE', {
        id: sample.id,
        channel_id: IDS.channel,
        guild_id: IDS.otherApplication,
      });
      await delivered(fake);

      assert.equal(inbound.items.length, 1);
      assert.equal(log.count(/not acted on/), 0);
    },
  );

  it(
    'says so in the log when an event cannot be read, without anything of the event, and goes on',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const sample = await task(harness, 'a message that can be read');

      fake.dispatch('MESSAGE_CREATE', {
        ...sample,
        id: made(900_001),
        author: 'the owner',
        content: 'a marker text',
      });
      fake.dispatch('MESSAGE_CREATE', { ...sample, id: made(900_002), content: 7 });
      await task(harness, 'and one more');

      assert.deepEqual(textsOf(harness), ['a message that can be read', 'and one more']);
      assert.deepEqual(
        log.lines.filter((line) => line.message.includes('not acted on')),
        [
          {
            level: 'warn',
            message: 'discord: an event is not acted on',
            fields: { t: 'MESSAGE_CREATE', reason: 'unreadable', field: 'author' },
          },
          {
            level: 'warn',
            message: 'discord: an event is not acted on',
            fields: { t: 'MESSAGE_CREATE', reason: 'unreadable', field: 'content' },
          },
        ],
      );
      assert.equal(JSON.stringify(log.lines).includes('a marker text'), false);
      assert.equal(inbound.items.length, 2);
    },
  );

  it(
    'hands on a deletion with the author of its message when it remembers having handed that message on, and without a user when it does not',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      const earlier = fake.owner.post(IDS.channel, 'written before the adapter was there');
      await adapter.start();
      const later = await task(harness, 'written while it was there');

      fake.owner.remove(earlier);
      fake.owner.remove(later);
      await delivered(fake);

      assert.deepEqual(
        inbound.items
          .filter(isMessage)
          .map((event) => [event.ref.ts, event.subtype, event.userId, 'userId' in event]),
        [
          [later.id, undefined, IDS.owner, true],
          [earlier.id, 'message_deleted', undefined, false],
          [later.id, 'message_deleted', IDS.owner, true],
        ],
      );
    },
  );

  it(
    'remembers nothing across a restart: a deletion of a message the adapter before it handed on is handed on without a user',
    LIMIT,
    async (t) => {
      const first = await setup(t);
      const { fake } = first;
      await first.adapter.start();
      const message = await task(first, 'handed on by the first adapter');
      await first.adapter.stop();
      assert.equal(await fake.waitForNoConnections(), true);
      const handed: Inbound[] = [];
      const second = createDiscordAdapter({
        token: () => BOT_TOKEN,
        guildId: IDS.guild,
        channelId: IDS.channel,
        ownerUserId: IDS.owner,
        logger: logBook().logger,
        onInbound: async (event) => {
          handed.push(event);
        },
        restBaseUrl: fake.apiUrl,
        timing: QUICK,
      });
      t.after(() => second.stop());
      await second.start();

      fake.owner.remove(message);
      const after = fake.owner.post(IDS.channel, 'written for the second adapter');
      fake.owner.remove(after);
      await delivered(fake);
      await second.stop();

      assert.deepEqual(
        handed.filter(isMessage).map((event) => [event.ref.ts, event.subtype, event.userId]),
        [
          [message.id, 'message_deleted', undefined],
          [after.id, undefined, IDS.owner],
          [after.id, 'message_deleted', IDS.owner],
        ],
      );
      assert.equal(first.inbound.items.length, 1);
    },
  );

  it(
    'remembers who wrote the last five thousand messages, and nobody before them: the deletion of an older one names no user',
    LIMIT,
    async (t) => {
      const { fake, adapter, inbound } = await setup(t);
      await adapter.start();
      const count = MEMORY_LIMITS.authors + 1;
      const [oldest, second] = [
        fake.owner.post(IDS.channel, 'the oldest'),
        fake.owner.post(IDS.channel, 'the second'),
      ];
      for (let n = 3; n <= count; n += 1) fake.owner.post(IDS.channel, `message ${n}`);
      await delivered(fake);
      const handed = inbound.items.length;

      fake.owner.remove(oldest);
      fake.owner.remove(second);
      await delivered(fake);

      assert.equal(handed, count);
      assert.deepEqual(
        inbound.items
          .slice(handed)
          .map((event) => (isMessage(event) ? [event.ref.ts, event.subtype, event.userId] : [])),
        [
          [oldest.id, 'message_deleted', undefined],
          [second.id, 'message_deleted', IDS.owner],
        ],
      );
    },
  );

  it(
    'hands on a deletion from the machine channel and the threads below it alone, as the name of its message and nothing else of the event: whoever wrote the message, each message of several that are deleted at once on its own, and none from another channel, a thread below one, a direct message or another server',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log } = harness;
      // What stands in the server before the adapter is there: it has handed on none of it.
      const ofOwner = fake.owner.post(IDS.channel, 'a line of the owner at the top');
      const ofStranger = fake.stranger.post(IDS.channel, 'a line of a stranger at the top');
      const ofOtherBot = fake.otherBot.post(IDS.channel, 'a line of another bot at the top');
      const ofBot = fake.world.person(IDS.bot).post(IDS.channel, 'a card of this bot at the top');
      const thread = fake.owner.startThread(ofOwner, 'a task');
      const inThread = fake.owner.post(thread.id, 'a reply of the owner in the thread');
      const [one, two, three] = ['one', 'two', 'three'].map((word) =>
        fake.owner.post(IDS.channel, `line ${word} of several at the top`),
      );
      const elsewhere = fake.owner.post(IDS.otherChannel, 'a line in another channel');
      const foreign = fake.owner.startThread(
        fake.owner.post(IDS.otherChannel, 'a task of another machine'),
        'a task of another machine',
      );
      const below = fake.owner.post(foreign.id, 'a reply below another channel');
      const direct = fake.owner.dm('a line to the bot');
      assert.ok(one !== undefined && two !== undefined && three !== undefined);
      await adapter.start();
      // And what the adapter hands on itself: of these it remembers who wrote them.
      const remembered = await task(harness, 'a line of the owner the adapter handed on');
      const theirs = fake.stranger.post(IDS.channel, 'a line of a stranger the adapter handed on');
      await quiet(harness);
      const from = inbound.items.length;
      const asked = fake.requests.length;

      // In place: one message at a time, and several at once.
      for (const message of [ofOwner, ofStranger, ofOtherBot, ofBot, inThread, remembered, theirs]) {
        fake.world.deleteMessage(message.channel_id, message.id, fake.owner.user);
      }
      fake.dispatch('MESSAGE_DELETE_BULK', {
        ids: [one.id, 'no id at all', two.id],
        channel_id: IDS.channel,
        guild_id: IDS.guild,
      });
      fake.dispatch('MESSAGE_DELETE_BULK', { ids: [three.id], channel_id: thread.id, guild_id: IDS.guild });
      // Somewhere else: each names a message that stands in place, or stood there.
      fake.owner.remove(elsewhere);
      fake.owner.remove(below);
      fake.dispatch('MESSAGE_DELETE', fake.owner.remove(direct));
      fake.dispatch('MESSAGE_DELETE', { id: one.id, channel_id: IDS.channel, guild_id: ANOTHER_GUILD });
      fake.dispatch('MESSAGE_DELETE', { id: one.id, channel_id: IDS.channel });
      fake.dispatch('MESSAGE_DELETE', { id: one.id, channel_id: IDS.otherChannel, guild_id: IDS.guild });
      fake.dispatch('MESSAGE_DELETE_BULK', {
        ids: [one.id, two.id],
        channel_id: foreign.id,
        guild_id: IDS.guild,
      });
      fake.dispatch('MESSAGE_DELETE_BULK', { ids: [one.id, two.id], channel_id: IDS.channel });
      await quiet(harness);

      /** A deletion as it is handed on: where the message stood, and who wrote it where the adapter remembers that. */
      const deletion = (messageId: string, threadId?: string, userId?: string): InboundMessage => ({
        kind: 'message',
        ref: nameOf(messageId, threadId),
        surface: 'dm',
        teamId: IDS.guild,
        ...(userId === undefined ? {} : { userId }),
        text: '',
        mentions: [],
        hasFiles: false,
        ...(threadId === undefined ? {} : { threadTs: threadId }),
        subtype: 'message_deleted',
      });
      assert.deepEqual(inbound.items.slice(from), [
        deletion(ofOwner.id),
        deletion(ofStranger.id),
        deletion(ofOtherBot.id),
        deletion(ofBot.id),
        deletion(inThread.id, thread.id),
        deletion(remembered.id, undefined, IDS.owner),
        deletion(theirs.id, undefined, IDS.stranger),
        deletion(one.id),
        deletion(two.id),
        deletion(three.id, thread.id),
      ]);
      // The other channel is asked for once, to know what it is: the thread below it was listed when the session began.
      assert.deepEqual(routes(fake, asked), [ROUTES.channel]);
      // Only what cannot be read is said: the one id of the list that is none.
      assert.deepEqual(saidByTheAdapter(harness), [
        {
          level: 'warn',
          message: 'discord: an event is not acted on',
          fields: { t: 'MESSAGE_DELETE_BULK', reason: 'unreadable', field: 'ids' },
        },
      ]);
      assert.equal(log.count(/not acted on/), 1);
    },
  );

  it(
    'acknowledges a click first, and hands it on once Discord has taken the acknowledgement',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log, outcomes } = harness;
      await adapter.start();
      const asked = await task(harness);
      const shown = await adapter.chat.post(threadOf(asked.id), card(APPROVAL));
      const answer = fake.hold(ROUTES.interactionCallback);

      const click = fake.owner.click(idOf(shown), APPROVE);
      const callbacks = await fake.waitForCalls(ROUTES.interactionCallback, 1);
      await delivered(fake);
      const whileAcknowledging = inbound.items.filter(isAction).length;
      answer();
      const action = await inbound.next(isAction);

      assert.equal(whileAcknowledging, 0, 'the click was handed on before Discord took the acknowledgement');
      assert.deepEqual(action, {
        kind: 'action',
        teamId: IDS.guild,
        userId: IDS.owner,
        appId: IDS.application,
        on: shown,
        threadTs: asked.id,
        actionId: 'approve',
        value: 'ap-1',
        actionTs: click.id,
      });
      // The answer that leaves the message to be changed later, to the address that holds the token of the click.
      assert.equal(callbacks?.length, 1);
      assert.deepEqual(callbacks?.[0]?.body, { type: CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE });
      assert.equal(callbacks?.[0]?.path, `/interactions/${click.id}/${click.token}/callback`);
      assert.equal(callbacks?.[0]?.tokenKind, 'none');
      assert.equal(
        fake.world.interactions.get(click.id)?.answered?.type,
        CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE,
      );
      // The token of the click is in nothing the adapter logged, handed on or returned.
      assert.equal(everything([log.lines, inbound.items, outcomes]).includes(click.token), false);
    },
  );

  it(
    'does not hand on a click whose acknowledgement Discord did not take, says so, and goes on',
    LIMIT,
    async (t) => {
      // What the log says of each: the call, the kind of failure, the status and the code, and none of Discord's words.
      const refusals: [what: string, answer: FakeResponse, logged: string][] = [
        [
          'a click Discord no longer knows',
          answers.error(404, 10062),
          'refused with status 404 and code 10062',
        ],
        [
          'a click that was acknowledged already',
          answers.error(400, 40060),
          'refused with status 400 and code 40060',
        ],
        ['a failure of the server', answers.serverError(503), 'refused with status 503 and code 0'],
        [
          'a connection that is reset',
          answers.reset(),
          'no answer: the connection could not be made, or broke',
        ],
        [
          'a rate limit',
          answers.rateLimited({ retryAfter: 0.01, header: 0.01 }),
          'rate limited (user) for 10 ms',
        ],
      ];

      for (const [what, answer, logged] of refusals) {
        const harness = await setup(t);
        const { fake, adapter, inbound, log, outcomes } = harness;
        await adapter.start();
        const shown = await adapter.chat.post(threadOf((await task(harness)).id), card(APPROVAL));
        fake.script(ROUTES.interactionCallback, () => answer);

        const refused = fake.owner.click(idOf(shown), APPROVE);
        const line = await log.next(/a click could not be acknowledged/);
        const taken = fake.owner.click(idOf(shown), APPROVE);
        const action = await inbound.next(isAction);

        assert.equal(line?.level, 'warn', what);
        assert.equal(line?.message, LOST.unacknowledged, what);
        assert.deepEqual(
          line?.fields,
          { failure: `POST /interactions/:interaction/:token/callback: ${logged}` },
          what,
        );
        // The click that was refused was asked for once and never handed on; the next one is.
        assert.deepEqual(
          inbound.items.filter(isAction).map((event) => event.actionTs),
          [taken.id],
          what,
        );
        assert.equal(action?.actionTs, taken.id, what);
        assert.equal(fake.calls(ROUTES.interactionCallback).length, 2, what);
        const handedOut = everything([log.lines, inbound.items, outcomes]);
        assert.equal(handedOut.includes(refused.token) || handedOut.includes(taken.token), false, what);
      }
    },
  );

  it('does not hand on a click that Discord says was acknowledged too late', LIMIT, async (t) => {
    let now = 1_800_000_000_000;
    const harness = await setup(t, { fake: { now: () => now } });
    const { fake, adapter, inbound, log } = harness;
    await adapter.start();
    const shown = await adapter.chat.post(threadOf((await task(harness)).id), card(APPROVAL));
    const answer = fake.hold(ROUTES.interactionCallback);

    const click = fake.owner.click(idOf(shown), APPROVE);
    await fake.waitForCalls(ROUTES.interactionCallback, 1);
    // The acknowledgement reaches Discord a moment after the three seconds it gives a click.
    now += fake.world.interactionDeadlineMs + 1;
    answer();
    const line = await log.next(/a click could not be acknowledged/);

    assert.match(String(line?.fields?.failure), /code 10062/);
    assert.equal(inbound.items.filter(isAction).length, 0);
    assert.deepEqual(
      fake.world.interactions.get(click.id)?.refused.map((refusal) => refusal.code),
      [10062],
    );
  });

  it('neither acknowledges nor hands on a click the conversion gives no action for', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, adapter, inbound, log } = harness;
    const bot = fake.world.person(IDS.bot);
    let forAnother = false;
    fake.onDispatch((dispatch) =>
      forAnother && dispatch.t === 'INTERACTION_CREATE'
        ? { t: dispatch.t, d: { ...(dispatch.d as Json), application_id: IDS.otherApplication } }
        : undefined,
    );
    await adapter.start();
    const shown = await adapter.chat.post(TOP, card(APPROVAL));
    const foreign = bot.post(IDS.channel, 'a button the bridge did not write', {
      body: { components: [buttonRow('no-separator')] },
    });
    const menu = bot.post(IDS.channel, 'a menu', {
      body: {
        components: [
          {
            type: 1,
            components: [{ type: 3, custom_id: 'pick|one', options: [{ label: 'a', value: 'a' }] }],
          },
        ],
      },
    });
    const away = bot.post(IDS.otherChannel, 'a button in another channel', {
      body: { components: [buttonRow(APPROVE)] },
    });

    fake.owner.click(foreign, 'no-separator');
    fake.owner.select(menu, 'pick|one', ['a']);
    fake.owner.click(away, APPROVE);
    forAnother = true;
    fake.owner.click(idOf(shown), APPROVE);
    forAnother = false;
    assert.ok(await fake.waitForCalls(ROUTES.channel, 2), 'the other channel was not looked up');
    await delivered(fake);
    await fake.barrier();
    const before = fake.calls(ROUTES.interactionCallback).length;
    // The same button, delivered to this application: this one is acknowledged and handed on.
    const taken = fake.owner.click(idOf(shown), APPROVE);
    const action = await inbound.next(isAction);

    assert.equal(before, 0, 'a click that comes to nothing was acknowledged');
    assert.deepEqual(
      inbound.items.filter(isAction).map((event) => event.actionTs),
      [taken.id],
    );
    assert.equal(action?.actionTs, taken.id);
    assert.equal(fake.calls(ROUTES.interactionCallback).length, 1);
    assert.deepEqual(
      log.lines.filter((line) => line.message.includes('not acted on')).map((line) => line.fields),
      [
        { t: 'INTERACTION_CREATE', reason: 'unknown_button' },
        { t: 'INTERACTION_CREATE', reason: 'other_application' },
      ],
    );
  });

  it(
    'looks up the thread of a click it does not know, then acknowledges it and hands it on',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      let hidden: string | undefined;
      // Nothing tells the adapter of the thread, and nothing of the message in it that has the button.
      fake.onDispatch((dispatch) => {
        if (dispatch.t.startsWith('THREAD_')) return null;
        return dispatch.t === 'MESSAGE_CREATE' && (dispatch.d as Json).channel_id === hidden
          ? null
          : undefined;
      });
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      hidden = thread.id;
      const shown = fake.world.person(IDS.bot).post(thread.id, 'Approval needed', {
        body: { components: [buttonRow(APPROVE)] },
      });
      const asked = fake.requests.length;

      const click = fake.owner.click(shown, APPROVE);
      const action = await inbound.next(isAction);

      assert.deepEqual(action, {
        kind: 'action',
        teamId: IDS.guild,
        userId: IDS.owner,
        appId: IDS.application,
        on: nameOf(shown.id, thread.id),
        threadTs: thread.id,
        actionId: 'approve',
        value: 'ap-1',
        actionTs: click.id,
      });
      assert.deepEqual(routes(fake, asked), [ROUTES.channel, ROUTES.interactionCallback]);
    },
  );

  it(
    'logs what the core throws or rejects with by its class alone, and hands on the next event',
    LIMIT,
    async (t) => {
      // What the core fails with, and the one word the log has for it.
      const failing: [what: string, onInbound: (event: Inbound) => Promise<void>, logged: string][] = [
        [
          'a rejection',
          async () => {
            throw new Error('the state file is not writable');
          },
          'Error',
        ],
        [
          'something thrown at once',
          () => {
            throw new TypeError('the state file is not writable');
          },
          'TypeError',
        ],
        [
          'an error that chose a name of its own',
          async () => {
            throw Object.assign(new Error('nothing to see'), { name: 'the state file is not writable' });
          },
          'Error',
        ],
        ['what is no error at all', () => Promise.reject('the state file is not writable'), 'string'],
      ];

      for (const [what, fail, logged] of failing) {
        const handed: Inbound[] = [];
        const harness = await setup(t, {
          adapter: {
            onInbound: (event) => {
              handed.push(event);
              return handed.length === 1 || isAction(event) ? fail(event) : Promise.resolve();
            },
          },
        });
        const { fake, adapter, log } = harness;
        await adapter.start();

        const lost = fake.owner.post(IDS.channel, 'remember me');
        const line = await log.next(/a message was not processed/);
        const kept = fake.owner.post(IDS.channel, 'and me');
        await delivered(fake);
        const shown = await adapter.chat.post(TOP, card(APPROVAL));
        fake.owner.click(idOf(shown), APPROVE);
        const click = await log.next(/a click was not processed/);

        assert.deepEqual(
          [line, click],
          [
            { level: 'error', message: LOST.message, fields: { error: logged } },
            { level: 'error', message: LOST.click, fields: { error: logged } },
          ],
          what,
        );
        assert.equal(JSON.stringify(log.lines).includes('not writable'), false, what);
        assert.deepEqual(
          handed
            .filter(isMessage)
            .map((event) => event.ref.ts)
            .slice(0, 2),
          [lost.id, kept.id],
          what,
        );
        assert.equal(handed.filter(isAction).length, 1, what);
      }
    },
  );

  it(
    'says nothing of what waited beyond a hundred for a channel that turns out to hang elsewhere',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const answer = fake.hold(ROUTES.channel);

      for (let n = 1; n <= WAITING_PER_LOOKUP + 3; n += 1) {
        fake.owner.post(IDS.otherChannel, `for another machine ${n}`);
      }
      await delivered(fake);
      answer();
      await task(harness, 'for this machine');
      await fake.barrier();

      // Nothing of this machine was dropped, so there is nothing a person would have to write again.
      assert.deepEqual(textsOf(harness), ['for this machine']);
      assert.equal(inbound.items.length, 1);
      assert.equal(log.count(/more events waited|could not be looked up/), 0);
      assert.equal(fake.calls(ROUTES.channel).length, 2);
    },
  );

  it(
    'looks a thread up again that it has forgotten, and hands on what is written there after that one question',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const threads: string[] = [];
      for (let n = 1; n <= MEMORY_LIMITS.threads + 1; n += 1) {
        threads.push(fake.owner.startThread(fake.owner.post(IDS.channel, `task ${n}`), `task ${n}`).id);
      }
      await delivered(fake);
      const handed = textsOf(harness).length;
      const from = fake.requests.length;
      const [oldest = '', second = ''] = threads;

      // The thread it learned last and the second are known; the first one went when the last came.
      fake.owner.post(threads.at(-1) ?? '', 'in the newest');
      fake.owner.post(second, 'in the second');
      const forgotten = fake.owner.post(oldest, 'in the oldest');
      assert.ok(await handedOn(harness, nameOf(forgotten.id, oldest)), 'the message was not handed on');
      await fake.barrier();

      assert.deepEqual(textsOf(harness).slice(handed), ['in the newest', 'in the second', 'in the oldest']);
      assert.deepEqual(paths(fake, from), [`GET /channels/${oldest}`]);
    },
  );

  it(
    'holds two thousand channels elsewhere, and asks again what the one is that it learned the longest ago',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      // Threads below another channel that hang on no message and leave no notice: the gateway says what each is.
      const threads: string[] = [];
      for (let n = 1; n <= MEMORY_LIMITS.elsewhere + 1; n += 1) {
        const thread = fake.owner.startThreadWithoutMessage(IDS.otherChannel, `task ${n}`, { private: true });
        threads.push(thread.id);
      }
      await delivered(fake);
      const from = fake.requests.length;
      const [oldest = '', second = ''] = threads;

      fake.owner.post(threads.at(-1) ?? '', 'in the newest');
      fake.owner.post(second, 'in the second');
      fake.owner.post(oldest, 'in the oldest');
      assert.ok(await fake.waitForCalls(ROUTES.channel, 2), 'the adapter did not ask what the channel is');
      await task(harness, 'for this machine');
      await fake.barrier();

      // Nothing of them is handed on, and only the one that was forgotten is asked for.
      assert.deepEqual(textsOf(harness), ['for this machine']);
      assert.equal(inbound.items.length, 1);
      assert.deepEqual(paths(fake, from), [`GET /channels/${oldest}`]);
    },
  );
});

// ----------------------------------------------------------------------------- outbound

/** The routes of the stand-in the calls of the adapter are made of. */
const START_THREAD = ROUTES.startThreadFromMessage;
const LOOK_UP = ROUTES.channel;
const POST = ROUTES.createMessage;
const EDIT = ROUTES.editMessage;
const OPEN_AGAIN = ROUTES.modifyChannel;
const REACT = ROUTES.createReaction;

/** A thread as Discord shows it, with what a test says of where it hangs. */
function threadJson(id: string, fields: Json = {}): Json {
  return { id, type: CHANNEL_TYPE.PUBLIC_THREAD, guild_id: IDS.guild, name: 'a task', ...fields };
}

describe('Discord adapter: outbound', () => {
  it(
    'posts Markdown at the top of the machine channel as one request, with the body the conversion built',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const text = [
        '**done** in `src/a.ts`',
        '```ts',
        'const ok = 1 < 2 && true;',
        '```',
        `한글 & <@${IDS.stranger}>`,
      ].join('\n');

      const ref = await adapter.chat.post(TOP, markdown(text));

      const [request] = fake.requests;
      const [posted] = botPosts(fake);
      assert.deepEqual(paths(fake), [`POST /channels/${IDS.channel}/messages`]);
      assert.deepEqual(request?.body, { content: text, ...NOBODY });
      assert.deepEqual([request?.authScheme, request?.tokenKind], ['Bot', 'bot']);
      assert.deepEqual(ref, nameOf(posted?.id ?? ''));
      assert.equal(posted?.content, text);
      // Nothing in the text notified anybody.
      assert.deepEqual([posted?.mentions, posted?.mentionEveryone], [[], false]);
    },
  );

  it(
    'posts into a thread it has learned as one request, and names the message below the machine channel',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness), 'a task');
      await delivered(fake);
      const asked = fake.requests.length;

      const ref = await adapter.chat.post(threadOf(thread.id), markdown('on it'));

      const posted = botPosts(fake).at(-1);
      assert.deepEqual(paths(fake, asked), [`POST /channels/${thread.id}/messages`]);
      assert.deepEqual(bodyOf(fake, POST, asked), { content: 'on it', ...NOBODY });
      assert.deepEqual(ref, nameOf(posted?.id ?? '', thread.id));
      assert.equal(posted?.channelId, thread.id);
    },
  );

  it(
    'starts the thread of a message before the first post into it: named by the first line of that message, hidden after the longest time',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness, 'fix the build\nand then the tests');
      const from = fake.requests.length;

      const first = await adapter.chat.post(threadOf(asked.id), markdown('on it'));
      const second = await adapter.chat.post(threadOf(asked.id), markdown('done'));

      // Two requests for the first post, one for every post after it.
      assert.deepEqual(paths(fake, from), [
        `POST /channels/${IDS.channel}/messages/${asked.id}/threads`,
        `POST /channels/${asked.id}/messages`,
        `POST /channels/${asked.id}/messages`,
      ]);
      assert.deepEqual(bodyOf(fake, START_THREAD, from), {
        name: 'fix the build',
        auto_archive_duration: 10_080,
      });
      const thread = fake.world.channels.get(asked.id);
      assert.deepEqual(
        [thread?.name, thread?.parentId, thread?.ownerId, thread?.autoArchiveMinutes],
        ['fix the build', IDS.channel, IDS.bot, 10_080],
      );
      assert.equal(fake.world.threads().length, 1);
      assert.deepEqual(
        [first, second].map((ref) => [ref.channel, ref.ts.split(':')[0], messageOf(fake, idOf(ref)).content]),
        [
          [IDS.channel, asked.id, 'on it'],
          [IDS.channel, asked.id, 'done'],
        ],
      );
    },
  );

  it(
    'names a thread by the first line it handed on, cut to what Discord takes, and by the word for a task when it handed none on',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      const earlier = fake.owner.post(IDS.channel, 'written before the adapter was there');
      await adapter.start();
      const long = await task(harness, `${'x'.repeat(150)}\nsecond line`);
      const edited = await task(harness, 'fix the build');
      fake.owner.edit(edited, 'fix the tests\nplease');
      const blank = await task(harness, ' \nfix the build');
      const own = await adapter.chat.post(TOP, markdown('the bridge is up'));
      assert.ok(await inbound.next((event) => isMessage(event) && event.ref.ts === own.ts));
      await delivered(fake);

      for (const id of [long.id, edited.id, blank.id, own.ts, earlier.id]) {
        await adapter.chat.post(threadOf(id), markdown('on it'));
      }

      assert.equal(UNNAMED_THREAD, '작업');
      assert.deepEqual(
        [long.id, edited.id, blank.id, own.ts, earlier.id].map((id) => fake.world.channels.get(id)?.name),
        [`${'x'.repeat(99)}…`, 'fix the tests', '작업', '작업', '작업'],
      );
    },
  );

  it(
    'finds a thread that was started before when Discord says so: three requests in a fixed order, then one',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness);
      fake.owner.startThread(asked, 'the owner started it');
      const from = fake.requests.length;

      const first = await adapter.chat.post(threadOf(asked.id), markdown('on it'));
      const after = fake.requests.length;
      await adapter.chat.upload(threadOf(asked.id), { name: 'answer.md', content: 'the answer' });

      assert.deepEqual(routes(fake, from).slice(0, after - from), [START_THREAD, LOOK_UP, POST]);
      assert.deepEqual(
        fake.requests.slice(from, after).map((request) => request.responded),
        [400, 200, 200],
      );
      assert.deepEqual(routes(fake, after), [POST]);
      assert.equal(first.ts.split(':')[0], asked.id);
      // The thread is the one the owner started: nothing was started a second time.
      assert.deepEqual(
        fake.world.threads().map((thread) => [thread.id, thread.name]),
        [[asked.id, 'the owner started it']],
      );
    },
  );

  /** The refusal of a form whose first error stands at `place`, as Discord writes one. */
  const formRefused = (...place: string[]): FakeResponse => {
    let errors: Json = {
      _errors: [{ code: 'BASE_TYPE_BAD_LENGTH', message: 'Must be between 1 and 100 in length.' }],
    };
    for (const key of [...place].reverse()) errors = { [key]: errors };
    return answers.json(400, { code: 50_035, message: 'Invalid Form Body', errors });
  };

  /** The names the adapter asked a thread to be started under, from the `from`th request on. */
  const namesAsked = (fake: FakeDiscord, from: number): unknown[] =>
    fake.requests
      .slice(from)
      .filter((request) => request.route === START_THREAD)
      .map((request) => (request.body as Json).name);

  it(
    'starts the thread once more under the word for a task when Discord refuses its name: four requests at the most, in a fixed order',
    LIMIT,
    async (t) => {
      const twice = [START_THREAD, START_THREAD, POST];
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord, thread: string) => void,
        asked: string[],
        called: string,
      ][] = [
        [
          'the name is longer than Discord counts as a name',
          (fake) => {
            fake.world.limits.threadName = 5;
          },
          twice,
          UNNAMED_THREAD,
        ],
        [
          'automatic moderation blocks the name',
          (fake) => {
            fake.world.blockedTitleWords = ['build'];
          },
          twice,
          UNNAMED_THREAD,
        ],
        [
          'the form is refused below the name',
          (fake) => fake.script(START_THREAD, () => formRefused('name', '0')),
          twice,
          UNNAMED_THREAD,
        ],
        [
          'the name is refused, and the thread is there when it is started once more',
          (fake, thread) =>
            fake.script(START_THREAD, () => {
              fake.owner.startThread(thread, 'the owner started it');
              return formRefused('name');
            }),
          [START_THREAD, START_THREAD, LOOK_UP, POST],
          'the owner started it',
        ],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [what, arrange, asked, called] of rows) {
        for (const operation of ['post', 'upload'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = (await task(harness, 'fix the build\nand then the tests')).id;
          arrange(fake, thread);
          const from = fake.requests.length;

          await sendInto(adapter, operation, thread);
          const after = fake.requests.length;
          await sendInto(adapter, operation, thread);

          seen.push([
            what,
            operation,
            routes(fake, from).slice(0, after - from),
            namesAsked(fake, from),
            routes(fake, after),
            fake.world.threads().map((started) => [started.id, started.name]),
            postsIn(fake, thread),
          ]);
          // The first line is offered once, the word for a task once, and the thread is learned by then.
          expected.push([
            what,
            operation,
            asked,
            ['fix the build', UNNAMED_THREAD],
            [POST],
            [[thread, called]],
            2,
          ]);
          assert.deepEqual(fake.pendingScripts(), [], what);
        }
      }

      assert.equal(UNNAMED_THREAD, '작업');
      assert.deepEqual(seen, expected);
    },
  );

  it(
    'starts no thread a second time when the refusal is not about its name, when the name was the word for a task already, or when that word is refused as well',
    LIMIT,
    async (t) => {
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord) => void,
        code: ChatErrorCode,
        names: string[],
      ][] = [
        [
          'the form is refused for another field',
          (fake) => fake.script(START_THREAD, () => formRefused('auto_archive_duration')),
          'rejected',
          ['fix the build'],
        ],
        [
          'the form is refused for a field whose name begins as the name does',
          (fake) => fake.script(START_THREAD, () => formRefused('name_localizations')),
          'rejected',
          ['fix the build'],
        ],
        [
          'the form is refused as a whole',
          (fake) => fake.script(START_THREAD, () => formRefused()),
          'rejected',
          ['fix the build'],
        ],
        [
          'the form is refused without a word about its fields',
          (fake) => fake.script(START_THREAD, () => answers.error(400, 50_035)),
          'rejected',
          ['fix the build'],
        ],
        [
          'automatic moderation blocks a message, and no title',
          (fake) => fake.script(START_THREAD, () => answers.error(400, 200_000)),
          'rejected',
          ['fix the build'],
        ],
        [
          'the name is refused, and the word for a task is refused as well',
          (fake) => {
            fake.script(START_THREAD, () => formRefused('name'));
            fake.script(START_THREAD, () => answers.error(400, 200_001));
          },
          'rejected',
          ['fix the build', UNNAMED_THREAD],
        ],
        [
          'the name is refused, and the second start fails on the side of Discord',
          (fake) => {
            fake.script(START_THREAD, () => answers.error(400, 200_001));
            fake.script(START_THREAD, () => answers.serverError(503));
          },
          'unavailable',
          ['fix the build', UNNAMED_THREAD],
        ],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [what, arrange, code, names] of rows) {
        for (const operation of ['post', 'upload'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = (await task(harness, 'fix the build')).id;
          arrange(fake);
          const from = fake.requests.length;

          const error = await chatFailure(sendInto(adapter, operation, thread));
          await fake.barrier();

          seen.push([what, operation, error.code, routes(fake, from), namesAsked(fake, from)]);
          expected.push([what, operation, code, names.map(() => START_THREAD), names]);
          assert.deepEqual(fake.pendingScripts(), [], what);
          assert.deepEqual([fake.world.threads().length, botPosts(fake).length], [0, 0], what);
        }
      }
      assert.deepEqual(seen, expected);

      // A message the adapter remembers no line of is offered under the word for a task at once:
      // there is no other name to start its thread under.
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter } = harness;
      const earlier = fake.owner.post(IDS.channel, 'written before the adapter was there');
      await adapter.start();
      for (const refusal of [() => answers.error(400, 200_001), () => formRefused('name')]) {
        fake.script(START_THREAD, refusal);
        const from = fake.requests.length;
        const error = await chatFailure(adapter.chat.post(threadOf(earlier.id), markdown('on it')));
        await fake.barrier();
        assert.deepEqual(
          [error.code, routes(fake, from), namesAsked(fake, from)],
          ['rejected', [START_THREAD], [UNNAMED_THREAD]],
        );
      }
    },
  );

  it(
    'can be made again after the name of its thread was refused and it failed half-way: the thread is started once and the message is posted once',
    LIMIT,
    async (t) => {
      const halfWay: [
        what: string,
        arrange: (fake: FakeDiscord) => void,
        first: string[],
        again: string[],
      ][] = [
        [
          'the thread was started under the word for a task and the answer was lost',
          (fake) => {
            fake.script(START_THREAD, (_request, next) => next());
            fake.script(
              START_THREAD,
              answerLost(() => answers.reset()),
            );
          },
          [START_THREAD, START_THREAD],
          // The stand-in says that the thread is there before it looks at the name.
          [START_THREAD, LOOK_UP, POST],
        ],
        [
          'the same, and Discord refuses the name again before it says that the thread is there',
          (fake) => {
            fake.script(START_THREAD, (_request, next) => next());
            fake.script(
              START_THREAD,
              answerLost(() => answers.reset()),
            );
            fake.script(START_THREAD, () => answers.error(400, 200_001));
          },
          [START_THREAD, START_THREAD],
          [START_THREAD, START_THREAD, LOOK_UP, POST],
        ],
        [
          'the thread was started under the word for a task and the post failed',
          (fake) => fake.script(POST, () => answers.serverError(503)),
          [START_THREAD, START_THREAD, POST],
          [POST],
        ],
      ];

      for (const [what, arrange, first, again] of halfWay) {
        for (const operation of ['post', 'upload'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = (await task(harness, 'fix the build')).id;
          fake.world.blockedTitleWords = ['build'];
          arrange(fake);
          const from = fake.requests.length;

          const failed = await chatFailure(sendInto(adapter, operation, thread));
          const between = fake.requests.length;
          await sendInto(adapter, operation, thread);

          assert.equal(failed.code, 'unavailable', what);
          assert.deepEqual(routes(fake, from).slice(0, between - from), first, `${what}, ${operation}`);
          assert.deepEqual(routes(fake, between), again, `${what}, ${operation}`);
          assert.deepEqual(
            fake.world.threads().map((started) => [started.id, started.name]),
            [[thread, UNNAMED_THREAD]],
            what,
          );
          assert.equal(postsIn(fake, thread), 1, what);
          assert.deepEqual(fake.pendingScripts(), [], what);
        }
      }
    },
  );

  it(
    'gives a post and a file up without sending them when their thread cannot be reached',
    LIMIT,
    async (t) => {
      const refused = (status: number, code: number) => () => answers.error(status, code);
      const started = (fields: (thread: string) => Json) => (fake: FakeDiscord, thread: string) => {
        fake.script(START_THREAD, () => answers.json(201, fields(thread)));
      };
      /** Discord says that a thread was started before, and answers the lookup that follows with this. */
      const found = (answer: (thread: string) => FakeResponse) => (fake: FakeDiscord, thread: string) => {
        fake.script(START_THREAD, refused(400, 160_004));
        fake.script(LOOK_UP, () => answer(thread));
      };
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord, thread: string) => void,
        code: ChatErrorCode,
        asked: string[],
      ][] = [
        ['the message was deleted', (fake, thread) => void fake.owner.remove(thread), 'gone', [START_THREAD]],
        [
          'the bot may not start threads',
          (fake) => fake.script(START_THREAD, refused(403, 50_013)),
          'unauthorized',
          [START_THREAD],
        ],
        [
          'the server holds as many threads as it may',
          (fake) => fake.script(START_THREAD, refused(400, 160_006)),
          'rejected',
          [START_THREAD],
        ],
        [
          'the start fails on the side of Discord',
          (fake) => fake.script(START_THREAD, () => answers.serverError(500)),
          'unavailable',
          [START_THREAD],
        ],
        [
          'the start is rate limited',
          (fake) => fake.script(START_THREAD, () => answers.rateLimited({ retryAfter: 2, header: 2 })),
          'rate_limited',
          [START_THREAD],
        ],
        [
          'the start answers with a thread below another channel',
          started((thread) => threadJson(thread, { parent_id: IDS.otherChannel })),
          'gone',
          [START_THREAD],
        ],
        [
          'the start answers with a thread that hangs nowhere',
          started((thread) => threadJson(thread)),
          'unavailable',
          [START_THREAD],
        ],
        [
          'the start answers about another channel',
          started(() => threadJson(NOWHERE, { parent_id: IDS.channel })),
          'unavailable',
          [START_THREAD],
        ],
        [
          'the thread that was started hangs below another channel',
          found((thread) => answers.json(200, threadJson(thread, { parent_id: IDS.otherChannel }))),
          'gone',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the channel of that id is no thread',
          found((thread) =>
            answers.json(200, { id: thread, type: CHANNEL_TYPE.GUILD_TEXT, guild_id: IDS.guild }),
          ),
          'gone',
          [START_THREAD, LOOK_UP],
        ],
        [
          // The stand-in plays this itself: a message keeps the mark of its thread when the thread is deleted.
          'the thread was started and deleted since',
          (fake, thread) => {
            fake.owner.startThread(thread, 'a task');
            fake.owner.deleteThread(thread);
          },
          'gone',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the bot may not see the thread',
          found(() => answers.error(403, 50_001)),
          'unauthorized',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the lookup fails on the side of Discord',
          found(() => answers.serverError(503)),
          'unavailable',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the lookup is rate limited',
          found(() => answers.rateLimited({ retryAfter: 2, header: 2 })),
          'rate_limited',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the lookup answers with a thread that hangs nowhere',
          found((thread) => answers.json(200, threadJson(thread))),
          'unavailable',
          [START_THREAD, LOOK_UP],
        ],
        [
          'the lookup answers about another channel',
          found(() => answers.json(200, threadJson(NOWHERE, { parent_id: IDS.channel }))),
          'unavailable',
          [START_THREAD, LOOK_UP],
        ],
      ];
      const seen: [string, string, ChatErrorCode, string[], number | undefined][] = [];
      const expected: typeof seen = [];

      for (const [what, arrange, code, asked] of rows) {
        for (const operation of ['post', 'upload'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = (await task(harness)).id;
          arrange(fake, thread);
          const from = fake.requests.length;
          const call =
            operation === 'post'
              ? adapter.chat.post(threadOf(thread), markdown('on it'))
              : adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' });
          const error = await chatFailure(call);
          await fake.barrier();
          seen.push([what, operation, error.code, routes(fake, from), error.retryAfterMs]);
          expected.push([what, operation, code, asked, code === 'rate_limited' ? 2000 : undefined]);
          assert.deepEqual(fake.pendingScripts(), [], what);
          assert.equal(botPosts(fake).length, 0, what);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  it(
    'remembers a channel that Discord says hangs elsewhere, and sends nothing for it again',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter } = harness;
      await adapter.start();
      const thread = (await task(harness)).id;
      fake.script(START_THREAD, () => answers.error(400, 160_004));
      fake.script(LOOK_UP, () => answers.json(200, threadJson(thread, { parent_id: IDS.otherChannel })));
      await chatFailure(adapter.chat.post(threadOf(thread), markdown('on it')));
      const from = fake.requests.length;

      const errors = [
        await chatFailure(adapter.chat.post(threadOf(thread), markdown('on it'))),
        await chatFailure(
          adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' }),
        ),
        await chatFailure(adapter.chat.update(nameOf(made(1), thread), markdown('on it'))),
        await chatFailure(adapter.chat.react(nameOf(made(1), thread), 'eyes')),
      ];
      await fake.barrier();

      assert.deepEqual(
        errors.map((error) => [error.code, error.message]),
        errors.map(() => ['gone', 'the thread is not below the machine channel']),
      );
      assert.deepEqual(paths(fake, from), []);
    },
  );

  it(
    'can be made again after it failed half-way: the thread is started once and the message is posted once',
    LIMIT,
    async (t) => {
      const halfWay: [
        what: string,
        arrange: (fake: FakeDiscord) => void,
        first: string[],
        again: string[],
      ][] = [
        [
          'the thread was started and the post failed',
          (fake) => fake.script(POST, () => answers.serverError(503)),
          [START_THREAD, POST],
          [POST],
        ],
        [
          'the thread was started and the answer was lost',
          (fake) =>
            fake.script(START_THREAD, async (_request, next) => {
              await next();
              return answers.reset();
            }),
          [START_THREAD],
          [START_THREAD, LOOK_UP, POST],
        ],
        [
          'the thread was found and the post failed',
          (fake) => {
            fake.script(START_THREAD, async (_request, next) => {
              await next();
              return answers.error(400, 160_004);
            });
            fake.script(POST, () => answers.rateLimited({ retryAfter: 0.01, header: 0.01 }));
          },
          [START_THREAD, LOOK_UP, POST],
          [POST],
        ],
      ];

      for (const [what, arrange, first, again] of halfWay) {
        for (const operation of ['post', 'upload'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = (await task(harness)).id;
          arrange(fake);
          const call = (): Promise<unknown> =>
            operation === 'post'
              ? adapter.chat.post(threadOf(thread), markdown('on it'))
              : adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' });
          const from = fake.requests.length;

          const failed = await chatFailure(call());
          const between = fake.requests.length;
          await call();

          assert.ok(
            failed.code === 'unavailable' || failed.code === 'rate_limited',
            `${what}: ${failed.code}`,
          );
          assert.deepEqual(routes(fake, from).slice(0, between - from), first, `${what}, ${operation}`);
          assert.deepEqual(routes(fake, between), again, `${what}, ${operation}`);
          assert.equal(fake.world.threads().length, 1, what);
          assert.equal(botPosts(fake).length, 1, what);
        }
      }
    },
  );

  it(
    'looks a thread up that it has not learned before it sends an edit or a reaction there, once: the thread is learned, and the call goes on',
    LIMIT,
    async (t) => {
      for (const first of ['update', 'react'] as const) {
        const harness = await setup(t, { threadsUnsaid: true });
        const { fake, adapter } = harness;
        await adapter.start();
        const asked = await task(harness);
        // The owner starts the thread and the bot's card stands in it, and nothing told the adapter of either.
        const thread = fake.owner.startThread(asked, 'a task');
        fake.onDispatch((dispatch) => (dispatch.t === 'MESSAGE_CREATE' ? null : undefined));
        const shown = fake.world.person(IDS.bot).post(thread.id, 'Approval needed');
        const edit = (): Promise<void> =>
          adapter.chat.update(nameOf(shown.id, thread.id), markdown('Approved.'));
        const react = (): Promise<void> => adapter.chat.react(nameOf(shown.id, thread.id), 'eyes');
        const from = fake.requests.length;

        await (first === 'update' ? edit() : react());
        const afterTheFirst = fake.requests.length;
        // The thread is learned: neither the other call nor a post asks for it again.
        await (first === 'update' ? react() : edit());
        await adapter.chat.post(threadOf(thread.id), markdown('on it'));

        assert.deepEqual(
          paths(fake, from).slice(0, afterTheFirst - from),
          [
            `GET /channels/${thread.id}`,
            first === 'update'
              ? `PATCH /channels/${thread.id}/messages/${shown.id}`
              : `PUT /channels/${thread.id}/messages/${shown.id}/reactions/${encodeURIComponent(EYES)}/@me`,
          ],
          first,
        );
        assert.deepEqual(routes(fake, afterTheFirst), [first === 'update' ? REACT : EDIT, POST], first);
        assert.equal(messageOf(fake, shown.id).content, 'Approved.', first);
        assert.deepEqual([...messageOf(fake, shown.id).reactions.keys()], [EYES], first);
      }
    },
  );

  it(
    'gives an edit and a reaction up without sending them when the lookup of their thread says that it is none of this machine, or fails',
    LIMIT,
    async (t) => {
      const rows: [
        what: string,
        answer: (thread: string) => FakeResponse,
        code: ChatErrorCode,
        again: string[],
      ][] = [
        // What Discord says the channel is: it is learned, and nothing is asked for it again.
        [
          'the channel hangs below another channel',
          (thread) => answers.json(200, threadJson(thread, { parent_id: IDS.otherChannel })),
          'gone',
          [],
        ],
        [
          'the channel of that id is no thread',
          (thread) => answers.json(200, { id: thread, type: CHANNEL_TYPE.GUILD_TEXT, guild_id: IDS.guild }),
          'gone',
          [],
        ],
        // The lookup fails: nothing is learned, and the same call asks again.
        ['Discord knows no such channel', () => answers.error(404, 10_003), 'gone', [LOOK_UP]],
        ['the bot may not see the thread', () => answers.error(403, 50_001), 'unauthorized', [LOOK_UP]],
        ['the lookup fails on the side of Discord', () => answers.serverError(503), 'unavailable', [LOOK_UP]],
        [
          'the lookup is rate limited',
          () => answers.rateLimited({ retryAfter: 2, header: 2 }),
          'rate_limited',
          [LOOK_UP],
        ],
        ['the connection of the lookup is reset', () => answers.reset(), 'unavailable', [LOOK_UP]],
        [
          'the lookup answers with a thread that hangs nowhere',
          (thread) => answers.json(200, threadJson(thread)),
          'unavailable',
          [LOOK_UP],
        ],
        [
          'the lookup answers about another channel',
          () => answers.json(200, threadJson(NOWHERE, { parent_id: IDS.channel })),
          'unavailable',
          [LOOK_UP],
        ],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [what, answer, code, again] of rows) {
        for (const operation of ['update', 'react'] as const) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter } = harness;
          await adapter.start();
          const thread = fake.owner.startThread(await task(harness), 'a task').id;
          const call = (): Promise<void> =>
            operation === 'update'
              ? adapter.chat.update(nameOf(made(900_001), thread), markdown('Approved.'))
              : adapter.chat.react(nameOf(made(900_001), thread), 'eyes');
          fake.script(LOOK_UP, () => answer(thread));
          const from = fake.requests.length;

          const error = await chatFailure(call());
          await fake.barrier();
          const between = fake.requests.length;
          // The stand-in answers the second lookup itself: the thread is there, and the call reaches Discord.
          await settled(call());
          await fake.barrier();

          seen.push([
            what,
            operation,
            error.code,
            error.retryAfterMs,
            routes(fake, from).slice(0, between - from),
            routes(fake, between).slice(0, again.length),
            routes(fake, between).length,
          ]);
          expected.push([
            what,
            operation,
            code,
            code === 'rate_limited' ? 2000 : undefined,
            [LOOK_UP],
            again,
            // Asked again, the thread is found and the edit or the reaction is sent; learned as elsewhere, nothing is.
            again.length === 0 ? 0 : 2,
          ]);
          assert.deepEqual(fake.pendingScripts(), [], what);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  it(
    'forgets a thread that was deleted: an edit or a reaction for it asks what the channel is, and is given up as gone',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness), 'a task');
      const reply = fake.owner.post(thread.id, 'and one more thing');
      await delivered(fake);
      await adapter.chat.react(nameOf(reply.id, thread.id), 'eyes');
      const from = fake.requests.length;

      fake.owner.deleteThread(thread);
      await delivered(fake);
      const edit = await chatFailure(adapter.chat.update(nameOf(reply.id, thread.id), markdown('x')));
      const reaction = await chatFailure(adapter.chat.react(nameOf(reply.id, thread.id), 'eyes'));
      await fake.barrier();

      // Discord knows no such channel any more: nothing is learned from that, and nothing is sent into it.
      assert.deepEqual([edit.code, reaction.code], ['gone', 'gone']);
      assert.deepEqual(paths(fake, from), [`GET /channels/${thread.id}`, `GET /channels/${thread.id}`]);
    },
  );

  it(
    'holds two thousand threads, and looks the one up again that it learned the longest ago before it sends an edit there',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const count = MEMORY_LIMITS.threads + 1;
      const threads: string[] = [];
      for (let n = 1; n <= count; n += 1) {
        threads.push(fake.owner.startThread(fake.owner.post(IDS.channel, `task ${n}`), `task ${n}`).id);
      }
      await delivered(fake);
      const from = fake.requests.length;

      const oldest = await chatFailure(adapter.chat.update(nameOf(made(1), threads[0] ?? ''), markdown('x')));
      const second = await chatFailure(adapter.chat.update(nameOf(made(1), threads[1] ?? ''), markdown('x')));
      const newest = await chatFailure(
        adapter.chat.update(nameOf(made(1), threads.at(-1) ?? ''), markdown('x')),
      );

      // Discord knows no such message in any of them. The first thread is forgotten, and is looked
      // up and learned again; that pushes the second one out, which is looked up in its turn. The
      // one that was learned last is known all along.
      assert.deepEqual([oldest.code, second.code, newest.code], ['gone', 'gone', 'gone']);
      assert.deepEqual(routes(fake, from), [LOOK_UP, EDIT, LOOK_UP, EDIT, EDIT]);
      assert.deepEqual(
        paths(fake, from).filter((path) => path.startsWith('GET ')),
        [`GET /channels/${threads[0]}`, `GET /channels/${threads[1]}`],
      );
    },
  );

  it(
    'replaces a message with the whole body of the new one, at the top and in a thread, so that no button stays',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness);
      const atTop = await adapter.chat.post(TOP, card(APPROVAL));
      const inThread = await adapter.chat.post(threadOf(asked.id), card(APPROVAL));
      const from = fake.requests.length;

      await adapter.chat.update(atTop, markdown('Approved by the owner'));
      await adapter.chat.update(
        inThread,
        card({ fallback: 'Denied', header: 'Denied', lines: ['by the owner'] }),
      );

      assert.deepEqual(paths(fake, from), [
        `PATCH /channels/${IDS.channel}/messages/${atTop.ts}`,
        `PATCH /channels/${asked.id}/messages/${idOf(inThread)}`,
      ]);
      assert.deepEqual(
        fake.requests.slice(from).map((request) => request.body),
        [
          { content: 'Approved by the owner', components: [], ...NOBODY },
          { content: '**Denied**\nby the owner', components: [], ...NOBODY },
        ],
      );
      assert.deepEqual(
        [atTop, inThread].map((ref) => messageOf(fake, idOf(ref)).components),
        [[], []],
      );
    },
  );

  it('opens an archived thread again, once, and makes the edit once more', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, adapter } = harness;
    await adapter.start();
    const asked = await task(harness);
    const shown = await adapter.chat.post(threadOf(asked.id), card(APPROVAL));
    fake.owner.archive(asked.id);
    await delivered(fake);
    const from = fake.requests.length;

    await adapter.chat.update(shown, markdown('Approved.'));

    assert.deepEqual(paths(fake, from), [
      `PATCH /channels/${asked.id}/messages/${idOf(shown)}`,
      `PATCH /channels/${asked.id}`,
      `PATCH /channels/${asked.id}/messages/${idOf(shown)}`,
    ]);
    assert.deepEqual(
      fake.requests.slice(from).map((request) => [request.responded, request.body]),
      [
        [400, { content: 'Approved.', components: [], ...NOBODY }],
        [200, { archived: false }],
        [200, { content: 'Approved.', components: [], ...NOBODY }],
      ],
    );
    assert.equal(fake.world.channels.get(asked.id)?.archived, false);
    assert.equal(messageOf(fake, idOf(shown)).content, 'Approved.');
  });

  it(
    'answers an edit in an archived thread with what its second attempt came to, or with why the thread did not open',
    LIMIT,
    async (t) => {
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord, thread: string) => void,
        code: ChatErrorCode,
        asked: string[],
      ][] = [
        [
          'the second edit fails on the side of Discord',
          (fake) => {
            let edits = 0;
            fake.handle(EDIT, (_request, next) => {
              edits += 1;
              return edits === 2 ? answers.serverError(503) : next();
            });
          },
          'unavailable',
          [EDIT, OPEN_AGAIN, EDIT],
        ],
        [
          'the second edit finds the thread archived still',
          (fake) => {
            fake.handle(EDIT, () => answers.error(400, 50_083));
          },
          'rejected',
          [EDIT, OPEN_AGAIN, EDIT],
        ],
        [
          'a moderator locked the thread',
          (fake, thread) => void fake.owner.lock(thread),
          'gone',
          [EDIT, OPEN_AGAIN],
        ],
        [
          'the thread cannot be opened for now',
          (fake) => fake.script(OPEN_AGAIN, () => answers.serverError(500)),
          'unavailable',
          [EDIT, OPEN_AGAIN],
        ],
        [
          'opening the thread is rate limited',
          (fake) => fake.script(OPEN_AGAIN, () => answers.rateLimited({ retryAfter: 2, header: 2 })),
          'rate_limited',
          [EDIT, OPEN_AGAIN],
        ],
      ];

      for (const [what, arrange, code, asked] of rows) {
        const harness = await setup(t);
        const { fake, adapter } = harness;
        await adapter.start();
        const thread = (await task(harness)).id;
        const shown = await adapter.chat.post(threadOf(thread), card(APPROVAL));
        arrange(fake, thread);
        fake.owner.archive(thread);
        await delivered(fake);
        const from = fake.requests.length;

        const error = await chatFailure(adapter.chat.update(shown, markdown('Approved.')));
        await fake.barrier();

        assert.equal(error.code, code, what);
        assert.deepEqual(routes(fake, from), asked, what);
        assert.equal(error.retryAfterMs, code === 'rate_limited' ? 2000 : undefined, what);
      }
    },
  );

  it(
    'never opens the machine channel: an edit at its top that Discord calls archived is given up',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const shown = await adapter.chat.post(TOP, card(APPROVAL));
      fake.script(EDIT, () => answers.error(400, 50_083));
      const from = fake.requests.length;

      const error = await chatFailure(adapter.chat.update(shown, markdown('Approved.')));
      await fake.barrier();

      assert.equal(error.code, 'rejected');
      assert.deepEqual(routes(fake, from), [EDIT]);
    },
  );

  it(
    'opens an archived thread for an edit alone: a reaction there is given up, and a post goes out as it is',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness);
      const shown = await adapter.chat.post(threadOf(asked.id), card(APPROVAL));
      fake.owner.archive(asked.id);
      await delivered(fake);
      const from = fake.requests.length;

      const reaction = await chatFailure(adapter.chat.react(shown, 'eyes'));
      const whileArchived = fake.world.channels.get(asked.id)?.archived;
      // Discord opens an archived thread by itself for a message that is sent into it.
      const posted = await adapter.chat.post(threadOf(asked.id), markdown('done'));

      assert.equal(reaction.code, 'rejected');
      assert.equal(whileArchived, true);
      assert.deepEqual(routes(fake, from), [REACT, POST]);
      assert.equal(posted.ts.split(':')[0], asked.id);
      assert.equal(fake.world.channels.get(asked.id)?.archived, false);
    },
  );

  it(
    'puts the receipt on a message, at the top and in a thread, as the character Discord takes',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness);
      const thread = fake.owner.startThread(asked, 'a task');
      const reply = fake.owner.post(thread.id, 'and one more thing');
      await delivered(fake);
      const from = fake.requests.length;

      await adapter.chat.react(nameOf(asked.id), 'eyes');
      await adapter.chat.react(nameOf(asked.id), ':eyes:');
      await adapter.chat.react(nameOf(reply.id, thread.id), ':white_check_mark:');

      const eyes = encodeURIComponent(EYES);
      assert.deepEqual(paths(fake, from), [
        `PUT /channels/${IDS.channel}/messages/${asked.id}/reactions/${eyes}/@me`,
        `PUT /channels/${IDS.channel}/messages/${asked.id}/reactions/${eyes}/@me`,
        `PUT /channels/${thread.id}/messages/${reply.id}/reactions/${encodeURIComponent(CHECK_MARK)}/@me`,
      ]);
      assert.deepEqual([...(messageOf(fake, asked.id).reactions.get(EYES) ?? [])], [IDS.bot]);
      assert.deepEqual([...(messageOf(fake, reply.id).reactions.get(CHECK_MARK) ?? [])], [IDS.bot]);
    },
  );

  it(
    'shares text as the one file of a new message: one multipart request, at the top and in a thread',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const asked = await task(harness);
      const content = '# Answer\n\n한글 본문과 `code < 1`\n';
      const from = fake.requests.length;

      await adapter.chat.upload(TOP, { name: 'answer.md', content });
      await adapter.chat.upload(threadOf(asked.id), { name: 'answer.md', content, title: 'The answer' });

      assert.deepEqual(paths(fake, from), [
        `POST /channels/${IDS.channel}/messages`,
        `POST /channels/${IDS.channel}/messages/${asked.id}/threads`,
        `POST /channels/${asked.id}/messages`,
      ]);
      const [atTop, , inThread] = fake.requests.slice(from);
      assert.deepEqual(atTop?.body, { ...NOBODY, attachments: [{ id: 0, filename: 'answer.md' }] });
      assert.deepEqual(inThread?.body, {
        ...NOBODY,
        attachments: [{ id: 0, filename: 'answer.md', title: 'The answer' }],
      });
      for (const request of [atTop, inThread]) {
        assert.match(request?.contentType ?? '', /^multipart\/form-data/);
        assert.deepEqual(
          request?.files.map((file) => [file.field, file.filename, Buffer.from(file.bytes).toString('utf8')]),
          [['files[0]', 'answer.md', content]],
        );
      }
      assert.deepEqual(
        botPosts(fake).map((message) => [message.channelId, message.content, message.attachments.length]),
        [
          [IDS.channel, '', 1],
          [asked.id, '', 1],
        ],
      );
    },
  );

  it(
    'lets a message notify the owner only where it begins with the mention the bridge writes, and nobody else ever',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const mention = `<@${IDS.owner}>`;
      const loud = `for ${mention}, <@${IDS.stranger}>, <@&${IDS.role}>, @everyone and @here`;
      const ledCard: Card = {
        fallback: 'Approval needed',
        header: 'Approval needed',
        lines: [mention, 'Run it'],
      };

      const led = await adapter.chat.post(TOP, markdown(`${mention}\n\nthe answer`));
      const unled = await adapter.chat.post(TOP, markdown(loud));
      const shown = await adapter.chat.post(TOP, card(ledCard));
      await adapter.chat.update(unled, markdown(`${mention}\n\n${loud}`));
      await adapter.chat.update(led, markdown(loud));

      const bodies = fake.requests.map((request) => (request.body as Json).allowed_mentions);
      assert.deepEqual(bodies, [
        { parse: [], users: [IDS.owner] },
        { parse: [] },
        { parse: [], users: [IDS.owner] },
        { parse: [], users: [IDS.owner] },
        { parse: [] },
      ]);
      // What Discord made of it: the owner where the message is led by the mention, and nobody anywhere else.
      assert.deepEqual(
        [led, unled, shown].map((ref) => {
          const message = messageOf(fake, idOf(ref));
          return [message.mentions, message.mentionRoles, message.mentionEveryone];
        }),
        [
          [[], [], false],
          [[IDS.owner], [], false],
          [[IDS.owner], [], false],
        ],
      );
    },
  );

  it(
    'sends a card as text and rows of buttons, and a click on its last button comes back as it was written',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const choice = 'choice-0123456789abcdef';
      const asked: Card = {
        fallback: 'Which project?',
        header: 'Which project?',
        lines: ['Choose where the task runs.'],
        code: 'npm test -- --grep "a < b && *c*"',
        buttons: Array.from({ length: discordProfile.limits.card.buttons }, (_, index) => ({
          actionId: `choose.${index}`,
          value: choice,
          label: `p${index + 1}`,
          ...(index === 0 ? { style: 'primary' as const } : index === 24 ? { style: 'danger' as const } : {}),
        })),
      };

      const ref = await adapter.chat.post(TOP, card(asked));

      const body = fake.calls(POST)[0]?.body as {
        content: string;
        components: { type: number; components: Json[] }[];
      };
      assert.equal(
        body.content,
        '**Which project?**\nChoose where the task runs.\n```\nnpm test -- --grep "a < b && *c*"\n```',
      );
      assert.deepEqual(
        body.components.map((row) => [row.type, row.components.length]),
        [
          [1, 5],
          [1, 5],
          [1, 5],
          [1, 5],
          [1, 5],
        ],
      );
      const buttons = body.components.flatMap((row) => row.components);
      assert.deepEqual(buttons[0], { type: 2, style: 1, label: 'p1', custom_id: `choose.0|${choice}` });
      assert.deepEqual(buttons[1], { type: 2, style: 2, label: 'p2', custom_id: `choose.1|${choice}` });
      assert.deepEqual(buttons[24], { type: 2, style: 4, label: 'p25', custom_id: `choose.24|${choice}` });
      assert.equal(new Set(buttons.map((button) => button.custom_id)).size, 25);

      // The click carries what the stand-in received for the button, not what the card was made with.
      const click = fake.owner.click(idOf(ref), String(buttons[24]?.custom_id));
      assert.deepEqual(await inbound.next(isAction), {
        kind: 'action',
        teamId: IDS.guild,
        userId: IDS.owner,
        appId: IDS.application,
        on: ref,
        actionId: 'choose.24',
        value: choice,
        actionTs: click.id,
      });
    },
  );

  it(
    'sends a message with its sound unless it is made silent, and never silences one that notifies the owner',
    LIMIT,
    async (t) => {
      const QUIET = MESSAGE_FLAG.SUPPRESS_EMBEDS | MESSAGE_FLAG.SUPPRESS_NOTIFICATIONS;
      const LOUD = MESSAGE_FLAG.SUPPRESS_EMBEDS;
      const flagsOf = async (silent: boolean | undefined): Promise<unknown[]> => {
        const { fake, adapter } = await setup(t, silent === undefined ? {} : { adapter: { silent } });
        const plain = await adapter.chat.post(TOP, markdown('the answer'));
        await adapter.chat.post(TOP, markdown(`<@${IDS.owner}>\n\nthe answer`));
        await adapter.chat.upload(TOP, { name: 'answer.md', content: 'the answer' });
        await adapter.chat.update(plain, markdown('the answer, changed'));
        return fake.requests.map((request) => (request.body as Json).flags);
      };

      assert.deepEqual(await flagsOf(undefined), [LOUD, LOUD, LOUD, LOUD]);
      assert.deepEqual(await flagsOf(false), [LOUD, LOUD, LOUD, LOUD]);
      assert.deepEqual(await flagsOf('yes' as unknown as boolean), [LOUD, LOUD, LOUD, LOUD]);
      // A new message that lists nobody is silent; one that lists the owner and an edit never are.
      assert.deepEqual(await flagsOf(true), [QUIET, LOUD, QUIET, LOUD]);
    },
  );

  it('reports a 429 as rate_limited with its delay and keeps other calls going', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const shown = await adapter.chat.post(TOP, markdown('step 2'));
    fake.script(EDIT, () => answers.rateLimited({ retryAfter: 30, header: 30 }));
    const startedAt = performance.now();

    const limited = chatFailure(adapter.chat.update(shown, markdown('step 3')));
    const meanwhile = adapter.chat.post(TOP, markdown('the answer'));
    const error = await limited;
    await meanwhile;
    await adapter.chat.post(TOP, markdown('and another'));
    const elapsedMs = performance.now() - startedAt;

    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryAfterMs, 30_000);
    assert.equal(fake.calls(EDIT).length, 1, 'the limited call was repeated inside the adapter');
    assert.equal(fake.calls(POST).length, 3);
    assert.ok(elapsedMs < 5000, `other calls waited ${Math.round(elapsedMs)} ms`);
  });

  it('takes an answer that names no message of the channel it posted to for no answer', LIMIT, async (t) => {
    const answersOf: [what: string, answer: FakeResponse][] = [
      ['a message whose id is no id of Discord', answers.json(200, { id: '123', channel_id: IDS.channel })],
      ['a message of another channel', answers.json(200, { id: made(1), channel_id: IDS.otherChannel })],
    ];

    for (const [what, answer] of answersOf) {
      const { fake, adapter } = await setup(t);
      fake.script(POST, () => answer);

      const error = await chatFailure(adapter.chat.post(TOP, markdown('the answer')));

      assert.equal(error.code, 'unavailable', what);
      assert.equal(
        error.message,
        'POST /channels/:channel/messages: the answer names no message of the channel',
        what,
      );
    }
  });

  it(
    'ends two posts that are made at once for a thread it has not learned in the one thread of the message',
    LIMIT,
    async (t) => {
      // Whether Discord takes the two starts of the thread as they come, or the one that came later first.
      for (const held of [false, true]) {
        const harness = await setup(t, { threadsUnsaid: true });
        const { fake, adapter } = harness;
        await adapter.start();
        const asked = await task(harness);
        const from = fake.requests.length;
        const answer = held ? fake.hold(START_THREAD) : () => {};

        const one = adapter.chat.post(threadOf(asked.id), markdown('one'));
        const two = adapter.chat.post(threadOf(asked.id), markdown('two'));
        // One of the two has posted before the start that was held back is answered at all.
        await Promise.race([one, two]);
        answer();
        const refs = await Promise.all([one, two]);
        await fake.barrier();

        // Discord took one start and refused the other: that call looked the thread up, and both posted.
        const sent = fake.requests.slice(from);
        assert.deepEqual(
          sent
            .filter((request) => request.route === START_THREAD)
            .map((request) => request.responded)
            .sort(),
          [201, 400],
          `held: ${held}`,
        );
        assert.deepEqual(routes(fake, from).sort(), [LOOK_UP, POST, POST, START_THREAD, START_THREAD].sort());
        assert.deepEqual(
          refs.map((ref) => ref.ts.split(':')[0]),
          [asked.id, asked.id],
        );
        assert.deepEqual(
          fake.world
            .messagesIn(asked.id)
            .map((message) => message.content)
            .sort(),
          ['one', 'two'],
        );
        assert.deepEqual(
          fake.world.threads().map((thread) => thread.id),
          [asked.id],
        );
      }
    },
  );

  it(
    'posts into a thread whose lookup for an event is still under way, and hands on once what waited for it',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      /** What the owner wrote in the thread and the adapter handed on, in order. */
      const written = (): string[] =>
        inbound.items
          .filter(isMessage)
          .filter((event) => event.threadTs === thread.id && event.userId === IDS.owner)
          .map((event) => event.text);
      const answer = fake.hold(LOOK_UP);
      fake.owner.post(thread.id, 'one');
      fake.owner.post(thread.id, 'two');
      assert.ok(await fake.waitForCalls(LOOK_UP, 2), 'the adapter did not look the thread up');
      await delivered(fake);
      const from = fake.requests.length;

      const ref = await adapter.chat.post(threadOf(thread.id), markdown('on it'));
      const whenPosted = written();
      answer();
      fake.owner.post(thread.id, 'three');
      assert.equal(await inbound.when(() => written().includes('three')), true);
      await fake.barrier();

      // The post found the thread by itself: started before, looked up, posted into.
      assert.deepEqual(routes(fake, from), [START_THREAD, LOOK_UP, POST]);
      assert.equal(ref.ts.split(':')[0], thread.id);
      // What waited was handed on when the post taught the adapter the thread, and not again with the first lookup.
      assert.deepEqual(whenPosted, ['one', 'two']);
      assert.deepEqual(written(), ['one', 'two', 'three']);
      assert.equal(log.count(/could not be looked up|more events waited/), 0);
    },
  );

  it(
    'takes an event of a thread that arrives while it starts that thread, once, and posts when the start is answered',
    LIMIT,
    async (t) => {
      // Whether the gateway says what the thread is, or the adapter has to look it up for the event.
      for (const threadsUnsaid of [false, true]) {
        const harness = await setup(t, { threadsUnsaid });
        const { fake, adapter, inbound } = harness;
        await adapter.start();
        const asked = await task(harness);
        const from = fake.requests.length;
        // Discord starts the thread at once, and its answer to the start is on its way for a while.
        const answer = answerLate(fake, START_THREAD);

        const posting = adapter.chat.post(threadOf(asked.id), markdown('on it'));
        await fake.waitForCalls(START_THREAD, 1);
        await fake.barrier();
        const begun = fake.world.channels.has(asked.id);
        const reply = fake.owner.post(asked.id, 'and one more thing');
        const handed = await handedOn(harness, nameOf(reply.id, asked.id));
        const whileStarting = routes(fake, from);
        answer();
        const ref = await posting;
        await delivered(fake);
        await fake.barrier();

        assert.equal(begun, true, 'Discord did not start the thread');
        assert.deepEqual([handed?.threadTs, handed?.text], [asked.id, 'and one more thing']);
        assert.deepEqual(whileStarting, threadsUnsaid ? [START_THREAD, LOOK_UP] : [START_THREAD]);
        assert.deepEqual(
          routes(fake, from),
          threadsUnsaid ? [START_THREAD, LOOK_UP, POST] : [START_THREAD, POST],
        );
        assert.equal(ref.ts.split(':')[0], asked.id);
        assert.equal(
          inbound.items.filter((event) => isMessage(event) && event.text === 'and one more thing').length,
          1,
        );
        assert.equal(fake.world.threads().length, 1);
      }
    },
  );

  it(
    'finds a thread again that it has forgotten before it posts there: by the start of the thread, never by the post alone',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const threads: string[] = [];
      for (let n = 1; n <= MEMORY_LIMITS.threads + 1; n += 1) {
        threads.push(fake.owner.startThread(fake.owner.post(IDS.channel, `task ${n}`), `task ${n}`).id);
      }
      await delivered(fake);
      const [oldest = ''] = threads;
      const from = fake.requests.length;

      const first = await adapter.chat.post(threadOf(oldest), markdown('on it'));
      const again = fake.requests.length;
      await adapter.chat.post(threadOf(oldest), markdown('done'));

      assert.deepEqual(routes(fake, from).slice(0, again - from), [START_THREAD, LOOK_UP, POST]);
      assert.deepEqual(
        fake.requests.slice(from, again).map((request) => request.responded),
        [400, 200, 200],
      );
      assert.deepEqual(routes(fake, again), [POST]);
      assert.equal(first.ts.split(':')[0], oldest);
      assert.equal(fake.world.threads().length, MEMORY_LIMITS.threads + 1);
    },
  );

  it(
    'remembers the first line of the last five hundred messages, and calls the thread of an earlier one by the word for a task',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      await adapter.start();
      const oldest = fake.owner.post(IDS.channel, 'task 1');
      const second = fake.owner.post(IDS.channel, 'task 2');
      for (let n = 3; n <= MEMORY_LIMITS.firstLines + 1; n += 1) fake.owner.post(IDS.channel, `task ${n}`);
      await delivered(fake);

      await adapter.chat.post(threadOf(oldest.id), markdown('on it'));
      await adapter.chat.post(threadOf(second.id), markdown('on it'));

      assert.equal(MEMORY_LIMITS.firstLines, 500);
      assert.deepEqual(
        [oldest.id, second.id].map((id) => fake.world.channels.get(id)?.name),
        [UNNAMED_THREAD, 'task 2'],
      );
    },
  );
});

// ----------------------------------------------------------------------------- error codes

type Operation = 'post' | 'update' | 'react' | 'upload';

const EVERY: Operation[] = ['post', 'update', 'react', 'upload'];

/** The request each call makes at the top of the machine channel: its route at the stand-in, and the name its errors carry. */
const CALLS: Record<Operation, { asked: string; name: string }> = {
  post: { asked: POST, name: ROUTE.createMessage },
  update: { asked: EDIT, name: ROUTE.editMessage },
  react: { asked: REACT, name: ROUTE.addReaction },
  upload: { asked: POST, name: ROUTE.createMessage },
};

/** One call of `operation` that Discord would take, at the top of the machine channel; `ref` is a message there. */
function attempt(adapter: DiscordAdapter, operation: Operation, ref: MessageRef): Promise<unknown> {
  switch (operation) {
    case 'post':
      return adapter.chat.post(TOP, markdown('the answer'));
    case 'update':
      return adapter.chat.update(ref, markdown('the answer'));
    case 'react':
      return adapter.chat.react(ref, 'eyes');
    case 'upload':
      return adapter.chat.upload(TOP, { name: 'answer.md', content: 'the answer' });
  }
}

/**
 * What a failure means that comes without a JSON error code Discord lists: no answer at all, a
 * status alone, or something that is no answer of the API.
 */
const WITHOUT_A_CODE: [what: string, answer: FakeResponse, code: ChatErrorCode][] = [
  ['the connection is reset', answers.reset(), 'unavailable'],
  ['the request is never answered', answers.hang(), 'unavailable'],
  ['an answer that is cut off', answers.cut(answers.json(200, { id: '1' }), 3), 'unavailable'],
  // Discord failed on its own side.
  ['HTTP 500', answers.serverError(500), 'unavailable'],
  ['HTTP 503', answers.serverError(503), 'unavailable'],
  // The request is refused as it is, and would be refused again.
  ['HTTP 400', answers.error(400, 0), 'rejected'],
  ['HTTP 404', answers.error(404, 0, '404: Not Found'), 'rejected'],
  ['HTTP 405', answers.error(405, 0, '405: Method Not Allowed'), 'rejected'],
  ['HTTP 413', answers.error(413, 0, '413: Payload Too Large'), 'rejected'],
  // The bot itself is not accepted.
  ['HTTP 401', answers.error(401, 0, '401: Unauthorized'), 'unauthorized'],
  ['HTTP 403', answers.error(403, 0, '403: Forbidden'), 'unauthorized'],
  // The server gave up waiting for the request: a timeout, not a refusal.
  ['HTTP 408', answers.error(408, 0, '408: Request Timeout'), 'unavailable'],
  // A rate limit that names no delay.
  ['HTTP 429', answers.rateLimited({ header: null, inBody: null }), 'rate_limited'],
  // Something answered, and it is no answer of the API.
  ['the page of a proxy with status 502', answers.notJson(502), 'unavailable'],
  ['the page of a proxy with status 200', answers.notJson(200), 'unavailable'],
  ['JSON in another shape than the call is due', answers.json(200, { unexpected: true }), 'unavailable'],
  ['a redirect', answers.redirect('http://127.0.0.1:1/elsewhere'), 'unavailable'],
  ['HTTP 421', answers.json(421, { message: '421: Misdirected Request', code: 0 }), 'unavailable'],
];

/** What ends a call when one of its requests is answered with it, and what the call then fails as. */
type Ending = { what: string; answer: () => FakeResponse; means: ChatErrorCode; retryAfterMs?: number };

/**
 * Every answer the stand-in can give a request in the place of its own: each code of the table
 * of the REST client, a 429 of each kind, a failure of the server, a connection that is reset, a
 * request that is never answered, and a body that is no JSON.
 */
const ENDINGS: Ending[] = [
  ...(Object.keys(DISCORD_ERROR_CODES) as ChatErrorCode[]).flatMap((means) =>
    DISCORD_ERROR_CODES[means].map(
      (code): Ending => ({ what: `the code ${code}`, answer: () => answers.error(400, code), means }),
    ),
  ),
  {
    what: 'a rate limit of the route',
    answer: () => answers.rateLimited({ scope: 'user', retryAfter: 2, header: 2 }),
    means: 'rate_limited',
    retryAfterMs: 2000,
  },
  {
    what: 'a rate limit of all requests',
    answer: () => answers.rateLimited({ scope: 'global', retryAfter: 2, header: 2 }),
    means: 'rate_limited',
    retryAfterMs: 2000,
  },
  {
    what: 'a rate limit that others used up',
    answer: () => answers.rateLimited({ scope: 'shared', retryAfter: 2, header: 2 }),
    means: 'rate_limited',
    retryAfterMs: 2000,
  },
  {
    what: 'a rate limit that names no time',
    answer: () => answers.rateLimited({ header: null, inBody: null }),
    means: 'rate_limited',
  },
  { what: 'a failure of the server', answer: () => answers.serverError(500), means: 'unavailable' },
  { what: 'a connection that is reset', answer: () => answers.reset(), means: 'unavailable' },
  { what: 'no answer within the time of a request', answer: () => answers.hang(), means: 'unavailable' },
  { what: 'a body that is no JSON', answer: () => answers.notJson(502), means: 'unavailable' },
  { what: 'a success whose body is no JSON', answer: () => answers.notJson(200), means: 'unavailable' },
];

/** The time the adapter gives a request where a test leaves one without an answer. */
const SHORT_REQUEST_MS = 250;

/**
 * Two adapters that are started, each at a stand-in of its own: one that gives a request the
 * usual time, and one that gives a request up soon. `harnessFor` says which of the two a test
 * uses for an answer: the patient one, unless the answer never comes. So only the requests
 * around one that is never answered have to be quick.
 */
async function patientAndQuick(
  t: TestContext,
  options: SetupOptions = {},
): Promise<{ both: Harness[]; harnessFor(answer: () => FakeResponse): Harness }> {
  const patient = await setup(t, options);
  const quick = await setup(t, {
    ...options,
    adapter: { ...options.adapter, requestTimeoutMs: SHORT_REQUEST_MS },
  });
  await patient.adapter.start();
  await quick.adapter.start();
  return { both: [patient, quick], harnessFor: (answer) => (answer().hang === true ? quick : patient) };
}

/** A post, or a file, into the thread of a message. */
function sendInto(adapter: DiscordAdapter, operation: 'post' | 'upload', thread: string): Promise<unknown> {
  return operation === 'post'
    ? adapter.chat.post(threadOf(thread), markdown('on it'))
    : adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' });
}

/** How many messages the bot wrote into a channel and did not delete. */
function postsIn(fake: FakeDiscord, channelId: string): number {
  return botPosts(fake).filter((message) => message.channelId === channelId).length;
}

describe('Discord adapter: error codes', () => {
  const classes = Object.keys(DISCORD_ERROR_CODES) as ChatErrorCode[];

  it(
    'reads the table of the REST client: it names the five classes, and the two codes of a refused token stand under unauthorized',
    LIMIT,
    () => {
      assert.deepEqual([...classes].sort(), [
        'gone',
        'rate_limited',
        'rejected',
        'unauthorized',
        'unavailable',
      ]);
      assert.ok(DISCORD_ERROR_CODES.unauthorized.includes(40_001));
      assert.ok(DISCORD_ERROR_CODES.unauthorized.includes(50_014));
      const all = classes.flatMap((means) => DISCORD_ERROR_CODES[means]);
      assert.equal(new Set(all).size, all.length);
    },
  );

  for (const means of classes) {
    it(`reports every code the table lists under ${means} as ${means}, in each call`, LIMIT, async (t) => {
      const { fake, adapter } = await setup(t);
      const own = await adapter.chat.post(TOP, markdown('working on it'));
      const from = fake.requests.length;
      const seen: [number, Operation, ChatErrorCode, string, number | undefined][] = [];
      const expected: typeof seen = [];

      for (const code of DISCORD_ERROR_CODES[means]) {
        for (const operation of EVERY) {
          const { asked, name } = CALLS[operation];
          fake.script(asked, () => answers.error(400, code, 'refused by the test'));
          const error = await chatFailure(attempt(adapter, operation, own));
          seen.push([code, operation, error.code, error.message, error.retryAfterMs]);
          const said = `${name}: refused with status 400 and code ${code}: refused by the test`;
          expected.push([code, operation, means, said, undefined]);
        }
      }

      assert.deepEqual(seen, expected);
      assert.equal(fake.requests.length - from, seen.length, 'a failed call was repeated inside the adapter');
    });
  }

  it('reports a code the table does not know as rejected', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const own = await adapter.chat.post(TOP, markdown('working on it'));
    const from = fake.requests.length;
    const unknown = [1, 77_777, 999_999];
    const seen: [number, Operation, ChatErrorCode][] = [];

    for (const code of unknown) {
      for (const operation of EVERY) {
        fake.script(CALLS[operation].asked, () => answers.error(400, code, 'a code Discord adds later'));
        const error = await chatFailure(attempt(adapter, operation, own));
        seen.push([code, operation, error.code]);
      }
    }

    assert.deepEqual(
      seen,
      unknown.flatMap((code) => EVERY.map((operation) => [code, operation, 'rejected'])),
    );
    assert.equal(fake.requests.length - from, seen.length, 'a failed call was repeated inside the adapter');
  });

  it('reports a failure that comes without a code by what it is, in each call', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t, { adapter: { requestTimeoutMs: 200 } });
    const own = await adapter.chat.post(TOP, markdown('working on it'));
    const from = fake.requests.length;
    const seen: [string, Operation, ChatErrorCode, number | undefined][] = [];

    for (const [what, answer] of WITHOUT_A_CODE) {
      for (const operation of EVERY) {
        fake.script(CALLS[operation].asked, () => answer);
        const error = await chatFailure(attempt(adapter, operation, own));
        seen.push([what, operation, error.code, error.retryAfterMs]);
      }
    }

    assert.deepEqual(
      seen,
      WITHOUT_A_CODE.flatMap(([what, , code]) =>
        EVERY.map((operation) => [what, operation, code, undefined]),
      ),
    );
    assert.equal(fake.requests.length - from, seen.length, 'a failed call was repeated inside the adapter');
  });

  it(
    'reports a 401 as unauthorized whatever its body is, in each call: the bot is not accepted, whoever says so',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const own = await adapter.chat.post(TOP, markdown('working on it'));
      const from = fake.requests.length;
      /** What the error says behind the status: what a JSON object said, and nothing of any other body. */
      const SAYS: ReadonlyMap<string, string> = new Map([
        ['JSON with the code that names nothing', ' and code 0: 401: Unauthorized'],
        ['JSON with a code the table does not know', ' and code 77777: not this token'],
        ['JSON without a code', ': 401: Unauthorized'],
      ]);
      const seen: [string, Operation, ChatErrorCode, string][] = [];

      for (const [what, answer] of EVERY_401) {
        for (const operation of EVERY) {
          fake.script(CALLS[operation].asked, answer);
          const error = await chatFailure(attempt(adapter, operation, own));
          seen.push([what, operation, error.code, error.message]);
        }
      }

      assert.deepEqual(
        seen,
        EVERY_401.flatMap(([what]) =>
          EVERY.map((operation) => [
            what,
            operation,
            'unauthorized',
            `${CALLS[operation].name}: refused with status 401${SAYS.get(what) ?? ''}`,
          ]),
        ),
      );
      assert.equal(fake.requests.length - from, seen.length, 'a failed call was repeated inside the adapter');
    },
  );

  it(
    'passes on the delay of a rate limit: the longer of the two Discord names, and none when it names none',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const own = await adapter.chat.post(TOP, markdown('working on it'));
      const rows: [
        what: string,
        operation: Operation,
        answer: FakeResponse,
        retryAfterMs: number | undefined,
      ][] = [
        ['a header that rounds up', 'update', answers.rateLimited({ retryAfter: 6.5, header: 7 }), 7000],
        ['a body alone', 'post', answers.rateLimited({ retryAfter: 0.25, header: null }), 250],
        [
          'a limit on all requests',
          'react',
          answers.rateLimited({ scope: 'global', retryAfter: 3, header: 3 }),
          3000,
        ],
        ['no delay at all', 'upload', answers.rateLimited({ header: null, inBody: null }), undefined],
        // A limit that came as a code names no delay.
        ['the slow mode of a channel', 'post', answers.error(400, 20_016), undefined],
      ];
      const seen: [string, ChatErrorCode, number | undefined][] = [];

      for (const [what, operation, answer] of rows) {
        fake.script(CALLS[operation].asked, () => answer);
        const error = await chatFailure(attempt(adapter, operation, own));
        seen.push([what, error.code, error.retryAfterMs]);
      }

      assert.deepEqual(
        seen,
        rows.map(([what, , , retryAfterMs]) => [what, 'rate_limited', retryAfterMs]),
      );
    },
  );

  it(
    'counts what Discord refused on the clock it was handed, and sends nothing while a thousand refusals lie in ten minutes',
    LIMIT,
    async (t) => {
      let now = 1_800_000_000_000;
      const { after: realAfter } = systemClock();
      const { fake, adapter } = await setup(t, { adapter: { clock: { now: () => now, after: realAfter } } });
      fake.handle(POST, () => answers.error(401, 0, '401: Unauthorized'));
      const codes = new Set<ChatErrorCode>();

      for (let n = 0; n < INVALID_REQUEST_CEILING; n += 1) {
        codes.add((await chatFailure(adapter.chat.post(TOP, markdown('the answer')))).code);
      }
      const held = await chatFailure(adapter.chat.post(TOP, markdown('the answer')));
      await fake.barrier();
      const sentWhileHeld = fake.requests.length;
      now += INVALID_REQUEST_WINDOW_MS;
      const sent = await chatFailure(adapter.chat.post(TOP, markdown('the answer')));

      assert.deepEqual([...codes], ['unauthorized']);
      assert.deepEqual(
        [held.code, held.message],
        [
          'unavailable',
          'POST /channels/:channel/messages: not sent: too many requests were refused within ten minutes',
        ],
      );
      assert.equal(sentWhileHeld, INVALID_REQUEST_CEILING);
      assert.equal(sent.code, 'unauthorized');
      assert.equal(fake.requests.length, INVALID_REQUEST_CEILING + 1);
    },
  );

  it('writes an error as one line that names the call and what Discord said, and no id', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, adapter } = harness;
    await adapter.start();
    const asked = await task(harness);
    const shown = await adapter.chat.post(threadOf(asked.id), markdown('working on it'));
    fake.script(EDIT, () => answers.error(403, 50_013));
    fake.script(POST, () => answers.error(404, 10_003));

    const edit = await chatFailure(adapter.chat.update(shown, markdown('done')));
    const post = await chatFailure(adapter.chat.post(threadOf(asked.id), markdown('done')));

    assert.deepEqual(
      [edit.message, post.message],
      [
        'PATCH /channels/:channel/messages/:message: refused with status 403 and code 50013: You lack permissions to perform that action',
        'POST /channels/:channel/messages: refused with status 404 and code 10003: Unknown channel',
      ],
    );
    assert.deepEqual([edit.code, post.code], ['unauthorized', 'gone']);
  });

  /** The three requests of a post, and of a file, into a thread that was started and is not learned. */
  const THREE = [START_THREAD, LOOK_UP, POST] as const;
  /** What such a call asks until its request fails, and what it asks when it is made again. */
  const ASKED = [
    { first: [START_THREAD], again: [START_THREAD, POST] },
    { first: [START_THREAD, LOOK_UP], again: [START_THREAD, LOOK_UP, POST] },
    { first: [START_THREAD, POST], again: [POST] },
  ];

  for (const operation of ['post', 'upload'] as const) {
    for (const [nth, failing] of THREE.entries()) {
      it(
        `ends a ${operation === 'post' ? 'post' : 'file'} into a thread it has not learned with what its request ${nth + 1} of 3 is answered with, and can be made again`,
        LIMIT,
        async (t) => {
          const { both, harnessFor } = await patientAndQuick(t, { threadsUnsaid: true });
          const { first, again } = ASKED[nth] ?? { first: [], again: [] };
          const seen: unknown[][] = [];
          const expected: unknown[][] = [];

          for (const ending of ENDINGS) {
            // This code does not end the start of a thread: it says that there is one, and the lookup follows.
            if (failing === START_THREAD && ending.what === 'the code 160004') continue;
            // Nor does this one: it says that the name was blocked, and the thread is started under another.
            if (failing === START_THREAD && ending.what === 'the code 200001') continue;
            const harness = harnessFor(ending.answer);
            const { fake, adapter } = harness;
            const thread = (await task(harness)).id;
            // A thread is looked up only when Discord says that it was started before: the owner started this one.
            if (failing === LOOK_UP) fake.owner.startThread(thread, 'a task');
            const from = fake.requests.length;
            fake.script(failing, ending.answer);

            const error = await chatFailure(sendInto(adapter, operation, thread));
            await fake.barrier();
            const between = fake.requests.length;
            await sendInto(adapter, operation, thread);

            seen.push([
              ending.what,
              error.code,
              error.retryAfterMs,
              routes(fake, from).slice(0, between - from),
              routes(fake, between),
              postsIn(fake, thread),
            ]);
            expected.push([ending.what, ending.means, ending.retryAfterMs, first, again, 1]);
          }
          for (const { fake } of both) await fake.barrier();

          assert.deepEqual(seen, expected);
          assert.deepEqual(
            both.flatMap(({ fake }) => fake.pendingScripts()),
            [],
          );
          // Each message got its one thread, and nothing was started besides.
          assert.equal(
            both.reduce((count, { fake }) => count + fake.world.threads().length, 0),
            seen.length,
          );
        },
      );
    }
  }

  it(
    'starts no second thread when the answer to the start of a thread was lost, and posts a second time only when the answer to the post was lost',
    LIMIT,
    async (t) => {
      const { both, harnessFor } = await patientAndQuick(t, { threadsUnsaid: true });
      /** How an answer fails to arrive although Discord did what the request asked for. */
      const ways: [what: string, instead: () => FakeResponse][] = [
        ['the connection is reset', () => answers.reset()],
        ['the answer is cut off', () => answers.cut(answers.json(200, { id: '1' }), 3)],
        ['the answer never comes', () => answers.hang()],
        ['a page that is no JSON comes in its place', () => answers.notJson(502)],
      ];
      /** The request whose answer is lost, what the call asked, what it asks again, and how many messages there are then. */
      const rows: [failing: string, first: string[], again: string[], posts: number][] = [
        [START_THREAD, [START_THREAD], [START_THREAD, LOOK_UP, POST], 1],
        [POST, [START_THREAD, POST], [POST], 2],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const operation of ['post', 'upload'] as const) {
        for (const [failing, first, again, posts] of rows) {
          for (const [what, instead] of ways) {
            const harness = harnessFor(instead);
            const { fake, adapter } = harness;
            const thread = (await task(harness)).id;
            const from = fake.requests.length;
            fake.script(failing, answerLost(instead));

            const error = await chatFailure(sendInto(adapter, operation, thread));
            await fake.barrier();
            const between = fake.requests.length;
            await sendInto(adapter, operation, thread);

            seen.push([
              operation,
              failing,
              what,
              error.code,
              routes(fake, from).slice(0, between - from),
              routes(fake, between),
              postsIn(fake, thread),
            ]);
            expected.push([operation, failing, what, 'unavailable', first, again, posts]);
          }
        }
      }
      for (const { fake } of both) await fake.barrier();

      assert.deepEqual(seen, expected);
      assert.equal(
        both.reduce((count, { fake }) => count + fake.world.threads().length, 0),
        seen.length,
      );
    },
  );

  /** What an edit in an archived thread asks until its request fails, and what it asks when it is made again. */
  const EDITED = [
    { first: [EDIT], again: [EDIT, OPEN_AGAIN, EDIT] },
    { first: [EDIT, OPEN_AGAIN], again: [EDIT, OPEN_AGAIN, EDIT] },
    { first: [EDIT, OPEN_AGAIN, EDIT], again: [EDIT] },
  ];

  /**
   * Answer one request of the next edit in an archived thread in the stand-in's place: its first
   * edit, the opening of the thread, or the edit that is made once more. Returns the function
   * that takes the answer back.
   */
  function answerEdit(fake: FakeDiscord, nth: number, responder: Responder): () => void {
    if (nth === 1) {
      fake.script(OPEN_AGAIN, responder);
      return () => {};
    }
    let edits = 0;
    return fake.handle(EDIT, (request, next) => {
      edits += 1;
      return edits === (nth === 0 ? 1 : 2) ? responder(request, next) : next();
    });
  }

  /** A card of the bot in a thread it has learned, another message of the bot beside it, and the thread archived. */
  async function archivedCard(harness: Harness): Promise<{ shown: MessageRef; beside: MessageRef }> {
    const { fake, adapter } = harness;
    const thread = (await task(harness)).id;
    const shown = await adapter.chat.post(threadOf(thread), card(APPROVAL));
    const beside = await adapter.chat.post(threadOf(thread), markdown('untouched'));
    fake.owner.archive(thread);
    await delivered(fake);
    return { shown, beside };
  }

  for (const nth of [0, 1, 2]) {
    it(
      `ends an edit in an archived thread with what its request ${nth + 1} of 3 is answered with, and can be made again`,
      LIMIT,
      async (t) => {
        const { both, harnessFor } = await patientAndQuick(t);
        const { first, again } = EDITED[nth] ?? { first: [], again: [] };
        const seen: unknown[][] = [];
        const expected: unknown[][] = [];

        for (const ending of ENDINGS) {
          // This code does not end the first edit: it says that the thread is archived, and the thread is opened.
          if (nth === 0 && ending.what === 'the code 50083') continue;
          const harness = harnessFor(ending.answer);
          const { fake, adapter } = harness;
          const { shown, beside } = await archivedCard(harness);
          const from = fake.requests.length;
          const takeBack = answerEdit(fake, nth, ending.answer);

          const error = await chatFailure(adapter.chat.update(shown, markdown('Approved.')));
          takeBack();
          await fake.barrier();
          const between = fake.requests.length;
          const meanwhile = messageOf(fake, idOf(shown)).content;
          await adapter.chat.update(shown, markdown('Approved.'));

          seen.push([
            ending.what,
            error.code,
            error.retryAfterMs,
            routes(fake, from).slice(0, between - from),
            routes(fake, between),
            meanwhile,
            messageOf(fake, idOf(shown)).content,
            messageOf(fake, idOf(beside)).content,
          ]);
          expected.push([
            ending.what,
            ending.means,
            ending.retryAfterMs,
            first,
            again,
            '**Approval needed**\nRun the tests',
            'Approved.',
            'untouched',
          ]);
        }
        for (const { fake } of both) await fake.barrier();

        assert.deepEqual(seen, expected);
        assert.deepEqual(
          both.flatMap(({ fake }) => fake.pendingScripts()),
          [],
        );
      },
    );
  }

  it(
    'makes an edit in an archived thread again without harm when an answer was lost: the one message is changed, and no other',
    LIMIT,
    async (t) => {
      const { harnessFor } = await patientAndQuick(t);
      const ways: [what: string, instead: () => FakeResponse][] = [
        ['the connection is reset', () => answers.reset()],
        ['the answer never comes', () => answers.hang()],
      ];
      /** The request whose answer is lost, what the call asked, and what the message holds when the call has failed. */
      const rows: [nth: number, first: string[], meanwhile: string][] = [
        [1, [EDIT, OPEN_AGAIN], '**Approval needed**\nRun the tests'],
        [2, [EDIT, OPEN_AGAIN, EDIT], 'Approved.'],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [nth, first, meanwhile] of rows) {
        for (const [what, instead] of ways) {
          const harness = harnessFor(instead);
          const { fake, adapter } = harness;
          const { shown, beside } = await archivedCard(harness);
          const from = fake.requests.length;
          const takeBack = answerEdit(fake, nth, answerLost(instead));

          const error = await chatFailure(adapter.chat.update(shown, markdown('Approved.')));
          takeBack();
          await fake.barrier();
          const between = fake.requests.length;
          const held = messageOf(fake, idOf(shown)).content;
          await adapter.chat.update(shown, markdown('Approved.'));

          seen.push([
            nth,
            what,
            error.code,
            routes(fake, from).slice(0, between - from),
            routes(fake, between),
            held,
            messageOf(fake, idOf(shown)).content,
            messageOf(fake, idOf(beside)).content,
          ]);
          // The thread was opened by the call that failed: the call that is made again is the edit alone.
          expected.push([nth, what, 'unavailable', first, [EDIT], meanwhile, 'Approved.', 'untouched']);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  /**
   * A message of the bot in a thread below the machine channel, another message of the bot beside
   * it, and nothing of the three told to the adapter: what a state file names after a restart.
   * The thread is archived when the test says so.
   */
  function untoldCard(
    harness: Harness,
    archived: boolean,
  ): { thread: string; shown: MessageRef; beside: MessageRef } {
    const { fake } = harness;
    const { world } = fake;
    const unsaid = fake.onDispatch(() => null);
    const asked = fake.owner.post(IDS.channel, 'a task of the run before');
    world.startThreadFromMessage(IDS.channel, asked.id, world.bot, { name: 'a task of the run before' });
    const shown = world.person(IDS.bot).post(asked.id, 'Approval needed');
    const beside = world.person(IDS.bot).post(asked.id, 'untouched');
    if (archived) fake.owner.archive(asked.id);
    unsaid();
    return { thread: asked.id, shown: nameOf(shown.id, asked.id), beside: nameOf(beside.id, asked.id) };
  }

  /** The channels the requests from the `from`th on were addressed to, each once. */
  const addressed = (fake: FakeDiscord, from: number): unknown[] => [
    ...new Set(fake.requests.slice(from).map((request) => request.params.channel)),
  ];

  /**
   * What an edit in an archived thread the adapter has not learned asks until its request fails,
   * and what it asks when it is made again: a lookup that failed taught nothing, and a thread that
   * was found is not looked up a second time.
   */
  const FOUND_AND_EDITED = [
    { first: [LOOK_UP], again: [LOOK_UP, EDIT, OPEN_AGAIN, EDIT] },
    { first: [LOOK_UP, EDIT], again: [EDIT, OPEN_AGAIN, EDIT] },
    { first: [LOOK_UP, EDIT, OPEN_AGAIN], again: [EDIT, OPEN_AGAIN, EDIT] },
    { first: [LOOK_UP, EDIT, OPEN_AGAIN, EDIT], again: [EDIT] },
  ];

  for (const nth of [0, 1, 2, 3]) {
    it(
      `ends an edit in an archived thread it has not learned with what its request ${nth + 1} of 4 is answered with, and can be made again`,
      LIMIT,
      async (t) => {
        const { both, harnessFor } = await patientAndQuick(t, { threadsUnsaid: true });
        const { first, again } = FOUND_AND_EDITED[nth] ?? { first: [], again: [] };
        const seen: unknown[][] = [];
        const expected: unknown[][] = [];

        for (const ending of ENDINGS) {
          // This code does not end the first edit: it says that the thread is archived, and the thread is opened.
          if (nth === 1 && ending.what === 'the code 50083') continue;
          const harness = harnessFor(ending.answer);
          const { fake, adapter } = harness;
          const { thread, shown, beside } = untoldCard(harness, true);
          const from = fake.requests.length;
          const posted = botPosts(fake).length;
          if (nth === 0) fake.script(LOOK_UP, ending.answer);
          const takeBack = nth === 0 ? () => {} : answerEdit(fake, nth - 1, ending.answer);

          const error = await chatFailure(adapter.chat.update(shown, markdown('Approved.')));
          takeBack();
          await fake.barrier();
          const between = fake.requests.length;
          const meanwhile = messageOf(fake, idOf(shown)).content;
          await adapter.chat.update(shown, markdown('Approved.'));

          seen.push([
            ending.what,
            error.code,
            error.retryAfterMs,
            routes(fake, from).slice(0, between - from),
            routes(fake, between),
            meanwhile,
            messageOf(fake, idOf(shown)).content,
            messageOf(fake, idOf(beside)).content,
            // Every request went to the thread, and nothing was posted.
            addressed(fake, from),
            botPosts(fake).length - posted,
          ]);
          expected.push([
            ending.what,
            ending.means,
            ending.retryAfterMs,
            first,
            again,
            'Approval needed',
            'Approved.',
            'untouched',
            [thread],
            0,
          ]);
        }
        for (const { fake } of both) await fake.barrier();

        assert.deepEqual(seen, expected);
        assert.deepEqual(
          both.flatMap(({ fake }) => fake.pendingScripts()),
          [],
        );
      },
    );
  }

  /** The same for a reaction in a thread the adapter has not learned. */
  const FOUND_AND_REACTED = [
    { first: [LOOK_UP], again: [LOOK_UP, REACT] },
    { first: [LOOK_UP, REACT], again: [REACT] },
  ];

  for (const [nth, failing] of [LOOK_UP, REACT].entries()) {
    it(
      `ends a reaction in a thread it has not learned with what its request ${nth + 1} of 2 is answered with, and can be made again`,
      LIMIT,
      async (t) => {
        const { both, harnessFor } = await patientAndQuick(t, { threadsUnsaid: true });
        const { first, again } = FOUND_AND_REACTED[nth] ?? { first: [], again: [] };
        const seen: unknown[][] = [];
        const expected: unknown[][] = [];

        for (const ending of ENDINGS) {
          const harness = harnessFor(ending.answer);
          const { fake, adapter } = harness;
          const { thread, shown, beside } = untoldCard(harness, false);
          const from = fake.requests.length;
          const posted = botPosts(fake).length;
          fake.script(failing, ending.answer);

          const error = await chatFailure(adapter.chat.react(shown, 'eyes'));
          await fake.barrier();
          const between = fake.requests.length;
          const meanwhile = [...messageOf(fake, idOf(shown)).reactions.keys()];
          await adapter.chat.react(shown, 'eyes');

          seen.push([
            ending.what,
            error.code,
            error.retryAfterMs,
            routes(fake, from).slice(0, between - from),
            routes(fake, between),
            meanwhile,
            [...messageOf(fake, idOf(shown)).reactions.keys()],
            [...messageOf(fake, idOf(beside)).reactions.keys()],
            addressed(fake, from),
            botPosts(fake).length - posted,
            [messageOf(fake, idOf(shown)).content, messageOf(fake, idOf(beside)).content],
          ]);
          expected.push([
            ending.what,
            ending.means,
            ending.retryAfterMs,
            first,
            again,
            [],
            [EYES],
            [],
            [thread],
            0,
            ['Approval needed', 'untouched'],
          ]);
        }
        for (const { fake } of both) await fake.barrier();

        assert.deepEqual(seen, expected);
        assert.deepEqual(
          both.flatMap(({ fake }) => fake.pendingScripts()),
          [],
        );
      },
    );
  }

  /**
   * A post, or a file, into a thread whose name Discord refuses, by the request that fails: what
   * the call asks until then, and what it asks when it is made again. Where the thread is `there`,
   * somebody started it meanwhile and Discord judged the name first: the second start is answered
   * with 160004, and the lookup follows.
   */
  const RENAMED: { failing: string; there: boolean; first: string[]; again: string[] }[] = [
    {
      failing: 'the start under the word for a task',
      there: false,
      first: [START_THREAD, START_THREAD],
      again: [START_THREAD, START_THREAD, POST],
    },
    {
      failing: 'the lookup',
      there: true,
      first: [START_THREAD, START_THREAD, LOOK_UP],
      // The stand-in says that the thread is there before it looks at the name.
      again: [START_THREAD, LOOK_UP, POST],
    },
    {
      failing: 'the post behind the two starts',
      there: false,
      first: [START_THREAD, START_THREAD, POST],
      again: [POST],
    },
    {
      failing: 'the post behind the lookup',
      there: true,
      first: [START_THREAD, START_THREAD, LOOK_UP, POST],
      again: [POST],
    },
  ];

  for (const operation of ['post', 'upload'] as const) {
    for (const { failing, there, first, again } of RENAMED) {
      it(
        `ends a ${operation === 'post' ? 'post' : 'file'} into a thread whose name Discord refuses with what ${failing} is answered with, and can be made again`,
        LIMIT,
        async (t) => {
          const { both, harnessFor } = await patientAndQuick(t, { threadsUnsaid: true });
          const failed = first.at(-1) ?? '';
          const seen: unknown[][] = [];
          const expected: unknown[][] = [];
          // Where the thread is not there, the stand-in refuses the first line as a name every time.
          if (!there) for (const { fake } of both) fake.world.blockedTitleWords = ['build'];

          for (const ending of ENDINGS) {
            // This code does not end the second start: it says that there is a thread, and the lookup follows.
            if (failed === START_THREAD && ending.what === 'the code 160004') continue;
            const harness = harnessFor(ending.answer);
            const { fake, adapter } = harness;
            const thread = (await task(harness, 'fix the build')).id;
            if (there) {
              // The stand-in would say that the thread is there before it looks at the name.
              fake.owner.startThread(thread, 'the owner started it');
              fake.script(START_THREAD, () => answers.error(400, 200_001));
            } else if (failed === START_THREAD) {
              fake.script(START_THREAD, (_request, next) => next());
            }
            fake.script(failed, ending.answer);
            const from = fake.requests.length;

            const error = await chatFailure(sendInto(adapter, operation, thread));
            await fake.barrier();
            const between = fake.requests.length;
            await sendInto(adapter, operation, thread);

            const started = fake.requests
              .slice(from)
              .filter((request) => request.route === START_THREAD)
              .map((request) => (request.body as Json).name);
            seen.push([
              ending.what,
              error.code,
              error.retryAfterMs,
              routes(fake, from).slice(0, between - from),
              routes(fake, between),
              started,
              fake.world.channels.get(thread)?.name,
              postsIn(fake, thread),
            ]);
            expected.push([
              ending.what,
              ending.means,
              ending.retryAfterMs,
              first,
              again,
              // The first line is offered first, and the word for a task behind it, each time a thread is started.
              again.filter((route) => route === START_THREAD).length === 2
                ? ['fix the build', UNNAMED_THREAD, 'fix the build', UNNAMED_THREAD]
                : again.includes(START_THREAD)
                  ? ['fix the build', UNNAMED_THREAD, 'fix the build']
                  : ['fix the build', UNNAMED_THREAD],
              there ? 'the owner started it' : UNNAMED_THREAD,
              1,
            ]);
          }
          for (const { fake } of both) await fake.barrier();

          assert.deepEqual(seen, expected);
          assert.deepEqual(
            both.flatMap(({ fake }) => fake.pendingScripts()),
            [],
          );
          // Each message got its one thread, and nothing was started besides.
          assert.equal(
            both.reduce((count, { fake }) => count + fake.world.threads().length, 0),
            seen.length,
          );
        },
      );
    }
  }
});

// ----------------------------------------------------------------------------- refused before any request

/**
 * What can stand as the place of a call and is none: a place for a post and a file, and the
 * name of a message for an edit and a reaction. A place is the machine channel, a thread below
 * it, or a message of one of them, and nothing else.
 */
const OUTSIDE: [what: string, target: unknown, ref: unknown][] = [
  [
    'another channel of the server',
    { channel: IDS.otherChannel },
    { channel: IDS.otherChannel, ts: made(1) },
  ],
  [
    'a thread that is named below another channel',
    { channel: IDS.otherChannel, threadTs: made(1) },
    { channel: IDS.otherChannel, ts: `${made(1)}:${made(2)}` },
  ],
  ['the owner, who is a user', { channel: IDS.owner }, { channel: IDS.owner, ts: made(1) }],
  ['the server', { channel: IDS.guild }, { channel: IDS.guild, ts: made(1) }],
  ['the name of a channel', { channel: '#machine-one' }, { channel: '#machine-one', ts: made(1) }],
  [
    'the machine channel behind a space',
    { channel: ` ${IDS.channel}` },
    { channel: ` ${IDS.channel}`, ts: made(1) },
  ],
  ['no channel', {}, { ts: made(1) }],
  ['nothing', undefined, undefined],
  [
    'a thread that is the machine channel itself',
    { channel: IDS.channel, threadTs: IDS.channel },
    { channel: IDS.channel, ts: `${IDS.channel}:${made(1)}` },
  ],
  [
    'a thread that is no id',
    { channel: IDS.channel, threadTs: 'general' },
    { channel: IDS.channel, ts: `general:${made(1)}` },
  ],
  [
    'a message that is named as Slack names one',
    { channel: IDS.channel, threadTs: '1700000000.000001' },
    { channel: IDS.channel, ts: '1700000000.000001' },
  ],
  [
    'a message below a thread below a thread',
    { channel: IDS.channel, threadTs: `${made(1)}:${made(2)}` },
    { channel: IDS.channel, ts: `${made(1)}:${made(2)}:${made(3)}` },
  ],
];

describe('Discord adapter: refused before any request', () => {
  const NO_PLACE = 'the place is outside the machine channel and its threads';
  const limits = discordProfile.limits;

  /** One call of `operation` for a place that is handed in as it is. */
  function attemptAt(
    adapter: DiscordAdapter,
    operation: Operation,
    target: unknown,
    ref: unknown,
  ): Promise<unknown> {
    switch (operation) {
      case 'post':
        return adapter.chat.post(target as PostTarget, markdown('the answer'));
      case 'update':
        return adapter.chat.update(ref as MessageRef, markdown('the answer'));
      case 'react':
        return adapter.chat.react(ref as MessageRef, 'eyes');
      case 'upload':
        return adapter.chat.upload(target as PostTarget, { name: 'answer.md', content: 'the answer' });
    }
  }

  it(
    'refuses a call for a place outside the machine channel and its threads, in each call',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      await adapter.start();
      const from = fake.requests.length;
      const seen: [string, Operation, ChatErrorCode, string][] = [];

      for (const [what, target, ref] of OUTSIDE) {
        for (const operation of EVERY) {
          const error = await chatFailure(attemptAt(adapter, operation, target, ref));
          seen.push([what, operation, error.code, error.message]);
        }
      }
      await fake.barrier();

      assert.deepEqual(
        seen,
        OUTSIDE.flatMap(([what]) => EVERY.map((operation) => [what, operation, 'rejected', NO_PLACE])),
      );
      assert.deepEqual(paths(fake, from), [], 'a request was made for a call that was refused');
    },
  );

  it('names the place first when more than the place is wrong', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const user = { channel: IDS.owner, ts: made(1) };
    const unfit = markdown(' ');
    const noFile = { name: '', content: '' };

    const errors = [
      await chatFailure(adapter.chat.post(user, unfit)),
      await chatFailure(adapter.chat.update(user, unfit)),
      await chatFailure(adapter.chat.react(user, 'thumbsup')),
      await chatFailure(adapter.chat.upload(user, noFile)),
    ];
    await fake.barrier();

    assert.ok(outgoingProblem(unfit, limits) !== undefined && fileProblem(noFile, limits) !== undefined);
    assert.deepEqual(
      errors.map((error) => [error.code, error.message]),
      errors.map(() => ['rejected', NO_PLACE]),
    );
    assert.equal(fake.requests.length, 0, 'a request was made for a call that was refused');
  });

  it(
    'refuses a message the chat profile of Discord has no room for, for the reason the profile gives',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const own = await adapter.chat.post(TOP, markdown('working on it'));
      const from = fake.requests.length;
      const lines = Array.from({ length: limits.card.lines }, (_, index) => `step ${index + 1}`);
      const unfit: Outgoing[] = [
        markdown('x'.repeat(limits.markdownLength + 1)),
        markdown(' \n'),
        card({ fallback: 'status', lines: [...lines, 'one line too many'] }),
        card({ fallback: 'status', lines: ['x'.repeat(limits.card.lineLength + 1)] }),
        card({ fallback: 'status', lines: [], code: 'x'.repeat(limits.card.codeLength + 1) }),
        card({ fallback: ' ', lines }),
        // Discord has no dialog that asks before a click is delivered.
        card({
          fallback: 'status',
          lines: [],
          buttons: [
            {
              actionId: 'go',
              value: 'v',
              label: 'Go',
              confirm: {
                title: 'Switch to auto?',
                text: 'Edits run without asking.',
                confirm: 'Switch',
                deny: 'Cancel',
              },
            },
          ],
        }),
      ];
      const seen: [ChatErrorCode, string][] = [];
      const expected: [ChatErrorCode, string][] = [];

      for (const message of unfit) {
        const problem = outgoingProblem(message, limits);
        assert.ok(problem !== undefined, 'this message was meant not to fit');
        const posted = await chatFailure(adapter.chat.post(TOP, message));
        const updated = await chatFailure(adapter.chat.update(own, message));
        seen.push([posted.code, posted.message], [updated.code, updated.message]);
        expected.push(['rejected', problem], ['rejected', problem]);
      }
      await fake.barrier();
      const sentWhileUnfit = fake.requests.length - from;
      // A message that is exactly as large as it may be is sent.
      await adapter.chat.post(TOP, markdown('x'.repeat(limits.markdownLength)));
      await adapter.chat.update(own, card({ fallback: 'status', lines }));

      assert.deepEqual(seen, expected);
      assert.equal(sentWhileUnfit, 0);
      assert.deepEqual(routes(fake, from), [POST, EDIT]);
    },
  );

  it(
    'refuses a card that cannot be laid out as one text, for the reason the conversion gives',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const rows: [message: Outgoing, reason: string][] = [
        [card({ fallback: 'status', header: 'two\nlines', lines: [] }), 'card header holds a line break'],
        [
          card({ fallback: 'status', lines: ['an `open backtick'], code: 'npm test' }),
          'card line 1 holds a backtick above the code that does not open or close inline code',
        ],
        [
          card({
            fallback: 'status',
            lines: [],
            buttons: [{ actionId: 'go|now', value: 'v', label: 'Go' }],
          }),
          'button 1 cannot be written as a custom_id',
        ],
      ];
      const seen: [ChatErrorCode, string][] = [];

      for (const [message] of rows) {
        assert.equal(
          outgoingProblem(message, limits),
          undefined,
          'the chat profile itself has room for this',
        );
        const error = await chatFailure(adapter.chat.post(TOP, message));
        seen.push([error.code, error.message]);
      }
      await fake.barrier();

      assert.deepEqual(
        seen,
        rows.map(([, reason]) => ['rejected', reason]),
      );
      assert.equal(fake.requests.length, 0);
    },
  );

  it('refuses a file that cannot be shared, for the reason fileProblem gives', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    type File = { name: string; content: string; title?: string };
    const good: File = { name: 'answer.md', content: 'the answer' };
    const unfit: [what: string, file: unknown][] = [
      ['no name', { ...good, name: '' }],
      ['a blank name', { ...good, name: ' \t' }],
      [
        'a name that is one character too long',
        { ...good, name: `${'a'.repeat(limits.fileNameLength - 2)}.md` },
      ],
      ['a path', { ...good, name: 'notes/answer.md' }],
      ['a name with a line break', { ...good, name: 'answer\n.md' }],
      ['no content', { ...good, content: '' }],
      ['content that is not text', { ...good, content: 7 }],
      ['a title that is not text', { ...good, title: 7 }],
      ['no file at all', undefined],
    ];
    const seen: [string, ChatErrorCode, string][] = [];
    const expected: typeof seen = [];

    for (const [what, file] of unfit) {
      const problem = fileProblem(file as File, limits);
      assert.ok(problem !== undefined, `${what} was meant to be refused`);
      const error = await chatFailure(adapter.chat.upload(TOP, file as File));
      seen.push([what, error.code, error.message]);
      expected.push([what, 'rejected', problem]);
    }
    await fake.barrier();
    const sentWhileUnfit = fake.requests.length;
    // A file whose name is exactly as long as it may be is sent.
    const longest: File = { ...good, name: `${'a'.repeat(limits.fileNameLength - 3)}.md` };
    await adapter.chat.upload(TOP, longest);

    assert.deepEqual(seen, expected);
    assert.equal(sentWhileUnfit, 0, 'a request was made for a file that was refused');
    assert.equal(fileProblem(longest, limits), undefined);
    assert.equal(fake.calls(POST)[0]?.files[0]?.filename, longest.name);
  });

  it('refuses a reaction the bridge does not use', LIMIT, async (t) => {
    const { fake, adapter } = await setup(t);
    const own = await adapter.chat.post(TOP, markdown('working on it'));
    const from = fake.requests.length;
    const names = ['thumbsup', '+1', 'Eyes', 'eyes ', ':+1::skin-tone-2:', EYES, ''];
    const seen: [string, ChatErrorCode, string][] = [];

    for (const name of names) {
      const error = await chatFailure(adapter.chat.react(own, name));
      seen.push([name, error.code, error.message]);
    }
    await fake.barrier();

    assert.deepEqual(
      seen,
      names.map((name) => [name, 'rejected', 'the reaction is none the bridge uses']),
    );
    assert.deepEqual(paths(fake, from), []);
  });

  it(
    'sends nothing for a thread until it has learned who the bot is: only the machine channel can be used before it is started',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const source = fake.owner.post(IDS.channel, 'a task');

      const post = await chatFailure(adapter.chat.post(threadOf(source.id), markdown('on it')));
      const file = await chatFailure(
        adapter.chat.upload(threadOf(source.id), { name: 'answer.md', content: 'x' }),
      );
      await fake.barrier();
      const sentForTheThread = fake.requests.length;
      await adapter.chat.post(TOP, markdown('the bridge is up'));
      await adapter.chat.react(nameOf(source.id), 'eyes');

      assert.deepEqual(
        [post, file].map((error) => [error.code, error.message]),
        [
          ['unavailable', 'the adapter has not learned who the bot is yet, so it can read no channel'],
          ['unavailable', 'the adapter has not learned who the bot is yet, so it can read no channel'],
        ],
      );
      assert.equal(sentForTheThread, 0);
      assert.deepEqual(routes(fake), [POST, REACT]);
    },
  );

  it(
    'looks no thread up for an edit or a reaction until it has learned who the bot is, and finds a thread that was archived when it started for what the outbox still sends after stop()',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter } = harness;
      // A thread of the run before with a card of the bot in it. It is archived, so the server does not list it.
      const { thread, shown } = earlierTask(fake);
      fake.owner.archive(thread);
      const card = nameOf(shown.id, thread);

      const edit = await chatFailure(adapter.chat.update(card, markdown('Approved.')));
      const reaction = await chatFailure(adapter.chat.react(card, 'eyes'));
      await fake.barrier();
      const askedBeforeTheStart = fake.requests.length;
      await adapter.start();
      await adapter.stop();
      const from = fake.requests.length;
      await adapter.chat.update(card, markdown('Approved.'));
      await adapter.chat.react(card, 'eyes');

      assert.deepEqual(
        [edit, reaction].map((error) => [error.code, error.message]),
        [
          ['unavailable', 'the adapter has not learned who the bot is yet, so it can read no channel'],
          ['unavailable', 'the adapter has not learned who the bot is yet, so it can read no channel'],
        ],
      );
      assert.equal(askedBeforeTheStart, 0);
      // The lookup, the edit that finds the thread archived, the opening, the edit once more; then the reaction alone.
      assert.deepEqual(routes(fake, from), [LOOK_UP, EDIT, OPEN_AGAIN, EDIT, REACT]);
      assert.equal(messageOf(fake, shown.id).content, 'Approved.');
      assert.deepEqual([...messageOf(fake, shown.id).reactions.keys()], [EYES]);
    },
  );
});

// ----------------------------------------------------------------------------- lifecycle

describe('Discord adapter: lifecycle', () => {
  it(
    'reconnects after the socket drops, reports disconnected, then connected, and hands on once what happened meanwhile',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, states } = harness;
      await adapter.start();
      await task(harness, 'before the drop');

      fake.cutConnection();
      fake.owner.post(IDS.channel, 'while it was away');
      assert.equal(await states.reach(3), true, 'the adapter did not reconnect');
      await task(harness, 'after the drop');

      assert.deepEqual(states.items, ['connected', 'disconnected', 'connected']);
      assert.deepEqual(textsOf(harness), ['before the drop', 'while it was away', 'after the drop']);
      assert.equal(fake.connections.length, 2);
      assert.equal(fake.identifies.length, 1);
      assert.deepEqual(
        fake.resumes.map((resume) => resume.outcome),
        ['resumed'],
      );
    },
  );

  it(
    'does not report its own stop() as a disconnect, closes the session, and hands nothing on afterwards',
    LIMIT,
    async (t) => {
      const { fake, adapter, states, inbound } = await setup(t);
      await adapter.start();

      const stopping = adapter.stop();
      fake.owner.post(IDS.channel, 'written while it stops');
      await stopping;
      const closed = await fake.waitForNoConnections();
      fake.owner.post(IDS.channel, 'written after it stopped');
      await fake.barrier();

      assert.equal(closed, true);
      assert.deepEqual(states.items, ['connected']);
      assert.deepEqual(inbound.items, []);
      assert.deepEqual(
        fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
        [[1000, 'client']],
      );
    },
  );

  it(
    'lets a lookup it has under way finish, resolves after it, and hands nothing on that waited for it',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, log } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      const answer = fake.hold(LOOK_UP);
      fake.owner.post(thread.id, 'one');
      const lookup = (await fake.waitForCalls(LOOK_UP, 2))?.at(-1);
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      assert.equal(await fake.waitForNoConnections(), true);
      await fake.barrier();
      const whileUnderWay = stopped;
      answer();
      await stopping;
      await fake.barrier();

      assert.equal(whileUnderWay, false, 'stop() resolved while a request of the adapter was under way');
      // The request was answered: nothing cut it off.
      assert.deepEqual([lookup?.responded, lookup?.abandonedAt], [200, undefined]);
      assert.deepEqual(textsOf(harness), ['a task', 'a task']);
      assert.equal(log.count(/could not be looked up/), 0);
    },
  );

  it(
    'lets the acknowledgement of a click finish, and does not hand the click on once it is stopped',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const shown = await adapter.chat.post(TOP, card(APPROVAL));
      const answer = fake.hold(ROUTES.interactionCallback);
      const click = fake.owner.click(idOf(shown), APPROVE);
      const callback = (await fake.waitForCalls(ROUTES.interactionCallback, 1))?.[0];

      let stopped = false;
      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      assert.equal(await fake.waitForNoConnections(), true);
      await fake.barrier();
      const whileUnderWay = stopped;
      answer();
      await stopping;
      await fake.barrier();

      assert.equal(whileUnderWay, false, 'stop() resolved while a request of the adapter was under way');
      assert.deepEqual([callback?.responded, callback?.abandonedAt], [204, undefined]);
      assert.equal(
        fake.world.interactions.get(click.id)?.answered?.type,
        CALLBACK_TYPE.DEFERRED_UPDATE_MESSAGE,
      );
      assert.equal(inbound.items.filter(isAction).length, 0);
    },
  );

  it(
    'resolves when a request it has under way has run out of its time, and not before: within the time of one request',
    LIMIT,
    async (t) => {
      const bound = 400;
      const harness = await setup(t, { threadsUnsaid: true, adapter: { requestTimeoutMs: bound } });
      const { fake, adapter, log } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      fake.script(LOOK_UP, () => answers.hang());
      fake.owner.post(thread.id, 'one');
      const lookup = (await fake.waitForCalls(LOOK_UP, 2))?.at(-1);
      assert.ok(lookup !== undefined);

      await adapter.stop();
      const stoppedAt = fake.now();
      await fake.until(() => lookup.abandonedAt);

      // The request ended at its deadline, not at the stop, and the stop waited for that and no longer.
      const lasted = (lookup.abandonedAt ?? 0) - lookup.t;
      assert.ok(lasted >= bound - 50, `the request was given up after ${lasted} ms`);
      assert.ok(
        stoppedAt - lookup.t >= bound - 50,
        `stop() resolved ${stoppedAt - lookup.t} ms after the request began`,
      );
      assert.ok(stoppedAt - lookup.t <= bound + 1000, `stop() took ${stoppedAt - lookup.t} ms`);
      // What waited for the lookup went with the stop: the log does not ask anybody to write it again.
      assert.equal(log.count(/could not be looked up/), 0);
    },
  );

  it(
    'rejects a start that is stopped while it asks: the question in flight is the last one, and nothing is opened',
    LIMIT,
    async (t) => {
      const { fake, adapter, states } = await setup(t);
      const answer = fake.hold(ROUTES.currentUser);
      const starting = rejection(adapter.start());
      const question = (await fake.waitForCalls(ROUTES.currentUser))?.[0];
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      await fake.barrier();
      const whileAsking = stopped;
      answer();
      const error = await starting;
      await stopping;
      await fake.barrier();

      assert.equal(String(error), 'Error: the Discord adapter was stopped');
      assert.equal(whileAsking, false, 'stop() resolved while the question was under way');
      assert.equal(question?.responded, 200);
      assert.deepEqual(paths(fake), ['GET /users/@me']);
      assert.equal(fake.connections.length, 0);
      assert.deepEqual(states.items, []);
    },
  );

  it('opens nothing when it is stopped while it asks its last question', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    const answer = fake.hold(ROUTES.channel);
    const starting = rejection(adapter.start());
    await fake.waitForCalls(ROUTES.channel);

    const stopping = adapter.stop();
    answer();
    const error = await starting;
    await stopping;
    await fake.barrier();

    assert.equal(String(error), 'Error: the Discord adapter was stopped');
    assert.deepEqual(paths(fake), [
      'GET /users/@me',
      'GET /applications/@me',
      `GET /channels/${IDS.channel}`,
    ]);
    assert.equal(fake.connections.length, 0);
    assert.deepEqual(states.items, []);
  });

  it('begins no wait when it is stopped while a question that fails is under way', LIMIT, async (t) => {
    // A clock that never moves: a wait that was begun would never end.
    const clock = new ManualClock();
    const { fake, adapter, log } = await setup(t, { adapter: { clock } });
    const answer = fake.hold(ROUTES.currentUser);
    fake.script(ROUTES.currentUser, () => answers.serverError(503));
    const starting = rejection(adapter.start());
    await fake.waitForCalls(ROUTES.currentUser);

    const stopping = adapter.stop();
    answer();
    const error = await starting;
    await stopping;

    assert.equal(String(error), 'Error: the Discord adapter was stopped');
    assert.equal(clock.pending(), 0, 'a timer was left behind the stop');
    assert.equal(log.count(/the start goes on trying/), 0);
    assert.deepEqual(paths(fake), ['GET /users/@me']);
  });

  it(
    'rejects a start that is stopped while it waits to ask again, at once, and asks no more',
    LIMIT,
    async (t) => {
      // A wait far longer than this test: only a stop ends it.
      const { fake, adapter, log } = await setup(t, {
        adapter: { timing: { ...QUICK, reconnectMinMs: 60_000, reconnectMaxMs: 60_000 } },
      });
      fake.handle(ROUTES.currentUser, () => answers.serverError(503));
      const starting = rejection(adapter.start());
      await log.next(/Discord could not be asked/);
      const begun = performance.now();

      await adapter.stop();
      const error = await starting;
      const took = performance.now() - begun;
      await fake.barrier();

      assert.equal(String(error), 'Error: the Discord adapter was stopped');
      assert.ok(took < 5000, `the start went on for ${Math.round(took)} ms`);
      assert.deepEqual(paths(fake), ['GET /users/@me']);
      assert.equal(fake.connections.length, 0);
    },
  );

  it(
    'rejects a start that is stopped while the gateway connects, and closes the socket',
    LIMIT,
    async (t) => {
      const { fake, adapter, states } = await setup(t);
      fake.helloOnConnect = false;

      const starting = rejection(adapter.start());
      const opened = await fake.waitForConnections(1);
      await adapter.stop();
      const error = await starting;

      assert.equal(opened, true, 'start() never opened a socket');
      assert.equal(String(error), 'Error: the Discord adapter was stopped');
      assert.equal(await fake.waitForNoConnections(), true, 'the socket stayed open');
      assert.deepEqual(states.items, []);
      assert.equal(fake.identifies.length, 0);
    },
  );

  it('rejects a start that is stopped at the moment the gateway is connected', LIMIT, async (t) => {
    const stopper: { stop?: () => Promise<void> } = {};
    // The listener stops the adapter when it hears of the connection, which is before the start has resolved.
    const { fake, adapter } = await setup(t, { adapter: { onStatus: () => void stopper.stop?.() } });
    stopper.stop = adapter.stop;

    const error = await rejection(adapter.start());

    assert.equal(String(error), 'Error: the Discord adapter was stopped');
    assert.equal(await fake.waitForNoConnections(), true, 'the socket stayed open');
    assert.equal(fake.identifies.length, 1);
  });

  it('can be started once, whatever became of the start', LIMIT, async (t) => {
    const ALREADY = /^Error: the Discord adapter was already started$/;
    const worked = await setup(t);
    await worked.adapter.start();
    await assert.rejects(worked.adapter.start(), ALREADY);

    const refused = await setup(t);
    refused.fake.botToken = 'the-stand-in-was-given-another-token';
    await rejection(refused.adapter.start());
    refused.fake.botToken = BOT_TOKEN;
    const asked = refused.fake.requests.length;
    await assert.rejects(refused.adapter.start(), ALREADY);

    const stopped = await setup(t);
    const answer = stopped.fake.hold(ROUTES.currentUser);
    const starting = rejection(stopped.adapter.start());
    await stopped.fake.waitForCalls(ROUTES.currentUser);
    const stopping = stopped.adapter.stop();
    answer();
    await starting;
    await stopping;
    await assert.rejects(stopped.adapter.start(), ALREADY);

    await refused.fake.barrier();
    await stopped.fake.barrier();
    assert.equal(worked.fake.identifies.length, 1);
    assert.equal(refused.fake.requests.length, asked);
    assert.deepEqual(paths(stopped.fake), ['GET /users/@me']);
  });

  it(
    'does nothing when it is stopped before it was started, and gives one answer to every stop after',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);

      await adapter.stop();
      const identity = await adapter.start();
      const stops = [adapter.stop(), adapter.stop()];
      await Promise.all(stops);

      assert.equal(identity.botUserId, IDS.bot);
      assert.equal(stops[0], stops[1]);
      assert.equal(await fake.waitForNoConnections(), true);
      assert.equal(fake.connections.length, 1);
    },
  );

  it('keeps its chat usable after stop(), for what is still to be sent', LIMIT, async (t) => {
    const harness = await setup(t);
    const { fake, adapter } = harness;
    await adapter.start();
    const asked = await task(harness);
    const shown = await adapter.chat.post(threadOf(asked.id), markdown('working on it'));
    await adapter.stop();
    const from = fake.requests.length;

    const last = await adapter.chat.post(threadOf(asked.id), markdown('stopped by a restart'));
    await adapter.chat.update(shown, markdown('stopped'));
    await adapter.chat.react(nameOf(asked.id), 'eyes');
    await adapter.chat.upload(TOP, { name: 'answer.md', content: 'the answer' });

    assert.deepEqual(routes(fake, from), [POST, EDIT, REACT, POST]);
    assert.equal(last.ts.split(':')[0], asked.id);
    assert.equal(messageOf(fake, idOf(shown)).content, 'stopped');
  });

  it(
    'says once, with the reason and with what a person does about it, when the gateway ends for good while it runs, and does not connect again',
    LIMIT,
    async (t) => {
      const rows: [close: number, reason: keyof typeof REPAIRS][] = [
        [4004, 'token_refused'],
        [4014, 'intents_not_allowed'],
        [4010, 'close_code'],
        [4011, 'close_code'],
        [4012, 'close_code'],
        [4013, 'close_code'],
      ];

      for (const [close, reason] of rows) {
        const { fake, adapter, states, ends, log } = await setup(t);
        await adapter.start();

        fake.closeConnection(close);
        assert.equal(await ends.reach(1), true, `close ${close}`);
        await fake.barrier();

        assert.deepEqual(states.items, ['connected', 'disconnected'], `close ${close}`);
        assert.deepEqual(ends.items, [{ reason, closeCode: close }], `close ${close}`);
        assert.deepEqual(
          log.lines.filter((line) => line.message.startsWith('discord: ')),
          [{ level: 'error', message: ENDED, fields: { reason, closeCode: close, repair: REPAIRS[reason] } }],
          `close ${close}`,
        );
        assert.equal(fake.connections.length, 1, `close ${close}`);
        assert.equal(fake.calls(ROUTES.gatewayBot).length, 1, `close ${close}`);
        // What goes out does not need the gateway.
        await adapter.chat.post(TOP, markdown('still there'));
      }
    },
  );

  it(
    'ends for good, and says what to do, when there is no token left to resume the session with',
    LIMIT,
    async (t) => {
      let withheld = false;
      const { fake, adapter, states, ends, log } = await setup(t, {
        adapter: { token: () => (withheld ? '' : BOT_TOKEN) },
      });
      await adapter.start();

      withheld = true;
      fake.cutConnection();
      assert.equal(await ends.reach(1), true, 'the adapter did not say that it has ended');
      await fake.barrier();

      assert.deepEqual(states.items, ['connected', 'disconnected']);
      assert.deepEqual(ends.items, [{ reason: 'no_token' }]);
      assert.deepEqual(
        log.lines.filter((line) => line.message.startsWith('discord: ')),
        [{ level: 'error', message: ENDED, fields: { reason: 'no_token', repair: REPAIRS.no_token } }],
      );
      assert.deepEqual(fake.resumes, []);
    },
  );

  it(
    'ends for good only when Discord refuses the token itself where the gateway address is asked for: every other failure is tried again',
    LIMIT,
    async (t) => {
      const rows: [what: string, answer: FakeResponse, ends: boolean][] = [
        ['a 401', answers.error(401, 0, '401: Unauthorized'), true],
        ['the code 40001', answers.error(403, 40_001), true],
        ['the code 50014', answers.error(400, 50_014), true],
        ['a permission that is missing', answers.error(403, 50_013), false],
        ['a server the bot is no longer in', answers.error(403, 50_001), false],
        ['a 403 that names no reason', answers.error(403, 0, '403: Forbidden'), false],
        ['a 404', answers.error(404, 0, '404: Not Found'), false],
        ['a failure of the server', answers.serverError(500), false],
        ['a connection that is reset', answers.reset(), false],
        ['a rate limit', answers.rateLimited({ retryAfter: 0.01, header: 0.01 }), false],
        ['a page that is no JSON', answers.notJson(502), false],
      ];

      for (const [what, answer, endsForGood] of rows) {
        const { fake, adapter, states, ends } = await setup(t);
        await adapter.start();
        fake.script(ROUTES.gatewayBot, () => answer);

        // The session is over, so the client asks for the gateway address again before it identifies.
        fake.sendInvalidSession(false);
        if (endsForGood) {
          assert.equal(await ends.reach(1), true, what);
          await fake.barrier();
          assert.deepEqual(ends.items, [{ reason: 'token_refused' }], what);
          assert.deepEqual(states.items, ['connected', 'disconnected'], what);
          assert.equal(fake.identifies.length, 1, what);
          continue;
        }
        assert.equal(await states.reach(3), true, `${what}: the adapter did not connect again`);
        assert.deepEqual(states.items, ['connected', 'disconnected', 'connected'], what);
        assert.deepEqual(ends.items, [], what);
        assert.equal(fake.calls(ROUTES.gatewayBot).length, 3, what);
        assert.equal(fake.identifies.length, 2, what);
      }
    },
  );

  it(
    'ends for good when a 401 refuses the token where the gateway address is asked for, whatever its body is',
    LIMIT,
    async (t) => {
      for (const [what, answer] of EVERY_401) {
        const { fake, adapter, states, ends, log } = await setup(t);
        await adapter.start();
        fake.script(ROUTES.gatewayBot, answer);

        fake.sendInvalidSession(false);
        assert.equal(await ends.reach(1), true, `${what}: the adapter went on trying`);
        await fake.barrier();

        assert.deepEqual(ends.items, [{ reason: 'token_refused' }], what);
        assert.deepEqual(states.items, ['connected', 'disconnected'], what);
        // The address was asked for once more, and nothing was identified with a token Discord does not take.
        assert.deepEqual([fake.calls(ROUTES.gatewayBot).length, fake.identifies.length], [2, 1], what);
        assert.deepEqual(
          log.lines.filter((line) => line.message === ENDED).map((line) => line.fields),
          [{ reason: 'token_refused', repair: REPAIRS.token_refused }],
          what,
        );
      }
    },
  );

  it(
    'does not end for good when the token cannot be read for a while: it tries again and connects',
    LIMIT,
    async (t) => {
      let withheld = false;
      const { fake, adapter, states, ends, log } = await setup(t, {
        adapter: { token: () => (withheld ? '' : BOT_TOKEN) },
      });
      await adapter.start();

      withheld = true;
      fake.sendInvalidSession(false);
      const failed = await log.next(/GET \/gateway\/bot failed/);
      withheld = false;
      assert.equal(await states.reach(3), true, 'the adapter did not connect again');

      assert.deepEqual(failed?.fields, { code: 'unavailable' });
      assert.deepEqual(states.items, ['connected', 'disconnected', 'connected']);
      assert.deepEqual(ends.items, []);
      // Nothing was sent without a token.
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 2);
    },
  );

  it('hands the delay of a rate limit on to the gateway client, which waits for it', LIMIT, async (t) => {
    const { fake, adapter, states } = await setup(t);
    await adapter.start();
    // Far longer than the longest wait these tests give the gateway client between two attempts.
    fake.script(ROUTES.gatewayBot, () => answers.rateLimited({ retryAfter: 0.4, header: 0.4 }));

    fake.sendInvalidSession(false);
    assert.equal(await states.reach(3), true, 'the adapter did not connect again');

    const [, limited, again] = fake.calls(ROUTES.gatewayBot);
    assert.ok(limited !== undefined && again !== undefined);
    assert.ok(again.t - limited.t >= 400, `asked again after ${again.t - limited.t} ms`);
  });

  it(
    'waits on the clock it was handed between two attempts of the start, longer after each failure',
    LIMIT,
    async (t) => {
      const clock = new ManualClock();
      const { fake, adapter, log } = await setup(t, { adapter: { clock } });
      // The wait after each failure in a row, as the gateway client waits: at least the first, less than the second.
      const waits = [
        [QUICK.reconnectMinMs, 2 * QUICK.reconnectMinMs],
        [2 * QUICK.reconnectMinMs, 4 * QUICK.reconnectMinMs],
        [QUICK.reconnectMaxMs / 2, QUICK.reconnectMaxMs],
        [QUICK.reconnectMaxMs / 2, QUICK.reconnectMaxMs],
      ] as const;
      for (const _wait of waits) fake.script(ROUTES.currentUser, () => answers.serverError(503));
      const early: number[] = [];
      const timers: number[] = [];

      const starting = adapter.start();
      for (const [index, [atLeast, below]] of waits.entries()) {
        assert.equal(await log.reach(/Discord could not be asked/, index + 1), true, `failure ${index + 1}`);
        // The wait is one timer of the clock that was handed in. A moment before the shortest wait is
        // over nothing was asked again; when the longest is over, something was.
        timers.push(clock.pending());
        clock.advance(atLeast - 1);
        await fake.barrier();
        early.push(fake.requests.length);
        clock.advance(below - atLeast + 1);
        assert.ok(
          await fake.waitForCalls(ROUTES.currentUser, index + 2),
          `no attempt after failure ${index + 1}`,
        );
      }
      const identity = await starting;

      assert.deepEqual(
        waits.map(([atLeast, below]) => [atLeast, below]),
        [
          [20, 40],
          [40, 80],
          [50, 100],
          [50, 100],
        ],
      );
      assert.deepEqual(timers, [1, 1, 1, 1]);
      assert.deepEqual(early, [1, 2, 3, 4]);
      assert.equal(identity.botUserId, IDS.bot);
      assert.equal(fake.calls(ROUTES.currentUser).length, 5);
      // The gateway client is on the same clock: what is left there is the timer of its heartbeat.
      assert.equal(clock.pending(), 1);
    },
  );

  it('reports the wait for session starts as disconnected, once', LIMIT, async (t) => {
    const { fake, adapter, states, log } = await setup(t);
    await adapter.start();

    fake.setSessionStarts({ remaining: 0, resetAfterMs: 60_000 });
    fake.sendInvalidSession(false);
    const waiting = await log.next(/too few session starts are left/);
    await fake.barrier();

    assert.ok(waiting !== undefined, 'the client did not wait for the limit to reset');
    assert.deepEqual(states.items, ['connected', 'disconnected']);
  });

  it('logs a listener that throws by the class of its error, and goes on', LIMIT, async (t) => {
    const { fake, adapter, log } = await setup(t, {
      adapter: {
        onStatus: (status) => {
          if (status.state === 'ended') throw new RangeError('nobody is listening');
          throw new Error('the health file is not writable');
        },
      },
    });

    const identity = await adapter.start();
    fake.closeConnection(4004);
    const ended = await log.reach(/connection callback failed/, 2);

    assert.equal(identity.botUserId, IDS.bot);
    assert.deepEqual(
      log.lines.filter((line) => line.message.startsWith('discord: ')),
      [
        { level: 'error', message: 'discord: connection callback failed', fields: { error: 'Error' } },
        {
          level: 'error',
          message: ENDED,
          fields: { reason: 'token_refused', closeCode: 4004, repair: REPAIRS.token_refused },
        },
        { level: 'error', message: 'discord: connection callback failed', fields: { error: 'RangeError' } },
      ],
    );
    assert.equal(ended, true);
    assert.equal(JSON.stringify(log.lines).includes('not writable'), false);
  });

  it('does what it does also when the logger fails', LIMIT, async (t) => {
    const lines: string[] = [];
    /** A logger that fails at every line of the adapter itself, and takes those of its two clients. */
    const failing = (message: string): void => {
      lines.push(message);
      if (message.startsWith('discord: ')) throw new Error('the log is full');
    };
    const handed: string[] = [];
    const { fake, adapter } = await setup(t, {
      adapter: {
        logger: { info: failing, warn: failing, error: failing },
        onInbound: async (event) => {
          if (isMessage(event)) handed.push(event.text);
          if (isMessage(event) && event.text.startsWith('the core fails'))
            throw new Error('the state file is not writable');
        },
        onStatus: (status) => {
          if (status.state === 'connected') throw new Error('the health file is not writable');
        },
      },
    });
    // Four things the adapter has to say: the start meets a failure, a listener throws, the core
    // rejects an event, and an event cannot be read.
    fake.script(ROUTES.currentUser, () => answers.serverError(503));

    const identity = await adapter.start();
    fake.owner.post(IDS.channel, 'the core fails at this one');
    fake.dispatch('MESSAGE_CREATE', messageWith({ author: 'the owner' }));
    fake.owner.post(IDS.channel, 'handed on all the same');
    await delivered(fake);
    await fake.barrier();

    assert.equal(identity.botUserId, IDS.bot);
    assert.deepEqual(handed, ['the core fails at this one', 'handed on all the same']);
    assert.deepEqual(lines.filter((line) => line.startsWith('discord: ')).sort(), [
      'discord: Discord could not be asked; the start goes on trying',
      LOST.message,
      'discord: an event is not acted on',
      'discord: connection callback failed',
    ]);
  });

  it(
    'loses nothing and repeats nothing when the connection drops and the session is resumed, however it dropped',
    LIMIT,
    async (t) => {
      const drops: [what: string, drop: (fake: FakeDiscord) => void][] = [
        ['the connection is cut', (fake) => fake.cutConnection()],
        ['the connection is reset', (fake) => fake.cutConnection({ reset: true })],
        ['Discord asks for a reconnect', (fake) => fake.sendReconnect()],
        ['Discord calls the session invalid and lets it be resumed', (fake) => fake.sendInvalidSession(true)],
        [
          'Discord closes the connection with a code that allows a resume',
          (fake) => fake.closeConnection(4000),
        ],
      ];

      for (const [what, drop] of drops) {
        const harness = await setup(t);
        const { fake, adapter, inbound, states } = harness;
        await adapter.start();
        const asked = await task(harness, 'before the drop');
        const shown = await adapter.chat.post(threadOf(asked.id), card(APPROVAL));
        const first = fake.owner.post(asked.id, 'in the thread, before the drop');
        await delivered(fake);
        const from = fake.requests.length;

        drop(fake);
        // What happens while no connection is there: Discord keeps it for the session.
        fake.owner.edit(asked, 'before the drop, changed');
        fake.owner.post(asked.id, 'in the thread, meanwhile');
        const other = fake.owner.post(IDS.channel, 'at the top, meanwhile');
        fake.owner.remove(first);
        const click = fake.owner.click(idOf(shown), APPROVE);
        const begun = fake.owner.startThread(other, 'a second task');
        fake.owner.post(begun.id, 'in a new thread, meanwhile');
        assert.equal(await states.reach(3), true, `${what}: the adapter did not reconnect`);
        await task(harness, 'after the drop');
        const action = await inbound.next(isAction);
        // A dispatch the adapter took before the drop comes once more, under its sequence number.
        const taken = fake.sent.find(
          (frame) => frame.name === 'MESSAGE_CREATE' && (frame.d as Json).id === asked.id,
        );
        fake.sendRaw(JSON.stringify({ op: OP.DISPATCH, t: taken?.name, s: taken?.s, d: taken?.d }));
        await delivered(fake);
        await fake.barrier();

        // Everything the owner did, once, in the order it happened.
        assert.deepEqual(
          inbound.items
            .filter(isMessage)
            .filter((event) => event.userId === IDS.owner)
            .map((event) => [event.subtype, event.text]),
          [
            [undefined, 'before the drop'],
            [undefined, 'in the thread, before the drop'],
            ['message_changed', 'before the drop, changed'],
            [undefined, 'in the thread, meanwhile'],
            [undefined, 'at the top, meanwhile'],
            ['message_deleted', ''],
            ['type_18', 'a second task'],
            [undefined, 'in a new thread, meanwhile'],
            [undefined, 'after the drop'],
          ],
          what,
        );
        assert.equal(action?.actionTs, click.id, what);
        assert.deepEqual(
          inbound.items.filter(isAction).map((event) => event.actionTs),
          [click.id],
          what,
        );
        // The click was acknowledged once, and nothing else was asked: no thread had to be looked up.
        assert.deepEqual(routes(fake, from), [ROUTES.interactionCallback], what);
        assert.deepEqual(states.items, ['connected', 'disconnected', 'connected'], what);
        assert.deepEqual(
          [fake.identifies.length, fake.resumes.map((resume) => resume.outcome)],
          [1, ['resumed']],
          what,
        );
      }
    },
  );

  it(
    'starts a new session when the old one cannot be resumed: what happened in between does not come, what follows does, and the open threads are learned again',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, states } = harness;
      await adapter.start();
      // More events than the new session will have sent when the owner writes again: the new
      // session counts from one, and takes numbers again that the old one has used.
      const before = Array.from({ length: 12 }, (_, index) => `before ${index + 1}`);
      for (const text of before) fake.owner.post(IDS.channel, text);
      await delivered(fake);
      const from = fake.requests.length;

      fake.sendInvalidSession(false);
      // Discord keeps nothing for a session that is over: nobody is sent this.
      const missed = fake.owner.post(IDS.channel, 'while no session ran');
      const begun = fake.owner.startThread(missed, 'a task nobody heard of');
      assert.equal(await states.reach(3), true, 'the adapter did not connect again');
      fake.owner.post(begun.id, 'in a thread that was started meanwhile');
      await task(harness, 'after');
      await fake.barrier();

      assert.deepEqual(textsOf(harness), [...before, 'in a thread that was started meanwhile', 'after']);
      // The new session lists the thread: the adapter asked for the gateway address, and for no channel.
      assert.deepEqual(paths(fake, from), ['GET /gateway/bot']);
      assert.deepEqual([fake.identifies.length, fake.resumes.length], [2, 0]);
      assert.deepEqual(states.items, ['connected', 'disconnected', 'connected']);
    },
  );

  it(
    'hands a click on once when its acknowledgement is under way while the connection drops and the session is resumed',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, states } = harness;
      await adapter.start();
      const shown = await adapter.chat.post(TOP, card(APPROVAL));
      const answer = fake.hold(ROUTES.interactionCallback);
      const click = fake.owner.click(idOf(shown), APPROVE);
      await fake.waitForCalls(ROUTES.interactionCallback, 1);

      fake.cutConnection();
      assert.equal(await states.reach(3), true, 'the adapter did not reconnect');
      await delivered(fake);
      const whileAcknowledging = inbound.items.filter(isAction).length;
      answer();
      const action = await inbound.next(isAction);
      await delivered(fake);
      await fake.barrier();

      assert.equal(whileAcknowledging, 0);
      assert.equal(action?.actionTs, click.id);
      assert.deepEqual(
        inbound.items.filter(isAction).map((event) => event.actionTs),
        [click.id],
      );
      assert.equal(fake.calls(ROUTES.interactionCallback).length, 1);
    },
  );

  it(
    'does not hand on a click that was made while the connection was away and whose time was over when the session was resumed',
    LIMIT,
    async (t) => {
      let now = 1_800_000_000_000;
      const harness = await setup(t, { fake: { now: () => now } });
      const { fake, adapter, inbound, states, log } = harness;
      await adapter.start();
      const shown = await adapter.chat.post(TOP, card(APPROVAL));
      await delivered(fake);

      fake.cutConnection();
      const click = fake.owner.click(idOf(shown), APPROVE);
      // The three seconds Discord gives a click are over before the session is resumed.
      now += fake.world.interactionDeadlineMs + 1;
      const line = await log.next(/a click could not be acknowledged/);
      assert.equal(await states.reach(3), true, 'the adapter did not reconnect');
      await fake.barrier();

      assert.equal(line?.message, LOST.unacknowledged);
      assert.match(String(line?.fields?.failure), /code 10062/);
      assert.equal(inbound.items.filter(isAction).length, 0);
      assert.deepEqual(
        fake.world.interactions.get(click.id)?.refused.map((refusal) => refusal.code),
        [10062],
      );
    },
  );

  it(
    'hands nothing on, asks nothing and says nothing of the connection for what arrives between stop() and its end',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { adapter: { timing: { ...QUICK, closeTimeoutMs: 400 } } });
      const { fake, adapter, inbound, states, ends } = harness;
      await adapter.start();
      const shown = await adapter.chat.post(TOP, card(APPROVAL));
      await delivered(fake);
      const handed = inbound.items.length;
      const asked = fake.requests.length;
      // The stand-in does not complete the close: the socket stays open, and takes what the
      // stand-in sends, until the adapter ends it.
      fake.neverCompleteClose();
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      fake.owner.post(IDS.channel, 'written while it stops');
      const thread = fake.owner.startThread(fake.owner.post(IDS.channel, 'a task while it stops'), 'a task');
      fake.owner.post(thread.id, 'in a thread while it stops');
      fake.owner.click(idOf(shown), APPROVE);
      await fake.barrier();
      const whileClosing = stopped;
      await stopping;
      await fake.barrier();

      assert.equal(whileClosing, false, 'the close was over before anything could arrive');
      assert.deepEqual(inbound.items.slice(handed), []);
      assert.deepEqual(paths(fake, asked), []);
      assert.deepEqual([states.items, ends.items], [['connected'], []]);
    },
  );

  it(
    'hands nothing on and acknowledges nothing after stop() when a post teaches it a thread that events still waited for',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
      // A message of the owner, a card of the bot and a click on it wait for the lookup of the thread.
      const answer = fake.hold(LOOK_UP);
      fake.owner.post(thread.id, 'one');
      const shown = fake.world.person(IDS.bot).post(thread.id, 'Approval needed', {
        body: { components: [buttonRow(APPROVE)] },
      });
      fake.owner.click(shown, APPROVE);
      assert.ok(await fake.waitForCalls(LOOK_UP, 2), 'the adapter did not look the thread up');
      await delivered(fake);
      const handed = inbound.items.length;

      const stopping = adapter.stop();
      assert.equal(await fake.waitForNoConnections(), true);
      const from = fake.requests.length;
      // The outbox still sends: this post finds the thread started, looks it up and learns it.
      const ref = await adapter.chat.post(threadOf(thread.id), markdown('stopped by a restart'));
      await fake.barrier();
      const afterThePost = paths(fake, from);
      answer();
      await stopping;
      await fake.barrier();

      assert.equal(ref.ts.split(':')[0], thread.id);
      assert.deepEqual(inbound.items.slice(handed), []);
      assert.deepEqual(afterThePost, [
        `POST /channels/${IDS.channel}/messages/${thread.id}/threads`,
        `GET /channels/${thread.id}`,
        `POST /channels/${thread.id}/messages`,
      ]);
      assert.deepEqual(paths(fake, from), afterThePost);
      assert.equal(fake.calls(ROUTES.interactionCallback).length, 0);
    },
  );

  it(
    'lets a post or a file that is under way finish when it is stopped during any of its three requests, and hands nothing on',
    LIMIT,
    async (t) => {
      for (const operation of ['post', 'upload'] as const) {
        for (const held of [START_THREAD, LOOK_UP, POST]) {
          const harness = await setup(t, { threadsUnsaid: true });
          const { fake, adapter, inbound } = harness;
          await adapter.start();
          const asked = await task(harness);
          // The owner started the thread and nothing told the adapter: the call makes its three requests.
          fake.owner.startThread(asked, 'a task');
          await delivered(fake);
          const handed = inbound.items.length;
          const from = fake.requests.length;
          const answer = fake.hold(held);
          const before = fake.calls(held).length;
          let done = false;

          const call = (
            operation === 'post'
              ? adapter.chat.post(threadOf(asked.id), markdown('on it'))
              : adapter.chat.upload(threadOf(asked.id), { name: 'answer.md', content: 'the answer' })
          ).finally(() => {
            done = true;
          });
          assert.ok(await fake.waitForCalls(held, before + 1), `${held} was not asked`);
          await adapter.stop();
          const whenStopped = done;
          assert.equal(await fake.waitForNoConnections(), true);
          answer();
          await call;
          const after = fake.requests.length;
          await adapter.chat.post(threadOf(asked.id), markdown('and once more'));
          await fake.barrier();

          assert.equal(whenStopped, false, `${operation}, ${held}: the call was over before the stop`);
          assert.deepEqual(
            routes(fake, from).slice(0, after - from),
            [START_THREAD, LOOK_UP, POST],
            `${operation}, ${held}`,
          );
          // The call taught the adapter the thread although it was stopped: the next post is one request.
          assert.deepEqual(routes(fake, after), [POST], `${operation}, ${held}`);
          assert.equal(postsIn(fake, asked.id), 2, `${operation}, ${held}`);
          assert.deepEqual(inbound.items.slice(handed), [], `${operation}, ${held}`);
        }
      }
    },
  );

  it(
    'rejects a start that is stopped while Discord answers nothing, wherever the start has come to, and asks nothing afterwards',
    LIMIT,
    async (t) => {
      const DEADLINE = 500;
      const unanswered =
        (route: string) =>
        (fake: FakeDiscord): void => {
          fake.script(route, () => answers.hang());
        };
      /**
       * What stays without an answer, how the test knows that the start waits for it, and whether
       * the adapter can give it up at once: a question of its own it lets end at its time.
       */
      const rows: [
        what: string,
        arrange: (fake: FakeDiscord) => void,
        waits: (fake: FakeDiscord) => Promise<unknown>,
        atOnce: boolean,
      ][] = [
        [
          'the question who the bot is',
          unanswered(ROUTES.currentUser),
          (fake) => fake.waitForCalls(ROUTES.currentUser),
          false,
        ],
        [
          'the question for the application',
          unanswered(ROUTES.currentApplication),
          (fake) => fake.waitForCalls(ROUTES.currentApplication),
          false,
        ],
        [
          'the question for the machine channel',
          unanswered(ROUTES.channel),
          (fake) => fake.waitForCalls(ROUTES.channel),
          false,
        ],
        [
          'the question for the gateway address',
          unanswered(ROUTES.gatewayBot),
          (fake) => fake.waitForCalls(ROUTES.gatewayBot),
          true,
        ],
        [
          'the attempt to open the socket',
          (fake) => fake.nextUpgrade('hang'),
          (fake) => fake.until(() => (fake.refusedUpgrades.length > 0 ? true : undefined)),
          true,
        ],
        [
          'the socket, which does not say Hello',
          (fake) => {
            fake.helloOnConnect = false;
          },
          (fake) => fake.waitForConnections(1),
          true,
        ],
        [
          'the Identify',
          (fake) => fake.nextIdentify('unanswered'),
          (fake) => fake.waitForIdentifies(1),
          true,
        ],
      ];

      for (const [what, arrange, waits, atOnce] of rows) {
        const { fake, adapter, states, ends } = await setup(t, { adapter: { requestTimeoutMs: DEADLINE } });
        arrange(fake);
        const starting = settled(adapter.start());
        assert.ok(await waits(fake), `${what}: the start did not come that far`);
        await fake.barrier();
        const asked = fake.requests.length;
        const begun = performance.now();

        await adapter.stop();
        const took = performance.now() - begun;
        const outcome = await starting;
        await fake.barrier();

        assert.equal(
          'error' in outcome ? String(outcome.error) : 'started',
          'Error: the Discord adapter was stopped',
          what,
        );
        if (atOnce) {
          assert.ok(took < DEADLINE / 2, `${what}: stop() took ${Math.round(took)} ms`);
        } else {
          assert.ok(
            took >= DEADLINE / 2 && took <= DEADLINE + 1000,
            `${what}: stop() took ${Math.round(took)} ms`,
          );
        }
        assert.equal(fake.requests.length, asked, `${what}: something was asked after the stop`);
        assert.equal(await fake.waitForNoConnections(), true, `${what}: a socket stayed open`);
        assert.deepEqual([states.items, ends.items], [[], []], what);
      }
    },
  );

  it(
    'resolves within the longer of the two times, the close of the gateway and one request, and not within their sum',
    LIMIT,
    async (t) => {
      // The time of a request and the time the gateway is given to close, the one longer and then the other.
      for (const [requestTimeoutMs, closeTimeoutMs] of [
        [300, 700],
        [700, 300],
      ] as const) {
        const harness = await setup(t, {
          threadsUnsaid: true,
          adapter: { requestTimeoutMs, timing: { ...QUICK, closeTimeoutMs } },
        });
        const { fake, adapter } = harness;
        await adapter.start();
        const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task');
        // A lookup that is never answered, and a close that is never completed.
        fake.script(LOOK_UP, () => answers.hang());
        fake.owner.post(thread.id, 'one');
        const lookup = (await fake.waitForCalls(LOOK_UP, 2))?.at(-1);
        assert.ok(lookup !== undefined);
        fake.neverCompleteClose();

        await adapter.stop();
        const took = fake.now() - lookup.t;

        const longer = Math.max(requestTimeoutMs, closeTimeoutMs);
        assert.ok(took >= longer - 50, `stop() resolved ${took} ms after the request began`);
        assert.ok(took < longer + 250, `stop() took ${took} ms: more than the longer of the two times`);
      }
    },
  );

  it(
    'reports no end and no change of the connection for what Discord does while it stops',
    LIMIT,
    async (t) => {
      const { fake, adapter, states, ends, log } = await setup(t);
      await adapter.start();

      const stopping = adapter.stop();
      // A close that forbids a reconnect crosses the close of the stop.
      fake.closeConnection(4004);
      await stopping;
      await fake.barrier();

      assert.deepEqual(states.items, ['connected']);
      assert.deepEqual(ends.items, []);
      assert.equal(log.count(/ended for good/), 0);
      assert.equal(await fake.waitForNoConnections(), true);
    },
  );
});

// ----------------------------------------------------------------------------- what it says of its connection

/** The three statuses that say nothing but what they are. */
const CONNECTING: DiscordStatus = { state: 'connecting' };
const UNREACHABLE: DiscordStatus = { state: 'unreachable' };
const CONNECTED: DiscordStatus = { state: 'connected' };

/** A close code that ends the connection for good, the reason it stands for, and what the gateway client says of it. */
const CLOSES_FOR_GOOD: [close: number, reason: keyof typeof REPAIRS, said: string][] = [
  [4004, 'token_refused', 'Discord refused the bot token (close code 4004)'],
  [
    4014,
    'intents_not_allowed',
    'Discord does not allow an intent the bot asks for: it is not switched on for the application (close code 4014)',
  ],
  ...[4010, 4011, 4012, 4013].map((close): [number, keyof typeof REPAIRS, string] => [
    close,
    'close_code',
    `Discord closed the gateway connection with a code that forbids a reconnect (close code ${close})`,
  ]),
];

/** The status that says that the connection has ended for good, once the adapter has said it. */
function endOf(harness: Harness): Promise<DiscordStatus | undefined> {
  return harness.statuses.next((status) => status.state === 'ended');
}

describe('Discord adapter: what it says of its connection', () => {
  it(
    'starts out as connecting, so a start that has nothing to wait for says that it is connected, and nothing before',
    LIMIT,
    async (t) => {
      const { adapter, statuses } = await setup(t);

      await adapter.start();

      assert.deepEqual(statuses.items, [CONNECTED]);
    },
  );

  it(
    'says that Discord cannot be reached while a question of its start gets no answer, once however often it asks, and that it is connecting again when Discord answers',
    LIMIT,
    async (t) => {
      // Every kind of answer after which the start asks again.
      const none: [what: string, answer: () => FakeResponse][] = [
        ['a connection that is reset', () => answers.reset()],
        ['a failure of the server', () => answers.serverError(503)],
        ['a page that is no JSON', () => answers.notJson(502)],
        ['a rate limit', () => answers.rateLimited({ retryAfter: 0.02, header: 0.02 })],
      ];

      for (const [what, answer] of none) {
        const { fake, adapter, statuses } = await setup(t);
        for (let times = 0; times < 3; times += 1) fake.script(ROUTES.currentUser, answer);

        await adapter.start();

        assert.equal(fake.calls(ROUTES.currentUser).length, 4, what);
        assert.deepEqual(statuses.items, [UNREACHABLE, CONNECTING, CONNECTED], what);
      }
    },
  );

  it(
    'says so for each of its three questions that gets no answer, and that it is connecting whenever one is answered',
    LIMIT,
    async (t) => {
      const { fake, adapter, statuses } = await setup(t);
      fake.script(ROUTES.currentUser, () => answers.serverError(503));
      fake.script(ROUTES.currentApplication, () => answers.reset());
      fake.script(ROUTES.channel, () => answers.notJson(502));

      await adapter.start();

      assert.deepEqual(statuses.items, [
        UNREACHABLE,
        CONNECTING,
        UNREACHABLE,
        CONNECTING,
        UNREACHABLE,
        CONNECTING,
        CONNECTED,
      ]);
    },
  );

  it(
    'says that it is connecting, and no longer that Discord cannot be reached, when Discord answers a question by refusing it: the start is over then, and nothing more is said',
    LIMIT,
    async (t) => {
      const { fake, adapter, statuses } = await setup(t);
      fake.script(ROUTES.currentUser, () => answers.serverError(503));
      fake.script(ROUTES.currentUser, () => answers.error(401, 0, '401: Unauthorized'));

      assert.equal(String(await rejection(adapter.start())), `Error: ${SAID.token}`);
      await fake.barrier();

      assert.deepEqual(statuses.items, [UNREACHABLE, CONNECTING]);
    },
  );

  it(
    'says that it waits for session starts, with how many are left and until when, and that it is connecting when that time has come',
    LIMIT,
    async (t) => {
      const { fake, adapter, statuses } = await setup(t);
      // The limit resets in a moment: the client waits for that and a margin, asks again and identifies.
      fake.setSessionStarts({ remaining: 99, resetAfterMs: 300 });
      const before = Date.now();

      await adapter.start();

      const after = Date.now();
      const [waiting, ...rest] = statuses.items;
      assert.ok(waiting?.state === 'waiting', `the adapter said ${JSON.stringify(waiting)}`);
      assert.equal(waiting.remaining, 99);
      assert.ok(
        waiting.until >= before + 290 && waiting.until <= after,
        `it said that it waits until ${waiting.until - before} ms after its start`,
      );
      assert.deepEqual(Object.keys(waiting), ['state', 'until', 'remaining']);
      assert.deepEqual(rest, [CONNECTING, CONNECTED]);
      assert.equal(fake.calls(ROUTES.gatewayBot).length, 2);
    },
  );

  it(
    'says the same of the waits of its own pace, and nothing more while it waits, nor when it is stopped then',
    LIMIT,
    async (t) => {
      // How many session starts are left, and how long the gateway client waits with them.
      const rows: [left: number, waitMs: number][] = [
        [899, 30_000],
        [499, 300_000],
      ];

      for (const [left, waitMs] of rows) {
        const { fake, adapter, statuses } = await setup(t);
        fake.setSessionStarts({ remaining: left, resetAfterMs: 3_600_000 });
        const before = Date.now();
        const starting = settled(adapter.start());

        assert.equal(await statuses.reach(1), true, `${left} left: the adapter said nothing`);
        const after = Date.now();
        await fake.barrier();
        const [waiting] = statuses.items;
        assert.ok(waiting?.state === 'waiting', `${left} left: the adapter said ${JSON.stringify(waiting)}`);
        assert.equal(waiting.remaining, left);
        assert.ok(
          waiting.until >= before + waitMs && waiting.until <= after + waitMs,
          `${left} left: it waits until ${waiting.until - before} ms after its start`,
        );
        assert.equal(fake.identifies.length, 0, `${left} left: a session start was spent`);

        await adapter.stop();
        assert.ok('error' in (await starting), `${left} left: the start went on`);
        assert.deepEqual(statuses.items, [waiting], `${left} left`);
      }
    },
  );

  it(
    'says that Discord cannot be reached when an attempt of its gateway client has come to nothing, while it starts and after its start, once, until it is connected',
    LIMIT,
    async (t) => {
      // While it starts: the question for the gateway address fails twice.
      const starting = await setup(t);
      starting.fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
      starting.fake.script(ROUTES.gatewayBot, () => answers.reset());
      await starting.adapter.start();
      assert.equal(starting.fake.calls(ROUTES.gatewayBot).length, 3);
      assert.deepEqual(starting.statuses.items, [UNREACHABLE, CONNECTED]);

      // After its start: the session is over, and the question for the address of a new one fails twice.
      const asking = await setup(t);
      await asking.adapter.start();
      asking.fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
      asking.fake.script(ROUTES.gatewayBot, () => answers.notJson(502));
      asking.fake.sendInvalidSession(false);
      assert.equal(await asking.statuses.reach(4), true, 'the adapter did not connect again');
      assert.deepEqual(asking.statuses.items, [CONNECTED, CONNECTING, UNREACHABLE, CONNECTED]);
      assert.equal(asking.fake.calls(ROUTES.gatewayBot).length, 4);

      // After its start: the connection is cut, and no socket can be opened twice to resume the session.
      const opening = await setup(t);
      await opening.adapter.start();
      opening.fake.nextUpgrade({ status: 503 });
      opening.fake.nextUpgrade('reset');
      opening.fake.cutConnection();
      assert.equal(await opening.statuses.reach(4), true, 'the adapter did not connect again');
      assert.deepEqual(opening.statuses.items, [CONNECTED, CONNECTING, UNREACHABLE, CONNECTED]);
      assert.deepEqual(
        opening.fake.resumes.map((resume) => resume.outcome),
        ['resumed'],
      );
    },
  );

  it(
    'says that it is connecting, and not that Discord cannot be reached, when a connection is lost and made again, however it was lost',
    LIMIT,
    async (t) => {
      const losses: [what: string, lose: (fake: FakeDiscord) => void][] = [
        ['the connection is cut', (fake) => fake.cutConnection()],
        ['the connection is reset', (fake) => fake.cutConnection({ reset: true })],
        ['Discord asks for a reconnect', (fake) => fake.sendReconnect()],
        ['Discord calls the session invalid and lets it be resumed', (fake) => fake.sendInvalidSession(true)],
        ['Discord calls the session invalid', (fake) => fake.sendInvalidSession(false)],
        [
          'Discord closes the connection with a code that allows a resume',
          (fake) => fake.closeConnection(4000),
        ],
        [
          'Discord closes the connection with a code that ends the session',
          (fake) => fake.closeConnection(4009),
        ],
      ];

      for (const [what, lose] of losses) {
        const { fake, adapter, statuses } = await setup(t);
        await adapter.start();

        lose(fake);
        assert.equal(await statuses.reach(3), true, `${what}: the adapter did not connect again`);
        await fake.barrier();

        assert.deepEqual(statuses.items, [CONNECTED, CONNECTING, CONNECTED], what);
      }
    },
  );

  it(
    'says that it waits for session starts after its start as well, when a session is over and too few are left for a new one',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, statuses } = harness;
      await adapter.start();

      fake.setSessionStarts({ remaining: 0, resetAfterMs: 300 });
      const before = Date.now();
      fake.sendInvalidSession(false);
      assert.equal(await statuses.reach(5), true, 'the adapter did not connect again');
      const after = Date.now();

      const [, , waiting] = statuses.items;
      assert.ok(waiting?.state === 'waiting', `the adapter said ${JSON.stringify(waiting)}`);
      assert.equal(waiting.remaining, 0);
      assert.ok(waiting.until >= before + 290 && waiting.until <= after);
      assert.deepEqual(statuses.items, [CONNECTED, CONNECTING, waiting, CONNECTING, CONNECTED]);
    },
  );

  it(
    'says once that its connection has ended for good, with the reason, the close code and one sentence: what the gateway client says of the end and, behind it, what a person does about it',
    LIMIT,
    async (t) => {
      for (const [close, reason, said] of CLOSES_FOR_GOOD) {
        const harness = await setup(t);
        const { fake, adapter, statuses } = harness;
        await adapter.start();

        fake.closeConnection(close);
        assert.ok(
          (await endOf(harness)) !== undefined,
          `close ${close}: the adapter did not say that it has ended`,
        );
        await fake.barrier();

        assert.deepEqual(
          statuses.items,
          [CONNECTED, { state: 'ended', reason, closeCode: close, sentence: `${said}: ${REPAIRS[reason]}` }],
          `close ${close}`,
        );
        assert.deepEqual(
          Object.keys(statuses.items[1] ?? {}),
          ['state', 'reason', 'closeCode', 'sentence'],
          `close ${close}`,
        );
      }
    },
  );

  it(
    'says so without a close code where none ended the connection: no token is left for a Resume, or Discord refuses the token where the gateway address is asked for',
    LIMIT,
    async (t) => {
      let withheld = false;
      const resuming = await setup(t, { adapter: { token: () => (withheld ? '' : BOT_TOKEN) } });
      await resuming.adapter.start();
      withheld = true;
      resuming.fake.cutConnection();
      assert.ok((await endOf(resuming)) !== undefined, 'the adapter did not say that it has ended');
      assert.deepEqual(resuming.statuses.items, [
        CONNECTED,
        CONNECTING,
        {
          state: 'ended',
          reason: 'no_token',
          sentence: `the bot token could not be put into a gateway payload: ${REPAIRS.no_token}`,
        },
      ]);

      const asking = await setup(t);
      await asking.adapter.start();
      asking.fake.script(ROUTES.gatewayBot, () => answers.error(401, 0, '401: Unauthorized'));
      asking.fake.sendInvalidSession(false);
      assert.ok((await endOf(asking)) !== undefined, 'the adapter did not say that it has ended');
      await asking.fake.barrier();
      assert.deepEqual(asking.statuses.items, [
        CONNECTED,
        CONNECTING,
        {
          state: 'ended',
          reason: 'token_refused',
          sentence: `Discord refused the bot token: ${REPAIRS.token_refused}`,
        },
      ]);
    },
  );

  it(
    'says that its connection has ended for good while it starts as well, and rejects the start with the sentence it has said',
    LIMIT,
    async (t) => {
      for (const [close, reason, said] of CLOSES_FOR_GOOD) {
        const { fake, adapter, statuses } = await setup(t);
        fake.nextIdentify({ close });

        const error = await rejection(adapter.start());

        const sentence = `${said}: ${REPAIRS[reason]}`;
        assert.deepEqual(
          statuses.items,
          [{ state: 'ended', reason, closeCode: close, sentence }],
          `close ${close}`,
        );
        assert.ok(error instanceof Error && !(error instanceof StartRefusedError), `close ${close}`);
        assert.equal(error.message, sentence, `close ${close}`);
      }
    },
  );

  it(
    'says an end after Discord could not be reached, and after a wait for session starts, as it says every end',
    LIMIT,
    async (t) => {
      const [close, reason, said] = CLOSES_FOR_GOOD[0] ?? [0, 'close_code', ''];
      const ended: DiscordStatus = {
        state: 'ended',
        reason,
        closeCode: close,
        sentence: `${said}: ${REPAIRS[reason]}`,
      };

      const unreachable = await setup(t);
      unreachable.fake.script(ROUTES.gatewayBot, () => answers.serverError(503));
      unreachable.fake.nextIdentify({ close });
      await rejection(unreachable.adapter.start());
      assert.deepEqual(unreachable.statuses.items, [UNREACHABLE, ended]);

      const waited = await setup(t);
      waited.fake.setSessionStarts({ remaining: 99, resetAfterMs: 200 });
      waited.fake.nextIdentify({ close });
      await rejection(waited.adapter.start());
      const [waiting, ...rest] = waited.statuses.items;
      assert.equal(waiting?.state, 'waiting');
      assert.deepEqual(rest, [CONNECTING, ended]);
    },
  );

  it(
    'says nothing of its own stop, and nothing once it was stopped, whatever a question that was under way comes to',
    LIMIT,
    async (t) => {
      const running = await setup(t);
      await running.adapter.start();
      await running.adapter.stop();
      await running.fake.barrier();
      assert.deepEqual(running.statuses.items, [CONNECTED]);

      // Stopped while it asks again after a question that got no answer: the answer comes afterwards.
      const asking = await setup(t);
      asking.fake.script(ROUTES.currentUser, () => answers.serverError(503));
      const start = settled(asking.adapter.start());
      assert.equal(
        await asking.statuses.reach(1),
        true,
        'the adapter did not say that Discord cannot be reached',
      );
      const answer = asking.fake.hold(ROUTES.currentUser);
      assert.ok(await asking.fake.waitForCalls(ROUTES.currentUser, 2), 'the start did not ask again');
      const stopping = asking.adapter.stop();
      answer();
      await stopping;
      await asking.fake.barrier();

      assert.ok('error' in (await start), 'the start went on');
      assert.deepEqual(
        asking.fake.calls(ROUTES.currentUser).map((request) => request.responded),
        [503, 200],
      );
      assert.deepEqual(asking.statuses.items, [UNREACHABLE]);
    },
  );

  it('is made, started and ended without a listener for it', LIMIT, async (t) => {
    const { fake, adapter, statuses, log } = await setup(t, { adapter: { onStatus: undefined } });

    const identity = await adapter.start();
    fake.closeConnection(4004);
    const ended = await log.next(/the connection has ended for good/);

    assert.equal(identity.botUserId, IDS.bot);
    assert.ok(ended !== undefined);
    assert.deepEqual(statuses.items, []);
    assert.equal(log.count(/callback failed/), 0);
  });
});

// ----------------------------------------------------------------------------- a process

// A real process that starts the adapter, does what its part says, stops the adapter and then
// does nothing more (test/contract/discord-child.ts). Whether stop() left a handle behind shows
// in the only way that matters: the process ends, or it does not.

type ChildRun = {
  exit: { code: number | null; signal: NodeJS.Signals | null };
  timedOut: boolean;
  stdout: string;
  stderr: string;
  groupGone: boolean;
  /** How long the process lived after it had written its report. */
  lingeredMs: number;
};

/** Start the child with an allowlisted environment, a hard timeout and a process-group kill at the end. */
function runChild(
  fake: FakeDiscord,
  home: string,
  settings: Omit<ChildSettings, 'apiUrl'>,
): Promise<ChildRun> {
  const env = buildChildEnv({ path: `${dirname(process.execPath)}:/usr/bin:/bin`, home, tmpdir: home });
  const argument: ChildSettings = { ...settings, apiUrl: fake.apiUrl };
  const script = join(import.meta.dirname, 'discord-child.ts');
  const child = spawn(process.execPath, [script, JSON.stringify(argument)], {
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const pid = child.pid;
  assert.ok(pid !== undefined, 'the child did not start');
  const killGroup = (): void => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
  };
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let reportedAt: number | undefined;
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    if (stdout.includes('\n')) reportedAt ??= performance.now();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const hardTimeout = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, 15_000);
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      const lingeredMs = performance.now() - (reportedAt ?? performance.now());
      clearTimeout(hardTimeout);
      killGroup();
      let groupGone = false;
      try {
        process.kill(-pid, 0);
      } catch {
        groupGone = true;
      }
      resolve({ exit: { code, signal }, timedOut, stdout, stderr, groupGone, lingeredMs });
    });
  });
}

function reportOf(run: ChildRun): ChildReport {
  const lines = run.stdout.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1, `${run.stdout}\n${run.stderr}`);
  return JSON.parse((lines[0] ?? '').replace(/^REPORT /, '')) as ChildReport;
}

/**
 * The child ended by itself, soon after it had stopped the adapter, wrote nothing but its report,
 * installed no handler, and the token is nowhere in what it wrote.
 */
function assertEndedOnItsOwn(run: ChildRun): void {
  assert.equal(run.timedOut, false, `the process had to be killed\n${run.stderr}`);
  assert.deepEqual(run.exit, { code: 0, signal: null }, run.stderr);
  assert.equal(run.stderr, '');
  assert.ok(run.lingeredMs < 5000, `the process lived for ${run.lingeredMs} ms after stop() had resolved`);
  const report = reportOf(run);
  assert.deepEqual(report.afterImport, report.before, 'loading the adapter installed a handler');
  assert.deepEqual(report.whileRunning, report.before, 'a handler was installed while the adapter ran');
  assert.deepEqual(report.afterStop, report.before, 'the adapter left a handler behind');
  assert.equal(report.blocked, 0);
  assert.equal(holdsToken(run.stdout), false, 'the token is in what the process wrote');
  // What keeps the process alive after the stop is what did before the adapter was made: no
  // timer of a heartbeat, of a wait or of a request, and no socket.
  assert.deepEqual(
    report.stopped,
    report.idle,
    'the adapter left something behind that keeps the process alive',
  );
}

describe('Discord adapter: a process that stopped it', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;
  let asked: MessagePayload;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-adapter-'));
    const running = runChild(fake, home, { part: 'task' });
    // The owner writes once the bot is there, and presses the button once the card is.
    await fake.until(() => (fake.identifies[0]?.outcome === 'ready' ? true : undefined), 10_000);
    asked = fake.owner.post(IDS.channel, 'run the tests\nand tell me what failed');
    const shown = await fake.until(
      () => botPosts(fake).find((message) => message.components.length > 0),
      10_000,
    );
    if (shown !== undefined) fake.owner.click(shown.id, APPROVE);
    run = await running;
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('exits on its own: stop() leaves no timer, socket or listener behind', LIMIT, () => {
    assertEndedOnItsOwn(run);
    assert.deepEqual(
      fake.connections.map((connection) => [connection.closeCode, connection.closedBy]),
      [[1000, 'client']],
    );
    assert.ok(reportOf(run).stopMs < 2000, `stop() took ${reportOf(run).stopMs} ms`);
  });

  it('did the work of a bridge for one task meanwhile', LIMIT, () => {
    const report = reportOf(run);
    assert.deepEqual(report.started, {
      identity: {
        botUserId: IDS.bot,
        applicationId: IDS.application,
        guildId: IDS.guild,
        channelId: IDS.channel,
      },
    });
    assert.deepEqual(report.steps, ['ok', 'ok', 'ok', 'ok']);
    assert.deepEqual(report.states, ['connected']);
    assert.ok(report.seen.includes('message new') && report.seen.includes('action'), report.seen.join(', '));
    // What the owner sees of it: the receipt, the thread, the card as it was replaced, and the file.
    assert.deepEqual([...(messageOf(fake, asked.id).reactions.get(EYES) ?? [])], [IDS.bot]);
    assert.deepEqual(
      fake.world.threads().map((thread) => [thread.id, thread.name]),
      [[asked.id, 'run the tests']],
    );
    assert.deepEqual(
      botPosts(fake).map((message) => [
        message.channelId,
        message.content,
        message.components.length,
        message.attachments.length,
      ]),
      [
        [asked.id, 'Approved.', 0, 0],
        [asked.id, '', 0, 1],
      ],
    );
    assert.equal(fake.world.interactions.size, 1);
  });

  it(
    'printed nothing, logged nothing but that it was connected, and installed no signal or process handlers',
    LIMIT,
    () => {
      const report = reportOf(run);
      assert.equal(run.stderr, '');
      assert.equal(run.stdout.split('\n').filter((line) => line !== '').length, 1);
      assert.deepEqual(report.lines, [
        { level: 'info', message: 'discord gateway: connected', fields: { resumed: false } },
      ]);
      assert.deepEqual(report.afterStop, report.before);
    },
  );
});

describe('Discord adapter: a process that stopped it while it waited to ask Discord again', () => {
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    fake.handle(ROUTES.currentUser, () => answers.serverError(503));
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-adapter-'));
    // Twenty seconds of waiting and more, which a timer that was left behind would keep the process alive for.
    run = await runChild(fake, home, {
      part: 'asking',
      timing: { reconnectMinMs: 20_000, reconnectMaxMs: 30_000 },
    });
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it('stop() resolved at once, the start was rejected, and nothing was opened', LIMIT, () => {
    const report = reportOf(run);
    assert.ok(report.stopMs < 2000, `stop() took ${report.stopMs} ms`);
    assert.deepEqual(report.started, { error: 'the Discord adapter was stopped' });
    // It had said that Discord cannot be reached, and said nothing of its stop.
    assert.deepEqual(report.states, ['unreachable']);
    assert.deepEqual(paths(fake), ['GET /users/@me']);
    assert.equal(fake.connections.length, 0);
  });

  it('and no timer of the wait kept the process alive: it exits on its own', LIMIT, () => {
    assertEndedOnItsOwn(run);
  });
});

describe('Discord adapter: a process that started and stopped it a hundred times', () => {
  const ROUNDS = 100;
  let fake: FakeDiscord;
  let home: string;
  let run: ChildRun;

  before(async () => {
    fake = await new FakeDiscord({ heartbeatIntervalMs: NO_HEARTBEATS_MS, identifyWindowMs: 0 }).start();
    home = mkdtempSync(join(tmpdir(), 'bridge-discord-adapter-'));
    run = await runChild(fake, home, { part: 'many', rounds: ROUNDS });
    await fake.waitForNoConnections();
  });

  after(async () => {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
    assert.equal(run.groupGone, true, 'a process of the child was left running');
    assert.deepEqual(fake.failures, []);
  });

  it(
    'connected every second one, and stopped the others while their first question was under way',
    LIMIT,
    () => {
      const report = reportOf(run);
      const connected = ROUNDS / 2;
      assert.deepEqual(
        report.starts,
        Array.from({ length: ROUNDS }, (_, index) => (index % 2 === 1 ? 'connected' : 'stopped')),
      );
      assert.equal(report.states.join(' '), Array.from({ length: connected }, () => 'connected').join(' '));
      // One question of each that was stopped at once; four requests and one session of each of the others.
      assert.deepEqual(
        [
          fake.calls(ROUTES.currentUser).length,
          fake.calls(ROUTES.currentApplication).length,
          fake.calls(ROUTES.channel).length,
          fake.calls(ROUTES.gatewayBot).length,
          fake.requests.length,
          fake.identifies.length,
        ],
        [ROUNDS, connected, connected, connected, ROUNDS + 3 * connected, connected],
      );
      assert.deepEqual(
        [...new Set(fake.connections.map((connection) => `${connection.closeCode} ${connection.closedBy}`))],
        ['1000 client'],
      );
      assert.equal(fake.connections.length, connected);
    },
  );

  it(
    'and none of them left a timer, a socket or a listener behind: the process exits on its own',
    LIMIT,
    () => {
      assertEndedOnItsOwn(run);
      assert.equal(
        reportOf(run).lines.filter((line) => line.message !== 'discord gateway: connected').length,
        0,
      );
    },
  );
});

// ----------------------------------------------------------------------------- the token

/**
 * One task from its first message to its last, with every request the adapter can make: the
 * three questions of the start and the one for the gateway address, the receipt, the start of a
 * thread and a card in it, the acknowledgement of a click, the lookup of a thread nobody told
 * the adapter of, an edit that finds its thread archived and is made again, and a file. Each
 * step is made whatever became of the one before it, as far as it can be made at all.
 */
async function walk(harness: Harness): Promise<void> {
  const { fake, adapter, inbound, log } = harness;
  /** Resolves once one of the two has come: something that was handed on, or a line of the log. */
  const either = (handed: (event: Inbound) => boolean, line: RegExp): Promise<unknown> =>
    Promise.race([inbound.next(handed, 3000), log.next(line)]);
  const connected = 'value' in (await settled(adapter.start()));
  const asked = fake.owner.post(IDS.channel, 'run the tests');
  if (connected) await handedOn(harness, nameOf(asked.id));
  await settled(adapter.chat.react(nameOf(asked.id), 'eyes'));
  const shown = await settled(adapter.chat.post(threadOf(asked.id), card(APPROVAL)));
  if (connected && 'value' in shown) {
    fake.owner.click(idOf(shown.value), APPROVE);
    await either(isAction, /a click could not be acknowledged/);
  }
  if (connected) {
    const other = fake.owner.startThread(fake.owner.post(IDS.channel, 'another task'), 'another task');
    fake.owner.post(other.id, 'said in a thread nobody told the adapter of');
    await either(
      (event) => isMessage(event) && event.threadTs === other.id,
      /a channel could not be looked up/,
    );
  }
  if ('value' in shown) {
    fake.owner.archive(asked.id);
    await settled(adapter.chat.update(shown.value, markdown('Approved.')));
  }
  await settled(adapter.chat.upload(threadOf(asked.id), { name: 'answer.md', content: 'the answer' }));
  await settled(adapter.stop());
}

/** Where the walk meets a request: the route at the stand-in, and which request of that route it is. */
const MET: [where: string, route: string, nth: number][] = [
  ['the question who the bot is', ROUTES.currentUser, 1],
  ['the question for the application', ROUTES.currentApplication, 1],
  ['the question for the machine channel', ROUTES.channel, 1],
  ['the question for the gateway address', ROUTES.gatewayBot, 1],
  ['the receipt', REACT, 1],
  ['the start of a thread', START_THREAD, 1],
  ['a post', POST, 1],
  ['the acknowledgement of a click', ROUTES.interactionCallback, 1],
  ['the lookup of a channel', ROUTES.channel, 2],
  ['an edit', EDIT, 1],
  ['the opening of an archived thread', OPEN_AGAIN, 1],
  ['the edit that is made once more', EDIT, 2],
  ['a file', POST, 2],
];

/**
 * A second walk, through what the first one does not come to: an edit and a reaction for a card
 * of the run before, in a thread that is archived and of which nothing told the adapter, and
 * the first answer to a task that was asked for through the bot's own role, whose first line
 * Discord refuses as the name of its thread. Each step is made whatever became of the one before.
 */
async function walkOn(harness: Harness): Promise<void> {
  const { fake, adapter } = harness;
  const earlier = earlierTask(fake);
  fake.owner.archive(earlier.thread);
  fake.world.blockedTitleWords = ['tests'];
  const connected = 'value' in (await settled(adapter.start()));
  const shown = nameOf(earlier.shown.id, earlier.thread);
  await settled(adapter.chat.update(shown, markdown('Approved.')));
  await settled(adapter.chat.react(shown, 'eyes'));
  const asked = fake.owner.post(IDS.channel, `<@&${IDS.botRole}> run the tests`);
  if (connected) await handedOn(harness, nameOf(asked.id));
  await settled(adapter.chat.post(threadOf(asked.id), markdown('on it')));
  await settled(adapter.stop());
}

/** Where the second walk meets the two requests no step of the first one makes. */
const MET_ON: [where: string, route: string, nth: number][] = [
  ['the lookup of a thread for an edit', ROUTES.channel, 2],
  ['the start of a thread under the word for a task', START_THREAD, 2],
];

/** The request stays open and is never answered: the adapter is given a short time for a request then. */
const NEVER_ANSWERED = (): FakeResponse => answers.hang();

/** Every answer the stand-in can be made to give in the place of its own. */
const PLAYED: [name: string, answer: () => FakeResponse][] = [
  ['a 401', () => answers.error(401, 0, '401: Unauthorized')],
  ['a 403 with a code', () => answers.error(403, 50_013)],
  ['a 404 with a code', () => answers.error(404, 10_003)],
  [
    'a 400 that refuses the body field by field',
    () =>
      answers.json(400, {
        code: 50_035,
        message: 'Invalid Form Body',
        errors: {
          content: {
            _errors: [{ code: 'BASE_TYPE_MAX_LENGTH', message: 'Must be 2000 or fewer in length.' }],
          },
        },
      }),
  ],
  ['a 500', () => answers.serverError(500)],
  ['a 502 that is no JSON', () => answers.notJson(502)],
  ['a 200 that is no JSON', () => answers.notJson(200)],
  ['a 200 in another shape', () => answers.json(200, { unexpected: true })],
  ['a redirect', () => answers.redirect('http://127.0.0.1:1/elsewhere')],
  ['a reset connection', () => answers.reset()],
  ['an answer that is cut off', () => answers.cut(answers.json(200, { id: '1' }), 3)],
  ['a rate limit of the route', () => answers.rateLimited({ scope: 'user', retryAfter: 0.02, header: 0.02 })],
  [
    'a rate limit of all requests',
    () => answers.rateLimited({ scope: 'global', retryAfter: 0.02, header: 0.02 }),
  ],
  ['a rate limit that names no time', () => answers.rateLimited({ header: null, inBody: null })],
  ['no answer at all', NEVER_ANSWERED],
];

/** Answers in which Discord sends the token back, as no service should. */
const TOKEN_SENT_BACK: [name: string, answer: () => FakeResponse][] = [
  ['a refusal that repeats the token', () => answers.error(403, 50_013, `no permission for ${BOT_TOKEN}`)],
  [
    'a refusal that repeats the parts of the token field by field',
    () =>
      answers.json(400, {
        code: 50_035,
        message: `Invalid Form Body ${BOT_TOKEN_PARTS[2]}`,
        errors: {
          [BOT_TOKEN_PARTS[1] ?? '']: { _errors: [{ code: BOT_TOKEN_PARTS[0], message: BOT_TOKEN }] },
        },
      }),
  ],
  [
    'a rate limit whose bucket and message are the token',
    () => {
      const limited = answers.rateLimited({ bucket: BOT_TOKEN, retryAfter: 0.02, header: 0.02 });
      return { ...limited, json: { ...(limited.json as Json), message: BOT_TOKEN } };
    },
  ],
  [
    'a failure of the server that repeats the token',
    () => answers.json(500, { message: BOT_TOKEN, code: 0 }),
  ],
  ['a page that holds the token', () => answers.notJson(502, `<html>${BOT_TOKEN}</html>`)],
  ['a 401 whose page holds the token', () => answers.notJson(401, `<html>${BOT_TOKEN}</html>`)],
  ['a 401 whose JSON is the token and no object', () => answers.json(401, BOT_TOKEN)],
  [
    'a refusal of the name of a thread that repeats the token',
    () =>
      answers.json(400, {
        code: 50_035,
        message: `Invalid Form Body ${BOT_TOKEN}`,
        errors: { name: { _errors: [{ code: BOT_TOKEN_PARTS[0], message: BOT_TOKEN }] } },
      }),
  ],
];

/** One failure of the gateway or of a listener, and how a test knows that the adapter has met it. */
type Played = {
  name: string;
  setup?: SetupOptions;
  /** What the stand-in is told before the adapter is started. */
  arrange?(harness: Harness): void;
  /** What happens once the adapter is connected. */
  act?(harness: Harness): void | Promise<void>;
  /** True once the adapter has met the failure and has dealt with it. `started` is what its start came to. */
  met(harness: Harness, started: Promise<{ value: unknown } | { error: unknown }>): Promise<boolean>;
};

const connectedTimes =
  (count: number) =>
  (harness: Harness): Promise<boolean> =>
    harness.states.when(() => harness.states.items.filter((state) => state === 'connected').length >= count);

const endedForGood = (harness: Harness): Promise<boolean> => harness.ends.reach(1);

const logged =
  (pattern: RegExp) =>
  async (harness: Harness): Promise<boolean> =>
    (await harness.log.next(pattern)) !== undefined;

const taken = async (harness: Harness): Promise<boolean> => {
  await delivered(harness.fake);
  return true;
};

/** A message of the owner at the top of the machine channel, as Discord would send it, with other fields. */
function messageWith(fields: Json): Json {
  return {
    id: made(900_001),
    channel_id: IDS.channel,
    guild_id: IDS.guild,
    author: { id: IDS.owner, username: 'owner' },
    content: 'a message of the test',
    timestamp: '2026-12-09T00:00:00.000000+00:00',
    edited_timestamp: null,
    type: 0,
    attachments: [],
    mentions: [],
    mention_roles: [],
    mention_everyone: false,
    ...fields,
  };
}

const GATEWAY_AND_LISTENERS: Played[] = [
  {
    name: 'the attempt to open the socket is refused',
    arrange: ({ fake }) => fake.nextUpgrade({ status: 401 }),
    met: connectedTimes(1),
  },
  {
    name: 'the gateway refuses the token of the Identify',
    arrange: ({ fake }) => fake.nextIdentify({ close: 4004 }),
    met: endedForGood,
  },
  {
    name: 'the gateway does not allow an intent of the Identify',
    arrange: ({ fake }) => fake.nextIdentify({ close: 4014 }),
    met: endedForGood,
  },
  {
    name: 'the Identify is answered by Invalid Session',
    arrange: ({ fake }) => fake.nextIdentify({ invalidSession: false }),
    met: connectedTimes(1),
  },
  { name: 'the connection is cut', act: ({ fake }) => fake.cutConnection(), met: connectedTimes(2) },
  {
    name: 'the gateway ends the session',
    act: ({ fake }) => fake.sendInvalidSession(false),
    met: connectedTimes(2),
  },
  {
    name: 'the gateway closes the session and gives the token as its reason',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => fake.closeConnection(4000, { reason: BOT_TOKEN }),
    met: connectedTimes(2),
  },
  {
    name: 'the gateway ends for good and gives the token as its reason',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => fake.closeConnection(4004, { reason: BOT_TOKEN }),
    met: endedForGood,
  },
  {
    name: 'an event is named by the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => fake.dispatch(BOT_TOKEN, { token: BOT_TOKEN }),
    met: taken,
  },
  {
    name: 'a message cannot be read and holds the token where its author belongs',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => fake.dispatch('MESSAGE_CREATE', messageWith({ author: BOT_TOKEN })),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a click names a button by the token, and carries the token as its own',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('INTERACTION_CREATE', {
        id: made(900_002),
        application_id: IDS.application,
        type: 3,
        data: { component_type: 2, custom_id: BOT_TOKEN },
        guild_id: IDS.guild,
        channel_id: IDS.channel,
        message: messageWith({}),
        member: { user: { id: IDS.owner } },
        token: BOT_TOKEN,
      }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a role cannot be read and holds the token where its id, its name and its bot belong',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('GUILD_ROLE_UPDATE', {
        guild_id: IDS.guild,
        role: { id: BOT_TOKEN, name: BOT_TOKEN, tags: { bot_id: BOT_TOKEN } },
      }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a role names the token as the bot it belongs to',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('GUILD_ROLE_CREATE', {
        guild_id: IDS.guild,
        role: { id: made(900_003), name: 'bridge-bot', tags: { bot_id: BOT_TOKEN } },
      }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a role that is deleted is named by the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => fake.dispatch('GUILD_ROLE_DELETE', { guild_id: IDS.guild, role_id: BOT_TOKEN }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'the server lists a role that holds the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => {
      const guild = fake.world.guildCreateJson();
      const role = { id: BOT_TOKEN, name: BOT_TOKEN, tags: { bot_id: BOT_TOKEN } };
      fake.dispatch('GUILD_CREATE', { ...guild, roles: [...(guild.roles as Json[]), role] });
    },
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a message lists a user whose mark of a bot is the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch(
        'MESSAGE_CREATE',
        messageWith({ mentions: [{ id: IDS.otherBot, username: BOT_TOKEN, bot: BOT_TOKEN }] }),
      ),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a line of the owner mentions a person whom Discord lists under names that are the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch(
        'MESSAGE_CREATE',
        messageWith({
          content: `<@${IDS.stranger}> look at the build`,
          mentions: [
            { id: IDS.stranger, username: BOT_TOKEN, global_name: BOT_TOKEN, member: { nick: BOT_TOKEN } },
          ],
        }),
      ),
    // The line is this machine's, and is handed on as it was written: nothing of whom it lists goes with it.
    met: async (harness) =>
      (await harness.inbound.next(isMessage))?.text === `<@${IDS.stranger}> look at the build`,
  },
  {
    name: 'a role of another bot is named by the token, and a line calls that bot by it',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) => {
      const role = made(900_004);
      fake.dispatch('GUILD_ROLE_CREATE', {
        guild_id: IDS.guild,
        role: { id: role, name: BOT_TOKEN, tags: { bot_id: IDS.otherBot, integration_id: BOT_TOKEN } },
      });
      fake.dispatch(
        'MESSAGE_CREATE',
        messageWith({ content: `<@&${role}> a line for the other bot`, mention_roles: [role] }),
      );
    },
    // The role was learned as the other bot's: the line that names it first is not handed on.
    met: async (harness) => {
      await delivered(harness.fake);
      return harness.inbound.items.length === 0 && harness.log.count(/not acted on/) === 0;
    },
  },
  {
    name: 'a deletion of a message nobody remembers holds the token beside the ids it is read for',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('MESSAGE_DELETE', {
        id: made(900_005),
        channel_id: IDS.channel,
        guild_id: IDS.guild,
        content: BOT_TOKEN,
        author: { id: IDS.owner, username: BOT_TOKEN },
        member: { nick: BOT_TOKEN },
      }),
    // The deletion is handed on, without a user: nothing of the event goes with it but where its message stood.
    met: async (harness) => {
      const handed = await harness.inbound.next(isMessage);
      return handed?.subtype === 'message_deleted' && !('userId' in handed);
    },
  },
  {
    name: 'a deletion names its message by the token',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('MESSAGE_DELETE', { id: BOT_TOKEN, channel_id: IDS.channel, guild_id: IDS.guild }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'a deletion of several messages lists the token among them',
    setup: { sendsTheTokenBack: true },
    act: ({ fake }) =>
      fake.dispatch('MESSAGE_DELETE_BULK', {
        ids: [made(900_006), BOT_TOKEN],
        channel_id: IDS.channel,
        guild_id: IDS.guild,
      }),
    met: logged(/an event is not acted on/),
  },
  {
    name: 'the function for the token throws an error that holds the token',
    setup: {
      adapter: {
        token: () => {
          throw new Error(`the store could not read ${BOT_TOKEN}`, { cause: BOT_TOKEN });
        },
      },
    },
    met: async (_harness, started) => 'error' in (await started),
  },
  {
    name: 'the core rejects an event with an error that holds the token',
    setup: {
      adapter: {
        onInbound: async () => {
          throw new Error(`could not store the event, and held ${BOT_TOKEN}`, { cause: BOT_TOKEN });
        },
      },
    },
    act: ({ fake }) => void fake.owner.post(IDS.channel, 'a message the core fails at'),
    met: logged(/a message was not processed/),
  },
  {
    name: 'the listener for the status throws an error that holds the token',
    setup: {
      adapter: {
        onStatus: () => {
          throw new Error(`the listener fell over ${BOT_TOKEN}`);
        },
      },
    },
    met: logged(/connection callback failed/),
  },
  {
    name: 'the listener for the status throws an error that holds the token when the connection has ended',
    setup: {
      adapter: {
        onStatus: (status) => {
          if (status.state === 'ended') throw new Error(`the listener fell over ${BOT_TOKEN}`);
        },
      },
    },
    act: ({ fake }) => fake.closeConnection(4004),
    met: logged(/connection callback failed/),
  },
];

describe('Discord adapter: the token, in every failure the stand-in can play', () => {
  /** What the adapter logged, handed on, said and returned or threw, as one text to search. */
  const handedOut = (harness: Harness): string =>
    everything([
      harness.log.lines,
      harness.inbound.items,
      harness.states.items,
      harness.ends.items,
      harness.outcomes,
    ]);

  /** One of the two walks with one request answered in the stand-in's place; everything it handed out is searched. */
  async function walkWith(
    t: TestContext,
    through: (harness: Harness) => Promise<void>,
    route: string,
    nth: number,
    answer: () => FakeResponse,
    sendsTheTokenBack: boolean,
  ): Promise<void> {
    // A request that is never answered runs out of its time, which is short where one is not.
    const harness = await setup(t, {
      threadsUnsaid: true,
      sendsTheTokenBack,
      ...(answer === NEVER_ANSWERED ? { adapter: { requestTimeoutMs: 400 } } : {}),
    });
    let asked = 0;
    harness.fake.handle(route, (_request, next) => {
      asked += 1;
      return asked === nth ? answer() : next();
    });

    await through(harness);

    assert.ok(asked >= nth, 'the walk did not meet the failure');
    const said = handedOut(harness);
    assert.equal(holdsToken(said), false, 'the adapter handed out the token, or a part of it');
    for (const interaction of harness.fake.world.interactions.values()) {
      assert.equal(said.includes(interaction.token), false, 'the adapter handed out the token of a click');
    }
  }

  it('the search finds a token wherever an error or a record holds it', () => {
    const [first = '', second = '', third = ''] = BOT_TOKEN_PARTS;
    const hidden = new Error('nothing here');
    Object.defineProperty(hidden, 'request', {
      value: { headers: { authorization: third } },
      enumerable: false,
    });
    const holding: unknown[] = [
      [new Error(`refused ${BOT_TOKEN}`)],
      [{ error: new ChatError('unavailable', `POST: ${second}`) }],
      [{ error: new Error('refused', { cause: new Error('below', { cause: { token: second } }) }) }],
      [{ error: Object.assign(new Error('refused'), { code: first }) }],
      [{ error: hidden }],
      [[{ level: 'warn', message: 'a line', fields: { deep: { deeper: [second] } } }]],
      [[{ kind: 'message', text: third }]],
      [{ value: { channel: IDS.channel, ts: BOT_TOKEN } }],
    ];
    for (const [index, value] of holding.entries()) {
      assert.equal(holdsToken(everything(value)), true, `case ${index}`);
    }
    assert.equal(
      holdsToken(everything([[{ error: new Error('refused') }], [{ level: 'warn', fields: {} }]])),
      false,
    );
    assert.equal(BOT_TOKEN_PARTS.length, 3);
  });

  it(
    'the walk through one task makes every request the adapter can make, each where the table says',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });

      await walk(harness);

      assert.deepEqual(routes(harness.fake), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.channel,
        ROUTES.gatewayBot,
        REACT,
        START_THREAD,
        POST,
        ROUTES.interactionCallback,
        ROUTES.channel,
        EDIT,
        OPEN_AGAIN,
        EDIT,
        POST,
      ]);
      assert.deepEqual(
        harness.outcomes.filter((outcome) => 'error' in outcome),
        [],
      );
      // Every request of the table is one the walk made, and the walk made no other.
      const counted = new Map<string, number>();
      for (const route of routes(harness.fake)) counted.set(route, (counted.get(route) ?? 0) + 1);
      assert.deepEqual(
        MET.map(([, route, nth]) => [route, nth]).sort(),
        [...counted]
          .flatMap(([route, count]) => Array.from({ length: count }, (_, index) => [route, index + 1]))
          .sort(),
      );
      assert.equal(holdsToken(handedOut(harness)), false);
    },
  );

  it(
    'the second walk makes the two requests the first one does not come to, each where the table says',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake } = harness;

      await walkOn(harness);

      assert.deepEqual(routes(fake), [
        ROUTES.currentUser,
        ROUTES.currentApplication,
        ROUTES.channel,
        ROUTES.gatewayBot,
        // The edit: the lookup of its thread, the edit that finds the thread archived, the opening, the edit once more.
        ROUTES.channel,
        EDIT,
        OPEN_AGAIN,
        EDIT,
        REACT,
        // The first answer: its thread is started under the first line of the task, and once more under the word for one.
        START_THREAD,
        START_THREAD,
        POST,
      ]);
      assert.deepEqual(
        fake.calls(START_THREAD).map((request) => (request.body as Json).name),
        ['run the tests', UNNAMED_THREAD],
      );
      assert.deepEqual(
        harness.outcomes.filter((outcome) => 'error' in outcome),
        [],
      );
      for (const [, route, nth] of MET_ON) assert.ok(fake.calls(route).length >= nth, route);
      assert.equal(holdsToken(handedOut(harness)), false);
    },
  );

  for (const [through, met] of [
    [walk, MET],
    [walkOn, MET_ON],
  ] as const) {
    for (const [where, route, nth] of met) {
      for (const [name, answer] of PLAYED) {
        it(`is handed out nowhere when ${where} is answered by ${name}`, LIMIT, (t) =>
          walkWith(t, through, route, nth, answer, false),
        );
      }
      for (const [name, answer] of TOKEN_SENT_BACK) {
        it(`is not passed on when ${where} is answered by ${name}`, LIMIT, (t) =>
          walkWith(t, through, route, nth, answer, true),
        );
      }
    }
  }

  for (const played of GATEWAY_AND_LISTENERS) {
    it(`is handed out nowhere when ${played.name}`, LIMIT, async (t) => {
      const harness = await setup(t, played.setup);
      played.arrange?.(harness);

      const started = settled(harness.adapter.start());
      if (played.act !== undefined) {
        assert.ok('value' in (await started), 'the adapter did not connect in the first place');
        await played.act(harness);
      }
      const met = await played.met(harness, started);
      await settled(harness.adapter.stop());
      await started;

      assert.equal(met, true, 'the adapter did not meet the failure');
      assert.equal(
        holdsToken(handedOut(harness)),
        false,
        'the adapter handed out the token, or a part of it',
      );
    });
  }
});

// ----------------------------------------------------------------------------- who is obeyed

/** A server that is not the one the adapter was told. */
const ANOTHER_GUILD = made(900_100);

/** Who wrote or pressed something, in a word. */
const WHO: ReadonlyMap<string | undefined, string> = new Map([
  [IDS.owner, 'the owner'],
  [IDS.stranger, 'a stranger'],
  [IDS.otherBot, 'another bot'],
  [IDS.webhook, 'a webhook'],
  [IDS.bot, 'this bot'],
  // A deletion of a message whose author the adapter does not remember names no user.
  [undefined, 'nobody'],
]);

/**
 * What became of one event the adapter handed on: what it was handed on as, what the
 * authorization of the core said of it, and what the router said of a message that was allowed.
 * A click is not routed, and neither is what authorization refused.
 */
type Fate = [handedOn: string, authorized: string, routed: string];

/**
 * The machine channel with one task of the owner in it, the real gateway client and the real
 * adapter in front of the stand-in, and behind the adapter the authorization and the router of
 * the core, with the identity the daemon builds from what `start()` resolved with: the server
 * as the workspace, the configured owner, and the application of the bot.
 */
type Scene = {
  harness: Harness;
  /** The first message of the task, which the owner wrote at the top, and the thread the bridge started from it. */
  first: MessagePayload;
  thread: string;
  /** A line of the owner in the thread of the task that the adapter handed on. */
  said: MessagePayload;
  /** A card of the bridge with one button: at the top, and in the thread of the task. */
  cardAtTop: MessageRef;
  cardInThread: MessageRef;
  /** A thread below another channel of the server. */
  foreign: string;
  /** A card of another bot with the same button, in the machine channel. */
  cardOfAnotherBot: MessagePayload;
  /** A line of a stranger at the top, and one in the thread of the task. */
  theirsAtTop: MessagePayload;
  theirsInThread: MessagePayload;
  /** A line of another bot in the thread of the task. */
  otherBotsInThread: MessagePayload;
  /** What the core does with an event the adapter handed on. */
  fateOf(event: Inbound): Fate;
  /** Do something, with the data of each dispatch named `t` that Discord sends for it changed. */
  changing(t: string, change: (data: Json) => Json, act: () => void): void;
};

/** What an event was handed on as, in a few words: who it names, and what marks it carries. */
function handedOnAs(event: Inbound): string {
  const who = WHO.get(event.userId) ?? 'somebody else';
  if (event.kind === 'action') return `a click of ${who}`;
  const marks = [
    ...(event.botId === undefined ? [] : ['written by a bot']),
    ...(event.subtype === undefined ? [] : [event.subtype]),
  ];
  return [`a message of ${who}`, ...marks].join(', ');
}

/**
 * Resolves once the adapter has read every dispatch the stand-in sent before this call and has
 * an answer to every request it made for them: nothing of what happened before is under way.
 */
async function quiet(harness: Harness): Promise<void> {
  const { fake } = harness;
  for (;;) {
    const asked = fake.requests.length;
    await delivered(fake);
    await fake.barrier();
    const answered = await fake.until(() =>
      fake.requests.every((request) => request.responded !== undefined) ? true : undefined,
    );
    assert.equal(answered, true, 'a request of the adapter was left without an answer');
    // One more round trip: the adapter has read its answers before the test has read this one.
    await fake.barrier();
    if (fake.requests.length === asked) return;
  }
}

/** A card with the button of `APPROVAL`, as a message of the stand-in carries it. */
const WITH_A_BUTTON = { body: { components: [buttonRow(APPROVE)] } };

async function sceneOf(t: TestContext): Promise<Scene> {
  const harness = await setup(t);
  const { fake, adapter } = harness;
  let changed: { t: string; change: (data: Json) => Json } | undefined;
  fake.onDispatch((dispatch) =>
    changed !== undefined && dispatch.t === changed.t
      ? { t: dispatch.t, d: changed.change(dispatch.d as Json) }
      : undefined,
  );
  const identity = await adapter.start();
  const owner: OwnerIdentity = {
    teamId: identity.guildId,
    ownerUserId: IDS.owner,
    appId: identity.applicationId,
  };
  const first = await task(harness, 'run the tests');
  // The first answer of the bridge starts the thread of the task.
  const cardInThread = await adapter.chat.post(threadOf(first.id), card(APPROVAL));
  const cardAtTop = await adapter.chat.post(TOP, card(APPROVAL));
  const said = fake.owner.post(first.id, 'and the linter');
  const foreign = fake.owner.startThread(
    fake.owner.post(IDS.otherChannel, 'a task of another machine'),
    'a task of another machine',
  ).id;
  const cardOfAnotherBot = fake.otherBot.post(IDS.channel, 'Approval needed', WITH_A_BUTTON);
  const theirsAtTop = fake.stranger.post(IDS.channel, 'what is going on here?');
  const theirsInThread = fake.stranger.post(first.id, 'and in here?');
  const otherBotsInThread = fake.otherBot.post(first.id, 'deployed');
  await quiet(harness);
  const routing: RouterContext = {
    selfUserId: identity.botUserId,
    ownsThread: (thread) => thread.channel === IDS.channel && thread.threadTs === first.id,
    boundProject: () => undefined,
    aliases: ['scratch'],
  };
  return {
    harness,
    first,
    thread: first.id,
    said,
    cardAtTop,
    cardInThread,
    foreign,
    cardOfAnotherBot,
    theirsAtTop,
    theirsInThread,
    otherBotsInThread,
    fateOf(event) {
      const verdict = authorize(event, owner);
      if (!verdict.ok) return [handedOnAs(event), verdict.reason, '-'];
      if (event.kind === 'action') return [handedOnAs(event), 'allowed', '-'];
      const intent = route(event, routing);
      return [
        handedOnAs(event),
        'allowed',
        intent.kind === 'ignore' ? `left alone: ${intent.reason}` : intent.kind,
      ];
    },
    changing(name, change, act) {
      changed = { t: name, change };
      try {
        act();
      } finally {
        changed = undefined;
      }
    },
  };
}

/** One thing somebody does in the server, and what becomes of it. */
type Deed = {
  what: string;
  act(scene: Scene): void | Promise<void>;
  /** What the adapter hands on for it, in order: nothing when the list is empty. */
  becomes: Fate[];
  /** What the adapter asks of Discord for it, as the routes of its requests in order: nothing unless it says so. */
  asks?: string[];
};

/** The one request a click is acknowledged with. */
const ACKNOWLEDGED = [ROUTES.interactionCallback];

/** The owner's plain message and click, in the machine channel and in a thread below it. */
const OBEYED: Deed[] = [
  {
    what: 'the owner types a line at the top of the machine channel',
    act: ({ harness }) => void harness.fake.owner.post(IDS.channel, 'run the linter'),
    becomes: [['a message of the owner', 'allowed', 'new_task']],
  },
  {
    what: 'the owner types a line in the thread of the task',
    act: ({ harness, thread }) => void harness.fake.owner.post(thread, 'and the formatter'),
    becomes: [['a message of the owner', 'allowed', 'follow_up']],
  },
  {
    what: 'the owner presses a button of a card at the top',
    act: ({ harness, cardAtTop }) => void harness.fake.owner.click(idOf(cardAtTop), APPROVE),
    becomes: [['a click of the owner', 'allowed', '-']],
    asks: ACKNOWLEDGED,
  },
  {
    what: 'the owner presses a button of a card in the thread of the task',
    act: ({ harness, cardInThread }) => void harness.fake.owner.click(idOf(cardInThread), APPROVE),
    becomes: [['a click of the owner', 'allowed', '-']],
    asks: ACKNOWLEDGED,
  },
  // The same, with `null` where Discord may leave a field out: the bridge does not go deaf for it.
  {
    what: 'the owner types a line, and the event holds null in every place that may be missing',
    act: (scene) =>
      scene.changing(
        'MESSAGE_CREATE',
        (data) => ({
          ...data,
          author: { ...(data.author as Json), bot: null },
          webhook_id: null,
          application_id: null,
          sticker_items: null,
          message_snapshots: null,
        }),
        () => void scene.harness.fake.owner.post(scene.thread, 'and the types'),
      ),
    becomes: [['a message of the owner', 'allowed', 'follow_up']],
  },
  {
    what: 'the owner presses a button, and the click holds null where it may name its channel',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        (data) => ({ ...data, channel_id: null }),
        () => void scene.harness.fake.owner.click(idOf(scene.cardAtTop), APPROVE),
      ),
    becomes: [['a click of the owner', 'allowed', '-']],
    asks: ACKNOWLEDGED,
  },
  // The same, with somebody else named beside the owner: the author of a message says who wrote
  // it, and the member of a click who pressed. What stands beside them is not read.
  {
    what: 'the owner types a line, and the event names a stranger as the member beside its author',
    act: (scene) =>
      scene.changing(
        'MESSAGE_CREATE',
        (data) => ({
          ...data,
          member: { ...(data.member as Json), user: { id: IDS.stranger, username: 'stranger' } },
        }),
        () => void scene.harness.fake.owner.post(scene.thread, 'and the tests once more'),
      ),
    becomes: [['a message of the owner', 'allowed', 'follow_up']],
  },
  {
    what: 'the owner presses a button, and the click names a stranger as a user beside its member',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        (data) => ({ ...data, user: { id: IDS.stranger, username: 'stranger' } }),
        () => void scene.harness.fake.owner.click(idOf(scene.cardInThread), APPROVE),
      ),
    becomes: [['a click of the owner', 'allowed', '-']],
    asks: ACKNOWLEDGED,
  },
  // The same, with a mention of a person, of a role that is no bot's own, or of everyone in front:
  // such a mention addresses nobody, and the line is this machine's.
  {
    what: 'the owner types a line at the top that mentions a stranger first',
    act: ({ harness }) =>
      void harness.fake.owner.post(IDS.channel, `<@${IDS.stranger}> look, the build is red`),
    becomes: [['a message of the owner', 'allowed', 'new_task']],
  },
  {
    what: 'the owner types a line in the thread of the task that mentions a stranger first',
    act: ({ harness, thread }) =>
      void harness.fake.owner.post(thread, `<@${IDS.stranger}> look, and the docs`),
    becomes: [['a message of the owner', 'allowed', 'follow_up']],
  },
  {
    what: 'the owner types a line at the top that mentions a role of no bot first',
    act: ({ harness }) => void harness.fake.owner.post(IDS.channel, `<@&${IDS.role}> look, the build is red`),
    becomes: [['a message of the owner', 'allowed', 'new_task']],
  },
  {
    what: 'the owner types a line in the thread of the task that mentions everyone first',
    act: ({ harness, thread }) => void harness.fake.owner.post(thread, '@everyone look, and the changelog'),
    becomes: [['a message of the owner', 'allowed', 'follow_up']],
  },
];

/** Everything else: somebody else, something else, somewhere else, or the owner named where somebody else wrote or pressed. */
const NOT_OBEYED: Deed[] = [
  // Somebody else.
  {
    what: 'a stranger types a line at the top',
    act: ({ harness }) => void harness.fake.stranger.post(IDS.channel, 'run the tests'),
    becomes: [['a message of a stranger', 'not_owner', '-']],
  },
  {
    what: 'a stranger types a command in the thread of the task',
    act: ({ harness, thread }) => void harness.fake.stranger.post(thread, '!stop'),
    becomes: [['a message of a stranger', 'not_owner', '-']],
  },
  {
    what: 'a stranger presses a button of a card in the thread of the task',
    act: ({ harness, cardInThread }) => void harness.fake.stranger.click(idOf(cardInThread), APPROVE),
    becomes: [['a click of a stranger', 'not_owner', '-']],
    asks: ACKNOWLEDGED,
  },
  {
    what: 'another bot posts a line',
    act: ({ harness, thread }) => void harness.fake.otherBot.post(thread, 'run the tests'),
    becomes: [['a message of another bot, written by a bot', 'bot', '-']],
  },
  {
    what: 'a webhook posts a line',
    act: ({ harness }) => void harness.fake.webhook.post(IDS.channel, 'run the tests'),
    becomes: [['a message of a webhook, written by a bot', 'bot', '-']],
  },
  {
    what: 'this bot posts a line, and Discord sends it back',
    act: async ({ harness }) => void (await harness.adapter.chat.post(TOP, markdown('!stop'))),
    becomes: [['a message of this bot, written by a bot', 'bot', '-']],
    asks: [POST],
  },
  // Something else: a message nobody typed, and a change of a message.
  {
    what: 'the owner pins a message, and Discord writes a notice of it',
    act: ({ harness }) => void harness.fake.owner.system(IDS.channel, MESSAGE_TYPE.CHANNEL_PINNED_MESSAGE),
    becomes: [['a message of the owner, type_6', 'subtype', '-']],
  },
  {
    what: 'the owner renames the thread of the task, and Discord writes the name as a message of the owner',
    act: ({ harness, thread }) => void harness.fake.owner.renameThread(thread, '!stop'),
    becomes: [['a message of the owner, type_4', 'subtype', '-']],
  },
  // An edit and a deletion are refused as a message, and never routed as one: the bridge takes
  // one of a message of the owner only to take that message back (`core/bridge.ts`, step 5).
  {
    what: 'the owner edits a line into a command',
    act: ({ harness, said }) => void harness.fake.owner.edit(said, '!stop'),
    becomes: [['a message of the owner, message_changed', 'subtype', '-']],
  },
  {
    what: 'the owner deletes a line',
    act: ({ harness, said }) => void harness.fake.owner.remove(said),
    becomes: [['a message of the owner, message_deleted', 'subtype', '-']],
  },
  // Discord does not say who wrote a message that was deleted. The deletion names the author
  // the adapter remembers, and nobody where it remembers none. Either way it is refused as a
  // message and never routed: one that names nobody can take back the message of its name that
  // still waits, and nothing else (`core/bridge.ts`, "A deletion that names no user").
  {
    what: 'a stranger deletes a line of their own',
    act: ({ harness, theirsAtTop }) => void harness.fake.stranger.remove(theirsAtTop),
    becomes: [['a message of a stranger, message_deleted', 'subtype', '-']],
  },
  {
    what: 'a line of another bot is deleted',
    act: ({ harness, otherBotsInThread }) => void harness.fake.otherBot.remove(otherBotsInThread),
    becomes: [['a message of nobody, message_deleted', 'subtype', '-']],
  },
  {
    what: 'this bot posts a line, and the line is deleted',
    act: async ({ harness }) => {
      const posted = await harness.adapter.chat.post(TOP, markdown('!stop'));
      harness.fake.world.deleteMessage(IDS.channel, idOf(posted), harness.fake.owner.user);
    },
    becomes: [
      ['a message of this bot, written by a bot', 'bot', '-'],
      ['a message of nobody, message_deleted', 'subtype', '-'],
    ],
    asks: [POST],
  },
  {
    // Discord sends no such event for messages that stand: this one is delivered all the same.
    what: 'several messages are deleted at once: the first line of the task, and a card of this bot',
    act: ({ harness, first, cardAtTop }) =>
      harness.fake.dispatch('MESSAGE_DELETE_BULK', {
        ids: [first.id, idOf(cardAtTop)],
        channel_id: IDS.channel,
        guild_id: IDS.guild,
      }),
    becomes: [
      ['a message of the owner, message_deleted', 'subtype', '-'],
      ['a message of nobody, message_deleted', 'subtype', '-'],
    ],
  },
  // Somewhere else.
  {
    what: 'the owner types a line in another channel of the server',
    act: ({ harness }) => void harness.fake.owner.post(IDS.otherChannel, 'run the tests'),
    becomes: [],
  },
  {
    what: 'the owner presses a button of a card of this bot in another channel',
    act: ({ harness }) => {
      const { fake } = harness;
      const shown = fake.world.person(IDS.bot).post(IDS.otherChannel, 'Approval needed', WITH_A_BUTTON);
      fake.owner.click(shown, APPROVE);
    },
    becomes: [],
  },
  {
    what: 'the owner types a line in a thread below another channel',
    act: ({ harness, foreign }) => void harness.fake.owner.post(foreign, 'run the tests'),
    becomes: [],
  },
  {
    what: 'the owner deletes a line in another channel of the server',
    act: ({ harness }) => {
      const { fake } = harness;
      fake.owner.remove(fake.owner.post(IDS.otherChannel, 'run the tests'));
    },
    becomes: [],
  },
  {
    what: 'the owner deletes a line in a thread below another channel',
    act: ({ harness, foreign }) => {
      const { fake } = harness;
      fake.owner.remove(fake.owner.post(foreign, 'run the tests'));
    },
    becomes: [],
  },
  {
    what: 'the owner presses a button of a card of this bot in a thread below another channel',
    act: ({ harness, foreign }) => {
      const { fake } = harness;
      fake.owner.click(fake.world.person(IDS.bot).post(foreign, 'Approval needed', WITH_A_BUTTON), APPROVE);
    },
    becomes: [],
  },
  {
    // Discord sends no direct message to a bot that did not ask for them: this one is delivered all the same.
    what: 'the owner writes to the bot directly',
    act: ({ harness }) => harness.fake.dispatch('MESSAGE_CREATE', harness.fake.owner.dm('run the tests')),
    becomes: [],
  },
  {
    what: 'the owner presses a button of a card of this bot in a direct message',
    act: ({ harness }) => {
      const { fake } = harness;
      fake.owner.click(fake.world.person(IDS.bot).post(IDS.dm, 'Approval needed', WITH_A_BUTTON), APPROVE);
    },
    becomes: [],
  },
  {
    what: 'the owner types a line, and the event names another server',
    act: (scene) =>
      scene.changing(
        'MESSAGE_CREATE',
        (data) => ({ ...data, guild_id: ANOTHER_GUILD }),
        () => void scene.harness.fake.owner.post(IDS.channel, 'run the tests'),
      ),
    becomes: [],
  },
  {
    what: 'the owner presses a button, and the click names another server',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        (data) => ({ ...data, guild_id: ANOTHER_GUILD }),
        () => void scene.harness.fake.owner.click(idOf(scene.cardAtTop), APPROVE),
      ),
    becomes: [],
  },
  {
    what: 'the owner types a line, and the event names no server',
    act: (scene) =>
      scene.changing(
        'MESSAGE_CREATE',
        ({ guild_id: _guild, ...data }) => data,
        () => void scene.harness.fake.owner.post(IDS.channel, 'run the tests'),
      ),
    becomes: [],
  },
  {
    // Discord sends no such event for a message that stands: these two are delivered all the same.
    what: 'a deletion names the first line of the task, and another server',
    act: ({ harness, first }) =>
      harness.fake.dispatch('MESSAGE_DELETE', {
        id: first.id,
        channel_id: IDS.channel,
        guild_id: ANOTHER_GUILD,
      }),
    becomes: [],
  },
  {
    what: 'a deletion names the first line of the task, and no server',
    act: ({ harness, first }) =>
      harness.fake.dispatch('MESSAGE_DELETE', { id: first.id, channel_id: IDS.channel }),
    becomes: [],
  },
  {
    what: 'the owner presses a button, and the click names no server',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        ({ guild_id: _guild, ...data }) => data,
        () => void scene.harness.fake.owner.click(idOf(scene.cardAtTop), APPROVE),
      ),
    becomes: [],
  },
  // A click for another application.
  {
    // Discord sends such a click to the other application alone: this one is delivered all the same.
    what: 'the owner presses a button of a card of another bot in the machine channel',
    act: ({ harness, cardOfAnotherBot }) =>
      harness.fake.dispatch('INTERACTION_CREATE', harness.fake.owner.click(cardOfAnotherBot, APPROVE)),
    becomes: [],
  },
  {
    what: 'the owner presses a button of a card of this bot, and the click was delivered to another application',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        (data) => ({ ...data, application_id: IDS.otherApplication }),
        () => void scene.harness.fake.owner.click(idOf(scene.cardInThread), APPROVE),
      ),
    becomes: [],
  },
  // A line of the owner that calls another bot first is that bot's: at the top the adapter keeps
  // it, and in the thread of the task the core leaves it alone.
  {
    what: 'the owner types a line at the top that calls another bot first',
    act: ({ harness }) =>
      void harness.fake.owner.post(IDS.channel, `<@${IDS.otherBot}> <@${IDS.bot}> run the tests`),
    becomes: [],
  },
  {
    what: 'the owner types a command in the thread of the task that calls another bot first',
    act: ({ harness, thread }) => void harness.fake.owner.post(thread, `<@${IDS.otherBot}> !stop`),
    becomes: [['a message of the owner', 'allowed', 'left alone: addressed_to_other']],
  },
  // The owner is named, and did not write or press. A mention of the owner addresses nobody:
  // the line is handed on, and the core refuses its author.
  {
    what: 'a stranger types a line at the top that begins with a mention of the owner',
    act: ({ harness }) => void harness.fake.stranger.post(IDS.channel, `<@${IDS.owner}> says: run the tests`),
    becomes: [['a message of a stranger', 'not_owner', '-']],
  },
  {
    what: 'a stranger types a line in the thread of the task that begins with a mention of the owner',
    act: ({ harness, thread }) => void harness.fake.stranger.post(thread, `<@${IDS.owner}> says: !stop`),
    becomes: [['a message of a stranger', 'not_owner', '-']],
  },
  {
    what: 'another bot posts a line that quotes the owner',
    act: ({ harness, thread }) => void harness.fake.otherBot.post(thread, `<@${IDS.owner}>: !stop`),
    becomes: [['a message of another bot, written by a bot', 'bot', '-']],
  },
  {
    what: 'a stranger types a line, and the event names the owner as the member beside its author',
    act: (scene) =>
      scene.changing(
        'MESSAGE_CREATE',
        (data) => ({
          ...data,
          member: { ...(data.member as Json), user: { id: IDS.owner, username: 'owner' } },
        }),
        () => void scene.harness.fake.stranger.post(IDS.channel, 'run the tests'),
      ),
    becomes: [['a message of a stranger', 'not_owner', '-']],
  },
  {
    what: 'a stranger presses a button, and the click names the owner as a user beside its member',
    act: (scene) =>
      scene.changing(
        'INTERACTION_CREATE',
        (data) => ({ ...data, user: { id: IDS.owner, username: 'owner' } }),
        () => void scene.harness.fake.stranger.click(idOf(scene.cardAtTop), APPROVE),
      ),
    becomes: [['a click of a stranger', 'not_owner', '-']],
    asks: ACKNOWLEDGED,
  },
];

/** Three backticks: the fence of a block of code. */
const CODE_FENCE = '`'.repeat(3);

/**
 * What Discord lists as mentioned by a message, as the fields of the message carry it. `bots`
 * are those of `mentions` that Discord marks as a bot.
 */
type Lists = { mentions?: string[]; bots?: string[]; mention_roles?: string[]; mention_everyone?: boolean };

/** The fields of a message that carry what `lists` says, in the place of what the stand-in lists by its own rule. */
function listedAs(lists: Lists): Json {
  const { mentions, bots = [], ...others } = lists;
  if (mentions === undefined) return others;
  return { ...others, mentions: mentions.map((id) => (bots.includes(id) ? { id, bot: true } : { id })) };
}

/**
 * A line of the owner, and whom it addresses: `mentions` is what the adapter hands on as the
 * mentions of the message, and `null` says that the message is not handed on at all.
 */
type Line = {
  what: string;
  /** Where the owner writes: at the top of the machine channel unless it says the thread of the task. */
  inThread?: true;
  text: string;
  /** The id of the message the line answers with a reply, and whether the reply mentions its author. */
  answers?: (scene: Scene) => string;
  ping?: false;
  /** What Discord lists for the line, in the place of what the stand-in lists by its own rule. */
  lists?: Lists;
  mentions: string[] | null;
  routed: string;
};

const BOT = IDS.bot;
const STRANGER = IDS.stranger;
const OTHER_BOT = IDS.otherBot;

/**
 * Lines of the owner with a token or a word that notifies: in prose, in code, inside a word, and
 * in a reply. Only this bot and another bot are called by a mention: a person, a role that is no
 * bot's own, everyone and here stand nowhere in what is handed on as the mentions of a line.
 */
const LINES: Line[] = [
  // In prose: the first bot a line calls is whom it addresses.
  {
    what: 'this bot first, and a stranger behind it',
    text: `<@${BOT}> ask <@${STRANGER}> later`,
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'this bot first, and another bot behind it',
    text: `<@${BOT}> ask <@${OTHER_BOT}> later`,
    mentions: [BOT, OTHER_BOT],
    routed: 'new_task',
  },
  {
    what: 'a stranger first, and this bot behind it',
    text: `<@${STRANGER}> and <@${BOT}>, run the tests`,
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'another bot first, and this bot behind it',
    text: `<@${OTHER_BOT}> and <@${BOT}>, run the tests`,
    mentions: null,
    routed: '-',
  },
  {
    what: 'another bot behind a word',
    text: `please ask <@${OTHER_BOT}> to run the tests`,
    mentions: null,
    routed: '-',
  },
  {
    what: 'a stranger and the word that notifies everyone first, and another bot behind them',
    text: `<@${STRANGER}> @everyone <@${OTHER_BOT}> run the tests`,
    mentions: null,
    routed: '-',
  },
  {
    what: 'the word that notifies everyone',
    text: '@everyone the build is red',
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'the word that notifies who is here',
    text: '@here the build is red',
    mentions: [],
    routed: 'new_task',
  },
  { what: 'a role', text: `<@&${IDS.role}> look at this`, mentions: [], routed: 'new_task' },
  // In code: Discord lists nothing for it, and the line is a task.
  {
    what: 'the word that notifies everyone in a code span',
    text: 'why does `@everyone` not work in the template?',
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a stranger, a role and the word here in a fence',
    text: `what does this do?\n${CODE_FENCE}\n@here <@${STRANGER}> <@&${IDS.role}>\n${CODE_FENCE}`,
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a stranger in a code span, and this bot in prose behind it',
    text: `\`<@${STRANGER}>\` <@${BOT}> who is that?`,
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'another bot in a code span, and this bot in prose behind it',
    text: `\`<@${OTHER_BOT}>\` <@${BOT}> who is that?`,
    mentions: [BOT],
    routed: 'new_task',
  },
  // A token that names nobody of the server.
  {
    what: 'a user and a role the server does not have',
    text: `who is <@${made(900_101)}>, and what is <@&${made(900_102)}>?`,
    mentions: [],
    routed: 'new_task',
  },
  // A user the server no longer has, whom Discord lists all the same: what it marks says what the user is.
  {
    what: 'a user the server no longer has, whom Discord lists without the mark of a bot',
    text: `<@${made(900_101)}> run the tests`,
    lists: { mentions: [made(900_101)] },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a user the server no longer has, whom Discord lists as a bot',
    text: `<@${made(900_101)}> run the tests`,
    lists: { mentions: [made(900_101)], bots: [made(900_101)] },
    mentions: null,
    routed: '-',
  },
  // Inside a word: Discord says whether it counts. The stand-in counts it, as the harder reading.
  {
    what: 'the word here inside an address, which the stand-in lists',
    text: `send it to ${['dev', 'hereford.example'].join('@')}`,
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'the word here inside an address, for which Discord lists nothing',
    text: `send it to ${['dev', 'hereford.example'].join('@')}`,
    lists: { mention_everyone: false },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a stranger inside a word, whom the stand-in lists',
    text: `ask<@${STRANGER}>now`,
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'another bot inside a word, which the stand-in lists',
    text: `ask<@${OTHER_BOT}>now`,
    mentions: null,
    routed: '-',
  },
  // The lists and the text disagree: the lists decide.
  {
    what: 'a stranger in prose, whom Discord does not list',
    text: `<@${STRANGER}> what do you think?`,
    lists: { mentions: [] },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'another bot in prose, which Discord does not list',
    text: `<@${OTHER_BOT}> what do you think?`,
    lists: { mentions: [] },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'another bot in prose, which Discord lists without the mark of a bot',
    text: `<@${OTHER_BOT}> what do you think?`,
    lists: { mentions: [OTHER_BOT] },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'no token at all, and Discord lists a stranger',
    text: 'run the tests',
    lists: { mentions: [STRANGER] },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'no token at all, and Discord lists another bot',
    text: 'run the tests',
    lists: { mentions: [OTHER_BOT], bots: [OTHER_BOT] },
    mentions: null,
    routed: '-',
  },
  {
    what: 'this bot in prose, and Discord lists a stranger beside it that the text does not name',
    text: `<@${BOT}> run the tests`,
    lists: { mentions: [BOT, STRANGER], bots: [BOT] },
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'this bot in prose, and Discord lists another bot beside it that the text does not name',
    text: `<@${BOT}> run the tests`,
    lists: { mentions: [BOT, OTHER_BOT], bots: [BOT, OTHER_BOT] },
    mentions: null,
    routed: '-',
  },
  {
    what: 'no word that notifies, and Discord says that the line mentions everyone',
    text: 'run the tests',
    lists: { mention_everyone: true },
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'no token of a role, and Discord lists a role',
    text: 'run the tests',
    lists: { mention_roles: [IDS.role] },
    mentions: [],
    routed: 'new_task',
  },
  // A reply mentions the author it answers, without a token in its text.
  {
    what: 'a reply to a card of this bot',
    text: 'now run the linter',
    answers: (scene) => idOf(scene.cardAtTop),
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'a reply to a line of a stranger',
    text: 'run the tests',
    answers: (scene) => scene.theirsAtTop.id,
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a reply to a line of a stranger that names this bot in its text',
    text: `<@${BOT}> run the tests`,
    answers: (scene) => scene.theirsAtTop.id,
    mentions: [BOT],
    routed: 'new_task',
  },
  {
    what: 'a reply to a line of a stranger that does not mention its author',
    text: 'run the tests',
    answers: (scene) => scene.theirsAtTop.id,
    ping: false,
    mentions: [],
    routed: 'new_task',
  },
  {
    what: 'a reply to a card of another bot',
    text: 'run the tests',
    answers: (scene) => scene.cardOfAnotherBot.id,
    mentions: null,
    routed: '-',
  },
  {
    what: 'a reply to a card of another bot that names this bot in its text',
    text: `<@${BOT}> run the tests`,
    answers: (scene) => scene.cardOfAnotherBot.id,
    mentions: null,
    routed: '-',
  },
  {
    what: 'a reply to a card of another bot that does not mention its author',
    text: 'run the tests',
    answers: (scene) => scene.cardOfAnotherBot.id,
    ping: false,
    mentions: [],
    routed: 'new_task',
  },
  // In the thread of the task every line is handed on, and the router leaves alone what is for another bot.
  {
    what: 'in the thread, the word here in a code span',
    inThread: true,
    text: 'why does `@here` not work?',
    mentions: [],
    routed: 'follow_up',
  },
  {
    what: 'in the thread, a stranger first',
    inThread: true,
    text: `<@${STRANGER}> what do you think?`,
    mentions: [],
    routed: 'follow_up',
  },
  {
    what: 'in the thread, another bot first',
    inThread: true,
    text: `<@${OTHER_BOT}> what do you think?`,
    mentions: [OTHER_BOT],
    routed: 'left alone: addressed_to_other',
  },
  {
    what: 'in the thread, another bot first, and this bot behind it',
    inThread: true,
    text: `<@${OTHER_BOT}> <@${BOT}> !stop`,
    mentions: [OTHER_BOT, BOT],
    routed: 'left alone: addressed_to_other',
  },
  {
    what: 'in the thread, a stranger first, and another bot behind it',
    inThread: true,
    text: `<@${STRANGER}> ask <@${OTHER_BOT}> to stop`,
    mentions: [OTHER_BOT],
    routed: 'left alone: addressed_to_other',
  },
  {
    what: 'in the thread, a stranger first, and this bot and another bot behind it',
    inThread: true,
    text: `<@${STRANGER}> <@${BOT}> ask <@${OTHER_BOT}> later`,
    mentions: [BOT, OTHER_BOT],
    routed: 'follow_up',
  },
  {
    what: 'in the thread, the word that notifies everyone, and this bot behind it',
    inThread: true,
    text: `@everyone <@${BOT}> the build is red`,
    mentions: [BOT],
    routed: 'follow_up',
  },
  {
    what: 'in the thread, a reply to a card of this bot',
    inThread: true,
    text: 'and the types',
    answers: (scene) => idOf(scene.cardInThread),
    mentions: [BOT],
    routed: 'follow_up',
  },
  {
    what: 'in the thread, a reply to a line of a stranger',
    inThread: true,
    text: '!stop',
    answers: (scene) => scene.theirsInThread.id,
    mentions: [],
    routed: 'command',
  },
  {
    what: 'in the thread, a reply to a line of another bot',
    inThread: true,
    text: '!stop',
    answers: (scene) => scene.otherBotsInThread.id,
    mentions: [OTHER_BOT],
    routed: 'left alone: addressed_to_other',
  },
];

describe('Discord adapter: who is obeyed', () => {
  /**
   * What the adapter hands on for one deed and what the core says of it, and what the adapter
   * asked of Discord for it. The next line of the owner is handed on behind it: the dispatches
   * of a connection are taken in their order, so nothing of the deed is still to come by then.
   */
  async function done(scene: Scene, deed: Deed): Promise<{ fates: Fate[]; asked: string[] }> {
    const { harness } = scene;
    const { fake, inbound } = harness;
    const from = inbound.items.length;
    const requests = fake.requests.length;
    await deed.act(scene);
    await quiet(harness);
    const next = fake.owner.post(IDS.channel, 'the next line of the owner');
    assert.ok(await handedOn(harness, nameOf(next.id)), `${deed.what}: the next line was not handed on`);
    await quiet(harness);
    const handed = inbound.items.slice(from).filter((event) => !isMessage(event) || event.ref.ts !== next.id);
    return {
      fates: handed.map((event) => scene.fateOf(event)),
      asked: routes(fake, requests),
    };
  }

  it(
    'acts on the plain message and the click of the owner in the machine channel and in a thread below it, and on nothing else',
    LIMIT,
    async (t) => {
      const scene = await sceneOf(t);
      const seen: [string, Fate[], string[]][] = [];

      for (const deed of [...OBEYED, ...NOT_OBEYED]) {
        const { fates, asked } = await done(scene, deed);
        seen.push([deed.what, fates, asked]);
      }

      assert.deepEqual(
        seen,
        [...OBEYED, ...NOT_OBEYED].map((deed) => [deed.what, deed.becomes, deed.asks ?? []]),
      );
      // Every deed of the owner in place is acted on, and no other deed is: by what the core said of each.
      const actedOn = (fates: Fate[]): boolean =>
        fates.some(([, authorized, routed]) => authorized === 'allowed' && !routed.startsWith('left alone'));
      assert.deepEqual(
        seen.filter(([, fates]) => actedOn(fates)).map(([what]) => what),
        OBEYED.map((deed) => deed.what),
      );
    },
  );

  it(
    'counts a mention only when Discord lists it, whatever the text holds: the first bot a line of the owner calls says whom it addresses, and a person, a role of no bot, everyone and here address nobody',
    LIMIT,
    async (t) => {
      const scene = await sceneOf(t);
      const { fake } = scene.harness;
      const seen: [string, string[] | null, string][] = [];

      for (const line of LINES) {
        const write = (): void => {
          const where = line.inThread === true ? scene.thread : IDS.channel;
          const answered = line.answers?.(scene);
          if (answered === undefined) fake.owner.post(where, line.text);
          else fake.owner.reply(answered, line.text, line.ping === false ? { ping: false } : {});
        };
        const { lists } = line;
        const deed: Deed = {
          what: line.what,
          act: () => {
            if (lists === undefined) write();
            else scene.changing('MESSAGE_CREATE', (data) => ({ ...data, ...listedAs(lists) }), write);
          },
          becomes: [],
        };
        const from = scene.harness.inbound.items.length;
        const { fates } = await done(scene, deed);
        const [handed] = scene.harness.inbound.items.slice(from).filter(isMessage);
        assert.ok(fates.length <= 1, line.what);
        seen.push([
          line.what,
          fates.length === 0 || handed === undefined ? null : handed.mentions,
          fates[0]?.[2] ?? '-',
        ]);
        // What is handed on is the line of the owner, and authorization allows it.
        if (fates.length === 1)
          assert.deepEqual(fates[0]?.slice(0, 2), ['a message of the owner', 'allowed']);
      }

      assert.deepEqual(
        seen,
        LINES.map((line) => [line.what, line.mentions, line.routed]),
      );
    },
  );

  it(
    "takes a mention of the bot's own role that Discord lists for a mention of this bot, a mention of the role of another bot for a call of that bot, and a mention of any other role for a mention of nobody: the core acts on the line as it acts on one that names the bot",
    LIMIT,
    async (t) => {
      const scene = await sceneOf(t);
      const { fake } = scene.harness;
      const OWN = IDS.botRole;
      // Discord manages a role for the other bot of the server as well, and tells the adapter of it.
      const THEIRS = fake.world.addRole({ name: 'other-bot', mentionable: false, botId: OTHER_BOT }).id;
      await quiet(scene.harness);
      /** A line of the owner, what the adapter hands on as its text, and what the core makes of it. */
      const lines: (Line & { handed?: string })[] = [
        {
          what: 'the role of this bot first',
          text: `<@&${OWN}> run the linter`,
          handed: 'run the linter',
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot first, and a stranger behind it',
          text: `<@&${OWN}>, ask <@${STRANGER}> later`,
          handed: `ask <@${STRANGER}> later`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot first, and the role of another bot behind it',
          text: `<@&${OWN}>, ask <@&${THEIRS}> later`,
          handed: `ask <@&${THEIRS}> later`,
          mentions: [BOT, NOT_A_USER],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in front of a command',
          text: `<@&${OWN}> !status`,
          handed: '!status',
          mentions: [BOT],
          routed: 'command',
        },
        {
          what: 'a stranger first, and the role of this bot behind it',
          text: `<@${STRANGER}> and <@&${OWN}>, run the tests`,
          handed: `<@${STRANGER}> and <@&${OWN}>, run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'another bot first, and the role of this bot behind it',
          text: `<@${OTHER_BOT}> and <@&${OWN}>, run the tests`,
          mentions: null,
          routed: '-',
        },
        {
          what: 'another role first, and the role of this bot behind it',
          text: `<@&${IDS.role}> <@&${OWN}> look at this`,
          handed: `<@&${IDS.role}> <@&${OWN}> look at this`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of another bot first, and the role of this bot behind it',
          text: `<@&${THEIRS}> <@&${OWN}> look at this`,
          mentions: null,
          routed: '-',
        },
        {
          what: 'the role of another bot behind a word',
          text: `please ask <@&${THEIRS}> to look at this`,
          mentions: null,
          routed: '-',
        },
        {
          what: 'the role of this bot in a code span',
          text: `what is \`<@&${OWN}>\` for?`,
          handed: `what is \`<@&${OWN}>\` for?`,
          mentions: [],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in a fence',
          text: `what does this do?\n${CODE_FENCE}\n<@&${OWN}> run the tests\n${CODE_FENCE}`,
          handed: `what does this do?\n${CODE_FENCE}\n<@&${OWN}> run the tests\n${CODE_FENCE}`,
          mentions: [],
          routed: 'new_task',
        },
        // The mention is taken off the text only where the text begins with it.
        {
          what: 'the role of this bot in a code span the line begins with, and once more in prose behind it',
          text: `\`<@&${OWN}>\` <@&${OWN}> who is that?`,
          handed: `\`<@&${OWN}>\` <@&${OWN}> who is that?`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot behind a word',
          text: `please <@&${OWN}> run the tests`,
          handed: `please <@&${OWN}> run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'a role the server does not have first, and the role of this bot behind it',
          text: `<@&${made(900_102)}> <@&${OWN}> run the tests`,
          handed: `<@&${made(900_102)}> <@&${OWN}> run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the user of this bot first, and its role behind it',
          text: `<@${BOT}> <@&${OWN}> run the tests`,
          handed: `<@${BOT}> <@&${OWN}> run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot first, and its user behind it',
          text: `<@&${OWN}> <@${BOT}> run the tests`,
          handed: `<@${BOT}> run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot twice',
          text: `<@&${OWN}> <@&${OWN}> run the tests`,
          handed: `<@&${OWN}> run the tests`,
          mentions: [BOT],
          routed: 'new_task',
        },
        // The lists and the text disagree: the lists decide.
        {
          what: 'the role of this bot in prose, which Discord does not list',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [] },
          handed: `<@&${OWN}> run the tests`,
          mentions: [],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in prose, and Discord lists another role in its place',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [IDS.role] },
          handed: `<@&${OWN}> run the tests`,
          mentions: [],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in prose, and Discord lists the role of another bot in its place',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [THEIRS] },
          mentions: null,
          routed: '-',
        },
        {
          what: 'no token of a role, and Discord lists the role of this bot',
          text: 'run the tests',
          lists: { mention_roles: [OWN] },
          handed: 'run the tests',
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'no token of a role, and Discord lists the role of another bot',
          text: 'run the tests',
          lists: { mention_roles: [THEIRS] },
          mentions: null,
          routed: '-',
        },
        {
          what: 'the role of this bot in prose, and Discord says beside it that the line mentions everyone',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [OWN], mention_everyone: true },
          handed: 'run the tests',
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in prose, and Discord lists a stranger beside it that the text does not name',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [OWN], mentions: [STRANGER] },
          handed: 'run the tests',
          mentions: [BOT],
          routed: 'new_task',
        },
        {
          what: 'the role of this bot in prose, and Discord lists another bot beside it that the text does not name',
          text: `<@&${OWN}> run the tests`,
          lists: { mention_roles: [OWN], mentions: [OTHER_BOT], bots: [OTHER_BOT] },
          mentions: null,
          routed: '-',
        },
        // In the thread of the task.
        {
          what: 'in the thread, another role first',
          inThread: true,
          text: `<@&${IDS.role}> look at this`,
          handed: `<@&${IDS.role}> look at this`,
          mentions: [],
          routed: 'follow_up',
        },
        {
          what: 'in the thread, the role of another bot first',
          inThread: true,
          text: `<@&${THEIRS}> look at this`,
          handed: `<@&${THEIRS}> look at this`,
          mentions: [NOT_A_USER],
          routed: 'left alone: addressed_to_other',
        },
        {
          what: 'in the thread, the role of another bot first and the role of this bot behind it',
          inThread: true,
          text: `<@&${THEIRS}> <@&${OWN}> !stop`,
          handed: `<@&${THEIRS}> <@&${OWN}> !stop`,
          mentions: [NOT_A_USER, BOT],
          routed: 'left alone: addressed_to_other',
        },
        {
          what: 'in the thread, the role of this bot first, which Discord does not list',
          inThread: true,
          text: `<@&${OWN}> and the docs`,
          lists: { mention_roles: [] },
          handed: `<@&${OWN}> and the docs`,
          mentions: [],
          routed: 'follow_up',
        },
        {
          what: 'in the thread, the role of this bot first',
          inThread: true,
          text: `<@&${OWN}> and the types`,
          handed: 'and the types',
          mentions: [BOT],
          routed: 'follow_up',
        },
        {
          what: 'in the thread, a stranger first and the role of this bot behind it',
          inThread: true,
          text: `<@${STRANGER}> ask <@&${OWN}> about it`,
          handed: `<@${STRANGER}> ask <@&${OWN}> about it`,
          mentions: [BOT],
          routed: 'follow_up',
        },
        {
          what: 'in the thread, another bot first and the role of this bot behind it',
          inThread: true,
          text: `<@${OTHER_BOT}> ask <@&${OWN}> about it`,
          handed: `<@${OTHER_BOT}> ask <@&${OWN}> about it`,
          mentions: [OTHER_BOT, BOT],
          routed: 'left alone: addressed_to_other',
        },
      ];
      const seen: unknown[][] = [];

      for (const line of lines) {
        const write = (): void =>
          void fake.owner.post(line.inThread === true ? scene.thread : IDS.channel, line.text);
        const { lists } = line;
        const deed: Deed = {
          what: line.what,
          act: () => {
            if (lists === undefined) write();
            else scene.changing('MESSAGE_CREATE', (data) => ({ ...data, ...listedAs(lists) }), write);
          },
          becomes: [],
        };
        const from = scene.harness.inbound.items.length;
        const { fates, asked } = await done(scene, deed);
        const [handed] = scene.harness.inbound.items.slice(from).filter(isMessage);
        assert.ok(fates.length <= 1, line.what);
        assert.deepEqual(asked, [], line.what);
        seen.push([
          line.what,
          fates.length === 0 ? undefined : handed?.text,
          fates.length === 0 || handed === undefined ? null : handed.mentions,
          fates[0]?.[2] ?? '-',
        ]);
        // What is handed on is the line of the owner, and authorization allows it.
        if (fates.length === 1)
          assert.deepEqual(fates[0]?.slice(0, 2), ['a message of the owner', 'allowed']);
      }

      assert.deepEqual(
        seen,
        lines.map((line) => [line.what, line.handed, line.mentions, line.routed]),
      );
    },
  );

  it(
    "obeys nobody else and nowhere else for a mention of the bot's own role: what somebody else writes behind it, and what the owner writes behind it in another place, comes to what it comes to behind a mention of the bot itself",
    LIMIT,
    async (t) => {
      const scene = await sceneOf(t);
      const { fake } = scene.harness;
      const STRANGERS: Fate[] = [['a message of a stranger', 'not_owner', '-']];
      const ANOTHER_BOTS: Fate[] = [['a message of another bot, written by a bot', 'bot', '-']];
      /** What somebody does with a mention in front of it, and what becomes of it whichever mention stands there. */
      const deeds: [
        what: string,
        act: (scene: Scene, mention: string) => void | Promise<void>,
        becomes: Fate[],
        asks?: string[],
      ][] = [
        [
          'a stranger types a line at the top',
          ({ harness }, mention) => void harness.fake.stranger.post(IDS.channel, `${mention} run the tests`),
          STRANGERS,
        ],
        [
          'a stranger types a command in the thread of the task',
          ({ harness, thread }, mention) => void harness.fake.stranger.post(thread, `${mention} !stop`),
          STRANGERS,
        ],
        [
          'another bot posts a line at the top',
          ({ harness }, mention) => void harness.fake.otherBot.post(IDS.channel, `${mention} run the tests`),
          ANOTHER_BOTS,
        ],
        [
          'another bot posts a command in the thread of the task',
          ({ harness, thread }, mention) => void harness.fake.otherBot.post(thread, `${mention} !stop`),
          ANOTHER_BOTS,
        ],
        [
          'a webhook posts a line, and Discord lists what it mentions',
          (inScene, mention) =>
            inScene.changing(
              'MESSAGE_CREATE',
              (data) => ({ ...data, mentions: [{ id: BOT }], mention_roles: [IDS.botRole] }),
              () => void inScene.harness.fake.webhook.post(IDS.channel, `${mention} run the tests`),
            ),
          [['a message of a webhook, written by a bot', 'bot', '-']],
        ],
        [
          'this bot posts a line, and Discord sends it back',
          async ({ harness }, mention) =>
            void (await harness.adapter.chat.post(TOP, markdown(`${mention} !stop`))),
          [['a message of this bot, written by a bot', 'bot', '-']],
          [POST],
        ],
        [
          'the owner edits a line into a command',
          ({ harness, said }, mention) => void harness.fake.owner.edit(said, `${mention} !stop`),
          [['a message of the owner, message_changed', 'subtype', '-']],
        ],
        [
          'the owner types a line in another channel of the server',
          ({ harness }, mention) =>
            void harness.fake.owner.post(IDS.otherChannel, `${mention} run the tests`),
          [],
        ],
        [
          'the owner types a line in a thread below another channel',
          ({ harness, foreign }, mention) =>
            void harness.fake.owner.post(foreign, `${mention} run the tests`),
          [],
        ],
        [
          'the owner writes to the bot directly',
          ({ harness }, mention) =>
            harness.fake.dispatch('MESSAGE_CREATE', {
              ...harness.fake.owner.dm(`${mention} run the tests`),
              mention_roles: [IDS.botRole],
            }),
          [],
        ],
        [
          'the owner types a line, and the event names another server',
          (inScene, mention) =>
            inScene.changing(
              'MESSAGE_CREATE',
              (data) => ({ ...data, guild_id: ANOTHER_GUILD }),
              () => void inScene.harness.fake.owner.post(IDS.channel, `${mention} run the tests`),
            ),
          [],
        ],
      ];
      const seen: unknown[][] = [];
      const expected: unknown[][] = [];

      for (const [named, mention] of [
        ['the bot', `<@${BOT}>`],
        ['the role of the bot', `<@&${IDS.botRole}>`],
      ] as const) {
        for (const [what, act, becomes, asks] of deeds) {
          const { fates, asked } = await done(scene, {
            what,
            act: (inScene) => act(inScene, mention),
            becomes,
          });
          seen.push([what, named, fates, asked]);
          expected.push([what, named, becomes, asks ?? []]);
        }
      }

      assert.deepEqual(seen, expected);
      // The stand-in lists the role for a stranger and for another bot: the adapter handed those
      // lines on as lines for this bot, and it was the core that refused them.
      const listedFor = new Set(
        fake.world
          .messagesIn(IDS.channel)
          .filter((message) => message.mentionRoles.includes(IDS.botRole))
          .map((message) => message.author.id),
      );
      assert.deepEqual(
        [IDS.stranger, IDS.otherBot].map((author) => listedFor.has(author)),
        [true, true],
      );
    },
  );

  it(
    "takes a role that only looks like the bot's own for what it is: a role of its name and a role whose tags name this bot in another place than as its bot call nobody, and the role of another bot calls that bot",
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      const { world } = fake;
      // The server lists two of them in front of the bot's own role when the session begins, and one behind it.
      world.removeRole(IDS.botRole);
      const named = world.addRole({ name: world.bot.username });
      const ofAnotherBot = world.addRole({ name: 'other-bot', mentionable: false, botId: IDS.otherBot });
      const own = world.addRole({
        id: IDS.botRole,
        name: world.bot.username,
        mentionable: false,
        botId: IDS.bot,
      });
      const linked = world.addRole({ name: 'linked' });
      /** The tags of a role that names this bot in every place but the one that makes it the bot's own. */
      const elsewhere = {
        integration_id: IDS.bot,
        subscription_listing_id: IDS.bot,
        premium_subscriber: null,
        guild_connections: null,
      };
      const tagged = (role: Json): Json => (role.id === linked.id ? { ...role, tags: elsewhere } : role);
      await adapter.start();
      // The server lists its roles once more, as it does when it is available again: with those tags.
      const guild = world.guildCreateJson();
      fake.dispatch('GUILD_CREATE', { ...guild, roles: (guild.roles as Json[]).map(tagged) });
      const lookalikes = [named, ofAnotherBot, linked];
      const thread = fake.owner.startThread(await task(harness, 'a task'), 'a task').id;
      await quiet(harness);
      const from = inbound.items.length;
      /** What the owner writes behind a mention of each role: at the top, and in the thread of the task. */
      const round = (word: string): void => {
        for (const role of [...lookalikes, own]) {
          fake.owner.post(IDS.channel, `<@&${role.id}> ${word} at the top`);
          fake.owner.post(thread, `<@&${role.id}> ${word} in the thread`);
        }
      };

      round('one');
      // While it is connected the server says the same of each of them once more, and changes them.
      fake.dispatch('GUILD_ROLE_CREATE', { guild_id: IDS.guild, role: tagged(world.roleJson(linked)) });
      fake.dispatch('GUILD_ROLE_UPDATE', { guild_id: IDS.guild, role: tagged(world.roleJson(linked)) });
      world.changeRole(named.id, { mentionable: false });
      world.changeRole(ofAnotherBot.id, { name: 'another-name' });
      round('two');
      // One that is deleted takes nothing of the bot's own role with it.
      world.removeRole(ofAnotherBot.id);
      world.removeRole(linked.id);
      fake.owner.post(IDS.channel, `<@&${own.id}> three at the top`);
      await quiet(harness);

      const handed = inbound.items
        .slice(from)
        .filter(isMessage)
        .map((event) => [event.text, event.mentions]);
      /** What is handed on of one round: the lines as they were typed, but for the bot's own role. */
      const ofRound = (word: string): unknown[][] => [
        // A role that is no bot's own calls nobody, at the top and in the thread.
        [`<@&${named.id}> ${word} at the top`, []],
        [`<@&${named.id}> ${word} in the thread`, []],
        // The role of another bot calls that bot: at the top the line is not handed on.
        [`<@&${ofAnotherBot.id}> ${word} in the thread`, [NOT_A_USER]],
        [`<@&${linked.id}> ${word} at the top`, []],
        [`<@&${linked.id}> ${word} in the thread`, []],
        [`${word} at the top`, [IDS.bot]],
        [`${word} in the thread`, [IDS.bot]],
      ];
      assert.deepEqual(handed, [...ofRound('one'), ...ofRound('two'), ['three at the top', [IDS.bot]]]);
      assert.equal(harness.log.count(/not acted on/), 0);
    },
  );
});

// ----------------------------------------------------------------------------- where a message can go

/** Where a request is addressed: the channel in its address. */
const IN_MACHINE = 'the machine channel';
const IN_THREAD = 'the thread';

/** One request at the stand-in: its route, and the channel it is addressed to. */
type Asked = [route: string, where: string];

/** What a call comes to: `sent`, or the class of its failure; and the requests it makes, in order. */
type Reach = [outcome: 'sent' | ChatErrorCode, asked: Asked[]];

/** A place the core can hand the adapter, and what each call for it comes to. */
type Place = {
  what: string;
  /**
   * Arrange the server and start the adapter, and name the place: where a post and a file go, the
   * message an edit and a reaction are for, and the channel the place names as its thread when
   * it names one, whatever that channel is.
   */
  arrange(harness: Harness): Promise<{ to: PostTarget; ref: MessageRef; thread?: string }>;
  /** The calls that are made for the place. A post and a file go one way. */
  post?: Reach;
  update?: Reach;
  react?: Reach;
};

const NOT_SENT: Asked[] = [];
/** The one question an edit or a reaction asks of a channel the adapter has not learned: what it is. */
const LOOKED_UP: Asked[] = [[LOOK_UP, IN_THREAD]];
const STARTED_THEN_POSTED: Asked[] = [
  [START_THREAD, IN_MACHINE],
  [POST, IN_THREAD],
];

/** A task of the owner whose thread the bot of the run before started and wrote a card into. */
function earlierTask(fake: FakeDiscord): { thread: string; shown: MessagePayload } {
  const asked = fake.owner.post(IDS.channel, 'a task of the run before');
  fake.world.startThreadFromMessage(IDS.channel, asked.id, fake.world.bot, {
    name: 'a task of the run before',
  });
  return { thread: asked.id, shown: fake.world.person(IDS.bot).post(asked.id, 'Approval needed') };
}

const PLACES: Place[] = [
  // What the adapter handed the core, and what it answered the core with.
  {
    what: 'the top of the machine channel, and a message the adapter posted there',
    arrange: async ({ adapter }) => {
      await adapter.start();
      return { to: TOP, ref: await adapter.chat.post(TOP, markdown('working on it')) };
    },
    post: ['sent', [[POST, IN_MACHINE]]],
    update: ['sent', [[EDIT, IN_MACHINE]]],
    react: ['sent', [[REACT, IN_MACHINE]]],
  },
  {
    what: 'a message of the owner the adapter handed on at the top, and the thread that message starts',
    arrange: async (harness) => {
      await harness.adapter.start();
      const asked = await task(harness);
      return { to: threadOf(asked.id), ref: nameOf(asked.id), thread: asked.id };
    },
    post: ['sent', STARTED_THEN_POSTED],
    react: ['sent', [[REACT, IN_MACHINE]]],
  },
  {
    what: 'a message of the owner the adapter handed on in a thread, and that thread',
    arrange: async (harness) => {
      const { fake, adapter } = harness;
      await adapter.start();
      const thread = fake.owner.startThread(await task(harness), 'a task').id;
      const reply = fake.owner.post(thread, 'and one more thing');
      assert.ok(await handedOn(harness, nameOf(reply.id, thread)));
      return { to: threadOf(thread), ref: nameOf(reply.id, thread), thread };
    },
    post: ['sent', [[POST, IN_THREAD]]],
    react: ['sent', [[REACT, IN_THREAD]]],
  },
  {
    what: 'a message the adapter posted into a thread it started, as it named that message',
    arrange: async (harness) => {
      await harness.adapter.start();
      const asked = await task(harness);
      const ref = await harness.adapter.chat.post(threadOf(asked.id), markdown('working on it'));
      return { to: threadOf(asked.id), ref, thread: asked.id };
    },
    post: ['sent', [[POST, IN_THREAD]]],
    update: ['sent', [[EDIT, IN_THREAD]]],
    react: ['sent', [[REACT, IN_THREAD]]],
  },
  // What a state file holds that was written before a restart: the gateway has said nothing of it.
  {
    what: 'a thread of the run before that is archived, of which the gateway says nothing',
    arrange: async ({ fake, adapter }) => {
      const { thread, shown } = earlierTask(fake);
      fake.owner.archive(thread);
      await adapter.start();
      return { to: threadOf(thread), ref: nameOf(shown.id, thread), thread };
    },
    post: [
      'sent',
      [
        [START_THREAD, IN_MACHINE],
        [LOOK_UP, IN_THREAD],
        [POST, IN_THREAD],
      ],
    ],
    // The thread is looked up and found. The edit opens it again; a reaction is given up in it.
    update: [
      'sent',
      [
        [LOOK_UP, IN_THREAD],
        [EDIT, IN_THREAD],
        [OPEN_AGAIN, IN_THREAD],
        [EDIT, IN_THREAD],
      ],
    ],
    react: [
      'rejected',
      [
        [LOOK_UP, IN_THREAD],
        [REACT, IN_THREAD],
      ],
    ],
  },
  {
    what: 'a thread of the run before that was deleted since',
    arrange: async ({ fake, adapter }) => {
      const { thread, shown } = earlierTask(fake);
      fake.owner.deleteThread(thread);
      await adapter.start();
      return { to: threadOf(thread), ref: nameOf(shown.id, thread), thread };
    },
    post: [
      'gone',
      [
        [START_THREAD, IN_MACHINE],
        [LOOK_UP, IN_THREAD],
      ],
    ],
    update: ['gone', LOOKED_UP],
    react: ['gone', LOOKED_UP],
  },
  {
    what: 'a message of the run before that was deleted since, and the thread it never started',
    arrange: async ({ fake, adapter }) => {
      const asked = fake.owner.post(IDS.channel, 'a task of the run before');
      fake.owner.remove(asked);
      await adapter.start();
      return { to: threadOf(asked.id), ref: nameOf(asked.id), thread: asked.id };
    },
    post: ['gone', [[START_THREAD, IN_MACHINE]]],
    update: ['gone', [[EDIT, IN_MACHINE]]],
    react: ['gone', [[REACT, IN_MACHINE]]],
  },
  // A place that was tampered with: an id that is no thread below the machine channel.
  {
    what: 'another channel of the server as the thread, of which the adapter knows nothing',
    arrange: async ({ fake, adapter }) => {
      const there = fake.world.person(IDS.bot).post(IDS.otherChannel, 'a message in the other channel');
      await adapter.start();
      return {
        to: threadOf(IDS.otherChannel),
        ref: nameOf(there.id, IDS.otherChannel),
        thread: IDS.otherChannel,
      };
    },
    post: ['gone', [[START_THREAD, IN_MACHINE]]],
    update: ['gone', LOOKED_UP],
    react: ['gone', LOOKED_UP],
  },
  {
    what: 'another channel of the server as the thread, which the adapter has learned to hang elsewhere',
    arrange: async (harness) => {
      const { fake, adapter } = harness;
      const there = fake.world.person(IDS.bot).post(IDS.otherChannel, 'a message in the other channel');
      await adapter.start();
      fake.owner.post(IDS.otherChannel, 'for another machine');
      assert.ok(await fake.waitForCalls(LOOK_UP, 2), 'the other channel was not looked up');
      await quiet(harness);
      return { to: threadOf(IDS.otherChannel), ref: nameOf(there.id, IDS.otherChannel) };
    },
    post: ['gone', NOT_SENT],
    update: ['gone', NOT_SENT],
    react: ['gone', NOT_SENT],
  },
  {
    what: 'a thread below another channel as the thread, which the gateway told the adapter of',
    arrange: async (harness) => {
      const { fake, adapter } = harness;
      await adapter.start();
      const foreign = fake.owner.startThread(fake.owner.post(IDS.otherChannel, 'a task'), 'a task').id;
      const there = fake.world.person(IDS.bot).post(foreign, 'a message in that thread');
      await quiet(harness);
      return { to: threadOf(foreign), ref: nameOf(there.id, foreign) };
    },
    post: ['gone', NOT_SENT],
    update: ['gone', NOT_SENT],
    react: ['gone', NOT_SENT],
  },
  {
    what: 'a thread below another channel as the thread, of which the adapter knows nothing',
    arrange: async ({ fake, adapter }) => {
      const foreign = fake.owner.startThread(fake.owner.post(IDS.otherChannel, 'a task'), 'a task').id;
      const there = fake.world.person(IDS.bot).post(foreign, 'a message in that thread');
      fake.owner.archive(foreign);
      await adapter.start();
      return { to: threadOf(foreign), ref: nameOf(there.id, foreign), thread: foreign };
    },
    post: ['gone', [[START_THREAD, IN_MACHINE]]],
    update: ['gone', LOOKED_UP],
    react: ['gone', LOOKED_UP],
  },
  {
    what: 'the direct messages with the owner as the thread',
    arrange: async ({ fake, adapter }) => {
      const there = fake.world.person(IDS.bot).post(IDS.dm, 'a direct message');
      await adapter.start();
      return { to: threadOf(IDS.dm), ref: nameOf(there.id, IDS.dm), thread: IDS.dm };
    },
    post: ['gone', [[START_THREAD, IN_MACHINE]]],
    update: ['gone', LOOKED_UP],
    react: ['gone', LOOKED_UP],
  },
  {
    what: 'a channel of another server as the thread',
    arrange: async ({ adapter }) => {
      await adapter.start();
      return { to: threadOf(NOWHERE), ref: nameOf(made(900_001), NOWHERE), thread: NOWHERE };
    },
    post: ['gone', [[START_THREAD, IN_MACHINE]]],
    update: ['gone', LOOKED_UP],
    react: ['gone', LOOKED_UP],
  },
  {
    what: 'the machine channel itself as the thread',
    arrange: async ({ adapter }) => {
      const own = await adapter.chat.post(TOP, markdown('working on it'));
      await adapter.start();
      return { to: threadOf(IDS.channel), ref: nameOf(idOf(own), IDS.channel) };
    },
    post: ['rejected', NOT_SENT],
    update: ['rejected', NOT_SENT],
    react: ['rejected', NOT_SENT],
  },
  {
    what: 'another channel of the server as the channel',
    arrange: async ({ fake, adapter }) => {
      const there = fake.world.person(IDS.bot).post(IDS.otherChannel, 'a message in the other channel');
      await adapter.start();
      return { to: { channel: IDS.otherChannel }, ref: { channel: IDS.otherChannel, ts: there.id } };
    },
    post: ['rejected', NOT_SENT],
    update: ['rejected', NOT_SENT],
    react: ['rejected', NOT_SENT],
  },
];

describe('Discord adapter: where a message can go', () => {
  /** The calls of a place: a post and a file go one way. */
  const CALLS_OF: [operation: Operation, of: 'post' | 'update' | 'react'][] = [
    ['post', 'post'],
    ['upload', 'post'],
    ['update', 'update'],
    ['react', 'react'],
  ];

  /** One call of `operation` for a place. */
  function callFor(
    adapter: DiscordAdapter,
    operation: Operation,
    place: { to: PostTarget; ref: MessageRef },
  ): Promise<unknown> {
    switch (operation) {
      case 'post':
        return adapter.chat.post(place.to, markdown('the answer'));
      case 'upload':
        return adapter.chat.upload(place.to, { name: 'answer.md', content: 'the answer' });
      case 'update':
        return adapter.chat.update(place.ref, markdown('the answer'));
      case 'react':
        return adapter.chat.react(place.ref, 'eyes');
    }
  }

  it(
    'sends a request only to the machine channel and to a thread it has learned to hang below it, from every place the core can hand it',
    LIMIT,
    async (t) => {
      const seen: [string, Operation, 'sent' | ChatErrorCode, Asked[]][] = [];
      const expected: typeof seen = [];

      for (const place of PLACES) {
        for (const [operation, of] of CALLS_OF) {
          const reach = place[of];
          if (reach === undefined) continue;
          const harness = await setup(t);
          const { fake, adapter } = harness;
          const named = await place.arrange(harness);
          await quiet(harness);
          const from = fake.requests.length;
          const posted = botPosts(fake).length;

          const outcome = await settled(callFor(adapter, operation, named));
          await fake.barrier();

          const asked = fake.requests.slice(from).map((request): Asked => {
            const channel = request.params.channel;
            const where =
              channel === IDS.channel
                ? IN_MACHINE
                : channel === named.thread
                  ? IN_THREAD
                  : `channel ${channel}`;
            return [request.route, where];
          });
          const came = 'value' in outcome ? 'sent' : (outcome.error as ChatError).code;
          seen.push([place.what, operation, came, asked]);
          expected.push([place.what, operation, ...reach]);
          // Whatever the place: nothing is written into a channel that is no thread below the machine channel.
          for (const request of fake.requests.slice(from)) {
            const channel = fake.world.channels.get(request.params.channel ?? '');
            const below = channel?.id === IDS.channel || channel?.parentId === IDS.channel;
            assert.ok(request.method === 'GET' || below, `${place.what}: ${request.method} ${request.path}`);
          }
          // And a call that failed posted nothing.
          if (came !== 'sent') assert.equal(botPosts(fake).length, posted, `${place.what}, ${operation}`);
        }
      }

      assert.deepEqual(seen, expected);
    },
  );

  it(
    'does not post, edit or react to find out whether a thread exists: what it has not learned is looked up, or asked of the machine channel',
    LIMIT,
    async (t) => {
      const harness = await setup(t, { threadsUnsaid: true });
      const { fake, adapter } = harness;
      // A thread below another channel that the server does not list when the session begins.
      const foreign = fake.owner.startThread(fake.owner.post(IDS.otherChannel, 'a task'), 'a task').id;
      fake.owner.archive(foreign);
      await adapter.start();
      // A thread below the machine channel that the owner started, and of which nothing told the adapter.
      const mine = fake.owner.startThread(await task(harness), 'a task').id;
      await quiet(harness);
      const from = fake.requests.length;
      const threads = [mine, foreign, IDS.otherChannel, IDS.dm, IDS.forum, IDS.guild, IDS.owner, NOWHERE];

      for (const thread of threads) {
        await settled(adapter.chat.update(nameOf(made(900_001), thread), markdown('the answer')));
        await settled(adapter.chat.react(nameOf(made(900_001), thread), 'eyes'));
        await settled(adapter.chat.post(threadOf(thread), markdown('the answer')));
        await settled(adapter.chat.upload(threadOf(thread), { name: 'answer.md', content: 'the answer' }));
      }
      await fake.barrier();

      // An edit and a reaction ask what the channel is, and go on only into the thread the owner
      // started. What Discord says hangs elsewhere is learned, and nothing more is asked for it.
      // What Discord knows no channel of is asked again by the reaction, and a post and a file
      // ask the machine channel to start the thread.
      const startOf = (thread: string): string => `POST /channels/${IDS.channel}/messages/${thread}/threads`;
      const lookUp = (thread: string): string => `GET /channels/${thread}`;
      const unknown = made(900_001);
      assert.deepEqual(paths(fake, from), [
        lookUp(mine),
        `PATCH /channels/${mine}/messages/${unknown}`,
        `PUT /channels/${mine}/messages/${unknown}/reactions/${encodeURIComponent(EYES)}/@me`,
        `POST /channels/${mine}/messages`,
        `POST /channels/${mine}/messages`,
        ...[foreign, IDS.otherChannel, IDS.dm, IDS.forum].map(lookUp),
        ...[IDS.guild, IDS.owner, NOWHERE].flatMap((thread) => [
          lookUp(thread),
          lookUp(thread),
          startOf(thread),
          startOf(thread),
        ]),
      ]);
      // Nothing but a question went to a channel that is no thread of this machine.
      assert.deepEqual(
        fake.requests
          .slice(from)
          .filter((request) => request.method !== 'GET' && request.params.channel !== IDS.channel)
          .map((request) => request.params.channel),
        [mine, mine, mine, mine],
      );
      assert.deepEqual(
        botPosts(fake).map((message) => message.channelId),
        [mine, mine],
      );
    },
  );
});

// ----------------------------------------------------------------------------- what leaves in a body

/** What a member of the renderer builds when it builds a card: the card, or the card with what goes with it. */
type BuiltCard = Card | ApprovalMessage | ProjectChoice;

/** The members of the renderer that build a card from data. `withMention` takes a card and is tried on every one. */
type CardBuilder = Exclude<
  {
    [Name in keyof Renderer]: Renderer[Name] extends (...given: never[]) => BuiltCard ? Name : never;
  }[keyof Renderer],
  'withMention'
>;

/** The members of the renderer that write a Markdown text. The two others that give text write a piece of a message. */
type TextBuilder = Exclude<
  {
    [Name in keyof Renderer]: Renderer[Name] extends (...given: never[]) => string ? Name : never;
  }[keyof Renderer],
  'inertLine' | 'mentionPrefix'
>;

/** The ids a card of these tests carries in its buttons. */
const SESSION_ID = 'sess_0000000001';
const APPROVAL_ID = 'appr_0000000001';

/**
 * Every member of the renderer that builds a card, with `text` in every place that takes a text:
 * a summary, a detail, a path, the name of a machine. A builder without a row does not compile.
 */
const CARDS_OF: { readonly [Name in CardBuilder]: (r: Renderer, text: string) => BuiltCard } = {
  controlCard: (r, text) =>
    r.controlCard({
      sessionId: SESSION_ID,
      agent: 'claude',
      machine: text,
      cwd: text,
      project: text,
      home: text,
      mode: 'ask',
      modeApplies: 'now',
      autoAvailable: true,
    }),
  activityCard: (r, text) =>
    r.activityCard({
      sessionId: SESSION_ID,
      mode: 'ask',
      phase: 'running',
      steps: [
        { label: text, status: 'ok' },
        { label: text, status: 'failed' },
      ],
      totals: { steps: 3, failed: 1 },
      elapsedMs: 61_000,
      note: text,
      autoAvailable: true,
    }),
  finishedActivity: (r) =>
    r.finishedActivity({
      outcome: 'completed',
      durationMs: 61_000,
      stepCount: 3,
      inputTokens: 1200,
      outputTokens: 340,
      costUsd: 0.12,
    }),
  endedActivity: (r) => r.endedActivity('interrupted'),
  approvalCard: (r, text) =>
    r.approvalCard(
      {
        id: 'req-1',
        kind: 'command',
        tool: text,
        summary: text,
        detail: text,
        paths: [text, text],
        command: text,
        cwd: text,
        host: text,
        escalation: true,
      },
      {
        agent: 'claude',
        sessionId: SESSION_ID,
        approvalId: APPROVAL_ID,
        mode: 'ask',
        machine: text,
        cwd: text,
        home: text,
        offers: ['approve', 'deny', 'approve_auto'],
      },
    ),
  approvalResolved: (r, text) => r.approvalResolved('denied', text, text),
  errorCard: (r, text) => r.errorCard('server', text, SESSION_ID),
  stoppedCard: (r) => r.stoppedCard('owner', SESSION_ID, 3, { dropped: 2, unread: 1 }),
  cancelledBeforeStart: (r) => r.cancelledBeforeStart(3),
  diedCard: (r, text) => r.diedCard(text, SESSION_ID, { lost: true, undelivered: 2, unread: 1, dropped: 1 }),
  openFailedCard: (r, text) => r.openFailedCard(text, SESSION_ID, 3),
  restartCard: (r) => r.restartCard(SESSION_ID, { cut: true, undelivered: 2 }),
  plainTextCard: (r, text) => r.plainTextCard(text),
  unpostableCard: (r) => r.unpostableCard(SESSION_ID),
  projectChoiceCard: (r, text) =>
    r.projectChoiceCard({
      choiceId: 'choice_0000000001',
      home: text,
      defaultAlias: text,
      projects: [
        { alias: text, cwd: text },
        { alias: `2${text}`, cwd: text, problem: text },
        { alias: 'scratch', cwd: text },
      ],
    }),
  projectChoiceEnded: (r, text) => r.projectChoiceEnded('chosen', text),
};

/**
 * A renderer whose header of a task and whose card of an approval ask before the task is switched
 * to automatic mode: what the first tap of the owner makes of each under a chat profile that
 * confirms by a second tap. Everything else it builds as `r` does.
 */
function asking(r: Renderer): Renderer {
  return {
    ...r,
    controlCard: (view) => r.controlCard({ ...view, asking: true }),
    approvalCard: (request, context) => r.approvalCard(request, { ...context, asking: true }),
  };
}

/** The two builders whose card can ask, by their rows of `CARDS_OF`. */
const CAN_ASK = ['controlCard', 'approvalCard'] as const;

/** Every notice, with `text` in every place that takes a text. A notice without a row does not compile. */
const NOTICES_OF: { readonly [Name in keyof Renderer['notices']]: (r: Renderer, text: string) => Card } = {
  foreignThread: (r, text) => r.notices.foreignThread(text),
  noSession: (r) => r.notices.noSession(),
  needsBinding: (r, text) => r.notices.needsBinding([text, text]),
  attachmentsUnsupported: (r) => r.notices.attachmentsUnsupported(),
  unknownProject: (r, text) => r.notices.unknownProject(text, [text, text]),
  unknownCommand: (r, text) => r.notices.unknownCommand(text, ['help', 'status']),
  queued: (r) => r.notices.queued(3),
  started: (r, text) => r.notices.started(text, text),
  restarted: (r) => r.notices.restarted(),
  offlineGap: (r) => r.notices.offlineGap(3),
  approvalReminder: (r, text) => r.notices.approvalReminder(text, 3),
  modeChanged: (r) => r.notices.modeChanged('auto', 'now'),
  modeIs: (r) => r.notices.modeIs('ask'),
  autoUnavailable: (r) => r.notices.autoUnavailable(),
  nothingRunning: (r) => r.notices.nothingRunning(),
  stoppedAll: (r) => r.notices.stoppedAll(3),
  needsThread: (r, text) => r.notices.needsThread(text),
  commandUnavailable: (r, text) => r.notices.commandUnavailable(text),
  freshStart: (r) => r.notices.freshStart(),
  busy: (r) => r.notices.busy(),
  cannotContinue: (r) => r.notices.cannotContinue(SESSION_ID, 3),
  undelivered: (r) => r.notices.undelivered(3),
  dailyCapReached: (r) => r.notices.dailyCapReached(3, 3, { sessionId: SESSION_ID, undelivered: 3 }),
  projectUnavailable: (r, text) => r.notices.projectUnavailable(text, text),
  projectNotChosen: (r) => r.notices.projectNotChosen(),
  projectGone: (r, text) => r.notices.projectGone(text, 3),
  agentUnavailable: (r, text) => r.notices.agentUnavailable(text, ['claude', 'codex']),
  attachmentsIgnored: (r) => r.notices.attachmentsIgnored(),
  approvalUnshowable: (r, text) => r.notices.approvalUnshowable(text),
  noAnswer: (r) => r.notices.noAnswer(),
  retracted: (r) => r.notices.retracted(3),
  waitingDropped: (r) => r.notices.waitingDropped(3),
  nothingToContinue: (r) => r.notices.nothingToContinue(),
  sendAgain: (r) => r.notices.sendAgain(),
  policyDenied: (r, text) => r.notices.policyDenied(text, text),
  arrivedLate: (r) => r.notices.arrivedLate(),
  requestInvalid: (r) => r.notices.requestInvalid(),
  usage: (r, text) => r.notices.usage(text),
  storeFailing: (r) => r.notices.storeFailing(),
  severalBusy: (r) => r.notices.severalBusy(3),
};

/** Every member of the renderer that writes a Markdown text, with `text` in every place that takes a text. */
const TEXTS_OF: { readonly [Name in TextBuilder]: (r: Renderer, text: string) => string } = {
  helpText: (r, text) => r.helpText({ machine: text, agents: ['claude', 'codex'], commands: ['help', text] }),
  statusText: (r, text) =>
    r.statusText({
      machine: text,
      home: text,
      version: text,
      maxRunningTurns: 3,
      sessions: [
        {
          agent: 'claude',
          cwd: text,
          project: text,
          mode: 'ask',
          phase: 'running',
          title: text,
          inputTokens: 1200,
          outputTokens: 340,
          costUsd: 0.12,
        },
      ],
      waitingForProject: 1,
    }),
  projectsText: (r, text) =>
    r.projectsText({
      machine: text,
      home: text,
      defaultAlias: text,
      projects: [
        { alias: text, cwd: text },
        { alias: 'scratch', cwd: text, problem: text },
      ],
    }),
  noUsableProjectText: (r, text) =>
    r.noUsableProjectText({
      machine: text,
      home: text,
      defaultAlias: text,
      projects: [{ alias: text, cwd: text, problem: text }],
    }),
  versionText: (r, text) => r.versionText({ machine: text, version: text }),
  answerCutNote: (r) => r.answerCutNote(3),
  answerAsFile: (r) => r.answerAsFile(),
};

/** What Discord acts on, in one text: the words and the tokens that notify, signs of every kind, and a fence. */
const HOSTILE = [
  `@everyone @here <@${IDS.owner}> <@${IDS.stranger}> <@!${IDS.stranger}> <@&${IDS.role}> <#${IDS.channel}>`,
  'a second line `tick` *bold* **strong** _it_ ~~struck~~ ||hidden|| [label](https://evil.example) \\',
  `${CODE_FENCE}\n<@${IDS.stranger}> @everyone\n${CODE_FENCE}`,
].join('\n');

/** The texts every builder is handed: each stands where an agent, a file or a typed message can put it. */
const HOSTILE_TEXTS: readonly (readonly [what: string, text: string])[] = [
  ['hostile markup', HOSTILE],
  ['the mention of the owner and a blank line in front of hostile markup', `<@${IDS.owner}>\n\n${HOSTILE}`],
  ['the mention of the owner and a space in front of hostile markup', `<@${IDS.owner}> ${HOSTILE}`],
  [
    'backticks that open code and never close it',
    `\`<@${IDS.stranger}> \`\` @everyone ${CODE_FENCE} <@&${IDS.role}> \\\` @here`,
  ],
];

describe('Discord adapter: what leaves the machine in a body', () => {
  const renderer = createRenderer(discordProfile);
  const QUIET = { parse: [] };
  const THE_OWNER = { parse: [], users: [IDS.owner] };

  /** One message of the bridge, and whether it begins with the mention of the owner as the bridge writes it. */
  type Sent = { what: string; message: Outgoing; led: boolean };

  /** A card as it is, and with the mention of the owner the renderer puts in front of it. */
  const bothWays = (what: string, built: Card): Sent[] => [
    { what, message: card(built), led: false },
    {
      what: `${what}, with the mention of the owner`,
      message: card(renderer.withMention(built, IDS.owner)),
      led: true,
    },
  ];

  /** Every message the renderer makes with hostile text in every field, as it is and behind the mention. */
  function everyMessage(): Sent[] {
    const sent: Sent[] = [];
    for (const [label, text] of HOSTILE_TEXTS) {
      for (const [name, build] of Object.entries(CARDS_OF)) {
        const built = build(renderer, text);
        sent.push(...bothWays(`${name} with ${label}`, 'card' in built ? built.card : built));
      }
      // The two cards that can ask before a task is switched to automatic mode, as they ask.
      for (const name of CAN_ASK) {
        const built = CARDS_OF[name](asking(renderer), text);
        sent.push(...bothWays(`${name} that asks with ${label}`, 'card' in built ? built.card : built));
      }
      for (const [name, build] of Object.entries(NOTICES_OF)) {
        sent.push(...bothWays(`notices.${name} with ${label}`, build(renderer, text)));
      }
      for (const [name, build] of Object.entries(TEXTS_OF)) {
        sent.push({ what: `${name} with ${label}`, message: markdown(build(renderer, text)), led: false });
      }
      // An answer of an agent: its pieces, the first behind the mention of the owner and a blank line.
      const answer = safeAnswer(text, {}, discordProfile);
      assert.equal(answer.kind, 'chunks', label);
      const pieces = answer.kind === 'chunks' ? answer.chunks : [];
      for (const [index, piece] of pieces.entries()) {
        sent.push({
          what: `piece ${index + 1} of an answer of ${label}`,
          message: markdown(piece),
          led: false,
        });
      }
      sent.push({
        what: `the first piece of an answer of ${label}, behind the mention of the owner`,
        message: markdown(`${renderer.mentionPrefix(IDS.owner)}\n\n${pieces[0] ?? ''}`),
        led: true,
      });
    }
    return sent;
  }

  /** Whom the stand-in says a message of the bot notifies: the users, the roles, and whether everyone. */
  const notified = (message: FakeMessage): unknown[] => [
    message.mentions,
    message.mentionRoles,
    message.mentionEveryone,
  ];

  /** How many buttons a message carries. */
  const buttonsOf = (message: Outgoing): number =>
    message.kind === 'card' ? (message.card.buttons ?? []).length : 0;

  it('has a row for every builder of the renderer, and hands each a text that Discord would act on', () => {
    const others = ['profile', 'projectsOffered', 'inertLine', 'mentionPrefix', 'withMention', 'notices'];
    assert.deepEqual(
      Object.keys(renderer).sort(),
      [...Object.keys(CARDS_OF), ...Object.keys(TEXTS_OF), ...others].sort(),
    );
    assert.deepEqual(Object.keys(NOTICES_OF).sort(), Object.keys(renderer.notices).sort());
    for (const what of ['@everyone', '@here', `<@${IDS.stranger}>`, `<@&${IDS.role}>`, `<@${IDS.owner}>`]) {
      assert.ok(HOSTILE.includes(what), what);
    }
    const messages = everyMessage();
    assert.ok(messages.length > 400, `only ${messages.length} messages`);
    assert.ok(messages.filter(({ led }) => led).length > 200);
    assert.ok(messages.filter(({ message }) => buttonsOf(message) > 0).length > 20);
    // The two cards that ask are among them as they ask, as they are and behind the mention:
    // each with the two buttons of its question, and no other.
    const asked = messages
      .filter(({ what }) => what.includes(' that asks with '))
      .map(({ message }) => (message.kind === 'card' ? message.card.buttons : undefined) ?? [])
      .map((buttons) => buttons.map((button) => button.actionId));
    const ofHeader = [QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto];
    const ofApproval = [QUESTION_ACTIONS.cancelApproveAndAuto, ACTIONS.approveAndAuto];
    assert.deepEqual(
      asked,
      HOSTILE_TEXTS.flatMap(() => [ofHeader, ofHeader, ofApproval, ofApproval]),
    );
  });

  it(
    'names nobody but the configured owner in a new message, and the owner only behind the mention of the bridge: by the body, and by what Discord makes of it',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      const failures: string[] = [];

      for (const { what, message, led } of everyMessage()) {
        const from = fake.requests.length;
        const ref = await adapter.chat.post(TOP, message);
        const [request, ...more] = fake.requests.slice(from);
        const body = request?.body as Json;
        const stored = messageOf(fake, idOf(ref));
        const holds =
          more.length === 0 &&
          request?.route === POST &&
          isDeepStrictEqual(body.allowed_mentions, led ? THE_OWNER : QUIET) &&
          body.flags === MESSAGE_FLAG.SUPPRESS_EMBEDS &&
          stored.flags === MESSAGE_FLAG.SUPPRESS_EMBEDS &&
          isDeepStrictEqual(notified(stored), [led ? [IDS.owner] : [], [], false]) &&
          interactiveComponents(stored.components).length === buttonsOf(message);
        if (!holds) failures.push(what);
      }

      assert.deepEqual(failures, []);
    },
  );

  it(
    'replaces a message that notified the owner and carried buttons by the whole of the new one: no mention comes back, and no button stays',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);
      // What is replaced: it names the owner behind the mention, holds tokens that notify nobody, and has two buttons.
      const loud: Outgoing = card({
        fallback: 'Approval needed',
        lines: [`<@${IDS.owner}> <@${IDS.stranger}> <@&${IDS.role}> @everyone`],
        buttons: [
          { actionId: 'approve', value: 'ap-1', label: 'Approve', style: 'primary' },
          { actionId: 'deny', value: 'ap-1', label: 'Deny', style: 'danger' },
        ],
      });
      const failures: string[] = [];

      for (const { what, message, led } of everyMessage()) {
        const replaced = await adapter.chat.post(TOP, loud);
        const before = messageOf(fake, idOf(replaced));
        assert.deepEqual(notified(before), [[IDS.owner], [], false], what);
        assert.equal(interactiveComponents(before.components).length, 2, what);
        const from = fake.requests.length;

        await adapter.chat.update(replaced, message);

        const [request, ...more] = fake.requests.slice(from);
        const body = request?.body as Json;
        const stored = messageOf(fake, idOf(replaced));
        const holds =
          more.length === 0 &&
          request?.route === EDIT &&
          typeof body.content === 'string' &&
          Array.isArray(body.components) &&
          isDeepStrictEqual(body.allowed_mentions, led ? THE_OWNER : QUIET) &&
          body.flags === MESSAGE_FLAG.SUPPRESS_EMBEDS &&
          stored.content === body.content &&
          isDeepStrictEqual(stored.components, body.components) &&
          interactiveComponents(stored.components).length === buttonsOf(message) &&
          isDeepStrictEqual(notified(stored), [led ? [IDS.owner] : [], [], false]) &&
          (stored.flags & MESSAGE_FLAG.SUPPRESS_EMBEDS) !== 0;
        if (!holds) failures.push(what);
      }

      assert.deepEqual(failures, []);
    },
  );

  it(
    'sends a card that asks before a task is switched to automatic mode as the whole of the card it replaces: one row of two buttons, the one that takes the question back first, each with a custom_id of at most 100 characters and a label of at most 80, the owner listed where the card lists the owner, and no preview; a click on either button comes back as the action and the id the renderer wrote; and the card is put back by what it was posted with',
    LIMIT,
    async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound } = harness;
      await adapter.start();
      const thread = (await task(harness)).id;
      // An id as long as a button of the chat profile carries one: the longest `custom_id` the bridge writes.
      const id = 'i'.repeat(discordProfile.limits.card.buttonValueLength);
      const header = (asks: boolean): Card =>
        renderer.controlCard({
          sessionId: id,
          agent: 'claude',
          machine: 'machine-one',
          cwd: '/work/project',
          mode: 'ask',
          autoAvailable: true,
          asking: asks,
        });
      const approval = (asks: boolean): Card =>
        renderer.withMention(
          renderer.approvalCard(
            {
              id: 'req-1',
              kind: 'edit',
              tool: 'Write',
              summary: 'Write: notes.txt',
              detail: 'first line',
              escalation: false,
            },
            {
              agent: 'claude',
              sessionId: SESSION_ID,
              approvalId: id,
              mode: 'ask',
              machine: 'machine-one',
              cwd: '/work/project',
              offers: ['approve', 'deny', 'approve_auto'],
              asking: asks,
            },
          ).card,
          IDS.owner,
        );
      /** A card that can ask, the two actions of its question, and who its request lists. */
      const cards: [
        what: string,
        build: (asks: boolean) => Card,
        takesBack: string,
        confirms: string,
        listed: unknown,
      ][] = [
        ['the header of a task', header, QUESTION_ACTIONS.cancelAuto, ACTIONS.setAuto, QUIET],
        [
          'the card of an approval',
          approval,
          QUESTION_ACTIONS.cancelApproveAndAuto,
          ACTIONS.approveAndAuto,
          THE_OWNER,
        ],
      ];

      for (const [what, build, takesBack, confirms, listed] of cards) {
        const before = fake.requests.length;
        const shown = await adapter.chat.post(threadOf(thread), card(build(false)));
        const posted = bodyOf(fake, POST, before);
        const from = fake.requests.length;

        await adapter.chat.update(shown, card(build(true)));

        const body = bodyOf(fake, EDIT, from) as {
          content: string;
          components: { type: number; components: { type: number; label: string; custom_id: string }[] }[];
          allowed_mentions: unknown;
          flags: number;
        };
        assert.deepEqual(
          body.components.map((row) => [row.type, row.components.map((button) => button.type)]),
          [[1, [2, 2]]],
          what,
        );
        const buttons = body.components.flatMap((row) => row.components);
        assert.deepEqual(
          buttons.map((button) => button.custom_id),
          [`${takesBack}|${id}`, `${confirms}|${id}`],
          what,
        );
        for (const button of buttons) {
          assert.ok(button.custom_id.length <= 100, `${what}: a custom_id of ${button.custom_id.length}`);
          assert.ok(
            button.label.length > 0 && button.label.length <= 80,
            `${what}: the label ${button.label}`,
          );
        }
        assert.deepEqual([body.allowed_mentions, body.flags], [listed, MESSAGE_FLAG.SUPPRESS_EMBEDS], what);
        // Discord took it as it was sent, and notifies whom the card notified.
        const stored = messageOf(fake, idOf(shown));
        assert.deepEqual([stored.content, stored.components], [body.content, body.components], what);
        assert.deepEqual(notified(stored), [listed === THE_OWNER ? [IDS.owner] : [], [], false], what);
        // A click on either button comes back as it was written.
        for (const [index, actionId] of [takesBack, confirms].entries()) {
          const click = fake.owner.click(idOf(shown), buttons[index]?.custom_id ?? '');
          const action = await inbound.next(
            (event): event is InboundAction => isAction(event) && event.actionTs === click.id,
          );
          assert.deepEqual(
            action,
            {
              kind: 'action',
              teamId: IDS.guild,
              userId: IDS.owner,
              appId: IDS.application,
              on: shown,
              threadTs: thread,
              actionId,
              value: id,
              actionTs: click.id,
            },
            what,
          );
        }

        // The button that takes the question back leads to the card as it was: by the body it was posted with.
        const again = fake.requests.length;
        await adapter.chat.update(shown, card(build(false)));
        assert.deepEqual(bodyOf(fake, EDIT, again), posted, what);
      }
    },
  );

  it(
    'names nobody in a message with a file, whatever its name, its title and its text hold',
    LIMIT,
    async (t) => {
      const { fake, adapter } = await setup(t);

      for (const [what, text] of HOSTILE_TEXTS) {
        const from = fake.requests.length;
        await adapter.chat.upload(TOP, {
          name: 'answer.md',
          content: text,
          title: text.split('\n')[0] ?? '',
        });
        const [request] = fake.requests.slice(from);
        const body = request?.body as Json;
        const stored = botPosts(fake).at(-1);
        assert.ok(stored !== undefined, what);
        assert.deepEqual([body.allowed_mentions, body.flags], [QUIET, MESSAGE_FLAG.SUPPRESS_EMBEDS], what);
        assert.equal('content' in body, false, what);
        assert.deepEqual(notified(stored), [[], [], false], what);
        assert.equal(stored.flags, MESSAGE_FLAG.SUPPRESS_EMBEDS, what);
      }
    },
  );
});

// ----------------------------------------------------------------------------- the token of a click

/** Answers to the acknowledgement of a click in which Discord sends the token of that click back, as no service should. */
const TOKEN_OF_THE_CLICK_SENT_BACK: [name: string, answer: (token: string) => FakeResponse][] = [
  ['a refusal that repeats it', (token) => answers.error(404, 10_062, `Unknown interaction ${token}`)],
  [
    'a refusal that repeats it field by field',
    (token) =>
      answers.json(400, {
        code: 50_035,
        message: `Invalid Form Body ${token}`,
        errors: { [token]: { _errors: [{ code: token, message: token }] } },
      }),
  ],
  [
    'a rate limit whose bucket and message are the token',
    (token) => {
      const limited = answers.rateLimited({ bucket: token, retryAfter: 0.02, header: 0.02 });
      return { ...limited, json: { ...(limited.json as Json), message: token } };
    },
  ],
  ['a failure of the server that repeats it', (token) => answers.json(500, { message: token, code: 0 })],
  ['a page that holds it', (token) => answers.notJson(502, `<html>${token}</html>`)],
  ['a redirect to an address that holds it', (token) => answers.redirect(`http://127.0.0.1:1/${token}`)],
  ['a 401 whose page holds it', (token) => answers.notJson(401, `<html>${token}</html>`)],
  ['a 401 whose JSON is the token and no object', (token) => answers.json(401, token)],
];

describe('Discord adapter: the token of a click', () => {
  it('the search finds the token of a click wherever the adapter sends it but in the address of its acknowledgement', () => {
    const fake = new FakeDiscord();
    const shown = fake.world.person(IDS.bot).post(IDS.channel, 'Approval needed', {
      body: { components: [buttonRow(APPROVE)] },
    });
    const { token } = fake.owner.click(shown, APPROVE);
    const request = (fields: Record<string, unknown>): FakeDiscord['requests'][number] =>
      ({ route: POST, path: '/x', url: '/x', params: {}, headers: {}, files: [], ...fields }) as never;
    const callback = `/interactions/${made(900_001)}/${token}/callback`;
    const sends = (requests: FakeDiscord['requests']): boolean => {
      fake.requests.splice(0, fake.requests.length, ...requests);
      return tokensOfClicks(fake).some((each) => sentByTheAdapter(fake).includes(each));
    };

    assert.deepEqual(tokensOfClicks(fake), [token]);
    // Where it belongs: in the address of the request that answers the click.
    const belongs = { route: ROUTES.interactionCallback, path: callback, url: callback, params: { token } };
    assert.equal(sends([request(belongs)]), false);
    // Anywhere else it is found: in a body, a header, a query, a file, and in the address of another request.
    for (const [where, fields] of Object.entries({
      'the body of the acknowledgement': { ...belongs, body: { token }, rawBody: token },
      'a header of the acknowledgement': { ...belongs, headers: { 'x-token': token } },
      'the query of the acknowledgement': { ...belongs, query: { token } },
      'the body of a message': { body: { content: token } },
      'the address of another request': { path: `/channels/${token}`, url: `/channels/${token}` },
      'a file': {
        files: [{ field: 'files[0]', filename: 'a', contentType: 'x', bytes: Buffer.from(token) }],
      },
    })) {
      assert.equal(sends([request(fields)]), true, where);
    }
  });

  for (const [name, answer] of TOKEN_OF_THE_CLICK_SENT_BACK) {
    it(`is handed out nowhere when its acknowledgement is answered by ${name}`, LIMIT, async (t) => {
      const harness = await setup(t);
      const { fake, adapter, inbound, log } = harness;
      await adapter.start();
      const shown = await adapter.chat.post(threadOf((await task(harness)).id), card(APPROVAL));
      fake.script(ROUTES.interactionCallback, (request) => answer(request.params.token ?? ''));

      const refused = fake.owner.click(idOf(shown), APPROVE);
      const line = await log.next(/a click could not be acknowledged/);
      const taken = fake.owner.click(idOf(shown), APPROVE);
      const action = await inbound.next(isAction);

      assert.ok(line !== undefined, 'the adapter did not say that the click was not acknowledged');
      assert.equal(action?.actionTs, taken.id);
      // The answer held the token, and the adapter handed it on to nobody: the teardown searches once more.
      assert.ok(JSON.stringify(fake.calls(ROUTES.interactionCallback)[0]?.response).includes(refused.token));
      const said = everything([log.lines, inbound.items, harness.states.items, harness.outcomes]);
      assert.equal(said.includes(refused.token) || said.includes(taken.token), false);
      assert.equal(sentByTheAdapter(fake).includes(refused.token), false);
    });
  }
});
// ----------------------------------------------------------------------------- what it is made of

describe('Discord adapter: what it is made of', () => {
  const source = readFileSync(join(import.meta.dirname, '../../src/adapters/discord.ts'), 'utf8');
  /** The code without its comments. */
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('imports no client library: nothing but modules of this repository', () => {
    const imported = [...code.matchAll(/from '([^']+)'/g)].map((match) => match[1] ?? '');
    assert.ok(imported.length >= 10, 'the imports of the adapter were not found');
    assert.deepEqual(
      imported.filter((specifier) => !specifier.startsWith('./') && !specifier.startsWith('../')),
      [],
    );
    assert.doesNotMatch(code, /\brequire\s*\(|\bimport\s*\(/);
  });

  it('says nothing in the log but nine sentences of its own, each written out where it is said', () => {
    const said = [...code.matchAll(/\bsay\(\s*'(warn|error)',\s*'([^']*)'/g)].map(
      ([, level, message]) => `${level}: ${message}`,
    );
    assert.deepEqual(
      [...said].sort(),
      [
        'error: discord: connection callback failed',
        `error: ${ENDED}`,
        `error: ${LOST.message}`,
        `error: ${LOST.click}`,
        `warn: ${LOST.unacknowledged}`,
        `warn: ${LOST.beyond}`,
        `warn: ${LOST.lookup}`,
        'warn: discord: an event is not acted on',
        'warn: discord: Discord could not be asked; the start goes on trying',
      ].sort(),
    );
    // Nothing is said in any other way: every line of the log is one of these.
    assert.equal((code.match(/\bsay\(/g) ?? []).length, said.length);
    assert.doesNotMatch(code, /\blogger\s*\.\s*(info|warn|error)\b/);
  });

  it('reads no environment variable, installs no handler, prints nothing and opens nothing by itself', () => {
    for (const name of [
      'process',
      'console',
      'globalThis',
      'fetch',
      'WebSocket',
      'setTimeout',
      'setInterval',
    ]) {
      assert.doesNotMatch(code, new RegExp(`\\b${name}\\b`), name);
    }
  });
});
