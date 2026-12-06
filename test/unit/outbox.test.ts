import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  createOutbox,
  DEFAULT_OUTBOX_OPTIONS,
  type Delivery,
  type Outbox,
  type OutboxOptions,
} from '../../src/core/outbox.ts';
import {
  type Card,
  MARKDOWN_LIMIT,
  type MessageRef,
  type Outgoing,
  type ThreadRef,
} from '../../src/core/types.ts';
import {
  ChatError,
  type ChatErrorCode,
  type ChatPort,
  type Clock,
  type Logger,
  type PendingPost,
  type PostTarget,
  type Store,
} from '../../src/ports.ts';
import { CLOCK_EPOCH_MS, ManualClock, settle } from '../fakes/clock.ts';
import { type ChatCall, type ChatMethod, FakeChat } from '../fakes/fake-chat.ts';
import { CounterIds } from '../fakes/ids.ts';
import { MemoryStore } from '../fakes/memory-store.ts';

// Everything the bridge sends to chat goes through the outbox, so every rule of its contract is
// pinned here: the order and the pace, what each failure of the chat port leads to on each lane,
// what is in the store and when, and what `idle`, `drained` and `stop` promise.

/** No test here waits for real time; a test that hangs is a bug and fails fast. */
const SUITE = { timeout: 20_000 };

/** The suites that play many random scenarios get more time, so that a busy machine does not fail them. */
const LONG_SUITE = { timeout: 180_000 };

const OWNER = 'U0000000001';
const CHANNEL = 'C0000000002';
const OTHER_CHANNEL = 'C0000000005';
const DM = 'D0000000006';

const CODES: readonly ChatErrorCode[] = ['rate_limited', 'unavailable', 'rejected', 'gone', 'unauthorized'];

// ----------------------------------------------------------------------------- helpers

type LogLine = { level: 'info' | 'warn' | 'error'; message: string; fields: Record<string, unknown> };

/** A logger that keeps every line, so a test can say what was logged and how often. */
function recordingLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const keep =
    (level: LogLine['level']) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      lines.push({ level, message, fields });
    };
  return { lines, info: keep('info'), warn: keep('warn'), error: keep('error') };
}

/** The fake chats of the test that is running. */
const chatsOfThisTest: FakeChat[] = [];

/** A fake chat whose standing rules are checked when the test that made it ends, whatever else it asserted. */
function newChat(clock: ManualClock): FakeChat {
  const chat = new FakeChat(clock, OWNER);
  chatsOfThisTest.push(chat);
  return chat;
}

afterEach(() => {
  for (const chat of chatsOfThisTest.splice(0)) chat.assertClean();
});

type Rig = {
  clock: ManualClock;
  chat: FakeChat;
  store: MemoryStore;
  ids: CounterIds;
  logger: Logger & { lines: LogLine[] };
  outbox: Outbox;
  /** A new thread, started by a message of the owner. */
  thread(channel?: string): ThreadRef;
  /** An outbox on the same chat, clock and ids that reads what this one left in the store, as after a restart. */
  restarted(): { outbox: Outbox; store: MemoryStore };
};

function rig(options: Partial<OutboxOptions> = {}): Rig {
  const clock = new ManualClock();
  const chat = newChat(clock);
  const store = new MemoryStore(clock);
  const ids = new CounterIds();
  const logger = recordingLogger();
  const outbox = createOutbox({ chat, store, clock, ids, logger, options });
  return {
    clock,
    chat,
    store,
    ids,
    logger,
    outbox,
    thread(channel = CHANNEL) {
      const root = chat.userMessage({ channel }, 'please do this');
      return { channel, threadTs: root.ts };
    },
    restarted() {
      const reopened = store.reopened();
      return {
        store: reopened,
        outbox: createOutbox({ chat, store: reopened, clock, ids, logger, options }),
      };
    },
  };
}

function md(text: string): Outgoing {
  return { kind: 'markdown', text };
}

function card(text: string): Card {
  return { fallback: text, lines: [text] };
}

function cardMessage(text: string): Outgoing {
  return { kind: 'card', card: card(text) };
}

function file(name: string, content = 'the content'): { name: string; content: string } {
  return { name, content };
}

function failure(code: ChatErrorCode, retryAfterMs?: number): ChatError {
  return new ChatError(code, `injected ${code}`, retryAfterMs);
}

/** What a message says: its Markdown text or the fallback of its card. */
function textOf(message: Outgoing): string {
  return message.kind === 'markdown' ? message.text : message.card.fallback;
}

/** What a call sent. */
function said(call: ChatCall): string {
  if (call.method === 'upload') return call.file.name;
  if (call.method === 'react') return call.emoji;
  return textOf(call.message);
}

/** When a call was made, counted from the start of the fake time. */
function at(call: ChatCall): number {
  return call.at - CLOCK_EPOCH_MS;
}

/** One line for a call: when it was made, what it was, and how it failed if it did. */
function line(call: ChatCall): string {
  const outcome = call.error === undefined ? '' : ` !${call.error.code}`;
  return `${at(call)} ${call.method} ${said(call)}${outcome}`;
}

/** Every call the chat service saw, in order, one line each. */
function timeline(chat: FakeChat, method?: ChatMethod): string[] {
  return (method === undefined ? chat.calls() : chat.calls(method)).map(line);
}

/** What the bridge's messages in a thread show now, oldest first. */
function shown(chat: FakeChat, thread: ThreadRef): string[] {
  return chat.thread(thread).map((message) => textOf(message.content));
}

/** The single element of a list that must have exactly one. */
function only<T>(list: readonly T[]): T {
  assert.equal(list.length, 1, `expected exactly one element, got ${list.length}`);
  return list[0] as T;
}

/** Follows a promise without waiting for it, so a test can say that it is still pending. */
function watch<T>(promise: Promise<T>): { done: boolean; value: T | undefined } {
  const seen: { done: boolean; value: T | undefined } = { done: false, value: undefined };
  void promise.then((value) => {
    seen.done = true;
    seen.value = value;
  });
  return seen;
}

/** The place of the message a post made, which must have worked. */
async function refOf(delivery: Promise<Delivery>): Promise<MessageRef> {
  const result = await delivery;
  assert.ok(
    result.ok && result.ref !== undefined,
    `expected a posted message, got ${JSON.stringify(result)}`,
  );
  return result.ref;
}

function errors(logger: { lines: LogLine[] }): LogLine[] {
  return logger.lines.filter((entry) => entry.level === 'error');
}

/** Fails when a log line quotes any of `texts`: a line names things and never quotes them. */
function assertLogsQuoteNothing(logger: { lines: LogLine[] }, texts: readonly string[]): void {
  const written = JSON.stringify(logger.lines);
  for (const text of texts) assert.ok(!written.includes(text), `a log line quotes ${JSON.stringify(text)}`);
}

/** The waits between the attempts of a request that keeps failing as `unavailable`, with the default options. */
const DOUBLING: readonly number[] = [1000, 2000, 4000, 8000, 16_000];

/**
 * Plays a service that works for others while an item keeps failing: before each of `waits` a
 * reaction to `receipt` gets through, and then the clock moves on by that wait, which brings the
 * next attempt of the item.
 */
async function whileOthersGetThrough(
  r: Pick<Rig, 'clock' | 'outbox'>,
  receipt: MessageRef,
  waits: readonly number[],
): Promise<void> {
  for (const wait of waits) {
    await settle();
    r.outbox.react(receipt, 'eyes');
    await r.clock.advanceAndSettle(wait);
  }
}

/** A chat service that can be down for everybody. */
type Service = {
  /** The chat port the outbox is given. */
  readonly port: ChatPort;
  /** While this names a code, every call fails with it and never reaches the service. */
  down: ChatErrorCode | undefined;
  /** The calls that failed because the service was down, in the order they were made. */
  readonly refused: ChatMethod[];
};

function serviceInFrontOf(chat: FakeChat): Service {
  const through = <T>(method: ChatMethod, call: () => Promise<T>): Promise<T> => {
    if (service.down === undefined) return call();
    service.refused.push(method);
    return Promise.reject(failure(service.down));
  };
  const service: Service = {
    down: undefined,
    refused: [],
    port: {
      post: (to, message) => through('post', () => chat.post(to, message)),
      update: (ref, message) => through('update', () => chat.update(ref, message)),
      react: (ref, emoji) => through('react', () => chat.react(ref, emoji)),
      upload: (to, shared) => through('upload', () => chat.upload(to, shared)),
    },
  };
  return service;
}

// ============================================================================= order and pace

describe('outbox order and pace', SUITE, () => {
  it('sends the items of one thread in the order they were handed in', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const deliveries = ['one', 'two', 'three'].map((text) => outbox.post(to, md(text)));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post one', '1000 post two', '2000 post three']);
    assert.deepEqual(shown(chat, to), ['one', 'two', 'three']);
    const refs = await Promise.all(deliveries.map(refOf));
    assert.deepEqual(
      refs,
      chat.thread(to).map((message) => message.ref),
      'each delivery names the message its post made',
    );
    chat.assertClean();
  });

  it('starts the first request inside the call that hands the item in', () => {
    const { chat, outbox, thread } = rig();
    void outbox.post(thread(), md('one'));
    assert.deepEqual(timeline(chat), ['0 post one']);
  });

  it('has one request in flight per thread: the next one starts when the answer has arrived', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 1500;
    const to = thread();
    for (const text of ['one', 'two', 'three']) void outbox.post(to, md(text));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post one', '1500 post two', '3000 post three']);
    assert.deepEqual(chat.overlaps(), []);
    chat.assertClean();
  });

  it('starts no two requests into one conversation less than postIntervalMs apart, across all its threads', async () => {
    const { clock, chat, outbox, thread } = rig();
    const first = thread();
    const second = thread();
    const top: PostTarget = { channel: CHANNEL };
    for (const round of [1, 2]) {
      void outbox.post(first, md(`first ${round}`));
      void outbox.post(second, md(`second ${round}`));
      void outbox.post(top, md(`top ${round}`));
    }
    await clock.advanceAndSettle(10_000);

    // The threads take the slots of their conversation in turn, in the order they asked for one.
    assert.deepEqual(timeline(chat), [
      '0 post first 1',
      '1000 post second 1',
      '2000 post top 1',
      '3000 post first 2',
      '4000 post second 2',
      '5000 post top 2',
    ]);
    chat.assertClean();
  });

  it('keeps the pace with the interval it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 250 });
    const to = thread();
    const other = thread();
    for (const text of ['one', 'two']) void outbox.post(to, md(text));
    void outbox.post(other, md('elsewhere'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post one', '250 post elsewhere', '500 post two']);
  });

  it('does not make one conversation wait for another', async () => {
    const { clock, chat, outbox, thread } = rig();
    const here = thread(CHANNEL);
    const there = thread(OTHER_CHANNEL);
    const direct = thread(DM);
    for (const to of [here, there, direct]) {
      void outbox.post(to, md(`${to.channel} one`));
      void outbox.post(to, md(`${to.channel} two`));
    }
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(
      timeline(chat).sort(),
      [
        `0 post ${CHANNEL} one`,
        `0 post ${OTHER_CHANNEL} one`,
        `0 post ${DM} one`,
        `1000 post ${CHANNEL} two`,
        `1000 post ${OTHER_CHANNEL} two`,
        `1000 post ${DM} two`,
      ].sort(),
    );
  });

  it('paces posts, files and replacements alike, and keeps them in the order of the calls', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    const shared = outbox.upload(to, file('notes.md'));
    const replaced = outbox.update(ref, md('new'), to);
    const posted = outbox.post(to, md('after'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), [
      '0 post old',
      '1000 upload notes.md',
      '2000 update new',
      '3000 post after',
    ]);
    assert.deepEqual(await shared, { ok: true }, 'a file that was shared has no place to report');
    assert.equal(await replaced, true);
    assert.equal((await posted).ok, true);
    assert.deepEqual(shown(chat, to), ['new', 'after']);
    chat.assertClean();
  });

  it('keeps a replacement behind the items of the thread it names', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(to, md('held back'));
    const replaced = watch(outbox.update(ref, md('new'), to));
    await clock.advanceAndSettle(59_999);
    assert.equal(replaced.done, false, 'the replacement waits behind the post that is held back');

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 post old',
      '1000 post held back !rate_limited',
      '61000 post held back',
      '62000 update new',
    ]);
    assert.equal(replaced.value, true);
  });

  it('files a replacement without a thread under the top level of the conversation of its message', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(to, md('held back'));
    await clock.advanceAndSettle(1000);
    const replaced = outbox.update(ref, md('new'));
    void outbox.post({ channel: CHANNEL }, md('top level'));
    await clock.advanceAndSettle(10_000);

    // The thread is held back for a minute; the top level of the conversation is not.
    assert.deepEqual(timeline(chat), [
      '0 post old',
      '1000 post held back !rate_limited',
      '2000 update new',
      '3000 post top level',
    ]);
    assert.equal(await replaced, true);
  });

  it('holds back the items behind a failure in the same thread and nothing else', async () => {
    const { clock, chat, outbox, thread } = rig();
    const stuck = thread();
    const free = thread();
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(stuck, md('stuck 1'));
    void outbox.post(stuck, md('stuck 2'));
    void outbox.post(free, md('free 1'));
    void outbox.post(free, md('free 2'));
    await clock.advanceAndSettle(59_999);
    assert.deepEqual(timeline(chat), [
      '0 post stuck 1 !rate_limited',
      '1000 post free 1',
      '2000 post free 2',
    ]);

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat).slice(3), ['60000 post stuck 1', '61000 post stuck 2']);
    assert.deepEqual(shown(chat, stuck), ['stuck 1', 'stuck 2']);
  });

  it('gives a request that is repeated a slot of the conversation like any other', async () => {
    const { clock, chat, outbox, thread } = rig();
    const failing = thread();
    const other = thread();
    chat.failNext('post', failure('unavailable'));
    void outbox.post(failing, md('again'));
    void outbox.post(other, md('other'));
    await clock.advanceAndSettle(10_000);
    // Both are due a second after the first request; the one that asked first goes first.
    assert.deepEqual(timeline(chat), ['0 post again !unavailable', '1000 post other', '2000 post again']);
  });

  it('serves the thread that waited for the slot before a repetition that falls due at the same moment', async () => {
    const { clock, chat, outbox, thread } = rig();
    const failing = thread();
    const other = thread();
    chat.failNext('post', failure('unavailable'));
    void outbox.post(failing, md('again'));
    await clock.advanceAndSettle(500);
    void outbox.post(other, md('other'));
    await clock.advanceAndSettle(10_000);
    // The repetition is due at 1000, when the slot comes that the other thread has been waiting for.
    assert.deepEqual(timeline(chat), ['0 post again !unavailable', '1000 post other', '2000 post again']);
  });
});

// ============================================================================= the failure table

/** One kind of item of the reliable lane, driven the same way for every row of the failure table. */
type Subject = {
  name: string;
  /** The method of the chat port its request uses. */
  method: ChatMethod;
  /** Make what has to be there before the item is handed in: the message it changes, if it changes one. */
  prepare(r: Rig, to: ThreadRef): Promise<MessageRef | undefined>;
  /** Hand the item in. Resolves with what its caller is told: `sent`, or why it was given up. */
  run(r: Rig, to: ThreadRef, prepared: MessageRef | undefined): Promise<string>;
  /** What its caller is told when the chat service rejects it, and when its place is gone. */
  told: { rejected: string; gone: string };
};

const SUBJECTS: readonly Subject[] = [
  {
    name: 'a post',
    method: 'post',
    prepare: async () => undefined,
    run: async (r, to) => {
      const delivery = await r.outbox.post(to, md('the message'));
      return delivery.ok ? 'sent' : delivery.reason;
    },
    told: { rejected: 'rejected', gone: 'gone' },
  },
  {
    name: 'a file',
    method: 'upload',
    prepare: async () => undefined,
    run: async (r, to) => {
      const delivery = await r.outbox.upload(to, file('answer.md'));
      return delivery.ok ? 'sent' : delivery.reason;
    },
    told: { rejected: 'rejected', gone: 'gone' },
  },
  {
    name: 'a replacement',
    method: 'update',
    prepare: (r, to) => refOf(r.outbox.post(to, md('old'))),
    run: async (r, to, old) => {
      assert.ok(old !== undefined);
      return (await r.outbox.update(old, md('new'), to)) ? 'sent' : 'not applied';
    },
    told: { rejected: 'not applied', gone: 'not applied' },
  },
  {
    name: 'a durable replacement',
    method: 'update',
    prepare: (r, to) => refOf(r.outbox.post(to, md('old'))),
    run: async (r, to, old) => {
      assert.ok(old !== undefined);
      return (await r.outbox.update(old, md('new'), to, { durable: true })) ? 'sent' : 'not applied';
    },
    told: { rejected: 'not applied', gone: 'not applied' },
  },
  {
    name: 'the first post of an activity message',
    method: 'post',
    prepare: async () => undefined,
    run: async (r, to) =>
      (await r.outbox.activity('session-1', to, card('working'))) ? 'sent' : 'no message',
    told: { rejected: 'no message', gone: 'no message' },
  },
  {
    name: 'the last state of an activity message',
    method: 'update',
    prepare: (r, to) => r.outbox.activity('session-1', to, card('working')),
    run: async (r, to) => {
      await r.outbox.endActivity('session-1', card('finished'));
      return only(shown(r.chat, to)) === 'finished' ? 'sent' : 'not applied';
    },
    told: { rejected: 'not applied', gone: 'not applied' },
  },
];

describe('outbox failures on the reliable lane, row by row', SUITE, () => {
  /** The rows of the table that lead to the same request again, and after how long. */
  const REPEATED: readonly { code: ChatErrorCode; retryAfterMs?: number; after: number; why: string }[] = [
    { code: 'rate_limited', retryAfterMs: 2500, after: 2500, why: 'what the service asked for' },
    { code: 'unavailable', after: DEFAULT_OUTBOX_OPTIONS.retryMinMs, why: 'retryMinMs' },
    { code: 'unauthorized', after: DEFAULT_OUTBOX_OPTIONS.unauthorizedRetryMs, why: 'unauthorizedRetryMs' },
  ];

  for (const subject of SUBJECTS) {
    for (const row of REPEATED) {
      it(`${row.code}: ${subject.name} is sent again after ${row.why}`, async () => {
        const r = rig();
        const to = r.thread();
        const prepared = await subject.prepare(r, to);
        r.chat.failNext(subject.method, failure(row.code, row.retryAfterMs));
        const told = watch(subject.run(r, to, prepared));
        await r.clock.advanceAndSettle(row.after + 5000);

        const attempts = r.chat.calls(subject.method);
        assert.deepEqual(
          attempts.map((call) => call.error?.code),
          [row.code, undefined],
          'one failure, then the same request gets through',
        );
        assert.equal(at(attempts[1] as ChatCall) - at(attempts[0] as ChatCall), row.after);
        assert.equal(said(attempts[1] as ChatCall), said(attempts[0] as ChatCall), 'it is the same request');
        assert.equal(told.value, 'sent');
        assert.equal(r.chat.pendingFailures(), 0);
        r.chat.assertClean();
      });
    }

    for (const code of ['rejected', 'gone'] as const) {
      it(`${code}: ${subject.name} is given up at once and never sent again`, async () => {
        const r = rig();
        const to = r.thread();
        const prepared = await subject.prepare(r, to);
        r.chat.failNext(subject.method, failure(code));
        const told = watch(subject.run(r, to, prepared));
        await r.clock.advanceAndSettle(3_600_000);

        assert.deepEqual(
          r.chat.calls(subject.method).map((call) => call.error?.code),
          [code],
        );
        assert.equal(told.value, subject.told[code]);
        assert.equal(r.clock.pending(), 0, 'nothing waits to be sent again');
        r.chat.assertClean();
      });
    }
  }
});

describe('outbox rate limits', SUITE, () => {
  it('waits out the delay the service names before it sends the same request', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.failNext('post', failure('rate_limited', 7000));
    const delivery = watch(outbox.post(thread(), md('one')));
    await clock.advanceAndSettle(6999);
    assert.deepEqual(timeline(chat), ['0 post one !rate_limited']);
    assert.equal(delivery.done, false);

    await clock.advanceAndSettle(1);
    assert.deepEqual(timeline(chat), ['0 post one !rate_limited', '7000 post one']);
    assert.equal(delivery.value?.ok, true);
  });

  it('never waits less than retryMinMs, also when the service names a delay of zero', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 100, retryMinMs: 400 });
    chat.failNext('post', failure('rate_limited', 0));
    chat.failNext('post', failure('rate_limited', 399));
    void outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 post one !rate_limited',
      '400 post one !rate_limited',
      '800 post one',
    ]);
  });

  it('never waits more than retryMaxWaitMs at a time, however long the service asks for', async () => {
    const { clock, chat, outbox, thread } = rig();
    const aDay = 24 * 60 * 60 * 1000;
    chat.failNext('post', failure('rate_limited', aDay));
    chat.failNext('post', failure('rate_limited', Number.MAX_SAFE_INTEGER));
    void outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(aDay);
    assert.deepEqual(timeline(chat), [
      '0 post one !rate_limited',
      '300000 post one !rate_limited',
      '600000 post one',
    ]);
  });

  it('backs off like unavailable when the service names no delay', async () => {
    const { clock, chat, outbox, thread } = rig();
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('rate_limited'));
    void outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), [
      '0 post one !rate_limited',
      '1000 post one !rate_limited',
      '3000 post one !rate_limited',
      '7000 post one',
    ]);
  });

  it('takes a delay that is no usable time for none', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const delays = [Number.NaN, -5, Number.POSITIVE_INFINITY];
    const starts: number[] = [];
    // An adapter must not report such a delay; the outbox still has to wait a time the clock takes.
    const strange: ChatPort = {
      post: (to, message) => {
        starts.push(clock.now() - CLOCK_EPOCH_MS);
        const delay = delays.shift();
        if (delay === undefined) return chat.post(to, message);
        return Promise.reject(
          Object.assign(new Error('slow down'), { code: 'rate_limited', retryAfterMs: delay }),
        );
      },
      update: (ref, message) => chat.update(ref, message),
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const outbox = createOutbox({
      chat: strange,
      store: new MemoryStore(clock),
      clock,
      ids: new CounterIds(),
      logger: recordingLogger(),
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const delivery = outbox.post({ channel: CHANNEL, threadTs: root.ts }, md('one'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(starts, [0, 1000, 3000, 7000], 'it backs off as for a rate limit that names no delay');
    assert.equal((await delivery).ok, true);
  });
});

describe('outbox service unavailable', SUITE, () => {
  it('doubles the delay from retryMinMs up to retryMaxMs and stays there', async () => {
    const { clock, chat, outbox, thread } = rig();
    for (let failures = 0; failures < 7; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(200_000);

    // The waits are 1, 2, 4, 8 and 16 seconds, then 30 seconds each time.
    assert.deepEqual(chat.calls('post').map(at), [0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000]);
    assert.equal((await delivery).ok, true);
  });

  it('doubles within the limits it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 10, retryMinMs: 100, retryMaxMs: 350 });
    for (let failures = 0; failures < 5; failures += 1) chat.failNext('post', failure('unavailable'));
    void outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(chat.calls('post').map(at), [0, 100, 300, 650, 1000, 1350]);
  });

  it('starts the delay afresh for the next item', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('unavailable'));
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    await clock.advanceAndSettle(7000);
    chat.failNext('post', failure('unavailable'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat).slice(3), [
      '7000 post one',
      '8000 post two !unavailable',
      '9000 post two',
    ]);
  });

  it('repeats the request for as long as nothing gets through', async () => {
    const { clock, chat, outbox, thread } = rig();
    for (let failures = 0; failures < 60; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(thread(), md('one')));
    await clock.advanceAndSettle(3_600_000);

    assert.equal(chat.calls('post').length, 61, 'sixty failures and the one that got through');
    assert.equal(delivery.value?.ok, true);
    const starts = chat.calls('post').map(at);
    for (const [index, start] of starts.entries()) {
      if (index > 0) assert.ok(start - (starts[index - 1] as number) >= 1000, 'never in a tight loop');
    }
  });

  it('counts a call of the chat port that fails with something else than a ChatError as unavailable', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const thrown: unknown[] = [
      new TypeError('not a chat error'),
      'a string',
      undefined,
      { code: 'no such code' },
    ];
    let synchronous = true;
    const broken: ChatPort = {
      post: (to, message) => {
        if (thrown.length === 0) return chat.post(to, message);
        const error = thrown.shift();
        synchronous = !synchronous;
        // Every other failure is thrown by the call itself instead of rejecting its promise.
        if (synchronous) throw error;
        return Promise.reject(error);
      },
      update: (ref, message) => chat.update(ref, message),
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const logger = recordingLogger();
    const outbox = createOutbox({
      chat: broken,
      store: new MemoryStore(clock),
      clock,
      ids: new CounterIds(),
      logger,
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    const delivery = outbox.post(to, md('one'));
    await clock.advanceAndSettle(60_000);

    assert.equal((await delivery).ok, true);
    assert.deepEqual(timeline(chat), ['15000 post one'], 'four failures with doubling waits, then the post');
    assert.deepEqual(shown(chat, to), ['one']);
  });

  it('posts a message twice when the service accepted it and the answer was lost', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.loseNextAnswer('post');
    const delivery = outbox.post(to, md('one'));
    await clock.advanceAndSettle(10_000);

    const both = chat.thread(to);
    assert.deepEqual(
      both.map((message) => [textOf(message.content), message.answerLost]),
      [
        ['one', true],
        ['one', false],
      ],
    );
    assert.deepEqual(
      await delivery,
      { ok: true, ref: both[1]?.ref },
      'the caller is told of the one it knows',
    );
  });

  it('does not send an item again once the chat port has resolved for it', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('one'));
    void outbox.upload(to, file('notes.md'));
    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat), ['0 post one', '1000 upload notes.md']);
    assert.equal(clock.pending(), 0);
  });
});

describe('outbox rejected messages', SUITE, () => {
  it('tries the alternatives in order and reports the one that was posted', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const tooLong = md('x'.repeat(MARKDOWN_LIMIT + 1));
    chat.failNext('post', failure('rejected'));
    chat.failNext('post', failure('rejected'));
    const delivery = outbox.post(to, md('as written'), {
      alternatives: [
        cardMessage('as plain text'),
        tooLong,
        cardMessage('could not be posted'),
        md('never needed'),
      ],
    });
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(
      chat.calls('post').map((call) => [at(call), call.error?.code]),
      [
        [0, 'rejected'],
        [1000, 'rejected'],
        // The third form is refused by the chat port itself: it does not fit into one message.
        [2000, 'rejected'],
        [3000, undefined],
      ],
    );
    assert.deepEqual(shown(chat, to), ['could not be posted']);
    assert.deepEqual(await delivery, { ok: true, ref: only(chat.thread(to)).ref });
    chat.assertClean();
  });

  it('gives the item up as rejected when no alternative is left, and goes on with the next item', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    chat.failNext('post', failure('rejected'));
    chat.failNext('post', failure('rejected'));
    const refused = outbox.post(to, md('the secret text'), { alternatives: [md('the other text')] });
    const next = outbox.post(to, md('next'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(await refused, { ok: false, reason: 'rejected' });
    assert.equal((await next).ok, true);
    assert.deepEqual(shown(chat, to), ['next']);
    const givenUp = logger.lines.filter((entry) => entry.message === 'outbox: an item was given up');
    assert.deepEqual(
      givenUp.map((entry) => [entry.level, entry.fields]),
      [['warn', { item: 'post', code: 'rejected', failures: 2, channel: to.channel, thread: to.threadTs }]],
      'giving an item up is logged with what it was, where, and after how many failures',
    );
    assertLogsQuoteNothing(logger, ['the secret text', 'the other text', 'injected']);
  });

  it('does not try an alternative when the place is gone', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.deleteMessage({ channel: to.channel, ts: to.threadTs });
    const first = outbox.post(to, md('one'), { alternatives: [md('other wording')] });
    const second = outbox.post(to, md('two'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(await first, { ok: false, reason: 'gone' });
    assert.deepEqual(await second, { ok: false, reason: 'gone' });
    assert.deepEqual(timeline(chat), ['0 post one !gone', '1000 post two !gone']);
  });
});

describe('outbox unauthorized', SUITE, () => {
  it('tries again every unauthorizedRetryMs and logs it once as an error', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('unauthorized'));
    const delivery = outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(1_000_000);

    assert.deepEqual(chat.calls('post').map(at), [0, 300_000, 600_000, 900_000]);
    assert.equal((await delivery).ok, true);
    assert.equal(errors(logger).length, 1, 'three failures, one line');
    assert.match(only(errors(logger)).message, /does not accept this app/);
  });

  it('logs it once however many threads are held up by it', async () => {
    const { clock, chat, outbox, thread, logger } = rig({ unauthorizedRetryMs: 5000 });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('post', failure('unauthorized'));
    const deliveries = [thread(), thread(), thread(OTHER_CHANNEL)].map((to) => outbox.post(to, md('one')));
    await clock.advanceAndSettle(60_000);
    for (const delivery of deliveries) assert.equal((await delivery).ok, true);
    assert.equal(errors(logger).length, 1);
  });

  it('logs it again when the service refuses the app once more after requests got through', async () => {
    const { clock, chat, outbox, thread, logger } = rig({ unauthorizedRetryMs: 5000 });
    const to = thread();
    chat.failNext('post', failure('unauthorized'));
    void outbox.post(to, md('one'));
    await clock.advanceAndSettle(10_000);
    chat.failNext('post', failure('unauthorized'));
    void outbox.post(to, md('two'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['one', 'two']);
    assert.equal(errors(logger).length, 2);
  });

  it('logs it as an error also when it is an edit of the activity lane that the service refuses', async () => {
    const { chat, outbox, thread, logger } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('unauthorized'));
    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    assert.match(only(errors(logger)).message, /does not accept this app/);
  });

  it('logs it once however often an edit of the activity lane is repeated, which follows the pace of edits and not unauthorizedRetryMs', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    for (let failures = 0; failures < 5; failures += 1) chat.failNext('update', failure('unauthorized'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(60_000);

    assert.deepEqual(chat.calls('update').map(at), [0, 3000, 6000, 9000, 12_000, 15_000]);
    assert.equal(errors(logger).length, 1, 'five refusals, one line');
    assert.deepEqual(chat.content(ref), cardMessage('step 2'));
  });

  it('logs it as an error also when it is a reaction that the service refuses', async () => {
    const { chat, outbox, thread, logger } = rig();
    const to = thread();
    chat.failNext('react', failure('unauthorized'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    await settle();
    assert.match(only(errors(logger)).message, /does not accept this app/);
  });

  it('logs it once for both lanes and the reactions together, until a request gets through', async () => {
    const { clock, chat, outbox, thread, logger } = rig({ unauthorizedRetryMs: 5000 });
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('unauthorized'));
    void outbox.activity('session-1', to, card('step 2'));
    chat.failNext('react', failure('unauthorized'));
    outbox.react(message, 'eyes');
    chat.failNext('post', failure('unauthorized'));
    void outbox.post(to, md('one'));
    // The edit is the first to be tried again, three seconds after it failed.
    await clock.advanceAndSettle(2999);
    assert.equal(errors(logger).length, 1, 'three refusals, one line');

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['step 2', 'one']);
    chat.failNext('react', failure('unauthorized'));
    outbox.react(message, 'eyes');
    await settle();
    assert.equal(errors(logger).length, 2, 'a request got through in between');
  });

  it('logs it again after a reaction or an edit of the activity lane got through, as after a post', async () => {
    const { chat, outbox, thread, logger } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    await outbox.activity('session-1', to, card('step 1'));
    const refused = async (): Promise<void> => {
      chat.failNext('react', failure('unauthorized'));
      outbox.react(message, 'eyes');
      await settle();
    };
    await refused();
    await refused();
    assert.equal(errors(logger).length, 1, 'nothing got through in between');

    outbox.react(message, 'eyes');
    await settle();
    await refused();
    assert.equal(errors(logger).length, 2, 'a reaction got through in between');

    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    await refused();
    assert.equal(errors(logger).length, 3, 'an edit got through in between');
  });

  it('logs it also when the failure is the one that ends a replacement', async () => {
    const { clock, chat, outbox, thread, logger } = rig({ updateAttempts: 1 });
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    chat.failNext('update', failure('unauthorized'));
    const applied = outbox.update(ref, md('new'), to);
    await clock.advanceAndSettle(10_000);
    assert.equal(await applied, false);
    assert.match(only(errors(logger)).message, /does not accept this app/);
  });
});

// ============================================================================= poison

describe('outbox items that keep failing while other requests get through', SUITE, () => {
  it('gives an item up as rejected when it failed poisonAttempts times, each time after another request got through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('post', failure('unavailable'));
    const poison = watch(outbox.post(to, md('poison')));
    const behind = outbox.post(to, md('behind'));
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(0, 4));
    assert.equal(chat.calls('post').length, 5);
    assert.equal(
      poison.done,
      false,
      'the first failure does not count, and the four after it are not enough',
    );

    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(4));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post poison !unavailable',
      '1000 post poison !unavailable',
      '3000 post poison !unavailable',
      '7000 post poison !unavailable',
      '15000 post poison !unavailable',
      '31000 post poison !unavailable',
      '32000 post behind',
    ]);
    assert.deepEqual(poison.value, { ok: false, reason: 'rejected' });
    assert.equal((await behind).ok, true, 'the thread is not held up for ever');
    assert.equal(chat.pendingFailures(), 0);
  });

  it('counts a failure only when another request got through since the failure before it', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 2 });
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('post', failure('unavailable'));
    const poison = watch(outbox.post(thread(), md('poison')));
    await settle();
    outbox.react(receipt, 'eyes');
    await clock.advanceAndSettle(15_000);
    assert.equal(chat.calls('post').length, 5);
    assert.equal(
      poison.done,
      false,
      'one request got through once, so one failure counts, however many follow it',
    );

    outbox.react(receipt, 'eyes');
    await clock.advanceAndSettle(16_000);
    assert.equal(chat.calls('post').length, 6, 'the second failure that counts ends it');
    assert.deepEqual(poison.value, { ok: false, reason: 'rejected' });
  });

  /** How every request fails while the service is down, for how long, and how often an answer is repeated meanwhile. */
  const OUTAGES = [
    { code: 'unavailable', lastsMs: 3_600_000, attempts: 123 },
    { code: 'unauthorized', lastsMs: 21_600_000, attempts: 72 },
  ] as const;

  for (const outage of OUTAGES) {
    it(`keeps the durable answers while every request fails as ${outage.code}, although a reaction got through just before, and delivers them once afterwards`, async () => {
      const clock = new ManualClock();
      const chat = newChat(clock);
      const store = new MemoryStore(clock);
      const service = serviceInFrontOf(chat);
      const outbox = createOutbox({
        chat: service.port,
        store,
        clock,
        ids: new CounterIds(),
        logger: recordingLogger(),
      });
      const threads: ThreadRef[] = [CHANNEL, OTHER_CHANNEL].map((channel) => ({
        channel,
        threadTs: chat.userMessage({ channel }).ts,
      }));
      const receipt = chat.userMessage({ channel: DM });

      // Both answers fail once, a reaction for another message gets through, and then nothing does.
      chat.failNext('post', failure('unavailable'));
      chat.failNext('post', failure('unavailable'));
      const answers = threads.map((to, index) =>
        watch(
          outbox.post(to, md(`answer ${index}`), {
            durable: true,
            alternatives: [md(`answer ${index}, plainer`)],
          }),
        ),
      );
      await settle();
      outbox.react(receipt, 'eyes');
      await settle();
      assert.deepEqual(chat.reactions(receipt), ['eyes']);
      service.down = outage.code;
      await clock.advanceAndSettle(outage.lastsMs / 2);
      outbox.react(receipt, 'thumbsup');
      await clock.advanceAndSettle(outage.lastsMs / 2);

      assert.deepEqual(chat.reactions(receipt), ['eyes'], 'a reaction does not get through meanwhile either');
      assert.equal(
        service.refused.filter((method) => method === 'post').length,
        2 * outage.attempts,
        'each answer was repeated for as long as the outage lasted',
      );
      assert.deepEqual(
        answers.map((answer) => answer.done),
        [false, false],
      );
      assert.deepEqual(
        store.listPendingPosts().map((post) => post.item),
        [md('answer 0'), md('answer 1')],
        'the answers are still there',
      );

      service.down = undefined;
      await clock.advanceAndSettle(DEFAULT_OUTBOX_OPTIONS.unauthorizedRetryMs);
      for (const [index, to] of threads.entries()) {
        assert.deepEqual(shown(chat, to), [`answer ${index}`], 'delivered once, as it was written');
        assert.deepEqual(answers[index]?.value, { ok: true, ref: only(chat.thread(to)).ref });
      }
      assert.deepEqual(store.listPendingPosts(), []);
      assert.equal(chat.calls('post').length, 4, 'the service saw each answer fail once and arrive once');
    });
  }

  it('counts at most one more failure of an item while every request fails, and repeats what the item sends after that', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const store = new MemoryStore(clock);
    const service = serviceInFrontOf(chat);
    const outbox = createOutbox({
      chat: service.port,
      store,
      clock,
      ids: new CounterIds(),
      logger: recordingLogger(),
      // One failure that counts ends a request, so a second one that counted would end the answer.
      options: { poisonAttempts: 1 },
    });
    const to: ThreadRef = { channel: CHANNEL, threadTs: chat.userMessage({ channel: CHANNEL }).ts };
    const receipt = chat.userMessage({ channel: DM });

    // The answer fails once, a reaction for another message gets through, and then nothing does.
    chat.failNext('post', failure('unavailable'));
    const answer = watch(
      outbox.post(to, md('answer'), { durable: true, alternatives: [md('answer, plainer')] }),
    );
    await settle();
    outbox.react(receipt, 'eyes');
    await settle();
    service.down = 'unavailable';
    await clock.advanceAndSettle(3_600_000);

    // The first failure after the reaction counted and ended the answer as it was written. Its
    // other form has failed ever since, and none of that counted.
    assert.equal(service.refused.length, 125);
    assert.equal(answer.done, false);
    assert.equal(store.listPendingPosts().length, 1, 'the answer is still there');

    service.down = undefined;
    await clock.advanceAndSettle(DEFAULT_OUTBOX_OPTIONS.retryMaxMs);
    assert.deepEqual(shown(chat, to), ['answer, plainer'], 'delivered once, in its other form');
    assert.deepEqual(answer.value, { ok: true, ref: only(chat.thread(to)).ref });
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('never counts the first failure of an item, whatever got through before it', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const to = thread();
    await refOf(outbox.post(thread(OTHER_CHANNEL), md('elsewhere')));
    for (let failures = 0; failures < 12; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(to, md('one'));
    await clock.advanceAndSettle(600_000);
    assert.equal(
      (await delivery).ok,
      true,
      'twelve failures while nothing else got through, and it is still sent',
    );
    assert.deepEqual(shown(chat, to), ['one']);
  });

  it('does not count a failure after a rate limit of the item when nothing got through since that rate limit', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    chat.failNext('post', failure('unavailable'));
    chat.failNext('post', failure('rate_limited', 0));
    chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(to, md('one'));
    await settle();
    // The reaction gets through before the rate limit; between the rate limit and the failure after it nothing does.
    outbox.react(receipt, 'eyes');
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post one !unavailable',
      '1000 post one !rate_limited',
      '2000 post one !unavailable',
      '4000 post one',
    ]);
    assert.equal((await delivery).ok, true);
  });

  it('counts a failure after a rate limit of the item when another request got through since that rate limit', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const receipt = chat.userMessage({ channel: CHANNEL });
    chat.failNext('post', failure('rate_limited', 0));
    chat.failNext('post', failure('unavailable'));
    const poison = watch(outbox.post(thread(), md('poison')));
    await whileOthersGetThrough({ clock, outbox }, receipt, [1000]);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post poison !rate_limited',
      '1000 post poison !unavailable',
    ]);
    assert.deepEqual(poison.value, { ok: false, reason: 'rejected' });
  });

  it('counts with the number of attempts it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 2 });
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('unavailable'));
    const poison = watch(outbox.post(thread(), md('poison')));
    await whileOthersGetThrough({ clock, outbox }, receipt, [1000]);
    assert.equal(poison.done, false, 'one failure that counts is not enough');

    await whileOthersGetThrough({ clock, outbox }, receipt, [2000]);
    assert.deepEqual(poison.value, { ok: false, reason: 'rejected' });
    assert.equal(chat.calls('post').length, 3);
  });

  it('goes on to the next alternative, which gets its own count', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 10; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(to, md('as written'), { alternatives: [md('plainer')] });
    // A reaction gets through before every attempt but the first: every failure after the first counts.
    await whileOthersGetThrough({ clock, outbox }, receipt, [...DOUBLING, 1000, ...DOUBLING.slice(0, 4)]);

    assert.deepEqual(timeline(chat, 'post'), [
      '0 post as written !unavailable',
      '1000 post as written !unavailable',
      '3000 post as written !unavailable',
      '7000 post as written !unavailable',
      '15000 post as written !unavailable',
      '31000 post as written !unavailable',
      // Treated as rejected: the alternative takes its place and starts with a short delay again.
      '32000 post plainer !unavailable',
      '33000 post plainer !unavailable',
      '35000 post plainer !unavailable',
      '39000 post plainer !unavailable',
      '47000 post plainer',
    ]);
    assert.equal((await delivery).ok, true);
    assert.deepEqual(shown(chat, to), ['plainer']);
  });

  it('counts the first failure of an alternative too: the failure before it is the one that ended the form before', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(thread(), md('as written'), { alternatives: [md('plainer')] }));
    await whileOthersGetThrough({ clock, outbox }, receipt, [1000, 1000]);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post as written !unavailable',
      '1000 post as written !unavailable',
      '2000 post plainer !unavailable',
    ]);
    assert.deepEqual(delivery.value, { ok: false, reason: 'rejected' });
  });

  it('counts the first failure of an alternative also when the form before it was rejected', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const receipt = chat.userMessage({ channel: CHANNEL });
    chat.failNext('post', failure('rejected'));
    chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(thread(), md('as written'), { alternatives: [md('plainer')] }));
    // A reaction gets through between the rejection and the failure of the alternative.
    await whileOthersGetThrough({ clock, outbox }, receipt, [1000]);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post as written !rejected',
      '1000 post plainer !unavailable',
    ]);
    assert.deepEqual(delivery.value, { ok: false, reason: 'rejected' });
  });

  it('gives up a request the service does not accept this app for, while other requests get through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const elsewhere = thread(OTHER_CHANNEL);
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('upload', failure('unauthorized'));
    const shared = watch(outbox.upload(to, file('answer.md'), { fallback: [md('the summary')] }));
    // A post into another conversation gets through before every attempt but the first.
    for (let round = 1; round <= 5; round += 1) {
      await settle();
      assert.equal(shared.done, false);
      await refOf(outbox.post(elsewhere, md(`elsewhere ${round}`)));
      await clock.advanceAndSettle(DEFAULT_OUTBOX_OPTIONS.unauthorizedRetryMs);
    }
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(chat.calls('upload').map(at), [0, 300_000, 600_000, 900_000, 1_200_000, 1_500_000]);
    assert.deepEqual(shared.value, { ok: false, reason: 'rejected' });
    assert.deepEqual(shown(chat, to), ['the summary'], 'what stands in for the file is posted');
  });

  it('does not take an earlier request of the item itself for another request that got through', async () => {
    // With one attempt, a single request of the item that was taken for another would end it.
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const to = thread();
    // The file is shared at the second try; then the message fails while nothing else is sent at all.
    chat.failNext('upload', failure('unavailable'));
    for (let failures = 0; failures < 8; failures += 1) chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') });
    await clock.advanceAndSettle(300_000);
    assert.equal((await delivery).ok, true, 'eight failures, and it is still posted');
    assert.equal(chat.calls('post').length, 9);

    // The file is refused and the first message in its place is posted; then the second one fails.
    chat.failNext('upload', failure('rejected'));
    const shared = outbox.upload(to, file('answer.md'), { fallback: [md('the summary'), md('the notice')] });
    await clock.advanceAndSettle(1500);
    for (let failures = 0; failures < 8; failures += 1) chat.failNext('post', failure('unavailable'));
    await clock.advanceAndSettle(300_000);
    assert.deepEqual(await shared, { ok: false, reason: 'rejected' }, 'the file itself was refused');
    assert.deepEqual(shown(chat, to), ['approve?', 'the summary', 'the notice']);
    assert.equal(chat.pendingFailures(), 0);
  });

  it('counts a failure after another request got through, also when a request of the item itself got through since', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    // The file fails, a reaction gets through, the file is shared at the second try, and then the message fails.
    chat.failNext('upload', failure('unavailable'));
    chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') }));
    await whileOthersGetThrough({ clock, outbox }, receipt, [10_000]);
    assert.deepEqual(timeline(chat), [
      '0 upload detail.txt !unavailable',
      '0 react eyes',
      '1000 upload detail.txt',
      '2000 post approve? !unavailable',
    ]);
    assert.deepEqual(delivery.value, { ok: false, reason: 'rejected' });
  });

  it('starts the count afresh for the message when the file in front of it got through', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 2 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 2; failures += 1) chat.failNext('upload', failure('unavailable'));
    chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') }));
    // A reaction gets through before every attempt but the first: one failure of the file counts, and one of the message.
    await whileOthersGetThrough({ clock, outbox }, receipt, [1000, 2000, 1000, 1000]);
    assert.deepEqual(
      [...timeline(chat, 'upload'), ...timeline(chat, 'post')],
      [
        '0 upload detail.txt !unavailable',
        '1000 upload detail.txt !unavailable',
        '3000 upload detail.txt',
        '4000 post approve? !unavailable',
        '5000 post approve?',
      ],
    );
    assert.equal(delivery.value?.ok, true);
  });

  it('takes an edit of the activity lane that got through for a request that got through', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 1 });
    const to = thread();
    const elsewhere = thread(OTHER_CHANNEL);
    await outbox.activity('session-1', elsewhere, card('step 1'));
    for (let failures = 0; failures < 2; failures += 1) chat.failNext('post', failure('unavailable'));
    const poison = watch(outbox.post(to, md('poison')));
    await settle();
    void outbox.activity('session-1', elsewhere, card('step 2'));
    await clock.advanceAndSettle(60_000);

    assert.deepEqual(timeline(chat, 'update'), ['0 update step 2']);
    assert.deepEqual(timeline(chat, 'post').slice(1), [
      '0 post poison !unavailable',
      '1000 post poison !unavailable',
    ]);
    assert.deepEqual(poison.value, { ok: false, reason: 'rejected' });
  });

  it('never counts a rate limit: the service asked for a pause and the same request will do', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 12; failures += 1) chat.failNext('post', failure('rate_limited', 0));
    const delivery = outbox.post(to, md('one'));
    // A reaction gets through before every attempt but the first, a second apart.
    await whileOthersGetThrough(
      { clock, outbox },
      receipt,
      Array.from({ length: 12 }, () => 1000),
    );
    assert.equal((await delivery).ok, true);
    assert.equal(chat.calls('post').length, 13);
    assert.deepEqual(shown(chat, to), ['one']);
  });

  it('counts for the last state of an activity message as for a post, whatever updateAttempts says', async () => {
    const { clock, chat, outbox, store, thread } = rig({ updateAttempts: 2 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('update', failure('unavailable'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(1000);
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(0, 4));
    assert.equal(chat.calls('update').length, 5);
    assert.equal(ended.done, false, 'far beyond updateAttempts, and not given up');
    assert.equal(store.listPendingPosts().length, 1);

    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(4));
    assert.equal(chat.calls('update').length, 6);
    assert.equal(ended.done, true, 'the fifth failure that counts ends it');
    assert.deepEqual(chat.content(ref), cardMessage('working'));
    assert.deepEqual(store.listPendingPosts(), []);
  });
});

// ============================================================================= replacements

describe('outbox replacements', SUITE, () => {
  it('gives a replacement up after updateAttempts failures of any kind', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    const kinds = [
      failure('rate_limited', 0),
      failure('unavailable'),
      failure('unauthorized'),
      failure('rate_limited'),
      failure('unavailable'),
    ];
    for (const error of kinds) chat.failNext('update', error);
    const applied = outbox.update(ref, md('new'), to);
    const behind = outbox.post(to, md('behind'));
    await clock.advanceAndSettle(400_000);

    assert.deepEqual(timeline(chat, 'update'), [
      '1000 update new !rate_limited',
      '2000 update new !unavailable',
      '3000 update new !unauthorized',
      '303000 update new !rate_limited',
      '305000 update new !unavailable',
    ]);
    assert.equal(await applied, false);
    assert.equal((await behind).ok, true);
    assert.deepEqual(shown(chat, to), ['old', 'behind']);
    assert.equal(clock.pending(), 0);
  });

  it('applies a replacement that failed less often than that', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    for (let failures = 0; failures < 4; failures += 1) chat.failNext('update', failure('unavailable'));
    const applied = outbox.update(ref, md('new'), to);
    await clock.advanceAndSettle(60_000);
    assert.equal(await applied, true);
    assert.deepEqual(chat.calls('update').map(at), [1000, 2000, 4000, 8000, 16_000]);
    assert.deepEqual(shown(chat, to), ['new']);
  });

  it('counts with the number of attempts it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ updateAttempts: 2 });
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    for (let failures = 0; failures < 2; failures += 1) chat.failNext('update', failure('unavailable'));
    const applied = outbox.update(ref, md('new'), to);
    await clock.advanceAndSettle(60_000);
    assert.equal(await applied, false);
    assert.equal(chat.calls('update').length, 2);
  });

  it('does not keep a replacement that is not durable across a restart', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, md('old')));
    const applied = [
      r.outbox.update(ref, md('new'), to),
      r.outbox.update(ref, md('newer'), to, {}),
      r.outbox.update(ref, md('newest'), to, { durable: false }),
    ];
    assert.deepEqual(r.store.writes, [], 'a replacement that is not durable is never stored');
    r.outbox.stop();
    assert.deepEqual(await Promise.all(applied), [false, false, false]);

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(60_000);
    assert.deepEqual(shown(r.chat, to), ['old']);
  });

  it('takes a replacement for durable only when the option is exactly true', async () => {
    const { clock, chat, outbox, store, thread } = rig({ updateAttempts: 2 });
    const to = thread();
    const ref = await refOf(outbox.post(to, md('old')));
    // A caller without types can hand in anything; nothing but `true` asks for a durable replacement.
    const loose = [1, 'true', {}] as unknown as boolean[];
    for (const durable of loose) {
      for (let failures = 0; failures < 2; failures += 1) chat.failNext('update', failure('unavailable'));
      const applied = outbox.update(ref, md('new'), to, { durable });
      assert.deepEqual(store.writes, [], 'it is not stored');
      await clock.advanceAndSettle(60_000);
      assert.equal(await applied, false, 'and it is given up after updateAttempts failures');
    }
    assert.equal(chat.calls('update').length, 6);
    assert.deepEqual(shown(chat, to), ['old']);
  });

  it('never has two requests in flight for one message, from whichever thread they come', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 100 });
    chat.latencyMs = 700;
    const to = thread();
    const posting = outbox.post(to, cardMessage('zero'));
    await clock.advanceAndSettle(700);
    const ref = await refOf(posting);
    // The same message is replaced from its thread and from the top level of its conversation.
    const replaced = [
      outbox.update(ref, cardMessage('one'), to),
      outbox.update(ref, cardMessage('two')),
      outbox.update(ref, cardMessage('three'), to),
      outbox.update(ref, cardMessage('four')),
    ];
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(await Promise.all(replaced), [true, true, true, true]);
    const starts = chat.calls('update').map(at);
    for (const [index, start] of starts.entries()) {
      if (index > 0) assert.ok(start - (starts[index - 1] as number) >= 700, 'one at a time');
    }
    chat.assertClean();
  });

  it('lets every thread go on that waited for the same request to come back', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 100 });
    const to = thread();
    const other = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    chat.latencyMs = 700;
    // An edit of the message is in flight until 700; three threads have a replacement of it meanwhile.
    void outbox.activity('session-1', to, card('step 2'));
    const replaced = [
      outbox.update(ref, cardMessage('one'), to),
      outbox.update(ref, cardMessage('two')),
      outbox.update(ref, cardMessage('three'), other),
    ].map(watch);
    const idle = watch(outbox.idle());
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(
      replaced.map((answer) => answer.value),
      [true, true, true],
    );
    assert.deepEqual(timeline(chat, 'update'), [
      '0 update step 2',
      '700 update one',
      '1400 update two',
      '2100 update three',
    ]);
    assert.equal(idle.done, true);
    chat.assertClean();
  });
});

// ============================================================================= attachments

describe('outbox attachments', SUITE, () => {
  it('shares the file first and posts the message when that worked', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const delivery = outbox.post(to, cardMessage('approve?'), {
      attachment: file('detail.txt', 'rm -rf build'),
    });
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 upload detail.txt', '1000 post approve?']);
    const upload = only(chat.uploads());
    assert.deepEqual(upload.to, to);
    assert.deepEqual(upload.file, { name: 'detail.txt', content: 'rm -rf build' });
    assert.deepEqual(await delivery, { ok: true, ref: only(chat.thread(to)).ref });
    chat.assertClean();
  });

  it('does not post the message when the file is rejected, and says that it was the attachment', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    // The chat port refuses a file whose name is a path.
    const delivery = outbox.post(to, cardMessage('approve?'), {
      attachment: file('some/detail.txt'),
      alternatives: [cardMessage('approve, shorter?')],
    });
    const next = outbox.post(to, md('next'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(await delivery, { ok: false, reason: 'attachment' });
    assert.deepEqual(timeline(chat), ['0 upload some/detail.txt !rejected', '1000 post next']);
    assert.equal((await next).ok, true);
    assert.deepEqual(chat.uploads(), []);
  });

  it('repeats the file like any request and posts the message once the file is there', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('unavailable'));
    chat.failNext('upload', failure('rate_limited', 3000));
    const delivery = outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 upload detail.txt !unavailable',
      '1000 upload detail.txt !rate_limited',
      '4000 upload detail.txt',
      '5000 post approve?',
    ]);
    assert.equal((await delivery).ok, true);
  });

  it('says that it was the attachment when the file keeps failing while other requests get through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('upload', failure('unavailable'));
    const delivery = watch(outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') }));
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING);
    assert.deepEqual(delivery.value, { ok: false, reason: 'attachment' });
    assert.deepEqual(chat.calls('post'), []);
  });

  it('reports a place that is gone as gone, also when it was the file that found it so', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.deleteMessage({ channel: to.channel, ts: to.threadTs });
    const delivery = outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await delivery, { ok: false, reason: 'gone' });
    assert.deepEqual(timeline(chat), ['0 upload detail.txt !gone']);
  });

  it('does not share the file again when the message has to be repeated', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('unavailable'));
    chat.failNext('post', failure('unavailable'));
    const delivery = outbox.post(to, cardMessage('approve?'), { attachment: file('detail.txt') });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 upload detail.txt',
      '1000 post approve? !unavailable',
      '2000 post approve? !unavailable',
      '4000 post approve?',
    ]);
    assert.equal((await delivery).ok, true);
    assert.equal(chat.uploads().length, 1);
  });

  it('tries the alternatives of the message once the file is there, and reports rejected when none is left', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('rejected'));
    const posted = outbox.post(to, cardMessage('approve?'), {
      attachment: file('detail.txt'),
      alternatives: [cardMessage('approve, shorter?')],
    });
    await clock.advanceAndSettle(10_000);
    assert.equal((await posted).ok, true);

    chat.failNext('post', failure('rejected'));
    const refused = outbox.post(to, cardMessage('again?'), { attachment: file('more.txt') });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await refused, { ok: false, reason: 'rejected' });
    assert.deepEqual(shown(chat, to), ['approve, shorter?']);
    assert.deepEqual(
      chat.uploads().map((call) => call.file.name),
      ['detail.txt', 'more.txt'],
    );
  });

  it('sends a post that asks for an attachment and to be durable, but does not store it', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig();
    const to = thread();
    const delivery = outbox.post(to, cardMessage('approve?'), {
      attachment: file('detail.txt'),
      durable: true,
    });
    assert.deepEqual(store.listPendingPosts(), [], 'a stored item has no place for a file in front of it');
    await clock.advanceAndSettle(10_000);
    assert.equal((await delivery).ok, true);
    assert.deepEqual(timeline(chat), ['0 upload detail.txt', '1000 post approve?']);
    assert.equal(errors(logger).length, 1, 'the caller broke the contract, which is logged');
    assert.deepEqual(store.writes, []);
  });
});

// ============================================================================= files

describe('outbox files', SUITE, () => {
  it('shares a file in order with the posts of its thread', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('before'));
    const shared = outbox.upload(to, { name: 'answer.md', content: 'long text', title: 'The answer' });
    void outbox.post(to, md('after'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post before', '1000 upload answer.md', '2000 post after']);
    assert.deepEqual(only(chat.uploads()).file, {
      name: 'answer.md',
      content: 'long text',
      title: 'The answer',
    });
    assert.deepEqual(await shared, { ok: true });
  });

  it('posts the fallback messages in order, each on its own, when the file is rejected', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('rejected'));
    const shared = outbox.upload(to, file('answer.md'), {
      fallback: [md('the summary'), cardMessage('the answer could not be posted')],
    });
    void outbox.post(to, md('after'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), [
      '0 upload answer.md !rejected',
      '1000 post the summary',
      '2000 post the answer could not be posted',
      '3000 post after',
    ]);
    assert.deepEqual(await shared, { ok: false, reason: 'rejected' }, 'the file itself was not shared');
    assert.deepEqual(shown(chat, to), ['the summary', 'the answer could not be posted', 'after']);
    chat.assertClean();
  });

  it('still posts the next fallback message when one of them is rejected', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('rejected'));
    chat.failNext('post', failure('rejected'));
    const shared = outbox.upload(to, file('answer.md'), {
      fallback: [md('the summary'), cardMessage('the answer could not be posted')],
    });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['the answer could not be posted']);
    assert.deepEqual(await shared, { ok: false, reason: 'rejected' });
  });

  it('repeats a fallback message that fails like any other post', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('rejected'));
    chat.failNext('post', failure('unavailable'));
    void outbox.upload(to, file('answer.md'), { fallback: [md('the summary')] });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 upload answer.md !rejected',
      '1000 post the summary !unavailable',
      '2000 post the summary',
    ]);
  });

  it('reports rejected at once when a rejected file has no fallback', async () => {
    const { chat, outbox, thread } = rig();
    chat.failNext('upload', failure('rejected'));
    assert.deepEqual(await outbox.upload(thread(), file('answer.md')), { ok: false, reason: 'rejected' });
  });

  it('posts no fallback into a place that is gone', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.deleteMessage({ channel: to.channel, ts: to.threadTs });
    const shared = outbox.upload(to, file('answer.md'), { fallback: [md('the summary')] });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await shared, { ok: false, reason: 'gone' });
    assert.deepEqual(timeline(chat), ['0 upload answer.md !gone']);
  });

  it('reports gone when the place goes away while the fallback is posted', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('rejected'));
    chat.failNext('post', failure('gone'));
    const shared = outbox.upload(to, file('answer.md'), { fallback: [md('the summary'), md('more')] });
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await shared, { ok: false, reason: 'gone' });
    assert.deepEqual(timeline(chat), ['0 upload answer.md !rejected', '1000 post the summary !gone']);
  });

  it('posts the fallback when the file keeps failing while other requests get through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('upload', failure('unavailable'));
    const shared = watch(outbox.upload(to, file('answer.md'), { fallback: [md('the summary')] }));
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shared.value, { ok: false, reason: 'rejected' });
    assert.deepEqual(shown(chat, to), ['the summary']);
  });
});

// ============================================================================= the store

/** The pending posts of a store without what differs from run to run. */
function pending(store: Store): Omit<PendingPost, 'createdAt'>[] {
  return store.listPendingPosts().map(({ createdAt: _createdAt, ...rest }) => rest);
}

describe('outbox and the store', SUITE, () => {
  it('stores a durable message inside the call that hands it in, with its alternatives and its session', async () => {
    const { clock, outbox, store, thread } = rig();
    const to = thread();
    const delivery = outbox.post(to, md('the answer'), {
      durable: true,
      alternatives: [cardMessage('the answer, plainer'), cardMessage('could not be posted')],
      sessionId: 'session-1',
    });
    assert.deepEqual(store.listPendingPosts(), [
      {
        id: 'post-1',
        to,
        item: md('the answer'),
        alternatives: [cardMessage('the answer, plainer'), cardMessage('could not be posted')],
        sessionId: 'session-1',
        createdAt: clock.now(),
      },
    ]);

    assert.equal((await delivery).ok, true);
    assert.deepEqual(store.listPendingPosts(), [], 'it is removed when it was sent');
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['putPendingPost'], ['removePendingPost']],
    );
  });

  it('stores a durable file with its fallback until the file was shared', async () => {
    const { outbox, store, thread } = rig();
    const to = thread();
    const shared = outbox.upload(
      to,
      { name: 'answer.md', content: 'long text', title: 'The answer' },
      { durable: true, fallback: [md('the summary')], sessionId: 'session-1' },
    );
    assert.deepEqual(pending(store), [
      {
        id: 'post-1',
        to,
        item: { kind: 'file', file: { name: 'answer.md', content: 'long text', title: 'The answer' } },
        alternatives: [md('the summary')],
        sessionId: 'session-1',
      },
    ]);
    assert.deepEqual(await shared, { ok: true });
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('keeps a durable file in the store until its fallback messages are posted', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('upload', failure('rejected'));
    const shared = watch(
      outbox.upload(to, file('answer.md'), { durable: true, fallback: [md('the summary')] }),
    );
    await clock.advanceAndSettle(999);
    assert.equal(store.listPendingPosts().length, 1, 'the summary is still to be posted');
    assert.equal(shared.done, false);
    await clock.advanceAndSettle(1);
    assert.deepEqual(store.listPendingPosts(), []);
    assert.deepEqual(shared.value, { ok: false, reason: 'rejected' });
  });

  it('stores nothing for an item that is not durable', async () => {
    const { clock, outbox, store, thread } = rig();
    const to = thread();
    void outbox.post(to, md('a notice'));
    void outbox.post(to, md('another'), { durable: false });
    void outbox.upload(to, file('notes.md'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(store.writes, []);
  });

  it('stores an item with a place that has the fields of a place and no others', async () => {
    const { outbox, store, thread, logger } = rig();
    const to = thread();
    // A caller may hand in a richer object than a place; the store takes nothing it does not know.
    const richer = { ...to, ts: '1700000000.000900', threadTs: to.threadTs };
    void outbox.post(richer, md('one'), { durable: true });
    void outbox.post({ channel: CHANNEL, threadTs: undefined }, md('two'), { durable: true });
    assert.deepEqual(
      store.listPendingPosts().map((post) => post.to),
      [to, { channel: CHANNEL }],
    );
    assert.deepEqual(errors(logger), []);
  });

  it('keeps of a place the chat port reports only what a place has, for its caller and for the store', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const store = new MemoryStore(clock);
    const logger = recordingLogger();
    // An adapter may report the place of a message as part of a richer object.
    const richer: ChatPort = {
      post: async (to, message) => {
        const ref = await chat.post(to, message);
        return { ...ref, threadTs: to.threadTs, permalink: 'https://chat.invalid/archives/1' } as MessageRef;
      },
      update: (ref, message) => chat.update(ref, message),
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const outbox = createOutbox({ chat: richer, store, clock, ids: new CounterIds(), logger });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };

    const posted = await refOf(outbox.post(to, md('one')));
    assert.deepEqual(posted, only(chat.thread(to)).ref, 'the place and nothing else');
    const place = outbox.activity('session-1', to, card('working'));
    await clock.advanceAndSettle(1000);
    const ref = await place;
    assert.deepEqual(ref, chat.thread(to)[1]?.ref);

    void outbox.endActivity('session-1', card('finished'));
    assert.deepEqual(
      pending(store),
      [{ id: 'post-1', to, item: cardMessage('finished'), replaces: ref }],
      'the store takes nothing it does not know, so the last state names the place alone',
    );
    assert.deepEqual(errors(logger), []);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['one', 'finished']);
  });

  it('removes a durable item that was given up', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('rejected'));
    const refused = outbox.post(to, md('refused'), { durable: true });
    chat.failNext('post', failure('gone'));
    const lost = outbox.post(to, md('lost'), { durable: true });
    assert.equal(store.listPendingPosts().length, 2);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await refused, { ok: false, reason: 'rejected' });
    assert.deepEqual(await lost, { ok: false, reason: 'gone' });
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('keeps a durable item in the store while it is repeated', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('post', failure('unavailable'));
    void outbox.post(thread(), md('one'), { durable: true });
    await clock.advanceAndSettle(6999);
    assert.equal(store.listPendingPosts().length, 1);
    await clock.advanceAndSettle(1);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('writes a durable item with the batch of its caller when there is one', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    store.batch(() => {
      store.setValue('marker', 'in the batch');
      void outbox.post(to, md('one'), { durable: true });
      assert.equal(store.listPendingPosts().length, 1, 'the item is in the store before the call returns');
      assert.deepEqual(store.writes, [], 'and it is written when the batch is');
    });
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['setValue', 'putPendingPost']],
    );

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['one']);
    assert.deepEqual(store.listPendingPosts(), []);
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['setValue', 'putPendingPost'], ['removePendingPost']],
      'the removal is a write of its own',
    );
  });

  it('still sends an item the store refused to take, and logs the failure once per outage', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig();
    const to = thread();
    store.failNext('putPendingPost');
    store.failNext('putPendingPost');
    const first = outbox.post(to, md('one'), { durable: true });
    const second = outbox.upload(to, file('two.md'), { durable: true });
    await clock.advanceAndSettle(10_000);
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.equal(errors(logger).length, 1, 'two failures of one outage, one line');
    assert.match(only(errors(logger)).message, /store failed/);

    const third = outbox.post(to, md('three'), { durable: true });
    assert.equal(store.listPendingPosts().length, 1, 'the store works again');
    await clock.advanceAndSettle(10_000);
    assert.equal((await third).ok, true);
    store.failNext('putPendingPost');
    const fourth = outbox.post(to, md('four'), { durable: true });
    await clock.advanceAndSettle(10_000);
    assert.equal((await fourth).ok, true);
    assert.equal(errors(logger).length, 2, 'a new outage is logged again');
    assert.deepEqual(shown(chat, to), ['one', 'three', 'four']);
    assert.deepEqual(store.listPendingPosts(), []);
    assertLogsQuoteNothing(logger, ['one', 'two.md', 'three', 'four', 'MemoryStore']);
  });

  it('takes an outage for over when the store takes an item again', () => {
    const { outbox, store, thread, logger } = rig();
    const to = thread();
    store.failNext('putPendingPost');
    void outbox.post(to, md('one'), { durable: true });
    void outbox.post(to, md('two'), { durable: true });
    store.failNext('putPendingPost');
    void outbox.post(to, md('three'), { durable: true });
    assert.equal(errors(logger).length, 2, 'the store worked in between: two outages, two lines');
    assert.deepEqual(
      store.listPendingPosts().map((post) => post.item),
      [md('two')],
    );
  });

  it('takes an outage for over when the store removes an item again', async () => {
    const { clock, outbox, store, thread, logger } = rig();
    const to = thread();
    for (const text of ['one', 'two', 'three']) void outbox.post(to, md(text), { durable: true });
    store.failNext('removePendingPost');
    await clock.advanceAndSettle(1000);
    assert.equal(errors(logger).length, 1, 'the first removal failed, the second one worked');
    assert.deepEqual(
      store.listPendingPosts().map((post) => post.item),
      [md('three')],
    );
    store.failNext('removePendingPost');
    await clock.advanceAndSettle(1000);
    assert.equal(errors(logger).length, 2);
  });

  it('does not make the batch of its caller fail when the store refuses the item', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    store.failNext('putPendingPost');
    store.batch(() => {
      store.setValue('marker', 'kept');
      void outbox.post(to, md('one'), { durable: true });
    });
    assert.equal(store.getValue('marker'), 'kept');
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['one']);
  });

  it('still sends an item when the batch of its caller cannot be written', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig();
    const to = thread();
    let delivery: Promise<Delivery> | undefined;
    store.failNext('batch');
    assert.throws(() =>
      store.batch(() => {
        delivery = outbox.post(to, md('one'), { durable: true });
      }),
    );
    assert.deepEqual(store.listPendingPosts(), [], 'the batch took the item back');
    await clock.advanceAndSettle(10_000);

    assert.equal((await delivery)?.ok, true);
    assert.deepEqual(shown(chat, to), ['one']);
    assert.deepEqual(store.writes, []);
    assert.deepEqual(errors(logger), [], 'the outbox saw no failure');
  });

  it('logs a removal that fails and tries it again with the next one', async () => {
    const { clock, outbox, store, thread, logger } = rig();
    const to = thread();
    store.failNext('removePendingPost');
    assert.equal((await outbox.post(to, md('one'), { durable: true })).ok, true);
    assert.deepEqual(
      store.listPendingPosts().map((post) => post.id),
      ['post-1'],
      'the item was sent and is still stored',
    );
    assert.equal(errors(logger).length, 1);

    const second = outbox.post(to, md('two'), { durable: true });
    await clock.advanceAndSettle(10_000);
    assert.equal((await second).ok, true);
    assert.deepEqual(store.listPendingPosts(), [], 'both are removed now');
  });

  it('sends everything and throws nothing with a store that fails every call', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const logger = recordingLogger();
    const refuse = (): never => {
      throw new Error('the disk is gone');
    };
    const store: Store = {
      batch: refuse,
      claim: refuse,
      getSession: refuse,
      findSessionByThread: refuse,
      listSessions: refuse,
      putSession: refuse,
      removeSession: refuse,
      getApproval: refuse,
      listApprovals: refuse,
      putApproval: refuse,
      removeApproval: refuse,
      getChoice: refuse,
      findChoiceByThread: refuse,
      listChoices: refuse,
      putChoice: refuse,
      removeChoice: refuse,
      listPendingPosts: refuse,
      putPendingPost: refuse,
      removePendingPost: refuse,
      getValue: refuse,
      setValue: refuse,
    };
    const outbox = createOutbox({ chat, store, clock, ids: new CounterIds(), logger });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };

    outbox.recover();
    const results = [
      outbox.post(to, md('one'), { durable: true }),
      outbox.upload(to, file('two.md'), { durable: true }),
      outbox.activity('session-1', to, card('working')),
    ];
    await clock.advanceAndSettle(10_000);
    const ended = outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(10_000);
    await ended;
    await Promise.all(results);

    assert.deepEqual(shown(chat, to), ['one', 'finished']);
    assert.equal(chat.uploads().length, 1);
    assert.equal(errors(logger).length, 1, 'one outage, one line');
    assertLogsQuoteNothing(logger, ['the disk is gone']);
    chat.assertClean();
  });
});

// ============================================================================= recover

describe('outbox recover', SUITE, () => {
  /** A store as a previous run left it: two threads, a replacement, a file and a message with an alternative. */
  async function leftBehind(r: Rig): Promise<{ first: ThreadRef; second: ThreadRef; old: MessageRef }> {
    const first = r.thread();
    const second = r.thread(OTHER_CHANNEL);
    // A message the bridge posted in the earlier run, which a stored item replaces.
    const old = await r.chat.post(first, cardMessage('working'));
    const left: PendingPost[] = [
      { id: 'post-90', to: first, item: md('first one'), createdAt: 1 },
      { id: 'post-91', to: second, item: md('second one'), createdAt: 2 },
      { id: 'post-92', to: first, item: cardMessage('finished'), replaces: old, createdAt: 3 },
      {
        id: 'post-93',
        to: first,
        item: { kind: 'file', file: file('answer.md') },
        alternatives: [md('the summary')],
        createdAt: 4,
      },
      {
        id: 'post-94',
        to: first,
        item: md('first two'),
        alternatives: [md('first two, plainer')],
        sessionId: 'session-1',
        createdAt: 5,
      },
      { id: 'post-95', to: second, item: md('second two'), createdAt: 6 },
    ];
    for (const post of left) r.store.putPendingPost(post);
    return { first, second, old };
  }

  it('sends what a previous run left in the store, in the order the store lists it and before anything new', async () => {
    const r = rig();
    const { first, second, old } = await leftBehind(r);
    r.outbox.recover();
    void r.outbox.post(first, md('first new'));
    void r.outbox.post(second, md('second new'));
    await r.clock.advanceAndSettle(20_000);

    assert.deepEqual(
      timeline(r.chat)
        .slice(1)
        .filter((entry) => !entry.includes('second')),
      [
        '0 post first one',
        // An item that names a message it replaces is an edit of that message.
        '1000 update finished',
        '2000 upload answer.md',
        '3000 post first two',
        '4000 post first new',
      ],
    );
    assert.deepEqual(shown(r.chat, first), ['finished', 'first one', 'first two', 'first new']);
    assert.deepEqual(r.chat.content(old), cardMessage('finished'));
    assert.deepEqual(shown(r.chat, second), ['second one', 'second two', 'second new']);
    assert.deepEqual(r.store.listPendingPosts(), [], 'what was sent is removed');
    r.chat.assertClean();
  });

  it('tries the alternatives that were stored with an item', async () => {
    const r = rig();
    const { first } = await leftBehind(r);
    r.chat.failNext('upload', failure('rejected'));
    r.chat.failNext('post', failure('unavailable'));
    r.outbox.recover();
    await r.clock.advanceAndSettle(4999);
    r.chat.failNext('post', failure('rejected'));
    await r.clock.advanceAndSettle(20_000);

    assert.deepEqual(shown(r.chat, first), ['finished', 'first one', 'the summary', 'first two, plainer']);
    assert.deepEqual(r.chat.uploads(), []);
    assert.deepEqual(r.store.listPendingPosts(), []);
  });

  it('tries the alternatives that were stored with a replacement as edits of the same message', async () => {
    const r = rig();
    const to = r.thread();
    const old = await r.chat.post(to, cardMessage('working'));
    r.store.putPendingPost({
      id: 'post-90',
      to,
      item: cardMessage('finished'),
      replaces: old,
      alternatives: [cardMessage('finished, plainer')],
      createdAt: 1,
    });
    r.chat.failNext('update', failure('rejected'));
    r.outbox.recover();
    await r.clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(r.chat, 'update'), [
      '0 update finished !rejected',
      '1000 update finished, plainer',
    ]);
    assert.deepEqual(shown(r.chat, to), ['finished, plainer'], 'one message, replaced where it is');
    assert.deepEqual(r.store.listPendingPosts(), []);
  });

  it('repeats a stored replacement like a post for as long as nothing gets through, beyond updateAttempts', async () => {
    const r = rig();
    const to = r.thread();
    const old = await r.chat.post(to, cardMessage('working'));
    r.store.putPendingPost({ id: 'post-90', to, item: cardMessage('finished'), replaces: old, createdAt: 1 });
    for (let failures = 0; failures < 7; failures += 1) r.chat.failNext('update', failure('unavailable'));
    r.outbox.recover();
    await r.clock.advanceAndSettle(90_999);
    assert.equal(r.store.listPendingPosts().length, 1, 'it stays in the store while it is repeated');

    await r.clock.advanceAndSettle(1);
    assert.deepEqual(r.chat.calls('update').map(at), [0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000]);
    assert.deepEqual(r.chat.content(old), cardMessage('finished'));
    assert.deepEqual(r.store.listPendingPosts(), []);
  });

  it('removes a recovered item that is given up like any other', async () => {
    const r = rig();
    const { first, old } = await leftBehind(r);
    r.chat.deleteMessage(old);
    r.chat.deleteMessage({ channel: first.channel, ts: first.threadTs });
    r.outbox.recover();
    await r.clock.advanceAndSettle(20_000);
    assert.deepEqual(shown(r.chat, first), []);
    assert.deepEqual(r.store.listPendingPosts(), []);
  });

  it('does nothing when it is called again', async () => {
    const r = rig();
    const { first } = await leftBehind(r);
    r.outbox.recover();
    r.outbox.recover();
    await r.clock.advanceAndSettle(20_000);
    r.outbox.recover();
    await r.clock.advanceAndSettle(20_000);
    assert.deepEqual(shown(r.chat, first), ['finished', 'first one', 'first two']);
  });

  it('does not send again what was sent but could not be removed from the store', async () => {
    const r = rig();
    const to = r.thread();
    r.store.putPendingPost({ id: 'post-90', to, item: md('left behind'), createdAt: 1 });
    r.store.failNext('removePendingPost');
    r.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.equal(r.store.listPendingPosts().length, 1, 'it was sent and is still stored');

    r.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(r.chat, to), ['left behind']);
  });

  it('takes an outage for over when the store can be read again', async () => {
    const { outbox, store, thread, logger } = rig();
    store.failNext('listPendingPosts');
    outbox.recover();
    outbox.recover();
    store.failNext('putPendingPost');
    void outbox.post(thread(), md('one'), { durable: true });
    assert.equal(errors(logger).length, 2);
  });

  it('does not queue again what this run was handed before it was called', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 500;
    const to = thread();
    void outbox.post(to, md('one'), { durable: true });
    void outbox.post(to, md('two'), { durable: true });
    outbox.recover();
    await clock.advanceAndSettle(20_000);
    assert.deepEqual(shown(chat, to), ['one', 'two']);
  });

  it('logs a store that cannot be read, throws nothing, and can be called again', async () => {
    const r = rig();
    const { first } = await leftBehind(r);
    r.store.failNext('listPendingPosts');
    r.outbox.recover();
    await r.clock.advanceAndSettle(20_000);
    assert.deepEqual(shown(r.chat, first), ['working']);
    assert.equal(errors(r.logger).length, 1);

    r.outbox.recover();
    await r.clock.advanceAndSettle(20_000);
    assert.deepEqual(shown(r.chat, first), ['finished', 'first one', 'first two']);
  });
});

// ============================================================================= durable replacements

describe('outbox durable replacements', SUITE, () => {
  it('stores a durable replacement inside the call that hands it in, as an edit of its message, until it was applied', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    assert.deepEqual(store.listPendingPosts(), [
      { id: 'post-1', to, item: cardMessage('interrupted'), replaces: ref, createdAt: clock.now() },
    ]);
    await clock.advanceAndSettle(999);
    assert.equal(applied.done, false, 'it waits for the next slot of its conversation');
    assert.equal(store.listPendingPosts().length, 1, 'and is in the store meanwhile');

    await clock.advanceAndSettle(1);
    assert.deepEqual(applied, { done: true, value: true });
    assert.deepEqual(store.listPendingPosts(), [], 'it is removed when it was applied');
    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat), ['0 post working', '1000 update interrupted'], 'it is applied once');
    assert.deepEqual(only(chat.calls('update')).ref, ref);
    assert.deepEqual(chat.content(ref), cardMessage('interrupted'));
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['putPendingPost'], ['removePendingPost']],
      'it is stored once, removed once and never stored again',
    );
    assert.equal(clock.pending(), 0);
    chat.assertClean();
  });

  it('stores a durable replacement with the place of its message and the place it is queued under, and nothing else of what it was handed', async () => {
    const { outbox, store, thread, logger } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    // A caller may hand in richer objects than a place; the store takes nothing it does not know.
    const richerRef = { ...ref, threadTs: to.threadTs, permalink: 'https://chat.invalid/archives/1' };
    const richerThread = { ...to, ts: ref.ts };
    void outbox.update(richerRef, cardMessage('interrupted'), richerThread, { durable: true });
    void outbox.update(richerRef, cardMessage('interrupted again'), undefined, { durable: true });
    assert.deepEqual(pending(store), [
      { id: 'post-1', to, item: cardMessage('interrupted'), replaces: ref },
      // Without a thread it waits at the top level of the conversation of its message.
      { id: 'post-2', to: { channel: CHANNEL }, item: cardMessage('interrupted again'), replaces: ref },
    ]);
    assert.deepEqual(errors(logger), []);
  });

  it('writes a durable replacement with the batch of its caller when there is one', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    store.batch(() => {
      store.setValue('marker', 'in the batch');
      void outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
      assert.equal(store.listPendingPosts().length, 1, 'the item is in the store before the call returns');
      assert.deepEqual(store.writes, [], 'and it is written when the batch is');
    });
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['setValue', 'putPendingPost']],
    );

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(chat.content(ref), cardMessage('interrupted'));
    assert.deepEqual(store.listPendingPosts(), []);
    assert.deepEqual(
      store.writes.map((write) => write.changes.map((change) => change.op)),
      [['setValue', 'putPendingPost'], ['removePendingPost']],
      'the removal is a write of its own',
    );
  });

  it('still applies a durable replacement when the batch of its caller cannot be written', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    let applied: Promise<boolean> | undefined;
    store.failNext('batch');
    assert.throws(() =>
      store.batch(() => {
        applied = outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
      }),
    );
    assert.deepEqual(store.listPendingPosts(), [], 'the batch took the item back');
    await clock.advanceAndSettle(10_000);

    assert.equal(await applied, true);
    assert.deepEqual(chat.content(ref), cardMessage('interrupted'));
    assert.deepEqual(store.writes, []);
    assert.deepEqual(errors(logger), [], 'the outbox saw no failure');
  });

  it('still applies a durable replacement the store refused to take, and repeats it beyond updateAttempts all the same', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig({ updateAttempts: 2 });
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    store.failNext('putPendingPost');
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('update', failure('unavailable'));
    const applied = outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    assert.deepEqual(store.listPendingPosts(), []);
    await clock.advanceAndSettle(60_000);

    assert.equal(await applied, true);
    assert.deepEqual(chat.calls('update').map(at), [1000, 2000, 4000, 8000]);
    assert.deepEqual(chat.content(ref), cardMessage('interrupted'));
    assert.match(only(errors(logger)).message, /store failed/);
    assert.deepEqual(store.writes, []);
  });

  it('does not give a durable replacement up after updateAttempts failures of any kind, and holds back what is behind it meanwhile', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    const kinds = [
      failure('rate_limited', 0),
      failure('unavailable'),
      failure('unauthorized'),
      failure('rate_limited'),
      failure('unavailable'),
    ];
    for (const error of kinds) chat.failNext('update', error);
    const applied = outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    const behind = outbox.post(to, md('behind'));
    await clock.advanceAndSettle(400_000);

    assert.deepEqual(timeline(chat).slice(1), [
      '1000 update interrupted !rate_limited',
      '2000 update interrupted !unavailable',
      '3000 update interrupted !unauthorized',
      '303000 update interrupted !rate_limited',
      '305000 update interrupted !unavailable',
      '309000 update interrupted',
      '310000 post behind',
    ]);
    assert.equal(await applied, true);
    assert.equal((await behind).ok, true);
    assert.deepEqual(shown(chat, to), ['interrupted', 'behind']);
    assert.equal(clock.pending(), 0);
  });

  for (const code of ['rejected', 'gone'] as const) {
    it(`${code}: gives a durable replacement up at once, tells its caller that it was not applied and takes it out of the store`, async () => {
      const { clock, chat, outbox, store, thread, logger } = rig();
      const to = thread();
      const ref = await refOf(outbox.post(to, cardMessage('working')));
      // A message that was deleted is gone for every request that names it.
      if (code === 'gone') chat.deleteMessage(ref);
      else chat.failNext('update', failure(code));
      const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
      const behind = outbox.post(to, md('behind'));
      assert.equal(store.listPendingPosts().length, 1);
      await clock.advanceAndSettle(1000);
      assert.deepEqual(applied, { done: true, value: false });
      assert.deepEqual(store.listPendingPosts(), []);

      await clock.advanceAndSettle(3_600_000);
      assert.deepEqual(timeline(chat).slice(1), [`1000 update interrupted !${code}`, '2000 post behind']);
      assert.deepEqual(chat.content(ref), cardMessage('working'));
      assert.equal((await behind).ok, true, 'the thread goes on');
      const givenUp = logger.lines.filter((entry) => entry.message === 'outbox: an item was given up');
      assert.deepEqual(
        givenUp.map((entry) => [entry.level, entry.fields]),
        [['warn', { item: 'update', code, failures: 1, channel: to.channel, thread: to.threadTs }]],
      );
      assert.equal(clock.pending(), 0, 'nothing waits to be sent again');
    });
  }

  it('rate_limited: waits as the service asked and sends the same durable replacement, which is in the store meanwhile', async () => {
    // With one attempt, a replacement that is not durable ends at its first failure.
    const { clock, chat, outbox, store, thread } = rig({ updateAttempts: 1 });
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    chat.failNext('update', failure('rate_limited', 7000));
    chat.failNext('update', failure('rate_limited'));
    const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    await clock.advanceAndSettle(8999);
    assert.deepEqual(timeline(chat, 'update'), [
      '1000 update interrupted !rate_limited',
      '8000 update interrupted !rate_limited',
    ]);
    assert.equal(applied.done, false);
    assert.equal(store.listPendingPosts().length, 1);

    await clock.advanceAndSettle(1);
    assert.deepEqual(timeline(chat, 'update').slice(2), ['9000 update interrupted']);
    assert.deepEqual(applied, { done: true, value: true });
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('unavailable: repeats a durable replacement like a post for as long as nothing gets through, beyond updateAttempts', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    for (let failures = 0; failures < 7; failures += 1) chat.failNext('update', failure('unavailable'));
    const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    await clock.advanceAndSettle(91_999);
    assert.equal(applied.done, false);
    assert.equal(store.listPendingPosts().length, 1, 'it stays in the store while it is repeated');

    await clock.advanceAndSettle(1);
    assert.deepEqual(chat.calls('update').map(at), [1000, 2000, 4000, 8000, 16_000, 32_000, 62_000, 92_000]);
    assert.deepEqual(applied, { done: true, value: true });
    assert.deepEqual(chat.content(ref), cardMessage('interrupted'));
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('unavailable while other requests get through: gives a durable replacement up as a post is given up, whatever updateAttempts says', async () => {
    const { clock, chat, outbox, store, thread } = rig({ updateAttempts: 2 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('update', failure('unavailable'));
    const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    const behind = outbox.post(to, md('behind'));
    await clock.advanceAndSettle(1000);
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(0, 4));
    assert.equal(chat.calls('update').length, 5);
    assert.equal(applied.done, false, 'far beyond updateAttempts, and not given up');
    assert.equal(store.listPendingPosts().length, 1);

    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING.slice(4));
    assert.equal(chat.calls('update').length, 6);
    assert.deepEqual(applied, { done: true, value: false }, 'the fifth failure that counts ends it');
    assert.deepEqual(chat.content(ref), cardMessage('working'));
    assert.deepEqual(store.listPendingPosts(), []);
    await clock.advanceAndSettle(10_000);
    assert.equal((await behind).ok, true, 'the thread is not held up for ever');
  });

  it('unauthorized: tries a durable replacement again every unauthorizedRetryMs, beyond updateAttempts, and logs it once as an error', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig({ updateAttempts: 2 });
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('update', failure('unauthorized'));
    const applied = watch(outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    await clock.advanceAndSettle(900_999);
    assert.equal(applied.done, false);
    assert.equal(store.listPendingPosts().length, 1);

    await clock.advanceAndSettle(1);
    assert.deepEqual(chat.calls('update').map(at), [1000, 301_000, 601_000, 901_000]);
    assert.deepEqual(applied, { done: true, value: true });
    assert.deepEqual(store.listPendingPosts(), []);
    assert.equal(errors(logger).length, 1, 'three failures, one line');
    assert.match(only(errors(logger)).message, /does not accept this app/);
  });

  it('applies two durable replacements of one message in the order they were handed in: the later one wins, and both leave the store', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await refOf(outbox.post(to, cardMessage('working')));
    const first = outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    const second = outbox.update(ref, cardMessage('interrupted, and told so'), to, { durable: true });
    assert.deepEqual(pending(store), [
      { id: 'post-1', to, item: cardMessage('interrupted'), replaces: ref },
      { id: 'post-2', to, item: cardMessage('interrupted, and told so'), replaces: ref },
    ]);
    await clock.advanceAndSettle(1000);
    assert.deepEqual(
      pending(store).map((post) => post.id),
      ['post-2'],
      'the first one was applied and has left the store',
    );

    await clock.advanceAndSettle(10_000);
    assert.deepEqual([await first, await second], [true, true]);
    assert.deepEqual(chat.message(ref).versions.map(textOf), [
      'working',
      'interrupted',
      'interrupted, and told so',
    ]);
    assert.deepEqual(store.listPendingPosts(), []);
    chat.assertClean();
  });

  it('applies a durable replacement that a previous run left before the one this run hands in for the same message: the later one wins, and both leave the store', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, cardMessage('working')));
    r.chat.failNext('update', failure('unavailable'));
    void r.outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    await r.clock.advanceAndSettle(1000);
    r.outbox.stop();

    // Whoever handed the first one in cannot know of it in the next run, and hands in another.
    const next = r.restarted();
    next.outbox.recover();
    const again = next.outbox.update(ref, cardMessage('interrupted, and told so'), to, { durable: true });
    assert.deepEqual(
      pending(next.store).map((post) => [post.id, post.replaces]),
      [
        ['post-1', ref],
        ['post-2', ref],
      ],
    );
    await r.clock.advanceAndSettle(10_000);

    assert.equal(await again, true);
    assert.deepEqual(r.chat.message(ref).versions.map(textOf), [
      'working',
      'interrupted',
      'interrupted, and told so',
    ]);
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });

  it('does not queue a durable replacement again when recover is called after it was handed in', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    chat.latencyMs = 500;
    const to = thread();
    const posting = outbox.post(to, cardMessage('working'));
    await clock.advanceAndSettle(500);
    const ref = await refOf(posting);
    const applied = outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    // Once while the replacement waits for its slot, and once while it is in flight.
    outbox.recover();
    await clock.advanceAndSettle(700);
    assert.deepEqual(timeline(chat, 'update'), ['1000 update interrupted']);
    assert.equal(store.listPendingPosts().length, 1, 'the store holds it until the answer has arrived');
    outbox.recover();
    await clock.advanceAndSettle(20_000);

    assert.equal(await applied, true);
    assert.equal(chat.updateCount(ref), 1, 'it is applied once');
    assert.deepEqual(store.listPendingPosts(), []);
    chat.assertClean();
  });

  it('stop before it left: tells its caller that it was not applied and leaves it in the store, and the next run applies it once, in its place among the durable items of its thread', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, cardMessage('working')));
    // The post in front is held back, so that nothing behind it leaves before the stop.
    r.chat.failNext('post', failure('rate_limited', 60_000));
    void r.outbox.post(to, md('before'), { durable: true });
    const applied = watch(r.outbox.update(ref, cardMessage('interrupted'), to, { durable: true }));
    void r.outbox.post(to, md('after'), { durable: true });
    await r.clock.advanceAndSettle(1000);
    r.outbox.stop();
    await settle();
    assert.deepEqual(applied, { done: true, value: false });
    assert.deepEqual(pending(r.store), [
      { id: 'post-1', to, item: md('before') },
      { id: 'post-2', to, item: cardMessage('interrupted'), replaces: ref },
      { id: 'post-3', to, item: md('after') },
    ]);
    await r.clock.advanceAndSettle(60_000);
    assert.deepEqual(r.chat.content(ref), cardMessage('working'), 'nothing is sent after the stop');

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(r.chat).slice(2), [
      '61000 post before',
      '62000 update interrupted',
      '63000 post after',
    ]);
    assert.equal(r.chat.updateCount(ref), 1, 'it is applied once');
    assert.deepEqual(shown(r.chat, to), ['interrupted', 'before', 'after']);
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });

  it('keeps the order of the durable replacements and the durable posts of one thread across a restart', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, cardMessage('working')));
    r.chat.failNext('update', failure('rate_limited', 60_000));
    void r.outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    void r.outbox.post(to, md('the notice'), { durable: true });
    void r.outbox.update(ref, cardMessage('interrupted, and told so'), to, { durable: true });
    void r.outbox.post(to, md('the answer'), { durable: true });
    await r.clock.advanceAndSettle(1000);

    // The process dies here: the next one finds what was written and knows nothing else.
    const next = r.restarted();
    r.outbox.stop();
    await r.clock.advanceAndSettle(1000);
    // The first of them fails once more in the new run, and nothing that was behind it overtakes it.
    r.chat.failNext('update', failure('rate_limited', 5000));
    next.outbox.recover();
    await r.clock.advanceAndSettle(60_000);

    assert.deepEqual(timeline(r.chat).slice(2), [
      '2000 update interrupted !rate_limited',
      '7000 update interrupted',
      '8000 post the notice',
      '9000 update interrupted, and told so',
      '10000 post the answer',
    ]);
    assert.deepEqual(shown(r.chat, to), ['interrupted, and told so', 'the notice', 'the answer']);
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });

  it('stop while it is in flight: tells its caller that it was not applied and leaves it in the store, whatever the answer says, and the next run applies it again', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, cardMessage('working')));
    await r.clock.advanceAndSettle(1000);
    r.chat.latencyMs = 500;
    const applied = r.outbox.update(ref, cardMessage('interrupted'), to, { durable: true });
    await r.clock.advanceAndSettle(100);
    r.outbox.stop();
    assert.equal(await applied, false);
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(r.chat.content(ref), cardMessage('interrupted'), 'the service had the request');
    assert.equal(r.store.listPendingPosts().length, 1, 'and the bridge could not know');

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.equal(r.chat.updateCount(ref), 2, 'delivery is at least once');
    assert.deepEqual(shown(r.chat, to), ['interrupted'], 'one message, which shows the replacement');
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });

  it('after the stop: stores a durable replacement, tells its caller that it was not applied and sends nothing, and the next run applies it', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await refOf(r.outbox.post(to, cardMessage('working')));
    r.outbox.stop();
    assert.equal(await r.outbox.update(ref, cardMessage('interrupted'), to, { durable: true }), false);
    assert.equal(await r.outbox.update(ref, cardMessage('redrawn'), to), false);
    assert.deepEqual(
      pending(r.store),
      [{ id: 'post-1', to, item: cardMessage('interrupted'), replaces: ref }],
      'what is durable waits in the store for the next run',
    );
    await r.clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(r.chat), ['0 post working']);

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(r.chat, to), ['interrupted']);
    assert.deepEqual(next.store.listPendingPosts(), []);
  });
});

// ============================================================================= the activity lane

describe('outbox activity message', SUITE, () => {
  it('posts the first card through the reliable lane of its thread: in order, and at the pace of its conversation', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('received'));
    const place = outbox.activity('session-1', to, card('working'));
    void outbox.post(to, md('behind'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post received', '1000 post working', '2000 post behind']);
    assert.deepEqual(await place, chat.thread(to)[1]?.ref);
    chat.assertClean();
  });

  it('gives every call of one key the same answer', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const first = outbox.activity('session-1', to, card('step 1'));
    const second = outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(10_000);
    const third = outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(10_000);

    const ref = only(chat.thread(to)).ref;
    assert.deepEqual([await first, await second, await third], [ref, ref, ref]);
    assert.deepEqual(shown(chat, to), ['step 3'], 'one message, edited in place');
  });

  it('keeps one message per key', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const first = outbox.activity('session-1', to, card('first working'));
    const second = outbox.activity('session-2', to, card('second working'));
    await clock.advanceAndSettle(10_000);
    void outbox.activity('session-2', to, card('second step 2'));
    await clock.advanceAndSettle(10_000);
    assert.notDeepEqual(await first, await second);
    assert.deepEqual(shown(chat, to), ['first working', 'second step 2']);
  });

  it('edits the message where it is, whatever place a later call names', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const elsewhere = thread(OTHER_CHANNEL);
    const ref = await outbox.activity('session-1', to, card('step 1'));
    const again = outbox.activity('session-1', elsewhere, card('step 2'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await again, ref);
    assert.deepEqual(shown(chat, to), ['step 2']);
    assert.deepEqual(shown(chat, elsewhere), []);
  });

  it('posts only the latest card when the first post had to wait', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('received'));
    for (const step of [1, 2, 3]) void outbox.activity('session-1', to, card(`step ${step}`));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post received', '1000 post step 3']);
  });

  it('edits the message in place, at most once per activityIntervalMs, and never sends the states in between', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    // The first edit has no edit before it to keep a distance from.
    void outbox.activity('session-1', to, card('step 2'));
    for (const step of [3, 4, 5]) {
      await clock.advanceAndSettle(100);
      void outbox.activity('session-1', to, card(`step ${step}`));
    }
    await clock.advanceAndSettle(2699);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2']);

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2', '3000 update step 5']);
    assert.deepEqual(chat.message(ref).versions.map(textOf), ['step 1', 'step 2', 'step 5']);
    assert.equal(chat.thread(to).length, 1);
    chat.assertClean();
  });

  it('does not make an edit wait for the pace of the reliable lane, or the reliable lane for an edit', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    void outbox.post(to, md('a notice'));
    await clock.advanceAndSettle(1000);
    void outbox.activity('session-1', to, card('step 2'));
    void outbox.post(to, md('another'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 post step 1',
      '1000 post a notice',
      '1000 update step 2',
      '2000 post another',
    ]);
  });

  for (const messages of [1, 2, 3, 5]) {
    const apart = Math.max(3000, 2000 * messages);
    it(`keeps the edits of one message ${apart} ms apart while ${messages} activity message(s) are shown`, async () => {
      const { clock, chat, outbox, thread } = rig();
      const threads = Array.from({ length: messages }, () => thread());
      for (const [index, to] of threads.entries())
        void outbox.activity(`session-${index}`, to, card(`${index} step 1`));
      // The first posts leave a second apart, at the pace of their conversation.
      const posted = (messages - 1) * 1000;
      await clock.advanceAndSettle(posted);
      const to = threads[0] as ThreadRef;
      void outbox.activity('session-0', to, card('0 step 2'));
      await clock.advanceAndSettle(500);
      void outbox.activity('session-0', to, card('0 step 3'));
      await clock.advanceAndSettle(apart - 501);
      assert.deepEqual(timeline(chat, 'update'), [`${posted} update 0 step 2`]);
      await clock.advanceAndSettle(1);
      assert.deepEqual(timeline(chat, 'update'), [
        `${posted} update 0 step 2`,
        `${posted + apart} update 0 step 3`,
      ]);
    });
  }

  it('counts only the messages that are still being shown', async () => {
    const { clock, chat, outbox, thread } = rig();
    const one = thread();
    const two = thread();
    await outbox.activity('session-1', one, card('one step 1'));
    void outbox.activity('session-2', two, card('two step 1'));
    await clock.advanceAndSettle(1000);
    void outbox.endActivity('session-2', card('two finished'));
    await clock.advanceAndSettle(1000);
    void outbox.activity('session-1', one, card('one step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', one, card('one step 3'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'update'), [
      '2000 update two finished',
      '2000 update one step 2',
      '5000 update one step 3',
    ]);
  });

  it('does not count an activity that shows no message: its first post was given up, or still waits', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const heldBack = thread(OTHER_CHANNEL);
    await outbox.activity('session-1', to, card('one step 1'));
    chat.failNext('post', failure('rejected'));
    assert.equal(await outbox.activity('session-2', thread(DM), card('two step 1')), undefined);
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(heldBack, md('held back'));
    void outbox.activity('session-3', heldBack, card('three step 1'));

    void outbox.activity('session-1', to, card('one step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('one step 3'));
    await clock.advanceAndSettle(10_000);
    // One message is being shown, so its edits are activityIntervalMs apart and no further.
    assert.deepEqual(timeline(chat, 'update'), ['0 update one step 2', '3000 update one step 3']);
  });

  it('never starts more than activityPerMinute edits in a minute, all messages together', async () => {
    const { clock, chat, outbox, thread } = rig();
    const threads = Array.from({ length: 8 }, () => thread());
    for (const [index, to] of threads.entries())
      void outbox.activity(`session-${index}`, to, card(`${index} step 0`));
    await clock.advanceAndSettle(8000);
    // Every message gets a new state each second for three minutes.
    for (let step = 1; step <= 180; step += 1) {
      for (const [index, to] of threads.entries()) {
        void outbox.activity(`session-${index}`, to, card(`${index} step ${step}`));
      }
      await clock.advanceAndSettle(1000);
    }
    assert.equal(chat.peakPerMinute('update'), 30, 'the edits use the minute and never go beyond it');
    for (const to of threads) {
      const starts = chat
        .calls('update')
        .filter((call) => call.ref.ts === only(chat.thread(to)).ref.ts)
        .map(at);
      assert.ok(starts.length >= 5, 'every message is edited');
      for (const [index, start] of starts.entries()) {
        if (index > 0)
          assert.ok(start - (starts[index - 1] as number) >= 16_000, 'eight messages: 16 s apart');
      }
    }
    chat.assertClean();
  });

  it('keeps to the number of edits per minute it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({
      activityIntervalMs: 100,
      activityPerSessionMs: 0,
      activityPerMinute: 5,
    });
    const to = thread();
    await outbox.activity('session-1', to, card('step 0'));
    // A new state every 100 ms for a little more than two minutes.
    for (let step = 1; step <= 1250; step += 1) {
      void outbox.activity('session-1', to, card(`step ${step}`));
      await clock.advanceAndSettle(100);
    }
    assert.equal(chat.peakPerMinute('update'), 5);
    assert.deepEqual(chat.calls('update').map(at).slice(0, 7), [0, 100, 200, 300, 400, 60_000, 60_100]);
  });

  /** What a failed edit leads to, code by code: the right-hand column of the table. */
  const EDITS: readonly {
    code: ChatErrorCode;
    effect: 'edits again' | 'skips this state' | 'stops editing';
  }[] = [
    { code: 'rate_limited', effect: 'edits again' },
    { code: 'unavailable', effect: 'edits again' },
    { code: 'unauthorized', effect: 'edits again' },
    { code: 'rejected', effect: 'skips this state' },
    { code: 'gone', effect: 'stops editing' },
  ];
  assert.deepEqual(EDITS.map((row) => row.code).sort(), [...CODES].sort(), 'every code has a row');

  for (const row of EDITS) {
    const again = row.effect === 'edits again';
    const goesOn = row.effect !== 'stops editing';

    it(`${row.code}: an edit that fails ${again ? 'is sent again when the pace allows, when no newer state was handed in' : 'is not sent again'}`, async () => {
      const { clock, chat, outbox, thread } = rig();
      const to = thread();
      const ref = await outbox.activity('session-1', to, card('step 1'));
      assert.ok(ref !== undefined);
      chat.failNext('update', failure(row.code));
      const answer = outbox.activity('session-1', to, card('step 2'));
      await clock.advanceAndSettle(2999);
      assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${row.code}`]);
      assert.deepEqual(chat.content(ref), cardMessage('step 1'));

      // No further state is handed in, however long the message is left alone.
      await clock.advanceAndSettle(3_600_000);
      if (again) {
        assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${row.code}`, '3000 update step 2']);
        assert.deepEqual(chat.content(ref), cardMessage('step 2'), 'the message shows the latest state');
      } else {
        assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${row.code}`]);
        assert.deepEqual(chat.content(ref), cardMessage('step 1'));
      }
      assert.deepEqual(await answer, ref, 'the answer stays the same');
      assert.equal(clock.pending(), 0);
    });

    for (const moment of ['while the edit was in flight', 'after the edit had failed'] as const) {
      it(`${row.code}: an edit that fails is followed by ${goesOn ? 'an edit with the newer state, and its own state is never sent again' : 'no edit'}, when a newer state was handed in ${moment}`, async () => {
        const { clock, chat, outbox, thread } = rig();
        const to = thread();
        const ref = await outbox.activity('session-1', to, card('step 1'));
        assert.ok(ref !== undefined);
        // The answer to an edit takes half a second.
        chat.latencyMs = 500;
        chat.failNext('update', failure(row.code));
        void outbox.activity('session-1', to, card('step 2'));
        await clock.advanceAndSettle(moment === 'while the edit was in flight' ? 100 : 1000);
        const answer = outbox.activity('session-1', to, card('step 3'));
        await clock.advanceAndSettle(3_600_000);

        if (goesOn) {
          assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${row.code}`, '3000 update step 3']);
          assert.deepEqual(chat.content(ref), cardMessage('step 3'));
        } else {
          assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${row.code}`]);
          assert.deepEqual(chat.content(ref), cardMessage('step 1'));
        }
        assert.deepEqual(await answer, ref, 'the answer stays the same');
        assert.equal(clock.pending(), 0);
      });
    }
  }

  for (const code of ['unavailable', 'rate_limited', 'unauthorized'] as const) {
    it(`shows that a turn waits for the owner although that state was handed in while every call failed as ${code}, once the service works again`, async () => {
      const clock = new ManualClock();
      const chat = newChat(clock);
      const service = serviceInFrontOf(chat);
      const outbox = createOutbox({
        chat: service.port,
        store: new MemoryStore(clock),
        clock,
        ids: new CounterIds(),
        logger: recordingLogger(),
        options: { unauthorizedRetryMs: 5000 },
      });
      const root = chat.userMessage({ channel: CHANNEL });
      const to = { channel: CHANNEL, threadTs: root.ts };
      const ref = await outbox.activity('session-1', to, card('working'));
      assert.ok(ref !== undefined);

      // The service goes down, and the agent asks for the owner: the turn waits, and says so with
      // a new state and with the card of the request. A turn that waits hands in no further state.
      service.down = code;
      void outbox.activity('session-1', to, card('waiting for the owner'));
      const request = watch(outbox.post(to, cardMessage('the request')));
      await clock.advanceAndSettle(10_000);
      assert.deepEqual(shown(chat, to), ['working']);
      assert.equal(request.done, false);
      assert.equal(
        service.refused.filter((method) => method === 'update').length,
        4,
        'the edit was tried at 0, 3, 6 and 9 seconds',
      );

      service.down = undefined;
      await clock.advanceAndSettle(10_000);
      assert.equal(request.value?.ok, true);
      assert.deepEqual(shown(chat, to), ['waiting for the owner', 'the request']);
      assert.deepEqual(timeline(chat, 'update'), ['12000 update waiting for the owner']);
      assert.equal(clock.pending(), 0);
      chat.assertClean();
    });
  }

  it('shows that a turn waits for the owner although the chat service had rejected an earlier state of the message', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-1', to, card('a step the service does not take'));
    await clock.advanceAndSettle(600_000);
    assert.deepEqual(timeline(chat, 'update'), ['0 update a step the service does not take !rejected']);

    // Ten minutes later the agent asks for the owner, and the turn hands in no further state.
    void outbox.activity('session-1', to, card('waiting for the owner'));
    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat, 'update'), [
      '0 update a step the service does not take !rejected',
      '600000 update waiting for the owner',
    ]);
    assert.deepEqual(chat.message(ref).versions.map(textOf), ['working', 'waiting for the owner']);
    assert.equal(clock.pending(), 0);
    chat.assertClean();
  });

  it('sends the state that follows a rejected one when the pace allows: no request is repeated, so nothing else is waited for', async () => {
    const { clock, chat, outbox, thread } = rig({
      activityIntervalMs: 100,
      activityPerSessionMs: 0,
      retryMinMs: 400,
    });
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(50);
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'update'), ['0 update step 2 !rejected', '100 update step 3']);
    assert.equal(clock.pending(), 0);
  });

  it('logs a state the chat service rejected once for a message until an edit of it gets through, and quotes nothing', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    const other = thread();
    void outbox.activity('session-1', to, card('step 1'));
    void outbox.activity('session-2', other, card('other step 1'));
    await clock.advanceAndSettle(10_000);
    const refusals = (): LogLine[] =>
      logger.lines.filter((entry) => entry.message === 'outbox: a state of an activity message was rejected');
    for (const step of [2, 3, 4]) {
      chat.failNext('update', failure('rejected'));
      void outbox.activity('session-1', to, card(`step ${step}`));
      await clock.advanceAndSettle(10_000);
    }
    assert.deepEqual(
      refusals().map((entry) => [entry.level, entry.fields]),
      [['warn', { code: 'rejected' }]],
      'three states rejected one after the other, one line',
    );

    // An edit of another message that gets through is no edit of this one.
    void outbox.activity('session-2', other, card('other step 2'));
    await clock.advanceAndSettle(10_000);
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-1', to, card('step 5'));
    await clock.advanceAndSettle(10_000);
    assert.equal(refusals().length, 1, 'no edit of the message got through meanwhile');
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-2', other, card('other step 3'));
    await clock.advanceAndSettle(10_000);
    assert.equal(refusals().length, 2, 'each message has a line of its own');

    void outbox.activity('session-1', to, card('step 6'));
    await clock.advanceAndSettle(10_000);
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-1', to, card('step 7'));
    await clock.advanceAndSettle(10_000);
    assert.equal(refusals().length, 3, 'an edit of the message got through in between');
    assert.deepEqual(shown(chat, to), ['step 6']);
    assertLogsQuoteNothing(logger, ['step', 'injected']);
  });

  it('logs once that a message is not edited any more when an edit finds it gone, and quotes nothing', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('gone'));
    for (const step of [2, 3, 4]) {
      void outbox.activity('session-1', to, card(`step ${step}`));
      await clock.advanceAndSettle(10_000);
    }
    assert.deepEqual(
      logger.lines.map((entry) => [entry.level, entry.message, entry.fields]),
      [['warn', 'outbox: an activity message is not edited any more', { code: 'gone' }]],
    );
    assertLogsQuoteNothing(logger, ['step', 'injected']);
  });

  it('repeats a state that failed at the pace of edits for as long as its edits fail, and shows it once one gets through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    // The chat service takes no edit for ten minutes, and the turn hands in no further state.
    for (let failures = 0; failures < 200; failures += 1) chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('waiting for the owner'));
    await clock.advanceAndSettle(599_999);
    assert.equal(chat.calls('update').length, 200);
    assert.deepEqual(chat.content(ref), cardMessage('working'));

    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(
      chat.calls('update').map(at),
      Array.from({ length: 201 }, (_, index) => index * 3000),
      'one edit every activityIntervalMs, and none after the one that got through',
    );
    assert.equal(chat.peakPerMinute('update'), 20);
    assert.deepEqual(chat.message(ref).versions.map(textOf), ['working', 'waiting for the owner']);
    assert.equal(clock.pending(), 0);
    chat.assertClean();
  });

  it('never starts more than activityPerMinute edits in a minute while the edits of every message fail, and leaves no message out', async () => {
    const { clock, chat, outbox, thread } = rig({ activityPerSessionMs: 0 });
    const threads = Array.from({ length: 4 }, () => thread());
    for (const [index, to] of threads.entries())
      void outbox.activity(`session-${index}`, to, card(`${index} working`));
    await clock.advanceAndSettle(3000);
    // Four messages whose edits are three seconds apart would make eighty edits in a minute.
    for (let failures = 0; failures < 150; failures += 1) chat.failNext('update', failure('unavailable'));
    for (const [index, to] of threads.entries())
      void outbox.activity(`session-${index}`, to, card(`${index} waiting`));
    await clock.advanceAndSettle(900_000);

    assert.equal(chat.peakPerMinute('update'), 30, 'the edits use the minute and never go beyond it');
    for (const [index, to] of threads.entries()) {
      const message = only(chat.thread(to));
      const starts = chat
        .calls('update')
        .filter((call) => call.ref.ts === message.ref.ts)
        .map(at);
      assert.ok(starts.length >= 30, `message ${index} was edited ${starts.length} times in five minutes`);
      for (const [edit, start] of starts.entries()) {
        if (edit > 0)
          assert.ok(start - (starts[edit - 1] as number) >= 3000, 'at the distance of its message');
      }
      assert.equal(textOf(message.content), `${index} waiting`);
    }
    assert.equal(clock.pending(), 0);
    chat.assertClean();
  });

  for (const newer of [false, true]) {
    it(`waits out the delay a rate limit names before the next edit of the message, ${newer ? 'also when a newer state was handed in meanwhile' : 'which carries the same state'}`, async () => {
      const { clock, chat, outbox, thread } = rig();
      const to = thread();
      await outbox.activity('session-1', to, card('step 1'));
      chat.failNext('update', failure('rate_limited', 20_000));
      void outbox.activity('session-1', to, card('step 2'));
      await clock.advanceAndSettle(5000);
      if (newer) void outbox.activity('session-1', to, card('step 3'));
      await clock.advanceAndSettle(14_999);
      assert.deepEqual(timeline(chat, 'update'), ['0 update step 2 !rate_limited']);

      await clock.advanceAndSettle(3_600_000);
      assert.deepEqual(timeline(chat, 'update'), [
        '0 update step 2 !rate_limited',
        `20000 update step ${newer ? 3 : 2}`,
      ]);
      assert.equal(clock.pending(), 0);
    });
  }

  it('waits for the rate limit of an edit no less than retryMinMs and no more than retryMaxWaitMs', async () => {
    const { clock, chat, outbox, thread } = rig({
      activityIntervalMs: 100,
      activityPerSessionMs: 0,
      retryMinMs: 400,
      retryMaxWaitMs: 5000,
    });
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('rate_limited', 0));
    chat.failNext('update', failure('rate_limited', 3_600_000));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat, 'update'), [
      '0 update step 2 !rate_limited',
      '400 update step 2 !rate_limited',
      '5400 update step 2',
    ]);
  });

  it('edits again as after a failure that is unavailable when the failure is no ChatError or names a delay that is no usable time', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const starts: number[] = [];
    const rateLimited = (delay: number): Error =>
      Object.assign(new Error('slow down'), { code: 'rate_limited', retryAfterMs: delay });
    // An adapter must not report such a delay; the outbox still has to wait a time the clock takes.
    const thrown: unknown[] = [
      rateLimited(Number.NaN),
      rateLimited(-5),
      rateLimited(Number.POSITIVE_INFINITY),
      new TypeError('not a chat error'),
      'a string',
    ];
    const strange: ChatPort = {
      post: (to, message) => chat.post(to, message),
      update: (ref, message) => {
        starts.push(clock.now() - CLOCK_EPOCH_MS);
        if (thrown.length === 0) return chat.update(ref, message);
        const error = thrown.shift();
        // The last two are thrown by the call itself instead of rejecting its promise.
        if (thrown.length < 2) throw error;
        return Promise.reject(error);
      },
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const outbox = createOutbox({
      chat: strange,
      store: new MemoryStore(clock),
      clock,
      ids: new CounterIds(),
      logger: recordingLogger(),
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(60_000);

    assert.deepEqual(
      starts,
      [0, 3000, 6000, 9000, 12_000, 15_000],
      'five failures, each followed by an edit',
    );
    assert.deepEqual(chat.content(ref), cardMessage('step 2'));
    assert.equal(clock.pending(), 0);
  });

  it('takes a delay from a rate limit only: a delay that comes with any other failure of an edit is not waited out', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const starts: number[] = [];
    // An adapter names a delay with a rate limit and with nothing else; the outbox does not count on that.
    const delayed = (code: string | undefined): Error =>
      Object.assign(new Error('with a delay'), { code, retryAfterMs: 20_000 });
    const thrown: unknown[] = [delayed('unavailable'), delayed('unauthorized'), delayed(undefined)];
    const strange: ChatPort = {
      post: (to, message) => chat.post(to, message),
      update: (ref, message) => {
        starts.push(clock.now() - CLOCK_EPOCH_MS);
        return thrown.length === 0 ? chat.update(ref, message) : Promise.reject(thrown.shift());
      },
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const outbox = createOutbox({
      chat: strange,
      store: new MemoryStore(clock),
      clock,
      ids: new CounterIds(),
      logger: recordingLogger(),
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(60_000);

    assert.deepEqual(starts, [0, 3000, 6000, 9000], 'three failures, each followed by an edit at the pace');
    assert.deepEqual(chat.content(ref), cardMessage('step 2'));
    assert.equal(clock.pending(), 0);
  });

  it('does not edit a message again sooner than retryMinMs after an edit of it failed in a way that is repeated, however close two edits may be', async () => {
    const { clock, chat, outbox, thread } = rig({
      activityIntervalMs: 100,
      activityPerSessionMs: 0,
      retryMinMs: 400,
    });
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    for (const code of ['unavailable', 'rate_limited', 'unauthorized'] as const)
      chat.failNext('update', failure(code));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    // A newer state does not go sooner either.
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'update'), [
      '0 update step 2 !unavailable',
      '400 update step 3 !rate_limited',
      '800 update step 3 !unauthorized',
      '1200 update step 3',
    ]);
  });

  it('counts retryMinMs from the failure of an edit, and the distance between two edits from its start', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    // The answer takes five seconds, as when a request runs into its timeout.
    chat.latencyMs = 5000;
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat, 'update'), ['0 update step 2 !unavailable', '6000 update step 2']);
  });

  it('goes on repeating an edit that keeps failing while other requests get through: such a failure counts against no state', async () => {
    const { clock, chat, outbox, thread } = rig({ poisonAttempts: 2 });
    const to = thread();
    const receipt = chat.userMessage({ channel: CHANNEL });
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    for (let failures = 0; failures < 10; failures += 1) chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await whileOthersGetThrough(
      { clock, outbox },
      receipt,
      Array.from({ length: 10 }, () => 3000),
    );
    assert.equal(chat.calls('react').length, 10);
    assert.deepEqual(
      chat.calls('update').map(at),
      [0, 3000, 6000, 9000, 12_000, 15_000, 18_000, 21_000, 24_000, 27_000, 30_000],
    );
    assert.deepEqual(chat.content(ref), cardMessage('step 2'));
  });

  for (const code of ['rejected', 'gone'] as const) {
    it(`resolves with nothing when the first post is given up as ${code}, for every later call too`, async () => {
      const { clock, chat, outbox, thread } = rig();
      const to = thread();
      chat.failNext('post', failure(code));
      const first = outbox.activity('session-1', to, card('step 1'));
      await clock.advanceAndSettle(10_000);
      const later = outbox.activity('session-1', to, card('step 2'));
      await clock.advanceAndSettle(10_000);

      assert.equal(await first, undefined);
      assert.equal(await later, undefined);
      assert.deepEqual(timeline(chat), [`0 post step 1 !${code}`], 'nothing more is sent for this key');
    });
  }

  it('does not say why its first post was given up: the next post into the thread tells that the thread is gone', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.deleteMessage({ channel: to.channel, ts: to.threadTs });
    assert.equal(await outbox.activity('session-1', to, card('step 1')), undefined);
    const next = outbox.post(to, md('a notice'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(await next, { ok: false, reason: 'gone' });
  });

  it('resolves with nothing when the first post keeps failing while other requests get through', async () => {
    const { clock, chat, outbox, thread } = rig();
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (let failures = 0; failures < 6; failures += 1) chat.failNext('post', failure('unavailable'));
    const place = watch(outbox.activity('session-1', thread(), card('step 1')));
    await whileOthersGetThrough({ clock, outbox }, receipt, DOUBLING);
    assert.deepEqual(place, { done: true, value: undefined });
    assert.equal(chat.calls('post').length, 6);
  });

  it('resolves with nothing when the chat port does not say where the first post is, and never edits', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const store = new MemoryStore(clock);
    // A chat port that answers a post with something that is no place.
    const placeless: ChatPort = {
      post: async (to, message) => {
        await chat.post(to, message);
        return { ok: true } as unknown as MessageRef;
      },
      update: (ref, message) => chat.update(ref, message),
      react: (ref, emoji) => chat.react(ref, emoji),
      upload: (to, shared) => chat.upload(to, shared),
    };
    const outbox = createOutbox({
      chat: placeless,
      store,
      clock,
      ids: new CounterIds(),
      logger: recordingLogger(),
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };

    assert.deepEqual(await outbox.post(to, md('one')), { ok: true }, 'posted, and nobody knows where');
    const place = watch(outbox.activity('session-1', to, card('step 1')));
    await clock.advanceAndSettle(1000);
    assert.deepEqual(place, { done: true, value: undefined });
    const later = watch(outbox.activity('session-1', to, card('step 2')));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(later, { done: true, value: undefined });
    assert.equal(ended.done, true);
    assert.deepEqual(
      timeline(chat),
      ['0 post one', '1000 post step 1'],
      'a message without a place is left as it is',
    );
    assert.deepEqual(store.writes, []);
    assert.equal(clock.pending(), 0);
  });

  it('repeats a first post that failed, with the card that is the latest by then', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('unavailable'));
    const place = outbox.activity('session-1', to, card('step 1'));
    await settle();
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post step 1 !unavailable', '1000 post step 2']);
    assert.deepEqual(await place, only(chat.thread(to)).ref);
  });

  it('applies a card that arrives while the first post is in flight once the post has come back', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 500;
    const to = thread();
    void outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('step 2'));
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '500 update step 3']);
    chat.assertClean();
  });

  it('does not start an edit while another edit of the message is in flight', async () => {
    const { clock, chat, outbox, thread } = rig();
    // An answer takes longer than the time between two edits.
    chat.latencyMs = 5000;
    const to = thread();
    void outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(5000);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(30_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '5000 update step 2', '10000 update step 3']);
    chat.assertClean();
  });

  it('does not start an edit while a replacement of the same message is in flight, and the other way round', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 700;
    const to = thread();
    const place = outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(700);
    const ref = await place;
    assert.ok(ref !== undefined);
    // A replacement from the reliable lane is in flight from 1000 to 1700.
    void outbox.update(ref, cardMessage('replaced'), to);
    await clock.advanceAndSettle(400);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(900);
    // The edit is in flight from 1700 to 2400; the next replacement has its slot at 2000.
    void outbox.update(ref, cardMessage('replaced again'), to);
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), [
      '0 post step 1',
      '1000 update replaced',
      '1700 update step 2',
      '2400 update replaced again',
    ]);
    chat.assertClean();
  });
});

describe('outbox endActivity', SUITE, () => {
  it('first post done: applies the last state as an edit, which is durable until it was sent', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    assert.deepEqual(pending(store), [{ id: 'post-1', to, item: cardMessage('finished'), replaces: ref }]);
    await clock.advanceAndSettle(999);
    assert.equal(ended.done, false);

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post working', '1000 update finished']);
    assert.deepEqual(shown(chat, to), ['finished']);
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
    chat.assertClean();
  });

  it('first post still waiting: the last state takes its place, in one message that is never edited', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    void outbox.post(to, md('received'));
    const place = outbox.activity('session-1', to, card('working'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    assert.deepEqual(
      pending(store),
      [{ id: 'post-1', to, item: cardMessage('finished') }],
      'durable from the call on',
    );

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post received', '1000 post finished']);
    assert.deepEqual(shown(chat, to), ['received', 'finished']);
    assert.deepEqual(await place, chat.thread(to)[1]?.ref);
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
    chat.assertClean();
  });

  it('first post waiting to be repeated: the post that gets through carries the last state', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('unavailable'));
    void outbox.activity('session-1', to, card('working'));
    await settle();
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    assert.equal(store.listPendingPosts().length, 1);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post working !unavailable', '1000 post finished']);
    assert.deepEqual(shown(chat, to), ['finished']);
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('first post in flight: the last state is applied as an edit once the post has come back', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    const place = outbox.activity('session-1', to, card('working'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    assert.deepEqual(
      pending(store),
      [{ id: 'post-1', to, item: cardMessage('finished') }],
      'durable from the call on',
    );

    await clock.advanceAndSettle(300);
    const ref = await place;
    assert.ok(ref !== undefined);
    assert.deepEqual(
      pending(store),
      [{ id: 'post-1', to, item: cardMessage('finished'), replaces: ref }],
      'now that the message exists, a restart would edit it instead of posting a second one',
    );
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post working', '1000 update finished']);
    assert.deepEqual(shown(chat, to), ['finished'], 'one message');
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
    chat.assertClean();
  });

  it('first post in flight and then repeated: one message, and no edit on top of it', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('unavailable'));
    void outbox.activity('session-1', to, card('working'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post working !unavailable', '1000 post finished']);
    assert.deepEqual(shown(chat, to), ['finished']);
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('queues the last state behind what its thread already holds, like any item', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('working'));
    void outbox.post(to, md('handed in before'));
    void outbox.post(to, md('also before'));
    void outbox.endActivity('session-1', card('finished'));
    void outbox.post(to, md('handed in after'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 post working',
      '1000 post handed in before',
      '2000 post also before',
      '3000 update finished',
      '4000 post handed in after',
    ]);
  });

  it('queues the last state behind what its thread already holds also while the first post is in flight', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    void outbox.activity('session-1', to, card('working'));
    void outbox.post(to, md('handed in before'));
    void outbox.post(to, md('also before'));
    void outbox.endActivity('session-1', card('finished'));
    void outbox.post(to, md('handed in after'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), [
      '0 post working',
      '1000 post handed in before',
      '2000 post also before',
      '3000 update finished',
      '4000 post handed in after',
    ]);
    chat.assertClean();
  });

  it('first post in flight and then repeated: the last state leaves the store when the post that carries it is through', async () => {
    const r = rig();
    const to = r.thread();
    r.chat.failNext('post', failure('unavailable'));
    const place = r.outbox.activity('session-1', to, card('working'));
    void r.outbox.post(to, md('stands in between'), { durable: true });
    const ended = watch(r.outbox.endActivity('session-1', card('finished')));
    assert.deepEqual(
      pending(r.store).map((post) => post.item),
      [md('stands in between'), cardMessage('finished')],
      'durable from the call on',
    );
    await r.clock.advanceAndSettle(1000);
    const ref = await place;
    assert.ok(ref !== undefined);
    assert.deepEqual(timeline(r.chat), ['0 post working !unavailable', '1000 post finished']);
    assert.equal(ended.done, true);
    // The last state was sent, although the item that would have applied it still waits behind the post.
    assert.deepEqual(
      pending(r.store).map((post) => post.item),
      [md('stands in between')],
    );

    // The process dies here: the next run has nothing left to do for the activity message.
    const next = r.restarted();
    r.outbox.stop();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(r.chat, to), ['finished', 'stands in between'], 'one activity message');
    assert.equal(r.chat.updateCount(ref), 0, 'which is left as it is');
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });

  /** The ways a first post ends without a message that could show the last state. */
  const NO_MESSAGE = ['rejected', 'gone', 'answered without a place'] as const;

  for (const how of NO_MESSAGE) {
    it(`first post in flight and then ${how}: the last state leaves the store at once, whatever waits in front of it`, async () => {
      const clock = new ManualClock();
      const chat = newChat(clock);
      const store = new MemoryStore(clock);
      const port: ChatPort = {
        post: async (to, message) => {
          const ref = await chat.post(to, message);
          return how === 'answered without a place' ? (undefined as unknown as MessageRef) : ref;
        },
        update: (ref, message) => chat.update(ref, message),
        react: (ref, emoji) => chat.react(ref, emoji),
        upload: (to, shared) => chat.upload(to, shared),
      };
      const outbox = createOutbox({
        chat: port,
        store,
        clock,
        ids: new CounterIds(),
        logger: recordingLogger(),
      });
      const root = chat.userMessage({ channel: CHANNEL });
      const to = { channel: CHANNEL, threadTs: root.ts };
      chat.latencyMs = 300;
      if (how !== 'answered without a place') chat.failNext('post', failure(how));
      const place = outbox.activity('session-1', to, card('working'));
      chat.failNext('post', failure('rate_limited', 60_000));
      void outbox.post(to, md('stands in between'));
      const ended = watch(outbox.endActivity('session-1', card('finished')));
      assert.equal(store.listPendingPosts().length, 1, 'durable from the call on');

      // The post that stands in between is held back for a minute, and the last state behind it.
      await clock.advanceAndSettle(2000);
      assert.equal(await place, undefined);
      assert.equal(ended.done, true);
      assert.deepEqual(store.listPendingPosts(), [], 'there is no message to show the last state in');

      await clock.advanceAndSettle(120_000);
      assert.deepEqual(timeline(chat).slice(1), [
        '1000 post stands in between !rate_limited',
        '61300 post stands in between',
      ]);
      assert.equal(clock.pending(), 0);
    });
  }

  it('forgets the key at the call: the next activity of that key starts a new message behind the last state', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const old = await outbox.activity('session-1', to, card('turn 1'));
    void outbox.endActivity('session-1', card('turn 1 finished'));
    const next = outbox.activity('session-1', to, card('turn 2'));
    await clock.advanceAndSettle(10_000);
    void outbox.activity('session-1', to, card('turn 2, step 2'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), [
      '0 post turn 1',
      '1000 update turn 1 finished',
      '2000 post turn 2',
      '10000 update turn 2, step 2',
    ]);
    assert.deepEqual(shown(chat, to), ['turn 1 finished', 'turn 2, step 2']);
    assert.notDeepEqual(await next, old);
    chat.assertClean();
  });

  it('starts the new message behind the last state also while the old first post is still waiting', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('received'));
    const old = outbox.activity('session-1', to, card('turn 1'));
    void outbox.endActivity('session-1', card('turn 1 finished'));
    const next = outbox.activity('session-1', to, card('turn 2'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(timeline(chat), ['0 post received', '1000 post turn 1 finished', '2000 post turn 2']);
    assert.deepEqual([await old, await next], [chat.thread(to)[1]?.ref, chat.thread(to)[2]?.ref]);
  });

  it('starts the new message behind the last state also while the old first post is in flight', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    void outbox.activity('session-1', to, card('turn 1'));
    void outbox.endActivity('session-1', card('turn 1 finished'));
    void outbox.activity('session-1', to, card('turn 2'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post turn 1', '1000 update turn 1 finished', '2000 post turn 2']);
    assert.deepEqual(shown(chat, to), ['turn 1 finished', 'turn 2']);
    chat.assertClean();
  });

  it('does nothing for a key without activity', async () => {
    const { clock, chat, outbox, store } = rig();
    await outbox.endActivity('nobody', card('finished'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(chat.calls(), []);
    assert.deepEqual(store.writes, []);
  });

  it('does nothing for a key that was ended before', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('working'));
    void outbox.endActivity('session-1', card('finished'));
    await outbox.endActivity('session-1', card('finished twice'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['finished']);
  });

  it('sends nothing when the first post was given up: there is no message to show the last state', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('rejected'));
    assert.equal(await outbox.activity('session-1', to, card('working')), undefined);
    await outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post working !rejected']);
    assert.deepEqual(store.writes, []);
  });

  it('sends nothing when the first post is given up after the call, and takes the last state out of the store', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    chat.failNext('post', failure('gone'));
    const place = outbox.activity('session-1', to, card('working'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    assert.equal(store.listPendingPosts().length, 1);
    await clock.advanceAndSettle(10_000);

    assert.equal(await place, undefined);
    assert.equal(ended.done, true);
    assert.deepEqual(timeline(chat), ['0 post working !gone']);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('sends no edit of the activity lane after the call', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    // This state waits for its pace and is overtaken by the last one.
    void outbox.activity('session-1', to, card('step 3'));
    void outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2', '1000 update finished']);
    assert.equal(clock.pending(), 0);
  });

  it('sends no edit of the activity lane after the call, also when one had failed and waited to be sent again', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(500);
    void outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), [
      '0 post step 1',
      '0 update step 2 !unavailable',
      '1000 update finished',
    ]);
    assert.equal(clock.pending(), 0);
  });

  it('sends no edit of the activity lane after the call, also when the edit that was in flight then fails', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 700;
    const to = thread();
    void outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(700);
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    void outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(600);
    // The edit came back at 1400 and failed. The last state left at once, and its answer is all that is awaited.
    assert.deepEqual(timeline(chat), [
      '0 post step 1',
      '700 update step 2 !unavailable',
      '1400 update finished',
    ]);
    assert.equal(clock.pending(), 1, 'no edit waits to be sent again');

    await clock.advanceAndSettle(60_000);
    assert.equal(chat.calls().length, 3);
    assert.deepEqual(shown(chat, to), ['finished']);
    chat.assertClean();
  });

  it('waits for an edit that is in flight before it applies the last state', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 700;
    const to = thread();
    void outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(700);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(500);
    // The slot of the conversation came at 1000, but the edit is in flight until 1400.
    assert.deepEqual(timeline(chat), ['0 post step 1', '700 update step 2']);
    const idle = watch(outbox.idle());
    await settle();
    assert.equal(idle.done, false, 'the last state goes as soon as the edit is back: the lane is not idle');

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '700 update step 2', '1400 update finished']);
    assert.deepEqual(shown(chat, to), ['finished']);
    assert.equal(ended.done, true);
    assert.equal(idle.done, true);
    chat.assertClean();
  });

  for (const code of ['gone', 'rejected'] as const) {
    it(`applies the last state also to a message ${code === 'gone' ? 'that is not edited any more' : 'whose latest state was rejected'}`, async () => {
      const { clock, chat, outbox, thread } = rig();
      const to = thread();
      await outbox.activity('session-1', to, card('step 1'));
      chat.failNext('update', failure(code));
      void outbox.activity('session-1', to, card('step 2'));
      await clock.advanceAndSettle(5000);
      void outbox.endActivity('session-1', card('finished'));
      await clock.advanceAndSettle(10_000);
      assert.deepEqual(timeline(chat, 'update'), [`0 update step 2 !${code}`, '5000 update finished']);
      assert.deepEqual(shown(chat, to), ['finished']);
    });
  }

  it('repeats the last state like a post for as long as nothing gets through, beyond updateAttempts', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('working'));
    for (let failures = 0; failures < 7; failures += 1) chat.failNext('update', failure('unavailable'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(91_999);
    assert.equal(ended.done, false);
    assert.equal(store.listPendingPosts().length, 1, 'it stays in the store while it is repeated');

    await clock.advanceAndSettle(1);
    assert.deepEqual(chat.calls('update').map(at), [1000, 2000, 4000, 8000, 16_000, 32_000, 62_000, 92_000]);
    assert.deepEqual(shown(chat, to), ['finished']);
    assert.equal(ended.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('resolves when the outbox is stopped before the last state got through, and leaves the last state in the store', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    chat.failNext('update', failure('unavailable'));
    const ended = watch(outbox.endActivity('session-1', card('finished')));
    await clock.advanceAndSettle(1000);
    assert.equal(ended.done, false, 'the last state waits to be repeated');

    outbox.stop();
    await settle();
    assert.equal(ended.done, true);
    assert.deepEqual(pending(store), [{ id: 'post-1', to, item: cardMessage('finished'), replaces: ref }]);
  });

  it('is applied by the next run when this one stops before it got through', async () => {
    const r = rig();
    const to = r.thread();
    const ref = await r.outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    r.chat.failNext('update', failure('unavailable'));
    void r.outbox.endActivity('session-1', card('finished'));
    await r.clock.advanceAndSettle(1000);
    r.outbox.stop();
    assert.deepEqual(r.chat.content(ref), cardMessage('working'));

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(r.chat.content(ref), cardMessage('finished'));
    assert.deepEqual(shown(r.chat, to), ['finished'], 'still one message');
    assert.deepEqual(next.store.listPendingPosts(), []);
    r.chat.assertClean();
  });
});

// ============================================================================= reactions

describe('outbox reactions', SUITE, () => {
  it('adds a reaction at once, outside both lanes', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(to, md('held back'));
    void outbox.post(to, md('behind'));
    outbox.react(message, 'eyes');
    assert.deepEqual(timeline(chat), ['0 post held back !rate_limited', '0 react eyes']);
    await clock.advanceAndSettle(500);
    assert.deepEqual(chat.reactions(message), ['eyes']);
  });

  it('does not take a slot of the conversation', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    outbox.react(message, 'eyes');
    void outbox.post(to, md('one'));
    outbox.react(message, 'thumbsup');
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 react eyes', '0 post one', '0 react thumbsup']);
  });

  /** Which answers lead to another attempt. */
  const REACTIONS: readonly { code: ChatErrorCode; again: boolean }[] = [
    { code: 'rate_limited', again: true },
    { code: 'unavailable', again: true },
    { code: 'rejected', again: false },
    { code: 'gone', again: false },
    { code: 'unauthorized', again: false },
  ];
  assert.deepEqual(REACTIONS.map((row) => row.code).sort(), [...CODES].sort(), 'every code has a row');

  for (const row of REACTIONS) {
    it(`${row.code}: a reaction is ${row.again ? 'tried again' : 'not tried again, and the failure is logged'}`, async () => {
      const { clock, chat, outbox, thread, logger } = rig();
      const to = thread();
      const message = { channel: to.channel, ts: to.threadTs };
      chat.failNext('react', failure(row.code));
      outbox.react(message, 'eyes');
      await clock.advanceAndSettle(60_000);

      if (row.again) {
        assert.deepEqual(timeline(chat), [`0 react eyes !${row.code}`, '1000 react eyes']);
        assert.deepEqual(chat.reactions(message), ['eyes']);
        assert.deepEqual(logger.lines, []);
      } else {
        assert.deepEqual(timeline(chat), [`0 react eyes !${row.code}`]);
        assert.deepEqual(chat.reactions(message), []);
        const warning = only(logger.lines.filter((entry) => entry.level === 'warn'));
        assert.match(warning.message, /reaction could not be added/);
        assert.equal(warning.fields.code, row.code);
      }
      assert.equal(clock.pending(), 0);
    });
  }

  it('makes at most reactAttempts attempts and then logs the failure', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('react', failure('unavailable'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(2999);
    assert.equal(logger.lines.length, 0, 'nothing is logged while it is still tried');

    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), [
      '0 react eyes !unavailable',
      '1000 react eyes !unavailable',
      '3000 react eyes !unavailable',
    ]);
    const warning = only(logger.lines);
    assert.equal(warning.level, 'warn');
    assert.deepEqual(warning.fields, { code: 'unavailable', attempts: 3 });
    assert.deepEqual(chat.reactions(message), []);
  });

  it('counts with the number of attempts it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ reactAttempts: 5, retryMinMs: 100 });
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    for (let failures = 0; failures < 4; failures += 1) chat.failNext('react', failure('unavailable'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(chat.calls('react').map(at), [0, 100, 300, 700, 1500]);
    assert.deepEqual(chat.reactions(message), ['eyes']);
  });

  it('waits out a rate limit that fits into reactWithinMs', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    chat.failNext('react', failure('rate_limited', 8000));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 react eyes !rate_limited', '8000 react eyes']);
  });

  it('starts no attempt later than reactWithinMs after the call', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    chat.failNext('react', failure('rate_limited', 8001));
    outbox.react(message, 'eyes');
    await settle();
    assert.equal(
      only(logger.lines).level,
      'warn',
      'the failure is logged at once: no attempt would be in time',
    );
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 react eyes !rate_limited']);
    assert.equal(clock.pending(), 0);
  });

  for (const timers of ['fire', 'hold'] as const) {
    it(`makes no attempt that the machine slept past reactWithinMs for, with timers that ${timers} during sleep`, async () => {
      const { clock, chat, outbox, thread, logger } = rig();
      const to = thread();
      chat.failNext('react', failure('unavailable'));
      outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
      await settle();
      // The second attempt was due after a second. The machine sleeps through that and through the rest of the time.
      clock.sleep(60_000, timers);
      await clock.advanceAndSettle(10_000);

      assert.deepEqual(timeline(chat), ['0 react eyes !unavailable']);
      assert.deepEqual(only(logger.lines).fields, { code: 'unavailable', attempts: 1 });
      assert.equal(clock.pending(), 0);
    });
  }

  it('gives up when the next delay would lead beyond reactWithinMs', async () => {
    const { clock, chat, outbox, thread, logger } = rig({ retryMinMs: 3000 });
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('react', failure('unavailable'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(60_000);
    // The third attempt would start after 3 and 6 more seconds, which is later than 8.
    assert.deepEqual(timeline(chat), ['0 react eyes !unavailable', '3000 react eyes !unavailable']);
    assert.deepEqual(only(logger.lines).fields, { code: 'unavailable', attempts: 2 });
    assert.equal(chat.pendingFailures(), 1);
  });

  it('does not let a rate limit that was waited out lengthen the delay after the next failure', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    chat.failNext('react', failure('rate_limited', 3000));
    chat.failNext('react', failure('unavailable'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(60_000);
    // The delay after the second failure is the first step of the doubling, not twice the three seconds.
    assert.deepEqual(timeline(chat), [
      '0 react eyes !rate_limited',
      '3000 react eyes !unavailable',
      '4000 react eyes',
    ]);
    assert.deepEqual(chat.reactions(message), ['eyes']);
  });

  it('logs what it was not told: neither the emoji nor the text of the error', async () => {
    const { clock, chat, outbox, thread, logger } = rig();
    const to = thread();
    chat.failNext('react', failure('rejected'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    await clock.advanceAndSettle(1000);
    assertLogsQuoteNothing(logger, ['eyes', 'injected']);
  });
});

// ============================================================================= idle, drained and stop

describe('outbox idle', SUITE, () => {
  it('resolves at once when nothing is queued', async () => {
    const { outbox } = rig();
    const idle = watch(outbox.idle());
    await settle();
    assert.equal(idle.done, true);
  });

  it('waits for the request in flight and resolves when what is left waits for the clock', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    const idle = watch(outbox.idle());
    await clock.advanceAndSettle(299);
    assert.equal(idle.done, false);

    await clock.advanceAndSettle(1);
    assert.equal(idle.done, true, 'the second post waits for its slot, which only the clock brings');
    assert.deepEqual(timeline(chat), ['0 post one']);

    await clock.advanceAndSettle(700);
    const again = watch(outbox.idle());
    await settle();
    assert.equal(again.done, false, 'the second post is in flight now');
    await clock.advanceAndSettle(300);
    assert.equal(again.done, true);
  });

  it('resolves while an item waits to be repeated', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.failNext('post', failure('unavailable'));
    const delivery = watch(outbox.post(thread(), md('one')));
    await outbox.idle();
    assert.equal(delivery.done, false);
    assert.deepEqual(timeline(chat), ['0 post one !unavailable']);
    assert.equal(clock.pending(), 1, 'the repetition waits for the clock');
  });

  it('resolves after the callers of what was sent were told', async () => {
    const { outbox, thread } = rig();
    const order: string[] = [];
    void outbox.post(thread(), md('one')).then(() => order.push('delivery'));
    void outbox.idle().then(() => order.push('idle'));
    await settle();
    assert.deepEqual(order, ['delivery', 'idle']);
  });

  it('does not wait for a reaction or for an edit of the activity lane', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.latencyMs = 5000;
    void outbox.activity('session-1', to, card('step 2'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    const idle = watch(outbox.idle());
    await settle();
    assert.equal(idle.done, true);
    await clock.advanceAndSettle(10_000);
  });

  it('waits for an item that waits for an edit of its message to come back, and no longer', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    chat.latencyMs = 700;
    void outbox.activity('session-1', to, card('step 2'));
    const replaced = watch(outbox.update(ref, cardMessage('replaced'), to));
    const idle = watch(outbox.idle());
    await clock.advanceAndSettle(699);
    assert.equal(idle.done, false, 'the replacement goes as soon as the edit is back');

    await clock.advanceAndSettle(1);
    assert.equal(
      idle.done,
      true,
      'the edit is back; the replacement waits for its slot, which the clock brings',
    );
    assert.equal(replaced.done, false);
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2', '1000 update replaced']);
    assert.equal(replaced.value, true);
  });
});

describe('outbox drained', SUITE, () => {
  it('resolves at once when nothing is queued', async () => {
    const { outbox } = rig();
    const drained = watch(outbox.drained());
    await settle();
    assert.equal(drained.done, true);
  });

  it('waits for an item that waits for the next slot of its conversation, which idle does not', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 300;
    const to = thread();
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    const idle = watch(outbox.idle());
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(300);
    assert.equal(idle.done, true, 'the second post waits for its slot, which only the clock brings');
    assert.equal(drained.done, false, 'and it is still to be sent');

    await clock.advanceAndSettle(999);
    assert.deepEqual(timeline(chat), ['0 post one', '1000 post two']);
    assert.equal(drained.done, false, 'the second post is in flight');
    await clock.advanceAndSettle(1);
    assert.equal(drained.done, true);
  });

  it('waits for an item that waits to be repeated, which idle does not', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.failNext('post', failure('unavailable'));
    chat.failNext('post', failure('rate_limited', 5000));
    const delivery = watch(outbox.post(thread(), md('one')));
    await outbox.idle();
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(5999);
    assert.deepEqual(timeline(chat), ['0 post one !unavailable', '1000 post one !rate_limited']);
    assert.equal(drained.done, false);

    await clock.advanceAndSettle(1);
    assert.equal(delivery.value?.ok, true);
    assert.equal(drained.done, true);
  });

  it('waits for an item that waits for an edit of its message to come back, and for its slot after that', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    chat.latencyMs = 700;
    void outbox.activity('session-1', to, card('step 2'));
    const replaced = watch(outbox.update(ref, cardMessage('replaced'), to));
    const idle = watch(outbox.idle());
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(700);
    assert.equal(idle.done, true, 'the edit is back; the replacement waits for its slot');
    assert.equal(drained.done, false);

    await clock.advanceAndSettle(999);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2', '1000 update replaced']);
    assert.equal(drained.done, false, 'the replacement is in flight');
    await clock.advanceAndSettle(1);
    assert.equal(replaced.value, true);
    assert.equal(drained.done, true);
  });

  it('resolves when what was left was given up', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('rejected'));
    chat.failNext('post', failure('gone'));
    const refused = outbox.post(to, md('refused'));
    const lost = outbox.post(to, md('lost'));
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(999);
    assert.equal(drained.done, false);

    await clock.advanceAndSettle(1);
    assert.deepEqual(await refused, { ok: false, reason: 'rejected' });
    assert.deepEqual(await lost, { ok: false, reason: 'gone' });
    assert.equal(drained.done, true);
  });

  it('waits also for what is handed in while it waits', async () => {
    const { clock, chat, outbox, thread } = rig();
    chat.latencyMs = 300;
    void outbox.post(thread(), md('one'));
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(200);
    void outbox.post(thread(OTHER_CHANNEL), md('two'));
    await clock.advanceAndSettle(299);
    assert.equal(drained.done, false, 'the first post is back, the second one is in flight');
    await clock.advanceAndSettle(1);
    assert.equal(drained.done, true);
  });

  it('resolves after the callers of what was sent were told', async () => {
    const { outbox, thread } = rig();
    const order: string[] = [];
    void outbox.post(thread(), md('one')).then(() => order.push('delivery'));
    void outbox.drained().then(() => order.push('drained'));
    await settle();
    assert.deepEqual(order, ['delivery', 'drained']);
  });

  it('does not wait for what a caller hands in on being told of the delivery that emptied the lane', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const next = outbox.post(to, md('one')).then(() => outbox.post(to, md('two')));
    const drained = watch(outbox.drained());
    await settle();
    assert.equal(drained.done, true, 'the lane was empty at the moment the first post was done with');
    assert.deepEqual(timeline(chat), ['0 post one']);

    await clock.advanceAndSettle(1000);
    assert.equal((await next).ok, true);
    assert.deepEqual(timeline(chat), ['0 post one', '1000 post two']);
  });

  it('does not wait for a reaction or for an edit of the activity lane', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.latencyMs = 5000;
    void outbox.activity('session-1', to, card('step 2'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    const drained = watch(outbox.drained());
    await settle();
    assert.equal(drained.done, true);
    await clock.advanceAndSettle(10_000);
  });

  it('does not wait for an edit of the activity lane that failed and is sent again, and neither does idle', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    for (let failures = 0; failures < 3; failures += 1) chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    const drained = watch(outbox.drained());
    const idle = watch(outbox.idle());
    await settle();
    assert.equal(drained.done, true);
    assert.equal(idle.done, true);
    assert.equal(clock.pending(), 1, 'the edit waits to be sent again');

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(chat, to), ['step 2']);
  });

  it('waits for the last state of an activity message that is applied as an edit', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    chat.failNext('update', failure('unavailable'));
    void outbox.endActivity('session-1', card('finished'));
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(1999);
    assert.deepEqual(timeline(chat, 'update'), ['1000 update finished !unavailable']);
    assert.equal(drained.done, false);
    assert.equal(store.listPendingPosts().length, 1);

    await clock.advanceAndSettle(1);
    assert.deepEqual(chat.content(ref), cardMessage('finished'));
    assert.equal(drained.done, true);
    assert.deepEqual(store.listPendingPosts(), []);
  });

  it('waits for the last state of an activity message that its first post carries', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    void outbox.post(to, md('received'));
    void outbox.activity('session-1', to, card('working'));
    void outbox.endActivity('session-1', card('finished'));
    const drained = watch(outbox.drained());
    await clock.advanceAndSettle(999);
    assert.equal(drained.done, false);

    await clock.advanceAndSettle(1);
    assert.deepEqual(shown(chat, to), ['received', 'finished']);
    assert.equal(drained.done, true);
  });

  it('lets a shutdown send the notices that wait for their slots, which a stop after idle leaves in the store', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    // Three sessions are stopped at shutdown and each says so in its thread: three notices into one conversation.
    for (const session of [1, 2, 3]) {
      void outbox.post(thread(), md(`stopped ${session}`), {
        durable: true,
        sessionId: `session-${session}`,
      });
    }
    const idle = watch(outbox.idle());
    const drained = watch(outbox.drained());
    await settle();
    assert.equal(idle.done, true, 'the first notice is out and the others wait for the clock');
    assert.equal(drained.done, false);
    assert.equal(store.listPendingPosts().length, 2, 'a stop here would leave two notices to the next start');

    await clock.advanceAndSettle(2000);
    assert.equal(drained.done, true);
    outbox.stop();
    assert.deepEqual(timeline(chat), ['0 post stopped 1', '1000 post stopped 2', '2000 post stopped 3']);
    assert.deepEqual(store.listPendingPosts(), [], 'nothing is left behind');
  });

  it('resolves every promise it returned when the outbox is stopped, and at once afterwards', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    chat.failNext('post', failure('unavailable'));
    void outbox.post(thread(OTHER_CHANNEL), md('to be repeated'), { durable: true });
    void outbox.post(to, md('sent'), { durable: true });
    void outbox.post(to, md('waiting for its slot'), { durable: true });
    await settle();
    chat.latencyMs = 500;
    void outbox.post(thread(DM), md('in flight'), { durable: true });
    const waiting = [watch(outbox.drained()), watch(outbox.drained())];
    await clock.advanceAndSettle(100);
    assert.deepEqual(
      waiting.map((seen) => seen.done),
      [false, false],
    );

    outbox.stop();
    await settle();
    assert.deepEqual(
      waiting.map((seen) => seen.done),
      [true, true],
    );
    const afterwards = watch(outbox.drained());
    await settle();
    assert.equal(afterwards.done, true);
    assert.deepEqual(
      store.listPendingPosts().map((post) => post.item),
      [md('to be repeated'), md('waiting for its slot'), md('in flight')],
      'what was not sent waits in the store for the next run',
    );
    await clock.advanceAndSettle(10_000);
    assert.equal(clock.pending(), 0);
  });
});

describe('outbox stop', SUITE, () => {
  it('sends nothing afterwards, resolves what is queued as stopped and leaves what is durable in the store', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const other = thread();
    const ref = await refOf(outbox.post(to, md('sent'), { durable: true }));
    const waiting = outbox.post(to, md('waiting'), { durable: true });
    const plain = outbox.post(to, md('not durable'));
    const shared = outbox.upload(other, file('notes.md'), { durable: true, fallback: [md('the summary')] });
    const replaced = outbox.update(ref, md('changed'), to);
    const place = outbox.activity('session-1', other, card('working'));
    const idle = outbox.idle();
    const drained = watch(outbox.drained());
    outbox.stop();

    assert.deepEqual(await waiting, { ok: false, reason: 'stopped' });
    assert.deepEqual(await plain, { ok: false, reason: 'stopped' });
    assert.deepEqual(await shared, { ok: false, reason: 'stopped' });
    assert.equal(await replaced, false);
    assert.equal(await place, undefined);
    await idle;
    assert.equal(drained.done, true, 'nothing is left to wait for');
    assert.equal(clock.pending(), 0, 'nothing waits for the clock any more');

    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat), ['0 post sent']);
    assert.deepEqual(
      pending(store).map((post) => [post.id, post.item.kind]),
      [
        ['post-2', 'markdown'],
        ['post-3', 'file'],
      ],
    );
  });

  it('resolves an item whose request is in flight as stopped and leaves it in the store, whatever the answer says', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    chat.latencyMs = 500;
    const to = thread();
    const flying = outbox.post(to, md('in flight'), { durable: true });
    await clock.advanceAndSettle(100);
    const idle = watch(outbox.idle());
    await settle();
    assert.equal(idle.done, false);
    outbox.stop();
    assert.deepEqual(await flying, { ok: false, reason: 'stopped' });
    await settle();
    assert.equal(idle.done, true, 'nothing can be sent any more');
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(shown(chat, to), ['in flight'], 'the service had the request');
    assert.equal(
      store.listPendingPosts().length,
      1,
      'the next run sends it again: delivery is at least once',
    );
    assert.deepEqual(timeline(chat), ['0 post in flight']);
  });

  it('cancels what waits for the clock: a repetition, a slot, an edit and a reaction', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const other = thread();
    await outbox.activity('session-1', other, card('step 1'));
    void outbox.activity('session-1', other, card('step 2'));
    await settle();
    // The third state waits three seconds for its pace.
    void outbox.activity('session-1', other, card('step 3'));
    chat.failNext('post', failure('unavailable'));
    void outbox.post(to, md('to be repeated'));
    void outbox.post(other, md('waiting for a slot'));
    // After a second the first post has failed and waits to be repeated; the second waits for its slot.
    await clock.advanceAndSettle(1000);
    chat.failNext('react', failure('unavailable'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    await settle();
    assert.deepEqual(timeline(chat).slice(2), [
      '1000 post to be repeated !unavailable',
      '1000 react eyes !unavailable',
    ]);
    assert.equal(clock.pending(), 4);

    outbox.stop();
    assert.equal(clock.pending(), 0);
    const calls = chat.calls().length;
    await clock.advanceAndSettle(3_600_000);
    assert.equal(chat.calls().length, calls);
  });

  it('sends no further edit when an edit of the activity lane comes back after the stop', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.latencyMs = 500;
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    // This state waits for the edit that is in flight.
    void outbox.activity('session-1', to, card('step 3'));
    outbox.stop();
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2']);
    assert.equal(clock.pending(), 0);
  });

  it('does not send an edit again that had failed before the stop and waited to be sent again', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    assert.equal(clock.pending(), 1, 'the edit waits to be sent again');

    outbox.stop();
    assert.equal(clock.pending(), 0);
    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2 !unavailable']);
  });

  it('does not send an edit again whose failure arrives after the stop', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    await outbox.activity('session-1', to, card('step 1'));
    chat.latencyMs = 500;
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    outbox.stop();
    await clock.advanceAndSettle(400);
    assert.equal(clock.pending(), 0, 'the failure has arrived, and nothing waits for the clock');

    await clock.advanceAndSettle(3_600_000);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2 !unavailable']);
  });

  it('does not try a reaction again whose answer arrives after the stop', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    chat.latencyMs = 500;
    chat.failNext('react', failure('unavailable'));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    await clock.advanceAndSettle(100);
    outbox.stop();
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 react eyes !unavailable']);
    assert.equal(clock.pending(), 0);
  });

  it('afterwards stores a durable item, tells its caller that it was stopped, and sends nothing', async () => {
    const { clock, chat, outbox, store, thread } = rig();
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    store.putPendingPost({ id: 'post-90', to, item: md('left by a previous run'), createdAt: 1 });
    outbox.stop();

    assert.deepEqual(await outbox.post(to, md('late'), { durable: true }), { ok: false, reason: 'stopped' });
    assert.deepEqual(await outbox.post(to, md('late and plain')), { ok: false, reason: 'stopped' });
    assert.deepEqual(await outbox.upload(to, file('late.md'), { durable: true }), {
      ok: false,
      reason: 'stopped',
    });
    assert.equal(await outbox.update(message, md('late')), false);
    assert.equal(await outbox.activity('session-1', to, card('late')), undefined);
    await outbox.endActivity('session-1', card('late'));
    outbox.react(message, 'eyes');
    outbox.recover();
    await outbox.idle();
    outbox.stop();
    await clock.advanceAndSettle(3_600_000);

    assert.deepEqual(chat.calls(), []);
    assert.deepEqual(
      pending(store).map((post) => [post.id, post.item.kind]),
      [
        ['post-90', 'markdown'],
        ['post-1', 'markdown'],
        ['post-2', 'file'],
      ],
      'what is durable waits in the store for the next run',
    );
    assert.equal(clock.pending(), 0);
  });

  it('lets idle resolve afterwards, also when a request an item waited for comes back late', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    chat.latencyMs = 700;
    void outbox.activity('session-1', to, card('step 2'));
    // The replacement waits for the edit, which is in flight until 700.
    const replaced = outbox.update(ref, cardMessage('replaced'), to);
    outbox.stop();
    assert.equal(await replaced, false);
    await clock.advanceAndSettle(10_000);

    const idle = watch(outbox.idle());
    await settle();
    assert.equal(idle.done, true);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2']);
  });

  it('afterwards gives a call for an activity it knows the answer it gave before, and sends nothing', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const other = thread();
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    const waiting = outbox.activity('session-2', other, card('never posted'));
    outbox.stop();

    assert.deepEqual(await outbox.activity('session-1', to, card('step 2')), ref);
    assert.equal(await waiting, undefined);
    assert.equal(await outbox.activity('session-2', other, card('step 2')), undefined);
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 post step 1']);
  });

  it('leaves the last state in the store when it stops while the first post is in flight', async () => {
    const r = rig();
    r.chat.latencyMs = 500;
    const to = r.thread();
    const place = r.outbox.activity('session-1', to, card('working'));
    const ended = r.outbox.endActivity('session-1', card('finished'));
    r.outbox.stop();
    assert.equal(await place, undefined);
    await ended;
    assert.deepEqual(pending(r.store), [{ id: 'post-1', to, item: cardMessage('finished') }]);

    await r.clock.advanceAndSettle(1000);
    assert.deepEqual(pending(r.store).length, 1, 'the answer that arrives after the stop changes nothing');
    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    // The service had the first post, and nobody learned where it is: the next run posts the last state.
    assert.deepEqual(shown(r.chat, to), ['working', 'finished']);
    assert.deepEqual(next.store.listPendingPosts(), []);
  });

  it('afterwards stores the last state of an activity message that exists, for the next run to apply', async () => {
    const r = rig();
    const to = r.thread();
    const other = r.thread();
    const ref = await r.outbox.activity('session-1', to, card('working'));
    assert.ok(ref !== undefined);
    void r.outbox.post(other, md('takes the slot'));
    const unposted = r.outbox.activity('session-2', other, card('never posted'));
    r.outbox.stop();
    assert.equal(await unposted, undefined);
    await r.outbox.endActivity('session-1', card('finished'));
    await r.outbox.endActivity('session-2', card('finished'));
    assert.deepEqual(pending(r.store), [{ id: 'post-1', to, item: cardMessage('finished'), replaces: ref }]);

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    assert.deepEqual(shown(r.chat, to), ['finished']);
    assert.deepEqual(next.store.listPendingPosts(), []);
  });
});

describe('outbox with a chat port that fails every call', SUITE, () => {
  it('throws nothing, rejects nothing, and resolves every promise when it is stopped', async () => {
    const clock = new ManualClock();
    const logger = recordingLogger();
    const refuse = (): never => {
      throw new Error('the adapter is broken');
    };
    const chat: ChatPort = { post: refuse, update: refuse, react: refuse, upload: refuse };
    const store = new MemoryStore(clock);
    const outbox = createOutbox({ chat, store, clock, ids: new CounterIds(), logger });
    const to = { channel: CHANNEL, threadTs: '1700000000.000100' };
    const message = { channel: CHANNEL, ts: '1700000000.000100' };

    outbox.recover();
    const promises: Promise<unknown>[] = [
      outbox.post(to, md('one'), { durable: true, alternatives: [md('other')] }),
      outbox.post(to, md('two'), { attachment: file('detail.txt') }),
      outbox.upload(to, file('notes.md'), { fallback: [md('the summary')] }),
      outbox.update(message, md('changed'), to),
      outbox.activity('session-1', to, card('working')),
      outbox.endActivity('session-1', card('finished')),
      outbox.idle(),
      outbox.drained(),
    ];
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(600_000);
    const settled = promises.map(watch);
    await settle();
    assert.deepEqual(
      settled.map((seen) => seen.done),
      [false, false, false, false, false, false, true, false],
      'what cannot be sent stays queued; only idle has resolved, because all of it waits for the clock',
    );

    outbox.stop();
    assert.deepEqual(await Promise.all(promises), [
      { ok: false, reason: 'stopped' },
      { ok: false, reason: 'stopped' },
      { ok: false, reason: 'stopped' },
      false,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    assert.equal(clock.pending(), 0);
    assertLogsQuoteNothing(logger, ['the adapter is broken']);
  });
});

describe('outbox with a logger that fails every call', SUITE, () => {
  it('sends everything all the same, throws nothing and rejects nothing', async () => {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const store = new MemoryStore(clock);
    const refuse = (): never => {
      throw new Error('the log cannot be written');
    };
    const logger: Logger = { info: refuse, warn: refuse, error: refuse };
    const outbox = createOutbox({
      chat,
      store,
      clock,
      ids: new CounterIds(),
      logger,
      options: { unauthorizedRetryMs: 2000 },
    });
    const root = chat.userMessage({ channel: CHANNEL });
    const to = { channel: CHANNEL, threadTs: root.ts };

    // Each of these is logged: a store that fails, an app that is refused, an item, an edit and a
    // reaction that are given up, and a post that breaks the contract.
    store.failNext('putPendingPost');
    chat.failNext('post', failure('unauthorized'));
    chat.failNext('post', failure('rejected'));
    const refused = outbox.post(to, md('refused'), { durable: true });
    const behind = outbox.post(to, cardMessage('behind'), { durable: true, attachment: file('detail.txt') });
    chat.failNext('react', failure('gone'));
    outbox.react(root, 'eyes');
    const place = outbox.activity('session-1', to, card('step 1'));
    await clock.advanceAndSettle(10_000);
    chat.failNext('update', failure('rejected'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(10_000);

    assert.deepEqual(await refused, { ok: false, reason: 'rejected' });
    assert.equal((await behind).ok, true);
    assert.ok((await place) !== undefined);
    assert.deepEqual(timeline(chat), [
      '0 post refused !unauthorized',
      '0 react eyes !gone',
      '2000 post refused !rejected',
      '3000 upload detail.txt',
      '4000 post behind',
      '5000 post step 1',
      '10000 update step 2 !rejected',
    ]);
  });
});

// ============================================================================= options

describe('outbox options', SUITE, () => {
  it('uses the default in place of an option that is no usable number', async () => {
    const unusable: Record<keyof OutboxOptions, number> = {
      postIntervalMs: Number.NaN,
      activityIntervalMs: -1,
      activityPerSessionMs: Number.NaN,
      activityPerMinute: 0,
      retryMinMs: -1,
      retryMaxMs: Number.POSITIVE_INFINITY,
      unauthorizedRetryMs: -300,
      retryMaxWaitMs: Number.NaN,
      poisonAttempts: 0,
      updateAttempts: 2.5,
      reactAttempts: -1,
      reactWithinMs: Number.NEGATIVE_INFINITY,
    };
    const { clock, chat, outbox, thread } = rig(unusable);
    const to = thread();
    const message = { channel: to.channel, ts: to.threadTs };
    for (const error of [failure('unavailable'), failure('rate_limited', 0), failure('unauthorized')]) {
      chat.failNext('post', error);
    }
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    chat.failNext('react', failure('unavailable'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(400_000);
    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(10_000);
    for (let failures = 0; failures < 5; failures += 1) chat.failNext('update', failure('unavailable'));
    const replaced = outbox.update(ref, cardMessage('replaced'), to);
    await clock.advanceAndSettle(100_000);

    // Every time is a default: the pace, the delays, the edits and the number of attempts.
    assert.deepEqual(timeline(chat, 'post'), [
      '0 post one !unavailable',
      '1000 post one !rate_limited',
      '2000 post one !unauthorized',
      '302000 post one',
      '303000 post two',
      '400000 post step 1',
    ]);
    assert.deepEqual(timeline(chat, 'react'), ['0 react eyes !unavailable', '1000 react eyes']);
    assert.deepEqual(timeline(chat, 'update'), [
      '400000 update step 2',
      '403000 update step 3',
      '410100 update replaced !unavailable',
      '411100 update replaced !unavailable',
      '413100 update replaced !unavailable',
      '417100 update replaced !unavailable',
      '425100 update replaced !unavailable',
    ]);
    assert.equal(await replaced, false, 'given up after the default of five failures of any kind');
    assert.equal(clock.pending(), 0);
  });

  it('uses the default in place of a time that is infinite', async () => {
    const forEver = Number.POSITIVE_INFINITY;
    const { clock, chat, outbox, thread } = rig({
      postIntervalMs: forEver,
      activityIntervalMs: forEver,
      activityPerSessionMs: forEver,
      retryMinMs: forEver,
      retryMaxMs: forEver,
      unauthorizedRetryMs: forEver,
      retryMaxWaitMs: forEver,
      reactWithinMs: forEver,
    });
    const to = thread();
    for (let failures = 0; failures < 7; failures += 1) chat.failNext('post', failure('unavailable'));
    chat.failNext('post', failure('unauthorized'));
    chat.failNext('post', failure('rate_limited', 3_600_000));
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    await clock.advanceAndSettle(800_000);
    // The delay doubles up to 30 seconds; then five minutes for the app, and five for the rate limit.
    assert.deepEqual(
      chat.calls('post').map(at),
      [0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000, 391_000, 691_000, 692_000],
    );

    const ref = await outbox.activity('session-1', to, card('step 1'));
    assert.ok(ref !== undefined);
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('step 3'));
    chat.failNext('react', failure('rate_limited', 8001));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat, 'update'), ['800000 update step 2', '803000 update step 3']);
    assert.deepEqual(timeline(chat, 'react'), ['800100 react eyes !rate_limited']);
  });

  it('takes zero for a time', async () => {
    const { clock, chat, outbox, thread } = rig({ postIntervalMs: 0, retryMinMs: 0 });
    const to = thread();
    const other = thread();
    chat.failNext('post', failure('rate_limited', 0));
    void outbox.post(to, md('one'));
    void outbox.post(to, md('two'));
    void outbox.post(other, md('elsewhere'));
    await clock.advanceAndSettle(0);
    assert.deepEqual(timeline(chat), [
      '0 post one !rate_limited',
      '0 post elsewhere',
      '0 post one',
      '0 post two',
    ]);
    assert.deepEqual(shown(chat, to), ['one', 'two']);
  });

  it('waits for a rate limit no longer than the retryMaxWaitMs it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ retryMaxWaitMs: 5000 });
    chat.failNext('post', failure('rate_limited', 60_000));
    void outbox.post(thread(), md('one'));
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), ['0 post one !rate_limited', '5000 post one']);
  });

  it('fits the attempts of a reaction into the reactWithinMs it was configured with', async () => {
    const { clock, chat, outbox, thread } = rig({ reactWithinMs: 2000 });
    const to = thread();
    chat.failNext('react', failure('rate_limited', 2001));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'eyes');
    chat.failNext('react', failure('rate_limited', 2000));
    outbox.react({ channel: to.channel, ts: to.threadTs }, 'thumbsup');
    await clock.advanceAndSettle(60_000);
    assert.deepEqual(timeline(chat), [
      '0 react eyes !rate_limited',
      '0 react thumbsup !rate_limited',
      '2000 react thumbsup',
    ]);
  });
});

// ============================================================================= a clock that is set back

/**
 * A clock whose time of day can be set back while its timers run on, as when the system clock is
 * corrected. The chat keeps the time of `clock`, so a test still reads how long things really took.
 */
function correctable(clock: ManualClock): Clock & { setBack(ms: number): void } {
  let back = 0;
  return {
    now: () => clock.now() - back,
    after: (ms, fn) => clock.after(ms, fn),
    soon: (fn) => clock.soon(fn),
    setBack(ms) {
      back += ms;
    },
  };
}

describe('outbox with a clock that is set back', SUITE, () => {
  function corrected(options: Partial<OutboxOptions> = {}) {
    const clock = new ManualClock();
    const chat = newChat(clock);
    const wall = correctable(clock);
    const outbox = createOutbox({
      chat,
      store: new MemoryStore(clock),
      clock: wall,
      ids: new CounterIds(),
      logger: recordingLogger(),
      options,
    });
    const root = chat.userMessage({ channel: CHANNEL });
    return { clock, chat, wall, outbox, to: { channel: CHANNEL, threadTs: root.ts } };
  }

  it('makes a conversation wait one interval for its next slot, not until the clock has caught up', async () => {
    const { clock, chat, wall, outbox, to } = corrected();
    await outbox.post(to, md('one'));
    wall.setBack(3_600_000);
    void outbox.post(to, md('two'));
    void outbox.post({ channel: CHANNEL }, md('three'));
    await clock.advanceAndSettle(999);
    assert.deepEqual(timeline(chat), ['0 post one'], 'the pace is kept all the same');

    await clock.advanceAndSettle(10_000);
    assert.deepEqual(timeline(chat), ['0 post one', '1000 post two', '2000 post three']);
  });

  it('serves the threads that were waiting for a slot one interval later', async () => {
    const { clock, chat, wall, outbox, to } = corrected();
    const other = { channel: CHANNEL, threadTs: chat.userMessage({ channel: CHANNEL }).ts };
    void outbox.post(to, md('one'));
    void outbox.post(other, md('two'));
    void outbox.post({ channel: CHANNEL }, md('three'));
    await clock.advanceAndSettle(500);
    wall.setBack(3_600_000);
    await clock.advanceAndSettle(10_000);
    // The slot at 1000 finds the clock an hour early and waits one interval from there.
    assert.deepEqual(timeline(chat), ['0 post one', '2000 post two', '3000 post three']);
  });

  it('lets the edits of an activity message go on one interval later', async () => {
    const { clock, chat, wall, outbox, to } = corrected();
    await outbox.activity('session-1', to, card('step 1'));
    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    wall.setBack(3_600_000);
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(2999);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2']);

    await clock.advanceAndSettle(1);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2', '3000 update step 3']);
  });

  it('sends an edit that failed again one interval after its wait is over, not when the clock has caught up', async () => {
    const { clock, chat, wall, outbox, to } = corrected();
    await outbox.activity('session-1', to, card('step 1'));
    chat.failNext('update', failure('unavailable'));
    void outbox.activity('session-1', to, card('step 2'));
    await settle();
    wall.setBack(3_600_000);
    // The wait after the failure is over at 1000, and the edit keeps its distance from that moment.
    await clock.advanceAndSettle(3999);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2 !unavailable']);

    await clock.advanceAndSettle(1);
    assert.deepEqual(timeline(chat), ['0 post step 1', '0 update step 2 !unavailable', '4000 update step 2']);
  });

  it('counts the edits that lie ahead of the clock for one more minute, not for longer', async () => {
    const { clock, chat, wall, outbox, to } = corrected({
      activityIntervalMs: 100,
      activityPerSessionMs: 0,
      activityPerMinute: 2,
    });
    await outbox.activity('session-1', to, card('step 1'));
    void outbox.activity('session-1', to, card('step 2'));
    await clock.advanceAndSettle(100);
    void outbox.activity('session-1', to, card('step 3'));
    await clock.advanceAndSettle(100);
    wall.setBack(3_600_000);
    void outbox.activity('session-1', to, card('step 4'));
    await clock.advanceAndSettle(120_000);
    assert.deepEqual(timeline(chat, 'update'), [
      '0 update step 2',
      '100 update step 3',
      '60200 update step 4',
    ]);
  });
});

// ============================================================================= what reaches chat

describe('outbox and what reaches chat', SUITE, () => {
  it('sends every message and every file exactly as it was handed in, to the place it was handed, and nothing of its own', async () => {
    const { clock, chat, outbox, thread } = rig();
    const to = thread();
    const answer = md(`<@${OWNER}>\n\nDone. The tests pass.`);
    const approval: Outgoing = {
      kind: 'card',
      card: {
        fallback: 'Approval needed',
        header: 'Approval needed',
        lines: ['Run a command in the project'],
        code: 'npm test',
        buttons: [
          { actionId: 'approve', value: 'ap-1', label: 'Approve', style: 'primary' },
          {
            actionId: 'deny',
            value: 'ap-1',
            label: 'Deny',
            style: 'danger',
            confirm: { title: 'Deny?', text: 'The command will not run.', confirm: 'Deny', deny: 'Back' },
          },
        ],
      },
    };
    const detail = { name: 'detail.txt', content: 'npm test -- --watch', title: 'The whole command' };
    const whole = { name: 'answer.md', content: 'a long answer' };
    const message = { channel: to.channel, ts: to.threadTs };

    const ref = await refOf(outbox.post(to, answer, { alternatives: [cardMessage('never needed')] }));
    void outbox.post(to, approval, { attachment: detail });
    void outbox.upload(to, whole, { fallback: [md('never needed')] });
    void outbox.update(ref, md('Replaced.'), to);
    void outbox.activity('session-1', to, card('working'));
    outbox.react(message, 'eyes');
    await clock.advanceAndSettle(10_000);
    void outbox.endActivity('session-1', card('finished'));
    await clock.advanceAndSettle(10_000);

    const sent = chat.calls().map((call) => {
      if (call.method === 'upload') return [call.method, call.to, call.file];
      if (call.method === 'react') return [call.method, call.ref, call.emoji];
      return call.method === 'post'
        ? [call.method, call.to, call.message]
        : [call.method, call.ref, call.message];
    });
    const activity = chat.thread(to)[2]?.ref;
    assert.deepEqual(sent, [
      ['post', to, answer],
      ['react', message, 'eyes'],
      ['upload', to, detail],
      ['post', to, approval],
      ['upload', to, whole],
      ['update', ref, md('Replaced.')],
      ['post', to, cardMessage('working')],
      ['update', activity, cardMessage('finished')],
    ]);
    chat.assertClean();
  });

  it('logs names and counts, never a text it was handed or the text of an error', async () => {
    const { clock, chat, outbox, store, thread, logger } = rig();
    const to = thread();
    const secrets = ['the secret answer', 'secret.txt', 'the secret content', 'the secret card', 'injected'];
    const receipt = chat.userMessage({ channel: CHANNEL });
    for (const code of ['unauthorized', 'rejected'] as const) chat.failNext('post', failure(code));
    chat.failNext('upload', failure('rejected'));
    store.failNext('putPendingPost', new Error('the secret path of the store'));
    void outbox.post(to, md('the secret answer'), { durable: true });
    void outbox.upload(to, { name: 'secret.txt', content: 'the secret content' });
    await outbox.activity('session-1', thread(OTHER_CHANNEL), card('the secret card'));
    for (const code of ['rejected', 'gone'] as const) chat.failNext('update', failure(code));
    void outbox.activity('session-1', to, card('the secret card, step 2'));
    void outbox.endActivity('session-1', card('the secret card, finished'));
    chat.failNext('react', failure('gone'));
    outbox.react(receipt, 'eyes');
    await clock.advanceAndSettle(600_000);

    assert.ok(logger.lines.length >= 5, 'every one of these failures is logged');
    assertLogsQuoteNothing(logger, [...secrets, 'the secret path of the store']);
    for (const entry of logger.lines) assert.match(entry.message, /^outbox: /);
  });
});

// ============================================================================= random load

/** A small deterministic generator (mulberry32), so that a seed that fails can be run again. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The item a text or a file name of the random tests belongs to: each of them begins with it. */
function itemNamed(name: string): number | undefined {
  const match = /^item[ -](\d+)/.exec(name);
  return match === null ? undefined : Number(match[1]);
}

/** The item a call belongs to: every text and every file name of the random tests begins with it. */
function itemOf(call: ChatCall): number | undefined {
  return itemNamed(said(call));
}

/** The items a store holds, each known by the text or the file name its record carries. */
function storedItems(store: Store): Set<number> {
  const items = new Set<number>();
  for (const post of store.listPendingPosts()) {
    const item = itemNamed(post.item.kind === 'file' ? post.item.file.name : textOf(post.item));
    if (item !== undefined) items.add(item);
  }
  return items;
}

/** True when the chat service carried the call out, whether or not the bridge was told. */
function applied(call: ChatCall): boolean {
  return call.error === undefined || call.answerLost;
}

function channelOf(call: ChatCall): string {
  return call.method === 'update' || call.method === 'react' ? call.ref.channel : call.to.channel;
}

/** The starts of the requests of the reliable lane into each conversation, in the order they were made. */
function reliableStarts(chat: FakeChat): Map<string, number[]> {
  const starts = new Map<string, number[]>();
  for (const call of chat.calls()) {
    if (call.method === 'react') continue;
    // An edit of the activity lane keeps its own pace; its texts say `step`.
    if (call.method === 'update' && /^activity \S+ step/.test(said(call))) continue;
    const channel = channelOf(call);
    starts.set(channel, [...(starts.get(channel) ?? []), at(call)]);
  }
  return starts;
}

function assertPaceKept(chat: FakeChat, intervalMs: number): void {
  for (const [channel, starts] of reliableStarts(chat)) {
    for (const [index, start] of starts.entries()) {
      if (index === 0) continue;
      const before = starts[index - 1] as number;
      assert.ok(
        start - before >= intervalMs,
        `two requests into ${channel} started ${start - before} ms apart (at ${before} and ${start})`,
      );
    }
  }
}

describe('outbox under random load', LONG_SUITE, () => {
  type Entry = {
    place: number;
    kind: 'post' | 'file' | 'replacement';
    attachment: boolean;
    /** Whether the item was handed in as durable. */
    durable: boolean;
    told: { done: boolean; value: Delivery | boolean | undefined };
  };

  const INJECTED: readonly (() => ChatError | 'lost')[] = [
    () => failure('rate_limited', 0),
    () => failure('rate_limited'),
    () => failure('rate_limited', 2500),
    () => failure('unavailable'),
    () => failure('unavailable'),
    () => failure('unauthorized'),
    () => failure('rejected'),
    () => failure('gone'),
    () => 'lost',
  ];

  for (let seed = 1; seed <= 40; seed += 1) {
    it(`keeps the order of every thread and the pace of every conversation, and delivers nothing twice (seed ${seed})`, async () => {
      const next = randomFrom(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      // Every third run gives a request up at the first failure that counts, so that the rule for poison takes part.
      const poisonAttempts = seed % 3 === 0 ? 1 : DEFAULT_OUTBOX_OPTIONS.poisonAttempts;
      // Every other run gives a replacement that is not durable up at its first failure, so that
      // the rule for replacements takes part: a durable one is repeated all the same.
      const updateAttempts = seed % 2 === 0 ? 1 : DEFAULT_OUTBOX_OPTIONS.updateAttempts;
      const r = rig({
        retryMaxMs: 8000,
        retryMaxWaitMs: 10_000,
        unauthorizedRetryMs: 6000,
        poisonAttempts,
        updateAttempts,
      });
      const places: PostTarget[] = [
        r.thread(CHANNEL),
        r.thread(CHANNEL),
        { channel: CHANNEL },
        r.thread(OTHER_CHANNEL),
        r.thread(OTHER_CHANNEL),
        { channel: OTHER_CHANNEL },
        { channel: DM },
      ];
      /** The place that is the top level of the conversation of each place. */
      const topLevelOf = places.map((to) =>
        places.findIndex((each) => each.channel === to.channel && each.threadTs === undefined),
      );
      const receipt = r.chat.userMessage({ channel: CHANNEL });
      const entries: Entry[] = [];
      /** The messages of each place that are known to exist, for replacements. */
      const posted = places.map((): MessageRef[] => []);
      /** The activity messages of each place that are known to exist. */
      const shownActivity = places.map((): MessageRef[] => []);
      /** The activity of each key: where it is shown, how many states it was handed, and its message once known. */
      const activities = new Map<string, { place: number; states: number; ref: MessageRef | undefined }>();
      const others: { done: boolean }[] = [];

      const queue = (): void => {
        const index = entries.length;
        const place = Math.floor(next() * places.length);
        const to = places[place] as PostTarget;
        const durable = next() < 0.4;
        const sort = next();
        const known = posted[place] as MessageRef[];
        const cards = shownActivity[place] as MessageRef[];
        if (sort < 0.06 && cards.length > 0) {
          // The replacement of an activity message, which the activity lane may be editing.
          const told = watch(r.outbox.update(pick(cards), cardMessage(`item ${index}`), to, { durable }));
          entries.push({ place, kind: 'replacement', attachment: false, durable, told });
        } else if (sort < 0.16 && known.length > 0) {
          // Without a thread a replacement waits at the top level of its conversation, so that
          // two queues can have a replacement of one message.
          const named = next() < 0.5;
          const told = watch(
            r.outbox.update(pick(known), md(`item ${index}`), named ? to : undefined, { durable }),
          );
          const queuedAt = named ? place : (topLevelOf[place] as number);
          entries.push({ place: queuedAt, kind: 'replacement', attachment: false, durable, told });
        } else if (sort < 0.28) {
          const fallback = next() < 0.5 ? [md(`item ${index} summary`)] : [];
          const told = watch(r.outbox.upload(to, file(`item-${index}.md`), { durable, fallback }));
          entries.push({ place, kind: 'file', attachment: false, durable, told });
        } else {
          const attachment = sort < 0.38;
          const delivery = r.outbox.post(to, md(`item ${index}`), {
            durable: durable && !attachment,
            alternatives: next() < 0.3 ? [md(`item ${index} plainer`)] : [],
            ...(attachment ? { attachment: file(`item-${index}.txt`) } : {}),
          });
          void delivery.then((result) => {
            if (result.ok && result.ref !== undefined) known.push(result.ref);
          });
          entries.push({
            place,
            kind: 'post',
            attachment,
            durable: durable && !attachment,
            told: watch(delivery),
          });
        }
      };

      const act = (): void => {
        const key = `session-${Math.floor(next() * 3)}`;
        const activity = activities.get(key);
        if (activity === undefined) {
          const place = Math.floor(next() * places.length);
          const started: { place: number; states: number; ref: MessageRef | undefined } = {
            place,
            states: 1,
            ref: undefined,
          };
          activities.set(key, started);
          const first = r.outbox.activity(key, places[place] as PostTarget, card(`activity ${key} step 1`));
          void first.then((ref) => {
            started.ref = ref;
            if (ref !== undefined) (shownActivity[place] as MessageRef[]).push(ref);
          });
          others.push(watch(first));
        } else if (next() < 0.25) {
          activities.delete(key);
          others.push(watch(r.outbox.endActivity(key, card(`activity ${key} end`))));
        } else {
          activity.states += 1;
          const state = card(`activity ${key} step ${activity.states}`);
          others.push(watch(r.outbox.activity(key, places[activity.place] as PostTarget, state)));
        }
      };

      /** Two requests for one message at nearly the same time: they must not be in flight together. */
      const collide = (): void => {
        // An answer that takes longer than a slot of the conversation makes the two meet.
        r.chat.latencyMs = 1300;
        const live = [...activities.entries()].filter(([, activity]) => activity.ref !== undefined);
        const place = Math.floor(next() * places.length);
        const known = posted[place] as MessageRef[];
        if (live.length > 0 && next() < 0.5) {
          // A new state for an activity message, and a replacement of that message.
          const [key, activity] = pick(live);
          const to = places[activity.place] as PostTarget;
          activity.states += 1;
          others.push(watch(r.outbox.activity(key, to, card(`activity ${key} step ${activity.states}`))));
          // Every other one of these replacements is durable.
          const durable = entries.length % 2 === 0;
          const replaced = r.outbox.update(
            activity.ref as MessageRef,
            cardMessage(`item ${entries.length}`),
            to,
            { durable },
          );
          entries.push({
            place: activity.place,
            kind: 'replacement',
            attachment: false,
            durable,
            told: watch(replaced),
          });
        } else if (known.length > 0) {
          // One message replaced from its thread, with a durable replacement, and from the top level of its conversation.
          const ref = pick(known);
          for (const named of [true, false]) {
            const to = named ? (places[place] as PostTarget) : undefined;
            const told = watch(r.outbox.update(ref, md(`item ${entries.length}`), to, { durable: named }));
            const queuedAt = named ? place : (topLevelOf[place] as number);
            entries.push({ place: queuedAt, kind: 'replacement', attachment: false, durable: named, told });
          }
        }
      };

      for (let step = 0; step < 120; step += 1) {
        r.chat.latencyMs = pick([0, 0, 40, 400, 1300, 1300]);
        const roll = next();
        if (roll < 0.22) {
          const method = pick(['post', 'post', 'upload', 'update'] as const);
          const injected = pick(INJECTED)();
          if (injected === 'lost') r.chat.loseNextAnswer(method);
          else r.chat.failNext(method, injected);
        } else if (roll < 0.27) {
          r.outbox.react(receipt, 'eyes');
        } else if (roll < 0.42) {
          act();
        } else if (roll < 0.52) {
          collide();
        } else {
          queue();
        }
        await r.clock.advanceAndSettle(Math.floor(next() * 1500));
        // A durable item is in the store from the call that handed it in until it is done, and no other item ever is.
        const stored = storedItems(r.store);
        for (const [index, entry] of entries.entries()) {
          assert.equal(
            stored.has(index),
            entry.durable && !entry.told.done,
            `item ${index}, a ${entry.kind}, is ${stored.has(index) ? '' : 'not '}in the store at step ${step}`,
          );
        }
      }
      for (const key of activities.keys())
        others.push(watch(r.outbox.endActivity(key, card(`activity ${key} end`))));
      const unfinished = (): number =>
        entries.filter((entry) => !entry.told.done).length + others.filter((other) => !other.done).length;
      for (let rounds = 0; rounds < 200 && unfinished() > 0; rounds += 1)
        await r.clock.advanceAndSettle(20_000);

      assert.equal(unfinished(), 0, 'every promise has resolved');
      const idle = watch(r.outbox.idle());
      const drained = watch(r.outbox.drained());
      await settle();
      assert.equal(idle.done, true, 'nothing is in flight or waits for a request to come back');
      assert.equal(drained.done, true, 'nothing is left on the reliable lane');
      assert.equal(r.clock.pending(), 0, 'nothing waits for the clock');
      assert.equal(r.store.listPendingPosts().length, 0, 'what was sent or given up is not in the store');
      assert.deepEqual(r.chat.overlaps(), [], 'one request in flight per thread and per message');
      r.chat.assertClean();
      assertPaceKept(r.chat, DEFAULT_OUTBOX_OPTIONS.postIntervalMs);

      // The requests of one place are made in the order its items were handed in, failed ones included.
      const lastOfPlace = places.map(() => -1);
      const callsOf = new Map<number, ChatCall[]>();
      for (const call of r.chat.calls()) {
        const index = itemOf(call);
        if (index === undefined) continue;
        const entry = entries[index] as Entry;
        assert.ok(
          index >= (lastOfPlace[entry.place] as number),
          `item ${index} was sent after item ${lastOfPlace[entry.place]} of the same place`,
        );
        lastOfPlace[entry.place] = index;
        callsOf.set(index, [...(callsOf.get(index) ?? []), call]);
      }

      for (const [index, entry] of entries.entries()) {
        const calls = callsOf.get(index) ?? [];
        // Nothing arrives twice unless the answer to the first was lost.
        const counts = new Map<string, { applied: number; lost: number }>();
        for (const call of calls) {
          const form = `${call.method} ${said(call)}`;
          const count = counts.get(form) ?? { applied: 0, lost: 0 };
          if (applied(call)) count.applied += 1;
          if (call.answerLost) count.lost += 1;
          counts.set(form, count);
        }
        for (const [form, count] of counts) {
          assert.ok(count.applied <= 1 + count.lost, `${form} arrived ${count.applied} times`);
        }

        // What the caller was told is what happened.
        const known = (method: ChatMethod): ChatCall[] =>
          calls.filter((call) => call.method === method && call.error === undefined);
        const told = entry.told.value;
        if (entry.kind === 'replacement') {
          assert.equal(known('update').length, told === true ? 1 : 0, `replacement ${index}`);
          const failures = calls.flatMap((call) => (call.error === undefined ? [] : [call.error.code]));
          if (!entry.durable) {
            // A replacement that is not durable is not repeated beyond updateAttempts failures of any kind.
            assert.ok(
              failures.length <= updateAttempts,
              `replacement ${index} was repeated after ${failures.join(', ')}`,
            );
          } else if (told === false) {
            // A durable replacement is given up as a post is, never for the number of its failures
            // alone. The first failure of an item never counts, and a rate limit never does.
            const counting = failures
              .slice(1)
              .filter((code) => code === 'unavailable' || code === 'unauthorized');
            assert.ok(
              failures.includes('rejected') || failures.includes('gone') || counting.length >= poisonAttempts,
              `durable replacement ${index} was given up after ${failures.join(', ')}`,
            );
          }
        } else if (entry.kind === 'file') {
          assert.ok(typeof told === 'object');
          assert.equal(known('upload').length, told.ok ? 1 : 0, `file ${index}`);
          if (told.ok)
            assert.deepEqual(known('post'), [], 'no fallback is posted for a file that was shared');
        } else {
          assert.ok(typeof told === 'object');
          const posts = known('post');
          assert.equal(posts.length, told.ok ? 1 : 0, `post ${index}`);
          if (told.ok) assert.deepEqual(posts[0]?.method === 'post' ? posts[0].ref : undefined, told.ref);
          if (entry.attachment && told.ok) assert.equal(known('upload').length, 1, 'the file went first');
          if (!told.ok && told.reason === 'attachment') assert.deepEqual(known('upload'), []);
        }
      }
    });
  }
});

describe('outbox activity messages under random load', LONG_SUITE, () => {
  /** One activity message, from its first card to its last state. */
  type Round = {
    /** What the text of every card of the round begins with. */
    name: string;
    key: string;
    to: PostTarget;
    /** The text of the card that was handed in last. */
    latest: string;
    states: number;
    /** What `activity` answered. */
    place: { done: boolean; value: MessageRef | undefined };
    /** When the last edit of the activity lane started. */
    editedAt: number | undefined;
    /** An edit of the activity lane found the message gone: it is not edited any more. */
    gone: boolean;
    /** The states of the round that the chat service rejected: none of them is sent again. */
    rejected: Set<string>;
  };

  /** Failures after which the same request is sent again. */
  const PASSING: readonly (() => ChatError | 'lost')[] = [
    () => failure('unavailable'),
    () => failure('rate_limited'),
    () => failure('rate_limited', 1200),
    () => failure('unauthorized'),
    () => 'lost',
  ];
  /** Failures after which a request is given up. */
  const FOR_GOOD: readonly (() => ChatError)[] = [() => failure('rejected'), () => failure('gone')];
  /** What every call fails with while the chat service is down for everybody. */
  const OUTAGES: readonly (() => ChatError)[] = [
    () => failure('unavailable'),
    () => failure('rate_limited'),
    () => failure('rate_limited', 1200),
    () => failure('unauthorized'),
  ];

  for (let seed = 1; seed <= 30; seed += 1) {
    // Every other run also meets failures that give a request up; in the others every last state has to arrive.
    const givesUp = seed % 2 === 0;
    it(`sends only the latest card, shows the latest state whenever it comes to rest, keeps one message per activity and shows nothing after its last state (seed ${seed})`, async () => {
      const next = randomFrom(seed * 104_729);
      const pickFrom = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const options: OutboxOptions = {
        ...DEFAULT_OUTBOX_OPTIONS,
        activityIntervalMs: 1000,
        activityPerSessionMs: 400,
        activityPerMinute: 12,
        retryMaxMs: 4000,
        retryMaxWaitMs: 5000,
        unauthorizedRetryMs: 3000,
        // Only a request the chat service refuses for good is given up here.
        poisonAttempts: 1_000_000,
      };
      const clock = new ManualClock();
      const chat = newChat(clock);
      const rounds: Round[] = [];
      /** The round of each key whose activity has not ended. */
      const live = new Map<string, Round>();
      const roundOf = (text: string): Round | undefined =>
        rounds.find((round) => text.startsWith(`${round.name} `));
      const lastStateOf = (round: Round): string => `${round.name} end`;
      const broken: string[] = [];

      /** Judges a request for an activity message at the moment it starts. */
      const starting = (method: 'post' | 'update', text: string): void => {
        const round = roundOf(text);
        if (round === undefined) return;
        if (text !== round.latest) broken.push(`${text} was sent when the latest card was ${round.latest}`);
        // The last state travels on the reliable lane; every other edit keeps the pace of the activity lane.
        if (method !== 'update' || text === lastStateOf(round)) return;
        const shownNow = [...live.values()].filter((each) => each.place.value !== undefined).length;
        const apart = Math.max(options.activityIntervalMs, options.activityPerSessionMs * shownNow);
        if (round.editedAt !== undefined && clock.now() - round.editedAt < apart) {
          broken.push(`two edits of ${round.name} started ${clock.now() - round.editedAt} ms apart`);
        }
        round.editedAt = clock.now();
        if (round.gone) broken.push(`an edit of ${round.name} started after one had found its message gone`);
        if (round.rejected.has(text)) broken.push(`${text} was sent again after it was rejected`);
      };
      /** The chat service is down for everybody until this moment: every post and every edit fails. */
      let downUntil = 0;
      /** What a call fails with meanwhile. */
      let outage: () => ChatError = () => failure('unavailable');
      /**
       * A call that starts during an outage fails: one more failure is queued for its method, and
       * the call takes the first that is queued.
       */
      const meetOutage = (method: 'post' | 'update'): void => {
        if (clock.now() < downUntil) chat.failNext(method, outage());
      };
      const watched: ChatPort = {
        post: (to, message) => {
          starting('post', textOf(message));
          meetOutage('post');
          return chat.post(to, message);
        },
        update: (ref, message) => {
          const text = textOf(message);
          starting('update', text);
          meetOutage('update');
          const call = chat.update(ref, message);
          const round = roundOf(text);
          if (round !== undefined && text !== lastStateOf(round)) {
            void call.catch((error: unknown) => {
              const code = error instanceof ChatError ? error.code : undefined;
              if (code === 'gone') round.gone = true;
              if (code === 'rejected') round.rejected.add(text);
            });
          }
          return call;
        },
        react: (ref, emoji) => chat.react(ref, emoji),
        upload: (to, shared) => chat.upload(to, shared),
      };
      const store = new MemoryStore(clock);
      const outbox = createOutbox({
        chat: watched,
        store,
        clock,
        ids: new CounterIds(),
        logger: recordingLogger(),
        options,
      });
      const places: PostTarget[] = [CHANNEL, CHANNEL, OTHER_CHANNEL, DM].map((channel) => ({
        channel,
        threadTs: chat.userMessage({ channel }).ts,
      }));
      const pendingAnswers: { done: boolean }[] = [];
      let others = 0;

      const end = (round: Round): void => {
        live.delete(round.key);
        round.latest = lastStateOf(round);
        pendingAnswers.push(watch(outbox.endActivity(round.key, card(round.latest))));
      };
      const act = (): void => {
        const key = `session-${Math.floor(next() * 3)}`;
        const round = live.get(key);
        if (round === undefined) {
          const name = `activity ${rounds.length}`;
          const to = pickFrom(places);
          const started: Round = {
            name,
            key,
            to,
            latest: `${name} step 1`,
            states: 1,
            place: { done: false, value: undefined },
            editedAt: undefined,
            gone: false,
            rejected: new Set(),
          };
          rounds.push(started);
          live.set(key, started);
          started.place = watch(outbox.activity(key, to, card(started.latest)));
          pendingAnswers.push(started.place);
        } else if (next() < 0.2) {
          end(round);
        } else {
          round.states += 1;
          round.latest = `${round.name} step ${round.states}`;
          pendingAnswers.push(watch(outbox.activity(key, round.to, card(round.latest))));
        }
      };

      /**
       * Lets the clock run until nothing waits for it, as when every turn waits for its owner and
       * hands in no further state. Every message then has to show the latest state it was handed,
       * whatever failed on the way, unless the chat service rejected that state or the message is
       * gone.
       */
      const comeToRest = async (): Promise<void> => {
        for (let turns = 0; turns < 200 && clock.pending() > 0; turns += 1)
          await clock.advanceAndSettle(5000);
        assert.equal(clock.pending(), 0, 'everything that could be sent has been sent');
        for (const round of live.values()) {
          const ref = round.place.value;
          if (ref === undefined || round.gone || round.rejected.has(round.latest)) continue;
          const states = chat
            .message(ref)
            .versions.map(textOf)
            .filter((text) => roundOf(text) === round);
          const showing = states[states.length - 1];
          if (showing !== round.latest) {
            broken.push(`${round.name} shows ${showing} at rest when its latest state is ${round.latest}`);
          }
        }
      };

      for (let step = 0; step < 160; step += 1) {
        chat.latencyMs = pickFrom([0, 0, 40, 400, 1300]);
        const roll = next();
        if (roll < 0.03) {
          // The chat service is down for everybody, for up to half a minute.
          outage = pickFrom(OUTAGES);
          downUntil = clock.now() + 2000 + Math.floor(next() * 28_000);
        } else if (roll < 0.18) {
          const method = pickFrom(['post', 'update', 'update'] as const);
          const injected = givesUp && next() < 0.3 ? pickFrom(FOR_GOOD)() : pickFrom(PASSING)();
          if (injected === 'lost') chat.loseNextAnswer(method);
          else chat.failNext(method, injected);
        } else if (roll < 0.7) {
          act();
        } else if (roll < 0.8) {
          // A replacement of an activity message from the reliable lane, which must not meet an edit in flight.
          // Every other one of them is durable.
          const shownNow = [...live.values()].filter((round) => round.place.value !== undefined);
          if (shownNow.length > 0) {
            const round = pickFrom(shownNow);
            others += 1;
            const replaced = outbox.update(
              round.place.value as MessageRef,
              cardMessage(`replaced ${others}`),
              round.to,
              { durable: others % 2 === 0 },
            );
            pendingAnswers.push(watch(replaced));
          }
        } else if (roll < 0.96) {
          others += 1;
          pendingAnswers.push(watch(outbox.post(pickFrom(places), md(`notice ${others}`))));
        } else {
          await comeToRest();
        }
        await clock.advanceAndSettle(Math.floor(next() * 1500));
      }
      await comeToRest();
      for (const round of [...live.values()]) end(round);
      const unfinished = (): number => pendingAnswers.filter((answer) => !answer.done).length;
      for (let turns = 0; turns < 200 && unfinished() > 0; turns += 1) await clock.advanceAndSettle(20_000);

      assert.equal(unfinished(), 0, 'every promise has resolved');
      assert.deepEqual(broken, []);
      assert.equal(clock.pending(), 0, 'nothing waits for the clock');
      assert.deepEqual(store.listPendingPosts(), [], 'what was sent or given up is not in the store');
      const edits = chat.calls('update').filter((call) => {
        const round = roundOf(said(call));
        return round !== undefined && said(call) !== lastStateOf(round);
      });
      let oldest = 0;
      for (const [index, edit] of edits.entries()) {
        while (edit.at - (edits[oldest] as ChatCall).at >= 60_000) oldest += 1;
        assert.ok(index - oldest + 1 <= options.activityPerMinute, 'too many edits started in one minute');
      }

      for (const round of rounds) {
        const posts = chat.calls('post').filter((call) => roundOf(said(call)) === round);
        const lostAnswers = posts.filter((call) => call.answerLost).length;
        assert.ok(
          posts.filter(applied).length <= 1 + lostAnswers,
          `${round.name} was posted more than once although no answer was lost`,
        );
        const known = posts.filter((call) => call.error === undefined);
        assert.ok(known.length <= 1, `two posts of ${round.name} got through`);
        const ref = round.place.value;
        assert.deepEqual(
          ref,
          known[0]?.ref,
          `${round.name}: the place that was told is where its message is`,
        );
        if (ref === undefined) continue;

        const versions = chat
          .message(ref)
          .versions.map(textOf)
          .filter((text) => roundOf(text) === round);
        const ended = versions.indexOf(lastStateOf(round));
        if (ended >= 0) {
          assert.deepEqual(
            versions.slice(ended).filter((text) => text !== lastStateOf(round)),
            [],
            `${round.name} showed an earlier state after its last one`,
          );
        }
        if (!givesUp) {
          assert.equal(
            versions[versions.length - 1],
            lastStateOf(round),
            `${round.name} shows its last state`,
          );
        }
      }
      chat.assertClean();
    });
  }
});

// ============================================================================= restart

describe('outbox restart', LONG_SUITE, () => {
  it('sends after a restart what was durable and not sent, in the same order', async () => {
    const r = rig();
    const places = [r.thread(), r.thread(), r.thread(OTHER_CHANNEL)];
    for (const round of [1, 2, 3, 4]) {
      for (const [index, to] of places.entries()) {
        void r.outbox.post(to, md(`${index} message ${round}`), { durable: true });
      }
    }
    void r.outbox.post(places[0] as ThreadRef, md('a notice that is not durable'));
    await r.clock.advanceAndSettle(2500);
    await r.outbox.idle();
    r.outbox.stop();
    const before = r.chat.calls().length;
    assert.equal(before, 6, 'three slots of each conversation were used before the stop');
    await r.clock.advanceAndSettle(60_000);
    assert.equal(r.chat.calls().length, before, 'nothing is sent after the stop');

    const next = r.restarted();
    assert.equal(next.store.listPendingPosts().length, 6);
    next.outbox.recover();
    void next.outbox.post(places[1] as ThreadRef, md('1 message of the new run'), { durable: true });
    await r.clock.advanceAndSettle(60_000);

    for (const [index, to] of places.entries()) {
      const expected = [1, 2, 3, 4].map((round) => `${index} message ${round}`);
      if (index === 1) expected.push('1 message of the new run');
      assert.deepEqual(shown(r.chat, to), expected, 'every message once, in the order it was handed in');
    }
    assert.deepEqual(next.store.listPendingPosts(), []);
    assertPaceKept(r.chat, DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
    r.chat.assertClean();
  });

  it('sends an item again whose request was in flight when the outbox stopped', async () => {
    const r = rig();
    r.chat.latencyMs = 500;
    const to = r.thread();
    void r.outbox.post(to, md('one'), { durable: true });
    void r.outbox.post(to, md('two'), { durable: true });
    await r.clock.advanceAndSettle(100);
    r.outbox.stop();
    await r.clock.advanceAndSettle(10_000);

    const next = r.restarted();
    next.outbox.recover();
    await r.clock.advanceAndSettle(10_000);
    // Delivery is at least once: the service had the first message, and the bridge could not know.
    assert.deepEqual(shown(r.chat, to), ['one', 'one', 'two']);
    assert.deepEqual(next.store.listPendingPosts(), []);
  });

  it('sends after a crash what the store held, also the files and the alternatives', async () => {
    const r = rig();
    const to = r.thread();
    r.chat.failNext('post', failure('rate_limited', 60_000));
    void r.outbox.post(to, md('held back'), { durable: true, alternatives: [md('held back, plainer')] });
    void r.outbox.upload(to, file('answer.md'), { durable: true, fallback: [md('the summary')] });
    void r.outbox.post(to, md('last'), { durable: true });
    await r.clock.advanceAndSettle(1000);

    // The process dies here: the next one finds what was written and knows nothing else.
    const next = r.restarted();
    r.outbox.stop();
    r.chat.failNext('post', failure('rejected'));
    r.chat.failNext('upload', failure('rejected'));
    next.outbox.recover();
    await r.clock.advanceAndSettle(60_000);
    assert.deepEqual(shown(r.chat, to), ['held back, plainer', 'the summary', 'last']);
    assert.deepEqual(next.store.listPendingPosts(), []);
  });

  /** Posts a card into each of `places`, at the pace of the outbox, and answers with where each of them is. */
  async function cardsIn(r: Rig, places: readonly PostTarget[]): Promise<MessageRef[]> {
    const posted = places.map((to) => r.outbox.post(to, cardMessage('working')));
    await r.clock.advanceAndSettle(places.length * DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
    return Promise.all(posted.map(refOf));
  }

  /**
   * The requests that got through for the items of each place, by their texts and in the order
   * the requests were made. `handedIn` lists the texts of the items of each place.
   */
  function gotThroughFor(chat: FakeChat, handedIn: readonly (readonly string[])[]): string[][] {
    const placeOf = new Map<string, number>();
    for (const [place, texts] of handedIn.entries()) for (const text of texts) placeOf.set(text, place);
    const through = handedIn.map((): string[] => []);
    for (const call of chat.calls()) {
      const place = call.error === undefined ? placeOf.get(said(call)) : undefined;
      if (place !== undefined) (through[place] as string[]).push(said(call));
    }
    return through;
  }

  for (let seed = 1; seed <= 15; seed += 1) {
    it(`delivers every durable message and every durable replacement once and in order across a restart at a random moment (seed ${seed})`, async () => {
      const next = randomFrom(seed * 7919);
      // No item is given up here, so that what arrives can be compared with what was handed in.
      const r = rig({ poisonAttempts: 1_000_000, retryMaxMs: 4000 });
      const places: PostTarget[] = [r.thread(), r.thread(), r.thread(OTHER_CHANNEL), { channel: DM }];
      // Each place begins with a card, which the durable replacements of that place replace.
      const cards = await cardsIn(r, places);
      const handed = places.map((): string[] => []);
      const replaced = places.map((): string[] => []);
      /** The messages and the replacements of each place together, in the order they were handed in. */
      const inOrder = places.map((): string[] => []);
      let outbox = r.outbox;
      let store: MemoryStore = r.store;
      const restartAt = 10 + Math.floor(next() * 40);

      for (let step = 0; step < 70; step += 1) {
        if (step === restartAt) {
          // Stop when nothing is in flight, so that nothing can arrive twice.
          await outbox.idle();
          outbox.stop();
          // A new process knows nothing of the pace of the old one; starting it takes longer than a slot.
          await r.clock.advanceAndSettle(DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
          ({ outbox, store } = r.restarted());
          outbox.recover();
        }
        const roll = next();
        if (roll < 0.2) {
          r.chat.failNext(
            roll < 0.07 ? 'update' : 'post',
            pick(next, [failure('unavailable'), failure('rate_limited'), failure('rate_limited', 1700)]),
          );
        } else {
          const place = Math.floor(next() * places.length);
          const to = places[place] as PostTarget;
          const text = `item ${step}`;
          (inOrder[place] as string[]).push(text);
          if (roll < 0.45) {
            (replaced[place] as string[]).push(text);
            void outbox.update(cards[place] as MessageRef, cardMessage(text), to, { durable: true });
          } else {
            (handed[place] as string[]).push(text);
            void outbox.post(to, md(text), { durable: true });
          }
        }
        await r.clock.advanceAndSettle(Math.floor(next() * 900));
      }
      await r.clock.advanceAndSettle(600_000);

      const through = gotThroughFor(r.chat, inOrder);
      for (const [index, to] of places.entries()) {
        const arrived =
          to.threadTs === undefined
            ? r.chat.topLevel(to.channel).map((message) => textOf(message.content))
            : shown(r.chat, { channel: to.channel, threadTs: to.threadTs });
        // The card is the first message of its place.
        assert.deepEqual(arrived.slice(1), handed[index]);
        assert.deepEqual(
          r.chat.message(cards[index] as MessageRef).versions.map(textOf),
          ['working', ...(replaced[index] as string[])],
          'every replacement was applied once, in the order it was handed in',
        );
        assert.deepEqual(
          through[index],
          inOrder[index],
          'the messages and the replacements of one place left in the order they were handed in',
        );
      }
      assert.deepEqual(store.listPendingPosts(), []);
      assertPaceKept(r.chat, DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
      r.chat.assertClean();
    });
  }

  for (let seed = 1; seed <= 15; seed += 1) {
    it(`delivers every durable message and every durable replacement, in order, across a crash while requests are in flight (seed ${seed})`, async () => {
      const next = randomFrom(seed * 15_485_863);
      const r = rig({ poisonAttempts: 1_000_000, retryMaxMs: 4000 });
      const places: PostTarget[] = [r.thread(), r.thread(), r.thread(OTHER_CHANNEL), { channel: DM }];
      // Each place begins with a card, which the durable replacements of that place replace.
      const cards = await cardsIn(r, places);
      const handed = places.map((): string[] => []);
      const replaced = places.map((): string[] => []);
      /** The messages and the replacements of each place together, in the order they were handed in. */
      const inOrder = places.map((): string[] => []);
      let outbox = r.outbox;
      let store: MemoryStore = r.store;
      const crashAt = 10 + Math.floor(next() * 40);

      for (let step = 0; step < 70; step += 1) {
        r.chat.latencyMs = pick(next, [0, 200, 700]);
        if (step === crashAt) {
          // The process dies with whatever is in flight: the next one finds what was written and knows nothing else.
          const died = outbox;
          ({ outbox, store } = r.restarted());
          died.stop();
          // Starting again takes longer than a request takes to come back.
          await r.clock.advanceAndSettle(DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
          outbox.recover();
        }
        const roll = next();
        if (roll < 0.2) {
          r.chat.failNext(
            roll < 0.07 ? 'update' : 'post',
            pick(next, [failure('unavailable'), failure('rate_limited'), failure('rate_limited', 1700)]),
          );
        } else {
          const place = Math.floor(next() * places.length);
          const to = places[place] as PostTarget;
          const text = `item ${step}`;
          (inOrder[place] as string[]).push(text);
          if (roll < 0.45) {
            (replaced[place] as string[]).push(text);
            void outbox.update(cards[place] as MessageRef, cardMessage(text), to, { durable: true });
          } else {
            (handed[place] as string[]).push(text);
            void outbox.post(to, md(text), { durable: true });
          }
        }
        await r.clock.advanceAndSettle(Math.floor(next() * 900));
      }
      await r.clock.advanceAndSettle(600_000);

      // Delivery is at least once: what was in flight when the process died may be there twice, side by side.
      const once = (texts: readonly string[]): string[] =>
        texts.filter((text, position) => text !== texts[position - 1]);
      const through = gotThroughFor(r.chat, inOrder);
      for (const [index, to] of places.entries()) {
        const arrived =
          to.threadTs === undefined
            ? r.chat.topLevel(to.channel).map((message) => textOf(message.content))
            : shown(r.chat, { channel: to.channel, threadTs: to.threadTs });
        const versions = r.chat.message(cards[index] as MessageRef).versions.map(textOf);
        // The card is the first message of its place.
        assert.deepEqual(once(arrived).slice(1), handed[index]);
        assert.deepEqual(once(versions), ['working', ...(replaced[index] as string[])]);
        assert.deepEqual(
          once(through[index] as string[]),
          inOrder[index],
          'the messages and the replacements of one place left in the order they were handed in',
        );
        assert.ok(
          arrived.length - once(arrived).length + (versions.length - once(versions).length) <= 1,
          'one request per thread was in flight',
        );
      }
      assert.deepEqual(store.listPendingPosts(), []);
      assertPaceKept(r.chat, DEFAULT_OUTBOX_OPTIONS.postIntervalMs);
      r.chat.assertClean();
    });
  }
});

function pick<T>(next: () => number, list: readonly T[]): T {
  return list[Math.floor(next() * list.length)] as T;
}
